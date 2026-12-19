/** Small, locally checkable Python edits. Only the fact each function
 * proves may be used. Unrelated call and body hazards still apply. */
'use strict';

const field = (node, key) => node?.childForFieldName(key);
const one = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;
const id = node => node?.type === 'identifier';
const statements = owner => field(owner, 'body')?.namedChildren || [];
const statement = (node, type) => node?.type === 'expression_statement' && one(node)?.type === type ? one(node) : null;
const result = node => node?.type === 'return_statement' ? one(node) : null;
const clean = node => node && !node.hasError && !node.descendantsOfType('comment').length;
const header = node => node.text.slice(0, field(node, 'body').startIndex - node.startIndex);
const unchangedScope = (a, b) => {
    const left = a.tree.rootNode.text, right = b.tree.rootNode.text;
    return left.slice(0, a.startIndex) === right.slice(0, b.startIndex) &&
        left.slice(a.endIndex) === right.slice(b.endIndex);
};
const builtin = (owner, name) => {
    const root = owner.tree.rootNode;
    return !root.descendantsOfType('wildcard_import').length &&
        root.descendantsOfType('identifier').every(n => n.text.normalize('NFKC') !== name || n.parent.type === 'type' ||
            (n.parent.type === 'call' && field(n.parent, 'function')?.startIndex === n.startIndex));
};

// The grammar accepts some reserved words as assignment targets.
// Soft keywords such as match and case remain valid local variables.
const RESERVED = new Set(('False None True and as assert async await break class continue def del elif else except ' +
    'finally for from global if import in is lambda nonlocal not or pass raise return try while with yield __debug__').split(' '));

// A tuple of unchanged literal positionals expanded into the same
// invocation. Do not mask an altered expression, keyword or target.
function tupleExpansion(a, b) {
    if (b?.parent?.type !== 'module' || field(b, 'parameters')?.namedChildCount ||
        !clean(a) || !clean(b) || header(a) !== header(b) || !unchangedScope(a, b)) return false;
    const was = statements(a), now = statements(b);
    if (was.length !== 1 || now.length !== 2) return false;
    const first = result(was[0]), last = result(now[1]), assign = statement(now[0], 'assignment');
    const target = field(assign, 'left'), tuple = field(assign, 'right');
    if (!id(target) || field(assign, 'type') || tuple?.type !== 'tuple' ||
        first?.type !== 'call' || last?.type !== 'call') return false;
    const callee = field(first, 'function'), unpack = one(field(last, 'arguments'));
    if (!id(callee) || callee.text !== field(last, 'function')?.text || unpack?.type !== 'list_splat' ||
        !id(one(unpack)) || one(unpack).text !== target.text ||
        callee.text.normalize('NFKC') === target.text.normalize('NFKC') || RESERVED.has(target.text.normalize('NFKC'))) return false;
    const inputs = field(first, 'arguments').namedChildren;
    return inputs.length > 0 && inputs.length === tuple.namedChildCount && inputs.every((n, i) =>
        ['integer', 'float', 'true', 'false', 'none'].includes(n.type) && n.text === tuple.namedChild(i).text);
}

// A choice between two fixed literal returns has the same inferred
// alternatives when only the boolean parameter being tested changes.
function fixedAlternatives(a, b) {
    const was = statements(a), now = statements(b);
    if (was.length !== 2 || now.length !== 2 || was[0].type !== 'if_statement' || now[0].type !== 'if_statement' ||
        field(now[0], 'alternative') || field(was[0], 'alternative')) return false;
    const literal = n => ['integer', 'true', 'false', 'none'].includes(result(n)?.type);
    const first = field(now[0], 'consequence');
    if (!literal(one(first)) || !literal(now[1]) || first.text !== field(was[0], 'consequence')?.text ||
        now[1].text !== was[1].text) return false;
    const params = field(b, 'parameters').namedChildren;
    return [was[0], now[0]].every(n => id(field(n, 'condition')) && params.some(p =>
        p.type === 'typed_parameter' && p.firstNamedChild.text === field(n, 'condition').text &&
        field(p, 'type')?.text === 'bool')) && builtin(b, 'bool');
}

function stableInference(a, b) {
    if (!clean(a) || !clean(b) || header(a) !== header(b) || !unchangedScope(a, b)) return false;
    if (fixedAlternatives(a, b)) return true;
    const was = statements(a), now = statements(b);
    if (now.length !== was.length + 1 || !was.every((n, i) => n.text === now[i + 1].text)) return false;
    const call = statement(now[0], 'call'), param = one(field(call, 'arguments'));
    return b.parent.type === 'module' && id(param) && field(call, 'function')?.text === 'print' &&
        field(b, 'parameters').namedChildren.some(p => p.type === 'typed_parameter' &&
            p.firstNamedChild.text === param.text && field(p, 'type')?.text === 'int') && builtin(b, 'print');
}

// Only the magnitude of an increment of a declared integer changes.
// The independent result-derivation check still guards returned values.
function smallInteger(node) {
    if (node?.type !== 'integer') return false;
    const s = node.text;
    return s.length <= 15 && (s.length === 1 || s[0] !== '0') && [...s].every(c => c >= '0' && c <= '9');
}

function typedIncrement(a, b) {
    if (!clean(a) || !clean(b) || header(a) !== header(b) || !unchangedScope(a, b)) return false;
    const owner = b.parent?.parent;
    if (owner?.type !== 'class_definition' || field(owner, 'superclasses') || owner.parent?.type !== 'module') return false;
    const receiver = one(field(b, 'parameters'));
    if (!id(receiver)) return false;
    const was = statements(a), now = statements(b);
    if (was.length !== now.length) return false;
    const changes = now.map((n, i) => n.text === was[i].text ? null : i).filter(i => i !== null);
    if (changes.length !== 1 || changes[0] !== 0) return false;
    const update = statement(now[0], 'augmented_assignment'), prior = statement(was[0], 'augmented_assignment');
    const target = field(update, 'left');
    if (target?.type !== 'attribute' || field(target, 'object')?.text !== receiver.text ||
        target.text !== field(prior, 'left')?.text || ![update, prior].every(n =>
            field(n, 'operator')?.text === '+=' && smallInteger(field(n, 'right')))) return false;
    const name = field(target, 'attribute').text;
    const bindings = owner.childForFieldName('body').namedChildren.filter(n =>
        field(statement(n, 'assignment'), 'left')?.text === name || field(n, 'name')?.text === name);
    const decl = bindings.length === 1 && statement(bindings[0], 'assignment');
    return !!decl && field(decl, 'type')?.text === 'int' && smallInteger(field(decl, 'right')) && builtin(b, 'int');
}

module.exports = { tupleExpansion, stableInference, typedIncrement };
