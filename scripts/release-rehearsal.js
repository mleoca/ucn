#!/usr/bin/env node
'use strict';

// Whether the release gate already passed on the commit being published.
//
//   node scripts/release-rehearsal.js   (in the Publish workflow's test job)
//
// The Eval workflow's release job runs `npm run trust:gate`, the board the
// Publish workflow enforces. When that job passed on the exact commit the
// tag names, running the board again proves nothing new, so the publish job
// skips it. The answer is `reuse=true` only for a completed run of
// .github/workflows/eval.yml on this commit whose release job, in its latest
// attempt, concluded `success`; where several runs hold a release job, the
// newest decides. Every other case, a failed lookup included, is
// `reuse=false`: the publish job then runs the gate itself. The script always
// exits 0, so it can only ever add a gate run, never remove one by failing.

const fs = require('fs');
const { execFileSync } = require('child_process');

const EVAL_WORKFLOW = '.github/workflows/eval.yml';
const RELEASE_JOB = 'Eval (release)';

/**
 * The decision, from the runs of the Eval workflow on a commit.
 * @param {string} sha - the commit being published
 * @param {Array<{id:number, path:string, head_sha:string, status:string, created_at:string,
 *   run_attempt:number, jobs:Array<{name:string, status:string, conclusion:string|null}>}>} runs
 * @returns {{reuse:boolean, reason:string, runId:number|null}}
 */
function rehearsalDecision(sha, runs) {
    const no = reason => ({ reuse: false, reason, runId: null });
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) return no('the commit is not a full hash');
    if (!Array.isArray(runs)) return no('the runs of this commit were not read');
    const judged = [];
    for (const run of runs) {
        if (!run || run.head_sha !== sha || run.path !== EVAL_WORKFLOW) continue;
        if (run.status !== 'completed' || !Array.isArray(run.jobs)) continue;
        const releaseJobs = run.jobs.filter(job => job && job.name === RELEASE_JOB);
        // One job of that name per attempt: more than one is not a run this
        // rule knows how to read.
        if (releaseJobs.length !== 1 || releaseJobs[0].status !== 'completed') continue;
        judged.push({ run, job: releaseJobs[0] });
    }
    if (judged.length === 0) return no('no completed release dry run of this commit');
    judged.sort((a, b) => String(b.run.created_at).localeCompare(String(a.run.created_at)) ||
        (b.run.run_attempt || 0) - (a.run.run_attempt || 0) || b.run.id - a.run.id);
    const { run, job } = judged[0];
    if (job.conclusion !== 'success') {
        return { reuse: false, reason: `the newest release dry run of this commit concluded ${job.conclusion}`, runId: run.id };
    }
    return { reuse: true, reason: 'the release dry run passed on this commit', runId: run.id };
}

async function getJson(url, token) {
    const response = await globalThis.fetch(url, {
        headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${token}`,
            'x-github-api-version': '2022-11-28',
            'user-agent': 'release-rehearsal',
        },
        signal: globalThis.AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(`${response.status} from ${new URL(url).pathname}`);
    return response.json();
}

/** The Eval runs of a commit, each with the jobs of its latest attempt. */
async function readRuns(repository, sha, token, api = 'https://api.github.com') {
    const base = `${api}/repos/${repository}/actions`;
    const listed = await getJson(`${base}/workflows/eval.yml/runs?head_sha=${sha}&per_page=100`, token);
    const runs = [];
    for (const run of listed.workflow_runs || []) {
        const jobs = await getJson(`${base}/runs/${run.id}/jobs?filter=latest&per_page=100`, token);
        runs.push({ ...run, jobs: jobs.jobs || [] });
    }
    return runs;
}

/** The commit this job checked out: what it tests is what it answers for. */
function checkedOutCommit() {
    try {
        return execFileSync('git', ['rev-parse', 'HEAD^{commit}'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
        return null;
    }
}

async function main() {
    const repository = process.env.GITHUB_REPOSITORY;
    const sha = checkedOutCommit() || process.env.GITHUB_SHA;
    const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    let decision;
    try {
        if (!repository || !sha || !token) throw new Error('the repository, the commit or a token is missing');
        decision = rehearsalDecision(sha, await readRuns(repository, sha, token));
    } catch (error) {
        decision = { reuse: false, reason: `the lookup failed (${error.message})`, runId: null };
    }
    const server = process.env.GITHUB_SERVER_URL || 'https://github.com';
    const where = decision.runId && repository ? ` ${server}/${repository}/actions/runs/${decision.runId}` : '';
    const line = decision.reuse
        ? `Release gate: not repeated, ${decision.reason}:${where}`
        : `Release gate: runs in this job, ${decision.reason}${where ? `:${where}` : ''}`;
    console.log(line);
    if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `reuse=${decision.reuse}\nrun=${decision.runId ?? ''}\n`);
    }
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

if (require.main === module) {
    main().catch(error => {
        // Unreachable by design; still never a reason to skip the gate.
        console.log(`Release gate: runs in this job, the lookup failed (${error.message})`);
        if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'reuse=false\nrun=\n');
    });
}

module.exports = { rehearsalDecision, readRuns, EVAL_WORKFLOW, RELEASE_JOB };
