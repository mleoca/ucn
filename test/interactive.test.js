/**
 * UCN Interactive Mode Tests
 *
 * Tests for the --interactive CLI mode.
 * Extracted from parser.test.js lines 13262-13360 (Fix #100).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const { CLI_PATH, PROJECT_DIR, FIXTURES_PATH, tmp, rm, runInteractive } = require('./helpers');
const { CANONICAL_COMMANDS, toCliName } = require('../core/registry');
const {
    getProjectCacheDir,
    getProjectCachePath,
    getLegacyProjectCacheDir,
    clearProjectCache,
} = require('../core/cache');

function helpListsCommand(help, command) {
    const escaped = command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^\\s{2}${escaped}(?:\\s|<)`, 'm').test(help);
}

describe('Interactive Mode', () => {
    it('--clear-cache clears legacy and per-user state before rebuilding', () => {
        const dir = tmp({
            'package.json': '{"name":"interactive-cache"}',
            'index.js': 'function main() { return 1; }',
        });
        try {
            const cacheDir = getProjectCacheDir(dir);
            fs.mkdirSync(cacheDir, { recursive: true });
            fs.writeFileSync(path.join(cacheDir, 'obsolete'), 'old');
            const legacyDir = getLegacyProjectCacheDir(dir);
            fs.mkdirSync(legacyDir, { recursive: true });
            fs.writeFileSync(path.join(legacyDir, 'obsolete'), 'old');

            runInteractive(dir, ['repo'], ['--clear-cache']);

            assert.ok(fs.existsSync(getProjectCachePath(dir)),
                'interactive mode should persist the rebuilt per-user cache');
            assert.ok(!fs.existsSync(path.join(cacheDir, 'obsolete')),
                'old per-user cache contents should be removed');
            assert.ok(!fs.existsSync(legacyDir),
                'legacy project cache should be removed');
        } finally {
            clearProjectCache(dir);
            rm(dir);
        }
    });

    it('supports all commands without errors', () => {
        const commands = [
            'deadcode',
            'show processData --sections=related',
            'show processData --sections=example',
            'check processData',
            'source processData',
        ];

        const input = commands.join('\n') + '\nquit\n';

        // This checks interactive command routing, so use the compact fixture
        // instead of making a parallel test process cold-index the full repo.
        const result = execFileSync('node', [
            CLI_PATH,
            '--interactive',
            path.join(FIXTURES_PATH, 'javascript'),
        ], {
            input,
            encoding: 'utf-8',
            cwd: PROJECT_DIR,
            timeout: 30000,
            stdio: ['pipe', 'pipe', 'pipe']
        });

        assert.ok(!result.includes('Unknown command: deadcode'), 'deadcode should be recognized in interactive mode');
        assert.ok(!result.includes('Unknown command: show'), 'show should be recognized in interactive mode');
        assert.ok(!result.includes('Unknown command: check'), 'check should be recognized in interactive mode');
        assert.ok(!result.includes('Unknown command: source'), 'source should be recognized in interactive mode');
    });

    it('help lists all commands', () => {
        const result = execFileSync('node', [
            CLI_PATH,
            '--interactive',
            path.join(FIXTURES_PATH, 'javascript'),
        ], {
            input: 'help\nquit\n',
            encoding: 'utf-8',
            cwd: PROJECT_DIR,
            timeout: 30000,
            stdio: ['pipe', 'pipe', 'pipe']
        });

        for (const canonical of CANONICAL_COMMANDS) {
            const cmd = toCliName(canonical);
            assert.ok(helpListsCommand(result, cmd), `Interactive help should list "${cmd}"`);
        }
    });

    it('one-shot help lists every registered command', () => {
        const result = execFileSync('node', [CLI_PATH, '--help'], {
            encoding: 'utf-8',
            cwd: PROJECT_DIR,
            timeout: 30000,
            stdio: ['ignore', 'pipe', 'pipe']
        });

        for (const canonical of CANONICAL_COMMANDS) {
            const cmd = toCliName(canonical);
            assert.ok(helpListsCommand(result, cmd), `CLI help should list "${cmd}"`);
        }
    });

    it('supports unified source, deps, and api commands', () => {
        const commands = [
            'source processData',
            'source Service',
            'source main.js:1-3',
            'deps main.js',
            'api main.js',
        ];

        const input = commands.join('\n') + '\nquit\n';
        const result = execFileSync('node', [
            CLI_PATH,
            '--interactive',
            path.join(FIXTURES_PATH, 'javascript'),
        ], {
            input,
            encoding: 'utf-8',
            cwd: PROJECT_DIR,
            timeout: 30000,
            stdio: ['pipe', 'pipe', 'pipe']
        });

        assert.ok(!result.includes('Unknown command: source'), 'source should be recognized');
        assert.ok(!result.includes('Unknown command: deps'), 'deps should be recognized');
        assert.ok(!result.includes('Unknown command: api'), 'api should be recognized');
        assert.ok(result.includes('processData'), 'source should output processData');
        assert.ok(result.includes('Service'), 'source should output Service');
    });

    it('parses flags per-command (not frozen)', () => {
        const commands = [
            'find processData --exact',
            'find process',
        ];

        const input = commands.join('\n') + '\nquit\n';
        const result = execFileSync('node', [
            CLI_PATH,
            '--interactive',
            path.join(FIXTURES_PATH, 'javascript'),
        ], {
            input,
            encoding: 'utf-8',
            cwd: PROJECT_DIR,
            timeout: 60000,
            stdio: ['pipe', 'pipe', 'pipe']
        });

        assert.ok(!result.includes('Error'), 'Neither find should error');
        assert.ok(result.includes('processData'), 'First find should include processData');
    });

    // MED-2 (Round 5): the unified stats projection must not crash with
    // "Invalid --top value: must be a positive integer (got 0)". Previously
    // parseFlags defaulted top to 0 and the dispatch handler passed that
    // straight through to the executor, which rejected it.
    it('MED-2: repo stats projection succeeds in interactive mode', () => {
        const result = execFileSync('node', [
            CLI_PATH,
            '--interactive',
            path.join(FIXTURES_PATH, 'javascript'),
        ], {
            input: 'repo --sections=stats\nquit\n',
            encoding: 'utf-8',
            cwd: PROJECT_DIR,
            timeout: 60000,
            stdio: ['pipe', 'pipe', 'pipe']
        });
        assert.ok(!result.includes('Invalid --top'),
            `repo stats should not produce 'Invalid --top' error, got: ${result.slice(0, 500)}`);
        assert.ok(result.includes('PROJECT STATISTICS'),
            `stats should print the standard header, got: ${result.slice(0, 500)}`);
    });

    // MED-3 (Round 5): bad --top value should be rejected in interactive mode
    // (matching CLI behaviour) instead of being silently coerced to falsy.
    it('MED-3: interactive rejects --top=abc with helpful error', () => {
        const result = execFileSync('node', [
            CLI_PATH,
            '--interactive',
            path.join(FIXTURES_PATH, 'javascript'),
        ], {
            input: 'show processData --top=abc\nquit\n',
            encoding: 'utf-8',
            cwd: PROJECT_DIR,
            timeout: 60000,
            stdio: ['pipe', 'pipe', 'pipe']
        });
        assert.ok(result.includes('Invalid --top'),
            `interactive should reject --top=abc, got: ${result.slice(0, 500)}`);
    });

    // MED-5 (Round 5): --limit=0 must be rejected, not treated as "no limit".
    it('MED-5: interactive rejects --limit=0', () => {
        const result = execFileSync('node', [
            CLI_PATH,
            '--interactive',
            path.join(FIXTURES_PATH, 'javascript'),
        ], {
            input: 'find processData --limit=0\nquit\n',
            encoding: 'utf-8',
            cwd: PROJECT_DIR,
            timeout: 60000,
            stdio: ['pipe', 'pipe', 'pipe']
        });
        assert.ok(result.includes('Invalid --limit'),
            `interactive should reject --limit=0, got: ${result.slice(0, 500)}`);
    });
});

describe('fix #548: interactive session options and targets', () => {
    const start = (...args) => spawnSync(process.execPath, [CLI_PATH, '-i', ...args], {
        input: 'quit\n', encoding: 'utf8', timeout: 30000,
    });

    it('refuses missing targets, globs and extra positionals before indexing', () => {
        const dir = tmp({ 'a.js': 'function sample() {}' });
        try {
            for (const [args, reason] of [
                [[path.join(dir, 'missing')], /not found/],
                [[path.join(dir, '*.js')], /one-shot command for a glob/],
                [[dir, 'repo'], /Enter commands at the prompt/],
            ]) {
                const result = start(...args);
                assert.strictEqual(result.status, 2, result.stderr);
                assert.match(result.stderr, reason);
                assert.doesNotMatch(result.stdout, /Building index|ucn>/);
            }
        } finally { rm(dir); }
    });

    it('refuses command flags at startup and keeps the CLI JSON error envelope', () => {
        const dir = tmp({ 'a.js': 'function sample() {}' });
        try {
            const text = start(dir, '--file=a.js', '--not', 'test', '--lines', '--no-compact');
            assert.strictEqual(text.status, 2);
            assert.match(text.stderr, /--file, --not, --lines, --no-compact.*interactive prompt/);
            assert.doesNotMatch(text.stdout, /Building index/);
            const json = start(dir, '--json=true');
            assert.strictEqual(json.status, 1);
            const error = JSON.parse(json.stdout);
            assert.strictEqual(error.meta.ok, false);
            assert.match(error.error, /--json requires a one-shot command/);
        } finally { rm(dir); }
    });

    it('uses the session output budget unless a query overrides it', () => {
        const dir = tmp({ 'a.js': 'function sample() { return 1; }' });
        try {
            const out = runInteractive(dir, [
                'find sample', 'find sample --max-chars 1000', 'find sample',
                'source sample --raw', 'find sample --lines',
            ], ['--max-chars=90', '--json=false', '--no-cache']);
            assert.strictEqual((out.match(/OUTPUT TRUNCATED/g) || []).length, 2, out);
            assert.strictEqual((out.match(/a\.js:1:sample /g) || []).length, 1, out);
            assert.match(out, /function sample\(\) \{ return 1; \}/);
            assert.match(out, /a\.js:1:sample\(\)/);
        } finally { rm(dir); }
    });

    it('honors --verbose on initial builds and rebuilds, keeping diagnostics on stderr', () => {
        const dir = tmp({ 'a.js': 'function sample() {}' });
        try {
            const result = spawnSync(process.execPath, [CLI_PATH, dir, '-i', '--verbose', '--no-cache'], {
                input: 'rebuild\nquit\n', encoding: 'utf8', timeout: 30000,
            });
            assert.strictEqual(result.status, 0, result.stderr);
            assert.strictEqual((result.stderr.match(/Index complete:/g) || []).length, 2, result.stderr);
            assert.doesNotMatch(result.stdout, /Index complete:/);
        } finally { rm(dir); }
    });

    it('defaults to the target file, resolves ./ from its directory and follows copied handles', () => {
        const dir = tmp({
            'package.json': '{}',
            'entry.js': 'function work() { return 1; }',
            'src/entry.js': 'function work() { return 2; }',
            'src/other.js': 'function work() { return 3; }',
        });
        try {
            const out = runInteractive(path.join(dir, 'src', 'entry.js'), [
                'show work --sections=summary', 'source 1 --raw', 'source ./other.js:1 --raw',
                'source entry.js:1:work --raw', 'find work --file=./other.js --lines', 'deps --cycles',
                'source 1 --range=2', 'find work --file=',
            ], ['--no-cache']);
            assert.match(out, /handle: src\/entry\.js:1:work/);
            assert.match(out, /return 2;[\s\S]*return 3;[\s\S]*return 1;/);
            assert.match(out, /src\/other\.js:1:work\(\)/);
            assert.match(out, /Circular dependencies/);
            assert.match(out, /Conflicting source ranges/);
            assert.match(out, /non-empty value for --file/);
        } finally { rm(dir); }
    });

    it('accepts help and version aliases without running the requested query or leaving the session', () => {
        const dir = tmp({ 'a.js': 'function sample() {}' });
        try {
            const out = runInteractive(dir, [
                'ucn --help', 'find sample -h', 'ucn -v', 'find sample --version', 'find sample --lines',
            ], ['--no-cache']);
            assert.match(out, /Session defaults/);
            assert.match(out, /Accepted flags by command/);
            assert.strictEqual(out.split(require('../package.json').version).length - 1, 2);
            assert.doesNotMatch(out, /Unknown command|Found 1 match/);
            assert.match(out, /a\.js:1:sample\(\)/);
        } finally { rm(dir); }
    });
});

// Wait for each prompt before editing the project. Piping the whole
// session at once would race its initial index build.
async function interactiveSteps(target, steps) {
    const child = spawn(process.execPath, [CLI_PATH, '--interactive', target], { timeout: 60000 });
    const responses = [];
    try {
        let pending = '';
        child.stdout.setEncoding('utf8');
        for await (const chunk of child.stdout) {
            pending += chunk;
            if (!pending.endsWith('ucn> ')) continue;
            responses.push(pending);
            pending = '';
            const step = steps[responses.length - 1];
            if (step) {
                step[1]?.();
                child.stdin.write(step[0] + '\n');
            } else child.stdin.end('quit\n');
        }
        assert.strictEqual(responses.length, steps.length + 1, responses.join(''));
        return responses;
    } finally {
        if (child.exitCode == null) child.kill();
    }
}

describe('fix #770: re-resolve project roots in an open file session', () => {
    it('keeps the selected file across nested project creation, edits and removal', async () => {
        const dir = tmp({
            'package.json': '{}',
            'lib.js': 'function work() { return "outer"; }',
            'src/lib.js': 'function work() { return "selected"; }',
            'src/src/lib.js': 'function work() { return "inner"; }',
        });
        const target = path.join(dir, 'src/lib.js');
        const marker = path.join(dir, 'src/Makefile');
        const create = () => fs.writeFileSync(marker, '');
        const remove = () => fs.unlinkSync(marker);
        const steps = [
            ['find work --lines'],
            // A Makefile can change the root without changing any source.
            ['find work --lines', create],
            ['source 1 --raw', () => fs.writeFileSync(target, 'function work() { return "edited"; }')],
            ['find work --lines', remove],
            ['source 1 --raw'],
            ['rebuild', create],
            ['source 1 --raw'],
            ['rebuild', remove],
            ['source 1 --raw'],
        ];
        try {
            const responses = await interactiveSteps(target, steps);
            assert.match(responses[1], /^src\/lib\.js:1:work/m);
            assert.match(responses[2], /^lib\.js:1:work/m);
            assert.match(responses[4], /^src\/lib\.js:1:work/m);
            assert.match(responses[6], /Index ready: 2 files/);
            assert.match(responses[8], /Index ready: 3 files/);
            for (const i of [3, 5, 7, 9]) assert.match(responses[i], /return "edited"/);
            assert.doesNotMatch(responses.join(''), /return "(inner|outer)"/);
        } finally {
            rm(dir);
        }
    });
});

describe('fix #787: a selected file cannot silently become a suffix match', () => {
    it('refuses a deleted or excluded file, permits explicit targets and resumes on restoration', async () => {
        const dir = tmp({
            'package.json': '{}',
            'src/entry.js': 'function work() { return "selected"; }',
            'child/src/entry.js': 'function work() { return "different"; }',
        });
        const target = path.join(dir, 'src/entry.js');
        const config = path.join(dir, '.ucn.json');
        try {
            const [, first, range, symbol, listing, alternate, restored, excluded, explicit, included] =
                await interactiveSteps(target, [
                    ['source 1 --raw'],
                    ['source 1 --raw', () => fs.unlinkSync(target)],
                    ['source work --raw'],
                    ['find work --lines'],
                    ['source child/src/entry.js:1:work --raw'],
                    ['source work --raw', () => fs.writeFileSync(target, 'function work() { return "restored"; }')],
                    ['source 1 --raw', () => fs.writeFileSync(config, '{"exclude":["src/entry.js"]}')],
                    ['source work --raw --file=child/src/entry.js'],
                    ['source 1 --raw', () => fs.unlinkSync(config)],
                ]);
            assert.match(first, /return "selected"/);
            for (const response of [range, symbol, listing, excluded]) {
                assert.match(response, /not found|not indexed|No files matched/i);
                assert.doesNotMatch(response, /return "different"|child\/src\/entry\.js:1:work/);
            }
            for (const response of [alternate, explicit]) assert.match(response, /return "different"/);
            for (const response of [restored, included]) assert.match(response, /return "restored"/);
        } finally { rm(dir); }
    });
});

describe('fix #554: drain piped output before exiting', () => {
    it('preserves long JSON errors on stdout and diagnostics on stderr', () => {
        const flag = '--unknown-' + 'x'.repeat(16000);
        const result = spawnSync(process.execPath, [CLI_PATH, 'find', 'sample', '--json', flag], {
            encoding: 'utf8', timeout: 30000,
        });
        assert.strictEqual(result.status, 1);
        assert.strictEqual(JSON.parse(result.stdout).meta.ok, false);
        assert.ok(result.stdout.includes(flag));
        assert.ok(result.stderr.includes(flag));
    });

    it('prints every help footer at EOF and stops at quit even with buffered commands', () => {
        const dir = tmp({ 'lib.js': 'function sample() {}' });
        try {
            const run = (args, input = '') => execFileSync(process.execPath, [CLI_PATH, ...args], {
                cwd: dir, input, encoding: 'utf8', timeout: 30000,
            });
            const help = run(['--help']);
            assert.match(help, /Exit codes?:/i);
            assert.strictEqual(run([]), help);
            const count = 40;
            const queries = 'find sample -h\n'.repeat(count);
            for (const ending of ['', 'quit\nfind sample --lines\n']) {
                const text = run(['--interactive', '--no-cache'], queries + ending);
                assert.strictEqual(text.split(help).length - 1, count);
                assert.strictEqual(text.includes('Goodbye!'), Boolean(ending));
                assert.doesNotMatch(text, /lib\.js:1:sample/);
            }
        } finally { rm(dir); }
    });
});

describe('fix #537: copyable commands at the interactive prompt', () => {
    it('keeps pasted commands, quoted handles and flag values in the open project', () => {
        const dir = tmp({
            'package.json': '{"name":"example"}',
            'local db.js': 'export function save() { return 42; }\n',
            'other.js': 'export function save() { return 17; }\n',
        });
        try {
            const out = runInteractive(dir, [
                'ucn find save',
                'ucn . show "local db.js:1:save" --sections=summary',
                "show save --file='local db.js' --sections=summary",
                'show save --sections summary --file "local db.js"',
                "source 'local db.js:1:save' --raw",
                'source "local db.js" 1-1 --raw',
                'source local db.js:1:save --raw',
                'impact ""',
            ]);
            assert.match(out, /Found 2 match/);
            assert.strictEqual(out.match(/handle: local db\.js:1:save/g)?.length, 3, out);
            assert.strictEqual(out.match(/return 42;/g)?.length, 3, out);
            assert.match(out, /Empty symbol target/);
            assert.doesNotMatch(out, /Unknown command|Unknown flag|No files matched/);
        } finally { rm(dir); }
    });

    it('keeps literal search text, quote characters inside code, backslashes and words after --', () => {
        const dir = tmp({
            'package.json': '{"name":"example"}',
            'a.js': 'const label = "hello world";\nlog("hello");\n// --help --json\n// C:\\repo\\src\n// a  b\n',
        });
        try {
            const out = runInteractive(dir, [
                'search const label = "hello world" --lines',
                "ucn search 'log(' --lines",
                'search log("hello") --lines',
                'search --lines -- --help --json',
                'search "C:\\repo\\src" --lines',
                "search 'a  b' --lines",
                'search --bad-flag',
            ]);
            assert.match(out, /a\.js:1:const label/);
            assert.strictEqual(out.match(/a\.js:2:log/g)?.length, 2, out);
            for (const line of [3, 4, 5]) assert.ok(out.includes(`a.js:${line}:`), out);
            assert.doesNotMatch(out, /one-shot|process controls/);
            assert.match(out, /Unknown flag\(s\): --bad-flag/);
        } finally { rm(dir); }
    });
});

describe('fix #250: interactive flag discipline', () => {
    it('unknown flags error instead of folding values into the name', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function addTask() { return 1; }\nmodule.exports = { addTask };\n',
        });
        try {
            const out = runInteractive(dir, ['show addTask --bogus 5']);
            assert.ok(out.includes('Unknown flag(s): --bogus'), out.slice(0, 400));
            assert.ok(!out.includes('addTask 5'), 'value not folded into the symbol name');
        } finally { rm(dir); }
    });

    it('--json prints a note about one-shot JSON instead of silence', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function addTask() { return 1; }\nmodule.exports = { addTask };\n',
        });
        try {
            const out = runInteractive(dir, ['find addTask --json']);
            assert.ok(out.includes('--json'), 'note mentions the flag: ' + out.slice(0, 400));
            assert.ok(out.includes('one-shot'), 'note points at the working alternative');
        } finally { rm(dir); }
    });

    it('tiered no-op notes print in interactive mode too', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function addTask() { return 1; }\nfunction caller() { return addTask(); }\nmodule.exports = { addTask, caller };\n',
        });
        try {
            const out = runInteractive(dir, ['impact addTask --include-methods']);
            assert.ok(out.includes('--include-methods has no effect'), out.slice(0, 500));
        } finally { rm(dir); }
    });

    it('truncation notes render after the output, not before', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function u1() {}\nfunction u2() {}\nfunction u3() {}\nmodule.exports = {};\n',
        });
        try {
            const out = runInteractive(dir, ['deadcode --limit 2']);
            const noteIdx = out.indexOf('Showing 2 of');
            const listIdx = out.indexOf('u1');
            assert.ok(noteIdx > 0 && listIdx > 0, 'both present: ' + out.slice(0, 500));
            assert.ok(noteIdx > listIdx, 'note follows the data it describes');
        } finally { rm(dir); }
    });
});
