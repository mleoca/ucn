'use strict';

// TypeScript can infer a stable primitive return even though its derivation
// changed. Prove a complete, straight-line implementation on BOTH sides.
// An unknown expression, binding, argument or control path stops the proof.
// Compare widened strings and numbers or complete readonly tuples.
// A bare boolean can infer a predicate and literals can infer a union.
const { sameNode } = require('../languages/utils');
const field = (node, key) => node?.childForFieldName(key);
const only = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;
const plain = (node, ...parts) => node?.childCount === parts.length && node.children.every((child, i) =>
    typeof parts[i] === 'string' ? child.text === parts[i] : sameNode(child, parts[i]));
const id = node => node?.type === 'identifier';
const quoted = node => node?.type === 'string' && !node.text.includes('\\');
const primitive = node => node?.type === 'predefined_type' &&
    ['string', 'number', 'boolean'].includes(node.text) ? node.text : null;
const scalar = type => type === 'string' || type === 'number';
const builtins = new Set(['Math', 'String', 'undefined']);

// Named, closed record types only. Each alternative of a discriminated
// union is a map of required properties. A string tag keeps its spelling.
function recordType(node) {
    if (node?.type !== 'object_type') return null;
    const props = new Map();
    for (const prop of node.namedChildren) {
        const key = field(prop, 'name'), type = field(prop, 'type');
        if (prop.type !== 'property_signature' || key?.type !== 'property_identifier' ||
            !plain(prop, key, type) || props.has(key.text)) return null;
        const t = only(type);
        const value = primitive(t) || (t?.type === 'literal_type' && quoted(only(t))
            ? { tag: only(t).text.slice(1, -1) } : null);
        if (!value) return null;
        props.set(key.text, value);
    }
    return props;
}

function input(node, scope) {
    if (!node) return null;
    if (node.type === 'readonly_type' || node.type === 'array_type') {
        const readonly = node.type === 'readonly_type';
        const array = readonly ? only(node) : node;
        const element = array?.type === 'array_type' && primitive(only(array));
        return element && { element, readonly };
    }
    const nullable = node.type === 'union_type' && node.namedChildCount === 2 && node.lastNamedChild.text === 'null';
    if (nullable) node = node.firstNamedChild;
    if (node.type === 'type_identifier') node = field(scope.get(node.text), 'value');
    if (!node) return null;
    if (!nullable && primitive(node)) return primitive(node);
    const variants = (node.type === 'union_type' ? node.namedChildren : [node]).map(recordType);
    if (variants.every(Boolean)) return { variants, nullable };
}

// Split a required record union by a discriminant or by the presence of
// an own required key. Never infer exhaustiveness from tag spelling alone.
function branches(test, env, depth = 0) {
    if (depth > 8) return null;
    const left = field(test, 'left'), right = field(test, 'right'), op = field(test, 'operator')?.text;
    if (op === '||') {
        const other = field(right, 'argument');
        if (right.type !== 'unary_expression' || !id(other) || !plain(right, '!', other) ||
            env.get(other.text) !== 'boolean') return null;
        const first = branches(left, env, depth + 1);
        // The extra exit can also execute when the first test is false.
        if (first) return [env, first[1]];
        return null;
    }
    if (test?.type === 'unary_expression') {
        const value = field(test, 'argument');
        if (!id(value) || !plain(test, '!', value)) return null;
        const type = env.get(value.text);
        if (type?.nullable) return [env, new Map(env).set(value.text, { ...type, nullable: false })];
        if (type === 'boolean') return [env, env];
        return null;
    }
    let subject, matches;
    if (op === 'in' && quoted(left) && id(right)) {
        const key = left.text.slice(1, -1);
        if (key in Object.prototype) return null;
        subject = right;
        matches = props => props.has(key);
    } else if (['===', '!=='].includes(op) && left.type === 'member_expression' && quoted(right)) {
        subject = field(left, 'object');
        const key = field(left, 'property');
        if (!id(subject) || !plain(left, subject, '.', key)) return null;
        matches = props => {
            const tag = props.get(key.text)?.tag;
            if (tag !== undefined) return (tag === right.text.slice(1, -1)) === (op === '===');
        };
    } else return null;
    const type = env.get(subject.text);
    if (type?.nullable || type?.variants?.length !== 2) return null;
    const [a, b] = type.variants.map(matches);
    if (a === undefined || b === undefined || a === b) return null;
    return [a ? 0 : 1, a ? 1 : 0].map(i => new Map(env).set(subject.text, { variants: [type.variants[i]] }));
}

// Both calls and arrays can contain holes without a grammar ERROR.
// Require a value before each comma. A trailing comma is valid.
const completeList = node => node.children.slice(1, -1).every((n, i) => i % 2 === 0 ? n.isNamed : n.type === ',');

function unaryMath(fn) {
    const base = field(fn, 'object');
    return id(base) && base.text === 'Math' &&
        ['round', 'ceil', 'floor', 'abs', 'sqrt'].includes(field(fn, 'property')?.text);
}

function call(node, env, ctx, read) {
    const fn = field(node, 'function'), args = field(node, 'arguments');
    if (args?.type !== 'arguments' || !plain(node, fn, args) || !completeList(args)) return null;
    const list = args.namedChildren;
    if (id(fn)) {
        if (fn.text === 'String' && list.length === 1 && scalar(read(list[0]))) return 'string';
        // At most one hop to an unchanged, non-overloaded, non-generic
        // local function whose complete implementation we can also read.
        const target = ctx.scope.get(fn.text);
        if (ctx.helper || fn.text === ctx.owner || target?.type !== 'function_declaration' || env.has(fn.text)) return null;
        const signature = implementation(target, { ...ctx, helper: true });
        if (!signature || !signature.params.every(scalar)) return null;
        const spread = only(args);
        const actual = spread?.type === 'spread_element' && id(only(spread))
            ? env.get(only(spread).text)?.tuple : list.map(read);
        return actual?.length === signature.params.length && actual.every((t, i) => t === signature.params[i])
            ? signature.result : null;
    }
    const base = field(fn, 'object'), member = field(fn, 'property');
    if (fn.type !== 'member_expression' || !plain(fn, base, '.', member)) return null;
    const method = member.text;
    const numeric = () => list.every(arg => read(arg) === 'number');
    if (id(base) && base.text === 'Math' && ['max', 'min'].includes(method) && numeric()) return 'number';
    if (unaryMath(fn) && list.length === 1 && numeric()) return 'number';
    const receiver = read(base);
    if (receiver === 'string' && !list.length && ['trim', 'toLowerCase', 'toUpperCase'].includes(method)) return 'string';
    if (receiver === 'number' && method === 'toFixed' && list.length <= 1 && numeric()) return 'string';
    if (method === 'slice' && list.length <= 2 && numeric()) {
        if (receiver === 'string') return 'string';
        if (receiver?.element) return { element: receiver.element };
    }
    if (!receiver?.element) return null;
    if (method === 'reverse' && !receiver.readonly && !list.length) return receiver;
    if (method === 'join' && (!list.length || (list.length === 1 && read(list[0]) === 'string'))) return 'string';
    if (method === 'reduce' && receiver.element === 'number' && list.length === 2 && read(list[1]) === 'number') {
        const [arrow] = list, params = field(arrow, 'parameters'), body = field(arrow, 'body');
        if (arrow.type !== 'arrow_function' || params?.namedChildCount !== 2 || !plain(arrow, params, '=>', body)) return null;
        const local = new Map(env);
        for (const param of params.namedChildren) {
            const key = only(param);
            if (!id(key) || !plain(param, key) || local.has(key.text) || builtins.has(key.text)) return null;
            local.set(key.text, 'number');
        }
        if (expression(body, local, ctx) === 'number') return 'number';
    }
}

function expression(node, env, ctx) {
    if (!node || --ctx.budget < 0) return null;
    const read = n => expression(n, env, ctx);
    if (id(node)) return env.get(node.text);
    if (quoted(node)) return 'string';
    if (node.type === 'number' && Number.isSafeInteger(Number(node.text)) && String(Number(node.text)) === node.text) return 'number';
    if (node.type === 'unary_expression' && plain(node, '-', only(node)) && read(only(node)) === 'number') return 'number';
    if (node.type === 'member_expression') {
        const obj = field(node, 'object'), key = field(node, 'property'), type = read(obj);
        if (type?.nullable || type?.variants?.length !== 1 || !plain(node, obj, '.', key)) return null;
        return type.variants[0].get(key.text);
    }
    if (node.type === 'call_expression') return call(node, env, ctx, read);
    if (node.type === 'binary_expression') {
        const left = field(node, 'left'), right = field(node, 'right'), op = field(node, 'operator')?.text;
        const a = read(left), b = read(right);
        if (op === '||' && left.type === 'call_expression' && a === 'string' && right.type === 'string' && b === a) return a;
        if (op === '??' && a?.optional && a.optional === b) return b;
        if (op === '+' && scalar(a) && scalar(b)) return a === b ? a : 'string';
        if (['-', '*', '/', '%'].includes(op) && a === 'number' && b === a) return a;
    }
    if (node.type === 'ternary_expression') {
        const test = field(node, 'condition'), lhs = field(test, 'left'), other = field(node, 'alternative');
        if (id(lhs) && id(other) && other.text === lhs.text && field(test, 'operator')?.text === '===' &&
            field(test, 'right')?.type === 'undefined') {
            const type = env.get(lhs.text)?.optional;
            if (type && type === read(field(node, 'consequence'))) return type;
        }
    }
}

function localType(decl, env, ctx) {
    const node = field(decl, 'value'), annotation = field(decl, 'type');
    const read = n => expression(n, env, ctx);
    if (!node) return null;
    if (annotation || node.type === 'as_expression') {
        const tuple = only(annotation), array = annotation ? node : only(node);
        if (array?.type !== 'array' || !array.namedChildCount || array.childCount !== 2 * array.namedChildCount + 1) return null;
        const values = array.namedChildren.map(read);
        if (!values.every(scalar)) return null;
        if (annotation ? tuple?.type !== 'tuple_type' || tuple.namedChildCount !== values.length ||
            !tuple.namedChildren.every((n, i) => primitive(n) === values[i]) : !plain(node, array, 'as', 'const')) return null;
        return { tuple: values };
    }
    if (node.type !== 'object') return read(node);
    const props = new Map();
    for (const pair of node.namedChildren) {
        const bare = pair.type === 'shorthand_property_identifier';
        const key = bare ? pair : field(pair, 'key');
        if (!bare && (pair.type !== 'pair' || key?.type !== 'property_identifier')) return null;
        const type = bare ? env.get(pair.text) : read(field(pair, 'value'));
        if (!scalar(type) || props.has(key.text) || key.text === '__proto__') return null;
        props.set(key.text, type);
    }
    return { variants: [props] };
}

// A const assertion preserves literal subtypes, including those of local
// aliases. Only accept direct primitive parameters before any narrowing,
// or checked Math calls whose signatures guarantee a broad number.
function readonlyTuple(value, env, ctx) {
    const array = only(value);
    if (array?.type !== 'array' || !plain(value, array, 'as', 'const') ||
        !array.namedChildCount || array.namedChildCount > ctx.budget || !completeList(array)) return null;
    const types = [];
    for (const element of array.namedChildren) {
        if (!id(element) && !(element.type === 'call_expression' && unaryMath(field(element, 'function')))) return null;
        const type = expression(element, env, ctx);
        if (!scalar(type) && type !== 'boolean') return null;
        types.push(type);
    }
    return types;
}

function implementation(fn, ctx) {
    const params = field(fn, 'parameters'), body = field(fn, 'body');
    if (!plain(fn, 'function', field(fn, 'name'), params, body)) return null;
    const env = new Map(), inputs = [];
    for (const param of params.namedChildren) {
        const key = field(param, 'pattern'), annotation = field(param, 'type');
        const type = input(only(annotation), ctx.scope);
        if (!type || !id(key) || builtins.has(key.text) || env.has(key.text)) return null;
        if (plain(param, key, annotation)) env.set(key.text, type);
        else if (plain(param, key, '?', annotation) && scalar(type)) env.set(key.text, { optional: type });
        else return null;
        inputs.push(env.get(key.text));
    }
    const statements = body.namedChildren;
    const last = statements.pop();
    if (last?.type !== 'return_statement') return null;
    let tail = env, early;
    for (const statement of statements) {
        if (statement.type === 'if_statement' && !early) {
            const exit = field(statement, 'consequence');
            if (exit?.type !== 'return_statement' || field(statement, 'alternative')) return null;
            const paths = branches(only(field(statement, 'condition')), env);
            if (!paths) return null;
            early = expression(only(exit), paths[0], ctx);
            if (!scalar(early)) return null;
            tail = paths[1];
            continue;
        }
        const decl = only(statement), key = field(decl, 'name');
        if (early || statement.type !== 'lexical_declaration' || statement.firstChild.text !== 'const' ||
            !id(key) || builtins.has(key.text) || ctx.scope.has(key.text) || env.has(key.text)) return null;
        const type = localType(decl, env, ctx);
        if (!type) return null;
        env.set(key.text, type);
    }
    const value = only(last);
    if (!ctx.helper && !statements.length && value?.type === 'as_expression') {
        const tuple = readonlyTuple(value, env, ctx);
        return tuple && { params: inputs, result: tuple };
    }
    const result = expression(value, tail, ctx);
    // A broad final expression absorbs a literal on an earlier path. A
    // literal, local alias of one, or a discriminant alone cannot do so.
    if (!scalar(result) || (early && result !== early) ||
        !['call_expression', 'binary_expression', 'member_expression'].includes(value.type)) return null;
    return { params: inputs, result };
}

function stableResult(before, after) {
    if (before?.type !== 'function_declaration' || after?.type !== before.type) return false;
    const root = after.tree.rootNode, old = before.tree.rootNode;
    if (root.hasError || old.hasError || root.endIndex + old.endIndex > 128 * 1024 ||
        root.text.slice(0, after.startIndex) !== old.text.slice(0, before.startIndex) ||
        root.text.slice(after.endIndex) !== old.text.slice(before.endIndex)) return false;
    // Unchanged binding names exclude new reserved names, TDZ collisions
    // and newly introduced identifier spellings that the grammar accepts.
    const bindings = n => n.descendantsOfType(['variable_declarator', 'formal_parameters'])
        .map(d => d.type === 'variable_declarator' ? field(d, 'name')?.text : d.text);
    if (JSON.stringify(bindings(before)) !== JSON.stringify(bindings(after))) return false;
    const scope = new Map();
    for (let node of root.namedChildren) {
        if (plain(node, 'export', only(node))) node = only(node);
        const key = field(node, 'name')?.text;
        if (!['type_alias_declaration', 'function_declaration'].includes(node.type) ||
            !key || scope.has(key) || builtins.has(key)) return false;
        scope.set(key, node);
    }
    if (!sameNode(scope.get(field(after, 'name')?.text), after) ||
        [old, root].some(t => t.descendantsOfType(['comment', 'identifier', 'property_identifier',
            'type_identifier', 'shorthand_property_identifier']).some(n => n.type === 'comment' || n.text.includes('\\')))) return false;
    const owner = field(after, 'name').text;
    const a = implementation(before, { scope, owner, budget: 128 });
    if (!a) return false;
    const b = implementation(after, { scope, owner, budget: 128 });
    if (!Array.isArray(a.result)) return a.result === b?.result;
    return Array.isArray(b?.result) && a.result.length === b.result.length &&
        a.result.every((type, i) => type === b.result[i]);
}

// In a standalone, unannotated const array, TypeScript widens each
// mutable property. Its strings, numbers and booleans can change without
// changing a reader's type. A tuple, a contextual element type, or a
// single heterogeneous row would make the individual values significant.
function recordArray(a, b) {
    const array = decl => decl?.type === 'variable_declarator' && id(field(decl, 'name')) &&
        plain(decl, field(decl, 'name'), '=', field(decl, 'value')) && field(decl, 'value');
    const x = array(a), y = array(b);
    if (x?.type !== 'array' || y?.type !== 'array') return false;
    const around = n => {
        const root = n.tree.rootNode;
        return [root.text.slice(0, n.startIndex - root.startIndex), root.text.slice(n.endIndex - root.startIndex)];
    };
    const [prefix, suffix] = around(x), [start, end] = around(y);
    if (prefix !== start || suffix !== end) return false;
    let shape;
    for (const list of [x, y]) {
        if (!list.namedChildCount || list.namedChildCount > 256 || !completeList(list)) return false;
        for (const row of list.namedChildren) {
            if (row.type !== 'object' || !row.namedChildCount || row.namedChildCount > 32 || !completeList(row)) return false;
            const properties = new Map();
            for (const pair of row.namedChildren) {
                const key = field(pair, 'key'), value = field(pair, 'value');
                if (pair.type !== 'pair' || !plain(pair, key, ':', value) || key.type !== 'property_identifier' ||
                    key.text.includes('\\') || key.text === '__proto__' || properties.has(key.text)) return false;
                if (quoted(value)) properties.set(key.text, 'string');
                else if (['true', 'false'].includes(value.type)) properties.set(key.text, 'boolean');
                else if (value.type === 'number' && String(Number(value.text)) === value.text &&
                    Number.isSafeInteger(Number(value.text))) properties.set(key.text, 'number');
                else return false;
            }
            const signature = JSON.stringify([...properties]);
            if (shape && shape !== signature) return false;
            shape = signature;
        }
    }
    return true;
}

function localRecordEdit(before, after) {
    if (!before || !after || before.type !== after.type || before.tree.rootNode.hasError || after.tree.rootNode.hasError ||
        before.tree.rootNode.endIndex + after.tree.rootNode.endIndex > 128 * 1024) return false;
    const a = field(before, 'body'), b = field(after, 'body');
    if (a?.type !== 'statement_block' || b?.type !== 'statement_block' || a.namedChildCount !== b.namedChildCount) return false;
    const left = a.namedChildren, right = b.namedChildren;
    const i = right.findIndex((stmt, j) => stmt.text !== left[j].text);
    const decl = stmt => stmt?.type === 'lexical_declaration' && stmt.firstChild.text === 'const' && only(stmt);
    return i >= 0 && recordArray(decl(left[i]), decl(right[i]));
}

module.exports = { stableResult, recordArray, localRecordEdit };
