'use strict';

const { langTraits } = require('../languages');
const field = (node, key) => node?.childForFieldName(key);

// Composite literals have no argument list. Go records the name column,
// Rust records only a line. Recover their full spans without changing
// persisted records or treating a field initializer as a positional call.
function locations(index, file, calls) {
    const language = index.files.get(file).language;
    const syntax = langTraits(language)?.callExpressionSyntax;
    const go = syntax === 'go';
    const result = new Map();
    if (!go && syntax !== 'rust') return result;
    const source = index._readFile(file);
    if (!source || source.length > 512 * 1024) return result;
    const root = index._getParsedTree(file, source, language)?.rootNode;
    if (!root || root.hasError) return result;
    const groups = new Map();
    const key = (name, line, column) => go ? `${name}:${line}:${column}` : `${name}:${line}`;
    for (const call of calls) {
        if (!call.isConstructor || call.receiver || call.callSite || Number.isInteger(call.callStart)) continue;
        const id = key(call.name, call.line, call.column);
        if (!groups.has(id)) groups.set(id, { records: [], nodes: [] });
        groups.get(id).records.push(call);
    }
    for (const node of root.descendantsOfType(go ? 'composite_literal' : 'struct_expression')) {
        const name = field(node, go ? 'type' : 'name');
        if (name?.type !== 'type_identifier' || name.text === 'Self') continue;
        const { row, column } = name.startPosition;
        groups.get(key(name.text, row + 1, column))?.nodes.push(node);
    }
    // Both traversals are in source order. Self, qualified names, macros
    // and partial ranges must never stand in for another occurrence.
    for (const { records, nodes } of groups.values()) {
        if (records.length !== nodes.length) continue;
        records.forEach((record, i) => result.set(record, nodes[i]));
    }
    return result;
}

function locate(index, data, file, record) {
    if (!data.constructions) data.constructions = locations(index, file, data.calls);
    return data.constructions.get(record);
}

module.exports = { locate };
