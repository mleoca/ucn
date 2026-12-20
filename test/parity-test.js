'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('fs');
const path = require('path');

const {
    CANONICAL_COMMANDS,
    PARAM_MAP,
    REVERSE_PARAM_MAP,
    FLAG_APPLICABILITY,
    BROAD_COMMANDS,
    FILE_LOCAL_COMMANDS,
    getCliCommandSet,
    getMcpCommandEnum,
    generateMcpParamSection,
    mcpParamProperties,
    normalizeParams,
    resolveCommand,
    suggestCommand,
    toCliName,
    toMcpName,
} = require('../core/registry');
const { execute } = require('../core/execute');
const { formatPublicJson, formatPublicText } = require('../core/output');
const { normalizeSurfaceGuidance } = require('./agent-public-surface-benchmark');
const { CLI_PATH, tmp, rm, idx, runCli, runInteractive, McpClient } = require('./helpers');
const { getProjectCachePath, clearProjectCache } = require('../core/cache');

const ROOT = path.join(__dirname, '..');
const EXPECTED_COMMANDS = [
    'show', 'find', 'usages', 'search', 'source', 'trace',
    'impact', 'tests', 'check', 'plan', 'repo', 'deps', 'api',
    'entrypoints', 'endpoints', 'deadcode', 'auditAsync', 'stacktrace',
];

function fixture() {
    return tmp({
        'src/service.js': [
            'export function helper(value) { return value + 1; }',
            'export function processData(value) { return helper(value); }',
            'export async function missingAwait() { helper(1); }',
            'function orphan() { return 0; }',
            "app.get('/items', processData);",
        ].join('\n'),
        'src/client.js': [
            "import { processData } from './service.js';",
            'export function run() { return processData(2); }',
        ].join('\n'),
        'test/service-check.js': [
            "import { processData } from '../src/service.js';",
            'test("processData", () => processData(1));',
        ].join('\n'),
    });
}

function assertClean(text, label) {
    assert.ok(text && text.trim(), `${label} should produce output`);
    assert.doesNotMatch(text, /^Unknown command:/m, `${label} must be registered`);
    assert.doesNotMatch(text, /^Error:/m, `${label} must execute cleanly`);
}

describe('v5 public command registry', () => {
    it('contains exactly the 18 task-oriented commands', () => {
        assert.deepStrictEqual(CANONICAL_COMMANDS, EXPECTED_COMMANDS);
        assert.deepStrictEqual([...getCliCommandSet()], EXPECTED_COMMANDS.map(toCliName));
        assert.deepStrictEqual(getMcpCommandEnum(), EXPECTED_COMMANDS.map(toMcpName));
    });

    it('has no legacy aliases and rejects retired command names', () => {
        for (const retired of ['about', 'context', 'blast', 'reverse-trace', 'affected-tests',
            'verify', 'fn', 'class', 'lines', 'toc', 'stats', 'doctor', 'expand']) {
            assert.strictEqual(resolveCommand(retired, 'cli'), null, retired);
        }
        assert.strictEqual(resolveCommand('audit-async', 'cli'), 'auditAsync');
        assert.strictEqual(resolveCommand('audit_async', 'mcp'), 'auditAsync');
    });

    it('offers only high-confidence corrections for misspelled commands', () => {
        assert.strictEqual(suggestCommand('shwo', 'cli'), 'show');
        assert.strictEqual(suggestCommand('audit_asnyc', 'mcp'), 'audit_async');
        assert.strictEqual(suggestCommand('src', 'cli'), null,
            'an unrelated missing path must not be reinterpreted as a command');
    });

    it('normalizes MCP spelling once', () => {
        assert.deepStrictEqual(normalizeParams({
            with_source: true,
            expand_unverified: true,
            project_dir: '/tmp/project',
        }), {
            withSource: true,
            expandUnverified: true,
            projectDir: '/tmp/project',
        });
    });

    it('classifies every public command and no retired command', () => {
        assert.deepStrictEqual(Object.keys(FLAG_APPLICABILITY).sort(), [...EXPECTED_COMMANDS].sort());
        for (const command of BROAD_COMMANDS) assert.ok(EXPECTED_COMMANDS.includes(command));
        for (const command of FILE_LOCAL_COMMANDS) assert.ok(EXPECTED_COMMANDS.includes(command));
    });

    it('puts the honest command contract in every machine-readable answer', () => {
        const document = JSON.parse(formatPublicJson('find', [], { name: 'missing' }));
        assert.strictEqual(document.meta.contract.question,
            'Which indexed definition or type does this name identify?');
        assert.strictEqual(document.meta.contract.decisionSafety, 'navigation');
        assert.ok(document.meta.contract.truth);
        assert.ok(document.meta.contract.next.length > 0);
    });
});

describe('fix #528: project discovery and targets across surfaces', () => {
    let dir;
    before(() => {
        dir = tmp({
            'package.json': '{}',
            'a.js': 'export function local() {}\nlocal();',
            'sub/b.js': 'export function inside() {}',
            'pack.min.js': 'function packed() {}',
        });
        fs.symlinkSync('a.js', path.join(dir, 'link.js'));
    });
    after(() => { clearProjectCache(dir); rm(dir); });

    it('CLI and MCP isolate discovery overrides from the default disk and memory caches', async () => {
        const mcp = new McpClient();
        const cache = getProjectCachePath(dir);
        const find = opts => mcp.callTool({ command: 'find', project_dir: dir, name: 'local', ...opts });
        try {
            await mcp.start();
            await mcp.initialize();
            assert.match((await find({ follow_symlinks: false })).text, /Found 1 match/);
            assert.ok(!fs.existsSync(cache));
            assert.match(runCli(dir, 'find', ['local'], ['--no-follow-symlinks']), /Found 1 match/);
            assert.ok(!fs.existsSync(cache));
            assert.match(runCli(dir, 'find', ['local']), /Found 2 match/);
            assert.match((await find()).text, /Found 2 match/);
            const warm = fs.readFileSync(cache, 'utf8');
            assert.match((await find({ follow_symlinks: false })).text, /Found 1 match/);
            assert.match(runCli(dir, 'find', ['local'], ['--no-follow-symlinks']), /Found 1 match/);
            assert.match(runCli(dir, 'repo', [], ['--sections=files', '--max-files=1']), /PROJECT: 1 files/);
            assert.strictEqual(fs.readFileSync(cache, 'utf8'), warm);
            const reused = spawnSync(process.execPath, [CLI_PATH, dir, 'find', 'local', '--verbose'], { encoding: 'utf8' });
            assert.match(reused.stderr, /Using cached index/);
            assert.match(reused.stdout, /Found 2 match/);
            assert.match((await find()).text, /Found 2 match/);
        } finally {
            mcp.stop();
        }
    });

    it('glob discovery honors symlink and file limits', () => {
        const glob = path.join(dir, '*.js');
        assert.match(runCli(glob, 'find', ['local'], ['--no-follow-symlinks']), /Found 1 match/);
        const limited = runCli(glob, 'find', ['local'], ['--max-files=1']);
        assert.match(limited, /Found 1 match/);
        assert.match(limited, /Index limited to 1 files/);
    });

    it('interactive commands restore session discovery options after overrides and rebuilds', () => {
        const files = 'repo --sections=files';
        const out = runInteractive(dir, [
            files, files, files + ' --max-files=1', files, 'rebuild', files,
        ], ['--no-follow-symlinks', '--include-bundled']);
        assert.deepStrictEqual([...out.matchAll(/PROJECT: (\d+) files/g)].map(m => Number(m[1])), [3, 3, 1, 3, 3]);
        assert.doesNotMatch(out, /Source changed|link\.js/);
        assert.match(out, /pack\.min\.js/);
        const limited = runInteractive(dir, [files, 'rebuild', files], ['--max-files=1']);
        assert.strictEqual((limited.match(/PROJECT: 1 files/g) || []).length, 2);
        assert.doesNotMatch(limited, /Source changed/);
    });

    it('interactive commands scope to the requested directory unless explicitly overridden', () => {
        const out = runInteractive(path.join(dir, 'sub'), ['repo --sections=files', 'repo --sections=files --in=a.js']);
        assert.strictEqual((out.match(/PROJECT: 1 files/g) || []).length, 2);
        assert.match(out, /sub\/b\.js/);
        assert.match(out, /a\.js/);
    });

    it('interactive impact and check without a target enter Git diff mode', () => {
        const out = runInteractive(dir, ['impact', 'check']);
        assert.match(out, /impact without a symbol requires git/);
        assert.match(out, /check without a symbol requires git/);
    });

    it('source accepts a separate file and range with the implicit project target', () => {
        const out = execFileSync(process.execPath,
            [CLI_PATH, 'source', 'a.js', '1-2'], { cwd: dir, encoding: 'utf8' });
        assert.strictEqual(out, runCli(dir, 'source', ['a.js', '1-2']));
    });
});

describe('fix #530: source range shorthand on every surface', () => {
    const mcp = new McpClient();
    let dir;
    before(async () => {
        dir = tmp({
            'package.json': '{}',
            'src/my module.js': 'export function task() {\n  return 42;\n}',
            'other.js': 'export function task() { return -1; }',
            'consumer.js': 'import { task } from "./src/my module.js";\nexport function runTask() { return task(); }',
        });
        await mcp.start();
        await mcp.initialize();
    });
    after(() => { mcp.stop(); clearProjectCache(dir); rm(dir); });

    it('extracts exactly the named rows and keeps named handles as symbol targets', async () => {
        const index = idx(dir);
        for (const [target, expected] of [
            ['src/my module.js:1', 'export function task() {'],
            ['src/my module.js:2-3', '  return 42;\n}'],
            ['src/my module.js 2-3', '  return 42;\n}'],
            ['src/my module.js:1:task', 'export function task() {\n  return 42;\n}'],
        ]) {
            const cli = runCli(dir, 'source', [target, '--raw']);
            assert.strictEqual(cli.trimEnd(), expected, target);
            const repl = runInteractive(dir, [`source ${target} --raw`]);
            assert.ok(repl.includes(`ucn> ${expected}\nucn>`), repl);
            const result = await mcp.callTool({ command: 'source', project_dir: dir, name: target, raw: true });
            assert.strictEqual(result.isError, false, result.text);
            assert.strictEqual(result.text.trimEnd(), expected, target);
            const params = { name: target, raw: true };
            const direct = execute(index, 'source', params);
            assert.ok(direct.ok, direct.error);
            assert.strictEqual(formatPublicText('source', direct.result, params, direct), expected);
        }
    });

    it('fix #540: a callee handle from show retrieves the full declaration on every surface', async () => {
        const handle = 'src/my module.js:1:task';
        const expected = 'export function task() {\n  return 42;\n}';
        const cli = runCli(dir, 'show', ['runTask'], ['--sections=callees']);
        assert.ok(cli.includes(handle), cli);
        assert.strictEqual(runCli(dir, 'source', [handle, '--raw']).trimEnd(), expected);
        const shown = await mcp.callTool({ command: 'show', project_dir: dir, name: 'runTask', sections: 'callees' });
        assert.ok(shown.text.includes(handle), shown.text);
        const source = await mcp.callTool({ command: 'source', project_dir: dir, name: handle, raw: true });
        assert.strictEqual(source.text.trimEnd(), expected);
        const repl = runInteractive(dir, ['ucn show runTask --sections=callees', `ucn source "${handle}" --raw`]);
        assert.ok(repl.includes(handle) && repl.includes(expected), repl);
    });

    it('keeps the path boundary for shorthand and refuses two different range targets', async () => {
        const outside = tmp({ 'other.js': 'const markerOutside = 1;' });
        try {
            const rejected = await mcp.callTool({ command: 'source', project_dir: dir,
                name: path.join(outside, 'other.js') + ':1' });
            assert.strictEqual(rejected.isError, true);
            assert.doesNotMatch(rejected.text, /markerOutside/);
            const name = 'src/my module.js:1';
            const conflict = await mcp.callTool({ command: 'source', project_dir: dir, file: 'other.js', name });
            assert.strictEqual(conflict.isError, true);
            assert.match(runCli(dir, 'source', [name, '--file=other.js']), /either a symbol target or a file range/);
        } finally { rm(outside); }
    });
});

describe('fix #545: explicit ./ paths use the selected subdirectory', () => {
    it('selects the local namesake and keeps root-relative handles and search literals intact', async () => {
        const dir = tmp({
            'package.json': '{}',
            'math.js': 'export function scale() { return 1; }',
            'src/math.js': 'export function scale() { return 2; }',
            'src/app.js': 'import { scale } from "./math.js";\nscale();',
        });
        const sub = path.join(dir, 'src');
        const mcp = new McpClient();
        try {
            const read = value => execFileSync(process.execPath, [CLI_PATH, 'source', value, '--raw'],
                { cwd: sub, encoding: 'utf8' });
            assert.match(read('./math.js:1-1'), /return 2/);
            assert.match(read('./math.js:1:scale'), /return 2/);
            assert.match(read('math.js:1:scale'), /return 1/);
            assert.match(read('src/math.js:1:scale'), /return 2/);
            assert.match(runCli(sub, 'deps', ['./math.js']), /graph for src\/math\.js/);
            assert.match(runCli(sub, 'search', ['./math.js']), /src\/app\.js/);
            const repl = runInteractive(sub, ['source ./math.js:1 --raw', 'deps ./math.js']);
            assert.match(repl, /return 2/);
            assert.match(repl, /graph for src\/math\.js/);
            await mcp.start();
            await mcp.initialize();
            const call = params => mcp.callTool({ project_dir: sub, ...params });
            assert.match((await call({ command: 'source', name: './math.js:1', raw: true })).text, /return 2/);
            assert.match((await call({ command: 'deps', file: './math.js' })).text, /graph for src\/math\.js/);
            assert.match((await call({ command: 'show', name: './math.js:1:scale' })).text, /src\/math\.js:1:scale/);
            assert.match((await call({ command: 'search', term: './math.js' })).text, /src\/app\.js/);
        } finally { mcp.stop(); clearProjectCache(dir); rm(dir); }
    });
});

describe('fix #788: a named handle keeps its complete indexed path', () => {
    const body = value => `export function work() { return "${value}"; }\n`;

    it('never promotes a suffix or a substring to a named definition, even under a broad filter', () => {
        const files = ['a/src/lib.js', 'b/src/lib.js', 'child/deep.js', 'src/part.jsx'];
        const dir = tmp(Object.fromEntries(files.map(file => [file, body(file)])));
        try {
            const index = idx(dir);
            const expected = files.map(file => file + ':1:work');
            for (const command of ['show', 'find', 'source', 'trace', 'impact', 'tests', 'check', 'plan', 'usages']) {
                const operation = command === 'plan' ? { renameTo: 'next' } : {};
                assert.ok(execute(index, command, { name: expected[0], ...operation }).ok, command);
                for (const file of ['src/lib.js', 'deep.js', 'src/part.js', 'lib.js', 'deleted.js']) {
                    const target = { name: file + ':1:work', ...operation };
                    const result = execute(index, command, target);
                    assert.strictEqual(result.ok, false, command + ' ' + file);
                    assert.match(result.error, /exact handle path/);
                    assert.deepStrictEqual(result.suggestedHandles, expected);
                    assert.strictEqual(execute(index, command, { ...target, file: 'src' }).ok, false);
                }
            }
            // Partial paths are still accepted for ordinary file requests.
            for (const [command, options] of [
                ['source', { name: 'deep.js:1' }],
                ['show', { name: 'deep.js:1' }],
                ['find', { name: 'work', file: 'deep.js' }],
                ['search', { term: 'src/lib.js:1:work' }],
            ]) assert.ok(execute(index, command, options).ok, command);
        } finally { rm(dir); }
    });

    it('checks a usages handle separately from the file containing the requested sites', () => {
        const dir = tmp({
            'lib.js': '// moved down one line\n' + body('target'),
            'src/lib.js': body('other'),
            'caller.js': "import { work } from './lib';\nwork();",
        });
        try {
            const index = idx(dir);
            const ask = line => execute(index, 'usages', { name: `lib.js:${line}:work`, file: 'caller.js' });
            assert.deepStrictEqual(ask(1).suggestedHandles, ['lib.js:2:work']);
            assert.deepStrictEqual(ask(2).result.map(row => row.relativePath), ['caller.js', 'caller.js']);
        } finally { rm(dir); }
    });

    it('never downgrades a vanished declaration to a fuzzy result or a leftover text match', () => {
        const dir = tmp({ 'lib.js': 'export function workV2() {}\nwork();\n' });
        try {
            const index = idx(dir);
            for (const command of ['find', 'usages']) {
                const stale = execute(index, command, { name: 'lib.js:1:work' });
                assert.strictEqual(stale.ok, false, command);
                assert.match(stale.error, /"work" not found/);
                const plain = execute(index, command, { name: 'work' });
                assert.ok(plain.ok && plain.result.length, command);
            }
        } finally { rm(dir); }
    });

    it('accepts a project root alias without admitting individual file aliases or outside reads',
        { skip: process.platform === 'win32' }, async () => {
            const dir = tmp({ 'package.json': '{}', 'src/lib.js': body('selected') });
            const outside = tmp({ 'src/remote.js': body('outside') });
            const mcp = new McpClient();
            try {
                const linked = path.join(outside, 'project link');
                const remote = path.join(outside, 'src/remote.js');
                const fileAlias = path.join(outside, 'src/lib.js');
                fs.symlinkSync(dir, linked, 'dir');
                fs.symlinkSync(path.join(dir, 'src/lib.js'), fileAlias);
                fs.symlinkSync(remote, path.join(dir, 'src/escape.js'));
                const index = idx(dir);
                await mcp.start();
                await mcp.initialize();
                const source = (file, filter) => mcp.callTool({
                    command: 'source', project_dir: dir, name: file + ':1:work', raw: true,
                    follow_symlinks: true, ...(filter && { file: 'src' }),
                });
                const selected = path.join(linked, 'src/lib.js');
                assert.ok(execute(index, 'source', { name: selected + ':1:work' }).ok);
                assert.strictEqual(execute(index, 'source', { name: fileAlias + ':1:work' }).ok, false);
                for (const filter of [false, true]) {
                    const ok = await source(selected, filter);
                    assert.strictEqual(ok.isError, false, ok.text);
                    assert.match(ok.text, /return "selected"/);
                    for (const file of [remote, fileAlias, 'src/escape.js']) {
                        const denied = await source(file, filter);
                        assert.strictEqual(denied.isError, true, denied.text);
                        assert.doesNotMatch(denied.text, /return "(selected|outside)"/);
                    }
                }
            } finally { mcp.stop(); clearProjectCache(dir); rm(outside); rm(dir); }
        });

    it('preserves copied handles across directories, then refuses a removed target across surfaces', async () => {
        const base = process.platform === 'win32' ? 'lib part.js' : 'lib:one part.js';
        const file = 'src/' + base;
        const handle = file + ':1:work';
        const dir = tmp({ 'package.json': '{}', [file]: body('selected'), ['child/' + file]: body('other') });
        const subdir = path.join(dir, 'src');
        const mcp = new McpClient();
        try {
            await mcp.start();
            await mcp.initialize();
            const source = name => mcp.callTool({ project_dir: subdir, command: 'source', name, raw: true });
            for (const name of [handle, './' + base + ':1:work', path.join(dir, handle)]) {
                const cli = execFileSync(process.execPath, [CLI_PATH, 'source', name, '--raw'], { cwd: subdir, encoding: 'utf8' });
                assert.match(cli, /return "selected"/);
                assert.match((await source(name)).text, /return "selected"/);
            }
            assert.match(runCli(dir, 'source', ['./' + handle], ['--raw']), /return "selected"/);
            fs.unlinkSync(path.join(dir, file));
            const stale = spawnSync(process.execPath, [CLI_PATH, dir, 'show', handle, '--json'], { encoding: 'utf8' });
            assert.strictEqual(stale.status, 1, stale.stdout);
            assert.deepStrictEqual(JSON.parse(stale.stdout).meta.suggestedHandles, ['child/' + handle]);
            for (const response of [
                await source(handle),
                await mcp.callTool({ project_dir: dir, command: 'plan', name: handle, rename_to: 'next' }),
            ]) {
                assert.strictEqual(response.isError, true, response.text);
                assert.ok(response.text.includes('child/' + handle), response.text);
                assert.doesNotMatch(response.text, /return "other"|CHANGES NEEDED/);
            }
            const session = runInteractive(subdir, [`source "${handle}" --raw`, `source "child/${handle}" --raw`]);
            assert.match(session, /exact handle path[\s\S]*return "other"/);
            assert.strictEqual(session.split('return "other"').length, 2);
        } finally { mcp.stop(); clearProjectCache(dir); rm(dir); }
    });
});

describe('fix #546: file filters preserve a handle across same-line namesakes', () => {
    it('keeps the pin in source, show and check, and refuses a conflicting file', async () => {
        const dir = tmp({
            'package.json': '{}',
            'lib/alpha.js': 'export function make() { return 1; }\nmake();\nmake();',
            'lib/beta.js': 'export function make() { return 2; }\nmake();',
        });
        const mcp = new McpClient();
        const name = 'lib/beta.js:1:make';
        try {
            await mcp.start();
            await mcp.initialize();
            for (const command of ['source', 'show', 'check']) {
                const cli = runCli(dir, command, [name], ['--file=lib']);
                assert.match(cli, /lib\/beta\.js/);
                assert.strictEqual(cli, runCli(dir, command, [name]));
                const ask = file => mcp.callTool({ command, project_dir: dir, name, file });
                const scoped = await ask('lib');
                assert.strictEqual(scoped.isError, false, scoped.text);
                assert.strictEqual(scoped.text, (await ask(undefined)).text);
                const conflict = await ask('lib/alpha.js');
                assert.strictEqual(conflict.isError, true, conflict.text);
                assert.match(conflict.text, /conflicts with handle/);
            }
            const result = runInteractive(dir, ['source lib/beta.js:1:make --file=lib --raw', 'show lib/beta.js:1 --file=lib']);
            assert.match(result, /return 2/);
            assert.match(result, /handle: lib\/beta\.js:1:make/);
        } finally { mcp.stop(); clearProjectCache(dir); rm(dir); }
    });
});

describe('single-router architecture', () => {
    const cliCode = fs.readFileSync(path.join(ROOT, 'cli', 'index.js'), 'utf8');
    const mcpCode = fs.readFileSync(path.join(ROOT, 'mcp', 'server.js'), 'utf8');
    const executeCode = fs.readFileSync(path.join(ROOT, 'core', 'execute.js'), 'utf8');
    const publicOutputCode = fs.readFileSync(path.join(ROOT, 'core', 'output', 'public.js'), 'utf8');

    it('CLI project, file, glob, and interactive modes share the public router', () => {
        assert.ok((cliCode.match(/buildPublicParams\(/g) || []).length >= 4);
        assert.match(cliCode, /function formatCliText\(/);
        assert.ok((cliCode.match(/formatCliText\(/g) || []).length >= 5);
        assert.doesNotMatch(cliCode, /switch\s*\(canonical\)/);
        assert.doesNotMatch(cliCode, /switch\s*\(command\)/);
    });

    it('MCP has one generic execution and presentation path', () => {
        assert.match(mcpCode, /execute\(index, canonicalCommand, ep\)/);
        assert.match(mcpCode, /formatPublicText\(/);
        assert.doesNotMatch(mcpCode, /switch\s*\(command\)/);
        assert.doesNotMatch(mcpCode, /case\s+['"]/);
    });

    it('every public command has an engine handler and formatter case', () => {
        for (const command of EXPECTED_COMMANDS) {
            assert.match(executeCode, new RegExp(`\\n\\s{4}${command}:\\s*\\(`), `${command} handler`);
            assert.match(publicOutputCode, new RegExp(`case '${command}'`), `${command} formatter`);
        }
    });

    it('the MCP schema and generated flag reference cover every accepted parameter', () => {
        const generated = generateMcpParamSection();
        const schema = mcpParamProperties();
        for (const [command, params] of Object.entries(FLAG_APPLICABILITY)) {
            assert.ok(generated.includes(`  ${toMcpName(command)}:`));
            for (const param of params) {
                const surface = REVERSE_PARAM_MAP[param] || param;
                assert.ok(generated.includes(surface), `${command}.${surface}`);
                assert.ok(schema[surface], `${surface} schema`);
            }
        }
        for (const snake of Object.keys(PARAM_MAP)) {
            if (snake === 'project_dir') continue;
            assert.ok(schema[snake], `${snake} schema`);
        }
        // The server writes its schema from the table: it declares no
        // parameter of its own beside the two transport fields.
        assert.match(mcpCode, /\.\.\.mcpParamProperties\(\)/);
        assert.doesNotMatch(mcpCode, /(?:stringParam|booleanParam|integerParam|numberParam)\(/);
    });
});

describe('18-command CLI/MCP/interactive parity', () => {
    let dir;
    let mcp;

    const cases = [
        { command: 'repo', cliArgs: [], cliFlags: [], mcp: {} },
        { command: 'show', cliArgs: ['processData'], cliFlags: [], mcp: { name: 'processData' } },
        { command: 'find', cliArgs: ['processData'], cliFlags: [], mcp: { name: 'processData' } },
        { command: 'usages', cliArgs: ['processData'], cliFlags: [], mcp: { name: 'processData' } },
        { command: 'search', cliArgs: ['processData'], cliFlags: ['--include-tests'], mcp: { term: 'processData', include_tests: true } },
        { command: 'source', cliArgs: ['processData'], cliFlags: ['--file=src/service.js'], mcp: { name: 'processData', file: 'src/service.js' } },
        { command: 'trace', cliArgs: ['processData'], cliFlags: ['--depth=1'], mcp: { name: 'processData', depth: 1 } },
        { command: 'impact', cliArgs: ['processData'], cliFlags: [], mcp: { name: 'processData' } },
        { command: 'tests', cliArgs: ['processData'], cliFlags: [], mcp: { name: 'processData' } },
        { command: 'check', cliArgs: ['processData'], cliFlags: [], mcp: { name: 'processData' } },
        { command: 'plan', cliArgs: ['processData'], cliFlags: ['--rename-to=processValue'], mcp: { name: 'processData', rename_to: 'processValue' } },
        { command: 'deps', cliArgs: ['src/service.js'], cliFlags: ['--depth=1'], mcp: { file: 'src/service.js', depth: 1 } },
        { command: 'api', cliArgs: ['src/service.js'], cliFlags: [], mcp: { file: 'src/service.js' } },
        { command: 'entrypoints', cliArgs: [], cliFlags: [], mcp: {} },
        { command: 'endpoints', cliArgs: [], cliFlags: [], mcp: {} },
        { command: 'deadcode', cliArgs: [], cliFlags: [], mcp: {} },
        { command: 'auditAsync', cliName: 'audit-async', mcpName: 'audit_async', cliArgs: [], cliFlags: [], mcp: {} },
        { command: 'stacktrace', cliArgs: ['at processData (src/service.js:2:1)'], cliFlags: [], mcp: { stack: 'at processData (src/service.js:2:1)' } },
    ];

    before(async () => {
        dir = fixture();
        mcp = new McpClient();
        await mcp.start();
        await mcp.initialize();
    });

    after(() => {
        if (mcp) mcp.stop();
        if (dir) rm(dir);
    });

    for (const spec of cases) {
        it(`${toCliName(spec.command)} executes through CLI, MCP, and interactive`, async () => {
            const cliName = spec.cliName || toCliName(spec.command);
            const mcpName = spec.mcpName || toMcpName(spec.command);
            const cli = runCli(dir, cliName, spec.cliArgs, spec.cliFlags);
            assertClean(cli, `CLI ${cliName}`);

            const interactiveLine = [cliName, ...spec.cliArgs, ...spec.cliFlags].join(' ');
            const interactive = runInteractive(dir, [interactiveLine]);
            assertClean(interactive, `interactive ${cliName}`);

            const result = await mcp.callTool({
                command: mcpName,
                project_dir: dir,
                ...spec.mcp,
            });
            assert.strictEqual(result.isError, false, result.text);
            assertClean(result.text, `MCP ${mcpName}`);
            assert.strictEqual(
                normalizeSurfaceGuidance(result.text.trimEnd()),
                normalizeSurfaceGuidance(cli.trimEnd()),
                `${cliName} engine facts must be byte-equivalent after native guidance normalization`,
            );
        });
    }

    it('MCP publishes one tool documenting exactly the public command set', async () => {
        const listed = await mcp.send('tools/list', {});
        assert.strictEqual(listed.result.tools.length, 1);
        const tool = listed.result.tools[0];
        assert.strictEqual(tool.name, 'ucn');
        const commandSchema = tool.inputSchema.properties.command;
        assert.strictEqual(commandSchema.type, 'string');
        assert.deepStrictEqual(commandSchema.enum, getMcpCommandEnum(),
            'MCP clients need a machine-readable v5 command vocabulary');
        for (const command of getMcpCommandEnum()) {
            assert.ok(commandSchema.description.includes(command),
                `command description should enumerate ${command}`);
        }
        assert.match(tool.description, /18 task-oriented commands/);
        assert.doesNotMatch(tool.description, /- about\b|- context\b|- blast\b/);
    });

    it('MCP rejects retired command names with directive migration guidance', async () => {
        const result = await mcp.callTool({
            command: 'toc', project_dir: dir,
        });
        assert.strictEqual(result.isError, true);
        assert.match(result.text, /command "repo" with sections="files"/);
    });

    it('CLI JSON uses one stable envelope for every public command', () => {
        for (const spec of cases.filter(c => c.command !== 'stacktrace')) {
            const text = runCli(dir, spec.cliName || toCliName(spec.command), spec.cliArgs,
                [...spec.cliFlags, '--json']);
            const parsed = JSON.parse(text);
            assert.strictEqual(parsed.meta.command, spec.cliName || toCliName(spec.command));
            if ((spec.cliName || toCliName(spec.command)) !== spec.command) {
                assert.strictEqual(parsed.meta.canonicalCommand, spec.command);
            }
            assert.ok(Object.hasOwn(parsed, 'data'));
        }
    });

    it('source accepts symbol and file-range forms', () => {
        assert.match(runCli(dir, 'source', ['processData'], ['--file=src/service.js']), /processData/);
        assert.match(runCli(dir, 'source', ['src/service.js:1-2']), /helper/);
    });

    it('CLI and interactive mode recover from command typos with one correction', () => {
        assert.match(runCli(dir, 'shwo', ['processData']), /Did you mean "show"\?/);
        assert.match(runInteractive(dir, ['shwo processData']), /Did you mean "show"\?/);
    });

    it('CLI and MCP expose the same explicit range and non-compact controls', async () => {
        const cliRange = runCli(dir, 'source', [], ['--file=src/service.js', '--range=1-2']);
        const mcpRange = await mcp.callTool({
            command: 'source', project_dir: dir, file: 'src/service.js', range: '1-2',
        });
        assert.strictEqual(mcpRange.isError, false, mcpRange.text);
        assert.strictEqual(
            normalizeSurfaceGuidance(mcpRange.text.trimEnd()),
            normalizeSurfaceGuidance(cliRange.trimEnd()),
        );

        const cliFull = runCli(dir, 'show', ['processData'], ['--no-compact']);
        const mcpFull = await mcp.callTool({
            command: 'show', project_dir: dir, name: 'processData', compact: false,
        });
        assert.strictEqual(mcpFull.isError, false, mcpFull.text);
        assert.strictEqual(
            normalizeSurfaceGuidance(mcpFull.text.trimEnd()),
            normalizeSurfaceGuidance(cliFull.trimEnd()),
        );
    });

    it('find uses one result cap and one explicit source control on every surface', async () => {
        const index = idx(dir);
        const execution = execute(index, 'find', {
            name: 'processData',
            exact: true,
            includeTests: true,
            limit: 1,
            withSource: true,
        });
        assert.ok(execution.ok, execution.error);
        assert.strictEqual(execution.result.length, 1);
        assert.match(execution.result[0].code, /function processData/);

        const cli = runCli(dir, 'find', ['processData'],
            ['--exact', '--include-tests', '--limit=1', '--with-source']);
        const mcpResult = await mcp.callTool({
            command: 'find',
            project_dir: dir,
            name: 'processData',
            exact: true,
            include_tests: true,
            limit: 1,
            with_source: true,
        });
        assert.strictEqual(mcpResult.isError, false, mcpResult.text);
        assert.strictEqual(
            normalizeSurfaceGuidance(mcpResult.text.trimEnd()),
            normalizeSurfaceGuidance(cli.trimEnd()),
        );
        assert.match(cli, /function processData/);

        const findFlags = generateMcpParamSection()
            .split('\n')
            .find(line => line.trimStart().startsWith('find:'));
        assert.match(findFlags, /\blimit\b/);
        assert.match(findFlags, /\bwith_source\b/);
        // The existing CLI --all lifts the defaults. Only limit sets a
        // numeric cap, even when both options are present.
        assert.match(findFlags, /\ball\b/);
        assert.doesNotMatch(findFlags, /\btop\b|\bdepth\b/);
    });

    it('CLI and MCP reject the same ambiguous command modes', async () => {
        const cli = runCli(dir, 'impact', ['processData'], ['--staged']);
        const mcpResult = await mcp.callTool({
            command: 'impact',
            project_dir: dir,
            name: 'processData',
            staged: true,
        });
        assert.match(cli, /accepts either a symbol target or Git diff scope/);
        assert.strictEqual(mcpResult.isError, true);
        assert.match(mcpResult.text, /accepts either a symbol target or Git diff scope/);
    });

    it('tests recognizes conventional test directories for JavaScript', () => {
        const result = execute(idx(dir), 'tests', { name: 'processData' });
        assert.ok(result.ok, result.error);
        assert.ok(result.result.some(item => item.file === 'test/service-check.js'));
    });
});

describe('tiered evidence survives composition', () => {
    it('show retains ACCOUNT/CONTRACT metadata when selecting one direction', () => {
        const dir = fixture();
        try {
            const index = idx(dir);
            const execution = execute(index, 'show', {
                name: 'processData',
                sections: 'callers',
                includeTests: true,
            });
            assert.ok(execution.ok, execution.error);
            assert.ok(execution.result.context.meta.account);
            const text = formatPublicText('show', execution.result, {
                name: 'processData', sections: 'callers', includeTests: true,
            }, execution);
            assert.match(text, /ACCOUNT:/);
            assert.match(text, /CONTRACT:/);
        } finally { rm(dir); }
    });

    it('invalid section, direction, and trace target combinations fail clearly', () => {
        const dir = fixture();
        try {
            const index = idx(dir);
            assert.match(execute(index, 'show', { name: 'processData', sections: 'bogus' }).error,
                /Invalid show sections "bogus"\. Valid: summary, callers, callees/);
            assert.match(execute(index, 'trace', { name: 'processData', direction: 'sideways' }).error,
                /Invalid trace direction "sideways"\. Valid: callees, callers\./);
            assert.match(execute(index, 'trace', { name: 'processData', to: 'entrypoints' }).error,
                /requires --direction=callers/);
        } finally { rm(dir); }
    });
});

describe('fix #820: plans follow source order after all passes', () => {
    it('puts imports ahead of calls in every file, including the defining file in path order', () => {
        const client = "import { work } from './middle';\nwork(1);\nwork(2);";
        const dir = tmp({
            'z.js': client,
            'middle.js': 'export function work(value) { return value; }',
            'B.js': client,
            'a.js': client,
        });
        try {
            const params = { name: 'work', renameTo: 'serve' };
            const response = execute(idx(dir), 'plan', params);
            assert.ok(response.ok, response.error);
            const json = JSON.parse(formatPublicJson('plan', response.result, params, response));
            const positions = json.data.changes.map(c => c.file + ':' + c.line);
            assert.deepStrictEqual(positions, [
                'B.js:1', 'B.js:2', 'B.js:3', 'a.js:1', 'a.js:2', 'a.js:3',
                'middle.js:1', 'z.js:1', 'z.js:2', 'z.js:3',
            ]);
            const text = formatPublicText('plan', response.result, params, response);
            const lines = text.split('BY FILE:')[1].split('\n');
            let file;
            const sites = [];
            for (const line of lines) {
                if (line.includes('.js (')) file = line.split(' ')[0];
                const site = line.match(/^  :(\d+) /);
                if (site) sites.push(file + ':' + site[1]);
            }
            assert.deepStrictEqual(sites, positions);
        } finally { rm(dir); }
    });
});

describe('rule 11: no locale-dependent ordering in shipped code', () => {
    // Output ordering is a public contract (byte-identical across runs and
    // machines). localeCompare depends on the host ICU locale, so no shipped
    // source may call it — codeUnitCompare (core/shared.js) or an inlined
    // code-unit comparison is the only accepted ordering primitive.
    it('no .localeCompare( call sites in core/cli/mcp/languages', () => {
        const roots = ['core', 'cli', 'mcp', 'languages'];
        const offenders = [];
        const walk = (dir) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    if (entry.name === 'node_modules') continue;
                    walk(full);
                } else if (entry.name.endsWith('.js')) {
                    const source = fs.readFileSync(full, 'utf8');
                    if (source.includes('.localeCompare(')) offenders.push(full);
                }
            }
        };
        for (const root of roots) walk(path.join(__dirname, '..', root));
        assert.deepStrictEqual(offenders, [],
            'use codeUnitCompare (core/shared.js) instead of localeCompare');
    });
});
