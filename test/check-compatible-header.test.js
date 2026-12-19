'use strict';

require('./helpers/fixture-git').useFixtureGit();
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { rm } = require('./helpers');
const { materialize, answersFor, answerOf, detailOf } = require('../eval/run-check-matrix');

// Call compatibility depends on *all* uses in the project. Exercise the
// post-verify proof with direct calls and then add an indirect use.
function check(file, before, after, callers, ready) {
    const edit = { base: { [file]: before, ...callers }, after: { [file]: after } };
    const dir = materialize(edit);
    try {
        const { worktree, staged } = answersFor(edit, dir);
        assert.equal(answerOf(worktree), answerOf(staged));
        assert.equal(detailOf(worktree), detailOf(staged));
        assert.equal(answerOf(worktree) === 'READY_FOR_TOOLCHAIN', ready, detailOf(worktree));
    } finally { rm(dir); }
}

describe('fix #698: compatible headers after call verification', () => {
    it('requires every import and use to be direct for a new TypeScript default', () => {
        const before = 'export function show(a: string): void { console.log(a); }';
        const after = before.replace('a: string', 'a: string, count = 0');
        const caller = 'import { show } from "./lib"; show("ready");';
        check('lib.ts', before, after, { 'app.ts': caller }, true);
        check('lib.ts', before, after, { 'app.ts': caller,
            'ref.ts': 'import { show } from "./lib"; const fn: (s: string, n: string) => void = show;' }, false);
        check('lib.ts', before, after, { 'app.ts': caller,
            'alias.ts': 'import { show as fn } from "./lib"; const x: (s: string, n: string) => void = fn;' }, false);
        check('lib.ts', before, after.replace('count = 0', 'count: string = 0'), { 'app.ts': caller }, false);
    });

    it('declines defaults and varargs with invalid parameter identifiers', () => {
        const ts = 'export function show(x: number) { return x; }\nshow(1);';
        check('lib.ts', ts, ts.replace('x: number', 'x: number, implements = 0'), {}, false);
        const py = 'def lookup(x: int):\n    return x\nlookup(1)\n';
        check('lib.py', py, py.replace('x: int', 'x: int, await: int = 0'), {}, false);
        const java = 'class Job { int run(int id) { return id; } int start() { return run(1); } }';
        check('Job.java', java, java.replace('int id', 'int id, String... goto'), {}, false);
    });

    it('checks a widened literal union against its uses inside the body', () => {
        const before = 'export function read(k: "a" | "b"): string { return k === "a" ? "x" : "y"; }';
        const widen = s => s.replace('"b"', '"b" | "c"');
        const calls = { 'app.ts': 'import { read } from "./lib"; read("a");' };
        check('lib.ts', before, widen(before), calls, true);
        const unsafe = before.replace('return k', 'const key: "a" | "b" = k; return k');
        check('lib.ts', unsafe, widen(unsafe), calls, false);
    });

    it('permits a read-only array map, never a retained mutation', () => {
        const before = 'export function copy(xs: number[]): number[] { return xs.map(n => n + 1); }';
        const readonly = s => s.replace('xs: number[]', 'xs: readonly number[]');
        const calls = { 'app.ts': 'import { copy } from "./lib"; copy([1]);' };
        check('lib.ts', before, readonly(before), calls, true);
        const mutate = before.replace('return', 'xs.push(0); return');
        check('lib.ts', mutate, readonly(mutate), calls, false);
    });

    it('distinguishes Python keyword arguments, positional uses and captures', () => {
        const before = 'def lookup(x: int, n: int) -> int:\n    return x + n\n';
        const after = before.replace(', n: int', ', *, n: int = 0');
        check('lib.py', before, after, { 'app.py': 'from lib import lookup\nlookup(1, n=2)\n' }, true);
        check('lib.py', before, after, { 'app.py': 'from lib import lookup\nlookup(1, 2)\n' }, false);
        const source = 'value = 1\ndef lookup(x: int) -> int:\n    return x + value\n';
        check('lib.py', source, source.replace('x: int', 'x: int, value: str = ""'),
            { 'app.py': 'from lib import lookup\nlookup(1)\n' }, false);
    });

    it('rejects C# method groups even with a compatible direct named call', () => {
        const before = 'public class Page { public int Get(int limit) => 0; }';
        const after = before.replace('int limit', 'int offset = 0, int limit = 2');
        const call = 'class App { int Run(Page page) => page.Get(limit: 3); }';
        check('Page.cs', before, after, { 'App.cs': call }, true);
        check('Page.cs', before, after, { 'App.cs': call,
            'Factory.cs': 'class Factory { System.Func<int, int> Make(Page p) => p.Get; }' }, false);
    });

    it('requires a plain Java vararg tail with no competing declarations', () => {
        const before = 'class Job { int run(int id) { return id; } }';
        const after = before.replace('int id', 'int id, String... flags');
        const use = 'class App { int runJob(Job j) { return j.run(1); } }';
        check('Job.java', before, after, { 'App.java': use }, true);
        check('Job.java', before, after, { 'App.java': use,
            'Extra.java': 'class Extra extends Job { @Override int run(int id) { return 2; } }' }, false);
    });

    it('separates unchecked Java exceptions from checked namesakes and conflicting modifiers', () => {
        const before = 'class Job { public int run() { return 1; } }';
        const after = before.replace('run()', 'run() throws IllegalStateException');
        const callers = { 'App.java': 'class App { int read(Job job) { return job.run(); } }' };
        check('Job.java', before, after, callers, true);
        check('Job.java', before, after, { ...callers,
            'Problem.java': 'class IllegalStateException extends Exception {}' }, false);
        const subclass = { 'App.java': 'class App extends Job { @Override public int run() { return 2; } }' };
        check('Job.java', before, before.replace('public', 'public synchronized'), subclass, true);
        check('Job.java', before, before.replace('public', 'public final'), subclass, false);
    });

    it('checks C++ references and observers of an exception specification', () => {
        const before = 'struct Mode { int get() const { return 1; } };';
        const app = '#include "mode.hpp"\nint main() { Mode m; return m.get(); }\n';
        const after = before.replace('const', 'const noexcept');
        check('mode.hpp', before, after, { 'app.cpp': app }, true);
        check('mode.hpp', before, after, { 'app.cpp': app + 'static_assert(!noexcept(Mode{}.get()));\n' }, false);
        const extra = before.replace('get()', 'get(int count = 1)');
        check('mode.hpp', before, extra, { 'app.cpp': app }, true);
        check('mode.hpp', before, extra, { 'app.cpp': app + 'int (Mode::*fn)() const = &Mode::get;\n' }, false);
    });

    it('keeps Rust crate visibility changes held on a public re-export', () => {
        const before = 'pub mod m { pub fn run() {} }\npub fn task() { m::run() }\n';
        const after = before.replace('pub fn run', 'pub(crate) fn run');
        check('lib.rs', before, after, {}, true);
        const expose = 'pub use m::run;\n';
        check('lib.rs', before + expose, after + expose, {}, false);
    });
});

describe('fix #704: retained consumers with no matching call token', () => {
    it('keeps script functions whose types are reachable through indexed globals', () => {
        const before = 'function job(a: number) { return a; }\njob(0);\n' +
            'const arity: 1 = (null as any as Parameters<typeof globalThis["job"]>).length;\n';
        check('main.ts', before, before.replace('a: number', 'a: number, tries = 1'), {}, false);
    });

    it('guards Go predeclared names used in another file', () => {
        const before = 'package p\nfunc Value(a int) int { return a }\n';
        const after = 'package p\ntype nil = int\nfunc Value(a nil) int { return a }\n';
        check('lib.go', before, after, { 'client.go': 'package p\nvar ptr *int = nil\nvar count = Value(1)\n' }, false);
    });

    it('checks for generic type parameter shadows and C# pattern methods', () => {
        const java = 'class Main<String> { static int rate(int i) { return i; } static int use() { return rate(1); } }';
        check('Main.java', java, java.replace('int i)', 'int i, String... rest)'), {}, false);
        const cs = 'class Data { public Data GetEnumerator() => this; public int Current => 0;\n' +
            'public bool MoveNext() => false; public void Read(){ var x = this.GetEnumerator(); foreach (int i in this) {} } }';
        check('Data.cs', cs, cs.replace('GetEnumerator()', 'GetEnumerator(int start = 1)'), {}, false);
    });
});

describe('fix #704: names introduced in a declaration', () => {
    it('does not shadow builtin values or change Go harness entry signatures', () => {
        const before = 'package p\nfunc Value(a int) *int { return nil }\nvar _ = Value(1)\n';
        check('lib.go', before, before.replace('a int)', 'a int, nil ...int)'), {}, false);
        const test = 'package p\nimport "testing"\nfunc TestA(t *testing.T) {}\nfunc TestB(t *testing.T) { TestA(t) }\n';
        check('lib_test.go', test, test.replace('TestA(t *testing.T)', 'TestA(t *testing.T, data ...int)'), {}, false);
    });

    it('keeps possible macros from a system header visible despite a quoted include', () => {
        const source = '#include "stddef.h"\nstruct M { int rate(int a) { return a; } };\nint main(){ M m; return m.rate(2); }\n';
        check('main.cpp', source, source.replace('int a)', 'int a, NULL = 1)'), {}, false);
    });
});

it('fix #705: a quoted import can observe a callable type under another name', () => {
    const source = 'export function same(n: number) { return n; }\nsame(1);\n';
    check('lib.ts', source, source.replace('n: number', 'n: number, x = 0'), {
        'app.ts': 'import { "same" as cb } from "./lib"; const fn: (x: number, s: string) => number = cb;',
    }, false);
});

describe('fix #708: contextual arguments and names in a changed header', () => {
    const generic = 'function mapValue<T>(fn: (value: T) => T): T { throw Error(); }\n';

    it('checks the widened TypeScript argument for contextual inference', () => {
        const copy = generic + 'export function copy(xs: number[]): number[] { return xs.map(n => n + 1); }\n';
        const readonly = (call, ready) => check('lib.ts', copy + call,
            copy.replace('xs: number[]', 'xs: readonly number[]') + call, {}, ready);
        readonly('copy(mapValue(xs => { xs.push(1); return xs; }));', false);
        readonly('const values = [1]; copy(values);', true);
        const read = generic + 'export function read(k: "a" | "b"): string { return k === "a" ? "x" : "y"; }\n';
        const widen = (call, ready) => check('lib.ts', read + call, read.replace('"b"', '"b" | "c"') + call, {}, ready);
        widen('read(mapValue(k => { const original: "a" | "b" = k; return k; }));', false);
        widen('read("a");', true);
    });

    it('retains review for escapes in new TypeScript defaults and union literals', () => {
        const show = 'export function show(x: number): void { console.log(x); }\nshow(1);';
        const read = 'export function read(k: "a" | "b"): string { return k === "a" ? "x" : "y"; }\nread("a");';
        for (const [value, ready] of [['plain', true], ['\\1', false], ['\\8', false], ['\\t', false]]) {
            check('lib.ts', show, show.replace('x: number', 'x: number, sep = "' + value + '"'), {}, ready);
            check('lib.ts', read, read.replace('"b"', '"b" | "' + value + '"'), {}, ready);
        }
    });

    it('requires an accessible Java varargs element type even at an empty tail', () => {
        const job = 'class Job {\n  public int run(int id) { return id; }\n}\n';
        const nested = job.replace('  public', '  private static class String {}\n  public');
        const caller = { 'Test.java': 'class Test { int x(Job job) { return job.run(1); } }' };
        const tail = (code, type, ready) => check('Job.java', code,
            code.replace('int id)', 'int id, ' + type + '... rest)'), caller, ready);
        tail(job, 'String', true);
        tail(nested, 'String', false);
        tail(nested, 'int', true);
    });

    it('checks Go import aliases before adding a variadic int parameter', () => {
        const base = 'package p\nimport int "fmt"\nfunc Value(s string) string { return int.Sprint(s) }\nvar _ = Value("foo")\n';
        const tail = (code, ready) => check('lib.go', code, code.replace('s string)', 's string, more ...int)'), {}, ready);
        tail(base, false);
        tail(base.replace('int "fmt"', 'fmt "fmt"').replace('int.Sprint', 'fmt.Sprint'), true);
    });
});

describe('fix #702: the type or exact value observed by retained consumers', () => {
    it('requires explicit widening inside as const, including in TSX', () => {
        const before = 'export const cfg = { major: 2, minor: 3 as number } as const;\n';
        const files = { 'app.ts': 'import {cfg} from "./lib"; export const major: 2 = cfg.major;\n' };
        check('lib.ts', before, before.replace('3', '4'), files, true);
        check('lib.tsx', before, before.replace('3', '4'), files, true);
        check('lib.ts', before, before.replace('2', '4'), files, false);
        check('lib.ts', before, before.replace('2', '4').replace('3', '4'), files, false);
        check('lib.ts', before, before.replace('3', '04'), files, false);
        // Pyright preserves an imported string as a Literal.
        check('lib.py', 'mode = "a"\n', 'mode = "b"\n', {
            'app.py': 'from typing import Literal\nfrom lib import mode\nx: Literal["a"] = mode\n',
        }, false);
    });

    it('evaluates only bounded integer arithmetic and plain string slices in Go', () => {
        const before = 'package p\nconst width = 8\nvar _ [8]byte = [width]byte{}\n';
        for (const [expr, ok] of [['17/2', true], ['2 * (3+1)', true], ['8/0', false], ['9', false],
            ['8.0', false], ['int(8)', false], ['-8', false]]) {
            check('p.go', before, before.replace('= 8', '= ' + expr), {}, ok);
        }
        const items = 'package p\nvar labels = []string{"red"}\n';
        check('p.go', items, items.replace('"red"', '"blue", "grey"'), {}, true);
        check('p.go', items, items.replace('"red"', '1'), {}, false);
        check('p.go', items, items.replace('"red"', '2:"red", 2:"green"'), {}, false);
    });

    it('keeps Java type, initializer and modifier conflicts visible', () => {
        const field = 'class Gauge { public int value = 2; }\n';
        check('Gauge.java', field, field.replace('int', 'volatile int'), {}, true);
        check('Gauge.java', field, field.replace('int', 'final volatile int'), {}, false);
        check('Gauge.java', field, field.replace('int', 'volatile long'), {}, false);
        check('Gauge.java', field, field.replace('int', 'volatile int').replace('2', '"x"'), {}, false);
    });
});
