/**
 * A whole-expression proof for calls the independent site checks could not
 * settle (#652). Every accepted body is read in full. Resolve names in a
 * closed declaration list, check the exact syntax of the signatures, then
 * follow the value to its use. A second edit, shadow or unfamiliar operand
 * leaves the site checks in charge.
 */
'use strict';

const { langTraits } = require('../languages');
const { sameNode } = require('../languages/utils');

const field = (node, name) => node?.childForFieldName(name);
const body = node => field(node, 'body');
const nameOf = node => field(node, 'name')?.text;
const only = nodes => nodes?.length === 1 ? nodes[0] : null;
const single = node => only(node?.namedChildren);
const args = node => field(node, 'arguments')?.namedChildren;
const identifier = node => node?.type === 'identifier';
const plain = (node, ...parts) => node?.childCount === parts.length && node.children.every((child, i) =>
    typeof parts[i] === 'string' ? child.text === parts[i] : sameNode(child, parts[i]));

const scopes = {
    go: ['package_clause', 'function_declaration', 'method_declaration', 'type_declaration'],
    typescript: ['function_declaration', 'class_declaration'],
    python: ['function_definition', 'class_definition'],
    rust: ['function_item', 'struct_item', 'enum_item', 'impl_item'],
    java: ['class_declaration', 'record_declaration'],
    csharp: ['class_declaration', 'record_declaration'],
    cpp: ['function_definition', 'struct_specifier', 'type_definition'],
};
// Only direct, non-aliasing imports. A wildcard, static import or local
// alias could change the meaning of the declarations read below.
function plainImport(node) {
    if (node.type === 'import_declaration') return plain(node, 'import', single(node), ';');
    if (node.type === 'using_directive') return plain(node, 'using', single(node), ';');
    return node.type === 'import_from_statement' && node.text === 'from typing import Callable';
}

function declarations(root, syntax, caller) {
    const top = [];
    for (let node of root.namedChildren) {
        if (plainImport(node)) continue;
        if (node.type === 'export_statement' && plain(node, 'export', single(node))) node = single(node);
        if (!scopes[syntax].includes(node.type)) return;
        top.push(node);
    }
    let local = top;
    if (syntax === 'java' || syntax === 'csharp') {
        const owner = top.find(n => n.type === 'class_declaration' && sameNode(body(n), caller.parent));
        if (!owner || !(plain(owner, 'class', field(owner, 'name'), body(owner)) ||
            plain(owner, 'public', 'static', 'class', field(owner, 'name'), body(owner)))) return;
        local = body(owner).namedChildren;
        if (local.some(n => n.type !== 'method_declaration')) return;
    }
    if (!local.some(n => sameNode(n, caller))) return;
    return { top, local };
}

function signature(fn, syntax) {
    const name = field(fn, 'name');
    const params = field(fn, 'parameters');
    const result = field(fn, 'return_type') || field(fn, 'result') || field(fn, 'returns') || field(fn, 'type');
    const block = body(fn);
    if (!block || !result) return;
    const parts = [name, params, result, block];
    let valid;
    switch (syntax) {
        case 'go': valid = plain(fn, 'func', ...parts); break;
        case 'typescript': valid = plain(fn, 'function', ...parts); break;
        case 'python': valid = plain(fn, 'def', name, params, '->', result, ':', block); break;
        case 'rust': valid = plain(fn, 'pub', 'fn', name, params, '->', result, block) ||
            plain(fn, 'fn', name, params, '->', result, block); break;
        case 'csharp': valid = plain(fn, 'public', 'static', result, name, params, block); break;
        case 'java': valid = plain(fn, 'static', result, name, params, block); break;
        case 'cpp': {
            const decl = field(fn, 'declarator');
            const id = field(decl, 'declarator');
            const list = field(decl, 'parameters');
            if (identifier(id) && list && plain(decl, id, list) && plain(fn, result, decl, block)) {
                return { name: id.text, params: list.namedChildren, result };
            }
            return;
        }
    }
    if (valid && identifier(name) && params) {
        return { name: name.text, params: params.namedChildren,
            result: result.type === 'type_annotation' ? single(result) : result };
    }
}

// One method inserted between a typed parameter and its existing
// invocation. The new method must accept the receiver as written and
// return that *same* type. The arguments, dispatch and use then agree.
function member(call) {
    if (!args(call)) return;
    const head = field(call, 'function');
    if (!head && call.type === 'method_invocation') {
        const receiver = field(call, 'object');
        if (plain(call, receiver, '.', field(call, 'name'), field(call, 'arguments'))) {
            return { receiver, name: nameOf(call) };
        }
    }
    if (!head || !plain(call, head, field(call, 'arguments'))) return;
    const [receiver, name] = head.namedChildren;
    if (plain(head, receiver, '.', name)) return { receiver, name: name.text };
}

function unchangedOutside(a, b) {
    const old = a.tree.rootNode;
    const current = b.tree.rootNode;
    return old.text.slice(0, a.startIndex - old.startIndex) === current.text.slice(0, b.startIndex - current.startIndex) &&
        old.text.slice(a.endIndex - old.startIndex) === current.text.slice(b.endIndex - current.startIndex);
}

function returned(stmt) {
    if (stmt?.type !== 'return_statement') return;
    const value = single(stmt);
    return value?.type === 'expression_list' ? single(value) : value;
}

function sameReceiver(ctx, prior, next) {
    const { top, form, syntax } = ctx;
    const previous = member(returned(single(prior)))?.receiver;
    const added = member(returned(single(next)))?.receiver;
    const hop = member(added);
    if (!identifier(previous) || !identifier(hop?.receiver) || previous.text !== hop.receiver.text ||
        args(added).length || !unchangedOutside(previous, added)) return false;
    const parameter = only(form.params.filter(p => p.firstNamedChild?.text === previous.text ||
        nameOf(p) === previous.text || field(p, 'declarator')?.lastNamedChild?.text === previous.text));
    const parameterType = field(parameter, 'type');
    const type = parameterType?.type === 'type_annotation' ? single(parameterType) : parameterType;
    const owner = only(top.filter(n => nameOf(n) === type?.text));
    const fields = body(owner)?.namedChildren;
    if (!owner || !fields || !(plain(owner, 'class', field(owner, 'name'), body(owner)) ||
        plain(owner, 'public', 'class', field(owner, 'name'), body(owner)) ||
        plain(owner, 'class', field(owner, 'name'), ':', body(owner)) ||
        plain(owner, 'struct', field(owner, 'name'), body(owner)))) return false;
    const method = only(fields.filter(n => nameOf(n) === hop.name ||
        field(n, 'declarator')?.descendantsOfType('field_identifier').some(id => id.text === hop.name)));
    const result = field(method, 'return_type') || field(method, 'returns') || field(method, 'type');
    const name = field(method, 'name');
    const list = field(method, 'parameters');
    if (!result || !body(method)) return false;
    switch (syntax) {
        case 'typescript':
            return parameter.type === 'required_parameter' && plain(parameter, previous.text, parameterType) &&
                plain(method, name, '()', result, body(method)) && single(result)?.text === type.text;
        case 'python':
            return !hop.name.startsWith('_') && fields.every(n => n.type === 'function_definition') &&
                plain(parameter, previous.text, ':', type) && list?.namedChildCount === 1 &&
                identifier(single(list)) && plain(method, 'def', name, list, '->', result, ':', body(method)) &&
                [type.text, '"' + type.text + '"', "'" + type.text + "'"].includes(result.text);
        case 'java':
            return plain(parameter, type, previous.text) && plain(method, type.text, name, '()', body(method));
        case 'csharp':
            return plain(parameter, type, previous.text) && plain(method, 'public', type.text, name, '()', body(method));
        case 'cpp': {
            const ref = field(parameter, 'declarator');
            const decl = field(method, 'declarator');
            return fields.every(n => ['field_declaration', 'function_definition'].includes(n.type)) &&
                owner.startIndex < prior.startIndex &&
                plain(parameter, type, ref) && plain(ref, '&', previous.text) && plain(method, type.text, decl, body(method)) &&
                plain(decl, '&', single(decl)) && plain(single(decl), hop.name, '()');
        }
    }
    return false;
}

// Go permits statements surrounding the edit when the *same* call is
// already made on that parameter. No local may rebind the parameter, and
// the only difference must be using the call as another call's receiver.
function repeatedReceiver(ctx, prior, next) {
    if (ctx.syntax !== 'go' || next.descendantsOfType(['short_var_declaration', 'range_clause', 'func_literal',
        'receive_statement', 'type_switch_statement', 'const_declaration', 'type_declaration']).length) return false;
    const calls = next.descendantsOfType('call_expression');
    if (calls.length > 8) return false;
    for (const call of calls) {
        const inserted = member(call)?.receiver;
        const hop = member(inserted);
        if (!identifier(hop?.receiver) || args(inserted).length) continue;
        const name = hop.receiver.text;
        const param = only(ctx.form.params.filter(p => nameOf(p) === name));
        const type = field(param, 'type');
        // A value result is not addressable for a pointer-receiver call.
        if (type?.type !== 'pointer_type' || !plain(param, name, type) ||
            next.descendantsOfType('var_spec').some(v => !plain(v, field(v, 'name'), field(v, 'type')) || nameOf(v) === name)) continue;
        const method = only(ctx.top.filter(n => n.type === 'method_declaration' && nameOf(n) === hop.name));
        if (field(method, 'parameters')?.namedChildCount !== 0 || field(method, 'result')?.text !== type.text ||
            field(single(field(method, 'receiver')), 'type')?.text !== type.text) continue;
        const old = prior.descendantsOfType('call_expression');
        if (old.some(n => n.text === inserted.text) &&
            old.some(n => member(n)?.receiver.text === name && unchangedOutside(member(n).receiver, inserted))) return true;
    }
    return false;
}

const integers = { go: 'int', python: 'int', typescript: 'number', rust: 'i32', java: 'int', cpp: 'int', csharp: 'int' };
const numberNodes = new Set(['int_literal', 'integer', 'number', 'integer_literal', 'decimal_integer_literal', 'number_literal']);
function smallInteger(node) {
    if (!numberNodes.has(node?.type)) return false;
    const value = Number(node.text);
    return Number.isInteger(value) && value >= 0 && value <= 32767 && String(value) === node.text;
}

function numericParameter(p, syntax) {
    const type = field(p, 'type');
    const id = field(p, 'name') || field(p, 'pattern') || field(p, 'declarator');
    if (!identifier(id) || id.text === 'this') return false;
    if (syntax === 'typescript') return p.type === 'required_parameter' && plain(p, id, type) && single(type)?.text === 'number';
    if (syntax === 'rust') return plain(p, id, ':', 'i32');
    if (syntax === 'go') return plain(p, id, 'int');
    return plain(p, 'int', id);
}

function freeName(call) {
    const name = field(call, 'function') || field(call, 'name');
    if (identifier(name) && args(call) && plain(call, name, field(call, 'arguments'))) return name.text;
}

function direct(ctx, name) {
    if (!name || name === '_' || (ctx.syntax === 'go' && name === 'init')) return;
    const target = only(ctx.local.filter(n => !field(n, 'receiver') &&
        (nameOf(n) === name || field(field(n, 'declarator'), 'declarator')?.text === name)));
    if (ctx.syntax === 'cpp' && target?.startIndex >= ctx.caller.startIndex) return;
    const form = signature(target, ctx.syntax);
    // A package variable in a different Go file may be initialized by
    // this caller. A new edge back to it would be an initialization cycle.
    // Require a return depending exclusively on the function's arguments.
    if (form && ctx.syntax === 'go') {
        const expr = returned(single(body(target)));
        if (!expr) return;
        const fn = expr.type === 'func_literal' ? expr : target;
        const names = new Set(field(fn, 'parameters').namedChildren.map(nameOf));
        if (body(fn).descendantsOfType('identifier').some(n => !names.has(n.text))) return;
    }
    return form;
}

// The result of a factory is an explicit callable type. No inference
// through the factory implementation or fallback to a global homonym.
function callableArity(ctx, type) {
    const { syntax, top, root } = ctx;
    const params = field(type, 'parameters');
    const ret = field(type, 'return_type') || field(type, 'result');
    if (type?.type === 'function_type' && ret?.text === integers[syntax] && params) {
        if (syntax === 'rust' && plain(type, 'fn', params, '->', ret) &&
            params.namedChildren.every(n => n.text === 'i32')) return params.namedChildCount;
        if ((plain(type, 'func', params, ret) || plain(type, params, '=>', ret)) &&
            params.namedChildren.every(n => numericParameter(n, syntax))) return params.namedChildCount;
    }
    const imported = source => root.namedChildren.some(n => n.text === source);
    if (syntax === 'python' && imported('from typing import Callable') && !ctx.index.symbols.has('Callable')) {
        const generic = single(type);
        const [inputs, result] = generic?.lastNamedChild?.namedChildren || [];
        const list = single(inputs);
        if (generic?.type === 'generic_type' && generic.firstNamedChild.text === 'Callable' && result?.text === 'int' &&
            generic.lastNamedChild.namedChildCount === 2 &&
            list?.type === 'list' && list.namedChildren.every(n => n.text === 'int')) return list.namedChildCount;
    }
    if (syntax === 'java' && imported('import java.util.function.IntBinaryOperator;') &&
        type?.text === 'IntBinaryOperator') return 2;
    if (syntax === 'csharp' && imported('using System;') && type?.type === 'generic_name' &&
        type.firstNamedChild.text === 'Func' && !ctx.index.symbols.has('Func') && !ctx.index.symbols.has('var')) {
        const list = type.lastNamedChild;
        if (list.namedChildren.every(n => n.text === 'int')) return list.namedChildCount - 1;
    }
    if (syntax === 'cpp') {
        const alias = only(top.filter(n => n.type === 'type_definition'));
        const decl = field(alias, 'declarator');
        const pointer = field(decl, 'declarator');
        const list = field(decl, 'parameters');
        if (plain(alias, 'typedef', 'int', decl, ';') && plain(decl, pointer, list) &&
            plain(pointer, '(', single(pointer), ')') && plain(single(pointer), '*', type.text) &&
            list?.namedChildren.every(p => plain(p, 'int'))) return list.namedChildCount;
    }
}

// Read exactly one new binding. Explicit annotations have to match the
// factory return type. No additional declaration, transform or write.
function factoryBinding(ctx, statement) {
    const first = single(statement);
    const call = only(statement.descendantsOfType(['call_expression', 'call', 'invocation_expression', 'method_invocation']));
    const factory = direct(ctx, freeName(call));
    if (!factory?.result || factory.params.length || args(call).length) return;
    const arity = callableArity(ctx, factory.result);
    if (!Number.isInteger(arity)) return;
    const id = statement.descendantsOfType('identifier')[0];
    if (!id || id.text === '_' || id.text === factory.name) return;
    if (ctx.syntax === 'typescript' && !require('./typed-call-edit').validBinding(id)) return;
    if (ctx.syntax === 'python' && id.text === '__debug__') return;
    // A unit struct is a value pattern. A function declaration may be
    // shadowed by a local callable.
    if (ctx.syntax === 'rust' && ctx.top.some(node => node.type !== 'function_item' && nameOf(node) === id.text)) return;
    const type = factory.result.text;
    const [left, right] = statement.namedChildren;
    const valid = {
        typescript: () => plain(statement, 'const', first, ';') && plain(first, id, '=', call),
        python: () => plain(statement, first) && plain(first, id, '=', call),
        go: () => (plain(statement, left, ':=', right) && plain(left, id) && plain(right, call)) ||
            (plain(statement, 'var', first) && plain(first, id, type, '=', first.lastNamedChild) && plain(first.lastNamedChild, call)),
        rust: () => plain(statement, 'let', id, '=', call, ';'),
        csharp: () => plain(statement, first, ';') && plain(first, 'var', first.lastNamedChild) &&
            plain(first.lastNamedChild, id, '=', call),
        java: () => plain(statement, type, right, ';') && plain(right, id, '=', call),
        cpp: () => plain(statement, type, right, ';') && plain(right, id, '=', call),
    };
    if (valid[ctx.syntax]()) return { name: id.text, arity };
}

function numericResult(ctx, expression, binding, depth = 0) {
    if (!expression || depth > 12) return false;
    if (smallInteger(expression)) return true;
    if (expression.type === 'binary_expression') {
        const [left, right] = expression.namedChildren;
        // Every arithmetic subtree needs a runtime call. Stay out of
        // compiler-evaluated literal arithmetic and its overflow rules.
        return (plain(expression, left, '+', right) || plain(expression, left, '-', right)) &&
            !(smallInteger(left) && smallInteger(right)) &&
            numericResult(ctx, left, binding, depth + 1) && numericResult(ctx, right, binding, depth + 1);
    }
    const values = args(expression);
    if (!values) return false;
    const name = freeName(expression);
    if (binding) {
        if (ctx.syntax === 'java') {
            const access = member(expression);
            if (access?.receiver?.text !== binding.name || access.name !== 'applyAsInt') return false;
        } else if (name !== binding.name) return false;
        if (values.length !== binding.arity) return false;
    } else {
        const fn = direct(ctx, name);
        if (!fn || fn.result?.text !== integers[ctx.syntax] || fn.params.length !== values.length ||
            !fn.params.every(p => numericParameter(p, ctx.syntax))) return false;
    }
    return values.every(value => numericResult(ctx, value.type === 'argument' && value.childCount === 1 ?
        single(value) : value, binding, depth + 1));
}

function integerEdit(ctx, prior, next) {
    const { syntax, form } = ctx;
    if (form.result?.text !== integers[syntax] || form.params.length || prior.namedChildCount !== 1 ||
        next.namedChildCount < 1 || next.namedChildCount > 2) return false;
    const old = syntax === 'rust' ? single(prior) : returned(single(prior));
    if (!smallInteger(old) && (!freeName(old) || args(old).length ||
        (syntax === 'typescript' && !ctx.local.some(n => n.parent.type === 'export_statement' && nameOf(n) === freeName(old))))) return false;
    let binding;
    if (next.namedChildCount === 2) {
        binding = factoryBinding(ctx, next.firstNamedChild);
        if (!binding) return false;
    }
    const value = syntax === 'rust' ? next.lastNamedChild : returned(next.lastNamedChild);
    if (!binding && (syntax === 'java' || syntax === 'csharp') && recordAccess(ctx, value)) return true;
    return !smallInteger(value) && numericResult(ctx, value, binding);
}

// A positional record with no body supplies one accessor per constructor
// parameter. Java makes this a method, C# a property.
function recordAccess(ctx, value) {
    const java = ctx.syntax === 'java';
    const access = java ? member(value) : { receiver: field(value, 'expression'), name: nameOf(value) };
    const ctor = access?.receiver;
    if (ctor?.type !== 'object_creation_expression' ||
        !(java ? args(value).length === 0 : plain(value, ctor, '.', access.name))) return false;
    const type = field(ctor, 'type');
    const record = only(ctx.top.filter(n => n.type === 'record_declaration' && nameOf(n) === type?.text));
    const params = field(record, 'parameters') || record?.namedChildren.find(n => n.type === 'parameter_list');
    if (!params || !args(ctor) || !plain(ctor, 'new', type, field(ctor, 'arguments')) ||
        !(java ? plain(record, 'record', type.text, params, '{}') :
            plain(record, 'public', 'record', type.text, params, ';'))) return false;
    return params.namedChildCount === args(ctor).length &&
        params.namedChildren.every(p => numericParameter(p, ctx.syntax)) &&
        params.namedChildren.some(p => nameOf(p) === access.name) &&
        args(ctor).every(v => smallInteger(java ? v : v.childCount === 1 && single(v)));
}

// A leading predicate on literal arguments, returning immediately on
// one branch. No binding, write, alternate branch or change to the tail.
function leadingGuard(ctx, prior, next) {
    const rust = ctx.syntax === 'rust';
    if ((!rust && ctx.syntax !== 'go') || ctx.form.result?.text !== 'bool' ||
        next.namedChildCount !== prior.namedChildCount + 1 ||
        !prior.namedChildren.every((n, i) => n.text === next.namedChild(i + 1).text)) return false;
    const first = next.firstNamedChild;
    const guard = rust ? single(first) : first;
    const condition = field(guard, 'condition');
    const branch = field(guard, 'consequence');
    if (!condition || !branch || !plain(guard, 'if', condition, branch)) return false;
    const call = condition.type === 'unary_expression' && plain(condition, '!', single(condition)) ?
        single(condition) : condition;
    const name = freeName(call);
    const fn = direct(ctx, name);
    if (fn?.result?.text !== 'bool' || fn.params.length !== args(call).length ||
        !fn.params.every(p => numericParameter(p, ctx.syntax)) || !args(call).every(smallInteger)) return false;
    if (ctx.form.params.some(p => p.descendantsOfType('identifier').some(id => [name, 'true', 'false'].includes(id.text)))) return false;
    if (rust && next.descendantsOfType(['function_item', 'const_item', 'static_item', 'use_declaration',
        'macro_invocation', 'struct_item', 'type_item']).length) return false;
    const stmt = single(branch);
    const result = rust ? single(stmt) : stmt;
    return (rust ? result?.type === 'return_expression' : result?.type === 'return_statement') &&
        ['true', 'false'].includes(single(result)?.text);
}

// A tuple constructor supplies the declared fields in order. A value
// parameter may be moved just once. A projected field must be a scalar
// that copies, so no borrow or partial move escapes the expression.
function tupleResult(ctx, prior, next) {
    if (ctx.syntax !== 'rust' || !ctx.form.result || !prior.lastNamedChild ||
        !next.lastNamedChild || !unchangedOutside(prior.lastNamedChild, next.lastNamedChild)) return false;
    if (next.namedChildCount !== 1) {
        const ignore = next.firstNamedChild;
        if (next.namedChildCount !== 2 || !identifier(field(ignore, 'value')) ||
            !plain(ignore, 'let', '_', '=', field(ignore, 'value'), ';')) return false;
    }
    const result = next.lastNamedChild;
    const projected = result.type === 'field_expression';
    const call = projected ? field(result, 'value') : result;
    const fn = field(call, 'function');
    const values = args(call);
    if (!fn || !values || !plain(call, fn, field(call, 'arguments'))) return false;
    const path = field(fn, 'path');
    if (path && (!identifier(path) || !plain(fn, path, '::', field(fn, 'name')))) return false;
    const name = path?.text || freeName(call);
    const type = only(ctx.top.filter(n => n.type === (path ? 'enum_item' : 'struct_item') && nameOf(n) === name));
    if (!body(type) || field(type, 'type_parameters')) return false;
    if (path && body(type).namedChildren.some(n => n.type !== 'enum_variant')) return false;
    const fields = path ? body(only(body(type).namedChildren.filter(n => nameOf(n) === nameOf(fn)))) : body(type);
    if (fields?.type !== 'ordered_field_declaration_list') return false;
    const types = fields.namedChildren.filter(n => n.type !== 'visibility_modifier').map(n => n.text);
    if (types.length !== values.length) return false;
    const used = new Set();
    for (const [i, value] of values.entries()) {
        if (smallInteger(value) && ['usize', 'i32'].includes(types[i])) continue;
        if (value.type === 'float_literal' && Number.isFinite(Number(value.text)) && types[i] === 'f64') continue;
        const param = only(ctx.form.params.filter(p => field(p, 'pattern')?.text === value.text));
        if (!identifier(value) || used.has(value.text) || !plain(param, value.text, ':', types[i])) return false;
        used.add(value.text);
    }
    if (!projected) return ctx.form.result.text === name;
    const position = field(result, 'field');
    return !path && smallInteger(position) && ['i32', 'usize', 'f64'].includes(ctx.form.result.text) &&
        types[Number(position.text)] === ctx.form.result.text;
}

// Even a complete local expression proof cannot clear missing names,
// explicit mismatches, suppressions or unrelated checks of the body.
const expressionQuestions = new Set([
    'call-interface-unverified', 'call-requirements-unverified',
    'argument-compatibility-unverified', 'result-use-unverified',
]);

function settledCallEdit(index, definition, change, language, issues) {
    const syntax = langTraits(language)?.callExpressionSyntax;
    const [before, caller] = change.callExpressionNodes || [];
    const prior = body(before);
    const next = body(caller);
    if (!syntax || !prior || !next) return false;
    if (syntax === 'go' && require('./go-call-context').settledGoEdit(index, definition, before, caller, issues)) return true;
    if (syntax === 'rust' && require('./rust-retained-calls').settledRustEdit(index, definition, before, caller, issues)) return true;
    const root = caller.tree.rootNode;
    // Bound the extra work on large or generated bodies. Every failed
    // proof, including hitting a bound, retains the original reviews.
    if (root.hasError || before.tree.rootNode.hasError || root.endIndex > 128 * 1024 ||
        before.tree.rootNode.endIndex > 128 * 1024 || next.endIndex - next.startIndex > 4096 ||
        change.changedCalls.length > 32 || !unchangedOutside(prior, next) ||
        prior.descendantsOfType(['comment', 'line_comment', 'block_comment']).length ||
        next.descendantsOfType(['comment', 'line_comment', 'block_comment']).length) return false;
    const ordinary = issues.every(issue => expressionQuestions.has(issue.reason));
    if (syntax === 'python' && (ordinary || issues.every(issue => issue.reason === 'callable-value')) &&
        require('./python-preserved-call').pythonCallEdit(index, definition, change)) return true;
    if (syntax === 'typescript' && (ordinary || issues.every(issue => issue.reason === 'argument-count-not-static')) &&
        require('./typed-call-edit').typedCallEdit(index, definition, change)) return true;
    if ((ordinary || (syntax === 'go' && issues.every(issue => issue.reason === 'provenance-incomplete'))) &&
        require('./call-chain').settledChain(index, syntax, caller, prior, next, ordinary)) return true;
    if (!ordinary) return false;
    if (syntax === 'cpp') {
        const { preprocessed, scalarConversion } = require('../languages/cpp-call');
        if (preprocessed(root)) return false;
        if (scalarConversion(caller, prior, next)) return true;
    }
    // A verbatim or escaped name may be another declaration of a target
    // whose source spelling looks unique. Retain all overload diagnostics.
    if (['java', 'csharp'].includes(syntax) && root.descendantsOfType('identifier').some(n =>
        n.text.startsWith('@') || n.text.includes('\\'))) return false;
    if (require('./preserved-method-call').preservedMethodCall(index, change, syntax)) return true;
    const form = signature(caller, syntax);
    if (!form || form.name !== definition.name) return false;
    const scope = declarations(root, syntax, caller);
    if (!scope) return false;
    if (syntax === 'go' && ['int', 'bool', 'true', 'false'].some(name => index.symbols.has(name))) return false;
    if (syntax === 'rust' && scope.top.some(n => ['i32', 'bool', 'usize', 'f64'].includes(nameOf(n)))) return false;
    if (syntax === 'python' && scope.top.some(n => nameOf(n) === 'int')) return false;
    const ctx = { ...scope, form, syntax, root, caller, index };
    const fits = sameReceiver(ctx, prior, next) || repeatedReceiver(ctx, prior, next) ||
        integerEdit(ctx, prior, next) || leadingGuard(ctx, prior, next) || tupleResult(ctx, prior, next);
    return fits && (syntax !== 'typescript' || require('./typed-call-edit').closedModules(index));
}

module.exports = { settledCallEdit };
