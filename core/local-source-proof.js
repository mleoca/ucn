'use strict';

// A changed initializer can still supply the same type at every read.
// Compare a single pair of complete local declarations, or a declaration
// split in two. Keep all other code fixed, including surrounding scopes.
const field = (node, key) => node?.childForFieldName(key);
const only = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;
const id = node => node?.type === 'identifier' && node.text;
const ids = (node, name) => node?.descendantsOfType('identifier').filter(n => n.text === name) || [];
const decimal = (n, max) => n && n.text.length <= 10 && [...n.text].every(c => '0123456789'.includes(c)) &&
    (n.text.length === 1 || n.text[0] !== '0') && Number(n.text) <= max;
const plainString = n => n?.type === 'string' && ['"', "'"].includes(n.firstNamedChild?.text) &&
    n.namedChildren.every(c => ['string_start', 'string_end', 'string_content'].includes(c.type));
// A valid identifier node is not necessarily a legal new binding.
// Include Rust's future keywords and the standard prelude variants
// which resolve as patterns instead of binding a fresh local.
const rustPatterns = new Set(('abstract become box do final gen macro override priv try typeof unsized virtual ' +
    'yield None Some Ok Err _').split(' '));

// Compare bytes around complete AST nodes, never text inside a token.
function around(a, b, x, y, last = y) {
    return x && y && a.text.slice(0, x.startIndex - a.startIndex) === b.text.slice(0, y.startIndex - b.startIndex) &&
        a.text.slice(x.endIndex - a.startIndex) === b.text.slice(last.endIndex - b.startIndex);
}

function parameter(owner, name, type) {
    return field(owner, 'parameters')?.namedChildren.some(p =>
        id(field(p, 'name') || field(p, 'pattern') || p.firstNamedChild) === name && field(p, 'type')?.text === type);
}

function python(a, b, owner, name) {
    const x = only(a), y = only(b);
    if (owner.parent.type !== 'module' || x?.type !== 'assignment' || y?.type !== 'assignment' ||
        id(field(x, 'left')) !== name || id(field(y, 'left')) !== name) return false;
    const was = field(x, 'right'), now = field(y, 'right');
    if (was?.type !== 'subscript' || was.namedChildCount !== 2 || !now || !around(a, b, was, now)) return false;
    const source = id(field(was, 'value')), key = field(was, 'subscript');
    const root = owner.parent;
    if (!source || !key || root.descendantsOfType('wildcard_import').length) return false;
    // The annotations must refer to the builtins. Avoid disambiguating
    // normalised aliases, imported names or rebindings in another scope.
    for (const n of root.descendantsOfType('identifier')) {
        if (['list', 'dict', 'str', 'int', 'bool', 'float'].includes(n.text.normalize('NFKC')) &&
            !['type', 'generic_type'].includes(n.parent.type)) return false;
    }
    const fn = field(now, 'function'), args = field(now, 'arguments');
    if (now.type === 'call' && fn?.type === 'attribute' && field(fn, 'attribute')?.text === 'get' &&
        id(field(fn, 'object')) === source && args?.namedChildCount === 2 && args.firstNamedChild.text === key.text) {
        const value = args.lastNamedChild;
        const accepts = type => ['str', 'int'].some(k => ['', ' '].some(space =>
            parameter(owner, source, 'dict[' + k + ',' + space + type + ']')));
        if (value.type === 'list' && !value.namedChildCount) {
            return ['str', 'int', 'bool', 'float'].some(t => accepts('list[' + t + ']'));
        }
        return plainString(value) && accepts('str') || value.type === 'integer' && decimal(value, 2147483647) && accepts('int');
    }
    // A materialised filter over the same list preserves its element type.
    if (key.type !== 'slice' || key.text !== ':' || now.type !== 'list_comprehension' ||
        now.namedChildCount !== 3 || !parameter(owner, source, 'list[int]')) return false;
    const [item, loop, guard] = now.namedChildren, test = only(guard);
    return id(item) && item.text.normalize('NFKC') !== '__debug__' &&
        !require('./verify').isReservedWord('python', item.text.normalize('NFKC')) &&
        loop.type === 'for_in_clause' && loop.childCount === 4 && loop.firstChild.text === 'for' &&
        id(field(loop, 'left')) === item.text && id(field(loop, 'right')) === source && guard.type === 'if_clause' &&
        test?.type === 'comparison_operator' && test.childCount === 3 && id(test.firstChild) === item.text &&
        ['<', '<=', '>', '>=', '==', '!='].includes(test.child(1).text) &&
        test.lastChild.type === 'integer' && decimal(test.lastChild, 2147483647);
}

// A C# tuple has named projections. Equal positional types alone would
// incorrectly accept (x, y) becoming (x + 1, y) at a later point.x.
function tupleProjection(x, y, owner) {
    if (x.type !== 'tuple_expression' || y.type !== x.type || x.namedChildCount !== y.namedChildCount) return false;
    // Implicit duplicate or reserved projections are dropped by C#.
    // Giving the same labels explicitly can be a compilation error.
    const labels = new Set(['Rest', 'ToString', 'GetHashCode', 'Equals', 'Deconstruct']);
    return x.namedChildren.every((arg, i) => {
        const next = y.namedChild(i);
        const param = id(arg.lastNamedChild);
        const label = field(arg, 'name')?.text || param, expr = next.lastNamedChild;
        if (!label || labels.has(label) || label.startsWith('Item') || label.includes('\\') || label.startsWith('@')) return false;
        labels.add(label);
        if (next.text === arg.text) return true;
        return next.childCount === 3 && parameter(owner, param, 'int') && field(next, 'name')?.text === label &&
            expr?.type === 'binary_expression' && id(field(expr, 'left')) === param &&
            ['+', '-', '*', '&', '|', '^'].includes(field(expr, 'operator')?.text) &&
            decimal(field(expr, 'right'), 2147483647);
    });
}

function promotedArray(x, y, owner, name) {
    if (x.type !== 'array_creation_expression' || y.type !== x.type ||
        !around(x, y, field(x, 'type'), field(y, 'type')) || y.namedChildCount !== 2 ||
        y.lastNamedChild.type !== 'dimensions_expr') return false;
    const promoted = n => ['int', 'short', 'byte', 'char'].includes(field(n, 'type')?.text);
    if (!promoted(x) || !promoted(y)) return false;
    return ids(field(owner, 'body'), name).slice(1).every(n => {
        const read = n.parent, parent = read.parent;
        return read.type === 'array_access' && field(read, 'array')?.text === name &&
            parent.type === 'binary_expression' && ['&', '|', '^', '+', '-', '*'].includes(field(parent, 'operator')?.text) &&
            parent.namedChildren.some(child => child.type === 'decimal_integer_literal');
    });
}

function managed(a, b, owner, name, syntax) {
    const java = syntax === 'java';
    const old = java ? a : only(a), next = java ? b : only(b);
    const type = java ? 'local_variable_declaration' : 'variable_declaration';
    if (old?.type !== type || next?.type !== type || old.namedChildCount !== 2 || next.namedChildCount !== 2 ||
        !around(a, b, old, next)) return false;
    const decl = old.lastNamedChild, edit = next.lastNamedChild;
    if (id(field(decl, 'name')) !== name || id(field(edit, 'name')) !== name ||
        decl.namedChildCount !== 2 || edit.namedChildCount !== 2) return false;
    const x = decl.lastNamedChild, y = edit.lastNamedChild;
    // An explicit type replaced by var on the same plain construction.
    if (java && x.type === 'object_creation_expression' && x.text === y.text && x.namedChildCount === 2 &&
        field(x, 'type')?.type === 'type_identifier' &&
        field(old, 'type')?.text === field(x, 'type').text && field(next, 'type')?.text === 'var' &&
        around(a, b, field(old, 'type'), field(next, 'type'))) return true;
    if (field(old, 'type')?.text !== 'var' || !around(a, b, x, y)) return false;
    if (java) return promotedArray(x, y, owner, name);
    if (x.type === 'conditional_expression' && y.type === x.type &&
        field(x, 'condition')?.text === field(y, 'condition')?.text) {
        return [x, y].every(n => ['consequence', 'alternative'].every(k => decimal(field(n, k), 2147483647)));
    }
    return tupleProjection(x, y, owner) || yieldedArray(x, y, owner, name);
}

// The local aliases the very field that supplied the name at every read.
// Restrict uses to direct method receivers to avoid hiding assignments,
// inner classes, constructor calls before super(), or a shadowed parameter.
function fieldAlias(b, owner, name) {
    if (owner.type !== 'method_declaration' || owner.parent.type !== 'class_body' ||
        b.type !== 'local_variable_declaration' || b.namedChildCount !== 2 ||
        owner.namedChildren.some(n => n.type === 'modifiers' && n.children.some(c => c.text === 'static'))) return false;
    const decl = b.lastNamedChild, value = field(decl, 'value'), type = field(b, 'type');
    if (type?.type !== 'type_identifier' || type.text === 'var' || id(field(decl, 'name')) !== name ||
        value?.type !== 'field_access' || field(value, 'object')?.type !== 'this' ||
        id(field(value, 'field')) !== name || decl.namedChildCount !== 2) return false;
    const fields = owner.parent.namedChildren.filter(n => n.type === 'field_declaration' &&
        field(n, 'type')?.text === type.text && id(field(field(n, 'declarator'), 'name')) === name &&
        field(n, 'declarator').namedChildren.every(c => c.type !== 'dimensions'));
    return fields.length === 1 && !ids(field(owner, 'parameters'), name).length &&
        !owner.descendantsOfType(['class_body', 'lambda_expression', 'type_parameters']).length &&
        ids(field(owner, 'body'), name).filter(n => n.startIndex >= b.endIndex).every(n =>
            n.parent.type === 'method_invocation' && field(n.parent, 'object')?.startIndex === n.startIndex);
}

// A newly typed array whose sole read is iteration directly into a
// widening integer result. A second dimension or other use needs review.
function yieldedArray(x, y, owner, name) {
    if (x.type !== 'array_creation_expression' || y.type !== x.type ||
        !['IEnumerable<int>', 'IEnumerator<int>'].includes(field(owner, 'returns')?.text)) return false;
    const type = field(y, 'type'), init = y.lastNamedChild;
    const max = { byte: 255, sbyte: 127, short: 32767, ushort: 65535, int: 2147483647 }[field(type, 'type')?.text];
    if (!max || field(type, 'type')?.type !== 'predefined_type' || field(type, 'rank')?.text !== '[]' ||
        type.namedChildCount !== 2 || init?.type !== 'initializer_expression' ||
        !init.namedChildren.every(n => n.type === 'integer_literal' && decimal(n, max))) return false;
    const body = field(owner, 'body'), loop = body.lastNamedChild;
    const element = id(field(loop, 'left'));
    return !!element && body.namedChildCount === 2 && loop.type === 'foreach_statement' && loop.firstChild.text === 'foreach' &&
        field(loop, 'type')?.text === 'var' && id(field(loop, 'right')) === name &&
        field(loop, 'body')?.type === 'yield_statement' && id(only(field(loop, 'body'))) === element;
}

// A local array or object with an explicit type witnesses the type deduced
// by auto&. Matching only auto or only the variable name loses constness.
function reference(a, b, prior, name) {
    const type = field(a, 'type');
    if (prior?.type !== 'declaration' || prior.namedChildCount !== 2 ||
        !['primitive_type', 'type_identifier'].includes(type?.type) || field(prior, 'type')?.text !== type.text ||
        b.type !== a.type || field(b, 'type')?.text !== 'auto' || !around(a, b, type, field(b, 'type'))) return false;
    let reference = field(b, 'declarator'), source = field(prior, 'declarator');
    if (source?.type === 'init_declarator') source = field(source, 'declarator');
    if (b.type === 'for_range_loop') {
        if (b.namedChildCount !== 4 || source?.type !== 'array_declarator' ||
            id(field(source, 'declarator')) !== id(field(b, 'right')) || !id(field(b, 'right'))) return false;
    } else {
        if (b.type !== 'declaration' || b.namedChildCount !== 2 || reference?.type !== 'init_declarator' ||
            !id(source) || id(field(reference, 'value')) !== source.text) return false;
        reference = field(reference, 'declarator');
    }
    return reference?.type === 'reference_declarator' && reference.firstChild.text === '&' && id(only(reference)) === name;
}

function characterArray(a, b, owner, name) {
    const extent = n => {
        if (n.type !== 'declaration' || n.namedChildCount !== 2 || field(n, 'type')?.text !== 'char') return 0;
        const decl = field(n, 'declarator'), array = field(decl, 'declarator'), value = field(decl, 'value');
        if (array?.type !== 'array_declarator' || id(field(array, 'declarator')) !== name ||
            value?.type !== 'string_literal' || value.firstChild.text !== '"' ||
            !value.namedChildren.every(c => c.type === 'string_content') ||
            [...value.text].some(c => c.charCodeAt(0) > 127)) return 0;
        const size = field(array, 'size'), needed = value.text.length - 1;
        if (array.childCount !== (size ? 4 : 3)) return 0;
        if (!size) return needed;
        return decimal(size, 65535) && Number(size.text) >= needed ? Number(size.text) : 0;
    };
    const limit = Math.min(extent(a), extent(b));
    return limit > 0 && ids(field(owner, 'body'), name).slice(1).every(n =>
        n.parent.type === 'subscript_expression' && field(n.parent, 'argument')?.text === name &&
        decimal(only(field(n.parent, 'indices')), limit - 1));
}

// Plain integer fields only. Constructors, templates, narrowing and
// explicit constant expressions can all make the literal values matter.
function aggregate(a, b, owner, name) {
    if (owner.parent.type !== 'translation_unit' || a.type !== 'declaration' || b.type !== a.type ||
        field(a, 'type')?.text !== 'auto' || a.namedChildCount !== 2 || b.namedChildCount !== 2) return false;
    const decl = field(a, 'declarator'), old = field(decl, 'value'), next = field(field(b, 'declarator'), 'value');
    const x = field(old, 'value'), y = field(next, 'value'), type = field(old, 'type');
    if (id(field(decl, 'declarator')) !== name || old?.type !== 'compound_literal_expression' ||
        next?.type !== old.type || type?.type !== 'type_identifier' || !around(a, b, x, y) ||
        x.type !== 'initializer_list' || y.type !== x.type || x.namedChildCount !== y.namedChildCount ||
        ![...x.namedChildren, ...y.namedChildren].every(n => n.type === 'number_literal' && decimal(n, 32767))) return false;
    const definitions = owner.parent.namedChildren.filter(n => n.type === 'struct_specifier' &&
        field(n, 'name')?.text === type.text);
    if (definitions.length !== 1 || definitions[0].namedChildCount !== 2 ||
        owner.parent.descendantsOfType('template_declaration').length) return false;
    const fields = field(definitions[0], 'body')?.namedChildren;
    return fields?.length && fields.every(f => f.type === 'field_declaration' &&
        field(f, 'type')?.text === 'int' && f.namedChildren.slice(1).every(n => n.type === 'field_identifier'));
}

// A slice into an owned String may be used for a comparison in the same
// scope. Never infer that a reference can escape or survive a later move.
function namedString(a, b, c, owner, name) {
    const body = field(owner, 'body'), test = body.lastNamedChild;
    if (owner.parent.type !== 'source_file' || owner.parent.namedChildCount !== 1 ||
        body.namedChildCount !== 3 || test.type !== 'binary_expression' ||
        !['==', '!='].includes(field(test, 'operator')?.text) ||
        !test.namedChildren.every(n => n.type === 'string_literal' || (id(n) && (n.text === name || parameter(owner, n.text, '&str'))))) return false;
    if (![a, b, c].every(n => n.type === 'let_declaration' && n.namedChildCount === 2)) return false;
    const local = id(field(b, 'pattern')), input = field(a, 'value'), transform = field(b, 'value'), result = field(c, 'value');
    if (!local || local === name || local.includes('#') || rustPatterns.has(local) ||
        require('./verify').isReservedWord('rust', local) || ids(owner, local).length !== 2 || id(field(a, 'pattern')) !== name ||
        ![input, transform, result].every(n => n?.type === 'call_expression' && field(n, 'arguments')?.text === '()' &&
            field(n, 'function')?.type === 'field_expression')) return false;
    const receiver = n => field(field(n, 'function'), 'value');
    const method = n => field(field(n, 'function'), 'field')?.text;
    const source = id(receiver(input));
    return source && parameter(owner, source, '&str') && source === id(receiver(transform)) &&
        ['to_uppercase', 'to_lowercase', 'to_string', 'to_owned'].includes(method(transform)) &&
        ['trim', 'trim_start', 'trim_end'].includes(method(input)) && id(receiver(result)) === local &&
        around(a, c, receiver(input), receiver(result));
}

// Replacing a singleton map literal with make + assignment is equivalent
// only if make is the builtin and neither key nor value now sees a shadow.
function splitMap(a, b, c, owner, name, index) {
    if (a.type !== 'short_var_declaration' || b.type !== a.type || c?.type !== 'assignment_statement' ||
        field(c, 'operator')?.text !== '=' || id(only(field(a, 'left'))) !== name ||
        id(only(field(b, 'left'))) !== name || !index?.symbols || index.symbols.has('make')) return false;
    const was = only(field(a, 'right')), now = only(field(b, 'right')), dest = only(field(c, 'left'));
    const type = field(was, 'type'), entry = only(field(was, 'body'));
    if (type?.type !== 'map_type' || entry?.type !== 'keyed_element' ||
        now?.type !== 'call_expression' || id(field(now, 'function')) !== 'make' ||
        only(field(now, 'arguments'))?.text !== type.text || dest?.type !== 'index_expression' ||
        id(field(dest, 'operand')) !== name ||
        was.descendantsOfType(['identifier', 'type_identifier', 'package_identifier']).some(n => n.text === name)) return false;
    // A literal element may omit its composite type. After the split both
    // sides must be standalone expressions with the same syntax.
    const sameExpression = (element, expr) => element && expr && element.type !== 'literal_value' &&
        element.type === expr.type && element.text === expr.text;
    const root = owner.tree.rootNode;
    return !root.descendantsOfType(['dot', 'package_identifier', 'type_identifier']).some(n =>
        n.text === '.' || n.text === 'make') && ids(root, 'make').length === 1 &&
        sameExpression(only(field(entry, 'key')), field(dest, 'index')) &&
        sameExpression(only(field(entry, 'value')), only(field(c, 'right')));
}

function stableSource(before, after, syntax, sites, index) {
    if (sites.length !== 1 || sites[0].reason !== 'local-source-changed' ||
        !['java', 'csharp', 'go', 'python', 'cpp', 'rust'].includes(syntax)) return false;
    const name = sites[0].name, left = field(before, 'body'), right = field(after, 'body');
    const old = before.tree.rootNode, next = after.tree.rootNode;
    if (old.endIndex > 256 * 1024 || next.endIndex > 256 * 1024 ||
        old.hasError || next.hasError || !around(old, next, left, right) ||
        [left, right].some(body => body.descendantsOfType(['comment', 'line_comment', 'block_comment']).length)) return false;
    const was = left.namedChildren, now = right.namedChildren;
    if (!was.length || !now.length) return false;
    // Compiler name equivalence includes escaped and ignorable characters.
    // The local scan compares identifier spellings without normalization.
    if (['java', 'csharp', 'cpp'].includes(syntax) &&
        (after.text.includes('\\') || after.descendantsOfType('identifier').some(n =>
            !/^[a-zA-Z_$][a-zA-Z_$0-9]*$/.test(n.text)))) return false;
    if (syntax === 'cpp') {
        if (next.descendantsOfType(['preproc_def', 'preproc_include', 'preproc_function_def']).length ||
            was.length !== now.length) return false;
        if (around(left, right, was[0], now[0])) {
            return characterArray(was[0], now[0], after, name) || aggregate(was[0], now[0], after, name);
        }
        return was.length > 1 && around(left, right, was[1], now[1]) && reference(was[1], now[1], now[0], name);
    }
    if (now.length === was.length + 1) {
        if (syntax === 'java') return was.every((node, i) => node.text === now[i + 1].text) &&
            fieldAlias(now[0], after, name);
        if (syntax === 'rust') return around(left, right, was[0], now[0], now[1]) &&
            namedString(was[0], now[0], now[1], after, name);
        return syntax === 'go' && around(left, right, was[0], now[0], now[1]) &&
            splitMap(was[0], now[0], now[1], after, name, index);
    }
    if (was.length !== now.length || !around(left, right, was[0], now[0])) return false;
    if (syntax === 'python') return python(was[0], now[0], after, name);
    return ['java', 'csharp'].includes(syntax) && managed(was[0], now[0], after, name, syntax);
}

module.exports = { stableSource };
