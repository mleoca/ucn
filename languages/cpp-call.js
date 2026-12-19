'use strict';

const { sameNode } = require('./utils');
const field = (node, name) => node?.childForFieldName(name);
const single = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;
const name = node => field(node, 'name')?.text;
const decimal = node => node?.type === 'number_literal' && /^(?:0|[1-9][0-9]*)$/.test(node.text) &&
    Number(node.text) <= 32767;
const constant = node => decimal(node) ? 'int' :
    node?.type === 'number_literal' && /^(?:0|[1-9][0-9]*)\.[0-9]+$/.test(node.text) &&
    node.text.length < 16 ? 'double' : null;
const returned = block => {
    const statement = single(block);
    return statement?.type === 'return_statement' ? single(statement) : null;
};

// A directive nested in a function can redefine an identifier outside it.
function preprocessed(root) {
    return root.descendantsOfType(['preproc_if', 'preproc_ifdef', 'preproc_def', 'preproc_function_def',
        'preproc_include', 'preproc_call']).length > 0;
}

// A typedef or unscoped enum used like a call has no parameter list.
// Resolve it where it is declared, checking both the conversion operand
// and its destination. Exclude includes, macros, overloads and user types.
function scalarConversion(caller, prior, next) {
    const root = caller.tree.rootNode;
    const declarator = field(caller, 'declarator');
    const result = field(caller, 'type');
    const value = returned(next);
    if (!sameNode(caller.parent, root) || declarator?.type !== 'function_declarator' ||
        field(declarator, 'parameters')?.namedChildCount !== 0 || !value ||
        field(declarator, 'declarator')?.type !== 'identifier' || root.descendantsOfType('operator_name').length ||
        result?.type !== 'primitive_type' || constant(returned(prior)) !== result.text ||
        root.namedChildren.some(n => !['type_definition', 'enum_specifier', 'function_definition'].includes(n.type))) return false;
    const condition = value.type === 'conditional_expression' ? field(value, 'condition') : null;
    const call = condition ? field(condition, 'left') : value;
    const operand = single(field(call, 'arguments'));
    const target = field(call, 'function');
    if (call?.type !== 'call_expression' || target?.type !== 'identifier' || !constant(operand)) return false;
    const declarations = root.namedChildren.filter(n => n.endIndex < caller.startIndex &&
        (n.type === 'type_definition' ? field(n, 'declarator')?.text : name(n)) === target.text);
    if (declarations.length !== 1 || root.descendantsOfType('identifier').some(n =>
        n.startIndex < caller.startIndex && n.text === target.text)) return false;
    const type = declarations[0];
    if (type.type === 'type_definition') {
        return !condition && type.namedChildCount === 2 && field(type, 'type')?.type === 'primitive_type' &&
            field(type, 'type').text === result.text && constant(operand) === result.text;
    }
    if (!condition || condition.type !== 'binary_expression' || !['==', '!='].includes(field(condition, 'operator')?.text) ||
        constant(field(value, 'consequence')) !== result.text || constant(field(value, 'alternative')) !== result.text ||
        type.type !== 'enum_specifier' || type.childCount !== 3 || !decimal(operand)) return false;
    const other = field(condition, 'right');
    const members = field(type, 'body')?.namedChildren;
    // Without explicit initializers the enumerator values are 0..size-1.
    return !!members && Number(operand.text) < members.length &&
        members.every(member => member.type === 'enumerator' && member.namedChildCount === 1) &&
        other?.type === 'identifier' && members.some(member => name(member) === other.text);
}

// An extra default does not preserve the *type* of a member function.
// Require a closed translation unit and account for every use, including
// references through a pointer, overload, derived class or using declaration.
function defaultedMember(index, before, after) {
    if (index.files.size !== 1 || after.parent?.type !== 'field_declaration_list') return false;
    const { textOnly, opaque } = require('../core/source-universe').universe(index);
    if (textOnly.length || opaque.length) return false;
    const owner = after.parent.parent;
    const root = after.tree.rootNode;
    const old = before.tree.rootNode;
    if (owner?.type !== 'struct_specifier' || !sameNode(owner.parent, root) || old.hasError || root.hasError ||
        Math.max(old.endIndex, root.endIndex) > 128 * 1024 ||
        root.namedChildren.some(n => !['function_definition', 'struct_specifier'].includes(n.type)) ||
        owner.namedChildCount !== 2 || field(after, 'type')?.type !== 'primitive_type' ||
        after.namedChildren.some(n => !['primitive_type', 'function_declarator', 'compound_statement'].includes(n.type) &&
            !(n.type === 'storage_class_specifier' && n.text === 'static'))) return false;
    const fn = field(after, 'declarator');
    const id = field(fn, 'declarator');
    const prior = field(field(before, 'declarator'), 'parameters');
    const params = field(fn, 'parameters');
    if (fn?.type !== 'function_declarator' || id?.type !== 'field_identifier' || !prior || !params ||
        params.namedChildCount <= prior.namedChildCount || params.startIndex !== prior.startIndex ||
        root.text.slice(0, params.startIndex - root.startIndex) !== old.text.slice(0, prior.startIndex - old.startIndex) ||
        root.text.slice(params.endIndex - root.startIndex) !== old.text.slice(prior.endIndex - old.startIndex)) return false;
    if (prior.children.some(child => !child.isNamed && !['(', ',', ')'].includes(child.type)) ||
        params.children.some(child => !child.isNamed && !['(', ',', ')'].includes(child.type)) ||
        preprocessed(root) || root.descendantsOfType(['template_declaration', 'using_declaration']).length) return false;
    const extras = new Set();
    for (const [i, parameter] of params.namedChildren.entries()) {
        const binding = field(parameter, 'declarator');
        if (binding?.type !== 'identifier' || field(parameter, 'type')?.type !== 'primitive_type') return false;
        if (i < prior.namedChildCount) {
            if (parameter.text !== prior.namedChild(i).text) return false;
        } else {
            if (parameter.type !== 'optional_parameter_declaration' || parameter.namedChildCount !== 3 ||
                field(parameter, 'type').text !== constant(field(parameter, 'default_value'))) return false;
            extras.add(binding.text);
        }
    }
    // A fresh parameter cannot capture an existing name in the body.
    const counts = new Map();
    for (const ref of root.descendantsOfType(['identifier', 'field_identifier', 'type_identifier', 'namespace_identifier'])) {
        if (extras.has(ref.text)) counts.set(ref.text, (counts.get(ref.text) || 0) + 1);
        if (ref.text !== id.text || sameNode(ref, id)) continue;
        const qualified = ref.parent;
        if (qualified.type !== 'qualified_identifier' || field(qualified, 'scope')?.text !== name(owner) ||
            !sameNode(field(qualified, 'name'), ref) || qualified.parent?.type !== 'call_expression' ||
            !sameNode(field(qualified.parent, 'function'), qualified)) return false;
    }
    return [...extras].every(key => counts.get(key) === 1);
}

module.exports = { scalarConversion, defaultedMember, preprocessed };
