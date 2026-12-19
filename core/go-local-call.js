'use strict';

const { sameNode } = require('../languages/utils');

// A call through a local function value can have no project call record.
// A conflict between these disjoint families needs no conversion, constant
// range or alias inference. In particular rune literals are numeric in Go.
const NUMERIC = new Set(['int', 'int8', 'int16', 'int32', 'int64',
    'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'byte', 'rune',
    'float32', 'float64', 'complex64', 'complex128']);

function family(type) {
    if (type?.type !== 'type_identifier') return null;
    const name = type.text;
    return NUMERIC.has(name) ? 'number' : name === 'string' || name === 'bool' ? name : null;
}

function ungroup(node) {
    while (node?.type === 'parenthesized_expression') node = single(node);
    return node;
}

function argumentFamily(arg, lookup, names) {
    arg = ungroup(arg);
    if (arg?.type === 'identifier') {
        const type = lookup(arg.text)?.type;
        const declared = family(type);
        if (declared) {
            names.push(type.text);
            return declared;
        }
        // A single literal initializer fixes the local's family. Do not
        // follow an identifier here, it may refer to a different scope.
        arg = ungroup(type);
    }
    let signed = false;
    while (arg?.type === 'unary_expression' && ['+', '-'].includes(arg.childForFieldName('operator')?.type)) {
        signed = true;
        arg = ungroup(arg.childForFieldName('operand'));
    }
    if (['int_literal', 'float_literal', 'imaginary_literal', 'rune_literal'].includes(arg?.type)) return 'number';
    if (signed) return null;
    switch (arg?.type) {
        case 'true': case 'false':
            names.push(arg.text);
            return 'bool';
        case 'interpreted_string_literal': case 'raw_string_literal': return 'string';
        default: return null;
    }
}

function single(list) {
    const values = list?.namedChildren.filter(child => child.type !== 'comment');
    return values?.length === 1 ? values[0] : null;
}

// Remember even unknown bindings. A short declaration in an inner block
// can hide either the callee or the forwarded parameter. In its own block a
// repeated name retains its first declaration's type.
function bindings(block, owner) {
    const result = new Map();
    const add = (names, type, start) => {
        for (const name of names) if (!result.has(name.text)) result.set(name.text, { type, start });
    };
    if (owner) {
        for (const list of [owner.childForFieldName('parameters'), owner.childForFieldName('result')]) {
            if (list?.type !== 'parameter_list') continue;
            for (const p of list.namedChildren) add(p.childrenForFieldName('name'),
                p.type === 'parameter_declaration' ? p.childForFieldName('type') : null, block.startIndex);
        }
    }
    for (let statement of block.namedChildren) {
        while (statement.type === 'labeled_statement') statement = statement.lastNamedChild;
        if (statement.type === 'short_var_declaration') {
            const names = statement.childForFieldName('left').namedChildren.filter(child => child.type !== 'comment');
            add(names, names.length === 1 ? single(statement.childForFieldName('right')) : null, statement.endIndex);
        } else if (['var_declaration', 'const_declaration', 'type_declaration'].includes(statement.type)) {
            // Do not descend into a function literal on the right. Its
            // own declarations are unrelated to the enclosing block.
            const specs = statement.namedChildren.flatMap(child =>
                child.type === 'var_spec_list' ? child.namedChildren : [child]);
            for (const spec of specs) {
                const names = spec.childrenForFieldName('name');
                const type = (spec.type === 'var_spec' || spec.type === 'const_spec') && (spec.childForFieldName('type') ||
                    (names.length === 1 && single(spec.childForFieldName('value'))));
                add(names, type, spec.endIndex);
            }
        }
    }
    return result;
}

// Restrict the lookup to ordinary blocks. Initializers, ranges and cases
// can introduce implicit scopes with different declaration rules.
const OTHER_SCOPES = new Set(['if_statement', 'for_statement', 'expression_switch_statement',
    'type_switch_statement', 'select_statement', 'func_literal']);

// A sole call argument supplies all of its results (fix #680). Count only
// a literal or a visible local with a written function signature. Stop at
// the first binding even when its type is unknown: it can hide a closure.
const forwardedBlocks = new WeakMap();
function forwardedResultCount(list) {
    const call = ungroup(single(list));
    if (call?.type !== 'call_expression' || call.hasError) return;
    let target = ungroup(call.childForFieldName('function'));
    if (target?.type === 'identifier') {
        for (let node = call.parent; node; node = node.parent) {
            if (OTHER_SCOPES.has(node.type)) return;
            if (node.type !== 'block') continue;
            // One tree owns all the bindings used by calls in a block.
            // Never share names or offsets across reparsed revisions.
            const tree = node.tree;
            if (!forwardedBlocks.has(tree)) forwardedBlocks.set(tree, new Map());
            const blocks = forwardedBlocks.get(tree);
            if (!blocks.has(node.id)) blocks.set(node.id, bindings(node, node.parent));
            const binding = blocks.get(node.id).get(target.text);
            if (!binding || binding.start > call.startIndex) continue;
            target = ungroup(binding.type);
            break;
        }
    }
    if (!['func_literal', 'function_type'].includes(target?.type) || target.hasError) return;
    const result = target.childForFieldName('result');
    if (result?.type !== 'parameter_list') return;
    let count = 0;
    for (const slot of result.namedChildren) {
        if (slot.type === 'parameter_declaration') count += Math.max(1, slot.childrenForFieldName('name').length);
    }
    if (count > 1) return count;
}

function risk(call, reason, names = []) {
    const site = { ...call.bare, reason };
    // check resolves possible namesakes in sibling files. Argument counts
    // do not depend on the meaning of any predeclared type name.
    Object.defineProperty(site, 'typeNames', { value: names });
    return site;
}

function localCallRisks(body, calls) {
    const owner = body.parent;
    if (owner?.type !== 'function_declaration' || owner.childForFieldName('type_parameters')) return;
    if (!calls.some(call => call.bare && call.localBinding) &&
        !owner.childForFieldName('parameters')?.descendantsOfType('function_type').length &&
        !owner.childForFieldName('result')?.descendantsOfType('function_type').length) return;
    const blocks = new Map();
    let packageNames;
    for (const call of calls) {
        if (!call.bare) continue;
        const scopes = [];
        for (let node = call.node.parent; node; node = node.parent) {
            if (OTHER_SCOPES.has(node.type)) break;
            if (node.type !== 'block') continue;
            const outer = sameNode(node, body);
            if (!blocks.has(node.startIndex)) blocks.set(node.startIndex, bindings(node, outer ? owner : null));
            scopes.push(blocks.get(node.startIndex));
            if (outer) break;
        }
        if (!scopes.length || scopes.at(-1) !== blocks.get(body.startIndex)) continue;
        const lookup = name => {
            for (const scope of scopes) {
                const binding = scope.get(name);
                if (binding && binding.start <= call.start) return binding;
            }
        };
        const target = lookup(call.bare.name)?.type;
        if (target?.type !== 'func_literal' && target?.type !== 'function_type') continue;
        const formal = target.childForFieldName('parameters').namedChildren;
        if (formal.some(p => p.type === 'variadic_parameter_declaration')) continue;
        const args = call.node.childForFieldName('arguments').namedChildren.filter(a => a.type !== 'comment');
        if (args.some(arg => arg.type === 'variadic_argument')) continue;
        const types = formal.filter(p => p.type === 'parameter_declaration')
            .flatMap(p => Array(Math.max(1, p.childrenForFieldName('name').length)).fill(p.childForFieldName('type')));
        if (types.length !== args.length) {
            // A sole call can supply multiple values. The grammar also
            // parses a generic call like pair[int](x) as a conversion.
            if (args.length === 1 && ['call_expression', 'type_conversion_expression'].includes(ungroup(args[0])?.type)) continue;
            call.localRisk = risk(call, 'local-call-arity-conflict');
            continue;
        }
        for (let i = 0; i < args.length; i++) {
            const expected = family(types[i]);
            if (!expected) continue;
            const names = [types[i].text];
            const actual = argumentFamily(args[i], lookup, names);
            if (!actual || expected === actual || names.some(lookup)) continue;
            packageNames ??= bindings(body.tree.rootNode, null);
            if (names.some(name => packageNames.has(name))) continue;
            call.localRisk = risk(call, 'local-call-type-conflict', names);
            break;
        }
    }
}

module.exports = { localCallRisks, forwardedResultCount };
