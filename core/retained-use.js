'use strict';

// A value can change type, scope or availability without a signature
// change. Compare the producers reaching an unchanged read. This is a
// reason to inspect the read, never evidence that a program fails.
const field = (node, key) => node?.childForFieldName(key);
const children = node => node.namedChildren.filter(c => c.type !== 'comment');
const identifiers = node => node?.type === 'identifier' ? [node] : node?.descendantsOfType('identifier') || [];
const producers = [
    'short_var_declaration', 'var_spec', 'let_declaration', 'variable_declarator', 'declaration',
    'assignment', 'assignment_expression', 'assignment_statement', 'for_range_loop', 'if_statement', 'lambda_expression',
];

function fact(node, syntax, prefixes) {
    const left = field(node, 'left'), name = field(node, 'name');
    switch (node.type) {
        case 'declaration':
        case 'for_range_loop': {
            let item = field(node, 'declarator');
            if (item?.type === 'init_declarator') item = field(item, 'declarator');
            while (['reference_declarator', 'pointer_declarator', 'array_declarator'].includes(item?.type)) {
                item = field(item, 'declarator') || item.firstNamedChild;
            }
            return { target: item, value: field(field(node, 'declarator'), 'value') };
        }
        case 'let_declaration':
            return { target: field(node, 'pattern'), value: field(node, 'value') };
        case 'variable_declarator': {
            const parent = node.parent;
            if (!prefixes.has(parent.id)) prefixes.set(parent.id, parent.text.slice(0, node.startIndex - parent.startIndex));
            return { target: name, value: field(node, 'value') || (node.namedChildCount > 1 ? node.lastNamedChild : null),
                prefix: prefixes.get(parent.id) };
        }
        case 'var_spec':
            return { target: name, value: field(node, 'value') };
        case 'assignment_expression':
            if (syntax !== 'java' && syntax !== 'csharp') return null;
            break;
        case 'assignment_statement':
            return null;
    }
    return { target: left, value: field(node, 'right') };
}

// Equal literal categories are enough to leave the existing literal,
// call and return checks in charge. A suffix can change a number's type.
function shape(value, syntax, declaration) {
    if (!value) return '';
    if (value.type === 'expression_list' && value.namedChildCount === 1) value = value.firstNamedChild;
    if (syntax === 'typescript' && value.type === 'string') return value.type;
    if (syntax === 'typescript' && field(value, 'operator')?.text === '??' && field(value, 'right')?.type === 'string') {
        return JSON.stringify([field(value, 'left').text, '??', 'string']);
    }
    // Changing the arguments to a Go method leaves its declared result
    // intact. There are no overloads. A package function can be generic.
    if (syntax === 'go' && value.type === 'call_expression') {
        const fn = field(value, 'function');
        if (fn?.type === 'selector_expression' && field(fn, 'operand')?.type === 'selector_expression') return fn.text;
    }
    if (['java', 'csharp'].includes(syntax)) {
        const type = field(declaration.parent, 'type');
        if (declaration.type === 'variable_declarator' && type && type.text !== 'var') return 'declared';
        if (declaration.type === 'assignment_expression') return 'assigned';
    }
    if (syntax === 'cpp' && declaration.type === 'declaration' &&
        field(declaration, 'type')?.type === 'type_identifier') return 'declared';
    if (value.type === 'comparison_operator') return value.type;
    if (['integer', 'int_literal', 'decimal_integer_literal', 'integer_literal', 'float', 'number'].includes(value.type) &&
        [...value.text].every(c => '0123456789.'.includes(c))) return value.type;
    return value.text;
}

function bindings(body, syntax) {
    const map = new Map(), prefixes = new Map();
    const add = (id, node, key, reason = 'local-source-changed', depth = 0) => {
        if (id?.type !== 'identifier' || id.text === '_') return;
        const name = id.text;
        if (!map.has(name)) map.set(name, []);
        let scope = node.parent;
        while (scope && !['block', 'compound_statement', 'statement_block'].includes(scope.type)) scope = scope.parent;
        map.get(name).push({ depth, start: id.startIndex, end: node.endIndex, scopeEnd: scope?.endIndex, line: id.startPosition.row + 1, key, reason });
    };
    for (const n of body.descendantsOfType(producers)) {
        if (n.type === 'if_statement') {
            const cond = field(n, 'condition');
            if (!cond) continue;
            // A type test can narrow on the path that follows the branch.
            // descendantsOfType includes the node itself when it matches.
            // Prepending cond can count it twice when tree-sitter returns
            // another wrapper for the same node in the second lookup.
            for (const test of cond.descendantsOfType(['call', 'is_pattern_expression', 'instanceof_expression'])) {
                if (test.type === 'call' && ['isinstance', 'issubclass'].includes(field(test, 'function')?.text)) {
                    add(field(test, 'arguments')?.firstNamedChild, cond, cond.text, 'guard-changed');
                } else if (['is_pattern_expression', 'instanceof_expression'].includes(test.type)) {
                    for (const id of identifiers(test)) add(id, cond, cond.text, 'guard-changed');
                }
            }
            continue;
        }
        if (n.type === 'lambda_expression') {
            if (n.children.some(c => c.type === 'modifier' && c.text === 'static')) {
                const params = field(n, 'parameters');
                if (!params) continue;
                const local = new Set(identifiers(params).map(p => p.text));
                if (params.type === 'implicit_parameter') local.add(params.text);
                for (const id of identifiers(field(n, 'body'))) {
                    if (!local.has(id.text)) add(id, params, 'static', 'capture-context-changed');
                }
            }
            continue;
        }
        const item = fact(n, syntax, prefixes);
        if (!item?.target) continue;
        const { target, value, prefix = '' } = item;
        const ids = target.type === 'expression_list' ? children(target) : [target];
        let depth = 0;
        for (let p = n.parent; p && p.id !== body.id; p = p.parent) {
            if (['block', 'compound_statement', 'if_statement', 'else_clause'].includes(p.type)) depth++;
        }
        const end = field(n, 'body')?.startIndex ?? n.endIndex;
        const declaration = n.text.slice(0, (value?.startIndex ?? end) - n.startIndex);
        const key = JSON.stringify([depth, n.type, prefix, declaration, shape(value, syntax, n)]);
        for (const id of ids) add(id, value || target, key, undefined, depth);
    }
    return map;
}

function changedReads(before, after, syntax, written) {
    const a = field(before, 'body'), b = field(after, 'body');
    if (!a || !b || a.hasError || b.hasError || a.text === b.text || !written) return [];
    const old = bindings(a, syntax), now = bindings(b, syntax);
    const changed = new Map();
    for (const [name, facts] of now) {
        const previous = old.get(name) || [];
        const i = facts.findIndex((f, j) => f.key !== previous[j]?.key);
        if (i < 0) continue;
        const first = facts[i];
        // An existing declaration moved into a branch can leave an
        // outer read unbound. Otherwise a block-local cannot escape.
        const narrowed = previous[i] && previous[i].depth < first.depth;
        const end = narrowed || syntax === 'python' ? Infinity : first.scopeEnd;
        changed.set(name, { ...first, limit: end, next: facts.slice(i + 1), cursor: 0 });
    }
    if (!changed.size) return [];
    const sites = [];
    for (const id of identifiers(b)) {
        const previous = changed.get(id.text);
        if (!previous || id.startIndex < previous.end) continue;
        const line = id.startPosition.row + 1;
        if (written.has(line) || id.startIndex >= previous.limit) continue;
        // A shadow's initializer can still read the old binding. Suppress
        // only its own declaration and the region the shadow owns.
        while (previous.next[previous.cursor]?.scopeEnd <= id.startIndex) previous.cursor++;
        const shadow = previous.next[previous.cursor];
        if (shadow && (id.startIndex === shadow.start || id.startIndex >= shadow.end)) continue;
        sites.push({ reason: previous.reason, name: id.text, line, column: id.startPosition.column, sourceLine: previous.line });
        changed.delete(id.text);
        if (!changed.size) break;
    }
    // A bare Go return implicitly reads every named result.
    if (syntax === 'go' && changed.size) {
        for (const decl of field(after, 'result')?.namedChildren || []) {
            const name = field(decl, 'name')?.text, fact = changed.get(name);
            if (!fact) continue;
            const ret = b.descendantsOfType('return_statement').find(r => !r.namedChildCount && r.startIndex > fact.end &&
                !written.has(r.startPosition.row + 1));
            if (ret) sites.push({ reason: 'local-source-changed', name, line: ret.startPosition.row + 1, sourceLine: fact.line });
        }
    }
    return sites;
}

function retainedUses(before, after, syntax, written, index, file) {
    let sites = changedReads(before, after, syntax, written);
    if (sites.length && require('./local-source-proof').stableSource(before, after, syntax, sites, index)) sites = [];
    if (syntax === 'typescript' && !sites.length) {
        return require('./ts-retained-calls').guardRisks(index, before, after, written);
    }
    if (syntax === 'rust') {
        const borrows = require('./rust-borrow-change').borrowChanges(before, after);
        return [...sites, ...borrows].sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0));
    }
    // Reuse the same whole-body substitutions as the outgoing checker.
    // They require all other source in both owners to stay identical.
    if (sites.length && (syntax === 'go'
        ? require('./go-retained-calls').settledGoEdit(index, { file }, before, after, [])
        : require('./retained-call').retainedCalls(before, after, syntax, [], index))) return [];
    return sites;
}

module.exports = { retainedUses };
