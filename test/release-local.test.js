'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { verify, readApproval, plan, concurrency } = require('../scripts/release-local');
const { REPLAY_REPOS } = require('../eval/check-replay-commits');

const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

// No dependency installs, repository mutations, external runners or credentials.
// Each mocked command writes only to the report directory it received.
function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-verify-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const root = path.join(dir, 'checkout');
    for (const file of ['package.json', 'package-lock.json', 'server.json', 'plugins/ucn/.mcp.json',
        'plugins/ucn/.claude-plugin/plugin.json', 'plugins/ucn/.codex-plugin/plugin.json']) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.copyFileSync(path.join(__dirname, '..', file), path.join(root, file));
    }
    const file = path.join(root, 'package.json');
    const state = { sha: 'a'.repeat(40), dirty: '', manifest: fs.readFileSync(file, 'utf8').trim() };
    const calls = [];
    const ops = {
        print() {},
        git(cwd, action, flag, ...args) {
            assert.equal(cwd, root);
            if (action === 'status') {
                assert.ok(args.includes('--untracked-files=all'));
                return state.dirty;
            }
            if (action === 'show') return state.manifest;
            assert.equal(action, 'rev-parse');
            if (flag === '--show-toplevel') return root;
            if (flag === '--absolute-git-dir') return path.join(dir, 'git');
            assert.equal(flag, '--verify');
            return state.sha;
        },
        archive(cwd, sha, scratch) {
            assert.equal(sha, state.sha);
            assert.equal(cwd, root);
            assert.ok(!scratch.startsWith(root));
            fs.copyFileSync(file, path.join(scratch, 'package.json'));
            return scratch;
        },
        versions: () => ({ node: 'v24', npm: '11', git: '2', python: '3.14' }),
        async run(args, { env, log, cwd }) {
            const reports = env.UCN_EVAL_REPORTS_DIR;
            const step = path.basename(reports);
            assert.ok(!reports.startsWith(root));
            assert.notEqual(cwd, root);
            assert.ok(fs.existsSync(path.join(cwd, 'package.json')));
            assert.equal(env.GITHUB_TOKEN, undefined);
            assert.equal(env.UCN_HOST_CALIBRATION, undefined);
            calls.push({ step, args, reports, cwd });
            fs.writeFileSync(log, step === 'test' ? 'ℹ tests 324\nℹ pass 324\nℹ skipped 0\n' : 'mock ' + step);
            if (step === 'replay') {
                for (const repo of REPLAY_REPOS) {
                    write(path.join(reports, repo.name + '.json'), {
                        repo: repo.name, cli: 'tree', limit: null,
                        scored: { rows: repo.commits, evaluation: { failures: [] } },
                    });
                }
            } else if (step.endsWith('-matrix')) {
                const tools = list => Object.fromEntries(list.split(' ').map(tool => [tool, '1.2']));
                write(path.join(reports, step + '-today.json'), {
                        rows: require('../eval/' + step + '-cases').CASES.map(({ id }) => ({ id })),
                    totals: { judged: 1, notJudged: 0 }, allowMissing: false, missing: [],
                    runners: tools('cargo-test dotnet-test go-test jest maven mocha node-test pytest vitest'),
                    toolchains: tools(step === 'check-matrix' ? 'ts py go rs java cs cpp js' : 'ts py go rs java cs cpp'),
                });
            } else write(path.join(reports, 'result.json'), { passed: true });
            return 0;
        },
    };
    const tools = path.join(dir, 'git', 'ucn-release', 'tools.json');
    return { root, state, file, tools, calls, ops, approval: () => readApproval(root, ops.git) };
}

describe('local release verification', () => {
    it('can show the plan without installing or reading an approval, and bounds parallelism', () => {
        const output = execFileSync(process.execPath, [path.join(__dirname, '../scripts/release-local.js'), '--plan'],
            { encoding: 'utf8' });
        assert.match(output, /npm audit --omit=dev .*npm ci .*npm run trust:gate:performance/);
        assert.match(output, /eval:check-replay -- --gate/);
        assert.deepEqual([[2, 32], [8, 4], [6, 8], [10, 16], [20, 64]].map(([cpu, gb]) =>
            concurrency(cpu, gb * 2 ** 30)), [1, 1, 2, 3, 4]);
    });

    it('covers every gate once, keeps performance alone and authenticates a fresh receipt', async t => {
        const { root, ops, calls, approval, state } = fixture(t);
        const run = ops.run;
        let performanceFinished = false;
        ops.run = async (...argv) => {
            const phase = path.basename(argv[1].env.UCN_EVAL_REPORTS_DIR);
            if (!['performance', 'audit', 'install'].includes(phase)) assert.ok(performanceFinished);
            const code = await run(...argv);
            if (phase === 'performance') performanceFinished = true;
            return code;
        };
        const receipt = await verify(root, ops);
        assert.deepEqual(approval(), receipt);
        assert.equal(receipt.sha, state.sha);
        assert.equal(receipt.version, require('../package.json').version);
        assert.equal(receipt.digest, createHash('sha256').update(fs.readFileSync(receipt.path)).digest('hex'));
        assert.equal(receipt.steps.replay.commits, 360);
        assert.equal(receipt.steps.test.pass, 324);
        assert.equal(receipt.steps['check-matrix'].tools.py, '1.2');
        assert.ok(Object.values(receipt.steps).every(step => step.ms >= 0));
        assert.ok(!fs.existsSync(calls[0].cwd));
        assert.equal(new Set(calls.map(c => c.reports)).size, calls.length);
        const commands = calls.map(c => 'npm ' + c.args.join(' '));
        assert.deepEqual(commands.slice(0, 3), ['npm audit --omit=dev', 'npm ci', 'npm run trust:gate:performance']);
        const scripts = read(path.join(root, 'package.json')).scripts;
        const expanded = commands.map(c => c.startsWith('npm run ') ? scripts[c.slice(8)] || c : c);
        const expected = scripts['trust:gate'].split(' && ').flatMap(c => scripts[c.slice(8)].split(' && '));
        expected.push('npm ci', 'npm audit --omit=dev', scripts.lint, 'npm test', 'npm run eval:check-replay -- --gate');
        assert.deepEqual(expanded.sort(), expected.sort());
        fs.appendFileSync(receipt.path, ' ');
        assert.throws(approval, /Invalid or incomplete/);
    });

    it('invalidates an earlier pass before a dirty retry, failed command or missing tool', async t => {
        const { root, ops, calls, approval, state } = fixture(t);
        const previous = await verify(root, ops);
        state.dirty = '?? extra.js\0';
        assert.throws(approval, /clean checkout/);
        await assert.rejects(verify(root, ops), /clean checkout/);
        state.dirty = '';
        assert.throws(approval, /No current/);
        assert.ok(fs.existsSync(previous.path));
        const fresh = await verify(root, ops);
        assert.notEqual(previous.path, fresh.path);
        calls.length = 0;
        await assert.rejects(verify(root, { ...ops, run: () => 3 }), /audit failed.*exit 3/);
        assert.throws(approval, /No current/);
        await assert.rejects(verify(root, { ...ops, versions() { throw Error('missing tool'); } }), /missing tool/);
        assert.equal(calls.length, 0);
        assert.throws(approval, /No current/);
    });

    it('checks HEAD, version and untracked paths throughout the run', async t => {
        for (const change of ['head', 'version', 'untracked']) {
            const { root, ops, file, state, calls, approval } = fixture(t);
            const run = ops.run;
            ops.run = async (...args) => {
                const code = await run(...args);
                if (change === 'head') state.sha = 'b'.repeat(40);
                if (change === 'version') write(file, { ...read(file), version: '0.0.0-test' });
                if (change === 'untracked') state.dirty = '?? rogue\0';
                return code;
            };
            await assert.rejects(verify(root, ops), /checkout|version/);
            assert.equal(calls.length, 1);
            assert.throws(approval);
        }
    });

    it('refuses a concurrent verifier and never approves until active lanes drain', async t => {
        const { root, ops, approval } = fixture(t);
        const run = ops.run;
        ops.run = async (...args) => {
            if (args[0][1] === 'eval:check-matrix') {
                await assert.rejects(verify(root, ops), /lock/);
                assert.throws(approval, /in progress/);
                throw Error('terminated');
            }
            return run(...args);
        };
        await assert.rejects(verify(root, ops), /check-matrix failed.*terminated/);
        assert.throws(approval, /No current/);
    });

    it('fails closed on a silent partial matrix or a wrong replay commit even with a zero exit', async t => {
        for (const step of ['check-matrix', 'deletion-matrix', 'test-unit-matrix', 'replay', 'test']) {
            const { root, ops, approval } = fixture(t);
            const run = ops.run;
            ops.run = async (args, context) => {
                await run(args, context);
                const reports = context.env.UCN_EVAL_REPORTS_DIR;
                if (path.basename(reports) === step) {
                    if (step === 'test') {
                        fs.writeFileSync(context.log, '# tests 324\n# pass 323\n# skipped 1\n');
                        return 0;
                    }
                    const file = path.join(reports, fs.readdirSync(reports)[0]);
                    const report = read(file);
                    if (step === 'replay') report.scored.rows[0].commit = 'f'.repeat(40);
                    if (step === 'check-matrix') report.allowMissing = true;
                    if (step === 'deletion-matrix') report.rows.pop();
                    if (step === 'test-unit-matrix') delete report.runners.pytest;
                    write(file, report);
                }
                return 0;
            };
            await assert.rejects(verify(root, ops), /Incomplete toolchain|incomplete history|Incomplete case list|zero skips/);
            assert.throws(approval, /No current/);
        }
    });

    it('fix #1049: rejects a check matrix without the Node runtime witness', async t => {
        const { root, ops, approval } = fixture(t);
        const run = ops.run;
        ops.run = async (args, context) => {
            const result = await run(args, context);
            const dir = context.env.UCN_EVAL_REPORTS_DIR;
            if (path.basename(dir) === 'check-matrix') {
                const file = path.join(dir, 'check-matrix-today.json');
                const report = read(file);
                delete report.toolchains.js;
                write(file, report);
            }
            return result;
        };
        await assert.rejects(verify(root, ops), /Incomplete toolchain coverage for check-matrix/);
        assert.throws(approval, /No current/);
    });

    it('rejects new gate sequences until the local plan includes them', t => {
        const { root, file } = fixture(t);
        const pkg = read(file);
        pkg.scripts['trust:gate'] += ' && npm run future-gate';
        write(file, pkg);
        assert.throws(() => plan(root), /no longer matches/);
    });

    it('merges whitelisted worktree defaults without overriding tools or passing credentials', async t => {
        const { root, tools, ops } = fixture(t);
        const selected = path.join(root, 'test tools', 'bin', 'python');
        const saved = { ...process.env };
        try {
            process.env.PYTHON = selected;
            delete process.env.JAVAC;
            process.env.GH_TOKEN = 'fake';
            process.env.GITHUB_TOKEN = 'fake';
            process.env.NODE_AUTH_TOKEN = 'fake';
            process.env.UCN_HOST_CALIBRATION = 'stale';
            fs.mkdirSync(path.dirname(tools), { recursive: true });
            write(tools, { PYTHON: 'other', JAVAC: 'javac-local' });
            const run = ops.run;
            ops.run = async (args, context) => {
                const { env } = context;
                assert.equal(env.PYTHON, selected);
                assert.equal(env.JAVAC, 'javac-local');
                assert.equal(env.PATH.split(path.delimiter)[0], path.dirname(selected));
                assert.equal(env.GH_TOKEN, undefined);
                assert.equal(env.NODE_AUTH_TOKEN, undefined);
                return run(args, context);
            };
            await verify(root, ops);
            delete process.env.PYTHON;
            write(tools, { PYTHON: selected, JAVAC: 'javac-local' });
            await verify(root, ops);
        } finally {
            for (const key of ['PYTHON', 'JAVAC', 'GH_TOKEN', 'GITHUB_TOKEN', 'NODE_AUTH_TOKEN', 'UCN_HOST_CALIBRATION']) {
                if (saved[key] === undefined) delete process.env[key];
                else process.env[key] = saved[key];
            }
        }
    });

    it('rejects unknown keys and non-string tool paths before running anything', async t => {
        const { root, tools, ops, calls, approval } = fixture(t);
        fs.mkdirSync(path.dirname(tools), { recursive: true });
        for (const bad of [null, [], { PATH: '/tmp' }, { PYTHON: false }, { UCN_TEST_TOOLS: 42 }, { JAVAC: ' ' }]) {
            write(tools, bad);
            await assert.rejects(verify(root, ops), /Invalid tools.json/);
            assert.throws(approval, /No current/);
        }
        assert.equal(calls.length, 0);
    });
});
