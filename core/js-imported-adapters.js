'use strict';

const path = require('path');
const { langTraits, getParser, safeParse } = require('../languages');
const { declaredAdapters } = require('../languages/javascript');
const { indexedContent } = require('./source-memo');

// Only the positions are a property of the raw, persisted caller. A
// provider-only edit must invalidate any decision made from the export.
const positions = new WeakMap();

// A named export or a default must refer to a single, local class.
// Re-exports, dynamic properties, type-only declarations and replacement
// writes cannot positively identify a method.
function exportedAdapters(index, target) {
    const entry = index.files.get(target);
    const result = new Map();
    if (langTraits(entry?.language)?.nameReferenceFamily !== 'js' || !index._readFile ||
        !entry.symbols?.some(s => s.type === 'method' && ['call', 'apply', 'bind'].includes(s.name))) return result;
    let content;
    try { content = index._readFile(target); } catch { return result; }
    if (!indexedContent(index, target, entry, content)) return result;
    const tree = index._getParsedTree?.(target, content, entry.language) ||
        safeParse(getParser(entry.language), content);
    if (!tree) return result;
    const methods = declaredAdapters(tree);
    for (const exp of entry.exportDetails || []) {
        if (exp.isTypeExport) continue;
        const name = exp.type === 'default' ? 'default' : exp.alias || exp.name;
        const local = !exp.source && (exp.type === 'named' || exp.type === 'default');
        result.set(name, local && !result.has(name) ? methods.get(exp.name) : null);
    }
    return result;
}

function withImportedAdapters(index, entry, calls) {
    let sites = positions.get(calls);
    if (!sites) {
        sites = [];
        for (let i = 0; i < calls.length; i++) if (calls[i].adapterCandidate) sites.push(i);
        positions.set(calls, sites);
    }
    if (!sites.length) return calls;
    const memo = index._opMemo?.('importedAdapterCalls');
    if (memo?.has(calls)) return memo.get(calls);
    const proofs = index._opMemo?.('importedAdapterClasses') || new Map();
    const result = [];
    let start = 0;
    for (const i of sites) {
        const { source, name, method } = calls[i].adapterCandidate;
        const rel = entry.moduleResolved?.[source];
        if (typeof rel !== 'string') continue;
        if (!proofs.has(rel)) proofs.set(rel, exportedAdapters(index, path.join(index.root, rel)));
        if (!proofs.get(rel).get(name)?.has(method.name)) continue;
        for (; start < i; start++) result.push(calls[start]);
        result.push(method);
        // Keep a bare construction in new X().method(), replace the
        // alternative adapter invocation in x.method().
        if (calls[i].boundCall) start++;
    }
    if (result.length) for (; start < calls.length; start++) result.push(calls[start]);
    const projected = result.length ? result : calls;
    memo?.set(calls, projected);
    return projected;
}

module.exports = { withImportedAdapters };
