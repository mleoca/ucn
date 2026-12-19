'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { rm } = require('../helpers');
const { CASES } = require('../../eval/check-matrix-cases');
const PARTS = ['part-1.js', 'part-2.js', 'part-3.js', 'part-4.js'];

function registerCases(cases) {
    require('../helpers/fixture-git').useFixtureGit();
    // eval/check-matrix-cases.js: `expect` is what the language's own
    // toolchain says about the change (judged by eval/run-check-matrix.js,
    // not here); `answer` and `detail` are the check's. Each change is
    // asked twice: against the worktree, and staged, from a snapshot
    // exported from the git index.
    const { materialize, answersFor, answerOf, detailOf } = require('../../eval/run-check-matrix');
    for (const testCase of cases) {
        it(`${testCase.id}: ${testCase.answer}`, () => {
            const dir = materialize(testCase);
            try {
                const { worktree, staged } = answersFor(testCase, dir);
                const guides = result => (result.changed || []).filter(it => it.verdict === 'review').map(it => it.reviewGuide);
                assert.deepStrictEqual(guides(worktree), guides(staged), 'same review evidence in both Git views');
                for (const guide of guides(worktree)) {
                    assert.ok(guide?.file && !path.isAbsolute(guide.file) && Number.isInteger(guide.line) && guide.line > 0);
                    for (const key of ['reason', 'missingEvidence', 'effect', 'nextStep']) assert.ok(guide[key]?.trim(), key);
                }
                assert.deepStrictEqual([answerOf(worktree), detailOf(worktree)], [testCase.answer, testCase.detail]);
                assert.deepStrictEqual([answerOf(staged), detailOf(staged)], [testCase.answer, testCase.detail],
                    'the staged tree answers as the worktree does');
            } finally { rm(dir); }
        });
    }
}

// Split the serial Git work between existing Node test workers. Contiguous
// ranges preserve case order and put each new case in exactly one part.
function casesForPart(filename) {
    const index = PARTS.indexOf(path.basename(filename));
    assert.ok(index >= 0, 'unknown matrix part');
    // Part 1 also runs the change-kind suites. In two full runs those
    // cost about a quarter of a matrix shard (30–33s of 121–128s).
    // Give that worker three shares of cases and every other worker four.
    const shares = n => n === 0 ? 0 : 3 + 4 * (n - 1);
    const boundary = n => Math.floor(shares(n) * CASES.length / shares(PARTS.length));
    return CASES.slice(boundary(index), boundary(index + 1));
}

function registerPart(filename) {
    const first = path.basename(filename) === PARTS[0];
    // The top-level manifest counts this indirect suite once. Verify the
    // worker has actually loaded it, including on a standalone shard run.
    assert.strictEqual(Boolean(require.cache[require.resolve('../check-change-kinds.test')]), first,
        'only matrix part 1 must load check-change-kinds.test.js');
    if (first) require('./register-git');
    describe('check: one change each, and whether it breaks code the change did not touch', () => {
        registerCases(casesForPart(filename));
    });
}

module.exports = { registerCases, registerPart, PARTS, casesForPart };
