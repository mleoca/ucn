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
    if (!root) return result;
    const groups = new Map();
    const key = (name, line, column) => go ? `${name}:${line}:${column}` : `${name}:${line}`;
    for (const call of calls) {
        if (!call.isConstructor || call.receiver && (go || call.receiver !== 'self') ||
            call.callSite || Number.isInteger(call.callStart)) continue;
        const id = key(call.receiver ? 'self::' + call.name : call.name, call.line, call.column);
        if (!groups.has(id)) groups.set(id, { records: [], nodes: [] });
        groups.get(id).records.push(call);
    }
    for (const node of root.descendantsOfType(go ? 'composite_literal' : 'struct_expression')) {
        const name = field(node, go ? 'type' : 'name');
        const localPath = !go && name?.type === 'scoped_type_identifier' && field(name, 'path')?.type === 'self';
        if (node.hasError || !localPath && name?.type !== 'type_identifier' || name.text === 'Self') continue;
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

// Look for a concrete risk in a changed initializer of a directly
// declared, same-file struct. Never infer that a good field name or
// a missing project declaration establishes value compatibility.
function fieldRisk(index, definition, record, node, written) {
    let touched = false;
    for (let line = node.startPosition.row + 1; line <= node.endPosition.row + 1; line++) {
        if (written.has(line)) { touched = true; break; }
    }
    if (!touched) return false;
    const matches = (index.symbols.get(record.name) || []).filter(d =>
        d.file === definition.file && d.type === 'struct' && d.sourceSpan);
    if (matches.length !== 1) return false;
    const { start, end } = matches[0].sourceSpan;
    const decl = node.tree.rootNode.namedDescendantForIndex(start, end - 1);
    const go = node.type === 'composite_literal';
    const type = go ? decl.namedChildren.find(n => n.type === 'type_spec' &&
        field(n, 'name')?.text === record.name) : decl;
    if (field(type, 'name')?.text !== record.name || field(type, 'type_parameters')) return false;
    const fields = go ? field(type, 'type')?.firstNamedChild : field(type, 'body');
    if (fields?.type !== 'field_declaration_list') return false;
    const names = new Map();
    for (const item of fields.namedChildren) {
        if (item.type === 'comment' || item.type === 'line_comment' || item.type === 'block_comment') continue;
        if (item.type !== 'field_declaration') return false;
        const t = field(item, 'type');
        if (go && !field(item, 'name') && t?.type === 'type_identifier') names.set(t.text, t);
        else if (!field(item, 'name')) return false;
        for (const name of item.childrenForFieldName('name')) names.set(name.text, t);
    }
    const body = field(node, 'body');
    if (!body) return false;
    const args = body.namedChildren.filter(n => !['comment', 'line_comment', 'block_comment'].includes(n.type));
    if (go && args.some(n => n.type === 'literal_element')) {
        return args.length !== names.size || args.some(n => n.type !== 'literal_element');
    }
    let rest = false;
    for (const item of args) {
        if (item.type === 'base_field_initializer') { rest = true; continue; }
        const name = go ? field(item, 'key')?.firstNamedChild :
            item.type === 'shorthand_field_initializer' ? item.firstNamedChild : field(item, 'field');
        if (!name) return false;
        const type = names.get(name.text);
        if (!type || !names.delete(name.text)) return true;
        const value = go ? field(item, 'value')?.firstNamedChild : field(item, 'value');
        if (value && ['true', 'false', 'boolean_literal'].includes(value.type) &&
            (go ? type.type === 'type_identifier' && require('./go-missing-member').primitive.has(type.text)
                : type.type === 'primitive_type') && type.text !== 'bool') return true;
    }
    return !go && !rest && names.size > 0;
}

module.exports = { locate, fieldRisk };
