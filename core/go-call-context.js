'use strict';

const { sameNode } = require('../languages/utils');

const STRINGS = ['interpreted_string_literal', 'raw_string_literal'];
const FORMAT = new Map([['Sprintf', 0], ['Errorf', 0], ['Printf', 0], ['Fprintf', 1]]);

// Compare a small subset of fmt directives, including indexed arguments.
// Literal %% consumes nothing. An unfamiliar directive or an escape that
// could encode '%' defeats the proof. Only read an AST string literal.
function addDirectives(literal, format) {
    const text = literal.text;
    const raw = literal.type === 'raw_string_literal';
    for (let i = 1; i < text.length - 1; i++) {
        const c = text[i];
        if (c === '\0' || c === '\ufeff' || c === '\ufffd' || c === '\r') return false;
        if (!raw && c === '\\') {
            if (!'abfnrtv"\\'.includes(text[++i])) return false;
        } else if (c === '%') {
            format.percent = true;
            const start = i;
            if (text[++i] === '%') continue;
            // Fixed flags and widths consume no arguments. A dynamic
            // width or precision stays outside this subset.
            while ('+#- 0'.includes(text[i])) i++;
            while (text[i] >= '0' && text[i] <= '9') i++;
            if (text[i] === '[') {
                i++;
                if (!(text[i] >= '1' && text[i] <= '9')) return false;
                while (text[i] >= '0' && text[i] <= '9') i++;
                if (text[i++] !== ']') return false;
            } else format.indexed = false;
            if (!'vTtbcdoOxXUeEfFgGsqwp'.includes(text[i])) return false;
            if (text[i] === 'w') format.indexed = false;
            format.verbs.push(text.slice(start, i + 1));
        }
    }
    return true;
}

// The entire argument must be a fixed sum of string literals. Parse each
// piece independently so a split directive or concealed percent, even in
// an unchanged piece, prevents a proof. Check the combined argument once.
function formatArgument(literal) {
    let expr = literal;
    while (expr.parent?.type === 'binary_expression' || expr.parent?.type === 'parenthesized_expression') {
        expr = expr.parent;
    }
    const args = expr.parent;
    if (args.type !== 'argument_list' || args.parent?.type !== 'call_expression') return null;
    const selector = args.parent.childForFieldName('function');
    if (selector?.type !== 'selector_expression' || selector.childForFieldName('operand')?.text !== 'fmt') return null;
    const operation = selector.childForFieldName('field')?.text;
    const position = FORMAT.get(operation);
    if (position === undefined || !sameNode(args.namedChildren.filter(n => n.type !== 'comment')[position], expr)) return null;

    const format = { verbs: [], indexed: true, percent: false };
    const pending = [expr];
    let spelling = '';
    while (pending.length) {
        const node = pending.pop();
        if (STRINGS.includes(node.type)) {
            if (!addDirectives(node, format)) return null;
            if (operation === 'Sprintf' && spelling.length <= 5) spelling += node.text.slice(1, -1);
        } else if (node.type === 'binary_expression' && node.childForFieldName('operator')?.text === '+') {
            pending.push(node.childForFieldName('right'), node.childForFieldName('left'));
        } else if (node.type === 'parenthesized_expression' && node.namedChildCount === 1) {
            pending.push(node.firstNamedChild);
        } else return null;
    }
    // Vet's hostport check depends on the entire address spelling, even
    // through an intervening variable. None of the escapes admitted above
    // can encode a character in these formats.
    if (spelling === '%s:%d' || spelling === '%s:%s') return null;
    // A repeat checks the same operand only when every verb explicitly
    // selects one. An implicit verb in any piece can use the prior cursor.
    // Keep wrapping (%w) exact. Vet also cares if a spread loses its last %.
    const verbs = format.indexed ? [...new Set(format.verbs)] : format.verbs;
    return { end: expr.endIndex, key: (format.percent ? '%' : '') + verbs.join('') };
}

function importsOf(node) {
    const root = node.parent;
    if (root?.type !== 'source_file' || root.hasError) return null;
    const imports = root.namedChildren.filter(n => n.type === 'import_declaration');
    const specs = imports.flatMap(n => n.descendantsOfType('import_spec'));
    if (!specs.some(s => !s.childForFieldName('name') && s.childForFieldName('path')?.text === '"fmt"')) return null;
    // A parameter or local binding can hide the package. Accept only uses
    // of fmt as the operand of a selector, including inside nested scopes.
    if (node.descendantsOfType(['identifier', 'type_identifier']).some(n =>
        n.text === 'fmt' && n.parent?.type !== 'selector_expression')) return null;
    return JSON.stringify(imports.map(n => n.text));
}

// A spelling change can otherwise pull every statement sharing a name
// with the writer or format arguments into review. Require *all* source
// around the changed literals to match, including comments and newlines.
function equivalentCallContext(before, after) {
    if (!before || !after || before.type !== after.type) return false;
    const left = before.descendantsOfType(STRINGS);
    if (!left.length) return false;
    const right = after.descendantsOfType(STRINGS);
    if (left.length !== right.length) return false;
    const was = before.text, now = after.text;
    let a = 0, b = 0, endX = 0, endY = 0;
    for (let i = 0; i < left.length; i++) {
        const x = left[i], y = right[i];
        if (x.type !== y.type) return false;
        if (x.text === y.text) continue;
        if (was.slice(a, x.startIndex - before.startIndex) !== now.slice(b, y.startIndex - after.startIndex)) return false;
        if (x.startIndex >= endX || y.startIndex >= endY) {
            const from = formatArgument(x), to = formatArgument(y);
            if (!from || !to || from.key !== to.key) return false;
            endX = from.end;
            endY = to.end;
        }
        a = x.endIndex - before.startIndex;
        b = y.endIndex - after.startIndex;
    }
    if (!a || was.slice(a) !== now.slice(b)) return false;
    const imports = importsOf(before);
    return imports !== null && imports === importsOf(after);
}

module.exports = { equivalentCallContext, settledGoEdit: require('./go-retained-calls').settledGoEdit };
