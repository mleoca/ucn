'use strict';

const { jsReachesScope } = require('./lexical-scope');
const { sameNode } = require('./utils');
const { JS_VALUE_WRAPPERS } = require('./static-js');

const field = (node, name) => node?.childForFieldName(name);
const property = node => node?.type === 'member_expression' &&
    field(node, 'property')?.type === 'property_identifier' && field(node, 'property').text;

// TypeScript can infer a local's type from an annotated field even when
// the local changes, e.g. for (let p = list.head; p; p = p.next).
// Resolve only direct local declarations. Every assignment must preserve
// the field's type. The normal project field lookup still owns p.x.m().
function fieldLocalResolver(root, { declarationVisibleAt, isFunctionNode, scopes }) {
    const types = new Map(), declarations = new Map(), memo = new Map();
    const ambiguous = new Set();
    if (root.hasError) return () => undefined;
    for (const def of root.descendantsOfType(['type_alias_declaration', 'interface_declaration',
        'class', 'class_declaration', 'abstract_class_declaration', 'type_parameter', 'import_specifier',
        'namespace_import', 'import_clause', 'enum_declaration'])) {
        const name = field(def, 'alias') || field(def, 'name') ||
            (def.firstNamedChild?.type === 'identifier' && def.firstNamedChild);
        if (!name) continue;
        const id = name.text;
        let parent = def.parent;
        if (parent?.type === 'ambient_declaration') parent = parent.parent;
        if (parent?.type === 'export_statement') parent = parent.parent;
        const body = field(def, 'body') || field(def, 'value');
        if (types.has(id) || parent?.type !== 'program' ||
            !['class_body', 'interface_body', 'object_type'].includes(body?.type)) {
            ambiguous.add(id);
        } else types.set(id, body);
    }
    for (const id of ambiguous) types.delete(id);

    function annotation(node, depth = 0) {
        if (depth > 16) return null;
        if (node?.type === 'type_identifier') return types.has(node.text) ? [node.text] : null;
        if (node?.type === 'literal_type' && ['null', 'undefined'].includes(node.text)) return [];
        if (!['type_annotation', 'union_type', 'parenthesized_type'].includes(node?.type)) return null;
        const result = [];
        for (const child of node.namedChildren) {
            if (child.type === 'comment') continue;
            const part = annotation(child, depth + 1);
            if (!part) return null;
            result.push(...part);
        }
        return result;
    }

    function memberType(owner, key) {
        if (!types.has(owner) || !key) return null;
        if (!declarations.has(owner)) {
            const members = new Map();
            for (const item of types.get(owner).namedChildren) {
                const name = field(item, 'name');
                if (!name) continue;
                if (name.type !== 'property_identifier') {
                    if (name.type === 'private_property_identifier') continue;
                    members.clear();
                    break;
                }
                const typed = ['property_signature', 'public_field_definition'].includes(item.type) &&
                    !item.children.some(child => child.type === 'static') &&
                    annotation(field(item, 'type'));
                members.set(name.text, !members.has(name.text) && typed?.length === 1 ? typed[0] : null);
            }
            declarations.set(owner, members);
        }
        return declarations.get(owner).get(key);
    }

    function sourceTypes(object, fn) {
        const params = field(fn, 'parameters')?.namedChildren || [];
        if (object.type === 'this') {
            const self = params.find(p => field(p, 'pattern')?.type === 'this');
            if (self) return annotation(field(self, 'type'));
            if (fn.type === 'method_definition' && fn.parent.type === 'class_body' &&
                !fn.children.some(c => c.type === 'static')) {
                const owner = field(fn.parent.parent, 'name')?.text;
                return sameNode(types.get(owner), fn.parent) ? [owner] : null;
            }
            // An ambient class declaration and its prototype method
            // implementation share the class's contextual this type.
            const left = field(fn.parent, 'left');
            const prototype = field(left, 'object');
            const owner = field(prototype, 'object');
            if (fn.type !== 'function_expression' || fn.parent.type !== 'assignment_expression' ||
                fn.parent.parent.parent?.type !== 'program' || property(prototype) !== 'prototype' ||
                owner?.type !== 'identifier' || !property(left)) return null;
            const body = types.get(owner.text);
            if (body?.parent.parent.type !== 'ambient_declaration') return null;
            let current = body;
            const visited = new Set();
            while (current?.type === 'class_body' && !visited.has(current.id)) {
                visited.add(current.id);
                const method = current.namedChildren.find(m => field(m, 'name')?.text === property(left));
                if (method) {
                    const typedSelf = field(method, 'parameters')?.namedChildren.some(p =>
                        field(p, 'pattern')?.type === 'this');
                    return method.type === 'method_signature' && !typedSelf &&
                        !method.children.some(c => c.type === 'static') ? [owner.text] : null;
                }
                const heritage = current.parent.namedChildren.find(c => c.type === 'class_heritage');
                const base = field(heritage?.namedChildren.find(c => c.type === 'extends_clause'), 'value');
                current = base?.type === 'identifier' && types.get(base.text);
            }
            return null;
        }
        if (object.type !== 'identifier' || !jsReachesScope(object, fn, scopes)) return null;
        const matches = params.filter(p => field(p, 'pattern')?.type === 'identifier' &&
            field(p, 'pattern').text === object.text);
        return matches.length === 1 ? annotation(field(matches[0], 'type')) : null;
    }

    const references = new Map();
    function reads(scope, name) {
        if (!references.has(scope.id)) {
            const names = new Map();
            for (const id of scope.descendantsOfType(['identifier', 'this', 'shorthand_property_identifier',
                'shorthand_property_identifier_pattern', 'with_statement'])) {
                const key = id.text;
                if (id.type === 'with_statement' || key === 'eval') {
                    references.set(scope.id, null);
                    return null;
                }
                if (!names.has(key)) names.set(key, []);
                names.get(key).push(id);
            }
            references.set(scope.id, names);
        }
        const names = references.get(scope.id);
        return names && (names.get(name) || []);
    }

    // Reject a cast, write or escaped alias of the value or field.
    // Unknown assignment patterns count as writes too. Return the plain
    // assignments to the binding for the recurrence check below.
    function effects(scope, name, keys, method = null, { steps, aliases, advance } = {}) {
        const ids = reads(scope, name);
        if (!ids) return { unsafe: 0 };
        const writes = [];
        for (const id of ids) {
            if (sameNode(id, advance)) continue;
            if (id.type.startsWith('shorthand')) return { unsafe: id.startIndex, writes };
            let value = id, key, member;
            while (JS_VALUE_WRAPPERS.has(value.parent?.type) ||
                ['member_expression', 'subscript_expression'].includes(value.parent?.type) &&
                sameNode(field(value.parent, 'object'), value)) {
                value = value.parent;
                if (value.type === 'parenthesized_expression') continue;
                if (value.type !== 'member_expression') return { unsafe: id.startIndex, writes };
                const slot = property(value);
                if (!slot) return { unsafe: id.startIndex, writes };
                if (!key) key = slot;
                else member ||= slot;
            }
            if (key && !keys.has(key)) continue;
            // A write to item.state cannot replace item or item.run.
            if (member && method && method !== member && !keys.has(member) && member !== '__proto__') continue;
            const parent = value.parent;
            if (parent?.type === 'arguments') {
                // Passing the binding into the call being typed cannot
                // change which method has already been selected. Other
                // helpers can mutate the object before its next use.
                const callee = field(parent.parent, 'function');
                const receiver = field(callee, 'object');
                if (!method || key || property(callee) !== method || !keys.has(property(receiver)) ||
                    field(receiver, 'object')?.text !== name) return { unsafe: id.startIndex, writes };
            } else if (parent?.type === 'variable_declarator' && sameNode(field(parent, 'value'), value)) {
                if (aliases && field(parent, 'name')?.type === 'identifier') aliases.push(parent);
                if (!key || member || method && !steps?.has(parent.id) ||
                    aliases && field(parent, 'name')?.type !== 'identifier') {
                    return { unsafe: id.startIndex, writes };
                }
            } else if (['array', 'pair', 'spread_element', 'yield_expression', 'return_statement',
                'ternary_expression', 'binary_expression'].includes(parent?.type) &&
                !['===', '!==', '==', '!='].includes(field(parent, 'operator')?.type)) {
                return { unsafe: id.startIndex, writes };
            } else if (parent?.type === 'assignment_expression' && sameNode(field(parent, 'right'), value) &&
                (!key || member || field(parent, 'left')?.text !== name)) {
                return { unsafe: id.startIndex, writes };
            } else if (parent?.type === 'assignment_expression' && sameNode(field(parent, 'left'), value)) {
                if (value.type !== 'identifier') return { unsafe: id.startIndex, writes };
                writes.push(parent);
            } else if (['array_pattern', 'object_pattern', 'pair_pattern', 'assignment_pattern',
                'rest_pattern', 'update_expression', 'for_in_statement', 'augmented_assignment_expression'].includes(parent?.type) ||
                parent?.type === 'unary_expression' && parent.firstChild.type === 'delete') return { unsafe: id.startIndex, writes };
        }
        return { unsafe: Infinity, writes };
    }

    // The source is shared by many declarations in a single function.
    // Index the first unsafe position once. A later write of the source
    // slot does not replace the value already captured by a local.
    const stableUntil = new Map();
    const nestedFunctions = new Map();
    function stableSource(fn, object, slot, decl, scope, name, keys, method) {
        const key = [fn.id, object.text, slot, ...keys, method].join(':');
        if (!stableUntil.has(key)) {
            const aliases = [];
            const result = effects(fn, object.text, new Set([slot]), null, { aliases });
            // A second capture of the same field can replace a method
            // through the first one's alias. All such locals must agree
            // that the selected field is stable.
            const safe = aliases.length < 2 || aliases.every(binding => {
                const name = field(binding, 'name').text;
                return binding.parent.type === 'lexical_declaration' &&
                    effects(binding.parent.parent, name, keys, method).unsafe === Infinity;
            });
            stableUntil.set(key, safe ? result.writes?.[0]?.startIndex ?? result.unsafe : 0);
        }
        const position = stableUntil.get(key);
        if (position === Infinity) return true;
        if (position < decl.startIndex) return false;
        // A later use through the source can change the captured
        // object's members while the local is still live.
        if (position < scope.endIndex) {
            const ids = reads(scope, name);
            let last = ids?.at(-1);
            if (!last || scope.type === 'for_statement') return false;
            while (last.parent && !sameNode(last.parent, scope)) last = last.parent;
            if (position < last.endIndex) return false;
        }
        // A syntactically later write can run first in a closure or on
        // another iteration. A for initializer itself runs just once.
        if (!nestedFunctions.has(fn.id)) {
            nestedFunctions.set(fn.id, field(fn, 'body').descendantsOfType([
                'arrow_function', 'function_expression', 'function_declaration', 'method_definition',
                'generator_function', 'generator_function_declaration',
            ]).length > 0);
        }
        if (nestedFunctions.get(fn.id)) return false;
        for (let child = decl, p = decl.parent; p && !sameNode(p, fn); child = p, p = p.parent) {
            if (['while_statement', 'do_statement', 'for_in_statement'].includes(p.type) ||
                p.type === 'for_statement' && !sameNode(field(p, 'initializer'), child)) return false;
        }
        return true;
    }

    function resolve(decl, scope, name, accessed, method) {
        const value = field(decl, 'value');
        if (decl.parent.type !== 'lexical_declaration' || field(decl, 'type') ||
            !property(value) || field(decl, 'name')?.type !== 'identifier') return;
        const object = field(value, 'object');
        let fn = object.parent;
        while (fn && !isFunctionNode(fn)) fn = fn.parent;
        if (!field(fn, 'body')) return;
        const owners = sourceTypes(object, fn);
        if (!owners?.length) return;
        const slots = owners.map(owner => memberType(owner, property(value)));
        const type = slots[0];
        if (!type || slots.some(slot => slot !== type) || !memberType(type, accessed)) return;
        const keys = new Set([accessed]), steps = new Map();
        // The link used by the next step is a dependency too.
        const { writes, unsafe } = effects(scope, name, keys, method);
        if (unsafe !== Infinity) return;
        for (const write of writes) {
            const target = field(write, 'left');
            if (write.type !== 'assignment_expression' || !jsReachesScope(target, scope, scopes)) return;
            let source = field(write, 'right');
            if (source?.type === 'identifier') {
                const alias = declarationVisibleAt(source, source.text)?.declarator;
                if (!alias || alias.endIndex >= source.startIndex || alias.parent.firstChild.type !== 'const' ||
                    field(alias, 'name')?.type !== 'identifier' || field(alias, 'type') ||
                    !jsReachesScope(source, alias.parent.parent, scopes)) return;
                steps.set(alias.id, source);
                source = field(alias, 'value');
            }
            const base = field(source, 'object');
            if (base?.type !== 'identifier' || base.text !== name || !jsReachesScope(base, scope, scopes) ||
                memberType(type, property(source)) !== type) return;
            keys.add(property(source));
        }
        if (keys.size > 1 && effects(scope, name, keys, method, { steps }).unsafe !== Infinity) return;
        // A saved link can itself be mutated before it becomes the next
        // receiver. Only its direct assignment back is allowed to escape.
        for (const advance of steps.values()) {
            const alias = declarationVisibleAt(advance, advance.text).declarator;
            if (effects(alias.parent.parent, advance.text, keys, method, { advance }).unsafe !== Infinity) return;
        }
        if (!stableSource(fn, object, property(value), decl, scope, name, keys, method)) return;
        return type;
    }

    if (types.size === 0) return () => undefined;
    return ref => {
        const name = ref.text;
        const binding = declarationVisibleAt(ref, name);
        let decl = binding?.declarator;
        if (binding?.kind === 'loop') {
            let loop = ref.parent;
            while (loop && loop.type !== 'for_statement' && loop.type !== 'for_in_statement') loop = loop.parent;
            decl = field(loop, 'initializer')?.namedChildren.find(child => field(child, 'name')?.text === name);
        }
        const scope = decl?.parent.parent;
        if (!scope || !['statement_block', 'for_statement'].includes(scope.type) ||
            ref.startIndex < decl.endIndex || !jsReachesScope(ref, scope, scopes)) return;
        const accessed = property(ref.parent);
        const method = property(ref.parent.parent);
        if (!method) return;
        const key = decl.id + ':' + accessed + ':' + method;
        if (!memo.has(key)) memo.set(key, resolve(decl, scope, name, accessed, method));
        return memo.get(key);
    };
}

module.exports = { fieldLocalResolver };
