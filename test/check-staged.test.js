'use strict';

/**
 * `check --staged` and `impact --staged` describe the git index, not the
 * worktree (core/snapshot.js). The staged snapshot is the git index and
 * nothing else: source, ignore rules, `.ucn.json` and manifests come from
 * it. The live index answers only when the worktree provably holds the
 * same thing; otherwise the index is exported and indexed on its own.
 */

require('./helpers/cache-root');
require('./helpers/fixture-git').useFixtureGit();
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const { tmp, rm, idx } = require('./helpers');
const { execute } = require('../core/execute');
const { check } = require('../core/check');
const output = require('../core/output');
const {
    resolveTarget, worktreeMatchesIndex, isAnalysisMetadata, ANALYSIS_METADATA,
} = require('../core/snapshot');

function git(dir, ...args) {
    return execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', ...args],
        { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function repo(files) {
    const dir = fs.realpathSync(tmp(files));
    git(dir, 'init', '-q');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'base');
    return dir;
}

function write(dir, file, content) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
}

function staged(dir, params = {}) {
    const done = execute(idx(dir), 'check', { staged: true, ...params });
    assert.ok(done.ok, done.error);
    return done.result;
}

const verdicts = result => (result.changed || []).map(item =>
    `${item.name}:${item.kind}=${item.verdict}${item.reasons.length ? `(${item.reasons.join(',')})` : ''}`);

const LIB = 'def widened(a):\n    return a\n';
const USE = 'from lib import widened\n\n\ndef run():\n    return widened(1)\n';

describe('fix #590: a Git diff cannot silently drop a change', () => {
    it('reaches a breaking change beyond the old ten MiB limit', () => {
        const dir = repo({ 'a.txt': 'before\n', 'lib.py': LIB, 'use.py': USE });
        try {
            write(dir, 'a.txt', 'x'.repeat(11 * 1024 * 1024) + '\n');
            write(dir, 'lib.py', 'def widened(a, b):\n    return a\n');
            const answer = check(idx(dir), {});
            assert.strictEqual(answer.trust.status, 'BLOCKED');
            assert.strictEqual(answer.changed[0].mismatches[0].file, 'use.py');
        } finally { rm(dir); }
    });

    it('preserves non-ASCII paths and uses stable patch headers regardless of Git display settings', () => {
        const dir = repo({ '東京.py': LIB, 'use.py': USE.replace('lib', '東京') });
        try {
            for (const setting of ['diff.noprefix', 'diff.mnemonicPrefix', 'core.quotePath']) {
                git(dir, 'config', setting, 'true');
            }
            git(dir, 'config', 'color.ui', 'always');
            write(dir, '東京.py', 'def widened(a, b):\n    return a\n');
            git(dir, 'add', '東京.py');
            const index = idx(dir);
            for (const staged of [false, true]) {
                const answer = check(index, { staged });
                assert.strictEqual(answer.changed[0].file, '東京.py');
                assert.strictEqual(answer.trust.status, 'BLOCKED');
                const impact = execute(index, 'impact', { staged });
                assert.strictEqual(impact.result.functions[0].relativePath, '東京.py');
            }
        } finally { rm(dir); }
    });

    it('keeps hunk text resembling file headers inside its original file', () => {
        const { parseDiff } = require('../core/project');
        const patch = ['diff --git a/lib.js b/lib.js', '--- a/lib.js', '+++ b/lib.js',
            '@@ -1 +1 @@', '--- /dev/null', '+++ b/other.js', '@@ -9 +9 @@', '-old', '+new',
            'diff --git a/next.js b/next.js', '--- a/next.js', '+++ b/next.js', '@@ -5 +5 @@'].join('\n');
        assert.deepStrictEqual(parseDiff(patch, '/project').map(row => [row.relativePath, row.addedLines, row.isNew]),
            [['lib.js', [1, 9], undefined], ['next.js', [5], undefined]]);
    });

    it('rejects partial stdout from a failed diff or untracked listing on both commands', () => {
        const dir = repo({ 'lib.py': LIB, 'use.py': USE });
        try {
            // Isolate the simulated Git failure from the runner and the real index build.
            const script = `
                const cp = require('node:child_process');
                const run = cp.execFileSync;
                let operation;
                cp.execFileSync = function (file, args, ...rest) {
                    if (file === 'git' && operation && args[0] === operation) {
                        throw Object.assign(new Error('interrupted'), { stdout: 'partial', code: 'ENOBUFS' });
                    }
                    return run(file, args, ...rest);
                };
                const { execute } = require('./core/execute');
                const index = require('./test/helpers').idx(process.argv[1]);
                for (operation of ['diff', 'ls-files']) {
                    const result = execute(index, 'check', {}).result;
                    const impact = execute(index, 'impact', {});
                    console.log(JSON.stringify([result.ok, result.status, result.error, impact.ok, impact.error]));
                }`;
            const rows = execFileSync(process.execPath, ['-e', script, dir], { cwd: path.join(__dirname, '..'),
                encoding: 'utf8' }).trim().split('\n').map(line => JSON.parse(line));
            assert.strictEqual(rows.length, 2);
            for (const [ok, status, message, impactOk, error] of rows) {
                assert.deepStrictEqual([ok, status, impactOk], [false, 'diff-failed', false]);
                assert.match(message, /output exceeded/);
                assert.match(error, /output exceeded/);
            }
        } finally { rm(dir); }
    });
});

describe('fix #555: staged answers disclose only symlinks in the analyzed tree', () => {
    it('keeps the staged scope when the worktree has different links', () => {
        const dir = repo({ 'lib.py': LIB, 'use.py': USE });
        const external = tmp({ 'private.py': 'widened(42)\n' });
        try {
            write(dir, 'lib.py', 'def widened(a, b=1):\n    return a + b\n');
            fs.symlinkSync(external, path.join(dir, 'staged-link'), 'dir');
            git(dir, 'add', 'lib.py', 'staged-link');
            fs.unlinkSync(path.join(dir, 'staged-link'));
            fs.symlinkSync(external, path.join(dir, 'live-link'), 'dir');
            const index = idx(dir);
            for (const command of ['check', 'impact']) {
                for (const staged of [false, true]) {
                    const answer = execute(index, command, { staged });
                    assert.ok(answer.ok, answer.error);
                    assert.deepStrictEqual(answer.externalSymlinks,
                        { count: 1, sample: [staged ? 'staged-link' : 'live-link'] }, command);
                }
            }
        } finally { rm(dir); rm(external); }
    });
});

describe('fix #534: Git comparisons use revisions and source content', () => {
    it('rejects short and long options as base refs while accepting hyphenated branches', () => {
        const dir = repo({ 'lib.py': LIB, 'use.py': USE });
        try {
            git(dir, 'branch', 'review-base');
            write(dir, 'lib.py', 'def widened(a, b):\n    return a\n');
            const index = idx(dir);
            for (const base of ['-q', '--stat']) {
                for (const [command, params] of [['impact', { base }], ['check', { name: 'widened', base }]]) {
                    const done = execute(index, command, params);
                    assert.strictEqual(done.ok, false);
                    assert.match(done.error, /Invalid git ref format/);
                }
                const checked = execute(index, 'check', { base });
                assert.strictEqual(checked.result.status, 'diff-failed');
                assert.match(checked.result.error, /Invalid git ref format/);
            }
            const base = 'review-base';
            assert.strictEqual(execute(index, 'check', { base }).result.trust.status, 'BLOCKED');
            assert.strictEqual(execute(index, 'check', { name: 'widened', base }).result.mismatches, 1);
        } finally { rm(dir); }
    });

    for (const setting of ['diff.external', 'diff.fixture.textconv']) {
        it(`ignores ${setting} for both staged and worktree changes`, () => {
            const dir = repo({ 'lib.py': LIB, 'use.py': USE, '.gitattributes': '*.py diff=fixture\n' });
            try {
                const marker = path.join(dir, '.git', 'helper-ran');
                write(dir, '.git/helper.sh', 'echo called > .git/helper-ran\n');
                git(dir, 'config', setting, 'sh .git/helper.sh');
                write(dir, 'lib.py', 'def widened(a, b):\n    return a\n');
                git(dir, 'add', 'lib.py');
                const index = idx(dir);
                for (const staged of [false, true]) {
                    const checked = execute(index, 'check', { staged });
                    assert.strictEqual(checked.result.trust.status, 'BLOCKED');
                    const impact = execute(index, 'impact', { staged });
                    assert.deepStrictEqual(impact.result.functions.map(fn => fn.name), ['widened']);
                }
                assert.strictEqual(fs.existsSync(marker), false);
                git(dir, 'diff', 'HEAD'); // Control: plain Git does invoke the configured helper.
                assert.strictEqual(fs.existsSync(marker), true);
            } finally { rm(dir); }
        });
    }
});

describe('check --staged: the git index decides, the worktree does not', () => {
    it('a staged break with an unstaged repair is a break', () => {
        const dir = repo({ 'lib.py': LIB, 'use.py': USE });
        try {
            write(dir, 'lib.py', 'def widened(a, b):\n    return a\n');
            git(dir, 'add', 'lib.py');
            // The worktree is fine again. What will be committed is not.
            write(dir, 'lib.py', LIB);
            const result = staged(dir);
            assert.deepStrictEqual([result.trust.status, verdicts(result)],
                ['BLOCKED', ['widened:modified=blocked(signature-mismatch,header)']]);
            assert.deepStrictEqual(result.changed[0].mismatches.map(site => `${site.file}:${site.line}`), ['use.py:5']);
        } finally { rm(dir); }
    });

    it('a staged repair with an unstaged break is not a break', () => {
        const dir = repo({ 'lib.py': 'def widened(a, b):\n    return a\n', 'use.py': USE.replace('widened(1)', 'widened(1, 2)') });
        try {
            // Staged: one parameter, and the call site passes one.
            write(dir, 'lib.py', LIB);
            write(dir, 'use.py', USE);
            git(dir, 'add', '-A');
            // Unstaged: the call site breaks again.
            write(dir, 'use.py', USE.replace('widened(1)', 'widened(1, 2, 3)'));
            const result = staged(dir);
            assert.notStrictEqual(result.trust.status, 'BLOCKED');
            assert.strictEqual(result.trust.signatureMismatches, 0);
        } finally { rm(dir); }
    });

    it('reads the staged text of a changed declaration, not the worktree\'s', () => {
        const dir = repo({ 'lib.py': LIB, 'use.py': USE });
        try {
            // Staged: an inert edit. Unstaged: a new required parameter.
            write(dir, 'lib.py', 'def widened(a):\n    print("staged")\n    return a\n');
            git(dir, 'add', 'lib.py');
            write(dir, 'lib.py', 'def widened(a, b):\n    print("staged")\n    return a\n');
            assert.deepStrictEqual(verdicts(staged(dir)), ['widened:modified=ready']);
            // The worktree check sees the other change.
            const worktree = execute(idx(dir), 'check', {}).result;
            assert.strictEqual(worktree.trust.status, 'BLOCKED');
        } finally { rm(dir); }
    });

    it('configuration comes from the git index: a worktree-only .ucn.json is not applied', () => {
        const files = {
            'package.json': '{"name":"lib","main":"index.js"}',
            'index.js': 'function publicApi() { return 1; }\nfunction keep() { return 2; }\nmodule.exports = { publicApi, keep };\n',
        };
        for (const [label, hide] of [
            ['untracked', () => {}],
            ['ignored', dir => { fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '.ucn.json\n'); }],
        ]) {
            const dir = repo(files);
            try {
                write(dir, 'index.js', 'function keep() { return 2; }\nmodule.exports = { keep };\n');
                git(dir, 'add', 'index.js');
                // Staged: a library (no configuration says otherwise). The
                // worktree alone declares an application.
                hide(dir);
                write(dir, '.ucn.json', '{"kind":"application"}\n');
                assert.strictEqual(worktreeMatchesIndex(dir).same, false, label);
                const result = staged(dir);
                assert.deepStrictEqual(verdicts(result), ['publicApi:deleted=review(downstream-exposure)'], label);
                assert.ok((result.notes || []).some(note => /\.ucn\.json in the worktree is not in the git index/.test(note)), label);
                assert.match(output.formatCheck(result),
                    /^Note: the \.ucn\.json in the worktree is not in the git index: the staged check does not apply it$/m, label);
                // Once the configuration is staged too, it applies.
                git(dir, 'add', '-f', '.ucn.json');
                assert.deepStrictEqual(verdicts(staged(dir)), ['publicApi:deleted=ready'], label);
            } finally { rm(dir); }
        }
    });

    it('a file git ignores by a rule the engine does not read is not part of the staged tree', () => {
        const dir = repo({ 'lib.py': LIB, 'use.py': USE });
        try {
            write(dir, 'lib.py', 'def widened(a, b):\n    return a\n');
            write(dir, 'use.py', USE.replace('widened(1)', 'widened(1, 2)'));
            git(dir, 'add', '-A');
            // Ignored through the repository's own exclude file: git does
            // not list it as untracked, and the live index holds it.
            fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), 'local_only.py\n');
            write(dir, 'local_only.py', 'from lib import widened\n\nwidened(1)\n');
            const live = idx(dir);
            assert.ok([...live.files.keys()].some(file => file.endsWith('local_only.py')));
            assert.deepStrictEqual(worktreeMatchesIndex(dir, live),
                { same: false, why: 'local_only.py is indexed and not in the git index' });
            // Its stale call site is the worktree's business, not the commit's.
            const result = staged(dir);
            assert.strictEqual(result.trust.signatureMismatches, 0);
            assert.notStrictEqual(result.trust.status, 'BLOCKED');
        } finally { rm(dir); }
    });

    it('a tracked file that matches .gitignore is part of the staged analysis', () => {
        const dir = repo({ 'lib.py': LIB, 'keep.py': 'x = 1\n' });
        try {
            // Tracked on purpose, although a rule ignores it.
            write(dir, '.gitignore', 'generated/\n');
            write(dir, 'generated/use.py', USE);
            git(dir, 'add', '-f', '.gitignore', 'generated/use.py');
            git(dir, 'commit', '-q', '-m', 'tracked generated file');
            write(dir, 'lib.py', 'def widened(a, b):\n    return a\n');
            git(dir, 'add', 'lib.py');
            write(dir, 'scratch.py', 'y = 2\n'); // untracked: the snapshot is built
            const result = staged(dir);
            assert.strictEqual(result.trust.status, 'BLOCKED');
            assert.deepStrictEqual(result.changed[0].mismatches.map(site => site.file), ['generated/use.py']);
        } finally { rm(dir); }
    });

    it('on a clean, fully staged tree the snapshot and the live index answer byte for byte', () => {
        const dir = repo({ 'lib.py': LIB, 'use.py': USE, 'other.py': 'def spare():\n    return 0\n' });
        try {
            write(dir, 'lib.py', 'def widened(a, b=None):\n    return a\n');
            write(dir, 'other.py', 'def spare():\n    return 1\n\n\ndef fresh_name():\n    return 2\n');
            git(dir, 'add', '-A');
            assert.strictEqual(worktreeMatchesIndex(dir).same, true);
            const live = check(idx(dir), { staged: true });
            const exported = check(idx(dir), { staged: true, forceStagedSnapshot: true });
            assert.strictEqual(output.formatCheck(exported), output.formatCheck(live));
            assert.strictEqual(output.formatCheckJson(exported), output.formatCheckJson(live));
            assert.ok(live.changed.length >= 3);
        } finally { rm(dir); }
    });

    it('a snapshot that cannot be built is a check that did not pass, never one about the worktree', () => {
        const dir = fs.realpathSync(tmp({ 'lib.py': LIB }));
        try {
            const index = idx(dir);
            assert.throws(() => resolveTarget(index, { staged: true }),
                error => error.code === 'staged-snapshot-unavailable');
            // Through the command the missing repository is reported as such.
            const done = execute(index, 'check', { staged: true });
            assert.ok(done.ok);
            assert.strictEqual(done.result.ok, false);
        } finally { rm(dir); }
    });

    it('a project in a subdirectory of the repository is exported at its own root', () => {
        const dir = repo({
            'README.md': 'outer\n',
            'services/api/package.json': '{"name":"api"}',
            'services/api/lib.py': LIB,
            'services/api/use.py': USE,
            'services/other/lib.py': 'def widened(a, b, c):\n    return a\n',
        });
        try {
            const project = path.join(dir, 'services', 'api');
            write(dir, 'services/api/lib.py', 'def widened(a, b):\n    return a\n');
            git(dir, 'add', '-A');
            write(dir, 'services/api/lib.py', LIB); // unstaged repair
            const done = execute(idx(project), 'check', { staged: true });
            assert.ok(done.ok, done.error);
            assert.deepStrictEqual([done.result.trust.status, verdicts(done.result)],
                ['BLOCKED', ['widened:modified=blocked(signature-mismatch,header)']]);
            // Paths are the project's own, as in a worktree check.
            assert.deepStrictEqual(done.result.changed[0].mismatches.map(site => site.file), ['use.py']);
            assert.strictEqual(done.result.changed[0].file, 'lib.py');
        } finally { rm(dir); }
    });

    it('says plainly when the staged tree could not be read', () => {
        const text = output.formatCheck({
            base: 'HEAD', staged: true, ok: false, status: 'staged-snapshot-unavailable',
            error: 'the staged tree could not be exported and indexed (unmerged paths); nothing was checked',
        });
        assert.match(text, /CHECK DID NOT RUN \[staged-snapshot-unavailable\]/);
        assert.match(text, /This is not a pass, and says nothing about the worktree\./);
    });

    it('a path git was told to skip or to assume unchanged is still part of the staged tree', () => {
        // skip-worktree: the caller is staged and absent from disk.
        let dir = repo({ 'lib.py': LIB, 'use.py': USE });
        try {
            write(dir, 'lib.py', 'def widened(a, b):\n    return a\n');
            git(dir, 'add', 'lib.py');
            git(dir, 'update-index', '--skip-worktree', 'use.py');
            fs.unlinkSync(path.join(dir, 'use.py'));
            const live = idx(dir);
            assert.deepStrictEqual(worktreeMatchesIndex(dir, live),
                { same: false, why: 'use.py is marked assume-unchanged or skip-worktree: git does not compare it' });
            const result = staged(dir);
            assert.deepStrictEqual([result.trust.status, result.changed[0].mismatches.map(site => site.file)],
                ['BLOCKED', ['use.py']]);
        } finally { rm(dir); }
        // assume-unchanged: an unstaged repair git does not report.
        dir = repo({ 'lib.py': LIB, 'use.py': USE });
        try {
            write(dir, 'lib.py', 'def widened(a, b):\n    return a\n');
            git(dir, 'add', 'lib.py');
            git(dir, 'update-index', '--assume-unchanged', 'use.py');
            write(dir, 'use.py', USE.replace('widened(1)', 'widened(1, 2)'));
            assert.strictEqual(worktreeMatchesIndex(dir, idx(dir)).same, false);
            assert.strictEqual(staged(dir).trust.status, 'BLOCKED');
            // The worktree check says which files git will not report.
            const worktree = execute(idx(dir), 'check', {}).result;
            assert.ok((worktree.notes || []).some(note =>
                /1 tracked path\(s\) are marked assume-unchanged or skip-worktree \(use\.py\)/.test(note)));
        } finally { rm(dir); }
    });

    it('a checked-out submodule is exported at the commit the index names', () => {
        const sub = repo({ 'use.py': USE });
        const dir = repo({ 'lib.py': LIB });
        try {
            git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendor');
            git(dir, 'commit', '-q', '-m', 'submodule');
            // The submodule's worktree moves on; the index still names the
            // commit whose call site passes one argument.
            write(dir, 'vendor/use.py', USE.replace('widened(1)', 'widened(1, 2)'));
            write(dir, 'lib.py', 'def widened(a, b):\n    return a\n');
            git(dir, 'add', 'lib.py');
            const target = resolveTarget(idx(dir), { staged: true });
            try {
                assert.strictEqual(target.ephemeral, true);
                assert.strictEqual(fs.readFileSync(path.join(target.index.root, 'vendor', 'use.py'), 'utf8'), USE);
            } finally { target.dispose(); }
        } finally { rm(dir); rm(sub); }
    });

    it('a submodule of a submodule is exported at the commit its parent names', () => {
        const leaf = repo({ 'use.py': USE });
        const middle = repo({ 'mid.py': 'MID = 1\n' });
        const dir = repo({ 'lib.py': LIB });
        try {
            git(middle, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', leaf, 'inner');
            git(middle, 'commit', '-q', '-m', 'inner');
            git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', middle, 'vendor');
            git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init', '--recursive');
            git(dir, 'commit', '-q', '-m', 'vendor');
            // The innermost worktree moves on; the commits the index names do not.
            write(dir, 'vendor/inner/use.py', USE.replace('widened(1)', 'widened(1, 2)'));
            write(dir, 'lib.py', 'def widened(a, b):\n    return a\n');
            git(dir, 'add', 'lib.py');
            const target = resolveTarget(idx(dir), { staged: true });
            try {
                assert.strictEqual(target.ephemeral, true);
                assert.strictEqual(fs.readFileSync(path.join(target.index.root, 'vendor', 'inner', 'use.py'), 'utf8'), USE);
                assert.strictEqual(fs.readFileSync(path.join(target.index.root, 'vendor', 'mid.py'), 'utf8'), 'MID = 1\n');
            } finally { target.dispose(); }
            // The staged call site, two submodules down, still passes one argument.
            const result = staged(dir);
            assert.deepStrictEqual([result.trust.status, result.changed[0].mismatches.map(site => site.file)],
                ['BLOCKED', ['vendor/inner/use.py']]);
        } finally { rm(dir); rm(middle); rm(leaf); }
    });

    it('a submodule the configuration says to ignore is still compared', () => {
        const sub = repo({ 'use.py': USE });
        const dir = repo({ 'lib.py': LIB });
        try {
            git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendor');
            git(dir, 'commit', '-q', '-m', 'submodule');
            assert.strictEqual(worktreeMatchesIndex(dir).same, true);
            // The submodule moves to a commit the index does not name.
            write(dir, 'vendor/use.py', USE.replace('widened(1)', 'widened(1, 2)'));
            git(path.join(dir, 'vendor'), 'commit', '-q', '-am', 'moved on');
            git(dir, 'config', 'diff.ignoreSubmodules', 'all');
            git(dir, 'config', 'submodule.vendor.ignore', 'all');
            assert.strictEqual(worktreeMatchesIndex(dir).same, false);
        } finally { rm(dir); rm(sub); }
    });

    it('impact --staged declines when the staged tree cannot be exported', () => {
        const dir = repo({ 'lib.py': LIB, 'use.py': USE, '.gitattributes': '*.py filter=unavailable\n' });
        try {
            write(dir, 'lib.py', 'def widened(a, b):\n    return a\n');
            git(dir, 'add', 'lib.py');
            write(dir, 'lib.py', LIB); // unstaged repair
            git(dir, 'config', 'filter.unavailable.smudge', 'false');
            git(dir, 'config', 'filter.unavailable.required', 'true');
            const index = idx(dir);
            const impact = execute(index, 'impact', { staged: true });
            assert.strictEqual(impact.ok, false);
            assert.match(impact.error, /^The staged tree could not be exported and indexed \(staged-snapshot-unavailable: .*\); nothing was analyzed\.$/);
            assert.doesNotMatch(impact.error, /ucn-staged-/, 'no temporary path in the message');
            const checkedResult = execute(index, 'check', { staged: true }).result;
            assert.deepStrictEqual([checkedResult.ok, checkedResult.status], [false, 'staged-snapshot-unavailable']);
        } finally { rm(dir); }
    });

    it('the snapshot is never saved and leaves nothing behind', () => {
        const dir = repo({ 'lib.py': LIB, 'use.py': USE });
        try {
            write(dir, 'lib.py', 'def widened(a, b):\n    return a\n');
            git(dir, 'add', 'lib.py');
            write(dir, 'scratch.py', 'y = 2\n');
            const target = resolveTarget(idx(dir), { staged: true });
            assert.strictEqual(target.ephemeral, true);
            assert.notStrictEqual(target.index.root, dir);
            assert.strictEqual(target.repoRoot, dir);
            assert.ok(fs.existsSync(path.join(target.index.root, 'lib.py')));
            assert.ok(!fs.existsSync(path.join(target.index.root, 'scratch.py')), 'untracked files are not exported');
            const exportedRoot = target.index.root;
            target.dispose();
            assert.ok(!fs.existsSync(exportedRoot));
        } finally { rm(dir); }
    });
});

describe('impact --staged resolves the same snapshot', () => {
    it('reports the staged declaration and its callers, not the worktree\'s', () => {
        const dir = repo({ 'lib.py': LIB, 'use.py': USE });
        try {
            write(dir, 'lib.py', 'def widened(a, b):\n    return a\n');
            git(dir, 'add', 'lib.py');
            write(dir, 'lib.py', 'def renamed_in_worktree(a):\n    return a\n');
            const done = execute(idx(dir), 'impact', { staged: true });
            assert.ok(done.ok, done.error);
            assert.deepStrictEqual(done.result.functions.map(fn => [fn.name, fn.signature]), [['widened', 'widened (a, b)']]);
            assert.deepStrictEqual(done.result.deletedFunctions, []);
        } finally { rm(dir); }
    });
});

describe('analysis metadata: every non-source file analysis reads is declared', () => {
    it('names the configuration, ignore and manifest files', () => {
        for (const name of ['.ucn.json', '.gitignore', 'package.json', 'go.mod', 'Cargo.toml', 'pyproject.toml',
            'tsconfig.json', 'compile_commands.json', 'src/app/app.csproj', 'nested/dir/package.json',
            '.cargo/config', 'nested/.cargo/config.toml']) {
            assert.ok(isAnalysisMetadata(name), name);
        }
        for (const name of ['notes.json', 'src/data.toml', 'README.md', 'config', 'src/config.toml']) {
            assert.ok(!isAnalysisMetadata(name), name);
        }
    });

    it('core and languages name no manifest that the registry does not list', () => {
        // A string literal that is a bare manifest-like file name. Cache
        // files UCN writes for itself are not analysis inputs.
        const OWN_FILES = new Set(['index.json', 'calls-cache.json', 'names.json', 'manifest.json',
            'usage-results.json', 'hot-summary.json', 'expandable.json', 'next.lock', 'build.lock']);
        const literal = /'((?:\.[a-z]+)?[A-Za-z_][A-Za-z0-9_.-]*\.(?:json|toml|mod|work|cfg|lock|props|targets|gradle|kts|xml|txt|exs|config)|Podfile|Cartfile|Gemfile|Makefile)'/g;
        const undeclared = new Set();
        for (const folder of ['core', 'languages']) {
            for (const file of fs.readdirSync(path.join(__dirname, '..', folder))) {
                if (!file.endsWith('.js')) continue;
                const text = fs.readFileSync(path.join(__dirname, '..', folder, file), 'utf8');
                for (const match of text.matchAll(literal)) {
                    const name = match[1];
                    if (OWN_FILES.has(name) || ANALYSIS_METADATA.includes(name)) continue;
                    undeclared.add(`${folder}/${file}: ${name}`);
                }
            }
        }
        assert.deepStrictEqual([...undeclared].sort(), []);
    });
});

describe('fix #591: one tracked inventory per staged comparison or export', () => {
    it('reuses the tracked listing and preserves ignored names inside a subproject', () => {
        const name = process.platform === 'win32' ? 'line tab.py' : 'line\ntab\tname.py';
        const dir = repo({ 'outside.py': USE, 'app/package.json': '{}', ['app/' + name]: LIB });
        const trace = path.join(dir, '.git', 'events.json');
        const previous = process.env.GIT_TRACE2_EVENT;
        try {
            const project = path.join(dir, 'app');
            write(project, '.gitignore', '*.py\n');
            git(project, 'add', '.gitignore');
            const index = idx(project);
            process.env.GIT_TRACE2_EVENT = trace;
            assert.deepStrictEqual(worktreeMatchesIndex(project, index), { same: true });
            const target = resolveTarget(index, { staged: true, force: true });
            try {
                assert.strictEqual(target.index.gitRoot, dir);
                assert.strictEqual(target.index.repoRoot, project);
                assert.deepStrictEqual(target.index.symbols.get('widened').map(def => def.relativePath), [name]);
                assert.strictEqual(target.index.symbols.has('run'), false);
            } finally { target.dispose(); }
            const listings = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
                .filter(row => row.event === 'start' && row.argv[1] === 'ls-files' && !row.argv.includes('--ignored'));
            assert.deepStrictEqual(listings.map(row => row.argv[2]), ['-v', '-s']);
        } finally {
            if (previous == null) delete process.env.GIT_TRACE2_EVENT;
            else process.env.GIT_TRACE2_EVENT = previous;
            rm(dir);
        }
    });

    it('refuses an unmerged path before exporting any stage as the answer', () => {
        const dir = repo({ 'lib.py': LIB });
        try {
            const index = idx(dir);
            const oid = git(dir, 'rev-parse', 'HEAD:lib.py').trim();
            execFileSync('git', ['update-index', '--index-info'], {
                cwd: dir, input: `0 ${'0'.repeat(oid.length)}\tlib.py\n100644 ${oid} 2\tlib.py\n100644 ${oid} 3\tlib.py\n`,
            });
            assert.throws(() => resolveTarget(index, { staged: true }), error =>
                error.code === 'staged-snapshot-unavailable' && /unmerged path: lib\.py/.test(error.message));
        } finally { rm(dir); }
    });

    it('reads full SHA-256 gitlinks and keeps the unchecked-out submodule note', t => {
        const dir = fs.realpathSync(tmp({ 'lib.py': LIB }));
        try {
            try { git(dir, 'init', '-q', '--object-format=sha256'); }
            catch (error) {
                if (/unknown option|unsupported|not supported/i.test(String(error.stderr))) return t.skip('Git lacks SHA-256 support');
                throw error;
            }
            git(dir, 'add', 'lib.py');
            git(dir, 'commit', '-qm', 'base');
            const commit = git(dir, 'rev-parse', 'HEAD').trim();
            assert.strictEqual(commit.length, 64);
            git(dir, 'update-index', '--add', '--cacheinfo', '160000', commit, 'vendor');
            const target = resolveTarget(idx(dir), { staged: true, force: true });
            try {
                assert.ok(target.index.symbols.has('widened'));
                assert.deepStrictEqual(target.notes, ['submodule vendor is not checked out: its code is not part of the staged analysis']);
            } finally { target.dispose(); }
        } finally { rm(dir); }
    });
});

describe('fix #592: an unchanged file can move away from its importers', () => {
    it('checks both paths with Git rename detection enabled, including a divergent worktree', () => {
        const dir = repo({ 'lib.ts': 'export function widened(a: number) { return a; }\n',
            'use.ts': 'import { widened } from "./lib";\nexport const amount = widened(2);\n' });
        try {
            git(dir, 'config', 'diff.renames', 'true');
            git(dir, 'mv', 'lib.ts', 'moved.ts');
            for (const staged of [false, true]) {
                if (staged) write(dir, 'use.ts', 'import { widened } from "./moved";\nexport const amount = widened(2);\n');
                const index = idx(dir);
                const result = execute(index, 'check', { staged }).result;
                assert.strictEqual(result.trust.status, 'BLOCKED');
                const deleted = result.changed.find(it => it.kind === 'module' && it.file === 'lib.ts');
                assert.deepStrictEqual(deleted.sites, [{ file: 'use.ts', line: 1, kind: 'import' }]);
                const impact = execute(index, 'impact', { staged }).result;
                assert.deepStrictEqual(impact.deletedFiles, ['lib.ts']);
                assert.deepStrictEqual(impact.addedFiles, ['moved.ts']);
            }
            assert.strictEqual(check(idx(dir), {}).trust.status, 'REVIEW_REQUIRED');
        } finally { rm(dir); }
    });
});

describe('fix #593: changes without Git patch headers', () => {
    it('checks a signature hidden by -diff within the requested subproject and file', () => {
        const dir = repo({ '.gitattributes': '*.py -diff\n', 'app/package.json': '{}',
            'app/lib.py': LIB, 'app/use.py': USE, 'outside.py': LIB });
        try {
            const project = path.join(dir, 'app');
            const broken = 'def widened(a, b):\n    return a\n';
            write(project, 'lib.py', broken);
            write(dir, 'outside.py', broken);
            git(dir, 'add', 'app/lib.py', 'outside.py');
            for (const staged of [false, true]) {
                if (staged) write(project, 'lib.py', LIB); // Only the worktree is repaired.
                const index = idx(project);
                const answer = check(index, { staged, file: 'lib.py' });
                assert.strictEqual(answer.trust?.status, 'BLOCKED');
                assert.strictEqual(answer.changed[0].mismatches[0].file, 'use.py');
                const impact = execute(index, 'impact', { staged }).result;
                assert.strictEqual(impact.changedPaths, 1);
                assert.deepStrictEqual(impact.functions.map(fn => fn.relativePath), ['lib.py']);
            }
        } finally { rm(dir); }
    });

    it('checks imports of a deleted zero-byte file and records its empty replacement', () => {
        const dir = repo({ 'old.ts': '', 'use.ts': 'import "./old";\n' });
        try {
            git(dir, 'mv', 'old.ts', 'new.ts');
            const index = idx(dir);
            for (const staged of [false, true]) {
                const answer = check(index, { staged, file: 'old.ts' });
                assert.strictEqual(answer.trust?.status, 'BLOCKED');
                assert.deepStrictEqual(answer.changed[0].sites, [{ file: 'use.ts', line: 1, kind: 'import' }]);
                const impact = execute(index, 'impact', { staged }).result;
                assert.deepStrictEqual(impact.deletedFiles, ['old.ts']);
                assert.deepStrictEqual(impact.addedFiles, ['new.ts']);
                assert.strictEqual(impact.changedPaths, 2);
            }
        } finally { rm(dir); }
    });

    it('counts an executable-bit change without attributing source edits to it', () => {
        const dir = repo({ 'lib.py': LIB, 'use.py': USE });
        try {
            git(dir, 'update-index', '--chmod=+x', 'lib.py');
            const answer = staged(dir);
            assert.deepStrictEqual([answer.changedPaths, answer.nonSourcePaths, answer.empty], [1, 0, true]);
        } finally { rm(dir); }
    });

    it('counts a binary asset once alongside ordinary hunks and untracked source', () => {
        const dir = repo({ 'asset.png': '\0before', 'lib.py': LIB, 'use.py': USE });
        try {
            write(dir, 'asset.png', '\0after');
            write(dir, 'lib.py', 'def widened(a, b):\n    return a\n');
            git(dir, 'add', 'asset.png', 'lib.py');
            write(dir, 'scratch.py', 'def scratch():\n    return 1\n');
            const index = idx(dir);
            for (const staged of [false, true]) {
                const answer = check(index, { staged });
                assert.strictEqual(answer.trust.status, 'BLOCKED');
                assert.deepStrictEqual([answer.changedPaths, answer.nonSourcePaths, answer.untrackedPaths],
                    staged ? [2, 1, 0] : [3, 1, 1]);
                const impact = execute(index, 'impact', { staged }).result;
                assert.deepStrictEqual(impact.newFunctions.map(fn => fn.name), staged ? [] : ['scratch']);
                assert.deepStrictEqual(impact.functions.map(fn => fn.name), ['widened']);
            }
        } finally { rm(dir); }
    });

    it('counts a many-line non-source change under a 48 MiB heap', () => {
        const dir = repo({ 'bundle.js.map': '', 'lib.py': LIB, 'use.py': USE });
        try {
            // Only 1.1 MB of data, but collecting every line number in an
            // array and a Set for this source map exhausts the child heap.
            write(dir, 'bundle.js.map', '\n'.repeat(1_100_000));
            write(dir, 'lib.py', 'def widened(a, b):\n    return a\n');
            const cli = path.join(__dirname, '..', 'cli', 'index.js');
            const text = execFileSync(process.execPath, ['--max-old-space-size=48', cli, dir, 'impact',
                '--json', '--no-cache'], { encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
            const { data } = JSON.parse(text);
            assert.deepStrictEqual([data.changedPaths, data.nonSourcePaths], [2, 1]);
            assert.deepStrictEqual(data.functions.map(fn => fn.name), ['widened']);
        } finally { rm(dir); }
    });
});

describe('fix #593: source paths remain literal during binary patch recovery', () => {
    it('preserves Unicode line separators even with pathspec magic disabled', () => {
        const name = 'x\u2028[lib].py';
        const dir = repo({ '.gitattributes': '*.py -diff\n', [name]: LIB });
        const previous = process.env.GIT_LITERAL_PATHSPECS;
        try {
            git(dir, 'config', 'core.quotePath', 'false');
            write(dir, name, 'def widened(a, b):\n    return a\n');
            process.env.GIT_LITERAL_PATHSPECS = '1';
            const result = execute(idx(dir), 'impact', {});
            assert.ok(result.ok, result.error);
            assert.deepStrictEqual(result.result.functions.map(fn => fn.relativePath), [name]);
        } finally {
            if (previous == null) delete process.env.GIT_LITERAL_PATHSPECS;
            else process.env.GIT_LITERAL_PATHSPECS = previous;
            rm(dir);
        }
    });
});

describe('fix #613: one worktree inventory for additions and skipped paths', () => {
    it('keeps filenames intact, preserves flags and refreshes the inventory on the next check', () => {
        const name = process.platform === 'win32' ? 'H new file.py' : '? H new\nfile.py';
        const dir = repo({ 'app/package.json': '{}', 'app/kept.py': LIB, 'app/.gitignore': 'ignored.py\n', 'outside.py': USE });
        const project = path.join(dir, 'app');
        const trace = path.join(dir, '.git', 'events.json');
        const previous = process.env.GIT_TRACE2_EVENT;
        try {
            write(project, name, 'def local_addition():\n    return 1\n');
            write(project, 'ignored.py', USE);
            write(dir, 'other.py', USE);
            const index = idx(project);
            git(project, 'update-index', '--assume-unchanged', 'kept.py');
            process.env.GIT_TRACE2_EVENT = trace;
            const first = check(index);
            assert.strictEqual(first.untrackedPaths, 1, first.error);
            assert.deepStrictEqual(first.changed.map(row => row.file), [name]);
            assert.ok(first.notes.some(note => note.includes('kept.py')));
            const listings = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
                .filter(row => row.event === 'start' && row.argv[1] === 'ls-files');
            assert.strictEqual(listings.length, 1);
            for (const flag of ['-v', '--cached', '--others', '--exclude-standard', '-z']) {
                assert.ok(listings[0].argv.includes(flag), flag);
            }
            git(project, 'update-index', '--no-assume-unchanged', 'kept.py');
            assert.strictEqual(worktreeMatchesIndex(project, index).why, 'untracked files exist');
            git(project, 'add', '--', name);
            const second = check(index);
            assert.strictEqual(second.untrackedPaths, 0);
            assert.ok(!second.notes?.some(note => note.includes('kept.py')));
            assert.deepStrictEqual(second.changed.map(row => row.file), [name]);
        } finally {
            if (previous == null) delete process.env.GIT_TRACE2_EVENT;
            else process.env.GIT_TRACE2_EVENT = previous;
            rm(dir);
        }
    });
});

describe('fix #599: do not lose the old side when Git changes the file type', () => {
    it('checks a regular file replaced by a symlink even with a binary attribute on the old side', () => {
        const before = '# notes\n\n\n\n' + LIB;
        const dir = repo({ '.gitattributes': '*.py -diff\n', 'lib.py': before, 'use.py': USE,
            'replacement.py': before.replace('widened(a)', 'widened(a, b)') });
        try {
            fs.unlinkSync(path.join(dir, 'lib.py'));
            fs.symlinkSync('replacement.py', path.join(dir, 'lib.py'));
            git(dir, 'add', 'lib.py');
            for (const staged of [false, true]) {
                if (staged) {
                    fs.unlinkSync(path.join(dir, 'lib.py'));
                    write(dir, 'lib.py', before);
                }
                const answer = check(idx(dir), { staged });
                assert.strictEqual(answer.trust?.status, 'BLOCKED', answer.error);
                assert.strictEqual(answer.changed[0].mismatches[0].file, 'use.py');
            }
        } finally { rm(dir); }
    });
});

describe('fix #601 / fix #603: unreadable source symlinks', () => {
    for (const prior of ['file', 'symlink', 'absent']) {
        it(`refuses a dangling module symlink when the prior path was ${prior}`, () => {
            const dir = repo({ 'old.py': LIB, 'use.py': USE });
            try {
                if (prior !== 'absent') {
                    if (prior === 'file') write(dir, 'lib.py', LIB);
                    else fs.symlinkSync('old.py', path.join(dir, 'lib.py'));
                    git(dir, 'add', 'lib.py');
                    git(dir, 'commit', '-qm', 'readable module');
                    fs.unlinkSync(path.join(dir, 'lib.py'));
                }
                fs.symlinkSync('gone.py', path.join(dir, 'lib.py'));
                git(dir, 'add', 'lib.py');
                for (const staged of [false, true]) {
                    if (staged) {
                        fs.unlinkSync(path.join(dir, 'lib.py'));
                        write(dir, 'lib.py', LIB);
                    }
                    const index = idx(dir);
                    const result = check(index, { staged });
                    assert.strictEqual(result.ok, false);
                    assert.strictEqual(result.status, 'diff-failed');
                    assert.match(result.error, /lib\.py/);
                    assert.strictEqual(result.empty, undefined);
                    const impact = execute(index, 'impact', { staged });
                    assert.strictEqual(impact.ok, false);
                    assert.match(impact.error, /lib\.py/);
                }
            } finally { rm(dir); }
        });
    }
});

describe('fix #617: a staged deletion and an untracked replacement at the same path', () => {
    it('checks a new call in a recreated file but keeps the staged deletion', () => {
        const dir = repo({ 'app/package.json': '{}', 'app/lib.py': LIB, 'app/new.py': '', 'outside.py': LIB });
        try {
            const project = path.join(dir, 'app');
            git(project, 'update-index', '--force-remove', '--', 'new.py');
            write(project, 'new.py', 'from lib import widened\n\ndef fresh():\n    return widened()\n');
            const index = idx(project);
            for (const options of [{}, { file: 'new.py' }]) {
                const result = check(index, options);
                assert.strictEqual(result.trust?.status, 'BLOCKED', result.error);
                assert.strictEqual(result.changedPaths, 1);
                assert.deepStrictEqual(result.changed.map(item => [item.name, item.kind]), [['fresh', 'added']]);
                assert.strictEqual(result.changed[0].mismatches[0].line, 4);
                const impact = execute(index, 'impact', options).result;
                assert.deepStrictEqual(impact.addedFiles, []);
                assert.deepStrictEqual(impact.deletedFiles, []);
                assert.deepStrictEqual(impact.newFunctions.map(fn => fn.name), ['fresh']);
            }
            assert.strictEqual(check(index, { file: 'lib.py' }).changedPaths, 0);
            const staged = execute(index, 'impact', { staged: true }).result;
            assert.deepStrictEqual(staged.deletedFiles, ['new.py']);
            assert.deepStrictEqual(staged.newFunctions, []);
        } finally { rm(dir); }
    });

    it('matches an ordinary edit including the old signature, caller and exact changed lines', () => {
        const dir = repo({ 'lib.py': LIB + '\ndef untouched():\n    return 1\n', 'use.py': USE,
            '.gitattributes': '*.py -diff\n' });
        try {
            write(dir, 'lib.py', 'def widened(a, b):\n    return a\n\ndef untouched():\n    return 1\n');
            const normal = idx(dir);
            const expected = check(normal);
            assert.strictEqual(expected.trust.status, 'BLOCKED');
            git(dir, 'update-index', '--force-remove', '--', 'lib.py');
            const index = idx(dir);
            assert.deepStrictEqual(check(index), expected);
            const diff = execute(index, 'impact', {}).result;
            assert.deepStrictEqual(diff.functions.map(row => [row.name, row.addedLines, row.deletedLines]),
                [['widened', [1], [1]]]);
            assert.deepStrictEqual(diff.newFunctions, []);
            assert.deepStrictEqual(diff.deletedFunctions, []);
        } finally { rm(dir); }
    });

    it('omits an identical source replacement and counts a changed document once', () => {
        const dir = repo({ 'lib.py': LIB, 'use.py': USE, 'readme.md': 'before\n' });
        try {
            git(dir, 'update-index', '--force-remove', '--', 'lib.py', 'readme.md');
            write(dir, 'readme.md', 'after\n');
            const index = idx(dir);
            const answer = check(index);
            assert.deepStrictEqual([answer.empty, answer.changedPaths, answer.nonSourcePaths], [true, 1, 1]);
            assert.strictEqual(check(index, { file: 'lib.py' }).changedPaths, 0);
            assert.deepStrictEqual(execute(index, 'impact', { staged: true }).result.deletedFiles, ['lib.py']);
        } finally { rm(dir); }
    });

    it('refuses to infer deletion or a clean change from an unreadable source replacement', () => {
        const dir = repo({ 'lib.py': LIB, 'use.py': USE });
        try {
            git(dir, 'update-index', '--force-remove', '--', 'lib.py');
            fs.unlinkSync(path.join(dir, 'lib.py'));
            fs.symlinkSync('missing.py', path.join(dir, 'lib.py'));
            const index = idx(dir);
            const answer = check(index);
            assert.deepStrictEqual([answer.ok, answer.status], [false, 'diff-failed']);
            assert.match(answer.error, /lib\.py/);
            assert.strictEqual(execute(index, 'impact', {}).ok, false);
        } finally { rm(dir); }
    });

    it('does not parse a symlink target name as the old source', () => {
        const dir = repo({ 'lib.py': LIB, 'other.py': USE });
        const link = path.join(dir, 'alias.py');
        try {
            fs.symlinkSync('lib.py', link);
            git(dir, 'add', 'alias.py');
            git(dir, 'commit', '-qm', 'alias');
            git(dir, 'update-index', '--force-remove', '--', 'alias.py');
            assert.strictEqual(check(idx(dir)).changedPaths, 0);
            fs.unlinkSync(link);
            fs.symlinkSync('other.py', link);
            const result = check(idx(dir));
            assert.strictEqual(result.status, 'diff-failed');
            assert.match(result.error, /alias\.py/);
        } finally { rm(dir); }
    });
});

describe('fix #621: Git normalization of a recreated source file', () => {
    for (const setting of ['eol=crlf', 'eol=lf', 'core.autocrlf']) {
        it(`honors ${setting} for both unchanged text and a real signature edit`, () => {
            const dir = repo({ 'lib.py': LIB, 'use.py': USE,
                '.gitattributes': setting === 'core.autocrlf' ? '' : `lib.py text ${setting}\n` });
            try {
                if (setting === 'core.autocrlf') git(dir, 'config', setting, 'true');
                git(dir, 'update-index', '--force-remove', '--', 'lib.py');
                const crlf = LIB.replaceAll('\n', '\r\n');
                write(dir, 'lib.py', crlf);
                const before = idx(dir);
                assert.strictEqual(check(before).changedPaths, 0);
                assert.strictEqual(execute(before, 'impact', {}).result.changedPaths, 0);
                assert.deepStrictEqual(execute(before, 'impact', { staged: true }).result.deletedFiles, ['lib.py']);

                write(dir, 'lib.py', crlf.replace('widened(a)', 'widened(a, b)'));
                const after = idx(dir);
                assert.strictEqual(check(after).trust.status, 'BLOCKED');
                const edit = execute(after, 'impact', {}).result.functions[0];
                assert.deepStrictEqual([edit.name, edit.addedLines, edit.deletedLines], ['widened', [1], [1]]);
            } finally { rm(dir); }
        });
    }

    it('does not trust an empty diff after a failing clean filter', () => {
        const dir = repo({ 'lib.py': LIB, '.gitattributes': 'lib.py text eol=crlf filter=unavailable\n' });
        try {
            git(dir, 'update-index', '--force-remove', '--', 'lib.py');
            write(dir, 'lib.py', LIB.replaceAll('\n', '\r\n'));
            git(dir, 'config', 'filter.unavailable.clean', 'false');
            const index = idx(dir);
            for (const required of ['false', 'true']) {
                git(dir, 'config', 'filter.unavailable.required', required);
                assert.strictEqual(check(index).status, 'diff-failed');
                assert.strictEqual(execute(index, 'impact', {}).ok, false);
            }
        } finally { rm(dir); }
    });

    it('fix #624: handles a newline in a conversion warning without hiding filter failures', () => {
        const file = 'one\ntwo.py';
        const dir = repo({ [file]: LIB, '.gitattributes': '*.py text eol=lf filter=unavailable\n' });
        try {
            git(dir, 'update-index', '--force-remove', '--', file);
            const crlf = LIB.replaceAll('\n', '\r\n');
            write(dir, file, crlf);
            const before = idx(dir);
            assert.strictEqual(check(before, { file }).changedPaths, 0);
            git(dir, 'config', 'filter.unavailable.clean', 'false');
            assert.strictEqual(check(before).status, 'diff-failed');
            git(dir, 'config', '--unset', 'filter.unavailable.clean');
            write(dir, file, crlf.replace('widened(a)', 'widened(a, b)'));
            const after = idx(dir);
            const edit = execute(after, 'impact', { file }).result.functions[0];
            assert.deepStrictEqual([edit.name, edit.addedLines, edit.deletedLines], ['widened', [1], [1]]);
        } finally { rm(dir); }
    });
});

describe('fix #744: ignored Cargo configuration belongs only to the worktree', () => {
    it('fix #759: a tracked sibling does not put an ignored Cargo config into the staged tree', () => {
        const dir = repo({
            '.gitignore': '.cargo/config*\n',
            'Cargo.toml': '[package]\nname = "demo"\nversion = "1.0.0"\n',
            '.cargo/tracked': 'unchanged\n',
            'src/lib.rs': 'pub fn f() {}\n',
        });
        try {
            const live = idx(dir);
            assert.strictEqual(worktreeMatchesIndex(dir, live).same, true);
            for (const name of ['.cargo/config.toml', '.cargo/config']) {
                write(dir, name, '[build]\nrustflags = ["-Dwarnings"]\n');
                assert.strictEqual(worktreeMatchesIndex(dir, live).same, false);
                git(dir, 'add', '-f', name);
                assert.strictEqual(worktreeMatchesIndex(dir, live).same, true);
            }
        } finally { rm(dir); }
    });

    it('agrees before and after an unrelated edit forces a staged export', () => {
        const before = 'pub trait T {\n    fn foo(&self) {}\n}\n';
        const after = before.replace('    fn foo', '    #[inline]\n    fn foo');
        const dir = repo({ '.gitignore': '.cargo/\n', 'lib.rs': before, 'README.md': 'base\n' });
        try {
            write(dir, 'lib.rs', after);
            git(dir, 'add', 'lib.rs');
            assert.strictEqual(staged(dir).trust.status, 'READY_FOR_TOOLCHAIN');
            write(dir, '.cargo/config.toml', '[build]\nrustflags = ["-Dwarnings"]\n');
            const live = idx(dir);
            assert.strictEqual(worktreeMatchesIndex(dir, live).same, false);
            assert.strictEqual(check(live, {}).trust.status, 'REVIEW_REQUIRED');
            const first = staged(dir);
            assert.strictEqual(first.trust.status, 'READY_FOR_TOOLCHAIN');
            write(dir, 'README.md', 'unstaged\n');
            assert.deepStrictEqual(verdicts(staged(dir)), verdicts(first));
            git(dir, 'add', '-f', '.cargo/config.toml');
            assert.strictEqual(staged(dir).trust.status, 'REVIEW_REQUIRED');
        } finally { rm(dir); }
    });
});
