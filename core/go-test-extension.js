'use strict';

// Adding a second example can pull every call through the same tester
// into review. Require an unchanged prefix and witnesses in that scope.
const { sameNode } = require('../languages/utils');
const field = (node, key) => node?.childForFieldName(key);
const name = node => node?.type === 'identifier' && node.text !== '_' ? node.text : null;
const only = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;
const code = node => node.namedChildren.filter(n => n.type !== 'comment');
const expr = n => n?.type === 'expression_statement' ? only(n) : null;

// Dropping a repeated setup call is safe for binding purposes only when
// the same selector is still used in that block. No arguments with reads.
function optionalSetup(stmt, plainString) {
    const callback = stmt.descendantsOfType('func_literal');
    if (callback.length !== 2) return;
    const block = field(callback[1], 'body');
    const [prior, last] = code(block).slice(-2).map(expr);
    if (!last || !prior || last.type !== 'call_expression' || prior.type !== 'call_expression') return;
    const target = field(last, 'function');
    if (target.type !== 'selector_expression' || target.text !== field(prior, 'function').text ||
        target.descendantsOfType('call_expression').length || !field(last, 'arguments').namedChildren.every(plainString)) return;
    const lines = stmt.text;
    const start = lines.lastIndexOf('\n', last.startIndex - stmt.startIndex);
    const end = lines.indexOf('\n', last.endIndex - stmt.startIndex);
    const rest = lines.slice(last.endIndex - stmt.startIndex, end).trim();
    if (start < 0 || end < 0 || lines.slice(start, last.startIndex - stmt.startIndex).trim() ||
        (rest && !rest.startsWith('//'))) return;
    return [start, end];
}

// Compare the complete neighboring Run expressions, preserving all
// callback bindings and format verbs. A different call is never a witness.
function subtest(stmt, tester, { call, plainString, substitute }, shorter = false) {
    const run = expr(stmt), args = field(run, 'arguments');
    if (!call(run, tester, 'Run') || args.namedChildCount !== 2) return;
    const [label, fn] = args.namedChildren;
    if (!plainString(label) || fn.type !== 'func_literal' ||
        field(fn, 'parameters').text !== '(' + tester + ' *testing.T)') return;
    const block = field(fn, 'body'), assertion = code(block).at(-1);
    const check = field(assertion, 'condition'), literal = field(check, 'right');
    const report = expr(only(field(assertion, 'consequence'))), values = field(report, 'arguments');
    if (assertion?.type !== 'if_statement' || field(assertion, 'initializer') || field(assertion, 'alternative') ||
        !['!=', '=='].includes(field(check, 'operator')?.text) || !name(field(check, 'left')) ||
        !literal || !plainString(literal) || !call(report, tester, 'Errorf') || values.namedChildCount !== 2 ||
        name(values.lastNamedChild) !== name(field(check, 'left'))) return;
    const format = values.firstNamedChild;
    if (!plainString(format) || format.text.split('%').length !== 2 || !format.text.includes('%q')) return;
    const edits = [label, literal, format].map(n => [n, '""']);
    const normalized = [substitute(stmt, edits)];
    const range = shorter && optionalSetup(stmt, plainString);
    if (range) {
        const [start, end] = range;
        if (start > label.endIndex - stmt.startIndex && end < literal.startIndex - stmt.startIndex) {
            const shift = label.text.length - 2;
            normalized.push(normalized[0].slice(0, start - shift) + normalized[0].slice(end - shift));
        }
    }
    return normalized;
}

// A fresh assertion on a repeated call needs the actual result type.
// Look up only a direct, unshadowed helper in this file. A string-like
// defined type cannot stand in for the builtin string in strings.Contains.
function stringResult(prior, fn, invoke) {
    const helper = name(field(invoke, 'function'));
    if (!helper || fn.descendantsOfType(['identifier', 'type_identifier']).some(n =>
        n.text === helper && !sameNode(n, field(n.parent, 'function')))) return false;
    const definition = root => root.namedChildren.find(n => n.type === 'function_declaration' && name(field(n, 'name')) === helper);
    const current = definition(fn.parent);
    if (!current || field(current, 'type_parameters') || definition(prior.parent)?.text !== current.text) return false;
    const results = field(current, 'result');
    if (results?.type !== 'parameter_list' || results.namedChildCount !== 2) return false;
    return results.namedChildren.every((p, i) => p.type === 'parameter_declaration' &&
        p.childrenForFieldName('name').length <= 1 && field(p, 'type').text === ['string', 'error'][i]);
}

function repeatCheck(index, file, prior, fn, prefix, extra, tester, { builtins, imports, call, plainString, validLayout }) {
    const [reset, assign, check, assertion] = extra;
    const setter = expr(reset), method = field(setter, 'function'), obj = name(field(method, 'operand'));
    if (!obj || setter.type !== 'call_expression' || !field(method, 'field') ||
        reset.text !== method.text + '("")' || !validLayout(reset, true) ||
        assign.type !== 'assignment_statement' || field(assign, 'operator')?.text !== '=' ||
        !validLayout(assign, true) || assertion.type !== 'if_statement') return false;
    const left = field(assign, 'left'), invoke = only(field(assign, 'right'));
    const output = name(left.firstNamedChild), err = name(left.lastNamedChild);
    if (left.namedChildCount !== 2 || !output || !err || invoke?.type !== 'call_expression' ||
        !stringResult(prior, fn, invoke)) return false;
    const i = prefix.findIndex(n => n.type === 'short_var_declaration' &&
        field(n, 'left').text === left.text && field(n, 'right').text === invoke.text);
    // A copy in the same block can bind a different name introduced
    // since the first check. Limit the format inputs to its own results
    // and rule out a local declaration of the predeclared nil.
    const report = expr(only(field(check, 'consequence')));
    const values = field(report, 'arguments');
    if (i < 1 || prefix[i + 1]?.text !== check.text || check.type !== 'if_statement' ||
        ![err + ' != nil', err + ' == nil'].includes(field(check, 'condition').text) ||
        field(check, 'alternative') || field(check, 'initializer') ||
        !call(report, tester, 'Errorf') || !values?.namedChildCount || !plainString(values.firstNamedChild) ||
        values.namedChildren.slice(1).some(n => ![output, err].includes(name(n))) ||
        prior.descendantsOfType(['nil', 'identifier', 'type_identifier']).some(n =>
            n.text === 'nil' && n.parent.type !== 'binary_expression')) return false;
    // Both result names must be fresh. A pre-existing interface variable
    // in the short declaration would keep its earlier, wider type.
    const inputs = field(invoke, 'arguments').namedChildren;
    if (name(inputs[0]) !== obj || !inputs.slice(1).every(plainString) ||
        !prefix.slice(0, i - 1).some(n => n.type === 'short_var_declaration' && name(only(field(n, 'left'))) === obj) ||
        prior.descendantsOfType(['identifier', 'type_identifier']).some(n =>
            n.startIndex < prefix[i].startIndex && [output, err].includes(n.text))) return false;
    const witness = expr(prefix[i - 1]);
    if (witness?.type !== 'call_expression' || field(witness, 'function').text !== method.text ||
        !only(field(witness, 'arguments')) || !plainString(only(field(witness, 'arguments')))) return false;
    const final = prefix.at(-1);
    const lastCall = name(field(expr(final), 'function'));
    if (!(final.type === 'if_statement' && !field(final, 'alternative') || lastCall && lastCall !== 'panic') ||
        check.descendantsOfType(['labeled_statement', 'func_literal', 'goto_statement']).length) return false;
    const condition = field(assertion, 'condition'), probe = field(condition, 'operand');
    const warning = expr(only(field(assertion, 'consequence')));
    const args = field(warning, 'arguments'), key = args?.namedChild(1), msg = args?.firstNamedChild;
    if (!key || !plainString(key) || !plainString(msg) || msg.text.split('%').length !== 3 ||
        !msg.text.split('%').slice(1).every(s => s.startsWith('q')) ||
        !call(probe, 'strings', 'Contains') || !call(warning, tester, 'Errorf') ||
        condition.text !== '!strings.Contains(' + output + ', ' + key.text + ')' ||
        condition.endPosition.row !== field(assertion, 'consequence').startPosition.row ||
        field(assertion, 'initializer') || field(assertion, 'alternative') ||
        warning.text !== tester + '.Errorf(' + msg.text + ', ' + key.text + ', ' + output + ')' ||
        !validLayout(probe, true) || !validLayout(warning, true)) return false;
    return imports(fn, 'strings') && builtins(index, file, fn, ['error', 'string', 'nil']);
}

function testExtension(index, file, a, b, helpers) {
    if (b.type !== 'function_declaration' || !name(field(b, 'name'))?.startsWith('Test') ||
        !helpers.imports(b, 'testing')) return false;
    const args = field(b, 'parameters'), tester = name(field(only(args), 'name'));
    if (!tester || args.text !== '(' + tester + ' *testing.T)') return false;
    const old = code(field(a, 'body')), next = code(field(b, 'body'));
    const extra = next.slice(old.length);
    if (!old.length || ![1, 4].includes(extra.length) ||
        a.text.slice(0, old.at(-1).endIndex - a.startIndex) !== b.text.slice(0, next[old.length - 1].endIndex - b.startIndex) ||
        !helpers.validLayout(b) || extra.some((n, i) => n.startPosition.row <= next[old.length + i - 1].endPosition.row)) return false;
    if (extra.some(stmt => stmt.descendantsOfType('interpreted_string_literal')
        .some(n => n.startPosition.row !== n.endPosition.row))) return false;
    if (extra.length === 4) return repeatCheck(index, file, a, b, old, extra, tester, helpers);
    const added = subtest(extra[0], tester, helpers);
    return !!added && !!subtest(old.at(-1), tester, helpers, true)?.includes(added[0]);
}

module.exports = { testExtension };
