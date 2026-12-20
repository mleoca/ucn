#!/usr/bin/env node
'use strict';

// Publish has read-only access to the evidence. Only a separate, explicit
// maintainer command can post a local approval. A failed lookup stops Publish.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { evaluationMatrix } = require('../eval/run-ci-plan');

const ROOT = path.join(__dirname, '..');
const EVAL_WORKFLOW = '.github/workflows/eval.yml';
const LOCAL_CONTEXT = 'ucn/release-local/v1';
const FULL_TITLE = 'Eval (full)';
const SHA = /^[a-f0-9]{40}$/;

function releaseVersion(root, tag) {
    const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    const { name, version } = read('package.json');
    const lock = read('package-lock.json');
    const server = read('server.json');
    const manifests = ['claude', 'codex'].map(host => read('plugins/ucn/.' + host + '-plugin/plugin.json'));
    const args = read('plugins/ucn/.mcp.json').mcpServers.ucn.args;
    if (!version || tag !== 'v' + version || lock.version !== version || lock.packages[''].version !== version ||
        server.version !== version || !server.packages.length || server.packages.some(p => p.version !== version) ||
        manifests.some(p => p.version !== version) || !args.includes(name + '@' + version)) {
        throw new Error('Tag, package, lockfile, server and plugins must agree. Prepare the version before verification.');
    }
    return version;
}

function localApproval(statuses, ownerId, version) {
    // The statuses API returns newest first. Never search past a revocation
    // or an untrusted replacement of the same (case-insensitive) context.
    const latest = statuses.find(s => s.context?.toLowerCase() === LOCAL_CONTEXT);
    const prefix = 'Verified v' + version + ' sha256=';
    if (!latest || latest.state !== 'success' || !/^[1-9]\d*$/.test(ownerId) ||
        String(latest.creator?.id) !== ownerId || latest.creator?.type !== 'User' ||
        !latest.description?.startsWith(prefix) ||
        !/^[a-f0-9]{64}$/.test(latest.description.slice(prefix.length))) {
        throw new Error('No owner approval for this commit. Run release:verify and release:approve, or dispatch Eval on this commit.');
    }
    return latest.description;
}

async function getJson(url, token) {
    const response = await globalThis.fetch(url, {
        headers: {
            accept: 'application/vnd.github+json',
            authorization: 'Bearer ' + token,
            'user-agent': 'release-rehearsal',
        },
        redirect: 'error',
        signal: globalThis.AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(response.status + ' from ' + new URL(url).pathname);
    return response.json();
}

// Scope every lookup to the repository being published. The manual fallback
// must cover the whole planned job set in the latest attempt, including all
// language shards for a full recovery. Skipped jobs cannot prove coverage.
async function verifyBoards({ repository, sha, version, defaultBranch }, get) {
    if (!SHA.test(sha) || !/^[-.\w]+\/[-.\w]+$/.test(repository) || !version || !defaultBranch) {
        throw new Error('Missing or invalid release identity.');
    }
    const root = '/repos/' + repository;
    const workflow = root + '/actions/workflows/eval.yml/runs?';
    async function runs(event, query) {
        const data = await get(workflow + 'event=' + event + '&' + query);
        if (!Array.isArray(data?.workflow_runs) || !Number.isSafeInteger(data.total_count) ||
            data.total_count < data.workflow_runs.length || (data.total_count && !data.workflow_runs.length)) {
            throw new Error('Incomplete Eval history.');
        }
        for (const run of data.workflow_runs) {
            if (run.path !== EVAL_WORKFLOW || run.event !== event || !SHA.test(run.head_sha) ||
                !Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.run_number)) {
                throw new Error('Unexpected Eval run identity.');
            }
        }
        return data.workflow_runs;
    }
    async function passed(run, full) {
        if (run.status !== 'completed' || run.conclusion !== 'success') {
            throw new Error('Eval run ' + run.id + ' must finish successfully before publication.');
        }
        const data = await get(root + '/actions/runs/' + run.id + '/jobs?filter=latest&per_page=100');
        const expected = evaluationMatrix('workflow_dispatch', full).include.map(row => 'Eval (' + row.id + ')');
        if (!Array.isArray(data.jobs) || data.total_count !== data.jobs.length || !expected.every(name => {
            const matches = data.jobs.filter(job => job.name === name);
            return matches.length === 1 && matches[0].status === 'completed' && matches[0].conclusion === 'success';
        })) throw new Error('Eval run ' + run.id + ' lacks required passing jobs.');
    }

    const [weekly] = await runs('schedule', 'per_page=1');
    const attempts = await runs('workflow_dispatch', 'head_sha=' + sha + '&per_page=100');
    if (attempts.some(run => run.head_sha !== sha)) throw new Error('Eval commit mismatch.');
    const [manual] = attempts;
    if (manual) {
        await passed(manual, manual.display_title === FULL_TITLE);
    }
    let board = weekly;
    if (weekly && weekly.status !== 'completed') throw new Error('Wait for the weekly Eval to finish.');
    if (weekly?.conclusion === 'success') {
        await passed(weekly, true);
    } else {
        // A release-only rehearsal cannot clear a failed weekly board.
        const newerFull = run => run?.display_title === FULL_TITLE && (!weekly ||
            (run.run_number > weekly.run_number && Date.parse(run.created_at) > Date.parse(weekly.updated_at)));
        // A later release-only rehearsal of the same commit must not hide
        // an earlier full recovery on its release branch.
        const history = await runs('workflow_dispatch', 'branch=' + encodeURIComponent(defaultBranch) + '&per_page=100');
        board = [...attempts, ...history.filter(run => run.head_branch === defaultBranch)]
            .filter(newerFull).sort((a, b) => b.run_number - a.run_number)[0];
        if (!board) throw new Error('Weekly Eval missing or unsuccessful. Run Eval with full=true on the default branch or this commit.');
        if (board.id !== manual?.id) await passed(board, true);
    }
    return { manual, board };
}

async function verifyRelease(identity, get) {
    const { repository, sha, version, ownerId } = identity;
    const { manual, board } = await verifyBoards(identity, get);
    if (manual) return 'Manual Eval ' + manual.id + ' passed for ' + sha + '. Full board ' + board.id + '.';
    const statuses = await get('/repos/' + repository + '/commits/' + sha + '/statuses?per_page=100');
    const evidence = localApproval(statuses, ownerId, version);
    return 'Owner approval for ' + sha + '. ' + evidence + '. Full board ' + board.id + '.';
}

async function main() {
    const env = process.env;
    if (!env.GH_TOKEN || env.GITHUB_REF_TYPE !== 'tag' || !SHA.test(env.GITHUB_SHA)) {
        throw new Error('Publish requires a tag and read access to GitHub Actions and commit statuses.');
    }
    const rev = ref => execFileSync('git', ['rev-parse', '--verify', ref + '^{commit}'],
        { cwd: ROOT, encoding: 'utf8' }).trim();
    const sha = rev('HEAD');
    if (rev(env.GITHUB_SHA) !== sha) throw new Error('Checked-out commit differs from the tag event.');
    const version = releaseVersion(ROOT, env.GITHUB_REF_NAME);
    const message = await verifyRelease({
        repository: env.GITHUB_REPOSITORY, sha, version,
        ownerId: env.RELEASE_OWNER_ID, defaultBranch: env.RELEASE_DEFAULT_BRANCH,
    }, route => getJson((env.GITHUB_API_URL || 'https://api.github.com') + route, env.GH_TOKEN));
    console.log(message);
    if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, message + '\n');
}

if (require.main === module) main().catch(error => {
    console.error('Publication blocked. ' + error.message);
    process.exitCode = 1;
});

module.exports = { verifyRelease, verifyBoards, releaseVersion, localApproval, EVAL_WORKFLOW, LOCAL_CONTEXT, FULL_TITLE };
