'use strict';

require('./helpers/fixture-git').useFixtureGit();
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { rm } = require('./helpers');
const { materialize, answersFor, detailOf } = require('../eval/run-check-matrix');

function compare(ext, before, after) {
    const file = 'lib.' + ext;
    const change = { base: { [file]: before }, after: { [file]: after } };
    const dir = materialize(change);
    try {
        const { worktree, staged } = answersFor(change, dir);
        assert.strictEqual(detailOf(worktree), detailOf(staged));
        assert.strictEqual(worktree?.trust?.status, staged?.trust?.status);
        return (worktree?.changed || []).filter(item => item.name === 'inner');
    } finally { rm(dir); }
}

describe('fix #750: diff nested functions within their lexical owners', () => {
    for (const ext of ['py', 'ts', 'tsx']) {
        const py = ext === 'py';
        const first = py
            ? 'def first():\n    def inner():\n        return 1\n    return inner()\n\n'
            : 'function first() {\n    function inner() { return 1; }\n    return inner();\n}\n\n';
        const second = py
            ? 'def second():\n    def inner(x):\n        return 1\n    return inner(2)\n\n'
            : 'function second() {\n    function inner(x: number) { return 1; }\n    return inner(2);\n}\n\n';
        const missing = py ? 'def second():\n    return inner(2)\n\n' : 'function second() {\n    return inner(2);\n}\n\n';
        const change = code => code.replace(py ? 'inner(x)' : 'inner(x: number)', 'inner()');

        it(ext + ': catches a header edit that becomes byte-identical to a sibling', () => {
            const rows = compare(ext, first + second, first + change(second));
            assert.strictEqual(rows.length, 1);
            assert.strictEqual(rows[0].kind, 'modified');
            assert.strictEqual(rows[0].line, first.split('\n').length + 1);
            assert.ok(rows[0].reasons.includes('header'));
            assert.strictEqual(rows[0].verdict, 'blocked');
        });

        it(ext + ': follows async declarations and a captured call after shifting lines', () => {
            const asyncFn = s => s.replaceAll(py ? 'def inner' : 'function inner', py ? 'async def inner' : 'async function inner');
            const closure = second.replace('return inner(2)', py
                ? 'def read():\n        return inner(2)\n    return read()'
                : 'function read() { return inner(2); }\n    return read()');
            const rows = compare(ext, asyncFn(first + closure), asyncFn(first + '\n\n' + change(closure)));
            assert.strictEqual(rows.length, 1);
            assert.strictEqual(rows[0].kind, 'modified');
            assert.notStrictEqual(rows[0].verdict, 'ready');
        });

        it(ext + ': adding a local in another function cannot erase a deletion', () => {
            const third = second.replace('second', 'third');
            const rows = compare(ext, first + second, first + missing + third);
            const removed = rows.find(row => row.kind === 'deleted');
            assert.ok(removed);
            assert.notStrictEqual(removed.verdict, 'ready');
            assert.ok(rows.some(row => row.kind === 'added'));
            assert.deepStrictEqual(compare(ext, first + second, second + first), []);
            assert.deepStrictEqual(compare(ext, first + second, first + third), []);
        });
    }

    it('does not borrow a JavaScript sibling body to erase an inferred result edit', () => {
        const first = 'function first() {\n    function inner() { return 1; }\n    return inner();\n}\n';
        const second = first.replace('first', 'second').replace('return 1', 'return "one"');
        const rows = compare('js', first + second, first + second.replace('"one"', '1'));
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].kind, 'modified');
        assert.ok(rows[0].reasons.includes('inferred-return-contract'));
    });

    it('keeps decorator registration and parameter conflicts visible', () => {
        const first = 'def first():\n    def inner():\n        return 1\n    return inner()\n';
        const second = 'def second():\n    @register\n    def inner(x):\n        return x\n    return inner(1)\n';
        const [local] = compare('py', first, first + second);
        assert.strictEqual(local.kind, 'added');
        assert.ok(local.reasons.includes('registered'));
        const base = 'function first() {\n    function inner() { return 1; }\n    return inner();\n}\n' +
            'function second(\n    inner: number,\n) {\n    return 3;\n}\n';
        const now = base.replace('    return 3;', '    function inner(x: number) { return x; }\n    return 3;');
        assert.notStrictEqual(compare('ts', base, now)[0].verdict, 'ready');
    });

    it('fix #753: a distinct owner does not prove a new local has no conflicting uses', () => {
        const base = 'function first() {\n    function inner() { return 1; }\n    return inner();\n}\n';
        for (const statement of ['const inner = 1;', 'let inner: number;', 'var inner = 0;',
            'class inner {}', 'const in\\u006eer = 1;', 'return in\\u006eer();', 'return inner("bad");']) {
            const text = base + 'function second() {\n    ' + statement +
                '\n    function inner(x: number) { return x; }\n    return 3;\n}\n';
            const row = compare('ts', base, text).find(item => item.kind === 'added' && item.reasons.includes('local-name-reused'));
            assert.strictEqual(row?.verdict, 'review', statement);
            assert.strictEqual(row.reviewGuide.reason, 'local-name-reused');
        }
    });

    it('does not claim distinct owners across duplicate, conditional or global bindings', () => {
        const sibling = 'def first():\n    def inner():\n        return 1\n    return inner()\n';
        for (const other of [
            'def first():\n    def inner(x):\n        return x\n',
            'def second():\n    if True:\n        def inner(x):\n            return x\n',
            'def second():\n    global inner\n    def inner(x):\n        return x\n',
        ]) {
            const [row] = compare('py', sibling, sibling + other);
            assert.strictEqual(row.kind, 'modified');
            assert.notStrictEqual(row.verdict, 'ready');
        }
    });
});
