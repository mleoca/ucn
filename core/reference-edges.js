'use strict';

/**
 * Reference edges of the tree commands and of a symbol's callee list.
 *
 * A site that hands a function over as a value (a callback argument, a
 * listener, a stored function) does not invoke it; the consumer may. An edge
 * keeps such sites and says which of them they are: the walk continues
 * through them, and no count calls them invocations.
 */

const { callableReferenceUse, getCachedCalls } = require('./callers');
const { occurrenceIdentity } = require('./provenance-facts');

const useOf = (site, referenceUse) => ({
    line: site.line, referenceUse, ...(site.referenceConsumer && { referenceConsumer: site.referenceConsumer }),
});

/** Caller sites of one node: the reference ones, in the order given. */
function callerReferenceUses(sites) {
    return sites.filter(site => site.referenceUse).map(site => useOf(site, site.referenceUse));
}

// A site is identified by what its record carries: a span start, else a
// column, else its line alone. The record of a site carries the same.
const positionOf = site => Number.isInteger(site.start) ? `s${site.start}`
    : Number.isInteger(site.column) ? `c${site.column}` : 'n';

/**
 * The reference sites of each confirmed callee of `def`.
 *
 * A callee site names its call record by position. It is a reference when
 * every record at that position is one, or, where records share a position,
 * when every record there that spells the callee is one. Anything else stays
 * an invocation.
 *
 * @returns {{ edges: Map<object, {referenceSites: number, referenceUses: object[]}>, siteCount: number }}
 */
function calleeReferenceEdges(index, def, callees) {
    const edges = new Map();
    const none = { edges, siteCount: 0 };
    if (!callees?.some(callee => callee.siteProvenance?.length)) return none;
    const cached = getCachedCalls(index, def.file);
    const records = Array.isArray(cached) ? cached : cached?.calls;
    if (!records?.length) return none;
    // Every site of a callee lies inside the definition that holds it.
    const byPosition = new Map();
    for (const record of records) {
        if (record.line < def.startLine || record.line > def.endLine) continue;
        const key = `${record.line}:${positionOf(occurrenceIdentity('', record))}`;
        if (!byPosition.has(key)) byPosition.set(key, []);
        byPosition.get(key).push(record);
    }
    const referenceSites = new Set();
    for (const callee of callees) {
        const uses = [];
        for (const site of callee.siteProvenance || []) {
            const here = byPosition.get(`${site.line}:${positionOf(site)}`) || [];
            const named = here.filter(record => record.name === callee.name || record.resolvedName === callee.name);
            const decisive = here.every(callableReferenceUse) ? here : named;
            if (!decisive.length || !decisive.every(callableReferenceUse)) continue;
            const record = named.find(callableReferenceUse) || decisive[0];
            uses.push(useOf(record, callableReferenceUse(record)));
            referenceSites.add(site.siteId ?? `${site.line}:${positionOf(site)}`);
        }
        if (uses.length) edges.set(callee, { referenceSites: uses.length, referenceUses: uses });
    }
    return { edges, siteCount: referenceSites.size };
}

module.exports = { calleeReferenceEdges, callerReferenceUses };
