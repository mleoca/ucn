/**
 * core/analysis.js — Analysis commands (context, smart, related, impact, about, diffImpact, detectCompleteness)
 *
 * Extracted from project.js. All functions take an `index` (ProjectIndex)
 * as the first argument instead of using `this`.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { UcnError } = require('./errors');
const { readBaseBlobs } = require('./base-blobs');
const { withGitInput } = require('./git-input');
const { sharesExportedName } = require('./deletion');
const { assertGitBaseRef, SOURCE_DIFF_FLAGS, flaggedPaths } = require('./snapshot');
const { paramFact } = require('./registry');
const { parse } = require('./parser');
const { detectLanguage, langTraits, getParser } = require('../languages');
const { NON_CALLABLE_TYPES, addTestExclusions,
    codeUnitCompare, compareCallees, formatSymbolHandle, isValueDefinition } = require('./shared');
const { isTestFile } = require('./discovery');
// Entry-point detection loads on first use (fix #375).
let entrypointsModule = null;
const entrypoints = () => (entrypointsModule ||= require('./entrypoints'));
const computeReachability = index => entrypoints().computeReachability(index);
// Public handlers always pass a boolean. A false filter must give the same
// answer before and after a filtered query warms the cache. Direct index
// callers that omit the option can still precompute tags for all sites.
function relationshipReachability(index, options) {
    return (options.unreachableOnly ?? index._reachableSymbols) ? computeReachability(index) : null;
}

const symbolKey = (file, line) => entrypoints().symbolKey(file, line);
const { getLanguageAdapter } = require('../languages');
const { parseOpenCallShape } = require('../languages/rust-value-flow');
const { projectComputedDispatch, declarationSnapshots, writtenReceiverNode, receiverFactory } = require('./ast-analysis');
const { callableContract, classifyChange, baseCounterpart, parseRevision, moduleChange, declaresPlainReturn, declaresNever } = require('./change-kinds');
const { findAccessorReferences } = require('./accessors');

// JS/TS test framework helpers — calls to these bracket a test case.
// Used to flag call sites whose enclosing function is an arrow callback
// passed to one of these (the common pattern in mocha/jest/vitest).

/**
 * Give agents the exact indexed definitions behind a same-name ambiguity.
 * Candidate handles live once on the context result rather than being copied
 * onto every unverified site (a single broad name can have thousands).
 */
function buildAmbiguityCandidates(index, name, selected, unverified) {
    const relevant = (unverified || []).filter(site =>
        site.reason === 'method-ambiguous' || site.reason === 'ambiguous-binding');
    if (relevant.length === 0) return null;
    // reduce, not Math.max(...spread): a broad name on a monorepo can carry
    // enough unverified sites to overflow the argument list.
    const dispatchOwners = relevant.reduce(
        (max, site) => Math.max(max, Number(site.dispatchCandidates) || 0), 0);
    return ambiguityCandidates(name, selected, index.symbols.get(name) || [], dispatchOwners, 12);
}

// Plans expose owners only for method ambiguity. A bare same-name function
// or an ordinary field cannot explain the reported method-owner count.
// Keep every handle in plan JSON. Only the text presentation caps the list.
function planAmbiguityCandidates(index, name, selected, unverified) {
    // Even one method can compete with a selected free function. The group
    // below still requires two distinct handles and an exact owner count.
    const hasOwners = site => site.reason === 'method-ambiguous' && site.dispatchCandidates > 0;
    if (!unverified.some(hasOwners)) return null;
    const { methodOwnerKey } = require('./callers');
    const target = methodOwnerKey(index, selected);
    // A free function can be the pin while the untyped member calls
    // describe other definitions. Keep the pin outside the owner count.
    const owners = new Set(target ? [target] : []);
    const candidates = [selected];
    for (const definition of index.symbols.get(name) || []) {
        const owner = methodOwnerKey(index, definition);
        if (!owner || owner === target) continue;
        owners.add(owner);
        candidates.push(definition);
    }
    // A site may instead describe a narrower, receiver-specific family.
    // Never present the name-wide list as the members of that subset.
    if (!unverified.some(site => hasOwners(site) && site.dispatchCandidates === owners.size)) return null;
    const group = ambiguityCandidates(name, selected, candidates, owners.size);
    if (group && !target) group.selectedIsDispatchOwner = false;
    return group;
}

function ambiguityCandidates(name, selected, candidates, dispatchOwners, limit) {
    const byHandle = new Map();
    for (const definition of candidates) {
        if (!definition.file || !definition.startLine) continue;
        const handle = formatSymbolHandle(definition);
        if (handle && !byHandle.has(handle)) byHandle.set(handle, definition);
    }
    const definitions = [...byHandle.values()]
        .sort((a, b) => {
            const aSelected = a.bindingId === selected.bindingId ||
                (a.file === selected.file && a.startLine === selected.startLine);
            const bSelected = b.bindingId === selected.bindingId ||
                (b.file === selected.file && b.startLine === selected.startLine);
            if (aSelected !== bSelected) return aSelected ? -1 : 1;
            const fileCmp = codeUnitCompare(a.relativePath || a.file, b.relativePath || b.file);
            if (fileCmp !== 0) return fileCmp;
            if (a.startLine !== b.startLine) return a.startLine - b.startLine;
            return codeUnitCompare(a.type, b.type);
        });
    if (definitions.length < 2) return null;
    const items = definitions.slice(0, limit).map(definition => ({
        handle: formatSymbolHandle(definition),
        type: definition.type,
        ...(definition.className && { owner: definition.className }),
        ...(!definition.className && definition.receiver && {
            owner: definition.receiver.replace(/^\*/, ''),
        }),
        ...(!definition.className && !definition.receiver && definition.assignedReceiver && {
            owner: definition.assignedReceiver,
            memberAssignment: true,
        }),
        selected: definition.bindingId === selected.bindingId ||
            (definition.file === selected.file && definition.startLine === selected.startLine),
    }));
    return {
        name,
        totalDefinitions: definitions.length,
        ...(dispatchOwners > 0 && { dispatchOwners }),
        items,
        truncated: definitions.length > items.length,
    };
}

/**
 * Tag each call site with `inTestCase`: its enclosing function is one the
 * language's harness invokes (`getEntryPointKind` says 'test'), or its line
 * sits in a test or suite the file declares (core/test-units.js, the one
 * model of what a test is).
 *
 * Mutates each site in place (sets `site.inTestCase = boolean`).
 */
function tagInTestCase(index, sites) {
    if (!Array.isArray(sites) || sites.length === 0) return;
    const model = require('./test-units').createTestModel(index);
    const kindOf = new Map();
    for (const site of sites) {
        site.inTestCase = false;
        // A call in a test's own callback has no named function around it:
        // the site's file is where it is.
        const sitePath = site.callerFile ||
            (site.file ? (path.isAbsolute(site.file) ? site.file : path.join(index.root, site.file)) : null);
        const fileEntry = sitePath ? index.files.get(sitePath) : null;
        if (!fileEntry) continue;
        if (!kindOf.has(fileEntry.language)) {
            let adapter = null;
            try { adapter = getLanguageAdapter(fileEntry.language); } catch (_) { /* ignore */ }
            kindOf.set(fileEntry.language, adapter && adapter.getEntryPointKind ? adapter.getEntryPointKind : null);
        }
        const classify = kindOf.get(fileEntry.language);
        if (classify && site.callerFile && site.callerStartLine != null) {
            const encl = index.findEnclosingFunction
                ? index.findEnclosingFunction(site.callerFile, site.line, true, site)
                : null;
            if (encl && classify(encl) === 'test') {
                site.inTestCase = true;
                continue;
            }
        }
        if (site.line != null && isTestFile(fileEntry.relativePath, fileEntry.language) &&
            model.unitAt(sitePath, site)) {
            site.inTestCase = true;
        }
    }
}

// ============================================================================
// TRUST SIGNALS: HISTOGRAM + REACHABILITY
// ============================================================================

/**
 * Bucket an ordinal evidence score into 'high' / 'medium' / 'low'.
 * Boundaries are inclusive at the lower end:
 *   confidence > 0.8  → high
 *   0.5 <= c <= 0.8   → medium
 *   c < 0.5           → low
 *
 * @param {number} c - Confidence score (0.0-1.0)
 * @returns {'high'|'medium'|'low'}
 */
function bucketConfidence(c) {
    if (c == null) return 'low';
    if (c > 0.8) return 'high';
    if (c >= 0.5) return 'medium';
    return 'low';
}

/**
 * Build an ordinal evidence histogram from caller/callee edges.
 * Returns null when there are no edges (caller drops the section entirely).
 *
 * @param {Array} edges - Array of objects with `confidence` field
 * @returns {{ high: number, medium: number, low: number, total: number }|null}
 */
function buildHistogram(edges) {
    if (!edges || edges.length === 0) return null;
    const h = { high: 0, medium: 0, low: 0, total: edges.length };
    for (const e of edges) {
        h[bucketConfidence(e.confidence)]++;
    }
    return h;
}

/**
 * Tag a list of caller objects with `reachable: boolean`.
 * Uses (callerFile, callerStartLine) to look up the caller symbol's reachability.
 * Module-level callers (no callerStartLine) are treated as unreachable.
 *
 * @param {Array} callers - Caller objects from findCallers
 * @param {Set<string>} reachableSet - Set of reachable symbol keys
 * @returns {Array} Same callers with `reachable` field added (mutated in place)
 */
function tagCallersReachable(callers, reachableSet) {
    if (!callers) return callers;
    for (const c of callers) {
        if (c.callerFile && c.callerStartLine != null) {
            c.reachable = reachableSet.has(symbolKey(c.callerFile, c.callerStartLine));
        }
        // Module-level callers get NO verdict (fix #256, rich-measured:
        // every examples/*.py module-level `console.print(table)` rendered
        // [unreachable]): the site executes at IMPORT time — function-graph
        // reachability cannot speak for it, and "unreachable" invites
        // deleting live code. Formatters mark only `reachable === false`.
    }
    return callers;
}

/**
 * Tag a list of callee objects with `reachable: boolean`.
 * Callee objects from findCallees have `file` + `startLine` directly.
 *
 * @param {Array} callees - Callee objects from findCallees
 * @param {Set<string>} reachableSet - Set of reachable symbol keys
 * @returns {Array} Same callees with `reachable` field added (mutated in place)
 */
function tagCalleesReachable(callees, reachableSet) {
    if (!callees) return callees;
    for (const c of callees) {
        if (c.file && c.startLine != null) {
            c.reachable = reachableSet.has(symbolKey(c.file, c.startLine));
        } else {
            c.reachable = false;
        }
    }
    return callees;
}

/**
 * Attach side-effect tags to each callee by AST scan of its body.
 * Tags = ['fs', 'network', 'process', 'global_mutation'] subset.
 * Cached per-symbol on the index so repeat queries are cheap.
 */
function tagCalleesSideEffects(index, callees) {
    if (!callees || callees.length === 0) return callees;
    const { sideEffectsFor } = require('./brief');
    for (const c of callees) {
        const tags = sideEffectsFor(index, c);
        if (tags && tags.length > 0) c.sideEffects = tags;
    }
    return callees;
}


/**
 * How many unverified entries get their line text and caller looked up: the
 * rows a formatter prints. Every one with `all`, `top` when it asks for more
 * than the default ten, the engine's default otherwise.
 */
function unverifiedEnrichLimit(all, top) {
    if (all) return Infinity;
    return Number.isInteger(top) && top > paramFact('top', 'unverifiedRows') ? top : undefined;
}

/**
 * Compose the conservation account for a caller query (the tiered
 * caller contract). Claims come from the PRE-display-filter findCallers result —
 * the account reconciles pre-display truth; display filters are reported
 * separately in account.filtered.
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} name - Symbol name
 * @param {Array} rawCallers - findCallers result BEFORE display filters
 *   (carries non-enumerable accountRaw/shadowEntries from collectAccount)
 * @param {object} [filtered] - display-level hide counts { total, byFlag }
 * @returns {object} account (see core/account.js)
 */
function composeAccount(index, name, rawCallers, filtered) {
    const { computeGroundSet, buildAccount } = require('./account');
    const groundSet = computeGroundSet(index, name);
    const accountRaw = rawCallers.accountRaw || { unverifiedLines: [], excludedEntries: [] };

    const confirmedEntries = [];
    const unverifiedEntries = [...accountRaw.unverifiedLines];
    const referenceEntries = [...(accountRaw.referenceEntries || [])];
    const claimByTier = (entry) => {
        if (entry.referenceUse) referenceEntries.push(entry);
        else if (entry.tier === 'unverified') unverifiedEntries.push({ file: entry.file, line: entry.line });
        else confirmedEntries.push({ file: entry.file, line: entry.line });
    };
    for (const c of rawCallers) claimByTier(c);
    for (const s of (rawCallers.shadowEntries || [])) claimByTier(s);
    // Retained unverified-tier entries (routed drops — Phase 3 engine retention)
    for (const u of (rawCallers.unverifiedEntries || [])) {
        if (u.referenceUse) referenceEntries.push(u);
        else unverifiedEntries.push({ file: u.file, line: u.line });
    }

    return buildAccount(index, name, {
        groundSet,
        confirmedEntries,
        unverifiedEntries,
        excludedEntries: accountRaw.excludedEntries,
        referenceEntries,
        filtered,
    });
}

/**
 * Visible entries for ground call-lines no engine candidate claimed
 * (reason `call-not-resolved`). The account already COUNTS them in its
 * unverified total (core/account.js buildAccount); listing them closes the
 * last visible-bucket gap — a real call edge at such a line was conserved
 * in the arithmetic but rendered nowhere (cursive-measured: 24 oracle call
 * edges sat invisible in reportedNonCall). Bare one-liners: file:line +
 * source text, no caller enrichment (the engine had no candidate to enrich).
 */
function callNotResolvedEntries(index, account, options = {}) {
    let entries = (account && account.callNotResolved) || [];
    if (options.exclude && options.exclude.length > 0) {
        entries = entries.filter(e => index.matchesFilters(e.relativePath, { exclude: options.exclude }));
    }
    return entries.map(e => {
        let content = '';
        try {
            content = (index._getFileLines(e.file)[e.line - 1] || '').trim();
        } catch { /* unreadable since scan — keep bare */ }
        return {
            file: e.file,
            relativePath: e.relativePath,
            line: e.line,
            content,
            callerName: null,
            tier: 'unverified',
            reason: 'call-not-resolved',
        };
    });
}

// Ground-only calls are known only after the account has been built. Add
// their hidden rows before finalizing display counts. The ground partition
// itself stays unchanged, including every unverified line.
function finishCallerListing(index, account, options, byFlag) {
    if (!account) return [];
    const visible = callNotResolvedEntries(index, account, options);
    byFlag.exclude += account.callNotResolved.length - visible.length;
    const total = Object.values(byFlag).reduce((sum, count) => sum + count, 0);
    if (total) account.filtered = { total, byFlag };
    return visible;
}

/**
 * Context: quick caller/callee view for a symbol.
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} name - Symbol name
 * @param {object} options - { file, className, includeMethods, includeUncertain, exclude, minConfidence }
 * @returns {object|null}
 */
/**
 * The hint for a constructor handle with no callers whose declaring class
 * is unresolved (fix #421): constructions name the class, and without its
 * definition they cannot be bound to this constructor. Null otherwise: a
 * constructor of a resolved class receives every construction selecting it.
 */
function unownedConstructorHint(index, def, callerCount) {
    if (callerCount > 0 || !def?.className) return null;
    const { isConstructor } = require('./constructor-calls');
    if (!isConstructor(def, index) || require('./class-identity').ownerDefinitionOf(index, def) ||
        !index.getCalleeFiles(def.className)) return null;
    return {
        type: 'hint',
        message: `The class declaring this constructor was not resolved, so constructions of \`${def.className}\` are not bound to it; query \`${def.className}\` for the construction sites.`,
    };
}

function context(index, name, options = {}) {
    index._beginOp();
    try {
    const resolved = index.resolveSymbol(name, { file: options.file, className: options.className, line: options.line });
    let { def, warnings } = resolved;
    if (!def) {
        return null;
    }

    // Default includeMethods like about/impact (fix #234, campaign-measured:
    // the same pinned method was confirmed in about but unverified in
    // context — the tier depended on which command asked): true for method
    // targets, where method calls are the primary invocation form.
    const includeMethods = options.includeMethods ??
        !!(def.isMethod || def.type === 'method' || def.className);

    // show selects the work before resolution. Direct context queries still
    // request both directions. An omitted direction has no rows, histogram,
    // totals or account in the answer, even when the other direction is empty.
    const wantCallers = options.relationshipSections?.has('callers') ?? true;
    const wantCallees = options.relationshipSections?.has('callees') ?? true;
    const stats = { uncertain: 0 };
    const rawCallers = wantCallers ? index.findCallers(name, {
        includeMethods,
        includeUncertain: options.includeUncertain,
        stats,
        separateReferences: options.separateReferences,
        targetDefinitions: [def],
        collectAccount: true,
        // --all lifts the unverified enrichment cap (content + caller
        // lookup), --top moves it with the rows it prints.
        unverifiedEnrichLimit: unverifiedEnrichLimit(options.all, options.maxCallers),
    }) : [];

    // Special handling for class/struct/interface types
    if (['class', 'struct', 'interface', 'type', 'enum', 'record', 'trait', 'namespace']
        .includes(def.type)) {
        const methods = index.findMethodsForType(name, def);
        const { ownerDefinitionOf, classKeyOf } = require('./class-identity');
        const typeKey = classKeyOf(index, def);
        const members = (index.files.get(def.file)?.symbols || []).filter(symbol =>
            symbol.className === def.name &&
            ['field', 'constant', 'state'].includes(symbol.type) &&
            // A member of another same-name type body is not this type's (fix #389).
            (!ownerDefinitionOf(index, symbol) ||
                classKeyOf(index, ownerDefinitionOf(index, symbol)) === typeKey));

        const typeFilteredByFlag = { exclude: 0, minConfidence: 0, unreachableOnly: 0 };
        // Tier partition — same contract as the function path: constructor/usage
        // sites without evidence are visible as unverified, never hidden.
        let typeUnverified = [
            ...rawCallers.filter(c => c.tier === 'unverified'),
            ...(rawCallers.unverifiedEntries || []),
        ];
        let typeCallers = rawCallers.filter(c => c.tier !== 'unverified');
        // Apply exclude filter
        if (options.exclude && options.exclude.length > 0) {
            const before = typeCallers.length + typeUnverified.length;
            typeCallers = typeCallers.filter(c => index.matchesFilters(c.relativePath, { exclude: options.exclude }));
            typeUnverified = typeUnverified.filter(c => index.matchesFilters(c.relativePath, { exclude: options.exclude }));
            typeFilteredByFlag.exclude = before - typeCallers.length - typeUnverified.length;
        }
        const byFileLine = (a, b) => {
            const fa = a.relativePath || a.file || '';
            const fb = b.relativePath || b.file || '';
            if (fa !== fb) return codeUnitCompare(fa, fb);
            return (a.line || 0) - (b.line || 0);
        };
        const callableReferences = callableReferenceSites(index, rawCallers.accountRaw, { exclude: options.exclude }, typeFilteredByFlag);
        const typeAccount = wantCallers ? composeAccount(index, name, rawCallers) : undefined;
        typeUnverified.push(...finishCallerListing(index, typeAccount, options, typeFilteredByFlag));

        typeCallers = [...typeCallers].sort(byFileLine);
        typeUnverified = [...typeUnverified].sort(byFileLine);
        const typeAmbiguityCandidates = buildAmbiguityCandidates(
            index, name, def, typeUnverified);

        const callerTotal = typeCallers.length;
        if (options.maxCallers && options.maxCallers > 0) {
            typeCallers = typeCallers.slice(0, options.maxCallers);
        }
        const result = {
            type: def.type,
            name: name,
            file: def.relativePath,
            startLine: def.startLine,
            endLine: def.endLine,
            methods: methods.map(m => ({
                name: m.name,
                file: m.relativePath,
                line: m.startLine,
                params: m.params,
                returnType: m.returnType,
                receiver: m.receiver
            })),
            members: members.map(member => ({
                name: member.name,
                type: member.type,
                file: member.relativePath,
                line: member.startLine,
            })),
            // Also include places where the type is used in function parameters/returns
            ...(callableReferences.length && { callableReferences }),
            ...(wantCallers && { callers: typeCallers, unverifiedCallers: typeUnverified }),
            ...(typeAmbiguityCandidates && {
                ambiguityCandidates: typeAmbiguityCandidates,
            }),
            meta: { ...(wantCallers && { account: typeAccount, callerTotal }),
                ...(options.all && { all: true }),
                ...(options.maxCallers > 0 && { top: options.maxCallers }) }
        };

        showReceivers(index, name, result, options);
        if (warnings.length > 0) {
            result.warnings = warnings;
        }

        return result;
    }

    // Callee side runs the contract too (v4): uncertain/unresolved calls in
    // the def's scope become VISIBLE unverifiedCallees entries + a conserved
    // per-node calleeAccount instead of silently dropping (#223 machinery).
    const rawCallees = wantCallees ? index.findCallees(def, {
        includeMethods, includeUncertain: options.includeUncertain, stats, collectAccount: true,
    }) : [];
    let callees = rawCallees;
    // Where callers separate references, the callee side names them too: a
    // function this one hands over stays listed, labeled and counted apart.
    const calleeReferences = wantCallees && options.separateReferences
        ? require('./reference-edges').calleeReferenceEdges(index, def, rawCallees) : null;
    if (calleeReferences?.edges.size) {
        callees = callees.map(callee => calleeReferences.edges.has(callee)
            ? { ...callee, ...calleeReferences.edges.get(callee) } : callee);
    }
    // Pre-display-filter result for the conservation account (filters below
    // build new arrays and would lose the non-enumerable accountRaw).
    const filteredByFlag = { exclude: 0, minConfidence: 0, unreachableOnly: 0 };

    // Tier partition (tiered caller contract): `callers` = confirmed tier
    // only; unverified-tier entries (name match without binding/receiver
    // evidence) render in their own section — visible, never silently hidden.
    let unverifiedCallers = [
        ...rawCallers.filter(c => c.tier === 'unverified'),
        ...(rawCallers.unverifiedEntries || []),
    ];
    let callers = rawCallers.filter(c => c.tier !== 'unverified');

    // Apply exclude filter
    if (options.exclude && options.exclude.length > 0) {
        const before = callers.length;
        callers = callers.filter(c => index.matchesFilters(c.relativePath, { exclude: options.exclude }));
        filteredByFlag.exclude = before - callers.length;
        const beforeUnverified = unverifiedCallers.length;
        unverifiedCallers = unverifiedCallers.filter(c => index.matchesFilters(c.relativePath, { exclude: options.exclude }));
        filteredByFlag.exclude += beforeUnverified - unverifiedCallers.length;
        callees = callees.filter(c => index.matchesFilters(c.relativePath, { exclude: options.exclude }));
    }

    // Apply confidence filtering
    let confidenceFiltered = 0;
    if (options.minConfidence > 0) {
        const { filterByConfidence } = require('./confidence');
        const callerResult = filterByConfidence(callers, options.minConfidence);
        const calleeResult = filterByConfidence(callees, options.minConfidence);
        callers = callerResult.kept;
        callees = calleeResult.kept;
        confidenceFiltered = callerResult.filtered + calleeResult.filtered;
        filteredByFlag.minConfidence = callerResult.filtered;
    }

    // Preserve public ordering after grouping and filtering edges.
    const byFileLine = (a, b) => {
        const fa = a.relativePath || a.file || '';
        const fb = b.relativePath || b.file || '';
        if (fa !== fb) return codeUnitCompare(fa, fb);
        return (a.line || 0) - (b.line || 0);
    };
    callers = [...callers].sort(byFileLine);
    unverifiedCallers = [...unverifiedCallers].sort(byFileLine);
    callees = [...callees].sort(compareCallees);

    const reachableSet = relationshipReachability(index, options);
    if (reachableSet) {
        tagCallersReachable(callers, reachableSet);
        tagCalleesReachable(callees, reachableSet);
    }

    // Side-effect tags on callees (lazy-cached per symbol on the index)
    tagCalleesSideEffects(index, callees);

    // Optional: filter to unreachable-only (helps surface dead-path callers/callees)
    if (options.unreachableOnly) {
        const before = callers.length;
        callers = callers.filter(c => c.reachable === false);
        filteredByFlag.unreachableOnly = before - callers.length;
        callees = callees.filter(c => c.reachable === false);
    }

    // Conservation account: reconciles the caller answer against the text
    // ground set (pre-display truth; display-filter hides reported separately).
    const callableReferences = callableReferenceSites(index, rawCallers.accountRaw, options, filteredByFlag);
    const account = wantCallers ? composeAccount(index, name, rawCallers) : undefined;
    const ctxNotResolved = finishCallerListing(index, account, options, filteredByFlag);
    if (ctxNotResolved.length > 0) {
        unverifiedCallers = [...unverifiedCallers, ...ctxNotResolved].sort(byFileLine);
    }

    const callerHistogram = wantCallers && buildHistogram(callers);
    const calleeHistogram = wantCallees && buildHistogram(callees);
    const ambiguityCandidates = buildAmbiguityCandidates(
        index, name, def, unverifiedCallers);
    const callerTotal = callers.length;
    const calleeTotal = callees.length;
    if (options.maxCallers && options.maxCallers > 0) {
        callers = callers.slice(0, options.maxCallers);
    }
    if (options.maxCallees && options.maxCallees > 0) {
        callees = callees.slice(0, options.maxCallees);
    }

    const filesInScope = new Set([def.file]);
    callers.forEach(c => filesInScope.add(c.file));
    callees.forEach(c => filesInScope.add(c.file));
    let dynamicImports = 0;
    for (const f of filesInScope) {
        const fe = index.files.get(f);
        if (fe?.dynamicImports) dynamicImports += fe.dynamicImports;
    }

    const result = {
        function: name,
        file: def.relativePath,
        startLine: def.startLine,
        endLine: def.endLine,
        params: def.params,
        returnType: def.returnType,
        ...(wantCallers && { callers }),
        ...(callableReferences.length && { callableReferences }),
        ...(wantCallers && { unverifiedCallers }),
        ...(ambiguityCandidates && { ambiguityCandidates }),
        ...(wantCallees && { callees, unverifiedCallees: rawCallees.unverifiedCallees || [] }),
        ...(rawCallees.initializerReviews?.length && { initializerReviews: rawCallees.initializerReviews }),
        ...(wantCallers && { callerHistogram }),
        ...(wantCallees && { calleeHistogram }),
        meta: {
            complete: stats.uncertain === 0 && dynamicImports === 0 && confidenceFiltered === 0,
            skipped: 0,
            dynamicImports,
            uncertain: stats.uncertain,
            confidenceFiltered,
            includeMethods: !!includeMethods,
            projectLanguage: index._getPredominantLanguage(),
            ...(wantCallers && { account }),
            ...(wantCallees && { calleeAccount: calleeReferences?.siteCount
                ? { ...rawCallees.calleeAccount, referenceSites: calleeReferences.siteCount } : rawCallees.calleeAccount }),
            ...(wantCallers && { callerTotal }),
            ...(wantCallees && { calleeTotal }),
            // No detected entry points (e.g. library code) — reachability
            // markers are meaningless and suppressed by formatters. Omit the
            // field when the optional enrichment was not requested.
            ...(reachableSet && {
                hasEntrypoints: reachableSet.size > 0,
            }),
            ...(options.all && { all: true }),
            ...(options.maxCallers > 0 && { top: options.maxCallers }),
            // Structural facts for reliability hints
            ...(def.isMethod && { isMethod: true }),
            ...(def.className && { className: def.className }),
            ...(def.receiver && { receiver: def.receiver })
        }
    };

    showReceivers(index, name, result, options);
    // A constructor handle lists the constructions that select it (fix
    // #417). Only a constructor whose declaring class is unresolved cannot
    // receive them; its class handle still has the sites (fix #421).
    const unownedHint = wantCallers && unownedConstructorHint(index, def, callers.length);
    if (unownedHint) warnings.push(unownedHint);

    if (warnings.length > 0) {
        result.warnings = warnings;
    }

    return result;
    } finally { index._endOp(); }
}

/**
 * Smart extraction: function + dependencies inline.
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} name - Symbol name
 * @param {object} options - { file, className, includeMethods, includeUncertain, withTypes }
 * @returns {object|null}
 */
function smart(index, name, options = {}) {
    index._beginOp();
    try {
    const { def } = index.resolveSymbol(name, { file: options.file, className: options.className, line: options.line });
    if (!def) {
        return null;
    }
    const code = index.extractCode(def);
    const stats = { uncertain: 0 };
    // Method-target default like about/impact/context (fix #234).
    const includeMethods = options.includeMethods ??
        !!(def.isMethod || def.type === 'method' || def.className);
    // Callee contract (v4): uncertain/unresolved calls surface as visible
    // unverifiedCallees + a conserved calleeAccount, never a silent drop.
    const callees = index.findCallees(def, { includeMethods, includeUncertain: options.includeUncertain, stats, collectAccount: true });

    const filesInScope = new Set([def.file]);
    callees.forEach(c => filesInScope.add(c.file));
    let dynamicImports = 0;
    for (const f of filesInScope) {
        const fe = index.files.get(f);
        if (fe?.dynamicImports) dynamicImports += fe.dynamicImports;
    }

    // Extract code for each dependency, excluding the exact same function
    // (but keeping same-name overloads, e.g. Java toJson(Object) vs toJson(Object, Class))
    const defBindingId = def.bindingId;
    const dependencies = callees
        .filter(callee => callee.bindingId !== defBindingId)
        .map(callee => ({
            ...callee,
            code: index.extractCode(callee)
        }));

    // Find type definitions if requested
    const types = [];
    if (options.withTypes) {
        // Look for type annotations in params/return type
        const typeNames = index.extractTypeNames(def);
        for (const typeName of typeNames) {
            const typeSymbols = index.symbols.get(typeName);
            if (typeSymbols) {
                for (const sym of typeSymbols) {
                    if (['type', 'interface', 'class', 'struct'].includes(sym.type)) {
                        types.push({
                            ...sym,
                            code: index.extractCode(sym)
                        });
                    }
                }
            }
        }
    }

    const smartUnverified = callees.unverifiedCallees || [];
    return {
        target: {
            ...def,
            code
        },
        dependencies,
        types,
        unverifiedCallees: smartUnverified,
        ...(callees.initializerReviews?.length && { initializerReviews: callees.initializerReviews }),
        meta: {
            complete: stats.uncertain === 0 && dynamicImports === 0 && smartUnverified.length === 0,
            skipped: 0,
            dynamicImports,
            uncertain: stats.uncertain,
            projectLanguage: index._getPredominantLanguage(),
            calleeAccount: callees.calleeAccount
        }
    };
    } finally { index._endOp(); }
}

/**
 * Detect completeness signal metadata for the project.
 *
 * @param {object} index - ProjectIndex instance
 * @returns {object} { complete, warnings, projectLanguage }
 */
function detectCompleteness(index) {
    // Return cached result if available
    if (index._completenessCache) {
        return index._completenessCache;
    }

    const warnings = [];
    let dynamicImports = 0;
    let evalUsage = 0;
    let reflectionUsage = 0;
    let computedDispatchUsage = 0;
    const computedDispatch = projectComputedDispatch(index);

    for (const [filePath, fileEntry] of index.files) {
        // Skip node_modules - we don't care about their patterns
        if (filePath.includes('node_modules')) continue;

        if (langTraits(fileEntry.language)?.hasDynamicImports) {
            // Dynamic imports: use the parser's structural count — the SAME
            // source `doctor` uses — instead of a text regex. The old
            // /import\s*\(/ matched Python grouped imports `from x import
            // (...)`, flashing a false "N dynamic imports" incompleteness
            // warning on essentially every Python project (field-report #2,
            // reviewer-confirmed: doctor and about now agree on one count).
            dynamicImports += fileEntry.dynamicImports || 0;
        }

        // eval/exec and reflection: the two numbers `doctor` reports, counted
        // in each file's tree when it was indexed (core/reflection.js), so
        // the footer and the trust report never diverge and no file is read.
        evalUsage += fileEntry.evalUses || 0;
        reflectionUsage += fileEntry.reflectionUses || 0;
        computedDispatchUsage += computedDispatch.get(filePath)?.length || 0;
    }

    if (dynamicImports > 0) {
        warnings.push({
            type: 'dynamic_imports',
            count: dynamicImports,
            message: `${dynamicImports} dynamic import(s) detected - some dependencies may be missed`
        });
    }

    if (evalUsage > 0) {
        warnings.push({
            type: 'eval',
            count: evalUsage,
            message: `${evalUsage} eval/exec usage(s) detected - dynamically generated code not analyzed`
        });
    }

    if (reflectionUsage > 0) {
        warnings.push({
            type: 'reflection',
            count: reflectionUsage,
            message: `${reflectionUsage} reflection usage(s) detected - dynamic attribute access not tracked`
        });
    }

    if (computedDispatchUsage > 0) {
        warnings.push({
            type: 'computed_dispatch',
            count: computedDispatchUsage,
            message: `${computedDispatchUsage} computed dispatch call(s) detected - runtime-selected members are not statically attributable`,
        });
    }

    index._completenessCache = {
        complete: warnings.length === 0,
        warnings,
        projectLanguage: index._getPredominantLanguage()
    };

    return index._completenessCache;
}

/**
 * Find related functions — same file, similar names, shared dependencies.
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} name - Function name
 * @param {object} options - { file, className, top, all }
 * @returns {object|null}
 */
function related(index, name, options = {}) {
    index._beginOp();
    try {
    const { def } = index.resolveSymbol(name, { file: options.file, className: options.className, line: options.line });
    if (!def) {
        return null;
    }
    const related = {
        // Advisory command (v4 two-tier surface): ranked similarity
        // heuristics, not a verified claim — formatters print the label,
        // JSON consumers read the field.
        advisory: 'similarity-heuristics',
        target: {
            name: def.name,
            file: def.relativePath,
            line: def.startLine,
            type: def.type
        },
        sameFile: [],
        similarNames: [],
        sharedCallers: [],
        sharedCallees: []
    };

    // 1. Same file functions (sorted by proximity to target)
    const fileEntry = index.files.get(def.file);
    if (fileEntry) {
        for (const sym of fileEntry.symbols) {
            if (sym.name !== name && !NON_CALLABLE_TYPES.has(sym.type)) {
                related.sameFile.push({
                    name: sym.name,
                    line: sym.startLine,
                    params: sym.params
                });
            }
        }
        // Sort by distance from target function (nearest first)
        related.sameFile.sort((a, b) =>
            Math.abs(a.line - def.startLine) - Math.abs(b.line - def.startLine)
        );
        // --top caps every section the same way (fix #230 — sameFile ignored
        // it, so JSON consumers got the full list while similarNames et al.
        // were capped).
        const sameFileLimit = options.top || (options.all ? Infinity : 10);
        related.sameFileTotal = related.sameFile.length;
        if (related.sameFile.length > sameFileLimit) related.sameFile = related.sameFile.slice(0, sameFileLimit);
    }

    // 2. Similar names (shared prefix/suffix, camelCase similarity)
    const nameParts = name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split('_');
    for (const [symName, symbols] of index.symbols) {
        if (symName === name) continue;
        const symParts = symName.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split('_');

        // Check for shared parts (require >=50% of the longer name to match)
        const sharedParts = nameParts.filter(p => symParts.includes(p) && p.length > 3);
        const maxParts = Math.max(nameParts.length, symParts.length);
        if (sharedParts.length > 0 && sharedParts.length / maxParts >= 0.5) {
            const sym = symbols[0];
            related.similarNames.push({
                name: symName,
                file: sym.relativePath,
                line: sym.startLine,
                sharedParts,
                type: sym.type
            });
        }
    }
    // Sort by number of shared parts
    related.similarNames.sort((a, b) => b.sharedParts.length - a.sharedParts.length);
    const similarLimit = options.top || (options.all ? Infinity : 10);
    related.similarNamesTotal = related.similarNames.length;
    if (related.similarNames.length > similarLimit) related.similarNames = related.similarNames.slice(0, similarLimit);

    // 3. Shared callers - functions called by the same callers
    // Cap findCallers to avoid O(hundreds × findCallees) on ambiguous names
    const maxSharedCallerScan = options.all ? 50 : 20;
    const myCallersRaw = index.findCallers(name, { maxResults: maxSharedCallerScan * 3 });
    const myCallers = new Set(myCallersRaw.map(c => c.callerName).filter(Boolean));
    if (myCallers.size > 0) {
        const callerCounts = new Map();
        const calleeCache = new Map();
        let scannedCallers = 0;
        for (const callerName of myCallers) {
            if (scannedCallers >= maxSharedCallerScan) break;
            const callerDef = index.symbols.get(callerName)?.[0];
            if (callerDef) {
                let callees = calleeCache.get(callerName);
                if (!callees) {
                    callees = index.findCallees(callerDef);
                    calleeCache.set(callerName, callees);
                }
                scannedCallers++;
                for (const callee of callees) {
                    if (callee.name !== name) {
                        callerCounts.set(callee.name, (callerCounts.get(callee.name) || 0) + 1);
                    }
                }
            }
        }
        // Sort by shared caller count
        const maxShared = options.top || (options.all ? Infinity : 5);
        const allSorted = Array.from(callerCounts.entries())
            .sort((a, b) => b[1] - a[1]);
        related.sharedCallersTotal = allSorted.length;
        const sorted = allSorted.slice(0, maxShared);
        for (const [symName, count] of sorted) {
            const sym = index.symbols.get(symName)?.[0];
            if (sym) {
                related.sharedCallers.push({
                    name: symName,
                    file: sym.relativePath,
                    line: sym.startLine,
                    sharedCallerCount: count
                });
            }
        }
    }

    // 4. Shared callees - functions that call the same things
    // Optimized: instead of computing callees for every symbol (O(N*M)),
    // find who else calls each of our callees (O(K) where K = our callee count)
    if (def.type === 'function' || def.params !== undefined) {
        const myCallees = index.findCallees(def);
        const myCalleeNames = new Set(myCallees.map(c => c.name));
        if (myCalleeNames.size > 0) {
            const calleeCounts = new Map();
            // Cap callee scan to avoid O(callees × findCallers) explosion
            const maxCalleeScan = options.all ? 30 : 15;
            let scannedCallees = 0;
            for (const calleeName of myCalleeNames) {
                if (scannedCallees >= maxCalleeScan) break;
                scannedCallees++;
                // Find other functions that also call this callee
                const callers = index.findCallers(calleeName, { maxResults: 50 });
                for (const caller of callers) {
                    if (caller.callerName && caller.callerName !== name) {
                        calleeCounts.set(caller.callerName, (calleeCounts.get(caller.callerName) || 0) + 1);
                    }
                }
            }
            // Sort by shared callee count
            const allSorted = Array.from(calleeCounts.entries())
                .sort((a, b) => b[1] - a[1]);
            related.sharedCalleesTotal = allSorted.length;
            const sorted = allSorted.slice(0, options.top || (options.all ? Infinity : 5));
            for (const [symName, count] of sorted) {
                const sym = index.symbols.get(symName)?.[0];
                if (sym) {
                    related.sharedCallees.push({
                        name: symName,
                        file: sym.relativePath,
                        line: sym.startLine,
                        sharedCalleeCount: count
                    });
                }
            }
        }
    }

    return related;
    } finally { index._endOp(); }
}

/**
 * Impact analysis — what call sites need updating if a function changes.
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} name - Function name
 * @param {object} options - { file, className, exclude, top }
 * @returns {object|null}
 */
// Kinds whose dependents include annotation/reference sites (fix #345):
// every type declaration. A class or struct is also constructed: its
// constructions are call sites of the caller band, every other token naming
// it (annotations, bases, casts, qualifiers, imports) a type reference
// (fix #428).
const TYPE_REFERENCE_KINDS = new Set(['class', 'struct', 'interface', 'type', 'enum', 'trait', 'record', 'union']);
// Tokens that declare the type (its own name, its constructors' names).
const TYPE_DECLARATION_ROLES = new Set(['decl', 'ctor', 'ctor-qualified', 'pin-binding']);

/**
 * The type reference band of a type definition (fixes #345, #428): every
 * token naming the type on the name's ground lines, decided by the
 * type-rename lookup (core/type-references.js, the language's own name
 * lookup: lexical shadows, type parameters, imports, packages, namespaces,
 * include closures). A token the lookup proves names the type is confirmed,
 * one it cannot settle is unverified with its reason, one naming something
 * else is excluded with its reason. Tokens at call sites (constructions)
 * belong to the caller band and declaration tokens to the definitions; the
 * account partitions all of them.
 */
function findTypeReferences(index, name, def, options = {}) {
    if (!def || !TYPE_REFERENCE_KINDS.has(def.type) || def.isMethod) return null;
    const { TypeReferenceResolver, typeReferenceSites, csharpAttributeShortSites } = require('./type-references');
    const { computeGroundSet } = require('./account');
    const { getCachedCalls, _recordIsNoCall } = require('./callers');
    const resolver = new TypeReferenceResolver(index, def, name);
    resolver.collectRoles = true;
    const ground = computeGroundSet(index, name);
    const scopedGround = options.files ? { ...ground,
        perFile: new Map([...ground.perFile].filter(([file]) => options.files.has(file))) } : ground;
    const { files } = typeReferenceSites(index, def, name, scopedGround, resolver);
    const confirmed = [], unverified = [], excluded = [];
    let tokens = 0, lineCount = 0, textLines = 0, constructions = 0, declarations = 0;
    const scannedFiles = new Set();
    const roleKind = role => role === 'value' || role === 'shorthand' ? 'value' : role === 'import' ? 'import'
        : role === 'string-annotation' ? 'annotation-string' : role === 'doc-cref' ? 'doc-reference'
            : role === 'member' ? 'member' : 'type';
    for (const [absoluteFile, info] of [...files].sort((a, b) => codeUnitCompare(a[1].relativePath, b[1].relativePath))) {
        const file = info.relativePath;
        if (!index.matchesFilters(file, options) || options.files && !options.files.has(absoluteFile)) continue;
        // One split of the file and one grouping of its call records by line.
        let fileLines;
        try { fileLines = index._getFileLines(absoluteFile) || []; } catch { fileLines = []; }
        let callsByLine = null;
        for (const [line, slot] of [...info.lines].sort((a, b) => a[0] - b[0])) {
            const expression = String(fileLines[line - 1] || '').trim();
            if (slot.tokens === 0 && slot.reviews.length === 0) {
                if (slot.text && !slot.macroBody) { textLines++; continue; }
                // The name outside every parsed token and comment: code the
                // lookup cannot read (a macro body, an unparsed region).
                lineCount++;
                scannedFiles.add(absoluteFile);
                unverified.push({ file, line, expression, kind: 'unparsed',
                    reason: slot.unparsedReason || (slot.macroBody ? 'macro-body' : 'unparsed-occurrence'), tier: 'unverified' });
                continue;
            }
            if (slot.tokens > 0) { lineCount++; scannedFiles.add(absoluteFile); }
            tokens += slot.tokens;
            // Call-site tokens of the line: the construction records' name
            // columns; records without a column, by the token's AST position.
            if (!callsByLine) {
                callsByLine = new Map();
                for (const call of getCachedCalls(index, absoluteFile) || []) {
                    if (call.name !== name && !(call.receiverIsTypeQualified && call.receiver === name)) continue;
                    if (!callsByLine.has(call.line)) callsByLine.set(call.line, []);
                    callsByLine.get(call.line).push(call);
                }
            }
            // A cast or a member initializer spelled like a call is no call.
            // A static member call through the type (`Key.get(..)`, Java and
            // C#) is a type-qualifier site of the caller band too.
            const lineCalls = (callsByLine.get(line) || []).filter(call => !_recordIsNoCall(index, absoluteFile, call));
            // A default or list initialization (`Foo y;`, `Foo z{}`, fix
            // #421) is recorded at its declarator and a qualified call at its
            // member: the type token is the nearest name token before it.
            const lineTokens = [...slot.edits, ...slot.reviews.map(review => review.column),
                ...(slot.skipColumns || [])].filter(Number.isInteger).sort((a, b) => a - b);
            const callColumns = new Set(lineCalls.map(call => {
                const column = call.column ?? call.callSite?.column;
                const before = call.name !== name || ['default', 'list'].includes(call.constructorSyntax);
                if (!Number.isInteger(column) || !before || lineTokens.includes(column)) return column;
                return lineTokens.filter(token => token < column).pop();
            }).filter(Number.isInteger));
            const columnless = lineCalls.some(call => !Number.isInteger(call.column ?? call.callSite?.column));
            const atCall = column => callColumns.has(column) ||
                (columnless && (slot.constructionColumns || []).includes(column));
            const roleAt = column => slot.roles?.get(column);
            const site = (column, extra) => ({ file, line, ...(Number.isInteger(column) && { column }), expression, ...extra });
            for (const column of slot.edits) {
                const role = roleAt(column);
                if (TYPE_DECLARATION_ROLES.has(role)) { declarations++; continue; }
                if (atCall(column)) { constructions++; continue; }
                confirmed.push(site(column, { kind: roleKind(role), tier: 'confirmed' }));
            }
            for (const review of slot.reviews) {
                if (Number.isInteger(review.column) && atCall(review.column)) { constructions++; continue; }
                unverified.push(site(review.column, { kind: roleKind(roleAt(review.column)),
                    reason: review.reason || 'unresolved', tier: 'unverified' }));
            }
            for (const column of slot.skipColumns || []) {
                if (atCall(column)) { constructions++; continue; }
                excluded.push(site(column, { reason: slot.skipReasons?.get(column) || 'other-declaration' }));
            }
        }
    }
    // C# applies `XAttribute` as `[X]` (fix #390): the short spellings.
    let attributeTokens = 0;
    for (const short of csharpAttributeShortSites(index, def, name)) {
        if (!index.matchesFilters(short.relativePath, options) || options.files && !options.files.has(short.file)) continue;
        attributeTokens++;
        const entry = { file: short.relativePath, line: short.line, column: short.column,
            expression: (index.getLineContent(short.file, short.line) || '').trim(), kind: 'attribute' };
        if (short.verdict === 'yes') confirmed.push({ ...entry, tier: 'confirmed' });
        else if (short.verdict === 'unknown') unverified.push({ ...entry, reason: short.reason || 'unresolved', tier: 'unverified' });
        else excluded.push({ ...entry, reason: short.reason || 'other-declaration' });
    }
    const bySite = (a, b) => codeUnitCompare(a.file, b.file) || a.line - b.line || (a.column ?? -1) - (b.column ?? -1);
    confirmed.sort(bySite); unverified.sort(bySite);
    const byFile = new Map();
    for (const entry of confirmed) {
        if (!byFile.has(entry.file)) byFile.set(entry.file, []);
        byFile.get(entry.file).push(entry);
    }
    const tokenSites = unverified.filter(entry => entry.kind !== 'unparsed').length;
    const allTokens = tokens + attributeTokens;
    const decided = confirmed.length + tokenSites + excluded.length + constructions + declarations;
    return {
        owner: def.type,
        confirmedCount: confirmed.length,
        unverifiedCount: unverified.length,
        totalCandidates: confirmed.length + unverified.length,
        byFile: [...byFile.entries()].map(([file, sites]) => ({ file, count: sites.length, sites })),
        unverifiedSites: unverified,
        excluded: {
            total: excluded.length,
            byReason: excluded.reduce((out, entry) => { out[entry.reason] = (out[entry.reason] || 0) + 1; return out; }, {}),
        },
        account: {
            tokens: allTokens, lines: lineCount, files: scannedFiles.size, textLines,
            confirmed: confirmed.length, unverified: tokenSites, unparsedLines: unverified.length - tokenSites,
            excluded: excluded.length, constructions, declarations,
            ...(attributeTokens > 0 && { attributeTokens }),
            conserved: decided === allTokens,
        },
    };
}

// The why of an unverified caller (reason, dispatch family, reflection
// pattern), carried the same way whether the engine tiered the entry in its
// result list or routed it separately: `show` lists both with it.
function unverifiedDetail(entry) {
    return {
        ...(entry.reason && { reason: entry.reason }),
        ...(entry.dispatchVia && { dispatchVia: entry.dispatchVia }),
        ...(entry.dispatchCandidates != null && { dispatchCandidates: entry.dispatchCandidates }),
        ...(entry.reflectionPattern && { reflectionPattern: entry.reflectionPattern }),
        ...(entry.reflectionScope && { reflectionScope: entry.reflectionScope }),
    };
}

// A file symbol alone can be a member or a block-local function (#569).
// Require its exact declaration, following only transparent wrappers out
// to the module. Never borrow a declaration from the same source line.
function moduleFactory(root, def) {
    const { sameNode } = require('../languages/utils');
    const span = def.sourceSpan;
    if (!root || !Number.isInteger(span?.start) || !Number.isInteger(span.end) ||
        span.start < 0 || span.end <= span.start || span.end > root.endIndex) return false;
    let node = root.descendantForIndex(span.start, span.end - 1);
    if (node?.startIndex !== span.start || node.endIndex !== span.end) return false;
    let name;
    if (node.type === 'decorated_definition') {
        name = node.childForFieldName('definition')?.childForFieldName('name');
    } else if (['arrow_function', 'function_expression', 'generator_function'].includes(node.type)) {
        while (node.parent?.type === 'parenthesized_expression') node = node.parent;
        const binding = node.parent;
        if (binding?.type !== 'variable_declarator' || !sameNode(binding.childForFieldName('value'), node)) return false;
        name = binding.childForFieldName('name');
        node = binding.parent;
        if (!['lexical_declaration', 'variable_declaration'].includes(node?.type)) return false;
    } else {
        name = node.childForFieldName('name') || node.childForFieldName('declarator');
        while (name && name.type !== 'identifier') name = name.childForFieldName('declarator');
    }
    if (node.parent?.type === 'export_statement') node = node.parent;
    return name?.type === 'identifier' && name.text === def.name && sameNode(node.parent, root);
}

// Inline scripts share a syntax tree. Only classic scripts share names.
function sameScriptScope(index, file, def, fn, memo) {
    const language = index.files.get(file)?.language;
    const readScopes = langTraits(language)?.valueScopes;
    if (!readScopes) return true;
    if (!memo.has('scripts')) {
        try { memo.set('scripts', readScopes(index._readFile(file), getParser(language))); }
        catch { memo.set('scripts', []); }
    }
    const scope = (row, column) => memo.get('scripts').find(s =>
        (row > s.startRow || row === s.startRow && column >= s.startCol) &&
        (row < s.endRow || row === s.endRow && column < s.endCol));
    const declared = scope(def.sourceSpan.startLine - 1, def.sourceSpan.startColumn);
    const used = scope(fn.startPosition.row, fn.startPosition.column);
    return declared && used && (declared === used || !declared.module && !used.module);
}

// A navigation hint only. The declaration may be rebound and says
// nothing about the identity or type of the object returned by the call.
function receiverFactoryHint(index, node, file, language, memo) {
    const fn = receiverFactory(node);
    if (!fn) return null;
    const defs = (index.symbols.get(fn.text) || []).filter(d => d.file === file);
    if (defs.length !== 1 || defs[0].type !== 'function' ||
        defs[0].className || defs[0].receiver || defs[0].lexicalScopeStartLine) return null;
    const { referenceScope } = require('../languages/lexical-scope');
    const def = defs[0];
    if (referenceScope(fn, language, memo) !== 'module') return null;
    if (!memo.has(def)) memo.set(def, moduleFactory(fn.tree?.rootNode, def));
    return memo.get(def) && sameScriptScope(index, file, def, fn, memo) ? formatSymbolHandle(def) : null;
}

// The heading counts spellings, never objects. Read each site's exact AST
// span: lookup may already have replaced a local alias by its field path.
function groupUnverifiedReceivers(index, name, sites) {
    const groups = new Map();
    let previousFile, root, file, language, memo;
    for (const site of sites) {
        const span = site.provenance?.facts?.site;
        if (!span || (span.start == null && span.column == null)) continue;
        if (previousFile !== site.file) {
            previousFile = site.file;
            root = null;
            file = path.resolve(index.root, site.file);
            language = index.files.get(file)?.language;
            memo = new Map();
            if (!language) continue;
            try {
                const source = index._readFile(file);
                const embedded = langTraits(language)?.embeddedSyntax;
                root = embedded ? require('./source-memo').parsedSource(embedded.language,
                    embedded.source(source, getParser(language)))?.rootNode :
                    index._getParsedTree(file, source, language)?.rootNode;
                if (embedded) language = embedded.language;
            } catch { continue; }
        }
        const receiver = writtenReceiverNode(root, span, name);
        if (!receiver) continue;
        const expression = receiver.text;
        site.receiverExpression = expression;
        const group = groups.get(expression);
        if (!group) {
            const inspect = receiverFactoryHint(index, receiver, file, language, memo);
            groups.set(expression, { expression, count: 1, ...(inspect && { inspect }) });
        } else {
            group.count++;
            // One shadowed occurrence or a different declaration makes a
            // common source hint misleading. Keep the spelling count alone.
            if (group.inspect && group.inspect !== receiverFactoryHint(index, receiver, file, language, memo)) {
                delete group.inspect;
            }
        }
    }
    return [...groups.values()]
        .sort((a, b) => b.count - a.count || codeUnitCompare(a.expression, b.expression));
}

// Enrich only the public show answer. Do not write presentation
// fields onto cached caller entries shared by other queries.
function showReceivers(index, name, result, options) {
    if (!options.receiverHints || !result.unverifiedCallers?.length) return;
    result.unverifiedCallers = result.unverifiedCallers.map(site => ({ ...site }));
    const groups = groupUnverifiedReceivers(index, name, result.unverifiedCallers);
    if (groups.length) result.unverifiedReceivers = groups;
}

function callableReferenceSites(index, accountRaw, options = {}, hidden) {
    const entries = accountRaw?.referenceEntries || [];
    if (!entries.length) return [];
    const reachable = options.unreachableOnly ? computeReachability(index) : null;
    const sites = [];
    for (const entry of entries) {
        const { file, relativePath, line, column, content, tier, referenceUse, referenceConsumer, reason, resolution, provenance } = entry;
        let filtered;
        if (options.exclude?.length && !index.matchesFilters(relativePath, { exclude: options.exclude })) filtered = 'exclude';
        else if (tier !== 'unverified' && options.minConfidence > 0 && entry.confidence < options.minConfidence) filtered = 'minConfidence';
        else if (tier !== 'unverified' && reachable && (!entry.callerStartLine ||
            reachable.has(symbolKey(file, entry.callerStartLine)))) filtered = 'unreachableOnly';
        if (filtered) {
            if (hidden) hidden[filtered]++;
            continue;
        }
        sites.push({
            file: relativePath, line, ...(column != null && { column }), expression: (content || '').trim(),
            tier, referenceUse, ...(referenceConsumer && { referenceConsumer }),
            ...(reason && { reason }), resolution, provenance,
        });
    }
    return sites.sort((a, b) => codeUnitCompare(a.file, b.file) || a.line - b.line || (a.column || 0) - (b.column || 0));
}

function impact(index, name, options = {}) {
    index._beginOp();
    try {
    const { def, warnings } = index.resolveSymbol(name, { file: options.file, className: options.className, line: options.line });
    if (!def) {
        return null;
    }
    const defIsMethod = def.isMethod || def.type === 'method' || def.className || def.receiver;
    // Keep the legacy enclosing-function fallback for standalone functions.
    // A type can also be called, through its constructors.
    const TYPE_DEF_KINDS = new Set(['class', 'struct', 'interface', 'type',
        'enum', 'trait', 'impl', 'record', 'namespace']);
    const defIsTypeDef = TYPE_DEF_KINDS.has(def.type);

    // Method, constructor and free-function callers have already gone through
    // the same binding, receiver and ownership checks. Keep the resolved site
    // (whole call or callee span) through argument extraction. A line alone
    // cannot distinguish two receivers, nested calls or import aliases.
    const callerResults = index.findCallers(name, {
        includeMethods: true,
        includeUncertain: options.includeUncertain ?? false,
        targetDefinitions: [def],
        collectAccount: true, separateReferences: true,
        unverifiedEnrichLimit: unverifiedEnrichLimit(options.all, options.top),
    });
    const impactAccountRaw = callerResults.accountRaw;
    const impactRoutedUnverified = callerResults.unverifiedEntries || [];
    const standalone = !options.className && !defIsMethod && !defIsTypeDef;
    let callSites = [];
    try {
        for (const call of callerResults) {
            const analysis = index.analyzeCallSite(call, name);
            callSites.push({
                file: call.relativePath,
                line: call.line,
                expression: call.content.trim(),
                callerName: standalone && !call.callerName
                    ? index.findEnclosingFunction(call.file, call.line) : call.callerName,
                callerFile: call.callerFile,
                callerStartLine: call.callerStartLine,
                confidence: call.confidence,
                evidenceScore: call.evidenceScore,
                scoreKind: call.scoreKind,
                resolution: call.resolution,
                ...(call.provenance && { provenance: call.provenance }),
                ...(call.siteProvenance && { siteProvenance: call.siteProvenance }),
                ...(call.tier && { tier: call.tier }),
                ...unverifiedDetail(call),
                ...analysis
            });
        }
    } finally {
        index._clearTreeCache();
    }

    // Tier partition: confirmed sites stay in callSites; unverified-tier sites
    // (incl. engine-routed retained drops) render in their own section.
    let unverifiedSites = callSites.filter(s => s.tier === 'unverified');
    callSites = callSites.filter(s => s.tier !== 'unverified');
    for (const u of impactRoutedUnverified) {
        unverifiedSites.push({
            file: u.relativePath,
            line: u.line,
            expression: (u.content || '').trim(),
            callerName: u.callerName ?? null,
            confidence: u.confidence,
            evidenceScore: u.evidenceScore,
            scoreKind: u.scoreKind,
            resolution: u.resolution,
            ...(u.provenance && { provenance: u.provenance }),
            ...(u.siteProvenance && { siteProvenance: u.siteProvenance }),
            tier: 'unverified',
            ...unverifiedDetail(u),
        });
    }
    unverifiedSites.sort((a, b) => {
        if (a.file !== b.file) return codeUnitCompare(a.file, b.file);
        return (a.line || 0) - (b.line || 0);
    });

    // Apply exclude filter
    const impactFilteredByFlag = { exclude: 0, unreachableOnly: 0 };
    let filteredSites = callSites;
    if (options.exclude && options.exclude.length > 0) {
        filteredSites = callSites.filter(s => index.matchesFilters(s.file, { exclude: options.exclude }));
        impactFilteredByFlag.exclude = callSites.length - filteredSites.length;
        const beforeUnverified = unverifiedSites.length;
        unverifiedSites = unverifiedSites.filter(s => index.matchesFilters(s.file, { exclude: options.exclude }));
        impactFilteredByFlag.exclude += beforeUnverified - unverifiedSites.length;
    }

    const impactReachable = relationshipReachability(index, options);
    if (impactReachable) {
        for (const site of filteredSites) {
            if (site.callerFile && site.callerStartLine != null) {
                site.reachable = impactReachable.has(
                    symbolKey(site.callerFile, site.callerStartLine));
            }
            // Module-level sites: no verdict — import-time execution (fix #256).
        }
    }
    if (options.unreachableOnly) {
        const before = filteredSites.length;
        filteredSites = filteredSites.filter(s => s.reachable === false);
        impactFilteredByFlag.unreachableOnly = before - filteredSites.length;
    }
    const callerHistogram = buildHistogram(filteredSites);

    // Conservation account: claims from ALL call sites (pre-display filters,
    // pre-top truncation) plus engine-recorded drops.
    const callableReferences = callableReferenceSites(index, impactAccountRaw, options, impactFilteredByFlag);
    const impactAccount = (() => {
        const { computeGroundSet, buildAccount } = require('./account');
        const groundSet = computeGroundSet(index, name);
        const confirmedEntries = [];
        const unverifiedEntries = [...(impactAccountRaw?.unverifiedLines || [])];
        for (const u of impactRoutedUnverified) unverifiedEntries.push({ file: u.file, line: u.line });
        for (const { file, line, tier } of callerResults) {
            const claim = { file, line, tier };
            if (tier === 'unverified') unverifiedEntries.push(claim);
            else confirmedEntries.push(claim);
        }
        const excludedEntries = impactAccountRaw?.excludedEntries || [];
        return buildAccount(index, name, {
            groundSet,
            confirmedEntries,
            unverifiedEntries,
            excludedEntries, referenceEntries: impactAccountRaw?.referenceEntries,
        });
    })();
    // Impact's unverified sites carry relative paths in `file`
    const impactNotResolved = finishCallerListing(index, impactAccount, options, impactFilteredByFlag)
        .map(e => ({
            file: e.relativePath, line: e.line, expression: e.content,
            callerName: null, tier: 'unverified', reason: e.reason,
        }));
    if (impactNotResolved.length > 0) {
        unverifiedSites = [...unverifiedSites, ...impactNotResolved].sort((a, b) => {
            if (a.file !== b.file) return codeUnitCompare(a.file, b.file);
            return (a.line || 0) - (b.line || 0);
        });
    }

    const unverifiedReceivers = groupUnverifiedReceivers(index, name, unverifiedSites);

    // Accessors are consumed through reads/writes. They are intentionally a
    // separate dependency band rather than fake caller edges: the caller
    // oracle and conservation account remain call-shaped, while impact no
    // longer hides the normal use form of a property/getter/setter.
    let propertyAccesses = findAccessorReferences(index, name, def, {
        includeTests: true,
        exclude: options.exclude,
    });
    if (propertyAccesses) {
        const accessByFile = new Map();
        for (const site of propertyAccesses.confirmed) {
            if (!accessByFile.has(site.file)) accessByFile.set(site.file, []);
            accessByFile.get(site.file).push(site);
        }
        propertyAccesses = {
            owner: propertyAccesses.owner,
            confirmedCount: propertyAccesses.confirmed.length,
            unverifiedCount: propertyAccesses.unverified.length,
            totalCandidates: propertyAccesses.confirmed.length +
                propertyAccesses.unverified.length,
            byFile: [...accessByFile.entries()]
                .sort((a, b) => codeUnitCompare(a[0], b[0]))
                .map(([file, sites]) => ({ file, count: sites.length, sites })),
            unverifiedSites: propertyAccesses.unverified,
            excluded: {
                total: propertyAccesses.excluded.length,
                byReason: propertyAccesses.excluded.reduce((out, site) => {
                    out[site.reason] = (out[site.reason] || 0) + 1;
                    return out;
                }, {}),
            },
        };
    }

    // fix #345: a type/interface/enum/trait is consumed through annotations,
    // not calls. Those sites were counted in the ACCOUNT as references and
    // listed nowhere, so the headline said 0 for a type with dozens of
    // dependents. Same design as the accessor band: a separate band, never
    // fake caller edges (the caller oracle and the account stay call-shaped).
    let typeReferences = findTypeReferences(index, name, def, options);
    const valueAccesses = isValueDefinition(def)
        ? require('./value-references').findValueReferences(index, name, def, {
            includeTests: true, exclude: options.exclude,
        }) : null;

    // A value token that is also a call is one dependency site (fix #420):
    // the value band lists every token, the call band only the calls.
    const valueOnlyCount = valueAccesses ? (() => {
        const calls = new Map();
        for (const site of filteredSites) {
            const key = `${site.file}\0${site.line}`;
            calls.set(key, (calls.get(key) || 0) + 1);
        }
        let count = 0;
        for (const group of valueAccesses.byFile) {
            for (const site of group.sites) {
                const key = `${site.file}\0${site.line}`;
                if (calls.get(key) > 0) calls.set(key, calls.get(key) - 1);
                else count++;
            }
        }
        return count;
    })() : 0;

    // File and pattern totals describe the full post-filter set. A row
    // limit only bounds the confirmed call sites returned in byFile.
    const affectedFiles = new Set([
        ...callableReferences.map(site => site.file),
        ...(propertyAccesses?.byFile || []).map(group => group.file),
        ...(propertyAccesses?.unverifiedSites || []).map(site => site.file),
        ...(typeReferences?.byFile || []).map(group => group.file),
        ...(typeReferences?.unverifiedSites || []).map(site => site.file),
        ...(valueAccesses?.byFile || []).map(group => group.file),
        ...(valueAccesses?.unverifiedSites || []).map(site => site.file),
    ]);
    for (const site of filteredSites) affectedFiles.add(site.file);
    tagInTestCase(index, filteredSites);
    const patterns = index.identifyCallPatterns(filteredSites, name);

    const totalBeforeLimit = filteredSites.length;
    if (options.top && options.top > 0 && filteredSites.length > options.top) {
        filteredSites = filteredSites.slice(0, options.top);
    }

    // Group by file
    const byFile = new Map();
    for (const site of filteredSites) {
        if (!byFile.has(site.file)) {
            byFile.set(site.file, []);
        }
        byFile.get(site.file).push(site);
    }

    // Detect scope pollution: multiple class definitions for the same method name
    let scopeWarning = null;
    if (defIsMethod) {
        const allDefs = index.symbols.get(name);
        if (allDefs && allDefs.length > 1) {
            const classNames = [...new Set(allDefs
                .filter(d => d.className && d.className !== def.className)
                .map(d => d.className))];
            if (classNames.length > 0 && !options.className && !options.file) {
                scopeWarning = {
                    targetClass: def.className || '(unknown)',
                    otherClasses: classNames,
                    hint: `Results may include calls to ${classNames.join(', ')}.${name}(). Use file= or className= to narrow scope.`
                };
            }
        }
    }

    const scriptHints = require('./runtime-hints').serializedScriptHints(index, def, options);

    return {
        function: name,
        file: def.relativePath,
        startLine: def.startLine,
        signature: index.formatSignature(def),
        params: def.params,
        paramsStructured: def.paramsStructured,
        totalCallSites: totalBeforeLimit,
        ...(scriptHints.length > 0 && { runtimeHints: scriptHints }),
        shownCallSites: filteredSites.length,
        unverifiedSites,
        ...(unverifiedReceivers.length && { unverifiedReceivers }),
        affectedFiles: affectedFiles.size,
        ...(callableReferences.length && { callableReferences }),
        ...(propertyAccesses && {
            propertyAccesses,
            totalDependencySites: totalBeforeLimit + propertyAccesses.confirmedCount,
        }),
        ...(typeReferences && {
            typeReferences,
            totalDependencySites: totalBeforeLimit + typeReferences.confirmedCount,
        }),
        ...(valueAccesses && {
            valueAccesses,
            totalDependencySites: totalBeforeLimit + valueOnlyCount,
        }),
        account: impactAccount,
        hasEntrypoints: !!impactReachable && impactReachable.size > 0,
        callerHistogram,
        // Stable ordering: files alphabetical, sites by line ascending. Documented contract.
        byFile: Array.from(byFile.entries())
            .sort((a, b) => codeUnitCompare(a[0], b[0]))
            .map(([file, sites]) => ({
                file,
                count: sites.length,
                sites: [...sites].sort((s1, s2) => (s1.line || 0) - (s2.line || 0))
            })),
        patterns,
        scopeWarning,
        ...(warnings.length > 0 && { warnings }),
    };
    } finally { index._endOp(); }
}

/**
 * About: comprehensive symbol metadata — definition, usages, callers, callees, tests, code.
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} name - Symbol name
 * @param {object} options - { file, className, all, maxCallers, maxCallees, withCode, withTypes,
 *                             includeMethods, includeUncertain, includeTests, exclude, minConfidence }
 * @returns {object|null}
 */
function about(index, name, options = {}) {
    index._beginOp();
    try {
    const maxCallers = options.all ? Infinity : (options.maxCallers || 10);
    const maxCallees = options.all ? Infinity : (options.maxCallees || 10);

    // Find symbol definition(s) — skip counts since about() computes its own via usages()
    const definitions = index.find(name, { exact: true, file: options.file, className: options.className, skipCounts: true });
    if (definitions.length === 0) {
        // Try fuzzy match (needs counts for suggestion ranking)
        const fuzzy = index.find(name, { file: options.file, className: options.className });
        if (fuzzy.length === 0) {
            return null;
        }
        // Return suggestion
        return {
            found: false,
            suggestions: (options.all ? fuzzy : fuzzy.slice(0, 5)).map(s => ({
                name: s.name,
                file: s.relativePath,
                line: s.startLine,
                type: s.type,
                usageCount: s.usageCount
            }))
        };
    }

    // Use resolveSymbol for consistent primary selection (prefers non-test files)
    const { def: resolved, warnings: resolveWarnings } = index.resolveSymbol(name, { file: options.file, className: options.className, line: options.line });
    const primary = resolved || definitions[0];
    const others = definitions.filter(d =>
        d.relativePath !== primary.relativePath || d.startLine !== primary.startLine
    );

    // BUG-M4: signal when about auto-picked a primary among multiple candidates
    // and the user supplied no --file/--class disambiguator. The resolveSymbol
    // warnings array already includes an "ambiguous" entry — surface it on the
    // result so formatters can render the note.
    //
    // R3-NEW-4: align the displayed count with `find`'s filtered count by
    // dropping test-file definitions when --include-tests is not set.
    // Without this, `find foo` could report 2 matches while `about foo` says
    // "Found 7 definitions" — same query, divergent counts.
    const aboutWarnings = [];
    if (!options.file && !options.className && resolveWarnings && resolveWarnings.length > 0) {
        const { isTestPath } = require('./shared');
        const { isTestFile } = require('./discovery');
        const filterTests = !options.includeTests;
        for (const w of resolveWarnings) {
            if (w.type !== 'ambiguous') continue;
            if (!filterTests) {
                aboutWarnings.push(w);
                continue;
            }
            // Recompute the count using the same test exclusion that find applies.
            // Always include `def` (the picked primary) so the message wording
            // ("Using <def>...") stays consistent with the count.
            const visible = definitions.filter(d => {
                if (d === primary || (d.relativePath === primary.relativePath && d.startLine === primary.startLine)) return true;
                const lang = index.languageOf(d.file);
                if (isTestFile(d.relativePath, lang) || isTestPath(d.relativePath)) return false;
                return true;
            });
            if (visible.length <= 1) {
                // After test filtering, no real ambiguity remained — drop the warning.
                continue;
            }
            const visibleOthers = visible.filter(d => d !== primary && (d.relativePath !== primary.relativePath || d.startLine !== primary.startLine));
            const shown = visibleOthers.slice(0, 5);
            const extra = visibleOthers.length - shown.length;
            const alsoIn = shown.map(d => `${d.relativePath}:${d.startLine}`).join(', ');
            const suffix = extra > 0 ? `, and ${extra} more` : '';
            // Same-file collisions can't be resolved with file= (fix #246).
            const allSameFile = visibleOthers.every(d => d.relativePath === primary.relativePath);
            const hint = allSameFile
                ? 'Use line= or class_name= to disambiguate.'
                : 'Use file= to disambiguate.';
            aboutWarnings.push({
                type: 'ambiguous',
                message: `Found ${visible.length} definitions for "${name}". Using ${primary.relativePath}:${primary.startLine}. Also in: ${alsoIn}${suffix}. ${hint}`,
                alternatives: visibleOthers.map(d => ({ file: d.relativePath, line: d.startLine })),
            });
        }
    }

    // Use the actual symbol name (may differ from query if fuzzy matched)
    const symbolName = primary.name;

    // Default includeMethods: true when target is a class method (method calls are the primary way
    // class methods are invoked), false for standalone functions (reduces noise from unrelated obj.fn() calls)
    const isMethod = !!(primary.isMethod || primary.type === 'method' || primary.className);
    const includeMethods = options.includeMethods ?? isMethod;

    // Get usage counts by type (fast path uses callee index, no file reads)
    // Exclude test files by default (matching usages command behavior)
    const countExclude = !options.includeTests ? addTestExclusions(options.exclude) : options.exclude;
    const usagesByType = index.countSymbolUsages(primary, { exclude: countExclude });

    // Get callers and callees (only for functions)
    let callers = [];
    let callees = [];
    let allCallers = null;
    let allCallees = null;
    let aboutConfFiltered = 0;
    let aboutAccount = null;
    let aboutReachable = null;
    let aboutUnverified = { total: 0, top: [] };
    // BUG-M3: include classes/structs/interfaces — `new Foo()` invocations are
    // tracked as calls in the parser (isConstructor:true) and findCallers resolves
    // them. Without this, `about ClassName` produced "USAGES: 5 calls" but no
    // CALLERS section, hiding the actual constructor sites.
    const CALLABLE_TYPES = new Set(['function', 'method', 'static', 'constructor',
        'public', 'abstract', 'classmethod', 'class', 'struct', 'interface',
        'type', 'enum', 'trait', 'impl', 'record', 'namespace']);
    if (CALLABLE_TYPES.has(primary.type) || primary.params !== undefined) {
        // Use maxResults to limit file iteration (with buffer for exclude filtering)
        // Reduce buffer for highly ambiguous names (many definitions = more noise, less value per caller)
        const callerMultiplier = definitions.length > 5 ? 1.5 : 3;
        const callerCap = maxCallers === Infinity ? undefined : Math.ceil(maxCallers * callerMultiplier);
        // BUG-H1: pass needsTotal:true so the returned array's `totalCount` reflects the
        // true pre-truncation candidate count. Without this, `about` would report the
        // capped count as the total (e.g. "showing 10 of 30" when there are actually 153).
        const rawCallers = index.findCallers(symbolName, { includeMethods, includeUncertain: options.includeUncertain, targetDefinitions: [primary], maxResults: callerCap, needsTotal: true, collectAccount: true,
            unverifiedEnrichLimit: unverifiedEnrichLimit(options.all, options.maxCallers) });
        const shadowCallers = rawCallers.shadowEntries || [];
        allCallers = rawCallers;
        const aboutFilteredByFlag = { exclude: 0, minConfidence: 0, unreachableOnly: 0 };
        // Tier partition: confirmed callers stay in allCallers; unverified-tier
        // entries (incl. engine-routed retained drops) get their own section.
        let unverifiedPool = [
            ...allCallers.filter(c => c.tier === 'unverified'),
            ...(rawCallers.unverifiedEntries || []),
        ];
        allCallers = allCallers.filter(c => c.tier !== 'unverified');
        // Apply exclude filter before slicing
        if (options.exclude && options.exclude.length > 0) {
            const before = allCallers.length;
            allCallers = allCallers.filter(c => index.matchesFilters(c.relativePath, { exclude: options.exclude }));
            aboutFilteredByFlag.exclude = before - allCallers.length;
            const beforeUnverified = unverifiedPool.length;
            unverifiedPool = unverifiedPool.filter(c => index.matchesFilters(c.relativePath, { exclude: options.exclude }));
            aboutFilteredByFlag.exclude += beforeUnverified - unverifiedPool.length;
        }
        // Apply confidence filtering before slicing
        if (options.minConfidence > 0) {
            const { filterByConfidence } = require('./confidence');
            const callerResult = filterByConfidence(allCallers, options.minConfidence);
            allCallers = callerResult.kept;
            aboutConfFiltered += callerResult.filtered;
            aboutFilteredByFlag.minConfidence = callerResult.filtered;
        }
        // BUG-H1: post-filter total — count the un-enriched shadow candidates that
        // also pass the same filters, so the displayed "showing N of <total>"
        // matches what `context` (which runs unbounded) would have shown.
        // Per-tier: unverified-tier shadows count toward the unverified total,
        // never toward the confirmed total.
        let shadowSurvivors = shadowCallers;
        if (options.exclude && options.exclude.length > 0) {
            shadowSurvivors = shadowSurvivors.filter(c => index.matchesFilters(c.relativePath, { exclude: options.exclude }));
            aboutFilteredByFlag.exclude += shadowCallers.length - shadowSurvivors.length;
        }
        if (options.minConfidence > 0) {
            const before = shadowSurvivors.length;
            shadowSurvivors = shadowSurvivors.filter(c => (c.confidence || 0) >= options.minConfidence);
            aboutFilteredByFlag.minConfidence += before - shadowSurvivors.length;
            aboutConfFiltered += before - shadowSurvivors.length;
        }
        const unverifiedShadowCount = shadowSurvivors.filter(s => s.tier === 'unverified').length;
        shadowSurvivors = shadowSurvivors.filter(s => s.tier !== 'unverified');
        aboutReachable = relationshipReachability(index, options);
        if (aboutReachable) {
            tagCallersReachable(allCallers, aboutReachable);
        }

        // Optional: filter to unreachable-only callers
        if (options.unreachableOnly) {
            const before = allCallers.length;
            allCallers = allCallers.filter(c => c.reachable === false);
            aboutFilteredByFlag.unreachableOnly = before - allCallers.length;
            // Apply same filter to shadows using their callerStartLine/file when available.
            // Shadows lack callerStartLine, so they're treated as reachable=false (conservative,
            // matches the historical behavior where un-enriched callers had no reachability info).
            // We exclude all shadows here since unreachableOnly is a niche flag and the cost of
            // building a perfect estimate isn't justified.
            aboutFilteredByFlag.unreachableOnly += shadowSurvivors.length;
            shadowSurvivors = []; // conservative — drop shadows for unreachableOnly mode
        }
        // Conservation account: claims from the PRE-filter rawCallers (+shadows);
        // display-filter hides are explanatory metadata, outside the invariant.
        aboutAccount = composeAccount(index, symbolName, rawCallers);
        unverifiedPool.push(...finishCallerListing(index, aboutAccount, options, aboutFilteredByFlag));
        // The USAGES fast path hardcodes references:0 (counting them needs a
        // text scan) — but the account just DID that scan and classified the
        // reference lines. Reconcile so the USAGES header never contradicts
        // the ACCOUNT line rendered below it (fix #237: `about with_logging`
        // said "0 references" while the account counted the @with_logging
        // decorator application).
        if (usagesByType && usagesByType.references === 0 &&
            aboutAccount?.nonCall?.references > 0) {
            usagesByType.references = aboutAccount.nonCall.references;
            usagesByType.total += aboutAccount.nonCall.references;
        }
        // Stash the post-filter total on allCallers so the result builder can use it.
        Object.defineProperty(allCallers, '__postFilterTotal', {
            value: allCallers.length + shadowSurvivors.length,
            enumerable: false,
            configurable: true,
        });
        // R3-NEW-1: stash shadow survivors so the histogram can include them.
        // Without this the histogram only reflects the enriched (capped) callers,
        // not the true total reported in `total`.
        Object.defineProperty(allCallers, '__shadowSurvivors', {
            value: shadowSurvivors,
            enumerable: false,
            configurable: true,
        });

        callers = allCallers.slice(0, maxCallers).map(c => ({
            file: c.relativePath,
            line: c.line,
            // Stable handle for the *caller function*, not the call site.
            // Lets the caller copy-paste the handle to drill into who-called-this.
            ...(c.callerStartLine && c.callerName && {
                handle: `${c.relativePath}:${c.callerStartLine}:${c.callerName}`
            }),
            expression: c.content.trim(),
            callerName: c.callerName,
            confidence: c.confidence,
            evidenceScore: c.evidenceScore,
            scoreKind: c.scoreKind,
            resolution: c.resolution,
            ...(c.provenance && { provenance: c.provenance }),
            ...(c.siteProvenance && { siteProvenance: c.siteProvenance }),
            reachable: c.reachable,
        }));

        // Unverified tier projection: visible, capped, with the drop reason.
        unverifiedPool.sort((a, b) => {
            const fa = a.relativePath || '';
            const fb = b.relativePath || '';
            if (fa !== fb) return codeUnitCompare(fa, fb);
            return (a.line || 0) - (b.line || 0);
        });
        // Every unverified entry's reason, counted: the listed rows are a part.
        const unverifiedReasons = {};
        for (const entry of unverifiedPool) {
            const reason = entry.reason || 'unknown';
            unverifiedReasons[reason] = (unverifiedReasons[reason] || 0) + 1;
        }
        aboutUnverified = {
            total: unverifiedPool.length + unverifiedShadowCount,
            reasons: Object.fromEntries(Object.keys(unverifiedReasons).sort(codeUnitCompare)
                .map(reason => [reason, unverifiedReasons[reason]])),
            top: unverifiedPool.slice(0, options.all ? Infinity
                : options.maxCallers > 0 ? options.maxCallers : 10).map(c => ({
                file: c.relativePath,
                line: c.line,
                ...(c.callerStartLine && c.callerName && {
                    handle: `${c.relativePath}:${c.callerStartLine}:${c.callerName}`
                }),
                expression: (c.content || '').trim(),
                callerName: c.callerName ?? null,
                confidence: c.confidence,
                evidenceScore: c.evidenceScore,
                scoreKind: c.scoreKind,
                resolution: c.resolution,
                ...(c.provenance && { provenance: c.provenance }),
                ...(c.siteProvenance && { siteProvenance: c.siteProvenance }),
                ...(c.reason && { reason: c.reason }),
                ...(c.dispatchVia && { dispatchVia: c.dispatchVia }),
                ...(c.dispatchCandidates != null && { dispatchCandidates: c.dispatchCandidates }),
            })),
        };

        // BUG-M3: classes/structs/interfaces don't have meaningful callees
        // (their body is methods, not a sequence of calls). Skip findCallees
        // for type definitions — callers (constructor/instantiation sites)
        // are the useful signal here.
        const TYPE_DEF_KINDS = new Set(['class', 'struct', 'interface', 'type',
            'enum', 'trait', 'impl', 'record', 'namespace']);
        if (TYPE_DEF_KINDS.has(primary.type)) {
            allCallees = [];
        } else {
            allCallees = index.findCallees(primary, { includeMethods, includeUncertain: options.includeUncertain });
        }
        // Apply exclude filter before slicing
        if (options.exclude && options.exclude.length > 0) {
            allCallees = allCallees.filter(c => index.matchesFilters(c.relativePath, { exclude: options.exclude }));
        }
        // Apply confidence filtering before slicing
        if (options.minConfidence > 0) {
            const { filterByConfidence } = require('./confidence');
            const calleeResult = filterByConfidence(allCallees, options.minConfidence);
            allCallees = calleeResult.kept;
            aboutConfFiltered += calleeResult.filtered;
        }

        // Tag callee reachability + optional unreachable-only filter
        if (aboutReachable) {
            tagCalleesReachable(allCallees, aboutReachable);
        }
        if (options.unreachableOnly) {
            allCallees = allCallees.filter(c => !c.reachable);
        }
        tagCalleesSideEffects(index, allCallees);

        callees = allCallees.slice(0, maxCallees).map(c => ({
            name: c.name,
            file: c.relativePath,
            line: c.startLine,
            startLine: c.startLine,
            endLine: c.endLine,
            handle: c.startLine ? `${c.relativePath}:${c.startLine}:${c.name}` : undefined,
            weight: c.weight,
            callCount: c.callCount,
            confidence: c.confidence,
            evidenceScore: c.evidenceScore,
            scoreKind: c.scoreKind,
            resolution: c.resolution,
            ...(c.provenance && { provenance: c.provenance }),
            ...(c.siteProvenance && { siteProvenance: c.siteProvenance }),
            reachable: c.reachable,
            ...(c.returnType && { returnType: c.returnType }),
            ...(c.paramTypes && { paramTypes: c.paramTypes }),
            ...(c.paramsStructured && { paramsStructured: c.paramsStructured }),
            ...(c.docstring && { docstring: c.docstring }),
            ...(c.sideEffects && c.sideEffects.length && { sideEffects: c.sideEffects }),
            ...(c.initializerOf && { initializerOf: c.initializerOf }),
        }));
    }

    // Find tests — scope to the same file/class as the primary definition
    // Skip expensive test search for highly ambiguous names (>10 other definitions)
    const tests = (others.length > 10 && !options.all) ? [] : index.tests(symbolName, {
        file: options.file,
        className: options.className || primary.className,
        exclude: options.exclude,
    });
    // Counted as `tests` counts (fix #513): a file whose every row is
    // unverified links no test, and an unverified row is no match; those
    // rows are counted apart.
    const { linkedTestFiles, isUnverifiedTestRow } = require('./search');
    const linkedTests = linkedTestFiles(tests);
    const unverifiedTestRows = tests.reduce((sum, t) => sum + t.matches.filter(isUnverifiedTestRow).length, 0);
    const testSummary = {
        fileCount: linkedTests.length,
        totalMatches: linkedTests.reduce((sum, t) => sum + t.matches.filter(match => !isUnverifiedTestRow(match)).length, 0),
        files: (options.all ? linkedTests : linkedTests.slice(0, 3)).map(t => t.file),
        ...(unverifiedTestRows > 0 && { unverifiedMatches: unverifiedTestRows }),
    };

    // Extract code if requested (default: true)
    let code = null;
    if (options.withCode !== false) {
        code = index.extractCode(primary);
    }

    // Get type definitions if requested
    let types = [];
    if (options.withTypes) {
        const TYPE_KINDS = ['type', 'interface', 'class', 'struct'];
        const seen = new Set();

        const addType = (typeName) => {
            if (seen.has(typeName)) return;
            seen.add(typeName);
            const typeSymbols = index.symbols.get(typeName);
            if (typeSymbols) {
                for (const sym of typeSymbols) {
                    if (TYPE_KINDS.includes(sym.type)) {
                        types.push({
                            name: sym.name,
                            type: sym.type,
                            file: sym.relativePath,
                            line: sym.startLine
                        });
                    }
                }
            }
        };

        // From signature annotations
        const typeNames = index.extractTypeNames(primary);
        for (const typeName of typeNames) addType(typeName);

        // From callee signatures — types used by functions this function calls
        if (allCallees) {
            for (const callee of allCallees) {
                const calleeTypeNames = index.extractTypeNames(callee);
                for (const tn of calleeTypeNames) addType(tn);
            }
        }
    }

    // Optional git enrichment for the primary symbol's file.
    // Attached only when options.git is set; skipped silently if not a git repo.
    // Cheap (single git log invocation, cached per process) and gracefully
    // degrades — formatters check `git.available` before rendering.
    let gitInfo = null;
    if (options.git) {
        const { getGitInfo } = require('./git-enrich');
        gitInfo = getGitInfo(index.root, primary.relativePath);
    }

    const result = {
        found: true,
        symbol: {
            name: primary.name,
            type: primary.type,
            file: primary.relativePath,
            startLine: primary.startLine,
            endLine: primary.endLine,
            handle: require('./shared').formatSymbolHandle(primary),
            params: primary.params,
            ...(primary.paramsStructured && { paramsStructured: primary.paramsStructured }),
            returnType: primary.returnType,
            ...(primary.paramTypes && { paramTypes: primary.paramTypes }),
            ...(primary.isAsync && { isAsync: true }),
            ...(primary.isGenerator && { isGenerator: true }),
            ...(primary.decorators && primary.decorators.length && { decorators: primary.decorators }),
            modifiers: primary.modifiers,
            docstring: primary.docstring,
            signature: index.formatSignature(primary)
        },
        ...(gitInfo && { git: gitInfo }),
        usages: usagesByType,
        totalUsages: usagesByType.calls + usagesByType.imports + usagesByType.references,
        callers: {
            // BUG-H1: prefer post-filter total (computed from enriched + shadow candidates).
            // Falls back to allCallers.length when the post-filter total wasn't computed
            // (e.g., when primary is not a function and findCallers wasn't called).
            // Since the tier partition, this total counts CONFIRMED callers only.
            total: allCallers?.__postFilterTotal ?? allCallers?.length ?? 0,
            top: callers,
            unverified: aboutUnverified,
            // R3-NEW-1: include shadow callers (un-enriched candidates that passed the
            // same filters) so the histogram counts sum to `total`, not maxResults*3.
            histogram: buildHistogram(
                allCallers && allCallers.__shadowSurvivors && allCallers.__shadowSurvivors.length > 0
                    ? [...allCallers, ...allCallers.__shadowSurvivors]
                    : allCallers
            ),
        },
        callees: {
            total: allCallees?.length ?? 0,
            top: callees,
            histogram: buildHistogram(allCallees),
        },
        tests: testSummary,
        otherDefinitions: (options.all ? others : others.slice(0, 3)).map(d => ({
            file: d.relativePath,
            line: d.startLine,
            usageCount: d.usageCount ?? index.countSymbolUsages(d).total
        })),
        types,
        code,
        includeMethods,
        ...(aboutAccount && { account: aboutAccount }),
        ...(allCallers && aboutReachable && {
            hasEntrypoints: aboutReachable.size > 0,
        }),
        ...(aboutConfFiltered > 0 && { confidenceFiltered: aboutConfFiltered }),
        // BUG-M4: surface ambiguous-resolution warnings so formatters can render
        // a "auto-selected ... pass --file to choose" note.
        ...(aboutWarnings.length > 0 && { warnings: aboutWarnings }),
        completeness: detectCompleteness(index)
    };

    const unownedHint = unownedConstructorHint(index, primary, callers?.length ?? 0);
    if (unownedHint) result.warnings = [...(result.warnings || []), unownedHint];

    return result;
    } finally { index._endOp(); }
}

/**
 * What one revision of a file, and the project, say about the callees a
 * body calls as bare statements (core/change-kinds.js `provablyReturns`).
 *
 *   fileNames   every name the revision declares or imports: a builtin of
 *               that name means something else there;
 *   returning   (name, ownerClass) => every declaration the name can mean
 *               is one a call of which returns (`declaresPlainReturn`): a
 *               function the revision declares, or imports by name from a
 *               project module, or the method its own class declares;
 *   never       (name, ownerClass) => every such declaration is written to
 *               return a never type (`declaresNever`): a call of it ends
 *               the caller's path for certain.
 *
 * Declarations are read as the project holds them now, for both revisions:
 * a callee whose own declaration changed is a changed symbol of its own.
 *
 * @param {Map} cache - facts by file entry, kept for ONE diff: what a
 *   callee declares can change between two diffs of the same index
 */
const NAMED_IMPORT_KINDS = new Set(['named', 'from']);
function calleeFacts(index, entry, filePath, cache) {
    if (!entry) return null;
    if (cache.has(entry)) return cache.get(entry);
    const live = index.files.get(filePath);
    const traits = langTraits(live && live.language) || {};
    const fileNames = new Set();
    for (const symbol of entry.symbols || []) fileNames.add(symbol.name);
    for (const binding of entry.importBindings || []) fileNames.add(binding.alias || binding.name);
    const plain = definition => {
        const owner = index.files.get(definition.file);
        const never = owner && langTraits(owner.language)?.neverReturnTypes;
        if (!Array.isArray(never)) return false;
        try {
            const content = index._readFile(definition.file);
            const root = index._getParsedTree(definition.file, content, owner.language)?.rootNode ||
                parseRevision(content, owner.language);
            return declaresPlainReturn(root, definition, never, langTraits(owner.language)?.pathEnds?.neverAliases !== false);
        } catch (_) {
            return false;
        }
    };
    // Written to return a never type and nothing else. A never type that
    // is a name (not a keyword) means it only where the declaring file
    // imports it from the module that defines it and the project declares
    // no such name.
    const never = definition => {
        const owner = index.files.get(definition.file);
        const ownerTraits = owner && langTraits(owner.language);
        const types = ownerTraits?.neverReturnTypes;
        if (!Array.isArray(types) || types.length === 0) return false;
        const modules = ownerTraits.pathEnds?.neverModules || [];
        const imported = name => (index.symbols.get(name) || []).length === 0 &&
            (owner.importBindings || []).some(binding => binding.name === name && !binding.alias &&
                modules.includes(binding.module));
        try {
            const content = index._readFile(definition.file);
            const root = index._getParsedTree(definition.file, content, owner.language)?.rootNode ||
                parseRevision(content, owner.language);
            return declaresNever(root, definition, types, imported);
        } catch (_) {
            return false;
        }
    };
    const every = (name, mine, test) => {
        const definitions = (index.symbols.get(name) || []).filter(mine);
        return definitions.length > 0 && definitions.every(test);
    };
    const verdicts = new Map();
    // The declarations a bare name, or a member of the own class, can mean
    // in this revision, asked one question.
    const ask = (question, name, ownerClass, test) => {
        if (!Array.isArray(traits.neverReturnTypes)) return false;
        const key = `${question}\0${ownerClass || ''}\0${name}`;
        if (verdicts.has(key)) return verdicts.get(key);
        let verdict;
        if (ownerClass) {
            verdict = (entry.symbols || []).some(symbol => symbol.name === name && symbol.className === ownerClass) &&
                every(name, definition => definition.className === ownerClass && definition.file === filePath, test);
        } else {
            let declared = (entry.symbols || []).some(symbol => symbol.name === name && !symbol.className) ? name : null;
            if (!declared) {
                const resolved = (live && live.moduleResolved) || {};
                const binding = (entry.importBindings || []).find(candidate =>
                    (candidate.alias || candidate.name) === name && NAMED_IMPORT_KINDS.has(candidate.kind) &&
                    resolved[candidate.module]);
                if (binding) declared = binding.name;
            }
            verdict = !!declared && every(declared, definition => !definition.className, test);
        }
        verdicts.set(key, verdict);
        return verdict;
    };
    let typeReader;
    const facts = {
        fileNames,
        returning: (name, ownerClass) => ask('returning', name, ownerClass, plain),
        never: (name, ownerClass) => ask('never', name, ownerClass, never),
        // The keyword return type a binding's written type names, read
        // where the project declares the type now.
        boundReturnType: written => require('./verify').boundReturnType(index, filePath, written),
        closedTypeContext: () => require('./typed-call-edit').closedModules(index),
        unshadowedType: (file, type) => require('./call-fit').unshadowed(index, file, type),
        bindingDeclaration: (name, from = filePath) => {
            typeReader ||= require('./verify').writtenTypeReader(index, traits.bindingCallInterface);
            return typeReader.declarationOf(name, from);
        },
    };
    cache.set(entry, facts);
    return facts;
}

// A partial patch or untracked listing can omit exactly the change that
// breaks a caller. Neither Git invocation requests --exit-code, so even
// a failure with stdout must stop the check. Keep stderr out of the CLI.
function readChangeOutput(cwd, args, literalPaths = false) {
    const limitMiB = 64;
    try {
        return execFileSync('git', args, {
            cwd, encoding: 'utf8', maxBuffer: limitMiB * 1024 * 1024,
            ...(literalPaths && { env: { ...process.env, GIT_LITERAL_PATHSPECS: '1',
                GIT_GLOB_PATHSPECS: '0', GIT_NOGLOB_PATHSPECS: '0', GIT_ICASE_PATHSPECS: '0' } }),
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    } catch (error) {
        const fatal = String(error.stderr || '').split('\n').find(line => line.startsWith('fatal:'));
        const detail = error.code === 'ENOBUFS'
            ? `output exceeded ${limitMiB} MiB. Narrow the diff or split the change and retry.`
            : fatal ? fatal.slice(6).trim() : (error.code || error.signal || `exit ${error.status}`);
        throw new UcnError(`git ${args[0]} failed — ${detail}`, { cause: error });
    }
}

// The raw records name every path, including empty additions/deletions,
// mode changes and files Git considers binary. Patch headers alone cannot
// distinguish these cases from a clean tree. Read both in one Git call.
function trackedChanges(index, repoRoot, gitRoot, projectPrefix, diffArgs, file) {
    const args = [...diffArgs, '--raw', '-z', '--no-abbrev'];
    if (file) args.push('--', file);
    const text = readChangeOutput(repoRoot, args);
    if (!text) return [];
    const boundary = text.indexOf('\0\0');
    if (boundary < 0) throw new UcnError('git diff failed — incomplete path inventory');
    const records = text.slice(0, boundary).split('\0');
    const changes = [];
    const source = new Map();
    for (let i = 0; i < records.length; i += 2) {
        const gitRelativePath = records[i + 1];
        const header = /^:(\d+) (\d+) ([0-9a-f]+) [0-9a-f]+ ([A-Z])$/.exec(records[i]);
        if (!header || !gitRelativePath) throw new UcnError('git diff failed — invalid path inventory');
        if (projectPrefix && !gitRelativePath.startsWith(projectPrefix + '/')) continue;
        const relativePath = projectPrefix ? gitRelativePath.slice(projectPrefix.length + 1) : gitRelativePath;
        const filePath = path.join(index.root, relativePath);
        const [, oldMode, newMode, oldOid, status] = header;
        const change = { filePath, relativePath, gitRelativePath, addedLines: [], deletedLines: [],
            ...(status === 'A' ? { isNew: true } : { oldOid }),
            ...(status === 'D' && oldMode === '120000' && { oldSymlink: true }),
            ...(newMode === '120000' && { symlink: true }),
            ...(status === 'D' && { isDeleted: true }), ...(status === 'T' && { typeChanged: true }) };
        changes.push(change);
        // An unsupported file counts once. Expanding millions of line
        // numbers (and a Set of them) cannot affect any source verdict.
        if (index.languageOf(filePath)) {
            if (!['M', 'A', 'D', 'T'].includes(status)) {
                throw new UcnError(`git diff failed — unresolved path ${relativePath}`);
            }
            source.set(gitRelativePath, change);
        }
    }

    const collect = patch => {
        for (const row of parseDiff(patch, gitRoot, name => source.has(name))) {
            const change = source.get(row.relativePath);
            // A type change can have a deletion and an addition for one path.
            if (row.addedLines.length) change.addedLines = row.addedLines;
            if (row.deletedLines.length) change.deletedLines = row.deletedLines;
        }
    };
    if (source.size) collect(text.slice(boundary + 2));
    // Attributes can hide an ordinary source edit behind a "binary files
    // differ" message. Retry only the missing source paths, as literal
    // pathspecs, leaving binary assets out. Empty files can still lack hunks.
    // On a file type change Git can hide just one side as binary. One
    // visible hunk is insufficient to identify both sides of that change.
    const missing = [...source.values()].filter(row =>
        row.typeChanged ? !row.addedLines.length || !row.deletedLines.length : !row.addedLines.length && !row.deletedLines.length);
    if (missing.length) {
        const paths = missing.map(row => row.relativePath);
        const retry = readChangeOutput(repoRoot, [...diffArgs, '--text', '--numstat', '-z', '--', ...paths], true);
        const split = retry.indexOf('\0\0');
        if (split < 0) throw new UcnError('git diff failed — missing source patch');
        collect(retry.slice(split + 2));
        // Require an exact path match on retry, even for empty files.
        // Git retains "- -" counts for -diff attributes under --text,
        // although it now writes ordinary hunks for the changed lines.
        const counts = new Map();
        for (const record of retry.slice(0, split).split('\0')) {
            const stat = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(record);
            if (stat) counts.set(stat[3], stat);
        }
        for (const row of missing) {
            const stat = counts.get(row.gitRelativePath);
            if (!stat || (stat[1] !== '-' && (Number(stat[1]) !== row.addedLines.length ||
                Number(stat[2]) !== row.deletedLines.length))) {
                throw new UcnError(`git diff failed — could not account for source patch in ${row.relativePath}`);
            }
        }
    }
    return changes;
}

// A staged deletion and an untracked replacement share a path. Git's
// tracked patch describes only the deletion. Compare the exact base blob
// with the new file to preserve which lines the worktree actually wrote.
function replacementPatch(index, change, before) {
    const message = `git diff failed — could not compare recreated source: ${change.relativePath}`;
    let file;
    try {
        // A symlink blob is a path, not the contents of its old target.
        // An identical link has no edit. A different target cannot be
        // compared to that path as if it were the old source.
        if (change.oldSymlink) {
            if (fs.readlinkSync(change.filePath) === before) return null;
            throw new Error('the base blob contains a link target');
        }
        file = fs.realpathSync(change.filePath);
        if (!fs.statSync(file).isFile()) throw new Error('not a regular file');
        if (index._readFile(change.filePath) === before) return null;
    } catch (error) {
        throw new UcnError(message, { cause: error });
    }
    // --no-index returns 1 for differences AND for some read errors.
    // Require a complete source patch and reject truncated process output.
    const result = withGitInput(before, options =>
        spawnSync('git', ['diff', '--no-index', ...SOURCE_DIFF_FLAGS, '--text', '--unified=0',
            '--no-color', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', '--', '-', file], {
            ...options, cwd: index.root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
            env: { ...process.env, LANGUAGE: 'C' },
        }));
    // Git can normalize CRLF to the original LF blob and exit 0. An
    // optional clean filter can fail with that same exit status. Accept
    // Git's line-ending warnings, but never call a failed comparison clean.
    // Git writes the literal path inside the warning, newlines included.
    // Replace only that path before separating diagnostics (fix #624).
    if (result.error || result.stderr.replaceAll(file, '<path>').split('\n').some(line => line && !line.startsWith('warning:'))) {
        throw new UcnError(message, { cause: result.error });
    }
    if (result.status === 0 && result.stdout === '') return null;
    if (result.status !== 1) throw new UcnError(message);
    const rows = parseDiff(result.stdout, index.root);
    if (rows.length !== 1 || (!rows[0].addedLines.length && !rows[0].deletedLines.length)) {
        throw new UcnError(message);
    }
    return rows[0];
}

// The parser and the detached index entry describe the same base blob.
// Keep raw declaration order for overloads, and fall back to the standalone
// parser when the adapter used another grammar or a different macro view.
function baseFileFacts(index, file, content, language) {
    let declarations;
    const baseEntry = index.fileEntryForContent(file, content, (grammar, parsed) => {
        if (grammar === language) declarations = parsed;
    });
    return { baseEntry, oldParsed: declarations ?? parse(content, language) };
}

/**
 * Diff-based impact analysis: find which functions changed and who calls them.
 *
 * @param {object} index - ProjectIndex instance
 * @param {object} options - { base, staged, file }
 * @returns {object}
 */
function diffImpact(index, options = {}) {
    index._beginOp();
    try {
    const { base = 'HEAD', staged = false, file } = options;
    // Where git commands run. The index's own root, except for a snapshot
    // exported from the git index (core/snapshot.js): its files stand in
    // for the repository's, and the repository is elsewhere.
    const repoRoot = options.repoRoot || index.repoRoot || index.root;

    assertGitBaseRef(base);

    // An exported staged snapshot already resolved the top level, which
    // can differ from the live project root for a subdirectory check.
    let gitRoot;
    try {
        gitRoot = (repoRoot === index.repoRoot && index.gitRoot) ||
            execFileSync('git', ['rev-parse', '--show-toplevel'], {
                cwd: repoRoot, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'],
            }).replace(/\n$/, '');
    } catch (e) {
        throw new UcnError(`Not a git repository. ${options.command || 'impact'} without a symbol requires git.`, { cause: e });
    }

    // Build git diff command (use execFileSync to avoid shell expansion)
    // The parser expects repo-relative a/ and b/ headers even when
    // Git's user-facing diff is configured for other prefixes or color.
    // A rename-only patch has no hunks. Ask for the old and new paths
    // separately so callers still importing the old module are checked.
    const diffArgs = ['diff', ...SOURCE_DIFF_FLAGS, '--patch', '--unified=0', '--no-renames',
        '--no-color', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/'];
    if (staged) {
        diffArgs.push('--staged');
    } else {
        diffArgs.push(base);
    }

    // Diff paths are git-root-relative. Resolve to index.root for file lookup.
    // Normalize both through realpath to handle macOS /var → /private/var symlinks.
    let realGitRoot, realProjectRoot;
    try { realGitRoot = fs.realpathSync(gitRoot); } catch (_) { realGitRoot = gitRoot; }
    try { realProjectRoot = fs.realpathSync(repoRoot); } catch (_) { realProjectRoot = repoRoot; }
    const projectPrefix = realGitRoot === realProjectRoot
        ? ''
        : path.relative(realGitRoot, realProjectRoot);

    const changes = trackedChanges(index, repoRoot, gitRoot, projectPrefix, diffArgs, file);

    // fix #346: untracked files are new work too. `git diff <base>` only
    // sees tracked paths, so a session's brand-new modules were invisible to
    // the pre-commit gate until `git add -N` — a silent pass on exactly the
    // code that has never been checked. Indexed, gitignore-respecting
    // untracked source files join the working-tree diff as whole-file
    // additions (staged mode keeps its index-only meaning).
    let untrackedPaths = 0;
    if (!staged) {
        let untracked = [];
        // A whole-tree check also discloses paths Git was told to skip.
        // For a scoped query the pathspec applies only to additions. If
        // combining the two exceeds the patch buffer, read them separately.
        if (options._worktreeInventory && !file) {
            try {
                options._worktreeInventory.flagged = flaggedPaths(repoRoot, null, untracked, readChangeOutput);
            } catch (error) {
                if (error.cause?.code !== 'ENOBUFS') throw error;
            }
        }
        if (!options._worktreeInventory?.flagged) {
            const lsArgs = ['ls-files', '--others', '--exclude-standard', '-z'];
            if (file) lsArgs.push('--', file);
            untracked = readChangeOutput(repoRoot, lsArgs).split('\0').filter(Boolean);
        }
        const known = new Map(changes.map(c => [c.relativePath, c]));
        for (const localRel of untracked.sort(codeUnitCompare)) {
            const tracked = known.get(localRel);
            if (tracked) {
                if (tracked.isDeleted) {
                    tracked.isDeleted = false;
                    tracked.recreated = true;
                }
                continue;
            }
            const filePath = path.join(index.root, localRel);
            const fileEntry = index.files.get(filePath);
            if (!fileEntry || !detectLanguage(filePath)) {
                changes.push({
                    filePath, relativePath: localRel,
                    gitRelativePath: projectPrefix ? `${projectPrefix}/${localRel}` : localRel,
                    addedLines: [], deletedLines: [], untracked: true,
                });
                continue;
            }
            let lineCount = fileEntry.lines;
            if (!Number.isFinite(lineCount)) {
                try { lineCount = fs.readFileSync(filePath, 'utf-8').split('\n').length; } catch (_) { continue; }
            }
            const addedLines = [];
            for (let i = 1; i <= lineCount; i++) addedLines.push(i);
            untrackedPaths++;
            changes.push({
                filePath, relativePath: localRel,
                gitRelativePath: projectPrefix ? `${projectPrefix}/${localRel}` : localRel,
                addedLines, deletedLines: [], untracked: true,
            });
        }
    }

    if (changes.length === 0) {
        return {
            base: staged ? '(staged)' : base,
            changedPaths: 0,
            nonSourcePaths: 0,
            untrackedPaths: 0,
            functions: [],
            moduleLevelChanges: [],
            newFunctions: [],
            deletedFunctions: [],
            symbols: [], newSymbols: [], deletedSymbols: [],
            summary: { modifiedFunctions: 0, deletedFunctions: 0, newFunctions: 0, totalCallSites: 0, unverifiedCallSites: 0, affectedFiles: 0 }
        };
    }

    const functions = [];
    const moduleLevelChanges = [];
    // What each changed file did outside its declarations: names it no
    // longer provides to importers, import statements, loose module code.
    const moduleChanges = [];
    // Files the diff removed: whoever imports one as a module lost it.
    const deletedFiles = [];
    const addedFiles = [];
    const calleeFactsByEntry = new Map();
    const newFunctions = [];
    const deletedFunctions = [];
    const symbolChanges = { symbols: [], newSymbols: [], deletedSymbols: [] };
    const callerFileSet = new Set();
    let totalCallSites = 0;
    let totalUnverifiedSites = 0;

    // fix #283: count changed paths the analysis can't see (docs, config,
    // unsupported languages) so "no changes to analyze" can say why.
    let nonSourcePaths = 0;

    // Use the object IDs of this exact diff. A later ref lookup might
    // already describe a different tree. Skip paths needing no base read.
    let unchangedReplacements = 0;
    const getBase = readBaseBlobs(repoRoot, changes.filter(change =>
        change.oldOid && (change.recreated || change.addedLines.length || change.deletedLines.length) &&
        (index.files.has(change.filePath) || (change.isDeleted && index.languageOf(change.filePath)))));

    // Lazy: only a changed file with generated Rust callables needs the
    // old expansion. A scoped diff cannot rule out changes to a macro in
    // another file. Changed file sets and manifests also make the old
    // module or crate graph unsuitable for comparison (fix #888).
    let retainedExpansion;
    const baseExpansions = (current, baseEntry, oldText) => {
        if (file || !baseEntry) return null;
        const revisions = new Map();
        // Keep this optional reconstruction small even for a large diff.
        let bytes = 2 * 1024 * 1024;
        for (const c of changes) {
            if (path.basename(c.filePath) === 'Cargo.toml') return null;
            if (!langTraits(index.languageOf(c.filePath))?.macroTemplateBodies) continue;
            if (c.isNew || c.untracked || c.isDeleted || c.recreated || !c.oldOid ||
                !index.files.has(c.filePath) || !(c.addedLines.length || c.deletedLines.length)) return null;
            const live = index.files.get(c.filePath);
            if (revisions.size >= 32 || live.uncertainModulePath) return null;
            const content = c === current ? oldText : getBase(c);
            bytes -= Buffer.byteLength(content) + (live.size || 0);
            if (bytes < 0) return null;
            const entry = c === current ? baseEntry : index.fileEntryForContent(c.filePath, content);
            if (!entry || entry.uncertainModulePath) return null;
            revisions.set(c.filePath, { entry, content });
        }
        return require('./rust-macro-expansion').retainedRustMacroMembers(index, revisions);
    };

    for (const change of changes) {
        const lang = index.languageOf(change.filePath);
        if (!lang || (change.untracked && !index.files.has(change.filePath))) {
            nonSourcePaths++;
            continue;
        }

        const fileEntry = index.files.get(change.filePath);

        // Handle deleted files: entire file was removed, all functions are deleted
        if (!fileEntry) {
            if (change.recreated) {
                throw new UcnError(`git diff failed — recreated source could not be indexed: ${change.relativePath}`);
            }
            // A retargeted symlink is M and a new one A. Only a change
            // between a regular file and a link is T.
            if (change.typeChanged || change.symlink) {
                throw new UcnError(`git diff failed — source link or file type changed and could not be indexed: ${change.relativePath}`);
            }
            if (change.isDeleted) deletedFiles.push(change.relativePath);
            if (change.isDeleted && change.deletedLines.length > 0) {
                const oldContent = getBase(change);
                const { oldParsed, baseEntry } = baseFileFacts(index, change.filePath, oldContent, lang);
                collectNonCallableChanges(index, change, oldParsed, [], symbolChanges, null, options, baseEntry);
                const removed = extractCallableSymbols(oldParsed);
                const shared = sharedCallableOwners(removed);
                for (const oldFn of removed) {
                    deletedFunctions.push(withBaseDeclaration({
                        name: oldFn.name,
                        ...(shared(oldFn) && { className: oldFn.className || '' }),
                        filePath: change.filePath,
                        relativePath: change.relativePath,
                        startLine: oldFn.startLine
                    }, baseEntry, oldFn));
                }
            }
            continue;
        }
        // A file that did not exist at the base.
        if (change.untracked || change.isNew) addedFiles.push(fileEntry.relativePath);

        // Track which functions are affected by added/modified lines
        // A shared line can contain A.run and B.run. Keep the owner both
        // when combining the hunks and when selecting the caller target.
        const affectedSymbols = new Map();
        const affected = symbol => {
            const key = `${symbol.name}\0${symbol.className || ''}\0${symbol.startLine}`;
            let row = affectedSymbols.get(key);
            if (!row) {
                row = { symbol, addedLines: [], deletedLines: [] };
                affectedSymbols.set(key, row);
            }
            return row;
        };

        // Pre-compute old file's symbol identities (BUG-F): use the old AST as the
        // authoritative source for "did this function exist before?". Avoids the
        // line-arithmetic guess that was wrong for tightly-packed 1-line functions.
        let oldCallables = null;        // old symbols WITH ranges — deleted lines are old-file coordinates
        let oldParsed = null;
        let baseEntry = null;
        let oldLines = null;
        let oldText = null;
        if (!change.isNew && !change.untracked && (change.recreated || change.deletedLines.length || change.addedLines.length)) {
            const oldContent = getBase(change);
            if (change.recreated) {
                const patch = replacementPatch(index, change, oldContent);
                if (!patch) {
                    unchangedReplacements++;
                    continue;
                }
                change.addedLines = patch.addedLines;
                change.deletedLines = patch.deletedLines;
            }
            ({ oldParsed, baseEntry } = baseFileFacts(index, change.filePath, oldContent, lang));
            oldText = oldContent;
            oldLines = oldContent.split('\n');
            oldCallables = extractCallableSymbols(oldParsed);
            // check verifies each changed signature individually. Let it
            // use these declarations from the very same base blob.
            options._baseDeclarations?.set(change.filePath, oldCallables);
            options._baseSources?.set(change.filePath, oldContent);
        }

        // Read the base file facts once for deletion, callable contracts
        // and the module's exports. Build syntax trees on first use.
        collectNonCallableChanges(index, change, oldParsed, fileEntry.symbols, symbolChanges, oldLines, options, baseEntry);
        let baseRoot;
        let currentRoot;
        let currentText = null;
        const readRoots = () => {
            if (baseRoot === undefined) baseRoot = parseRevision(oldText, fileEntry.language);
            if (currentRoot === undefined) {
                try { currentText = index._readFile(change.filePath); } catch { currentText = undefined; }
                currentRoot = currentText == null ? null : parseRevision(currentText, fileEntry.language);
            }
            return [baseRoot, currentRoot];
        };
        const identity = require('./diff-callable-scope').callableScopes(langTraits(fileEntry.language),
            baseEntry?.symbols, fileEntry.symbols, readRoots, isDiffCallable);
        const oldSymbolIdentities = oldCallables && new Set(oldCallables.map(identity.before));
        let retainedMembers;
        if (oldSymbolIdentities && langTraits(fileEntry.language)?.macroTemplateBodies &&
            fileEntry.symbols.some(s => s.macroExpansion && isDiffCallable(s))) {
            if (retainedExpansion === undefined) retainedExpansion = baseExpansions(change, baseEntry, oldText);
            retainedMembers = retainedExpansion?.(change.filePath, ...readRoots());
        }
        const contractChange = symbol => {
            if (change.untracked || oldText == null || retainedMembers?.has(symbol)) {
                return { kind: 'unknown', reasons: ['contract-unreadable'] };
            }
            const fileLang = fileEntry.language;
            readRoots();
            const root = currentText == null ? null :
                index._getParsedTree(change.filePath, currentText, fileLang)?.rootNode || currentRoot;
            const key = identity.after(symbol);
            const base = baseCounterpart(baseEntry?.symbols, symbol, identity.scoped?.(symbol.name)
                ? s => isDiffCallable(s) && identity.before(s) === key : isDiffCallable);
            const contract = classifyChange(
                base ? callableContract(baseRoot, fileLang, base, calleeFacts(index, baseEntry, change.filePath, calleeFactsByEntry)) : null,
                callableContract(root, fileLang, symbol, calleeFacts(index, fileEntry, change.filePath, calleeFactsByEntry)), fileLang);
            // The classifier can choose a nearest overload for analysis.
            // Never present that heuristic as an exact before/after pair.
            if (base && contract.reasons.includes('header')) {
                const unique = entry => entry.symbols.filter(other => other.name === symbol.name &&
                    (other.className || '') === (symbol.className || '') && isDiffCallable(other)).length === 1;
                if (unique(baseEntry) && unique(fileEntry)) {
                    const before = index.formatSignature(base);
                    const after = index.formatSignature(symbol);
                    if (before !== after) contract.signatureChange = { before, after };
                    const metadata = contract.metadataChange?.();
                    if (metadata) contract.metadataSite = metadata;
                }
            }
            return contract;
        };

        // Several callables can share a changed line (`class Box {
        // constructor(v) {..} get w() {..} }`, fix #434): the line belongs
        // to each whose own source changed, a callable whose text equals its
        // base twin's is unchanged by it.
        const spanText = (text, s) => text != null && s?.sourceSpan &&
            Number.isInteger(s.sourceSpan.start) && Number.isInteger(s.sourceSpan.end)
            ? text.slice(s.sourceSpan.start, s.sourceSpan.end) : null;
        const unchangedMemo = new Map();
        const unchangedCallable = symbol => {
            if (unchangedMemo.has(symbol)) return unchangedMemo.get(symbol);
            let unchanged = false;
            if (oldCallables !== null && symbol.sourceSpan) {
                if (currentText === null) {
                    try { currentText = index._readFile(change.filePath); } catch { currentText = undefined; }
                }
                const text = spanText(currentText, symbol);
                const key = identity.after(symbol);
                unchanged = text != null && oldCallables.some(old => old.name === symbol.name &&
                    identity.before(old) === key && spanText(oldText, old) === text);
            }
            unchangedMemo.set(symbol, unchanged);
            return unchanged;
        };
        const disjoint = (a, b) => a.sourceSpan && b.sourceSpan &&
            (a.sourceSpan.end <= b.sourceSpan.start || b.sourceSpan.end <= a.sourceSpan.start);
        for (const line of change.addedLines) {
            // Arrow fields are indexed as fields but their bodies still need
            // callable impact once declaration-only changes are separated out.
            const primary = index.findEnclosingFunction(change.filePath, line, true) ||
                fileEntry.symbols.find(s => isDiffCallable(s) && s.startLine <= line && s.endLine >= line);
            let lineSymbols = primary ? [primary] : [];
            if (primary) {
                const siblings = fileEntry.symbols.filter(s => s !== primary && isDiffCallable(s) &&
                    s.startLine <= line && s.endLine >= line && disjoint(s, primary) &&
                    !fileEntry.symbols.some(inner => inner !== s && isDiffCallable(inner) && inner.sourceSpan && s.sourceSpan &&
                        inner.sourceSpan.start >= s.sourceSpan.start && inner.sourceSpan.end <= s.sourceSpan.end &&
                        inner.startLine <= line && inner.endLine >= line));
                // Only a line inside the callable's own source span: an
                // attribute or decorator line outside it changes the callable.
                const spans = s => s.sourceSpan?.startLine != null && s.sourceSpan.startLine <= line &&
                    line <= s.sourceSpan.endLine;
                lineSymbols = [primary, ...siblings].filter(s => !(spans(s) && unchangedCallable(s)));
            }
            // Invocation arguments can cover lines outside the synthetic
            // declaration. Attribute changes in either revision's own coordinates.
            if (retainedMembers) for (const [member, { after, changed }] of retainedMembers) {
                if (changed && line >= after[0] && line <= after[1] && !lineSymbols.includes(member)) lineSymbols.push(member);
            }
            if (lineSymbols.length > 0) {
                for (const symbol of lineSymbols) {
                    affected(symbol).addedLines.push(line);
                }
            } else if (primary) {
                // Every callable on the line is unchanged: the line's other
                // tokens changed.
                continue;
            } else {
                // Module-level change
                const existing = moduleLevelChanges.find(m => m.filePath === change.filePath);
                if (existing) {
                    existing.addedLines.push(line);
                } else {
                    moduleLevelChanges.push({
                        filePath: change.filePath,
                        relativePath: change.relativePath,
                        addedLines: [line],
                        deletedLines: []
                    });
                }
            }
        }

        // Current callable symbols by identity — used to map an OLD symbol that
        // still exists to its CURRENT definition for modification attribution.
        const currentByIdentity = new Map();
        for (const s of fileEntry.symbols) {
            if (!isDiffCallable(s)) continue;
            const k = identity.after(s);
            if (!currentByIdentity.has(k)) currentByIdentity.set(k, []);
            currentByIdentity.get(k).push(s);
            // Inserting an enclosing header can move an unchanged local
            // to a new function without touching the local's own lines.
            if (!s.className && identity.scoped?.(s.name) && !oldSymbolIdentities.has(k)) affected(s);
        }

        for (const line of change.deletedLines) {
            // Deleted line numbers are OLD-file coordinates. Matching them
            // against CURRENT symbol ranges mis-attributes whenever the file
            // shifted (an untouched function reported modified because it now
            // occupies a deleted function's old lines). When the old parse is
            // available, attribute by the OLD symbol's range and map its
            // identity to the current definition; fall back to the old
            // current-range heuristic only when git couldn't produce the base.
            let matched = false;
            if (oldCallables !== null) {
                if (retainedMembers) for (const [member, { before, changed }] of retainedMembers) {
                    if (changed && line >= before[0] && line <= before[1]) {
                        affected(member).deletedLines.push(line);
                        matched = true;
                    }
                }
                const oldMatches = [];
                let bestRange = Infinity;
                for (const oldFn of oldCallables) {
                    const end = oldFn.endLine || oldFn.startLine;
                    if (line < oldFn.startLine || line > end) continue;
                    const range = end - oldFn.startLine;
                    if (range < bestRange) {
                        oldMatches.length = 0;
                        bestRange = range;
                    }
                    // A replacement removed text from each disjoint
                    // declaration on that line, including the second owner.
                    if (range === bestRange && (!oldMatches.length || disjoint(oldMatches[0], oldFn))) {
                        oldMatches.push(oldFn);
                    }
                }
                for (const bestOld of oldMatches) {
                    const identityKey = identity.before(bestOld);
                    const candidates = currentByIdentity.get(identityKey);
                    if (candidates && candidates.length > 0) {
                        // Function still exists — a modification. Nearest
                        // startLine disambiguates same-identity overloads.
                        let cur = candidates[0];
                        for (const c of candidates) {
                            if (Math.abs(c.startLine - bestOld.startLine) < Math.abs(cur.startLine - bestOld.startLine)) cur = c;
                        }
                        // A callable whose own text is unchanged is not
                        // what the deleted line changed (fix #434).
                        if (!(bestOld.sourceSpan?.startLine != null && bestOld.sourceSpan.startLine <= line &&
                            line <= bestOld.sourceSpan.endLine && unchangedCallable(cur))) {
                            const deleted = affected(cur).deletedLines;
                            if (deleted.at(-1) !== line) deleted.push(line);
                        }
                    }
                    // Identity gone → the whole function was deleted; the
                    // deletion detection below reports it. Its body lines are
                    // neither a modification nor a module-level change.
                    matched = true;
                }
            } else {
                // Fallback (old file unreachable): current-range heuristic.
                // Pick the MOST-SPECIFIC match: prefer exact-contained over
                // tolerance-contained, then smallest range (BUG-F).
                let bestSymbol = null;
                let bestExact = false;
                let bestRange = Infinity;
                for (const symbol of fileEntry.symbols) {
                    if (!isDiffCallable(symbol)) continue;
                    const exact = line >= symbol.startLine && line <= symbol.endLine;
                    const tolerant = line >= symbol.startLine - 2 && line <= symbol.endLine + 2;
                    if (!exact && !tolerant) continue;
                    const range = symbol.endLine - symbol.startLine;
                    const better = bestSymbol === null
                        || (exact && !bestExact)
                        || (exact === bestExact && range < bestRange);
                    if (better) {
                        bestSymbol = symbol;
                        bestExact = exact;
                        bestRange = range;
                    }
                }
                if (bestSymbol) {
                    affected(bestSymbol).deletedLines.push(line);
                    matched = true;
                }
            }
            if (!matched) {
                const existing = moduleLevelChanges.find(m => m.filePath === change.filePath);
                if (existing) {
                    existing.deletedLines.push(line);
                } else {
                    moduleLevelChanges.push({
                        filePath: change.filePath,
                        relativePath: change.relativePath,
                        addedLines: [],
                        deletedLines: [line]
                    });
                }
            }
        }

        // Detect new functions: a function is new if it didn't exist in the old file
        // by name and owner. This is authoritative — no more line-count
        // heuristics. Falls back to the old line-arithmetic approximation when the
        // old file is unreachable (e.g. untracked or pre-base).
        let sharedAdded;
        for (const [key, data] of affectedSymbols) {
            const { symbol, addedLines } = data;
            const identityKey = identity.after(symbol);
            let isNew;
            if (change.untracked) {
                // fix #346: nothing in an untracked file existed at the base.
                isNew = true;
            } else if (oldSymbolIdentities !== null) {
                isNew = !oldSymbolIdentities.has(identityKey) && !retainedMembers?.has(symbol);
            } else {
                // Fallback: 80% of body lines added and no deletions hit this symbol.
                const fnLineCount = symbol.endLine - symbol.startLine + 1;
                isNew = addedLines.length >= fnLineCount * 0.8 && data.deletedLines.length === 0;
            }
            if (isNew) {
                sharedAdded ??= sharedCallableOwners(fileEntry.symbols);
                const pinOwner = sharedAdded(symbol);
                const item = {
                    name: symbol.name,
                    filePath: change.filePath,
                    relativePath: change.relativePath,
                    startLine: symbol.startLine,
                    endLine: symbol.endLine,
                    signature: index.formatSignature(symbol),
                    ...((symbol.className || pinOwner) && { className: symbol.className || '' }),
                    // Nothing in a file the base does not have existed before.
                    ...((change.untracked || change.isNew) && { newFile: true }),
                };
                // Added methods always carry their class for resolution.
                // Only a collision needs a qualified heading.
                if (pinOwner) Object.defineProperty(item, 'pinOwner', { value: true });
                // Pairing distinguishes siblings. It does not establish
                // novelty in the new scope, even on entirely new lines.
                if (!symbol.className && identity.scoped?.(symbol.name)) {
                    Object.defineProperty(item, 'reusedLocalName', { value: true });
                }
                newFunctions.push(item);
                affectedSymbols.delete(key);
            }
        }

        // Detect deleted functions: compare old file symbols with current by identity.
        // Uses per-identity counts to handle overloads (e.g. Java method overloading).
        // oldCallables was parsed from the same base revision above.
        if (oldCallables !== null && (change.deletedLines.length > 0 || identity.scoped)) {
            const currentCounts = new Map();
            for (const s of fileEntry.symbols) {
                if (!isDiffCallable(s)) continue;
                const key = identity.after(s);
                currentCounts.set(key, (currentCounts.get(key) || 0) + 1);
            }
            // Count old symbols by identity and detect deletions
            const oldCounts = new Map();
            for (const oldFn of oldCallables) {
                if (!change.deletedLines.length && (oldFn.className || !identity.scoped(oldFn.name))) continue;
                const key = identity.before(oldFn);
                oldCounts.set(key, (oldCounts.get(key) || 0) + 1);
            }
            // For each identity, if old count > current count, the difference are deletions
            let sharedDeleted;
            for (const [key, oldCount] of oldCounts) {
                const curCount = currentCounts.get(key) || 0;
                if (oldCount > curCount) {
                    // Find the specific old symbols with this identity that were deleted
                    const matching = oldCallables.filter(s => identity.before(s) === key);
                    // Report the extra ones (by startLine descending — later ones more likely deleted)
                    const toReport = matching.slice(curCount);
                    sharedDeleted ??= sharedCallableOwners(oldCallables);
                    for (const oldFn of toReport) {
                        deletedFunctions.push(withBaseDeclaration({
                            name: oldFn.name,
                            ...(sharedDeleted(oldFn) && { className: oldFn.className || '' }),
                            filePath: change.filePath,
                            relativePath: change.relativePath,
                            startLine: oldFn.startLine
                        }, baseEntry, oldFn));
                    }
                }
            }
        }

        // Outside the declarations: what the module provides and what it
        // runs. Both revisions are needed; a new file has no "before".
        if (oldText != null && !change.untracked) {
            const fileLang = fileEntry.language;
            readRoots();
            const before = { fileEntry: baseEntry, root: baseRoot };
            // Like with like: both revisions as the parser alone records
            // them. The live entry also holds what later build phases add
            // (declarations a macro invocation expands to), which no base
            // entry has, and a macro invocation would read as code that
            // exists only before.
            const after = {
                fileEntry: currentText == null ? null : index.fileEntryForContent(change.filePath, currentText),
                root: currentRoot,
            };
            if (before.fileEntry && before.root && after.fileEntry && after.root) {
                const moved = moduleChange(before, after, langTraits(fileLang) || {});
                // Only suppress an export already assessed by its deletion.
                // A deleted member beside a removed namespace or alias does
                // not own the module name, so the module must answer for it.
                const gone = new Set();
                for (const group of [deletedFunctions, symbolChanges.deletedSymbols]) {
                    for (const item of group) {
                        if (item.filePath === change.filePath && !sharesExportedName(item.declaration || item, before.fileEntry)) {
                            gone.add(item.name);
                        }
                    }
                }
                const removedNames = moved.removedNames.filter(name => !gone.has(name));
                if (removedNames.length > 0 || moved.importsRemoved > 0 || moved.importsAdded > 0 ||
                    moved.codeChanged || moved.checkingChanged || moved.starExportRemoved || moved.reboundBindings.length > 0) {
                    moduleChanges.push({
                        filePath: change.filePath,
                        relativePath: change.relativePath,
                        ...moved,
                        removedNames,
                        removedExports: moved.removedExports.filter(name => !gone.has(name)),
                        // Does a newly imported name already mean something in the file?
                        shadowed: moved.addedBindings.filter(name =>
                            new RegExp(`(?<![\\w$])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`).test(oldText)),
                    });
                }
            }
        }

        // For each affected function, find callers under the tiered caller
        // contract (v4): confirmed edges populate `callers`; evidence-less
        // candidates render in `unverifiedCallers` with reasons; positively
        // excluded sites reconcile in the per-symbol conservation account.
        // The pre-v4 hand-rolled nominal receiver filter is gone — the engine's
        // receiver physics (#198/#202/#204/#206/#220) decide tier and exclusion,
        // and its same-dir heuristic could silently drop true callers.
        for (const [, data] of affectedSymbols) {
            const { symbol, addedLines: aLines, deletedLines: dLines } = data;

            // Get the specific definitions matching this symbol
            const allDefs = index.symbols.get(symbol.name) || [];
            const onLine = allDefs.filter(d => d.file === change.filePath && d.startLine === symbol.startLine);
            const owner = symbol.className || '';
            const pinOwner = onLine.some(d => isDiffCallable(d) && (d.className || '') !== owner);
            const targetDefs = pinOwner ? onLine.filter(d => (d.className || '') === owner) : onLine;

            const rawCallers = index.findCallers(symbol.name, {
                targetDefinitions: targetDefs.length > 0 ? targetDefs : undefined,
                includeMethods: true,
                collectAccount: true, separateReferences: true,
                unverifiedEnrichLimit: unverifiedEnrichLimit(options.all, options.top),
            });
            // Call sites the base declaration bound that the changed one's
            // sweep excludes (fix #394) are the change's likeliest breaks:
            // unverified, never other-target.
            const scoped = identity.scoped?.(symbol.name) && !symbol.className;
            const key = identity.after(symbol);
            const baseDeclaration = oldCallables && targetDefs.length === 1
                ? require('./verify').baseCounterpartOf(
                    scoped ? fileEntry.symbols.filter(s => identity.after(s) === key) : fileEntry.symbols,
                    scoped ? oldCallables.filter(s => identity.before(s) === key) : oldCallables, targetDefs[0]) : null;
            if (baseDeclaration) {
                const { sitesReboundByChange } = require('./verify');
                const rebound = sitesReboundByChange(index, symbol.name, targetDefs[0], rawCallers,
                    rawCallers.filter(c => c.tier !== 'unverified'),
                    rawCallers.filter(c => c.tier === 'unverified').concat(rawCallers.unverifiedEntries || []),
                    [{ def: targetDefs[0], before: baseDeclaration }]);
                // Sites already in the unverified band stay listed as they are.
                const hidden = rebound.filter(site => !site.stillUnverified);
                if (hidden.length > 0) {
                    const moved = new Set(hidden.map(site => `${site.file}\0${site.line}`));
                    rawCallers.accountRaw = {
                        ...rawCallers.accountRaw,
                        excludedEntries: rawCallers.accountRaw.excludedEntries.filter(entry =>
                            !moved.has(`${entry.file}\0${entry.line}`)),
                    };
                    rawCallers.unverifiedEntries = [...(rawCallers.unverifiedEntries || []), ...hidden];
                }
            }

            const confirmed = rawCallers.filter(c => c.tier !== 'unverified');
            let unverified = rawCallers.filter(c => c.tier === 'unverified')
                .concat(rawCallers.unverifiedEntries || []);

            // Per-symbol conservation account over the text ground set (same
            // ring as impact — every changed symbol is a root the user touched
            // directly). Ground call-lines no candidate claimed become visible
            // one-liners (call-not-resolved), never silent gaps.
            const account = composeAccount(index, symbol.name, rawCallers);
            for (const e of callNotResolvedEntries(index, account)) unverified.push(e);
            unverified.sort((a, b) => {
                const ap = a.relativePath || '';
                const bp = b.relativePath || '';
                if (ap !== bp) return codeUnitCompare(ap, bp);
                return (a.line || 0) - (b.line || 0);
            });

            for (const c of confirmed) {
                callerFileSet.add(c.file);
            }
            const callableReferences = callableReferenceSites(index, rawCallers.accountRaw);
            for (const site of callableReferences) callerFileSet.add(path.resolve(index.root, site.file));
            totalCallSites += confirmed.length;
            totalUnverifiedSites += unverified.length;

            functions.push({
                name: symbol.name,
                // Empty is an explicit free-function pin when a member
                // shares this file, name and line.
                ...((pinOwner || (owner && retainedMembers?.has(symbol))) && { className: owner }),
                filePath: change.filePath,
                relativePath: change.relativePath,
                startLine: symbol.startLine,
                endLine: symbol.endLine,
                signature: index.formatSignature(symbol),
                addedLines: aLines,
                deletedLines: dLines,
                // What the change did to the contract callers rely on:
                // 'inert', 'contract' (with what moved) or 'unknown'.
                change: contractChange(symbol),
                ...(callableReferences.length && { callableReferences }),
                callers: confirmed.map(c => ({
                    file: c.file,
                    relativePath: c.relativePath,
                    line: c.line,
                    callerName: c.callerName,
                    content: (c.content || '').trim(),
                    confidence: c.confidence,
                    evidenceScore: c.evidenceScore,
                    scoreKind: c.scoreKind,
                    resolution: c.resolution,
                    ...(c.provenance && { provenance: c.provenance }),
                    ...(c.siteProvenance && { siteProvenance: c.siteProvenance }),
                    ...(c.tier && { tier: c.tier }),
                })),
                unverifiedCallers: unverified.map(u => ({
                    file: u.file,
                    relativePath: u.relativePath,
                    line: u.line,
                    callerName: u.callerName ?? null,
                    content: (u.content || '').trim(),
                    confidence: u.confidence,
                    evidenceScore: u.evidenceScore,
                    scoreKind: u.scoreKind,
                    resolution: u.resolution,
                    ...(u.provenance && { provenance: u.provenance }),
                    ...(u.siteProvenance && { siteProvenance: u.siteProvenance }),
                    tier: 'unverified',
                    ...(u.reason && { reason: u.reason }),
                    ...(u.dispatchVia && { dispatchVia: u.dispatchVia }),
                    ...(u.dispatchCandidates != null && { dispatchCandidates: u.dispatchCandidates }),
                })),
                account,
            });
        }
    }

    // Deleted-but-still-called: a deleted function whose NAME still has call
    // sites in the current tree is a likely runtime/compile break. The def is
    // gone, so no receiver physics can pin these — they are name-level
    // candidates and are labeled as such (same epistemic tier as `usages`).
    if (deletedFunctions.length > 0) {
        const { getCachedCalls } = require('./callers');
        for (const del of deletedFunctions) {
            const remaining = [];
            // A snapshot: deriving a file's macro-expansion calls re-lists it
            // in the callee index. Files whose expansions' calls are not
            // derived yet and whose expanded text holds the name join it
            // (fix #405).
            const calleeFiles = new Set(index.getCalleeFiles(del.name) || []);
            for (const f of require('./rust-macro-expansion').rustPendingFilesBearing(index, [del.name])) {
                calleeFiles.add(f);
            }
            if (calleeFiles.size > 0) {
                for (const f of calleeFiles) {
                    const calls = getCachedCalls(index, f);
                    if (!Array.isArray(calls)) continue;
                    const fe = index.files.get(f);
                    let lines = null;
                    for (const c of calls) {
                        if (c.name !== del.name && c.resolvedName !== del.name) continue;
                        if (lines === null) {
                            try { lines = index._getFileLines(f); } catch { lines = []; }
                        }
                        remaining.push({
                            file: f,
                            relativePath: fe ? fe.relativePath : path.relative(index.root, f),
                            line: c.line,
                            content: (lines[c.line - 1] || '').trim(),
                        });
                    }
                }
            }
            remaining.sort((a, b) => a.relativePath === b.relativePath
                ? a.line - b.line
                : codeUnitCompare(a.relativePath, b.relativePath));
            del.remainingCallSites = remaining;
        }
    }

    const dependencyFiles = new Set();
    let totalDependencySites = 0;
    let unverifiedDependencySites = 0;
    for (const symbol of [...symbolChanges.symbols, ...symbolChanges.newSymbols]) {
        const evidence = symbol.impact;
        if (!evidence) continue;
        totalCallSites += evidence.totalCallSites || 0;
        totalUnverifiedSites += evidence.unverifiedSites?.length || 0;
        for (const group of evidence.byFile || []) callerFileSet.add(path.resolve(index.root, group.file));
        const refs = evidence.typeReferences || evidence.propertyAccesses || evidence.valueAccesses;
        // Non-call sites only: a value band also lists the call tokens.
        totalDependencySites += refs && Number.isInteger(evidence.totalDependencySites)
            ? Math.max(0, evidence.totalDependencySites - (evidence.totalCallSites || 0)) : refs?.confirmedCount || 0;
        unverifiedDependencySites += refs?.unverifiedCount || 0;
        for (const group of refs?.byFile || []) dependencyFiles.add(group.file);
        for (const site of refs?.unverifiedSites || []) dependencyFiles.add(site.file);
    }

    // Which lines of which file the diff added: what "outside this change"
    // means for a name. Not enumerable: the report's shape is unchanged.
    const addedLinesByFile = new Map();
    for (const change of changes) {
        if (change.addedLines.length > 0) addedLinesByFile.set(change.relativePath, new Set(change.addedLines));
    }
    const report = Object.defineProperty({
        base: staged ? '(staged)' : base,
        changedPaths: changes.length - unchangedReplacements,
        nonSourcePaths,
        untrackedPaths,
        functions,
        moduleLevelChanges,
        newFunctions,
        deletedFunctions,
        ...symbolChanges,
        summary: {
            modifiedFunctions: functions.length,
            deletedFunctions: deletedFunctions.length,
            newFunctions: newFunctions.length,
            modifiedSymbols: symbolChanges.symbols.length,
            newSymbols: symbolChanges.newSymbols.length,
            deletedSymbols: symbolChanges.deletedSymbols.length,
            totalDependencySites,
            unverifiedDependencySites,
            dependencyFiles: dependencyFiles.size,
            totalCallSites,
            unverifiedCallSites: totalUnverifiedSites,
            affectedFiles: callerFileSet.size
        }
    }, 'addedLinesByFile', { value: addedLinesByFile, enumerable: false });
    Object.defineProperty(report, 'moduleChanges', { value: moduleChanges, enumerable: false });
    Object.defineProperty(report, 'deletedFiles', { value: deletedFiles, enumerable: false });
    Object.defineProperty(report, 'addedFiles', { value: addedFiles, enumerable: false });
    return report;
    } finally { index._endOp(); }
}

/**
 * A deleted callable keeps the declaration it was: the base revision's own
 * record and that revision's file facts, for a deletion assessment
 * (core/deletion.js). Not enumerable: the report's shape is unchanged.
 */
function withBaseDeclaration(item, baseEntry, oldSymbol) {
    const declaration = (baseEntry?.symbols || []).find(symbol => symbol.name === oldSymbol.name &&
        (symbol.className || '') === (oldSymbol.className || '') && symbol.startLine === oldSymbol.startLine);
    Object.defineProperty(item, 'declaration', { value: declaration || null, enumerable: false });
    Object.defineProperty(item, 'baseFileEntry', { value: baseEntry || null, enumerable: false });
    return item;
}

// Non-callable declarations have change dependencies too. Keep them separate
// from functions so type references never inflate call-site accounting.
function collectNonCallableChanges(index, change, oldParsed, currentSymbols, output, oldLines, options, baseEntry) {
    const nonCallable = s => NON_CALLABLE_TYPES.has(s.type) || s.type === 'record';
    const oldSymbols = [];
    for (const cls of oldParsed?.classes || []) {
        oldSymbols.push(cls);
        for (const member of cls.members || []) {
            const symbol = { ...member, type: member.memberType, className: cls.name };
            if (nonCallable(symbol)) oldSymbols.push(symbol);
        }
    }
    oldSymbols.push(...(oldParsed?.stateObjects || []).map(s => ({ ...s, type: 'state' })));
    const identity = s => `${s.type}\0${s.className || ''}\0${s.name}`;
    const before = new Map();
    for (const s of oldSymbols.filter(nonCallable)) {
        const key = identity(s);
        if (!before.has(key)) before.set(key, []);
        before.get(key).push(s);
    }
    const touches = (s, lines) => lines.some(line => line >= s.startLine && line <= (s.endLine || s.startLine));
    const language = index.languageOf(change.filePath);
    let currentSnapshots = new Map();
    let oldSnapshots = new Map();
    // Unsupported/recovered declaration shapes retain conservative range
    // reporting. Never turn a failed AST projection into a clean diff.
    try {
        if (currentSymbols.some(nonCallable)) currentSnapshots = declarationSnapshots(
            index._getFileLines(change.filePath).join('\n'), language, currentSymbols.filter(nonCallable));
    } catch (_) { /* fall back to symbol ranges */ }
    try {
        if (oldLines) oldSnapshots = declarationSnapshots(oldLines.join('\n'), language, oldSymbols.filter(nonCallable));
    } catch (_) { /* fall back to symbol ranges */ }
    const declarationLines = (s, lines, snapshot) => lines.filter(line =>
        touches(s, [line]) && (!snapshot || snapshot.lines.has(line)));
    const append = (symbol, kind, old = null, lines = null) => {
        const item = {
            name: symbol.name, type: symbol.type, className: symbol.className,
            filePath: change.filePath, relativePath: change.relativePath,
            startLine: symbol.startLine, endLine: symbol.endLine,
            addedLines: kind === 'deletedSymbols' ? [] : lines.added,
            deletedLines: kind === 'deletedSymbols' ? change.deletedLines.filter(line => touches(old, [line])) : lines.deleted,
        };
        if (kind === 'deletedSymbols') {
            if (symbol.className) Object.defineProperty(item, 'baseFileEntry', { value: baseEntry, enumerable: false });
            // The old identity no longer exists. Name occurrences are review
            // candidates, not proven references to the removed declaration.
            item.remainingReferences = index.usages(symbol.name, { includeTests: true, codeOnly: true })
                .filter(u => !u.isDefinition).map(u => ({
                    file: u.relativePath, line: u.line, expression: u.content,
                    reason: 'deleted-target-name-match', tier: 'unverified',
                }));
        } else {
            item.impact = impact(index, symbol.name, {
                file: change.relativePath, line: symbol.startLine, className: symbol.className,
                all: options.all, top: options.top,
            });
        }
        output[kind].push(item);
    };
    for (const symbol of currentSymbols.filter(nonCallable)) {
        const old = before.get(identity(symbol))?.shift();
        const currentSnapshot = currentSnapshots.get(symbol);
        const oldSnapshot = oldSnapshots.get(old);
        if (old && currentSnapshot && oldSnapshot && currentSnapshot.signature === oldSnapshot.signature) continue;
        const lines = {
            added: declarationLines(symbol, change.addedLines, currentSnapshot),
            deleted: old ? declarationLines(old, change.deletedLines, oldSnapshot) : [],
        };
        if (lines.added.length > 0 || lines.deleted.length > 0) {
            // When the base cannot be read, do not invent a new declaration.
            append(symbol, old || (!oldParsed && !change.untracked && !change.isNew)
                ? 'symbols' : 'newSymbols', old, lines);
        }
    }
    for (const group of before.values()) {
        for (const old of group) {
            if (touches(old, change.deletedLines)) append(old, 'deletedSymbols', old);
        }
    }
}

// ========================================================================
// STANDALONE HELPERS (used by diffImpact and parseDiff)
// ========================================================================

// Compare additions in the current revision and deletions in the base.
// An unchanged sibling also makes a file:line:name handle ambiguous.
function sharedCallableOwners(symbols) {
    const owners = new Map();
    const keyOf = symbol => `${symbol.startLine}\0${symbol.name}`;
    for (const symbol of symbols) {
        if (!isDiffCallable(symbol)) continue;
        const key = keyOf(symbol);
        const owner = symbol.className || '';
        if (!owners.has(key)) owners.set(key, owner);
        else if (owners.get(key) !== owner) owners.set(key, null);
    }
    return symbol => owners.get(keyOf(symbol)) === null;
}

function isDiffCallable(symbol) {
    const type = symbol.type || symbol.memberType || 'method';
    return !NON_CALLABLE_TYPES.has(type) || (type === 'field' && symbol.isMethod);
}

/**
 * Extract all callable symbols (functions + class methods) from a parse result,
 * matching how indexFile builds the symbol list — the identity keys
 * (`name\0className`) derived here are compared against INDEXED symbols, so
 * both normalizations indexFile applies must happen here too:
 * - Go/Rust methods are standalone functions with a `receiver`; indexFile
 *   derives className from it. Without this, every modified method's identity
 *   misses the old set and it reads as new + phantom-deleted.
 * - Class members include FIELDS; the indexed side filters NON_CALLABLE_TYPES,
 *   so the old side must too or every field in a changed file reads deleted.
 * @param {object} parsed - Result from parse()
 * @returns {Array<{name, className, startLine}>}
 */
function extractCallableSymbols(parsed) {
    const symbols = [];
    // Declared parameters travel with each symbol: `check` compares a
    // changed definition with its base declaration (fix #394).
    const signature = s => ({ params: s.params, paramsStructured: s.paramsStructured, generics: s.generics });
    for (const fn of parsed.functions) {
        const className = fn.className || (fn.receiver ? fn.receiver.replace(/^\*/, '') : '');
        symbols.push({ name: fn.name, className, startLine: fn.startLine, endLine: fn.endLine, ...signature(fn),
            ...(fn.sourceSpan && { sourceSpan: fn.sourceSpan }) });
    }
    for (const cls of parsed.classes) {
        if (cls.members) {
            for (const m of cls.members) {
                if (!isDiffCallable(m)) continue;
                symbols.push({ name: m.name, className: cls.name, startLine: m.startLine, endLine: m.endLine, ...signature(m),
                    ...(m.sourceSpan && { sourceSpan: m.sourceSpan }) });
            }
        }
    }
    return symbols;
}

/**
 * Unquote a git diff path: unescape C-style backslash sequences and strip tab metadata.
 * Git quotes paths containing special chars as "a/path\"with\"quotes".
 * @param {string} raw - Raw path string (may contain backslash escapes)
 * @returns {string} Unquoted path
 */
function unquoteDiffPath(raw) {
    // Git quotes UTF-8 bytes as adjacent octal escapes by default. Decode
    // each run as bytes, in the same pass as literal backslashes, so an
    // escaped backslash followed by digits stays part of the filename.
    const escapes = { '\\\\': '\\', '\\"': '"', '\\n': '\n', '\\t': '\t', '\\r': '\r',
        '\\b': '\b', '\\f': '\f', '\\v': '\v', '\\a': '\x07' };
    return raw.split('\t')[0].replace(/(?:\\[0-7]{3})+|\\[\\"abfnrtv]/g, part => {
        if (escapes[part] !== undefined) return escapes[part];
        return Buffer.from(part.slice(1).split('\\').map(octal => parseInt(octal, 8))).toString('utf8');
    });
}

/**
 * Parse unified diff output into structured change data
 * @param {string} diffText - Output from `git diff --unified=0`
 * @param {string} root - Project root directory
 * @param {Function} [include] - Select the file paths whose hunks to expand
 * @returns {Array<{ filePath, relativePath, addedLines, deletedLines }>}
 */
function parseDiff(diffText, root, include = null) {
    const changes = [];
    let currentFile = null;
    let pendingOldPath = null; // Track --- a/ path for deleted files
    let pendingNewFile = false;

    // Skip patch content without allocating an array of every line.
    // Inside a hunk, adding '++ b/file' is not a new file header.
    let inHunk = false;
    for (let start = 0, end; start < diffText.length; start = end + 1) {
        end = diffText.indexOf('\n', start);
        if (end < 0) end = diffText.length;
        if (inHunk && diffText[start] !== '@' && diffText[start] !== 'd') continue;
        const line = diffText.slice(start, end);
        if (line.startsWith('diff --git ')) {
            currentFile = null;
            pendingOldPath = null;
            pendingNewFile = false;
            inHunk = false;
            continue;
        }
        if (inHunk && !line.startsWith('@@')) continue;
        if (line === '--- /dev/null') pendingNewFile = true;
        // Track old file path from --- header for deleted-file detection
        // Handles both unquoted (--- a/path) and quoted (--- "a/path") formats
        const oldMatch = line.match(/^--- (?:"a\/((?:[^"\\]|\\.)*)"|a\/(.+?))\s*$/s);
        if (oldMatch) {
            const raw = oldMatch[1] !== undefined ? oldMatch[1] : oldMatch[2];
            pendingOldPath = unquoteDiffPath(raw);
            continue;
        }

        // Match file header: +++ b/path or +++ "b/path" or +++ /dev/null
        if (line.startsWith('+++ ')) {
            let relativePath;
            const isDevNull = line.startsWith('+++ /dev/null');
            if (isDevNull) {
                // File was deleted — use the --- a/ path
                if (!pendingOldPath) continue;
                relativePath = pendingOldPath;
            } else {
                const newMatch = line.match(/^\+\+\+ (?:"b\/((?:[^"\\]|\\.)*)"|b\/(.+?))\s*$/s);
                if (!newMatch) continue;
                const raw = newMatch[1] !== undefined ? newMatch[1] : newMatch[2];
                relativePath = unquoteDiffPath(raw);
            }
            pendingOldPath = null;
            if (include && !include(relativePath)) {
                currentFile = null;
                pendingNewFile = false;
                // No payload line begins with a bare Git file header.
                end = diffText.indexOf('\ndiff --git ', end);
                if (end < 0) break;
                continue;
            }
            currentFile = {
                filePath: path.join(root, relativePath),
                relativePath,
                addedLines: [],
                deletedLines: [],
                ...(pendingNewFile && { isNew: true }),
                ...(isDevNull && { isDeleted: true })
            };
            pendingNewFile = false;
            changes.push(currentFile);
            continue;
        }

        // Match hunk header: @@ -old,count +new,count @@
        if (line.startsWith('@@') && currentFile) {
            inHunk = true;
            const match = line.match(/@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
            if (match) {
                const oldStart = parseInt(match[1], 10);
                const oldCount = parseInt(match[2] || '1', 10);
                const newStart = parseInt(match[3], 10);
                const newCount = parseInt(match[4] || '1', 10);

                // Deleted lines (from old file)
                if (oldCount > 0) {
                    for (let i = 0; i < oldCount; i++) {
                        currentFile.deletedLines.push(oldStart + i);
                    }
                }

                // Added lines (in new file)
                if (newCount > 0) {
                    for (let i = 0; i < newCount; i++) {
                        currentFile.addedLines.push(newStart + i);
                    }
                }
            }
        }
    }

    return changes;
}

// ============================================================================
// AUDIT-ASYNC (Feature B)
// ============================================================================

// Languages for which audit-async runs (those with async/await keyword we
// track). Rust futures are audited separately (processRustFile, fix #370);
// Go/Java have no awaitable call results.
const JS_AUDIT_FAMILY = new Set(['javascript', 'typescript', 'tsx']);
const _AUDIT_ASYNC_LANGS = new Set([
    'javascript', 'typescript', 'tsx', 'python', 'html', 'csharp',
]);

// Follow a captured JS promise within its lexical scope, looking only for
// operations that require its resolved value. Passing/returning/awaiting the
// promise and its own methods are valid. Reassignment stops the inference;
// nested functions and shadowing blocks cannot borrow the outer binding.
function storedPromiseMisuse(call, functionNodes, producers, language, stored) {
    const { sameNode } = require('../languages/utils');
    const { JS_VALUE_WRAPPERS } = require('../languages/static-js');
    let value = call;
    while (JS_VALUE_WRAPPERS.has(value.parent?.type)) value = value.parent;
    const assignment = value.parent;
    if (!assignment || !['variable_declarator', 'assignment_expression'].includes(assignment.type)) return null;
    const binding = assignment.childForFieldName(assignment.type === 'variable_declarator' ? 'name' : 'left');
    if (binding?.type !== 'identifier') return null;
    let scope = assignment.parent;
    while (scope && scope.type !== 'statement_block' && !functionNodes.has(scope.type)) scope = scope.parent;
    if (!scope) return null;
    const name = binding.text;
    const root = scope.type === 'statement_block' ? scope : scope.childForFieldName('body') || scope;
    const visitChildren = producers.storedChildren(root, name, stored, call.endIndex);
    let stopped = false;
    let misuse = null;
    const namesBinding = node => !!node && ((['identifier', 'shorthand_property_identifier_pattern'].includes(node.type) && node.text === name) ||
        node.namedChildren.some(namesBinding));
    const shadows = block => (block.namedChildren || []).some(statement =>
        ['lexical_declaration', 'variable_declaration'].includes(statement.type) &&
        statement.namedChildren.some(decl => namesBinding(decl.childForFieldName('name'))));
    const visit = node => {
        if (stopped || misuse) return false;
        if (node.endIndex <= call.endIndex) return;
        if (functionNodes.has(node.type)) return;
        if (!sameNode(node, scope) && node.type === 'statement_block' && shadows(node)) return;
        if (node.type === 'catch_clause' && namesBinding(node.childForFieldName('parameter'))) return;
        if (node.type === 'for_statement' && shadows(node)) return;
        if (node.type === 'for_in_statement' && namesBinding(node.childForFieldName('left'))) {
            // A declared loop variable shadows; an undeclared one overwrites
            // the promise, so later uses cannot inherit its earlier type.
            if (!node.children.some(child => ['let', 'const'].includes(child.type))) stopped = true;
            return;
        }
        if (node.type === 'assignment_expression' && !sameNode(node, assignment) && node.childForFieldName('left')?.text === name) {
            const right = node.childForFieldName('right');
            if (right) visit(right);
            stopped = true;
            return;
        }
        if (node.type === 'identifier' && node.text === name && node.startIndex >= call.endIndex) {
            let use = node;
            while (JS_VALUE_WRAPPERS.has(use.parent?.type)) use = use.parent;
            const parent = use.parent;
            if (producers.asyncConsumerRole(use)) {
                misuse = node;
            } else if (parent?.type === 'spread_element' ||
                (['member_expression', 'subscript_expression'].includes(parent?.type) &&
                    sameNode(parent.childForFieldName('object'), use))) {
                if (producers.valueFlow(use, language).kind === 'used-as-value') misuse = node;
            } else if (parent?.type === 'binary_expression') {
                const operator = parent.childForFieldName('operator')?.text;
                if (['+', '-', '*', '/', '%', '**', '<', '>', '<=', '>=', '|', '&', '^', '<<', '>>', '>>>'].includes(operator)) misuse = node;
            } else if (parent?.type === 'unary_expression' && ['+', '-', '~'].includes(parent.childForFieldName('operator')?.text)) {
                misuse = node;
            } else if (parent && ['update_expression', 'augmented_assignment_expression'].includes(parent.type)) {
                misuse = node;
            } else if (parent && ['if_statement', 'while_statement', 'do_statement', 'ternary_expression'].includes(parent.type) &&
                sameNode(parent.childForFieldName('condition'), use)) {
                misuse = node;
            }
        }
        visitChildren(node, visit);
    };
    // A function root's body is the scan scope, never its parameters.
    visit(root);
    return misuse ? { line: misuse.startPosition.row + 1, variable: name,
        originLine: call.startPosition.row + 1, reason: 'stored-promise-used-as-value' } : null;
}

/**
 * Run an async/await audit across the project.
 *
 * Finds call sites that are likely missing an `await`. A site is flagged
 * when ALL of:
 *   1. The enclosing function is async (or top-level module code in an
 *      async-context module — JS modules with top-level await).
 *   2. The callee is provably async (its symbol's `isAsync` is true) OR
 *      the callee is a known async standard function (e.g., `fetch`).
 *   3. The call is not wrapped in `await` (or its Python equivalent).
 *   4. The value is lost or misused: discarded as a bare statement, stored
 *      in a local that is never read, or used as if it were the resolved
 *      value. A value that flows on (argument, collection, return,
 *      conditional branch, stored field) hands the awaitable to other code.
 *
 * Detection is AST-based per language; the language must support an
 * `await` keyword (JS/TS/Python/C#). Other languages are skipped.
 *
 * @param {object} index - ProjectIndex instance
 * @param {object} [options] - { file, exclude }
 * @returns {{issues: Array<{file:string,line:number,callerName:string,calleeName:string,reason?:string}>}}
 */
function auditAsync(index, options = {}) {
    index._beginOp();
    try {
        const { getParser, getLanguageAdapter, safeParse } = require('../languages');
        const issues = [];

        // Names select candidate sites. Structural languages then require
        // lexical or import identity; an unrelated namesake proves nothing.
        // What each async definition's call RETURNS decides the audit
        // (fix #364): coroutines must be awaited; async iterators and async
        // context managers are consumed by `async for` / `async with` and
        // only a discarded call is a defect; unknown producers (unresolved
        // decorators, disagreeing same-name definitions) are not audited.
        const producers = require('./async-producers');
        const isAsyncDef = def => producers.isDefAsync(def);
        const kindMemo = new Map();
        const asyncNamesByFamily = new Map();
        const auditFamily = language => (JS_AUDIT_FAMILY.has(language) || language === 'html' ? 'js' : language);
        const familyOf = def => auditFamily(index.files.get(def.file)?.language);
        for (const [name, defs] of index.symbols) {
            for (const def of defs) {
                if (!producers.isCallableDef(def) || !isAsyncDef(def)) continue;
                const family = familyOf(def);
                if (!asyncNamesByFamily.has(family)) asyncNamesByFamily.set(family, new Set());
                asyncNamesByFamily.get(family).add(name);
            }
        }
        // Class names (null for free functions) owning an async definition
        // of a name in a language family (a Python call never reaches a JS
        // definition), and whether a class name's ancestry or descendants
        // reach one of them (name level: a prefilter, never identity).
        const asyncOwners = new Map();
        const asyncOwnersOf = (name, family) => {
            const key = `${family}\0${name}`;
            let owners = asyncOwners.get(key);
            if (!owners) {
                owners = new Set((index.symbols.get(name) || [])
                    .filter(def => producers.isCallableDef(def) && producers.isDefAsync(def) &&
                        auditFamily(index.files.get(def.file)?.language) === family)
                    .map(def => def.className || null));
                asyncOwners.set(key, owners);
            }
            return owners;
        };
        const familyMemo = new Map();
        const ownerFamily = owner => {
            let family = familyMemo.get(owner);
            if (family) return family;
            family = new Set([owner]);
            for (const queue = [owner]; queue.length > 0 && family.size < 256;) {
                for (const parent of index._getInheritanceParents?.(queue.shift(), null) || []) {
                    const parentName = typeof parent === 'string' ? parent : parent?.name;
                    if (parentName && !family.has(parentName)) { family.add(parentName); queue.push(parentName); }
                }
            }
            for (const queue = [owner]; queue.length > 0 && family.size < 512;) {
                for (const child of index.extendedByGraph?.get(queue.shift()) || []) {
                    const childName = typeof child === 'string' ? child : child?.name;
                    if (childName && !family.has(childName)) { family.add(childName); queue.push(childName); }
                }
            }
            familyMemo.set(owner, family);
            return family;
        };
        const ownerFamilyMayOwn = (owner, owners) => {
            const family = ownerFamily(String(owner).replace(/<.*$/s, '').split('.').pop());
            for (const candidate of owners) if (candidate && family.has(candidate)) return true;
            return false;
        };
        // A homonym in a different runtime cannot establish a producer
        // or compete with an actual receiver, task type or extension.
        const csharpNames = new Map();
        const csharpDefs = name => {
            if (!csharpNames.has(name)) {
                csharpNames.set(name, (index.symbols.get(name) || []).filter(def => familyOf(def) === 'csharp'));
            }
            return csharpNames.get(name);
        };
        // A custom C# task-like type can implement the protocol itself.
        // An extension method can even make Task<T> directly enumerable.
        const knownTasks = (defs, role) => {
            if (role === 'async-for' && csharpDefs('GetAsyncEnumerator')
                .some(def => def.isExtensionMethod)) return false;
            let found = false;
            for (const def of defs) {
                if (!producers.isCallableDef(def)) continue;
                if (typeof def.returnType !== 'string') return false;
                const name = def.returnType.split('<', 1)[0].trim();
                if (name !== 'Task' && name !== 'ValueTask' && name !== 'System.Threading.Tasks.Task' &&
                    name !== 'System.Threading.Tasks.ValueTask') return false;
                if (!def.file || csharpDefs(name).length) return false;
                const usings = require('./type-denotation').csharpUsings(index, def.file, def.namespace);
                const first = name.split('.')[0];
                if (usings.unreadable || usings.aliases.has(first) || usings.ambiguousAliases.has(first)) return false;
                found = true;
            }
            return found;
        };
        // A second synchronous C# definition keeps an untyped call
        // ambiguous, even if it is in another file.
        const globalKinds = new Map();
        const globalKind = (name) => {
            if (!globalKinds.has(name)) {
                globalKinds.set(name, producers.collapseKinds(index, csharpDefs(name), kindMemo, true));
            }
            return globalKinds.get(name);
        };
        let skippedUnknown = 0;
        // Module scopes of imported Python modules, read once per audit.
        const moduleScopes = new Map();
        const noAsyncNames = new Set();

        // Rust futures (fix #370): producers are definitions whose call
        // returns a future; every call site is audited, sync fns included.
        let rustContext = null;
        const skippedFutures = { count: 0 };
        const rustProducers = () => {
            if (!rustContext) {
                const futureTypes = producers.rustProjectFutureTypes(index);
                rustContext = { futureTypes, futureDefs: producers.rustFutureDefIndex(index, futureTypes) };
            }
            return rustContext;
        };
        function processRustFile(filePath, fileEntry) {
            const { futureTypes, futureDefs } = rustProducers();
            // Local future closures (`let f = || async {..}`) are a parser
            // fact of the file; with neither those nor any project producer
            // there is nothing to audit.
            const asyncClosures = new Set(fileEntry.asyncClosureNames || []);
            if (futureDefs.size === 0 && asyncClosures.size === 0) return;
            // Build-time fact (fix #371/#372): the shapes of calls whose value
            // is not consumed where produced. Unless one of them can reach a
            // visible future producer (the same record-level tests, on the
            // fields the shape keeps), the file's call records are never
            // loaded.
            // A file whose macro expansions' calls are not derived yet may
            // hold a lost future among them (fix #374): read its calls.
            if (asyncClosures.size === 0 && Array.isArray(fileEntry.openCalls) &&
                !(fileEntry.rustMacroExpansion?.callsPending &&
                    (fileEntry.rustMacroExpansion.calleeNames || []).some(name => futureDefs.has(name))) &&
                !fileEntry.openCalls.some(shape => {
                    const record = parseOpenCallShape(shape);
                    return futureDefs.has(record.name) &&
                        !producers.rustRecordValueConsumed(index, futureDefs, futureTypes, record) &&
                        producers.rustRecordMayReachFuture(record, futureDefs, index, filePath);
                })) return;
            const calls = index.getCachedCalls(filePath);
            if (!Array.isArray(calls)) return;
            // Only files with a call shape that can reach a future producer
            // or a local future closure, and whose value is not consumed
            // right away (`.await`ed or passed on, a parser fact), are
            // re-parsed (fix #371).
            const candidates = calls.filter(call => call?.name && !call.inMacro &&
                Number.isInteger(call.callStart) && Number.isInteger(call.callEnd) &&
                !producers.rustRecordValueConsumed(index, futureDefs, futureTypes, call) &&
                ((call.localShadow && asyncClosures.has(call.name)) ||
                producers.rustRecordMayReachFuture(call, futureDefs, index, filePath)));
            if (candidates.length === 0) return;
            // Resolve before reading (fix #371): a file whose candidates reach
            // no future producer through the engine is never parsed. Local
            // future closures are file facts and always need the tree.
            let calleeMemo;
            if (!candidates.some(call => call.localShadow && asyncClosures.has(call.name))) {
                const resolved = producers.rustResolveCandidates(
                    { index, futureTypes, futureDefs, fileEntry, filePath }, candidates);
                if (!resolved.needsTree) return;
                calleeMemo = resolved.calleeMemo;
            }
            let tree;
            try {
                const parser = getParser('rust');
                if (!parser) return;
                tree = safeParse(parser, index._readFile(filePath));
            } catch (_) { return; }
            if (!tree) return;
            for (const issue of producers.auditRustFile({
                index, futureTypes, futureDefs, fileEntry, filePath, tree, calls,
                asyncClosures, skipped: skippedFutures, calleeMemo,
            })) issues.push(issue);
        }

        // Process one file: find async functions, then call sites within them.
        function processFile(filePath, fileEntry) {
            if (fileEntry?.language === 'rust') return processRustFile(filePath, fileEntry);
            if (!fileEntry || !_AUDIT_ASYNC_LANGS.has(fileEntry.language)) return;
            const language = fileEntry.language;

            const family = auditFamily(language);
            const asyncCandidateNames = asyncNamesByFamily.get(family) || noAsyncNames;
            const knownAsyncGlobals = new Set(langTraits(language)?.knownAsyncGlobals || []);
            // Collect async functions for enclosing-scope attribution.
            const asyncFns = [];
            if (Array.isArray(fileEntry.symbols)) {
                for (const sym of fileEntry.symbols) {
                    if (!sym || !sym.startLine || !sym.endLine) continue;
                    if (producers.isDefAsync(sym)) asyncFns.push(sym);
                }
            }
            if (asyncFns.length === 0 && language !== 'python') return;
            const cachedCalls = index.getCachedCalls(filePath);
            const indexedCalls = Array.isArray(cachedCalls) ? cachedCalls : [];

            // Which calls can reach an async producer. C# resolves member
            // calls per receiver type, so any async definition's name
            // counts. A structural bare call reaches one only through this
            // file's own definitions, an import (by its source name; a
            // default import by the name its project module exports as
            // default), a Python star import, or a runtime global.
            // Structural method calls are never audited (no receiver
            // evidence).
            let moduleImports = language === 'python'
                ? producers.createModuleImportResolver(index, fileEntry, moduleScopes) : null;
            let candidateName;
            if (language === 'csharp') {
                candidateName = name => asyncCandidateNames.has(name) || knownAsyncGlobals.has(name);
            } else {
                // A default import names the definition its project module
                // exports as default; a module outside the project names none.
                const defaultExportMayBeAsync = binding => {
                    const relative = fileEntry.moduleResolved?.[binding.module];
                    const source = relative ? index.files.get(path.resolve(index.root, relative)) : null;
                    return (source?.exportDetails || []).some(entry =>
                        entry.type === 'default' && asyncCandidateNames.has(entry.name));
                };
                // A JS/TS import read through the module's re-exports to the
                // function it declares (fix #402): `export { default } from`,
                // `export { f as g } from`, `export * from`.
                const exportedAsync = binding => {
                    if (language === 'python') return moduleImports.forwardedAsync(binding, asyncCandidateNames);
                    if (!JS_AUDIT_FAMILY.has(language)) return false;
                    const relative = fileEntry.moduleResolved?.[binding.module];
                    if (!relative) return false;
                    return producers.jsModuleExportReaches(index, path.resolve(index.root, relative),
                        binding.kind === 'default' ? 'default' : binding.name, isAsyncDef, moduleScopes);
                };
                // Decided per local name on first use: only names this file
                // calls pay for reading re-exports.
                let bindingsByLocal = null;
                const importedProducers = new Map();
                const importedProducerName = name => {
                    if (importedProducers.has(name)) return importedProducers.get(name);
                    if (!bindingsByLocal) {
                        bindingsByLocal = new Map();
                        for (const binding of fileEntry.importBindings || []) {
                            const local = binding.alias || binding.name;
                            if (!bindingsByLocal.has(local)) bindingsByLocal.set(local, []);
                            bindingsByLocal.get(local).push(binding);
                        }
                    }
                    const producer = (bindingsByLocal.get(name) || []).some(binding =>
                        (binding.kind === 'default' ? defaultExportMayBeAsync(binding)
                            : asyncCandidateNames.has(binding.name)) || exportedAsync(binding));
                    importedProducers.set(name, producer);
                    return producer;
                };
                const fileAsyncNames = new Set(asyncFns.map(fn => fn.name));
                // Text prefilter only: the AST decides what a star import binds.
                let starImport;
                const hasStarImport = () => {
                    if (starImport === undefined) {
                        try {
                            starImport = language === 'python' && /\bimport\s+\*/.test(index._readFile(filePath));
                        } catch (_) { starImport = false; }
                    }
                    return starImport;
                };
                candidateName = name => knownAsyncGlobals.has(name) || importedProducerName(name) ||
                    (asyncCandidateNames.has(name) && (fileAsyncNames.has(name) || hasStarImport()));
            }
            // A structural method call is audited when its receiver carries
            // evidence the engine can resolve (fix #402): a constructed,
            // annotated or flow-typed receiver, an imported module, or the
            // enclosing instance (`this.m()`, `self.m()`); the engine's
            // callee at that site then decides the producer.
            const selfNames = langTraits(language)?.selfParam || [];
            // Name-level prefilter (the engine decides identity): an async
            // definition of the name owned by the receiver's class family, a
            // module function for a module receiver.
            let classByFunction = null;
            const enclosingClassOf = call => {
                const start = call.enclosingFunction?.startLine;
                if (!Number.isInteger(start)) return null;
                if (!classByFunction) {
                    classByFunction = new Map();
                    for (const symbol of fileEntry.symbols || []) {
                        const key = `${symbol.startLine}\0${symbol.name}`;
                        if (!classByFunction.has(key)) classByFunction.set(key, symbol.className || null);
                    }
                }
                return classByFunction.get(`${start}\0${call.enclosingFunction.name}`) || null;
            };
            const typedMethodCall = call => {
                if (language === 'csharp' || !call.isMethod || call.isPotentialCallback || call.awaited ||
                    call.passedAsArgument) return false;
                if (language === 'python' && call.receiverIsModule) {
                    const module = moduleImports.namespace(call.receiver);
                    if (module && moduleImports.forwardedAsync({ module, name: call.name }, asyncCandidateNames)) return true;
                }
                if (!asyncCandidateNames.has(call.name)) return false;
                const owners = asyncOwnersOf(call.name, auditFamily(language));
                if (owners.size === 0) return false;
                if (call.receiverIsModule) return owners.has(null);
                // A field hop (`self.conn.send()`) names no type the record
                // keeps; it stays unaudited.
                if (call.selfAttribute || call.receiverField || call.receiverRoot) return false;
                const owner = call.receiverType || (selfNames.includes(call.receiver) ? enclosingClassOf(call) : null);
                return !!owner && ownerFamilyMayOwn(owner, owners);
            };
            const typedCalls = new Set(indexedCalls.filter(typedMethodCall));
            const candidateCall = call => !!call?.name && (((language === 'csharp' || !call.isMethod) &&
                candidateName(call.name)) || typedCalls.has(call));
            const typedMethodStarts = new Set([...typedCalls]
                .map(call => call.callStart ?? call.callSite?.start).filter(Number.isInteger));
            // The record start of a typed method call node: its own start, or
            // its method name token's (records that keep only the token).
            const typedMethodStart = callNode => {
                if (typedMethodStarts.size === 0) return null;
                if (typedMethodStarts.has(callNode.startIndex)) return callNode.startIndex;
                const fn = callNode.childForFieldName('function');
                const token = fn?.childForFieldName('property') || fn?.childForFieldName('attribute');
                return token && typedMethodStarts.has(token.startIndex) ? token.startIndex : null;
            };
            // A file none of whose indexed calls can reach an async producer
            // has nothing to audit: skip the re-parse (dominant cost on large
            // repos). Files without call records are parsed as before.
            if (language !== 'html' && Array.isArray(cachedCalls) && !cachedCalls.some(candidateCall)) return;

            // Re-parse file to find awaited-vs-not call sites. We use a fresh
            // parse rather than tree cache because we want to walk every
            // call_expression in the async function ranges.
            let parser, content, tree;
            try {
                if (language === 'html') {
                    const htmlModule = getLanguageAdapter('html');
                    const htmlParser = getParser('html');
                    const jsParser = getParser('javascript');
                    if (!htmlParser || !jsParser) return;
                    content = index._readFile(filePath);
                    const blocks = htmlModule.extractScriptBlocks(content, htmlParser);
                    if (blocks.length === 0) return;
                    const virtualJS = htmlModule.buildVirtualJSContent(content, blocks);
                    tree = safeParse(jsParser, virtualJS);
                } else {
                    parser = getParser(language);
                    if (!parser) return;
                    content = index._readFile(filePath);
                    tree = safeParse(parser, content);
                }
            } catch (_) { return; }
            if (!tree) return;
            const stored = new Map(); // per-tree facts about stored awaitables
            const resolveLexical = producers.createLexicalResolver(fileEntry, language, moduleImports);
            // The C# parser anchors each invocation at its method name,
            // including generic and conditional calls. Two receivers of the
            // same method can share a line, and the receiver of a multi-line
            // call starts on a different line from the name.
            const candidates = indexedCalls.filter(candidateCall);
            const csharpCalls = language === 'csharp' ? new Map() : null;
            const csharpLocals = csharpCalls ? new Map() : null;
            if (csharpCalls) for (const call of candidates) {
                if (!call.isPotentialCallback && Number.isInteger(call.callSite?.start)) {
                    csharpCalls.set(call.callSite.start, call);
                }
            }

            // Imports the imported module's own scope cannot settle resolve
            // through the engine, once per enclosing callable and only for
            // candidate sites. A globally unique name is a search candidate,
            // never producer identity.
            const producerCallees = csharpCalls ? null :
                producers.createImportedProducerResolver(index, filePath, fileEntry, candidates);

            // Walk every call_expression within an async function range.
            const callTypes = new Set([
                'call_expression', 'call', 'method_invocation',
                'invocation_expression', 'object_creation_expression',
            ]);

            // Function-boundary nodes per language (used to find the nearest
            // enclosing function and determine if IT is async — not just any
            // outer ancestor).
            const FN_NODE_TYPES = {
                javascript: new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'generator_function', 'generator_function_declaration']),
                typescript: new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'generator_function', 'generator_function_declaration', 'function_signature']),
                tsx:        new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'generator_function', 'generator_function_declaration', 'function_signature']),
                html:       new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'generator_function', 'generator_function_declaration']),
                python:     new Set(['function_definition', 'async_function_definition', 'lambda']),
                csharp:     new Set(['method_declaration', 'local_function_statement',
                    'anonymous_method_expression', 'lambda_expression']),
            }[language] || new Set();

            // Function names and parameters may literally be called async.
            // Only the keyword token or a C# modifier marks the function.
            function isAsyncFnNode(node) {
                if (node.type === 'async_function_definition') return true;
                for (let i = 0; i < node.childCount; i++) {
                    const child = node.child(i);
                    if (child.type === 'async' || child.type === 'modifier' && child.text === 'async') return true;
                }
                return false;
            }

            // Declarations can share a line or put the initializer on a
            // different line. Match the function itself, never a line peer.
            const asyncByStart = new Map();
            for (const fn of asyncFns) {
                const start = fn.sourceSpan?.start;
                if (Number.isInteger(start) && (!asyncByStart.has(start) || asyncByStart.get(start).bodyScopedName)) {
                    asyncByStart.set(start, fn);
                }
            }
            const byFunction = new Map();
            function asyncOwner(node) {
                if (byFunction.has(node.id)) return byFunction.get(node.id);
                let owner = null;
                if (isAsyncFnNode(node)) {
                    // A callable property can be indexed at the pair's key.
                    const pair = node.parent?.type === 'pair' ? node.parent : null;
                    owner = asyncByStart.get(node.startIndex) || (pair && asyncByStart.get(pair.startIndex)) || {
                        name: node.childForFieldName('name')?.text || '<anonymous>',
                        startLine: node.startPosition.row + 1,
                        endLine: node.endPosition.row + 1,
                    };
                }
                byFunction.set(node.id, owner);
                return owner;
            }

            function nearestAsyncEnclosing(callNode) {
                // Python creates a dormant coroutine even in a synchronous
                // scope. A discarded expression never runs; returning or
                // passing it to an event-loop consumer remains intentional.
                let expression = callNode;
                while (expression.parent?.type === 'parenthesized_expression') expression = expression.parent;
                const discardedPython = language === 'python' && expression.parent?.type === 'expression_statement';
                let cur = callNode.parent;
                while (cur) {
                    if (FN_NODE_TYPES.has(cur.type)) {
                        const owner = asyncOwner(cur);
                        if (owner) return owner;
                        if (discardedPython || langTraits(language)?.storedCoroutines) return {
                            name: cur.childForFieldName('name')?.text || '<anonymous>',
                            startLine: cur.startPosition.row + 1,
                            endLine: cur.endPosition.row + 1,
                        };
                        return null; // Inner non-async fn — stop, don't leak into outer scope.
                    }
                    cur = cur.parent;
                }
                return discardedPython ? { name: '<module>' } : null;
            }

            // Which definition a call reaches, and what calling it returns.
            // Lexical scope first, then import identity. Unrelated project
            // definitions cannot turn a builtin or an unbound call async.
            function calleeProducerKind(callNode, calleeName, isMethodCall, nameNode, role, owner) {
                if (language === 'csharp') {
                    // C# method identity is nominal. Prefer the indexed
                    // receiver type at this call site; fall back only when
                    // every project definition with the name is async.
                    const site = csharpCalls.get(nameNode.startIndex);
                    const indexed = site?.name === calleeName && site.isMethod === isMethodCall &&
                        site.callSite.end === nameNode.endIndex ? site : null;
                    // A local delegate shadows the method. Its return value
                    // cannot be inferred from the same-named method.
                    if (indexed?.localShadow) return null;
                    if (indexed?.receiverIsTypeQualified && !indexed.receiverType) {
                        const target = require('./callers').csharpStaticCallTarget(
                            index, owner, fileEntry, indexed, nameNode);
                        if (!target || familyOf(target) !== family || (role && !knownTasks([target], role))) return null;
                        return producers.collapseKinds(index, [target], kindMemo, true);
                    }
                    let receiverType = indexed?.receiverType || null;
                    if (!receiverType && indexed?.receiverField && indexed?.receiverRootType) {
                        const field = (fileEntry.symbols || []).find(symbol =>
                            symbol.type === 'field' &&
                            symbol.className === indexed.receiverRootType &&
                            symbol.name === indexed.receiverField);
                        receiverType = field?.fieldType || null;
                    }
                    // The receiver's type and its project ancestors own the
                    // member (fix #395: `s.SaveAsync()`, `_svc.SaveAsync()`);
                    // a typed receiver owning none of the async definitions
                    // (an external type's own method) is not audited.
                    const owners = new Set();
                    const typeName = receiverType ? String(receiverType).replace(/<.*$/s, '').replace(/\?$/, '')
                        .split('.').pop() : null;
                    for (const queue = typeName ? [typeName] : []; queue.length > 0 && owners.size < 64;) {
                        const owner = queue.shift();
                        if (!owner || owners.has(owner)) continue;
                        owners.add(owner);
                        // The generic inheritance lookup can fall back to
                        // another language's class when this is an external
                        // receiver. Only C# edges may introduce an owner.
                        const edges = index.extendsGraph?.get(owner);
                        for (const parent of index._getInheritanceParents?.(owner, filePath) || []) {
                            if (edges?.[0]?.file && !edges.some(edge =>
                                familyOf(edge) === family && edge.parents.includes(parent))) continue;
                            queue.push(typeof parent === 'string' ? parent : parent?.name);
                        }
                    }
                    const receiverDefs = owners.size > 0
                        ? csharpDefs(calleeName).filter(def =>
                            producers.isCallableDef(def) && owners.has(def.className))
                        : [];
                    if (role && !knownTasks(receiverDefs.length ? receiverDefs : csharpDefs(calleeName), role)) {
                        return null;
                    }
                    if (receiverDefs.length > 0) return producers.collapseKinds(index, receiverDefs, kindMemo, true);
                    return typeName && isMethodCall && indexed?.receiver !== 'this' ? null : globalKind(calleeName);
                }
                if (isMethodCall && language === 'python') {
                    const defs = moduleImports.member(callNode, calleeName, resolveLexical);
                    if (defs) return producers.collapseKinds(index, defs, kindMemo, true);
                }
                let lexical;
                if (!isMethodCall && resolveLexical) {
                    lexical = resolveLexical(callNode, calleeName);
                    if (lexical?.shadowed) return null;
                    if (lexical?.defs) return producers.collapseKinds(index, lexical.defs, kindMemo, true);
                }
                // An import is read in the imported module itself when that
                // proves the definition; otherwise the engine must establish
                // the call's target.
                if (lexical?.imports || lexical?.star) {
                    moduleImports ||= producers.createModuleImportResolver(index, fileEntry, moduleScopes);
                    const defs = lexical.star ? moduleImports.star(calleeName, lexical.star)
                        : moduleImports.fromImports(lexical.imports);
                    if (defs) return producers.collapseKinds(index, defs, kindMemo, true);
                    if (lexical.star) return null;
                }
                const typedStart = isMethodCall ? typedMethodStart(callNode) : null;
                const targets = lexical?.external || typedStart != null
                    ? producerCallees(callNode, typedStart ?? callNode.startIndex).filter(def => familyOf(def) === family) : [];
                if (targets.length > 0) return producers.collapseKinds(index, targets, kindMemo, true);
                return !isMethodCall && !lexical?.external && knownAsyncGlobals.has(calleeName)
                    ? 'coroutine' : null;
            }

            function isAwaited(callNode) {
                let current = callNode.parent;
                let depth = 0;
                while (current && depth++ < 5) {
                    if (current.type === 'parenthesized_expression') {
                        current = current.parent;
                        continue;
                    }
                    if (current.type === 'await_expression' || current.type === 'await') return true;
                    // C#'s canonical `await Task().ConfigureAwait(false)`
                    // wraps the original invocation in a member-access +
                    // invocation chain before the await node.
                    if (language === 'csharp' && [
                        'member_access_expression',
                        'invocation_expression',
                        'conditional_access_expression',
                        'member_binding_expression',
                    ].includes(current.type)) {
                        current = current.parent;
                        continue;
                    }
                    return false;
                }
                return false;
            }

            function visit(node) {
                if (!node) return;
                if (callTypes.has(node.type)) {
                    let enclosing;
                    {
                        // Get the callee name + skip if not async.
                        let funcNode = node.childForFieldName('function') ||
                                         node.childForFieldName('name');
                        const unpacked = funcNode?.type === 'list_splat' &&
                            require('../languages/python').unpackedCallName(funcNode);
                        if (unpacked) funcNode = unpacked;
                        const line = (unpacked || node).startPosition.row + 1;
                        // C# `obj?.DoAsync()`: the member binding names it (fix #395).
                        if (funcNode?.type === 'conditional_access_expression') {
                            funcNode = (funcNode.namedChildren || []).find(child =>
                                child.type === 'member_binding_expression') || funcNode;
                        }
                        if (funcNode) {
                            let calleeName;
                            let isMethodCall = false;
                            if (funcNode.type === 'member_expression' || funcNode.type === 'attribute' ||
                                funcNode.type === 'selector_expression' || funcNode.type === 'field_expression' ||
                                // C# `obj.DoAsync()`, `obj?.DoAsync()` (fix #395).
                                funcNode.type === 'member_access_expression' ||
                                funcNode.type === 'member_binding_expression') {
                                const prop = funcNode.childForFieldName('property') ||
                                             funcNode.childForFieldName('field') ||
                                             funcNode.childForFieldName('attribute') ||
                                             funcNode.childForFieldName('name');
                                // `obj.Save<T>()` names the method Save.
                                calleeName = prop ? (prop.type === 'generic_name'
                                    ? (prop.namedChild(0)?.text || null) : prop.text) : null;
                                isMethodCall = true;
                                funcNode = prop;
                            } else if (funcNode.type === 'generic_name') {
                                calleeName = funcNode.namedChild(0)?.text || null;
                            } else {
                                calleeName = funcNode.text;
                            }
                            // Structural method calls (`obj.get()`) need
                            // receiver evidence: the engine's callee at a
                            // typed receiver (fix #402).
                            const methodBlocked = isMethodCall && language !== 'csharp' &&
                                typedMethodStart(node) == null;
                            // A protocol consumer iterates or disposes its operand.
                            // It does not await a coroutine that produces the operand.
                            const typedMember = isMethodCall && language !== 'csharp';
                            if (calleeName && !methodBlocked &&
                                (candidateName(calleeName) || typedMember) &&
                                !isAwaited(node) && (enclosing = nearestAsyncEnclosing(node))) {
                                const role = unpacked ? 'unpacked' : producers.asyncConsumerRole(node, csharpLocals);
                                const kind = calleeProducerKind(node, calleeName, isMethodCall, funcNode, role, enclosing);
                                if (kind && kind !== 'void' && (!role || kind === 'coroutine')) {
                                    if (kind === 'unknown') {
                                        skippedUnknown++;
                                    } else if (kind === 'iterator' || kind === 'context-manager') {
                                        // Not awaitable: iterated / entered /
                                        // passed on. Only a discarded call
                                        // is lost.
                                        if (producers.isDiscardedCall(node)) {
                                            issues.push({
                                                file: fileEntry.relativePath || filePath,
                                                line,
                                                callerName: enclosing.name,
                                                calleeName,
                                                reason: kind === 'iterator'
                                                    ? 'async-iterator-discarded'
                                                    : 'async-context-manager-discarded',
                                            });
                                        }
                                    } else {
                                        // fix #367c: an awaitable that flows on
                                        // (argument, collection, return, branch)
                                        // is not a missing await; a lost value or
                                        // one used as if resolved is.
                                        let finding = null;
                                        const flow = role === 'configured-discard' ? { kind: 'discarded' } :
                                            role ? { kind: 'used-as-value' } : producers.valueFlow(node, language, stored);
                                        if (flow.kind === 'discarded') {
                                            finding = {};
                                        } else if (flow.kind === 'used-as-value') {
                                            finding = { reason: 'async-result-used-as-value' };
                                        } else if (flow.kind === 'stored') {
                                            const promise = langTraits(language)?.storedPromises;
                                            finding = (promise
                                                ? storedPromiseMisuse(node, FN_NODE_TYPES, producers, language, stored) : null) ||
                                                (langTraits(language)?.storedCoroutines
                                                    ? producers.storedCoroutineMisuse(node, flow.holder, flow.binding,
                                                        FN_NODE_TYPES, language, stored) : null) ||
                                                (producers.storedValueRead(flow.holder, flow.binding, FN_NODE_TYPES, stored, promise)
                                                    ? null : {});
                                        }
                                        if (finding) {
                                            issues.push({
                                                file: fileEntry.relativePath || filePath,
                                                line,
                                                callerName: enclosing.name,
                                                calleeName,
                                                ...finding,
                                            });
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                for (let i = 0; i < node.namedChildCount; i++) {
                    visit(node.namedChild(i));
                }
            }
            visit(tree.rootNode);
        }

        // Apply file/exclude filters via index.matchesFilters when available.
        const exclude = Array.isArray(options.exclude) ? options.exclude : [];
        const fileFilter = options.file || null;

        for (const [filePath, fileEntry] of index.files) {
            if (exclude.length > 0 && !index.matchesFilters(filePath, { exclude })) continue;
            if (fileFilter && !(fileEntry.relativePath || '').includes(fileFilter)) continue;
            processFile(filePath, fileEntry);
        }

        // Stable ordering (rule #11): sort by (file, line, callerName, calleeName).
        issues.sort((a, b) => {
            const fc = codeUnitCompare(String(a.file), String(b.file));
            if (fc !== 0) return fc;
            if (a.line !== b.line) return a.line - b.line;
            const cc = codeUnitCompare(String(a.callerName || ''), String(b.callerName || ''));
            if (cc !== 0) return cc;
            return codeUnitCompare(String(a.calleeName || ''), String(b.calleeName || ''));
        });

        return {
            issues,
            totalIssues: issues.length,
            filesAffected: new Set(issues.map(i => i.file)).size,
            skippedUnknown,
            ...(skippedFutures.count > 0 && { skippedFutures: skippedFutures.count }),
        };
    } finally { index._endOp(); }
}

module.exports = {
    context,
    smart,
    detectCompleteness,
    related,
    impact,
    about,
    diffImpact,
    parseDiff,
    extractCallableSymbols,
    unquoteDiffPath,
    auditAsync,
    tagInTestCase,
    planAmbiguityCandidates,
    // Exported for tests: with the callback-gate fix every natural producer
    // of call-not-resolved is closed — the listing contract (counted ⇒
    // listed) is pinned directly since no fixture can reach it end-to-end.
    callableReferenceSites,
    callNotResolvedEntries,
    // Shared with tracing.js (trace/blast/reverseTrace root accounts) — the
    // tree commands compose the same text-ground account at their root hop.
    composeAccount,
    // Test discovery shares impact's per-token type-reference evidence.
    findTypeReferences,
};
