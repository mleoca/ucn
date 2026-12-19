'use strict';

/**
 * Function-scope locals whose last use can disappear. A short declaration
 * can reuse a parameter, receiver or named result. None of those needs a
 * use. Any other identifier of the same spelling counts as a possible use,
 * including a capture, a write or a shadow in a nested scope.
 */
function localUses(body) {
    const locals = [];
    for (const statement of body.namedChildren) {
        if (statement.type === 'short_var_declaration') {
            for (const name of statement.childForFieldName('left').namedChildren) {
                if (name.type === 'identifier') locals.push(name);
            }
        } else if (statement.type === 'var_declaration') {
            const group = statement.namedChildren.find(node => node.type === 'var_spec_list');
            for (const spec of (group || statement).namedChildren) {
                if (spec.type === 'var_spec') locals.push(...spec.childrenForFieldName('name'));
            }
        }
    }
    if (!locals.length) return [];
    const parameters = new Set();
    for (const field of ['parameters', 'receiver', 'result']) {
        const list = body.parent?.childForFieldName(field);
        for (const id of list?.descendantsOfType('identifier') || []) parameters.add(id.text);
    }
    const counts = new Map();
    for (const id of body.descendantsOfType('identifier')) counts.set(id.text, (counts.get(id.text) || 0) + 1);
    return locals.filter(id => id.text !== '_' && !parameters.has(id.text))
        .map(id => ({ name: id.text, line: id.startPosition.row + 1, used: counts.get(id.text) > 1 }));
}

/**
 * Compare one ordinary try with one handler in the method body. A direct
 * call to a unique method of this class with a matching throws clause can
 * make the catch reachable. Any call, creation or throw still in the try
 * might keep it reachable, as might closing a resource.
 */
function checkedHandler(body, rules) {
    const tries = body.namedChildren.filter(node => node.type === 'try_statement');
    if (tries.length !== 1) return null;
    const handlers = tries[0].namedChildren.filter(node => node.type === 'catch_clause');
    if (handlers.length !== 1) return null;
    const type = handlers[0].namedChildren.find(node => node.type === 'catch_formal_parameter')
        ?.namedChildren.find(node => node.type === 'catch_type');
    if (type?.namedChildCount !== 1) return null;
    const name = type.text;
    if (rules.uncheckedRoots.includes(name.split('.').pop())) return null;
    const block = tries[0].childForFieldName('body');
    const owner = body.parent?.parent;
    if (!block || owner?.type !== 'class_body') return null;
    const handler = { name, line: type.startPosition.row + 1 };
    if (!block.descendantsOfType(['method_invocation', 'object_creation_expression', 'throw_statement',
        'try_with_resources_statement']).length) return { ...handler, empty: true };
    const calls = new Set();
    for (const statement of block.namedChildren) {
        if (statement.type !== 'expression_statement') continue;
        const call = statement.namedChild(0);
        if (call?.type === 'method_invocation' && !call.childForFieldName('object')) {
            calls.add(call.childForFieldName('name').text);
        }
    }
    if (!calls.size) return null;
    const methods = new Map();
    for (const method of owner.namedChildren) {
        if (method.type !== 'method_declaration') continue;
        const called = method.childForFieldName('name')?.text;
        if (calls.has(called)) methods.set(called, methods.has(called) ? null : method);
    }
    for (const method of methods.values()) {
        const declared = method?.namedChildren.find(node => node.type === 'throws');
        if (declared?.namedChildren.some(node => node.text === name)) return handler;
    }
    return null;
}

// JavaScript's restricted productions disallow a line terminator at
// certain token boundaries. Tree-sitter can still join the tokens across
// a multiline comment. Inspect the gap alone, never the operand's text.
function restrictedGap(node) {
    let left, right, token;
    if (node.type === 'return_statement' || node.type === 'throw_statement') {
        left = token = node.firstChild;
        right = node.namedChildren.find(child => child.type !== 'comment');
    } else if (node.type === 'update_expression') {
        left = node.childForFieldName('argument');
        right = token = node.childForFieldName('operator');
    } else if (node.type === 'arrow_function') {
        const parts = node.children.filter(child => child.type !== 'comment');
        const arrow = parts.findIndex(child => child.type === '=>');
        left = parts[arrow - 1];
        right = token = parts[arrow];
    }
    if (!left || !right || left.endIndex > right.startIndex) return null;
    const gap = node.text.slice(left.endIndex - node.startIndex, right.startIndex - node.startIndex);
    const broken = gap.includes('\n') || gap.includes('\r') || gap.includes('\u2028') || gap.includes('\u2029');
    if (!broken && token.type !== 'return') return null;
    const { row, column } = token.startPosition;
    return { broken, site: { name: token.type, line: row + 1, column, reason: 'restricted-line-break' } };
}

// The native query includes the root itself and anonymous callbacks
// without separate symbols. Both can carry restricted syntax.
function restrictedGaps(node) {
    return node.descendantsOfType(['return_statement', 'throw_statement', 'arrow_function', 'update_expression'])
        .map(restrictedGap).filter(Boolean);
}

// An inserted break can detach the value from a return, and removing
// one can restore it. Moving a comment between two returns preserves
// the number of breaks while changing both paths. Pair returns in order.
function changedGaps(before, after) {
    const returns = before.filter(gap => gap.site.name === 'return');
    let position = 0;
    const sites = [];
    for (const { broken, site } of after) {
        const previous = site.name === 'return' && returns[position++]?.broken;
        if (broken !== !!previous) sites.push(site);
    }
    return sites;
}

/** Snapshot only the facts needed for comparison, never the tree. */
function bodyEffects(body, traits) {
    if (!body || body.hasError) return null;
    if (traits.unusedLocalCheck) return { locals: localUses(body) };
    if (traits.checkedCatchCheck) return { handler: checkedHandler(body, traits.checkedCatchCheck) };
    return null;
}

function changedBodyEffects(before, after) {
    if (!before || !after) return [];
    const effects = [];
    if (before.locals && after.locals) {
        const used = new Set(before.locals.filter(local => local.used).map(local => local.name));
        for (const { name, line, used: retained } of after.locals) {
            if (!retained && used.has(name)) effects.push({ reason: 'local-use-removed', name, line });
        }
    }
    const handler = after.handler;
    if (handler?.empty && before.handler?.name === handler.name && !before.handler.empty) {
        effects.push({ reason: 'try-call-removed', name: handler.name, line: handler.line });
    }
    return effects.sort((a, b) => a.line - b.line || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

module.exports = { bodyEffects, changedBodyEffects, restrictedGaps, changedGaps };
