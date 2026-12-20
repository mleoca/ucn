'use strict';

const path = require('path');
const { langTraits, getParser, safeParse } = require('../languages');
const { declaredAdapters, adapterEscapes } = require('../languages/javascript');
const { indexedContent } = require('./source-memo');

// Only the positions are a property of the raw, persisted caller. A
// provider-only edit must invalidate any decision made from the export.
const positions = new WeakMap();

// Cache compact syntax facts only, never AST nodes, resolved paths or
// decisions about other modules. A sibling edit changes its own facts.
const syntax = new WeakMap();

function sourceFacts(index, file, entry, provider) {
    let code;
    try { code = index._readFile(file); } catch { return null; }
    if (!indexedContent(index, file, entry, code)) return null;
    let known = syntax.get(entry);
    if (!known || known.hash !== entry.hash) {
        known = { hash: entry.hash };
        syntax.set(entry, known);
    }
    const key = provider ? 'slots' : 'escapes';
    if (known[key] !== undefined) return known[key];
    const embedded = langTraits(entry.language)?.embeddedSyntax;
    const tree = embedded
        ? safeParse(getParser(embedded.language), embedded.source(code, getParser(entry.language)))
        : index._getParsedTree?.(file, code, entry.language) || safeParse(getParser(entry.language), code);
    if (!tree) return null;
    if (provider) known.slots = declaredAdapters(tree);
    else {
        const names = adapterEscapes(tree);
        known.escapes = names && new Set((entry.importBindings || []).map(b => b.alias || b.name)
            .filter(name => names.has(name)));
    }
    return known[key];
}

// A launcher may load both the provider and its consumer through
// expressions. Neither edge will exist in the static graph. Withhold
// this narrow proof even when that launcher appears disconnected.
function unknownLoad(index) {
    for (const entry of index.files.values()) {
        if (entry.dynamicImports && langTraits(entry.language)?.nameReferenceFamily === 'js') return true;
    }
    return false;
}

// One importer can expose several different classes. Group by resolved
// module, then by exported spelling. A namespace escape, a dynamic load or
// a wildcard re-export can expose every constructor from that module.
function consumerEscapes(index, file) {
    const entry = index.files.get(file);
    if (langTraits(entry?.language)?.nameReferenceFamily !== 'js') return null;
    const escaped = sourceFacts(index, file, entry, false);
    if (!escaped) return null;
    const unsafe = new Map();
    const add = (specifier, name) => {
        const rel = entry.moduleResolved?.[specifier];
        if (!rel) return;
        if (!unsafe.has(rel)) unsafe.set(rel, new Set());
        unsafe.get(rel).add(name);
    };
    for (const imp of entry.importDetails || []) {
        if (imp.type === 'dynamic' || imp.type === 'require') add(imp.module, null);
    }
    for (const exp of entry.exportDetails || []) {
        if (exp.source && !exp.isTypeExport) add(exp.source, exp.name === '*' ? null : exp.name);
    }
    for (const b of entry.importBindings || []) {
        if (!escaped.has(b.alias || b.name)) continue;
        add(b.module, b.kind === 'default' ? 'default' : b.kind === 'named' ? b.name : null);
    }
    return unsafe;
}

// A named export or a default must refer to a single, local class.
// Re-exports, dynamic properties, type-only declarations and replacement
// writes cannot positively identify a method.
function exportedAdapters(index, target, consumers) {
    const entry = index.files.get(target);
    const result = new Map();
    if (langTraits(entry?.language)?.nameReferenceFamily !== 'js' || !index._readFile ||
        !entry.symbols?.some(s => s.type === 'method' && ['call', 'apply', 'bind'].includes(s.name))) return result;
    const methods = new Map(sourceFacts(index, target, entry, true));
    if (!methods.size) return result;
    const aliases = new Map();
    for (const exp of entry.exportDetails || []) {
        if (exp.isTypeExport || exp.namespaceMember) continue;
        const name = exp.type === 'default' ? 'default' : exp.alias || exp.name;
        const local = !exp.source && (exp.type === 'named' || exp.type === 'default');
        aliases.set(name, local && !aliases.has(name) ? exp.name : null);
    }
    // A write in a sibling importer can change dispatch here. Demote
    // every spelling of the same class, including aliases of aliases.
    for (const file of index.exportGraph?.get(target) || []) {
        if (!consumers.has(file)) consumers.set(file, consumerEscapes(index, file));
        const unsafe = consumers.get(file);
        if (!unsafe) return result;
        for (const name of unsafe.get(entry.relativePath) || []) {
            if (name === null) return result;
            methods.delete(aliases.get(name));
        }
    }
    for (const [name, owner] of aliases) if (methods.has(owner)) result.set(name, methods.get(owner));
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
    const dynamic = index._opMemo?.('importedAdapterLoads', () => ({ unknown: unknownLoad(index) }));
    if (dynamic?.unknown ?? unknownLoad(index)) return calls;
    const proofs = index._opMemo?.('importedAdapterClasses') || new Map();
    const consumers = index._opMemo?.('importedAdapterConsumers') || new Map();
    const result = [];
    let start = 0;
    for (const i of sites) {
        const { source, name, method } = calls[i].adapterCandidate;
        const rel = entry.moduleResolved?.[source];
        if (typeof rel !== 'string') continue;
        if (!proofs.has(rel)) proofs.set(rel, exportedAdapters(index, path.join(index.root, rel), consumers));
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
