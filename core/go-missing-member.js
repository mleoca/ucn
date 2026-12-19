'use strict';

const { sameNode } = require('../languages/utils');
const field = (node, key) => node?.childForFieldName(key);
const name = node => field(node, 'name')?.text;
const single = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;
const simple = type => type?.type === 'type_identifier' ? type.text : null;
const direct = type => simple(type?.type === 'pointer_type' ? single(type) : type);
const primitive = new Set(['string', 'bool', 'int', 'int8', 'int16', 'int32', 'int64',
    'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'float32', 'float64', 'byte', 'rune']);

function receiver(fn) {
    const param = single(field(fn, 'receiver'));
    if (param?.type !== 'parameter_declaration' || param.childCount !== 2) return;
    const type = direct(field(param, 'type')), id = name(param);
    if (type && id && id !== '_') return { type, id };
}

// Reject any intervening declaration, including a nested parameter or a
// local type, instead of guessing at its scope. Selectors and arguments
// cannot introduce another binding of the receiver name.
function sameReceiver(fn, id, site) {
    return fn.descendantsOfType(['identifier', 'type_identifier']).every(n =>
        n.startIndex >= site.startIndex || n.text !== id ||
        sameNode(n, field(single(field(fn, 'receiver')), 'name')) ||
        (n.parent.type === 'selector_expression' && sameNode(n, field(n.parent, 'operand'))) ||
        n.parent.type === 'argument_list');
}

function struct(root, type) {
    const specs = root.namedChildren.filter(n => n.type === 'type_declaration')
        .flatMap(n => n.namedChildren).filter(n => n.type === 'type_spec' && name(n) === type);
    if (specs.length !== 1 || field(specs[0], 'type_parameters')) return;
    const record = field(specs[0], 'type');
    if (record?.type === 'struct_type') return record;
}

function fields(record) {
    return record?.namedChildren.find(n => n.type === 'field_declaration_list')?.namedChildren
        .filter(n => n.type === 'field_declaration') || [];
}

function members(record, key) {
    return fields(record).filter(n => name(n) ? n.childrenForFieldName('name').some(t => t.text === key)
        : simple(field(n, 'type')) === key);
}

function ungroup(node) {
    while (node?.type === 'parenthesized_expression') node = single(node);
    return node;
}

// These are unnamed types. A named slice, map or channel may have
// methods, so this check must use the field's own type node.
const unnamed = new Set(['array_type', 'slice_type', 'map_type', 'channel_type']);
const builtins = new Set([...primitive, 'complex64', 'complex128', 'any', 'error']);

// A newly written r.field.method() can have no candidate at all. For a
// direct field of the receiver's local struct, a builtin or a local struct
// without promoted members is enough to flag a missing method for review.
// Leave external types, aliases, generic records and function fields alone.
function missingGoMember(index, call, key) {
    const method = field(call, 'function'), member = ungroup(field(method, 'operand'));
    const base = ungroup(field(member, 'operand'));
    if (method?.type !== 'selector_expression' || field(method, 'field')?.text !== key ||
        member?.type !== 'selector_expression' || base?.type !== 'identifier') return false;
    let fn = call.parent;
    // A closure can capture the method receiver. sameReceiver also rules
    // out parameters and intervening local bindings inside that closure.
    while (fn && fn.type !== 'method_declaration') fn = fn.parent;
    if (fn?.type !== 'method_declaration' || fn.parent.hasError || fn.parent.endIndex > 256 * 1024 ||
        fn.endIndex - fn.startIndex > 16384) return false;
    const owner = receiver(fn);
    if (!owner || base.text !== owner.id || !sameReceiver(fn, owner.id, base)) return false;
    const directFields = members(struct(fn.parent, owner.type), field(member, 'field').text);
    if (directFields.length !== 1) return false;
    const declaration = field(directFields[0], 'type');
    if (unnamed.has(declaration?.type) ||
        (declaration?.type === 'interface_type' && !declaration.namedChildCount)) return true;
    const type = direct(declaration);
    if (!type) return false;
    if (builtins.has(type) && !index.symbols.has(type)) return type !== 'error' || key !== 'Error';
    const record = struct(fn.parent, type);
    return !!record && !index.symbols.has(key) && fields(record).every(n => name(n)) &&
        !members(record, key).length;
}

module.exports = { missingGoMember, receiver, sameReceiver, struct, members, primitive };
