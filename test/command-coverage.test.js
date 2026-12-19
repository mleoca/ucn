/**
 * Behavioral tests for commands that previously had only parity-test coverage.
 * Covers: affectedTests, blast, reverseTrace, circularDeps, diffImpact,
 *         exporters, fileExports, plan, stacktrace, stats, usages, api, search
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { tmp, rm, idx, FIXTURES_PATH, runCli } = require('./helpers');
const { execute } = require('../core/execute');
const output = require('../core/output');

// ── Shared Fixtures ──────────────────────────────────────────────────────────

const SIMPLE_FIXTURE = {
    'package.json': '{"name":"test"}',
    'lib.js': `
function helper(x) { return x + 1; }
function unused() { return 42; }
// TODO: refactor helper
module.exports = { helper };
`,
    'app.js': `
const { helper } = require('./lib');
function main() {
    const result = helper(5);
    return result;
}
module.exports = { main };
`,
    'utils.js': `
export function formatData(data) { return String(data); }
export function parseData(str) { return parseInt(str); }
export default function init() {}
`,
};

const CHAIN_FIXTURE = {
    'package.json': '{"name":"test"}',
    'lib.js': `
function leaf() { return 1; }
function middle() { return leaf(); }
module.exports = { leaf, middle };
`,
    'app.js': `
const { middle } = require('./lib');
function top() { return middle(); }
module.exports = { top };
`,
    'entry.js': `
const { top } = require('./app');
function main() { top(); }
`,
    'test/app.test.js': `
const { top } = require('../app');
describe('top function', () => {
    it('should work', () => { top(); });
});
`,
};

const CIRCULAR_FIXTURE = {
    'package.json': '{"name":"test"}',
    'a.js': `
const { bFunc } = require('./b');
function aFunc() { return bFunc(); }
module.exports = { aFunc };
`,
    'b.js': `
const { aFunc } = require('./a');
function bFunc() { return aFunc(); }
module.exports = { bFunc };
`,
    'c.js': `
function standalone() { return 1; }
module.exports = { standalone };
`,
};

describe('fix #560: show resolves only requested relationships', () => {
    const files = {
        'app.js': [
            'function child(x) { return x; }',
            'function target(obj) { child(obj); setTimeout(child); obj.dance(); }',
            'function run() { target({}); }',
            'function second() { target({}); }',
            'function unknown(obj) { obj.target(0); }',
            'function listener() { setTimeout(target); }',
            'class Box { read() { return 1; } }',
            'function box() { return new Box(); }',
            'class Dancer { dance() {} }',
        ].join('\n'),
        'test/app.test.js': 'function testCall() { target({}); }',
    };
    function show(index, params) {
        const answer = execute(index, 'show', params);
        assert.ok(answer.ok, answer.error);
        assert.ok(answer.result.context, answer.note);
        return answer.result;
    }

    it('callers and default line listings skip callee resolution and preserve caller evidence', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const params = { name: 'app.js:2:target', top: 1, includeTests: false };
            const both = show(index, params).context;
            index.findCallees = () => assert.fail('unexpected callee pass');
            const result = show(index, { ...params, sections: 'summary,callers' });
            const ctx = result.context;
            assert.deepStrictEqual(ctx.omittedSections, ['callees']);
            assert.strictEqual(ctx.meta.callerTotal, 2);
            assert.strictEqual(ctx.callers.length, 1);
            assert.ok(ctx.unverifiedCallers.length && ctx.callableReferences.length);
            assert.ok(ctx.meta.account.conserved && ctx.meta.account.filtered.total > 0);
            for (const key of ['callers', 'unverifiedCallers', 'callableReferences', 'callerHistogram']) {
                assert.deepStrictEqual(ctx[key], both[key]);
            }
            assert.deepStrictEqual(ctx.meta.account, both.meta.account);
            const json = JSON.parse(output.formatPublicJson('show', result)).data.context;
            for (const key of ['callees', 'unverifiedCallees', 'calleeHistogram', 'initializerReviews']) {
                assert.ok(!(key in json));
            }
            assert.ok(!('calleeAccount' in json.meta) && !('calleeTotal' in json.meta));
            const text = output.formatPublicText('show', result);
            assert.match(text, /^CONTRACT:/m);
            assert.doesNotMatch(text, /^CALLEE/m);
            const listing = show(index, { name: 'target', lines: true });
            assert.deepStrictEqual(listing.context.omittedSections, ['callees']);
            assert.match(output.formatPublicText('show', listing, { lines: true }), /^# ACCOUNT:/m);
        } finally { rm(dir); }
    });

    it('callees skip caller resolution and preserve callable references, totals and accounting', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const params = { name: 'target', includeMethods: true, minConfidence: 0.1 };
            const both = show(index, params).context;
            index.findCallers = () => assert.fail('unexpected caller pass');
            const result = show(index, { ...params, sections: ['callees'] });
            const ctx = result.context;
            assert.deepStrictEqual(ctx.omittedSections, ['callers']);
            assert.ok(ctx.meta.calleeAccount.conserved);
            assert.strictEqual(ctx.meta.calleeAccount.referenceSites, 1);
            assert.ok(ctx.unverifiedCallees.length);
            for (const key of ['callees', 'unverifiedCallees', 'calleeHistogram']) {
                assert.deepStrictEqual(ctx[key], both[key]);
            }
            assert.deepStrictEqual(ctx.meta.calleeAccount, both.meta.calleeAccount);
            assert.strictEqual(ctx.meta.calleeTotal, both.meta.calleeTotal);
            const json = JSON.parse(output.formatPublicJson('show', result)).data.context;
            for (const key of ['callers', 'unverifiedCallers', 'callerHistogram', 'callableReferences', 'ambiguityCandidates']) {
                assert.ok(!(key in json));
            }
            assert.ok(!('account' in json.meta) && !('callerTotal' in json.meta));
            const text = output.formatPublicText('show', result);
            assert.match(text, /^CALLEE ACCOUNT:/m);
            assert.doesNotMatch(text, /^(?:CALLERS|ACCOUNT:|CONTRACT:)/m);
            const lines = { name: 'target', lines: true, sections: 'callees' };
            assert.match(output.formatPublicText('show', show(index, lines), lines), /^# CALLEE ACCOUNT:/m);
        } finally { rm(dir); }
    });

    it('type projections keep their members without counting unrequested construction sites', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const full = index.context('Box');
            assert.strictEqual(full.meta.account.confirmed, 1);
            index.findCallers = () => assert.fail('unexpected caller pass');
            const result = show(index, { name: 'Box', sections: 'callees' });
            assert.deepStrictEqual(result.context.methods, full.methods);
            assert.ok(!('account' in result.context.meta));
            assert.doesNotMatch(output.formatPublicText('show', result), /^(?:CALLERS|ACCOUNT:)/m);
        } finally { rm(dir); }
    });
});

// ── Group 1: Simple commands ─────────────────────────────────────────────────

describe('stats command', () => {
    it('counts files, symbols, and languages', () => {
        const dir = tmp(SIMPLE_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'stats', {});
            assert.ok(ok);
            assert.ok(result.files > 0, 'should have files');
            assert.ok(result.symbols > 0, 'should have symbols');
            assert.ok(result.byLanguage, 'should have language breakdown');
            assert.ok(result.byLanguage.javascript, 'should have JS stats');
        } finally { rm(dir); }
    });

    it('returns per-function line counts with functions=true', () => {
        const dir = tmp(SIMPLE_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'stats', { functions: true });
            assert.ok(ok);
            assert.ok(Array.isArray(result.functions), 'should have functions array');
            assert.ok(result.functions.length > 0, 'should list functions');
            assert.ok(result.functions[0].lines > 0, 'functions should have line counts');
        } finally { rm(dir); }
    });
});

describe('api command', () => {
    it('returns only exported symbols project-wide', () => {
        const dir = tmp(SIMPLE_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'api', {});
            assert.ok(ok);
            assert.ok(Array.isArray(result), 'should be an array');
            const names = result.map(s => s.name);
            assert.ok(names.includes('helper'), 'exported helper should be in api');
            assert.ok(!names.includes('unused'), 'non-exported unused should not be in api');
        } finally { rm(dir); }
    });

    it('returns exports from a specific file', () => {
        const dir = tmp(SIMPLE_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'api', { file: 'utils.js' });
            assert.ok(ok);
            const names = result.map(s => s.name);
            assert.ok(names.includes('formatData'), 'should find formatData export');
            assert.ok(names.includes('parseData'), 'should find parseData export');
        } finally { rm(dir); }
    });
});

describe('fileExports command', () => {
    it('lists named and default exports', () => {
        const dir = tmp(SIMPLE_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'fileExports', { file: 'utils.js' });
            assert.ok(ok);
            assert.ok(Array.isArray(result), 'should be an array');
            const names = result.map(e => e.name);
            assert.ok(names.includes('formatData'), 'should have formatData');
            assert.ok(names.includes('init'), 'should have default export init');
        } finally { rm(dir); }
    });

    it('shows module.exports for CJS', () => {
        const dir = tmp(SIMPLE_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'fileExports', { file: 'lib.js' });
            assert.ok(ok);
            assert.ok(Array.isArray(result), 'should be an array');
            const names = result.map(e => e.name);
            assert.ok(names.includes('helper'), 'should export helper');
        } finally { rm(dir); }
    });
});

describe('exporters command', () => {
    it('finds files that import a given file', () => {
        const dir = tmp(SIMPLE_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'exporters', { file: 'lib.js' });
            assert.ok(ok);
            assert.ok(Array.isArray(result), 'should be an array');
            const importers = result.map(r => r.relativePath || path.relative(dir, r.file));
            assert.ok(importers.some(f => f.includes('app.js')), 'app.js should import lib.js');
        } finally { rm(dir); }
    });

    it('returns empty for file with no importers', () => {
        const dir = tmp(SIMPLE_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'exporters', { file: 'utils.js' });
            assert.ok(ok);
            assert.ok(Array.isArray(result), 'should be an array');
            assert.strictEqual(result.length, 0, 'utils.js has no importers');
        } finally { rm(dir); }
    });
});

describe('usages command', () => {
    it('finds definition and call usage types', () => {
        const dir = tmp(SIMPLE_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'usages', { name: 'helper' });
            assert.ok(ok);
            assert.ok(Array.isArray(result), 'should be array');
            assert.ok(result.length > 0, 'should find usages');
            assert.ok(result.some(u => u.isDefinition), 'should include definition');
            assert.ok(result.some(u => u.usageType === 'call'), 'should include call site');
        } finally { rm(dir); }
    });

    it('limit truncates results with note', () => {
        const dir = tmp(SIMPLE_FIXTURE);
        try {
            const index = idx(dir);
            const full = execute(index, 'usages', { name: 'helper' });
            if (full.result.length > 1) {
                const { ok, result, note } = execute(index, 'usages', { name: 'helper', limit: 1 });
                assert.ok(ok);
                assert.strictEqual(result.length, 1, 'should be limited to 1');
                assert.ok(note, 'should have truncation note');
            }
        } finally { rm(dir); }
    });

    it('returns empty array for nonexistent symbol', () => {
        const dir = tmp(SIMPLE_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'usages', { name: 'nonexistent_xyz' });
            assert.ok(ok);
            assert.strictEqual(result.length, 0, 'should find no usages');
        } finally { rm(dir); }
    });
});

describe('search command', () => {
    it('text search finds matches across files', () => {
        const dir = tmp(SIMPLE_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'search', { term: 'helper' });
            assert.ok(ok);
            assert.ok(Array.isArray(result), 'should be array');
            assert.ok(result.length > 0, 'should find matches');
            assert.ok(result[0].matches, 'each result should have matches array');
            assert.ok(result[0].matches[0].content, 'matches should have content');
        } finally { rm(dir); }
    });

    it('structural search type=function returns functions', () => {
        const dir = tmp(SIMPLE_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'search', { type: 'function' });
            assert.ok(ok);
            assert.ok(result.results, 'structural search should have results');
            assert.ok(result.results.length > 0, 'should find functions');
            for (const r of result.results) {
                assert.ok(r.name, 'each result should have a name');
            }
        } finally { rm(dir); }
    });

    it('returns empty for no matches', () => {
        const dir = tmp(SIMPLE_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'search', { term: 'zzz_no_match_xyz' });
            assert.ok(ok);
            assert.strictEqual(result.length, 0, 'should find no matches');
        } finally { rm(dir); }
    });
});

describe('circularDeps command', () => {
    it('detects A→B→A cycle', () => {
        const dir = tmp(CIRCULAR_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'circularDeps', {});
            assert.ok(ok);
            assert.ok(result.cycles, 'should have cycles array');
            assert.ok(result.cycles.length > 0, 'should detect circular dependency');
            const cycle = result.cycles[0];
            const files = cycle.files || cycle;
            const fileNames = (Array.isArray(files) ? files : []).map(f => path.basename(f));
            assert.ok(fileNames.includes('a.js') || fileNames.includes('b.js'),
                'cycle should involve a.js and/or b.js');
        } finally { rm(dir); }
    });

    it('returns empty cycles for acyclic project', () => {
        const dir = tmp(SIMPLE_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'circularDeps', {});
            assert.ok(ok);
            assert.strictEqual(result.cycles.length, 0, 'acyclic project should have no cycles');
        } finally { rm(dir); }
    });
});

// ── Group 2: Call chain commands ─────────────────────────────────────────────

describe('blast command', () => {
    it('shows transitive callers', () => {
        const dir = tmp(CHAIN_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'blast', { name: 'leaf', depth: 10 });
            assert.ok(ok);
            assert.ok(result, 'should return result');
            // The blast result should include middle and top as transitive callers
            const text = JSON.stringify(result);
            assert.ok(text.includes('middle'), 'should include direct caller middle');
            assert.ok(text.includes('top'), 'should include transitive caller top');
        } finally { rm(dir); }
    });

    it('depth=1 limits to direct callers only', () => {
        const dir = tmp(CHAIN_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'blast', { name: 'leaf', depth: 1 });
            assert.ok(ok);
            const text = JSON.stringify(result);
            assert.ok(text.includes('middle'), 'should include direct caller middle');
        } finally { rm(dir); }
    });

    it('returns result for function with no callers', () => {
        const dir = tmp(CHAIN_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'blast', { name: 'main' });
            assert.ok(ok);
            assert.ok(result, 'should still return a result object');
        } finally { rm(dir); }
    });
});

describe('reverseTrace command', () => {
    it('traces upward call chain', () => {
        const dir = tmp(CHAIN_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result, error } = execute(index, 'reverseTrace', { name: 'leaf', depth: 10 });
            assert.ok(ok, `should succeed, got error: ${error}`);
            assert.ok(result, 'should return result');
            const text = JSON.stringify(result);
            assert.ok(text.includes('middle') || text.includes('top'),
                'should trace upward through call chain');
        } finally { rm(dir); }
    });

    it('respects depth parameter', () => {
        const dir = tmp(CHAIN_FIXTURE);
        try {
            const index = idx(dir);
            const shallow = execute(index, 'reverseTrace', { name: 'leaf', depth: 1 });
            const deep = execute(index, 'reverseTrace', { name: 'leaf', depth: 10 });
            assert.ok(shallow.ok);
            assert.ok(deep.ok);
        } finally { rm(dir); }
    });
});

describe('affectedTests command', () => {
    it('finds tests that transitively call the function', () => {
        const dir = tmp(CHAIN_FIXTURE);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'affectedTests', { name: 'leaf', depth: 10 });
            assert.ok(ok);
            assert.ok(result, 'should return result');
            // leaf is called by middle, called by top, which is tested in test/app.test.js
            if (result.testFiles && result.testFiles.length > 0) {
                const testFile = result.testFiles[0];
                assert.ok(testFile.relativePath || testFile.file, 'test file should have path');
            }
        } finally { rm(dir); }
    });

    it('returns result for function with no test coverage', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function isolated() { return 1; }\nmodule.exports = { isolated };',
        });
        try {
            const index = idx(dir);
            const { ok, result, error } = execute(index, 'affectedTests', { name: 'isolated' });
            assert.ok(ok, `should succeed, got error: ${error}`);
            assert.ok(result, 'should return result even with no tests');
        } finally { rm(dir); }
    });
});

// ── Group 3: Specialized commands ────────────────────────────────────────────

describe('plan command', () => {
    it('addParam shows updated call sites', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': `
function calc(a, b) { return a + b; }
module.exports = { calc };
`,
            'app.js': `
const { calc } = require('./lib');
function run() { return calc(1, 2); }
`,
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'plan', { name: 'calc', addParam: 'c' });
            assert.ok(ok);
            assert.ok(result, 'should return plan result');
            assert.ok(result.found, 'should find the function');
            assert.strictEqual(result.operation, 'add-param');
            assert.ok(result.after.params.includes('c'), 'after should include new param c');
            assert.ok(result.changes.length > 0, 'should have call site changes');
        } finally { rm(dir); }
    });

    it('renameTo shows renamed function', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': `
function calc(a, b) { return a + b; }
module.exports = { calc };
`,
            'app.js': `
const { calc } = require('./lib');
function run() { return calc(1, 2); }
`,
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'plan', { name: 'calc', renameTo: 'calculate' });
            assert.ok(ok);
            assert.ok(result, 'should return plan result');
        } finally { rm(dir); }
    });

    it('requires an operation parameter', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function calc(a, b) { return a + b; }\nmodule.exports = { calc };',
        });
        try {
            const index = idx(dir);
            const { ok, error } = execute(index, 'plan', { name: 'calc' });
            assert.ok(!ok, 'should fail without operation');
            assert.ok(error.includes('requires'), 'error should mention requirement');
        } finally { rm(dir); }
    });
});

describe('stacktrace command', () => {
    it('parses Node.js-style stack trace', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.js': `
function doWork() { throw new Error('fail'); }
function main() { doWork(); }
`,
        });
        try {
            const index = idx(dir);
            const stack = `Error: fail
    at doWork (app.js:2:30)
    at main (app.js:3:20)
    at Object.<anonymous> (app.js:4:1)`;
            const { ok, result } = execute(index, 'stacktrace', { stack });
            assert.ok(ok);
            assert.ok(result.frames, 'should have frames array');
            assert.ok(result.frames.length >= 2, 'should parse at least 2 frames');
        } finally { rm(dir); }
    });

    it('resolves frames to project files', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'src/handler.js': `
function handleRequest() { return 1; }
module.exports = { handleRequest };
`,
        });
        try {
            const index = idx(dir);
            const stack = `Error: test
    at handleRequest (src/handler.js:2:10)
    at node:internal/main:1:1`;
            const { ok, result } = execute(index, 'stacktrace', { stack });
            assert.ok(ok);
            const resolved = result.frames.filter(f => f.found);
            assert.ok(resolved.length >= 1, 'should resolve at least one frame to project file');
        } finally { rm(dir); }
    });

    it('requires stack trace input', () => {
        const dir = tmp({ 'package.json': '{"name":"test"}', 'a.js': 'function x(){}' });
        try {
            const index = idx(dir);
            const { ok, error } = execute(index, 'stacktrace', {});
            assert.ok(!ok, 'should fail without stack trace');
            assert.ok(error.includes('required'), 'error should mention requirement');
        } finally { rm(dir); }
    });
});

describe('diffImpact command', () => {
    it('detects modified functions and their callers', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': `
function helper(x) { return x + 1; }
module.exports = { helper };
`,
            'app.js': `
const { helper } = require('./lib');
function main() { return helper(5); }
`,
        });
        try {
            // Initialize git repo and commit
            execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
            execFileSync('git', ['-c', 'user.email=test@test.com', '-c', 'user.name=Test', 'commit', '--allow-empty', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
            execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
            execFileSync('git', ['-c', 'user.email=test@test.com', '-c', 'user.name=Test', 'commit', '-m', 'add files'], { cwd: dir, stdio: 'pipe' });

            // Modify a function
            const libPath = path.join(dir, 'lib.js');
            fs.writeFileSync(libPath, `
function helper(x) { return x + 2; }
module.exports = { helper };
`);
            const index = idx(dir);
            const { ok, result } = execute(index, 'diffImpact', { base: 'HEAD' });
            assert.ok(ok);
            assert.ok(result, 'should return result');
            assert.ok(result.changed || result.newFunctions || result.summary,
                'should have diff impact data');
        } finally { rm(dir); }
    });

    it('detects new functions', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function existing() { return 1; }\nmodule.exports = { existing };',
        });
        try {
            execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
            execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
            execFileSync('git', ['-c', 'user.email=test@test.com', '-c', 'user.name=Test', 'commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });

            // Add new function
            const libPath = path.join(dir, 'lib.js');
            fs.writeFileSync(libPath, 'function existing() { return 1; }\nfunction brandNew() { return 2; }\nmodule.exports = { existing, brandNew };');

            const index = idx(dir);
            const { ok, result } = execute(index, 'diffImpact', { base: 'HEAD' });
            assert.ok(ok);
            if (result.newFunctions) {
                const names = result.newFunctions.map(f => f.name);
                assert.ok(names.includes('brandNew'), 'should detect new function');
            }
        } finally { rm(dir); }
    });

    // BUG-F regression: trailing modified 1-line functions in a tightly-packed file
    // were classified as `newFunctions[]` instead of `functions[]` because the
    // deletedLines loop used a ±2 line tolerance and broke on first match — an
    // earlier 1-line symbol's expanded range claimed the deleted line that
    // actually belonged to a later 1-line function.
    describe('BUG-F: tightly-packed 1-line functions attributed correctly', () => {
        function setupTightlyPackedRepo(suffix) {
            const dir = tmp({
                'package.json': '{"name":"test"}',
                // Tightly-packed: 3 consecutive 1-line functions, no blank lines.
                // function a is at line 1, b at line 2, c at line 3.
                'pack.js': 'function a() { return 1; }\nfunction b() { return 2; }\nfunction c() { return 3; }\nmodule.exports = { a, b, c };\n',
            });
            execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
            execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
            execFileSync('git', ['-c', 'user.email=test@test.com', '-c', 'user.name=Test', 'commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
            return dir;
        }

        it('modifying trailing 1-line function classifies it as modified, not new', () => {
            const dir = setupTightlyPackedRepo();
            try {
                // Modify only `c` (the trailing 1-line function)
                const packPath = path.join(dir, 'pack.js');
                fs.writeFileSync(packPath, 'function a() { return 1; }\nfunction b() { return 2; }\nfunction c() { return 99; }\nmodule.exports = { a, b, c };\n');

                const index = idx(dir);
                const { ok, result } = execute(index, 'diffImpact', { base: 'HEAD' });
                assert.ok(ok);

                const modifiedNames = (result.functions || []).map(f => f.name);
                const newNames = (result.newFunctions || []).map(f => f.name);

                assert.ok(modifiedNames.includes('c'),
                    `c should be in functions[] (modified). Got modified=${JSON.stringify(modifiedNames)}, new=${JSON.stringify(newNames)}`);
                assert.ok(!newNames.includes('c'),
                    `c should NOT be in newFunctions[]. Got new=${JSON.stringify(newNames)}`);
                // Sibling 1-line functions a and b were not touched — they should not appear at all.
                assert.ok(!modifiedNames.includes('a'), 'a should not be modified');
                assert.ok(!modifiedNames.includes('b'), 'b should not be modified');
            } finally { rm(dir); }
        });

        it('modifying middle 1-line function classifies it as modified, not new', () => {
            const dir = setupTightlyPackedRepo();
            try {
                // Modify only `b` (the middle 1-line function)
                const packPath = path.join(dir, 'pack.js');
                fs.writeFileSync(packPath, 'function a() { return 1; }\nfunction b() { return 88; }\nfunction c() { return 3; }\nmodule.exports = { a, b, c };\n');

                const index = idx(dir);
                const { ok, result } = execute(index, 'diffImpact', { base: 'HEAD' });
                assert.ok(ok);

                const modifiedNames = (result.functions || []).map(f => f.name);
                const newNames = (result.newFunctions || []).map(f => f.name);

                assert.ok(modifiedNames.includes('b'),
                    `b should be in functions[] (modified). Got modified=${JSON.stringify(modifiedNames)}, new=${JSON.stringify(newNames)}`);
                assert.ok(!newNames.includes('b'),
                    `b should NOT be in newFunctions[]. Got new=${JSON.stringify(newNames)}`);
            } finally { rm(dir); }
        });

        it('check command does not flag modified 1-line trailing function as [ADDED, ORPHAN]', () => {
            const dir = setupTightlyPackedRepo();
            try {
                const packPath = path.join(dir, 'pack.js');
                fs.writeFileSync(packPath, 'function a() { return 1; }\nfunction b() { return 2; }\nfunction c() { return 99; }\nmodule.exports = { a, b, c };\n');

                const index = idx(dir);
                const { ok, result } = execute(index, 'check', { base: 'HEAD' });
                assert.ok(ok);

                const items = result && Array.isArray(result.items) ? result.items : [];
                const cItem = items.find(i => i.name === 'c');
                if (cItem) {
                    assert.notStrictEqual(cItem.kind, 'added',
                        `c should be 'modified', not 'added'. Got kind=${cItem.kind}`);
                    assert.ok(!cItem.orphan,
                        `c should NOT be marked orphan. Got orphan=${cItem.orphan}`);
                }
            } finally { rm(dir); }
        });
    });
});

// ── brief ───────────────────────────────────────────────────────────────────

describe('brief command', () => {
    it('returns signature, docstring, side effects, and complexity', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': `/**
 * @param {string} name
 * @returns {Promise<User>}
 */
async function fetchUser(name) {
    if (!name) throw new Error('no name');
    const fs = require('fs');
    const data = fs.readFileSync('cache.json');
    return JSON.parse(data);
}
module.exports = fetchUser;`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'brief', { name: 'fetchUser' });
            assert.ok(ok);
            assert.strictEqual(result.symbol.name, 'fetchUser');
            assert.strictEqual(result.symbol.returnType, 'Promise<User>');
            assert.deepStrictEqual(result.symbol.paramTypes, { name: 'string' });
            assert.ok(result.sideEffects.includes('fs'), 'should detect fs side effect');
            assert.ok(result.complexity.branches >= 1, 'should count if branch');
            assert.ok(result.lineCount > 0);
        } finally { rm(dir); }
    });

    it('classifies pure function as no side effects', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function add(x, y) { return x + y; }\nmodule.exports = add;'
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'brief', { name: 'add' });
            assert.ok(ok);
            assert.deepStrictEqual(result.sideEffects, []);
            assert.strictEqual(result.complexity.branches, 0);
        } finally { rm(dir); }
    });

    it('detects Python global_mutation', () => {
        const dir = tmp({
            'requirements.txt': '',
            'svc.py': 'state = {}\n\ndef set_value(key: str, value: int) -> None:\n    global state\n    state[key] = value\n'
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'brief', { name: 'set_value' });
            assert.ok(ok);
            assert.ok(result.sideEffects.includes('global_mutation'));
        } finally { rm(dir); }
    });

    it('handles class types with member count', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'cls.js': 'class Foo {\n  bar() {}\n  baz() {}\n}\nmodule.exports = Foo;'
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'brief', { name: 'Foo' });
            assert.ok(ok);
            assert.strictEqual(result.kind, 'type');
            assert.strictEqual(result.memberCount, 2);
        } finally { rm(dir); }
    });

    it('errors with not-found message for unknown symbol', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function a() {}'
        });
        try {
            const index = idx(dir);
            const { ok, error } = execute(index, 'brief', { name: 'doesNotExist' });
            assert.strictEqual(ok, false);
            assert.match(error, /not found/);
        } finally { rm(dir); }
    });
});

// ── stable symbol handles ─────────────────────────────────────────────────

describe('symbol handles', () => {
    const { parseSymbolHandle, formatSymbolHandle, looksLikeHandle } = require('../core/shared');

    it('parses file:line:name', () => {
        const h = parseSymbolHandle('lib/api.ts:42:handler');
        assert.deepStrictEqual(h, { file: 'lib/api.ts', line: 42, name: 'handler' });
    });

    it('parses file:line (name-less)', () => {
        const h = parseSymbolHandle('lib/api.ts:42');
        assert.deepStrictEqual(h, { file: 'lib/api.ts', line: 42 });
    });

    it('rejects non-handle strings', () => {
        assert.strictEqual(parseSymbolHandle('handler'), null);
        assert.strictEqual(parseSymbolHandle(''), null);
        assert.strictEqual(parseSymbolHandle('lib.js:abc'), null);
    });

    it('looksLikeHandle distinguishes handles from names', () => {
        assert.strictEqual(looksLikeHandle('handler'), false);
        assert.strictEqual(looksLikeHandle('lib.js:42'), true);
        assert.strictEqual(looksLikeHandle('lib.js:42:handler'), true);
    });

    it('formats and parses round-trip', () => {
        const sym = { name: 'foo', relativePath: 'src/a.js', startLine: 10 };
        const handle = formatSymbolHandle(sym);
        const parsed = parseSymbolHandle(handle);
        assert.strictEqual(parsed.file, 'src/a.js');
        assert.strictEqual(parsed.line, 10);
        assert.strictEqual(parsed.name, 'foo');
    });

    it('handle pins resolution to exact definition when name is ambiguous', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function process(x) { return x; }\nmodule.exports = process;',
            'b.js': 'function process(y, z) { return y + z; }\nmodule.exports = process;',
        });
        try {
            const index = idx(dir);
            // Bare name picks one — but which one is heuristic
            const r1 = execute(index, 'brief', { name: 'process' });
            assert.ok(r1.ok);
            // Handle pins to a.js's process
            const r2 = execute(index, 'brief', { name: 'a.js:1:process' });
            assert.ok(r2.ok);
            assert.strictEqual(r2.result.symbol.file, 'a.js');
            assert.strictEqual(r2.result.symbol.startLine, 1);
            // Handle pins to b.js's process (different signature)
            const r3 = execute(index, 'brief', { name: 'b.js:1:process' });
            assert.ok(r3.ok);
            assert.strictEqual(r3.result.symbol.file, 'b.js');
        } finally { rm(dir); }
    });

    it('name-less handle recovers name via index lookup', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function compute() { return 1; }\nmodule.exports = compute;',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'brief', { name: 'lib.js:1' });
            assert.ok(r.ok);
            assert.strictEqual(r.result.symbol.name, 'compute');
        } finally { rm(dir); }
    });

    it('find emits handle for every result', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function foo() {}\nfunction bar() {}',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'find', { name: 'foo' });
            assert.ok(r.ok);
            assert.ok(Array.isArray(r.result));
            assert.ok(r.result.length > 0);
            // Each result has the fields needed to construct a handle
            const s = r.result[0];
            const handle = formatSymbolHandle(s);
            assert.ok(handle);
            assert.match(handle, /a\.js:1:foo/);
        } finally { rm(dir); }
    });

    it('about JSON includes handle', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function foo() {}\nmodule.exports = foo;',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'about', { name: 'foo' });
            assert.ok(r.ok);
            assert.ok(r.result.symbol.handle);
            assert.match(r.result.symbol.handle, /a\.js:1:foo/);
        } finally { rm(dir); }
    });
});

// ── doctor ─────────────────────────────────────────────────────────────────

describe('doctor command', () => {
    it('returns project trust report with files and languages', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function a() {}',
            'b.js': 'function b() {}',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'doctor', {});
            assert.ok(ok);
            assert.ok(result.files.scanned >= 2);
            assert.ok(result.symbols >= 2);
            assert.ok(result.languages.javascript);
            assert.ok(['HIGH', 'MEDIUM', 'LOW', 'UNKNOWN'].includes(result.trust));
        } finally { rm(dir); }
    });

    it('detects eval and reflection blind spots', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'evil.js': 'function run() { eval("1+1"); }',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'doctor', {});
            assert.ok(ok);
            assert.ok(result.blindSpots.evalCalls.count >= 1, 'should flag eval call');
        } finally { rm(dir); }
    });

    it('reports files that failed before a file entry could be built', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'ok.js': 'export function ok() { return 1; }',
        });
        try {
            const index = idx(dir);
            index.failedFiles.add(path.join(dir, 'missing-from-index.js'));
            const { ok, result } = execute(index, 'doctor', {});
            assert.ok(ok);
            assert.strictEqual(result.files.failed, 1);
            assert.strictEqual(result.blindSpots.parseFailures.count, 1);
            assert.strictEqual(result.blindSpots.parseFailures.fileCount, 1);
            assert.deepStrictEqual(result.blindSpots.parseFailures.files, ['missing-from-index.js']);
            assert.strictEqual(result.dimensions.index.level, 'PARTIAL');
            assert.strictEqual(result.dimensions.semanticRecall.level, 'LOW');
        } finally { rm(dir); }
    });

    it('deep mode produces an explicitly non-accuracy evidence profile', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper(x) { return x + 1; }\nmodule.exports = { helper };',
            'app.js': 'const { helper } = require("./lib");\nfunction main() { helper(1); helper(2); }\nmain();'
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'doctor', { deep: true });
            assert.ok(ok);
            assert.ok(result.evidenceProfile, 'should have an evidence profile');
            assert.ok(result.evidenceProfile.total >= 0);
            assert.strictEqual(result.evidenceProfile.kind, 'evidence-profile-not-accuracy');
            assert.ok(!Object.hasOwn(result, 'coverage'),
                'v5 exposes one unambiguous evidenceProfile field');
        } finally { rm(dir); }
    });

    it('handles empty project gracefully', () => {
        const dir = tmp({ 'package.json': '{"name":"test"}' });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'doctor', {});
            assert.ok(ok);
            assert.strictEqual(result.symbols, 0);
            assert.strictEqual(result.files.scanned, 0);
            // Should not crash, should produce a verdict
            assert.ok(result.trust);
        } finally { rm(dir); }
    });

    it('counts blind-spot occurrences and true file count separately (field-report #2)', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': 'def f(o):\n    getattr(o, "x")\n    getattr(o, "y")\n    hasattr(o, "z")\n    return 1\n',
            'b.py': 'def g(o):\n    return setattr(o, "p", 1)\n',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'doctor', {});
            assert.ok(ok);
            const r = result.blindSpots.reflection;
            assert.strictEqual(r.count, 4, `4 reflection uses (3 in a.py + 1 in b.py), got ${r.count}`);
            assert.strictEqual(r.fileCount, 2, `2 files contain reflection, got ${r.fileCount}`);
        } finally { rm(dir); }
    });

    it('does not force a well-resolved project to LOW just for having blind spots (field-report #1)', () => {
        const dir = tmp({
            'requirements.txt': '',
            'lib.py': 'def helper(x):\n    return x + 1\n',
            'app.py': 'from lib import helper\n\ndef main(y):\n    eval("1+1")\n    getattr(y, "z")\n    return helper(1) + helper(2)\n\nmain(0)\n',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'doctor', { deep: true });
            assert.ok(ok);
            assert.ok(result.blindSpots.evalCalls.count >= 1, 'eval flagged');
            assert.ok(result.blindSpots.reflection.count >= 1, 'getattr flagged');
            // A small sampled project may stay UNKNOWN; rule-assigned evidence
            // weights are not an accuracy measurement and cannot justify HIGH.
            assert.strictEqual(result.evidenceProfile.kind, 'evidence-profile-not-accuracy');
            assert.notStrictEqual(result.trust, 'LOW',
                `blind-spot presence alone must not yield LOW: ${result.trustReason}`);
            assert.strictEqual(result.dimensions.semanticRecall.level, 'REVIEW');
        } finally { rm(dir); }
    });

    it('cheap-path bounds blind-spot downgrade to one tier, not LOW (field-report #1)', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': 'def f(o):\n    return getattr(o, "x")\n',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'doctor', {}); // no --deep
            assert.ok(ok);
            assert.notStrictEqual(result.trust, 'LOW',
                `one blind-spot category without parse failures must not be LOW: ${result.trust}`);
        } finally { rm(dir); }
    });

    it('keeps pervasive runtime blind spots in semantic/refactor dimensions, not the navigation headline', () => {
        // The evidence profile only buckets FOUND edges — a reflection-hidden
        // call is absent, not low-confidence. So pervasive reflection (here 8 of
        // 12 files) can hide a real slice of the call graph the sample can't see,
        // and must cap trust below HIGH even when found-edge confidence is high.
        const files = { 'requirements.txt': '', 'helper.py': 'def helper(x):\n    return x + 1\n' };
        for (let i = 0; i < 11; i++) {
            const refl = i < 8 ? '    getattr(o, "k")\n' : '';
            files[`mod${i}.py`] = `from helper import helper\n\ndef use${i}(o):\n${refl}    return helper(${i})\n`;
        }
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'doctor', { deep: true });
            assert.ok(ok);
            assert.ok(result.files.scanned >= 10, `density gating needs >=10 files, got ${result.files.scanned}`);
            assert.strictEqual(result.blindSpots.reflection.fileCount, 8,
                `reflection in 8 files, got ${result.blindSpots.reflection.fileCount}`);
            assert.strictEqual(result.trustScope, 'navigation-readiness');
            assert.strictEqual(result.dimensions.refactor.level, 'REVIEW');
            assert.strictEqual(result.dimensions.semanticRecall.level, 'REVIEW');
            assert.match(result.dimensions.semanticRecall.reason, /runtime-resolved edges/);
        } finally { rm(dir); }
    });

    it('reports unsupported source files and gives an explicit grep handoff', () => {
        const dir = tmp({
            'app.js': 'export function run() { return 1; }',
            'worker.rb': 'def work\n  1\nend\n',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'doctor', {});
            assert.ok(ok);
            assert.strictEqual(result.blindSpots.unsupportedSources.count, 1);
            assert.deepStrictEqual(result.blindSpots.unsupportedSources.languages, { Ruby: 1 });
            assert.strictEqual(result.dimensions.navigation.level, 'PARTIAL');
            assert.match(result.dimensions.navigation.reason, /grep\/ripgrep/);
            assert.match(output.formatDoctor(result), /Unsupported source: 1 file skipped/);
            assert.match(output.formatDoctor(result), /Handoff: use grep\/ripgrep/);
        } finally { rm(dir); }
    });

    it('renders structured doctor filters instead of [object Object]', () => {
        const dir = tmp({
            'src/app.js': 'export function run() { return 1; }',
            'test/app.test.js': 'export function testRun() { return 1; }',
        });
        try {
            const { result } = execute(idx(dir), 'doctor', {
                in: 'src',
                exclude: ['vendor'],
            });
            const text = output.formatDoctor(result);
            assert.match(text, /Filter: in=src · exclude=vendor/);
            assert.ok(!text.includes('[object Object]'));
        } finally { rm(dir); }
    });

    it('doctor and the about-footer (detectCompleteness) agree on all three blind-spot counts (field-report #2)', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': 'import importlib\n\ndef f(o):\n    importlib.import_module("x")\n    getattr(o, "k")\n    hasattr(o, "j")\n    eval("1+1")\n    return 1\n',
            'b.js': 'function g(o) {\n  const m = "fs";\n  import(m);\n  Reflect.get(o, "k");\n  eval("1");\n  return 1;\n}\n',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'doctor', {});
            assert.ok(ok);
            const comp = index.detectCompleteness();
            const cnt = (t) => { const w = comp.warnings.find(x => x.type === t); return w ? w.count : 0; };
            assert.strictEqual(result.blindSpots.dynamicImports.count, cnt('dynamic_imports'), 'dynamic imports agree');
            assert.strictEqual(result.blindSpots.evalCalls.count, cnt('eval'), 'eval agree');
            assert.strictEqual(result.blindSpots.reflection.count, cnt('reflection'), 'reflection agree');
            // non-zero so the test actually exercises agreement, not 0===0
            assert.ok(result.blindSpots.reflection.count > 0 && result.blindSpots.evalCalls.count > 0,
                'eval and reflection counts should be non-zero');
        } finally { rm(dir); }
    });

    it('reports the running ucn version in the result (field-report #3)', () => {
        const dir = tmp({ 'requirements.txt': '', 'a.py': 'def f():\n    return 1\n' });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'doctor', {});
            assert.ok(ok);
            assert.match(result.version || '', /^\d+\.\d+\.\d+/, `version should be present: ${result.version}`);
        } finally { rm(dir); }
    });
});

// ── side-effect tags on callees ────────────────────────────────────────────

describe('callee side-effect tags', () => {
    it('tags fs callees in context', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': "const fs = require('fs');\nfunction load() { return fs.readFileSync('x'); }\nfunction wrap() { return load(); }\nmodule.exports = { load, wrap };",
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'context', { name: 'wrap', includeMethods: true });
            assert.ok(ok);
            // The single callee `load` should be tagged with [fs]
            assert.ok(Array.isArray(result.callees));
            const load = result.callees.find(c => c.name === 'load');
            if (load) {
                assert.ok(load.sideEffects && load.sideEffects.includes('fs'),
                    `load should be tagged fs; got ${JSON.stringify(load.sideEffects)}`);
            }
        } finally { rm(dir); }
    });

    it('does not tag pure callees', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function add(a, b) { return a + b; }\nfunction caller() { return add(1, 2); }\nmodule.exports = { caller };',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'context', { name: 'caller', includeMethods: true });
            assert.ok(ok);
            const add = result.callees.find(c => c.name === 'add');
            if (add) {
                // Pure function should have no sideEffects field (or empty array)
                assert.ok(!add.sideEffects || add.sideEffects.length === 0,
                    `add should be pure; got ${JSON.stringify(add.sideEffects)}`);
            }
        } finally { rm(dir); }
    });
});

// ── check ──────────────────────────────────────────────────────────────────

describe('check command', () => {
    it('suggests complete handles for strict pins and keeps same-name choices in the requested file', () => {
        const dir = tmp({
            'a.js': 'class First { work() {} }\nclass Second { work() {} }',
            'b.js': 'class Third { work() {} }',
        });
        try {
            const index = idx(dir);
            const expected = ['a.js:1:work', 'a.js:2:work'];
            for (const command of ['show', 'source', 'impact', 'tests', 'check', 'plan', 'trace']) {
                const params = { name: 'a.js:9:work' };
                if (command === 'plan') params.renameTo = 'run';
                const refused = execute(index, command, params);
                assert.strictEqual(refused.ok, false, command);
                assert.deepStrictEqual(refused.suggestedHandles, expected, command);
                for (const handle of expected) {
                    assert.ok(refused.error.includes(handle), command);
                    assert.ok(execute(index, 'source', { name: handle }).ok, handle);
                }
            }
            const envelope = JSON.parse(runCli(dir, 'impact', ['a.js:9:work', '--json']).split('\n')[0]);
            assert.deepStrictEqual(envelope.meta.suggestedHandles, expected);
        } finally { rm(dir); }
    });

    it('reports not-a-repo status outside git — distinguishable from a clean tree', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function a() {}',
        });
        try {
            const index = idx(dir);
            // No git repo — the gate cannot run; this must NOT look like a
            // clean tree (empty:true) to CI.
            const { ok, result } = execute(index, 'check', { base: 'HEAD' });
            assert.ok(ok);
            assert.strictEqual(result.ok, false, 'gate-could-not-run carries ok:false');
            assert.strictEqual(result.status, 'not-a-repo');
            assert.match(result.error, /check without a symbol requires git/i);
            assert.ok(!result.empty, 'must not claim empty when the diff never ran');
            for (const staged of [false, true]) {
                const impact = execute(index, 'impact', { staged });
                assert.strictEqual(impact.ok, false);
                assert.match(impact.error, /impact without a symbol requires git/i);
                assert.match(execute(index, 'check', { staged }).result.error, /check without a symbol requires git/i);
            }
        } finally { rm(dir); }
    });

    it('reports diff-failed status for an invalid base ref', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function a() {}',
        });
        try {
            execFileSync('git', ['init', '-q'], { cwd: dir });
            execFileSync('git', ['-c', 'user.email=t@t.t', '-c', 'user.name=t', 'add', '.'], { cwd: dir });
            execFileSync('git', ['-c', 'user.email=t@t.t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'], { cwd: dir });
            const index = idx(dir);
            const { ok, result } = execute(index, 'check', { base: 'zzz-no-such-ref' });
            assert.ok(ok);
            assert.strictEqual(result.ok, false);
            assert.strictEqual(result.status, 'diff-failed');
            assert.ok(!result.empty);

            // A genuinely clean tree keeps status clean + empty:true + ok:true.
            const clean = execute(index, 'check', { base: 'HEAD' });
            assert.ok(clean.ok);
            assert.strictEqual(clean.result.status, 'clean');
            assert.strictEqual(clean.result.ok, true);
            assert.strictEqual(clean.result.empty, true);
        } finally { rm(dir); }
    });

    it('summarizes changed/added functions when diff exists', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function existing() { return 1; }\nmodule.exports = existing;',
        });
        try {
            // Init a git repo, commit, then modify
            execFileSync('git', ['init', '-q'], { cwd: dir });
            execFileSync('git', ['-c', 'user.email=t@t.t', '-c', 'user.name=t', 'add', '.'], { cwd: dir });
            execFileSync('git', ['-c', 'user.email=t@t.t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'], { cwd: dir });

            // Modify and add a function
            fs.writeFileSync(path.join(dir, 'a.js'),
                'function existing() { return 2; }\nfunction brandNew() { return 3; }\nmodule.exports = { existing, brandNew };');
            const index = idx(dir);
            const { ok, result } = execute(index, 'check', { base: 'HEAD' });
            assert.ok(ok);
            if (!result.empty) {
                assert.ok(result.changed.length > 0, 'should have changed entries');
                assert.ok(result.trust, 'check should expose an auditable trust summary');
                assert.strictEqual(result.trust.semanticComplete, false);
                assert.strictEqual(result.trust.requiresCompilerAndTests, true);
                const names = result.changed.map(c => c.name);
                assert.ok(names.includes('brandNew') || names.includes('existing'));
                for (const item of result.changed) {
                    assert.ok(item.account, 'each checked symbol should expose account readiness');
                    assert.strictEqual(item.account.safeToDelete, false);
                }
            }
        } finally { rm(dir); }
    });

    it('a deleted exported symbol is review: nothing observed breaks, consumers outside may use it', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function doomed() { return 1; }\nmodule.exports = doomed;',
        });
        try {
            execFileSync('git', ['init', '-q'], { cwd: dir });
            execFileSync('git', ['-c', 'user.email=t@t.t', '-c', 'user.name=t', 'add', '.'], { cwd: dir });
            execFileSync('git', ['-c', 'user.email=t@t.t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'], { cwd: dir });
            fs.writeFileSync(path.join(dir, 'a.js'), 'module.exports = {};\n');

            const index = idx(dir);
            const { ok, result } = execute(index, 'check', { base: 'HEAD' });
            assert.ok(ok);
            assert.strictEqual(result.empty, undefined);
            assert.strictEqual(result.trust.status, 'REVIEW_REQUIRED');
            assert.strictEqual(result.trust.passes, true);
            const deleted = result.changed.find(c => c.kind === 'deleted');
            assert.ok(deleted);
            // The base revision's declaration decides: `module.exports =
            // doomed` made it public surface of a library.
            assert.deepStrictEqual([deleted.verdict, deleted.reasons], ['review', ['downstream-exposure']]);
            assert.ok(result.actions.some(a => a.kind === 'deleted_review'));
            assert.strictEqual(deleted.account.available, false);
            assert.strictEqual(deleted.account.safeToDelete, false);
        } finally { rm(dir); }
    });
});

// ── auditAsync ────────────────────────────────────────────────────────────────

describe('audit-async behavioral', () => {
    it('returns {issues, totalIssues, filesAffected} shape', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.js': [
                'async function helper() { return 1; }',
                'async function caller() { helper(); }',
                'caller();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'auditAsync', {});
            assert.ok(ok);
            assert.ok(Array.isArray(result.issues));
            assert.strictEqual(typeof result.totalIssues, 'number');
            assert.strictEqual(typeof result.filesAffected, 'number');
        } finally { rm(dir); }
    });

    it('respects file= filter', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'good.js': [
                'async function helper1() { return 1; }',
                'async function caller1() { await helper1(); }',
                'caller1();',
            ].join('\n'),
            'bad.js': [
                'async function helper2() { return 1; }',
                'async function caller2() { helper2(); }',
                'caller2();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            // Whole project sees one issue from bad.js.
            const all = execute(index, 'auditAsync', {}).result;
            assert.strictEqual(all.totalIssues, 1);
            // file=good.js sees 0.
            const filtered = execute(index, 'auditAsync', { file: 'good.js' }).result;
            assert.strictEqual(filtered.totalIssues, 0);
        } finally { rm(dir); }
    });

    it('produces stable ordering across runs', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': [
                'async function fa() { return 1; }',
                'async function callerA() { fa(); }',
                'callerA();',
            ].join('\n'),
            'b.js': [
                'async function fb() { return 1; }',
                'async function callerB() { fb(); }',
                'callerB();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r1 = execute(index, 'auditAsync', {}).result;
            const r2 = execute(index, 'auditAsync', {}).result;
            assert.deepStrictEqual(
                r1.issues.map(i => `${i.file}:${i.line}:${i.calleeName}`),
                r2.issues.map(i => `${i.file}:${i.line}:${i.calleeName}`),
                'same input → same output ordering (rule #11)'
            );
            // a.js sorts before b.js alphabetically.
            assert.match(r1.issues[0].file, /a\.js$/);
        } finally { rm(dir); }
    });
});

// ── endpoints command behavioral ─────────────────────────────────────────────

describe('endpoints command behavioral', () => {
    const JS_FIXTURE = path.join(FIXTURES_PATH, 'endpoints', 'javascript');
    const PY_FIXTURE = path.join(FIXTURES_PATH, 'endpoints', 'python');

    it('returns server routes when no flag set', () => {
        const index = idx(JS_FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        assert.ok(Array.isArray(result.routes));
        assert.ok(result.routes.length > 0);
        // No --bridge → no bridge records computed
        assert.strictEqual(result.bridges.length, 0);
        // Without --bridge or --unmatched, unmatched lists are not computed (empty)
        assert.strictEqual(result.unmatchedRoutes.length, 0);
        assert.strictEqual(result.unmatchedRequests.length, 0);
    });

    it('--bridge produces bridges + unmatched lists', () => {
        const index = idx(JS_FIXTURE);
        const { ok, result } = execute(index, 'endpoints', { bridge: true });
        assert.ok(ok);
        assert.ok(result.bridges.length > 0, 'should have at least one bridge');
        // Total bridges + unmatched ≤ total
        for (const b of result.bridges) {
            assert.ok(b.confidence > 0 && b.confidence <= 1);
            assert.ok(['exact', 'partial', 'uncertain'].includes(b.matchType));
        }
    });

    it('--unmatched populates unmatched routes/requests and implies --bridge', () => {
        const index = idx(JS_FIXTURE);
        const { ok, result } = execute(index, 'endpoints', { unmatched: true });
        assert.ok(ok);
        // HIGH-2 fix: --unmatched implies --bridge for computation. Bridges
        // are computed internally so we know which routes/requests didn't
        // match, but the formatter suppresses the "Matched" section.
        assert.ok(result._bridge, 'unmatched should imply bridge mode');
        assert.ok(result._unmatched, 'unmatched flag should propagate');
        // unmatchedRoutes/unmatchedRequests are populated
        assert.ok(result.unmatchedRoutes.length + result.unmatchedRequests.length > 0,
            'expected some unmatched entries');
    });

    // HIGH-2: --unmatched (without --bridge) text output omits the Matched section.
    it('--unmatched text output omits Matched section', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'server.js': "const express = require('express'); const app = express();\napp.get('/health', a);\napp.get('/orphan', b);\nfunction a() {}\nfunction b() {}\n",
            'client.js': "function f() { return fetch('/health'); }\nfunction g() { return fetch('/missing'); }\n",
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'endpoints', { unmatched: true });
            assert.ok(ok);
            const text = output.formatEndpoints(result, { bridge: result._bridge, unmatched: result._unmatched });
            assert.ok(!/Matched \(\d+ routes?\):/.test(text),
                `--unmatched should not show Matched section, got:\n${text}`);
            assert.ok(/Unmatched server routes \(1\)/.test(text),
                `--unmatched should list unmatched server routes`);
            assert.ok(/Unmatched client requests \(1\)/.test(text),
                `--unmatched should list unmatched client requests`);
        } finally { rm(dir); }
    });

    // HIGH-2: --bridge --unmatched also omits Matched section.
    it('--bridge --unmatched text output also omits Matched section', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'server.js': "const express = require('express'); const app = express();\napp.get('/health', a);\napp.get('/orphan', b);\nfunction a() {}\nfunction b() {}\n",
            'client.js': "function f() { return fetch('/health'); }\nfunction g() { return fetch('/missing'); }\n",
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'endpoints', { bridge: true, unmatched: true });
            assert.ok(ok);
            const text = output.formatEndpoints(result, { bridge: result._bridge, unmatched: result._unmatched });
            assert.ok(!/Matched \(\d+ routes?\):/.test(text),
                `--bridge --unmatched should not show Matched section`);
        } finally { rm(dir); }
    });

    // HIGH-2: JSON output suppresses bridges array in unmatched-only mode.
    it('--unmatched JSON output excludes bridges array', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'server.js': "const express = require('express'); const app = express();\napp.get('/health', a);\nfunction a() {}\n",
            'client.js': "function f() { return fetch('/health'); }\nfunction g() { return fetch('/missing'); }\n",
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'endpoints', { unmatched: true });
            assert.ok(ok);
            const json = output.formatEndpointsJson(result, { unmatched: result._unmatched });
            const parsed = JSON.parse(json);
            assert.strictEqual(parsed.data.bridges.length, 0,
                'bridges array should be empty in unmatched JSON output');
            assert.strictEqual(parsed.meta.filterMode, 'unmatched',
                'meta.filterMode should signal unmatched-only mode');
        } finally { rm(dir); }
    });

    // HIGH-3: trailing-slash dups produce many-to-many matches; percentage
    // must be ≤100 (count unique matched requests, not raw bridges).
    it('match percentage ≤100% on many-to-many matches', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'server.js': "const express = require('express'); const app = express();\napp.get('/users', a);\napp.get('/users/', b);\nfunction a() {}\nfunction b() {}\n",
            'client.js': "function get() { return fetch('/users'); }\n",
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'endpoints', { bridge: true });
            assert.ok(ok);
            // 2 bridges (1 client matches both server routes), but 1 unique
            // request → percentage should be 100, NOT 200.
            assert.ok(result.bridges.length >= 2, 'expected >=2 bridges from trailing-slash dup');
            const text = output.formatEndpoints(result, { bridge: result._bridge });
            const m = text.match(/Matched: \d+ \((\d+)%\)/);
            assert.ok(m, `should have a percentage line, got:\n${text}`);
            const pct = parseInt(m[1], 10);
            assert.ok(pct <= 100, `percentage ${pct}% should be ≤100%`);
        } finally { rm(dir); }
    });

    // HIGH-4: trailing slash should normalize to EXACT match (1.00).
    it('trailing slash on server side: server /users/ ↔ client /users is EXACT', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'server.js': "const express = require('express'); const app = express();\napp.get('/users/', handle);\nfunction handle() {}\n",
            'client.js': "function get() { return fetch('/users'); }\n",
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'endpoints', { bridge: true });
            assert.ok(ok);
            assert.strictEqual(result.bridges.length, 1);
            assert.strictEqual(result.bridges[0].matchType, 'exact');
            assert.strictEqual(result.bridges[0].confidence, 1);
        } finally { rm(dir); }
    });

    // MEDIUM-5: fetch(url, { method: 'POST' }) extracts explicit method.
    it('fetch with options.method: POST matches POST server route', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'server.js': "const express = require('express'); const app = express();\napp.post('/users', handle);\nfunction handle() {}\n",
            'client.js': "function create() { return fetch('/users', { method: 'POST' }); }\n",
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'endpoints', { bridge: true });
            assert.ok(ok);
            assert.strictEqual(result.bridges.length, 1);
            const b = result.bridges[0];
            assert.strictEqual(b.request.method, 'POST');
            assert.strictEqual(b.methodInferred, false,
                'explicit options.method should not be marked as inferred');
        } finally { rm(dir); }
    });

    // HIGH-4 (reverse): trailing slash on client side: server /users ↔ client /users/.
    it('trailing slash on client side: server /users ↔ client /users/ is EXACT', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'server.js': "const express = require('express'); const app = express();\napp.get('/users', handle);\nfunction handle() {}\n",
            'client.js': "function get() { return fetch('/users/'); }\n",
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'endpoints', { bridge: true });
            assert.ok(ok);
            assert.strictEqual(result.bridges.length, 1);
            assert.strictEqual(result.bridges[0].matchType, 'exact');
        } finally { rm(dir); }
    });

    it('--method=GET filters routes/requests to only GET method', () => {
        const index = idx(JS_FIXTURE);
        const { ok, result } = execute(index, 'endpoints', { method: 'GET' });
        assert.ok(ok);
        for (const r of result.routes) {
            // ALL/USE are also kept (catch-all)
            assert.ok(r.method === 'GET' || r.method === 'ALL' || r.method === 'USE',
                `expected GET/ALL/USE got ${r.method}`);
        }
        for (const r of result.requests) {
            assert.ok(r.method === 'GET' || r.method === 'ALL',
                `expected GET/ALL got ${r.method}`);
        }
    });

    it('--method is case-insensitive (lowercase get)', () => {
        const index = idx(JS_FIXTURE);
        const { ok, result } = execute(index, 'endpoints', { method: 'get' });
        assert.ok(ok);
        // All listed routes should be GET (or wildcard)
        for (const r of result.routes) {
            assert.ok(['GET', 'ALL', 'USE'].includes(r.method));
        }
    });

    it('--method rejects unknown HTTP verb with helpful error', () => {
        const index = idx(JS_FIXTURE);
        const r = execute(index, 'endpoints', { method: 'INVALID' });
        assert.strictEqual(r.ok, false, `expected error, got ok=${r.ok}`);
        assert.match(r.error, /endpoints method/);
        assert.match(r.error, /INVALID/);
        // Should list the accepted verbs in the error message.
        assert.match(r.error, /GET/);
        assert.match(r.error, /POST/);
    });

    it('--prefix=/api filters routes/requests by path prefix', () => {
        const index = idx(JS_FIXTURE);
        const { ok, result } = execute(index, 'endpoints', { prefix: '/api' });
        assert.ok(ok);
        for (const r of result.routes) {
            assert.ok(r.path.startsWith('/api') || r.normalizedPath.startsWith('/api'),
                `route ${r.path} should start with /api`);
        }
    });

    it('exact match: literal route ↔ literal client gives confidence=1', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'server.js': "const express = require('express'); const app = express();\napp.get('/health', healthCheck);\nfunction healthCheck() {}\n",
            'client.js': "function ping() { return fetch('/health'); }\n",
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'endpoints', { bridge: true });
            assert.ok(ok);
            assert.strictEqual(result.bridges.length, 1);
            const b = result.bridges[0];
            assert.strictEqual(b.matchType, 'exact');
            assert.strictEqual(b.confidence, 1);
        } finally { rm(dir); }
    });

    it('partial match: server /users/:id ↔ client literal /users/123', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'server.js': "const express = require('express'); const app = express();\napp.get('/users/:id', handle);\nfunction handle() {}\n",
            'client.js': "function get() { return fetch('/users/123'); }\n",
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'endpoints', { bridge: true });
            assert.ok(ok);
            assert.strictEqual(result.bridges.length, 1);
            const b = result.bridges[0];
            assert.strictEqual(b.matchType, 'partial');
            assert.ok(b.confidence > 0 && b.confidence < 1);
        } finally { rm(dir); }
    });

    it('uncertain match: client interp /foo/${id}/bar ↔ server /foo/:id/bar', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'server.js': "const express = require('express'); const app = express();\napp.get('/foo/:id/bar', handle);\nfunction handle() {}\n",
            'client.js': 'function f(id) { return fetch(`/foo/${id}/bar`); }\n',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'endpoints', { bridge: true });
            assert.ok(ok);
            // The interp client path becomes /foo/* (parser truncates after `${`)
            // server /foo/:id/bar → /foo/*/bar — these don't overlap normally
            // but the looser fallback (shared prefix) matches as 'uncertain'
            assert.ok(result.bridges.length >= 1);
            const interpMatch = result.bridges.find(b => b.matchType === 'uncertain');
            assert.ok(interpMatch, 'should produce uncertain match for interp client');
            // Uncertain has lower confidence
            assert.ok(interpMatch.confidence < 0.85);
        } finally { rm(dir); }
    });

    it('method inference: bare fetch/axios.get default to GET with methodInferred=true', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.js': "function f() { return fetch('/foo'); }\n",
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'endpoints', {});
            assert.ok(ok);
            assert.strictEqual(result.requests.length, 1);
            assert.strictEqual(result.requests[0].method, 'GET');
            assert.strictEqual(result.requests[0].methodInferred, true);
            assert.strictEqual(result.requests[0].framework, 'fetch');
        } finally { rm(dir); }
    });

    it('stable output ordering: same input produces byte-identical results (rule #11)', () => {
        const index = idx(JS_FIXTURE);
        // Clear any cache that might affect identity across runs
        index._endpointsCache = null;
        const r1 = execute(index, 'endpoints', { bridge: true }).result;
        index._endpointsCache = null;
        const r2 = execute(index, 'endpoints', { bridge: true }).result;
        // Routes ordering (file, line, method, path)
        assert.deepStrictEqual(
            r1.routes.map(r => `${r.file}:${r.line}:${r.method}:${r.path}`),
            r2.routes.map(r => `${r.file}:${r.line}:${r.method}:${r.path}`),
            'routes ordering must be deterministic'
        );
        // Requests ordering
        assert.deepStrictEqual(
            r1.requests.map(r => `${r.file}:${r.line}:${r.method}:${r.path}`),
            r2.requests.map(r => `${r.file}:${r.line}:${r.method}:${r.path}`),
            'requests ordering must be deterministic'
        );
        // Bridges ordering
        assert.deepStrictEqual(
            r1.bridges.map(b => `${b.route.file}:${b.route.line}:${b.request.file}:${b.request.line}`),
            r2.bridges.map(b => `${b.route.file}:${b.route.line}:${b.request.file}:${b.request.line}`),
            'bridges ordering must be deterministic'
        );
    });

    it('JSON output (--bridge --json) matches expected schema', () => {
        const out = runCli(JS_FIXTURE, 'endpoints', [], ['--bridge', '--json']);
        const parsed = JSON.parse(out);
        // Top-level shape: { meta, data }
        assert.ok(parsed.meta, 'should have meta');
        assert.ok(parsed.data, 'should have data');
        // meta fields
        assert.strictEqual(parsed.meta.ok, true);
        assert.ok(typeof parsed.meta.totalRoutes === 'number');
        assert.ok(typeof parsed.meta.totalRequests === 'number');
        assert.ok(typeof parsed.meta.totalBridges === 'number');
        assert.ok(parsed.meta.byFramework);
        // data fields
        assert.ok(Array.isArray(parsed.data.routes));
        assert.ok(Array.isArray(parsed.data.requests));
        assert.ok(Array.isArray(parsed.data.bridges));
        assert.ok(Array.isArray(parsed.data.unmatchedRoutes));
        assert.ok(Array.isArray(parsed.data.unmatchedRequests));
        // Bridges have well-defined fields
        if (parsed.data.bridges.length > 0) {
            const b = parsed.data.bridges[0];
            assert.ok(b.route);
            assert.ok(b.request);
            assert.ok(b.matchType);
            assert.ok(typeof b.confidence === 'number');
        }
        // Routes contain method/path/handler/line/framework
        for (const r of parsed.data.routes) {
            assert.ok(r.method);
            assert.ok(r.path);
            assert.ok(typeof r.line === 'number');
            assert.ok(r.framework);
        }
    });

    it('text output is non-empty and includes Server Routes header', () => {
        const out = runCli(JS_FIXTURE, 'endpoints', [], []);
        assert.ok(out.includes('Server Routes:'), 'expected Server Routes: header');
        // 9 routes → header should reflect this
        assert.match(out, /Server Routes: 9/);
    });

    it('--bridge text output includes Endpoint Bridges header', () => {
        const out = runCli(JS_FIXTURE, 'endpoints', [], ['--bridge']);
        assert.ok(out.includes('Endpoint Bridges'), 'expected Endpoint Bridges header');
        assert.match(out, /Matched: \d+/);
    });
});

// ==================================================================
// TIERED TREE CONTRACT (v4): trace/blast/reverseTrace/affectedTests
// ==================================================================

describe('tree contract: blast/reverseTrace frontier + accounts', () => {
    // Go interface dispatch: r.Run() on an interface-typed receiver is a
    // possible-dispatch caller candidate of every implementation — visible
    // in the frontier, never silently dropped, never confirmed.
    const DISPATCH_FIXTURE = {
        'go.mod': 'module example.com/m\n',
        'iface.go': 'package m\n\ntype Runner interface { Run() }\n',
        'a.go': 'package m\n\ntype A struct{}\n\nfunc (a A) Run() { helperA() }\n\nfunc helperA() {}\n',
        'b.go': 'package m\n\ntype B struct{}\n\nfunc (b B) Run() {}\n',
        'use.go': 'package m\n\nfunc Dispatch(r Runner) { r.Run() }\n\nfunc TopLevel() { Dispatch(A{}) }\n',
    };

    it('blast: unverified edges land in the frontier with parent attribution, not the trunk', () => {
        const d = tmp(DISPATCH_FIXTURE);
        try {
            const ix = idx(d);
            const b = ix.blast('Run', { depth: 3, file: 'a.go' });
            assert.strictEqual(b.summary.totalAffected, 0, 'dispatch caller must not be confirmed-affected');
            assert.strictEqual(b.summary.unverifiedEdges, 1);
            assert.strictEqual(b.unverifiedFrontier.length, 1);
            const f = b.unverifiedFrontier[0];
            assert.strictEqual(f.atNode.name, 'Run');
            assert.strictEqual(f.hop, 1);
            assert.strictEqual(f.reason, 'possible-dispatch');
            assert.strictEqual(f.callerName, 'Dispatch');
            assert.ok(b.tree.children.length === 0, 'trunk holds confirmed edges only');
            // Tree account arithmetic
            assert.strictEqual(b.treeAccount.unverifiedEdges, 1);
            assert.strictEqual(b.treeAccount.confirmedEdges, 0);
            // Root text-ground account conserves
            assert.ok(b.account, 'root account present');
            assert.ok(b.account.conserved, 'root account conserved');
        } finally { rm(d); }
    });

    it('blast --expand-unverified: follows the edge, marks downstream chain-unverified', () => {
        const d = tmp(DISPATCH_FIXTURE);
        try {
            const ix = idx(d);
            const b = ix.blast('Run', { depth: 3, file: 'a.go', expandUnverified: true });
            assert.strictEqual(b.tree.children.length, 1);
            const dispatch = b.tree.children[0];
            assert.strictEqual(dispatch.name, 'Dispatch');
            assert.strictEqual(dispatch.viaUnverified, 'possible-dispatch');
            assert.ok(dispatch.chainUnverified, 'unverified-edge child is chain-marked');
            const top = dispatch.children[0];
            assert.strictEqual(top.name, 'TopLevel');
            assert.ok(top.chainUnverified, 'downstream node inherits the chain mark');
            assert.strictEqual(b.summary.possiblyAffected, 2);
            assert.strictEqual(b.summary.totalAffected, 0, 'possible impact never counts as confirmed');
            assert.ok(b.unverifiedFrontier[0].expanded, 'frontier entry marked expanded');
            // Text formatter renders the marks
            const text = output.formatBlast(b);
            assert.ok(text.includes('[⚠ via possible-dispatch]'), 'tree shows via mark: ' + text);
            assert.ok(text.includes('possibly affected'), 'summary shows possible count');
        } finally { rm(d); }
    });

    it('reverseTrace: unverified-only node is NOT an entry point', () => {
        const d = tmp(DISPATCH_FIXTURE);
        try {
            const ix = idx(d);
            const rt = ix.reverseTrace('Run', { depth: 3, file: 'a.go' });
            assert.strictEqual(rt.entryPoints.length, 0, 'no entry-point claim through dropped candidates');
            assert.ok(!rt.tree.entryPoint, 'root not marked entry point');
            assert.strictEqual(rt.tree.unverifiedCallerCount, 1, 'root shows its unverified candidates');
            const text = output.formatReverseTrace(rt);
            assert.ok(text.includes('no confirmed callers — 1 unverified'), text);
            assert.ok(!text.includes('★ entry point'), 'no entry-point marker');
        } finally { rm(d); }
    });

    it('reverseTrace: zero-candidate node still marks entry points', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function target() {}\nmodule.exports = { target };',
            'app.js': 'const { target } = require("./lib");\nfunction main() { target(); }\nmodule.exports = { main };',
        });
        try {
            const ix = idx(d);
            const rt = ix.reverseTrace('target', { depth: 3 });
            assert.ok(rt.entryPoints.some(e => e.name === 'main'), 'main is a true entry point');
        } finally { rm(d); }
    });

    it('affectedTests: possible band from unverified chains, static-link gaps stay confirmed-band', () => {
        const d = tmp({
            ...DISPATCH_FIXTURE,
            'use_test.go': 'package m\n\nimport "testing"\n\nfunc TestTopLevel(t *testing.T) { TopLevel() }\n',
        });
        try {
            const ix = idx(d);
            const at = ix.affectedTests('Run', { depth: 3, file: 'a.go' });
            assert.deepStrictEqual([...at.possiblyAffected].sort(), ['Dispatch', 'TopLevel']);
            assert.strictEqual(at.summary.possiblyAffected, 2);
            assert.ok(at.possiblyAffectedTests.some(tf => tf.file === 'use_test.go'),
                'test reaching the change only via the unverified chain lands in the possible band: ' +
                JSON.stringify(at.possiblyAffectedTests));
            assert.ok(!at.testFiles.some(tf => tf.file === 'use_test.go'),
                'possible-band test file must not claim confirmed coverage');
            assert.ok(at.notStaticallyLinked.includes('Run'),
                'confirmed-band static-link gaps keep the root');
            const text = output.formatAffectedTests(at);
            assert.ok(text.includes('POSSIBLY AFFECTED (2)'), text);
        } finally { rm(d); }
    });

    it('includeUncertain is an implied no-op for the tree commands', () => {
        const d = tmp(DISPATCH_FIXTURE);
        try {
            const ix = idx(d);
            const plain = JSON.stringify(ix.blast('Run', { depth: 3, file: 'a.go' }));
            const flagged = JSON.stringify(ix.blast('Run', { depth: 3, file: 'a.go', includeUncertain: true }));
            assert.strictEqual(plain, flagged, 'includeUncertain must not change contract output');
        } finally { rm(d); }
    });

    it('blast output is deterministic (ordering contract)', () => {
        const d = tmp(DISPATCH_FIXTURE);
        try {
            const ix = idx(d);
            const a = JSON.stringify(ix.blast('Run', { depth: 3, file: 'a.go', expandUnverified: true }));
            const b = JSON.stringify(ix.blast('Run', { depth: 3, file: 'a.go', expandUnverified: true }));
            assert.strictEqual(a, b);
        } finally { rm(d); }
    });
});

describe('tree contract: trace down callee account', () => {
    it('uncertain method calls become visible unverified callee entries', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': `
function helperOne() { return 1; }
class Store { get(k) { return k; } }
class Cache { get(k) { return k; } }
function work(m) {
    helperOne();
    return m.get('x');
}
module.exports = { work, Store, Cache, helperOne };
`,
        });
        try {
            const ix = idx(d);
            const t = ix.trace('work', { depth: 1 });
            assert.ok(t.tree.calleeAccount, 'node carries its callee account');
            const acct = t.tree.calleeAccount;
            assert.ok(acct.conserved, 'callee account conserved: ' + JSON.stringify(acct));
            assert.ok(acct.unverified >= 1, 'm.get(...) is an unverified site');
            assert.ok(t.tree.unverifiedCallees.some(u => u.name === 'get'),
                'unverified callee listed: ' + JSON.stringify(t.tree.unverifiedCallees));
            assert.ok(t.tree.children.some(c => c.name === 'helperOne'), 'confirmed callee in trunk');
            // Rollup arithmetic
            const cs = t.treeAccount.callSites;
            assert.strictEqual(cs.total, cs.confirmed + cs.unverified + cs.external + cs.excluded + cs.filtered);
            // Text shows the unverified leaf
            const text = output.formatTrace(t);
            assert.ok(text.includes('[unverified] get'), text);
            assert.ok(text.includes('CALLEE ACCOUNT:'), text);
        } finally { rm(d); }
    });

    it('trace up: unverified callers render in the frontier, confirmed in CALLED BY', () => {
        const d = tmp({
            'go.mod': 'module example.com/m\n',
            'iface.go': 'package m\n\ntype Runner interface { Run() }\n',
            'a.go': 'package m\n\ntype A struct{}\n\nfunc (a A) Run() {}\n',
            'b.go': 'package m\n\ntype B struct{}\n\nfunc (b B) Run() {}\n',
            'use.go': 'package m\n\nfunc Dispatch(r Runner) { r.Run() }\n\nfunc Direct() { (A{}).Run() }\n',
        });
        try {
            const ix = idx(d);
            const t = ix.trace('Run', { direction: 'up', depth: 1, file: 'a.go' });
            assert.ok(t.unverifiedFrontier && t.unverifiedFrontier.length >= 1,
                'dispatch caller in frontier: ' + JSON.stringify(t.unverifiedFrontier));
            assert.ok(t.account, 'root account present');
            assert.ok(t.account.conserved, 'root account conserved');
        } finally { rm(d); }
    });
});

// fix #228 (bug-hunt campaign 2026-07-02): diffImpact old-side symbol identity.
// extractCallableSymbols must normalize like indexFile (receiver-derived
// className for Go/Rust methods, NON_CALLABLE_TYPES filter for fields) and
// deleted lines must be attributed via the OLD parse's ranges — three cells
// (go/java/rust) independently hit modified-method-misclassified-as-new,
// phantom-deleted fields, and untouched-function-marked-modified.
describe('fix #228: diffImpact old-side identity and deletion attribution', () => {
    function gitInit(dir) {
        execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
        execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
        execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
    }

    it('a modified Go method is MODIFIED (with callers), never new or deleted', () => {
        const dir = tmp({
            'go.mod': 'module scratch',
            'lib.go': [
                'package main', '',
                'type Server struct {', '\tn int', '}', '',
                'func (s *Server) Run(x int) error {', '\t_ = x', '\treturn nil', '}',
            ].join('\n'),
            'app.go': [
                'package main', '',
                'func main() {', '\ts := &Server{}', '\t_ = s.Run(3)', '}',
            ].join('\n'),
        });
        try {
            gitInit(dir);
            const libPath = path.join(dir, 'lib.go');
            fs.writeFileSync(libPath, fs.readFileSync(libPath, 'utf-8').replace('\t_ = x', '\t_ = x // touched'));
            const index = idx(dir);
            const { ok, result } = execute(index, 'diffImpact', { base: 'HEAD' });
            assert.ok(ok);
            assert.ok(result.functions.some(f => f.name === 'Run'), 'Run must be in MODIFIED functions');
            const run = result.functions.find(f => f.name === 'Run');
            assert.ok(run.callers.some(c => c.relativePath === 'app.go'), 'the s.Run(3) caller must be found');
            assert.strictEqual(result.newFunctions.length, 0, 'no phantom new functions');
            assert.strictEqual(result.deletedFunctions.length, 0, 'no phantom deleted functions (fields/methods)');
        } finally { rm(dir); }
    });

    it('deleting one function does not mark its neighbor modified nor delete fields', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'd.py': 'def keeper(x):\n    return x\n\ndef goner(y):\n    return y\n',
        });
        try {
            gitInit(dir);
            fs.writeFileSync(path.join(dir, 'd.py'), 'def keeper(x):\n    return x\n');
            const index = idx(dir);
            const { ok, result } = execute(index, 'diffImpact', { base: 'HEAD' });
            assert.ok(ok);
            assert.strictEqual(result.functions.length, 0, 'keeper untouched — not modified');
            assert.deepStrictEqual(result.deletedFunctions.map(f => f.name), ['goner']);
        } finally { rm(dir); }
    });

    it('deleted-but-still-called functions carry remainingCallSites (check counts them)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function keeper(x) { return x; }\nfunction victim(a, b) { return a + b; }\nmodule.exports = { keeper, victim };',
            'app.js': 'const { keeper, victim } = require("./lib");\nfunction main() { return keeper(victim(1, 2)); }',
        });
        try {
            gitInit(dir);
            fs.writeFileSync(path.join(dir, 'lib.js'),
                'function keeper(x) { return x; }\nmodule.exports = { keeper };');
            const index = idx(dir);
            const { ok, result } = execute(index, 'diffImpact', { base: 'HEAD' });
            assert.ok(ok);
            const victim = result.deletedFunctions.find(f => f.name === 'victim');
            assert.ok(victim, 'victim reported deleted');
            assert.strictEqual(victim.remainingCallSites.length, 1, 'the remaining app.js call site is surfaced');
            assert.strictEqual(victim.remainingCallSites[0].relativePath, 'app.js');
            assert.strictEqual(victim.remainingCallSites[0].line, 2);
        } finally { rm(dir); }
    });
});

describe('check CLI exit codes distinguish could-not-run from clean', () => {
    const CLI_ENTRY = path.join(__dirname, '..', 'cli', 'index.js');

    function runCheckExit(cwd, extraArgs) {
        try {
            execFileSync('node', [CLI_ENTRY, '.', 'check', ...extraArgs, '--no-cache'],
                { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
            return 0;
        } catch (e) {
            return e.status;
        }
    }

    it('exits 2 outside git and for a bad base ref; 0 for a clean tree', () => {
        const dir = tmp({
            'package.json': '{"name":"exitcodes"}',
            'a.js': 'function a() { return 1; }',
        });
        try {
            assert.strictEqual(runCheckExit(dir, []), 2, 'non-git directory must exit 2');

            execFileSync('git', ['init', '-q'], { cwd: dir });
            execFileSync('git', ['-c', 'user.email=t@t.t', '-c', 'user.name=t', 'add', '.'], { cwd: dir });
            execFileSync('git', ['-c', 'user.email=t@t.t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'], { cwd: dir });

            assert.strictEqual(runCheckExit(dir, ['--base=zzz-no-such-ref']), 2,
                'invalid base ref must exit 2');
            assert.strictEqual(runCheckExit(dir, []), 0, 'clean tree exits 0');
        } finally { rm(dir); }
    });
});

describe('unverified rows: --top and --all set the rows of every unverified list', () => {
    const { formatPublicText, formatPublicJson } = require('../core/output/public');
    const fixture = () => {
        const lines = ['class A:', '    def run(self): return 1', 'class B:', '    def run(self): return 2'];
        for (let i = 0; i < 14; i++) lines.push(`def f${i}(x):`, '    x.run()');
        return tmp({ 'a.py': lines.join('\n') + '\n' });
    };
    const rows = text => text.split('\n').filter(line => /a\.py:\d+ \[f\d+\]/.test(line));
    const text = (index, command, params, surface) => {
        const response = execute(index, command, { name: 'a.py:2:run', ...params });
        assert.ok(response.ok, JSON.stringify(response.error));
        return formatPublicText(command, response.result, params, { ...response, ...(surface && { surface }) });
    };

    for (const [command, params] of [['impact', {}], ['show', { sections: 'callers' }]]) {
        it(`${command}: ten rows by default, --top rows with --top, every row with --all`, () => {
            const dir = fixture();
            try {
                const index = idx(dir);
                const byDefault = text(index, command, params);
                assert.equal(rows(byDefault).length, 10);
                assert.match(byDefault, /\(\+4 more unverified — use --all\)/);
                assert.match(byDefault, /UNVERIFIED[^\n]*\(14\)/);

                const three = text(index, command, { ...params, top: 3 });
                assert.equal(rows(three).length, 3);
                assert.match(three, /\(\+11 more unverified — use --all\)/);
                assert.match(three, /UNVERIFIED[^\n]*\(14\)/, 'the header keeps the full count');

                // Rows past the default ten carry their caller and line text too.
                const twelve = text(index, command, { ...params, top: 12 });
                assert.equal(rows(twelve).length, 12);
                assert.equal(rows(twelve).filter(line => line.includes('x.run()')).length, 12);
                assert.match(twelve, /\(\+2 more unverified — use --all\)/);

                const all = text(index, command, { ...params, all: true });
                assert.equal(rows(all).length, 14);
                assert.equal(rows(all).filter(line => line.includes('x.run()')).length, 14);
                assert.doesNotMatch(all, /more unverified/);

                assert.match(text(index, command, params, 'mcp'), /\(\+4 more unverified — use all=true\)/);
            } finally { rm(dir); }
        });
    }

    it('impact --limit sets the rows as --top does', () => {
        const dir = fixture();
        try {
            assert.equal(rows(text(idx(dir), 'impact', { limit: 4 })).length, 4);
        } finally { rm(dir); }
    });

    it('target-less impact carries row limits and enriches every displayed diff site (fix #498)', () => {
        const { execFileSync } = require('child_process');
        const dir = fixture();
        try {
            const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
            git(['init', '-q']);
            git(['add', '.']);
            git(['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'baseline']);
            const file = path.join(dir, 'a.py');
            fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('return 1', 'return 10'));
            const index = idx(dir);
            for (const [params, expected] of [[{}, 10], [{ top: 3 }, 3], [{ limit: 4 }, 4], [{ top: 12 }, 12], [{ all: true }, 14]]) {
                const response = execute(index, 'impact', params);
                assert.ok(response.ok, response.error);
                const rendered = formatPublicText('impact', response.result, params, response);
                assert.equal(rows(rendered).length, expected, JSON.stringify(params));
                assert.equal(rows(rendered).filter(line => line.includes('x.run()')).length, expected);
                assert.match(rendered, /Unverified call sites \(14\)/);
                const data = JSON.parse(formatPublicJson('impact', response.result, params, response)).data;
                assert.equal(data.functions[0].unverifiedCallers.length, 14);
                for (const site of data.functions[0].unverifiedCallers.slice(0, expected)) {
                    assert.match(site.content, /x\.run\(\)/);
                    assert.match(site.callerName, /^f\d+$/);
                }
            }
        } finally { rm(dir); }
    });

    it('the rows printed never change the account or the JSON sites', () => {
        const dir = fixture();
        try {
            const index = idx(dir);
            const sites = params => {
                const response = execute(index, 'impact', { name: 'a.py:2:run', ...params });
                const data = JSON.parse(formatPublicJson('impact', response.result, params, response)).data;
                return { account: data.account, sites: data.unverifiedSites.map(site => `${site.file}:${site.line}:${site.reason}`) };
            };
            const base = sites({});
            assert.equal(base.sites.length, 14);
            assert.deepEqual(sites({ top: 3 }), base);
            assert.deepEqual(sites({ all: true }), base);
        } finally { rm(dir); }
    });

    it('the about summary takes the same rows', () => {
        const dir = fixture();
        try {
            const index = idx(dir);
            const top = params => execute(index, 'about', { name: 'a.py:2:run', ...params }).result.callers.unverified;
            assert.deepEqual([top({}).total, top({}).top.length], [14, 10]);
            assert.equal(top({ top: 12 }).top.filter(site => site.expression).length, 12);
            assert.equal(top({ all: true }).top.filter(site => site.expression).length, 14);
        } finally { rm(dir); }
    });
});

describe('fix #550: command flags bound the selected answer and its metadata', () => {
    it('deps uses shortest depths and excludes entire paths, including detailed lists and resource reads', () => {
        const dir = tmp({
            'package.json': '{}',
            'root.js': "require('./a'); require('./b'); require('./ignored');\nrequire('fs').readFileSync(__dirname + '/ignored.js');",
            'a.js': "require('./b');",
            'b.js': "require('./leaf');",
            'leaf.js': 'module.exports = 1;',
            'ignored.js': "require('./hidden'); require('./root');",
            'hidden.js': 'module.exports = 2;',
        });
        try {
            const index = idx(dir);
            const params = { file: './root.js', detailed: true, depth: 2, exclude: 'ignored' };
            const response = execute(index, 'deps', params);
            assert.ok(response.ok, response.error);
            const { graph, imports, importers, resourceReads } = response.result;
            assert.deepStrictEqual(graph.nodes.map(n => [n.relativePath, n.depth]),
                [['root.js', 0], ['a.js', 1], ['b.js', 1], ['leaf.js', 2]]);
            assert.strictEqual(graph.depthTruncated, false);
            assert.ok(!imports.some(row => row.resolved === 'ignored.js'));
            assert.deepStrictEqual(importers, []);
            assert.ok(!resourceReads);
            const text = output.formatPublicText('deps', response.result, params, response);
            assert.match(text, /leaf\.js/);
            assert.doesNotMatch(text, /ignored|hidden|Depth limited/);
            const cut = execute(index, 'deps', { file: 'b.js', direction: 'imports', depth: 0, exclude: 'leaf' });
            assert.strictEqual(cut.result.graph.depthTruncated, false);
            const zero = execute(index, 'deps', { file: 'root.js', detailed: true, depth: 0 });
            assert.match(output.formatPublicText('deps', zero.result, { depth: 0 }, zero), /Only the root is shown/);
        } finally { rm(dir); }
    });

    it('uses a single endpoint limit for inventory, bridges, and unmatched rows', () => {
        const dir = tmp({
            'package.json': '{}',
            'server.js': "const express = require('express'); const app = express();\napp.get('/one', h);\napp.get('/two', h);\napp.get('/three', h);\napp.get('/four', h);\nfunction h() {}",
            'client.js': "function get() { fetch('/one'); fetch('/two'); fetch('/missing'); }",
            'other.js': "function possible(client) { client.get('/uncertain'); }",
        });
        try {
            const index = idx(dir);
            const request = params => {
                const r = execute(index, 'endpoints', params);
                assert.ok(r.ok, r.error);
                return JSON.parse(output.formatPublicJson('endpoints', r.result, params, r));
            };
            const all = request({});
            assert.strictEqual(all.data.routes.length, 4);
            assert.strictEqual(all.data.requests.length, 3);
            assert.strictEqual(all.data.uncertainRequests.length, 1);
            const single = request({ limit: 1 });
            assert.strictEqual(single.data.routes.length + single.data.requests.length + single.data.uncertainRequests.length, 1);
            assert.strictEqual(single.meta.total, 8);
            assert.strictEqual(single.meta.shown, 1);
            assert.strictEqual(single.meta.truncated, true);
            assert.strictEqual(request({ serverOnly: true, limit: 3 }).data.routes.length, 3);
            const pair = request({ bridge: true, limit: 1 });
            assert.strictEqual(pair.meta.total, 5);
            assert.strictEqual(pair.data.bridges.length, 1);
            assert.strictEqual(pair.data.unmatchedRequests.length + pair.data.unmatchedRoutes.length, 0);
            assert.strictEqual(pair.data.routes.length, 1);
            assert.strictEqual(pair.data.requests.length, 1);
            const lone = request({ unmatched: true, serverOnly: true, method: 'get', limit: 1 });
            assert.strictEqual(lone.meta.total, 2);
            assert.deepStrictEqual(lone.data.routes, lone.data.unmatchedRoutes);
            assert.deepStrictEqual(lone.data.requests, []);
            assert.strictEqual(lone.data.routes[0].path, '/three');
            assert.strictEqual(request({ bridge: true, exclude: 'client' }).data.unmatchedRoutes.length, 4);
            assert.strictEqual(request({ bridge: true, file: 'client.js', framework: 'express' }).data.bridges.length, 0);
            const empty = { clientOnly: true, prefix: '/nope' };
            const r = execute(index, 'endpoints', empty);
            assert.match(output.formatPublicText('endpoints', r.result, empty, r), /Client Requests: 0/);
            for (const filter of [{ file: './server.js' }, { exclude: 'other' }, { framework: 'express' }]) {
                assert.deepStrictEqual(request(filter).data.uncertainRequests, []);
            }
        } finally { rm(dir); }
    });

    it('preserves a type handle, test defaults, and scoped search totals', () => {
        const dir = tmp({
            'package.json': '{}',
            'src/types.ts': 'interface Item { x: number }\ninterface Item { y: string }\n',
            'test/types.test.ts': 'interface Item { z: string }\n',
        });
        try {
            const index = idx(dir);
            const find = opts => execute(index, 'find', { name: 'Item', type: 'type', ...opts }).result;
            assert.strictEqual(find({}).length, 3);
            assert.strictEqual(find({ includeTests: false }).length, 2);
            assert.deepStrictEqual(find({ name: './src/types.ts:2:Item' }).map(m => m.startLine), [2]);
            const params = { type: 'interface', limit: 1, top: 3, in: './src', file: './src/types.ts' };
            const r = execute(index, 'search', params);
            assert.ok(r.ok, r.error);
            const { meta } = JSON.parse(output.formatPublicJson('search', r.result, params, r));
            assert.strictEqual(meta.totalMatches, 2);
            assert.strictEqual(meta.shownMatches, 1);
            assert.strictEqual(meta.truncatedMatches, 1);
            assert.strictEqual(meta.truncated, true);
            assert.strictEqual(meta.limit, 1);
        } finally { rm(dir); }
    });

    it('explains omitted projections and applies explicit test exclusions to show', () => {
        const dir = tmp({
            'package.json': '{}',
            'src/lib.js': 'export function save() {}',
            'test/lib.test.js': "import {save} from '../src/lib';\nfunction testSave() { save(); }",
        });
        try {
            const index = idx(dir);
            const show = params => execute(index, 'show', { name: 'save', file: './src/lib.js', ...params });
            assert.strictEqual(show({}).result.context.callers.length, 1);
            assert.strictEqual(show({ includeTests: false }).result.context.callers.length, 0);
            assert.match(show({ diverse: true }).note, /--sections=example/);
            const repo = execute(index, 'repo', { hot: true, detailed: true });
            assert.match(repo.note, /--sections=files/);
            assert.match(repo.note, /--sections=stats/);
        } finally { rm(dir); }
    });

    it('refuses inputs that would silently broaden scope or discard filters', () => {
        for (const [command, p] of [
            ['find', { name: 'x', file: '' }], ['repo', { in: ' ' }], ['repo', { exclude: [''] }],
            ['trace', { name: 'x', expandUnverified: true }], ['source', { name: 'x.js:1', line: 2 }],
            ['check', { name: 'x', strict: true }], ['impact', { line: 1 }], ['impact', { exclude: 'spec' }],
            ['endpoints', { bridge: true, serverOnly: true }], ['search', { type: 'call', param: 'x' }],
            ['search', { type: 'function', regex: true, term: '^x' }], ['search', { receiver: 'db', context: 1 }],
        ]) {
            const r = execute({}, command, p);
            assert.strictEqual(r.ok, false, JSON.stringify(p));
            assert.ok(!r.internalError, r.error);
            assert.match(r.error, /--/);
        }
    });
});
