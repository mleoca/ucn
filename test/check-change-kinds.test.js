'use strict';

/**
 * The pre-commit check answers by what a change DID.
 *
 * core/change-kinds.js reads a callable's contract (header, kind, inferred
 * return) before and after a change; core/capture.js asks whether an added
 * declaration can be reached by anything that existed; core/deletion.js
 * assesses a deleted declaration from its base record. core/check.js turns
 * those into one verdict per changed symbol: blocked (a static conflict
 * was found), review (can reach existing code, not settled) or ready
 * (nothing that existed depends on the change).
 */

require('./helpers/cache-root');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const { tmp, rm, idx, runCli } = require('./helpers');
const { execute } = require('../core/execute');
const output = require('../core/output');
const { callableContract, classifyChange, parseRevision } = require('../core/change-kinds');
const { definiteDependentsOf } = require('../core/deletion');

function git(dir, ...args) {
    return execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', ...args],
        { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A repository with `files` committed as its base revision. */
function repo(files) {
    const dir = tmp(files);
    git(dir, 'init', '-q', '--template=');
    git(dir, 'add', '-A');
    git(dir, '-c', 'maintenance.auto=false', 'commit', '-q', '-m', 'base');
    return dir;
}

function write(dir, file, content) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
}

function edit(dir, file, from, to) {
    const before = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.ok(before.includes(from), `${file} holds the text to replace`);
    fs.writeFileSync(path.join(dir, file), before.replace(from, to));
}

function checked(dir, params = {}) {
    const done = execute(idx(dir), 'check', params);
    assert.ok(done.ok, done.error);
    return done.result;
}

/** `name:kind=verdict(reasons)` for every changed symbol, in output order. */
function verdicts(result) {
    return (result.changed || []).map(item =>
        `${item.name}:${item.kind}=${item.verdict}${item.reasons.length ? `(${item.reasons.join(',')})` : ''}`);
}

describe('change kinds: what a change did to a callable\'s contract', () => {
    const lines = (...rows) => rows.join('\n') + '\n';
    // [label, language, before, after, [startLine, endLine] before, after, expected]
    const CASES = [
        ['py: a statement that names nothing the result is made of', 'python',
            lines('def f(x):', '    y = x + 1', '    return y'),
            lines('def f(x):', '    print("called")', '    y = x + 1', '    return y'), [1, 3], [1, 4], 'inert'],
        // A statement that only calls something is where a path ends when
        // the callee is declared never to return. Nothing here says what
        // `log` is declared as.
        ['py: a call of something not shown to return', 'python',
            lines('def f(x):', '    y = x + 1', '    return y'),
            lines('def f(x):', '    log("called")', '    y = x + 1', '    return y'), [1, 3], [1, 4], 'contract:inferred-return-contract'],
        ['py: such a call, handed what is returned', 'python',
            lines('def f(x):', '    log("one")', '    return x'),
            lines('def f(x):', '    log("two", x is None)', '    return x'), [1, 3], [1, 3], 'contract:inferred-return-contract'],
        ['py: what such a call is passed, when it names nothing returned', 'python',
            lines('def f(x):', '    log("one")', '    return 1'),
            lines('def f(x):', '    log("two")', '    return 1'), [1, 3], [1, 3], 'inert'],
        ['py: a builtin that never returns', 'python',
            lines('def f(x):', '    print(1)', '    return 1'),
            lines('def f(x):', '    exit(1)', '    return 1'), [1, 3], [1, 3], 'contract:inferred-return-contract'],
        ['py: a builtin name the callable binds itself', 'python',
            lines('def f(x, print):', '    return 1'),
            lines('def f(x, print):', '    print(1)', '    return 1'), [1, 2], [1, 3], 'contract:inferred-return-contract'],
        ['py: a raise that names nothing returned still ends a path', 'python',
            lines('def f(k):', '    if k:', '        return 1', '    raise ValueError(k)'),
            lines('def f(k):', '    if k:', '        return 1', '    print(k)'), [1, 4], [1, 4], 'contract:inferred-return-contract'],
        ['py: what is raised changes no type', 'python',
            lines('def f(k):', '    if k:', '        return 1', '    raise ValueError("one")'),
            lines('def f(k):', '    if k:', '        return 1', '    raise KeyError("two")'), [1, 4], [1, 4], 'inert'],
        ['py: a raise moved under a condition', 'python',
            lines('def f(k):', '    raise ValueError()'),
            lines('def f(k):', '    if DEBUG:', '        raise ValueError()'), [1, 2], [1, 3], 'contract:inferred-return-contract'],
        ['py: a loop that now runs forever', 'python',
            lines('def f(q):', '    while q.open():', '        q.step()'),
            lines('def f(q):', '    while True:', '        q.step()'), [1, 3], [1, 3], 'contract:inferred-return-contract'],
        ['py: a break that became a continue', 'python',
            lines('def f(q):', '    while True:', '        q.step()', '        break'),
            lines('def f(q):', '    while True:', '        q.step()', '        continue'), [1, 4], [1, 4], 'contract:inferred-return-contract'],
        ['py: a raise inside a closure ends the closure', 'python',
            lines('def f(k):', '    def inner():', '        print(k)', '    return 1'),
            lines('def f(k):', '    def inner():', '        raise ValueError(k)', '    return 1'), [1, 4], [1, 4], 'inert'],
        // Whether a call narrows or mutates what it is handed is the type
        // checker's knowledge, not the syntax tree's.
        ['py: a call handed a variable the result is made of', 'python',
            lines('def f(x):', '    y = x + 1', '    return y'),
            lines('def f(x):', '    log(x)', '    y = x + 1', '    return y'), [1, 3], [1, 4],
            'contract:inferred-return-contract'],
        ['py: a mutation of the returned object', 'python',
            lines('def f():', '    xs = []', '    xs.append(1)', '    return xs'),
            lines('def f():', '    xs = []', '    xs.append("text")', '    return xs'), [1, 4], [1, 4],
            'contract:inferred-return-contract'],
        ['py: a condition that narrows the returned name', 'python',
            lines('def f(x):', '    if isinstance(x, int):', '        return x', '    return 0'),
            lines('def f(x):', '    if isinstance(x, str):', '        return x', '    return 0'), [1, 4], [1, 4],
            'contract:inferred-return-contract'],
        ['py: a statement under a condition of the slice', 'python',
            lines('def f(x):', '    if x is None:', '        fail()', '    return x'),
            lines('def f(x):', '    if x is None:', '        warn()', '    return x'), [1, 4], [1, 4],
            'contract:inferred-return-contract'],
        ['py: a closure that assigns the returned name', 'python',
            lines('def f():', '    total = 0', '    def add():', '        nonlocal total', '        total += 1', '    add()', '    return total'),
            lines('def f():', '    total = 0', '    def add():', '        nonlocal total', '        total += "x"', '    add()', '    return total'), [1, 7], [1, 7],
            'contract:inferred-return-contract'],
        ['py: nothing is returned and nothing ends a path differently', 'python',
            lines('def f(x):', '    log(x)'),
            lines('def f(x):', '    y = x', '    log(x, y)'), [1, 2], [1, 3], 'inert'],
        // `None` to its callers, or nothing at all: a function with no
        // result still has ends.
        ['py: nothing is returned, and one more call may not return', 'python',
            lines('def f(x):', '    log(x)'),
            lines('def f(x):', '    log(x)', '    audit(x)'), [1, 2], [1, 3], 'contract:inferred-return-contract'],
        ['py: nothing is returned, and the raise is gone', 'python',
            lines('def f(x):', '    raise ValueError(x)'),
            lines('def f(x):', '    print(x)'), [1, 2], [1, 2], 'contract:inferred-return-contract'],
        ['py: the returned expression', 'python',
            lines('def f(x):', '    y = x + 1', '    return y'),
            lines('def f(x):', '    y = x + 1', '    return None'), [1, 3], [1, 3], 'contract:inferred-return-contract'],
        ['py: what a returned name is bound to', 'python',
            lines('def f(x):', '    y = x + 1', '    return y'),
            lines('def f(x):', '    y = str(x)', '    return y'), [1, 3], [1, 3], 'contract:inferred-return-contract'],
        ['py: a binding nothing returned uses', 'python',
            lines('def f(x):', '    z = 1', '    y = x + 1', '    return y'),
            lines('def f(x):', '    z = 2', '    y = x + 1', '    return y'), [1, 4], [1, 4], 'inert'],
        ['py: a yield makes it a generator', 'python',
            lines('def f(x):', '    return x'),
            lines('def f(x):', '    yield x', '    return x'), [1, 2], [1, 3], 'contract:callable-kind,inferred-return-contract'],
        ['py: a return moved under a condition can fall off the end', 'python',
            lines('def f(x):', '    return x'),
            lines('def f(x):', '    if x:', '        return x'), [1, 2], [1, 3], 'contract:inferred-return-contract'],
        ['py: an annotated return is the contract', 'python',
            lines('def f(x) -> int:', '    return x'),
            lines('def f(x) -> int:', '    return x + 1'), [1, 2], [1, 2], 'inert'],
        ['py: a default value is header', 'python',
            lines('def f(x, y=1):', '    return x'),
            lines('def f(x, y=2):', '    return x'), [1, 2], [1, 2], 'contract:header'],
        ['py: a decorator is header', 'python',
            lines('def f(x):', '    return x'),
            lines('@cache', 'def f(x):', '    return x'), [1, 2], [1, 3], 'contract:header'],
        ['py: a docstring is not', 'python',
            lines('def f(x):', '    """a"""', '    return x'),
            lines('def f(x):', '    """b"""', '    return x'), [1, 3], [1, 3], 'inert'],
        ['py: a reformatted, commented header is the same header', 'python',
            lines('def f(x, y):', '    return x'),
            lines('def f(x,', '      y):  # note', '    return x'), [1, 2], [1, 3], 'inert'],
        ['js: a statement that names nothing the result is made of', 'javascript',
            lines('function f(x) {', '  const y = x + 1;', '  return y;', '}'),
            lines('function f(x) {', '  console.log("called");', '  const y = x + 1;', '  return y;', '}'), [1, 4], [1, 5], 'inert'],
        ['ts: a throw that names nothing returned still ends a path', 'typescript',
            lines('function f(k: string) {', '  if (k === "a") return 1;', '  throw new Error("x");', '}'),
            lines('function f(k: string) {', '  if (k === "a") return 1;', '  console.log("x");', '}'), [1, 4], [1, 4], 'contract:inferred-return-contract'],
        ['ts: a member of a value is not shown to return', 'typescript',
            lines('function f(k: string) {', '  return 1;', '}'),
            lines('function f(k: string) {', '  logger.info(k);', '  return 1;', '}'), [1, 3], [1, 4], 'contract:inferred-return-contract'],
        ['ts: an awaited call of one', 'typescript',
            lines('async function f(k: string) {', '  return 1;', '}'),
            lines('async function f(k: string) {', '  await logger.flush();', '  return 1;', '}'), [1, 3], [1, 4], 'contract:inferred-return-contract'],
        ['ts: a global object that a parameter hides', 'typescript',
            lines('function f(console: Sink) {', '  return 1;', '}'),
            lines('function f(console: Sink) {', '  console.log("x");', '  return 1;', '}'), [1, 3], [1, 4], 'contract:inferred-return-contract'],
        ['ts: a loop with no condition', 'typescript',
            lines('function f(q: Queue) {', '  for (; q.open();) {', '    q.step();', '  }', '}'),
            lines('function f(q: Queue) {', '  for (;;) {', '    q.step();', '  }', '}'), [1, 5], [1, 5], 'contract:inferred-return-contract'],
        // A member of the receiver is a reference of its own.
        ['ts: a test of the returned member of the receiver', 'typescript',
            lines('class C {', '  get() {', '    if (this.value === undefined) return 0;', '    return this.value;', '  }', '}'),
            lines('class C {', '  get() {', '    if (this.other === undefined) return 0;', '    return this.value;', '  }', '}'), [2, 5], [2, 5], 'contract:inferred-return-contract', 'C'],
        ['ts: a statement about another member of the receiver', 'typescript',
            lines('class C {', '  get() {', '    this.hits += 1;', '    return this.value;', '  }', '}'),
            lines('class C {', '  get() {', '    this.hits += 2;', '    return this.value;', '  }', '}'), [2, 5], [2, 5], 'inert', 'C'],
        ['ts: a deeper member of the returned member', 'typescript',
            lines('class C {', '  get() {', '    this.value.items.push(1);', '    return this.value;', '  }', '}'),
            lines('class C {', '  get() {', '    this.value.items.push("text");', '    return this.value;', '  }', '}'), [2, 5], [2, 5], 'contract:inferred-return-contract', 'C'],
        ['ts: the receiver handed over whole', 'typescript',
            lines('class C {', '  get() {', '    register(this, 1);', '    return this.value;', '  }', '}'),
            lines('class C {', '  get() {', '    register(this, 2);', '    return this.value;', '  }', '}'), [2, 5], [2, 5], 'contract:inferred-return-contract', 'C'],
        // A receiver whose type is written is whatever that says, a
        // union included: a variable like any other.
        ['ts: a receiver with a written type', 'typescript',
            lines('class C {', '  get(this: A | B) {', '    if (this.kind === "a") return this.size;', '    return 0;', '  }', '}'),
            lines('class C {', '  get(this: A | B) {', '    if (this.kind === "b") return this.size;', '    return 0;', '  }', '}'), [2, 5], [2, 5], 'contract:inferred-return-contract', 'C'],
        ['ts: `this` outside a class is a variable', 'typescript',
            lines('function get() {', '  this.hits += 1;', '  return this.value;', '}'),
            lines('function get() {', '  this.hits += 2;', '  return this.value;', '}'), [1, 4], [1, 4], 'contract:inferred-return-contract'],
        ['py: a receiver with a written type', 'python',
            lines('class C:', '    def get(self: "A | B"):', '        if self.kind == "a":', '            return self.size', '        return 0'),
            lines('class C:', '    def get(self: "A | B"):', '        if self.kind == "b":', '            return self.size', '        return 0'), [2, 5], [2, 5], 'contract:inferred-return-contract', 'C'],
        // A test of one member of a variable narrows the variable.
        ['ts: a member of a variable is the variable', 'typescript',
            lines('function f(shape) {', '  if (shape.kind === "circle") return shape.radius;', '  return 0;', '}'),
            lines('function f(shape) {', '  if (shape.kind === "square") return shape.radius;', '  return 0;', '}'), [1, 4], [1, 4], 'contract:inferred-return-contract'],
        ['py: a statement about another member of the receiver', 'python',
            lines('class C:', '    def get(self):', '        print(self.hits)', '        return self.value'),
            lines('class C:', '    def get(self):', '        print(self.hits, 1)', '        return self.value'), [2, 4], [2, 4], 'inert', 'C'],
        ['py: a test of the returned member of the receiver', 'python',
            lines('class C:', '    def get(self):', '        if self.value is None:', '            return 0', '        return self.value'),
            lines('class C:', '    def get(self):', '        if self.other is None:', '            return 0', '        return self.value'), [2, 5], [2, 5], 'contract:inferred-return-contract', 'C'],
        ['py: a context manager decides whether its block ends the path', 'python',
            lines('def f():', '    with nullcontext():', '        return 1'),
            lines('def f():', '    with suppress(ValueError):', '        return 1'), [1, 3], [1, 3], 'contract:inferred-return-contract'],
        ['py: a condition that names nothing is decided by the checker', 'python',
            lines('def f():', '    if ready():', '        return 1', '    return "text"'),
            lines('def f():', '    if True:', '        return 1', '    return "text"'), [1, 4], [1, 4], 'contract:inferred-return-contract'],
        // A Python checker decides some conditions from the names in them
        // (the interpreter version, TYPE_CHECKING, configured constants):
        // a condition that guards a result is part of what is returned.
        ['py: a condition that guards a result', 'python',
            lines('def f(a, b):', '    if a:', '        return 1', '    return "text"'),
            lines('def f(a, b):', '    if b:', '        return 1', '    return "text"'), [1, 4], [1, 4], 'contract:inferred-return-contract'],
        ['py: a condition that guards what the result is made of', 'python',
            lines('def f():', '    if TYPE_CHECKING:', '        x = 1', '    else:', '        x = "text"', '    return x'),
            lines('def f():', '    if not TYPE_CHECKING:', '        x = 1', '    else:', '        x = "text"', '    return x'), [1, 6], [1, 6], 'contract:inferred-return-contract'],
        ['py: a loop condition decides whether the code after it is reached', 'python',
            lines('def f(q):', '    while q.open():', '        print(1)', '    return 1'),
            lines('def f(q):', '    while q.closed():', '        print(1)', '    return 1'), [1, 4], [1, 4], 'contract:inferred-return-contract'],
        ['py: a condition that guards nothing returned and ends nothing', 'python',
            lines('def f(a, b):', '    if a:', '        print(1)', '    return 1'),
            lines('def f(a, b):', '    if b:', '        print(1)', '    return 1'), [1, 4], [1, 4], 'inert'],
        // No JavaScript checker decides a condition from a name.
        ['ts: a condition that names something else, guarding the same results', 'typescript',
            lines('function f(a: boolean, b: boolean) {', '  if (a) return 1;', '  return "text";', '}'),
            lines('function f(a: boolean, b: boolean) {', '  if (b) return 1;', '  return "text";', '}'), [1, 4], [1, 4], 'inert'],
        // A switch that covers every value of its subject leaves no way
        // past it, and a label narrows the subject inside its case.
        ['ts: a label of a switch that holds a result', 'typescript',
            lines('function f(k: K) {', '  switch (k) {', '    case "a":', '      return 1;', '    case "b":', '      return 2;', '  }', '}'),
            lines('function f(k: K) {', '  switch (k) {', '    case "a":', '      return 1;', '    case "c":', '      return 2;', '  }', '}'), [1, 8], [1, 8], 'contract:inferred-return-contract'],
        ['ts: the subject of a switch that holds a throw', 'typescript',
            lines('function f(a: K, b: K) {', '  switch (a) {', '    case "x":', '      throw new Error("x");', '  }', '}'),
            lines('function f(a: K, b: K) {', '  switch (b) {', '    case "x":', '      throw new Error("x");', '  }', '}'), [1, 6], [1, 6], 'contract:inferred-return-contract'],
        ['ts: a label of a switch that only leaves itself', 'typescript',
            lines('function f(k: K) {', '  switch (k) {', '    case "a":', '      console.log(1);', '      break;', '  }', '  return 1;', '}'),
            lines('function f(k: K) {', '  switch (k) {', '    case "b":', '      console.log(1);', '      break;', '  }', '  return 1;', '}'), [1, 8], [1, 8], 'inert'],
        ['ts: a declared return type is the contract, whatever ends a path', 'typescript',
            lines('function f(k: string): number {', '  if (k === "a") return 1;', '  throw new Error("x");', '}'),
            lines('function f(k: string): number {', '  if (k === "a") return 1;', '  logger.info(k);', '  return 2;', '}'), [1, 4], [1, 5], 'inert'],
        ['js: a mutation of the returned array', 'javascript',
            lines('function f() {', '  const xs = [];', '  xs.push(1);', '  return xs;', '}'),
            lines('function f() {', '  const xs = [];', '  xs.push("text");', '  return xs;', '}'), [1, 5], [1, 5],
            'contract:inferred-return-contract'],
        ['js: a type guard on the returned name', 'javascript',
            lines('function f(x) {', "  if (typeof x === 'number') return x;", '  return 0;', '}'),
            lines('function f(x) {', "  if (typeof x === 'string') return x;", '  return 0;', '}'), [1, 4], [1, 4],
            'contract:inferred-return-contract'],
        ['js: a return inside a callback is the callback\'s', 'javascript',
            lines('function f(xs) {', '  xs.forEach(x => { return x; });', '}'),
            lines('function f(xs) {', '  xs.forEach(x => { return String(x); });', '}'), [1, 3], [1, 3], 'inert'],
        ['js: an arrow\'s expression body is its result', 'javascript',
            lines('const f = (x) => x + 1;'), lines('const f = (x) => String(x);'), [1, 1], [1, 1],
            'contract:inferred-return-contract'],
        ['js: a destructured binding of a returned name', 'javascript',
            lines('function f(o) {', '  const { a } = o;', '  return a;', '}'),
            lines('function f(o) {', '  const { a } = o.inner;', '  return a;', '}'), [1, 4], [1, 4],
            'contract:inferred-return-contract'],
        ['js: async and the generator star are header', 'javascript',
            lines('function f(x) {', '  return x;', '}'),
            lines('async function* f(x) {', '  return x;', '}'), [1, 3], [1, 3], 'contract:header'],
        ['ts: a declared return type is the contract', 'typescript',
            lines('function f(x: number): number {', '  return x;', '}'),
            lines('function f(x: number): number {', '  return x + 1;', '}'), [1, 3], [1, 3], 'inert'],
        ['ts: no return type, the body is', 'typescript',
            lines('function f(x: number) {', '  return x;', '}'),
            lines('function f(x: number) {', '  return String(x);', '}'), [1, 3], [1, 3],
            'contract:inferred-return-contract'],
        ['ts: a parameter type', 'typescript',
            lines('function f(x: number) {', '  return 1;', '}'),
            lines('function f(x: string) {', '  return 1;', '}'), [1, 3], [1, 3], 'contract:header'],
        ['go: the header is the whole contract', 'go',
            lines('package p', '', 'func f(x int) int {', '\treturn x', '}'),
            lines('package p', '', 'func f(x int) int {', '\treturn x + 1', '}'), [3, 5], [3, 5], 'inert'],
        ['go: a parameter', 'go',
            lines('package p', '', 'func f(x int) int {', '\treturn x', '}'),
            lines('package p', '', 'func f(x int, y int) int {', '\treturn x', '}'), [3, 5], [3, 5], 'contract:header'],
        ['java: a body edit', 'java',
            lines('class A {', '    int f(int x) {', '        return x;', '    }', '}'),
            lines('class A {', '    int f(int x) {', '        return x + 1;', '    }', '}'), [2, 4], [2, 4], 'inert'],
        ['java: a throws clause', 'java',
            lines('class A {', '    int f(int x) {', '        return x;', '    }', '}'),
            lines('class A {', '    int f(int x) throws Exception {', '        return x;', '    }', '}'), [2, 4], [2, 4],
            'contract:header'],
        ['rust: a declared return type', 'rust',
            lines('fn f(x: i32) -> i32 {', '    x', '}'), lines('fn f(x: i32) -> i32 {', '    x + 1', '}'),
            [1, 3], [1, 3], 'inert'],
        ['rust: an opaque return type exposes the body', 'rust',
            lines('fn f() -> impl Iterator<Item = i32> {', '    vec![1].into_iter()', '}'),
            lines('fn f() -> impl Iterator<Item = i32> {', '    std::iter::once(1)', '}'), [1, 3], [1, 3],
            'contract:inferred-return-contract'],
        ['rust: an attribute is header', 'rust',
            lines('fn f(x: i32) -> i32 {', '    x', '}'), lines('#[inline]', 'fn f(x: i32) -> i32 {', '    x', '}'),
            [1, 3], [2, 4], 'contract:header'],
        ['c++: a placeholder return type is deduced from the body', 'cpp',
            lines('auto f(int x) {', '    return x;', '}'), lines('auto f(int x) {', '    return x + 1.5;', '}'),
            [1, 3], [1, 3], 'contract:inferred-return-contract'],
        ['c++: a declared return type', 'cpp',
            lines('int f(int x) {', '    return x;', '}'), lines('int f(int x) {', '    return x + 1;', '}'),
            [1, 3], [1, 3], 'inert'],
        ['c#: an attribute is header', 'csharp',
            lines('class A {', '    int F(int x) {', '        return x;', '    }', '}'),
            lines('class A {', '    [Obsolete]', '    int F(int x) {', '        return x;', '    }', '}'), [2, 4], [2, 5],
            'contract:header'],
    ];
    // The optional last column is the class a method row belongs to.
    for (const [label, language, before, after, was, is, expected, className] of CASES) {
        it(label, () => {
            const change = classifyChange(
                callableContract(parseRevision(before, language), language, { startLine: was[0], endLine: was[1], className }),
                callableContract(parseRevision(after, language), language, { startLine: is[0], endLine: is[1], className }),
                language);
            assert.strictEqual(change.kind === 'inert' ? 'inert' : `${change.kind}:${change.reasons.join(',')}`, expected);
        });
    }

    it('a contract that cannot be read is unknown, never inert', () => {
        const contract = callableContract(parseRevision('def f(x):\n    return x\n', 'python'), 'python',
            { startLine: 1, endLine: 2 });
        assert.deepStrictEqual(classifyChange(null, contract, 'python'),
            { kind: 'unknown', reasons: ['contract-unreadable'] });
        assert.strictEqual(callableContract(parseRevision('x = 1\n', 'python'), 'python', { startLine: 7, endLine: 9 }), null);
    });
});

describe('fix #1049: omitted arguments guarded in JavaScript', () => {
    it('keeps the affected calls and the stricter exit when the declaration did not gain a parameter', () => {
        const dir = repo({ 'app.js': 'function cost(x, tax) { return x; }\ncost(1);\n' });
        try {
            write(dir, 'app.js', 'function cost(x, tax) { if (tax) return x + tax; return x; }\ncost(1);\ncost(2);\n');
            const result = checked(dir);
            const item = result.changed.find(it => it.name === 'cost');
            assert.strictEqual(result.trust.status, 'REVIEW_REQUIRED');
            assert.strictEqual(result.trust.passes, true);
            assert.strictEqual(checked(dir, { strict: true }).trust.passes, false);
            assert.strictEqual(item.signatureMismatches, 0);
            assert.deepStrictEqual(item.guardedOmissions.map(site => [site.file, site.line, site.guardedParameters]),
                [['app.js', 2, ['tax']], ['app.js', 3, ['tax']]]);
            assert.strictEqual(item.reviewGuide.reason, 'guarded-omission');
            assert.strictEqual(item.reviewGuide.line, 2);
            assert.match(output.formatCheck(result), /app\.js:3 .*omitted tax/);
            const { spawnSync } = require('node:child_process');
            const answer = spawnSync(process.execPath, [require('./helpers').CLI_PATH, dir, 'check', 'cost', '--json'],
                { encoding: 'utf8' });
            assert.strictEqual(answer.status, 1, answer.stderr);
            const json = JSON.parse(answer.stdout).data;
            assert.strictEqual(json.mismatches, 0);
            assert.deepStrictEqual(json.uncertainDetails.map(row => row.guardedParameters), [['tax'], ['tax']]);
        } finally { rm(dir); }
    });

    it('fix #1050: displays unused and guarded names separately on one short call', () => {
        const dir = repo({ 'app.js': 'function cost(x) { return x; }\ncost(1);\n' });
        try {
            edit(dir, 'app.js', 'cost(x) { return x;', 'cost(x, tax, memo) { if (!tax) return x; return tax.value;');
            const result = checked(dir);
            assert.strictEqual(result.trust.status, 'REVIEW_REQUIRED');
            assert.strictEqual(result.trust.ready, 0);
            const [site] = result.changed.find(it => it.name === 'cost').guardedOmissions;
            assert.deepStrictEqual(site.omittedParameters, ['tax', 'memo']);
            assert.deepStrictEqual(site.guardedParameters, ['tax']);
            assert.deepStrictEqual(site.unusedParameters, ['memo']);
            assert.match(output.formatCheck(result), /app\.js:2 .*omitted tax, memo .*guarded tax, unused memo/);
            assert.strictEqual(checked(dir, { strict: true }).trust.passes, false);
        } finally { rm(dir); }
    });

    it('keeps a genuine mismatch when a second caller only omits a guarded tail', () => {
        const dir = repo({ 'app.js': 'function cost(x) { return x; }\ncost(1);\ncost(1, {});\n' });
        try {
            edit(dir, 'app.js', 'cost(x) { return x;', 'cost(x, tax, opts) { return x + tax.rate + (opts?.extra ?? 0);');
            const result = checked(dir);
            const item = result.changed.find(it => it.name === 'cost');
            assert.strictEqual(result.trust.status, 'BLOCKED');
            assert.strictEqual(item.signatureMismatches, 1);
            assert.strictEqual(item.mismatches[0].line, 2);
            assert.deepStrictEqual(item.guardedOmissions.map(site => site.line), [3]);
        } finally { rm(dir); }
    });
});

describe('check: a verdict per changed symbol, by what the change did', () => {
    const APP = [
        'def helper(x):',
        '    y = x + 1',
        '    return y',
        '',
        '',
        'def caller():',
        '    return helper(1) + helper(2)',
        '',
        '',
        'def gone():',
        '    return 3',
        '',
        '',
        'def user():',
        '    return gone()',
        '',
    ].join('\n');

    // [label, edit(dir), expected trust, expected verdicts]
    const SCENARIOS = [
        ['an inert body edit is ready, whatever calls it',
            dir => edit(dir, 'app.py', '    y = x + 1\n', '    print("called")\n    y = x + 1\n'),
            'READY_FOR_TOOLCHAIN', ['helper:modified=ready']],
        ['a statement handed what the result is made of is review: it may narrow or mutate it',
            dir => edit(dir, 'app.py', '    y = x + 1\n', '    print(x)\n    y = x + 1\n'),
            'REVIEW_REQUIRED', ['helper:modified=review(inferred-return-contract)']],
        ['a comment is an inert edit',
            dir => edit(dir, 'app.py', '    y = x + 1\n', '    y = x + 1  # note\n'),
            'READY_FOR_TOOLCHAIN', ['helper:modified=ready']],
        ['a changed inferred return is review',
            dir => edit(dir, 'app.py', '    return y\n', '    return None\n'),
            'REVIEW_REQUIRED', ['helper:modified=review(inferred-return-contract)']],
        ['a body that now yields is review',
            dir => edit(dir, 'app.py', '    y = x + 1\n', '    yield x\n    y = x + 1\n'),
            'REVIEW_REQUIRED', ['helper:modified=review(callable-kind,inferred-return-contract)']],
        ['a required parameter that call sites do not pass is a break',
            dir => edit(dir, 'app.py', 'def helper(x):', 'def helper(x, must):'),
            'BLOCKED', ['helper:modified=blocked(signature-mismatch,header)']],
        ['an optional parameter fits every call site: review, not a break',
            dir => edit(dir, 'app.py', 'def helper(x):', 'def helper(x, opt=None):'),
            'REVIEW_REQUIRED', ['helper:modified=review(header)']],
        ['a changed header nothing depends on is ready',
            dir => edit(dir, 'app.py', 'def user():', 'def user(flag=False):'),
            'READY_FOR_TOOLCHAIN', ['user:modified=ready']],
        ['a deleted function that is still called is a break',
            dir => edit(dir, 'app.py', 'def gone():\n    return 3\n\n\n', ''),
            'BLOCKED', ['gone:deleted=blocked(still-referenced)']],
        ['a deleted function nothing names is ready',
            dir => edit(dir, 'app.py', '\n\ndef user():\n    return gone()\n', '\n'),
            'READY_FOR_TOOLCHAIN', ['user:deleted=ready']],
        ['a new file under new names is ready',
            dir => write(dir, 'fresh.py', 'def brand_new_thing(a):\n    return a\n'),
            'READY_FOR_TOOLCHAIN', ['brand_new_thing:added=ready']],
        // The parameter has no written type and the result goes to a
        // callable whose own result is read from its body.
        ['a new function and a new call of it that nothing constrains are ready',
            dir => write(dir, 'app.py', APP +
                '\n\ndef brand_new_thing(a):\n    return a\n\n\ndef brand_new_user():\n    return brand_new_thing(1)\n'),
            'READY_FOR_TOOLCHAIN', ['brand_new_thing:added=ready', 'brand_new_user:added=ready']],
        // fix #511: a call in a new declaration stands on lines the change
        // wrote; the checker reports a wrong result there. A note.
        ['a new call whose value goes into a written type of a new declaration is a note',
            dir => write(dir, 'app.py', APP +
                '\n\ndef brand_new_thing(a):\n    return a\n\n\ndef brand_new_user() -> int:\n    return brand_new_thing(1)\n'),
            'READY_FOR_TOOLCHAIN', ['brand_new_thing:added=ready', 'brand_new_user:added=ready']],
    ];
    for (const [label, change, trust, expected] of SCENARIOS) {
        it(label, () => {
            const dir = repo({ 'app.py': APP });
            try {
                change(dir);
                const result = checked(dir);
                assert.deepStrictEqual([result.trust.status, verdicts(result)], [trust, expected]);
                assert.strictEqual(result.trust.passes, trust !== 'BLOCKED');
            } finally { rm(dir); }
        });
    }

    it('a new function whose name existing code already uses is review, with the sites', () => {
        const dir = repo({ 'app.py': APP.replace('    return gone()\n', '    return gone() + later()\n') });
        try {
            write(dir, 'app.py', fs.readFileSync(path.join(dir, 'app.py'), 'utf8') + '\n\ndef later():\n    return 1\n');
            const result = checked(dir);
            assert.deepStrictEqual([result.trust.status, verdicts(result)],
                ['REVIEW_REQUIRED', ['later:added=review(name-in-use)']]);
            assert.deepStrictEqual(result.changed[0].sites, [{ file: 'app.py', line: 15 }]);
        } finally { rm(dir); }
    });

    it('--strict makes review fail; a break fails either way; ready passes either way', () => {
        const dir = repo({ 'app.py': APP });
        try {
            edit(dir, 'app.py', 'def helper(x):', 'def helper(x, opt=None):');
            assert.strictEqual(runCliStatus(dir, 'check'), 0);
            assert.strictEqual(runCliStatus(dir, 'check', '--strict'), 1);
            const strict = checked(dir, { strict: true });
            assert.deepStrictEqual([strict.trust.status, strict.trust.passes, strict.trust.strict],
                ['REVIEW_REQUIRED', false, true]);
            assert.match(output.formatCheck(strict), /strict: review does not pass/);
            edit(dir, 'app.py', 'def helper(x, opt=None):', 'def helper(x, must):');
            assert.strictEqual(runCliStatus(dir, 'check'), 1);
            edit(dir, 'app.py', 'def helper(x, must):', 'def helper(x):');
            edit(dir, 'app.py', '    y = x + 1\n', '    print("called")\n    y = x + 1\n');
            assert.strictEqual(runCliStatus(dir, 'check', '--strict'), 0);
        } finally { rm(dir); }
    });

    it('lists every call site of a break: thirteen sites are thirteen lines', () => {
        const calls = Array.from({ length: 13 }, (_, i) => `    total += widened(${i})`).join('\n');
        const dir = repo({
            'lib.py': 'def widened(a):\n    return a\n',
            'use.py': `from lib import widened\n\n\ndef run():\n    total = 0\n${calls}\n    return total\n`,
        });
        try {
            edit(dir, 'lib.py', 'def widened(a):', 'def widened(a, b):');
            const result = checked(dir);
            assert.strictEqual(result.trust.status, 'BLOCKED');
            assert.strictEqual(result.changed[0].mismatches.length, 13);
            const text = output.formatCheck(result);
            assert.strictEqual((text.match(/↳ use\.py:\d+ {2}total \+= widened\(\d+\) {2}expected 2 arg\(s\), got 1/g) || []).length, 13);
            assert.match(text, /BLOCKED \(1\) — static checks found a conflict:/);
        } finally { rm(dir); }
    });

    it('counts caller evidence only where callers matter', () => {
        // An inert edit of a function with an unverified caller: nothing to
        // review, and the trust line does not say there is.
        const dir = repo({
            'a.js': 'function run(x) {\n  const y = x;\n  return y;\n}\nmodule.exports = { run };\n',
            'b.js': 'function go(obj) {\n  return obj.run(1);\n}\nmodule.exports = { go };\n',
        });
        try {
            edit(dir, 'a.js', '  const y = x;\n', '  console.log("called");\n  const y = x;\n');
            const result = checked(dir);
            assert.deepStrictEqual([result.trust.status, result.trust.unverifiedCallSites, result.trust.incompleteAccounts],
                ['READY_FOR_TOOLCHAIN', 0, 0]);
            assert.ok(result.changed[0].unverifiedCallerCount > 0, 'the candidate is still reported on the item');
        } finally { rm(dir); }
    });
});

function runCliStatus(dir, ...args) {
    try {
        execFileSync(process.execPath, [path.join(__dirname, '..', 'cli', 'index.js'), dir, ...args, '--no-cache'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        return 0;
    } catch (error) {
        return error.status;
    }
}
void runCli;

describe('fix #597: only an explicit receiver consumes a written argument', () => {
    it('counts the first ordinary argument at a qualified C++ call', () => {
        const dir = tmp({ 'lib.cpp': 'struct Price { static int fee(int amount, int tax) { return amount + tax; } };\n' +
            'int total() { return Price::fee(2); }\n' });
        try {
            const result = idx(dir).verify('fee', { file: 'lib.cpp', line: 1 });
            assert.strictEqual(result.mismatches, 1);
            assert.strictEqual(result.mismatchDetails[0].actual, 1);
            assert.deepStrictEqual(result.mismatchDetails[0].args, ['2']);
        } finally { rm(dir); }
    });

    for (const [label, file, source] of [
        ['C++ out-of-line static method', 'lib.cpp', 'struct Rate { static int fee(int x); };\n' +
            'int Rate::fee(int x) { return x; }\nint total() { return Rate::fee(2); }\n'],
        ['TypeScript static method', 'lib.ts', 'class Rate { static fee(x: number) { return x; } }\nRate.fee(2);\n'],
        ['Rust associated function', 'lib.rs', 'struct Rate;\nimpl Rate { fn fee(x: i32) -> i32 { x } }\n' +
            'fn main() { Rate::fee(2); }\n'],
        ['Rust method', 'lib.rs', 'struct Rate;\nimpl Rate { fn fee(&self, x: i32) -> i32 { x } }\n' +
            'fn main() { Rate::fee(&Rate, 2); }\n'],
        ['Go method expression', 'lib.go', 'package lib\ntype Rate struct{}\nfunc (r Rate) fee(x int) int { return x }\n' +
            'func total() int { return Rate.fee(Rate{}, 2) }\n'],
    ]) it(`accepts a valid ${label} call`, () => {
        const dir = tmp({ [file]: source });
        try {
            const result = idx(dir).verify('fee', { file });
            assert.strictEqual(result.valid, 1);
            assert.strictEqual(result.mismatches, 0);
        } finally { rm(dir); }
    });
});

describe('check: one change each, and whether it breaks code the change did not touch', () => {
    // A focused run still exercises every case. In npm test, part 1
    // imports these suites and the four entries register the cases once.
    const { CASES } = require('../eval/check-matrix-cases');
    if (require.main === module) require('./check-matrix/register').registerCases(CASES);

    it('fix #511: passes a change the toolchain rejects only where the matrix placed every new error on a written line, never calls a clean one a break', () => {
        // eval/check-scoring.js: a break answered READY is listed by id,
        // either as one whose every new error is on a line the change wrote
        // (READY_LOCAL_BREAKS) or as a known gap with its diagnostic
        // (KNOWN_FALSE_READY). The matrix run places the errors; this test
        // holds the pinned answers to the lists, and the lists to the cases.
        const { KNOWN_FALSE_READY, READY_LOCAL_BREAKS } = require('../eval/check-scoring');
        const passes = answer => answer === 'READY_FOR_TOOLCHAIN' || answer === 'NO-CHANGES';
        const listed = new Set([...READY_LOCAL_BREAKS, ...KNOWN_FALSE_READY.map(pin => pin.id)]);
        const byId = new Map(CASES.map(testCase => [testCase.id, testCase]));
        for (const testCase of CASES) {
            if (testCase.expect === 'break') {
                assert.ok(!passes(testCase.answer) || listed.has(testCase.id), `${testCase.id}: READY for a break that no list names`);
            } else assert.notStrictEqual(testCase.answer, 'BLOCKED', testCase.id);
        }
        for (const id of listed) {
            const testCase = byId.get(id);
            assert.ok(testCase && testCase.expect === 'break' && passes(testCase.answer), `${id}: listed, and not a break answered READY`);
        }
        // A change that only deletes writes no line: a break it causes is
        // never local.
        for (const id of READY_LOCAL_BREAKS) {
            assert.ok(Object.values(byId.get(id).after).some(content => content !== null), `${id}: writes no line`);
        }
        // Every language has a change that is READY and one that is a
        // break: asking for review of everything would pass the half above.
        for (const lang of new Set(CASES.map(testCase => testCase.lang))) {
            const ofLang = CASES.filter(testCase => testCase.lang === lang);
            assert.ok(ofLang.some(testCase => testCase.answer === 'READY_FOR_TOOLCHAIN'), `${lang}: a ready change`);
            assert.ok(ofLang.some(testCase => testCase.answer === 'BLOCKED'), `${lang}: an observed break`);
        }
    });
});

describe('check: the answer survives a character budget', () => {
    const { applyOutputBudget } = require('../core/output-budget');
    const calls = Array.from({ length: 40 }, (_, i) => `    total += widened(${i})`).join('\n');
    const files = {
        'lib.py': 'def widened(a):\n    return a\n\n\ndef tidy(a):\n    b = a\n    return b\n',
        'use.py': `from lib import widened, tidy\n\n\ndef run():\n    total = tidy(0)\n${calls}\n    return total\n`,
    };

    it('keeps the verdict and a head of every verdict section', () => {
        const dir = repo(files);
        try {
            edit(dir, 'lib.py', 'def widened(a):', 'def widened(a, b):');
            edit(dir, 'lib.py', '    b = a\n', '    print("called")\n    b = a\n');
            write(dir, 'fresh.py', 'def brand_new_one():\n    return 1\n');
            const full = output.formatCheck(checked(dir));
            assert.strictEqual((full.match(/↳ use\.py:/g) || []).length, 40);
            const cut = applyOutputBudget(full, { command: 'check', maxChars: 1200 }).text;
            assert.ok(cut.length <= 1200);
            assert.match(cut, /^TRUST: BLOCKED — /m);
            // Forty breaks do not push what is ready out of the answer.
            assert.match(cut, /BLOCKED \(1\) — static checks found a conflict:\n {2}widened \(lib\.py:1\)/);
            assert.match(cut, /\.\.\. \+\d+ more/);
            assert.match(cut, /READY \(2\) — no unresolved exposure in the modeled checks:\n {2}tidy \(lib\.py:5\) \[MODIFIED, contract unchanged\]/);
            // A budget too small for any section still states the verdict.
            const tiny = applyOutputBudget(full, { command: 'check', maxChars: 300 }).text;
            assert.ok(tiny.length <= 300);
            assert.match(tiny, /TRUST: BLOCKED — UCN evidence is not semantic proof; compiler and tests are required/);
        } finally { rm(dir); }
    });
});

describe('fix #506: a budget keeps the symbols of a check before the lines under them', () => {
    const { applyOutputBudget } = require('../core/output-budget');
    it('lists every symbol to review that fits, then what is ready, then the detail', () => {
        const names = Array.from({ length: 14 }, (_, at) => `fresh_helper_${String(at).padStart(2, '0')}`);
        // Each helper's new call binds a name a line the change did not
        // write reads: the call holds the verdict (fix #511).
        const helpers = value => 'from lib import typed\n' + names.map(name =>
            `\n\ndef ${name}():\n    value = ${value}\n    return value\n`).join('');
        const dir = repo({ 'lib.py': 'def typed(value: int) -> int:\n    return value\n', 'app.py': helpers('0') });
        try {
            write(dir, 'app.py', helpers('typed(1)') + '\n\ndef fresh_plain():\n    return 1\n');
            const result = checked(dir);
            const full = output.formatPublicText('check', result, {}, { surface: 'cli' });
            const peerText = output.formatPublicText('check', result, {}, { surface: 'mcp' });
            const itemsOf = text => text.split('\n').filter(line => /^ {2}fresh_\w+ \(app\.py:\d+\)/.test(line)).length;
            assert.strictEqual(itemsOf(full), 15);
            const details = text => (text.match(/outgoing call\(s\) not verified \(result-use-unverified 1\); use (?:--all|all=true)/g) || []).length;
            const at = budget => applyOutputBudget(full, { command: 'check', maxChars: budget, surface: 'cli', peerText }).text;
            // A small budget: the symbols come first, in the order printed,
            // and every section keeps a head.
            const small = at(1800);
            assert.ok(small.length <= 1800, String(small.length));
            assert.ok(itemsOf(small) >= 8 && details(small) <= 1, small);
            assert.match(small, /^REVIEW \(14\) — [^\n]*\n {2}fresh_helper_00 \(app\.py:\d+\)/m);
            assert.match(small, /^READY \(1\) — [^\n]*\n {2}fresh_plain \(app\.py:\d+\) \[ADDED, ORPHAN\]/m);
            assert.match(small, /^Action items:\n {2}⚠ fresh_helper_00: review typed at app\.py:5:13 \(result-use-unverified, lines-replaced\)/m);
            assert.match(small, /^ {2}\.\.\. \+\d+ more (?:symbol|action item|line)s?\b/m);
            assert.match(small, /^TRUST: REVIEW_REQUIRED — /m);
            // A larger one: every symbol before the lines under them.
            const larger = at(2700);
            assert.ok(larger.length <= 2700, String(larger.length));
            assert.strictEqual(itemsOf(larger), 15, larger);
            assert.ok(details(larger) < 14, larger);
            assert.strictEqual(at(2700), larger, 'the same cut twice');
            // The other surface keeps the same lines.
            const mcp = applyOutputBudget(peerText, { command: 'check', maxChars: 2700, surface: 'mcp', peerText: full }).text;
            assert.strictEqual(itemsOf(mcp), 15, mcp);
            assert.strictEqual(details(mcp), details(larger));
        } finally { rm(dir); }
    });

    // fix #509: the line that ends a cut section says how many symbols (or
    // action items) and how many lines under them are left out, apart.
    it('fix #509: a cut section counts the symbols and the lines under them it leaves out', () => {
        const names = Array.from({ length: 14 }, (_, at) => `fresh_helper_${String(at).padStart(2, '0')}`);
        const dir = repo({ 'lib.py': 'def typed(value: int) -> int:\n    return value\n' });
        try {
            write(dir, 'app.py', 'from lib import typed\n' + names.map(name =>
                `\n\ndef ${name}():\n    value = typed(1)\n    return value\n`).join('') +
                '\n\ndef fresh_plain():\n    return 1\n');
            const result = checked(dir);
            const full = output.formatPublicText('check', result, {}, { surface: 'cli' });
            const peerText = output.formatPublicText('check', result, {}, { surface: 'mcp' });
            // Each section: its header, its item lines (two spaces) and the
            // lines under them (deeper).
            const sectionsOf = text => {
                const found = new Map();
                let current = null;
                for (const line of text.split('\n')) {
                    if (/^(?:BLOCKED|REVIEW|READY) \(\d+\) — |^Action items:$/.test(line)) {
                        current = { items: 0, details: 0, more: null };
                        found.set(line, current);
                    } else if (current && /^ {2}\.\.\. /.test(line)) current.more = line;
                    else if (current && /^ {2}\S/.test(line)) current.items++;
                    else if (current && /^ {3,}\S/.test(line)) current.details++;
                    else current = null;
                }
                return found;
            };
            const plural = (count, word) => `${count} more ${word}${count === 1 ? '' : 's'}`;
            const whole = sectionsOf(full);
            let cutSections = 0;
            for (const budget of [1500, 1800, 2200, 2700]) {
                const cut = applyOutputBudget(full, { command: 'check', maxChars: budget, surface: 'cli', peerText }).text;
                assert.ok(cut.length <= budget, `${budget}: ${cut.length}`);
                for (const [header, shown] of sectionsOf(cut)) {
                    const all = whole.get(header);
                    assert.ok(all, header);
                    const items = all.items - shown.items;
                    const details = all.details - shown.details;
                    const noun = header === 'Action items:' ? 'action item' : 'symbol';
                    const parts = [];
                    if (items > 0) parts.push(`+${plural(items, noun)}`);
                    if (details > 0) parts.push(`+${plural(details, 'line')} under ${items > 0 ? `${noun}s` : `the ${noun}s shown`}`);
                    assert.strictEqual(shown.more, parts.length ? `  ... ${parts.join(', ')}` : null, `${budget} ${header}\n${cut}`);
                    if (parts.length) cutSections++;
                }
            }
            assert.ok(cutSections >= 3, String(cutSections));
        } finally { rm(dir); }
    });
});

describe('review items: one count for the check, the caller listing and the oracle eval', () => {
    const { reviewItemsOf, uncertaintyClassOf, partitionUnverified } = require('../core/review-items');
    const sites = [
        { reason: 'no-binding-evidence' },
        { reason: 'receiver-untyped' },
        // One interface boundary, three sites: one thing to look at.
        { reason: 'possible-dispatch', dispatchVia: 'Shape', dispatchCandidates: 4 },
        { reason: 'possible-dispatch', dispatchVia: 'Shape', dispatchCandidates: 4 },
        { uncertaintyClass: 'runtime-dispatch', dispatchVia: 'Shape', dispatchCandidates: 4 },
        { reason: 'possible-dispatch', dispatchVia: 'Writer', dispatchCandidates: 2, externalContract: true },
        // A template family the compiler instantiates.
        { uncertaintyClass: 'compile-time-dispatch', dispatchFamily: 'emit<T>', dispatchCandidates: 3 },
        { uncertaintyClass: 'compile-time-dispatch', dispatchFamily: 'emit<T>', dispatchCandidates: 3 },
    ];

    it('charges a site a reader can settle once, and a dispatch family once', () => {
        assert.deepStrictEqual(reviewItemsOf(sites), {
            actionable: 2,
            runtimeDispatchSites: 4,
            runtimeDispatchGroups: 2,
            compileTimeDispatchSites: 2,
            compileTimeDispatchGroups: 1,
            items: 5,
        });
        assert.deepStrictEqual(reviewItemsOf([]).items, 0);
        assert.deepStrictEqual(reviewItemsOf(undefined).items, 0);
    });

    it('the class the engine recorded wins; every site has exactly one class', () => {
        assert.strictEqual(uncertaintyClassOf({ reason: 'possible-dispatch', dispatchVia: 'X' }), 'runtime-dispatch');
        assert.strictEqual(uncertaintyClassOf({ reason: 'possible-dispatch' }), 'actionable-ambiguity');
        assert.strictEqual(uncertaintyClassOf({
            uncertaintyClass: 'compile-time-dispatch', reason: 'possible-dispatch', dispatchVia: 'X',
        }), 'compile-time-dispatch');
        const parts = partitionUnverified(sites);
        assert.strictEqual(parts.actionable.length + parts.runtime.length + parts.compileTime.length, sites.length);
    });
});

describe('check: deletions are assessed from the base declaration', () => {
    it('an import of the name from its former module is a break; a module-path call is review', () => {
        const dir = repo({
            'm.py': 'def gone():\n    return 1\n\n\ndef other():\n    return 2\n',
            'named.py': 'from m import gone\n\nprint(gone())\n',
            'pathed.py': 'import m\n\nprint(m.other())\n',
        });
        try {
            edit(dir, 'm.py', 'def gone():\n    return 1\n\n\n', '');
            let result = checked(dir);
            assert.deepStrictEqual(verdicts(result), ['gone:deleted=blocked(still-referenced)']);
            assert.deepStrictEqual(result.changed[0].sites, [{ file: 'named.py', line: 1, kind: 'import' }]);
            // Reached through the module, never imported by name: the name
            // is still used, and nothing proves the use breaks.
            write(dir, 'named.py', 'import m\n\nprint(m.gone())\n');
            git(dir, 'add', '-A');
            git(dir, 'commit', '-q', '-m', 'by module path');
            write(dir, 'm.py', 'def gone():\n    return 1\n\n\ndef other():\n    return 2\n');
            git(dir, 'add', '-A');
            git(dir, 'commit', '-q', '-m', 'restore');
            edit(dir, 'm.py', 'def gone():\n    return 1\n\n\n', '');
            result = checked(dir);
            assert.deepStrictEqual(verdicts(result), ['gone:deleted=review(name-still-used)']);
            assert.strictEqual(result.trust.status, 'REVIEW_REQUIRED');
        } finally { rm(dir); }
    });

    it('a bare call is a break only where the language says the name has nothing left to mean', () => {
        for (const [file, base, removed, expected] of [
            // A parameter and a local of the same name are not the function.
            ['m.py', 'def gone():\n    return 1\n\n\ndef a():\n    return gone()\n\n\ndef b(gone):\n    return gone()\n\n\ndef c():\n    gone = lambda: 2\n    return gone()\n',
                'def gone():\n    return 1\n\n\n', [{ file: 'm.py', line: 2, kind: 'call' }]],
            ['m.js', 'function gone() { return 1; }\nfunction a() { return gone(); }\nfunction b(gone) { return gone(); }\nfunction c() { const gone = () => 2; return gone(); }\na(); b(); c();\n',
                'function gone() { return 1; }\n', [{ file: 'm.js', line: 1, kind: 'call' }]],
            ['m.rs', 'fn gone() -> i32 { 1 }\nfn a() -> i32 { gone() }\nfn c() -> i32 { let gone = || 2; gone() }\n',
                'fn gone() -> i32 { 1 }\n', [{ file: 'm.rs', line: 1, kind: 'call' }]],
            // Rebound at module scope: the call still has a meaning.
            ['r.py', 'def gone():\n    return 1\n\n\ngone = len\n\n\ndef a():\n    return gone([])\n',
                'def gone():\n    return 1\n\n\n', []],
        ]) {
            const dir = repo({ [file]: base });
            try {
                const before = idx(dir);
                const record = JSON.parse(JSON.stringify((before.symbols.get('gone') || [])
                    .find(definition => definition.type === 'function' && definition.startLine === 1)));
                edit(dir, file, removed, '');
                assert.deepStrictEqual(definiteDependentsOf(idx(dir), record), expected, file);
            } finally { rm(dir); }
        }
    });

    it('a directory package: a call in a sibling file is a break', () => {
        const dir = repo({
            'go.mod': 'module example.com/m\n\ngo 1.21\n',
            'm.go': 'package m\n\nfunc gone() int { return 1 }\n',
            'n.go': 'package m\n\nfunc a() int { return gone() }\nfunc c() int { gone := func() int { return 2 }; return gone() }\n',
        });
        try {
            edit(dir, 'm.go', 'func gone() int { return 1 }\n', '');
            const result = checked(dir);
            assert.deepStrictEqual(verdicts(result), ['gone:deleted=blocked(still-referenced)']);
            assert.deepStrictEqual(result.changed[0].sites, [{ file: 'n.go', line: 3, kind: 'call' }]);
        } finally { rm(dir); }
    });

    it('a registered handler and an exported library function are never ready to delete', () => {
        const dir = repo({
            'package.json': '{"name":"lib","main":"index.js"}',
            'index.js': 'function publicApi() { return 1; }\nfunction keep() { return 2; }\nmodule.exports = { publicApi, keep };\n',
            'web.py': 'from flask import Flask\n\napp = Flask(__name__)\n\n\n@app.route("/health")\ndef health():\n    return "ok"\n\n\ndef keep():\n    return 1\n',
        });
        try {
            edit(dir, 'index.js', 'function publicApi() { return 1; }\n', '');
            edit(dir, 'index.js', 'module.exports = { publicApi, keep };', 'module.exports = { keep };');
            edit(dir, 'web.py', '@app.route("/health")\ndef health():\n    return "ok"\n\n\n', '');
            const result = checked(dir);
            const byName = Object.fromEntries(result.changed.map(item => [item.name, item]));
            // Zero occurrences left in the repository, both of them.
            assert.deepStrictEqual([byName.publicApi.verdict, byName.publicApi.reasons],
                ['review', ['downstream-exposure']]);
            assert.deepStrictEqual([byName.health.verdict, byName.health.reasons], ['review', ['registered']]);
            assert.strictEqual(result.trust.status, 'REVIEW_REQUIRED');
        } finally { rm(dir); }
    });
});

describe('check: what a change did to a module outside its declarations', () => {
    const moduleItem = result => (result.changed || []).find(item => item.kind === 'module');

    it('a name imported from somewhere else means something else everywhere in the file', () => {
        const dir = repo({
            'a.ts': 'export function load(): number {\n  return 1;\n}\n',
            'b.ts': 'export function load(): string {\n  return "one";\n}\n',
            'lib.ts': 'import { load } from "./a";\nexport function value() {\n  return load();\n}\n',
        });
        try {
            edit(dir, 'lib.ts', 'from "./a"', 'from "./b"');
            const item = moduleItem(checked(dir));
            assert.deepStrictEqual([item.file, item.verdict, item.reasons], ['lib.ts', 'review', ['import-rebound']]);
        } finally { rm(dir); }
    });

    it('an import written as a call is an import: adding a name to it is not module code', () => {
        const dir = repo({
            'shared.js': 'function a() { return 1; }\nfunction b() { return 2; }\nmodule.exports = { a, b };\n',
            'lib.js': 'const { a } = require("./shared");\nfunction keep() { return a(); }\nmodule.exports = { keep };\n',
        });
        try {
            write(dir, 'lib.js', 'const { a, b } = require("./shared");\nfunction keep() { return a() + b(); }\nmodule.exports = { keep };\n');
            const result = checked(dir);
            assert.strictEqual(moduleItem(result), undefined);
        } finally { rm(dir); }
    });

    it('an import dropped for what importing it did is review; one whose name is unused is not', () => {
        const dir = repo({
            'polyfill.js': 'globalThis.ready = true;\n',
            'util.js': 'function a() { return 1; }\nmodule.exports = { a };\n',
            'lib.js': 'require("./polyfill");\nconst { a } = require("./util");\nfunction keep() { return 2; }\nmodule.exports = { keep };\n',
        });
        try {
            // The unused binding goes: nothing in the file wrote `a`.
            write(dir, 'lib.js', 'require("./polyfill");\nfunction keep() { return 2; }\nmodule.exports = { keep };\n');
            assert.strictEqual(moduleItem(checked(dir)), undefined);
            // The side-effect import goes too.
            write(dir, 'lib.js', 'function keep() { return 2; }\nmodule.exports = { keep };\n');
            const item = moduleItem(checked(dir));
            assert.deepStrictEqual([item.verdict, item.reasons], ['review', ['imports-removed']]);
        } finally { rm(dir); }
    });

    it('an import whose name the file still uses is review, with the uses', () => {
        const dir = repo({
            'util.py': 'def helper():\n    return 1\n',
            'lib.py': 'from util import helper\n\n\ndef keep():\n    return helper()\n',
        });
        try {
            write(dir, 'lib.py', 'def keep():\n    return helper()\n');
            const item = moduleItem(checked(dir));
            assert.deepStrictEqual([item.verdict, item.reasons], ['review', ['import-removed-still-used']]);
            assert.deepStrictEqual(item.sites, [{ file: 'lib.py', line: 2, kind: 'uses helper' }]);
        } finally { rm(dir); }
    });

    it('loose module code is review in a module and nothing in a test file', () => {
        const dir = repo({
            'lib.py': 'def keep():\n    return 2\n\n\nprint(keep())\n',
            'tests/test_lib.py': 'from lib import keep\n\nassert keep() == 2\n',
        });
        try {
            write(dir, 'lib.py', 'def keep():\n    return 2\n\n\nprint(keep() + 1)\n');
            write(dir, 'tests/test_lib.py', 'from lib import keep\n\nassert keep() == 2\nassert keep() != 3\n');
            const result = checked(dir);
            const items = result.changed.filter(item => item.kind === 'module');
            assert.deepStrictEqual(items.map(item => [item.file, item.reasons]), [['lib.py', ['module-level-code']]]);
            assert.deepStrictEqual([items[0].reviewGuide.file, items[0].reviewGuide.line], ['lib.py', 5]);
            write(dir, 'lib.py', 'def keep():\n    return 3\n\n\nprint(keep() + 1)\n');
            const module = checked(dir).changed.find(item => item.kind === 'module');
            assert.strictEqual(module.reviewGuide.line, 5);
        } finally { rm(dir); }
    });

    it('a diff that only un-exports a name still imported is a break, not "no changes"', () => {
        const dir = repo({
            'lib.js': 'function a() { return 1; }\nfunction b() { return 2; }\nmodule.exports = { a, b };\n',
            'use.js': 'const { a, b } = require("./lib");\nmodule.exports = { run: () => a() + b() };\n',
        });
        try {
            write(dir, 'lib.js', 'function a() { return 1; }\nfunction b() { return 2; }\nb();\nmodule.exports = { a };\n');
            const result = checked(dir);
            assert.strictEqual(result.empty, undefined);
            assert.strictEqual(result.trust.status, 'BLOCKED');
            const item = moduleItem(result);
            assert.deepStrictEqual([item.verdict, item.reasons, item.sites],
                ['blocked', ['no-longer-provided'], [{ file: 'use.js', line: 1, kind: 'import b' }]]);
            assert.match(output.formatCheck(result), /\(module\) \(lib\.js:1\) \[MODULE, no-longer-provided\]\n {4}↳ use\.js:1 {2}import b/);
        } finally { rm(dir); }
    });
});

describe('check: a declaration that says nothing about never returning', () => {
    const { declaresPlainReturn } = require('../core/change-kinds');
    const plain = (language, source, startLine, endLine, never) =>
        declaresPlainReturn(parseRevision(source, language), { startLine, endLine: endLine || startLine }, never);
    it('typescript', () => {
        const never = ['never'];
        const ROWS = [
            ['function f() { g(); }', true],
            ['function f(): void { g(); }', true],
            ['function f(): number { return 1; }', true],
            ['function f(): never { throw new Error(); }', false],
            // An alias may name `never`.
            ['function f(): Stop { throw new Error(); }', false],
            ['function f(): Promise<void> { return g(); }', false],
            ['const f = () => { g(); };', true],
            ['const f = function () { g(); };', true],
            // The variable's type is the function's.
            ['const f: Failer = () => { g(); };', false],
            ['const f: Failer = function () { g(); };', false],
            // No body: an overload signature says what the implementation does not.
            ['declare function f(): void;', false],
        ];
        for (const [source, expected] of ROWS) assert.strictEqual(plain('typescript', `${source}\n`, 1, 1, never), expected, source);
        const inClass = 'class Box {\n  plain() { g(); }\n  stop(): never { throw new Error(); }\n  typed: Failer = () => { g(); };\n  held = () => { g(); };\n  @bound decorated() { g(); }\n}\n';
        assert.deepStrictEqual([2, 3, 4, 5, 6].map(line => plain('typescript', inClass, line, line, never)),
            [true, false, false, true, false]);
    });
    it('python', () => {
        const never = ['NoReturn', 'Never'];
        const ROWS = [
            ['def f():\n    g()\n', 1, 2, true],
            ['def f() -> None:\n    g()\n', 1, 2, true],
            ['def f() -> NoReturn:\n    raise ValueError()\n', 1, 2, false],
            ['def f() -> typing.NoReturn:\n    raise ValueError()\n', 1, 2, false],
            ['def f() -> "NoReturn":\n    raise ValueError()\n', 1, 2, false],
            // Any other name may be an alias of one.
            ['def f() -> Stop:\n    raise ValueError()\n', 1, 2, false],
            // A decorator can replace the function.
            ['@wraps\ndef f():\n    g()\n', 2, 3, false],
        ];
        for (const [source, start, end, expected] of ROWS) assert.strictEqual(plain('python', source, start, end, never), expected, source);
    });
});

describe('check: what the project\'s own judge looks at', () => {
    const { langTraits } = require('../languages');
    // What each checker's own scanner reads as "do not report this",
    // measured form by form against tsc and pyright.
    const silenced = (language, source, line, diagnostic = { kind: 'arity', name: 'f' }) => {
        const lines = source.split('\n');
        return langTraits(language).checkSuppressedAt({
            ...diagnostic, line, lines, root: parseRevision(source, language), memo: new Map(),
        });
    };
    it('typescript: a directive starts its comment and sits above the reported line', () => {
        const ROWS = [
            ['// @ts-ignore\nf(1);\n', 2, true],
            ['// @ts-ignore\n\nf(1);\n', 3, true],
            ['// @ts-ignore\n// another comment\nf(1);\n', 3, true],
            ['/* @ts-ignore */\nf(1);\n', 2, true],
            ['const a = 1; // @ts-ignore\nf(1);\n', 2, true],
            ['//@ts-ignore\nf(1);\n', 2, true],
            ['// @ts-expect-error on purpose\nf(1);\n', 2, true],
            // The scanner matches a prefix.
            ['// @ts-ignored\nf(1);\n', 2, true],
            // Not at the start of its comment.
            ['// see @ts-ignore\nf(1);\n', 2, false],
            ['/* text @ts-ignore */\nf(1);\n', 2, false],
            ['/**\n * @ts-ignore\n */\nf(1);\n', 4, false],
            // Only blank lines and `//` comments may stand between.
            ['// @ts-ignore\n/* a block comment */\nf(1);\n', 3, false],
            ['// @ts-ignore\ng(1);\nf(1);\n', 3, false],
            // A call over several lines is reported at the callee's name.
            ['// @ts-ignore\nf(\n  1,\n);\n', 2, true],
            ['f(\n  // @ts-ignore\n  1,\n);\n', 1, false],
        ];
        for (const [source, line, expected] of ROWS) assert.strictEqual(silenced('typescript', source, line), expected, source);
        // A member call is reported at the member's name.
        assert.strictEqual(silenced('typescript', 'k\n  // @ts-ignore\n  .f(1);\n', 3), true);
        assert.strictEqual(silenced('typescript', '// @ts-ignore\nk\n  .f(1);\n', 3), false);
        // One argument too many is reported at that argument.
        const tooMany = { kind: 'arity', name: 'f', most: 1 };
        assert.strictEqual(silenced('typescript', 'f(\n  1,\n  // @ts-ignore\n  2,\n);\n', 1, tooMany), true);
        assert.strictEqual(silenced('typescript', '// @ts-ignore\nf(\n  1,\n  2,\n);\n', 2, tooMany), false);
        // An import is reported at the name, or at the module string.
        const named = { kind: 'import-name', name: 'gone' };
        assert.strictEqual(silenced('typescript', 'import {\n  // @ts-ignore\n  gone,\n} from "./lib";\n', 1, named), true);
        assert.strictEqual(silenced('typescript', '// @ts-ignore\nimport {\n  gone,\n} from "./lib";\n', 2, named), false);
        assert.strictEqual(silenced('typescript', 'import { x } from\n  // @ts-ignore\n  "./gone";\n', 1, { kind: 'import-module' }), true);
        assert.strictEqual(langTraits('javascript').checkSuppressedAt, null, 'no checker, nothing to suppress');
    });

    it('typescript: `@ts-nocheck` is a `//` comment before the first token', () => {
        const ROWS = [
            ['// @ts-nocheck\nf(1);\n', 2, true],
            ['\n\n// @ts-nocheck\nf(1);\n', 4, true],
            ['#!/usr/bin/env node\n// license\n\n/* more */\n// @ts-nocheck\nf(1);\n', 6, true],
            ['/* @ts-nocheck */\nf(1);\n', 2, false],
            ['// note @ts-nocheck\nf(1);\n', 2, false],
            ['/**\n * @ts-nocheck\n */\nf(1);\n', 4, false],
            ['g(1);\n// @ts-nocheck\n\nf(1);\n', 4, false],
        ];
        for (const [source, line, expected] of ROWS) assert.strictEqual(silenced('typescript', source, line), expected, source);
    });

    it('typescript: of `@ts-nocheck` and `@ts-check`, the last one decides', () => {
        const ROWS = [
            ['// @ts-nocheck\n// @ts-check\nf(1);\n', 3, false],
            ['// @ts-check\n// @ts-nocheck\nf(1);\n', 3, true],
            ['// @ts-nocheck\n// @ts-check\n// @ts-nocheck\nf(1);\n', 4, true],
            ['// @ts-nocheck\n\n/* note */\n// @ts-check\nf(1);\n', 5, false],
            // A pragma is a `//` comment before the first token, whatever its case.
            ['// @ts-nocheck\n/* @ts-check */\nf(1);\n', 3, true],
            ['// @ts-nocheck\ng(1);\n// @ts-check\nf(1);\n', 4, true],
            ['// @TS-NOCHECK\nf(1);\n', 2, true],
            ['// @ts-nocheck\n// @TS-CHECK\nf(1);\n', 3, false],
            // Its name ends at a space or a colon, and is the whole name.
            ['// @ts-nocheck: generated\nf(1);\n', 2, true],
            ['// @ts-nochecked\nf(1);\n', 2, false],
            ['// @ts-nocheck\n// @ts-checked\nf(1);\n', 3, true],
        ];
        for (const [source, line, expected] of ROWS) assert.strictEqual(silenced('typescript', source, line), expected, source);
    });

    it('python: a level the checker does not know leaves the rule on', () => {
        const ROWS = [
            ['# pyright: reportCallIssue=False\nf(1)\n', 2, false],
            ['# pyright: reportcallissue=false\nf(1)\n', 2, false],
            ['# Pyright: reportCallIssue=false\nf(1)\n', 2, false],
            ['# pyright: reportCallIssue=false\n# pyright: basic\nf(1)\n', 3, false],
            ['# pyright: reportCallIssue=false\n# pyright: reportCallIssue=true\nf(1)\n', 3, false],
            ['# pyright: reportCallIssue=true\n# pyright: reportCallIssue=false\nf(1)\n', 3, true],
            // Within one comment the rule set is chosen first.
            ['# pyright: reportCallIssue=false, basic\nf(1)\n', 2, true],
            ['# type: ignore\n# pyright: strict\nf(1)\n', 3, true],
        ];
        for (const [source, line, expected] of ROWS) assert.strictEqual(silenced('python', source, line), expected, source);
    });

    it('the call is the one that was measured, by where it is in the source', () => {
        // Two calls on a line, an alias, a nested call: the span says which.
        const at = (source, text) => ({ start: source.indexOf(text), end: source.indexOf(text) + text.length });
        const two = 'f(1); f(1,\n// @ts-ignore\n2);\n';
        const tooMany = { kind: 'arity', name: 'f', most: 1 };
        assert.strictEqual(silenced('typescript', two, 1, { ...tooMany, span: at(two, 'f(1,\n// @ts-ignore\n2)') }), true);
        assert.strictEqual(silenced('typescript', two, 1, { ...tooMany, span: at(two, 'f(1)') }), false);
        const alias = 'g(1,\n// @ts-ignore\n2);\n';
        assert.strictEqual(silenced('typescript', alias, 1, { ...tooMany, span: at(alias, 'g(1,\n// @ts-ignore\n2)') }), true);
        const made = 'const k = new K(1,\n// @ts-ignore\n2);\n';
        assert.strictEqual(silenced('typescript', made, 1, { kind: 'arity', name: 'constructor', most: 1, span: at(made, 'new K(1,\n// @ts-ignore\n2)') }), true);
        const nested = 'n = f(f(1,\n        2))  # type: ignore\n';
        assert.strictEqual(silenced('python', nested, 1, { ...tooMany, span: at(nested, 'f(1,\n        2)') }), true);
        const twoPy = 'f(1, 2); n = f(1,\n    2)  # type: ignore\n';
        assert.strictEqual(silenced('python', twoPy, 1, { ...tooMany, span: at(twoPy, 'f(1, 2)') }), false);
        // Each report of a call has its own range: every one must be silenced.
        const keyword = 'n = f(\n    1,\n    b=2,  # type: ignore\n)\n';
        const problem = { kind: 'arity', name: 'f', span: at(keyword, 'f(\n    1,\n    b=2,  # type: ignore\n)') };
        assert.strictEqual(silenced('python', keyword, 1, { ...problem, problem: "unexpected keyword argument 'b'" }), true);
        assert.strictEqual(silenced('python', keyword, 1, { ...problem, problem: "unexpected keyword argument 'b'; missing required argument(s): c" }), true);
        const elsewhere = 'n = f(  # type: ignore\n    1,\n    b=2,\n)\n';
        assert.strictEqual(silenced('python', elsewhere, 1, { kind: 'arity', name: 'f', span: at(elsewhere, 'f(  # type: ignore\n    1,\n    b=2,\n)'), problem: "unexpected keyword argument 'b'" }), false);
        // An import statement is the one that names the module.
        const imports = 'import { gone } from "./other"; import {\n  // @ts-ignore\n  gone as again,\n} from "./lib";\n';
        assert.strictEqual(silenced('typescript', imports, 1, { kind: 'import-name', name: 'gone', module: './lib' }), true);
        assert.strictEqual(silenced('typescript', imports, 1, { kind: 'import-name', name: 'gone', module: './other' }), false);
    });

    it('python: a comment on a line of the reported range, naming the rule when it names any', () => {
        const ROWS = [
            ['f(1)  # type: ignore\n', 1, true],
            ['f(1)  # type: ignore[arg-type]\n', 1, true],
            ['f(1)  #type:ignore\n', 1, true],
            ['f(1)  # note # type: ignore\n', 1, true],
            ['f(1)  # pyright: ignore\n', 1, true],
            ['f(1)  # pyright: ignore[reportCallIssue]\n', 1, true],
            ['f(1)  # pyright: ignore[reportAttributeAccessIssue, reportCallIssue]\n', 1, true],
            // Another rule's ignore is not this one's.
            ['f(1)  # pyright: ignore[reportAttributeAccessIssue]\n', 1, false],
            ['f(1)  # see type: ignore\n', 1, false],
            ['f(1)  # TYPE: IGNORE\n', 1, false],
            ['f(1)  # type: ignored\n', 1, false],
            ['f(1)  # noqa\n', 1, false],
            ['f(1); s = "# type: ignore"\n', 1, false],
            ['x = 1\n# type: ignore\nf(1)\n', 3, false],
            // The whole call is the range; the rest of its statement is not.
            ['n = f(\n    1,\n)  # type: ignore\n', 1, true],
            ['total = [\n    f(1),\n    2,\n]  # type: ignore\n', 2, false],
        ];
        for (const [source, line, expected] of ROWS) assert.strictEqual(silenced('python', source, line), expected, source);
        // One argument too many is reported at that argument.
        const tooMany = { kind: 'arity', name: 'f', most: 1 };
        assert.strictEqual(silenced('python', 'n = f(\n    1,\n    2,  # type: ignore\n)\n', 1, tooMany), true);
        assert.strictEqual(silenced('python', 'n = f(  # type: ignore\n    1,\n    2,\n)\n', 1, tooMany), false);
        // An import is reported at the name under one rule, at the module under another.
        const named = { kind: 'import-name', name: 'GONE' };
        assert.strictEqual(silenced('python', 'from lib import (\n    GONE,  # type: ignore\n    KEEP,\n)\n', 1, named), true);
        assert.strictEqual(silenced('python', 'from lib import (  # type: ignore\n    GONE,\n    KEEP,\n)\n', 1, named), false);
        assert.strictEqual(silenced('python', 'from lib import GONE  # pyright: ignore[reportAttributeAccessIssue]\n', 1, named), true);
        assert.strictEqual(silenced('python', 'from lib import GONE  # pyright: ignore[reportMissingImports]\n', 1, named), false);
        assert.strictEqual(silenced('python', 'from .gone import X  # pyright: ignore[reportMissingImports]\n', 1, { kind: 'import-module' }), true);
    });

    it('python: what a comment says about the whole file', () => {
        const ROWS = [
            ['# type: ignore\nf(1)\n', 2, true],
            ['#!/usr/bin/env python\n# -*- coding: utf-8 -*-\n\n# type: ignore[arg-type]\nf(1)\n', 5, true],
            ['"doc"\n# type: ignore\nf(1)\n', 3, false],
            // A rule set chooses rules; it turns none off.
            ['# pyright: basic\nf(1)\n', 2, false],
            ['# pyright: standard\nf(1)\n', 2, false],
            ['# pyright: strict\nf(1)\n', 2, false],
            // Rule effects survive invalid placement; the checker reports
            // placement separately, and module change context retains it.
            ['# pyright: reportCallIssue=false\nf(1)\n', 2, true],
            ['# pyright: reportCallIssue=none\nf(1)\n', 2, true],
            ['# pyright: reportCallIssue=warning\nf(1)\n', 2, true],
            ['# pyright: reportCallIssue = false\nf(1)\n', 2, true],
            ['# pyright: strict, reportCallIssue=false\nf(1)\n', 2, true],
            ['f(1)\n# pyright: reportCallIssue=false\n', 1, true],
            ['# pyright: reportCallIssue=true\nf(1)\n', 2, false],
            ['# pyright: reportAttributeAccessIssue=false\nf(1)\n', 2, false],
            ['# pyright: reportGeneralTypeIssues=false\nf(1)\n', 2, false],
            ['# pyright: reportCallIssue=false\n# pyright: strict\nf(1)\n', 3, false],
            ['# note: pyright: reportCallIssue=false\nf(1)\n', 2, false],
            ['f(1)  # pyright: reportCallIssue=false\n', 1, true],
            ['    # pyright: reportCallIssue=false\nf(1)\n', 2, true],
            ['\t# pyright: reportCallIssue=false\nf(1)\n', 2, true],
            ['# explanation # pyright: reportCallIssue=false\nf(1)\n', 2, false],
            // Not file-wide, and not this checker's.
            ['# pyright: ignore\nf(1)\n', 2, false],
            ['# mypy: ignore-errors\nf(1)\n', 2, false],
        ];
        for (const [source, line, expected] of ROWS) assert.strictEqual(silenced('python', source, line), expected, source);
    });

    it('an import the judge resolves, and a call it does not', () => {
        const source = 'import "./a";\nconst r = require("./h");\nasync function load() { return import("./j"); }\n' +
            'try { require("./k"); } catch {}\nexport * from "./f";\nexport const z = require("./m");\n';
        const typed = line => langTraits('typescript').checkedImportAt(parseRevision(source, 'typescript'), line);
        const untyped = line => langTraits('javascript').checkedImportAt(parseRevision(source, 'javascript'), line);
        // The compiler resolves statements and import(); a require call is a call to it.
        assert.deepStrictEqual([1, 2, 3, 4, 5, 6].map(typed), [true, false, true, false, true, false]);
        // With no compiler the runtime is the judge: a require outside a try block must find its module.
        assert.deepStrictEqual([1, 2, 3, 4, 5, 6].map(untyped), [true, true, true, false, true, true]);
        assert.strictEqual(langTraits('typescript').checkedImportAt(parseRevision('import eq = require("./i");\n', 'typescript'), 1), true);
        // Several imports can share a line: the one asked about is the one that names the module.
        const shared = 'import a from "./a"; const b = require("./gone");\n';
        const sharedTyped = parseRevision(shared, 'typescript');
        assert.deepStrictEqual(['./a', './gone'].map(module => langTraits('typescript').checkedImportAt(sharedTyped, 1, module)), [true, false]);
        const sharedPython = parseRevision('import os; m = importlib.import_module(".gone", __package__)\n', 'python');
        assert.deepStrictEqual(['os', '.gone'].map(module => langTraits('python').checkedImportAt(sharedPython, 1, module)), [true, false]);
        const python = 'import importlib\nfrom . import gone\nmod = importlib.import_module(".gone", __package__)\n';
        assert.deepStrictEqual([1, 2, 3].map(line => langTraits('python').checkedImportAt(parseRevision(python, 'python'), line)),
            [true, true, false]);
    });

    it('a deleted file a JavaScript module still requires is a break, unless the failure is handled', () => {
        const answer = use => {
            const dir = repo({ 'gone.js': 'module.exports = { marker: 1 };\n', 'use.js': use });
            try {
                fs.unlinkSync(path.join(dir, 'gone.js'));
                const item = checked(dir).changed.find(entry => entry.kind === 'module');
                return [item.verdict, item.reasons, item.sites];
            } finally { rm(dir); }
        };
        assert.deepStrictEqual(answer('const gone = require("./gone");\nmodule.exports = gone;\n'),
            ['blocked', ['deleted-still-imported'], [{ file: 'use.js', line: 1, kind: 'import' }]]);
        assert.deepStrictEqual(answer('let gone = null;\ntry {\n  gone = require("./gone");\n} catch (error) {\n  gone = null;\n}\nmodule.exports = gone;\n'),
            ['review', ['deleted-still-loaded-unchecked'], [{ file: 'use.js', line: 3, kind: 'import', unchecked: true }]]);
    });

    it('nothing read about a site outlives the check that read it', () => {
        // The same index, rebuilt between two checks: the second reads the
        // files as they are then.
        const dir = repo({
            'lib.ts': 'export function f(a: number) { return a; }\n',
            'use.ts': 'import { f } from "./lib";\nf(1);\n',
        });
        try {
            write(dir, 'lib.ts', 'export function f(a: number, b: number) { return a + b; }\n');
            const live = idx(dir);
            assert.strictEqual(execute(live, 'check', {}).result.trust.status, 'BLOCKED');
            // The caller is repaired, and a new caller is written under a suppression.
            write(dir, 'use.ts', 'import { f } from "./lib";\nf(1, 2);\n');
            write(dir, 'extra.ts', 'import { f } from "./lib";\n// @ts-ignore\nf(1);\n');
            live.build(null, { quiet: true });
            const reused = execute(live, 'check', {}).result;
            const fresh = execute(idx(dir), 'check', {}).result;
            const answer = result => [result.trust.status, result.changed.map(item => [item.name, item.verdict, item.reasons])];
            assert.deepStrictEqual(answer(reused), answer(fresh));
            assert.strictEqual(reused.trust.status, 'REVIEW_REQUIRED');
            // And the other way: the suppression is removed.
            write(dir, 'extra.ts', 'import { f } from "./lib";\nf(1);\n');
            live.build(null, { quiet: true });
            assert.strictEqual(execute(live, 'check', {}).result.trust.status, 'BLOCKED');
        } finally { rm(dir); }
    });

    it('what a callee declares is read again by the next check', () => {
        const dir = repo({
            'helpers.ts': 'export function stop() {\n  console.log("stop");\n}\n',
            'lib.ts': 'import { stop } from "./helpers";\nexport function pick(k: string) {\n  if (k === "a") return 1;\n  return 2;\n}\nexport const s = stop;\n',
        });
        try {
            // A bare call of a project function that declares nothing: it returns.
            write(dir, 'lib.ts', 'import { stop } from "./helpers";\nexport function pick(k: string) {\n  if (k === "a") return 1;\n  stop();\n  return 2;\n}\nexport const s = stop;\n');
            const live = idx(dir);
            const pick = result => result.changed.find(item => item.name === 'pick').verdict;
            const initial = execute(live, 'check', {}).result;
            assert.strictEqual(pick(initial), 'ready');
            assert.ok(!initial.changed.find(item => item.name === 'pick').reasons.includes('inferred-return-contract'));
            // Now the callee is declared never to return: the same call ends the path.
            write(dir, 'helpers.ts', 'export function stop(): never {\n  throw new Error("stop");\n}\n');
            live.build(null, { quiet: true });
            const reused = execute(live, 'check', {}).result;
            const fresh = execute(idx(dir), 'check', {}).result;
            assert.deepStrictEqual([pick(reused), pick(fresh)], ['review', 'review']);
            assert.ok(reused.changed.find(item => item.name === 'pick').reasons.includes('inferred-return-contract'));
            assert.ok(fresh.changed.find(item => item.name === 'pick').reasons.includes('inferred-return-contract'));
        } finally { rm(dir); }
    });

    it('a site under a suppression is listed and is not what blocks', () => {
        const dir = repo({
            'lib.ts': 'export function f(a: number): number {\n  return a;\n}\n',
            'use.ts': 'import { f } from "./lib";\n// @ts-ignore\nexport const n: number = f(1);\n',
        });
        try {
            write(dir, 'lib.ts', 'export function f(a: number, b: number): number {\n  return a + b;\n}\n');
            let result = checked(dir);
            let item = result.changed.find(entry => entry.name === 'f');
            assert.deepStrictEqual([result.trust.status, item.verdict, item.reasons, item.signatureMismatches, item.mismatches.map(m => [m.line, m.unchecked])],
                ['REVIEW_REQUIRED', 'review', ['site-not-checked', 'header'], 0, [[3, true]]]);
            assert.match(output.formatCheck(result), /↳ use\.ts:3 .*\(not checked by the toolchain\)/);
            assert.deepStrictEqual([item.reviewGuide.file, item.reviewGuide.line], ['use.ts', 3]);
            assert.match(output.formatCheck(result), /Verify a type check for the call to f at use\.ts:3/);
            // One site the checker does look at is enough.
            write(dir, 'use.ts', 'import { f } from "./lib";\n// @ts-ignore\nexport const n: number = f(1);\nexport const m: number = f(2);\n');
            git(dir, 'add', '-A');
            result = checked(dir);
            item = result.changed.find(entry => entry.name === 'f');
            assert.deepStrictEqual([result.trust.status, item.signatureMismatches, item.mismatches.map(m => [m.line, !!m.unchecked])],
                ['BLOCKED', 1, [[3, true], [4, false]]]);
        } finally { rm(dir); }
    });
});

describe('check: what an object literal declared as a type has', () => {
    const members = (source, line) => {
        const found = require('../languages').langTraits('typescript').typedLiteralMembers(parseRevision(source, 'typescript'), line);
        return found && [[...found.names].filter(name => !['constructor', 'toString', 'toLocaleString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable'].includes(name)).sort(), found.open];
    };
    it('its written keys, and what every object has', () => {
        const found = require('../languages').langTraits('typescript').typedLiteralMembers(
            parseRevision('const box: Box = { size: () => 1 };\n', 'typescript'), 1);
        assert.ok(found.names.has('size') && found.names.has('toString') && found.names.has('hasOwnProperty') && !found.open);
        assert.deepStrictEqual(members('const box: Box = { size: () => 1, "quoted": 2, short, method() { return 1; }, get acc() { return 1; } };\n', 1),
            [['acc', 'method', 'quoted', 'short', 'size'], false]);
    });
    it('is open when a member or the check cannot be read', () => {
        const OPEN = [
            'const box: Box = { ...rest, size: () => 1 };',
            'const box: Box = { [key]: 1 };',
            'const box: Box = { "\\u0062rand": 1 };',
            'const box: Box = { \\u0062rand: 1 };',
            'const box: Box = { 0x1: 1 };',
            'const box: Box = { size: () => 1 } as Box;',
            'const box: Box = Object.freeze({ size: () => 1 });',
        ];
        for (const source of OPEN) assert.strictEqual(members(`${source}\n`, 1)[1], true, source);
        // Whether the declaration is checked at all is the judge's
        // question (`checkSuppressedAt`), not the literal's.
        assert.strictEqual(members('// @ts-ignore\nconst box: Box = { size: () => 1 };\n', 2)[1], false);
        assert.strictEqual(members('const n = 1;\n', 1), null);
    });
});

describe('check: a new member that every value of the type must have', () => {
    it('an object literal declared as a class that gains a member is a break', () => {
        const dir = repo({
            'main.ts': 'class Box {\n    size(): number { return 1; }\n}\nexport const box: Box = { size: () => 1 };\n',
        });
        try {
            edit(dir, 'main.ts', '    size(): number { return 1; }\n', '    brandNew(): number { return 2; }\n    size(): number { return 1; }\n');
            const result = checked(dir);
            assert.strictEqual(result.trust.status, 'BLOCKED');
            const item = result.changed.find(entry => entry.name === 'brandNew');
            assert.deepStrictEqual([item.verdict, item.reasons, item.sites],
                ['blocked', ['literal-lacks-new-member', 'shape-of-existing-type'], [{ file: 'main.ts', line: 5, kind: 'literal' }]]);
            assert.ok(result.actions.some(action => action.kind === 'addition_breaks' && action.severity === 'error'));
            assert.match(output.formatCheck(result), /brandNew \(main\.ts:2\) \[ADDED, literal-lacks-new-member, shape-of-existing-type, ORPHAN\]/);
            assert.match(output.formatCheck(result), /↳ main\.ts:5 {2}literal/);
        } finally { rm(dir); }
    });

    it('a literal that has the member, or is added with it, is not one', () => {
        const dir = repo({
            'main.ts': 'interface Shape {\n    area(): number;\n}\nexport const unit: Shape = { area: () => 1 };\n',
        });
        try {
            // The requirement and the literal's member arrive together.
            write(dir, 'main.ts', 'interface Shape {\n    area(): number;\n    perimeter(): number;\n}\nexport const unit: Shape = { area: () => 1, perimeter: () => 4 };\n');
            const item = checked(dir).changed.find(entry => entry.name === 'perimeter' && entry.symbolType !== 'function');
            assert.strictEqual(item.verdict, 'ready');
            assert.deepStrictEqual(item.reasons, []);
            // An importer can still observe the structural requirement.
            write(dir, 'reader.ts', 'import { unit } from "./main";\nexport const ref = unit;\n');
            const exposed = checked(dir).changed.find(entry => entry.name === 'perimeter' && entry.symbolType !== 'function');
            assert.strictEqual(exposed.verdict, 'review');
            assert.ok(exposed.reasons.includes('new-requirement') && !exposed.reasons.includes('literal-lacks-new-member'));
            // An optional member is owed by nothing.
            write(dir, 'main.ts', 'interface Shape {\n    area(): number;\n    hint?(): string;\n}\nexport const unit: Shape = { area: () => 1 };\n');
            const optional = checked(dir).changed.find(entry => entry.name === 'hint');
            assert.ok(!optional.reasons.includes('literal-lacks-new-member') && !optional.reasons.includes('new-requirement'));
        } finally { rm(dir); }
    });
});

describe('check: a file that is gone, and the imports that named it', () => {
    it('a relative import of a deleted file is a break', () => {
        const dir = repo({
            'gone.ts': 'export const marker = 1;\n',
            'nested/deep.ts': 'import "../gone";\nexport const two = 2;\n',
            'use.ts': 'import "./gone";\nexport const one = 1;\n',
            'apart.ts': 'import "./keep";\n',
            'keep.ts': 'export const k = 1;\n',
        });
        try {
            fs.unlinkSync(path.join(dir, 'gone.ts'));
            const result = checked(dir);
            const item = result.changed.find(entry => entry.kind === 'module');
            assert.deepStrictEqual([item.file, item.verdict, item.reasons, item.sites], ['gone.ts', 'blocked', ['deleted-still-imported'], [
                { file: 'nested/deep.ts', line: 1, kind: 'import' }, { file: 'use.ts', line: 1, kind: 'import' },
            ]]);
        } finally { rm(dir); }
    });

    it('an absolute module name may be answered from outside the project: review', () => {
        const dir = repo({
            'gone.py': 'def setup():\n    print("setup")\n',
            'pkg/__init__.py': '',
            'pkg/inner.py': 'ONE = 1\n',
            'use.py': 'import gone\nfrom pkg import inner\n\nprint(inner.ONE)\n',
            'rel.py': 'from . import gone as g\n',
        });
        try {
            fs.unlinkSync(path.join(dir, 'gone.py'));
            let item = checked(dir).changed.find(entry => entry.kind === 'module');
            // The relative import can only have meant this file.
            assert.deepStrictEqual([item.verdict, item.reasons, item.sites.map(site => site.file)],
                ['blocked', ['deleted-still-imported'], ['rel.py']]);
            fs.unlinkSync(path.join(dir, 'rel.py'));
            git(dir, 'add', '-A');
            git(dir, 'commit', '-q', '-m', 'no relative importer');
            // Deleted again from a tree where only `import gone` names it.
            write(dir, 'gone.py', 'def setup():\n    print("setup")\n');
            git(dir, 'add', '-A');
            git(dir, 'commit', '-q', '-m', 'restore');
            fs.unlinkSync(path.join(dir, 'gone.py'));
            item = checked(dir).changed.find(entry => entry.kind === 'module');
            assert.deepStrictEqual([item.verdict, item.reasons, item.sites],
                ['review', ['deleted-name-still-imported'], [{ file: 'use.py', line: 1, kind: 'import' }]]);
        } finally { rm(dir); }
    });

    it('a name taken from a package of the project was its submodule, unless the package supplies it', () => {
        const files = init => ({
            'pkg/__init__.py': init,
            'pkg/inner.py': 'ONE = 1\n',
            'use.py': 'from pkg import inner\n\nprint(inner)\n',
            'dotted.py': 'import pkg.inner\n\nprint(pkg.inner)\n',
        });
        const answer = init => {
            const dir = repo(files(init));
            try {
                fs.unlinkSync(path.join(dir, 'pkg/inner.py'));
                const item = checked(dir).changed.find(entry => entry.kind === 'module');
                return [item.file, item.verdict, item.reasons[0], item.sites.map(site => `${site.file}:${site.line}`)];
            } finally { rm(dir); }
        };
        // Nothing else can answer either import: the package is here and
        // does not have the name.
        assert.deepStrictEqual(answer(''), ['pkg/inner.py', 'blocked', 'deleted-still-imported', ['dotted.py:1', 'use.py:1']]);
        // The package declares the name itself: only the dotted import,
        // which names a module, is left without one.
        assert.deepStrictEqual(answer('inner = 1\n'), ['pkg/inner.py', 'blocked', 'deleted-still-imported', ['dotted.py:1']]);
    });

    it('a package that computes its names cannot be shown to lack one', () => {
        for (const init of ['def __getattr__(name):\n    return 1\n', 'from .other import *\n']) {
            const dir = repo({
                'pkg/__init__.py': init,
                'pkg/other.py': 'TWO = 2\n',
                'pkg/inner.py': 'ONE = 1\n',
                'use.py': 'from pkg import inner\n\nprint(inner)\n',
            });
            try {
                fs.unlinkSync(path.join(dir, 'pkg/inner.py'));
                const item = checked(dir).changed.find(entry => entry.kind === 'module');
                assert.deepStrictEqual([item.verdict, item.reasons, item.sites],
                    ['review', ['deleted-name-still-imported'], [{ file: 'use.py', line: 1, kind: 'import' }]], init);
            } finally { rm(dir); }
        }
    });
});

describe('check: a new name is new where it can be meant', () => {
    // An occurrence of the same spelling somewhere the declaration cannot
    // be reached from is another name: it could not have meant this
    // declaration before the change and cannot now.
    const added = (dir, name) => checked(dir).changed.find(item => item.name === name && item.kind === 'added');
    const answer = item => `${item.verdict}${item.reasons.length ? `(${item.reasons.join(',')})` : ''}`;

    it('a module-private helper is not the local of that name in another module', () => {
        const dir = repo({
            'a.js': 'function keep() { return 1; }\nmodule.exports = { keep };\n',
            'b.js': 'const { keep } = require("./a");\nfunction other() { const rows = [keep()]; return rows; }\nmodule.exports = { other };\n',
        });
        try {
            write(dir, 'a.js', 'function keep() { return rows().length; }\nfunction rows() { return [1]; }\nmodule.exports = { keep };\n');
            assert.strictEqual(answer(added(dir, 'rows')), 'ready');
        } finally { rm(dir); }
    });

    it('the same file is always in reach', () => {
        const dir = repo({
            'a.js': 'function keep(rows) { return rows; }\nmodule.exports = { keep };\n',
        });
        try {
            write(dir, 'a.js', 'function keep(rows) { return rows; }\nfunction rows() { return [1]; }\nmodule.exports = { keep };\n');
            const item = added(dir, 'rows');
            assert.strictEqual(answer(item), 'review(name-in-use)');
            assert.deepStrictEqual(item.sites, [{ file: 'a.js', line: 1 }]);
        } finally { rm(dir); }
    });

    it('an exported name reaches the files that import it and the files that hold the module', () => {
        const dir = repo({
            'a.js': 'function keep() { return 1; }\nmodule.exports = { keep };\n',
            // Imports a name the module does not have yet.
            'named.js': 'const { keep, later } = require("./a");\nmodule.exports = { run: () => keep() + later() };\n',
            // Holds the module and reaches for the member.
            'held.js': 'const a = require("./a");\nmodule.exports = { run: () => a.keep() + a.later() };\n',
            // Its own `later`: never this one.
            'apart.js': 'function later() { return 0; }\nmodule.exports = { later };\n',
        });
        try {
            write(dir, 'a.js', 'function keep() { return 1; }\nfunction later() { return 2; }\nmodule.exports = { keep, later };\n');
            const item = added(dir, 'later');
            assert.strictEqual(answer(item), 'review(name-in-use)');
            assert.deepStrictEqual([...new Set(item.sites.map(site => site.file))], ['held.js', 'named.js']);
        } finally { rm(dir); }
    });

    it('a star import takes whatever the module has', () => {
        const dir = repo({
            'm.py': 'def keep():\n    return 1\n',
            'star.py': 'from m import *\n\n\ndef run(later):\n    return keep() + later\n',
            'apart.py': 'def run(later):\n    return later\n',
        });
        try {
            write(dir, 'm.py', 'def keep():\n    return 1\n\n\ndef later():\n    return 2\n');
            const item = added(dir, 'later');
            assert.strictEqual(answer(item), 'review(name-in-use)');
            assert.deepStrictEqual([...new Set(item.sites.map(site => site.file))], ['star.py']);
        } finally { rm(dir); }
    });

    it('scripts without module syntax share one scope', () => {
        const dir = repo({
            'a.js': 'function keep() { return 1; }\n',
            'b.js': 'function run() { return later(); }\n',
        });
        try {
            write(dir, 'a.js', 'function keep() { return 1; }\nfunction later() { return 2; }\n');
            const item = added(dir, 'later');
            assert.strictEqual(answer(item), 'review(name-in-use)');
            assert.deepStrictEqual(item.sites.map(site => site.file), ['b.js']);
        } finally { rm(dir); }
    });

    it('a member can be reached through a receiver from anywhere', () => {
        const dir = repo({
            'a.py': 'class Box:\n    def size(self):\n        return 1\n',
            'b.py': 'def run(thing):\n    return thing.weight()\n',
        });
        try {
            write(dir, 'a.py', 'class Box:\n    def size(self):\n        return 1\n\n    def weight(self):\n        return 2\n');
            const item = added(dir, 'weight');
            assert.strictEqual(answer(item), 'review(name-in-use)');
            assert.deepStrictEqual(item.sites, [{ file: 'b.py', line: 2 }]);
        } finally { rm(dir); }
    });
});

describe('check: an addition is inert only when nothing that existed can reach it', () => {
    // [label, base files, edit, expected verdict string for the added symbol]
    const CASES = [
        ['py: a method that overrides an inherited one',
            { 'a.py': 'class Base:\n    def run(self):\n        return 1\n\n\nclass Child(Base):\n    def other(self):\n        return 2\n' },
            dir => edit(dir, 'a.py', '    def other(self):\n        return 2\n', '    def other(self):\n        return 2\n\n    def run(self):\n        return 3\n'),
            'run:added=review(name-in-use,overrides-inherited)'],
        ['java: a new abstract method every implementer must now supply',
            { 'A.java': 'interface Contract {\n    void keep();\n}\nclass Impl implements Contract {\n    public void keep() {}\n}\n' },
            dir => edit(dir, 'A.java', '    void keep();\n', '    void keep();\n    void fresh();\n'),
            'fresh:added=review(new-requirement)'],
        ['rust: a new required trait method',
            { 'a.rs': 'trait Contract {\n    fn keep(&self);\n}\nstruct Impl;\nimpl Contract for Impl {\n    fn keep(&self) {}\n}\n' },
            dir => edit(dir, 'a.rs', '    fn keep(&self);\n', '    fn keep(&self);\n    fn fresh(&self);\n'),
            'fresh:added=review(new-requirement)'],
        ['py: a member the runtime calls by name',
            { 'a.py': 'class Box:\n    def size(self):\n        return 1\n' },
            dir => edit(dir, 'a.py', '        return 1\n', '        return 1\n\n    def __len__(self):\n        return 1\n'),
            '__len__:added=review(protocol-member)'],
        ['py: a handler registered by a decorator',
            { 'web.py': 'from flask import Flask\n\napp = Flask(__name__)\n' },
            dir => write(dir, 'web.py', 'from flask import Flask\n\napp = Flask(__name__)\n\n\n@app.route("/fresh")\ndef fresh_route():\n    return "ok"\n'),
            'fresh_route:added=review(registered)'],
        // A class that declares a private or protected member has no values
        // but its own instances. Its public members are still enumerated
        // (keyof, mapped types): a new one is review, a new hidden one is
        // seen by nothing.
        ['ts: a novel public method of a class that declares a private member',
            { 'a.ts': 'class Box {\n  private count = 0;\n  size() { return this.count; }\n}\nnew Box().size();\n' },
            dir => edit(dir, 'a.ts', '  size() { return this.count; }\n', '  size() { return this.count; }\n  freshlyNamed() { return 2; }\n'),
            'freshlyNamed:added=review(shape-of-existing-type)'],
        ['ts: a novel private method of a class that declares a private member is ready',
            { 'a.ts': 'class Box {\n  private count = 0;\n  size() { return this.count; }\n}\nnew Box().size();\n' },
            dir => edit(dir, 'a.ts', '  size() { return this.count; }\n', '  size() { return this.count; }\n  private freshlyNamed() { return 2; }\n'),
            'freshlyNamed:added=ready'],
        // The constructor's type is its own contract: a static member is
        // part of it whatever the instances are held to.
        ['ts: a novel private static method of a class that declares a private member',
            { 'a.ts': 'class Box {\n  private count = 0;\n  size() { return this.count; }\n}\nnew Box().size();\n' },
            dir => edit(dir, 'a.ts', '  size() { return this.count; }\n', '  size() { return this.count; }\n  private static freshlyNamed() { return 2; }\n'),
            'freshlyNamed:added=review(shape-of-existing-type)'],
        ['ts: a private constructor is not a private member',
            { 'a.ts': 'class Box {\n  private constructor() {}\n  size() { return 1; }\n}\nexport const box: Box = { size: () => 1 };\n' },
            dir => edit(dir, 'a.ts', '  size() { return 1; }\n', '  size() { return 1; }\n  private freshlyNamed() { return 2; }\n'),
            'freshlyNamed:added=blocked(literal-lacks-new-member,shape-of-existing-type)'],
        // A class with none is compared by shape, like an interface.
        ['ts: a novel method of a class compared by shape is review',
            { 'a.ts': 'class Box {\n  size() { return 1; }\n}\nnew Box().size();\n' },
            dir => edit(dir, 'a.ts', '  size() { return 1; }\n', '  size() { return 1; }\n  freshlyNamed() { return 2; }\n'),
            'freshlyNamed:added=review(shape-of-existing-type)'],
        // An inherited private member is shared by every class that
        // inherits it: any of them with the class's members is a value.
        ['ts: a private member of an ancestor does not hold the class',
            { 'a.ts': 'class Base {\n  protected seed = 0;\n}\nclass Box extends Base {\n  size() { return 1; }\n}\nnew Box().size();\n' },
            dir => edit(dir, 'a.ts', '  size() { return 1; }\n', '  size() { return 1; }\n  freshlyNamed() { return 2; }\n'),
            'freshlyNamed:added=review(shape-of-existing-type)'],
        ['js: a class in a language with no type checker is reached by name only',
            { 'a.js': 'class Box {\n  size() { return 1; }\n}\nmodule.exports = { Box };\n' },
            dir => edit(dir, 'a.js', '  size() { return 1; }\n', '  size() { return 1; }\n  freshlyNamed() { return 2; }\n'),
            'freshlyNamed:added=ready'],
        ['c++: a virtual member makes an aggregate something else',
            { 'a.cpp': 'struct Point {\n    int x;\n    int y;\n};\nint main() { Point p{1, 2}; return p.x; }\n' },
            dir => edit(dir, 'a.cpp', '    int y;\n', '    int y;\n    virtual int freshlyNamed() { return 1; }\n'),
            'freshlyNamed:added=review(shape-of-existing-type)'],
        ['rust: a new variant of an existing enum',
            { 'a.rs': 'pub enum Kind {\n    A,\n}\n' },
            dir => edit(dir, 'a.rs', '    A,\n', '    A,\n    FreshlyNamed,\n'),
            'FreshlyNamed:added=review(field-of-existing-type)'],
        ['ts: a novel class and its members are ready',
            { 'a.ts': 'export const one = 1;\n' },
            dir => write(dir, 'b.ts', 'export class FreshBox {\n  freshSize() { return 1; }\n}\n'),
            'freshSize:added=ready'],
    ];
    for (const [label, files, change, expected] of CASES) {
        it(label, () => {
            const dir = repo(files);
            try {
                change(dir);
                const result = checked(dir);
                assert.ok(verdicts(result).includes(expected), verdicts(result).join('  '));
            } finally { rm(dir); }
        });
    }
});

describe('fix #506b: where the paths of a body end', () => {
    const lines = (...rows) => rows.join('\n') + '\n';
    const span = text => [1, text.split('\n').length - 1];
    // What moved between two bodies of one callable: null, or the words.
    const moved = (language, before, after, symbol = {}) => {
        const contract = text => callableContract(parseRevision(text, language), language,
            { startLine: span(text)[0], endLine: span(text)[1], ...symbol });
        return classifyChange(contract(before), contract(after), language).pathEndsMoved;
    };
    const gone = (...words) => ({ removed: words, added: [] });

    // [label, language, before, after, expected]
    const CASES = [
        ['py: a raise replaced by a statement', 'python',
            lines('def f(k) -> int:', '    if k:', '        return 1', '    raise ValueError(k)'),
            lines('def f(k) -> int:', '    if k:', '        return 1', '    print(k)'), gone('return or throw')],
        ['py: what is raised, and what a return returns, move no end', 'python',
            lines('def f(k) -> int:', '    if k:', '        return 1', '    raise ValueError(k)'),
            lines('def f(k) -> int:', '    if k:', '        return 2', '    raise KeyError(k)'), null],
        ['py: a return turned into a raise still ends the path', 'python',
            lines('def f(k) -> int:', '    if k:', '        return 1', '    return 2'),
            lines('def f(k) -> int:', '    if k:', '        return 1', '    raise ValueError(k)'), null],
        ['py: a call of something not read may never return', 'python',
            lines('def f(k) -> int:', '    if k:', '        stop(k)', '    return 1'),
            lines('def f(k) -> int:', '    if k:', '        print(k)', '    return 1'), gone('call of stop')],
        ['py: such a call replaced by a statement that ends the path for certain', 'python',
            lines('def f(k) -> int:', '    if k:', '        stop(k)', '    return 1'),
            lines('def f(k) -> int:', '    if k:', '        raise ValueError(k)', '    return 1'), null],
        ['py: a raise replaced by a call that may return', 'python',
            lines('def f(k) -> int:', '    if k:', '        raise ValueError(k)', '    return 1'),
            lines('def f(k) -> int:', '    if k:', '        stop(k)', '    return 1'), gone('return or throw')],
        ['py: what a bare call is passed moves nothing', 'python',
            lines('def f(k) -> int:', '    stop(k)', '    return 1'),
            lines('def f(k) -> int:', '    stop(k, 2)', '    return 1'), null],
        ['py: a builtin that returns is no end', 'python',
            lines('def f(k) -> int:', '    print(k)', '    return 1'),
            lines('def f(k) -> int:', '    return 1'), null],
        ['py: an added end moves nothing', 'python',
            lines('def f(k) -> int:', '    return 1'),
            lines('def f(k) -> int:', '    if k:', '        raise ValueError(k)', '    stop(k)', '    return 1'), null],
        ['py: the condition an end stands under is not where it stands', 'python',
            lines('def f(k, j) -> int:', '    if k:', '        return 1', '    return 2'),
            lines('def f(k, j) -> int:', '    if j:', '        return 1', '    return 2'), null],
        ['py: an end moved to the other branch', 'python',
            lines('def f(k) -> int:', '    if k:', '        return 1', '    else:', '        print(k)', '    return 2'),
            lines('def f(k) -> int:', '    if k:', '        print(k)', '    else:', '        return 1', '    return 2'), gone('return or throw')],
        ['py: an end wrapped in a handler', 'python',
            lines('def f(k) -> int:', '    return 1'),
            lines('def f(k) -> int:', '    try:', '        return 1', '    except ValueError:', '        pass'), gone('return or throw')],
        ['py: an assertion removed', 'python',
            lines('def f(k) -> int:', '    assert k is not None', '    return k'),
            lines('def f(k) -> int:', '    return k'), gone('assert')],
        ['py: what an assertion tests is not where a path ends', 'python',
            lines('def f(k, j) -> int:', '    assert k is not None', '    return k'),
            lines('def f(k, j) -> int:', '    assert j is not None', '    return k'), null],
        ['py: a break added under an endless loop opens the code after it', 'python',
            lines('def f(k) -> int:', '    while True:', '        if k:', '            return 1'),
            lines('def f(k) -> int:', '    while True:', '        if k:', '            return 1', '        break'),
            { removed: [], added: ['break'] }],
        ['py: a break added under a loop with a condition', 'python',
            lines('def f(k) -> int:', '    while k:', '        k -= 1', '    return 1'),
            lines('def f(k) -> int:', '    while k:', '        k -= 1', '        break', '    return 1'), null],
        ['py: an endless loop given a condition', 'python',
            lines('def f(k) -> int:', '    while True:', '        if k:', '            return 1'),
            lines('def f(k) -> int:', '    while k:', '        if k:', '            return 1'), gone('endless loop')],
        ['py: a manager replaced around an end', 'python',
            lines('def f(k) -> int:', '    with open(k) as h:', '        return 1'),
            lines('def f(k) -> int:', '    with suppress(E):', '        return 1'), gone('return or throw')],
        ['py: what a manager is called with', 'python',
            lines('def f(k) -> int:', '    with open(k) as h:', '        return 1'),
            lines('def f(k) -> int:', '    with open(k, "r") as h:', '        return 1'), null],
        ['py: an end inside a closure is the closure\'s', 'python',
            lines('def f(k) -> int:', '    def g():', '        raise ValueError(k)', '    return 1'),
            lines('def f(k) -> int:', '    def g():', '        print(k)', '    return 1'), null],
        // The last thing a callable runs, under a result written as the unit type.
        ['py: the last statement of a callable written to return None', 'python',
            lines('def f(k) -> None:', '    print(k)', '    stop(k)'),
            lines('def f(k) -> None:', '    print(k)'), null],
        ['py: the same end with a statement after it', 'python',
            lines('def f(k) -> None:', '    if k is None:', '        stop(k)', '    print(k + 1)'),
            lines('def f(k) -> None:', '    if k is None:', '        print(k)', '    print(k + 1)'), gone('call of stop')],
        ['py: the same end at the end of a loop body', 'python',
            lines('def f(k) -> None:', '    for item in k:', '        stop(item)'),
            lines('def f(k) -> None:', '    for item in k:', '        print(item)'), gone('call of stop')],
        ['py: the last statement with no result written: the result is read from the body', 'python',
            lines('def f(k):', '    print(k)', '    stop(k)'),
            lines('def f(k):', '    print(k)'), gone('call of stop')],
        ['ts: the last statement of a void function', 'typescript',
            lines('function f(k: string): void {', '    console.log(k);', '    halt(k);', '}'),
            lines('function f(k: string): void {', '    console.log(k);', '}'), null],
        ['ts: the same call with a statement after it', 'typescript',
            lines('function f(k: string): void {', '    halt(k);', '    console.log(k);', '}'),
            lines('function f(k: string): void {', '    console.log(k);', '}'), gone('call of halt')],
        ['ts: a constructor answers for the members it assigns', 'typescript',
            lines('class Box {', '    constructor(k: string) {', '        halt(k);', '    }', '}'),
            lines('class Box {', '    constructor(k: string) {', '    }', '}'), gone('call of halt')],
        ['ts: a throw replaced under a condition', 'typescript',
            lines('function f(k: string | null): string {', '    if (k === null) {', '        throw new Error();', '    }', '    return k;', '}'),
            lines('function f(k: string | null): string {', '    if (k === null) {', '        console.log(k);', '    }', '    return k;', '}'),
            gone('return or throw')],
        ['ts: a member of a namespace whose members return', 'typescript',
            lines('function f(k: string): number {', '    console.log(k);', '    return 1;', '}'),
            lines('function f(k: string): number {', '    return 1;', '}'), null],
        // Go: `panic` alone ends a path, and vet rejects code after an end.
        ['go: panic removed', 'go',
            lines('func f(k string) int {', '\tif k == "a" {', '\t\treturn 1', '\t}', '\tpanic(k)', '}'),
            lines('func f(k string) int {', '\tif k == "a" {', '\t\treturn 1', '\t}', '}'), gone('return or throw')],
        ['go: any other call is no end', 'go',
            lines('func f(k string) int {', '\tos.Exit(1)', '\treturn 1', '}'),
            lines('func f(k string) int {', '\treturn 1', '}'), null],
        ['go: an end added before a statement of its block', 'go',
            lines('func f(k string) int {', '\twarn()', '\treturn 1', '}'),
            lines('func f(k string) int {', '\tpanic(k)', '\twarn()', '\treturn 1', '}'), { removed: [], added: ['return or throw'] }],
        ['go: an end added as the last statement of a branch', 'go',
            lines('func f(k string) int {', '\twarn()', '\treturn 1', '}'),
            lines('func f(k string) int {', '\tif k == "a" {', '\t\treturn 0', '\t}', '\twarn()', '\treturn 1', '}'), null],
        ['go: the last statement of a function with no result', 'go',
            lines('func f(k string) {', '\twarn()', '\tpanic(k)', '}'),
            lines('func f(k string) {', '\twarn()', '}'), null],
        // Rust: a macro is not read; a block ends in its last expression.
        ['rust: a diverging macro replaced', 'rust',
            lines('fn f(k: &str) -> i32 {', '    if k == "a" {', '        return 1;', '    }', '    panic!("no");', '}'),
            lines('fn f(k: &str) -> i32 {', '    if k == "a" {', '        return 1;', '    }', '    println!("no");', '}'),
            gone('return or throw')],
        ['rust: one diverging macro for another', 'rust',
            lines('fn f(k: &str) -> i32 {', '    panic!("no");', '}'),
            lines('fn f(k: &str) -> i32 {', '    unreachable!("no");', '}'), null],
        ['rust: a macro the language does not define may diverge', 'rust',
            lines('fn f(k: &str) -> i32 {', '    bail!("no");', '    1', '}'),
            lines('fn f(k: &str) -> i32 {', '    1', '}'), gone('call of bail!')],
        ['rust: the value a body ends with', 'rust',
            lines('fn f(k: &str) -> i32 {', '    warn();', '    1', '}'),
            lines('fn f(k: &str) -> i32 {', '    warn();', '}'), gone('return or throw')],
        ['rust: the last statement of a function with no result', 'rust',
            lines('fn f(k: &str) {', '    warn();', '    panic!("no");', '}'),
            lines('fn f(k: &str) {', '    warn();', '}'), null],
        // Java: no call ends a path; a statement after an end is an error.
        ['java: a throw replaced', 'java',
            lines('class A { int f(String k) {', '    if (k == null) {', '        return 1;', '    }', '    throw new IllegalStateException();', '} }'),
            lines('class A { int f(String k) {', '    if (k == null) {', '        return 1;', '    }', '    k = "b";', '} }'),
            gone('return or throw')],
        ['java: a call is no end', 'java',
            lines('class A { int f(String k) {', '    System.exit(1);', '    return 1;', '} }'),
            lines('class A { int f(String k) {', '    return 1;', '} }'), null],
        ['java: the other branch', 'java',
            lines('class A { int f(String k) {', '    if (k == null) {', '        return 1;', '    } else {', '        k = "a";', '    }', '    return 2;', '} }'),
            lines('class A { int f(String k) {', '    if (k == null) {', '        k = "a";', '    } else {', '        return 1;', '    }', '    return 2;', '} }'),
            gone('return or throw')],
        // No toolchain to hold the body to its paths.
        ['c++: the compiler warns and accepts', 'cpp',
            lines('int f(int k) {', '    if (k) {', '        return 1;', '    }', '    throw 1;', '}'),
            lines('int f(int k) {', '    if (k) {', '        return 1;', '    }', '    k = 2;', '}'), null],
        ['js: no checker', 'javascript',
            lines('function f(k) {', '    if (k) {', '        return 1;', '    }', '    throw new Error();', '}'),
            lines('function f(k) {', '    if (k) {', '        return 1;', '    }', '    k = 2;', '}'), null],
    ];
    for (const [label, language, before, after, expected] of CASES) {
        it(label, () => assert.deepStrictEqual(moved(language, before, after), expected));
    }

    it('says what moved on the item and in its action line, whoever depends on the callable', () => {
        const base = { 'lib.py': lines('from typing import NoReturn', '', '',
            'def fail() -> NoReturn:', '    raise ValueError("no")', '', '',
            'def warn() -> None:', '    print("warn")', '', '',
            'def pick(key: str) -> int:', '    if key == "a":', '        return 1', '    fail()', '', '',
            'def show(value):', '    if value is None:', '        fail()', '    print(value + 1)') };
        const dir = repo(base);
        try {
            edit(dir, 'lib.py', '        return 1\n    fail()\n', '        return 1\n    warn()\n');
            edit(dir, 'lib.py', '    if value is None:\n        fail()\n', '    if value is None:\n        pass\n');
            const result = checked(dir);
            // Nothing calls either function: no absence of dependents settles a body.
            assert.deepStrictEqual(verdicts(result),
                ['pick:modified=review(path-end-changed)', 'show:modified=review(path-end-changed)']);
            const pick = result.changed.find(item => item.name === 'pick');
            assert.strictEqual(pick.change, 'inert');
            assert.deepStrictEqual(pick.pathEnds, { removed: ['return or throw'], added: [] });
            assert.strictEqual(pick.outgoingReview, undefined, 'the call that replaced it is a settled call');
            const messages = result.actions.filter(action => action.kind === 'body_change').map(action => action.message);
            assert.strictEqual(messages.length, 2);
            assert.match(messages[0], /^pick: where a path through its body ends changed .*\(removed or replaced: return or throw\)$/);
            const text = output.formatCheck(result);
            assert.match(text, /^ {2}pick \(lib\.py:12\) \[MODIFIED, path-end-changed\]/m);
            assert.match(text, /^ {2}⚠ pick: where a path through its body ends changed/m);
            assert.doesNotMatch(text, /pick: [^\n]*review its \d+ caller/);
        } finally { rm(dir); }
    });

    it('a call written to return a never type is an end for certain, by what the name means in its file', () => {
        const never = lines('from typing import NoReturn', '', '', 'def fail() -> NoReturn:', '    raise ValueError("no")', '', '',
            'def pick(key: str) -> int:', '    if key == "a":', '        return 1', '    raise ValueError(key)');
        const own = never.replace('from typing import NoReturn', 'class NoReturn:\n    pass');
        for (const [source, expected] of [[never, ['pick:modified=ready']], [own, ['pick:modified=review(path-end-changed)']]]) {
            const dir = repo({ 'lib.py': source });
            try {
                edit(dir, 'lib.py', '    raise ValueError(key)\n', '    fail()\n');
                assert.deepStrictEqual(verdicts(checked(dir)).filter(row => row.startsWith('pick:')), expected);
            } finally { rm(dir); }
        }
    });
});

describe('fix #506: what a decorator registers, and which reflection reaches an addition', () => {
    const BASE = { 'app.py': 'def existing(level, label):\n    return level, label\n\n\nclass Old:\n    amount = 1\n',
        'tests/test_app.py': 'from app import existing\n\n\ndef test_existing():\n    assert existing(1, 2)\n' };
    const added = (files, change) => {
        const dir = repo(files);
        try {
            change(dir);
            return verdicts(checked(dir));
        } finally { rm(dir); }
    };

    it('a decorator resolved to an identity that hands the declaration back registers nothing', () => {
        const found = added(BASE, dir => {
            write(dir, 'app.py', BASE['app.py'] + '\n\nfrom dataclasses import dataclass\nimport functools\n\n\n' +
                '@dataclass(frozen=True)\nclass Reading:\n    label: str\n    level: float\n    amount: float = 0.0\n\n\n' +
                '@functools.lru_cache(maxsize=None)\ndef cached(n):\n    return n\n');
            write(dir, 'tests/test_app.py', BASE['tests/test_app.py'] + '\nimport pytest\n\n\n' +
                '@pytest.mark.parametrize("value", [1, 2])\ndef test_values(value):\n    assert value\n\n\n' +
                '@pytest.fixture\ndef sample():\n    return 1\n');
        });
        // The class, and its fields whose names the project already uses:
        // nothing that existed can hold a value of a class that is new.
        for (const ready of ['Reading:added=ready', 'label:added=ready', 'level:added=ready', 'amount:added=ready',
            'cached:added=ready', 'test_values:added=ready']) assert.ok(found.includes(ready), found.join('  '));
        // A fixture is requested by its name: the framework reaches it.
        assert.ok(found.includes('sample:added=review(registered)'), found.join('  '));
    });

    it('a decorator whose identity is not proven, or that a project module supplies, still may register', () => {
        // The name `dataclass` is the project's own here.
        const own = added({ ...BASE, 'dataclasses.py': 'REGISTRY = []\n\n\ndef dataclass(cls):\n    REGISTRY.append(cls)\n    return cls\n' },
            dir => write(dir, 'app.py', BASE['app.py'] + '\n\nfrom dataclasses import dataclass\n\n\n@dataclass\nclass Reading:\n    level: float = 0.0\n'));
        assert.ok(own.includes('Reading:added=review(registered)'), own.join('  '));
        assert.ok(own.includes('level:added=review(name-in-use)'), own.join('  '));
        // A local rebinding is no identity; a registering decorator in the stack decides.
        const rebound = added(BASE, dir => write(dir, 'app.py', BASE['app.py'] +
            '\n\nfrom dataclasses import dataclass\n\nHANDLERS = []\n\n\ndef register(cls):\n    HANDLERS.append(cls)\n    return cls\n\n\n' +
            '@register\n@dataclass\nclass Reading:\n    level: float = 0.0\n'));
        assert.ok(rebound.includes('Reading:added=review(registered)'), rebound.join('  '));
    });

    it('a member of a new owner is judged by its owner\'s name in source that is read and not analyzed', () => {
        const fresh = 'class FreshRecord:\n    low: float = 1.0\n';
        // The member's spelling in a file of another language is about something else.
        const member = added({ ...BASE, 'notes.rb': 'low = 1\n' }, dir => write(dir, 'fresh.py', fresh));
        assert.ok(member.includes('low:added=ready'), member.join('  '));
        // The owner's spelling there may be a use of the owner.
        const owner = added({ ...BASE, 'notes.rb': 'FreshRecord.new\n' }, dir => write(dir, 'fresh.py', fresh));
        assert.ok(owner.includes('low:added=review(novelty-unknown)'), owner.join('  '));
        assert.ok(owner.includes('FreshRecord:added=review(novelty-unknown)'), owner.join('  '));
    });

    it('a field added to a dataclass that existed is still part of how it is constructed', () => {
        const base = { 'app.py': 'from dataclasses import dataclass\n\n\n@dataclass\nclass Reading:\n    level: float\n\n\ndef make():\n    return Reading(1.0)\n' };
        const found = added(base, dir => edit(dir, 'app.py', '    level: float\n', '    level: float\n    freshly_named: int\n'));
        assert.ok(found.includes('freshly_named:added=review(field-of-existing-type)'), found.join('  '));
    });

    it('a test double the change wrote for the declaration it adds is no reach from existing code', () => {
        const base = { 'app.py': 'def public():\n    return 1\n', 'tests/test_app.py': 'import app\n\n\ndef test_public():\n    assert app.public() == 1\n' };
        const own = added(base, dir => {
            write(dir, 'app.py', base['app.py'] + '\n\ndef _only_patched():\n    return 0\n\n\ndef _by_path():\n    return 0\n');
            write(dir, 'tests/test_app.py', base['tests/test_app.py'] + '\n\ndef test_only(monkeypatch, mocker):\n' +
                '    monkeypatch.setattr(app, "_only_patched", lambda: 2)\n    mocker.patch("app._by_path", return_value=3)\n');
        });
        assert.ok(own.includes('_only_patched:added=ready'), own.join('  '));
        assert.ok(own.includes('_by_path:added=ready'), own.join('  '));
        // A site that existed names the declaration before it was there:
        // existing code reaches the new one.
        const existing = { ...base, 'tests/test_app.py': base['tests/test_app.py'] +
            '\n\ndef test_absent(monkeypatch):\n    monkeypatch.setattr(app, "_only_patched", lambda: 2)\n' };
        const prior = added(existing, dir => write(dir, 'app.py', base['app.py'] + '\n\ndef _only_patched():\n    return 0\n'));
        assert.ok(prior.includes('_only_patched:added=review(reflection-reachable)'), prior.join('  '));
        // A name built at runtime on an added line names more than the declaration.
        const pattern = added(base, dir => {
            write(dir, 'app.py', base['app.py'] + '\n\ndef _load_cache():\n    return 0\n');
            write(dir, 'tests/test_app.py', base['tests/test_app.py'] + '\n\ndef test_any(monkeypatch):\n' +
                '    for kind in ("cache", "disk"):\n        monkeypatch.setattr(app, "_load_" + kind, lambda: 2)\n');
        });
        assert.ok(pattern.includes('_load_cache:added=review(reflection-reachable)'), pattern.join('  '));
    });
});

describe('fix #580: a changed local binding of a surviving bare call', () => {
    function moved(language, before, after) {
        const read = text => callableContract(parseRevision(text, language), language,
            { startLine: 1, endLine: text.split('\n').length });
        return classifyChange(read(before), read(after), language).shadowedCalls;
    }

    it('orders all affected sites by line and column, including repeated invocations', () => {
        const body = type => [
            'package probe', 'func run() {',
            `    a := func(n ${type}) {}`, `    b := func(n ${type}) {}`,
            '    b(1); a(1); b(1)', '    a(1)', '}',
        ].join('\n');
        assert.deepStrictEqual(moved('go', body('int'), body('string')), [
            { name: 'b', line: 5, column: 4 }, { name: 'a', line: 5, column: 10 },
            { name: 'b', line: 5, column: 16 }, { name: 'a', line: 6, column: 4 },
        ]);
    });

    it('does not reach backward through ordered declarations, or through member names', () => {
        const base = 'package probe\nfunc run() {\n    sink(1)\n    x.sink(1)\n}';
        const after = base.replace('    x.', '    sink := func(n string) {}\n    x.');
        assert.deepStrictEqual(moved('go', base, after), []);
        const js = 'function run() {\n  sink(1)\n}';
        assert.deepStrictEqual(moved('javascript', js, js.replace('  sink', '  x.sink = 1\n  sink')), []);
    });

    it('retains the declared type beside a later assignment', () => {
        const body = type => [
            'function run() {', `  let sink: (x: ${type}) => void;`,
            '  sink = () => {};', '  sink("s");', '}',
        ].join('\n');
        assert.deepStrictEqual(moved('typescript', body('string'), body('number')),
            [{ name: 'sink', line: 4, column: 2 }]);
    });

    it('recognizes plain function values and distinguishes a Java method from a local variable', () => {
        for (const [language, body, binding] of [
            ['javascript', 'function run() {\n  sink(1)\n}', 'const sink = x => x'],
            ['c', 'void run(void) {\n  sink(1);\n}', 'void (*sink)(int) = other;'],
            ['java', 'class A { void run() {\n  sink(1);\n} }', 'int sink = 2;'],
        ]) {
            const after = body.replace('  sink', `  ${binding}\n  sink`);
            assert.deepStrictEqual(moved(language, body, after), language === 'java' ? [] :
                [{ name: 'sink', line: 3, column: 2 }], language);
        }
    });
});

describe('fix #577: checked callable expressions in TSX', () => {
    for (const operator of ['satisfies', 'as']) {
        it(`keeps an uncalled arrow under ${operator} for review through parentheses`, () => {
            const dir = repo({
                'lib.tsx': 'type Handler = (c: number) => number;\n' +
                    `const h = (((c: number) => {\n  return 1;\n}) ${operator} Handler);\nexport {};\n`,
            });
            try {
                edit(dir, 'lib.tsx', 'return 1;', 'return "bad";');
                assert.deepStrictEqual(verdicts(checked(dir)), ['h:modified=review(inferred-return-contract)']);
            } finally { rm(dir); }
        });
    }
});

describe('fix #586: a literal result under a fixed written signature', () => {
    function compare(before, after, language = 'typescript') {
        const contract = source => callableContract(parseRevision(source, language), language,
            { startLine: 1, endLine: source.split('\n').length },
            { boundReturnType: written => written.text === 'Handler' ? 'number' : null });
        return classifyChange(contract(before), contract(after), language);
    }

    it('settles matching string and boolean literals in TS and TSX', () => {
        for (const language of ['typescript', 'tsx']) {
            const text = 'const h = (/* note */ (() => { return "a"; }) as () => string);';
            const flag = 'const h: () => boolean = ((() => { return true; }));';
            assert.strictEqual(compare(text, text.replace('"a"', '"b"'), language).kind, 'inert');
            assert.strictEqual(compare(flag, flag.replace('true', 'false'), language).kind, 'inert');
            assert.deepStrictEqual(compare(flag, flag.replace('true', '1'), language).reasons,
                ['inferred-return-contract']);
        }
    });

    it('fix #596: the inner name of a function expression keeps its inferred result', () => {
        for (const language of ['typescript', 'tsx']) {
            const change = source => compare(source, source.replace('return true;', 'return false;'), language);
            for (const [head, tail] of [
                ['const h: () => boolean = function inner() {', '};'],
                ['const h: () => boolean = (function inner() {', '});'],
                ['const h = (function inner() {', '}) as () => boolean;'],
            ]) {
                for (const use of [
                    'const flag: true = inner();',
                    'const read = () => { const f: () => true = inner; };',
                    'const box: { inner: () => true } = { inner };',
                    'const f: () => true = inn\\u0065r;',
                ]) {
                    const source = [head, use, 'return true;', tail].join('\n');
                    assert.deepStrictEqual(change(source).reasons, ['inferred-return-contract'], source);
                }
                const unused = [head, '/* inner */ const box = { inner: 1 };', 'return true;', tail].join('\n');
                assert.strictEqual(change(unused).kind, 'inert', unused);
            }
        }
    });

    it('requires an unchanged, non-generic signature from the same revision', () => {
        const local = 'type Handler = (x: number) => number;\n';
        const body = 'const h = ((x: number) => { return 1; }) as Handler;';
        const next = body.replace('return 1;', 'return 42;');
        assert.strictEqual(compare(local + body, local + next).kind, 'inert');
        assert.strictEqual(compare(local + body, local.replace('x: number', 'x: 1') + next).kind, 'contract');
        for (const prefix of ['type Handler<T = number> = (x: T) => number;\n', 'import { Handler } from "./types";\n']) {
            assert.strictEqual(compare(prefix + body, prefix + next).kind, 'contract');
        }
    });

    it('leaves a changed call, a changed header and a result without literal evidence for review', () => {
        const body = 'const h = ((x: number) => { return 1; }) as (x: number) => number;';
        const next = body.replace('return 1;', 'return 42;');
        const call = compare(body, next.replace('return', 'check(x); return'));
        assert.ok(call.changedCalls.length > 0);
        assert.deepStrictEqual(call.reasons, ['inferred-return-contract']);
        assert.deepStrictEqual(compare(body, next.replace('x: number', 'y: number')).reasons,
            ['header', 'inferred-return-contract']);
        assert.strictEqual(compare(body.replace('return 1;', 'return x;'), next).kind, 'contract');
        assert.strictEqual(compare(body, next.replace('return 42;', 'return 42 + x;')).kind, 'contract');
    });
});

describe('fix #637: literal results under a single TypeScript satisfies check', () => {
    for (const language of ['typescript', 'tsx']) {
        function change(source, next = source.replace('return 1;', 'return 42;')) {
            const contract = text => callableContract(parseRevision(text, language), language,
                { startLine: 1, endLine: text.split('\n').length },
                { boundReturnType: written => written.text === 'Handler' ? 'number' : null });
            return classifyChange(contract(source), contract(next), language);
        }

        it(language + ': only a widened number or string literal under the same signature', () => {
            const alias = 'type Handler = () => number;\n';
            for (const binding of [
                'const h = ((() => { return 1; }) satisfies Handler);',
                'const h = function() { return 1; } satisfies Handler;',
                'const h = (() => { return 1; }) satisfies () => number;',
                'const box = { h: () => { return 1; } } satisfies { h: Handler };',
                'const box = { h() { return 1; } } satisfies { h: Handler };',
            ]) {
                const source = alias + binding;
                assert.strictEqual(change(source).kind, 'inert', binding);
                assert.ok(change(source, source.replace('return 1;', 'return "bad";')).reasons
                    .includes('inferred-return-contract'), binding);
            }
            const string = 'const h = (() => { return "a"; }) satisfies () => string;';
            assert.strictEqual(change(string, string.replace('"a"', '"b"')).kind, 'inert');
            for (const escape of ['"\\8"', '"\\009"', '"\\u{110000}"']) {
                assert.ok(change(string, string.replace('"a"', escape)).reasons
                    .includes('inferred-return-contract'), escape);
            }
            const number = 'const h = (() => { return 1; }) satisfies () => number;';
            for (const newline of ['\n', '\r', '\u2028', '\u2029']) {
                const broken = number.replace('return 1;', 'return /*' + newline + '*/ 2;');
                assert.ok(change(number, broken).reasons.includes('inferred-return-contract'), JSON.stringify(newline));
            }
            const throwing = number.replace('return 1;', 'if (true) throw 0; return 1;');
            assert.ok(change(throwing, throwing.replace('throw 0;', 'throw\n0;').replace('return 1;', 'return 2;'))
                .reasons.includes('inferred-return-contract'));
            for (const literal of ['00', '008', '010', '0_9', '1n']) {
                assert.ok(change(number, number.replace('return 1;', 'return ' + literal + ';')).reasons
                    .includes('inferred-return-contract'), literal);
            }
            for (const literal of ['0', '0.5', '0x10', '1_000']) {
                assert.strictEqual(change(number, number.replace('return 1;', 'return ' + literal + ';')).kind,
                    'inert', literal);
            }
        });

        it(language + ': retains review for narrow, nested, ambiguous or changed checks', () => {
            const boolean = 'const h = (() => { return true; }) satisfies () => boolean; const flag: true = h();';
            assert.ok(change(boolean, boolean.replace('return true;', 'return false;')).reasons
                .includes('inferred-return-contract'));
            const alias = 'type Handler = () => number;\n';
            const checked = 'const h = (() => { return 1; }) satisfies Handler;';
            for (const source of [
                'type Handler = () => 1 | 42;\n' + checked,
                'type Handler<T = unknown> = () => number;\n' + checked,
                'import { Handler } from "./lib";\n' + checked,
                'const h = (() => { return 1; }) satisfies () => 1 | 42;',
                alias + 'const h = ((() => { return 1; }) satisfies () => 1) satisfies Handler;',
                alias + 'const h: () => 1 = (() => { return 1; }) satisfies Handler;',
                alias + 'const box = { h() { return 1; } } satisfies { other: Handler };',
                alias + 'const box = { h() { return 1; }, tag: 1 } satisfies { h: Handler, tag: number };',
            ]) assert.ok(change(source).reasons.includes('inferred-return-contract'), source);
            const updated = checked.replace('return 1;', 'return 42;');
            assert.ok(change(alias + checked, 'type Handler = (x: number) => number;\n' + updated)
                .reasons.includes('inferred-return-contract'));
        });
    }
});

describe('fix #651: primitive expressions under a written arrow signature', () => {
    function compare(files, name, from, to, settled, file = 'lib.ts') {
        const dir = repo(files);
        try {
            edit(dir, file, from, to);
            const answers = [checked(dir)];
            git(dir, 'add', '-A');
            answers.push(checked(dir, { staged: true, forceStagedSnapshot: true }));
            for (const answer of answers) {
                const symbol = answer.changed.find(change => change.name === name);
                assert.strictEqual(symbol?.verdict, settled ? 'ready' : 'review',
                    to + ' — ' + verdicts(answer).join(' '));
                if (!settled) assert.ok(symbol.reasons.includes(name === 'outer'
                    ? 'returned-callable-changed' : 'inferred-return-contract'), verdicts(answer).join(' '));
            }
        } finally { rm(dir); }
    }

    it('widens checked field literals, retaining wrong results and generic class scopes', () => {
        for (const [head, value, settled] of [['Box', '42', true], ['Box', '"x"', false], ['Box<H>', '42', false]]) {
            const source = 'type H = () => number;\nclass ' + head +
                ' {\n  h = (() => {\n    return 1;\n  }) satisfies H;\n}\nexport {};\n';
            compare({ 'lib.ts': source }, 'h', 'return 1;', 'return ' + value + ';', settled);
        }
    });

    it('requires a fixed primitive across all signatures and every operand, including imported fields', () => {
        for (const [definition, target, async, next, settled] of [
            ['type H<R> = (x: Data) => R;', 'H<string>', '', '"/" + x.path', true],
            ['interface H { (x: Data): string; (x: Data, n: number): string; }', 'H', '', '"/" + x.path', true],
            ['interface H extends Base { label?: string; }', 'H', '', '"/" + x.path', true],
            ['type H = (x: Data) => Promise<string>;', 'H', 'async ', '"/" + x.path', true],
            ['type H = (x: Data) => Promise<string>;', 'H', 'async ', 'x.count', false],
            ['type H<R> = (x: Data) => R;', 'H<string>', '', 'x.path - 2', false],
            ['interface H { (x: Data): string; (x: Data, n: number): "x"; }', 'H', '', '"/" + x.path', false],
            ['interface H extends Base { (x: Data): "x"; }', 'H', '', '"/" + x.path', false],
        ]) {
            compare({
                'types.ts': 'interface Data { path: string; count: number; }\n' +
                    'interface Base { (x: Data): string; }\nexport ' + definition + '\n',
                'lib.tsx': 'import { H } from "./types";\nexport const h: ' + target + ' = ' + async +
                    '(x) => {\n  return x.path;\n};\n',
            }, 'h', 'return x.path;', 'return ' + next + ';', settled, 'lib.tsx');
        }
    });

    it('allows literal constants feeding arithmetic but rejects retyping, invalid literals and extra writes', () => {
        const capture = { 'lib.ts': 'type H = (x: number) => number;\nfunction outer(): H {\n' +
            '  const c = 1;\n  return x => {\n    return x + c;\n  };\n}\nexport {};\n' };
        compare(capture, 'outer', 'x + c', 'x - c', true);
        compare(capture, 'outer', 'c = 1', 'c = "a"', false);
        const direct = { 'lib.ts': 'type H = (x: number) => number;\nconst h: H = (x) => {\n  return x;\n};\nexport {};\n' };
        for (const operand of ['2', '2n', '08', '(x = 2)']) {
            compare(direct, 'h', 'return x;', 'return x * ' + operand + ';', operand === '2');
        }
    });

    it('requires a literal local or a same-type fallback for a declared field', () => {
        for (const [initializer, next, settled] of [
            ['"a"', '"b"', true], ['x?.path ?? "a"', 'x?.path ?? "b"', true],
            ['"a"', '1', false], ['"a"', '"\\8"', false],
            ['x?.path ?? "a"', 'x?.other ?? "b"', false],
        ]) {
            const source = 'interface Data { path?: string; }\ntype H = (x: Data) => Promise<string>;\n' +
                'export const h: H = async (x) => {\n  const p = ' + initializer + ';\n  return p + "x";\n};\n';
            compare({ 'lib.ts': source }, 'h', initializer, next, settled);
        }
    });
});

describe('fix #509: a callable held by a typed binding is held to the type it returns', () => {
    const lines = (...rows) => rows.join('\n') + '\n';
    const contract = (code, start, end, context = null) =>
        callableContract(parseRevision(code, 'typescript'), 'typescript', { startLine: start, endLine: end }, context);
    const arrow = (anno, ...body) => lines(`const h: ${anno} = (c: string) => {`, ...body.map(row => `    ${row}`), '};');

    it('an inline function type settles results its syntax proves, and only those', () => {
        const before = contract(arrow('(c: string) => string', 'const p = c;', 'return p;'), 1, 4);
        const proven = contract(arrow('(c: string) => string', 'const p = c;', 'return p + "/";'), 1, 4);
        const other = contract(arrow('(c: string) => string', 'const p = c;', 'return p.length;'), 1, 4);
        assert.strictEqual(classifyChange(before, proven, 'typescript').kind, 'inert');
        assert.deepStrictEqual(classifyChange(before, other, 'typescript').reasons, ['inferred-return-contract']);
    });

    it('a statement the result is made of that changed is never settled by the result', () => {
        const before = contract(arrow('(c: string) => string', 'const p = c;', 'return p + "/";'), 1, 4);
        const after = contract(arrow('(c: string) => string', 'const p = 1;', 'return p + "/";'), 1, 4);
        assert.deepStrictEqual(classifyChange(before, after, 'typescript').reasons, ['inferred-return-contract']);
    });

    it('a type name is read through the context; an unread one settles nothing', () => {
        const read = { boundReturnType: written => (written.text === 'Handler' ? 'string' : null) };
        const unread = { boundReturnType: () => null };
        for (const [context, expected] of [[read, 'inert'], [unread, 'contract'], [null, 'contract']]) {
            const before = contract(arrow('Handler', 'return c;'), 1, 3, context);
            const after = contract(arrow('Handler', 'return "/" + c;'), 1, 3, context);
            assert.strictEqual(classifyChange(before, after, 'typescript').kind, expected);
        }
    });

    it('an async callable returns a promise of its results: not settled', () => {
        const code = result => lines('const h: (c: string) => unknown = async (c: string) => {', `    return ${result};`, '};');
        assert.deepStrictEqual(classifyChange(contract(code('c'), 1, 3), contract(code('1'), 1, 3), 'typescript').reasons,
            ['inferred-return-contract']);
    });

    it('each revision reads its own holder: lines added above the binding move nothing', () => {
        const dir = tmp({
            'types.ts': 'export type Handler = (c: string) => string;\n',
            'lib.ts': lines('import { Handler } from "./types";', '', 'export const h: Handler = (c) => {', '    return c;', '};'),
            'use.ts': lines('import { h } from "./lib";', 'export const s: string = h("x");'),
        });
        try {
            execFileSync('git', ['init', '-q'], { cwd: dir });
            execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
            execFileSync('git', ['add', '-A'], { cwd: dir });
            execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', 'commit', '-q', '-m', 'base'], { cwd: dir });
            fs.writeFileSync(path.join(dir, 'lib.ts'), lines('import { Handler } from "./types";', '', 'export const prefix = "/";', '',
                'export const h: Handler = (c) => {', '    return "/" + c;', '};'));
            const result = execute(idx(dir), 'check', {});
            assert.ok(verdicts(result.result).includes('h:modified=ready'), verdicts(result.result).join('  '));
        } finally { rm(dir); }
    });
});

describe('fix #582: a deleted call can affect a retained local or catch', () => {
    const { bodyEffects, changedBodyEffects } = require('../core/body-effects');
    const { langTraits } = require('../languages');
    const facts = (language, source) => {
        const root = parseRevision(source, language);
        assert.ok(root && !root.hasError, source);
        const fn = root.descendantsOfType(['function_declaration', 'method_declaration']).at(-1);
        return bodyEffects(fn.childForFieldName('body'), langTraits(language));
    };

    it('reports the retained local lines, ignoring comments, strings and blank identifiers', () => {
        const go = (...body) => facts('go', ['package m', 'func f(a int) {', '\tx, _ := a, a',
            '\tvar (', '\t\ty = a', '\t)', ...body, '\tprintln("x") // y', '}', ''].join('\n'));
        const before = go('\tprintln(x, y)');
        assert.deepStrictEqual(changedBodyEffects(before, go()), [
            { reason: 'local-use-removed', name: 'x', line: 3 },
            { reason: 'local-use-removed', name: 'y', line: 5 },
        ]);
        assert.deepStrictEqual(changedBodyEffects(before, go('\t_ = func() { println(x, y) }')), []);
    });

    it('keeps Go receivers, parameters and named results exempt on short redeclaration', () => {
        const method = use => facts('go', ['package m', 'type R int', 'func (r R) f(a int) (out int) {',
            '\tr, a, out, z := R(0), 1, 2, 3', use, '\t_ = z', '\treturn', '}', ''].join('\n'));
        assert.deepStrictEqual(changedBodyEffects(method('\tprintln(r, a, out)'), method('')), []);
    });

    it('requires a matching declared exception and a retained catch with no remaining source', () => {
        const handler = (body, caught = 'InterruptedException', thrown = caught) => facts('java', [
            'class Lib {', `    void pause() throws ${thrown} {}`, '    void run() {',
            `        try { ${body} } catch (${caught} ex) {}`, '    }', '}',
        ].join('\n'));
        const before = handler('pause();');
        assert.deepStrictEqual(changedBodyEffects(before, handler('')), [
            { reason: 'try-call-removed', name: 'InterruptedException', line: 4 },
        ]);
        assert.deepStrictEqual(changedBodyEffects(before, handler('throw new InterruptedException();')), []);
        assert.deepStrictEqual(changedBodyEffects(handler('pause(); pause();'), handler('pause();')), []);
        assert.deepStrictEqual(changedBodyEffects(before, handler('', 'RuntimeException')), []);
        assert.deepStrictEqual(changedBodyEffects(handler('pause();', 'Exception'), handler('', 'Exception')), []);
        assert.deepStrictEqual(changedBodyEffects(handler('pause();', 'RuntimeException'), handler('', 'RuntimeException')), []);
        assert.deepStrictEqual(changedBodyEffects(handler('pause();', 'InterruptedException', 'RuntimeException'), handler('')), []);
    });
});

describe('fix #585: check body review locations', () => {
    it('sends the reader to the first unchanged use and lists the others on request', () => {
        const dir = repo({ 'lib.ts': 'export function f(): number {\n  const n = 1;\n  return n + n;\n}\n' });
        try {
            edit(dir, 'lib.ts', 'n = 1', 'n = "s"');
            const result = checked(dir, { strict: true });
            assert.strictEqual(result.trust.passes, false);
            assert.deepStrictEqual(result.changed[0].bodyReview, [9, 13].map(column =>
                ({ reason: 'literal-type-changed', name: 'n', line: 3, column })));
            const brief = output.formatCheck(result);
            assert.ok(brief.includes('n at lib.ts:3:10 +1 more'), brief);
            for (const surface of ['cli', 'mcp']) {
                const full = output.formatPublicText('check', result, { all: true }, { surface });
                assert.match(full, /↳ lib\.ts:3:10  n: literal-type-changed\n    ↳ lib\.ts:3:14  n: literal-type-changed/);
            }
            git(dir, 'add', '-A');
            assert.deepStrictEqual(checked(dir, { staged: true }).changed[0].bodyReview, result.changed[0].bodyReview);
        } finally { rm(dir); }
    });

    it('points to the field, not the changed constructor', () => {
        const dir = repo({ 'lib.ts': 'class Box {\n  size: number;\n  constructor(n: number) {\n    this.size = n;\n  }\n}\n' });
        try {
            edit(dir, 'lib.ts', 'this.size = n', 'void n');
            const result = checked(dir);
            assert.deepStrictEqual(result.changed[0].bodyReview,
                [{ reason: 'field-initialization-removed', name: 'size', line: 2 }]);
            assert.match(output.formatCheck(result), /size at lib\.ts:2\)/);
        } finally { rm(dir); }
    });
});

describe('fix #797: local conditional compilation', () => {
    const { answersFor, materialize } = require('../eval/run-check-matrix');

    it('keeps an outer attribute attached past comments when comparing signatures and return evidence', () => {
        const { declaresNever, declaresPlainReturn } = require('../core/change-kinds');
        const symbol = { name: 'read', startLine: 3, endLine: 3 };
        for (const gap of ['// note', '/// note', '/* note */']) {
            const read = (condition, result) => parseRevision(
                ['#[cfg(' + condition + ')]', gap, 'fn read()' + result + ' { panic!() }'].join('\n'), 'rust');
            const contract = condition => callableContract(read(condition, ''), 'rust', symbol);
            const change = classifyChange(contract('all()'), contract('any()'), 'rust');
            assert.deepStrictEqual(change.reasons, ['header']);
            assert.strictEqual(change.metadataChange().line, 1);
            assert.strictEqual(declaresPlainReturn(read('all()', ''), symbol, ['!']), false);
            assert.strictEqual(declaresNever(read('all()', ' -> !'), symbol, ['!']), false);
        }
    });

    function compare(file, before, after, guard, line = 2, base = false) {
        const input = { base: { [file]: before }, after: { [file]: after } };
        const dir = materialize(input);
        try {
            const { worktree, staged } = answersFor(input, dir);
            assert.deepStrictEqual(worktree.changed, staged.changed);
            const item = worktree.changed.find(part => part.name === 'read');
            if (!guard) {
                assert.strictEqual(worktree.trust.status, 'READY_FOR_TOOLCHAIN');
                return;
            }
            assert.strictEqual(worktree.trust.status, 'REVIEW_REQUIRED');
            assert.strictEqual(item.reviewGuide.reason, 'conditional-compilation-changed');
            assert.strictEqual(item.reviewGuide.line, line);
            assert.strictEqual(item.reviewGuide.revision === 'base', base);
            assert.strictEqual(item.bodyReview[0].name, guard);
            const message = worktree.actions.find(action => action.kind === 'body_change').message;
            assert.ok(message.includes(guard + ' at ' + file + ':' + line + ':'));
            assert.strictEqual(message.includes('(base)'), base);
        } finally { rm(dir); }
    }

    it('fix #847: accepts unchanged conditional code shifted only by a primitive discard', () => {
        const body = (...lines) => ['pub fn read() -> i32 {', ...lines, '}', ''].join('\n');
        const guarded = ['    #[cfg(all())]', '    let value = 2;', '    value'];
        const imports = [
            '    #[cfg(all())]', '    use std::cmp::max as choose;',
            '    #[cfg(any())]', '    use std::cmp::min as choose;', '    choose(1, 2)',
        ];
        compare('lib.rs', body(...imports), body('    let _ = 13;', ...imports));
        compare('lib.rs', body('    let _ = true;', ...guarded), body(...guarded));
        compare('lib.rs', body(...guarded), body('    let _ = 0xff;', ...guarded));
        for (const stmt of ['let _ = 9999999999;', 'let _ = 256u8;', 'let _: u8 = false;',
            'let _ = missing;', 'let _ = missing();', 'let value = 3;']) {
            compare('lib.rs', body(...guarded), body('    ' + stmt, ...guarded), 'cfg', 3);
        }
        compare('lib.rs', body(...guarded), body('    let _ = 7;', ...guarded).replace('all()', 'any()'), 'cfg', 3);
        // Even a literal can steal an attribute and expose an invalid binding.
        compare('lib.rs', body('    #[cfg(any())]', '    let x = missing;', '    9'),
            body('    #[cfg(any())]', '    let _ = 9;', '    let x = missing;', '    9'), 'cfg');
        for (const prefix of ['    //! doc', '    /*! doc */', '    #![allow(unused)]']) {
            compare('lib.rs', body(prefix, ...guarded), body('    let _ = 4;', prefix, ...guarded), 'cfg', 4);
        }
        const tail = ['    #[cfg(all())]', '    { 1 }'];
        compare('lib.rs', body('    let _ = true;', ...tail), body(...tail, '    let _ = true;'), 'cfg');
        const observesLine = ['    #[cfg(all())]', '    const A: [u8; 3] = [0; line!() as usize];', '    1'];
        compare('lib.rs', body(...observesLine), body('    let _ = 1;', ...observesLine), 'cfg', 3);
    });

    it('tracks added, removed, stacked and moved attributes, ignoring trivia and literal text', () => {
        const body = lines => ['pub fn read() -> i32 {', ...lines, '    x', '}', ''].join('\n');
        const attr = '    #[cfg(any())]';
        const binding = '    let x = 1;';
        const guarded = body([attr, '    // local', '    #[allow(unused)]', '    let y = 1;', binding]);
        compare('lib.rs', guarded, guarded.replace('any()', 'all()'), 'cfg');
        compare('lib.rs', guarded, guarded.replace('local', 'cfg(all())'));
        compare('lib.rs', body([binding]), body([attr, binding]), 'cfg');
        compare('lib.rs', body([binding, attr, '    let x = false;']), body([binding, '    let x = false;']), 'cfg', 3, true);
        compare('lib.rs', body([attr, '    let y = 1;', binding]), body(['    let y = 1;', attr, binding]), 'cfg', 3);
        compare('lib.rs', body(['    #![cfg(all())]', binding]), body(['    #![cfg(any())]', binding]), 'cfg');
        compare('lib.rs', guarded.replace('cfg', 'r#cfg'), guarded.replace('cfg(any', 'r#cfg(all'), 'r#cfg');
        const literal = body(['    let _doc = "#[cfg(any())]";', binding]);
        compare('lib.rs', literal, literal.replace('any()', 'all()'));
    });

    for (const ext of ['c', 'cpp', 'cs']) {
        it('tracks attached branches and nested directives in .' + ext + ', ignoring comments and whitespace', () => {
            const cs = ext === 'cs';
            const name = 'lib.' + ext;
            const source = [cs ? 'class A { int read() {' : 'int read() {', '#if ON', '#if DISABLE',
                '    int y = 1;', '#elif OTHER', '    int x = 2;', '#endif', '#endif', '    return x;', cs ? '}}' : '}', ''].join('\n');
            compare(name, source, source.replace('ON', 'OFF'), '#if');
            compare(name, source, source.replace('OTHER', 'DISABLE'), '#if');
            compare(name, source, source.replace('#if ON', '#if  ON').replace('int y', '// changed\n    int y'));
            if (!cs) compare(name, source.replace('#if ON', '#ifdef ON'), source.replace('#if ON', '#ifndef ON'), '#ifndef');
        });
    }
});

describe('fix #798: verify aliases against their own arguments', () => {
    it('pins the same failing call in the worktree and a staged snapshot when a default disappears', () => {
        const base = [
            'class Service {',
            '  price(x: number, bonus = 0) { return x + bonus; }',
            '}',
            'class Other { price(x: number) { return x; } }',
            'export function pair() {',
            '  const a = new Other(), b = new Service();',
            '  const { price: quote } = b;',
            '  return a.price(1) + quote(2) + b.price(3, 4);',
            '}',
        ].join('\n');
        const dir = repo({ 'pricing.ts': base });
        try {
            edit(dir, 'pricing.ts', 'bonus = 0', 'bonus: number');
            const index = idx(dir);
            const trace = execute(index, 'trace', { name: 'pair', depth: 1 });
            assert.ok(trace.ok, trace.error);
            assert.match(output.formatTrace(trace.result), /price \(pricing\.ts:2\) 2x/);
            const { def } = index.resolveSymbol('price', { className: 'Service' });
            const sites = require('../core/verify').computePlanCallSites(index, 'price', def).sites;
            assert.deepStrictEqual(sites.map(s => s.args), [['2'], ['3', '4']]);

            const worktree = checked(dir);
            git(dir, 'add', '-A');
            write(dir, 'pricing.ts', base);
            for (const result of [worktree, checked(dir, { staged: true })]) {
                const change = result.changed[0];
                assert.strictEqual(change.verdict, 'blocked');
                assert.strictEqual(change.callerCount, 2);
                assert.deepStrictEqual(change.mismatches.map(m => m.args), [['2']]);
            }
        } finally { rm(dir); }
    });
});

describe('fix #587: before and after signatures in diff reviews', () => {
    it('shows the same declaration pair in check and impact, including a staged return type edit', () => {
        const base = 'def quote(cents: int, qty: int) -> int:\n    return cents * qty\n';
        const dir = repo({ 'pricing.py': base, 'orders.py': 'from pricing import quote\namount = quote(350, 2)\n' });
        try {
            edit(dir, 'pricing.py', '-> int', '-> str');
            const before = 'quote (cents: int, qty: int) : int';
            const after = 'quote (cents: int, qty: int) : str';
            const diff = execute(idx(dir), 'diffImpact', {}).result;
            assert.deepStrictEqual(diff.functions[0].change.signatureChange, { before, after });
            assert.ok(output.formatDiffImpact(diff).includes(`${before} → ${after}`));
            const worktree = checked(dir);
            git(dir, 'add', '-A');
            write(dir, 'pricing.py', base);
            for (const result of [worktree, checked(dir, { staged: true })]) {
                assert.deepStrictEqual(result.changed[0].signatureChange, { before, after });
                for (const surface of ['cli', 'mcp']) {
                    assert.ok(output.formatPublicText('check', result, {}, { surface }).includes(`${before} → ${after}`));
                }
            }
        } finally { rm(dir); }
    });

    it('does not present a nearest overload or an identical rendered pair as a signature change', () => {
        for (const [file, code, from, to] of [
            ['A.java', 'class A {\n int add(int a) { return a; }\n int add(int a, int b) { return a+b; }\n}\n',
                'int add(int a)', 'int add(int a, int b, int c)'],
            ['lib.py', 'def f(x: str) -> str:\n    return x\n', 'def f', '@other\ndef f'],
        ]) {
            const dir = repo({ [file]: code });
            try {
                edit(dir, file, from, to);
                const fn = execute(idx(dir), 'diffImpact', {}).result.functions[0];
                assert.ok(fn.change.reasons.includes('header'));
                assert.strictEqual(fn.change.signatureChange, undefined);
                assert.strictEqual(checked(dir).changed[0].signatureChange, undefined);
            } finally { rm(dir); }
        }
    });
});

describe('fix #589: start a contract review at a site that depends on the change', () => {
    const pricing = 'def quote(cents: int, qty: int) -> int:\n    return cents * qty\n';
    const orders = 'from pricing import quote as total_for\n\ndef total_due(price, qty):\n    return total_for(price, qty) + 499\n';

    it('prefers an untouched production caller through an alias, keeping test and caller separate', () => {
        const dir = repo({
            'pricing.py': pricing,
            'orders.py': orders,
            'another.py': 'from pricing import quote\namount = quote(350, 2)\n',
            'a_test.py': 'from pricing import quote\n\ndef test_total():\n    assert quote(350, 2) == 700\n',
        });
        try {
            edit(dir, 'pricing.py', '-> int', '-> str');
            edit(dir, 'another.py', '350', '360');
            const worktree = checked(dir);
            git(dir, 'add', '-A');
            write(dir, 'pricing.py', pricing);
            write(dir, 'orders.py', '');
            for (const result of [worktree, checked(dir, { staged: true })]) {
                const item = result.changed.find(it => it.name === 'quote');
                assert.strictEqual(item.callerCount, 3);
                assert.deepStrictEqual(item.reviewSite, { kind: 'call', tier: 'confirmed', file: 'orders.py', line: 4,
                    column: 11, callerName: 'total_due', expression: 'return total_for(price, qty) + 499' });
                assert.strictEqual(item.testSite.name, 'test_total');
                assert.ok(result.actions.some(a => a.message.includes('inspect the caller at orders.py:4:12')));
                for (const surface of ['cli', 'mcp']) {
                    const text = output.formatPublicText('check', result, {}, { surface });
                    assert.ok(text.includes('Caller: orders.py:4:12 [total_due]  return total_for(price, qty) + 499'));
                    assert.ok(text.includes('Test (direct): a_test.py:4:12  test_total'));
                    assert.ok(!text.includes(dir));
                }
            }
        } finally { rm(dir); }
    });

    it('points to a callable passed by value without counting it as a call', () => {
        const dir = repo({
            'pricing.py': pricing,
            'pipeline.py': 'from pricing import quote\n\ndef hook():\n    return register(quote)\n',
        });
        try {
            edit(dir, 'pricing.py', '-> int', '-> str');
            const result = checked(dir);
            const [item] = result.changed;
            assert.strictEqual(item.callerCount, 0);
            assert.strictEqual(item.callableReferenceCount, 1);
            assert.deepStrictEqual(item.reviewSite, { kind: 'reference', tier: 'confirmed', file: 'pipeline.py',
                line: 4, expression: 'return register(quote)' });
            const text = output.formatCheck(result);
            assert.ok(text.includes('Reference: pipeline.py:4  return register(quote)'));
            assert.ok(text.includes('inspect the reference at pipeline.py:4'));
            assert.doesNotMatch(text, /review its 0/);
        } finally { rm(dir); }
    });

    it('keeps possible calls unverified, even with no confirmed caller', () => {
        const dir = repo({
            'a.js': 'function run(x) {return x;}\nmodule.exports = {run};\n',
            'b.js': 'function go(obj) {\n  return obj.run(1);\n}\nmodule.exports = { go };\n',
        });
        try {
            edit(dir, 'a.js', '(x)', '(x=1)');
            const result = checked(dir);
            const [item] = result.changed;
            assert.strictEqual(item.reviewSite, undefined);
            assert.strictEqual(item.candidateSite.tier, 'unverified');
            assert.strictEqual(item.candidateSite.reason, 'method-ambiguous');
            assert.strictEqual(item.callerCount, 0);
            const text = output.formatCheck(result);
            assert.ok(text.includes('Unverified caller: b.js:2 [go] (method-ambiguous)  return obj.run(1);'));
            assert.doesNotMatch(text, /review its 0|Caller: b.js/);
        } finally { rm(dir); }
    });

    it('names the type a caller-free result must satisfy, even below the edit', () => {
        const dir = repo({ 'lib.ts': 'type Handler = (c: number) => number;\nconst h = (c: number) => {\n' +
            '  return 1;\n} satisfies Handler;\nexport {};\n' });
        try {
            edit(dir, 'lib.ts', 'return 1;', 'return "bad";');
            const result = checked(dir);
            assert.deepStrictEqual(result.changed[0].typeSite, { file: 'lib.ts', line: 4, column: 12, expression: 'Handler' });
            const text = output.formatCheck(result);
            assert.ok(text.includes('Enclosing type: lib.ts:4:13  Handler'));
            assert.ok(text.includes('check against the enclosing type at lib.ts:4:13'));
            assert.doesNotMatch(text, /review its 0/);
        } finally { rm(dir); }
    });

    it('leads with the mismatch instead of a different caller that already fits', () => {
        const dir = repo({ 'pricing.py': pricing, 'orders.py': orders,
            'another.py': 'from pricing import quote\namount = quote(350, 2, 1)\n' });
        try {
            edit(dir, 'pricing.py', 'qty: int', 'qty: int, fee: int');
            const result = checked(dir);
            assert.strictEqual(result.trust.status, 'BLOCKED');
            assert.strictEqual(result.changed[0].reviewSite, undefined);
            assert.ok(output.formatCheck(result).includes('inspect the mismatched call at orders.py:4'));
        } finally { rm(dir); }
    });
});

describe('fix #594: same-line callables keep their own callers and tests', () => {
    const first = 'export class A { static run(x: number) { return x; } }';
    const second = 'export class B { static run(x: number) { return x; } }';
    const free = 'export function run(x: number) { return x; }';

    function fixture(lib, other = 'B') {
        const call = other === 'B' ? 'B.run(2)' : 'run(2)';
        return repo({
            'lib.ts': lib + '\n',
            'client.ts': `import { A, ${other} } from './lib';\nexport const a = A.run(1);\nexport const b = ${call};\n`,
            'tests/lib.test.ts': `import test from 'node:test';\nimport { A, ${other} } from '../lib';\n` +
                `test('alpha', () => A.run(1)); test('beta', () => ${call});\n`,
        });
    }

    it('pins only the edited owner, including a staged snapshot with a different worktree', () => {
        const lib = first + ' ' + second;
        const dir = fixture(lib);
        try {
            edit(dir, 'lib.ts', second, second.replace('x: number', 'x: number = 2'));
            const worktree = checked(dir);
            git(dir, 'add', 'lib.ts');
            write(dir, 'lib.ts', lib + '\n');
            for (const result of [worktree, checked(dir, { staged: true })]) {
                assert.strictEqual(result.changed.length, 1);
                const [item] = result.changed;
                assert.strictEqual(item.className, 'B');
                assert.strictEqual(item.callerCount, 2);
                assert.strictEqual(item.reviewSite.expression, 'export const b = B.run(2);');
                assert.strictEqual(item.testSite.name, 'beta');
                assert.strictEqual(item.testSite.direct, true);
                const text = output.formatCheck(result);
                assert.ok(text.includes('B.run (lib.ts:1)'));
                assert.ok(text.includes('B.run: signature changed'));
            }
        } finally { rm(dir); }
    });

    it('keeps both owners when each changed, with a mismatch only for the second', () => {
        const dir = fixture(first + ' ' + second);
        try {
            write(dir, 'lib.ts', first.replace('x: number', 'x: number = 1') + ' ' +
                second.replace('x: number', 'x: number, y: number') + '\n');
            const diff = execute(idx(dir), 'impact', {}).result;
            assert.deepStrictEqual(diff.functions.map(fn => [fn.className, fn.addedLines, fn.deletedLines,
                fn.callers.map(caller => caller.line)]), [['A', [1], [1], [2, 3]], ['B', [1], [1], [3, 3]]]);
            assert.ok(output.formatDiffImpact(diff).includes('  B.run\n  lib.ts:1'));
            const live = checked(dir);
            git(dir, 'add', 'lib.ts');
            for (const result of [live, checked(dir, { staged: true })]) {
                assert.strictEqual(result.trust.status, 'BLOCKED');
                assert.deepStrictEqual(result.changed.map(item => [item.className, item.verdict, item.testSite.name,
                    item.testSite.direct, item.signatureMismatches]), [
                    ['A', 'review', 'alpha', true, 0], ['B', 'blocked', 'beta', true, 2],
                ]);
                assert.ok(result.changed[1].mismatches.every(site => site.args[0] === '2'));
                assert.ok(output.formatCheck(result).includes('B.run: 2 call site(s)'));
            }
        } finally { rm(dir); }
    });

    it('keeps a free function distinct from a method in either direction', () => {
        const dir = fixture(first + ' ' + free, 'run');
        try {
            for (const [member, owner, test, arg] of [[first, 'A', 'alpha', '1'], [free, '', 'beta', '2']]) {
                write(dir, 'lib.ts', (first + ' ' + free).replace(member,
                    member.replace('x: number', 'x: number, y: number')) + '\n');
                const [item] = checked(dir).changed;
                assert.strictEqual(item.className, owner);
                assert.strictEqual(item.testSite.name, test);
                assert.strictEqual(item.testSite.direct, true);
                assert.strictEqual(item.signatureMismatches, 2);
                assert.ok(item.mismatches.every(site => site.args[0] === arg));
            }
        } finally { rm(dir); }
    });

    it('leaves distinct lines unambiguous without qualifying ordinary headings', () => {
        const dir = fixture(first + '\n' + second);
        try {
            edit(dir, 'lib.ts', second, second.replace('x: number', 'x: number = 2'));
            const result = checked(dir);
            const [item] = result.changed;
            assert.strictEqual(item.reviewSite.line, 3);
            assert.strictEqual(item.testSite.name, 'beta');
            assert.strictEqual(item.testSite.direct, true);
            assert.ok(output.formatCheck(result).includes('  run (lib.ts:2)'));
        } finally { rm(dir); }
    });
});

describe('fix #600: added and deleted callables sharing a name and line', () => {
    const empty = 'export class A {} export class B {}\n';
    const a = 'export class A { static run(x: number) { return x; } }';
    const b = 'export class B { static run(x: number) { return x; } }';
    const free = 'export function run(x: number) { return x; }';
    const client = "import { A, B } from './lib';\nA.run(1);\nB.run(2);\nB.run(3);\n";

    it('labels each new method and keeps its confirmed caller count', () => {
        const dir = repo({ 'lib.ts': empty, 'use.ts': client });
        try {
            write(dir, 'lib.ts', a + ' ' + b + '\n');
            const result = checked(dir);
            assert.deepStrictEqual(result.changed.map(item => [item.className, item.kind, item.callerCount]),
                [['A', 'added', 1], ['B', 'added', 2]]);
            const text = output.formatCheck(result);
            const impact = output.formatDiffImpact(execute(idx(dir), 'impact', {}).result);
            for (const owner of ['A', 'B']) {
                assert.ok(text.includes(owner + '.run (lib.ts:1)'));
                assert.ok(text.includes(owner + '.run: the name already occurs'));
                assert.ok(impact.includes(owner + '.run — lib.ts:1'));
            }
        } finally { rm(dir); }
    });

    it('pins a new free function even when the method beside it did not change', () => {
        const dir = repo({ 'lib.ts': a + '\n',
            'a.test.ts': "import test from 'node:test';\nimport { A } from './lib';\ntest('alpha', () => A.run(1));\n",
            'free.test.ts': "import test from 'node:test';\nimport { run } from './lib';\ntest('free', () => run(2));\n" });
        try {
            write(dir, 'lib.ts', a + ' ' + free + '\n');
            const result = checked(dir);
            assert.deepStrictEqual(result.changed.map(item => [item.className, item.callerCount]), [['', 1]]);
            assert.deepStrictEqual(result.testFiles.map(row => row.file), ['free.test.ts']);
        } finally { rm(dir); }
    });

    it('uses the base owners for removed methods and leaves name matches unverified', () => {
        const dir = repo({ 'lib.ts': a + ' ' + b + '\n', 'use.ts': client });
        try {
            for (const wholeFile of [false, true]) {
                if (wholeFile) fs.unlinkSync(path.join(dir, 'lib.ts'));
                else write(dir, 'lib.ts', empty);
                const result = checked(dir);
                const removed = result.changed.filter(item => item.name === 'run');
                assert.deepStrictEqual(removed.map(item => [item.className, item.callerCount, item.unverifiedCallerCount]),
                    [['A', 0, 3], ['B', 0, 3]]);
                const diff = execute(idx(dir), 'impact', {}).result;
                assert.deepStrictEqual(diff.deletedFunctions.map(fn => fn.className), ['A', 'B']);
                const impact = output.formatDiffImpact(diff);
                const text = output.formatCheck(result);
                for (const owner of ['A', 'B']) {
                    assert.ok(text.includes(owner + '.run (lib.ts:1)'));
                    assert.ok(impact.includes(owner + '.run — lib.ts:1'));
                }
                assert.ok(impact.includes('3 site(s) — name-level matches'));
            }
        } finally { rm(dir); }
    });

    it('keeps ordinary additions and deletions unqualified on separate lines', () => {
        const dir = repo({ 'lib.ts': a + '\nexport class B {}\n' });
        try {
            write(dir, 'lib.ts', 'export class A {}\n' + b + '\n');
            const result = checked(dir);
            assert.deepStrictEqual(result.changed.map(item => [item.kind, item.className]),
                [['added', undefined], ['deleted', undefined]]);
            const text = output.formatCheck(result);
            const diff = execute(idx(dir), 'impact', {}).result;
            assert.strictEqual(diff.newFunctions[0].className, 'B');
            for (const line of [1, 2]) {
                assert.ok(text.includes('  run (lib.ts:' + line + ')'));
                assert.ok(output.formatDiffImpact(diff).includes('  run — lib.ts:' + line));
            }
        } finally { rm(dir); }
    });
});

describe('fix #602: imports of deleted module bindings stay with their owner', () => {
    const ts = require('../eval/check-matrix-cases').CASES.find(row => row.id === 'ts-remove-methods-and-export');
    it('does not mistake the surviving method on the same line for the removed one', () => {
        const dir = repo(ts.base);
        try {
            write(dir, 'lib.ts', 'export class A {} export class B { static run(x: number) { return x; } }\n');
            const result = checked(dir);
            assert.deepStrictEqual(result.changed.map(item => [item.className, item.verdict, item.sites?.[0]?.file]),
                [['', 'blocked', 'main.ts'], ['A', 'review', undefined]]);
        } finally { rm(dir); }
    });

    const py = {
        base: {
            'lib.py': 'class A:\n    def run(self, x):\n        return x\ndef run(x):\n    return x\n',
            'main.py': 'from lib import run\nrun(3)\n',
        },
        after: { 'lib.py': 'class A:\n    pass\n' },
    };
    for (const [ext, fixture, owners] of [['ts', ts, ['', 'A', 'B']], ['py', py, [4, 2]]]) {
        it(ext + ': only the removed free function gets the import as a definite dependent', () => {
            const dir = repo(fixture.base);
            const file = 'lib.' + ext;
            try {
                write(dir, file, fixture.after[file]);
                for (const staged of [false, true]) {
                    if (staged) {
                        git(dir, 'add', file);
                        write(dir, file, fixture.base[file]);
                    }
                    const removed = checked(dir, { staged }).changed.filter(row => row.kind === 'deleted');
                    assert.deepStrictEqual(removed.map(row => row.className ?? row.line), owners);
                    const [free, ...members] = removed;
                    assert.strictEqual(free.verdict, 'blocked');
                    assert.deepStrictEqual(free.sites, [{ file: 'main.' + ext, line: 1, kind: 'import' }]);
                    for (const member of members) {
                        assert.strictEqual(member.verdict, 'review');
                        assert.deepStrictEqual(member.reasons, ['unresolved-use']);
                        assert.strictEqual(member.sites, undefined);
                        assert.strictEqual(member.callerCount, 0);
                        assert.strictEqual(member.unverifiedCallerCount, 1);
                    }
                }
            } finally { rm(dir); }
        });
    }
});

describe('fix #638: edits to constant Go formats', () => {
    const file = (statement, extra = '') => [
        'package m', 'import "fmt"', 'func f(s string) error {', '  keep(s)',
        '  ' + extra + statement, '}', '',
    ].join('\n');
    const changed = (a, b) => {
        const read = text => callableContract(parseRevision(text, 'go'), 'go',
            { startLine: 3, endLine: text.split('\n').length });
        return classifyChange(read(a), read(b), 'go').changedCalls;
    };

    it('keeps directive order and all surrounding code, including Unicode offsets', () => {
        for (const statement of [
            'return fmt.Errorf("héllo %s", s)',
            'write(s, fmt.Sprintf("héllo %-4[1]s %%", s)); return nil',
            'fmt.Printf("héllo %q\\n", s); return nil',
        ]) {
            const a = file(statement, '/*🚀*/ ');
            const b = a.replace('héllo', 'hello 🐋');
            assert.deepStrictEqual(changed(a, b), [], statement);
            assert.ok(changed(a, b.replace('keep(s)', 'keep(1)')).length, statement);
        }
    });

    it('keeps review when formatting, scope, other arguments or checks can change', () => {
        const original = 'fmt.Printf("hi %s", s); return nil';
        for (const [statement, replacement, extra] of [
            [original, 'bad %d'], [original, 'hi \\x25d'], [original, 'hi \\045d'],
            [original, 'hi \\u0025d'], [original, 'hi \\U00000025d'], [original, 'hi %s\ufffd'],
            [original, 'hi %[2]s'], [original, 'hi %s %s'], [original, 'hi %'],
            [original, 'hi %s!', 'fmt := printer; '],
            ['fmt.Printf("hi %s" + s, s); return nil', 'typo %s'],
            ['fmt.Printf("hi %s", "hi %s"); return nil', 'bye %s'],
            ['fmt.Println("hi %s", s); return nil', 'bye %s'],
            ['return convert("hi %s", s)', 'hey %s'],
        ]) {
            const a = file(statement, extra);
            const b = a.replaceAll('hi %s', replacement);
            assert.ok(changed(a, b)?.length, b);
        }
        const a = file(original);
        const b = a.replace('hi %s', 'bye %s');
        assert.ok(changed(a, b.replace('import "fmt"', 'import fmt "other"')).length);
        assert.ok(changed(a, b.replace('", s)', '", 1)')).length);
    });
});

describe('fix #641: new line breaks at restricted JavaScript token boundaries', () => {
    for (const language of ['javascript', 'typescript', 'tsx']) {
        const read = text => callableContract(parseRevision(text, language), language,
            { startLine: 1, endLine: text.split('\n').length });
        const risks = (before, after) => classifyChange(read(before), read(after), language).lineBreaks || [];

        it(language + ': identifies the affected token even when the operand stays the same', () => {
            const arrow = 'const h = () => { let x = 1; x++; if (x) throw 1; return 2; };';
            for (const [from, to, token] of [
                ['() =>', '() /*\n*/ =>', '=>'],
                ['x++', 'x /*\n*/ ++', '++'],
                ['throw 1', 'throw /*\n*/ 1', 'throw'],
            ]) {
                const after = arrow.replace(from, to);
                const sites = risks(arrow, after);
                assert.deepStrictEqual(sites.map(site => [site.name, site.reason]), [[token, 'restricted-line-break']], after);
                const { line, column } = sites[0];
                assert.ok(after.split('\n')[line - 1].slice(column).startsWith(token));
                assert.deepStrictEqual(risks(after, arrow), []);
            }
        });
        it(language + ': ignores multiline operands, prefix updates and same-line comments', () => {
            const source = 'function h(x) { ++x; return (x + 1); }';
            const changed = 'function h(x) { ++\nx; return /* ok */ (\nx + 1\n); }';
            assert.deepStrictEqual(risks(source, changed), []);
        });
    }
});

describe('fix #644: a parser-inserted semicolon can detach a return value', () => {
    for (const language of ['javascript', 'typescript', 'tsx']) {
        const read = text => callableContract(parseRevision('function f(x) {\n' + text + '\n}', language), language,
            { startLine: 1, endLine: text.split('\n').length + 2 });
        const risks = (before, after) => classifyChange(read(before), read(after), language).lineBreaks || [];

        it(language + ': catches detached and restored operands, including after an unbraced if', () => {
            for (const gap of ['\n', '\r\n', ' // note\n', '\n/* note */ ', ' /*\n*/ ']) {
                for (const before of ['return 1;', 'if (x) return 1;\nreturn 2;', 'return { x: 1 };',
                    'while (x) return 1;', 'if (x) if (x) return 1;', 'for (;x;) return 1;']) {
                    const after = before.replace('return ', 'return' + gap);
                    for (const sites of [risks(before, after), risks(after, before)]) {
                        assert.deepStrictEqual(sites.map(site => [site.name, site.line]), [['return', 2]], after);
                    }
                }
            }
        });
        it(language + ': does not infer a detached value after a semicolon or a newly added guard', () => {
            for (const after of ['if (x) return\n1; return 2;', 'if (x) return 2; return\n1;']) {
                assert.strictEqual(risks('return 1;', after).length, 1, after);
            }
            assert.deepStrictEqual(risks('x = true; return 1;', 'if (!x) return\nx = true; if (x) return 1; return 1;'), []);
            assert.deepStrictEqual(risks('return x;', 'return;\nx;'), []);
            const guard = 'if (!x) return\nx = true;\n';
            assert.deepStrictEqual(risks(guard + 'if (y) return 1;\nreturn 2;',
                'if (y) return 1;\n' + guard + 'return 2;'), []);
            const guarded = 'if (!x) return\nsend(x);\nreturn 1;';
            assert.deepStrictEqual(risks('send(x);\nreturn 1;', guarded), []);
            assert.deepStrictEqual(risks(guarded, 'send(x);\nreturn 1;'), []);
            assert.deepStrictEqual(risks('send(x);', 'if (!x) return\nsend(x);'), []);
            assert.deepStrictEqual(risks('if (!x) return\nsend(x);', 'if (!x) return\nsend(2);'), []);
        });
    }
});

describe('fix #650: a TypeScript method can leave every observed shape compatible', () => {
    const method = 'fresh(): number { return 1; }';
    const product = 'export const item = new Item();';
    const typed = arrow => 'export const item: Item = { "fr\\u0065sh": ' + arrow + ' };';

    for (const [label, body, use, added, expected, other, file = 'main.ts'] of [
        ['an unobserved product in TSX', 'private n = 0; read() { return this.n; }', product, method, 'ready', null, 'main.tsx'],
        ['an existing compatible escaped key', '', typed('() => 3'), method, 'ready'],
        ['a static factory leaves instances alone', '', 'export const item: Item = {};',
            'static make(): Item { return new Item(); }', 'ready'],
        ['a wrong result behind the same key', '', typed('() => "3"'), method, 'review'],
        ['an async result behind the same key', '', typed('async () => 3'), method, 'review'],
        ['an assertion is not a value witness', '', 'export const item: Item = {} as Item;', method, 'review'],
        ['a checker directive with a compatible key', '', '// @ts-ignore\n' + typed('() => 3'), method, 'review'],
        ['a constructor dependency through new.target',
            'constructor() { const C = new.target; const k: Record<keyof InstanceType<typeof C>, boolean> = {}; }',
            product, method, 'review'],
        ['an instance index signature', '[name: string]: number;', product, method, 'review'],
        ['a mapped type over the inferred product', '', product + '\nconst k: Record<keyof typeof item, number> = {};',
            method, 'review'],
        ['a constructor type is distinct from an instance type', '', 'export const C: typeof Item = class {};',
            'static make(): Item { return new Item(); }', 'review'],
        ['a type-only import of the inferred product', '', product, method, 'review',
            'type Keys = keyof typeof import("./main").item;\nexport const keys: Record<Keys, boolean> = {};'],
        ['a definite missing required member', 'read() { return 1; }',
            'export const item: Item = { read: () => 1 };', method, 'blocked'],
    ]) {
        it(label, () => {
            const dir = repo({ [file]: 'class Item {\n' + body + '\n}\n' + use + '\n',
                ...(other && { 'other.ts': other }) });
            try {
                edit(dir, file, 'class Item {\n', 'class Item {\n' + added + '\n');
                const live = checked(dir);
                git(dir, 'add', file);
                const staged = checked(dir, { staged: true, forceStagedSnapshot: true });
                assert.deepStrictEqual(verdicts(live), verdicts(staged));
                const item = live.changed.find(row => row.kind === 'added');
                assert.strictEqual(item?.verdict, expected, verdicts(live).join(' '));
                if (expected !== 'ready') assert.ok(item.reasons.includes('shape-of-existing-type'));
            } finally { rm(dir); }
        });
    }
});

describe('fix #655: a typed call edit preserves both its inputs and its observed result', () => {
    const numeric = 'function pick(n: number): number { return n; }\n';
    const use = 'function read(): number { return pick(1); }\n';
    const moduleUse = 'import { pick } from "./lib";\nexport ' + use;
    const overload = 'export function pick(x: number): number;\nexport function pick(x: string): number;\n' +
        'export function pick(x: number | string): number { return Number(x); }\n';
    const predicate = 'export function first(x: unknown): x is number { return typeof x === "number"; }\n' +
        'export function second(x: unknown): x is number { return Number.isInteger(x); }\n' +
        'export function read(x: unknown): number { if (!first(x)) return 0; return x; }\n';
    const tuple = 'const a: [number] = [2]; return pick(...a);';
    for (const [label, source, from, to, ready, lib] of [
        ['a boxed parameter accepts a primitive', numeric.replace('n: number', 'n: Number').replace('return n;', 'return +n;') +
            use, 'pick(1)', 'pick(2)', true],
        ['a boxed argument is not a primitive', numeric + use.replace('read()', 'read(n: Number)'),
            'pick(1)', 'pick(n)', false],
        ['a type alias local to the imported declaration shadows Number', moduleUse, 'pick(1)', 'pick(2)', false,
            'type Number = 1;\nexport ' + numeric.replace('n: number', 'n: Number')],
        ['a different overload with the same result', moduleUse, 'pick(1)', 'pick("a")', true, overload],
        ['a broad implementation cannot supply a missing overload', moduleUse, 'pick(1)', 'pick("a")', false,
            overload.replace('export function pick(x: string): number;\n', '')],
        ['a tuple initialized by matching literals', moduleUse, 'return pick(1);', tuple, true, 'export ' + numeric],
        ['the tuple annotation disagrees with its initializer', moduleUse, 'return pick(1);',
            tuple.replace('[2]', '["a"]'), false, 'export ' + numeric],
        ['the predicate still narrows its argument', predicate, 'first(x)', 'second(x)', true],
        ['the predicate now narrows to a different type', predicate.replace('second(x: unknown): x is number',
            'second(x: unknown): x is string'), 'first(x)', 'second(x)', false],
        ['a new property read on a parameter narrowed to never',
            numeric + 'function read(s: string): number { return typeof s !== "string" && pick(1) || 0; }\n',
            'pick(1)', 'pick(s.length)', false],
    ]) {
        it(label, () => {
            const dir = repo({ 'main.ts': source, ...(lib && { 'lib.ts': lib }) });
            try {
                edit(dir, 'main.ts', from, to);
                const live = checked(dir);
                git(dir, 'add', 'main.ts');
                assert.deepStrictEqual(verdicts(live), verdicts(checked(dir, { staged: true, forceStagedSnapshot: true })));
                const row = live.changed.find(item => item.name === 'read');
                assert.strictEqual(row?.verdict === 'ready', ready, verdicts(live).join(' '));
                if (!ready) assert.ok(row.reasons.includes('outgoing-call-unverified'));
            } finally { rm(dir); }
        });
    }
});

describe('fix #660: TypeScript class shape only scans modules that can matter', () => {
    const { parseRevision } = require('../core/change-kinds');
    const { classMethodShapeSafe } = require('../languages/typescript-shape');
    const owner = 'class Item {\n    fresh(): number { return 1; }\n}\n';
    const local = 'const item = new Item();\n';
    const peer = 'export const n = 1;\n';
    function inspect(index) {
        const type = index.symbols.get('Item')[0];
        const peers = [];
        const read = file => parseRevision(index._readFile(file), index.files.get(file).language);
        const root = read(type.file);
        const rootOf = file => {
            if (file === type.file) return root;
            peers.push(index.files.get(file).relativePath);
            return read(file);
        };
        const safe = classMethodShapeSafe({ index, rootOf, owner: type, node: root.firstNamedChild,
            definition: index.symbols.get('fresh')[0], member: { role: 'instance' } });
        return { safe, peers };
    }

    it('recognizes private products, local observations and incoming edges before reading siblings', () => {
        for (const [product, sibling, safe] of [
            [local + 'export {};\n', peer, true],
            [local, peer, false],
            [local + 'export { item };\n', peer, false],
            ['export ' + local + 'type Keys = keyof typeof item;\n', peer, false],
            ['export ' + local, 'export { item } from "./main";\n', false],
        ]) {
            const dir = tmp({ 'main.ts': owner + product, 'other.ts': sibling });
            try { assert.deepStrictEqual(inspect(idx(dir)), { safe, peers: [] }, product + sibling); }
            finally { rm(dir); }
        }
    });

    it('reuses unchanged syntax and checks a new barrier even when there are no new imports', () => {
        const dir = tmp({ 'main.ts': owner + 'export ' + local, 'other.ts': peer });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(inspect(index), { safe: true, peers: ['other.ts'] });
            assert.deepStrictEqual(inspect(index), { safe: true, peers: [] });
            for (const [text, safe] of [['// @ts-check\n' + peer, false], [peer, true]]) {
                write(dir, 'other.ts', text);
                index.build(null, { quiet: true });
                assert.deepStrictEqual(inspect(index), { safe, peers: ['other.ts'] });
                assert.strictEqual(inspect(idx(dir)).safe, safe);
            }
        } finally { rm(dir); }
    });
});

describe('fix #665: merged call signatures can narrow the required arrow result', () => {
    const headers = [
        ['export interface H { (): number; }', 'H', 'H', 'return 1;'],
        ['export interface H { (): number; }', 'H', 'H', 'const n = 1; return n;'],
        ['interface Base { (): number; }\nexport interface H extends Base {}', 'H', 'H', 'return 1;'],
        ['export interface H<T> { (): T; }', 'H<number>', 'H<T>', 'return 1;'],
        ['export interface H { (): number; (x: number): number; }', 'H', 'H', 'return 1;'],
    ];
    for (const [declaration, type, merge, body] of headers) it(declaration + ' ' + body, () => {
        const source = declaration + '\nexport const f: ' + type + ' = () => {\n' + body + '\n};\n';
        const dir = repo({ 'lib.ts': source,
            'extra.ts': 'import "./lib";\ndeclare module "./lib" { interface ' + merge + ' { (): 1; } }\n' });
        try {
            edit(dir, 'lib.ts', body, body.replace('1', '2'));
            const live = checked(dir);
            git(dir, 'add', '-A');
            write(dir, 'lib.ts', source);
            const staged = checked(dir, { staged: true, forceStagedSnapshot: true });
            assert.deepStrictEqual(verdicts(live), verdicts(staged));
            assert.strictEqual(live.trust.status, 'REVIEW_REQUIRED');
            assert.ok(live.changed.some(c => c.name === 'f' && c.reasons.includes('inferred-return-contract')));
        } finally { rm(dir); }
    });
});

describe('fix #785: review the changed declaration metadata', () => {
    const cases = [
        ['python', '@decorate(id="OLD")\ndef f(x): return x\n', 'decorator'],
        ['javascript', 'class Box { @memo("OLD") f(x) { return x } }', 'decorator'],
        ['typescript', 'class Box { @memo("OLD") f(x: number) { return x } }', 'decorator'],
        ['java', 'class Box { @Label("OLD") int f(int x) { return x; } }', 'annotation'],
        ['rust', '#[doc = "OLD"]\nfn f(x:i32) -> i32 { x }\n', 'attribute', 2],
        ['csharp', 'class Box { [Label("OLD")] int f(int x) { return x; } }', 'attribute'],
        ['cpp', '[[deprecated("OLD")]] int f(int x) { return x; }', 'attribute'],
        ['c', '__attribute__((deprecated("OLD"))) int f(int x) { return x; }', 'attribute'],
    ];
    for (const [language, code, kind, startLine = 1] of cases) {
        it(language + ' distinguishes metadata edits from parameter changes', () => {
            const read = text => callableContract(parseRevision(text, language), language,
                { name: 'f', startLine, endLine: text.trim().split('\n').length });
            const change = classifyChange(read(code), read(code.replace('OLD', 'NEW')), language);
            assert.deepStrictEqual(change.reasons, ['header']);
            assert.deepStrictEqual(change.metadataChange(), {
                kind, line: 1, column: code.indexOf('OLD'),
                ...(language === 'python' && { argument: 'id' }),
            });
            const mixed = classifyChange(read(code), read(code.replace('OLD', 'NEW').replaceAll('x', 'y')), language);
            assert.strictEqual(mixed.metadataChange(), null);
        });
    }

    it('passes over separators and unchanged decorators, including base-only edits', () => {
        const read = attrs => {
            const text = attrs + '\ndef f(): pass';
            return callableContract(parseRevision(text, 'python'), 'python',
                { name: 'f', startLine: 1, endLine: text.split('\n').length });
        };
        const site = (a, b) => classifyChange(read(a), read(b), 'python').metadataChange();
        const previous = '@tag(\n  kind="a"\n)';
        const next = '@tag(\n  kind="a",\n  id="b"\n)';
        const added = { kind: 'decorator', line: 3, column: 2, argument: 'id' };
        assert.deepStrictEqual(site(previous, next), added);
        assert.deepStrictEqual(site(next, previous), { ...added, revision: 'base' });
        assert.strictEqual(site('@a\n@b\n@c', '@b\n@d').line, 2);
        assert.strictEqual(site('@a\n@b', '@b\n@a').line, 1);
        assert.strictEqual(site('@tag(id="""same\nold""")', '@tag(id="""same\nnew""")').line, 2);
    });

    it('guides both Git views to the changed decorator argument without exposing its contents', () => {
        const name = 'tests/test_api.py';
        const dir = repo({ [name]: [
            'import pytest',
            '@pytest.mark.parametrize("value", [',
            '    pytest.param(1, id="first"),',
            '    pytest.param(2, id="second"),',
            '])',
            'def test_value(value): assert value',
            '',
        ].join('\n') });
        try {
            edit(dir, name, 'second', 'updated');
            const result = checked(dir);
            const item = result.changed.find(x => x.name === 'test_value');
            assert.strictEqual(item.verdict, 'review');
            assert.deepStrictEqual(item.metadataSite, { kind: 'decorator', line: 4, column: 24, argument: 'id' });
            assert.strictEqual(item.reviewGuide.line, 4);
            assert.match(item.reviewGuide.nextStep, /selectors/);
            const formatted = output.formatCheck(result);
            assert.match(formatted, /id argument in the decorator at tests\/test_api.py:4:25/);
            assert.doesNotMatch(JSON.stringify(item.reviewGuide), /second|updated/);
            git(dir, 'add', '-A');
            write(dir, name, 'def staged_alternative(): pass\n');
            const staged = checked(dir, { staged: true });
            assert.deepStrictEqual(staged.changed.find(x => x.name === 'test_value').reviewGuide, item.reviewGuide);
        } finally { rm(dir); }
    });

    it('points to the base revision for removed attributes and avoids guessing an overload pair', () => {
        const dir = repo({
            'mod.py': '@register("production")\ndef run(): return 42\n\nrun()\n',
            'Box.java': 'class Box {\n @First int f(int x) { return x; }\n int f() { return f(1); }\n}\n',
        });
        try {
            edit(dir, 'mod.py', '@register("production")\n', '');
            edit(dir, 'Box.java', '@First', '@Second');
            const result = checked(dir);
            const removed = result.changed.find(item => item.name === 'run');
            assert.strictEqual(removed.reviewGuide.revision, 'base');
            assert.match(output.formatCheck(result), /decorator at mod.py:1:1 \(base\)/);
            const overload = result.changed.find(item => item.name === 'f');
            assert.ok(overload);
            assert.strictEqual(overload.metadataSite, undefined);
        } finally { rm(dir); }
    });
});

describe('fix #888: compare generated Rust members with the base expansion', () => {
    const cargo = '[package]\nname="generated"\nversion="1.0.0"\nedition="2021"\n';
    const file = 'src/lib.rs';
    const macros = 'src/macros.rs';
    const rules = 'macro_rules! gen { ($v:vis $n:ident, $body:expr) => { $v fn $n(&self)->i32{$body} } }';
    const external = '#[macro_use]mod macros;';
    const call = 'gen!(pub run, 1);';
    const changed = 'gen!(pub run, 2);';
    const code = (invocation = call, head = rules) =>
        [head, 'pub struct S;', 'impl S {', invocation, '}', ''].join('\n');

    function compare(before, after, run, dependencies = {}) {
        const dir = repo({ 'Cargo.toml': cargo, [file]: before, ...dependencies });
        try {
            write(dir, file, after);
            run(dir);
        } finally { rm(dir); }
    }

    function member(result, name = 'run') {
        const found = result.changed.filter(item => item.name === name);
        assert.strictEqual(found.length, 1, verdicts(result).join(', '));
        return found[0];
    }

    function retained(result, owner = 'S') {
        const item = member(result);
        assert.strictEqual(item.className, owner || undefined);
        assert.strictEqual(item.kind, 'modified');
        assert.strictEqual(item.change, 'unknown');
        assert.ok(item.reasons.includes('contract-unreadable'));
        assert.strictEqual(item.verdict, 'review');
        assert.ok(item.account.conserved);
    }

    it('attributes replacement lines to the old and new invocations in their respective coordinates', () => {
        compare(code(), code('gen!(\n pub run,\n 2\n);'), dir => {
            const index = idx(dir);
            const first = execute(index, 'diffImpact', {});
            assert.ok(first.ok, first.error);
            const d = first.result;
            assert.strictEqual(d.newFunctions.length, 0);
            const fn = d.functions.find(f => f.name === 'run');
            assert.deepStrictEqual(fn.addedLines, [4, 5, 6, 7]);
            assert.deepStrictEqual(fn.deletedLines, [4]);
            assert.ok(fn.account.conserved);
            assert.deepStrictEqual(execute(index, 'diffImpact', {}), first);
            retained(checked(dir));
        });
    });

    it('finds deletion-only edits in the old invocation', () => {
        compare(code('gen!(pub run, 1\n +2\n);'), code('gen!(pub run, 1\n);'), dir => {
            const fn = execute(idx(dir), 'diffImpact', {}).result.functions.find(f => f.name === 'run');
            assert.deepStrictEqual(fn.addedLines, []);
            assert.deepStrictEqual(fn.deletedLines, [5]);
            retained(checked(dir));
        });
    });

    it('keeps visibility changes under review for generated free functions', () => {
        const define = rules.replace('(&self)', '()');
        compare(define + '\n' + call, define + '\ngen!(run, 1);', dir => retained(checked(dir), null));
    });

    it('separates a retained member from the same name on a new owner', () => {
        compare(code(), code(changed) + 'pub struct T;impl T{gen!(pub run, 3);}\n', dir => {
            const result = execute(idx(dir), 'diffImpact', {}).result;
            assert.deepStrictEqual(result.functions.map(f => [f.className, f.name]), [['S', 'run']]);
            assert.deepStrictEqual(result.newFunctions.map(f => [f.className, f.name]), [['T', 'run']]);
        });
    });

    it('keeps a generated name change separate from prior existence', () => {
        compare(code(), code('gen!(pub other, 1);'), dir => {
            assert.strictEqual(member(checked(dir), 'other').kind, 'added');
        });
    });

    for (const [label, before, after] of [
        ['inline module', 'mod left {' + code() + '}', 'mod right {' + code(changed) + '}'],
        ['instantiation', code().replace('struct S;', 'struct S<T>(T);').replace('impl S', 'impl S<u8>'),
            code(changed).replace('struct S;', 'struct S<T>(T);').replace('impl S', 'impl S<u16>')],
        ['qualified owner', code().replace('struct S;', 'mod a{pub struct S;}mod b{pub struct S;}').replace('impl S', 'impl a::S'),
            code(changed).replace('struct S;', 'mod a{pub struct S;}mod b{pub struct S;}').replace('impl S', 'impl b::S')],
    ]) it('does not pair a different ' + label + ' with the same spelling', () => {
        compare(before, after, dir => assert.strictEqual(member(checked(dir)).kind, 'added'));
    });

    it('expands old arguments with the old cross-file rules in staged and live checks', () => {
        compare(code(call, external), code(changed, external), dir => {
            write(dir, macros, rules.replace('{$body}', '{$body + 1}'));
            retained(checked(dir));
            git(dir, 'add', '-A');
            write(dir, macros, rules.replace('fn $n', 'fn other'));
            assert.strictEqual(member(checked(dir), 'other').kind, 'added');
            retained(checked(dir, { staged: true }));
        }, { [macros]: rules });
    });

    it('does not project new macro output onto old input, including a scoped diff', () => {
        compare(code(call, external), code(changed, external), dir => {
            write(dir, macros, rules);
            assert.strictEqual(member(checked(dir)).kind, 'added');
            assert.strictEqual(member(checked(dir, { file })).kind, 'added');
        }, { [macros]: rules.replace('fn $n', 'fn other') });
    });

    it('requires the definition module as well as a matching macro name and path', () => {
        compare(code(call, external), code(changed, '#[macro_use]#[path="macros.rs"]mod moved;'), dir => {
            assert.strictEqual(member(checked(dir)).kind, 'added');
        }, { [macros]: rules });
    });

    it('compares owners by binding when the same local spelling changes its import', () => {
        const source = (module, invocation) => 'mod a{pub struct S;}mod b{pub struct S;}use ' + module + '::S;\n' +
            code(invocation).replace('pub struct S;', '');
        compare(source('a', call), source('b', changed), dir => {
            assert.strictEqual(member(checked(dir)).kind, 'added');
        });
    });

    it('does not pair a generated member with a hand-written sibling in a different module', () => {
        const source = invocation => 'mod a{' + code(invocation) + '}\n' +
            'mod b{pub struct S;impl S{pub fn run(&self,x:i32){}}pub fn caller(s:S){s.run(2)}}';
        compare(source(call), source(changed), dir => retained(checked(dir)));
    });

    it('does not collapse conditional alternatives into a unique pair', () => {
        const source = invocation => code('#[cfg(unix)]' + invocation + '\n#[cfg(not(unix))]gen!(pub run, 3);');
        compare(source(call), source(changed), dir => {
            const item = member(checked(dir));
            assert.strictEqual(item.kind, 'added');
            assert.strictEqual(item.verdict, 'review');
        });
    });

    it('keeps a changed generated signature with a concrete arity break blocked', () => {
        const caller = 'pub fn caller()->i32{S.run()}';
        compare(code() + caller, code(changed, rules.replace('(&self)', '(&self,b:i32)')) + caller, dir => {
            const item = member(checked(dir));
            assert.strictEqual(item.kind, 'modified');
            assert.strictEqual(item.verdict, 'blocked');
            assert.strictEqual(item.signatureMismatches, 1);
            assert.ok(item.reasons.includes('signature-mismatch'));
        });
    });
});
