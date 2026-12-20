'use strict';

/**
 * One model of what a test is (core/test-units.js): a unit is a file, a
 * suite chain, a name and a line; a runner is named on evidence; a command
 * is printed only for a runner whose selection syntax is modeled.
 *
 * The cases in eval/test-unit-matrix-cases.js are judged by the runners
 * themselves in eval/run-test-unit-matrix.js. Here the engine's answer on
 * every case is pinned, with no runner needed, and the consumers of the
 * model (`tests`, the affected-test selection, `check`, `verify`) are held
 * to it.
 */

require('./helpers/cache-root');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { tmp, rm, idx } = require('./helpers');
const { execute } = require('../core/execute');
const output = require('../core/output');
const {
    createTestModel, selectorText, unitLabel, linkFile, linkFiles, commandsFor,
    scriptRunners, nodeTestOptions, nodeTestPaths, configWords, tableText, namesRequirement, focusedOut,
    shellSplit, configArguments, pytestOptions, markSelects, nodeRunsFile,
} = require('../core/test-units');
const { CASES } = require('../eval/test-unit-matrix-cases');
const { answerOf, judgeWholeRun, judgeJoined, namedIdentities, materialize, sharedBodyOnly, runnerEnv } = require('../eval/run-test-unit-matrix');
const PINNED = require('../eval/test-unit-matrix-answers.json');

function git(dir, ...args) {
    return execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', ...args],
        { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function projectOf(files) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-units-test-')));
    for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), content);
    }
    return dir;
}

describe('fix #793: test site lookup in large files', () => {
    it('preserves nesting and same-line ambiguity across out-of-order lookups', () => {
        const tests = Array.from({ length: 60 }, (_, i) => `  test('case ${i}', () => target(${i}));`);
        const siblings = "  test('right', () => target(1)); test('left', () => target(2));";
        const source = [
            "import { describe, test } from 'node:test';",
            "describe('outer', () => {",
            ...tests,
            "  describe('nested', () => {",
            siblings,
            '  });',
            '});',
        ];
        const dir = tmp({ 'pricing.test.js': source.join('\n') });
        try {
            const file = path.join(dir, 'pricing.test.js');
            const model = createTestModel(idx(dir));
            const line = source.indexOf(siblings) + 1;
            const first = siblings.indexOf('target(1)');
            const second = siblings.indexOf('target(2)');
            const offset = source.slice(0, line - 1).join('\n').length + 1;
            assert.strictEqual(model.unitAt(file, line), null);
            assert.deepStrictEqual(model.unitsAt(file, line).map(unit => unit.name), ['left', 'right']);
            assert.strictEqual(model.unitAt(file, { line, column: second }).name, 'left');
            assert.strictEqual(model.unitAt(file, { line, callStart: offset + first }).name, 'right');
            assert.strictEqual(model.unitAt(file, { line, provenance: { facts: { site: { start: offset + second } } } }).name, 'left');
            assert.strictEqual(model.unitAt(file, 3).name, 'case 0');
            assert.strictEqual(model.unitAt(file, line + 1).name, 'nested');
            assert.strictEqual(model.unitAt(file, line - 2).name, 'case 59');
            assert.strictEqual(model.unitAt(file, 2).name, 'outer');
            assert.strictEqual(model.unitAt(file, 1), null);
        } finally { rm(dir); }
    });

    it('skips disjoint ranges beneath one long suite, including inherited rows', () => {
        const dir = tmp({ 'suite.test.js': 'test("one", () => {});' });
        try {
            const file = path.join(dir, 'suite.test.js');
            const model = createTestModel(idx(dir));
            let reads = 0;
            const outer = { kind: 'suite', startLine: 1, endLine: 100000000 };
            const tests = Array.from({ length: 1024 }, (_, i) => ({
                kind: 'test',
                get startLine() { reads++; return i + 2; },
                endLine: i + 2,
                inherited: i === 500,
            }));
            model.byFile.set(file, { units: [outer, ...tests] });
            assert.strictEqual(model.unitAt(file, 2), tests[0]);
            reads = 0;
            assert.strictEqual(model.unitAt(file, 503), tests[501]);
            assert.strictEqual(model.unitAt(file, 502), outer);
            assert.strictEqual(model.unitAt(file, 99999999), outer);
            assert.ok(reads < tests.length, `scanned unrelated units ${reads} times`);
        } finally { rm(dir); }
    });
});

/** The model's rows for one file of a project. */
function rowsOf(index, relativePath) {
    index._beginOp();
    try {
        const model = createTestModel(index);
        const filePath = path.join(index.root, relativePath);
        return {
            model,
            filePath,
            facts: model.fileFacts(filePath),
            units: model.unitsOf(filePath).units.map(unit => ({
                label: unitLabel(unit), kind: unit.kind, ...model.describe(filePath, unit),
            })),
        };
    } finally {
        index._endOp();
    }
}

describe('test units: the engine answer on every matrix case', () => {
    for (const testCase of CASES) {
        it(testCase.id, () => {
            const dir = projectOf(testCase.files);
            try {
                assert.ok(PINNED[testCase.id], 'the case has a pinned answer');
                assert.deepStrictEqual(answerOf(dir).lines, PINNED[testCase.id]);
            } finally {
                rm(dir);
            }
        });
    }

    it('every pinned answer belongs to a case', () => {
        const ids = new Set(CASES.map(testCase => testCase.id));
        assert.deepStrictEqual(Object.keys(PINNED).filter(id => !ids.has(id)), []);
    });
});

describe('test units: manifests are read as their own tools read them', () => {
    it('names the runner a package script starts, through wrappers and environment', () => {
        assert.deepStrictEqual(scriptRunners('jest'), ['jest']);
        assert.deepStrictEqual(scriptRunners('NODE_ENV=test npx vitest run'), ['vitest']);
        assert.deepStrictEqual(scriptRunners('tsc -p . && c8 mocha --recursive'), ['?tsc', 'mocha']);
        assert.deepStrictEqual(scriptRunners('node --test test/'), ['node-test']);
        assert.deepStrictEqual(scriptRunners('node scripts/run.js'), ['?node']);
        assert.deepStrictEqual(scriptRunners('bun test'), ['bun']);
        assert.deepStrictEqual(scriptRunners(undefined), []);
    });

    it('keeps the node options that decide how a test file loads, and only those', () => {
        assert.deepStrictEqual(nodeTestOptions('node --test --import tsx --test-reporter spec test/*.test.ts'),
            ['--import', 'tsx']);
        assert.deepStrictEqual(nodeTestOptions('node --experimental-strip-types --test --test-concurrency 2'),
            ['--experimental-strip-types']);
        assert.deepStrictEqual(nodeTestOptions('node --test'), []);
        assert.strictEqual(nodeTestOptions('node --test && eslint .'), null);
        assert.strictEqual(nodeTestOptions('jest'), null);
        assert.deepStrictEqual(nodeTestOptions('node --test --import "./setup file.mjs" "test/a b.js"'),
            ['--import', './setup file.mjs']);
        assert.deepStrictEqual(nodeTestPaths('node --test --import "./setup file.mjs" "test/a b.js"'), ['test/a b.js']);
        assert.strictEqual(nodeTestOptions('node --test --import'), null);
        assert.strictEqual(nodeTestOptions('node --title --test'), null);
    });

    it('reads a pytest table and its name lists from INI and TOML', () => {
        const ini = '[tox]\nenvlist = py3\n\n[pytest]\npython_files = check_*.py\n    spec_*.py\npython_functions = check_* verify\n\n[other]\npython_classes = No\n';
        const table = tableText(ini, 'pytest');
        assert.deepStrictEqual(configWords(table, 'python_files'), ['check_*.py', 'spec_*.py']);
        assert.deepStrictEqual(configWords(table, 'python_functions'), ['check_*', 'verify']);
        assert.strictEqual(configWords(table, 'python_classes'), null);
        const toml = '[tool.pytest.ini_options]\npython_functions = [\n  "spec_*",\n  "test_*",\n]\npython_classes = "Describe*"\n';
        const tomlTable = tableText(toml, 'tool.pytest.ini_options');
        assert.deepStrictEqual(configWords(tomlTable, 'python_functions'), ['spec_*', 'test_*']);
        assert.deepStrictEqual(configWords(tomlTable, 'python_classes'), ['Describe*']);
        assert.strictEqual(tableText(toml, 'tool.other'), null);
    });
});

describe('test units: a line belongs to the innermost unit that holds it', () => {
    const FILES = {
        'package.json': '{ "name": "x", "scripts": { "test": "node --test test/a.test.js" } }\n',
        'lib.js': 'function target() { return 1; }\nmodule.exports = { target };\n',
        'test/a.test.js': [
            "const { describe, it, before } = require('node:test');",    // 1
            "const { target } = require('../lib');",                     // 2
            'function helper() { return target(); }',                    // 3
            "describe('outer', () => {",                                 // 4
            '    before(() => { target(); });',                          // 5
            "    it('first', () => { target(); });",                     // 6
            "    describe('inner', () => {",                             // 7
            "        it('second', () => {",                              // 8
            '            target();',                                     // 9
            '        });',                                               // 10
            '    });',                                                   // 11
            '});',                                                       // 12
            "it('third', () => { helper(); });",                         // 13
            '',
        ].join('\n'),
        'test/helpers.js': "const { target } = require('../lib');\nmodule.exports = { make() { return target(); } };\n",
    };

    it('a test before a suite, a suite before the file', () => {
        const dir = projectOf(FILES);
        try {
            const index = idx(dir);
            const { model, filePath } = rowsOf(index, 'test/a.test.js');
            assert.strictEqual(unitLabel(model.unitAt(filePath, 9)), 'outer > inner > second');
            assert.strictEqual(unitLabel(model.unitAt(filePath, 6)), 'outer > first');
            assert.strictEqual(model.unitAt(filePath, 5).kind, 'suite');
            assert.strictEqual(unitLabel(model.unitAt(filePath, 5)), 'outer');
            assert.strictEqual(model.unitAt(filePath, 3), null);
        } finally {
            rm(dir);
        }
    });

    it('counts a suite-level line as the suite\'s tests and a file-level line as the file\'s', () => {
        const dir = projectOf(FILES);
        try {
            const index = idx(dir);
            index._beginOp();
            try {
                const model = createTestModel(index);
                const filePath = path.join(index.root, 'test/a.test.js');
                assert.strictEqual(linkFile(model, index, filePath, [9]).tests, 1);
                assert.strictEqual(linkFile(model, index, filePath, [5]).tests, 2, 'a hook runs with both tests of its suite');
                assert.strictEqual(linkFile(model, index, filePath, [3]).tests, 3, 'a helper at file level runs with every test');
                assert.strictEqual(linkFile(model, index, filePath, [6, 9]).tests, 2);
                const support = linkFile(model, index, path.join(index.root, 'test/helpers.js'), [2]);
                assert.strictEqual(support.role, 'support');
                assert.strictEqual(support.tests, 0);
                assert.strictEqual(support.run, undefined);
            } finally {
                index._endOp();
            }
        } finally {
            rm(dir);
        }
    });

    it('`tests` lists the test that holds each call, says how many tests, and how to run the file', () => {
        const dir = projectOf(FILES);
        try {
            const index = idx(dir);
            const result = execute(index, 'tests', { name: 'target' });
            assert.ok(result.ok, result.error);
            const byFile = new Map(result.result.map(row => [row.file, row]));
            const tests = byFile.get('test/a.test.js');
            assert.strictEqual(tests.role, 'tests');
            assert.strictEqual(tests.runner, 'node-test');
            assert.strictEqual(tests.tests, 3);
            assert.strictEqual(selectorText(tests.run), 'node --test test/a.test.js');
            assert.deepStrictEqual(tests.units.filter(unit => unit.kind === 'test').map(unit => unitLabel(unit)),
                ['outer > first', 'outer > inner > second']);
            assert.strictEqual(selectorText(tests.units.find(unit => unit.name === 'second').selector),
                "node --test --test-name-pattern='^outer inner second$' test/a.test.js");
            // A test written on the line of its call needs no row of its own.
            assert.deepStrictEqual(tests.matches.filter(match => match.matchType === 'test-case').map(match => match.line),
                [8]);
            const support = byFile.get('test/helpers.js');
            assert.strictEqual(support.role, 'support');
            assert.strictEqual(support.run, undefined);
            const text = output.formatTests(result.result, 'target');
            assert.match(text, /test\/a\.test\.js {2}\(3 tests\)/);
            assert.match(text, /\n {2}run: node --test test\/a\.test\.js\n/);
            assert.match(text, /test\/helpers\.js {2}\[support: declares no test\]/);
            assert.doesNotMatch(text, /run: node --test test\/helpers\.js/);
        } finally {
            rm(dir);
        }
    });

    it('a title that names the function is a link only around a call when the selection needs one', () => {
        const dir = projectOf({
            'package.json': '{ "name": "x", "scripts": { "test": "node --test" } }\n',
            'lib.js': 'function target() { return 1; }\nmodule.exports = { target };\n',
            'test/t.test.js': [
                "const { describe, it } = require('node:test');",
                "const { target } = require('../lib');",
                "describe('target', () => {",
                "    it('is called', () => { target(); });",
                '});',
                "describe('untargeted zone', () => {",
                "    it('mentions target in prose only', () => {});",
                '});',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const direct = execute(index, 'tests', { name: 'target' }).result[0];
            assert.deepStrictEqual(direct.matches.filter(match => match.matchType === 'test-case').map(match => match.line),
                [3, 7], 'a title names the function where the word stands alone');
            const affected = index.affectedTests('target', { depth: 1 });
            assert.deepStrictEqual(affected.testFiles[0].matches.filter(match => match.matchType === 'test-case')
                .map(match => match.line), [3]);
            assert.strictEqual(affected.summary.totalTests, 1);
        } finally {
            rm(dir);
        }
    });
});

describe('test units: inherited tests run where the deriving class is', () => {
    const FILES = {
        'pytest.ini': '[pytest]\n',
        'app.py': 'def target():\n    return 1\n',
        'tests/__init__.py': '',
        'tests/base.py': 'from app import target\n\nclass Checks:\n    def test_shared(self):\n        assert target() == 1\n\n    def helper(self):\n        return target()\n',
        'tests/test_child.py': 'from tests.base import Checks\n\nclass TestChild(Checks):\n    pass\n\nclass TestOther(Checks):\n    def test_shared(self):\n        pass\n',
    };

    it('a call in a base class method is run by the classes that inherit the method', () => {
        const dir = projectOf(FILES);
        try {
            const index = idx(dir);
            index._beginOp();
            try {
                const model = createTestModel(index);
                const base = path.join(index.root, 'tests/base.py');
                const child = path.join(index.root, 'tests/test_child.py');
                const runs = model.runsAt(base, 5);
                assert.deepStrictEqual(runs.map(run => `${index.files.get(run.filePath).relativePath}::${unitLabel(run.unit)}`),
                    ['tests/test_child.py::TestChild > test_shared']);
                // The base file is support: it holds no test and has no
                // command. The test is handed to the file that runs it.
                const own = linkFile(model, index, base, [5]);
                assert.strictEqual(own.role, 'support');
                assert.strictEqual(own.tests, 0);
                assert.deepStrictEqual(own.units, []);
                assert.strictEqual(own.carried.length, 1);
                const linked = linkFiles(model, index, new Map([[base, [5]]]));
                assert.deepStrictEqual([...linked.keys()], [base, child]);
                const carried = linked.get(child);
                assert.strictEqual(carried.role, 'tests');
                assert.strictEqual(carried.tests, 1);
                assert.deepStrictEqual(carried.from, ['tests/base.py']);
                assert.strictEqual(carried.units[0].inheritedFrom, 'tests/base.py:4');
                assert.strictEqual(selectorText(carried.units[0].selector), 'pytest tests/test_child.py::TestChild::test_shared');
                assert.strictEqual(selectorText(carried.run), 'pytest tests/test_child.py');
                assert.strictEqual(linkFiles(model, index, new Map([[base, [8]]])).size, 1,
                    'a helper of a class nothing collects is file-level support code');
            } finally {
                index._endOp();
            }
        } finally {
            rm(dir);
        }
    });

    it('tests, the affected-test selection and check all name the file that runs an inherited test', () => {
        const dir = projectOf(FILES);
        try {
            git(dir, 'init', '-q');
            git(dir, 'add', '-A');
            git(dir, 'commit', '-q', '-m', 'base');
            fs.writeFileSync(path.join(dir, 'app.py'), 'def target():\n    return 1 + 0\n');
            const index = idx(dir);

            const direct = execute(index, 'tests', { name: 'target' }).result;
            const byFile = new Map(direct.map(row => [row.file, row]));
            assert.strictEqual(byFile.get('tests/base.py').role, 'support');
            const child = byFile.get('tests/test_child.py');
            assert.strictEqual(child.role, 'tests');
            assert.strictEqual(child.tests, 1);
            assert.deepStrictEqual(child.matches.map(match => `${match.line}:${match.matchType}:${match.name}:${match.from}`),
                ['3:inherited-test:test_shared:tests/base.py:4']);
            const text = output.formatTests(direct, 'target');
            assert.match(text, /tests\/test_child\.py {2}\(1 test\)\n {2}3: \[inherited\] class TestChild\(Checks\): {2}test_shared \(from tests\/base\.py:4\)\n {2}run: pytest tests\/test_child\.py/);

            const affected = index.affectedTests('target', { depth: 2 });
            const rows = new Map(affected.testFiles.map(row => [row.file, row]));
            assert.strictEqual(rows.get('tests/base.py').role, 'support');
            assert.strictEqual(rows.get('tests/test_child.py').testCount, 1);
            assert.deepStrictEqual(rows.get('tests/test_child.py').linkedFunctions, ['target']);
            assert.strictEqual(affected.summary.totalTests, 1);
            assert.deepStrictEqual(affected.commands, ['pytest tests/test_child.py']);

            const checked = execute(index, 'check', {});
            assert.ok(checked.ok, checked.error);
            assert.strictEqual(checked.result.totalTests, 1);
            assert.deepStrictEqual(checked.result.testFiles.map(row => row.file), ['tests/test_child.py']);
            assert.deepStrictEqual(checked.result.supportFiles.map(row => row.file), ['tests/base.py']);
            assert.deepStrictEqual(checked.result.actions.find(row => row.kind === 'tests_to_run').commands,
                ['pytest tests/test_child.py']);
        } finally {
            rm(dir);
        }
    });

    it('an inherited test is the body Python looks up, not the first one a depth-first walk meets', () => {
        const dir = projectOf({
            'pytest.ini': '[pytest]\n',
            'app.py': 'def target():\n    return 1\n\ndef other():\n    return 2\n',
            'tests/__init__.py': '',
            'tests/base.py': [
                'from app import target, other',
                '',
                'class Root:',
                '    def test_shared(self):',
                '        assert target() == 1',
                '',
                'class Left(Root):',
                '    pass',
                '',
                'class Right(Root):',
                '    def test_shared(self):',
                '        assert other() == 2',
                '',
            ].join('\n'),
            'tests/test_leaf.py': 'from tests.base import Left, Right\n\nclass TestLeaf(Left, Right):\n    pass\n',
        });
        try {
            const index = idx(dir);
            const rootBody = index.affectedTests('target', { depth: 2 });
            assert.strictEqual(rootBody.summary.totalTests, 0, 'the body that calls target is not the one TestLeaf runs');
            assert.deepStrictEqual(rootBody.commands, []);
            const rightBody = index.affectedTests('other', { depth: 2 });
            assert.strictEqual(rightBody.summary.totalTests, 1);
            const leaf = rightBody.testFiles.find(row => row.file === 'tests/test_leaf.py');
            assert.strictEqual(leaf.units[0].inheritedFrom, 'tests/base.py:11');
            assert.deepStrictEqual(rightBody.commands, ['pytest tests/test_leaf.py']);
        } finally {
            rm(dir);
        }
    });
});

describe('test units: the model keeps nothing between two questions', () => {
    it('a manifest written after the first answer is read by the second, on the same index', () => {
        const dir = projectOf({
            'lib.js': 'function target() { return 1; }\nmodule.exports = { target };\n',
            'src/a.test.js': "const { target } = require('../lib');\ndescribe('a', () => { it('b', () => { target(); }); });\n",
        });
        try {
            const index = idx(dir);
            const before = execute(index, 'tests', { name: 'target' }).result[0];
            assert.strictEqual(before.run, undefined);
            assert.strictEqual(before.runWithheld, 'no-runner-evidence');
            fs.writeFileSync(path.join(dir, 'package.json'), '{ "name": "x", "scripts": { "test": "jest" } }\n');
            const after = execute(index, 'tests', { name: 'target' }).result[0];
            assert.strictEqual(selectorText(after.run), 'npx jest --runTestsByPath src/a.test.js');
            const fresh = execute(idx(dir), 'tests', { name: 'target' }).result[0];
            assert.deepStrictEqual(after, fresh);
        } finally {
            rm(dir);
        }
    });
});

describe('test units: the affected-test selection takes a declaration, not a name', () => {
    const FILES = {
        'pytest.ini': '[pytest]\n',
        'lib.py': 'class A:\n    def run(self):\n        return 1\n\nclass B:\n    def run(self):\n        return 2\n',
        'tests/test_a.py': 'from lib import A\n\ndef test_a():\n    assert A().run() == 1\n',
        'tests/test_b.py': 'from lib import B\n\ndef test_b():\n    assert B().run() == 2\n\ndef test_b_again():\n    assert B().run() == 2\n',
        'tests/conftest.py': '',
    };

    it('a line pin selects one of two same-name methods of one file', () => {
        const dir = projectOf(FILES);
        try {
            const index = idx(dir);
            const first = index.affectedTests('run', { file: 'lib.py', line: 2, depth: 1 });
            assert.deepStrictEqual(first.testFiles.map(row => row.file), ['tests/test_a.py']);
            const second = index.affectedTests('run', { file: 'lib.py', line: 6, depth: 1 });
            assert.deepStrictEqual(second.testFiles.map(row => row.file), ['tests/test_b.py']);
            assert.strictEqual(second.summary.totalTests, 2);
            assert.deepStrictEqual(second.commands, ['pytest tests/test_b.py']);
            assert.deepStrictEqual(second.testFiles[0].units.map(unit => selectorText(unit.selector)),
                ['pytest tests/test_b.py::test_b', 'pytest tests/test_b.py::test_b_again']);
        } finally {
            rm(dir);
        }
    });

    it('check asks for every changed symbol by its declaration and counts each test once', () => {
        const dir = projectOf(FILES);
        try {
            git(dir, 'init', '-q');
            git(dir, 'add', '-A');
            git(dir, 'commit', '-q', '-m', 'base');
            fs.writeFileSync(path.join(dir, 'lib.py'),
                'class A:\n    def run(self):\n        return 1\n\nclass B:\n    def run(self):\n        return 2 + 0\n');
            const only = execute(idx(dir), 'check', {});
            assert.ok(only.ok, only.error);
            assert.deepStrictEqual(only.result.testFiles.map(row => row.file), ['tests/test_b.py']);
            assert.strictEqual(only.result.totalTests, 2);
            const text = output.formatCheck(only.result);
            assert.match(text, /Tests potentially affected: 2 in 1 file\n {2}tests\/test_b\.py \(2\)/);
            assert.match(text, /Run tests: pytest tests\/test_b\.py/);

            fs.writeFileSync(path.join(dir, 'lib.py'),
                'class A:\n    def run(self):\n        return 1 + 0\n\nclass B:\n    def run(self):\n        return 2 + 0\n');
            const both = execute(idx(dir), 'check', {});
            assert.deepStrictEqual(both.result.testFiles.map(row => row.file), ['tests/test_a.py', 'tests/test_b.py']);
            assert.strictEqual(both.result.totalTests, 3);
            const action = both.result.actions.find(row => row.kind === 'tests_to_run');
            assert.deepStrictEqual(action.commands, ['pytest tests/test_a.py tests/test_b.py']);
        } finally {
            rm(dir);
        }
    });

    it('check reaches past the tenth changed symbol', () => {
        const names = Array.from({ length: 12 }, (_, i) => `fn${i}`);
        const lib = body => names.map(name => `def ${name}():\n    return ${body}\n`).join('\n');
        const dir = projectOf({
            'pytest.ini': '[pytest]\n',
            'lib.py': lib('1'),
            'tests/test_last.py': 'from lib import fn11\n\ndef test_last():\n    assert fn11()\n',
        });
        try {
            git(dir, 'init', '-q');
            git(dir, 'add', '-A');
            git(dir, 'commit', '-q', '-m', 'base');
            fs.writeFileSync(path.join(dir, 'lib.py'), lib('2'));
            const result = execute(idx(dir), 'check', {});
            assert.ok(result.ok, result.error);
            assert.deepStrictEqual(result.result.testFiles.map(row => row.file), ['tests/test_last.py']);
            assert.strictEqual(result.result.totalTests, 1);
        } finally {
            rm(dir);
        }
    });

    it('support code a change reaches is named and is not something to run', () => {
        const dir = projectOf({
            'package.json': '{ "name": "x", "scripts": { "test": "node --test test/a.test.js" } }\n',
            'lib.js': 'function target() { return 1; }\nmodule.exports = { target };\n',
            'test/helpers.js': "const { target } = require('../lib');\nfunction make() { return target(); }\nmodule.exports = { make };\n",
            'test/a.test.js': "const { it } = require('node:test');\nconst { make } = require('./helpers');\nit('uses the helper', () => { make(); });\n",
        });
        try {
            const index = idx(dir);
            const affected = index.affectedTests('target', { depth: 2 });
            const roles = new Map(affected.testFiles.map(row => [row.file, row.role]));
            assert.strictEqual(roles.get('test/helpers.js'), 'support');
            assert.strictEqual(roles.get('test/a.test.js'), 'tests');
            assert.deepStrictEqual(affected.commands, ['node --test test/a.test.js']);
            assert.strictEqual(affected.summary.totalTests, 1);
            assert.strictEqual(affected.summary.supportFiles, 1);
            const text = output.formatAffectedTests(affected);
            assert.match(text, /Test files to run \(1\), 1 test:/);
            assert.match(text, /Test support code reached \(1\)/);
            assert.match(text, /\nRun:\n {2}node --test test\/a\.test\.js\n/);
        } finally {
            rm(dir);
        }
    });
});

describe('test units: a language whose tests are not read', () => {
    it('keeps the harness-invoked function as the row and claims no unit, count or command', () => {
        const dir = projectOf({
            'lib.c': 'int target(int a) { return a; }\n',
            'lib.h': 'int target(int a);\n',
            'tests/test_lib.c': '#include "../lib.h"\n\nvoid test_target(void) {\n    target(1);\n}\n',
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'tests', { name: 'target' });
            assert.ok(result.ok, result.error);
            const row = result.result.find(file => file.file === 'tests/test_lib.c');
            assert.deepStrictEqual(row.matches.map(match => `${match.line}:${match.matchType}`), ['3:test-case', '4:call']);
            assert.strictEqual(row.role, 'unmodeled');
            assert.strictEqual(row.tests, 0);
            assert.strictEqual(row.units, undefined);
            assert.strictEqual(row.run, undefined);
        } finally {
            rm(dir);
        }
    });
});

describe('fix #1025: Go test names are selected in the package test binary', () => {
    const source = (pkg, ...names) => 'package ' + pkg + '\nimport "testing"\n' +
        names.map(name => 'func ' + name + '(t *testing.T) {}').join('\n') + '\n';
    it('holds both package twins, preserving independent tests and whole-package commands', () => {
        const dir = tmp({
            'go.mod': 'module example.com/store\n',
            'billing/a_test.go': source('billing', 'TestCharge', 'TestOnly'),
            'billing/b_test.go': source('billing_test', 'TestCharge', 'TestCharges'),
            'other/a_test.go': source('billing', 'TestCharge'),
        });
        try {
            const index = idx(dir);
            const model = createTestModel(index);
            const files = ['billing/a_test.go', 'billing/b_test.go', 'other/a_test.go'].map(file => path.join(dir, file));
            for (const file of files.slice(0, 2)) {
                const [twin, independent] = model.unitsOf(file).units;
                assert.strictEqual(model.describe(file, twin).selectorWithheld, 'name-not-unique');
                assert.strictEqual(model.describe(file, independent).selector.command,
                    "go test ./billing -run '^" + independent.name + "$'");
                assert.strictEqual(model.fileFacts(file).run.command, 'go test ./billing');
            }
            const other = files[2];
            assert.strictEqual(model.describe(other, model.unitsOf(other).units[0]).selector.command,
                "go test ./other -run '^TestCharge$'");
            assert.deepStrictEqual(commandsFor(model, files), ['go test ./billing ./other']);
        } finally { rm(dir); }
    });

    it('ignores dot and underscore source files, including their TestMain and colliding tests', () => {
        const dir = tmp({
            'go.mod': 'module example.com/store\n',
            'active_test.go': source('store', 'TestCharge'),
            '_ignored_test.go': source('store_test', 'TestCharge') + 'func TestMain(m *testing.M) {}\n',
            '.dot_test.go': source('store_test', 'TestCharge'),
        });
        try {
            const index = idx(dir);
            const { units } = rowsOf(index, 'active_test.go');
            assert.strictEqual(units[0].selector.command, "go test . -run '^TestCharge$'");
            assert.ok(!units[0].conditional);
            for (const name of ['_ignored_test.go', '.dot_test.go']) {
                const hidden = rowsOf(index, name);
                assert.strictEqual(hidden.facts.role, 'support');
                assert.deepStrictEqual(hidden.units, []);
                assert.strictEqual(hidden.model.selectorOf(hidden.filePath, null).reason, 'path-not-selectable');
                assert.deepStrictEqual(commandsFor(hidden.model, [hidden.filePath]), []);
            }
        } finally { rm(dir); }
    });

    it('accounts for build-dependent twins but not outputless examples or methods', () => {
        const dir = tmp({
            'go.mod': 'module example.com/store\n',
            'normal_test.go': source('store', 'TestCharge', 'TestCart') +
                'func Example_total() {\n  // Output:\n}\n',
            'external_linux_test.go': source('store_test', 'TestCharge'),
            'external_test.go': 'package store_test\ntype Helper struct{}\nfunc (h Helper) TestCart() {}\n' +
                'func Example_total() {}\n',
        });
        try {
            const index = idx(dir);
            const { units } = rowsOf(index, 'normal_test.go');
            assert.strictEqual(units[0].selectorWithheld, 'name-not-unique');
            assert.strictEqual(units[1].selector.command, "go test . -run '^TestCart$'");
            assert.strictEqual(units[2].selector.command, "go test . -run '^Example_total$'");
            const constrained = rowsOf(index, 'external_linux_test.go');
            assert.strictEqual(constrained.units[0].selectorWithheld, 'build-constraint');
            assert.strictEqual(constrained.facts.runWithheld, 'conditional-tests');
        } finally { rm(dir); }
    });
});

describe('test units: commands for several files', () => {
    it('joins the files of one runner and one directory, and keeps other runners apart', () => {
        const dir = projectOf({
            'package.json': '{ "name": "root" }\n',
            'web/package.json': '{ "name": "web", "scripts": { "test": "vitest run" } }\n',
            'web/src/a.test.js': "import { it } from 'vitest';\nit('a', () => {});\n",
            'web/src/b.test.js': "import { it } from 'vitest';\nit('b', () => {});\n",
            'api/go.mod': 'module example.com/api\n\ngo 1.21\n',
            'api/pkg/x_test.go': 'package pkg\n\nimport "testing"\n\nfunc TestX(t *testing.T) {}\n',
            'api/pkg/y_test.go': 'package pkg\n\nimport "testing"\n\nfunc TestY(t *testing.T) {}\n',
        });
        try {
            const index = idx(dir);
            index._beginOp();
            try {
                const model = createTestModel(index);
                const files = ['web/src/a.test.js', 'web/src/b.test.js', 'api/pkg/x_test.go', 'api/pkg/y_test.go']
                    .map(rel => path.join(index.root, rel));
                assert.deepStrictEqual(commandsFor(model, files), [
                    '(cd web && npx vitest run src/a.test.js src/b.test.js)',
                    '(cd api && go test ./pkg)',
                ]);
            } finally {
                index._endOp();
            }
        } finally {
            rm(dir);
        }
    });
});

describe('test units: verify reads "in a test" from the same model', () => {
    it('a call in a helper far below no test is not in a test; a call in a test is', () => {
        const filler = Array.from({ length: 20 }, (_, i) => `const v${i} = ${i};`).join('\n');
        const dir = tmp({
            'lib.js': 'function target(a) { return a; }\nmodule.exports = { target };\n',
            'test/a.test.js': [
                "const { it } = require('node:test');",
                "const { target } = require('../lib');",
                "it('calls it', () => { target(1); });",
                filler,
                'function helper() { return target(2); }',
                'module.exports = { helper };',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = index.verify('target', {});
            const flagged = new Map(result.validDetails.map(site => [site.line, site.patterns.inTestCase]));
            assert.strictEqual(flagged.get(3), true);
            assert.strictEqual(flagged.get(24), false);
        } finally {
            rm(dir);
        }
    });
});

describe('test units: a runner bound under another name is still the runner', () => {
    const LIB = 'function target() { return 1; }\nmodule.exports = { target };\n';
    const MANIFEST = '{ "name": "x", "scripts": { "test": "node --test" } }\n';

    for (const [form, source] of [
        ['an aliased member', "const { test: caseIt } = require('node:test');\nconst { target } = require('../lib');\ncaseIt('aliased', () => { target(); });\n"],
        ['the module itself', "const runner = require('node:test');\nconst { target } = require('../lib');\nrunner.test('namespaced', () => { target(); });\n"],
        ['a second name for an alias', "const { it: spec } = require('node:test');\nconst again = spec;\nconst { target } = require('../lib');\nagain('twice removed', () => { target(); });\n"],
    ]) {
        it(`${form} declares a test: the file is not support`, () => {
            const dir = projectOf({ 'package.json': MANIFEST, 'lib.js': LIB, 'test/names.js': source });
            try {
                const index = idx(dir);
                const rows = rowsOf(index, 'test/names.js');
                assert.strictEqual(rows.facts.role, 'tests');
                assert.strictEqual(rows.facts.tests, 1);
                const affected = index.affectedTests('target', { depth: 2 });
                assert.strictEqual(affected.summary.totalTests, 1);
                assert.deepStrictEqual(affected.commands, ['node --test test/names.js']);
            } finally {
                rm(dir);
            }
        });
    }

    it('a name the file gives to something else is not the runner; one bound inside a function says nothing of the file', () => {
        const dir = projectOf({
            'package.json': MANIFEST,
            'test/own.test.js': "const { describe, it } = require('node:test');\nfunction test(value) { return value; }\ndescribe('group', () => {\n    it('real', () => { test('not a title', () => {}); });\n});\n",
            'test/inner.test.js': "const { test } = require('node:test');\nfunction helper() { const test = { a: 1 }; return test; }\ntest('still a test', () => { helper(); });\n",
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(rowsOf(index, 'test/own.test.js').units.filter(unit => unit.kind === 'test').map(unit => unit.label),
                ['group > real']);
            assert.deepStrictEqual(rowsOf(index, 'test/inner.test.js').units.map(unit => unit.label), ['still a test']);
        } finally {
            rm(dir);
        }
    });

    it('a file that binds the runner and declares nothing readable is a test file with a command, never support', () => {
        const dir = projectOf({
            'package.json': MANIFEST.replace('node --test', 'node --test test/computed.js'),
            'test/computed.js': "const runner = require('node:test');\nconst pick = runner[process.env.NAME || 'test'];\npick('at run time', () => {});\n",
            'test/hooks.js': "const { beforeEach } = require('node:test');\nmodule.exports = () => beforeEach(() => {});\n",
        });
        try {
            const index = idx(dir);
            const computed = rowsOf(index, 'test/computed.js').facts;
            assert.strictEqual(computed.role, 'tests');
            assert.strictEqual(computed.tests, 0);
            assert.strictEqual(selectorText(computed.run), 'node --test test/computed.js');
            assert.strictEqual(rowsOf(index, 'test/hooks.js').facts.role, 'support');
        } finally {
            rm(dir);
        }
    });
});

describe('fix #1001: JavaScript test paths must reach the intended file literally', () => {
    it('never turns a single-file command into a pattern selecting a sibling', () => {
        for (const runner of ['node --test', 'mocha', 'jest', 'vitest']) {
            const prelude = runner === 'node --test' ? "const test = require('node:test');\n" : '';
            const source = prelude + (runner === 'mocha' ? 'it' : 'test') + "('price', () => {});\n";
            const files = ['[a]', 'a{b,c}', 'a{1..3}', 'a', 'ab', 'ac', 'a2'];
            const dir = tmp({
                'package.json': JSON.stringify({ scripts: { test: runner } }),
                ...Object.fromEntries(files.map(name => [name + '/price.test.js', source])),
            });
            try {
                const index = idx(dir);
                const model = createTestModel(index);
                const paths = files.map(name => path.join(dir, name, 'price.test.js'));
                for (const file of paths.slice(0, 3)) {
                    assert.strictEqual(model.fileFacts(file).runWithheld, 'path-not-selectable', runner);
                    const unit = model.unitsOf(file).units[0];
                    assert.strictEqual(model.describe(file, unit).selectorWithheld, 'path-not-selectable', runner);
                }
                const command = commandsFor(model, paths);
                assert.strictEqual(command.length, 1, runner);
                assert.ok(command[0].includes('a/price.test.js'));
                assert.ok(!/[{[]/.test(command[0]));
            } finally { rm(dir); }
        }
    });

    it('checks the runner-relative path with its own glob or URL syntax', () => {
        for (const [runner, hold, keep] of [
            ['node --test', ['x*', 'a?', '@(a)', '!(a)', '+(a)'], ['name#1', '(group)', 'a[', 'a{b}']],
            ['vitest', ['x?', 'name#1'], ['@(a)', '(group)', 'a[', 'a{b}']],
        ]) {
            for (const name of [...hold, ...keep]) {
                const file = '[workspace]/' + name + '/price.test.js';
                const { facts, units } = answerFor({
                    '[workspace]/package.json': JSON.stringify({ scripts: { test: runner } }),
                    [file]: (runner === 'node --test' ? "const test = require('node:test');\n" : '') +
                        "test('price', () => {});\n",
                }, file);
                assert.strictEqual(!!facts.run, keep.includes(name), runner + ' ' + file);
                assert.strictEqual(!!units[0].selector, keep.includes(name), runner + ' ' + file);
            }
        }
    });
});


describe('fix #988: runner paths select the intended test and file', () => {
    const source = 'def test_price():\n    pass\n';
    const python = file => answerFor({ 'pytest.ini': '[pytest]\n', [file]: source }, file);

    it('distinguishes pytest node ID separators from literal punctuation', () => {
        for (const file of ['tests/test_a::b.py', 'tests/test_a[b].py', '[v1]/test_price.py', 'test_[.py', 'a\u202e/test_a.py']) {
            const { facts, units } = python(file);
            assert.strictEqual(facts.tests, 1);
            assert.strictEqual(facts.runWithheld, 'path-not-selectable', file);
            assert.strictEqual(units[0].selectorWithheld, 'path-not-selectable', file);
        }
        for (const file of ['tests/test_a]b.py', 'tests/test_a:b.py', 'tests/test_a b.py', 'tests/@team/test_a.py']) {
            const { facts, units } = python(file);
            const quote = file.includes(' ') || file.includes(']') ? "'" : '';
            assert.strictEqual(selectorText(facts.run), 'pytest ' + quote + file + quote);
            assert.strictEqual(selectorText(units[0].selector), 'pytest ' + quote + file + '::test_price' + quote);
        }
    });

    it('protects paths that would become pytest options or argument files in a joined command', () => {
        const dir = tmp({
            '-pkg/pytest.ini': '[pytest]\n',
            '-pkg/-team/test_a.py': source, '-pkg/@team/test_b.py': source, '-pkg/a::b/test_c.py': source,
        });
        try {
            const index = idx(dir);
            const model = createTestModel(index);
            const files = ['-team/test_a.py', '@team/test_b.py', 'a::b/test_c.py'].map(file => path.join(dir, '-pkg', file));
            for (const [i, arg] of ['./-team/test_a.py', './@team/test_b.py'].entries()) {
                const unit = model.unitsOf(files[i]).units[0];
                assert.strictEqual(selectorText(model.selectorOf(files[i], unit).selector),
                    '(cd ./-pkg && pytest ' + arg + '::test_price)');
            }
            assert.deepStrictEqual(commandsFor(model, files), ['(cd ./-pkg && pytest ./-team/test_a.py ./@team/test_b.py)']);
        } finally { rm(dir); }
    });

    it('does not pass an option in place of a JavaScript test path', () => {
        for (const runner of ['node --test', 'mocha', 'jest', 'vitest']) {
            const file = '-team/price.test.js';
            const prelude = runner === 'node --test' ? "const test = require('node:test');\n" : '';
            const { facts, units } = answerFor({
                'package.json': JSON.stringify({ scripts: { test: runner } }),
                [file]: prelude + (runner === 'mocha' ? 'it' : 'test') + "('price', () => {});\n",
            }, file);
            if (runner === 'node --test') {
                assert.strictEqual(facts.runWithheld, 'path-not-selectable');
                assert.strictEqual(units[0].selectorWithheld, 'path-not-selectable');
                continue;
            }
            for (const command of [facts.run, units[0].selector]) {
                assert.ok(selectorText(command).includes(' ./-team/price.test.js'), runner);
            }
        }
    });
});


describe('fix #1024: computed and generated titles can invalidate a literal selector', () => {
    for (const runner of ['node', 'mocha', 'jest', 'vitest']) it(runner + ' compares computed sibling paths', () => {
        const file = 'test/labels.test.js';
        const { facts, units } = answerFor({
            'package.json': JSON.stringify({ scripts: { test: runner === 'node' ? 'node --test' : runner } }),
            [file]: [
                runner === 'node' ? "const { describe, it } = require('node:test');" :
                    runner === 'vitest' ? "import { describe, it } from 'vitest';" : '',
                "const prefix = 'cart';",
                "it('ordinary', () => {});",
                "it('ordinary' + '', () => {});",
                "it('cart 3', () => {});",
                'it(`${prefix} ${1 + 2}`, () => {});',
                "it('cart item', () => {});",
                "describe('car' + 't', () => { it('item', () => {}); });",
                "it('other', () => {});",
            ].join('\n'),
        }, file);
        assert.ok(facts.run);
        assert.deepStrictEqual(units.filter(u => u.selector).map(u => u.name), ['other']);
        assert.deepStrictEqual(units.filter(u => u.selectorWithheld === 'name-not-unique').map(u => u.name),
            ['ordinary', 'cart 3', 'cart item']);
        assert.strictEqual(units.filter(u => u.name == null && u.selectorWithheld === 'name-not-literal').length, 2);
    });

    for (const runner of ['jest', 'vitest']) it(runner + ' compares table cells and generated suites', () => {
        const file = 'test/table.test.js';
        const { facts, units } = answerFor({
            'package.json': JSON.stringify({ scripts: { test: runner } }),
            [file]: [
                runner === 'vitest' ? "import { describe, it } from 'vitest';" : '',
                'const rows = [1, 2];',
                "it.each(rows)('batch %d', n => {});",
                "it.each([[2, 'x']])('pair %i %s', (n, tag) => {});",
                "it.each([{shade:'red'}])('case $shade', x => {});",
                "describe.each(rows)('suite %#', n => { it('does', () => {}); });",
                ...['batch 2', 'batch 3', 'pair 2 x', 'pair 1 x', 'case red', "case 'red'", 'suite 0 does', 'suite 2 does']
                    .map(name => 'it(' + JSON.stringify(name) + ', () => {});'),
            ].join('\n'),
        }, file);
        assert.ok(facts.run);
        assert.deepStrictEqual(units.filter(u => u.selectorWithheld === 'name-not-unique').map(u => u.name),
            ['batch 2', 'pair 2 x', runner === 'vitest' ? "case 'red'" : 'case red', 'suite 0 does']);
        assert.strictEqual(units.filter(u => u.selector).length, 4);
    });

    it('bounds the Cartesian product of nested tables while preserving the file command', () => {
        const file = 'test/table.test.js';
        const { facts, units } = answerFor({
            'package.json': '{"scripts":{"test":"jest"}}',
            [file]: [
                'const rows = [' + Array.from({ length: 200 }, (_, i) => i).join(',') + '];',
                "describe.each(rows)('a %i', () => { describe.each(rows)('b %i', () => { it('do', () => {}); }); });",
                "it('a 100 b 123 do', () => {});",
            ].join('\n'),
        }, file);
        assert.ok(facts.run);
        assert.strictEqual(units.at(-1).selectorWithheld, 'generated-cases');
    });
});

describe('fix #771: unique selectors use each runner’s view of a title', () => {
    it('checks a linked test against unlinked tests in the same file only', () => {
        const dir = tmp({
            'package.json': '{"scripts":{"test":"jest"}}\n',
            'lib.js': 'exports.target = function target() { return 1; };\n',
            'test/orders.test.js': [
                "const { target } = require('../lib');",
                "describe('order', () => {",
                "    it('adds', () => { target(); });",
                "    it('edits', () => { target(); });",
                '});',
                "it('Order Adds', () => {});",
            ].join('\n'),
            'test/other.test.js': "it('order edits', () => {});\n",
        });
        try {
            const result = execute(idx(dir), 'tests', { name: 'target' });
            assert.ok(result.ok, result.error);
            const file = result.result.find(f => f.file === 'test/orders.test.js');
            assert.deepStrictEqual(file.units.map(unit => [unitLabel(unit), unit.selectorWithheld || 'command']),
                [['order > adds', 'name-not-unique'], ['order > edits', 'command']]);
            assert.strictEqual(selectorText(file.run), 'npx jest --runTestsByPath test/orders.test.js');
        } finally { rm(dir); }
    });

    it('uses the case folding of the Jest pattern, including literal punctuation and Unicode', () => {
        const names = ['É.+', 'é.+', 'éabc', 'straße', 'STRASSE', 'ſ', 's'];
        const { units } = answerFor({
            'package.json': '{"scripts":{"test":"jest"}}\n',
            'test/labels.test.js': names.map(name => `it('${name}', () => {});`).join('\n'),
        }, 'test/labels.test.js');
        assert.deepStrictEqual(units.filter(u => u.selectorWithheld).map(u => u.name), ['É.+', 'é.+']);
        assert.deepStrictEqual(units.filter(u => u.selector).map(u => u.name), names.slice(2));
    });

    it('indexes a large file once instead of comparing every pair of titles', () => {
        const dir = tmp({
            'test/list.test.js': "const { test } = require('node:test');\n" +
                Array.from({ length: 100 }, (_, i) => `test('case ${i}', () => {});`).join('\n'),
        });
        try {
            const index = idx(dir);
            index._beginOp();
            try {
                const model = createTestModel(index), file = path.join(index.root, 'test/list.test.js');
                const { units } = model.unitsOf(file);
                assert.strictEqual(units.length, 100);
                let reads = 0;
                for (const unit of units) {
                    const name = unit.name;
                    Object.defineProperty(unit, 'name', { get() { reads++; return name; } });
                }
                for (const unit of units) assert.ok(model.selectorOf(file, unit).selector);
                assert.ok(reads < units.length * 12, `read ${reads} test names for ${units.length} selectors`);
            } finally { index._endOp(); }
        } finally { rm(dir); }
    });
});

describe('fix #779: runner title whitespace and terminal-safe labels', () => {
    it('trims Node paths only at their outer edges and keeps bare names exact', () => {
        const { units } = answerFor({
            'test/items.test.js': [
                "const { describe, it } = require('node:test');",
                "it('buy', () => {});",
                "it('\u00a0buy', () => {});",
                "describe(' cart ', () => {",
                "    it(' id ', () => {});",
                "    it('save ', () => {});",
                '});',
                "it('cart  save', () => {});",
                "describe(' ', () => { it(' ', () => {}); });",
            ].join('\n'),
        }, 'test/items.test.js');
        const tests = units.filter(u => u.kind === 'test');
        assert.deepStrictEqual(tests.map(u => u.selectorWithheld || 'command'), [
            'name-not-unique', 'command', 'command', 'name-not-unique', 'name-not-unique', 'name-not-selectable',
        ]);
        assert.ok(tests[1].selector.command.includes("^\u00a0buy$"));
        assert.ok(tests[2].selector.command.includes('^cart   id$'));
    });

    for (const script of ['jest', 'vitest run', 'mocha']) {
        it(script + ' keeps the outer whitespace of a nested title', () => {
            const { units } = answerFor({
                'package.json': JSON.stringify({ scripts: { test: script } }),
                'test/order.test.js': "it('cart adds', () => {});\ndescribe(' cart', () => { it('adds ', () => {}); });\n",
            }, 'test/order.test.js');
            const tests = units.filter(u => u.kind === 'test');
            assert.strictEqual(tests.length, 2);
            assert.ok(tests[0].selector.command.includes('^cart adds$'));
            assert.ok(tests[1].selector.command.includes('^ cart adds $'));
        });
    }

    it('checks decoded titles against siblings even when their own selector cannot be printed safely', () => {
        const names = ['total', 'total\t', 'line\nbreak', '\x1b[0m', '\x9b', '\u2028', '\u2029', '\u202e', '\ud800', '', '😀'];
        const dir = tmp({
            'test/labels.test.js': "const { test } = require('node:test');\n" +
                names.map((value, i) => "test('case " + i + "', () => {});").join('\n'),
        });
        try {
            const index = idx(dir);
            index._beginOp();
            try {
                const model = createTestModel(index), file = path.join(index.root, 'test/labels.test.js');
                // Feed the decoded names directly to the selector and
                // label code, independently of parser escape support.
                const { units } = model.declared(file);
                units.forEach((unit, i) => { unit.name = names[i]; });
                const rows = units.map(unit => model.describe(file, unit));
                assert.strictEqual(rows[0].selectorWithheld, 'name-not-unique');
                for (const row of rows.slice(1, -1)) {
                    assert.strictEqual(row.selectorWithheld, 'name-not-selectable');
                    assert.doesNotMatch(unitLabel(row), /[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u);
                }
                assert.strictEqual(unitLabel(rows[2]), '"line\\nbreak"');
                assert.strictEqual(unitLabel(rows.at(-1)), '😀');
                assert.ok(rows.at(-1).selector.command.includes('😀'));
                const nested = { ...units.at(-1), suite: ['break\nhere'] };
                assert.strictEqual(model.selectorOf(file, nested).reason, 'name-not-selectable');
                assert.strictEqual(unitLabel(nested), '"break\\nhere" > 😀');
            } finally { index._endOp(); }
        } finally { rm(dir); }
    });
});

describe('fix #774: Vitest filters paths inside its configured test directory', () => {
    const manifest = '{"name":"example","scripts":{"test":"vitest run"}}\n';
    const code = "import { test } from 'vitest';\ntest('adds', () => {});\ntest('edits', () => {});\n";

    it('does not share file or unit filter results across packages or test roots', () => {
        const dir = tmp({
            'packages/shop/package.json': manifest,
            'packages/shop/vitest.config.js': "export default { test: { dir: '././tests//' } };\n",
            'packages/shop/tests/unit/cart.test.ts': code,
            'packages/shop/tests/legacy/unit/CART.test.ts': code,
            'packages/shop/tests/unit/pay.test.ts': code,
            'packages/shop/src/unit/PAY.test.ts': code,
            'packages/admin/package.json': manifest,
            'packages/admin/vitest.config.js': "export default { test: { dir: 'tests' } };\n",
            'packages/admin/tests/unit/cart.test.ts': code,
        });
        try {
            const index = idx(dir);
            index._beginOp();
            try {
                const model = createTestModel(index);
                const links = name => linkFile(model, index, path.join(index.root, 'packages', name), [2, 3]);
                const clash = links('shop/tests/unit/cart.test.ts');
                assert.strictEqual(clash.runWithheld, 'path-not-unique');
                assert.deepStrictEqual(clash.units.map(u => u.selectorWithheld), ['path-not-unique', 'path-not-unique']);
                for (const [pkg, name] of [['admin', 'cart'], ['shop', 'pay']]) {
                    const file = `tests/unit/${name}.test.ts`;
                    const linked = links(`${pkg}/${file}`);
                    assert.deepStrictEqual(linked.run, { command: `npx vitest run ${file}`, cwd: `packages/${pkg}` });
                    assert.ok(linked.units.every(u => u.selector && u.selector.cwd === `packages/${pkg}`));
                }
            } finally { index._endOp(); }
        } finally { rm(dir); }
    });

    it('refreshes the path filter after just the configuration changes', () => {
        const dir = tmp({
            'package.json': manifest,
            'vitest.config.js': "export default { test: { dir: 'tests' } };\n",
            'tests/sum.test.js': code,
            'tests/checksum.test.js': code,
        });
        try {
            const index = idx(dir);
            const run = () => rowsOf(index, 'tests/sum.test.js').facts;
            assert.strictEqual(run().runWithheld, 'path-not-unique');
            fs.writeFileSync(path.join(dir, 'vitest.config.js'), "export default { test: { dir: '.' } };\n");
            assert.strictEqual(selectorText(run().run), 'npx vitest run tests/sum.test.js');
        } finally { rm(dir); }
    });
});

describe('test units: one declaration is one test', () => {
    it('two tests of one name are two tests, and neither has a command of its own', () => {
        const dir = projectOf({
            'package.json': '{ "name": "x", "scripts": { "test": "node --test" } }\n',
            'lib.js': 'function target() { return 1; }\nmodule.exports = { target };\n',
            'test/twice.test.js': "const { test } = require('node:test');\nconst { target } = require('../lib');\ntest('same', () => { target(); });\ntest('same', () => { target(); });\ntest('alone', () => { target(); });\n",
        });
        try {
            const index = idx(dir);
            index._beginOp();
            try {
                const model = createTestModel(index);
                const filePath = path.join(index.root, 'test/twice.test.js');
                const linked = linkFile(model, index, filePath, [3, 4, 5]);
                assert.strictEqual(linked.tests, 3);
                assert.deepStrictEqual(linked.units.map(unit => `${unit.line}:${unit.name}:${unit.selectorWithheld || 'command'}`),
                    ['3:same:name-not-unique', '4:same:name-not-unique', '5:alone:command']);
                assert.strictEqual(selectorText(linked.run), 'node --test test/twice.test.js');
            } finally {
                index._endOp();
            }
        } finally {
            rm(dir);
        }
    });

    it('of two Python definitions of one name the last is the test', () => {
        const dir = projectOf({
            'pytest.ini': '[pytest]\n',
            'tests/test_d.py': 'def test_a():\n    pass\n\ndef test_a():\n    pass\n',
        });
        try {
            const rows = rowsOf(idx(dir), 'tests/test_d.py');
            assert.deepStrictEqual(rows.units.map(unit => `${unit.line}:${unit.label}`), ['4:test_a']);
            assert.strictEqual(selectorText(rows.units[0].selector), 'pytest tests/test_d.py::test_a');
        } finally {
            rm(dir);
        }
    });

    it('a test that is declared and not executed is listed, marked, and not counted', () => {
        const dir = projectOf({
            'package.json': '{ "name": "x", "scripts": { "test": "node --test" } }\n',
            'lib.js': 'function target() { return 1; }\nmodule.exports = { target };\n',
            'test/s.test.js': "const { test, describe, it } = require('node:test');\nconst { target } = require('../lib');\ntest.skip('off', () => { target(); });\ndescribe.skip('group', () => {\n    it('inside', () => { target(); });\n});\ntest('on', () => { target(); });\n",
        });
        try {
            const index = idx(dir);
            const rows = rowsOf(index, 'test/s.test.js');
            assert.strictEqual(rows.facts.tests, 1);
            assert.deepStrictEqual(rows.units.filter(unit => unit.kind === 'test').map(unit => `${unit.label}:${!!unit.skipped}`),
                ['off:true', 'group > inside:true', 'on:false']);
            assert.strictEqual(index.affectedTests('target', { depth: 1 }).summary.totalTests, 1);
        } finally {
            rm(dir);
        }
    });
});

describe('fix #1026: pytest collects Python identifier spellings as normalized by the interpreter', () => {
    it('keeps the path and source labels but uses collected names in node IDs and deselection', () => {
        const dir = tmp({
            'pytest.ini': '[pytest]\naddopts = --deselect=test_ﬃ.py::test_IV\n',
            'test_ﬃ.py': [
                'def test_Ⅳ(): pass',
                'def ｔｅｓｔ_wide(): pass',
                'class TestⅣ:',
                '    def test_K(self): pass',
                '    def test_ﬃ(self): pass',
            ].join('\n'),
        });
        try {
            const rows = rowsOf(idx(dir), 'test_ﬃ.py').units.filter(row => row.kind === 'test');
            assert.deepStrictEqual(rows.map(row => [row.name, row.selector?.command || row.selectorWithheld]), [
                ['test_Ⅳ', 'deselected-by-options'],
                ['ｔｅｓｔ_wide', "pytest 'test_ﬃ.py::test_wide'"],
                ['test_K', "pytest 'test_ﬃ.py::TestIV::test_K'"],
                ['test_ﬃ', "pytest 'test_ﬃ.py::TestIV::test_ffi'"],
            ]);
        } finally {
            rm(dir);
        }
    });

    it('uses the last binding for declarations, imports, switches and inherited members', () => {
        const dir = tmp({
            'pytest.ini': '[pytest]\n',
            'base.py': 'def first(): pass\ndef last(): pass\n',
            'test_cost.py': [
                'from base import first as test_K, last as test_K',
                'def test_Ⅳ(): pass',
                'test_IV = None',
                'def test_ﬃ(): pass',
                'test_ffi.__test__ = False',
                'class Base:',
                '    def test_K(self): pass',
                'class TestB(Base):',
                '    def test_K(self): pass',
            ].join('\n'),
        });
        try {
            const rows = rowsOf(idx(dir), 'test_cost.py').units.filter(row => row.kind === 'test');
            assert.deepStrictEqual(rows.map(row => [row.name, row.line, row.inheritedFrom]), [
                ['test_K', 1, 'base.py:2'], ['test_K', 9, undefined],
            ]);
            assert.ok(rows.every(row => row.selector));
        } finally {
            rm(dir);
        }
    });

    it('does not give a colliding star import or local declaration the shared selector', () => {
        const dir = tmp({
            'pytest.ini': '[pytest]\n',
            'base.py': 'def test_K(): pass\ndef test_ﬃ(): pass\n',
            'test_cost.py': 'def test_K(): pass\nfrom base import *\ntest_ffi = None\ndef test_other(): pass\n',
        });
        try {
            const rows = rowsOf(idx(dir), 'test_cost.py').units;
            assert.deepStrictEqual(rows.map(row => row.selectorWithheld || row.name),
                ['name-not-unique', 'name-not-unique', 'name-not-unique', 'test_other']);
        } finally {
            rm(dir);
        }
    });
});

describe('test units: what pytest does not collect is not a test', () => {
    for (const [form, source, units] of [
        ['a module switched off', 'from app import target\n__test__ = False\n\ndef test_hidden():\n    target()\n', 0],
        ['a class with __new__', 'from app import target\nclass TestNew:\n    def __new__(cls):\n        return object.__new__(cls)\n    def test_hidden(self):\n        target()\n', 0],
        ['a class that inherits __new__', 'from app import target\nclass Built:\n    def __new__(cls):\n        return object.__new__(cls)\nclass TestNew(Built):\n    def test_hidden(self):\n        target()\n', 0],
        ['a function switched off', 'from app import target\ndef test_hidden():\n    target()\ntest_hidden.__test__ = False\n', 0],
        ['a module switched on (the control)', 'from app import target\n__test__ = True\n\ndef test_shown():\n    target()\n', 1],
    ]) {
        it(form, () => {
            const dir = projectOf({
                'pytest.ini': '[pytest]\n', 'app.py': 'def target():\n    return 1\n',
                'tests/__init__.py': '', 'tests/test_f.py': source,
            });
            try {
                const index = idx(dir);
                const rows = rowsOf(index, 'tests/test_f.py');
                assert.strictEqual(rows.facts.tests, units);
                assert.strictEqual(rows.units.filter(unit => unit.kind === 'test').length, units);
                assert.strictEqual(index.affectedTests('target', { depth: 2 }).summary.totalTests, units);
            } finally {
                rm(dir);
            }
        });
    }

    it('a module that is switched off has no command; a switch that is not read leaves units without one', () => {
        const dir = projectOf({
            'pytest.ini': '[pytest]\n',
            'tests/test_off.py': '__test__ = False\n\ndef test_hidden():\n    pass\n',
            'tests/test_maybe.py': 'def nottest(f):\n    f.__test__ = False\n    return f\n\n@nottest\ndef test_a():\n    pass\n',
        });
        try {
            const index = idx(dir);
            const off = rowsOf(index, 'tests/test_off.py').facts;
            assert.strictEqual(off.run, undefined);
            assert.strictEqual(off.runWithheld, 'collection-switched-off');
            const maybe = rowsOf(index, 'tests/test_maybe.py');
            assert.deepStrictEqual(maybe.units.map(unit => `${unit.label}:${unit.selectorWithheld}:${!!unit.conditional}`),
                ['test_a:collection-switch:true']);
            assert.strictEqual(selectorText(maybe.facts.run), 'pytest tests/test_maybe.py');
        } finally {
            rm(dir);
        }
    });
});

describe('test units: a command the file answer withholds is not offered anywhere else', () => {
    it('a test declared inside a function nothing calls gives no command, alone or joined', () => {
        const dir = projectOf({
            'package.json': '{ "name": "x", "scripts": { "test": "node --test" } }\n',
            'lib.js': 'function target() { return 1; }\nmodule.exports = { target };\n',
            'test/indirect.test.js': "const { test } = require('node:test');\nconst { target } = require('../lib');\nfunction register() {\n    test('never registered', () => { target(); });\n}\n",
            'test/direct.test.js': "const { test } = require('node:test');\nconst { target } = require('../lib');\ntest('registered', () => { target(); });\n",
        });
        try {
            const index = idx(dir);
            index._beginOp();
            try {
                const model = createTestModel(index);
                const indirect = path.join(index.root, 'test/indirect.test.js');
                const direct = path.join(index.root, 'test/direct.test.js');
                assert.strictEqual(model.fileFacts(indirect).runWithheld, 'declared-indirectly');
                assert.deepStrictEqual(commandsFor(model, [indirect]), []);
                assert.deepStrictEqual(commandsFor(model, [indirect, direct]), ['node --test test/direct.test.js']);
            } finally {
                index._endOp();
            }
            assert.deepStrictEqual(index.affectedTests('target', { depth: 2 }).commands, ['node --test test/direct.test.js']);
        } finally {
            rm(dir);
        }
    });
});

describe('test units: a test with no body', () => {
    it('is declared and not executed, whatever the runner calls it', () => {
        const dir = projectOf({
            'package.json': '{ "name": "x", "scripts": { "test": "mocha" } }\n',
            'test/p.test.js': "it('pending, no body');\nit('runs', function () {});\ndescribe('empty group');\n",
        });
        try {
            const rows = rowsOf(idx(dir), 'test/p.test.js');
            assert.deepStrictEqual(rows.units.filter(unit => unit.kind === 'test').map(unit => `${unit.label}:${!!unit.skipped}`),
                ['pending, no body:true', 'runs:false']);
            assert.strictEqual(rows.facts.tests, 1);
        } finally {
            rm(dir);
        }
    });
});

describe('test units: a focused test and the rest of its file', () => {
    const SOURCE = "it.only('focused', () => {});\nit('left out', () => {});\n";

    it('under jest the others are declared and not executed; under node the mark does nothing by itself', () => {
        const jest = projectOf({
            'package.json': '{ "name": "x", "scripts": { "test": "jest" } }\n',
            'src/f.test.js': SOURCE,
        });
        const node = projectOf({
            'package.json': '{ "name": "x", "scripts": { "test": "node --test" } }\n',
            'src/f.test.js': "const { it } = require('node:test');\n" + SOURCE,
        });
        try {
            const underJest = rowsOf(idx(jest), 'src/f.test.js');
            assert.deepStrictEqual(underJest.units.map(unit => `${unit.label}:${!!unit.skipped}`),
                ['focused:false', 'left out:true']);
            assert.strictEqual(underJest.facts.tests, 1);
            const underNode = rowsOf(idx(node), 'src/f.test.js');
            assert.deepStrictEqual(underNode.units.map(unit => `${unit.label}:${!!unit.skipped}`),
                ['focused:false', 'left out:false']);
            assert.strictEqual(underNode.facts.tests, 2);
        } finally {
            rm(jest);
            rm(node);
        }
    });
});

describe('test units: check names nothing to run that would not run', () => {
    it('with no runner proven, a file whose tests are declared inside functions is not suggested', () => {
        const dir = projectOf({
            'lib.js': 'function target() { return 1; }\nmodule.exports = { target };\n',
            'src/indirect.test.js': "const { target } = require('../lib');\nfunction register() {\n    it('never registered', () => { target(); });\n}\nmodule.exports = { register };\n",
            'src/direct.test.js': "const { target } = require('../lib');\nit('registered', () => { target(); });\n",
        });
        try {
            git(dir, 'init', '-q');
            git(dir, 'add', '-A');
            git(dir, 'commit', '-q', '-m', 'base');
            fs.writeFileSync(path.join(dir, 'lib.js'), 'function target() { return 1 + 0; }\nmodule.exports = { target };\n');
            const result = execute(idx(dir), 'check', {});
            assert.ok(result.ok, result.error);
            const action = result.result.actions.find(row => row.kind === 'tests_to_run');
            assert.strictEqual(action.message, 'Run tests: src/direct.test.js');
            assert.strictEqual(action.commands, undefined);
            const text = output.formatAffectedTests(idx(dir).affectedTests('target', { depth: 2 }));
            // One declaration that exists once for every call of its
            // function: a lower bound, and a test that runs only sometimes.
            assert.match(text, /src\/indirect\.test\.js \(links: [^)]*\) · at least 1 test \(1 conditional\) · no command: declared-indirectly/);
        } finally {
            rm(dir);
        }
    });
});

describe('test units: the judge rejects what the runner contradicts', () => {
    const unit = (line, more = {}) => ({
        id: 'a.test.js::same', file: 'a.test.js', line, startLine: line, endLine: line,
        selector: null, conditional: false, skipped: false, inherited: false, ...more,
    });
    const files = tests => [{ file: 'a.test.js', role: 'tests', run: 'run a.test.js', tests }];
    const kinds = (testCase, answer, ran) => judgeWholeRun(testCase, answer, ran).problems.map(problem => problem.kind);

    it('a test called skipped that executes is a false skip', () => {
        assert.deepStrictEqual(kinds({}, { units: [unit(3, { skipped: true })], files: files(0) }, ['a.test.js:3']),
            ['FALSE-SKIP']);
        assert.deepStrictEqual(kinds({}, { units: [unit(3, { skipped: true })], files: files(0) }, []), []);
    });

    it('two declarations of one name are two identities: one executing does not stand for the other', () => {
        const answer = { units: [unit(3), unit(4)], files: files(2) };
        assert.deepStrictEqual(kinds({}, answer, ['a.test.js:3', 'a.test.js:4']), []);
        assert.deepStrictEqual(kinds({}, answer, ['a.test.js:3']), ['FALSE-UNIT']);
    });

    it('a weaker claim must be named by the case, and a count must be the listed tests', () => {
        const answer = { units: [unit(3, { conditional: true })], files: files(1) };
        assert.deepStrictEqual(kinds({}, answer, []), ['SOMETIMES']);
        assert.deepStrictEqual(kinds({ sometimes: ['a.test.js::same'] }, answer, []), []);
        assert.deepStrictEqual(kinds({}, { units: [unit(3)], files: files(2) }, ['a.test.js:3']), ['COUNT']);
    });

    it('an execution no listed unit owns is undeclared, and makes a support label false', () => {
        assert.deepStrictEqual(kinds({}, { units: [unit(3)], files: files(1) }, ['a.test.js:3', 'a.test.js:9']),
            ['UNDECLARED', 'INEXACT-COUNT']);
        const support = { units: [], files: [{ file: 'helper.js', role: 'support', run: null, tests: 0 }] };
        assert.deepStrictEqual(kinds({}, support, ['helper.js:2']), ['FALSE-SUPPORT', 'UNDECLARED']);
    });

    it('a count is exact only where the runner executes nothing more from the file', () => {
        const lower = [{ file: 'a.test.js', role: 'tests', run: 'run a.test.js', tests: 1, more: true }];
        const ran = ['a.test.js:3', 'a.test.js:9'];
        // Naming the test the engine does not list does not excuse the count.
        assert.deepStrictEqual(kinds({ undeclared: ['a.test.js:9'] }, { units: [unit(3)], files: files(1) }, ran), ['INEXACT-COUNT']);
        // A lower bound is the weaker claim, and has to be deliberate.
        assert.deepStrictEqual(kinds({ undeclared: ['a.test.js:9'] }, { units: [unit(3)], files: lower }, ran), ['LOWER-BOUND']);
        assert.deepStrictEqual(kinds({ undeclared: ['a.test.js:9'], atLeast: ['a.test.js'] }, { units: [unit(3)], files: lower }, ran), []);
        assert.deepStrictEqual(kinds({ atLeast: ['a.test.js'] }, { units: [unit(3)], files: files(1) }, ['a.test.js:3']), ['LOWER-BOUND']);
        // What the commands print (every line of the file linked) is the file's own answer.
        const printed = linked => [{ file: 'a.test.js', role: 'tests', run: 'run a.test.js', tests: 1, more: false, linked }];
        assert.deepStrictEqual(kinds({}, { units: [unit(3)], files: printed({ tests: 1, more: false }) }, ['a.test.js:3']), []);
        assert.deepStrictEqual(kinds({}, { units: [unit(3)], files: printed({ tests: 2, more: false }) }, ['a.test.js:3']), ['COUNT']);
        assert.deepStrictEqual(kinds({}, { units: [unit(3)], files: printed({ tests: 1, more: true }) }, ['a.test.js:3']), ['COUNT']);
    });

    it('an inherited test is the body the engine names: another body running is not it', () => {
        const inherited = unit(5, {
            id: 'child.py::TestLeaf > test_shared', file: 'child.py', inherited: true,
            origin: { file: 'base.py', startLine: 10, endLine: 12 },
        });
        const answer = { units: [inherited], files: [{ file: 'child.py', role: 'tests', run: 'x', tests: 1 }] };
        assert.deepStrictEqual(kinds({}, answer, ['child.py::TestLeaf > test_shared', 'base.py:11']), []);
        assert.deepStrictEqual(kinds({}, answer, ['child.py::TestLeaf > test_shared', 'base.py:4']), ['UNDECLARED']);
    });

    it('a file command is not held to a shared body only its conditional tests own, and is held to their own identities', () => {
        const inherited = more => unit(3, { id: 'Child.cs::Child > Plain', file: 'Child.cs', inherited: true,
            origin: { file: 'Base.cs', startLine: 10, endLine: 12 }, ...more });
        // Another class ran the body: the whole run does not say this one did.
        assert.strictEqual(sharedBodyOnly([inherited({ conditional: true })], 'Base.cs:11'), true);
        // The test's own label, a test that is said to run, a test that stands in the file: held to.
        assert.strictEqual(sharedBodyOnly([inherited({ conditional: true })], 'Child.cs::Child > Plain'), false);
        assert.strictEqual(sharedBodyOnly([inherited({ conditional: false })], 'Base.cs:11'), false);
        assert.strictEqual(sharedBodyOnly([inherited({ conditional: true }), inherited({ conditional: false })], 'Base.cs:11'), false);
        assert.strictEqual(sharedBodyOnly([unit(3, { conditional: true })], 'a.test.js:3'), false);
        assert.strictEqual(sharedBodyOnly([], 'Base.cs:11'), false);
    });

    it('a test the engine says may run one of several bodies owns each of them, and no other', () => {
        const undecided = unit(3, {
            id: 'Child.java::Child > typed', file: 'Child.java', inherited: true, conditional: true,
            origin: { file: 'Base.java', startLine: 10, endLine: 12 },
            alternatives: [{ file: 'Child.java', startLine: 5, endLine: 7 }],
        });
        const answer = { units: [undecided], files: [{ file: 'Child.java', role: 'tests', run: 'x', tests: 1 }] };
        const named = { sometimes: ['Child.java::Child > typed'] };
        assert.deepStrictEqual(kinds(named, answer, ['Child.java::Child > typed', 'Base.java:11']), []);
        assert.deepStrictEqual(kinds(named, answer, ['Child.java::Child > typed', 'Child.java:6']), []);
        assert.deepStrictEqual(kinds(named, answer, []), []);
        assert.deepStrictEqual(kinds(named, answer, ['Child.java::Child > typed', 'Child.java:9']), ['UNDECLARED', 'INEXACT-COUNT']);
        // Saying so is a weaker claim: the case has to name it.
        assert.deepStrictEqual(kinds({}, answer, ['Child.java::Child > typed', 'Child.java:6']), ['SOMETIMES']);
    });
});

describe('test units: Python collection is read from syntax, and the last assignment is the one in effect', () => {
    const rows = source => {
        const dir = projectOf({ 'pytest.ini': '[pytest]\n', 'tests/test_f.py': source });
        try {
            return rowsOf(idx(dir), 'tests/test_f.py');
        } finally {
            rm(dir);
        }
    };
    const shape = found => found.units.filter(unit => unit.kind === 'test')
        .map(unit => `${unit.label}:${unit.skipped ? 'skipped' : unit.conditional ? 'sometimes' : 'runs'}`);

    for (const [form, source, expected] of [
        ['a switch inside a string or a comment is text',
            'DOC = """\n__test__ = False\npytestmark = pytest.mark.skip\n"""\n# __test__ = False\n\ndef test_a():\n    pass\n', ['test_a:runs']],
        ['a module switched off and on again',
            '__test__ = False\n__test__ = True\n\ndef test_a():\n    pass\n', ['test_a:runs']],
        ['a module switched on and off again',
            '__test__ = True\n__test__ = False\n\ndef test_a():\n    pass\n', []],
        ['a class switched off and on again',
            'class TestC:\n    __test__ = False\n    __test__ = True\n\n    def test_a(self):\n        pass\n', ['TestC > test_a:runs']],
        ['a function switched off and on again',
            'def test_a():\n    pass\n\ntest_a.__test__ = False\ntest_a.__test__ = True\n', ['test_a:runs']],
        ['a switch in a branch settles nothing',
            'import os\nif os.environ.get("X"):\n    __test__ = False\n\ndef test_a():\n    pass\n', ['test_a:sometimes']],
        ['a module mark that is not a skip',
            'import pytest\npytestmark = pytest.mark.filterwarnings("ignore:skip")\n\ndef test_a():\n    pass\n', ['test_a:runs']],
        ['a class mark that is not a skip',
            'import pytest\nclass TestC:\n    pytestmark = [pytest.mark.filterwarnings("ignore:skip")]\n\n    def test_a(self):\n        pass\n', ['TestC > test_a:runs']],
        ['a skip among the module marks',
            'import pytest\npytestmark = [pytest.mark.filterwarnings("ignore"), pytest.mark.skip(reason="x")]\n\ndef test_a():\n    pass\n', ['test_a:skipped']],
        ['a module mark that is not written out',
            'import pytest\nfrom marks import ALL\npytestmark = ALL\n\ndef test_a():\n    pass\n', ['test_a:sometimes']],
        ['a decorator of the file that is only called skip',
            'def skip(function):\n    return function\n\n@skip\ndef test_a():\n    pass\n', ['test_a:sometimes']],
        ['unittest.skip under another name',
            'from unittest import skip as leave_out\n\n@leave_out("x")\ndef test_a():\n    pass\n', ['test_a:skipped']],
        ['pytest.mark under another name',
            'from pytest import mark as m\n\n@m.skip\ndef test_a():\n    pass\n\n@m.parametrize("skip", [1])\ndef test_b(skip):\n    pass\n', ['test_a:skipped', 'test_b:runs']],
    ]) {
        it(form, () => assert.deepStrictEqual(shape(rows(source)), expected));
    }
});

describe('test units: a JavaScript name is what it is bound to where the call stands', () => {
    const HEAD = "const { test, describe, it } = require('node:test');\n";
    const names = (source, extra = {}) => {
        const dir = projectOf({
            'package.json': '{ "name": "x", "scripts": { "test": "node --test" } }\n',
            'test/b.test.js': source, ...extra,
        });
        try {
            return rowsOf(idx(dir), 'test/b.test.js').units.filter(unit => unit.kind === 'test').map(unit => unit.label);
        } finally {
            rm(dir);
        }
    };

    it('a function imported from a project module that is not the runner declares nothing', () => {
        assert.deepStrictEqual(names("const { test } = require('node:test');\nconst { it } = require('../helper');\nit('not a test', () => {});\ntest('real', () => {});\n",
            { 'helper.js': 'function it(name, callback) { return name; }\nmodule.exports = { it };\n' }), ['real']);
    });

    it('the runner taken through a project module is the runner, under the names the module gives', () => {
        assert.deepStrictEqual(names("const { spec, group } = require('../harness');\ngroup('g', () => {\n    spec('through', () => {});\n});\n",
            { 'harness.js': "const runner = require('node:test');\nmodule.exports = { spec: runner.it, group: runner.describe };\n" }),
        ['g > through']);
    });

    for (const [form, body, expected] of [
        ['a constant of the suite', "describe('s', () => {\n    const it = (name, callback) => name;\n    it('fake', () => {});\n    test('real', () => {});\n});\n", ['s > real']],
        ['a function of the suite', "describe('s', () => {\n    function it(name, callback) { return name; }\n    it('fake', () => {});\n    test('real', () => {});\n});\n", ['s > real']],
        ['a parameter', "function register(test) {\n    test('fake', () => {});\n}\nregister(name => name);\ntest('real', () => {});\n", ['real']],
        ['a loop variable', "for (const it of [name => name]) {\n    it('fake', () => {});\n}\nit('real', () => {});\n", ['real']],
        ['a caught value', "try {\n    throw name => name;\n} catch (test) {\n    test('fake', () => {});\n}\ntest('real', () => {});\n", ['real']],
        ['a constant of a block ends with the block', "{\n    const test = name => name;\n    test('fake', () => {});\n}\ntest('real', () => {});\n", ['real']],
    ]) {
        it(`${form} shadows the runner there and nowhere else`, () => assert.deepStrictEqual(names(HEAD + body), expected));
    }

    it('a call through a name that is not read is no test, and the file stays a test file', () => {
        const dir = projectOf({
            'package.json': '{ "name": "x", "scripts": { "test": "node --test test/wrapped.js" } }\n',
            'test/wrapped.js': "const { it: real } = require('node:test');\nconst it = wrap(real);\nit('through a wrapper', () => {});\nfunction wrap(f) { return f; }\n",
            'test/values.js': "const runner = require('node:test');\nmodule.exports = { it: runner.it };\n",
        });
        try {
            const index = idx(dir);
            const wrapped = rowsOf(index, 'test/wrapped.js');
            assert.deepStrictEqual(wrapped.units, []);
            assert.strictEqual(wrapped.facts.role, 'tests');
            assert.strictEqual(selectorText(wrapped.facts.run), 'node --test test/wrapped.js');
            assert.strictEqual(rowsOf(index, 'test/values.js').facts.role, 'support',
                'a file that only hands the runner on declares and calls nothing');
        } finally {
            rm(dir);
        }
    });
});

describe('test units: what a focus leaves out is each runner\'s own rule', () => {
    const SOURCE = [
        "describe.only('outer', () => {",
        "    it.only('one', () => {});",
        "    it('two', () => {});",
        "    describe('inner', () => {",
        "        it('three', () => {});",
        '    });',
        '});',
        "describe('plain', () => {",
        "    it.only('direct', () => {});",
        "    describe.only('nested focus', () => {",
        "        it('in nested focus', () => {});",
        '    });',
        "    describe('nested plain', () => {",
        "        it('in nested plain', () => {});",
        '    });',
        '});',
        "it('outside', () => {});",
        '',
    ].join('\n');
    const running = (script, head = '') => {
        const dir = projectOf({
            'package.json': `{ "name": "x", "scripts": { "test": "${script}" } }\n`,
            'src/n.test.js': head + SOURCE,
        });
        try {
            return rowsOf(idx(dir), 'src/n.test.js').units.filter(unit => unit.kind === 'test' && !unit.skipped)
                .map(unit => unit.name);
        } finally {
            rm(dir);
        }
    };

    it('jest: a marked suite passes its mark down, except to the siblings of a marked test', () => {
        assert.deepStrictEqual(running('jest'), ['one', 'three', 'direct', 'in nested focus']);
    });
    it('mocha: a suite with marked tests of its own runs those and nothing else of it', () => {
        assert.deepStrictEqual(running('mocha'), ['one', 'direct']);
    });
    it('vitest: everything inside a marked suite runs', () => {
        assert.deepStrictEqual(running('vitest run'), ['one', 'two', 'three', 'direct', 'in nested focus']);
    });
    it('node: the mark does nothing without its flag', () => {
        assert.deepStrictEqual(running('node --test', "const { describe, it } = require('node:test');\n"),
            ['one', 'two', 'three', 'direct', 'in nested focus', 'in nested plain', 'outside']);
    });
    it('a marked suite that holds no test leaves nothing out under jest', () => {
        const units = [
            { kind: 'suite', only: true, parent: -1 },
            { kind: 'test', parent: -1 },
        ];
        assert.strictEqual(focusedOut(units, 'jest').size, 0);
        assert.strictEqual(focusedOut(units, 'vitest').size, 1);
    });
});

describe('test units: marks and proofs are read where they are written', () => {
    it('a Go example runs when a comment of its body is an output comment, not when a string says so', () => {
        const dir = projectOf({
            'go.mod': 'module example.com/m\n\ngo 1.21\n',
            'util.go': 'package m\n\nfunc Add() {}\nfunc Sub() {}\nfunc Div() {}\n',
            'ex_test.go': 'package m\n\nimport "fmt"\n\nfunc ExampleAdd() {\n\tfmt.Println("hi")\n\t// Output: hi\n}\n\nfunc ExampleSub() {\n\t_ = `\n// Output: text in a string\n`\n}\n\nfunc ExampleDiv() {\n\tfmt.Println("hi")\n\t/* Output:\n\thi\n\t*/\n}\n',
        });
        try {
            assert.deepStrictEqual(rowsOf(idx(dir), 'ex_test.go').units.map(unit => unit.label), ['ExampleAdd', 'ExampleDiv']);
        } finally {
            rm(dir);
        }
    });

    it('a Go file named like a test file that declares no test is support', () => {
        const dir = projectOf({
            'go.mod': 'module example.com/m\n\ngo 1.21\n',
            'helpers_test.go': 'package m\n\nfunc build() int { return 1 }\n',
        });
        try {
            assert.strictEqual(rowsOf(idx(dir), 'helpers_test.go').facts.role, 'support');
        } finally {
            rm(dir);
        }
    });

    it('xUnit Skip is an argument of the attribute, not a word in one of its strings', () => {
        const dir = projectOf({
            'T.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="xunit" Version="2.9.3" /></ItemGroup></Project>\n',
            'T.cs': 'using Xunit;\nnamespace N {\n    public class T {\n        [Fact(DisplayName = "when asked to, Skip = no")]\n        public void Runs() {}\n        [Fact(Skip = "not now")]\n        public void Off() {}\n    }\n}\n',
        });
        try {
            assert.deepStrictEqual(rowsOf(idx(dir), 'T.cs').units.filter(unit => unit.kind === 'test')
                .map(unit => `${unit.name}:${!!unit.skipped}`), ['Runs:false', 'Off:true']);
        } finally {
            rm(dir);
        }
    });

    it('a requirement names a package; a comment or another package\'s name does not', () => {
        assert.strictEqual(namesRequirement('requests>=2\npytest>=7\n', 'pytest'), true);
        assert.strictEqual(namesRequirement('dev = ["pytest", "ruff"]\n', 'pytest'), true);
        assert.strictEqual(namesRequirement('pytest = "^8"\n', 'pytest'), true);
        assert.strictEqual(namesRequirement('# we do not use pytest\nnose\n', 'pytest'), false);
        assert.strictEqual(namesRequirement('pytest-cov>=2\n', 'pytest'), false);
        assert.strictEqual(namesRequirement('mypytest\n', 'pytest'), false);
    });
});

// ---------------------------------------------------------------------------
// What is passed, written, imported and configured
// ---------------------------------------------------------------------------

/** The answer for one file of a project written out for the question. */
function answerFor(files, relativePath) {
    const dir = projectOf(files);
    try {
        const found = rowsOf(idx(dir), relativePath);
        return { facts: found.facts, units: found.units.filter(unit => unit.kind === 'test') };
    } finally {
        rm(dir);
    }
}
const labelsOf = (units, keep = () => true) => units.filter(keep).map(unit => unit.label);
const NODE = { 'package.json': '{ "name": "x", "scripts": { "test": "node --test" } }\n' };
const NODE_HEAD = "const { test } = require('node:test');\n";

describe('test units: the body of a test is whatever is passed for it', () => {
    const units = source => answerFor({ ...NODE, 'test/b.test.js': NODE_HEAD + source }, 'test/b.test.js');

    it('a named function, with or without options before it, is a body', () => {
        const { facts, units: found } = units("function body() {}\ntest('named', body);\ntest('with options', { timeout: 1000 }, body);\n");
        assert.strictEqual(facts.tests, 2);
        assert.deepStrictEqual(found.map(unit => [unit.label, !!unit.skipped, !!unit.conditional]),
            [['named', false, false], ['with options', false, false]]);
    });

    it('a member, the result of a call and a spread are taken to be one', () => {
        const { units: found } = units("const bodies = { one() {} };\nconst wrap = fn => fn;\ntest('member', bodies.one);\ntest('wrapped', wrap(() => {}));\ntest(...['spread', () => {}]);\n");
        assert.deepStrictEqual(found.map(unit => !!unit.skipped), [false, false, false]);
    });

    it('a test given nothing that can be a body has nothing to execute', () => {
        const { facts, units: found } = units("const options = { timeout: 1 };\nconst nothing = undefined;\ntest('options only', options);\ntest('undefined', nothing);\ntest('none');\n");
        assert.strictEqual(facts.tests, 0);
        assert.deepStrictEqual(found.map(unit => !!unit.skipped), [true, true, true]);
    });

    it('a title that is a name is the title, not an option', () => {
        const { units: found } = units("const title = 'computed';\ntest(title, () => {});\n");
        assert.deepStrictEqual(found.map(unit => [!!unit.skipped, !!unit.conditional]), [[false, false]]);
    });

    it('a skip option is its value: a falsy literal does not skip, one that is not written out may', () => {
        const state = source => {
            const [unit] = units(source).units;
            return unit.skipped ? 'skipped' : unit.conditional ? 'conditional' : 'runs';
        };
        for (const [options, expected] of [
            ["{ skip: '' }", 'runs'], ['{ skip: 0 }', 'runs'], ['{ skip: null }', 'runs'], ['{ skip: undefined }', 'runs'],
            ['{ skip: false }', 'runs'], ["{ skip: 'not today' }", 'skipped'], ['{ skip: 1 }', 'skipped'],
            ["{ ['skip']: true }", 'skipped'], ['{ skip }', 'conditional'], ['{ ...opts }', 'conditional'],
            ['opts', 'conditional'], ['{ skip: flag() }', 'conditional'],
        ]) {
            assert.strictEqual(state(`const skip = true;\nconst opts = { skip: true };\nconst flag = () => true;\ntest('t', ${options}, () => {});\n`), expected, options);
        }
    });
});

describe('test units: a name written more than once is read only where every write agrees', () => {
    const FAKE = 'const fake = (name, fn) => name;\n';
    const names = (source, file = 'test/b.test.js', manifest = NODE) =>
        labelsOf(answerFor({ ...manifest, [file]: source }, file).units);

    it('an alias assigned something else afterwards declares nothing', () => {
        assert.deepStrictEqual(names(`${NODE_HEAD}${FAKE}let caseFn = test;\ncaseFn = fake;\ncaseFn('not a test', () => {});\ntest('real', () => {});\n`), ['real']);
    });

    it('a var in a block and a function declared later belong to the whole function', () => {
        assert.deepStrictEqual(names(`${NODE_HEAD}${FAKE}if (true) { var it = fake; }\nit('not a test', () => {});\nspecify('not a test either', () => {});\nfunction specify(name, fn) { return name; }\ntest('real', () => {});\n`), ['real']);
    });

    it('a write inside a function, a destructuring assignment and a write to the global count', () => {
        assert.deepStrictEqual(names(`${NODE_HEAD}${FAKE}let swapped = test;\nfunction swap() { swapped = fake; }\nswap();\nswapped('a', () => {});\nlet picked = test;\n({ picked } = { picked: fake });\npicked('b', () => {});\nglobalThis.fit = fake;\nfit('c', () => {});\ntest('real', () => {});\n`), ['real']);
    });

    it('a function declared in a block may be the name outside it', () => {
        assert.deepStrictEqual(names(`${NODE_HEAD}${FAKE}{ function specify(name, fn) { return name; } }\nspecify('not a test', () => {});\ntest('real', () => {});\n`), ['real']);
    });

    it('inside with, and after eval in the same function, a name is not read', () => {
        assert.deepStrictEqual(names(`${NODE_HEAD}${FAKE}with ({ test: fake }) {\n    test('inside with', () => {});\n}\nfunction scoped() {\n    eval('var test = fake');\n    test('after eval', () => {});\n}\nscoped();\ntest('real', () => {});\n`), ['real']);
    });

    it('a name declared bare and assigned once holds that value', () => {
        assert.deepStrictEqual(names("let declare;\ndeclare = require('node:test').test;\ndeclare('assigned once', () => {});\n"), ['assigned once']);
    });

    it('a declaration for the type checker binds nothing at run time', () => {
        assert.deepStrictEqual(names("declare const it: (name: string, fn: () => void) => void;\nit('global', () => {});\n", 'test/b.test.ts',
            { 'package.json': '{ "name": "x", "scripts": { "test": "mocha" } }\n' }), ['global']);
    });

    it('a call given the global object leaves the runner\'s globals, unless it defines or assigns them', () => {
        const JEST = { 'package.json': '{ "name": "x", "scripts": { "test": "jest" } }\n' };
        const under = source => labelsOf(answerFor({ ...JEST, 'test/a.test.js': source }, 'test/a.test.js').units);
        assert.deepStrictEqual(under("jest.spyOn(global, 'fetch');\nsinon.stub(window, 'open');\nrender(globalThis);\ntest('kept', () => {});\n"), ['kept']);
        assert.deepStrictEqual(under("Object.defineProperty(globalThis, 'matchMedia', { value: () => {} });\ntest('kept', () => {});\n"), ['kept']);
        assert.deepStrictEqual(under("Object.defineProperty(globalThis, 'test', { value: () => {} });\ntest('not read', () => {});\n"), []);
        assert.deepStrictEqual(under("Object.assign(global, { test: () => {} });\ntest('not read', () => {});\nit('kept', () => {});\n"), ['kept']);
        assert.deepStrictEqual(under("Object.assign(global, require('./helpers'));\ntest('not read', () => {});\n"), []);
    });

    it('a name that is assigned from itself is not unread for that', () => {
        const { facts } = answerFor({
            'package.json': '{ "name": "x", "scripts": { "test": "mocha test/a.test.js" } }\n',
            'test/a.test.js': "it('a', () => {});\n",
            'test/support/render.js': 'module.exports = function render(str, done) {\n    str = str.replace(/a/g, "b");\n    done(null, str.trim());\n};\n',
        }, 'test/support/render.js');
        assert.strictEqual(facts.role, 'support');
    });

    it('a helper that calls through its loop variables is not a test file', () => {
        const { facts } = answerFor({
            'package.json': '{ "name": "x", "scripts": { "test": "node --test test/a.test.js" } }\n',
            'test/a.test.js': `${NODE_HEAD}test('a', () => {});\n`,
            'test/helpers/kill.js': 'function stop(children) {\n    for (const child of children) child.kill();\n    let n = 0;\n    n++;\n}\nmodule.exports = { stop };\n',
        }, 'test/helpers/kill.js');
        assert.strictEqual(facts.role, 'support');
    });
});

describe('test units: what pytest collects is what the names hold when the module has run', () => {
    const PYTEST = { 'pytest.ini': '[pytest]\n', 'tests/__init__.py': '' };
    const units = (source, more = {}) => answerFor({ ...PYTEST, 'tests/test_x.py': source, ...more }, 'tests/test_x.py');
    const stateOf = unit => unit.skipped ? 'skipped' : unit.conditional ? 'conditional' : 'runs';

    it('a switch written again with a value that is not a literal no longer says off', () => {
        for (const source of [
            '__test__ = False\n__test__ = bool(1)\n\ndef test_actual():\n    pass\n',
            '__test__ = False\nif True:\n    __test__ = True\n\ndef test_actual():\n    pass\n',
            'class TestActual:\n    __test__ = False\n    __test__ = bool(1)\n    def test_actual(self):\n        pass\n',
            'def test_actual():\n    pass\n\ntest_actual.__test__ = False\ntest_actual.__test__ = bool(1)\n',
        ]) {
            const { facts, units: found } = units(source);
            assert.deepStrictEqual(found.map(unit => [unit.name, stateOf(unit), unit.selectorWithheld]),
                [['test_actual', 'conditional', 'collection-switch']], source);
            assert.notStrictEqual(facts.runWithheld, 'collection-switched-off', source);
        }
    });

    it('the last literal write decides, for the module, a class and a function', () => {
        assert.deepStrictEqual(units('__test__ = True\n__test__ = False\n\ndef test_off():\n    pass\n').facts.runWithheld, 'collection-switched-off');
        assert.deepStrictEqual(units('class TestBackOn:\n    __test__ = False\n    __test__ = True\n    def test_on(self):\n        pass\n\ndef test_f():\n    pass\n\ntest_f.__test__ = False\ntest_f.__test__ = True\n')
            .units.map(unit => [unit.label, stateOf(unit)]), [['TestBackOn > test_on', 'runs'], ['test_f', 'runs']]);
    });

    it('pytestmark is its last write: replaced, in a branch, added to', () => {
        const mark = body => stateOf(units(`import pytest\n${body}\ndef test_a():\n    pass\n`).units[0]);
        assert.strictEqual(mark('pytestmark = pytest.mark.skip\npytestmark = []\n'), 'runs');
        assert.strictEqual(mark('pytestmark = []\npytestmark = pytest.mark.skip\n'), 'skipped');
        assert.strictEqual(mark('if True:\n    pytestmark = pytest.mark.skip\n'), 'conditional');
        assert.strictEqual(mark('pytestmark = []\npytestmark += [pytest.mark.skip]\n'), 'conditional');
    });

    it('a definition overwritten or deleted is gone; one in a branch exists only sometimes', () => {
        const { units: found } = units('import sys\n\ndef test_gone():\n    pass\n\ntest_gone = None\n\ndef test_deleted():\n    pass\n\ndel test_deleted\n\ndef test_kept():\n    pass\n\nif sys.platform == "nope":\n    def test_never():\n        pass\nelse:\n    def test_else():\n        pass\n\nclass TestBody:\n    def test_none(self):\n        pass\n    test_none = None\n    if True:\n        def test_in_branch(self):\n            pass\n');
        assert.deepStrictEqual(found.map(unit => [unit.label, stateOf(unit), unit.selectorWithheld || null]), [
            ['test_kept', 'runs', null],
            ['test_never', 'conditional', 'defined-conditionally'],
            ['test_else', 'conditional', 'defined-conditionally'],
            ['TestBody > test_in_branch', 'conditional', 'defined-conditionally'],
        ]);
    });

    it('a class or function taken by an import is collected where it is imported, under the name it gets', () => {
        const base = 'import unittest\n\nclass TestBase:\n    def test_shared(self):\n        pass\n\nclass CaseBase(unittest.TestCase):\n    def test_case_shared(self):\n        pass\n\nclass Plain:\n    def test_plain(self):\n        pass\n\ndef test_function_elsewhere():\n    pass\n';
        const { units: found } = units('from tests.base import TestBase, CaseBase\nfrom tests.base import test_function_elsewhere\nfrom tests.base import TestBase as Renamed\nfrom tests.base import Plain as TestPlain\n\nclass ChildCase(CaseBase):\n    pass\n',
            { 'tests/base.py': base });
        assert.deepStrictEqual(found.map(unit => [unit.label, unit.inheritedFrom, unit.selector && unit.selector.command]), [
            ['CaseBase > test_case_shared', 'tests/base.py:8', 'pytest tests/test_x.py::CaseBase::test_case_shared'],
            ['TestBase > test_shared', 'tests/base.py:4', 'pytest tests/test_x.py::TestBase::test_shared'],
            ['test_function_elsewhere', 'tests/base.py:15', 'pytest tests/test_x.py::test_function_elsewhere'],
            ['TestPlain > test_plain', 'tests/base.py:12', 'pytest tests/test_x.py::TestPlain::test_plain'],
            ['ChildCase > test_case_shared', 'tests/base.py:8', 'pytest tests/test_x.py::ChildCase::test_case_shared'],
        ]);
    });

    it('a module whose name pytest does not look for declares no test, and still lends its classes', () => {
        const files = {
            ...PYTEST, 'tests/base.py': 'class TestBase:\n    def test_shared(self):\n        pass\n',
            'tests/test_x.py': 'from tests.base import TestBase\n',
        };
        assert.deepStrictEqual([answerFor(files, 'tests/base.py').facts.role, answerFor(files, 'tests/base.py').units.length], ['support', 0]);
        assert.strictEqual(answerFor(files, 'tests/test_x.py').facts.tests, 1);
    });

    it('a line of a body that runs elsewhere reaches the tests that run it', () => {
        const dir = projectOf({
            ...PYTEST, 'tests/base.py': 'class TestBase:\n    def test_shared(self):\n        pass\n\ndef test_fn():\n    pass\n',
            'tests/test_x.py': 'from tests.base import TestBase, test_fn\n',
        });
        try {
            const index = idx(dir);
            index._beginOp();
            const model = createTestModel(index);
            const runs = line => model.runsAt(path.join(dir, 'tests/base.py'), line)
                .map(run => `${path.relative(dir, run.filePath)}::${unitLabel(run.unit)}`);
            assert.deepStrictEqual(runs(3), ['tests/test_x.py::TestBase > test_shared']);
            assert.deepStrictEqual(runs(6), ['tests/test_x.py::test_fn']);
            index._endOp();
        } finally {
            rm(dir);
        }
    });
});

describe('test units: pytest options the project configures are applied or the command is withheld', () => {
    const project = (addopts, source, more = {}) => ({
        'pytest.ini': `[pytest]\naddopts = ${addopts}\n`, 'tests/__init__.py': '', 'tests/test_x.py': source, ...more,
    });
    const MARKED = 'import pytest\nfrom tests.deco import passthrough\n\nslow = pytest.mark.slow\n\n@pytest.mark.slow\ndef test_marked():\n    pass\n\n@slow\ndef test_through_a_name():\n    pass\n\n@pytest.mark.slow\nclass TestMarked:\n    def test_inside(self):\n        pass\n\nclass TestBodyMark:\n    pytestmark = pytest.mark.slow\n    def test_under(self):\n        pass\n\nclass TestDerived(TestBodyMark):\n    def test_own(self):\n        pass\n\n@passthrough\ndef test_decorated_elsewhere():\n    pass\n\ndef test_plain():\n    pass\n';

    it('a mark expression leaves out the tests that carry the mark, however it reaches them', () => {
        const { facts, units } = answerFor(project('-ra -m "not slow" --strict-markers', MARKED, { 'tests/deco.py': 'def passthrough(f):\n    return f\n' }), 'tests/test_x.py');
        assert.deepStrictEqual(units.map(unit => [unit.label, unit.skipped ? unit.selectorWithheld : unit.conditional ? 'conditional' : 'runs']), [
            ['test_marked', 'deselected-by-options'], ['test_through_a_name', 'deselected-by-options'],
            ['TestMarked > test_inside', 'deselected-by-options'], ['TestBodyMark > test_under', 'deselected-by-options'],
            ['TestDerived > test_under', 'deselected-by-options'], ['TestDerived > test_own', 'deselected-by-options'],
            ['test_decorated_elsewhere', 'conditional'], ['test_plain', 'runs'],
        ]);
        assert.strictEqual(facts.tests, 2);
    });

    it('a file whose tests are all left out has no command; a test left out by its id is not counted', () => {
        assert.strictEqual(answerFor(project('-m "not slow"', 'import pytest\npytestmark = [pytest.mark.slow]\n\ndef test_a():\n    pass\n'), 'tests/test_x.py').facts.runWithheld, 'deselected-by-options');
        const { facts, units } = answerFor(project('--deselect tests/test_x.py::test_a', 'def test_a():\n    pass\n\ndef test_b():\n    pass\n'), 'tests/test_x.py');
        assert.deepStrictEqual([facts.tests, units[0].selectorWithheld, units[1].selector.command], [1, 'deselected-by-options', 'pytest tests/test_x.py::test_b']);
    });

    it('an option that may select and is not modeled withholds every command', () => {
        for (const addopts of ['-k "not thing"', 'tests/other', '-p my_plugin', '-o python_functions=check_*', '-p no:skipping']) {
            const { facts, units } = answerFor(project(addopts, 'def test_a():\n    pass\n'), 'tests/test_x.py');
            assert.deepStrictEqual([facts.runWithheld, units[0].selectorWithheld], ['runner-options-not-read', 'runner-options-not-read'], addopts);
        }
    });

    it('options that select nothing leave the commands', () => {
        for (const addopts of ['-ra --showlocals --strict-config --capture=sys -p no:logging -p no:tmpdir', '--tb short -W error --cov=src --cov-report term', '--ignore=tests/legacy --import-mode=importlib -n auto']) {
            const { facts } = answerFor(project(addopts, 'def test_a():\n    pass\n'), 'tests/test_x.py');
            assert.strictEqual(facts.run && facts.run.command, 'pytest tests/test_x.py', addopts);
        }
    });

    it('the pure readers: words, options, mark expressions', () => {
        assert.deepStrictEqual(shellSplit(`-m 'not slow' --tb=short "a b"\\ c`), ['-m', 'not slow', '--tb=short', 'a b c']);
        assert.deepStrictEqual(configArguments({ file: 'pyproject.toml', table: 'addopts = [\n    "-m",\n    "not property",   # opt-in "only"\n    "-p", "no:logging",\n]\n' }, 'addopts'),
            ['-m', 'not property', '-p', 'no:logging']);
        assert.deepStrictEqual(configArguments({ file: 'pytest.ini', table: 'addopts = -ra\n    -m "not slow"\n' }, 'addopts'), ['-ra', '-m', 'not slow']);
        assert.deepStrictEqual(pytestOptions(['-ra', '-m', 'not slow', '--deselect=a::b']), { markExpr: 'not slow', deselect: ['a::b'], unread: false });
        assert.strictEqual(pytestOptions(null).unread, true);
        const selects = (expression, marks, open = false) => markSelects(expression, new Set(marks), open);
        assert.deepStrictEqual([selects('not slow', ['slow']), selects('not slow', []), selects('not slow', [], true)], [false, true, null]);
        assert.deepStrictEqual([selects('slow or (fast and not net)', ['fast']), selects('slow and fast', ['slow'], true), selects('slow and fast', ['slow'])], [true, null, false]);
        assert.strictEqual(selects('slow(reason="x")', ['slow']), null);
    });
});

describe('test units: a decorator, an attribute and an annotation are read by what they are', () => {
    const stateOf = unit => unit.skipped ? 'skipped' : unit.conditional ? 'conditional' : 'runs';

    it('Python: marks by import, patches of the standard library, anything else may do anything', () => {
        const { units } = answerFor({
            'pytest.ini': '[pytest]\n', 'tests/__init__.py': '',
            'tests/deco.py': 'import pytest\nrequires_db = pytest.mark.skip(reason="no db")\n',
            'tests/test_x.py': 'import pytest\nfrom unittest import mock\nfrom tests.deco import requires_db\n\nlater = pytest.mark.skip(reason="later")\n\n@requires_db\ndef test_needs_db():\n    pass\n\n@pytest.mark.xfail(run=False)\ndef test_never_started():\n    pass\n\n@pytest.mark.xfail\ndef test_expected_to_fail():\n    pass\n\n@mock.patch("os.getcwd")\ndef test_patched(cwd):\n    pass\n\n@later\ndef test_marked_by_a_name_of_the_file():\n    pass\n\n@pytest.mark.usefixtures("tmp_path")\ndef test_with_fixture():\n    pass\n',
        }, 'tests/test_x.py');
        assert.deepStrictEqual(units.map(stateOf), ['conditional', 'skipped', 'runs', 'runs', 'skipped', 'runs']);
    });

    it('Python: a module that skips itself at its top runs only sometimes', () => {
        for (const head of ['missing = pytest.importorskip("not_installed")', 'pytest.skip("no", allow_module_level=True)']) {
            const { units } = answerFor({ 'pytest.ini': '[pytest]\n', 'tests/test_x.py': `import pytest\n${head}\n\ndef test_a():\n    pass\n` }, 'tests/test_x.py');
            assert.deepStrictEqual(units.map(stateOf), ['conditional'], head);
        }
    });

    it('Python: a TestCase reached through a class of the project is a TestCase', () => {
        const { units } = answerFor({
            'pytest.ini': '[pytest]\n', 'tests/__init__.py': '',
            'tests/base.py': 'import unittest\n\nclass Base(unittest.TestCase):\n    pass\n',
            'tests/test_x.py': 'from tests.base import Base\n\nclass Checks(Base):\n    def test_a(self):\n        pass\n',
        }, 'tests/test_x.py');
        assert.deepStrictEqual(labelsOf(units), ['Checks > test_a']);
    });

    it('C#: Skip is a value, read where the file holds it', () => {
        const method = (attribute, name) => `        ${attribute}\n        public void ${name}() { }\n`;
        const rows = [
            ['[Fact(Skip = null)]', 'runs'], ['[Fact(Skip = (string)null)]', 'runs'], ['[Fact(Skip = default)]', 'runs'],
            ['[Fact(Skip = Reasons.None)]', 'runs'], ['[Fact(Skip = "")]', 'runs'], ['[Fact(Skip = "why")]', 'skipped'],
            ['[Fact(Skip = Local)]', 'skipped'], ['[Fact(Skip = Reasons.Later)]', 'skipped'], ['[Fact(Skip = nameof(Reasons))]', 'skipped'],
            ['[Fact(Skip = "a" + "b")]', 'skipped'], ['[Fact(Skip = Elsewhere.Why)]', 'conditional'],
            ['[Fact(DisplayName = "Skip = no")]', 'runs'], ['[RetryFact]', 'conditional'],
        ];
        const { units } = answerFor({
            'App.Tests.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="xunit" Version="2.9.3" /></ItemGroup></Project>\n',
            'T.cs': `using Xunit;\nnamespace N\n{\n    public static class Reasons { public const string Later = "later"; public const string None = null; }\n    public class RetryFactAttribute : FactAttribute { }\n    public class T\n    {\n        const string Local = "x";\n${rows.map(([attribute], i) => method(attribute, `M${i}`)).join('')}    }\n}\n`,
        }, 'T.cs');
        assert.deepStrictEqual(units.map(stateOf), rows.map(([, expected]) => expected));
    });

    it('C#: [Ignore] skips, with Until for a time; an attribute that is not a framework\'s own may do anything', () => {
        const { units } = answerFor({
            'App.Tests.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="NUnit" Version="4.0.0" /></ItemGroup></Project>\n',
            'T.cs': 'using NUnit.Framework;\nnamespace N\n{\n    public class T\n    {\n        [Test, Ignore("why")]\n        public void Ignored() { }\n        [Test]\n        [Ignore("why", Until = "2099-01-01")]\n        public void IgnoredForNow() { }\n        [Test, Category("fast")]\n        public void Plain() { }\n        [Test, Platform("Win")]\n        public void OnAPlatform() { }\n    }\n}\n',
        }, 'T.cs');
        assert.deepStrictEqual(units.map(stateOf), ['skipped', 'conditional', 'runs', 'conditional']);
    });

    it('Rust: an attribute macro beside #[test] may rewrite the function; the language\'s own attributes do not', () => {
        const { units } = answerFor({
            'Cargo.toml': '[package]\nname = "x"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': '#[cfg(test)]\nmod tests {\n    #[test]\n    #[should_panic]\n    #[allow(unused)]\n    fn plain() {}\n\n    #[test]\n    #[serial]\n    fn under_a_macro() {}\n\n    #[tokio::test]\n    async fn by_a_test_macro() {}\n\n    #[test]\n    #[ignore = "slow"]\n    fn ignored() {}\n}\n',
        }, 'src/lib.rs');
        assert.deepStrictEqual(units.map(unit => [unit.name, stateOf(unit), !!unit.selector]),
            [['plain', 'runs', true], ['under_a_macro', 'conditional', true], ['by_a_test_macro', 'runs', true], ['ignored', 'skipped', true]]);
    });

    it('Go and pytest: code the runner asks at run time makes the tests beside it conditional', () => {
        const go = main => answerFor({
            'go.mod': 'module example.com/x\n\ngo 1.21\n',
            'main_test.go': `package x\n\nimport (\n\t"os"\n\t"testing"\n)\n\nfunc TestMain(m *testing.M) {\n${main}\n}\n`,
            'a_test.go': 'package x\n\nimport "testing"\n\nfunc TestA(t *testing.T) {}\n',
        }, 'a_test.go').units.map(stateOf);
        assert.deepStrictEqual(go('\tos.Exit(m.Run())'), ['runs']);
        assert.deepStrictEqual(go('\tsetup()\n\tcode := m.Run()\n\tteardown()\n\tos.Exit(code)'), ['runs']);
        assert.deepStrictEqual(go('\tif os.Getenv("CI") == "" {\n\t\tos.Exit(0)\n\t}\n\tos.Exit(m.Run())'), ['conditional']);
        assert.deepStrictEqual(go('\tleak.VerifyTestMain(m)'), ['conditional']);
        assert.deepStrictEqual(go('\tos.Exit(0)'), ['conditional']);
        const hooked = {
            'pytest.ini': '[pytest]\n', 'tests/__init__.py': '',
            'tests/conftest.py': 'def pytest_collection_modifyitems(config, items):\n    del items[:]\n',
            'tests/test_x.py': 'def test_a():\n    pass\n', 'other/test_y.py': 'def test_b():\n    pass\n',
        };
        assert.deepStrictEqual(answerFor(hooked, 'tests/test_x.py').units.map(stateOf), ['conditional']);
        // pytest calls that hook once, with every test of the run: it
        // holds for the other directory too. A hook it calls for one test
        // holds below its conftest.py only.
        assert.deepStrictEqual(answerFor(hooked, 'other/test_y.py').units.map(stateOf), ['conditional']);
        const perTest = { ...hooked, 'tests/conftest.py': 'import pytest\n\ndef pytest_runtest_setup(item):\n    pytest.skip("no")\n' };
        assert.deepStrictEqual(answerFor(perTest, 'tests/test_x.py').units.map(stateOf), ['conditional']);
        assert.deepStrictEqual(answerFor(perTest, 'other/test_y.py').units.map(stateOf), ['runs']);
        const hook = body => answerFor({ ...hooked, 'tests/conftest.py': body }, 'tests/test_x.py').units.map(stateOf)[0];
        assert.strictEqual(hook('import gc\n\ndef pytest_runtest_setup():\n    gc.collect()\n\ndef pytest_collection():\n    gc.disable()\n'), 'runs');
        assert.strictEqual(hook('import pytest\n\ndef pytest_runtest_setup(item):\n    if "slow" in item.keywords:\n        pytest.skip("slow")\n'), 'conditional');
        assert.strictEqual(hook('def pytest_ignore_collect(collection_path, config):\n    return collection_path.name.startswith("legacy")\n'), 'conditional');
        assert.strictEqual(hook('from helpers import reorder\n\ndef pytest_collection_modifyitems(config, items):\n    reorder(items)\n'), 'conditional');
        // What a hook is handed reaches it under any name; only the calls
        // that read leave the run alone.
        assert.strictEqual(hook('def pytest_collection_modifyitems(items):\n    selected = items\n    selected.clear()\n'), 'conditional');
        assert.strictEqual(hook('def pytest_collection_modifyitems(items):\n    items *= 0\n'), 'conditional');
        assert.strictEqual(hook('def pytest_configure(config):\n    config.option.markexpr = "none"\n'), 'conditional');
        assert.strictEqual(hook('def pytest_configure(config):\n    config.addinivalue_line("markers", "slow: slow")\n    if config.getoption("verbose"):\n        print("verbose")\n'), 'runs');
        assert.strictEqual(hook('def pytest_addoption(parser):\n    group = parser.getgroup("mine")\n    group.addoption("--mine", action="store_true")\n'), 'runs');
        assert.strictEqual(hook('pytest_collection_modifyitems = lambda items: items.clear()\n'), 'conditional');
        assert.strictEqual(hook('pytest_plugins = [name for name in ("a", "b")]\n'), 'conditional');
        // A fixture every test gets, and a fixture a test asks for.
        assert.strictEqual(hook('import pytest\n\n@pytest.fixture(autouse=True)\ndef guard():\n    pytest.skip("no")\n'), 'conditional');
        assert.strictEqual(hook('import pytest\n\n@pytest.fixture(autouse=True)\ndef clean(monkeypatch):\n    monkeypatch.delenv("X", raising=False)\n    yield\n'), 'runs');
        const asks = { ...hooked, 'tests/conftest.py': 'import pytest\n\n@pytest.fixture\ndef db():\n    pytest.skip("no db")\n\n@pytest.fixture\ndef client(db):\n    return 1\n',
            'tests/test_x.py': 'def test_a(client):\n    pass\n\ndef test_b():\n    pass\n' };
        assert.deepStrictEqual(answerFor(asks, 'tests/test_x.py').units.map(stateOf), ['conditional', 'runs']);
    });

    it('Java: an annotation of the project stands for the ones it carries', () => {
        const annotation = (name, carried) => `package com.x;\nimport java.lang.annotation.Retention;\nimport java.lang.annotation.RetentionPolicy;\n@Retention(RetentionPolicy.RUNTIME)\n${carried}\npublic @interface ${name} {\n}\n`;
        const { units } = answerFor({
            'pom.xml': '<project></project>\n',
            'src/test/java/com/x/Flaky.java': annotation('Flaky', '@org.junit.jupiter.api.Disabled("flaky")'),
            'src/test/java/com/x/Quick.java': annotation('Quick', '@org.junit.jupiter.api.Test'),
            'src/test/java/com/x/ATest.java': 'package com.x;\nimport org.junit.jupiter.api.Test;\nimport org.junit.jupiter.api.Tag;\nimport org.junit.jupiter.api.condition.EnabledOnOs;\nimport org.junit.jupiter.api.condition.OS;\nclass ATest {\n    @Test\n    @EnabledOnOs(OS.WINDOWS)\n    void onlyOnWindows() { }\n    @Test\n    @Flaky\n    void flaky() { }\n    @Quick\n    void composed() { }\n    @Test\n    @Tag("fast")\n    void plain() { }\n    @Test\n    @FromElsewhere\n    void unknown() { }\n}\n',
        }, 'src/test/java/com/x/ATest.java');
        assert.deepStrictEqual(units.map(unit => [unit.name, stateOf(unit)]),
            [['onlyOnWindows', 'conditional'], ['flaky', 'skipped'], ['composed', 'runs'], ['plain', 'runs'], ['unknown', 'conditional']]);
    });
});

describe('test units: a command follows the runner\'s own configuration, or is withheld', () => {
    const MOCHA = { 'package.json': '{ "name": "x", "scripts": { "test": "mocha" } }\n' };
    const JEST = { 'package.json': '{ "name": "x", "scripts": { "test": "jest" } }\n' };
    const one = "it('a', () => {});\n";
    const run = (files, file) => {
        const { facts } = answerFor(files, file);
        return facts.run ? facts.run.command : facts.runWithheld;
    };

    it('mocha: a configuration that adds files, greps or ignores leaves no exact command; one that does not, does', () => {
        for (const config of ['{ "spec": ["test/**/*.js"] }', '{ "grep": "a" }', '{ "ignore": ["test/b.test.js"] }', '{ "file": ["test/setup.js"] }']) {
            assert.strictEqual(run({ ...MOCHA, '.mocharc.json': config, 'test/a.test.js': one }, 'test/a.test.js'), 'runner-config-not-read', config);
        }
        assert.strictEqual(run({ ...MOCHA, '.mocharc.yml': 'timeout: 5000\nreporter: dot\n', 'test/a.test.js': one }, 'test/a.test.js'), 'npx mocha test/a.test.js');
        assert.strictEqual(run({ ...MOCHA, '.mocharc.yml': 'spec:\n  - test/**/*.js\n', 'test/a.test.js': one }, 'test/a.test.js'), 'runner-config-not-read');
        assert.strictEqual(run({ ...MOCHA, '.mocharc.js': "module.exports = Object.assign({}, { grep: 'a' });\n", 'test/a.test.js': one }, 'test/a.test.js'), 'runner-config-not-read');
        assert.strictEqual(run({ 'package.json': '{ "name": "x", "scripts": { "test": "mocha" }, "mocha": { "spec": "test" } }\n', 'test/a.test.js': one }, 'test/a.test.js'), 'runner-config-not-read');
    });

    it('mocha: what the project\'s script loads is loaded by the command, and a typed file needs it', () => {
        const script = test => ({ 'package.json': JSON.stringify({ name: 'x', scripts: { test } }) });
        assert.strictEqual(run({ ...script('mocha --require ./support/setup.js --reporter dot --timeout 500 test/'), 'test/a.test.js': one }, 'test/a.test.js'),
            'npx mocha --require ./support/setup.js test/a.test.js');
        assert.strictEqual(run({ ...script('mocha -r ts-node/register "test/**/*.ts"'), 'test/a.test.ts': one }, 'test/a.test.ts'), 'npx mocha -r ts-node/register test/a.test.ts');
        assert.strictEqual(run({ ...script('mocha'), 'test/a.test.ts': one }, 'test/a.test.ts'), 'loader-unknown');
        assert.strictEqual(run({ ...script('mocha'), '.mocharc.json': '{ "require": ["ts-node/register"] }', 'test/a.test.ts': one }, 'test/a.test.ts'), 'npx mocha test/a.test.ts');
        assert.strictEqual(run({ ...script('mocha --config .mocharc.unit.json'), 'test/a.test.js': one }, 'test/a.test.js'), 'runner-config-not-read');
    });

    it('mocha: a focused file is run by itself, the others together', () => {
        const dir = projectOf({ ...MOCHA, 'test/a.test.js': "it.only('focused', () => {});\n", 'test/b.test.js': one, 'test/c.test.js': one });
        try {
            const index = idx(dir);
            index._beginOp();
            const model = createTestModel(index);
            assert.deepStrictEqual(commandsFor(model, ['a', 'b', 'c'].map(name => path.join(dir, `test/${name}.test.js`))),
                ['npx mocha test/b.test.js test/c.test.js', 'npx mocha test/a.test.js']);
            index._endOp();
        } finally {
            rm(dir);
        }
    });

    it('jest: a configuration that chooses files is applied where it is roots and patterns, else nothing is offered', () => {
        const t = "test('a', () => {});\n";
        assert.strictEqual(run({ ...JEST, 'jest.config.js': "module.exports = { testMatch: ['**/*.spec.js'] };\n", 'test/a.test.js': t }, 'test/a.test.js'), 'runner-config-not-read');
        assert.strictEqual(run({ ...JEST, 'jest.config.js': "const config = {\n    testEnvironment: 'node',\n    verbose: true,\n};\nmodule.exports = config;\n", 'test/a.test.js': t }, 'test/a.test.js'),
            'npx jest --runTestsByPath test/a.test.js');
        assert.strictEqual(run({ ...JEST, 'jest.config.ts': "import type { Config } from 'jest';\nexport default { testEnvironment: 'node' } satisfies Config;\n", 'test/a.test.js': t }, 'test/a.test.js'),
            'npx jest --runTestsByPath test/a.test.js');
        assert.strictEqual(run({ ...JEST, 'jest.config.js': "module.exports = { ...require('./base'), verbose: true };\n", 'test/a.test.js': t }, 'test/a.test.js'), 'runner-config-not-read');
        const keyed = { 'package.json': '{ "name": "x", "scripts": { "test": "jest" }, "jest": { "roots": ["test"], "testRegex": "test/(.*?/)?.*test.js$", "testPathIgnorePatterns": ["/skipped/"] } }\n' };
        const files = { ...keyed, 'test/a.test.js': t, 'test/sub/b.check-test.js': t, 'test/skipped/c.test.js': t, 'src/d.test.js': t };
        assert.deepStrictEqual(['test/a.test.js', 'test/sub/b.check-test.js', 'test/skipped/c.test.js', 'src/d.test.js'].map(file => run(files, file)),
            ['npx jest --runTestsByPath test/a.test.js', 'npx jest --runTestsByPath test/sub/b.check-test.js', 'outside-runner-config', 'outside-runner-config']);
        assert.strictEqual(run({ 'package.json': '{ "name": "x", "scripts": { "test": "jest --config jest.unit.config.js" } }\n', 'test/a.test.js': t }, 'test/a.test.js'), 'runner-config-not-read');
    });

    it('vitest: the directory it is told to scan is applied; a focused file is allowed to run', () => {
        const VITEST = { 'package.json': '{ "name": "x", "type": "module", "scripts": { "test": "vitest run" } }\n' };
        const t = "import { test } from 'vitest';\ntest('a', () => {});\n";
        const dirConfig = "import { defineConfig } from 'vitest/config';\nexport default defineConfig({\n    test: { globals: true, dir: 'tests' },\n});\n";
        assert.strictEqual(run({ ...VITEST, 'vitest.config.ts': dirConfig, 'tests/a.test.js': t }, 'tests/a.test.js'), 'npx vitest run tests/a.test.js');
        assert.strictEqual(run({ ...VITEST, 'vitest.config.ts': dirConfig, 'src/a.test.js': t }, 'src/a.test.js'), 'outside-runner-config');
        assert.strictEqual(run({ ...VITEST, 'vitest.config.js': "export default { test: { include: ['**/*.spec.js'] } };\n", 'src/a.test.js': t }, 'src/a.test.js'), 'runner-config-not-read');
        assert.strictEqual(run({ ...VITEST, 'vite.config.js': "export default { plugins: [] };\n", 'src/a.test.js': t }, 'src/a.test.js'), 'npx vitest run src/a.test.js');
        assert.strictEqual(run({ ...VITEST, 'src/a.test.js': "import { test } from 'vitest';\ntest.only('a', () => {});\n" }, 'src/a.test.js'), 'npx vitest run --allowOnly src/a.test.js');
    });

    it('a configuration above the runner\'s directory is not read: nothing is offered below it', () => {
        assert.strictEqual(run({
            'jest.config.js': "module.exports = { projects: ['packages/*'] };\n", 'package.json': '{ "name": "root" }\n',
            'packages/a/package.json': '{ "name": "a", "scripts": { "test": "jest" } }\n', 'packages/a/x.test.js': "test('a', () => {});\n",
        }, 'packages/a/x.test.js'), 'runner-config-not-read');
    });

    it('fix #821: Node test discovery and commands agree about native type stripping', () => {
        const script = flags => 'node --test ' + flags;
        const files = (flags, file, source) => ({
            'package.json': JSON.stringify({ scripts: { test: script(flags) } }),
            [file]: source,
        });
        for (const ext of ['ts', 'mts', 'cts']) {
            const file = 'test/compute.' + ext;
            const options = '--experimental-strip-types';
            const project = files(options, file, 'const element: number = 1;');
            assert.strictEqual(answerFor(project, file).facts.role, 'tests');
            assert.strictEqual(run(project, file), 'node --test ' + options + ' ' + file);
            assert.ok(nodeRunsFile({ script: script('--experimental-transform-types') }, 'a.test.' + ext));
            assert.ok(!nodeRunsFile({ script: script(options) }, 'src/compute.' + ext));
            for (const flags of ['--no-experimental-strip-types', '--no-warnings', '--enable-source-maps',
                '--conditions=debug', '--env-file .env', '--test-reporter spec']) {
                assert.strictEqual(run(files(flags, file, NODE_HEAD + "test('a', () => {});"), file), 'loader-unknown', flags);
            }
        }
        const jsx = 'test/view.test.tsx';
        assert.strictEqual(run(files('--experimental-strip-types', jsx, NODE_HEAD + "test('a', () => {});"), jsx), 'loader-unknown');
        assert.ok(!nodeRunsFile({ script: script('--experimental-strip-types') }, jsx));
    });

    it('node: a file the script names, or node looks for, is a test file though it declares none', () => {
        const named = { 'package.json': '{ "name": "x", "scripts": { "test": "node --test test/a.test.js test/smoke.js" } }\n', 'test/a.test.js': `${NODE_HEAD}test('a', () => {});\n`, 'test/smoke.js': 'process.exitCode = 0;\n', 'test/helpers/util.js': 'module.exports = {};\n' };
        assert.deepStrictEqual([answerFor(named, 'test/smoke.js').facts.role, run(named, 'test/smoke.js'), answerFor(named, 'test/helpers/util.js').facts.role],
            ['tests', 'node --test test/smoke.js', 'support']);
        const looked = { ...NODE, 'test/tools/setup.js': 'process.exitCode = 0;\n', 'lib/tools.js': 'module.exports = {};\n' };
        assert.strictEqual(answerFor(looked, 'test/tools/setup.js').facts.role, 'tests');
        assert.deepStrictEqual([nodeRunsFile({ script: 'node --test "test/**/*.spec.js"' }, 'test/a/b.spec.js'), nodeRunsFile({ script: 'node --test "test/**/*.spec.js"' }, 'test/a/b.test.js'),
            nodeRunsFile({ script: 'node --test' }, 'lib/x.js'), nodeRunsFile({ script: 'npm run lint && node --test' }, 'test/x.js')], [true, false, false, null]);
    });
});

describe('test units: the judge counts runs and holds joined commands to the files\' own', () => {
    const unit = (line, more = {}) => ({
        id: `a.test.js::t${line}`, file: 'a.test.js', line, startLine: line, endLine: line,
        selector: null, conditional: false, skipped: false, inherited: false, ...more,
    });
    const files = tests => [{ file: 'a.test.js', role: 'tests', run: 'run a.test.js', tests }];
    const kinds = (testCase, answer, ran, counts) => judgeWholeRun(testCase, answer, ran, counts).problems.map(problem => problem.kind);

    it('a body that runs more often than the tests listed for it is a test not listed, unless the case says so', () => {
        const answer = { units: [unit(3)], files: files(1) };
        const lower = { units: [unit(3)], files: [{ ...files(1)[0], more: true }] };
        assert.deepStrictEqual(kinds({}, answer, ['a.test.js:3'], { 'a.test.js:3': 2 }), ['INEXACT-COUNT', 'REPEATED']);
        // Named by the case, the count still has to be given as a lower bound.
        assert.deepStrictEqual(kinds({ repeats: ['a.test.js:3'] }, answer, ['a.test.js:3'], { 'a.test.js:3': 2 }), ['INEXACT-COUNT']);
        assert.deepStrictEqual(kinds({ repeats: ['a.test.js:3'], atLeast: ['a.test.js'] }, lower, ['a.test.js:3'], { 'a.test.js:3': 2 }), []);
        assert.deepStrictEqual(kinds({ repeats: ['a.test.js:3'] }, answer, ['a.test.js:3'], { 'a.test.js:3': 1 }), ['REPEATED']);
        assert.deepStrictEqual(kinds({}, { units: [unit(3, { generated: true })], files: files(1) }, ['a.test.js:3'], { 'a.test.js:3': 4 }), []);
    });

    it('joined commands must run exactly what the files\' own commands run', () => {
        assert.deepStrictEqual(judgeJoined(['a:1', 'b:1'], ['a:1', 'b:1']), []);
        assert.match(judgeJoined(['a:1', 'b:1'], ['a:1'])[0].detail, /do not run b:1/);
        assert.match(judgeJoined(['a:1'], ['a:1', 'c:1'])[0].detail, /run c:1, which no file/);
    });

    it('a case names a repeat or an undeclared test by the mark as written', () => {
        const named = namedIdentities({
            files: { 'tests/test_a.py': 'def test_p(v):\n    mark("tests/test_a.py::test_p")\n' },
            repeats: ['tests/test_a.py::test_p'], undeclared: ['tests/test_a.py:9', 'tests/x.py::T > m'],
        });
        assert.deepStrictEqual([named.repeats, named.undeclared], [['tests/test_a.py:2'], ['tests/test_a.py:9', 'tests/x.py::T > m']]);
    });
});

// ---------------------------------------------------------------------------
// A count is exact only where every test is listed
// ---------------------------------------------------------------------------

describe('test units: a count the commands print is exact, or says it is a lower bound', () => {
    const PYTEST = { 'pytest.ini': '[pytest]\n', 'tests/__init__.py': '', 'app.py': 'def target():\n    return 1\n' };
    const head = 'from app import target\n\n';
    const surfaces = files => {
        const dir = projectOf({ ...PYTEST, ...files });
        try {
            git(dir, 'init', '-q');
            git(dir, 'add', '-A');
            git(dir, 'commit', '-q', '-m', 'base');
            fs.writeFileSync(path.join(dir, 'app.py'), 'def target():\n    return 2\n');
            const index = idx(dir);
            const affected = index.affectedTests('target', { depth: 2 });
            const tests = execute(index, 'tests', { name: 'target' });
            const check = execute(idx(dir), 'check', {});
            assert.ok(tests.ok && check.ok, tests.error || check.error);
            return {
                affected, tests: tests.result, check: check.result,
                affectedText: output.formatAffectedTests(affected),
                testsText: output.formatTests(tests.result, 'target'),
                checkText: output.formatCheck(check.result),
            };
        } finally {
            rm(dir);
        }
    };

    it('another name for a test is a test of its own, counted and listed', () => {
        const found = surfaces({ 'tests/test_case.py': `${head}def test_actual():\n    target()\n\ntest_alias = test_actual\n` });
        assert.strictEqual(found.affected.summary.totalTests, 2);
        assert.strictEqual(found.affected.summary.moreTests, undefined);
        assert.match(found.affectedText, /Test files to run \(1\), 2 tests:/);
        assert.match(found.affectedText, /test_alias \(from tests\/test_case\.py:3\)\s+\[inherited-test\]/);
        assert.strictEqual(found.tests[0].tests, 2);
        assert.match(found.testsText, /tests\/test_case\.py {2}\(2 tests\)/);
        assert.strictEqual(found.check.totalTests, 2);
        assert.match(found.checkText, /Tests potentially affected: 2 in 1 file/);
    });

    it('a name bound to something that is not read leaves a lower bound on all three commands', () => {
        const found = surfaces({
            'tests/test_case.py': `${head}def make():\n    return lambda: target()\n\ndef test_actual():\n    target()\n\ntest_made = make()\n`,
        });
        assert.strictEqual(found.affected.summary.totalTests, 1);
        assert.strictEqual(found.affected.summary.moreTests, true);
        assert.strictEqual(found.affected.testFiles[0].moreTests, true);
        assert.match(found.affectedText, /Test files to run \(1\), at least 1 test:/);
        assert.match(found.affectedText, /tests\/test_case\.py \(links: [^)]*\) · at least 1 test/);
        assert.match(found.affectedText, /Summary: .*\(at least 1 test\)/);
        assert.strictEqual(found.tests[0].moreTests, true);
        assert.match(found.testsText, /tests\/test_case\.py {2}\(at least 1 test\)/);
        assert.strictEqual(found.check.moreTests, true);
        assert.strictEqual(found.check.testFiles[0].moreTests, true);
        assert.match(found.checkText, /Tests potentially affected: at least 1 in 1 file/);
        assert.match(found.checkText, /tests\/test_case\.py \(at least 1\)/);
    });

    it('a parametrized test is one declaration the runner reports as several: a lower bound', () => {
        const found = surfaces({
            'tests/test_case.py': `import pytest\n${head}@pytest.mark.parametrize("v", [1, 2])\ndef test_table(v):\n    target()\n`,
        });
        assert.strictEqual(found.affected.summary.totalTests, 1);
        assert.strictEqual(found.affected.summary.moreTests, true);
        assert.match(found.affectedText, /at least 1 test/);
        // A file with a parametrized test the link does not reach keeps an exact count.
        const apart = surfaces({
            'tests/test_case.py': `import pytest\n${head}@pytest.mark.parametrize("v", [1, 2])\ndef test_table(v):\n    pass\n\ndef test_linked():\n    target()\n`,
        });
        assert.strictEqual(apart.affected.summary.moreTests, undefined);
        assert.match(apart.affectedText, /Test files to run \(1\), 1 test:/);
    });

    it('a test that runs only sometimes is counted, and said to be conditional', () => {
        const found = surfaces({
            'tests/conftest.py': 'import pytest\n\n@pytest.fixture\ndef db():\n    pytest.skip("no db")\n',
            'tests/test_case.py': `${head}def test_needs_db(db):\n    target()\n\ndef test_plain():\n    target()\n`,
        });
        assert.strictEqual(found.affected.summary.totalTests, 2);
        assert.strictEqual(found.affected.summary.conditionalTests, 1);
        assert.match(found.affectedText, /Test files to run \(1\), 2 tests \(1 conditional\):/);
        assert.strictEqual(found.tests[0].conditionalTests, 1);
        assert.match(found.testsText, /\(2 tests \(1 conditional\)\)/);
        assert.strictEqual(found.check.conditionalTests, 1);
        assert.match(found.checkText, /Tests potentially affected: 2 in 1 file \(1 conditional\)/);
    });

    it('a JavaScript file that hands the runner\'s function on, or calls a function that declares, holds more', () => {
        const node = files => {
            const dir = projectOf({ ...NODE, ...files });
            try {
                const index = idx(dir);
                index._beginOp();
                try {
                    const model = createTestModel(index);
                    return Object.fromEntries(Object.keys(files).filter(name => /\.js$/.test(name))
                        .map(name => [name, model.fileFacts(path.join(index.root, name))]));
                } finally {
                    index._endOp();
                }
            } finally {
                rm(dir);
            }
        };
        const facts = node({
            'test/a.test.js': `${NODE_HEAD}function define(fn) { fn('via', () => {}); }\ndefine(test);\ntest('read', () => {});\n`,
            'test/b.test.js': `${NODE_HEAD}const shared = require('./shared');\nshared('b');\ntest('read', () => {});\n`,
            'test/c.test.js': `${NODE_HEAD}const path = require('node:path');\npath.join('a', 'b');\ntest('read', () => {});\n`,
            'test/d.test.js': `${NODE_HEAD}test('read', context => { context.skip(); });\n`,
            'test/shared.js': `${NODE_HEAD}module.exports = function shared(name) { test('shared ' + name, () => {}); };\n`,
        });
        assert.deepStrictEqual(Object.entries(facts).map(([name, fact]) => [name, fact.tests, !!fact.moreTests]), [
            ['test/a.test.js', 1, true], ['test/b.test.js', 1, true], ['test/c.test.js', 1, false],
            ['test/d.test.js', 1, false], ['test/shared.js', 1, true],
        ]);
    });
});

describe('test units: a framework\'s name is the framework\'s by where it comes from', () => {
    const stateOf = unit => unit.skipped ? 'skipped' : unit.conditional ? 'conditional' : 'runs';

    it('Java: an annotation of the project named like JUnit\'s is not JUnit\'s, and JUnit\'s written in full is', () => {
        const own = name => `package com.x;\nimport java.lang.annotation.*;\n@Retention(RetentionPolicy.RUNTIME)\npublic @interface ${name} {}\n`;
        const { units } = answerFor({
            'pom.xml': '<project></project>\n',
            'src/test/java/com/x/Test.java': own('Test'),
            'src/test/java/com/x/Disabled.java': own('Disabled'),
            'src/test/java/com/x/BaseTestCase.java': 'package com.x;\npublic class BaseTestCase {}\n',
            'src/test/java/com/x/ATest.java': 'package com.x;\npublic class ATest extends BaseTestCase {\n    @Test\n    void notJunits() { }\n    @org.junit.jupiter.api.Test\n    void junits() { }\n    @org.junit.jupiter.api.Test\n    @Disabled\n    void ownDisabledRuns() { }\n    public void testNotJunit3() { }\n}\n',
        }, 'src/test/java/com/x/ATest.java');
        assert.deepStrictEqual(units.map(unit => [unit.name, stateOf(unit)]), [['junits', 'runs'], ['ownDisabledRuns', 'runs']]);
        // Imported by name from JUnit, the same spelling is JUnit's.
        const imported = answerFor({
            'pom.xml': '<project></project>\n',
            'src/test/java/com/y/Test.java': own('Test').replace('com.x', 'com.y'),
            'src/test/java/com/x/BTest.java': 'package com.x;\nimport org.junit.jupiter.api.Test;\nclass BTest {\n    @Test\n    void junits() { }\n}\n',
        }, 'src/test/java/com/x/BTest.java');
        assert.deepStrictEqual(imported.units.map(unit => unit.name), ['junits']);
    });

    it('Java: a setup method that assumes makes the tests of its class, and of the classes deriving from it, conditional', () => {
        const files = {
            'pom.xml': '<project></project>\n',
            'src/test/java/com/x/Base.java': 'package com.x;\nimport org.junit.jupiter.api.*;\nabstract class Base {\n    @BeforeEach\n    void needs() { Assumptions.assumeTrue(System.getenv("X") != null); }\n}\n',
            'src/test/java/com/x/ATest.java': 'package com.x;\nimport org.junit.jupiter.api.*;\nclass ATest extends Base {\n    @Test\n    void behindTheBase() { }\n}\n',
            'src/test/java/com/x/BTest.java': 'package com.x;\nimport org.junit.jupiter.api.*;\nclass BTest {\n    int ready;\n    @BeforeEach\n    void prepare() { ready = 1; }\n    @Test\n    void free() { }\n}\n',
        };
        assert.deepStrictEqual(answerFor(files, 'src/test/java/com/x/ATest.java').units.map(stateOf), ['conditional']);
        assert.deepStrictEqual(answerFor(files, 'src/test/java/com/x/BTest.java').units.map(stateOf), ['runs']);
    });

    it('C#: an attribute class of the project named like xUnit\'s is not xUnit\'s; a setup that ignores is read', () => {
        const xunit = answerFor({
            'App.Tests.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="xunit" Version="2.9.3" /></ItemGroup></Project>\n',
            'Own.cs': 'namespace Own\n{\n    public class FactAttribute : System.Attribute { }\n}\n',
            'Tests.cs': 'namespace Own.Tests\n{\n    public class Lookalike\n    {\n        [Own.Fact]\n        public void NotXunits() { }\n\n        [Xunit.Fact]\n        public void Xunits() { }\n\n        [Fact]\n        public void TheNearerOne() { }\n    }\n}\n',
        }, 'Tests.cs');
        assert.deepStrictEqual(xunit.units.map(unit => unit.name), ['Xunits']);
        const nunit = answerFor({
            'App.Tests.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="NUnit" Version="3.12.0" /></ItemGroup></Project>\n',
            'Tests.cs': 'using NUnit.Framework;\n\nnamespace N.Tests\n{\n    public class Guarded\n    {\n        [SetUp]\n        public void Needs() { Assert.Ignore("not here"); }\n\n        [Test]\n        public void NeverRuns() { }\n    }\n\n    public class Free\n    {\n        [SetUp]\n        public void Prepare() { }\n\n        [Test]\n        public void Runs() { }\n    }\n}\n',
        }, 'Tests.cs');
        assert.deepStrictEqual(nunit.units.map(unit => [unit.name, stateOf(unit)]), [['NeverRuns', 'conditional'], ['Runs', 'runs']]);
    });

    it('JavaScript: a setup hook that can skip makes the tests of its suite conditional, however deep', () => {
        const { units } = answerFor({
            'package.json': '{ "name": "x", "scripts": { "test": "mocha" } }\n',
            'test/a.test.js': "describe('outer', function () {\n    before(function () { this.skip(); });\n    it('direct', function () {});\n    describe('inner', function () {\n        it('deep', function () {});\n    });\n});\ndescribe('free', function () {\n    before(function () { this.timeout(1000); });\n    it('runs', function () {});\n});\ndescribe('named', function () {\n    beforeEach(prepare);\n    it('behind a function not written here', function () {});\n});\n",
        }, 'test/a.test.js');
        assert.deepStrictEqual(units.map(unit => [unit.name, stateOf(unit)]),
            [['direct', 'conditional'], ['deep', 'conditional'], ['runs', 'runs'], ['behind a function not written here', 'conditional']]);
    });

    it('Rust: tests a macro makes are not listed, and the count says so', () => {
        const facts = source => answerFor({ 'Cargo.toml': '[package]\nname = "m"\nversion = "0.1.0"\nedition = "2021"\n', 'src/lib.rs': source }, 'src/lib.rs').facts;
        const made = 'macro_rules! cases {\n    ($($name:ident),*) => { $( #[test] fn $name() {} )* };\n}\n\n#[cfg(test)]\nmod tests {\n    cases!(first, second);\n\n    #[test]\n    fn written() {}\n}\n';
        assert.deepStrictEqual([facts(made).tests, facts(made).moreTests], [1, true]);
        const inBody = '#[cfg(test)]\nmod tests {\n    proptest! {\n        #[test]\n        fn generated(x in 0..3) {}\n    }\n\n    #[test]\n    fn written() {}\n}\n';
        // A function written inside an invocation is read where it parses as one; the file still holds more.
        assert.deepStrictEqual([facts(inBody).tests, facts(inBody).moreTests], [2, true]);
        const plain = 'lazy_static! { static ref X: u8 = 1; }\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn written() {}\n}\n';
        assert.deepStrictEqual([facts(plain).tests, facts(plain).moreTests], [1, undefined]);
    });
});

describe('test units: a configuration that is code is read only where nothing else can change it', () => {
    const jest = config => answerFor({
        'package.json': '{ "name": "x", "scripts": { "test": "jest" } }\n', ...config,
        'test/a.test.js': "test('a', () => {});\n",
    }, 'test/a.test.js').facts;
    const run = fact => fact.run ? 'command' : fact.runWithheld;

    it('one object written out, with what packages and the language provide', () => {
        for (const source of [
            'module.exports = {};\n',
            "'use strict';\n\n/** @type {import('jest').Config} */\nconst config = { verbose: true };\n\nmodule.exports = config;\n",
            "const path = require('path');\nconst { join } = require('node:path');\nmodule.exports = { coverageDirectory: path.join(__dirname, 'c'), cacheDirectory: join(process.cwd(), '.c'), bail: process.env.CI ? 1 : 0 };\n",
            "const pkg = JSON.parse(require('fs').readFileSync('./package.json', 'utf8'));\nmodule.exports = { displayName: pkg.name };\n",
            'module.exports = { globals: { fn: () => 1 }, testTimeout: 10 * 1000 };\n',
        ]) assert.strictEqual(run(jest({ 'jest.config.js': source })), 'command', source);
        assert.strictEqual(run(jest({ 'jest.config.mjs': 'export default { verbose: true };\n' })), 'command');
        assert.strictEqual(run(jest({ 'jest.config.ts': "import type { Config } from 'jest';\n\nconst config: Config = { verbose: true };\n\nexport default config;\n" })), 'command');
    });

    it('anything that can change the object, or act on the run, leaves the configuration unread', () => {
        for (const source of [
            'module.exports = {};\nmodule.exports.verbose = true;\n',
            'const config = {};\nconfig.verbose = true;\nmodule.exports = config;\n',
            'const config = {};\nconst copy = config;\nmodule.exports = config;\n',
            'function defineConfig(c) { return c; }\nmodule.exports = defineConfig({});\n',
            'const defineConfig = c => c;\nmodule.exports = defineConfig({});\n',
            "const { defineConfig } = require('./define');\nmodule.exports = defineConfig({});\n",
            'module.exports = {};\nexports.verbose = true;\n',
            "module.exports = { ...require('./base') };\n",
            'module.exports = { get verbose() { return true; } };\n',
            'module.exports = { ["verbose"]: true };\n',
            'module.exports = { __proto__: { verbose: true } };\n',
            "require('./setup-env');\nmodule.exports = {};\n",
            "import './setup-env';\nexport default {};\n",
            "process.chdir('..');\nmodule.exports = {};\n",
            "const moved = process.chdir('..');\nmodule.exports = {};\n",
            "const made = require('fs').writeFileSync('x', '');\nmodule.exports = {};\n",
            'module.exports = { verbose: (() => true)() };\n',
            'module.exports = async () => ({});\n',
            'if (process.env.CI) { module.exports = {}; } else { module.exports = { verbose: true }; }\n',
            'const m = module;\nmodule.exports = {};\n',
            'module.exports = {};\nrequire.cache[__filename].exports.verbose = true;\n',
            'module.exports = { unknownKeyOfSomePlugin: true };\n',
            'module.exports = { testSequencer: "./sequencer.js" };\n',
        ]) assert.strictEqual(run(jest({ 'jest.config.js': source })), 'runner-config-not-read', source);
    });

    it('the function that passes a configuration through is the runner\'s own by its import', () => {
        const vitest = config => run(answerFor({
            'package.json': '{ "name": "x", "type": "module", "scripts": { "test": "vitest run" } }\n', 'vitest.config.js': config,
            'test/a.test.js': "import { test } from 'vitest';\ntest('a', () => {});\n",
        }, 'test/a.test.js').facts);
        assert.strictEqual(vitest("import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { globals: true } });\n"), 'command');
        assert.strictEqual(vitest("import { defineConfig as define } from 'vite';\nexport default define({ test: {} });\n"), 'command');
        assert.strictEqual(vitest("import react from '@vitejs/plugin-react';\nimport { defineConfig } from 'vitest/config';\nexport default defineConfig({ plugins: [react()], test: {} });\n"), 'command');
        assert.strictEqual(vitest("import { defineConfig } from './define.js';\nexport default defineConfig({ test: {} });\n"), 'runner-config-not-read');
        assert.strictEqual(vitest("import { defineConfig } from 'vitest/config';\nexport default defineConfig({ plugins: [{ name: 'x', config: () => ({}) }], test: {} });\n"), 'runner-config-not-read');
        assert.strictEqual(vitest("import { defineConfig, mergeConfig } from 'vitest/config';\nexport default mergeConfig({}, defineConfig({ test: {} }));\n"), 'runner-config-not-read');
        assert.strictEqual(vitest("import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { typecheck: { only: true } } });\n"), 'runner-config-not-read');
        assert.strictEqual(vitest("import { defineConfig } from 'vitest/config';\nexport default defineConfig({ root: 'packages/a', test: {} });\n"), 'runner-config-not-read');
    });

    it('JSON keeps what its strings hold when comments are taken out; YAML is read one key to a line or not at all', () => {
        const withComments = jest({ 'jest.config.json': '{\n  // comment\n  "testPathIgnorePatterns": ["/zz/*", "/yy*/"] /* after */\n}\n' });
        assert.strictEqual(run(withComments), 'command');
        const ignored = jest({ 'jest.config.json': '{\n  // comment\n  "testPathIgnorePatterns": ["/zz/*", "/yy*/", "a.test.js"]\n}\n' });
        assert.strictEqual(run(ignored), 'outside-runner-config');
        const mocha = config => run(answerFor({
            'package.json': '{ "name": "x", "scripts": { "test": "mocha" } }\n', ...config,
            'test/a.test.js': "it('a', function () {});\n",
        }, 'test/a.test.js').facts);
        assert.strictEqual(mocha({ '.mocharc.yml': 'timeout: 4000\nreporter: dot\nrequire:\n  - ./setup.js\n' }), 'command');
        assert.strictEqual(mocha({ '.mocharc.yml': '---\n"timeout": 4000\n# a comment\nrequire:\n- ./setup.js\n' }), 'command');
        for (const yaml of ['{ timeout: 4000 }\n', '  timeout: 4000\n', '? timeout\n: 4000\n', 'base: &b\n  timeout: 1\n<<: *b\n',
            'timeout: 4000\nspec: other\n', 'timeout: 4000\n---\nspec: other\n', 'unknown-option: 1\n']) {
            assert.strictEqual(mocha({ '.mocharc.yml': yaml }), 'runner-config-not-read', yaml);
        }
    });
});

describe('test units: pytest collects by what a name holds, not by how a class is spelled', () => {
    const stateOf = unit => unit.skipped ? 'skipped' : unit.conditional ? 'conditional' : 'runs';
    const pytest = (files, name = 'tests/test_a.py') => answerFor({ 'pytest.ini': '[pytest]\n', 'tests/__init__.py': '', ...files }, name);
    const shape = found => found.units.map(unit => `${unit.label}:${stateOf(unit)}`);

    it('the nearest switch in the lookup order decides: off, the literal True, or a value that is not read', () => {
        const base = 'class Base:\n    __test__ = False\n    def test_m(self):\n        pass\n\n';
        assert.deepStrictEqual(shape(pytest({ 'tests/test_a.py': `${base}class TestX(Base):\n    pass\n` })), []);
        assert.deepStrictEqual(shape(pytest({ 'tests/test_a.py': `${base}class TestX(Base):\n    __test__ = True\n` })), ['TestX > test_m:runs']);
        assert.deepStrictEqual(shape(pytest({ 'tests/test_a.py': `${base}class TestX(Base):\n    __test__ = bool(1)\n` })), ['TestX > test_m:conditional']);
        assert.deepStrictEqual(shape(pytest({ 'tests/test_a.py': `${base}class Mid(Base):\n    __test__ = bool(1)\n\nclass TestX(Mid):\n    pass\n` })),
            ['Mid > test_m:conditional', 'TestX > test_m:conditional']);
        // The literal True collects a class or a function whatever it is called; a truthy value does not.
        assert.deepStrictEqual(shape(pytest({ 'tests/test_a.py': 'class Helper:\n    __test__ = True\n    def test_m(self):\n        pass\n\nclass Other:\n    __test__ = 1\n    def test_m(self):\n        pass\n\ndef check():\n    pass\ncheck.__test__ = True\n' })),
            ['Helper > test_m:runs', 'check:runs']);
    });

    it('a switch written on a class taken from another module holds for the classes here that derive from it', () => {
        const files = {
            'tests/test_a.py': 'class Base:\n    def test_m(self):\n        pass\n\nclass TestHome(Base):\n    pass\n',
            'tests/test_b.py': 'from tests.test_a import Base\n\nBase.__test__ = False\n\nclass TestHere(Base):\n    def test_own(self):\n        pass\n\ndef test_free():\n    pass\n',
            'tests/test_c.py': 'from tests.test_a import Base\n\nBase.__test__ = bool(1)\n\nclass TestHere(Base):\n    def test_own(self):\n        pass\n',
        };
        // In the module the class comes from the write holds where a writer was loaded first.
        // (test_c.py writes a value that may be the literal True: Base itself may then be taken.)
        assert.deepStrictEqual(shape(pytest(files)), ['Base > test_m:conditional', 'TestHome > test_m:conditional']);
        assert.deepStrictEqual(shape(pytest({ ...files, 'tests/test_c.py': '' })), ['TestHome > test_m:conditional']);
        assert.deepStrictEqual(shape(pytest({ 'tests/test_a.py': files['tests/test_a.py'] })), ['TestHome > test_m:runs']);
        assert.deepStrictEqual(shape(pytest(files, 'tests/test_b.py')), ['test_free:runs']);
        assert.deepStrictEqual(shape(pytest(files, 'tests/test_c.py')),
            ['Base > test_m:conditional', 'TestHere > test_m:conditional', 'TestHere > test_own:conditional']);
    });

    it('a class of the project named like a TestCase is no unittest class; one deriving from unittest\'s is, through the project', () => {
        const found = pytest({
            'tests/base.py': 'import unittest\n\nclass ProjectCase(unittest.TestCase):\n    pass\n\nclass BaseTestCase:\n    def test_x(self):\n        pass\n',
            'tests/test_a.py': 'from tests.base import ProjectCase, BaseTestCase\n\nclass Checks(BaseTestCase):\n    def test_y(self):\n        pass\n\nclass Real(ProjectCase):\n    def test_z(self):\n        pass\n',
        });
        assert.deepStrictEqual(shape(found), ['Real > test_z:runs']);
    });

    it('marks, setups and fixtures of the classes a class derives from reach its tests; a module\'s reach the tests it imports', () => {
        const files = {
            'tests/base.py': 'import pytest\n\n@pytest.mark.skip\nclass Skipped:\n    def test_s(self):\n        pass\n\nclass Guarded:\n    def setup_method(self):\n        pytest.skip("no")\n    def test_g(self):\n        pass\n\ndef test_fn():\n    pass\n',
            'tests/test_a.py': 'from tests.base import Skipped, Guarded\n\nclass TestS(Skipped):\n    def test_own(self):\n        pass\n\nclass TestG(Guarded):\n    def test_own(self):\n        pass\n',
            'tests/test_b.py': 'import pytest\nfrom tests.base import test_fn\npytestmark = pytest.mark.skip\n',
            'tests/test_c.py': 'from tests.base import test_fn\n__test__ = bool(0)\n',
        };
        assert.deepStrictEqual(shape(pytest(files)),
            ['TestS > test_s:skipped', 'TestS > test_own:skipped', 'TestG > test_g:conditional', 'TestG > test_own:conditional']);
        assert.deepStrictEqual(shape(pytest(files, 'tests/test_b.py')), ['test_fn:skipped']);
        assert.deepStrictEqual(shape(pytest(files, 'tests/test_c.py')), ['test_fn:conditional']);
    });

    it('a module that stops when it is imported: through another name, in a function it calls, never under __main__', () => {
        const module = source => shape(pytest({ 'tests/test_a.py': `import pytest\n${source}\ndef test_a():\n    pass\n` }));
        assert.deepStrictEqual(module('skip = pytest.skip\nskip("x", allow_module_level=True)\n'), ['test_a:conditional']);
        assert.deepStrictEqual(module('def need():\n    pytest.skip("x", allow_module_level=True)\n\nneed()\n'), ['test_a:conditional']);
        assert.deepStrictEqual(module('def need():\n    pytest.skip("x", allow_module_level=True)\n'), ['test_a:runs']);
        assert.deepStrictEqual(module('requires = pytest.mark.skipif(True, reason="x")\n'), ['test_a:runs']);
        assert.deepStrictEqual(module('if __name__ == "__main__":\n    raise SystemExit(pytest.main([__file__]))\n'), ['test_a:runs']);
        assert.deepStrictEqual(module('if __name__ != "__main__":\n    raise RuntimeError("x")\n'), ['test_a:conditional']);
    });

    it('a stopping call in another module of the project is followed one module deep, from a fixture, a setup, a hook and the module', () => {
        const helpers = 'import pytest\n\ndef need():\n    pytest.skip("no")\n\ndef make():\n    return 1\n';
        const files = {
            'tests/helpers.py': helpers,
            'tests/conftest.py': 'import pytest\nfrom tests.helpers import need, make\n\n@pytest.fixture\ndef service():\n    need()\n\n@pytest.fixture\ndef thing():\n    return make()\n',
            'tests/test_a.py': 'from tests import helpers\n\ndef test_needs(service):\n    pass\n\ndef test_plain(thing):\n    pass\n\nclass TestNeeds:\n    def setup_method(self):\n        helpers.need()\n    def test_m(self):\n        pass\n\nclass TestFree:\n    def setup_method(self):\n        helpers.make()\n    def test_m(self):\n        pass\n',
            'tests/test_b.py': 'from tests.helpers import need\n\nneed()\n\ndef test_behind():\n    pass\n',
            'tests/test_c.py': 'from tests.helpers import make\n\nvalue = make()\n\ndef test_free():\n    pass\n',
        };
        assert.deepStrictEqual(shape(pytest(files)),
            ['test_needs:conditional', 'test_plain:runs', 'TestNeeds > test_m:conditional', 'TestFree > test_m:runs']);
        assert.deepStrictEqual(shape(pytest(files, 'tests/test_b.py')), ['test_behind:conditional']);
        assert.deepStrictEqual(shape(pytest(files, 'tests/test_c.py')), ['test_free:runs']);
        const hooked = body => ({ ...files, 'tests/conftest.py': `from tests.helpers import make, need\n\ndef pytest_runtest_setup(item):\n    ${body}\n` });
        assert.deepStrictEqual(shape(pytest(hooked('make()'), 'tests/test_c.py')), ['test_free:runs']);
        assert.deepStrictEqual(shape(pytest(hooked('need()'), 'tests/test_c.py')), ['test_free:conditional']);
    });
});

// ---------------------------------------------------------------------------
// A declaration is kept apart from its state, and a class has what its
// lookup order finds first
// ---------------------------------------------------------------------------

describe('test units: a switch is the state of an object, whoever holds it', () => {
    const stateOf = unit => unit.skipped ? 'skipped' : unit.conditional ? 'conditional' : 'runs';
    const pytest = (files, name = 'tests/test_case.py') => answerFor({ 'pytest.ini': '[pytest]\n', 'tests/__init__.py': '', ...files }, name);
    const shape = found => found.units.map(unit => `${unit.label}:${stateOf(unit)}`);
    const OFF = 'def helper():\n    pass\n\nhelper.__test__ = False\n';

    it('a function its module switches off is one again where a module that takes it switches it on', () => {
        const files = { 'tests/helpers.py': OFF };
        assert.deepStrictEqual(shape(pytest({ ...files, 'tests/test_case.py': 'from tests.helpers import helper as test_actual\ntest_actual.__test__ = True\n' })),
            ['test_actual:runs']);
        // Taken and left as it is, it stays off; switched on under a name pytest does not take, it is taken.
        assert.deepStrictEqual(shape(pytest({ ...files, 'tests/test_case.py': 'from tests.helpers import helper as test_actual\n' })), []);
        assert.deepStrictEqual(shape(pytest({ 'tests/helpers.py': 'def helper():\n    pass\n', 'tests/test_case.py': 'from tests.helpers import helper\nhelper.__test__ = True\n' })),
            ['helper:runs']);
        // A switch written in a branch may not be written.
        assert.deepStrictEqual(shape(pytest({ ...files, 'tests/test_case.py': 'import os\nfrom tests.helpers import helper as test_actual\nif os.environ.get("X"):\n    test_actual.__test__ = True\n' })),
            ['test_actual:conditional']);
        // On a name a star import brings.
        assert.deepStrictEqual(shape(pytest({ 'tests/helpers.py': 'def test_shared():\n    pass\n\ntest_shared.__test__ = False\n', 'tests/test_case.py': 'from tests.helpers import *\ntest_shared.__test__ = True\n' })),
            ['test_shared:runs']);
        // Another name for a function that is off is off.
        assert.deepStrictEqual(shape(pytest({ 'tests/test_case.py': `${OFF}test_alias = helper\n\ndef test_own():\n    pass\n` })), ['test_own:runs']);
    });

    it('a switch another module writes holds where that module was loaded first: the test runs only sometimes', () => {
        const files = {
            'tests/test_b.py': 'def test_x():\n    pass\n\ndef test_y():\n    pass\n',
            'tests/test_a.py': 'from tests.test_b import test_x\ntest_x.__test__ = False\n\ndef test_own():\n    pass\n',
        };
        assert.deepStrictEqual(shape(pytest(files, 'tests/test_b.py')), ['test_x:conditional', 'test_y:runs']);
        assert.deepStrictEqual(shape(pytest(files, 'tests/test_a.py')), ['test_own:runs']);
        // One the module leaves off that another switches on is listed, as running only sometimes.
        const on = {
            'tests/test_helpers.py': `${OFF}\ndef test_own():\n    pass\n`,
            'tests/test_case.py': 'from tests.test_helpers import helper as test_actual\ntest_actual.__test__ = True\n',
        };
        assert.deepStrictEqual(shape(pytest(on, 'tests/test_helpers.py')), ['helper:conditional', 'test_own:runs']);
        assert.deepStrictEqual(shape(pytest(on)), ['test_actual:runs']);
        // A third module that takes the function sees the write where the writer was loaded first.
        assert.deepStrictEqual(shape(pytest({ ...on, 'tests/test_third.py': 'from tests.test_helpers import helper as test_again\n' }, 'tests/test_third.py')),
            ['test_again:conditional']);
    });

    it('a switch written in a way that is not read: what its module switched off may be on again', () => {
        const files = {
            'tests/helpers.py': `${OFF}\nclass Base:\n    def test_m(self):\n        pass\n    test_m.__test__ = False\n\ndef plain():\n    pass\n`,
            'tests/test_case.py': 'from tests.helpers import helper, plain, Base\n\ntest_x = helper\ntest_x.__test__ = True\n\nclass TestK(Base):\n    pass\n\nBase.test_m.__test__ = True\n',
        };
        const found = pytest(files);
        // Under each name the module holds it; a function nothing switched is left alone.
        assert.deepStrictEqual(shape(found), ['helper:conditional', 'test_x:conditional', 'TestK > test_m:conditional']);
        assert.strictEqual(found.facts.moreTests, true);
        // With every switch read, the same module lists what is on.
        assert.deepStrictEqual(shape(pytest({ ...files, 'tests/test_case.py': 'from tests.helpers import helper, plain, Base\n\nclass TestK(Base):\n    pass\n' })), []);
    });

    it('the module that writes on what it took from another is never joined with another file', () => {
        const dir = projectOf({
            'pytest.ini': '[pytest]\n', 'tests/__init__.py': '', 'tests/helpers.py': OFF,
            'tests/test_case.py': 'from tests.helpers import helper as test_actual\ntest_actual.__test__ = True\n',
            'tests/test_other.py': 'def test_o():\n    pass\n',
            'tests/test_more.py': 'def test_m():\n    pass\n',
        });
        try {
            const index = idx(dir);
            index._beginOp();
            const model = createTestModel(index);
            const lines = commandsFor(model, ['tests/test_case.py', 'tests/test_more.py', 'tests/test_other.py'].map(name => path.join(dir, name)));
            index._endOp();
            assert.deepStrictEqual(lines, ['pytest tests/test_case.py', 'pytest tests/test_more.py tests/test_other.py']);
        } finally {
            rm(dir);
        }
    });
});

describe('test units: a class has the constructor its lookup order binds first', () => {
    const stateOf = unit => unit.skipped ? 'skipped' : unit.conditional ? 'conditional' : 'runs';
    const pytest = (files, name = 'tests/test_case.py') => answerFor({ 'pytest.ini': '[pytest]\n', 'tests/__init__.py': '', ...files }, name);
    const shape = found => found.units.map(unit => `${unit.label}:${stateOf(unit)}`);
    const BASE = 'class Base:\n    def __init__(self): pass\n    def test_actual(self):\n        pass\n\n';
    const one = source => shape(pytest({ 'tests/test_case.py': source }));

    it('a class that writes the builtin constructor back is collected, whatever stands behind it', () => {
        assert.deepStrictEqual(one(`${BASE}class TestActual(Base):\n    pass\n`), []);
        assert.deepStrictEqual(one(`${BASE}class TestActual(Base):\n    __init__ = object.__init__\n`), ['TestActual > test_actual:runs']);
        assert.deepStrictEqual(one(`${BASE}class Mid(Base):\n    __init__ = object.__init__\n\nclass TestActual(Mid):\n    pass\n`),
            ['TestActual > test_actual:runs']);
        assert.deepStrictEqual(one(`${BASE}class Mid(Base):\n    __init__ = object.__init__\n\nclass TestActual(Mid):\n    def __init__(self): pass\n`), []);
        const made = 'class Base:\n    def __new__(cls): return object.__new__(cls)\n    def test_actual(self):\n        pass\n\n';
        assert.deepStrictEqual(one(`${made}class TestActual(Base):\n    __new__ = object.__new__\n`), ['TestActual > test_actual:runs']);
        // With the base in another file the deriving file keeps its test.
        assert.deepStrictEqual(shape(pytest({
            'tests/helpers.py': BASE, 'tests/test_case.py': 'from tests.helpers import Base\n\nclass TestActual(Base):\n    __init__ = object.__init__\n',
        })), ['TestActual > test_actual:runs']);
    });

    it('the order of two bases decides; a constructor that is deleted is gone', () => {
        const two = 'class A:\n    def __init__(self): pass\n\nclass B:\n    __init__ = object.__init__\n\n';
        assert.deepStrictEqual(one(`${two}class TestBA(B, A):\n    def test_m(self):\n        pass\n\nclass TestAB(A, B):\n    def test_m(self):\n        pass\n`),
            ['TestBA > test_m:runs']);
        assert.deepStrictEqual(one('class TestActual:\n    def __init__(self): pass\n    del __init__\n    def test_m(self):\n        pass\n'),
            ['TestActual > test_m:runs']);
    });

    it('a constructor that is not read leaves the class collected only sometimes, with no command for its tests', () => {
        const unread = source => {
            const found = pytest({ 'tests/test_case.py': source });
            return found.units.map(unit => `${unit.label}:${stateOf(unit)}:${unit.selectorWithheld || 'command'}`);
        };
        assert.deepStrictEqual(unread(`${BASE}class Plain:\n    pass\n\nclass TestActual(Base):\n    __init__ = Plain.__init__\n`),
            ['TestActual > test_actual:conditional:constructor-not-read']);
        assert.deepStrictEqual(unread('import os\n\nclass TestActual:\n    if os.environ.get("X"):\n        def __init__(self): pass\n    def test_m(self):\n        pass\n'),
            ['TestActual > test_m:conditional:constructor-not-read']);
        // Written from outside the class, here or on a class taken from another module.
        assert.deepStrictEqual(unread(`${BASE}class TestActual(Base):\n    pass\n\nTestActual.__init__ = object.__init__\n`),
            ['TestActual > test_actual:conditional:constructor-not-read']);
        assert.deepStrictEqual(shape(pytest({
            'tests/helpers.py': BASE,
            'tests/test_case.py': 'from tests.helpers import Base\n\nBase.__init__ = object.__init__\n\nclass TestActual(Base):\n    pass\n',
        })), ['TestActual > test_actual:conditional']);
        // A base that is not read may bind one, unless a class nearer wrote both back.
        assert.deepStrictEqual(unread('import argparse\n\nclass TestSpace(argparse.Namespace):\n    __init__ = object.__init__\n    def test_m(self):\n        pass\n'),
            ['TestSpace > test_m:conditional:base-not-resolved']);
    });

    it('typing.Protocol gives a class a constructor: pytest takes neither it nor a class deriving from it', () => {
        assert.deepStrictEqual(one('import typing\n\nclass TestProtocol(typing.Protocol):\n    def test_m(self):\n        pass\n\nclass TestImpl(TestProtocol):\n    pass\n\nclass TestFree(TestProtocol):\n    __init__ = object.__init__\n\nclass TestPlain(typing.Generic[typing.TypeVar("T")]):\n    def test_p(self):\n        pass\n'),
            ['TestFree > test_m:runs', 'TestPlain > test_p:runs']);
    });

    it('unittest runs the nearest runTest of a class that has no other test', () => {
        assert.deepStrictEqual(one('import unittest\n\nclass Base(unittest.TestCase):\n    def runTest(self):\n        pass\n\nclass Child(Base):\n    pass\n\nclass WithTest(Base):\n    def test_w(self):\n        pass\n'),
            ['Base > runTest:runs', 'Child > runTest:runs', 'WithTest > test_w:runs']);
    });
});

describe('test units: a table of parameters runs the body only through a row that does', () => {
    const stateOf = unit => unit.skipped ? 'skipped' : unit.conditional ? 'conditional' : 'runs';
    const pytest = (files, name = 'tests/test_case.py') => answerFor({ 'pytest.ini': '[pytest]\n', 'tests/__init__.py': '', ...files }, name);
    const shape = found => found.units.map(unit => `${unit.label}:${stateOf(unit)}`);
    const SKIP = 'pytest.param(1, marks=pytest.mark.skip(reason="off"))';
    const test = (rows, name = 'test_actual') => `@pytest.mark.parametrize("value", ${rows})\ndef ${name}(value):\n    pass\n`;
    const one = source => shape(pytest({ 'tests/test_case.py': `import pytest\n\n${source}` }));

    it('rows that carry a skip, a condition or an xfail that does not run', () => {
        assert.deepStrictEqual(one(test(`[${SKIP}]`)), ['test_actual:skipped']);
        assert.deepStrictEqual(one(test(`[${SKIP}, 2]`)), ['test_actual:runs']);
        assert.deepStrictEqual(one(test('[pytest.param(1, marks=pytest.mark.xfail(run=False))]')), ['test_actual:skipped']);
        assert.deepStrictEqual(one(test('[pytest.param(1, marks=pytest.mark.xfail(strict=True))]')), ['test_actual:runs']);
        assert.deepStrictEqual(one(test('[pytest.param(1, marks=pytest.mark.skipif(True, reason="x"))]')), ['test_actual:conditional']);
        assert.deepStrictEqual(one(test('[pytest.param(1, id="one")]')), ['test_actual:runs']);
        // Inside a row a param is a value like any other.
        assert.deepStrictEqual(one(test(`[(${SKIP},)]`)), ['test_actual:runs']);
        // Two tables: each needs a row that runs.
        assert.deepStrictEqual(one(`@pytest.mark.parametrize("other", [1, 2])\n${test(`[${SKIP}]`)}`), ['test_actual:skipped']);
    });

    it('an xfail that does not run the body applies where its condition holds', () => {
        const xfail = args => one(`import sys\n\n@pytest.mark.xfail(${args})\ndef test_actual():\n    pass\n`);
        assert.deepStrictEqual(xfail('run=False'), ['test_actual:skipped']);
        assert.deepStrictEqual(xfail('True, run=False, reason="x"'), ['test_actual:skipped']);
        assert.deepStrictEqual(xfail('False, run=False, reason="x"'), ['test_actual:runs']);
        assert.deepStrictEqual(xfail('condition=False, run=False, reason="x"'), ['test_actual:runs']);
        assert.deepStrictEqual(xfail('sys.platform == "nope", run=False, reason="x"'), ['test_actual:conditional']);
        // A condition written as text is evaluated by pytest.
        assert.deepStrictEqual(xfail('"sys.platform == \'nope\'", run=False'), ['test_actual:conditional']);
        assert.deepStrictEqual(xfail('False, True, run=False, reason="x"'), ['test_actual:skipped']);
        assert.deepStrictEqual(xfail('sys.platform == "nope"'), ['test_actual:runs']);
    });

    it('a row under a name, in a list under a name, starred, or made by a function of the module', () => {
        assert.deepStrictEqual(one(`OFF = ${SKIP}\nON = pytest.param(2)\n\n${test('[OFF]', 'test_off')}\n${test('[ON]', 'test_on')}`),
            ['test_off:skipped', 'test_on:runs']);
        assert.deepStrictEqual(one(`ROWS = [${SKIP}]\n\n${test('ROWS')}`), ['test_actual:skipped']);
        assert.deepStrictEqual(one(`ROWS = [${SKIP}]\nNONE = []\n\n${test('[*ROWS]', 'test_off')}\n${test('[*NONE]', 'test_none')}\n${test('[*NONE, 1]', 'test_one')}`),
            ['test_off:skipped', 'test_none:skipped', 'test_one:runs']);
        assert.deepStrictEqual(one(`def off(v):\n    return pytest.param(v, marks=pytest.mark.skip(reason="off"))\n\ndef plain(v):\n    return v + 1\n\n${test('[off(1)]', 'test_off')}\n${test('[plain(1)]', 'test_on')}\n${test('[plain(off(1))]', 'test_through')}`),
            ['test_off:conditional', 'test_on:runs', 'test_through:conditional']);
    });

    it('a row that is a value: a class, a member, an instance, a builtin, what a package gives', () => {
        const source = `import decimal\n\nclass Kind:\n    A = 1\n\n${['Kind', 'Kind.A', 'Kind()', 'decimal.Decimal("1")', 'dict', 'lambda: 1', '-1', 'f"a{1}"', 'pytest.param(1, marks=pytest.mark.slow)']
            .map((row, i) => test(`[${row}]`, `test_${i}`)).join('\n')}`;
        assert.deepStrictEqual(one(source), Array.from({ length: 9 }, (unused, i) => `test_${i}:runs`));
    });

    it('a row named in another module of the project is read there, through the modules that pass the name on', () => {
        const files = {
            'tests/cases.py': `import pytest\nfrom tests.far import FAR\n\nOFF = ${SKIP}\nON = 2\n\nclass Kind:\n    A = 1\n    GONE = ${SKIP}\n\ndef off(v):\n    return pytest.param(v, marks=pytest.mark.skip(reason="off"))\n\ndef plain(v):\n    return v\n`,
            'tests/far.py': `import pytest\n\nFAR = 1\nGONE = ${SKIP}\n`,
            'tests/all.py': 'from tests.far import *\n',
            'tests/test_case.py': `import pytest\nfrom tests.cases import OFF, ON, FAR, Kind, off, plain\nfrom tests import cases, all\n\n${[
                ['OFF', 'off'], ['ON', 'on'], ['cases.OFF', 'module_off'], ['cases.ON', 'module_on'], ['Kind.A', 'member_on'],
                ['Kind.GONE', 'member_off'], ['off(1)', 'call_off'], ['plain(1)', 'call_on'], ['Kind', 'class_on'], ['FAR', 'far'], ['cases', 'module'],
                ['all.FAR', 'star_on'], ['all.GONE', 'star_off'], ['all.MISSING', 'star_missing'],
            ].map(([row, name]) => test(`[${row}]`, `test_${name}`)).join('\n')}`,
        };
        assert.deepStrictEqual(shape(pytest(files)), [
            'test_off:skipped', 'test_on:runs', 'test_module_off:skipped', 'test_module_on:runs', 'test_member_on:runs',
            'test_member_off:skipped', 'test_call_off:conditional', 'test_call_on:runs', 'test_class_on:runs',
            // A name a module took from another, or by a star import, is read where it is bound.
            'test_far:runs', 'test_module:runs', 'test_star_on:runs', 'test_star_off:skipped', 'test_star_missing:conditional',
        ]);
    });

    it('a table on a class or on the module, and the rows of a fixture', () => {
        assert.deepStrictEqual(one(`@pytest.mark.parametrize("value", [${SKIP}])\nclass TestK:\n    def test_m(self, value):\n        pass\n\nclass TestL:\n    pytestmark = pytest.mark.parametrize("value", [${SKIP}])\n    def test_m(self, value):\n        pass\n`),
            ['TestK > test_m:skipped', 'TestL > test_m:skipped']);
        assert.deepStrictEqual(one(`pytestmark = pytest.mark.parametrize("value", [${SKIP}])\n\ndef test_actual(value):\n    pass\n`), ['test_actual:skipped']);
        assert.deepStrictEqual(one(`OFF = ${SKIP}\n\n@pytest.fixture(params=[OFF])\ndef by_name(request): return request.param\n\n@pytest.fixture(params=[${SKIP}, 2])\ndef some(request): return request.param\n\ndef test_by_name(by_name):\n    pass\n\ndef test_some(some):\n    pass\n`),
            ['test_by_name:conditional', 'test_some:runs']);
    });
});

describe('test units: what runs a test more than once without its declaration saying so', () => {
    const stateOf = unit => unit.skipped ? 'skipped' : unit.conditional ? 'conditional' : 'runs';
    const pytest = (files, name = 'tests/test_case.py') => answerFor({ 'pytest.ini': '[pytest]\n', 'tests/__init__.py': '', ...files }, name);
    const count = found => `${found.facts.tests}${found.facts.moreTests ? '+' : ''} ${found.units.map(unit => `${unit.label}:${stateOf(unit)}`).join(' ')}`;
    const TWICE = 'import pytest\n\n@pytest.fixture(params=[1, 2], autouse=True)\ndef value(request): return request.param\n';
    const TEST = 'def test_actual():\n    pass\n';

    it('a fixture every test gets that has a table: in the module, a conftest.py, a plugin, the class or one it derives from', () => {
        assert.strictEqual(count(pytest({ 'tests/test_case.py': TEST })), '1 test_actual:runs');
        assert.strictEqual(count(pytest({ 'tests/test_case.py': `${TWICE}\n${TEST}` })), '1+ test_actual:runs');
        assert.strictEqual(count(pytest({ 'conftest.py': TWICE, 'tests/test_case.py': TEST })), '1+ test_actual:runs');
        assert.strictEqual(count(pytest({ 'tests/plugin.py': TWICE, 'conftest.py': 'pytest_plugins = ["tests.plugin"]\n', 'tests/test_case.py': TEST })),
            '1+ test_actual:runs');
        // One beside the file's directory does not reach it.
        assert.strictEqual(count(pytest({ 'other/conftest.py': TWICE, 'tests/test_case.py': TEST })), '1 test_actual:runs');
        assert.strictEqual(count(pytest({ 'tests/test_case.py': `import pytest\n\nclass TestK:\n    @pytest.fixture(params=[1, 2], autouse=True)\n    def value(self, request): return request.param\n    def test_m(self):\n        pass\n\n${TEST}` })),
            '2+ TestK > test_m:runs test_actual:runs');
        assert.strictEqual(count(pytest({
            'tests/helpers.py': 'import pytest\n\nclass Base:\n    @pytest.fixture(params=[1, 2], autouse=True)\n    def value(self, request): return request.param\n',
            'tests/test_case.py': 'from tests.helpers import Base\n\nclass TestK(Base):\n    def test_m(self):\n        pass\n',
        })), '1+ TestK > test_m:runs');
        // Through a fixture it asks for, and with rows that do not run the body.
        assert.strictEqual(count(pytest({ 'tests/test_case.py': `import pytest\n\n@pytest.fixture(params=[1, 2])\ndef value(request): return request.param\n\n@pytest.fixture(autouse=True)\ndef every(value): return value\n\n${TEST}` })),
            '1+ test_actual:runs');
        assert.strictEqual(count(pytest({ 'tests/test_case.py': `import pytest\n\n@pytest.fixture(params=[pytest.param(1, marks=pytest.mark.skip(reason="off"))], autouse=True)\ndef value(request): return request.param\n\n${TEST}` })),
            '1+ test_actual:conditional');
    });

    it('a hook that makes tests from a test: of a conftest.py, the module, a plugin, the class', () => {
        const hook = 'def pytest_generate_tests(metafunc):\n    metafunc.parametrize("value", [1, 2])\n';
        const body = 'def test_actual(value):\n    pass\n';
        assert.strictEqual(count(pytest({ 'conftest.py': hook, 'tests/test_case.py': body })), '1+ test_actual:conditional');
        assert.strictEqual(count(pytest({ 'tests/test_case.py': `${hook}\n${body}` })), '1+ test_actual:conditional');
        assert.strictEqual(count(pytest({ 'tests/plugin.py': hook, 'conftest.py': 'pytest_plugins = ["tests.plugin"]\n', 'tests/test_case.py': body })),
            '1+ test_actual:conditional');
        assert.strictEqual(count(pytest({ 'tests/test_case.py': 'class TestK:\n    def pytest_generate_tests(self, metafunc):\n        metafunc.parametrize("value", [1, 2])\n\n    def test_m(self, value):\n        pass\n\ndef test_free():\n    pass\n' })),
            '2+ TestK > test_m:conditional test_free:runs');
    });

    it('a test of unittest takes no parameters: under a fixture\'s table it runs only sometimes', () => {
        const unit = 'import unittest\n\nclass K(unittest.TestCase):\n    def test_m(self):\n        pass\n';
        assert.strictEqual(count(pytest({ 'conftest.py': TWICE, 'tests/test_case.py': unit })), '1+ K > test_m:conditional');
        assert.strictEqual(count(pytest({ 'conftest.py': 'import pytest\n\n@pytest.fixture(autouse=True)\ndef every(): return 1\n', 'tests/test_case.py': unit })),
            '1 K > test_m:runs');
    });
});

describe('test units: Java annotations are read by each framework\'s own rule', () => {
    const stateOf = unit => unit.skipped ? 'skipped' : unit.conditional ? 'conditional' : 'runs';
    const D = 'src/test/java/com/x/';
    const POM = '<project><modelVersion>4.0.0</modelVersion><groupId>com.x</groupId><artifactId>m</artifactId><version>1</version></project>\n';
    const java = (files, name) => {
        const found = answerFor({ 'pom.xml': POM, ...Object.fromEntries(Object.entries(files).map(([file, text]) => [`${D}${file}`, `package com.x;\n\n${text}`])) }, `${D}${name}`);
        return `${found.facts.tests}${found.facts.moreTests ? '+' : ''} ${found.units.map(unit => `${unit.label.split(' > ').pop()}:${stateOf(unit)}${unit.selector ? '' : ':no-command'}`).join(' ')}`;
    };

    it('@Disabled and @Ignore on a class hold for that class, not for one deriving from it', () => {
        assert.strictEqual(java({
            'DisabledBase.java': 'import org.junit.jupiter.api.Disabled;\nimport org.junit.jupiter.api.Test;\n\n@Disabled\nabstract class DisabledBase {\n    @Test\n    void inherited() { }\n\n    @Test\n    @Disabled\n    void off() { }\n}\n',
            'ChildTest.java': 'class ChildTest extends DisabledBase {\n}\n',
        }, 'ChildTest.java'), '1 inherited:runs off:skipped');
        assert.strictEqual(java({
            'IgnoredBase.java': 'import org.junit.Ignore;\nimport org.junit.Test;\n\n@Ignore\npublic abstract class IgnoredBase {\n    @Test\n    public void inherited() { }\n}\n',
            'ChildTest.java': 'public class ChildTest extends IgnoredBase {\n}\n',
        }, 'ChildTest.java'), '1 inherited:runs');
        // On the class itself it holds.
        assert.strictEqual(java({
            'Base.java': 'import org.junit.jupiter.api.Test;\n\nabstract class Base {\n    @Test\n    void inherited() { }\n}\n',
            'ChildTest.java': 'import org.junit.jupiter.api.Disabled;\n\n@Disabled\nclass ChildTest extends Base {\n}\n',
        }, 'ChildTest.java'), '0 inherited:skipped');
    });

    it('a method redeclared without the annotation: JUnit 5 no longer runs it, JUnit 4 and TestNG run it with the new body', () => {
        const child = 'public class ChildTest extends Base {\n    @Override\n    public void overridden() { }\n}\n';
        const base = pkg => `import ${pkg}.Test;\n\npublic abstract class Base {\n    @Test\n    public void kept() { }\n\n    @Test\n    public void overridden() { }\n}\n`;
        assert.strictEqual(java({ 'Base.java': base('org.junit.jupiter.api'), 'ChildTest.java': child }, 'ChildTest.java'), '1 kept:runs');
        assert.strictEqual(java({ 'Base.java': base('org.junit'), 'ChildTest.java': child }, 'ChildTest.java'), '2 kept:runs overridden:runs');
        // Maven's filter does not find a TestNG test under the class that inherits it.
        assert.strictEqual(java({ 'Base.java': base('org.testng.annotations'), 'ChildTest.java': child }, 'ChildTest.java'),
            '2 kept:runs:no-command overridden:runs:no-command');
        // The body is the class's own: its lines are the unit's.
        const dir = projectOf({ 'pom.xml': POM, [`${D}Base.java`]: `package com.x;\n\n${base('org.junit')}`, [`${D}ChildTest.java`]: `package com.x;\n\n${child}` });
        try {
            const found = rowsOf(idx(dir), `${D}ChildTest.java`);
            const unit = found.units.find(each => each.label === 'ChildTest > overridden');
            assert.deepStrictEqual([unit.line, unit.inherited || null], [5, null]);
        } finally {
            rm(dir);
        }
    });

    it('a method of the same name with other parameters is another method: the inherited test runs as it stands', () => {
        const base = pkg => `import ${pkg}.Test;\n\npublic abstract class Base {\n    @Test\n    public void works() { }\n\n    @Test\n    public void kept() { }\n}\n`;
        const overloads = 'public class ChildTest extends Base {\n    public void works(int ignored) { }\n\n    public void kept(String other, java.util.List<String> more) { }\n}\n';
        const below = { 'Middle.java': 'public abstract class Middle extends Base {\n    public void works(String ignored) { }\n}\n', 'ChildTest.java': 'public class ChildTest extends Middle {\n}\n' };
        for (const [pkg, command] of [['org.junit', ''], ['org.junit.jupiter.api', ''], ['org.testng.annotations', ':no-command']]) {
            assert.strictEqual(java({ 'Base.java': base(pkg), 'ChildTest.java': overloads }, 'ChildTest.java'),
                `2 kept:runs${command} works:runs${command}`, pkg);
            assert.strictEqual(java({ 'Base.java': base(pkg), ...below }, 'ChildTest.java'), `2 kept:runs${command} works:runs${command}`, pkg);
        }
        // The body is the base's: the unit says where it stands, and a call there reaches the deriving class.
        const dir = projectOf({
            'pom.xml': POM, [`${D}App.java`]: 'package com.x;\n\npublic class App {\n    public static void target() { }\n}\n',
            [`${D}Base.java`]: 'package com.x;\n\nimport org.junit.Test;\n\npublic abstract class Base {\n    @Test\n    public void works() {\n        App.target();\n    }\n}\n',
            [`${D}ChildTest.java`]: 'package com.x;\n\npublic class ChildTest extends Base {\n    public void works(int ignored) { }\n}\n',
        });
        try {
            const index = idx(dir);
            const unit = rowsOf(index, `${D}ChildTest.java`).units.find(each => each.kind === 'test');
            assert.strictEqual(unit.inheritedFrom, `${D}Base.java:7`);
            const affected = index.affectedTests('target', { depth: 2 });
            assert.strictEqual(affected.summary.totalTests, 1);
            assert.ok(affected.testFiles.some(file => file.file === `${D}ChildTest.java`));
            assert.ok(affected.commands.length > 0);
        } finally {
            rm(dir);
        }
        // A qualified name is the type its import names, and type arguments are no part of a Java signature: this one is an override.
        assert.strictEqual(java({
            'Base.java': 'import org.junit.jupiter.api.Test;\nimport org.junit.jupiter.params.ParameterizedTest;\nimport org.junit.jupiter.params.provider.NullSource;\n\npublic abstract class Base {\n    @ParameterizedTest\n    @NullSource\n    void rows(java.util.List<String> items) { }\n\n    @Test\n    void kept() { }\n}\n',
            'ChildTest.java': 'import java.util.List;\n\npublic class ChildTest extends Base {\n    @Override\n    void rows(List<String> items) { }\n}\n',
        }, 'ChildTest.java'), '1 kept:runs');
    });

    it('a test with parameters runs through the rows its sources give', () => {
        const head = 'import org.junit.jupiter.api.RepeatedTest;\nimport org.junit.jupiter.api.Test;\nimport org.junit.jupiter.params.ParameterizedTest;\nimport org.junit.jupiter.params.provider.*;\n\nclass RowsTest {\n';
        const method = (annotations, name) => `    @ParameterizedTest\n${annotations.map(each => `    ${each}\n`).join('')}    void ${name}(int x) { }\n\n`;
        assert.strictEqual(java({
            'RowsTest.java': `${head}${method(['@MethodSource("rows")'], 'computed')}${method(['@ValueSource(ints = {})'], 'empty')}${method(['@ValueSource(ints = {1, 2})'], 'written')}${method([], 'none')}${method(['@EnumSource(Kind.class)'], 'kinds')}${method(['@EnumSource(value = Kind.class, names = {"A"})'], 'someKinds')}${method(['@NullSource'], 'oneNull')}${method(['@CsvSource({})'], 'noCsv')}${method(['@CsvSource({"a,b"})'], 'csv')}    @RepeatedTest(3)\n    void thrice() { }\n\n    @RepeatedTest(0)\n    void never() { }\n\n    @Test\n    void plain() { }\n}\n`,
        }, 'RowsTest.java'), '8+ computed:conditional empty:skipped written:runs none:skipped kinds:runs someKinds:conditional oneNull:runs noCsv:skipped csv:runs thrice:runs never:skipped plain:runs');
        // A runner named on a JUnit 4 class decides how often its tests run.
        assert.strictEqual(java({
            'TableTest.java': 'import org.junit.Test;\nimport org.junit.runner.RunWith;\nimport org.junit.runners.Parameterized;\n\n@RunWith(Parameterized.class)\npublic class TableTest {\n    @Test\n    public void row() { }\n}\n',
        }, 'TableTest.java'), '1+ row:conditional');
    });

    it('TestNG: enabled, invocationCount, a data provider, @Test on a class, @Ignore through a base', () => {
        const head = 'import org.testng.annotations.*;\n\n';
        assert.strictEqual(java({
            'PlainTest.java': `${head}public class PlainTest {\n    @Test\n    public void runs() { }\n\n    @Test(enabled = false)\n    public void off() { }\n\n    @Test(invocationCount = 3)\n    public void thrice() { }\n\n    @Test(invocationCount = 0)\n    public void never() { }\n\n    @Test(dataProvider = "rows")\n    public void rows(int x) { }\n\n    @Test(description = "plain", groups = "fast")\n    public void described() { }\n\n    @Test(dependsOnMethods = "runs")\n    public void after() { }\n\n    public void helper() { }\n}\n`,
        }, 'PlainTest.java'), '5+ runs:runs off:skipped thrice:runs never:skipped rows:conditional described:runs after:conditional');
        assert.strictEqual(java({
            'ClassLevelTest.java': `${head}@Test\npublic class ClassLevelTest {\n    public void every() { }\n\n    void hidden() { }\n\n    @BeforeMethod\n    public void prepare() { }\n}\n`,
        }, 'ClassLevelTest.java'), '1 every:runs');
        assert.strictEqual(java({
            'OffTest.java': `${head}@Test(enabled = false)\npublic class OffTest {\n    public void a() { }\n\n    @Test\n    public void b() { }\n}\n`,
        }, 'OffTest.java'), '1 b:runs');
        // On a class the mark makes the public methods of a deriving class tests too.
        assert.strictEqual(java({
            'TBase.java': `${head}@Test\npublic abstract class TBase {\n    public void fromBase() { }\n}\n`,
            'ChildTest.java': 'public class ChildTest extends TBase {\n    public void own() { }\n}\n',
        }, 'ChildTest.java'), '2 fromBase:runs:no-command own:runs:no-command');
        assert.strictEqual(java({
            'IgnoredBase.java': `${head}@Ignore\npublic abstract class IgnoredBase {\n    @Test\n    public void inherited() { }\n}\n`,
            'ChildTest.java': 'public class ChildTest extends IgnoredBase {\n}\n',
        }, 'ChildTest.java'), '0 inherited:skipped:no-command');
    });
});

describe('fix #1029: dotnet test matches compiled names in the whole project', () => {
    const project = '<Project><ItemGroup><PackageReference Include="xunit" /></ItemGroup></Project>';
    const testClass = (namespace, name, ...methods) => [
        'using Xunit;', namespace && `namespace ${namespace};`, `public class ${name} {`,
        ...methods.map(method => `    [Fact] public void ${method}() {}`), '}',
    ].join('\n');
    const tests = (index, file) => rowsOf(index, file).units.filter(row => row.kind === 'test');

    it('keeps source spelling and selects the compiled namespace, nested type and method', () => {
        const dir = tmp({
            'Orders.csproj': project,
            'Nested.cs': [
                'using Xunit;', 'namespace @out.@case;', 'public class @class {', '    public class @struct {',
                '        [Fact] public void @return() {}', '        [Fact] public void \\u0041bc() {}',
                '        [Fact] public void V\\U00000061lue() {}', '        [Fact] public void P\u200Day() {}',
                '    }', '}',
            ].join('\n'),
            'Plain.cs': testClass('', '@struct', 'Other'),
        });
        try {
            const index = idx(dir);
            const rows = tests(index, 'Nested.cs');
            assert.deepStrictEqual(rows[0].suite, ['@class', '@struct']);
            assert.strictEqual(rows[0].name, '@return');
            assert.deepStrictEqual(rows.map(row => row.selector.command),
                ['return', 'Abc', 'Value', 'Pay'].map(name =>
                    `dotnet test --filter FullyQualifiedName=out.case.class+struct.${name}`));
            assert.strictEqual(rowsOf(index, 'Nested.cs').facts.run.command,
                "dotnet test --filter 'FullyQualifiedName~out.case.class.|FullyQualifiedName~out.case.class+'");
            assert.strictEqual(rowsOf(index, 'Plain.cs').facts.runWithheld, 'name-not-unique');
            assert.ok(tests(index, 'Plain.cs')[0].selector);
        } finally {
            rm(dir);
        }
    });

    it('holds both sides of a case collision across files in one project only', () => {
        const dir = tmp({
            'one/Orders.csproj': project, 'two/More.csproj': project,
            'one/A.cs': testClass('Billing', 'Orders', 'Save', 'Total'),
            'one/sub/B.cs': testClass('billing', 'orders', '@save', 'Price'),
            'two/C.cs': testClass('Billing', 'Orders', 'Save', 'Price'),
        });
        try {
            const index = idx(dir);
            for (const file of ['one/A.cs', 'one/sub/B.cs']) {
                const [first, second] = tests(index, file);
                assert.strictEqual(first.selectorWithheld, 'name-not-unique');
                assert.ok(second.selector);
                assert.strictEqual(rowsOf(index, file).facts.runWithheld, 'name-not-unique');
            }
            assert.ok(tests(index, 'two/C.cs').every(row => row.selector));
            assert.ok(rowsOf(index, 'two/C.cs').facts.run);
        } finally {
            rm(dir);
        }
    });

    it('compares escapes and case within the file without blocking the whole file', () => {
        const dir = tmp({
            'Orders.csproj': project,
            'Tests.cs': testClass('Billing', 'Orders', 'Cost', '\\u0063ost', 'TestΣ', 'Testσ', 'Testς', 'Next'),
        });
        try {
            const index = idx(dir);
            const rows = tests(index, 'Tests.cs');
            assert.strictEqual(rows.length, 6);
            assert.ok(rows.slice(0, 5).every(row => row.selectorWithheld === 'name-not-unique'));
            assert.ok(rows[5].selector);
            assert.ok(rowsOf(index, 'Tests.cs').facts.run);
        } finally {
            rm(dir);
        }
    });

    it('distinguishes a substring file filter from a method equality filter', () => {
        const dir = tmp({
            'Orders.csproj': project,
            'A.cs': testClass('Billing', 'Orders', 'Save'),
            'B.cs': testClass('OtherBilling', 'Orders', 'Save'),
            'C.cs': testClass('Reports', 'Daily', 'Save'),
            'D.cs': testClass('Reports.Daily.Core', 'Orders', 'Save'),
            'E.cs': testClass('Billing', 'OrdersExtra', 'Save'),
            'F.cs': testClass('Billing', 'Paid', 'Save').replace('public class', 'public partial class'),
            'G.cs': testClass('Billing', 'Paid', 'Load').replace('public class', 'public partial class'),
        });
        try {
            const index = idx(dir);
            for (const file of ['A.cs', 'C.cs', 'F.cs', 'G.cs']) {
                assert.strictEqual(rowsOf(index, file).facts.runWithheld, 'name-not-unique');
                assert.ok(tests(index, file)[0].selector);
            }
            for (const file of ['B.cs', 'D.cs', 'E.cs']) assert.ok(rowsOf(index, file).facts.run);
        } finally {
            rm(dir);
        }
    });
});

describe('test units: C# rows, fixtures and overrides are read by each framework\'s own rule', () => {
    const stateOf = unit => unit.skipped ? 'skipped' : unit.conditional ? 'conditional' : 'runs';
    const PROJ = name => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="${name}" Version="1.0.0" /></ItemGroup></Project>\n`;
    const cs = (framework, using, body, file = 'Tests.cs', more = {}) => {
        const found = answerFor({ 'App.Tests.csproj': PROJ(framework), [file]: `using ${using};\n\nnamespace P.Tests\n{\n${body}}\n`, ...more }, file);
        return `${found.facts.tests}${found.facts.moreTests ? '+' : ''} ${found.units.map(unit => `${unit.label}:${stateOf(unit)}${unit.selector ? '' : ':no-command'}`).join(' ')}`;
    };

    it('[Ignore] on a class holds for that class, not for one deriving from it', () => {
        const body = attribute => `    ${attribute}\n    public abstract class IgnoredBase\n    {\n        [Test]\n        public void Inherited() { }\n    }\n\n    public class Child : IgnoredBase { }\n`;
        assert.strictEqual(cs('NUnit', 'NUnit.Framework', body('[Ignore("base only")]')), '1 Child > Inherited:runs');
        assert.strictEqual(cs('NUnit', 'NUnit.Framework', body('').replace('public class Child', '[Ignore("here")]\n    public class Child')), '0 Child > Inherited:skipped');
        assert.strictEqual(cs('MSTest.TestFramework', 'Microsoft.VisualStudio.TestTools.UnitTesting',
            '    [TestClass]\n    [Ignore]\n    public abstract class IgnoredBase\n    {\n        [TestMethod]\n        public void Inherited() { }\n    }\n\n    [TestClass]\n    public class Child : IgnoredBase { }\n'),
        '1 Child > Inherited:runs');
    });

    it('MSTest wants the class that runs a test marked, not the one that declares it', () => {
        assert.strictEqual(cs('MSTest.TestFramework', 'Microsoft.VisualStudio.TestTools.UnitTesting',
            '    [TestClass]\n    public abstract class Base\n    {\n        [TestMethod]\n        public void Kept() { }\n    }\n\n    public class Unmarked : Base { }\n\n    [TestClass]\n    public class Marked : Base { }\n\n    public abstract class PlainBase\n    {\n        [TestMethod]\n        public void FromPlain() { }\n    }\n\n    [TestClass]\n    public class MarkedOverPlain : PlainBase { }\n\n    public class Bare\n    {\n        [TestMethod]\n        public void Own() { }\n    }\n'),
        '2 Marked > Kept:runs MarkedOverPlain > FromPlain:runs');
    });

    it('a method overridden without the attribute: xUnit runs it with the new body, NUnit and MSTest do not', () => {
        const body = (attribute, mark = '') => `    public abstract class Base\n    {\n        [${attribute}]\n        public virtual void Overridden() { }\n\n        [${attribute}]\n        public void Kept() { }\n    }\n\n    ${mark}public class Child : Base\n    {\n        public override void Overridden() { }\n    }\n`;
        assert.strictEqual(cs('xunit', 'Xunit', body('Fact')), '2 Child > Kept:runs Child > Overridden:runs');
        assert.strictEqual(cs('NUnit', 'NUnit.Framework', body('Test')), '1 Child > Kept:runs');
        assert.strictEqual(cs('MSTest.TestFramework', 'Microsoft.VisualStudio.TestTools.UnitTesting', body('TestMethod', '[TestClass]\n    ').replace('public abstract class Base', '[TestClass]\n    public abstract class Base')),
            '1 Child > Kept:runs');
    });

    it('what a method of a deriving class does to an inherited test of its name is each framework\'s rule', () => {
        const body = (attribute, mark = '') => `    ${mark}public abstract class Base\n    {\n        [${attribute}]\n        public virtual void Works() { }\n\n        [${attribute}]\n        public void Kept() { }\n    }\n\n    ${mark}public class Overloads : Base\n    {\n        public void Works(int ignored) { }\n    }\n\n    ${mark}public class Hides : Base\n    {\n        public new void Kept() { }\n    }\n\n    ${mark}public class Overrides : Base\n    {\n        public override void Works() { }\n    }\n`;
        // NUnit: only a declared override of the signature takes the test away.
        assert.strictEqual(cs('NUnit', 'NUnit.Framework', body('Test')),
            '5 Overloads > Kept:runs Overloads > Works:runs Hides > Kept:runs Hides > Works:runs Overrides > Kept:runs');
        // MSTest takes one method of each name: any method of the name hides the inherited test.
        assert.strictEqual(cs('MSTest.TestFramework', 'Microsoft.VisualStudio.TestTools.UnitTesting', body('TestMethod', '[TestClass]\n    ')),
            '3 Overloads > Kept:runs Hides > Works:runs Overrides > Kept:runs');
        // xUnit runs the test with the body of the override; a method of other parameters is not one.
        assert.strictEqual(cs('xunit', 'Xunit', '    public abstract class Base\n    {\n        [Fact]\n        public virtual void Works() { }\n    }\n\n    public class Overrides : Base\n    {\n        public override void Works() { }\n\n        public void Works(int ignored) { }\n    }\n'),
            '1 Overrides > Works:runs');
    });

    it('rows written out, rows left out by their own arguments, rows that are computed', () => {
        assert.strictEqual(cs('xunit', 'Xunit', '    public class RowTests\n    {\n        [Theory]\n        [InlineData(1, Skip = "off")]\n        public void AllSkipped(int x) { }\n\n        [Theory]\n        [InlineData(1, Skip = "off")]\n        [InlineData(2)]\n        public void SomeSkipped(int x) { }\n\n        [Theory]\n        [MemberData(nameof(Rows))]\n        public void Computed(int x) { }\n\n        [Fact]\n        public void Plain() { }\n    }\n'),
            '3+ RowTests > AllSkipped:skipped RowTests > SomeSkipped:runs RowTests > Computed:conditional RowTests > Plain:runs');
        assert.strictEqual(cs('NUnit', 'NUnit.Framework', '    public class RowTests\n    {\n        [Test]\n        public void Each([Values(1, 2)] int x) { }\n\n        [Test]\n        public void Ranged([Range(1, 3)] int x) { }\n\n        [Test]\n        public void Sourced([ValueSource(nameof(Rows))] int x) { }\n\n        [Test, Repeat(3)]\n        public void Thrice() { }\n\n        [TestCaseSource(nameof(Rows))]\n        public void Computed(int x) { }\n\n        [TestCase(1, Ignore = "off")]\n        [TestCase(2, Ignore = "off")]\n        public void AllIgnored(int x) { }\n\n        [TestCase(1, Explicit = true)]\n        public void ExplicitRow(int x) { }\n\n        [TestCase(1, IncludePlatform = "Win")]\n        public void OnePlatform(int x) { }\n\n        [TestCase(1, TestName = "named", ExpectedResult = 1)]\n        public int Named(int x) { return x; }\n\n        [Theory]\n        public void NoData(int x) { }\n    }\n'),
            '9+ RowTests > Each:runs RowTests > Ranged:runs RowTests > Sourced:conditional RowTests > Thrice:runs RowTests > Computed:conditional RowTests > AllIgnored:skipped RowTests > ExplicitRow:conditional RowTests > OnePlatform:conditional RowTests > Named:runs RowTests > NoData:conditional');
        assert.strictEqual(cs('MSTest.TestFramework', 'Microsoft.VisualStudio.TestTools.UnitTesting', '    [TestClass]\n    public class RowTests\n    {\n        [DataTestMethod]\n        public void NoRows(int x) { }\n\n        [TestMethod]\n        [DataRow(1)]\n        public void Rows(int x) { }\n\n        [DataTestMethod]\n        [DynamicData(nameof(Rows2))]\n        public void Dynamic(int x) { }\n    }\n'),
            '3+ RowTests > NoRows:conditional RowTests > Rows:runs RowTests > Dynamic:conditional');
    });

    it('an NUnit fixture built once for each set of arguments runs under names no filter by its class holds', () => {
        const dir = projectOf({
            'App.Tests.csproj': PROJ('NUnit'),
            'Tests.cs': 'using NUnit.Framework;\n\nnamespace P.Tests\n{\n    [TestFixture(1)]\n    [TestFixture(2)]\n    public class Twice\n    {\n        public Twice(int x) { }\n\n        [Test]\n        public void Runs() { }\n    }\n}\n',
            'Plain.cs': 'using NUnit.Framework;\n\nnamespace P.Tests\n{\n    [TestFixture]\n    public class Plain\n    {\n        [Test]\n        public void Runs() { }\n    }\n}\n',
        });
        try {
            const index = idx(dir);
            const twice = rowsOf(index, 'Tests.cs');
            assert.deepStrictEqual([twice.facts.tests, !!twice.facts.moreTests, twice.facts.run || null, twice.facts.runWithheld],
                [1, true, null, 'generated-cases']);
            assert.strictEqual(twice.units.find(unit => unit.kind === 'test').selectorWithheld, 'generated-cases');
            const plain = rowsOf(index, 'Plain.cs');
            assert.deepStrictEqual([plain.facts.tests, !!plain.facts.moreTests, !!plain.facts.run], [1, false, true]);
        } finally {
            rm(dir);
        }
    });
});

describe('test units: a method is the inherited one when its parameters are the same types', () => {
    const stateOf = unit => unit.skipped ? 'skipped' : unit.conditional ? 'conditional' : 'runs';
    const POM = '<project><modelVersion>4.0.0</modelVersion><groupId>com.x</groupId><artifactId>m</artifactId><version>1</version></project>\n';
    const J = 'src/test/java/';
    const shown = (found, withLines = true) => `${found.facts.tests}${found.facts.moreTests ? '+' : ''} ${found.units.map(unit =>
        `${unit.label.split(' > ').pop()}:${stateOf(unit)}${unit.selector ? '' : `:${unit.selectorWithheld}`}` +
        `${withLines && unit.inheritedFrom ? `@${unit.inheritedFrom.split('/').pop()}` : ''}`).join(' ')}`;
    // Files by their path under src/test/java, each with its own package line.
    const java = (files, name, withLines) => shown(answerFor({
        'pom.xml': POM, ...Object.fromEntries(Object.entries(files).map(([file, text]) => [`${J}${file}`, text])),
    }, `${J}${name}`), withLines);
    const TYPES = {
        'com/x/Left.java': 'package com.x;\n\npublic class Left {\n    public enum Kind { A }\n}\n',
        'com/x/Right.java': 'package com.x;\n\npublic class Right {\n    public enum Kind { A }\n}\n',
        'com/x/LeftBelow.java': 'package com.x;\n\npublic class LeftBelow extends Left {\n}\n',
        'com/y/Kind.java': 'package com.y;\n\npublic enum Kind { A }\n',
    };
    const JUPITER = 'import org.junit.jupiter.api.Test;\nimport org.junit.jupiter.params.ParameterizedTest;\nimport org.junit.jupiter.params.provider.*;\n';
    const BASE5 = `package com.x;\n\n${JUPITER}\npublic abstract class Base {\n    @ParameterizedTest\n    @ValueSource(strings = { "a" })\n    void text(String value) { }\n\n    @ParameterizedTest\n    @ValueSource(ints = { 1 })\n    void number(int value) { }\n\n    @ParameterizedTest\n    @EnumSource\n    void kind(Left.Kind value) { }\n\n    @ParameterizedTest\n    @NullSource\n    void many(String... values) { }\n}\n`;
    const child = (body, imports = '', name = 'ChildTest', base = 'Base') =>
        `package com.x;\n\n${imports}public class ${name} extends ${base} {\n${body}}\n`;
    const junit5 = (body, imports) => java({ ...TYPES, 'com/x/Base.java': BASE5, 'com/x/ChildTest.java': child(body, imports) }, 'com/x/ChildTest.java', false);

    it('JUnit 5: another spelling of the same types is the same method, and the test is gone', () => {
        assert.strictEqual(junit5('    void text(java.lang.String value) { }\n\n    void number(final int value) { }\n\n    void kind(com.x.Left.Kind value) { }\n\n    void many(String[] values) { }\n\n    @Test\n    void own() { }\n', JUPITER),
            '1 own:runs');
        // The name an import brings, every member type of a class imported, a member type written through a class that inherits it.
        const kept = '3+ many:runs number:runs text:runs';
        assert.strictEqual(junit5('    void kind(Kind value) { }\n', 'import com.x.Left.Kind;\n\n'), kept);
        assert.strictEqual(junit5('    void kind(Kind value) { }\n', 'import com.x.Left.*;\n\n'), kept);
        assert.strictEqual(junit5('    void kind(Kind value) { }\n', 'import static com.x.Left.Kind;\n\n'), kept);
        assert.strictEqual(junit5('    void kind(LeftBelow.Kind value) { }\n'), kept);
        assert.strictEqual(junit5('    void kind(Left.Kind value) { }\n'), kept);
    });

    it('JUnit 5: a like spelling of another type is another method, and the test runs as it stands', () => {
        const all = '4+ kind:runs many:runs number:runs text:runs';
        assert.strictEqual(junit5('    void text(CharSequence value) { }\n\n    void number(Integer value) { }\n\n    void kind(Right.Kind value) { }\n\n    void many(String value) { }\n'), all);
        // The same name from another package.
        assert.strictEqual(junit5('    void kind(Kind value) { }\n', 'import com.y.Kind;\n\n'), all);
        assert.strictEqual(junit5('    void kind(Kind value) { }\n', 'import com.y.*;\n\n'), all);
        // A member type of the class itself comes before the type of that name in the package.
        assert.strictEqual(junit5('    public static class Left { public enum Kind { B } }\n\n    void kind(Left.Kind value) { }\n'), all);
        assert.strictEqual(junit5('    void number(long value) { }\n\n    void many(String[][] values) { }\n\n    void text(String[] value) { }\n'), all);
    });

    it('a type of a package outside the project is the one its name is imported as', () => {
        const base = imports => `package com.x;\n\n${imports}${JUPITER}\npublic abstract class Base {\n    @ParameterizedTest\n    @NullSource\n    void dated(Date value) { }\n}\n`;
        const run = (baseImports, childImports, type) => java({
            'com/x/Base.java': base(baseImports), 'com/x/ChildTest.java': child(`    void dated(${type} value) { }\n\n    @Test\n    void own() { }\n`, `${childImports}${JUPITER}\n`),
        }, 'com/x/ChildTest.java', false);
        const gone = '1 own:runs';
        const stays = '2+ dated:runs own:runs';
        const open = '2+ dated:conditional:signature-not-resolved own:runs';
        assert.strictEqual(run('import java.util.Date;\n', 'import java.util.Date;\n', 'Date'), gone);
        assert.strictEqual(run('import java.util.Date;\n', '', 'java.util.Date'), gone);
        assert.strictEqual(run('import java.util.Date;\n', 'import java.sql.Date;\n', 'Date'), stays);
        // On demand: the name has one provider among the packages imported.
        assert.strictEqual(run('import java.util.*;\n', 'import java.util.Date;\n', 'Date'), gone);
        assert.strictEqual(run('import java.util.*;\n', 'import java.util.*;\nimport java.io.*;\n', 'Date'), gone);
        // Two files that import other packages on demand: what the name is in each is not read.
        assert.strictEqual(run('import java.util.*;\n', 'import java.sql.*;\n', 'Date'), open);
        // A qualified name may reach a member type through a class that inherits it: one that differs from an import's is not proof of another type.
        assert.strictEqual(run('import java.util.Date;\n', '', 'java.sql.Date'), open);
    });

    it('a type parameter of a class is not read: the test may be the class\'s or not, unless the method says it overrides', () => {
        const typed = pkg => `package com.x;\n\nimport ${pkg};\n\npublic abstract class Typed<T> {\n    @Test${pkg.includes('testng') ? '(dataProvider = "rows")' : ''}\n    public void typed(T value) { }\n}\n`;
        const under = (pkg, body) => java({
            'com/x/Typed.java': typed(pkg), 'com/x/ChildTest.java': child(body, '', 'ChildTest', 'Typed<String>'),
        }, 'com/x/ChildTest.java');
        // TestNG gives the test the body of the method that replaces it: both bodies are named.
        assert.strictEqual(under('org.testng.annotations.Test', '    public void typed(String value) { }\n'),
            '1+ typed:conditional:declared-in-a-base-class@Typed.java:7');
        assert.strictEqual(under('org.testng.annotations.Test', '    @Override\n    public void typed(String value) { }\n'),
            '1+ typed:conditional:declared-in-a-base-class');
        // JUnit 5 takes a method with a type parameter as replaced by any method that could be passed its arguments.
        const five = 'org.junit.jupiter.api.Test';
        assert.strictEqual(under(five, '    public void typed(String value) { }\n'), '1 typed:conditional:signature-not-resolved@Typed.java:7');
        assert.strictEqual(under(five, '    public void typed(Integer value) { }\n'), '1 typed:conditional:signature-not-resolved@Typed.java:7');
        assert.strictEqual(under(five, '    @Override\n    public void typed(String value) { }\n'), '0 ');
        // Another number of parameters is another method. (A parameter of a plain @Test needs something to supply it: conditional.)
        assert.strictEqual(under(five, '    public void typed(String value, int more) { }\n'), '1 typed:conditional@Typed.java:7');
        // A method's own type parameter is its bound where the language compares signatures.
        const bounded = 'package com.x;\n\nimport org.testng.annotations.Test;\n\npublic abstract class Bounded {\n    @Test(dataProvider = "rows")\n    public <N extends Number> void bounded(N value) { }\n}\n';
        const below = body => java({ 'com/x/Bounded.java': bounded, 'com/x/ChildTest.java': child(body, '', 'ChildTest', 'Bounded') }, 'com/x/ChildTest.java');
        assert.strictEqual(below('    public void bounded(Number value) { }\n'), '1+ bounded:conditional:declared-in-a-base-class');
        assert.strictEqual(below('    public void bounded(Integer value) { }\n'), '1+ bounded:conditional:declared-in-a-base-class@Bounded.java:7');
    });

    it('a change in a body the test may run, or runs through a class between, reaches the test', () => {
        const dir = projectOf({
            'pom.xml': POM,
            [`${J}com/x/App.java`]: 'package com.x;\n\npublic class App {\n    public static void between() { }\n\n    public static void maybe() { }\n}\n',
            [`${J}com/x/Base.java`]: 'package com.x;\n\nimport org.junit.Test;\n\npublic abstract class Base {\n    @Test\n    public void works() { }\n}\n',
            [`${J}com/x/Middle.java`]: 'package com.x;\n\npublic abstract class Middle extends Base {\n    @Override\n    public void works() {\n        App.between();\n    }\n}\n',
            [`${J}com/x/BelowTest.java`]: 'package com.x;\n\npublic class BelowTest extends Middle {\n}\n',
            [`${J}com/x/Typed.java`]: 'package com.x;\n\nimport org.testng.annotations.Test;\n\npublic abstract class Typed<T> {\n    @Test(dataProvider = "rows")\n    public void typed(T value) { }\n}\n',
            [`${J}com/x/TypedTest.java`]: 'package com.x;\n\npublic class TypedTest extends Typed<String> {\n    public void typed(String value) {\n        App.maybe();\n    }\n}\n',
        });
        try {
            const index = idx(dir);
            const between = index.affectedTests('between', { depth: 2 });
            assert.deepStrictEqual(between.testFiles.filter(file => (file.units || []).length > 0).map(file => file.file), [`${J}com/x/BelowTest.java`]);
            assert.strictEqual(between.summary.totalTests, 1);
            assert.ok(between.commands.length > 0);
            const maybe = index.affectedTests('maybe', { depth: 2 });
            assert.deepStrictEqual(maybe.testFiles.filter(file => (file.units || []).length > 0).map(file => file.file), [`${J}com/x/TypedTest.java`]);
        } finally {
            rm(dir);
        }
    });

    it('a base is the class its name denotes where it is written, not a class of the project that shares the name', () => {
        const support = pkg => `package ${pkg};\n\nimport org.junit.jupiter.api.Test;\n\npublic abstract class Support {\n    @Test\n    public void from${pkg.slice(-1).toUpperCase()}() { }\n}\n`;
        const files = {
            'com/a/Number.java': 'package com.a;\n\nimport org.junit.jupiter.api.Test;\n\npublic abstract class Number {\n    @Test\n    void inherited() { }\n}\n',
            'com/a/Support.java': support('com.a'), 'com/b/Support.java': support('com.b'),
        };
        const under = (imports, base) => java({ ...files, 'com/x/ChildTest.java': `package com.x;\n\n${imports}import org.junit.jupiter.api.Test;\n\npublic class ChildTest extends ${base} {\n    @Test\n    void own() { }\n}\n` },
            'com/x/ChildTest.java', false);
        // java.lang's Number: what it brings is not read, and the project's class of that name is not it.
        assert.strictEqual(under('', 'Number'), '1+ own:runs');
        assert.strictEqual(under('import com.a.Number;\n', 'Number'), '2 inherited:runs own:runs');
        // Two classes of one name: the import says which.
        assert.strictEqual(under('import com.a.Support;\n', 'Support'), '2 fromA:runs own:runs');
        assert.strictEqual(under('import com.b.*;\n', 'Support'), '2 fromB:runs own:runs');
        assert.strictEqual(under('', 'com.b.Support'), '2 fromB:runs own:runs');
        // Neither is in scope: the base is a type from outside.
        assert.strictEqual(under('', 'Support'), '1+ own:runs');
    });

    it('a comparison that cannot be made is an answer too: not known, never an error', () => {
        const { createSignatures } = require('../core/member-signatures');
        // A Java file whose classes cannot be read: the lookup throws inside.
        const files = new Map([['/nowhere/A.java', { language: 'java', relativePath: 'A.java', symbols: [], importDetails: [] }]]);
        const refuse = () => { throw new Error('not read'); };
        assert.throws(() => refuse());
        const broken = createSignatures({ files, symbols: new Map() }, { classes: refuse, parents: refuse });
        const side = { filePath: '/nowhere/A.java', cls: { name: 'A', startLine: 1, endLine: 9, suite: [] }, row: { name: 'm', line: 2, startLine: 2, params: [{ path: [{ name: 'T' }] }] } };
        assert.strictEqual(broken.relate(side, { ...side, row: { ...side.row, params: [{ path: [{ name: 'U' }] }] } }), 'unknown');
        assert.strictEqual(broken.relate(side, { ...side, row: { ...side.row, name: 'other' } }), 'different');
        assert.strictEqual(broken.relate(side, { ...side, row: { ...side.row, params: [] } }), 'different');
        assert.strictEqual(broken.baseOf('/nowhere/A.java', side.cls, { path: [{ name: 'Base' }] }) || null, null);
    });

    const PROJ = name => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="${name}" Version="1.0.0" /></ItemGroup></Project>\n`;
    const CS_TYPES = 'namespace P.Tests\n{\n    public class Left { public enum Kind { A } }\n    public class Right { public enum Kind { A } }\n    public class LeftBelow : Left { }\n    public struct Point { }\n    public class Shape { }\n' +
        // Two types of one name that differ in how many type arguments they take, on one line.
        '    public class Outer<T> { public class Inner<U> { } public class Plain { } } public class Outer<T, U> { public class Inner { } }\n' +
        '    public class Below : Outer<int> { }\n}\nnamespace P.A\n{\n    public enum Mode { One }\n}\nnamespace P.B\n{\n    public enum Mode { One }\n}\n';
    /**
     * An NUnit base with a test `M(first)` and a second virtual method
     * `M(System.Guid)`, so that an override is no proof by itself; a class
     * that overrides `M(second)`. 'same': the test is gone. 'different':
     * it runs as it stands. 'unknown': it runs only sometimes.
     */
    const nunit = (first, second, { baseUsings = '', childUsings = '', childInside = '', more = {} } = {}) => {
        const found = answerFor({
            'App.Tests.csproj': PROJ('NUnit'), 'Types.cs': CS_TYPES,
            'Base.cs': `using NUnit.Framework;\n${baseUsings}\nnamespace P.Tests\n{\n    public abstract class Base\n    {\n        [TestCase(null)]\n        public virtual void M(${first} value) { }\n\n        public virtual void M(System.Guid value) { }\n    }\n}\n`,
            'Child.cs': `using NUnit.Framework;\n${childUsings}\nnamespace P.Tests\n{\n${childInside}    public class Child : Base\n    {\n        public override void M(${second} value) { }\n\n        [Test]\n        public void Own() { }\n    }\n}\n`,
            ...more,
        }, 'Child.cs');
        const inherited = found.units.find(unit => unit.label === 'Child > M');
        return !inherited ? 'same' : inherited.conditional ? `unknown:${inherited.selectorWithheld}` : 'different';
    };

    it('C#: a predefined type is the type it is a keyword for, however that is written', () => {
        assert.strictEqual(nunit('int', 'System.Int32'), 'same');
        assert.strictEqual(nunit('int', 'global::System.Int32'), 'same');
        assert.strictEqual(nunit('string', 'System.String'), 'same');
        assert.strictEqual(nunit('object', 'dynamic'), 'same');
        assert.strictEqual(nunit('object[]', 'System.Object[]'), 'same');
        assert.strictEqual(nunit('int', 'Num', { childUsings: 'using Num = System.Int32;\n' }), 'same');
        assert.strictEqual(nunit('int', 'Num', { childUsings: 'using Num = System.Int64;\n' }), 'different');
        // An alias is the type its directive writes: a keyword, an array, a tuple, a constructed type.
        assert.strictEqual(nunit('int', 'Num', { childUsings: 'using Num = int;\n' }), 'same');
        assert.strictEqual(nunit('long', 'Num', { childUsings: 'using Num = int;\n' }), 'different');
        assert.strictEqual(nunit('int[]', 'Ints', { childUsings: 'using Ints = int[];\n' }), 'same');
        assert.strictEqual(nunit('int', 'Ints', { childUsings: 'using Ints = int[];\n' }), 'different');
        assert.strictEqual(nunit('(int, string)', 'Pair', { childUsings: 'using Pair = (int Count, string Name);\n' }), 'same');
        assert.strictEqual(nunit('int?', 'Maybe', { childUsings: 'using Maybe = int?;\n' }), 'same');
        assert.strictEqual(nunit('List<int>', 'IntList', {
            baseUsings: 'using System.Collections.Generic;\n', childUsings: 'using IntList = System.Collections.Generic.List<int>;\n',
        }), 'same');
        assert.strictEqual(nunit('List<long>', 'IntList', {
            baseUsings: 'using System.Collections.Generic;\n', childUsings: 'using IntList = System.Collections.Generic.List<int>;\n',
        }), 'different');
        // One written inside the namespace, and one another file declares for the whole project.
        assert.strictEqual(nunit('int', 'Num', { childInside: '    using Num = System.Int32;\n\n' }), 'same');
        assert.strictEqual(nunit('int', 'Num', { more: { 'Usings.cs': 'global using Num = int;\n' } }), 'same');
        assert.strictEqual(nunit('long', 'Num', { more: { 'Usings.cs': 'global using Num = int;\n' } }), 'different');
        // One a project file declares is a name read from the root.
        const item = alias => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="NUnit" Version="1.0.0" /><Using Include="${alias}" Alias="Num" /></ItemGroup></Project>\n`;
        assert.strictEqual(nunit('int', 'Num', { more: { 'App.Tests.csproj': item('System.Int32') } }), 'same');
        assert.strictEqual(nunit('long', 'Num', { more: { 'App.Tests.csproj': item('System.Int32') } }), 'different');
        assert.strictEqual(nunit('int', 'long'), 'different');
        assert.strictEqual(nunit('int', 'System.Int64'), 'different');
        // The bare name: the namespace a using directive brings holds the keyword's type, and a name has one provider.
        assert.strictEqual(nunit('int', 'Int32', { childUsings: 'using System;\n' }), 'same');
        // No directive brings it: what the name is there is not read.
        assert.strictEqual(nunit('int', 'Int32'), 'unknown:signature-not-resolved');
    });

    it('C#: T? is another type over a value type and the same over a reference type', () => {
        assert.strictEqual(nunit('int', 'int?'), 'different');
        assert.strictEqual(nunit('int?', 'System.Nullable<int>'), 'same');
        assert.strictEqual(nunit('int?', 'System.Nullable<long>'), 'different');
        assert.strictEqual(nunit('string', 'string?'), 'same');
        assert.strictEqual(nunit('Point', 'Point?'), 'different');
        assert.strictEqual(nunit('Shape', 'Shape?'), 'same');
        assert.strictEqual(nunit('int[]', 'int[]?'), 'same');
        // Of a type from outside the kind is not read.
        assert.strictEqual(nunit('System.DateTime', 'System.DateTime?'), 'unknown:signature-not-resolved');
    });

    it('C#: type arguments, array ranks, tuples and how a parameter is passed are part of the type', () => {
        const generic = { baseUsings: 'using System.Collections.Generic;\n', childUsings: 'using System.Collections.Generic;\n' };
        assert.strictEqual(nunit('List<int>', 'List<string>', generic), 'different');
        assert.strictEqual(nunit('List<int>', 'List<System.Int32>', generic), 'same');
        assert.strictEqual(nunit('List<int>', 'System.Collections.Generic.List<int>', { baseUsings: generic.baseUsings }), 'same');
        assert.strictEqual(nunit('Dictionary<string, List<int>>', 'Dictionary<string, List<long>>', generic), 'different');
        assert.strictEqual(nunit('List<int>', 'List<int>', { baseUsings: 'using System.Collections.Generic;\nusing System.Text;\n', childUsings: 'using System.Collections.Generic;\nusing System.Linq;\n' }),
            'unknown:signature-not-resolved');
        assert.strictEqual(nunit('int[]', 'int[,]'), 'different');
        assert.strictEqual(nunit('int[][]', 'int[][]'), 'same');
        assert.strictEqual(nunit('(int, string)', '(int count, string name)'), 'same');
        assert.strictEqual(nunit('(int, string)', 'System.ValueTuple<int, string>'), 'same');
        assert.strictEqual(nunit('(int, string)', '(int, object)'), 'different');
        assert.strictEqual(nunit('int', 'ref int'), 'different');
        assert.strictEqual(nunit('ref int', 'out int'), 'same');
        assert.strictEqual(nunit('int*', 'long*'), 'different');
    });

    it('C#: a type inside generic types is the nesting it is written in, each type with its own arguments', () => {
        // Two nestings of one name: the type arguments are no flat list.
        assert.strictEqual(nunit('Outer<int>.Inner<string>', 'Outer<int, string>.Inner'), 'different');
        assert.strictEqual(nunit('Outer<int, string>.Inner', 'Outer<int, string>.Inner'), 'same');
        assert.strictEqual(nunit('Outer<int>.Inner<string>', 'Outer<System.Int32>.Inner<System.String>'), 'same');
        assert.strictEqual(nunit('Outer<int>.Inner<string>', 'Outer<string>.Inner<int>'), 'different');
        assert.strictEqual(nunit('Outer<int>.Inner<string>', 'Outer<int>.Inner<long>'), 'different');
        // The arguments of the type around it are part of the type.
        assert.strictEqual(nunit('Outer<int>.Plain', 'Outer<string>.Plain'), 'different');
        assert.strictEqual(nunit('Outer<int>.Plain', 'P.Tests.Outer<int>.Plain'), 'same');
        // Written through a class that inherits it, the arguments of the declaring type are not written.
        assert.strictEqual(nunit('Outer<int>.Plain', 'Below.Plain'), 'unknown:signature-not-resolved');
        // A type of a package outside the project, by the same rule.
        const generic = { baseUsings: 'using System.Collections.Generic;\n', childUsings: 'using System.Collections.Generic;\n' };
        assert.strictEqual(nunit('Dictionary<string, int>.KeyCollection', 'Dictionary<int, string>.KeyCollection', generic), 'different');
        assert.strictEqual(nunit('Dictionary<string, int>.KeyCollection', 'Dictionary<string, int>.KeyCollection', generic), 'same');
        assert.strictEqual(nunit('Dictionary<string, int>.KeyCollection', 'Dictionary<string, int>.ValueCollection', generic), 'different');
        // A type that takes no argument is not one of its name that takes some.
        assert.strictEqual(nunit('Outer<int, string>.Inner', 'Outer<int>.Inner<string>'), 'different');
    });

    it('C#: a name is the type its namespaces, using directives and classes say', () => {
        assert.strictEqual(nunit('Left.Kind', 'Right.Kind'), 'different');
        assert.strictEqual(nunit('Left.Kind', 'P.Tests.Left.Kind'), 'same');
        assert.strictEqual(nunit('Left.Kind', 'LeftBelow.Kind'), 'same');
        assert.strictEqual(nunit('Left.Kind', 'Kinds.Kind', { childUsings: 'using Kinds = P.Tests.Left;\n' }), 'same');
        assert.strictEqual(nunit('Left.Kind', 'Kind', { childUsings: 'using static P.Tests.Left;\n' }), 'same');
        assert.strictEqual(nunit('Mode', 'Mode', { baseUsings: 'using P.A;\n', childUsings: 'using P.B;\n' }), 'different');
        assert.strictEqual(nunit('Mode', 'P.A.Mode', { baseUsings: 'using P.A;\n' }), 'same');
        assert.strictEqual(nunit('Mode', 'Mode', { baseUsings: 'using P.A;\n', childUsings: 'using P.A;\nusing System.Linq;\n' }), 'same');
    });

    it('C#: a change to the inherited body selects the class that still runs it, and no class that replaced it', () => {
        const app = 'namespace P.Tests\n{\n    public static class App\n    {\n        public static void Target() { }\n    }\n}\n';
        const base = 'using NUnit.Framework;\n\nnamespace P.Tests\n{\n    public abstract class Base\n    {\n        [TestCase(1)]\n        public virtual void Works(int value)\n        {\n            App.Target();\n        }\n    }\n}\n';
        const under = body => {
            const dir = projectOf({
                'App.Tests.csproj': PROJ('NUnit'), 'App.cs': app, 'BaseTests.cs': base,
                'ChildTests.cs': `using NUnit.Framework;\n\nnamespace P.Tests\n{\n    public class ChildTests : Base\n    {\n${body}    }\n}\n`,
            });
            try {
                const index = idx(dir);
                const affected = index.affectedTests('Target', { depth: 2 });
                const units = rowsOf(index, 'ChildTests.cs').units.filter(unit => unit.kind === 'test');
                return {
                    selected: affected.testFiles.some(file => file.file === 'ChildTests.cs' && (file.units || []).some(unit => unit.kind === 'test')),
                    commands: affected.commands.length,
                    works: units.filter(unit => unit.name === 'Works').map(unit => `${unit.inheritedFrom || 'own'}${unit.selector ? ':command' : ''}`),
                };
            } finally {
                rm(dir);
            }
        };
        // Another type: the inherited test still runs, beside the class's own.
        assert.deepStrictEqual(under('        [TestCase(null)]\n        public void Works(int? value) { }\n'),
            { selected: true, commands: 1, works: ['BaseTests.cs:8', 'own'] });
        assert.deepStrictEqual(under('        public void Works(long value) { }\n'), { selected: true, commands: 1, works: ['BaseTests.cs:8:command'] });
        // The same type written another way: the override takes the test away, and no command names it.
        assert.deepStrictEqual(under('        public override void Works(System.Int32 value) { }\n\n        [Test]\n        public void Plain() { }\n'),
            { selected: false, commands: 0, works: [] });
    });

    it('C#: a declared override of the one method of its name is that method, whatever its types', () => {
        const typed = (framework, using, attribute, body) => shown(answerFor({
            'App.Tests.csproj': PROJ(framework),
            'Typed.cs': `using ${using};\n\nnamespace P.Tests\n{\n    public abstract class Typed<T>\n    {\n        ${attribute}\n        public virtual void Value(T value) { }\n    }\n}\n`,
            'Child.cs': `namespace P.Tests\n{\n    public class Child : Typed<int>\n    {\n${body}    }\n}\n`,
        }, 'Child.cs'));
        assert.strictEqual(typed('NUnit', 'NUnit.Framework', '[TestCase(1)]', '        public override void Value(int value) { }\n'), '0 ');
        // NUnit takes the test away only by a declared override.
        assert.strictEqual(typed('NUnit', 'NUnit.Framework', '[TestCase(1)]', '        public void Value(string value) { }\n'), '1+ Value:runs@Typed.cs:8');
        // xUnit runs it with the body of the override.
        assert.strictEqual(typed('xunit', 'Xunit', '[Theory]\n        [InlineData(1)]', '        public override void Value(int value) { }\n'), '1+ Value:runs');
    });

    it('C#: a base is the class its name denotes where it is written', () => {
        const files = {
            'App.Tests.csproj': PROJ('NUnit'),
            'Other.cs': 'using NUnit.Framework;\n\nnamespace P.Other\n{\n    public abstract class Random\n    {\n        [Test]\n        public void Inherited() { }\n    }\n}\n',
            'Supports.cs': 'using NUnit.Framework;\n\nnamespace P.A\n{\n    public abstract class Support\n    {\n        [Test]\n        public void FromA() { }\n    }\n}\nnamespace P.B\n{\n    public abstract class Support\n    {\n        [Test]\n        public void FromB() { }\n    }\n}\n',
        };
        const under = (usings, base, inside = '') => shown(answerFor({ ...files, 'Child.cs': `${usings}\nnamespace P.Tests\n{\n${inside}    public class Child : ${base}\n    {\n    }\n}\n` }, 'Child.cs'), false);
        // System's Random: the project's class of that name in a namespace the file does not use is not it.
        assert.strictEqual(under('using System;\n', 'Random'), '0+ ');
        assert.strictEqual(under('using P.Other;\n', 'Random'), '1 Inherited:runs');
        assert.strictEqual(under('using P.A;\n', 'Support'), '1 FromA:runs');
        assert.strictEqual(under('', 'Support', '    using P.B;\n\n'), '1 FromB:runs');
        assert.strictEqual(under('', 'P.B.Support'), '1 FromB:runs');
        assert.strictEqual(under('using Helper = P.A.Support;\n', 'Helper'), '1 FromA:runs');
        assert.strictEqual(under('using P.A;\nusing P.B;\n', 'Support'), '0+ ');
    });
});

describe('test units: what a method\'s modifiers do to its mark is each framework\'s rule', () => {
    const stateOf = unit => unit.skipped ? 'skipped' : unit.conditional ? 'conditional' : 'runs';
    const POM = '<project><modelVersion>4.0.0</modelVersion><groupId>com.x</groupId><artifactId>m</artifactId><version>1</version></project>\n';
    const J = 'src/test/java/';
    const shown = found => `${found.facts.tests}${found.facts.moreTests ? '+' : ''} ${found.units.map(unit =>
        `${unit.label.split(' > ').pop()}:${stateOf(unit)}${unit.inheritedFrom ? `@${unit.inheritedFrom.split('/').pop()}` : ''}`).join(' ')}`;
    const java = (files, name) => shown(answerFor({
        'pom.xml': POM, ...Object.fromEntries(Object.entries(files).map(([file, text]) => [`${J}${file}`, text])),
    }, `${J}${name}`));
    const modifiers = pkg => `package com.x;\n\nimport ${pkg}.Test;\n\npublic class ModifiersTest {\n    @Test\n    private void privateCase() { }\n\n    @Test\n    public static void staticCase() { }\n\n    @Test\n    void packageCase() { }\n\n    @Test\n    protected void protectedCase() { }\n\n    @Test\n    public void publicCase() { }\n}\n`;
    const base = pkg => `package com.x;\n\nimport ${pkg}.Test;\n\npublic abstract class Base {\n    @Test\n    private void hidden() { }\n\n    @Test\n    public static void fixed() { }\n\n    @Test\n    public void open() { }\n}\n`;
    const far = pkg => `package com.a;\n\nimport ${pkg}.Test;\n\npublic abstract class Far {\n    @Test\n    void distant() { }\n}\n`;
    const sameNames = 'package com.x;\n\npublic class ChildTest extends Base {\n    public void hidden() { }\n\n    public static void fixed() { }\n\n    public void open() { }\n}\n';
    const farChild = body => `package com.x;\n\nimport com.a.Far;\n\npublic class ChildTest extends Far {\n${body}}\n`;

    it('TestNG runs a marked method of any visibility and a static one', () => {
        const pkg = 'org.testng.annotations';
        assert.strictEqual(java({ 'com/x/ModifiersTest.java': modifiers(pkg) }, 'com/x/ModifiersTest.java'),
            '5 privateCase:runs staticCase:runs packageCase:runs protectedCase:runs publicCase:runs');
        // The mark on a class: its public methods, a static one too; a method with a mark of its own whatever it is.
        assert.strictEqual(java({ 'com/x/ClassLevelTest.java': `package com.x;\n\nimport ${pkg}.Test;\n\n@Test\npublic class ClassLevelTest {\n    public void publicCase() { }\n\n    public static void staticCase() { }\n\n    void packageCase() { }\n\n    private void privateCase() { }\n\n    @Test\n    private void markedPrivate() { }\n}\n` },
        'com/x/ClassLevelTest.java'), '3 publicCase:runs staticCase:runs markedPrivate:runs');
    });

    it('TestNG lets a deriving class replace a test only where the language lets it override the method', () => {
        const pkg = 'org.testng.annotations';
        // A private and a static test keep their bodies; the public one takes the class's.
        assert.strictEqual(java({ 'com/x/Base.java': base(pkg), 'com/x/ChildTest.java': sameNames }, 'com/x/ChildTest.java'),
            '3 fixed:runs@Base.java:10 hidden:runs@Base.java:7 open:runs');
        assert.strictEqual(java({ 'com/x/Base.java': base(pkg), 'com/x/ChildTest.java': 'package com.x;\n\npublic class ChildTest extends Base {\n}\n' }, 'com/x/ChildTest.java'),
            '3 fixed:runs@Base.java:10 hidden:runs@Base.java:7 open:runs@Base.java:13');
        // A marked method of the class under the private test's signature is the class's test of that signature (measured: the base's does not run there).
        assert.strictEqual(java({ 'com/x/Base.java': base(pkg), 'com/x/ChildTest.java': `package com.x;\n\nimport ${pkg}.Test;\n\npublic class ChildTest extends Base {\n    @Test\n    public void hidden() { }\n}\n` }, 'com/x/ChildTest.java'),
            '3 fixed:runs@Base.java:10 open:runs@Base.java:13 hidden:runs');
        // A test without a visibility is replaced from its own package only.
        assert.strictEqual(java({ 'com/a/Far.java': far(pkg), 'com/x/ChildTest.java': farChild('    void distant() { }\n') }, 'com/x/ChildTest.java'),
            '1 distant:runs@Far.java:7');
        assert.strictEqual(java({ 'com/a/Far.java': far(pkg), 'com/a/NearTest.java': 'package com.a;\n\npublic class NearTest extends Far {\n    void distant() { }\n}\n' }, 'com/a/NearTest.java'),
            '1 distant:runs');
    });

    it('JUnit 5 runs neither a private nor a static method, and runs the others', () => {
        const pkg = 'org.junit.jupiter.api';
        assert.strictEqual(java({ 'com/x/ModifiersTest.java': modifiers(pkg) }, 'com/x/ModifiersTest.java'),
            '3 packageCase:runs protectedCase:runs publicCase:runs');
        assert.strictEqual(java({ 'com/x/Base.java': base(pkg), 'com/x/ChildTest.java': 'package com.x;\n\npublic class ChildTest extends Base {\n}\n' }, 'com/x/ChildTest.java'),
            '1 open:runs@Base.java:13');
    });

    it('what a marked method takes and gives back: each framework\'s rule', () => {
        const shapes = pkg => `package com.x;\n\nimport ${pkg}.Test;\n\npublic class ShapesTest {\n    @Test\n    public void withParameter(int value) { }\n\n    @Test\n    public int withResult() { return 1; }\n\n    @Test\n    public void plain() { }\n}\n`;
        // JUnit 5: a result makes it no test; a parameter needs something that supplies it.
        assert.strictEqual(java({ 'com/x/ShapesTest.java': shapes('org.junit.jupiter.api') }, 'com/x/ShapesTest.java'), '2 withParameter:conditional plain:runs');
        // TestNG: parameters come from a data provider or the suite, a result runs where the suite allows it.
        assert.strictEqual(java({ 'com/x/ShapesTest.java': shapes('org.testng.annotations') }, 'com/x/ShapesTest.java'),
            '3 withParameter:conditional withResult:conditional plain:runs');
        // JUnit 4 refuses the class for either.
        assert.strictEqual(java({ 'com/x/ShapesTest.java': shapes('org.junit') }, 'com/x/ShapesTest.java'), '0 plain:skipped');
        // JUnit 3 takes a public method named test with no parameter and no result.
        assert.strictEqual(java({ 'com/x/LegacyTest.java': 'package com.x;\n\nimport junit.framework.TestCase;\n\npublic class LegacyTest extends TestCase {\n    public void testPlain() { }\n\n    public void testWithParameter(int value) { }\n\n    public int testWithResult() { return 1; }\n}\n' },
        'com/x/LegacyTest.java'), '1 testPlain:runs');
    });

    it('JUnit 4 refusal uses the runner inherited through intermediate classes (fix #497)', () => {
        const base = 'package com.x;\nimport org.junit.Test;\npublic abstract class Base {\n @Test public int invalid() { return 1; }\n @Test public void works() { }\n}\n';
        const manifest = '<project><modelVersion>4.0.0</modelVersion><groupId>com.x</groupId><artifactId>m</artifactId><version>1</version></project>\n';
        for (const where of ['middle', 'leaf', 'none', 'unread']) {
            const files = {
                'pom.xml': manifest,
                'src/test/java/com/x/Base.java': base.replace('class Base {', where === 'unread' ? 'class Base extends outside.Parent {' : 'class Base {'),
                'src/test/java/com/x/Middle.java': 'package com.x;\n' + (where === 'middle' ? '@org.junit.runner.RunWith(OtherRunner.class)\n' : '') + 'public abstract class Middle extends Base {}\n',
                'src/test/java/com/x/LeafTest.java': 'package com.x;\nimport org.junit.Test;\n' + (where === 'leaf' ? '@org.junit.runner.RunWith(OtherRunner.class)\n' : '') + 'public class LeafTest extends Middle {\n @Test public void own() { }\n}\n',
            };
            const dir = projectOf(files);
            try {
                const answer = rowsOf(idx(dir), 'src/test/java/com/x/LeafTest.java');
                const units = answer.units.filter(unit => unit.kind === 'test');
                if (where === 'none') {
                    assert.strictEqual(answer.facts.tests, 0);
                    assert.ok(units.every(unit => unit.skipped));
                } else {
                    assert.ok(units.length >= 2, where);
                    assert.ok(units.every(unit => !unit.skipped), where);
                    assert.ok(units.every(unit => unit.conditional), where);
                }
            } finally {
                rm(dir);
            }
        }
    });

    it('JUnit 4 refuses a class for one marked method that is not public or is static: none of its tests runs', () => {
        const pkg = 'org.junit';
        const one = modifier => `package com.x;\n\nimport org.junit.Test;\n\npublic class OneTest {\n    @Test\n    ${modifier} void odd() { }\n\n    @Test\n    public void publicCase() { }\n}\n`;
        assert.strictEqual(java({ 'com/x/OneTest.java': one('public') }, 'com/x/OneTest.java'), '2 odd:runs publicCase:runs');
        for (const modifier of ['private', 'protected', '', 'public static']) {
            assert.strictEqual(java({ 'com/x/OneTest.java': one(modifier) }, 'com/x/OneTest.java'), '0 publicCase:skipped', modifier);
        }
        // The class that derives from one, and its own tests with the inherited ones.
        assert.strictEqual(java({ 'com/x/Base.java': base(pkg), 'com/x/ChildTest.java': 'package com.x;\n\nimport org.junit.Test;\n\npublic class ChildTest extends Base {\n    @Test\n    public void own() { }\n}\n' }, 'com/x/ChildTest.java'),
            '0 open:skipped@Base.java:13 own:skipped');
        // Another runner named on the class has its own rules: not read.
        assert.strictEqual(java({ 'com/x/OneTest.java': one('private').replace('public class OneTest', '@org.junit.runner.RunWith(Other.class)\npublic class OneTest') }, 'com/x/OneTest.java'),
            '1+ publicCase:conditional');
        // A runner that takes parameters: the method is a test of its, as it was before the class could be refused.
        const injected = 'package com.x;\n\nimport org.junit.Test;\nimport org.junit.runner.RunWith;\n\n@RunWith(Injector.class)\npublic class InjectedTest {\n    @Test\n    public void given(int value) { }\n\n    @Test\n    public void plain() { }\n}\n';
        assert.strictEqual(java({ 'com/x/InjectedTest.java': injected }, 'com/x/InjectedTest.java'), '2+ given:conditional plain:conditional');
        // The runner is inherited from a class of the project.
        const runnerBase = 'package com.x;\n\nimport org.junit.runner.RunWith;\n\n@RunWith(Injector.class)\npublic abstract class RunnerBase {\n}\n';
        const below = base => `package com.x;\n\nimport org.junit.Test;\n\npublic class BelowTest extends ${base} {\n    @Test\n    public void given(int value) { }\n\n    @Test\n    public void plain() { }\n}\n`;
        assert.strictEqual(java({ 'com/x/RunnerBase.java': runnerBase, 'com/x/BelowTest.java': below('RunnerBase') }, 'com/x/BelowTest.java'),
            '2 given:conditional plain:runs');
        // A base that is not read may name one: the class may be refused or not.
        assert.strictEqual(java({ 'com/x/BelowTest.java': below('org.lib.Outside') }, 'com/x/BelowTest.java'), '2+ given:conditional plain:conditional');
        // A class that names a runner over a base JUnit 4 would refuse.
        assert.strictEqual(java({ 'com/x/Base.java': base(pkg), 'com/x/ChildTest.java': 'package com.x;\n\nimport org.junit.Test;\nimport org.junit.runner.RunWith;\n\n@RunWith(Injector.class)\npublic class ChildTest extends Base {\n    @Test\n    public void own() { }\n}\n' }, 'com/x/ChildTest.java'),
            '2+ open:conditional@Base.java:13 own:conditional');
    });

    const PROJ = name => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="${name}" Version="1.0.0" /></ItemGroup></Project>\n`;
    const cs = (framework, using, attribute, mark = '') => shown(answerFor({
        'App.Tests.csproj': PROJ(framework),
        'Tests.cs': `using ${using};\n\nnamespace P.Tests\n{\n    ${mark}public class ModifiersTests\n    {\n        [${attribute}]\n        private void PrivateCase() { }\n\n        [${attribute}]\n        public static void StaticCase() { }\n\n        [${attribute}]\n        public void PublicCase() { }\n    }\n\n    ${mark}public abstract class Base\n    {\n        [${attribute}]\n        public static void Fixed() { }\n\n        [${attribute}]\n        public void Open() { }\n    }\n\n    ${mark}public class Child : Base\n    {\n    }\n}\n`,
    }, 'Tests.cs'));

    it('a marked method under the name of an inherited test: an override is the test, one that hides it is another', () => {
        const body = (using, attribute, mark = '') => answerFor({
            'App.Tests.csproj': PROJ(using === 'NUnit.Framework' ? 'NUnit' : 'MSTest.TestFramework'),
            'Tests.cs': `using ${using};\n\nnamespace P.Tests\n{\n    ${mark}public abstract class Base\n    {\n        [${attribute}]\n        public virtual void Open() { }\n    }\n\n    ${mark}public class Hides : Base\n    {\n        [${attribute}]\n        public new void Open() { }\n    }\n\n    ${mark}public class Overrides : Base\n    {\n        [${attribute}]\n        public override void Open() { }\n    }\n}\n`,
        }, 'Tests.cs');
        const rows = found => found.units.map(unit => `${unit.label}:${stateOf(unit)}${unit.inheritedFrom ? `@${unit.inheritedFrom}` : ''}${unit.selector ? '' : `:${unit.selectorWithheld}`}`).join(' ');
        // NUnit runs both under the class that hides: two tests of one name, no command for either.
        assert.strictEqual(rows(body('NUnit.Framework', 'Test')),
            'Hides > Open:runs@Tests.cs:8:name-not-unique Hides > Open:runs:name-not-unique Overrides > Open:runs');
        // MSTest reports the inherited one again with the hiding method's body: a test that runs only sometimes.
        const mstest = body('Microsoft.VisualStudio.TestTools.UnitTesting', 'TestMethod', '[TestClass]\n    ');
        assert.strictEqual(rows(mstest),
            'Hides > Open:conditional@Tests.cs:16:reported-again Hides > Open:runs:name-not-unique Overrides > Open:runs');
        assert.deepStrictEqual([mstest.facts.tests, !!mstest.facts.moreTests], [3, false]);
    });

    it('a static test: xUnit runs it and lets a deriving class inherit it, NUnit runs it in its own class, MSTest does not run it', () => {
        assert.strictEqual(cs('xunit', 'Xunit', 'Fact'), '5 PrivateCase:runs StaticCase:runs PublicCase:runs Fixed:runs@Tests.cs:20 Open:runs@Tests.cs:23');
        assert.strictEqual(cs('NUnit', 'NUnit.Framework', 'Test'), '3 StaticCase:runs PublicCase:runs Open:runs@Tests.cs:23');
        assert.strictEqual(cs('MSTest.TestFramework', 'Microsoft.VisualStudio.TestTools.UnitTesting', 'TestMethod', '[TestClass]\n    '),
            '2 PublicCase:runs Open:runs@Tests.cs:25');
    });
});

describe('test units: the gate that spares reading a file never changes an answer', () => {
    it('on every matrix case the lines a test executes are the same with the gate and without it', () => {
        for (const testCase of CASES) {
            const dir = projectOf(Object.fromEntries(Object.entries(testCase.files).map(([name, content]) => [name, materialize(name, content)])));
            try {
                const index = idx(dir);
                index._beginOp();
                try {
                    const gated = createTestModel(index);
                    const read = createTestModel(index, { ungated: true });
                    for (const [filePath, entry] of index.files) {
                        assert.deepStrictEqual(gated.testRangesOf(filePath), read.testRangesOf(filePath), `${testCase.id} ${entry.relativePath}`);
                    }
                } finally {
                    index._endOp();
                }
            } finally {
                rm(dir);
            }
        }
    });
});

describe('test units: what a test executes is test code whatever its file is called', () => {
    const PROJ = '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="NUnit" Version="1.0.0" /></ItemGroup></Project>\n';
    const APP = 'namespace P.Tests\n{\n    public static class App\n    {\n        public static void Target() { }\n    }\n}\n';
    const answers = (files, name = 'Target') => {
        const dir = projectOf(files);
        try {
            const index = idx(dir);
            const affected = index.affectedTests(name, { depth: 2 });
            const direct = index.tests(name, {});
            const held = rows => (rows || []).filter(file => (file.units || []).some(unit => unit.kind === 'test'))
                .map(file => `${file.file}:${file.units.filter(unit => unit.kind === 'test').map(unit => unit.name).join(',')}`);
            return { affected: held(affected.testFiles), tests: affected.summary.totalTests, commands: affected.commands.length, direct: held(direct) };
        } finally {
            rm(dir);
        }
    };
    const csBase = attribute => `using NUnit.Framework;\n\nnamespace P.Tests\n{\n    public abstract class Base\n    {\n        ${attribute}\n        public void Works${attribute.includes('TestCase') ? '(int value)' : '()'}\n        {\n            App.Target();\n        }\n    }\n}\n`;
    const leaf = 'namespace P.Tests\n{\n    public class Leaf : Base\n    {\n    }\n}\n';

    it('the body of a test a class inherits, in a base class of a file with any name', () => {
        for (const attribute of ['[Test]', '[TestCase(1)]']) {
            for (const [baseFile, leafFile] of [['Base.cs', 'LeafTests.cs'], ['Base.cs', 'Leaf.cs'], ['BaseTests.cs', 'LeafTests.cs']]) {
                assert.deepStrictEqual(answers({ 'App.Tests.csproj': PROJ, 'App.cs': APP, [baseFile]: csBase(attribute), [leafFile]: leaf }),
                    { affected: [`${leafFile}:Works`], tests: 1, commands: 1, direct: [`${leafFile}:Works`] }, `${attribute} ${baseFile} ${leafFile}`);
            }
        }
        // pytest: the class of a module its naming rule does not collect, inherited by one it does.
        const base = 'from app import target\n\nclass Base:\n    def test_works(self):\n        target()\n';
        for (const module of ['base', 'test_base']) {
            assert.deepStrictEqual(answers({
                'pytest.ini': '[pytest]\n', 'app.py': 'def target():\n    pass\n', [`${module}.py`]: base,
                'test_child.py': `from ${module} import Base\n\nclass TestChild(Base):\n    pass\n`,
            }, 'target'), { affected: ['test_child.py:test_works'], tests: 1, commands: 1, direct: ['test_child.py:test_works'] }, module);
        }
        // A function of a plain module another module imports under a test's name.
        assert.deepStrictEqual(answers({
            'pytest.ini': '[pytest]\n', 'app.py': 'def target():\n    pass\n',
            'helpers.py': 'from app import target\n\ndef check_it():\n    target()\n', 'test_named.py': 'from helpers import check_it as test_it\n',
        }, 'target'), { affected: ['test_named.py:test_it'], tests: 1, commands: 1, direct: ['test_named.py:test_it'] });
    });

    it('a reference-only test is found by its executed lines, whatever the file is called (fix #497)', () => {
        for (const file of ['checks.py', 'tests/test_client.py']) {
            const dir = projectOf({
                'pytest.ini': '[pytest]\npython_files = checks.py test_*.py\n',
                'client.py': 'class Client:\n    @property\n    def cookies(self):\n        return {}\n',
                [file]: 'from client import Client\n\ndef test_reads():\n    client = Client()\n    assert client.cookies == {}\n',
                'production.py': 'from client import Client\n\ndef use():\n    return Client().cookies\n',
            });
            try {
                const index = idx(dir);
                const found = index.tests('cookies', {});
                assert.deepStrictEqual(found.map(row => row.file), [file]);
                if (file === 'checks.py') {
                    // The read's receiver type is not resolved here: the row
                    // is found and names the test that holds it, but an
                    // unverified row links no test and gets no command
                    // (fix #507).
                    assert.deepStrictEqual(found[0].matches.map(match => `${match.matchType}:${match.test}`),
                        ['unverified-reference:test_reads']);
                    assert.strictEqual(found[0].run, undefined);
                } else {
                    assert.deepStrictEqual(found.map(row => `${row.file}:${row.tests}`), [`${file}:1`]);
                    assert.ok(found[0].units[0].selector);
                }
                assert.deepStrictEqual(index.tests('cookies', { exclude: file }), []);
                assert.deepStrictEqual(index.tests('cookies', {}), found);
            } finally {
                rm(dir);
            }
        }
        for (const file of ['Fixture.cs', 'FixtureTests.cs']) {
            const dir = projectOf({
                'App.Tests.csproj': PROJ,
                'Types.cs': 'namespace P { public class Outer { public class Inner {} } }\n',
                [file]: 'using NUnit.Framework;\nnamespace P {\npublic class Fixture {\n [Test]\n public void Reads() {\n  Outer.Inner value = null;\n  Assert.IsNull(value);\n }\n}\n}\n',
                'Production.cs': 'namespace P { public class Production { public Outer.Inner Value; } }\n',
            });
            try {
                const index = idx(dir);
                const found = index.tests('Inner', {});
                assert.deepStrictEqual(found.map(row => `${row.file}:${row.tests}`), [`${file}:1`]);
                assert.ok(found[0].units[0].selector);
                assert.deepStrictEqual(index.tests('Inner', { exclude: file }), []);
            } finally {
                rm(dir);
            }
        }
    });

    it('a test of its own in a file with any name, and only the code a test executes', () => {
        const fixture = 'using NUnit.Framework;\n\nnamespace P.Tests\n{\n    public class Fixture\n    {\n        [Test]\n        public void Direct()\n        {\n            App.Target();\n        }\n    }\n}\n';
        assert.deepStrictEqual(answers({ 'App.Tests.csproj': PROJ, 'App.cs': APP, 'Fixture.cs': fixture }),
            { affected: ['Fixture.cs:Direct'], tests: 1, commands: 1, direct: ['Fixture.cs:Direct'] });
        // A module pytest's configuration collects under another name.
        assert.deepStrictEqual(answers({
            'pytest.ini': '[pytest]\npython_files = checks.py\n', 'app.py': 'def target():\n    pass\n',
            'checks.py': 'from app import target\n\ndef test_direct():\n    target()\n',
        }, 'target'), { affected: ['checks.py:test_direct'], tests: 1, commands: 1, direct: ['checks.py:test_direct'] });
        // Code no test executes stays what it was: a caller in a plain file is no test.
        assert.deepStrictEqual(answers({
            'App.Tests.csproj': PROJ, 'App.cs': APP,
            'Service.cs': 'namespace P.Tests\n{\n    public class Service\n    {\n        public void Run()\n        {\n            App.Target();\n        }\n    }\n}\n',
        }), { affected: [], tests: 0, commands: 0, direct: [] });
        assert.deepStrictEqual(answers({
            'pytest.ini': '[pytest]\n', 'app.py': 'def target():\n    pass\n',
            'plain.py': 'from app import target\n\ndef test_looks_like_one():\n    target()\n',
        }, 'target'), { affected: [], tests: 0, commands: 0, direct: [] });
    });
});

describe('test units: a JavaScript declaration exists as often as its statement runs', () => {
    const stateOf = unit => unit.skipped ? 'skipped' : unit.conditional ? 'conditional' : 'runs';
    const node = source => {
        const found = answerFor({ ...NODE, 'test/a.test.js': `${NODE_HEAD}const never = process.env.X;\n${source}` }, 'test/a.test.js');
        return `${found.facts.tests}${found.facts.moreTests ? '+' : ''} ${found.units.map(unit => `${unit.label}:${stateOf(unit)}`).join(' ')}`;
    };
    const t = name => `test('${name}', () => {});`;

    it('a branch, a handler and the right side of a condition run only sometimes', () => {
        assert.strictEqual(node(`if (never) { ${t('a')} } else { ${t('b')} }\n${t('c')}\n`), '3 a:conditional b:conditional c:runs');
        assert.strictEqual(node(`never && ${t('a')}\nnever || ${t('b')}\nnever ?? ${t('c')}\nnever ? ${t('d').slice(0, -1)} : ${t('e')}\n`),
            '5 a:conditional b:conditional c:conditional d:conditional e:conditional');
        assert.strictEqual(node(`switch (never) {\n    case 'x': ${t('a')} break;\n    default: ${t('b')}\n}\n`), '2 a:conditional b:conditional');
        assert.strictEqual(node(`try { ${t('a')} } catch (e) { ${t('b')} } finally { ${t('c')} }\n{ ${t('d')} }\n`),
            '4 a:runs b:conditional c:runs d:runs');
    });

    it('a loop makes several tests of one declaration, or none', () => {
        // Over a list written out that holds something, the body runs.
        assert.strictEqual(node(`for (const n of [1, 2]) { ${t('a')} }\n${t('b')}\n`), '2+ a:runs b:runs');
        assert.strictEqual(node(`const rows = [1, 2];\nfor (const n of rows) { ${t('a')} }\nfor (const n of []) { ${t('b')} }\nfor (const n of never) { ${t('c')} }\nfor (const k in { a: 1 }) { ${t('d')} }\n`),
            '4+ a:runs b:conditional c:conditional d:conditional');
        assert.strictEqual(node(`for (let i = 0; i < 2; i++) { ${t('a')} }\nlet n = 0;\nwhile (n++ < 2) { ${t('b')} }\ndo { ${t('c')} } while (false);\n`),
            '3+ a:conditional b:conditional c:runs');
        // The tests of a suite declared in a loop.
        assert.strictEqual(node(`const { describe } = require('node:test');\nfor (const n of [1, 2]) {\n    describe('s', () => { ${t('a')} });\n}\n`), '1+ s > a:runs');
    });

    it('what stands after a statement that may leave its function runs only sometimes', () => {
        assert.strictEqual(node(`const { describe } = require('node:test');\ndescribe('s', () => {\n    ${t('a')}\n    if (never) return;\n    ${t('b')}\n});\n${t('c')}\n`),
            '3 s > a:runs s > b:conditional c:runs');
        assert.strictEqual(node(`${t('a')}\nif (never) throw new Error('x');\n${t('b')}\n`), '2 a:runs b:conditional');
        assert.strictEqual(node(`${t('a')}\nif (never) process.exit(0);\n${t('b')}\n`), '2 a:runs b:conditional');
        // A return inside a function written among the statements is that function's.
        assert.strictEqual(node(`const pick = () => { if (never) return 1; return 2; };\n${t('a')}\n`), '1 a:runs');
    });

    it('a table of cases is read where it is written out', () => {
        const jest = source => {
            const found = answerFor({ 'package.json': '{ "name": "x", "scripts": { "test": "jest" }, "devDependencies": { "jest": "*" } }\n', 'test/a.test.js': source }, 'test/a.test.js');
            return found.units.map(unit => `${unit.label}:${stateOf(unit)}`).join(' ');
        };
        assert.strictEqual(jest("const two = [1, 2];\nconst none = [];\nfunction rows() { return [1]; }\ntest.each([1, 2])('a %i', () => {});\ntest.each(two)('b %i', () => {});\ntest.each(rows())('c %i', () => {});\ntest.each`\n  n\n  ${1}\n`('d $n', () => {});\ntest.each([...two])('e %i', () => {});\ntest('plain', () => {});\n"),
            'a %i:runs b %i:runs c %i:conditional d $n:runs e %i:runs plain:runs');
        // jest refuses a file that gives a table no row: none of its tests runs for certain.
        assert.strictEqual(jest("test.each([])('a %i', () => {});\ntest('plain', () => {});\n"), 'a %i:skipped plain:conditional');
        assert.strictEqual(jest("const none = [];\ndescribe.each(none)('s %i', () => {\n    test('inside', () => {});\n});\ntest('plain', () => {});\n"),
            's %i > inside:skipped plain:conditional');
        const vitest = answerFor({
            'package.json': '{ "name": "x", "type": "module", "devDependencies": { "vitest": "*" } }\n',
            'test/a.test.js': "import { test } from 'vitest';\ntest.each([])('a %i', () => {});\ntest('plain', () => {});\n",
        }, 'test/a.test.js');
        assert.strictEqual(vitest.units.map(unit => `${unit.label}:${stateOf(unit)}`).join(' '), 'a %i:skipped plain:runs');
    });
});

describe('test units: a Rust attribute that is a macro rewrites the test', () => {
    it('what it makes is not read: the test runs only sometimes and the count is a lower bound', () => {
        const found = answerFor({
            'Cargo.toml': '[package]\nname = "x"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': '#[cfg(test)]\nmod tests {\n    #[twice]\n    #[test]\n    fn doubled() {}\n\n    #[tokio::test]\n    async fn waits() {}\n\n    #[test]\n    #[should_panic]\n    fn plain() {}\n}\n',
        }, 'src/lib.rs');
        assert.deepStrictEqual([found.facts.tests, !!found.facts.moreTests], [3, true]);
        assert.deepStrictEqual(found.units.map(unit => `${unit.label}:${unit.conditional ? 'conditional' : 'runs'}`),
            ['tests > doubled:conditional', 'tests > waits:runs', 'tests > plain:runs']);
    });
});

describe('test units: the judge holds a weaker claim to what it says', () => {
    const unit = (line, more = {}) => ({
        id: `a.test.js::t${line}`, file: 'a.test.js', line, startLine: line, endLine: line,
        selector: null, conditional: false, skipped: false, inherited: false, ...more,
    });
    const file = (tests, more = false) => [{ file: 'a.test.js', role: 'tests', run: 'run a.test.js', tests, more }];
    const kinds = (testCase, answer, ran, counts) => judgeWholeRun(testCase, answer, ran, counts).problems.map(problem => problem.kind);

    it('a test that runs only sometimes is still one test: a body that runs twice is a count that is not exact', () => {
        const conditional = { units: [unit(3, { conditional: true })], files: file(1) };
        assert.deepStrictEqual(kinds({ sometimes: ['a.test.js::t3'] }, conditional, ['a.test.js:3'], { 'a.test.js:3': 2 }), ['INEXACT-COUNT', 'REPEATED']);
        assert.deepStrictEqual(kinds({ sometimes: ['a.test.js::t3'] }, conditional, ['a.test.js:3'], { 'a.test.js:3': 1 }), []);
        const several = { units: [unit(3, { conditional: true, generated: true })], files: file(1, true) };
        assert.deepStrictEqual(kinds({ sometimes: ['a.test.js::t3'], atLeast: ['a.test.js'] }, several, ['a.test.js:3'], { 'a.test.js:3': 2 }), []);
    });

    it('a case names a test only the order of a whole run executes by the mark as written', () => {
        const named = namedIdentities({
            files: { 'tests/test_a.py': 'def helper():\n    mark("tests/test_a.py::helper")\n' },
            onlyInWholeRun: ['tests/test_a.py::helper'],
        });
        assert.deepStrictEqual(named.onlyInWholeRun, ['tests/test_a.py:2']);
    });

    it('a case runs as on a developer machine: no marker of continuous integration reaches its runner', () => {
        // vitest refuses a focused test when it sees either marker, so a
        // runner that kept one would judge another claim than the engine makes.
        const host = { PATH: '/usr/bin', HOME: '/home/dev', UCN_TEST_TOOLS: '/opt/tools/bin', CI: 'true', GITHUB_ACTIONS: 'true' };
        assert.deepStrictEqual(runnerEnv({ NO_COLOR: '1' }, host), {
            PATH: ['/opt/tools/bin', '/usr/bin'].join(path.delimiter),
            HOME: '/home/dev', UCN_TEST_TOOLS: '/opt/tools/bin', NO_COLOR: '1',
        });
        assert.deepStrictEqual(host.CI, 'true', 'the host environment itself is left alone');
        const here = runnerEnv();
        assert.ok(!('CI' in here) && !('GITHUB_ACTIONS' in here));
    });

    it('fix #837: limits only the matrix Vitest pool, respecting either explicit bound', () => {
        const host = { PATH: '/usr/bin', CI: 'true' };
        assert.deepStrictEqual(runnerEnv({}, host, 'vitest'), {
            PATH: host.PATH, VITEST_MIN_FORKS: '1', VITEST_MAX_FORKS: '1',
            VITEST_MIN_THREADS: '1', VITEST_MAX_THREADS: '1',
        });
        assert.deepStrictEqual(runnerEnv({}, host, 'jest'), { PATH: host.PATH });
        const explicit = { VITEST_MIN_FORKS: '2', VITEST_MAX_THREADS: '4' };
        assert.deepStrictEqual(runnerEnv({ VITEST_MIN_FORKS: '2' },
            { ...host, VITEST_MAX_THREADS: '4' }, 'vitest'), { PATH: host.PATH, ...explicit });
        assert.deepStrictEqual(host, { PATH: '/usr/bin', CI: 'true' });
    });
});

describe('fix #503: test-link identity at the bounded frontier', () => {
    const fixtures = [
        {
            language: 'Python', file: 'library.py', leaf: 'leaf', frontier: 'main', real: 'tests/test_real.py', foreign: 'tests/test_foreign.py',
            files: {
                'library.py': 'def leaf():\n    return 1\n\ndef bridge():\n    return leaf()\n\ndef main():\n    return bridge()\n',
                'other.py': 'def main():\n    return 9\n',
                'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
                'tests/test_real.py': 'from library import main\n\ndef test_real():\n    assert main() == 1\n',
                'tests/test_foreign.py': 'import other\nfrom library import bridge\n\ndef test_foreign():\n    assert other.main() == 9\n',
            },
            alias: 'from library import main as launch\n\ndef test_real():\n    assert launch() == 1\n',
            callback: 'from library import main\n\ndef invoke(fn):\n    return fn()\n\ndef test_real():\n    assert invoke(main) == 1\n',
            retarget: text => text.replace('from library import main', 'from other import main'),
        },
        {
            language: 'JavaScript', file: 'library.js', leaf: 'leaf', frontier: 'main', real: 'test/real.test.js', foreign: 'test/foreign.test.js',
            files: {
                'library.js': 'export function leaf() { return 1; }\nexport function bridge() { return leaf(); }\nexport function main() { return bridge(); }\n',
                'other.js': 'export function main() { return 9; }\n',
                'package.json': '{"type":"module"}',
                'test/real.test.js': 'import test from "node:test";\nimport {main} from "../library.js";\ntest("real", () => { main(); });\n',
                'test/foreign.test.js': 'import test from "node:test";\nimport * as other from "../other.js";\nimport {bridge} from "../library.js";\ntest("foreign", () => { other.main(); });\n',
            },
            alias: 'import test from "node:test";\nimport {main as launch} from "../library.js";\ntest("real", () => { launch(); });\n',
            callback: 'import test from "node:test";\nimport {main} from "../library.js";\ntest("real", main);\n',
            retarget: text => text.replace('../library.js', '../other.js'),
        },
        {
            language: 'Go', file: 'library.go', leaf: 'Leaf', frontier: 'Dispatch', real: 'real_test.go', foreign: 'foreign_test.go',
            files: {
                'go.mod': 'module linkfixture\n\ngo 1.20\n',
                'library.go': 'package linkfixture\nfunc Leaf() int { return 1 }\nfunc Bridge() int { return Leaf() }\nfunc Dispatch() int { return Bridge() }\n',
                'foreign/foreign.go': 'package foreign\nfunc Dispatch() int { return 9 }\n',
                'real_test.go': 'package linkfixture\nimport "testing"\nfunc TestReal(t *testing.T) { if Dispatch() != 1 { t.Fatal("wrong") } }\n',
                'foreign_test.go': 'package linkfixture\nimport ("testing"; "linkfixture/foreign")\nfunc TestForeign(t *testing.T) { if foreign.Dispatch() != 9 { t.Fatal("wrong") } }\n',
            },
            callback: 'package linkfixture\nimport "testing"\nfunc TestReal(t *testing.T) { callback := Dispatch; if callback() != 1 { t.Fatal("wrong") } }\n',
            callbackInvocation: 'callback()',
            retarget: text => text.replace('import "testing"', 'import ("testing"; "linkfixture/foreign")').replace(':= Dispatch', ':= foreign.Dispatch').replace('if Dispatch()', 'if foreign.Dispatch()'),
        },
    ];
    for (const fixture of fixtures) for (const form of ['direct', 'alias', 'callback']) {
        if (form === 'alias' && !fixture.alias) continue;
        it(`${fixture.language} ${form}: exact sites, bounded depth, and actual index histories agree`, () => {
            const files = { ...fixture.files, [fixture.real]: fixture[form] || fixture.files[fixture.real] };
            const dir = tmp(files);
            try {
                const index = idx(dir);
                const query = (engine, reverse = false) => {
                    const answers = {};
                    for (const depth of reverse ? [3, 2, 1] : [1, 2, 3]) {
                        const result = engine.affectedTests(fixture.leaf, { file: fixture.file, depth });
                        answers[depth] = result;
                    }
                    answers.direct = engine.tests(fixture.frontier, { file: fixture.file, callsOnly: true });
                    return JSON.stringify(answers);
                };
                const initial = query(index);
                const rows = JSON.parse(initial);
                assert.deepStrictEqual(rows[1].testFiles.map(row => row.file), [], 'depth does not expand the production closure');
                for (const depth of [2, 3]) {
                    assert.deepStrictEqual(rows[depth].testFiles.map(row => row.file), [fixture.real]);
                    assert.ok(rows[depth].testFiles[0].units?.some(unit => unit.kind === 'test'));
                }
                const hasInvocation = form !== 'callback' || !!fixture.callbackInvocation;
                assert.deepStrictEqual(rows.direct.map(row => row.file), hasInvocation ? [fixture.real] : [],
                    'only a written invocation links an invocations-only query');
                if (form === 'callback') {
                    const links = rows[2].testFiles[0].matches.filter(match => match.referenceUse);
                    assert.ok(links.some(match => match.matchType === 'reference' && match.functionName === fixture.frontier));
                    if (fixture.callbackInvocation) {
                        const lines = fixture.callback.split('\n');
                        const tokens = rows.direct[0].matches.filter(match => match.matchType === 'call')
                            .map(match => lines[match.line - 1].slice(match.column, match.column + fixture.callbackInvocation.length));
                        assert.deepStrictEqual(tokens, [fixture.callbackInvocation]);
                    }
                }
                assert.strictEqual(query(index, true), initial, 'query order');
                index.saveCache();
                index.saveUsageCache();
                const { ProjectIndex } = require('../core/project');
                const loaded = new ProjectIndex(dir);
                assert.strictEqual(loaded.loadCache(), true);
                assert.strictEqual(query(loaded), initial, 'saved and loaded cache');
                fs.writeFileSync(path.join(dir, fixture.real), fixture.retarget(files[fixture.real]));
                index.build(null, { quiet: true });
                loaded.build(null, { quiet: true });
                const fresh = query(idx(dir));
                assert.strictEqual(query(index), fresh, 'live rebuild');
                assert.strictEqual(query(loaded), fresh, 'loaded rebuild');
                assert.deepStrictEqual(JSON.parse(fresh)[2].testFiles, [], 'retargeted import loses the old dependency');
                assert.deepStrictEqual(JSON.parse(fresh).direct, [], 'a foreign callback reference is not direct evidence');
            } finally { rm(dir); }
        });
    }
    it('reuses exact caller decisions across roots of one operation', () => {
        const fixture = fixtures[0];
        const dir = tmp(fixture.files);
        try {
            const index = idx(dir), callerCache = new Map(), model = createTestModel(index);
            const original = index.findCallers.bind(index);
            const calls = [];
            index.findCallers = (name, options) => { calls.push(options.targetDefinitions); return original(name, options); };
            index._beginOp();
            try {
                const first = index.affectedTests('leaf', { file: 'library.py', depth: 2, _callerCache: callerCache, _testModel: model });
                const count = calls.length;
                assert.ok(calls.every(defs => defs?.length === 1), 'every declaration is pinned');
                assert.deepStrictEqual(index.affectedTests('leaf', { file: 'library.py', depth: 2, _callerCache: callerCache, _testModel: model }), first);
                assert.strictEqual(calls.length, count, 'repeated roots do not repeat caller walks');
            } finally { index._endOp(); }
        } finally { rm(dir); }
    });
    it('find keeps production definitions ahead of tied test doubles, including a capped result', () => {
        const files = { 'zproduction.py': 'def locate_record():\n    return 1\n' };
        for (let n = 0; n < 6; n++) files[`tests/test_double_${n}.py`] = 'def locate_record():\n    return 1\n';
        const dir = tmp(files);
        try {
            const index = idx(dir);
            assert.strictEqual(index.find('locate_record')[0].relativePath, 'zproduction.py');
            assert.strictEqual(index.find('locate_record', { limit: 5 })[0].relativePath, 'zproduction.py');
        } finally { rm(dir); }
    });
});

describe('fix #503: mixed evidence in one test file', () => {
    it('keeps the possible test unit when a different unit in its file is confirmed', () => {
        const dir = tmp({
            'package.json': '{"type":"module"}',
            'library.js': 'export function target() { return 1; }\n',
            'test/library.test.js': 'import test from "node:test";\nimport {target} from "../library.js";\ntest("certain", () => { target(); });\ntest("possible", () => { unknown.target(); });\n',
        });
        try {
            const result = idx(dir).affectedTests('target', { file: 'library.js', depth: 1 });
            assert.deepStrictEqual(result.testFiles.flatMap(row => row.units || []).map(unit => unit.name), ['certain']);
            assert.deepStrictEqual(result.possiblyAffectedTests.flatMap(row => row.units || []).map(unit => unit.name), ['possible']);
            assert.ok(result.possiblyAffectedTests[0].matches.some(match => match.evidenceTier === 'unverified'));
            assert.strictEqual(result.summary.totalTests, 1);
        } finally { rm(dir); }
    });
});

describe('fix #503: exclusions belong to the selected declaration and site', () => {
    it('keeps a true callback beside a foreign callback on one line and both targets in an unpinned query', () => {
        const dir = tmp({
            'package.json': '{"type":"module"}',
            'library.js': 'export function target() { return 1; }\n',
            'other.js': 'export function target() { return 9; }\n',
            'test/mixed.test.js': 'import test from "node:test";\nimport {target} from "../library.js";\nimport * as foreign from "../other.js";\nfunction invoke(fn) { return fn(); }\ntest("mixed", () => { invoke(target); invoke(foreign.target); });\n',
            'test/foreign.test.js': 'import test from "node:test";\nimport {target} from "../other.js";\ntest("foreign", () => { target(); });\n',
        });
        try {
            const index = idx(dir);
            const pinned = index.tests('target', { file: 'library.js' });
            assert.deepStrictEqual(pinned.map(row => row.file), ['test/mixed.test.js']);
            assert.deepStrictEqual(pinned[0].units.map(unit => unit.name), ['mixed']);
            const references = pinned[0].matches.filter(match => match.referenceUse);
            assert.strictEqual(references.length, 1);
            assert.strictEqual(references[0].column, references[0].content.indexOf('target'));
            assert.deepStrictEqual(index.tests('target', { file: 'library.js', callsOnly: true }), []);
            assert.deepStrictEqual(index.tests('target', { callsOnly: true }).map(row => row.file), ['test/foreign.test.js']);
        } finally { rm(dir); }
    });
});

describe('fix #503 correction: physical declaration and test-site identity', () => {
    for (const methods of [false, true]) {
        it(`keeps distinct ${methods ? 'same-name methods' : 'functions'} declared on one line`, () => {
            const lib = methods
                ? 'export function leaf(){return 1;}\nexport class A { run(){return leaf();} } export class B { run(){return leaf();} }\n'
                : 'export function leaf(){return 1;}\nexport function first(){return leaf();} export function second(){return leaf();}\n';
            const dir = tmp({
                'package.json': '{"type":"module"}', 'lib.js': lib,
                'test/first.test.js': `import test from 'node:test';\nimport {${methods ? 'A' : 'first'}} from '../lib.js';\ntest('first',()=>${methods ? 'new A().run()' : 'first()'});\n`,
                'test/second.test.js': `import test from 'node:test';\nimport {${methods ? 'B' : 'second'}} from '../lib.js';\ntest('second',()=>${methods ? 'new B().run()' : 'second()'});\n`,
            });
            try {
                const index = idx(dir);
                for (const depth of [1, 2, 3]) {
                    assert.deepStrictEqual(index.affectedTests('leaf', { file: 'lib.js', depth }).testFiles.map(row => row.file),
                        ['test/first.test.js', 'test/second.test.js']);
                }
                const expected = JSON.stringify(index.affectedTests('leaf', { file: 'lib.js', depth: 2 }));
                index.saveCache(); index.saveUsageCache();
                const { ProjectIndex } = require('../core/project');
                const loaded = new ProjectIndex(dir);
                assert.strictEqual(loaded.loadCache(), true);
                assert.strictEqual(JSON.stringify(loaded.affectedTests('leaf', { file: 'lib.js', depth: 2 })), expected);
            } finally { rm(dir); }
        });
    }
    for (const reverse of [false, true]) {
        it(`selects the reached test on a shared line (${reverse ? 'target first' : 'target last'}) and its native selector fails`, () => {
            const cases = ["test('unrelated',()=>assert.equal(9,9));", "test('target',()=>assert.equal(leaf(),1));"];
            if (reverse) cases.reverse();
            const dir = tmp({
                'package.json': '{"type":"module"}', 'lib.js': 'export function leaf(){return 1;}\n',
                'test/shared.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {leaf} from '../lib.js';\n" + cases.join(' ') + '\n',
            });
            try {
                const index = idx(dir);
                const nativeEnv = { ...process.env };
                delete nativeEnv.NODE_TEST_CONTEXT;
                const direct = index.tests('leaf', { file: 'lib.js' });
                const affected = index.affectedTests('leaf', { file: 'lib.js', depth: 1 }).testFiles;
                for (const files of [direct, affected]) {
                    assert.deepStrictEqual(files.flatMap(row => row.units || []).map(unit => unit.name), ['target']);
                    const selector = files[0].units[0].selector;
                    assert.ok(selector);
                    execFileSync('/bin/sh', ['-c', selectorText(selector)], { cwd: dir, stdio: 'pipe', env: nativeEnv });
                    fs.writeFileSync(path.join(dir, 'lib.js'), 'export function leaf(){return 2;}\n');
                    assert.throws(() => execFileSync('/bin/sh', ['-c', selectorText(selector)], { cwd: dir, stdio: 'pipe', env: nativeEnv }),
                        error => error.status !== 0);
                    fs.writeFileSync(path.join(dir, 'lib.js'), 'export function leaf(){return 1;}\n');
                }
                const model = createTestModel(index), file = path.join(dir, 'test/shared.test.js');
                assert.strictEqual(model.unitAt(file, 4), null, 'a line alone cannot choose either sibling');
                const uncertain = linkFile(model, index, file, [{ line: 4 }]);
                assert.deepStrictEqual(uncertain.units, []);
                assert.ok(uncertain.moreTests, 'unknown source position withholds an exact unit');
            } finally { rm(dir); }
        });
    }
    it('retains two reached tests on one line and keeps an unrelated sibling out', () => {
        const dir = tmp({
            'package.json': '{"type":"module"}', 'lib.js': 'export function leaf(){return 1;}\n',
            'test/shared.test.js': "import test from 'node:test';\nimport {leaf} from '../lib.js';\ntest('first',()=>leaf()); test('unrelated',()=>9); test('second',()=>leaf());\n",
        });
        try {
            const index = idx(dir);
            for (const files of [index.tests('leaf', { file: 'lib.js' }), index.affectedTests('leaf', { file: 'lib.js', depth: 1 }).testFiles]) {
                assert.deepStrictEqual(files.flatMap(row => row.units || []).map(unit => unit.name), ['first', 'second']);
            }
        } finally { rm(dir); }
    });
    for (const fixture of [
        { name: 'Go', files: { 'go.mod': 'module positions\n\ngo 1.20\n', 'lib.go': 'package positions\nfunc leaf() int { return 1 }\n',
            'lib_test.go': 'package positions\nimport "testing"\nfunc TestTarget(t *testing.T) { leaf() }; func TestUnrelated(t *testing.T) {}\n' }, target: 'TestTarget', file: 'lib.go' },
        { name: 'Rust', files: { 'Cargo.toml': '[package]\nname="positions"\nversion="0.1.0"\nedition="2021"\n',
            'src/lib.rs': 'fn leaf() -> i32 { 1 }\n#[cfg(test)] mod tests { use super::*; #[test] fn target() { leaf(); } #[test] fn unrelated() {} }\n' }, target: 'target', file: 'src/lib.rs' },
        { name: 'Java', files: { 'Lib.java': 'class Lib { static int leaf() { return 1; } }\n',
            'LibTest.java': 'import org.junit.jupiter.api.Test;\nclass LibTest { @Test void target() { Lib.leaf(); } @Test void unrelated() {} }\n' }, target: 'target', file: 'Lib.java' },
        { name: 'C#', files: { 'Lib.cs': 'class Lib { public static int leaf() { return 1; } }\n',
            'LibTest.cs': 'using Xunit;\npublic class LibTest { [Fact] public void Target() { Lib.leaf(); } [Fact] public void Unrelated() {} }\n' }, target: 'Target', file: 'Lib.cs' },
    ]) {
        it(`${fixture.name}: shared-line units use the reached body`, () => {
            const dir = tmp(fixture.files);
            try {
                const index = idx(dir);
                for (const files of [index.tests('leaf', { file: fixture.file }), index.affectedTests('leaf', { file: fixture.file, depth: 1 }).testFiles]) {
                    assert.deepStrictEqual(files.flatMap(row => row.units || []).map(unit => unit.name), [fixture.target]);
                }
            } finally { rm(dir); }
        });
    }
});

describe('fix #503 correction: newly registered Rust tests', () => {
    it('check reviews the test and keeps an ordinary following addition ready', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="attribute_owner"\nversion="0.1.0"\n',
            'src/lib.rs': 'fn original() {}\n',
        });
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'base');
            fs.writeFileSync(path.join(dir, 'src/lib.rs'), 'fn original() {}\n#[test] fn registered() {}\nfn ordinary() {}\n');
            const result = execute(idx(dir), 'check', {});
            assert.ok(result.ok, result.error);
            const registered = result.result.changed.find(row => row.name === 'registered');
            const ordinary = result.result.changed.find(row => row.name === 'ordinary');
            assert.strictEqual(registered.verdict, 'review');
            assert.ok(registered.reasons.includes('registered'));
            assert.strictEqual(ordinary.verdict, 'ready');
        } finally { rm(dir); }
    });
});

describe('fix #503 correction: same-line callers are not self-recursion', () => {
    it('crosses between two declarations sharing a line without consuming the recursion edge', () => {
        const dir = tmp({
            'package.json': '{"type":"module"}',
            'lib.js': 'export function leaf(){return 1;}\nexport function first(){return second();} export function second(){return leaf();}\n',
            'test/first.test.js': "import test from 'node:test';\nimport {first} from '../lib.js';\ntest('first',()=>first());\n",
            'test/second.test.js': "import test from 'node:test';\nimport {second} from '../lib.js';\ntest('second',()=>second());\n",
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(index.affectedTests('leaf', { file: 'lib.js', depth: 1 }).testFiles.map(row => row.file), ['test/second.test.js']);
            const deeper = index.affectedTests('leaf', { file: 'lib.js', depth: 2 });
            assert.deepStrictEqual(deeper.testFiles.map(row => row.file), ['test/second.test.js', 'test/first.test.js']);
            assert.deepStrictEqual(deeper.testFiles.map(row => row.nearestLink.hops), [2, 3]);
            assert.strictEqual(deeper.treeAccount.recursiveEdges, 0);
        } finally { rm(dir); }
    });
});

describe('fix #562: rank test files by their nearest static link', () => {
    const calls = (...names) => [
        "import test from 'node:test';",
        `import {${names.join(', ')}} from '../lib.js';`,
        `test('uses the library', () => { ${names.map(name => name + '();').join(' ')} });`,
    ].join('\n');

    it('prefers direct links and specific callers over broad files, with no change to the selected tests', () => {
        const dir = tmp({
            'package.json': '{"type":"module"}',
            'lib.js': [
                'export function leaf() {}',
                'export function common() { leaf(); }',
                'export function popular() { leaf(); }',
                'export function specific() { leaf(); }',
            ].join('\n'),
            'test/a.test.js': calls('common', 'popular'),
            'test/b.test.js': calls('common'),
            'test/c.test.js': calls('popular'),
            'test/d.test.js': calls('specific'),
            'test/e.test.js': calls('leaf'),
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('leaf', { depth: 1 });
            assert.deepStrictEqual(result.testFiles.map(row => row.file),
                ['test/e.test.js', 'test/d.test.js', 'test/a.test.js', 'test/b.test.js', 'test/c.test.js']);
            assert.deepStrictEqual(result.testFiles[1].nearestLink, {
                hops: 2, unverifiedEdges: 0, via: { name: 'specific', file: 'lib.js', line: 4 }, linkedFiles: 1,
            });
            assert.strictEqual(result.testFiles[2].nearestLink.linkedFiles, 2);
            assert.strictEqual(result.summary.totalTests, 5);
            assert.deepStrictEqual(result, index.affectedTests('leaf', { depth: 1 }));
            assert.doesNotMatch(output.formatAffectedTests(result), /Only indirect/);
        } finally { rm(dir); }
    });

    it('uses the shorter path through a diamond even when the longer one was seen first', () => {
        const dir = tmp({
            'package.json': '{"type":"module"}',
            'lib.js': [
                'export function leaf() {}',
                'function middle() { leaf(); }',
                'function join() { middle(); leaf(); }',
                'export function caller() { join(); }',
            ].join('\n'),
            'test/x.test.js': calls('caller'),
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('leaf', { depth: 3 });
            assert.strictEqual(result.testFiles[0].nearestLink.hops, 3);
            // #570: a depth-two budget reaches caller via join directly.
            assert.deepStrictEqual(index.affectedTests('leaf', { depth: 2 }).testFiles, result.testFiles);
            assert.deepStrictEqual(index.affectedTests('leaf', { depth: 1 }).testFiles, []);
            const selected = index.affectedTests('leaf', { depth: 2, _testSitesOnly: true });
            assert.deepStrictEqual(selected.testFiles.map(row => row.file), ['test/x.test.js']);
            for (const surface of ['cli', 'mcp']) {
                const text = output.formatPublicText('tests', result, {}, { surface });
                assert.match(text, /3 hops via caller/);
                assert.match(text, /Only indirect links to leaf[\s\S]+\nRun:/);
            }
        } finally { rm(dir); }
    });

    it('fix #570: a deep unverified seed cannot cut off a shorter possible route', () => {
        const dir = tmp({
            'package.json': '{"type":"module"}',
            'lib.js': [
                'export class Root { save() {} }',
                'function step() { new Root().save(); }',
                'export class Second { write() { step(); } }',
                'function near(v) { v.save(); }',
                'function join(v) { near(v); v.write(); }',
                'export function caller(v) { join(v); }',
            ].join('\n'),
            'test/x.test.js': calls('caller'),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(index.affectedTests('save', { depth: 2 }).possiblyAffectedTests, []);
            const result = index.affectedTests('save', { depth: 3 });
            assert.deepStrictEqual(result.testFiles, []);
            assert.deepStrictEqual(result.possiblyAffectedTests.map(row => row.nearestLink), [{
                hops: 4, unverifiedEdges: 1, via: { name: 'caller', file: 'lib.js', line: 6 }, linkedFiles: 1,
            }]);
        } finally { rm(dir); }
    });

    it('propagates the better equal-length path to descendants without promoting a possible link', () => {
        const dir = tmp({
            'package.json': '{"type":"module"}',
            'lib.js': [
                'export class Service { save() {} }',
                'export class Writer { write(v) { v.save(); } }',
                'export function send(v) { v.save(); }',
                'export function shared(v) { v.write(v); send(v); }',
                'export function other(v) { v.write(v); }',
                'export function child(v) { shared(v); }',
                'export function many(v) { other(v); }',
            ].join('\n'),
            'test/a.test.js': calls('many'),
            'test/z.test.js': calls('child'),
            'test/dual.test.js': "import test from 'node:test';\nimport {Service} from '../lib.js';\n" +
                "test('dual', () => { new Service().save(); let v; v.save(); });",
        });
        try {
            const result = idx(dir).affectedTests('save', { depth: 3 });
            assert.deepStrictEqual(result.testFiles.map(row => row.file), ['test/dual.test.js']);
            assert.deepStrictEqual(result.possiblyAffectedTests.map(row =>
                [row.file, row.nearestLink.hops, row.nearestLink.unverifiedEdges]), [
                ['test/dual.test.js', 1, 1], ['test/z.test.js', 4, 1], ['test/a.test.js', 4, 2],
            ]);
            assert.deepStrictEqual(result.commands, ['node --test test/dual.test.js']);
            const text = output.formatAffectedTests(result);
            assert.match(text, /4 hops via child, 1 unverified/);
            assert.match(text, /test\/z\.test\.js[\s\S]+Functions: /);
        } finally { rm(dir); }
    });

    it('keeps possible test files ahead of a long frontier and recovers every linked name with all', () => {
        const names = Array.from({ length: 10 }, (_, i) => `caller${i}`);
        const dir = tmp({
            'package.json': '{"type":"module"}',
            'lib.js': ['export class Service { save() {} }',
                ...names.map(name => `export function ${name}(receiver) { receiver.save(); }`)].join('\n'),
            'test/x.test.js': calls(...names),
        });
        try {
            const result = idx(dir).affectedTests('save', { depth: 1 });
            assert.deepStrictEqual(result.possiblyAffectedTests[0].linkedFunctions, names);
            assert.strictEqual(result.testFiles.length, 0);
            const text = output.formatPublicText('tests', result, {}, { surface: 'mcp' });
            assert.match(text, /test\/x\.test\.js · 2 hops via caller0, 1 unverified \(\+9 other linked names\)/);
            assert.match(text, /Functions: caller0, .*\+2 more \(use all=true\)/);
            assert.doesNotMatch(text, /caller9/);
            const full = output.formatPublicText('tests', result, { all: true }, { surface: 'mcp' });
            assert.ok(full.includes(`(links: ${names.join(', ')})`));
            assert.ok(full.includes(`Functions: ${names.join(', ')}`));
        } finally { rm(dir); }
    });
});

describe('fix #568: rank inherited tests by the exact links their bodies execute', () => {
    it('combines inherited and local links without borrowing a sibling class’s calls', () => {
        const dir = tmp({
            'pytest.ini': '[pytest]\n',
            'lib.py': 'def leaf(): return 1\ndef bridge(): return leaf()\ndef other(): return leaf()\n',
            'tests/__init__.py': '',
            'tests/base.py': [
                'from lib import leaf, other',
                'class Cases:',
                '    def test_shared(self):',
                '        leaf()',
                '        leaf()',
                'class Other:',
                '    def test_other(self):',
                '        other()',
            ].join('\n'),
            'tests/test_mixed.py': [
                'from tests.base import Cases',
                'from lib import bridge',
                'class TestMixed(Cases):',
                '    def test_own(self):',
                '        bridge()',
            ].join('\n'),
            'tests/test_inherited.py': 'from tests.base import Other\nclass TestOther(Other):\n    pass\n',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('leaf', { depth: 2 });
            assert.deepStrictEqual(result.testFiles.map(row => row.file),
                ['tests/test_mixed.py', 'tests/test_inherited.py', 'tests/base.py']);
            const [mixed, inherited] = result.testFiles;
            assert.deepStrictEqual(mixed.linkedFunctions, ['bridge', 'leaf']);
            assert.deepStrictEqual(mixed.nearestLink, {
                hops: 1, unverifiedEdges: 0, via: { name: 'leaf', file: 'lib.py', line: 1 }, linkedFiles: 2,
            });
            assert.deepStrictEqual(mixed.matches.filter(match => match.matchType === 'inherited-test')
                .map(match => [match.line, match.name, match.functionName]), [[3, 'test_shared', 'leaf']]);
            assert.deepStrictEqual(mixed.matches.map(match => match.line), [2, 3, 4, 5]);
            assert.deepStrictEqual(inherited.linkedFunctions, ['other']);
            assert.deepStrictEqual(inherited.nearestLink, {
                hops: 2, unverifiedEdges: 0, via: { name: 'other', file: 'lib.py', line: 3 }, linkedFiles: 2,
            });
            assert.strictEqual(result.summary.totalTests, 3);
            assert.doesNotMatch(output.formatAffectedTests(result), /Only indirect/);
            assert.deepStrictEqual(result, index.affectedTests('leaf', { depth: 2 }));
        } finally { rm(dir); }
    });

    it('keeps possible inherited links separate and counts uncertainty on the original edge', () => {
        const dir = tmp({
            'pytest.ini': '[pytest]\n',
            'lib.py': 'class Store:\n    def save(self): pass\ndef middle(x): x.save()\n',
            'tests/__init__.py': '',
            'tests/base.py': [
                'from lib import Store, middle',
                'class Cases:',
                '    def test_shared(self): Store().save()',
                '    def test_unknown(self, thing): thing.save()',
                'class Other:',
                '    def test_other(self): middle(None)',
            ].join('\n'),
            'tests/test_child.py': 'from tests.base import Cases\nclass TestChild(Cases):\n    pass\n',
            'tests/test_other.py': 'from tests.base import Other\nclass TestOther(Other):\n    pass\n',
        });
        try {
            const result = idx(dir).affectedTests('save', { depth: 2 });
            assert.deepStrictEqual(result.commands, ['pytest tests/test_child.py']);
            assert.strictEqual(result.summary.totalTests, 1);
            assert.deepStrictEqual(result.testFiles[0].possiblyLinkedFunctions, ['save']);
            assert.deepStrictEqual(result.testFiles[0].units.map(unit => unit.name), ['test_shared']);
            assert.deepStrictEqual(result.possiblyAffectedTests.filter(row => row.role === 'tests').map(row =>
                [row.file, row.linkedFunctions, row.nearestLink.hops, row.nearestLink.unverifiedEdges, row.units[0].name]), [
                ['tests/test_child.py', ['save'], 1, 1, 'test_unknown'],
                ['tests/test_other.py', ['middle'], 2, 1, 'test_other'],
            ]);
        } finally { rm(dir); }
    });
});

describe('fix #503 correction: Rust cfg_attr test declarations', () => {
    const manifest = '[package]\nname="conditional_units"\nversion="0.1.0"\nedition="2021"\n';
    for (const [attribute, listed] of [
        ['cfg_attr(test, test)', true],
        ['cfg_attr(all(), test)', true],
        ['cfg_attr(test, cfg_attr(all(), test))', true],
        ['cfg_attr(test, r#test)', true],
        ['r#cfg_attr(test, test)', true],
        ['cfg_attr(test, r#cfg_attr(test, test))', true],
        ['cfg_attr(r#test, test)', true],
        ['cfg_attr(not(r#test), test)', false],
        ['cfg_attr(feature = "optional", test)', true],
        ['cfg_attr(not(feature = "optional"), test)', true],
        ['cfg_attr(any(test, feature = "optional"), test)', true],
        ['cfg_attr(all(test, feature = "optional"), test)', true],
        ['cfg_attr(any(), test)', false],
        ['cfg_attr(not(test), test)', false],
        ['cfg_attr(test, cfg_attr(any(), test))', false],
        ['cfg_attr(any(), cfg_attr(feature = "optional", test))', false],
    ]) {
        it(`${attribute}: ${listed ? 'retains the possible test without an exact command' : 'does not declare a test in a test build'}`, () => {
            const dir = tmp({
                'Cargo.toml': manifest,
                'src/lib.rs': `fn leaf() -> i32 { 1 }\n#[${attribute}] fn conditional_test() { assert_eq!(leaf(), 1); }\nfn ordinary() {}\n`,
            });
            try {
                const index = idx(dir);
                for (const depth of [0, 1, 2, 3]) {
                    const response = execute(index, 'tests', { name: 'leaf', file: 'src/lib.rs', line: 1, depth });
                    assert.ok(response.ok, response.error);
                    const files = depth === 0 ? response.result : response.result.testFiles;
                    const units = files.flatMap(file => file.units || []);
                    assert.deepStrictEqual(units.map(unit => unit.name), listed ? ['conditional_test'] : []);
                    for (const unit of units) {
                        assert.strictEqual(unit.conditional, true);
                        assert.strictEqual(unit.selector, undefined);
                        assert.strictEqual(unit.selectorWithheld, 'conditional-compilation');
                    }
                }
                const model = createTestModel(index), file = path.join(dir, 'src/lib.rs');
                assert.deepStrictEqual(linkFile(model, index, file, [1, 2, 3]).units.map(unit => unit.name),
                    listed ? ['conditional_test'] : [], 'the attribute cannot make the following function a test');
            } finally { rm(dir); }
        });
    }

    it('an unknown conditional ignore does not claim a test is skipped; a known ignore does', () => {
        const found = answerFor({
            'Cargo.toml': manifest,
            'src/lib.rs': '#[cfg_attr(test, test, ignore = "why")] fn skipped() {}\n' +
                '#[cfg_attr(test, test)] #[cfg_attr(feature = "optional", ignore)] fn maybe() {}\n' +
                '#[cfg_attr(test, test)] #[cfg_attr(any(), ignore)] fn active() {}\n',
        }, 'src/lib.rs');
        assert.deepStrictEqual(found.units.map(unit => [unit.name, !!unit.skipped]),
            [['skipped', true], ['maybe', false], ['active', false]]);
        assert.ok(found.units.every(unit => unit.conditional && !unit.selector));
    });

    it('normalizes raw direct and name-value attributes without changing their arguments', () => {
        const found = answerFor({
            'Cargo.toml': manifest,
            'src/lib.rs': '#[r#test] fn active() {}\n#[r#test] #[r#ignore = "r#test"] fn skipped() {}\n',
        }, 'src/lib.rs');
        assert.deepStrictEqual(found.units.map(unit => [unit.name, !!unit.skipped]),
            [['active', false], ['skipped', true]]);
    });

    it('reads cfg_attr from source after a cache load and keeps generated declarations unlisted', () => {
        const dir = tmp({
            'Cargo.toml': manifest,
            'src/lib.rs': 'fn leaf() -> i32 { 1 }\n#[cfg_attr(test, test)] fn direct() { leaf(); }\n' +
                'macro_rules! make { () => { #[cfg_attr(test, test)] fn generated() { leaf(); } }; }\nmake!();\n',
        });
        try {
            const index = idx(dir);
            const expected = index.tests('leaf', { file: 'src/lib.rs' });
            assert.deepStrictEqual(expected.flatMap(file => file.units || []).map(unit => unit.name), ['direct']);
            assert.ok(expected.some(file => file.moreTests));
            index.saveCache(); index.saveUsageCache();
            const { ProjectIndex } = require('../core/project');
            const loaded = new ProjectIndex(dir);
            assert.strictEqual(loaded.loadCache(), true);
            assert.deepStrictEqual(loaded.tests('leaf', { file: 'src/lib.rs' }), expected);
        } finally { rm(dir); }
    });
});

describe('fix #507: a module object loaded by path is the module at that path', () => {
    const LOADED = {
        'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
        'app.py': 'def main():\n    return 9\n\n\ndef helper():\n    return main()\n',
        'scripts/alpha.py': 'def main():\n    return 0\n',
        'scripts/beta.py': 'def main():\n    return 1\n',
        'scripts/gamma.py': 'def main():\n    return 2\n',
        // A module constant built from the file's own location, loaded by a
        // helper that returns the module.
        'tests/test_alpha.py': [
            'import importlib.util',
            'from pathlib import Path',
            '',
            'SCRIPT_PATH = Path(__file__).resolve().parents[1] / "scripts" / "alpha.py"',
            '',
            '',
            'def _load():',
            '    spec = importlib.util.spec_from_file_location("_alpha", str(SCRIPT_PATH))',
            '    mod = importlib.util.module_from_spec(spec)',
            '    spec.loader.exec_module(mod)',
            '    return mod',
            '',
            '',
            'def test_alpha_main():',
            '    mod = _load()',
            '    assert mod.main() == 0',
            '',
        ].join('\n'),
        // A literal path, read from where the runner runs.
        'tests/test_beta.py': [
            'import importlib.util',
            '',
            '',
            'def test_beta_main():',
            '    spec = importlib.util.spec_from_file_location("_beta", "scripts/beta.py")',
            '    mod = importlib.util.module_from_spec(spec)',
            '    spec.loader.exec_module(mod)',
            '    assert mod.main() == 1',
            '',
        ].join('\n'),
        // A path with a runtime part reaches only the files it matches.
        'tests/test_dynamic.py': [
            'import importlib.util',
            'import pytest',
            '',
            '',
            '@pytest.mark.parametrize("name", ["alpha", "beta"])',
            'def test_any_script(name):',
            '    spec = importlib.util.spec_from_file_location("_any", f"scripts/{name}.py")',
            '    mod = importlib.util.module_from_spec(spec)',
            '    spec.loader.exec_module(mod)',
            '    assert mod.main() in (0, 1)',
            '',
        ].join('\n'),
        'tests/test_app.py': 'from app import main\n\n\ndef test_app_main():\n    assert main() == 9\n',
    };
    const shape = rows => rows.map(row => ({
        file: row.file,
        linked: row.matches.filter(match => !match.matchType.startsWith('unverified')).map(match => `${match.line}:${match.matchType}`),
        unverified: row.matches.filter(match => match.matchType.startsWith('unverified'))
            .map(match => `${match.line}:${match.test}:${match.reason}`),
        run: row.run ? selectorText(row.run) : null,
        units: (row.units || []).map(unit => unit.name),
    }));

    it('tests links each load to the file at its path, never to a namesake, and gives unverified rows no command', () => {
        const dir = projectOf(LOADED);
        try {
            const index = idx(dir);
            const dynamic = {
                file: 'tests/test_dynamic.py', linked: [], unverified: ['10:test_any_script:module-path-runtime'],
                run: null, units: [],
            };
            const answers = Object.fromEntries(['scripts/alpha.py', 'scripts/beta.py', 'scripts/gamma.py', 'app.py']
                .map(file => [file, shape(execute(index, 'tests', { name: 'main', file }).result)]));
            assert.deepStrictEqual(answers['scripts/alpha.py'], [
                { file: 'tests/test_alpha.py', linked: ['14:test-case', '16:call'], unverified: [],
                    run: 'pytest tests/test_alpha.py', units: ['test_alpha_main'] },
                dynamic,
            ]);
            assert.deepStrictEqual(answers['scripts/beta.py'], [
                { file: 'tests/test_beta.py', linked: ['4:test-case', '8:call'], unverified: [],
                    run: 'pytest tests/test_beta.py', units: ['test_beta_main'] },
                dynamic,
            ]);
            assert.deepStrictEqual(answers['scripts/gamma.py'], [dynamic]);
            assert.deepStrictEqual(answers['app.py'], [
                { file: 'tests/test_app.py', linked: ['1:import', '4:test-case', '5:call'], unverified: [],
                    run: 'pytest tests/test_app.py', units: ['test_app_main'] },
            ]);

            const text = output.formatTests(execute(index, 'tests', { name: 'main', file: 'scripts/alpha.py' }).result, 'main');
            const [linkedPart, unverifiedPart] = text.split('UNVERIFIED:');
            assert.match(linkedPart, /tests\/test_alpha\.py {2}\(1 test\)\n[\s\S]*run test: pytest tests\/test_alpha\.py::test_alpha_main/);
            assert.doesNotMatch(linkedPart, /test_dynamic/);
            assert.match(unverifiedPart, /tests\/test_dynamic\.py\n {2}10: \[unverified-call\] assert mod\.main\(\) in \(0, 1\) {2}\(test_any_script; module-path-runtime via importlib\.util\.module_from_spec: scripts\/\*\.py\)/);
            assert.doesNotMatch(unverifiedPart, /\brun( test)?: /);
            const gamma = output.formatTests(execute(index, 'tests', { name: 'main', file: 'scripts/gamma.py' }).result, 'main');
            assert.match(gamma, /\(no statically linked tests found\)\n\nUNVERIFIED: 1 possible test call in 1 file/);
            // A file target asks for the same identity.
            assert.deepStrictEqual(shape(execute(index, 'tests', { name: 'scripts/alpha.py' }).result).map(row => row.file),
                ['tests/test_alpha.py']);
        } finally {
            rm(dir);
        }
    });

    it('check selects the tests the linked section names for the changed declaration', () => {
        const dir = projectOf(LOADED);
        try {
            git(dir, 'init', '-q');
            git(dir, 'add', '-A');
            git(dir, 'commit', '-q', '-m', 'base');
            fs.writeFileSync(path.join(dir, 'scripts/alpha.py'), 'def main():\n    return 10\n');
            const index = idx(dir);
            const checked = execute(index, 'check', {});
            assert.ok(checked.ok, checked.error);
            assert.deepStrictEqual(checked.result.testFiles.map(row => row.file), ['tests/test_alpha.py']);
            const linked = execute(index, 'tests', { name: 'main', file: 'scripts/alpha.py' }).result
                .filter(row => row.run).map(row => row.file);
            assert.deepStrictEqual(linked, ['tests/test_alpha.py']);
        } finally {
            rm(dir);
        }
    });
});

describe('fix #513: every surface counts the test files tests links', () => {
    it('a tests answer of unverified rows only carries the no-link note, and about counts no linked file', () => {
        const dir = projectOf({
            'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
            'scripts/alpha.py': 'def main():\n    return 0\n',
            'scripts/beta.py': 'def main():\n    return 1\n',
            'tests/test_runtime.py': [
                'import importlib.util',
                '',
                '',
                'def test_runtime(name="beta"):',
                '    mod = importlib.util.module_from_spec(importlib.util.spec_from_file_location("_r", f"scripts/{name}.py"))',
                '    assert mod.main() in (0, 1)',
                '',
            ].join('\n'),
            'tests/test_alpha.py': [
                'import importlib.util',
                '',
                '',
                'def test_alpha():',
                '    mod = importlib.util.module_from_spec(importlib.util.spec_from_file_location("_a", "scripts/alpha.py"))',
                '    assert mod.main() == 0',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const noteOf = response => response.note || '';
            // beta: one file, every row unverified.
            const beta = execute(index, 'tests', { name: 'main', file: 'scripts/beta.py' });
            assert.ok(beta.ok, beta.error);
            assert.strictEqual(beta.result.length, 1);
            assert.match(noteOf(beta), /No static test link found/);
            const betaAbout = execute(index, 'about', { name: 'main', file: 'scripts/beta.py' });
            assert.ok(betaAbout.ok, betaAbout.error);
            assert.deepStrictEqual(betaAbout.result.tests, { fileCount: 0, totalMatches: 0, files: [], unverifiedMatches: 1 });
            // alpha: a linked file beside the unverified one.
            const alpha = execute(index, 'tests', { name: 'main', file: 'scripts/alpha.py' });
            assert.doesNotMatch(noteOf(alpha), /No static test link found/);
            const alphaAbout = execute(index, 'about', { name: 'main', file: 'scripts/alpha.py' });
            assert.deepStrictEqual(alphaAbout.result.tests, { fileCount: 1, totalMatches: 2, files: ['tests/test_alpha.py'], unverifiedMatches: 1 });
        } finally {
            rm(dir);
        }
    });
});
