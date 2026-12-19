'use strict';

// A declaration and its call sites may move together. Read the two
// complete source trees, including the receiver declarations, before
// discharging any of the enclosing function's outgoing calls (fix #714).
const { receiver, sameReceiver, struct, members, primitive } = require('./go-missing-member');
const { sameNode } = require('../languages/utils');
const field = (node, key) => node?.childForFieldName(key);
const name = node => field(node, 'name')?.text;
const single = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;
const simple = type => type?.type === 'type_identifier' ? type.text : null;
const unique = list => list.length === 1 ? list[0] : null;
const predeclared = new Set([...primitive, ...('any comparable complex64 complex128 error true false iota nil ' +
    'append cap clear close complex copy delete imag len make max min new panic print println real recover init _').split(' ')]);
// A new zero-argument method can trigger a go vet stdmethods diagnostic
// even when no source refers to the interface. Include protocols whose
// correct method takes arguments, since the *missing* arguments matter.
// String and Error also affect implicit formatting and error handling.
const protocolNames = new Set(['String', 'Error', 'Is', 'As', 'Unwrap', 'GobDecode', 'GobEncode',
    'MarshalJSON', 'MarshalXML', 'UnmarshalJSON', 'UnmarshalXML', 'ReadByte', 'ReadRune',
    'UnreadByte', 'UnreadRune', 'WriteByte']);

// The only edits in this owner are the specified identifier changes.
function substitutions(a, b, kind, accept) {
    const left = a.descendantsOfType(kind), right = b.descendantsOfType(kind);
    if (left.length !== right.length) return false;
    const was = a.text, now = b.text;
    let x = 0, y = 0, matches = 0;
    for (let i = 0; i < left.length; i++) {
        const l = left[i], r = right[i];
        if (l.text === r.text) continue;
        if (++matches > 32 || was.slice(x, l.startIndex - a.startIndex) !== now.slice(y, r.startIndex - b.startIndex) ||
            !accept(l, r)) return false;
        x = l.endIndex - a.startIndex;
        y = r.endIndex - b.startIndex;
    }
    return x > 0 && was.slice(x) === now.slice(y);
}

function constantRead(n) {
    return n.parent.type === 'argument_list' ||
        (n.parent.type === 'index_expression' && sameNode(field(n.parent, 'index'), n));
}

function constant(fn, key) {
    // Declining all other appearances, including local bindings, avoids
    // conflating a use of the package constant and a shadow in a closure.
    if (predeclared.has(key) || fn.descendantsOfType(['identifier', 'type_identifier'])
        .some(n => n.text === key && !constantRead(n))) return;
    const decl = unique(fn.parent.namedChildren.filter(n => n.type === 'const_declaration')
        .flatMap(n => n.namedChildren).filter(n => n.type === 'const_spec' && name(n) === key));
    const value = single(field(decl, 'value'));
    if (decl?.childCount === 3 && ['interpreted_string_literal', 'raw_string_literal'].includes(value?.type)) {
        return value.text;
    }
}

function sameConstants(index, a, b) {
    return substitutions(a, b, 'identifier', (l, r) => {
        if (!constantRead(l) || !constantRead(r) || index.symbols.get(r.text)?.length !== 1) return false;
        const value = constant(a, l.text);
        return value && value === constant(b, r.text) &&
            (constant(b, l.text) || !b.descendantsOfType('identifier').some(n => n.text === l.text));
    });
}

function localMethod(root, type, key) {
    const fn = unique(root.namedChildren.filter(n => n.type === 'method_declaration' &&
        name(n) === key && receiver(n)?.type === type));
    if (fn && key !== '_' && !members(struct(root, type), key).length &&
        field(fn, 'parameters').text === '()' && field(fn, 'body')) return fn;
}

function directCall(n, id) {
    const member = n.parent, call = member.parent, base = field(member, 'operand');
    return member.type === 'selector_expression' && call.type === 'call_expression' &&
        sameNode(field(call, 'function'), member) && field(call, 'arguments').text === '()' &&
        base?.type === 'identifier' && base.text === id;
}

// Removing an exported method could break an imported interface without
// a spelling of its name in the project. Limit a rename to a previously
// private method. A remaining field token can be an implicit interface
// obligation, a promoted method, a method value or a call in another file.
function freshRename(index, file, a, b, type, from, to) {
    const memo = index._opMemo?.('goPrivateMethodRename', () => new Map());
    const key = JSON.stringify([file, type, from, to]);
    if (memo?.has(key)) return memo.get(key);
    const safe = privateRename(index, file, a, b, type, from, to);
    memo?.set(key, safe);
    return safe;
}

// Newly introduced methods can hide a promoted method, or collide with
// another embedded field's method even if the name is never called here.
function embedded(root, type) {
    return root.descendantsOfType(['field_declaration', 'type_alias']).some(n =>
        (n.type === 'type_alias' || !name(n)) && n.descendantsOfType('type_identifier').some(t => t.text === type));
}

function privateRename(index, file, a, b, type, from, to) {
    if (from[0] < 'a' || from[0] > 'z' || protocolNames.has(to) ||
        index.symbols.has(from) || index.symbols.get(to)?.length !== 1 || index.files.size > 80 ||
        embedded(b.parent, type) || struct(b.parent, type).descendantsOfType('field_declaration').some(n => !name(n)) ||
        a.parent.descendantsOfType('field_identifier').some(n => n.text === to) ||
        b.parent.descendantsOfType('field_identifier').some(n => n.text === from)) return false;
    const source = require('./source-universe').universe(index);
    if (source.opaque.length || source.textOnly.length) return false;
    let bytes = 0;
    for (const [path, entry] of index.files) {
        if (path === file || entry.language !== index.files.get(file)?.language) continue;
        try {
            const src = index._readFile(path);
            if ((bytes += src.length) > 1024 * 1024) return false;
            if (!src.includes(from) && !src.includes(to) && !src.includes(type)) continue;
            const root = index._getParsedTree(path, src, entry.language)?.rootNode;
            if (!root || root.hasError || embedded(root, type) || root.descendantsOfType('field_identifier')
                .some(n => n.text === from || n.text === to)) return false;
        } catch { return false; }
    }
    return true;
}

function sameResult(index, file, a, b, owner) {
    return substitutions(a, b, 'field_identifier', (l, r) => {
        if (!directCall(l, owner.id) || !directCall(r, owner.id) || !sameReceiver(b, owner.id, r)) return false;
        const prior = localMethod(a.parent, owner.type, l.text);
        const target = localMethod(b.parent, owner.type, r.text);
        const result = simple(field(prior, 'result'));
        if (!primitive.has(result) || result !== simple(field(target, 'result'))) return false;
        // The target's declaration, including its body, already existed
        // under this name or the old one. A new implementation is outside
        // this proof even if its written result type looks compatible.
        let old = localMethod(a.parent, owner.type, r.text);
        if (!old) {
            if (!freshRename(index, file, a, b, owner.type, l.text, r.text)) return false;
            old = prior;
        } else if (localMethod(b.parent, owner.type, l.text)?.text !== prior.text) return false;
        const withoutName = f => f.text.slice(0, field(f, 'name').startIndex - f.startIndex) +
            f.text.slice(field(f, 'name').endIndex - f.startIndex);
        return withoutName(old) === withoutName(target);
    });
}

// Replacing the complete body must not drop the last use of a package.
// Accept a selector on the receiver or a local declared in this block.
// A qualified type must still occur in the delegate.
function keptImports(fn, id, target) {
    if (!fn.parent.descendantsOfType('import_spec').length) return true;
    const locals = new Set([id]);
    const types = new Set(target.descendantsOfType('qualified_type').map(t => t.text));
    for (const stmt of field(fn, 'body').namedChildren) {
        if (stmt.descendantsOfType('qualified_type').some(t => !types.has(t.text))) return false;
        for (const n of stmt.descendantsOfType('selector_expression')) {
            const base = field(n, 'operand');
            if (base.type === 'identifier' && !locals.has(base.text)) return false;
        }
        const local = single(field(stmt, 'left'));
        if (stmt.type === 'short_var_declaration' && local?.type === 'identifier') locals.add(local.text);
    }
    return true;
}

// A wrapper may delegate to a method of an embedded local struct. The
// embedded name must be a direct field, and the method must belong to
// that field itself: a promoted name or an interface is insufficient.
function delegates(index, a, b, owner, record) {
    const old = field(a, 'body'), body = field(b, 'body');
    const first = body.firstNamedChild, call = single(first), callee = field(call, 'function');
    const member = field(callee, 'operand'), nested = field(member, 'field')?.text;
    if (field(b, 'result') || field(b, 'parameters').text !== '()' || first?.type !== 'expression_statement' ||
        call?.type !== 'call_expression' || field(call, 'arguments').text !== '()' ||
        callee?.type !== 'selector_expression' || member?.type !== 'selector_expression' ||
        field(member, 'operand')?.type !== 'identifier' || field(member, 'operand').text !== owner.id ||
        !struct(b.parent, nested)) return false;
    const embedded = unique(members(record, nested));
    if (!embedded || name(embedded)) return false;
    const key = field(callee, 'field').text;
    const target = localMethod(b.parent, nested, key);
    if (!target || field(target, 'result')) return false;
    if (localMethod(a.parent, nested, key)?.text !== target.text &&
        (key[0] < 'a' || key[0] > 'z' || index.symbols.get(key)?.length !== 1)) return false;
    if (body.namedChildCount === 1) return keptImports(a, owner.id, target);
    // The remainder must be byte-identical. Removing the first statement
    // cannot remove a local declaration or leave an import unused.
    const assignment = old.firstNamedChild, left = single(field(assignment, 'left')), base = field(left, 'operand');
    return assignment?.type === 'assignment_statement' && left?.type === 'selector_expression' &&
        base?.type === 'identifier' && base.text === owner.id && ['true', 'false'].includes(single(field(assignment, 'right'))?.type) &&
        old.text.slice(assignment.endIndex - old.startIndex) === body.text.slice(first.endIndex - body.startIndex);
}

function localEdit(index, file, a, b) {
    const pkg = root => root.namedChildren.find(n => n.type === 'package_clause')?.text;
    if (!index?.files?.has(file) || !pkg(a.parent) || pkg(a.parent) !== pkg(b.parent) ||
        b.parent.descendantsOfType('import_spec').some(s => name(s) === '.')) return false;
    const owner = receiver(b);
    if (owner) {
        const record = struct(b.parent, owner.type);
        if (record && record.text === struct(a.parent, owner.type)?.text &&
            (sameResult(index, file, a, b, owner) || delegates(index, a, b, owner, record))) return true;
    }
    return sameConstants(index, a, b);
}

module.exports = { localEdit };
