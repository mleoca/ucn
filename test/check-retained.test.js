'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { parseRevision } = require('../core/change-kinds');
const { retainedCalls } = require('../core/retained-call');
const { stableInference, tupleExpansion, typedIncrement } = require('../core/python-body-proof');

function read(code, syntax = 'python') {
    const root = parseRevision(code, syntax);
    assert.ok(!root.hasError, code);
    return root.descendantsOfType(syntax === 'python' ? 'function_definition' : 'function_declaration')[0];
}

describe('fix #674: only unrelated calls survive a proved local substitution', () => {
    function paired(before, after, syntax = 'python', index) {
        const a = read(before, syntax), b = read(after, syntax);
        const site = b.descendantsOfType(['call_expression', 'call']).find(n => n.text.startsWith('keep('));
        assert.ok(site);
        const span = { start: site.startIndex, end: site.endIndex };
        assert.ok(!retainedCalls(a, b, syntax, [{ span, reach: 'lines-replaced' }]));
        return retainedCalls(a, b, syntax, [{ span, reach: 'unwritten-line' }], index);
    }

    it('recognizes byte escapes, preserving the raw string distinction', () => {
        const code = s => 'def f():\n    a = ' + s + '\n    keep(a)\n';
        assert.ok(paired(code('b"\\x1C"'), code('b"\\x1c"')));
        for (const prefix of ['r', 'br']) assert.ok(!paired(code(prefix + '"\\x1C"'), code(prefix + '"\\x1c"')));
        assert.ok(!paired(code('b"\\x1C"'), code('b"\\x1b"')));
    });

    it('accepts a spelling correction in a builtin exception, declining a new read or a shadow', () => {
        const src = s => 'def f(x):\n    keep(x)\n    raise RuntimeError(' + s + ')\n';
        assert.ok(paired(src('"nmae"'), src('"name"')));
        assert.ok(!paired(src('"value"'), src('f"{x.unknown!r}"')));
        const shadow = 'def f(RuntimeError):\n    keep(RuntimeError)\n    raise RuntimeError("ok")\n';
        assert.ok(!paired(shadow, shadow.replace('"ok"', '"no"')));
    });

    it('requires an actual same-branch attribute read before interpolating it', () => {
        const before = 'def f(x):\n    keep(x)\n    if x.status == 1:\n        return\n' +
            '    else:\n        raise ValueError("Bad " "{x.status!r}")';
        const after = before.replace('"{x.status', 'f"{x.status');
        assert.ok(paired(before, after));
        assert.ok(!paired(before, after.replace('{x.status', '{x.total')));
    });

    it('preserves string checks only for the same typed input and a valid expression', () => {
        const code = test => 'function f(key: string) { if (' + test + ') return; keep(key); }';
        const before = code('key.startsWith("A")');
        assert.ok(paired(before, code('/^foo-/i.test(key)'), 'typescript'));
        const project = { symbols: new Map([['String', [{}]]]) };
        assert.ok(!paired(before, code('/^foo/i.test(key)'), 'typescript', project));
        for (const test of ['/^foo/i.test(other)', '/[a-z]/.test(key)', '/^foo/.test(key) && other']) {
            assert.ok(!paired(before, code(test), 'typescript'));
        }
        assert.ok(!paired(before, code('/^foo/i.test(key)').replace('keep(key)', 'keep(1)'), 'typescript'));
    });

    it('requires a number default in the same argument position', () => {
        const code = value => 'function f(x: number, precision?: number) { keep(x); const a = x.toFixed(' + value + '); }';
        assert.ok(paired(code('precision || 2'), code('precision ?? 2'), 'typescript'));
        assert.ok(!paired(code('precision || 2'), code('precision ?? "2"'), 'typescript'));
        assert.ok(!paired(code('precision || 2'), code('precision ?? 3'), 'typescript'));
    });
});

describe('fix #675: Python inferred results and fixed tuple inputs', () => {
    it('does not drop a changed branch result, test expression or narrowing', () => {
        const def = name => read('def f(a: bool, b: bool):\n    if ' + name + ':\n        return 1\n    return 2');
        assert.ok(stableInference(def('a'), def('b')));
        assert.ok(!stableInference(def('a'), def('not b')));
        const after = 'def f(a: bool, b: bool):\n    if b:\n        return "one"\n    return 2';
        assert.ok(!stableInference(def('a'), read(after)));
    });

    it('declines shadowed output and updates to untyped attributes', () => {
        const first = 'def f(x: int):\n    return x';
        const next = first.replace('return', 'print(x)\n    return');
        assert.ok(stableInference(read(first), read(next)));
        const shadow = 'from custom import print\n';
        assert.ok(!stableInference(read(shadow + first), read(shadow + next)));
        const code = 'class Stats:\n    hits = 1\n    def run(self):\n        self.hits += 1\n        return 1';
        const typed = code.replace('hits =', 'hits: int =');
        assert.ok(typedIncrement(read(typed), read(typed.replace('+= 1', '+= 2'))));
        for (const value of ['2j', '02', '2J', '20.0']) {
            assert.ok(!typedIncrement(read(typed), read(typed.replace('+= 1', '+= ' + value))));
        }
        assert.ok(!typedIncrement(read(code), read(code.replace('+= 1', '+= 2'))));
    });

    it('checks exact literal values and requires a distinct local name', () => {
        const original = read('def f():\n    return calculate(1, 2)');
        const after = 'def f():\n    args = (1, 2)\n    return calculate(*args)';
        assert.ok(tupleExpansion(original, read(after)));
        for (const edit of [after.replace('1, 2', '1,'), after.replace('1, 2', '1, 3'),
            ...['async', 'await', '__ｄebug__', 'calculate'].map(name => after.replaceAll('args', name)), after.replace('calculate', 'other')]) {
            assert.ok(!tupleExpansion(original, read(edit)));
        }
    });
});
