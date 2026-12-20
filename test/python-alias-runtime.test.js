'use strict';

require('./helpers/fixture-git').useFixtureGit();
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { tmp, rm, idx, CLI_PATH, TIMEOUT_MS } = require('./helpers');
const { execute } = require('../core/execute');
const { materialize, writeFiles } = require('../eval/run-check-matrix');

// Keep both typing signatures intact. Only the implementation gains a
// required argument, so the two imports still succeed before the calls fail.
const implementation = 'pkg/over.py:12:f_over';
const base = {
    'pkg/__init__.py': '',
    'pkg/over.py': [
        'from typing import overload', '', '',
        '@overload', 'def f_over(x: int) -> int: ...', '', '',
        '@overload', 'def f_over(x: str) -> str: ...', '', '',
        'def f_over(x):', '    return x', '',
    ].join('\n'),
    'pkg/service.py': 'from pkg.over import f_over as _convert\n\n\ndef handle(value):\n    return _convert(value)\n',
    'tests/__init__.py': '',
    'tests/test_over.py': 'from pkg.over import f_over as convert\n\n\ndef test_convert_int():\n    assert convert(1) == 1\n',
};
const after = { 'pkg/over.py': base['pkg/over.py'].replace('def f_over(x):', 'def f_over(x, required):') };
const sites = [['pkg/service.py', 5], ['tests/test_over.py', 5]];
const locations = rows => rows.map(row => [row.file, row.line]);

// runCli combines the two streams and discards the exit status. Both the
// machine-readable evidence and the exit code matter to a pre-commit hook.
function cli(dir, expected, ...args) {
    const result = spawnSync(process.execPath, [CLI_PATH, dir, ...args, '--json'],
        { encoding: 'utf8', timeout: TIMEOUT_MS });
    assert.ifError(result.error);
    assert.strictEqual(result.status, expected, `${args.join(' ')}\n${result.stderr}${result.stdout}`);
    return JSON.parse(result.stdout).data;
}

describe('fix #1038: Python callers imported under aliases across @overload signatures', () => {
    it('Python accepts both callers before the edit and rejects each call afterwards', t => {
        const python = process.env.PYTHON || 'python3';
        if (spawnSync(python, ['--version']).error) { t.skip('Python runtime unavailable'); return; }
        const dir = tmp(base);
        try {
            const run = script => spawnSync(python, ['-I', '-S', '-B', '-c',
                'import sys; sys.path.insert(0, ""); ' + script],
            { cwd: dir, encoding: 'utf8', timeout: TIMEOUT_MS });
            const scripts = [
                'from pkg.service import handle; assert handle(1) == 1',
                'from tests.test_over import test_convert_int; test_convert_int()',
            ];
            for (const script of scripts) {
                const good = run(script);
                assert.strictEqual(good.status, 0, good.stderr);
            }
            writeFiles(dir, after);
            for (const script of scripts) {
                const bad = run(script);
                assert.strictEqual(bad.status, 1, bad.stderr);
                assert.match(bad.stderr, /TypeError: f_over\(\).*missing.*'required'/);
            }
        } finally { rm(dir); }
    });

    it('shows both confirmed aliases and finds the test invocation before editing', () => {
        const dir = tmp(base);
        try {
            const { context } = cli(dir, 0, 'show', implementation, '--sections=callers');
            assert.deepStrictEqual(locations(context.callers), sites);
            assert.deepStrictEqual(context.callers.map(c => c.calledAs), ['_convert', 'convert']);
            assert.strictEqual(context.meta.account.conserved, true);
            assert.strictEqual(context.meta.account.beyondText.count, 2);
            const impact = cli(dir, 0, 'impact', implementation);
            assert.deepStrictEqual(locations(impact.byFile.flatMap(group => group.sites)), sites);
            const trace = cli(dir, 0, 'trace', implementation, '--direction=callers');
            assert.deepStrictEqual(trace.tree.children.map(child => [child.file, ...child.callLines]), sites);
            const tests = cli(dir, 0, 'tests', implementation);
            assert.ok(tests.some(file => file.file === 'tests/test_over.py' && file.matches.some(
                row => row.line === 5 && row.matchType === 'call' && row.evidenceTier === 'confirmed')));
        } finally { rm(dir); }
    });

    it('checks both calls against the pinned implementation before and after the edit', () => {
        const dir = tmp(base);
        try {
            assert.deepStrictEqual(locations(cli(dir, 0, 'check', implementation).validDetails), sites);
            writeFiles(dir, after);
            assert.deepStrictEqual(locations(cli(dir, 1, 'check', implementation).mismatchDetails), sites);
        } finally { rm(dir); }
    });

    for (const staged of [false, true]) {
        it(`blocks the ${staged ? 'staged' : 'worktree'} diff at both alias sites`, () => {
            const dir = materialize({ base });
            try {
                writeFiles(dir, after);
                if (staged) {
                    execFileSync('git', ['update-index', '--', 'pkg/over.py'], { cwd: dir });
                    // A clean live implementation must not hide a broken index.
                    writeFiles(dir, { 'pkg/over.py': base['pkg/over.py'] });
                }
                const result = cli(dir, 1, 'check', ...(staged ? ['--staged'] : []));
                assert.strictEqual(result.staged, staged);
                assert.strictEqual(result.trust.status, 'BLOCKED');
                const change = result.changed.find(item => item.file === 'pkg/over.py' && item.line === 12);
                assert.strictEqual(change.verdict, 'blocked');
                assert.strictEqual(change.signatureMismatches, 2);
                assert.deepStrictEqual(locations(change.mismatches), sites);
            } finally { rm(dir); }
        });
    }
});

describe('fix #1041: Python registry eviction and member deletion', () => {
    for (const [target, stable] of [
        ['m["api"]', true],
        ['(m["api"])', true],
        ['m["api"], m["other"]', true],
        ['(m["api"], m["other"])', true],
        ['[m["api"], (m["other"])]', true],
        ['m["api"].send', false],
        ['m["api"].__dict__["send"]', false],
    ]) it('del ' + target, () => {
        const dir = tmp({
            'api.py': 'def send(n): return n\n',
            'other.py': 'def send(n): return 42\n',
            'client.py': 'from sys import modules as m\nimport api, other\ndel ' + target +
                '\nfrom api import send as deliver\ndef run(): return deliver(1)\n',
        });
        try {
            const index = idx(dir);
            const incoming = execute(index, 'show', { name: 'api.py:1:send' }).result.context;
            const outgoing = execute(index, 'show', { name: 'run' }).result.context;
            assert.strictEqual(incoming.callers.some(row => row.callerName === 'run'), stable);
            assert.strictEqual(incoming.unverifiedCallers.some(row => row.callerName === 'run'), !stable);
            assert.strictEqual(outgoing.callees.some(row => row.relativePath === 'api.py'), stable);
        } finally { rm(dir); }
    });
});

describe('fix #1038: Python namespace writes before an aliased import', () => {
    const table = 'import sys\nsys.modules["api"]';
    const globals = 'from api import send as fn\nfn.__globals__';
    const relay = 'from facade import relay\nrelay.__globals__';
    for (const [label, where, body, stable] of [
        ['writer with no direct import', 'writer', table + '.send = replacement'],
        ['writer through a registry dictionary', 'writer', table + '.__dict__["send"] = replacement'],
        ['reader through a registry alias', 'client', 'from sys import modules as m\nsetattr(m["api"], "send", replacement)'],
        ['reader replacing the whole module', 'client', 'import other\n' + table + ' = other'],
        ['reader replacing another module', 'client', 'import sys\nsys.modules["other"] = api', true],
        ['registry keyword update', 'client', 'import sys, other\nsys.modules.update(api=other)'],
        ['registry mapping update', 'writer', 'from sys import modules as m\nimport other\nm.update({"api": other})'],
        ['registry item setter', 'writer', 'import sys, other\nsys.modules.__setitem__("api", other)'],
        ['other registry keys', 'client', 'import sys\nsys.modules.update({"misc": api}, aux=api)\nsys.modules.__setitem__("other", api)', true],
        ['other dictionary', 'client', 'import sys, other\ntable = sys.modules.copy()\ntable.update(api=other)', true],
        ['provider using its own registry key', 'api', 'import sys\nsys.modules[__name__].send = replacement'],
        ['provider using its own globals', 'api', 'send.__globals__["send"] = replacement'],
        ['imported function globals', 'writer', globals + '["send"] = replacement'],
        ['qualified function globals', 'client', 'api.send.__globals__.update(send=replacement)'],
        ['re-exported function globals', 'client', relay + '["send"] = replacement'],
        ['re-exported globals with a different key', 'client', relay + '["other"] = replacement', true],
        ['renamed twice through the same module', 'writer', 'import facade\nfacade.again.__globals__["send"] = replacement'],
        ['re-export from another module', 'client', 'import facade\nfacade.alt.__globals__["send"] = replacement', true],
        ['cycle has no path to this provider', 'client', 'import loop\nloop.second.__globals__["send"] = replacement', true],
        ['unrelated key', 'writer', table + '.__dict__["other"] = replacement', true],
        ['reading registry and globals', 'writer', table + '.__dict__["send"]\n' + globals + '.get("send")', true],
        ['writer in another program', 'independent', table + '.send = replacement', true],
    ]) it(label, () => {
        const change = file => where === file ? 'from other import replacement\n' + body + '\n' : '';
        const dir = tmp({
            'api.py': 'def send(n): return n\n' + change('api'),
            'other.py': 'def replacement(n): return 42\nsend = replacement\n',
            'facade.py': 'from api import send as relay\nfrom other import replacement as alt\nfrom middle import next_fn as again\n',
            'middle.py': 'from facade import relay as next_fn\n',
            // __getattr__ supplies the first lookup while this module is loading.
            'loop.py': 'def __getattr__(name): return lambda n: n\nfrom loop import first as second\nfrom loop import second as first\n',
            'writer.py': change('writer'),
            'independent.py': 'import api\n' + change('independent'),
            'client.py': 'import api\nimport writer\n' + change('client') +
                'from api import send as deliver\ndef run(): return deliver(1)\n',
        });
        try {
            const index = idx(dir);
            const show = name => {
                const response = execute(index, 'show', { name });
                assert.ok(response.ok, response.error);
                return response.result.context;
            };
            const incoming = show('api.py:1:send'), outgoing = show('run');
            assert.strictEqual(incoming.meta.account.conserved, true);
            assert.strictEqual(outgoing.meta.calleeAccount.conserved, true);
            assert.strictEqual(incoming.callers.some(row => row.callerName === 'run'), !!stable);
            assert.strictEqual(outgoing.callees.some(row => row.relativePath === 'api.py'), !!stable);
            if (!stable) assert.ok(incoming.unverifiedCallers.some(row => row.callerName === 'run'));
        } finally { rm(dir); }
    });
});
