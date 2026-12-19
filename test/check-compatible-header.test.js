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
