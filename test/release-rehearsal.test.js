'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { rehearsalDecision, EVAL_WORKFLOW, RELEASE_JOB } = require('../scripts/release-rehearsal');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'release-rehearsal.js');
const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

const job = (name, conclusion, status = 'completed') => ({ name, status, conclusion });
const run = (overrides = {}) => ({
    id: 100,
    path: EVAL_WORKFLOW,
    head_sha: SHA,
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-01-02T10:00:00Z',
    run_attempt: 1,
    jobs: [job('plan', 'success'), job('Eval (matrices)', 'success'), job(RELEASE_JOB, 'success')],
    ...overrides,
});

describe('release dry-run reuse: the publish job skips the gate only for a commit that passed it', () => {
    it('reuses a completed release job that passed on the exact commit', () => {
        assert.deepStrictEqual(rehearsalDecision(SHA, [run()]),
            { reuse: true, reason: 'the release dry run passed on this commit', runId: 100 });
    });

    it('reads the release job, not the conclusion of the whole run', () => {
        // Another shard failed: the board the publish job enforces passed.
        const mixed = run({ conclusion: 'failure', jobs: [job('Eval (checks)', 'failure'), job(RELEASE_JOB, 'success')] });
        assert.strictEqual(rehearsalDecision(SHA, [mixed]).reuse, true);
        // The run is green because the release row never ran.
        const noRelease = run({ jobs: [job('plan', 'success'), job('Eval (checks)', 'success')] });
        assert.strictEqual(rehearsalDecision(SHA, [noRelease]).reuse, false);
    });

    it('runs the gate for another commit, another workflow file or an unfinished run', () => {
        for (const other of [
            run({ head_sha: OTHER }),
            run({ path: '.github/workflows/other.yml' }),
            run({ path: undefined }),
            run({ status: 'in_progress' }),
            run({ jobs: [job(RELEASE_JOB, null, 'in_progress')] }),
            run({ jobs: undefined }),
        ]) {
            const decision = rehearsalDecision(SHA, [other]);
            assert.strictEqual(decision.reuse, false);
            assert.strictEqual(decision.reason, 'no completed release dry run of this commit');
        }
    });

    it('runs the gate for every conclusion of the release job but success', () => {
        for (const conclusion of ['failure', 'cancelled', 'skipped', 'timed_out', 'neutral', null]) {
            const decision = rehearsalDecision(SHA, [run({ jobs: [job(RELEASE_JOB, conclusion)] })]);
            assert.strictEqual(decision.reuse, false, String(conclusion));
            assert.strictEqual(decision.runId, 100);
        }
    });

    it('lets the newest release job of the commit decide', () => {
        const older = run({ id: 100, created_at: '2026-01-02T10:00:00Z' });
        const newerFailed = run({ id: 200, created_at: '2026-01-03T10:00:00Z', jobs: [job(RELEASE_JOB, 'failure')] });
        const failedThenPassed = [run({ id: 100, jobs: [job(RELEASE_JOB, 'failure')] }),
            run({ id: 200, created_at: '2026-01-03T10:00:00Z' })];
        assert.strictEqual(rehearsalDecision(SHA, [older, newerFailed]).reuse, false);
        assert.strictEqual(rehearsalDecision(SHA, [newerFailed, older]).reuse, false);
        assert.deepStrictEqual(rehearsalDecision(SHA, failedThenPassed),
            { reuse: true, reason: 'the release dry run passed on this commit', runId: 200 });
        // A newer run without a release job (the weekly schedule) decides nothing.
        const weekly = run({ id: 300, created_at: '2026-01-04T10:00:00Z', jobs: [job('Eval (checks)', 'failure')] });
        assert.strictEqual(rehearsalDecision(SHA, [older, weekly]).reuse, true);
    });

    it('never reuses on input it cannot read', () => {
        assert.strictEqual(rehearsalDecision(SHA, null).reuse, false);
        assert.strictEqual(rehearsalDecision(SHA, [null, 7, {}]).reuse, false);
        assert.strictEqual(rehearsalDecision('abc1234', [run({ head_sha: 'abc1234' })]).reuse, false);
        assert.strictEqual(rehearsalDecision(undefined, [run()]).reuse, false);
        assert.strictEqual(rehearsalDecision(SHA, [run({ jobs: [job(RELEASE_JOB, 'success'), job(RELEASE_JOB, 'success')] })]).reuse, false);
        assert.strictEqual(rehearsalDecision(SHA, [run({ jobs: [job('eval (release)', 'success')] })]).reuse, false);
    });

    it('answers reuse=false and exits 0 when the lookup cannot be made', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-rehearsal-'));
        try {
            const output = path.join(dir, 'output');
            const summary = path.join(dir, 'summary');
            const env = { PATH: process.env.PATH, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, GITHUB_SHA: SHA };
            // No repository and no token: nothing is asked of any server.
            const result = spawnSync(process.execPath, [SCRIPT], { cwd: dir, env, encoding: 'utf8' });
            assert.strictEqual(result.status, 0, result.stderr);
            assert.match(result.stdout, /^Release gate: runs in this job, the lookup failed/);
            assert.strictEqual(fs.readFileSync(output, 'utf8'), 'reuse=false\nrun=\n');
            assert.match(fs.readFileSync(summary, 'utf8'), /^Release gate: runs in this job/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
