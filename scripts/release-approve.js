#!/usr/bin/env node
'use strict';

// This is the only external write in local release preparation. Run it
// explicitly after verifying the commit and pushing the release branch.
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { LOCAL_CONTEXT, releaseVersion, verifyBoards } = require('./release-rehearsal');

const ROOT = path.join(__dirname, '..');

function command(program, args) {
    return execFileSync(program, args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function approve({ root = ROOT, run = command, read = require('./release-local').readApproval } = {}) {
    const { sha, version, digest } = read(root);
    if (!/^[a-f0-9]{40}$/.test(sha) || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid local receipt.');
    releaseVersion(root, 'v' + version);
    const git = (...args) => run('git', args);
    if (git('rev-parse', '--verify', 'refs/tags/v' + version + '^{commit}') !== sha) {
        throw new Error('The local version tag must identify the verified commit.');
    }
    const remote = git('remote', 'get-url', 'origin');
    const repo = remote.match(/^(?:git@github\.com:|https:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1];
    if (!repo) throw new Error('Expected a GitHub origin.');
    const api = (...args) => run('gh', ['api', '--hostname', 'github.com', ...args]);
    const id = api('user', '--jq', '.id');
    if (!/^[1-9]\d*$/.test(id) || id !== api('repos/' + repo, '--jq', '.owner.id')) {
        throw new Error('Local approval requires the repository owner. Use manual Eval for other accounts.');
    }
    if (api('repos/' + repo + '/commits/' + sha, '--jq', '.sha') !== sha) {
        throw new Error('Push the verified branch before requesting approval.');
    }
    // Surface pending or red weekly results while the tag is still local.
    const defaultBranch = api('repos/' + repo, '--jq', '.default_branch');
    const { manual } = await verifyBoards({ repository: repo, sha, version, defaultBranch },
        route => JSON.parse(api(route)));
    if (manual) return 'Already approved by Eval ' + manual.id + '. No status posted.';
    const latest = read(root);
    if (latest.sha !== sha || latest.version !== version || latest.digest !== digest) {
        throw new Error('Local validation changed while checking the release.');
    }
    const description = 'Verified v' + version + ' sha256=' + digest;
    const posted = api('--method', 'POST', 'repos/' + repo + '/statuses/' + sha,
        '-f', 'state=success', '-f', 'context=' + LOCAL_CONTEXT, '-f', 'description=' + description, '--jq', '.creator.id');
    if (posted !== id) throw new Error('Could not confirm the approval author.');
    return 'Approved ' + repo + '@' + sha + '. ' + description;
}

async function main() {
    if (process.argv.length !== 2) throw new Error('release:approve takes no arguments.');
    console.log(await approve());
}

if (require.main === module) main().catch(error => {
    console.error('Approval failed. ' + error.message);
    process.exitCode = 1;
});

module.exports = { approve };
