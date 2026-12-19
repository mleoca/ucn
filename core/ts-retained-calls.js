'use strict';

const { sameNode } = require('../languages/utils');
const { langTraits } = require('../languages');
const { isTestPath } = require('./shared');
const { parseRevision } = require('./change-kinds');

const field = (node, key) => node?.childForFieldName(key);
const only = n => n?.namedChildCount === 1 ? n.firstNamedChild : null;
const id = n => n?.type === 'identifier';
const plain = (n, ...parts) => n?.childCount === parts.length && n.children.every((child, i) =>
    typeof parts[i] === 'string' ? child.text === parts[i] : sameNode(child, parts[i]));
const code = n => n.namedChildren.filter(x => x.type !== 'comment');
const binary = (n, op) => n?.type === 'binary_expression' && field(n, 'operator')?.text === op;

// Every changed token must belong to one of the checked intervals.
// Include the rest of the module so a coincident edit to the target or
// a local type declaration cannot borrow the retained invocation proof.
function sameOutside(a, b, intervals) {
    const x = a.text, y = b.text;
    let i = 0, j = 0;
    for (const [l, r, m, n] of intervals) {
        const s = l.startIndex - a.startIndex, t = m.startIndex - b.startIndex;
        if (s < i || t < j || x.slice(i, s) !== y.slice(j, t)) return false;
        i = r.endIndex - a.startIndex;
        j = n.endIndex - b.startIndex;
    }
    return intervals.length > 0 && x.slice(i) === y.slice(j);
}

function builtin(index, root, name) {
    if (index.symbols.has(name) || index.symbols.has(name + 'Constructor')) return false;
    return root.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern', 'type_identifier'])
        .every(n => !n.text.includes('\\') && (n.text !== name ||
            (n.parent.type === 'member_expression' && sameNode(field(n.parent, 'object'), n))));
}

// A literal empty fallback supplies zero extra arguments. It cannot
// satisfy a tuple-rest target that relied on a nonempty prefix. Require
// the unannotated, same-module const arrow itself and an ordinary T[] rest.
function variadicTarget(root, caller, call) {
    const fn = field(call, 'function'), args = field(call, 'arguments');
    if (!id(fn) || !plain(call, fn, args) || caller.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern'])
        .some(n => n.text === fn.text && !sameNode(n, fn))) return false;
    const defs = root.descendantsOfType('variable_declarator').filter(n => field(n, 'name')?.text === fn.text);
    const decl = defs[0], arrow = field(decl, 'value');
    if (defs.length !== 1 || arrow?.type !== 'arrow_function' || field(arrow, 'type_parameters') ||
        field(decl, 'type') || decl.parent.firstChild.type !== 'const') return false;
    const top = node => node?.type === 'program' || (node?.type === 'export_statement' && node.parent.type === 'program');
    if (!top(decl.parent.parent) || !(top(caller.parent) ||
        (caller.parent.type === 'variable_declarator' && top(caller.parent.parent.parent)))) return false;
    const params = field(arrow, 'parameters')?.namedChildren;
    const rest = params?.at(-1);
    return field(rest, 'pattern')?.type === 'rest_pattern' && only(field(rest, 'type'))?.type === 'array_type' &&
        args.namedChildCount === params.length && args.namedChildren.slice(0, -1).every(n => n.type !== 'spread_element');
}

function emptySpread(index, before, after, issues) {
    if (issues.length !== 1 || issues[0].reason !== 'argument-count-not-static') return false;
    const body = field(after, 'body'), root = after.tree.rootNode;
    const call = body.descendantsOfType('call_expression').find(n => n.startIndex === issues[0].span.start);
    if (!call || call.endIndex !== issues[0].span.end || !variadicTarget(root, after, call)) return false;
    const result = call.parent.type === 'as_expression' ? call.parent : call;
    const spread = field(call, 'arguments').lastNamedChild, name = only(spread);
    if (result.parent.type !== 'return_statement' || !sameNode(result.parent, body.lastNamedChild) ||
        spread.type !== 'spread_element' || !id(name)) return false;
    const refs = after.descendantsOfType(['identifier', 'shorthand_property_identifier',
        'shorthand_property_identifier_pattern']).filter(n => n.text === name.text);
    const decl = refs[0]?.parent, assign = refs.at(-2)?.parent;
    if (decl?.type !== 'variable_declarator' || !plain(decl, refs[0]) || decl.parent.firstChild.type !== 'let' ||
        !sameNode(decl.parent.parent, body) || !sameNode(refs.at(-1), name) || refs.length < 3 || refs.length > 4 ||
        refs.slice(1, -1).some(n => n.parent.type !== 'assignment_expression' || !sameNode(field(n.parent, 'left'), n))) return false;
    if (assign?.type !== 'assignment_expression' || assign.parent.type !== 'expression_statement') return false;
    const next = field(assign, 'right'), condition = field(next, 'condition'), key = field(condition, 'left');
    const chosen = field(next, 'consequence'), empty = field(next, 'alternative');
    if (next?.type !== 'ternary_expression' || !id(key) || !plain(condition, key, '!==', 'undefined') ||
        chosen.type !== 'parenthesized_expression' || !plain(empty, '[', ']') || next.descendantsOfType('comment').length) return false;
    // The local is only read. Apart from the guard, keep the same
    // normalization, including the element type of the singleton branch.
    const normalized = only(chosen), test = field(normalized, 'condition');
    const local = only(assign.parent.previousNamedSibling);
    if (local?.type !== 'variable_declarator' || local.parent.firstChild.type !== 'const' ||
        field(local, 'name')?.text !== key.text || !field(local, 'value') ||
        normalized?.type !== 'ternary_expression' || test?.type !== 'call_expression' ||
        !plain(test, 'Array.isArray', '(' + key.text + ')') || field(normalized, 'consequence').text !== key.text ||
        !plain(field(normalized, 'alternative'), '[', key.text, ']')) return false;
    const old = before.descendantsOfType('assignment_expression').find(n =>
        field(n, 'left')?.text === name.text && field(n, 'right')?.text === normalized.text);
    const prior = field(old, 'right');
    return !!prior && sameOutside(before.tree.rootNode, root, [[prior, prior, next, next]]) &&
        builtin(index, root, 'Array') && !index.symbols.has('undefined') &&
        // A parameter or destructuring binding named undefined can parse
        // as a keyword. Require a known non-binding role across the module.
        root.descendantsOfType('undefined').every(n => ['literal_type', 'binary_expression'].includes(n.parent.type) ||
            (n.parent.type === 'variable_declarator' && sameNode(field(n.parent, 'value'), n))) &&
        !root.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern']).some(n => n.text === 'undefined');
}

// In a for-of loop, a descriptor lookup may miss. Replacing the
// non-null assertion with a continue (or an optional-chain filter)
// leaves the same descriptor type at every remaining use.
function descriptorEdit(a, b) {
    const prior = field(a, 'value'), call = field(b, 'value'), name = field(b, 'name');
    if (prior?.type !== 'non_null_expression' || call?.type !== 'call_expression' ||
        !plain(prior, call.text, '!') || field(call, 'function')?.text !== 'Object.getOwnPropertyDescriptor' ||
        !id(name) || !plain(a, name.text, '=', prior) || !plain(b, name, '=', call) ||
        [a, b].some(n => n.parent.firstChild.type !== 'const' || n.parent.namedChildCount !== 1)) return;
    const loop = b.parent.parent;
    if (loop.type !== 'statement_block' || loop.parent.type !== 'for_in_statement' ||
        field(loop.parent, 'operator')?.text !== 'of') return;
    const [decl, guard] = code(loop);
    if (!sameNode(decl, b.parent) || guard?.type !== 'if_statement' || field(guard, 'alternative') ||
        !['continue', 'continue;'].includes(field(guard, 'consequence').text)) return;
    const negation = only(field(guard, 'condition')), value = only(negation);
    if (negation?.type !== 'unary_expression' || !plain(negation, '!', value) ||
        guard.descendantsOfType('comment').length) return;
    let oldEnd = a.parent;
    if (value?.type === 'member_expression' && field(value, 'object')?.text === name.text &&
        plain(value, name.text, '?.', field(value, 'property'))) {
        oldEnd = a.parent.nextNamedSibling;
        if (oldEnd?.type !== 'if_statement' || oldEnd.text !== guard.text.replace('?.', '.')) return;
    } else if (!id(value) || value.text !== name.text) return;
    // A type query or an escaping closure could still observe the
    // declared (possibly undefined) type, instead of its flow type.
    for (const use of loop.descendantsOfType(['identifier', 'shorthand_property_identifier'])) {
        if (use.text !== name.text || sameNode(use, name) || sameNode(use, value)) continue;
        if (use.parent.type !== 'member_expression' || !sameNode(field(use.parent, 'object'), use)) return;
        for (let p = use.parent; p && !sameNode(p, loop); p = p.parent) {
            if (['type_query', 'arrow_function', 'function_expression', 'function_declaration', 'method_definition'].includes(p.type)) return;
        }
    }
    return [a, oldEnd, b, guard];
}

function descriptorLoops(index, a, b) {
    const left = a.descendantsOfType('variable_declarator'), right = b.descendantsOfType('variable_declarator');
    if (left.length !== right.length) return false;
    const intervals = [];
    for (let i = 0; i < left.length; i++) {
        const x = left[i], y = right[i];
        if (x.text === y.text || field(x, 'value')?.type !== 'non_null_expression') continue;
        const span = descriptorEdit(x, y);
        if (!span || span[3].parent.descendantsOfType('comment').some(n => n.text.includes('@ts-'))) return false;
        intervals.push(span);
    }
    return sameOutside(a, b, intervals) && !index.symbols.has('PropertyDescriptor') && builtin(index, b, 'Object');
}

// Removing a test inside a narrowed branch can widen the value at the
// throw. Even a template literal may supply a literal-typed argument.
// Allow only a direct interpolation into a standard error message.
function diagnosticThrow(index, terminal, key) {
    const uses = terminal.descendantsOfType(['identifier', 'shorthand_property_identifier']);
    if (uses.some(n => n.text.includes('\\'))) return false;
    const reads = uses.filter(n => n.text === key);
    if (!reads.length) return true;
    const statement = only(terminal);
    const expr = only(statement);
    const message = only(field(expr, 'arguments'));
    // Enum members and class fields do not bind the bare constructor.
    const shadows = index.symbols.get('Error')?.some(def => def.type !== 'field' || !def.className);
    if (expr?.type !== 'new_expression' || field(expr, 'constructor')?.text !== 'Error' ||
        message?.type !== 'template_string' || shadows || index.symbols.has('ErrorConstructor')) return false;
    const root = terminal.tree.rootNode;
    if (root.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern']).some(n =>
        n.text.includes('\\') || (n.text === 'Error' && !sameNode(field(n.parent, 'constructor'), n)))) return false;
    return reads.every(n => n.parent.type === 'template_substitution' && sameNode(n.parent.parent, message));
}

// A required string parameter can be filtered at the entry return
// instead of an inner throw. Excluding one literal leaves the general
// string type on the fallthrough path. A union or narrowing assignment
// would not have that property.
function earlyFilter(index, before, after, parameter) {
    if (only(field(after, 'return_type'))?.text !== 'void') return false;
    const a = field(before, 'body'), b = field(after, 'body');
    const first = code(a)[0], entry = code(b)[0];
    if (first?.type !== 'if_statement' || entry?.type !== 'if_statement' ||
        field(entry, 'alternative') || only(field(entry, 'consequence'))?.type !== 'return_statement' ||
        only(field(entry, 'consequence')).namedChildCount) return false;
    const old = only(field(first, 'condition')), now = only(field(entry, 'condition'));
    let test = now;
    while (binary(test, '||')) test = field(test, 'left');
    const key = field(test, 'left'), literal = field(test, 'right');
    if (!binary(test, '===') || !id(key) || literal.type !== 'string' || literal.text.includes('\\') ||
        parameter(after, key.text, 'string')?.type !== 'required_parameter' ||
        !binary(now, '||') || !old || now.text !== test.text + ' || ' + old.text) return false;
    if (old.descendantsOfType('identifier').some(n => n.text === key.text)) return false;
    const left = a.descendantsOfType('if_statement'), right = b.descendantsOfType('if_statement');
    if (left.length !== right.length) return false;
    for (let i = 1; i < left.length; i++) {
        const x = only(field(left[i], 'condition')), y = only(field(right[i], 'condition'));
        if (!binary(x, '&&') || field(x, 'left').text !== y?.text ||
            !plain(field(x, 'right'), key.text, '!==', literal.text)) continue;
        const check = only(y);
        if (!plain(y, '!', check) || check?.type !== 'call_expression' ||
            ![key.text + '.startsWith', key.text + '.endsWith', key.text + '.includes'].includes(field(check, 'function')?.text) ||
            only(field(check, 'arguments'))?.type !== 'string') return false;
        const block = right[i].parent;
        const terminal = field(right[i], 'consequence');
        if (block?.type !== 'statement_block' || !sameNode(block.parent.parent, b) ||
            field(right[i], 'alternative') || !sameNode(code(block)[0], right[i]) ||
            code(block).length !== 2 || code(block)[1].type !== 'return_statement' ||
            code(block)[1].namedChildCount || only(terminal)?.type !== 'throw_statement') return false;
        if (!diagnosticThrow(index, terminal, key.text)) return false;
        return sameOutside(before.tree.rootNode, after.tree.rootNode,
            [[a.firstNamedChild, old, b.firstNamedChild, now], [x, x, y, y]]);
    }
    return false;
}

// Another changed production module may change the called signature.
// Accept only complete copies of the same loop rewrite in such modules.
// A changed test module may not add global bindings or augment a target.
function otherEdits(index, revision, owner, descriptors) {
    for (const [file, source] of revision.base) {
        if (file === owner) continue;
        const entry = index.files.get(file);
        if (!entry || langTraits(entry.language)?.callExpressionSyntax !== 'typescript') return false;
        const current = index._readFile(file);
        if (current == null || source.length + current.length > 512 * 1024) return false;
        const a = parseRevision(source, entry.language);
        const b = index._getParsedTree(file, current, entry.language)?.rootNode || parseRevision(current, entry.language);
        if (![a, b].every(root => root && !root.hasError &&
            root.namedChildren.some(n => n.type === 'import_statement' || n.type === 'export_statement'))) return false;
        if (isTestPath(entry.relativePath)) {
            if ([a, b].some(n => n.descendantsOfType(['ambient_declaration', 'export_statement']).length ||
                n.descendantsOfType('comment').some(c => c.text.startsWith('///')))) return false;
        } else if (!descriptors || !descriptorLoops(index, a, b)) return false;
    }
    return true;
}

function guardedCalls(index, before, after, issues, revision, file, parameter) {
    // The local-source pass runs immediately after the outgoing pass.
    // Reuse only a successful proof on this exact pair of trees.
    const proved = index?._opMemo?.('guardedDescriptors');
    if (!issues.length) return proved?.get(after.tree) === before.tree;
    if (!revision?.base.has(file) || revision.base.size > 4 || revision.added.size || revision.deleted.size ||
        !field(after, 'return_type') || field(after, 'body')?.type !== 'statement_block' ||
        after.tree.rootNode.endIndex > 256 * 1024 || before.tree.rootNode.endIndex > 256 * 1024) return false;
    const a = before.tree.rootNode, b = after.tree.rootNode;
    if ([before, after].some(n => n.descendantsOfType('comment').some(c => c.text.includes('@ts-')))) return false;
    const descriptors = before.descendantsOfType('non_null_expression').some(n =>
        field(only(n), 'function')?.text === 'Object.getOwnPropertyDescriptor') && descriptorLoops(index, a, b);
    if (!descriptors && !emptySpread(index, before, after, issues) &&
        !earlyFilter(index, before, after, parameter)) return false;
    if (!otherEdits(index, revision, file, descriptors)) return false;
    if (descriptors) proved?.set(after.tree, before.tree);
    return true;
}

// Keep this independent of the Node version and any extensions installed
// on the host's prototypes. In particular, length is not callable.
const objectMethods = ['hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', 'toString', 'valueOf'];
const primitiveMethods = new Map([
    ['boolean', new Set(objectMethods)],
    ['number', new Set([...objectMethods, 'toExponential', 'toFixed', 'toPrecision'])],
    ['string', new Set([...objectMethods, 'at', 'charAt', 'charCodeAt', 'codePointAt', 'concat', 'endsWith',
        'includes', 'indexOf', 'isWellFormed', 'lastIndexOf', 'localeCompare', 'match', 'matchAll', 'normalize',
        'padEnd', 'padStart', 'repeat', 'replace', 'replaceAll', 'search', 'slice', 'split', 'startsWith', 'substr',
        'substring', 'toLocaleLowerCase', 'toLocaleUpperCase', 'toLowerCase', 'toUpperCase', 'toWellFormed',
        'trim', 'trimEnd', 'trimLeft', 'trimRight', 'trimStart'])],
]);

// A retained call can check out even when a new guard cannot be
// evaluated. There is then no unsettled call for the outgoing pass to
// report. Find direct, newly unaccounted names on the written condition.
// Missing evidence adds a review only. Existing names do not prove fit.
function guardRisks(index, before, after, written) {
    const body = field(after, 'body');
    if (!index || !written?.size || body?.type !== 'statement_block' || body.hasError ||
        body.endIndex - body.startIndex > 64000 || before.hasError) return [];
    const guards = body.descendantsOfType('if_statement');
    if (!guards.length) return [];
    const parameters = new Map();
    for (const p of field(after, 'parameters')?.namedChildren || []) {
        const name = field(p, 'pattern'), type = field(p, 'type')?.lastNamedChild;
        if (id(name) && type?.type === 'predefined_type' && primitiveMethods.has(type.text)) {
            parameters.set(name.text, primitiveMethods.get(type.text));
        }
    }
    const root = after.tree.rootNode;
    const bare = node => {
        if (!id(node) || node.text.includes('\\') || index.symbols.has(node.text) || parameters.has(node.text) ||
            root.endIndex > 256 * 1024) return false;
        const memo = index._opMemo?.('tsGuardOccurrences');
        let occurrences = memo?.get(after.tree);
        if (!occurrences) {
            occurrences = new Map();
            for (const n of root.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern'])) {
                occurrences.set(n.text, (occurrences.get(n.text) || 0) + 1);
            }
            memo?.set(after.tree, occurrences);
        }
        return occurrences.get(node.text) === 1;
    };
    const seen = new Set(), risks = [];
    function mark(n) {
        const line = n.startPosition.row + 1;
        if (!written.has(line) || seen.has(n.startIndex)) return;
        seen.add(n.startIndex);
        risks.push({ reason: 'guard-changed', name: n.text, line, column: n.startPosition.column });
    }
    for (const guard of guards) {
        const condition = field(guard, 'condition');
        for (const test of condition.descendantsOfType(['binary_expression', 'call_expression'])) {
            if (test.type === 'binary_expression') {
                if (!['===', '!==', '==', '!='].includes(field(test, 'operator')?.text)) continue;
                for (const n of [field(test, 'left'), field(test, 'right')]) {
                    if (written.has(n.startPosition.row + 1) && bare(n)) mark(n);
                }
            } else {
                const member = field(test, 'function'), receiver = field(member, 'object'), property = field(member, 'property');
                const methods = id(receiver) && parameters.get(receiver.text);
                // An unknown method is only a reason to review.
                // Ambient declarations can extend a primitive's interface.
                if (methods && property?.type === 'property_identifier' && !methods.has(property.text)) mark(property);
            }
        }
    }
    return risks.sort((a, b) => a.line - b.line || a.column - b.column);
}

module.exports = { guardedCalls, guardRisks };
