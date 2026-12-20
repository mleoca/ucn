'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { tmp, rm, idx, runCli, McpClient } = require('./helpers');
const { execute } = require('../core/execute');
const { formatPlan, formatPlanJson } = require('../core/output');

function rename(files, name = 'compute', renameTo = 'run') {
    const dir = tmp(files);
    try {
        const done = execute(idx(dir), 'plan', { name, renameTo, includeTests: true });
        assert.ok(done.ok, done.error);
        assert.ok(done.result.found && !done.result.error, done.result.error);
        return done.result;
    } finally { rm(dir); }
}

function withheld(plan, reason, location) {
    const text = formatPlan(plan);
    assert.ok(plan.totalChanges > 0, text);
    assert.strictEqual(plan.totalChanges, plan.changes.length);
    assert.ok(plan.changes.every(change => change.needsReview && !change.newExpression), text);
    assert.ok(plan.changes.some(change => change.reviewReason === reason), text);
    assert.strictEqual(plan.changeSummary.reviewRequired, plan.totalChanges + plan.totalReviewItems, text);
    assert.ok(text.includes(location), text);
    assert.ok(!text.includes('Rename to:'), text);
    const json = JSON.parse(formatPlanJson(plan));
    assert.strictEqual(json.meta.complete, false);
    assert.ok(json.data.changes.every(change => !change.newExpression));
}

function editable(plan) {
    const text = formatPlan(plan);
    assert.ok(plan.changes.some(change => change.newExpression), text);
    assert.ok(!plan.changes.some(change => change.reviewReason?.startsWith('rename-target-')), text);
}

describe('fix #984: a script rename includes the binding context of inline handlers', () => {
    const script = '<script>function compute(x){return x+1}</script>';
    const handler = body => '<button onclick="' + body + '">Run</button>';
    const check = (body, prefix = script + '\n') =>
        rename({ 'page.html': prefix + body }, 'page.html:1:compute');

    it('keeps exact handler edits and leaves comments, strings and unrelated receivers alone', () => {
        const body = "const label='😀 compute()'; obj.compute(); return (compute)(2)";
        const plan = check(handler(body));
        editable(plan);
        const call = plan.changes.find(c => c.line === 2);
        assert.strictEqual(call.newExpression, handler(body.replace('(compute)', '(run)')));
        editable(check(handler('return compute(&quot;&#x1f34e;&quot;)')));
        editable(check('<script>function use(){return compute(2)}</script>'));
    });

    it('withholds partial edits for event references and local destinations', () => {
        for (const body of [
            'const run=()=>99; return compute(1)',
            'function test(run){return compute(1)} test()',
            'function test(ru\\u006e){return compute(1)} test()',
            'return typeof run === \'function\' ? run() : compute(1)',
            'return compute.call(null,1)',
            'return [3].map(compute)',
            'return co\\u006dpute(3)',
            'return c&#111;mpute(3)',
            'return compute(1',
        ]) withheld(check(handler(body)), 'ambiguous-binding', 'page.html:2');
    });

    it('recognizes classic globals in handlers, neighboring modules and computed properties', () => {
        for (const body of [
            handler('return window.compute(1)'),
            handler('return globalThis[\'compute\'](1)'),
            '<script type="module">self.compute(1)</script>',
            '<script type="module">const root=globalThis; root.compute(2)</script>',
            '<script type="module">typeof run === "function" ? run() : compute(1)</script>',
            '<script type="module">const run=()=>4; compute(1)</script>',
            '<script>compute(1);compute=()=>9</script>',
            '<script type="module">compute(1);compute=()=>9</script>',
        ]) withheld(check(body), 'ambiguous-binding', 'page.html:2');
        const module = '<script type="module">function compute(x){return x+1}</script>\n';
        editable(check(handler('return globalThis.compute(1)'), module));
    });

    it('catches same-row shadowed edits and an alias consumed after a reviewed declaration', () => {
        const caller = '<script>function use(){const compute=()=>7; return (0,compute)()}</script>';
        const plan = check(caller, script);
        for (const change of plan.changes) if (change.newExpression) {
            assert.ok(change.newExpression.includes('(0,compute)()'));
        }
        withheld(check('<script>const f=compute;f(2)</script>', script), 'ambiguous-binding', 'page.html:1');
    });
});

describe('fix #986: a C or C++ macro can capture a proposed name at an edited token', () => {
    const fn = 'int compute(int x){return x+1;}\nint other(int x){return x+4;}\n';
    const call = 'int use(void){return compute /* value */ (3);}\n';
    const define = '#define run(x) other(x)\n';
    for (const ext of ['c', 'cpp']) {
        const file = 'app.' + ext;
        it(ext + ' checks the macro at the caller even when the declaration is unaffected', () => {
            for (const [prefix, line] of [
                [define, 4], ['#define run other\n', 4],
                [define + '#if 0\n#undef run\n#endif\n', 7],
                ['#if 0\n#else\n' + define + '#endif\n', 7],
                ['#if OPTION\n' + define + '#endif\n', 6],
            ]) withheld(rename({ [file]: fn + prefix + call }), 'rename-target-capture', file + ':' + line);
        });

        it(ext + ' follows earlier includes in either direction', () => {
            const include = '#include "macro.h"\n';
            const config = { 'macro.h': define, 'bridge.h': include };
            withheld(rename({ [file]: fn + '#include "bridge.h"\n' + call, ...config }),
                'rename-target-capture', file + ':4');
            withheld(rename({ [file]: fn + include + '#include "call.h"\n', 'call.h': call, ...config }),
                'rename-target-capture', 'call.h:1');
            editable(rename({ [file]: fn + call + include, ...config }));
        });

        it(ext + ' permits inactive, unrelated and non-invoked function-like macros', () => {
            for (const source of [
                fn + call + define, fn + define + '#undef run\n' + call,
                fn + '#if 0\n' + define + '#endif\n' + call, fn + '/*\n' + define + '*/\n' + call,
                fn + define + call.replace('compute', '(compute)'),
            ]) editable(rename({ [file]: source, 'unused.h': define }));
        });
    }
});

describe('fix #877: computed member candidates follow the current inheritance graph', () => {
    it('rechecks a changed class and its bases after a cache load or incremental build', () => {
        const { clearProjectCache } = require('../core/cache');
        const { ProjectIndex } = require('../core/project');
        const source = base => 'import {A} from "./api.js";\nexport class B' + base + ' { ["run"]() {} }';
        const dir = tmp({ 'api.js': 'export class A { compute(){} }', 'other.js': source('') });
        const plan = index => execute(index, 'plan', { name: 'compute', renameTo: 'run' }).result;
        const build = index => index.build(null, { quiet: true, workers: 1 });
        try {
            const live = idx(dir);
            editable(plan(live));
            live.saveCache();
            const loaded = new ProjectIndex(dir);
            assert.ok(loaded.loadCache());
            editable(plan(loaded));
            fs.writeFileSync(path.join(dir, 'other.js'), source(' extends A'));
            for (const index of [live, loaded]) {
                build(index);
                withheld(plan(index), 'rename-target-capture', 'other.js:2');
            }
            live.saveCache();
            assert.ok(loaded.loadCache());
            withheld(plan(loaded), 'rename-target-capture', 'other.js:2');
            fs.writeFileSync(path.join(dir, 'other.js'), source(''));
            build(loaded);
            editable(plan(loaded));
        } finally { clearProjectCache(dir); rm(dir); }
    });
});

describe('fix #876: JavaScript class destinations use their runtime names', () => {
    for (const ext of ['js', 'jsx', 'ts', 'tsx', 'html']) {
        it('recognizes special, quoted and escaped members in .' + ext, () => {
            const file = 'rates.' + ext;
            const source = (body, to = 'run') => rename({
                [file]: ext === 'html' ? '<header>💳</header>\n<script>' + body + '</script>' : body,
            }, 'compute', to);
            const firstLine = ext === 'html' ? 2 : 1;
            const conflict = (plan, line = 0) => withheld(plan, 'rename-target-conflict', file + ':' + (firstLine + line));
            conflict(source('class A { compute(){} }\nnew A().compute()', 'constructor'));
            conflict(source('class A { static compute(){} }\nA.compute()', 'prototype'));
            conflict(source('class A { static compute = 1; }', 'constructor'));
            const staticConstructor = source('class A { static compute(){} }\nA.compute()', 'constructor');
            if (ext === 'ts' || ext === 'tsx') conflict(staticConstructor);
            else editable(staticConstructor);
            editable(source('class A {compute(){} }\nnew A().compute()', 'prototype'));
            editable(source('function compute(){}\ncompute()', 'constructor'));
            for (const key of ['"run"', '["run"]', '[`run`]', 'r\\u0075n', '["r\\x75n"]']) {
                conflict(source('class A { compute(){}\n' + key + '(){} }\nnew A().compute()'), 1);
            }
            conflict(source('const key = "run";\nclass A { compute(){}\n[key](){} }'), 2);
            editable(source('const key = "other";\nclass A { compute(){}\n[key](){} }'));
        });
    }

    it('checks both directions of inheritance while separating static, private and unrelated slots', () => {
        const renameClass = (base, child) => rename({ 'base.js': 'export class A { ' + base + ' }',
            'child.js': 'import {A} from "./base.js";\nexport class B extends A { ' + child + ' }' });
        withheld(renameClass('compute(){}', '["run"](){}'), 'rename-target-capture', 'child.js:2');
        withheld(renameClass('"run" = 1;', 'compute(){}'), 'rename-target-capture', 'base.js:1');
        withheld(renameClass('static compute(){}', 'static get ["run"](){return 1}'),
            'rename-target-capture', 'child.js:2');
        editable(renameClass('compute(){}', 'static get ["run"](){return 1}'));
        editable(renameClass('static compute(){}', 'get ["run"](){return 1}'));
        editable(rename({ 'app.js': 'class A { compute(){} #run(){} }\nclass B { ["run"](){} }' }));
    });
});

describe('fix #812: Java file moves require a free destination on disk', () => {
    it('protects paths excluded by the project or ignored by Git', () => {
        for (const config of [{ '.ucn.json': '{"exclude":["After.java"]}' }, { '.gitignore': 'After.java\n' }]) {
            const plan = rename({ ...config, 'Before.java': 'public class Before {}',
                'After.java': 'class KeepMe {}', 'Use.java': 'class Use { Before field; }' }, 'Before', 'After');
            withheld(plan, 'rename-target-conflict', 'After.java');
            assert.ok(!plan.fileRenames?.length);
        }
    });

    it('checks directory entries created since indexing, including dangling links', () => {
        const dir = tmp({ 'Before.java': 'public class Before {}' });
        try {
            const index = idx(dir);
            const plan = renameTo => execute(index, 'plan', { name: 'Before', renameTo }).result;
            const target = path.join(dir, 'After.java');
            editable(plan('After'));
            editable(plan('before'));
            fs.mkdirSync(target);
            withheld(plan('After'), 'rename-target-conflict', 'After.java');
            fs.rmdirSync(target);
            fs.linkSync(path.join(dir, 'Before.java'), target);
            withheld(plan('After'), 'rename-target-conflict', 'After.java');
            fs.unlinkSync(target);
            if (process.platform !== 'win32') {
                fs.symlinkSync('absent.java', target);
                withheld(plan('After'), 'rename-target-conflict', 'After.java');
                fs.unlinkSync(target);
            }
            editable(plan('After'));
        } finally { rm(dir); }
    });
});

describe('fix #796: a rename checks the binding at its destination', () => {
    // All these programs call compute(3) for 4. A parameter supplied with
    // x => x+5 silently changes that result to 8 if we replace the call.
    const captures = {
        'app.js': 'function compute(x){return x+1}\nfunction wrap(run){return compute(3)}',
        'app.ts': 'function compute(x:number){return x+1}\nfunction wrap(run:(x:number)=>number){return compute(3)}',
        'app.tsx': 'function compute(x:number){return x+1}\nfunction wrap(run:(x:number)=>number){return compute(3)}',
        'app.html': '<script>function compute(x){return x+1}\nfunction wrap(run){return compute(3)}</script>',
        'app.py': 'def compute(x): return x+1\ndef wrap(run): return compute(3)',
        'app.go': 'package main\nfunc compute(x int)int{return x+1}\nfunc wrap(run func(int)int)int{return compute(3)}',
        'app.rs': 'fn compute(x:i32)->i32{x+1}\nfn wrap(run:fn(i32)->i32)->i32{compute(3)}',
        'app.c': 'int compute(int x){return x+1;}\nint wrap(int (*run)(int)){return compute(3);}',
        'app.cpp': 'int compute(int x){return x+1;}\nint wrap(int (*run)(int)){return compute(3);}',
        'app.cs': 'class A { static int compute(int x)=>x+1;\nstatic int wrap(System.Func<int,int> run)=>compute(3); }',
    };
    for (const [file, source] of Object.entries(captures)) {
        it(file + ' refuses a destination that captures the renamed call', () => {
            const plan = rename({ [file]: source });
            withheld(plan, 'rename-target-capture', file + ':' + source.split('\n').length);
            assert.strictEqual(plan.totalChanges, 2);
            editable(rename({ [file]: source }, 'compute', 'unrelated'));
        });
    }

    const duplicates = {
        'app.js': 'function compute(){}\nfunction run(){}\ncompute()',
        'app.ts': 'function compute(){}\nfunction run(){}\ncompute()',
        'app.py': 'def compute(): return 1\ndef run(): return 2\ncompute()',
        'app.go': 'package main\nfunc compute(){}\nfunc run(){}\nfunc wrap(){compute()}',
        'app.rs': 'fn compute(){}\nfn run(){}\nfn main(){compute()}',
        'app.c': 'void compute(void){}\nvoid run(void){}\nvoid wrap(void){compute();}',
        'app.cpp': 'void compute(){}\nvoid run(){}\nvoid wrap(){compute();}',
        'app.cs': 'class A { void compute(){}\nvoid run(){}\nvoid wrap(){compute();} }',
        'App.java': 'class App {void compute(){}\nvoid run(){}\nvoid wrap(){compute();} }',
    };
    for (const [file, source] of Object.entries(duplicates)) {
        it(file + ' retains both required edits when another declaration already owns the name', () => {
            const plan = rename({ [file]: source });
            withheld(plan, 'rename-target-conflict', file + ':' + (file === 'app.go' ? 3 : 2));
            assert.strictEqual(plan.changeSummary.definitions, 1);
            assert.strictEqual(plan.changeSummary.calls, 1);
        });
    }

    it('guards every proposed token even when merged with another edit on a line', () => {
        withheld(rename({ 'a.js': 'function compute(){return 1} function use(run){return compute()} compute()' }),
            'rename-target-capture', 'a.js:1');
    });

    it('guards destination references that the new declaration would capture', () => {
        withheld(rename({ 'a.py': 'def compute(): return 1\ndef show(): print(42)\ncompute()' }, 'compute', 'print'),
            'rename-target-capture', 'a.py:2');
    });

    it('checks nested declarations in their own binding scope', () => {
        withheld(rename({ 'a.js': 'function outer(run){\n function compute(){return 1}\n return compute();\n}' }),
            'rename-target-conflict', 'a.js:1');
        const inner = 'function wrap(){function compute(){return 1}\n return compute()';
        const outer = 'const run=()=>2;\n';
        editable(rename({ 'a.js': outer + inner + '}' }));
        withheld(rename({ 'a.js': outer + inner + '+run()}' }), 'rename-target-capture', 'a.js:3');
    });

    it('checks the receiver hierarchy but keeps independent fields and methods apart', () => {
        withheld(rename({ 'A.java': 'class A { int compute(int x){return 1;} }\n' +
            'class B extends A { int run(int x){return 2;} }\n' +
            'class C {int wrap(){return new B().compute(3);}}' }), 'rename-target-capture', 'A.java:2');
        withheld(rename({ 'a.py': 'class Base:\n def run(self):return 2\n' +
            'class Sub(Base):\n def compute(self):return 1\nprint(Sub().run())' }),
        'rename-target-capture', 'a.py:2');
        editable(rename({ 'A.java': 'class A { static int compute(int x){return 1;} static int run = 3; }' }));
        const field = 'class A { #compute = 1; #run = 2; wrap(){ return this.#compute } }';
        withheld(rename({ 'a.js': field }, '#compute'), 'rename-target-conflict', 'a.js:1');
        editable(rename({ 'a.js': field.replace('#run', 'run') }, '#compute'));
    });

    it('checks type parameters and both spaces of a TypeScript class', () => {
        withheld(rename({ 'a.ts': 'type run = string;\nclass compute {}\nconst x:compute = new compute()' }),
            'rename-target-conflict', 'a.ts:1');
        withheld(rename({ 'a.ts': 'class compute {}\nfunction wrap<run>(x:compute){return x}' }),
            'rename-target-capture', 'a.ts:2');
        editable(rename({ 'a.ts': 'class compute {}\nfunction wrap(run:string,x:compute){return x}' }));
    });

    it('distinguishes disjoint overloads and intersecting optional arities', () => {
        for (const [file, source] of Object.entries({
            'A.java': 'class A { int compute(int x){return 1;} int run(){return 2;} int wrap(){return run()+compute(1);} }',
            'a.cs': 'class A { int compute(int x){return 1;} int run(){return 2;} int wrap(){return run()+compute(1);} }',
            'a.cpp': 'int compute(int x){return 1;}\nint run(){return 2;}\nint wrap(){return run()+compute(1);}',
        })) editable(rename({ [file]: source }));
        withheld(rename({ 'a.cpp': 'int compute(int x){return 1;}\nint run(int x,int y=2){return 2;}' }),
            'rename-target-conflict', 'a.cpp:2');
    });

    it('checks a proven call in macro arguments at the scope of its invocation', () => {
        const source = 'fn compute() -> i32 {1}\nfn main(){let run=||2; println!("{}",compute()+run())}';
        withheld(rename({ 'a.rs': source }), 'rename-target-capture', 'a.rs:2');
        editable(rename({ 'a.rs': source.replace(',compute()', ',self::compute()') }));
    });

    it('isolates module scripts and checks collisions across classic scripts', () => {
        const source = '<script>function compute(){return 1}\ncompute();</script>\n<script>function run(){return 2}</script>';
        withheld(rename({ 'a.html': source }), 'rename-target-conflict', 'a.html:3');
        editable(rename({ 'a.html': source.replaceAll('<script>', '<script type="module">') }));
    });

    it('keeps names in mutually exclusive preprocessor arms apart', () => {
        const branches = '#if FEATURE\nint compute(){return 1;}\n#else\nint run(){return 2;}\n#endif';
        editable(rename({ 'a.cpp': branches }));
        editable(rename({ 'a.cs': 'class A {\n' + branches + '\n}' }));
        withheld(rename({ 'a.cpp': branches.replace('#else', '#endif\n#if OTHER') }),
            'rename-target-conflict', 'a.cpp:5');
    });

    it('checks imports and aliases in the edited consumer', () => {
        withheld(rename({
            'lib.js': 'export function compute(){return 1}',
            'other.js': 'export function other(){return 2}',
            'app.js': "import {compute} from './lib.js';\nimport {other as run} from './other.js';\ncompute();run();",
        }), 'rename-target-conflict', 'app.js:2');
        withheld(rename({
            'lib.py': 'def compute(): return 1',
            'other.py': 'def other(): return 2',
            'app.py': 'from lib import compute\nfrom other import other as run\ncompute();run()',
        }), 'rename-target-conflict', 'app.py:2');
        withheld(rename({ 'lib.js': 'export function compute(){return 1}\nconst a=1;\nexport {a as run};' }),
            'rename-target-conflict', 'lib.js:3');
    });

    it('keeps an explicit local alias when only the imported name changes', () => {
        editable(rename({
            'lib.js': 'export function compute(){return 1}',
            'app.js': "import {compute as run} from './lib.js';\nrun();",
        }));
        editable(rename({ 'lib.py': 'def compute(): return 1', 'app.py': 'from lib import compute as run\nrun()' }));
    });

    it('checks cross-file package and member scopes', () => {
        withheld(rename({ 'a.go': 'package main\nfunc compute(){}', 'b.go': 'package main\nfunc run(){}' }),
            'rename-target-conflict', 'b.go:2');
        withheld(rename({ 'a.cs': 'partial class A { void compute(){} }', 'b.cs': 'partial class A { void run(){} }' }),
            'rename-target-conflict', 'b.cs:1');
    });

    it('checks a Java type file destination and withholds its filesystem edit', () => {
        const plan = rename({ 'Before.java': 'public class Before {}', 'After.java': 'class Different {}' },
            'Before', 'After');
        withheld(plan, 'rename-target-conflict', 'After.java');
        assert.ok(!plan.fileRenames?.length);
    });

    it('keeps independent scopes and unrelated spellings editable', () => {
        for (const [file, source] of Object.entries({
            'a.js': 'function compute(){return 1}\nfunction other(run){return run()}\ncompute()',
            'a.py': 'def compute(): return 1\ndef unrelated():\n run = 10\n return run\ncompute()',
            'a.ts': 'function compute(){return 1}\ntype run = string\ncompute()',
            'a.rs': 'fn compute(){}\nfn main(){let run = || 2; self::compute(); run();}',
            'a.cpp': 'int compute(){return 1;}\nint wrap(int run){return ::compute();}',
            'a.cs': 'class A {int compute()=>1;\nint wrap(int run)=>this.compute();}',
            'A.java': 'class A {int compute(){return 1;}\nint wrap(int run){return compute();}}',
            'a.go': 'package main\nfunc compute()int{return 1}\nfunc wrap()int{x:=compute(); run:=2; return x+run}',
        })) editable(rename({ [file]: source }));
        editable(rename({ 'a.js': 'function compute(){}\nconst obj={run:1}\n// run\ncompute();console.log(obj.run,"run")' }));
        editable(rename({ 'a.js': 'class A {compute(){} static run(){} }\nclass B {run(){}}' }));
        editable(rename({ 'a.js': 'function wrap(){ if (true) { function compute(){} compute() } ' +
            'else { function run(){} run() }}' }));
        editable(rename({ 'a.cpp': 'namespace first { void compute(){} }\nnamespace second { void run(){} }' }));
        editable(rename({ 'a.rs': 'mod first { pub fn compute(){} }\nmod second { pub fn run(){} }' }));
    });

    it('keeps the warning actionable in CLI and MCP output', async () => {
        const dir = tmp({ 'package.json': '{}', 'app.js': captures['app.js'] });
        const mcp = new McpClient();
        try {
            await mcp.start();
            await mcp.initialize();
            const cli = runCli(dir, 'plan', ['app.js:1:compute'], ['--rename-to=run']);
            const response = await mcp.callTool({ project_dir: dir, command: 'plan',
                name: 'app.js:1:compute', rename_to: 'run' });
            assert.ok(!response.isError, response.text);
            for (const text of [cli, response.text]) {
                assert.match(text, /app\.js:2/);
                assert.match(text, /"run"/);
                assert.doesNotMatch(text, /Rename to:/);
            }
        } finally { mcp.stop(); rm(dir); }
    });
});
