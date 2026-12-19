'use strict';

const { CALLABLE_NODES } = require('./ast-analysis');

// The type checker can report a body edit at a later return or comparison.
// Track only straight-line facts with a concrete syntactic witness. These
// facts can request review, never prove compatibility or diagnose a break.
const LITERAL = new Map([
    ['string', 'string'], ['number', 'number'], ['integer', 'integer'], ['float', 'float'],
    ['true', 'boolean'], ['false', 'boolean'], ['none', 'none'], ['null', 'null'], ['undefined', 'undefined'],
]);
const COMPARISONS = new Set(['===', '!==', '==', '!=', 'is', 'is not']);
const ENDS = new Set(['return_statement', 'throw_statement', 'raise_statement']);
const children = node => node.namedChildren.filter(child => child.type !== 'comment');

function unwrap(node) {
    while (node?.type === 'parenthesized_expression') node = children(node)[0];
    return node;
}

function comparison(statement) {
    const assertion = statement.type === 'assert_statement';
    const test = unwrap(assertion ? children(statement)[0] : statement.childForFieldName('condition'));
    if (!test || !['comparison_operator', 'binary_expression'].includes(test.type)) return null;
    const parts = test.children.filter(child => child.type !== 'comment');
    if (parts.length !== 3 || !COMPARISONS.has(parts[1].type)) return null;
    let [id, op, literal] = parts;
    if (literal.type === 'identifier') [literal, id] = [id, literal];
    if (id.type !== 'identifier' || !LITERAL.has(literal.type)) return null;

    // Only an assertion or a branch that leaves the callable narrows the
    // path we follow. An ordinary comparison is still a read of the name.
    const branch = statement.childForFieldName('consequence');
    const last = ['block', 'statement_block'].includes(branch?.type) ? children(branch).at(-1) : branch;
    const guards = assertion || (!statement.childForFieldName('alternative') && ENDS.has(last?.type));
    return { id, key: JSON.stringify([assertion, op.type, literal.text]), guards };
}

function localFlow(body, traits) {
    if (!body || !traits.callResultFlow || traits.lenientCallArity) return [];
    const scope = new Map();
    const reads = [];
    function read(id, kind) {
        const name = id.text;
        const fact = scope.get(name);
        reads.push({ name, line: id.startPosition.row + 1, column: id.startPosition.column,
            key: JSON.stringify([name, kind]), binding: fact?.binding, guard: fact?.guard });
    }
    function bind(target, value) {
        if (target?.type !== 'identifier') return;
        scope.set(target.text, { binding: LITERAL.get(unwrap(value)?.type) });
    }
    function readReturn(node) {
        if (CALLABLE_NODES.has(node.type)) return;
        if (node.type === 'identifier') read(node, 'return');
        else for (const child of node.namedChildren) readReturn(child);
    }
    for (const statement of body.namedChildren) {
        if (statement.type === 'return_statement') {
            readReturn(statement);
        } else if (statement.type === 'assert_statement' || statement.type === 'if_statement') {
            const test = comparison(statement);
            if (!test) continue;
            const { id, key, guards } = test;
            read(id, key);
            if (guards) scope.set(id.text, { ...scope.get(id.text), guard: key });
        } else if (statement.type === 'lexical_declaration' || statement.type === 'variable_declaration') {
            for (const decl of statement.namedChildren) bind(decl.childForFieldName('name'), decl.childForFieldName('value'));
        } else if (statement.type === 'expression_statement') {
            const assignment = children(statement)[0];
            if (assignment?.type === 'assignment' || assignment?.type === 'assignment_expression') {
                bind(assignment.childForFieldName('left'), assignment.childForFieldName('right'));
            }
        }
    }
    return reads;
}

// A changed guard can narrow the same name differently, even when its
// branch ends exactly as before. Compare only corresponding reads. The
// check layer further requires the read's own line to be unchanged.
function changedLocalFlow(before, after) {
    if (!before?.length || !after?.length) return [];
    const prior = new Map();
    for (const read of before) {
        if (!prior.has(read.key)) prior.set(read.key, { reads: [], count: 0, index: 0 });
        prior.get(read.key).reads.push(read);
    }
    for (const { key } of after) if (prior.has(key)) prior.get(key).count++;
    const changes = [];
    for (const { key, binding, guard, name, line, column } of after) {
        const group = prior.get(key);
        if (!group) continue;
        // An inserted comparison can be identical to one it now guards.
        // It must not consume the old comparison and hide the retained
        // line. With unequal counts only a common prior fact settles it.
        const old = group.reads.length === group.count ? [group.reads[group.index++]] : group.reads;
        if (binding && old.some(read => read.binding && read.binding !== binding)) {
            changes.push({ reason: 'literal-type-changed', name, line, column });
        }
        if (old.some(read => read.guard !== guard)) changes.push({ reason: 'guard-changed', name, line, column });
    }
    return changes;
}

module.exports = { localFlow, changedLocalFlow };
