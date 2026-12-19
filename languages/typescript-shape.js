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

module.exports = { classMethodShapeSafe };
