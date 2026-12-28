'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const { CANONICAL_COMMANDS } = require('../core/registry');
const { tmp, rm, idx } = require('./helpers');
const { execute } = require('../core/execute');
const { formatDoctor, formatDoctorJson } = require('../core/output');
const {
    PROOF_CATALOG,
    COMMAND_TRUST_MATRIX,
    summarizeCommandTrust,
} = require('../core/trust-matrix');

const ROOT = path.join(__dirname, '..');
const { REPOS, RELEASE_REPO_NAMES, RELEASE_REPOS } = require('../eval/lib/repos');

// The gates the Eval workflow qualifies on its own runners on every trigger.
// The release gate holds all of them, each exactly as qualified.
const MATRIX_COMMANDS = [
    'node eval/run-deletion-matrix.js',
    'node eval/run-check-matrix.js',
    'node eval/run-test-unit-matrix.js',
];
const QUALIFIED_COMMANDS = [...MATRIX_COMMANDS, 'node eval/run-outcome-eval.js --gate'];
const MATRIX_RUNNER = /eval\/run-(?:deletion|check|test-unit)-matrix\.js/;
const QUALIFIED_RUNNER = /eval\/run-(?:(?:deletion|check|test-unit)-matrix|outcome-eval)\.js/;
const TOOLCHAIN_ACTION = './.github/actions/matrix-toolchains';
const SHARD_COMMAND = 'npm run trust:gate:semantic -- --repo "$EVAL_REPOS"';
// The test-unit matrix alone starts a test runner about two thousand times.
const MATRIX_MINUTES = 120;
const EVAL_TRIGGERS = [['schedule', false], ['workflow_dispatch', false], ['workflow_dispatch', true]];

// This guard accepts a small command language, not arbitrary shell programs:
// literal node commands and npm run aliases joined by &&. Only terminal node
// commands may receive npm's literal `--` arguments. Other gate-bearing forms
// fail closed; unrelated installer/upload shell blocks stay opaque.
const NPM_RUN = /\bnpm\b[^\n;&|]*\brun(?:-script)?\b/;
const LITERAL_WORD = /^[A-Za-z0-9_./:@%+=,-]+$/;

function relevantCommands(text) {
    return QUALIFIED_RUNNER.test(text) || /\btrust:gate\b/.test(text) || NPM_RUN.test(text);
}

/** Scalar conditions are deliberately limited to bare GitHub expressions. */
function workflowCondition(value) {
    if (value === null) return null;
    value = value.trim();
    assert.ok(!/^["']/.test(value), `quoted workflow condition is unsupported: ${value}`);
    return value.match(/^\$\{\{ (.+) \}\}$/)?.[1] ?? value;
}

/** One step of a workflow job: its condition, the action it uses, the commands it runs. */
function workflowStep(text) {
    const field = name => text.match(new RegExp(`(?:^|\\n {8})${name}: (.*)`))?.[1] ?? null;
    let script = field('run') ?? '';
    const block = text.match(/(?:^|\n {8})run: [|>][+-]?\n/);
    if (block) {
        const lines = [];
        for (const line of text.slice(block.index + block[0].length).split('\n')) {
            if (line !== '' && !line.startsWith(' '.repeat(10))) break;
            lines.push(line);
        }
        script = lines.join('\n');
    }
    const condition = field('if');
    return {
        id: field('id'),
        uses: field('uses'),
        condition: workflowCondition(condition),
        continueOnError: field('continue-on-error'),
        commands: script.trim() ? [script.trim()] : [],
    };
}

/** The jobs of a workflow file, each with its time limit and its steps in order. */
function workflowJobs(text) {
    const start = text.indexOf('\njobs:\n');
    assert.ok(start >= 0, 'a workflow declares jobs');
    const jobs = new Map();
    for (const part of text.slice(start + '\njobs:'.length).split(/\n {2}(?=[\w-]+:\n)/).slice(1)) {
        const name = part.slice(0, part.indexOf(':'));
        const stepsAt = part.indexOf('\n    steps:\n');
        assert.ok(stepsAt >= 0, `job ${name} declares steps`);
        const steps = part.slice(stepsAt + '\n    steps:'.length).split(/\n {6}- /).slice(1).map(workflowStep);
        assert.ok(steps.length > 0, `job ${name} has steps`);
        const head = part.slice(0, stepsAt);
        jobs.set(name, {
            timeout: head.match(/\n {4}timeout-minutes: (.+)/)?.[1] ?? null,
            needs: head.match(/\n {4}needs: (.+)/)?.[1] ?? null,
            condition: workflowCondition(head.match(/\n {4}if: (.+)/)?.[1] ?? null),
            continueOnError: head.match(/\n {4}continue-on-error: (.+)/)?.[1] ?? null,
            steps,
        });
    }
    assert.ok(jobs.size > 0, 'a workflow has jobs');
    return jobs;
}

/** The commands a step ends up running once every `npm run <script>` is followed. */
function leafCommands(commands, scripts, stack = [], enforced = false) {
    const leaves = [];
    for (const text of commands) {
        if (!enforced && !relevantCommands(text)) {
            leaves.push(text);
            continue;
        }
        // Never discard an operator: || can skip a gate or swallow its failure;
        // newlines/semicolon/background/pipelines need shell semantics we do not model.
        // The only dynamic argument is the shard's validated repository list.
        const chain = (text === SHARD_COMMAND ? text.replace('"$EVAL_REPOS"', 'shard') : text).split('&&');
        assert.ok(chain.every(command => command.trim()) &&
            !/[\n\r;&|]/.test(chain.join('')), `unsupported gate command syntax: ${text}`);
        for (const part of chain) {
            const words = part.trim().split(/[ \t]+/);
            assert.ok(words.every(word => LITERAL_WORD.test(word)), `unsupported gate command syntax: ${part}`);
            if (words[0] === 'npm') {
                assert.ok(['run', 'run-script'].includes(words[1]) && /^[\w:.-]+$/.test(words[2] || ''),
                    `unsupported npm gate invocation: ${part}`);
                const script = words[2];
                const tail = words.slice(3);
                assert.ok(tail.length === 0 || tail[0] === '--', `unsupported npm gate arguments: ${part}`);
                assert.ok(Object.hasOwn(scripts, script) && typeof scripts[script] === 'string' && scripts[script].trim(),
                    `unknown or empty gate script: ${script}`);
                assert.ok(!stack.includes(script), `cyclic gate script: ${[...stack, script].join(' -> ')}`);
                let body = scripts[script];
                const args = tail.slice(1);
                if (args.length) {
                    // npm appends arguments to its script text, which is not the
                    // same as forwarding them to every child of a composite alias.
                    assert.ok(!body.includes('&&') && !NPM_RUN.test(body),
                        `cannot forward arguments through a composite gate script: ${script}`);
                    body += ` ${args.join(' ')}`;
                }
                leaves.push(...leafCommands([body], scripts, [...stack, script],
                    enforced || script === 'trust:gate' || script.startsWith('trust:gate:') || args.length > 0));
            } else {
                let executable = 0;
                while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[executable] || '')) executable++;
                assert.strictEqual(words[executable], 'node', `unsupported gate executable: ${part}`);
                assert.ok(words.length > executable + 1, `node gate has no script: ${part}`);
                leaves.push(words.join(' '));
            }
        }
    }
    return leaves;
}

/** Qualification and publishing use the default dependency-success condition. */
function assertRequiredJob(label, job) {
    assert.ok(job, `${label} exists`);
    assert.strictEqual(job.condition, null, `${label} must not override its dependency-success condition`);
    assert.strictEqual(job.continueOnError, null, `${label} must fail when a gate fails`);
}

/** Does this step run for this planned row, every earlier step having succeeded? */
function stepActive(step, context) {
    if (step.condition === null) return true;
    return Boolean(vm.runInNewContext(step.condition, {
        github: { event_name: context.event }, inputs: { full: context.full }, matrix: context.row,
        steps: { dependencies: { outcome: 'success' } },
        cancelled: () => false, failure: () => false, success: () => true, always: () => true,
    }));
}

/** A job's time limit in minutes for a planned row; null when the job sets none. */
function jobMinutes(job, context) {
    if (job.timeout === null) return null;
    const expression = job.timeout.match(/^\$\{\{ (.+) \}\}$/)?.[1] ?? job.timeout;
    const minutes = vm.runInNewContext(expression, { matrix: context.row });
    assert.ok(Number.isInteger(minutes) && minutes > 0 && minutes <= 360, `time limit ${job.timeout} gives ${minutes}`);
    return minutes;
}

/**
 * Wherever a job runs a matrix, the toolchain action has run earlier in that
 * same job and the job's time limit leaves the matrices their time.
 */
function assertMatricesProvided(label, job, scripts, contexts) {
    for (const context of contexts) {
        const where = context.row ? `${label} (${context.event}, ${context.row.id})` : label;
        const minutes = jobMinutes(job, context);
        const runsAt = job.steps.findIndex(step =>
            leafCommands(step.commands, scripts).some(command => MATRIX_RUNNER.test(command)) && stepActive(step, context));
        if (runsAt < 0) continue;
        assert.ok(job.steps.slice(0, runsAt).some(step => step.uses === TOOLCHAIN_ACTION && stepActive(step, context)),
            `${where} runs a matrix without installing its toolchains first`);
        assert.ok(minutes === null || minutes >= MATRIX_MINUTES,
            `${where} runs a matrix under a ${minutes}-minute limit`);
    }
}

/** A qualified gate is run exactly as the Eval workflow qualifies it, never a variant. */
function assertQualifiedWhole(label, commands) {
    assert.deepStrictEqual(
        commands.filter(command => QUALIFIED_RUNNER.test(command) && !QUALIFIED_COMMANDS.includes(command)), [],
        `${label} runs a qualified gate other than as qualified`);
}

/** The release gate holds every qualified gate. */
function assertEnrolled(label, commands) {
    assert.deepStrictEqual(QUALIFIED_COMMANDS.filter(command => !commands.includes(command)), [],
        `${label} does not run every qualified gate`);
}

describe('command trust matrix: fail-closed proof coverage', () => {
    it('keeps forwarded arguments and failure behavior in gate command expansion', () => {
        const scripts = {
            'trust:gate': 'npm run checks && npm run outcome -- --gate',
            checks: MATRIX_COMMANDS.join(' && '),
            check: MATRIX_COMMANDS[1],
            outcome: 'node eval/run-outcome-eval.js',
            alias: 'npm run check',
        };
        const judge = text => {
            const block = `run: |\n${text.split('\n').map(line => `          ${line}`).join('\n')}`;
            const commands = leafCommands(workflowStep(block).commands, scripts);
            assertQualifiedWhole('regression', commands);
            return commands;
        };
        assert.deepStrictEqual(judge('npm run trust:gate'), QUALIFIED_COMMANDS);
        assert.deepStrictEqual(judge('npm run-script alias'), [MATRIX_COMMANDS[1]]);
        assert.deepStrictEqual(judge('npm run check && npm run check'), [MATRIX_COMMANDS[1], MATRIX_COMMANDS[1]]);
        for (const args of ['--only ts-', '--allow-missing', '--pin', '--repo websocket']) {
            assert.throws(() => judge(`npm run check -- ${args}`), /other than as qualified/);
        }
        for (const text of [
            'npm run trust:gate || true', 'true || npm run trust:gate',
            'npm run trust:gate; true', 'npm run trust:gate | cat', 'npm run trust:gate &',
            'npm run trust:gate\ntrue', 'exit 0 && npm run trust:gate', 'exec true && npm run trust:gate',
            'npm --prefix elsewhere run trust:gate', 'npm run --if-present absent',
            'npm run check --allow-missing', 'npm run alias -- --only ts-',
        ]) assert.throws(() => judge(text), /unsupported|cannot forward/, text);
        for (const suffix of [' || true', '; true', '\ntrue']) {
            assert.throws(() => leafCommands(['npm run trust:gate'], {
                ...scripts, 'trust:gate': scripts['trust:gate'] + suffix,
            }), /unsupported gate command syntax/);
        }
        assert.throws(() => judge('npm run absent'), /unknown or empty/);
        assert.throws(() => leafCommands(['npm run trust:gate'], { 'trust:gate': 'npm run trust:gate' }), /cyclic/);
        assert.throws(() => leafCommands(['npm run trust:gate'], { 'trust:gate': '' }), /unknown or empty/);
        const installer = 'if command -v compiler; then echo "already installed"; else install compiler; fi';
        assert.deepStrictEqual(leafCommands([installer], scripts), [installer]);
    });

    it('keeps required workflow jobs blocking and refuses ambiguous condition scalars', () => {
        const read = head => workflowJobs(`name: test\njobs:\n  test:\n${head}    steps:\n      - run: npm run trust:gate\n`).get('test');
        assertRequiredJob('test', read(''));
        for (const condition of ['always()', 'false', '${{ always() }}']) {
            assert.throws(() => assertRequiredJob('test', read(`    if: ${condition}\n`)), /dependency-success/);
        }
        assert.throws(() => assertRequiredJob('test', read('    continue-on-error: true\n')), /must fail/);
        assert.throws(() => workflowStep("uses: example\n        if: 'false'"), /quoted workflow condition/);
        assert.throws(() => workflowStep("uses: example\n        if:    'false'"), /quoted workflow condition/);
        assert.strictEqual(stepActive(workflowStep('uses: example\n        if: false'), {}), false);
        assert.strictEqual(stepActive(workflowStep("uses: example\n        if: ${{ 'false' }}"), {}), true);
    });

    it('classifies every canonical command exactly once', () => {
        const canonical = [...CANONICAL_COMMANDS].sort();
        const classified = Object.keys(COMMAND_TRUST_MATRIX).sort();
        assert.deepStrictEqual(classified, canonical,
            'adding/removing a command requires an explicit trust-matrix decision');
    });

    it('references only registered, existing proof artifacts', () => {
        for (const [command, spec] of Object.entries(COMMAND_TRUST_MATRIX)) {
            assert.ok(spec.claim, `${command}: claim is required`);
            assert.ok(spec.performanceClass, `${command}: performance class is required`);
            assert.ok(spec.decisionSafety, `${command}: decision safety is required`);
            assert.ok(Array.isArray(spec.proofs) && spec.proofs.length > 0,
                `${command}: at least one falsifiable proof is required`);
            assert.ok(spec.proofs.includes('surface-parity'),
                `${command}: all public commands require three-surface parity proof`);
            for (const proofId of spec.proofs) {
                const proof = PROOF_CATALOG[proofId];
                assert.ok(proof, `${command}: unknown proof ${proofId}`);
                assert.ok(fs.existsSync(path.join(ROOT, proof.artifact)),
                    `${command}: proof artifact missing: ${proof.artifact}`);
            }
        }
    });

    it('keeps high-risk semantic commands on an external oracle', () => {
        const required = [
            'show', 'find', 'usages', 'source', 'trace', 'impact', 'tests',
            'check', 'plan', 'deadcode',
        ];
        for (const command of required) {
            const spec = COMMAND_TRUST_MATRIX[command];
            assert.ok(spec.proofs.some(id => PROOF_CATALOG[id].kind === 'external-oracle'),
                `${command}: high-risk semantic claim must be externally oracle-backed`);
        }
    });

    it('labels destructive or heuristic outputs review-only/advisory', () => {
        for (const command of ['deadcode', 'entrypoints', 'endpoints', 'auditAsync', 'stacktrace']) {
            assert.strictEqual(COMMAND_TRUST_MATRIX[command].decisionSafety, 'advisory-only',
                `${command}: must not imply autonomous safety`);
        }
        for (const command of ['show', 'trace', 'impact', 'tests', 'plan', 'check', 'api']) {
            assert.strictEqual(COMMAND_TRUST_MATRIX[command].decisionSafety, 'review-required');
        }
    });

    it('summary is explicit proof classification, never runtime accuracy', () => {
        const summary = summarizeCommandTrust();
        assert.strictEqual(summary.commands, CANONICAL_COMMANDS.length);
        assert.strictEqual(summary.classified, CANONICAL_COMMANDS.length);
        assert.strictEqual(summary.unclassified, 0);
        assert.ok(summary.oracleBacked > 0);
        assert.strictEqual(summary.contract, 'proof-classification-not-runtime-accuracy');
        assert.ok(!Object.hasOwn(summary, 'accuracy'));
    });

    it('doctor exposes the proof contract without calling it accuracy', () => {
        const dir = tmp({ 'app.js': 'export function run() { return 1; }' });
        try {
            const result = execute(idx(dir), 'doctor', {});
            assert.ok(result.ok, result.error);
            assert.deepStrictEqual(result.result.commandTrust, summarizeCommandTrust());
            assert.match(formatDoctor(result.result), /classification describes shipped proof coverage/i);
            const json = JSON.parse(formatDoctorJson(result.result));
            assert.strictEqual(json.commandTrust.contract,
                'proof-classification-not-runtime-accuracy');
            assert.ok(!Object.hasOwn(json.commandTrust, 'accuracy'));
        } finally { rm(dir); }
    });

    it('the caller engine source parses without an embedded raw NUL separator', () => {
        const source = fs.readFileSync(path.join(ROOT, 'core', 'callers.js'));
        assert.strictEqual(source.includes(0), false,
            'use a JavaScript \\0 escape; a raw NUL makes tree-sitter recover and weakens the index');
    });

    it('the packaged skill command reference lists every canonical command', () => {
        const commandRef = fs.readFileSync(path.join(
            ROOT, '.claude', 'skills', 'ucn', 'references', 'commands.md'), 'utf8');
        for (const command of CANONICAL_COMMANDS) {
            const cliName = command.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
            assert.ok(commandRef.includes('`' + cliName),
                `skill command reference must list ${cliName}`);
        }
    });

    it('tests patched Node 26 and audits production dependencies before installation, even on rehearsal reuse', () => {
        const workflow = name => fs.readFileSync(path.join(ROOT, '.github/workflows', name + '.yml'), 'utf8');
        const ci = workflow('ci');
        assert.match(ci, /node-version: \[20, 22, 24, '\^26\.15\.1'\]/);
        const checks = [
            ['ci', workflowJobs(ci).get('test'), 'matrix.node-version == 24'],
            ['eval', workflowJobs(workflow('eval')).get('eval'), "matrix.kind == 'release' || matrix.kind == 'checks'"],
            ['publish', workflowJobs(workflow('publish')).get('approval'), null],
        ];
        for (const [label, job, condition] of checks) {
            assertRequiredJob(label, job);
            const install = job.steps.findIndex(step => step.commands.includes('npm ci'));
            const audit = job.steps.findIndex(step => step.commands.includes('npm audit --omit=dev'));
            assert.ok(audit >= 0 && (label === 'publish' ? install === -1 : audit < install), `${label} must audit the lockfile before npm ci`);
            assert.strictEqual(job.steps[audit].condition, condition, label);
            assert.strictEqual(job.steps[audit].continueOnError, null, label);
        }
    });

    it('fix #559: CI and Publish run the Python witnesses even when reusing a rehearsal', () => {
        const action = './.github/actions/python-witnesses';
        const setup = fs.readFileSync(path.join(ROOT, action, 'action.yml'), 'utf8');
        assert.match(setup, /uses: actions\/setup-python@v\d+/);
        assert.match(setup, /pip install .*pytest==\d+\.\d+\.\d+ pytest-mock==\d+\.\d+\.\d+/);
        assert.match(setup, /import pytest, pytest_mock/);
        assert.match(setup, /PYTHON=.*sys\.executable.*GITHUB_ENV/);
        for (const name of ['ci', 'publish']) {
            const text = fs.readFileSync(path.join(ROOT, '.github/workflows', name + '.yml'), 'utf8');
            const { steps } = workflowJobs(text).get('test');
            const install = steps.findIndex(step => step.uses === action);
            const test = steps.findIndex(step => step.commands.some(cmd => /^npm test\b/.test(cmd)));
            assert.ok(install >= 0 && install < test, name);
            assert.strictEqual(steps[install].condition, null, name);
            assert.strictEqual(steps[install].continueOnError, null, name);
        }
    });

    it('release and weekly workflows execute semantic, deadcode, consistency, and performance gates', () => {
        const pkg = require('../package.json');
        assert.match(pkg.scripts['trust:gate'], /trust:gate:semantic/);
        assert.match(pkg.scripts['trust:gate'], /trust:gate:deadcode/);
        assert.match(pkg.scripts['trust:gate'], /trust:gate:consistency/);
        assert.match(pkg.scripts['trust:gate'], /trust:gate:performance/);
        assert.ok(pkg.scripts['trust:gate'].indexOf('trust:gate:performance')
            < pkg.scripts['trust:gate'].indexOf('trust:gate:semantic'),
        'performance must run before verbose compiler oracles can perturb wall-clock measurements');
        assert.ok(pkg.scripts['trust:gate:fast'].indexOf('run-performance-gate.js')
            < pkg.scripts['trust:gate:fast'].indexOf('run-oracle-eval.js'),
        'fast performance gate must also run before oracle output');
        const publish = fs.readFileSync(path.join(ROOT, '.github/workflows/publish.yml'), 'utf8');
        const weekly = fs.readFileSync(path.join(ROOT, '.github/workflows/eval.yml'), 'utf8');
        assert.match(publish, /run: npm run trust:gate:fast\n/);
        assert.match(publish, /clangd-18/);
        assert.doesNotMatch(publish, /setup-dotnet|setup-java|setup-go|matrix-toolchains|run: npm run trust:gate\s*$/m);
        assert.match(weekly, /trust:gate:consistency/);
        assert.match(weekly, /trust:gate:performance/);
        assert.match(weekly, /clangd-18/);
        assert.match(weekly, /setup-dotnet@v5/);
        assert.ok(weekly.indexOf('run: npm run trust:gate:performance')
            < weekly.indexOf('run: node eval/conservation-real.js'),
        'weekly timing precedes the independent correctness arms');
    });

    it('fix #696: npm test includes every top-level .test.js suite once', () => {
        const files = require('../package.json').scripts.test.split(/\s+/).map(file => path.resolve(ROOT, file));
        const scheduled = files.filter(file => path.dirname(file) === __dirname && file.endsWith('.test.js'))
            .map(file => path.basename(file));
        // Matrix part 1 also loads the change-kind tests in its process.
        scheduled.push('check-change-kinds.test.js');
        const suites = fs.readdirSync(__dirname).filter(name => name.endsWith('.test.js'));
        assert.deepStrictEqual(scheduled.sort(), suites.sort());
    });

    it('fix #565: npm test schedules every check case once across its four matrix files', () => {
        const { PARTS, casesForPart } = require('./check-matrix/register');
        const { CASES } = require('../eval/check-matrix-cases');
        const files = require('../package.json').scripts.test.split(/\s+/).map(file => path.resolve(ROOT, file));
        const matrix = path.join(__dirname, 'check-matrix');
        const selected = files.filter(file => path.dirname(file) === matrix).sort();
        assert.deepStrictEqual(selected, PARTS.map(file => path.join(matrix, file)));
        assert.ok(!files.includes(path.join(__dirname, 'check-change-kinds.test.js')),
            'part 1 already runs the other change-kind suites');
        assert.deepStrictEqual(selected.flatMap(casesForPart).map(c => c.id), CASES.map(c => c.id));
        const [first, ...others] = selected.map(file => casesForPart(file).length);
        assert.ok(first < Math.min(...others), 'leave capacity for the change-kind suites in part 1');
        assert.ok(Math.max(...others) - Math.min(...others) <= 1, 'balance the remaining workers');
    });

    it('parallel evaluation covers the pinned board once and rejects unassigned repositories', () => {
        const { evaluationMatrix } = require('../eval/run-ci-plan');
        for (const event of ['schedule', 'workflow_dispatch']) {
            const rows = evaluationMatrix(event, true).include;
            const names = rows.filter(row => row.kind === 'oracle').flatMap(row => row.repos.split(','));
            assert.deepStrictEqual(names.sort(), REPOS.map(repo => repo.name).sort());
            assert.strictEqual(new Set(rows.map(row => row.id)).size, rows.length);
            assert.strictEqual(rows.filter(row => row.kind === 'checks').length, 1);
            assert.strictEqual(rows.filter(row => row.kind === 'matrices').length, 1);
            assert.ok(!rows.some(row => row.kind === 'release'));
            const oracles = rows.filter(row => row.kind === 'oracle');
            const split = key => oracles.flatMap(row => row[key].split(',').filter(Boolean)).sort();
            assert.deepStrictEqual(split('releaseRepos'), [...RELEASE_REPO_NAMES].sort());
            assert.deepStrictEqual([...split('releaseRepos'), ...split('otherRepos')].sort(), names.sort());
            for (const row of oracles) {
                const members = [row.releaseRepos, row.otherRepos].flatMap(list => list.split(',').filter(Boolean));
                assert.deepStrictEqual(members.sort(), row.repos.split(',').sort());
            }
        }
        assert.deepStrictEqual(evaluationMatrix('workflow_dispatch', false).include.map(row => row.kind), ['release']);
        assert.deepStrictEqual(evaluationMatrix('workflow_dispatch', true), evaluationMatrix('schedule', false));
        assert.deepStrictEqual(evaluationMatrix('schedule', false), evaluationMatrix('schedule', true));
        assert.throws(() => evaluationMatrix('push', true), /Unsupported/);
        assert.throws(() => evaluationMatrix('schedule', 'false'), /boolean/);
        assert.throws(() => evaluationMatrix('schedule', true, []), /empty/);
        assert.throws(() => evaluationMatrix('schedule', true, [{ name: 'new', language: 'unknown' }]), /No oracle group/);
        assert.throws(() => evaluationMatrix('schedule', true, [REPOS[0], REPOS[0]]), /duplicate/);
        assert.throws(() => evaluationMatrix('schedule', true, [{ name: '--bad,name', language: 'java' }]), /Invalid/);
    });

    it('every planned arm survives earlier failures without running in another job', () => {
        const { evaluationMatrix } = require('../eval/run-ci-plan');
        const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/eval.yml'), 'utf8');
        const arms = workflow.split(/\n {6}- name: /).slice(1).filter(step =>
            /\n {8}run: (?:node eval\/|npm run trust:gate|npm run lint|npm test)/.test(step));
        assert.strictEqual(arms.length, 16);
        assert.match(workflow, /EVAL_REPOS: \$\{\{ matrix\.releaseRepos \}\}\n[^\n]*\/release\n {8}run: npm run trust:gate:semantic -- --repo "\$EVAL_REPOS"/);
        assert.match(workflow, /EVAL_REPOS: \$\{\{ matrix\.otherRepos \}\}\n {8}run: node eval\/run-oracle-eval\.js --repo "\$EVAL_REPOS"/);
        assert.match(workflow, /run: node eval\/run-deadcode-eval\.js --sample 300\n/);
        assert.match(workflow, /run: npm run trust:gate:agent\n/);
        for (const [event, full] of [['schedule', false], ['workflow_dispatch', true], ['workflow_dispatch', false]]) {
            for (const matrix of evaluationMatrix(event, full).include) {
                for (const step of arms) {
                    const expression = step.match(/\n {8}if: \$\{\{ (.+) \}\}/)?.[1];
                    const title = step.split('\n')[0];
                    assert.ok(expression?.includes('!cancelled()'), title);
                    assert.doesNotMatch(step, /continue-on-error:/);
                    const evaluate = (cancelled, outcome) => vm.runInNewContext(expression, {
                        github: { event_name: event }, inputs: { full }, matrix,
                        cancelled: () => cancelled, steps: { dependencies: { outcome } },
                        // Explicit status functions override implicit success()
                        // so one failed arm does not suppress later reports.
                        success: () => false,
                    });
                    const command = step.match(/\n {8}run: (.+)/)[1];
                    let expected;
                    if (command === 'node eval/run-check-replay.js --gate') {
                        expected = ['matrices', 'release'].includes(matrix.kind);
                    } else if (command === 'npm run trust:gate') expected = matrix.kind === 'release';
                    else if ([...MATRIX_COMMANDS, 'npm test', 'npm run lint'].includes(command)) expected = matrix.kind === 'matrices';
                    else if (command === SHARD_COMMAND) expected = matrix.kind === 'oracle' && !!matrix.releaseRepos;
                    else if (command.includes('$EVAL_REPOS')) expected = matrix.kind === 'oracle' && !!matrix.otherRepos;
                    else expected = matrix.kind === 'checks';
                    assert.strictEqual(evaluate(false, 'success'), expected, `${event}/${matrix.id}/${title}`);
                    assert.strictEqual(evaluate(true, 'success'), false);
                    assert.strictEqual(evaluate(false, 'failure'), false);
                }
            }
        }
        assert.match(workflow, /- run: npm ci\n {8}id: dependencies/);
        assert.match(workflow, /fail-fast: false/);
        assert.match(workflow, /max-parallel: 6/);
        assert.match(workflow, /UCN_EVAL_REPORTS_DIR: .*\$\{\{ matrix.id \}\}/);
        assert.match(workflow, /name: Upload reports\n {8}if: always\(\)/);
        assert.match(workflow, /name: eval-reports-\$\{\{ matrix.id \}\}/);
        assert.match(workflow, /needs: \[plan, eval\]\n {4}if: always\(\)/);
        assert.match(workflow, /uses: actions\/upload-artifact\/merge@v6/);
        assert.match(workflow, /pattern: eval-reports-\*/);
    });

    it('fix #1055: every JDT LS job restores Maven dependencies, including the release rehearsal', () => {
        const { evaluationMatrix } = require('../eval/run-ci-plan');
        const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/eval.yml'), 'utf8');
        const steps = workflow.split(/\n {6}- /).slice(1);
        const cache = steps.find(step => step.includes('key: jdtls-maven-'));
        const server = steps.find(step => step.includes('UCN_EVAL_JDTLS='));
        assert.ok(cache && server);
        assert.match(workflowStep(cache).uses, /^actions\/cache@v\d+$/);
        const paths = cache.match(/path: \|\n([\s\S]+?)\n +key: jdtls-maven-/);
        assert.ok(paths);
        assert.deepStrictEqual(paths[1].trim().split('\n').map(line => line.trim()).sort(),
            ['*.jar', '*.pom', '_remote.repositories'].map(file => '~/.m2/repository/**/' + file));
        for (const [event, full] of EVAL_TRIGGERS) {
            for (const row of evaluationMatrix(event, full).include) {
                const context = { event, full, row };
                const expected = ['release', 'checks', 'oracle-java'].includes(row.id);
                for (const step of [cache, server]) {
                    assert.strictEqual(stepActive(workflowStep(step), context), expected, row.id);
                }
            }
        }
    });

    it('fix #1043: Maven can fetch plugins and dependencies separately from Central and never restores failed transfers', () => {
        const dir = path.join(ROOT, TOOLCHAIN_ACTION);
        const action = fs.readFileSync(path.join(dir, 'action.yml'), 'utf8');
        const settings = fs.readFileSync(path.join(dir, 'maven-settings.xml'), 'utf8');
        assert.ok(action.includes('MAVEN_ARGS=--strict-checksums --settings $GITHUB_ACTION_PATH/maven-settings.xml ' +
            '-Dmaven.repo.local=$RUNNER_TEMP/ucn-matrix-m2" >> "$GITHUB_ENV"'));
        const cache = action.match(/uses: actions\/cache@v\d+\s+with:\s+path: \|\n([\s\S]+?)\n +key: matrix-maven-/);
        assert.ok(cache);
        assert.deepStrictEqual(cache[1].trim().split('\n').map(line => line.trim()).sort(),
            ['*.jar', '*.pom', '_remote.repositories'].map(file => '${{ runner.temp }}/ucn-matrix-m2/**/' + file));
        assert.match(settings, /<activeProfile>matrix-dependencies<\/activeProfile>/);
        assert.doesNotMatch(settings, /<mirrorOf>/);
        for (const tag of ['pluginRepository', 'repository']) {
            const body = settings.split('<' + tag + '>')[1].split('</' + tag + '>')[0];
            assert.ok(body.includes('<url>https://maven-central.storage-download.googleapis.com/maven2/</url>'));
            assert.ok(body.includes('<snapshots><enabled>false</enabled></snapshots>'));
        }
    });

    it('the matrices run with every toolchain they judge by, and a missing one fails them', () => {
        const { evaluationMatrix } = require('../eval/run-ci-plan');
        const { TOOLCHAINS } = require('../eval/run-check-matrix');
        const { RUNNERS } = require('../eval/run-test-unit-matrix');
        const pkg = require('../package.json');
        const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/eval.yml'), 'utf8');
        const publish = fs.readFileSync(path.join(ROOT, '.github/workflows/publish.yml'), 'utf8');
        const matrixTools = fs.readFileSync(path.join(ROOT, '.github/actions/matrix-toolchains/action.yml'), 'utf8');
        assert.match(matrixTools, /^ {4}- uses: \.\/\.github\/actions\/python-witnesses$/m);
        const action = matrixTools + '\n' + fs.readFileSync(path.join(ROOT, '.github/actions/python-witnesses/action.yml'), 'utf8');
        const lock = require('../package-lock.json');

        // Every qualified gate is one step of its own that runs whole (no
        // partial run, no case filter: an absent toolchain is a failure), on
        // exactly one runner of every trigger.
        const jobs = workflowJobs(workflow);
        const evalJob = jobs.get('eval');
        assertRequiredJob('eval.yml eval', evalJob);
        const contexts = EVAL_TRIGGERS.flatMap(([event, full]) =>
            evaluationMatrix(event, full).include.map(row => ({ event, full, row })));
        for (const [event, full] of EVAL_TRIGGERS) {
            const rows = contexts.filter(c => c.event === event && c.full === full);
            for (const command of ['npm test', 'npm run lint']) {
                const active = rows.flatMap(c => evalJob.steps.filter(step => stepActive(step, c) &&
                    step.commands.includes(command)).map(() => c.row.id));
                assert.deepStrictEqual(active, event === 'schedule' || full ? ['matrices'] : [], command);
            }
            const leaves = rows.flatMap(c => evalJob.steps.filter(step => stepActive(step, c))
                .flatMap(step => leafCommands(step.commands, pkg.scripts)));
            for (const command of [...QUALIFIED_COMMANDS, 'node eval/run-check-replay.js --gate',
                pkg.scripts['trust:gate:agent'], pkg.scripts['trust:gate:performance'], pkg.scripts['trust:gate:consistency']]) {
                assert.strictEqual(leaves.filter(leaf => leaf === command).length, 1,
                    `${event} (full=${full}) must run exactly once: ${command}`);
            }
        }
        assert.doesNotMatch(workflow, /--allow-missing|--only|--pin/);

        // Where every toolchain comes from: the lockfile, the job's own
        // setup, the shared action, or the runner image (asserted present
        // by the action's version step).
        const setup = `${workflow}\n${action}`;
        const provided = {
            js: () => /uses: actions\/setup-node@/.test(workflow),
            ts: () => lock.packages['node_modules/typescript'],
            py: () => lock.packages['node_modules/pyright'],
            go: () => /uses: actions\/setup-go@/.test(workflow),
            rs: () => /\n {8}rustc --version\n/.test(action),
            java: () => /uses: actions\/setup-java@/.test(workflow),
            cs: () => /uses: actions\/setup-dotnet@/.test(workflow),
            cpp: () => /echo "CXX=clang\+\+-18" >> "\$GITHUB_ENV"/.test(action),
            pytest: () => /pip install .*pytest==\d+\.\d+\.\d+/.test(action),
            'node-test': () => /uses: actions\/setup-node@/.test(workflow),
            jest: () => /npm install .* jest@\d+\.\d+\.\d+/.test(action),
            vitest: () => /npm install .* vitest@\d+\.\d+\.\d+/.test(action),
            mocha: () => /npm install .* mocha@\d+\.\d+\.\d+/.test(action),
            'go-test': () => /uses: actions\/setup-go@/.test(workflow),
            'cargo-test': () => /\n {8}cargo --version\n/.test(action),
            'dotnet-test': () => /uses: actions\/setup-dotnet@/.test(workflow),
            maven: () => /\n {8}mvn --version\n/.test(action) && /uses: actions\/setup-java@/.test(workflow),
        };
        for (const name of [...Object.keys(TOOLCHAINS), ...Object.keys(RUNNERS)]) {
            assert.ok(provided[name], `no declared source for the ${name} toolchain`);
            assert.ok(provided[name](), `the matrices job does not provide ${name}`);
        }
        assert.match(action, /echo "UCN_JS_TEST_MODULES=\$tools\/node_modules" >> "\$GITHUB_ENV"/);
        assert.match(setup, /uses: actions\/setup-python@v\d+\n\s+with:\n\s+python-version: '3\.\d+'/);

        // In every job of both workflows, for every planned runner: a matrix
        // runs only after the toolchain action, with the time the matrices
        // need. In the Eval job the action also precedes the dependencies
        // every arm waits for, so a failed install skips the arms.
        for (const [name, job] of jobs) {
            assertMatricesProvided(`eval.yml ${name}`, job, pkg.scripts, name === 'eval' ? contexts : [{}]);
            assertQualifiedWhole(`eval.yml ${name}`, job.steps.flatMap(step => leafCommands(step.commands, pkg.scripts)));
        }
        const toolsAt = evalJob.steps.findIndex(step => step.uses === TOOLCHAIN_ACTION);
        const dependenciesAt = evalJob.steps.findIndex(step => step.id === 'dependencies');
        assert.ok(toolsAt >= 0 && dependenciesAt >= 0 && toolsAt < dependenciesAt);

        // A release-only dispatch must exercise the complete retained gate.
        const gate = leafCommands(['npm run trust:gate'], pkg.scripts);
        assertQualifiedWhole('trust:gate', gate);
        assertEnrolled('trust:gate', gate);
        const rehearsal = contexts.find(c => c.row.kind === 'release');
        assert.ok(evalJob.steps.some(step => stepActive(step, rehearsal) && step.commands.includes('npm run trust:gate')));
        for (const c of contexts.filter(c => ['release', 'matrices'].includes(c.row.kind))) {
            for (const action of ['setup-go', 'setup-dotnet', 'setup-java']) {
                assert.ok(evalJob.steps.some(step => step.uses?.startsWith('actions/' + action + '@') &&
                    stepActive(step, c)), c.row.id + ' ' + action);
            }
        }
        const { EVAL_WORKFLOW, FULL_TITLE } = require('../scripts/release-rehearsal');
        assert.strictEqual(EVAL_WORKFLOW, '.github/workflows/eval.yml');
        assert.match(workflow, /\n {4}name: Eval \(\$\{\{ matrix\.id \}\}\)\n/);
        assert.ok(workflow.split('\n').find(line => line.startsWith('run-name: ')).includes(FULL_TITLE));

        // Publication consumes evidence. It must never silently escalate a
        // failed lookup into a heavy evaluation, or publish a rewritten tree.
        const publishJobs = workflowJobs(publish);
        const proof = 'node scripts/release-rehearsal.js';
        for (const [name, needs, required] of [
            ['approval', null, [proof, 'npm audit --omit=dev']],
            ['test', 'approval', ['npm ci', 'npm run lint', 'npm test']],
            ['fast', 'approval', ['npm ci', 'npm run trust:gate:fast']],
            ['publish-npm', '[test, fast]', ['npm ci', proof, 'npm publish']],
            ['publish-mcp', 'publish-npm', []], ['release', 'publish-npm', []],
        ]) {
            const job = publishJobs.get(name);
            assertRequiredJob(name, job);
            assert.strictEqual(job.needs, needs, name);
            const commands = job.steps.flatMap(step => step.commands);
            assert.deepStrictEqual(commands.filter(cmd => required.includes(cmd)), required);
            for (const step of job.steps) {
                assert.strictEqual(step.continueOnError, null);
                assert.strictEqual(step.condition, null);
            }
            if (name === 'publish-npm') {
                assert.strictEqual(commands[commands.indexOf('npm publish') - 1], proof);
            }
        }
        for (const job of publishJobs.values()) {
            const commands = job.steps.flatMap(step => leafCommands(step.commands, pkg.scripts));
            assert.ok(!commands.some(command => QUALIFIED_RUNNER.test(command) ||
                command.includes('--release') || command.includes('run-check-replay.js')));
        }
        assert.strictEqual((publish.match(/actions: read\n {6}statuses: read/g) || []).length, 2);
        assert.strictEqual((publish.match(/RELEASE_OWNER_ID: \$\{\{ github.repository_owner_id \}\}/g) || []).length, 2);
        assert.doesNotMatch(publish, /npm version|sed -i|release:approve|statuses: write|matrix-toolchains/);
    });

    it('keeps one machine-readable release board across gates and documentation', () => {
        const pkg = require('../package.json');
        const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
        assert.strictEqual(RELEASE_REPO_NAMES.length, 10);
        assert.strictEqual(new Set(RELEASE_REPO_NAMES).size, RELEASE_REPO_NAMES.length);
        assert.deepStrictEqual(RELEASE_REPOS.map(repo => repo.name), [...RELEASE_REPO_NAMES]);
        assert.ok(RELEASE_REPOS.every(repo => REPOS.includes(repo)));
        for (const script of [
            pkg.scripts['trust:gate:semantic'],
            pkg.scripts['trust:gate:deadcode'],
            pkg.scripts['trust:gate:consistency'],
            pkg.scripts['trust:gate:performance'],
        ]) {
            assert.match(script, /--release/, `${script} must use the shared release board`);
            assert.doesNotMatch(script, /--repo/, `${script} must not duplicate the release list`);
        }
        assert.match(readme, /ten-repository/i);
        assert.match(readme, new RegExp(`${REPOS.length} pinned repositories`, 'i'));
        assert.strictEqual(REPOS.length, 51);
        for (const name of RELEASE_REPO_NAMES) {
            assert.ok(readme.includes(name), `README must name release repository ${name}`);
        }
        for (const repo of REPOS) {
            assert.ok(readme.includes(repo.name), `README must name scheduled repository ${repo.name}`);
        }
    });

    it('fix #432: keeps the fresh arm a holdout that spans every supported language', () => {
        const { FRESH_POOL, OUTCOME_POOL, OUTCOME_TUNED } = require('../eval/lib/repos');
        const pinned = new Set(REPOS.map(repo => repo.name));
        assert.strictEqual(pinned.size, REPOS.length, 'pinned repository names are unique');
        for (const repo of REPOS) {
            assert.match(repo.commit, /^[0-9a-f]{40}$/, `${repo.name} is pinned to a full commit`);
        }
        const fresh = FRESH_POOL.map(repo => repo.name);
        assert.strictEqual(fresh.length, 13);
        assert.strictEqual(new Set(fresh).size, fresh.length);
        const elsewhere = new Set([...pinned, ...OUTCOME_POOL.map(repo => repo.name),
            ...OUTCOME_TUNED.map(repo => repo.name)]);
        for (const repo of FRESH_POOL) {
            assert.ok(!elsewhere.has(repo.name), `${repo.name}: a tuned or outcome repository is no holdout`);
            assert.strictEqual(repo.commit, undefined, `${repo.name}: fresh repositories are unpinned`);
            assert.ok(repo.url && Array.isArray(repo.targetCandidates), repo.name);
        }
        // Repositories used for tuning belong on the pinned board.
        for (const name of ['dayjs', 'rand', 'pino', 'tanstack-form', 'tqdm', 'zap', 'nom',
            'guice', 'dapper', 'lz4', 'pugixml', 'stateless', 'luxon', 'arrow',
            'more-itertools', 'rust-url', 'indicatif', 'cachetools', 'djangoproject', 'python-dateutil',
            'semver', 'smallvec', 'sprache', 'commandline', 'guardclauses', 'fluentresults']) {
            assert.ok(pinned.has(name) && !fresh.includes(name), name);
        }
        const languages = new Set(FRESH_POOL.map(repo => repo.language));
        for (const family of [['javascript', 'typescript'], ['python'], ['go'], ['rust'], ['java'],
            ['csharp'], ['c'], ['cpp']]) {
            assert.ok(family.some(language => languages.has(language)),
                `the fresh pool covers ${family.join('/')}`);
        }
    });
});

describe('fix #781: independent test runners share the matrix without sharing case state', () => {
    const { judgeCases } = require('../eval/run-test-unit-matrix');
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const cases = ['node-test', 'maven', 'pytest', 'maven', 'cargo-test', 'cargo-test']
        .map((runner, id) => ({ runner, id }));

    for (const cpus of [1, 3, 4, 12]) {
        it(`keeps input order and caps concurrency with ${cpus} available CPUs`, async () => {
            const active = new Set();
            const started = [];
            let peak = 0;
            const rows = await judgeCases(cases, async ({ runner, id }) => {
                assert.ok(!active.has(runner));
                active.add(runner);
                peak = Math.max(peak, active.size);
                started.push(id);
                await tick();
                if (runner === 'maven') await tick();
                active.delete(runner);
                return id;
            }, cpus);
            assert.deepStrictEqual(rows, [0, 1, 2, 3, 4, 5]);
            assert.deepStrictEqual(started.filter(i => cases[i].runner === 'maven'), [1, 3]);
            assert.deepStrictEqual(started.filter(i => cases[i].runner !== 'maven'), [0, 2, 4, 5]);
            assert.strictEqual(peak, cpus >= 4 ? 2 : 1);
            if (peak === 1) assert.deepStrictEqual(started, rows);
        });
    }

    it('drains the other runner on infrastructure failure and never reports partial results', async () => {
        for (const failing of [0, 1]) {
            const finished = [];
            const failure = new Error('test command unavailable');
            await assert.rejects(judgeCases(cases, async ({ id }) => {
                if (id === failing) throw failure;
                await tick();
                finished.push(id);
            }, 4), error => error === failure);
            assert.deepStrictEqual(finished, [1 - failing]);
        }
    });
});

describe('fix #781: runner infrastructure failures cannot be hidden by test marks', { skip: process.platform === 'win32' }, () => {
    const { runCommand } = require('../eval/run-test-unit-matrix');
    it('passes through ordinary outcomes and refuses unavailable or interrupted commands', async () => {
        const run = script => runCommand(script, ROOT, process.env, 10000);
        const listeners = ['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal));
        assert.deepStrictEqual(await run('printf output; printf message >&2; exit 1'), { status: 1, output: 'outputmessage' });
        await assert.rejects(run('printf mark; exit 126'), /failed \(126\)/);
        await assert.rejects(run('printf mark; exit 127'), /failed \(127\)/);
        await assert.rejects(run('printf mark; exit 143'), /failed \(143\)/);
        await assert.rejects(run('kill -TERM $$'), /failed \(SIGTERM\)/);
        assert.deepStrictEqual(['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal)), listeners);
    });

    it('kills the whole runner group on timeout, including descendants ignoring TERM', async () => {
        const dir = tmp({});
        try {
            const late = "(trap '' TERM; sleep 0.3; echo stale > late)";
            await Promise.all([
                assert.rejects(runCommand(late + ' & wait', dir, process.env, 75), /timed out/),
                assert.rejects(runCommand(late + ' >/dev/null 2>&1 & kill -TERM $$', dir, process.env, 10000), /failed \(SIGTERM\)/),
            ]);
            await new Promise(resolve => setTimeout(resolve, 400));
            assert.ok(!fs.existsSync(path.join(dir, 'late')));
        } finally { rm(dir); }
    });
});
