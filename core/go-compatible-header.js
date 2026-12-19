'use strict';

const { universe } = require('./source-universe');
const { sameNode } = require('../languages/utils');
const field = (node, key) => node?.childForFieldName(key);
const name = node => field(node, 'name')?.text;
const primitive = new Set(['bool', 'string', 'int', 'int8', 'int16', 'int32', 'int64',
    'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'float32', 'float64', 'byte', 'rune']);
// Declaring even a true alias can rebind predeclared names in other
// files. Several of these names are not identifier nodes in the grammar.
const predeclared = new Set([...primitive, ...('any comparable complex64 complex128 error true false iota nil ' +
    'append cap clear close complex copy delete imag len make max min new panic print println real recover init').split(' ')]);
const ids = ['identifier', 'type_identifier', 'field_identifier', 'package_identifier'];
const single = n => n?.namedChildCount === 1 ? n.firstNamedChild : null;

// Compare the entire header, replacing only named, unqualified type nodes.
// A defined type with the same underlying representation is not an alias.
function aliasEdit(before, after, aliases) {
    if (!aliases.size || field(before, 'body').text !== field(after, 'body').text) return false;
    const end = field(after, 'body').startIndex;
    let header = after.text.slice(0, end - after.startIndex);
    for (const id of after.descendantsOfType('type_identifier').reverse()) {
        if (id.startIndex >= end || !aliases.has(id.text)) continue;
        if (!['parameter_declaration', 'variadic_parameter_declaration', 'function_declaration',
            'pointer_type', 'slice_type', 'channel_type'].includes(id.parent.type)) return false;
        header = header.slice(0, id.startIndex - after.startIndex) + aliases.get(id.text) +
            header.slice(id.endIndex - after.startIndex);
    }
    return before.text === header + field(after, 'body').text;
}

// A changed function type must not flow into a callback, an interface
// requirement, a method value, or a call with a different result context.
// Inspect every occurrence in a bounded project. With ambiguous scope,
// missing syntax or an unrecognized use leave the original check intact.
function onlyCalls(index, file, after, receive) {
    if (index.files.size > 80 || universe(index).opaque.length || universe(index).textOnly.length) return false;
    const arity = field(after, 'parameters').namedChildren.filter(p => p.type === 'parameter_declaration')
        .reduce((n, p) => n + p.namedChildren.filter(t => t.type === 'identifier').length, 0);
    const key = name(after);
    let count = 0, bytes = 0;
    for (const [path, entry] of index.files) {
        if (entry.language !== index.files.get(file)?.language) continue;
        let root;
        try {
            const src = index._readFile(path);
            if ((bytes += src.length) > 512 * 1024) return false;
            if (!receive && !src.includes(key)) continue;
            root = path === file ? after.parent : index._getParsedTree(path, src, entry.language)?.rootNode;
        } catch { return false; }
        if (!root || root.hasError || (receive && root.descendantsOfType('import_spec').length)) return false;
        for (const id of root.descendantsOfType(ids)) {
            if (id.text !== key || (path === file && sameNode(id, field(after, 'name')))) continue;
            const subject = id.parent.type === 'selector_expression' && sameNode(id, field(id.parent, 'field'))
                ? id.parent : id;
            const call = subject.parent;
            if (call.type !== 'call_expression' || !sameNode(field(call, 'function'), subject)) return false;
            if (field(call, 'arguments')?.namedChildCount !== arity) return false;
            if (receive && !(call.parent.type === 'unary_expression' && field(call.parent, 'operator')?.text === '<-')) return false;
            count++;
        }
    }
    return count > 0;
}

// A fresh variadic tail can be unused, or tested before taking an
// existing return path. Check integer comparisons using only that tail.
// Repeating a return outside its original scope could lose local bindings.
function tailBody(before, after, id) {
    if (before.text === after.text) return true;
    const [branch, ...rest] = after.namedChildren;
    if (branch?.type !== 'if_statement' || field(branch, 'initializer') || field(branch, 'alternative') ||
        rest.length !== before.namedChildCount || !rest.every((s, i) => s.text === before.namedChild(i).text)) return false;
    const ret = single(field(branch, 'consequence'));
    if (ret?.type !== 'return_statement') return false;
    const value = single(single(ret));
    if (value?.type !== 'call_expression' || field(value, 'arguments')?.namedChildCount !== 0 ||
        field(value, 'function')?.type !== 'identifier' || field(value, 'type_arguments')) return false;
    const callable = field(value, 'function').text;
    const param = field(before.parent, 'parameters').namedChildren.find(p => name(p) === callable);
    const sig = field(param, 'type');
    if (sig?.type !== 'function_type' || field(sig, 'parameters').namedChildCount ||
        !field(sig, 'result') || field(sig, 'result').text !== field(before.parent, 'result')?.text) return false;
    const small = n => n?.type === 'int_literal' && n.text.length <= 5 && String(Number(n.text)) === n.text;
    function comparison(node, depth, bound = 0) {
        if (depth > 8 || node?.type !== 'binary_expression') return false;
        const x = field(node, 'left'), y = field(node, 'right'), op = field(node, 'operator').text;
        if (op === '&&' || op === '||') {
            if (!comparison(x, depth + 1, bound)) return false;
            let limit = bound;
            if (op === '&&' && field(x, 'left')?.type === 'call_expression') {
                const rel = field(x, 'operator').text;
                if (['>', '>=', '=='].includes(rel)) limit = Number(field(x, 'right').text) + Number(rel === '>');
            }
            return comparison(y, depth + 1, limit);
        }
        if (!['<', '<=', '>', '>=', '==', '!='].includes(op) || !small(y)) return false;
        if (x.type === 'call_expression') return field(x, 'function').text === 'len' && !field(x, 'type_arguments') &&
            single(field(x, 'arguments'))?.text === id;
        return x.type === 'index_expression' && field(x, 'operand').text === id && small(field(x, 'index')) &&
            Number(field(x, 'index').text) < bound;
    }
    return comparison(field(branch, 'condition'), 0);
}

function compatibleHeader(index, before, after, file) {
    if (!file || !index.files.has(file) || before?.type !== after?.type ||
        !['function_declaration', 'method_declaration'].includes(after.type) ||
        [before, after].some(n => n.parent?.type !== 'source_file' || n.parent.hasError ||
            n.parent.endIndex > 128 * 1024 || field(n, 'type_parameters') || !field(n, 'body')) ||
        name(before) !== name(after) || name(after) === '_' ||
        field(before, 'receiver')?.text !== field(after, 'receiver')?.text ||
        after.parent.descendantsOfType('import_spec').some(s => field(s, 'name')?.text === '.')) return false;
    const outside = (fn, omit) => fn.parent.namedChildren.filter(n => !sameNode(n, fn) && !omit?.has(n.startIndex))
        .map(n => n.text);
    const prior = outside(before);
    const aliases = new Map(), added = new Set();
    for (const decl of after.parent.namedChildren) {
        const alias = single(decl);
        if (decl.type !== 'type_declaration' || alias?.type !== 'type_alias' || prior.includes(decl.text)) continue;
        const target = field(alias, 'type');
        if (target?.type !== 'type_identifier' || !primitive.has(target.text) || field(alias, 'type_parameters') ||
            aliases.has(name(alias)) || predeclared.has(name(alias)) || name(alias) === '_') return false;
        aliases.set(name(alias), target.text);
        added.add(decl.startIndex);
    }
    if (JSON.stringify(prior) !== JSON.stringify(outside(after, added))) return false;
    if (aliases.size) {
        if (before.parent.descendantsOfType(ids).some(n => aliases.has(n.text)) ||
            [...aliases.keys()].some(id => index.symbols.get(id)?.length !== 1)) return false;
        return aliasEdit(before, after, aliases);
    }
    const a = field(before, 'parameters'), b = field(after, 'parameters');
    const old = field(before, 'result'), next = field(after, 'result');
    if (old?.type === 'channel_type' && next?.type === 'channel_type' && a.text === b.text &&
        old.firstChild.type === 'chan' && old.childCount === 2 && next.firstChild.type === '<-' &&
        field(old, 'value').text === field(next, 'value').text &&
        field(before, 'body').text === field(after, 'body').text) {
        return onlyCalls(index, file, after, true);
    }
    if (after.type !== 'function_declaration' || old?.text !== next?.text ||
        b.namedChildCount !== a.namedChildCount + 1 || a.namedChildren.some((p, i) =>
            p.type !== 'parameter_declaration' || p.text !== b.namedChild(i).text)) return false;
    const tail = b.lastNamedChild, id = name(tail);
    if (tail.type !== 'variadic_parameter_declaration' || !id || id === '_' ||
        field(tail, 'type')?.text !== 'int' || name(after) === 'main' || name(after) === 'init' ||
        file.endsWith('_test.go') || predeclared.has(id) || index.symbols.has('len') || index.symbols.has('int') ||
        before.descendantsOfType(ids).some(n => [id, 'len'].includes(n.text))) return false;
    // File-local imports can hide predeclared names without a symbol
    // declaration. An unaliased import can also supply its package name.
    if (after.parent.descendantsOfType(['package_identifier', 'identifier']).some(n =>
        ['int', 'len'].includes(n.text) && ['import_spec', 'qualified_type', 'selector_expression'].includes(n.parent.type))) return false;
    return tailBody(field(before, 'body'), field(after, 'body'), id) && onlyCalls(index, file, after, false);
}

module.exports = { compatibleHeader };
