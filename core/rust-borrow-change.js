/**
 * Rust calls outside the project can still change what an existing use is
 * allowed to do. Track simple bindings in evaluation order. These are review
 * signals only: a method's spelling cannot prove its receiver type or mode.
 */
'use strict';

const field = (node, key) => node?.childForFieldName(key);
const mutable = node => node.namedChildren.some(child => child.type === 'mutable_specifier');
const mutators = new Set([
    'push', 'push_str', 'pop', 'insert', 'remove', 'clear', 'append', 'extend',
    'retain', 'truncate', 'resize', 'reserve', 'drain', 'swap_remove', 'iter_mut',
]);

// Follow projections of a place, never through an intervening computation
// (e.g. consuming a clone does not consume its source).
function place(node) {
    while (node) {
        if (node.type === 'identifier') return node;
        if (node.type === 'field_expression') node = field(node, 'value');
        else if (node.type === 'index_expression' || node.type === 'parenthesized_expression' ||
            (node.type === 'unary_expression' && node.firstChild.type === '*')) node = node.firstNamedChild;
        else break;
    }
    return null;
}

function method(call) {
    let fn = field(call, 'function');
    if (fn?.type === 'generic_function') fn = field(fn, 'function');
    if (fn?.type !== 'field_expression') return null;
    return { name: field(fn, 'field')?.text, receiver: field(fn, 'value') };
}

function sharedItems(value) {
    // These adapters preserve the item type. A map, for example, need not.
    while (value?.type === 'call_expression') {
        const call = method(value);
        if (call?.name === 'iter') return true;
        if (!['skip', 'take', 'filter', 'rev', 'step_by', 'skip_while', 'take_while'].includes(call?.name)) return false;
        value = call.receiver;
    }
    return value?.type === 'reference_expression' && !mutable(value);
}

function facts(owner) {
    const reads = new Set(), risks = [];
    let bindings = new Map();
    const lookup = node => bindings.get(place(node)?.text);
    function bind(pattern, state) {
        if (pattern?.type === 'identifier') bindings.set(pattern.text, state);
    }
    function visit(node) {
        if (!node || node.type === 'function_item' || node.type === 'closure_expression') return;
        if (node.type === 'identifier') {
            const value = bindings.get(node.text);
            if (!value) return;
            reads.add(node.text);
            if (value.moved || (value.source && value.source.write !== value.at)) {
                risks.push({ kind: value.moved ? 'move' : 'borrow', node });
            }
            return;
        }
        if (node.type === 'block' || node.type === 'for_expression') {
            // Share the state of each outer binding, but keep a shadowing
            // declaration local to the block or the iteration.
            const outer = bindings;
            bindings = new Map(outer);
            if (node.type === 'for_expression') {
                const value = field(node, 'value');
                visit(value);
                bind(field(node, 'pattern'), { shared: sharedItems(value) });
                visit(field(node, 'body'));
            } else {
                for (const child of node.namedChildren) visit(child);
            }
            bindings = outer;
            return;
        }
        if (node.type === 'let_declaration') {
            const value = field(node, 'value');
            visit(value);
            const reference = value?.type === 'reference_expression';
            const source = reference && lookup(field(value, 'value'));
            bind(field(node, 'pattern'), { source, at: source?.write, borrowed: reference && !mutable(value) });
            return;
        }
        const assignment = node.type === 'assignment_expression' || node.type === 'compound_assignment_expr';
        const left = assignment && field(node, 'left');
        if (node.type === 'assignment_expression' && left?.type === 'identifier') {
            visit(field(node, 'right'));
            const target = bindings.get(left.text);
            if (target) {
                target.write = node.endIndex;
                target.moved = false;
                target.source = null;
            }
            return;
        }
        // Arguments are evaluated before a mutating call takes effect. A
        // borrow last used inside the arguments can end before the mutation.
        for (const child of node.namedChildren) visit(child);
        if (assignment) {
            const target = lookup(left);
            if (target?.shared && left.type !== 'identifier') risks.push({ kind: 'shared', node: place(left) });
            if (target) target.write = node.endIndex;
        } else if (node.type === 'reference_expression' && mutable(node)) {
            const target = lookup(field(node, 'value'));
            if (target) target.write = node.endIndex;
        } else if (node.type === 'call_expression') {
            const call = method(node);
            const target = lookup(call?.receiver);
            if (!target) return;
            if (call.name === 'into_iter' && !target.borrowed) target.moved = true;
            if (mutators.has(call.name)) target.write = node.endIndex;
        }
    }
    for (const parameter of field(owner, 'parameters')?.namedChildren || []) {
        const type = field(parameter, 'type');
        bind(field(parameter, 'pattern'), { borrowed: type?.type === 'reference_type' && !mutable(type) });
    }
    visit(field(owner, 'body'));
    return { reads, risks };
}

function borrowChanges(before, after) {
    const prior = facts(before);
    const key = risk => risk.kind + ':' + risk.node.text;
    const counts = new Map();
    for (const risk of prior.risks) counts.set(key(risk), (counts.get(key(risk)) || 0) + 1);
    const changes = [];
    for (const risk of facts(after).risks) {
        const name = risk.node.text;
        const count = counts.get(key(risk));
        if (count) counts.set(key(risk), count - 1);
        else if (prior.reads.has(name)) {
            changes.push({ reason: 'borrow-use-changed', name, line: risk.node.startPosition.row + 1 });
        }
    }
    return changes.sort((a, b) => a.line - b.line);
}

module.exports = { borrowChanges };
