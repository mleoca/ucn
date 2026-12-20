'use strict';

const fs = require('fs');
const { REPOS, RELEASE_REPO_NAMES } = require('./lib/repos');

// Separate runners keep compiler servers away from timing measurements.
// Language groups balance the pinned board while keeping every repository
// assigned automatically when the manifest grows.
const ORACLE_GROUPS = {
    'c-family': ['c', 'cpp'],
    rust: ['rust'],
    java: ['java'],
    mixed: ['javascript', 'typescript', 'python', 'go', 'csharp'],
};

function evaluationMatrix(event, full, repos = REPOS) {
    if (!['schedule', 'workflow_dispatch'].includes(event)) throw new Error(`Unsupported evaluation event: ${event}`);
    if (typeof full !== 'boolean') throw new Error('full must be a boolean');
    // The default dispatch is the exact publish rehearsal. Its trust gate
    // already runs the matrices, outcome and the other release checks.
    if (event === 'workflow_dispatch' && !full) {
        return { include: [{ id: 'release', kind: 'release', repos: '' }] };
    }

    // Weekly and full manual runs share the same board. Keep the release
    // subset inside each oracle shard so it gets the publish thresholds
    // without a second run or another round of toolchain installation.
    const include = [
        { id: 'checks', kind: 'checks', repos: '' },
        { id: 'matrices', kind: 'matrices', repos: '' },
    ];
    const groups = new Map(Object.keys(ORACLE_GROUPS).map(group => [group, []]));
    const names = new Set();
    for (const repo of repos) {
        if (typeof repo.name !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(repo.name) || names.has(repo.name)) {
            throw new Error(`Invalid or duplicate evaluation repository: ${repo.name}`);
        }
        names.add(repo.name);
        const group = Object.keys(ORACLE_GROUPS).find(key => ORACLE_GROUPS[key].includes(repo.language));
        if (!group) throw new Error(`No oracle group for ${repo.name}: ${repo.language}`);
        groups.get(group).push(repo.name);
    }
    if (names.size === 0) throw new Error('The oracle board is empty');
    const release = new Set(RELEASE_REPO_NAMES);
    for (const [group, members] of groups) {
        if (!members.length) continue;
        include.push({
            id: `oracle-${group}`, kind: 'oracle', repos: members.join(','),
            releaseRepos: members.filter(name => release.has(name)).join(','),
            otherRepos: members.filter(name => !release.has(name)).join(','),
        });
    }
    return { include };
}

if (require.main === module) {
    const full = process.env.UCN_EVAL_FULL || 'false';
    if (!['true', 'false'].includes(full)) throw new Error('UCN_EVAL_FULL must be true or false');
    const matrix = evaluationMatrix(process.env.GITHUB_EVENT_NAME, full === 'true');
    const json = JSON.stringify(matrix);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${json}\n`);
    else process.stdout.write(`${json}\n`);
}

module.exports = { evaluationMatrix };
