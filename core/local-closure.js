'use strict';

const { COMMENT_NODES } = require('./ast-analysis');
const { sameNode } = require('../languages/utils');

const field = (node, key) => node?.childForFieldName(key);
const closureTypes = {
    rust: 'closure_expression', typescript: 'arrow_function', python: 'lambda',
    cpp: 'lambda_expression', csharp: 'lambda_expression', go: 'func_literal',
};

// Only a direct initializer whose own parameter list is the call surface.
// An annotation on the holder, a default, a pack or an argument spread
// requires evidence beyond the literal's count. Go also admits a
// multi-result call as several arguments and has its own site checker.
function fixedArity(decl, syntax) {
    if (!closureTypes[syntax] || syntax === 'go' || field(decl, 'type')) return;
    let value = field(decl, 'value');
    switch (syntax) {
        case 'rust':
            if (decl.type !== 'let_declaration') return;
            break;
        case 'python':
            if (decl.type !== 'assignment' || decl.parent.type !== 'expression_statement') return;
            value = field(decl, 'right');
            break;
        case 'typescript':
            if (decl.type !== 'variable_declarator' || decl.parent.firstChild.type !== 'const') return;
            break;
        case 'cpp':
            if (decl.type !== 'init_declarator' || field(decl.parent, 'type')?.text !== 'auto') return;
            break;
        case 'csharp':
            if (decl.type !== 'variable_declarator' || field(decl.parent, 'type')?.type !== 'implicit_type') return;
            value = decl.lastNamedChild;
            break;
    }
    if (value?.type !== closureTypes[syntax] || value.hasError) return;
    const params = field(value, 'parameters') || field(field(value, 'declarator'), 'parameters');
    if (!params) {
        if (syntax === 'python') return 0;
        if (field(value, 'parameter')?.type === 'identifier') return 1;
        return;
    }
    // Rust's untyped discard is an anonymous token. A lone C++ void
    // declares an empty parameter list.
    const list = params.children.filter(n => (n.isNamed || n.type === '_') && !COMMENT_NODES.has(n.type));
    if (syntax === 'cpp' && list.length === 1 && list[0].text === 'void') return 0;
    if (syntax === 'typescript' && field(list.at(-1), 'type')?.lastNamedChild?.text === 'void') return;
    if (params.children.some(n => ['...', 'params'].includes(n.text)) ||
        list.some(p => !['_', 'parameter', 'parameter_declaration', 'identifier', 'required_parameter'].includes(p.type) ||
            p.children.some(child => ['=', '...', 'params'].includes(child.type)) ||
            p.descendantsOfType(['rest_pattern', 'parameter_pack_expansion', 'variadic_declarator', 'attribute_item']).length)) return;
    return list.length;
}

// Only use a local initializer in the block that declared it. Patterns
// and conditional assignments may shadow it without establishing another
// simple local. A previous read of the closure is harmless.
function ambiguousBinding(decl, call, bindingTargets) {
    const name = call.bare.name;
    const contains = node => node?.text === name || node?.descendantsOfType('identifier').some(n => n.text === name);
    const python = decl.type === 'assignment';
    const rust = decl.type === 'let_declaration';
    const ts = decl.parent.type === 'lexical_declaration';
    if (!python && !rust && !ts) return false;
    const binding = rust ? decl : decl.parent;
    let statement = call.node;
    while (statement.parent && !['block', 'statement_block'].includes(statement.parent.type)) {
        if (['list_comprehension', 'set_comprehension', 'dictionary_comprehension', 'generator_expression',
            'for_statement', 'for_in_statement', 'with_statement', 'match_statement'].includes(statement.type)) return true;
        statement = statement.parent;
    }
    if (!sameNode(statement.parent, binding.parent) || call.start < binding.endIndex) return true;
    const attributed = node => {
        let prev = node.previousNamedSibling;
        while (prev && COMMENT_NODES.has(prev.type)) prev = prev.previousNamedSibling;
        return prev?.type === 'attribute_item';
    };
    if (rust && (attributed(binding) || attributed(statement))) return true;
    // The target of a Python assignment is written after its RHS runs.
    if (python && statement.descendantsOfType('named_expression').some(n =>
        n.endIndex <= call.start && field(n, 'name')?.text === name)) return true;
    if (ts) return false;
    for (let prev = statement.previousNamedSibling; prev && !sameNode(prev, binding); prev = prev.previousNamedSibling) {
        if (rust) {
            if (prev.type === 'let_declaration' && contains(field(prev, 'pattern'))) return true;
        } else if (python && contains(prev)) {
            const stack = [prev];
            while (stack.length) {
                const node = stack.pop();
                if (bindingTargets(node).some(contains) || node.type === 'import_statement' ||
                    node.type === 'import_from_statement') return true;
                for (const child of node.namedChildren) stack.push(child);
            }
        }
    }
    return false;
}

function checkClosureCalls(calls, owner, rebound, bindingTargets) {
    for (const call of calls) {
        const closure = call.localClosure;
        if (!closure) continue;
        delete call.localClosure;
        if (call.localWrite || call.localRisk) continue;
        const args = field(call.node, 'arguments');
        if (!args || args.hasError || !['arguments', 'argument_list'].includes(args.type)) continue;
        const actual = args.namedChildren.filter(n => !COMMENT_NODES.has(n.type));
        if (actual.length === closure.arity || actual.some(n => ['spread_element', 'list_splat',
            'attribute_item', 'dictionary_splat', 'keyword_argument', 'parameter_pack_expansion'].includes(n.type)) ||
            rebound(owner, call) || ambiguousBinding(closure.declaration, call, bindingTargets)) continue;
        const site = { ...call.bare, reason: 'local-call-arity-conflict' };
        Object.defineProperty(site, 'typeNames', { value: [] });
        call.localRisk = site;
    }
}

module.exports = { closureTypes, fixedArity, checkClosureCalls };
