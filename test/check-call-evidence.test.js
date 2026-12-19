'use strict';

require('./helpers/fixture-git').useFixtureGit();
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { rm } = require('./helpers');
const { CASES } = require('../eval/check-matrix-cases');
const { materialize, answersFor, detailOf } = require('../eval/run-check-matrix');

// Keep the entire added expression identical to a compiler-accepted edit.
// Change a declaration in both revisions so the base still compiles, but
// the exact same edit now fails. The separate matrix twins vary the call.
describe('fix #672: a call chain requires the actual receiver and its complete contract', () => {
    const changes = [
        ['rs-builder-chain', ['pub fn require_git', 'pub unsafe fn require_git']],
        ['rs-self-tuple-constructor-chain', ['with(self, value: f64)', 'with(self, value: i32)']],
        ['go-function-typed-field', ['handler func(a int)', 'handler func(a bool)']],
        ['ts-function-typed-field', ['handler: (a: number) => number = (a) => a;', 'handler?: (a: number) => number;']],
        ['go-same-name-twice-in-a-chain', ['(b Box) With', '(b *Box) With']],
        ['ts-same-name-twice-in-a-chain', ['with(n: number)', 'private with(n: number)']],
        ['java-anonymous-interface', ['int area();', 'int area();\n    int perimeter();']],
        ['cs-delegate-construction', ['public delegate int Op(int a);', 'public delegate int Op(long a);']],
        ['go-conversion-to-named-type', ['(s byName) Len()', '(s *byName) Len()'], ['return len(s)', 'return len(*s)']],
        ['go-conversion-to-alias', ['type Label = string', 'type Label string'], ['return a + b', 'return Label(a + b)']],
        ['go-local-callee-of-method-result', ['out io.Writer', 'out io.Reader']],
    ];

    for (const [suffix, ...replacements] of changes) it(suffix, () => {
        const accepted = CASES.find(c => c.id === 'callshape-' + suffix);
        const file = Object.keys(accepted.after)[0];
        const revise = files => {
            let code = files[file];
            for (const [before, after] of replacements) {
                assert.ok(code.includes(before));
                code = code.replace(before, after);
            }
            return { ...files, [file]: code };
        };
        const testCase = { base: revise(accepted.base), after: revise(accepted.after) };
        const dir = materialize(testCase);
        try {
            const { worktree, staged } = answersFor(testCase, dir);
            assert.strictEqual(worktree.trust.status, 'REVIEW_REQUIRED');
            assert.strictEqual(worktree.trust.status, staged.trust.status);
            assert.match(detailOf(worktree), /outgoing-call-unverified/);
            assert.strictEqual(detailOf(worktree), detailOf(staged));
        } finally { rm(dir); }
    });
});
