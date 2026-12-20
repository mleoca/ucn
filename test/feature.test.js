/**
 * UCN Feature Tests
 *
 * Deadcode, graph, file-exports, HTML parsing, search, stats, MCP param parity.
 * Extracted from parser.test.js.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const { parse, parseFile, detectLanguage } = require('../core/parser');
const { ProjectIndex } = require('../core/project');
const output = require('../core/output');
const { createTempDir, cleanup, tmp, rm, idx, FIXTURES_PATH, PROJECT_DIR } = require('./helpers');

describe('fix #824: loaded module resolution within a query', () => {
    it('shares hits and misses per importer and refreshes after a file appears or disappears', t => {
        const service = "function active(){ const plug=require('./service');\nplug.probe();\nplug.probe();\n}\n";
        const late = "function missing(){ const plug=require('./other');\nplug.probe();\nplug.probe();\n}\n";
        const body = 'export function probe(){}';
        const dir = tmp({ 'service.js': body, 'a.js': service + late, 'b.js': service + late });
        try {
            const index = idx(dir);
            const imports = require('../core/imports');
            const resolve = imports.resolveImport;
            const rows = [];
            t.mock.method(imports, 'resolveImport', (spec, source, ...rest) => {
                if (path.isAbsolute(spec)) rows.push([path.basename(source), path.basename(spec)]);
                return resolve(spec, source, ...rest);
            });
            function check(file, confirmed, uncertain = []) {
                rows.length = 0;
                const result = index.context('probe', { file });
                assert.ok(result.meta.account.conserved);
                assert.deepStrictEqual(result.callers.map(c => c.line), confirmed);
                assert.deepStrictEqual(result.unverifiedCallers.map(c => c.line), uncertain);
                assert.deepStrictEqual(rows.sort(), [['a.js', 'other'], ['a.js', 'service'], ['b.js', 'other'], ['b.js', 'service']]);
            }
            const first = [2, 3, 2, 3], second = [6, 7, 6, 7];
            check('service.js', first, second);
            check('service.js', first, second);
            fs.writeFileSync(path.join(dir, 'other.js'), body);
            index.build(null, { workers: 0, quiet: true });
            check('service.js', first);
            check('other.js', second);
            fs.unlinkSync(path.join(dir, 'service.js'));
            index.build(null, { workers: 0, quiet: true });
            check('other.js', second, first);
        } finally { rm(dir); }
    });
});

describe('fix #809: local module receivers belong to their own scopes', () => {
    const defs = { 'api.js': 'export function probe(){}', 'real.js': 'export function probe(){}' };
    const one = "function run(){\n const name='./real';\n const plug=require(name);\n plug.probe();\n}\n";
    const two = "function run2(){\n const plug=require('./api');\n plug.probe();\n}\n";
    function check(index, api, real, uncertain = []) {
        for (const [file, lines] of [['api.js', api], ['real.js', real]]) {
            const result = index.context('probe', { file });
            assert.ok(result.meta.account.conserved);
            assert.deepStrictEqual(result.callers.map(c => c.line), lines, file);
            assert.deepStrictEqual(result.unverifiedCallers.map(c => c.line), uncertain, file);
        }
    }

    it('agrees in both directions after a cache load, a path swap and two calls on one line', () => {
        const { clearProjectCache } = require('../core/cache');
        const dir = tmp({ ...defs, 'app.ts': one + two });
        const verify = (index, swapped, sameLine = false) => {
            const a = swapped ? 4 : 8, b = swapped ? 8 : 4;
            check(index, [sameLine ? 1 : a], [sameLine ? 1 : b]);
            for (const [name, file] of [['run', swapped ? 'api.js' : 'real.js'], ['run2', swapped ? 'real.js' : 'api.js']]) {
                const calls = index.findCallees(index.symbols.get(name)[0], { collectAccount: true, includeMethods: true });
                assert.deepStrictEqual(calls.filter(c => c.name === 'probe' && c.tier === 'confirmed')
                    .map(c => c.relativePath), [file]);
            }
        };
        try {
            const fresh = idx(dir);
            verify(fresh, false);
            fresh.saveCache();
            const loaded = new ProjectIndex(dir);
            assert.ok(loaded.loadCache());
            verify(loaded, false);
            const swapped = one.replace('require(name)', "require(/*path*/ './api')") + two.replace('./api', './real');
            for (const sameLine of [false, true]) {
                fs.writeFileSync(path.join(dir, 'app.ts'), sameLine ? swapped.replaceAll('\n', ' ') : swapped);
                loaded.build(null, { quiet: true, workers: 0 });
                verify(loaded, true, sameLine);
            }
        } finally { clearProjectCache(dir); rm(dir); }
    });

    it('never borrows a sibling binding for unresolved, shadowed or mutated receivers', () => {
        for (const [source, api, real, uncertain] of [
            ["import * as plug from './api';\nplug.probe();\n" + one, [2], [6], []],
            [one + two + 'function third(plug){\n return plug.probe();\n}', [8], [4], [11]],
            ['function run(name){\n const plug=require(name);\n plug.probe();\n}\n' + two, [7], [], [3]],
            [one.replace('run()', 'run(require)') + two, [8], [], [4]],
            [one.replace('plug.probe();', 'plug.probe = custom;\n plug.probe();') + two, [9], [], [5]],
            [one.replace('const plug=', 'const {plug}=') + two, [8], [], [4]],
        ]) {
            const dir = tmp({ ...defs, 'app.js': source });
            try { check(idx(dir), api, real, uncertain); } finally { rm(dir); }
        }
    });

    it('keeps calls unverified where embedded scripts lack a lexical module reader', () => {
        const dir = tmp({ ...defs, 'app.html': '<script>\n' + one + two + '</script>' });
        try { check(idx(dir), [], [], [5, 9]); } finally { rm(dir); }
    });
});

describe('fix #799: an expression in a load is not a module specifier', () => {
    const ts = {
        'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"name":["src/api.ts"]}}}',
        'src/api.ts': "import './app';\nexport function probe(){return 1;}",
        'src/real.ts': 'export function probe(){return 2;}',
    };

    it('keeps graph, callers, warnings and HOT in sync across build histories', () => {
        const source = "const name='./real';\nconst plug=require(name);\nplug.probe();\nplug.probe();\nplug.probe();\n";
        const dir = tmp({ ...ts, 'src/app.ts': source });
        const { doctor } = require('../core/reporting');
        const { assessDeletion } = require('../core/deletion');
        const { clearProjectCache } = require('../core/cache');
        const check = (index, literal) => {
            const selected = literal ? 'src/api.ts' : 'src/real.ts';
            const other = literal ? 'src/real.ts' : 'src/api.ts';
            const [load] = index.imports('src/app.ts');
            assert.deepStrictEqual([load.module, load.resolved, load.isDynamic, load.isExternal],
                ['name', literal ? 'src/api.ts' : null, !literal, false]);
            assert.strictEqual(doctor(index).blindSpots.dynamicImports.count, literal ? 0 : 1);
            assert.deepStrictEqual(index.exporters('src/api.ts'), literal
                ? [{ file: 'src/app.ts', module: 'name', importLine: 2 }] : []);
            assert.strictEqual(index.circularDeps().cycles.length, literal ? 1 : 0);
            const callers = file => index.context('probe', { file }).callers.map(site => site.line);
            assert.deepStrictEqual(callers(selected), [3, 4, 5]);
            assert.deepStrictEqual(callers(other), []);
            const def = index.symbols.get('probe').find(s => s.relativePath === selected);
            assert.strictEqual(assessDeletion(index, def, { includeExported: true }).verdict, 'has-static-dependents');
            const hot = index.getStats({ hot: true, top: 1 }).hot;
            assert.deepStrictEqual(hot.items.map(item => [item.name, item.callCount, item.file]),
                [['probe', 3, selected]]);
        };
        try {
            const fresh = new ProjectIndex(dir), parallel = new ProjectIndex(dir);
            fresh.build(null, { quiet: true, workers: 0 });
            parallel.build(null, { quiet: true, workers: 2 });
            assert.ok(parallel.lastBuildWorkerCount >= 2);
            check(fresh, false);
            check(parallel, false);
            parallel.saveCache();
            const loaded = new ProjectIndex(dir);
            assert.ok(loaded.loadCache());
            check(loaded, false);
            for (const literal of [true, false]) {
                fs.writeFileSync(path.join(dir, 'src/app.ts'), literal ? source.replace('(name)', "('name')") : source);
                loaded.build(null, { quiet: true, workers: 0 });
                check(loaded, literal);
            }
        } finally { clearProjectCache(dir); rm(dir); }
    });

    it('a workspace side-effect import cannot take a same-spelled dynamic binding', () => {
        const dir = tmp({
            'package.json': '{"name":"app","workspaces":["packages/*"]}',
            'packages/name/package.json': '{"name":"name","main":"index.js"}',
            'packages/name/index.js': 'function probe(){return 1;}\nmodule.exports={probe};',
            'real.js': 'function probe(){return 2;}\nmodule.exports={probe};',
            'app.js': "const name='./real';\nconst plug=require(name);\nplug.probe();\nrequire('name');\n",
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(index.context('probe', { file: 'real.js' }).callers.map(c => c.line), [3]);
            assert.deepStrictEqual(index.context('probe', { file: 'packages/name/index.js' }).callers, []);
            assert.deepStrictEqual(index.exporters('packages/name/index.js'),
                [{ file: 'app.js', importLine: 4, module: 'name' }]);
        } finally { rm(dir); }
    });

    it('keeps unknown TS loads unverified while resolving literal import() and composed paths', () => {
        const dir = tmp({ ...ts,
            'src/app.ts': 'export function run(name:string){\nconst plug=require(name);\nreturn plug.probe();\n}\n' +
                'const load = name => import(name);\n',
            'src/literal.ts': "import('name');\nrequire(`${__dirname}/real`);\n",
        });
        try {
            const index = idx(dir);
            for (const file of ['src/api.ts', 'src/real.ts']) {
                const ctx = index.context('probe', { file });
                assert.deepStrictEqual(ctx.callers, []);
                assert.ok(ctx.unverifiedCallers.some(c => c.line === 3));
            }
            assert.deepStrictEqual(index.imports('src/app.ts').map(i => i.resolved), [null, null]);
            assert.deepStrictEqual(index.exporters('src/api.ts').map(i => i.file), ['src/literal.ts']);
            assert.deepStrictEqual(index.imports('src/literal.ts').map(i => [i.resolved, i.isDynamic]),
                [['src/api.ts', true], ['src/real.ts', false]]);
            assert.deepStrictEqual(index.circularDeps().cycles, []);
        } finally { rm(dir); }
    });

    it('does not resolve Python __import__ or import_module variables to a file of that name', () => {
        const dir = tmp({
            'name.py': 'import app\n',
            'app.py': 'import importlib\ndef load(name):\n    return __import__(name), importlib.import_module(name)\n',
            'literal.py': "import importlib\nimportlib.import_module('name')\n",
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(index.exporters('name.py'), [{ file: 'literal.py', importLine: 2, module: 'name' }]);
            assert.deepStrictEqual(index.circularDeps().cycles, []);
        } finally { rm(dir); }
    });

    it('does not infer a framework entry point from the name of a Python load argument', () => {
        const dir = tmp({
            'plugin.py': "celery='another'\napp=__import__(celery)\n@app.task\ndef local(): return 1\n",
            'tasks.py': "app=__import__('celery')\n@app.task\ndef worker(): return 2\n",
        });
        try {
            const entries = require('../core/entrypoints').detectEntrypoints(idx(dir));
            assert.deepStrictEqual(entries.filter(e => e.framework === 'celery').map(e => e.name), ['worker']);
        } finally { rm(dir); }
    });

    it('preserves Go side-effect and dot imports and Rust glob paths', () => {
        const dir = tmp({
            'go.mod': 'module example.com/fixture\n\ngo 1.21\n',
            'main.go': 'package main\nimport _ "example.com/fixture/lib"\nimport . "example.com/fixture/aux"\nfunc main(){Run()}\n',
            'lib/side.go': 'package lib\nfunc init(){}',
            'aux/auxiliary.go': 'package aux\nfunc Run(){}',
            'Cargo.toml': '[package]\nname="probe"\nversion="0.1.0"\nedition="2021"\n',
            'src/lib.rs': 'mod api;\nmod app;\n',
            'src/app.rs': 'use crate::api::*;\npub fn run(){read()}\n',
            'src/api.rs': 'pub fn read(){}\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(index.imports('main.go').map(i => i.resolved), ['lib/side.go', 'aux/auxiliary.go']);
            assert.deepStrictEqual(index.imports('src/app.rs').map(i => i.resolved), ['src/api.rs']);
        } finally { rm(dir); }
    });

    it('retains the written expressions when comparing revisions of a module', () => {
        const dir = tmp({ 'app.js': 'const plug=require(first);\nrequire(init);\n' });
        try {
            const index = idx(dir);
            const { moduleChange, parseRevision } = require('../core/change-kinds');
            const side = text => ({
                fileEntry: index.fileEntryForContent(path.join(dir, 'app.js'), text),
                root: parseRevision(text, 'javascript'),
            });
            const change = moduleChange(side('const plug=require(first);\nrequire(init);\n'),
                side('const plug=require(second);\nrequire(other);\n'), require('../languages').langTraits('javascript'));
            assert.deepStrictEqual(change.reboundBindings, ['plug']);
            assert.deepStrictEqual(change.removedBareImports, ['init']);
        } finally { rm(dir); }
    });
});

describe('fix #792: reverse dependencies and cycles report the declarations for each edge', () => {
    function check(files, from, expected) {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const edges = index.circularDeps().cycles.flatMap(c => c.edges.filter(edge => edge.from === from));
            for (const [to, module, lines, deferred = false] of expected) {
                const importer = index.exporters(to).find(row => row.file === from);
                assert.deepStrictEqual(importer, {
                    file: from, importLine: lines?.[0] ?? null, ...(module && { module }),
                }, to);
                const edge = edges.find(e => e.to === to);
                assert.ok(edge, to);
                assert.deepStrictEqual(edge.lines, lines, to);
                assert.strictEqual(edge.deferred, deferred, to);
            }
        } finally { rm(dir); }
    }

    it('matches C# using directives by resolved namespace, including all its files', () => {
        check({
            'Test.cs': 'namespace Acme.Tests {\n using Internal;\n public class Test { Cache x; Item y; }\n}\n' +
                'namespace More.Tests {\n using Internal;\n public class Test { Cache y; }\n}',
            'Local.cs': 'namespace Acme.Internal; using Acme.Tests; public class Cache { Test x; }',
            'Item.cs': 'namespace Acme.Internal; using Acme.Tests; public class Item { Test x; }',
            'Other.cs': 'namespace More.Internal; using More.Tests; public class Cache { Test x; }',
            'External.cs': 'namespace Internal; public class Cache {}',
        }, 'Test.cs', [['Local.cs', 'Internal', [2]], ['Item.cs', 'Internal', [2]], ['Other.cs', 'Internal', [6]]]);
    });

    it('does not invent a local statement for an inherited C# global using', () => {
        check({
            'Global.cs': 'global using Tools;',
            'App.cs': 'namespace App; public class Client { Cache x; }',
            'Tools.cs': 'namespace Tools; using App; public class Cache { Client x; }',
        }, 'App.cs', [['Tools.cs', null, undefined]]);
    });

    it('distinguishes Rust cfg declarations even where both spell the same module', () => {
        check({
            'Cargo.toml': '[package]\nname="probe"\nversion="0.1.0"\nedition="2021"\n',
            'src/lib.rs': '#[cfg(unix)]\n#[path = "unix.rs"]\nmod os;\n' +
                '#[cfg(not(unix))]\n#[path = "other.rs"]\nmod os;\npub struct Root;\n',
            'src/unix.rs': 'use crate::Root;\npub fn one() -> Root { Root }\n',
            'src/other.rs': 'use crate::Root;\npub fn two() -> Root { Root }\n',
        }, 'src/lib.rs', [['src/unix.rs', 'os', [3]], ['src/other.rs', 'os', [6]]]);
    });

    it('attributes every Go package edge to the package import', () => {
        check({
            'go.mod': 'module example.test/graph\n\ngo 1.21\n',
            'lib/main.go': 'package lib\nimport "example.test/graph/mod"\nfunc Start(){ mod.Run() }\n',
            'mod/a.go': 'package mod\nimport "example.test/graph/lib"\nfunc Run(){ lib.Start() }\n',
            'mod/b.go': 'package mod\nimport "example.test/graph/lib"\nfunc More(){ lib.Start() }\n',
        }, 'lib/main.go', [['mod/a.go', 'example.test/graph/mod', [2]], ['mod/b.go', 'example.test/graph/mod', [2]]]);
    });

    it('distinguishes Java package wildcards across roots from static wildcard imports', () => {
        const files = {
            'src/lib/A.java': 'package lib; import app.Main; public class A { Main m; public static final int VALUE = 7; }',
            'src/lib/B.java': 'package lib; import app.Main; public class B { Main m; }',
            'other/lib/C.java': 'package lib; import app.Main; public class C { Main m; }',
        };
        check({ ...files,
            'src/app/Main.java': 'package app;\nimport lib.*;\npublic class Main { A a; B b; C c; }',
        }, 'src/app/Main.java', [['src/lib/A.java', 'lib.*', [2]], ['src/lib/B.java', 'lib.*', [2]],
            ['other/lib/C.java', 'lib.*', [2]]]);
        check({ ...files,
            'src/app/Main.java': 'package app;\nimport static lib.A.*;\npublic class Main { int x = VALUE; lib.B b; }',
        }, 'src/app/Main.java', [['src/lib/A.java', 'lib.A.*', [2]], ['src/lib/B.java', null, undefined]]);
    });

    it('ignores a dynamic expression with the same spelling as a TS paths alias', () => {
        check({
            'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"name":["src/api.ts"]}}}',
            'src/app.ts': "const plug=name=>require(name);\nconst load=name=>import(name);\nconst read=require('name');\n",
            'src/api.ts': "import './app';\nexport const x=1;",
        }, 'src/app.ts', [['src/api.ts', 'name', [3]]]);
    });

    it('keeps all deferred Python submodule lines and the earliest reverse match', () => {
        check({
            'pkg/__init__.py': '',
            'pkg/app.py': 'def load():\n    from . import api\n    return api.VAL\n' +
                'def read():\n    from . import api\n    return api.VAL\n',
            'pkg/api.py': 'from . import app\nVAL = 1\n',
        }, 'pkg/app.py', [['pkg/api.py', '.api', [2, 5], true]]);
    });
});

describe('fix #551: trace filters by callee path at every depth', () => {
    const files = {
        'package.json': '{}',
        'out.js': [
            'export function hidden() { return 1; }',
            'export class Box { constructor() { hidden(); } }',
        ].join('\n'),
        'in.js': [
            "import {hidden, Box} from './out.js';",
            'function keep() { hidden(); }',
            'function work() { hidden(); hidden(); keep(); setTimeout(hidden, 0); setTimeout(keep, 0); new Box(); }',
            'class Worker {',
            '    run() { this.step(); hidden(); }',
            '    step() { return 1; }',
            '}',
        ].join('\n'),
    };

    it('counts sites once across constructor edges and retains only visible callback references', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const full = index.trace('work');
            assert.strictEqual(full.tree.calleeAccount.referenceSites, 2);
            assert.ok(full.tree.children.some(c => c.constructs === 'Box'));
            const result = index.trace('work', { exclude: ['out.js'] });
            const { tree, treeAccount } = result;
            assert.deepStrictEqual(tree.children.map(c => c.name), ['keep']);
            assert.strictEqual(tree.children[0].referenceSites, 1);
            assert.strictEqual(tree.children[0].children.length, 0);
            assert.strictEqual(tree.calleeAccount.filtered.byReason.exclude, 4);
            assert.strictEqual(tree.children[0].calleeAccount.filtered.byReason.exclude, 1);
            for (const { calleeAccount: a } of [tree, tree.children[0]]) {
                assert.strictEqual(a.totalSites, a.confirmed + a.unverified + a.external.count + a.excluded.total + a.filtered.count);
            }
            assert.strictEqual(treeAccount.nodesExpanded, 2);
            assert.strictEqual(treeAccount.filteredByReason.exclude, 5);
            const sites = treeAccount.callSites;
            assert.strictEqual(sites.references, 1);
            assert.strictEqual(sites.total, sites.confirmed + sites.unverified + sites.external + sites.excluded + sites.filtered);
            const text = output.formatTrace(result);
            assert.match(text, /5 filtered \(5 by path\)/);
            assert.doesNotMatch(text, /out\.js/);
            assert.deepStrictEqual(index.trace('work'), full);
        } finally { rm(dir); }
    });

    it('distinguishes hidden method calls from path filters in both directions', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const result = index.trace('run', { exclude: ['out.js'], includeMethods: false });
            assert.deepStrictEqual(result.treeAccount.filteredByReason, { exclude: 1, 'method-calls-excluded': 1 });
            assert.match(output.formatTrace(result), /1 obj\.method\(\) callee/);
            const options = { exclude: ['in.js'], includeMethods: false };
            for (const text of [output.formatBlast(index.blast('hidden', options)),
                output.formatReverseTrace(index.reverseTrace('hidden', options))]) {
                assert.match(text, /hidden by --exclude/);
                assert.doesNotMatch(text, /obj\.method\(\) caller/);
            }
        } finally { rm(dir); }
    });

    it('never promotes an unsearched or fully filtered root to an entry point', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            for (const options of [{ depth: 0 }, { exclude: ['in.js'] }]) {
                const blast = index.blast('keep', options);
                const reverse = index.reverseTrace('keep', options);
                assert.deepStrictEqual(reverse.entryPoints, []);
                assert.ok(!reverse.tree.entryPoint);
                for (const text of [output.formatBlast(blast), output.formatReverseTrace(reverse)]) {
                    assert.doesNotMatch(text, /No callers found|★ entry point|root\/entry point/);
                    assert.match(text, options.exclude ? /hidden by the path filter/ : /not searched at depth 0/);
                }
                if (options.exclude) {
                    assert.strictEqual(reverse.account.filtered.total, 2);
                    assert.strictEqual(blast.account.filtered.total, 2);
                }
            }
            assert.ok(index.reverseTrace('work').tree.entryPoint);
        } finally { rm(dir); }
    });

    it('checks caller evidence before path filters at intermediate nodes and depth and width limits', () => {
        const names = Array.from({ length: 11 }, (_, i) => 'branch' + i);
        const dir = tmp({
            'package.json': '{}',
            'lib.js': ['export function target() {}',
                ...names.map(name => `export function ${name}() { target(); }`)].join('\n'),
            'app.js': `import { ${names.join(', ')} } from './lib.js';\nfunction app() { ${names.join('(); ')}(); }`,
        });
        try {
            const index = idx(dir);
            for (const depth of [1, 3]) {
                const result = index.reverseTrace('target', { depth, exclude: ['app.js'] });
                assert.strictEqual(result.tree.truncatedChildren, 1);
                assert.deepStrictEqual(result.entryPoints, []);
                assert.ok(result.tree.children.every(child => !child.entryPoint && child.filteredCallerCount === 1));
                assert.match(output.formatReverseTrace(result), /1 caller site hidden by path/);
            }
            assert.deepStrictEqual(index.reverseTrace('target').entryPoints.map(e => e.name), ['app']);
        } finally { rm(dir); }
    });

    it('filtered unverified callers also prevent an entry-point claim', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n',
            'lib.go': 'package m\ntype Runner interface { Run() }\ntype A struct{}\nfunc (a A) Run() {}\n',
            'use.go': 'package m\nfunc Dispatch(r Runner) { r.Run() }\n',
        });
        try {
            const index = idx(dir);
            assert.strictEqual(index.reverseTrace('Run', { line: 4 }).tree.unverifiedCallerCount, 1);
            const result = index.reverseTrace('Run', { line: 4, exclude: ['use.go'] });
            assert.strictEqual(result.tree.filteredCallerCount, 1);
            assert.deepStrictEqual(result.entryPoints, []);
            assert.doesNotMatch(output.formatReverseTrace(result), /No callers found|★ entry point/);
        } finally { rm(dir); }
    });
});

// ============================================================================
// FEATURE TESTS: file-exports, deadcode, graph
// ============================================================================

describe('Feature: file-exports command', () => {
    it('should return exports for a file (when implemented)', () => {
        const dir = tmp({
            'package.json': '{}',
            'core/parser.js': [
                'function parse(code) { return code; }',
                'function parseFile(file) { return parse(file); }',
                'module.exports = { parse, parseFile };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const exports = index.fileExports('core/parser.js');
            assert.ok(Array.isArray(exports), 'Should return array of exports');
            assert.ok(exports.some(e => e.name === 'parse'), 'Should export parse function');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// FEATURE TESTS: deadcode command (currently missing)
// ============================================================================

describe('Feature: deadcode detection', () => {
    it('should find unused functions (when implemented)', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-deadcode-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'lib.js'), `
function usedFunction() {
    return 42;
}

function unusedFunction() {  // This should be detected as dead code
    return 'never called';
}

const result = usedFunction();
console.log(result);
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            // Check if deadcode method exists
            if (typeof index.deadcode === 'function') {
                const dead = index.deadcode();
                assert.ok(Array.isArray(dead), 'Should return array');
                assert.ok(dead.some(d => d.name === 'unusedFunction'), 'Should find unused function');
            } else {
                console.log('FEATURE MISSING: index.deadcode() not implemented');
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// FEATURE TESTS: graph command
describe('Feature: graph command', () => {
    it('returns dependency tree for a file', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-graph-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            // Create files with import relationships
            fs.writeFileSync(path.join(tmpDir, 'main.js'), `
import { helper } from './utils.js';
import { api } from './api.js';

export function main() {
    return helper() + api();
}
`);
            fs.writeFileSync(path.join(tmpDir, 'utils.js'), `
export function helper() { return 1; }
`);
            fs.writeFileSync(path.join(tmpDir, 'api.js'), `
import { helper } from './utils.js';
export function api() { return helper() + 2; }
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const graph = index.graph('main.js', { direction: 'both', maxDepth: 3 });

            // Should have root
            assert.ok(graph.root.endsWith('main.js'), 'Root should be main.js');

            // Should have nodes
            assert.ok(graph.nodes.length >= 3, 'Should have at least 3 nodes');

            // Should have edges (imports)
            assert.ok(graph.edges.length >= 2, 'Should have at least 2 edges');

            // Check that utils.js and api.js are in the graph
            const nodeNames = graph.nodes.map(n => n.relativePath);
            assert.ok(nodeNames.some(n => n.includes('utils.js')), 'Should include utils.js');
            assert.ok(nodeNames.some(n => n.includes('api.js')), 'Should include api.js');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('handles circular dependencies', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-graph-circular-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            // Create circular import relationship
            fs.writeFileSync(path.join(tmpDir, 'a.js'), `
import { b } from './b.js';
export function a() { return b() + 1; }
`);
            fs.writeFileSync(path.join(tmpDir, 'b.js'), `
import { a } from './a.js';
export function b() { return a() + 2; }
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            // Should not infinite loop
            const graph = index.graph('a.js', { direction: 'both', maxDepth: 5 });

            // Should have both files
            assert.ok(graph.nodes.length === 2, 'Should have exactly 2 nodes');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});



// ============================================================================
// REGRESSION: deadcode detection accuracy
// ============================================================================

describe('Regression: deadcode detection accuracy', () => {
    it('should NOT report functions used in concatenated string patterns as dead', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-deadcode-regex-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            // Simpler test case without complex regex escaping
            const code = [
                'function helper(x) { return x; }',
                '',
                'function buildMessage(name) {',
                "    return 'Hello ' + helper(name) + '!';",
                '}',
                '',
                'module.exports = { helper, buildMessage };'
            ].join('\n');
            fs.writeFileSync(path.join(tmpDir, 'utils.js'), code);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const deadcode = index.deadcode();
            const deadNames = deadcode.map(d => d.name);

            // helper is used in buildMessage, should NOT be dead
            assert.ok(!deadNames.includes('helper'),
                'helper should NOT be reported as dead (it is used in buildMessage)');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('should NOT report functions used in template literal expressions as dead', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-deadcode-template-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'format.js'), `
function formatScore(score) {
    return score.toFixed(1);
}

function displayResult(data) {
    console.log(\`Score: \${formatScore(data.value)}\`);
}

displayResult({ value: 42 });
module.exports = { formatScore, displayResult };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const deadcode = index.deadcode();
            const deadNames = deadcode.map(d => d.name);

            // formatScore is used inside template expression, should NOT be dead
            assert.ok(!deadNames.includes('formatScore'),
                'formatScore should NOT be reported as dead (used in template expression)');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('should correctly identify actually unused functions', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-deadcode-real-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'lib.js'), `
function usedFunction() {
    return 42;
}

function unusedFunction() {
    return 'never called';
}

function anotherUnused() {
    return 'also never called';
}

const result = usedFunction();
console.log(result);
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const deadcode = index.deadcode();
            const deadNames = deadcode.map(d => d.name);

            // Check correct identification
            assert.ok(!deadNames.includes('usedFunction'), 'usedFunction should NOT be dead');
            assert.ok(deadNames.includes('unusedFunction'), 'unusedFunction SHOULD be dead');
            assert.ok(deadNames.includes('anotherUnused'), 'anotherUnused SHOULD be dead');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});


// ============================================================================
// HTML PARSING
// ============================================================================

describe('HTML Parsing', () => {
    const { getParser, getLanguageAdapter } = require('../languages');

    function getHtmlTools() {
        return {
            parser: getParser('html'),
            mod: getLanguageAdapter('html')
        };
    }

    // -- Language detection --

    it('detects HTML files', () => {
        assert.strictEqual(detectLanguage('file.html'), 'html');
        assert.strictEqual(detectLanguage('page.htm'), 'html');
        assert.strictEqual(detectLanguage('INDEX.HTML'), 'html');
    });

    // -- Script extraction basics --

    it('finds functions in a single script block', () => {
        const { parser, mod } = getHtmlTools();
        const html = '<html><body><script>\nfunction hello() { return 1; }\n</script></body></html>';
        const fns = mod.findFunctions(html, parser);
        assert.strictEqual(fns.length, 1);
        assert.strictEqual(fns[0].name, 'hello');
    });

    it('finds functions from multiple script blocks', () => {
        const { parser, mod } = getHtmlTools();
        const html = `<script>
function foo() {}
</script>
<div>content</div>
<script>
function bar() {}
</script>`;
        const fns = mod.findFunctions(html, parser);
        const names = fns.map(f => f.name);
        assert.ok(names.includes('foo'), `Expected foo in ${names}`);
        assert.ok(names.includes('bar'), `Expected bar in ${names}`);
    });

    it('returns empty results for HTML with no script tags', () => {
        const { parser, mod } = getHtmlTools();
        const html = '<html><body><h1>Hello</h1></body></html>';
        const result = mod.parse(html, parser);
        assert.strictEqual(result.functions.length, 0);
        assert.strictEqual(result.classes.length, 0);
        assert.strictEqual(result.language, 'html');
    });

    it('returns empty results for empty script tag', () => {
        const { parser, mod } = getHtmlTools();
        const html = '<html><body><script></script></body></html>';
        const result = mod.parse(html, parser);
        assert.strictEqual(result.functions.length, 0);
    });

    it('returns empty results when only external scripts present', () => {
        const { parser, mod } = getHtmlTools();
        const html = '<script src="app.js"></script>\n<script src="vendor.js"></script>';
        const result = mod.parse(html, parser);
        assert.strictEqual(result.functions.length, 0);
    });

    // -- Type attribute filtering --

    it('parses type="module" scripts', () => {
        const { parser, mod } = getHtmlTools();
        const html = '<script type="module">\nfunction modFn() {}\n</script>';
        const fns = mod.findFunctions(html, parser);
        assert.strictEqual(fns.length, 1);
        assert.strictEqual(fns[0].name, 'modFn');
    });

    it('parses type="text/javascript" scripts', () => {
        const { parser, mod } = getHtmlTools();
        const html = '<script type="text/javascript">\nfunction textJsFn() {}\n</script>';
        const fns = mod.findFunctions(html, parser);
        assert.strictEqual(fns.length, 1);
        assert.strictEqual(fns[0].name, 'textJsFn');
    });

    it('parses type="application/javascript" scripts', () => {
        const { parser, mod } = getHtmlTools();
        const html = '<script type="application/javascript">\nfunction appJsFn() {}\n</script>';
        const fns = mod.findFunctions(html, parser);
        assert.strictEqual(fns.length, 1);
        assert.strictEqual(fns[0].name, 'appJsFn');
    });

    it('skips type="application/json" scripts', () => {
        const { parser, mod } = getHtmlTools();
        const html = '<script type="application/json">{"key": "value"}</script>\n<script>\nfunction realFn() {}\n</script>';
        const fns = mod.findFunctions(html, parser);
        assert.strictEqual(fns.length, 1);
        assert.strictEqual(fns[0].name, 'realFn');
    });

    it('skips type="importmap" scripts', () => {
        const { parser, mod } = getHtmlTools();
        const html = '<script type="importmap">{"imports": {}}</script>';
        const result = mod.parse(html, parser);
        assert.strictEqual(result.functions.length, 0);
    });

    it('parses scripts with no type attribute (default is JS)', () => {
        const { parser, mod } = getHtmlTools();
        const html = '<script>\nfunction defaultFn() {}\n</script>';
        const fns = mod.findFunctions(html, parser);
        assert.strictEqual(fns.length, 1);
        assert.strictEqual(fns[0].name, 'defaultFn');
    });

    it('skips scripts with src attribute', () => {
        const { parser, mod } = getHtmlTools();
        const html = '<script src="app.js"></script>\n<script>\nfunction inlineFn() {}\n</script>';
        const fns = mod.findFunctions(html, parser);
        assert.strictEqual(fns.length, 1);
        assert.strictEqual(fns[0].name, 'inlineFn');
    });

    // -- Line number accuracy --

    it('reports correct line numbers for functions', () => {
        const { parser, mod } = getHtmlTools();
        const html = `<html>
<head>
  <title>Test</title>
</head>
<body>
  <script>
    function atLine7() { return 1; }
    function atLine8() { return 2; }
  </script>
</body>
</html>`;
        const fns = mod.findFunctions(html, parser);
        const fn7 = fns.find(f => f.name === 'atLine7');
        const fn8 = fns.find(f => f.name === 'atLine8');
        assert.ok(fn7, 'atLine7 should be found');
        assert.ok(fn8, 'atLine8 should be found');
        assert.strictEqual(fn7.startLine, 7, `atLine7 should be on line 7, got ${fn7.startLine}`);
        assert.strictEqual(fn8.startLine, 8, `atLine8 should be on line 8, got ${fn8.startLine}`);
    });

    it('reports correct line numbers across multiple script blocks with HTML gaps', () => {
        const { parser, mod } = getHtmlTools();
        const html = `<script>
function first() {}
</script>
<div>gap line 4</div>
<div>gap line 5</div>
<script>
function second() {}
</script>`;
        const fns = mod.findFunctions(html, parser);
        const first = fns.find(f => f.name === 'first');
        const second = fns.find(f => f.name === 'second');
        assert.ok(first && second, 'Both functions should be found');
        assert.strictEqual(first.startLine, 2, `first should be at line 2, got ${first.startLine}`);
        assert.strictEqual(second.startLine, 7, `second should be at line 7, got ${second.startLine}`);
    });

    it('reports correct line numbers for classes', () => {
        const { parser, mod } = getHtmlTools();
        const html = `<html>
<body>
<script>
class MyApp {
    constructor() {}
    render() {}
}
</script>
</body>
</html>`;
        const classes = mod.findClasses(html, parser);
        assert.strictEqual(classes.length, 1);
        assert.strictEqual(classes[0].name, 'MyApp');
        assert.strictEqual(classes[0].startLine, 4, `MyApp should start at line 4, got ${classes[0].startLine}`);
    });

    it('reports correct line numbers for state objects', () => {
        const { parser, mod } = getHtmlTools();
        const html = `<html>
<head>
<script>
const CONFIG = { debug: true, version: '1.0' };
</script>
</head>
</html>`;
        const states = mod.findStateObjects(html, parser);
        const config = states.find(s => s.name === 'CONFIG');
        assert.ok(config, 'CONFIG should be found');
        assert.strictEqual(config.startLine, 4, `CONFIG should be at line 4, got ${config.startLine}`);
    });

    // -- Feature integration --

    it('detects function calls between functions', () => {
        const { parser, mod } = getHtmlTools();
        const html = `<script>
function initApp() { renderUI(); loadData(); }
function renderUI() { console.log('render'); }
function loadData() { fetch('/api'); }
</script>`;
        const calls = mod.findCallsInCode(html, parser);
        const callNames = calls.map(c => c.name);
        assert.ok(callNames.includes('renderUI'), `Expected renderUI call, got: ${callNames}`);
        assert.ok(callNames.includes('loadData'), `Expected loadData call, got: ${callNames}`);
    });

    it('detects cross-block function calls', () => {
        const { parser, mod } = getHtmlTools();
        const html = `<script>
function initApp() { renderUI(); }
</script>
<div>separator</div>
<script>
function renderUI() { console.log('render'); }
</script>`;
        const calls = mod.findCallsInCode(html, parser);
        const callNames = calls.map(c => c.name);
        assert.ok(callNames.includes('renderUI'), `Expected cross-block renderUI call, got: ${callNames}`);
    });

    it('finds usages within script blocks', () => {
        const { parser, mod } = getHtmlTools();
        const html = `<script>
const API_URL = '/api';
function fetchData() { return fetch(API_URL); }
</script>`;
        const usages = mod.findUsagesInCode(html, 'API_URL', parser);
        assert.ok(usages.length >= 1, `Expected at least 1 usage of API_URL, got ${usages.length}`);
    });

    it('finds imports in type="module" scripts', () => {
        const { parser, mod } = getHtmlTools();
        const html = `<script type="module">
import { createApp } from './app.js';
createApp();
</script>`;
        const imports = mod.findImportsInCode(html, parser);
        assert.ok(imports.length >= 1, `Expected imports, got ${imports.length}`);
    });

    it('finds classes and state objects', () => {
        const { parser, mod } = getHtmlTools();
        const html = `<script>
const SETTINGS = { theme: 'dark', lang: 'en' };
class GameEngine {
    constructor() {}
    start() {}
}
</script>`;
        const result = mod.parse(html, parser);
        assert.ok(result.classes.length >= 1, 'Should find GameEngine class');
        assert.strictEqual(result.classes[0].name, 'GameEngine');
        const settings = result.stateObjects.find(s => s.name === 'SETTINGS');
        assert.ok(settings, 'Should find SETTINGS state object');
    });

    // -- Edge cases --

    it('handles script content on same line as script tag (column offset)', () => {
        const { parser, mod } = getHtmlTools();
        const html = '<div><script>function inline() { return 42; }</script></div>';
        const fns = mod.findFunctions(html, parser);
        assert.strictEqual(fns.length, 1);
        assert.strictEqual(fns[0].name, 'inline');
    });

    it('handles mixed JS and non-JS script blocks in same file', () => {
        const { parser, mod } = getHtmlTools();
        const html = `<script type="application/json">{"not": "js"}</script>
<script type="importmap">{"imports": {"a": "b"}}</script>
<script>function realJS() {}</script>
<script type="text/template"><div>{{template}}</div></script>`;
        const fns = mod.findFunctions(html, parser);
        assert.strictEqual(fns.length, 1);
        assert.strictEqual(fns[0].name, 'realJS');
    });

    it('parse() returns language html', () => {
        const { parser, mod } = getHtmlTools();
        const html = '<script>var x = 1;</script>';
        const result = mod.parse(html, parser);
        assert.strictEqual(result.language, 'html');
    });

    it('totalLines matches HTML file line count, not JS line count', () => {
        const { parser, mod } = getHtmlTools();
        const html = `<html>
<head>
  <title>Page</title>
</head>
<body>
  <script>
    var x = 1;
  </script>
</body>
</html>`;
        const result = mod.parse(html, parser);
        assert.strictEqual(result.totalLines, 10, `Expected 10 lines, got ${result.totalLines}`);
    });

    // -- Project integration --

    it('indexes HTML files in project mode', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-html-project-'));
        fs.writeFileSync(path.join(tmpDir, 'index.html'), `<html>
<body>
<script>
function initApp() { renderUI(); }
function renderUI() { console.log('hello'); }
const CONFIG = { debug: true };
</script>
</body>
</html>`);
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');

        const { ProjectIndex } = require('../core/project');
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        // Functions should be found
        const initDefs = index.find('initApp');
        assert.ok(initDefs.length > 0, 'initApp should be found in project index');
        assert.strictEqual(initDefs[0].startLine, 4, 'initApp should be at line 4');

        // Callers should work
        const renderDefs = index.find('renderUI');
        assert.ok(renderDefs.length > 0, 'renderUI should be found');
        const callers = index.findCallers('renderUI');
        const callerNames = callers.map(c => c.callerName);
        assert.ok(callerNames.includes('initApp'), `initApp should call renderUI, got: ${callerNames}`);

        // State objects should be found
        const configDefs = index.find('CONFIG');
        assert.ok(configDefs.length > 0, 'CONFIG should be found');

        fs.rmSync(tmpDir, { recursive: true });
    });

    it('extractCode works with HTML files', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-html-extract-'));
        const htmlContent = `<html>
<body>
<script>
function greet(name) {
    return 'Hello ' + name;
}
</script>
</body>
</html>`;
        fs.writeFileSync(path.join(tmpDir, 'page.html'), htmlContent);
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');

        const { ProjectIndex } = require('../core/project');
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const defs = index.find('greet');
        assert.ok(defs.length > 0, 'greet should be found');
        const code = index.extractCode(defs[0]);
        assert.ok(code.includes('function greet'), `Extracted code should contain function: ${code}`);
        assert.ok(code.includes('Hello'), `Extracted code should contain body: ${code}`);

        fs.rmSync(tmpDir, { recursive: true });
    });

    // -- extractScriptBlocks and buildVirtualJSContent unit tests --

    it('extractScriptBlocks returns correct block positions', () => {
        const { extractScriptBlocks } = require('../languages/html');
        const parser = getParser('html');
        const html = `<html>
<body>
<script>
var x = 1;
</script>
</body>
</html>`;
        const blocks = extractScriptBlocks(html, parser);
        assert.strictEqual(blocks.length, 1);
        assert.strictEqual(blocks[0].startRow, 2, `Block should start at row 2 (0-indexed, raw_text starts after <script> closing >), got ${blocks[0].startRow}`);
        assert.ok(blocks[0].text.includes('var x = 1'), `Block text should contain JS: ${blocks[0].text}`);
    });

    it('buildVirtualJSContent preserves line positions', () => {
        const { buildVirtualJSContent } = require('../languages/html');
        const html = `line0
line1
<script>
var x = 1;
</script>
line5`;
        const blocks = [{ text: '\nvar x = 1;\n', startRow: 2, startCol: 8 }];
        const virtual = buildVirtualJSContent(html, blocks);
        const lines = virtual.split('\n');
        assert.strictEqual(lines.length, 6, `Should have 6 lines, got ${lines.length}`);
        assert.strictEqual(lines[0], '', 'Line 0 should be empty (HTML)');
        assert.strictEqual(lines[1], '', 'Line 1 should be empty (HTML)');
        assert.strictEqual(lines[3].trim(), 'var x = 1;', 'Line 3 should have JS content');
        assert.strictEqual(lines[5], '', 'Line 5 should be empty (HTML)');
    });

    // Bug fix tests
    // ─────────────────────────────────────────────────────────────

    it('cleanHtmlScriptTags strips script tags from same-line scripts', () => {
        const { cleanHtmlScriptTags } = require('../core/parser');

        // Same-line script: <script>function foo() { return 1; }</script>
        const lines1 = ['<script>function foo() { return 1; }</script>'];
        cleanHtmlScriptTags(lines1, 'html');
        assert.strictEqual(lines1[0], 'function foo() { return 1; }');

        // Multi-line: only first/last lines affected
        const lines2 = ['    <script type="module">', '        function bar() {', '        }', '    </script>'];
        cleanHtmlScriptTags(lines2, 'html');
        assert.strictEqual(lines2[0], '    ', 'First line should have only indentation');
        assert.strictEqual(lines2[1], '        function bar() {', 'Middle lines unchanged');
        assert.strictEqual(lines2[3], '    ', 'Last line should have only indentation');

        // Non-HTML language: no changes
        const lines3 = ['<script>function foo() {}</script>'];
        cleanHtmlScriptTags(lines3, 'javascript');
        assert.strictEqual(lines3[0], '<script>function foo() {}</script>', 'Non-HTML should be unchanged');

        // Uppercase SCRIPT tag
        const lines4 = ['<SCRIPT>function foo() {}</SCRIPT>'];
        cleanHtmlScriptTags(lines4, 'html');
        assert.strictEqual(lines4[0], 'function foo() {}');
    });

    it('cleanHtmlScriptTags strips inline script tags surrounded by other elements (BUG-CW)', () => {
        const { cleanHtmlScriptTags } = require('../core/parser');

        // Script tag inline with other elements on the same line.
        // Old regex required whitespace prefix on opening and end-of-line on closing,
        // so neither tag was stripped — leaving HTML noise that broke JS parsing.
        const lines1 = ['<p>foo</p><script>const x = 1;</script><p>bar</p>'];
        cleanHtmlScriptTags(lines1, 'html');
        assert.ok(!lines1[0].includes('<script>'), '<script> tag must be stripped');
        assert.ok(!lines1[0].includes('</script>'), '</script> tag must be stripped');
        assert.ok(lines1[0].includes('const x = 1;'), 'script body must remain');

        // Multi-line where opening tag has HTML before it on the first line
        // and closing tag has HTML after it on the last line.
        const lines2 = [
            '<p>start</p><script>',
            'function helper() { return 7; }',
            '</script><p>end</p>'
        ];
        cleanHtmlScriptTags(lines2, 'html');
        assert.ok(!lines2[0].includes('<script>'), 'multi-line: <script> tag must be stripped');
        assert.ok(!lines2[2].includes('</script>'), 'multi-line: </script> tag must be stripped');
        assert.strictEqual(lines2[1], 'function helper() { return 7; }', 'middle lines unchanged');

        // Closing tag with surrounding text on the same line as the opening tag.
        const lines3 = ['prefix<script type="text/javascript">code()</script>suffix'];
        cleanHtmlScriptTags(lines3, 'html');
        assert.ok(!lines3[0].includes('<script'), 'inline opening tag with attrs stripped');
        assert.ok(!lines3[0].includes('</script>'), 'inline closing tag stripped');
        assert.ok(lines3[0].includes('code()'), 'script body must remain');

        // Sanity: existing behavior (whitespace-prefix + EOL closing) still works.
        const lines4 = ['    <script>js();</script>    '];
        cleanHtmlScriptTags(lines4, 'html');
        assert.ok(!lines4[0].includes('<script>'));
        assert.ok(!lines4[0].includes('</script>'));
        assert.ok(lines4[0].includes('js();'));
    });

    it('extractCode strips script tags for HTML files', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-html-extract-'));
        const htmlFile = path.join(tmpDir, 'test.html');
        fs.writeFileSync(htmlFile, `<!DOCTYPE html>
<html>
<body>
<script>function oneLiner() { return 42; }</script>
<script>
function multiLine() {
    return 99;
}
</script>
</body>
</html>`);

        const { ProjectIndex } = require('../core/project');
        const index = new ProjectIndex(tmpDir);
        index.build();

        // Find oneLiner and check its extracted code
        const oneLineDefs = index.find('oneLiner');
        assert.ok(oneLineDefs.length > 0, 'Should find oneLiner');
        const code = index.extractCode(oneLineDefs[0]);
        assert.ok(!code.includes('<script>'), 'extractCode should not include <script> tag');
        assert.ok(!code.includes('</script>'), 'extractCode should not include </script> tag');
        assert.ok(code.includes('function oneLiner'), 'extractCode should include function body');

        // Multi-line function should not be affected
        const multiDefs = index.find('multiLine');
        assert.ok(multiDefs.length > 0, 'Should find multiLine');
        const multiCode = index.extractCode(multiDefs[0]);
        assert.ok(!multiCode.includes('<script>'), 'Multi-line extractCode should not include <script>');
        assert.ok(multiCode.includes('function multiLine'), 'Multi-line extractCode should include function body');

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('smart respects --file disambiguation', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-html-smart-'));
        // Create two files with same function name
        fs.writeFileSync(path.join(tmpDir, 'a.html'), `<html><body>
<script>
function myFunc() { return 'from html'; }
</script>
</body></html>`);
        fs.writeFileSync(path.join(tmpDir, 'b.js'), `function myFunc() { return 'from js'; }\n`);
        // Need package.json for discovery
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name": "test"}');

        const { ProjectIndex } = require('../core/project');
        const index = new ProjectIndex(tmpDir);
        index.build();

        // Without --file, picks best scoring (b.js is not in tests/ so it should win)
        const result1 = index.smart('myFunc');
        assert.ok(result1, 'smart should find myFunc');

        // With --file=a.html, should pick the HTML file
        const result2 = index.smart('myFunc', { file: 'a.html' });
        assert.ok(result2, 'smart with file filter should find myFunc');
        assert.ok(result2.target.file.endsWith('a.html'), `Should resolve to a.html, got ${result2.target.file}`);

        // With --file=b.js, should pick the JS file
        const result3 = index.smart('myFunc', { file: 'b.js' });
        assert.ok(result3, 'smart with file filter should find myFunc in b.js');
        assert.ok(result3.target.file.endsWith('b.js'), `Should resolve to b.js, got ${result3.target.file}`);

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('deadcode buildUsageIndex parses HTML inline scripts', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-html-deadcode-'));
        fs.writeFileSync(path.join(tmpDir, 'app.html'), `<html><body>
<script>
function helper() { return 42; }
function main() { return helper(); }
</script>
</body></html>`);
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name": "test"}');

        const { ProjectIndex } = require('../core/project');
        const index = new ProjectIndex(tmpDir);
        index.build();

        // helper is called by main, so it should NOT be dead code
        const dead = index.deadcode({ includeExported: true });
        const deadNames = dead.map(d => d.name);
        assert.ok(!deadNames.includes('helper'), `helper should not be dead code (called by main), got: ${deadNames.join(', ')}`);
        // main has no callers, so it should be dead
        assert.ok(deadNames.includes('main'), 'main should be dead code (no callers)');

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // ── HTML event handler tests (fix #90) ──────────────────────────────────

    it('extractEventHandlerCalls extracts calls from onclick attributes', () => {
        const { extractEventHandlerCalls } = require('../languages/html');
        const parser = getParser('html');
        const html = '<button onclick="resetGame()">Click</button>';
        const calls = extractEventHandlerCalls(html, parser);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].name, 'resetGame');
        assert.strictEqual(calls[0].line, 1);
        assert.strictEqual(calls[0].isMethod, false);
        assert.strictEqual(calls[0].isEventHandler, true);
    });

    it('extractEventHandlerCalls handles multiple calls in one handler', () => {
        const { extractEventHandlerCalls } = require('../languages/html');
        const parser = getParser('html');
        const html = '<button onclick="validateForm(); submitData()">Go</button>';
        const calls = extractEventHandlerCalls(html, parser);
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(calls[0].name, 'validateForm');
        assert.strictEqual(calls[1].name, 'submitData');
    });

    it('extractEventHandlerCalls skips method calls on objects', () => {
        const { extractEventHandlerCalls } = require('../languages/html');
        const parser = getParser('html');
        const html = '<button onclick="event.stopPropagation(); selectCar(\'abc\')">Buy</button>';
        const calls = extractEventHandlerCalls(html, parser);
        const names = calls.map(c => c.name);
        assert.ok(!names.includes('stopPropagation'), 'should skip event.stopPropagation()');
        assert.ok(names.includes('selectCar'), 'should detect selectCar()');
    });

    it('extractEventHandlerCalls skips JS keywords', () => {
        const { extractEventHandlerCalls } = require('../languages/html');
        const parser = getParser('html');
        const html = '<button onclick="if (confirm(\'sure?\')) deleteItem(id)">Del</button>';
        const calls = extractEventHandlerCalls(html, parser);
        const names = calls.map(c => c.name);
        assert.ok(!names.includes('if'), 'should skip keyword if');
        assert.ok(names.includes('confirm'));
        assert.ok(names.includes('deleteItem'));
    });

    it('extractEventHandlerCalls works with various on* attributes', () => {
        const { extractEventHandlerCalls } = require('../languages/html');
        const parser = getParser('html');
        const html = `<input onchange="updateValue()" onfocus="highlight()" onblur="unhighlight()">`;
        const calls = extractEventHandlerCalls(html, parser);
        const names = calls.map(c => c.name);
        assert.ok(names.includes('updateValue'));
        assert.ok(names.includes('highlight'));
        assert.ok(names.includes('unhighlight'));
    });

    it('extractEventHandlerCalls does not extract from script elements', () => {
        const { extractEventHandlerCalls } = require('../languages/html');
        const parser = getParser('html');
        const html = `<script>function foo() { bar(); }</script>
<button onclick="foo()">Click</button>`;
        const calls = extractEventHandlerCalls(html, parser);
        // Should only find foo from onclick, not bar from <script>
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].name, 'foo');
    });

    it('extractEventHandlerCalls reports correct line numbers', () => {
        const { extractEventHandlerCalls } = require('../languages/html');
        const parser = getParser('html');
        const html = `<html>
<body>
<div>text</div>
<button onclick="doA()">A</button>
<button onclick="doB()">B</button>
</body>
</html>`;
        const calls = extractEventHandlerCalls(html, parser);
        assert.strictEqual(calls.length, 2);
        assert.strictEqual(calls[0].name, 'doA');
        assert.strictEqual(calls[0].line, 4);
        assert.strictEqual(calls[1].name, 'doB');
        assert.strictEqual(calls[1].line, 5);
    });

    it('findCallsInCode includes event handler calls for HTML', () => {
        const { parser, mod } = getHtmlTools();
        const html = `<button onclick="handleClick()">Click</button>
<script>
function handleClick() { doWork(); }
function doWork() { return 42; }
</script>`;
        const calls = mod.findCallsInCode(html, parser);
        const names = calls.map(c => c.name);
        assert.ok(names.includes('handleClick'), 'should find handleClick from onclick');
        assert.ok(names.includes('doWork'), 'should find doWork from script');
    });

    it('deadcode does not report functions called from HTML event handlers', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-html-onclick-'));
        fs.writeFileSync(path.join(tmpDir, 'page.html'), `<html><body>
<button onclick="resetGame()">Reset</button>
<button onclick="startGame('easy')">Start</button>
<script>
function resetGame() { init(); }
function startGame(mode) { setup(mode); }
function init() { return 1; }
function setup(m) { return m; }
function unusedFn() { return 0; }
</script>
</body></html>`);
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name": "test"}');

        const { ProjectIndex } = require('../core/project');
        const index = new ProjectIndex(tmpDir);
        index.build();

        const dead = index.deadcode({ includeExported: true });
        const deadNames = dead.map(d => d.name);
        // resetGame and startGame are called from onclick — NOT dead
        assert.ok(!deadNames.includes('resetGame'), 'resetGame should not be dead (called from onclick)');
        assert.ok(!deadNames.includes('startGame'), 'startGame should not be dead (called from onclick)');
        // init and setup are called from script — NOT dead
        assert.ok(!deadNames.includes('init'), 'init should not be dead (called from resetGame)');
        assert.ok(!deadNames.includes('setup'), 'setup should not be dead (called from startGame)');
        // unusedFn has no callers — dead
        assert.ok(deadNames.includes('unusedFn'), 'unusedFn should be dead');

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('verify/impact analyzeCallSite works for HTML inline scripts', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-html-verify-'));
        fs.writeFileSync(path.join(tmpDir, 'game.html'), `<html><body>
<script>
function checkCollision(objA, objB, threshX, threshZ) { return true; }
function update() {
    var hitbox = { x: 1, z: 2 };
    if (checkCollision(p, player, hitbox.x, hitbox.z)) { return; }
}
</script>
</body></html>`);
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name": "test"}');

        const { ProjectIndex } = require('../core/project');
        const index = new ProjectIndex(tmpDir);
        index.build();

        const result = index.verify('checkCollision');
        assert.ok(result.found);
        assert.strictEqual(result.totalCalls, 1);
        assert.strictEqual(result.valid, 1, `Expected 1 valid call, got ${result.valid} valid, ${result.uncertain} uncertain`);
        assert.strictEqual(result.uncertain, 0, 'dot-access args should not be uncertain');

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('findCallers detects callers from HTML event handlers', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-html-callers-'));
        fs.writeFileSync(path.join(tmpDir, 'page.html'), `<html><body>
<button onclick="doStuff()">Go</button>
<script>
function doStuff() { return 42; }
</script>
</body></html>`);
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name": "test"}');

        const { ProjectIndex } = require('../core/project');
        const index = new ProjectIndex(tmpDir);
        index.build();

        const callers = index.findCallers('doStuff');
        assert.strictEqual(callers.length, 1);
        assert.strictEqual(callers[0].line, 2);
        assert.ok(callers[0].content.includes('onclick="doStuff()"'));

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });
});

describe('fix #542: search disclosures follow the requested file scope', () => {
    const { execute } = require('../core/execute');
    const { formatPublicJson, formatPublicText } = require('../core/output/public');
    const search = (index, options) => {
        const params = { term: 'save', in: 'src', ...options };
        const response = execute(index, 'search', params);
        assert.ok(response.ok, response.error);
        return {
            text: formatPublicText('search', response.result, params, response),
            meta: JSON.parse(formatPublicJson('search', response.result, params, response)).meta,
        };
    };

    for (const type of [undefined, 'function']) {
        it(`${type || 'literal'} search counts only tests that --include-tests would restore`, () => {
            const dir = tmp({
                'package.json': '{}',
                'src/app.js': 'export function save() {}',
                'src/app.test.js': 'function save() {}',
                'src/ignored.test.js': 'function save() {}',
                'other/app.test.js': 'function save() {}',
                'other/app.js': 'function save() {}',
                'other/app.rb': 'save()\n'.repeat(60),
                'src/app.rb': 'save()',
                'src/app.test.rb': 'save()',
                'src/ignored.rb': 'save()',
            });
            try {
                const index = idx(dir);
                for (const lines of [false, true]) {
                    const params = { type, lines, exclude: ['ignored'] };
                    const scoped = search(index, params);
                    assert.match(scoped.text, /1 test file(?:\(s\))? hidden by default/);
                    assert.deepStrictEqual(scoped.meta.unsupportedMatches.files, ['src/app.rb']);
                    assert.deepStrictEqual(scoped.meta.unsupportedMatches.sites.map(s => s.file), ['src/app.rb']);
                    const included = search(index, { ...params, includeTests: true });
                    assert.doesNotMatch(included.text, /hidden by default/);
                    assert.deepStrictEqual(included.meta.unsupportedMatches.files, ['src/app.rb', 'src/app.test.rb']);
                    const pinned = search(index, { ...params, file: 'app.js' });
                    assert.doesNotMatch(pinned.text, /hidden by default|unanalyzed/);
                    assert.strictEqual(pinned.meta.unsupportedMatches, undefined);
                    const textOnly = search(index, { ...params, file: 'src/app.rb' });
                    assert.deepStrictEqual(textOnly.meta.unsupportedMatches.files, ['src/app.rb']);
                    const noHits = search(index, { ...params, file: 'src/app.rb', term: 'missing' });
                    assert.match(noHits.text, /Only unanalyzed files/);
                    assert.strictEqual(execute(index, 'search', { term: 'save', file: 'absent.rb' }).ok, false);
                }
                // Search filters do not narrow caller accounting for a later command.
                const impact = execute(index, 'impact', { name: 'src/app.js:1:save' });
                assert.strictEqual(impact.result.account.unsupported.lines, 63);
            } finally { rm(dir); }
        });
    }

    it('counts explicit filters accurately even without tests or matches', () => {
        const dir = tmp({
            'package.json': '{}',
            'src/app.js': 'save()',
            'other/app.js': 'save()',
            'other/lib.js': 'save()',
        });
        try {
            const index = idx(dir);
            assert.doesNotMatch(search(index, {}).text, /test file/);
            assert.match(search(index, { term: 'missing', file: 'app.js' }).text,
                /Searched 1 of 3 files \(2 excluded by filters\)/);
        } finally { rm(dir); }
    });
});

describe('fix #962: adjacent inline scripts retain their own source positions', () => {
    const { getParser } = require('../languages');
    const { extractScriptBlocks, buildVirtualJSContent } = require('../languages/html');
    const project = text => buildVirtualJSContent(text, extractScriptBlocks(text, getParser('html')));

    it('keeps every block on its original row and column, ending a trailing comment in the tag gap', () => {
        const page = [
            '<div>😀</div><script>function first(){return 1}// hi</script><script>function second(){',
            'return first()}</script>🏡<script>function third(){return second()}</script>',
        ].join('\n');
        const original = page.split('\n'), script = project(page).split('\n');
        assert.strictEqual(script.length, 2);
        for (const [row, token] of [[0, 'function first'], [0, 'function second'], [1, 'first()'], [1, 'function third']]) {
            assert.strictEqual(script[row].indexOf(token), original[row].indexOf(token), token);
        }
        const dir = tmp({ 'page.html': page });
        try {
            const index = idx(dir);
            for (const [name, caller] of [['first', 'second'], ['second', 'third']]) {
                const incoming = index.context(name);
                assert.ok(incoming.meta.account.conserved);
                assert.deepStrictEqual(incoming.callers.map(r => r.callerName), [caller]);
                assert.deepStrictEqual(index.findCallees(caller).map(r => r.name), [name]);
            }
        } finally { rm(dir); }
    });

    it('does not form calls across tags or execute data and external scripts', () => {
        const page = [
            '<script>first</script>',
            '<script type="application/json">{"text":"ghost()"}</script>',
            '<script src="remote.js">external()</script>',
            '<script>(second())</script>',
        ].join('');
        const dir = tmp({ 'page.html': page });
        try {
            const index = idx(dir);
            const calls = index.getCachedCalls(path.join(dir, 'page.html'));
            assert.deepStrictEqual(calls.map(c => [c.name, c.callStart]), [['second', page.indexOf('second()')]]);
        } finally { rm(dir); }
    });

    it('retains a parse warning when a malformed region would swallow a neighbor', () => {
        for (const damaged of ['function broken(){', '/* open', 'const value = `open', 'lost(', 'first()}']) {
            const good = '<script>function kept(){return invoke()}</script>';
            const bad = '<script>' + damaged + '</script>';
            for (const page of [bad + good, good + bad]) {
                const dir = tmp({ 'page.html': page });
                try {
                    const index = idx(dir);
                    const file = path.join(dir, 'page.html');
                    assert.strictEqual(index.files.get(file).parseRecovery, true, page);
                    assert.strictEqual(index.find('kept', { exact: true }).length, 1, page);
                    assert.deepStrictEqual(index.getCachedCalls(file).map(c => c.name), ['invoke'], page);
                } finally { rm(dir); }
            }
        }
    });
});

describe('fix #983: script and handler calls respect their JavaScript scopes', () => {
    const { extractEventHandlerCalls } = require('../languages/html');
    const read = text => extractEventHandlerCalls(text, require('../languages').getParser('html'));

    it('does not confirm a same-line local as the script declaration, including escaped shadows', () => {
        for (const tag of ['<script>', '<script type="module">']) {
            for (const local of ['const ping=()=>2;', 'const p\\u0069ng=()=>2;', '']) {
                const dir = tmp({ 'index.html': tag + 'function ping(){return 1}' +
                    'function run(){' + local + 'return ping.call(null)}</script>' });
                try {
                    const index = idx(dir);
                    const context = index.context('ping', { file: 'index.html', line: 1 });
                    assert.ok(context.meta.account.conserved);
                    assert.strictEqual(context.callers.some(c => c.callerName === 'run'), !local);
                    if (local) assert.ok(context.unverifiedCallers.some(c => c.reason === 'ambiguous-binding'));
                } finally { rm(dir); }
            }
        }
    });

    it('retains recursive calls and separates a function parameter in an inline handler', () => {
        const dir = tmp({ 'index.html': [
            '<script>function ping(n){return n ? ping(n-1) : 1}</script>',
            '<button onclick="function run(ping){return ping(2)}">A</button>',
            '<button onclick="return ping(3)">B</button>',
        ].join('\n') });
        try {
            const index = idx(dir);
            const context = index.context('ping');
            assert.ok(context.meta.account.conserved);
            assert.ok(context.callers.some(c => c.line === 3));
            assert.ok(!context.callers.some(c => c.line === 2));
            assert.ok(context.unverifiedCallers.some(c => c.line === 2 && c.reason === 'ambiguous-binding'));
            assert.ok(index.findCallers('ping').some(c => c.line === 1));
        } finally { rm(dir); }
    });

    it('reads only call syntax and keeps UTF-16 positions in multiline attribute values', () => {
        const text = [
            '<button title="ping()" onclick="/* ping() */ const word=\'ping()\';',
            '  function pingLocal(){} obj.ping(); // ping()',
            "  alert('😀'); (ping)(); ping?.()\">Run</button>",
        ].join('\n');
        const line = text.split('\n')[2];
        const calls = read(text).filter(c => c.name === 'ping');
        assert.deepStrictEqual(calls.map(c => [c.line, c.column, c.uncertain]),
            [[3, line.indexOf('ping'), false], [3, line.lastIndexOf('ping'), false]]);
    });

    it('decodes handler references once and keeps encoded names and unknown entities under review', () => {
        const text = '<button onclick="ping(&quot;&#x1f34e;&quot;);&#10;p&#105;ng();ping()">Run</button>';
        const calls = read(text);
        assert.deepStrictEqual(calls.map(c => [c.name, c.line, c.column, c.uncertain]), [
            ['ping', 1, text.indexOf('ping'), false],
            ['ping', 1, text.indexOf('p&#105;'), true],
            ['ping', 1, text.lastIndexOf('ping'), false],
        ]);
        assert.ok(!read('<i onclick="p&amp;#105;ng()"></i>').some(c => c.name === 'ping'));
        for (const value of ['&unknown;', '&#0;', '&#xD800;', '&#x110000;', '&#123']) {
            const [call] = read('<i onclick="ping(\'' + value + '\')"></i>');
            assert.strictEqual(call.uncertain, true, value);
        }
        assert.strictEqual(read('<i onclick="p\\u0069ng()"></i>')[0].uncertain, true);
    });
});

describe('fix #963: a virtual HTML file does not share every script binding', () => {
    const classic = '<script>', moduleTag = '<script type="module">';
    const probe = (owner, reader, body, expected) => {
        const dir = tmp({ 'page.html': [
            owner + 'function pulse(){return 1}</script>',
            '<div>😀</div>',
            reader + body + '</script>',
        ].join('\n') });
        try {
            const index = idx(dir);
            const incoming = index.context('pulse', { file: 'page.html', line: 1 });
            const outgoing = index.context('caller');
            assert.ok(incoming.meta.account.conserved);
            assert.ok(outgoing.meta.calleeAccount.conserved);
            assert.strictEqual(incoming.callers.some(r => r.callerName === 'caller'), expected);
            assert.strictEqual(outgoing.callees.some(r => r.name === 'pulse' && r.startLine === 1), expected);
            if (!expected) {
                const inReview = incoming.unverifiedCallers.find(r => r.callerName === 'caller');
                const reviews = [inReview];
                if (body.startsWith('import ')) {
                    assert.strictEqual(outgoing.meta.calleeAccount.external.count, 1);
                } else {
                    const written = body.includes('const alias') ? 'alias' : 'pulse';
                    reviews.push(outgoing.unverifiedCallees.find(r => r.name === written));
                }
                for (const row of reviews) {
                    assert.strictEqual(row?.reason, 'ambiguous-binding');
                    assert.notStrictEqual(row.provenance.validation, 'establishes-target');
                }
                assert.strictEqual(index.findCallees('caller').some(r => r.name === 'pulse' && r.startLine === 1), false);
            }
        } finally { rm(dir); }
    };

    it('keeps global calls but reviews module-private names in both directions', () => {
        for (const reader of [classic, moduleTag]) {
            for (const call of ['return pulse()', 'const alias=pulse; return alias()', 'return [1].map(pulse)']) {
                const caller = 'function caller(){' + call + '}';
                probe(classic, reader, caller, true);
                probe(moduleTag, reader, caller, false);
            }
        }
    });
    it('does not use a global when a module binds the same name', () => {
        const caller = 'function caller(){return pulse()}';
        for (const binding of [
            'import {pulse} from "elsewhere";',
            'import {other as pulse} from "elsewhere";',
            'const p\\u0075lse=()=>2;',
        ]) probe(classic, moduleTag, binding + caller, false);
    });
    it('event handlers can read classic globals but not module-private declarations', () => {
        for (const owner of [classic, moduleTag]) {
            const dir = tmp({ 'event.html': [
                owner + 'function pulse(){}</script>',
                '<button onclick="pulse()">Go</button>',
            ].join('\n') });
            try {
                const incoming = idx(dir).context('pulse');
                assert.ok(incoming.meta.account.conserved);
                assert.strictEqual(incoming.callers.length, owner === classic ? 1 : 0);
                assert.strictEqual(incoming.unverifiedCallers.length, owner === classic ? 0 : 1);
            } finally { rm(dir); }
        }
    });
});

describe('fix #961: code-only search classifies individual HTML script and handler regions', () => {
    const { execute } = require('../core/execute');
    const page = [
        '<!-- needle -->',
        '<div data-title="needle"></div>',
        '<div>😀</div><script>const text = "needle";</script>',
        '<script>// needle</script>',
        '<script>"needle"</script><script>needle()</script>',
        '<script>needle()</script><script>"needle"</script>',
        '<script>// needle</script><script>needle()</script>',
        '<script type="module">',
        '  /* needle */',
        '  const value = `needle`;',
        '  const escaped = `${"needle"}`;',
        '  const mixed = `needle ${needle}`;',
        '</script>',
        '<SCRIPT TYPE="TEXT/JAVASCRIPT">// needle</SCRIPT>',
        '<button onclick="use(\'needle\')">Go</button>',
        '<button ONCLICK="use(\'needle\'); needle()">Go</button>',
        '<button onchange="/* needle */ return',
        '  needle()">Go</button>',
        '<input title="needle" onchange="return needle()">',
        '<script src="needle"></script>',
    ].join('\n');
    for (const regex of [false, true]) it(regex ? 'regex' : 'literal', () => {
        const dir = tmp({ 'view.html': page });
        try {
            const index = idx(dir);
            const params = { term: regex ? 'n[e]+dle' : 'needle', regex, codeOnly: true };
            const response = execute(index, 'search', params);
            assert.deepStrictEqual(response.result[0].matches.map(m => m.line), [5, 6, 7, 12, 16, 18, 19]);
            const limited = execute(index, 'search', { ...params, limit: 2, context: 1 }).result;
            assert.strictEqual(limited.meta.totalMatches, 7);
            assert.deepStrictEqual(limited[0].matches[0].before, ['<script>// needle</script>']);
            assert.strictEqual(execute(index, 'search', { ...params, codeOnly: false }).result.meta.totalMatches, 18);
        } finally { rm(dir); }
    });

    it('does not use a recovered or inapplicable JavaScript parse to suppress a hit', () => {
        const dir = tmp({ 'view.htm': [
            '<script src="remote.js">// needle</script>',
            '<script type="application/json">{"key":"needle"}</script>',
            '<button onclick="use(&quot;needle&quot;)">Go</button>',
            '<script>function broken( { /* needle */</script>',
        ].join('\n') });
        try {
            const result = execute(idx(dir), 'search', { term: 'needle', codeOnly: true }).result;
            assert.deepStrictEqual(result[0].matches.map(m => m.line), [1, 2, 3, 4]);
        } finally { rm(dir); }
    });
});

describe('fix #960: code-only search distinguishes interpolation expressions from format text', () => {
    const { execute } = require('../core/execute');
    const js = [
        'const text = `needle`;',
        'const value = `${needle}`;',
        'const nested = `${"needle"}`;',
        'const mixed = "needle" + needle;',
    ];
    const cases = [
        ['cs', [
            'class A { string Run(string needle) {',
            'const int width = 8;',
            'var a = @"needle";',
            'var b = $"needle";',
            'var c = $@"needle {42}";',
            'var d = @$"{needle}";',
            'var e = $"""{42:needle}""";',
            'var f = $$"""{needle}""";',
            'var g = $$"""{{needle}}""";',
            'var h = $"{42,width:needle}{needle}";',
            'var i = $"{"needle"}";',
            'var j = $"{ /* needle */ 0}";',
            'return $"😀 {needle}";',
            '}}',
        ], [1, 6, 9, 10, 13]],
        ['py', [
            'def run(needle):',
            '    a = f"needle {42}"',
            '    b = f"{42:needle}"',
            '    c = f"{42:{needle}}"',
            '    d = f"{42:{42:needle}}"',
            '    e = f"{42:{\'needle\'}}"',
            '    f = f"{{needle}}"',
            '    return f"{42:needle}{needle!r}"',
        ], [1, 4, 8]],
        ['java', [
            'class A { String run(String needle) {',
            'String text = STR."needle";',
            'String nested = STR."\\{"needle"}";',
            'String block = STR."""',
            'needle',
            '\\{needle}',
            '""";',
            'return STR."\\{needle}";',
            '}}',
        ], [1, 6, 8]],
        ...['js', 'ts', 'tsx'].map(ext => [ext, js, [2, 4]]),
    ];
    for (const [ext, rows, expected] of cases) it(ext + ' checks every hit on a matching line', () => {
        const dir = tmp({ ['input.' + ext]: rows.join('\n') });
        try {
            const index = idx(dir);
            for (const regex of [false, true]) {
                const params = { term: regex ? 'n[e]+dle' : 'needle', regex, codeOnly: true };
                const result = execute(index, 'search', params).result;
                assert.deepStrictEqual(result[0].matches.map(m => m.line), expected);
                const limited = execute(index, 'search', { ...params, limit: 1 }).result;
                assert.strictEqual(limited.meta.totalMatches, expected.length);
                assert.strictEqual(limited.meta.truncatedMatches, expected.length - 1);
                assert.strictEqual(limited[0].matches[0].line, expected[0]);
            }
        } finally { rm(dir); }
    });
});

describe('fix #769: text search retains only the requested rows and their context', () => {
    const { execute } = require('../core/execute');
    const files = {
        'c.js': 'needle();',
        'b.js': 'needle();\nother();\nneedle();',
        'a.js': '// needle\n"needle"; needle(); needle();\nconst text = "needle";',
        'hidden.test.js': 'needle();',
    };

    it('counts hidden matching files and preserves the exact prefix in all text modes', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            for (const regex of [false, true]) {
                for (const codeOnly of [false, true]) {
                    const params = { term: regex ? 'n[e]+dle' : 'needle', regex, codeOnly, context: 2 };
                    const all = execute(index, 'search', { ...params, lines: true }).result;
                    const limited = execute(index, 'search', { ...params, top: 2, limit: 3 }).result;
                    const rows = result => result.flatMap(({ file, matches }) => matches.map(m => ({ file, ...m })));
                    const total = codeOnly ? 4 : 6;
                    assert.strictEqual(rows(all).length, total);
                    assert.deepStrictEqual(rows(limited), rows(all).slice(0, 2));
                    assert.deepStrictEqual(rows(limited).map(m => [m.file, m.line]), codeOnly
                        ? [['a.js', 2], ['b.js', 1]] : [['a.js', 1], ['a.js', 2]]);
                    assert.strictEqual(limited.meta.totalMatches, total);
                    assert.strictEqual(limited.meta.totalMatchedFiles, 3);
                    assert.strictEqual(limited.meta.hiddenTestFiles, 1);
                    assert.strictEqual(limited.meta.shownMatches, 2);
                    assert.strictEqual(limited.meta.truncatedMatches, total - 2);
                    const mixed = rows(limited).find(m => m.line === 2);
                    assert.deepStrictEqual(mixed.before, ['// needle']);
                    assert.deepStrictEqual(mixed.after, ['const text = "needle";']);
                }
            }
        } finally { rm(dir); }
    });

    it('does not read context windows for omitted matches', () => {
        const dir = tmp({ 'dense.js': 'needle();\n'.repeat(100) });
        try {
            const index = idx(dir);
            // Count source line reads, independent of host timing. Every line
            // must still be searched once to give an exact total.
            const lines = Array(100).fill('needle();');
            let reads = 0;
            const observed = new Proxy(lines, {
                get(target, key) {
                    if (typeof key === 'string' && Number.isInteger(Number(key))) reads++;
                    return target[key];
                },
            });
            index._readFile = () => ({ split: () => observed });
            const result = index.search('needle', { top: 1, context: 10 });
            assert.strictEqual(result.meta.totalMatches, 100);
            assert.strictEqual(result[0].matches[0].after.length, 10);
            assert.ok(reads <= lines.length + 11, `read ${reads} lines for one visible match`);
        } finally { rm(dir); }
    });

    it('stops at the first eligible match even with zero-width tests and earlier strings', () => {
        const { getParser } = require('../languages');
        const { findMatchesWithASTFilter } = require('../languages/utils');
        const content = '"needle"; needle(); needle();\n// needle';
        const matches = findMatchesWithASTFilter(content, '(?=needle)', getParser('javascript'), { codeOnly: true });
        assert.deepStrictEqual(matches, [{ line: 1, content: content.split('\n')[0], column: 10 }]);
    });

    it('discards partial rows and counts when the AST visitor fails mid-file', t => {
        const dir = tmp({ 'app.js': 'needle();\nneedle();' });
        try {
            const index = idx(dir);
            t.mock.method(require('../languages/utils'), 'findMatchesWithASTFilter', (content, term, parser, options) => {
                options.onMatch(1, 0);
                throw new Error('partial traversal');
            });
            const result = index.search('needle', { codeOnly: true, top: 2 });
            assert.strictEqual(result.meta.totalMatches, 2);
            assert.deepStrictEqual(result[0].matches.map(match => match.line), [1, 2]);
        } finally { rm(dir); }
    });
});

describe('fix #544: structural call search respects the requested case', () => {
    it('matches every spelling across files and languages, filtering each call once', () => {
        const { execute } = require('../core/execute');
        const dir = tmp({
            'go.mod': 'module example.com/shop\n',
            'client/bridge.rb': 'Checkout(0)\ncheckoutExtra(1)\n',
            'cart/order.go': 'package cart\nfunc Checkout(n int) int { return n }\nfunc Total() int { return Checkout(0) }',
            'cart/order_test.go': 'package cart\nfunc TestCheckout() { Checkout(1) }',
            'client/app.py': 'def pay():\n    checkout(2)\n    Checkout(3)\n    checkoutExtra(4)\n',
        });
        try {
            const index = idx(dir);
            const calls = (term, options = {}) => {
                const response = execute(index, 'search', { term, type: 'call', ...options });
                assert.ok(response.ok, response.error);
                return response.result.results.map(row => `${row.file}:${row.line}:${row.name}`);
            };
            const textOnly = options => execute(index, 'search', { term: 'checkout', ...options }).result.unsupportedMatches;
            assert.strictEqual(textOnly({}).lines, 2);
            assert.strictEqual(textOnly({ caseSensitive: true }).lines, 1);
            assert.strictEqual(textOnly({ type: 'call' }).lines, 1);
            assert.strictEqual(textOnly({ type: 'call', caseSensitive: true }), undefined);
            const go = 'cart/order.go:3:Checkout';
            const lower = 'client/app.py:2:checkout';
            const upper = 'client/app.py:3:Checkout';
            for (const term of ['checkout', 'Checkout', 'CHECKOUT', 'checkou?']) {
                assert.deepStrictEqual(calls(term), [go, lower, upper]);
                assert.deepStrictEqual(calls(term, { in: 'cart' }), [go]);
            }
            assert.deepStrictEqual(calls('CHECK*'), [go, lower, upper, 'client/app.py:4:checkoutExtra']);
            assert.deepStrictEqual(calls('checkout', { caseSensitive: true }), [lower]);
            assert.deepStrictEqual(calls('Checkout', { caseSensitive: true }), [go, upper]);
            assert.deepStrictEqual(calls('CHECKOUT', { caseSensitive: true }), []);
            assert.deepStrictEqual(calls('checkout', { file: 'order', includeTests: true }),
                [go, 'cart/order_test.go:2:Checkout']);
        } finally { rm(dir); }
    });
});

describe('Feature: search with exclude and in filters', () => {
    it('search --exclude filters out matching files', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-search-excl-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'app.js'), 'const x = "hello world";\n');
            fs.mkdirSync(path.join(tmpDir, 'test'));
            fs.writeFileSync(path.join(tmpDir, 'test', 'app.test.js'), 'const y = "hello world";\n');
            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            // Without exclude: both files
            const all = index.search('hello');
            assert.strictEqual(all.length, 2, 'Should find in both files');

            // With exclude=test: only app.js
            const filtered = index.search('hello', { exclude: ['test'] });
            assert.strictEqual(filtered.length, 1, 'Should find in 1 file after exclude');
            assert.ok(filtered[0].file.includes('app.js'), 'Should be app.js');
        } finally {
            fs.rmSync(tmpDir, { recursive: true });
        }
    });

    it('search --in filters to matching directory', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-search-in-'));
        try {
            fs.mkdirSync(path.join(tmpDir, 'src'));
            fs.mkdirSync(path.join(tmpDir, 'lib'));
            fs.writeFileSync(path.join(tmpDir, 'src', 'a.js'), 'const x = "target";\n');
            fs.writeFileSync(path.join(tmpDir, 'lib', 'b.js'), 'const y = "target";\n');
            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const filtered = index.search('target', { in: 'src' });
            assert.strictEqual(filtered.length, 1, 'Should find in 1 file with --in');
            assert.ok(filtered[0].file.includes('src'), 'Should be in src/');
        } finally {
            fs.rmSync(tmpDir, { recursive: true });
        }
    });
});

describe('Feature: bulk fn extraction (comma-separated)', () => {
    it('extracts multiple functions from project index', () => {
        const dir = tmp({
            'package.json': '{}',
            'lib.js': [
                'function escapeRegExp(value) { return value; }',
                'function toolResult(value) { return value; }',
                'module.exports = { escapeRegExp, toolResult };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            // extractFunction is file-level; bulk is CLI/MCP level. Verify
            // that each comma-split name resolves against the same index.
            const names = 'escapeRegExp,toolResult';
            const fnNames = names.split(',').map(n => n.trim());
            for (const fnName of fnNames) {
                const matches = index.find(fnName).filter(m =>
                    m.type === 'function' || m.params !== undefined);
                assert.ok(matches.length > 0, `Should find function "${fnName}"`);
            }
        } finally {
            rm(dir);
        }
    });
});


describe('Feature: find with glob patterns', () => {
    it('finds functions matching glob pattern with *', () => {
        const dir = tmp({
            'package.json': '{}',
            'formatters.js': [
                'function formatOneJson() {}',
                'function formatTwoJson() {}',
                'function formatThreeJson() {}',
                'function formatFourJson() {}',
                'function formatFiveJson() {}',
                'function formatSixJson() {}',
                'function formatText() {}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const results = index.find('format*Json');
            assert.strictEqual(results.length, 6);
            for (const r of results) {
                assert.ok(r.name.startsWith('format') && r.name.endsWith('Json'),
                    `${r.name} should match format*Json`);
            }
        } finally {
            rm(dir);
        }
    });

    it('finds functions matching glob pattern with ?', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-glob-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'a.js'), `
function getData() { return 1; }
function getDate() { return 2; }
function getNode() { return 3; }
`);
            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const results = index.find('getDat?');
            assert.strictEqual(results.length, 2, 'Should find getData and getDate');
            const names = results.map(r => r.name).sort();
            assert.deepStrictEqual(names, ['getData', 'getDate']);
        } finally {
            fs.rmSync(tmpDir, { recursive: true });
        }
    });

    it('glob pattern does not activate with --exact', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-glob-exact-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'a.js'), `
function getData() { return 1; }
function getDate() { return 2; }
`);
            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const results = index.find('getDat*', { exact: true });
            assert.strictEqual(results.length, 0, 'Glob should not activate with --exact');
        } finally {
            fs.rmSync(tmpDir, { recursive: true });
        }
    });
});

// ============================================================================
// Feature: search --regex flag
// ============================================================================


describe('Feature: search --regex flag', () => {
    function makeRegexTestIndex() {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-search-regex-'));
        fs.writeFileSync(path.join(dir, 'app.js'), `
function processData(x) {
    const count = 42;
    const total = 100;
    const ratio = 3.14;
    return x + count;
}
function handleRequest(req) {
    const id = req.params.id;
    return id;
}
function handleResponse(res) {
    return res.status(200);
}
`);
        fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"test"}');
        const idx = new ProjectIndex(dir);
        idx.build('**/*.js', { quiet: true });
        return { dir, idx };
    }

    it('regex mode matches digit patterns', () => {
        const { dir, idx } = makeRegexTestIndex();
        try {
            const results = idx.search('\\d+', { regex: true });
            const matches = results.reduce((sum, r) => sum + r.matches.length, 0);
            assert.ok(matches >= 3, `Should find lines with numbers (found ${matches})`);
        } finally {
            fs.rmSync(dir, { recursive: true });
        }
    });

    it('regex mode matches alternation patterns', () => {
        const { dir, idx } = makeRegexTestIndex();
        try {
            const results = idx.search('handleRequest|handleResponse', { regex: true });
            const matches = results.reduce((sum, r) => sum + r.matches.length, 0);
            assert.ok(matches >= 2, `Should find both handle functions (found ${matches})`);
        } finally {
            fs.rmSync(dir, { recursive: true });
        }
    });

    it('regex mode matches word boundary patterns', () => {
        const { dir, idx } = makeRegexTestIndex();
        try {
            const results = idx.search('\\bcount\\b', { regex: true });
            const matches = results.reduce((sum, r) => sum + r.matches.length, 0);
            assert.ok(matches >= 1, `Should find "count" as whole word (found ${matches})`);
        } finally {
            fs.rmSync(dir, { recursive: true });
        }
    });

    it('regex mode matches character class patterns', () => {
        const { dir, idx } = makeRegexTestIndex();
        try {
            const results = idx.search('handle[A-Z]\\w+', { regex: true });
            const matches = results.reduce((sum, r) => sum + r.matches.length, 0);
            assert.ok(matches >= 2, `Should find handle* functions (found ${matches})`);
        } finally {
            fs.rmSync(dir, { recursive: true });
        }
    });

    it('plain text mode (regex=false) escapes regex special chars', () => {
        const { dir, idx } = makeRegexTestIndex();
        try {
            const results = idx.search('x + count', { regex: false });
            const matches = results.reduce((sum, r) => sum + r.matches.length, 0);
            assert.ok(matches >= 1, 'Should find literal "x + count"');
        } finally {
            fs.rmSync(dir, { recursive: true });
        }
    });

    it('invalid regex punctuation is safe in default literal mode', () => {
        const { dir, idx } = makeRegexTestIndex();
        try {
            const results = idx.search('process(');
            assert.ok(Array.isArray(results), 'Should return results array, not throw');
            assert.strictEqual(results.meta.mode, 'literal');
        } finally {
            fs.rmSync(dir, { recursive: true });
        }
    });

    it('literal mode is default — regex syntax requires the flag', () => {
        const { dir, idx } = makeRegexTestIndex();
        try {
            // Backslashes are literal without explicit regex:true.
            const results = idx.search('handle\\w+');
            const matches = results.reduce((sum, r) => sum + r.matches.length, 0);
            assert.strictEqual(matches, 0,
                `Should not interpret regex syntax by default (found ${matches})`);
        } finally {
            fs.rmSync(dir, { recursive: true });
        }
    });

    it('invalid explicit regex fails instead of changing search semantics', () => {
        const { dir, idx } = makeRegexTestIndex();
        try {
            assert.doesNotThrow(() => idx.search('[invalid'));
            assert.throws(
                () => idx.search('[invalid', { regex: true }),
                /Invalid regular expression "\[invalid"/,
            );
        } finally {
            fs.rmSync(dir, { recursive: true });
        }
    });

    it('valid regex reports regex mode', () => {
        const { dir, idx } = makeRegexTestIndex();
        try {
            const results = idx.search('\\d+', { regex: true });
            assert.ok(results.meta, 'Results should have meta');
            assert.strictEqual(results.meta.mode, 'regex');
        } finally {
            fs.rmSync(dir, { recursive: true });
        }
    });

    it('regex mode works with case-sensitive flag', () => {
        const { dir, idx } = makeRegexTestIndex();
        try {
            const insensitive = idx.search('PROCESSDATA', { regex: true });
            const sensitive = idx.search('PROCESSDATA', { regex: true, caseSensitive: true });
            const insensitiveCount = insensitive.reduce((sum, r) => sum + r.matches.length, 0);
            const sensitiveCount = sensitive.reduce((sum, r) => sum + r.matches.length, 0);
            assert.ok(insensitiveCount > sensitiveCount,
                `Case-insensitive regex (${insensitiveCount}) should find more than case-sensitive (${sensitiveCount})`);
        } finally {
            fs.rmSync(dir, { recursive: true });
        }
    });

    it('regex mode works with codeOnly flag', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-regex-code-'));
        try {
            fs.writeFileSync(path.join(dir, 'test.js'), `
// Comment with number 42
const x = 42;
/* block with 100 */
const y = 100;
`);
            fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"test"}');
            const idx = new ProjectIndex(dir);
            idx.build('**/*.js', { quiet: true });

            const all = idx.search('\\d+', { regex: true });
            const codeOnly = idx.search('\\d+', { regex: true, codeOnly: true });
            const allCount = all.reduce((sum, r) => sum + r.matches.length, 0);
            const codeCount = codeOnly.reduce((sum, r) => sum + r.matches.length, 0);
            assert.ok(allCount > codeCount,
                `All matches (${allCount}) should be more than code-only (${codeCount})`);
        } finally {
            fs.rmSync(dir, { recursive: true });
        }
    });
});

// ============================================================================
// Feature: per-function line count stats
// ============================================================================


describe('Feature: stats --functions', () => {
    it('getStats returns functions sorted by line count', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-stats-fn-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'app.js'), `
function shortFn() {
    return 1;
}
function longFn(a, b, c) {
    const x = a + b;
    const y = b + c;
    const z = x + y;
    if (z > 10) {
        console.log('big');
    } else {
        console.log('small');
    }
    return z;
}
function mediumFn(x) {
    const result = x * 2;
    return result;
}
`);
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            // Without --functions: no functions array
            const statsBasic = index.getStats();
            assert.strictEqual(statsBasic.functions, undefined, 'Should not include functions by default');

            // With --functions: sorted by line count
            const stats = index.getStats({ functions: true });
            assert.ok(stats.functions, 'Should include functions array');
            assert.ok(stats.functions.length >= 3, `Should have at least 3 functions (found ${stats.functions.length})`);

            // Verify sorted descending by line count
            for (let i = 1; i < stats.functions.length; i++) {
                assert.ok(stats.functions[i - 1].lines >= stats.functions[i].lines,
                    `Functions should be sorted by line count desc: ${stats.functions[i - 1].name}(${stats.functions[i - 1].lines}) >= ${stats.functions[i].name}(${stats.functions[i].lines})`);
            }

            // longFn should be first (most lines)
            assert.strictEqual(stats.functions[0].name, 'longFn', 'Longest function should be first');
        } finally {
            fs.rmSync(tmpDir, { recursive: true });
        }
    });

    it('formatStats shows function listing when present', () => {
        const output = require('../core/output');
        const stats = {
            root: '/test',
            files: 2,
            symbols: 5,
            buildTime: 100,
            byLanguage: { javascript: { files: 2, lines: 50, symbols: 5 } },
            byType: { function: 3 },
            functions: [
                { name: 'longFn', file: 'app.js', startLine: 5, lines: 20 },
                { name: 'mediumFn', file: 'app.js', startLine: 25, lines: 10 },
                { name: 'shortFn', file: 'app.js', startLine: 35, lines: 3 }
            ]
        };
        const formatted = output.formatStats(stats);
        assert.ok(formatted.includes('Functions by line count'), 'Should have functions header');
        assert.ok(formatted.includes('longFn'), 'Should list longFn');
        assert.ok(formatted.includes('20 lines'), 'Should show line count');
    });
});

describe('Feature: stats --hot (top callers)', () => {
    it('getStats returns top N functions by call count when hot:true', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': `
function popular() { return 1; }
function moderate() { return 2; }
function lonely() { return 3; }
module.exports = { popular, moderate, lonely };
`,
            'a.js': `
const { popular, moderate } = require('./lib');
function callsAll() {
  popular();
  popular();
  moderate();
}
`,
            'b.js': `
const { popular } = require('./lib');
function more() {
  popular();
  popular();
}
`
        });
        try {
            const index = idx(dir);
            const stats = index.getStats({ hot: true, top: 5 });
            assert.ok(stats.hot, 'should include hot list');
            assert.ok(Array.isArray(stats.hot.items), 'hot.items should be an array');
            assert.ok(stats.hot.items.length > 0, 'should find called functions');
            // popular is called 4 times → must be first
            assert.strictEqual(stats.hot.items[0].name, 'popular',
                `expected 'popular' first, got ${stats.hot.items[0].name}`);
            assert.ok(stats.hot.items[0].callCount >= 4,
                `expected ≥4 calls for popular, got ${stats.hot.items[0].callCount}`);
            // hot list must be sorted by callCount desc
            for (let i = 1; i < stats.hot.items.length; i++) {
                assert.ok(stats.hot.items[i - 1].callCount >= stats.hot.items[i].callCount,
                    `hot list must be sorted desc by callCount`);
            }
            // lonely (zero calls) must be excluded from hot list
            assert.ok(!stats.hot.items.some(it => it.name === 'lonely'),
                'lonely (uncalled) should not appear in hot list');
        } finally {
            rm(dir);
        }
    });

    it('getStats hot list respects --top limit', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': `
function a() {} function b() {} function c() {} function d() {} function e() {}
module.exports = { a, b, c, d, e };
`,
            'main.js': `
const { a, b, c, d, e } = require('./lib');
a(); a(); a();
b(); b();
c(); c();
d();
e();
`
        });
        try {
            const index = idx(dir);
            const stats = index.getStats({ hot: true, top: 2 });
            assert.strictEqual(stats.hot.items.length, 2, 'should return top 2 only');
            assert.strictEqual(stats.hot.top, 2);
            assert.ok(stats.hot.total >= 5, `total should reflect all called functions, got ${stats.hot.total}`);
        } finally {
            rm(dir);
        }
    });

    it('getStats default top=10 when not specified', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': `function only() {}\nmodule.exports = { only };`,
            'main.js': `const { only } = require('./lib'); only();`
        });
        try {
            const index = idx(dir);
            const stats = index.getStats({ hot: true });
            assert.strictEqual(stats.hot.top, 10, 'default top should be 10');
        } finally {
            rm(dir);
        }
    });

    it('hot list is deterministic across runs (stable ordering)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            // Two functions with the same name in different files
            'a.js': `function shared() { return 'a'; }\nshared();\nmodule.exports = { shared };`,
            'b.js': `function shared() { return 'b'; }\nshared();\nmodule.exports = { shared };`
        });
        try {
            const index1 = idx(dir);
            const stats1 = index1.getStats({ hot: true, top: 5 });
            const index2 = idx(dir);
            const stats2 = index2.getStats({ hot: true, top: 5 });
            // MEDIUM-6: same-named definitions across files now aggregate to
            // a single hot row with a `locations` list. Stability check uses
            // the row's primary file:startLine plus its location signatures.
            const sig = (s) => s.hot.items.map(i =>
                `${i.name}:${i.file}:${i.startLine}|locs=${(i.locations || []).map(l => `${l.file}:${l.startLine}`).join(',')}`
            );
            assert.deepStrictEqual(sig(stats1), sig(stats2),
                'hot list ordering must be stable across builds');
        } finally {
            rm(dir);
        }
    });

    // Same-named functions must be pinned independently; an uncalled sibling
    // never inherits the active definition's count.
    it('hot list attributes same-named definitions independently', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': "function shared() { return 'a'; }\nmodule.exports = { shared };",
            'b.js': "function shared() { return 'b'; }\nmodule.exports = { shared };",
            'main.js': "const a = require('./a'); const b = require('./b');\na.shared(); a.shared(); a.shared();\n",
        });
        try {
            const index = idx(dir);
            const stats = index.getStats({ hot: true, top: 5 });
            const sharedItems = stats.hot.items.filter(i => i.name === 'shared');
            assert.strictEqual(sharedItems.length, 1,
                `expected exactly one row for 'shared', got ${sharedItems.length}`);
            const row = sharedItems[0];
            assert.strictEqual(row.file, 'a.js');
            assert.strictEqual(row.callCount, 3);
            assert.strictEqual(row.locations, undefined,
                'the uncalled b.js definition must not be folded into this handle');
        } finally { rm(dir); }
    });

    // MEDIUM-7: invalid --top values must be caught at the execute layer.
    it('execute(stats, top:"abc") rejects with helpful error', () => {
        const { execute } = require('../core/execute');
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function f() {}\nf();',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'stats', { hot: true, top: 'abc' });
            assert.strictEqual(r.ok, false);
            assert.match(r.error, /--top/);
        } finally { rm(dir); }
    });

    // BUG-2: --top=0 was previously accepted as "empty list", but rendered as
    // misleading text ("top 0 of 718 called: (no inbound calls detected)") that
    // implied no calls existed in the project. Reject 0 and negative values
    // as invalid input — they're never sensible for "show top N functions".
    it('execute(stats, top:0) rejects zero with helpful error', () => {
        const { execute } = require('../core/execute');
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function f() {}\nf(); f();',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'stats', { hot: true, top: 0 });
            assert.strictEqual(r.ok, false, `expected error, got ok: ${JSON.stringify(r)}`);
            assert.match(r.error, /--top/);
            assert.match(r.error, /positive/i);
        } finally { rm(dir); }
    });

    it('execute(stats, top:-1) rejects negative input with helpful error', () => {
        const { execute } = require('../core/execute');
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function f() {}\nf();',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'stats', { hot: true, top: -1 });
            assert.strictEqual(r.ok, false, `expected error, got ok: ${JSON.stringify(r)}`);
            assert.match(r.error, /--top/);
            assert.match(r.error, /positive/i);
        } finally { rm(dir); }
    });

    it('execute(stats, top:99999) caps at 10000 with note', () => {
        const { execute } = require('../core/execute');
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function f() {}\nf();',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'stats', { hot: true, top: 99999 });
            assert.strictEqual(r.ok, true);
            assert.ok(r.note && /10000/.test(r.note),
                `expected cap note, got: ${r.note}`);
        } finally { rm(dir); }
    });

    it('formatStats renders hot section', () => {
        const output = require('../core/output');
        const stats = {
            root: '/test',
            files: 1,
            symbols: 2,
            buildTime: 5,
            byLanguage: { javascript: { files: 1, lines: 10, symbols: 2 } },
            byType: { function: 2 },
            hot: {
                top: 10,
                total: 2,
                items: [
                    { name: 'foo', file: 'a.js', startLine: 1, endLine: 3, callCount: 5 },
                    { name: 'bar', file: 'b.js', startLine: 1, endLine: 3, callCount: 2 },
                ]
            }
        };
        const formatted = output.formatStats(stats);
        assert.ok(formatted.includes('Hottest functions'), 'should have hot section header');
        assert.ok(formatted.includes('foo'), 'should list foo');
        assert.ok(formatted.includes('5 calls'), 'should show call counts');
    });
});

describe('fix #776: example scoring and source reuse', () => {
    it('scores all eligible lines but copies excerpts only for returned examples', () => {
        const lines = [
            'export function target(v) { return v; }',
            ...Array.from({ length: 18 }, (_, i) => `target(${i});`),
            '// documented',
            'target(42);',
            'target("after");',
        ];
        const dir = tmp({ 'api.js': lines.join('\n') });
        try {
            const index = idx(dir);
            // Count excerpt work independently of caller discovery.
            const callers = index.findCallers('target', { collectAccount: true });
            index.findCallers = () => callers;
            let slices = 0;
            const source = [...lines];
            source.slice = (...bounds) => { slices++; return lines.slice(...bounds); };
            index._getFileLines = () => source;
            for (const diverse of [false, true]) {
                slices = 0;
                const result = index.example('target', { diverse, top: 1 });
                assert.strictEqual(result.totalCalls, 20);
                assert.strictEqual(result.best.line, 21);
                assert.ok(result.best.reasons.includes('documented'));
                assert.deepStrictEqual(result.best.before, lines.slice(15, 20));
                assert.deepStrictEqual(result.best.after, ['target("after");']);
                assert.ok(slices > 0 && slices <= (diverse ? 4 : 2), `unexpected excerpt reads: ${slices}`);
                if (diverse) {
                    assert.strictEqual(result.totalClusters, 2);
                    assert.strictEqual(result.clusters[0].count, 19);
                    assert.strictEqual(result.clusters[0].representative.line, 21);
                }
            }
        } finally { rm(dir); }
    });

    it('refreshes argument shapes, scores and excerpts together on rebuild', () => {
        const dir = tmp({ 'api.js': 'function target(v) { return v; }\n// before\ntarget("old");\n' });
        try {
            const index = idx(dir);
            const before = index.example('target', { diverse: true });
            assert.strictEqual(before.clusters[0].shapeKey, '1:string_literal');
            assert.ok(before.best.reasons.includes('documented'));
            fs.writeFileSync(path.join(dir, 'api.js'),
                'function target(v) { return v; }\nconst changed = true;\ntarget(2468);\n');
            index.build(null, { quiet: true });
            const after = index.example('target', { diverse: true });
            assert.strictEqual(after.clusters[0].shapeKey, '1:number_literal');
            assert.deepStrictEqual(after.clusters[0].representative._argTexts, ['2468']);
            assert.ok(!after.best.reasons.includes('documented'));
            assert.strictEqual(after.best.before.at(-1), 'const changed = true;');
        } finally { rm(dir); }
    });

    it('uses the supplied source view even without operation caches', () => {
        const { analyzeCallSiteAST, analyzeCallShape } = require('../core/verify');
        const source = {
            languageOf: () => 'javascript',
            _readFile: () => '// supplied\ntarget("staged");',
        };
        assert.ok(analyzeCallSiteAST(source, '/api.js', 2, 'target').hasComment);
        assert.deepStrictEqual(analyzeCallShape(source, '/api.js', 2, 'target').argTexts, ['"staged"']);
    });
});

describe('Feature: example --diverse (cluster by shape)', () => {
    it('returns clusters for distinct argument shapes', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': `function send(url, body) { return body; }\nmodule.exports = { send };`,
            'main.js': `
const { send } = require('./lib');
send("https://api.example.com", { foo: 1 });
send("https://api.example.com", { foo: 2 });
send(loadUrl(), userBody);
send(\`\${HOST}/api\`, JSON.stringify({}));
`
        });
        try {
            const index = idx(dir);
            const result = index.example('send', { diverse: true, top: 5 });
            assert.ok(result, 'should return result');
            assert.ok(Array.isArray(result.clusters), 'should include clusters array');
            assert.ok(result.clusters.length >= 2,
                `expected ≥2 distinct clusters, got ${result.clusters.length}`);
            // Each cluster has a representative
            for (const c of result.clusters) {
                assert.ok(c.representative, 'every cluster has a representative');
                assert.ok(c.shapeKey, 'every cluster has a shapeKey');
                assert.ok(c.count >= 1, 'cluster count >= 1');
            }
            // Largest cluster should be the (string, object) pair (count=2)
            assert.ok(result.clusters[0].count >= result.clusters[1].count,
                'clusters sorted by count descending');
        } finally {
            rm(dir);
        }
    });

    it('without --diverse returns single best (existing behavior)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': `function ping() { return 1; }\nmodule.exports = { ping };`,
            'main.js': `const { ping } = require('./lib'); ping(); ping();`
        });
        try {
            const index = idx(dir);
            const result = index.example('ping');
            assert.ok(result, 'should return result');
            assert.ok(result.best, 'should have best');
            assert.ok(!result.clusters, 'should NOT include clusters when diverse=false');
        } finally {
            rm(dir);
        }
    });

    // MEDIUM-8: when only test-file callers exist, default `example` returns
    // null + a count of excluded usages so the user knows --include-tests
    // would surface them.
    it('example signals excluded test-file callers when no production callers exist', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': "function tmp(opts) { return opts; }\nmodule.exports = { tmp };",
            'test/lib.test.js': "const { tmp } = require('../lib');\ntmp({foo:1});\ntmp({foo:2});\n",
        });
        try {
            const index = idx(dir);
            const result = index.example('tmp');
            // No examples in production code, but tests exist.
            assert.ok(result, 'should return a result with excluded count');
            assert.strictEqual(result.best, null);
            assert.ok(result.excludedTestCalls >= 1,
                `expected excludedTestCalls > 0, got ${JSON.stringify(result)}`);
        } finally { rm(dir); }
    });

    it('example with includeTests:true returns test-file usages', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': "function tmp(opts) { return opts; }\nmodule.exports = { tmp };",
            'test/lib.test.js': "const { tmp } = require('../lib');\ntmp({foo:1});\n",
        });
        try {
            const index = idx(dir);
            const result = index.example('tmp', { includeTests: true });
            assert.ok(result && result.best,
                `expected an example with includeTests, got ${JSON.stringify(result)}`);
        } finally { rm(dir); }
    });

    it('example selects a package-scope receiver resolved from its constructor flow', () => {
        const dir = tmp({
            'go.mod': 'module example.com/example\n\ngo 1.22\n',
            'viper.go': [
                'package example',
                'type Viper struct{}',
                'var v = New()',
                'func New() *Viper { return &Viper{} }',
                'func ConfigFileUsed() string { return v.ConfigFileUsed() }',
                'func (v *Viper) ConfigFileUsed() string { return "config" }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = index.example('ConfigFileUsed', {
                file: 'viper.go',
                className: 'Viper',
                includeTests: true,
            });
            assert.ok(result?.best,
                `expected a confirmed package-scope example: ${JSON.stringify(result)}`);
            assert.strictEqual(result.best.line, 5);
            assert.strictEqual(result.confirmedCalls, 1);
            assert.strictEqual(result.unverifiedCalls, 0);
        } finally { rm(dir); }
    });

    it('execute(example) with only test callers surfaces the excluded count once', () => {
        // fix #237: the handler note duplicated the formatter body — the
        // excluded-test-usages message now lives in the body (text + JSON)
        // and the handler returns no note.
        const { execute } = require('../core/execute');
        const output = require('../core/output');
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': "function tmp(opts) { return opts; }\nmodule.exports = { tmp };",
            'test/lib.test.js': "const { tmp } = require('../lib');\ntmp({foo:1});\n",
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'example', { name: 'tmp' });
            assert.ok(r.ok, 'execute should succeed');
            assert.strictEqual(r.note, undefined, 'no handler note — the body carries the message');
            const text = output.formatExample(r.result, 'tmp');
            assert.match(text, /test-file/, `body mentions the excluded test usage: ${text}`);
            const json = JSON.parse(output.formatExampleJson(r.result, 'tmp'));
            assert.strictEqual(json.excludedTestCalls, 1, 'JSON carries the excluded count');
        } finally { rm(dir); }
    });

    it('--top limits the number of clusters returned', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': `function f(...a) { return a; }\nmodule.exports = { f };`,
            'main.js': `
const { f } = require('./lib');
f(1);
f("x");
f([1,2]);
f({a:1});
f(getThing());
`
        });
        try {
            const index = idx(dir);
            const result = index.example('f', { diverse: true, top: 2 });
            assert.ok(result.clusters.length <= 2,
                `top=2 should cap clusters at 2, got ${result.clusters.length}`);
            assert.ok(result.totalClusters >= result.clusters.length,
                'totalClusters reflects all distinct shapes');
        } finally {
            rm(dir);
        }
    });

    it('formatExample shows cluster blocks when diverse=true', () => {
        const out = require('../core/output');
        const result = {
            best: {
                relativePath: 'a.js', file: 'a.js', line: 5,
                content: 'send("x", {})', score: 12, reasons: ['standalone'],
                before: [], after: [],
            },
            totalCalls: 3,
            totalClusters: 2,
            clusters: [
                {
                    shapeKey: '2:string_literal,object', argCount: 2,
                    argKinds: ['string_literal', 'object'], count: 2,
                    representative: {
                        relativePath: 'a.js', file: 'a.js', line: 5,
                        content: 'send("x", {})', score: 12, reasons: ['standalone'],
                        before: [], after: [],
                    },
                },
                {
                    shapeKey: '2:identifier,identifier', argCount: 2,
                    argKinds: ['identifier', 'identifier'], count: 1,
                    representative: {
                        relativePath: 'b.js', file: 'b.js', line: 7,
                        content: 'send(u, b)', score: 5, reasons: [],
                        before: [], after: [],
                    },
                },
            ],
        };
        const text = out.formatExample(result, 'send');
        assert.ok(text.includes('Diverse examples'), 'has diverse header');
        assert.ok(text.includes('cluster'), 'mentions clusters');
        assert.ok(text.includes('string_literal, object'), 'shows shape signature');
    });

    it('cluster output is deterministic across runs', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': `function go(x, y) {}\nmodule.exports = { go };`,
            'main.js': `
const { go } = require('./lib');
go(1, 2); go(3, 4); go("a", "b"); go("c", "d");
`
        });
        try {
            const index1 = idx(dir);
            const r1 = index1.example('go', { diverse: true, top: 5 });
            const index2 = idx(dir);
            const r2 = index2.example('go', { diverse: true, top: 5 });
            assert.deepStrictEqual(
                r1.clusters.map(c => c.shapeKey),
                r2.clusters.map(c => c.shapeKey),
                'cluster ordering must be stable across builds'
            );
        } finally {
            rm(dir);
        }
    });
});

describe('Feature: --git enrichment on about/brief', () => {
    const { execSync } = require('child_process');
    const { getGitInfo, _clearCache } = require('../core/git-enrich');

    function initGitRepo(dir) {
        execSync('git init -q', { cwd: dir });
        execSync('git -c user.email=t@t.example -c user.name=TestAuthor add .', { cwd: dir });
        execSync('git -c user.email=t@t.example -c user.name=TestAuthor commit -q -m "initial"',
            { cwd: dir });
    }

    it('getGitInfo returns available:true with author and ISO timestamp in a git repo', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
        });
        try {
            initGitRepo(dir);
            _clearCache();
            const info = getGitInfo(dir, 'lib.js');
            assert.strictEqual(info.available, true, 'should be available');
            assert.strictEqual(info.author, 'TestAuthor', 'author should match');
            assert.ok(info.lastModified, 'should have lastModified');
            assert.match(info.lastModified, /^\d{4}-\d{2}-\d{2}T/, 'lastModified should be ISO');
            assert.ok(info.recentChanges >= 1, 'recentChanges >= 1 (just committed)');
        } finally {
            rm(dir);
        }
    });

    it('getGitInfo returns available:false on a non-git directory (no crash)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() {}',
        });
        try {
            _clearCache();
            const info = getGitInfo(dir, 'lib.js');
            assert.strictEqual(info.available, false, 'should be unavailable');
            assert.ok(info.error, 'should have error message');
            // MEDIUM-9: error must be user-friendly, not a leaked shell command.
            assert.ok(!info.error.startsWith('Command failed:'),
                `error should be user-friendly, got: ${info.error}`);
            assert.strictEqual(info.error, 'Not a git repository');
        } finally {
            rm(dir);
        }
    });

    // MEDIUM-9: error message for tracked-but-untracked file inside a repo.
    it('getGitInfo returns user-friendly error for untracked file', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() {}',
        });
        try {
            initGitRepo(dir); // Creates repo + commits package.json+lib.js
            // Add a fresh file that isn't yet committed
            const fs = require('fs');
            fs.writeFileSync(require('path').join(dir, 'fresh.js'), 'function f(){}');
            _clearCache();
            const info = getGitInfo(dir, 'fresh.js');
            assert.strictEqual(info.available, false);
            assert.ok(!info.error.startsWith('Command failed:'),
                `error should be user-friendly, got: ${info.error}`);
            assert.strictEqual(info.error, 'File not tracked');
        } finally {
            rm(dir);
        }
    });

    it('getGitInfo caches results per (root, relPath)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() {}',
        });
        try {
            initGitRepo(dir);
            _clearCache();
            const info1 = getGitInfo(dir, 'lib.js');
            const info2 = getGitInfo(dir, 'lib.js');
            assert.strictEqual(info1, info2, 'cache should return same object reference');
        } finally {
            rm(dir);
        }
    });

    it('about result includes git block when option git:true and in git repo', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'main.js': 'const { helper } = require("./lib"); helper();',
        });
        try {
            initGitRepo(dir);
            _clearCache();
            const index = idx(dir);
            const result = index.about('helper', { git: true });
            assert.ok(result, 'should find symbol');
            assert.ok(result.git, 'should attach git block');
            assert.strictEqual(result.git.available, true);
            assert.strictEqual(result.git.author, 'TestAuthor');
        } finally {
            rm(dir);
        }
    });

    it('about result has NO git block when option git is unset', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
        });
        try {
            initGitRepo(dir);
            _clearCache();
            const index = idx(dir);
            const result = index.about('helper');
            assert.ok(result, 'should find symbol');
            assert.strictEqual(result.git, undefined,
                'git block should NOT be attached when option not passed');
        } finally {
            rm(dir);
        }
    });

    it('brief result includes git block when option git:true', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
        });
        try {
            initGitRepo(dir);
            _clearCache();
            const index = idx(dir);
            const { brief } = require('../core/brief');
            const result = brief(index, 'helper', { git: true });
            assert.ok(result, 'should find symbol');
            assert.ok(result.git, 'brief should attach git block');
            assert.strictEqual(result.git.available, true);
        } finally {
            rm(dir);
        }
    });

    it('formatAbout renders git line gracefully when git.available=false', () => {
        const out = require('../core/output');
        const about = {
            found: true,
            symbol: {
                name: 'foo', type: 'function', file: 'a.js',
                startLine: 1, endLine: 3, signature: 'foo()'
            },
            git: { available: false, error: 'not a repo' },
            usages: { calls: 0, imports: 0, references: 0 },
            totalUsages: 0,
            callers: { total: 0, top: [], histogram: null },
            callees: { total: 0, top: [], histogram: null },
            tests: { totalMatches: 0, fileCount: 0, files: [] },
            otherDefinitions: [],
            types: [],
            includeMethods: false,
            completeness: { warnings: [] },
        };
        // Must not throw and must not include "Last modified" (since unavailable)
        const text = out.formatAbout(about);
        assert.ok(text, 'should render');
        assert.ok(!text.includes('Last modified'),
            'should not render git line when unavailable');
    });

    it('formatAbout renders git line when git.available=true', () => {
        const out = require('../core/output');
        const about = {
            found: true,
            symbol: {
                name: 'foo', type: 'function', file: 'a.js',
                startLine: 1, endLine: 3, signature: 'foo()'
            },
            git: {
                available: true,
                lastModified: '2026-05-01T12:00:00Z',
                author: 'Alice',
                recentChanges: 3,
            },
            usages: { calls: 0, imports: 0, references: 0 },
            totalUsages: 0,
            callers: { total: 0, top: [], histogram: null },
            callees: { total: 0, top: [], histogram: null },
            tests: { totalMatches: 0, fileCount: 0, files: [] },
            otherDefinitions: [],
            types: [],
            includeMethods: false,
            completeness: { warnings: [] },
        };
        const text = out.formatAbout(about);
        assert.ok(text.includes('Last modified'), 'should render git line');
        assert.ok(text.includes('Alice'), 'should include author');
        assert.ok(text.includes('3 commits'), 'should include recent change count');
    });

    it('formatBrief renders git line when present', () => {
        const out = require('../core/output');
        const result = {
            symbol: {
                name: 'foo', type: 'function', file: 'a.js',
                startLine: 1, endLine: 3,
            },
            kind: 'function',
            lineCount: 3,
            sideEffects: [],
            complexity: { branches: 0, maxDepth: 0, lineCount: 3 },
            git: {
                available: true,
                lastModified: '2026-05-01T12:00:00Z',
                author: 'Bob',
                recentChanges: 1,
            },
        };
        const text = out.formatBrief(result);
        assert.ok(text.includes('Last modified'), 'should render git line');
        assert.ok(text.includes('Bob'), 'should include author');
        assert.ok(text.includes('1 commit'), 'should include recent change count');
    });
});

// ============================================================================
// MCP `all` and `top_level` parameter parity (bug hunt 2026-02-26)
// ============================================================================


describe('MCP parameter parity: all and top_level', () => {
    const serverCode = fs.readFileSync(path.join(__dirname, '..', 'mcp', 'server.js'), 'utf-8');

    it('MCP schema includes all and top_level parameters', () => {
        const schema = require('../core/registry').mcpParamProperties();
        assert.strictEqual(schema.all.type, 'boolean', 'Schema should have all parameter');
        assert.strictEqual(schema.top_level.type, 'boolean', 'Schema should have top_level parameter');
    });

    it('MCP normalizes all params once at top — no per-case drift', () => {
        // The handler should compute ep = normalizeParams(rawParams) once
        assert.ok(serverCode.includes('const ep = normalizeParams(rawParams)'),
            'Should normalize all params once at top');
        // No per-case normalizeParams calls inside the switch
        const switchStart = serverCode.indexOf('switch (command)');
        const switchBody = serverCode.substring(switchStart);
        assert.ok(!switchBody.includes('normalizeParams({'),
            'Should NOT have per-case normalizeParams calls inside switch');
    });

    it('MCP passes normalized params through one generic executor', () => {
        assert.ok(serverCode.includes('execute(index, canonicalCommand, ep)'),
            'the public registry should select the handler without per-command params');
        assert.ok(!serverCode.includes('switch (command)'),
            'MCP should not maintain a second command router');
    });

    it('deps lifts the child cap with all and keeps it with an explicit default depth', () => {
        const files = { 'package.json': '{}', 'root.js': '' };
        for (let i = 0; i < 10; i++) {
            files['root.js'] += `require('./child${i}');\n`;
            files[`child${i}.js`] = 'module.exports = 1;';
        }
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const render = flags => {
                const params = { file: 'root.js', direction: 'imports', ...flags };
                const response = require('../core/execute').execute(index, 'deps', params);
                assert.ok(response.ok, response.error);
                return output.formatPublicText('deps', response.result, params, response);
            };
            const normal = render({});
            assert.strictEqual(render({ depth: 2 }), normal);
            assert.strictEqual(normal.match(/child\d\.js/g).length, 8);
            assert.strictEqual(render({ all: true }).match(/child\d\.js/g).length, 10);
        } finally { rm(dir); }
    });

    // Behavioral tests: verify all parameter works correctly in core

    it('about() with all=true returns unlimited callers', () => {
        const tmpDir = path.join(os.tmpdir(), `ucn-test-about-all-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        fs.mkdirSync(tmpDir, { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');
        // Create a function called by many callers
        let code = 'function target() { return 1; }\n';
        for (let i = 0; i < 15; i++) {
            code += `function caller${i}() { return target(); }\n`;
        }
        fs.writeFileSync(path.join(tmpDir, 'app.js'), code);

        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        // Without all — callers.top limited to 10
        const limited = index.about('target', { all: false });
        assert.ok(limited.callers.top.length <= 10, 'Without all, callers.top should be limited to 10');
        assert.strictEqual(limited.callers.total, 15, 'Total should still report 15');

        // With all — should show everything
        const unlimited = index.about('target', { all: true });
        assert.strictEqual(unlimited.callers.top.length, 15, 'With all=true, all 15 callers should be shown');

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('getToc() with topLevel=true filters nested functions', () => {
        const tmpDir = path.join(os.tmpdir(), `ucn-test-toc-toplevel-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        fs.mkdirSync(tmpDir, { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');
        fs.writeFileSync(path.join(tmpDir, 'app.js'), `
function outer() {
    function inner() {
        return 1;
    }
    return inner();
}
function another() { return 2; }
`);

        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const tocAll = index.getToc({ detailed: true, topLevel: false });
        const tocTopLevel = index.getToc({ detailed: true, topLevel: true });

        // topLevel should have fewer functions (excludes inner)
        const allFns = tocAll.files[0]?.symbols?.functions || [];
        const topFns = tocTopLevel.files[0]?.symbols?.functions || [];
        assert.ok(allFns.length > topFns.length,
            `topLevel should filter nested functions (all: ${allFns.length}, topLevel: ${topFns.length})`);

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('related() with all=true expands all results', () => {
        const tmpDir = path.join(os.tmpdir(), `ucn-test-related-all-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        fs.mkdirSync(tmpDir, { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');
        // Many functions in the same file to generate related results
        let code = '';
        for (let i = 0; i < 20; i++) {
            code += `function handler${i}() { return ${i}; }\n`;
        }
        fs.writeFileSync(path.join(tmpDir, 'handlers.js'), code);

        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const limited = index.related('handler0', { all: false });
        const expanded = index.related('handler0', { all: true });

        // With all, should return more (or equal) results
        assert.ok(expanded, 'related with all=true should return results');
        assert.ok(limited, 'related with all=false should return results');
        const limitedTotal = (limited.sameFile?.length || 0) + (limited.similarName?.length || 0) + (limited.sharedDeps?.length || 0);
        const expandedTotal = (expanded.sameFile?.length || 0) + (expanded.similarName?.length || 0) + (expanded.sharedDeps?.length || 0);
        assert.ok(expandedTotal >= limitedTotal,
            `all=true should return >= results (expanded: ${expandedTotal}, limited: ${limitedTotal})`);

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });
});

// ============================================================================
// FEATURE TESTS: entrypoints command
// ============================================================================

describe('fix #944: HTTP callbacks through exported JavaScript namespaces', () => {
    const { execute } = require('../core/execute');
    const list = index => execute(index, 'entrypoints', { type: 'http' }).result;

    it('follows renamed, nested and default namespaces to the owning declaration', () => {
        const dir = tmp({
            'a.ts': 'function show() {}',
            'api.ts': 'export function show() {}\nexport function read() {}\nexport function send() {}',
            'other.ts': 'export function show() {}',
            'legacy.cjs': 'exports.show = function() {};',
            'groups.ts': [
                'export * /* note */ as /* note */ tools from "./api";',
                'export * as default from "./other";',
                'export * as legacy from "./legacy.cjs";',
            ].join('\n'),
            'barrel.ts': 'export * as nested from "./groups";\nexport { tools as handlers } from "./groups";',
            'all.ts': 'export * from "./groups";',
            'routes.ts': [
                'import * as fx from "./barrel";',
                'import { handlers as h } from "./barrel";',
                'import another from "./groups";',
                'import { tools, legacy } from "./all";',
                'app.get("/users", fx.nested.tools.show);',
                'app.get("/read", h.read);',
                'app.post("/send", tools.send);',
                'app.get("/other", another.show);',
                'app.get("/old", legacy.show);',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const first = list(index);
            assert.deepStrictEqual(first.map(e => [e.file, e.line, e.name, e.registeredAt.line]), [
                ['api.ts', 1, 'show', 5], ['api.ts', 2, 'read', 6], ['api.ts', 3, 'send', 7],
                ['legacy.cjs', 1, 'show', 9], ['other.ts', 1, 'show', 8],
            ]);
            index.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            assert.deepStrictEqual(list(cached), first);
            fs.writeFileSync(path.join(dir, 'writer.cjs'), 'require("./legacy.cjs").show = replacement;');
            cached.build(null, { quiet: true, workers: 0 });
            const edited = list(cached);
            assert.deepStrictEqual(edited.filter(e => e.name === '<anonymous>').map(e => e.line), [9]);
            assert.ok(!edited.some(e => e.file === 'legacy.cjs'));
        } finally { rm(dir); }
    });

    it('does not cross dynamic, shadowed, written or ambiguous namespace boundaries', () => {
        const dir = tmp({
            'api.js': 'export function show() {}',
            'unsafe.js': 'export function show() {}\nsh\\u006fw = other;',
            'dynamic.js': 'export function show() {}\n(eval)(code);',
            'barrel.js': [
                'export * as tools from "./api";',
                'export * as changed from "./unsafe";',
                'export * as dynamic from "./dynamic";',
                'export const object = { show: other };',
            ].join('\n'),
            'duplicate.js': 'export * as tools from "./api";\nexport * as tools from "./unsafe";',
            'spread.cjs': 'module.exports = { ...require("./barrel") };',
            'cycle.js': 'export { tools } from "./second";',
            'second.js': 'export { tools } from "./cycle";',
            'routes.js': [
                'import * as fx from "./barrel";',
                'import { tools, changed, dynamic, object } from "./barrel";',
                'import { tools as duplicate } from "./duplicate";',
                'import { tools as spread } from "./spread.cjs";',
                'import { tools as cycle } from "./cycle";',
                'function configure(tools) { app.get("/shadow", tools.show); }',
                'app.get("/key", fx[key].show);',
                'app.get("/written", changed.show);',
                'app.get("/dynamic", dynamic.show);',
                'app.get("/object", object.show);',
                'app.get("/duplicate", duplicate.show);',
                'app.get("/spread", spread.show);',
                'app.get("/cycle", cycle.show);',
            ].join('\n'),
        });
        try {
            const entries = list(idx(dir));
            assert.deepStrictEqual(entries.map(e => e.line), [6, 7, 8, 9, 10, 11, 12, 13]);
            for (const e of entries) {
                assert.strictEqual(e.name, '<anonymous>');
                assert.match(e.evidence[0], /handler unresolved/);
            }
        } finally { rm(dir); }
    });
});

describe('fix #943: type-only imports do not establish HTTP runtime bindings', () => {
    const { execute } = require('../core/execute');
    for (const ext of ['ts', 'tsx', 'mts', 'cts']) {
        it('distinguishes erased aliases, ordinary type identifiers and live local values in .' + ext, () => {
            const file = 'routes.' + ext;
            const dir = tmp({
                'api.ts': [
                    'export function show() {}',
                    'export function read() {}',
                    'export function type() {}',
                    'export default function handle() {}',
                    'export type local = { value: number };',
                ].join('\n'),
                'other.ts': 'function renamed() {}',
                [file]: [
                    'import type {show} from "./api";',
                    'import type send from "./api";',
                    'import type * as table from "./api";',
                    'import type loader = require("./api");',
                    'import { type /* note */ show as renamed, read, type local } from "./api";',
                    'import { type as ordinary } from "./api";',
                    'const local = () => {};',
                    'app.get("/direct", show);',
                    'app.get("/default", send);',
                    'app.get("/namespace", table.show);',
                    'app.get("/require", loader.show);',
                    'app.get("/alias", renamed);',
                    'app.get("/read", read);',
                    'app.get("/ordinary", ordinary);',
                    'app.get("/local", local);',
                ].join('\n'),
            });
            try {
                const entries = execute(idx(dir), 'entrypoints', { type: 'http' }).result;
                assert.deepStrictEqual(entries.filter(e => e.name === '<anonymous>').map(e => e.line), [8, 9, 10, 11, 12]);
                assert.deepStrictEqual(entries.filter(e => e.name !== '<anonymous>').map(e => [e.file, e.name]),
                    [['api.ts', 'read'], ['api.ts', 'type'], [file, 'local']]);
            } finally { rm(dir); }
        });
    }

    it('does not use erased prefixes or request helpers to establish an endpoint', () => {
        const dir = tmp({
            'api.ts': [
                'export const prefix = "/private";',
                'export const publicUrl = "/public";',
                'export const perform = (config: any) => fetch(config.url);',
                'export const alternate = (config: any) => fetch(config.url);',
            ].join('\n'),
            'router.ts': [
                'import express from "express";',
                'const router = express.Router();',
                'router.post("/add", () => {});',
                'export default router;',
            ].join('\n'),
            'routes.ts': [
                'import router from "./router";',
                'import { type prefix, publicUrl } from "./api";',
                'app.use(prefix, router);',
                'app.use(publicUrl, router);',
            ].join('\n'),
            'client.ts': [
                'import { type perform as erased, alternate as actual } from "./api";',
                'import type * as dead from "./api";',
                'import * as live from "./api";',
                'erased({ method: "POST", url: "/erased" });',
                'actual({ method: "POST", url: "/actual" });',
                'dead.perform({ method: "POST", url: "/dead" });',
                'live.perform({ method: "POST", url: "/live" });',
            ].join('\n'),
        });
        try {
            const result = execute(idx(dir), 'endpoints', { bridge: true }).result;
            assert.deepStrictEqual(result.routes.map(r => r.path), ['/add', '/public/add']);
            assert.deepStrictEqual(result.requests.map(r => r.path), ['/actual', '/live']);
        } finally { rm(dir); }
    });
});

describe('fix #942: route providers respect explicit exports over wildcards', () => {
    const { execute } = require('../core/execute');
    const registrations = index => execute(index, 'entrypoints', { type: 'http' }).result;

    for (const ext of ['js', 'ts']) for (const first of [true, false]) {
        it('resolves public callbacks and mount constants with the wildcard ' +
            (first ? 'first' : 'last') + ' in .' + ext, () => {
            const star = 'export /* from */ * from "./source";';
            const named = [
                'export function show() {}',
                'const prefix = "/private";',
                'const root = "/local";',
                'import { read as local } from "./owner";',
                'export { root as prefix, local as fetch };',
                'export /* export * */ { erase as remove } from "./owner";',
                'export * /* note */ as /* note */ tools from "./owner";',
                'export /* note */ default function check() {}',
            ];
            const dir = tmp({
                ['api.' + ext]: (first ? [star, ...named] : [...named, star]).join('\n'),
                ['source.' + ext]: [
                    'export function show() {}', 'export function fetch() {}',
                    'export function remove() {}', 'export function check() {}',
                    'export const prefix = "/source";',
                ].join('\n'),
                ['owner.' + ext]: 'export function read() {}\nexport function erase() {}\nexport function check() {}',
                ['router.' + ext]: [
                    'import express from "express";',
                    'const router = express.Router();',
                    'router.post("/item", () => {});',
                    'export default router;',
                ].join('\n'),
                ['routes.' + ext]: [
                    'import * as fx from "./api";',
                    'import router from "./router";',
                    'app.get("/show", fx.show);',
                    'app.get("/get", fx.fetch);',
                    'app.get("/remove", fx.remove);',
                    'app.get("/check", fx.check);',
                    'app.use(fx.prefix, router);',
                ].join('\n'),
            });
            try {
                const index = idx(dir);
                const entries = registrations(index).filter(e =>
                    e.registeredAt?.file === 'routes.' + ext && e.registeredAt.line <= 6);
                assert.deepStrictEqual(entries.map(e => [e.file, e.line, e.name, e.registeredAt.line]), [
                    ['api.' + ext, first ? 2 : 1, 'show', 3],
                    ['owner.' + ext, 1, 'read', 4],
                    ['owner.' + ext, 2, 'erase', 5],
                    ['source.' + ext, 4, 'check', 6],
                ]);
                const routes = execute(index, 'endpoints', {}).result.routes;
                assert.deepStrictEqual(routes.filter(r => r.method === 'POST').map(r => r.path), ['/local/item']);
            } finally { rm(dir); }
        });
    }

    it('does not flatten namespaces or follow type-only, default-only or reassigned handlers', () => {
        const dir = tmp({
            'owner.ts': 'export function tools() {}\nexport function show() {}\nexport function load() {}',
            'types.ts': 'export { type show, load } from "./owner";',
            'namespace.ts': 'export * as tools from "./owner";',
            'single.ts': 'export default function show() {}',
            'shadow.ts': [
                'export function show() {}',
                'export * from "./owner";',
                'import { load } from "./owner";',
                'sh\\u006fw = load;',
            ].join('\n'),
            'routes.ts': [
                'import * as types from "./types";',
                'import * as ns from "./namespace";',
                'import * as single from "./single";',
                'import * as table from "./shadow";',
                'app.get("/type", types.show);',
                'app.get("/alias", ns.tools);',
                'app.get("/hidden", ns.show);',
                'app.get("/default", single.show);',
                'app.get("/live", table.show);',
                'app.get("/value", types.load);',
            ].join('\n'),
        });
        try {
            const entries = registrations(idx(dir));
            assert.deepStrictEqual(entries.filter(e => e.name !== '<anonymous>').map(e => [e.file, e.name]),
                [['owner.ts', 'load']]);
            assert.deepStrictEqual(entries.filter(e => e.name === '<anonymous>').map(e => e.line), [5, 6, 7, 8, 9]);
        } finally { rm(dir); }
    });
});

describe('fix #932: resolve repeated callback exports in a single AST session', () => {
    const { execute } = require('../core/execute');
    const { AstSession, resolveJsExport } = require('../core/route-graph');
    const list = index => execute(index, 'entrypoints', { type: 'http' }).result;

    it('keeps individual declaration and registration lines through warm reads, cache load and edits', () => {
        const names = Array.from({ length: 64 }, (_, i) => 'serve' + i);
        const api = names.map(name => 'export function ' + name + '() {}').join('\n');
        const dir = tmp({
            'api.ts': api,
            'barrel.ts': 'export * from "./api";',
            'routes.ts': [
                'import * as fx from "./barrel";',
                ...names.map(name => 'app.get("/' + name + '", fx.' + name + ');'),
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const first = list(index);
            const locations = entries => entries.map(e => [e.file, e.line, e.name, e.registeredAt.line]);
            const expected = offset => names.map((name, i) => ['api.ts', i + 1 + offset, name, i + 2]);
            assert.deepStrictEqual(locations(first), expected(0));
            assert.deepStrictEqual(list(index), first);
            index.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            assert.deepStrictEqual(list(cached), first);
            fs.writeFileSync(path.join(dir, 'api.ts'), '// shifted\n' + api);
            cached.build(null, { quiet: true, workers: 0 });
            assert.deepStrictEqual(locations(list(cached)), expected(1));
            assert.deepStrictEqual(locations(list(cached)), expected(1));
        } finally { rm(dir); }
    });

    it('resolves aliases, star cycles and object exports without leaking one lookup into the next', () => {
        const dir = tmp({
            'api.js': 'export const start = "/start";\nexport const end = "/end";',
            'left.js': 'export * from "./right.js";\nexport { start as first } from "./api.js";',
            'right.js': 'export * from "./left.js";\nexport { end as last } from "./api.js";',
            'object.cjs': 'const start = "/local";\nmodule.exports = { start, last: "/done" };',
            'members.cjs': 'exports.start = "/first";\nmodule.exports.last = "/last";',
        });
        try {
            const index = idx(dir);
            for (const names of [['first', 'last', 'missing'], ['missing', 'last', 'first']]) {
                const session = new AstSession(index);
                const read = (file, name) => resolveJsExport(session, path.join(dir, file), name, 0)?.valueNode?.text;
                const expected = { first: '"/start"', last: '"/end"' };
                for (const name of names) {
                    assert.strictEqual(read('left.js', name), expected[name]);
                }
                assert.strictEqual(read('object.cjs', 'last'), '"/done"');
                assert.strictEqual(read('members.cjs', 'start'), '"/first"');
                assert.strictEqual(read('object.cjs', 'start'), '"/local"');
                assert.strictEqual(read('members.cjs', 'last'), '"/last"');
            }
        } finally { rm(dir); }
    });

    it('leaves duplicate named exports and competing wildcard paths unresolved', () => {
        const dir = tmp({
            'api.js': 'export function show() {}',
            'other.js': 'export function show() {}',
            'barrel.js': 'export * from "./api.js";\nexport * from "./other.js";',
            'dup.cjs': 'exports.show = function() {};\nexports.show = function() {};',
            'routes.js': [
                'import * as table from "./barrel.js";',
                'const duplicate = require("./dup.cjs");',
                'app.get("/one", table.show);',
                'app.get("/two", duplicate.show);',
            ].join('\n'),
        });
        try {
            const entries = list(idx(dir));
            assert.deepStrictEqual(entries.map(e => e.name), ['<anonymous>', '<anonymous>']);
            for (const e of entries) assert.match(e.evidence[0], /handler unresolved/);
        } finally { rm(dir); }
    });
});

describe('fix #925: do not attribute imported HTTP handlers after shared module writes', () => {
    const { execute } = require('../core/execute');
    function list(index) {
        const response = execute(index, 'entrypoints', { type: 'http' });
        assert.ok(response.ok, response.error);
        return response.result;
    }

    it('checks each property across sibling aliases, inline reads and namespace re-exports', () => {
        const dir = tmp({
            'api.cjs': 'exports.show = function() {};\nexports.keep = function() {};',
            'nested/api.cjs': 'exports.show = function() {};',
            'stable.mjs': 'export function read() {}',
            'forward.cjs': 'module.exports = require("./api.cjs");',
            'barrel.mjs': 'export {show as send} from "./api.cjs";',
            'writer.cjs': [
                'const target = require("./forward.cjs");',
                'const alias = target;',
                'alias.show = replacement;',
                'require("./stable.mjs").read = other;',
            ].join('\n'),
            'routes.js': [
                'import * as users from "./api.cjs";',
                'import live from "./api.cjs";',
                'import { send } from "./barrel.mjs";',
                'import { read } from "./stable.mjs";',
                'const table = require("./api.cjs");',
                'const {show: retrieved} = require("./api.cjs");',
                'const picked = require("./api.cjs").show;',
                'app.get("/direct", table.show);',
                'app.get("/alias", retrieved);',
                'app.get("/property", picked);',
                'app.get("/inline", require("./api.cjs").show);',
                'app.get("/snapshot", users.show);',
                'app.get("/live", live.show);',
                'app.get("/barrel", send);',
                'app.get("/keep", table.keep);',
                'app.get("/other", require("./nested/api.cjs").show);',
                'app.get("/esm", read);',
                'function configure(require) { app.get("/shadow", require("./nested/api.cjs").show); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const direct = require('../core/entrypoints').detectEntrypoints(index, { type: 'http' });
            const entries = list(index);
            assert.deepStrictEqual(direct, entries);
            const uncertain = entries.filter(e => e.name === '<anonymous>');
            assert.deepStrictEqual(uncertain.map(e => e.line), [8, 9, 10, 11, 12, 13, 14, 18]);
            for (const e of uncertain) assert.match(e.evidence[0], /handler unresolved/);
            assert.deepStrictEqual(entries.filter(e => e.name !== '<anonymous>').map(e => [e.file, e.name]), [
                ['api.cjs', 'keep'], ['nested/api.cjs', 'show'], ['stable.mjs', 'read'],
            ]);
            index.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            assert.deepStrictEqual(list(cached), entries);
        } finally { rm(dir); }
    });

    it('retains the static CommonJS namespace snapshot when its own reader writes later', () => {
        const dir = tmp({
            'api.cjs': 'exports.show = function() {};\nexports.keep = function() {};',
            'routes.mjs': [
                'import { createRequire } from "node:module";',
                'import live from "./api.cjs";',
                'import * as snapshot from "./api.cjs";',
                'import { keep as captured } from "./api.cjs";',
                'const require = createRequire(import.meta.url);',
                'const handlers = require("./api.cjs");',
                'handlers.show = other; handlers.keep = other;',
                'app.get("/changed", live.show);',
                'app.get("/snapshot", snapshot.show);',
                'app.get("/named", captured);',
            ].join('\n'),
        });
        try {
            assert.deepStrictEqual(list(idx(dir)).map(e => [e.name, e.registeredAt.line]), [
                ['show', 9], ['keep', 10], ['<anonymous>', 8],
            ]);
        } finally { rm(dir); }
    });

    it('invalidates and restores the handler after an unknown-key write is introduced and removed', () => {
        const dir = tmp({
            'api.cjs': 'exports.show = function () {};',
            'routes.cjs': 'app.get("/users", require("./api.cjs").show);',
            'install.cjs': '',
        });
        try {
            const index = idx(dir);
            for (const changed of [false, true, false]) {
                fs.writeFileSync(path.join(dir, 'install.cjs'), changed ? 'require("./api.cjs")[key] = replacement;' : '');
                index.build(null, { quiet: true, workers: 0 });
                const expected = changed ? '<anonymous>' : 'show';
                assert.deepStrictEqual(list(index).map(e => e.name), [expected]);
                assert.deepStrictEqual(list(index).map(e => e.name), [expected]);
            }
        } finally { rm(dir); }
    });
});

describe('fix #907: HTTP entrypoints follow imported handler declarations', () => {
    const { execute } = require('../core/execute');
    function list(index) {
        const response = execute(index, 'entrypoints', { type: 'http' });
        assert.ok(response.ok, response.error);
        return response.result;
    }

    for (const ext of ['js', 'jsx', 'ts', 'tsx', 'mts', 'cts']) {
        it(`seeds the actual aliased and re-exported definitions in .${ext}`, () => {
            const file = 'routes.' + ext;
            const dir = tmp({
                'a.js': 'function serve(){} function list(){} function send(){} function put(){}',
                [file]: [
                    'import { read as serve } from "./users.js";',
                    'import * as fx from "./posts.js";',
                    'import send from "./send.js";',
                    'import { update as put } from "./barrel.js";',
                    'function configure() { app.get("/users", serve);',
                    'app.get("/posts", fx.list);',
                    'fastify.post("/send", {}, send);',
                    'app.route("/change").put(put); }',
                ].join('\n'),
                'users.js': 'export function read() {}',
                'posts.js': 'export function list() {}',
                'send.js': 'function create() {}\nexport default create;',
                'barrel.js': 'export { change as update } from "./handler.js";',
                'handler.js': 'export const change = () => {};',
            });
            try {
                const index = idx(dir);
                const entries = list(index);
                assert.deepStrictEqual(entries.map(e => [e.file, e.line, e.name, e.registeredAt.line]), [
                    ['handler.js', 1, 'change', 8], ['posts.js', 1, 'list', 6],
                    ['send.js', 1, 'create', 7], ['users.js', 1, 'read', 5],
                ]);
                const reachable = require('../core/entrypoints').computeReachability(index);
                for (const e of entries) {
                    assert.strictEqual(e.registeredAt.file, file);
                    assert.ok(reachable.has(`${e.absoluteFile}:${e.line}`));
                }
                assert.ok(!reachable.has(path.join(dir, 'a.js') + ':1'));
                if (ext === 'ts') {
                    index.saveCache();
                    const loaded = new ProjectIndex(dir);
                    assert.ok(loaded.loadCache());
                    assert.deepStrictEqual(list(loaded), entries);
                }
            } finally { rm(dir); }
        });
    }

    it('keeps same-named CommonJS handlers distinct through object, property and direct imports', () => {
        const dir = tmp({
            'a.js': 'function list(){} function remove(){} function update(){}',
            'routes.cjs': [
                'const users = require("./users.cjs");',
                'const { list: posts } = require("./posts.cjs");',
                'const remove = require("./delete.cjs");',
                'const update = require("./edit.cjs").save;',
                'app.get("/users", users.list); app.get("/posts", posts);',
                'app.delete("/user", remove); app.put("/user", update);',
            ].join('\n'),
            'users.cjs': 'exports.list = function show() {};',
            'posts.cjs': 'function list() {}\nmodule.exports = { list };',
            'delete.cjs': 'module.exports = function erase() {};',
            'edit.cjs': 'function change() {}\nmodule.exports.save = change;',
        });
        try {
            const entries = list(idx(dir));
            assert.deepStrictEqual(entries.map(e => [e.file, e.line, e.name]), [
                ['delete.cjs', 1, 'erase'], ['edit.cjs', 1, 'change'], ['posts.cjs', 1, 'list'], ['users.cjs', 1, 'list'],
            ]);
        } finally { rm(dir); }
    });

    it('does not seed unrelated names for shadows, mutations, ambiguous barrels or unknown modules', () => {
        const dir = tmp({
            'a.js': 'function serve(){} function list(){} function show(){} function read(){} function load(){}',
            'routes.js': [
                'import { read as serve } from "./handlers.js";',
                'import * as users from "./handlers.js";',
                'import { list } from "./ambiguous.js";',
                'import { show } from "./external.js";',
                'import { load } from "./mutable.js";',
                'function configure(serve, users) { app.get("/one", serve); app.get("/two", users.read); }',
                'app.get("/three", list); app.get("/four", show); app.get("/five", load);',
                'const tasks = require("./tasks.cjs"); tasks.read = other; app.get("/six", tasks.read);',
                'const jobs = require("./jobs.cjs"); app.get("/seven", jobs.list);',
                'const api = require("./api.cjs"); app.get("/eight", api.read);',
                'app.get("/nine", users.nested.read);',
            ].join('\n'),
            'handlers.js': 'export function read() {}\nexport function list() {}',
            'ambiguous.js': 'export * from "./handlers.js"; export * from "./other.js";',
            'other.js': 'export function list() {}',
            'mutable.js': 'export let load = () => {}; load = other;',
            'tasks.cjs': 'exports.read = function() {};',
            'jobs.cjs': 'exports.list = function() {}; module.exports = {};',
            'api.cjs': 'exports.read = function() {}; Object.assign(exports, other);',
        });
        try {
            const entries = list(idx(dir));
            assert.strictEqual(entries.length, 9);
            for (const e of entries) {
                assert.strictEqual(e.name, '<anonymous>');
                assert.strictEqual(e.file, 'routes.js');
                assert.match(e.evidence[0], /handler unresolved/);
            }
        } finally { rm(dir); }
    });
});

describe('fix #1019: bridge only to a handler the route can dispatch', () => {
    const { execute } = require('../core/execute');
    it('uses HEAD in place of GET only for the same Express Route value', () => {
        const dir = tmp({
            'app.js': [
                'import express from "express";',
                'const app = express(); const router = express.Router();',
                'function read() {} function info() {} function save() {}',
                'router.route("/catalog").get(read).post(save).head(info);',
                'router.route("/detail").head(info).get(read);',
                'router.route("/other").get(read);',
                'router.route("/other").head(info);',
                'router.route("/plain").get(read);',
                'app.use("/v2", router);',
            ].join('\n'),
            'clients.js': [
                'fetch("/v2/catalog", {method:"HEAD"});',
                'fetch("/v2/catalog");',
                'fetch("/v2/detail", {method:"HEAD"});',
                'fetch("/v2/other", {method:"HEAD"});',
                'fetch("/v2/plain", {method:"HEAD"});',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            for (let i = 0; i < 2; i++) {
                const { bridges } = execute(index, 'endpoints', { bridge: true }).result;
                assert.deepStrictEqual(bridges.map(b => [b.request.line, b.route.handler]).sort(), [
                    [1, 'info'], [2, 'read'], [3, 'info'], [4, 'info'], [4, 'read'], [5, 'read'],
                ]);
            }
        } finally { rm(dir); }
    });

    it('keeps FastAPI slash redirects and non-integer paths out of concrete matches', () => {
        const dir = tmp({
            'routes.py': [
                'from fastapi import APIRouter',
                'items = APIRouter(prefix="/items")',
                '@items.delete("/{id:int}")',
                'def remove(id: int): pass',
                '@items.post("/")',
                'def save(): pass',
                '@items.get("/{slug}")',
                'def read(slug: str): pass',
                '@items.get("/assets/{path:path}")',
                'def asset(path: str): pass',
            ].join('\n'),
            'app.py': [
                'from fastapi import FastAPI',
                'from routes import items',
                'app = FastAPI()',
                'app.include_router(items, prefix="/v2")',
            ].join('\n'),
            'clients.js': [
                'fetch("/v2/items/alice", {method:"DELETE"});',
                'fetch("/v2/items/123", {method:"DELETE"});',
                'fetch("/v2/items", {method:"POST"});',
                'fetch("/v2/items/?trace=1", {method:"POST"});',
                'fetch("/v2/items/alice/");',
                'fetch("/v2/items/alice");',
                'fetch("/v2/items/assets/public/");',
                'fetch("/v2/items/-1", {method:"DELETE"});',
                'fetch("/v2/items/%31", {method:"DELETE"});',
                'fetch("/v2/items/{id}", {method:"DELETE"});',
            ].join('\n'),
        });
        try {
            const { bridges, routes } = execute(idx(dir), 'endpoints', { bridge: true }).result;
            assert.strictEqual(routes.find(route => route.handler === 'save').path, '/v2/items/');
            assert.deepStrictEqual(bridges.map(b => [b.request.line, b.route.handler]), [
                [2, 'remove'], [4, 'save'], [6, 'read'], [7, 'asset'], [9, 'remove'], [10, 'remove'],
            ]);
        } finally { rm(dir); }
    });
});


describe('fix #860: Express chained route registrations', () => {
    const { execute } = require('../core/execute');
    for (const ext of ['js', 'jsx', 'ts', 'tsx']) {
        it(`keeps each verb, callback and mounted prefix together in .${ext}`, () => {
            const dir = tmp({
                ['routes.' + ext]: [
                    'import express from "express";',
                    'const app = express();',
                    'const router = express.Router();',
                    'function read() {}',
                    'function save() {}',
                    'function remove() {}',
                    'function middleware() {}',
                    'router.route("/orders/:id")',
                    '    .get(read)',
                    '    .put(middleware, save)',
                    '    .delete(remove);',
                    'app.use("/v1", router);',
                    'app.route("/other").get(() => 1).post(() => 2);',
                ].join('\n'),
                'clients.js': [
                    'fetch("/v1/orders/7", {method:"PUT"});',
                    'fetch("/orders/7");',
                    'fetch("/other", {method:"POST"});',
                ].join('\n'),
            });
            try {
                const index = idx(dir);
                const { routes, bridges } = execute(index, 'endpoints', { bridge: true }).result;
                assert.deepStrictEqual(routes.map(r => [r.line, r.method, r.path, r.handler]), [
                    [9, 'GET', '/v1/orders/:id', 'read'],
                    [10, 'PUT', '/v1/orders/:id', 'save'],
                    [11, 'DELETE', '/v1/orders/:id', 'remove'],
                    [13, 'GET', '/other', '<anonymous>'],
                    [13, 'POST', '/other', '<anonymous>'],
                ]);
                assert.deepStrictEqual(bridges.map(b => b.request.line), [1, 3]);
                const entries = execute(index, 'entrypoints', { type: 'http' }).result;
                assert.deepStrictEqual(entries.filter(e => e.name !== '<anonymous>').map(e => e.name),
                    ['read', 'save', 'remove', 'middleware']);
                assert.deepStrictEqual(entries.filter(e => e.line === 13).map(e => e.evidence[0].split(' ')[0]).sort(),
                    ['GET', 'POST']);
            } finally { rm(dir); }
        });
    }

    it('does not convert a foreign receiver, a mount, dynamic path or interrupted chain into a route', () => {
        const dir = tmp({ 'routes.js': [
            'function emit() {}',
            'other.route("/cache").get(emit);',
            'router.route("/mount", other).get(emit);',
            'router.route(`/orders/${id}`).get(emit);',
            'router.route("/break").configure().post(emit);',
            'router.route("/empty").get();',
            'router.route("/invalid").get(emit, null).put(emit);',
            'router.route("/undefined").all(undefined);',
            'router.route("/options").get({});',
            'class Storage { route() { return this; } get() {} }',
            'const app = new Storage();',
            'app.route("/unrelated").get(emit);',
        ].join('\n') });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(execute(index, 'endpoints', {}).result.routes, []);
            assert.strictEqual(execute(index, 'entrypoints', { type: 'http' }).result.length, 0);
        } finally { rm(dir); }
    });
});

describe('fix #857: associate HTTP entrypoints with the exact registration arguments', () => {
    const { execute } = require('../core/execute');
    function list(index) {
        const response = execute(index, 'entrypoints', { type: 'http' });
        assert.ok(response.ok, response.error);
        return response.result;
    }

    for (const ext of ['js', 'jsx', 'ts', 'tsx', 'mts', 'cts']) {
        it(`separates adjacent callbacks, multiline and inline handlers in .${ext}`, () => {
            const file = 'routes.' + ext;
            const dir = tmp({ [file]: [
                'function read() {}',
                'function save() {}',
                'function remove() {}',
                'function audit() {}',
                'app.get("/🚲", read); queue(audit); app.post("/save", save);',
                'app.delete(',
                '  "/delete", /* before */',
                '  remove',
                ');',
                'app.patch("/change",',
                '  function change() {}',
                ');',
                'app.post("/a", () => queue(audit)); app.put("/b", () => 1);',
            ].join('\n') });
            try {
                const index = idx(dir);
                const entries = list(index);
                assert.deepStrictEqual(entries.map(e => [e.name, e.line, e.registeredAt.line, e.evidence[0].split(' ')[0]]), [
                    ['read', 1, 5, 'GET'], ['save', 2, 5, 'POST'], ['remove', 3, 6, 'DELETE'],
                    ['change', 11, 10, 'PATCH'], ['<anonymous>', 13, 13, 'POST'], ['<anonymous>', 13, 13, 'PUT'],
                ]);
                assert.match(entries[4].evidence[0], /POST \/a/);
                assert.match(entries[5].evidence[0], /PUT \/b/);
                assert.deepStrictEqual(list(index), entries);
                if (ext === 'tsx') {
                    index.saveCache();
                    const loaded = new ProjectIndex(dir);
                    assert.ok(loaded.loadCache());
                    assert.deepStrictEqual(list(loaded), entries);
                }
            } finally { rm(dir); }
        });
    }

    it('keeps duplicate local names and invalidates the registration map on rebuild', () => {
        const { isFrameworkEntrypoint } = require('../core/entrypoints');
        const dir = tmp({
            'routes.js': [
                'function first() { function handle() {}',
                '    app.get("/first", handle); }',
                'function second() { function handle() {}',
                '    app.post("/second", handle); }',
                'function third(handle) { app.put("/unknown", handle); }',
            ].join('\n'),
            'other.js': 'function handle() {}\napp.delete("/other", handle);',
        });
        try {
            const index = idx(dir);
            const entries = list(index);
            assert.deepStrictEqual(entries.map(e => [e.name, e.file, e.line]), [
                ['handle', 'other.js', 1], ['handle', 'routes.js', 1], ['handle', 'routes.js', 3],
                ['<anonymous>', 'routes.js', 5],
            ]);
            assert.match(entries.at(-1).evidence[0], /unresolved/);
            const sym = index.symbols.get('handle')[0];
            assert.ok(isFrameworkEntrypoint(sym, index));
            fs.writeFileSync(path.join(dir, 'routes.js'), 'function untouched() {}');
            fs.writeFileSync(path.join(dir, 'other.js'), 'function handle() {}');
            index.build(null, { quiet: true, forceRebuild: true });
            assert.ok(!isFrameworkEntrypoint(index.symbols.get('handle')[0], index));
            assert.deepStrictEqual(list(index), []);
        } finally { rm(dir); }
    });

    it('uses the specific ServeMux registration and never a neighboring function reference', () => {
        const dir = tmp({ 'routes.go': [
            'package api',
            'import web "net/http"',
            'func show(w web.ResponseWriter, r *web.Request) {}',
            'func save(w web.ResponseWriter, r *web.Request) {}',
            'func audit() {}',
            'func install() {',
            '  web.HandleFunc("GET /", show); queue(audit); web.HandleFunc(',
            '    "POST /save", save,',
            '  )',
            '}',
        ].join('\n') });
        try {
            const entries = list(idx(dir));
            assert.deepStrictEqual(entries.map(e => [e.name, e.line, e.registeredAt.line]), [
                ['show', 3, 7], ['save', 4, 7],
            ]);
            assert.match(entries[0].evidence[0], /^GET /);
            assert.match(entries[1].evidence[0], /^POST /);
        } finally { rm(dir); }
    });

    it('uses ASP.NET minimal API argument spans on adjacent and multiline calls', () => {
        const dir = tmp({ 'Program.cs': [
            'var app = WebApplication.Create();',
            'string Status() => "ok";',
            'string Save() => "done";',
            'void Audit() {}',
            'app.MapGet("/health", Status); Queue(Audit); app.MapPost(',
            '    "/save", /* before */ Save',
            ');',
        ].join('\n') });
        try {
            const entries = list(idx(dir));
            assert.deepStrictEqual(entries.map(e => [e.name, e.line, e.registeredAt.line]), [
                ['Status', 2, 5], ['Save', 3, 5],
            ]);
            assert.match(entries[0].evidence[0], /^GET /);
            assert.match(entries[1].evidence[0], /^POST /);
        } finally { rm(dir); }
    });
});

describe('Feature: entrypoints command', () => {
    const { execute } = require('../core/execute');

    it('detects Python Flask decorator entry points', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'app.py': `
from flask import Flask
app = Flask(__name__)

@app.route('/users')
def get_users():
    return []

@app.post('/users')
def create_user():
    return {}

def helper():
    return 42
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            assert.ok(result.length >= 2, `should detect at least 2 entry points, got ${result.length}`);
            const names = result.map(r => r.name);
            assert.ok(names.includes('get_users'), 'should detect get_users');
            assert.ok(names.includes('create_user'), 'should detect create_user');
            assert.ok(!names.includes('helper'), 'should not detect helper');
            assert.ok(result.every(r => r.type === 'http'), 'all should be http type');
        } finally { rm(dir); }
    });

    it('detects Java Spring annotations', () => {
        const dir = tmp({
            'pom.xml': '<project></project>',
            'UserController.java': `
package com.example;

@RestController
public class UserController {
    @GetMapping("/users")
    public List<User> getUsers() {
        return userService.findAll();
    }

    @PostMapping("/users")
    public User createUser() {
        return new User();
    }

    private void internalHelper() {}
}
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const names = result.map(r => r.name);
            assert.ok(names.includes('getUsers'), 'should detect getUsers');
            assert.ok(names.includes('createUser'), 'should detect createUser');
            assert.ok(!names.includes('internalHelper'), 'should not detect private helper');
        } finally { rm(dir); }
    });

    it('detects Express route handlers via call-pattern', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'routes.js': `
const express = require('express');
const app = express();

function getUsers(req, res) { res.json([]); }
function createUser(req, res) { res.json({}); }
function helper() { return 42; }

app.get('/users', getUsers);
app.post('/users', createUser);

module.exports = { getUsers, createUser, helper };
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const names = result.map(r => r.name);
            assert.ok(names.includes('getUsers'), 'should detect getUsers as route handler');
            assert.ok(names.includes('createUser'), 'should detect createUser as route handler');
            assert.ok(!names.includes('helper'), 'should not detect plain helper');
            const ep = result.find(r => r.name === 'getUsers');
            assert.strictEqual(ep.framework, 'express');
            assert.strictEqual(ep.type, 'http');
        } finally { rm(dir); }
    });

    it('filters by --type', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'app.py': `
from celery import Celery
celery = Celery(__name__)

@app.route('/a')
def route_a():
    return 1

@celery.task
def task_a():
    return 2

@pytest.fixture
def db():
    return None
`
        });
        try {
            const index = idx(dir);
            const all = execute(index, 'entrypoints', {});
            assert.ok(all.ok);
            assert.ok(all.result.length >= 3, `should detect >= 3, got ${all.result.length}`);

            // Filter by type=test
            const testsOnly = execute(index, 'entrypoints', { type: 'test' });
            assert.ok(testsOnly.ok);
            assert.ok(testsOnly.result.every(r => r.type === 'test'));
        } finally { rm(dir); }
    });

    it('filters by --framework', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'app.py': `
@app.route('/a')
def route_a():
    return 1

@pytest.fixture
def db():
    return None
`
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'entrypoints', { framework: 'pytest' });
            assert.ok(result.ok);
            assert.ok(result.result.length >= 1);
            assert.ok(result.result.every(r => r.framework === 'pytest'));
        } finally { rm(dir); }
    });

    it('filters by --file', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'routes/users.js': 'function getUsers() {}\napp.get("/users", getUsers);\nmodule.exports = { getUsers };',
            'routes/orders.js': 'function getOrders() {}\napp.get("/orders", getOrders);\nmodule.exports = { getOrders };'
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'entrypoints', { file: 'users' });
            assert.ok(result.ok);
            assert.ok(result.result.every(r => r.file.includes('users')));
        } finally { rm(dir); }
    });

    it('deadcode excludes framework entry points', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'app.py': `
from celery import Celery
tasks = Celery(__name__)

@app.route('/a')
def route_a():
    return 1

@tasks.task
def task_b():
    return 2

def plain_unused():
    return 3
`
        });
        try {
            const index = idx(dir);
            const dc = index.deadcode();
            const names = dc.map(d => d.name);
            assert.ok(!names.includes('route_a'), 'route_a should be excluded from deadcode');
            assert.ok(!names.includes('task_b'), 'task_b should be excluded from deadcode');
            assert.ok(names.includes('plain_unused'), 'plain_unused should remain in deadcode');
            assert.ok(dc.excludedDecorated >= 2, 'should count excluded decorated');
        } finally { rm(dir); }
    });

    it('deadcode conservatively withholds unknown dotted decorators', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'hooks.py': `
@something.hook
def my_hook_handler():
    return 1

def plain_unused():
    return 2
`
        });
        try {
            const index = idx(dir);
            const dc = index.deadcode();
            const names = dc.map(d => d.name);
            assert.ok(!names.includes('my_hook_handler'),
                'an unknown decorator may be the only runtime-registration evidence');
            assert.ok(names.includes('plain_unused'),
                'function without decorator should remain in deadcode');
            assert.strictEqual(dc.excludedDecorated, 1,
                'the conservative decorator boundary should be disclosed');
        } finally { rm(dir); }
    });

    it('deadcode does NOT exclude Python function with simple (non-dotted) decorator', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'utils.py': `
@staticmethod
def helper():
    return 1

@property
def name():
    return "x"
`
        });
        try {
            const index = idx(dir);
            const dc = index.deadcode();
            const names = dc.map(d => d.name);
            // @staticmethod and @property have no dot — should NOT be detected as framework entry points
            // They may still be excluded for other reasons (exported, etc.), but excludedDecorated should be 0
            assert.strictEqual(dc.excludedDecorated, 0,
                'simple (non-dotted) decorators like @staticmethod and @property should not trigger framework detection');
        } finally { rm(dir); }
    });

    it('deadcode excludes Java method with @Transactional via java-custom-annotation catch-all', () => {
        const dir = tmp({
            'pom.xml': '<project></project>',
            'Service.java': `
public class Service {
    @Transactional
    void processPayment() {
        // framework-managed
    }
}
`
        });
        try {
            const index = idx(dir);
            const dc = index.deadcode();
            const names = dc.map(d => d.name);
            assert.ok(!names.includes('processPayment'),
                '@Transactional method should be excluded from deadcode via java-custom-annotation catch-all');
            assert.ok(dc.excludedDecorated >= 1,
                'should count at least 1 excluded decorated symbol for @Transactional');
        } finally { rm(dir); }
    });

    it('deadcode excludes Java @Override method via isJavaOverride (not entrypoints)', () => {
        const dir = tmp({
            'pom.xml': '<project></project>',
            'Impl.java': `
public class Impl {
    @Override
    public String toString() {
        return "impl";
    }
}
`
        });
        try {
            const index = idx(dir);
            const dc = index.deadcode();
            const names = dc.map(d => d.name);
            // @Override is handled by isJavaOverride in deadcode.js, NOT by entrypoints
            // The function should be excluded either way
            assert.ok(!names.includes('toString'),
                '@Override method should be excluded from deadcode');
        } finally { rm(dir); }
    });

    it('deadcode does NOT exclude Java method with only standard modifiers', () => {
        const dir = tmp({
            'pom.xml': '<project></project>',
            'Utils.java': `
public class Utils {
    public static int compute(int x) {
        return x * 2;
    }
    private void internalHelper() {
        // no annotation, just standard modifiers
    }
}
`
        });
        try {
            const index = idx(dir);
            // include exported to avoid the public/export exclusion hiding the result
            const dc = index.deadcode({ includeExported: true });
            const names = dc.map(d => d.name);
            // Methods with only standard Java modifiers (public, static, private) should NOT
            // be detected as framework entry points. They should appear in deadcode if unused.
            assert.strictEqual(dc.excludedDecorated, 0,
                'standard Java modifiers (public, static, private) should not trigger framework detection');
            assert.ok(names.includes('compute') || names.includes('internalHelper'),
                'methods with only standard modifiers should be candidates for deadcode');
        } finally { rm(dir); }
    });

    it('deadcode does NOT exclude Rust struct with #[derive(Clone)] as framework entry point', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"\nversion = "0.1.0"',
            'src/lib.rs': `
#[derive(Clone, Debug)]
pub struct Config {
    pub name: String,
}

fn unused_helper() -> i32 {
    42
}
`
        });
        try {
            const index = idx(dir);
            const dc = index.deadcode();
            // derive should NOT match the actix pattern (get|post|put|delete|patch|actix_web::main|actix_web::test)
            // So #[derive(Clone)] should not cause framework entry point detection
            // The struct itself is a type (not a function), so it won't appear in deadcode results.
            // The key check: excludedDecorated should be 0 because derive is not a framework annotation.
            assert.strictEqual(dc.excludedDecorated, 0,
                '#[derive(Clone)] should NOT be detected as framework entry point');
            // unused_helper should be detected as dead code
            const names = dc.map(d => d.name);
            assert.ok(names.includes('unused_helper'),
                'unused_helper with no attributes should be in deadcode');
        } finally { rm(dir); }
    });

    it('entrypoints returns empty array for project without frameworks', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'lib.js': 'function add(a, b) { return a + b; }\nmodule.exports = { add };'
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            assert.strictEqual(result.length, 0);
        } finally { rm(dir); }
    });

    it('entrypoints JSON format includes all fields', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'app.py': `
@app.route('/a')
def route_a():
    return 1
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            assert.ok(result.length > 0);
            const json = JSON.parse(output.formatEntrypointsJson(result));
            assert.ok(json.meta.total > 0);
            const ep = json.data.entrypoints[0];
            assert.ok(ep.name, 'should have name');
            assert.ok(ep.file, 'should have file');
            assert.ok(ep.line, 'should have line');
            assert.ok(ep.type, 'should have type');
            assert.ok(ep.framework, 'should have framework');
            assert.ok(ep.confidence, 'should have confidence');
            assert.ok(ep.evidence, 'should have evidence');
        } finally { rm(dir); }
    });

    it('entrypoints text format groups by type', () => {
        const dir = tmp({
            'pom.xml': '<project></project>',
            'Service.java': `
@Service
public class Service {
    @Scheduled(fixedRate = 5000)
    public void cleanup() {}

    @GetMapping("/health")
    public String health() { return "ok"; }
}
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const text = output.formatEntrypoints(result);
            assert.ok(text.includes('Framework Entry Points:'), 'should have header');
        } finally { rm(dir); }
    });

    // ── False positive audit ────────────────────────────────────────────

    it('JS: app.get(string) without callback is NOT an entrypoint', () => {
        // app.get('port') is Express config lookup, not route registration.
        // String literal args don't produce isFunctionReference/isPotentialCallback.
        // File is named middleware.js (not server.js / index.js / cli.js) so the
        // js-cli-main filePath pattern doesn't fire — we want to verify pure
        // callback-pattern false-positive rejection here.
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'src/middleware.js': `
const express = require('express');
const app = express();

const port = app.get('port');
const env = app.get('env');

function startServer() {
    app.listen(port);
}

module.exports = { startServer };
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            assert.strictEqual(result.length, 0,
                'app.get(string) should not produce entrypoints, got: ' +
                result.map(r => r.name).join(', '));
        } finally { rm(dir); }
    });

    it('JS: app.get with inline arrow fn surfaces the route as an anonymous entry', () => {
        // Inline arrow handlers have no symbol name, but the ROUTE is still a
        // framework entry point — endpoints lists it, and entrypoints must
        // agree (one <anonymous> entry per registration line).
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'routes.js': `
const express = require('express');
const app = express();

app.get('/health', (req, res) => { res.json({ ok: true }); });
app.post('/data', (req, res) => { res.json({}); });

module.exports = app;
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const anon = result.filter(r => r.name === '<anonymous>');
            assert.strictEqual(anon.length, 2,
                'each anonymous route registration surfaces once, got: ' +
                result.map(r => `${r.name}@${r.line}`).join(', '));
            assert.ok(anon.every(r => r.framework === 'express' && r.type === 'http'));
            const lines = anon.map(r => r.line).sort((a, b) => a - b);
            assert.deepStrictEqual(lines, [4, 5], 'anchored at the registration lines');
        } finally { rm(dir); }
    });

    it('JS: myMap.get(key) is NOT an entrypoint (receiver mismatch)', () => {
        // Receiver "myMap" does not match express-route pattern /^(app|router|server|fastify)$/i
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'cache.js': `
const myMap = new Map();

function lookup(key) {
    return myMap.get(key);
}

function store(key, value) {
    myMap.set(key, value);
}

module.exports = { lookup, store };
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            assert.strictEqual(result.length, 0,
                'myMap.get() should not match express route pattern, got: ' +
                result.map(r => r.name).join(', '));
        } finally { rm(dir); }
    });

    it('Go: router.Get() does NOT match Gin case-sensitive pattern', () => {
        // Gin uses UPPERCASE methods: GET, POST, etc. The methodPattern is
        // /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|Any|Handle)$/ — case-sensitive.
        // router.Get() (lowercase "et") must NOT match.
        const dir = tmp({
            'go.mod': 'module example.com/test\n\ngo 1.21',
            'main.go': `
package main

type Config struct {
    data map[string]string
}

func (c *Config) Get(key string) string {
    return c.data[key]
}

func main() {
    router := Config{data: map[string]string{"host": "localhost"}}
    val := router.Get("host")
    _ = val
}
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            // "Get" does not match /^(GET|POST|...)$/ (case-sensitive)
            const falsePositives = result.filter(r => r.patternId === 'gin-route');
            assert.strictEqual(falsePositives.length, 0,
                'router.Get() (mixed case) should not match Gin pattern, got: ' +
                falsePositives.map(r => r.name).join(', '));
        } finally { rm(dir); }
    });

    it('Java: public static void main IS a runtime entrypoint, but not a framework one', () => {
        // Java's main() is a runtime entry point (JVM-invoked), parallel to Go's main.
        // It must be detected so reachability for Java projects is non-empty — otherwise
        // every symbol shows as "(unreachable from any entry point)".
        // Spring/JUnit framework annotations are separate and only attach to annotated methods.
        const dir = tmp({
            'pom.xml': '<project></project>',
            'App.java': `
package com.example;

public class App {
    public static void main(String[] args) {
        System.out.println("Hello");
    }

    private void helper() {}
}
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const mainEntrypoints = result.filter(r => r.name === 'main');
            assert.strictEqual(mainEntrypoints.length, 1,
                'Java main() should be detected as a runtime entrypoint');
            assert.strictEqual(mainEntrypoints[0].patternId, 'java-main');
            assert.strictEqual(mainEntrypoints[0].type, 'runtime');
        } finally { rm(dir); }
    });

    it('JS: function named "get" or "post" without route registration is NOT an entrypoint', () => {
        // Functions named after HTTP verbs should not be entrypoints unless
        // they are actually registered with a route-like call pattern.
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'http-utils.js': `
function get(url) {
    return fetch(url);
}

function post(url, data) {
    return fetch(url, { method: 'POST', body: JSON.stringify(data) });
}

function del(url) {
    return fetch(url, { method: 'DELETE' });
}

module.exports = { get, post, del };
`,
            'client.js': `
const { get, post } = require('./http-utils');

async function fetchUsers() {
    return get('/api/users');
}

async function createUser(data) {
    return post('/api/users', data);
}

module.exports = { fetchUsers, createUser };
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            assert.strictEqual(result.length, 0,
                'functions named get/post without route registration should not be entrypoints, got: ' +
                result.map(r => `${r.name}(${r.patternId})`).join(', '));
        } finally { rm(dir); }
    });

    it('Java: @SuppressWarnings and @Deprecated are NOT framework entrypoints', () => {
        // Standard JDK annotations should be excluded from the java-custom-annotation
        // catch-all pattern to avoid false positives in entrypoints detection.
        const dir = tmp({
            'Main.java': `
public class Main {
    @SuppressWarnings("unused")
    private void unusedHelper() {}

    @Deprecated
    public void oldMethod() {}

    @Override
    public String toString() { return "Main"; }
}
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const names = result.map(r => r.name);
            assert.ok(!names.includes('unusedHelper'),
                '@SuppressWarnings should not be a framework entrypoint');
            assert.ok(!names.includes('oldMethod'),
                '@Deprecated should not be a framework entrypoint');
            assert.ok(!names.includes('toString'),
                '@Override should not be a framework entrypoint');
        } finally { rm(dir); }
    });

    // ── False negative audit ──────────────────────────────────────────

    it('JS: app.use(auth, handler) detects BOTH callbacks in middleware chain', () => {
        // Express middleware chain: app.use(auth, handler) has TWO callbacks
        // on the same line. Both should be detected as entrypoints.
        // `use` is in HOF_METHODS (all args are callbacks), so both `auth` and
        // `handler` get isFunctionReference: true via the HOF path.
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'routes.js': `
const express = require('express');
const app = express();

function auth(req, res, next) { next(); }
function handler(req, res) { res.json({}); }

app.use(auth, handler);

module.exports = { auth, handler };
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const names = result.map(r => r.name);
            assert.ok(names.includes('auth'),
                'should detect auth as middleware entrypoint, got: ' + names.join(', '));
            assert.ok(names.includes('handler'),
                'should detect handler as middleware entrypoint, got: ' + names.join(', '));
            assert.ok(result.every(r => r.framework === 'express'));
        } finally { rm(dir); }
    });

    it('JS: app.get("/path", require("./handler")) — route surfaces anonymously', () => {
        // require() returns the module export at runtime, but in the AST it's a
        // call_expression, not an identifier — the handler NAME cannot be
        // attributed. The route itself still surfaces as an <anonymous> entry
        // anchored at the registration line (the handler-name link remains a
        // known limitation).
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'routes.js': `
const express = require('express');
const app = express();

app.get('/path', require('./handler'));
`,
            'handler.js': `
function handleRequest(req, res) { res.json({}); }
module.exports = handleRequest;
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            assert.ok(!result.some(r => r.name === 'handleRequest'),
                'handler name attribution through require() is still out of reach');
            const anon = result.filter(r => r.name === '<anonymous>');
            assert.strictEqual(anon.length, 1,
                'the route registration itself must surface, got: ' +
                result.map(r => `${r.name}@${r.line}`).join(', '));
            assert.strictEqual(anon[0].framework, 'express');
        } finally { rm(dir); }
    });

    it('JS: app.get("/path", function handleRequest(req, res) {}) — inline named handler detected', () => {
        // A named function expression defined inline in argument position has
        // no function-reference record and no indexed symbol — the name is
        // only visible as the enclosingFunction of the handler body's own
        // calls, anchored at the registration line (fix #247).
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'routes.js': `
const express = require('express');
const app = express();

app.get('/path', function handleRequest(req, res) { res.json({}); });
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const entry = result.find(e => e.name === 'handleRequest');
            assert.ok(entry, 'inline named function-expression handler is an entry point');
            assert.strictEqual(entry.framework, 'express');
        } finally { rm(dir); }
    });

    it('Python: function with BOTH @app.route AND @login_required detects as flask entrypoint', () => {
        // Multiple decorators: @app.route matches flask-route, @login_required
        // matches django-view. The first matching pattern (flask-route) wins.
        // The function should appear exactly once with framework=flask.
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'app.py': `
from flask import Flask
app = Flask(__name__)

@app.route('/admin')
@login_required
def admin_panel():
    return 'admin'

def helper():
    return 42
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const names = result.map(r => r.name);
            assert.ok(names.includes('admin_panel'),
                'should detect admin_panel with multiple decorators, got: ' + names.join(', '));
            assert.ok(!names.includes('helper'), 'should not detect plain helper');
            // Should only appear once despite matching two patterns
            const adminEntries = result.filter(r => r.name === 'admin_panel');
            assert.strictEqual(adminEntries.length, 1,
                'should appear exactly once despite multiple decorator matches');
            assert.strictEqual(adminEntries[0].framework, 'flask',
                'should be attributed to flask (first matching pattern)');
        } finally { rm(dir); }
    });

    it('Go: Gin group routes — v1.GET("/users", listUsers) detected', () => {
        // Gin group routes: router.Group("/v1") returns a RouterGroup, commonly
        // assigned to variables like v1, v2, etc. The receiverPattern includes
        // v\d+ to match these common variable names.
        const dir = tmp({
            'go.mod': 'module example.com/test\n\ngo 1.21',
            'main.go': `
package main

import "github.com/gin-gonic/gin"

func listUsers(c *gin.Context) {
    c.JSON(200, []string{})
}

func main() {
    router := gin.Default()
    v1 := router.Group("/v1")
    v1.GET("/users", listUsers)
}
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const names = result.map(r => r.name);
            assert.ok(names.includes('listUsers'),
                'v1.GET should detect listUsers as gin route handler');
            const entry = result.find(r => r.name === 'listUsers');
            assert.strictEqual(entry.framework, 'gin');
            assert.strictEqual(entry.type, 'http');
        } finally { rm(dir); }
    });

    it('Python: @app.route("/path", methods=["GET", "POST"]) with arguments detects correctly', () => {
        // Decorator with arguments: the decorator string includes the arguments
        // (e.g., "app.route('/path', methods=['GET', 'POST'])"), and the flask
        // pattern /^(app|bp|blueprint)\.(route|get|post|put|delete|patch)/ tests
        // the start of the string, so arguments don't interfere.
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'app.py': `
from flask import Flask
app = Flask(__name__)

@app.route('/path', methods=['GET', 'POST'])
def handle():
    return 'ok'

@app.route('/simple')
def simple():
    return 'simple'
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const names = result.map(r => r.name);
            assert.ok(names.includes('handle'),
                'decorator with methods= arg should still be detected, got: ' + names.join(', '));
            assert.ok(names.includes('simple'),
                'simple decorator should be detected, got: ' + names.join(', '));
            // Both should be flask
            assert.ok(result.every(r => r.framework === 'flask'),
                'both should be attributed to flask');
        } finally { rm(dir); }
    });

    it('Go: http.HandleFunc with named handler IS an entrypoint (positive control)', () => {
        // Ensure that legitimate Go route registration is still detected.
        const dir = tmp({
            'go.mod': 'module example.com/test\n\ngo 1.21',
            'main.go': `
package main

import "net/http"

func healthCheck(w http.ResponseWriter, r *http.Request) {
    w.Write([]byte("ok"))
}

func main() {
    http.HandleFunc("/health", healthCheck)
    http.ListenAndServe(":8080", nil)
}
`
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const names = result.map(r => r.name);
            assert.ok(names.includes('healthCheck'),
                'http.HandleFunc with named handler should be detected, got: ' + names.join(', '));
            const ep = result.find(r => r.name === 'healthCheck');
            assert.strictEqual(ep.framework, 'net/http');
            assert.strictEqual(ep.type, 'http');
        } finally { rm(dir); }
    });

    // BUG M2: gin's library code `group.GET(relativePath, handler)` (where
    // `relativePath` and `handler` are local parameters, not project symbols)
    // must NOT be classified as HTTP routes — only project-defined symbols can
    // be entry points. This aligns with bridge.js's extractServerRoutes.
    it('BUG M2: Go library code with non-symbol callbacks is not flagged as HTTP route', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\n\ngo 1.21',
            // Mimics gin's routergroup.go staticFileHandler pattern: the call
            // `group.GET(relativePath, handler)` uses LOCAL PARAMETERS, not
            // project-defined functions. There is no project symbol named
            // `relativePath` or `handler`, so neither should appear in HTTP Routes.
            'lib.go': `package lib

type RouterGroup struct{}

func (group *RouterGroup) GET(path string, handlers ...interface{}) {}

// Library implementation — relativePath is a parameter, NOT a project function.
func (group *RouterGroup) staticFileHandler(relativePath string, handler func()) {
    group.GET(relativePath, handler)
}
`,
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const httpEntries = result.filter(r => r.type === 'http');
            const httpNames = httpEntries.map(r => r.name);
            assert.ok(!httpNames.includes('relativePath'),
                'parameter `relativePath` must not be flagged as HTTP route handler');
            assert.ok(!httpNames.includes('handler'),
                'parameter `handler` must not be flagged as HTTP route handler');
        } finally { rm(dir); }
    });

    // BUG M2 (positive control): when the call HAS a literal-string path AND
    // the handler resolves to a project symbol, the route IS detected.
    it('BUG M2 (positive control): named handler with literal path IS detected', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\n\ngo 1.21',
            'main.go': `package main

import "net/http"

func healthHandler(w http.ResponseWriter, r *http.Request) {}

func main() {
    http.HandleFunc("/health", healthHandler)
}
`,
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const httpNames = result.filter(r => r.type === 'http').map(r => r.name);
            assert.ok(httpNames.includes('healthHandler'),
                'named handler with literal path should be detected; got: ' + httpNames.join(', '));
        } finally { rm(dir); }
    });

    // BUG M5: Express dual-purpose API — 1-arg `app.get('env')` is a config
    // getter, not a route registration. Only ≥2-arg .get() calls are routes.
    it('BUG M5: Express 1-arg app.get("env") (config getter) is NOT a route', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.js': `
const express = require('express');
const app = express();

function listUsers(req, res) { res.json([]); }

// Real route registration (2 args)
app.get('/users', listUsers);

// Config getter (1 arg) — must NOT be a route
const isTest = app.get('env') === 'test';
`,
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const httpEntries = result.filter(r => r.type === 'http');
            const httpNames = httpEntries.map(r => r.name);
            assert.ok(httpNames.includes('listUsers'),
                'real route handler should be detected: ' + httpNames.join(', '));
            // The config-getter call must not produce any spurious route entry.
            // (No symbol named 'env' or 'isTest' exists, so the easiest check is
            // counting HTTP entries — only one route exists.)
            assert.strictEqual(httpEntries.length, 1,
                `expected exactly 1 HTTP entry (listUsers), got ${httpEntries.length}: ` + httpNames.join(', '));
        } finally { rm(dir); }
    });

    // BUG M5 (bridge.js): app.get("/path", handler) is a route, app.get("env") is not.
    it('BUG M5: bridge.js endpoints excludes 1-arg app.get() config getter', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.js': `
const express = require('express');
const app = express();

app.get('/users', (req, res) => res.json([]));
const x = app.get('env');
`,
        });
        try {
            const index = idx(dir);
            const { extractServerRoutes } = require('../core/bridge');
            const routes = extractServerRoutes(index);
            // Only 1 route expected — the 2-arg .get('/users', handler) call.
            // The 1-arg .get('env') is a config getter and must be skipped.
            assert.strictEqual(routes.length, 1,
                `expected 1 route (got: ${routes.length}); routes: ${JSON.stringify(routes.map(r => `${r.method} ${r.path}`))}`);
            assert.strictEqual(routes[0].path, '/users');
        } finally { rm(dir); }
    });

    // BUG M6: shebang/CLI files — only the actual entry function (main, default
    // export, top-level invocation target) should be marked as a runtime entry.
    // Helpers defined in the same file must NOT all be marked as entry points.
    it('BUG M6: cli.js with main() and helper() — only main is an entry', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            // 'cli.js' matches js-cli-main filePath pattern
            'cli.js': `#!/usr/bin/env node

function helper() { return 1; }
function moreHelper() { return 2; }

function main() {
    helper();
    moreHelper();
}

main();
`,
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            // Filter to runtime entries (file-level pattern matches)
            const cliEntries = result.filter(r =>
                r.file.endsWith('cli.js') && r.framework === 'node' && r.type === 'runtime'
            );
            const cliNames = cliEntries.map(r => r.name);
            assert.ok(cliNames.includes('main'),
                '`main` should be a runtime entry: ' + cliNames.join(', '));
            assert.ok(!cliNames.includes('helper'),
                '`helper` should NOT be a runtime entry (over-classification): ' + cliNames.join(', '));
            assert.ok(!cliNames.includes('moreHelper'),
                '`moreHelper` should NOT be a runtime entry: ' + cliNames.join(', '));
        } finally { rm(dir); }
    });

    // BUG M6 (default export variant): when the file exports a default function,
    // that function (not its helpers) should be the entry point.
    it('BUG M6: cli.js with default export — only the export is an entry', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'cli.js': `
function helper() { return 1; }

function entry() {
    helper();
}

module.exports = entry;
`,
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const cliEntries = result.filter(r =>
                r.file.endsWith('cli.js') && r.framework === 'node' && r.type === 'runtime'
            );
            const cliNames = cliEntries.map(r => r.name);
            // helper should not be marked as entry; entry (or default-export) should be
            assert.ok(!cliNames.includes('helper'),
                '`helper` should NOT be a runtime entry: ' + cliNames.join(', '));
        } finally { rm(dir); }
    });
});

// ============================================================================
// BUG-1: impact text output must surface structural pattern flags
// (inLoop / inTry / inCallback / inTestCase) — they were already in the JSON
// shape and in verify text but were dropped from the impact text formatter.
// ============================================================================
describe('BUG-1: impact text surfaces structural call-site patterns', () => {
    const { execute } = require('../core/execute');

    it('reports `in loop` when callsite is inside a for/while loop', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': `function helper(x) { return x + 1; }\nmodule.exports = { helper };\n`,
            'app.js': `const { helper } = require('./lib');\nfunction run(items) {\n  for (const i of items) {\n    helper(i);\n  }\n}\nmodule.exports = { run };\n`
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'impact', { name: 'helper' });
            assert.ok(r.ok, 'impact should succeed');
            assert.ok(r.result.patterns.inLoop > 0, `JSON shape must already have inLoop>0; got ${r.result.patterns.inLoop}`);
            const text = output.formatImpact(r.result);
            assert.match(text, /in loop/i, `text output should surface "in loop": ${text}`);
        } finally { rm(dir); }
    });

    it('reports `in try` when callsite is inside try block', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': `function helper(x) { return x; }\nmodule.exports = { helper };\n`,
            'app.js': `const { helper } = require('./lib');\nfunction safe(x) {\n  try {\n    return helper(x);\n  } catch (e) { return null; }\n}\nmodule.exports = { safe };\n`
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'impact', { name: 'helper' });
            assert.ok(r.ok, 'impact should succeed');
            assert.ok(r.result.patterns.inTry > 0, `JSON shape must already have inTry>0; got ${r.result.patterns.inTry}`);
            const text = output.formatImpact(r.result);
            assert.match(text, /in try/i, `text output should surface "in try": ${text}`);
        } finally { rm(dir); }
    });

    it('omits zero-count pattern flags from text (no false positives)', () => {
        // helper called only at top-level — none of the structural flags should fire.
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': `function helper(x) { return x; }\nmodule.exports = { helper };\n`,
            'app.js': `const { helper } = require('./lib');\nfunction main() { return helper(1); }\nmodule.exports = { main };\n`
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'impact', { name: 'helper' });
            assert.ok(r.ok, 'impact should succeed');
            const text = output.formatImpact(r.result);
            assert.ok(!/in loop/i.test(text), `text output should not say "in loop" when count is 0: ${text}`);
            assert.ok(!/in try/i.test(text), `text output should not say "in try" when count is 0: ${text}`);
            assert.ok(!/in callback/i.test(text), `text output should not say "in callback" when count is 0: ${text}`);
            assert.ok(!/in test/i.test(text), `text output should not say "in test" when count is 0: ${text}`);
        } finally { rm(dir); }
    });
});

describe('fix: entrypoints agrees with endpoints on framework identity', () => {
    const { execute } = require('../core/execute');

    it('labels @app.get as fastapi when the file imports fastapi', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'api.py': 'from fastapi import FastAPI\napp = FastAPI()\n\n@app.get("/g")\ndef read_g():\n    return {"g": 1}\n',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const route = result.find(r => r.name === 'read_g');
            assert.ok(route, 'route handler detected');
            assert.strictEqual(route.framework, 'fastapi',
                `endpoints reports fastapi for this file — entrypoints must agree, got ${route.framework}`);
        } finally { rm(dir); }
    });

    it('keeps flask attribution when the file imports flask (fix #245 control)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'web.py': 'from flask import Flask\napp = Flask(__name__)\n\n@app.route("/")\ndef home():\n    return "hi"\n\n@app.get("/about")\ndef about_page():\n    return "about"\n',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            assert.ok(result.every(r => r.framework === 'flask'),
                'both decorators stay flask: ' + result.map(r => `${r.name}:${r.framework}`).join(', '));
        } finally { rm(dir); }
    });

    it('detects pytest-convention test functions like Go Test*', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'api.py': 'def test_something():\n    assert 1 == 1\n\ndef pytest_configure(config):\n    pass\n\ndef regular():\n    pass\n',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', { includeTests: true });
            assert.ok(ok);
            const names = result.filter(r => r.type === 'test').map(r => r.name);
            assert.ok(names.includes('test_something'), `got: ${names}`);
            assert.ok(names.includes('pytest_configure'));
            assert.ok(!names.includes('regular'));
        } finally { rm(dir); }
    });

    it('detects django management commands by module path', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'myapp/management/commands/sync_data.py':
                'from django.core.management.base import BaseCommand\n\nclass Command(BaseCommand):\n    def handle(self, *args, **options):\n        pass\n',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', {});
            assert.ok(ok);
            const handle = result.find(r => r.name === 'handle');
            assert.ok(handle, 'Command.handle detected: ' + result.map(r => r.name).join(', '));
            assert.strictEqual(handle.framework, 'django');
            assert.strictEqual(handle.type, 'cli');
        } finally { rm(dir); }
    });

    it('detects C test-convention entry points', () => {
        const dir = tmp({
            'main.c': 'int test_parse(void) { return 0; }\nint helper(void) { return 1; }\n',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'entrypoints', { includeTests: true });
            assert.ok(ok);
            const names = result.filter(r => r.type === 'test').map(r => r.name);
            assert.ok(names.includes('test_parse'), `got: ${names}`);
            assert.ok(!names.includes('helper'));
        } finally { rm(dir); }
    });
});

describe('fix: entrypoints excludes test files by default', () => {
    const { execute } = require('../core/execute');

    it('hides test-file routes by default; --include-tests restores them', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'server.js': [
                "const express = require('express');",
                'const app = express();',
                "app.get('/real', function realRoute(req, res) { res.send('ok'); });",
            ].join('\n'),
            'test/routes.test.js': [
                "const express = require('express');",
                'const app = express();',
                "app.get('/fixture', function fixtureRoute(req, res) { res.send('t'); });",
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = execute(index, 'entrypoints', {}).result;
            assert.ok(def.some(e => e.name === 'realRoute'), 'production route kept');
            assert.ok(!def.some(e => e.file.startsWith('test/')),
                'test-file entries hidden by default: ' + def.map(e => e.file).join(', '));

            const withTests = execute(index, 'entrypoints', { includeTests: true }).result;
            assert.ok(withTests.some(e => e.name === 'fixtureRoute'),
                '--include-tests restores test-file entries');

            const explicit = execute(index, 'entrypoints', { excludeTests: true }).result;
            assert.deepStrictEqual(
                explicit.map(e => `${e.file}:${e.line}:${e.name}`),
                def.map(e => `${e.file}:${e.line}:${e.name}`),
                '--exclude-tests is the explicit spelling of the default');
        } finally { rm(dir); }
    });
});

describe('fix #282: router mount-prefix composition (endpoints)', () => {
    const { extractServerRoutes } = require('../core/bridge');

    it('FastAPI: APIRouter(prefix=) and include_router(prefix=) both apply', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': [
                'from fastapi import APIRouter',
                '',
                'router = APIRouter(prefix="/api/things", tags=["t"])',
                '',
                '@router.get("/list")',
                'def list_things():',
                '    return []',
            ].join('\n'),
            'b.py': [
                'from fastapi import APIRouter',
                '',
                'router = APIRouter()',
                '',
                '@router.get("/items")',
                'def list_items():',
                '    return []',
            ].join('\n'),
            'app.py': [
                'from fastapi import FastAPI',
                '',
                'import a',
                'import b',
                '',
                'app = FastAPI()',
                'app.include_router(a.router)',
                'app.include_router(b.router, prefix="/api/v2")',
            ].join('\n'),
        });
        try {
            const routes = extractServerRoutes(idx(dir));
            const paths = routes.map(r => r.path);
            assert.ok(paths.includes('/api/things/list'),
                `constructor prefix must apply, got: ${paths}`);
            assert.ok(paths.includes('/api/v2/items'),
                `include_router prefix must apply, got: ${paths}`);
            const prefixed = routes.find(r => r.path === '/api/things/list');
            assert.strictEqual(prefixed.mountPrefix, '/api/things');
        } finally { rm(dir); }
    });

    it('FastAPI: nested include_router chains compose transitively', () => {
        const dir = tmp({
            'requirements.txt': '',
            'sub.py': [
                'from fastapi import APIRouter',
                '',
                'router = APIRouter(prefix="/inner")',
                '',
                '@router.get("/leaf")',
                'def leaf():',
                '    return []',
            ].join('\n'),
            'mid.py': [
                'from fastapi import APIRouter',
                'from sub import router as sub_router',
                '',
                'router = APIRouter(prefix="/mid")',
                'router.include_router(sub_router, prefix="/nested")',
                '',
                '@router.get("/direct")',
                'def direct():',
                '    return []',
            ].join('\n'),
            'app.py': [
                'from fastapi import FastAPI',
                '',
                'import mid',
                '',
                'app = FastAPI()',
                'app.include_router(mid.router, prefix="/api")',
            ].join('\n'),
        });
        try {
            const paths = extractServerRoutes(idx(dir)).map(r => r.path);
            assert.ok(paths.includes('/api/mid/direct'), `got: ${paths}`);
            assert.ok(paths.includes('/api/mid/nested/inner/leaf'),
                `three-hop chain must compose, got: ${paths}`);
        } finally { rm(dir); }
    });

    it('Flask: register_blueprint url_prefix REPLACES the blueprint prefix', () => {
        const dir = tmp({
            'requirements.txt': '',
            'views.py': [
                'from flask import Blueprint',
                '',
                'bp = Blueprint("views", __name__, url_prefix="/pages")',
                '',
                '@bp.get("/home")',
                'def home():',
                '    return ""',
            ].join('\n'),
            'app.py': [
                'from flask import Flask',
                '',
                'from views import bp',
                '',
                'app = Flask(__name__)',
                'app.register_blueprint(bp, url_prefix="/site")',
            ].join('\n'),
        });
        try {
            const paths = extractServerRoutes(idx(dir)).map(r => r.path);
            assert.ok(paths.includes('/site/home'),
                `explicit url_prefix overrides the constructor one, got: ${paths}`);
            assert.ok(!paths.includes('/site/pages/home'),
                'Flask register_blueprint prefixes must not compose');
        } finally { rm(dir); }
    });

    it('Flask: register_blueprint without url_prefix keeps the blueprint prefix', () => {
        const dir = tmp({
            'requirements.txt': '',
            'views.py': [
                'from flask import Blueprint',
                '',
                'bp = Blueprint("views", __name__, url_prefix="/pages")',
                '',
                '@bp.get("/home")',
                'def home():',
                '    return ""',
            ].join('\n'),
            'app.py': [
                'from flask import Flask',
                '',
                'from views import bp',
                '',
                'app = Flask(__name__)',
                'app.register_blueprint(bp)',
            ].join('\n'),
        });
        try {
            const paths = extractServerRoutes(idx(dir)).map(r => r.path);
            assert.ok(paths.includes('/pages/home'), `got: ${paths}`);
        } finally { rm(dir); }
    });

    it('Express: same-file app.use mounts prefix local routers', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'users.js': [
                "const express = require('express');",
                'const router = express.Router();',
                '',
                "router.get('/list', function listUsers(req, res) { res.json([]); });",
                '',
                'module.exports = router;',
            ].join('\n'),
            'app.js': [
                "const express = require('express');",
                "const usersRouter = require('./users');",
                '',
                'const app = express();',
                'const admin = express.Router();',
                "admin.get('/stats', function adminStats(req, res) { res.json({}); });",
                '',
                "app.use('/api/users', usersRouter);",
                "app.use('/admin', admin);",
            ].join('\n'),
        });
        try {
            const paths = extractServerRoutes(idx(dir)).map(r => r.path);
            assert.ok(paths.includes('/api/users/list'),
                `cross-file mount must apply, got: ${paths}`);
            assert.ok(paths.includes('/admin/stats'),
                `same-file mount must apply, got: ${paths}`);
        } finally { rm(dir); }
    });

    it('unresolvable mounts leave routes at their bare path (no invention)', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': [
                'from fastapi import APIRouter',
                '',
                'router = APIRouter()',
                '',
                '@router.get("/loose")',
                'def loose():',
                '    return []',
            ].join('\n'),
        });
        try {
            const routes = extractServerRoutes(idx(dir));
            assert.strictEqual(routes[0].path, '/loose');
            assert.strictEqual(routes[0].mountPrefix, undefined);
        } finally { rm(dir); }
    });
});

describe('deps resource reads', () => {
    it('finds a file URL at a Node reader in either direction and keeps module import counts independent', () => {
        const dir = tmp({
            'ui/page.html': '<button>Open</button>',
            'mock.mjs': [
                "import fs from 'node:fs';",
                'fs.readFileSync = () => "";',
                "export const contents = fs.readFileSync(new URL('./ui/page.html', import.meta.url));",
            ].join('\n'),
            'app.mjs': [
                "import {readFile as read} from 'node:fs/promises';",
                "const view = new URL('./ui/page.html', import.meta.url);",
                'export const load = () => read(view);',
                'export const shadow = read => read(view);',
                "export const cwdRelative = () => read('ui/page.html');",
                "export const unrelated = loader => loader.readFile(view);",
                "export const dynamic = name => read(new URL(name, import.meta.url));",
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const { execute } = require('../core/execute');
            const deps = (file, direction) => execute(index, 'deps', { file, direction }).result;
            const expected = [{ file: 'app.mjs', line: 3, column: 26, reader: 'readFile', resource: 'ui/page.html', pathLine: 2 }];
            assert.deepStrictEqual(deps('ui/page.html', 'importers').resourceReads, expected);
            assert.deepStrictEqual(deps('app.mjs', 'imports').resourceReads, expected);
            const both = deps('ui/page.html', 'both');
            assert.deepStrictEqual(both.graph.importers.edges, []);
            const text = require('../core/output').formatPublicText('deps', both);
            assert.match(text, /LOADED AS A RESOURCE[\s\S]*app\.mjs:3.*ui\/page\.html.*app\.mjs:2/);
            assert.strictEqual(deps('app.mjs', 'importers').resourceReads, undefined);
            assert.strictEqual(deps('ui/page.html', 'imports').resourceReads, undefined);
        } finally { rm(dir); }
    });
});
