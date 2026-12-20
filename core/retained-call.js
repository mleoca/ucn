'use strict';

const { sameNode } = require('../languages/utils');

const field = (node, key) => node?.childForFieldName(key);
const id = node => node?.type === 'identifier';
const method = node => node?.type === 'call_expression' && field(node, 'function')?.type === 'member_expression'
    ? field(node, 'function') : null;
const args = node => field(node, 'arguments')?.namedChildren || [];
const receiver = node => field(method(node), 'object');
const property = node => field(method(node), 'property')?.text;

// Only the paired subexpressions may differ. All other source, including
// comments, other arguments and statement boundaries, must stay identical.
function sameAround(prior, next, pairs, issues) {
    if (!pairs.length) return false;
    const was = prior.text, now = next.text;
    let a = 0, b = 0;
    for (const [left, right] of pairs) {
        const start = left.startIndex - prior.startIndex, end = right.startIndex - next.startIndex;
        if (start < a || end < b || was.slice(a, start) !== now.slice(b, end)) return false;
        if (issues.some(({ span }) => span.start < right.endIndex && right.startIndex < span.end)) return false;
        a = left.endIndex - prior.startIndex;
        b = right.endIndex - next.startIndex;
    }
    return was.slice(a) === now.slice(b);
}

function paired(before, after, type, accept, issues) {
    const left = before.descendantsOfType(type), right = after.descendantsOfType(type);
    if (left.length !== right.length) return false;
    const pairs = [];
    for (let i = 0; i < left.length; i++) {
        const x = left[i], y = right[i];
        if (x.text === y.text) continue;
        if (!accept(x, y)) return false;
        pairs.push([x, y]);
    }
    return sameAround(before, after, pairs, issues);
}

function escapeSpelling(a, b) {
    // Change the case of hex digits inside an actual byte escape only.
    // A raw string or an escaped backslash has no such AST token.
    const hex = s => s.length === 4 && s.startsWith('\\x') &&
        [...s.slice(2)].every(c => '0123456789abcdefABCDEF'.includes(c));
    return hex(a.text) && hex(b.text) && a.text.toLowerCase() === b.text.toLowerCase();
}

function exceptionText(node) {
    const parent = node.parent;
    const list = parent.type === 'concatenated_string' ? parent.parent : parent;
    const call = list?.parent, name = field(call, 'function');
    if (list?.type !== 'argument_list' || list.namedChildCount !== 1 || call.type !== 'call' ||
        call.parent?.type !== 'raise_statement' || !id(name) ||
        !['RuntimeError', 'ValueError', 'TypeError', 'KeyError', 'AssertionError'].includes(name.text)) return;
    return name;
}

// An interpolation is new executable code. Allow only the repr of a
// member chain already read in the immediately preceding branch test.
function testedInterpolation(node) {
    const values = node.namedChildren.filter(c => c.type === 'interpolation');
    if (values.length !== 1 || values[0].namedChildCount !== 2 ||
        field(values[0], 'type_conversion')?.text !== '!r') return false;
    const value = field(values[0], 'expression');
    let base = value;
    while (base?.type === 'attribute') base = field(base, 'object');
    if (!id(base) || value.type !== 'attribute') return false;
    const statement = node.parent?.parent?.parent?.parent;
    const branch = statement?.parent?.parent;
    if (branch?.type !== 'else_clause' || statement.parent.namedChildren.filter(n => n.type !== 'comment')[0]?.startIndex !==
        statement.startIndex) return false;
    const condition = field(branch.previousNamedSibling, 'condition') || field(branch.parent, 'condition');
    return condition?.type === 'comparison_operator' && condition.firstNamedChild?.text === value.text;
}

function pythonMessage(a, b) {
    const name = exceptionText(b);
    if (!name || name.text !== exceptionText(a)?.text) return false;
    const plain = node => ['"', "'"].includes(node.firstNamedChild?.text) &&
        node.namedChildren.every(n => ['string_start', 'string_end', 'string_content'].includes(n.type)) &&
        !node.text.includes('\\');
    if (!plain(a) || (!plain(b) && !(b.text === 'f' + a.text && testedInterpolation(b)))) return false;
    // Do not assume a binding supplied by a project is the builtin.
    return !b.tree.rootNode.descendantsOfType('wildcard_import').length &&
        !b.tree.rootNode.descendantsOfType('identifier').some(n => n.text.normalize('NFKC') === name.text &&
        !(n.parent.type === 'call' && sameNode(field(n.parent, 'function'), n) && n.parent.parent.type === 'raise_statement'));
}

function parameter(owner, name, type) {
    const list = field(owner, 'parameters')?.namedChildren || [];
    const param = list.find(p => field(p, 'pattern')?.text === name);
    if (field(param, 'type')?.lastNamedChild?.text !== type) return null;
    // Do not use the parameter's type after a local shadow or assignment.
    const body = field(owner, 'body');
    for (const n of body.descendantsOfType(['variable_declarator', 'assignment_expression', 'augmented_assignment_expression',
        'required_parameter', 'optional_parameter', 'catch_clause', 'for_in_statement', 'function_declaration',
        'arrow_function', 'function_expression', 'class_declaration', 'abstract_class_declaration',
        'enum_declaration', 'generator_function_declaration'])) {
        const target = field(n, 'name') || field(n, 'left') || field(n, 'pattern') || field(n, 'parameter');
        if (target?.text === name || target?.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern'])
            .some(t => t.text === name)) return null;
    }
    return param;
}

// A typeof check can leave a subtype with its own overloads. Only a
// union written entirely in primitives rules out those refinements.
function primitiveAlternatives(owner, name) {
    const formal = field(owner, 'parameters')?.namedChildren.find(p => field(p, 'pattern')?.text === name);
    const annotation = field(formal, 'type');
    const type = annotation?.lastNamedChild;
    if (!type || !parameter(owner, name, type.text)) return null;
    const alternatives = new Set();
    function collect(node) {
        if (node.type === 'union_type') return node.namedChildren.every(collect);
        if (!['predefined_type', 'literal_type'].includes(node.type) ||
            !['number', 'boolean', 'bigint', 'string', 'symbol', 'null', 'undefined'].includes(node.text)) return false;
        alternatives.add(node.text);
        return true;
    }
    return collect(type) ? alternatives : null;
}

function numberDefault(owner, a, b) {
    const left = field(b, 'left'), right = field(b, 'right');
    if (field(a, 'operator')?.text !== '||' || field(b, 'operator')?.text !== '??' ||
        !id(left) || right?.type !== 'number' || right.text.endsWith('n') ||
        field(a, 'left')?.text !== left.text || field(a, 'right')?.text !== right.text) return false;
    const parent = b.parent?.parent;
    const object = receiver(parent);
    if (!id(object)) return false;
    const branch = parent.parent?.parent?.parent?.parent;
    const test = field(branch, 'condition')?.firstNamedChild;
    const narrowed = branch?.type === 'if_statement' && field(branch, 'consequence')?.firstNamedChild?.startIndex ===
        parent.parent?.parent?.startIndex && field(test, 'operator')?.text === '===' &&
        field(test, 'left')?.firstChild?.type === 'typeof' && field(field(test, 'left'), 'argument')?.text === object.text &&
        ["'number'", '"number"'].includes(field(test, 'right')?.text);
    if (narrowed ? !primitiveAlternatives(owner, object.text)?.has('number') :
        parameter(owner, object.text, 'number')?.type !== 'required_parameter') return false;
    // An earlier assertion or predicate, including an imported one, can
    // refine number to an intersection with a literal-only toFixed overload.
    // The precision must also retain its full numeric type. A test such
    // as digits === 0 can make || and ?? select different literal overloads,
    // including ones a dependency adds outside the indexed source.
    const guard = narrowed && field(field(test, 'left'), 'argument');
    for (const use of field(owner, 'body').descendantsOfType(['identifier', 'shorthand_property_identifier'])) {
        if (use.startIndex >= object.startIndex) break;
        if (use.text === left.text || (use.text === object.text && !sameNode(use, guard))) return false;
    }
    return parameter(owner, left.text, 'number')?.type === 'optional_parameter' &&
        b.parent.type === 'arguments' && args(parent).length === 1 && property(parent) === 'toFixed' &&
        sameNode(field(parent?.parent, 'value'), parent) && parent.parent.type === 'variable_declarator' &&
        a.parent?.type === 'arguments' && args(a.parent.parent).length === 1 &&
        a.descendantsOfType('comment').length === 0 && b.descendantsOfType('comment').length === 0;
}

function stringTest(node) {
    if (['startsWith', 'endsWith', 'includes'].includes(property(node)) && id(receiver(node)) &&
        args(node).length === 1 && args(node)[0].type === 'string') return receiver(node).text;
    if (node.type !== 'binary_expression') return;
    const left = field(node, 'left'), right = field(node, 'right');
    if (field(node, 'operator')?.text === '===' && right?.text === '-1' && property(left) === 'indexOf' &&
        id(receiver(left)) && args(left).length === 1 && args(left)[0].type === 'string') return receiver(left).text;
}

// Limit new regex literals to plain characters or one character set.
// Tree-sitter accepts malformed regular expressions as literal tokens.
function regexTest(node) {
    const call = node.type === 'unary_expression' && node.firstChild.type === '!' ? field(node, 'argument') : node;
    if (property(call) !== 'test' || field(call, 'type_arguments') || args(call).length !== 1 || !id(args(call)[0])) return;
    const regex = receiver(call);
    if (regex?.type !== 'regex' || !['', 'i'].includes(field(regex, 'flags')?.text || '')) return;
    const pattern = field(regex, 'pattern')?.text;
    if (!pattern) return;
    const text = pattern.startsWith('[') && pattern.endsWith(']') ? pattern.slice(1, -1) :
        pattern.startsWith('^') ? pattern.slice(1) : '';
    if (text && [...text].every(c => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_=%&'.includes(c) ||
        (c === '+' && pattern.startsWith('[')) || (c === '-' && pattern.startsWith('^')))) return args(call)[0].text;
}

// A predicate or assertion from another file can narrow a parameter
// even on the fallthrough path. Do not rely on its written type after
// passing it to another call. Direct tests on literal RegExps cannot
// supply a project-defined predicate when augmentation is ruled out.
function stringParameter(owner, name, test) {
    const param = parameter(owner, name, 'string');
    if (!param) return null;
    const root = owner.tree.rootNode;
    for (const call of field(owner, 'body').descendantsOfType('call_expression')) {
        if (call.startIndex >= test.startIndex) break;
        if (!field(call, 'arguments')?.descendantsOfType('identifier').some(arg => arg.text === name)) continue;
        if (property(call) !== 'test') return null;
        const re = receiver(call);
        if (re?.type === 'regex') continue;
        if (!id(re)) return null;
        const definitions = root.descendantsOfType('variable_declarator').filter(n => field(n, 'name')?.text === re.text);
        const binding = definitions[0];
        if (definitions.length !== 1 || field(binding, 'value')?.type !== 'regex' || field(binding, 'type') ||
            binding.parent.firstChild.type !== 'const' || binding.parent.parent.type !== 'program' ||
            field(owner, 'parameters').descendantsOfType('identifier').some(n => n.text === re.text)) return null;
    }
    return param;
}

function equalTest(owner, a, b) {
    if (a.text === b.text) return true;
    const name = regexTest(b);
    if (name) {
        const param = stringParameter(owner, name, b);
        return param?.type === 'required_parameter' && stringTest(a) === name;
    }
    const parts = n => field(n, 'operator')?.text === '&&' ? [...parts(field(n, 'left')), field(n, 'right')] : [n];
    const left = parts(a), right = parts(b);
    if (left.length < 2 || right.length < 2) return false;
    const last = right.at(-1), key = regexTest(last);
    if (key && right.at(-2).text === key && stringParameter(owner, key, last) && right.length <= left.length &&
        right.slice(0, -1).every((n, i) => n.text === left[i].text) &&
        left.slice(right.length - 1).every(n => stringTest(n) === key)) return true;
    return left.length === right.length && left.every((n, i) => equalTest(owner, n, right[i]));
}

function sameTests(before, after, issues) {
    const conditions = n => n.descendantsOfType('if_statement').map(t => field(t, 'condition'));
    const left = conditions(before), right = conditions(after);
    if (left.length !== right.length) return false;
    const pairs = [];
    for (let i = 0; i < left.length; i++) {
        const a = left[i], b = right[i];
        if (a.text === b.text) continue;
        // An outer guard or nested callback can change the receiver
        // from the parameter's annotated type to a predicate overload.
        if (!sameNode(b.parent?.parent, field(after, 'body')) || !sameNode(a.parent?.parent, field(before, 'body'))) return false;
        if (a.namedChildCount !== 1 || b.namedChildCount !== 1 ||
            a.descendantsOfType('comment').length || b.descendantsOfType('comment').length ||
            !equalTest(after, a.firstNamedChild, b.firstNamedChild)) return false;
        pairs.push([a, b]);
    }
    return sameAround(before, after, pairs, issues);
}

function retainedCalls(before, after, syntax, issues, index, revision, file) {
    if (syntax === 'python' && issues.every(i => i.reason === 'argument-count-not-static') &&
        require('./python-body-proof').tupleExpansion(before, after)) return true;
    if (syntax === 'python' && require('./python-retained-calls').settledPythonEdit(index, before, after, issues)) return true;
    if (!['typescript', 'python'].includes(syntax) || before.tree.rootNode.hasError || after.tree.rootNode.hasError ||
        before.text.length + after.text.length > 64000 || !issues.every(i => i.reach === 'unwritten-line' && i.span)) return false;
    if (syntax === 'python') {
        return paired(before, after, 'escape_sequence', escapeSpelling, issues) ||
            paired(before, after, 'string', pythonMessage, issues);
    }
    // Spelled identifiers and their escaped forms bind to the same name.
    // Avoid reasoning about shadowing from raw names in that case.
    if (after.tree.rootNode.descendantsOfType(['identifier', 'type_identifier', 'property_identifier',
        'shorthand_property_identifier', 'shorthand_property_identifier_pattern'])
        .some(n => n.text.includes('\\'))) return false;
    // Ambient declarations may add a predicate overload in another module.
    if (index) {
        const augmented = () => {
            if (['Number', 'String', 'RegExp'].some(name => index.symbols.has(name))) return true;
            // Another source file may also spell an ambient type with
            // Unicode escapes. Decline instead of decoding raw spellings.
            for (const name of index.symbols.keys()) if (name.includes('\\')) return true;
            return false;
        };
        const proof = index._opMemo?.('possiblyAugmentedPrimitives', () => ({ found: augmented() }));
        if (proof?.found ?? augmented()) return false;
    }
    if (after.tree.rootNode.descendantsOfType(['interface_declaration', 'ambient_declaration']).some(n =>
        ['Number', 'String', 'RegExp'].includes(field(n, 'name')?.text))) return false;
    return (!after.tree.rootNode.descendantsOfType('type_predicate').length && sameTests(before, after, issues)) ||
        paired(before, after, 'binary_expression', (a, b) => numberDefault(after, a, b), issues) ||
        require('./ts-retained-calls').guardedCalls(index, before, after, issues, revision, file, parameter);
}

module.exports = { retainedCalls };
