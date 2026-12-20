#!/usr/bin/env node
'use strict';

// Verify the committed tree locally. Nothing here publishes, tags, or sends
// an approval. Only the separate approval command consumes the receipt.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { REPLAY_REPOS } = require('../eval/check-replay-commits');
const { releaseVersion } = require('./release-rehearsal');

const ROOT = path.resolve(__dirname, '..');
const REPLAY_COUNT = 360;
const GATES = ['performance', 'semantic', 'deadcode', 'consistency', 'agent', 'matrices', 'outcome'];
const MATRICES = ['deletion-matrix', 'check-matrix', 'test-unit-matrix'];
const FIRST = ['audit', 'install', 'performance'];
const LANES = [
    ['check-matrix'],
    ['deletion-matrix', 'test-unit-matrix'],
    ['semantic', 'deadcode', 'consistency', 'agent'],
    ['replay'],
    ['lint', 'test'],
    ['outcome'],
];
const STEPS = [...FIRST, ...LANES.flat()];
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const digest = data => createHash('sha256').update(data).digest('hex');
const elapsed = start => Math.round(performance.now() - start);

function command(step) {
    if (step === 'install') return ['ci'];
    if (step === 'audit') return ['audit', '--omit=dev'];
    if (step === 'lint') return ['run', 'lint'];
    if (step === 'test') return ['test'];
    if (step === 'replay') return ['run', 'eval:check-replay', '--', '--gate'];
    return ['run', MATRICES.includes(step) ? 'eval:' + step : 'trust:gate:' + step];
}

// Expand only the two sequencing scripts. Refuse to drift silently if a
// gate, an option or a lifecycle hook is added to either sequence.
function checkPlan(scripts) {
    const groups = {
        'trust:gate': GATES.map(name => 'npm run trust:gate:' + name),
        'trust:gate:matrices': MATRICES.map(name => scripts['eval:' + name]),
    };
    for (const [name, parts] of Object.entries(groups)) {
        if (scripts[name] !== parts.join(' && ') || scripts['pre' + name] || scripts['post' + name]) {
            throw Error(`The local release plan no longer matches ${name}. Review its steps.`);
        }
    }
    for (const step of STEPS) {
        const [action, name] = command(step);
        if ((action === 'run' && !scripts[name]) || (action === 'test' && !scripts.test)) {
            throw Error(`Missing npm script for ${step}`);
        }
    }
}

// The suite and the unit matrix already schedule work internally.
function concurrency(cpus = os.availableParallelism(), bytes = os.totalmem()) {
    const gb = bytes / 2 ** 30;
    if (cpus >= 12 && gb >= 32) return 4;
    if (cpus >= 8 && gb >= 16) return 3;
    return cpus >= 4 && gb >= 8 ? 2 : 1;
}

function plan(root = ROOT) {
    checkPlan(readJson(path.join(root, 'package.json')).scripts);
    const list = steps => steps.map(step => 'npm ' + command(step).join(' ')).join(' → ');
    return [list(FIRST), `Then at most ${concurrency()} lanes at a time`, ...LANES.map(list)].join('\n');
}

function environment(base = process.env) {
    const env = { ...base };
    // A Git redirect would pin a different worktree. Never pass publishing
    // credentials to install scripts or reuse a previous calibration.
    for (const key of Object.keys(env)) {
        if (/^(?:GH_|GITHUB_|GIT_|NODE_AUTH_TOKEN$|NPM_TOKEN$|NPM_CONFIG_.*(?:TOKEN|AUTH)|UCN_HOST_CALIBRATION$|NODE_PATH$|NODE_OPTIONS$)/i.test(key)) {
            delete env[key];
        }
    }
    return {
        ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
        npm_config_dry_run: 'false', npm_config_if_present: 'false', npm_config_audit_level: 'low',
    };
}

// Optional, worktree-local defaults. Never source a shell file or let this
// configuration inject npm settings, credentials or arbitrary environment.
function toolEnvironment(store) {
    const env = environment();
    const file = path.join(store, 'tools.json');
    if (fs.existsSync(file)) {
        const defaults = readJson(file);
        const allowed = ['PYTHON', 'UCN_JS_TEST_MODULES', 'UCN_TEST_TOOLS', 'JAVA_HOME', 'JAVAC'];
        if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults) ||
            Object.entries(defaults).some(([key, value]) => !allowed.includes(key) ||
                typeof value !== 'string' || !value.trim() || value.includes('\0'))) {
            throw Error(`Invalid tools.json. Only string values for ${allowed.join(', ')} are allowed.`);
        }
        for (const [key, value] of Object.entries(defaults)) env[key] ??= value;
    }
    if (env.PYTHON && path.isAbsolute(env.PYTHON)) {
        env.PATH = path.dirname(env.PYTHON) + path.delimiter + env.PATH;
    }
    return env;
}

function gitCommand(root, ...args) {
    return execFileSync('git', ['--no-optional-locks', ...args], {
        cwd: root, env: environment(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
}

function checkout(root, git) {
    if (fs.realpathSync(git(root, 'rev-parse', '--show-toplevel')) !== fs.realpathSync(root)) {
        throw Error('Run release verification from the repository root.');
    }
    const sha = git(root, 'rev-parse', '--verify', 'HEAD^{commit}');
    if (!/^[a-f0-9]{40}$/.test(sha)) throw Error('Expected the full commit hash.');
    const store = path.join(git(root, 'rev-parse', '--absolute-git-dir'), 'ucn-release');
    const dir = path.join(store, sha);
    const lock = path.join(store, 'running');
    const approval = path.join(dir, 'approval.json');
    const validate = () => {
        if (git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none')) {
            throw Error('Release verification requires a clean checkout, including untracked files.');
        }
        const manifest = fs.readFileSync(path.join(root, 'package.json'), 'utf8').trim();
        if (git(root, 'rev-parse', '--verify', 'HEAD^{commit}') !== sha ||
            git(root, 'show', sha + ':package.json') !== manifest) {
            throw Error('The checkout or package version changed during release verification.');
        }
        const pkg = JSON.parse(manifest);
        if (!pkg.version || typeof pkg.version !== 'string') throw Error('Missing package version.');
        checkPlan(pkg.scripts);
        return releaseVersion(root, 'v' + pkg.version);
    };
    return { sha, dir, store, lock, approval, validate };
}

// Extract tracked files only. npm ci can replace node_modules here without
// touching the developer's dependencies or using uncommitted source.
function archive(root, sha, scratch) {
    const tar = path.join(scratch, 'source.tar');
    const cwd = path.join(scratch, 'source');
    fs.mkdirSync(cwd);
    gitCommand(root, 'archive', '--format=tar', '--output=' + tar, sha);
    execFileSync('tar', ['-xf', tar, '-C', cwd], { env: environment() });
    fs.unlinkSync(tar);
    return cwd;
}

function versions(cwd, env) {
    const probe = (cmd, ...args) => execFileSync(cmd, args, {
        cwd, env, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    let python;
    try {
        python = probe(env.PYTHON || 'python3', '-B', '-c',
            'import platform, pytest, pytest_mock, importlib.metadata as m; print(platform.python_version(), pytest.__version__, m.version("pytest-mock"))');
    } catch { throw Error('Set PYTHON to an interpreter with pytest and pytest-mock for the native tests.'); }
    if (!env.UCN_JS_TEST_MODULES || ['jest', 'vitest', 'mocha'].some(name =>
        !fs.existsSync(path.join(env.UCN_JS_TEST_MODULES, name, 'package.json')))) {
        throw Error('Set UCN_JS_TEST_MODULES to the directory containing jest, vitest and mocha.');
    }
    return { node: process.version, npm: probe('npm', '--version'), git: probe('git', '--version'), python };
}

function runNpm(args, { cwd, env, log }) {
    return new Promise((resolve, reject) => {
        const fd = fs.openSync(log, 'wx', 0o600);
        try {
            const child = spawn('npm', args, { cwd, env, stdio: ['ignore', fd, fd] });
            child.once('error', reject);
            child.once('close', (code, signal) => signal ? reject(Error('Terminated by ' + signal)) : resolve(code));
        } finally { fs.closeSync(fd); }
    });
}

function replayCount(reports) {
    let total = 0;
    for (const { name, commits } of REPLAY_REPOS) {
        const report = reports.find(row => row.repo === name);
        const score = report?.scored;
        if (!score || report.cli !== 'tree' || report.limit !== null || score.evaluation.failures.length ||
            score.rows.length !== commits.length || commits.some(({ commit, parent }, i) =>
                score.rows[i].commit !== commit || score.rows[i].parent !== parent)) {
            throw Error(`Missing or incomplete history for ${name}.`);
        }
        total += commits.length;
    }
    if (total !== REPLAY_COUNT) throw Error(`Expected ${REPLAY_COUNT} replayed commits, got ${total}.`);
    return total;
}

// Read the evidence produced by this invocation, never an old daily rollup.
// The npm gates still own all semantic and performance verdicts.
function evidence(step, reports) {
    if (['install', 'audit', 'lint'].includes(step)) return {};
    if (step === 'test') {
        const output = require('node:util').stripVTControlCharacters(fs.readFileSync(reports + '.log', 'utf8'));
        const counts = Object.fromEntries([...output.matchAll(/^(?:ℹ|#) (tests|pass|skipped) (\d+)\s*$/gm)]
            .map(([, key, value]) => [key, Number(value)]));
        if (!counts.tests || counts.tests !== counts.pass || counts.skipped !== 0) {
            throw Error('Expected the complete passing test suite with zero skips.');
        }
        return counts;
    }
    const files = fs.readdirSync(reports).filter(name => name.endsWith('.json'));
    if (!files.length) throw Error(`No reports produced by ${step}.`);
    if (step === 'replay') return { commits: replayCount(files.map(name => readJson(path.join(reports, name)))) };
    if (!MATRICES.includes(step)) return { reports: files.length };
    const report = readJson(path.join(reports, files.find(file => file.startsWith(step + '-'))));
    const { CASES } = require('../eval/' + step + '-cases');
    if (report.rows?.length !== CASES.length || CASES.some(({ id }, i) => report.rows[i].id !== id)) {
        throw Error(`Incomplete case list for ${step}.`);
    }
    const unit = step === 'test-unit-matrix';
    const tools = unit ? report.runners : report.toolchains;
    const required = unit ? ['cargo-test', 'dotnet-test', 'go-test', 'jest', 'maven', 'mocha', 'node-test', 'pytest', 'vitest']
        : ['ts', 'py', 'go', 'rs', 'java', 'cs', 'cpp'];
    if (step === 'check-matrix') required.push('js');
    if (!report.totals.judged || required.some(key => !tools[key]) ||
        (unit ? report.missing.length : report.allowMissing !== false || report.totals.notJudged !== 0)) {
        throw Error(`Incomplete toolchain coverage for ${step}.`);
    }
    return { tools, cases: CASES.length, judged: report.totals.judged };
}

function readApproval(root = ROOT, git = gitCommand) {
    const tree = checkout(root, git);
    const version = tree.validate();
    if (fs.existsSync(tree.lock)) throw Error('Verification is in progress.');
    if (!fs.existsSync(tree.approval)) throw Error('No current local verification. Run npm run release:verify.');
    const { run, digest: expected } = readJson(tree.approval);
    if (!/^run-[A-Za-z0-9]{6}$/.test(run)) throw Error('Invalid release receipt path.');
    const file = path.join(tree.dir, run, 'receipt.json');
    const bytes = fs.readFileSync(file);
    const receipt = JSON.parse(bytes);
    if (digest(bytes) !== expected || receipt.sha !== tree.sha || receipt.version !== version ||
        !receipt.passed || !receipt.versions || Object.keys(receipt.steps).length !== STEPS.length ||
        STEPS.some(step => receipt.steps[step]?.code !== 0) || receipt.steps.replay.commits !== REPLAY_COUNT) {
        throw Error('Invalid or incomplete release receipt.');
    }
    if (tree.validate() !== version || fs.existsSync(tree.lock) || readJson(tree.approval).digest !== expected) {
        throw Error('Local verification changed. Retry approval.');
    }
    return { ...receipt, digest: expected, path: file };
}

async function verify(root = ROOT, ops = {}) {
    const tree = checkout(root, ops.git || gitCommand);
    fs.mkdirSync(tree.dir, { recursive: true, mode: 0o700 });
    try { fs.mkdirSync(tree.lock, { mode: 0o700 }); }
    catch (error) {
        if (error.code !== 'EEXIST') throw error;
        throw Error(`Another verification has the lock at ${tree.lock}.`, { cause: error });
    }
    const start = performance.now();
    const receipt = { sha: tree.sha, startedAt: new Date().toISOString(), passed: false, steps: {} };
    const print = ops.print || console.log;
    let scratch, dir;
    try {
        fs.rmSync(tree.approval, { force: true });
        dir = fs.mkdtempSync(path.join(tree.dir, 'run-'));
        print(`Local release evidence in ${dir}`);
        receipt.version = tree.validate();
        scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-release-'));
        const cwd = (ops.archive || archive)(root, tree.sha, scratch);
        const env = toolEnvironment(tree.store);
        receipt.versions = (ops.versions || versions)(cwd, env);
        const run = async step => {
            tree.validate();
            const args = command(step);
            const reports = path.join(dir, step);
            const log = reports + '.log';
            fs.mkdirSync(reports, { mode: 0o700 });
            const t = performance.now();
            const result = receipt.steps[step] = { command: ['npm', ...args], code: null };
            print(`Running ${result.command.join(' ')}`);
            try {
                result.code = await (ops.run || runNpm)(args, {
                    cwd, log, env: { ...env, UCN_EVAL_REPORTS_DIR: reports, UCN_CACHE_DIR: path.join(scratch, 'cache-' + step) },
                });
                if (result.code !== 0) throw Error(`exit ${result.code}`);
                Object.assign(result, evidence(step, reports));
                tree.validate();
            } catch (error) {
                throw Error(`${step} failed (${error.message}). See ${log}`, { cause: error });
            } finally { result.ms = elapsed(t); }
            print(`Passed ${step} in ${result.ms} ms`);
        };
        for (const step of FIRST) await run(step);
        const lanes = LANES.slice();
        let failure;
        const worker = async () => {
            while (!failure && lanes.length) {
                for (const step of lanes.shift()) {
                    if (failure) return;
                    try { await run(step); }
                    catch (error) { failure ||= error; return; }
                }
            }
        };
        await Promise.all(Array.from({ length: concurrency() }, worker));
        if (failure) throw failure;
        tree.validate();
        receipt.passed = true;
    } catch (error) {
        receipt.error = error.message;
        throw error;
    } finally {
        try {
            if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
            if (dir) {
                receipt.ms = elapsed(start);
                const bytes = JSON.stringify(receipt, null, 2) + '\n';
                fs.writeFileSync(path.join(dir, 'receipt.json'), bytes, { mode: 0o600, flag: 'wx' });
                if (receipt.passed) {
                    tree.validate();
                    const marker = path.join(dir, 'approved');
                    fs.writeFileSync(marker, JSON.stringify({ run: path.basename(dir), digest: digest(bytes) }), { mode: 0o600 });
                    fs.renameSync(marker, tree.approval);
                }
            }
        } finally { fs.rmdirSync(tree.lock); }
    }
    return readApproval(root, ops.git);
}

async function main(args) {
    if (args.length === 1 && args[0] === '--plan') return console.log(plan());
    if (args.length) throw Error('Usage: npm run release:verify [-- --plan]');
    const result = await verify();
    console.log(`Verified ${result.sha} v${result.version} in ${result.ms} ms\nReceipt SHA-256 ${result.digest}`);
}

module.exports = { readApproval, verify, concurrency, plan };
if (require.main === module) main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
