'use strict';

const { sameNode } = require('../languages/utils');

const STRINGS = ['interpreted_string_literal', 'raw_string_literal'];
const FORMAT = new Map([['Sprintf', 0], ['Errorf', 0], ['Printf', 0], ['Fprintf', 1]]);

// Compare a small subset of fmt directives, including indexed arguments.
// Literal %% consumes nothing. An unfamiliar directive or an escape that
// could encode '%' defeats the proof. Only read an AST string literal.
function directives(literal) {
    const text = literal.text;
    const raw = literal.type === 'raw_string_literal';
    const verbs = [];
    for (let i = 1; i < text.length - 1; i++) {
        const c = text[i];
        if (c === '\0' || c === '\ufeff' || c === '\ufffd' || c === '\r') return null;
        if (!raw && c === '\\') {
            if (!'abfnrtv"\\'.includes(text[++i])) return null;
        } else if (c === '%') {
            const start = i;
            if (text[++i] === '%') continue;
            // Fixed flags and widths consume no arguments. A dynamic
            // width or precision stays outside this subset.
            while ('+#- 0'.includes(text[i])) i++;
            while (text[i] >= '0' && text[i] <= '9') i++;
            if (text[i] === '[') {
                i++;
                if (!(text[i] >= '1' && text[i] <= '9')) return null;
                while (text[i] >= '0' && text[i] <= '9') i++;
                if (text[i++] !== ']') return null;
            }
            if (!'vTtbcdoOxXUeEfFgGsqwp'.includes(text[i])) return null;
            verbs.push(text.slice(start, i + 1));
        }
    }
    // Vet rejects an argument spread when the final '%' disappears,
    // even if the old format only used literal %% and consumed no args.
    return (text.includes('%') ? '%' : '') + verbs.join('');
}

// Require a direct format argument. A constant conversion, a map key,
// Println and concatenated strings all have different checking rules.
function formatArgument(literal) {
    const args = literal.parent;
    if (args.type !== 'argument_list' || args.parent?.type !== 'call_expression') return false;
    const selector = args.parent.childForFieldName('function');
    if (selector?.type !== 'selector_expression' || selector.childForFieldName('operand')?.text !== 'fmt') return false;
    const position = FORMAT.get(selector.childForFieldName('field')?.text);
    return position !== undefined && sameNode(args.namedChildren.filter(n => n.type !== 'comment')[position], literal);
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
    let a = 0, b = 0;
    for (let i = 0; i < left.length; i++) {
        const x = left[i], y = right[i];
        if (x.type !== y.type) return false;
        if (x.text === y.text) continue;
        if (was.slice(a, x.startIndex - before.startIndex) !== now.slice(b, y.startIndex - after.startIndex)) return false;
        if (!formatArgument(x) || !formatArgument(y)) return false;
        const verbs = directives(x);
        if (verbs === null || verbs !== directives(y)) return false;
        a = x.endIndex - before.startIndex;
        b = y.endIndex - after.startIndex;
    }
    if (!a || was.slice(a) !== now.slice(b)) return false;
    const imports = importsOf(before);
    return imports !== null && imports === importsOf(after);
}

module.exports = { equivalentCallContext };
