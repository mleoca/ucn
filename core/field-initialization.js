'use strict';

// TypeScript checks an uninitialized instance field at its declaration.
// A constructor edit can lose its assignment without touching that line.
const { CALLABLE_NODES } = require('./ast-analysis');

const EXEMPT = new Set(['static', 'declare', 'abstract', '?', '!']);
const STRAIGHT = new Set(['statement_block', 'expression_statement', 'parenthesized_expression',
    'assignment_expression', 'sequence_expression']);

// Only inspect the field's own type. An undefined return type inside a
// callback or element type inside an array does not exempt the field.
// The compiler also checks fields whose written type is void (TS2564).
function allowsUndefined(type) {
    if (type.type === 'predefined_type') return type.text === 'any' || type.text === 'unknown';
    if (type.type === 'literal_type') return type.namedChildren.some(child => child.type === 'undefined');
    return ['type_annotation', 'parenthesized_type', 'union_type'].includes(type.type) &&
        type.namedChildren.some(allowsUndefined);
}

function unparen(node) {
    while (node?.type === 'parenthesized_expression') {
        node = node.namedChildren.find(child => child.type !== 'comment');
    }
    return node;
}

function assignedMember(left) {
    const target = unparen(left);
    if (unparen(target?.childForFieldName('object'))?.type !== 'this') return null;
    if (target.type === 'member_expression') return target.childForFieldName('property')?.text;
    const key = target.childForFieldName('index');
    // this['size'] writes size. A string '#size' never writes a private field.
    const literal = key?.type === 'string' && key.namedChildCount === 1 ? key.namedChild(0) : null;
    return literal?.type === 'string_fragment' && !literal.text.startsWith('#') ? literal.text : null;
}

function fieldInitializers(node, traits) {
    if (!traits?.bindingCallInterface || node?.type !== 'method_definition' ||
        node.parent?.type !== 'class_body' || node.childForFieldName('name')?.text !== 'constructor' ||
        node.children.some(child => child.type === 'static')) return [];
    const body = node.childForFieldName('body');
    if (!body) return [];
    const fields = new Map();
    for (const field of node.parent.namedChildren) {
        if (field.type !== 'public_field_definition' || field.childForFieldName('value')) continue;
        const key = field.childForFieldName('name');
        const type = field.childForFieldName('type');
        if (!type || allowsUndefined(type) || field.children.some(child => EXEMPT.has(child.type)) ||
            !['property_identifier', 'private_property_identifier'].includes(key?.type)) continue;
        fields.set(key.text, { name: key.text, line: key.startPosition.row + 1, writes: 0, direct: false });
    }
    if (!fields.size) return [];

    // A write in a callback or another class cannot replace the constructor's
    // own write. Track straight-line writes separately from conditional ones.
    const visit = (current, direct) => {
        if (CALLABLE_NODES.has(current.type) || current.type === 'class_body') return;
        if (current.type === 'assignment_expression' || (current.type === 'augmented_assignment_expression' &&
            current.children.some(child => child.type === '??=' || child.type === '||='))) {
            const field = fields.get(assignedMember(current.childForFieldName('left')));
            if (field) {
                field.writes++;
                if (direct) field.direct = true;
            }
        }
        const straight = direct && STRAIGHT.has(current.type);
        for (const child of current.namedChildren) visit(child, straight);
    };
    visit(body, true);
    return [...fields.values()];
}

/** Report lost evidence for review. Remaining writes do not prove all paths initialize the field. */
function changedFieldInitializers(before, after) {
    if (!before?.length || !after?.length) return [];
    const previous = new Map(before.map(field => [field.name, field]));
    const changes = [];
    for (const { name, line, writes, direct } of after) {
        const old = previous.get(name);
        if (old && !direct && (old.direct || old.writes > writes)) {
            changes.push({ reason: 'field-initialization-removed', name, line });
        }
    }
    return changes;
}

module.exports = { fieldInitializers, changedFieldInitializers };
