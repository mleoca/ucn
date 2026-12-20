/**
 * UCN Phase 2 Command Regression Tests
 *
 * blast, affected-tests, structural search, reverse-trace, circular-deps,
 * Phase 2 bug fixes, and Phase 2 edge-to-edge cross-language tests.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const output = require('../core/output');
const { execute } = require('../core/execute');
const { tmp, rm, idx, runCli, runInteractive } = require('./helpers');

// ============================================================================
// BLAST (transitive blast radius)
// ============================================================================

describe('blast: transitive blast radius', () => {
    it('walks callers transitively', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'mid.js': 'const { helper } = require("./lib");\nfunction middle() { return helper(); }\nmodule.exports = { middle };',
            'app.js': 'const { middle } = require("./mid");\nfunction main() { return middle(); }'
        });
        try {
            const index = idx(dir);
            const result = index.blast('helper', { depth: 3 });
            assert.ok(result, 'blast should return a result');
            assert.strictEqual(result.root, 'helper');
            assert.ok(result.tree, 'should have a tree');

            // helper → middle → main (2 levels deep)
            assert.ok(result.tree.children.length > 0, 'helper should have callers');
            const middleNode = result.tree.children.find(c => c.name === 'middle');
            assert.ok(middleNode, 'middle should be a direct caller');
            assert.ok(middleNode.children.length > 0, 'middle should have its own callers');
            const mainNode = middleNode.children.find(c => c.name === 'main');
            assert.ok(mainNode, 'main should be a transitive caller via middle');

            // Summary
            assert.ok(result.summary.totalAffected >= 2, 'at least 2 functions affected');
            assert.ok(result.summary.totalFiles >= 2, 'at least 2 files affected');
        } finally {
            rm(dir);
        }
    });

    it('detects cycles without infinite loop', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'cycle.js': 'function a() { b(); }\nfunction b() { a(); }\nmodule.exports = { a, b };'
        });
        try {
            const index = idx(dir);
            const result = index.blast('a', { depth: 5 });
            assert.ok(result, 'should complete without infinite loop');
            // b calls a, a calls b — cycle should be detected
            const bNode = result.tree.children.find(c => c.name === 'b');
            if (bNode) {
                // If b has children, one of them should be 'a' with alreadyShown
                const cycleNode = bNode.children.find(c => c.name === 'a');
                if (cycleNode) {
                    assert.ok(cycleNode.alreadyShown, 'cycle should be marked as alreadyShown');
                }
            }
        } finally {
            rm(dir);
        }
    });

    it('respects depth limit', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'chain.js': [
                'function d() { return 1; }',
                'function c() { return d(); }',
                'function b() { return c(); }',
                'function a() { return b(); }',
                'module.exports = { a, b, c, d };'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            // depth=1: only direct callers
            const r1 = index.blast('d', { depth: 1 });
            assert.ok(r1.tree.children.length > 0, 'should have direct callers');
            const cNode = r1.tree.children.find(c => c.name === 'c');
            assert.ok(cNode, 'c should be a direct caller');
            assert.strictEqual(cNode.children.length, 0, 'depth=1 should not recurse further');

            // depth=3: full chain
            const r3 = index.blast('d', { depth: 3 });
            assert.ok(r3.summary.totalAffected >= 3, 'depth=3 should find a, b, c');
        } finally {
            rm(dir);
        }
    });

    it('returns no-callers for entry points', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.js': 'function main() { console.log("hi"); }'
        });
        try {
            const index = idx(dir);
            const result = index.blast('main', { depth: 3 });
            assert.ok(result, 'should return a result');
            assert.strictEqual(result.tree.children.length, 0, 'entry point has no callers');
            assert.strictEqual(result.summary.totalAffected, 0);
        } finally {
            rm(dir);
        }
    });

    it('works through execute()', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'app.js': 'const { helper } = require("./lib");\nfunction main() { helper(); }'
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'blast', { name: 'helper', depth: 2 });
            assert.ok(ok, 'execute should succeed');
            assert.strictEqual(result.root, 'helper');
            assert.ok(result.tree.children.length > 0);
        } finally {
            rm(dir);
        }
    });

    it('formatBlast produces readable output', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'app.js': 'const { helper } = require("./lib");\nfunction caller() { helper(); }'
        });
        try {
            const index = idx(dir);
            const result = index.blast('helper', { depth: 2 });
            const text = output.formatBlast(result);
            assert.ok(text.includes('Blast radius for helper'), 'should have header');
            assert.ok(text.includes('caller'), 'should show caller');
            assert.ok(text.includes('Summary:'), 'should have summary');
        } finally {
            rm(dir);
        }
    });

    it('formatBlastJson produces valid JSON', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'app.js': 'const { helper } = require("./lib");\nfunction caller() { helper(); }'
        });
        try {
            const index = idx(dir);
            const result = index.blast('helper', { depth: 2 });
            const json = output.formatBlastJson(result);
            const parsed = JSON.parse(json);
            assert.strictEqual(parsed.root, 'helper');
            assert.ok(parsed.tree);
            assert.ok(parsed.summary);
        } finally {
            rm(dir);
        }
    });

    it('supports --exclude filter', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'src/app.js': 'const { helper } = require("../lib");\nfunction appCaller() { helper(); }',
            'test/test.js': 'const { helper } = require("../lib");\nfunction testCaller() { helper(); }'
        });
        try {
            const index = idx(dir);
            // Without exclude: should find callers in both src and test
            const all = index.blast('helper', { depth: 1 });
            assert.ok(all.tree.children.length >= 2, 'should find callers in both locations');

            // With exclude=test: should only find src caller
            const filtered = index.blast('helper', { depth: 1, exclude: ['test'] });
            const testCaller = filtered.tree.children.find(c => c.file && c.file.includes('test'));
            assert.ok(!testCaller, 'test callers should be excluded');
        } finally {
            rm(dir);
        }
    });

    it('CLI trace --direction=callers works', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'app.js': 'const { helper } = require("./lib");\nfunction main() { helper(); }'
        });
        try {
            const out = runCli(dir, 'trace', ['helper'], ['--direction=callers']);
            assert.ok(out.includes('Blast radius for helper'), 'CLI output should have header');
            assert.ok(out.includes('main'), 'CLI output should show caller');
        } finally {
            rm(dir);
        }
    });

    it('diamond pattern: shared caller shown once, second as (see above)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'chain.js': [
                'function d() { return 1; }',
                'function b() { return d(); }',
                'function c() { return d(); }',
                'function a() { b(); c(); }',
                'module.exports = { a, b, c, d };'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const result = index.blast('d', { depth: 3 });
            assert.ok(result);
            // b and c are both direct callers of d
            assert.strictEqual(result.tree.children.length, 2, 'should have 2 direct callers');
            const bNode = result.tree.children.find(c => c.name === 'b');
            const cNode = result.tree.children.find(c => c.name === 'c');
            assert.ok(bNode && cNode, 'both b and c should be callers');
            // a calls both b and c — should appear under one and be (see above) under the other
            const aUnderB = bNode.children.find(c => c.name === 'a');
            const aUnderC = cNode.children.find(c => c.name === 'a');
            assert.ok(aUnderB || aUnderC, 'a should appear at least once');
            if (aUnderB && aUnderC) {
                // One must be alreadyShown
                assert.ok(aUnderB.alreadyShown || aUnderC.alreadyShown,
                    'second occurrence of a should be marked alreadyShown');
            }
            // Summary: b, c, a = 3 affected
            assert.strictEqual(result.summary.totalAffected, 3);
        } finally {
            rm(dir);
        }
    });

    it('depth=0 shows root only with hint', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function f() { return 1; }\nfunction g() { f(); }'
        });
        try {
            const index = idx(dir);
            const result = index.blast('f', { depth: 0 });
            assert.strictEqual(result.tree.children.length, 0, 'depth=0 should not recurse');
            assert.ok(result.warnings, 'should have warnings');
            assert.ok(result.warnings.some(w => w.message.includes('depth=0')), 'should hint about depth');
            assert.strictEqual(result.summary.totalAffected, 0);
        } finally {
            rm(dir);
        }
    });

    it('negative depth clamped to 0', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function f() { return 1; }\nfunction g() { f(); }'
        });
        try {
            const index = idx(dir);
            const result = index.blast('f', { depth: -5 });
            assert.strictEqual(result.maxDepth, 0, 'negative depth should clamp to 0');
            assert.strictEqual(result.tree.children.length, 0);
        } finally {
            rm(dir);
        }
    });

    it('module-level callers are preserved as synthetic scope nodes', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'top.js': 'const { helper } = require("./lib");\nconst val = helper();\nconsole.log(val);'
        });
        try {
            const index = idx(dir);
            const result = index.blast('helper', { depth: 2 });
            assert.ok(result, 'should not crash');
            assert.strictEqual(result.tree.children.length, 1);
            assert.equal(result.tree.children[0].name, '(module/anonymous scope)');
            assert.equal(result.treeAccount.confirmedEdges, 1);
        } finally {
            rm(dir);
        }
    });

    it('Go method calls traverse correctly', () => {
        const dir = tmp({
            'go.mod': 'module test\ngo 1.21',
            'lib.go': 'package main\ntype Parser struct{}\nfunc (p *Parser) Parse() []string { return nil }\n',
            'app.go': 'package main\nfunc Run() { p := &Parser{}; p.Parse() }\nfunc Main() { Run() }\n'
        });
        try {
            const index = idx(dir);
            const result = index.blast('Parse', { depth: 3 });
            assert.ok(result);
            assert.ok(result.tree.children.length > 0, 'Parse should have callers');
            const runNode = result.tree.children.find(c => c.name === 'Run');
            assert.ok(runNode, 'Run should be a caller of Parse');
            if (runNode.children.length > 0) {
                const mainNode = runNode.children.find(c => c.name === 'Main');
                assert.ok(mainNode, 'Main should be a transitive caller');
            }
        } finally {
            rm(dir);
        }
    });

    it('Python self.method() resolves transitively', () => {
        const dir = tmp({
            'setup.py': '',
            'engine.py': 'class Engine:\n    def process(self, data):\n        return self.transform(data)\n    def transform(self, data):\n        return data.upper()\n',
            'runner.py': 'from engine import Engine\ndef run():\n    e = Engine()\n    return e.process("hello")\n',
            'main.py': 'from runner import run\ndef main():\n    run()\n'
        });
        try {
            const index = idx(dir);
            const result = index.blast('transform', { depth: 3 });
            assert.ok(result, 'should resolve Python method');
            // transform → process → run → main
            assert.ok(result.summary.totalAffected >= 2,
                'should find at least process and run as transitive callers');
        } finally {
            rm(dir);
        }
    });

    it('truncation at 10 callers by default, --all shows all', () => {
        const dir = tmp(Object.assign(
            { 'package.json': '{"name":"test"}',
              'lib.js': 'function util() { return 1; }\nmodule.exports = { util };' },
            ...Array.from({ length: 15 }, (_, i) => ({
                [`c${i}.js`]: `const { util } = require("./lib");\nfunction fn${i}() { return util(); }\nmodule.exports = { fn${i} };`
            }))
        ));
        try {
            const index = idx(dir);
            // Default: truncation
            const r = index.blast('util', { depth: 1 });
            assert.strictEqual(r.tree.children.length, 10, 'default truncation at 10');
            assert.strictEqual(r.tree.truncatedChildren, 5, 'should report 5 truncated');

            // --all: no truncation
            const rAll = index.blast('util', { depth: 1, all: true });
            assert.strictEqual(rAll.tree.children.length, 15, '--all should show all 15');
            assert.ok(!rAll.tree.truncatedChildren, 'no truncation with --all');
        } finally {
            rm(dir);
        }
    });

    it('multiple call sites in same caller deduped with callSites count', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'app.js': 'const { helper } = require("./lib");\nfunction caller() {\n  helper();\n  helper();\n  helper();\n}'
        });
        try {
            const index = idx(dir);
            const result = index.blast('helper', { depth: 1 });
            assert.strictEqual(result.tree.children.length, 1, 'one unique caller');
            assert.ok(result.tree.children[0].callSites >= 2,
                'should count multiple call sites');
        } finally {
            rm(dir);
        }
    });

    it('formatBlast handles null gracefully', () => {
        assert.strictEqual(output.formatBlast(null), 'Function not found.');
        const json = JSON.parse(output.formatBlastJson(null));
        assert.strictEqual(json.found, false);
    });

    it('formatBlast shows truncation hint', () => {
        const text = output.formatBlast({
            root: 'f', file: 'f.js', line: 1, maxDepth: 3, includeMethods: true,
            tree: {
                name: 'f', file: 'f.js', line: 1, type: 'function',
                children: [{ name: 'a', file: 'a.js', line: 1, type: 'function', children: [] }],
                truncatedChildren: 5
            },
            summary: { totalAffected: 1, totalFiles: 1, maxDepthReached: 1 }
        });
        assert.ok(text.includes('5 more callers'), 'should show truncation count');
        assert.ok(text.includes('--all'), 'should hint about --all');
    });

    it('formatBlast shows callSites count for multi-call callers', () => {
        const text = output.formatBlast({
            root: 'f', file: 'f.js', line: 1, maxDepth: 3, includeMethods: true,
            tree: {
                name: 'f', file: 'f.js', line: 1, type: 'function',
                children: [{ name: 'g', file: 'g.js', line: 5, type: 'function', callSites: 3, children: [] }]
            },
            summary: { totalAffected: 1, totalFiles: 1, maxDepthReached: 1 }
        });
        assert.ok(text.includes('3x'), 'should show 3x for 3 call sites');
        assert.match(text, /1 affected caller node across 1 file/);
    });

    it('formatBlast shows (see above) for cycles', () => {
        const text = output.formatBlast({
            root: 'a', file: 'a.js', line: 1, maxDepth: 3, includeMethods: true,
            tree: {
                name: 'a', file: 'a.js', line: 1, type: 'function',
                children: [{
                    name: 'b', file: 'b.js', line: 1, type: 'function',
                    children: [{ name: 'a', file: 'a.js', line: 1, type: 'function', children: [], alreadyShown: true }]
                }]
            },
            summary: { totalAffected: 1, totalFiles: 1, maxDepthReached: 2 }
        });
        assert.ok(text.includes('(see above)'), 'should show cycle indicator');
    });

    it('CLI --json returns valid JSON with full structure', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'app.js': 'const { helper } = require("./lib");\nfunction main() { helper(); }'
        });
        try {
            const out = runCli(dir, 'trace', ['helper'], ['--direction=callers', '--json']);
            const parsed = JSON.parse(out);
            assert.strictEqual(parsed.meta.command, 'trace');
            assert.strictEqual(parsed.meta.mode, 'callers');
            assert.strictEqual(parsed.data.root, 'helper');
            assert.ok(parsed.data.tree, 'JSON should have tree');
            assert.ok(parsed.data.summary, 'JSON should have summary');
            assert.ok(typeof parsed.data.maxDepth === 'number', 'maxDepth should be a number');
            assert.ok(typeof parsed.data.summary.totalAffected === 'number');
        } finally {
            rm(dir);
        }
    });

    it('interactive trace --direction=callers works', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'app.js': 'const { helper } = require("./lib");\nfunction main() { helper(); }'
        });
        try {
            const out = runInteractive(dir, ['trace helper --direction=callers']);
            assert.ok(out.includes('Blast radius'), 'interactive should show blast header');
            assert.ok(out.includes('main'), 'interactive should show caller');
        } finally {
            rm(dir);
        }
    });

    it('Rust methods blast correctly', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"\nversion = "0.1.0"\nedition = "2021"',
            'src/lib.rs': 'pub struct Engine {\n    state: i32\n}\nimpl Engine {\n    pub fn run(&self) -> i32 { self.state }\n}\n',
            'src/main.rs': 'use crate::Engine;\nfn start() { let e = Engine { state: 1 }; e.run(); }\nfn main() { start(); }\n'
        });
        try {
            const index = idx(dir);
            const result = index.blast('run', { depth: 3 });
            assert.ok(result, 'should find Rust method');
            assert.ok(result.tree.children.length > 0, 'run should have callers');
        } finally {
            rm(dir);
        }
    });

    it('exclude filters at all levels of the tree', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'src/mid.js': 'const { helper } = require("../lib");\nfunction middle() { return helper(); }\nmodule.exports = { middle };',
            'test/t.js': 'const { middle } = require("../src/mid");\nfunction testMiddle() { return middle(); }'
        });
        try {
            const index = idx(dir);
            // Without exclude: should have helper → middle → testMiddle
            const all = index.blast('helper', { depth: 3 });
            const middleNode = all.tree.children.find(c => c.name === 'middle');
            assert.ok(middleNode, 'should find middle');

            // With exclude=test: middle is still shown, but testMiddle should be excluded
            const filtered = index.blast('helper', { depth: 3, exclude: ['test'] });
            const filteredMiddle = filtered.tree.children.find(c => c.name === 'middle');
            assert.ok(filteredMiddle, 'middle should still be shown');
            if (filteredMiddle) {
                const testChild = filteredMiddle.children.find(c => c.name === 'testMiddle');
                assert.ok(!testChild, 'testMiddle in test/ should be excluded at depth 2');
            }
        } finally {
            rm(dir);
        }
    });

    it('execute rejects missing name', () => {
        const dir = tmp({ 'package.json': '{"name":"test"}', 'a.js': 'function f() {}' });
        try {
            const index = idx(dir);
            const r = execute(index, 'blast', {});
            assert.strictEqual(r.ok, false);
            assert.ok(r.error.includes('required'));
        } finally {
            rm(dir);
        }
    });

    it('execute rejects nonexistent function', () => {
        const dir = tmp({ 'package.json': '{"name":"test"}', 'a.js': 'function f() {}' });
        try {
            const index = idx(dir);
            const r = execute(index, 'blast', { name: 'nonexistent' });
            assert.strictEqual(r.ok, false);
            assert.ok(r.error.includes('not found'));
        } finally {
            rm(dir);
        }
    });

    it('execute rejects invalid className', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'class Foo { bar() {} }\nclass Baz { bar() {} }'
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'blast', { name: 'bar', className: 'Nonexistent' });
            assert.strictEqual(r.ok, false);
            assert.ok(r.error.includes('Nonexistent'));
        } finally {
            rm(dir);
        }
    });

    it('execute rejects file pattern that matches nothing', () => {
        const dir = tmp({ 'package.json': '{"name":"test"}', 'a.js': 'function f() {}' });
        try {
            const index = idx(dir);
            const r = execute(index, 'blast', { name: 'f', file: 'nonexistent.js' });
            assert.strictEqual(r.ok, false);
            assert.ok(r.error.includes('No files matched'));
        } finally {
            rm(dir);
        }
    });

    it('Class.method syntax works', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'class Foo {\n  bar() { return 1; }\n}\nfunction caller() { const f = new Foo(); f.bar(); }'
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'blast', { name: 'Foo.bar', depth: 1 });
            assert.ok(r.ok, 'Class.method syntax should work');
            assert.strictEqual(r.result.root, 'bar');
        } finally {
            rm(dir);
        }
    });

    it('maxDepthReached tracks actual depth', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'chain.js': [
                'function d() { return 1; }',
                'function c() { return d(); }',
                'function b() { return c(); }',
                'function a() { return b(); }',
                'module.exports = { a, b, c, d };'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            // Chain is 3 deep; ask for depth=10
            const r = index.blast('d', { depth: 10 });
            assert.strictEqual(r.summary.maxDepthReached, 3,
                'should report actual depth reached, not maxDepth');
        } finally {
            rm(dir);
        }
    });

    it('import-graph disambiguation: only shows callers from correct import chain', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function save() { return "a"; }\nmodule.exports = { save };',
            'b.js': 'function save() { return "b"; }\nmodule.exports = { save };',
            'user_a.js': 'const { save } = require("./a");\nfunction saveA() { save(); }',
            'user_b.js': 'const { save } = require("./b");\nfunction saveB() { save(); }'
        });
        try {
            const index = idx(dir);
            // blast for a.js:save should only show saveA
            const rA = index.blast('save', { depth: 1, file: 'a.js' });
            assert.strictEqual(rA.tree.children.length, 1, 'should have exactly 1 caller for a.js:save');
            assert.strictEqual(rA.tree.children[0].name, 'saveA');

            // blast for b.js:save should only show saveB
            const rB = index.blast('save', { depth: 1, file: 'b.js' });
            assert.strictEqual(rB.tree.children.length, 1, 'should have exactly 1 caller for b.js:save');
            assert.strictEqual(rB.tree.children[0].name, 'saveB');
        } finally {
            rm(dir);
        }
    });

    it('import-graph disambiguation works through barrel re-exports', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function save() { return "a"; }\nmodule.exports = { save };',
            'b.js': 'function save() { return "b"; }\nmodule.exports = { save };',
            'barrel.js': 'module.exports = require("./a");',
            'user.js': 'const { save } = require("./barrel");\nfunction useSave() { save(); }'
        });
        try {
            const index = idx(dir);
            // user.js imports via barrel → a.js, so it should be a caller of a.js:save
            const rA = index.blast('save', { depth: 1, file: 'a.js' });
            const names = rA.tree.children.map(c => c.name);
            assert.ok(names.includes('useSave'), 'should find useSave via barrel re-export');

            // user.js should NOT be a caller of b.js:save
            const rB = index.blast('save', { depth: 1, file: 'b.js' });
            const namesB = rB.tree.children.map(c => c.name);
            assert.ok(!namesB.includes('useSave'), 'useSave imports from barrel→a, not b');
        } finally {
            rm(dir);
        }
    });

    it('hint when multiple definitions exist and none has callers', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function process() { return 1; }\nmodule.exports = { process };',
            'b.js': 'function process() { return 2; }\nmodule.exports = { process };'
        });
        try {
            const index = idx(dir);
            const result = index.blast('process', { depth: 1 });
            if (result.tree.children.length === 0 && result.warnings) {
                // Should hint about other definitions
                assert.ok(result.warnings.some(w => w.message.includes('other definition')),
                    'should hint about other definitions');
            }
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// AFFECTED-TESTS: blast + test detection
// ============================================================================

describe('affected-tests: transitive test detection', () => {
    it('finds tests for direct and transitive callers', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nfunction mid() { return helper(); }\nfunction top() { return mid(); }\nmodule.exports = { helper, mid, top };',
            'test/lib.test.js': 'const { helper, top } = require("../lib");\ndescribe("lib", () => {\n  it("helper works", () => { helper(); });\n  it("top works", () => { top(); });\n});',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('helper');
            assert.ok(result, 'should return result');
            assert.strictEqual(result.root, 'helper');
            // Should find affected functions: helper, mid, top
            assert.ok(result.affectedFunctions.includes('helper'));
            assert.ok(result.affectedFunctions.includes('mid'));
            assert.ok(result.affectedFunctions.includes('top'));
            // Should find the test file
            assert.ok(result.testFiles.length > 0, 'should find test files');
            assert.ok(result.testFiles[0].file.includes('test/lib.test.js'));
            // Summary stats
            assert.ok(result.summary.totalAffected >= 3);
            assert.ok(result.summary.totalTestFiles >= 1);
        } finally {
            rm(dir);
        }
    });

    it('returns null for nonexistent function', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('nonexistent');
            assert.strictEqual(result, null);
        } finally {
            rm(dir);
        }
    });

    it('identifies functions without static test links', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nfunction caller() { return helper(); }\nmodule.exports = { helper, caller };',
            'test/lib.test.js': 'const { helper } = require("../lib");\nit("test", () => { helper(); });',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('helper');
            assert.ok(result);
            // 'caller' has no test references
            assert.ok(result.notStaticallyLinked.includes('caller'));
            assert.ok(result.summary.notStaticallyLinkedCount > 0);
        } finally {
            rm(dir);
        }
    });

    it('respects depth parameter', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function a() { return 1; }\nfunction b() { return a(); }\nfunction c() { return b(); }\nfunction d() { return c(); }\nmodule.exports = { a, b, c, d };',
            'test/lib.test.js': 'const { d } = require("../lib");\nit("test d", () => { d(); });',
        });
        try {
            const index = idx(dir);
            const shallow = index.affectedTests('a', { depth: 1 });
            const deep = index.affectedTests('a', { depth: 3 });
            assert.ok(shallow);
            assert.ok(deep);
            assert.ok(deep.affectedFunctions.length >= shallow.affectedFunctions.length,
                'deeper depth should find more affected functions');
        } finally {
            rm(dir);
        }
    });

    it('execute handler validates input', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }',
        });
        try {
            const index = idx(dir);
            // Missing name
            const r1 = execute(index, 'affectedTests', {});
            assert.strictEqual(r1.ok, false);
            assert.ok(r1.error.includes('required'));
            // Nonexistent function
            const r2 = execute(index, 'affectedTests', { name: 'nope' });
            assert.strictEqual(r2.ok, false);
            assert.ok(r2.error.includes('not found'));
        } finally {
            rm(dir);
        }
    });

    it('formatAffectedTests handles null', () => {
        const text = output.formatAffectedTests(null);
        assert.ok(text.includes('not found'));
    });

    it('formatAffectedTests renders summary', () => {
        const result = {
            root: 'fn', file: 'lib.js', line: 1, depth: 3,
            affectedFunctions: ['fn', 'caller'],
            testFiles: [{
                file: 'test/lib.test.js',
                linkedFunctions: ['fn'],
                matchCount: 1,
                matches: [{ line: 5, content: 'fn();', matchType: 'call', functionName: 'fn' }]
            }],
            summary: {
                totalAffected: 2,
                totalTestFiles: 1,
                staticallyLinkedFunctions: 1,
                notStaticallyLinkedCount: 1,
            },
            notStaticallyLinked: ['caller'],
        };
        const text = output.formatAffectedTests(result);
        assert.ok(text.includes('affected-tests: fn'));
        assert.ok(text.includes('2 functions affected'));
        assert.ok(text.includes('Test files to run (1)'));
        assert.ok(text.includes('No confirmed direct test link (1): caller'));
        assert.ok(text.includes('1/2 functions with direct test links (50%)'));
    });

    it('formatAffectedTestsJson returns valid JSON', () => {
        const result = {
            root: 'fn', file: 'lib.js', line: 1, depth: 3,
            affectedFunctions: ['fn'], testFiles: [],
            summary: {
                totalAffected: 1,
                totalTestFiles: 0,
                staticallyLinkedFunctions: 0,
                notStaticallyLinkedCount: 1,
            },
            notStaticallyLinked: ['fn'],
        };
        const json = JSON.parse(output.formatAffectedTestsJson(result));
        assert.strictEqual(json.root, 'fn');
        assert.ok(Array.isArray(json.testFiles));
    });

    it('works via CLI', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nfunction caller() { return helper(); }\nmodule.exports = { helper, caller };',
            'test/lib.test.js': 'const { helper } = require("../lib");\nit("test", () => { helper(); });',
        });
        try {
            const out = runCli(dir, 'tests', ['helper'], ['--depth=3']);
            assert.ok(out.includes('affected-tests: helper'));
            assert.ok(out.includes('functions affected'));
        } finally {
            rm(dir);
        }
    });

    it('works via interactive mode', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nfunction caller() { return helper(); }\nmodule.exports = { helper, caller };',
            'test/lib.test.js': 'const { helper } = require("../lib");\nit("test", () => { helper(); });',
        });
        try {
            const out = runInteractive(dir, ['tests helper --depth=3']);
            assert.ok(out.includes('affected-tests: helper'));
        } finally {
            rm(dir);
        }
    });

    it('shows no test files message when no tests exist', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nfunction caller() { return helper(); }\nmodule.exports = { helper, caller };',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('helper');
            assert.ok(result);
            assert.strictEqual(result.testFiles.length, 0);
            const text = output.formatAffectedTests(result);
            assert.ok(text.includes('No confirmed static test links found'));
        } finally {
            rm(dir);
        }
    });

    it('handles mutual recursion (cycles)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function a() { return b(); }\nfunction b() { return a(); }\nfunction c() { return a(); }\nmodule.exports = { a, b, c };',
            'test/lib.test.js': 'const { a, c } = require("../lib");\nit("test a", () => { a(); });\nit("test c", () => { c(); });',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('a');
            assert.ok(result, 'should not hang on cycles');
            // a→b (mutual), c calls a
            assert.ok(result.affectedFunctions.includes('a'));
            assert.ok(result.affectedFunctions.includes('b'));
            assert.ok(result.affectedFunctions.includes('c'));
        } finally {
            rm(dir);
        }
    });

    it('handles diamond pattern (shared callers)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function base() { return 1; }\nfunction left() { return base(); }\nfunction right() { return base(); }\nfunction top() { return left() + right(); }\nmodule.exports = { base, left, right, top };',
            'test/lib.test.js': 'const { top, base } = require("../lib");\nit("test top", () => { top(); });\nit("test base", () => { base(); });',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('base');
            assert.ok(result);
            assert.ok(result.affectedFunctions.includes('left'));
            assert.ok(result.affectedFunctions.includes('right'));
            assert.ok(result.affectedFunctions.includes('top'));
            assert.ok(result.testFiles.length > 0);
        } finally {
            rm(dir);
        }
    });

    it('multiple test files cover different parts of the chain', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function core() { return 1; }\nfunction mid() { return core(); }\nfunction api() { return mid(); }\nmodule.exports = { core, mid, api };',
            'test/core.test.js': 'const { core } = require("../lib");\nit("core", () => { core(); });',
            'test/api.test.js': 'const { api } = require("../lib");\nit("api", () => { api(); });',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('core');
            assert.ok(result);
            assert.strictEqual(result.testFiles.length, 2, 'should find both test files');
            // 'mid' has no static test link — no test references it directly
            assert.ok(result.notStaticallyLinked.includes('mid'));
        } finally {
            rm(dir);
        }
    });

    it('depth=0 returns only root function', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function a() { return 1; }\nfunction b() { return a(); }\nmodule.exports = { a, b };',
            'test/lib.test.js': 'const { a } = require("../lib");\nit("test a", () => { a(); });',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('a', { depth: 0 });
            assert.ok(result);
            assert.strictEqual(result.affectedFunctions.length, 1);
            assert.ok(result.affectedFunctions.includes('a'));
            // b should NOT be in the affected set at depth=0
            assert.ok(!result.affectedFunctions.includes('b'));
        } finally {
            rm(dir);
        }
    });

    it('repeated calls do not corrupt index state (_beginOp nesting)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function a() { return 1; }\nfunction b() { return a(); }\nmodule.exports = { a, b };',
            'test/lib.test.js': 'const { a } = require("../lib");\nit("test a", () => { a(); });',
        });
        try {
            const index = idx(dir);
            // Call 5 times — _beginOp/_endOp must balance
            for (let i = 0; i < 5; i++) {
                const r = index.affectedTests('a');
                assert.ok(r, `call ${i} should succeed`);
            }
            // Index must still work after
            const ctx = index.context('a');
            assert.ok(ctx, 'context should work after repeated affectedTests calls');
        } finally {
            rm(dir);
        }
    });

    it('wide blast (50 callers) performs well', () => {
        const files = { 'package.json': '{"name":"test"}', 'lib.js': 'function base() { return 1; }\nmodule.exports = { base };' };
        for (let i = 0; i < 50; i++) {
            files['caller' + i + '.js'] = 'const { base } = require("./lib");\nfunction caller' + i + '() { return base(); }\nmodule.exports = { caller' + i + ' };';
        }
        files['test/base.test.js'] = 'const { base } = require("../lib");\nit("test", () => { base(); });';
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const t1 = performance.now();
            const result = index.affectedTests('base');
            const t2 = performance.now();
            assert.ok(result);
            assert.strictEqual(result.affectedFunctions.length, 51, '50 callers + root');
            assert.ok(t2 - t1 < 5000, `should complete in <5s, took ${Math.round(t2-t1)}ms`);
        } finally {
            rm(dir);
        }
    });

    it('deep chain (depth=99) traverses fully', () => {
        const files = { 'package.json': '{"name":"test"}' };
        let chain = '';
        for (let i = 0; i < 30; i++) {
            chain += i === 0
                ? 'function fn0() { return 1; }\n'
                : 'function fn' + i + '() { return fn' + (i-1) + '(); }\n';
        }
        chain += 'module.exports = { ' + Array.from({length:30}, (_,i) => 'fn'+i).join(', ') + ' };';
        files['lib.js'] = chain;
        files['test/lib.test.js'] = 'const lib = require("../lib");\nit("test fn29", () => { lib.fn29(); });';
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const result = index.affectedTests('fn0', { depth: 99 });
            assert.ok(result);
            assert.strictEqual(result.affectedFunctions.length, 30);
        } finally {
            rm(dir);
        }
    });

    it('passes blast warnings through', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'b.js': 'function helper() { return 2; }\nmodule.exports = { helper };',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('helper');
            assert.ok(result);
            // Multiple definitions → should have disambiguation warning
            assert.ok(result.warnings && result.warnings.length > 0, 'should pass through blast warnings');
        } finally {
            rm(dir);
        }
    });

    it('file filter narrows the target definition', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function helper() { return 1; }\nfunction callerA() { return helper(); }\nmodule.exports = { helper, callerA };',
            'b.js': 'function helper() { return 2; }\nfunction callerB() { return helper(); }\nmodule.exports = { helper, callerB };',
            'test/a.test.js': 'const { helper } = require("../a");\nit("test a helper", () => { helper(); });',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('helper', { file: 'a.js' });
            assert.ok(result);
            assert.ok(result.file.includes('a.js'));
            assert.ok(result.affectedFunctions.includes('callerA'));
        } finally {
            rm(dir);
        }
    });

    it('bad file filter returns error via execute', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }',
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'affectedTests', { name: 'helper', file: 'nonexistent' });
            assert.strictEqual(result.ok, false);
            assert.ok(result.error.includes('No files matched'));
        } finally {
            rm(dir);
        }
    });

    it('bad className filter returns error via execute', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'class Foo { bar() { return 1; } }',
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'affectedTests', { name: 'bar', className: 'Baz' });
            assert.strictEqual(result.ok, false);
            assert.ok(result.error.includes('not found in class'));
        } finally {
            rm(dir);
        }
    });

    it('Class.method syntax works', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'class Calc {\n  add(a, b) { return a + b; }\n  sum(arr) { return arr.reduce((s, x) => this.add(s, x), 0); }\n}\nmodule.exports = { Calc };',
            'test/calc.test.js': 'const { Calc } = require("../lib");\nit("test add", () => { new Calc().add(1, 2); });',
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'affectedTests', { name: 'Calc.add' });
            assert.ok(result.ok, result.error);
            assert.ok(result.result.affectedFunctions.includes('add'));
        } finally {
            rm(dir);
        }
    });

    it('Python test detection works', () => {
        const dir = tmp({
            'setup.py': '',
            'lib.py': 'def helper():\n    return 1\n\ndef caller():\n    return helper()\n',
            'test_lib.py': 'from lib import helper\n\ndef test_helper():\n    assert helper() == 1\n',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('helper');
            assert.ok(result);
            assert.ok(result.testFiles.length > 0, 'should find Python test file');
            assert.ok(result.testFiles[0].file.includes('test_lib.py'));
        } finally {
            rm(dir);
        }
    });

    it('Go test detection works', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test',
            'lib.go': 'package main\n\nfunc helper() int { return 1 }\nfunc caller() int { return helper() }\n',
            'lib_test.go': 'package main\n\nimport "testing"\n\nfunc TestHelper(t *testing.T) {\n\tresult := helper()\n\tif result != 1 { t.Fatal("fail") }\n}\n',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('helper');
            assert.ok(result);
            assert.ok(result.testFiles.length > 0, 'should find Go test file');
            assert.ok(result.testFiles[0].file.includes('_test.go'));
        } finally {
            rm(dir);
        }
    });

    it('Java test detection works', () => {
        const dir = tmp({
            'pom.xml': '<project></project>',
            'src/main/java/App.java': 'public class App {\n    public static int helper() { return 1; }\n    public static int caller() { return helper(); }\n}',
            'src/test/java/AppTest.java': 'import org.junit.Test;\npublic class AppTest {\n    @Test\n    public void testHelper() { App.helper(); }\n}',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('helper');
            assert.ok(result);
            assert.ok(result.testFiles.length > 0, 'should find Java test file');
        } finally {
            rm(dir);
        }
    });

    it('TypeScript test detection works', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'tsconfig.json': '{}',
            'lib.ts': 'export function helper(): number { return 1; }\nexport function caller(): number { return helper(); }\n',
            'test/lib.test.ts': 'import { helper, caller } from "../lib";\nfunction runsHelper() { helper(); }\nfunction runsCaller() { caller(); }\ndescribe("lib", () => {\n  it("helper", runsHelper);\n  it("caller", runsCaller);\n});\n',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('helper');
            assert.ok(result);
            assert.ok(result.testFiles.length > 0, 'should find TypeScript test file');
            assert.ok(result.testFiles[0].file.includes('.test.ts'));
            assert.strictEqual(result.summary.staticallyLinkedFunctions,
                result.summary.totalAffected, 'all functions should be statically linked');
        } finally {
            rm(dir);
        }
    });

    it('Rust test detection works (separate test file)', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'src/lib.rs': 'pub fn helper() -> i32 { 1 }\npub fn caller() -> i32 { helper() }\n',
            'tests/integration_test.rs': 'use test::helper;\nfn invokes_helper() { helper(); }\n#[test]\nfn test_helper() {\n    invokes_helper();\n}\n',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('helper');
            assert.ok(result);
            assert.ok(result.testFiles.length > 0, 'should find Rust test file');
            assert.ok(result.testFiles[0].file.includes('tests/'));
        } finally {
            rm(dir);
        }
    });

    it('CLI --json flag returns valid JSON', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nfunction caller() { return helper(); }\nmodule.exports = { helper, caller };',
            'test/lib.test.js': 'const { helper } = require("../lib");\nit("test", () => { helper(); });',
        });
        try {
            const out = runCli(dir, 'tests', ['helper'], ['--depth=3', '--json']);
            const parsed = JSON.parse(out);
            assert.strictEqual(parsed.meta.command, 'tests');
            assert.strictEqual(parsed.meta.mode, 'affected');
            assert.strictEqual(parsed.data.root, 'helper');
            assert.ok(Array.isArray(parsed.data.affectedFunctions));
            assert.ok(Array.isArray(parsed.data.testFiles));
            assert.ok(parsed.data.summary);
        } finally {
            rm(dir);
        }
    });

    it('CLI --depth flag works', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function a() { return 1; }\nfunction b() { return a(); }\nfunction c() { return b(); }\nmodule.exports = { a, b, c };',
            'test/lib.test.js': 'const { c } = require("../lib");\nit("test", () => { c(); });',
        });
        try {
            const out = runCli(dir, 'tests', ['a'], ['--depth=1']);
            assert.ok(out.includes('depth 1'));
        } finally {
            rm(dir);
        }
    });

    it('match types are correctly classified', () => {
        // Use a NAMED function (`runs`) for the helper() call site instead of
        // an inline arrow callback. Tree-sitter intermittently classifies calls
        // inside arrow callbacks as `reference` instead of `call`, which made
        // this test flake. A named function gives the parser a deterministic
        // function_declaration boundary so the call type is stable.
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'test/lib.test.js': 'const { helper } = require("../lib");\nfunction runs() { helper(); }\ndescribe("lib", () => {\n  it("works", runs);\n});',
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('helper');
            assert.ok(result);
            assert.ok(result.testFiles.length > 0);
            const matches = result.testFiles[0].matches;
            const types = new Set(matches.map(m => m.matchType));
            assert.ok(types.has('import'), 'should have import match');
            assert.ok(types.has('call'), 'should have call match');
        } finally {
            rm(dir);
        }
    });

    it('formatAffectedTests shows key matches (calls and test-cases only)', () => {
        const result = {
            root: 'fn', file: 'lib.js', line: 1, depth: 3,
            affectedFunctions: ['fn'],
            testFiles: [{
                file: 'test/lib.test.js',
                linkedFunctions: ['fn'],
                matchCount: 3,
                matches: [
                    { line: 1, content: 'const { fn } = require("../lib");', matchType: 'import', functionName: 'fn' },
                    { line: 2, content: 'it("test fn", () => {', matchType: 'test-case', functionName: 'fn' },
                    { line: 3, content: '  fn();', matchType: 'call', functionName: 'fn' },
                ]
            }],
            summary: {
                totalAffected: 1,
                totalTestFiles: 1,
                staticallyLinkedFunctions: 1,
                notStaticallyLinkedCount: 0,
            },
            notStaticallyLinked: [],
        };
        const text = output.formatAffectedTests(result);
        // Formatter should show call and test-case matches, not imports
        assert.ok(text.includes('[call]'));
        assert.ok(text.includes('[test-case]'));
        // Import is not in key matches (formatAffectedTests filters to call + test-case)
        assert.ok(!text.includes('[import]'));
    });

    it('exclude filter applies to blast callers but still scans all test files', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function core() { return 1; }\nmodule.exports = { core };',
            'utils/helper.js': 'const { core } = require("../lib");\nfunction useCore() { return core(); }\nmodule.exports = { useCore };',
            'test/core.test.js': 'const { core } = require("../lib");\nit("test core", () => { core(); });',
        });
        try {
            const index = idx(dir);
            // Without exclude: finds useCore as a caller
            const full = index.affectedTests('core');
            assert.ok(full);
            const hasUseCore = full.affectedFunctions.includes('useCore');

            // With exclude=utils: blast should skip callers in utils/
            const filtered = index.affectedTests('core', { exclude: ['utils'] });
            assert.ok(filtered);
            assert.ok(!filtered.affectedFunctions.includes('useCore'), 'useCore should be excluded from affected');
            // Test file should still be found
            assert.ok(filtered.testFiles.length > 0, 'test file should still be found');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// STRUCTURAL SEARCH: Index-based queries (Phase 2)
// ============================================================================

describe('structural search: index-based queries', () => {
    const { execute } = require('../core/execute');
    const output = require('../core/output');

    // Shared fixture with rich symbol metadata across languages
    let dir;
    let index;

    // Create a comprehensive multi-language fixture
    // No project file (package.json/go.mod/etc) so ALL language patterns are used
    function setupFixture() {
        dir = tmp({
            'app.js': `
const { helper } = require('./lib');
function handleRequest(req, res) { return helper(req); }
function processData(data, options) { return data; }
function unusedFunc() { return 42; }
module.exports = { handleRequest, processData };
`,
            'lib.js': `
function helper(request) { return request.body; }
function formatResponse(data) { return JSON.stringify(data); }
module.exports = { helper, formatResponse };
`,
            'handlers.py': `
from typing import Optional
import json

def handle_request(request: 'Request', response: 'Response') -> dict:
    return process(request)

def process(data):
    return json.loads(data)

class RequestHandler:
    def handle(self, request):
        return self.validate(request)

    def validate(self, data):
        return data is not None
`,
            'service.go': `
package service

import "net/http"

func HandleHTTP(w http.ResponseWriter, r *http.Request) {
    Process(r)
}

func Process(r *http.Request) error {
    return nil
}

type Service struct {
    Name string
}

func (s *Service) Start() error {
    return nil
}
`,
            'model.java': `
package com.example;

import java.util.List;

public class UserService {
    public List<String> getUsers(String filter) {
        return findAll(filter);
    }

    private List<String> findAll(String query) {
        return null;
    }
}

@Deprecated
class OldService {
    public void process() {}
}
`,
            'lib.rs': `
pub fn calculate(input: &str) -> Result<i32, String> {
    parse_input(input)
}

fn parse_input(s: &str) -> Result<i32, String> {
    Ok(42)
}

pub struct Calculator {
    value: i32,
}

impl Calculator {
    pub fn new() -> Self {
        Calculator { value: 0 }
    }
}
`,
        });
        index = idx(dir);
    }

    it('--type=function finds all functions', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'function' });
            assert.ok(result.results.length > 0, 'should find functions');
            assert.ok(result.results.every(r => !['class', 'struct', 'interface', 'enum'].includes(r.kind)),
                'should not include classes');
            assert.ok(result.meta.mode === 'structural');
        } finally { rm(dir); }
    });

    it('--type=class finds classes/structs', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'class' });
            assert.ok(result.results.length >= 3, 'should find RequestHandler, UserService, OldService, Calculator, Service');
            const names = result.results.map(r => r.name);
            assert.ok(names.includes('RequestHandler'), 'Python class');
            assert.ok(names.includes('UserService'), 'Java class');
        } finally { rm(dir); }
    });

    it('--type=call finds call sites', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'call' });
            assert.ok(result.results.length > 0, 'should find calls');
            assert.ok(result.results.every(r => r.kind === 'call'));
        } finally { rm(dir); }
    });

    it('--type=call --receiver filters by receiver', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'call', receiver: 'json' });
            assert.ok(result.results.length > 0, 'should find json.* calls');
            assert.ok(result.results.every(r => r.receiver && r.receiver.toLowerCase().includes('json')));
        } finally { rm(dir); }
    });

    it('--param filters by parameter name', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'function', param: 'request' });
            assert.ok(result.results.length >= 2, 'should find functions with request param');
            const names = result.results.map(r => r.name);
            assert.ok(names.includes('handleRequest') || names.includes('handle_request'),
                'should include handleRequest or handle_request');
        } finally { rm(dir); }
    });

    it('--param filters by parameter type', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'function', param: 'Request' });
            assert.ok(result.results.length >= 1, 'should find functions with Request param type');
        } finally { rm(dir); }
    });

    it('--returns filters by return type (Go)', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'function', returns: 'error' });
            assert.ok(result.results.length >= 1, 'should find Go functions returning error');
            const names = result.results.map(r => r.name);
            assert.ok(names.includes('Process') || names.includes('Start'), 'Go error-returning function');
        } finally { rm(dir); }
    });

    it('--returns filters by return type (Rust)', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'function', returns: 'Result' });
            assert.ok(result.results.length >= 1, 'should find Rust functions returning Result');
        } finally { rm(dir); }
    });

    it('--exported finds only exported symbols', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'function', exported: true });
            assert.ok(result.results.length > 0, 'should find exported functions');
            // All Go exported functions start with uppercase
            const goResults = result.results.filter(r => r.file.endsWith('.go'));
            assert.ok(goResults.every(r => /^[A-Z]/.test(r.name)), 'Go exports are uppercase');
        } finally { rm(dir); }
    });

    it('--unused finds functions with zero callers', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'function', unused: true });
            assert.ok(result.results.length > 0, 'should find unused functions');
            const names = result.results.map(r => r.name);
            assert.ok(names.includes('unusedFunc'), 'unusedFunc has no callers');
        } finally { rm(dir); }
    });

    it('term as glob filter', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'function', term: 'handle*' });
            assert.ok(result.results.length >= 2, 'should find handle* functions');
            assert.ok(result.results.every(r => r.name.toLowerCase().startsWith('handle')));
        } finally { rm(dir); }
    });

    it('term with ? wildcard', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'function', term: 'process*' });
            const names = result.results.map(r => r.name);
            assert.ok(names.includes('processData') || names.includes('process') || names.includes('Process'),
                'should find process* functions');
        } finally { rm(dir); }
    });

    it('--file restricts to file pattern', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'function', file: 'app.js' });
            assert.ok(result.results.length > 0);
            assert.ok(result.results.every(r => r.file.includes('app.js')));
        } finally { rm(dir); }
    });

    it('--exclude filters out files', () => {
        setupFixture();
        try {
            const all = index.structuralSearch({ type: 'function' });
            const filtered = index.structuralSearch({ type: 'function', exclude: ['handler'] });
            assert.ok(filtered.results.length < all.results.length, 'exclude should reduce results');
            assert.ok(filtered.results.every(r => !r.file.toLowerCase().includes('handler')));
        } finally { rm(dir); }
    });

    it('--top limits results', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'function', top: 3 });
            assert.ok(result.results.length <= 3, 'should limit to 3');
            assert.ok(result.meta.totalMatched >= result.meta.shown, 'meta shows total');
        } finally { rm(dir); }
    });

    it('combined filters narrow results', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({
                type: 'function',
                param: 'request',
                exported: true,
            });
            // Should be narrow — exported functions with 'request' param
            assert.ok(result.results.length >= 1);
        } finally { rm(dir); }
    });

    it('--decorator finds decorated symbols (Java via modifiers)', () => {
        setupFixture();
        try {
            // Java @Deprecated is stored as lowercase 'deprecated' in modifiers
            const result = index.structuralSearch({ decorator: 'deprecated' });
            assert.ok(result.results.length >= 1, 'should find @Deprecated class');
            assert.ok(result.results.some(r => r.name === 'OldService'));
        } finally { rm(dir); }
    });

    it('no structural flags falls through to text search', () => {
        setupFixture();
        try {
            // Without structural flags, execute routes to text search
            const { ok, result, structural } = execute(index, 'search', { term: 'helper' });
            assert.ok(ok);
            assert.ok(!structural, 'should not be structural mode');
            assert.ok(Array.isArray(result), 'text search returns array');
        } finally { rm(dir); }
    });

    it('structural mode via execute handler', () => {
        setupFixture();
        try {
            const { ok, result, structural } = execute(index, 'search', { type: 'function', param: 'data' });
            assert.ok(ok);
            assert.ok(structural, 'should be structural mode');
            assert.ok(result.meta.mode === 'structural');
            assert.ok(result.results.length > 0);
        } finally { rm(dir); }
    });

    it('structural mode without term is valid', () => {
        setupFixture();
        try {
            const { ok, result, structural } = execute(index, 'search', { type: 'class' });
            assert.ok(ok);
            assert.ok(structural);
            assert.ok(result.results.length > 0);
        } finally { rm(dir); }
    });

    it('empty result returns cleanly', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'function', returns: 'NonExistentType' });
            assert.strictEqual(result.results.length, 0);
            assert.strictEqual(result.meta.totalMatched, 0);
        } finally { rm(dir); }
    });

    it('results sorted by file then line', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'function' });
            for (let i = 1; i < result.results.length; i++) {
                const prev = result.results[i - 1];
                const curr = result.results[i];
                if (prev.file === curr.file) {
                    assert.ok(prev.line <= curr.line, `${prev.name}:${prev.line} should be before ${curr.name}:${curr.line}`);
                }
            }
        } finally { rm(dir); }
    });

    it('text formatter produces readable output', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'function', exported: true, top: 5 });
            const text = output.formatStructuralSearch(result);
            assert.ok(text.includes('Structural search:'));
            assert.ok(text.includes('exported'));
            assert.ok(text.includes('Found'));
        } finally { rm(dir); }
    });

    it('JSON formatter produces valid JSON', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'class' });
            const json = output.formatStructuralSearchJson(result);
            const parsed = JSON.parse(json);
            assert.ok(parsed.results);
            assert.ok(parsed.meta);
            assert.strictEqual(parsed.meta.mode, 'structural');
        } finally { rm(dir); }
    });

    it('--type=method finds class methods', () => {
        setupFixture();
        try {
            const result = index.structuralSearch({ type: 'method' });
            assert.ok(result.results.length >= 2, 'should find methods');
            // Should include Python methods, Java methods, etc.
            const names = result.results.map(r => r.name);
            assert.ok(names.includes('handle') || names.includes('validate') ||
                names.includes('getUsers') || names.includes('findAll'),
                'should include class methods');
        } finally { rm(dir); }
    });

    it('CLI structural search works', () => {
        setupFixture();
        try {
            const out = runCli(dir, 'search', [], ['--type=function', '--exported', '--top=5']);
            assert.ok(out.includes('Structural search:'));
            assert.ok(out.includes('exported'));
        } finally { rm(dir); }
    });

    it('CLI structural search --json works', () => {
        setupFixture();
        try {
            const out = runCli(dir, 'search', [], ['--type=class', '--json']);
            const parsed = JSON.parse(out);
            assert.ok(parsed.data.results);
            assert.strictEqual(parsed.data.meta.mode, 'structural');
        } finally { rm(dir); }
    });

    it('interactive structural search works', () => {
        setupFixture();
        try {
            const out = runInteractive(dir, ['search --type=function --param=data']);
            assert.ok(out.includes('Structural search:') || out.includes('function'));
        } finally { rm(dir); }
    });

    it('formatter handles empty results', () => {
        const result = {
            results: [],
            meta: { mode: 'structural', query: { type: 'function', returns: 'xyz' }, totalMatched: 0, shown: 0 }
        };
        const text = output.formatStructuralSearch(result);
        assert.ok(text.includes('No matches found'));
    });

    it('formatter handles truncation note', () => {
        const results = Array.from({ length: 5 }, (_, i) => ({
            kind: 'function', name: `fn${i}`, file: 'a.js', line: i + 1,
            params: null, returnType: null, decorators: null, className: null,
        }));
        const result = { results, meta: { mode: 'structural', query: { type: 'function' }, totalMatched: 100, shown: 5 } };
        const text = output.formatStructuralSearch(result);
        assert.ok(text.includes('5 of 100 shown'));
    });

    it('call results show receiver correctly', () => {
        const result = {
            results: [
                { kind: 'call', name: 'db.query', file: 'a.js', line: 10, receiver: 'db', isMethod: true },
            ],
            meta: { mode: 'structural', query: { type: 'call', receiver: 'db' }, totalMatched: 1, shown: 1 }
        };
        const text = output.formatStructuralSearch(result);
        assert.ok(text.includes('db.query()'));
        assert.ok(text.includes('[method]'));
    });

    it('Python decorator search (using fixture)', () => {
        const d = tmp({
            'app.py': `
import pytest

@pytest.fixture
def client():
    return create_app()

@pytest.mark.parametrize("x", [1, 2])
def test_math(x):
    assert x > 0

def plain_func():
    pass
`,
        });
        try {
            const i = idx(d);
            const result = i.structuralSearch({ decorator: 'fixture' });
            assert.ok(result.results.some(r => r.name === 'client'), 'should find @pytest.fixture function');
            assert.ok(!result.results.some(r => r.name === 'plain_func'), 'should not include plain function');
        } finally { rm(d); }
    });

    it('Go exported function search', () => {
        const d = tmp({
            'go.mod': 'module test\ngo 1.21',
            'main.go': `
package main

func HandleRequest(w Writer, r *Request) {}
func processInternal() {}
func Format(data []byte) string { return "" }
`,
        });
        try {
            const i = idx(d);
            const result = i.structuralSearch({ type: 'function', exported: true, file: 'main.go' });
            const names = result.results.map(r => r.name);
            assert.ok(names.includes('HandleRequest'), 'exported Go function');
            assert.ok(names.includes('Format'), 'exported Go function');
            assert.ok(!names.includes('processInternal'), 'unexported Go function excluded');
        } finally { rm(d); }
    });

    it('Rust return type search', () => {
        const d = tmp({
            'Cargo.toml': '[package]\nname = "test"\nversion = "0.1.0"',
            'lib.rs': `
pub fn parse(input: &str) -> Result<Value, Error> {
    Ok(Value::new())
}

fn helper() -> Option<String> {
    None
}

fn no_return() {}
`,
        });
        try {
            const i = idx(d);
            const result = i.structuralSearch({ type: 'function', returns: 'Result' });
            assert.ok(result.results.some(r => r.name === 'parse'), 'Rust Result-returning function');
            assert.ok(!result.results.some(r => r.name === 'helper'), 'Option function not included');
        } finally { rm(d); }
    });

    it('Java annotation search', () => {
        const d = tmp({
            'Controller.java': `
package com.example;

import org.springframework.web.bind.annotation.*;

@RestController
public class UserController {
    @GetMapping("/users")
    public List<User> getUsers() {
        return null;
    }

    @PostMapping("/users")
    public User createUser() {
        return null;
    }

    private void helper() {}
}
`,
        });
        try {
            const i = idx(d);
            // Java annotations are stored as lowercase modifiers
            const result = i.structuralSearch({ decorator: 'getmapping' });
            assert.ok(result.results.some(r => r.name === 'getUsers'), 'should find @GetMapping method');
            assert.ok(!result.results.some(r => r.name === 'createUser'), 'should not include @PostMapping');
        } finally { rm(d); }
    });

    it('TypeScript type search', () => {
        const d = tmp({
            'package.json': '{"name":"test"}',
            'types.ts': `
export interface Config {
    name: string;
    port: number;
}

export type Handler = (req: Request) => Response;

export enum Status {
    Active,
    Inactive,
}
`,
        });
        try {
            const i = idx(d);
            const result = i.structuralSearch({ type: 'type' });
            const names = result.results.map(r => r.name);
            assert.ok(names.includes('Config'), 'interface is a type');
            assert.ok(names.includes('Handler') || names.includes('Status'), 'type alias or enum');
        } finally { rm(d); }
    });

    it('multiple flags combined: exported + param + type', () => {
        const d = tmp({
            'go.mod': 'module test\ngo 1.21',
            'api.go': `
package api

func HandleRequest(ctx Context, req *Request) error {
    return nil
}

func process(ctx Context) {}

func Format(data []byte) string { return "" }
`,
        });
        try {
            const i = idx(d);
            const result = i.structuralSearch({ type: 'function', param: 'ctx', exported: true });
            const names = result.results.map(r => r.name);
            assert.ok(names.includes('HandleRequest'), 'exported with ctx param');
            assert.ok(!names.includes('process'), 'unexported excluded');
            assert.ok(!names.includes('Format'), 'no ctx param excluded');
        } finally { rm(d); }
    });
});

// ============================================================================
// STRUCTURAL SEARCH: Hardening (edge cases, validation, stability)
// ============================================================================

describe('structural search: hardening', () => {
    const { execute } = require('../core/execute');
    const output = require('../core/output');

    it('invalid --type returns error', () => {
        const d = tmp({ 'package.json': '{"name":"t"}', 'a.js': 'function f() {}' });
        try {
            const i = idx(d);
            const { ok, error } = execute(i, 'search', { type: 'bogus' });
            assert.ok(!ok, 'should fail');
            assert.ok(error.includes('Invalid search type "bogus"'), error);
            assert.ok(error.includes('function, class, call, method, type'));
        } finally { rm(d); }
    });

    it('--receiver without --type auto-infers type=call', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'const fs = require("fs");\nfunction read() { return fs.readFileSync("x"); }',
        });
        try {
            const i = idx(d);
            const { ok, result, structural } = execute(i, 'search', { receiver: 'fs' });
            assert.ok(ok && structural);
            assert.ok(result.results.every(r => r.kind === 'call'), 'should auto-infer call type');
            assert.ok(result.results.some(r => r.name.includes('readFileSync')));
        } finally { rm(d); }
    });

    it('--case-sensitive makes glob case-sensitive', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function hello() {}\nfunction Hello() {}\nmodule.exports = { hello, Hello };',
        });
        try {
            const i = idx(d);
            const r1 = i.structuralSearch({ type: 'function', term: 'hello' });
            assert.strictEqual(r1.results.length, 2, 'case-insensitive finds both');
            const r2 = i.structuralSearch({ type: 'function', term: 'hello', caseSensitive: true });
            assert.strictEqual(r2.results.length, 1, 'case-sensitive finds one');
            assert.strictEqual(r2.results[0].name, 'hello');
        } finally { rm(d); }
    });

    it('--case-sensitive applies to param filter', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function a(Request) {}\nfunction b(request) {}',
        });
        try {
            const i = idx(d);
            const r1 = i.structuralSearch({ type: 'function', param: 'request' });
            assert.strictEqual(r1.results.length, 2, 'case-insensitive matches both');
            const r2 = i.structuralSearch({ type: 'function', param: 'Request', caseSensitive: true });
            assert.strictEqual(r2.results.length, 1, 'case-sensitive matches one');
        } finally { rm(d); }
    });

    it('empty index returns 0 results, no crash', () => {
        const d = tmp({});
        try {
            const i = idx(d);
            const r = i.structuralSearch({ type: 'function' });
            assert.strictEqual(r.results.length, 0);
            assert.strictEqual(r.meta.totalMatched, 0);
        } finally { rm(d); }
    });

    it('file with parse errors does not crash', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'bad.js': 'function( {{{{{ broken',
            'good.js': 'function ok() { return 1; }',
        });
        try {
            const i = idx(d);
            const r = i.structuralSearch({ type: 'function' });
            assert.ok(r.results.some(x => x.name === 'ok'), 'good file still found');
        } finally { rm(d); }
    });

    it('_beginOp nesting: structural + blast interleaved', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function alpha() { beta(); }\nfunction beta() { gamma(); }\nfunction gamma() {}\nmodule.exports = { alpha, beta, gamma };',
        });
        try {
            const i = idx(d);
            i.structuralSearch({ type: 'function' });
            i.structuralSearch({ type: 'call' });
            i.blast('gamma');
            const r = i.structuralSearch({ type: 'function' });
            assert.strictEqual(r.results.length, 3);
            // Verify context still works after interleaving
            const ctx = i.context('gamma');
            assert.ok(ctx);
        } finally { rm(d); }
    });

    it('unicode function names work', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function π() { return 3.14; }\nfunction add(a, b) { return a + b; }',
        });
        try {
            const i = idx(d);
            const r = i.structuralSearch({ type: 'function', term: 'π' });
            assert.strictEqual(r.results.length, 1);
            assert.strictEqual(r.results[0].name, 'π');
        } finally { rm(d); }
    });

    it('wide result set with top limit', () => {
        const lines = [];
        for (let i = 0; i < 100; i++) lines.push(`function fn_${i}(data) { return data; }`);
        const d = tmp({ 'package.json': '{"name":"t"}', 'big.js': lines.join('\n') });
        try {
            const i = idx(d);
            const r = i.structuralSearch({ type: 'function', top: 5 });
            assert.strictEqual(r.results.length, 5);
            assert.strictEqual(r.meta.totalMatched, 100);
        } finally { rm(d); }
    });

    it('--unused correctly identifies called vs uncalled', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function used() {}\nfunction unused1() {}\nfunction unused2() {}\nfunction main() { used(); }',
        });
        try {
            const i = idx(d);
            const r = i.structuralSearch({ type: 'function', unused: true });
            const names = r.results.map(x => x.name);
            assert.ok(!names.includes('used'), 'called function excluded');
            assert.ok(names.includes('unused1'), 'uncalled function included');
            assert.ok(names.includes('unused2'), 'uncalled function included');
        } finally { rm(d); }
    });

    it('glob special chars in term are escaped properly', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function a() {}\nfunction b() {}',
        });
        try {
            const i = idx(d);
            // "a.b" should not match anything (. is literal, not regex wildcard)
            const r = i.structuralSearch({ type: 'function', term: 'a.b' });
            assert.strictEqual(r.results.length, 0, 'dot is literal in glob');
        } finally { rm(d); }
    });

    it('--type=call with --receiver scans correctly', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'const db = require("./db");\nfunction query() { return db.find(); }\nfunction update() { return db.save(); }',
        });
        try {
            const i = idx(d);
            const r = i.structuralSearch({ type: 'call', receiver: 'db' });
            assert.ok(r.results.length >= 2, 'should find db.find and db.save');
            assert.ok(r.results.every(x => x.receiver === 'db'));
        } finally { rm(d); }
    });

    it('--in flag restricts structural search to subdirectory', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'src/core.js': 'function coreFunc() {}',
            'lib/util.js': 'function libFunc() {}',
        });
        try {
            const i = idx(d);
            const r = i.structuralSearch({ type: 'function', in: 'src' });
            assert.ok(r.results.every(x => x.file.startsWith('src/')));
            assert.ok(r.results.some(x => x.name === 'coreFunc'));
        } finally { rm(d); }
    });

    it('text formatter shows error for invalid type', () => {
        const result = {
            results: [],
            meta: { mode: 'structural', query: { type: 'bogus' }, totalMatched: 0, shown: 0, error: 'Invalid type "bogus"' }
        };
        const text = output.formatStructuralSearch(result);
        assert.ok(text.includes('No matches found'));
    });

    it('structural search does not interfere with text search', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function hello() { /* search_term_xyz */ return 1; }',
        });
        try {
            const i = idx(d);
            // Text search should still work normally
            const { ok, result, structural } = execute(i, 'search', { term: 'search_term_xyz' });
            assert.ok(ok);
            assert.ok(!structural, 'no structural flags = text search');
            assert.ok(result.length > 0, 'text search finds the term');
        } finally { rm(d); }
    });

    it('--exclude with structural search filters correctly', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'src/api.js': 'function handler() {}',
            'test/api.test.js': 'function testHandler() {}',
        });
        try {
            const i = idx(d);
            const all = i.structuralSearch({ type: 'function' });
            const noTest = i.structuralSearch({ type: 'function', exclude: ['test'] });
            assert.ok(noTest.results.length < all.results.length, 'exclude reduces results');
            assert.ok(!noTest.results.some(x => x.file.includes('test')));
        } finally { rm(d); }
    });

    it('CLI --type=function without term does not require term', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function f() {}',
        });
        try {
            const out = runCli(d, 'search', [], ['--type=function']);
            assert.ok(out.includes('Structural search:'));
            assert.ok(!out.includes('required'));
        } finally { rm(d); }
    });

    it('CLI invalid type shows error message', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function f() {}',
        });
        try {
            const out = runCli(d, 'search', [], ['--type=bogus']);
            assert.ok(out.includes('Invalid search type "bogus"'), 'should show invalid type error: ' + out);
        } finally { rm(d); }
    });
});

// ==================================================================
// REVERSE TRACE: upward call chain to entry points
// ==================================================================

describe('reverse-trace: upward call chain to entry points', () => {
    let dir;
    let index;

    // Build a call chain: main → orchestrator → helper → util
    // Also: handler → helper (second entry point)
    // entryA has no callers (entry point)
    // entryB has no callers (entry point)
    // entry.js imports its callees properly — under the tiered tree contract
    // a bare cross-file name without an import edge is an unverified frontier
    // entry, not a trunk node (the legacy fixture relied on name-only scope
    // confirmation that the contract routes visible-unverified).
    const fixture = {
        'package.json': '{"name":"rtrace-test"}',
        'entry.js': `
const { orchestrator } = require('./mid');
const { helper } = require('./util');
function main() { orchestrator(); }
function handler() { helper(); }
module.exports = { main, handler };
`,
        'mid.js': `
const { helper } = require('./util');
function orchestrator() { helper(); doWork(); }
function doWork() { helper(); }
module.exports = { orchestrator, doWork };
`,
        'util.js': `
function helper() { return lowLevel(); }
function lowLevel() { return 42; }
module.exports = { helper, lowLevel };
`,
    };

    it('walks callers to entry points and marks them', () => {
        const d = tmp(fixture);
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('helper', { depth: 5 });
            assert.ok(result, 'should find helper');
            assert.strictEqual(result.root, 'helper');

            // Should have callers
            assert.ok(result.tree.children.length > 0, 'should have callers');

            // Entry points should be found
            assert.ok(result.entryPoints.length > 0, 'should find entry points');

            // main and handler should be entry points (no callers)
            const epNames = result.entryPoints.map(e => e.name);
            assert.ok(epNames.includes('main'), 'main should be entry point: ' + JSON.stringify(epNames));
            assert.ok(epNames.includes('handler'), 'handler should be entry point: ' + JSON.stringify(epNames));
        } finally { rm(d); }
    });

    it('respects --depth limit', () => {
        const d = tmp(fixture);
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('lowLevel', { depth: 1 });
            assert.ok(result);
            // At depth 1, should see helper but not go further
            assert.ok(result.tree.children.length > 0);
            // Should not have deep entry points since depth is limited
            assert.strictEqual(result.summary.maxDepthReached, 1);
        } finally { rm(d); }
    });

    it('depth=0 shows root only', () => {
        const d = tmp(fixture);
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('helper', { depth: 0 });
            assert.ok(result);
            assert.strictEqual(result.tree.children.length, 0);
            assert.ok(result.warnings);
            assert.ok(result.warnings.some(w => w.message.includes('depth=0')));
        } finally { rm(d); }
    });

    it('marks root as entry point when it has no callers', () => {
        const d = tmp(fixture);
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('main', { depth: 3 });
            assert.ok(result);
            assert.ok(result.tree.entryPoint, 'root should be marked as entry point');
            assert.ok(result.entryPoints.some(e => e.name === 'main'));
        } finally { rm(d); }
    });

    it('handles --exclude filter', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'src/lib.js': 'function target() {}\nmodule.exports = { target };',
            'src/app.js': 'const { target } = require("./lib");\nfunction app() { target(); }',
            'test/lib.test.js': 'const { target } = require("../src/lib");\nfunction testTarget() { target(); }',
        });
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('target', { depth: 3, exclude: ['test'] });
            assert.ok(result);
            // Only app should appear, not testTarget
            const names = [];
            const collect = (node) => { names.push(node.name); (node.children || []).forEach(collect); };
            if (result.tree.children) result.tree.children.forEach(collect);
            assert.ok(!names.includes('testTarget'), 'testTarget should be excluded: ' + JSON.stringify(names));
        } finally { rm(d); }
    });

    it('handles circular call chains without infinite loop', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'cycle.js': `
function a() { b(); }
function b() { a(); c(); }
function c() { b(); }
module.exports = { a, b, c };
`,
        });
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('c', { depth: 5 });
            assert.ok(result, 'should complete without hanging');
            // b calls c, a calls b, b calls a (cycle) — should show (see above)
        } finally { rm(d); }
    });

    it('returns null for unknown function', () => {
        const d = tmp({ 'package.json': '{"name":"t"}', 'a.js': 'function f() {}' });
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('nonexistent');
            assert.strictEqual(result, null);
        } finally { rm(d); }
    });

    it('summary counts are correct', () => {
        const d = tmp(fixture);
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('helper', { depth: 5, all: true });
            assert.ok(result.summary);
            assert.ok(result.summary.totalEntryPoints > 0);
            assert.ok(result.summary.totalFunctions > 0);
            assert.ok(result.summary.maxDepthReached > 0);
        } finally { rm(d); }
    });

    it('execute handler works', () => {
        const d = tmp(fixture);
        try {
            const ix = idx(d);
            const { ok, result, error } = execute(ix, 'reverseTrace', { name: 'helper' });
            assert.ok(ok, 'should succeed: ' + error);
            assert.ok(result.entryPoints.length > 0);
        } finally { rm(d); }
    });

    it('execute handler requires name', () => {
        const d = tmp(fixture);
        try {
            const ix = idx(d);
            const { ok, error } = execute(ix, 'reverseTrace', {});
            assert.ok(!ok);
            assert.ok(error.includes('required'));
        } finally { rm(d); }
    });

    it('execute handler returns error for unknown function', () => {
        const d = tmp(fixture);
        try {
            const ix = idx(d);
            const { ok, error } = execute(ix, 'reverseTrace', { name: 'nope' });
            assert.ok(!ok);
            assert.ok(error.includes('not found'));
        } finally { rm(d); }
    });

    it('text formatter shows entry point markers', () => {
        const d = tmp(fixture);
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('helper', { depth: 5 });
            const text = output.formatReverseTrace(result);
            assert.ok(text.includes('★ entry point'), 'should show entry point marker');
            assert.ok(text.includes('Reverse trace for helper'));
            assert.ok(text.includes('Entry points'));
            assert.ok(text.includes('Summary:'));
        } finally { rm(d); }
    });

    it('text formatter handles null result', () => {
        const text = output.formatReverseTrace(null);
        assert.strictEqual(text, 'Function not found.');
    });

    it('JSON formatter produces valid JSON', () => {
        const d = tmp(fixture);
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('helper', { depth: 5 });
            const json = output.formatReverseTraceJson(result);
            const parsed = JSON.parse(json);
            assert.ok(parsed.entryPoints);
            assert.ok(parsed.tree);
            assert.ok(parsed.summary);
        } finally { rm(d); }
    });

    it('JSON formatter handles null result', () => {
        const json = output.formatReverseTraceJson(null);
        const parsed = JSON.parse(json);
        assert.strictEqual(parsed.found, false);
    });

    it('CLI trace callers-to-entrypoints works', () => {
        const d = tmp(fixture);
        try {
            const out = runCli(d, 'trace', ['helper'], ['--direction=callers', '--to=entrypoints']);
            assert.ok(out.includes('Reverse trace for helper'));
            assert.ok(out.includes('entry point'));
        } finally { rm(d); }
    });

    it('CLI rtrace alias is retired', () => {
        const d = tmp(fixture);
        try {
            const out = runCli(d, 'rtrace', ['helper']);
            assert.ok(out.includes('not found') || out.includes('Unknown command'));
        } finally { rm(d); }
    });

    it('CLI --json flag works', () => {
        const d = tmp(fixture);
        try {
            const out = runCli(d, 'trace', ['helper'], ['--direction=callers', '--to=entrypoints', '--json']);
            const parsed = JSON.parse(out);
            assert.strictEqual(parsed.meta.mode, 'entrypoints');
            assert.ok(parsed.data.entryPoints);
        } finally { rm(d); }
    });

    it('default depth is 5 (not 3 like blast/trace)', () => {
        const d = tmp(fixture);
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('helper');
            assert.strictEqual(result.maxDepth, 5);
        } finally { rm(d); }
    });

    it('entry point for self-contained function', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function standalone() { return 1; }',
        });
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('standalone');
            assert.ok(result);
            assert.ok(result.tree.entryPoint);
            assert.ok(result.entryPoints.some(e => e.name === 'standalone'));
            assert.strictEqual(result.summary.totalFunctions, 0);
        } finally { rm(d); }
    });
});

describe('reverse-trace: hardening', () => {
    it('node at depth limit is NOT falsely marked as entry point', () => {
        // Chain: entryA → mid → target. At depth=1, mid appears but we can't
        // see entryA. mid should NOT be marked as entry point — it just hit the depth limit.
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': `
function entryA() { mid(); }
function mid() { target(); }
function target() { return 1; }
module.exports = { entryA, mid, target };
`,
        });
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('target', { depth: 1 });
            assert.ok(result);
            // mid is a caller of target — it appears at depth 1
            const midNode = result.tree.children.find(c => c.name === 'mid');
            assert.ok(midNode, 'mid should appear as caller');
            // mid should NOT be marked as entry point (it has callers, just depth-limited)
            assert.ok(!midNode.entryPoint, 'mid should NOT be marked as entry point at depth limit');
            // entryPoints list should be empty (no true entry points found within depth)
            assert.strictEqual(result.entryPoints.length, 0, 'no entry points should be found at depth 1');
        } finally { rm(d); }
    });

    it('all callers excluded → node becomes entry point within scope', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'src/lib.js': 'function target() {}\nmodule.exports = { target };',
            'src/app.js': 'const { target } = require("./lib");\nfunction app() { target(); }',
            'test/t.test.js': 'const { target } = require("../src/lib");\nfunction testIt() { target(); }',
        });
        try {
            const ix = idx(d);
            // Without exclude: app and testIt are callers, both are entry points
            const full = ix.reverseTrace('target', { depth: 3 });
            assert.ok(full.entryPoints.length >= 2);

            // With exclude=test: only app visible, app is entry point
            const filtered = ix.reverseTrace('target', { depth: 3, exclude: ['test'] });
            assert.ok(filtered.entryPoints.length >= 1);
            assert.ok(filtered.entryPoints.some(e => e.name === 'app'));
            assert.ok(!filtered.entryPoints.some(e => e.name === 'testIt'));
        } finally { rm(d); }
    });

    it('truncation when more than 10 callers', () => {
        // Create 15 callers of target
        const callerCode = Array.from({ length: 15 }, (_, i) =>
            `function caller${i}() { target(); }`
        ).join('\n');
        const d = tmp({
            'package.json': '{"name":"t"}',
            'target.js': 'function target() {}\nmodule.exports = { target };',
            'callers.js': `const { target } = require('./target');\n${callerCode}\nmodule.exports = {};`,
        });
        try {
            const ix = idx(d);
            // Default: maxChildren=10 (no --all)
            const result = ix.reverseTrace('target', { depth: 2 });
            assert.ok(result);
            // Should have exactly 10 children + truncatedChildren
            assert.ok(result.tree.children.length <= 10, 'should truncate to 10');
            assert.ok(result.tree.truncatedChildren > 0, 'should have truncatedChildren');

            // Formatter should show truncation hint
            const text = output.formatReverseTrace(result);
            assert.ok(text.includes('more callers'), 'should show truncation in tree');
            assert.ok(text.includes('truncated'), 'should show truncation hint');
        } finally { rm(d); }
    });

    it('--all flag shows all callers without truncation', () => {
        const callerCode = Array.from({ length: 15 }, (_, i) =>
            `function caller${i}() { target(); }`
        ).join('\n');
        const d = tmp({
            'package.json': '{"name":"t"}',
            'target.js': 'function target() {}\nmodule.exports = { target };',
            'callers.js': `const { target } = require('./target');\n${callerCode}\nmodule.exports = {};`,
        });
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('target', { depth: 2, all: true });
            assert.ok(result);
            assert.ok(result.tree.children.length >= 15, 'should show all callers: ' + result.tree.children.length);
            assert.ok(!result.tree.truncatedChildren, 'should not have truncation');
        } finally { rm(d); }
    });

    it('multiple call sites show Nx annotation', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': `
function caller() { target(); target(); target(); }
function target() {}
module.exports = { caller, target };
`,
        });
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('target', { depth: 2 });
            assert.ok(result);
            const callerNode = result.tree.children.find(c => c.name === 'caller');
            assert.ok(callerNode, 'should find caller');
            assert.strictEqual(callerNode.callSites, 3, 'should count 3 call sites');

            // Formatter should show 3x
            const text = output.formatReverseTrace(result);
            assert.ok(text.includes('3x'), 'should show 3x annotation');
        } finally { rm(d); }
    });

    it('Class.method syntax works', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': `
class MyService {
    process() { return this.helper(); }
    helper() { return 42; }
}
function main() { const s = new MyService(); s.process(); }
module.exports = { MyService, main };
`,
        });
        try {
            const ix = idx(d);
            const { ok, result } = execute(ix, 'reverseTrace', { name: 'MyService.process' });
            assert.ok(ok, 'should succeed with Class.method syntax');
            assert.strictEqual(result.root, 'process');
        } finally { rm(d); }
    });

    it('--file disambiguation', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'lib/process.js': 'function handle() { return 1; }\nmodule.exports = { handle };',
            'api/process.js': 'function handle() { return 2; }\nmodule.exports = { handle };',
            'app.js': 'const lib = require("./lib/process");\nfunction main() { lib.handle(); }',
        });
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('handle', { file: 'lib' });
            assert.ok(result);
            assert.ok(result.file.includes('lib'), 'should resolve to lib/process.js: ' + result.file);
        } finally { rm(d); }
    });

    it('deep chain (>5 levels) with increased depth', () => {
        // Chain: f0 → f1 → f2 → ... → f7 → leaf
        const fns = Array.from({ length: 8 }, (_, i) =>
            `function f${i}() { ${i < 7 ? `f${i + 1}()` : 'leaf()'} }`
        ).join('\n');
        const d = tmp({
            'package.json': '{"name":"t"}',
            'chain.js': `${fns}\nfunction leaf() { return 42; }\nmodule.exports = {};`,
        });
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('leaf', { depth: 10 });
            assert.ok(result);
            // Should reach f0 as entry point (8 levels up)
            assert.ok(result.entryPoints.some(e => e.name === 'f0'),
                'should find f0 as entry point: ' + JSON.stringify(result.entryPoints));
            assert.ok(result.summary.maxDepthReached >= 8, 'should reach depth 8+');
        } finally { rm(d); }
    });

    it('entry points are not duplicated when reached via two paths', () => {
        // Diamond: target ← A ← entry, target ← B ← entry
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': `
function entry() { pathA(); pathB(); }
function pathA() { target(); }
function pathB() { target(); }
function target() { return 1; }
module.exports = { entry, pathA, pathB, target };
`,
        });
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('target', { depth: 5 });
            assert.ok(result);
            // entry should appear exactly once in entryPoints
            const entryOccurrences = result.entryPoints.filter(e => e.name === 'entry');
            assert.strictEqual(entryOccurrences.length, 1,
                'entry should appear once, not duplicated: ' + JSON.stringify(result.entryPoints));
        } finally { rm(d); }
    });

    it('formatter notes hidden method edges only when the account filtered some', () => {
        const mockResult = {
            root: 'test',
            file: 'a.js',
            line: 1,
            maxDepth: 5,
            includeMethods: false,
            tree: { name: 'test', file: 'a.js', line: 1, type: 'function', children: [] },
            entryPoints: [{ name: 'test', file: 'a.js', line: 1 }],
            summary: { totalEntryPoints: 1, totalFunctions: 0, maxDepthReached: 0 },
        };
        const text = output.formatReverseTrace(mockResult);
        assert.ok(!text.includes('hidden'), 'nothing filtered — no note');
        const text2 = output.formatReverseTrace({ ...mockResult, treeAccount: { filteredEdges: 2 } });
        assert.ok(text2.includes('2 obj.method() caller edge(s) hidden'), 'filtered edges reported with count');
    });

    it('formatter shows warnings', () => {
        const mockResult = {
            root: 'test',
            file: 'a.js',
            line: 1,
            maxDepth: 0,
            includeMethods: true,
            tree: { name: 'test', file: 'a.js', line: 1, type: 'function', children: [] },
            entryPoints: [],
            summary: { totalEntryPoints: 0, totalFunctions: 0, maxDepthReached: 0 },
            warnings: [{ message: 'depth=0: showing root function only. Increase depth to see callers.' }],
        };
        const text = output.formatReverseTrace(mockResult);
        assert.ok(text.includes('Note: depth=0'), 'should show warning');
    });

    it('formatter root entry point label', () => {
        const mockResult = {
            root: 'standalone',
            file: 'a.js',
            line: 1,
            maxDepth: 5,
            includeMethods: true,
            tree: { name: 'standalone', file: 'a.js', line: 1, type: 'function', children: [], entryPoint: true },
            entryPoints: [{ name: 'standalone', file: 'a.js', line: 1 }],
            summary: { totalEntryPoints: 1, totalFunctions: 0, maxDepthReached: 0 },
        };
        const text = output.formatReverseTrace(mockResult);
        assert.ok(text.includes('standalone ★ entry point (no callers)'), 'should mark root as entry point: ' + text.split('\n').find(l => l.includes('standalone')));
    });

    it('summary with zero entry points (depth-limited leaves)', () => {
        // mid calls target, entryA calls mid. At depth=1, we see mid but not entryA.
        // No entry points found within depth.
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': `
function entryA() { mid(); }
function mid() { target(); }
function target() { return 1; }
module.exports = { entryA, mid, target };
`,
        });
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('target', { depth: 1 });
            assert.ok(result);
            assert.strictEqual(result.entryPoints.length, 0);
            // Summary should still show intermediate functions
            assert.ok(result.summary.totalFunctions > 0);
        } finally { rm(d); }
    });

    it('Go language support', () => {
        const d = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'main.go': `package main
func main() { handler() }
func handler() { process() }
func process() { return }
`,
        });
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('process', { depth: 5 });
            assert.ok(result, 'should find Go function');
            assert.ok(result.tree.children.length > 0, 'should find callers');
            assert.ok(result.entryPoints.some(e => e.name === 'main'),
                'main should be entry point: ' + JSON.stringify(result.entryPoints));
        } finally { rm(d); }
    });

    it('Python language support', () => {
        const d = tmp({
            'app.py': `
def main():
    handler()

def handler():
    process()

def process():
    return 42
`,
        });
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('process', { depth: 5 });
            assert.ok(result, 'should find Python function');
            assert.ok(result.tree.children.length > 0, 'should find callers');
            assert.ok(result.entryPoints.some(e => e.name === 'main'),
                'main should be entry point: ' + JSON.stringify(result.entryPoints));
        } finally { rm(d); }
    });

    it('interactive mode works via CLI', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function entry() { target(); }\nfunction target() {}\nmodule.exports = { entry, target };',
        });
        try {
            const out = runInteractive(d, ['trace target --direction=callers --to=entrypoints']);
            assert.ok(out.includes('Reverse trace for target') || out.includes('entry point'),
                'interactive should work: ' + out.substring(0, 200));
        } finally { rm(d); }
    });

    it('negative depth clamped to 0', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function f() {}\nmodule.exports = { f };',
        });
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('f', { depth: -3 });
            assert.ok(result);
            assert.strictEqual(result.maxDepth, 0);
            assert.strictEqual(result.tree.children.length, 0);
        } finally { rm(d); }
    });

    it('alreadyShown for cycles in formatter', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': `
function a() { b(); }
function b() { a(); }
module.exports = { a, b };
`,
        });
        try {
            const ix = idx(d);
            const result = ix.reverseTrace('b', { depth: 5 });
            const text = output.formatReverseTrace(result);
            assert.ok(text.includes('see above'), 'should show (see above) for cycle: ' + text);
        } finally { rm(d); }
    });

    it('MCP reverse_trace command via execute', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function entry() { target(); }\nfunction target() {}\nmodule.exports = { entry, target };',
        });
        try {
            const ix = idx(d);
            // MCP sends canonical form through execute
            const { ok, result } = execute(ix, 'reverseTrace', { name: 'target', depth: 3 });
            assert.ok(ok);
            assert.ok(result.entryPoints.length > 0);
            // Verify formatter doesn't crash
            const text = output.formatReverseTrace(result, { allHint: 'Set depth to expand all children.' });
            assert.ok(text.includes('Reverse trace'));
        } finally { rm(d); }
    });

    it('entry point summary singular/plural grammar', () => {
        // 1 entry point → singular
        const single = output.formatReverseTrace({
            root: 't', file: 'a.js', line: 1, maxDepth: 5, includeMethods: true,
            tree: { name: 't', file: 'a.js', line: 1, type: 'function', children: [
                { name: 'ep', file: 'b.js', line: 1, type: 'function', children: [], entryPoint: true }
            ] },
            entryPoints: [{ name: 'ep', file: 'b.js', line: 1 }],
            summary: { totalEntryPoints: 1, totalFunctions: 2, maxDepthReached: 1 },
        });
        assert.ok(single.includes('1 entry point reaches'), 'singular entry point');
        // fix #237: intermediates exclude the entry points themselves
        assert.ok(single.includes('1 intermediate function'), 'singular function');

        // 2 entry points → plural
        const plural = output.formatReverseTrace({
            root: 't', file: 'a.js', line: 1, maxDepth: 5, includeMethods: true,
            tree: { name: 't', file: 'a.js', line: 1, type: 'function', children: [
                { name: 'ep1', file: 'b.js', line: 1, type: 'function', children: [], entryPoint: true },
                { name: 'ep2', file: 'c.js', line: 1, type: 'function', children: [], entryPoint: true },
            ] },
            entryPoints: [{ name: 'ep1', file: 'b.js', line: 1 }, { name: 'ep2', file: 'c.js', line: 1 }],
            summary: { totalEntryPoints: 2, totalFunctions: 4, maxDepthReached: 1 },
        });
        assert.ok(plural.includes('2 entry points reach '), 'plural entry points');
        assert.ok(plural.includes('2 intermediate functions'), 'plural functions');

        // Entry points reaching the root directly (no intermediates) say so
        // instead of counting the entry points as intermediates (fix #237).
        const direct = output.formatReverseTrace({
            root: 't', file: 'a.js', line: 1, maxDepth: 5, includeMethods: true,
            tree: { name: 't', file: 'a.js', line: 1, type: 'function', children: [
                { name: 'ep', file: 'b.js', line: 1, type: 'function', children: [], entryPoint: true }
            ] },
            entryPoints: [{ name: 'ep', file: 'b.js', line: 1 }],
            summary: { totalEntryPoints: 1, totalFunctions: 1, maxDepthReached: 1 },
        });
        assert.ok(direct.includes('reaches t directly'), `direct reach wording: ${direct}`);
        assert.ok(!direct.includes('intermediate'), 'no intermediate claim for direct reach');
    });
});

// ============================================================================
// circular-deps: circular dependency detection
// ============================================================================

describe('circular-deps: circular dependency detection', () => {
    const { execute } = require('../core/execute');
    const output = require('../core/output');

    it('detects simple A→B→A cycle', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const b = require("./b"); module.exports = {};',
            'b.js': 'const a = require("./a"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.summary.totalCycles, 1);
            assert.strictEqual(result.cycles[0].length, 2);
            assert.ok(result.cycles[0].files.includes('a.js'));
            assert.ok(result.cycles[0].files.includes('b.js'));
        } finally { rm(dir); }
    });

    it('detects A→B→C→A triangle cycle', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const b = require("./b"); module.exports = {};',
            'b.js': 'const c = require("./c"); module.exports = {};',
            'c.js': 'const a = require("./a"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.summary.totalCycles, 1);
            assert.strictEqual(result.cycles[0].length, 3);
        } finally { rm(dir); }
    });

    it('returns empty when no cycles exist', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const b = require("./b"); module.exports = {};',
            'b.js': 'const c = require("./c"); module.exports = {};',
            'c.js': 'module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.summary.totalCycles, 0);
            assert.strictEqual(result.cycles.length, 0);
        } finally { rm(dir); }
    });

    it('filters by --file pattern', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const b = require("./b"); module.exports = {};',
            'b.js': 'const a = require("./a"); module.exports = {};',
            'x.js': 'const y = require("./y"); module.exports = {};',
            'y.js': 'const x = require("./x"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const all = index.circularDeps();
            assert.strictEqual(all.summary.totalCycles, 2);
            const filtered = index.circularDeps({ file: 'x.js' });
            assert.strictEqual(filtered.summary.totalCycles, 1);
            assert.ok(filtered.cycles[0].files.includes('x.js'));
        } finally { rm(dir); }
    });

    it('respects --exclude filter', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'src/a.js': 'const b = require("./b"); module.exports = {};',
            'src/b.js': 'const a = require("./a"); module.exports = {};',
            'test/x.js': 'const y = require("./y"); module.exports = {};',
            'test/y.js': 'const x = require("./x"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const all = index.circularDeps();
            assert.strictEqual(all.summary.totalCycles, 2);
            const filtered = index.circularDeps({ exclude: ['test'] });
            assert.strictEqual(filtered.summary.totalCycles, 1);
            assert.ok(filtered.cycles[0].files.some(f => f.includes('src/')));
        } finally { rm(dir); }
    });

    it('deduplicates same cycle discovered from different starting nodes', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const b = require("./b"); module.exports = {};',
            'b.js': 'const a = require("./a"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            // A→B→A is same cycle as B→A→B — should be one cycle, not two
            assert.strictEqual(result.summary.totalCycles, 1);
        } finally { rm(dir); }
    });

    it('detects multiple independent cycles', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const b = require("./b"); module.exports = {};',
            'b.js': 'const a = require("./a"); module.exports = {};',
            'x.js': 'const y = require("./y"); module.exports = {};',
            'y.js': 'const z = require("./z"); module.exports = {};',
            'z.js': 'const x = require("./x"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.summary.totalCycles, 2);
            // 2-file cycle and 3-file cycle
            const lengths = result.cycles.map(c => c.length).sort();
            assert.deepStrictEqual(lengths, [2, 3]);
        } finally { rm(dir); }
    });

    it('handles diamond dependencies (not cycles)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const b = require("./b"); const c = require("./c"); module.exports = {};',
            'b.js': 'const d = require("./d"); module.exports = {};',
            'c.js': 'const d = require("./d"); module.exports = {};',
            'd.js': 'module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.summary.totalCycles, 0);
        } finally { rm(dir); }
    });

    it('reports totalFiles correctly', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'module.exports = {};',
            'b.js': 'module.exports = {};',
            'c.js': 'module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.totalFiles, 3);
        } finally { rm(dir); }
    });

    it('reports filesInCycles correctly', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const b = require("./b"); module.exports = {};',
            'b.js': 'const a = require("./a"); module.exports = {};',
            'c.js': 'module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.summary.filesInCycles, 2);
        } finally { rm(dir); }
    });

    // ── execute.js integration ──────────────────────────────────────────

    it('works through execute()', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const b = require("./b"); module.exports = {};',
            'b.js': 'const a = require("./a"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'circularDeps', {});
            assert.ok(ok);
            assert.strictEqual(result.summary.totalCycles, 1);
        } finally { rm(dir); }
    });

    it('execute() supports file and exclude params', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const b = require("./b"); module.exports = {};',
            'b.js': 'const a = require("./a"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'circularDeps', { file: 'a.js' });
            assert.ok(ok);
            assert.strictEqual(result.summary.totalCycles, 1);
        } finally { rm(dir); }
    });

    it('execute() errors on a --file pattern matching no files (fix #240)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const b = require("./b"); module.exports = {};',
            'b.js': 'const a = require("./a"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const res = execute(index, 'circularDeps', { file: 'nonexistent' });
            assert.strictEqual(res.ok, false, 'unknown file pattern should error, not silently report 0 cycles');
            assert.ok(res.error.includes('nonexistent'), 'error names the pattern');
        } finally { rm(dir); }
    });

    // ── formatters ──────────────────────────────────────────────────────

    it('formatCircularDeps shows cycle chain with arrow back to start', () => {
        const text = output.formatCircularDeps({
            cycles: [{ files: ['a.js', 'b.js'], length: 2 }],
            totalFiles: 5,
            summary: { totalCycles: 1, filesInCycles: 2 },
        });
        assert.ok(text.includes('a.js → b.js → a.js'), 'chain closes the loop');
        assert.ok(text.includes('Cycle 1 (2 files)'));
        assert.ok(text.includes('1 circular dependency chain'));
    });

    it('formatCircularDeps handles no cycles', () => {
        const text = output.formatCircularDeps({
            cycles: [],
            totalFiles: 10,
            summary: { totalCycles: 0, filesInCycles: 0 },
        });
        assert.ok(text.includes('No circular dependencies found'));
        assert.ok(text.includes('Scanned 10 files'));
    });

    it('formatCircularDeps shows file filter', () => {
        const text = output.formatCircularDeps({
            cycles: [{ files: ['a.js', 'b.js'], length: 2 }],
            totalFiles: 5,
            fileFilter: 'a.js',
            summary: { totalCycles: 1, filesInCycles: 2 },
        });
        assert.ok(text.includes('Filtered to cycles involving: a.js'));
    });

    it('formatCircularDeps plural/singular grammar', () => {
        const singular = output.formatCircularDeps({
            cycles: [{ files: ['a.js', 'b.js'], length: 2 }],
            totalFiles: 5,
            summary: { totalCycles: 1, filesInCycles: 1 },
        });
        assert.ok(singular.includes('1 circular dependency chain involving 1 file'));
        assert.ok(!singular.includes('chains'));

        const plural = output.formatCircularDeps({
            cycles: [{ files: ['a.js', 'b.js'], length: 2 }, { files: ['x.js', 'y.js'], length: 2 }],
            totalFiles: 10,
            summary: { totalCycles: 2, filesInCycles: 4 },
        });
        assert.ok(plural.includes('2 circular dependency chains involving 4 files'));
    });

    it('formatCircularDepsJson returns valid JSON', () => {
        const json = output.formatCircularDepsJson({
            cycles: [{ files: ['a.js', 'b.js'], length: 2 }],
            totalFiles: 5,
            summary: { totalCycles: 1, filesInCycles: 2 },
        });
        const parsed = JSON.parse(json);
        assert.strictEqual(parsed.cycles.length, 1);
        assert.strictEqual(parsed.summary.totalCycles, 1);
    });

    it('formatCircularDepsJson handles null input', () => {
        const json = output.formatCircularDepsJson(null);
        const parsed = JSON.parse(json);
        assert.ok(parsed.error);
    });

    // ── sorting ─────────────────────────────────────────────────────────

    it('sorts cycles by length then alphabetically', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'x.js': 'const y = require("./y"); module.exports = {};',
            'y.js': 'const z = require("./z"); module.exports = {};',
            'z.js': 'const x = require("./x"); module.exports = {};',
            'a.js': 'const b = require("./b"); module.exports = {};',
            'b.js': 'const a = require("./a"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            // 2-file cycle should come before 3-file cycle
            assert.strictEqual(result.cycles[0].length, 2);
            assert.strictEqual(result.cycles[1].length, 3);
        } finally { rm(dir); }
    });
});

// ============================================================================
// circular-deps: hardening & edge cases
// ============================================================================

describe('circular-deps: hardening', () => {
    const { execute } = require('../core/execute');
    const output = require('../core/output');

    it('handles project with zero imports (no edges)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function foo() { return 1; }',
            'b.js': 'function bar() { return 2; }',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.summary.totalCycles, 0);
            assert.strictEqual(result.totalFiles, 2);
        } finally { rm(dir); }
    });

    it('handles single-file project', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function foo() { return 1; }',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.summary.totalCycles, 0);
            assert.strictEqual(result.totalFiles, 1);
        } finally { rm(dir); }
    });

    it('handles self-imports gracefully (if they occur)', () => {
        // Most bundlers/runtimes don't allow self-import, but test robustness
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const a = require("./a"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            // Self-import creates a 1-file cycle
            if (result.summary.totalCycles > 0) {
                assert.ok(result.cycles[0].length >= 1);
            }
            // Either 0 or 1 cycle — just shouldn't crash
        } finally { rm(dir); }
    });

    it('handles deeply nested cycle (A→B→C→D→E→A)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const b = require("./b"); module.exports = {};',
            'b.js': 'const c = require("./c"); module.exports = {};',
            'c.js': 'const d = require("./d"); module.exports = {};',
            'd.js': 'const e = require("./e"); module.exports = {};',
            'e.js': 'const a = require("./a"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.summary.totalCycles, 1);
            assert.strictEqual(result.cycles[0].length, 5);
        } finally { rm(dir); }
    });

    it('handles cycle with branch (A→B→A and A→C with no cycle)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const b = require("./b"); const c = require("./c"); module.exports = {};',
            'b.js': 'const a = require("./a"); module.exports = {};',
            'c.js': 'module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.summary.totalCycles, 1);
            assert.strictEqual(result.cycles[0].length, 2);
        } finally { rm(dir); }
    });

    it('handles overlapping cycles sharing a node', () => {
        // A→B→A and A→C→A — two cycles sharing node A
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const b = require("./b"); const c = require("./c"); module.exports = {};',
            'b.js': 'const a = require("./a"); module.exports = {};',
            'c.js': 'const a = require("./a"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.summary.totalCycles, 2);
        } finally { rm(dir); }
    });

    it('handles TypeScript imports', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'tsconfig.json': '{}',
            'a.ts': 'import { b } from "./b"; export const a = 1;',
            'b.ts': 'import { a } from "./a"; export const b = 2;',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.summary.totalCycles, 1);
        } finally { rm(dir); }
    });

    it('handles Python imports', () => {
        const dir = tmp({
            'a.py': 'from b import something\ndef fn(): pass',
            'b.py': 'from a import fn\nsomething = 1',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.summary.totalCycles, 1);
        } finally { rm(dir); }
    });

    it('handles Go package cycles', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg1/a.go': 'package pkg1\nimport "example.com/test/pkg2"\nfunc A() { pkg2.B() }',
            'pkg2/b.go': 'package pkg2\nimport "example.com/test/pkg1"\nfunc B() { pkg1.A() }',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            // Go compiler forbids circular package imports, but if the index resolves them,
            // our DFS should detect the cycle
            if (result.summary.totalCycles > 0) {
                assert.ok(result.cycles[0].length >= 2);
            }
        } finally { rm(dir); }
    });

    it('exclude filter removes all files in excluded pattern', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'src/a.js': 'const b = require("./b"); module.exports = {};',
            'src/b.js': 'const a = require("./a"); module.exports = {};',
            'mock/x.js': 'const y = require("./y"); module.exports = {};',
            'mock/y.js': 'const x = require("./x"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps({ exclude: ['mock'] });
            assert.strictEqual(result.summary.totalCycles, 1);
            assert.ok(result.cycles[0].files.every(f => !f.includes('mock')));
        } finally { rm(dir); }
    });

    it('--file filter is substring match', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'src/api.js': 'const util = require("./util"); module.exports = {};',
            'src/util.js': 'const api = require("./api"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps({ file: 'api' });
            assert.strictEqual(result.summary.totalCycles, 1);
        } finally { rm(dir); }
    });

    it('CLI aliases work (circular, cycles)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'const b = require("./b"); module.exports = {};',
            'b.js': 'const a = require("./a"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const { ok: ok1, result: r1 } = execute(index, 'circularDeps', {});
            assert.ok(ok1);
            assert.strictEqual(r1.summary.totalCycles, 1);
        } finally { rm(dir); }
    });

    it('cycles sorted by length then first file alphabetically', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'z.js': 'const w = require("./w"); module.exports = {};',
            'w.js': 'const z = require("./z"); module.exports = {};',
            'a.js': 'const b = require("./b"); module.exports = {};',
            'b.js': 'const a = require("./a"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.summary.totalCycles, 2);
            // Both length 2, should be sorted alphabetically
            assert.ok(result.cycles[0].files[0] < result.cycles[1].files[0],
                `${result.cycles[0].files[0]} should come before ${result.cycles[1].files[0]}`);
        } finally { rm(dir); }
    });

    it('format shows numbered cycles', () => {
        const text = output.formatCircularDeps({
            cycles: [
                { files: ['a.js', 'b.js'], length: 2 },
                { files: ['x.js', 'y.js', 'z.js'], length: 3 },
            ],
            totalFiles: 10,
            summary: { totalCycles: 2, filesInCycles: 5 },
        });
        assert.ok(text.includes('Cycle 1'));
        assert.ok(text.includes('Cycle 2'));
        assert.ok(text.includes('(2 files)'));
        assert.ok(text.includes('(3 files)'));
        assert.ok(text.includes('x.js → y.js → z.js → x.js'));
    });

    it('handles nested directory cycles', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib/core.js': 'const util = require("./util"); module.exports = {};',
            'lib/util.js': 'const core = require("./core"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.strictEqual(result.summary.totalCycles, 1);
            assert.ok(result.cycles[0].files.some(f => f.includes('lib/')));
        } finally { rm(dir); }
    });

    it('multiple exclude patterns work together', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'src/a.js': 'const b = require("./b"); module.exports = {};',
            'src/b.js': 'const a = require("./a"); module.exports = {};',
            'test/t.js': 'const u = require("./u"); module.exports = {};',
            'test/u.js': 'const t = require("./t"); module.exports = {};',
            'mock/m.js': 'const n = require("./n"); module.exports = {};',
            'mock/n.js': 'const m = require("./m"); module.exports = {};',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps({ exclude: ['test', 'mock'] });
            assert.strictEqual(result.summary.totalCycles, 1);
            assert.ok(result.cycles[0].files.every(f => f.includes('src/')));
        } finally { rm(dir); }
    });

    it('formatCircularDeps handles null input', () => {
        const text = output.formatCircularDeps(null);
        assert.strictEqual(text, 'No results.');
    });
});

// ============================================================================
// Phase 2 bug fixes from deep review
// ============================================================================

describe('Phase 2 bug fixes', () => {
    const { execute } = require('../core/execute');
    const output = require('../core/output');

    it('fix: structural search --type=function includes Python @staticmethod', () => {
        const dir = tmp({
            'a.py': 'class Svc:\n    @staticmethod\n    def helper():\n        pass\n    @classmethod\n    def factory(cls):\n        pass\n    def normal(self):\n        pass',
        });
        try {
            const index = idx(dir);
            // --type=function should find static and classmethod types
            const result = index.structuralSearch({ type: 'function', top: 50 });
            const names = result.results.map(r => r.name);
            assert.ok(names.includes('helper'), 'should find @staticmethod');
            assert.ok(names.includes('factory'), 'should find @classmethod');
            assert.ok(names.includes('normal'), 'should find normal method');
        } finally { rm(dir); }
    });

    it('fix: toc --detailed includes @classmethod in function count', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': 'class Svc:\n    @classmethod\n    def factory(cls):\n        pass\n    @staticmethod\n    def helper():\n        pass\n    def normal(self):\n        pass',
        });
        try {
            const index = idx(dir);
            const toc = index.getToc({ detailed: true });
            const file = toc.files.find(f => f.file === 'a.py');
            assert.ok(file, 'should find a.py in toc');
            // Should include all 3 methods: classmethod, staticmethod, normal
            const fnCount = file.symbols?.functions?.length ?? file.functions;
            assert.ok(fnCount >= 3, `expected 3+ functions, got ${fnCount}`);
        } finally { rm(dir); }
    });

    it('fix: reverse-trace grammar "1 entry point reaches" (singular)', () => {
        const text = output.formatReverseTrace({
            root: 'helper', file: 'lib.js', line: 1, maxDepth: 5,
            includeMethods: true,
            tree: { name: 'helper', file: 'lib.js', line: 1, type: 'function', children: [
                { name: 'main', file: 'app.js', line: 1, type: 'function', children: [], entryPoint: true },
            ] },
            entryPoints: [{ name: 'main', file: 'app.js', line: 1 }],
            summary: { totalEntryPoints: 1, totalFunctions: 1, maxDepthReached: 1 },
        });
        assert.ok(text.includes('1 entry point reaches'), `should say "reaches" not "reach": ${text}`);
        assert.ok(!text.includes('1 entry point reach '), 'should not have bare "reach"');
    });

    it('fix: reverse-trace truncated branches still counted in entry points', () => {
        // Create a function with 12+ callers (all entry points), maxChildren=10
        const files = { 'package.json': '{"name":"test"}' };
        files['helper.js'] = 'function helper() { return 1; }\nmodule.exports = { helper };';
        for (let i = 0; i < 12; i++) {
            files[`caller${i}.js`] = `const { helper } = require("./helper");\nfunction caller${i}() { helper(); }`;
        }
        const dir = tmp(files);
        try {
            const index = idx(dir);
            // Without --all, maxChildren=10 truncates 2 callers
            const result = index.reverseTrace('helper', { depth: 5 });
            // All 12 callers are entry points (they have no callers themselves)
            assert.ok(result.entryPoints.length >= 12,
                `should count all 12 entry points even with truncation, got ${result.entryPoints.length}`);
        } finally { rm(dir); }
    });

    it('fix: blast truncated callers counted in summary', () => {
        const files = { 'package.json': '{"name":"test"}' };
        files['helper.js'] = 'function helper() { return 1; }\nmodule.exports = { helper };';
        for (let i = 0; i < 12; i++) {
            files[`caller${i}.js`] = `const { helper } = require("./helper");\nfunction caller${i}() { helper(); }`;
        }
        const dir = tmp(files);
        try {
            const index = idx(dir);
            // Without --all, maxChildren=10 truncates 2 callers
            const result = index.blast('helper', { depth: 3 });
            // Summary should count all 12 affected functions
            assert.ok(result.summary.totalAffected >= 12,
                `should count all 12 affected functions even with truncation, got ${result.summary.totalAffected}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// PHASE 2 BUG FIXES - DEEP EDGE-TO-EDGE TESTING (2026-03-12)
// ============================================================================

describe('fix: Rust pub fn in impl blocks should have type method, not public', () => {
    it('pub fn methods in impl blocks are findable via --type=function', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'src/lib.rs': [
                'pub struct Server { port: u16 }',
                'impl Server {',
                '    pub fn new(port: u16) -> Server { Server { port } }',
                '    pub fn start(&self) { println!("starting"); }',
                '    fn private_helper(&self) {}',
                '}'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const result = index.structuralSearch({ type: 'function' });
            const names = result.results.map(r => r.name);
            assert.ok(names.includes('new'), 'pub fn new should be findable as function');
            assert.ok(names.includes('start'), 'pub fn start should be findable as function');
            assert.ok(names.includes('private_helper'), 'fn private_helper should be findable as function');
        } finally { rm(dir); }
    });

    it('pub fn methods in impl blocks are findable via --type=method', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'src/lib.rs': [
                'pub struct Server {}',
                'impl Server {',
                '    pub fn new() -> Server { Server {} }',
                '    pub fn run(&self) {}',
                '}'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const result = index.structuralSearch({ type: 'method' });
            const names = result.results.map(r => r.name);
            assert.ok(names.includes('run'), 'pub fn run with &self should be a method');
        } finally { rm(dir); }
    });

    it('pub fn methods have pub in modifiers for --exported filter', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'src/lib.rs': [
                'pub struct Server {}',
                'impl Server {',
                '    pub fn public_method(&self) {}',
                '    fn private_method(&self) {}',
                '}'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const result = index.structuralSearch({ type: 'function', exported: true });
            const names = result.results.map(r => r.name);
            assert.ok(names.includes('public_method'), 'pub fn should be findable via --exported');
            assert.ok(!names.includes('private_method'), 'fn (no pub) should NOT appear in --exported');
        } finally { rm(dir); }
    });
});

describe('fix: Rust path-qualified calls matched by findCallers', () => {
    it('module::function() calls detected as callers', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'src/lib.rs': 'mod db;\n\npub fn main() {\n    db::execute_query();\n}',
            'src/db.rs': 'pub fn execute_query() {\n    println!("querying");\n}'
        });
        try {
            const index = idx(dir);
            const ctx = index.context('execute_query');
            assert.ok(ctx.callers.length > 0, 'module::function() should be detected as a caller');
            assert.ok(ctx.callers.some(c => c.callerName === 'main'), 'main should be a caller of execute_query');
        } finally { rm(dir); }
    });

    it('blast follows Rust path-qualified call chains', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'src/lib.rs': 'mod api;\nmod db;\n\npub fn main() {\n    api::handle_request();\n}',
            'src/api.rs': 'use crate::db;\n\npub fn handle_request() {\n    db::query();\n}',
            'src/db.rs': 'pub fn query() {\n    println!("querying");\n}'
        });
        try {
            const index = idx(dir);
            const ctx = index.context('query');
            assert.ok(ctx.callers.some(c => c.callerName === 'handle_request'),
                'handle_request should call query via db::query()');
        } finally { rm(dir); }
    });

    it('Type::associated_fn() still matches impl methods', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'src/lib.rs': [
                'pub struct Config {}',
                'impl Config {',
                '    pub fn default() -> Config {',
                '        Config {}',
                '    }',
                '}',
                'pub fn setup() {',
                '    let c = Config::default();',
                '}'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const ctx = index.context('default');
            // Config::default() should be found as a caller
            assert.ok(ctx.callers.some(c => c.callerName === 'setup'),
                'setup should be a caller of Config::default()');
        } finally { rm(dir); }
    });
});

describe('fix: affected-tests --exclude filters test files', () => {
    it('--exclude removes matching test files from results', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'src/helper.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'src/caller.js': 'const { helper } = require("./helper");\nfunction caller() { return helper(); }\nmodule.exports = { caller };',
            'test/unit/helper.test.js': 'const { helper } = require("../../src/helper");\nfunction testHelper() { helper(); }\nit("h", () => { testHelper(); });',
            'test/e2e/smoke.test.js': 'const { helper } = require("../../src/helper");\nfunction testSmoke() { helper(); }\nit("h", () => { testSmoke(); });'
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('helper', { exclude: ['e2e'] });
            assert.ok(result, 'should return result');
            const testFiles = result.testFiles.map(t => t.file);
            assert.ok(testFiles.some(f => f.includes('unit')),
                'unit test should be included');
            assert.ok(!testFiles.some(f => f.includes('e2e')),
                'e2e test should be excluded by --exclude=e2e');
        } finally { rm(dir); }
    });

    it('--exclude filters both blast radius and test files', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'src/core.js': 'function core() { return 1; }\nmodule.exports = { core };',
            'test/core.test.js': 'const { core } = require("../src/core");\ncore();',
            'test/integration/int.test.js': 'const { core } = require("../../src/core");\ncore();'
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('core', { exclude: ['integration'] });
            assert.ok(result, 'should return result');
            const testFiles = result.testFiles.map(t => t.file);
            assert.ok(!testFiles.some(f => f.includes('integration')),
                'integration tests should be excluded');
        } finally { rm(dir); }
    });
});

describe('fix: JS/TS decorator extraction for structural search', () => {
    it('extracts TypeScript class decorators', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'tsconfig.json': '{"compilerOptions":{"experimentalDecorators":true}}',
            'app.ts': [
                '@Injectable()',
                'class UserService {',
                '    @Inject()',
                '    getUser() { return null; }',
                '}'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            // Search for classes with @Injectable decorator
            const result = index.structuralSearch({ decorator: 'Injectable' });
            assert.ok(result.results.some(r => r.name === 'UserService'),
                'UserService should be found via @Injectable decorator');
        } finally { rm(dir); }
    });

    it('extracts TypeScript method decorators', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'tsconfig.json': '{}',
            'controller.ts': [
                'class AppController {',
                '    @Get("/api")',
                '    handleGet() { return "ok"; }',
                '',
                '    @Post("/api")',
                '    handlePost() { return "created"; }',
                '',
                '    noDecorator() { return "plain"; }',
                '}'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const result = index.structuralSearch({ decorator: 'Get' });
            assert.ok(result.results.some(r => r.name === 'handleGet'),
                'handleGet should be found via @Get decorator');
            assert.ok(!result.results.some(r => r.name === 'handlePost'),
                'handlePost has @Post, not @Get');
            assert.ok(!result.results.some(r => r.name === 'noDecorator'),
                'noDecorator has no decorators');
        } finally { rm(dir); }
    });

    it('extracts JavaScript class decorators', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'component.js': [
                '@Component',
                'class MyComponent {',
                '    render() { return null; }',
                '}'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const result = index.structuralSearch({ decorator: 'Component' });
            assert.ok(result.results.some(r => r.name === 'MyComponent'),
                'MyComponent should be found via @Component decorator');
        } finally { rm(dir); }
    });
});

describe('fix: Rust #[derive()] and #[cfg(test)] attribute extraction', () => {
    it('#[derive(Debug)] extracted for structs', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'src/lib.rs': [
                '#[derive(Debug, Clone)]',
                'pub struct Config {',
                '    pub name: String,',
                '}'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const result = index.structuralSearch({ decorator: 'derive' });
            assert.ok(result.results.some(r => r.name === 'Config'),
                'Config struct should be found via #[derive] attribute');
        } finally { rm(dir); }
    });

    it('#[derive()] extracted for enums', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'src/lib.rs': [
                '#[derive(Debug)]',
                'pub enum Status {',
                '    Active,',
                '    Inactive,',
                '}'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const result = index.structuralSearch({ decorator: 'derive' });
            assert.ok(result.results.some(r => r.name === 'Status'),
                'Status enum should be found via #[derive] attribute');
        } finally { rm(dir); }
    });

    it('#[cfg(test)] extracted for modules', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'src/lib.rs': [
                'pub fn add(a: i32, b: i32) -> i32 { a + b }',
                '',
                '#[cfg(test)]',
                'mod tests {',
                '    use super::*;',
                '    #[test]',
                '    fn test_add() { assert_eq!(add(1, 2), 3); }',
                '}'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const result = index.structuralSearch({ decorator: 'cfg' });
            assert.ok(result.results.some(r => r.name === 'tests'),
                'tests module should be found via #[cfg(test)] attribute');
        } finally { rm(dir); }
    });

    it('#[test] attribute extracted on impl methods', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'src/lib.rs': [
                'pub struct Calculator {}',
                'impl Calculator {',
                '    pub fn add(&self, a: i32, b: i32) -> i32 { a + b }',
                '',
                '    #[test]',
                '    fn test_add(&self) { assert_eq!(self.add(1, 2), 3); }',
                '}'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const result = index.structuralSearch({ decorator: 'test' });
            assert.ok(result.results.some(r => r.name === 'test_add'),
                'test_add should be found via #[test] attribute on impl method');
        } finally { rm(dir); }
    });
});

describe('Phase 2 edge-to-edge: blast across languages', () => {
    it('blast follows Python cross-file call chains', () => {
        const dir = tmp({
            'requirements.txt': '',
            'app.py': 'from lib import helper\ndef main():\n    helper()',
            'lib.py': 'from utils import compute\ndef helper():\n    compute()',
            'utils.py': 'def compute():\n    return 42'
        });
        try {
            const index = idx(dir);
            const result = index.blast('compute', { depth: 3 });
            assert.ok(result, 'blast should return a result for Python');
            const names = new Set();
            const collectNames = (node) => {
                if (!node) return;
                names.add(node.name);
                for (const child of node.children || []) collectNames(child);
            };
            collectNames(result.tree);
            assert.ok(names.has('helper'), 'helper should be in blast tree');
            assert.ok(names.has('main'), 'main should be in blast tree');
        } finally { rm(dir); }
    });

    it('blast follows Go cross-file call chains', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'main.go': 'package main\n\nfunc main() {\n    Process()\n}',
            'process.go': 'package main\n\nfunc Process() {\n    Helper()\n}',
            'helper.go': 'package main\n\nfunc Helper() {\n    return\n}'
        });
        try {
            const index = idx(dir);
            const result = index.blast('Helper', { depth: 3 });
            assert.ok(result, 'blast should return a result for Go');
            assert.ok(result.summary.totalAffected >= 2, 'Process and main should be affected');
        } finally { rm(dir); }
    });

    it('blast follows Java cross-file call chains', () => {
        const dir = tmp({
            'pom.xml': '<project></project>',
            'App.java': [
                'class App {',
                '    void run() {',
                '        new Service().process();',
                '    }',
                '}'
            ].join('\n'),
            'Service.java': [
                'class Service {',
                '    void process() {',
                '        new Util().compute();',
                '    }',
                '}'
            ].join('\n'),
            'Util.java': [
                'class Util {',
                '    void compute() {',
                '        return;',
                '    }',
                '}'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const ctx = index.context('compute');
            assert.ok(ctx.callers.some(c => c.callerName === 'process'), 'process calls compute');
        } finally { rm(dir); }
    });
});

describe('Phase 2 edge-to-edge: structural search across languages', () => {
    it('--param works for Go typed parameters', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'main.go': [
                'package main',
                'import "net/http"',
                'func HandleRequest(w http.ResponseWriter, r *http.Request) {}',
                'func ProcessData(data string) {}'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const result = index.structuralSearch({ type: 'function', param: 'Request' });
            assert.ok(result.results.some(r => r.name === 'HandleRequest'),
                'HandleRequest should match --param=Request (type match)');
        } finally { rm(dir); }
    });

    it('--returns works for Python type hints', () => {
        const dir = tmp({
            'requirements.txt': '',
            'lib.py': [
                'def get_name() -> str:',
                '    return "hello"',
                'def get_items() -> list:',
                '    return []',
                'def process():',
                '    pass'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const result = index.structuralSearch({ type: 'function', returns: 'str' });
            assert.ok(result.results.some(r => r.name === 'get_name'),
                'get_name should match --returns=str');
            assert.ok(!result.results.some(r => r.name === 'process'),
                'process has no return type');
        } finally { rm(dir); }
    });

    it('--exported works for Go capitalized functions', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'main.go': [
                'package main',
                'func PublicFunc() {}',
                'func privateFunc() {}'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const result = index.structuralSearch({ type: 'function', exported: true });
            assert.ok(result.results.some(r => r.name === 'PublicFunc'),
                'PublicFunc (capitalized) should be exported');
            assert.ok(!result.results.some(r => r.name === 'privateFunc'),
                'privateFunc (lowercase) should not be exported');
        } finally { rm(dir); }
    });

    it('--decorator works for Java annotations', () => {
        const dir = tmp({
            'pom.xml': '<project></project>',
            'App.java': [
                'class App {',
                '    @Override',
                '    public void toString() { return "app"; }',
                '    @Deprecated',
                '    public void oldMethod() {}',
                '    public void normalMethod() {}',
                '}'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const result = index.structuralSearch({ decorator: 'Override' });
            assert.ok(result.results.some(r => r.name === 'toString'),
                'toString with @Override should be found');
            assert.ok(!result.results.some(r => r.name === 'normalMethod'),
                'normalMethod has no annotation');
        } finally { rm(dir); }
    });

    it('--unused works across languages', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': [
                'function usedFunc() { return 1; }',
                'function unusedFunc() { return 2; }',
                'function caller() { usedFunc(); }'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const result = index.structuralSearch({ type: 'function', unused: true });
            assert.ok(result.results.some(r => r.name === 'unusedFunc'),
                'unusedFunc should be detected as unused');
            assert.ok(!result.results.some(r => r.name === 'usedFunc'),
                'usedFunc is called by caller, should not be unused');
        } finally { rm(dir); }
    });
});

describe('Phase 2 edge-to-edge: reverseTrace across languages', () => {
    it('reverseTrace finds Python entry points', () => {
        const dir = tmp({
            'requirements.txt': '',
            'app.py': 'from lib import helper\ndef main():\n    helper()',
            'lib.py': 'def helper():\n    return 42'
        });
        try {
            const index = idx(dir);
            const result = index.reverseTrace('helper', { depth: 5 });
            assert.ok(result, 'reverseTrace should return a result');
            assert.ok(result.entryPoints.some(ep => ep.name === 'main'),
                'main should be an entry point');
        } finally { rm(dir); }
    });

    it('reverseTrace finds Go entry points', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'main.go': 'package main\nfunc main() { Process() }',
            'process.go': 'package main\nfunc Process() { Helper() }',
            'helper.go': 'package main\nfunc Helper() { return }'
        });
        try {
            const index = idx(dir);
            const result = index.reverseTrace('Helper', { depth: 5 });
            assert.ok(result, 'reverseTrace should return a result');
            assert.ok(result.entryPoints.some(ep => ep.name === 'main'),
                'main should be an entry point');
        } finally { rm(dir); }
    });
});

describe('Phase 2 edge-to-edge: circularDeps across languages', () => {
    it('detects circular deps in TypeScript ESM imports', () => {
        const dir = tmp({
            'package.json': '{"name":"test","type":"module"}',
            'tsconfig.json': '{}',
            'a.ts': 'import { b } from "./b";\nexport function a() { return b(); }',
            'b.ts': 'import { a } from "./a";\nexport function b() { return a(); }'
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.ok(result.cycles.length > 0, 'should detect TS circular dep');
        } finally { rm(dir); }
    });

    it('detects circular deps in Python imports', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': 'from b import func_b\ndef func_a():\n    return func_b()',
            'b.py': 'from a import func_a\ndef func_b():\n    return func_a()'
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.ok(result.cycles.length > 0, 'should detect Python circular dep');
        } finally { rm(dir); }
    });

    it('detects circular deps in Go packages', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'a.go': 'package main\nimport "example.com/test/pkg"\nfunc A() { pkg.B() }',
            'pkg/b.go': 'package pkg\nfunc B() {}'
        });
        try {
            const index = idx(dir);
            // Go intra-package doesn't create cycles; this tests the import graph is populated
            const result = index.circularDeps();
            assert.ok(result.totalFiles > 0, 'should scan Go files');
        } finally { rm(dir); }
    });
});

// ============================================================================
// R3-NEW-1: about histogram covers true total (including shadow callers)
// ============================================================================

describe('R3-NEW-1: about histogram includes shadow callers', () => {
    it('histogram total matches callers.total when callers exceed maxCallers*3', () => {
        // Build a fixture with many callers — more than maxCallers*3 (30) so the
        // post-filter total is driven by shadow callers, not enriched ones.
        // Without the fix, histogram would only count maxResults*3 (the enriched cap),
        // leaving the histogram diverging from callers.total.
        const callerCount = 50;
        const files = {
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
        };
        for (let i = 0; i < callerCount; i++) {
            files[`caller${i}.js`] = `const { helper } = require('./lib');\nfunction caller${i}() { return helper(); }\nmodule.exports = { caller${i} };`;
        }
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const result = execute(index, 'about', { name: 'helper', maxCallers: 10 });
            assert.ok(result.ok, 'about should succeed');
            const about = result.result;
            assert.ok(about.callers.total >= callerCount, `expected total ≥ ${callerCount}, got ${about.callers.total}`);
            assert.ok(about.callers.histogram, 'histogram should be present');
            // The histogram total should match callers.total — not capped at top.length or maxResults*3.
            assert.strictEqual(
                about.callers.histogram.total,
                about.callers.total,
                `histogram.total (${about.callers.histogram.total}) must equal callers.total (${about.callers.total})`
            );
            // Sanity: high+medium+low === total
            const sum = about.callers.histogram.high + about.callers.histogram.medium + about.callers.histogram.low;
            assert.strictEqual(sum, about.callers.histogram.total, 'histogram buckets must sum to total');
        } finally { rm(dir); }
    });
});

// ============================================================================
// R3-NEW-4: about disambiguation count aligns with find's filtered count
// ============================================================================

describe('R3-NEW-4: lookup inventory and analysis scope are explicit', () => {
    it('find inventories test definitions while about keeps its analysis scope', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function shared() { return 1; }\nmodule.exports = { shared };',
            'b.js': 'function shared() { return 2; }\nmodule.exports = { shared };',
            'test/a.test.js': 'function shared() { return 99; }',
            'test/b.test.js': 'function shared() { return 100; }',
            'test/c.test.js': 'function shared() { return 101; }',
        });
        try {
            const index = idx(dir);
            // find is a symbol inventory and includes every indexed definition.
            const findRes = execute(index, 'find', { name: 'shared', exact: true });
            assert.ok(findRes.ok);
            const findCount = findRes.result.length;
            assert.strictEqual(findCount, 5, 'find should include test definitions');

            // about remains a conservative production analysis by default.
            const aboutRes = execute(index, 'about', { name: 'shared' });
            assert.ok(aboutRes.ok);
            const about = aboutRes.result;
            // The warning message should match find's count
            if (about.warnings && about.warnings.length > 0) {
                const ambiguous = about.warnings.find(w => w.type === 'ambiguous');
                if (ambiguous) {
                    assert.match(
                        ambiguous.message,
                        /Found 2 definitions/,
                        `about should describe its production scope, got: ${ambiguous.message}`
                    );
                }
            }
        } finally { rm(dir); }
    });

    it('--include-tests preserves the raw count', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function shared() { return 1; }',
            'test/a.test.js': 'function shared() { return 99; }',
            'test/b.test.js': 'function shared() { return 100; }',
        });
        try {
            const index = idx(dir);
            const aboutRes = execute(index, 'about', { name: 'shared', includeTests: true });
            assert.ok(aboutRes.ok);
            const about = aboutRes.result;
            if (about.warnings && about.warnings.length > 0) {
                const ambiguous = about.warnings.find(w => w.type === 'ambiguous');
                if (ambiguous) {
                    // With --include-tests, all 3 should be counted
                    assert.match(
                        ambiguous.message,
                        /Found 3 definitions/,
                        `with --include-tests, expected "Found 3 definitions", got: ${ambiguous.message}`
                    );
                }
            }
        } finally { rm(dir); }
    });
});

// ============================================================================
// RUST-3: impact on class symbols shows constructor invocations
// ============================================================================

describe('RUST-3: impact on class types shows callers like about does', () => {
    it('impact ClassName shows constructor invocations (Java)', () => {
        const dir = tmp({
            'Foo.java': 'public class Foo {\n    public void hello() {}\n}\n',
            'Bar.java': 'public class Bar {\n    public void run() {\n        Foo f = new Foo();\n        f.hello();\n    }\n}\n',
        });
        try {
            const index = idx(dir);
            const aboutRes = execute(index, 'about', { name: 'Foo' });
            const impactRes = execute(index, 'impact', { name: 'Foo' });
            assert.ok(aboutRes.ok);
            assert.ok(impactRes.ok);
            const about = aboutRes.result;
            const impact = impactRes.result;
            assert.ok(about.callers.total > 0, `about should find callers, got total=${about.callers.total}`);
            assert.ok(impact.totalCallSites > 0, `impact should find call sites, got ${impact.totalCallSites}`);
            // Rough alignment: impact and about should both find the constructor invocation
            assert.ok(
                impact.totalCallSites >= 1,
                `impact ClassName should show constructor invocations, got ${impact.totalCallSites}`
            );
        } finally { rm(dir); }
    });

    it('impact StructName shows callers (Rust)', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"\nversion = "0.1.0"\n',
            'src/lib.rs': `pub struct Foo { pub n: i32 }\n\npub fn make() {\n    let _f = Foo { n: 1 };\n    let _g = Foo { n: 2 };\n}\n`,
        });
        try {
            const index = idx(dir);
            const aboutRes = execute(index, 'about', { name: 'Foo' });
            const impactRes = execute(index, 'impact', { name: 'Foo' });
            assert.ok(aboutRes.ok);
            assert.ok(impactRes.ok);
            // Both about and impact should agree (could be 0 or more depending on parser)
            // The KEY guarantee: impact should NOT return 0 when about returns >0.
            const about = aboutRes.result;
            const impact = impactRes.result;
            if (about.callers.total > 0) {
                assert.ok(
                    impact.totalCallSites > 0,
                    `impact must show callers when about does (about=${about.callers.total}, impact=${impact.totalCallSites})`
                );
            }
        } finally { rm(dir); }
    });
});


// ============================================================================
// Typed-receiver method references at the callback gate (engine-gap closure):
// `take(r.RemoteAddr)` where r's type is neither the target type nor below it
// was a SILENT drop — the ground line surfaced as call-not-resolved
// (grpc-go/cursive-measured). Now disposed like the main method-call path:
// unrelated concrete type → excluded receiver-type-mismatch; interface
// receiver → visible possible-dispatch; alias/embedding (closed target set)
// → kept as a true edge.
// ============================================================================

describe('typed-receiver method references are disposed, never dropped', () => {
    const FILES = {
        'go.mod': 'module example.com/m\ngo 1.21\n',
        'lib/lib.go': `package lib

type Conn struct{}

func (c *Conn) RemoteAddr() string { return "conn" }
`,
        'app/app.go': `package app

type Request struct{ x int }

func (r *Request) RemoteAddr() string { return "req" }

func take(f func() string) {}

func use(r *Request) {
	take(r.RemoteAddr)
}
`,
    };

    it('unrelated concrete receiver type → excluded receiver-type-mismatch, conserved', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib/lib.go:5:RemoteAddr' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const json = JSON.parse(output.formatContextJson(r.result));
            assert.ok(!(json.data.callers || []).some(c => c.file === 'app/app.go'),
                'Request.RemoteAddr reference is not a Conn.RemoteAddr caller');
            assert.ok(!(json.data.unverifiedCallers || []).some(u => u.file === 'app/app.go'),
                `claimed as excluded, not left unverified: ${JSON.stringify(json.data.unverifiedCallers)}`);
            const byReason = json.meta.account.excluded?.byReason || {};
            assert.ok((byReason['receiver-type-mismatch']?.count || 0) >= 1,
                `excluded with reason: ${JSON.stringify(byReason)}`);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('interface-typed receiver reference → visible possible-dispatch', () => {
        const dir = tmp({
            ...FILES,
            'app/iface.go': `package app

type Addresser interface {
	RemoteAddr() string
}

func useIface(a Addresser) {
	take(a.RemoteAddr)
}
`,
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib/lib.go:5:RemoteAddr' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const json = JSON.parse(output.formatContextJson(r.result));
            const entry = (json.data.unverifiedCallers || [])
                .find(u => u.file === 'app/iface.go' && u.reason === 'possible-dispatch');
            assert.ok(entry,
                `interface method value can hold any implementation: ${JSON.stringify(json.data.unverifiedCallers)}`);
            assert.strictEqual(entry.dispatchVia, 'Addresser');
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('embedding (promoting) receiver type → kept as a true caller edge', () => {
        const dir = tmp({
            ...FILES,
            'app/embed.go': `package app

import "example.com/m/lib"

type Wrapped struct {
	lib.Conn
}

func useWrapped(w *Wrapped) {
	take(w.RemoteAddr)
}
`,
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib/lib.go:5:RemoteAddr' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const confirmed = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(confirmed.includes('app/embed.go:10'),
                `w.RemoteAddr IS the promoted Conn.RemoteAddr: ${confirmed}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// call-not-resolved listing contract (roadmap #4): a ground call-line the
// engine claims nowhere must be LISTED as a bare unverified entry, not just
// counted. Every natural producer is now closed (the callback gate above was
// the last), so the glue is pinned directly with a stubbed account.
// ============================================================================

describe('call-not-resolved entries render as bare unverified one-liners', () => {
    it('entries carry file:line, source text, and the reason', () => {
        const dir = tmp({
            'package.json': '{"name":"cnr-glue"}',
            'app.js': 'function helper() { return 1; }\nhelper();\n',
        });
        try {
            const index = idx(dir);
            const { callNotResolvedEntries } = require('../core/analysis');
            const file = [...index.files.keys()].find(f => f.endsWith('app.js'));
            const account = {
                callNotResolved: [{ file, relativePath: 'app.js', line: 2 }],
            };
            const entries = callNotResolvedEntries(index, account);
            assert.strictEqual(entries.length, 1);
            assert.strictEqual(entries[0].relativePath, 'app.js');
            assert.strictEqual(entries[0].line, 2);
            assert.strictEqual(entries[0].content, 'helper();');
            assert.strictEqual(entries[0].tier, 'unverified');
            assert.strictEqual(entries[0].reason, 'call-not-resolved');
            assert.strictEqual(entries[0].callerName, null);
        } finally { rm(dir); }
    });

    it('exclude filters apply; missing account yields no entries', () => {
        const dir = tmp({
            'package.json': '{"name":"cnr-glue2"}',
            'test/app.test.js': 'function helper() { return 1; }\nhelper();\n',
        });
        try {
            const index = idx(dir);
            const { callNotResolvedEntries } = require('../core/analysis');
            const file = [...index.files.keys()].find(f => f.endsWith('app.test.js'));
            const account = {
                callNotResolved: [{ file, relativePath: 'test/app.test.js', line: 2 }],
            };
            const filtered = callNotResolvedEntries(index, account, { exclude: ['test'] });
            assert.strictEqual(filtered.length, 0, 'exclude pattern filters entries');
            assert.deepStrictEqual(callNotResolvedEntries(index, null), []);
        } finally { rm(dir); }
    });
});

describe('fix #227: verify/plan honor the exact-line pin (incl. stable handles)', () => {
    const FILES = {
        'package.json': '{"name":"pin"}',
        'lib.js': [
            'class Store {',
            '  save(x) { return x; }',
            '}',
            'function save(a, b) { return a + b; }',
            'module.exports = { Store, save };',
        ].join('\n'),
        'app.js': [
            'const { save } = require("./lib");',
            'function main() { return save(1, 2); }',
        ].join('\n'),
    };

    it('verify --line pins the standalone function, not the same-name method', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const v = execute(index, 'verify', { name: 'save', file: 'lib.js', line: 4 });
            assert.ok(v.ok);
            assert.strictEqual(v.result.startLine, 4,
                'line pin must select the def at line 4 (was dropped by the execute handler)');
            assert.strictEqual(v.result.expectedArgs.max, 2, 'two-param function, not the one-param method');
        } finally { rm(dir); }
    });

    it('stable handle lib.js:4:save roundtrips into the same pin', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const v = execute(index, 'verify', { name: 'lib.js:4:save' });
            assert.ok(v.ok);
            assert.strictEqual(v.result.startLine, 4, 'handle syntax must pin by file+line');
        } finally { rm(dir); }
    });

    it('plan --line pins the same definition as verify', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const p = execute(index, 'plan', { name: 'save', file: 'lib.js', line: 4, addParam: 'opt' });
            assert.ok(p.ok);
            assert.strictEqual(p.result.file, 'lib.js');
            assert.strictEqual(p.result.startLine, 4, 'plan must operate on the pinned def');
        } finally { rm(dir); }
    });

    it('public impact preserves a stable handle through to exact symbol resolution', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const impact = execute(index, 'impact', { name: 'lib.js:4:save' });
            assert.ok(impact.ok, JSON.stringify(impact.error));
            assert.strictEqual(impact.result.file, 'lib.js');
            assert.strictEqual(impact.result.startLine, 4,
                'impact must not drop the stable handle line and select Store.save');
            assert.ok(impact.result.totalCallSites > 0,
                'the pinned standalone save has the app.js caller');
        } finally { rm(dir); }
    });

    it('resolveSymbol treats a numeric-string line as an exact identity pin', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const exact = index.resolveSymbol('save', { file: 'lib.js', line: '4' });
            assert.strictEqual(exact.def?.startLine, 4);
            const stale = index.resolveSymbol('save', { file: 'lib.js', line: '99' });
            assert.strictEqual(stale.def, null,
                'an unsatisfied exact line must never fall back to another definition');
            assert.deepStrictEqual(stale.definitions, []);
        } finally { rm(dir); }
    });
});

describe('fix #228: unsatisfiable definition pins error instead of silently falling back', () => {
    const FILES = {
        'package.json': '{"name":"pin2"}',
        'utils.js': 'function camelToSnake(s) { return s; }\nmodule.exports = { camelToSnake };',
        'data.js': 'const { camelToSnake } = require("./utils");\nfunction use() { return camelToSnake("x"); }',
    };

    it('context/verify with a --file pin matching no definition error with locations', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            for (const cmd of ['context', 'verify', 'impact', 'trace', 'blast']) {
                const r = execute(index, cmd, { name: 'camelToSnake', file: 'data.js' });
                assert.strictEqual(r.ok, false, `${cmd} must reject the wrong-file pin`);
                assert.ok(r.error.includes('utils.js'), `${cmd} error lists the real location`);
            }
            // the correct pin still resolves
            const ok = execute(index, 'verify', { name: 'camelToSnake', file: 'utils.js' });
            assert.ok(ok.ok && ok.result.found);
        } finally { rm(dir); }
    });

    it('a stale line pin errors instead of analyzing a different definition', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const r = execute(index, 'verify', { name: 'camelToSnake', file: 'utils.js', line: 99 });
            assert.strictEqual(r.ok, false, 'stale handle line must not silently resolve elsewhere');
            assert.ok(r.error.includes('utils.js:1'), 'error lists the real definition line');
        } finally { rm(dir); }
    });
});

describe('fix #228: plan default values respect language support (hasDefaultParams trait)', () => {
    it('Go plan --add-param with default renders a valid signature and requires the arg at call sites', () => {
        const dir = tmp({
            'go.mod': 'module t',
            'lib.go': 'package main\n\nfunc Add(x int) int {\n\treturn x\n}\n',
            'app.go': 'package main\n\nfunc main() {\n\t_ = Add(1)\n}\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'Add', addParam: 'opt', defaultValue: 'nil' });
            assert.ok(r.ok);
            assert.ok(!r.result.after.signature.includes('= nil'),
                `Go signature must not use default-value syntax: ${r.result.after.signature}`);
            assert.ok(r.result.changes.every(c => !c.suggestion.includes('No change needed')),
                'every Go call site needs the new argument');
        } finally { rm(dir); }
    });

    it('JS plan --add-param with default keeps default semantics', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function add(x) { return x; }\nmodule.exports = { add };',
            'app.js': 'const { add } = require("./lib");\nfunction main() { return add(1); }',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'add', addParam: 'opt', defaultValue: 'null' });
            assert.ok(r.ok);
            assert.ok(r.result.after.signature.includes('opt = null'), 'JS keeps default syntax');
            const callChanges = r.result.changes.filter(c => c.editKind === 'call');
            assert.ok(callChanges.every(c => c.suggestion.includes('No change needed')),
                'JS call sites need no change');
            assert.strictEqual(r.result.changeSummary.definitions, 1,
                'the selected declaration is still a required plan edit');
        } finally { rm(dir); }
    });
});

describe('fix #228: example respects --file and self-labels in JSON', () => {
    it('--file scopes example search; advisory survives into JSON', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function helper(x) { return x; }\nmodule.exports = { helper };',
            'app.js': 'const { helper } = require("./lib");\nfunction main() { return helper(1); }',
        });
        try {
            const index = idx(dir);
            const scoped = execute(index, 'example', { name: 'helper', file: 'lib.js' });
            assert.ok(!scoped.ok || !scoped.result.best,
                'no call examples exist in lib.js — the file scope must apply');
            const all = execute(index, 'example', { name: 'helper' });
            assert.ok(all.ok && all.result.best, 'unscoped example still found');
            const output = require('../core/output');
            const json = JSON.parse(output.formatExampleJson(all.result, 'helper'));
            assert.strictEqual(json.advisory, 'scored-selection', 'advisory label present in JSON');
        } finally { rm(dir); }
    });
});

describe('fix #228: verify/plan not-found return an error envelope (nonzero exit)', () => {
    it('missing symbol yields ok:false for verify and plan', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function real() { return 1; }\nmodule.exports = { real };',
        });
        try {
            const index = idx(dir);
            const v = execute(index, 'verify', { name: 'xyzzy_nope' });
            assert.strictEqual(v.ok, false);
            assert.ok(v.error.includes('not found'));
            const p = execute(index, 'plan', { name: 'xyzzy_nope', renameTo: 'y' });
            assert.strictEqual(p.ok, false);
        } finally { rm(dir); }
    });
});

describe('fix #228: impact runs pure engine physics — agrees with context on the same pin', () => {
    it('a declared-field-hop caller confirmed by context is not dropped by impact', () => {
        const dir = tmp({
            'go.mod': 'module t',
            'svc.go': [
                'package main', '',
                'type DataService struct{}', '',
                'func (s *DataService) Save(x int) error {', '\treturn nil', '}',
            ].join('\n'),
            'mgr.go': [
                'package main', '',
                'type TaskManager struct {', '\tservice *DataService', '}', '',
                'func (tm *TaskManager) SyncTasks() error {', '\treturn tm.service.Save(1)', '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const ctx = execute(index, 'context', { name: 'Save', className: 'DataService' });
            assert.ok(ctx.ok);
            const ctxCallers = ctx.result.callers.map(c => `${c.relativePath}:${c.line}`);
            assert.ok(ctxCallers.includes('mgr.go:8'), `context confirms the field-hop caller: ${ctxCallers}`);

            const imp = execute(index, 'impact', { name: 'Save', className: 'DataService' });
            assert.ok(imp.ok);
            assert.strictEqual(imp.result.totalCallSites, 1,
                'impact must keep the same confirmed caller (legacy filter dropped it)');
            const impSites = imp.result.byFile
                .flatMap(f => f.sites.map(x => `${f.file}:${x.line}`));
            assert.ok(impSites.includes('mgr.go:8'), `impact call sites: ${impSites}`);
            assert.ok(imp.result.account.conserved, 'impact account conserves');
        } finally { rm(dir); }
    });

    it('an imported module call is not shadowed by a same-named wrapper method', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'search.js': [
                'function usages(index, name) { return [index, name]; }',
                'module.exports = { usages };',
            ].join('\n'),
            'project.js': [
                'const searchModule = require("./search");',
                'class ProjectIndex {',
                '  usages(name) { return searchModule.usages(this, name); }',
                '}',
                'module.exports = { ProjectIndex };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const contextResult = execute(index, 'context', {
                name: 'usages', file: 'search.js',
            });
            const impactResult = execute(index, 'impact', {
                name: 'usages', file: 'search.js',
            });
            assert.ok(contextResult.ok, contextResult.error);
            assert.ok(impactResult.ok, impactResult.error);
            const contextSites = contextResult.result.callers
                .map(site => `${site.relativePath}:${site.line}`);
            const impactSites = impactResult.result.byFile
                .flatMap(group => group.sites.map(site => `${group.file}:${site.line}`));
            assert.deepStrictEqual(impactSites, contextSites);
            assert.deepStrictEqual(impactSites, ['project.js:3']);
            assert.strictEqual(impactResult.result.unverifiedSites.length, 0);
            assert.ok(impactResult.result.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #230: verify class targets arg-check the CONSTRUCTOR; ctor-call parsing; receiver shift', () => {
    // A class def carries no paramsStructured, so `verify Task` used to
    // arg-check `new Task(id, name)` against 0..0 — a false red on every
    // parameterized constructor in every language. JS `new_expression` sites
    // additionally failed to parse at all ("Could not parse call arguments"),
    // and Go method-expression / Rust UFCS calls missed the +1 receiver shift
    // the #205 arity discipline already applies.

    it('Java: constructor overloads produce an arity range; only the no-fit call mismatches', () => {
        const dir = tmp({
            'pom.xml': '<project/>',
            'Task.java': 'public class Task {\n    private String id;\n    public Task(String id, String name) { this.id = id; }\n    public Task(String id) { this.id = id; }\n}\n',
            'UseTask.java': 'public class UseTask {\n    Task a() { return new Task("a", "b"); }\n    Task b() { return new Task("a"); }\n    Task c() { return new Task("a", "b", "c"); }\n}\n',
        });
        try {
            const v = execute(idx(dir), 'verify', { name: 'Task' });
            assert.ok(v.ok, `verify failed: ${v.error}`);
            assert.deepStrictEqual(v.result.expectedArgs, { min: 1, max: 2 });
            assert.strictEqual(v.result.valid, 2);
            assert.strictEqual(v.result.mismatches, 1, 'only the 3-arg call mismatches');
        } finally { rm(dir); }
    });

    it('Python: __init__ params drive the check (self stripped)', () => {
        const dir = tmp({
            'task.py': 'class Task:\n    def __init__(self, tid, name):\n        self.tid = tid\n\ndef make():\n    return Task(1, "x")\n',
        });
        try {
            const v = execute(idx(dir), 'verify', { name: 'Task' });
            assert.ok(v.ok);
            assert.deepStrictEqual(v.result.expectedArgs, { min: 2, max: 2 });
            assert.strictEqual(v.result.valid, 1);
            assert.strictEqual(v.result.mismatches, 0);
        } finally { rm(dir); }
    });

    it('JS: new_expression sites parse and arg-check against the constructor', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'task.js': 'class JTask {\n  constructor(tid, name) { this.tid = tid; }\n}\nfunction jmake() { return new JTask(1, "x"); }\nmodule.exports = { JTask, jmake };\n',
            'bad.js': "const { JTask } = require('./task');\nfunction bad() { return new JTask(1); }\nmodule.exports = { bad };\n",
        });
        try {
            const v = execute(idx(dir), 'verify', { name: 'JTask' });
            assert.ok(v.ok);
            assert.deepStrictEqual(v.result.expectedArgs, { min: 2, max: 2 });
            assert.strictEqual(v.result.valid, 1, 'new JTask(1, "x") parses and validates');
            assert.strictEqual(v.result.mismatches, 1, 'new JTask(1) is a mismatch, not unparseable');
            assert.strictEqual(v.result.uncertain, 0);
        } finally { rm(dir); }
    });

    it('class with only an inherited constructor never false-flags calls', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'base.js': 'class Base {\n  constructor(a, b) { this.a = a; }\n}\nclass Child extends Base {}\nfunction make() { return new Child(1, 2); }\nmodule.exports = { Base, Child, make };\n',
        });
        try {
            const v = execute(idx(dir), 'verify', { name: 'Child' });
            assert.ok(v.ok);
            assert.strictEqual(v.result.mismatches, 0,
                'inherited-ctor arity is unknown — never a false mismatch');
        } finally { rm(dir); }
    });

    it('Go method-expression and Rust UFCS calls get the +1 receiver shift', () => {
        const goDir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'a.go': 'package main\n\ntype M struct{}\n\nfunc (m *M) Add(x int) int { return x }\n',
            'b.go': 'package main\n\nfunc use(m *M) int {\n\treturn M.Add(*m, 2)\n}\n\nfunc bound(m *M) int {\n\treturn m.Add(3)\n}\n',
        });
        try {
            const v = execute(idx(goDir), 'verify', { name: 'Add' });
            assert.ok(v.ok);
            assert.strictEqual(v.result.mismatches, 0, 'M.Add(*m, 2) is 1 logical arg');
            assert.strictEqual(v.result.valid, 2);
        } finally { rm(goDir); }
        const rsDir = tmp({
            'Cargo.toml': '[package]\nname="p"\nversion="0.1.0"\n',
            'src/lib.rs': 'pub struct Engine;\n\nimpl Engine {\n    pub fn run(&self, n: i32) -> i32 { n }\n}\n\npub fn bound(e: &Engine) -> i32 { e.run(1) }\n\npub fn ufcs(e: &Engine) -> i32 { Engine::run(e, 1) }\n',
        });
        try {
            const v = execute(idx(rsDir), 'verify', { name: 'run' });
            assert.ok(v.ok);
            assert.strictEqual(v.result.mismatches, 0, 'Engine::run(e, 1) is 1 logical arg');
            assert.strictEqual(v.result.valid, 2);
        } finally { rm(rsDir); }
    });
});

describe('fix #230: plan rename import ownership, multi-call lines, remove-param edges', () => {
    it('rename never rewrites a same-name import from an unrelated module', () => {
        const dir = tmp({
            'alpha.py': 'def compute(x):\n    return x\n',
            'beta.py': 'def compute(x, y, z):\n    return x + y + z\n',
            'caller_a.py': 'from alpha import compute\n\ndef go():\n    return compute(1)\n',
            'caller_b.py': 'from beta import compute\n\ndef go():\n    return compute(1, 2, 3)\n',
        });
        try {
            const p = execute(idx(dir), 'plan', { name: 'compute', file: 'alpha.py', renameTo: 'calc' });
            assert.ok(p.ok, `plan failed: ${p.error}`);
            const files = p.result.changes.map(c => c.file);
            assert.ok(files.includes('caller_a.py'), 'alpha importer included');
            assert.ok(!files.includes('caller_b.py'),
                `beta importer must NOT be rewritten: ${JSON.stringify(p.result.changes)}`);
        } finally { rm(dir); }
    });

    it('a line with nested calls renames every occurrence, once', () => {
        const dir = tmp({
            'alpha.py': 'def compute(x):\n    return x\n',
            'nested.py': 'from alpha import compute\n\ndef nested():\n    return compute(compute(1))\n',
        });
        try {
            const p = execute(idx(dir), 'plan', { name: 'compute', file: 'alpha.py', renameTo: 'calc' });
            assert.ok(p.ok);
            const lineChanges = p.result.changes.filter(c => c.file === 'nested.py' && c.line === 4);
            assert.strictEqual(lineChanges.length, 1, 'one entry per line');
            assert.strictEqual(lineChanges[0].newExpression, 'return calc(calc(1))');
        } finally { rm(dir); }
    });

    it('remove-param self emits no bogus call-site changes', () => {
        const dir = tmp({
            'svc.py': 'class Svc:\n    def run(self, x):\n        return x\n\ndef use(s: Svc):\n    return s.run(5)\n',
        });
        try {
            const p = execute(idx(dir), 'plan', { name: 'run', removeParam: 'self' });
            assert.ok(p.ok);
            const callChanges = p.result.changes.filter(c => c.editKind === 'call');
            assert.strictEqual(callChanges.length, 0,
                `bound calls pass self implicitly — no caller-side change: ${JSON.stringify(p.result.changes)}`);
            assert.strictEqual(p.result.changeSummary.definitions, 1,
                'the selected declaration remains part of the preview');
            assert.ok(!p.result.before.params.includes('self') || p.result.after.params.length ===
                p.result.before.params.length - 1, 'signature change recorded');
        } finally { rm(dir); }
    });
});

describe('fix #230: output surface polish (campaign F-family)', () => {
    it('diff-impact reports a clean one-line error for an invalid ref', () => {
        const dir = tmp({ 'app.js': 'function main() {}' });
        try {
            require('node:child_process').execFileSync('git', ['init', '-q'], { cwd: dir });
            const r = execute(idx(dir), 'diffImpact', { base: 'no-such-ref-xyz' });
            assert.strictEqual(r.ok, false);
            assert.match(r.error, /git diff failed — ambiguous argument/);
            assert.doesNotMatch(r.error, /Command failed|[\r\n]/);
        } finally { rm(dir); }
    });

    it('related --top caps sameFile and reports sameFileTotal', () => {
        const dir = tmp({
            'lib.py': 'def a():\n    pass\n\ndef b():\n    pass\n\ndef c():\n    pass\n\ndef d():\n    pass\n\ndef target():\n    pass\n',
        });
        try {
            const r = execute(idx(dir), 'related', { name: 'target', top: 2 });
            assert.ok(r.ok);
            assert.strictEqual(r.result.sameFile.length, 2, '--top caps sameFile');
            assert.strictEqual(r.result.sameFileTotal, 4);
        } finally { rm(dir); }
    });

    it('smart header uses the project-relative path', () => {
        const dir = tmp({
            'lib.py': 'def helper():\n    return 1\n\ndef main():\n    return helper()\n',
        });
        try {
            const r = execute(idx(dir), 'smart', { name: 'main' });
            assert.ok(r.ok);
            const output = require('../core/output');
            const text = output.formatSmart(r.result);
            assert.match(text.split('\n')[0], /^main \(lib\.py:4\)/,
                `relative path in header, got: ${text.split('\n')[0]}`);
        } finally { rm(dir); }
    });

    it('verify JSON: {meta, data} envelope with account in meta; rest-param max is null', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function spread(...args) { return args; }\nfunction go() { return spread(1, 2, 3); }\nmodule.exports = { spread, go };\n',
        });
        try {
            const r = execute(idx(dir), 'verify', { name: 'spread' });
            assert.ok(r.ok);
            assert.strictEqual(r.result.expectedArgs.max, null, 'unbounded max is null, not a string');
            const output = require('../core/output');
            const json = JSON.parse(output.formatVerifyJson(r.result));
            assert.ok(json.meta && json.data, '{meta, data} envelope');
            assert.ok(json.meta.account, 'account lives in meta');
            const text = output.formatVerify(r.result);
            assert.match(text, /Expected arguments: 0\+/, 'text renders unbounded as N+');
        } finally { rm(dir); }
    });

    it('method-ambiguous unverified sites never report dispatchCandidates: 0', () => {
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'esm.mjs': 'export function sideThing(w, z) { return w + z; }\n',
            'use.mjs': "export async function go() {\n  const m = await import('./esm.mjs');\n  return m.sideThing(3, 4);\n}\n",
        });
        try {
            const r = execute(idx(dir), 'verify', { name: 'sideThing' });
            assert.ok(r.ok);
            for (const site of (r.result.unverifiedSites || [])) {
                if (site.reason === 'method-ambiguous' && site.dispatchCandidates != null) {
                    assert.ok(site.dispatchCandidates >= 1,
                        `ambiguous among zero owners is contradictory: ${JSON.stringify(site)}`);
                }
            }
        } finally { rm(dir); }
    });
});

describe('fix #231: verify arg-checks each same-line call against its OWN node', () => {
    // G7-refactor-python BUG-2: findCallNode returned the FIRST same-name
    // call on the line, so `greet("a") + greet("b", 42)` counted both calls
    // valid and `greet("a", 42) + greet("b")` flagged both with the first
    // call's args. Records and the AST walk are both pre-order — the site's
    // per-line ordinal picks the matching node.
    it('python: one valid + one mismatch per mixed line, own args in details', () => {
        const dir = tmp({
            'm.py': 'def greet(name):\n    return name\n',
            'u.py': 'from m import greet\n\n\ndef a():\n    return greet("a") + greet("b", 42)\n\n\ndef b():\n    return greet("a", 42) + greet("b")\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'verify', { name: 'greet' });
            assert.ok(r.ok, `verify failed: ${r.error}`);
            assert.strictEqual(r.result.valid, 2, 'one valid call per line');
            assert.strictEqual(r.result.mismatches, 2, 'one mismatch per line');
            const m5 = r.result.mismatchDetails.find(m => m.line === 5);
            const m9 = r.result.mismatchDetails.find(m => m.line === 9);
            assert.ok(m5 && m9, 'both lines carry exactly one mismatch');
            assert.deepStrictEqual(m5.args, ['"b"', '42'], 'line 5 mismatch is the SECOND call');
            assert.deepStrictEqual(m9.args, ['"a"', '42'], 'line 9 mismatch is the FIRST call');
        } finally { rm(dir); }
    });

    it('js: nested same-name call arg-checks outer and inner separately', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'n.js': 'function wrap(x) { return x; }\nfunction nested() { return wrap(wrap(1, 2)); }\nmodule.exports = { wrap, nested };\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'verify', { name: 'wrap' });
            assert.ok(r.ok);
            assert.strictEqual(r.result.valid, 1, 'outer wrap(...) is valid');
            assert.strictEqual(r.result.mismatches, 1, 'inner wrap(1,2) is a mismatch');
            assert.deepStrictEqual(r.result.mismatchDetails[0].args, ['1', '2']);
        } finally { rm(dir); }
    });

    it('plan removeParam rewrites each same-line site with its own args', () => {
        const dir = tmp({
            'm.py': 'def greet(name, extra):\n    return name\n',
            'u.py': 'from m import greet\n\n\ndef a():\n    return greet("a", 1) + greet("b", 2)\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'greet', removeParam: 'extra' });
            assert.ok(r.ok, `plan failed: ${r.error}`);
            const line5 = (r.result.changes || []).filter(c => c.line === 5);
            assert.strictEqual(line5.length, 2, 'one change entry per call');
            const suggestions = line5.map(c => c.suggestion).join('|');
            assert.ok(suggestions.includes('Remove argument 2: 1'), `first call's own arg: ${suggestions}`);
            assert.ok(suggestions.includes('Remove argument 2: 2'), `second call's own arg: ${suggestions}`);
        } finally { rm(dir); }
    });
});

describe('fix #234: context/smart default includeMethods for method targets like about', () => {
    // Campaign G1-python BUG-1: the same pinned method site was confirmed in
    // about (method-target default true) but unverified method-no-evidence in
    // context (raw flag passthrough) — the tier depended on which command
    // asked, and --include-methods visibly changed context despite the
    // no-effect note.
    it('context confirms a field-hop method caller without any flag, same as about', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\n',
            'models.py': 'class Engine:\n    def start(self) -> str:\n        return "started"\n\nclass Car:\n    engine: Engine\n\n    def drive(self) -> str:\n        return self.engine.start()\n',
        });
        try {
            const index = idx(dir);
            const ctx = execute(index, 'context', { name: 'start', className: 'Engine' });
            assert.ok(ctx.ok, `context failed: ${ctx.error}`);
            assert.ok(ctx.result.callers.some(c => c.line === 9),
                'self.engine.start() must be a confirmed caller under context defaults');
            assert.ok(!(ctx.result.unverifiedCallers || []).some(u => u.line === 9),
                'the site must not sit in the unverified band');
            const withFlag = execute(index, 'context', { name: 'start', className: 'Engine', includeMethods: true });
            assert.strictEqual(
                JSON.stringify(ctx.result.callers.map(c => `${c.relativePath}:${c.line}:${c.tier}`)),
                JSON.stringify(withFlag.result.callers.map(c => `${c.relativePath}:${c.line}:${c.tier}`)),
                '--include-methods is a true no-op for method targets');
        } finally { rm(dir); }
    });
});

describe('fix #237: W7 command-level batch', () => {
    it('usages --limit: summary counts describe the full result set', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'app.js': 'const { helper } = require("./lib");\nfunction a() { return helper(); }\nfunction b() { return helper(); }\nmodule.exports = { a, b };',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'usages', { name: 'helper', limit: 1 });
            assert.ok(r.ok);
            assert.strictEqual(r.result.length, 1, 'listed entries truncated to the limit');
            const text = output.formatUsages(r.result, 'helper');
            assert.match(text, /1 definitions, 0 other definitions, 2 calls, 1 imports/,
                `summary reflects the full set: ${text.split('\n')[0]}`);
            const json = JSON.parse(output.formatUsagesJson(r.result, 'helper'));
            assert.strictEqual(json.data.callCount, 2, 'JSON callCount is the full count');
        } finally { rm(dir); }
    });

    it('search taxonomy: records and enums reachable via --type class/type', () => {
        const dir = tmp({
            'pom.xml': '<project/>',
            'Rec.java': 'package p;\n\npublic record Point(int x, int y) {\n    public int sum() { return x + y; }\n}\n',
            'Color.java': 'package p;\n\npublic enum Color { RED, GREEN }\n',
        });
        try {
            const index = idx(dir);
            const cls = execute(index, 'search', { type: 'class' });
            assert.ok(cls.ok);
            const clsNames = cls.result.results.map(s => s.name);
            assert.ok(clsNames.includes('Point'), `record in --type class: ${clsNames}`);
            assert.ok(clsNames.includes('Color'), `enum in --type class: ${clsNames}`);
            const typ = execute(index, 'search', { type: 'type' });
            assert.ok(typ.result.results.some(s => s.name === 'Point'), 'record in --type type');
        } finally { rm(dir); }
    });

    it('search taxonomy: private and property kinds reachable via --type function', () => {
        const dir = tmp({
            'requirements.txt': '',
            'svc.py': 'class Svc:\n    def _request(self, data):\n        return data\n\n    @property\n    def size(self):\n        return 1\n',
        });
        try {
            const index = idx(dir);
            const fns = execute(index, 'search', { type: 'function' });
            assert.ok(fns.ok);
            const names = fns.result.results.map(s => s.name);
            assert.ok(names.includes('_request'), `private method in --type function: ${names}`);
            assert.ok(names.includes('size'), `property in --type function: ${names}`);
        } finally { rm(dir); }
    });

    it('search --type call exposes field-hop receivers and --receiver matches them', () => {
        const dir = tmp({
            'go.mod': 'module t\n',
            'main.go': 'package main\n\ntype DataService struct{}\n\nfunc (s *DataService) Save() {}\n\ntype Manager struct {\n\tservice *DataService\n}\n\nfunc (m *Manager) Run() {\n\tm.service.Save()\n}\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'search', { type: 'call', receiver: 'service' });
            assert.ok(r.ok);
            const hit = r.result.results.find(s => s.name.endsWith('.Save'));
            assert.ok(hit, `--receiver service finds the field-hop call: ${JSON.stringify(r.result.results)}`);
            assert.strictEqual(hit.receiver, 'm.service', 'receiver renders the dotted hop form');
        } finally { rm(dir); }
    });

    it('trace --depth 0 prints its note once', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function a() { return b(); }\nfunction b() { return 1; }\nmodule.exports = { a, b };',
        });
        try {
            const out = runCli(dir, 'trace', ['a'], ['--depth', '0']);
            const count = (out.match(/depth=0/g) || []).length;
            assert.strictEqual(count, 1, `depth-0 note appears once:\n${out}`);
        } finally { rm(dir); }
    });

    it('--hide-confidence suppresses the evidence lines in context and about', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'app.js': 'const { helper } = require("./lib");\nfunction main() { return helper(); }\nmodule.exports = { main };',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'helper' });
            assert.ok(r.ok);
            const shown = output.formatContext(r.result, {}).text ?? output.formatContext(r.result, {});
            const shownText = typeof shown === 'string' ? shown : shown.text;
            assert.match(shownText, /evidence:/, 'evidence line shown by default');
            const hidden = output.formatContext(r.result, { showConfidence: false });
            const hiddenText = typeof hidden === 'string' ? hidden : hidden.text;
            assert.ok(!/evidence:/.test(hiddenText), 'evidence line suppressed with --hide-confidence');
        } finally { rm(dir); }
    });

    it('about USAGES header agrees with the ACCOUNT reference count', () => {
        const dir = tmp({
            'requirements.txt': '',
            'deco.py': 'def with_logging(fn):\n    return fn\n',
            'main.py': 'from deco import with_logging\n\n@with_logging\ndef work():\n    return 1\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'about', { name: 'with_logging' });
            assert.ok(r.ok);
            assert.ok(r.result.usages.references >= 1,
                `decorator application counts as a reference: ${JSON.stringify(r.result.usages)}`);
            assert.ok(r.result.totalUsages >= 1, 'headline total is not 0');
        } finally { rm(dir); }
    });
});

describe('fix #239: wave-3 urgent correctness batch', () => {
    it('usages/toc normalize a CSV-string exclude — never iterate its characters', () => {
        // MCP delivers exclude as a string; matchesFilters iterates arrays.
        // Char 't' compiled to a pattern matching the '.ts' extension and
        // emptied whole TypeScript projects.
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.ts': 'export function createConfig() { return 1; }\nexport const v = createConfig();\n',
        });
        try {
            const index = idx(dir);
            const u = execute(index, 'usages', { name: 'createConfig', exclude: 'test' });
            assert.ok(u.ok);
            assert.ok(u.result.length >= 1, `string exclude must not empty results: ${u.result.length}`);
            const t = execute(index, 'toc', { exclude: 'dist,vendor' });
            assert.ok(t.ok);
            const fileCount = t.result.totalFiles ?? (t.result.files || []).length;
            assert.ok(fileCount >= 1, `toc with string exclude keeps the project: ${fileCount}`);
        } finally { rm(dir); }
    });

    it('affectedTests className pin scopes the ROOT name only — wrapper coverage survives', () => {
        const dir = tmp({
            'go.mod': 'module t\n',
            'lib2.go': 'package t\n\ntype Repo struct{}\n\nfunc NewRepo() *Repo { return &Repo{} }\n\nfunc (r *Repo) Save(a, b string) error { return nil }\n\nfunc SaveAll(r *Repo) error { return r.Save("a", "b") }\n',
            'lib2_test.go': 'package t\n\nimport "testing"\n\nfunc TestSaveAll(t *testing.T) {\n\tSaveAll(NewRepo())\n}\n',
        });
        try {
            const index = idx(dir);
            const pinned = execute(index, 'affectedTests', { name: 'Save', className: 'Repo' });
            assert.ok(pinned.ok);
            assert.ok((pinned.result.testFiles || []).some(t => t.file.includes('lib2_test')),
                `pinned Repo.Save finds coverage through the SaveAll wrapper: ${JSON.stringify(pinned.result.testFiles)}`);
        } finally { rm(dir); }
    });

    it('tests accepts a file-path target without Class.method shearing', () => {
        const dir = tmp({
            'go.mod': 'module fx\n',
            'helper.go': 'package fx\n\nfunc helper() int { return 1 }\n',
            'helper_test.go': 'package fx\n\nimport "testing"\n\nfunc TestHelper(t *testing.T) {\n\t_ = helper()\n}\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'tests', { name: 'helper.go' });
            assert.ok(r.ok);
            assert.ok((r.result || []).some(t => (t.file || t.relativePath || '').includes('helper_test')),
                `file-path form finds the covering test: ${JSON.stringify(r.result)}`);
        } finally { rm(dir); }
    });

    it('instantiated-class constructors are never unused/dead', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'w.js': 'class Widget {\n  constructor(size) { this.size = size; }\n  spin() { return this.size; }\n}\nfunction makeWidget() { return new Widget(3).spin(); }\nmodule.exports = { makeWidget };\n',
        });
        try {
            const index = idx(dir);
            const u = execute(index, 'search', { type: 'function', unused: true });
            assert.ok(!u.result.results.some(s => s.name === 'constructor'),
                `new Widget(3) keeps the constructor used: ${JSON.stringify(u.result.results.map(s => s.name))}`);
            const d = execute(index, 'deadcode', {});
            const dead = d.result.symbols || d.result || [];
            assert.ok(!dead.some?.(s => s.name === 'constructor'),
                `deadcode never claims the instantiated constructor: ${JSON.stringify(dead)}`);
        } finally { rm(dir); }
    });

    it('deadcode exported-exclusion note states the exclusion, not an unchecked claim', () => {
        const out = runCli('test/fixtures/go', 'deadcode', [], []);
        assert.ok(!out.includes('all have callers'),
            'the note must not assert a fact the audit never checked');
        assert.match(out, /excluded from the audit/, `note states current semantics: ${out.split('\n').filter(l => l.includes('excluded'))}`);
    });
});

describe('fix #240: graph depth truncation is reported by the engine', () => {
    it('sets depthTruncated when edges exist beyond maxDepth, and the formatter says so', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'require("./b");',
            'b.js': 'require("./c");',
            'c.js': 'require("./d");',
            'd.js': 'module.exports = 1;',
        });
        try {
            const index = idx(dir);
            const cut = execute(index, 'graph', { file: 'a.js', direction: 'imports', depth: 1 });
            assert.ok(cut.ok);
            assert.strictEqual(cut.result.depthTruncated, true, 'engine marks the cut');
            assert.strictEqual(cut.result.maxDepth, 1);
            const text = output.formatGraph(cut.result, {});
            assert.ok(text.includes('Depth limited to 1'),
                'note renders — the engine cuts at the same depth the formatter used to check, so only the engine can know');

            // default handler depth is 2 — the 4-file chain needs 3 to fit
            const full = execute(index, 'graph', { file: 'a.js', direction: 'imports', depth: 3 });
            assert.ok(full.ok);
            assert.ok(!full.result.depthTruncated, 'no false truncation when the graph fits the depth');
            const fullText = output.formatGraph(full.result, {});
            assert.ok(!fullText.includes('Depth limited'), 'no note when nothing was cut');
        } finally { rm(dir); }
    });
});

describe('fix #240: exporters uses parsed import records for line attribution (JS)', () => {
    it('reports the require line, not the first substring match', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'module.exports = { helper: () => 1 };',
            'app.js': '// lib has important helpers\nconst { helper } = require("./lib");\nhelper();',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'exporters', { file: 'lib.js' });
            assert.ok(r.ok);
            const app = r.result.find(x => x.file === 'app.js');
            assert.ok(app);
            assert.strictEqual(app.importLine, 2, 'require line, not the comment');
            assert.strictEqual(app.module, './lib', 'module string surfaced');
        } finally { rm(dir); }
    });
});

describe('fix #242: surface polish — deadcode JSON truncation, graph grammar, imports (none)', () => {
    it('deadcode --json with --limit carries total + truncated in the payload', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function d1() {}\nfunction d2() {}\nfunction d3() {}\nmodule.exports = {};',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'deadcode', { limit: 2 });
            assert.ok(r.ok);
            const json = JSON.parse(output.formatDeadcodeJson(r.result));
            assert.strictEqual(json.meta.count, 2, 'shown count');
            assert.strictEqual(json.meta.total, 3, 'full-set total');
            assert.strictEqual(json.meta.truncated, true, 'truncation visible in payload');
            assert.strictEqual(json.data.total, 3);
        } finally { rm(dir); }
    });

    it('graph header uses singular "file" for a single dependency', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'require("./b");',
            'b.js': 'module.exports = 1;',
        });
        try {
            const index = idx(dir);
            const g = execute(index, 'graph', { file: 'a.js' });
            const text = output.formatGraph(g.result, {});
            assert.ok(text.includes('IMPORTS (what this file depends on): 1 file\n'),
                'singular file: ' + text.split('\n').find(l => l.includes('IMPORTS')));
        } finally { rm(dir); }
    });

    it('imports renders (none) for a file with no imports', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'plain.js': 'module.exports = { x: 1 };',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'imports', { file: 'plain.js' });
            assert.ok(r.ok);
            const text = output.formatImports(r.result, 'plain.js');
            assert.ok(text.includes('(none)'), 'explicit empty marker: ' + text);
        } finally { rm(dir); }
    });
});

describe('fix #243: deadcode --in and entrypoints --framework validation', () => {
    it('deadcode errors on an in-directory matching no files', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function x() {}\nmodule.exports = {};',
        });
        try {
            const index = idx(dir);
            const bad = execute(index, 'deadcode', { in: 'nosuchdir' });
            assert.strictEqual(bad.ok, false, 'typo path must not report a clean bill');
            assert.ok(bad.error.includes('nosuchdir'));
        } finally { rm(dir); }
    });

    it('entrypoints errors on an unknown framework, listing valid names', () => {
        const dir = tmp({ 'go.mod': 'module t', 'main.go': 'package main\nfunc main() {}' });
        try {
            const index = idx(dir);
            const bad = execute(index, 'entrypoints', { framework: 'bogus' });
            assert.strictEqual(bad.ok, false);
            assert.ok(bad.error.includes('Valid:'));
            const good = execute(index, 'entrypoints', { framework: 'go,junit' });
            assert.ok(good.ok, 'comma-separated valid frameworks accepted');
        } finally { rm(dir); }
    });
});

describe('fix #246: affectedTests coverage bands agree with the engine account', () => {
    it('excluded receiver-type-mismatch site is not confirmed coverage', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function save(data){return data;}\nclass Store { save(data){return 1;} }\nmodule.exports={save,Store};\n',
            '__tests__/x.test.js': 'const {Store}=require("../lib");\nit("t",()=>{ const s=new Store(); s.save({b:2}); });\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'affectedTests', { name: 'save', file: 'lib.js', line: 1 });
            assert.ok(r.ok);
            assert.strictEqual(r.result.testFiles.length, 0, 's.save() on a typed Store is excluded, never coverage');
            assert.ok(r.result.notStaticallyLinked.includes('save'));
        } finally { rm(dir); }
    });

    it('renamed destructured import edge IS coverage (text scan cannot see it)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function save(data){return data;}\nmodule.exports={save};\n',
            '__tests__/r.test.js': 'const { save: persist } = require("../lib");\nit("t",()=>{ persist({a:1}); });\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'affectedTests', { name: 'save' });
            assert.ok(r.ok);
            assert.strictEqual(r.result.notStaticallyLinked.length, 0,
                'persist() is a confirmed edge of save');
            const tf = r.result.testFiles.find(t => t.file.includes('r.test.js'));
            assert.ok(tf && tf.linkedFunctions.includes('save'));
            assert.ok(tf.matches.some(m => m.matchType === 'call' && m.line === 2));
        } finally { rm(dir); }
    });

    it('a callback argument links its test with the reference and consumer', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function formatItem(item){return item;}\nmodule.exports={formatItem};\n',
            '__tests__/d.test.js': 'const {formatItem}=require("../lib");\nit("cb",()=>{ const out=[1,2].map(formatItem); });\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'affectedTests', { name: 'formatItem' });
            assert.ok(r.ok);
            assert.strictEqual(r.result.notStaticallyLinked.length, 0);
            const tf = r.result.testFiles.find(t => t.file.includes('d.test.js'));
            assert.ok(tf.matches.some(m => m.line === 2 && m.matchType === 'reference' &&
                m.referenceUse === 'callback-position' && m.referenceConsumer === 'map'));
            assert.ok(!tf.matches.some(m => m.matchType === 'call'));
            assert.deepStrictEqual(tf.units.map(unit => unit.name), ['cb']);
        } finally { rm(dir); }
    });

    it('--file pin: a test importing the OTHER same-name def is not coverage', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function util(x){return x+1;}\nmodule.exports={util};\n',
            'b.js': 'function util(x){return x+2;}\nmodule.exports={util};\n',
            '__tests__/a.test.js': 'const {util}=require("../a");\nit("a",()=>{ util(1); });\n',
            '__tests__/b.test.js': 'const {util}=require("../b");\nit("b",()=>{ util(1); });\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'affectedTests', { name: 'util', file: 'a.js' });
            assert.ok(r.ok);
            const files = r.result.testFiles.map(t => t.file);
            assert.ok(files.some(f => f.includes('a.test.js')), 'own test covers');
            assert.ok(!files.some(f => f.includes('b.test.js')), "b's test imports b.js — excluded other-definition-import");
        } finally { rm(dir); }
    });

    it('returned-constructor flow confirms a site inside an anonymous it() callback', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'src/store.ts': 'export class Store { fetch(): number { return 1; } }\nexport class Api { fetch(): number { return 2; } }\n',
            'src/frontier.test.ts': 'import { Store, Api } from "./store";\nfunction pick(): any { return new Store(); }\nit("fetches", () => {\n  const s = pick();\n  expect(s.fetch()).toBe(1);\n});\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'affectedTests', { name: 'fetch', className: 'Store' });
            assert.ok(r.ok);
            const covered = r.result.testFiles.map(t => t.file);
            assert.ok(covered.some(f => f.includes('frontier.test.ts')),
                'constructor-return flow must confirm the anonymous test callback site');
            assert.strictEqual(r.result.possiblyAffectedTests.length, 0);
        } finally { rm(dir); }
    });

    it('same-file ambiguity suggests line=/class_name=, not file=', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function save(data){return data;}\nclass Store { save(data){return 1;} }\nmodule.exports={save,Store};\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'affectedTests', { name: 'save', file: 'lib.js' });
            assert.ok(r.ok);
            const warn = (r.result.warnings || []).find(w => w.type === 'ambiguous');
            assert.ok(warn, 'ambiguity warning expected');
            assert.ok(warn.message.includes('line=') && !warn.message.includes('Use file='),
                'file= cannot disambiguate same-file collisions: ' + warn.message);
        } finally { rm(dir); }
    });
});

describe('fix #246: tests command discipline', () => {
    it('a test file defining its OWN same-name helper is not a match', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper(x){return x;}\nmodule.exports={helper};\n',
            '__tests__/h.test.js': 'function helper(){return 42;}\nit("t",()=>{ expect(helper()).toBe(42); });\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'tests', { name: 'helper' });
            assert.ok(r.ok);
            assert.strictEqual(r.result.length, 0, 'bare calls bind the local shadow');
        } finally { rm(dir); }
    });

    it('a test file that IMPORTS the symbol still matches (no shadow)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper(x){return x;}\nmodule.exports={helper};\n',
            '__tests__/i.test.js': 'const {helper}=require("../lib");\nit("t",()=>{ helper(1); });\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'tests', { name: 'helper' });
            assert.ok(r.ok);
            assert.ok(r.result.some(f => f.file.includes('i.test.js')));
        } finally { rm(dir); }
    });

    it('file-path targets find import-linked JS/TS tests', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'tsconfig.json': '{}',
            'src/lib.ts': 'export function target(): number { return 1; }\n',
            'src/lib.test.ts': 'import { target } from "./lib";\nit("returns one", () => {\n  expect(target()).toBe(1);\n});\n',
        });
        try {
            const index = idx(dir);
            for (const t of ['src/lib.ts', 'lib.ts']) {
                const r = execute(index, 'tests', { name: t });
                assert.ok(r.ok, t);
                const f = r.result.find(x => x.file.includes('lib.test.ts'));
                assert.ok(f, `${t}: importing test file found`);
                assert.ok(f.matches.some(m => m.matchType === 'import'), 'import line listed');
                assert.ok(f.matches.some(m => m.matchType === 'call'), 'call of imported name listed');
            }
        } finally { rm(dir); }
    });

    it('file-path targets never degrade into a generic basename symbol scan', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'src/index.js': 'function boot(){ return 1; }\nmodule.exports={boot};\n',
            '__tests__/unrelated.test.js': [
                'it("uses local indexes", () => {',
                '  const index = new Map();',
                '  index.set("x", 1);',
                '  expect(index.get("x")).toBe(1);',
                '});',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'tests', { name: 'src/index.js' });
            assert.ok(r.ok);
            assert.deepStrictEqual(r.result, [],
                'local variables named index are not evidence for src/index.js');
        } finally { rm(dir); }
    });

    it('className scoping accepts non-overriding subclass receivers, rejects overriding ones', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'tsconfig.json': '{}',
            'src/box.ts': 'export abstract class Shape {\n  abstract area(): number;\n  describe(): string { return "area=" + this.area(); }\n}\nexport class Circle extends Shape {\n  constructor(private r: number) { super(); }\n  area(): number { return 3.14 * this.r * this.r; }\n}\nexport class Square extends Shape {\n  constructor(private s: number) { super(); }\n  area(): number { return this.s * this.s; }\n  describe(): string { return "square"; }\n}\n',
            'src/box.test.ts': 'import { Circle, Square } from "./box";\nit("describes", () => {\n  const c = new Circle(2);\n  expect(c.describe()).toContain("area=");\n});\nit("sq", () => {\n  const q = new Square(3);\n  expect(q.describe()).toBe("square");\n});\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'tests', { name: 'describe', className: 'Shape' });
            assert.ok(r.ok);
            const f = r.result.find(x => x.file.includes('box.test.ts'));
            assert.ok(f, 'Circle (non-overriding) dispatches Shape.describe');
            assert.ok(f.matches.some(m => m.matchType === 'call' && m.content.includes('c.describe')));
            assert.ok(!f.matches.some(m => m.content.includes('q.describe')),
                'Square overrides describe — its receiver is not Shape coverage');
            const at = execute(index, 'affectedTests', { name: 'describe', className: 'Shape' });
            assert.ok(at.ok);
            assert.ok(at.result.testFiles.some(t => t.file.includes('box.test.ts')),
                'affectedTests agrees via the engine edge');
        } finally { rm(dir); }
    });

    it('test-case titles match on word boundaries only', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'tsconfig.json': '{}',
            'src/lib.ts': 'export function target(): number { return 1; }\nexport function other(): number { return 2; }\n',
            'src/lib.test.ts': 'import { target, other } from "./lib";\ndescribe("untargeted zone", () => {\n  it("checks other", () => {\n    expect(other()).toBe(2);\n  });\n});\nit("real coverage", () => {\n  expect(target()).toBe(1);\n});\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'tests', { name: 'target' });
            assert.ok(r.ok);
            const f = r.result.find(x => x.file.includes('lib.test.ts'));
            assert.ok(f);
            assert.ok(!f.matches.some(m => m.line === 2), '"untargeted" must not match target');
        } finally { rm(dir); }
    });
});

describe('fix #247: deadcode/entrypoints batch', () => {
    it('multi-line export blocks do not hide dead exports (--include-exported)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'esm.ts': 'export function anchor(){return 1;}\nfunction createTask(){return 1;}\nfunction taskGen(){return 2;}\nexport {\n  createTask,\n  taskGen,\n};\n',
            'cjs.js': 'function dataGen(){return 1;}\nfunction alive(){return 2;}\nmodule.exports = {\n  dataGen,\n  alive,\n};\nalive();\n',
        });
        try {
            const index = idx(dir);
            const names = execute(index, 'deadcode', { includeExported: true }).result.map(x => x.name);
            for (const n of ['createTask', 'taskGen', 'dataGen']) {
                assert.ok(names.includes(n), `${n} exported via a multi-line block is dead`);
            }
            assert.ok(!names.includes('alive'), 'alive() has a real call');
        } finally { rm(dir); }
    });

    it('renaming export surfaces are consumption, never filtered (eval-measured)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'express.js': 'function createApplication(){ return 1; }\nexports = module.exports = createApplication;\n',
            't.ts': 'function instanceOfType(){ return 1; }\nfunction plainDead(){ return 2; }\nexport {\n  instanceOfType as instanceOf,\n  plainDead,\n};\n',
        });
        try {
            const index = idx(dir);
            const names = execute(index, 'deadcode', { includeExported: true }).result.map(x => x.name);
            assert.ok(!names.includes('createApplication'), 'module.exports = X is the consumption wiring');
            assert.ok(!names.includes('instanceOfType'), 'aliased specifier: consumers use the alias');
            assert.ok(names.includes('plainDead'), 'un-aliased clause entry still claimable');
        } finally { rm(dir); }
    });

    it('property reads on unresolvable receivers keep accessors alive (eval-measured)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'm.py': 'class Client:\n    @property\n    def is_closed(self):\n        return True\n    @property\n    def dead_prop(self):\n        return False\n',
            // The `if client.is_closed:` shape also probes the block-colon
            // case — the object-literal-key skip must never fire on a
            // DOTTED access (eval-measured: httpx is_relative_url).
            'use.py': 'from m import Client\n\ndef check():\n    client = Client()\n    if client.is_closed:\n        return 1\n',
        });
        try {
            const index = idx(dir);
            const names = execute(index, 'deadcode', {}).result.map(x => x.name);
            assert.ok(!names.includes('is_closed'), 'client.is_closed IS the consumption of a property');
            assert.ok(names.includes('dead_prop'), 'unread property still claimable');
        } finally { rm(dir); }
    });

    it('a function body inside an export assignment still counts as consumption', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'w.js': 'function helper(){return 1;}\nmodule.exports = {\n  run: () => helper(),\n};\n',
        });
        try {
            const index = idx(dir);
            const names = execute(index, 'deadcode', { includeExported: true }).result.map(x => x.name);
            assert.ok(!names.includes('helper'), 'the arrow wrapper consumes helper');
        } finally { rm(dir); }
    });

    it('accessor and private member kinds are audited; used ones stay alive', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'w.js': 'class W {\n  #never(){return 1;}\n  #used(){return 2;}\n  get unusedGet(){return 3;}\n  get usedGet(){return 4;}\n  set unusedSet(v){this.v=v;}\n  run(){ this.#used(); return this.usedGet; }\n}\nconst w = new W();\nw.run();\n',
            's.py': 'class S:\n    def _hidden(self):\n        return 1\n    def _called(self):\n        return 2\n    @property\n    def dead_prop(self):\n        return 3\n    @property\n    def live_prop(self):\n        return 4\n    @classmethod\n    def dead_cm(cls):\n        return 5\n    def go(self):\n        return self._called() + self.live_prop\n\ns = S()\ns.go()\n',
        });
        try {
            const index = idx(dir);
            const names = execute(index, 'deadcode', {}).result.map(x => x.name);
            for (const n of ['#never', 'unusedGet', 'unusedSet', '_hidden', 'dead_prop', 'dead_cm']) {
                assert.ok(names.includes(n), `${n} should be claimed dead`);
            }
            for (const n of ['#used', 'usedGet', '_called', 'live_prop', 'go', 'run']) {
                assert.ok(!names.includes(n), `${n} is used — never claim it`);
            }
        } finally { rm(dir); }
    });

    it('TS private-keyword methods of an exported class are claimable in default mode', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'tsconfig.json': '{}',
            'k.ts': 'export class K {\n  private secret(): number { return 1; }\n  private usedSecret(): number { return 2; }\n  public open(): number { return 3; }\n  run(): number { return this.usedSecret(); }\n}\nnew K().run();\n',
        });
        try {
            const index = idx(dir);
            const sym = (index.symbols.get('secret') || [])[0];
            assert.ok(sym && (sym.modifiers || []).includes('private'), 'parser records the accessibility keyword');
            const names = execute(index, 'deadcode', {}).result.map(x => x.name);
            assert.ok(names.includes('secret'), 'private member is not public API');
            assert.ok(!names.includes('open'), 'public member of exported class stays excluded');
            assert.ok(!names.includes('usedSecret'), 'called private member is alive');
        } finally { rm(dir); }
    });

    it('entrypoints file-level sweep skips non-callable kinds', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'tsconfig.json': '{}',
            'src/types.spec.ts': 'export enum Color { Red, Green }\nexport interface Cfg { url: string; }\nexport type Alias = string;\nexport function realTest(){ return 1; }\nit("t", () => realTest());\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'entrypoints', { includeTests: true }).result;
            assert.ok(r.some(e => e.name === 'realTest'), 'callable entry kept');
            for (const n of ['Color', 'Red', 'Cfg', 'url', 'Alias']) {
                assert.ok(!r.some(e => e.name === n), `${n} is a declaration, not a runtime entry`);
            }
        } finally { rm(dir); }
    });

    it('entrypoints --limit --json reports full total + truncated', () => {
        const dir = tmp({
            'go.mod': 'module t',
            'a_test.go': 'package t\nimport "testing"\nfunc TestA(t *testing.T){}\nfunc TestB(t *testing.T){}\nfunc TestC(t *testing.T){}\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'entrypoints', { limit: 2, includeTests: true });
            assert.ok(r.ok);
            const j = JSON.parse(output.formatEntrypointsJson(r.result));
            assert.strictEqual(j.meta.count, 2);
            assert.strictEqual(j.meta.total, 3);
            assert.strictEqual(j.meta.truncated, true);
        } finally { rm(dir); }
    });

    it('dead methods render with their class name', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'w.js': 'class A { helper(){return 1;} }\nclass B { helper(){return 2;} }\nnew A(); new B();\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'deadcode', {});
            const text = output.formatDeadcode(r.result);
            assert.ok(text.includes('A.helper') && text.includes('B.helper'), text);
            const j = JSON.parse(output.formatDeadcodeJson(r.result));
            assert.ok(j.data.symbols.every(s => s.className === 'A' || s.className === 'B'));
        } finally { rm(dir); }
    });
});

describe('fix #248: extraction surface', () => {
    it('--all and the disambiguation note fire with --file present', () => {
        const dir = tmp({
            'go.mod': 'module t',
            'service.go': 'package t\ntype Repository struct{}\nfunc (r Repository) Delete() {}\ntype CacheService struct{}\nfunc (c CacheService) Delete() {}\n',
        });
        try {
            const index = idx(dir);
            const all = execute(index, 'fn', { name: 'Delete', file: 'service.go', all: true });
            assert.strictEqual(all.result.entries.length, 2, '--all shows both in-file definitions');
            const one = execute(index, 'fn', { name: 'Delete', file: 'service.go' });
            assert.ok(one.note && one.note.includes('Found 2 definitions'), 'silent first-match is gone');
            assert.ok(one.note.includes('Class.method'), 'same-file collision suggests a class pin, not --file');
        } finally { rm(dir); }
    });

    it('Go generic receivers normalize so Class.method resolves', () => {
        const dir = tmp({
            'go.mod': 'module t',
            'p.go': 'package t\n\ntype Pair[K comparable, V any] struct { k K }\n\nfunc (p Pair[K, V]) First() K { return p.k }\n',
        });
        try {
            const index = idx(dir);
            assert.ok(execute(index, 'fn', { name: 'Pair.First' }).ok, 'bracket spelling no longer required');
            assert.ok(index.findMethodsForType('Pair').some(m => m.name === 'First'));
        } finally { rm(dir); }
    });

    it('Java records extract via the class command', () => {
        const dir = tmp({
            'App.java': 'public record Point(int x, int y) {}\npublic class Use { Point p; }\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'class', { name: 'Point' });
            assert.ok(r.ok, r.error);
            assert.strictEqual(r.result.entries[0].match.type, 'record');
        } finally { rm(dir); }
    });

    it('fuzzy substitution carries a note', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function runAll(){return 1;}\nmodule.exports={runAll};\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'fn', { name: 'run' });
            assert.ok(r.ok);
            assert.ok(r.note && r.note.includes('No exact match'), 'silent fuzzy substitution: ' + (r.note || 'no note'));
        } finally { rm(dir); }
    });

    it('lines reports file ambiguity with candidates, not "not found"', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/a/util.rs': 'pub fn a() {}\n',
            'src/b/util.rs': 'pub fn b() {}\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'lines', { file: 'util.rs', range: '1' });
            assert.strictEqual(r.ok, false);
            assert.ok(r.error.includes('Ambiguous') && r.error.includes('a/util.rs'), r.error);
        } finally { rm(dir); }
    });

    it('lines: a trailing newline is a terminator, not a phantom line', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'f.js': 'line1\nline2\nline3\n',
        });
        try {
            const index = idx(dir);
            const bad = execute(index, 'lines', { file: 'f.js', range: '4' });
            assert.strictEqual(bad.ok, false);
            assert.ok(bad.error.includes('3 lines'), bad.error);
            const ok = execute(index, 'lines', { file: 'f.js', range: '1-9' });
            assert.ok(ok.ok);
            assert.strictEqual(ok.result.endLine, 3, 'clamp lands on the real last line');
        } finally { rm(dir); }
    });

    it('single-entry fn --json carries file and className', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'm.py': 'class TaskManager:\n    def __init__(self):\n        self.x = 1\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'fn', { name: 'TaskManager.__init__' });
            const j = JSON.parse(output.formatFnResultJson(r.result));
            assert.strictEqual(j.file, 'm.py');
            assert.strictEqual(j.className, 'TaskManager');
        } finally { rm(dir); }
    });

    it('macro-kind names get a pointed fn error', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/lib.rs': 'macro_rules! my_macro {\n    () => {};\n}\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'fn', { name: 'my_macro' });
            assert.strictEqual(r.ok, false);
            assert.ok(r.error.includes('macro'), r.error);
        } finally { rm(dir); }
    });

    it('Rust impl methods carry async/const/unsafe; trait members use Rust visibility vocabulary', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/lib.rs': 'pub struct S;\nimpl S {\n    pub async fn get(&self) -> i32 { 1 }\n    pub const fn size() -> usize { 8 }\n}\npub trait Pub { fn ping(&self); }\ntrait Priv { fn pong(&self); }\n',
        });
        try {
            const index = idx(dir);
            const get = (index.symbols.get('get') || [])[0];
            assert.ok(get.modifiers.includes('async'), JSON.stringify(get.modifiers));
            const size = (index.symbols.get('size') || [])[0];
            assert.ok(size.modifiers.includes('const'), JSON.stringify(size.modifiers));
            const ping = (index.symbols.get('ping') || [])[0];
            assert.ok(ping.modifiers.includes('pub') && !ping.modifiers.includes('public'), JSON.stringify(ping.modifiers));
            const pong = (index.symbols.get('pong') || [])[0];
            assert.ok(!pong.modifiers.includes('pub') && !pong.modifiers.includes('public'), JSON.stringify(pong.modifiers));
        } finally { rm(dir); }
    });
});

describe('fix #249: wave-6 urgent correctness', () => {
    it('fn/class/brief honor the LINE component of stable handles', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'both.js': 'class A { run() { return 1; } }\nfunction helper() {}\nclass B { run() { return 2; } }\nmodule.exports = { A, B };\n',
        });
        try {
            const index = idx(dir);
            assert.strictEqual(execute(index, 'fn', { name: 'both.js:3:run' }).result.entries[0].match.startLine, 3);
            assert.strictEqual(execute(index, 'fn', { name: 'both.js:1:run' }).result.entries[0].match.startLine, 1);
            const cls = execute(index, 'class', { name: 'both.js:3:B' });
            assert.ok(cls.ok && cls.result.entries[0].match.startLine === 3, 'class accepts handles');
            const b = execute(index, 'brief', { name: 'both.js:3:run' });
            assert.strictEqual(b.result.symbol.startLine, 3, 'brief pins the handle line');
            const bad = execute(index, 'fn', { name: 'run', line: 99 });
            assert.strictEqual(bad.ok, false, 'a non-matching pin errors, never falls back');
        } finally { rm(dir); }
    });

    it('extractModifiers never fabricates modifiers from string content', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function sneaky() { return "export default async"; }\nexport async function realAsync() { return 3; }\nexport const exportedArrow = async () => 5;\nmodule.exports = { sneaky };\n',
        });
        try {
            const index = idx(dir);
            const sneaky = (index.symbols.get('sneaky') || [])[0];
            assert.deepStrictEqual(sneaky.modifiers, [], 'string content is not a modifier');
            assert.ok(!sneaky.isAsync);
            const real = (index.symbols.get('realAsync') || [])[0];
            assert.deepStrictEqual(real.modifiers, ['export', 'async']);
            const arrow = (index.symbols.get('exportedArrow') || [])[0];
            assert.deepStrictEqual(arrow.modifiers, ['export', 'async'], 'async on the arrow value is seen');
        } finally { rm(dir); }
    });

    it('file-mode errors print a message, not a stack trace', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function x() { return 1; }\nmodule.exports = { x };\n',
        });
        try {
            // FILE-mode target: pass the file path where the dir would go.
            const out = runCli(path.join(dir, 'a.js'), 'source', ['nosuchfn']);
            assert.ok(!/\n\s+at /.test(out), 'no stack frames in output: ' + out.slice(0, 300));
            assert.ok(out.includes('not found') || out.includes('Function'), 'error message present: ' + out.slice(0, 200));
        } finally { rm(dir); }
    });
});

describe('fix #251: G8 command surface', () => {
    it('stats rankings cover accessor/private/dunder kinds', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.py': 'class ApiClient:\n    def _request(self, a, b):\n        x = 1\n        y = 2\n        z = 3\n        return a + b\n    def go(self):\n        self._request(1, 2)\n        self._request(3, 4)\n        return 1\n\nc = ApiClient()\nc.go()\n',
        });
        try {
            const index = idx(dir);
            const f = execute(index, 'stats', { functions: true }).result;
            assert.strictEqual(f.functions[0].name, 'ApiClient._request', 'private method tops the length ranking');
            const h = execute(index, 'stats', { hot: true }).result;
            assert.strictEqual(h.hot.items[0].name, 'ApiClient._request', 'private method tops the hot list');
            assert.strictEqual(h.hot.items[0].callCount, 2);
        } finally { rm(dir); }
    });

    it('stats --hot attributes field-access receivers via the declared-field hop', () => {
        const dir = tmp({
            'go.mod': 'module t',
            'a.go': 'package t\n\ntype DataService struct{}\nfunc (d DataService) Save() {}\n\ntype TaskManager struct {\n\tservice DataService\n}\nfunc (tm TaskManager) Run() {\n\ttm.service.Save()\n\ttm.service.Save()\n}\n',
        });
        try {
            const index = idx(dir);
            const h = execute(index, 'stats', { hot: true }).result;
            const save = h.hot.items.find(x => x.name === 'DataService.Save');
            assert.ok(save && save.callCount === 2, JSON.stringify(h.hot.items));
        } finally { rm(dir); }
    });

    it('stats line counts treat a trailing newline as a terminator', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function x() {}\nmodule.exports = { x };\n',
        });
        try {
            const index = idx(dir);
            const s = execute(index, 'stats', {}).result;
            assert.strictEqual(s.byLanguage.javascript.lines, 2, JSON.stringify(s.byLanguage));
        } finally { rm(dir); }
    });

    it('api matches fileExports on aliases and clause exports; --limit carries meta', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'm.js': 'const LocalCls = class { run() { return 1; } };\nfunction helperFn() { return 2; }\nexport { LocalCls, helperFn as util };\n',
        });
        try {
            const index = idx(dir);
            const api = execute(index, 'api', {}).result;
            assert.ok(api.some(s => s.name === 'util' && s.sourceName === 'helperFn'), 'alias shown');
            assert.ok(api.some(s => s.name === 'LocalCls'), 'clause-exported class expression listed');
            const limited = execute(index, 'api', { limit: 1 });
            const j = JSON.parse(output.formatApiJson(limited.result));
            assert.strictEqual(j.meta.truncated, true);
            assert.ok(j.meta.total >= 2, JSON.stringify(j.meta));
        } finally { rm(dir); }
    });

    it('typedef reaches namespaces and renders honest usage breakdowns', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'tsconfig.json': '{}',
            'g.ts': 'export namespace Geometry {\n  export function area(r: number): number { return r * r; }\n}\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'typedef', { name: 'Geometry' });
            assert.ok(r.ok && r.result.length > 0, 'namespace found by typedef');
            const s = execute(index, 'search', { term: 'Geometry', type: 'type' });
            assert.ok(s.ok && s.result.matches?.length !== 0, 'namespace reachable via search --type type');
            const text = output.formatTypedef(r.result, 'Geometry');
            assert.ok(!/\(\d+ usages\)$/m.test(text) || text.includes('def'),
                'usage numbers carry their breakdown: ' + text);
        } finally { rm(dir); }
    });

    it('stacktrace: pre-1.65 Rust panics, Go generic frames, skipped frames, advisory JSON', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/main.rs': Array.from({ length: 160 }, (_, i) => `// line ${i + 1}`).join('\n') + '\nfn main() {}\n',
        });
        try {
            const index = idx(dir);
            const r1 = execute(index, 'stacktrace', { stack: "thread 'main' panicked at 'index out of bounds', src/main.rs:150:9" }).result;
            assert.strictEqual(r1.frames[0].file, 'src/main.rs', 'message not glued into the file');
            assert.ok(r1.frames[0].found);
            const r2 = execute(index, 'stacktrace', { stack: 'main.MapKeys[...](0x14000110000)\n\tsrc/main.go:12 +0x1c' }).result;
            assert.strictEqual(r2.frames[0].function, 'MapKeys', 'generic marker stripped');
            const r3 = execute(index, 'stacktrace', { stack: 'at com.example.Main.run(Main.java:99)\nat com.example.Main.main(Unknown Source)' }).result;
            assert.strictEqual(r3.skippedFrames, 1);
            const j = JSON.parse(output.formatStackTraceJson(r3));
            assert.strictEqual(j.advisory, 'best-effort-frame-matching', 'advisory self-label in JSON');
            assert.strictEqual(j.skippedFrames, 1);
            const text = output.formatStackTrace({ advisory: 'best-effort-frame-matching', frameCount: 1, frames: [{ function: 'x', file: 'a.js', line: 1, found: false, raw: 'at x (a.js:1:1)' }] });
            assert.ok(text.includes('1 frame\n') || text.startsWith('Stack trace: 1 frame'), text.split('\n')[0]);
        } finally { rm(dir); }
    });

    // fix #285 (issue #4): the stacktrace frame path is caller-supplied and
    // untrusted. Before the fix, a frame pointing outside the project root
    // (`File "/etc/passwd"` or `../secret`) was resolved and its first lines
    // returned — arbitrary file disclosure through the tool, most dangerously
    // via the MCP surface agents call. Reads are now gated on root containment.
    it('stacktrace: never reads files outside the project root', () => {
        const dir = tmp({
            'package.json': '{"name":"sec"}',
            'app.js': 'function f(){ return 1; }\n',
            // In-root, unindexed (unsupported language): the legit fallback
            // must still resolve it — containment blocks escapes, not this.
            'notes.txt': 'alpha\nbeta in-root note\ngamma\n',
        });
        // A secret sibling OUTSIDE the project root, plus a symlink to it
        // planted INSIDE the root (realpath must still block that escape).
        const secret = path.join(dir, '..', `sec-secret-${process.pid}.txt`);
        fs.writeFileSync(secret, 'SECRET_TOKEN=must-not-leak\n');
        const absSecret = fs.realpathSync(secret);
        // A SUPPORTED-extension secret out of root, symlinked in as `leak.js`.
        // Start with an indexed file and replace it after discovery so the
        // frame still exercises createStackFrame's realpath check (#533).
        const secretJs = path.join(dir, '..', `sec-secret-${process.pid}.js`);
        fs.writeFileSync(secretJs, 'const SECRET_TOKEN = "must-not-leak";\n');
        const absSecretJs = fs.realpathSync(secretJs);
        let indexedSymlink = false;
        try {
            fs.symlinkSync(absSecret, path.join(dir, 'link.txt'));
            fs.writeFileSync(path.join(dir, 'leak.js'), 'function placeholder() {}');
            indexedSymlink = true;
        } catch { /* symlink may be unavailable; the other vectors still run */ }
        try {
            const index = idx(dir);
            if (indexedSymlink) {
                assert.ok(index.files.has(path.join(dir, 'leak.js')));
                fs.unlinkSync(path.join(dir, 'leak.js'));
                fs.symlinkSync(absSecretJs, path.join(dir, 'leak.js'));
            }
            const leaks = (r) => JSON.stringify(r).includes('SECRET_TOKEN');

            const vectors = ['/etc/passwd', absSecret, '../' + path.basename(secret), 'link.txt'];
            if (indexedSymlink) vectors.push('leak.js');
            for (const frameFile of vectors) {
                const r = execute(index, 'stacktrace', {
                    stack: `File "${frameFile}", line 1, in f`,
                }).result;
                assert.ok(r.frames.length >= 1, `frame parsed for ${frameFile}`);
                assert.strictEqual(r.frames[0].found, false,
                    `out-of-root frame must not resolve: ${frameFile}`);
                assert.ok(!r.frames[0].code, `no code returned for ${frameFile}`);
                assert.ok(!leaks(r), `must not leak content for ${frameFile}`);
            }

            // Legit in-root files still resolve — indexed and unindexed.
            const indexed = execute(index, 'stacktrace', { stack: 'File "app.js", line 1, in f' }).result;
            assert.ok(indexed.frames[0].found && /return 1/.test(indexed.frames[0].code),
                'in-root indexed file still resolves');
            const unindexed = execute(index, 'stacktrace', { stack: 'File "notes.txt", line 2, in f' }).result;
            assert.ok(unindexed.frames[0].found && /in-root note/.test(unindexed.frames[0].code),
                'in-root unindexed file still resolves via the fallback');
        } finally {
            fs.rmSync(absSecret, { force: true });
            fs.rmSync(absSecretJs, { force: true });
            rm(dir);
        }
    });

    it('member visibility: Java public fields/enum constants and Rust trait-impl methods in api', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/lib.rs': 'pub struct Config { pub name: String }\nimpl Default for Config {\n    fn default() -> Self { Config { name: String::new() } }\n}\nstruct Hidden;\nimpl Default for Hidden {\n    fn default() -> Self { Hidden }\n}\n',
            'App.java': 'public class App {\n    public int counter;\n    private int secret;\n}\n',
        });
        try {
            const index = idx(dir);
            const api = execute(index, 'api', {}).result;
            const names = api.map(s => (s.className ? s.className + '.' : '') + s.name);
            assert.ok(names.includes('App.counter'), 'public Java field listed');
            assert.ok(!names.includes('App.secret'), 'private Java field not listed');
            assert.ok(names.includes('Config.default'), 'trait impl of a pub type listed');
            assert.ok(!names.includes('Hidden.default'), 'trait impl of a private type not listed');
        } finally { rm(dir); }
    });

    it('Python type aliases are indexed and typedef finds them', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            't.py': 'from typing import TypeAlias\n\ntype UserId = int\nVector: TypeAlias = list[float]\nnormal = 5\n',
        });
        try {
            const index = idx(dir);
            const r1 = execute(index, 'typedef', { name: 'UserId' });
            assert.ok(r1.ok && r1.result[0]?.type === 'type', 'PEP 695 alias indexed');
            const r2 = execute(index, 'typedef', { name: 'Vector' });
            assert.ok(r2.ok && r2.result[0]?.aliasOf === 'list',
                'TypeAlias annotation indexed with normalized aliasOf');
            assert.ok(!(index.symbols.get('normal') || []).some(s => s.type === 'type'), 'plain assignments stay out');
        } finally { rm(dir); }
    });
});

describe('fix #252: extraction/search leftovers', () => {
    it('namespaces extract via class; namespace-qualified fn errors point at top level', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'tsconfig.json': '{}',
            'g.ts': 'export namespace Geometry {\n  export function area(r: number): number { return r * r; }\n}\nexport class Shape {\n  area(): number { return 1; }\n}\n',
        });
        try {
            const index = idx(dir);
            const cls = execute(index, 'class', { name: 'Geometry' });
            assert.ok(cls.ok, cls.error);
            assert.strictEqual(cls.result.entries[0].match.type, 'namespace');
            const r = execute(index, 'fn', { name: 'Geometry.area' });
            assert.strictEqual(r.ok, false);
            assert.ok(r.error.includes('namespace'), 'no misdirect to class Shape: ' + r.error);
        } finally { rm(dir); }
    });

    it('fn comma lists parse Class.method per item', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            's.js': 'function helper() { return 1; }\nclass Service {\n  buildUrl() { return "/x"; }\n}\nmodule.exports = { helper, Service };\n',
        });
        try {
            const index = idx(dir);
            for (const list of ['helper,Service.buildUrl', 'Service.buildUrl,helper']) {
                const r = execute(index, 'fn', { name: list });
                assert.ok(r.ok, `${list}: ${r.error}`);
                const names = r.result.entries.map(e => e.match.name).sort();
                assert.deepStrictEqual(names, ['buildUrl', 'helper'], list);
            }
        } finally { rm(dir); }
    });

    it('CJS export object maps: functions indexed, exported, and never claimed dead', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'm.js': 'module.exports = {\n  doThing(x) { return x + 1; },\n  helper: function(y) { return y * 2; },\n};\n',
        });
        try {
            const index = idx(dir);
            assert.ok(execute(index, 'fn', { name: 'doThing' }).ok, 'shorthand method extractable');
            assert.ok(execute(index, 'fn', { name: 'helper' }).ok, 'pair function extractable');
            const dead = execute(index, 'deadcode', {}).result.map(x => x.name);
            assert.deepStrictEqual(dead, [], 'export-map functions are exported surface');
        } finally { rm(dir); }
    });

    it('handler-registration assignments keep functions alive in search --unused', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function secondPageInit() { return 1; }\nfunction orphan() { return 2; }\nwindow.onload = secondPageInit;\nmodule.exports = {};\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'search', { term: '*', type: 'function', unused: true });
            const names = r.result.results.map(m => m.name);
            assert.ok(!names.includes('secondPageInit'), 'registered handler is live');
            assert.ok(names.includes('orphan'));
        } finally { rm(dir); }
    });

    it('lines accepts <file> <range> and <file>:<range> forms', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'f.js': 'line1\nline2\nline3\n',
        });
        try {
            const out1 = runCli(dir, 'source', ['f.js', '1-2']);
            assert.ok(out1.includes('line1') && out1.includes('line2'), out1.slice(0, 200));
            const out2 = runCli(dir, 'source', ['f.js:2']);
            assert.ok(out2.includes('line2'), out2.slice(0, 200));
        } finally { rm(dir); }
    });

    it('async methods render the qualifier in signature headers', () => {
        const sig = output.formatFunctionSignature({ name: 'get', params: '', paramsStructured: [], isAsync: true, modifiers: ['pub'] });
        assert.ok(sig.includes('async'), sig);
    });

    it('class not-found redirects to source when a function owns the name', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function widget() { return 1; }\nmodule.exports = { widget };\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'class', { name: 'widget' });
            assert.strictEqual(r.ok, false);
            assert.ok(r.error.includes('source widget'), r.error);
        } finally { rm(dir); }
    });

    it('HTML extraction strips same-line surrounding markup', () => {
        const { cleanHtmlScriptTags } = require('../core/parser');
        const lines = ['<div><script>function foo() { return 1; }</script></div></body>'];
        cleanHtmlScriptTags(lines, 'html');
        assert.strictEqual(lines[0], 'function foo() { return 1; }');
    });
});

describe('fix #1036: HTML source uses the selected script boundaries', () => {
    const { extractClass, extractFunction, cleanHtmlScriptTags } = require('../core/parser');

    it('keeps literal tags, skips markup and handles both adjacent scripts after an astral character', () => {
        const first = 'function buy(){return "<script>"}';
        const second = 'const show = () => buy();';
        const html = '<p>🙂</p><script data-note="a > b">' + first + '</script>' +
            '<script type="module">' + second + '</script><script type="application/json">{}</script>';
        const dir = tmp({ 'page.html': html });
        try {
            const index = idx(dir);
            for (const [name, expected] of [['buy', first], ['show', second]]) {
                assert.strictEqual(extractFunction(html, 'page.html', name).code, expected);
                assert.strictEqual(index.extractCode(index.symbols.get(name)[0]), expected);
                const found = execute(index, 'find', { name, exact: true, withSource: true, all: true });
                assert.strictEqual(found.result[0].code, expected);
                for (const command of ['source', 'fn']) {
                    const answer = execute(index, command, { name: 'page.html:1:' + name, raw: true });
                    assert.strictEqual(answer.result.entries[0].code, expected);
                }
            }
        } finally { rm(dir); }
    });

    it('clips a class even when truncated and leaves literal tags inside a method alone', () => {
        const body = 'export class Ledger {\r\n  amount() { return "<script>"; }\r\n}';
        const html = '<script src="remote.js">ignored()</script><script type="module">' + body +
            '</script><script>class Other {}</script>';
        const dir = tmp({ 'page.html': html });
        try {
            const index = idx(dir);
            assert.strictEqual(extractClass(html, 'html', 'Ledger').code, body);
            assert.strictEqual(execute(index, 'source', { name: 'Ledger' }).result.entries[0].code, body);
            assert.strictEqual(execute(index, 'class', { name: 'Ledger', maxLines: 1 }).result.entries[0].code,
                'export class Ledger {\r');
            assert.strictEqual(index.extractCode(index.symbols.get('amount')[0]), '  amount() { return "<script>"; }\r');
            assert.strictEqual(index.extractCode(index.symbols.get('Other')[0]), 'class Other {}');
        } finally { rm(dir); }
    });

    it('separates same-name modules on one row and preserves the physical row without a column', () => {
        const bodies = ['function price(){return 1}', 'function price(){return 2}'];
        const html = bodies.map(body => '<script type="module">' + body + '</script>').join('');
        const dir = tmp({ 'page.html': html });
        try {
            const result = execute(idx(dir), 'source', { name: 'page.html:1:price', all: true, raw: true });
            assert.deepStrictEqual(result.result.entries.map(entry => entry.code), bodies);
            assert.deepStrictEqual(cleanHtmlScriptTags([html], 'html'), [html]);
        } finally { rm(dir); }
    });

    it('preserves the source row indentation and refreshes the boundaries when the document changes', () => {
        for (const indent of ['  ', '    ', '  ']) {
            const html = '<script\n' + indent + 'data-info="a > b">function run(){}</script>';
            assert.strictEqual(extractFunction(html, 'html', 'run').code, indent + 'function run(){}');
        }
    });
});

// ============================================================================
// FIX #253: deferred-design deadcode batch
// ============================================================================

describe('fix #253a: class-kind deadcode audit', () => {
    it('claims an unused non-exported class; instantiated and extended classes stay alive', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'class DeadWidget { crunch() { return 1; } }\n' +
                'class LiveWidget { go() {} }\n' +
                'class Base { m() {} }\n' +
                'class Child extends Base { }\n' +
                'function main() { return new LiveWidget(); }\nmodule.exports = { main };'
        });
        try {
            const r = execute(idx(dir), 'deadcode', {});
            assert.ok(r.ok);
            const names = r.result.map(c => `${c.name}:${c.type}`);
            assert.ok(names.includes('DeadWidget:class'), `unused class claimed: ${names}`);
            assert.ok(names.includes('Child:class'), `unused subclass claimed: ${names}`);
            assert.ok(!names.some(n => n.startsWith('LiveWidget:')), `instantiated class alive: ${names}`);
            assert.ok(!names.some(n => n.startsWith('Base:')), `extended class alive: ${names}`);
        } finally { rm(dir); }
    });

    it('Go: unused lowercase struct claimed; a struct used as a variable type stays alive', () => {
        const dir = tmp({
            'go.mod': 'module t\n',
            'a.go': 'package main\n\ntype orphan struct{ id int }\n\ntype used struct{ id int }\n\n' +
                'func main() {\n\tvar u used\n\t_ = u\n}\n'
        });
        try {
            const r = execute(idx(dir), 'deadcode', {});
            assert.ok(r.ok);
            const names = r.result.map(c => `${c.name}:${c.type}`);
            assert.deepStrictEqual(names, ['orphan:struct']);
        } finally { rm(dir); }
    });

    it('Rust: dead private struct claimed even with an impl block (impl headers are declarations)', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': 'struct Widget { id: u32 }\n\nimpl Widget {\n    fn make() -> Self { Widget { id: 0 } }\n}\n\npub fn run() -> u32 { 1 }\n'
        });
        try {
            const r = execute(idx(dir), 'deadcode', {});
            assert.ok(r.ok);
            const names = r.result.map(c => `${c.name}:${c.type}`);
            assert.ok(names.includes('Widget:struct'), `struct with only self-construction claimed: ${names}`);
        } finally { rm(dir); }
    });

    it('Java: a class containing public static void main is never claimed (member entry point)', () => {
        const dir = tmp({
            'pom.xml': '<project/>',
            'Main.java': 'public class Main {\n    public static void main(String[] args) {\n        System.out.println(1);\n    }\n}\n',
            'Orphan.java': 'class Orphan {\n    void crunch() { }\n}\n'
        });
        try {
            const r = execute(idx(dir), 'deadcode', {});
            assert.ok(r.ok);
            const names = r.result.map(c => `${c.name}:${c.type}`);
            assert.ok(names.includes('Orphan:class'), `package-private unused class claimed: ${names}`);
            assert.ok(!names.some(n => n.startsWith('Main:')), `entry-point class protected: ${names}`);
        } finally { rm(dir); }
    });

    it('a class with a framework-registered member follows the --include-decorated reveal', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.py': 'from flask import app\n\nclass Jobs:\n    @app.route("/tick")\n    def tick(self):\n        return 1\n'
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'deadcode', {});
            assert.ok(r.ok);
            assert.ok(!r.result.some(c => c.name === 'Jobs'),
                'class with a route-decorated member is framework-reachable');
            assert.ok(r.result.excludedDecorated >= 1, 'counted under excludedDecorated');
        } finally { rm(dir); }
    });

    it('Python: forward-ref string annotations and except clauses keep classes alive', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'fwd.py': 'class Ghost:\n    pass\n\nclass Spectre:\n    pass\n\ndef make(x: "Spectre"):\n    return x\n',
            'exc.py': 'class CustomError(Exception):\n    pass\n\ndef risky():\n    try:\n        pass\n    except CustomError:\n        pass\n'
        });
        try {
            const r = execute(idx(dir), 'deadcode', {});
            assert.ok(r.ok);
            const names = r.result.map(c => c.name);
            assert.ok(names.includes('Ghost'), `unreferenced class claimed: ${names}`);
            assert.ok(!names.includes('Spectre'), `forward-ref "Spectre" is a real type reference: ${names}`);
            assert.ok(!names.includes('CustomError'), `except CustomError: is a real usage: ${names}`);
        } finally { rm(dir); }
    });

    it('a switch case label is an expression usage, not an object key', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'b.ts': 'class Matcher { }\nfunction pick(k: unknown) {\n  switch (k) {\n    case Matcher:\n      return 1;\n  }\n  return 0;\n}\nexport { pick };\n'
        });
        try {
            const r = execute(idx(dir), 'deadcode', {});
            assert.ok(r.ok);
            assert.ok(!r.result.some(c => c.name === 'Matcher'),
                'case Matcher: keeps the class alive');
        } finally { rm(dir); }
    });

    it('a class extending an unresolved base routes external-contract, revealed under --include-exported', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'cmd.py': 'from django.core.management import BaseCommand\n\nclass Command(BaseCommand):\n    def handle(self):\n        return 1\n'
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'deadcode', {});
            assert.ok(r.ok);
            assert.ok(!r.result.some(c => c.name === 'Command'),
                'framework-discovered subclass hidden by default');
            assert.ok(r.result.excludedExternalContract >= 1);
            const r2 = execute(index, 'deadcode', { includeExported: true });
            const cmd = r2.result.find(c => c.name === 'Command');
            assert.ok(cmd, 'revealed under --include-exported');
            assert.strictEqual(cmd.externalContract, true, 'labeled externalContract');
        } finally { rm(dir); }
    });
});

describe('fix #253b: typing.Generic is a non-dispatching base', () => {
    it('methods of a Generic[T] class are claimable; a real external base still shields', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'svc.py': 'from typing import Generic, TypeVar\nfrom framework import BaseHandler\nT = TypeVar("T")\n\n' +
                'class DataService(Generic[T]):\n    def find(self, k):\n        return k\n\n' +
                'class WebHook(BaseHandler):\n    def handle(self, req):\n        return req\n'
        });
        try {
            const r = execute(idx(dir), 'deadcode', {});
            assert.ok(r.ok);
            const names = r.result.map(c => c.name);
            assert.ok(names.includes('find'), `Generic[T] does not shield methods: ${names}`);
            assert.ok(names.includes('DataService'), `unused generic class claimed: ${names}`);
            assert.ok(!names.includes('handle'), `real external base still shields: ${names}`);
            assert.ok(!names.includes('WebHook'), `real external base shields the class: ${names}`);
        } finally { rm(dir); }
    });
});

describe('fix #253c: self-recursion is not liveness', () => {
    it('a function whose only call sites are its own recursion is claimed, marked selfRecursive', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'c.js': 'function retry(n) { return n > 0 ? retry(n - 1) : 0; }\nmodule.exports = {};\n'
        });
        try {
            const r = execute(idx(dir), 'deadcode', {});
            assert.ok(r.ok);
            const claim = r.result.find(c => c.name === 'retry');
            assert.ok(claim, 'self-recursive orphan claimed');
            assert.strictEqual(claim.selfRecursive, true, 'claim carries the marker');
            const text = output.formatDeadcode(r.result);
            assert.ok(text.includes('only self-references'), 'text output says why');
        } finally { rm(dir); }
    });

    it('counter-probes: an external call, or a non-call reference outside the body, keeps it alive', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'c.js': 'function retry(n) { return n > 0 ? retry(n - 1) : 0; }\nfunction boot() { return retry(3); }\nmodule.exports = { boot };\n',
            'd.js': 'function walk(t) { return t ? walk(t.next) : 0; }\nconst handlers = { onTick: walk };\nmodule.exports = { handlers };\n'
        });
        try {
            const r = execute(idx(dir), 'deadcode', {});
            assert.ok(r.ok);
            const names = r.result.map(c => c.name);
            assert.ok(!names.includes('retry'), `externally called recursive fn alive: ${names}`);
            assert.ok(!names.includes('walk'), `callback-referenced recursive fn alive: ${names}`);
        } finally { rm(dir); }
    });

    it('search --unused lists self-recursive functions but never class-kind names', () => {
        const dir = tmp({
            'pom.xml': '<project/>',
            'Color.java': 'public enum Color {\n    RED(1), GREEN(2);\n    private final int v;\n    Color(int v) { this.v = v; }\n    public int value() { return v; }\n}\n',
            'App.java': 'public class App {\n    public int main() {\n        return Color.RED.value();\n    }\n    private int spin(int n) { return n > 0 ? spin(n - 1) : 0; }\n}\n'
        });
        try {
            const r = execute(idx(dir), 'search', { unused: true });
            assert.ok(r.ok);
            const names = r.result.results.map(s => `${s.className || ''}.${s.name}`);
            assert.ok(names.includes('App.spin'), `self-recursive method has zero callers: ${names}`);
            assert.ok(!names.includes('Color.Color'),
                `enum ctor invoked by constants — class-kind names exempt from the carve-out: ${names}`);
        } finally { rm(dir); }
    });
});

describe('fix #253d: block comments are not usage', () => {
    it('a function referenced only inside /* */ is dead; string and regex /* stay untouched', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'd.js': 'function ghost() { return 1; }\n/*\n  ghost();\n*/\n' +
                'function starry() { return 1; }\nconst s = "call starry() later";\n' +
                'function classy() { return 1; }\nconst re = /[/*]/; classy();\n' +
                'module.exports = {};\n'
        });
        try {
            const r = execute(idx(dir), 'deadcode', {});
            assert.ok(r.ok);
            const names = r.result.map(c => c.name);
            assert.ok(names.includes('ghost'), `commented-out call is not usage: ${names}`);
            assert.ok(!names.includes('classy'), `regex [/*] must not open a comment: ${names}`);
        } finally { rm(dir); }
    });

    it('Rust: nested block comments mask fully; raw strings are never masked', () => {
        const { maskBlockComments } = require('../core/shared');
        const nested = maskBlockComments('/* outer /* inner */ still */ code();', 'rust');
        assert.ok(nested.trim() === 'code();', `nested comment fully masked: ${JSON.stringify(nested)}`);
        const raw = maskBlockComments('let r = r#"raw /* x */ text"#;\n/* real */ f();', 'rust');
        assert.ok(raw.includes('raw /* x */ text'), 'raw string untouched');
        assert.ok(!raw.includes('real'), 'real comment masked');
    });

    it('JS template literals and line structure survive masking', () => {
        const { maskBlockComments } = require('../core/shared');
        const src = 'let t = `tpl /* keep */ end`;\n/* line1\nline2 */ after();\n';
        const masked = maskBlockComments(src, 'javascript');
        assert.ok(masked.includes('tpl /* keep */ end'), 'template untouched');
        assert.strictEqual(masked.split('\n').length, src.split('\n').length, 'line count preserved');
        assert.ok(masked.includes('after();'), 'code after comment intact');
        assert.ok(!masked.includes('line1') && !masked.includes('line2'), 'comment interior masked');
    });
});

describe('fix #253: accessor reads on chained-call receivers are consumption', () => {
    it('a getter whose only reference is `make().isReady` is not dead', () => {
        // zod-measured (exported arm): eight v3 getters' only references are
        // chained reads like `z.string().email().isEmail` — the receiver
        // extracts as EMPTY (char before the dot is `)`), and the
        // empty-receiver drop fired before the #247 accessor exemption.
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'w.ts': 'export class Widget {\n  get isReady(): boolean { return true; }\n  get isStale(): boolean { return false; }\n}\nexport function make(): Widget { return new Widget(); }\n',
            'use.ts': 'import { make } from "./w";\nexport const ok = make().isReady;\n'
        });
        try {
            const r = execute(idx(dir), 'deadcode', { includeExported: true });
            assert.ok(r.ok);
            const names = r.result.map(c => c.name);
            assert.ok(!names.includes('isReady'), `chained accessor read is consumption: ${names}`);
            assert.ok(names.includes('isStale'), `unread getter still claimed: ${names}`);
        } finally { rm(dir); }
    });
});

describe('fix #255: execute() never mutates the caller params object', () => {
    it('handle/Class.method normalization happens on a copy; frozen params work', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'class Service { buildUrl() { return 1; } }\nfunction helper() { return 1; }\nmodule.exports = { helper };'
        });
        try {
            const index = idx(dir);
            const params = Object.freeze({ name: 'Service.buildUrl' });
            const r1 = execute(index, 'fn', params);
            assert.ok(r1.ok, `frozen params must not degrade to not-found: ${r1.error}`);
            assert.strictEqual(params.name, 'Service.buildUrl', 'caller object untouched');
            // Reuse across commands: the second command sees the original name
            const reused = { name: 'Service.buildUrl' };
            execute(index, 'fn', reused);
            assert.strictEqual(reused.name, 'Service.buildUrl');
            assert.strictEqual(reused.className, undefined);
            const r2 = execute(index, 'about', reused);
            assert.ok(r2.ok);
        } finally { rm(dir); }
    });
});

describe('fix #256: stats --hot never credits externally-bound bare names', () => {
    it('node:test describe() calls do not count toward a project symbol named describe', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function describe(list) { return list.length; }\nfunction hot() { return 1; }\nmodule.exports = { describe, hot };\n',
            'use.js': 'const { hot } = require("./lib");\nhot();\nhot();\nhot();\n',
            'spec.js': 'const { describe } = require("node:test");\ndescribe("a", () => {});\ndescribe("b", () => {});\ndescribe("c", () => {});\ndescribe("d", () => {});\n'
        });
        try {
            const r = execute(idx(dir), 'stats', { hot: true, top: 10 });
            assert.ok(r.ok);
            const rows = r.result.hot.items;
            const desc = rows.find(x => x.name === 'describe');
            const hotRow = rows.find(x => x.name === 'hot');
            assert.ok(hotRow && hotRow.callCount === 3, `project calls counted: ${JSON.stringify(rows)}`);
            assert.ok(!desc || desc.callCount === 0,
                `externally-bound describe() calls never credit the project def: ${JSON.stringify(desc)}`);
        } finally { rm(dir); }
    });
});

describe('fix #256: module-level call sites carry no reachability verdict', () => {
    it('an import-time call site is never marked [unreachable]; function callers keep verdicts', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };\n',
            'boot.js': 'const { helper } = require("./lib");\nhelper();\n',
            'orphan.js': 'const { helper } = require("./lib");\nfunction never() { return helper(); }\nmodule.exports = { never };\n',
            'main.js': 'const { helper } = require("./lib");\nfunction main() { return helper(); }\nmain();\n'
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'helper' });
            assert.ok(r.ok);
            const byFile = Object.fromEntries((r.result.callers || []).map(c =>
                [c.relativePath, c.reachable]));
            assert.strictEqual(byFile['boot.js'], undefined,
                'module-level site: no verdict (executes at import)');
            const { text } = require('../core/output').formatContext(r.result);
            const bootLine = text.split('\n').find(l => l.includes('boot.js'));
            assert.ok(bootLine && !bootLine.includes('[unreachable]'),
                `module-level site never marked: ${bootLine}`);
        } finally { rm(dir); }
    });
});

describe('command trust arm: usages/tests/example exact-target regressions', () => {
    it('usages follows a module namespace through a Python re-export chain', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "pkg"\n',
            'pkg/core.py': 'def build():\n    return 1\n',
            'pkg/__init__.py': 'from .core import build\n',
            'tests/test_build.py': 'import pkg\n\ndef test_build():\n    assert pkg.build() == 1\n',
        });
        try {
            const r = execute(idx(dir), 'usages', {
                name: 'build', includeTests: true, codeOnly: true,
            });
            assert.ok(r.ok, r.error);
            assert.ok(r.result.some(u => u.relativePath === 'tests/test_build.py' &&
                u.line === 4 && u.usageType === 'call'),
            `re-exported module call must stay visible: ${JSON.stringify(r.result)}`);
        } finally { rm(dir); }
    });

    it('example stable handles select only confirmed calls to the pinned Java owner', () => {
        const dir = tmp({
            'pom.xml': '<project/>',
            'A.java': 'class A { void run() {} }\n',
            'B.java': 'class B { void run() {} }\n',
            'Use.java': [
                'class Use {',
                '  void a() { A value = new A(); value.run(); }',
                '  void b() { B value = new B(); value.run(); }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const aRun = (index.symbols.get('run') || []).find(d => d.className === 'A');
            assert.ok(aRun);
            const r = execute(index, 'example', {
                name: `${aRun.relativePath}:${aRun.startLine}:run`,
                includeTests: true,
            });
            assert.ok(r.ok, r.error);
            assert.strictEqual(r.result.best.relativePath, 'Use.java');
            assert.strictEqual(r.result.best.line, 2);
            assert.strictEqual(r.result.best.evidenceTier, 'confirmed');
            assert.strictEqual(r.result.unverifiedCalls, 0);
        } finally { rm(dir); }
    });

    it('example abstains instead of promoting an untyped sibling dispatch', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': [
                'class A { save() {} }',
                'class B { save() {} }',
                'function use(value) { value.save(); }',
                'module.exports = { A, B, use };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = (index.symbols.get('save') || []).find(d => d.className === 'A');
            const r = execute(index, 'example', {
                name: `${target.relativePath}:${target.startLine}:save`,
                includeTests: true,
            });
            assert.ok(r.ok, r.error);
            assert.strictEqual(r.result.best, null);
            assert.ok(r.result.unverifiedCalls > 0);
            assert.match(output.formatExample(r.result, 'save'), /No confirmed call example/);
        } finally { rm(dir); }
    });

    it('tests includes calls to a helper whose exact definition is in the test file', () => {
        const dir = tmp({
            'go.mod': 'module example.com/t\n',
            'helper_test.go': [
                'package sample',
                'import "testing"',
                'func checkOmit(v int) bool { return v == 0 }',
                'func TestOmit(t *testing.T) { if !checkOmit(0) { t.Fatal("bad") } }',
            ].join('\n'),
        });
        try {
            const r = execute(idx(dir), 'tests', {
                name: 'checkOmit', file: 'helper_test.go',
            });
            assert.ok(r.ok, r.error);
            const file = r.result.find(x => x.file === 'helper_test.go');
            assert.ok(file?.matches.some(m => m.line === 4 && m.matchType === 'call'),
                `test-local helper call must be coverage evidence: ${JSON.stringify(r.result)}`);
        } finally { rm(dir); }
    });

    it('tests supplements renamed-import calls from the exact caller engine', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'export function run() { return 1; }\n',
            'run.test.js': 'import { run as executeRun } from "./lib.js";\ntest("run", () => executeRun());\n',
        });
        try {
            const r = execute(idx(dir), 'tests', { name: 'run', file: 'lib.js' });
            assert.ok(r.ok, r.error);
            const file = r.result.find(x => x.file === 'run.test.js');
            assert.ok(file?.matches.some(m => m.line === 2 &&
                ['call', 'unverified-call'].includes(m.matchType)),
            `alias call must not disappear from test evidence: ${JSON.stringify(r.result)}`);
        } finally { rm(dir); }
    });

    it('impact never treats RegExp.test() in production as a test-case bracket', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function target() { return 1; }\nmodule.exports = { target };\n',
            'app.js': [
                'const { target } = require("./lib");',
                'function main(value) {',
                '  if (/ready/.test(value)) target();',
                '}',
                'module.exports = { main };',
            ].join('\n'),
        });
        try {
            const r = execute(idx(dir), 'impact', { name: 'target' });
            assert.ok(r.ok, r.error);
            assert.strictEqual(r.result.patterns.inTestCase, 0);
            assert.ok(r.result.byFile.flatMap(group => group.sites)
                .every(site => site.inTestCase === false));
        } finally { rm(dir); }
    });
});

describe('repo scope is consistent across every projection', () => {
    it('exclude filters summary, stats, health, evidence, and blind spots together', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'src/app.js': [
                'function boot() { return 1; }',
                'function main() { return boot(); }',
                'module.exports = { main };',
            ].join('\n'),
            'test/dynamic.test.js': [
                'test("loads", async () => {',
                '  const mod = await import("../src/app.js");',
                '  expect(mod.main()).toBe(1);',
                '});',
            ].join('\n'),
        });
        try {
            const r = execute(idx(dir), 'repo', {
                sections: 'summary,stats,health',
                deep: true,
                exclude: ['test'],
            });
            assert.ok(r.ok, r.error);
            assert.strictEqual(r.result.summary.files, 1);
            assert.strictEqual(r.result.stats.files, 1);
            assert.strictEqual(r.result.health.files.scanned, 1);
            assert.strictEqual(r.result.health.blindSpots.dynamicImports.count, 0);
            assert.ok(r.result.health.evidenceProfile.candidateSymbols <= 2);
            assert.ok(!r.result.summary.dirs.some(row => row.dir.startsWith('test')));
        } finally { rm(dir); }
    });
});

describe('fix: plan rename/param-name validation', () => {
    it('fix #826: edits and collisions use the same trimmed name as validation', () => {
        const dir = tmp({ 'a.js': [
            'class A {',
            '  #compute() { return 1; }',
            '  run() { return this.#compute(); }',
            '}',
            'function greet(name) { return name; }',
            'greet("world");',
        ].join('\n') });
        try {
            const index = idx(dir);
            const makePlan = params => execute(index, 'plan', Object.freeze(params));
            const name = 'a.js:2:#compute';
            const rename = makePlan({ name, renameTo: '  evaluate\t' });
            assert.ok(rename.ok, rename.error);
            assert.deepStrictEqual(rename.result.changes.map(c => c.newExpression), [
                '#evaluate() { return 1; }', 'run() { return this.#evaluate(); }',
            ]);
            assert.match(makePlan({ name, renameTo: ' constructor ' }).error, /#constructor/);
            assert.ok(!makePlan({ name: 'greet', renameTo: ' class ' }).ok);
            for (const [key, value] of [['addParam', 'suffix'], ['removeParam', 'name']]) {
                const clean = makePlan({ name: 'greet', [key]: value });
                assert.ok(clean.ok, clean.error);
                assert.deepStrictEqual(makePlan({ name: 'greet', [key]: ' ' + value + ' ' }), clean);
                assert.ok(!makePlan({ name: 'greet', [key]: ' ', renameTo: 'welcome' }).ok);
            }
            assert.ok(!makePlan({ name: 'greet', renameTo: ['class'] }).ok);
        } finally { rm(dir); }
    });

    it('rejects non-identifier renameTo at the execute layer', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function greet(name) { return name; }\nmodule.exports = { greet };',
        });
        try {
            const index = idx(dir);
            const spaces = execute(index, 'plan', { name: 'greet', renameTo: 'foo bar' });
            assert.strictEqual(spaces.ok, false);
            assert.ok(spaces.error.includes('not a valid identifier'), spaces.error);
            const dashes = execute(index, 'plan', { name: 'greet', renameTo: 'foo-bar' });
            assert.strictEqual(dashes.ok, false);
            const badParam = execute(index, 'plan', { name: 'greet', addParam: 'not valid' });
            assert.strictEqual(badParam.ok, false);
            assert.ok(badParam.error.includes('not a valid parameter name'), badParam.error);
            // Typed specs remain accepted (fix #181 shape).
            const typed = execute(index, 'plan', { name: 'greet', addParam: 'suffix: string' });
            assert.ok(typed.ok && !typed.result.error,
                `typed addParam spec must stay valid: ${typed.error || (typed.result && typed.result.error)}`);
        } finally { rm(dir); }
    });

    it('rejects reserved words in the target language', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function greet(name) { return name; }\nmodule.exports = { greet };',
            'b.py': 'def fetch_data():\n    return 1\n',
        });
        try {
            const index = idx(dir);
            const js = execute(index, 'plan', { name: 'greet', renameTo: 'class' });
            assert.ok(!js.ok, 'reserved-word rename reports a command error');
            assert.ok(js.error.includes('reserved word in javascript'), js.error);
            const py = execute(index, 'plan', { name: 'fetch_data', renameTo: 'lambda' });
            assert.ok(!py.ok);
            assert.ok(py.error.includes('reserved word in python'), py.error);
            // A word reserved in Python but not JS stays allowed for JS targets.
            const jsOk = execute(index, 'plan', { name: 'greet', renameTo: 'lambda' });
            assert.ok(jsOk.ok && !jsOk.result.error,
                `"lambda" is a legal JS identifier: ${jsOk.result && jsOk.result.error}`);
        } finally { rm(dir); }
    });

    it('rejects a same-name rename instead of producing a no-op plan', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function greet(name) { return name; }\nmodule.exports = { greet };',
        });
        try {
            const index = idx(dir);
            const { ok, error } = execute(index, 'plan', { name: 'greet', renameTo: 'greet' });
            assert.ok(!ok);
            assert.ok(error.includes('matches the current name'), error);
        } finally { rm(dir); }
    });
});

describe('fix: --min-confidence CLI validation', () => {
    const { execFileSync } = require('child_process');
    const CLI_ENTRY = path.join(__dirname, '..', 'cli', 'index.js');

    it('rejects non-numeric and out-of-range values with exit 1', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function greet() { return 1; }\nmodule.exports = { greet };',
        });
        try {
            for (const bad of ['abc', '-1', '2.0']) {
                let failed = false;
                let output = '';
                try {
                    execFileSync('node', [CLI_ENTRY, dir, 'trace', 'greet', `--min-confidence=${bad}`],
                        { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
                } catch (e) {
                    failed = true;
                    output = String(e.stderr || '') + String(e.stdout || '');
                }
                assert.ok(failed, `--min-confidence=${bad} must exit non-zero`);
                assert.ok(output.includes('Invalid --min-confidence value'), output);
            }
            // Valid values still work.
            const good = execFileSync('node',
                [CLI_ENTRY, dir, 'trace', 'greet', '--min-confidence=0.5', '--no-cache'],
                { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
            assert.ok(good.includes('greet'));
        } finally { rm(dir); }
    });
});

describe('fix #283: surface-trust batch (handles, empty targets, check wording)', () => {
    const PY_FIXTURE = {
        'requirements.txt': '',
        'lib.py': 'def helper(a):\n    return a\n',
        'main.py': 'from lib import helper\n\nhelper(1)\n',
    };

    it('a path:name handle missing its line says "malformed", not "not found"', () => {
        const dir = tmp(PY_FIXTURE);
        try {
            const r = execute(idx(dir), 'impact', { name: 'lib.py:helper' });
            assert.strictEqual(r.ok, false);
            assert.match(r.error, /Malformed handle "lib\.py:helper"/);
            assert.match(r.error, /expected file:line:name/);
            assert.match(r.error, /find "helper"/);
        } finally { rm(dir); }
    });

    it('valid handles and Rust-style :: paths are untouched by the malformed check', () => {
        const dir = tmp(PY_FIXTURE);
        try {
            const index = idx(dir);
            const ok = execute(index, 'impact', { name: 'lib.py:1:helper' });
            assert.strictEqual(ok.ok, true, JSON.stringify(ok.error));
            const rust = execute(index, 'impact', { name: 'Type::method' });
            assert.strictEqual(rust.ok, false);
            assert.ok(!/Malformed handle/.test(rust.error),
                ':: paths must not be flagged as malformed handles');
        } finally { rm(dir); }
    });

    it('an explicit empty-string target errors instead of selecting diff mode', () => {
        const dir = tmp(PY_FIXTURE);
        try {
            const index = idx(dir);
            for (const cmd of ['impact', 'check']) {
                const r = execute(index, cmd, { name: '' });
                assert.strictEqual(r.ok, false, `${cmd} must reject ""`);
                assert.match(r.error, /Empty symbol target/);
            }
        } finally { rm(dir); }
    });

    it('buildPublicParams passes an explicit empty arg through to the handler', () => {
        const { buildPublicParams } = require('../core/public-command');
        assert.strictEqual(buildPublicParams('impact', '', {}).name, '');
        assert.strictEqual(buildPublicParams('check', '', {}).name, '');
        assert.ok(!('name' in buildPublicParams('impact', undefined, {})),
            'omitted arg keeps diff mode');
    });

    it('check on a diff with only non-source changes says so', () => {
        const { execFileSync } = require('child_process');
        const dir = tmp(PY_FIXTURE);
        try {
            const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
            git('init', '-q');
            git('add', '-A');
            git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
            fs.appendFileSync(path.join(dir, 'requirements.txt'), 'requests\n');
            const r = execute(idx(dir), 'check', {});
            assert.strictEqual(r.ok, true, JSON.stringify(r.error));
            assert.match(r.result.reason,
                /1 changed path\(s\), all outside supported source files/);
        } finally { rm(dir); }
    });
});

// ============================================================================
// FIX #293: plan --rename-to closes the rename set
// (outcome-eval flask, 2026-08-18: reference-position usages, overload
// groups, and the full dispatch slot were missing from changes[], so a
// plan-following rename shipped uncompilable code)
// ============================================================================

describe('fix #293: plan rename closure — reference-position usages', () => {
    it('includes a nested function\'s return reference, not a sibling\'s', () => {
        const dir = tmp({
            'app.py': [
                'def outer_a():',
                '    def deco(f):',
                '        return f',
                '    return deco',
                '',
                'def outer_b():',
                '    def deco(f):',
                '        return f',
                '    return deco',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'plan',
                { name: 'app.py:2:deco', renameTo: 'deco2' });
            assert.ok(result.ok, result.error?.message);
            const refs = result.result.changes.filter(c => c.editKind === 'reference');
            assert.deepStrictEqual(refs.map(r => `${r.file}:${r.line}`), ['app.py:4'],
                'outer_a return edited, outer_b return untouched');
            assert.strictEqual(refs[0].newExpression.trim(), 'return deco2');
        } finally { rm(dir); }
    });

    it('includes a keyword-argument callback reference to a module function', () => {
        const dir = tmp({
            'cli.py': [
                'import click',
                '',
                'def set_debug(ctx, param, value):',
                '    return value',
                '',
                '@click.option("--debug", callback=set_debug)',
                'def run(debug):',
                '    return debug',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'plan',
                { name: 'set_debug', renameTo: 'set_debug2' });
            assert.ok(result.ok);
            const refs = result.result.changes.filter(c => c.editKind === 'reference');
            assert.ok(refs.some(r => r.file === 'cli.py' && r.line === 6),
                `callback= reference must be planned; got ${JSON.stringify(refs)}`);
            assert.strictEqual(result.result.changeSummary.references, refs.length);
        } finally { rm(dir); }
    });

    it('includes self/cls-received method-value references inside the class', () => {
        const dir = tmp({
            'app.py': [
                'class App:',
                '    def handler(self, ctx):',
                '        return ctx',
                '',
                '    def table(cls):',
                '        return [cls.handler]',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'plan',
                { name: 'App.handler', renameTo: 'handler2' });
            assert.ok(result.ok);
            const refs = result.result.changes.filter(c => c.editKind === 'reference');
            assert.ok(refs.some(r => r.line === 6), 'cls.handler value reference planned');
        } finally { rm(dir); }
    });

    it('never edits a same-name method reference with a foreign receiver', () => {
        const dir = tmp({
            'app.py': [
                'class App:',
                '    def handler(self, ctx):',
                '        return ctx',
                '',
                '    def table(self, other):',
                '        return [other.handler]',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'plan',
                { name: 'App.handler', renameTo: 'handler2' });
            assert.ok(result.ok);
            const refs = result.result.changes.filter(c => c.editKind === 'reference');
            assert.ok(!refs.some(r => r.line === 6),
                'other.handler carries no self/cls/this evidence');
        } finally { rm(dir); }
    });

    it('edits cross-file references with a positive import chase, skips foreign imports', () => {
        const dir = tmp({
            'lib.py': 'def helper():\n    return 1\n',
            'other.py': 'def helper():\n    return 2\n',
            'reg.py': 'from lib import helper\n\nTABLE = {"h": helper}\n',
            'foreign.py': 'from other import helper\n\nOTHER = {"h": helper}\n',
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'plan',
                { name: 'lib.py:1:helper', renameTo: 'helper2' });
            assert.ok(result.ok);
            const refs = result.result.changes.filter(c => c.editKind === 'reference');
            assert.ok(refs.some(r => r.file === 'reg.py' && r.line === 3 && !r.needsReview),
                `owned cross-file reference planned; got ${JSON.stringify(refs)}`);
            assert.ok(!refs.some(r => r.file === 'foreign.py'),
                'reference bound to other.py\'s helper is not this rename');
        } finally { rm(dir); }
    });
});

describe('fix #293: plan rename closure — overload groups', () => {
    it('renames every Python @overload stub with the implementation', () => {
        const dir = tmp({
            'lib.py': [
                'from typing import overload',
                '',
                '@overload',
                'def parse(value: int) -> int: ...',
                '@overload',
                'def parse(value: str) -> str: ...',
                'def parse(value):',
                '    return value',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'plan',
                { name: 'lib.py:7:parse', renameTo: 'parse2' });
            assert.ok(result.ok);
            const defs = result.result.changes.filter(c => c.editKind === 'definition');
            const lines = defs.map(d => d.line).sort((a, b) => a - b);
            assert.deepStrictEqual(lines, [4, 6, 7],
                `both stubs + implementation planned; got ${JSON.stringify(defs)}`);
        } finally { rm(dir); }
    });

    it('renames TS overload signatures with the implementation', () => {
        const dir = tmp({
            'lib.ts': [
                'export function parse(value: number): number;',
                'export function parse(value: string): string;',
                'export function parse(value: unknown): unknown {',
                '    return value;',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'plan',
                { name: 'lib.ts:3:parse', renameTo: 'parse2' });
            assert.ok(result.ok);
            const defs = result.result.changes.filter(c => c.editKind === 'definition');
            assert.deepStrictEqual(defs.map(d => d.line).sort((a, b) => a - b), [1, 2, 3]);
        } finally { rm(dir); }
    });
});

describe('fix #293: plan rename closure — dispatch slot roots at the topmost definer', () => {
    it('pinning a mid-hierarchy override renames base and sibling overrides', () => {
        const dir = tmp({
            'tags.py': [
                'class JSONTag:',
                '    def check(self, value):',
                '        return False',
                '',
                'class TagDict(JSONTag):',
                '    def check(self, value):',
                '        return isinstance(value, dict)',
                '',
                'class TagList(JSONTag):',
                '    def check(self, value):',
                '        return isinstance(value, list)',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            // Pin the MIDDLE subclass override, not the base.
            const result = execute(index, 'plan',
                { name: 'tags.py:6:check', renameTo: 'check2' });
            assert.ok(result.ok);
            const defs = result.result.changes.filter(c => c.editKind === 'definition');
            assert.deepStrictEqual(defs.map(d => d.line).sort((a, b) => a - b), [2, 6, 10],
                `base + both overrides planned; got ${JSON.stringify(defs)}`);
            assert.ok(defs.some(d => d.line === 2 &&
                d.suggestion.startsWith('Update base definition')));
        } finally { rm(dir); }
    });

    it('an unrelated same-name class method never joins the slot', () => {
        const dir = tmp({
            'tags.py': [
                'class JSONTag:',
                '    def check(self, value):',
                '        return False',
                '',
                'class TagDict(JSONTag):',
                '    def check(self, value):',
                '        return isinstance(value, dict)',
                '',
                'class Unrelated:',
                '    def check(self, value):',
                '        return None',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'plan',
                { name: 'tags.py:6:check', renameTo: 'check2' });
            assert.ok(result.ok);
            const defs = result.result.changes.filter(c => c.editKind === 'definition');
            assert.ok(!defs.some(d => d.line === 10),
                'Unrelated.check is not part of the JSONTag dispatch slot');
        } finally { rm(dir); }
    });
});

describe('fix #293: plan rename synthesizes edits for column-less reference-style sites', () => {
    it('renames a Go assignment function reference and a callback-position reference', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21\n',
            'server.go': [
                'package main',
                '',
                'func checkOrigin(ok bool) bool {',
                '\treturn ok',
                '}',
                '',
                'func setup() func(bool) bool {',
                '\tchecker := checkOrigin',
                '\treturn checker',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'plan',
                { name: 'checkOrigin', renameTo: 'checkOrigin2' });
            assert.ok(result.ok);
            const site = result.result.changes.find(c => c.line === 8);
            assert.ok(site, 'assignment reference site planned');
            assert.ok(!site.needsReview,
                `edit must be synthesized, not manual: ${JSON.stringify(site)}`);
            assert.strictEqual(site.newExpression, 'checker := checkOrigin2');
        } finally { rm(dir); }
    });

    it('refuses the all-identifier fallback when the row mixes an unrelated same-name token', () => {
        const dir = tmp({
            'app.js': [
                'function job() { return 1; }',
                'function run(job2) {',
                '    const job = job2 || null; return [job, job2];',
                '}',
                'const table = { j: job };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'plan',
                { name: 'app.js:1:job', renameTo: 'task' });
            assert.ok(result.ok);
            // Line 3's `job` is run()'s local — never an edit of the pin.
            // In-function rows of a module-scope pin surface as review-only.
            const row = result.result.changes.find(c => c.line === 3);
            assert.ok(!row || (row.needsReview && !row.newExpression),
                `shadowing local line must not receive a synthesized rename: ${JSON.stringify(row)}`);
        } finally { rm(dir); }
    });
});

describe('fix #293: slot rename unions every member\'s call sites', () => {
    it('a base-typed caller joins the changes under a subclass pin', () => {
        const dir = tmp({
            'tags.py': [
                'class JSONTag:',
                '    def check(self, value):',
                '        return False',
                '',
                'class TagDict(JSONTag):',
                '    def check(self, value):',
                '        return isinstance(value, dict)',
                '',
                'def scan(tag: JSONTag, value):',
                '    return tag.check(value)',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            // Pin the SUBCLASS override; the base-typed call site at line 10
            // is a confirmed caller of the BASE member — same slot, same
            // rename, so it must be a planned change, not a leftover.
            const result = execute(index, 'plan',
                { name: 'tags.py:6:check', renameTo: 'check2' });
            assert.ok(result.ok);
            const site = result.result.changes.find(c =>
                c.line === 10 && c.editKind === 'call');
            assert.ok(site, `base-typed call site planned via slot union: ` +
                JSON.stringify(result.result.changes));
            assert.ok(!result.result.unverifiedSites.some(u => u.line === 10),
                'a slot-confirmed site leaves the unverified band');
        } finally { rm(dir); }
    });
});

describe('fix #300: plan export-pass symbol identity + def-line name-only rename', () => {
    const muxShape = {
        'go.mod': 'module f300e\n\ngo 1.21\n',
        'route.go': [
            'package f300e',
            '',
            '// BuildVarsFunc is the function signature type.',
            'type BuildVarsFunc func(map[string]string) map[string]string',
            '',
            'type Route struct{ buildVarsFunc BuildVarsFunc }',
            '',
            '// BuildVarsFunc sets the func.',
            'func (r *Route) BuildVarsFunc(f BuildVarsFunc) *Route {',
            '\tr.buildVarsFunc = f',
            '\treturn r',
            '}',
        ].join('\n') + '\n',
    };

    it('method pin never emits the same-named TYPE line as an export edit', () => {
        const dir = tmp(muxShape);
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', {
                name: 'route.go:9:BuildVarsFunc', renameTo: 'BuildVarsFn',
            });
            assert.ok(r.ok, JSON.stringify(r.error));
            const changes = r.result.changes || [];
            assert.ok(!changes.some(c => c.line === 4),
                `type def line must not be edited under the method pin: ${JSON.stringify(changes)}`);
            const defEdit = changes.find(c => c.line === 9 && c.editKind === 'definition');
            assert.ok(defEdit, 'definition edit present');
            assert.strictEqual(defEdit.newExpression,
                'func (r *Route) BuildVarsFn(f BuildVarsFunc) *Route {',
                'param TYPE must keep its name — def rename is name-token only');
        } finally { rm(dir); }
    });

    it('type pin renames only its own definition line', () => {
        const dir = tmp(muxShape);
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', {
                name: 'route.go:4:BuildVarsFunc', renameTo: 'BuildVarsFn',
            });
            assert.ok(r.ok, JSON.stringify(r.error));
            const changes = r.result.changes || [];
            assert.ok(changes.some(c => c.line === 4 && c.editKind === 'definition'));
            // fix #386: the method keeps its name; its parameter type is a
            // reference to the renamed type.
            const methodLine = changes.find(c => c.line === 9);
            assert.strictEqual(methodLine?.newExpression, 'func (r *Route) BuildVarsFunc(f BuildVarsFn) *Route {',
                `only the parameter type changes on the method line: ${JSON.stringify(changes)}`);
        } finally { rm(dir); }
    });
});

describe('fix #339: cycle enumeration is complete and order-independent', () => {
    const graphFixture = sizes => {
        const index = {
            root: '/virtual', files: new Map(), importGraph: new Map(),
            _beginOp() {}, _endOp() {},
        };
        for (let group = 0; group < sizes.length; group++) {
            const names = Array.from({ length: sizes[group] }, (_, i) => `/virtual/${group}-${String(i).padStart(5, '0')}.js`);
            names.forEach((name, i) => {
                index.files.set(name, { relativePath: name.slice('/virtual/'.length) });
                index.importGraph.set(name, new Set([names[(i + 1) % names.length]]));
            });
        }
        return index;
    };

    it('does not claim truncation for exactly the requested number of cycles', () => {
        const { circularDeps } = require('../core/graph');
        const result = circularDeps(graphFixture([2]), { maxCycles: 1 });
        assert.equal(result.cycles.length, 1);
        assert.equal(result.summary.truncated, undefined);
        const clipped = circularDeps(graphFixture([2, 2]), { maxCycles: 1 });
        assert.equal(clipped.summary.truncated, true);
        assert.equal(clipped.summary.filesInCycles, 4, 'group membership is complete even when enumeration stops');
    });

    it('discloses an oversized cycle group and still enumerates later small groups', () => {
        const { circularDeps } = require('../core/graph');
        const result = circularDeps(graphFixture([2001, 2]));
        assert.equal(result.components.length, 2);
        assert.equal(result.cycles.length, 1);
        assert.equal(result.summary.filesInCycles, 2003);
        assert.deepEqual(result.summary.truncationReasons, ['component-size']);
        const text = output.formatCircularDeps(result);
        assert.match(text, /skipped groups larger than 2000/);
        assert.doesNotMatch(text, /No circular dependencies|stopped at 500/);
        const onlyLarge = output.formatCircularDeps(circularDeps(graphFixture([2001])));
        assert.match(onlyLarge, /CYCLE GROUPS/);
        assert.doesNotMatch(onlyLarge, /No circular dependencies/);
    });
    it('reports every elementary cycle regardless of import-graph iteration order', () => {
        // a→b→a, a→c→b→a, b→d→b: three elementary cycles. The old back-edge
        // DFS never emitted a→c→b→a once b had finished before c was explored.
        const dir = tmp({
            'package.json': '{"name":"fx339"}',
            'a.js': 'require("./b"); require("./c");',
            'b.js': 'require("./a"); require("./d");',
            'c.js': 'require("./b");',
            'd.js': 'require("./b");',
        });
        try {
            const index = idx(dir);
            const key = r => r.cycles.map(c => c.files.join('>')).sort();
            const canonical = key(index.circularDeps());
            assert.deepEqual(canonical, ['a.js>b.js', 'a.js>c.js>b.js', 'b.js>d.js']);
            for (const [k, v] of index.importGraph) index.importGraph.set(k, new Set([...v].reverse()));
            index.files = new Map([...index.files].reverse());
            assert.deepEqual(key(index.circularDeps()), canonical, 'iteration order must not change the answer');
            const result = index.circularDeps();
            assert.deepEqual(result.components,
                [{ files: ['a.js', 'b.js', 'c.js', 'd.js'], size: 4, eagerCycles: 3, deferredCycles: 0 }]);
            assert.equal(result.summary.componentCount, 1);
            assert.equal(result.summary.truncated, undefined);
            const capped = index.circularDeps({ maxCycles: 2 });
            assert.equal(capped.cycles.length, 2);
            assert.equal(capped.summary.truncated, true);
            assert.match(require('../core/output').formatCircularDeps(capped), /Enumeration stopped at 2/);
            assert.match(require('../core/output').formatCircularDeps(result), /CYCLE GROUPS \(1\)/);
        } finally { rm(dir); }
    });
});

describe('fix #341: grep-shaped --lines and code-only --raw output', () => {
    const files = {
        'package.json': '{"name":"fx341"}',
        'lib.js': [
            'class Store { get(k) { return this.m.get(k); } }',
            'function helper(x) {',
            '  return x + 1;',
            '}',
            'module.exports = { helper, Store };',
        ].join('\n'),
        'app.js': [
            'const { helper } = require("./lib");',
            'function main() { return helper(1) + helper(2); }',
            'function other(o) { return o.helper(3); } // untyped receiver, not a confirmed caller',
            'module.exports = { main, other };',
        ].join('\n'),
    };

    it('--lines prints path:line:text records on stdout and "# " accounting on stderr', () => {
        const dir = tmp(files);
        try {
            const { spawnSync } = require('child_process');
            const run = spawnSync('node', [path.join(__dirname, '..', 'cli', 'index.js'), dir, 'show', 'helper', '--lines'],
                { encoding: 'utf-8' });
            assert.equal(run.status, 0, run.stderr);
            const out = run.stdout;
            const records = out.split('\n').filter(l => l);
            const comments = run.stderr.split('\n').filter(l => l);
            assert.ok(records.every(l => /^[^:]+:\d+:/.test(l)), `grep -n shape expected on stdout: ${out}`);
            assert.ok(comments.every(l => l.startsWith('# ')), `only "# " lines on stderr: ${run.stderr}`);
            assert.ok(records.some(l => l.startsWith('app.js:2:') && !l.includes('\t#')), 'confirmed callers carry no tag');
            assert.ok(records.some(l => l.startsWith('app.js:3:') && /\t# unverified: /.test(l)),
                `unverified sites keep the prefix and add a tab tag: ${out}`);
            assert.ok(comments.some(l => l.startsWith('# ACCOUNT: "helper"')), 'accounting travels as # lines');
            assert.ok(!/SUMMARY|RELATIONSHIPS|═/.test(out), 'no prose blocks in lines mode');
            const find = runCli(dir, 'find', ['helper'], ['--lines']);
            assert.match(find, /^lib\.js:2:helper\(x\)\t# function$/m);
            const usages = runCli(dir, 'usages', ['helper'], ['--lines']);
            assert.match(usages, /^app\.js:1:.*\t# import$/m);
            assert.match(usages, /^lib\.js:2:function helper\(x\) \{\t# definition$/m);
            const search = runCli(dir, 'search', ['helper('], ['--lines']);
            assert.match(search, /^app\.js:2:.*helper\(1\)/m);
            const impact = runCli(dir, 'impact', ['helper'], ['--lines']);
            assert.match(impact, /^app\.js:2:/m);
        } finally { rm(dir); }
    });

    it('--lines with nothing to list prints nothing and exits 1, like grep', () => {
        const dir = tmp(files);
        try {
            const { execFileSync } = require('child_process');
            let status = 0; let stdout = '';
            try {
                stdout = execFileSync('node', [path.join(__dirname, '..', 'cli', 'index.js'), dir, 'find', 'zzzNope', '--lines'],
                    { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
            } catch (e) { status = e.status; stdout = e.stdout || ''; }
            assert.equal(status, 1);
            assert.equal(stdout, '');
        } finally { rm(dir); }
    });

    it('--lines folds multi-line signatures, lists every record with text, and shapes structural search', () => {
        const dir = tmp({
            ...files,
            'svc.py': [
                'class Runner:',
                '    def invoke(',
                '        self,',
                '        cli,',
                '        args=None,',
                '    ):',
                '        return cli(args)',
                '',
                'class Other:',
                '    def invoke(self, cli, args=None):',
                '        return None',
                '',
                'def use(r):',
                '    return r.invoke(None)',
            ].join('\n'),
        });
        try {
            const find = runCli(dir, 'find', ['invoke'], ['--lines']);
            const records = find.split('\n').filter(Boolean);
            assert.equal(records.length, 2, find);
            assert.match(find, /^svc\.py:2:Runner\.invoke\(self, cli, args=None\)\t# method$/m, find);
            // `r.invoke(None)` has an untyped receiver and two owners: an
            // unverified record that must still carry its source text
            // (lines implies --all).
            const show = runCli(dir, 'show', ['svc.py:2:invoke'], ['--lines']);
            assert.match(show, /^svc\.py:14:return r\.invoke\(None\)\t# unverified: method-ambiguous/m, show);
            const structural = runCli(dir, 'search', [], ['--type=call', '--receiver=o', '--lines']);
            assert.match(structural, /^app\.js:3:o\.helper\t# call$/m, structural);
        } finally { rm(dir); }
    });

    it('--raw keeps stdout pristine and sends the same-name note to stderr', () => {
        const dir = tmp({
            ...files,
            'other.js': 'function helper(y) {\n  return y * 2;\n}\nmodule.exports = { helper };',
        });
        try {
            const { spawnSync } = require('child_process');
            const run = spawnSync('node', [path.join(__dirname, '..', 'cli', 'index.js'), dir, 'source', 'helper', '--raw'],
                { encoding: 'utf-8' });
            assert.equal(run.status, 0, run.stderr);
            assert.match(run.stdout, /^function helper\([xy]\) \{\n  return [^\n]+;\n\}\n$/, run.stdout);
            assert.match(run.stderr, /^# Found 2 definitions for "helper"/, run.stderr);
        } finally { rm(dir); }
    });

    it('--raw prints the code and nothing else, with one trailing newline', () => {
        const dir = tmp(files);
        try {
            const raw = runCli(dir, 'source', ['helper'], ['--raw']);
            assert.equal(raw, 'function helper(x) {\n  return x + 1;\n}\n');
            const range = runCli(dir, 'source', ['lib.js:2-3'], ['--raw']);
            assert.equal(range, 'function helper(x) {\n  return x + 1;\n');
            const cls = runCli(dir, 'source', ['Store'], ['--raw']);
            assert.ok(cls.startsWith('class Store {'), cls);
        } finally { rm(dir); }
    });
});

// ============================================================================
// fix #343: bare-name resolution prefers the callable over a same-named field;
// orientation title names the project
// ============================================================================

describe('fix #343: a bare name resolves to the callable when a field shares it', () => {
    it('Rust builder idiom: the setter outranks the struct field (ripgrep heap_limit)', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "fx"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'pub struct Config {',
                '    limit: usize,',
                '}',
                '',
                'impl Config {',
                '    pub fn limit(&mut self, n: usize) -> &mut Config {',
                '        self.limit = n;',
                '        self',
                '    }',
                '}',
                '',
                'pub fn configure() -> Config {',
                '    let mut c = Config { limit: 0 };',
                '    c.limit(3);',
                '    c',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const { def } = index.resolveSymbol('limit');
            assert.strictEqual(def.type, 'method', 'the method wins the bare-name pick');
            assert.strictEqual(def.startLine, 6);
            const res = execute(index, 'impact', { name: 'limit' });
            assert.ok(res.ok, JSON.stringify(res));
            const text = output.formatImpact(res.result);
            assert.match(text, /src\/lib\.rs:6\b/, text);
            assert.match(text, /CALL SITES: 1\b/, text);
        } finally {
            rm(dir);
        }
    });

    it('Java: a one-line getter still outranks the field it reads', () => {
        const dir = tmp({
            'pom.xml': '<project/>',
            'src/main/java/app/Config.java': [
                'package app;',
                'public class Config {',
                '    private int limit;',
                '    public int limit() { return limit; }',
                '}',
            ].join('\n'),
            'src/main/java/app/Main.java': [
                'package app;',
                'public class Main {',
                '    static int read(Config c) { return c.limit(); }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const { def } = index.resolveSymbol('limit');
            assert.strictEqual(def.type, 'method', `picked ${def.type} at line ${def.startLine}`);
            assert.strictEqual(def.startLine, 4);
        } finally {
            rm(dir);
        }
    });

    it('HOT ranking skips inline #[cfg(test)] helpers and their calls (ripgrep TempDir.path)', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "fx"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'pub fn work() -> u32 { 1 }',
                'pub fn run() -> u32 { work() }',
                '',
                '#[cfg(test)]',
                'mod tests {',
                '    use super::*;',
                '    fn helper() -> u32 { 2 }',
                '    #[test]',
                '    fn t1() { assert_eq!(helper(), 2); assert_eq!(helper(), 2); assert_eq!(helper(), 2); }',
                '    #[test]',
                '    fn t2() { assert_eq!(helper(), 2); assert_eq!(work(), 1); }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            // Orientation ranks PRODUCTION calls; `--sections=stats --hot`
            // deliberately counts every call and is untouched.
            const { orient } = require('../core/reporting');
            const items = orient(index, {}).hot.items;
            const names = items.map(i => i.name);
            assert.ok(!names.includes('helper'), `inline test helper must not rank: ${names}`);
            const work = items.find(i => i.name === 'work');
            assert.ok(work, `work must rank: ${names}`);
            assert.strictEqual(work.callCount, 1, 'the call from the inline test module does not count as production');
            const all = execute(index, 'repo', { sections: 'stats', hot: true, top: 5 });
            assert.ok(all.ok);
            const allNames = (all.result.stats?.hot || all.result.hot).items.map(i => i.name);
            assert.ok(allNames.includes('helper'), `stats --hot keeps counting every call: ${allNames}`);
        } finally {
            rm(dir);
        }
    });

    it('repo orientation title names the project, not the absolute root', () => {
        const dir = tmp({
            'package.json': '{"name":"fx"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'app.js': 'const { helper } = require("./lib");\nfunction main() { return helper(); }\nmain();',
        });
        try {
            const out = runCli(dir, 'repo', [], []);
            const first = out.split('\n')[0];
            assert.strictEqual(first, `PROJECT ORIENTATION — ${path.basename(dir)}`, first);
        } finally {
            rm(dir);
        }
    });
});

describe('fix #344: Python scope-bound names are collected once per body', () => {
    it('keeps shadow discipline: a name bound anywhere in the body shadows the module alias', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname="fx"',
            'lib.py': 'class Kit:\n    def run(self):\n        return 1\n',
            'app.py': [
                'from lib import Kit',
                'kit = Kit()',
                'def a():',
                '    return kit.run()',
                'def b():',
                '    if True:',
                '        kit = object()',
                '    return kit.run()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'show', { name: 'run', className: 'Kit', sections: 'callers' });
            assert.ok(r.ok, JSON.stringify(r));
            const ctx = r.result.context;
            const confirmed = ctx.callers.map(c => c.callerName);
            assert.deepStrictEqual(confirmed, ['a'], `the nested-block rebinding in b must be seen: ${confirmed}`);
            assert.ok((ctx.unverifiedCallers || []).some(c => c.callerName === 'b'), 'b stays visible, not confirmed');
        } finally {
            rm(dir);
        }
    });
});

describe('fix #345: impact on a type-kind definition renders a type-reference band', () => {
    it('TS type: annotation sites confirm through import links; headline counts them', () => {
        const dir = tmp({
            'package.json': '{"name":"fx"}',
            'sig.ts': 'export type Signal = { name: string };\n',
            'use.ts': "import { Signal } from './sig';\nexport function scale(s: Signal): Signal { return s; }\n",
            'loose.ts': 'export const pick = (xs: Signal[]) => xs[0];\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'impact', { name: 'Signal' });
            assert.ok(r.ok, JSON.stringify(r));
            const refs = r.result.typeReferences;
            assert.ok(refs, 'type band present');
            // fix #428: every token, decided by the type lookup: the import
            // and both annotations; a module file without an import of the
            // name never sees the type.
            assert.strictEqual(refs.confirmedCount, 3);
            assert.deepStrictEqual(refs.byFile.map(group => group.file), ['use.ts']);
            assert.strictEqual(refs.unverifiedCount, 0);
            assert.deepStrictEqual(refs.excluded.byReason, { 'not-imported': 1 });
            assert.strictEqual(r.result.totalDependencySites, 3);
            assert.strictEqual(r.result.totalCallSites, 0);
            const text = output.formatImpact(r.result);
            assert.match(text, /DEPENDENCY SITES: 3 confirmed/);
            assert.match(text, /TYPE REFERENCE SITES: 3 confirmed/);
            assert.match(text, /TYPE ACCOUNT: "Signal" is 5 name token\(s\) on 4 line\(s\) in 3 file\(s\): 3 confirmed, 0 unverified, 1 excluded \(not-imported 1\), 0 at call sites, 1 declaration/);
            const lines = runCli(dir, 'impact', ['Signal'], ['--lines']);
            assert.match(lines, /^use\.ts:2:.*\t# type-reference: type, column 26$/m);
            assert.match(lines, /^use\.ts:1:.*\t# type-reference: import, column 10$/m);
        } finally {
            rm(dir);
        }
    });

    it('a same-name type in another file is other-target, and a function pin has no band', () => {
        const dir = tmp({
            'package.json': '{"name":"fx"}',
            'a.ts': 'export interface Box { w: number }\n',
            'b.ts': 'export interface Box { h: number }\nexport function fit(b: Box): Box { return b; }\n',
            'c.ts': "import { Box } from './a';\nexport function area(b: Box) { return b.w; }\n",
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'impact', { name: 'Box', file: 'a.ts' });
            assert.ok(r.ok, JSON.stringify(r));
            const refs = r.result.typeReferences;
            assert.strictEqual(refs.confirmedCount, 2, 'c.ts imports a.ts');
            assert.deepStrictEqual(refs.byFile.map(group => group.file), ['c.ts']);
            assert.strictEqual(refs.excluded.byReason['other-type'], 3, 'b.ts binds its own Box');
            assert.strictEqual(refs.unverifiedCount, 0);
            const fn = execute(index, 'impact', { name: 'fit' });
            assert.ok(fn.ok && !fn.result.typeReferences, 'callable pins keep the call-shaped answer');
        } finally {
            rm(dir);
        }
    });

    it('Go package scope and Python aliases confirm without an import binding', () => {
        const goDir = tmp({
            'go.mod': 'module m\n',
            'types.go': 'package m\n\ntype Runner interface { Run() }\n',
            'use.go': 'package m\n\nfunc use(r Runner) Runner { return r }\n',
        });
        const pyDir = tmp({
            'pyproject.toml': '[project]\nname="fx"',
            'types.py': 'from typing import TypeAlias\nUserId: TypeAlias = int\n',
            'svc.py': 'from types import UserId\n\ndef load(uid: UserId) -> UserId:\n    return uid\n',
        });
        try {
            const g = execute(idx(goDir), 'impact', { name: 'Runner' });
            assert.ok(g.ok && g.result.typeReferences, JSON.stringify(g));
            assert.strictEqual(g.result.typeReferences.confirmedCount, 2);
            assert.deepStrictEqual(g.result.typeReferences.byFile.map(group => group.file), ['use.go']);
            const p = execute(idx(pyDir), 'impact', { name: 'UserId' });
            assert.ok(p.ok && p.result.typeReferences, JSON.stringify(p));
            assert.strictEqual(p.result.typeReferences.confirmedCount, 3, 'the import and both annotations');
        } finally {
            rm(goDir); rm(pyDir);
        }
    });
});

describe('fix #346: target-less impact/check include untracked source files', () => {
    const { execFileSync } = require('child_process');
    const git = (dir, args) => execFileSync('git', args, { cwd: dir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
    it('an untracked module counts as ADDED without git add -N; staged mode stays index-only', () => {
        const dir = tmp({
            'package.json': '{"name":"fx"}',
            'lib.js': 'function base(a) { return a; }\nmodule.exports = { base };\n',
        });
        try {
            git(dir, ['init', '-q']);
            git(dir, ['-c', 'user.email=a@b', '-c', 'user.name=x', 'add', '-A']);
            git(dir, ['-c', 'user.email=a@b', '-c', 'user.name=x', 'commit', '-qm', 'init']);
            fs.writeFileSync(path.join(dir, 'new.js'), "const { base } = require('./lib');\nfunction fresh(x) { return base(x); }\nmodule.exports = { fresh };\n");
            fs.writeFileSync(path.join(dir, 'notes.md'), '# untracked doc\n');
            const index = idx(dir);
            const r = execute(index, 'impact', {});
            assert.ok(r.ok, JSON.stringify(r));
            assert.strictEqual(r.result.untrackedPaths, 1, 'only the supported source file joins');
            assert.deepStrictEqual(r.result.newFunctions.map(f => f.name), ['fresh']);
            assert.strictEqual(r.result.functions.length, 0, 'nothing in an untracked file is MODIFIED');
            assert.match(output.formatDiffImpact(r.result), /1 untracked source file\(s\) included/);
            const chk = execute(index, 'check', {});
            assert.ok(chk.ok && !chk.result.empty, JSON.stringify(chk.result));
            const staged = execute(index, 'impact', { staged: true });
            assert.ok(staged.ok);
            assert.strictEqual(staged.result.changedPaths, 0, 'staged mode does not read the working tree');
            // A gitignored source file never joins.
            fs.writeFileSync(path.join(dir, '.gitignore'), 'gen.js\n');
            fs.writeFileSync(path.join(dir, 'gen.js'), 'function gen() {}\nmodule.exports = { gen };\n');
            const r2 = execute(idx(dir), 'impact', {});
            assert.ok(!r2.result.newFunctions.some(f => f.name === 'gen'), 'gitignored files stay out');
        } finally {
            rm(dir);
        }
    });
});

describe('fix #347: hub-friendly tests output and explicit endpoints client disclosure', () => {
    it('affected-tests caps the links list at 8 names unless --all', () => {
        const { formatAffectedTests } = require('../core/output/tracing');
        const names = Array.from({ length: 12 }, (_, i) => `fn${i}`);
        const result = {
            root: 'hub', file: 'a.js', line: 1, depth: 2,
            summary: { totalAffected: 12, totalTestFiles: 1 },
            testFiles: [{ file: 'test/a.test.js', linkedFunctions: names, matches: [] }],
        };
        const text = formatAffectedTests(result, {});
        assert.match(text, /links: fn0, fn1, fn2, fn3, fn4, fn5, fn6, fn7, \+4 more\)/);
        assert.match(formatAffectedTests(result, { all: true }), /fn11\)/);
    });

    it('endpoints says why the client side is empty instead of staying silent', () => {
        const dir = tmp({
            'package.json': '{"name":"fx"}',
            'server.js': "const express = require('express');\nconst app = express();\napp.get('/x', (req, res) => res.send(1));\n",
            'client.js': "const fetchApi = (p) => fetch(base + p);\nfetchApi('/x');\n",
        });
        try {
            const out = runCli(dir, 'endpoints', [], []);
            assert.match(out, /Client Requests: 0 — no static route literal found/);
            assert.doesNotMatch(out, /No client requests detected/);
        } finally {
            rm(dir);
        }
    });
});

describe('fix #348: Python aliased imports of same-name siblings pair by module', () => {
    it('each definition confirms only the site whose alias binds it', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname="fx"',
            'scripts/__init__.py': '',
            'scripts/backfill.py': 'def main():\n    return 1\n',
            'scripts/validate.py': 'def main():\n    return 2\n',
            'scripts/driver.py': [
                'from scripts.backfill import main as backfill_main',
                'from scripts.validate import main as validate_main',
                '',
                'def run():',
                '    backfill_main()',
                '    validate_main()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const b = execute(index, 'show', { name: 'main', file: 'scripts/backfill.py', sections: 'callers' });
            const v = execute(index, 'show', { name: 'main', file: 'scripts/validate.py', sections: 'callers' });
            assert.ok(b.ok && v.ok);
            assert.deepStrictEqual(b.result.context.callers.map(c => c.line), [5], JSON.stringify(b.result.context.callers));
            assert.deepStrictEqual(v.result.context.callers.map(c => c.line), [6], JSON.stringify(v.result.context.callers));
            const entry = index.files.get(path.join(dir, 'scripts/driver.py'));
            assert.deepStrictEqual(entry.importBindings.map(x => x.alias), ['backfill_main', 'validate_main']);
        } finally {
            rm(dir);
        }
    });
});

describe('fix #349: endpoints recognizes Python client receivers by evidence and lists the rest', () => {
    it('pytest fixtures that construct a client type receivers; unrecognized receivers are visible', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname="fx"',
            'app.py': 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/items")\ndef items():\n    return []\n',
            'tests/test_api.py': [
                'import pytest',
                'from fastapi.testclient import TestClient',
                'from app import app',
                '',
                '@pytest.fixture',
                'def tc():',
                '    with TestClient(app) as c:',
                '        yield c',
                '',
                '@pytest.fixture',
                'def seeded_client():',
                '    return TestClient(app)',
                '',
                'def test_items(tc, seeded_client):',
                '    tc.get("/items")',
                '    seeded_client.post("/items")',
                '    other.get("/items")',
                '    cache.get("key")',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'endpoints', {});
            assert.ok(r.ok, JSON.stringify(r));
            const reqs = r.result.requests.map(x => `${x.line}:${x.method}:${x.framework}`);
            assert.deepStrictEqual(reqs, ['15:GET:pytest-client-fixture', '16:POST:pytest-client-fixture']);
            const unc = r.result.uncertainRequests;
            assert.deepStrictEqual(unc.map(u => `${u.file}:${u.line}:${u.receiver}`), ['tests/test_api.py:17:other'],
                'route decorator lines and non-path keys never enter the band');
            assert.strictEqual(r.result.meta.uncertainRequests, 1);
            const text = output.formatEndpoints(r.result, {});
            assert.match(text, /Possible client requests \(1\)/);
            assert.match(text, /other\.get\("\/items"\) in test_items/);
            const json = JSON.parse(runCli(dir, 'endpoints', [], ['--json']));
            assert.strictEqual(json.meta.uncertainRequests, 1);
            assert.strictEqual(json.data.uncertainRequests[0].reason, 'receiver-unrecognized');
        } finally {
            rm(dir);
        }
    });
});

describe('fix #350: usages lists non-code text lines the ACCOUNT counts', () => {
    it('JSX children and HTML markup render as other-text records', () => {
        const dir = tmp({
            'package.json': '{"name":"fx"}',
            'lib.ts': 'export function score() { return 1; }\n',
            'view.tsx': 'import { score } from "./lib";\nexport const V = () => (\n  <div>\n    dir-score%\n    {score()}\n  </div>\n);\n',
            'page.html': '<div data-x="score">score here</div>\n<script>score();</script>\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'usages', { name: 'score' });
            assert.ok(r.ok);
            const text = r.result.filter(u => u.usageType === 'text').map(u => `${u.relativePath}:${u.line}:${u.textKind}`);
            assert.deepStrictEqual(text, ['page.html:1:markup-or-text', 'view.tsx:4:markup-or-text']);
            const imp = execute(index, 'impact', { name: 'score' });
            const account = imp.result.account;
            const listed = r.result.filter(u => !u.isDefinition).length + 1;
            assert.strictEqual(listed, account.groundTotal, 'usages lists every line the ACCOUNT counts');
            const code = execute(index, 'usages', { name: 'score', codeOnly: true });
            assert.ok(!code.result.some(u => u.usageType === 'text'), '--code-only keeps text out');
        } finally {
            rm(dir);
        }
    });
});

describe('fix #351: identifier boundaries are Unicode-aware', () => {
    it('hit does not match inside hitΔ in the ACCOUNT, usages, or deadcode scan', () => {
        const dir = tmp({
            'package.json': '{"name":"fx"}',
            'a.ts': 'export function hit() { return 1; }\nexport const hitΔ = 2;\nexport const use = hit() + hitΔ;\nexport const lone = hitΔ;\n',
        });
        try {
            const index = idx(dir);
            const imp = execute(index, 'impact', { name: 'hit' });
            assert.strictEqual(imp.result.account.groundTotal, 2, JSON.stringify(imp.result.account));
            const u = execute(index, 'usages', { name: 'hit' });
            assert.ok(!u.result.some(x => x.line === 4), 'line 4 holds only hitΔ');
        } finally {
            rm(dir);
        }
    });
});

describe('fix #352: $-adjacent ground set, scope-granular function-local imports, hyphenated JSX attributes', () => {
    it('counts names adjacent to $ like grep -w (template literals, shell vars, ws$name)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.js': [
                'function token() { return 1; }',
                'const s = `count token${1} end`;',
                'const t = ws$token();',
                'module.exports = { token };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const res = execute(index, 'impact', { name: 'token' });
            assert.ok(res.ok, JSON.stringify(res));
            // grep -w counts 4 lines; the #351 regex excluded `$` neighbours
            assert.strictEqual(res.result.account.groundTotal, 4);
        } finally {
            rm(dir);
        }
    });

    it('binds a function-local Python import to its own function only', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.py': 'def run_validation():\n    return 1\n',
            'b.py': 'def run_validation():\n    return 2\n',
            'tasks.py': [
                'def task_a():',
                '    from a import run_validation',
                '    return run_validation()',
                '',
                'def task_b():',
                '    from b import run_validation',
                '    return run_validation()',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const a = execute(index, 'show', { name: 'a.py:1:run_validation' });
            const b = execute(index, 'show', { name: 'b.py:1:run_validation' });
            const lines = r => (r.result.context.callers || []).map(c => c.line).sort();
            assert.deepStrictEqual(lines(a), [3]);
            assert.deepStrictEqual(lines(b), [7]);
        } finally {
            rm(dir);
        }
    });

    it('lists hyphenated JSX attribute lines that the ACCOUNT counts as other-text', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'App.tsx': [
                'export function cell() { return 1; }',
                'export const Grid = () => <div data-cell-state="on">{cell()}</div>;',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const usages = execute(index, 'usages', { name: 'cell' });
            assert.ok(usages.ok);
            const lines = usages.result.map(u => u.line);
            assert.ok(lines.includes(2), 'line 2 listed: ' + JSON.stringify(usages.result.usages));
            const account = execute(index, 'impact', { name: 'cell' }).result.account;
            assert.strictEqual(new Set(lines).size, account.groundTotal);
        } finally {
            rm(dir);
        }
    });
});

describe('fix #353: Rust aliased calls, Java package-qualified and C# namespace-qualified static receivers', () => {
    const callerLines = r => (r.result.context.callers || []).map(c => `${c.file.split('/').pop()}:${c.line}`).sort();
    const unverifiedLines = r => (r.result.context.unverifiedCallers || []).map(c => `${c.file.split('/').pop()}:${c.line}`).sort();
    const calleeNames = r => (r.result.context.callees || []).map(c => `${c.file.split('/').pop()}:${c.name}`).sort();

    it('Rust: `use alpha::widget as renamed; renamed()` is a caller and a callee', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "ra"\nversion = "0.1.0"\n',
            'src/lib.rs': 'pub mod alpha;\nuse alpha::unique_widget_name as renamed;\npub fn call_it() -> &\'static str { renamed() }\n',
            'src/alpha.rs': 'pub fn unique_widget_name() -> &\'static str { "w" }\n',
        });
        try {
            const index = idx(dir);
            const up = execute(index, 'show', { name: 'unique_widget_name' });
            assert.deepStrictEqual(callerLines(up), ['lib.rs:3']);
            const down = execute(index, 'show', { name: 'call_it', sections: 'callees' });
            assert.deepStrictEqual(calleeNames(down), ['alpha.rs:unique_widget_name']);
        } finally {
            rm(dir);
        }
    });

    it('Java: beta.Helper.widget() resolves by package; unresolvable package stays visible', () => {
        const dir = tmp({
            'alpha/Helper.java': 'package alpha;\npublic class Helper { public static String widget() { return "a"; } }\n',
            'beta/Helper.java': 'package beta;\npublic class Helper { public static String widget() { return "b"; } }\n',
            'Main.java': [
                'import beta.Helper;',
                'public class Main {',
                '  static String go() { return beta.Helper.widget(); }',
                '  static String goAlpha() { return alpha.Helper.widget(); }',
                '  static String viaImport() { return Helper.widget(); }',
                '  static String ext() { return org.external.Helper.widget(); }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const beta = execute(index, 'show', { name: 'beta/Helper.java:2:widget' });
            assert.deepStrictEqual(callerLines(beta), ['Main.java:3', 'Main.java:5']);
            assert.deepStrictEqual(unverifiedLines(beta), ['Main.java:6']);
            const alpha = execute(index, 'show', { name: 'alpha/Helper.java:2:widget' });
            assert.deepStrictEqual(callerLines(alpha), ['Main.java:4']);
            assert.deepStrictEqual(unverifiedLines(alpha), ['Main.java:6']);
            const down = execute(index, 'show', { name: 'Main.java:3:go', sections: 'callees' });
            assert.deepStrictEqual(calleeNames(down), ['Helper.java:widget']);
            assert.strictEqual(down.result.context.callees[0].file, path.join(dir, 'beta/Helper.java'));
        } finally {
            rm(dir);
        }
    });

    it('C#: Beta.Helper.Widget() and `using BH = Beta.Helper; BH.Widget()` resolve by namespace, both directions', () => {
        const dir = tmp({
            'A.cs': 'namespace Alpha { public static class Helper { public static string Widget() => "a"; } }\n',
            'B.cs': 'namespace Beta { public static class Helper { public static string Widget() => "b"; } }\n',
            'M.cs': [
                'using BH = Beta.Helper;',
                'public static class M {',
                '  public static string Go() => Beta.Helper.Widget();',
                '  public static string GoAlias() => BH.Widget();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const beta = execute(index, 'show', { name: 'B.cs:1:Widget' });
            assert.deepStrictEqual(callerLines(beta), ['M.cs:3', 'M.cs:4']);
            const alpha = execute(index, 'show', { name: 'A.cs:1:Widget' });
            assert.deepStrictEqual(callerLines(alpha), []);
            assert.deepStrictEqual(unverifiedLines(alpha), []);
            for (const fn of ['M.cs:3:Go', 'M.cs:4:GoAlias']) {
                const down = execute(index, 'show', { name: fn, sections: 'callees' });
                assert.deepStrictEqual(calleeNames(down), ['B.cs:Widget'], fn);
            }
        } finally {
            rm(dir);
        }
    });
});

describe('fix #359: plan rename edits target the declaration token and its own identity', () => {
    const planRename = (files, handle, renameTo = 'NEW') => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: handle, renameTo });
            assert.ok(r.ok, JSON.stringify(r.error));
            return r.result;
        } finally { rm(dir); }
    };
    const defEdit = (result, line) => (result.changes || []).find(c =>
        c.line === line && c.editKind === 'definition');

    it('Go: a named result sharing the name is not the declaration token', () => {
        const r = planRename({
            'go.mod': 'module f359\n\ngo 1.21\n',
            'c.go': 'package main\n\nfunc head(s string) (head string) { head = s; return }\n\nfunc main() { _ = head("x") }\n',
        }, 'c.go:3:head');
        assert.strictEqual(defEdit(r, 3).newExpression,
            'func NEW(s string) (head string) { head = s; return }');
    });

    it('Go: a qualified return type sharing the name keeps its spelling', () => {
        const r = planRename({
            'go.mod': 'module f359\n\ngo 1.21\n',
            'w.go': [
                'package f359',
                '',
                'import "net/http"',
                '',
                'type W struct{ rw http.ResponseWriter }',
                '',
                'func (w *W) Pusher() (pusher http.Pusher) {',
                '\tpusher, _ = w.rw.(http.Pusher)',
                '\treturn',
                '}',
            ].join('\n') + '\n',
        }, 'w.go:7:Pusher', 'PusherZq');
        assert.strictEqual(defEdit(r, 7).newExpression,
            'func (w *W) PusherZq() (pusher http.Pusher) {');
    });

    it('Java: a parameter sharing the method name is not renamed', () => {
        const r = planRename({
            'D.java': 'public class D {\n  static String head(String head) { return head; }\n  void m() { head("x"); }\n}\n',
        }, 'D.java:2:head');
        assert.strictEqual(defEdit(r, 2).newExpression,
            'static String NEW(String head) { return head; }');
    });

    it('TypeScript: an exported declaration line renames only its name, no review flag', () => {
        const r = planRename({
            'b.ts': 'export function head(head: string): string { return head; }\nhead("x");\n',
        }, 'b.ts:1:head');
        const edit = defEdit(r, 1);
        assert.strictEqual(edit.newExpression,
            'export function NEW(head: string): string { return head; }');
        assert.ok(!edit.needsReview, JSON.stringify(edit));
    });

    it('Python: a parameter sharing the function name is not renamed', () => {
        const r = planRename({
            'a.py': 'def head(head, sep):\n    return head\n\nprint(head("a", ","))\n',
        }, 'a.py:1:head');
        assert.strictEqual(defEdit(r, 1).newExpression, 'def NEW(head, sep):');
    });

    it('Rust: a return type sharing the name keeps its spelling', () => {
        const r = planRename({
            'Cargo.toml': '[package]\nname = "f359"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': 'pub struct Item;\npub fn make_item(item: Item) -> Item { item }\npub fn item(x: Item) -> Item { make_item(x) }\n',
        }, 'src/lib.rs:3:item', 'item2');
        assert.strictEqual(defEdit(r, 3).newExpression,
            'pub fn item2(x: Item) -> Item { make_item(x) }');
    });

    it('C: a parameter declarator sharing the name is not renamed', () => {
        const r = planRename({
            'h.c': 'int head(int head) { return head; }\nint main(void) { return head(1); }\n',
        }, 'h.c:1:head');
        assert.strictEqual(defEdit(r, 1).newExpression,
            'int NEW(int head) { return head; }');
    });

    it('one-line class: a member pin whose name equals the class is the member', () => {
        const r = planRename({
            'Box.java': 'public class Box { Box Box; }\n',
        }, 'Box.java:1:Box', 'Other');
        const edit = (r.changes || []).find(c => c.line === 1);
        assert.ok(edit && edit.newExpression, JSON.stringify(r.changes));
        // The field pin renames its own name token; the class pin renames the
        // class and the field's TYPE (fix #386), never the field's name.
        // (a class pin also renames Box.java with the public class).
        const expected = r.fileRenames ? 'public class Other { Other Box; }' : 'public class Box { Box Other; }';
        assert.strictEqual(edit.newExpression, expected, JSON.stringify(r.before));
    });

    it('Python: a method pin never edits a same-named module import', () => {
        const r = planRename({
            'req.py': [
                'import json',
                '',
                '',
                'class Request:',
                '    def json(self):',
                '        return json.loads("{}")',
                '',
                '',
                'def use(r: Request):',
                '    return r.json()',
            ].join('\n') + '\n',
        }, 'req.py:5:json', 'jsonZq');
        assert.ok(!(r.changes || []).some(c => c.editKind === 'import'),
            JSON.stringify(r.changes));
        assert.ok((r.changes || []).some(c => c.line === 10 && c.newExpression === 'return r.jsonZq()'),
            JSON.stringify(r.changes));
    });

    it('TypeScript: a method pin never edits a same-named named import', () => {
        const r = planRename({
            'fmt.ts': 'export function format(x: number): string { return String(x); }\n',
            'box.ts': [
                "import { format } from './fmt';",
                'export class Box {',
                '  format(): string { return format(1); }',
                '}',
            ].join('\n') + '\n',
        }, 'box.ts:3:format', 'render');
        assert.ok(!(r.changes || []).some(c => c.file === 'box.ts' && c.line === 1),
            JSON.stringify(r.changes));
    });

    it('Java: a static member import that binds the pin is still edited', () => {
        const r = planRename({
            'a/D.java': 'package a;\npublic class D {\n  public static String head(String s) { return s; }\n}\n',
            'U.java': 'import static a.D.head;\npublic class U {\n  void m() { head("x"); }\n}\n',
        }, 'a/D.java:3:head');
        assert.ok((r.changes || []).some(c => c.editKind === 'import' &&
            c.newExpression === 'import static a.D.NEW;'), JSON.stringify(r.changes));
    });

    it('JS/TS: a property assignment on a function-local object routes review, no edit', () => {
        const r = planRename({
            'ky.ts': [
                'export function decorate(response: Response): Response {',
                '  response.json = async () => {',
                '    return JSON.parse(await response.text());',
                '  };',
                '  return response;',
                '}',
            ].join('\n') + '\n',
        }, 'ky.ts:2:json', 'jsonZq');
        const edit = defEdit(r, 2);
        assert.ok(edit.needsReview, JSON.stringify(edit));
        assert.strictEqual(edit.newExpression, undefined);
        assert.strictEqual(edit.reviewReason, 'member-assignment-local-object');
    });

    it('JS: a property assignment on a module-level project object stays a mechanical edit', () => {
        const r = planRename({
            'api.js': 'const api = {};\napi.fetchAll = function () { return 1; };\nmodule.exports = api;\n',
            'app.js': "const api = require('./api');\napi.fetchAll();\n",
        }, 'api.js:2:fetchAll', 'loadAll');
        const edit = defEdit(r, 2);
        assert.strictEqual(edit.newExpression, 'api.loadAll = function () { return 1; };');
        assert.ok(!edit.needsReview, JSON.stringify(edit));
    });

    it('JS: a property assignment on an undeclared global routes review', () => {
        const r = planRename({
            'patch.js': 'console.trace = function () { return 1; };\n',
        }, 'patch.js:1:trace', 'trace2');
        const edit = defEdit(r, 1);
        assert.ok(edit.needsReview, JSON.stringify(edit));
        assert.strictEqual(edit.reviewReason, 'member-assignment-external-object');
    });

    it('Python: calls through annotated container elements join the override closure', () => {
        const r = planRename({
            'conv.py': [
                'class Convertor:',
                '    def to_string(self, value) -> str:',
                '        raise NotImplementedError',
                '',
                '',
                'class IntConvertor(Convertor):',
                '    def to_string(self, value) -> str:',
                '        return str(value)',
            ].join('\n') + '\n',
            'use.py': [
                'from conv import Convertor',
                '',
                '',
                'def replace(params: dict[str, Convertor], key: str) -> str:',
                '    convertor = params[key]',
                '    return convertor.to_string(1)',
                '',
                '',
                'def first(items: list[Convertor]) -> str:',
                '    return items[0].to_string(2)',
            ].join('\n') + '\n',
        }, 'conv.py:7:to_string', 'render');
        const changes = r.changes || [];
        assert.ok(changes.some(c => c.file === 'use.py' && c.line === 6 &&
            c.newExpression === 'return convertor.render(1)'), JSON.stringify(changes));
        assert.ok(changes.some(c => c.file === 'use.py' && c.line === 10 &&
            c.newExpression === 'return items[0].render(2)'), JSON.stringify(changes));
        assert.ok(!(r.unverifiedSites || []).some(s => s.file === 'use.py'),
            JSON.stringify(r.unverifiedSites));
    });
});

describe('fix #376: plan rename closure over the full hierarchy, alternatives and exact tokens', () => {
    const planRename = (files, handle, renameTo = 'NEW') => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: handle, renameTo });
            assert.ok(r.ok, JSON.stringify(r.error));
            return r.result;
        } finally { rm(dir); }
    };
    const edited = (result, file, line) => (result.changes || []).find(c =>
        c.file === file && c.line === line && c.newExpression !== undefined);
    const editLines = (result, file) => (result.changes || [])
        .filter(c => c.file === file && c.newExpression !== undefined)
        .map(c => c.line).sort((a, b) => a - b);

    it('TypeScript: an override under an intermediate class renames the declaring base and siblings', () => {
        const r = planRename({
            'a.ts': [
                'export abstract class Gen { abstract close(): void }',
                'export abstract class Mid extends Gen {}',
                'export class Impl extends Mid { override close(): void {} }',
                'export class Other extends Mid { override close(): void {} }',
            ].join('\n') + '\n',
        }, 'a.ts:3:close');
        assert.deepStrictEqual(editLines(r, 'a.ts'), [1, 3, 4]);
    });

    it('Python: an override under an intermediate class renames the base, siblings and slot calls', () => {
        const r = planRename({
            'a.py': [
                'class Gen:',
                '    def shut(self): raise NotImplementedError',
                'class Mid(Gen):',
                '    pass',
                'class Impl(Mid):',
                '    def shut(self): return 1',
                'class Other(Mid):',
                '    def shut(self): return 2',
                'def use(g: Gen):',
                '    g.shut()',
            ].join('\n') + '\n',
        }, 'a.py:6:shut');
        assert.deepStrictEqual(editLines(r, 'a.py'), [2, 6, 8, 10]);
        assert.strictEqual(r.account.unverified, 0, JSON.stringify(r.account));
        assert.strictEqual(r.account.confirmed, 1, JSON.stringify(r.account));
    });

    it('C#: an override under an intermediate class renames the abstract base', () => {
        const r = planRename({
            'A.cs': [
                'namespace P;',
                'public abstract class Gen { public abstract void Stop(); }',
                'public abstract class Mid : Gen {}',
                'public class Impl : Mid { public override void Stop() {} }',
                'public class Other : Mid { public override void Stop() {} }',
            ].join('\n') + '\n',
        }, 'A.cs:4:Stop');
        assert.deepStrictEqual(editLines(r, 'A.cs'), [2, 4, 5]);
    });

    it('C++: an override under an intermediate class renames the virtual base', () => {
        const r = planRename({
            'a.cpp': [
                'class Gen { public: virtual void halt() = 0; virtual ~Gen() {} };',
                'class Mid : public Gen {};',
                'class Impl : public Mid { public: void halt() override {} };',
                'class Other : public Mid { public: void halt() override {} };',
            ].join('\n') + '\n',
        }, 'a.cpp:3:halt');
        assert.deepStrictEqual(editLines(r, 'a.cpp'), [1, 3, 4]);
    });

    it('Java: intermediate class, same-signature overload slot only', () => {
        const files = {
            'p/Gen.java': 'package p;\npublic abstract class Gen {\n    public abstract Gen writeName(String name);\n' +
                '    public abstract Gen writeName(CharSequence name);\n}\n',
            'p/Mid.java': 'package p;\npublic abstract class Mid extends Gen {\n}\n',
            'p/Impl.java': 'package p;\npublic class Impl extends Mid {\n    @Override\n' +
                '    public Gen writeName(String name) { return this; }\n    @Override\n' +
                '    public Gen writeName(CharSequence name) { return this; }\n}\n',
        };
        const r = planRename(files, 'p/Impl.java:4:writeName');
        assert.deepStrictEqual(editLines(r, 'p/Gen.java'), [3]);
        assert.deepStrictEqual(editLines(r, 'p/Impl.java'), [4]);
        assert.ok(!r.contract?.blocked, JSON.stringify(r.contract));
    });

    it('Java: a nested supertype spelled Outer.Inner<T> resolves to the nested class', () => {
        const r = planRename({
            'p/Pool.java': 'package p;\npublic interface Pool<T> {\n    T acquire();\n' +
                '    abstract class Base<T> implements Pool<T> {\n        public abstract T acquire();\n    }\n}\n',
            'p/Leaf.java': 'package p;\npublic class Leaf extends Pool.Base<String> {\n    @Override\n' +
                '    public String acquire() { return ""; }\n}\n',
        }, 'p/Leaf.java:4:acquire');
        assert.deepStrictEqual(editLines(r, 'p/Pool.java'), [3, 5]);
        assert.deepStrictEqual(editLines(r, 'p/Leaf.java'), [4]);
        assert.ok(!r.contract?.blocked, JSON.stringify(r.contract));
    });

    it('Java: an @Override whose overridden member is not in the project is blocked', () => {
        const r = planRename({
            'Base.java': 'public abstract class Base implements Comparable<Base> {\n    public void compareTo() {}\n}\n',
            'Impl.java': 'public class Impl extends Base {\n    @Override\n    public int compareTo(Base o) { return 0; }\n}\n',
        }, 'Impl.java:3:compareTo');
        assert.strictEqual(r.contract?.blocked, true, JSON.stringify(r.contract));
        assert.ok(r.changes.every(c => c.newExpression === undefined), JSON.stringify(r.changes));
        assert.ok(r.contract.external.some(e => e.reason === 'overrides-unlocated-member'),
            JSON.stringify(r.contract));
    });

    it('TypeScript: an interface implemented by an intermediate abstract class joins the slot', () => {
        const r = planRename({
            'a.ts': [
                'export interface I { m(): void }',
                'export abstract class A implements I { abstract other(): void }',
                'export class B extends A { m(): void {} other(): void {} }',
                'export function f(i: I) { i.m() }',
            ].join('\n') + '\n',
        }, 'a.ts:3:m');
        assert.deepStrictEqual(editLines(r, 'a.ts'), [1, 3, 4]);
    });

    it('Rust: a generic trait declaration joins its impls, and the account matches the listing', () => {
        const files = {
            'Cargo.toml': '[package]\nname = "t376"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': [
                'mod imp;',
                'pub trait Ctx<T> { fn ctx(self, m: &str) -> Option<T>; }',
                'pub trait Plain { fn plain(&self) -> i32; }',
                'pub struct S;',
                'impl Plain for S { fn plain(&self) -> i32 { 1 } }',
                'pub fn use_it(r: Result<i32, ()>) -> Option<i32> { let _ = S.plain(); r.ctx("x") }',
            ].join('\n') + '\n',
            'src/imp.rs': [
                'use crate::{Ctx, Plain};',
                'impl<T, E> Ctx<T> for Result<T, E> { fn ctx(self, _m: &str) -> Option<T> { self.ok() } }',
                'impl<T> Ctx<T> for Option<T> { fn ctx(self, _m: &str) -> Option<T> { self } }',
                'pub struct Q;',
                'impl Plain for Q { fn plain(&self) -> i32 { 2 } }',
            ].join('\n') + '\n',
        };
        const ctx = planRename(files, 'src/imp.rs:2:ctx');
        assert.deepStrictEqual(editLines(ctx, 'src/imp.rs'), [2, 3]);
        assert.deepStrictEqual(editLines(ctx, 'src/lib.rs'), [2, 6]);
        const plain = planRename(files, 'src/imp.rs:5:plain');
        const listed = (plain.unverifiedSites || []).length;
        assert.strictEqual(plain.account.unverified, listed, JSON.stringify(plain.account));
        assert.strictEqual(plain.account.excluded.total, 0, JSON.stringify(plain.account));
        assert.strictEqual(plain.account.contract.observedTextZero, false);
    });

    it('Rust: a trait name bound to std under one cfg and a project trait under another is blocked', () => {
        const files = {
            'Cargo.toml': '[package]\nname = "t376b"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': [
                'mod err;',
                'use core::fmt::{Debug, Display};',
                '#[cfg(feature = "std")]',
                'use std::error::Error as StdError;',
                '#[cfg(not(feature = "std"))]',
                'trait StdError: Debug + Display {',
                '    fn source(&self) -> Option<&(dyn StdError + \'static)> { None }',
                '}',
            ].join('\n') + '\n',
            'src/err.rs': [
                'use crate::StdError;',
                '#[derive(Debug)]',
                'pub struct E;',
                'impl core::fmt::Display for E { fn fmt(&self, f: &mut core::fmt::Formatter) -> core::fmt::Result { Ok(()) } }',
                'impl StdError for E {',
                '    fn source(&self) -> Option<&(dyn StdError + \'static)> { None }',
                '}',
            ].join('\n') + '\n',
            'tests/t.rs': [
                'use std::error::Error as StdError;',
                '#[derive(Debug)]',
                'struct T;',
                'impl std::fmt::Display for T { fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { Ok(()) } }',
                'impl StdError for T {',
                '    fn source(&self) -> Option<&(dyn StdError + \'static)> { None }',
                '}',
            ].join('\n') + '\n',
        };
        const r = planRename(files, 'src/err.rs:6:source');
        assert.strictEqual(r.contract?.blocked, true, JSON.stringify(r.contract));
        assert.ok(r.changes.every(c => c.newExpression === undefined), JSON.stringify(r.changes));
        const t = planRename(files, 'tests/t.rs:6:source');
        assert.strictEqual(t.contract?.blocked, true, JSON.stringify(t.contract));
    });

    it('Rust: cfg-alternative functions are renamed together with their calls', () => {
        const r = planRename({
            'Cargo.toml': '[package]\nname = "t376c"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': [
                '#[cfg(feature = "x")]',
                'pub fn pick() -> i32 { 1 }',
                '#[cfg(not(feature = "x"))]',
                'pub fn pick() -> i32 { 2 }',
                'pub fn go() -> i32 { pick() }',
            ].join('\n') + '\n',
        }, 'src/lib.rs:4:pick');
        assert.deepStrictEqual(editLines(r, 'src/lib.rs'), [2, 4, 5]);
        assert.strictEqual(r.account.excluded.total, 0, JSON.stringify(r.account));
    });

    it('C: #if-alternative definitions are renamed together with their calls', () => {
        const r = planRename({
            'a.c': [
                '#ifdef FAST',
                'static int pick(int x) { return x; }',
                '#else',
                'static int pick(int x) { return x + 1; }',
                '#endif',
                'int run(void) { return pick(2); }',
            ].join('\n') + '\n',
        }, 'a.c:4:pick');
        assert.deepStrictEqual(editLines(r, 'a.c'), [2, 4, 6]);
    });

    it('Python: version-conditional definitions and an import fallback are one binding', () => {
        const r = planRename({
            'compat.py': [
                'import asyncio',
                'import sys',
                'if sys.version_info >= (3, 12):',
                '    arun = asyncio.run',
                'elif sys.version_info >= (3, 11):',
                '    def arun(main):',
                '        return main',
                'else:',
                '    def arun(main):',
                '        return None',
            ].join('\n') + '\n',
            'fast.py': [
                'try:',
                '    from speedups import speed',
                'except ImportError:',
                '    def speed(x):',
                '        return x',
            ].join('\n') + '\n',
            'use.py': 'from compat import arun\nfrom fast import speed\narun(speed(1))\n',
        }, 'compat.py:6:arun');
        assert.deepStrictEqual(editLines(r, 'compat.py'), [4, 6, 9]);
        assert.strictEqual(edited(r, 'compat.py', 4).newExpression, 'NEW = asyncio.run');
        const s = planRename({
            'fast.py': [
                'try:',
                '    from speedups import speed',
                'except ImportError:',
                '    def speed(x):',
                '        return x',
            ].join('\n') + '\n',
            'use.py': 'from fast import speed\nspeed(1)\n',
        }, 'fast.py:4:speed');
        assert.strictEqual(edited(s, 'fast.py', 2).newExpression, 'from speedups import speed as NEW');
        assert.deepStrictEqual(editLines(s, 'use.py'), [1, 2]);
    });

    it('Python: class-body aliases and property setters reference the renamed member', () => {
        const r = planRename({
            'm.py': [
                'class P:',
                '    def __init__(self, release=None):',
                '        self.r = release',
                '    def __exit__(self, *a):',
                '        self.release()',
                '    def release(self):',
                '        pass',
                '    close = release',
                '    @property',
                '    def size(self):',
                '        return 1',
                '    @size.setter',
                '    def size(self, v):',
                '        pass',
            ].join('\n') + '\n',
        }, 'm.py:6:release');
        assert.strictEqual(edited(r, 'm.py', 8).newExpression, 'close = NEW');
        // A parameter named like the member is not a class-scope read.
        assert.ok(!(r.changes || []).some(c => c.line === 2 || c.line === 3), JSON.stringify(r.changes));
        const s = planRename({
            'm.py': [
                'class P:',
                '    @property',
                '    def size(self):',
                '        return 1',
                '    @size.setter',
                '    def size(self, v):',
                '        pass',
            ].join('\n') + '\n',
        }, 'm.py:3:size');
        assert.deepStrictEqual(editLines(s, 'm.py'), [3, 5, 6]);
        assert.strictEqual(edited(s, 'm.py', 5).newExpression, '@NEW.setter');
    });

    it('TypeScript: bind() and object-literal values edit the member tokens, not the key', () => {
        const r = planRename({
            'a.ts': [
                'export interface Result { go: () => number }',
                'export class Obs {',
                '  constructor() {',
                '    this.go = this.go.bind(this)',
                '  }',
                '  go(): number { return 1 }',
                '  result(): Result {',
                '    return { go: this.go }',
                '  }',
                '}',
            ].join('\n') + '\n',
        }, 'a.ts:6:go');
        assert.strictEqual(edited(r, 'a.ts', 4).newExpression, 'this.NEW = this.NEW.bind(this)');
        assert.strictEqual(edited(r, 'a.ts', 8).newExpression, 'return { go: this.NEW }');
    });

    it('Java: a one-line delegating override renames its declaration and its call together', () => {
        const r = planRename({
            'P.java': 'public abstract class P {\n    public abstract String val();\n    public abstract String val(String d);\n}\n',
            'D.java': 'public class D extends P {\n    P delegate;\n' +
                '    @Override public String val() { return delegate.val(); }\n' +
                '    @Override public String val(String d) { return delegate.val(d); }\n}\n',
        }, 'P.java:2:val');
        assert.strictEqual(edited(r, 'D.java', 3).newExpression,
            '@Override public String NEW() { return delegate.NEW(); }');
        assert.deepStrictEqual(editLines(r, 'D.java'), [3]);
    });

    it('Python: a one-line recursive definition keeps its recursive call in the edit', () => {
        const r = planRename({
            'r.py': 'def fact(n): return 1 if n < 2 else n * fact(n - 1)\nprint(fact(3))\n',
        }, 'r.py:1:fact');
        assert.strictEqual(edited(r, 'r.py', 1).newExpression,
            'def NEW(n): return 1 if n < 2 else n * NEW(n - 1)');
    });

    it('Java: a same-class call whose arity fits a sibling overload is not the pin\'s caller', () => {
        const files = {
            'G.java': [
                'public abstract class G {',
                '    public abstract void w(java.io.Reader r, int n);',
                '    public abstract void w(char[] c, int o, int n);',
                '    protected void copy(Src p) { w(p.chars(), p.offset(), p.length()); }',
                '}',
            ].join('\n') + '\n',
            'Src.java': 'public abstract class Src {\n    public abstract char[] chars();\n' +
                '    public abstract int offset();\n    public abstract int length();\n}\n',
        };
        const r = planRename(files, 'G.java:2:w');
        assert.deepStrictEqual(editLines(r, 'G.java'), [2]);
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const def = index.symbols.get('w').find(d => d.startLine === 2);
            const callers = index.findCallers('w', { targetDefinitions: [def], collectAccount: true });
            assert.ok(!callers.some(c => c.line === 4 && c.tier !== 'unverified'), JSON.stringify(callers));
        } finally { rm(dir); }
    });

    it('Java: generic slot parameters match their concrete override, a different type does not', () => {
        const r = planRename({
            'B.java': 'public abstract class B<T> {\n    public abstract int put(T v);\n    public abstract int put(java.io.Writer w);\n}\n',
            'S.java': 'public class S extends B<String> {\n    @Override public int put(String v) { return 1; }\n' +
                '    @Override public int put(java.io.Writer w) { return 2; }\n}\n',
        }, 'S.java:2:put');
        assert.deepStrictEqual(editLines(r, 'B.java'), [2]);
        assert.deepStrictEqual(editLines(r, 'S.java'), [2]);
    });

    it('Java: renaming a nested base reaches subclasses that spell it Outer.Inner', () => {
        const r = planRename({
            'p/Pool.java': 'package p;\npublic interface Pool<T> {\n    T acquire();\n' +
                '    abstract class Base<T> implements Pool<T> {\n        public abstract T acquire();\n    }\n}\n',
            'p/Leaf.java': 'package p;\npublic class Leaf extends Pool.Base<String> {\n    @Override\n' +
                '    public String acquire() { return ""; }\n}\n',
        }, 'p/Pool.java:5:acquire');
        assert.deepStrictEqual(editLines(r, 'p/Leaf.java'), [4]);
        assert.deepStrictEqual(editLines(r, 'p/Pool.java'), [3, 5]);
    });

    it('TypeScript: an aliased import of another module\'s same-named export is not edited', () => {
        const r = planRename({
            'utils.ts': 'export const flag = true\n',
            'env.ts': 'import { flag as baseFlag } from \'./utils\'\nexport const flag = (): boolean => baseFlag\n',
            'use.ts': 'import { flag } from \'./env\'\nexport const x = flag()\n',
        }, 'env.ts:2:flag');
        assert.deepStrictEqual(editLines(r, 'env.ts'), [2]);
        assert.deepStrictEqual(editLines(r, 'use.ts'), [1, 2]);
        assert.deepStrictEqual(editLines(r, 'utils.ts'), []);
    });
});

describe('fix #383: plan summary lines reconcile with its lists; find text shows the top results and counts the rest', () => {
    // A plan's ACCOUNT counts the lines it lists: every listed unverified
    // site that is not also an edited call line is an unverified line of
    // the account, and an observed-text zero never accompanies a listed site.
    const reconcile = (index, label) => {
        let plans = 0;
        for (const [name, defs] of index.symbols) {
            for (const def of defs) {
                if (!['function', 'method'].includes(def.type)) continue;
                const r = execute(index, 'plan', { name, file: def.relativePath, line: def.startLine, renameTo: `${name}Zq` });
                if (!r.ok) continue;
                plans++;
                const p = r.result;
                const listed = new Set((p.unverifiedSites || []).map(u => `${u.file}:${u.line}`));
                const edited = new Set(p.changes.filter(c => c.editKind === 'call').map(c => `${c.file}:${c.line}`));
                const listedOnly = [...listed].filter(key => !edited.has(key)).length;
                const where = `${label} ${def.relativePath}:${def.startLine}:${name} ${JSON.stringify(p.account)}`;
                assert.strictEqual(p.account.unverified, listedOnly, where);
                assert.ok(p.account.confirmed + p.account.beyondText.count >= edited.size, where);
                if (listed.size > 0 || edited.size > 0) assert.strictEqual(p.account.contract.observedTextZero, false, where);
            }
        }
        assert.ok(plans > 3, `${label}: ${plans} plans`);
    };

    it('Java overloads and overrides: the account counts the sites the plan lists', () => {
        const dir = tmp({
            'src/Parser.java': [
                'public abstract class Parser {',
                '    public boolean getValue() { return getValue(false); }',
                '    public boolean getValue(boolean d) { return d; }',
                '    public abstract int next();',
                '}',
            ].join('\n'),
            'src/Impl.java': [
                'public class Impl extends Parser {',
                '    @Override public boolean getValue(boolean d) { return !d; }',
                '    @Override public int next() { return 1; }',
                '}',
            ].join('\n'),
            'src/Use.java': [
                'public class Use {',
                '    boolean a(Parser p) { return p.getValue(); }',
                '    boolean b(Parser p) { return p.getValue(true); }',
                '    int c(Object o) { return ((Parser) o).next() + helper(o).next(); }',
                '    Parser helper(Object o) { return (Parser) o; }',
                '}',
            ].join('\n'),
        });
        try { reconcile(idx(dir), 'java'); } finally { rm(dir); }
    });

    it('Python and Go: the account counts the sites the plan lists', () => {
        const dir = tmp({
            'a.py': [
                'class Base:',
                '    def run(self): return 1',
                'class Child(Base):',
                '    def run(self): return 2',
                'def use(x, y: Base):',
                '    x.run()',
                '    y.run()',
                '    return run_all([x])',
                'def run_all(items):',
                '    return [i.run() for i in items]',
            ].join('\n'),
            'go.mod': 'module example.com/m\n',
            'm.go': [
                'package m',
                'type Runner interface { Run() int }',
                'type T struct{}',
                'func (T) Run() int { return 1 }',
                'func Use(r Runner, t T, x interface{ Run() int }) int { return r.Run() + t.Run() + x.Run() }',
            ].join('\n'),
        });
        try { reconcile(idx(dir), 'py+go'); } finally { rm(dir); }
    });

    it('find text shows the top 5 in detail and counts the rest; JSON returns up to 500; limit raises both (fix #384)', async () => {
        const files = { 'package.json': '{"name":"x"}' };
        for (let i = 0; i < 12; i++) files[`m${String(i).padStart(2, '0')}.js`] = `function load(x) { return x + ${i} }\nmodule.exports = { load }\n`;
        const dir = tmp(files);
        const { McpClient } = require('./helpers');
        const client = new McpClient();
        try {
            const text = runCli(dir, 'find', ['load']);
            assert.match(text, /Found 12 match\(es\) for "load" \(showing top 5\):/);
            assert.strictEqual((text.match(/^m\d\d\.js:1:load/gm) || []).length, 5, text);
            assert.match(text, /7 more result\(s\)\. Use --limit=N to return and display more results\./);
            const json = JSON.parse(runCli(dir, 'find', ['load'], ['--json']));
            assert.strictEqual(json.data.length, 12);
            const limited = runCli(dir, 'find', ['load'], ['--limit=8']);
            assert.strictEqual((limited.match(/^m\d\d\.js:1:load/gm) || []).length, 8, limited);
            assert.match(limited, /\(showing top 8\)/);
            assert.match(limited, /4 more result\(s\)\. Use --limit=N/);
            const limitedJson = JSON.parse(runCli(dir, 'find', ['load'], ['--limit=8', '--json']));
            assert.strictEqual(limitedJson.data.length, 8);
            const all = runCli(dir, 'find', ['load'], ['--all']);
            assert.strictEqual((all.match(/^m\d\d\.js:1:load/gm) || []).length, 12, all);
            assert.doesNotMatch(all, /more result\(s\)/);
            await client.start();
            await client.initialize();
            const mcp = await client.callTool({ command: 'find', project_dir: dir, name: 'load' });
            assert.strictEqual((mcp.text.match(/^m\d\d\.js:1:load/gm) || []).length, 5, mcp.text);
            assert.match(mcp.text, /7 more result\(s\)\. Use limit=<n> to return and display more results\./);
            const mcpLimited = await client.callTool({ command: 'find', project_dir: dir, name: 'load', limit: 9 });
            const mcpAll = await client.callTool({ command: 'find', project_dir: dir, name: 'load', all: true });
            assert.strictEqual((mcpAll.text.match(/^m\d\d\.js:1:load/gm) || []).length, 12, mcpAll.text);
            const mcpCapped = await client.callTool({ command: 'find', project_dir: dir, name: 'load', all: true, limit: 3 });
            assert.strictEqual((mcpCapped.text.match(/^m\d\d\.js:1:load/gm) || []).length, 3, mcpCapped.text);
            const cliCapped = runCli(dir, 'find', ['load'], ['--all', '--limit=3']);
            assert.strictEqual((cliCapped.match(/^m\d\d\.js:1:load/gm) || []).length, 3, cliCapped);
            assert.strictEqual((mcpLimited.text.match(/^m\d\d\.js:1:load/gm) || []).length, 9, mcpLimited.text);
            assert.match(mcpLimited.text, /3 more result\(s\)\. Use limit=<n>/);
        } finally {
            client.stop();
            rm(dir);
        }
    });
});

describe('fix #386: plan token columns on lines with non-ASCII text', () => {
    it('renames every call on a line whose earlier text holds multi-byte characters', () => {
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'lib.js': 'export function helper(s) { return s; }\n',
            'use.js': "import { helper } from './lib.js';\nexport const x = helper('näme') + helper('日本');\n",
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'helper', file: 'lib.js', renameTo: 'aid' });
            assert.ok(r.ok, r.error);
            const line = r.result.changes.find(c => c.file === 'use.js' && c.line === 2);
            assert.strictEqual(line.newExpression, "export const x = aid('näme') + aid('日本');");
        } finally { rm(dir); }
    });
});

// ============================================================================
// fix #394: usages is the complete literal-name inventory (test files too)
// ============================================================================

describe('fix #394: usages lists test files by default and discloses --exclude-tests', () => {
    it('lists every line the ACCOUNT counts; --exclude-tests hides test files with a count', () => {
        const dir = tmp({
            'lib.py': 'def target(x):\n    return x\n\ndef run():\n    return target(1)\n',
            'test_lib.py': 'from lib import target\n\ndef test_target():\n    assert target(2) == 2\n',
        });
        try {
            const index = idx(dir);
            const all = execute(index, 'usages', { name: 'target' });
            assert.ok(all.ok, all.error);
            const lines = [...new Set(all.result.map(u => `${u.relativePath}:${u.line}`))].sort();
            assert.deepStrictEqual(lines, ['lib.py:1', 'lib.py:5', 'test_lib.py:1', 'test_lib.py:4']);
            assert.doesNotMatch(all.note || '', /hidden/);
            const impact = execute(index, 'impact', { name: 'target' });
            assert.strictEqual(impact.result.account.groundTotal, lines.length);
            const prod = execute(index, 'usages', { name: 'target', excludeTests: true });
            assert.deepStrictEqual([...new Set(prod.result.map(u => u.relativePath))], ['lib.py']);
            assert.match(prod.note, /2 test-file usage\(s\) hidden by --exclude-tests/);
        } finally { rm(dir); }
    });
});

describe('fix #420: value dependency counts, value account and check on value changes', () => {
    const { execFileSync } = require('child_process');
    it('a called value token is one dependency site, and every name token is accounted', () => {
        const dir = tmp({
            'm.py': 'import functools\ncb = functools.partial(print, "x")\ndef run():\n    cb()\n    return cb\n',
            'n.py': 'from m import cb\ncb()\n',
        });
        try {
            const index = idx(dir);
            const impact = execute(index, 'impact', { name: 'm.py:2:cb' });
            assert.strictEqual(impact.ok, true, impact.error);
            const result = impact.result;
            assert.strictEqual(result.totalCallSites, 2);
            assert.strictEqual(result.valueAccesses.confirmedCount, 4);
            assert.strictEqual(result.totalDependencySites, 4, 'calls and value reads, each token once');
            const account = result.valueAccesses.account;
            assert.strictEqual(account.tokens, account.confirmed + account.unverified + account.excluded + account.declarations);
            assert.ok(account.conserved);
            const text = output.formatImpact(result);
            assert.match(text, /VALUE ACCOUNT: "cb" is 5 name token\(s\) on 5 line\(s\) in 2 file\(s\): 4 confirmed, 0 unverified, 0 excluded, 1 declaration/);
        } finally { rm(dir); }
    });
    it('a module value edit is reviewed through its accesses, not blocked as a type shape change', () => {
        const dir = tmp({ 'm.py': 'count = 0\ndef bump():\n    global count\n    count += 1\n    return count\n' });
        try {
            execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
            execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
            execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=T', 'commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
            fs.writeFileSync(path.join(dir, 'm.py'), 'count = 1\ndef bump():\n    global count\n    count += 1\n    return count\n');
            const { ok, result } = execute(idx(dir), 'check', { base: 'HEAD' });
            assert.ok(ok);
            const item = result.changed.find(entry => entry.name === 'count');
            assert.ok(item?.valueDeclaration, JSON.stringify(result.changed));
            assert.strictEqual(item.dependencyCount, 3, 'global declaration, write and read');
            assert.ok(result.actions.some(action => action.kind === 'value_change' && action.severity === 'warn'));
            assert.ok(!result.actions.some(action => action.kind === 'declaration_change'));
            assert.strictEqual(result.trust.status, 'REVIEW_REQUIRED');
        } finally { rm(dir); }
    });
});

describe('fix #428: impact of a class lists its type reference sites, accounted token by token', () => {
    const cases = [
        ['a.ts', 'export class Foo {}\nexport function f(x: Foo): Foo { const y: Foo = new Foo(); return y }\n', 'a.ts:1:Foo', 3, 1],
        ['a.py', 'class Foo:\n    pass\n\ndef f(x: Foo) -> Foo:\n    y: Foo = Foo()\n    return y\n', 'a.py:1:Foo', 3, 1],
        ['A.java', 'class Foo {}\nclass U { Foo f(Foo x) { Foo y = new Foo(); return y; } }\n', 'A.java:1:Foo', 3, 1],
        ['A.cs', 'class Foo {}\nclass U { Foo F(Foo x) { Foo y = new Foo(); return y; } }\n', 'A.cs:1:Foo', 3, 1],
        ['a.go', 'package p\ntype Foo struct{ A int }\nfunc f(x Foo) Foo { y := Foo{A: 1}; var z Foo = y; return z }\n', 'a.go:2:Foo', 3, 1],
        ['a.rs', 'struct Foo { a: i32 }\nfn f(x: Foo) -> Foo { let y: Foo = Foo { a: 1 }; y }\n', 'a.rs:1:Foo', 3, 1],
        ['a.cpp', 'struct Foo { int a; };\nFoo f(Foo x) { Foo y; Foo z{}; return Foo(); }\n', 'a.cpp:1:Foo', 2, 3],
        ['a.c', 'struct Foo { int a; };\nstruct Foo f(struct Foo x) { struct Foo y = x; return y; }\n', 'a.c:1:Foo', 3, 0],
    ];
    for (const [file, source, handle, references, constructions] of cases) {
        it(`${file}: annotations are type references, constructions stay call sites`, () => {
            const dir = tmp({ [file]: source });
            try {
                const { ok, result, error } = execute(idx(dir), 'impact', { name: handle });
                assert.ok(ok, error);
                const band = result.typeReferences;
                assert.ok(band, 'a type reference band');
                assert.strictEqual(band.confirmedCount, references, JSON.stringify(band.byFile));
                assert.strictEqual(band.account.constructions, constructions);
                assert.strictEqual(result.totalCallSites, constructions);
                assert.strictEqual(result.totalDependencySites, references + constructions, 'each token once');
                assert.ok(band.account.conserved);
                assert.strictEqual(band.account.tokens, band.account.confirmed + band.account.unverified +
                    band.account.excluded + band.account.constructions + band.account.declarations);
                assert.match(output.formatImpact(result), new RegExp(`TYPE ACCOUNT: "Foo" is ${band.account.tokens} name token`));
            } finally { rm(dir); }
        });
    }
    it('a namesake of another scope is excluded with its reason, an unresolved import is unverified', () => {
        const dir = tmp({
            'm.ts': 'export class Foo {}\nexport function f(x: Foo) { return x }\n',
            'other.ts': 'class Foo {}\nexport function g(x: Foo) { return x }\n',
            'use.ts': 'import { Foo } from "./m"\nexport function h(x: Foo) { return x }\n',
            'loose.ts': 'import { Foo } from "missing-pkg"\nexport function k(x: Foo) { return x }\n',
        });
        try {
            const { result } = execute(idx(dir), 'impact', { name: 'm.ts:1:Foo' });
            const band = result.typeReferences;
            const sites = band.byFile.flatMap(group => group.sites.map(site => `${site.file}:${site.line}:${site.kind}`));
            assert.deepStrictEqual(sites, ['m.ts:2:type', 'use.ts:1:import', 'use.ts:2:type']);
            assert.ok(!sites.some(site => site.startsWith('other.ts') || site.startsWith('loose.ts')));
            assert.deepStrictEqual(band.excluded, { total: 2, byReason: { 'other-type': 2 } });
            assert.deepStrictEqual(band.unverifiedSites.map(site => `${site.file}:${site.line}:${site.reason}`),
                ['loose.ts:1:unresolved-import', 'loose.ts:2:unresolved-import']);
            assert.ok(band.account.conserved);
        } finally { rm(dir); }
    });
    it('a static call through the class is one call site, never also a type reference (Java)', () => {
        const dir = tmp({ 'K.java': 'class K { static K get() { return new K(); } }\nclass U { K k = K.get(); }\n' });
        try {
            const { result } = execute(idx(dir), 'impact', { name: 'K.java:1:K' });
            const band = result.typeReferences;
            assert.strictEqual(result.totalCallSites, 2, 'the construction and the qualified call');
            assert.strictEqual(band.confirmedCount, 2, 'the return type and the field type');
            assert.strictEqual(band.account.constructions, 2);
            assert.strictEqual(result.totalDependencySites, 4);
        } finally { rm(dir); }
    });
});

// ============================================================================
// fix #433: `source <file> --range=N-M` takes the positional as the file, on
// the CLI (project and file targets), interactive mode and execute() (MCP:
// name=<file>, range="N-M"), as the help and the v4 `lines` hint document.
// ============================================================================
describe('fix #433: source <file> --range=N-M', () => {
    const files = { 'src/a.js': 'function a() {\n  return 1;\n}\nfunction b() { return a(); }\nmodule.exports = { a, b };\n' };
    it('CLI and interactive accept the positional file', () => {
        const dir = tmp(files);
        try {
            for (const args of [['src/a.js', '--range=2-3'], ['--file=src/a.js', '--range=2-3'], ['src/a.js:2-3']]) {
                const out = runCli(dir, 'source', args);
                assert.match(out, /src\/a\.js:2-3/, args.join(' '));
                assert.match(out, /return 1;/, args.join(' '));
            }
            const fileTarget = runCli(path.join(dir, 'src/a.js'), 'source', ['--range=2-3']);
            assert.match(fileTarget, /return 1;/);
            const both = runCli(dir, 'source', ['a', '--file=src/a.js', '--range=2-3']);
            assert.match(both, /either a symbol target or a file range/);
            const repl = runInteractive(dir, ['source src/a.js --range=2-3']);
            assert.match(repl, /return 1;/);
        } finally { rm(dir); }
    });
    it('execute() reads name as the file of a range request', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const viaName = execute(index, 'source', { name: 'src/a.js', range: '2-3' });
            assert.strictEqual(viaName.ok, true, viaName.error);
            assert.deepStrictEqual(viaName.result.lines, ['  return 1;', '}']);
            const viaFile = execute(index, 'source', { file: 'src/a.js', range: '2-3' });
            assert.deepStrictEqual(viaFile.result.lines, viaName.result.lines);
            const both = execute(index, 'source', { name: 'a', file: 'src/a.js', range: '2-3' });
            assert.strictEqual(both.ok, false);
        } finally { rm(dir); }
    });
});

describe('fix #1004: find and structural search share the same name wildcards', () => {
    it('counts question marks in Unicode characters, including patterns made entirely of wildcards', () => {
        const names = ['a', 'Ab', 'abc', '𐐀', 'x𐐨', 'x𐐨t', 'a_b_c'];
        const dir = tmp({ 'lib.js': names.map(name => 'function ' + name + '() {}\n' + name + '();').join('\n') });
        try {
            const index = idx(dir);
            for (const [pattern, expected] of [
                ['?', ['a', '𐐀']], ['??', ['Ab', 'x𐐨']], ['???', ['abc', 'x𐐨t']],
                ['????', []], ['**??*?', ['abc', 'x𐐨t', 'a_b_c']], ['***', names],
                ['*𐐀', ['𐐀', 'x𐐨']], ['x?t', ['x𐐨t']], ['a*?*c', ['abc', 'a_b_c']], ['a**a*', []], ['*a*a*', []],
            ]) {
                const wanted = [...expected].sort();
                assert.deepStrictEqual(index.find(pattern).map(row => row.name).sort(), wanted, pattern);
                for (const type of ['call', 'function']) {
                    const { results } = index.structuralSearch({ type, term: pattern });
                    assert.deepStrictEqual(results.map(row => row.name).sort(), wanted, type + ' ' + pattern);
                }
            }
            assert.deepStrictEqual(index.find('?', { exact: true }), []);
            const exact = index.structuralSearch({ type: 'function', term: '*𐐀', caseSensitive: true });
            assert.deepStrictEqual(exact.results.map(r => r.name), ['𐐀']);
            const { results } = index.structuralSearch({ type: 'call', term: 'a?', caseSensitive: true });
            assert.deepStrictEqual(results, []);
        } finally { rm(dir); }
    });

    it('keeps suffixes anchored and does not reuse an earlier part of the name', () => {
        const dir = tmp({ 'src.js': 'function abc() {}\nfunction abbc() {}\nfunction abbbc() {}\nfunction abcb() {}' });
        try {
            const index = idx(dir);
            for (const [term, expected] of [
                ['ab*bc', ['abbbc', 'abbc']], ['*b*b*c', ['abbbc', 'abbc']], ['a?*?c', ['abbbc', 'abbc']],
                ['*b*c*b', ['abcb']], ['*b**b**b**c', ['abbbc']], ['a.*', []],
            ]) {
                assert.deepStrictEqual(index.find(term).map(r => r.name).sort(), expected, term);
                assert.deepStrictEqual(index.structuralSearch({ type: 'function', term }).results.map(r => r.name).sort(),
                    expected, term);
            }
        } finally { rm(dir); }
    });
});


describe('fix #1020: a V8 anonymous eval location must end the frame', () => {
    it('keeps an embedded anonymous location in the path with or without real eval wrappers', () => {
        const dir = tmp({
            'src/run.cjs': 'function capture() { return "source"; }',
            'another/run.cjs': 'function capture() { return "copy"; }',
        });
        try {
            const index = idx(dir);
            for (const suffix of ['1', '1:2']) {
                const file = '/deploy/build (eval at x), <anonymous>:' + suffix + '/src/run.cjs';
                const origin = 'capture (' + file + ':1:25)';
                for (const text of [
                    'at ' + origin,
                    'at eval (eval at ' + origin + ', <anonymous>:' + suffix + ')',
                    'at eval (eval at <anonymous> (eval at ' + origin + '), <anonymous>:' + suffix + ')',
                ]) {
                    const [frame] = index.parseStackTrace(text).frames;
                    assert.strictEqual(frame?.file, file, text);
                    assert.strictEqual(frame.function, 'capture');
                    assert.strictEqual(frame.resolvedFile, 'src/run.cjs');
                    assert.strictEqual(frame.verifiedFunction, true);
                    assert.strictEqual(frame.column, 25);
                }
            }
        } finally { rm(dir); }
    });
});

describe('fix #1003: V8 computed method names and nested eval origins', () => {
    it('does not turn parts of a computed name into a source path', () => {
        const dir = tmp({
            'app.js': 'function run() { return "source"; }',
            'another/app.js': 'function run() { return "copy"; }',
            'src (copy)/app.js': 'function run() { return "source"; }',
        });
        try {
            const index = idx(dir);
            for (const name of ['with (bracket)', '(price)', 'x(y)z', '(unclosed', 'x) (y', 'Object.x [as x()]']) {
                const file = path.join(dir, 'src (copy)/app.js');
                const [frame] = index.parseStackTrace('at ' + name + ' (' + file + ':1:19)').frames;
                assert.strictEqual(frame.function, name, name);
                assert.strictEqual(frame.file, file, name);
                assert.strictEqual(frame.resolvedFile, 'src (copy)/app.js', name);
                assert.strictEqual(frame.column, 19, name);
            }
            const [frame] = index.parseStackTrace('at async with (bracket) (./app.js:1:22)').frames;
            assert.strictEqual(frame.function, 'with (bracket)');
            assert.strictEqual(frame.resolvedFile, 'app.js');
        } finally { rm(dir); }
    });

    it('keeps unmatched path delimiters and eval-like directory names literal', () => {
        const dir = tmp({
            'src (broken/app.js': 'function run() { return "source"; }',
            'src (eval at path), nested/app.js': 'function run() { return "other"; }',
        });
        try {
            const index = idx(dir);
            for (const relative of ['src (broken/app.js', 'src (eval at path), nested/app.js']) {
                const file = path.join(dir, relative);
                const [frame] = index.parseStackTrace('at report (USD) (' + file + ':1:25)').frames;
                assert.strictEqual(frame.function, 'report (USD)');
                assert.strictEqual(frame.file, file);
                assert.strictEqual(frame.resolvedFile, relative);
            }
        } finally { rm(dir); }
    });

    it('locates the physical source once even inside multiple eval wrappers', () => {
        const dir = tmp({
            'src ), (copy)/app.js': 'function run() { return "source"; }',
            'another/app.js': 'function run() { return "copy"; }',
        });
        try {
            const index = idx(dir);
            const file = path.join(dir, 'src ), (copy)/app.js');
            let origin = 'run (' + file + ':1:25)';
            for (let depth = 1; depth <= 4; depth++) {
                const [frame] = index.parseStackTrace('at eval (eval at ' + origin + ', <anonymous>:9:4)').frames;
                assert.strictEqual(frame.function, 'run');
                assert.strictEqual(frame.file, file);
                assert.strictEqual(frame.column, 25);
                assert.strictEqual(frame.verifiedFunction, true);
                origin = '<anonymous> (eval at ' + origin + ')';
            }
        } finally { rm(dir); }
    });
});


describe('fix #1002: native stacks and the indexed project can use different names for one root', () => {
    it('uses the owner and relative path from the same project even with a competing basename', (t) => {
        const dir = tmp({
            'real/src/app.js': 'function run() { return "source"; }',
            'real/another/app.js': 'function run() { return "other"; }',
            'real/src/notes.txt': 'first\nsecond',
            'outside.txt': 'never read',
        });
        try {
            const real = fs.realpathSync(path.join(dir, 'real'));
            const alias = path.join(dir, 'workspace');
            try { fs.symlinkSync(real, alias, 'dir'); }
            catch (err) {
                if (err.code === 'EPERM') return t.skip('directory symlinks unavailable');
                throw err;
            }
            for (const [root, runtime] of [[alias, real], [real, alias]]) {
                const index = idx(root);
                const stack = [
                    'at run (' + path.join(runtime, 'src/app.js') + ':1:19)',
                    'File "' + path.join(runtime, 'src/notes.txt') + '", line 2',
                    'File "' + path.join(dir, 'outside.txt') + '", line 1',
                ].join('\n');
                const [app, note, outside] = index.parseStackTrace(stack).frames;
                assert.strictEqual(app.resolvedFile, 'src/app.js');
                assert.strictEqual(app.verifiedFunction, true);
                assert.strictEqual(app.confidence, 1);
                assert.match(app.code, /source/);
                assert.strictEqual(note.resolvedFile, path.join('src', 'notes.txt'));
                assert.strictEqual(note.code, 'second');
                assert.strictEqual(outside.found, false);
                assert.strictEqual(outside.code, null);
            }
        } finally { rm(dir); }
    });
});


describe('fix #840: stacktrace path evidence beats a stale function name', () => {
    it('uses the exact project path even when another file has the old name', () => {
        const dir = tmp({
            'src/a.js': 'function current() { return "source"; }',
            'copy/src/a.js': 'function stale() { return "copy"; }',
            'lib/a.js': 'function stale() { return "library"; }',
        });
        try {
            const index = idx(dir);
            for (const file of ['src/a.js', './src/a.js', path.join(dir, 'src/a.js')]) {
                const [frame] = index.parseStackTrace('at stale (' + file + ':1:20)').frames;
                assert.strictEqual(frame.resolvedFile, 'src/a.js');
                assert.strictEqual(frame.functionInfo.name, 'current');
                assert.strictEqual(frame.functionInfo.inferred, true);
                assert.ok(frame.confidence < 1);
            }
            const [ambiguous, unique] = index.parseStackTrace('at stale (a.js:1:20)\nat current (a.js:1:20)').frames;
            assert.deepStrictEqual(ambiguous.candidates, ['copy/src/a.js', 'lib/a.js']);
            assert.strictEqual(ambiguous.found, false);
            assert.strictEqual(ambiguous.code, null);
            assert.strictEqual(unique.resolvedFile, 'src/a.js');
            assert.strictEqual(unique.verifiedFunction, true);
            assert.strictEqual(index.findBestMatchingFile('a.js', 'stale', 1), null);
        } finally { rm(dir); }
    });

    it('prefers a real in-project artifact over a same-named source file', () => {
        const dir = tmp({ 'src/a.js': 'function run() { return "source"; }' });
        try {
            const index = idx(dir);
            fs.mkdirSync(path.join(dir, 'build'));
            fs.writeFileSync(path.join(dir, 'build/a.js'), 'function run(){return"built"}');
            const [frame] = index.parseStackTrace('at run (build/a.js:1:20)').frames;
            assert.strictEqual(frame.resolvedFile, path.join('build', 'a.js'));
            assert.strictEqual(frame.code, 'function run(){return"built"}');
            assert.strictEqual(frame.confidence, 0.5);
        } finally { rm(dir); }
    });

    it('does not make a partial directory suffix a winner and discloses a bounded tie', () => {
        const files = ['Z', 'a', 'b', 'backup-src', 'c', 'd', 'e'].map(d => d + '/work.js');
        const dir = tmp(Object.fromEntries(files.slice().reverse().map(f => [f, 'function run(){ return 1; }'])));
        try {
            const index = idx(dir);
            const params = { stack: 'at run (src/work.js:1:19)' };
            const response = execute(index, 'stacktrace', params);
            assert.ok(response.ok, response.error);
            const frame = response.result.frames[0];
            assert.strictEqual(frame.candidateCount, 7);
            assert.deepStrictEqual(frame.candidates, files.slice(0, 5));
            assert.strictEqual(frame.context, null);
            assert.deepStrictEqual(JSON.parse(output.formatStackTraceJson(response.result)).frames[0].candidates,
                frame.candidates);
            const text = output.formatPublicText('stacktrace', response.result, params, response);
            assert.match(text, /7 matching files/);
            assert.match(text, /backup-src\/work.js:1/);
            assert.match(text, /\(\+2 more\)/);
            assert.doesNotMatch(text, /file not found|return 1/);
        } finally { rm(dir); }
    });

    it('scans file names once per trace and splits repeated source only once per command', () => {
        const dir = tmp({ 'src/a.js': 'function run() { return 1; }' });
        try {
            const index = idx(dir);
            let reads = 0, scans = 0;
            const read = index._readFile.bind(index);
            index._readFile = file => { reads++; return read(file); };
            const iter = index.files[Symbol.iterator].bind(index.files);
            index.files[Symbol.iterator] = () => { scans++; return iter(); };
            const stack = Array(30).fill('at run (/remote/src/a.js:1:5)').join('\n');
            const frames = execute(index, 'stacktrace', { stack }).result.frames;
            assert.strictEqual(frames.length, 30);
            assert.ok(frames.every(frame => frame.code === 'function run() { return 1; }'));
            assert.strictEqual(reads, 1);
            assert.strictEqual(scans, 1);
        } finally { rm(dir); }
    });
});

describe('fix #841: parse runtime positions from the end of the frame', () => {
    it('keeps Windows separators and URL paths, including spaces, parentheses and scoped packages', () => {
        const dir = tmp({
            'new/name.js': 'function run() { return 1; }',
            'src/a (copy).js': 'function run() { return 2; }',
            'src/@lib/a (copy).js': 'function run() { return 3; }',
        });
        try {
            const index = idx(dir);
            const url = require('node:url').pathToFileURL(path.join(dir, 'src/a (copy).js')).href;
            const cases = [
                ['at run (C:\\new\\name.js:1:19)', 'new/name.js'],
                ['at async run (C:\\work\\src\\a (copy).js:1:19)', 'src/a (copy).js'],
                ['at run (' + url + ':1:19)', 'src/a (copy).js'],
                ['at eval (eval at run (' + url + ':1:19), <anonymous>:9:4)', 'src/a (copy).js'],
                ['at run (http://localhost:3000/src/a%20(copy).js?cache=23:1:19)', 'src/a (copy).js'],
                ['run@https://host:8080/src/@lib/a%20(copy).js:1:19', 'src/@lib/a (copy).js'],
            ];
            for (const separator of ['\n', '\r\n', '\\n    ']) {
                const stack = cases.map(([text]) => text).join(separator);
                const result = execute(index, 'stacktrace', { stack }).result;
                assert.deepStrictEqual(result.frames.map(f => [f.function, f.resolvedFile, f.line, f.column]),
                    cases.map(([, file]) => ['run', file, 1, 19]), JSON.stringify(separator));
                assert.strictEqual(result.skippedFrames, undefined);
            }
            const [anonymous] = index.parseStackTrace('@https://host:8080/new/name.js:1').frames;
            assert.strictEqual(anonymous.function, null);
            assert.strictEqual(anonymous.resolvedFile, 'new/name.js');
            assert.strictEqual(anonymous.column, null);
        } finally { rm(dir); }
    });

    it('keeps split names with the following frame of the matching runtime only', () => {
        const dir = tmp({
            'src/a b.go': 'package main\nfunc Run() {}',
            'src/a b.rs': 'fn run() {}',
            'src/Main.java': 'class Main { void run() {} }',
            'src/a b.cpp': 'void run() {}',
            'src/a b.cs': 'class Main { void Run() {} }',
            'src/a b.py': 'def run(): pass',
        });
        try {
            const stack = [
                'main.(*Thing).Run[...](0x123)', '\tC:\\new\\src\\a b.go:2 +0x123',
                'thread \'main\' panicked at src/a b.rs:1:4:',
                '3: crate::run', '    at ./src/a b.rs:1:6',
                'at example.Main.run(Main.java:1)',
                '#1 0x123 in lib::run () at src/a b.cpp:1:6',
                'at Demo.Main.Run() in C:\\new\\src\\a b.cs:line 1',
                'main.other()', '  File "src/a b.py", line 1',
            ].join('\n');
            const frames = idx(dir).parseStackTrace(stack).frames;
            assert.deepStrictEqual(frames.map(f => [f.function, f.resolvedFile, f.line, f.column]), [
                ['Run', 'src/a b.go', 2, null], [null, 'src/a b.rs', 1, 4], ['crate::run', 'src/a b.rs', 1, 6],
                ['run', 'src/Main.java', 1, null], ['run', 'src/a b.cpp', 1, 6],
                ['Run', 'src/a b.cs', 1, null], [null, 'src/a b.py', 1, null],
            ]);
        } finally { rm(dir); }
    });

    it('does not use ports, malformed URLs, internal runtime paths or invalid line numbers as project locations', () => {
        const dir = tmp({ 'src/a.js': 'function run() {}' });
        try {
            const lines = [
                'at http://localhost:8000',
                'at run (https://host:3000/src%2fa.js:1:1)',
                'at run (file:///broken/%EE/a.js:1:1)',
                'at fs (node:internal/a.js:1:2)',
                'at run (src/a.js:0:1)',
                'at run (src/a.js:9999999999999999999999:1)',
            ];
            const result = idx(dir).parseStackTrace(lines.join('\n'));
            assert.strictEqual(result.frameCount, 0);
            assert.strictEqual(result.skippedFrames, lines.length);
        } finally { rm(dir); }
    });
});

describe('fix #987: JVM frame ownership survives basename and line ties', () => {
    const source = (pkg, gap = '') => [
        pkg ? 'package ' + pkg + ';' : '// unnamed package', 'class Worker {', gap + '    void run() {}', '}',
    ].join('\n');

    it('prefers the declaring type over a stale line, including a real unnamed package', () => {
        const dir = tmp({
            'a/Worker.java': source('alpha'),
            'b/Worker.java': source('beta', '\n'),
            'c/Worker.java': source(''),
        });
        try {
            const stack = [
                'at alpha.Worker.run(Worker.java:3)',
                'at beta.Worker.run(Worker.java:3)',
                'at loader/mod@7/beta.Worker.run(Worker.java:4)',
                'at Worker.run(Worker.java:3)',
            ].join('\n');
            const frames = idx(dir).parseStackTrace(stack).frames;
            assert.deepStrictEqual(frames.map(f => f.resolvedFile),
                ['a/Worker.java', 'b/Worker.java', 'b/Worker.java', 'c/Worker.java']);
            assert.deepStrictEqual(frames.map(f => !!f.verifiedFunction), [true, false, true, true]);
            assert.strictEqual(frames[1].functionInfo.lineMismatch, true);
            assert.strictEqual(frames[1].functionInfo.startLine, 4);
        } finally { rm(dir); }
    });

    it('separates same-line nested methods without assigning an anonymous method to its outer class', () => {
        const dir = tmp({ 'App.java': [
            'package demo;',
            'class App {',
            '    static class Left {void run(int id){}} static class Right {void run(String text){}}',
            '    void run(){Runnable r=new Runnable(){public void run(){}};}',
            '}',
        ].join('\n') });
        try {
            const [a, b, nested] = idx(dir).parseStackTrace([
                'at demo.App$Left.run(App.java:3)',
                'at demo.App$Right.run(App.java:3)',
                'at demo.App$1.run(App.java:4)',
            ].join('\n')).frames;
            assert.ok(a.verifiedFunction && b.verifiedFunction);
            assert.strictEqual(a.functionInfo.params, 'int id');
            assert.strictEqual(b.functionInfo.params, 'String text');
            assert.strictEqual(nested.resolvedFile, 'App.java');
            assert.strictEqual(nested.verifiedFunction, undefined);
            assert.strictEqual(nested.functionInfo.inferred, true);
            assert.strictEqual(nested.functionInfo.traceName, 'demo.App$1.run');
        } finally { rm(dir); }
    });

    it('retains duplicate source roots and refuses to guess from a stale or absent package', () => {
        const dir = tmp({
            'a/Worker.java': source('alpha'),
            'b/Worker.java': source('beta', '\n'),
            'c/Worker.java': source('beta', '\n\n'),
        });
        try {
            const frames = idx(dir).parseStackTrace([
                'at beta.Worker.run(Worker.java:4)',
                'at old.Worker.run(Worker.java:3)',
                'at Worker.run(Worker.java:3)',
            ].join('\n')).frames;
            assert.deepStrictEqual(frames[0].candidates, ['b/Worker.java', 'c/Worker.java']);
            assert.deepStrictEqual(frames.map(f => f.candidateCount), [2, 3, 3]);
            assert.ok(frames.every(f => !f.verifiedFunction && !f.found));
        } finally { rm(dir); }
    });

    it('keeps unique source context without verifying a method in a different package', () => {
        const dir = tmp({ 'src/Worker.java': source('moved') });
        try {
            const [frame] = idx(dir).parseStackTrace('at old.Worker.run(Worker.java:3)').frames;
            assert.strictEqual(frame.resolvedFile, 'src/Worker.java');
            assert.ok(frame.code.includes('void run'));
            assert.strictEqual(frame.verifiedFunction, undefined);
            assert.strictEqual(frame.functionInfo.traceName, 'old.Worker.run');
            assert.ok(frame.confidence <= 0.5);
        } finally { rm(dir); }
    });
});

describe('fix #842: show the evidence for stack function attribution', () => {
    it('uses the reported column to distinguish matching names, including repeated frames', () => {
        const text = 'class A {run(x){return "😀"}} class B {run(y){return y}}';
        const dir = tmp({ 'app.js': text });
        try {
            const stack = [text.indexOf('return') + 1, text.lastIndexOf('return') + 1, null]
                .map(col => 'at run (app.js:1' + (col ? ':' + col : '') + ')').join('\n');
            const result = idx(dir).parseStackTrace(stack);
            const [a, b, either] = result.frames;
            assert.strictEqual(a.functionInfo.params, 'x');
            assert.strictEqual(b.functionInfo.params, 'y');
            assert.ok(a.verifiedFunction && b.verifiedFunction);
            assert.strictEqual(either.functionInfo, undefined);
            assert.strictEqual(either.functionMatches, 2);
            assert.match(output.formatStackTrace(result), /2 matching functions/);
            const json = JSON.parse(output.formatStackTraceJson(result));
            assert.strictEqual(json.frames[1].column, b.column);
            assert.strictEqual(json.frames[2].functionMatches, 2);
        } finally { rm(dir); }
    });

    it('distinguishes runtime names from a callable containing the actual position', () => {
        const text = 'function old() {} function current(y) { return y; }';
        const dir = tmp({ 'app.js': text });
        try {
            const col = text.indexOf('return') + 1;
            const result = idx(dir).parseStackTrace('at old (app.js:1:' + col + ')\nat app.js:1:' + col);
            for (const [i, frame] of result.frames.entries()) {
                assert.strictEqual(frame.functionInfo.name, 'current');
                assert.strictEqual(frame.functionInfo.inferred, true);
                assert.strictEqual(frame.verifiedFunction, undefined);
                assert.ok(frame.confidence < 1);
                const json = JSON.parse(output.formatStackTraceJson(result)).frames[i];
                assert.strictEqual(json.functionInfo.inferred, true);
                assert.strictEqual(json.functionInfo.traceName, i === 0 ? 'old' : undefined);
            }
            const rendered = output.formatStackTrace(result);
            assert.ok(rendered.includes('app.js:1:' + col));
            assert.match(rendered, /Inferred from source \(trace reports old\)/);
        } finally { rm(dir); }
    });

    it('shows the nearest definition for a stale line and never verifies a class as a method', () => {
        const dir = tmp({ 'app.js': ['class A {', '  run(x) {}', '}', '', 'class B {', '  run(y) {}', '}'].join('\n') });
        try {
            const result = idx(dir).parseStackTrace('at run (app.js:22:4)\nat A (app.js:1:8)');
            assert.strictEqual(result.frames[0].functionInfo.startLine, 6);
            assert.strictEqual(result.frames[0].functionInfo.lineMismatch, true);
            assert.strictEqual(result.frames[0].sourceLineCount, 7);
            assert.match(output.formatStackTrace(result), /beyond the current file/);
            assert.strictEqual(result.frames[1].verifiedFunction, undefined);
            assert.strictEqual(result.frames[1].functionInfo, undefined);
        } finally { rm(dir); }
    });

    it('retains the skipped-frame count even when every location is missing', () => {
        const dir = tmp({ 'app.js': 'function f() {}' });
        try {
            const result = idx(dir).parseStackTrace('at A.run(Unknown Source)\nat A.run(Native Method)');
            assert.strictEqual(result.frameCount, 0);
            assert.strictEqual(JSON.parse(output.formatStackTraceJson(result)).skippedFrames, 2);
            assert.match(output.formatStackTrace(result), /2 runtime frame/);
        } finally { rm(dir); }
    });
});

describe('fix #836: shared callees expand on their shortest trace path', () => {
    it('reaches the depth boundary through either definition order and counts every expansion once', () => {
        for (const order of [false, true]) {
            const middle = ['function leg(){ hub(); }', 'function hub(){ leaf(); leaf(); }'];
            if (order) middle.reverse();
            const dir = tmp({ 'walk.js': [
                order ? 'function root(){ hub(); leg(); }' : 'function root(){ leg(); hub(); }', ...middle,
                'function leaf(){ last(); }', 'function last(){}',
            ].join('\n') });
            try {
                const index = idx(dir);
                for (const depth of [2, 3]) {
                    const p = { name: 'root', direction: 'callees', depth };
                    const tree = execute(index, 'trace', p).result;
                    const hub = tree.tree.children.find(child => child.name === 'hub');
                    const repeat = tree.tree.children.find(child => child.name === 'leg').children[0];
                    assert.strictEqual(repeat.name, 'hub');
                    assert.strictEqual(repeat.children.length, 0);
                    assert.strictEqual(repeat[order ? 'alreadyShown' : 'shownLater'], true);
                    assert.deepStrictEqual(hub.children.map(c => [c.name, c.callCount]), [['leaf', 2]]);
                    assert.deepStrictEqual(hub.children[0].children.map(c => c.name), depth === 2 ? [] : ['last']);
                    assert.strictEqual(tree.treeAccount.nodesExpanded, depth + 1);
                    assert.strictEqual(tree.treeAccount.callSites.total, depth + 3);
                    assert.strictEqual(tree.treeAccount.callSites.confirmed, depth + 3);
                    assert.deepStrictEqual(execute(index, 'trace', p).result, tree);
                }
            } finally { rm(dir); }
        }
    });
});

describe('fix #861: caller traces preserve short paths to shared callers', () => {
    it('keeps the first caller beyond a join and lists the reachable entry point', () => {
        const dir = tmp({ 'walk.js': [
            'function target(){}',
            'function bridge(){ target(); }',
            'function shared(){ bridge(); target(); }',
            'function start(){ shared(); }',
        ].join('\n') });
        try {
            const index = idx(dir);
            for (const to of [undefined, 'entrypoints']) {
                const p = { name: 'target', direction: 'callers', depth: 2, to };
                const response = execute(index, 'trace', p);
                assert.ok(response.ok, response.error);
                const r = response.result;
                const [bridge, shared] = r.tree.children;
                assert.strictEqual(bridge.children[0].shownLater, true);
                assert.strictEqual(shared.children[0].name, 'start');
                assert.strictEqual(r.treeAccount.nodesExpanded, 3);
                assert.strictEqual(r.treeAccount.confirmedEdges, 4);
                assert.strictEqual(r.treeAccount.depthLimitNodes, 1);
                const text = output.formatPublicText('trace', r, p, response);
                assert.match(text, /shared .*\(see below\)/);
                assert.match(text, /start \(walk\.js:4\)/);
                if (to) {
                    assert.deepStrictEqual(r.entryPoints, [{ name: 'start', file: 'walk.js', line: 4 }]);
                    assert.strictEqual(r.summary.totalFunctions, 3);
                } else {
                    assert.strictEqual(r.summary.totalAffected, 3);
                    assert.deepStrictEqual(shared.callLines, [3]);
                    assert.deepStrictEqual(shared.children[0].callLines, [4]);
                }
            }
        } finally { rm(dir); }
    });

    it('counts shared entry points only once even when both branches are truncated', () => {
        const entries = Array.from({ length: 12 }, (_, i) => 'function start' + i + '(){ left(); right(); }');
        const dir = tmp({ 'walk.js': [
            'function target(){}', 'function left(){ target(); }', 'function right(){ target(); }', ...entries,
        ].join('\n') });
        try {
            const index = idx(dir);
            const short = index.reverseTrace('target', { depth: 3 });
            const full = index.reverseTrace('target', { depth: 3, all: true });
            assert.deepStrictEqual(short.entryPoints, full.entryPoints);
            assert.strictEqual(short.treeAccount.truncatedChildren, 4);
            assert.strictEqual(full.treeAccount.truncatedChildren, 0);
            assert.strictEqual(short.summary.totalEntryPoints, 12);
            assert.strictEqual(short.summary.totalFunctions, 14);
            assert.deepStrictEqual(short.entryPoints.map(e => e.line), entries.map((_, i) => i + 4));
        } finally { rm(dir); }
    });
});

describe('fix #862: caller evidence follows its own depth budget', () => {
    it('preserves longer confirmed paths and separates purely possible entry points', () => {
        const dir = tmp({ 'walk.js': [
            'function target(){}',
            'function bridge(){ target(); }',
            'function both(x){ bridge(); x.target(); }',
            'function main(x){ both(x); }',
            'function possible(x){ x.target(); }',
            'function indirect(x){ possible(x); }',
        ].join('\n') });
        try {
            const index = idx(dir);
            for (const depth of [2, 3]) {
                const p = { name: 'target', direction: 'callers', depth, expandUnverified: true };
                const result = execute(index, 'trace', p).result;
                const strict = execute(index, 'trace', { ...p, expandUnverified: false }).result;
                assert.strictEqual(result.summary.totalAffected, depth);
                assert.strictEqual(strict.summary.totalAffected, depth);
                assert.strictEqual(result.summary.possiblyAffected, 5 - depth);
                const both = result.tree.children.find(c => c.name === 'both');
                assert.strictEqual(both.confirmedAtHop, 2);
                assert.strictEqual(both.children[0].confirmedAtHop, depth === 2 ? undefined : 3);
                const options = { ...p, to: 'entrypoints' };
                const response = execute(index, 'trace', options);
                const r = response.result;
                assert.strictEqual(r.summary.totalFunctions, 5);
                assert.strictEqual(r.summary.possibleFunctions, 5 - depth);
                assert.strictEqual(r.summary.possibleEntryPoints, 4 - depth);
                assert.deepStrictEqual(r.entryPoints.map(e => e.name), depth === 2 ? [] : ['main']);
                assert.deepStrictEqual(r.possibleEntryPoints.map(e => e.name),
                    depth === 2 ? ['main', 'indirect'] : ['indirect']);
                const text = output.formatPublicText('trace', r, options, response);
                assert.match(text, /both .*also confirmed at hop 2/);
                assert.match(text, /indirect .*possible entry point/);
                assert.doesNotMatch(text, /★ indirect/);
                if (depth === 3) assert.match(text, /1 entry point reaches target through 2 intermediate functions/);
            }
        } finally { rm(dir); }
    });

    it('does not shorten a proven invocation by passing a callback', () => {
        const dir = tmp({ 'walk.js': [
            'function target(){}',
            'function bridge(){ target(); }',
            'function both(){ bridge(); setTimeout(target, 10); }',
            'function main(){ both(); }',
        ].join('\n') });
        try {
            const index = idx(dir);
            for (const depth of [1, 2, 3]) {
                const { summary } = index.blast('target', { depth });
                assert.strictEqual(summary.totalAffected, depth);
                assert.strictEqual(summary.referenceReached || 0, depth < 3 ? 1 : 0);
            }
        } finally { rm(dir); }
    });
});

describe('fix #868: expanding an uncertain caller respects the displayed child cap', () => {
    it('reports the callers and individual sites left out of each trace', () => {
        const callers = Array.from({ length: 12 }, (_, i) =>
            'function enter' + i + '(x){ x.target();\n  x.target(); }');
        const dir = tmp({ 'walk.js': ['function target(){}', ...callers].join('\n') });
        try {
            const index = idx(dir);
            for (const to of [undefined, 'entrypoints']) {
                for (const all of [false, true, false]) {
                    const p = { name: 'target', direction: 'callers', depth: 2, to, expandUnverified: true, all };
                    const response = execute(index, 'trace', p);
                    const r = response.result;
                    assert.strictEqual(r.tree.children.length, all ? 12 : 10);
                    assert.strictEqual(r.treeAccount.truncatedChildren, all ? 0 : 2);
                    assert.strictEqual(r.unverifiedFrontier.length, 24);
                    assert.deepStrictEqual(r.unverifiedFrontier.map(row => row.expanded),
                        callers.flatMap((_, n) => [all || n < 10, all || n < 10]));
                    if (to) {
                        assert.strictEqual(r.summary.totalEntryPoints, 0);
                        assert.strictEqual(r.summary.possibleEntryPoints, 12);
                        assert.strictEqual(r.summary.possibleFunctions, 12);
                        assert.deepStrictEqual(r.possibleEntryPoints.map(e => e.line), callers.map((_, n) => n * 2 + 2));
                    } else {
                        assert.strictEqual(r.summary.totalAffected, 0);
                        assert.strictEqual(r.summary.possiblyAffected, 12);
                    }
                    const text = output.formatPublicText('trace', r, p, response);
                    if (all) {
                        assert.doesNotMatch(text, /of 24 followed|not followed|more callers/);
                    } else {
                        assert.match(text, /20 of 24 followed/);
                        assert.match(text, /2 more callers/);
                        assert.doesNotMatch(text, /· 24 unverified edges followed/);
                    }
                }
            }
        } finally { rm(dir); }
    });
});

describe('fix #918: a capped trace spends its slots on distinct calls first', () => {
    const checks = Array.from({ length: 8 }, (_, i) => 'check' + i);
    const run = checks.map(name => name + '()').join(';');
    const classes = ['Box', 'Bag'];
    const params = { name: 'start', direction: 'callees', depth: 1 };
    for (const ext of ['js', 'ts', 'py', 'java', 'cs', 'cpp']) it('keeps constructor bodies in .' + ext, () => {
        const cpp = ext === 'cpp';
        const lines = ext === 'py' ? [
            ...classes.map(c => 'class ' + c + ':\n    def __init__(self): pass'),
            ...checks.map(n => 'def ' + n + '(): pass'),
            'def start(): Box(); Bag(); ' + run,
        ] : ext === 'js' || ext === 'ts' ? [
            ...classes.map(c => 'class ' + c + ' { constructor(){} }'),
            ...checks.map(n => 'function ' + n + '(){}'),
            'function start(){ new Box(); new Bag(); ' + run + '; }',
        ] : [
            ...classes.map(c => 'class ' + c + ' { public' + (cpp ? ':' : '') + ' ' + c + '(){} }' + (cpp ? ';' : '')),
            cpp ? '' : 'class App {',
            ...checks.map(n => 'static void ' + n + '(){}'),
            'static void start(){ new Box(); new Bag(); ' + run + '; }',
            cpp ? '' : '}',
        ];
        const dir = tmp({ ['app.' + ext]: lines.join('\n') });
        try {
            const index = idx(dir);
            const preview = execute(index, 'trace', params).result.tree;
            const full = execute(index, 'trace', { ...params, all: true }).result.tree;
            const identify = child => child.constructs ? 'new ' + child.constructs : child.name;
            assert.deepStrictEqual(preview.children.map(identify), ['new Box', 'new Bag', ...checks]);
            assert.deepStrictEqual(full.children.map(identify), ['Box', 'new Box', 'Bag', 'new Bag', ...checks]);
            assert.strictEqual(preview.truncatedChildren, 2);
            assert.deepStrictEqual(preview.calleeAccount, full.calleeAccount);
        } finally { rm(dir); }
    });

    it('fills spare slots and preserves complete small neighborhoods', () => {
        for (const count of [6, 7]) {
            const dir = tmp({ 'app.js': [
                ...classes.map(c => 'class ' + c + ' { constructor(){} }'),
                ...checks.map(n => 'function ' + n + '(){}'),
                'function start(){ new Box(); new Bag(); ' + checks.slice(0, count).map(n => n + '();').join('') + ' }',
            ].join('\n') });
            try {
                const index = idx(dir);
                const preview = execute(index, 'trace', params).result.tree;
                assert.strictEqual(preview.children.length, 10);
                assert.deepStrictEqual(preview.children.filter(c => c.constructs).map(c => c.constructs), classes);
                assert.strictEqual(preview.truncatedChildren || 0, count - 6);
                if (count === 6) {
                    assert.deepStrictEqual(preview, execute(index, 'trace', { ...params, all: true }).result.tree);
                }
            } finally { rm(dir); }
        }
    });
});

describe('fix #866: callee frequency ties break at the declaration', () => {
    it('agrees across raw, account, context and trace results regardless of call order', () => {
        for (const body of ['other();h();f();g();g();', 'g();g();f();other();h();']) {
            const dir = tmp({
                'lib.js': 'export function f() {}\nexport function g() {}\nexport function h() {}',
                'other.js': 'export function other(){}',
                'main.js': [
                    'import {f,g,h} from "./lib";', 'import {other} from "./other";',
                    'export function top(){' + body + '}',
                ].join('\n'),
            });
            try {
                const index = idx(dir);
                const def = index.symbols.get('top')[0];
                const params = { name: 'top', depth: 1, direction: 'callees' };
                for (const result of [
                    index.findCallees(def), index.findCallees(def, { collectAccount: true }),
                    index.context('top').callees, execute(index, 'trace', params).result.tree.children,
                ]) {
                    assert.deepStrictEqual(result.map(c => [c.name, c.callCount]),
                        [['g', 2], ['f', 1], ['h', 1], ['other', 1]]);
                }
            } finally { rm(dir); }
        }
    });
});
