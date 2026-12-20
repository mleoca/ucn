/**
 * core/tracing.js — Call chain tracing (trace, blast, reverseTrace, affectedTests)
 *
 * Extracted from project.js. All functions take an `index` (ProjectIndex)
 * as the first argument instead of using `this`.
 *
 * Tiered tree contract (v4): every command here runs findCallers/findCallees
 * in collectAccount mode. Confirmed-tier edges form the tree trunk; unverified
 * candidates are VISIBLE — caller-direction edges collect into a global
 * `unverifiedFrontier` (with parent-node attribution and a reason), callee
 * unknowns attach to their node as `unverifiedCallees`. Unverified edges are
 * not expanded by default (expanding a possible-dispatch edge would assert
 * transitive reach the evidence doesn't support); `expandUnverified` follows
 * them, marking every downstream node `chainUnverified`. The root hop carries
 * the same text-ground account as context/impact (composeAccount); interior
 * hops conserve over the engine-candidate set, rolled up in `treeAccount`.
 * `includeUncertain` is an implied no-op (the caller-contract precedent).
 */

'use strict';

const path = require('path');
const { codeUnitCompare, lineInRanges } = require('./shared');
const { paramDefault } = require('./registry');
const { isTestFile } = require('./discovery');
const { getLanguageAdapter } = require('../languages');
const { createTestModel, addTestCaseRows, linkFiles, commandsFor, testSite, testSiteKey } = require('./test-units');
const { calleeReferenceEdges, callerReferenceUses } = require('./reference-edges');

/**
 * Contract-mode caller expansion for the tree commands. Memoizes the full
 * findCallers(collectAccount) result per node and returns the tier partition.
 * Unverified entries are fully enriched (content + enclosing caller): the
 * frontier display and the affected-tests possible closure need them all.
 */
function _contractCallers(index, funcDef, { includeMethods, callerCache, pin }) {
    if (funcDef.syntheticScope) return { confirmed: [], unverified: [], raw: [] };
    const nodeKey = declarationKey(funcDef);
    const definitionKey = `${funcDef.name}:${nodeKey}`;
    const cacheKey = `${pin ? 'pinned:' : ''}${definitionKey}`;
    let res = callerCache.get(cacheKey);
    if (!res) {
        const raw = index.findCallers(funcDef.name, {
            includeMethods,
            collectAccount: true,
            unverifiedEnrichLimit: Infinity,
            targetDefinitions: (funcDef.bindingId || pin) ? [funcDef] : undefined,
        });
        res = {
            confirmed: raw.filter(c => c.tier !== 'unverified'),
            unverified: [
                ...raw.filter(c => c.tier === 'unverified'),
                ...(raw.unverifiedEntries || []),
            ],
            raw,
        };
        callerCache.set(cacheKey, res);
    }
    return res;
}

/** Stable frontier ordering: hop, then parent node, then call site. */
function _sortFrontier(frontier) {
    frontier.sort((a, b) =>
        (a.hop - b.hop) ||
        codeUnitCompare((a.atNode.file || ''), b.atNode.file || '') ||
        ((a.atNode.line || 0) - (b.atNode.line || 0)) ||
        codeUnitCompare((a.relativePath || ''), b.relativePath || '') ||
        ((a.line || 0) - (b.line || 0)));
    return frontier;
}

// Both caller trees reconcile the root before interpreting an empty display.
// Include unresolved ground lines in the frontier or the hidden count, just
// like candidates the caller engine supplied directly.
function rootCallerAccount(index, name, def, raw, filtered, options, treeAccount, frontier) {
    if (!raw) return;
    const { composeAccount, callNotResolvedEntries } = require('./analysis');
    const account = composeAccount(index, name, raw);
    const unresolved = callNotResolvedEntries(index, account, options);
    const hidden = account.callNotResolved.length - unresolved.length;
    treeAccount.filteredEdges += hidden;
    if (filtered + hidden) {
        account.filtered = { total: filtered + hidden, byFlag: { exclude: filtered + hidden } };
    }
    for (const e of unresolved) {
        treeAccount.unverifiedEdges++;
        treeAccount.unverifiedByReason['call-not-resolved'] =
            (treeAccount.unverifiedByReason['call-not-resolved'] || 0) + 1;
        frontier.push({
            atNode: { name: def.name, file: def.relativePath, line: def.startLine },
            hop: 1,
            ...e,
        });
    }
    return account;
}

/** Aggregate one node's excluded-with-reason candidates into the tree account. */
function _aggregateExcluded(treeAccount, raw) {
    const entries = (raw.accountRaw && raw.accountRaw.excludedEntries) || [];
    for (const e of entries) {
        const r = e.reason || 'excluded';
        treeAccount.excludedTotal++;
        treeAccount.excludedByReason[r] = (treeAccount.excludedByReason[r] || 0) + 1;
    }
}

/**
 * Dedupe caller call-sites into enclosing-function entries and resolve each
 * to its symbol-table definition (pseudo-definition when absent). Shared by
 * the confirmed trunk and the expand-unverified path.
 */
function declarationKey(def) {
    return [def.file, def.name, def.type || '', def.className || '', def.namespace || '',
        def.sourceSpan?.start ?? def.startLine, def.sourceSpan?.end ?? def.endLine].join(':');
}

function callerDefinition(index, site) {
    const candidates = (index.symbols.get(site.callerName) || []).filter(def =>
        def.file === site.callerFile && def.startLine === site.callerStartLine);
    const { containsCall } = require('./callable-scope');
    const exact = candidates.filter(def => containsCall(def, testSite(site)) === true)
        .sort((a, b) => (a.sourceSpan.end - a.sourceSpan.start) - (b.sourceSpan.end - b.sourceSpan.start));
    if (exact.length > 0) return exact[0];
    return candidates.length === 1 ? candidates[0] : null;
}

function _resolveCallerEntries(index, callers, exclude) {
    const uniqueCallers = new Map();
    for (const site of callers) {
        if (exclude.length > 0 && !index.matchesFilters(site.relativePath, { exclude })) continue;
        const named = callerDefinition(index, site);
        const def = named || {
            name: site.callerName || '(module/anonymous scope)',
            file: site.callerFile || site.file, relativePath: site.relativePath,
            startLine: site.callerStartLine || site.line, endLine: site.callerEndLine || site.line,
            type: 'function', syntheticScope: true,
        };
        const key = named ? declarationKey(named) : `${declarationKey(def)}:${testSiteKey(site)}`;
        if (uniqueCallers.has(key)) uniqueCallers.get(key).callSites++;
        else uniqueCallers.set(key, { def, callSites: 1, reason: site.reason, sites: [] });
        uniqueCallers.get(key).sites.push(site);
    }
    // A caller node that only hands the target over is a reference edge.
    for (const entry of uniqueCallers.values()) {
        const uses = callerReferenceUses(entry.sites);
        if (uses.length) Object.assign(entry, { referenceSites: uses.length, referenceUses: uses });
    }
    return [...uniqueCallers.values()].sort((a, b) =>
        codeUnitCompare(a.def.file, b.def.file) || a.def.startLine - b.def.startLine ||
        (a.def.sourceSpan?.start || 0) - (b.def.sourceSpan?.start || 0) ||
        codeUnitCompare(declarationKey(a.def), declarationKey(b.def)));
}

// A request to expand the frontier can still hit the child cap. Group
// the original sites before marking the copies sent to the formatter.
// One caller can own multiple sites, each with its own frontier row.
function callerFrontier(index, sites, node, hop, frontier, account, expand, maxChildren, onSite) {
    if (!sites.length) return [];
    const entries = expand ? _resolveCallerEntries(index, sites, []) : [];
    const followed = expand ? new Set() : null;
    if (expand) {
        for (const entry of entries.slice(0, maxChildren)) {
            for (const site of entry.sites) followed.add(site);
        }
        if (entries.length > maxChildren) {
            const count = entries.length - maxChildren;
            node.truncatedChildren = (node.truncatedChildren || 0) + count;
            account.truncatedChildren += count;
        }
    }
    for (const site of sites) {
        account.unverifiedEdges++;
        const reason = site.reason || 'unverified';
        account.unverifiedByReason[reason] = (account.unverifiedByReason[reason] || 0) + 1;
        const row = {
            atNode: { name: node.name, file: node.file, line: node.line }, hop, ...site,
            ...(expand && { expanded: followed.has(site) }),
        };
        frontier.push(row);
        onSite?.(row);
    }
    return entries;
}

// Project only displayed blast edges. Lines belong to a particular parent →
// caller pair, even when the caller's subtree was shown under another parent.
// Count sites as before, but print a shared physical line once per kind.
function attachCallerLines(node, sites, self = false) {
    const calls = new Set(), references = new Set();
    let referenceCount = 0;
    for (const site of sites) {
        const reference = site.referenceUse || site.isTypeReference || site.referenceKind;
        if (reference) referenceCount++;
        if (!Number.isInteger(site.line) || site.line <= 0) continue;
        (reference ? references : calls).add(site.line);
    }
    if (calls.size) node[self ? 'selfCallLines' : 'callLines'] = [...calls].sort((a, b) => a - b);
    if (references.size) node[self ? 'selfReferenceLines' : 'referenceLines'] = [...references].sort((a, b) => a - b);
    return referenceCount;
}

// One construction may have both a class and an initializer edge, and one
// call can have several configuration-dependent targets. Hide a confirmed
// site only when none of its targets survives the file filter. Unresolved
// callees have no proven target file and remain visible.
function filterTraceCallees(index, callees, exclude) {
    const visible = callees.filter(c => index.matchesFilters(c.relativePath, { exclude }));
    if (visible.length === callees.length) return callees;
    const hiddenSites = new Set();
    for (const callee of callees) {
        for (const site of callee.siteProvenance) hiddenSites.add(site.siteId);
    }
    for (const callee of visible) {
        for (const site of callee.siteProvenance) hiddenSites.delete(site.siteId);
    }
    const account = callees.calleeAccount;
    visible.calleeAccount = hiddenSites.size ? {
        ...account,
        confirmed: account.confirmed - hiddenSites.size,
        filtered: {
            count: account.filtered.count + hiddenSites.size,
            byReason: { ...account.filtered.byReason, exclude: hiddenSites.size },
        },
    } : account;
    visible.unverifiedCallees = callees.unverifiedCallees;
    visible.initializerReviews = callees.initializerReviews.flatMap(review => {
        const kept = review.siteProvenance.filter(site => !hiddenSites.has(site.siteId));
        if (!kept.length) return [];
        return [{ ...review, siteProvenance: kept, callCount: kept.length,
            sites: kept.map(site => site.line).sort((a, b) => a - b) }];
    });
    return visible;
}

// Expand in increasing hop count. Otherwise a longer branch that reaches
// the depth limit first can suppress a sibling's entire remaining subtree.
// Each edge still has its own display node. Link repeats in display order
// after expansion, when a shorter route may appear later in the listing.
function traceVisits() {
    const owners = new Map(), repeated = new Map();
    function first(key, node) {
        const owner = owners.get(key);
        if (owner) {
            repeated.set(node, owner);
            return false;
        }
        owners.set(key, node);
        return true;
    }
    function labelRepeats(root) {
        if (!repeated.size) return;
        const shown = new Set();
        function visit(node) {
            const owner = repeated.get(node);
            if (owner) {
                if (shown.has(owner)) node.alreadyShown = true;
                else node.shownLater = true;
                return;
            }
            shown.add(node);
            for (const child of node.children) visit(child);
        }
        visit(root);
    }
    return { owners, first, labelRepeats };
}

// One construction may have both a class edge and a resolved constructor
// body. Under a cap, first spend one slot on the body (which also names
// the class). Defer the class row only for an exact match of call sites.
// A class with other references or undecided constructors keeps its slot.
function traceChildren(callees, limit) {
    if (callees.length <= limit) return callees;
    const bodies = new Map();
    for (const edge of callees) {
        const id = edge.siteProvenance?.[0]?.siteId;
        if (edge.initializerOf && Number.isInteger(id)) bodies.set(id, edge);
    }
    if (!bodies.size) return callees.slice(0, limit);
    const chosen = new Set();
    const deferred = [];
    for (const edge of callees) {
        if (chosen.size === limit) break;
        const sites = edge.siteProvenance;
        const body = bodies.get(sites?.[0]?.siteId);
        if (body && (edge.type === 'class' || edge.type === 'struct') && body.initializerOf === edge.name &&
            body.relativePath === edge.relativePath && sites.length === edge.callCount &&
            body.callCount === edge.callCount && body.siteProvenance.length === sites.length &&
            sites.every((site, i) => Number.isInteger(site.siteId) && site.siteId === body.siteProvenance[i].siteId)) {
            chosen.add(body);
            deferred.push(edge);
        } else {
            chosen.add(edge);
        }
    }
    for (const edge of deferred) {
        if (chosen.size === limit) break;
        chosen.add(edge);
    }
    // Keep the public frequency / declaration order, even when the
    // constructor follows the class in the original list.
    return callees.filter(edge => chosen.has(edge));
}

/**
 * Trace execution flow — build a tree of callees (down), callers (up), or both.
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} name - Function name
 * @param {object} options - { depth, direction, file, className, exclude, all, includeMethods, expandUnverified }
 * @returns {object|null} Trace tree with callers/callees
 */
function trace(index, name, options = {}) {
    index._beginOp();
    try {
    // Sanitize depth: use default for null/undefined, clamp negative to 0
    const rawDepth = options.depth ?? paramDefault('depth', 'trace');
    const maxDepth = Math.max(0, rawDepth);
    const direction = options.direction || 'down';  // 'down' = callees, 'up' = callers, 'both'
    const maxChildren = options.all ? Infinity : 10;
    // trace defaults to includeMethods=true (execution flow should show method calls)
    const includeMethods = options.includeMethods ?? true;
    const exclude = typeof options.exclude === 'string' ? [options.exclude] : options.exclude || [];

    const { def, definitions, warnings } = index.resolveSymbol(name, { file: options.file, className: options.className, line: options.line });
    if (!def) {
        return null;
    }
    const visits = traceVisits();
    const pending = [];

    // Down-direction conservation rollup: every call site at every expanded
    // node lands in exactly one bucket (per-node calleeAccount, summed here).
    const downAccount = (direction === 'down' || direction === 'both') ? {
        nodesExpanded: 0,
        callSites: { total: 0, confirmed: 0, unverified: 0, external: 0, excluded: 0, filtered: 0 },
        unverifiedByReason: {},
    } : null;

    const makeNode = (funcDef, currentDepth) => {
        const node = {
            name: funcDef.name,
            file: funcDef.relativePath,
            line: funcDef.startLine,
            type: funcDef.type,
            children: []
        };
        // At the depth boundary show the label only. Both evidence tiers
        // and the per-node account must refer to the same set of expansions.
        if (visits.first(declarationKey(funcDef), node) && downAccount && currentDepth < maxDepth) {
            pending.push({ node, funcDef, currentDepth });
        }
        return node;
    };

    const tree = makeNode(def, 0);
    for (const { node, funcDef, currentDepth } of pending) {
        const hints = require('./runtime-hints').computedDispatchHints(index, funcDef);
        if (hints.length) node.runtimeHints = hints;
        let callees = index.findCallees(funcDef, { includeMethods, collectAccount: true });
        if (exclude.length) callees = filterTraceCallees(index, callees, exclude);
        // A function handed over as a value stays an edge of the tree,
        // labeled as a reference and counted apart from invocations.
        const references = calleeReferenceEdges(index, funcDef, callees);
        // Callee contract: per-node account + visible unverified entries.
        const acct = callees.calleeAccount;
        if (acct) {
            node.calleeAccount = references.siteCount ? { ...acct, referenceSites: references.siteCount } : acct;
            if (references.siteCount) {
                downAccount.callSites.references = (downAccount.callSites.references || 0) + references.siteCount;
            }
            downAccount.nodesExpanded++;
            downAccount.callSites.total += acct.totalSites;
            downAccount.callSites.confirmed += acct.confirmed;
            downAccount.callSites.unverified += acct.unverified;
            downAccount.callSites.external += acct.external.count;
            downAccount.callSites.excluded += acct.excluded.total;
            downAccount.callSites.filtered += acct.filtered.count;
            if (acct.filtered.count) {
                downAccount.filteredByReason ??= {};
                for (const [reason, count] of Object.entries(acct.filtered.byReason)) {
                    downAccount.filteredByReason[reason] = (downAccount.filteredByReason[reason] || 0) + count;
                }
            }
        }
        if (callees.unverifiedCallees && callees.unverifiedCallees.length > 0) {
            node.unverifiedCallees = callees.unverifiedCallees;
            for (const u of node.unverifiedCallees) {
                downAccount.unverifiedByReason[u.reason] =
                    (downAccount.unverifiedByReason[u.reason] || 0) + u.callCount;
            }
        }
        // A construction whose constructor body is undecided (fix #421):
        // its class edge is a child, the review a leaf beside it.
        if (callees.initializerReviews && callees.initializerReviews.length > 0) {
            node.initializerReviews = callees.initializerReviews;
        }
        for (const callee of traceChildren(callees, maxChildren)) {
            // callee already has the best-matched definition from findCallees
            const child = makeNode(callee, currentDepth + 1);
            Object.assign(child, {
                callCount: callee.callCount,
                weight: callee.weight,
                ...references.edges.get(callee),
                ...(callee.initializerOf && { constructs: callee.initializerOf }),
            });
            node.children.push(child);
        }
        if (callees.length > maxChildren) {
            node.truncatedChildren = callees.length - maxChildren;
        }
    }
    visits.labelRepeats(tree);

    // Also get callers if direction is 'up' or 'both' — one contract hop:
    // confirmed callers render in CALLED BY, unverified candidates in the
    // frontier, reconciled by the root text-ground account.
    let callers = [];
    let truncatedCallers = 0;
    let unverifiedFrontier;
    let account;
    if (direction === 'up' || direction === 'both') {
        const rawCallers = index.findCallers(name, {
            includeMethods,
            collectAccount: true,
            unverifiedEnrichLimit: Infinity,
            targetDefinitions: [def],
        });
        const confirmed = rawCallers.filter(c => c.tier !== 'unverified');
        let unverified = [
            ...rawCallers.filter(c => c.tier === 'unverified'),
            ...(rawCallers.unverifiedEntries || []),
        ];
        const { composeAccount, callNotResolvedEntries } = require('./analysis');
        account = composeAccount(index, name, rawCallers);
        unverified = [...unverified, ...callNotResolvedEntries(index, account, options)];
        const rootRef = { name: def.name, file: def.relativePath, line: def.startLine };
        unverifiedFrontier = _sortFrontier(unverified.map(u => ({
            atNode: rootRef,
            hop: 1,
            ...u,
        })));
        callers = confirmed.slice(0, maxChildren).map(c => ({
            name: c.callerName || '(anonymous)',
            file: c.relativePath,
            line: c.line,
            expression: (c.content || '').trim(),
            ...(c.referenceUse && { referenceSites: 1, referenceUses: callerReferenceUses([c]) }),
        }));
        if (confirmed.length > maxChildren) {
            truncatedCallers = confirmed.length - maxChildren;
        }
    }

    // Add smart hint when resolved function has zero callees
    if (tree && tree.children && tree.children.length === 0) {
        if (maxDepth === 0) {
            warnings.push({
                message: `depth=0: showing root function only. Increase depth to see callees.`
            });
        } else if (definitions.length > 1 && !options.file && !tree.calleeAccount?.filtered.count) {
            warnings.push({
                message: `Resolved to ${def.relativePath}:${def.startLine} which has no callees. ${definitions.length - 1} other definition(s) exist — specify a file to pick a different one.`
            });
        }
    }

    return {
        root: name,
        file: def.relativePath,
        line: def.startLine,
        direction,
        maxDepth,
        includeMethods,
        tree,
        callers: direction !== 'down' ? callers : undefined,
        truncatedCallers: truncatedCallers > 0 ? truncatedCallers : undefined,
        ...(unverifiedFrontier && unverifiedFrontier.length > 0 && { unverifiedFrontier }),
        ...(downAccount && { treeAccount: downAccount }),
        ...(account && { account }),
        warnings: warnings.length > 0 ? warnings : undefined
    };
    } finally { index._endOp(); }
}

// The shortest display path might pass through an unverified edge. A
// separate all-confirmed route to the same caller is still evidence, but
// it must fit within the requested depth on its own. Likewise an invocation
// cannot borrow a shorter path that only passes the function as a value.
function callerReach(root, edges, maxDepth, maxChildren, invocationsOnly = false) {
    const reached = new Map(), pending = new Map([[root, 0]]);
    for (const [from, depth] of pending) {
        if (depth >= maxDepth) continue;
        const callers = edges.get(from);
        if (!callers) continue;
        for (const [i, caller] of callers.entries()) {
            if (invocationsOnly && caller.referenceSites >= caller.callSites) continue;
            const key = declarationKey(caller.def);
            if (key === root) continue;
            const hop = depth + 1;
            if (!reached.has(key)) reached.set(key, { hop, file: caller.def.file });
            // A truncated branch contributes its direct caller to totals
            // but never funds further traversal.
            if (i < maxChildren && !pending.has(key)) pending.set(key, hop);
        }
    }
    return reached;
}

function markConfirmedRoutes(owners, confirmed) {
    for (const [key, node] of owners) {
        if (node.chainUnverified && confirmed.has(key)) node.confirmedAtHop = confirmed.get(key).hop;
    }
}

/**
 * Blast radius — transitive caller tree.
 * Answers: "What breaks transitively if I change this function?"
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} name - Function name
 * @param {object} options - { depth, file, className, all, exclude, includeMethods, expandUnverified }
 * @returns {object|null} Blast radius tree with summary
 */
function blast(index, name, options = {}) {
    index._beginOp();
    try {
        const maxDepth = Math.max(0, options.depth ?? paramDefault('depth', 'trace'));
        const maxChildren = options.all ? Infinity : 10;
        const includeMethods = options.includeMethods ?? true;
        const exclude = options.exclude || [];
        const expandUnverified = !!options.expandUnverified;
        // Internal (affectedTests): observe which names had their callers
        // searched and where the confirmed trunk edges sit, without changing
        // the blast result shape (fix #246).
        const collect = options._collect || null;

        const { def, definitions, warnings } = index.resolveSymbol(name, { file: options.file, className: options.className,
            line: options.line, _ownerless: options._ownerless });
        if (!def) return null;

        const visits = traceVisits();
        const expansions = [];
        // A caller's answer about one definition is the same whichever
        // root the walk started from: a selection over many roots shares it.
        const callerCache = options._callerCache || new Map();
        const confirmedEdges = new Map();
        const possiblyAffectedSet = new Set();
        const frontier = [];
        let maxDepthReached = 0;
        let rootRaw = null;
        let rootFiltered = 0;
        let rootSelfRecursive = false;
        const treeAccount = {
            nodesExpanded: 0,
            confirmedEdges: 0,
            recursiveEdges: 0,
            unverifiedEdges: 0,
            unverifiedByReason: {},
            excludedTotal: 0,
            excludedByReason: {},
            filteredEdges: 0,
            depthLimitNodes: 0,
            truncatedChildren: 0,
        };

        const buildCallerTree = (funcDef, currentDepth, chainUnverified) => {
            const key = declarationKey(funcDef);
            if (currentDepth > maxDepth) return null;
            const node = {
                name: funcDef.name,
                file: funcDef.relativePath,
                line: funcDef.startLine,
                type: funcDef.type || 'function',
                ...(chainUnverified && { chainUnverified: true }),
                children: []
            };
            if (!visits.first(key, node)) return node;

            if (currentDepth > maxDepthReached) maxDepthReached = currentDepth;
            if (chainUnverified) possiblyAffectedSet.add(key);
            if (collect && !chainUnverified) collect.onNode?.(funcDef);

            expansions.push({ node, key, funcDef, currentDepth, chainUnverified });
            return node;
        };

        const tree = buildCallerTree(def, 0, false);
        for (const { node, key, funcDef, currentDepth, chainUnverified } of expansions) {
            if (currentDepth < maxDepth) {
                const { confirmed, unverified, raw } = _contractCallers(index, funcDef, {
                    includeMethods, callerCache, pin: options._pinDefinitions,
                });
                treeAccount.nodesExpanded++;
                _aggregateExcluded(treeAccount, raw);
                if (currentDepth === 0) rootRaw = raw;
                if (collect && !chainUnverified) collect.onExpand?.(funcDef);

                // Confirmed-tier call sites form the trunk
                let callers = confirmed;
                if (exclude.length > 0) {
                    const before = callers.length;
                    callers = callers.filter(c => index.matchesFilters(c.relativePath, { exclude }));
                    treeAccount.filteredEdges += before - callers.length;
                    if (currentDepth === 0) rootFiltered += before - callers.length;
                }
                const recursiveCallers = callers.filter(c =>
                    declarationKey(callerDefinition(index, c) || {}) === declarationKey(funcDef));
                if (recursiveCallers.length > 0) {
                    callers = callers.filter(c => !recursiveCallers.includes(c));
                    // A callback passed inside its own body need not recurse.
                    // Keep the internal test-selection projection unchanged.
                    const selfReferences = collect ? 0 : attachCallerLines(node, recursiveCallers, true);
                    if (selfReferences) treeAccount.referenceEdges = (treeAccount.referenceEdges || 0) + selfReferences;
                    if (recursiveCallers.length > selfReferences) {
                        node.selfRecursive = true;
                        treeAccount.recursiveEdges += recursiveCallers.length - selfReferences;
                        if (currentDepth === 0) rootSelfRecursive = true;
                    }
                }
                const referenceEdges = callers.filter(c => c.referenceUse).length;
                treeAccount.confirmedEdges += callers.length - referenceEdges;
                if (referenceEdges) treeAccount.referenceEdges = (treeAccount.referenceEdges || 0) + referenceEdges;
                if (collect && !chainUnverified) {
                    for (const c of callers) collect.onConfirmed?.(funcDef, c);
                }

                // Unverified-tier candidates: visible frontier entries,
                // expanded only under expandUnverified.
                let nodeUnverified = unverified;
                if (exclude.length > 0) {
                    const before = nodeUnverified.length;
                    nodeUnverified = nodeUnverified.filter(c => index.matchesFilters(c.relativePath, { exclude }));
                    treeAccount.filteredEdges += before - nodeUnverified.length;
                    if (currentDepth === 0) rootFiltered += before - nodeUnverified.length;
                }
                const callerEntries = _resolveCallerEntries(index, callers, []);
                if (!options._testSitesOnly) confirmedEdges.set(key, callerEntries);

                for (const { def: cDef, callSites, referenceSites, referenceUses, sites } of callerEntries.slice(0, maxChildren)) {
                    collect?.onEdge?.(funcDef, cDef);
                    const childTree = buildCallerTree(cDef, currentDepth + 1, chainUnverified);
                    if (childTree) {
                        childTree.callSites = callSites;
                        if (referenceSites) Object.assign(childTree, { referenceSites, referenceUses });
                        if (!collect) attachCallerLines(childTree, sites);
                        node.children.push(childTree);
                    }
                }

                if (callerEntries.length > maxChildren) {
                    node.truncatedChildren = callerEntries.length - maxChildren;
                    treeAccount.truncatedChildren += node.truncatedChildren;
                    // Count truncated callers in summary
                    for (const { def: cDef } of callerEntries.slice(maxChildren)) {
                        const tKey = declarationKey(cDef);
                        if (chainUnverified && !visits.owners.has(tKey)) possiblyAffectedSet.add(tKey);
                    }
                }

                // Follow unverified edges on request: every downstream node is
                // marked chainUnverified — reach asserted by an unverified hop
                // is possible impact, never confirmed impact.
                const unvEntries = callerFrontier(index, nodeUnverified, node, currentDepth + 1,
                    frontier, treeAccount, expandUnverified, maxChildren,
                    collect?.onFrontier && (row => collect.onFrontier(row, funcDef)));
                if (unvEntries.length) {
                    for (const { def: cDef, callSites, reason, sites } of unvEntries.slice(0, maxChildren)) {
                        const childTree = buildCallerTree(cDef, currentDepth + 1, true);
                        if (childTree) {
                            childTree.callSites = callSites;
                            childTree.viaUnverified = reason || 'unverified';
                            if (!collect) attachCallerLines(childTree, sites);
                            node.children.push(childTree);
                        }
                    }
                    for (const { def: cDef } of unvEntries.slice(maxChildren)) {
                        const tKey = declarationKey(cDef);
                        if (!visits.owners.has(tKey)) possiblyAffectedSet.add(tKey);
                    }
                }
            } else {
                // Depth limit: this node's callers were not searched.
                treeAccount.depthLimitNodes++;
            }
        }
        if (!collect) visits.labelRepeats(tree);

        if (options._testSitesOnly) {
            // Internal check selection needs only the declarations observed
            // by _collect. Caller tiering above still uses collectAccount;
            // the root account/frontier below are public presentation, not
            // evidence that can change the confirmed traversal.
            return { root: name, file: def.relativePath, line: def.startLine, maxDepth };
        }

        const account = rootCallerAccount(index, name, def, rootRaw, rootFiltered, options, treeAccount, frontier);
        _sortFrontier(frontier);

        const root = declarationKey(def);
        const confirmed = callerReach(root, confirmedEdges, maxDepth, maxChildren);
        const invoked = callerReach(root, confirmedEdges, maxDepth, maxChildren, true);
        const affectedFiles = new Set();
        for (const [key, caller] of confirmed) {
            affectedFiles.add(caller.file);
            possiblyAffectedSet.delete(key);
        }
        if (expandUnverified) markConfirmedRoutes(visits.owners, confirmed);
        const referenceReached = confirmed.size - invoked.size;

        if (treeAccount.filteredEdges) treeAccount.filteredByReason = { exclude: treeAccount.filteredEdges };
        // Smart hints
        if (tree && tree.children.length === 0) {
            if (maxDepth === 0) {
                warnings.push({ message: 'depth=0: showing root function only. Increase depth to see callers.' });
            } else if (definitions.length > 1 && !options.file && !treeAccount.filteredEdges &&
                !treeAccount.unverifiedEdges && !tree.selfRecursive && !tree.selfReferenceLines) {
                warnings.push({
                    message: `Resolved to ${def.relativePath}:${def.startLine} which has no callers. ${definitions.length - 1} other definition(s) exist — specify a file to pick a different one.`
                });
            }
        }

        return {
            root: name,
            file: def.relativePath,
            line: def.startLine,
            maxDepth,
            includeMethods,
            expandUnverified: expandUnverified || undefined,
            tree,
            unverifiedFrontier: frontier,
            treeAccount,
            ...(account && { account }),
            summary: {
                totalAffected: invoked.size,
                ...(referenceReached > 0 && { referenceReached }),
                totalFiles: affectedFiles.size,
                maxDepthReached,
                unverifiedEdges: treeAccount.unverifiedEdges,
                ...(expandUnverified && { possiblyAffected: possiblyAffectedSet.size }),
                ...(rootSelfRecursive && { selfRecursive: true }),
            },
            warnings: warnings.length > 0 ? warnings : undefined
        };
    } finally { index._endOp(); }
}

/**
 * Reverse trace: walk UP the caller chain to entry points.
 * Like blast but focused on "how does execution reach this function?"
 * Marks leaf nodes (functions with no callers) as entry points.
 *
 * Entry-point soundness (tree contract): a node is an entry point only when
 * it has zero confirmed AND zero unverified caller candidates. Zero confirmed
 * with unverified candidates renders `unverifiedCallerCount` instead — the
 * legacy behavior marked such nodes "entry point" after silently dropping
 * possible-dispatch callers.
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} name - Function name
 * @param {object} options - { depth, file, className, all, exclude, includeMethods, expandUnverified }
 * @returns {object|null} Reverse trace tree with entry points
 */
function reverseTrace(index, name, options = {}) {
    index._beginOp();
    try {
        const maxDepth = Math.max(0, options.depth ?? paramDefault('depth', 'trace', 'entrypoints'));
        const maxChildren = options.all ? Infinity : 10;
        const includeMethods = options.includeMethods ?? true;
        const exclude = options.exclude || [];
        const expandUnverified = !!options.expandUnverified;

        const { def, definitions, warnings } = index.resolveSymbol(name, { file: options.file, className: options.className, line: options.line });
        if (!def) return null;

        const visits = traceVisits();
        const expansions = [];
        const callerCache = new Map();
        const confirmedEdges = expandUnverified ? new Map() : null;
        const entries = new Map();
        const truncated = new Set();
        const noteEntry = fn => entries.set(declarationKey(fn), {
            name: fn.name, file: fn.relativePath || path.relative(index.root, fn.file), line: fn.startLine,
        });
        const frontier = [];
        let maxDepthReached = 0;
        let rootRaw = null;
        let rootFiltered = 0;
        const treeAccount = {
            nodesExpanded: 0,
            confirmedEdges: 0,
            recursiveEdges: 0,
            unverifiedEdges: 0,
            unverifiedByReason: {},
            excludedTotal: 0,
            excludedByReason: {},
            filteredEdges: 0,
            depthLimitNodes: 0,
            truncatedChildren: 0,
        };

        // Tier-partitioned, exclude-filtered callers of a node (memoized).
        const nodeCallers = (funcDef, isExpansion) => {
            const { confirmed, unverified, raw } = _contractCallers(index, funcDef, { includeMethods, callerCache });
            let conf = confirmed;
            let unv = unverified;
            let filtered = 0;
            if (exclude.length > 0) {
                const before = conf.length + unv.length;
                conf = conf.filter(c => index.matchesFilters(c.relativePath, { exclude }));
                unv = unv.filter(c => index.matchesFilters(c.relativePath, { exclude }));
                filtered = before - conf.length - unv.length;
                if (isExpansion) treeAccount.filteredEdges += filtered;
            }
            const recursive = conf.filter(c =>
                declarationKey(callerDefinition(index, c) || {}) === declarationKey(funcDef));
            if (recursive.length > 0) {
                conf = conf.filter(c => !recursive.includes(c));
                if (isExpansion) treeAccount.recursiveEdges += recursive.length;
            }
            // Entry status concerns all candidates, including callers hidden
            // by the path filter and recursive edges omitted from the tree.
            return { confirmed: conf, unverified: unv, recursive, raw, filtered,
                hasCallers: confirmed.length > 0 || unverified.length > 0 };
        };

        // A truncated branch contributes its direct caller and, when
        // applicable, its entry status. Never walk its ancestors here.
        const noteTruncated = callers => {
            for (const { def } of callers.slice(maxChildren)) {
                const key = declarationKey(def);
                if (visits.owners.has(key) || truncated.has(key)) continue;
                truncated.add(key);
                if (!nodeCallers(def, false).hasCallers) noteEntry(def);
            }
        };

        const buildCallerTree = (funcDef, currentDepth, chainUnverified) => {
            const key = declarationKey(funcDef);
            if (currentDepth > maxDepth) return null;
            const node = {
                name: funcDef.name,
                file: funcDef.relativePath,
                line: funcDef.startLine,
                type: funcDef.type || 'function',
                ...(chainUnverified && { chainUnverified: true }),
                children: []
            };
            if (!visits.first(key, node)) return node;
            if (currentDepth > maxDepthReached) maxDepthReached = currentDepth;

            expansions.push({ node, funcDef, currentDepth, chainUnverified });
            return node;
        };

        const tree = buildCallerTree(def, 0, false);
        for (const { node, funcDef, currentDepth, chainUnverified } of expansions) {
            if (currentDepth < maxDepth) {
                const { confirmed, unverified, recursive, raw, filtered, hasCallers } = nodeCallers(funcDef, true);
                if (recursive.length > 0) node.selfRecursive = true;
                if (filtered) node.filteredCallerCount = filtered;
                treeAccount.nodesExpanded++;
                _aggregateExcluded(treeAccount, raw);
                if (currentDepth === 0) {
                    rootRaw = raw;
                    rootFiltered = filtered;
                }
                const referenceEdges = confirmed.filter(c => c.referenceUse).length;
                treeAccount.confirmedEdges += confirmed.length - referenceEdges;
                if (referenceEdges) treeAccount.referenceEdges = (treeAccount.referenceEdges || 0) + referenceEdges;
                const callerEntries = _resolveCallerEntries(index, confirmed, []);
                if (confirmedEdges) confirmedEdges.set(declarationKey(funcDef), callerEntries);

                for (const { def: cDef, callSites, referenceSites, referenceUses } of callerEntries.slice(0, maxChildren)) {
                    const childTree = buildCallerTree(cDef, currentDepth + 1, chainUnverified);
                    if (childTree) {
                        childTree.callSites = callSites;
                        if (referenceSites) Object.assign(childTree, { referenceSites, referenceUses });
                        node.children.push(childTree);
                    }
                }

                if (callerEntries.length > maxChildren) {
                    node.truncatedChildren = callerEntries.length - maxChildren;
                    treeAccount.truncatedChildren += node.truncatedChildren;
                    noteTruncated(callerEntries);
                }

                const unvEntries = callerFrontier(index, unverified, node, currentDepth + 1,
                    frontier, treeAccount, expandUnverified, maxChildren);
                if (unvEntries.length) {
                    for (const { def: cDef, callSites, reason } of unvEntries.slice(0, maxChildren)) {
                        const childTree = buildCallerTree(cDef, currentDepth + 1, true);
                        if (childTree) {
                            childTree.callSites = callSites;
                            childTree.viaUnverified = reason || 'unverified';
                            node.children.push(childTree);
                        }
                    }
                    noteTruncated(unvEntries);
                }

                // Entry point only when BOTH tiers are empty; unverified-only
                // nodes are visibly not-confirmed instead.
                if (callerEntries.length === 0 && currentDepth > 0) {
                    if (!hasCallers) {
                        node.entryPoint = true;
                        noteEntry(funcDef);
                    } else if (recursive.length > 0) {
                        node.selfRecursive = true;
                    } else if (unverified.length) {
                        node.unverifiedCallerCount = unverified.length;
                    }
                }
            } else if (currentDepth > 0) {
                // At depth limit: check if this node is an entry point
                treeAccount.depthLimitNodes++;
                const tiers = nodeCallers(funcDef, false);
                if (tiers.filtered) node.filteredCallerCount = tiers.filtered;
                if (tiers.confirmed.length === 0) {
                    if (!tiers.hasCallers) {
                        node.entryPoint = true;
                        noteEntry(funcDef);
                    } else if (tiers.recursive.length > 0) {
                        node.selfRecursive = true;
                    } else if (tiers.unverified.length) {
                        node.unverifiedCallerCount = tiers.unverified.length;
                    }
                }
            }
        }
        visits.labelRepeats(tree);

        const account = rootCallerAccount(index, name, def, rootRaw, rootFiltered, options, treeAccount, frontier);
        // A depth-zero query did not examine the root's callers at all.
        if (tree && tree.children.length === 0 && account) {
            if (account.filtered) tree.filteredCallerCount = account.filtered.total;
            if (!tree.filteredCallerCount && !tree.selfRecursive && !frontier.length && !rootRaw.length) {
                tree.entryPoint = true;
                noteEntry(def);
            } else if (frontier.length) {
                tree.unverifiedCallerCount = frontier.length;
            }
        }
        _sortFrontier(frontier);
        for (const key of truncated) {
            if (visits.owners.has(key)) truncated.delete(key);
        }
        const root = declarationKey(def);
        const confirmed = confirmedEdges && callerReach(root, confirmedEdges, maxDepth, maxChildren);
        if (confirmed) markConfirmedRoutes(visits.owners, confirmed);
        const entryPoints = [], possibleEntryPoints = [];
        for (const [key, entry] of entries) {
            if (!confirmed || key === root || confirmed.has(key)) {
                entryPoints.push(entry);
            } else {
                possibleEntryPoints.push(entry);
                const node = visits.owners.get(key);
                if (node) {
                    delete node.entryPoint;
                    node.possibleEntryPoint = true;
                }
            }
        }
        const byLocation = (a, b) => codeUnitCompare(a.file, b.file) ||
            a.line - b.line || codeUnitCompare(a.name, b.name);
        entryPoints.sort(byLocation);
        possibleEntryPoints.sort(byLocation);
        const totalFunctions = visits.owners.size - 1 + truncated.size;

        if (treeAccount.filteredEdges) treeAccount.filteredByReason = { exclude: treeAccount.filteredEdges };
        // Smart hints
        if (tree && tree.children.length === 0) {
            if (maxDepth === 0) {
                warnings.push({ message: 'depth=0: showing root function only. Increase depth to see callers.' });
            } else if (definitions.length > 1 && !options.file && tree.entryPoint) {
                warnings.push({
                    message: `Resolved to ${def.relativePath}:${def.startLine} which has no callers. ${definitions.length - 1} other definition(s) exist — specify a file to pick a different one.`
                });
            }
        }

        return {
            root: name,
            file: def.relativePath,
            line: def.startLine,
            maxDepth,
            includeMethods,
            expandUnverified: expandUnverified || undefined,
            tree,
            entryPoints,
            ...(possibleEntryPoints.length && { possibleEntryPoints }),
            unverifiedFrontier: frontier,
            treeAccount,
            ...(account && { account }),
            summary: {
                totalEntryPoints: entryPoints.length,
                totalFunctions,
                ...(confirmed && { possibleFunctions: totalFunctions - confirmed.size,
                    possibleEntryPoints: possibleEntryPoints.length }),
                maxDepthReached,
                unverifiedEdges: treeAccount.unverifiedEdges,
                ...(tree?.selfRecursive && { selfRecursive: true }),
            },
            warnings: warnings.length > 0 ? warnings : undefined
        };
    } finally { index._endOp(); }
}

// Rank the links the selection actually found. Never use a spelling to
// join paths: two overloads (even on one source line) are separate nodes.
// The graph is private to this operation and contains no extra queries.
function testLinkRanking() {
    const nodes = new Map(), candidates = new Map();
    const nodeOf = def => {
        const key = declarationKey(def);
        if (!nodes.has(key)) nodes.set(key, { def, callers: new Map(), files: new Set() });
        return nodes.get(key);
    };
    const edge = (from, to, uncertain = 0) => {
        const { callers } = nodeOf(from), child = nodeOf(to);
        callers.set(child, Math.min(callers.get(child) ?? 1, uncertain));
    };
    const site = (row, def, uncertain) => {
        const node = nodeOf(def);
        node.files.add(row.file);
        if (!candidates.has(row)) candidates.set(row, new Map());
        const links = candidates.get(row);
        links.set(node, Math.min(links.get(node) ?? 1, uncertain));
    };
    const compare = (a, b) => a.hops - b.hops || a.unverifiedEdges - b.unverifiedEdges ||
        a.linkedFiles - b.linkedFiles;
    const finish = root => {
        // Score the combined graph level by level so a shorter route,
        // or a later tie with fewer uncertain edges, reaches every
        // descendant before we score its files.
        const start = nodeOf(root);
        start.depth = start.uncertain = 0;
        const queue = [start];
        for (const parent of queue) {
            for (const [child, uncertain] of parent.callers) {
                if (child.depth === undefined) {
                    child.depth = parent.depth + 1;
                    child.uncertain = parent.uncertain + uncertain;
                    queue.push(child);
                } else if (child.depth === parent.depth + 1) {
                    child.uncertain = Math.min(child.uncertain, parent.uncertain + uncertain);
                }
            }
        }
        for (const [row, links] of candidates) {
            for (const [node, uncertain] of links) {
                const { def } = node;
                const link = {
                    hops: node.depth + 1, unverifiedEdges: node.uncertain + uncertain,
                    via: { name: def.name, file: def.relativePath, line: def.startLine },
                    linkedFiles: node.files.size,
                };
                const best = row.nearestLink;
                if (!best || (compare(link, best) || codeUnitCompare(link.via.file, best.via.file) ||
                    link.via.line - best.via.line || codeUnitCompare(link.via.name, best.via.name)) < 0) {
                    row.nearestLink = link;
                }
            }
        }
    };
    const order = (a, b) => Number(a.role === 'support') - Number(b.role === 'support') ||
        Number(!a.nearestLink) - Number(!b.nearestLink) ||
        (a.nearestLink && compare(a.nearestLink, b.nearestLink)) || codeUnitCompare(a.file, b.file);
    return { edge, site, finish, order };
}

/**
 * Find tests affected by a change to the given function.
 * Composes blast() (transitive callers) with test file scanning.
 *
 * Two bands (tree contract): `affectedFunctions`/`testFiles` come from the
 * confirmed-chain closure; names reachable only through >= 1 unverified hop
 * land in `possiblyAffected`, their additional test files in
 * `possiblyAffectedTests`. Static-linkage claims are confirmed-band only.
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} name - Function name
 * @param {object} options - { depth, file, className, exclude, includeMethods }
 * @returns {object|null} Affected test files with static-linkage stats
 */
function affectedTests(index, name, options = {}) {
    index._beginOp();
    try {
        const maxDepth = Math.max(0, options.depth ?? 3);
        // Traverse production callers only to the requested depth. Every
        // declaration reached, including a boundary declaration, then has
        // its immediate test sites adjudicated against its own identity.
        // Inspecting those sites never extends the production closure.
        const callerCache = options._callerCache || new Map();
        const definitions = new Map();
        const keyOf = declarationKey;
        const rank = options._testSitesOnly ? null : testLinkRanking();
        const parents = new Map();
        const blastResult = index.blast(name, {
            depth: maxDepth, file: options.file, className: options.className,
            line: options.line, _ownerless: options._ownerless, _callerCache: callerCache, _pinDefinitions: true,
            all: true, exclude: options.exclude, includeMethods: options.includeMethods,
            _collect: {
                onNode: def => definitions.set(keyOf(def), def),
                ...(rank && { onEdge: rank.edge, onFrontier: (site, def) => parents.set(site, def) }),
            },
            _testSitesOnly: options._testSitesOnly,
        });
        if (!blastResult) return null;
        const affectedNames = new Set([...definitions.values()].map(def => def.name));
        const possiblyNames = new Set();
        const exclude = options.exclude;
        const excludeArr = exclude ? (Array.isArray(exclude) ? exclude : [exclude]) : [];
        const includeMethods = options.includeMethods ?? true;
        const model = options._testModel || createTestModel(index);
        // The same multi-symbol operation reuses path classification. No
        // source/configuration fact survives the outermost operation.
        let testPaths = index._opMemos.get('affected-test-paths');
        if (!testPaths) {
            testPaths = new Map();
            index._opMemos.set('affected-test-paths', testPaths);
        }
        const testInfo = filePath => {
            const entry = index.files.get(filePath);
            if (!entry) return null;
            if (!testPaths.has(filePath)) {
                testPaths.set(filePath, isTestFile(entry.relativePath, entry.language));
            }
            if (testPaths.get(filePath)) return { entry, ranges: null };
            const ranges = model.testRangesOf(filePath);
            return ranges.length ? { entry, ranges } : null;
        };
        const absoluteOf = new Map();
        const confirmedRows = new Map();
        const possibleRows = new Map();
        // Keep the declaration and last edge of each physical site. A
        // subclass may execute just one of several bodies in the file.
        const origins = new Map();
        const addSite = (site, def, confirmed, uncertain = 0) => {
            const functionName = def.name;
            const filePath = site.file || site.callerFile;
            const info = testInfo(filePath);
            if (!info || (info.ranges && !lineInRanges(site.line, info.ranges)) ||
                (excludeArr.length && !index.matchesFilters(info.entry.relativePath, { exclude: excludeArr }))) return;
            absoluteOf.set(info.entry.relativePath, filePath);
            const rows = confirmed ? confirmedRows : possibleRows;
            let row = rows.get(info.entry.relativePath);
            if (!row) {
                row = { file: info.entry.relativePath, linkedFunctions: [], matches: [] };
                rows.set(row.file, row);
            }
            const key = testSiteKey(site);
            if (rank) {
                rank.site(row, def, uncertain);
                if (!origins.has(row)) origins.set(row, new Map());
                const sites = origins.get(row);
                if (!sites.has(key)) sites.set(key, []);
                sites.get(key).push({ def, uncertain });
            }
            if (!row.linkedFunctions.includes(functionName)) row.linkedFunctions.push(functionName);
            if (!row.matches.some(match => testSiteKey(match) === key && match.functionName === functionName)) {
                row.matches.push({
                    ...testSite(site),
                    content: (site.content || index.getLineContent(filePath, site.line) || '').trim(),
                    matchType: site.referenceUse ? 'reference' : 'call', functionName,
                    ...(site.referenceUse && { referenceUse: site.referenceUse }),
                    ...(site.referenceConsumer && { referenceConsumer: site.referenceConsumer }),
                    ...(!confirmed && { evidenceTier: 'unverified', reason: site.reason || 'unverified-chain' }),
                });
            }
        };
        const matchOrder = (a, b) => a.line - b.line || codeUnitCompare(a.functionName, b.functionName) ||
            codeUnitCompare(a.matchType, b.matchType) || codeUnitCompare(a.name || '', b.name || '') ||
            codeUnitCompare(a.from || '', b.from || '');
        const finishRows = rows => [...rows.values()].map(row => {
            const filePath = absoluteOf.get(row.file);
            const matches = [];
            for (const functionName of row.linkedFunctions.sort(codeUnitCompare)) {
                const own = row.matches.filter(match => match.functionName === functionName);
                // Imports remain useful context once an actual test site
                // links this file. They never create a link or select units.
                const ranges = testInfo(filePath)?.ranges;
                for (const usage of index._getCachedUsages(filePath, functionName) || []) {
                    if (usage.usageType !== 'import' ||
                        (ranges && !lineInRanges(usage.line, ranges)) ||
                        own.some(match => match.line === usage.line)) continue;
                    own.push({ line: usage.line,
                        content: (index.getLineContent(filePath, usage.line) || '').trim(),
                        matchType: 'import', functionName });
                }
                addTestCaseRows(model, index, filePath, functionName, own, {
                    counts: match => match.matchType === 'call' || match.matchType === 'reference', titleNeedsMatch: true,
                    extra: { functionName },
                });
                matches.push(...own);
            }
            row.matches = matches.sort(matchOrder);
            row.matchCount = row.matches.length;
            return row;
        });
        // Frontier seeds start at different depths. A FIFO of all seeds
        // would visit deeper ones before descendants of a shallower seed.
        const levels = [];
        const enqueue = (site, depth, parent, uncertain) => {
            if (!site.callerName || !site.callerFile || depth > maxDepth) return;
            if (excludeArr.length && !index.matchesFilters(site.relativePath, { exclude: excludeArr })) return;
            const def = callerDefinition(index, site);
            // Anonymous/module sites are test evidence but not declarations
            // whose spelling can seed another production traversal.
            if (def && !definitions.has(keyOf(def))) {
                rank.edge(parent, def, uncertain);
                (levels[depth] ||= []).push(def);
            }
        };
        for (const def of definitions.values()) {
            const { confirmed, unverified } = _contractCallers(index, def, { includeMethods, callerCache, pin: true });
            for (const site of confirmed) addSite(site, def, true);
            if (!options._testSitesOnly) {
                for (const site of unverified) addSite(site, def, false, 1);
            }
            // Possible descendants are seeded by blast's bounded frontier
            // below, never by the extra boundary site inspection.
        }
        if (options._testSitesOnly) {
            // check unions the confirmed physical sites of every changed
            // declaration, then links their test units once. Preserve the
            // synthetic case-header sites used by that final link, but do
            // not traverse the unused possible band or project per-root
            // units, inherited rows and commands that check discards.
            return { testFiles: finishRows(confirmedRows) };
        }
        const root = definitions.values().next().value;
        for (const site of blastResult.unverifiedFrontier || []) {
            // Only ground lines appended by rootCallerAccount lack a parent.
            const parent = parents.get(site) || root;
            addSite(site, parent, false, 1);
            enqueue(site, site.hop, parent, 1);
        }
        const visited = new Set();
        for (let depth = 1; depth < levels.length; depth++) {
            for (const def of levels[depth] || []) {
                const key = keyOf(def);
                if (visited.has(key)) continue;
                visited.add(key);
                possiblyNames.add(def.name);
                const { confirmed, unverified } = _contractCallers(index, def, { includeMethods, callerCache, pin: true });
                for (const [sites, uncertain] of [[confirmed, 0], [unverified, 1]]) {
                    for (const site of sites) {
                        addSite(site, def, false, uncertain);
                        if (depth < maxDepth) enqueue(site, depth + 1, def, uncertain);
                    }
                }
            }
        }
        for (const n of affectedNames) possiblyNames.delete(n);
        const results = finishRows(confirmedRows);
        // Keep uncertainty even when the same file also has a confirmed
        // link: its possible sites may belong to other test units.
        const possibleResults = finishRows(possibleRows);

        // What each file is to its runner, which tests hold the links, and
        // how many tests that is.
        const confirmedTests = new Set();
        const conditionalTests = new Set();
        const describeBand = (rows, byFile, confirmed) => {
            const linesByFile = new Map();
            for (const row of rows) {
                const absFile = absoluteOf.get(row.file);
                if (!absFile) continue;
                linesByFile.set(absFile, row.matches
                    .filter(match => ['call', 'reference', 'test-case'].includes(match.matchType)));
            }
            const rowOf = absFile => {
                const relativePath = index.files.get(absFile).relativePath;
                let row = byFile.get(relativePath);
                if (!row) {
                    // The file of a class that inherits a linked test: the
                    // test runs there, whatever file its body stands in.
                    row = { file: relativePath, linkedFunctions: [], matchCount: 0, matches: [] };
                    byFile.set(relativePath, row);
                    absoluteOf.set(relativePath, absFile);
                    rows.push(row);
                }
                return row;
            };
            const inherited = new Map();
            const onInherited = (source, site, { filePath, unit }) => {
                const links = origins.get(rowOf(source))?.get(testSiteKey(site));
                if (!links) return; // synthetic case headers carry no edge
                const row = rowOf(filePath);
                if (!inherited.has(unit)) inherited.set(unit, new Set());
                const names = inherited.get(unit);
                for (const { def, uncertain } of links) {
                    rank.site(row, def, uncertain);
                    if (names.has(def.name)) continue;
                    names.add(def.name);
                    if (!row.linkedFunctions.includes(def.name)) row.linkedFunctions.push(def.name);
                    if (!unit.inherited) continue;
                    row.matches.push({
                        line: unit.line,
                        content: (index.getLineContent(filePath, unit.line) || '').trim(),
                        matchType: 'inherited-test', functionName: def.name,
                        name: unit.name,
                        from: `${unit.inherited.file}:${unit.inherited.line}`,
                    });
                }
            };
            for (const [absFile, linked] of linkFiles(model, index, linesByFile, onInherited)) {
                const row = rowOf(absFile);
                if (linked.from || row.matches.length !== row.matchCount) {
                    row.linkedFunctions.sort(codeUnitCompare);
                    row.matches.sort(matchOrder);
                    row.matchCount = row.matches.length;
                }
                row.role = linked.role;
                if (linked.runner) row.runner = linked.runner;
                row.testCount = linked.tests;
                if (linked.moreTests) row.moreTests = true;
                if (linked.conditionalTests) row.conditionalTests = linked.conditionalTests;
                if (linked.units.length > 0) row.units = linked.units;
                if (linked.run) row.run = linked.run;
                else if (linked.runWithheld) row.runWithheld = linked.runWithheld;
                if (confirmed) {
                    for (const key of linked.testKeys) confirmedTests.add(key);
                    for (const key of linked.conditionalKeys) conditionalTests.add(key);
                }
            }
        };
        describeBand(results, confirmedRows, true);
        describeBand(possibleResults, possibleRows, false);
        for (const row of results) {
            const possible = possibleRows.get(row.file);
            if (possible) row.possiblyLinkedFunctions = [...possible.linkedFunctions];
        }

        rank.finish(root);
        results.sort(rank.order);
        possibleResults.sort(rank.order);

        // Compute static-linkage stats.
        // Filter out test function names from affectedNames — they are callers,
        // not production symbols that need test coverage.
        const isProductionName = n => (index.symbols.get(n) || []).some(symbol => {
            const fe = index.files.get(symbol.file);
            if (!fe) return false;
            if (!testPaths.has(symbol.file)) {
                testPaths.set(symbol.file, isTestFile(fe.relativePath, fe.language));
            }
            if (testPaths.get(symbol.file)) return false;
            const kindOf = getLanguageAdapter(fe.language)?.getEntryPointKind;
            if (kindOf && kindOf(symbol) === 'test') return false;
            const ranges = model.ranges.get(symbol.file) || [];
            return !lineInRanges(symbol.startLine, ranges);
        });
        const productionNames = new Set();
        for (const n of affectedNames) {
            if (isProductionName(n)) productionNames.add(n);
        }
        // Fall back to full set if filtering removed everything (e.g., test-only project)
        const namesForCoverage = productionNames.size > 0 ? productionNames : affectedNames;
        const possiblyProduction = [...possiblyNames].filter(isProductionName);

        const linkedSet = new Set();
        for (const r of results) for (const f of r.linkedFunctions) {
            if (namesForCoverage.has(f)) linkedSet.add(f);
        }
        const notStaticallyLinked = [...namesForCoverage].filter(n => !linkedSet.has(n));
        const candidates = options.integrationCandidates ? require('./integration-candidates').integrationCandidates(
            index, model, [path.resolve(index.root, blastResult.file)], maxDepth, excludeArr) : [];

        return {
            root: blastResult.root, file: blastResult.file, line: blastResult.line,
            depth: blastResult.maxDepth,
            selection: {
                basis: 'static-call-and-reference-links',
                runtimeCoverage: false,
                absenceProvesUntested: false,
            },
            affectedFunctions: [...namesForCoverage],
            possiblyAffected: possiblyProduction,
            testFiles: results,
            ...(candidates.length && { integrationCandidates: candidates }),
            possiblyAffectedTests: possibleResults,
            // The commands that run the confirmed files, where a runner is
            // proven and its command is known.
            commands: commandsFor(model, results.filter(row => row.role === 'tests')
                .map(row => absoluteOf.get(row.file)).filter(Boolean)),
            ...(blastResult.account && { account: blastResult.account }),
            treeAccount: blastResult.treeAccount,
            summary: {
                totalAffected: namesForCoverage.size,
                totalTestFiles: results.length,
                totalTests: confirmedTests.size,
                // A file among them holds tests that are not listed: the
                // total is a lower bound.
                ...(results.some(row => row.moreTests) && { moreTests: true }),
                ...(conditionalTests.size > 0 && { conditionalTests: conditionalTests.size }),
                supportFiles: results.filter(row => row.role === 'support').length,
                staticallyLinkedFunctions: linkedSet.size,
                notStaticallyLinkedCount: notStaticallyLinked.length,
                possiblyAffected: possiblyProduction.length,
                possiblyAffectedTests: possibleResults.length,
                unverifiedEdges: blastResult.summary ? blastResult.summary.unverifiedEdges : 0,
            },
            notStaticallyLinked,
            warnings: blastResult.warnings,
        };
    } finally { index._endOp(); }
}

module.exports = { trace, blast, reverseTrace, affectedTests };
