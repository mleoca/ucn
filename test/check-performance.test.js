'use strict';

require('./helpers/cache-root');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { tmp, rm, idx } = require('./helpers');
const { execute } = require('../core/execute');
const { createTestModel } = require('../core/test-units');

function repository(files) {
    const dir = tmp(files);
    for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-qm', 'base']]) {
        execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test',
            '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
        { cwd: dir, stdio: 'pipe' });
    }
    return dir;
}

function check(index, full) {
    const original = index.affectedTests;
    if (full) {
        index.affectedTests = function(name, options) {
            return original.call(this, name, { ...options, _testSitesOnly: false });
        };
    }
    try {
        const answer = execute(index, 'check', { base: 'HEAD' });
        assert.ok(answer.ok, JSON.stringify(answer.error));
        return answer.result;
    } finally { index.affectedTests = original; }
}

describe('fix #503: aggregate check test units once, preserving the full answer', () => {
    const fixtures = [
        {
            name: 'same-line JavaScript tests and confirmed/possible sites', file: 'lib.js',
            files: {
                'package.json': '{"type":"module"}',
                'lib.js': 'export function leaf(){return 1;}\nexport function second(){return 1;}\n',
                'test/shared.test.js': "import test from 'node:test';\nimport {leaf, second} from '../lib.js';\ntest('first',()=>leaf()); test('unrelated',()=>9); test('second',()=>second());\n",
                'test/possible.test.js': "import test from 'node:test';\nfunction invoke(value){value.leaf();}\ntest('possible',()=>invoke({leaf(){return 1;}}));\n",
            }, expected: 2,
        },
        {
            name: 'Python inherited shared bodies and conditional tests', file: 'library.py',
            files: {
                'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths=["tests"]\n',
                'library.py': 'def leaf() -> int:\n    return 1\n\ndef second() -> int:\n    return 1\n',
                'Base.py': 'from library import leaf, second\nclass Base:\n    def test_shared(self):\n        assert leaf() + second() == 2\n',
                'tests/test_inherited.py': 'from Base import Base\nclass TestFirst(Base):\n    pass\nclass TestSecond(Base):\n    pass\n',
                'tests/test_conditional.py': 'import pytest\nimport os\nfrom library import leaf\n@pytest.mark.skipif("os.getenv(\'SKIP_OPTIONAL\')")\ndef test_conditional():\n    assert leaf() == 1\n',
            }, expected: 3,
        },
        {
            name: 'Go same-line test declarations', file: 'lib.go',
            files: {
                'go.mod': 'module positions\n\ngo 1.20\n',
                'lib.go': 'package positions\nfunc leaf() int { return 1 }\n',
                'lib_test.go': 'package positions\nimport "testing"\nfunc TestTarget(t *testing.T) { leaf() }; func TestUnrelated(t *testing.T) {}\n',
            }, expected: 1,
        },
        {
            name: 'Rust conditional test attributes', file: 'src/lib.rs',
            files: {
                'Cargo.toml': '[package]\nname="positions"\nversion="0.1.0"\nedition="2021"\n[features]\noptional=[]\n',
                'src/lib.rs': 'fn leaf() -> i32 { 1 }\n#[cfg(test)] mod tests { use super::*; #[test] fn target() { leaf(); } #[cfg_attr(feature="optional", test)] fn conditional() { leaf(); } #[test] fn unrelated() {} }\n',
            }, expected: 2,
        },
        {
            name: 'JUnit inherited test body', file: 'Lib.java',
            files: {
                'Lib.java': 'class Lib { static int leaf() { return 1; } }\n',
                'Base.java': 'import org.junit.jupiter.api.Test;\nclass Base { @Test void target() { Lib.leaf(); } }\n',
                'ChildTest.java': 'class ChildTest extends Base {}\n',
            }, expected: 2,
        },
    ];

    for (const fixture of fixtures) {
        it(fixture.name, () => {
            const dir = repository(fixture.files);
            try {
                fs.writeFileSync(path.join(dir, fixture.file), fixture.files[fixture.file].replace(/return 1|\{ 1 \}/g,
                    text => text === 'return 1' ? 'return 2' : '{ 2 }'));
                const index = idx(dir);
                const answer = check(index, false);
                assert.deepStrictEqual(answer, check(index, true), 'full public projection and aggregate projection agree');
                assert.strictEqual(answer.totalTests, fixture.expected);
                assert.deepStrictEqual(check(index, false), answer, 'a subsequent operation retains the same answer');
                index.saveCache(); index.saveUsageCache();
                const { ProjectIndex } = require('../core/project');
                const loaded = new ProjectIndex(dir);
                assert.strictEqual(loaded.loadCache(), true);
                assert.deepStrictEqual(check(loaded, false), answer, 'a cache load retains the same answer');
                assert.deepStrictEqual(check(loaded, true), answer);
                fs.writeFileSync(path.join(dir, fixture.file), fixture.files[fixture.file]);
                index.build(null, { quiet: true });
                const rebuilt = check(index, false);
                assert.deepStrictEqual(rebuilt, check(index, true));
                assert.deepStrictEqual(rebuilt, check(idx(dir), false), 'rebuild discards the previous selection');
            } finally { rm(dir); }
        });
    }

    it('does not construct per-root unit descriptions before check links their union', () => {
        const dir = tmp({
            'package.json': '{"type":"module"}',
            'lib.js': 'export function leaf(){return 1;}\n',
            'test/shared.test.js': "import test from 'node:test';\nimport {leaf} from '../lib.js';\ntest('target',()=>leaf());\n",
        });
        try {
            const index = idx(dir), model = createTestModel(index);
            const describeUnit = model.describe;
            let descriptions = 0;
            model.describe = (...args) => { descriptions++; return describeUnit(...args); };
            const sites = index.affectedTests('leaf', { file: 'lib.js', _testModel: model, _testSitesOnly: true });
            assert.strictEqual(descriptions, 0);
            const full = index.affectedTests('leaf', { file: 'lib.js', _testModel: model });
            assert.ok(descriptions > 0);
            assert.deepStrictEqual(sites.testFiles.map(row => ({ file: row.file, matches: row.matches })),
                full.testFiles.map(row => ({ file: row.file, matches: row.matches })));
        } finally { rm(dir); }
    });
});

describe('fix #501: stop namespace inventory after an all-identities effect', () => {
    const { pythonProjectIdentityAffected } = require('../core/python-binding-identity');
    const identities = ['builtins.property', 'builtins.classmethod', 'typing.Generic'];
    const answers = index => {
        index._beginOp();
        try { return identities.map(identity => pythonProjectIdentityAffected(index, identity)); }
        finally { index._endOp(); }
    };

    it('retains every answer without reading files after a wildcard', () => {
        const dir = tmp({
            'a.py': 'def expose(value):\n    return vars(value)\n',
            'z.py': 'import builtins\ndef register(fn): return fn\nbuiltins.property=register\n',
        });
        try {
            const index = idx(dir), visited = [];
            const read = index._readFile.bind(index);
            index._readFile = (...args) => { visited.push(path.basename(args[0])); return read(...args); };
            assert.deepStrictEqual(answers(index), [true, true, true]);
            assert.deepStrictEqual(visited, ['a.py'], 'remaining files cannot affect an already universal answer');
        } finally { rm(dir); }
    });

    it('reads later mutators again after repair, including a cache-loaded index', () => {
        const wildcard = 'def expose(value):\n    return vars(value)\n';
        const clean = 'def expose(value):\n    return value\n';
        const dir = tmp({
            'a.py': wildcard,
            'z.py': 'import builtins\ndef register(fn): return fn\nbuiltins.property=register\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(answers(index), [true, true, true]);
            index.saveCache();
            const { ProjectIndex } = require('../core/project');
            const loaded = new ProjectIndex(dir);
            assert.strictEqual(loaded.loadCache(), true);
            assert.deepStrictEqual(answers(loaded), [true, true, true]);
            fs.writeFileSync(path.join(dir, 'a.py'), clean);
            for (const current of [index, loaded]) {
                current.build(null, { quiet: true });
                const visited = [];
                const read = current._readFile.bind(current);
                current._readFile = (...args) => { visited.push(path.basename(args[0])); return read(...args); };
                assert.deepStrictEqual(answers(current), [true, false, false]);
                assert.deepStrictEqual(visited, ['a.py', 'z.py'], 'a specific effect must not hide later files');
                current._readFile = read;
            }
            fs.writeFileSync(path.join(dir, 'z.py'), 'import builtins\n');
            loaded.build(null, { quiet: true });
            assert.deepStrictEqual(answers(loaded), [false, false, false]);
            assert.deepStrictEqual(answers(loaded), answers(idx(dir)), 'no wildcard survives its source repair');
        } finally { rm(dir); }
    });
});

// A function of several thousand statements and calls that all share names
// (`total`, `seen`, `index`, `item`), nested two levels deep: every call
// depends on nearly every statement of the body.
function largeFunctionSource(blocks) {
    const lines = [
        'function step(item, index, seen) { return item ? index.weight + seen.size : 0; }',
        'function note(total, item) { return total + (item ? 1 : 0); }',
        'function large(index, options) {',
        '  const seen = new Set();',
        '  let total = 0;',
    ];
    for (let i = 0; i < blocks; i++) {
        lines.push(
            `  if (options.flag${i % 7}) {`,
            `    for (const item of index.items${i % 11}) {`,
            '      total += step(item, index, seen);',
            '      if (seen.has(item)) { total = note(total, item); continue; }',
            '      seen.add(item);',
            '    }',
            '  }');
    }
    lines.push('  return total;', '}', 'module.exports = { large, step, note };', '');
    return lines.join('\n');
}

// One statement of the middle block changed.
function changeOneLine(source) {
    const lines = source.split('\n');
    const at = lines.findIndex((line, i) => i > lines.length / 2 && line.includes('total += step(item, index, seen);'));
    lines[at] = lines[at].replace('step(item, index, seen);', 'step(item, index, seen) + 1;');
    return lines.join('\n');
}

describe('fix #514: a change inside a very large function is compared in bounded memory', () => {
    const CLI = path.join(__dirname, '..', 'cli', 'index.js');

    it('check and impact --base answer for one changed line under a 256 MB heap', () => {
        const source = largeFunctionSource(600);
        const dir = repository({ 'package.json': '{"name":"generated","version":"1.0.0"}\n', 'large.js': source });
        try {
            fs.writeFileSync(path.join(dir, 'large.js'), changeOneLine(source));
            for (const command of ['check', 'impact']) {
                const run = spawnSync(process.execPath, ['--max-old-space-size=256', CLI, dir, command,
                    '--base=HEAD', '--json', '--no-cache'], { encoding: 'utf8', timeout: 120000, maxBuffer: 1 << 26 });
                assert.ok(!run.error, `${command}: ${run.error && run.error.message}`);
                assert.doesNotMatch(run.stderr, /heap limit|out of memory/i, `${command} ran out of memory`);
                const data = JSON.parse(run.stdout).data;
                if (command === 'check') {
                    const item = data.changed.find(entry => entry.name === 'large');
                    assert.strictEqual(item && item.kind, 'modified');
                } else {
                    assert.deepStrictEqual(data.functions.map(fn => fn.name), ['large']);
                }
            }
        } finally { rm(dir); }
    });

    it('one changed statement changes every call that depends on it, and the call keys stay the size of the calls', () => {
        const { callableContract, classifyChange, parseRevision } = require('../core/change-kinds');
        const source = largeFunctionSource(40);
        const range = text => {
            const lines = text.split('\n');
            return { startLine: lines.indexOf('function large(index, options) {') + 1, endLine: lines.lastIndexOf('}') + 1 };
        };
        const contract = text => callableContract(parseRevision(text, 'javascript'), 'javascript', range(text));
        const before = contract(source);
        const calls = before.outgoingCalls.length;
        assert.strictEqual(calls, 1 + 40 * 4);
        // Each call holds its own tokens, not a copy of the statements around it.
        const keyText = before.outgoingCalls.reduce((sum, call) => sum + call.key.length, 0);
        assert.ok(keyText < source.length * 20, `call keys hold ${keyText} characters for a ${source.length}-character body`);
        assert.strictEqual(classifyChange(before, contract(source), 'javascript').changedCalls.length, 0);
        const changed = classifyChange(before, contract(changeOneLine(source)), 'javascript');
        assert.strictEqual(changed.changedCalls.length, calls, 'every call reaches the changed statement through a shared name');
        // A contract compared twice gives the same answer.
        assert.strictEqual(classifyChange(before, contract(changeOneLine(source)), 'javascript').changedCalls.length, calls);
    });
});

describe('fix #588: one test location per reviewed callable', () => {
    function reviewed(files, file, after) {
        const dir = repository(files);
        try {
            fs.writeFileSync(path.join(dir, file), after);
            const index = idx(dir);
            const result = check(index, false);
            assert.deepStrictEqual(result, check(index, true), 'physical sites and the full projection agree');
            return result.changed.filter(item => item.verdict === 'review');
        } finally { rm(dir); }
    }

    it('prefers direct anonymous tests through aliases, resolving several tests on one line', () => {
        const lib = 'export function leaf(price) {return price;}\nexport function second(qty) {return qty;}\n';
        const rows = reviewed({
            'package.json': '{"type":"module"}',
            'lib.ts': lib,
            'order.ts': "import { leaf } from './lib.ts';\nexport function due(n) { return leaf(n) + 1; }\n",
            'tests/a.test.ts': "import test from 'node:test';\nimport {due} from '../order.ts';\ntest('invoice',()=>due(1));\n",
            'tests/price.test.ts': "import test from 'node:test';\nimport {leaf as rate, second} from '../lib.ts';\n" +
                "test('skipped', {skip:true},()=>rate(9));\ntest('first',()=>rate(1)); test('other',()=>second(1));\n",
        }, 'lib.ts', lib.replace('(price)', '(price = 2)').replace('(qty)', '(qty = 2)'));
        assert.deepStrictEqual(rows.map(row => [row.name, row.testSite]), [
            ['leaf', { file: 'tests/price.test.ts', line: 4, name: 'first', matchType: 'call', direct: true }],
            ['second', { file: 'tests/price.test.ts', line: 4, name: 'other', matchType: 'call', direct: true }],
        ]);
    });

    it('keeps the confirmed alias or last hop for each symbol before merging test files', () => {
        const lib = 'def quote(cents: int) -> int:\n    return cents\n\ndef fee(cents: int) -> int:\n    return cents + 99\n';
        const rows = reviewed({
            'lib.py': lib,
            'invoice.py': 'from lib import fee\n\ndef total_due(n):\n    return fee(n)\n',
            'tests/test_setup.py': 'from lib import fee\n\ncached = fee(350)\n\ndef test_cached():\n    assert cached == 449\n',
            'tests/test_prices.py': 'from invoice import total_due\nfrom lib import quote as price\n\n' +
                'def test_total():\n    assert total_due(350) == 449\n\ndef test_rate():\n    assert price(350) == 350\n',
        }, 'lib.py', lib.replaceAll('-> int', '-> float'));
        assert.deepStrictEqual(rows.map(row => [row.name, row.testSite]), [
            ['quote', { file: 'tests/test_prices.py', line: 8, column: 11, name: 'test_rate', matchType: 'call', direct: true }],
            ['fee', { file: 'tests/test_prices.py', line: 5, column: 11, name: 'test_total', matchType: 'call', direct: false, via: 'total_due' }],
        ]);
    });

    it('never promotes possible evidence, file-level setup or synthetic headers to a direct test', () => {
        const { reviewTestSite } = require('../core/check-test-site');
        const dir = tmp({
            'lib.py': 'def quote(cents):\n    return cents\n',
            'tests/test_rates.py': 'from lib import quote\n\ncached = quote(350)\n\ndef test_rate():\n    assert quote(350) == cached\n',
        });
        try {
            const index = idx(dir);
            const model = createTestModel(index);
            const fn = { name: 'quote' };
            const answer = index.affectedTests(fn.name, { file: 'lib.py', _testModel: model, _testSitesOnly: true });
            const original = structuredClone(answer);
            model.describe = () => assert.fail('the review should not project test descriptions');
            model.runsAt = () => assert.fail('the review should not re-link units');
            // Same spelling with no confirmed caller position is an unknown route.
            const site = reviewTestSite(index, model, fn, answer);
            assert.deepStrictEqual(site, { file: 'tests/test_rates.py', line: 6, column: 11, name: 'test_rate', matchType: 'call' });
            assert.deepStrictEqual(answer, original, 'the aggregate still sees the original evidence');
            const matches = answer.testFiles[0].matches.map(match =>
                match.line === 6 ? { ...match, evidenceTier: 'unverified' } : match);
            assert.strictEqual(reviewTestSite(index, model, fn, { testFiles: [{ ...answer.testFiles[0], matches }] }), null);
        } finally { rm(dir); }
    });

    it('does not present a fixture, skipped, conditional or uncertain use as the test to inspect', () => {
        const lib = 'def quote(cents: int) -> int:\n    return cents\n';
        const dir = repository({
            'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths=["tests"]\n',
            'lib.py': lib,
            'tests/conftest.py': 'import pytest\nfrom lib import quote\n\n@pytest.fixture\ndef subtotal():\n    return quote(350)\n',
            'tests/test_rates.py': 'import pytest\nfrom lib import quote\n\n' +
                '@pytest.mark.skip(reason="disabled")\ndef test_skipped():\n    assert quote(350) == 350\n\n' +
                '@pytest.mark.skipif("flag")\ndef test_optional():\n    assert quote(350) == 350\n',
            'tests/test_doubles.py': 'def test_doubles(pricing):\n    assert pricing.quote(350) == 350\n',
        });
        try {
            fs.writeFileSync(path.join(dir, 'lib.py'), lib.replace('-> int', '-> float'));
            const index = idx(dir);
            const result = check(index, false);
            assert.deepStrictEqual(result, check(index, true));
            const [item] = result.changed;
            assert.strictEqual(item.verdict, 'review');
            assert.strictEqual(item.unverifiedCallerCount, 1);
            assert.strictEqual(item.testSite, undefined);
            assert.strictEqual(result.totalTests, 1);
            assert.strictEqual(result.conditionalTests, 1);
            assert.deepStrictEqual(result.supportFiles.map(row => row.file), ['tests/conftest.py']);
        } finally { rm(dir); }
    });
});

describe('fix #595: batch base blobs for changed source files', () => {
    const { readBaseBlobs } = require('../core/base-blobs');
    const { UcnError } = require('../core/errors');
    // The limit cases write over 10 MiB. Feeding that much data through
    // a synchronous child pipe can leave Git waiting for EOF on macOS.
    // Use the fixture's private .git directory and preserve every byte.
    function blob(dir, input) {
        const file = path.join(dir, '.git', 'fixture-blob');
        fs.writeFileSync(file, input);
        try {
            return execFileSync('git', ['hash-object', '-w', '--no-filters', '--', file],
                { cwd: dir, encoding: 'utf8', timeout: 30000 }).trim();
        } finally { fs.unlinkSync(file); }
    }

    function catFileCalls(dir, run) {
        const previous = process.env.GIT_TRACE2_EVENT;
        const trace = path.resolve(dir, '.git', 'events.json');
        try {
            process.env.GIT_TRACE2_EVENT = trace;
            run();
            return fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
                .filter(row => row.event === 'start' && row.argv[1] === 'cat-file').map(row => row.argv[2]);
        } finally {
            if (previous == null) delete process.env.GIT_TRACE2_EVENT;
            else process.env.GIT_TRACE2_EVENT = previous;
        }
    }

    it('uses one Git process for modified and deleted files together', () => {
        const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) =>
            [`lib_${i}.py`, `def operation_${i}() -> int:\n    return ${i}\n`]));
        const dir = repository(files);
        try {
            for (const [file, text] of Object.entries(files)) {
                if (file === 'lib_0.py') fs.unlinkSync(path.join(dir, file));
                else fs.writeFileSync(path.join(dir, file), text.replace('return ', 'return 1 + '));
            }
            const index = idx(dir);
            const calls = catFileCalls(dir, () => {
                const answer = check(index, false);
                assert.strictEqual(answer.changed.filter(row => row.kind === 'modified').length, 11);
                assert.strictEqual(answer.changed.filter(row => row.kind === 'deleted').length, 1);
            });
            assert.deepStrictEqual(calls, ['--batch']);
        } finally { rm(dir); }
    });

    it('fix #764: parses declarations once per modified or deleted base file', () => {
        const old = 'class A:\n    def run(self, n: int) -> int:\n        return n + 1\n';
        const gone = 'class B:\n    def run(self):\n        return 2\n';
        const dir = repository({ 'lib.py': old, 'removed.py': gone });
        const python = require('../languages/python');
        const parse = python.parse;
        try {
            fs.unlinkSync(path.join(dir, 'removed.py'));
            fs.writeFileSync(path.join(dir, 'lib.py'), old.replace('n + 1', 'n + 2'));
            const index = idx(dir);
            const reads = [];
            python.parse = function(source, ...args) {
                if (source === old || source === gone) reads.push(source);
                return parse.call(this, source, ...args);
            };
            const result = check(index, false);
            assert.deepStrictEqual(reads.sort(), [old, gone]);
            assert.ok(result.changed.some(row => row.kind === 'modified'));
            assert.ok(result.changed.some(row => row.kind === 'deleted'));
            // Withhold the declaration callback to force the independent parse.
            const entry = index.fileEntryForContent;
            index.fileEntryForContent = (file, content) => entry.call(index, file, content);
            reads.length = 0;
            assert.deepStrictEqual(check(index, false), result);
            assert.deepStrictEqual(reads.sort(), [old, old, gone, gone]);
        } finally {
            python.parse = parse;
            rm(dir);
        }
    });

    it('fix #764: an include-aware parse cannot stand in for literal declarations', () => {
        const code = '#include "common.hpp"\nLIB_INLINE int get() { return 1; }\n';
        const dir = tmp({ 'common.hpp': '#define LIB_INLINE inline\n', 'lib.cpp': code });
        try {
            const index = idx(dir);
            assert.ok(index._macroDictionary);
            let reused = false;
            const entry = index.fileEntryForContent(path.join(dir, 'lib.cpp'), code, () => { reused = true; });
            assert.ok(entry);
            assert.strictEqual(reused, false);
        } finally { rm(dir); }
    });

    it('fix #598: shares base declarations across verifications only within this diff', () => {
        const signatures = suffix => Array.from({ length: 8 }, (_, i) =>
            `def operation_${i}(x${suffix}):\n    return x\n`).join('\n');
        const callers = Array.from({ length: 8 }, (_, i) =>
            `from lib import operation_${i}\nvalue_${i} = operation_${i}(2)\n`).join('');
        const dir = repository({ 'lib.py': signatures(''), 'use.py': callers });
        const git = (...args) => execFileSync('git', args, { cwd: dir });
        try {
            fs.writeFileSync(path.join(dir, 'lib.py'), signatures(', y'));
            const index = idx(dir);
            let result;
            const calls = catFileCalls(dir, () => { result = check(index, false); });
            assert.deepStrictEqual(calls, ['--batch']);
            assert.strictEqual(result.trust.status, 'BLOCKED');
            assert.strictEqual(result.changed.length, 8);
            for (const item of result.changed) assert.strictEqual(item.signatureMismatches, 1);
            // Compare against the standalone base lookup for every target.
            const verify = index.verify;
            index.verify = function(name, options) {
                return verify.call(this, name, { ...options, _baseDeclarations: undefined });
            };
            assert.deepStrictEqual(check(index, false), result);
            index.verify = verify;
            git('add', 'lib.py');
            fs.writeFileSync(path.join(dir, 'lib.py'), signatures(''));
            const staged = execute(idx(dir), 'check', { staged: true }).result;
            assert.deepStrictEqual(staged.changed, result.changed);
            git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'next');
            fs.writeFileSync(path.join(dir, 'lib.py'), signatures(', y'));
            assert.strictEqual(check(index, false).empty, true, 'unchanged index content now matches HEAD');
            const prior = execute(index, 'check', { base: 'HEAD~1' }).result;
            assert.deepStrictEqual(prior.changed, result.changed, 'a different revision on the same live index');
        } finally { rm(dir); }
    });

    it('frames empty and multibyte SHA-256 blobs by bytes, reads a duplicate object only once and ignores path syntax', t => {
        const dir = tmp({ 'nested/empty.py': '' });
        try {
            try { execFileSync('git', ['init', '-q', '--object-format=sha256'], { cwd: dir, stdio: 'pipe' }); }
            catch (error) {
                if (/unknown option|unsupported|not supported/i.test(String(error.stderr))) return t.skip('Git lacks SHA-256 support');
                throw error;
            }
            const utf8 = '東京\0☀\n' + 'a'.repeat(64) + ' blob 10\n' + '🐍'.repeat(65000);
            const id = blob(dir, utf8);
            assert.strictEqual(id.length, 64);
            // Without deduplication this window would overflow and retry.
            const rows = Array.from({ length: 100 }, (_, i) => ({ oldOid: id, relativePath: `-x\n${i}\t.py` }));
            rows.splice(1, 0, { oldOid: blob(dir, ''), relativePath: 'empty.py' });
            const calls = catFileCalls(dir, () => {
                const get = readBaseBlobs(path.join(dir, 'nested'), rows);
                assert.strictEqual(get(rows[0]), utf8);
                assert.strictEqual(get(rows[1]), '');
                assert.strictEqual(get(rows.at(-1)), utf8);
            });
            assert.deepStrictEqual(calls, ['--batch']);
        } finally { rm(dir); }
    });

    it('splits an overflowing batch and preserves the exact 10 MiB per-file limit', () => {
        const dir = tmp({});
        const limit = 10 * 1024 * 1024;
        try {
            execFileSync('git', ['init', '-q'], { cwd: dir });
            const rows = ['a', 'b', 'c'].map((letter, i) => ({ relativePath: letter + '.py',
                oldOid: blob(dir, letter.repeat(i === 2 ? 4096 : limit)) }));
            const calls = catFileCalls(dir, () => {
                const get = readBaseBlobs(dir, rows);
                for (const [i, row] of rows.entries()) {
                    assert.strictEqual(get(row), row.relativePath[0].repeat(i === 2 ? 4096 : limit));
                }
            });
            assert.deepStrictEqual(calls, ['--batch', '--batch-check', '--batch', '--batch']);
            const tooLarge = { oldOid: blob(dir, 'x'.repeat(limit + 1)), relativePath: 'large.py' };
            assert.throws(() => readBaseBlobs(dir, [tooLarge])(tooLarge), error =>
                error instanceof UcnError && /large\.py.*10 MiB/.test(error.message));
        } finally { rm(dir); }
    });

    it('rejects invalid IDs, missing objects and non-blobs with the affected path', () => {
        const dir = repository({ 'lib.py': 'x = 0\n' });
        try {
            const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
            for (const oldOid of [commit + '\nHEAD', '0'.repeat(commit.length), commit]) {
                const change = { oldOid, relativePath: 'bad\nname.py' };
                assert.throws(() => readBaseBlobs(dir, [change])(change), error =>
                    error instanceof UcnError && error.message.includes('bad\\nname.py'));
            }
        } finally { rm(dir); }
    });
});

describe('fix #623: the check matrix builds only the two trees it checks', () => {
    it('uses a live worktree and a separate, forced Git export even for identical source', () => {
        const { ProjectIndex } = require('../core/project');
        const { materialize, answersFor, answerOf } = require('../eval/run-check-matrix');
        const fixture = {
            base: { 'lib.py': 'def save(text): pass\ndef run(): pass\n' },
            after: { 'lib.py': 'def save(text): pass\ndef run(): save()\n' },
        };
        const root = materialize(fixture);
        const roots = [];
        const build = ProjectIndex.prototype.build;
        try {
            ProjectIndex.prototype.build = function(...args) {
                roots.push(this.root);
                return build.apply(this, args);
            };
            const { worktree, staged } = answersFor(fixture, root);
            assert.deepStrictEqual([answerOf(worktree), answerOf(staged)], ['BLOCKED', 'BLOCKED']);
            assert.strictEqual(roots.length, 2);
            assert.strictEqual(roots[0], root);
            assert.notStrictEqual(roots[1], root);
            assert.ok(!fs.existsSync(roots[1]), 'temporary snapshot was disposed');
        } finally {
            ProjectIndex.prototype.build = build;
            rm(root);
        }
    });
});

describe('fix #630: Python operator peers use a single site lookup table', () => {
    it('matches each operand by exact span without scanning every other call', () => {
        const dir = repository({ 'lib.py': 'def pair(x, y): return x + y\n', 'use.py': 'import lib\n' });
        try {
            const pairs = 40;
            fs.appendFileSync(path.join(dir, 'use.py'), 'def fresh():\n    return (\n' +
                '        lib.pair(1, 2) + lib.pair("a", "b"),\n'.repeat(pairs) + '    )\n');
            const index = idx(dir);
            let reads = 0;
            const findCallees = index.findCallees.bind(index);
            index.findCallees = (...args) => {
                const rows = findCallees(...args);
                for (const row of rows) {
                    if (row.name !== 'pair') continue;
                    row.siteProvenance = row.siteProvenance.map(site => ({
                        ...site, get start() { reads++; return site.start; },
                    }));
                }
                return rows;
            };
            const response = execute(index, 'check', {});
            assert.ok(response.ok);
            const review = response.result.changed.find(item => item.name === 'fresh').outgoingReview;
            assert.strictEqual(review.length, pairs * 2);
            assert.ok(review.every(row => row.reach === 'operator-type-conflict'));
            assert.ok(reads > 0 && reads <= 20 * review.length, `${reads} position reads for ${review.length} calls`);
        } finally { rm(dir); }
    });
});

describe('fix #786: synchronous Git readers always receive EOF', () => {
    const { withGitInput } = require('../core/git-input');

    it('uses the normal stdin pipe outside macOS', () => {
        const input = Buffer.from('path\0other\0');
        const options = withGitInput(input, value => value, 'linux');
        assert.strictEqual(options.input, input);
        assert.deepStrictEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
    });

    it('delivers an unnamed regular file from byte zero, including binary and empty input',
        { skip: process.platform === 'win32' }, () => {
            for (const input of ['', 'abc123\n', 'sub/δ\0new\nline\0', Buffer.alloc(1024 * 1024 + 1, 0xfd)]) {
                let fd;
                const actual = withGitInput(input, options => {
                    fd = options.stdio[0];
                    const stat = fs.fstatSync(fd);
                    assert.ok(stat.isFile());
                    assert.strictEqual(stat.nlink, 0);
                    assert.strictEqual(options.input, undefined);
                    return execFileSync(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], {
                        ...options, timeout: 10000, maxBuffer: 2 * 1024 * 1024,
                    });
                }, 'darwin');
                assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
                assert.deepStrictEqual(actual, Buffer.from(input));
            }
        });

    it('closes the descriptor when the command fails', { skip: process.platform === 'win32' }, () => {
        let fd;
        const failure = new Error('test Git failure');
        assert.throws(() => withGitInput('HEAD\n', options => {
            fd = options.stdio[0];
            throw failure;
        }, 'darwin'), error => error === failure);
        assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
    });
});
