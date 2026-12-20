/**
 * core/check.js - Pre-commit check: what can this change break?
 *
 * Every changed declaration gets a verdict from what the change DID, not
 * from the fact that it changed:
 *
 *   modified   a change that leaves the callable's contract alone (header,
 *              kind, inferred return: core/change-kinds.js) is inert: no
 *              caller can observe it through the contract. A contract
 *              change is checked against its call sites. A change that
 *              moves where the body's own paths end is review whatever
 *              the contract did: the toolchain holds the lines the change
 *              did not write to those paths.
 *   added      a declaration whose name occurs nowhere outside the lines
 *              the diff added, and that cannot take part in anything that
 *              existed (core/capture.js), is inert.
 *   deleted    the base revision's declaration is assessed with the rule
 *              the dead-code audit uses (core/deletion.js): nothing depends
 *              on it, something does, or a named shield says a zero is not
 *              evidence.
 *
 * The three verdicts:
 *
 *   blocked    static checks found a conflict, such as a confirmed call
 *              that no longer fits the signature, an import of a missing
 *              name, or a call to a deleted function.
 *   review     change exposure or call requirements are not settled:
 *              the reason is named and the sites are listed.
 *   ready      no unresolved exposure remains in the modeled checks.
 *
 * A changed outgoing call is checked too (core/outgoing-check.js): one that
 * cannot fit its callee is a break; one that fits is settled only when
 * nothing the language's checker enforces on it is left unproven
 * (core/call-fit.js), and otherwise counts among the item's unverified
 * outgoing calls, each with the one reason it is not settled.
 *
 * TRUST is the worst verdict among the items. BLOCKED means a static
 * check found a conflict or the check itself could not run. A conflict
 * can still be valid at runtime, e.g. an omitted argument in JavaScript.
 */

'use strict';

const { diffImpact, composeAccount, callNotResolvedEntries } = require('./analysis');
const { providedNames, addedLocalCallRisks } = require('./change-kinds');
const { outgoingChecker } = require('./outgoing-check');
const { holderTypeSite, carriesUnwrittenNames } = require('./call-fit');
const { guideFor } = require('./review-guide');
const { outgoingSummary, outgoingSiteTotals, outgoingAction, siteLocation, checkItemName, firstHeldCall, CALL_ADVICE } = require('./output/check');
const fs = require('fs');
const path = require('path');
const { isValueDefinition, isTestPath, codeUnitCompare } = require('./shared');
const { langTraits } = require('../languages');
const { assessDeletion, definiteDependentsOf, REASON_TEXT } = require('./deletion');
const { occurrencesOutsideChange, captureHazards, shapeChangeOf, literalsLackingMember, newOwnerUnreached,
    decoratorsRegisterNothing, HAZARD_TEXT } = require('./capture');
const { isFrameworkEntrypoint } = require('./entrypoints');
const { scanTextOnly, externalSymlinkSummary } = require('./source-universe');
const { reviewItemsOf } = require('./review-items');
const { reviewTestSite } = require('./check-test-site');
const { createTestModel, linkFiles, commandsFor, testSiteKey } = require('./test-units');
// Reasons a file has no command that are about the file, not the runner.
const FILE_WOULD_NOT_RUN = new Set(['declared-indirectly', 'collection-switched-off', 'conditional-tests']);
const { resolveTarget, flaggedPaths } = require('./snapshot');
const { projectKind, submoduleOf } = require('./deletion');

const VERDICT_RANK = { ready: 0, review: 1, blocked: 2 };
// Item reasons that are about the calls an item makes: each has its own
// action line, which names the calls.
const OUTGOING_REASONS = new Set(['outgoing-signature-mismatch', 'outgoing-call-unverified']);

// What a change did inside a callable's own body that its callers cannot
// see and the toolchain can: the item is reviewed whoever depends on it.
const BODY_TEXT = Object.freeze({
    'local-call-arity-conflict': 'compare the argument count with the local function parameters',
    'non-callable-parameter': 'check the parameter type before calling it as a function',
    'local-call-type-conflict': 'compare the argument type with the local function parameter',
    'local-callee-rebound': 'a local binding changed for an existing call',
    'restricted-line-break': 'check for a changed line break at this token, including inside comments',
    'conditional-compilation-changed': 'check which declarations and uses compile together in each supported configuration',
    'local-use-removed': 'check the local declaration after its last apparent use was removed',
    'try-call-removed': 'check whether the catch can still receive this exception',
    'field-initialization-removed': 'check that the constructor still initializes the field on every path',
    'literal-type-changed': 'check this use after a literal binding changed type',
    'local-source-changed': 'check the type and availability of this retained read after its local binding changed',
    'capture-context-changed': 'check that the new closure can still capture this name',
    'borrow-use-changed': 'check whether the earlier move or borrow permits this use',
    'guard-changed': 'check which values can reach this use after the guard changed',
    'returned-callable-changed': 'check the returned function against the declared result type',
    'path-end-changed': 'where a path through its body ends changed (a return, a raise or throw, a break, an assertion, a call that may not return): ' +
        'the code after it, and every path that reaches the end of the body, is held to the types written there',
});

// What moved in a callable's contract, in words.
const CHANGE_TEXT = Object.freeze({
    'header': 'its declaration changed (parameters, return type, modifiers or decorators)',
    'guarded-omission': 'check the effects of omitted arguments',
    'callable-kind': 'its body now makes it a different kind of callable',
    'inferred-return-contract': 'its return contract is taken from its body, and what it returns changed',
    'inferred-member-type': 'it assigns to a member of its receiver, and a member\'s type is what the class assigns to it',
    'contract-unreadable': 'its contract could not be read in one or both revisions',
    'site-not-checked': 'the sites that no longer fit are under a comment that tells the toolchain not to check them: they are listed, and a build will not show them',
});

// Select from the very sites diffImpact attributed to the declaration.
// Prefer unchanged production users. Keep references distinct from calls,
// and never fill the confirmed slot with a guess.
function contractSites(fn, written) {
    let confirmed, candidate;
    const compare = (a, b) => a.rank - b.rank || codeUnitCompare(a.file, b.file) ||
        a.line - b.line || (a.column ?? Infinity) - (b.column ?? Infinity) ||
        codeUnitCompare(a.expression, b.expression);
    function consider(row, kind, tier) {
        const file = kind === 'call' ? row.relativePath : row.file;
        const line = row.line;
        if (!file || path.isAbsolute(file) || !line) return;
        const point = row.provenance?.facts?.site;
        const column = row.column ?? (point?.file === file && point.line === line ? point.column : null);
        const rank = (isTestPath(file) ? 4 : 0) + (written.get(file)?.has(line) ? 2 : 0) +
            (kind === 'reference' ? 1 : 0);
        const site = { rank, kind, tier, file, line, ...(column != null && { column }),
            ...(row.callerName && { callerName: row.callerName }),
            expression: row.expression || row.content || '',
            ...(tier === 'unverified' && row.reason && { reason: row.reason }) };
        if (tier === 'confirmed') {
            if (!confirmed || compare(site, confirmed) < 0) confirmed = site;
        } else if (!candidate || compare(site, candidate) < 0) candidate = site;
    }
    for (const row of fn.callers || []) consider(row, 'call', row.tier === 'unverified' ? 'unverified' : 'confirmed');
    for (const row of fn.unverifiedCallers || []) consider(row, 'call', 'unverified');
    for (const row of fn.callableReferences || []) {
        if (row.tier === 'confirmed' || !fn.unverifiedCallers?.length) {
            consider(row, 'reference', row.tier === 'confirmed' ? 'confirmed' : 'unverified');
        }
    }
    const publicSite = ({ rank, ...site }) => site;
    return { ...(confirmed && { reviewSite: publicSite(confirmed) }),
        ...(candidate && { candidateSite: publicSite(candidate) }) };
}

// What a change did to a module outside its declarations, in words.
const MODULE_TEXT = Object.freeze({
    'no-longer-provided': 'other files import a name from this module that it no longer provides',
    'import-removed-still-used': 'an import was removed and the file still uses the name it bound',
    'imports-removed': 'a module the file imported or included without binding a name is no longer imported',
    'checking-context-changed': 'checker directives changed; previously unchecked source may now be checked',
    'module-level-code': 'code outside any declaration changed; what runs when the module loads is not modeled',
    'name-in-use': 'a new import binds a name the file already used',
    'downstream-exposure': 'a name left the exports of a library: consumers outside the repository may use it',
    'name-still-used': 'a name the module no longer provides is still written in a file that imports the whole module',
    'star-export-removed': 'the module no longer passes on everything another module exports; which names its importers lose is not written in it',
    'import-rebound': 'a name the file imports now comes from somewhere else: every use of it in the file means something new',
    'module-name-in-use': 'the file is new and imports that existed before can resolve to it: what they meant before, they may not mean now',
    'deleted-still-imported': 'the file was deleted and other files still import it',
    'deleted-still-loaded-unchecked': 'the file was deleted and other files still load it where the toolchain does not look (a call, or an import under a check suppression): it fails when that code runs unless the failure is handled',
    'site-not-checked': 'a name this module no longer provides is still imported, under a comment that tells the toolchain not to check that line',
    'deleted-name-still-imported': 'the file was deleted and other files import a module of its name; a module outside the project may answer',
});

function summarizeAccount(account) {
    if (!account) {
        return {
            available: false,
            textComplete: false,
            semanticComplete: false,
            safeToDelete: false,
        };
    }
    const contract = account.contract || {};
    return {
        available: true,
        conserved: account.conserved === true,
        textComplete: contract.textComplete === true,
        observedTextZero: contract.observedTextZero === true,
        semanticComplete: false,
        safeToDelete: false,
        unparsedFiles: account.unparsed ? account.unparsed.fileCount || 0 : 0,
        unreadableFiles: Array.isArray(account.unreadableFiles) ? account.unreadableFiles.length : 0,
        // Lines of this name in source UCN reads but does not analyze, and
        // paths nothing could be read from: why an account is incomplete.
        unanalyzedLines: account.unsupported ? account.unsupported.lines || 0 : 0,
        unsearchablePaths: account.opaque ? account.opaque.count || 0 : 0,
        unaccounted: account.unaccounted || 0,
        filtered: account.filtered ? account.filtered.total || 0 : 0,
        beyondTextCallers: account.beyondText ? account.beyondText.count || 0 : 0,
        requiresUsageReview: contract.requiresUsageReview === true,
    };
}

/** Why an account is not text-complete, in the account's own terms. */
function incompleteReason(account) {
    if (!account || !account.available) {
        return account && account.reason ? ` (${account.reason})` : '';
    }
    const parts = [];
    if (account.unanalyzedLines > 0) parts.push(`${account.unanalyzedLines} line(s) in unanalyzed source`);
    if (account.unparsedFiles > 0) parts.push(`${account.unparsedFiles} unparsed file(s)`);
    if (account.unreadableFiles > 0) parts.push(`${account.unreadableFiles} unreadable file(s)`);
    if (account.unsearchablePaths > 0) parts.push(`${account.unsearchablePaths} unsearchable path(s)`);
    if (account.unaccounted > 0) parts.push(`${account.unaccounted} unaccounted line(s)`);
    return parts.length ? ` (${parts.join(', ')})` : '';
}

/** The indexed definition a diff entry names, or null. */
function definitionOf(index, entry) {
    const file = entry.relativePath || entry.file || '';
    return (index.symbols.get(entry.name) || []).find(definition =>
        (definition.relativePath === file || definition.file === entry.filePath) &&
        (!entry.startLine || definition.startLine === entry.startLine) &&
        (entry.className == null || (definition.className || null) === (entry.className || null))) || null;
}

/** Did the type that owns `definition` exist before the change? */
function ownerExistedBefore(index, definition, addedLinesByFile) {
    if (!definition.className) return false;
    const owners = (index.symbols.get(definition.className) || []).filter(type =>
        type.file === definition.file && !type.className &&
        type.startLine <= definition.startLine && (type.endLine || type.startLine) >= definition.startLine);
    // An owner declared elsewhere (a receiver method, an impl block, an
    // out-of-class definition) is not in the lines this file added.
    if (owners.length === 0) return true;
    const added = addedLinesByFile.get(definition.relativePath);
    return owners.some(owner => !added || !added.has(owner.nameLine || owner.startLine));
}

/** Callers of one declaration, both tiers, with the account over them. */
function callersOf(index, name, definition) {
    const raw = index.findCallers(name, {
        includeMethods: true,
        collectAccount: true,
        targetDefinitions: definition ? [definition] : undefined,
    }) || [];
    const account = composeAccount(index, name, raw);
    return {
        confirmed: raw.filter(caller => caller.tier !== 'unverified'),
        unverified: raw.filter(caller => caller.tier === 'unverified')
            .concat(raw.unverifiedEntries || [])
            .concat(callNotResolvedEntries(index, account)),
        account,
    };
}

/** Lines of read, unanalyzed source that spell `name`, once per check. */
function unanalyzedLinesOf(index, name) {
    const memo = index._opMemo?.('checkUnanalyzedLines', () => new Map());
    if (memo?.has(name)) return memo.get(name);
    let lines;
    // Unreadable is unknown: not shown to be new.
    try { lines = scanTextOnly(index, name).lines || 0; } catch (_) { lines = 1; }
    memo?.set(name, lines);
    return lines;
}

/** Does a reflection site spell exactly `name`, and nothing wider? */
function namesOnly(site, name) {
    if (site.dynamic || site.name !== name) return false;
    if ((site.patterns || []).some(pattern => pattern !== name)) return false;
    const target = site.runtimeTarget;
    return target == null || (!String(target).includes('*') && (target === name || String(target).endsWith(`.${name}`)));
}

/**
 * The reason a deletion assessment of an added declaration withholds, read
 * as the project was before the change wrote its own reflective sites. A
 * site on a line the change added that names exactly the new declaration
 * (a test double that patches it) is new code naming new code: nothing
 * that existed reaches the declaration through it. Any other site, on any
 * line, is asked as it stands.
 */
function shieldBeforeChange(index, definition, addedLinesByFile) {
    const hidden = [];
    for (const entry of index.files.values()) {
        const added = addedLinesByFile.get(entry.relativePath);
        if (!added || !Array.isArray(entry.reflectionSites)) continue;
        const kept = entry.reflectionSites.filter(site => !(added.has(site.line) && namesOnly(site, definition.name)));
        if (kept.length !== entry.reflectionSites.length) {
            hidden.push([entry, entry.reflectionSites]);
            entry.reflectionSites = kept;
        }
    }
    if (hidden.length === 0) return 'reflection';
    // The pattern index is derived from the sites: it is rebuilt for the
    // question and dropped after it, so nothing computed without the
    // change's sites outlives the question.
    const { resetReflectionIndex } = require('./reflection');
    resetReflectionIndex(index);
    try {
        const assessment = assessDeletion(index, definition);
        return assessment.verdict === 'review' ? assessment.reason : null;
    } catch (_) {
        return 'reflection';
    } finally {
        for (const [entry, sites] of hidden) entry.reflectionSites = sites;
        resetReflectionIndex(index);
    }
}

/**
 * Verdict of an ADDED declaration.
 * @returns {{verdict, reasons: string[], hazards?: string[], outside?: object[]}}
 */
function assessAddition(index, entry, definition, addedLinesByFile, account, judge, nonCallable = false) {
    if (!definition) return { verdict: 'review', reasons: ['declaration-not-indexed'] };
    const ownerExisted = ownerExistedBefore(index, definition, addedLinesByFile);
    const unreached = !ownerExisted && newOwnerUnreached(index, definition, addedLinesByFile);
    const occurrences = unreached
        ? { outside: [], total: 0 }
        : occurrencesOutsideChange(index, entry.name, addedLinesByFile, definition);
    const summary = summarizeAccount(account);
    const reasons = [];
    // A member of an owner nothing reaches is reached through its owner
    // only: what source that is read and not analyzed says of the member's
    // spelling is about other things; what it says of the owner's is not.
    const unanalyzedLines = unreached ? unanalyzedLinesOf(index, definition.className) : summary.unanalyzedLines;
    if (occurrences.outside.length > 0) reasons.push('name-in-use');
    else if (entry._reusedLocalName) reasons.push('local-name-reused');
    else if (summary.available && (unanalyzedLines > 0 || summary.unsearchablePaths > 0 ||
        summary.unparsedFiles > 0 || summary.unreadableFiles > 0)) reasons.push('novelty-unknown');
    let shield;
    try {
        const assessment = assessDeletion(index, definition);
        shield = assessment.verdict === 'review' ? assessment.reason : null;
        if (shield === 'reflection') shield = shieldBeforeChange(index, definition, addedLinesByFile);
    } catch (_) { shield = null; }
    let contract;
    try {
        contract = require('./deadcode').contractFactsOf(index, definition, index.files.get(definition.file)?.language);
        // A decorator registers what it decorates only when it can: one
        // resolved to an identity that hands the declaration back is no
        // registration, and no framework rule names this declaration.
        if (contract.registered && (definition.decorators || []).length > 0 &&
            decoratorsRegisterNothing(index, definition) && !isFrameworkEntrypoint(definition, index)) {
            contract = { ...contract, registered: false };
        }
    } catch (_) { contract = null; }
    let shape;
    try { shape = ownerExisted ? shapeChangeOf(index, definition, addedLinesByFile) : null; } catch (_) { shape = 'shape'; }
    const hazards = captureHazards(index, definition, { ownerExisted, contract, shield, nonCallable, shape });
    reasons.push(...hazards);
    // A member every value of the type must now have, and an object
    // literal declared as that type that does not: a break, not a hazard.
    const mustHave = hazards.includes('new-requirement') || shape === 'required';
    const lacking = ownerExisted && mustHave ? literalsLackingMember(index, definition)
        .filter(site => !addedLinesByFile.get(site.file)?.has(site.line) &&
            !judge.suppressed(site, { kind: 'literal' })) : [];
    if (lacking.length > 0) {
        return { verdict: 'blocked', reasons: ['literal-lacks-new-member', ...reasons], outside: lacking };
    }
    return {
        verdict: reasons.length > 0 ? 'review' : 'ready',
        reasons,
        ...(occurrences.outside.length > 0 && { outside: occurrences.outside }),
    };
}

/**
 * What the project's own judge looks at. A break is a claim about what the
 * language's toolchain (or, with no checker, its runtime) will reject, so
 * a site it has been told to skip, or an import written as a call it never
 * resolves, is not what blocks: it is listed as what it is.
 *
 * A reader belongs to ONE check: it reads the files as they are when the
 * check runs, and nothing it reads outlives the check (an index is rebuilt
 * between checks).
 */
function siteReader(index) {
    let absolute = null;
    const at = relativePath => {
        if (!absolute) {
            absolute = new Map();
            for (const [file, entry] of index.files) absolute.set(entry.relativePath, { file, entry, memo: new Map() });
        }
        return absolute.get(relativePath) || null;
    };
    const rootOf = found => {
        if (!found.memo.has('root')) {
            let root;
            try {
                root = require('./change-kinds').parseRevision(index._readFile(found.file), found.entry.language);
            } catch (_) {
                root = null;
            }
            found.memo.set('root', root);
        }
        return found.memo.get('root');
    };
    return {
        /**
         * The checker has been told not to report this break (trait
         * `checkSuppressedAt`).
         * @param {object} site - { file, line }
         * @param {object} diagnostic - { kind, name?, most? }: what kind
         *   of break it is, which decides where and under which rule the
         *   checker reports it
         */
        suppressed(site, diagnostic) {
            const found = site && site.line ? at(site.file) : null;
            const suppressedAt = found && langTraits(found.entry.language)?.checkSuppressedAt;
            if (typeof suppressedAt !== 'function') return false;
            try {
                return !!suppressedAt({
                    ...diagnostic, line: site.line, lines: index._getFileLines(found.file),
                    root: rootOf(found), memo: found.memo,
                });
            } catch (_) {
                return false;
            }
        },
        /** The import on this line is one the judge resolves (trait `checkedImportAt`). */
        resolvesImport(site) {
            const found = site && site.line ? at(site.file) : null;
            const checkedAt = found && langTraits(found.entry.language)?.checkedImportAt;
            if (typeof checkedAt !== 'function') return true;
            const root = rootOf(found);
            try {
                return root ? !!checkedAt(root, site.line, site.module) : false;
            } catch (_) {
                return false;
            }
        },
    };
}

/**
 * Split the sites of a break into the ones the judge sees and the ones it
 * was told to skip. `describe(site)` says what kind of break each is.
 */
function byJudge(judge, sites, describe) {
    const checked = [];
    const unchecked = [];
    for (const site of sites) {
        if (judge.suppressed(site, describe(site))) unchecked.push({ ...site, unchecked: true });
        else checked.push(site);
    }
    return { checked, unchecked };
}

// A site of a name that is gone: an import of it, or a bare call of it.
const goneName = name => site => ({ kind: site.kind === 'call' ? 'undefined-name' : 'import-name', name, module: site.module });

/**
 * Verdict of a DELETED declaration, from the base revision's record.
 * @returns {{verdict, reasons: string[], sites?: object[], basis?: string}}
 */
function assessRemoval(index, deleted, judge) {
    const declaration = deleted.declaration;
    if (!declaration) return { verdict: 'review', reasons: ['base-declaration-unreadable'] };
    let assessment;
    try {
        assessment = assessDeletion(index, declaration, { fileEntry: deleted.baseFileEntry || null });
    } catch (_) {
        return { verdict: 'review', reasons: ['base-declaration-unreadable'] };
    }
    if (assessment.verdict === 'no-static-dependents') return { verdict: 'ready', reasons: [] };
    const sites = definiteDependentsOf(index, declaration, deleted.baseFileEntry);
    const definite = byJudge(judge, sites, goneName(declaration.name));
    if (definite.checked.length > 0) {
        return {
            verdict: 'blocked', reasons: ['still-referenced'],
            sites: [...definite.checked, ...definite.unchecked], basis: assessment.basis,
        };
    }
    if (definite.unchecked.length > 0) {
        return { verdict: 'review', reasons: ['site-not-checked'], sites: definite.unchecked };
    }
    return {
        verdict: 'review',
        reasons: [assessment.verdict === 'has-static-dependents' ? 'name-still-used' : assessment.reason],
        basis: assessment.basis,
        ...(assessment.site && { sites: [assessment.site] }),
    };
}

/**
 * Verdict of what a change did to a module outside its declarations.
 *
 *   blocked  another file imports a name from the module that the module
 *            no longer provides (an export keyword or list entry removed,
 *            an import other modules took through it);
 *   review   an explicit export left a library's surface; an import was
 *            dropped whose name the file still uses, or one that binds no
 *            name here (a side effect, an inclusion); loose module code
 *            changed; a new import binds a name the file already used.
 *
 * @returns {{verdict, reasons: string[], sites: object[]}}
 */
function assessModuleChange(index, moved, judge) {
    const sites = [];
    // Files that hold the whole module under a name (`import * as ns`,
    // `import m`): they reach its names as members, not as imports.
    const holders = new Map(); // relative path -> local names of the module
    const bySite = (a, b) => (a.file === b.file ? a.line - b.line : (a.file < b.file ? -1 : 1));
    // What the module still provides: a binding of one of these names, or
    // of a removed one, takes that name. Any other binding of the module
    // is the module itself (`const m = require('./m')`, `import m`).
    const own = index.files.get(moved.filePath);
    const provides = new Set(own?.exports || []);
    if (langTraits(own?.language)?.moduleNamesImportable) {
        for (const symbol of own?.symbols || []) if (!symbol.className) provides.add(symbol.name);
    }
    const named = binding => moved.removedNames.includes(binding.name) || provides.has(binding.name);
    for (const entry of index.files.values()) {
        const resolved = entry.moduleResolved || {};
        for (const binding of entry.importBindings || []) {
            if (binding.dynamic || resolved[binding.module] !== moved.relativePath) continue;
            if (binding.kind === 'namespace' ||
                ((binding.kind === 'import' || binding.kind === 'require') && !named(binding))) {
                if (!holders.has(entry.relativePath)) holders.set(entry.relativePath, new Set());
                holders.get(entry.relativePath).add(binding.alias || binding.name);
                continue;
            }
            const taken = binding.kind === 'default' ? 'default' : binding.name;
            if (!moved.removedNames.includes(taken)) continue;
            if (taken !== 'default' && submoduleOf(resolved, binding.module, taken)) continue;
            sites.push(Object.defineProperty({ file: entry.relativePath, line: binding.line || 0, kind: `import ${taken}` },
                'module', { value: binding.module, enumerable: false }));
        }
    }
    sites.sort(bySite);
    const importing = byJudge(judge, sites, site =>
        ({ kind: 'import-name', name: site.kind.replace(/^import /, ''), module: site.module }));
    if (importing.checked.length > 0) {
        return { verdict: 'blocked', reasons: ['no-longer-provided'], sites: [...importing.checked, ...importing.unchecked] };
    }
    const reasons = [];
    const stillUsed = [];
    if (importing.unchecked.length > 0) reasons.push('site-not-checked');
    // A removed name still written in a file that holds the module: it may
    // be the member that file reaches through it.
    for (const name of moved.removedNames) {
        if (name === 'default' || holders.size === 0) continue;
        for (const row of index.usages(name, { includeTests: true, codeOnly: true }) || []) {
            const file = row.relativePath || row.file;
            if (!holders.has(file) || row.isDefinition) continue;
            stillUsed.push({ file, line: row.line, kind: `uses ${name}` });
        }
    }
    if (stillUsed.length > 0) reasons.push('name-still-used');
    const held = stillUsed.length;
    for (const name of moved.removedBindings) {
        for (const row of index.usages(name, { includeTests: true, codeOnly: true }) || []) {
            if ((row.relativePath || row.file) !== moved.relativePath) continue;
            if (row.isDefinition || row.usageType === 'import' || row.usageType === 'definition') continue;
            stillUsed.push({ file: moved.relativePath, line: row.line, kind: `uses ${name}` });
        }
    }
    if (stillUsed.length > held) reasons.push('import-removed-still-used');
    // A module that is no longer imported and bound no name was there
    // for what importing it does (a side effect, an inclusion).
    if ((moved.removedBareImports || []).length > 0) reasons.push('imports-removed');
    if (moved.removedExports.length > 0 && projectKind(index) === 'library') reasons.push('downstream-exposure');
    if ((moved.reboundBindings || []).length > 0) reasons.push('import-rebound');
    if (moved.starExportRemoved) reasons.push('star-export-removed');
    // Loose code in a test file is the test: nothing imports it for
    // what it does when it loads.
    if (moved.codeChanged && !isTestPath(moved.relativePath)) reasons.push('module-level-code');
    if (moved.checkingChanged) reasons.push('checking-context-changed');
    if ((moved.shadowed || []).length > 0) reasons.push('name-in-use');
    return {
        verdict: reasons.length > 0 ? 'review' : 'ready', reasons,
        sites: [...importing.unchecked, ...stillUsed].sort(bySite),
    };
}

const SOURCE_EXTENSION = /\.[A-Za-z0-9+]+$/;
// A file that stands for its directory when imported.
const PACKAGE_FILE = /(?:^|\/)(?:__init__|index|mod)$/;

/**
 * Imports that named a file the change deleted, read from how each import
 * is written (nothing resolves to a file that is gone).
 *
 *   definite  a specifier that can only have meant the deleted file: a
 *             relative one that lands exactly on it (`./gone`,
 *             `from .gone import x`), or a name inside a package of the
 *             project that still resolves (`import pkg.gone`,
 *             `from pkg import gone` where the package's own file does not
 *             supply `gone` itself). Never while something else on disk
 *             can answer the same specifier: the name with another
 *             extension (`gone.d.ts`, `gone.pyi`), a directory of that
 *             name, or the directory itself where a package needs no
 *             package file (trait `packageFileOptional`);
 *   possible  an absolute module name whose path form ends at the deleted
 *             file (`import gone`, `#include "gone.h"`): something outside
 *             the project may carry the same name.
 *
 * A definite import the project's judge does not look at (a call it never
 * resolves, a line under a check suppression: traits `checkedImportAt`,
 * `checkSuppressedAt`) is `unchecked`: it fails when that code runs, and
 * no build will say so.
 *
 * @returns {{definite: object[], unchecked: object[], possible: object[]}}
 *   sites (file, line)
 */
function importersOfDeletedFile(index, deleted, judge) {
    const posix = path.posix;
    const stem = deleted.replace(SOURCE_EXTENSION, '');
    // A package's own file stands for its directory.
    const asDirectory = PACKAGE_FILE.test(stem) ? posix.dirname(stem) : null;
    const lands = candidate => candidate === stem || candidate === deleted || (asDirectory !== null && candidate === asDirectory);
    // What is left on disk beside the deleted file: the same name with
    // another extension or as a directory, and the directory it stood for.
    let twin = false;
    let directoryLeft = false;
    try {
        const name = posix.basename(stem);
        const beside = fs.readdirSync(path.join(index.root, posix.dirname(deleted)));
        twin = beside.some(other => other === name || other.startsWith(`${name}.`));
        directoryLeft = asDirectory !== null;
    } catch (_) {
        // The directory went with the file.
    }
    // Is a landing on the deleted file one nothing else can answer?
    const final = (candidate, traits) => !twin &&
        !(directoryLeft && candidate === asDirectory && traits.packageFileOptional);
    // The directory a package's own file stands for, when `file` is one.
    const packageDirectory = file => {
        const own = String(file).replace(SOURCE_EXTENSION, '');
        return PACKAGE_FILE.test(own) ? posix.dirname(own) : null;
    };
    let byRelativePath = null;
    const entryAt = relativePath => {
        if (!byRelativePath) {
            byRelativePath = new Map();
            for (const fileEntry of index.files.values()) byRelativePath.set(fileEntry.relativePath, fileEntry);
        }
        return byRelativePath.get(relativePath) || null;
    };
    // Can the package's own file hand out `name` without a submodule of
    // that name? 'named': it declares or imports it. 'open': it takes
    // everything another module has, computes its names (trait
    // `moduleSupplyHooks`), or cannot be read. 'none': the name was the
    // submodule.
    const supplyOf = (packageFile, name, traits) => {
        const own = packageFile ? entryAt(packageFile) : null;
        if (!own) return packageFile ? 'open' : 'none';
        const provided = providedNames(own, traits);
        if (provided.names.has(name)) return 'named';
        return provided.open ||
            (traits.moduleSupplyHooks || []).some(hook => provided.names.has(hook)) ||
            (own.importDetails || []).some(detail => (detail.names || []).includes('*')) ? 'open' : 'none';
    };
    // A from-import of names that land on the deleted file.
    // What the checker would report each definite site for: a module that
    // cannot be found, or a name its module does not have.
    const missing = new Map();
    const place = (site, named, packageFile, traits) => {
        const supplies = named.map(name => supplyOf(packageFile, name, traits));
        if (supplies.includes('none')) {
            missing.set(site, { kind: 'import-name', name: named[supplies.indexOf('none')], module: site.module });
            (twin ? possible : definite).push(site);
        } else if (supplies.includes('open')) possible.push(site);
    };
    const definite = [];
    const possible = [];
    for (const entry of index.files.values()) {
        const resolved = entry.moduleResolved || {};
        const from = posix.dirname(entry.relativePath);
        const traits = langTraits(entry.language) || {};
        for (const detail of entry.importDetails || []) {
            const spelled = String(detail.module || '');
            if (!spelled) continue;
            const site = Object.defineProperty({ file: entry.relativePath, line: detail.line || 0, kind: 'import' },
                'module', { value: spelled, enumerable: false });
            if (resolved[spelled]) {
                // The module is still there. Where a from-import can bind a
                // submodule file (trait `submoduleImports`), a name the
                // package's own file does not supply was that file.
                const directory = traits.submoduleImports ? packageDirectory(resolved[spelled]) : null;
                if (directory === null) continue;
                const named = (detail.names || []).filter(name => name !== '*' &&
                    !submoduleOf(resolved, spelled, name) && lands(posix.join(directory, name)));
                place(site, named, resolved[spelled], traits);
                continue;
            }
            if (/^\.{1,2}\//.test(spelled)) {
                // A path relative to the importing file.
                const target = posix.normalize(posix.join(from, spelled)).replace(SOURCE_EXTENSION, '');
                if (lands(target)) (final(target, traits) ? definite : possible).push(site);
                continue;
            }
            const dots = /^\.+/.exec(spelled);
            if (dots) {
                // A module relative to the importing package: one dot is
                // the package, each further dot its parent.
                let base = from;
                for (let up = 1; up < dots[0].length; up++) base = posix.dirname(base);
                const rest = spelled.slice(dots[0].length).split('.').filter(Boolean);
                if (rest.length > 0) {
                    const target = posix.normalize(posix.join(base, ...rest));
                    if (lands(target)) (final(target, traits) ? definite : possible).push(site);
                    continue;
                }
                // `from . import name`: the package's own file may be what
                // supplies the name.
                const directory = posix.normalize(base);
                let packageFile = null;
                for (const other of index.files.values()) {
                    if (other.language === entry.language && packageDirectory(other.relativePath) === directory) {
                        packageFile = other.relativePath;
                        break;
                    }
                }
                const named = (detail.names || []).filter(name => lands(posix.normalize(posix.join(base, name))));
                place(site, named, packageFile, traits);
                continue;
            }
            // A dotted name under a package of the project that still
            // resolves: the rest of the path is inside that package.
            const parts = spelled.split('.');
            let inside = false;
            for (let length = parts.length - 1; length > 0 && !inside; length--) {
                const prefix = resolved[parts.slice(0, length).join('.')];
                const directory = prefix ? packageDirectory(prefix) : null;
                if (directory !== null && lands(posix.join(directory, ...parts.slice(length)))) inside = true;
            }
            if (inside) { (twin ? possible : definite).push(site); continue; }
            // An absolute name: its path form, anchored at any directory.
            const forms = [spelled.replace(SOURCE_EXTENSION, ''), spelled.split('.').join('/')];
            for (const name of detail.names || []) forms.push(`${spelled.split('.').join('/')}/${name}`);
            if (forms.some(form => stem === form || stem.endsWith(`/${form}`) ||
                (asDirectory !== null && (asDirectory === form || asDirectory.endsWith(`/${form}`))))) possible.push(site);
        }
    }
    const bySite = (a, b) => (a.file === b.file ? a.line - b.line : (a.file < b.file ? -1 : 1));
    const seen = [];
    const unchecked = [];
    for (const site of definite.sort(bySite)) {
        if (judge.resolvesImport(site) &&
            !judge.suppressed(site, missing.get(site) || { kind: 'import-module', module: site.module })) seen.push(site);
        else unchecked.push({ ...site, unchecked: true });
    }
    return { definite: seen, unchecked, possible: possible.sort(bySite) };
}

/** The path forms an import's specifier can mean, read as it is written. */
function specifierForms(entry, detail) {
    const posix = path.posix;
    const spelled = String(detail.module || '');
    const from = posix.dirname(entry.relativePath);
    // exact: relative to the importing file or its package. loose: a name
    // that is looked up from some root.
    const exact = [];
    const loose = [];
    if (!spelled) return { exact, loose };
    if (/^\.{1,2}\//.test(spelled)) {
        exact.push(posix.normalize(posix.join(from, spelled)).replace(SOURCE_EXTENSION, ''));
        return { exact, loose };
    }
    const names = (detail.names || []).filter(name => name !== '*');
    const dots = /^\.+/.exec(spelled);
    if (dots) {
        let base = from;
        for (let up = 1; up < dots[0].length; up++) base = posix.dirname(base);
        const rest = spelled.slice(dots[0].length).split('.').filter(Boolean);
        const module = posix.normalize(posix.join(base, ...rest));
        if (rest.length > 0) exact.push(module);
        for (const name of names) exact.push(posix.normalize(posix.join(module, name)));
        return { exact, loose };
    }
    const slashed = spelled.split('.').join('/');
    loose.push(spelled.replace(SOURCE_EXTENSION, ''), slashed);
    for (const name of names) loose.push(`${slashed}/${name}`);
    return { exact, loose };
}

/**
 * Imports that existed before the change and that can mean a file the
 * change ADDED: the index now resolves them to it; or their specifier,
 * relative to where it is written, lands on it; or it names a module of
 * the project that the new file now stands beside under the same name
 * (`lib.py` and a new `lib/` package, `lib/index.ts` and a new `lib.ts`).
 * Which of two the language picks is its resolver's order; that the
 * import meant something else before is certain.
 *
 * @returns {object[]} sites (file, line), sorted
 */
function importsThatCanMean(index, added, addedLinesByFile) {
    const posix = path.posix;
    const stem = added.replace(SOURCE_EXTENSION, '');
    const asDirectory = PACKAGE_FILE.test(stem) ? posix.dirname(stem) : null;
    const lands = form => form === stem || form === asDirectory;
    const landsLoosely = form => lands(form) || stem.endsWith(`/${form}`) ||
        (asDirectory !== null && asDirectory.endsWith(`/${form}`));
    const sites = [];
    for (const entry of index.files.values()) {
        if (entry.relativePath === added) continue;
        const resolved = entry.moduleResolved || {};
        const addedLines = addedLinesByFile.get(entry.relativePath);
        for (const detail of entry.importDetails || []) {
            if (!detail.line || (addedLines && addedLines.has(detail.line))) continue;
            const spelled = String(detail.module || '');
            const composed = (detail.names || []).map(name => (spelled.endsWith('.') ? spelled + name : `${spelled}.${name}`));
            const forms = specifierForms(entry, detail);
            const taken = resolved[spelled] === added || composed.some(name => resolved[name] === added);
            let beside = false;
            if (!taken && forms.loose.some(landsLoosely)) {
                const competes = langTraits(entry.language)?.competesForModuleFile;
                // A declaration can have an ambiguous inline scope and no
                // resolved path at all. Give its resolver the match first.
                beside = competes?.(path.join(index.root, entry.relativePath), entry, detail, path.join(index.root, added))
                    ?? !!resolved[spelled];
            }
            if (taken || beside || forms.exact.some(lands)) {
                sites.push({ file: entry.relativePath, line: detail.line, kind: 'import' });
            }
        }
    }
    return sites.sort((a, b) => (a.file === b.file ? a.line - b.line : (a.file < b.file ? -1 : 1)));
}

/**
 * Run the pre-commit check.
 *
 * @param {object} index - ProjectIndex
 * @param {object} options - { base, staged, file, limit, strict }
 *   strict: REVIEW_REQUIRED does not pass either (`trust.passes`).
 * @returns {object}
 */
function check(live, options = {}) {
    // A staged check describes the git index. Everything below reads the
    // tree the diff's new side lives in (core/snapshot.js).
    let target;
    try {
        target = resolveTarget(live, { staged: !!options.staged, force: !!options.forceStagedSnapshot });
    } catch (e) {
        if (e && e.code === 'staged-snapshot-unavailable') {
            // Outside a repository there is no index to describe: the
            // ordinary "not a git repository" report is the truthful one.
            if (e.reason === 'not-a-repository') {
                try { diffImpact(live, { command: 'check', base: options.base || 'HEAD', staged: true, file: options.file }); } catch (inner) {
                    const message = inner && inner.message ? inner.message : 'diff failed';
                    return {
                        base: options.base || 'HEAD', staged: true, ok: false,
                        status: /not a git repositor/i.test(message) ? 'not-a-repo' : 'diff-failed',
                        error: message,
                    };
                }
            }
            return {
                base: options.base || 'HEAD', staged: true, ok: false,
                status: 'staged-snapshot-unavailable',
                error: `the staged tree could not be exported and indexed (${e.message}); nothing was checked`,
            };
        }
        throw e;
    }
    target.index._beginOp();
    try {
        const inventory = {};
        const result = checkTarget(target.index, options, target.repoRoot, inventory);
        const notes = [...target.notes];
        // A worktree check reads the worktree, but which files CHANGED is
        // git's answer, and git does not look at a path it was told to
        // assume unchanged or to skip.
        if (!options.staged && result && result.ok !== false) {
            let flagged;
            try { flagged = inventory.flagged || flaggedPaths(live.root); } catch (_) { flagged = []; }
            if (flagged.length > 0) {
                notes.push(`${flagged.length} tracked path(s) are marked assume-unchanged or skip-worktree ` +
                    `(${flagged[0].path}${flagged.length > 1 ? ', ...' : ''}): git does not report their changes, so they are not checked`);
            }
        }
        if (notes.length > 0 && result && result.ok !== false) result.notes = notes;
        // The staged view can disappear on return. Retain its scope for the
        // public envelope without changing the verdict or its serialized data.
        if (options.staged && result && result.ok !== false) {
            const links = externalSymlinkSummary(target.index);
            if (links) Object.defineProperty(result, 'externalSymlinks', { value: links });
        }
        return result;
    } finally {
        target.index._endOp();
        target.dispose();
    }
}

// A second implementation may be attributed to an existing method, or
// coalesced entirely if both bodies are identical. In the latter case the
// file still needs review even when no ordinary change row remains.
function reviewDuplicateImplementations(index, baseSources, addedFiles, changes, moduleItems) {
    const inspect = (file, before) => {
        const entry = index.files.get(file);
        const detect = entry && langTraits(entry.language)?.duplicateImplementations;
        if (!detect) return;
        const groups = detect({ index, file, before });
        if (!groups.length) return;
        const targets = new Map();
        for (const fn of changes) {
            if (fn.filePath === file && !fn._nonCallable) targets.set(fn.name + '\0' + fn.startLine, fn);
        }
        const unclaimed = [];
        for (const group of groups) {
            const site = group.findLast(row => targets.has(row.name + '\0' + row.startLine));
            if (!site) unclaimed.push(group);
            else {
                const fn = targets.get(site.name + '\0' + site.startLine);
                (fn._implementations ??= []).push(group);
            }
        }
        if (unclaimed.length) {
            moduleItems.push({
                name: '(module)', file: entry.relativePath, line: unclaimed[0][0].line, kind: 'module',
                callerCount: 0, unverifiedCallerCount: 0, signatureMismatches: 0,
                verdict: 'review', reasons: ['duplicate-implementation'], implementations: unclaimed,
            });
        }
    };
    for (const [file, before] of baseSources) inspect(file, before);
    for (const file of addedFiles) inspect(path.join(index.root, file), null);
}

function checkTarget(index, options, repoRoot, inventory) {
    // What this check reads about each site: nothing outlives it.
    const judge = siteReader(index);
    // This map belongs to exactly one diff, including its base and snapshot.
    const baseDeclarations = new Map();
    const baseSources = new Map();
    let dr;
    try {
        dr = diffImpact(index, {
            command: 'check',
            _baseDeclarations: baseDeclarations,
            _baseSources: baseSources,
            _worktreeInventory: inventory,
            base: options.base || 'HEAD',
            staged: !!options.staged,
            file: options.file,
            repoRoot,
        });
    } catch (e) {
        // The gate could not run at all. This must stay distinguishable from a
        // clean tree in every machine-readable field (status, ok), not just the
        // free-text reason — CI gating on exit code or `empty` must never read
        // "could not run" as "passed".
        const message = e && e.message ? e.message : 'diff failed';
        return {
            base: options.base || 'HEAD',
            staged: !!options.staged,
            ok: false,
            status: /not a git repositor/i.test(message) ? 'not-a-repo' : 'diff-failed',
            error: message,
        };
    }

    // diffImpact returns { base, functions, newFunctions, deletedFunctions }
    const modified = (dr && Array.isArray(dr.functions)) ? dr.functions : [];
    const added    = (dr && Array.isArray(dr.newFunctions)) ? dr.newFunctions : [];
    const deleted  = (dr && Array.isArray(dr.deletedFunctions)) ? dr.deletedFunctions : [];
    const declarations = [
        ...(dr?.symbols || []).map(s => ({ ...s, _kind: 'modified', _nonCallable: true })),
        ...(dr?.newSymbols || []).map(s => ({ ...s, _kind: 'added', _nonCallable: true })),
        ...(dr?.deletedSymbols || []).map(s => ({ ...s, _kind: 'deleted', _nonCallable: true, _baseFileEntry: s.baseFileEntry })),
    ];
    const addedLinesByFile = dr?.addedLinesByFile || new Map();
    const pathCounts = {
        changedPaths: dr?.changedPaths || 0,
        nonSourcePaths: dr?.nonSourcePaths || 0,
        untrackedPaths: dr?.untrackedPaths || 0,
    };

    const allChanged = [
        ...modified.map(f => ({ ...f, _kind: 'modified' })),
        ...added.map(f => ({ ...f, _kind: 'added', _pinOwner: f.pinOwner, _reusedLocalName: f.reusedLocalName })),
        ...declarations,
    ];

    // Outside the declarations: what each changed module still provides to
    // its importers, which imports it dropped, what loose code it runs.
    const moduleItems = [];
    reviewDuplicateImplementations(index, baseSources, dr?.addedFiles || [], allChanged, moduleItems);
    for (const moved of dr?.moduleChanges || []) {
        const outcome = assessModuleChange(index, moved, judge);
        if (outcome.verdict === 'ready') continue;
        const codeLine = outcome.reasons[0] === 'module-level-code' && moved.codeLine;
        moduleItems.push({
            name: '(module)',
            file: moved.relativePath,
            line: codeLine || 1,
            ...(codeLine && { codeLine }),
            kind: 'module',
            callerCount: 0,
            unverifiedCallerCount: 0,
            signatureMismatches: 0,
            verdict: outcome.verdict,
            reasons: outcome.reasons,
            ...(outcome.sites.length > 0 && { sites: outcome.sites }),
        });
    }

    // A file that is gone, and the imports that named it.
    for (const relativePath of dr?.deletedFiles || []) {
        const importers = importersOfDeletedFile(index, relativePath, judge);
        if (importers.definite.length + importers.unchecked.length + importers.possible.length === 0) continue;
        const broken = importers.definite.length > 0;
        const reasons = [];
        if (broken) reasons.push('deleted-still-imported');
        else {
            if (importers.unchecked.length > 0) reasons.push('deleted-still-loaded-unchecked');
            if (importers.possible.length > 0) reasons.push('deleted-name-still-imported');
        }
        moduleItems.push({
            name: '(module)',
            file: relativePath,
            line: 1,
            kind: 'module',
            callerCount: 0,
            unverifiedCallerCount: 0,
            signatureMismatches: 0,
            verdict: broken ? 'blocked' : 'review',
            reasons,
            sites: broken ? [...importers.definite, ...importers.unchecked]
                : [...importers.unchecked, ...importers.possible].sort((a, b) =>
                    (a.file === b.file ? a.line - b.line : (a.file < b.file ? -1 : 1))),
        });
    }

    // A file that is new, and the imports that could already mean it.
    for (const relativePath of dr?.addedFiles || []) {
        const sites = importsThatCanMean(index, relativePath, addedLinesByFile);
        if (sites.length === 0) continue;
        moduleItems.push({
            name: '(module)',
            file: relativePath,
            line: 1,
            kind: 'module',
            callerCount: 0,
            unverifiedCallerCount: 0,
            signatureMismatches: 0,
            verdict: 'review',
            reasons: ['module-name-in-use'],
            sites,
        });
    }

    if (!dr || (allChanged.length === 0 && deleted.length === 0 && moduleItems.length === 0)) {
        // fix #283: say what the diff actually contained. "no changes
        // detected" with three changed files reads as a false negative in a
        // pre-commit hook — the truth is the changes are outside what the
        // symbol analysis can see.
        const changedPaths = dr?.changedPaths || 0;
        const nonSourcePaths = dr?.nonSourcePaths || 0;
        let reason = 'no changes detected';
        if (changedPaths > 0 && nonSourcePaths === changedPaths) {
            reason = `${changedPaths} changed path(s), all outside supported source files; untracked source files are included`;
        } else if (changedPaths > 0) {
            reason = 'no indexed-symbol changes in the diff or untracked source files';
        }
        return {
            base: options.base || 'HEAD',
            staged: !!options.staged,
            ok: true,
            status: 'clean',
            empty: true,
            reason,
            ...pathCounts,
        };
    }

    const limit = options.limit && options.limit > 0 ? options.limit : null;
    const changed = limit ? allChanged.slice(0, limit) : allChanged;

    const items = [];
    // Keep the declaration identity through the test pass. Two methods
    // with the same name can have entirely different test sites.
    const modifiedItems = new Map();
    const outgoing = outgoingChecker(index, judge, addedLinesByFile, options.file ? null : {
        base: baseSources, added: new Set(dr?.addedFiles), deleted: new Set(dr?.deletedFiles),
    });
    const newMembers = new Set(allChanged.filter(fn => fn._kind === 'added' && fn.className).map(fn => fn.filePath));
    const changedShapes = new Set(allChanged.filter(fn => fn._nonCallable && fn._kind === 'modified').map(fn => fn.filePath));
    const memberProofs = new Map();
    const valueProofs = new Map();
    // A NUL can truncate the parser's view of a modified source file.
    // A missing declaration then cannot establish that its imports broke.
    const incomplete = new Map();
    const unreadableEdit = file => {
        if (!baseSources.has(file) || !index.files.has(file)) return false;
        if (!incomplete.has(file)) {
            let text;
            try { text = index._readFile(file); } catch { /* unreadable */ }
            incomplete.set(file, text == null || text.includes('\0'));
        }
        return incomplete.get(file);
    };
    const withOutgoing = (item, fn) => {
        const result = settleCalls(item, fn);
        if (result.verdict === 'ready' && fn._kind === 'modified' && fn.change?.retainedUses) {
            const sites = fn.change.retainedUses(addedLinesByFile.get(item.file), index, fn.filePath);
            if (sites.length) {
                result.verdict = 'review';
                delete result.noDependents;
                result.bodyReview = sites;
                result.reasons.push(...new Set(sites.map(s => s.reason)));
            }
        }
        return result;
    };
    const settleCalls = (item, fn) => {
        if (fn._kind === 'deleted') return item;
        // A structural edit may also change the declaration of the
        // owner and its constructed values. Settle only the specific rows
        // and reasons covered by the same before/after proof.
        const memberEdit = fn._kind === 'modified' && changedShapes.has(fn.filePath);
        if (item.verdict === 'review' && (memberEdit || (newMembers.has(fn.filePath) && (fn._nonCallable || fn._kind === 'added'))) &&
            item.reasons?.length && baseSources.has(fn.filePath)) {
            const file = fn.filePath;
            const prove = langTraits(index.files.get(file)?.language)?.provedMemberAddition;
            if (prove) {
                if (!memberProofs.has(file)) {
                    memberProofs.set(file, prove({ index, file, before: baseSources.get(file), addition: newMembers.has(file) }));
                }
                const proof = memberProofs.get(file)?.get(item.name + '\0' + item.line);
                if (proof && item.reasons.every(reason => proof.has(reason))) {
                    item.verdict = 'ready';
                    item.reasons = [];
                    delete item.sites;
                }
            }
        }
        if (fn._implementations) {
            item.implementations = fn._implementations;
            if (item.verdict === 'ready') item.verdict = 'review';
            item.reasons.push('duplicate-implementation');
        }
        // A declaration the diff removed lines from (a line replaced or
        // deleted) holds every call it makes: what the removed text supplied
        // to the lines the change did not write is not read. So does one the
        // diff calls new that keeps unwritten lines naming something (a
        // renamed callable: the text it replaced is not read either).
        const definition = definitionOf(index, fn);
        const replaced = fn._kind === 'added'
            ? !!definition && carriesUnwrittenNames(index, definition, addedLinesByFile.get(definition.relativePath) || new Set())
            : (fn.deletedLines || []).length > 0;
        const result = outgoing(definition, fn.change, fn._kind === 'added', { replaced });
        // Line-based additions can be old declarations in their entirety.
        // Keep any independent call mismatch or registration in review.
        if (fn._kind === 'added' && ['module', 'macro'].includes(definition?.type) &&
            item.reasons?.length === 1 && item.reasons[0] === 'name-in-use' &&
            !result.mismatches.length && langTraits(index.files.get(fn.filePath)?.language)?.callExpressionSyntax === 'rust' &&
            require('./rust-declaration-edit').preservedDeclaration(index, fn.filePath, baseSources.get(fn.filePath), item, definition.type)) {
            item.reasons = [];
            item.verdict = 'ready';
            delete item.sites;
            delete item.orphan;
            return item;
        }
        // A guarded match can keep both its calls and its exit while
        // changing their syntactic holders. Settle the two together only
        // after checking the whole rewrite and every independent mismatch.
        if (item.reasons?.length === 1 && item.reasons[0] === 'path-end-changed' &&
            fn.change?.callExpressionNodes && !result.mismatches.length &&
            langTraits(index.files.get(fn.filePath)?.language)?.callExpressionSyntax === 'rust' &&
            require('./rust-retained-calls').preservedGuard(index, fn.change.callExpressionNodes, result.unsettled)) {
            item.reasons = [];
            item.verdict = 'ready';
            delete item.pathEnds;
            return item;
        }
        if (!result.mismatches.length && !result.unsettled.length) return item;
        const blocking = result.mismatches.filter(row => !row.unchecked).length;
        item.signatureMismatches += blocking;
        if (result.mismatches.length) item.mismatches = [...(item.mismatches || []), ...result.mismatches];
        if (result.unsettled.length) {
            item.outgoingReview = result.unsettled;
            item.outgoingCalls = outgoingSummary(result.unsettled);
        }
        // A note (a call whose value stays on lines the change wrote) is
        // disclosed and decided by the toolchain; it is not a reason.
        const holding = result.unsettled.filter(row => row.role !== 'note').length;
        if (blocking) {
            item.verdict = 'blocked';
            item.reasons = [...new Set(['outgoing-signature-mismatch', ...item.reasons])];
        } else if (result.mismatches.length || holding) {
            if (item.verdict === 'ready') item.verdict = 'review';
            item.reasons = [...new Set([...item.reasons,
                ...(result.mismatches.length ? ['site-not-checked'] : []),
                ...(holding ? ['outgoing-call-unverified'] : [])])];
        }
        return item;
    };

    for (const fn of changed) {
        const filePath = fn.relativePath || fn.file || '';
        if (fn._nonCallable) {
            const dependency = fn.impact?.typeReferences || fn.impact?.propertyAccesses || fn.impact?.valueAccesses;
            // A value declaration (field, constant, module variable) is read
            // and written through its value-access sites (fix #420): its
            // change is reviewed there, as a function body change is through
            // its callers. A type's shape and inheritance are not checked.
            const valueDeclaration = isValueDefinition(fn);
            const item = {
                name: fn.name, file: filePath, line: fn.startLine, kind: fn._kind,
                symbolType: fn.type, requiresToolchainValidation: true,
                ...(valueDeclaration && { valueDeclaration: true }),
                callerCount: fn.impact?.totalCallSites || 0,
                unverifiedCallerCount: fn.impact?.unverifiedSites?.length || 0,
                // Non-call sites: a value band also lists its call tokens.
                dependencyCount: valueDeclaration && Number.isInteger(fn.impact?.totalDependencySites)
                    ? Math.max(0, fn.impact.totalDependencySites - (fn.impact.totalCallSites || 0))
                    : dependency?.confirmedCount || 0,
                unverifiedDependencyCount: (dependency?.unverifiedCount || 0) + (fn.remainingReferences?.length || 0),
                signatureMismatches: 0,
                account: summarizeAccount(fn.impact?.account),
            };
            if (fn._kind === 'added') {
                // A new declaration under a new name, in a type that is new
                // too, cannot be reached by anything that existed.
                const outcome = assessAddition(index, fn, definitionOf(index, fn), addedLinesByFile, fn.impact?.account, judge, true);
                item.verdict = outcome.verdict;
                item.reasons = outcome.reasons;
                if (outcome.outside) item.sites = outcome.outside;
            } else if (fn._kind === 'deleted' && unreadableEdit(fn.filePath)) {
                item.verdict = 'review';
                item.reasons = ['contract-unreadable'];
            } else if (fn._kind === 'deleted') {
                // Kinds the dead-code rule does not audit (fields, constants,
                // aliases) need independent proof even without a remaining use.
                const definite = byJudge(judge, definiteDependentsOf(index, {
                    name: fn.name, file: fn.filePath, relativePath: filePath, className: fn.className,
                }, fn._baseFileEntry), goneName(fn.name));
                item.verdict = definite.checked.length > 0 ? 'blocked' : 'review';
                item.reasons = definite.checked.length > 0 ? ['still-referenced']
                    : definite.unchecked.length > 0 ? ['site-not-checked']
                        : [(fn.remainingReferences || []).length > 0 ? 'name-still-used' : 'declaration-removed'];
                if (valueDeclaration && item.reasons[0] === 'declaration-removed' &&
                    langTraits(index.files.get(fn.filePath)?.language)?.callExpressionSyntax === 'go' &&
                    require('./go-local-edit').privateConstants(index, fn.filePath, baseSources.get(fn.filePath))
                        .has(fn.name + '\0' + item.line)) {
                    item.verdict = 'ready';
                    item.reasons = [];
                }
                if (definite.checked.length + definite.unchecked.length > 0) {
                    item.sites = [...definite.checked, ...definite.unchecked];
                }
            } else {
                const sourceFile = fn.filePath;
                if (!valueProofs.has(sourceFile)) valueProofs.set(sourceFile,
                    require('./stable-value').stableValues(index, sourceFile, baseSources.get(sourceFile), baseSources));
                const stable = valueProofs.get(sourceFile)?.has(item.name + '\0' + item.line);
                item.verdict = stable ? 'ready' : 'review';
                item.reasons = stable ? [] : [valueDeclaration ? 'value-change' : 'declaration-change'];
            }
            items.push(withOutgoing(item, fn));
            continue;
        }

        // A package declaration can shadow a predeclared type in
        // a sibling file. A declaration local to another function cannot.
        const packageBinding = name => (index.symbols.get(name) || []).some(symbol =>
            !symbol.lexicalScopeStartLine && path.dirname(symbol.relativePath) === path.dirname(filePath));
        if (fn._kind === 'modified') {
            const change = fn.change || { kind: 'unknown', reasons: ['contract-unreadable'] };
            const callers = Array.isArray(fn.callers) ? fn.callers : [];
            const unverifiedCallers = Array.isArray(fn.unverifiedCallers) ? fn.unverifiedCallers : [];
            const item = {
                name: fn.name,
                ...(fn.className != null && { className: fn.className }),
                file: filePath,
                line: fn.startLine || fn.line,
                kind: 'modified',
                change: change.kind,
                ...(change.signatureChange && { signatureChange: change.signatureChange }),
                ...(change.metadataSite && { metadataSite: change.metadataSite }),
                callerCount: callers.length,
                ...(fn.callableReferences?.length && { callableReferenceCount: fn.callableReferences.length }),
                unverifiedCallerCount: unverifiedCallers.length,
                signatureMismatches: 0,
                account: summarizeAccount(fn.account || null),
            };
            modifiedItems.set(fn, item);
            // These checks hold inside the body, even with no callers.
            const withBodyChecks = settled => {
                const written = addedLinesByFile.get(filePath);
                const effects = [
                    ...(change.bodyEffects || []),
                    ...(change.shadowedCalls || []).map(site => ({ ...site, reason: 'local-callee-rebound' })),
                ].filter(site => !written?.has(site.line))
                    // These hazards can occur on the inserted line itself.
                    .concat(change.lineBreaks || [])
                    .concat(change.guardChanges || [])
                    .concat((change.localCallRisks || []).filter(risk => !risk.typeNames.some(packageBinding)))
                    .sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
                if (!change.pathEndsMoved && !change.returnedCallableChanged && !effects.length) return settled;
                if (settled.verdict === 'ready') {
                    settled.verdict = 'review';
                    delete settled.noDependents;
                }
                if (change.pathEndsMoved) {
                    settled.reasons.push('path-end-changed');
                    settled.pathEnds = change.pathEndsMoved;
                }
                if (change.returnedCallableChanged) settled.reasons.push('returned-callable-changed');
                if (effects.length) {
                    settled.reasons.push(...new Set(effects.map(site => site.reason)));
                    settled.bodyReview = effects;
                }
                return settled;
            };
            if (change.kind === 'inert') {
                // The contract every caller relies on is untouched.
                item.verdict = 'ready';
                item.reasons = [];
                items.push(withOutgoing(withBodyChecks(item), fn));
                continue;
            }
            // The base revision decides which call sites the changed
            // declaration bound before (fix #394). An exception inside verify
            // is an internal error, never a silently skipped check.
            const verifyResult = index.verify(fn.name, {
                _baseDeclarations: baseDeclarations,
                file: filePath, line: fn.startLine, className: fn.className, _ownerless: fn.className === '',
                base: options.staged ? 'HEAD' : (options.base || 'HEAD'),
            });
            // Note: verify() returns `mismatches` as a COUNT and `mismatchDetails` as the array.
            const mismatches = verifyResult && Array.isArray(verifyResult.mismatchDetails)
                ? verifyResult.mismatchDetails
                : [];
            const guarded = verifyResult?.uncertainDetails?.filter(site => site.omittedParameters) || [];
            if (guarded.length) item.guardedOmissions = guarded;
            // A call site the checker was told to skip is listed and does
            // not block (a deliberately wrong call under `@ts-expect-error`
            // is still one after the signature moves).
            // The checker reports too few arguments at the call and one
            // too many at that argument.
            const most = mismatch => {
                const counts = String(mismatch.expected === undefined ? '' : mismatch.expected).match(/\d+/g);
                return counts ? Number(counts[counts.length - 1]) : undefined;
            };
            const marked = mismatches.map(mismatch =>
                (judge.suppressed(mismatch, {
                    kind: 'arity', name: fn.name, most: most(mismatch), span: mismatch.span,
                    problem: mismatch.problem, indirect: mismatch.indirect,
                }) ? { ...mismatch, unchecked: true } : mismatch));
            item.signatureMismatches = marked.filter(mismatch => !mismatch.unchecked).length;
            if (marked.length > 0) item.mismatches = marked;
            if (item.signatureMismatches > 0) {
                item.verdict = 'blocked';
                item.reasons = ['signature-mismatch', ...change.reasons];
            } else if (marked.length > 0 || guarded.length > 0) {
                item.verdict = 'review';
                item.reasons = [...(marked.length ? ['site-not-checked'] : []), ...change.reasons];
            } else {
                // A changed contract matters only to what depends on it.
                // What a method assigns to a member is the CLASS's
                // contract: its dependents are the member's users, whoever
                // calls the method. A callable held by a typed binding (or
                // an object, or an argument) answers to its holder's type,
                // whoever calls it.
                const definition = definitionOf(index, fn);
                let dependents;
                try { dependents = definition ? assessDeletion(index, definition) : null; } catch (_) { dependents = null; }
                // Even an uncalled function must have a readable body.
                const independent = change.kind !== 'unknown' && dependents?.verdict === 'no-static-dependents' &&
                    !change.reasons.includes('inferred-member-type');
                const typeSite = independent && holderTypeSite(index, definition);
                if (independent && !typeSite) {
                    item.verdict = 'ready';
                    item.reasons = [];
                    item.noDependents = true;
                } else if (change.compatibleHeader?.(index, fn.filePath)) {
                    item.verdict = 'ready';
                    item.reasons = [];
                } else {
                    item.verdict = 'review';
                    item.reasons = [...change.reasons];
                    if (typeSite) item.typeSite = typeSite;
                    if (dependents && dependents.verdict === 'review') item.shield = dependents.reason;
                }
            }
            if (guarded.length) item.reasons.splice(item.signatureMismatches > 0 ? 1 : 0, 0, 'guarded-omission');
            item.reviewItems = reviewItemsOf(unverifiedCallers);
            if (item.verdict !== 'ready') {
                const { reviewSite, candidateSite } = contractSites(fn, addedLinesByFile);
                if (reviewSite && !marked.length) item.reviewSite = reviewSite;
                if (candidateSite) item.candidateSite = candidateSite;
            }
            items.push(withOutgoing(withBodyChecks(item), fn));
            continue;
        }

        // Added callable.
        const definition = definitionOf(index, fn);
        const found = callersOf(index, fn.name, definition);
        const outcome = assessAddition(index, fn, definition, addedLinesByFile, found.account, judge);
        const item = {
            name: fn.name,
            ...(fn._pinOwner && { className: fn.className }),
            file: filePath,
            line: fn.startLine || fn.line,
            kind: 'added',
            callerCount: found.confirmed.length,
            unverifiedCallerCount: found.unverified.length,
            signatureMismatches: 0,
            account: summarizeAccount(found.account),
            verdict: outcome.verdict,
            reasons: outcome.reasons,
            ...(outcome.outside && { sites: outcome.outside }),
        };
        const localCalls = addedLocalCallRisks(index, definition).filter(site => !site.typeNames.some(packageBinding));
        if (localCalls.length) {
            if (item.verdict === 'ready') item.verdict = 'review';
            item.reasons = [...new Set([...item.reasons, ...localCalls.map(site => site.reason)])];
            item.bodyReview = localCalls;
        }
        // Orphan = newly added with zero caller CANDIDATES IN EITHER TIER and
        // not an entry point. Zero confirmed + N unverified is NOT orphan
        // (the #223 reverseTrace entry-point soundness rule). Information
        // about the addition, never a reason to hold the change.
        if (found.confirmed.length === 0 && found.unverified.length === 0 && definition) {
            const language = index.files.get(definition.file)?.language;
            let adapter;
            try { adapter = language ? require('../languages').getLanguageAdapter(language) : null; } catch (_) { adapter = null; }
            let entryKind;
            try { entryKind = adapter?.getEntryPointKind ? adapter.getEntryPointKind(definition) : null; } catch (_) { entryKind = null; }
            let isEntry = !!entryKind;
            try { isEntry = isEntry || !!adapter?.isEntryPoint?.(definition); } catch (_) { /* keep */ }
            item.orphan = !isEntry;
        }
        items.push(withOutgoing(item, fn));
    }

    // Deleted callables: the base revision's declaration, assessed against
    // what the snapshot still holds.
    for (const d of deleted) {
        const outcome = unreadableEdit(d.filePath || d.declaration?.file)
            ? { verdict: 'review', reasons: ['contract-unreadable'] }
            : assessRemoval(index, d, judge);
        items.push({
            name: d.name || '(unnamed)',
            ...(d.className != null && { className: d.className }),
            file: d.relativePath || d.file || '',
            line: d.startLine || 0,
            kind: 'deleted',
            callerCount: 0,
            unverifiedCallerCount: (d.remainingCallSites || []).length,
            signatureMismatches: 0,
            account: {
                available: false,
                reason: 'deleted-target-cannot-be-reconciled-against-the-current-index',
                textComplete: false,
                semanticComplete: false,
                safeToDelete: false,
            },
            verdict: outcome.verdict,
            reasons: outcome.reasons,
            ...(outcome.basis && { basis: outcome.basis }),
            ...(outcome.sites && { sites: outcome.sites }),
        });
    }

    items.push(...moduleItems);

    // Affected tests: every changed symbol, by its own declaration (a name
    // alone would pick the tests of every namesake). One row per file; the
    // tests are counted once however many symbols reach them.
    // One operation for the whole selection: every symbol's question reads
    // the same test files, and what one read parsed the next reuses.
    index._beginOp();
    let testFiles;
    let supportFiles;
    let testCount;
    let testsOpen = false;
    let testsConditional;
    let testCommands;
    try {
    const model = createTestModel(index);
    const linesByFile = new Map(); // relative test path -> { row, lines }
    const callerCache = new Map();
    for (const fn of changed) {
        let t = null;
        try {
            t = index.affectedTests(fn.name, {
                depth: 2,
                file: fn.relativePath || fn.file || undefined,
                line: fn.startLine || undefined,
                className: fn.className || undefined,
                _ownerless: fn.className === '',
                _callerCache: callerCache,
                _testModel: model,
                _testSitesOnly: true,
            });
        } catch (e) {
            t = null;
        }
        const item = modifiedItems.get(fn);
        if (item && item.verdict !== 'ready') {
            const site = reviewTestSite(index, model, fn, t);
            if (site) item.testSite = site;
        }
        for (const tf of (t && t.testFiles) || []) {
            let held = linesByFile.get(tf.file);
            if (!held) {
                held = { row: tf, lines: new Map(), linked: new Set() };
                linesByFile.set(tf.file, held);
            }
            for (const name of tf.linkedFunctions || []) held.linked.add(name);
            for (const match of tf.matches || []) {
                if (['call', 'reference', 'test-case'].includes(match.matchType)) {
                    held.lines.set(testSiteKey(match), match);
                }
            }
        }
    }
    const absoluteTest = new Map();
    for (const [file, entry] of index.files) {
        if (linesByFile.has(entry.relativePath)) absoluteTest.set(entry.relativePath, file);
    }
    // The lines each file's links stand on; a test a class inherits is
    // carried to the file of the class that runs it, which may be a file
    // no link stands in.
    const linesOf = new Map();
    for (const [rel, held] of linesByFile) {
        if (absoluteTest.has(rel)) linesOf.set(absoluteTest.get(rel), [...held.lines.values()]);
    }
    testFiles = [];
    supportFiles = [];
    const countedTests = new Set();
    const conditionalTests = new Set();
    const runnable = [];
    for (const [absFile, linked] of linkFiles(model, index, linesOf)) {
        const rel = index.files.get(absFile).relativePath;
        const held = linesByFile.get(rel);
        const names = new Set(held ? held.linked : []);
        for (const from of linked.from || []) {
            for (const name of (linesByFile.get(from) || { linked: [] }).linked) names.add(name);
        }
        const row = {
            file: rel,
            role: linked.role,
            ...(linked.runner && { runner: linked.runner }),
            linkedFunctions: [...names].sort(),
            testCount: linked.tests,
            ...(linked.moreTests && { moreTests: true }),
            ...(linked.conditionalTests && { conditionalTests: linked.conditionalTests }),
            ...(linked.run && { run: linked.run }),
            ...(linked.runWithheld && { runWithheld: linked.runWithheld }),
        };
        if (linked.role === 'support') {
            supportFiles.push(row);
            continue;
        }
        testFiles.push(row);
        runnable.push(absFile);
        for (const key of linked.testKeys) countedTests.add(key);
        for (const key of linked.conditionalKeys) conditionalTests.add(key);
        if (linked.moreTests) testsOpen = true;
    }
    testFiles.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    supportFiles.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    testCount = countedTests.size;
    testsConditional = conditionalTests.size;
    testCommands = commandsFor(model, runnable.sort());
    } finally { index._endOp(); }

    // Action items: one per reason an item is not ready, then what else the
    // evidence about a non-ready item says.
    const actions = [];
    const reasonText = code => CHANGE_TEXT[code] || BODY_TEXT[code] || HAZARD_TEXT[code] || REASON_TEXT[code] || null;
    for (const it of items) {
        for (const group of it.implementations || []) {
            const sites = group.map(row => siteLocation(row, it.file));
            actions.push({
                severity: 'warn', kind: 'duplicate_implementation',
                message: `Compare the implementations of ${group[0].name} at ${sites.join(', ')} and keep one body per member`,
            });
        }
        if (it.kind !== 'module' || it.implementations) continue;
        for (const code of it.reasons) {
            actions.push({
                severity: it.verdict === 'blocked' ? 'error' : 'warn',
                kind: 'module_change',
                message: `${it.file}: ${MODULE_TEXT[code] || code}` +
                    (it.verdict === 'blocked' ? ` (${it.sites.length} site(s))` : ''),
            });
        }
    }
    for (const it of items) {
        if (it.kind === 'module') continue;
        const name = checkItemName(it);
        if (it.verdict === 'ready') {
            if (it.orphan) {
                actions.push({
                    severity: 'info',
                    kind: 'orphan_new',
                    message: `${name} is new and nothing calls it yet; it is not a detected entry point`,
                });
            }
            continue;
        }
        // A break the toolchain reports, on either side of the declaration:
        // call sites that do not fit it, and calls it makes that do not fit
        // their callee (those rows name the callee as `target`).
        const blocking = (it.mismatches || []).filter(row => !row.unchecked);
        const made = blocking.filter(row => row.target);
        const received = it.signatureMismatches - made.length;
        if (received > 0) {
            actions.push({
                severity: 'error',
                kind: 'signature_drift',
                message: `${name}: ${received} call site(s) do not fit its signature`,
            });
        }
        if (made.length > 0) {
            const shown = made.slice(0, 3).map(row =>
                `${row.target} at ${siteLocation(row)} (${row.problem || `expected ${row.expected}, got ${row.actual}`})`);
            actions.push({
                severity: 'error',
                kind: 'outgoing_call_mismatch',
                message: `${name}: ${made.length} call(s) it makes do not fit the callee: ${shown.join('; ')}` +
                    (made.length > shown.length ? ` (+${made.length - shown.length} more)` : ''),
            });
        }
        let firstWarning = actions.length;
        if (it.outgoingCalls && it.outgoingCalls.notes < it.outgoingCalls.unverified) {
            actions.push({
                severity: 'warn',
                kind: 'outgoing_calls_unverified',
                message: outgoingAction(it),
            });
        }
        if (it.kind === 'deleted' && it.verdict === 'blocked') {
            actions.push({
                severity: 'error',
                kind: 'deleted_still_referenced',
                message: `${name}: deleted, and ${it.sites.length} site(s) still import or call it`,
            });
        } else if (it.kind === 'deleted') {
            const why = it.reasons[0] === 'name-still-used'
                ? 'the name is still used; check whether those uses meant this declaration'
                : it.reasons[0] === 'declaration-removed'
                    ? 'a declaration of this kind is not cleared by the engine; run the compiler/type checker and tests'
                    : (it.basis || reasonText(it.reasons[0]) || it.reasons[0]);
            actions.push({ severity: 'warn', kind: 'deleted_review', message: `${name}: deleted; ${why}` });
        }
        if (it.requiresToolchainValidation && it.kind === 'modified') {
            actions.push(it.valueDeclaration ? {
                severity: 'warn',
                kind: 'value_change',
                message: `${name}: modified ${it.symbolType}; review its ${it.dependencyCount + it.callerCount} value access site(s) and run the compiler/type checker and tests`,
            } : {
                severity: 'warn',
                kind: 'declaration_change',
                message: `${name}: modified ${it.symbolType}; shape/inheritance compatibility is not checked by arity analysis — review dependency sites and run the compiler/type checker and tests`,
            });
        }
        if (it.kind === 'modified' && !it.requiresToolchainValidation) {
            for (const code of it.reasons.filter(reason => BODY_TEXT[reason])) {
                // What moved, counted: `removed return or throw, call of fail (2)`.
                const listed = words => [...new Set(words)].map(word => {
                    const count = words.filter(other => other === word).length;
                    return count > 1 ? `${word} (${count})` : word;
                }).join(', ');
                const moved = code === 'path-end-changed' && it.pathEnds ? [
                    it.pathEnds.removed.length ? `removed or replaced: ${listed(it.pathEnds.removed)}` : null,
                    it.pathEnds.added.length ? `added: ${listed(it.pathEnds.added)}` : null,
                ].filter(Boolean).join('; ') : '';
                const sites = (it.bodyReview || []).filter(site => site.reason === code);
                const first = sites[0];
                const detail = first ? `${first.name} at ${siteLocation(first, it.file)}` +
                    (first.revision === 'base' ? ' (base)' : '') +
                    (sites.length > 1 ? ` +${sites.length - 1} more` : '') : moved;
                const action = {
                    severity: 'warn', kind: 'body_change',
                    message: `${name}: ${BODY_TEXT[code]}${detail ? ` (${detail})` : ''}`,
                };
                // A local call can also pull unchanged calls into review.
                // Lead with the conflicting site after any observed breaks.
                if (['local-call-type-conflict', 'local-call-arity-conflict', 'non-callable-parameter'].includes(code)) {
                    actions.splice(firstWarning++, 0, action);
                } else actions.push(action);
            }
            const moved = it.reasons.filter(code => CHANGE_TEXT[code]).map(code =>
                code === 'header' && it.signatureChange ? 'signature changed' : CHANGE_TEXT[code]);
            if (moved.length > 0) {
                const mismatch = blocking.find(row => !row.target) || it.mismatches?.find(row => !row.target);
                const site = it.guardedOmissions?.[0] || it.reviewSite || it.candidateSite;
                let next;
                if (mismatch?.file) next = `inspect the mismatched call at ${siteLocation(mismatch)}`;
                else if (it.typeSite) next = `check against the enclosing type at ${siteLocation(it.typeSite)}`;
                else if (site) {
                    const kind = site.kind === 'reference' ? 'reference' : 'caller';
                    next = `inspect the ${site.tier === 'unverified' ? 'unverified ' : ''}${kind} at ${siteLocation(site)}`;
                } else next = `review the declaration at ${siteLocation(it)}`;
                actions.push({
                    severity: 'warn',
                    kind: 'contract_change',
                    message: `${name}: ${moved.join('; ')}; ${next}` +
                        (it.shield ? ` (${reasonText(it.shield) || it.shield})` : ''),
                });
            }
        }
        if (it.kind === 'added' && it.reasons.includes('literal-lacks-new-member')) {
            actions.push({
                severity: 'error',
                kind: 'addition_breaks',
                message: `${name}: ${(it.sites || []).length} object literal(s) declared as its type do not have it`,
            });
        }
        if (it.kind === 'added') {
            for (const code of it.reasons) {
                if (code === 'literal-lacks-new-member' || code === 'duplicate-implementation' || OUTGOING_REASONS.has(code)) continue;
                actions.push({
                    severity: 'warn',
                    kind: 'addition_hazard',
                    message: `${name}: ${reasonText(code) || code}`,
                });
            }
        }
        // Evidence about callers matters where the callers do.
        if (it.kind !== 'deleted') {
            if (!it.account || !it.account.textComplete) {
                actions.push({
                    severity: 'warn',
                    kind: 'incomplete_account',
                    message: `${name}: caller evidence is not text-complete` +
                        `${incompleteReason(it.account)}; inspect warnings and usages manually`,
                });
            }
            if (it.unverifiedCallerCount > 0) {
                actions.push({
                    severity: 'warn',
                    kind: 'unverified_callers',
                    message: `${name}: review ${it.unverifiedCallerCount} unverified caller candidate(s)` +
                        (it.candidateSite?.kind === 'call' ? `, starting at ${siteLocation(it.candidateSite)}` : ''),
                });
            }
            if (it.account && it.account.filtered > 0) {
                actions.push({
                    severity: 'warn',
                    kind: 'filtered_evidence',
                    message: `${name}: ${it.account.filtered} caller edge(s) were hidden by filters`,
                });
            }
            if (it.account && it.account.requiresUsageReview) {
                actions.push({
                    severity: 'warn',
                    kind: 'non_call_usages',
                    message: `${name}: non-call references require a usages review`,
                });
            }
        }
    }
    if (limit && allChanged.length > limit) {
        const first = allChanged[limit];
        const file = first.relativePath || (first.filePath && path.relative(index.root, first.filePath));
        const start = file ? ` starting at ${file}:${first.startLine || first.line || 1}` : '';
        actions.push({
            severity: 'error',
            kind: 'truncated_change_set',
            message: `${allChanged.length - limit} changed symbol(s) were not checked; rerun without --limit` +
                `. The omitted edits${start} could still break callers.`,
        });
    }
    if (testCommands.length > 0) {
        // The runner's own commands, where a manifest names the runner.
        const shown = testCommands.slice(0, 3);
        actions.push({
            severity: 'info',
            kind: 'tests_to_run',
            message: `Run tests: ${shown.join(' ; ')}` +
                (testCommands.length > shown.length ? ` (+${testCommands.length - shown.length} more command(s))` : ''),
            commands: testCommands,
        });
    } else {
        // No runner is proven: the files are named, without a command.
        // A file whose own answer says running it would not run its tests
        // (declared inside functions, switched off, left out of the
        // build) is not named.
        const named = testFiles.filter(row => !FILE_WOULD_NOT_RUN.has(row.runWithheld));
        if (named.length > 0) {
            actions.push({
                severity: 'info',
                kind: 'tests_to_run',
                message: `Run tests: ${named.slice(0, 5).map(t => t.file).join(' ')}` +
                    (named.length > 5 ? ` (+${named.length - 5} more)` : ''),
            });
        }
    }

    // Counts describe the items whose callers matter: an inert change has
    // callers, and none of them is something to look at.
    const open = items.filter(it => it.verdict !== 'ready');
    for (const item of open) {
        if (item.verdict !== 'review') continue;
        const call = firstHeldCall(item);
        item.reviewGuide = guideFor(item, call, CALL_ADVICE.get(call?.reach), BODY_TEXT);
    }
    const blocked = items.filter(it => it.verdict === 'blocked').length;
    const review = items.filter(it => it.verdict === 'review').length;
    const truncated = !!(limit && allChanged.length > limit);
    const worst = items.reduce((rank, it) => Math.max(rank, VERDICT_RANK[it.verdict] || 0), truncated ? 1 : 0);
    const callerItems = open.filter(it => it.kind !== 'deleted' && it.kind !== 'module');
    const outgoingRows = items.flatMap(it => it.outgoingReview || []);

    return {
        base: options.base || 'HEAD',
        staged: !!options.staged,
        ok: true,
        status: 'checked',
        ...pathCounts,
        changed: items,
        ...(outgoingRows.length && { outgoingSites: outgoingSiteTotals(outgoingRows) }),
        totalChanged: allChanged.length + deleted.length + moduleItems.length,
        truncated,
        testFiles,
        ...(supportFiles.length > 0 && { supportFiles }),
        totalTestFiles: testFiles.length,
        totalTests: testCount,
        // A file among them holds tests that are not listed: the total
        // is a lower bound.
        ...(testsOpen && { moreTests: true }),
        ...(testsConditional > 0 && { conditionalTests: testsConditional }),
        actions,
        trust: {
            status: worst === 2 ? 'BLOCKED' : worst === 1 ? 'REVIEW_REQUIRED' : 'READY_FOR_TOOLCHAIN',
            // The one boolean a gate needs: a break never passes; something
            // to look at passes unless the caller asked for strict.
            passes: worst === 0 || (worst === 1 && !options.strict),
            ...(options.strict && { strict: true }),
            blocked,
            review,
            ready: items.length - blocked - review,
            accountsChecked: items.filter(it => it.account && it.account.available).length,
            incompleteAccounts: callerItems.filter(it => !it.account || !it.account.textComplete).length,
            unverifiedCallSites: callerItems.reduce((sum, it) => sum + (it.unverifiedCallerCount || 0), 0),
            signatureMismatches: items.reduce((sum, it) => sum + (it.signatureMismatches || 0), 0),
            filteredEdges: callerItems.reduce((sum, it) => sum + (it.account ? it.account.filtered || 0 : 0), 0),
            usageReviewSymbols: callerItems.filter(it => it.account && it.account.requiresUsageReview).length,
            unvalidatedDeclarations: open.filter(it => it.requiresToolchainValidation).length,
            // What there is to look at among unverified callers: one per
            // site a reader can settle, one per dispatch family.
            reviewItems: callerItems.reduce((sum, it) => sum + (it.reviewItems ? it.reviewItems.items : 0), 0),
            semanticComplete: false,
            safeToDelete: false,
            requiresCompilerAndTests: true,
        },
    };
}

module.exports = { check };
