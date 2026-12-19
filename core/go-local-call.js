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

function argumentFamily(arg, lookup, names) {
    while (arg?.type === 'parenthesized_expression') arg = single(arg);
    switch (arg?.type) {
        case 'identifier': {
            const type = lookup(arg.text)?.type;
            if (family(type)) names.push(type.text);
            return family(type);
        }
        case 'true': case 'false':
            names.push(arg.text);
            return 'bool';
        case 'interpreted_string_literal': case 'raw_string_literal': return 'string';
        case 'int_literal': case 'float_literal': case 'imaginary_literal': case 'rune_literal': return 'number';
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
                const type = spec.type === 'var_spec' && (spec.childForFieldName('type') ||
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
        const types = formal.filter(p => p.type === 'parameter_declaration')
            .flatMap(p => Array(Math.max(1, p.childrenForFieldName('name').length)).fill(p.childForFieldName('type')));
        if (types.length !== args.length) continue;
        for (let i = 0; i < args.length; i++) {
            const expected = family(types[i]);
            if (!expected) continue;
            const names = [types[i].text];
            const actual = argumentFamily(args[i], lookup, names);
            if (!actual || expected === actual || names.some(lookup)) continue;
            packageNames ??= bindings(body.tree.rootNode, null);
            if (names.some(name => packageNames.has(name))) continue;
            call.localRisk = { ...call.bare, reason: 'local-call-type-conflict' };
            // check resolves possible namesakes in sibling files.
            Object.defineProperty(call.localRisk, 'typeNames', { value: names });
            break;
        }
    }
}

module.exports = { localCallRisks };
