/**
 * A sufficient condition for adding a TypeScript method without changing
 * any existing obligation. Account for the class AND values whose type is
 * inferred from it. Neither a private field nor a lack of references to
 * the method says anything about `keyof typeof instance`.
 */
'use strict';

const { langTraits } = require('./index');
const { sameNode } = require('./utils');
const { checkDirectiveComment } = require('./javascript');

function topLevel(node) {
    return node?.parent?.type === 'program' ||
        (node?.parent?.type === 'export_statement' && node.parent.parent?.type === 'program');
}

// Read the *key*, not its source spelling. Only token forms with the same
// interpretation in TS and JSON/Number. No evaluation of computed keys.
function keyOf(node) {
    if (!node) return null;
    const token = node.text;
    if (node.type === 'number') {
        if (token.startsWith('0') && token.length > 1 && !['x', 'b', 'o'].includes(token[1].toLowerCase())) return null;
        return Number.isSafeInteger(Number(token)) ? String(Number(token)) : null;
    }
    if (!['string', 'property_identifier'].includes(node.type)) return null;
    if (!token.includes('\\')) return node.type === 'string' ? token.slice(1, -1) : token;
    try {
        return JSON.parse(node.type === 'string' ? token : '"' + token + '"');
    } catch (_) { return null; }
}

function primitive(node) {
    if (node?.type === 'number' && keyOf(node) !== null) return 'number';
    if (node?.type === 'string' && !node.text.includes('\\')) return 'string';
    if (node?.type === 'true' || node?.type === 'false') return 'boolean';
    return null;
}

// A plain zero-argument method returning a primitive or a factory
// constructing its own class. Read the body too: a return annotation
// alone is not evidence that the implementation satisfies it.
function methodResult(method, owner, factoryAllowed) {
    if (method.type !== 'method_definition' || method.childForFieldName('parameters')?.namedChildCount !== 0) return null;
    const tokens = method.children.slice();
    if (tokens[0].type === 'accessibility_modifier' && tokens[0].text === 'public') tokens.shift();
    if (tokens[0].type === 'static') tokens.shift();
    if (!sameNode(tokens[0], method.childForFieldName('name')) ||
        tokens.length !== (method.childForFieldName('return_type') ? 4 : 3)) return null;
    const body = method.childForFieldName('body');
    const exit = body?.firstNamedChild;
    if (body?.namedChildCount !== 1 || exit?.type !== 'return_statement' || exit.namedChildCount !== 1) return null;
    const value = exit.firstNamedChild;
    const annotation = method.childForFieldName('return_type')?.firstNamedChild;
    const type = primitive(value);
    if (type && (!annotation || annotation.text === type)) return { type };
    if (factoryAllowed && value.type === 'new_expression' && value.childForFieldName('constructor')?.text === owner &&
        value.childForFieldName('arguments')?.namedChildCount === 0 && !value.childForFieldName('type_arguments') &&
        (!annotation || annotation.text === owner)) return { factory: true };
    return null;
}

function compatibleLiteral(value, key, result, isStatic) {
    if (value?.type !== 'object') return false;
    if (isStatic) return true; // An instance owes nothing to a static addition.
    let matched = false;
    for (const pair of value.namedChildren) {
        if (pair.type === 'comment') continue;
        if (pair.type !== 'pair') return false;
        const name = keyOf(pair.childForFieldName('key'));
        if (name === null) return false;
        if (name !== key) continue;
        const fn = pair.childForFieldName('value');
        if (matched || fn?.type !== 'arrow_function' || fn.children.length !== 3 ||
            fn.childForFieldName('parameters')?.namedChildCount !== 0 ||
            primitive(fn.childForFieldName('body')) !== result.type) return false;
        matched = true;
    }
    return matched;
}

// Cache only a negative syntax fact for an indexed revision. No tree, import
// resolution or answer survives an operation. A new entry or hash means the
// source must be inspected again, even if its ordinary imports are unchanged.
const isolatedSyntax = new WeakMap();

function inspectModule(entry, rootOf, targets) {
    if (entry.hash && isolatedSyntax.get(entry) === entry.hash) return true;
    const tree = rootOf(entry.path, false);
    if (!tree || tree.hasError || !tree.namedChildren.some(c =>
        c.type === 'export_statement' || c.type === 'import_statement')) return false;
    let hasSource = false;
    for (const n of tree.descendantsOfType(['import', 'export_statement', 'ambient_declaration',
        'identifier', 'comment'])) {
        if (n.type === 'comment') {
            if (checkDirectiveComment(n.text) || n.text.startsWith('///')) return false;
        } else if (n.type === 'identifier') {
            if (n.text.includes('\\') || ['require', 'eval', 'module'].includes(n.text)) return false;
        } else if (n.type === 'ambient_declaration') return false;
        else {
            const stmt = n.type === 'import' ? n.parent : n;
            if (stmt.type === 'export_statement' && !stmt.childForFieldName('source')) continue;
            const src = stmt.childForFieldName('source');
            if (src?.type !== 'string') return false;
            const source = src.text.slice(1, -1);
            const resolved = entry.moduleResolved?.[source];
            if (!(source.startsWith('./') || source.startsWith('../')) || !resolved) return false;
            targets?.add(resolved);
            hasSource = true;
        }
    }
    if (!hasSource && entry.hash) isolatedSyntax.set(entry, entry.hash);
    return true;
}

// Module scope isolates namesakes. An exported instance still carries
// its inferred type to importers. Withhold on an inbound or unresolved
// edge, including type-only import(), re-exports and module augmentation.
function incomingModules(index, rootOf) {
    const targets = new Set();
    for (const entry of index.files.values()) {
        if (typeof langTraits(entry.language)?.classMemberRole !== 'function') return null;
        for (const source of entry.imports || []) {
            if (!(source.startsWith('./') || source.startsWith('../')) || !entry.moduleResolved?.[source]) return null;
            targets.add(entry.moduleResolved[source]);
        }
    }
    for (const entry of index.files.values()) {
        if (!inspectModule(entry, rootOf, targets)) return null;
    }
    return targets;
}

function closedModule(index, owner, rootOf) {
    if (index.exportGraph?.get(owner.file)?.size) return false;
    const memo = index._opMemo?.('tsIncomingModules');
    const targets = memo?.has('targets') ? memo.get('targets') : incomingModules(index, rootOf);
    memo?.set('targets', targets);
    return !!targets && !targets.has(owner.relativePath);
}

// An inherited obligation is open unless its entire base is here too.
// Only local, unmerged bases with readable members are admitted.
function classChain(root, node) {
    const chain = [];
    let current = node;
    while (current) {
        if (!topLevel(current) || current.type !== 'class_declaration' || current.childForFieldName('type_parameters') ||
            chain.some(c => sameNode(c, current))) return null;
        chain.push(current);
        const heritage = current.namedChildren.find(c => c.type === 'class_heritage');
        if (!heritage) break;
        const clause = heritage.firstNamedChild;
        const base = clause.childForFieldName('value');
        if (heritage.namedChildCount !== 1 || clause.type !== 'extends_clause' ||
            clause.namedChildCount !== 1 || base?.type !== 'identifier') return null;
        current = root.namedChildren.find(c => c.type === 'class_declaration' &&
            c.childForFieldName('name')?.text === base.text);
        if (!current) return null;
    }
    return chain;
}

function classMethodShapeSafe({ index, rootOf, owner, node, definition, member }) {
    if (member.hidden || member.role === 'optional') return false;
    const root = rootOf(owner.file);
    if (!root || root.hasError || langTraits(index.files.get(owner.file)?.language)?.declarationFilePattern?.test(owner.file)) return false;
    const body = node.childForFieldName('body');
    const method = body.namedChildren.find(m => m.childForFieldName('name')?.text === definition.name &&
        m.startPosition.row + 1 <= definition.startLine && m.endPosition.row + 1 >= definition.startLine);
    const key = keyOf(method?.childForFieldName('name'));
    if (!key || ['then', 'toJSON', 'prototype'].includes(key) || Object.hasOwn(Object.prototype, key) ||
        Object.hasOwn(Function.prototype, key)) return false;
    const chain = classChain(root, node);
    if (!chain) return false;
    const isStatic = member.role === 'static';
    const result = methodResult(method, owner.name, isStatic && chain.length === 1);
    if (!result) return false;
    let exported = chain.some(type => type.parent.type === 'export_statement');
    const names = new Set([owner.name]);
    const accepted = new Set();
    const fields = new Set();
    for (const type of chain) {
        const name = type.childForFieldName('name');
        names.add(name.text);
        accepted.add(name.id);
        const base = type.namedChildren.find(c => c.type === 'class_heritage')?.firstNamedChild.childForFieldName('value');
        if (base) accepted.add(base.id);
        for (const m of type.childForFieldName('body').namedChildren) {
            if (m.type === 'comment' || sameNode(m, method)) continue;
            const other = keyOf(m.childForFieldName('name'));
            if (!['public_field_definition', 'method_definition'].includes(m.type) ||
                other === null || other === key || (result.factory && other === 'constructor')) return false;
            if (m.type === 'public_field_definition' && primitive(m.childForFieldName('value'))) fields.add(other);
            // A constructor parameter can also declare a field.
            for (const param of m.childForFieldName('parameters')?.namedChildren || []) {
                const pattern = param.childForFieldName('pattern');
                if (pattern?.text === key) return false;
                if (other === 'constructor' && pattern?.type === 'identifier' &&
                    param.namedChildren.some(c => c.type === 'accessibility_modifier') &&
                    param.childForFieldName('type')?.firstNamedChild.type === 'predefined_type') fields.add(pattern.text);
            }
        }
    }
    if (result.factory) {
        for (const ref of method.descendantsOfType(['type_identifier', 'identifier'])) accepted.add(ref.id);
    }

    // Only top-level const products, never passed, copied, enumerated or
    // used as a type. The final pass checks all their names together.
    for (const decl of root.descendantsOfType('variable_declarator')) {
        const value = decl.childForFieldName('value');
        const annotation = decl.childForFieldName('type')?.firstNamedChild;
        const ctor = value?.type === 'new_expression' ? value.childForFieldName('constructor') : null;
        const instance = ctor?.type === 'identifier' && ctor.text === owner.name;
        const typed = annotation?.type === 'type_identifier' && annotation.text === owner.name;
        if (!instance && !typed) continue;
        const binding = decl.childForFieldName('name');
        if (binding.type !== 'identifier' || !topLevel(decl.parent) || decl.parent.firstChild.type !== 'const' ||
            (annotation && !typed) || (!instance && !compatibleLiteral(value, key, result, isStatic))) return false;
        if (decl.parent.parent.type === 'export_statement') exported = true;
        names.add(binding.text);
        accepted.add(binding.id);
        if (instance) accepted.add(ctor.id);
        if (typed) accepted.add(annotation.id);
    }
    for (const ref of root.descendantsOfType(['identifier', 'type_identifier', 'shorthand_property_identifier',
        'shorthand_property_identifier_pattern', 'this', 'this_type', 'decorator', 'meta_property'])) {
        if (['decorator', 'this_type', 'meta_property'].includes(ref.type)) return false;
        if (ref.type === 'this') {
            const property = keyOf(ref.parent.childForFieldName('property'));
            if (ref.parent.type !== 'member_expression' || !fields.has(property) || property === 'prototype' ||
                Object.hasOwn(Object.prototype, property) || Object.hasOwn(Function.prototype, property)) return false;
            continue;
        }
        if (ref.text.includes('\\')) return false;
        if (!names.has(ref.text) || accepted.has(ref.id)) continue;
        // A qualified type's right-hand side is a property of the
        // namespace, never the unqualified class binding.
        if (ref.parent.type === 'nested_type_identifier' && sameNode(ref.parent.childForFieldName('name'), ref)) continue;
        return false;
    }
    // All uses, including export lists, have now been counted. A class
    // and products confined to an external module cannot be observed by
    // its importers. Otherwise check the whole incoming module graph.
    if (!exported) return inspectModule(index.files.get(owner.file), rootOf);
    return closedModule(index, owner, rootOf);
}

// When a class or interface and the literals typed by it change together,
// no row alone establishes that the edit fits. Compare the two trees as a
// unit. Admit only one member insertion and, in each changed literal, the
// corresponding property insertion. The proof covers these exact rows.
const memberTypes = new Set(['number', 'string', 'boolean']);
const field = (node, key) => node?.childForFieldName(key);
const declaration = node => node.type === 'export_statement' ? field(node, 'declaration') : node;
const signature = node => node.children.map(n => n.type).join(' ');
const proofKey = node => field(node, 'name').text + '\0' + (node.startPosition.row + 1);

function insertion(before, after) {
    if (!before || !after || before.type !== after.type || before.namedChildCount + 1 !== after.namedChildCount) return null;
    const old = before.namedChildren;
    let added = null;
    let i = 0;
    for (const child of after.namedChildren) {
        if (old[i]?.type === child.type && old[i].text === child.text) i++;
        else if (added) return null;
        else added = child;
    }
    return added;
}

function addedMember(previous, current) {
    const owner = declaration(current);
    const old = declaration(previous);
    if (!owner || !old || current.type !== previous.type || signature(old) !== signature(owner) ||
        !['class type_identifier class_body', 'interface type_identifier interface_body'].includes(signature(owner)) ||
        field(old, 'name').text !== field(owner, 'name').text) return null;
    if (owner.parent.type === 'export_statement' && signature(current) !== signature(previous)) return null;
    const member = insertion(field(old, 'body'), field(owner, 'body'));
    const name = field(member, 'name');
    if (!name || name.text.includes('\\')) return null;
    // A concrete overload group must be contiguous. Even an optional
    // field breaks it if inserted before the implementation.
    if (owner.type === 'class_declaration') {
        let prior = member.previousNamedSibling;
        while (prior?.type === 'comment') prior = prior.previousNamedSibling;
        if (prior?.type === 'method_signature' || prior?.type === 'decorator') return null;
    }
    const key = name.text;
    const isPrivate = name.type === 'private_property_identifier';
    if (isPrivate) {
        if (member.firstChild.type !== 'static' || key === '#constructor') return null;
    } else if (name.type !== 'property_identifier' || Object.hasOwn(Object.prototype, key) ||
        Object.hasOwn(Function.prototype, key) || ['then', 'toJSON', 'prototype'].includes(key)) return null;
    for (const other of field(old, 'body').namedChildren) {
        if (other.type === 'comment') continue;
        const token = field(other, 'name');
        if (token?.type !== 'property_identifier' || token.text.includes('\\') || token.text === key ||
            token.text === 'constructor') return null;
    }
    if (member.type === 'method_definition') {
        const result = methodResult(member, null, false);
        if (!result || (!isPrivate && member.children.some(c => c.type === 'static'))) return null;
        return { owner, member, key, required: true, isPrivate, returns: result.type };
    }
    if (member.type === 'method_signature') {
        const optional = signature(member) === 'property_identifier ? formal_parameters type_annotation';
        const returns = field(member, 'return_type')?.firstNamedChild?.text;
        if (!(optional || (owner.type === 'interface_declaration' &&
            signature(member) === 'property_identifier formal_parameters type_annotation')) ||
            field(member, 'parameters').namedChildCount || !memberTypes.has(returns)) return null;
        return { owner, member, key, required: !optional, returns };
    }
    if (member.type === 'public_field_definition' &&
        ((signature(member) === 'property_identifier ? type_annotation' && memberTypes.has(field(member, 'type')?.firstNamedChild?.text)) ||
         (signature(member) === 'static property_identifier = ' + field(member, 'value')?.type && primitive(field(member, 'value'))))) {
        return { owner, member, key, required: false };
    }
    return null;
}

function constBinding(node) {
    const stmt = declaration(node);
    if (stmt?.type !== 'lexical_declaration' || stmt.firstChild.type !== 'const' || stmt.namedChildCount !== 1) return null;
    const variable = stmt.firstNamedChild;
    return field(variable, 'name')?.type === 'identifier' ? variable : null;
}

function literalFits(value, addition, bindings, accepted, restricted) {
    if (value?.type !== 'object') return false;
    const keys = new Set();
    function read(pair, spread) {
        if (pair.type === 'comment') return true;
        if (pair.type !== 'pair') return false;
        const key = field(pair, 'key');
        if (key.type !== 'property_identifier' || keys.has(key.text) || key.text.includes('\\') || key.text === '__proto__') return false;
        keys.add(key.text);
        if (key.text !== addition.key) return true;
        if (!addition.required) return false;
        accepted.add(key.id);
        if (spread) addition.providedBySpread = true;
        let fn = field(pair, 'value');
        if (!spread && fn.type === 'identifier') {
            const binding = bindings.get(fn.text);
            if (!binding || field(binding, 'type') || binding.endIndex > value.startIndex) return false;
            fn = field(binding, 'value');
        }
        return fn?.type === 'arrow_function' && fn.children.length === 3 &&
            field(fn, 'parameters')?.namedChildCount === 0 && primitive(field(fn, 'body')) === addition.returns;
    }
    for (const pair of value.namedChildren) {
        if (pair.type === 'spread_element') {
            const ref = pair.firstNamedChild;
            const source = ref?.type === 'identifier' && bindings.get(ref.text);
            const object = source && field(source, 'value');
            if (pair.namedChildCount !== 1 || object?.type !== 'object' || field(source, 'type') ||
                source.endIndex > value.startIndex || source.parent.parent.type === 'export_statement' ||
                !object.namedChildren.every(p => read(p, true))) return false;
            // A spread source cannot be mutated through another alias.
            restricted.add(ref.text);
            accepted.add(ref.id);
            accepted.add(field(source, 'name').id);
        } else if (!read(pair, false)) return false;
    }
    return !addition.required || keys.has(addition.key);
}

// A public constructor property can become readonly only if every
// reachable value is used solely to read the property. An optional
// interface slot can widen if it is never observed and the whole input
// still travels as a plain literal. Neither proof permits a type query,
// alias, re-export, destructuring or a value escaping via another API.
const one = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;
const simpleRead = (node, key) => {
    const access = node.parent;
    if (access.type !== 'member_expression' || !sameNode(field(access, 'object'), node) ||
        field(access, 'property')?.text !== key) return false;
    return ['binary_expression', 'return_statement'].includes(access.parent.type) ||
        (access.parent.type === 'variable_declarator' && sameNode(field(access.parent, 'value'), access));
};

function readonlyChange(owner, old) {
    if (signature(owner) !== 'class type_identifier class_body') return;
    const methods = field(owner, 'body').namedChildren;
    if (methods.some(m => m.type !== 'method_definition')) return;
    const ctor = methods.find(m => field(m, 'name')?.text === 'constructor');
    const param = one(field(ctor, 'parameters'));
    if (!param || signature(param) !== 'accessibility_modifier readonly identifier type_annotation' ||
        param.firstChild.text !== 'public' || !memberTypes.has(one(field(param, 'type'))?.text)) return;
    // Remove exactly the new token and the space it introduced.
    const pos = param.child(1).startIndex - owner.startIndex;
    if (owner.text.slice(0, pos) + owner.text.slice(pos + 'readonly'.length).trimStart() !== old.text) return;
    const key = field(param, 'pattern').text;
    if (owner.descendantsOfType(['this', 'this_type', 'meta_property']).some(ref => ref.type !== 'this' || !simpleRead(ref, key))) return;
    const proof = new Map([
        [proofKey(ctor), new Set(['header'])],
        [key + '\0' + (param.startPosition.row + 1), new Set(['value-change'])],
    ]);
    return { key, proof };
}

function widenedInput(owner, old) {
    if (signature(owner) !== 'interface type_identifier interface_body') return;
    const members = field(owner, 'body').namedChildren;
    const previous = field(old, 'body')?.namedChildren;
    if (!previous || members.length !== previous.length || members.some(n => n.type !== 'property_signature')) return;
    const slot = members.find((n, i) => n.text !== previous[i].text);
    if (!slot || signature(slot) !== 'property_identifier ? type_annotation') return;
    const union = one(field(slot, 'type'));
    if (union?.type !== 'union_type' || union.namedChildCount !== 2 ||
        !memberTypes.has(union.firstNamedChild.text) ||
        !(memberTypes.has(union.lastNamedChild.text) || primitive(one(union.lastNamedChild)))) return;
    if (owner.text.slice(0, union.firstNamedChild.endIndex - owner.startIndex) +
        owner.text.slice(union.endIndex - owner.startIndex) !== old.text) return;
    const key = field(slot, 'name').text;
    const proof = new Map([
        [proofKey(owner), new Set(['declaration-change'])],
        [proofKey(slot), new Set(['value-change'])],
    ]);
    return { key, proof, input: true };
}

// The complete boundary of the input is a single typed parameter. Its
// uses must be direct reads of unchanged, explicitly primitive fields.
function inputReader(fn, owner, key) {
    if (fn?.type !== 'function_declaration' || signature(fn) !== 'function identifier formal_parameters statement_block') return;
    const arg = one(field(fn, 'parameters'));
    if (!arg || signature(arg) !== 'identifier type_annotation' ||
        one(field(arg, 'type'))?.text !== field(owner, 'name').text) return;
    const name = field(arg, 'pattern').text;
    const fields = new Set(field(owner, 'body').namedChildren
        .filter(n => memberTypes.has(one(field(n, 'type'))?.text)).map(n => field(n, 'name').text));
    fields.delete(key);
    const exit = one(field(fn, 'body')), read = one(exit);
    if (exit?.type !== 'return_statement' || read?.type !== 'member_expression' ||
        field(read, 'object')?.text !== name || !fields.has(field(read, 'property')?.text)) return;
    return field(fn, 'name')?.text;
}

function readOnlyConsumer(root, exposed, change) {
    const refs = new Set(), instances = new Set();
    for (const stmt of root.namedChildren) {
        if (stmt.type === 'import_statement') {
            const spec = one(one(stmt.firstNamedChild));
            if (spec?.type !== 'import_specifier' || one(spec)?.text !== exposed) return false;
            refs.add(one(spec).id);
            continue;
        }
        const binding = constBinding(stmt);
        const value = field(binding, 'value');
        if (!binding || !value || field(binding, 'type')) return false;
        if (change.input) {
            const arg = one(field(value, 'arguments')), callee = field(value, 'function');
            if (value.type !== 'call_expression' || callee?.text !== exposed || arg?.type !== 'object' ||
                arg.namedChildren.some(n => n.type !== 'pair' || field(n, 'key')?.type !== 'property_identifier' ||
                    !primitive(field(n, 'value')))) return false;
            refs.add(callee.id);
        } else if (value.type === 'new_expression') {
            const target = field(value, 'constructor');
            if (target?.text !== exposed || stmt.type === 'export_statement') return false;
            const name = field(binding, 'name');
            instances.add(name.text);
            refs.add(target.id);
            refs.add(name.id);
        } else if (value.type !== 'member_expression') return false;
    }
    for (const n of root.descendantsOfType(['identifier', 'type_identifier', 'shorthand_property_identifier',
        'shorthand_property_identifier_pattern'])) {
        if (refs.has(n.id)) continue;
        if (n.text === exposed || (instances.has(n.text) && !simpleRead(n, change.key))) return false;
    }
    return true;
}

function compatibleShape(index, entry, base, root, rootOf) {
    if (root.namedChildCount > 2) return;
    const at = root.namedChildren.findIndex((n, i) => n.text !== base.namedChild(i).text);
    if (at < 0 || root.namedChild(at).type !== 'export_statement') return;
    const owner = declaration(root.namedChild(at)), old = declaration(base.namedChild(at));
    if (!old || !owner || old.type !== owner.type || !['class_declaration', 'interface_declaration'].includes(owner.type)) return;
    if (root.text.slice(0, owner.startIndex) !== base.text.slice(0, old.startIndex) ||
        root.text.slice(owner.endIndex) !== base.text.slice(old.endIndex)) return;
    const change = readonlyChange(owner, old) || widenedInput(owner, old);
    if (!change || root.namedChildCount !== (change.input ? 2 : 1)) return;
    const key = field(owner, 'name').text;
    const exposed = change.input ? inputReader(declaration(root.namedChild(1 - at)), owner, change.key) : key;
    if (!exposed || root.descendantsOfType(['identifier', 'type_identifier', 'shorthand_property_identifier'])
        .filter(n => n.text === key || n.text === exposed).length !== (change.input ? 3 : 1)) return;
    if (!require('../core/typed-call-edit').closedModules(index)) return;
    for (const source of index.files.values()) {
        const targets = new Set();
        if (!inspectModule(source, rootOf, targets)) return;
        if (source.path === entry.path || targets.has(entry.relativePath)) {
            const tree = rootOf(source.path);
            if (!tree || tree.descendantsOfType(['identifier', 'type_identifier', 'property_identifier',
                'shorthand_property_identifier', 'shorthand_property_identifier_pattern']).some(n => n.text.includes('\\'))) return;
            if (source.path !== entry.path && !readOnlyConsumer(tree, exposed, change)) return;
        }
    }
    return change.proof;
}

function provedMemberAddition({ index, file, before, addition: adding = true }) {
    const entry = index.files.get(file);
    const traits = langTraits(entry.language);
    if (traits.declarationFilePattern?.test(file)) return;
    const { parseRevision } = require('../core/change-kinds');
    const rootOf = path => {
        try {
            return index._getParsedTree(path, index._readFile(path), index.files.get(path).language)?.rootNode;
        } catch { return null; } // A missing sibling invalidates the proof.
    };
    const root = rootOf(file);
    if (!root || root.hasError || !root.namedChildren.some(n => n.type === 'export_statement' || n.type === 'import_statement')) return;
    const base = parseRevision(before, entry.language);
    if (!base || base.hasError || root.namedChildCount !== base.namedChildCount) return;
    if (!adding) return compatibleShape(index, entry, base, root, rootOf);
    const previous = base.namedChildren;
    const current = root.namedChildren;
    const bindings = new Map();
    const changed = [];
    let addition;
    for (const [i, node] of current.entries()) {
        const binding = constBinding(node);
        if (binding) bindings.set(field(binding, 'name').text, binding);
        if (node.text === previous[i].text) continue;
        const candidate = addedMember(previous[i], node);
        if (candidate) {
            if (addition) return;
            addition = candidate;
        } else changed.push(i);
    }
    if (!addition) return;
    const { textOnly, opaque } = require('../core/source-universe').universe(index);
    if (textOnly.length || opaque.length) return;
    const { owner, member, key, isPrivate } = addition;
    const proof = new Map();
    const reasons = new Set(['shape-of-existing-type', 'new-requirement', 'field-of-existing-type']);
    proof.set(proofKey(member), reasons);
    proof.set(proofKey(owner), new Set(['declaration-change']));
    // A static #method is lexically private, even to a structural value
    // assigned to typeof C. TypeScript private and protected are different.
    if (isPrivate) {
        if (!changed.length && root.descendantsOfType('private_property_identifier').length === 1 &&
            !root.descendantsOfType('comment').some(n => checkDirectiveComment(n.text))) return proof;
        return;
    }
    const name = field(owner, 'name');
    const accepted = new Set([name.id, field(member, 'name').id]);
    const restricted = new Set([name.text]);
    const updated = new Set(changed);
    for (const [i, stmt] of current.entries()) {
        const binding = constBinding(stmt);
        const annotation = field(binding, 'type')?.firstNamedChild;
        if (annotation?.type !== 'type_identifier' || annotation.text !== name.text) continue;
        const value = field(binding, 'value');
        if (!literalFits(value, addition, bindings, accepted, restricted)) return;
        const variable = field(binding, 'name');
        restricted.add(variable.text);
        accepted.add(variable.id);
        accepted.add(annotation.id);
        if (updated.delete(i)) {
            const old = constBinding(previous[i]);
            if (!old || stmt.type !== previous[i].type || signature(stmt) !== signature(previous[i]) || signature(binding) !== signature(old) ||
                field(old, 'name').text !== variable.text || field(old, 'type')?.text !== field(binding, 'type').text) return;
            const inserted = insertion(field(old, 'value'), value);
            if (field(inserted, 'key')?.text !== key) return;
            proof.set(proofKey(binding), new Set(['value-change']));
        }
    }
    if (updated.size) return;
    for (const ref of root.descendantsOfType(['identifier', 'type_identifier', 'property_identifier',
        'shorthand_property_identifier', 'shorthand_property_identifier_pattern', 'this', 'this_type', 'decorator', 'meta_property'])) {
        if (['this', 'this_type', 'decorator', 'meta_property'].includes(ref.type) || ref.text.includes('\\')) return;
        if ((restricted.has(ref.text) || ref.text === key) && !accepted.has(ref.id)) return;
    }
    if (!closedModule(index, entry, rootOf)) return;
    if (addition.providedBySpread && index.files.size === 1) reasons.add('name-in-use');
    return proof;
}

// Concrete implementations share a slot only within their immediate
// class or literal. Type signatures do not implement a slot. One getter
// and one setter may implement the same property together.
function implementationGroups(root) {
    const owners = new Map();
    for (const method of root.descendantsOfType('method_definition')) {
        const owner = method.parent;
        if (!['class_body', 'object'].includes(owner.type) || !field(method, 'body')) continue;
        const name = field(method, 'name');
        const token = name?.type === 'computed_property_name' && name.namedChildCount === 1 ? name.firstNamedChild : name;
        const hidden = token?.type === 'private_property_identifier';
        const key = hidden ? token.text : keyOf(token);
        if (key == null) continue;
        const isStatic = method.children.some(c => c.type === 'static');
        const kind = method.children.find(c => c.type === 'get' || c.type === 'set')?.type;
        // A lexical private name cannot be declared on both sides.
        const slot = (hidden ? 'private' : isStatic ? 'static' : 'instance') + '\0' + key;
        if (!owners.has(owner.id)) owners.set(owner.id, new Map());
        const slots = owners.get(owner.id);
        if (!slots.has(slot)) slots.set(slot, []);
        slots.get(slot).push({ method, name, kind, isStatic });
    }
    const conflicts = [];
    for (const slots of owners.values()) {
        for (const group of slots.values()) {
            const [a, b] = group;
            if (!b || (group.length === 2 && a.kind && b.kind && a.kind !== b.kind && a.isStatic === b.isStatic)) continue;
            conflicts.push(group);
        }
    }
    return conflicts;
}

function duplicateImplementations({ index, file, before }) {
    const language = index.files.get(file).language;
    const root = index._getParsedTree(file, index._readFile(file), language)?.rootNode;
    if (!root || root.hasError) return [];
    const current = implementationGroups(root);
    if (!current.length) return [];

    // Discount only identical pre-existing conflicts. Do not lose a
    // repeated body just because the diff paired it with the original.
    const fingerprint = group => JSON.stringify(group.map(row => row.method.text));
    const previous = before && require('../core/change-kinds').parseRevision(before, language);
    const existing = new Map();
    for (const group of previous ? implementationGroups(previous) : []) {
        const key = fingerprint(group);
        existing.set(key, (existing.get(key) || 0) + 1);
    }
    const added = [];
    for (const group of current) {
        const key = fingerprint(group);
        if (existing.get(key)) {
            existing.set(key, existing.get(key) - 1);
            continue;
        }
        added.push(group.map(({ method, name }) => ({
            name: name.text, startLine: method.startPosition.row + 1,
            line: name.startPosition.row + 1, column: name.startPosition.column,
        })));
    }
    return added.sort((a, b) => a[0].line - b[0].line || a[0].column - b[0].column);
}

module.exports = { classMethodShapeSafe, provedMemberAddition, duplicateImplementations };
