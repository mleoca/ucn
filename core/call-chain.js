/**
 * Follow a complete expression from a declared producer to a scalar
 * return (#672). Restrict each proof to closed, local declarations and
 * the exact method or field on the value at each hop. A missing proof
 * leaves every original site question in charge.
 */
'use strict';

const { sameNode } = require('../languages/utils');

const field = (node, key) => node?.childForFieldName(key);
const name = node => field(node, 'name')?.text;
const body = node => field(node, 'body');
const type = node => field(node, 'type');
const parameters = node => field(node, 'parameters');
const argumentsOf = node => field(node, 'arguments');
const only = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;
const unique = (list, test) => {
    const matches = list?.filter(test);
    return matches?.length === 1 ? matches[0] : null;
};
const named = (list, key) => unique(list, item => name(item) === key);
const plain = (node, ...parts) => node?.childCount === parts.length && node.children.every((child, i) =>
    typeof parts[i] === 'string' ? child.text === parts[i] : sameNode(child, parts[i]));
const id = node => node?.type === 'identifier';

function literal(node, expected) {
    if (expected === 'bool') return node?.type === 'boolean_literal';
    if (expected === 'f64') return node?.type === 'float_literal' &&
        Number.isFinite(Number(node.text)) && node.text.includes('.');
    if (!['number', 'int_literal', 'integer_literal', 'decimal_integer_literal'].includes(node?.type)) return false;
    const value = Number(node.text);
    return Number.isInteger(value) && value >= 0 && value <= 32767 && String(value) === node.text;
}

function result(stmt) {
    if (stmt?.type !== 'return_statement') return null;
    const value = only(stmt);
    return value?.type === 'expression_list' ? only(value) : value;
}

function access(node) {
    const [receiver, property] = node?.namedChildren || [];
    if (!receiver || !property || !plain(node, receiver, '.', property)) return;
    return { receiver, property: property.text };
}

// A rest, explicit this, optional parameter or ref modifier changes the
// call interface. Accept only simple scalar parameters and positional
// literal arguments. Go can declare several names with one type.
function fits(params, args, syntax) {
    if (!params || !args || params.namedChildCount !== args.namedChildCount) return false;
    return params.namedChildren.every((p, i) => {
        const key = field(p, 'name') || field(p, 'pattern');
        const arg = args.namedChild(i);
        if (!id(key) || key.text === 'this') return false;
        if (syntax === 'typescript') return p.type === 'required_parameter' &&
            plain(p, key, type(p)) && only(type(p))?.text === 'number' && literal(arg);
        if (syntax === 'go') return plain(p, key, 'int') && literal(arg);
        return plain(p, 'int', key) && plain(arg, only(arg)) && literal(only(arg));
    });
}

function goStruct(top, key) {
    const declarations = top.filter(n => n.type === 'type_declaration').flatMap(n => n.namedChildren);
    const decl = named(declarations, key);
    if (!plain(decl, key, type(decl)) || type(decl)?.type !== 'struct_type') return;
    return only(type(decl))?.namedChildren;
}

function tsMembers(top, key) {
    const owner = named(top, key);
    if (!plain(owner, 'class', key, body(owner))) return;
    const members = body(owner).namedChildren;
    if (members.some(m => !['public_field_definition', 'method_definition'].includes(m.type) ||
        field(m, 'name')?.type !== 'property_identifier' || name(m) === 'constructor' || name(m).includes('\\'))) return;
    return members;
}

// A field invoked through the current receiver, with a written function
// type. It is the field's type that callers see, not its initializer.
function fieldCall(syntax, top, caller, value) {
    const call = field(value, 'function');
    const target = access(call);
    if (!target || !plain(value, call, argumentsOf(value))) return false;
    let slot;
    if (syntax === 'go') {
        const receiver = field(caller, 'receiver');
        const p = only(receiver);
        const owner = type(p)?.type === 'pointer_type' ? only(type(p)) : type(p);
        if (!plain(caller, 'func', receiver, field(caller, 'name'), '()', 'int', body(caller)) ||
            !plain(p, target.receiver.text, type(p)) || target.receiver.text === '_' || target.property === '_' ||
            owner?.type !== 'type_identifier') return false;
        slot = named(goStruct(top, owner.text), target.property);
        if (!plain(slot, target.property, type(slot))) return false;
    } else {
        const owner = top.find(n => sameNode(body(n), caller.parent));
        if (!owner || target.receiver.type !== 'this' ||
            !plain(caller, field(caller, 'name'), '()', field(caller, 'return_type'), body(caller)) ||
            only(field(caller, 'return_type'))?.text !== 'number') return false;
        slot = named(tsMembers(top, name(owner)), target.property);
        if (!plain(slot, target.property, type(slot), '=', field(slot, 'value'))) return false;
    }
    const fn = syntax === 'go' ? type(slot) : only(type(slot));
    return fn?.type === 'function_type' && (syntax === 'go'
        ? plain(fn, 'func', parameters(fn), 'int') : plain(fn, parameters(fn), '=>', 'number')) &&
        fits(parameters(fn), argumentsOf(value), syntax);
}

// Read the receiver chain backwards once. Every method must return the
// same concrete type as the receiver and accept the supplied arguments.
// Go requires a value receiver when the intermediate result is not addressable.
function projection(syntax, top, value) {
    const last = access(value);
    if (!last) return false;
    let expr = last.receiver;
    const hops = [];
    while (expr?.type === 'call_expression') {
        const fn = field(expr, 'function');
        const hop = access(fn);
        if (hops.length >= 12 || !hop || !plain(expr, fn, argumentsOf(expr))) return false;
        hops.push({ key: hop.property, args: argumentsOf(expr) });
        expr = hop.receiver;
    }
    if (!hops.length) return false;
    if (syntax === 'typescript') {
        const owner = field(expr, 'constructor');
        if (!id(owner) || !plain(expr, 'new', owner, '()')) return false;
        const members = tsMembers(top, owner.text);
        const slot = named(members, last.property);
        if (!plain(slot, last.property, '=', field(slot, 'value')) || !literal(field(slot, 'value'))) return false;
        return hops.every(hop => {
            const method = named(members, hop.key);
            const ret = field(method, 'return_type');
            return plain(method, hop.key, parameters(method), ret, body(method)) &&
                only(ret)?.text === owner.text && fits(parameters(method), hop.args, syntax);
        });
    }
    const owner = type(expr);
    if (owner?.type !== 'type_identifier' || !plain(expr, owner, '{}')) return false;
    const slot = named(goStruct(top, owner.text), last.property);
    if (last.property === '_' || !plain(slot, last.property, 'int')) return false;
    return hops.every(hop => {
        const method = unique(top, n => n.type === 'method_declaration' && name(n) === hop.key &&
            type(only(field(n, 'receiver')))?.text === owner.text);
        const params = parameters(method);
        if (!plain(method, 'func', field(method, 'receiver'), hop.key, params, owner.text, body(method)) ||
            !fits(params, hop.args, syntax)) return false;
        // A package variable in another file can depend on the caller.
        // Do not introduce a cycle through any name the method reads.
        const names = new Set(params.namedChildren.map(name));
        names.add(name(only(field(method, 'receiver'))));
        return body(method).descendantsOfType('identifier').every(n => names.has(n.text));
    });
}

// A Rust builder may consume a temporary or borrow it mutably. Only
// finish a borrow with a shared read, never move out of the reference.
function rustChain(top, value, resultType) {
    const projected = access(value);
    let expr = projected ? projected.receiver : value;
    const steps = [];
    while (expr?.type === 'call_expression') {
        const fn = field(expr, 'function');
        if (!plain(expr, fn, argumentsOf(expr))) return false;
        const step = access(fn);
        if (!step) break;
        if (steps.length >= 12) return false;
        steps.unshift({ key: step.property, args: argumentsOf(expr) });
        expr = step.receiver;
    }
    const path = field(expr, 'function');
    const owner = field(path, 'path');
    if (!steps.length || !id(owner) || !plain(path, owner, '::', field(path, 'name')) ||
        !plain(expr, path, '()')) return false;
    const record = named(top, owner.text);
    const impl = unique(top, n => n.type === 'impl_item' && type(n)?.text === owner.text);
    if (record?.type !== 'struct_item' || field(record, 'type_parameters') ||
        !plain(impl, 'impl', owner.text, body(impl))) return false;
    const methods = body(impl).namedChildren;
    if (methods.some(n => n.type !== 'function_item')) return false;
    const read = key => {
        const fn = named(methods, key);
        const ret = field(fn, 'return_type');
        if (!ret || !plain(fn, 'pub', 'fn', key, parameters(fn), '->', ret, body(fn))) return;
        return { params: parameters(fn).namedChildren, ret: ret.text };
    };
    const self = [owner.text, 'Self'];
    const ctor = read(name(path));
    if (!ctor || ctor.params.length || !self.includes(ctor.ret)) return false;
    let borrowed = false;
    for (const [i, step] of steps.entries()) {
        const fn = read(step.key);
        if (!fn || fn.params.length !== step.args.namedChildCount + 1) return false;
        const [receiver, ...params] = fn.params;
        if (receiver.type !== 'self_parameter' || !params.every((p, j) =>
            id(field(p, 'pattern')) && plain(p, field(p, 'pattern'), ':', type(p)) &&
            ['bool', 'f64'].includes(type(p)?.text) && literal(step.args.namedChild(j), type(p).text))) return false;
        if (!projected && i === steps.length - 1) return receiver.text === '&self' && fn.ret === resultType;
        if (receiver.text === '&mut self' && self.some(t => fn.ret === '&mut ' + t)) borrowed = true;
        else if (borrowed || receiver.text !== 'self' || !self.includes(fn.ret)) return false;
    }
    if (!projected || body(record)?.type !== 'ordered_field_declaration_list') return false;
    const fields = body(record).childrenForFieldName('type');
    const pos = Number(projected.property);
    return !borrowed && Number.isInteger(pos) && String(pos) === projected.property &&
        fields[pos]?.text === resultType;
}

// A Go type conversion can look like a call. Verify a new element of
// an ordinary string slice against the *alias*, or a directly declared
// function over strings. Defined types are not interchangeable aliases.
function goStringSlice(top, caller, value) {
    if (!plain(caller, 'func', name(caller), '()', '[]string', body(caller)) ||
        !plain(value, '[]string', body(value))) return false;
    const aliases = new Set(top.filter(n => n.type === 'type_declaration').flatMap(n => n.namedChildren)
        .filter(n => plain(n, name(n), '=', 'string') && name(n) !== '_').map(name));
    const string = n => n?.type === 'interpreted_string_literal' && !n.text.includes('\\');
    return body(value).namedChildren.every(element => {
        const call = only(element);
        if (string(call)) return true;
        const fn = field(call, 'function');
        const args = argumentsOf(call);
        if (!id(fn) || !args || !plain(call, fn, args) || !args.namedChildren.every(string)) return false;
        if (aliases.has(fn.text)) return args.namedChildCount === 1;
        const def = unique(top, n => n.type === 'function_declaration' && name(n) === fn.text);
        const params = parameters(def);
        const ret = field(def, 'result')?.text;
        if (!params || !plain(def, 'func', fn.text, params, ret, body(def)) ||
            !(ret === 'string' || aliases.has(ret)) || fn.text === '_' || fn.text === 'init') return false;
        const names = params.namedChildren.map(name);
        return params.namedChildren.every(p => plain(p, name(p), 'string')) && names.length === args.namedChildCount &&
            body(def).descendantsOfType('identifier').every(n => names.includes(n.text));
    });
}

// A local variable initialized by a factory method calls its returned
// function, not a package function with the same name. Require each
// argument to be the receiver (empty interface) or a field whose type
// is identical to the slot, both read from that concrete receiver.
function goCallback(top, caller, next) {
    const receiver = field(caller, 'receiver');
    const p = only(receiver);
    const owner = only(type(p));
    const ret = field(caller, 'result');
    if (!plain(caller, 'func', receiver, name(caller), '()', ret, next) || ret?.type !== 'type_identifier' ||
        type(p)?.type !== 'pointer_type' || !plain(p, name(p), type(p)) || name(p) === '_' ||
        owner?.type !== 'type_identifier') return false;
    const [bind, use] = next.namedChildren;
    const key = only(field(bind, 'left'));
    const fn = only(field(bind, 'right'));
    const factory = access(field(fn, 'function'));
    if (!id(key) || key.text === '_' || key.text === name(p) || !plain(bind, key.text, ':=', fn?.text) ||
        factory?.receiver.text !== name(p) || !plain(fn, field(fn, 'function'), '()')) return false;
    const method = unique(top, n => n.type === 'method_declaration' && name(n) === factory.property &&
        type(only(field(n, 'receiver')))?.text === type(p).text);
    const callback = field(method, 'result');
    const literalFn = result(only(body(method)));
    if (callback?.type !== 'function_type' || !plain(callback, 'func', parameters(callback), ret.text) ||
        !plain(method, 'func', field(method, 'receiver'), factory.property, '()', callback, body(method)) ||
        literalFn?.type !== 'func_literal' || body(literalFn).descendantsOfType('identifier').length) return false;
    const call = result(use);
    const args = argumentsOf(call);
    if (!args || !plain(call, key.text, args) || args.namedChildCount !== parameters(callback).namedChildCount) return false;
    const members = goStruct(top, owner.text);
    return parameters(callback).namedChildren.every((param, i) => {
        if (!plain(param, name(param), type(param))) return false;
        const arg = args.namedChild(i);
        if (arg.text === name(p)) return type(param).text === 'interface{}';
        const prop = access(arg);
        if (prop?.receiver.text !== name(p) || prop.property === '_') return false;
        const slot = named(members, prop.property);
        return plain(slot, prop.property, type(param).text);
    });
}

// A named slice converted to sort.Interface must implement its entire
// method set by value. Pointer methods on a non-addressable conversion
// are insufficient. Accept precisely an inserted sort on the same slice.
function goSort(top, caller, prior, next) {
    const [bind, added, tail] = next.namedChildren;
    const input = only(parameters(caller));
    const temp = only(field(bind, 'left'));
    const original = result(tail);
    const call = only(added);
    const convert = only(argumentsOf(call));
    const key = field(convert, 'function');
    if (!id(temp) || !id(key) || key.text === '_' || added?.type !== 'expression_statement' ||
        !id(original) || type(input)?.type !== 'slice_type' ||
        !plain(caller, 'func', name(caller), parameters(caller), type(input).text, next) ||
        !plain(input, name(input), type(input)) || !plain(bind, temp.text, ':=', name(input)) ||
        original.text !== temp.text || prior.namedChildCount !== 2 ||
        prior.firstNamedChild.text !== bind.text || prior.lastNamedChild.text !== tail.text ||
        [name(input), temp.text].some(n => n === 'sort' || n === key.text) ||
        !top.some(n => plain(n, 'import', '"sort"')) || !plain(call, 'sort.Sort', argumentsOf(call)) ||
        !plain(convert, key, argumentsOf(convert)) || only(argumentsOf(convert))?.text !== temp.text) return false;
    const declared = named(top.filter(n => n.type === 'type_declaration').flatMap(n => n.namedChildren), key.text);
    if (!plain(declared, key.text, type(input).text)) return false;
    return [['Len', 0, 'int'], ['Less', 2, 'bool'], ['Swap', 2, undefined]].every(([method, count, ret]) => {
        const fn = unique(top, n => n.type === 'method_declaration' && name(n) === method &&
            type(only(field(n, 'receiver')))?.text === key.text);
        const params = parameters(fn);
        return params && field(fn, 'result')?.text === ret &&
            params.namedChildren.every(n => n.type === 'parameter_declaration' && type(n)?.text === 'int') &&
            params.namedChildren.reduce((size, p) => size + Math.max(1, p.childrenForFieldName('name').length), 0) === count;
    });
}

// A direct delegate constructor names a single method. Check the
// declaration, the selected method and the call against the same list.
function delegate(top, owner, statement, value) {
    const decl = only(statement);
    const local = decl?.lastNamedChild;
    const ctor = local?.lastNamedChild;
    const target = only(only(argumentsOf(ctor)));
    const key = name(local);
    if (!id(target) || !key || key === target.text || !plain(statement, decl, ';') ||
        !plain(decl, type(decl), local) || !plain(local, key, '=', ctor) ||
        !plain(ctor, 'new', type(decl)?.text, argumentsOf(ctor)) ||
        !plain(only(argumentsOf(ctor)), target) || !plain(value, key, argumentsOf(value))) return false;
    const callable = named(top, type(decl)?.text);
    const method = named(body(owner).namedChildren, target.text);
    return plain(callable, 'public', 'delegate', 'int', name(callable), parameters(callable), ';') &&
        fits(parameters(callable), argumentsOf(value), 'csharp') &&
        plain(method, 'public', 'static', 'int', target.text, parameters(method), body(method)) &&
        fits(parameters(method), argumentsOf(value), 'csharp');
}

function anonymous(top, statement, value) {
    const binding = field(statement, 'declarator');
    const ctor = field(binding, 'value');
    const typeName = type(statement)?.text;
    const key = name(value);
    if (!key || !typeName || name(binding) === '_' || !plain(statement, typeName, binding, ';') ||
        !plain(binding, field(binding, 'name'), '=', ctor) || !plain(value, name(binding), '.', key, '()') ||
        !plain(ctor, 'new', typeName, '()', ctor.lastNamedChild)) return false;
    const contract = named(top, typeName);
    const method = only(ctor.lastNamedChild);
    return plain(contract, 'interface', typeName, body(contract)) &&
        plain(only(body(contract)), 'int', key, '()', ';') &&
        plain(method, 'public', 'int', key, '()', body(method)) && literal(result(only(body(method))));
}

function localObject(syntax, top, caller, next) {
    if (next.namedChildCount !== 2 || caller.tree.rootNode.descendantsOfType('identifier').some(n =>
        n.text.startsWith('@') || n.text.includes('\\'))) return false;
    const owner = unique(top, n => sameNode(body(n), caller.parent));
    if (!owner || body(owner).namedChildren.some(n => n.type !== 'method_declaration')) return false;
    const value = result(next.lastNamedChild);
    if (syntax === 'java') return top.every(n => ['interface_declaration', 'class_declaration'].includes(n.type)) &&
        plain(owner, 'class', name(owner), body(owner)) && plain(caller, 'static', 'int', name(caller), '()', next) &&
        anonymous(top, next.firstNamedChild, value);
    return top.every(n => ['class_declaration', 'delegate_declaration'].includes(n.type)) &&
        plain(owner, 'public', 'static', 'class', name(owner), body(owner)) &&
        plain(caller, 'public', 'static', 'int', name(caller), '()', next) &&
        delegate(top, owner, next.firstNamedChild, value);
}

function settledChain(index, syntax, caller, prior, next, ordinary) {
    const root = caller.tree.rootNode;
    const top = root.namedChildren;
    if (syntax === 'rust') {
        const ret = field(caller, 'return_type');
        return ordinary && top.some(n => sameNode(n, caller)) && !!only(next) && ['bool', 'f64'].includes(ret?.text) &&
            plain(caller, 'pub', 'fn', name(caller), '()', '->', ret, next) &&
            top.every(n => ['function_item', 'struct_item', 'impl_item', 'enum_item'].includes(n.type)) &&
            !top.some(n => ['bool', 'f64', 'r#bool', 'r#f64'].includes(name(n))) &&
            !root.descendantsOfType(['attribute_item', 'inner_attribute_item']).length &&
            rustChain(top, only(next), ret.text);
    }
    if (syntax === 'go' && ordinary && top.every(n => ['package_clause', 'function_declaration',
        'type_declaration', 'method_declaration', 'import_declaration'].includes(n.type)) &&
        !top.some(n => n.type === 'import_declaration' && (!plain(n, 'import', only(n)) ||
            only(n)?.namedChildCount !== 1)) &&
        !['int', 'bool', 'string'].some(key => index.symbols.has(key))) {
        if (next.namedChildCount === 3 && goSort(top, caller, prior, next)) return true;
        // Removing the only import use in the old expression could leave
        // an unused-import error on a line outside the change.
        const old = result(only(prior));
        if (next.namedChildCount === 2 && old?.type === 'nil' && goCallback(top, caller, next)) return true;
        if (only(next) && goStringSlice(top, caller, old) &&
            goStringSlice(top, caller, result(only(next)))) return true;
    }
    if (!literal(result(only(prior)))) return false;
    if (syntax === 'java' || syntax === 'csharp') return ordinary && localObject(syntax, top, caller, next);
    const value = result(only(next));
    if (!value) return false;
    if (syntax === 'go') {
        if (index.symbols.has('int') || !top.every(n => ['package_clause', 'function_declaration',
            'type_declaration', 'method_declaration'].includes(n.type))) return false;
        if (caller.type === 'method_declaration') return fieldCall(syntax, top, caller, value);
        return ordinary && plain(caller, 'func', name(caller), '()', 'int', next) && projection(syntax, top, value);
    }
    if (syntax !== 'typescript' || !ordinary) return false;
    const declarations = top.map(n => plain(n, 'export', only(n)) ? only(n) : n);
    if (declarations.some(n => !['function_declaration', 'class_declaration'].includes(n.type))) return false;
    const ret = field(caller, 'return_type');
    const fitsCall = caller.type === 'method_definition' ? fieldCall(syntax, declarations, caller, value)
        : declarations.some(n => sameNode(n, caller)) && plain(caller, 'function', name(caller), '()', ret, next) &&
            only(ret)?.text === 'number' &&
            projection(syntax, declarations, value);
    return fitsCall && require('./typed-call-edit').closedModules(index);
}

module.exports = { settledChain };
