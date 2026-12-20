'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { tmp, rm } = require('./helpers');
const { evaluationMatrix } = require('../eval/run-ci-plan');
const { approve } = require('../scripts/release-approve');
const { verifyRelease, releaseVersion, LOCAL_CONTEXT, FULL_TITLE, EVAL_WORKFLOW } = require('../scripts/release-rehearsal');

const ROOT = path.join(__dirname, '..');
const version = require('../package.json').version;
const sha = 'a'.repeat(40), other = 'b'.repeat(40), digest = '3'.repeat(64);
const identity = { repository: 'acme/ucn', ownerId: '44', defaultBranch: 'main', sha, version };
const valid = {
    context: LOCAL_CONTEXT, state: 'success', creator: { id: 44, type: 'User' },
    description: 'Verified v' + version + ' sha256=' + digest,
};

function run(number, mode, overrides = {}) {
    return {
        id: 100 + number, run_number: number, status: 'completed', conclusion: 'success',
        path: EVAL_WORKFLOW, head_branch: 'main', head_sha: mode === 'weekly' ? other : sha,
        event: mode === 'weekly' ? 'schedule' : 'workflow_dispatch', display_title: 'Eval (' + mode + ')',
        created_at: '2026-03-0' + number + 'T09:00:00Z', updated_at: '2026-03-0' + number + 'T11:00:00Z',
        ...overrides,
    };
}
const weekly = run(2, 'weekly');
const red = run(2, 'weekly', { conclusion: 'failure' });
const manual = run(3, 'release');
const full = run(4, 'full');
function jobsFor(record) {
    return evaluationMatrix(record.event, record.display_title === FULL_TITLE).include.map(row => ({
        name: 'Eval (' + row.id + ')', status: 'completed', conclusion: 'success',
    }));
}

// Match the GitHub REST response envelopes, including separate queries
// for the scheduled board and a dispatch on the exact candidate commit.
function verify({ schedule = weekly, dispatch, recovery, statuses = [valid], jobRows = jobsFor,
    info = identity, intercept = () => undefined } = {}) {
    const runs = entries => ({ total_count: entries.length, workflow_runs: entries });
    return verifyRelease(info, async route => {
        const response = intercept(route);
        if (response !== undefined) return response;
        assert.ok(route.startsWith('/repos/acme/ucn/'));
        if (route.endsWith('/workflows/eval.yml/runs?event=schedule&per_page=1')) return runs(schedule ? [schedule] : []);
        if (route.endsWith('/workflows/eval.yml/runs?event=workflow_dispatch&head_sha=' + sha + '&per_page=100')) {
            return runs(dispatch ? [dispatch].flat() : []);
        }
        if (route.endsWith('/workflows/eval.yml/runs?event=workflow_dispatch&branch=main&per_page=100')) {
            return runs(recovery ? [recovery] : []);
        }
        if (route.endsWith('/commits/' + sha + '/statuses?per_page=100')) return statuses;
        const id = route.match(/\/actions\/runs\/(\d+)\/jobs\?filter=latest&per_page=100$/)?.[1];
        const record = [schedule, dispatch, recovery].flat().find(x => x && String(x.id) === id);
        assert.ok(record, route);
        const jobs = jobRows(record);
        return { total_count: jobs.length, jobs };
    });
}

describe('fix #1042: authorization of the exact release commit', () => {
    it('requires an owner status, exact version and receipt digest, with the newest matching context decisive', async () => {
        assert.match(await verify({ statuses: [{ context: 'other' }, valid] }), new RegExp(digest));
        for (const patch of [
            { creator: { id: 45, type: 'User' } }, { creator: { id: 44, type: 'Bot' } },
            { creator: undefined }, { description: 'ok' }, { description: valid.description + '0' },
            { description: valid.description.replace('Verified v', 'Verified v1') },
            { state: 'pending' }, { state: 'failure', context: LOCAL_CONTEXT.toUpperCase() },
        ]) await assert.rejects(verify({ statuses: [{ ...valid, ...patch }, valid] }), /No owner approval/);
        await assert.rejects(verify({ statuses: [] }), /No owner approval/);
        await assert.rejects(verify({ info: { ...identity, ownerId: undefined } }), /No owner approval/);
    });

    it('accepts a passing full or release-only GitHub rehearsal and never hides a failed one', async () => {
        for (const dispatch of [manual, full]) assert.match(await verify({ dispatch, statuses: [] }), /Manual Eval/);
        for (const patch of [
            { conclusion: 'failure' }, { conclusion: 'cancelled' }, { status: 'in_progress' }, { head_sha: other },
            { path: '.github/workflows/other.yml' }, { event: 'pull_request' }, { id: null },
        ]) await assert.rejects(verify({ dispatch: { ...manual, ...patch } }));
        for (const record of [weekly, manual, full]) {
            for (const replace of [jobs => jobs.slice(1), jobs => [...jobs, jobs[0]],
                jobs => [{ ...jobs[0], conclusion: 'skipped' }, ...jobs.slice(1)],
                jobs => [{ ...jobs[0], status: 'in_progress' }, ...jobs.slice(1)]]) {
                await assert.rejects(verify({
                    dispatch: record === weekly ? undefined : record,
                    jobRows: r => r === record ? replace(jobsFor(r)) : jobsFor(r),
                }), /required passing jobs/);
            }
        }
    });

    it('only a newer full run can clear a failed weekly evaluation', async () => {
        for (const schedule of [red, null, { ...red, conclusion: 'cancelled' }]) {
            await assert.rejects(verify({ schedule }), /full=true/);
            await assert.rejects(verify({ schedule, dispatch: manual }), /full=true/);
            assert.match(await verify({ schedule, dispatch: full, statuses: [] }), /Manual Eval/);
            assert.match(await verify({ schedule, recovery: { ...full, head_sha: other } }), /Owner approval/);
        }
        for (const recovery of [run(1, 'full'), { ...full, head_branch: 'elsewhere' }, manual,
            { ...full, conclusion: 'failure' }, { ...full, created_at: red.created_at }]) {
            await assert.rejects(verify({ schedule: red, recovery }));
        }
        await assert.rejects(verify({ schedule: { ...weekly, status: 'queued' } }), /Wait/);
        await assert.rejects(verify({ schedule: red, recovery: full, statuses: [] }), /No owner approval/);
        const attempts = [run(5, 'release'), { ...full, head_branch: 'release-next' }];
        assert.match(await verify({ schedule: red, dispatch: attempts }), /Manual Eval 105 .*Full board 104/);
        await assert.rejects(verify({ schedule: red, dispatch: attempts,
            recovery: run(6, 'full', { conclusion: 'failure', head_sha: other }) }), /must finish/);
    });

    it('stops on missing or incomplete API data, regardless of earlier successes', async () => {
        for (const response of [{}, { total_count: 1, workflow_runs: [] }, null]) {
            await assert.rejects(verify({ intercept: () => response }));
        }
        for (const step of ['schedule', 'head_sha', 'statuses', 'jobs']) {
            await assert.rejects(verify({ intercept(route) {
                if (route.includes(step)) throw new Error('offline');
            } }), /offline/);
        }
        await assert.rejects(verify({ intercept: r => r.includes('/jobs?') ?
            { total_count: 101, jobs: jobsFor(weekly) } : undefined }), /required passing jobs/);
        await assert.rejects(verify({ info: { ...identity, sha: 'abc' } }), /identity/);
        const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts/release-rehearsal.js')],
            { env: { PATH: process.env.PATH }, encoding: 'utf8' });
        assert.strictEqual(result.status, 1);
        assert.match(result.stderr, /Publication blocked/);
    });

    it('rejects tag, lock, plugin or registry version drift before publishing', () => {
        assert.strictEqual(releaseVersion(ROOT, 'v' + version), version);
        assert.throws(() => releaseVersion(ROOT, 'v0.0.0-other'), /must agree/);
        const files = ['package.json', 'package-lock.json', 'server.json', 'plugins/ucn/.mcp.json',
            'plugins/ucn/.claude-plugin/plugin.json', 'plugins/ucn/.codex-plugin/plugin.json'];
        const tree = Object.fromEntries(files.map(file => [file, fs.readFileSync(path.join(ROOT, file), 'utf8')]));
        for (const file of files) {
            const dir = tmp({ ...tree, [file]: tree[file].replaceAll(version, '0.0.0-other') });
            try { assert.throws(() => releaseVersion(dir, 'v' + version), /must agree/); } finally { rm(dir); }
        }
    });
});

describe('fix #1042: explicit local release approval', () => {
    function fixture({ owner = '44', tag = sha, remote = 'git@github.com:acme/ucn.git', commit = sha, read,
        schedule = weekly, dispatch } = {}) {
        const writes = [];
        const send = () => approve({
            read: read || (() => ({ sha, version, digest })),
            run(program, args) {
                if (program === 'git') return args[0] === 'remote' ? remote : tag;
                assert.deepStrictEqual([program, ...args.slice(0, 3)], ['gh', 'api', '--hostname', 'github.com']);
                if (args.includes('POST')) { writes.push(args); return owner; }
                if (args.includes('user')) return '44';
                if (args.includes('repos/acme/ucn')) return args.includes('.default_branch') ? 'main' : owner;
                if (args.includes('repos/acme/ucn/commits/' + sha)) return commit;
                const route = args[3];
                if (route.includes('/actions/workflows/eval.yml/runs?')) {
                    const records = (route.includes('event=schedule') ? [schedule] : [dispatch]).filter(Boolean);
                    return JSON.stringify({ total_count: records.length, workflow_runs: records });
                }
                if (route.includes('/actions/runs/')) {
                    const jobs = jobsFor(route.includes('/' + schedule.id + '/') ? schedule : dispatch);
                    return JSON.stringify({ total_count: jobs.length, jobs });
                }
                throw Error('Unexpected request');
            },
        });
        return { writes, send };
    }
    it('posts only the status, version and digest for the verified GitHub commit', async () => {
        const { send, writes } = fixture();
        assert.match(await send(), /Approved/);
        assert.deepStrictEqual(writes, [['api', '--hostname', 'github.com', '--method', 'POST',
            'repos/acme/ucn/statuses/' + sha, '-f', 'state=success', '-f', 'context=' + LOCAL_CONTEXT,
            '-f', 'description=' + valid.description, '--jq', '.creator.id']]);
    });
    it('checks board health before the tag push and avoids redundant approvals', async () => {
        const blocked = fixture({ schedule: red });
        await assert.rejects(blocked.send(), /full=true/);
        assert.deepStrictEqual(blocked.writes, []);
        const covered = fixture({ schedule: red, dispatch: full });
        assert.match(await covered.send(), /Already approved/);
        assert.deepStrictEqual(covered.writes, []);
    });
    it('never posts on a receipt, tag, origin, account or commit mismatch', async () => {
        let reads = 0;
        for (const input of [{ owner: '43' }, { tag: other }, { commit: other }, { remote: 'git@example.org:acme/ucn.git' },
            { read: () => { throw Error('stale'); } }, { read: () => ({ sha, version, digest: 'short' }) },
            { read: () => ({ sha, version, digest: reads++ ? 'f'.repeat(64) : digest }) }]) {
            const { send, writes } = fixture(input);
            await assert.rejects(send);
            assert.deepStrictEqual(writes, []);
        }
    });
});
