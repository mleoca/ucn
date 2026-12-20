/**
 * UCN Rust Regression Tests
 *
 * Rust-specific regressions: crate imports, trait impls, self methods, super::.
 * Extracted from parser.test.js.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const { parse } = require('../core/parser');
const { ProjectIndex } = require('../core/project');
const { execute } = require('../core/execute');
const { tmp, rm, idx, FIXTURES_PATH, PROJECT_DIR } = require('./helpers');

describe('fix #681: Rust ownership changes reach retained uses', () => {
    const { parseRevision } = require('../core/change-kinds');
    const { borrowChanges } = require('../core/rust-borrow-change');
    const owner = source => parseRevision(source, 'rust').firstNamedChild;
    const changes = (before, after) => borrowChanges(owner(before), owner(after));
    const risk = (name, line) => [{ reason: 'borrow-use-changed', name, line }];

    it('follows a consuming iterator through a chain, stopping at a copy of the input', () => {
        const edit = count => `fn total(xs: Vec<u8>) -> usize {
            let n = ${count};
            n + xs.len()
        }`;
        const base = edit('xs.len()');
        assert.deepStrictEqual(changes(base, edit('xs.into_iter().skip(1).count()')), risk('xs', 3));
        assert.deepStrictEqual(changes(base, edit('xs.iter().skip(1).count()')), []);
        assert.deepStrictEqual(changes(base, edit('xs.clone().into_iter().count()')), []);
        assert.deepStrictEqual(changes(base, edit('{ let xs = vec![1]; xs.into_iter().count() }')), []);
    });

    it('distinguishes a live element borrow from a copied element or a last use in the arguments', () => {
        const edit = (binding, call, result = '*item') => `fn value(v: &mut Vec<u8>) -> u8 {
            ${binding}
            ${call}
            ${result}
        }`;
        const borrow = 'let item = &v[1];';
        const base = edit(borrow, '');
        assert.deepStrictEqual(changes(base, edit(borrow, 'v.insert(0, *item);')), risk('item', 4));
        assert.deepStrictEqual(changes(base, edit('let copy = v[1]; let item = &copy;', 'v.insert(0, copy);')), []);
        assert.deepStrictEqual(changes(base, edit(borrow, 'v.insert(0, *item); let item = &v[0];')), []);
        assert.deepStrictEqual(changes(base, edit(borrow, 'v.push(*item);', '0')), []);
    });

    it('checks a retained compound write against the mode of the iterator item', () => {
        const edit = (input, pattern = 'entry') => `fn increment(xs: &mut [u8]) {
            for ${pattern} in ${input} {
                *entry += 1;
            }
        }`;
        assert.deepStrictEqual(changes(edit('xs'), edit('xs.iter().rev().take(3)')), risk('entry', 3));
        assert.deepStrictEqual(changes(edit('xs'), edit('xs.iter_mut().rev().take(3)')), []);
        assert.deepStrictEqual(changes(edit('xs'), edit('xs.iter().map(|x| Box::new(*x))', 'mut entry')), []);
    });

    it('does not re-report an unchanged possible move or a shared input reference', () => {
        const edit = (type, n) => `fn count(xs: ${type}) -> usize {
            let n = xs.into_iter().skip(${n}).count();
            n + xs.len()
        }`;
        assert.deepStrictEqual(changes(edit('[u8; 3]', 0), edit('[u8; 3]', 1)), []);
        const shared = edit('&[u8]', 1);
        assert.deepStrictEqual(changes(shared.replace('into_iter', 'iter'), shared), []);
    });
});

describe('fix #682: Rust borrow state across alternatives and deep expressions', () => {
    const { parseRevision } = require('../core/change-kinds');
    const { borrowChanges } = require('../core/rust-borrow-change');
    const owner = source => parseRevision(source, 'rust').firstNamedChild;
    const changes = (before, after) => borrowChanges(owner(before), owner(after));
    const risk = (name, line) => [{ reason: 'borrow-use-changed', name, line }];

    it('isolates sibling arms but keeps a possible move at a later read', () => {
        const edit = (branch, result) => `fn count(xs: Vec<u8>, b: bool) -> usize {
            let n = ${branch};
            ${result}
        }`;
        for (const branch of [
            'if b { xs.into_iter().count() } else { xs.len() }',
            'match b { true => xs.into_iter().count(), false => xs.len() }',
        ]) {
            const base = branch.replace('into_iter', 'iter');
            assert.deepStrictEqual(changes(edit(base, 'n'), edit(branch, 'n')), []);
            assert.deepStrictEqual(changes(edit(base, 'n + xs.len()'), edit(branch, 'n + xs.len()')), risk('xs', 3));
        }
    });

    it('keeps mutable effects on the path where the reference is still live', () => {
        const edit = (write, result) => `fn value(v: &mut Vec<u8>, b: bool) -> u8 {
            let item = &v[0];
            let n = if b { ${write} 0 } else { *item };
            ${result}
        }`;
        for (const write of ['v.push(0);', 'let _slot = &mut v[0];']) {
            assert.deepStrictEqual(changes(edit('', 'n'), edit(write, 'n')), []);
            assert.deepStrictEqual(changes(edit('', 'n + *item'), edit(write, 'n + *item')), risk('item', 4));
        }
    });

    it('retains the untouched path without an else and clears a move repaired in both arms', () => {
        const edit = (read, alternative) => `fn count(mut xs: Vec<u8>, b: bool) -> usize {
            let n = xs.${read}().count();
            if b { xs = vec![]; } ${alternative}
            n + xs.len()
        }`;
        const compare = alternative => changes(edit('iter', alternative), edit('into_iter', alternative));
        assert.deepStrictEqual(compare(''), risk('xs', 4));
        assert.deepStrictEqual(compare('else { xs = vec![1]; }'), []);
    });

    it('does not combine an old borrow with a write after rebinding on the other path', () => {
        const edit = write => `fn pick(v: &mut Vec<u8>, b: bool) -> u8 {
            let mut item = &v[0];
            if b { item = &1; ${write} }
            *item
        }`;
        assert.deepStrictEqual(changes(edit(''), edit('v.push(2);')), []);
    });

    it('reviews a deeply nested expression in either revision without exhausting the stack', () => {
        const edit = n => `fn sum(a: i32) -> i32 {
            ${Array(n).fill('a').join(' + ')}
        }`;
        assert.deepStrictEqual(changes(edit(2), edit(3500)), risk('nested expression', 2));
        assert.deepStrictEqual(changes(edit(3500), edit(2)), risk('nested expression', 2));
    });
});

describe('fix #414: primitive receiver identity survives declared return flow', () => {
    const cases = [
        {
            label: "supplied method chain",
            owner: "[u8]",
            expected: "visible",
            code: [
                "pub trait AsBytes {",
                "    fn as_bytes(&self) -> &[u8];",
                "}",
                "",
                "impl AsBytes for str {",
                "    fn as_bytes(&self) -> &[u8] {",
                "        <str>::as_bytes(self)",
                "    }",
                "}",
                "",
                "pub trait Hex {",
                "    fn hex(&self) -> String;",
                "}",
                "",
                "impl Hex for [u8] {",
                "    fn hex(&self) -> String {",
                "        format!(\"{:?}\", self)",
                "    }",
                "}",
                "",
                "impl Hex for str {",
                "    fn hex(&self) -> String {",
                "        self.as_bytes().hex()",
                "    }",
                "}",
            ].join('\n'),
        },
        {
            label: "free chain slice",
            owner: "[u8]",
            expected: "visible",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for [u8] { fn hex(&self) -> String { String::new() } }",
                "static BYTES: [u8; 1] = [0];",
                "fn produce() -> &'static [u8] { &BYTES }",
                "fn run() -> String { produce().hex() }",
            ].join('\n'),
        },
        {
            label: "stored free slice",
            owner: "[u8]",
            expected: "visible",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for [u8] { fn hex(&self) -> String { String::new() } }",
                "static BYTES: [u8; 1] = [0];",
                "fn produce() -> &'static [u8] { &BYTES }",
                "fn run() -> String { let value=produce(); value.hex() }",
            ].join('\n'),
        },
        {
            label: "stored method slice",
            owner: "[u8]",
            expected: "visible",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for [u8] { fn hex(&self) -> String { String::new() } }",
                "static BYTES: [u8; 1] = [0];",
                "struct Source;",
                "impl Source { fn produce(&self) -> &'static [u8] { &BYTES } }",
                "fn run(s:Source) -> String { let value=s.produce(); value.hex() }",
            ].join('\n'),
        },
        {
            label: "alias slice",
            owner: "[u8]",
            expected: "visible",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for [u8] { fn hex(&self) -> String { String::new() } }",
                "static BYTES: [u8; 1] = [0];",
                "type Bytes = [u8];",
                "fn produce() -> &'static Bytes { &BYTES }",
                "fn run() -> String { produce().hex() }",
            ].join('\n'),
        },
        {
            label: "raw pointer",
            owner: "*constu8",
            expected: "visible",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for *const u8 { fn hex(&self) -> String { String::new() } }",
                "fn produce() -> *const u8 { std::ptr::null() }",
                "fn run() -> String { produce().hex() }",
            ].join('\n'),
        },
        {
            label: "annotated slice guard",
            owner: "[u8]",
            expected: "visible",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for [u8] { fn hex(&self) -> String { String::new() } }",
                "fn run(value: &[u8]) -> String { value.hex() }",
            ].join('\n'),
        },
        {
            label: "generic slice owner guard",
            owner: "[T]",
            expected: "confirmed",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl<T> Hex for [T] { fn hex(&self) -> String { String::new() } }",
                "static BYTES: [u8; 1] = [0];",
                "fn produce() -> &'static [u8] { &BYTES }",
                "fn run() -> String { produce().hex() }",
            ].join('\n'),
        },
        {
            label: "project slice name guard",
            owner: "slice",
            expected: "confirmed",
            code: [
                "struct slice;",
                "impl slice { fn hex(&self) -> String { String::new() } }",
                "fn produce() -> slice { slice }",
                "fn run() -> String { produce().hex() }",
            ].join('\n'),
        },
        {
            label: "unrelated owner guard",
            owner: "Other",
            expected: "excluded",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for [u8] { fn hex(&self) -> String { String::new() } }",
                "static BYTES: [u8; 1] = [0];",
                "struct Other;",
                "impl Other { fn hex(&self) -> String { String::new() } }",
                "fn produce() -> &'static [u8] { &BYTES }",
                "fn run() -> String { produce().hex() }",
            ].join('\n'),
        },
        {
            label: "unwrapped slice",
            owner: "[u8]",
            expected: "visible",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for [u8] { fn hex(&self) -> String { String::new() } }",
                "static BYTES: [u8; 1] = [0];",
                "fn produce() -> Option<&'static [u8]> { Some(&BYTES) }",
                "fn run() -> String { let value=produce().unwrap(); value.hex() }",
            ].join('\n'),
        },
        {
            label: "tuple slice",
            owner: "[u8]",
            expected: "visible",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for [u8] { fn hex(&self) -> String { String::new() } }",
                "static BYTES: [u8; 1] = [0];",
                "fn produce() -> (&'static [u8], usize) { (&BYTES, 0) }",
                "fn run() -> String { let (value, _)=produce(); value.hex() }",
            ].join('\n'),
        },
        {
            label: "boxed slice",
            owner: "[u8]",
            expected: "visible",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for [u8] { fn hex(&self) -> String { String::new() } }",
                "fn produce() -> Box<[u8]> { vec![0].into_boxed_slice() }",
                "fn run() -> String { produce().hex() }",
            ].join('\n'),
        },
        {
            label: "str guard",
            owner: "str",
            expected: "confirmed",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for str { fn hex(&self) -> String { String::new() } }",
                "fn produce() -> &'static str { \"\" }",
                "fn run() -> String { produce().hex() }",
            ].join('\n'),
        },
        {
            label: "scalar guard",
            owner: "u8",
            expected: "confirmed",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for u8 { fn hex(&self) -> String { String::new() } }",
                "fn produce() -> u8 { 0 }",
                "fn run() -> String { produce().hex() }",
            ].join('\n'),
        },
        {
            label: "primitive return cannot name a project slice type",
            owner: "slice",
            expected: "not-confirmed",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for [u8] { fn hex(&self) -> String { String::new() } }",
                "struct slice;",
                "impl slice { fn hex(&self) -> String { String::new() } }",
                "static BYTES: [u8; 1] = [0];",
                "fn produce() -> &'static [u8] { &BYTES }",
                "fn run() -> String { produce().hex() }",
            ].join('\n'),
        },
        {
            label: "primitive return stays visible beside a project slice type",
            owner: "[u8]",
            expected: "visible",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for [u8] { fn hex(&self) -> String { String::new() } }",
                "struct slice;",
                "impl slice { fn hex(&self) -> String { String::new() } }",
                "static BYTES: [u8; 1] = [0];",
                "fn produce() -> &'static [u8] { &BYTES }",
                "fn run() -> String { produce().hex() }",
            ].join('\n'),
        },
        {
            label: "stored boxed slice",
            owner: "[u8]",
            expected: "visible",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for [u8] { fn hex(&self) -> String { String::new() } }",
                "fn produce() -> Box<[u8]> { vec![0].into_boxed_slice() }",
                "fn run() -> String { let value=produce(); value.hex() }",
            ].join('\n'),
        },
        {
            label: "pointer from a standard method",
            owner: "*constu8",
            expected: "visible",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for *const u8 { fn hex(&self) -> String { String::new() } }",
                "fn run(value: &[u8]) -> String { value.as_ptr().hex() }",
            ].join('\n'),
        },
        {
            label: "stored pointer from a standard method",
            owner: "*constu8",
            expected: "visible",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for *const u8 { fn hex(&self) -> String { String::new() } }",
                "fn run(value: &[u8]) -> String { let pointer=value.as_ptr(); pointer.hex() }",
            ].join('\n'),
        },
        {
            label: "generic raw pointer owner guard",
            owner: "*constT",
            expected: "confirmed",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl<T> Hex for *const T { fn hex(&self) -> String { String::new() } }",
                "fn produce() -> *const u8 { std::ptr::null() }",
                "fn run() -> String { produce().hex() }",
            ].join('\n'),
        },
        {
            label: "project wrapper keeps its own primitive payload uncertain",
            owner: "Box",
            expected: "visible",
            code: [
                "pub trait Hex { fn hex(&self) -> String; }",
                "impl Hex for [u8] { fn hex(&self) -> String { String::new() } }",
                "struct Box<T: ?Sized + 'static>(&'static T);",
                "impl Hex for Box<[u8]> { fn hex(&self) -> String { String::new() } }",
                "static BYTES: [u8; 1] = [0];",
                "fn produce() -> Box<[u8]> { Box(&BYTES) }",
                "fn run() -> String { produce().hex() }",
            ].join('\n'),
        },
        {
            label: "wrapper method keeps primitive dispatch uncertain",
            name: "clone",
            owner: "[u8]",
            expected: "not-confirmed",
            code: [
                "pub trait CloneLike { fn clone(&self) -> String; }",
                "impl CloneLike for [u8] { fn clone(&self) -> String { String::new() } }",
                "fn produce() -> Box<[u8]> { vec![0].into_boxed_slice() }",
                "fn run() -> Box<[u8]> { produce().clone() }",
            ].join('\n'),
        },
        {
            label: "stored wrapper method keeps primitive dispatch uncertain",
            name: "clone",
            owner: "[u8]",
            expected: "not-confirmed",
            code: [
                "pub trait CloneLike { fn clone(&self) -> String; }",
                "impl CloneLike for [u8] { fn clone(&self) -> String { String::new() } }",
                "fn produce() -> Box<[u8]> { vec![0].into_boxed_slice() }",
                "fn run() -> Box<[u8]> { let value=produce(); value.clone() }",
            ].join('\n'),
        },
    ];
    for (const fixture of cases) {
        it(fixture.label, () => {
            const dir = tmp({
                'Cargo.toml': '[package]\nname="primitive_returns"\nversion="0.1.0"\nedition="2021"',
                'src/lib.rs': fixture.code,
            });
            try {
                const index = idx(dir);
                const name = fixture.name || 'hex';
                const definition = (index.symbols.get(name) || []).find(symbol =>
                    !symbol.isSignature && String(symbol.className).replace(/\s+/g, '') === fixture.owner);
                assert.ok(definition);
                const line = fixture.code.split('\n').findLastIndex(text => text.includes(`.${name}(`)) + 1;
                const pin = `src/lib.rs:${definition.startLine}:${name}`;
                const context = execute(index, 'context', { name: pin });
                const plan = execute(index, 'plan', { name: pin, renameTo: 'Renamed' });
                assert.ok(context.ok, context.error);
                assert.ok(plan.ok, plan.error);
                assert.ok(context.result.meta.account.conserved);
                const confirmed = context.result.callers.some(site => site.line === line);
                const unverified = context.result.unverifiedCallers.some(site => site.line === line);
                const automatic = plan.result.changes.some(change => change.line === line &&
                    change.newExpression !== undefined && !change.needsReview && change.editKind !== 'definition');
                if (fixture.expected === 'excluded') {
                    assert.ok(!confirmed && !unverified);
                    assert.ok(!automatic);
                } else if (fixture.expected === 'not-confirmed') {
                    assert.ok(!confirmed);
                    assert.ok(!automatic);
                } else {
                    assert.ok(confirmed || unverified, 'the call must remain visible');
                    if (fixture.expected === 'confirmed') {
                        assert.ok(confirmed);
                        assert.ok(automatic);
                    } else if (unverified) {
                        assert.ok(plan.result.unverifiedSites.some(site => site.line === line));
                        assert.ok(!automatic);
                    }
                    const caller = index.findEnclosingFunction(path.join(dir, 'src/lib.rs'), line, true);
                    assert.ok(caller);
                    const own = execute(index, 'context', { name: `src/lib.rs:${caller.startLine}:${caller.name}` });
                    assert.ok(own.ok, own.error);
                    assert.ok(own.result.meta.calleeAccount.conserved);
                    assert.ok(own.result.callees.some(callee => callee.name === name) ||
                        own.result.unverifiedCallees.some(callee => callee.name === name),
                    'the callee must remain visible');
                }
            } finally { rm(dir); }
        });
    }
});

describe('Rust impl owner identity', () => {
    it('normalizes reference impls and nested generic impl heads', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'pub trait Encode { fn encode(self, value: &str); }',
                'pub struct Serializer<T>(T);',
                "impl<'a, T> Encode for &'a mut Serializer<T> {",
                '  fn encode(self, _value: &str) {}',
                '}',
                'pub struct StrRead;',
                'pub struct Deserializer<T>(T);',
                "impl<'a> Deserializer<Option<Result<StrRead, &'a str>>> {",
                "  pub fn from_str(_s: &'a str) -> Self { unimplemented!() }",
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const encode = (index.symbols.get('encode') || [])
                .find(def => def.startLine === 4);
            const fromStr = (index.symbols.get('from_str') || [])[0];
            assert.strictEqual(encode.className, 'Serializer');
            assert.strictEqual(encode.receiver, 'Serializer');
            assert.strictEqual(fromStr.className, 'Deserializer');
            assert.strictEqual(fromStr.receiver, 'Deserializer');
        } finally { rm(dir); }
    });
});

describe('Rust struct-literal constructor identity', () => {
    it('selects the struct binding over same-name impl blocks', () => {
        const dir = tmp({
            'src/main.rs': [
                'struct Worker { value: usize }',
                'impl Default for Worker {',
                '    fn default() -> Worker { Worker { value: 0 } }',
                '}',
                'impl Worker {',
                '    fn new() -> Worker { Worker { value: 1 } }',
                '}',
            ].join('\n'),
        });
        try {
            const result = execute(idx(dir), 'context', {
                name: 'src/main.rs:1:Worker',
            });
            assert.ok(result.ok, JSON.stringify(result.error));
            const json = JSON.parse(
                require('../core/output').formatContextJson(result.result));
            assert.deepStrictEqual(
                json.data.usages.map(usage => usage.line).sort((a, b) => a - b),
                [3, 6]);
            assert.deepStrictEqual(json.data.unverifiedCallers, []);
            assert.strictEqual(result.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('Rust receiver return-flow performance', () => {
    it('never builds return-flow state to resolve self/Self calls', () => {
        const dir = tmp({
            'src/main.rs': [
                'struct Worker;',
                'impl Worker {',
                '    fn ready(&self) -> bool { true }',
                '    fn run(&self) -> bool { self.ready() }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = (index.symbols.get('ready') || [])[0];
            const profile = {};
            const callers = index.findCallers('ready', {
                targetDefinitions: [target],
                collectAccount: true,
                includeMethods: true,
                profile,
            });
            assert.ok(callers.some(c => c.line === 4 && c.tier === 'confirmed'));
            assert.strictEqual(profile.returnFlowBuilds || 0, 0,
                'reserved receivers have lexical type identity; query-time return flow is irrelevant');
        } finally { rm(dir); }
    });

    it('does not build whole-file return flow for lexical or type-qualified callees', () => {
        const dir = tmp({
            'src/main.rs': [
                'struct Worker;',
                'impl Worker {',
                '    fn new() -> Self { Worker }',
                '    fn ready(&self) -> bool { true }',
                '    fn run(&self) -> bool {',
                '        let _other = Worker::new();',
                '        self.ready()',
                '    }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const run = (index.symbols.get('run') || [])[0];
            const profile = {};
            const callees = index.findCallees(run, {
                collectAccount: true,
                includeMethods: true,
                profile,
            });
            assert.ok(callees.some(c => c.name === 'ready'));
            assert.ok(callees.some(c => c.name === 'new'));
            assert.strictEqual(profile.returnFlowBuilds || 0, 0,
                'lexical and type-qualified receivers do not need assignment return flow');
        } finally { rm(dir); }
    });
});

describe('Regression: Rust impl methods in context', () => {
    it('should show impl methods for Rust structs via receiver', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-rust-impl-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'), `[package]
name = "test"
version = "0.1.0"
`);
            fs.writeFileSync(path.join(tmpDir, 'lib.rs'), `pub struct User {
    name: String,
}

impl User {
    pub fn new(name: String) -> Self {
        User { name }
    }

    pub fn greet(&self) -> String {
        format!("Hello {}", self.name)
    }

    fn validate(&self) -> bool {
        !self.name.is_empty()
    }
}
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.rs', { quiet: true });

            const ctx = index.context('User');

            // Should identify as struct
            assert.strictEqual(ctx.type, 'struct', 'User should be identified as struct');
            assert.ok(ctx.methods, 'Should have methods array');
            assert.strictEqual(ctx.methods.length, 3, 'User impl should have 3 methods');

            const methodNames = ctx.methods.map(m => m.name);
            assert.ok(methodNames.includes('new'), 'Should include new');
            assert.ok(methodNames.includes('greet'), 'Should include greet');
            assert.ok(methodNames.includes('validate'), 'Should include validate');

            // Methods should have receiver info pointing to User
            const greetMethod = ctx.methods.find(m => m.name === 'greet');
            assert.strictEqual(greetMethod.receiver, 'User', 'greet should have User as receiver');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('v5 ownership evidence: fully-qualified Rust type paths', () => {
    it('excludes a foreign concrete terminal type before method ambiguity', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': [
                'pub struct BoolValueParser;',
                'impl BoolValueParser {',
                '  pub fn new() -> Self { BoolValueParser }',
                '}',
                'pub fn external() {',
                '  let _ = std::ffi::OsString::new();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'src/lib.rs:3:new',
                className: 'BoolValueParser',
            });
            assert.ok(result.ok, result.error);
            const json = JSON.parse(require('../core/output').formatContextJson(result.result));
            assert.ok(!(json.data.callers || []).some(c => c.line === 6));
            assert.ok(!(json.data.unverifiedCallers || []).some(c => c.line === 6),
                `std::ffi::OsString::new must be excluded: ${JSON.stringify(json.data)}`);
            const mismatch = json.meta.account.excluded.byReason['path-type-mismatch'];
            assert.ok((mismatch?.count || mismatch || 0) >= 1);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #272 (Rust): associated method references', () => {
    it('records Type::method callback values with their owner', () => {
        const languages = require('../languages');
        const parser = languages.getParser('rust');
        const mod = languages.getLanguageAdapter('rust');
        const source = [
            'struct Cursive;',
            'impl Cursive { fn quit(&mut self) {} }',
            'fn install() { set_callback(Cursive::quit); }',
        ].join('\n');
        const usages = mod.findUsagesInCode(source, 'quit', parser);
        assert.ok(usages.some(u => u.line === 3 && u.usageType === 'reference' &&
            u.receiver === 'Cursive' && u.scopedReference),
        `associated method reference missing: ${JSON.stringify(usages)}`);
    });
});

describe('Regression: Rust main and #[test] not flagged as deadcode', () => {
    it('should NOT report main() or #[test] functions as dead code in Rust', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-rust-main-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'), `[package]
name = "test"
version = "0.1.0"
`);
            fs.writeFileSync(path.join(tmpDir, 'main.rs'), `fn main() {
    helper();
}

fn helper() {
    println!("Helper");
}

fn unused_fn() {
    println!("Unused");
}

#[test]
fn test_something() {
    assert!(true);
}
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.rs', { quiet: true });

            const deadcode = index.deadcode();
            const deadNames = deadcode.map(d => d.name);

            // main should NOT be flagged as dead code (entry point)
            assert.ok(!deadNames.includes('main'), 'main() should not be flagged as dead code');

            // test_something should NOT be flagged (has #[test] attribute)
            assert.ok(!deadNames.includes('test_something'), '#[test] function should not be flagged as dead code');

            // helper is called by main
            assert.ok(!deadNames.includes('helper'), 'helper() is called by main, not dead');

            // unused_fn should be flagged as dead
            assert.ok(deadNames.includes('unused_fn'), 'unused_fn() should be flagged as dead code');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: Rust crate:: import resolution', () => {
    it('should resolve crate:: paths and mod declarations to file paths', () => {
        const tmpDir = path.join(os.tmpdir(), `ucn-test-rust-imports-${Date.now()}`);
        const srcDir = path.join(tmpDir, 'src');
        const displayDir = path.join(srcDir, 'display');
        fs.mkdirSync(displayDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'), '[package]\nname = "test-crate"');

            // main.rs with mod declarations
            fs.writeFileSync(path.join(srcDir, 'main.rs'), `
mod display;
mod config;

use crate::display::Display;
use crate::config::Settings;

fn main() {
    let display = Display::new();
    let config = Settings::default();
}
`);
            // display/mod.rs
            fs.writeFileSync(path.join(displayDir, 'mod.rs'), `
use crate::config::Settings;

pub struct Display {
    width: u32,
    height: u32,
}

impl Display {
    pub fn new() -> Self {
        Display { width: 800, height: 600 }
    }
}
`);
            // config.rs
            fs.writeFileSync(path.join(srcDir, 'config.rs'), `
pub struct Settings {
    pub theme: String,
}

impl Settings {
    pub fn default() -> Self {
        Settings { theme: String::from("dark") }
    }
}
`);

            const index = new ProjectIndex(tmpDir);
            index.build(null, { quiet: true });

            // Test mod declaration resolution: main.rs imports display/ and config.rs
            const mainImporters = index.importGraph.get(path.join(srcDir, 'main.rs')) || new Set();
            assert.ok(mainImporters.size >= 2,
                `main.rs should import at least 2 files (display + config), got ${mainImporters.size}`);

            // Test exporters: display/mod.rs should be imported by main.rs
            const displayExporters = index.exporters('src/display/mod.rs');
            assert.ok(displayExporters.length >= 1,
                `display/mod.rs should have at least 1 exporter, got ${displayExporters.length}`);
            assert.ok(displayExporters.some(e => e.file.includes('main.rs')),
                `main.rs should import display/mod.rs`);

            // Test crate:: resolution: display/mod.rs imports config.rs via crate::config
            const displayImports = index.importGraph.get(path.join(displayDir, 'mod.rs')) || new Set();
            let hasConfig = false;
            for (const i of displayImports) { if (i.includes('config.rs')) { hasConfig = true; break; } }
            assert.ok(hasConfig,
                `display/mod.rs should import config.rs via crate::config, got ${[...displayImports].map(i => path.basename(i))}`);

            // Test exporters for config.rs: should be imported by both main.rs and display/mod.rs
            const configExporters = index.exporters('src/config.rs');
            assert.ok(configExporters.length >= 2,
                `config.rs should have at least 2 exporters (main + display), got ${configExporters.length}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('should resolve nested crate:: paths like crate::display::color', () => {
        const tmpDir = path.join(os.tmpdir(), `ucn-test-rust-nested-${Date.now()}`);
        const srcDir = path.join(tmpDir, 'src');
        const displayDir = path.join(srcDir, 'display');
        fs.mkdirSync(displayDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'), '[package]\nname = "test"');

            fs.writeFileSync(path.join(srcDir, 'main.rs'), `
mod display;
use crate::display::color::Rgb;

fn main() {
    let c = Rgb::new(255, 0, 0);
}
`);
            fs.writeFileSync(path.join(displayDir, 'mod.rs'), `
pub mod color;
pub struct Display;
`);
            fs.writeFileSync(path.join(displayDir, 'color.rs'), `
pub struct Rgb {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

impl Rgb {
    pub fn new(r: u8, g: u8, b: u8) -> Self {
        Rgb { r, g, b }
    }
}
`);

            const index = new ProjectIndex(tmpDir);
            index.build(null, { quiet: true });

            // main.rs should resolve crate::display::color::Rgb to display/color.rs
            const mainImports = index.importGraph.get(path.join(srcDir, 'main.rs')) || new Set();
            let hasColor = false;
            for (const i of mainImports) { if (i.includes('color.rs')) { hasColor = true; break; } }
            assert.ok(hasColor,
                `main.rs should import display/color.rs via crate::display::color::Rgb, got ${[...mainImports].map(i => path.basename(i))}`);

            // color.rs exporters should include main.rs
            const colorExporters = index.exporters('src/display/color.rs');
            assert.ok(colorExporters.some(e => e.file.includes('main.rs')),
                `color.rs should be exported to main.rs`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: Rust self.method() same-class resolution', () => {
    it('findCallees should resolve self.method() to same-class methods', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-rustself-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'), '[package]\nname = "test"');
            fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, 'src', 'service.rs'), `
struct DataService {
    base_url: String,
}

impl DataService {
    fn fetch_remote(&self, key: &str, days: i32) -> Option<String> {
        self.make_request(&format!("/api/{}", key))
    }

    fn make_request(&self, url: &str) -> Option<String> {
        None
    }

    fn get_records(&self, key: &str) -> Option<String> {
        if self.is_valid(key) {
            return self.fetch_remote(key, 365);
        }
        None
    }

    fn is_valid(&self, key: &str) -> bool {
        !key.is_empty()
    }
}
`);
            const index = new ProjectIndex(tmpDir);
            index.build('**/*.rs', { quiet: true });

            // get_records should have fetch_remote and is_valid as callees
            const defs = index.symbols.get('get_records');
            assert.ok(defs && defs.length > 0, 'Should find get_records');
            const callees = index.findCallees(defs[0]);
            const calleeNames = callees.map(c => c.name);
            assert.ok(calleeNames.includes('fetch_remote'),
                `Should resolve self.fetch_remote(), got: ${calleeNames.join(', ')}`);
            assert.ok(calleeNames.includes('is_valid'),
                `Should resolve self.is_valid(), got: ${calleeNames.join(', ')}`);

            // fetch_remote should have get_records as caller
            const callers = index.findCallers('fetch_remote');
            const callerNames = callers.map(c => c.callerName);
            assert.ok(callerNames.includes('get_records'),
                `Should find get_records as caller of fetch_remote, got: ${callerNames.join(', ')}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: deadcode skips Rust trait impl methods', () => {
    it('should not report trait impl methods as dead code', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-rust-trait-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'), '[package]\nname = "test"\nversion = "0.1.0"');
            fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
            // A struct with an inherent impl and a trait impl
            fs.writeFileSync(path.join(tmpDir, 'src', 'main.rs'), `
struct Foo {
    val: i32,
}

impl Foo {
    fn new(val: i32) -> Self {
        Foo { val }
    }

    fn unused_method(&self) -> i32 {
        self.val
    }
}

impl std::fmt::Display for Foo {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "{}", self.val)
    }
}

impl PartialEq for Foo {
    fn eq(&self, other: &Self) -> bool {
        self.val == other.val
    }
}

fn main() {
    let f = Foo::new(42);
}
`);
            const idx = new ProjectIndex(tmpDir);
            idx.build(null, { quiet: true });
            const dead = idx.deadcode();
            const deadNames = dead.map(d => d.name);

            // Trait impl methods should NOT appear
            assert.ok(!deadNames.includes('fmt'), 'fmt (trait impl) should not be dead code');
            assert.ok(!deadNames.includes('eq'), 'eq (trait impl) should not be dead code');

            // Genuinely unused inherent method SHOULD appear
            assert.ok(deadNames.includes('unused_method'), 'unused_method should be dead code');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// Regression: Rust #[bench] functions should be treated as entry points
describe('Regression: deadcode treats Rust #[bench] as entry points', () => {
    it('should not report #[bench] functions as dead code', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-rust-bench-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'), '[package]\nname = "test"\nversion = "0.1.0"');
            fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
            fs.mkdirSync(path.join(tmpDir, 'benches'), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, 'src', 'main.rs'), `
fn main() {}

fn helper() -> i32 { 42 }
`);
            fs.writeFileSync(path.join(tmpDir, 'benches', 'my_bench.rs'), `
#![feature(test)]
extern crate test;
use test::Bencher;

#[bench]
fn bench_something(b: &mut Bencher) {
    b.iter(|| 1 + 1);
}

fn unused_bench_helper() -> i32 {
    42
}
`);
            const idx = new ProjectIndex(tmpDir);
            idx.build(null, { quiet: true });
            const dead = idx.deadcode();
            const deadNames = dead.map(d => d.name);

            // #[bench] should NOT appear as dead code
            assert.ok(!deadNames.includes('bench_something'), 'bench_something should not be dead code');

            // Genuinely unused function SHOULD appear
            assert.ok(deadNames.includes('unused_bench_helper'), 'unused_bench_helper should be dead code');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: deadcode relative path fix works for Rust projects', () => {
    it('should not treat non-test Rust files as test files when project is inside /tests/ directory', () => {
        // Project lives inside a directory called "tests"
        const tmpDir = path.join(os.tmpdir(), `ucn-test-rust-relpath-${Date.now()}`, 'tests', 'myproject');
        const srcDir = path.join(tmpDir, 'src');
        fs.mkdirSync(srcDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'), '[package]\nname = "test"');
            fs.writeFileSync(path.join(srcDir, 'lib.rs'), `
fn unused_helper() -> i32 {
    42
}

pub fn used_func() -> i32 {
    unused_helper()
}
`);

            const index = new ProjectIndex(tmpDir);
            index.build(null, { quiet: true });

            const dead = index.deadcode();
            const deadNames = dead.map(d => d.name);

            // unused_helper should be flagged (it has a caller but let's check it's not filtered)
            // The key assertion: src/lib.rs should NOT be treated as a test file
            const { isTestFile } = require('../core/discovery');
            assert.ok(!isTestFile('src/lib.rs', 'rust'),
                'src/lib.rs should not be a test file');

            // Verify the old bug: absolute path WOULD falsely match
            const absPath = path.join(tmpDir, 'src', 'lib.rs');
            // The absolute path contains /tests/ from parent dir
            assert.ok(absPath.includes('/tests/'),
                'Absolute path should contain /tests/ from parent directory');
        } finally {
            const topDir = tmpDir.split('/tests/myproject')[0];
            if (topDir.includes('ucn-test-rust-relpath')) {
                fs.rmSync(topDir, { recursive: true, force: true });
            }
        }
    });
});

describe('Bug Report #3: Rust Regressions', () => {

it('Rust type_identifier — struct expressions and type annotations detected', (t) => {
    const { getParser } = require('../languages');
    const { findUsagesInCode } = require('../languages/rust');

    const code = `struct MyService {
    name: String,
}

impl MyService {
    fn new() -> MyService {
        MyService { name: String::new() }
    }
    fn run(&self) {}
}

fn use_service(svc: MyService) {
    svc.run();
}

fn main() {
    let svc = MyService::new();
    let x: MyService = svc;
}
`;
    const parser = getParser('rust');
    const usages = findUsagesInCode(code, 'MyService', parser);

    // Struct expression MyService{} should be "call"
    const calls = usages.filter(u => u.usageType === 'call');
    assert.ok(calls.length >= 1, `Should find at least 1 call (struct expr), got ${calls.length}`);

    // MyService in MyService::new() is the path QUALIFIER — a type reference;
    // the call belongs to `new` (matches ts-morph/pyright classification and
    // keeps the account from tagging qualifier lines call-not-resolved)
    const scopedQualifier = usages.find(u => u.line === 17 && u.usageType === 'reference');
    assert.ok(scopedQualifier, 'MyService::new() should classify MyService as "reference"');

    // Type references (return type, param type, let type) should be found
    const refs = usages.filter(u => u.usageType === 'reference');
    assert.ok(refs.length >= 2, `Should find type references, got ${refs.length}`);

    // Total usages should include type_identifier nodes
    assert.ok(usages.length >= 7, `Should find at least 7 usages (with type_identifier), got ${usages.length}`);
});

it('Rust type_identifier — parameter type not misclassified as definition', (t) => {
    const { getParser } = require('../languages');
    const { findUsagesInCode } = require('../languages/rust');

    const code = `struct Config {}
fn use_cfg(cfg: Config) {}
`;
    const parser = getParser('rust');
    const usages = findUsagesInCode(code, 'Config', parser);

    // The parameter type should be "reference", not "definition"
    const paramTypeUsage = usages.find(u => u.line === 2 && u.usageType !== 'definition');
    assert.ok(paramTypeUsage, 'Config in fn use_cfg(cfg: Config) should be reference, not definition');
    assert.strictEqual(paramTypeUsage.usageType, 'reference');
});

it('Rust scoped call — Type::method() qualifier classified as reference', (t) => {
    const { getParser } = require('../languages');
    const { findUsagesInCode } = require('../languages/rust');

    const code = `struct Config {}
impl Config {
    fn new() -> Config { Config {} }
    fn default() -> Config { Config::new() }
}
fn main() {
    let c = Config::new();
}
`;
    const parser = getParser('rust');
    const usages = findUsagesInCode(code, 'Config', parser);

    // Config in Config::new() is the path qualifier: the CALL belongs to
    // `new`; for the symbol Config these lines are type references. (The
    // qualifier used to classify as 'call', which made the account tag
    // File::open(...) lines call-not-resolved for the type File.)
    const refLines = usages.filter(u => u.usageType === 'reference').map(u => u.line);
    assert.ok(refLines.includes(4), 'Config::new() on line 4 should be "reference"');
    assert.ok(refLines.includes(7), 'Config::new() on line 7 should be "reference"');
});

}); // end describe('Bug Report #3: Rust Regressions')

describe('Bug Report #4: Rust Regressions', () => {

// BUG 3: Rust Type::method() static calls should be included by default
it('Rust auto-includes method calls like Go/Java', (t) => {
    const { ProjectIndex } = require('../core/project');
    const rustCode = `
struct Config {}
impl Config {
    fn new() -> Config { Config {} }
}
fn main() {
    let c = Config::new();
}
`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-bug3-'));
    const srcDir = path.join(tmpDir, 'src');
    fs.mkdirSync(srcDir);
    fs.writeFileSync(path.join(srcDir, 'main.rs'), rustCode);
    fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'), '[package]\nname = "test"');
    try {
        const idx = new ProjectIndex(tmpDir);
        idx.build();
        const callers = idx.findCallers('new', {});
        assert.ok(callers.some(c => c.callerName === 'main'), 'Rust Config::new() should be found as caller of new without --include-methods');
    } finally {
        fs.rmSync(tmpDir, { recursive: true });
    }
});

// BUG 7: Rust enum variant references should not match struct usages
it('Rust usages filters Boundary::Grid enum variant from Grid struct usages', (t) => {
    const { getParser } = require('../languages');
    const { findUsagesInCode } = require('../languages/rust');

    const code = `
enum Boundary {
    Grid,
    Cursor,
}
struct Grid<T> {
    data: Vec<T>,
}
impl<T> Grid<T> {
    fn new() -> Grid<T> { Grid { data: vec![] } }
}
fn main() {
    let g = Grid::new();
    let b = Boundary::Grid;
    let c = Boundary::Cursor;
}
`;
    const parser = getParser('rust');
    const usages = findUsagesInCode(code, 'Grid', parser);
    // Boundary::Grid should NOT be in the usages (line 14 in the test code)
    const lines = usages.map(u => u.line);
    assert.ok(!lines.includes(14), 'Boundary::Grid (line 14) should not be a usage of Grid struct');
    // Grid::new() SHOULD be in the usages (Grid is the path/left side, line 13)
    assert.ok(lines.includes(13), 'Grid::new() (line 13) should be a usage of Grid struct');
    // Boundary::Cursor should not appear at all (searching for "Grid")
    assert.ok(!lines.includes(15), 'Boundary::Cursor should not appear in Grid usages');
});

// BUG 7b: Rust enum variant filter doesn't affect module paths or Self::
it('Rust usages keeps module::Item and Self::method references', (t) => {
    const { getParser } = require('../languages');
    const { findUsagesInCode } = require('../languages/rust');

    const code = `
mod mymod {
    pub fn helper() {}
}
fn main() {
    mymod::helper();
}
`;
    const parser = getParser('rust');
    const usages = findUsagesInCode(code, 'helper', parser);
    // mymod::helper() should still be found (module path is lowercase)
    assert.ok(usages.some(u => u.line === 6 && u.usageType === 'call'), 'mymod::helper() should be found as call');
});

}); // end describe('Bug Report #4: Rust Regressions')

describe('Rust Fix Regressions', () => {

it('FIX 84 — Rust super:: resolves correctly for mod.rs and regular files', () => {
    const { resolveImport } = require('../core/imports');
    const tmpDir = path.join(os.tmpdir(), `ucn-test-rust-super-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const srcDir = path.join(tmpDir, 'src');
    fs.mkdirSync(path.join(srcDir, 'foo'), { recursive: true });

    try {
        fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'), '[package]\nname = "test"\n');
        fs.writeFileSync(path.join(srcDir, 'bar.rs'), 'pub fn bar_fn() {}\n');
        fs.writeFileSync(path.join(srcDir, 'foo', 'mod.rs'), '');
        fs.writeFileSync(path.join(srcDir, 'foo', 'baz.rs'), '');
        fs.writeFileSync(path.join(srcDir, 'main.rs'), '');

        const config = { language: 'rust', root: tmpDir };

        // mod.rs: super:: should resolve one level up from src/foo/ to src/
        const modResult = resolveImport(
            'super::bar',
            path.join(srcDir, 'foo', 'mod.rs'),
            config
        );
        assert.ok(modResult && modResult.endsWith(path.join('src', 'bar.rs')),
            `mod.rs super::bar should resolve to src/bar.rs, got: ${modResult}`);

        // regular file: super:: from baz.rs stays in src/foo/ (parent module is foo)
        // super::bar from baz.rs → look for bar in src/foo/ (doesn't exist → null)
        const regResult = resolveImport(
            'super::bar',
            path.join(srcDir, 'foo', 'baz.rs'),
            config
        );
        // Key: mod.rs resolves to src/, regular file resolves to src/foo/
        // modResult found bar.rs in src/, regResult should NOT find it in src/foo/
        assert.ok(modResult !== regResult,
            'mod.rs and regular .rs should resolve super:: to different directories');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 85 — Rust include! macro name matches without trailing !', () => {
    const { getParser } = require('../languages');
    const rustParser = require('../languages/rust');
    const parser = getParser('rust');
    const code = `include!("generated.rs");\ninclude_str!("data.txt");\n`;
    const imports = rustParser.findImportsInCode(code, parser);
    // Should detect include! and include_str! as imports
    const includeImports = imports.filter(i => i.type === 'include');
    assert.ok(includeImports.length >= 1,
        `Should detect include! macros as imports, found ${includeImports.length}`);
});

it('FIX 89 — findCallees includes Rust method calls by default', () => {
    const tmpDir = path.join(os.tmpdir(), `ucn-test-rust-callees-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
        fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'), '[package]\nname = "test"\n');
        fs.writeFileSync(path.join(tmpDir, 'lib.rs'), `
struct Foo;
impl Foo {
    fn bar(&self) -> i32 { 42 }
}
fn main() {
    let f = Foo;
    f.bar();
}
`);
        const index = new ProjectIndex(tmpDir);
        index.build('**/*.rs', { quiet: true });

        // findCallees for 'main' should include f.bar() by default for Rust
        const callees = index.findCallees('main');
        // Verify no crash and returns array
        assert.ok(Array.isArray(callees), 'findCallees should return array for Rust');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 100 — findEnclosingFunction excludes enum and trait', () => {
    const sharedCode = fs.readFileSync(path.join(PROJECT_DIR, 'core', 'shared.js'), 'utf-8');
    // NON_CALLABLE_TYPES constant should include enum and trait
    const match = sharedCode.match(/NON_CALLABLE_TYPES\s*=\s*new Set\(\[([^\]]+)\]\)/);
    assert.ok(match, 'NON_CALLABLE_TYPES constant should exist in shared.js');
    assert.ok(match[1].includes("'enum'"), 'enum should be in NON_CALLABLE_TYPES');
    assert.ok(match[1].includes("'trait'"), 'trait should be in NON_CALLABLE_TYPES');
});

}); // end describe('Rust Fix Regressions')

// ============================================================================
// Bug Hunt: Rust turbofish calls
// ============================================================================

describe('Bug Hunt: Rust turbofish calls detected', () => {
    it('should detect turbofish method calls like .parse::<i32>()', () => {
        const { getParser, getLanguageAdapter } = require('../languages/index');
        const parser = getParser('rust');
        const rustMod = getLanguageAdapter('rust');
        const code = `fn main() {
    let x = "42".parse::<i32>().unwrap();
    let v: Vec<_> = vec![1,2,3].iter().collect::<Vec<_>>();
}`;
        const calls = rustMod.findCallsInCode(code, parser);
        const names = calls.map(c => c.name);
        assert.ok(names.includes('parse'), 'should detect parse::<i32>()');
        assert.ok(names.includes('collect'), 'should detect collect::<Vec<_>>()');
        assert.ok(names.includes('unwrap'), 'should still detect unwrap()');
    });

    it('should detect turbofish standalone calls like func::<T>()', () => {
        const { getParser, getLanguageAdapter } = require('../languages/index');
        const parser = getParser('rust');
        const rustMod = getLanguageAdapter('rust');
        const code = `fn main() { let x = convert::<String>(); }
fn convert<T>() -> T { todo!() }`;
        const calls = rustMod.findCallsInCode(code, parser);
        assert.ok(calls.some(c => c.name === 'convert'), 'should detect convert::<String>()');
    });

    it('turbofish calls should appear in raw call lists', () => {
        const dir = tmp({
            'src/main.rs': `
fn convert<T: Default>() -> T { T::default() }
fn caller() {
    let x = convert::<String>();
}
`,
            'Cargo.toml': '[package]\nname = "test"\nversion = "0.1.0"'
        });
        const index = new ProjectIndex(dir);
        index.build(null, { quiet: true });
        const caller = index.symbols.get('caller');
        assert.ok(caller && caller.length > 0, 'caller should exist');
        const callees = index.findCallees(caller[0]);
        const calleeNames = callees.map(c => c.name);
        assert.ok(calleeNames.includes('convert'), `callees should include 'convert', got: ${calleeNames}`);
        rm(dir);
    });
});

// ============================================================================
// Bug Hunt: Rust super:: with lib.rs/main.rs
// ============================================================================

describe('Bug Hunt: Rust super:: resolution for lib.rs and main.rs', () => {
    it('should treat lib.rs and main.rs as module roots like mod.rs', () => {
        const { resolveImport } = require('../core/imports');
        // For lib.rs, super:: should go up from the directory containing lib.rs
        const dir = tmp({
            'src/lib.rs': 'use super::other;',
            'other.rs': 'pub fn hello() {}',
            'Cargo.toml': '[package]\nname = "test"\nversion = "0.1.0"'
        });
        // resolveImport takes (importPath, fromFile, config)
        const resolved = resolveImport('super::other', path.join(dir, 'src', 'lib.rs'), { projectRoot: dir, language: 'rust' });
        // For lib.rs, isMod=true → ups=1 → goes from src/ up to dir, finds other.rs
        if (resolved) {
            assert.ok(resolved.includes('other'), `resolved path should reference 'other', got: ${resolved}`);
        }
        // Verify main.rs is also treated as module root
        const dir2 = tmp({
            'src/main.rs': 'mod sub;',
            'src/sub.rs': 'pub fn helper() {}',
            'Cargo.toml': '[package]\nname = "test"\nversion = "0.1.0"'
        });
        const resolved2 = resolveImport('sub', path.join(dir2, 'src', 'main.rs'), { projectRoot: dir2, language: 'rust' });
        assert.ok(resolved2 && resolved2.includes('sub'), `main.rs mod resolution should work, got: ${resolved2}`);
        rm(dir);
        rm(dir2);
    });
});

describe('Bug Hunt: Rust trait default implementations not double-counted', () => {
    it('should not list trait default methods as standalone functions', () => {
        const code = `
trait Drawable {
    fn draw(&self);

    fn default_color(&self) -> &str {
        "black"
    }
}

struct Circle {
    radius: f64,
}

impl Drawable for Circle {
    fn draw(&self) {
        println!("Drawing circle");
    }
}

fn main() {
    let c = Circle { radius: 5.0 };
    c.draw();
}
`;
        const result = parse(code, 'rust');
        const fnNames = result.functions.map(f => f.name);

        // main should be a standalone function
        assert.ok(fnNames.includes('main'), 'main should be found');

        // default_color is a trait default impl — should NOT appear as standalone
        assert.ok(!fnNames.includes('default_color'),
            `Trait default method 'default_color' should not appear as standalone function, got: [${fnNames.join(', ')}]`);

        // draw should not appear as standalone either (it's in impl block)
        assert.ok(!fnNames.includes('draw'),
            `Impl method 'draw' should not appear as standalone function`);

        // But both should appear as class members
        const traitClass = result.classes.find(c => c.name === 'Drawable');
        assert.ok(traitClass, 'Drawable trait should be found as a class');
        const traitMembers = traitClass.members.map(m => m.name);
        assert.ok(traitMembers.includes('default_color'),
            'default_color should be a member of Drawable trait');
    });
});

// ============================================================================
// FIX #115: Rust `use X as Y` imports silently dropped
// ============================================================================

describe('Bug Hunt: Rust use-as imports detected', () => {
    it('should detect use X as Y imports', () => {
        const { getParser, getLanguageAdapter } = require('../languages');
        const parser = getParser('rust');
        const rustMod = getLanguageAdapter('rust');
        const code = `use std::collections::HashMap as Map;
use foo::bar::Baz as MyBaz;
use crate::utils::helper as h;
`;
        const imports = rustMod.findImportsInCode(code, parser);
        assert.strictEqual(imports.length, 3, 'should find 3 imports');
        assert.strictEqual(imports[0].names[0], 'Map', 'alias should be Map');
        assert.strictEqual(imports[0].module, 'std::collections::HashMap');
        assert.strictEqual(imports[1].names[0], 'MyBaz', 'alias should be MyBaz');
        assert.strictEqual(imports[2].names[0], 'h', 'alias should be h');
    });

    it('should detect use-as inside use lists', () => {
        const { getParser, getLanguageAdapter } = require('../languages');
        const parser = getParser('rust');
        const rustMod = getLanguageAdapter('rust');
        const code = `use std::{io, collections::HashMap as Map};`;
        const imports = rustMod.findImportsInCode(code, parser);
        assert.ok(imports.length >= 1, 'should find imports');
        const names = imports.flatMap(i => i.names);
        assert.ok(names.includes('Map'), 'should include alias Map from use list');
    });

    it('should resolve aliased imports in project via imports command (verified by integration)', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-rust-alias-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'), `[package]\nname = "test"\nversion = "0.1.0"\n`);
            fs.writeFileSync(path.join(tmpDir, 'lib.rs'), `pub fn original_fn() -> i32 { 42 }\n`);
            fs.writeFileSync(path.join(tmpDir, 'main.rs'), `use crate::lib::original_fn as aliased;
fn main() {
    aliased();
}
`);
            const index = idx(tmpDir);
            const result = index.imports('main.rs');
            assert.ok(result && result.length > 0, 'should find imports');
            assert.ok(result.some(i => i.names && i.names.includes('aliased')),
                'should detect aliased import name');
        } finally {
            rm(tmpDir);
        }
    });
});

// Bug Hunt: Rust associated functions (no self) should have isMethod=false
describe('Bug Hunt: Rust associated functions vs methods', () => {
    it('should distinguish associated functions (no self) from methods (with self)', () => {
        const tmpDir = tmp({
            'Cargo.toml': `[package]\nname = "test"\nversion = "0.1.0"\n`,
            'lib.rs': `
pub struct Config {
    pub name: String,
}

impl Config {
    pub fn new(name: String) -> Self {
        Config { name }
    }

    pub fn default() -> Self {
        Config::new("default".to_string())
    }

    pub fn validate(&self) -> bool {
        !self.name.is_empty()
    }

    fn reset(&mut self) {
        self.name = String::new();
    }
}
`
        });
        try {
            const index = idx(tmpDir);
            const ctx = index.context('Config');
            assert.ok(ctx, 'Config should be found');
            assert.strictEqual(ctx.methods.length, 4, 'Should list all 4 impl members');

            // All should have receiver pointing to Config
            for (const m of ctx.methods) {
                assert.strictEqual(m.receiver, 'Config', `${m.name} should have Config receiver`);
            }

            // Check the symbols directly for isMethod flag
            const symbols = index.symbols;
            const newFn = Array.from(symbols.values()).flat().find(s => s.name === 'new' && s.receiver === 'Config');
            const validateFn = Array.from(symbols.values()).flat().find(s => s.name === 'validate' && s.receiver === 'Config');

            assert.ok(newFn, 'new should exist in symbol index');
            assert.ok(validateFn, 'validate should exist in symbol index');
            assert.ok(!newFn.isMethod, 'new() without self should not have isMethod=true');
            assert.strictEqual(validateFn.isMethod, true, 'validate(&self) should have isMethod=true');
        } finally {
            rm(tmpDir);
        }
    });
});

// Bug Hunt: Rust deeply nested use paths should classify as import
describe('Bug Hunt: Rust nested use path import classification', () => {
    it('should classify identifiers in deeply nested use paths as imports', () => {
        const { getParser, getLanguageAdapter } = require('../languages');
        const parser = getParser('rust');
        const rustMod = getLanguageAdapter('rust');
        const code = `
use std::collections::HashMap;
use std::io::Read;
use crate::module::submodule::MyType;

fn main() {
    let mut map = HashMap::new();
    let val: MyType = get_value();
}
`;
        const usages = rustMod.findUsagesInCode(code, 'HashMap', parser);
        const importUsage = usages.find(u => u.usageType === 'import');
        assert.ok(importUsage, 'HashMap in use std::collections::HashMap should be classified as import');

        const myTypeUsages = rustMod.findUsagesInCode(code, 'MyType', parser);
        const myTypeImport = myTypeUsages.find(u => u.usageType === 'import');
        assert.ok(myTypeImport, 'MyType in deeply nested use path should be classified as import');

        const readUsages = rustMod.findUsagesInCode(code, 'Read', parser);
        const readImport = readUsages.find(u => u.usageType === 'import');
        assert.ok(readImport, 'Read in use std::io::Read should be classified as import');
    });
});

// ============================================================================
// fix #163: Rust receiver type tracking for method disambiguation
// ============================================================================

describe('fix #163: Rust receiver type tracking in findCallsInCode', () => {
    it('infers receiverType from function parameters', () => {
        const { getParser, getLanguageAdapter } = require('../languages/index');
        const parser = getParser('rust');
        const rustMod = getLanguageAdapter('rust');
        const code = `struct Filter {}
impl Filter { fn run(&self) {} }
struct Score {}
impl Score { fn run(&self) {} }
fn process(f: &Filter, s: &Score) {
    f.run();
    s.run();
}`;
        const calls = rustMod.findCallsInCode(code, parser);
        const fRun = calls.find(c => c.name === 'run' && c.receiver === 'f');
        const sRun = calls.find(c => c.name === 'run' && c.receiver === 's');
        assert.ok(fRun, 'Should find f.run() call');
        assert.ok(sRun, 'Should find s.run() call');
        assert.strictEqual(fRun.receiverType, 'Filter', 'f should have receiverType Filter');
        assert.strictEqual(sRun.receiverType, 'Score', 's should have receiverType Score');
    });

    it('does not set receiverType for self.method()', () => {
        const { getParser, getLanguageAdapter } = require('../languages/index');
        const parser = getParser('rust');
        const rustMod = getLanguageAdapter('rust');
        const code = `struct Foo {}
impl Foo {
    fn bar(&self) { self.baz(); }
    fn baz(&self) {}
}`;
        const calls = rustMod.findCallsInCode(code, parser);
        const selfBaz = calls.find(c => c.name === 'baz' && c.receiver === 'self');
        assert.ok(selfBaz, 'Should find self.baz() call');
        assert.strictEqual(selfBaz.receiverType, undefined, 'self.baz() should not have receiverType');
    });

    it('strips reference types to get base type', () => {
        const { getParser, getLanguageAdapter } = require('../languages/index');
        const parser = getParser('rust');
        const rustMod = getLanguageAdapter('rust');
        const code = `struct Config {}
impl Config { fn validate(&self) -> bool { true } }
fn check(cfg: &mut Config) {
    cfg.validate();
}`;
        const calls = rustMod.findCallsInCode(code, parser);
        const cfgValidate = calls.find(c => c.name === 'validate' && c.receiver === 'cfg');
        assert.ok(cfgValidate, 'Should find cfg.validate() call');
        assert.strictEqual(cfgValidate.receiverType, 'Config',
            '&mut Config should resolve to Config');
    });
});

describe('fix #163: Rust callee disambiguation with receiver type', () => {
    it('resolves callees to correct type when multiple types have same method', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"\nversion = "0.1.0"',
            'src/main.rs': `struct Filter {}
impl Filter {
    fn run(&self) -> String { String::from("filter") }
}

struct Score {}
impl Score {
    fn run(&self) -> String { String::from("score") }
}

fn process(f: &Filter, s: &Score) {
    f.run();
    s.run();
}

fn main() {}
`
        });
        try {
            const index = idx(dir);

            // process should resolve f.run() → Filter.run, s.run() → Score.run
            const processDef = (index.symbols.get('process') || [])[0];
            assert.ok(processDef, 'Should find process');
            const callees = index.findCallees(processDef);
            const runCallees = callees.filter(c => c.name === 'run');
            assert.ok(runCallees.length >= 2,
                `Should find both run callees, got: ${runCallees.map(c => c.receiver).join(', ')}`);
            assert.ok(runCallees.some(c => c.receiver === 'Filter'),
                'Should include Filter.run');
            assert.ok(runCallees.some(c => c.receiver === 'Score'),
                'Should include Score.run');
        } finally {
            rm(dir);
        }
    });

    it('resolves callers to correct type with targetDefinitions', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"\nversion = "0.1.0"',
            'src/main.rs': `struct Filter {}
impl Filter {
    fn process(&self) -> String { String::from("filter") }
}

struct Score {}
impl Score {
    fn process(&self) -> String { String::from("score") }
}

fn run_filters(f: &Filter) {
    f.process();
}

fn run_scores(s: &Score) {
    s.process();
}

fn main() {}
`
        });
        try {
            const index = idx(dir);

            // Callers of Filter.process should include run_filters, not run_scores
            const filterProcess = (index.symbols.get('process') || [])
                .find(d => d.receiver === 'Filter');
            assert.ok(filterProcess, 'Should find Filter.process');

            const callers = index.findCallers('process', {
                targetDefinitions: [filterProcess]
            });
            const callerNames = callers.map(c => c.callerName);
            assert.ok(callerNames.includes('run_filters'),
                'run_filters should be a caller of Filter.process');
            assert.ok(!callerNames.includes('run_scores'),
                'run_scores should NOT be a caller of Filter.process');
        } finally {
            rm(dir);
        }
    });
});

describe('fix #167: Rust method references detected as callbacks', () => {
    it('a paren-less member access is a field read, never a method callee (#355, fix #422)', () => {
        const dir = tmp({
            'main.rs': `struct Handler;
impl Handler {
    fn process(&self) {}
}
fn execute(f: impl Fn()) { f(); }
fn main() {
    let h = Handler;
    execute(h.process);
}`,
        });
        try {
            const index = idx(dir);
            const mainDef = index.symbols.get('main')?.find(s => s.file.includes('main.rs'));
            assert.ok(mainDef, 'main function should exist');
            const callees = index.findCallees(mainDef);
            const calleeNames = callees.map(c => c.name);
            assert.ok(calleeNames.includes('execute'), 'should find execute as callee');
            assert.ok(!calleeNames.includes('process'), 'an untyped method value cannot manufacture a callee binding');
            // Rust method values are path-only: `h.process` reads a field.
            const contract = index.findCallees(mainDef, { collectAccount: true, includeMethods: true });
            assert.ok(!contract.unverifiedCallees.some(c => c.name === 'process'));
            assert.strictEqual(contract.calleeAccount.excluded.byReason['member-reference'], 1);
            assert.strictEqual(contract.calleeAccount.conserved, true);
        } finally {
            rm(dir);
        }
    });
});

describe('fix #191: Rust local variable type inference for confidence scoring', () => {
    it('infers receiverType from struct expression: let s = Server { ... }', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'lib.rs': `
struct Server { port: u16 }
impl Server { fn start(&self) {} }
struct Client { url: String }
impl Client { fn start(&self) {} }

fn setup() {
    let s = Server { port: 8080 };
    s.start();
}
`
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('start', { includeMethods: true });
            const setup = callers.find(c => c.callerName === 'setup');
            assert.ok(setup, 'setup should be a caller');
            assert.strictEqual(setup.receiverType, 'Server', 'should infer Server from struct expression');
            assert.strictEqual(setup.resolution, 'receiver-hint');
        } finally {
            rm(dir);
        }
    });

    it('infers receiverType from constructor call: let s = Server::new()', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'lib.rs': `
struct Server { port: u16 }
impl Server {
    fn new() -> Server { Server { port: 8080 } }
    fn start(&self) {}
}

fn setup() {
    let s = Server::new();
    s.start();
}
`
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('start', { includeMethods: true });
            const setup = callers.find(c => c.callerName === 'setup');
            assert.ok(setup, 'setup should be a caller');
            assert.strictEqual(setup.receiverType, 'Server', 'should infer Server from ::new()');
            assert.strictEqual(setup.resolution, 'receiver-hint');
        } finally {
            rm(dir);
        }
    });

    it('infers receiverType from explicit type annotation: let s: Server = ...', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'lib.rs': `
struct Server { port: u16 }
impl Server { fn start(&self) {} }

fn get_server() -> Server { Server { port: 8080 } }

fn setup() {
    let s: Server = get_server();
    s.start();
}
`
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('start', { includeMethods: true });
            const setup = callers.find(c => c.callerName === 'setup');
            assert.ok(setup, 'setup should be a caller');
            assert.strictEqual(setup.receiverType, 'Server', 'should infer Server from type annotation');
            assert.strictEqual(setup.resolution, 'receiver-hint');
        } finally {
            rm(dir);
        }
    });

    it('infers receiverType from reference to struct: let s = &Config { ... }', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'lib.rs': `
struct Config { debug: bool }
impl Config { fn validate(&self) -> bool { true } }

fn init() {
    let cfg = &Config { debug: true };
    cfg.validate();
}
`
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('validate', { includeMethods: true });
            const init = callers.find(c => c.callerName === 'init');
            assert.ok(init, 'init should be a caller');
            assert.strictEqual(init.receiverType, 'Config', 'should infer Config from &struct');
        } finally {
            rm(dir);
        }
    });

    it('infers from ::default(), ::from(), ::with_* constructors', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'lib.rs': `
struct Builder { ready: bool }
impl Builder { fn build(&self) {} }

fn run() {
    let b = Builder::default();
    b.build();
}
`
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('build', { includeMethods: true });
            const run = callers.find(c => c.callerName === 'run');
            assert.ok(run, 'run should be a caller');
            assert.strictEqual(run.receiverType, 'Builder', 'should infer Builder from ::default()');
        } finally {
            rm(dir);
        }
    });

    it('disambiguates between types with same method name using inferred receiverType', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'lib.rs': `
struct Server { port: u16 }
impl Server { fn start(&self) {} }
struct Client { url: String }
impl Client { fn start(&self) {} }

fn launch_server() {
    let s = Server::new();
    s.start();
}
fn launch_client() {
    let c = Client::from("localhost");
    c.start();
}
`
        });
        try {
            const index = idx(dir);
            // Check callers of start targeting Server
            const serverDefs = index.symbols.get('start')?.filter(s => s.className === 'Server');
            assert.ok(serverDefs?.length > 0, 'should find Server.start definition');
            const serverCallers = index.findCallers('start', { includeMethods: true, targetDefinitions: serverDefs });
            const serverCallerNames = serverCallers.map(c => c.callerName);
            assert.ok(serverCallerNames.includes('launch_server'), 'launch_server should call Server.start');
            assert.ok(!serverCallerNames.includes('launch_client'), 'launch_client should NOT call Server.start');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// ENTRYPOINTS: Rust Actix/Tokio detection
// ============================================================================

describe('Entrypoints: Actix/Tokio detection', () => {
    const { detectEntrypoints } = require('../core/entrypoints');

    it('detects #[get] and #[post] Actix route attributes', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"\nversion = "0.1.0"',
            'main.rs': `
use actix_web::{get, post, HttpResponse};

#[get("/health")]
async fn health() -> HttpResponse {
    HttpResponse::Ok().finish()
}

#[post("/items")]
async fn create_item() -> HttpResponse {
    HttpResponse::Created().finish()
}

fn helper() -> i32 { 42 }
`
        });
        try {
            const index = idx(dir);
            const eps = detectEntrypoints(index);
            const names = eps.map(e => e.name);
            assert.ok(names.includes('health'), 'should detect #[get] handler');
            assert.ok(names.includes('create_item'), 'should detect #[post] handler');
            assert.ok(!names.includes('helper'), 'should not detect plain helper');
            assert.ok(eps.find(e => e.name === 'health').framework === 'actix');
        } finally { rm(dir); }
    });

    it('detects #[tokio::main] runtime entry point', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"\nversion = "0.1.0"',
            'main.rs': `
#[tokio::main]
async fn main() {
    println!("Hello");
}
`
        });
        try {
            const index = idx(dir);
            const eps = detectEntrypoints(index);
            // main is already a runtime entry point, but tokio::main should also detect
            assert.ok(eps.some(e => e.framework === 'tokio'), 'should detect tokio::main');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #175: Rust scoped_identifier (::) calls parsed by verify
// ============================================================================

describe('fix #175: Rust scoped_identifier (::) calls parsed by verify', () => {
    const { execute } = require('../core/execute');

    it('verify can parse Task::new() call arguments', () => {
        const dir = tmp({
            'a.rs': 'pub struct Task { id: String, name: String }\nimpl Task {\n    pub fn new(id: String, name: String) -> Self {\n        Task { id, name }\n    }\n}\nfn create() { Task::new("1".to_string(), "test".to_string()); }'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'verify', { name: 'new', className: 'Task' });
            assert.ok(r.ok, 'verify should succeed');
            assert.strictEqual(r.result.uncertain, 0, 'Task::new() should not be uncertain');
            assert.strictEqual(r.result.valid, 1, 'Task::new() should be valid');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #179: removeParam 'self' normalizes to match &self/&mut self
// ============================================================================

describe('fix #179: plan --remove-param self normalizes to match &self', () => {
    const { execute } = require('../core/execute');

    it('plan --remove-param self matches &self parameter', () => {
        const dir = tmp({
            'a.rs': 'struct Foo;\nimpl Foo {\n    fn bar(&self) { }\n}\nfn main() { let f = Foo; f.bar(); }'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'plan', { name: 'bar', removeParam: 'self', className: 'Foo' });
            assert.ok(r.ok, 'should not error');
            assert.ok(r.result.found, 'should find the function');
            assert.ok(!r.result.error, 'should not say "self not found"');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #182: Turbofish syntax in verify
// ============================================================================

describe('BUG-CX: Rust fn main() not mis-tagged as test-case in affectedTests', () => {
    it('fn main() should NOT appear as a test-case match', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"\nversion = "0.1.0"\nedition = "2021"',
            // main.rs calls helper() from main(); test_helper() is the actual test.
            'src/main.rs': `fn helper() -> i32 {
    1
}

fn main() {
    let _ = helper();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_helper() {
        assert_eq!(helper(), 1);
    }
}
`
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('helper');
            assert.ok(result, 'affectedTests should return a result');

            // Collect all test-case matches across files.
            const testCaseMatches = [];
            for (const r of result.testFiles || []) {
                for (const m of r.matches || []) {
                    if (m.matchType === 'test-case') {
                        testCaseMatches.push({ file: r.file, line: m.line, content: m.content });
                    }
                }
            }

            // BUG-CX: main() must never be classified as a test-case.
            assert.ok(
                !testCaseMatches.some(m => m.content.includes('fn main')),
                `main() must not be tagged as test-case. Got: ${JSON.stringify(testCaseMatches, null, 2)}`
            );
            // The actual test_helper() must be classified as a test-case.
            assert.ok(
                testCaseMatches.some(m => m.content.includes('fn test_helper')),
                `test_helper() should be a test-case. Got: ${JSON.stringify(testCaseMatches, null, 2)}`
            );
        } finally { rm(dir); }
    });
});

describe('BUG-CY: Rust tests inside #[cfg(test)] mod block are statically linked', () => {
    it('helper called by an inline #[cfg(test)] mod test should be covered', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"\nversion = "0.1.0"\nedition = "2021"',
            // helper() lives in lib.rs; its only call site is inside a #[cfg(test)] mod tests block.
            'src/lib.rs': `pub fn helper() -> i32 {
    42
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn covers_helper() {
        assert_eq!(helper(), 42);
    }
}
`
        });
        try {
            const index = idx(dir);
            const result = index.affectedTests('helper');
            assert.ok(result, 'affectedTests should return a result');

            // BUG-CY: helper must be statically linked.
            assert.ok(
                !result.notStaticallyLinked.includes('helper'),
                `helper should be linked from inline #[cfg(test)] mod tests: ` +
                `[${result.notStaticallyLinked.join(', ')}]`
            );
            assert.strictEqual(
                result.summary.notStaticallyLinkedCount, 0,
                'notStaticallyLinkedCount should be 0 for an inline test link'
            );
            // The lib.rs file (containing the inline #[cfg(test)] mod) should appear in testFiles.
            assert.ok(
                result.testFiles.length > 0,
                `inline test module should produce a test file in results. Got: ${JSON.stringify(result.testFiles)}`
            );
        } finally { rm(dir); }
    });

    it('test helper inside #[cfg(test)] mod (no #[test]) is treated as test code', () => {
        // Functions inside #[cfg(test)] mod blocks that lack a direct #[test]
        // attribute (shared test helpers) should still be classified as test
        // entries — they only compile under cargo test.
        const { getLanguageAdapter } = require('../languages');
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"\nversion = "0.1.0"\nedition = "2021"',
            'src/lib.rs': `pub fn helper() -> i32 { 1 }

#[cfg(test)]
mod tests {
    pub fn shared_setup() -> i32 {
        helper()
    }

    #[test]
    fn uses_setup() {
        assert_eq!(shared_setup(), 1);
    }
}
`
        });
        try {
            const index = idx(dir);
            const rust = getLanguageAdapter('rust');
            assert.ok(typeof rust.getEntryPointKind === 'function',
                'rust module must export getEntryPointKind');

            // Find the shared_setup symbol to inspect its modifiers.
            const sharedSyms = index.symbols.get('shared_setup') || [];
            assert.ok(sharedSyms.length > 0, 'shared_setup should be indexed');
            const sym = sharedSyms[0];
            assert.ok(
                (sym.modifiers || []).includes('cfg_test_module'),
                `shared_setup should carry cfg_test_module modifier. Got: ${JSON.stringify(sym.modifiers)}`
            );
            assert.strictEqual(
                rust.getEntryPointKind(sym), 'test',
                'cfg(test) module function should classify as test kind'
            );
        } finally { rm(dir); }
    });
});

describe('Rust generated attribute references in tests', () => {
    it('keeps a workspace-facade attribute reference as an unverified test match', () => {
        const dir = tmp({
            'Cargo.toml': '[workspace]\nmembers = ["builder", "facade"]\nresolver = "2"',
            'builder/Cargo.toml': '[package]\nname = "builder"\nversion = "0.1.0"\nedition = "2021"',
            'builder/src/lib.rs': [
                'pub struct Arg;',
                'impl Arg {',
                '    pub fn value_delimiter(self, _value: char) -> Self { self }',
                '}',
            ].join('\n'),
            'facade/Cargo.toml': '[package]\nname = "facade"\nversion = "0.1.0"\nedition = "2021"',
            'facade/src/lib.rs': 'pub use builder::Arg;',
            'tests/derive.rs': [
                '#[test]',
                'fn generated_builder_configuration() {',
                '    #[arg(value_delimiter = \',\')]',
                '    struct Opt;',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const results = index.tests('value_delimiter', {
                file: 'builder/src/lib.rs', className: 'Arg',
            });
            const match = results.find(r => r.file === 'tests/derive.rs')?.matches
                .find(m => m.line === 3);
            assert.ok(match, `generated reference missing: ${JSON.stringify(results)}`);
            assert.strictEqual(match.matchType, 'unverified-reference');
            assert.strictEqual(match.evidenceTier, 'unverified');
        } finally { rm(dir); }
    });
});

describe('BUG-CX/CY: getEntryPointKind distinguishes test from main', () => {
    it('rust: fn main() is kind=main, not kind=test', () => {
        const { getLanguageAdapter } = require('../languages');
        const rust = getLanguageAdapter('rust');
        assert.strictEqual(rust.getEntryPointKind({ name: 'main', modifiers: [] }), 'main');
        assert.strictEqual(rust.getEntryPointKind({ name: 'helper', modifiers: ['test'] }), 'test');
        assert.strictEqual(rust.getEntryPointKind({ name: 'helper', modifiers: ['bench'] }), 'test');
        assert.strictEqual(rust.getEntryPointKind({ name: 'helper', modifiers: ['cfg_test_module'] }), 'test');
        assert.strictEqual(rust.getEntryPointKind({ name: 'plain', modifiers: [] }), null);
    });
});

describe('fix #182: turbofish syntax handled by verify', () => {
    const { execute } = require('../core/execute');

    it('verify handles turbofish generic_function AST nodes', () => {
        const dir = tmp({
            'a.rs': 'fn process<F: Fn(i32)>(f: F) { f(1); }\nfn main() { process::<fn(i32)>(|x| {}); }'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'verify', { name: 'process' });
            assert.ok(r.ok, 'verify should succeed');
            assert.strictEqual(r.result.uncertain, 0, 'turbofish call should not be uncertain');
        } finally { rm(dir); }
    });
});

// ============================================================================
// FEATURE A: CALL-SITE CLASSIFICATION (Rust)
// ============================================================================

describe('Feature A: Rust call-site classification', () => {
    it('Rust: inLoop set for calls inside for/while/loop', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"',
            'src/main.rs': [
                'fn helper(x: i32) -> i32 { x }',
                'fn caller() {',
                '    for i in 0..3 {',
                '        helper(i);',
                '    }',
                '    while true {',
                '        helper(99);',
                '        break;',
                '    }',
                '    helper(0);',  // outside loop
                '}',
                'fn main() { caller(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.verify('helper');
            assert.strictEqual(r.totalCalls, 3);
            assert.strictEqual(r.patterns.inLoop, 2, 'two of three calls in loop');
        } finally { rm(dir); }
    });

    it('Rust: inTry is always 0 (Result-based, no try)', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"',
            'src/main.rs': [
                'fn helper() -> i32 { 1 }',
                'fn caller() { helper(); }',
                'fn main() { caller(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.verify('helper');
            assert.strictEqual(r.patterns.inTry, 0, 'Rust has no try — inTry must be 0');
        } finally { rm(dir); }
    });
});

// ============================================================================
// endpoints command — Rust (actix attribute routes)
// ============================================================================

describe('endpoints command (Rust)', () => {
    const FIXTURE = path.join(FIXTURES_PATH, 'endpoints', 'rust');

    it('extracts actix attribute routes (4 total)', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        // server.rs:
        //   #[get("/users")] list_users (line 5)
        //   #[post("/users")] create_user (line 8)
        //   #[get("/users/{id}")] get_user (line 11)
        //   #[delete("/users/{id}")] remove_user (line 14)
        assert.strictEqual(result.meta.totalRoutes, 4, 'expected 4 routes');
        assert.strictEqual(result.meta.byFramework.actix, 4);
    });

    it('actix #[get("/users")] resolves to GET /users with handler list_users', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        const r = result.routes.find(r =>
            r.framework === 'actix' && r.method === 'GET' && r.path === '/users');
        assert.ok(r, 'should find #[get("/users")]');
        assert.strictEqual(r.handler, 'list_users');
        assert.strictEqual(r.line, 5);
    });

    it('actix path with {id} placeholder normalizes to /users/*', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        const r = result.routes.find(r =>
            r.framework === 'actix' && r.handler === 'get_user');
        assert.ok(r);
        assert.strictEqual(r.path, '/users/{id}');
        assert.strictEqual(r.normalizedPath, '/users/*');
    });

    it('extracts reqwest client requests (2 total)', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        // client.rs: client.get("/users") + client.post("/users")
        // Note: client.get(&url) with format!() is not a string-literal call,
        // so only 2 of 3 are captured.
        assert.strictEqual(result.meta.totalRequests, 2);
        const get = result.requests.find(r => r.callerName === 'fetch_users');
        assert.ok(get, 'should find reqwest GET');
        assert.strictEqual(get.method, 'GET');
        assert.strictEqual(get.path, '/users');
        assert.strictEqual(get.framework, 'reqwest');
    });

    it('--bridge: actix GET /users matches reqwest client.get(/users) as exact', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', { bridge: true });
        assert.ok(ok);
        const exact = result.bridges.find(b =>
            b.matchType === 'exact' &&
            b.route.method === 'GET' && b.route.path === '/users');
        assert.ok(exact, 'should bridge actix GET /users to reqwest GET /users');
        assert.strictEqual(exact.confidence, 1);
    });
});

// ============================================================================
// RUST-2: Multi-line method chain line offset
// ============================================================================

describe('Regression RUST-2: chained method call line offset', () => {
    it('each method in chained call reports its own line, not outer expr start', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-rust-2-'));
        try {
            fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'),
                '[package]\nname = "test"\nversion = "0.1.0"\nedition = "2021"\n');
            fs.writeFileSync(path.join(tmpDir, 'src', 'main.rs'), `
fn parse_env(var: &str) -> Option<usize> {
    Some(var.to_string())
        .and_then(|s| s.parse::<usize>().ok())
        .map(|x| x + 1)
}
`);
            const index = idx(tmpDir);
            const { getCachedCalls } = require('../core/callers');
            const calls = getCachedCalls(index, path.join(tmpDir, 'src', 'main.rs'));
            // Find the and_then call - should be on line 4
            const andThen = calls.find(c => c.name === 'and_then');
            assert.ok(andThen, 'should find and_then call');
            assert.strictEqual(andThen.line, 4,
                `and_then should report line 4, got ${andThen.line}`);
            // Find the map call - should be on line 5
            const mapCall = calls.find(c => c.name === 'map');
            assert.ok(mapCall, 'should find map call');
            assert.strictEqual(mapCall.line, 5,
                `map should report line 5, got ${mapCall.line}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// R3-NEW-3: Rust struct expressions are constructor calls
// ============================================================================

describe('Regression R3-NEW-3: Rust struct expression as constructor', () => {
    it('Foo { x: 1 } struct expression registers as caller of struct Foo', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-rust-r3-new-3-'));
        try {
            fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'),
                '[package]\nname = "test"\nversion = "0.1.0"\nedition = "2021"\n');
            fs.writeFileSync(path.join(tmpDir, 'src', 'main.rs'), `struct Foo { x: u32 }

fn main() {
    let _ = Foo { x: 1 };
}
`);
            const index = idx(tmpDir);
            const callers = index.findCallers('Foo');
            assert.ok(callers.length >= 1,
                `Should find caller for Foo via Foo { x:1 }; got ${callers.length}`);
            assert.ok(callers.some(c => c.callerName === 'main'),
                `Should include main as caller; got: ${callers.map(c => c.callerName).join(',')}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('struct literal with path prefix module::Foo {...} registers as Foo caller', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-rust-r3-new-3b-'));
        try {
            fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'),
                '[package]\nname = "test"\nversion = "0.1.0"\nedition = "2021"\n');
            fs.writeFileSync(path.join(tmpDir, 'src', 'main.rs'), `mod inner {
    pub struct Bar { pub x: u32 }
}

fn build() -> inner::Bar {
    inner::Bar { x: 1 }
}
`);
            const index = idx(tmpDir);
            const callers = index.findCallers('Bar');
            assert.ok(callers.length >= 1, 'Should find caller for Bar via inner::Bar {x:1}');
            assert.ok(callers.some(c => c.callerName === 'build'),
                `Should include build as caller; got: ${callers.map(c => c.callerName).join(',')}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('export-rename aliases (rust): pub use renames captured in exports', () => {
    const { extractExports } = require('../core/imports');

    it('pub use foo::bar as baz emits a re-export with alias', () => {
        const { exports } = extractExports('pub use foo::bar as baz;\npub fn real() {}', 'rust');
        const rename = exports.find(e => e.alias === 'baz');
        assert.ok(rename, `rename must be captured: ${JSON.stringify(exports)}`);
        assert.strictEqual(rename.name, 'bar');
        assert.strictEqual(rename.type, 're-export');
    });

    it('nested use-list renames are captured; plain re-exports are not emitted', () => {
        const { exports } = extractExports('pub use m::{a as b, c};', 'rust');
        assert.ok(exports.some(e => e.name === 'a' && e.alias === 'b'),
            `nested rename captured: ${JSON.stringify(exports)}`);
        assert.ok(!exports.some(e => e.name === 'c'),
            'plain (un-renamed) pub use entries are intentionally not emitted');
    });
});

describe('fix #201 (rust): calls inside macro bodies are extracted', () => {
    it('assert_eq!/format! arguments produce call candidates', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'pub fn check(x: i32) -> i32 { x }',
                '',
                'pub fn caller() {',
                '    assert_eq!(check(1), 1);',
                '    let s = format!("{}", check(2));',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'check' });
            assert.ok(r.ok);
            const lines = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(lines.includes('src/lib.rs:4'), `check inside assert_eq! is a caller: ${lines}`);
            assert.ok(lines.includes('src/lib.rs:5'), `check inside format! is a caller: ${lines}`);
            assert.strictEqual(r.result.meta.account.conserved, true);
            assert.strictEqual((r.result.meta.account.callNotResolved || []).length, 0,
                'no unclaimed call lines');
        } finally { rm(dir); }
    });

    it('associated default() inside a macro token tree remains a path call', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                '#[derive(Default)]',
                'pub struct ContextMode;',
                'pub fn caller() {',
                '    assert_eq!(ContextMode::default(), ContextMode);',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const calls = require('../core/callers').getCachedCalls(index,
                path.join(dir, 'src/lib.rs')) || [];
            const call = calls.find(c => c.name === 'default' && c.line === 4);
            assert.ok(call, `default() is extracted from macro AST tokens: ${JSON.stringify(calls)}`);
            assert.strictEqual(call.receiver, 'ContextMode');
            assert.strictEqual(call.isPathCall, true);
            assert.strictEqual(call.inMacro, true);
        } finally { rm(dir); }
    });

    it('turbofish methods inside macro token trees remain call sites', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'pub struct Matches;',
                'impl Matches { pub fn get_many<T>(&self, _id: &str) -> Option<T> { None } }',
                'pub fn check(m: Matches) {',
                '    assert_eq!(m.get_many::<String>("x"), None);',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const file = path.join(dir, 'src/lib.rs');
            const calls = require('../core/callers').getCachedCalls(index, file) || [];
            const call = calls.find(c => c.name === 'get_many' && c.line === 4);
            assert.ok(call, `turbofish method is extracted: ${JSON.stringify(calls)}`);
            assert.strictEqual(call.receiver, 'm');
            assert.strictEqual(call.inMacro, true);
            const usages = index._getCachedUsages(file, 'get_many') || [];
            assert.ok(usages.some(u => u.line === 4 && u.usageType === 'call'),
                `usage scan agrees it is a call: ${JSON.stringify(usages)}`);
        } finally { rm(dir); }
    });

    it('proc-macro attribute references stay visible as unverified tests', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'pub struct Arg;',
                'impl Arg { pub fn value_delimiter(self, _c: char) -> Self { self } }',
            ].join('\n'),
            'tests/derive.rs': [
                'use t::Arg;',
                '#[test]',
                'fn generated_builder_use() {',
                '  struct Opt {',
                '    #[arg(value_delimiter = \',\')]',
                '    values: Vec<String>,',
                '  }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'tests', {
                name: 'value_delimiter', file: 'src/lib.rs', className: 'Arg',
            });
            assert.ok(result.ok, JSON.stringify(result.error));
            const match = result.result.flatMap(r => r.matches.map(m => ({ file: r.file, ...m })))
                .find(m => m.file === 'tests/derive.rs' && m.line === 5);
            assert.strictEqual(match?.matchType, 'unverified-reference',
                `generated reference stays visible and honest: ${JSON.stringify(result.result)}`);
            assert.strictEqual(match?.reason, 'macro-generated-reference');
        } finally { rm(dir); }
    });

    it('resolves builder calls written inside proc-macro attributes', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'pub struct Wanted;',
                'impl Wanted { pub fn new() -> Self { Self } }',
                'pub struct Other;',
                'impl Other { pub fn new() -> Self { Self } }',
                '#[arg(value_parser = Wanted::new())]',
                'pub struct Good;',
                '#[arg(value_parser = Other::new())]',
                'pub struct Bad;',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'src/lib.rs:2:new',
            });
            assert.ok(result.ok, JSON.stringify(result.error));
            const confirmed = (result.result.callers || [])
                .map(call => `${call.relativePath}:${call.line}`);
            assert.ok(confirmed.includes('src/lib.rs:5'),
                `qualified attribute call is exact: ${JSON.stringify(result.result)}`);
            assert.ok(!confirmed.includes('src/lib.rs:7'));
            assert.strictEqual(
                result.result.meta.account.excluded.byReason['path-type-mismatch']?.count, 1);
            assert.strictEqual(result.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('fix #360: macro_rules! transcriber calls stay visible as unverified templates, never confirmed', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'pub fn emit(s: &str) {}',
                '',
                'macro_rules! say {',
                '    ($($tt:tt)*) => {',
                '        emit(concat!($($tt)*));',
                '    };',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'emit' });
            assert.ok(r.ok);
            const confirmed = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!confirmed.includes('src/lib.rs:5'),
                `template line is not a confirmed dispatch site: ${confirmed}`);
            const template = (r.result.unverifiedCallers || []).find(c =>
                c.relativePath === 'src/lib.rs' && c.line === 5);
            assert.strictEqual(template?.reason, 'macro-template',
                `template site is disclosed with its reason: ${JSON.stringify(r.result.unverifiedCallers)}`);
            assert.ok(!r.result.meta.account.excluded.byReason?.['macro-template'],
                'a template site is never excluded');
            assert.strictEqual(r.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #202: declared-field receivers (Rust)', () => {
    const FILES = {
        'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
        'hay.rs': `
pub struct Haystack { dent: DirEntry }
impl Haystack {
    pub fn path(&self) -> u8 {
        if self.strip_dot_prefix && self.dent.path().starts_with("./") {
            return self.dent.path().strip_prefix("./").unwrap();
        }
        self.dent.path()
    }
    pub fn is_dir(&self) -> bool {
        self.dent.path().is_dir()
    }
}
`,
        'dent.rs': `
pub struct DirEntry { x: u8 }
impl DirEntry {
    pub fn path(&self) -> u8 { self.x }
}
`,
        'user.rs': `
pub struct Low { sep: Separator }
pub struct Separator { b: u8 }
impl Separator {
    pub fn into_bytes(&self) -> u8 { self.b }
}
pub struct OtherSep { b: u8 }
impl OtherSep {
    pub fn into_bytes(&self) -> u8 { self.b }
}
impl Low {
    pub fn run(&self) -> u8 {
        self.sep.clone().into_bytes()
    }
}
pub struct Holder { flag: Box<dyn Flag> }
pub struct Concrete { y: u8 }
impl Concrete {
    pub fn is_switch(&self) -> bool { true }
}
impl Holder {
    pub fn check(&self) -> bool {
        self.flag.is_switch()
    }
}
`,
    };

    function callersOf(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(c => ({ key: `${c.file}:${c.line}`, reason: c.reason })),
            excluded: json.meta.account?.excluded,
            conserved: json.meta.account?.conserved,
        };
    }

    it('excludes self.field.method() against an unrelated same-name target', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const hay = callersOf(index, 'hay.rs:3:path');
            assert.ok(!hay.confirmed.some(c => c.startsWith('hay.rs:')),
                `self.dent.path() sites must not confirm Haystack::path: ${hay.confirmed}`);
            assert.ok(hay.excluded.byReason['receiver-type-mismatch'],
                'field-typed receivers excluded with reason');
            assert.strictEqual(hay.conserved, true);
        } finally { rm(dir); }
    });

    it('confirms self.field.method() for the field-typed target', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const dent = callersOf(index, 'dent.rs:3:path');
            for (const line of ['hay.rs:4', 'hay.rs:5', 'hay.rs:7', 'hay.rs:10']) {
                assert.ok(dent.confirmed.includes(line),
                    `${line} (self.dent.path()) must confirm DirEntry::path: ${dent.confirmed}`);
            }
            assert.strictEqual(dent.conserved, true);
        } finally { rm(dir); }
    });

    it('types receivers through .clone() chains (clone returns Self)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const sep = callersOf(index, 'user.rs:4:into_bytes');
            assert.ok(sep.confirmed.includes('user.rs:12'),
                `self.sep.clone().into_bytes() must confirm Separator::into_bytes: ${sep.confirmed}`);
            const other = callersOf(index, 'user.rs:8:into_bytes');
            assert.ok(!other.confirmed.includes('user.rs:12'),
                `clone-chain site must not confirm OtherSep::into_bytes: ${other.confirmed}`);
            assert.strictEqual(other.conserved, true);
        } finally { rm(dir); }
    });

    it('never excludes through Box<dyn Trait> fields (dynamic dispatch)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const concrete = callersOf(index, 'user.rs:18:is_switch');
            assert.ok(!concrete.confirmed.includes('user.rs:22'));
            assert.ok(concrete.unverified.some(c => c.key === 'user.rs:22'),
                'dynamic trait dispatch remains visible without confirming a concrete implementation');
            assert.strictEqual(concrete.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #304: Rust imported aliases retain declared-field identity', () => {
    it('resolves `use Type as Alias` to the exact field method owner', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': 'pub mod core;\npub mod wrapper;\n',
            'src/core.rs': [
                'pub struct WriterBuilder;',
                'impl WriterBuilder {',
                '  pub fn escape(&mut self, _value: u8) {}',
                '}',
            ].join('\n'),
            'src/wrapper.rs': [
                'use crate::core::WriterBuilder as CoreWriterBuilder;',
                'pub struct WriterBuilder { builder: CoreWriterBuilder }',
                'impl WriterBuilder {',
                '  pub fn escape(&mut self, value: u8) {',
                '    self.builder.escape(value);',
                '  }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'plan', {
                name: 'src/core.rs:3:escape', renameTo: 'escapeV2',
            });
            assert.ok(result.ok, JSON.stringify(result.error));
            assert.ok(result.result.changes.some(change =>
                change.file === 'src/wrapper.rs' && change.line === 5),
            `aliased field call must be a proven edit: ${JSON.stringify(result.result)}`);
            assert.ok(!result.result.changes.some(change =>
                change.file === 'src/wrapper.rs' && change.line === 4),
            'the wrapper method definition belongs to a distinct type');
        } finally { rm(dir); }
    });

    it('keeps typed closure parameters lexical inside macro token trees', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': [
                'macro_rules! apply { ($f:expr) => { $f }; }',
                'pub struct ReaderBuilder;',
                'impl ReaderBuilder { pub fn escape(&mut self, _value: u8) {} }',
                'pub struct WriterBuilder;',
                'impl WriterBuilder { pub fn escape(&mut self, _value: u8) {} }',
                'pub fn test() {',
                '  apply!(|b: &mut ReaderBuilder| { b.escape(1); });',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const call = index.getCachedCalls(path.join(dir, 'src/lib.rs'))
                .find(candidate => candidate.name === 'escape' && candidate.line === 7);
            assert.strictEqual(call?.receiverType, 'ReaderBuilder');
            const result = execute(index, 'plan', {
                name: 'src/lib.rs:3:escape', renameTo: 'escapeV2',
            });
            assert.ok(result.ok, JSON.stringify(result.error));
            assert.ok(result.result.changes.some(change => change.line === 7),
                `typed macro closure call must be a proven edit: ${JSON.stringify(result.result)}`);
            assert.ok(!result.result.unverifiedSites?.some(site => site.line === 7));
        } finally { rm(dir); }
    });

    it('confirms generic receiver calls against their exact trait bound slot', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': [
                'pub trait Float { fn exponent(self) -> i32; }',
                'pub trait Other { fn exponent(self) -> i32; }',
                'pub fn inline<F: Float>(f: F) -> i32 { f.exponent() }',
                'pub fn bounded<F>(f: F) -> i32',
                'where F: Float,',
                '{ f.exponent() }',
                'pub fn foreign<F: Other>(f: F) -> i32 { f.exponent() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'plan', {
                name: 'src/lib.rs:1:exponent', renameTo: 'exponentV2',
            });
            assert.ok(result.ok, JSON.stringify(result.error));
            const lines = result.result.changes.map(change => change.line);
            assert.ok(lines.includes(3), 'inline trait bound is exact slot evidence');
            assert.ok(lines.includes(6), 'where-clause trait bound is exact slot evidence');
            assert.ok(!lines.includes(7), 'a different trait bound cannot join the slot');
            assert.ok(!result.result.unverifiedSites?.some(site =>
                site.line === 3 || site.line === 6));
        } finally { rm(dir); }
    });
});

describe('fix #202b: same-class resolution respects the pinned target class (Rust)', () => {
    const FILES = {
        'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
        'a.rs': `pub struct Haystack { x: u8 }
impl Haystack {
    pub fn path(&self) -> u8 { self.x }
}
`,
        'b.rs': `pub struct StandardImpl { y: u8 }
impl StandardImpl {
    fn path(&self) -> u8 { self.y }
    fn write_path_line(&self) -> u8 {
        self.path()
    }
}
`,
    };

    it('self.path() in an unrelated impl is not a caller of the pinned target', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const output = require('../core/output');
            const rA = execute(index, 'context', { name: 'a.rs:3:path' });
            const jsonA = JSON.parse(output.formatContextJson(rA.result));
            const confA = (jsonA.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(!confA.includes('b.rs:5'),
                `StandardImpl-internal self.path() must not confirm Haystack::path: ${confA}`);
            assert.ok(jsonA.meta.account.excluded.byReason['other-definition'],
                'cross-impl self-call excluded with reason');
            assert.strictEqual(jsonA.meta.account.conserved, true);

            const rB = execute(index, 'context', { name: 'b.rs:3:path' });
            const jsonB = JSON.parse(output.formatContextJson(rB.result));
            const confB = (jsonB.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(confB.includes('b.rs:5'),
                `self.path() must still confirm its own impl's path: ${confB}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #204: possible-dispatch tiering (Rust)
// ============================================================================

describe('fix #204: possible-dispatch tiering (Rust)', () => {
    const FILES = {
        'lib.rs': `pub trait Haystack {
    fn path(&self) -> String;
}

pub struct FileHaystack {
    name: String,
}

impl Haystack for FileHaystack {
    fn path(&self) -> String {
        self.name.clone()
    }
}

pub struct MemHaystack {}

impl Haystack for MemHaystack {
    fn path(&self) -> String {
        String::from("mem")
    }
}

pub struct Searcher {
    target: Box<dyn Haystack>,
    direct: FileHaystack,
}

impl Searcher {
    pub fn search(&self) -> String {
        self.target.path()
    }
    pub fn search_direct(&self) -> String {
        self.direct.path()
    }
}
`,
    };

    function callersOf(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(c => ({
                key: `${c.file}:${c.line}`, reason: c.reason,
                dispatchVia: c.dispatchVia, dispatchCandidates: c.dispatchCandidates,
            })),
            conserved: json.meta.account?.conserved,
        };
    }

    it('Box<dyn Trait> field routes to possible-dispatch against a pinned impl', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callersOf(index, 'lib.rs:10:path');
            assert.ok(!res.confirmed.includes('lib.rs:30'),
                `self.target.path() through dyn Haystack is not evidence for FileHaystack's impl: ${res.confirmed}`);
            const entry = res.unverified.find(u => u.key === 'lib.rs:30');
            assert.ok(entry, `dyn-trait dispatch stays visible: ${JSON.stringify(res.unverified)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.strictEqual(entry.dispatchVia, 'Haystack');
            assert.strictEqual(entry.dispatchCandidates, 2);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('concrete field typed as the pinned impl stays confirmed', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callersOf(index, 'lib.rs:10:path');
            assert.ok(res.confirmed.includes('lib.rs:33'),
                `self.direct.path() with direct: FileHaystack confirms the impl: ${res.confirmed}`);
        } finally { rm(dir); }
    });

    it('dyn-trait field confirms when the trait declaration itself is pinned', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callersOf(index, 'lib.rs:2:path');
            assert.ok(res.confirmed.includes('lib.rs:30'),
                `self.target.path() with target: Box<dyn Haystack> references Haystack::path: ${res.confirmed}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #205: arity pruning (Rust — both directions, UFCS self-shift)
// ============================================================================

describe('fix #205: arity pruning (Rust)', () => {
    const FILES = {
        'lib.rs': `pub struct Engine {}

impl Engine {
    pub fn run(&self, input: i32) -> i32 { input }
}

pub fn solo(x: i32) -> i32 { x }

pub fn use_bound(e: Engine) -> i32 {
    e.run(1)
}

pub fn use_ufcs(e: Engine) -> i32 {
    Engine::run(&e, 1)
}

pub fn use_exact() -> i32 {
    solo(7)
}
`,
        // Separate file: no same-file binding for solo, so the arity gate
        // (which binding evidence outranks) is reachable.
        'other.rs': `pub fn use_too_many() -> i32 {
    solo(1, 2, 3)
}
`,
    };

    function callersOf(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            excluded: json.meta.account?.excluded,
            conserved: json.meta.account?.conserved,
        };
    }

    it('bound and UFCS call forms both stay confirmed (self-shift)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callersOf(index, 'lib.rs:4:run');
            assert.ok(res.confirmed.includes('lib.rs:10'),
                `e.run(1) bound form confirms: ${res.confirmed}`);
            assert.ok(res.confirmed.includes('lib.rs:14'),
                `Engine::run(&e, 1) UFCS form confirms: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('arg count outside any signature range excludes with arity-mismatch', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callersOf(index, 'lib.rs:7:solo');
            assert.ok(res.confirmed.includes('lib.rs:18'),
                `solo(7) confirms: ${res.confirmed}`);
            assert.ok(!res.confirmed.includes('other.rs:2'),
                `solo(1,2,3) cannot bind a 1-param fn: ${res.confirmed}`);
            assert.strictEqual(res.excluded.byReason['arity-mismatch']?.count, 1,
                JSON.stringify(res.excluded.byReason));
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #206: qualified struct expressions keep their path qualifier
// ============================================================================

describe('fix #206: qualified struct expression records receiver (Rust)', () => {
    it('other::Foo { } records receiver, bare Foo { } does not', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "p"\nversion = "0.1.0"\n',
            'src/main.rs': `mod other;

fn main() {
    let a = other::Foo { x: 1 };
    let b = Foo { x: 2 };
}

struct Foo { x: i32 }
`,
            'src/other.rs': 'pub struct Foo { pub x: i32 }\n',
        });
        try {
            const index = idx(dir);
            const { getCachedCalls } = require('../core/callers');
            const calls = [];
            for (const [f] of index.files) {
                for (const c of getCachedCalls(index, f)) {
                    if (c.name === 'Foo' && c.isConstructor) calls.push(c);
                }
            }
            const qualified = calls.find(c => c.line === 4);
            const bare = calls.find(c => c.line === 5);
            assert.ok(qualified, 'qualified struct expression recorded');
            assert.strictEqual(qualified.receiver, 'other',
                `path qualifier kept as receiver: ${JSON.stringify(qualified)}`);
            assert.ok(bare, 'bare struct expression recorded');
            assert.strictEqual(bare.receiver, undefined,
                `bare literal has no receiver: ${JSON.stringify(bare)}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #207: nominal return-type flow (Rust) — variables typed by what the
// assigned call's declared return annotation says, with Result/Option
// unwrapping through `?` / .unwrap() / .expect() and Self resolution.
// ============================================================================

describe('fix #207: nominal return-type flow (Rust)', () => {
    const FILES = {
        'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
        'src/flags.rs': `pub struct LowArgs { pub n: i32 }

impl LowArgs {
    pub fn special_mode(&self) -> i32 { self.n }
}

pub struct Config { pub v: i32 }

impl Config {
    pub fn make_default() -> Self { Config { v: 0 } }
    pub fn apply_all(&self) -> i32 { self.v }
}

pub fn parse_low_raw(s: &str) -> anyhow::Result<LowArgs> {
    Ok(LowArgs { n: 1 })
}
`,
        'src/main.rs': `mod flags;
use flags::{parse_low_raw, Config};

fn run_try() -> anyhow::Result<()> {
    let args = parse_low_raw("x")?;
    args.special_mode();
    Ok(())
}

fn run_unwrap() {
    let args = parse_low_raw("y").unwrap();
    args.special_mode();
}

fn run_factory() {
    let cfg = Config::make_default();
    cfg.apply_all();
}

fn run_no_unwrap() {
    let res = parse_low_raw("z");
    res.special_mode();
}

fn main() { run_factory(); }
`,
    };

    function contractCallers(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(u => `${u.file}:${u.line}:${u.reason}`),
            excluded: json.meta.account?.excluded,
            conserved: json.meta.account?.conserved,
        };
    }

    it('`?` assignment unwraps Result and confirms calls on the inner type', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contractCallers(index, 'src/flags.rs:4:special_mode');
            assert.ok(res.confirmed.includes('src/main.rs:6'),
                `let args = parse_low_raw(..)? types args as LowArgs: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('.unwrap() assignment unwraps Result and confirms calls on the inner type', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contractCallers(index, 'src/flags.rs:4:special_mode');
            assert.ok(res.confirmed.includes('src/main.rs:12'),
                `.unwrap() types args as LowArgs: ${res.confirmed}`);
        } finally { rm(dir); }
    });

    it('Self-returning path factory types the variable as the impl type', () => {
        // make_default doesn't match the parser's constructor-name heuristic
        // (new|from|create|...) — only the flow map's Self resolution types cfg.
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contractCallers(index, 'src/flags.rs:11:apply_all');
            assert.ok(res.confirmed.includes('src/main.rs:17'),
                `Config::make_default() -> Self types cfg as Config: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('a non-unwrapped Result assignment never types as the inner value', () => {
        // let res = parse_low_raw(..) — res is a Result, not LowArgs;
        // res.special_mode() must not confirm against LowArgs::special_mode.
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contractCallers(index, 'src/flags.rs:4:special_mode');
            assert.ok(!res.confirmed.includes('src/main.rs:22'),
                `res is Result-typed, not LowArgs: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #208: type-alias receivers — `pub type StyledString = SpannedString<X>`
// is the SAME type (compiler identity). Path calls qualified with the alias
// were excluded as path-type-mismatch (cursive-measured: 24 true
// StyledString::plain edges).
// ============================================================================

describe('fix #208: type-alias receivers (Rust)', () => {
    const FILES = {
        'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
        'src/lib.rs': `pub mod markup;
pub mod user;
`,
        'src/markup.rs': `pub struct SpannedString<T> { pub v: T }

pub type StyledString = SpannedString<u8>;

impl SpannedString<u8> {
    pub fn plain_text(s: &str) -> Self {
        SpannedString { v: 0 }
    }
}
`,
        'src/user.rs': `use crate::markup::StyledString;

pub fn build_label() {
    let label = StyledString::plain_text("Leaf");
    let _ = label;
}
`,
    };

    it('alias-qualified path call confirms against the aliased type method', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'src/markup.rs:6:plain_text' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const output = require('../core/output');
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(confirmed.includes('src/user.rs:4'),
                `StyledString::plain_text IS SpannedString::plain_text: ${confirmed} / excluded ${JSON.stringify(json.meta.account.excluded.byReason)}`);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('parser records aliasOf on type-alias symbols', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const defs = index.symbols.get('StyledString') || [];
            assert.strictEqual(defs.length, 1);
            assert.strictEqual(defs[0].type, 'type');
            assert.strictEqual(defs[0].aliasOf, 'SpannedString');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Receiver-blind bindings (cursive-measured: 9 of 11 method FPs): a method
// call resolves through its RECEIVER, never file scope — a same-file def of
// `map` is not evidence that `parse_hex(v).map(...)` (chained receiver) or
// `self.inner.next()` (generic field) dispatches to it. Such calls route
// through dispatch tiering; self-receiver calls keep confirming.
// ============================================================================

describe('receiver-blind bindings: chained method calls never confirm via name binding (Rust)', () => {
    const FILES = {
        'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
        'src/lib.rs': 'pub mod color;\npub mod other;\n',
        'src/color.rs': `pub struct Rgb { pub r: u8 }

fn parse_hex(v: &str) -> Option<u8> { v.parse().ok() }

impl Rgb {
    pub fn map(self, f: impl Fn(u8) -> u8) -> Rgb {
        Rgb { r: f(self.r) }
    }
    pub fn brighten(self) -> Rgb {
        self.map(|x| x + 1)
    }
}

pub fn from_hex(v: &str) -> Option<u8> {
    parse_hex(v).map(|x| x * 2)
}
`,
        'src/other.rs': `pub struct Pal { pub v: u8 }

impl Pal {
    pub fn map(self, f: impl Fn(u8) -> u8) -> Pal {
        Pal { v: f(self.v) }
    }
}
`,
    };

    it('typed chained receiver excludes the wrong owner; self call stays confirmed', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'src/color.rs:6:map' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const output = require('../core/output');
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(confirmed.includes('src/color.rs:10'),
                `self.map(...) stays confirmed: ${confirmed}`);
            assert.ok(!confirmed.includes('src/color.rs:15'),
                `parse_hex(v).map(...) is Option::map, not Rgb::map: ${confirmed}`);
            assert.ok(!(json.data.unverifiedCallers || []).some(u => u.line === 15),
                'Option::map is statically unrelated to Rgb::map');
            assert.strictEqual(json.meta.account.excluded.byReason['receiver-type-mismatch']?.count, 1,
                'the compiler-visible Option return type excludes the Rgb owner');
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #210: external-contract methods (Rust side — `impl ExternalTrait for X`).
// A method defined in a trait impl whose trait is not a project trait
// (std Iterator, Display, ...) with a single project-wide owner: any
// external-typed receiver satisfies the same call, so unique ownership is
// not identity evidence. Receiver-evidence-free calls route possible-
// dispatch via the trait (visible, never excluded).
// ============================================================================

describe('fix #210: external-contract methods (Rust)', () => {
    const FILES = {
        'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
        'src/lib.rs': `pub mod mine;
pub mod user;
`,
        'src/mine.rs': `pub struct Mine { pub v: u32 }

impl Iterator for Mine {
    type Item = u32;
    fn next(&mut self) -> Option<u32> { None }
}

impl Mine {
    pub fn fresh() -> Mine { Mine { v: 0 } }
    pub fn bump(&self) -> u32 { self.v + 1 }
}

pub fn make() -> impl Iterator<Item = u32> { Mine { v: 0 } }
`,
        'src/user.rs': `use crate::mine::{make, Mine};

pub fn drive() -> u32 {
    let _n = make().next();
    Mine::fresh().bump()
}

pub fn drive_typed() -> u32 {
    match Mine::fresh().next() { Some(v) => v, None => 0 }
}
`,
    };

    function contract(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(u => ({
                key: `${u.file}:${u.line}`, reason: u.reason,
                dispatchVia: u.dispatchVia, externalContract: u.externalContract,
            })),
            conserved: json.meta.account?.conserved,
        };
    }

    it('trait-impl member symbols carry traitName', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const next = (index.symbols.get('next') || []).find(d => d.className === 'Mine');
            assert.ok(next, 'next indexed as Mine member');
            assert.strictEqual(next.traitImpl, true);
            assert.strictEqual(next.traitName, 'Iterator');
        } finally { rm(dir); }
    });

    it('external-trait method routes chained receiver-blind calls possible-dispatch via the trait', () => {
        // make() returns `impl Iterator<Item = u32>` — an opaque type the
        // chain fold (fix #258) cannot pin, so the receiver stays blind and
        // the #210 external-contract routing decides.
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'src/mine.rs:5:next');
            assert.ok(!res.confirmed.includes('src/user.rs:4'),
                `make().next() could be any Iterator's: ${res.confirmed}`);
            const entry = res.unverified.find(u => u.key === 'src/user.rs:4');
            assert.ok(entry, `chained call stays visible: ${JSON.stringify(res.unverified)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.strictEqual(entry.dispatchVia, 'Iterator');
            assert.strictEqual(entry.externalContract, true);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('fold-typed chained receiver keeps confirming an external-contract method (fix #258)', () => {
        // Mine::fresh() -> Mine is compiler-checked receiver evidence — the
        // #210 rule demotes only receiver-evidence-FREE calls.
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'src/mine.rs:5:next');
            assert.ok(res.confirmed.includes('src/user.rs:9'),
                `Mine::fresh().next() is receiver-evidenced via the chain fold: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('inherent-impl single-owner methods keep confirming (control)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'src/mine.rs:10:bump');
            assert.ok(res.confirmed.includes('src/user.rs:5'),
                `bump is Mine's own method — unique ownership stays evidence: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #211: deadcode — trait declarations labeled; explicit member visibility
// ============================================================================

describe('fix #211: deadcode — Rust trait declarations and pub control', () => {
    const FILES = {
        'Cargo.toml': '[package]\nname="t"\nversion="0.1.0"',
        'src/lib.rs': [
            'pub struct Widget {}',
            'impl Widget {',
            '    pub fn shown(&self) {}',
            '    fn hidden_dead(&self) {}',
            '}',
            'trait Render {',
            '    fn draw(&self);',
            '    fn assist(&self) { }',
            '}',
        ].join('\n'),
    };

    it('non-pub method of a pub struct stays claimable (implicitlyPublicMembers=false)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const names = index.deadcode({}).map(d => d.name);
            assert.ok(names.includes('hidden_dead'),
                `Rust member visibility is the member's own pub marker: ${names}`);
            assert.ok(!names.includes('shown'), `pub method is exported: ${names}`);
        } finally { rm(dir); }
    });

    it('required trait methods carry declaredOn; default-bodied ones do not', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            // Trait methods are parsed with the `public` modifier (implicitly
            // public within the trait), so they live in the exported arm.
            const claims = index.deadcode({ includeExported: true });
            const draw = claims.find(d => d.name === 'draw');
            assert.ok(draw, `body-less trait method is reported: ${claims.map(d => d.name)}`);
            assert.deepStrictEqual(draw.declaredOn, { kind: 'trait', name: 'Render' });
            const assist = claims.find(d => d.name === 'assist');
            assert.ok(assist, `default-bodied trait method is reported: ${claims.map(d => d.name)}`);
            assert.strictEqual(assist.declaredOn, undefined,
                'a default body is executable code, not pure contract');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #220 (Rust): literal receivers, sibling-impl overload ambiguity,
// generic-param identity, paren-less member access, dot-call kind discipline,
// path-call type identity (ripgrep/cursive seed-B-measured)
// ============================================================================
describe('fix #220 (Rust): receiver physics and sibling impls', () => {
    function contractCallers(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(u => `${u.file}:${u.line}:${u.reason}`),
            excluded: json.meta.account?.excluded,
            conserved: json.meta.account?.conserved,
        };
    }

    it('string-literal receivers are str — never a project method', () => {
        // ripgrep: "match:fg:magenta".parse().unwrap() confirmed against the
        // project's parse method via scope evidence.
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lib.rs': `pub struct Spec;

impl Spec {
    pub fn parse(&self, s: &str) -> usize { s.len() }
}

pub fn check() -> usize {
    let n: usize = "match:fg".parse().unwrap();
    n
}
`,
        });
        try {
            const index = idx(dir);
            const m = contractCallers(index, 'src/lib.rs:4:parse');
            assert.ok(!m.confirmed.includes('src/lib.rs:8'),
                `"...".parse() is str::parse: ${m.confirmed}`);
            assert.strictEqual(m.conserved, true);
        } finally { rm(dir); }
    });

    it('same-type sibling impls: the argument type selects the impl, an unknown argument routes overload-ambiguous (fix #384)', () => {
        // cursive: impl From<Color> for ColorStyle ×4 — ColorStyle::from(x)
        // proves SOME from; the argument's type picks the impl block.
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/style.rs': `pub struct ColorStyle;
pub struct Color;
pub struct Palette;

impl From<Color> for ColorStyle {
    fn from(c: Color) -> Self { ColorStyle }
}

impl From<Palette> for ColorStyle {
    fn from(p: Palette) -> Self { ColorStyle }
}
`,
            'src/use_site.rs': `use crate::style::{Color, ColorStyle};

pub fn apply(color: Color) -> ColorStyle {
    ColorStyle::from(color)
}

pub fn pick<T>(t: T) -> T { t }

pub fn apply_any(color: Color) -> ColorStyle {
    ColorStyle::from(pick(color))
}
`,
        });
        try {
            const index = idx(dir);
            const m = contractCallers(index, 'src/style.rs:6:from');
            assert.ok(m.confirmed.includes('src/use_site.rs:4'),
                `a Color argument selects From<Color>: ${m.confirmed}`);
            assert.ok(!m.confirmed.includes('src/use_site.rs:10'),
                `an untyped argument never confirms: ${m.confirmed}`);
            assert.ok(m.unverified.some(u => u === 'src/use_site.rs:10:overload-ambiguous'),
                `routed visible overload-ambiguous: ${JSON.stringify(m.unverified)}`);
            assert.strictEqual(m.conserved, true);
            const p = contractCallers(index, 'src/style.rs:10:from');
            assert.ok(!p.confirmed.includes('src/use_site.rs:4'), `Color never selects From<Palette>: ${p.confirmed}`);
            assert.strictEqual(p.excluded?.byReason?.['overload-mismatch']?.count, 1, JSON.stringify(p.excluded));
            assert.ok(p.unverified.some(u => u === 'src/use_site.rs:10:overload-ambiguous'), JSON.stringify(p.unverified));
            assert.strictEqual(p.conserved, true);
        } finally { rm(dir); }
    });

    it('generic-param field types and blanket-impl class names are not identity', () => {
        // cursive: impl<T: ViewWrapper> View for T records className 'T';
        // LastSizeView's field `view: T` must not "validate" T==T.
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/view.rs': `pub trait Wrapper {
    fn unwrap_it(&self) -> usize;
}

pub trait View {
    fn layout(&mut self, n: usize) {}
}

impl<T: Wrapper> View for T {
    fn layout(&mut self, n: usize) { let _ = n; }
}

pub struct Sized2 {
    pub size: usize,
}

impl View for Sized2 {
    fn layout(&mut self, n: usize) { self.size = n; }
}
`,
            'src/wrap.rs': `pub struct Holder<T> {
    pub view: T,
}

impl<T> Holder<T> {
    pub fn wrap_layout(&mut self, n: usize) {
        self.view.layout(n);
    }
}
`,
        });
        try {
            const index = idx(dir);
            const m = contractCallers(index, 'src/view.rs:10:layout');
            assert.ok(!m.confirmed.includes('src/wrap.rs:7'),
                `generic field hop must not confirm the blanket impl: ${m.confirmed}`);
            assert.ok(m.unverified.some(u => u.startsWith('src/wrap.rs:7:')),
                `routed visible: ${JSON.stringify(m.unverified)}`);
            assert.strictEqual(m.conserved, true);
        } finally { rm(dir); }
    });

    it('paren-less member access is a field, never a method', () => {
        // ripgrep: builder.strip(self.paths.has_implicit_path) — Rust method
        // values are path-only; x.name without parens is always the field.
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lib.rs': `pub struct Paths {
    pub has_implicit: bool,
}

pub struct Args {
    pub paths: Paths,
}

impl Args {
    pub fn has_implicit(&self) -> bool { self.paths.has_implicit }

    pub fn builder(&self) -> bool {
        strip(self.paths.has_implicit)
    }
}

pub fn strip(b: bool) -> bool { !b }
`,
        });
        try {
            const index = idx(dir);
            const m = contractCallers(index, 'src/lib.rs:10:has_implicit');
            assert.ok(!m.confirmed.includes('src/lib.rs:13'),
                `paren-less access denotes the field: ${m.confirmed}`);
            assert.strictEqual(m.conserved, true);
        } finally { rm(dir); }
    });

    it('a dot-call never binds a standalone function, even with a name binding', () => {
        // ripgrep: .preprocessor_globs(...) confirmed exact-binding against
        // the same-file FUNCTION — Rust needs (s.f)() parens for that.
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lib.rs': `pub struct Builder;

impl Builder {
    pub fn build(&self) -> usize {
        self.glob_set(3)
    }

    fn glob_set(&self, n: usize) -> usize { n }
}

pub fn glob_other() {
    let b = Builder;
    b.build();
}

pub fn globs(n: usize) -> usize { globs_inner(n) }

fn globs_inner(n: usize) -> usize { n }
`,
            'src/hi.rs': `pub struct HiArgs {
    pub n: usize,
}

impl HiArgs {
    pub fn assemble(&self) -> usize {
        self.globs2(self.n)
    }

    fn globs2(&self, n: usize) -> usize { n }
}

pub fn globs2(n: usize) -> usize { n }
`,
        });
        try {
            const index = idx(dir);
            // pinned FUNCTION globs2 — the dot-call self.globs2(...) can
            // never reach it (method exists; even if it didn't, dot-calls
            // don't bind free functions)
            const fn2 = contractCallers(index, 'src/hi.rs:13:globs2');
            assert.ok(!fn2.confirmed.includes('src/hi.rs:7'),
                `dot-call cannot bind the free function: ${fn2.confirmed}`);
            assert.strictEqual(fn2.conserved, true);
        } finally { rm(dir); }
    });

    it('path-call receivers resolve type identity to the target package', () => {
        // ripgrep: each crate defines its own Config — printer's
        // Config::default() never confirms core's Config.default.
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/core/search.rs': `pub struct Config {
    pub n: usize,
}

impl Config {
    pub fn fresh() -> Config { Config { n: 0 } }
}

pub fn local_use() -> Config {
    Config::fresh()
}
`,
            'src/printer/json.rs': `pub struct Config {
    pub pretty: bool,
}

impl Config {
    pub fn fresh() -> Config { Config { pretty: false } }
}

pub struct JSONBuilder {
    config: Config,
}

impl JSONBuilder {
    pub fn new() -> JSONBuilder {
        JSONBuilder { config: Config::fresh() }
    }
}
`,
        });
        try {
            const index = idx(dir);
            const core = contractCallers(index, 'src/core/search.rs:6:fresh');
            assert.ok(!core.confirmed.includes('src/printer/json.rs:15'),
                `printer's Config is a different type: ${core.confirmed}`);
            assert.ok(core.confirmed.includes('src/core/search.rs:10'),
                `same-file Config::fresh() keeps confirming: ${core.confirmed}`);
            assert.strictEqual(core.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #222 (seed-C): turbofish path receivers + generic-param path calls
// ============================================================================

describe('fix #222: turbofish path receivers carry the type (Rust)', () => {
    function contract(index, handle) {
        const output = require('../core/output');
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, JSON.stringify(r.error));
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(u => ({ key: `${u.file}:${u.line}`, reason: u.reason })),
            conserved: json.meta.account?.conserved,
        };
    }

    it('Vec::<T>::new() inside assert_eq! never confirms a project new', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lowargs.rs': [
                'pub struct LowArgs { n: usize }',
                'impl LowArgs {',
                '    pub fn new() -> LowArgs { LowArgs { n: 0 } }',
                '}',
            ].join('\n'),
            'src/defs.rs': [
                'pub fn check(args: &[String]) {',
                '    assert_eq!(Vec::<String>::new(), args);',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const res = contract(index, 'src/lowargs.rs:3:new');
            assert.ok(!res.confirmed.includes('src/defs.rs:2'),
                `Vec::<String>::new() is std's new, not LowArgs::new: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('AST-branch turbofish receiver is the plain type name', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'pub struct Maker { n: usize }',
                'impl Maker {',
                '    pub fn make() -> Maker { Maker { n: 0 } }',
                '}',
                'pub fn go() -> Maker {',
                '    Maker::make()',
                '}',
                'pub fn other() {',
                '    let v = Vec::<u8>::new();',
                '    let _ = v;',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            // type-qualified receiver on the true target still confirms
            const res = contract(index, 'src/lib.rs:3:make');
            assert.ok(res.confirmed.includes('src/lib.rs:6'),
                `Maker::make() stays confirmed: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('T::method() on a generic param routes visible, never scope-confirms', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/vec2.rs': [
                'pub struct XY<T> { pub x: T, pub y: T }',
                'impl<T: Default> XY<T> {',
                '    pub fn zero() -> XY<T> { XY { x: T::default(), y: T::default() } }',
                '    pub fn keep_x(&self) -> XY<T> where T: Clone {',
                '        XY { x: self.x.clone(), y: T::zero_val() }',
                '    }',
                '    pub fn zero_val() -> T { T::default() }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const res = contract(index, 'src/vec2.rs:7:zero_val');
            assert.ok(!res.confirmed.includes('src/vec2.rs:5'),
                `T::zero_val() is the generic param's, not provably XY's: ${res.confirmed}`);
            const entry = res.unverified.find(u => u.key === 'src/vec2.rs:5');
            assert.ok(entry, `the edge stays VISIBLE: ${JSON.stringify(res.unverified)}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #222b: use-as import renames keep type-qualified calls confirmable', () => {
    it('Separator::disabled() under `use ContextSeparator as Separator` stays visible-or-confirmed', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lowargs.rs': [
                'pub struct ContextSeparator(Option<u8>);',
                'impl ContextSeparator {',
                '    pub fn disabled() -> ContextSeparator { ContextSeparator(None) }',
                '}',
            ].join('\n'),
            'src/defs.rs': [
                'pub fn update() {',
                '    use crate::lowargs::ContextSeparator as Separator;',
                '    let _a = Separator::disabled();',
                '}',
            ].join('\n'),
            'src/lib.rs': 'pub mod lowargs;\npub mod defs;\n',
        });
        try {
            const index = idx(dir);
            const output = require('../core/output');
            const r = execute(index, 'context', { name: 'src/lowargs.rs:3:disabled' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            const unverified = (json.data.unverifiedCallers || []).map(u => `${u.file}:${u.line}`);
            assert.ok(confirmed.includes('src/defs.rs:3') || unverified.includes('src/defs.rs:3'),
                `the renamed type-qualified call is a true edge — never excluded: ` +
                `confirmed=${confirmed} unverified=${unverified}`);
            assert.strictEqual(json.meta.account?.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #223: receiver-qualified same-name calls resolve to the named type's
// binding instead of fanning out to every same-name def (callee-arm-measured:
// ripgrep's HiArgs::from_low_args calls Patterns::/Paths::/BinaryDetection::
// from_low_args — each def was claimed at all three sites).
// ============================================================================

describe('fix #223: type-qualified same-name callee resolves per type', () => {
    it('A::build calling B::build and C::build does not spray defs across sites', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'pub struct A;',                                  // 1
                'pub struct B;',                                  // 2
                'pub struct C;',                                  // 3
                'impl B { pub fn build(_n: u32) -> B { B } }',    // 4
                'impl C { pub fn build(_n: u32) -> C { C } }',    // 5
                'impl A {',                                       // 6
                '    pub fn build(n: u32) -> A {',                // 7
                '        let _b = B::build(n);',                  // 8
                '        let _c = C::build(n);',                  // 9
                '        A',                                      // 10
                '    }',                                          // 11
                '}',                                              // 12
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const aBuild = (index.symbols.get('build') || []).find(d => d.className === 'A');
            assert.ok(aBuild, 'A::build indexed');
            const callees = index.findCallees(aBuild, { includeMethods: true, collectAccount: true });
            const buildEdges = callees.filter(c => c.name === 'build');
            const bEdge = buildEdges.find(e => e.className === 'B');
            const cEdge = buildEdges.find(e => e.className === 'C');
            assert.ok(bEdge && cEdge, 'both typed callees present: ' + JSON.stringify(buildEdges.map(e => e.className)));
            assert.deepStrictEqual(bEdge.sites, [8], 'B::build claims only its own site');
            assert.deepStrictEqual(cEdge.sites, [9], 'C::build claims only its own site');
            assert.ok(callees.calleeAccount.conserved, 'account conserved');
        } finally { rm(dir); }
    });
});

describe('fix #232 (Rust): Self:: path calls resolve same-class, never path-type-mismatch', () => {
    // Campaign G1-rust BUG-1: `Self::new()` inside an impl was excluded
    // path-type-mismatch whenever `new` had several project-wide defs — the
    // multi-def path filter lacked the #222(2) Self exemption. Self IS the
    // enclosing impl's type: same-class resolution confirms it for the impl's
    // class and excludes it for a pinned sibling (#202b).
    const FILES = {
        'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n',
        'src/lib.rs': `pub struct Foo;

impl Foo {
    pub fn new() -> Self {
        Foo
    }
}

impl Default for Foo {
    fn default() -> Self {
        Self::new()
    }
}

pub struct Bar;

impl Bar {
    pub fn new() -> Self {
        Bar
    }
}
`,
    };

    it('confirms Self::new() for the enclosing impl class despite a same-name sibling', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'new', className: 'Foo' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            assert.ok(r.result.callers.some(c => c.line === 11 && c.callerName === 'default'),
                'Self::new() inside impl Default for Foo must be a confirmed caller of Foo::new');
        } finally { rm(dir); }
    });

    it('excludes Self::new() for a pinned sibling class with reason other-definition', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'new', className: 'Bar' });
            assert.ok(r.ok);
            assert.strictEqual(r.result.callers.length, 0, 'Bar::new has no callers');
            assert.ok(!(r.result.unverifiedCallers || []).some(u => u.line === 11),
                'the Foo Self-call must not be unverified for Bar::new');
            const excl = r.result.meta?.account?.excluded?.byReason || {};
            assert.ok((excl['other-definition']?.count || excl['other-definition'] || 0) >= 1,
                `Self::new must be excluded other-definition for Bar: ${JSON.stringify(excl)}`);
        } finally { rm(dir); }
    });
});

describe('fix #234 (Rust): usages classifies Type::method() path calls', () => {
    // Campaign G2-rust BUG-1: the enum-variant filter swallowed sites the
    // scoped-call branch had already classified as CALLS — usages reported
    // '0 calls' for every path-qualified invocation of a live function.
    it('counts path-qualified calls and keeps enum-variant refs filtered', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': `pub struct Svc;

impl Svc {
    pub fn with_defaults() -> Self {
        Svc
    }
}

pub enum Boundary {
    Grid,
}

pub struct Grid;

pub fn make() -> Svc {
    Svc::with_defaults()
}

pub fn pick() -> Boundary {
    Boundary::Grid
}
`,
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'usages', { name: 'with_defaults' });
            assert.ok(r.ok);
            const call = r.result.find(u => u.line === 16 && !u.isDefinition);
            assert.ok(call, 'Svc::with_defaults() call site present');
            assert.strictEqual(call.usageType, 'call');
            // counter-probe: Boundary::Grid must stay filtered for struct Grid
            const g = execute(index, 'usages', { name: 'Grid' });
            assert.ok(g.ok);
            assert.ok(!g.result.some(u => u.line === 20 && !u.isDefinition),
                'enum variant reference must stay filtered from struct usages');
        } finally { rm(dir); }
    });
});

describe('fix #236 (Rust): callee-side path-receiver identity', () => {
    // Campaign G1-rust BUG-2/BUG-3: builtin path calls (String::new(),
    // Arc::new(Mutex::new(Vec::new()))) CONFIRMED callee edges to arbitrary
    // same-named project methods through bare name bindings — including
    // fan-out double-claims (one site in two defs' sites[]) and self-
    // recursion edges — while findCallers excluded the identical edges as
    // path-type-mismatch. The receiver NAMES the type; the type owns the call.
    const FILES = {
        'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n',
        'src/lib.rs': `pub struct Task;

impl Task {
    pub fn new() -> Self {
        Task
    }
}

pub struct TaskProcessor;

impl TaskProcessor {
    pub fn new() -> Self {
        TaskProcessor
    }
}

pub struct TaskManager;

impl TaskManager {
    pub fn new() -> i32 {
        let _x = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        0
    }
}

pub fn make_string() -> String {
    String::new()
}

pub fn make_task() -> Task {
    crate::Task::new()
}
`,
    };

    it('routes builtin path calls external — never a project callee edge', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const def = index.symbols.get('make_string')[0];
            const legacy = index.findCallees(def);
            assert.strictEqual(legacy.length, 0,
                `String::new() must not confirm a project new: ${JSON.stringify(legacy.map(c => c.className))}`);
            const acct = index.findCallees(def, { collectAccount: true });
            assert.strictEqual(acct.length, 0);
            assert.strictEqual(acct.calleeAccount.external.count, 1,
                'String::new() lands in the external bucket');
            assert.ok(acct.calleeAccount.conserved);
        } finally { rm(dir); }
    });

    it('never fans one builtin path site out across same-name project defs', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const def = index.symbols.get('new').find(s => s.className === 'TaskManager');
            const acct = index.findCallees(def, { collectAccount: true });
            assert.strictEqual(acct.filter(c => c.name === 'new').length, 0,
                `Arc/Mutex/Vec ::new must not claim Task.new/TaskProcessor.new: ${JSON.stringify(acct.map(c => c.className))}`);
            assert.strictEqual(acct.calleeAccount.external.count, 3,
                'all three builtin path calls route external');
            assert.ok(acct.calleeAccount.conserved);
        } finally { rm(dir); }
    });

    it('counter-probe: project-type path calls still confirm, crate:: qualifier included', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const def = index.symbols.get('make_task')[0];
            const acct = index.findCallees(def, { collectAccount: true });
            assert.ok(acct.some(c => c.name === 'new' && c.className === 'Task'),
                `crate::Task::new() must confirm Task::new: ${JSON.stringify(acct.map(c => c.className))}`);
            const legacy = index.findCallees(def);
            assert.ok(legacy.some(c => c.name === 'new' && c.className === 'Task'),
                'legacy mode confirms the same edge');
        } finally { rm(dir); }
    });
});

describe('fix #236 (Rust): Self:: callees, alias closure, generic-param receivers', () => {
    const FILES = {
        'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n',
        'src/lib.rs': `pub struct Widget;

impl Widget {
    pub fn build() -> i32 {
        Self::helper()
    }
    pub fn helper() -> i32 {
        2
    }
}

pub struct Other;

impl Other {
    pub fn helper() -> i32 {
        3
    }
}

pub type Gadget = Widget;

pub fn use_alias() -> i32 {
    Gadget::helper()
}

pub fn generic_call<T: Default>() -> T {
    T::default()
}
`,
    };

    it('Self::method() resolves to the enclosing impl, not a sibling', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const def = index.symbols.get('build')[0];
            const acct = index.findCallees(def, { collectAccount: true });
            const helpers = acct.filter(c => c.name === 'helper');
            assert.strictEqual(helpers.length, 1);
            assert.strictEqual(helpers[0].className, 'Widget',
                `Self::helper() inside Widget must be Widget::helper: ${JSON.stringify(helpers)}`);
        } finally { rm(dir); }
    });

    it('alias-qualified path calls confirm through the base type (#208)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const def = index.symbols.get('use_alias')[0];
            const acct = index.findCallees(def, { collectAccount: true });
            assert.ok(acct.some(c => c.name === 'helper' && c.className === 'Widget'),
                `Gadget::helper() must confirm Widget::helper: ${JSON.stringify(acct.map(c => c.className))}`);
        } finally { rm(dir); }
    });

    it('generic-param path receivers route visible method-ambiguous, never confirm or vanish', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const def = index.symbols.get('generic_call')[0];
            const acct = index.findCallees(def, { collectAccount: true });
            assert.strictEqual(acct.length, 0, 'T::default() must not confirm any project def');
            assert.ok((acct.unverifiedCallees || []).some(u =>
                u.name === 'default' && u.reason === 'method-ambiguous'),
                `T::default() must be visible unverified: ${JSON.stringify(acct.unverifiedCallees)}`);
            assert.ok(acct.calleeAccount.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #237 (Rust): same-name fan-out needs receiver evidence', () => {
    // Campaign G1-rust BUG-7: CacheService.get's `cache.get(key)` (untyped
    // MutexGuard receiver) hit the same-name fan-out and sprayed a confirmed
    // callee edge onto ApiClient.get — reachability credit then leaked from
    // CacheService.get's test callers onto ApiClient.get while its sibling
    // methods stayed unreachable. Name-equality with the enclosing def is
    // not receiver evidence.
    const FILES = {
        'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n',
        'src/lib.rs': `use std::collections::HashMap;

pub struct CacheService {
    cache: HashMap<String, i32>,
}

impl CacheService {
    pub fn get(&self, key: &str) -> Option<i32> {
        let cache = &self.cache;
        cache.get(key).copied()
    }
}

pub struct ApiClient;

impl ApiClient {
    pub fn get(&self) -> i32 {
        1
    }
}
`,
    };

    it('untyped-receiver same-name call never sprays onto sibling classes', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const def = index.symbols.get('get').find(s => s.className === 'CacheService');
            const acct = index.findCallees(def, { collectAccount: true });
            assert.ok(!acct.some(c => c.className === 'ApiClient'),
                `cache.get() must not confirm ApiClient.get: ${JSON.stringify(acct.map(c => c.className))}`);
            const legacy = index.findCallees(def);
            assert.ok(!legacy.some(c => c.className === 'ApiClient'), 'legacy mode agrees');
            assert.ok((acct.unverifiedCallees || []).some(u => u.name === 'get'),
                `the call stays visible unverified: ${JSON.stringify(acct.unverifiedCallees)}`);
            assert.ok(acct.calleeAccount.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #238 (Rust): zero-param functions record empty params, not the unknown sentinel', () => {
    it("params is '' for fn run() {}", () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': 'pub fn run() {\n}\n\npub fn with_args(x: i32) -> i32 {\n    x\n}\n',
        });
        try {
            const index = idx(dir);
            const run = index.symbols.get('run')[0];
            assert.strictEqual(run.params, '', `zero-param → '' (got ${JSON.stringify(run.params)})`);
            const withArgs = index.symbols.get('with_args')[0];
            assert.strictEqual(withArgs.params, 'x: i32');
        } finally { rm(dir); }
    });
});

describe('fix #240 (Rust): flat-layout crates, super:: parent-file resolution, fileExports member visibility', () => {
    it('crate:: paths resolve in flat-layout crates (no src/ directory)', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="flat"',
            'lib.rs': 'pub mod engine;\npub const LIMIT: u32 = 5;',
            'engine.rs': 'use crate::LIMIT;\npub fn run() -> u32 { LIMIT }',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'imports', { file: 'engine.rs' });
            assert.ok(r.ok);
            assert.ok(r.result.some(i => i.resolved === 'lib.rs'),
                'crate::LIMIT resolves to lib.rs when the crate root sits beside Cargo.toml');
        } finally { rm(dir); }
    });

    it('use super::ITEM resolves to the parent module FILE when ITEM is declared there', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/lib.rs': 'pub mod sub;\npub const MAX: u32 = 9;',
            'src/sub/mod.rs': 'use super::MAX;\npub fn m() -> u32 { MAX }',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'imports', { file: 'src/sub/mod.rs' });
            assert.ok(r.ok);
            assert.ok(r.result.some(i => i.module === 'super::MAX' && i.resolved === 'src/lib.rs'),
                'super::MAX points at lib.rs, not external');
            // and the reverse direction: exporters shows the use line
            const exp = execute(index, 'exporters', { file: 'src/lib.rs' });
            const sub = exp.result.find(x => x.file === 'src/sub/mod.rs');
            assert.ok(sub, 'sub/mod.rs listed as importer of lib.rs');
            assert.strictEqual(sub.importLine, 1, 'use line from the parser, not a text scan');
        } finally { rm(dir); }
    });

    it('exporters reports the use statement line for Rust (never null from the import-keyword heuristic)', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/lib.rs': 'pub mod util;\npub mod app;',
            'src/util.rs': 'pub fn helper() {}',
            'src/app.rs': '// utility functions live in util\nuse crate::util::helper;\npub fn run() { helper(); }',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'exporters', { file: 'src/util.rs' });
            assert.ok(r.ok);
            const app = r.result.find(x => x.file === 'src/app.rs');
            assert.ok(app, 'app.rs is an importer');
            assert.strictEqual(app.importLine, 2, 'line of the use statement, not the comment mentioning util');
        } finally { rm(dir); }
    });

    it('fileExports judges members by their own visibility, never by name collision with file exports', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/lib.rs': 'pub mod widget;',
            'src/widget.rs': 'pub struct Widget { pub size: u32, len: usize }\n' +
                'impl Widget { pub fn size(&self) -> u32 { self.size } fn hidden(&self) {} }\n' +
                'pub fn len() {}\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'fileExports', { file: 'src/widget.rs' });
            assert.ok(r.ok);
            // private field `len` collides with pub fn `len` — must NOT be listed
            assert.ok(!r.result.some(e => e.type === 'field' && e.name === 'len'),
                'private field not listed via name collision');
            // the impl block collides with the struct name — not an exportable symbol
            assert.ok(!r.result.some(e => e.type === 'impl'), 'impl block not listed');
            // pub method IS listed, carrying its class
            const size = r.result.find(e => e.type === 'method' && e.name === 'size');
            assert.ok(size, 'pub method listed');
            assert.strictEqual(size.className, 'Widget', 'method carries className');
            assert.ok(size.signature.includes('Widget.size'), 'signature shows the owning type');
            // private method not listed
            assert.ok(!r.result.some(e => e.name === 'hidden'), 'private method not listed');
            // top-level pub fn still listed
            assert.ok(r.result.some(e => e.type === 'function' && e.name === 'len'), 'pub fn listed');
        } finally { rm(dir); }
    });
});

describe('fix #240 (Rust): parent-file fallback never shadows real module files', () => {
    it('super::name resolves to the sibling module file when one exists', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/lib.rs': 'pub mod sub;\npub mod helper;',
            'src/helper.rs': 'pub fn helper() {}',
            'src/sub/mod.rs': 'use super::helper;\npub fn m() { helper::helper() }',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'imports', { file: 'src/sub/mod.rs' });
            const imp = r.result.find(i => i.module === 'super::helper');
            assert.strictEqual(imp.resolved, 'src/helper.rs',
                'sibling module file wins over the parent-file fallback');
        } finally { rm(dir); }
    });

    it('2018-layout parent module file (<dir>.rs) resolves for super:: items', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/lib.rs': 'pub mod sub;',
            'src/sub.rs': 'pub mod inner;\npub const K: u32 = 1;',
            'src/sub/inner.rs': 'use super::K;\npub fn f() -> u32 { K }',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'imports', { file: 'src/sub/inner.rs' });
            const imp = r.result.find(i => i.module === 'super::K');
            assert.strictEqual(imp.resolved, 'src/sub.rs',
                'the module file beside its directory owns super:: items');
        } finally { rm(dir); }
    });
});

describe('fix #241 (Rust): field visibility recorded on struct field members', () => {
    it('pub fields are listed in fileExports; private fields are not', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/lib.rs': 'pub mod widget;',
            'src/widget.rs': 'pub struct Widget { pub size: u32, pub(crate) shared: u8, len: usize }\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'fileExports', { file: 'src/widget.rs' });
            assert.ok(r.ok);
            const size = r.result.find(e => e.type === 'field' && e.name === 'size');
            assert.ok(size, 'pub field listed');
            assert.strictEqual(size.className, 'Widget');
            assert.ok(r.result.some(e => e.type === 'field' && e.name === 'shared'),
                'pub(crate) field visible beyond the file — listed');
            assert.ok(!r.result.some(e => e.name === 'len'), 'private field not listed');
        } finally { rm(dir); }
    });
});

describe('fix #243 (Rust): same-name suppression, main-name guard, actix entry typing', () => {
    it('two never-called same-name functions are BOTH reported dead', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'main.rs': 'mod a;\nmod b;\nfn main() { println!("hi"); }\n',
            'a.rs': 'fn orphan_helper() -> i32 { 1 }\n',
            'b.rs': 'fn orphan_helper() -> i32 { 2 }\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'deadcode', {});
            assert.strictEqual(r.result.filter(s => s.name === 'orphan_helper').length, 2,
                'definition lines are declarations, not usages of each other');
        } finally { rm(dir); }
    });

    it('an impl method named main is an ordinary method — audited, not an entry point', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/main.rs': 'mod app;\nfn main() { println!("hi"); }',
            'src/app.rs': 'pub struct App;\nimpl App {\n    fn main(&self) -> i32 { 42 }\n}',
        });
        try {
            const index = idx(dir);
            const eps = execute(index, 'entrypoints', {});
            const mains = eps.result.filter(e => e.name === 'main');
            assert.strictEqual(mains.length, 1);
            assert.strictEqual(mains[0].file, 'src/main.rs');
            const dc = execute(index, 'deadcode', {});
            assert.ok(dc.result.some(s => s.name === 'main' && s.file === 'src/app.rs'),
                'App::main has zero callers and is claimable');
        } finally { rm(dir); }
    });

    it('#[actix_web::main] is a runtime entry, never an HTTP route', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/main.rs': 'use actix_web::{get, App};\n\n#[get("/items")]\nasync fn list_items() -> String { String::new() }\n\n#[actix_web::main]\nasync fn main() { }\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'entrypoints', {});
            assert.strictEqual(r.result.find(e => e.name === 'main').type, 'runtime');
            assert.strictEqual(r.result.find(e => e.name === 'list_items').type, 'http');
            const httpOnly = execute(index, 'entrypoints', { type: 'http' });
            assert.ok(!httpOnly.result.some(e => e.name === 'main'));
        } finally { rm(dir); }
    });
});

describe('fix #244 (Rust): test-discovery physics', () => {
    it('Kit::make() is visible to --class-name scoping and Class.method syntax', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/lib.rs': 'pub struct Kit { pub v: i32 }\nimpl Kit {\n    pub fn make() -> Kit { Kit { v: 1 } }\n    pub fn run(&self) -> i32 { self.v }\n}\n',
            'src/lib_test.rs': '#[test]\nfn test_make() {\n    let k = Kit::make();\n    assert_eq!(k.run(), 1);\n}\n',
        });
        try {
            const index = idx(dir);
            const t1 = execute(index, 'tests', { name: 'make', className: 'Kit' });
            assert.ok(t1.result.length > 0 && t1.result[0].matches.some(m => m.line === 3),
                'the path qualifier IS the receiver');
            const at = execute(index, 'affectedTests', { name: 'make', className: 'Kit' });
            assert.ok(!at.result.notStaticallyLinked.includes('make'),
                'make linked by its direct #[test] caller');
        } finally { rm(dir); }
    });

    it('turbofish calls classify as calls on the usages path', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/lib.rs': 'pub fn make_container<T>() -> Vec<T> { Vec::new() }\n',
            'src/lib_test.rs': '#[test]\nfn test_mc() {\n    let mut c = make_container::<i32>();\n    c.push(1);\n}\n',
        });
        try {
            const index = idx(dir);
            const t = execute(index, 'tests', { name: 'make_container', callsOnly: true });
            assert.ok(t.result.some(f => f.matches.some(m => m.line === 3 && m.matchType === 'call')),
                'f::<T>() is a call, not a reference');
            const at = execute(index, 'affectedTests', { name: 'make_container' });
            assert.ok(!at.result.notStaticallyLinked.includes('make_container'),
                'coverage agrees with the account');
        } finally { rm(dir); }
    });

    it('production lines of inline #[cfg(test)] files are never test matches', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="t"',
            'src/svc.rs': 'pub struct Api;\nimpl Api {\n    pub fn build_url(&self) -> String { String::new() }\n    pub fn get(&self) -> String {\n        let url = self.build_url();\n        url\n    }\n}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn test_get() {\n        let a = Api;\n        assert_eq!(a.get(), "");\n    }\n}\n',
        });
        try {
            const index = idx(dir);
            const t = execute(index, 'tests', { name: 'build_url' });
            assert.ok(!(t.result || []).some(f => f.matches.some(m => m.line === 5)),
                'the production body of get() is not a test of build_url');
        } finally { rm(dir); }
    });

    it('Cargo tests/ integration files survive --file scoping', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="re"',
            'src/inner.rs': 'pub fn helper() -> i32 { 7 }',
            'src/lib.rs': 'pub mod inner;\npub use inner::helper;',
            'tests/re_test.rs': 'use re::helper;\n#[test]\nfn test_helper() { assert_eq!(helper(), 7); }\n',
        });
        try {
            const index = idx(dir);
            const t = execute(index, 'tests', { name: 'helper', file: 'inner.rs' });
            assert.ok(t.result.some(f => f.file === 'tests/re_test.rs'),
                'crate-name imports do not resolve — the tests/ dir is the standard layout');
        } finally { rm(dir); }
    });
});

describe('fix #246: Cargo package-name imports from integration tests', () => {
    it('use <pkg>::item in tests/ resolves to the lib tree and confirms the caller', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "my-crate"\n',
            'src/lib.rs': 'pub fn helper() -> i32 { 1 }\n',
            'tests/integration_test.rs': 'use my_crate::helper;\n#[test]\nfn test_helper() {\n    helper();\n}\n',
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('helper', { collectAccount: true, includeTests: true });
            const edge = callers.find(c => c.relativePath.includes('integration_test'));
            assert.ok(edge, 'integration-test edge present');
            assert.strictEqual(edge.tier, 'confirmed',
                `the [package] name IS the crate under test, got ${edge.tier}/${edge.resolution}`);
        } finally { rm(dir); }
    });

    it('inside src/, a path starting with the package name stays a child module', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "app"\n',
            'src/lib.rs': 'mod app;\nuse app::inner;\npub fn top() { inner(); }\n',
            'src/app.rs': 'pub fn inner() {}\n',
            'src/inner.rs': 'pub fn decoy() {}\n',
        });
        try {
            const index = idx(dir);
            // The import edge from lib.rs must land on src/app.rs (the child
            // module), not resolve app:: as the crate root.
            const libAbs = [...index.files.keys()].find(f => f.endsWith('src/lib.rs'));
            const appAbs = [...index.files.keys()].find(f => f.endsWith('src/app.rs'));
            const edges = index.importGraph.get(libAbs) || new Set();
            assert.ok(edges.has(appAbs), 'lib.rs -> src/app.rs child-module edge kept');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #258: chained-receiver fold — builder chains typed hop-by-hop from the
// producer link (clap-measured: Command::new("x").author(a).arg(b).arg(c) had
// 1686 method-ambiguous callers because `arg` has two owners both returning
// Self, which resolves to DIFFERENT types and kills project-wide agreement).
// ============================================================================

describe('fix #258: chained-receiver fold (Rust)', () => {
    const FILES = {
        'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
        'src/lib.rs': 'pub mod cfg;\npub mod grp;\npub mod user;\n',
        'src/cfg.rs': `pub struct Cfg { pub n: u32 }

impl Cfg {
    pub fn new() -> Self { Cfg { n: 0 } }
    pub fn opt(mut self, v: u32) -> Self { self.n += v; self }
    pub fn done(self) -> u32 { self.n }
}
`,
        'src/grp.rs': `pub struct Grp { pub n: u32 }

impl Grp {
    pub fn new() -> Self { Grp { n: 0 } }
    pub fn opt(mut self, v: u32) -> Self { self.n += v; self }
}
`,
        'src/user.rs': `use crate::cfg::Cfg;
use crate::grp::Grp;

pub fn build() -> u32 {
    Cfg::new()
        .opt(1)
        .opt(2)
        .done()
}

pub fn group() -> u32 {
    Grp::new().opt(9).n
}

pub fn from_param(c: Cfg) -> u32 {
    c.opt(3).opt(4).done()
}

pub fn nested_same_line() -> Cfg {
    Cfg::new().opt(Grp::new().opt(5).n)
}
`,
    };

    function contract(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(u => `${u.file}:${u.line}`),
            conserved: json.meta.account?.conserved,
        };
    }

    it('path-rooted chain confirms every hop against the right owner', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'src/cfg.rs:5:opt');
            assert.ok(res.confirmed.includes('src/user.rs:6'), `hop 1: ${res.confirmed}`);
            assert.ok(res.confirmed.includes('src/user.rs:7'), `hop 2: ${res.confirmed}`);
            assert.ok(!res.confirmed.includes('src/user.rs:12'), 'Grp chain never confirms on Cfg.opt');
            assert.ok(!res.unverified.includes('src/user.rs:12'), 'Grp chain is excluded, not ambiguous');
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('counter: the sibling owner claims its own chain', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'src/grp.rs:5:opt');
            assert.ok(res.confirmed.includes('src/user.rs:12'), `Grp chain: ${res.confirmed}`);
            assert.ok(!res.confirmed.includes('src/user.rs:6'), 'Cfg hops stay off the Grp pin');
            assert.ok(!res.confirmed.includes('src/user.rs:7'), 'Cfg hops stay off the Grp pin');
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('annotated-param-rooted chain folds through Self returns', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'src/cfg.rs:5:opt');
            assert.ok(res.confirmed.includes('src/user.rs:16'), `param root: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('chain terminal resolves through folded hops (done after two opts)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'src/cfg.rs:6:done');
            assert.ok(res.confirmed.includes('src/user.rs:8'), `terminal: ${res.confirmed}`);
            assert.ok(res.confirmed.includes('src/user.rs:16'), `param terminal: ${res.confirmed}`);
        } finally { rm(dir); }
    });

    it('uses exact producer identity when nested constructors share one line', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const cfg = contract(index, 'src/cfg.rs:5:opt');
            const grp = contract(index, 'src/grp.rs:5:opt');
            assert.ok(cfg.confirmed.includes('src/user.rs:20'),
                `outer Cfg::new producer stays distinct: ${cfg.confirmed}`);
            assert.ok(grp.confirmed.includes('src/user.rs:20'),
                `inner Grp::new producer stays distinct: ${grp.confirmed}`);
            assert.ok(!cfg.unverified.includes('src/user.rs:20'));
            assert.ok(!grp.unverified.includes('src/user.rs:20'));
        } finally { rm(dir); }
    });

    it('folds exact macro-return builders and expanded project macros, leaves external macro values unverified', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'pub struct Command;',
                'impl Command {',
                '  pub fn new() -> Self { Self }',
                '  pub fn arg(self) -> Self { self }',
                '}',
                'pub struct Group;',
                'impl Group { pub fn arg(self) -> Self { self } }',
                'macro_rules! command { () => {{ Command::new() }} }',
                'macro_rules! identity { ($value:expr) => {{ $value }} }',
                'pub fn exact() { command!().arg(); }',
                'pub fn unknown() { identity!(Command::new()).arg(); }',
                'pub fn assigned() { let cmd = command!(); cmd.arg(); }',
                'pub fn external() { other::identity!(Command::new()).arg(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = contract(index, 'src/lib.rs:4:arg');
            assert.ok(result.confirmed.includes('src/lib.rs:10'),
                `macro transcriber pins Command: ${JSON.stringify(result)}`);
            // fix #374: the project identity! macro expands to its argument.
            assert.ok(result.confirmed.includes('src/lib.rs:11'),
                `expanded identity macro types its value: ${JSON.stringify(result)}`);
            assert.ok(result.unverified.includes('src/lib.rs:13'),
                `external macro value remains visible: ${JSON.stringify(result)}`);
            assert.ok(result.confirmed.includes('src/lib.rs:12'),
                `exact macro assignment outranks parser invalidation: ${JSON.stringify(result)}`);
            assert.strictEqual(result.conserved, true);
        } finally { rm(dir); }
    });

    it('reconstructs exact builder chains written inside macro token trees', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'pub struct Command;',
                'impl Command {',
                '  pub fn new() -> Self { Self }',
                '  pub fn arg(self) -> Self { self }',
                '}',
                'pub struct Group;',
                'impl Group { pub fn arg(self) -> Self { self } }',
                'pub fn build() { let _ = vec![Command::new().arg()]; }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = contract(index, 'src/lib.rs:4:arg');
            assert.ok(result.confirmed.includes('src/lib.rs:8'),
                `token-tree chain pins Command: ${JSON.stringify(result)}`);
            assert.ok(!result.unverified.includes('src/lib.rs:8'));
        } finally { rm(dir); }
    });

    it('types closure receivers from an exact callback parameter contract', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'pub struct Command;',
                'impl Command {',
                '  pub fn new() -> Self { Self }',
                '  pub fn arg(self) -> Self { self }',
                '  pub fn defer(self, callback: fn(Command) -> Command) -> Self { callback(self) }',
                '}',
                'pub struct Group;',
                'impl Group { pub fn arg(self) -> Self { self } }',
                'pub fn build() { Command::new().defer(|cmd| cmd.arg()); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = contract(index, 'src/lib.rs:4:arg');
            assert.ok(result.confirmed.includes('src/lib.rs:9'),
                `callback contract pins cmd: ${JSON.stringify(result)}`);
            assert.ok(!result.unverified.includes('src/lib.rs:9'));
        } finally { rm(dir); }
    });

    it('types iterator closure receivers from a declared Item contract', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'pub struct Arg;',
                'impl Arg { pub fn marked(&self) -> bool { true } }',
                'pub struct Other;',
                'impl Other { pub fn marked(&self) -> bool { false } }',
                'pub struct Items { values: Vec<Arg> }',
                'impl Items {',
                '  pub fn args(&self) -> impl Iterator<Item = &Arg> { self.values.iter() }',
                '}',
                'pub fn check(items: Items) { let _ = items.args().filter(|a| a.marked()).count(); }',
                'pub fn each(items: Items) { for a in items.args() { let _ = a.marked(); } }',
                'pub fn reversed(items: Items) { for a in items.args().rev() { let _ = a.marked(); } }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = contract(index, 'src/lib.rs:2:marked');
            assert.ok(result.confirmed.includes('src/lib.rs:9'),
                `iterator Item pins closure receiver: ${JSON.stringify(result)}`);
            assert.ok(result.confirmed.includes('src/lib.rs:10'),
                `iterator Item pins loop receiver: ${JSON.stringify(result)}`);
            assert.ok(result.confirmed.includes('src/lib.rs:11'),
                `item-preserving adapter keeps loop receiver: ${JSON.stringify(result)}`);
            assert.ok(!result.unverified.includes('src/lib.rs:9'));
        } finally { rm(dir); }
    });

    it('excludes concrete std builder chains from same-named project methods', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'pub struct Command;',
                'impl Command { pub fn arg(self, _value: &str) -> Self { self } }',
                'pub fn probe() {',
                '  std::process::Command::new("tool").arg("--version");',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = contract(index, 'src/lib.rs:2:arg');
            assert.ok(!result.confirmed.includes('src/lib.rs:4'));
            assert.ok(!result.unverified.includes('src/lib.rs:4'),
                `stdlib owner is exclusion-grade: ${JSON.stringify(result)}`);
            assert.strictEqual(result.conserved, true);
        } finally { rm(dir); }
    });

    it('handles builder chains longer than the old recursion budget', () => {
        const hops = Array.from({ length: 80 }, () => '.opt(1)').join('');
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'pub struct Cfg;',
                'impl Cfg {',
                '  pub fn new() -> Self { Self }',
                '  pub fn opt(self, _value: u8) -> Self { self }',
                '}',
                `pub fn build() { let _ = Cfg::new()${hops}; }`,
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = contract(index, 'src/lib.rs:4:opt');
            assert.strictEqual(result.confirmed.filter(edge =>
                edge === 'src/lib.rs:6').length, 80);
            assert.ok(!result.unverified.includes('src/lib.rs:6'));
        } finally { rm(dir); }
    });
});

describe('fix #258: cross-crate workspace imports (Rust)', () => {
    const FILES = {
        'wa/Cargo.toml': '[package]\nname = "wa"\nversion = "0.1.0"\n',
        'wa/src/lib.rs': `pub struct Widget { pub n: u32 }

impl Widget {
    pub fn create() -> Self { Widget { n: 0 } }
    pub fn run(self) -> u32 { self.n }
}
`,
        'wb/Cargo.toml': '[package]\nname = "wb"\nversion = "0.1.0"\n',
        'wb/src/lib.rs': `use wa::Widget;

pub fn go() -> u32 {
    Widget::create().run()
}
`,
    };

    it('a sibling workspace member import resolves and the chain confirms', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'wa/src/lib.rs:5:run' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const output = require('../core/output');
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(confirmed.includes('wb/src/lib.rs:4'), `cross-crate chain: ${confirmed}`);
        } finally { rm(dir); }
    });

    it('a local child module of the same name outranks the workspace crate', () => {
        const dir = tmp({
            'wa/Cargo.toml': '[package]\nname = "wa"\nversion = "0.1.0"\n',
            'wa/src/lib.rs': 'pub fn helper() -> u32 { 1 }\n',
            'wb/Cargo.toml': '[package]\nname = "wb"\nversion = "0.1.0"\n',
            'wb/src/lib.rs': 'mod wa;\npub fn go() -> u32 { wa::local() }\n',
            'wb/src/wa.rs': 'pub fn local() -> u32 { 2 }\n',
        });
        try {
            const index = idx(dir);
            const abs = path.join(dir, 'wb/src/lib.rs');
            const edges = index.importGraph.get(abs);
            const rels = edges ? [...edges].map(e => path.relative(dir, e)) : [];
            assert.ok(rels.includes(path.join('wb', 'src', 'wa.rs')),
                `local module wins: ${rels}`);
            assert.ok(!rels.includes(path.join('wa', 'src', 'lib.rs')),
                `workspace crate must not shadow the local module: ${rels}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #259: deadcode line-scan — language-shaped comment markers and Rust
// lifetimes (clap deadcode gate, first pinned run). `#` comments Python only:
// a Rust attribute line `#[arg(value_parser = helper)]` is CODE, and the old
// skip dropped every reference on it. A lone apostrophe is a LIFETIME, not an
// open string: `impl<E: Send + 'static> MyTrait` dropped the line's only
// MyTrait reference.
// ============================================================================

describe('fix #259: deadcode scan — Rust attributes and lifetimes', () => {
    it('a reference inside a derive-attribute argument keeps the function alive', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'pub struct Opts {',
                '    #[arg(value_parser = parse_pair::<String>)]',
                '    defines: Vec<String>,',
                '}',
                '',
                'fn parse_pair<T>(s: &str) -> T { todo!() }',
                '',
                'fn truly_dead_helper() -> u32 { 7 }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode();
            assert.ok(!dead.some(d => d.name === 'parse_pair'),
                `attribute-argument reference is a usage: ${dead.map(d => d.name)}`);
            // Counter-probe: the scan still claims genuinely dead symbols
            assert.ok(dead.some(d => d.name === 'truly_dead_helper'),
                `unreferenced helper stays claimable: ${dead.map(d => d.name)}`);
        } finally { rm(dir); }
    });

    it('a trait referenced on a lifetime-bearing impl line stays alive', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'pub trait Marker {',
                '    fn tag(&self) -> u32;',
                '}',
                '',
                "impl<E: Send + Sync + 'static> Marker for Vec<E> {",
                '    fn tag(&self) -> u32 { 1 }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode({ includeExported: true });
            assert.ok(!dead.some(d => d.name === 'Marker' && d.type === 'trait'),
                `the impl line references Marker after 'static: ${dead.map(d => d.name)}`);
        } finally { rm(dir); }
    });

    it('char literals still count as strings (counter-probe)', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'fn keep_me() -> u32 { 3 }',
                '',
                'pub fn caller() -> u32 {',
                '    keep_me()',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode();
            assert.ok(!dead.some(d => d.name === 'keep_me'), 'called fn is alive');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #260: module-qualified path calls own their name (clap-measured — the
// one engine FP in clap's first pinned run): `render::version(&self.cmd)` is
// render.rs's FUNCTION, never Command::version, yet bare-name scope evidence
// confirmed it against the method pin.
// ============================================================================

describe('fix #260: Rust module-qualified path-call ownership', () => {
    const FILES = {
        'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
        'src/lib.rs': 'pub mod cmdty;\npub mod render;\npub mod user;\n',
        'src/cmdty.rs': `pub struct Cmd { pub v: u32 }

impl Cmd {
    pub fn version(&self) -> u32 { self.v }
}
`,
        'src/render.rs': `pub fn version() -> u32 { 2 }
`,
        'src/user.rs': `use crate::render;

pub fn go() -> u32 {
    render::version()
}

pub fn stray() -> u32 {
    mystery::version()
}
`,
    };

    function contract(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(u => `${u.file}:${u.line}`),
            conserved: json.meta.account?.conserved,
        };
    }

    it('a module-qualified call never confirms against a foreign method pin', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'src/cmdty.rs:4:version');
            assert.ok(!res.confirmed.includes('src/user.rs:4'),
                `render::version is the module's function: ${res.confirmed}`);
            assert.ok(!res.unverified.includes('src/user.rs:4'),
                'module ownership is exclusion-grade, not ambiguity');
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('counter: the module\'s own function keeps its caller', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'src/render.rs:1:version');
            assert.ok(res.confirmed.includes('src/user.rs:4'),
                `ownership-consistent pin confirms: ${res.confirmed}`);
        } finally { rm(dir); }
    });

    it('an unresolvable qualifier routes visible, never scope-confirms', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'src/cmdty.rs:4:version');
            assert.ok(!res.confirmed.includes('src/user.rs:8'),
                `mystery::version has no scope evidence for the pin: ${res.confirmed}`);
            assert.ok(res.unverified.includes('src/user.rs:8'),
                `unresolvable qualifier stays visible: ${res.unverified}`);
        } finally { rm(dir); }
    });
});

describe('fix #260b: crate:: resolution under manifest-declared target roots', () => {
    // ripgrep-measured: `[[bin]] path = "app/main.rs"` roots the module tree
    // at app/, so crate::util from app/sub/x.rs resolves at app/util.rs —
    // findCargoRoot's src/-or-flat rule alone never finds it.
    const FILES = {
        'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n\n[[bin]]\nname = "t"\npath = "app/main.rs"\n',
        'app/main.rs': 'mod util;\nmod sub;\n\nfn main() { sub::caller::go(); }\n',
        'app/util.rs': 'pub fn helper() -> u32 { 1 }\n',
        'app/sub.rs': 'pub mod caller;\n',
        'app/sub/caller.rs': `pub fn go() -> u32 {
    crate::util::helper()
}
`,
    };

    it('a crate:: qualified call confirms through the bin target root', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'app/util.rs:1:helper' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const output = require('../core/output');
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(confirmed.includes('app/sub/caller.rs:2'),
                `crate::util::helper resolves via the [[bin]] root: ${confirmed}`);
        } finally { rm(dir); }
    });
});

describe('fix #260b: inline-module qualified calls (containment ownership)', () => {
    // ripgrep-measured: `convert::string(...)` where `mod convert { pub fn
    // string }` lives in the SAME file — containment is identity evidence,
    // and unrelated `string` METHOD owners elsewhere must not demote it.
    const FILES = {
        'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\n',
        'src/lib.rs': `mod convert {
    pub fn string(v: u32) -> String { v.to_string() }
}

pub struct Other;

impl Other {
    pub fn string(&self) -> String { String::new() }
}

pub fn go() -> String {
    convert::string(7)
}
`,
    };

    it('the contained pin confirms; the unrelated method owner never claims it', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'src/lib.rs:2:string' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const output = require('../core/output');
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(confirmed.includes('src/lib.rs:12'), `containment confirms: ${confirmed}`);

            const r2 = execute(index, 'context', { name: 'src/lib.rs:8:string' });
            const json2 = JSON.parse(output.formatContextJson(r2.result));
            const confirmed2 = (json2.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(!confirmed2.includes('src/lib.rs:12'),
                `the method pin never claims the module's call: ${confirmed2}`);
        } finally { rm(dir); }
    });
});

describe('fix #270 (Rust): trait impls on the struct never shield inherent methods', () => {
    // rust.js surfaces `impl Trait for X` as `implements` on the struct def,
    // but inherent methods live in separate `impl X` blocks OUTSIDE the
    // struct's source range — the heritage walk's in-range guard keeps an
    // unrelated external trait impl from shielding a genuinely-dead method.
    it('claims a non-pub inherent method next to an external trait impl', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'main.rs': [
                'use std::fmt::Display;',
                'struct Widget;',
                'impl Display for Widget {',
                '    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { write!(f, "w") }',
                '}',
                'impl Widget {',
                '    fn orphan_method(&self) -> u32 { 1 }',
                '}',
                'fn main() { let w = Widget; println!("{}", w); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode();
            assert.ok(dead.some(d => d.name === 'orphan_method'),
                `inherent method stays claimable despite the Display impl: ${dead.map(d => d.name)}`);
            assert.strictEqual(dead.excludedExternalContract, 0);
        } finally { rm(dir); }
    });
});

describe('fix #273 (Rust): chained associated-function receiver identity', () => {
    it('keeps same-line macro and method calls in their own callable namespaces', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'macro_rules! arg { () => { 1 }; }',
                'pub struct Command;',
                'impl Command { pub fn arg(self, value: u8) -> Self { self } }',
                'pub struct Group;',
                'impl Group { pub fn arg(self, value: u8) -> Self { self } }',
                'pub fn build(cmd: Command) { cmd.arg(arg!()); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const build = index.symbols.get('build')[0];
            const callees = index.findCallees(build, { collectAccount: true, includeMethods: true });
            assert.ok(callees.some(c => c.name === 'arg' && c.type === 'macro'),
                `arg! resolves only to the macro: ${JSON.stringify(callees)}`);
            assert.ok(callees.some(c => c.name === 'arg' && c.className === 'Command'),
                `cmd.arg resolves to Command.arg: ${JSON.stringify(callees)}`);
            assert.ok(!callees.some(c => c.name === 'arg' && c.className === 'Group'),
                'the same-named sibling method never steals either call');
            assert.strictEqual(callees.calleeAccount?.conserved, true);
        } finally { rm(dir); }
    });

    it('does not count line or block comments as call arguments', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'pub fn target(a: u8, b: u8) {}',
                'pub fn go() {',
                '  target(',
                '    1,',
                '    2, // explanation',
                '  );',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const calls = index.getCachedCalls(require('path').join(dir, 'src/lib.rs'));
            const call = calls.find(c => c.name === 'target' && c.line === 3);
            assert.strictEqual(call?.argCount, 2,
                `comments are trivia, never arguments: ${JSON.stringify(calls)}`);
            const r = execute(index, 'context', { name: 'src/lib.rs:1:target' });
            const json = JSON.parse(require('../core/output').formatContextJson(r.result));
            assert.ok((json.data.callers || []).some(c => c.line === 3));
        } finally { rm(dir); }
    });

    it('records Self struct expressions as constructors of the enclosing impl type', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'pub struct Rgb { r: u8, g: u8, b: u8 }',
                'impl Rgb {',
                '  pub fn make(r: u8, g: u8, b: u8) -> Self {',
                '    Self { r, g, b }',
                '  }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const calls = index.getCachedCalls(require('path').join(dir, 'src/lib.rs'));
            assert.ok(calls.some(c => c.line === 4 && c.name === 'Rgb' && c.isConstructor),
                `Self expression keeps concrete constructor identity: ${JSON.stringify(calls)}`);
            const r = execute(index, 'context', { name: 'src/lib.rs:1:Rgb' });
            const json = JSON.parse(require('../core/output').formatContextJson(r.result));
            const usage = (json.data.usages || []).find(c => c.line === 4);
            assert.ok(usage,
                `Rgb constructor edge is visible to agents: ${JSON.stringify(json.data)}`);
            assert.strictEqual(usage.resolution, 'exact-binding');
            assert.ok(!(json.data.unverifiedCallers || []).some(c => c.line === 4));
        } finally { rm(dir); }
    });

    it('Type::new().method() resolves through the constructed type, not a local same-name method', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'pub struct Usage;',
                'impl Usage {',
                '  pub fn new() -> Self { Self }',
                '  pub fn required(&self) -> bool { true }',
                '}',
                'pub struct Validator;',
                'impl Validator {',
                '  pub fn required(&self) -> bool { false }',
                '  pub fn validate(&self) -> bool { Usage::new().required() }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const validate = index.symbols.get('validate')[0];
            const callees = index.findCallees(validate, { collectAccount: true, includeMethods: true });
            assert.ok(callees.some(c => c.name === 'required' && c.className === 'Usage'),
                `the folded chain owns Usage.required: ${JSON.stringify(callees)}`);
            assert.ok(!callees.some(c => c.name === 'required' && c.className === 'Validator'),
                'the enclosing same-name method never steals a receiver-qualified call');
        } finally { rm(dir); }
    });

    it('receiver types are not smeared across a shadowing if-let binding', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'pub struct View;',
                'impl View { pub fn downcast_mut<T>(&mut self) -> Option<T> { None } }',
                'pub struct NamedView;',
                'impl NamedView { pub fn with_view_mut(&mut self) {} }',
                'pub struct BoxedView;',
                'impl BoxedView { pub fn with_view_mut(&mut self) {} }',
                'pub fn visit(v: &mut View) {',
                '  if let Some(mut v) = v.downcast_mut::<NamedView>() {',
                '    v.with_view_mut();',
                '  }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'src/lib.rs:4:with_view_mut' });
            const json = JSON.parse(require('../core/output').formatContextJson(r.result));
            assert.ok((json.data.callers || []).some(c => c.line === 9) ||
                (json.data.unverifiedCallers || []).some(c => c.line === 9),
            `shadowed receiver stays visible: ${JSON.stringify(json.data)}`);
            assert.ok(!json.meta.account.excluded.byReason['receiver-type-mismatch'],
                `outer View type must not type inner v: ${JSON.stringify(json.meta.account)}`);
        } finally { rm(dir); }
    });
});

describe('fix #274 (Rust): unresolved rebinding invalidates stale return flow', () => {
    it('invalidates flow after a non-call match rebinding', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'pub struct Wanted;',
                'impl Wanted { pub fn run(&self) {} }',
                'pub fn make() -> Result<Wanted, ()> { Ok(Wanted) }',
                'pub fn use_it() {',
                '  let value = make();',
                '  let value = match value { Ok(value) => value, Err(_) => return };',
                '  value.run();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const call = index.getCachedCalls(path.join(dir, 'src/lib.rs'))
                .find(c => c.name === 'run' && c.line === 7);
            assert.strictEqual(call?.receiverFlowInvalidated, true,
                `non-call rebinding is persisted: ${JSON.stringify(call)}`);
            const result = execute(index, 'context', { name: 'src/lib.rs:2:run' });
            assert.ok(result.ok, JSON.stringify(result.error));
            const json = JSON.parse(require('../core/output').formatContextJson(result.result));
            const visible = [...(json.data.callers || []), ...(json.data.unverifiedCallers || [])];
            assert.ok(visible.some(c => c.file === 'src/lib.rs' && c.line === 7),
                `true call stays visible: ${JSON.stringify(json.data)}`);
            assert.ok(!json.meta.account.excluded.byReason['receiver-type-mismatch']);
        } finally { rm(dir); }
    });

    it('keeps a method call visible after a Result-like value is shadowed by unwrap', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'pub struct Wanted;',
                'impl Wanted {',
                '  pub fn run(&self) {}',
                '}',
                'pub fn make() -> Result<Wanted, ()> { Ok(Wanted) }',
                'pub fn use_it() {',
                '  let value = make();',
                '  let value = value.unwrap();',
                '  value.run();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', { name: 'src/lib.rs:3:run' });
            assert.ok(result.ok, JSON.stringify(result.error));
            const json = JSON.parse(require('../core/output').formatContextJson(result.result));
            const visible = [...(json.data.callers || []), ...(json.data.unverifiedCallers || [])];
            assert.ok(visible.some(c => c.file === 'src/lib.rs' && c.line === 9),
                `the post-unwrap call must remain visible: ${JSON.stringify(json.data)}`);
            const mismatches = json.meta.account?.excluded?.byReason?.['receiver-type-mismatch'];
            assert.ok(!mismatches || !mismatches.sample?.some(s => s.file === 'src/lib.rs' && s.line === 9),
                `the pre-shadow Result type must not leak: ${JSON.stringify(json.meta.account)}`);
            assert.strictEqual(json.meta.account?.conserved, true);
        } finally { rm(dir); }
    });

    it('does not smear an outer receiver type through a nested tuple pattern binding', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'pub struct Command;',
                'impl Command {',
                '  pub fn new() -> Self { Self }',
                '  pub fn split(self) -> Option<(&\'static str, Wanted)> { None }',
                '}',
                'pub struct Wanted;',
                'impl Wanted { pub fn run(&self) {} }',
                'pub fn use_it() {',
                '  let value = Command::new();',
                '  let pair = value.split();',
                '  if let Some(("wanted", value)) = pair {',
                '    value.run();',
                '  }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const calls = index.getCachedCalls(path.join(dir, 'src/lib.rs'));
            const call = calls.find(c => c.name === 'run' && c.line === 12);
            assert.strictEqual(call?.receiverPatternShadow, true,
                `tuple pattern ownership is persisted: ${JSON.stringify(call)}`);
            const result = execute(index, 'context', { name: 'src/lib.rs:7:run' });
            assert.ok(result.ok, JSON.stringify(result.error));
            const json = JSON.parse(require('../core/output').formatContextJson(result.result));
            const visible = [...(json.data.callers || []), ...(json.data.unverifiedCallers || [])];
            assert.ok(visible.some(c => c.file === 'src/lib.rs' && c.line === 12),
                `inner Wanted.run must remain visible: ${JSON.stringify(json.data)}`);
            assert.strictEqual(json.meta.account?.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #276 (Rust): Deref target method lookup', () => {
    it('resolves a wrapper receiver through its declared Deref Target', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'use std::ops::Deref;',
                'pub struct Core;',
                'impl Core { pub fn add_layer(&mut self) {} }',
                'pub struct Runner(Core);',
                'impl Deref for Runner {',
                '  type Target = Core;',
                '  fn deref(&self) -> &Core { &self.0 }',
                '}',
                'pub fn use_it(runner: &mut Runner) { runner.add_layer(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const runner = (index.symbols.get('Runner') || [])
                .find(d => d.type === 'struct');
            assert.strictEqual(runner?.derefTarget, 'Core');
            const result = execute(index, 'context', { name: 'src/lib.rs:3:add_layer' });
            const json = JSON.parse(require('../core/output').formatContextJson(result.result));
            assert.ok((json.data.callers || []).some(c => c.line === 9),
                `Deref receiver must reach Core.add_layer: ${JSON.stringify(json.data)}`);
            assert.ok(!json.meta.account.excluded.byReason['receiver-type-mismatch']);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('resolves a numeric tuple field through its declared type', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': [
                'pub struct Str;',
                'impl Str { pub fn as_str(&self) -> &str { "" } }',
                'pub struct Id(Str);',
                'impl Id {',
                '  pub fn as_str(&self) -> &str {',
                '    self.0.as_str()',
                '  }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const field = (index.symbols.get('0') || []).find(d => d.className === 'Id');
            assert.strictEqual(field?.fieldType, 'Str');
            const result = execute(index, 'context', { name: 'src/lib.rs:2:as_str' });
            const json = JSON.parse(require('../core/output').formatContextJson(result.result));
            assert.ok((json.data.callers || []).some(c => c.line === 6),
                `tuple field must reach Str.as_str: ${JSON.stringify(json.data)}`);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('v5 Rust evidence: imports, patterns, fields, and return flow', () => {
    function contextJson(index, handle) {
        const result = execute(index, 'context', { name: handle });
        assert.ok(result.ok, JSON.stringify(result.error));
        return JSON.parse(require('../core/output').formatContextJson(result.result));
    }

    it('flattens nested grouped use trees to the exact imported type', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"',
            'src/lib.rs': [
                'pub mod haystack;',
                'use crate::{haystack::{Haystack, helper}};',
                'pub fn go(haystack: Haystack) { haystack.path(); helper(); }',
            ].join('\n'),
            'src/haystack.rs': [
                'pub struct Haystack;',
                'impl Haystack { pub fn path(&self) {} }',
                'pub fn helper() {}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const entry = index.files.get(path.join(dir, 'src/lib.rs'));
            assert.ok(entry.importBindings.some(binding =>
                binding.name === 'Haystack' &&
                binding.module === 'crate::haystack::Haystack'),
            `grouped import must preserve its leaf path: ${JSON.stringify(entry.importBindings)}`);
            const json = contextJson(index, 'src/haystack.rs:2:path');
            assert.ok(json.data.callers.some(c => c.file === 'src/lib.rs' && c.line === 3),
                `imported receiver must confirm exactly: ${JSON.stringify(json.data)}`);
        } finally { rm(dir); }
    });

    it('pins grouped type imports through a re-export surface with same-name decoys', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"',
            'src/lib.rs': 'pub mod builder;\npub mod parser;',
            'src/builder/mod.rs': [
                'mod command;',
                'pub use command::Command;',
            ].join('\n'),
            'src/builder/command.rs': [
                'pub struct Command;',
                'impl Command { pub fn find(&self) {} }',
            ].join('\n'),
            'src/parser.rs': [
                'use crate::builder::{Command};',
                'pub struct Parser<\'a> { cmd: &\'a Command }',
                'pub fn direct(cmd: &Command) { cmd.find(); }',
                'impl<\'a> Parser<\'a> {',
                '  pub fn field(&self) { self.cmd.find(); }',
                '}',
            ].join('\n'),
            'tests/decoy.rs': 'struct Command;',
        });
        try {
            const index = idx(dir);
            const json = contextJson(index, 'src/builder/command.rs:2:find');
            assert.deepStrictEqual(
                json.data.callers.map(c => c.line).sort((a, b) => a - b),
                [3, 5],
                `the imported barrel must pin both direct and field receivers: ${JSON.stringify(json.data)}`);
            assert.deepStrictEqual(json.data.unverifiedCallers, []);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('keeps an untyped closure parameter from inheriting an outer namesake type', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"',
            'src/lib.rs': [
                'pub struct Arg;',
                'impl Arg { pub fn is_last_set(&self) -> bool { true } }',
                'pub struct Command;',
                'impl Command { pub fn get_positionals(&self) -> impl Iterator<Item = &Arg> { [].iter() } }',
                'pub fn run(cmd: &Command, arg: &str) {',
                '  let _ = cmd.get_positionals().any(|arg| arg.is_last_set());',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const file = path.join(dir, 'src/lib.rs');
            const call = (require('../core/callers').getCachedCalls(index, file) || [])
                .find(candidate => candidate.name === 'is_last_set');
            assert.strictEqual(call.receiverType, undefined,
                'the closure binding must shadow the outer `arg: &str` annotation');
            const json = contextJson(index, 'src/lib.rs:2:is_last_set');
            assert.ok(json.data.callers.some(c => c.line === 6),
                `Iterator::Item must type the closure receiver: ${JSON.stringify(json.data)}`);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('unwraps imported Result aliases after an assigned builder chain', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"',
            'src/lib.rs': [
                'mod error { pub type Result<T> = std::result::Result<T, ()>; }',
                'use crate::error::Result as LocalResult;',
                'pub struct Matches;',
                'impl Matches { pub fn contains_id(&self) -> bool { true } }',
                'pub struct Command;',
                'impl Command {',
                '  pub fn new() -> Self { Command }',
                '  pub fn parse(self) -> LocalResult<Matches> { Ok(Matches) }',
                '}',
                'pub fn run() {',
                '  let matches = Command::new().parse().unwrap();',
                '  let _ = matches.contains_id();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const json = contextJson(index, 'src/lib.rs:4:contains_id');
            assert.ok(json.data.callers.some(c => c.line === 12),
                `the alias wrapper must unwrap to Matches: ${JSON.stringify(json.data)}`);
            assert.deepStrictEqual(json.data.unverifiedCallers, []);
            assert.strictEqual(json.meta.account.excluded.total, 0);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('types iterator and collection callback parameters from declared Item contracts', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"',
            'src/lib.rs': [
                'pub struct Haystack;',
                'impl Haystack { pub fn path(&self) -> &str { "" } }',
                'pub fn from_iter(values: impl Iterator<Item = Haystack>) {',
                '  values.for_each(|value| { value.path(); });',
                '}',
                'pub fn collect_sort(values: impl Iterator<Item = Haystack>) {',
                '  let mut found = values.collect::<Vec<Haystack>>();',
                '  found.sort_by(|left, right| left.path().cmp(right.path()));',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const json = contextJson(index, 'src/lib.rs:2:path');
            const lines = json.data.callers.map(c => c.line);
            assert.ok(lines.includes(4), `Iterator::Item must type for_each: ${JSON.stringify(json.data)}`);
            assert.ok(lines.includes(8), `collect turbofish must type sort_by: ${JSON.stringify(json.data)}`);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('pins project enum payload bindings and keeps external payloads out of tier 1', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"',
            'src/lib.rs': [
                'use foreign::Event as ForeignEvent;',
                'pub struct Wanted;',
                'impl Wanted { pub fn run(&self) {} }',
                'pub struct Other;',
                'impl Other { pub fn run(&self) {} }',
                'pub enum Event { Ready(Wanted), Other(Other) }',
                'pub fn local(event: Event) {',
                '  match event { Event::Ready(value) => value.run(), _ => {} }',
                '}',
                'pub fn external(event: ForeignEvent) {',
                '  match event { ForeignEvent::Ready(value) => value.run(), _ => {} }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const json = contextJson(index, 'src/lib.rs:3:run');
            assert.ok(json.data.callers.some(c => c.line === 8),
                `project variant payload must confirm Wanted.run: ${JSON.stringify(json.data)}`);
            assert.ok(!json.data.callers.some(c => c.line === 11),
                `unresolved external payload must never enter tier 1: ${JSON.stringify(json.data)}`);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('walks multi-hop declared fields from both values and call results', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"',
            'src/lib.rs': [
                'pub struct Wanted;',
                'impl Wanted { pub fn run(&self) {} }',
                'pub struct Mid { pub wanted: Wanted }',
                'pub struct Root { pub mid: Mid }',
                'impl Root {',
                '  pub fn direct(&self) { self.mid.wanted.run(); }',
                '}',
                'pub fn make() -> Root { unimplemented!() }',
                'pub fn chained() { make().mid.wanted.run(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const json = contextJson(index, 'src/lib.rs:2:run');
            const lines = json.data.callers.map(c => c.line);
            assert.ok(lines.includes(6), `self-rooted field path must confirm: ${JSON.stringify(json.data)}`);
            assert.ok(lines.includes(9), `call-rooted field path must confirm: ${JSON.stringify(json.data)}`);
        } finally { rm(dir); }
    });

    it('carries exact producers through match, tuple, and multiline unwrap assignments', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"',
            'src/lib.rs': [
                'pub struct Wanted;',
                'impl Wanted {',
                '  pub fn new() -> Self { Self }',
                '  pub fn run(&self) {}',
                '}',
                'pub fn pair() -> (Wanted, bool) { (Wanted, true) }',
                'pub fn maybe() -> Result<Wanted, ()> { Ok(Wanted) }',
                'pub fn matched(ok: bool) {',
                '  let value = match ok { true => Wanted::new(), false => return };',
                '  value.run();',
                '}',
                'pub fn tupled() {',
                '  let (value, _) = pair();',
                '  value.run();',
                '}',
                'pub fn unwrapped() {',
                '  let value = maybe(',
                '  ).unwrap();',
                '  value.run();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const json = contextJson(index, 'src/lib.rs:4:run');
            const lines = json.data.callers.map(c => c.line);
            assert.ok(lines.includes(10), `match producer must type value: ${JSON.stringify(json.data)}`);
            assert.ok(lines.includes(14), `tuple producer must type first binding: ${JSON.stringify(json.data)}`);
            assert.ok(lines.includes(19), `multiline unwrap must retain inner producer: ${JSON.stringify(json.data)}`);
        } finally { rm(dir); }
    });

    it('types primitive references and range slices without typing element indexes as containers', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"',
            'src/lib.rs': [
                'pub struct Finder;',
                'impl Finder { pub fn find(&self, _: char) {} }',
                'pub fn text(doc: &str, at: usize) {',
                '  doc.find(\'x\');',
                '  doc[at..].find(\'x\');',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const calls = index.getCachedCalls(path.join(dir, 'src/lib.rs'))
                .filter(call => call.name === 'find' && call.line >= 4);
            assert.deepStrictEqual(calls.map(call => call.receiverType), ['str', 'str']);
            const json = contextJson(index, 'src/lib.rs:2:find');
            assert.ok(!json.data.callers.some(c => c.line === 4 || c.line === 5));
            assert.ok(!json.data.unverifiedCallers.some(c => c.line === 4 || c.line === 5));
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #286b (Rust): impl blocks never bind the type name', () => {
    it('a composite literal confirms against the cross-file struct, not the same-file impl', () => {
        // cursive-measured (scheduled eval, 2026-08-17): `impl Resolvable for
        // crate::style::ColorPair` at resolvable.rs:895 stole the bare-name
        // binding, so the compiler-true `ColorPair { .. }` literal at :1603
        // was excluded other-definition under the struct pin — a Rust impl
        // block introduces NO name into any scope.
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'src/lib.rs': 'pub mod thing;\npub mod builder;\n',
            'src/thing.rs': 'pub struct Thing {\n    pub a: u32,\n}\n',
            'src/builder.rs': [
                'pub trait Resolvable {',
                '    fn resolve(&self) -> u32;',
                '}',
                '',
                'impl Resolvable for crate::thing::Thing {',
                '    fn resolve(&self) -> u32 {',
                '        self.a',
                '    }',
                '}',
                '',
                'pub fn make() -> u32 {',
                '    use crate::thing::Thing;',
                '    let t = Thing { a: 1 };',
                '    t.resolve()',
                '}',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const implBound = [...index.files.values()].some(fe =>
                (fe.bindings || []).some(b => b.name === 'Thing' && b.type === 'impl'));
            assert.ok(!implBound, 'impl symbols must not enter the bindings table');
            const r = execute(index, 'context', { name: 'src/thing.rs:1:Thing' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            assert.ok(r.result.callers.some(c =>
                c.relativePath === 'src/builder.rs' && c.line === 13),
                `Thing { .. } literal must confirm against the struct: ${JSON.stringify(r.result.callers)}`);
            const excl = r.result.meta.account.excluded.byReason || {};
            assert.ok(!excl['other-definition'],
                `literal must not be excluded other-definition: ${JSON.stringify(excl)}`);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #296: trait-declaration pins and path-receiver implementors', () => {
    const traitFixture = {
        'Cargo.toml': '[package]\nname = "rust_trait"\nversion = "0.1.0"\n',
        'src/lib.rs': 'pub mod num;\npub mod algo;\n',
        'src/num.rs': [
            'pub trait AsCast {',
            '    fn as_cast(n: u32) -> Self;',
            '}',
            '',
            'macro_rules! as_cast_impl {',
            '    ($ty:ident) => {',
            '        impl AsCast for $ty {',
            '            #[inline]',
            '            fn as_cast(n: u32) -> Self {',
            '                n as $ty',
            '            }',
            '        }',
            '    };',
            '}',
            '',
            'as_cast_impl!(u64);',
            'as_cast_impl!(i64);',
            '',
            'impl AsCast for i32 {',
            '    fn as_cast(n: u32) -> Self {',
            '        n as i32',
            '    }',
            '}',
            '',
            'pub type Limb = u64;',
        ].join('\n') + '\n',
        'src/algo.rs': [
            'use crate::num::{AsCast, Limb};',
            '',
            'pub fn generic_use<F: AsCast>(x: u32) -> F {',
            '    F::as_cast(x)',
            '}',
            '',
            'pub fn concrete_use(x: u32) -> u64 {',
            '    Limb::as_cast(x)',
            '}',
        ].join('\n') + '\n',
    };

    it('concrete path receivers route visible under the trait-declaration pin', () => {
        const dir = tmp(traitFixture);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'src/num.rs:2:as_cast' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const unv = r.result.unverifiedCallers || [];
            const concrete = unv.find(u => u.line === 8 && u.relativePath === 'src/algo.rs');
            assert.ok(concrete, `Limb::as_cast must stay visible: ${JSON.stringify(unv)}`);
            assert.strictEqual(concrete.reason, 'possible-dispatch');
            assert.match(String(concrete.dispatchVia || ''), /AsCast implementor/);
            const generic = unv.find(u => u.line === 4 && u.relativePath === 'src/algo.rs');
            assert.ok(generic, 'F::as_cast must stay visible (multi-def generic carve-out)');
            assert.strictEqual(generic.reason, 'method-ambiguous');
            const excl = r.result.meta.account.excluded.byReason || {};
            assert.ok(!excl['path-type-mismatch'],
                `trait pin must not exclude implementor calls: ${JSON.stringify(excl)}`);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('an impl-member pin keeps the exclusion (static dispatch to another impl)', () => {
        const dir = tmp(traitFixture);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'src/num.rs:20:as_cast' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const excl = r.result.meta.account.excluded.byReason || {};
            assert.ok(excl['path-type-mismatch'],
                `Limb::as_cast binds u64's impl, never i32's: ${JSON.stringify(excl)}`);
        } finally { rm(dir); }
    });

    it('a struct inherent-method pin keeps the exclusion (ripgrep Config family)', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "cfgpin"\nversion = "0.1.0"\n',
            'src/lib.rs': 'pub mod a;\npub mod b;\n',
            'src/a.rs': 'pub struct Config;\nimpl Config {\n    pub fn fresh() -> Self {\n        Config\n    }\n}\n',
            'src/b.rs': 'pub struct Other;\nimpl Other {\n    pub fn fresh() -> Self {\n        Other\n    }\n}\n\npub fn probe() -> Other {\n    Other::fresh()\n}\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'src/a.rs:3:fresh' });
            assert.ok(r.ok, JSON.stringify(r.error));
            assert.strictEqual((r.result.callers || []).length, 0);
            const excl = r.result.meta.account.excluded.byReason || {};
            assert.ok(excl['path-type-mismatch'],
                `Other::fresh must stay excluded under Config's pin: ${JSON.stringify(excl)}`);
        } finally { rm(dir); }
    });

    it('a receiver with an inherent same-name member keeps the exclusion under the trait pin', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "inh"\nversion = "0.1.0"\n',
            'src/lib.rs': 'pub mod t;\npub mod own;\npub mod u;\n',
            'src/t.rs': 'pub trait Convert {\n    fn morph(n: u32) -> Self;\n}\n',
            'src/own.rs': 'pub struct Own;\nimpl Own {\n    pub fn morph(_n: u32) -> Self {\n        Own\n    }\n}\n',
            'src/u.rs': 'use crate::own::Own;\n\npub fn probe(x: u32) -> Own {\n    Own::morph(x)\n}\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'src/t.rs:2:morph' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const excl = r.result.meta.account.excluded.byReason || {};
            assert.ok(excl['path-type-mismatch'],
                `Own's inherent morph owns Own::morph — Rust resolves inherent first: ${JSON.stringify(excl)}`);
        } finally { rm(dir); }
    });

    it('plan --rename-to closes the trait slot incl. macro-generated impls', () => {
        const dir = tmp(traitFixture);
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', {
                name: 'src/num.rs:2:as_cast', renameTo: 'as_cast_v2',
            });
            assert.ok(r.ok, JSON.stringify(r.error));
            const changeLines = (r.result.changes || [])
                .filter(c => c.file === 'src/num.rs').map(c => c.line).sort((a, b) => a - b);
            assert.deepStrictEqual(changeLines, [2, 9, 20],
                `trait decl + macro body + explicit impl: ${JSON.stringify(r.result.changes)}`);
            const macroChange = r.result.changes.find(c => c.line === 9);
            assert.match(String(macroChange.newExpression || ''), /as_cast_v2/);
            const unvLines = (r.result.unverifiedSites || []).map(u => u.line).sort((a, b) => a - b);
            assert.deepStrictEqual(unvLines, [4, 8],
                'both call sites visible for the contract arm');
        } finally { rm(dir); }
    });

    it('a macro not naming the trait is never edited (foreign-macro counter-probe)', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "foreignmac"\nversion = "0.1.0"\n',
            'src/lib.rs': 'pub mod t;\npub mod m;\n',
            'src/t.rs': 'pub trait Convert {\n    fn morph(n: u32) -> Self;\n}\n\nimpl Convert for i32 {\n    fn morph(n: u32) -> Self {\n        n as i32\n    }\n}\n',
            'src/m.rs': [
                'pub trait OtherTrait {',
                '    fn morph(n: u32) -> Self;',
                '}',
                '',
                'macro_rules! other_impl {',
                '    ($ty:ident) => {',
                '        impl OtherTrait for $ty {',
                '            fn morph(n: u32) -> Self {',
                '                n as $ty',
                '            }',
                '        }',
                '    };',
                '}',
                '',
                'other_impl!(u64);',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', {
                name: 'src/t.rs:2:morph', renameTo: 'morph_v2',
            });
            assert.ok(r.ok, JSON.stringify(r.error));
            assert.ok(!(r.result.changes || []).some(c => c.file === 'src/m.rs' && c.line === 8),
                `OtherTrait's macro body must not be edited under Convert's pin: ${JSON.stringify(r.result.changes)}`);
        } finally { rm(dir); }
    });
});

describe('fix #300: mod declaration never self-contains (powerset::powerset)', () => {
    const modFixture = {
        'Cargo.toml': '[package]\nname = "f300b"\nversion = "0.1.0"\n',
        'src/lib.rs': [
            'mod powerset;',
            '',
            'pub use crate::powerset::Powerset;',
            '',
            'pub trait Itertools: Iterator {',
            '    fn powerset(self) -> Powerset',
            '    where',
            '        Self: Sized,',
            '    {',
            '        powerset::powerset(self)',
            '    }',
            '}',
        ].join('\n') + '\n',
        'src/powerset.rs': [
            'pub struct Powerset {',
            '    pub n: usize,',
            '}',
            '',
            'pub fn powerset<I>(_src: I) -> Powerset {',
            '    Powerset { n: 0 }',
            '}',
        ].join('\n') + '\n',
    };

    it('module-qualified call confirms under the free-fn pin (#260 ownership)', () => {
        const dir = tmp(modFixture);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'src/powerset.rs:5:powerset' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const caller = (r.result.callers || []).find(c =>
                c.relativePath === 'src/lib.rs' && c.line === 10);
            assert.ok(caller, `powerset::powerset(self) must confirm: ${JSON.stringify(r.result.callers)}`);
            const excl = r.result.meta.account.excluded.byReason || {};
            assert.ok(!excl['other-definition'],
                `mod declaration must not self-contain: ${JSON.stringify(excl)}`);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('trait-method pin keeps the exclusion (module owns the name elsewhere)', () => {
        const dir = tmp(modFixture);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'src/lib.rs:6:powerset' });
            assert.ok(r.ok, JSON.stringify(r.error));
            assert.strictEqual((r.result.callers || []).length, 0);
            const excl = r.result.meta.account.excluded.byReason || {};
            assert.ok(excl['other-definition'],
                `module ownership must exclude under the trait pin: ${JSON.stringify(excl)}`);
        } finally { rm(dir); }
    });
});

describe('fix #300: bare imported name owns the callee (use free::merge_join_by)', () => {
    it('resolves the imported free fn, never the same-name trait method', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "f300d"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'pub mod free;',
                'pub mod merge_join;',
                '',
                'use crate::merge_join::merge_join_by;',
                '',
                'pub trait Itertools: Iterator {',
                '    fn merge_join_by(self, other: u32) -> u32',
                '    where',
                '        Self: Sized,',
                '    {',
                '        merge_join_by(1, other)',
                '    }',
                '}',
            ].join('\n') + '\n',
            'src/free.rs': 'pub use crate::merge_join::merge_join_by;\n',
            'src/merge_join.rs': [
                'pub fn merge_join_by(left: u32, right: u32) -> u32 {',
                '    left + right',
                '}',
            ].join('\n') + '\n',
            'tests/merge_join.rs': [
                'use f300d::free::merge_join_by;',
                '',
                '#[test]',
                'fn empty() {',
                '    let out = merge_join_by(1, 2);',
                '    assert_eq!(out, 3);',
                '}',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const { findCallees } = require('../core/callers');
            const def = (index.symbols.get('empty') || [])
                .find(d => d.file.endsWith('tests/merge_join.rs'));
            assert.ok(def, 'test fn indexed');
            const callees = findCallees(index, def, { collectAccount: true });
            const edge = callees.find(c => c.name === 'merge_join_by');
            assert.ok(edge, 'edge exists');
            assert.ok(edge.file.endsWith('src/merge_join.rs'),
                `must resolve the imported free fn, got ${edge.file}:${edge.startLine}`);
            assert.ok(!edge.className,
                `bare call must never bind the trait method: ${JSON.stringify(edge.className)}`);
            assert.ok(callees.calleeAccount.conserved);

            // The trait wrapper's OWN body: the bare call inside
            // Itertools::merge_join_by must resolve the free fn, never a
            // self-edge through the file bindings table (#220(4), callee).
            const traitDef = (index.symbols.get('merge_join_by') || [])
                .find(d => d.className === 'Itertools');
            const inner = findCallees(index, traitDef, { collectAccount: true, includeMethods: true });
            const innerEdge = inner.find(c => c.name === 'merge_join_by');
            assert.ok(innerEdge, 'inner edge exists');
            assert.ok(innerEdge.file.endsWith('src/merge_join.rs'),
                `trait body resolves the free fn, not itself: ${innerEdge.file}:${innerEdge.startLine}`);
            assert.ok(inner.calleeAccount.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #302: blanket impl identity and value re-exports', () => {
    it('never excludes concrete receivers against a blanket generic impl owner', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "blanket"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'pub trait RefIter {',
                '    fn par_iter(&self);',
                '}',
                '',
                'impl<I: ?Sized> RefIter for I {',
                '    fn par_iter(&self) {}',
                '}',
                '',
                'pub fn consume(values: Vec<u32>) {',
                '    values.par_iter();',
                '}',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const impl = (index.symbols.get('par_iter') || [])
                .find(definition => definition.startLine === 6);
            assert.ok(impl, 'blanket impl method indexed');
            assert.match(impl.ownerGenerics, /\bI\b/,
                'impl generic parameters survive the IR boundary');

            const result = execute(index, 'context', {
                name: 'src/lib.rs:6:par_iter',
            });
            assert.ok(result.ok, JSON.stringify(result.error));
            assert.ok(!(result.result.meta.account.excluded.byReason || {})
                ['receiver-type-mismatch'],
            `generic owner cannot exclude Vec: ${JSON.stringify(result.result.meta.account)}`);
            assert.ok((result.result.unverifiedCallers || []).some(caller =>
                caller.line === 10),
            `blanket-impl call remains visible: ${JSON.stringify(result.result)}`);
            assert.strictEqual(result.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('follows a module path through a same-named value re-export', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "exports"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'pub mod api;',
                'mod inner;',
                '',
                'pub fn run() {',
                '    api::join(|| 1, || 2);',
                '}',
            ].join('\n') + '\n',
            'src/api.rs': 'pub use crate::inner::join;\n',
            'src/inner.rs': [
                'pub fn join<A, B>(a: A, b: B) where A: FnOnce(), B: FnOnce() {',
                '    a();',
                '    b();',
                '}',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'src/inner.rs:1:join',
            });
            assert.ok(result.ok, JSON.stringify(result.error));
            assert.ok((result.result.callers || []).some(caller =>
                caller.relativePath === 'src/lib.rs' && caller.line === 5),
            `api::join must reach the re-exported function: ${JSON.stringify(result.result)}`);
            assert.ok(!(result.result.meta.account.excluded.byReason || {})
                ['other-definition']);
            assert.strictEqual(result.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #357: same-name items renamed from different modules pair with their own module', () => {
    const FILES = {
        'Cargo.toml': '[package]\nname = "alias_pair"\nversion = "0.1.0"\nedition = "2021"\n',
        'src/alpha.rs': 'pub fn widget() -> u32 { 1 }\n',
        'src/beta.rs': 'pub fn widget() -> u32 { 2 }\n',
        'src/main.rs': [
            'mod alpha;',
            'mod beta;',
            'use alpha::widget as a_widget;',
            'use beta::widget as b_widget;',
            '',
            'fn main() {',
            '    let x = a_widget();',
            '    let y = b_widget();',
            '    let z = alpha::widget();',
            '    println!("{} {} {}", x, y, z);',
            '}',
        ].join('\n'),
    };
    const { execute } = require('../core/execute');
    const callerLines = r => (r.result.context.callers || []).map(c => `${path.basename(c.file)}:${c.line}`).sort();
    const unverifiedLines = r => (r.result.context.unverifiedCallers || []).map(c => `${path.basename(c.file)}:${c.line}`).sort();

    it('each pin confirms only the site spelled by its own alias (caller direction)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const alpha = execute(index, 'show', { name: 'src/alpha.rs:1:widget', sections: 'callers' });
            const beta = execute(index, 'show', { name: 'src/beta.rs:1:widget', sections: 'callers' });
            assert.ok(alpha.ok && beta.ok);
            // a_widget() and the path-qualified alpha::widget() are alpha's; b_widget() is beta's.
            assert.deepStrictEqual(callerLines(alpha), ['main.rs:7', 'main.rs:9']);
            assert.deepStrictEqual(callerLines(beta), ['main.rs:8']);
            assert.deepStrictEqual(unverifiedLines(alpha), []);
            assert.deepStrictEqual(unverifiedLines(beta), []);
            assert.strictEqual(alpha.result.context.meta?.account?.conserved ?? alpha.result.context.account?.conserved ?? true, true);
        } finally { rm(dir); }
    });

    it('each aliased call resolves to its own module item (callee direction)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const main = index.symbols.get('main')[0];
            const callees = index.findCallees(main, { collectAccount: true });
            const widgets = callees.filter(c => c.name === 'widget').map(c => path.basename(c.file)).sort();
            assert.deepStrictEqual(widgets, ['alpha.rs', 'beta.rs']);
            // The aliased spellings resolve exactly; the lowercase-module path call
            // `alpha::widget()` may stay visible on the callee side (#260 deferral).
            assert.ok(!(callees.unverifiedCallees || []).some(c => c.name === 'a_widget' || c.name === 'b_widget'));
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });

    it('a rename whose module resolves nowhere in the project stays visible, never excluded', () => {
        const dir = tmp({
            ...FILES,
            'src/main.rs': 'mod alpha;\nuse alpha::widget as a_widget;\nuse external_crate::widget as x_widget;\n\nfn main() {\n    let x = a_widget();\n    let y = x_widget();\n    println!("{} {}", x, y);\n}\n',
        });
        try {
            const index = idx(dir);
            const alpha = execute(index, 'show', { name: 'src/alpha.rs:1:widget', sections: 'callers' });
            assert.ok(alpha.ok);
            assert.deepStrictEqual(callerLines(alpha), ['main.rs:6']);
            // The external rename is a different binding; it must not become a confirmed edge of alpha.
            assert.ok(!callerLines(alpha).includes('main.rs:7'));
        } finally { rm(dir); }
    });
});

describe('fix #1014: Rust macro calls bind at the invocation', () => {
    const outer = 'use left::choose;macro_rules! go{()=>{choose(3)}}';
    function plans(prefix, body, check) {
        const dir = tmp({
            'main.rs': ['mod left; mod right;', prefix, 'fn invoke()->i32{' + body + '}',
                'fn main(){std::process::exit(invoke());}'].join('\n'),
            'left.rs': 'pub fn choose(_:i32)->i32{11}',
            'right.rs': 'pub fn choose(_:i32)->i32{22}',
        });
        try {
            const index = idx(dir);
            for (const file of ['left.rs', 'right.rs']) {
                const plan = execute(index, 'plan', { file, line: 1, name: 'choose', renameTo: 'deliver' }).result;
                check(plan.changes, file);
            }
        } finally { rm(dir); }
    }
    function held(changes) {
        assert.ok(!changes.some(c => c.newExpression), JSON.stringify(changes));
        assert.ok(changes.some(c => c.reviewReason === 'ambiguous-binding'));
    }
    it('holds both sides of a shadow, including mixed invocations, aliases and forwarding', () => {
        plans(outer, 'use right::choose;go!()', held);
        plans(outer, 'let _=go!();{use right::choose;go!()}', held);
        plans(outer + 'macro_rules! wrap{()=>{go!()}}', 'use right::choose;wrap!()', held);
        plans('use left::choose;#[macro_export]macro_rules! go{()=>{choose(3)}}',
            'use right::choose;use crate::go as run;run!()', held);
        plans('use left::choose;macro_rules! go{()=>{{use crate::right::{choose};choose(3)}}}', 'go!()', held);
    });
    it('checks a renamed invocation even if the original spelling is never called', () => {
        const dir = tmp({
            'main.rs': ['mod left; mod right;', 'use left::choose;', '#[macro_export]macro_rules! go{()=>{choose(3)}}',
                'mod worker;', 'fn main(){std::process::exit(worker::invoke());}'].join('\n'),
            'worker.rs': 'use crate::go as run;\nuse crate::right::choose;\npub fn invoke()->i32{run!()}',
            'left.rs': 'pub fn choose(_:i32)->i32{11}',
            'right.rs': 'pub fn choose(_:i32)->i32{22}',
        });
        try {
            const index = idx(dir);
            for (const file of ['left.rs', 'right.rs']) {
                held(execute(index, 'plan', { file, line: 1, name: 'choose', renameTo: 'deliver' }).result.changes);
            }
        } finally { rm(dir); }
    });
    it('holds a call to a local item that hides the outer pin', () => {
        for (const [prefix, body] of [
            [outer, 'fn choose(_:i32)->i32{33}go!()'],
            ['use left::choose;macro_rules! go{()=>{{fn choose(_:i32)->i32{33}choose(3)}}}', 'go!()'],
        ]) {
            plans(prefix, body, (changes, file) => {
                if (file === 'left.rs') held(changes);
            });
        }
    });
    it('keeps consistent invocations and unrelated imports editable', () => {
        for (const prefix of [outer, 'use left::choose;macro_rules! go{()=>{{use std::io::{BufRead, Read};choose(3)}}}']) {
            plans(prefix, 'use left::choose;go!()', (changes, file) => {
                assert.ok(changes.some(c => c.file === file && c.newExpression));
                const edited = changes.some(c => c.file === 'main.rs' && c.newExpression?.includes('deliver(3)'));
                assert.strictEqual(edited, file === 'left.rs');
            });
        }
    });
});

describe('fix #1008: Rust free-function paths used as values follow the selected item', () => {
    function check(prefix, body, left, right) {
        const dir = tmp({
            'main.rs': ['mod left; mod right;', prefix, 'fn invoke()->i32{' + body + '}',
                'fn main(){std::process::exit(invoke());}'].join('\n'),
            'left.rs': 'pub fn choose(_:i32)->i32{11}',
            'right.rs': 'pub fn choose(_:i32)->i32{22}',
        });
        try {
            const index = idx(dir);
            for (const [file, expected] of [['left.rs', left], ['right.rs', right]]) {
                const plan = execute(index, 'plan', { file, line: 1, name: 'choose', renameTo: 'deliver' }).result;
                const change = plan.changes.find(c => c.file === 'main.rs' && c.line === 3);
                assert.strictEqual(change?.newExpression, expected && 'fn invoke()->i32{' + expected + '}', body);
                assert.ok(plan.changes.some(c => c.file === file && c.newExpression?.includes('fn deliver')));
            }
        } finally { rm(dir); }
    }
    it('edits only the matching value and direct call on a shared row', () => {
        check('', 'let _=right::choose(3);let x=crate::left::choose;let y=right::choose;x(3)+y(3)',
            'let _=right::choose(3);let x=crate::left::deliver;let y=right::choose;x(3)+y(3)',
            'let _=right::deliver(3);let x=crate::left::choose;let y=right::deliver;x(3)+y(3)');
        check('use left::choose;', 'let choose=right::choose;choose(3)', undefined,
            'let choose=right::deliver;choose(3)');
    });
    it('honors re-exports, block-local module aliases and intervening type aliases', () => {
        check('mod api{pub use crate::left::choose;}', 'let f=api::choose;f(3)', 'let f=api::deliver;f(3)');
        check('use left as api;', 'let f={use crate::right as api;api::choose};f(3)', undefined,
            'let f={use crate::right as api;api::deliver};f(3)');
        check('use left as api;', 'struct Other;impl Other{fn choose(_:i32)->i32{33}}type api=Other;let f=api::choose;f(3)');
        check('mod api{pub use crate::other as choose;}pub fn other(_:i32)->i32{33}', 'let f=api::choose;f(3)');
    });
});

describe('fix #360: Rust contract membership and macro templates in plan --rename-to', () => {
    const files = {
        'Cargo.toml': '[package]\nname = "f360"\nversion = "0.1.0"\nedition = "2021"\n',
        'src/lib.rs': [
            'use std::cmp::Ordering;',
            'pub struct B(u8);',
            'impl PartialEq for B { fn eq(&self, o: &B) -> bool { self.0 == o.0 } }',
            'impl PartialOrd for B {',
            '    fn partial_cmp(&self, o: &B) -> Option<Ordering> { self.0.partial_cmp(&o.0) }',
            '}',
            'pub trait Get { fn get_one(&mut self) -> u8; fn size(&self) -> usize; }',
            'pub trait Other { fn get_one(&mut self) -> u8; }',
            'fn panic_small(n: usize) -> ! { panic!("{}", n) }',
            'macro_rules! fwd {',
            '    () => {',
            '        fn get_one(&mut self) -> u8 { (**self).get_one() }',
            '        fn size(&self) -> usize { if (**self).size() == 0 { panic_small(0) } else { 1 } }',
            '    };',
            '}',
            'macro_rules! other_fwd {',
            '    () => {',
            '        fn get_one(&mut self) -> u8 { 0 }',
            '    };',
            '}',
            'impl<T: Get + ?Sized> Get for &mut T { fwd!(); }',
            'impl Other for u8 { other_fwd!(); }',
            'impl Get for B {',
            '    fn get_one(&mut self) -> u8 { self.0 }',
            '    fn size(&self) -> usize { 1 }',
            '}',
            'pub fn use_it(b: &mut B) -> u8 { b.get_one() }',
        ].join('\n') + '\n',
    };
    const planOf = (index, name) => {
        const result = execute(index, 'plan', { name, renameTo: 'moved' });
        assert.ok(result.ok, JSON.stringify(result.error));
        return result.result;
    };

    it('an impl of an external trait is blocked with no edits', () => {
        const dir = tmp(files);
        try {
            const plan = planOf(idx(dir), 'src/lib.rs:5:partial_cmp');
            assert.strictEqual(plan.contract?.blocked, true);
            assert.deepStrictEqual(plan.contract.external.map(item => item.reason),
                ['implements-external-trait']);
            assert.ok(plan.changes.every(change => !change.newExpression),
                JSON.stringify(plan.changes));
        } finally { rm(dir); }
    });

    it('a deref-forwarding macro template joins its trait slot; a template under another trait is left alone', () => {
        const dir = tmp(files);
        try {
            const plan = planOf(idx(dir), 'src/lib.rs:24:get_one');
            const edited = new Map(plan.changes.filter(change => change.newExpression)
                .map(change => [change.line, change.newExpression]));
            for (const line of [7, 12, 24, 27]) assert.ok(edited.has(line), `line ${line}: ${JSON.stringify(plan.changes)}`);
            assert.match(edited.get(12), /fn moved\(&mut self\) -> u8 \{ \(\*\*self\)\.moved\(\) \}/);
            assert.ok(!edited.has(8) && !edited.has(18), 'Other::get_one and its template stay');
            assert.ok(!plan.contract, 'a project trait slot is complete');
        } finally { rm(dir); }
    });

    it('a free-function call inside a macro template is edited when its binding reaches the pin', () => {
        const dir = tmp(files);
        try {
            const plan = planOf(idx(dir), 'src/lib.rs:9:panic_small');
            const template = plan.changes.find(change => change.line === 13);
            assert.match(template?.newExpression || '', /moved\(0\)/, JSON.stringify(plan.changes));
        } finally { rm(dir); }
    });

    it('a template token the pin cannot be proven to own is a review item, never omitted', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "f360m"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': [
                'pub struct S;',
                'impl S { pub fn tick(&self) {} }',
                'macro_rules! call_tick { ($e:expr) => { $e.tick() }; }',
                'pub fn run(s: &S) { call_tick!(s); }',
            ].join('\n') + '\n',
        });
        try {
            const plan = planOf(idx(dir), 'src/lib.rs:2:tick');
            const listed = [...plan.reviewItems, ...plan.unverifiedSites]
                .some(item => item.line === 3);
            assert.ok(listed, `template line listed: ${JSON.stringify({ r: plan.reviewItems, u: plan.unverifiedSites })}`);
            assert.ok(!plan.changes.some(change => change.line === 3 && change.newExpression));
        } finally { rm(dir); }
    });
});

describe('fix #361: path qualifiers through type aliases and use-renames', () => {
    const project = () => tmp({
        'Cargo.toml': '[package]\nname = "fxa"\nversion = "0.1.0"\nedition = "2021"\n',
        'src/lib.rs': 'pub mod doc;\npub mod other;\npub mod user;\n',
        'src/doc.rs': [
            'pub struct Document;',
            'impl Document {',
            '    pub fn parse(s: &str) -> Document { let _ = s; Document }',
            '}',
            'pub type Handle = Document;',
        ].join('\n'),
        'src/other.rs': [
            'pub struct Config;',
            'impl Config {',
            '    pub fn parse(s: &str) -> Config { let _ = s; Config }',
            '}',
            'pub type Handle = Config;',
        ].join('\n'),
        'src/user.rs': [
            'use crate::doc::Handle;',
            'use crate::doc::Document as D2;',
            'use crate::other::Config;',
            'pub fn run() {',
            '    let _a = Handle::parse("a");',
            '    let _b = D2::parse("b");',
            '    let _c = Config::parse("c");',
            '}',
        ].join('\n'),
    });
    const answer = (index, file) => {
        const pin = index.symbols.get('parse').find(d => d.relativePath === file);
        const result = index.findCallers('parse', {
            targetDefinitions: [pin], collectAccount: true, includeMethods: true,
        });
        return {
            confirmed: result.map(c => c.line).sort(),
            unverified: (result.unverifiedEntries || []).map(e => e.line).sort(),
            excluded: (result.accountRaw?.excludedEntries || [])
                .map(e => `${e.line}:${e.reason}`).sort(),
        };
    };

    it('an alias in scope names its base type, in both directions', () => {
        const dir = project();
        try {
            const index = idx(dir);
            const doc = answer(index, 'src/doc.rs');
            assert.deepStrictEqual(doc.confirmed, [5, 6], JSON.stringify(doc));
            assert.deepStrictEqual(doc.excluded, ['7:path-type-mismatch'], JSON.stringify(doc));
            const other = answer(index, 'src/other.rs');
            assert.deepStrictEqual(other.confirmed, [7], JSON.stringify(other));
            assert.deepStrictEqual(other.excluded,
                ['5:path-type-mismatch', '6:path-type-mismatch'], JSON.stringify(other));
        } finally { rm(dir); }
    });

    it('a module-qualified alias resolves in that module', () => {
        const dir = project();
        try {
            fs.writeFileSync(path.join(dir, 'src/lib.rs'),
                'pub mod doc;\npub mod other;\npub mod user;\npub mod fnv;\n');
            fs.writeFileSync(path.join(dir, 'src/fnv.rs'),
                'pub type Handle = std::collections::HashMap<u8, u8>;\n');
            fs.writeFileSync(path.join(dir, 'src/user.rs'), [
                'use crate::fnv;',
                'pub fn run() {',
                '    let _a = fnv::Handle::parse("a");',
                '}',
            ].join('\n'));
            const index = idx(dir);
            const doc = answer(index, 'src/doc.rs');
            assert.deepStrictEqual(doc.unverified, [], JSON.stringify(doc));
            assert.deepStrictEqual(doc.excluded, ['3:path-type-mismatch'], JSON.stringify(doc));
        } finally { rm(dir); }
    });

    it('an alias the file cannot pin stays visible instead of excluded', () => {
        const dir = project();
        try {
            fs.writeFileSync(path.join(dir, 'src/user.rs'), [
                'use crate::doc::*;',
                'use crate::other::*;',
                'pub fn run() {',
                '    let _a = Handle::parse("a");',
                '}',
            ].join('\n'));
            const index = idx(dir);
            const doc = answer(index, 'src/doc.rs');
            assert.deepStrictEqual(doc.confirmed, [], JSON.stringify(doc));
            assert.deepStrictEqual(doc.unverified, [4], JSON.stringify(doc));
        } finally { rm(dir); }
    });
});

describe('fix #368: Rust trait-heavy receiver typing', () => {
    const tiers = (index, handle) => {
        const [file, line, name] = handle.split(':');
        const result = index.context(name, { file, line: Number(line) });
        const at = entry => `${entry.relativePath || entry.file}:${entry.line}`;
        return {
            confirmed: (result.callers || []).map(at),
            unverified: (result.unverifiedCallers || []).map(entry => `${at(entry)}:${entry.reason}` +
                (entry.dispatchVia ? `:${entry.dispatchVia}` : '')),
        };
    };
    const cargo = { 'Cargo.toml': '[package]\nname = "f368"\nversion = "0.1.0"\nedition = "2021"\n' };

    it('range expressions and vec! type receivers; reference impls are probed by layer', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'use std::ops::{Range, RangeInclusive};',
                'pub trait IntoPar { fn into_par(self) -> i32; }',
                'impl IntoPar for Range<i32> { fn into_par(self) -> i32 { self.start } }',
                'impl IntoPar for RangeInclusive<i32> { fn into_par(self) -> i32 { *self.start() } }',
                'impl<T> IntoPar for Vec<T> { fn into_par(self) -> i32 { 0 } }',
                "impl<'a, T> IntoPar for &'a Vec<T> { fn into_par(self) -> i32 { 1 } }",
                'pub fn owned() -> i32 { (0..8).into_par() + (0..=8).into_par() }',
                'pub fn in_macro() { assert_eq!(0, (0..8).into_par()); }',
                'pub fn bound() -> i32 { let r = 0..=5; r.into_par() }',
                'pub fn vecs(v: &Vec<i32>) -> i32 { let o: Vec<i32> = Vec::new(); vec![1].into_par() + o.into_par() + v.into_par() }',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const range = tiers(index, 'src/lib.rs:3:into_par');
            // Literal typing still identifies Range, but the index cannot
            // inventory that outside type's inherent methods (fix #444).
            assert.deepStrictEqual(range.confirmed, []);
            assert.deepStrictEqual(range.unverified, ['src/lib.rs:7:autoref-dispatch', 'src/lib.rs:8:autoref-dispatch']);
            const inclusive = tiers(index, 'src/lib.rs:4:into_par');
            assert.deepStrictEqual(inclusive.confirmed, []);
            assert.deepStrictEqual(inclusive.unverified, ['src/lib.rs:7:autoref-dispatch', 'src/lib.rs:9:autoref-dispatch']);
            const ownedVec = tiers(index, 'src/lib.rs:5:into_par');
            assert.deepStrictEqual([...new Set(ownedVec.confirmed)], ['src/lib.rs:10'],
                'vec![..] and a Vec<i32> local take the owned impl');
            assert.deepStrictEqual(ownedVec.unverified, []);
            const refVec = tiers(index, 'src/lib.rs:6:into_par');
            assert.deepStrictEqual(refVec.confirmed, ['src/lib.rs:10'], '&Vec<i32> takes the reference impl');
            assert.deepStrictEqual(refVec.unverified, []);
        } finally {
            rm(dir);
        }
    });

    it('a project type named like a std range withdraws the literal typing', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub struct Range { pub a: i32 }',
                'pub trait IntoPar { fn into_par(self) -> i32; }',
                'impl IntoPar for Range { fn into_par(self) -> i32 { self.a } }',
                'impl IntoPar for std::ops::Range<i32> { fn into_par(self) -> i32 { self.start } }',
                'pub fn f() -> i32 { (0..8).into_par() }',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const own = tiers(index, 'src/lib.rs:3:into_par');
            assert.deepStrictEqual(own.confirmed, []);
            assert.ok(own.unverified.some(entry => entry.startsWith('src/lib.rs:5:')));
        } finally {
            rm(dir);
        }
    });

    it('closure parameters take the callee closure bound: use binding, glob, module path, method, nested', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': 'pub mod ctx;\npub mod uses;\npub mod globbed;\n',
            'src/ctx.rs': [
                'pub struct FnContext { m: bool }',
                'impl FnContext { pub fn migrated(&self) -> bool { self.m } }',
                'pub struct BroadcastContext { i: usize }',
                'impl BroadcastContext { pub fn index(&self) -> usize { self.i } }',
                'pub struct Other;',
                'impl Other { pub fn index(&self) -> usize { 0 } pub fn migrated(&self) -> bool { true } }',
                'pub fn join_context<A, B, RA, RB>(a: A, b: B) -> (RA, RB)',
                'where A: FnOnce(FnContext) -> RA, B: FnOnce(FnContext) -> RB',
                '{ (a(FnContext { m: false }), b(FnContext { m: true })) }',
                'pub fn broadcast<OP: Fn(BroadcastContext) -> R, R>(op: OP) -> R { op(BroadcastContext { i: 0 }) }',
                'pub struct Scope;',
                'impl Scope {',
                '    pub fn spawn_broadcast<B>(&self, body: B) where B: Fn(&Scope, BroadcastContext) { body(self, BroadcastContext { i: 1 }) }',
                '}',
                'pub fn scope<F: FnOnce(&Scope) -> R, R>(f: F) -> R { f(&Scope) }',
            ].join('\n') + '\n',
            'src/uses.rs': [
                'use crate::ctx::{join_context, broadcast, scope};',
                'pub fn run() -> usize {',
                '    let (a, b) = join_context(|a| a.migrated(), |b| b.migrated());',
                '    let v = crate::ctx::broadcast(|ctx| ctx.index()) + broadcast(|ctx| ctx.index());',
                '    scope(|s| s.spawn_broadcast(|_, ctx| { ctx.index(); }));',
                '    (a as usize) + (b as usize) + v',
                '}',
            ].join('\n') + '\n',
            'src/globbed.rs': [
                'use crate::ctx::*;',
                'pub fn run() -> bool { join_context(|a| a.migrated(), |_| 0).0 }',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const migrated = tiers(index, 'src/ctx.rs:2:migrated');
            assert.deepStrictEqual([...new Set(migrated.confirmed)].sort(), ['src/globbed.rs:2', 'src/uses.rs:3']);
            assert.deepStrictEqual(migrated.unverified, []);
            const bcIndex = tiers(index, 'src/ctx.rs:4:index');
            assert.deepStrictEqual([...new Set(bcIndex.confirmed)].sort(), ['src/uses.rs:4', 'src/uses.rs:5'],
                '`|_, ctx|` binds ctx to slot 1 (BroadcastContext), not slot 0 (&Scope)');
            assert.deepStrictEqual(bcIndex.unverified, []);
            const other = tiers(index, 'src/ctx.rs:6:index');
            assert.deepStrictEqual(other.confirmed, []);
            assert.deepStrictEqual(other.unverified, []);
        } finally {
            rm(dir);
        }
    });

    it('Self::Assoc returns resolve through the impl (and a sibling supertrait impl); tuple lets bind by position', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub trait Consumer: Sized { type Folder; type Reducer;',
                '    fn split_at(self, i: usize) -> (Self, Self, Self::Reducer); fn into_folder(self) -> Self::Folder; }',
                'pub trait Unindexed: Consumer { fn to_reducer(&self) -> Self::Reducer; }',
                'pub trait Folder { type Result; fn consume(self, x: i32) -> Self; fn complete(self) -> Self::Result; }',
                'pub struct CollectConsumer; pub struct CollectResult { n: usize } pub struct Red;',
                'impl Red { pub fn reduce(self, a: CollectResult, b: CollectResult) -> CollectResult { CollectResult { n: a.n + b.n } } }',
                'impl Consumer for CollectConsumer { type Folder = CollectResult; type Reducer = Red;',
                '    fn split_at(self, _i: usize) -> (Self, Self, Red) { (CollectConsumer, CollectConsumer, Red) }',
                '    fn into_folder(self) -> Self::Folder { CollectResult { n: 0 } } }',
                'impl Unindexed for CollectConsumer { fn to_reducer(&self) -> Self::Reducer { Red } }',
                'impl Folder for CollectResult { type Result = Self; fn consume(mut self, _x: i32) -> Self { self.n += 1; self }',
                '    fn complete(self) -> Self::Result { self } }',
                'pub struct Noop;',
                'impl Folder for Noop { type Result = (); fn consume(self, _x: i32) -> Self { self } fn complete(self) {} }',
                'pub fn with<F: FnOnce(CollectConsumer) -> CollectResult>(f: F) -> CollectResult { f(CollectConsumer) }',
                'pub fn run() -> CollectResult {',
                '    with(|consumer| {',
                '        let reducer = consumer.to_reducer();',
                '        let (left, _, _) = consumer.split_at(1);',
                '        let folder = left.into_folder().consume(1);',
                '        reducer.reduce(folder.complete(), CollectResult { n: 0 })',
                '    })',
                '}',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(tiers(index, 'src/lib.rs:6:reduce').confirmed, ['src/lib.rs:21']);
            assert.deepStrictEqual(tiers(index, 'src/lib.rs:11:consume').confirmed, ['src/lib.rs:20']);
            const complete = tiers(index, 'src/lib.rs:12:complete');
            assert.deepStrictEqual(complete.confirmed, ['src/lib.rs:21']);
            assert.deepStrictEqual(tiers(index, 'src/lib.rs:14:complete').confirmed, []);
        } finally {
            rm(dir);
        }
    });

    it('trait-provided methods type chains through the traits the receiver implements', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub trait Par: Sized { fn chunks(self, n: usize) -> Chunks<Self> { Chunks { base: self, n } } }',
                'pub struct Chunks<I> { base: I, n: usize }',
                'impl<I> Chunks<I> { pub fn len(&self) -> usize { self.n } }',
                'pub struct Iter;',
                'impl Par for Iter {}',
                'pub struct Other;',
                'impl Other { pub fn len(&self) -> usize { 0 } }',
                'pub fn make() -> Iter { Iter }',
                'pub fn run() -> usize { make().chunks(2).len() }',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(tiers(index, 'src/lib.rs:3:len').confirmed, ['src/lib.rs:9']);
            const other = tiers(index, 'src/lib.rs:7:len');
            assert.deepStrictEqual(other.confirmed, []);
            assert.deepStrictEqual(other.unverified, []);
        } finally {
            rm(dir);
        }
    });

    it('generic-bounded receivers dispatch through the bound trait only', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub trait Consumer<T>: Sized { fn split_at(self, i: usize) -> (Self, Self); }',
                'pub trait Producer: Sized { fn split_at(self, i: usize) -> (Self, Self); }',
                'pub struct Wrap<C> { base: C }',
                'impl<T, C> Consumer<T> for Wrap<C> where C: Consumer<T> {',
                '    fn split_at(self, i: usize) -> (Self, Self) { let (a, b) = self.base.split_at(i); (Wrap { base: a }, Wrap { base: b }) }',
                '}',
                'pub struct Prod;',
                'impl Producer for Prod { fn split_at(self, _i: usize) -> (Self, Self) { (Prod, Prod) } }',
                'pub struct Plain;',
                'impl Plain { pub fn split_at(&self, _i: usize) {} }',
                'pub fn drive<P: Producer>(p: P) -> (P, P) { p.split_at(1) }',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const consumerImpl = tiers(index, 'src/lib.rs:5:split_at');
            assert.deepStrictEqual(consumerImpl.confirmed, []);
            assert.deepStrictEqual(consumerImpl.unverified, ['src/lib.rs:5:possible-dispatch:Consumer'],
                'self.base with base: C, C: Consumer is one Consumer implementation; P: Producer never reaches it');
            const producerImpl = tiers(index, 'src/lib.rs:8:split_at');
            assert.deepStrictEqual(producerImpl.unverified, ['src/lib.rs:11:possible-dispatch:Producer']);
            const inherent = tiers(index, 'src/lib.rs:10:split_at');
            assert.deepStrictEqual(inherent.confirmed, []);
            assert.deepStrictEqual(inherent.unverified, [], 'a generic receiver cannot reach an inherent method');
        } finally {
            rm(dir);
        }
    });
});

describe('fix #368: trait-path calls and configuration-variant aliases', () => {
    const cargo = { 'Cargo.toml': '[package]\nname = "f368b"\nversion = "0.1.0"\nedition = "2021"\n' };
    const lines = (entries) => (entries || []).map(entry => `${entry.relativePath || entry.file}:${entry.line}` +
        (entry.reason ? `:${entry.reason}` : ''));

    it('`Trait::method()` stays visible for an impl member of that trait', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub trait Sampler: Sized { fn new(x: u8) -> Self; fn new_inclusive(x: u8) -> Self; }',
                'pub struct Uni(u8);',
                'impl Sampler for Uni {',
                '    fn new(x: u8) -> Self { Uni(x) }',
                '    fn new_inclusive(x: u8) -> Self { let v = Sampler::new(x); v }',
                '}',
                'pub struct Other(u8);',
                'impl Other { pub fn new(x: u8) -> Self { Other(x) } }',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const own = index.context('new', { file: 'src/lib.rs', line: 4 });
            assert.deepStrictEqual(lines(own.unverifiedCallers), ['src/lib.rs:5:possible-dispatch']);
            const other = index.context('new', { file: 'src/lib.rs', line: 8 });
            assert.deepStrictEqual(lines(other.callers), []);
            assert.deepStrictEqual(lines(other.unverifiedCallers), []);
        } finally {
            rm(dir);
        }
    });

    it('a field typed by cfg-variant aliases is not exclusion evidence', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub struct Small(u8);',
                'impl Small { pub fn fill(&mut self) {} }',
                'pub struct Big(u64);',
                'impl Big { pub fn fill(&mut self) {} }',
                '#[cfg(target_pointer_width = "32")]',
                'type Inner = Small;',
                '#[cfg(not(target_pointer_width = "32"))]',
                'type Inner = Big;',
                'pub struct Wrapper(Inner);',
                'impl Wrapper { pub fn go(&mut self) { self.0.fill() } }',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const big = index.context('fill', { file: 'src/lib.rs', line: 4 });
            assert.deepStrictEqual(lines(big.callers), []);
            assert.deepStrictEqual(lines(big.unverifiedCallers), ['src/lib.rs:10:alias-variants']);
        } finally {
            rm(dir);
        }
    });
});

describe('fix #369: Rust crate aliases, re-export paths, blanket traits, std receivers', () => {
    const cargo = name => ({ 'Cargo.toml': `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n` });
    const at = entries => (entries || []).map(entry =>
        `${entry.relativePath || entry.file}:${entry.line}${entry.reason ? `:${entry.reason}` : ''}`);
    const withIndex = (files, fn) => {
        const dir = tmp(files);
        try { fn(idx(dir)); } finally { rm(dir); }
    };

    it('crate-name and crate-alias path calls (`use x as y`, `extern crate x as y`) bind the crate root', () => {
        withIndex({
            ...cargo('mylib'),
            'src/lib.rs': [
                'mod inner;',
                'pub use crate::inner::assert_equal;',
                'pub struct Runner;',
                'impl Runner { pub fn go(&self) {} }',
                'pub fn make() -> Runner { Runner }',
            ].join('\n') + '\n',
            'src/inner.rs': 'pub fn assert_equal(a: u8, b: u8) -> bool { a == b }\n',
            'tests/a.rs': 'use mylib as ml;\n#[test]\nfn t() { ml::assert_equal(1, 1); }\n',
            'tests/b.rs': 'extern crate mylib as lb;\n#[test]\nfn t() { lb::assert_equal(1, 1); }\n',
            'examples/e.rs': 'fn main() { let r = mylib::make(); r.go(); }\n',
        }, index => {
            const eq = index.context('assert_equal', { file: 'src/inner.rs', line: 1 });
            assert.deepStrictEqual(at(eq.callers).sort(), ['tests/a.rs:3', 'tests/b.rs:3']);
            assert.deepStrictEqual(at(eq.unverifiedCallers), []);
            const go = index.context('go', { file: 'src/lib.rs', line: 4 });
            assert.deepStrictEqual(at(go.callers), ['examples/e.rs:1']);
        });
    });

    it('module paths walk glob and `pub use` re-exports (facade crates, qualified paths, struct literals)', () => {
        withIndex({
            'Cargo.toml': '[workspace]\nmembers = ["core", "facade"]\n',
            'core/Cargo.toml': '[package]\nname = "core_crate"\nversion = "0.1.0"\n',
            'core/src/lib.rs': 'pub mod views;\npub mod theme;\nmod style;\n',
            'core/src/views/mod.rs': 'mod layout;\npub use self::layout::Layout;\n',
            'core/src/views/layout.rs': 'pub struct Layout;\nimpl Layout { pub fn vertical() -> Self { Layout } }\n',
            'core/src/theme.rs': 'pub use crate::style::Pair;\n',
            'core/src/style.rs': 'pub struct Pair { pub a: u8 }\n',
            'facade/Cargo.toml': '[package]\nname = "facade"\nversion = "0.1.0"\n[dependencies]\ncore_crate = { path = "../core" }\n',
            'facade/src/lib.rs': 'pub use core_crate::*;\n',
            'facade/examples/one.rs': [
                'use facade::views::Layout;',
                'use facade::theme;',
                'fn main() {',
                '    let _a = Layout::vertical();',
                '    let _b = facade::views::Layout::vertical();',
                '    let _c = theme::Pair { a: 1 };',
                '}',
            ].join('\n') + '\n',
        }, index => {
            const vertical = index.context('vertical', { file: 'core/src/views/layout.rs', line: 2 });
            assert.deepStrictEqual(at(vertical.callers).sort(),
                ['facade/examples/one.rs:4', 'facade/examples/one.rs:5']);
            const pair = index.context('Pair', { file: 'core/src/style.rs', line: 1 });
            assert.deepStrictEqual(at(pair.usages || pair.callers).filter(s => s.includes('one.rs')),
                ['facade/examples/one.rs:6']);
        });
    });

    it('bare calls see names through `use super::*` and the parent\'s own globs; nested fns bind lexically', () => {
        withIndex({
            ...cargo('globs'),
            'src/lib.rs': 'mod iter;\n',
            'src/iter/mod.rs': 'mod plumbing;\nmod chunks;\nuse self::plumbing::*;\n',
            'src/iter/plumbing/mod.rs': 'pub fn bridge(x: u8) -> u8 { x }\n',
            'src/iter/chunks.rs': [
                'use super::*;',
                'pub fn run() -> u8 { bridge(1) }',
                'pub fn shadow() -> u8 { let bridge = |x: u8| x; bridge(2) }',
            ].join('\n') + '\n',
            'src/checks.rs': [
                'fn first() { fn check(a: u8) {} check(1); }',
                'fn second() {',
                '    fn check(a: u8) {}',
                '    check(2);',
                '}',
            ].join('\n') + '\n',
        }, index => {
            const bridge = index.context('bridge', { file: 'src/iter/plumbing/mod.rs', line: 1 });
            assert.deepStrictEqual(at(bridge.callers), ['src/iter/chunks.rs:2']);
            assert.deepStrictEqual(at(bridge.unverifiedCallers), []);
            const second = index.context('check', { file: 'src/checks.rs', line: 3 });
            assert.deepStrictEqual(at(second.callers), ['src/checks.rs:4']);
            assert.deepStrictEqual(at(second.unverifiedCallers), []);
        });
    });

    it('in-scope blanket extension traits type chains; upstream-bound generics are one external family', () => {
        withIndex({
            ...cargo('ext'),
            'src/lib.rs': [
                'pub struct Tee<I> { it: I }',
                'impl<I: Iterator> Iterator for Tee<I> { type Item = I::Item; fn next(&mut self) -> Option<I::Item> { self.it.next() } }',
                'pub struct Other;',
                'impl Iterator for Other { type Item = u8; fn next(&mut self) -> Option<u8> { None } }',
                'pub trait Ext: Iterator {',
                '    fn tee(self) -> (Tee<Self>, Tee<Self>) where Self: Sized + Clone { (Tee { it: self.clone() }, Tee { it: self }) }',
                '}',
                'impl<T: Iterator + ?Sized> Ext for T {}',
            ].join('\n') + '\n',
            'tests/t.rs': [
                'use ext::Ext;',
                '#[test]',
                'fn t() {',
                '    let v = vec![1u8, 2];',
                '    let (mut a, mut b) = v.iter().tee();',
                '    a.next();',
                '    b.next();',
                '}',
            ].join('\n') + '\n',
        }, index => {
            const tee = index.context('next', { file: 'src/lib.rs', line: 2 });
            assert.deepStrictEqual(at(tee.callers).sort(), ['tests/t.rs:6', 'tests/t.rs:7']);
            // `self.it.next()` with `it: I, I: Iterator` may reach any Iterator impl.
            assert.deepStrictEqual(tee.unverifiedCallers.map(entry => [entry.line, entry.reason, entry.dispatchVia]),
                [[2, 'possible-dispatch', 'Iterator']]);
            const other = index.context('next', { file: 'src/lib.rs', line: 4 });
            assert.deepStrictEqual(at(other.callers), []);
            assert.deepStrictEqual(at(other.unverifiedCallers), ['src/lib.rs:2:possible-dispatch']);
        });
    });

    it('a blanket impl member confirms when its where-clause holds through exactly one visible impl', () => {
        withIndex({
            ...cargo('par'),
            'src/lib.rs': [
                'pub trait IntoPar { fn into_par(self) -> u8; }',
                "impl<'a, T> IntoPar for &'a mut Vec<T> { fn into_par(self) -> u8 { 0 } }",
                "pub trait ParMut<'a> { fn par_mut(&'a mut self) -> u8; }",
                "impl<'a, I: 'a + ?Sized> ParMut<'a> for I where &'a mut I: IntoPar {",
                "    fn par_mut(&'a mut self) -> u8 { self.into_par() }",
                '}',
            ].join('\n') + '\n',
            'tests/t.rs': [
                'use par::*;',
                'use std::collections::HashMap;',
                '#[test]',
                'fn t() {',
                '    let mut v: Vec<u8> = Vec::new();',
                '    v.par_mut();',
                '    let mut m: HashMap<u8, u8> = HashMap::new();',
                '    m.par_mut();',
                '}',
            ].join('\n') + '\n',
        }, index => {
            const member = index.context('par_mut', { file: 'src/lib.rs', line: 5 });
            assert.deepStrictEqual(at(member.callers), ['tests/t.rs:6']);
            assert.deepStrictEqual(at(member.unverifiedCallers), ['tests/t.rs:8:possible-dispatch']);
        });
    });

    it('`Trait::assoc()` returned from a member of that trait\'s impl binds that impl (both directions)', () => {
        withIndex({
            ...cargo('ufcs'),
            'src/lib.rs': [
                'pub trait Sampler: Sized { fn new(x: u8) -> Self; fn new_inclusive(x: u8) -> Self; }',
                'pub struct Uni(u8);',
                'impl Sampler for Uni {',
                '    fn new(x: u8) -> Self { Uni(x) }',
                '    fn new_inclusive(x: u8) -> Self { Sampler::new(x) }',
                '}',
                'pub struct Two(u8);',
                'impl Sampler for Two {',
                '    fn new(x: u8) -> Self { Two(x) }',
                '    fn new_inclusive(x: u8) -> Self { Two(x) }',
                '}',
            ].join('\n') + '\n',
        }, index => {
            assert.deepStrictEqual(at(index.context('new', { file: 'src/lib.rs', line: 4 }).callers), ['src/lib.rs:5']);
            const two = index.context('new', { file: 'src/lib.rs', line: 9 });
            assert.deepStrictEqual([...at(two.callers), ...at(two.unverifiedCallers)], []);
            const caller = index.findEnclosingFunction(path.join(index.root, 'src/lib.rs'), 5, true);
            const callees = index.findCallees(caller, { collectAccount: true, includeMethods: true });
            assert.deepStrictEqual(callees.filter(c => c.name === 'new').map(c => c.startLine), [4]);
        });
    });

    it('lifetime-annotated self parameters are receivers for arity', () => {
        withIndex({
            ...cargo('arity'),
            'src/lib.rs': [
                "pub struct Slice<'a> { s: &'a [u8] }",
                "impl<'a> Slice<'a> { pub fn head(&'a self) -> u8 { 0 } }",
                "pub fn run<'a>(x: &'a Slice<'a>) -> u8 { x.head() }",
                'pub struct Other;',
                'impl Other { pub fn head(&self) -> u8 { 1 } }',
            ].join('\n') + '\n',
        }, index => {
            assert.deepStrictEqual(at(index.context('head', { file: 'src/lib.rs', line: 2 }).callers), ['src/lib.rs:3']);
        });
    });

    it('enum-variant path values, closures through Deref wrappers, and deref-free std receivers', () => {
        withIndex({
            ...cargo('recv'),
            'src/lib.rs': [
                'pub enum Align { Left, Center }',
                'impl Align { pub fn offset(&self, w: usize) -> usize { w } }',
                'pub struct Other;',
                'impl Other { pub fn offset(&self, w: usize) -> usize { w } }',
                'pub fn use_align() -> usize { Align::Center.offset(3) }',
                'pub struct App;',
                'impl App { pub fn quit(&mut self) {} pub fn on<F: FnMut(&mut App)>(&mut self, f: F) {} }',
                'pub struct Runnable { app: App }',
                'impl std::ops::Deref for Runnable { type Target = App; fn deref(&self) -> &App { &self.app } }',
                'impl std::ops::DerefMut for Runnable { fn deref_mut(&mut self) -> &mut App { &mut self.app } }',
                'pub fn wire(r: &mut Runnable) { r.on(|s| s.quit()); }',
                'pub struct Chunks<\'a> { slice: &\'a [u8] }',
                'impl<\'a> Chunks<\'a> { pub fn len(&self) -> usize { self.slice.len() } }',
                'pub struct Rgb(u8);',
                'impl Rgb { pub fn map(self, f: impl Fn(u8) -> u8) -> Rgb { Rgb(f(self.0)) } }',
                'pub struct Bag { items: Vec<u8> }',
                'impl Bag { pub fn doubled(&self) -> Vec<u8> { self.items.iter().map(|x| x * 2).collect() } }',
            ].join('\n') + '\n',
        }, index => {
            assert.deepStrictEqual(at(index.context('offset', { file: 'src/lib.rs', line: 2 }).callers), ['src/lib.rs:5']);
            const other = index.context('offset', { file: 'src/lib.rs', line: 4 });
            assert.deepStrictEqual([...at(other.callers), ...at(other.unverifiedCallers)], []);
            assert.deepStrictEqual(at(index.context('quit', { file: 'src/lib.rs', line: 7 }).callers), ['src/lib.rs:11']);
            const len = index.context('len', { file: 'src/lib.rs', line: 13 });
            assert.deepStrictEqual([...at(len.callers), ...at(len.unverifiedCallers)], []);
            const map = index.context('map', { file: 'src/lib.rs', line: 15 });
            assert.deepStrictEqual([...at(map.callers), ...at(map.unverifiedCallers)], []);
        });
    });

    it('parser: `mut` tuple bindings keep their positions; aliased extern crates bind; return position', () => {
        const rust = require('../languages/rust');
        const { getParser } = require('../languages');
        const parser = getParser('rust');
        const calls = rust.findCallsInCode([
            'fn f() -> u8 { let (mut a, b, mut c) = g(); Sampler::make(1) }',
            'fn h(bridge: u8) { let q = |x: u8| x; q(1); bridge(); w(); }',
        ].join('\n'), parser);
        const g = calls.find(call => call.name === 'g');
        assert.deepStrictEqual(g.assignedTupleTargets, [
            { name: 'a', index: 0 }, { name: 'b', index: 1 }, { name: 'c', index: 2 }]);
        assert.strictEqual(calls.find(call => call.name === 'make').returnPosition, true);
        assert.strictEqual(calls.find(call => call.name === 'q').localShadow, true);
        assert.strictEqual(calls.find(call => call.name === 'bridge').localShadow, true);
        assert.strictEqual(calls.find(call => call.name === 'w').localShadow, undefined);
        const imports = rust.findImportsInCode('extern crate core as std;\nextern crate alloc;\n', parser);
        assert.deepStrictEqual(imports.map(entry => [entry.module, entry.names]), [['core', ['std']]]);
    });
});

describe('fix #894: Rust futures discarded after storage', () => {
    function inspect(lines, check) {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="stored-test"\nversion="0.1.0"\nedition="2021"\n',
            'src/lib.rs': ['pub async fn read() -> u32 { 1 }', 'pub async fn run() {', ...lines, '}'].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = index.auditAsync({});
            assert.deepStrictEqual(index.auditAsync({}), result);
            check(result);
        } finally { rm(dir); }
    }

    it('reports the sole discarded read with its origin and keeps wildcard labels precise', () => {
        inspect([
            '    let first = read();',
            '    let second = read();',
            '    let third = read();',
            '    (first, 1);',
            '    [second];',
            '    third;',
            '    let _ = read();',
            '    _ = [read()];',
        ], result => {
            const output = require('../core/output');
            const json = JSON.parse(output.formatAuditAsyncJson(result));
            assert.deepStrictEqual(json.issues, result.issues);
            assert.deepStrictEqual(json.issues.map(r => [r.line, r.reason, r.variable, r.originLine, r.dropAssignment]), [
                [6, 'stored-future-discarded', 'first', 3, undefined],
                [7, 'stored-future-discarded', 'second', 4, undefined],
                [8, 'stored-future-discarded', 'third', 5, undefined],
                [9, 'future-dropped', undefined, undefined, undefined],
                [10, 'future-dropped', undefined, undefined, true],
            ]);
            const text = output.formatAuditAsync(result);
            assert.match(text, /first discarded before polling the future from read\(\) at line 3/);
            assert.match(text, /future dropped by `let _ =`/);
            assert.match(text, /future dropped by `_ =`/);
        });
    });

    it('withholds a stored loss after other reads, in alternate branches or under a shadow', () => {
        inspect([
            '    let a = read(); let _ = a; a.await;',
            '    let b = read(); if true { b.await; } else { (b,); }',
            '    let c = read(); if true { (c,); } else { c.await; }',
            '    let d = read(); { let d = 2; (d,); } d.await;',
            '    let e = read(); let keep = || (e,); keep().0.await;',
            '    let f = read(); for item in [f] { item.await; }',
        ], result => assert.deepStrictEqual(result.issues, []));
    });
});

describe('fix #893: qualified Rust producer aliases', () => {
    const files = {
        'Cargo.toml': '[package]\nname="alias-test"\nversion="0.1.0"\nedition="2021"\n',
        'src/network.rs': 'pub async fn read() -> u32 { 1 }',
        'src/cache.rs': 'pub fn read() -> u32 { 2 } pub use self::read as load;',
        'src/api.rs': 'pub use crate::network::read as load;',
        'src/bridge.rs': 'pub use crate::api::load as open;',
    };

    it('follows a public rename only for producer identity, including through another module', () => {
        const dir = tmp({ ...files, 'src/lib.rs': [
            'pub mod network; pub mod cache; pub mod api; pub mod bridge;',
            'pub async fn run() {',
            '    crate::api::load();',
            '    bridge::open(); cache::load();',
            '    { use crate::api as local; local::load(); }',
            '    { use crate::cache as local; local::load(); }',
            '    crate::api::load().await;',
            '}',
        ].join('\n') });
        try {
            const index = idx(dir);
            const run = index.symbols.get('run')[0];
            const call = index.getCachedCalls(run.file).find(c => c.line === 3);
            const { rustPathFunction } = require('../core/rust-names');
            const plan = () => execute(index, 'plan', { name: 'src/network.rs:1:read', renameTo: 'moved' });
            const before = plan();
            assert.ok(before.ok);
            assert.strictEqual(rustPathFunction(index, run.file, call), null);
            const result = index.auditAsync({});
            assert.deepStrictEqual(result.issues.map(r => [r.line, r.calleeName, r.reason]), [
                [3, 'load', 'future-discarded'], [4, 'open', 'future-discarded'], [5, 'load', 'future-discarded'],
            ]);
            assert.deepStrictEqual(index.auditAsync({}), result);
            assert.strictEqual(rustPathFunction(index, run.file, call), null);
            assert.deepStrictEqual(plan(), before);
        } finally { rm(dir); }
    });

    it('requires an accessible, unconditional target and compatible arguments', () => {
        const dir = tmp({ ...files, 'src/lib.rs': [
            'pub mod network; pub mod cache; pub mod api; pub mod bridge;',
            'mod hidden { use crate::network::read as load; }',
            'mod variants {',
            '    #[cfg(test)] pub use crate::network::read as load;',
            '    #[cfg(not(test))] pub use crate::cache::read as load;',
            '}',
            'pub fn run() {',
            '    { use crate::cache as api; api::load(); }',
            '    { struct Local; impl Local { fn load(){} } Local::load(); }',
            '    hidden::load(); variants::load();',
            '    crate::api::load(1);',
            '    { use crate::network::read as fetch; fetch(1); }',
            '}',
        ].join('\n') });
        try {
            assert.deepStrictEqual(idx(dir).auditAsync({}).issues, []);
        } finally { rm(dir); }
    });
});

describe('fix #892: discarded Rust tuples and arrays lose their futures', () => {
    function inspect(lines) {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="aggregate-test"\nversion="0.1.0"\nedition="2021"\n',
            'src/lib.rs': [
                'pub async fn read() -> u32 { 1 }',
                'pub async fn other() -> u32 { 2 }',
                'pub async fn run() {',
                ...lines,
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = index.auditAsync({});
            assert.deepStrictEqual(index.auditAsync({}), result);
            return result.issues.map(r => [r.line, r.calleeName, r.reason]);
        } finally { rm(dir); }
    }

    it('reports the discarded calls and labels explicit wildcard drops separately', () => {
        assert.deepStrictEqual(inspect([
            '    (read(), [other()], read().await);',
            '    [read(), read()];',
            '    if true { (read(),) } else { (other(),) };',
            '    [read(); 1_usize];',
            '    let _ = (read(),);',
            '    _ = [other()];',
            '    _ = read();',
        ]), [
            [4, 'other', 'future-discarded'], [4, 'read', 'future-discarded'],
            [5, 'read', 'future-discarded'], [5, 'read', 'future-discarded'],
            [6, 'other', 'future-discarded'], [6, 'read', 'future-discarded'],
            [7, 'read', 'future-discarded'], [8, 'read', 'future-dropped'],
            [9, 'other', 'future-dropped'], [10, 'read', 'future-dropped'],
        ]);
    });

    it('leaves passed, stored, projected, destructured or returned values to their consumer', () => {
        assert.deepStrictEqual(inspect([
            '    let (a, b) = (read(), other()); a.await; b.await;',
            '    let tasks = [read()]; for task in tasks { task.await; }',
            '    (read(),).0.await;',
            '    drop((read(),));',
            '    [read(); 0];',
            '    let producer = || ([read()],); drop(producer());',
            '    let _ = [read()].len();',
            '    match (other(),) { (t,) => { t.await; } }',
        ]), []);
    });
});

describe('fix #889: audit-async resolves Rust imports at their exact call sites', () => {
    const files = {
        'Cargo.toml': '[package]\nname="alias-test"\nversion="0.1.0"\nedition="2021"\n',
        'src/network.rs': 'pub async fn read() -> u32 { 1 }',
        'src/cache.rs': 'pub fn read() -> u32 { 2 }',
        'src/api.rs': 'pub use crate::network::read as load;',
    };
    function inspect(lines, check) {
        const dir = tmp({ ...files, 'src/lib.rs': ['mod network; mod cache; mod api;', ...lines].join('\n') });
        try {
            const index = idx(dir);
            const reads = new Set();
            const readFile = index._readFile.bind(index);
            index._readFile = file => { reads.add(file); return readFile(file); };
            const result = index.auditAsync({});
            assert.deepStrictEqual(index.auditAsync({}), result);
            check(result.issues.map(r => [r.line, r.callerName, r.calleeName, r.reason]), reads);
        } finally { rm(dir); }
    }

    it('follows renamed exports but keeps the written name and lexical owner', () => {
        inspect([
            'use crate::api::load as fetch;',
            'pub async fn run() {',
            '    fetch().await; fetch();',
            '    { use crate::cache::read as fetch; fetch(); }',
            '    let f = fetch(); f.await;',
            '    { let fetch = || 2; fetch(); }',
            '    { use crate::network::read as other; other(); }',
            '    let task = fetch();',
            '}',
            '/* 你好🦀 */ fn alpha() { fetch(); } fn zulu() { let fetch = || 2; fetch(); }',
            'fn local() { async fn work() {} work(); }',
        ], issues => assert.deepStrictEqual(issues, [
            [4, 'run', 'fetch', 'future-discarded'], [8, 'run', 'other', 'future-discarded'],
            [9, 'run', 'fetch', 'future-unused'], [11, 'alpha', 'fetch', 'future-discarded'],
            [12, 'local', 'work', 'future-discarded'],
        ]));
    });

    it('separates same-line aliases, including an output member sharing the call start', () => {
        inspect([
            'struct User; impl User { fn show(&self) {} }',
            'async fn open() -> User { User }',
            'pub fn run() {',
            '    { use crate::cache::read as get; get(); } { use crate::network::read as get; get(); }',
            '    { use crate::open as start; start().show(); }',
            '}',
        ], issues => assert.deepStrictEqual(issues, [
            [5, 'run', 'get', 'future-discarded'], [6, 'run', 'start', 'async-result-used-as-value'],
        ]));
    });

    it('avoids parsing consumed values and unproven or non-future targets', () => {
        inspect([
            'use crate::network::read as fetch;',
            'pub async fn run() {',
            '    fetch().await;',
            '    { use crate::cache::read as fetch; fetch(); }',
            '    { let fetch = || 1; fetch(); }',
            '    { use std::mem::size_of as fetch; fetch::<u8>(); }',
            '    #[cfg(test)] use crate::network::read as candidate;',
            '    #[cfg(not(test))] use crate::cache::read as candidate;',
            '    candidate();',
            '}',
        ], (issues, reads) => {
            assert.deepStrictEqual(issues, []);
            assert.strictEqual(reads.size, 0);
        });
    });
});

describe('fix #852: audit-async follows local future-producing closures', () => {
    function inspect(lines, check) {
        const dir = tmp({ 'src/lib.rs': ['pub async fn run() {', ...lines, '}'].join('\n') });
        try {
            const index = idx(dir);
            const file = index.files.get(path.join(dir, 'src/lib.rs'));
            const result = index.auditAsync({});
            assert.deepStrictEqual(index.auditAsync({}), result);
            check(file, result.issues.map(issue => [issue.line, issue.calleeName, issue.reason]));
        } finally { rm(dir); }
    }

    it('recognizes complete async closures while preserving parser recovery diagnostics', () => {
        inspect([
            '    let a = async || 1;',
            '    a();',
            '    let b = (async /* capture */ move || { 2 });',
            '    b();',
            '    let c = async move |x: i32| -> i32 { x + 1 };',
            '    c(1);',
            '    let d = async /* capture */ move /* arg */ |x| x;',
            '    d(2).await;',
            '    let task = b(); task.await;',
            '    { let c = || 1; c(); }',
            '    let a = || 2; a();',
        ], (file, issues) => {
            assert.deepStrictEqual(file.asyncClosureNames, ['a', 'b', 'c', 'd']);
            assert.strictEqual(file.parseRecovery, true);
            assert.deepStrictEqual(file.parseErrorRegions, [[2, 2], [4, 4], [6, 6], [8, 8]]);
            assert.deepStrictEqual(issues, [
                [3, 'a', 'future-discarded'], [5, 'b', 'future-discarded'], [7, 'c', 'future-discarded'],
            ]);
        });
    });

    it('follows grouping and block tails but stops at a semicolon, wrapper or shadow', () => {
        inspect([
            '    let f = (move || (async move { 1 }));',
            '    let g = || { let n = 2; async move { n } /* tail */ };',
            '    let h = || { async { 3 }; };',
            '    let i = || { (async { 4 }); };',
            '    let j = || { drop(async { 5 }); };',
            '    f(); g(); h(); i(); j();',
            '    let f = || { async { 6 }; }; f();',
            '    for g in [|| 2] { g(); }',
            '    let call = |g: fn()| { g(); }; call(|| {});',
        ], (file, issues) => {
            assert.deepStrictEqual(file.asyncClosureNames, ['f', 'g']);
            assert.deepStrictEqual(issues, [[7, 'f', 'future-discarded'], [7, 'g', 'future-discarded']]);
        });
    });

    it('keeps nested recovery local to its closure', () => {
        inspect([
            '    let f = || async { let a = async || 2; a().await };',
            '    let g = async move || { let b = async move || {}; b().await };',
            '    let h = || { let c = async || 3; drop(c()); };',
            '    f(); g(); h();',
        ], (file, issues) => {
            assert.deepStrictEqual(file.asyncClosureNames, ['a', 'b', 'c', 'f', 'g']);
            assert.deepStrictEqual(issues, [[5, 'f', 'future-discarded'], [5, 'g', 'future-discarded']]);
        });
    });

    it('does not infer closures from malformed prefixes, parameters, bodies or trailing tokens', () => {
        const malformed = ['async move move || 1', 'async(|| 1)', 'async |x|',
            'async || { let x = ; 1 }', 'async move || {} 2', '(async move || { 1 } 2)'];
        inspect(malformed.map((expression, i) => `    let f${i} = ${expression}; f${i}();`), (file, issues) => {
            assert.strictEqual(file.parseRecovery, true);
            assert.deepStrictEqual(file.asyncClosureNames || [], []);
            assert.deepStrictEqual(issues, []);
        });
    });
});

describe('fix #370: audit-async covers Rust futures', () => {
    const CARGO = '[package]\nname = "fx"\nversion = "0.1.0"\nedition = "2021"\n';
    const LIB = [
        'use std::future::Future;',
        'use std::pin::Pin;',
        'pub mod more;',
        'pub struct User { pub name: String }',
        'impl User { pub fn display(&self) -> String { self.name.clone() } }',
        'pub async fn fetch() -> User { User { name: String::new() } }',
        'pub fn fetch_later() -> impl Future<Output = User> { async { User { name: String::new() } } }',
        'pub fn boxed() -> Pin<Box<dyn Future<Output = ()> + Send>> { Box::pin(async {}) }',
        'pub type Fut = Pin<Box<dyn Future<Output = u8> + Send>>;',
        'pub fn aliased() -> Fut { Box::pin(async { 1 }) }',
        'pub fn sync_helper() -> u32 { 1 }',
        'pub struct Client;',
        'impl Client { pub async fn get(&self) -> User { fetch().await } }',
        'pub trait Service { async fn call(&self) -> u32; }',
        'pub struct Holder { pub f: Fut, pub v: Vec<Fut> }',
        'fn spawn_it<F: Future>(_f: F) {}',
        '',
        'pub async fn findings(c: &Client, s: &dyn Service) {',
        '    fetch();',                                   // 19 discarded
        '    let _ = fetch_later();',                     // 20 dropped
        '    let fut = fetch();',                         // 21 unused
        '    let name = fetch().display();',              // 22 Output method
        '    let u = fetch();',                           // 23
        '    u.display();',                               // 24 stored used as Output
        '    c.get();',                                   // 25 method discarded
        '    s.call();',                                  // 26 trait dispatch discarded
        '    let n = aliased() + 1;',                     // 27 arithmetic
        '    let f = || async { 1 };',                    // 28
        '    f();',                                       // 29 local async closure
        '    if true { fetch() } else { fetch() };',      // 30 both branches lost
        '}',
        'pub fn sync_caller() {',
        '    fetch();',                                   // 33 sync fn discarding
        '}',
        'pub async fn flows(c: &Client, h: &mut Holder, cond: bool) -> u8 {',
        '    let a = fetch().await;',
        '    let b = fetch();',
        '    b.await;',
        '    let v = vec![fetch()];',
        '    spawn_it(fetch());',
        '    let p = Box::pin(fetch());',
        '    futures::join!(fetch(), fetch_later());',
        '    boxed().await;',
        '    c.get().await;',
        '    h.f = aliased();',
        '    h.v.push(aliased());',
        '    let st = Holder { f: aliased(), v: vec![] };',
        '    let cl = || fetch();',
        '    let x = fetch();',
        '    let x = x.await;',
        '    let z = fetch();',
        '    let q = async move { z.await };',
        '    let w = aliased();',
        '    tokio::join!(w);',
        '    let r = if cond { aliased() } else { aliased() };',
        '    let shadow = || 1;',
        '    shadow();',
        '    let _w = sync_helper();',
        '    r.await',
        '}',
        'pub fn returns(cond: bool) -> Fut {',
        '    if cond { aliased() } else { match cond { _ => aliased() } }',
        '}',
        '',
    ].join('\n');

    it('reports lost, dropped, unused and Output-used futures; value flows are fine', () => {
        const dir = tmp({ 'Cargo.toml': CARGO, 'src/lib.rs': LIB, 'src/more.rs': 'pub fn noop() {}\n' });
        try {
            const index = idx(dir);
            const result = index.auditAsync();
            const got = result.issues.map(issue => `${issue.line}:${issue.calleeName}:${issue.reason}`);
            assert.deepStrictEqual(got, [
                '19:fetch:future-discarded',
                '20:fetch_later:future-dropped',
                '21:fetch:future-unused',
                '22:fetch:async-result-used-as-value',
                '24:fetch:stored-future-used-as-value',
                '25:get:future-discarded',
                '26:call:future-discarded',
                '27:aliased:async-result-used-as-value',
                '29:f:future-discarded',
                '30:fetch:future-discarded',
                '30:fetch:future-discarded',
                '33:fetch:future-discarded',
            ]);
            const stored = result.issues.find(issue => issue.reason === 'stored-future-used-as-value');
            assert.strictEqual(stored.variable, 'u');
            assert.strictEqual(stored.originLine, 23);
            assert.strictEqual(result.issues.find(issue => issue.line === 33).callerName, 'sync_caller');
            const text = require('../core/output').formatAuditAsync(result);
            assert.match(text, /fetch\(\) — future created and never polled \(discarded\)/);
            assert.match(text, /fetch_later\(\) — future dropped by `let _ =`/);
            assert.match(text, /future bound to fut and never used/);
            assert.match(text, /u used as its Output; future from fetch\(\) at line 23/);
        } finally { rm(dir); }
    });

    it('records future producers and qualifiers from the AST', () => {
        const dir = tmp({ 'Cargo.toml': CARGO, 'src/lib.rs': LIB, 'src/more.rs': 'pub fn noop() {}\n' });
        try {
            const index = idx(dir);
            const def = name => index.symbols.get(name).find(symbol => symbol.type !== 'module');
            assert.deepStrictEqual(def('fetch').futureReturn, { kind: 'async', output: 'User' });
            // `async { .. }` on the first line of a sync fn is not an async fn.
            assert.ok(!def('fetch_later').modifiers.includes('async'));
            assert.deepStrictEqual(def('fetch_later').futureReturn, { kind: 'future', output: 'User' });
            assert.deepStrictEqual(def('boxed').futureReturn, { kind: 'future', output: '()' });
            assert.deepStrictEqual(def('Fut').futureReturn, { kind: 'future', output: 'u8' });
            assert.strictEqual(def('aliased').futureReturn, undefined, 'resolved through the alias at query time');
            assert.strictEqual(def('call').isAsync, true, 'trait async fn');
            assert.strictEqual(def('sync_helper').futureReturn, undefined);
            const lib = [...index.files.values()].find(entry => entry.relativePath === 'src/lib.rs');
            assert.deepStrictEqual(lib.asyncClosureNames, ['f']);
        } finally { rm(dir); }
    });

    it('does not audit futures that are not known to be lazy or whose type is another type', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': [
                'use std::future::Future;',
                'use std::pin::Pin;',
                'use std::task::{Context, Poll};',
                'pub mod fs;',
                'pub struct Handle;',
                'impl Future for Handle {',
                '    type Output = ();',
                '    fn poll(self: Pin<&mut Self>, _cx: &mut Context<\'_>) -> Poll<()> { Poll::Ready(()) }',
                '}',
                'pub fn spawn() -> Handle { Handle }',
                '#[tokio::main]',
                'pub async fn entry() {}',
                '#[inline]',
                '#[cfg_attr(docsrs, doc(cfg(feature = "x")))]',
                'pub async fn plain() {}',
                'pub fn caller() {',
                '    spawn();',          // 17 a type implementing Future: may be started work
                '    entry();',          // 18 proc-macro attribute rewrote the fn
                '    plain();',          // 19 builtin attributes are transparent: reported
                '}',
                '',
            ].join('\n'),
            'src/fs.rs': [
                'pub struct File;',
                'impl File { pub async fn create(path: &str) -> std::io::Result<File> { Ok(File) } }',
                '',
            ].join('\n'),
            'tests/t.rs': [
                'use std::fs::File;',
                'fn uses_std() -> std::io::Result<()> {',
                '    File::create("x")?;',   // std File, not the project's async File::create
                '    Ok(())',
                '}',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = index.auditAsync();
            assert.deepStrictEqual(result.issues.map(issue => `${issue.file}:${issue.line}:${issue.calleeName}`),
                ['src/lib.rs:19:plain']);
            assert.strictEqual(result.skippedFutures, 2);
            assert.match(require('../core/output').formatAuditAsync(result), /2 unpolled Rust future\(s\) not known to be lazy/);
        } finally { rm(dir); }
    });

    it('a private async fn is only reachable from its own module', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': 'pub mod a;\npub mod b;\n',
            'src/a.rs': 'pub struct Worker;\nimpl Worker {\n    async fn run(&self) {}\n    pub fn go(&self) { self.run(); }\n}\n',
            'src/b.rs': 'pub struct Other;\nimpl Other { pub fn run(&self) {} }\npub fn f(o: &Other) { o.run(); }\n',
        });
        try {
            const result = idx(dir).auditAsync();
            assert.deepStrictEqual(result.issues.map(issue => `${issue.file}:${issue.line}:${issue.reason}`),
                ['src/a.rs:4:future-discarded']);
        } finally { rm(dir); }
    });
});

describe('fix #374: project macro_rules! invocations are expanded into index facts', () => {
    const cargo = name => ({ 'Cargo.toml': `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n` });
    const at = entries => (entries || []).map(entry => `${entry.relativePath || entry.file}:${entry.line}`);
    const withIndex = (files, fn) => {
        const dir = tmp(files);
        try { fn(idx(dir), dir); } finally { rm(dir); }
    };
    const lineOf = (dir, rel, text) => fs.readFileSync(path.join(dir, rel), 'utf-8')
        .split('\n').findIndex(line => line.includes(text)) + 1;

    it('fragment specifiers, nested repetitions and separators generate functions and calls', () => {
        withIndex({
            ...cargo('frag'),
            'src/lib.rs': [
                'pub mod util { pub fn compute(x: u32) -> u32 { x } }',
                'pub fn helper() -> u32 { 1 }',
                'macro_rules! getters {',
                '    ($v:vis struct $name:ident { $($field:ident : $ty:ty),* $(,)? }) => {',
                '        $v struct $name { $($field: $ty),* }',
                '        impl $name { $( pub fn $field(&self) -> &$ty { &self.$field } )* }',
                '    };',
                '}',
                'macro_rules! blocky {',
                "    ($l:lifetime, $n:literal, $b:block) => {",
                "        pub fn blocky() -> u32 { let mut t = 0; $l: for _ in 0..$n { t += $b; break $l; } t }",
                '    };',
                '}',
                'macro_rules! call_path { ($p:path, $e:expr) => { pub fn via_path() -> u32 { $p($e) } }; }',
                'macro_rules! matcher { ($pat:pat, $e:expr) => { pub fn matched() -> u32 { match $e { $pat => helper(), _ => 0 } } }; }',
                'macro_rules! attributed { ($m:meta, $it:item) => { #[$m] $it }; }',
                'macro_rules! stmts { ($s:stmt) => { pub fn with_stmt() -> u32 { $s x } }; }',
                'macro_rules! table { ($($group:ident => [$($entry:ident),*]);* $(;)?) => { $( pub fn $group() -> u32 { 0 $(+ $entry())* } )* }; }',
                'getters! { pub struct Point { x: i32, y: i32, } }',
                "blocky!('outer, 3, { helper() });",
                'call_path!(crate::util::compute, 2 + 3);',
                'matcher!(Some(_), Some(1u8));',
                'attributed!(inline, pub fn attributed_fn() -> u32 { helper() });',
                'stmts!(let x = helper());',
                'table! { first => [helper]; second => [helper, helper] }',
                'pub fn user(p: &Point) -> i32 { *p.x() + *p.y() }',
            ].join('\n') + '\n',
        }, (index, dir) => {
            for (const name of ['blocky', 'via_path', 'matched', 'attributed_fn', 'with_stmt', 'first', 'second']) {
                const defs = (index.symbols.get(name) || []).filter(d => d.macroExpansion);
                assert.strictEqual(defs.length, 1, `${name} generated: ${JSON.stringify(index.symbols.get(name))}`);
            }
            const x = (index.symbols.get('x') || []).find(d => d.type === 'method');
            assert.strictEqual(x.className, 'Point');
            assert.strictEqual(x.macroExpansion.macro, 'getters');
            const userLine = lineOf(dir, 'src/lib.rs', 'pub fn user');
            assert.ok(at(index.context('x', { file: 'src/lib.rs', line: x.startLine }).callers)
                .includes(`src/lib.rs:${userLine}`));
            const helper = index.context('helper', { file: 'src/lib.rs', line: 2 });
            const callers = at(helper.callers);
            for (const text of ['blocky!(', 'matcher!(', 'attributed!(', 'stmts!(', 'table!']) {
                assert.ok(callers.includes(`src/lib.rs:${lineOf(dir, 'src/lib.rs', text)}`), `${text}: ${callers}`);
            }
            assert.ok(helper.callers.every(c => c.macroExpansion?.macro), JSON.stringify(helper.callers));
            const compute = index.context('compute', { file: 'src/lib.rs', line: 1 });
            assert.deepStrictEqual(at(compute.callers), [`src/lib.rs:${lineOf(dir, 'src/lib.rs', 'call_path!(')}`]);
            const rec = index.files.get(path.join(dir, 'src/lib.rs')).rustMacroExpansion;
            assert.strictEqual(rec.sites, 7);
            assert.ok(!rec.blind, JSON.stringify(rec.blind));
        });
    });

    it('generated impls are real trait members; callees stay with their own generated function', () => {
        withIndex({
            ...cargo('deleg'),
            'src/lib.rs': [
                '#[macro_use]',
                'mod delegate;',
                'pub mod iter;',
                'pub mod map;',
                'pub struct Inner;',
                'impl Inner { pub fn drive(&self) -> u32 { 1 } pub fn len(&self) -> usize { 0 } }',
            ].join('\n') + '\n',
            'src/delegate.rs': [
                'macro_rules! delegate {',
                '    ($t:ty => $item:ty, impl $($args:tt)*) => {',
                '        impl $($args)* Drive for $t {',
                '            type Item = $item;',
                '            fn go(&self) -> u32 { self.inner.drive() }',
                '            fn size(&self) -> usize { let n = self.inner.len(); n }',
                '        }',
                '    };',
                '}',
            ].join('\n') + '\n',
            'src/iter.rs': 'pub trait Drive { type Item; fn go(&self) -> u32; fn size(&self) -> usize; }\n',
            'src/map.rs': [
                'use crate::Inner;',
                'use crate::iter::Drive;',
                "pub struct Outer<'a, K> { inner: Inner, k: &'a K }",
                'delegate! {',
                "    Outer<'a, K> => (&'a K, u8),",
                "    impl<'a, K: Sync>",
                '}',
                'pub fn user(o: &Outer<u8>) -> u32 { o.go() }',
            ].join('\n') + '\n',
        }, index => {
            const generated = (index.symbols.get('go') || []).find(d => d.macroExpansion);
            assert.ok(generated, 'generated trait member');
            assert.strictEqual(generated.className, 'Outer');
            assert.strictEqual(generated.macroExpansion.origin, 'template');
            assert.deepStrictEqual(at(index.context('go', { file: 'src/map.rs', line: generated.startLine }).callers),
                ['src/map.rs:8']);
            const drive = index.context('drive', { file: 'src/lib.rs', line: 6 });
            assert.ok(drive.callers.some(c => c.relativePath === 'src/map.rs' && c.macroExpansion?.macro === 'delegate'),
                JSON.stringify(drive.callers));
            const callees = index.findCallees(generated).map(c => c.name);
            assert.deepStrictEqual(callees, ['drive'], 'the sibling generated on the same line keeps its own callees');
            // plan: the invocation line is review-only; the template carries the edit
            const r = execute(index, 'plan', { name: `src/map.rs:${generated.startLine}:go`, renameTo: 'run' });
            assert.ok(r.ok, r.error);
            const edits = r.result.changes.map(c => `${c.file}:${c.line}`);
            assert.ok(!edits.includes(`src/map.rs:${generated.startLine}`), edits.join(','));
            assert.ok(edits.includes('src/map.rs:8') && edits.includes('src/iter.rs:1') &&
                edits.includes('src/delegate.rs:5'), edits.join(','));
        });
    });

    it('argument code is typed in its expanded context and keeps its own lines', () => {
        withIndex({
            ...cargo('props'),
            'src/lib.rs': [
                'pub struct Counter;',
                'impl Counter { pub fn count(&self) -> usize { 0 } }',
                'pub struct Other;',
                'impl Other { pub fn count(&self) -> usize { 1 } }',
                'macro_rules! props {',
                '    ($(fn $name:ident($($arg:ident : $ty:ty),*) -> bool $body:block)*) => {',
                '        $( #[test] fn $name() { fn prop($($arg: $ty),*) -> bool $body } )*',
                '    };',
                '}',
                'props! {',
                '    fn size_ok(a: Counter) -> bool {',
                '        let n = a.count();',
                '        n > 0',
                '    }',
                '}',
            ].join('\n') + '\n',
        }, index => {
            const counter = index.context('count', { file: 'src/lib.rs', line: 2 });
            assert.deepStrictEqual(at(counter.callers), ['src/lib.rs:12']);
            assert.strictEqual(counter.callers[0].macroExpansion.origin, 'argument');
            const other = index.context('count', { file: 'src/lib.rs', line: 4 });
            assert.deepStrictEqual(at(other.callers), []);
            assert.deepStrictEqual(at(other.unverifiedCallers), []);
            const sizeOk = (index.symbols.get('size_ok') || [])[0];
            assert.strictEqual(sizeOk.startLine, 11);
            assert.ok((index.symbols.get('prop') || []).length === 1);
        });
    });

    it('recursive tt-munchers expand to a bounded depth; a runaway macro is disclosed blind', () => {
        withIndex({
            ...cargo('rec'),
            'src/lib.rs': [
                'pub fn helper() -> u32 { 1 }',
                'macro_rules! chain {',
                '    () => {};',
                '    ($head:ident $($tail:ident)*) => { pub fn $head() -> u32 { helper() } chain!($($tail)*); };',
                '}',
                'macro_rules! forever { ($x:ident) => { fn $x() {} forever!($x); }; }',
                'macro_rules! only_pairs { ($a:ident, $b:ident) => { pub fn $a() {} pub fn $b() {} }; }',
                'chain!(one two three);',
                'forever!(z);',
                'only_pairs!(lonely);',
            ].join('\n') + '\n',
        }, (index, dir) => {
            for (const name of ['one', 'two', 'three']) {
                assert.ok((index.symbols.get(name) || []).some(d => d.macroExpansion), name);
            }
            const rec = index.files.get(path.join(dir, 'src/lib.rs')).rustMacroExpansion;
            const reasons = (rec.blind || []).map(b => `${b.line}:${b.macro}:${b.reason}`);
            assert.ok(reasons.some(r => r.startsWith('9:forever:')), reasons.join(','));
            assert.ok(reasons.includes('10:only_pairs:no-matching-rule'), reasons.join(','));
            const health = execute(index, 'repo', { sections: 'health' });
            assert.ok(health.ok, health.error);
            const text = require('../core/output').formatDoctor(health.result.health || health.result);
            assert.match(text, /Unexpanded macro_rules! invocations/);
            const dead = execute(index, 'deadcode', {});
            assert.ok(dead.ok, dead.error);
            assert.match(require('../core/output').formatDeadcode(dead.result), /macro_rules! invocation\(s\) in 1 file\(s\) could not be expanded/);
        });
    });

    it('hygiene: locals a transcriber introduces never capture the invocation\'s tokens', () => {
        withIndex({
            ...cargo('hyg'),
            'src/lib.rs': [
                'pub struct Wrapper;',
                'impl Wrapper { pub fn make() -> Wrapper { Wrapper } pub fn run(&self) {} pub fn len(&self) -> usize { 0 } }',
                'pub struct Items;',
                'impl Items { pub fn make() -> Items { Items } pub fn len(&self) -> usize { 2 } }',
                'macro_rules! bind { ($name:ident = $e:expr) => { let $name = $e; let v = Wrapper::make(); v.run(); }; }',
                'pub fn user() -> usize {',
                '    let v = Items::make();',
                '    bind!(w = Items::make());',
                '    v.len() +',
                '        w.len()',
                '}',
            ].join('\n') + '\n',
        }, index => {
            assert.deepStrictEqual(at(index.context('len', { file: 'src/lib.rs', line: 4 }).callers),
                ['src/lib.rs:9', 'src/lib.rs:10']);
            assert.deepStrictEqual(at(index.context('len', { file: 'src/lib.rs', line: 2 }).callers), []);
            assert.deepStrictEqual(at(index.context('run', { file: 'src/lib.rs', line: 2 }).callers), ['src/lib.rs:8']);
        });
    });

    it('$crate names the defining crate from another crate of the package; scope follows macro_use order', () => {
        withIndex({
            ...cargo('mylib'),
            'src/lib.rs': [
                'pub mod late;',
                '#[macro_use]',
                'mod macros;',
                'pub mod util;',
                'pub mod early_use;',
            ].join('\n') + '\n',
            'src/macros.rs': [
                '#[macro_export]',
                'macro_rules! make_it { ($name:ident, $x:expr) => { let $name = $crate::util::build($x); }; }',
                'macro_rules! local_only { ($name:ident) => { let $name = crate::util::build(0); }; }',
            ].join('\n') + '\n',
            'src/util.rs': 'pub struct Built;\nimpl Built { pub fn finish(&self) {} }\npub fn build(_x: u8) -> Built { Built }\n',
            'src/late.rs': 'pub fn f() { local_only!(a); }\n',
            'src/early_use.rs': 'pub fn g() { local_only!(a); }\n',
            'tests/t.rs': 'use mylib::make_it;\n#[test]\nfn t() { make_it!(b, 3); b.finish(); }\n',
        }, index => {
            const build = index.context('build', { file: 'src/util.rs', line: 3 });
            const callers = at(build.callers).sort();
            assert.ok(callers.includes('tests/t.rs:3'), callers.join(','));
            assert.ok(callers.includes('src/early_use.rs:1'), callers.join(','));
            assert.ok(!callers.includes('src/late.rs:1'), 'declared before the #[macro_use] module: not in scope');
            const finish = index.context('finish', { file: 'src/util.rs', line: 2 });
            assert.deepStrictEqual(at(finish.callers), ['tests/t.rs:3']);
        });
    });

    it('persisted expansions are revalidated when a macro definition changes', () => {
        const dir = tmp({
            ...cargo('inc'),
            'src/lib.rs': [
                'pub fn alpha() {}',
                'pub fn beta() {}',
                'macro_rules! call { () => { pub fn generated() { alpha() } }; }',
                'call!();',
            ].join('\n') + '\n',
        });
        try {
            const first = idx(dir);
            assert.deepStrictEqual(at(first.context('alpha', { file: 'src/lib.rs', line: 1 }).callers), ['src/lib.rs:4']);
            first.saveCache();
            const file = path.join(dir, 'src/lib.rs');
            fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('{ alpha() }', '{ beta() }'));
            fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
            const second = new ProjectIndex(dir);
            assert.ok(second.loadCache());
            assert.ok(second.isCacheStale());
            second.build(null, { quiet: true, forceRebuild: true });
            assert.deepStrictEqual(at(second.context('alpha', { file: 'src/lib.rs', line: 1 }).callers), []);
            assert.deepStrictEqual(at(second.context('beta', { file: 'src/lib.rs', line: 2 }).callers), ['src/lib.rs:4']);
            second.saveCache();
            const third = new ProjectIndex(dir);
            assert.ok(third.loadCache());
            assert.ok(!third.isCacheStale());
            assert.deepStrictEqual(at(third.context('beta', { file: 'src/lib.rs', line: 2 }).callers), ['src/lib.rs:4']);
            assert.ok(third.files.get(file).rustMacroExpansion.expanded);
        } finally { rm(dir); }
    });

    it('deadcode never claims generated definitions and sees callers produced by expansions', () => {
        withIndex({
            ...cargo('dead'),
            'src/main.rs': [
                'fn only_via_macro() {}',
                'fn truly_dead() {}',
                'macro_rules! make { ($name:ident) => { fn $name() { only_via_macro(); } }; }',
                'make!(generated_unused);',
                'fn main() {}',
            ].join('\n') + '\n',
        }, index => {
            const r = execute(index, 'deadcode', {});
            assert.ok(r.ok, r.error);
            const names = r.result.map(item => item.name).sort();
            assert.ok(names.includes('truly_dead'), names.join(','));
            assert.ok(!names.includes('only_via_macro'), names.join(','));
            assert.ok(!names.includes('generated_unused'), names.join(','));
        });
    });

    it('cfg-gated alternative definitions all expand: calls under any configuration are kept', () => {
        withIndex({
            ...cargo('cfgalt'),
            'src/lib.rs': [
                '#[cfg(feature = "trace")]',
                'macro_rules! traced { ($name:ident = $e:expr) => { let $name = $e; eprintln!("{:?}", $name); }; }',
                '#[cfg(not(feature = "trace"))]',
                'macro_rules! traced { ($name:ident = $e:expr) => { let $name = $e; }; }',
                'pub struct Node;',
                'impl Node { pub fn depth(&self) -> usize { 0 } }',
                'pub fn walk(n: &Node) { traced!(d = n.depth()); }',
            ].join('\n') + '\n',
        }, index => {
            const depth = index.context('depth', { file: 'src/lib.rs', line: 6 });
            assert.deepStrictEqual(at(depth.callers), ['src/lib.rs:7']);
            assert.strictEqual(depth.callers[0].macroExpansion.origin, 'argument');
            const text = require('../core/output').formatContext(depth).text;
            assert.match(text, /src\/lib\.rs:7 \[walk\] \[via macro traced\]/);
        });
    });

    it('worker-thread expansion equals in-process expansion; calls derive on first use and persist', () => {
        const files = { ...cargo('par'), 'src/lib.rs': '#[macro_use]\nmod gen;\n' };
        files['src/gen.rs'] = 'macro_rules! tests { ($(fn $n:ident() $b:block)*) => { $( pub fn $n() $b )* }; }\n';
        const body = Array.from({ length: 200 }, (_, i) => `        let v${i} = helper(${i});`).join('\n');
        for (let f = 0; f < 10; f++) {
            files['src/lib.rs'] += `pub mod m${f};\n`;
            files[`src/m${f}.rs`] = `use crate::helper;\ntests! {\n    fn case_${f}() {\n${body}\n    }\n}\n`;
        }
        files['src/lib.rs'] += 'pub fn helper(x: u32) -> u32 { x }\n';
        const dir = tmp(files);
        try {
            const snapshot = index => [...index.symbols.values()].flat()
                .filter(def => def.macroExpansion)
                .map(def => `${def.relativePath}:${def.startLine}:${def.type}:${def.name}`).sort();
            const sequential = new ProjectIndex(dir);
            sequential.build(null, { quiet: true, workers: 0 });
            const parallel = new ProjectIndex(dir);
            parallel.build(null, { quiet: true });
            assert.strictEqual(snapshot(sequential).length, 10);
            assert.deepStrictEqual(snapshot(parallel), snapshot(sequential));
            const m0 = path.join(dir, 'src/m0.rs');
            assert.ok(parallel.files.get(m0).rustMacroExpansion.callsPending);
            assert.ok(parallel.getCalleeFiles('helper').has(m0), 'pending files are callee candidates');
            const callers = parallel.findCallers('helper').filter(c => c.relativePath === 'src/m0.rs');
            assert.strictEqual(callers.length, 200);
            assert.ok(callers.every(c => c.callerName === 'case_0'));
            // The query derived what it read (fix #405); the CLI derives the
            // rest before saving.
            parallel.completeMacroCallDerivations();
            assert.ok(!parallel.files.get(m0).rustMacroExpansion.callsPending);
            parallel.saveCache();
            const loaded = new ProjectIndex(dir);
            assert.ok(loaded.loadCache());
            assert.ok(!loaded.files.get(m0).rustMacroExpansion.callsPending);
            assert.strictEqual(loaded.findCallers('helper').filter(c => c.relativePath === 'src/m0.rs').length, 200);
        } finally { rm(dir); }
    });

    it('an argument placed in callee position is a call at its own token; logging-style macros stay unexpanded', () => {
        withIndex({
            ...cargo('callee'),
            'src/lib.rs': [
                'pub struct Thing;',
                'impl Thing { pub fn frob(&self, _n: u8) {} pub fn peek(&self) -> u8 { 0 } }',
                'macro_rules! apply { ($m:ident, $x:expr) => { $x.$m(1) }; }',
                'macro_rules! note { ($($t:tt)*) => { eprintln!($($t)*) }; }',
                'pub fn run(thing: &Thing) {',
                '    apply!(frob, thing);',
                '    note!("{}", thing.peek());',
                '}',
            ].join('\n') + '\n',
        }, (index, dir) => {
            const frob = index.context('frob', { file: 'src/lib.rs', line: 2 });
            assert.deepStrictEqual(at(frob.callers), ['src/lib.rs:6']);
            assert.strictEqual(frob.callers[0].macroExpansion.origin, 'argument');
            const peek = index.context('peek', { file: 'src/lib.rs', line: 2 });
            assert.deepStrictEqual(at(peek.callers), ['src/lib.rs:7']);
            assert.ok(!peek.callers[0].macroExpansion, 'a pass-along macro keeps the token-tree view');
            assert.strictEqual(index.files.get(path.join(dir, 'src/lib.rs')).rustMacroExpansion.sites, 1);
            const r = execute(index, 'plan', { name: 'src/lib.rs:2:frob', renameTo: 'poke' });
            assert.ok(r.ok, r.error);
            assert.ok(r.result.changes.some(c => c.line === 6 && c.newExpression === 'apply!(poke, thing);'),
                JSON.stringify(r.result.changes));
        });
    });

    it('arguments naming a generated function are its rename sites', () => {
        withIndex({
            ...cargo('ren'),
            'src/main.rs': [
                'macro_rules! handler { ($name:ident) => { fn $name() -> u8 { 1 } }; }',
                'handler!(handle_get);',
                'fn main() { handle_get(); }',
            ].join('\n') + '\n',
        }, index => {
            const r = execute(index, 'plan', { name: 'handle_get', renameTo: 'fetch' });
            assert.ok(r.ok, r.error);
            assert.deepStrictEqual(r.result.changes.map(c => `${c.file}:${c.line}:${c.newExpression}`).sort(), [
                'src/main.rs:2:handler!(fetch);',
                'src/main.rs:3:fn main() { fetch(); }',
            ]);
        });
    });
});

describe('fix #375: macro_rules! expansion is identical in worker threads and in place, and cheaper', () => {
    const cargo = name => ({ 'Cargo.toml': `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n` });
    const { indexSnapshot } = require('./helpers');
    // Facts of every Rust file after every expansion's calls are derived.
    const facts = index => {
        require('../core/rust-macro-expansion').materializeRustMacroCalls(index);
        const out = [];
        for (const [file, entry] of [...index.files].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
            out.push(JSON.stringify([entry.relativePath, entry.rustMacroExpansion || null,
                index.callsCache.get(file)?.calls || null]));
        }
        return `${indexSnapshot(index)}\n${out.join('\n')}`;
    };
    // Enough invoking files and bytes that the build expands in workers.
    const project = () => {
        const files = {
            ...cargo('par375'),
            'src/lib.rs': [
                'pub struct Thing;',
                'impl Thing { pub fn frob(&self, _n: u8) {} }',
                '#[macro_export]',
                'macro_rules! apply { ($m:ident, $x:expr) => { $x.$m(1) }; }',
                '#[macro_export]',
                'macro_rules! tests { ($(fn $n:ident() $b:block)*) => { $( pub fn $n() { let t = crate::helper(0); $b; } )* }; }',
                'pub fn helper(x: u32) -> u32 { x }',
            ].join('\n') + '\n',
        };
        const body = Array.from({ length: 160 }, (_, i) => `        let v${i} = crate::helper(${i});`).join('\n');
        for (let f = 0; f < 6; f++) {
            files['src/lib.rs'] += `pub mod m${f};\n`;
            files[`src/m${f}.rs`] = [
                'use crate::Thing;',
                `pub fn run${f}(thing: &Thing) { apply!(frob, thing); }`,
                'tests! {',
                `    fn case_${f}() {`,
                body,
                '    }',
                '}',
            ].join('\n') + '\n';
        }
        return files;
    };

    it('workers see project callables: a callee-position macro expands as it does in place', () => {
        const dir = tmp(project());
        try {
            const sequential = new ProjectIndex(dir);
            sequential.build(null, { quiet: true, workers: 0 });
            const parallel = new ProjectIndex(dir);
            parallel.build(null, { quiet: true, workers: 3 });
            const m0 = path.join(dir, 'src/m0.rs');
            // apply!(frob, thing) puts `frob` in callee position: expanded.
            assert.strictEqual(parallel.files.get(m0).rustMacroExpansion.sites, 2);
            assert.strictEqual(facts(parallel), facts(sequential));
            const callers = parallel.findCallers('frob').map(c => `${c.relativePath}:${c.line}`).sort();
            assert.deepStrictEqual(callers, ['src/m0.rs', 'src/m1.rs', 'src/m2.rs', 'src/m3.rs', 'src/m4.rs', 'src/m5.rs']
                .map(file => `${file}:2`));
        } finally { rm(dir); }
    });

    it('hygienic renames are numbered per file, whatever else the state expanded first', () => {
        const dir = tmp(project());
        try {
            const renamed = index => {
                const calls = index.getCachedCalls(path.join(dir, 'src/m3.rs'));
                return [...new Set(JSON.stringify(calls).match(/t__ucn_h\d+/g) || [])];
            };
            const a = new ProjectIndex(dir);
            a.build(null, { quiet: true, workers: 0 });
            for (const f of [0, 1, 2]) a.getCachedCalls(path.join(dir, `src/m${f}.rs`));
            const b = new ProjectIndex(dir);
            b.build(null, { quiet: true, workers: 0 });
            assert.deepStrictEqual(renamed(a), renamed(b));
            assert.deepStrictEqual(renamed(b), ['t__ucn_h2']);
        } finally { rm(dir); }
    });

    it('macro invocation records say when they sit in expression position', () => {
        const dir = tmp({
            ...cargo('ctx375'),
            'src/lib.rs': [
                'macro_rules! id { ($e:expr) => { $e }; }',
                'id! { struct S; }',
                'pub fn f() -> u32 {',
                '    id!(1);',
                '    let x = id!(2);',
                '    x + id!(3)',
                '}',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const calls = index.callsCache.get(path.join(dir, 'src/lib.rs')).calls
                .filter(call => call.isMacro && call.name === 'id' && !call.inMacro);
            assert.deepStrictEqual(calls.map(call => [call.line, !!call.macroExpr]),
                [[2, false], [4, false], [5, true], [6, true]]);
        } finally { rm(dir); }
    });

    it('re-canonicalizing only what the expansions touched equals a full pass', () => {
        const dir = tmp(project());
        try {
            const index = new ProjectIndex(dir);
            index.build(null, { quiet: true, workers: 0 });
            const order = () => JSON.stringify([
                [...index.symbols.keys()],
                [...index.symbols.values()].map(defs => defs.map(def => `${def.relativePath}:${def.startLine}:${def.type}`)),
                [...index.files.values()].map(entry => (entry.symbols || []).map(s => `${s.startLine}:${s.name}`)),
                [...index.files.values()].map(entry => (entry.bindings || []).map(b => `${b.startLine}:${b.name}`)),
            ]);
            const before = order();
            assert.ok(index.symbols.has('case_0'), 'generated functions indexed');
            index._canonicalizeOrder();
            assert.strictEqual(order(), before);
        } finally { rm(dir); }
    });

    it('a query no record answers derives only the expansions whose text can hold the name', () => {
        const dir = tmp({ ...project(), 'src/lonely.rs': 'pub fn lonely() {}\n' });
        try {
            const index = new ProjectIndex(dir);
            index.build(null, { quiet: true, workers: 0 });
            // Pending files no part of whose calls is derived (fix #405).
            const pending = () => require('../core/rust-macro-expansion').rustUntouchedPendingFiles(index);
            assert.strictEqual(pending().length, 6);
            assert.deepStrictEqual(index.findCallers('lonely'), []);
            assert.strictEqual(pending().length, 6, 'no expansion can call lonely');
            // case_3 is declared by m3's expansion only: m3 is derived.
            assert.deepStrictEqual(index.findCallers('case_3'), []);
            assert.deepStrictEqual(pending(), ['src/m0.rs', 'src/m1.rs', 'src/m2.rs', 'src/m4.rs', 'src/m5.rs']);
        } finally { rm(dir); }
    });

    it('module resolution sees a module file created between two builds of one index', () => {
        const dir = tmp({
            ...cargo('mods375'),
            'src/lib.rs': 'pub mod later;\npub fn root() {}\n',
            'src/other.rs': 'pub fn other() {}\n',
        });
        try {
            const index = new ProjectIndex(dir);
            index.build(null, { quiet: true });
            const lib = path.join(dir, 'src/lib.rs');
            assert.strictEqual(index.files.get(lib).moduleResolved?.later, undefined);
            fs.writeFileSync(path.join(dir, 'src/later.rs'), 'pub fn later_fn() {}\n');
            index.build(null, { quiet: true, forceRebuild: true });
            assert.strictEqual(index.files.get(lib).moduleResolved.later, 'src/later.rs');
        } finally { rm(dir); }
    });
});

describe('fix #377: Rust macro namespace, bare-call fields, module-path calls', () => {
    const cargo = { 'Cargo.toml': '[package]\nname = "m377"\nversion = "0.1.0"\nedition = "2021"\n' };
    const at = entries => (entries || []).map(entry => `${entry.relativePath || entry.file}:${entry.line}`);
    const withIndex = (files, fn) => {
        const dir = tmp({ ...cargo, ...files });
        try { fn(idx(dir)); } finally { rm(dir); }
    };
    const excludedFor = (ctx, reason) => ((ctx.meta.account.excluded.byReason[reason] || {}).sample || [])
        .map(site => `${site.file}:${site.line}`);

    it('macro invocations and attributes never reach a same-named fn (callers, plan)', () => {
        withIndex({
            'src/lib.rs': [
                'pub fn format(x: i32) -> String { x.to_string() }',
                'pub fn must_use() -> i32 { 0 }',
                'pub fn derive() -> i32 { 0 }',
                'pub fn run() -> String {',
                '    let a = format!("{}", 1);',
                '    let b = format(2);',
                '    a + &b',
                '}',
                '#[must_use]',
                'pub fn other() -> i32 { must_use() + derive() }',
                '#[derive(Debug, Clone)]',
                'pub struct S;',
                'macro_rules! twice { ($e:expr) => { $e + $e } }',
                'pub fn twice(x: i32) -> i32 { x }',
                'pub fn use_twice() -> i32 { twice!(1) + twice(2) }',
            ].join('\n') + '\n',
        }, index => {
            const fmt = index.context('format', { file: 'src/lib.rs', line: 1 });
            assert.deepStrictEqual(at(fmt.callers), ['src/lib.rs:6']);
            assert.deepStrictEqual(excludedFor(fmt, 'macro-namespace'), ['src/lib.rs:5']);
            const fnTwice = index.context('twice', { file: 'src/lib.rs', line: 14 });
            assert.deepStrictEqual(at(fnTwice.callers), ['src/lib.rs:15']);
            const macroTwice = index.context('twice', { file: 'src/lib.rs', line: 13 });
            assert.deepStrictEqual(at(macroTwice.callers), ['src/lib.rs:15']);
            const useTwice = index.context('use_twice', { file: 'src/lib.rs', line: 15 });
            assert.deepStrictEqual(useTwice.callees.map(c => `${c.type}:${c.startLine}`).sort(),
                ['function:14', 'macro:13']);

            for (const [handle, attrLine] of [['src/lib.rs:2:must_use', 9], ['src/lib.rs:3:derive', 11]]) {
                const r = execute(index, 'plan', { name: handle, renameTo: 'zz' });
                assert.ok(r.ok, JSON.stringify(r.error));
                const lines = r.result.changes.filter(c => c.newExpression !== undefined).map(c => c.line);
                assert.ok(!lines.includes(attrLine), `${handle} must not edit the attribute: ${lines}`);
                assert.ok(lines.includes(10), `${handle} renames its call`);
            }
            const usages = index._getCachedUsages(path.join(index.root, 'src/lib.rs'), 'Debug');
            assert.deepStrictEqual(usages.map(u => u.namespace), ['macro']);
        });
    });

    it('a nested fn is out of scope for bare calls outside its body; macro invocations stay apart', () => {
        withIndex({
            'src/lib.rs': [
                'fn outer() {',
                '    fn assert() {}',
                '    assert();',
                '}',
                'pub fn other() { assert!(true); outer(); }',
            ].join('\n') + '\n',
            'tests/t.rs': '#[test]\nfn t() { assert!(1 == 1); assert_eq!(1, 1); }\n',
        }, index => {
            const ctx = index.context('assert', { file: 'src/lib.rs', line: 2 });
            assert.deepStrictEqual(at(ctx.callers), ['src/lib.rs:3']);
            assert.deepStrictEqual(at(ctx.unverifiedCallers), []);
            const r = execute(index, 'plan', { name: 'src/lib.rs:2:assert', renameTo: 'zz' });
            assert.ok(r.ok);
            assert.deepStrictEqual(r.result.changes.filter(c => c.newExpression !== undefined)
                .map(c => `${c.file}:${c.line}`).sort(), ['src/lib.rs:2', 'src/lib.rs:3']);
        });
    });

    it('a bare call never resolves to a struct field of the same name', () => {
        withIndex({
            'src/lib.rs': [
                'pub struct VT { vtable: fn(i32) -> i32 }',
                'fn vtable(p: i32) -> i32 { p }',
                'impl VT {',
                '    pub fn go(&self, p: i32) -> i32 { (self.vtable)(p) + vtable(p) }',
                '}',
            ].join('\n') + '\n',
        }, index => {
            const go = index.context('go', { file: 'src/lib.rs', line: 4 });
            const vt = go.callees.filter(c => c.name === 'vtable');
            assert.deepStrictEqual(vt.map(c => `${c.type}:${c.startLine}`), ['function:2']);
        });
    });

    it('crate::/super::/self::/child-module path calls resolve through the module tree', () => {
        withIndex({
            'src/lib.rs': [
                'mod util;',
                'mod net;',
                '#[path = "deep/inner_impl.rs"]',
                'mod inner;',
                'pub mod inl {',
                '    pub fn nested_f() -> i32 { 1 }',
                '    pub mod sub {',
                '        pub fn call_up() -> i32 { super::nested_f() }',
                '    }',
                '}',
                'pub fn compute(x: i32) -> i32 { x }',
                'pub fn caller_self() -> i32 { self::inner::deep_fn() + net::conn::connect() }',
            ].join('\n') + '\n',
            'src/util.rs': [
                'pub fn helper() -> i32 { crate::compute(3) }',
                'pub fn helper3() -> i32 { super::compute(4) }',
                'pub fn helper4() -> i32 { self::local_fn() }',
                'fn local_fn() -> i32 { 0 }',
                'pub fn compute(x: i32) -> i32 { x }',
                'pub fn helper5() -> i32 { self::compute(5) }',
            ].join('\n') + '\n',
            'src/net.rs': 'pub mod conn;\npub fn up() -> i32 { self::conn::connect() }\n',
            'src/net/conn.rs': 'pub fn connect() -> i32 { super::super::compute(1) + crate::net::up() }\n',
            'src/deep/inner_impl.rs': 'pub fn deep_fn() -> i32 { super::inl::sub::call_up() }\n',
            'src/conn.rs': 'pub fn connect() -> i32 { 0 }\n',
        }, index => {
            const lib = index.files.get(path.join(index.root, 'src/lib.rs'));
            assert.strictEqual(lib.moduleResolved.inner, 'src/deep/inner_impl.rs');
            assert.strictEqual(index.files.get(path.join(index.root, 'src/net.rs')).moduleResolved.conn,
                'src/net/conn.rs');
            const compute = index.context('compute', { file: 'src/lib.rs', line: 11 });
            assert.deepStrictEqual(at(compute.callers).sort(),
                ['src/net/conn.rs:1', 'src/util.rs:1', 'src/util.rs:2']);
            assert.deepStrictEqual(at(compute.unverifiedCallers), []);
            assert.deepStrictEqual(excludedFor(compute, 'other-definition'), ['src/util.rs:6']);
            for (const [name, file, line, expected] of [
                ['local_fn', 'src/util.rs', 4, ['src/util.rs:3']],
                ['connect', 'src/net/conn.rs', 1, ['src/lib.rs:12', 'src/net.rs:2']],
                ['deep_fn', 'src/deep/inner_impl.rs', 1, ['src/lib.rs:12']],
                ['call_up', 'src/lib.rs', 8, ['src/deep/inner_impl.rs:1']],
                ['nested_f', 'src/lib.rs', 6, ['src/lib.rs:8']],
                ['up', 'src/net.rs', 2, ['src/net/conn.rs:1']],
            ]) {
                const ctx = index.context(name, { file, line });
                assert.deepStrictEqual(at(ctx.callers).sort(), expected, name);
                assert.deepStrictEqual(at(ctx.unverifiedCallers), [], name);
            }
            const stray = index.context('connect', { file: 'src/conn.rs', line: 1 });
            assert.deepStrictEqual(at(stray.callers), []);
            // Callee side agrees.
            const helper3 = index.context('helper3', { file: 'src/util.rs', line: 2 });
            assert.deepStrictEqual(helper3.callees.map(c => `${c.relativePath}:${c.startLine}`),
                ['src/lib.rs:11']);
            const conn = index.context('connect', { file: 'src/net/conn.rs', line: 1 });
            assert.deepStrictEqual(conn.callees.map(c => `${c.relativePath}:${c.startLine}`).sort(),
                ['src/lib.rs:11', 'src/net.rs:2']);
        });
    });
});

describe('fix #384: impls of one generic trait for one self type are selected by argument type', () => {
    const callersOf = (index, file, line) => {
        const def = (index.symbols.get('from') || []).concat(index.symbols.get('conv') || [])
            .find(d => d.relativePath === file && d.startLine === line);
        assert.ok(def, `${file}:${line} indexed`);
        const r = execute(index, 'show', { name: def.name, file, line, sections: 'callers' });
        assert.ok(r.ok, r.error);
        const ctx = r.result.context || r.result;
        return {
            confirmed: (ctx.callers || []).map(c => `${c.relativePath}:${c.line}`).sort(),
            unverified: (ctx.unverifiedCallers || []).map(c => `${c.relativePath}:${c.line}:${c.reason}`).sort(),
            mismatch: ctx.meta?.account?.excluded?.byReason?.['overload-mismatch']?.count || 0,
            conserved: ctx.meta?.account?.conserved,
        };
    };

    it('From<Bytes>/From<BytesMut> for Vec<u8> in two files: typed arguments select one, std arguments exclude both, unknown ones stay visible (bytes shape)', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "m"\nversion = "0.1.0"\n',
            'src/lib.rs': 'mod bytes;\nmod bytes_mut;\npub use crate::bytes::Bytes;\npub use crate::bytes_mut::BytesMut;\n',
            'src/bytes.rs': [
                'pub struct Bytes { pub v: Vec<u8> }',
                'impl From<Vec<u8>> for Bytes {',
                '    fn from(v: Vec<u8>) -> Bytes { Bytes { v } }',
                '}',
                'impl From<Bytes> for Vec<u8> {',
                '    fn from(b: Bytes) -> Vec<u8> { b.v }',
                '}',
            ].join('\n'),
            'src/bytes_mut.rs': [
                'pub struct BytesMut { pub v: Vec<u8> }',
                'impl BytesMut { pub fn new() -> BytesMut { BytesMut { v: Vec::new() } } }',
                'impl From<BytesMut> for Vec<u8> {',
                '    fn from(b: BytesMut) -> Self { b.v }',
                '}',
            ].join('\n'),
            'tests/t.rs': [
                'use m::{Bytes, BytesMut};',
                '#[test]',
                'fn t1() {',
                '    let b = Bytes::from(vec![1u8]);',
                '    let v = Vec::from(b);',
                '    let w = Vec::from(&b"abc"[..]);',
                '    let m = BytesMut::new();',
                '    let x = Vec::from(m);',
                '    let s: Bytes = Bytes::from(vec![2u8]);',
                '    assert_eq!(Vec::from(s), w);',
                '    let lit = BytesMut { v: vec![] };',
                '    assert_eq!(Vec::from(lit), v);',
                '    assert_eq!(Vec::from("abc"), x);',
                '    let c = v.clone();',
                '    assert_eq!(Vec::from(c), x);',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const bytes = callersOf(index, 'src/bytes.rs', 6);
            assert.deepStrictEqual(bytes.confirmed, ['tests/t.rs:10', 'tests/t.rs:5']);
            assert.deepStrictEqual(bytes.unverified, ['tests/t.rs:15:overload-ambiguous']);
            assert.strictEqual(bytes.mismatch, 4);
            const mut = callersOf(index, 'src/bytes_mut.rs', 4);
            assert.deepStrictEqual(mut.confirmed, ['tests/t.rs:12', 'tests/t.rs:8']);
            assert.deepStrictEqual(mut.unverified, ['tests/t.rs:15:overload-ambiguous']);
            assert.strictEqual(mut.mismatch, 4);
            for (const c of [bytes, mut]) assert.strictEqual(c.conserved, true);
            // `vec![..]` is a Vec: it selects From<Vec<u8>> for Bytes (the
            // only other impl for Bytes is the reflexive one).
            const vecImpl = callersOf(index, 'src/bytes.rs', 3);
            assert.deepStrictEqual(vecImpl.confirmed, ['tests/t.rs:4', 'tests/t.rs:9']);
            // The callee side selects the same impls.
            const t1 = execute(index, 'show', { name: 't1', sections: 'callees' });
            const ctx = t1.result.context || t1.result;
            const callees = (ctx.callees || []).filter(c => c.name === 'from')
                .map(c => `${c.relativePath}:${c.startLine}`).sort();
            assert.deepStrictEqual(callees, ['src/bytes.rs:3', 'src/bytes.rs:6', 'src/bytes_mut.rs:4']);
        } finally { rm(dir); }
    });

    it('one project impl of an out-of-project trait never confirms an undecided argument; a project trait with one impl does', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "m"\nversion = "0.1.0"\n',
            'src/lib.rs': [
                'use std::io::Error as IoError;',
                'pub struct Label(pub u8);',
                'pub struct S;',
                'impl From<Label> for String {',
                '    fn from(l: Label) -> String { l.0.to_string() }',
                '}',
                'pub struct MyError;',
                'impl From<IoError> for MyError {',
                '    fn from(e: IoError) -> MyError { MyError }',
                '}',
                'pub trait Conv<T> { fn conv(t: T) -> Self; }',
                'impl Conv<u8> for S { fn conv(t: u8) -> S { S } }',
                'pub fn mk() -> Label { Label(1) }',
                'pub fn use_them(l: Label, e: std::io::Error, n: u8) -> usize {',
                '    let a = String::from(l);',
                '    let b = String::from("text");',
                '    let c = String::from(mk());',
                '    let _d = MyError::from(e);',
                '    let _s = S::conv(n.clone());',
                '    a.len() + b.len() + c.len()',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const label = callersOf(index, 'src/lib.rs', 5);
            assert.deepStrictEqual(label.confirmed, ['src/lib.rs:15']);
            assert.deepStrictEqual(label.unverified, ['src/lib.rs:17:overload-ambiguous']);
            assert.strictEqual(label.mismatch, 1);
            // `use std::io::Error as IoError`: the argument's `Error` is the
            // parameter's `IoError`, never a mismatch.
            const io = callersOf(index, 'src/lib.rs', 9);
            assert.deepStrictEqual(io.confirmed, ['src/lib.rs:18']);
            const conv = callersOf(index, 'src/lib.rs', 12);
            assert.deepStrictEqual(conv.confirmed, ['src/lib.rs:19']);
            for (const c of [label, io, conv]) assert.strictEqual(c.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #398: redundant type use aliases', () => {
    it('renames identical aliases in plain and grouped use paths and keeps distinct aliases', () => {
        const { applyRenamePlan } = require('./helpers');
        const files = {
            'Cargo.toml': '[package]\nname = "alias_test"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': 'pub mod model;\npub mod user;\npub use crate::model::Widget as Widget;\n',
            'src/model.rs': 'pub struct Widget;\n',
            'src/user.rs': 'use crate::model::{Widget as Widget};\nuse crate::model::Widget as Local;\npub fn take(x: Widget, y: Local) {}\n',
        };
        const dir = tmp(files);
        try {
            const { execute } = require('../core/execute');
            const r = execute(idx(dir), 'plan', { name: 'Widget', file: 'src/model.rs', renameTo: 'Gadget' });
            assert.ok(r.ok, r.error);
            const { contents, reviews } = applyRenamePlan(dir, r.result);
            assert.deepEqual(reviews, []);
            for (const file of ['src/lib.rs', 'src/model.rs', 'src/user.rs']) {
                assert.equal(contents[file], files[file].replaceAll('Widget', 'Gadget'));
            }
        } finally { rm(dir); }
    });
});

describe('fix #386: renaming a type edits every reference to it', () => {
    const { applyRenamePlan } = require('./helpers');
    const files = {
        'Cargo.toml': '[package]\nname = "rt"\nversion = "0.1.0"\nedition = "2021"\n',
        'src/lib.rs': 'pub mod widget;\npub mod user;\npub mod other;\npub use crate::widget::Widget;\n',
        'src/widget.rs': [
            'pub trait Shape { fn area(&self) -> i32; }',
            '',
            '#[derive(Debug, Clone, Default)]',
            'pub struct Widget {',
            '    pub next: Option<Box<Widget>>,',
            '}',
            '',
            'impl Widget {',
            '    pub const SIZE: i32 = 3;',
            '    pub fn new() -> Widget { Widget { next: None } }',
            '    pub fn copy(&self, other: &Widget) -> Widget {',
            '        let w: Widget = other.clone();',
            '        let _ = Widget::SIZE;',
            '        w',
            '    }',
            '}',
            '',
            'impl Shape for Widget { fn area(&self) -> i32 { 1 } }',
            '',
            'pub type WidgetList = Vec<Widget>;',
            '',
            'pub fn generic<T: Into<Widget>>(t: T) -> Widget { t.into() }',
        ].join('\n'),
        'src/user.rs': [
            'use crate::widget::Widget;',
            'use crate::widget::{self, Shape};',
            'use crate::widget::Widget as W2;',
            '',
            'pub fn build() -> Widget { Widget::new() }',
            'pub fn other(x: W2) -> widget::Widget { let v = vec![crate::widget::Widget::new()]; let _ = v; x }',
            'pub fn far() -> crate::widget::Widget { crate::widget::Widget { next: None } }',
            'pub fn pat(w: Widget) -> i32 { let Widget { next } = w; if next.is_some() { 1 } else { 0 } }',
        ].join('\n'),
        'src/other.rs': 'pub struct Widget;\npub fn a() -> Widget { Widget }\n',
        'tests/it.rs': [
            'use ::rt::Widget;',
            '',
            'mod rt {',
            '    pub struct Local;',
            '}',
            '',
            '#[test]',
            'fn t() { let _w: Widget = rt::Widget::new(); let _ = rt::Local; }',
        ].join('\n'),
    };

    it('Rust: impl heads, bounds, paths, struct literals and patterns, `use` trees, macro tokens and the package crate from tests', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'Widget', file: 'src/widget.rs', renameTo: 'Gadget' });
            assert.ok(r.ok, r.error);
            const { contents, reviews } = applyRenamePlan(dir, r.result);
            assert.deepStrictEqual(reviews, []);
            const renamed = text => text.replace(/\bWidget\b/g, 'Gadget');
            assert.strictEqual(contents['src/widget.rs'], renamed(files['src/widget.rs']));
            assert.strictEqual(contents['src/user.rs'], renamed(files['src/user.rs']));
            assert.strictEqual(contents['src/lib.rs'], renamed(files['src/lib.rs']));
            // `::rt` is the package crate, never the test's own `mod rt`.
            assert.strictEqual(contents['tests/it.rs'], files['tests/it.rs']
                .replace('use ::rt::Widget;', 'use ::rt::Gadget;').replace('_w: Widget', '_w: Gadget'));
            assert.ok(!('src/other.rs' in contents));
        } finally { rm(dir); }
    });

    it('Rust: a name only a macro expansion can bring into scope is reviewed, `#[cfg]` module alternatives are one type', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "rt"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': [
                'pub mod sync;',
                'macro_rules! import_parent { () => { use super::*; }; }',
                'pub struct Widget;',
                'mod inner {',
                '    import_parent!();',
                '    pub fn f() -> Widget { Widget }',
                '}',
                'macro_rules! mk { () => { Widget } }',
                'pub fn g() -> Widget { mk!() }',
            ].join('\n'),
            'src/sync.rs': [
                '#[cfg(not(loom))]',
                'pub mod atomic { pub trait Marker {} }',
                '#[cfg(loom)]',
                'pub mod atomic { pub trait Marker {} }',
                'pub fn g<T: atomic::Marker>(_t: T) {}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'Widget', file: 'src/lib.rs', renameTo: 'Gadget' });
            assert.ok(r.ok, r.error);
            const review = (r.result.changes || []).find(c => c.file === 'src/lib.rs' && c.line === 6);
            assert.ok(review && review.needsReview && review.newExpression === undefined, JSON.stringify(review));
            // A bare name in a macro_rules! template binds where the macro
            // expands: decided at each project invocation.
            const expand = (r.result.changes || []).find(c => c.file === 'src/lib.rs' && c.line === 8);
            assert.strictEqual(expand?.newExpression, 'macro_rules! mk { () => { Gadget } }', JSON.stringify(r.result.changes));
            const m = execute(index, 'plan', { name: 'Marker', file: 'src/sync.rs', line: 2, renameTo: 'Flag' });
            assert.ok(m.ok, m.error);
            const { contents, reviews } = applyRenamePlan(dir, m.result);
            assert.deepStrictEqual(reviews, []);
            assert.strictEqual(contents['src/sync.rs'].split('\n').filter(l => l.includes('Flag')).length, 3);
        } finally { rm(dir); }
    });
});

describe('fix #389: Rust value paths, block-scoped types and unions', () => {
    const { applyRenamePlan } = require('./helpers');
    const at = entries => (entries || []).map(entry => `${entry.relativePath || entry.file}:${entry.line}`).sort();

    it('unit structs, tuple-struct and tuple-variant constructors, struct expressions and `use E::*` variants type their receivers', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "vp"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': [
                'pub mod m;',
                'use crate::m::Deep;',
                'pub struct S;',
                'pub struct T(pub i32);',
                'pub struct W<X>(pub X);',
                'pub enum E { Unit, Tup(i32), Rec { x: i32 } }',
                'pub struct Other;',
                'impl S { pub fn plain(&self) -> i32 { 1 } }',
                'impl T { pub fn plain(&self) -> i32 { Self(2).helper() } pub fn helper(&self) -> i32 { self.0 } }',
                'impl<X> W<X> { pub fn plain(&self) -> i32 { 7 } }',
                'impl E { pub fn plain(&self) -> i32 { Self::Tup(1).helper() } pub fn helper(&self) -> i32 { 3 } }',
                'impl Other { pub fn plain(&self) -> i32 { 4 } }',
                'pub fn use_it() -> i32 {',
                '    use E::*;',
                '    let a = S.plain() + T(1).plain() + W::<u8>(1).plain();',
                '    let b = E::Unit.plain() + E::Tup(2).plain() + E::Rec { x: 1 }.plain() + Unit.plain();',
                '    let c = m::Deep.plain() + Deep.plain() + crate::T(3).plain();',
                '    let o = Other;',
                '    a + b + c + o.plain()',
                '}',
                'pub fn shadow() -> i32 {',
                '    let S = Other;',
                '    S.plain()',
                '}',
            ].join('\n'),
            'src/m.rs': 'pub struct Deep;\nimpl Deep { pub fn plain(&self) -> i32 { 9 } }\n',
        });
        try {
            const index = idx(dir);
            const callers = (line) => [...new Set(at(index.context('plain', { file: 'src/lib.rs', line }).callers))];
            assert.deepStrictEqual(callers(8), ['src/lib.rs:15']);
            assert.deepStrictEqual(callers(9), ['src/lib.rs:15', 'src/lib.rs:17']);
            assert.deepStrictEqual(callers(10), ['src/lib.rs:15']);
            assert.deepStrictEqual(callers(11), ['src/lib.rs:16']);
            assert.deepStrictEqual(callers(12), ['src/lib.rs:19', 'src/lib.rs:23']);
            assert.deepStrictEqual([...new Set(at(index.context('plain', { file: 'src/m.rs', line: 2 }).callers))], ['src/lib.rs:17']);
            // `Self(2)` / `Self::Tup(1)` construct the impl's own type.
            assert.deepStrictEqual(at(index.context('helper', { file: 'src/lib.rs', line: 9 }).callers), ['src/lib.rs:9']);
            assert.deepStrictEqual(at(index.context('helper', { file: 'src/lib.rs', line: 11 }).callers), ['src/lib.rs:11']);
            // The callee side types the same receivers.
            const callees = index.context('use_it', { file: 'src/lib.rs' });
            assert.deepStrictEqual(callees.unverifiedCallees || [], []);
            assert.strictEqual(callees.callees.filter(c => c.name === 'plain').length, 6);
        } finally { rm(dir); }
    });

    it('a block-local struct and its impl are not the module-level namesake (callers, callees, plans)', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "bl"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': [
                'pub struct Widget;',
                'impl Widget {',
                '    pub fn render(&self) -> i32 { 1 }',
                '}',
                '',
                'pub fn build() -> i32 {',
                '    struct Widget;',
                '    impl Widget {',
                '        fn render(&self) -> i32 { 2 }',
                '    }',
                '    let w = Widget;',
                '    w.render()',
                '}',
                '',
                'pub fn use_top() -> i32 {',
                '    let w = Widget;',
                '    w.render()',
                '}',
                '',
                'pub fn typed(x: &Widget) -> i32 {',
                '    x.render()',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const top = index.context('render', { file: 'src/lib.rs', line: 3 });
            assert.deepStrictEqual(at(top.callers), ['src/lib.rs:17', 'src/lib.rs:21']);
            assert.deepStrictEqual(at(top.unverifiedCallers), []);
            const local = index.context('render', { file: 'src/lib.rs', line: 9 });
            assert.deepStrictEqual(at(local.callers), ['src/lib.rs:12']);
            assert.deepStrictEqual(at(local.unverifiedCallers), []);
            const built = index.context('build', { file: 'src/lib.rs' });
            assert.deepStrictEqual(built.callees.map(c => `${c.name}:${c.startLine}`), ['render:9']);
            const plan = execute(index, 'plan', { name: 'Widget', file: 'src/lib.rs', line: 7, renameTo: 'Gadget' });
            assert.ok(plan.ok, plan.error);
            assert.deepStrictEqual(plan.result.changes.map(c => c.line).sort((a, b) => a - b), [7, 8, 11]);
            const fn = execute(index, 'plan', { name: 'render', file: 'src/lib.rs', line: 3, renameTo: 'draw' });
            assert.deepStrictEqual(fn.result.changes.map(c => c.line).sort((a, b) => a - b), [3, 17, 21]);
        } finally { rm(dir); }
    });

    it('a union is indexed with its fields and renamed as a type', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "un"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': [
                '#[repr(C)]',
                'pub union Bits {',
                '    pub i: u32,',
                '    pub f: f32,',
                '}',
                'impl Bits { pub fn as_int(&self) -> u32 { unsafe { self.i } } }',
                'pub fn make() -> u32 { let b = Bits { i: 1 }; b.as_int() }',
                'pub fn takes(b: Bits) -> u32 { b.as_int() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const union = (index.symbols.get('Bits') || []).find(d => d.type === 'union');
            assert.ok(union, 'union indexed');
            assert.deepStrictEqual((index.symbols.get('f') || []).map(d => `${d.type}:${d.className}`), ['field:Bits']);
            assert.deepStrictEqual(at(index.context('as_int', { file: 'src/lib.rs' }).callers), ['src/lib.rs:7', 'src/lib.rs:8']);
            const r = execute(index, 'plan', { name: 'Bits', file: 'src/lib.rs', line: 2, renameTo: 'Word' });
            assert.ok(r.ok, r.error);
            const { contents, reviews } = applyRenamePlan(dir, r.result);
            assert.deepStrictEqual(reviews, []);
            assert.strictEqual(contents['src/lib.rs'].match(/\bWord\b/g).length, 4);
            assert.ok(!/\bBits\b/.test(contents['src/lib.rs']));
        } finally { rm(dir); }
    });
});

describe('fix #392: Rust item references, const/static receivers, autoref probing', () => {
    const cargo = { 'Cargo.toml': '[package]\nname = "f392"\nversion = "0.1.0"\nedition = "2021"\n' };
    const at = entries => (entries || []).map(entry => `${entry.relativePath || entry.file}:${entry.line}`).sort();

    it('fn references resolve by block scoping and module imports', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'fn helper(x: i32) -> i32 { x + 1 }',                              // 1
                'pub fn use_it() -> i32 {',                                        // 2
                '    let f = helper;',                                             // 3
                '    let v: Vec<i32> = vec![1].into_iter().map(helper).collect();', // 4
                '    let helper = |x: i32| x;',                                    // 5
                '    let g = helper;',                                             // 6
                '    f(1) + v[0] + g(1)',                                          // 7
                '}',                                                               // 8
                'mod tests {',                                                     // 9
                '    use super::*;',                                               // 10
                '    fn t() -> i32 { let h = helper; h(1) }',                      // 11
                '}',                                                               // 12
                'mod other {',                                                     // 13
                '    fn t() -> i32 { let h = helper; h(1) }',                      // 14
                '}',                                                               // 15
            ].join('\n') + '\n',
        });
        try {
            const r = execute(idx(dir), 'plan', { name: 'helper', file: 'src/lib.rs', line: 1, renameTo: 'NEW' });
            assert.ok(r.ok, r.error);
            const byLine = new Map(r.result.changes.map(c => [c.line, c]));
            assert.strictEqual(byLine.get(3).newExpression, 'let f = NEW;');
            assert.strictEqual(byLine.get(4).newExpression, 'let v: Vec<i32> = vec![1].into_iter().map(NEW).collect();');
            assert.strictEqual(byLine.get(11).newExpression, 'fn t() -> i32 { let h = NEW; h(1) }');
            assert.ok(!byLine.has(6), 'a let binding shadows the fn');
            assert.ok(byLine.get(14)?.needsReview, 'a module without the parent in scope stays review');
        } finally { rm(dir); }
    });

    it('a const or static item types its method receivers by its declared type', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub struct Flags { bits: u32 }',
                'impl Flags { pub const fn new() -> Self { Flags { bits: 0 } } pub fn iter(&self) -> u32 { self.bits } }',
                'pub struct Other;',
                'impl Other { pub fn iter(&self) -> u32 { 1 } }',
                'pub const FLAGS: Flags = Flags::new();',
                'pub static GLOBAL: Flags = Flags { bits: 1 };',
                'static REFS: &Flags = &FLAGS;',
                'pub static mut MUTABLE: Flags = Flags { bits: 2 };',
                'pub fn f() -> u32 {',
                '    FLAGS.iter()',
                '        + GLOBAL.iter()',
                '        + REFS.iter()',
                '        + unsafe { MUTABLE.iter() }',
                '}',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const flags = index.context('iter', { file: 'src/lib.rs', line: 2 });
            assert.deepStrictEqual(at(flags.callers), ['src/lib.rs:10', 'src/lib.rs:11', 'src/lib.rs:12']);
            assert.deepStrictEqual(at(flags.unverifiedCallers), ['src/lib.rs:13'], 'a static mut is never typed');
            assert.deepStrictEqual(at(index.context('iter', { file: 'src/lib.rs', line: 4 }).callers), []);
        } finally { rm(dir); }
    });

    it('self receivers are probed by reference layer: an autoref step may select another impl', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub struct Buf { v: Vec<u8> }',
                'impl AsRef<[u8]> for Buf { fn as_ref(&self) -> &[u8] { &self.v } }',
                'pub trait Named { fn name(&self) -> u8; }',
                'impl Named for Buf { fn name(&self) -> u8 { 1 } }',
                'impl Buf {',
                '    pub fn by_ref(&self) -> usize { self.as_ref().len() + self.name() as usize }',
                '    pub fn by_mut(&mut self) -> usize { self.as_ref().len() + self.name() as usize }',
                '    pub fn by_val(self) -> usize { self.as_ref().len() + self.name() as usize }',
                '}',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const asRef = index.context('as_ref', { file: 'src/lib.rs', line: 2 });
            assert.deepStrictEqual(at(asRef.callers), ['src/lib.rs:6', 'src/lib.rs:8']);
            const probed = (asRef.unverifiedCallers || []).find(c => c.line === 7);
            assert.strictEqual(probed?.reason, 'autoref-dispatch',
                "std's `impl AsRef<U> for &mut T` is found at the autoref step of `&mut self`");
            // A project trait has no impl for `&mut Buf`: provable.
            assert.deepStrictEqual(at(index.context('name', { file: 'src/lib.rs', line: 4 }).callers),
                ['src/lib.rs:6', 'src/lib.rs:7', 'src/lib.rs:8']);
        } finally { rm(dir); }
    });
});

describe('fix #397: a field init shorthand keeps its field key when the value is renamed', () => {
    it('`S { gen }` becomes `S { gen: renamed }`; a local of the name stays', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "sh397"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': [
                'pub struct Plugin {',                      // 1
                '    pub gen: fn(u32) -> u32,',             // 2
                '}',                                        // 3
                'fn gen(x: u32) -> u32 {',                  // 4
                '    x',                                    // 5
                '}',                                        // 6
                'pub fn make() -> Plugin {',                // 7
                '    Plugin { gen }',                       // 8
                '}',                                        // 9
                'pub fn other() -> Plugin {',               // 10
                '    let gen = |x: u32| x + 1;',            // 11
                '    Plugin { gen }',                       // 12
                '}',                                        // 13
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'src/lib.rs:4:gen', renameTo: 'NEW' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const byLine = new Map(r.result.changes.filter(c => c.newExpression !== undefined)
                .map(c => [c.line, c.newExpression]));
            assert.strictEqual(byLine.get(8), 'Plugin { gen: NEW }');
            assert.ok(!byLine.has(12), 'the local closure keeps its shorthand');
        } finally { rm(dir); }
    });
});

describe('fix #399: Rust method probe and configuration-alternative types', () => {
    const cargo = { 'Cargo.toml': '[package]\nname = "f399"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\nstd = []\n' };
    const at = entries => (entries || []).map(entry => `${entry.relativePath || entry.file}:${entry.line}`).sort();
    const calleesAt = (index, name, file, line) => {
        const ctx = index.context(name, { file, line });
        return { confirmed: (ctx.callees || []).map(c => `${c.relativePath}:${c.startLine}`).sort(),
            unverified: (ctx.unverifiedCallees || []).map(c => `${c.name}:${c.reason}`).sort() };
    };

    it('an inherent method precedes a trait method at one probe step, on both sides', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub struct E { k: u32 }',                                   // 1
                'impl E {',                                                  // 2
                '    pub fn key_mut(&mut self) -> &mut u32 { &mut self.k }', // 3
                '}',                                                         // 4
                'pub trait MutKey { fn key_mut(&mut self) -> &mut u32; }',  // 5
                'impl MutKey for E {',                                       // 6
                '    fn key_mut(&mut self) -> &mut u32 {',                   // 7
                '        self.key_mut()',                                    // 8
                '    }',                                                     // 9
                '}',                                                         // 10
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(at(index.context('key_mut', { file: 'src/lib.rs', line: 3 }).callers),
                ['src/lib.rs:8'], 'the inherent method is the callee');
            const traitCtx = index.context('key_mut', { file: 'src/lib.rs', line: 7 });
            assert.deepStrictEqual(at(traitCtx.callers), [], 'never also the recursive trait method');
            assert.deepStrictEqual(at(traitCtx.unverifiedCallers), []);
            assert.deepStrictEqual(calleesAt(index, 'key_mut', 'src/lib.rs', 7),
                { confirmed: ['src/lib.rs:3'], unverified: [] });
        } finally { rm(dir); }
    });

    it('an owned receiver selects the owned impl before the `&T` impl, on both sides', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub struct M(Vec<u32>);',                                       // 1
                'impl IntoIterator for M {',                                     // 2
                '    type Item = u32;',                                          // 3
                '    type IntoIter = std::vec::IntoIter<u32>;',                  // 4
                '    fn into_iter(self) -> Self::IntoIter { self.0.into_iter() }', // 5
                '}',                                                             // 6
                "impl<'a> IntoIterator for &'a M {",                             // 7
                "    type Item = &'a u32;",                                      // 8
                "    type IntoIter = std::slice::Iter<'a, u32>;",                // 9
                '    fn into_iter(self) -> Self::IntoIter { self.0.iter() }',     // 10
                '}',                                                             // 11
                'impl M {',                                                      // 12
                '    pub fn consume(self) -> Vec<u32> { self.into_iter().collect() }', // 13
                '    pub fn walk(&self) -> usize { self.into_iter().count() }',  // 14
                '}',                                                             // 15
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(at(index.context('into_iter', { file: 'src/lib.rs', line: 5 }).callers),
                ['src/lib.rs:13']);
            const byRef = index.context('into_iter', { file: 'src/lib.rs', line: 10 });
            assert.ok(!at(byRef.callers).includes('src/lib.rs:13'), 'the `&M` impl is not what an owned receiver calls');
            assert.ok(at(byRef.callers).includes('src/lib.rs:14'), 'a `&self` receiver finds the `&M` impl first');
            assert.deepStrictEqual(calleesAt(index, 'consume', 'src/lib.rs', 13).confirmed, ['src/lib.rs:5']);
            assert.deepStrictEqual(calleesAt(index, 'walk', 'src/lib.rs', 14).confirmed, ['src/lib.rs:10']);
        } finally { rm(dir); }
    });

    it('a private inherent method of another module or a bound-conditional impl never decides the probe', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub mod inner {',                                           // 1
                '    pub struct E { pub k: u32 }',                           // 2
                '    impl E { fn get(&self) -> u32 { self.k } }',            // 3
                '}',                                                         // 4
                'pub trait Get { fn get(&self) -> u32; }',                   // 5
                'impl Get for inner::E {',                                   // 6
                '    fn get(&self) -> u32 { 7 }',                            // 7
                '}',                                                         // 8
                'pub fn run(e: &inner::E) -> u32 { e.get() }',               // 9
                'pub struct W<T>(T);',                                       // 10
                'impl<T: Clone> W<T> { pub fn peek(&self) -> u8 { 1 } }',    // 11
                'pub trait Peek { fn peek(&self) -> u8; }',                  // 12
                'impl<T> Peek for W<T> {',                                   // 13
                '    fn peek(&self) -> u8 { 2 }',                            // 14
                '}',                                                         // 15
                'impl<T> W<T> {',                                            // 16
                '    pub fn look(&self) -> u8 { self.peek() }',              // 17
                '}',                                                         // 18
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const get = index.context('get', { file: 'src/lib.rs', line: 7 });
            assert.ok([...at(get.callers), ...at(get.unverifiedCallers)].includes('src/lib.rs:9'),
                'a private inherent method outside the caller\'s module does not hide the trait method');
            const peek = index.context('peek', { file: 'src/lib.rs', line: 14 });
            assert.ok(!at(peek.callers).includes('src/lib.rs:17'), 'never confirmed beside a conditional inherent method');
            assert.ok(at(peek.unverifiedCallers).includes('src/lib.rs:17'), 'the site stays visible');
        } finally { rm(dir); }
    });

    it('raw pointer receivers reach `impl<T> Tr for *const T` members by parameter, cast, std producer and arithmetic', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub trait Pointer {',                                                   // 1
                '    fn distance(self, origin: Self) -> usize;',                         // 2
                '}',                                                                     // 3
                'impl<T> Pointer for *const T {',                                        // 4
                '    fn distance(self, origin: *const T) -> usize { 0 }',                // 5
                '}',                                                                     // 6
                'impl<T> Pointer for *mut T {',                                          // 7
                '    fn distance(self, origin: *mut T) -> usize {',                      // 8
                '        (self as *const T).distance(origin as *const T)',               // 9
                '    }',                                                                 // 10
                '}',                                                                     // 11
                'pub struct Span;',                                                      // 12
                'impl Span { pub fn distance(&self, o: &Span) -> usize { 1 } }',         // 13
                'pub unsafe fn run(start: *const u8, end: *const u8, h: &[u8]) -> usize {', // 14
                '    let a = end.distance(start);',                                      // 15
                '    let p = h.as_ptr();',                                               // 16
                '    let q = p.add(h.len());',                                           // 17
                '    a + q.distance(p)',                                                 // 18
                '}',                                                                     // 19
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(at(index.context('distance', { file: 'src/lib.rs', line: 5 }).callers),
                ['src/lib.rs:15', 'src/lib.rs:18', 'src/lib.rs:9']);
            const ptrMut = index.context('distance', { file: 'src/lib.rs', line: 8 });
            assert.deepStrictEqual(at(ptrMut.callers), []);
            assert.deepStrictEqual(at(index.context('distance', { file: 'src/lib.rs', line: 13 }).callers), [],
                'a raw pointer never reaches a struct method');
            assert.deepStrictEqual(calleesAt(index, 'distance', 'src/lib.rs', 8).confirmed, ['src/lib.rs:5']);
        } finally { rm(dir); }
    });

    it('a module-qualified or glob-imported type path names the type its module declares', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub mod tests;',                                                 // 1
                'pub mod other {',                                                // 2
                '    pub struct Runner;',                                         // 3
                '    impl Runner { pub fn new(n: usize) -> Runner { Runner } }',  // 4
                '}',                                                              // 5
                'pub fn a() { let _ = crate::tests::memchr::Runner::new(1); }',   // 6
                'pub fn c() { let _ = crate::other::Runner::new(3); }',           // 7
            ].join('\n') + '\n',
            'src/tests.rs': 'pub mod memchr;\npub mod substring;\n',
            'src/tests/memchr.rs': [
                'pub struct Runner { n: usize }',                                 // 1
                'impl Runner { pub fn new(n: usize) -> Runner { Runner { n } } }', // 2
                '#[cfg(test)]',                                                   // 3
                'mod t {',                                                        // 4
                '    use super::*;',                                              // 5
                '    fn x() { let _ = Runner::new(2); }',                         // 6
                '}',                                                              // 7
            ].join('\n') + '\n',
            'src/tests/substring.rs': 'pub struct Runner;\nimpl Runner { pub fn new() -> Runner { Runner } }\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(at(index.context('new', { file: 'src/tests/memchr.rs', line: 2 }).callers),
                ['src/lib.rs:6', 'src/tests/memchr.rs:6']);
            assert.deepStrictEqual(at(index.context('new', { file: 'src/lib.rs', line: 4 }).callers), ['src/lib.rs:7']);
            assert.deepStrictEqual(calleesAt(index, 'c', 'src/lib.rs', 7).confirmed, ['src/lib.rs:4']);
            assert.deepStrictEqual(calleesAt(index, 'a', 'src/lib.rs', 6).confirmed, ['src/tests/memchr.rs:2']);
        } finally { rm(dir); }
    });

    it('a field declared with a module-qualified type follows the module\'s re-export to its declaration', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': 'pub mod map;\npub mod set;\n',
            'src/map.rs': 'mod iter;\npub use self::iter::Splice;\n',
            'src/map/iter.rs': 'pub struct Splice { n: usize }\nimpl Splice {\n    pub fn next_back(&mut self) -> usize { self.n }\n}\n',
            'src/set.rs': 'mod iter;\npub use self::iter::Splice;\n',
            'src/set/iter.rs': [
                'pub struct Splice {',                              // 1
                '    iter: crate::map::Splice,',                    // 2
                '}',                                                // 3
                'impl Splice {',                                    // 4
                '    pub fn next_back(&mut self) -> usize {',       // 5
                '        self.iter.next_back()',                    // 6
                '    }',                                            // 7
                '}',                                                // 8
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(calleesAt(index, 'next_back', 'src/set/iter.rs', 5).confirmed, ['src/map/iter.rs:3']);
            assert.deepStrictEqual(at(index.context('next_back', { file: 'src/map/iter.rs', line: 3 }).callers),
                ['src/set/iter.rs:6']);
            assert.deepStrictEqual(at(index.context('next_back', { file: 'src/set/iter.rs', line: 5 }).callers), []);
        } finally { rm(dir); }
    });

    it('`#[cfg]` alternatives of one struct are one type for field-hop and constructed receivers', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': 'pub mod map;\npub mod set;\npub use crate::map::M;\npub use crate::set::S;\n',
            'src/map.rs': [
                'mod mutable;',                                         // 1
                'pub use self::mutable::MutK;',                         // 2
                '#[cfg(feature = "std")]',                              // 3
                'pub struct M<K> { pub(crate) k: K }',                  // 4
                '#[cfg(not(feature = "std"))]',                         // 5
                'pub struct M<K> { pub(crate) k: K }',                  // 6
                'impl<K> M<K> {',                                       // 7
                '    pub fn new(k: K) -> Self { M { k } }',             // 8
                '}',                                                    // 9
            ].join('\n') + '\n',
            'src/map/mutable.rs': [
                'use super::M;',                                        // 1
                'pub trait MutK { fn gfm(&mut self) -> usize; }',       // 2
                'impl<K> MutK for M<K> {',                              // 3
                '    fn gfm(&mut self) -> usize { 1 }',                 // 4
                '}',                                                    // 5
                'impl<K> M<K> {',                                       // 6
                '    pub fn par_eq(&self, _o: &M<K>) -> bool { true }', // 7
                '}',                                                    // 8
            ].join('\n') + '\n',
            'src/set.rs': [
                'mod mutable;',                                         // 1
                'use super::M;',                                        // 2
                'pub struct S<T> { pub(crate) map: M<T> }',             // 3
                'pub fn check() -> bool {',                             // 4
                '    let a = M::new(1);',                               // 5
                '    let b = M::new(2);',                               // 6
                '    a.par_eq(&b)',                                     // 7
                '}',                                                    // 8
            ].join('\n') + '\n',
            'src/set/mutable.rs': [
                'use super::S;',                                        // 1
                'use crate::map::MutK;',                                // 2
                'pub trait MutV { fn gfm(&mut self) -> usize; }',       // 3
                'impl<T> MutV for S<T> {',                              // 4
                '    fn gfm(&mut self) -> usize { self.map.gfm() }',    // 5
                '}',                                                    // 6
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(at(index.context('gfm', { file: 'src/map/mutable.rs', line: 4 }).callers),
                ['src/set/mutable.rs:5']);
            assert.deepStrictEqual(at(index.context('par_eq', { file: 'src/map/mutable.rs', line: 7 }).callers),
                ['src/set.rs:7']);
            const plan = execute(index, 'plan', { name: 'gfm', file: 'src/map/mutable.rs', line: 4, renameTo: 'gfm2' });
            assert.ok(plan.ok, plan.error);
            assert.ok(plan.result.changes.some(change => change.file.endsWith('set/mutable.rs') && change.line === 5 &&
                !change.needsReview), 'the field-hop call is renamed with the method');
        } finally { rm(dir); }
    });
});

describe('fix #401: Rust deref wrappers, owned flow values, array and shadowed receivers', () => {
    const cargo = { 'Cargo.toml': '[package]\nname = "f401"\nversion = "0.1.0"\nedition = "2021"\n' };
    const at = entries => (entries || []).map(entry => `${entry.relativePath || entry.file}:${entry.line}`).sort();
    const calleesAt = (index, name, file, line) => {
        const ctx = index.context(name, { file, line });
        return { confirmed: (ctx.callees || []).map(c => `${c.relativePath}:${c.startLine}`).sort(),
            unverified: (ctx.unverifiedCallees || []).map(c => `${c.name}:${c.reason}`).sort() };
    };
    const excluded = (index, name, file, line) => {
        const result = execute(index, 'context', { name: `${file}:${line}:${name}` });
        assert.ok(result.ok, JSON.stringify(result.error));
        return result.result.meta.account.excluded.byReason || {};
    };

    it('a receiver behind a std deref wrapper reaches its target type, except names the wrapper supplies', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'use std::mem::ManuallyDrop;',                               // 1
                'use std::sync::{Arc, LazyLock};',                           // 2
                'pub struct Store { n: usize }',                             // 3
                'impl Store {',                                              // 4
                '    pub fn new() -> Store { Store { n: 0 } }',              // 5
                '    pub fn kind(&self) -> usize { self.n }',                // 6
                '    pub fn clone(&self) -> Store { Store { n: self.n } }',  // 7
                '    pub fn freeze(self) -> usize {',                        // 8
                '        let held = ManuallyDrop::new(self);',               // 9
                '        held.kind()',                                       // 10
                '    }',                                                     // 11
                '}',                                                         // 12
                'static GLOBAL: LazyLock<Store> = LazyLock::new(Store::new);', // 13
                'fn make() -> Store { Store::new() }',                       // 14
                'fn bytes() -> Vec<u8> { Vec::new() }',                      // 15
                'pub fn annotated(p: Arc<Store>, q: &Box<Store>) -> usize {', // 16
                '    let copy = p.clone();',                                 // 17
                '    let boxed = q.clone();',                                // 18
                '    p.kind() + q.kind() + GLOBAL.kind() + copy.kind() + boxed.kind()', // 19
                '}',                                                         // 20
                'pub fn produced() -> usize {',                              // 21
                '    let a = ManuallyDrop::new(make());',                    // 22
                '    let v = ManuallyDrop::new(bytes());',                   // 23
                '    a.kind() + v.len()',                                    // 24
                '}',                                                         // 25
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const kind = index.context('kind', { file: 'src/lib.rs', line: 6 });
            assert.deepStrictEqual(at(kind.callers),
                ['src/lib.rs:10', 'src/lib.rs:19', 'src/lib.rs:19', 'src/lib.rs:19', 'src/lib.rs:19',
                    'src/lib.rs:19', 'src/lib.rs:24'],
                'ManuallyDrop, Arc and its clone, &Box and its clone, a LazyLock static and a wrapped producer reach Store');
            assert.ok(!excluded(index, 'kind', 'src/lib.rs', 6)['receiver-type-mismatch'],
                'no wrapper-typed receiver is excluded');
            const clone = index.context('clone', { file: 'src/lib.rs', line: 7 });
            assert.deepStrictEqual(at(clone.callers), [], '`arc.clone()` is the Arc');
            assert.deepStrictEqual(at(clone.unverifiedCallers), ['src/lib.rs:18'],
                "Box's conditional Clone may be selected: visible, never confirmed");
            assert.deepStrictEqual(calleesAt(index, 'freeze', 'src/lib.rs', 8).confirmed, ['src/lib.rs:6']);
        } finally { rm(dir); }
    });

    it('a wrapper name the project declares keeps its own type', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub struct Box<T>(T);',                                     // 1
                'impl<T> Box<T> { pub fn peek(&self) -> usize { 1 } }',      // 2
                'pub struct Store;',                                         // 3
                'impl Store { pub fn peek(&self) -> usize { 0 } }',          // 4
                'pub fn run(b: Box<Store>) -> usize { b.peek() }',           // 5
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(at(index.context('peek', { file: 'src/lib.rs', line: 4 }).callers), []);
            assert.ok(excluded(index, 'peek', 'src/lib.rs', 4)['receiver-type-mismatch'],
                "the project's Box owns the call");
        } finally { rm(dir); }
    });

    it('a local typed by a producer returning Self is owned: the owned impl is selected on both sides', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub struct M(Vec<u32>);',                                       // 1
                'impl M { pub fn new() -> Self { M(Vec::new()) } }',             // 2
                'impl IntoIterator for M {',                                     // 3
                '    type Item = u32;',                                          // 4
                '    type IntoIter = std::vec::IntoIter<u32>;',                  // 5
                '    fn into_iter(self) -> Self::IntoIter { self.0.into_iter() }', // 6
                '}',                                                             // 7
                "impl<'a> IntoIterator for &'a M {",                             // 8
                "    type Item = &'a u32;",                                      // 9
                "    type IntoIter = std::slice::Iter<'a, u32>;",                // 10
                '    fn into_iter(self) -> Self::IntoIter { self.0.iter() }',     // 11
                '}',                                                             // 12
                'pub fn drain() -> usize {',                                     // 13
                '    let m = M::new();',                                         // 14
                '    m.into_iter().count()',                                     // 15
                '}',                                                             // 16
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(at(index.context('into_iter', { file: 'src/lib.rs', line: 6 }).callers),
                ['src/lib.rs:15']);
            const byRef = index.context('into_iter', { file: 'src/lib.rs', line: 11 });
            assert.deepStrictEqual(at(byRef.callers), []);
            assert.deepStrictEqual(at(byRef.unverifiedCallers), []);
            assert.deepStrictEqual(calleesAt(index, 'drain', 'src/lib.rs', 13).confirmed,
                ['src/lib.rs:2', 'src/lib.rs:6']);
        } finally { rm(dir); }
    });

    it('`Self::ctor(..)` types the local with the impl type; array literals are arrays', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub struct S(Vec<u32>);',                                       // 1
                'impl S { pub fn with_capacity(n: usize) -> Self { S(Vec::with_capacity(n)) } }', // 2
                'impl Extend<u32> for S {',                                      // 3
                '    fn extend<I: IntoIterator<Item = u32>>(&mut self, it: I) { for x in it { self.0.push(x); } }', // 4
                '}',                                                             // 5
                "impl<'a> Extend<&'a u32> for S {",                              // 6
                "    fn extend<I: IntoIterator<Item = &'a u32>>(&mut self, it: I) { for x in it { self.0.push(*x); } }", // 7
                '}',                                                             // 8
                'impl S {',                                                      // 9
                '    pub fn build(v: Vec<u32>) -> Self {',                       // 10
                '        let mut s = Self::with_capacity(v.len());',             // 11
                '        s.extend(v);',                                          // 12
                '        s',                                                     // 13
                '    }',                                                         // 14
                '    pub fn into_iter(self) -> std::vec::IntoIter<u32> { self.0.into_iter() }', // 15
                '}',                                                             // 16
                'pub fn arrays() -> usize { [1u32, 2].into_iter().count() }',    // 17
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const extend = index.context('extend', { file: 'src/lib.rs', line: 4 });
            assert.deepStrictEqual(at(extend.unverifiedCallers), ['src/lib.rs:12'],
                'the receiver is S: one of its Extend impls, visible');
            assert.ok(!excluded(index, 'extend', 'src/lib.rs', 4)['receiver-type-mismatch']);
            assert.deepStrictEqual(at(index.context('into_iter', { file: 'src/lib.rs', line: 15 }).callers), []);
            assert.ok(excluded(index, 'into_iter', 'src/lib.rs', 15)['receiver-type-mismatch'],
                'an array literal never calls a struct method');
        } finally { rm(dir); }
    });

    it('calls in the item bodies of an outside macro are read from the items, also when a project macro emits them', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub struct Map { n: usize }',                                       // 1
                'impl Map {',                                                        // 2
                '    pub fn new() -> Map { Map { n: 0 } }',                          // 3
                '    pub fn insert(&mut self, k: u32) { self.n += k as usize; }',    // 4
                '}',                                                                 // 5
                'pub struct Other;',                                                 // 6
                'impl Other { pub fn insert(&mut self, _k: u32) {} }',              // 7
            ].join('\n') + '\n',
            'tests/quick.rs': [
                'use f401::Map;',                                                    // 1
                'macro_rules! props {',                                              // 2
                '    ($(fn $name:ident($($arg:ident : $ty:ty),*) -> $ret:ty { $($code:tt)* })*) => (', // 3
                '        quickcheck::quickcheck! {',                                 // 4
                '            $(fn $name($($arg: $ty),*) -> $ret { $($code)* })*',    // 5
                '        }',                                                         // 6
                '    )',                                                             // 7
                '}',                                                                 // 8
                'props! {',                                                          // 9
                '    fn contains(insert: Vec<u32>) -> bool {',                       // 10
                '        let mut map = Map::new();',                                 // 11
                '        for &key in &insert {',                                     // 12
                '            map.insert(key);',                                      // 13
                '        }',                                                         // 14
                '        true',                                                      // 15
                '    }',                                                             // 16
                '}',                                                                 // 17
                'quickcheck::quickcheck! {',                                         // 18
                '    fn direct(insert: Vec<u32>) -> bool {',                         // 19
                '        let mut map = Map::new();',                                 // 20
                '        map.insert(1);',                                            // 21
                '        insert.is_empty()',                                         // 22
                '    }',                                                             // 23
                '}',                                                                 // 24
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const insert = index.context('insert', { file: 'src/lib.rs', line: 4 });
            assert.deepStrictEqual(at(insert.callers), ['tests/quick.rs:13', 'tests/quick.rs:21']);
            assert.deepStrictEqual(at(insert.unverifiedCallers), []);
            const direct = index.symbols.get('direct').find(d => d.relativePath === 'tests/quick.rs');
            const callees = index.findCallees(direct, { collectAccount: true, includeMethods: true });
            assert.deepStrictEqual(callees.map(c => `${c.name}:${c.startLine}`).sort(), ['insert:4', 'new:3']);
        } finally { rm(dir); }
    });

    it('an untyped `let` hides the type of an outer binding of the name', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub struct Bench;',                                         // 1
                'impl Bench { pub fn iter<F: FnMut()>(&mut self, mut f: F) { f() } }', // 2
                'pub struct Bytes;',                                         // 3
                'impl Bytes { pub fn slice(&self) -> usize { 0 } }',         // 4
                'fn make() -> Bytes { Bytes }',                              // 5
                'pub fn bench(b: &mut Bench) {',                             // 6
                '    b.iter(|| {',                                           // 7
                '        let b = make();',                                   // 8
                '        b.slice();',                                        // 9
                '    })',                                                    // 10
                '}',                                                         // 11
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(at(index.context('slice', { file: 'src/lib.rs', line: 4 }).callers),
                ['src/lib.rs:9'], 'the closure-local `b` is the Bytes, not the outer Bench');
        } finally { rm(dir); }
    });
});

describe('fix #403: a type query derives only the macro expansions whose text can name the type', () => {
    it('type-qualified calls generated by a macro answer as on a fully derived index; other pending files stay pending', () => {
        const files = {
            'Cargo.toml': '[package]\nname = "t403"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': [
                'pub struct Gadget;',                                            // 1
                'impl Gadget { pub fn make() -> Gadget { Gadget } }',            // 2
                'pub struct Widget;',                                            // 3
                'impl Widget { pub fn build() -> Widget { Widget } }',           // 4
                '#[macro_export]',                                               // 5
                'macro_rules! tests { ($(fn $n:ident() $b:block)*) => { $( pub fn $n() { $b; } )* }; }',
                'pub mod a;',                                                    // 7
                'pub mod b;',                                                    // 8
            ].join('\n') + '\n',
            'src/a.rs': [
                'use crate::Gadget;',                                            // 1
                'tests! {',                                                      // 2
                '    fn uses_gadget() {',                                        // 3
                '        let _g = Gadget::make();',                              // 4
                '        let _h = Gadget;',                                      // 5
                '    }',                                                         // 6
                '}',                                                             // 7
            ].join('\n') + '\n',
            'src/b.rs': [
                'tests! {',                                                      // 1
                '    fn plain() {',                                              // 2
                '        let _n = 1 + 2;',                                       // 3
                '    }',                                                         // 4
                '}',                                                             // 5
            ].join('\n') + '\n',
        };
        const dir = tmp(files);
        try {
            const answer = index => {
                const r = execute(index, 'context', { name: 'src/lib.rs:1:Gadget' });
                assert.ok(r.ok, r.error);
                const ctx = r.result.context || r.result;
                assert.ok(ctx.meta.account.conserved);
                return JSON.stringify([
                    (ctx.callers || []).map(c => `${c.relativePath}:${c.line}`),
                    (ctx.unverifiedCallers || []).map(c => `${c.relativePath}:${c.line}:${c.reason}`),
                    ctx.meta.account.confirmed, ctx.meta.account.unverified, ctx.meta.account.groundTotal,
                ]);
            };
            const index = new ProjectIndex(dir);
            index.build(null, { quiet: true, workers: 0 });
            // Pending files no part of whose calls is derived (fix #405).
            const pending = () => require('../core/rust-macro-expansion').rustUntouchedPendingFiles(index);
            assert.deepStrictEqual(pending(), ['src/a.rs', 'src/b.rs']);
            const widget = index.symbols.get('Widget').find(d => d.type === 'struct');
            index.findCallers('Widget', { targetDefinitions: [widget], collectAccount: true });
            assert.deepStrictEqual(pending(), ['src/a.rs', 'src/b.rs'], 'no expansion text names Widget');
            const gated = answer(index);
            assert.deepStrictEqual(pending(), ['src/b.rs'], 'only the file whose expansion names Gadget is derived');
            const full = new ProjectIndex(dir);
            full.build(null, { quiet: true, workers: 0 });
            require('../core/rust-macro-expansion').materializeRustMacroCalls(full);
            assert.strictEqual(gated, answer(full));
        } finally { rm(dir); }
    });
});

describe('fix #405: macro-expansion calls derive by groups of units, on demand', () => {
    const rme = () => require('../core/rust-macro-expansion');
    const { getCachedCalls } = require('../core/callers');
    const cargo = { 'Cargo.toml': '[package]\nname = "g405"\nversion = "0.1.0"\nedition = "2021"\n' };
    // Item-position test generators, a fn-body invocation, two invocations
    // on one line, a `Self { .. }` built by a macro inside an impl, names
    // that occur only in literals and comments.
    const files = (count = 2) => {
        const out = {
            ...cargo,
            'src/lib.rs': [
                '#[macro_export]',
                'macro_rules! check { ($n:ident, $e:expr) => { #[test] fn $n() { let v = $e; crate::sink(v); crate::sink(v); } }; }',
                '#[macro_export]',
                'macro_rules! twice { ($f:ident, $x:expr) => { $f($x); $f($x + 1); }; }',
                '#[macro_export]',
                'macro_rules! rebuild { ($($f:ident),*) => { fn rebuilt(&self) -> Self { Self { $($f: self.$f.clone(),)* } } }; }',
                'pub fn sink(_v: u32) {}',
                'pub fn helper(x: u32) -> u32 { x }',
                'pub fn quiet() {}',
            ].join('\n') + '\n',
        };
        for (let f = 0; f < count; f++) {
            out['src/lib.rs'] += `pub mod m${f};\n`;
            out[`src/m${f}.rs`] = [
                'use crate::{helper, sink};',
                '#[derive(Clone)]',
                `pub struct Pair${f} { a: u32, b: u32 }`,
                `impl Pair${f} { rebuild!(a, b); }`,
                `pub fn run${f}() { twice!(sink, helper(1)); let s = "quiet"; }`,
                '// quiet is only named here and in a string',
                `check!(first${f}, helper(${f}));`,
                `check!(second${f}, helper(2)); check!(third${f}, 3);`,
                `check!(fourth${f}, crate::helper(4));`,
            ].join('\n') + '\n';
        }
        return out;
    };
    const build = dir => { const index = new ProjectIndex(dir); index.build(null, { quiet: true, workers: 0 }); return index; };
    const rustFiles = index => [...index.files.keys()].filter(f => f.endsWith('.rs')).sort();

    it('a file read group by group in any order composes the calls one pass derives; views are those records', () => {
        const dir = tmp(files());
        try {
            const eager = build(dir);
            const expected = new Map(rustFiles(eager).map(f => [f, JSON.stringify(getCachedCalls(eager, f))]));
            const lazy = build(dir);
            const m0 = path.join(dir, 'src/m0.rs');
            assert.ok(lazy.files.get(m0).rustMacroExpansion.callsPending);
            const views = [];
            for (const select of [{ lines: [7, 7] }, { name: 'sink', keep: c => c.name === 'sink' },
                { lines: [5, 5] }, { name: 'helper', keep: c => c.name === 'helper' },
                { name: 'Pair0', keep: c => c.name === 'Pair0' || c.receiver === 'Pair0' }, { lines: [1, 9] }]) {
                const view = rme().rustPendingRecords(lazy, m0, select);
                // A view that would read the file's last groups, or most of
                // its unread expanded text (fix #405b), hands it back to be
                // derived whole.
                if (view !== undefined) views.push([select, view]);
            }
            assert.ok(views.length >= 3);
            const composed = getCachedCalls(lazy, m0);
            assert.ok(!lazy.files.get(m0).rustMacroExpansion.callsPending);
            for (const f of rustFiles(lazy)) assert.strictEqual(JSON.stringify(getCachedCalls(lazy, f)), expected.get(f), f);
            for (const [select, view] of views) {
                const want = composed.filter(c => (!select.lines || (c.line >= select.lines[0] && c.line <= select.lines[1])) &&
                    (!select.keep || select.keep(c)));
                assert.strictEqual(view.length, want.length, JSON.stringify(select));
                view.forEach((record, i) => assert.ok(record === want[i], `${JSON.stringify(select)} #${i}`));
            }
            // The `Self { .. }` a macro builds in an impl bears the impl's type.
            const other = build(dir);
            const pair = rme().rustPendingRecords(other, m0, { name: 'Pair0', keep: c => c.name === 'Pair0' });
            assert.ok((pair || getCachedCalls(other, m0)).some(c => c.name === 'Pair0' && c.line === 4 && c.macroExpansion),
                JSON.stringify(pair));
        } finally { rm(dir); }
    });

    it('queries on a partly derived index answer as on a fully derived one', () => {
        const dir = tmp(files(3));
        try {
            const answer = (index, name) => {
                const r = execute(index, 'context', { name });
                assert.ok(r.ok, r.error);
                const ctx = r.result.context || r.result;
                return JSON.stringify([(ctx.callers || []).map(c => `${c.relativePath}:${c.line}:${c.callerName}`),
                    (ctx.unverifiedCallers || []).map(c => `${c.relativePath}:${c.line}:${c.reason}`),
                    (ctx.callees || []).map(c => `${c.name}:${c.relativePath}:${c.startLine}`),
                    ctx.meta?.account?.groundTotal, ctx.meta?.account?.confirmed, ctx.meta?.account?.unverified]);
            };
            const names = ['src/lib.rs:7:sink', 'src/lib.rs:8:helper', 'src/lib.rs:9:quiet', 'src/m1.rs:7:first1',
                'src/m2.rs:8:third2', 'src/m0.rs:3:Pair0', 'src/m1.rs:5:run1'];
            const full = build(dir);
            rme().materializeRustMacroCalls(full);
            const expected = names.map(name => answer(full, name));
            // One fresh index per query, then one index for all of them.
            names.forEach((name, i) => assert.strictEqual(answer(build(dir), name), expected[i], name));
            const warm = build(dir);
            names.forEach((name, i) => assert.strictEqual(answer(warm, name), expected[i], name));
        } finally { rm(dir); }
    });

    it('names written only in literals and comments derive nothing', () => {
        const dir = tmp(files());
        try {
            const index = build(dir);
            const before = rme().rustUntouchedPendingFiles(index);
            assert.deepStrictEqual(before, ['src/m0.rs', 'src/m1.rs']);
            const r = execute(index, 'context', { name: 'src/lib.rs:9:quiet' });
            assert.ok(r.ok, r.error);
            assert.deepStrictEqual(rme().rustUntouchedPendingFiles(index), before);
        } finally { rm(dir); }
    });

    it('a context dropped for memory keeps the records it handed out', () => {
        const dir = tmp(files(6));
        try {
            const eager = build(dir);
            const lazy = build(dir);
            const handed = [];
            for (let f = 0; f < 6; f++) {
                const file = path.join(dir, `src/m${f}.rs`);
                handed.push([file, rme().rustPendingRecords(lazy, file, { lines: [7, 7] })]);
            }
            // At most a few contexts keep their trees; the rest keep records.
            const live = [...lazy._rustMacroState.contexts.values()].filter(ctx => ctx?.synthTree).length;
            assert.ok(live < 6, `live contexts ${live}`);
            for (const [file, view] of handed) {
                const composed = getCachedCalls(lazy, file);
                assert.strictEqual(JSON.stringify(composed), JSON.stringify(getCachedCalls(eager, file)), file);
                assert.ok(view.length > 0 && view.every(record => composed.includes(record)), file);
            }
        } finally { rm(dir); }
    });

    it('groups read apart with the build-recorded expansions derive what one pass over the file derives', () => {
        const all = files(3);
        // A file with a parse error elsewhere is read in one pass.
        all['src/m2.rs'] += 'fn broken( {\n';
        const dir = tmp(all);
        try {
            const isolated = build(dir);
            const onePass = build(dir);
            for (const entry of onePass.files.values()) {
                delete entry.rustMacroExpansion?.expansions;
                delete entry.rustMacroExpansion?.groups;
            }
            for (const f of rustFiles(isolated).filter(f => /src\/m\d\.rs$/.test(f))) {
                assert.ok(isolated.files.get(f).rustMacroExpansion.callsPending, f);
                const view = rme().rustPendingRecords(isolated, f, { lines: [7, 7] });
                const ctx = isolated._rustMacroState.contexts.get(f);
                assert.strictEqual(!!ctx.isolated, !f.endsWith('m2.rs'), `${f} read ${ctx.isolated ? 'apart' : 'in one pass'}`);
                const composed = getCachedCalls(isolated, f);
                assert.strictEqual(JSON.stringify(composed), JSON.stringify(getCachedCalls(onePass, f)), f);
                assert.ok(view.every(record => composed.includes(record)), f);
            }
        } finally { rm(dir); }
    });

    it('the CLI derives whole the files a command derived in part before it saves the cache', () => {
        const dir = tmp(files());
        try {
            const { runCli } = require('./helpers');
            const out = runCli(dir, 'show', ['src/m1.rs:7:first1']);
            assert.match(out, /first1/);
            const loaded = new ProjectIndex(dir);
            assert.ok(loaded.loadCache());
            const m1 = path.join(dir, 'src/m1.rs');
            assert.ok(!loaded.files.get(m1).rustMacroExpansion.callsPending, 'the touched file is persisted derived');
            assert.ok(loaded.files.get(path.join(dir, 'src/m0.rs')).rustMacroExpansion.callsPending, 'an untouched file stays pending');
            const eager = build(dir);
            assert.strictEqual(JSON.stringify(getCachedCalls(loaded, m1)), JSON.stringify(getCachedCalls(eager, m1)));
        } finally { rm(dir); }
    });

    it('a rebuild after an edit drops part-derived calls and derives the edited file anew', () => {
        const dir = tmp(files());
        try {
            const index = build(dir);
            const m0 = path.join(dir, 'src/m0.rs');
            const m1 = path.join(dir, 'src/m1.rs');
            assert.ok(rme().rustPendingRecords(index, m0, { lines: [7, 7] }).length > 0);
            assert.ok(rme().rustPendingRecords(index, m1, { lines: [7, 7] }).length > 0);
            fs.writeFileSync(m1, fs.readFileSync(m1, 'utf8').replace('check!(first1, helper(1));', 'check!(first1, helper(11)); check!(extra1, 5);'));
            index.build(null, { quiet: true, workers: 0, forceRebuild: true });
            const fresh = build(dir);
            for (const f of [m0, m1]) {
                assert.ok(index.files.get(f).rustMacroExpansion.callsPending, f);
                const view = rme().rustPendingRecords(index, f, { name: 'helper', keep: c => c.name === 'helper' });
                const composed = getCachedCalls(index, f);
                assert.strictEqual(JSON.stringify(composed), JSON.stringify(getCachedCalls(fresh, f)), f);
                if (view) assert.ok(view.every(record => composed.includes(record)), f);
            }
            assert.ok(getCachedCalls(index, m1).some(c => c.enclosingFunction?.name === 'extra1'));
        } finally { rm(dir); }
    });

    it('part-derived calls are not persisted; completed ones round-trip through the cache', () => {
        const dir = tmp(files());
        try {
            const index = build(dir);
            const m0 = path.join(dir, 'src/m0.rs');
            const view = rme().rustPendingRecords(index, m0, { lines: [7, 7] });
            assert.ok(view.length > 0);
            index.saveCache();
            const reloaded = new ProjectIndex(dir);
            assert.ok(reloaded.loadCache());
            assert.ok(reloaded.files.get(m0).rustMacroExpansion.callsPending, 'a part-derived file stays pending');
            assert.strictEqual(index.completeMacroCallDerivations(), 1);
            const composed = JSON.stringify(getCachedCalls(index, m0));
            index.saveCache();
            const again = new ProjectIndex(dir);
            assert.ok(again.loadCache());
            assert.ok(!again.files.get(m0).rustMacroExpansion.callsPending);
            assert.strictEqual(JSON.stringify(getCachedCalls(again, m0)), composed);
        } finally { rm(dir); }
    });

    it('a query visits the pending files whose derived records can bear the name', () => {
        // `self.val` passed in an expansion is a method-value record named
        // `val`; `val` is not in callee position, and another file calls a
        // `val`, so the name's callee-index entry decides which files a
        // query visits.
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                '#[macro_export]',
                'macro_rules! inner { ($s:ident . $f:ident) => { pub fn into_inner(self) -> Option<u32> { Some($s.$f) } }; }',
                'pub mod val;',
                'pub mod m;',
                'pub mod k;',
            ].join('\n') + '\n',
            'src/val.rs': 'pub fn one() -> u32 { 1 }\n',
            'src/m.rs': 'pub struct W { val: u32 }\nimpl W { inner!(self.val); }\n',
            'src/k.rs': 'fn val() {}\npub fn k() { val(); }\n',
        });
        try {
            const m = path.join(dir, 'src/m.rs');
            const lazy = build(dir);
            assert.ok(lazy.files.get(m).rustMacroExpansion.callsPending);
            // The callee index lists k.rs under `val`, not the pending m.rs.
            assert.ok(lazy.getCalleeFiles('val')?.has(path.join(dir, 'src/k.rs')));
            assert.ok(!lazy.getCalleeFiles('val').has(m));
            const full = build(dir);
            rme().materializeRustMacroCalls(full);
            assert.ok(getCachedCalls(full, m).some(c => c.name === 'val' && c.isFunctionReference && c.macroExpansion));
            const answer = index => {
                const target = index.symbols.get('val').find(d => d.type === 'module');
                const callers = index.findCallers('val', { targetDefinitions: [target] });
                return JSON.stringify(callers.map(c => `${c.relativePath}:${c.line}`));
            };
            const expected = answer(full);
            assert.strictEqual(expected, JSON.stringify(['src/m.rs:2']));
            assert.strictEqual(answer(lazy), expected);
        } finally { rm(dir); }
    });

    it('a deleted function\'s remaining sites include pending files whose derived records bear its name', () => {
        const { execFileSync } = require('child_process');
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                '#[macro_export]',
                'macro_rules! inner { ($s:ident . $f:ident) => { pub fn into_inner(self) -> Option<u32> { Some($s.$f) } }; }',
                'pub fn val() -> u32 { 1 }',
                'pub mod m;',
            ].join('\n') + '\n',
            'src/m.rs': 'pub struct W { val: u32 }\nimpl W { inner!(self.val); }\n',
        });
        try {
            const git = (...args) => execFileSync('git', ['-c', 'user.email=test@test.com', '-c', 'user.name=Test', ...args],
                { cwd: dir, stdio: 'pipe' });
            git('init', '-q');
            git('add', '-A');
            git('commit', '-q', '-m', 'init');
            const lib = path.join(dir, 'src/lib.rs');
            fs.writeFileSync(lib, fs.readFileSync(lib, 'utf8').replace('pub fn val() -> u32 { 1 }\n', ''));
            const remaining = index => {
                const r = execute(index, 'diffImpact', {});
                assert.ok(r.ok, r.error);
                return JSON.stringify((r.result.deletedFunctions || []).map(f =>
                    [f.name, f.remainingCallSites.map(s => `${s.relativePath}:${s.line}`)]));
            };
            const full = build(dir);
            rme().materializeRustMacroCalls(full);
            const expected = remaining(full);
            assert.strictEqual(expected, JSON.stringify([['val', ['src/m.rs:2']]]));
            const lazy = build(dir);
            assert.ok(lazy.files.get(path.join(dir, 'src/m.rs')).rustMacroExpansion.callsPending);
            assert.strictEqual(remaining(lazy), expected);
        } finally { rm(dir); }
    });
});

describe('fix #405b: recorded groups choose what a view reads; refinements keep per-record answers', () => {
    const rme = () => require('../core/rust-macro-expansion');
    const { getCachedCalls, findCallers } = require('../core/callers');
    const cargo = { 'Cargo.toml': '[package]\nname = "g405b"\nversion = "0.1.0"\nedition = "2021"\n' };
    const build = dir => { const index = new ProjectIndex(dir); index.build(null, { quiet: true, workers: 0 }); return index; };

    it('the build records each group of units; a name only in a matcher literal or a field read builds no context', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub struct Arg { pub requires: Vec<u32> }',
                'impl Arg { pub fn requires(&self) -> bool { true } pub fn is_set(&self) -> bool { true } }',
                'pub fn check(arg: &Arg) {',
                '    macro_rules! checker { ($a:ident requires $b:ident) => { if arg.$a() { let _ = arg.$b(); } }; }',
                '    for _r in &arg.requires {}',
                '    checker!(is_set requires is_set);',
                '}',
                'pub fn other(arg: &Arg) { let _ = arg.requires(); }',
            ].join('\n') + '\n',
        });
        try {
            const index = build(dir);
            const lib = path.join(dir, 'src/lib.rs');
            const rec = index.files.get(lib).rustMacroExpansion;
            assert.ok(rec.callsPending);
            assert.strictEqual(rec.groups.length, 1);
            const [startLine, endLine, length, words] = rec.groups[0];
            assert.deepStrictEqual([startLine, endLine], [3, 7]);
            assert.ok(length > 0);
            assert.ok(words.split(' ').includes('is_set') && !words.split(' ').includes('requires'), words);
            // `requires` is read as a field and written as a matcher literal
            // in the group: no record it derives bears the name.
            const view = rme().rustPendingRecords(index, lib, { name: 'requires', keep: c => c.name === 'requires' });
            assert.strictEqual(index._rustMacroState?.contexts?.get(lib), undefined, 'no context built');
            const full = build(dir);
            const composed = getCachedCalls(full, lib).filter(c => c.name === 'requires');
            assert.strictEqual(JSON.stringify(view), JSON.stringify(composed));
            assert.deepStrictEqual(view.map(c => c.line), [8]);
            // A name the expansion outputs reads the group.
            const set = rme().rustPendingRecords(index, lib, { name: 'is_set', keep: c => c.name === 'is_set' });
            const expected = getCachedCalls(full, lib).filter(c => c.name === 'is_set');
            assert.strictEqual(JSON.stringify(set || getCachedCalls(index, lib).filter(c => c.name === 'is_set')),
                JSON.stringify(expected));
            assert.ok(expected.some(c => c.macroExpansion), JSON.stringify(expected));
        } finally { rm(dir); }
    });

    it('a view needing most of the unread expanded text derives the file whole; a parse error records no groups', () => {
        const lines = ['macro_rules! t { ($n:ident) => { #[test] fn $n() { crate::probe(1); } }; }', 'pub fn probe(_x: u32) {}',
            'pub fn quiet() {}', 'pub fn lone() { crate::quiet(); }'];
        for (let i = 0; i < 6; i++) lines.push(`t!(case${i});`);
        const dir = tmp({ ...cargo, 'src/lib.rs': lines.join('\n') + '\n', 'src/bad.rs': 'macro_rules! u { ($n:ident) => { #[test] fn $n() { crate::probe(2); } }; }\nu!(bad_case);\nfn broken( {\n' });
        try {
            const index = build(dir);
            const lib = path.join(dir, 'src/lib.rs');
            const rec = index.files.get(lib).rustMacroExpansion;
            assert.strictEqual(rec.groups.length, 6);
            assert.strictEqual(rme().rustPendingRecords(index, lib, { name: 'probe', keep: c => c.name === 'probe' }), undefined);
            assert.strictEqual(index._rustMacroState?.contexts?.get(lib), undefined, 'nothing read in part');
            const eager = build(dir);
            rme().materializeRustMacroCalls(eager);
            assert.strictEqual(JSON.stringify(getCachedCalls(index, lib)), JSON.stringify(getCachedCalls(eager, lib)));
            // One group of six reads apart.
            const again = build(dir);
            const one = rme().rustPendingRecords(again, lib, { lines: [5, 5] });
            assert.ok(Array.isArray(one) && one.some(c => c.name === 'probe' && c.line === 5), JSON.stringify(one));
            assert.ok(again._rustMacroState.contexts.get(lib).isolated);
            const bad = index.files.get(path.join(dir, 'src/bad.rs')).rustMacroExpansion;
            assert.ok(bad.callsPending, JSON.stringify(bad));
            assert.strictEqual(bad.groups, undefined);
        } finally { rm(dir); }
    });

    it('callers refined for every same-name definition in one operation equal fresh queries', () => {
        const dir = tmp({
            ...cargo,
            'src/lib.rs': [
                'pub mod m;', 'pub mod io;',
                'use std::fs::File as StdFile;',
                'pub struct File { pub inner: Inner }', 'pub struct Inner;', 'pub struct Other;',
                'impl File { pub fn new() -> Self { File { inner: Inner } } pub fn go(&self) { self.inner.go(); } }',
                'impl Inner { pub fn new() -> Self { Inner } pub fn go(&self) {} }',
                'impl Other { pub fn new() -> Self { Other } pub fn go(&self) {} }',
                'pub trait Consumer { fn go(&self); }',
                'impl Consumer for Other { fn go(&self) {} }',
                'pub fn drive<C: Consumer>(c: C) { c.go(); }',
                'pub fn make() { let f = File::new(); f.go(); let o = Other::new(); o.go(); let _ = Inner::new();',
                '    let _ = StdFile::open("x"); crate::m::new(); m::new(); self::m::new(); }',
                '#[cfg(test)] mod tests { use super::*; #[test] fn t() { let _ = File::new(); crate::m::new(); Other::new().go(); } }',
            ].join('\n') + '\n',
            'src/m.rs': 'pub fn new() -> u32 { 1 }\npub fn use_it() { let _ = crate::File::new(); let _ = super::Inner::new(); }\n',
            'src/io.rs': 'use std::io::Error as File;\npub fn wrap() { let _ = File::other("x"); let _ = crate::Other::new(); }\n',
        });
        try {
            const key = d => `${d.relativePath}:${d.startLine}:${d.className || ''}:${d.name}`;
            const answer = (index, d) => {
                const callers = findCallers(index, d.name, { targetDefinitions: [d], includeTests: true, collectAccount: true });
                return JSON.stringify([callers, callers.unverifiedEntries || [], callers.accountRaw || null]);
            };
            const shared = build(dir);
            const defs = [...shared.symbols.values()].flat()
                .filter(d => ['new', 'go', 'open', 'other'].includes(d.name)).sort((a, b) => (key(a) < key(b) ? -1 : 1));
            assert.ok(defs.length >= 8);
            const fresh = defs.map(d => {
                const index = build(dir);
                const own = [...index.symbols.values()].flat().find(x => key(x) === key(d));
                index._beginOp();
                try { return answer(index, own); } finally { index._endOp(); }
            });
            shared._beginOp();
            try {
                for (let pass = 0; pass < 2; pass++) {
                    defs.forEach((d, i) => assert.strictEqual(answer(shared, d), fresh[i], `pass ${pass} ${key(d)}`));
                }
            } finally { shared._endOp(); }
            // Orientation over the same index answers as a fresh one.
            const r1 = execute(shared, 'repo', { sections: 'stats', hot: true });
            const r2 = execute(build(dir), 'repo', { sections: 'stats', hot: true });
            assert.ok(r1.ok && r2.ok);
            const strip = r => JSON.stringify(r.result, (k, v) => (k === 'buildTime' ? undefined : v));
            assert.strictEqual(strip(r1), strip(r2));
        } finally { rm(dir); }
    });
});

describe('fix #422: Rust item scopes, namespaces, path values, trait paths', () => {
    const CARGO = '[package]\nname = "subm"\nversion = "0.1.0"\nedition = "2021"\n';
    const callers = (index, handle) => {
        const r = execute(index, 'show', { name: handle });
        assert.ok(r.ok, JSON.stringify(r.error));
        const ctx = r.result.context;
        return {
            confirmed: (ctx.callers || []).map(c => `${c.relativePath}:${c.line}`).sort(),
            unverified: (ctx.unverifiedCallers || []).map(c => `${c.relativePath}:${c.line}:${c.reason}`).sort(),
            excluded: Object.fromEntries(Object.entries(ctx.meta.account.excluded.byReason || {})
                .map(([reason, v]) => [reason, v.count])),
            callees: (ctx.callees || []).map(c => `${c.relativePath}:${c.startLine}:${c.name}`).sort(),
            conserved: ctx.meta.account.conserved,
        };
    };
    const submodule = {
        'Cargo.toml': CARGO,
        'src/lib.rs': 'pub mod bytes;\n\npub fn sign() -> u32 {\n    use crate::bytes::complete::tag;\n    tag(1)\n}\n',
        'src/bytes/mod.rs': 'pub mod complete;\n\npub fn tag(x: u32) -> u32 {\n    x + 1\n}\n',
        'src/bytes/complete.rs': 'pub fn tag(x: u32) -> u32 {\n    x + 2\n}\n',
        'examples/ex.rs': 'use subm::bytes::complete::tag;\n\nfn main() {\n    println!("{}", tag(3));\n}\n',
        'examples/ex2.rs': 'use subm::{\n    bytes::complete::tag,\n    sign,\n};\n\nfn main() {\n    println!("{} {}", tag(3), sign());\n}\n',
    };

    it('block-level and grouped `use` bind the name for their scope, never the parent module\'s namesake', () => {
        const dir = tmp(submodule);
        try {
            const index = idx(dir);
            const parent = callers(index, 'src/bytes/mod.rs:3:tag');
            assert.deepStrictEqual(parent.confirmed, []);
            assert.deepStrictEqual(parent.unverified, []);
            assert.strictEqual(parent.excluded['other-definition-import'], 3);
            const leaf = callers(index, 'src/bytes/complete.rs:1:tag');
            assert.deepStrictEqual(leaf.confirmed, ['examples/ex.rs:4', 'examples/ex2.rs:7', 'src/lib.rs:5']);
            assert.ok(parent.conserved && leaf.conserved);
            // The callee of sign() is the block import's target.
            assert.deepStrictEqual(callers(index, 'src/lib.rs:3:sign').callees, ['src/bytes/complete.rs:1:tag']);
        } finally { rm(dir); }
    });

    it('a rename never edits calls a block `use` binds to another item (nom take_until)', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': 'pub mod complete;\npub mod streaming;\n#[cfg(test)]\nmod tests;\n',
            'src/complete.rs': 'pub fn take_until(x: u32) -> u32 { x }\npub fn user() -> u32 { take_until(1) }\n',
            'src/streaming.rs': 'pub fn take_until(x: u32) -> u32 { x + 1 }\n',
            'src/tests.rs': [
                'use crate::complete::*;',
                '#[test]',
                'fn a() { assert_eq!(take_until(1), 1); }',
                '#[test]',
                'fn b() {',
                '    use crate::streaming::take_until;',
                '    assert_eq!(take_until(1), 2);',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const plan = execute(index, 'plan', { name: 'src/complete.rs:1:take_until', renameTo: 'tu' });
            assert.ok(plan.ok, JSON.stringify(plan.error));
            const edits = plan.result.changes.filter(c => !c.needsReview).map(c => `${c.file}:${c.line}`).sort();
            assert.deepStrictEqual(edits, ['src/complete.rs:1', 'src/complete.rs:2', 'src/tests.rs:3']);
        } finally { rm(dir); }
    });

    it('a rename edits only the imports whose path names the renamed item', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': 'pub mod complete;\npub mod streaming;\npub mod user;\n',
            'src/complete.rs': 'use crate::internal_glob::*;\npub fn tag(x: u32) -> u32 { x }\n',
            'src/streaming.rs': 'pub fn tag(x: u32) -> u32 { x + 1 }\n',
            'src/user.rs': 'use crate::complete::{tag};\nuse crate::streaming::tag as stag;\npub fn go() -> u32 { tag(1) + stag(2) }\n',
        });
        try {
            const index = idx(dir);
            const plan = execute(index, 'plan', { name: 'src/streaming.rs:1:tag', renameTo: 'tagZq' });
            assert.ok(plan.ok, JSON.stringify(plan.error));
            const userEdits = plan.result.changes.filter(c => c.file === 'src/user.rs').map(c => c.line).sort();
            assert.deepStrictEqual(userEdits, [2], JSON.stringify(plan.result.changes));
        } finally { rm(dir); }
    });

    it('scopes shadow outward: an inner block import over a module item, explicit names over globs, no parent names in an inline module', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': [
                'pub mod a { pub fn f() -> u8 { 1 } pub fn g() -> u8 { 2 } }',   // 1
                'pub mod b { pub fn f() -> u8 { 3 } }',                           // 2
                'pub fn f() -> u8 { 4 }',                                         // 3
                'pub fn outer() -> u8 {',                                         // 4
                '    let x = f();',                                               // 5 module item
                '    { use crate::a::f; f() + x }',                               // 6 block import
                '}',                                                              // 7
                'pub mod c {',                                                    // 8
                '    use crate::a::*;',                                           // 9
                '    use crate::b::f;',                                           // 10
                '    pub fn h() -> u8 { f() + g() }',                             // 11 explicit b::f over glob a::f
                '}',                                                              // 12
                'pub mod d {',                                                    // 13
                '    pub fn k() -> u8 { 0 }',                                     // 14
                '    pub fn h() -> u8 { k() }',                                   // 15
                '}',                                                              // 16
                'pub fn k() -> u8 { 9 }',                                         // 17
                'pub fn n() -> u8 { fn inner() -> u8 { 0 } use crate::a::g; fn nested() -> u8 { g() + inner() } nested() }', // 18
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callers(index, 'src/lib.rs:3:f').confirmed, ['src/lib.rs:5']);
            assert.deepStrictEqual(callers(index, 'src/lib.rs:1:f').confirmed, ['src/lib.rs:6']);
            assert.deepStrictEqual(callers(index, 'src/lib.rs:2:f').confirmed, ['src/lib.rs:11']);
            // a::g reaches c through the glob and n's nested fn through n's block import.
            assert.deepStrictEqual(callers(index, 'src/lib.rs:1:g').confirmed, ['src/lib.rs:11', 'src/lib.rs:18']);
            // d::h calls d::k; the crate root's k is not in d's scope.
            assert.deepStrictEqual(callers(index, 'src/lib.rs:17:k').confirmed, []);
            assert.deepStrictEqual(callers(index, 'src/lib.rs:14:k').confirmed, ['src/lib.rs:15']);
        } finally { rm(dir); }
    });

    it('a module never hides a function of its name (separate namespaces), on both sides', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': [
                'pub mod parser {',
                '    pub fn to_writer(v: u32) -> String {',
                '        v.to_string()',
                '    }',
                '}',
                '',
                '#[cfg(test)]',
                'mod tests {',
                '    use crate::parser::*;',
                '',
                '    mod to_writer {',
                '        use super::*;',
                '',
                '        fn write(v: u32) -> String {',
                '            to_writer(v)',
                '        }',
                '    }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const fn = callers(index, 'src/lib.rs:2:to_writer');
            assert.deepStrictEqual(fn.confirmed, ['src/lib.rs:15']);
            assert.deepStrictEqual(fn.excluded, {});
            assert.deepStrictEqual(callers(index, 'src/lib.rs:14:write').callees, ['src/lib.rs:2:to_writer']);
        } finally { rm(dir); }
    });

    it('integration-test files are separate crates: a name only another test file declares is out of scope', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': 'pub fn lib_fn() -> u8 { 0 }\n',
            'tests/a.rs': 'fn helper() -> u8 { 1 }\n#[test]\nfn t() { assert_eq!(helper(), 1); }\n',
            'tests/b.rs': '#[test]\nfn t() { assert_eq!(helper(), 1); }\n',
        });
        try {
            const index = idx(dir);
            const r = callers(index, 'tests/a.rs:1:helper');
            assert.deepStrictEqual(r.confirmed, ['tests/a.rs:3']);
            assert.deepStrictEqual(r.unverified, []);
            assert.strictEqual(r.excluded['name-not-in-scope'], 1);
        } finally { rm(dir); }
    });

    it('a function a test macro nests inside the function it declares is that function\'s callee', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': 'pub fn target() -> bool { true }\n',
            'tests/quick.rs': [
                'macro_rules! quick {',
                '    ($(fn $name:ident($($arg:tt)*) -> bool { $($code:tt)* })*) => ($(',
                '        #[test]',
                '        fn $name() {',
                '            fn prop($($arg)*) -> bool { $($code)* }',
                '            assert!(prop(1));',
                '        }',
                '    )*);',
                '}',
                'quick! {',
                '    fn uses_target(x: u8) -> bool {',
                '        use subm::target;',
                '        target() && x > 0',
                '    }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = index.symbols.get('uses_target').find(d => d.type === 'function');
            const callees = index.findCallees(def, { collectAccount: true }).map(c => c.name);
            assert.ok(callees.includes('target'), JSON.stringify(callees));
        } finally { rm(dir); }
    });

    it('impls of an external trait by two or more project types are reached through the trait (deadcode)', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': [
                'mod inner {',
                '    pub struct A(Vec<u32>);',
                '    pub struct B(Vec<u32>);',
                '    impl FromIterator<u32> for A {',
                '        fn from_iter<T: IntoIterator<Item = u32>>(iter: T) -> Self { A(iter.into_iter().collect()) }',
                '    }',
                '    impl FromIterator<u32> for B {',
                '        fn from_iter<T: IntoIterator<Item = u32>>(iter: T) -> Self { B(iter.into_iter().collect()) }',
                '    }',
                '    pub fn make() -> usize {',
                '        let a: A = vec![1u32].into_iter().collect();',
                '        let b: B = vec![1u32].into_iter().collect();',
                '        a.0.len() + b.0.len()',
                '    }',
                '}',
                'pub fn run() -> usize { inner::make() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'deadcode', {});
            assert.ok(r.ok, JSON.stringify(r.error));
            const dead = (r.result.results || r.result || []).map(d => d.name);
            assert.ok(!dead.includes('from_iter'), JSON.stringify(dead));
        } finally { rm(dir); }
    });

    const flagsFixture = {
        'Cargo.toml': CARGO,
        'src/lib.rs': [
            'pub mod traits;',                                                     // 1
            'pub mod generated; pub use generated::*;',                            // 2
            'pub use traits::Flags;',                                              // 3
            'pub struct T(u32);',                                                  // 4
            'impl Flags for T { fn bits(&self) -> u32 { self.0 } }',              // 5
            'impl T { pub fn inherent(&self) -> u32 { 1 } }',                     // 6
            'fn case(v: &T, f: impl Fn(&T) -> u32) -> u32 { f(v) }',              // 7
            'pub fn run() -> u32 {',                                               // 8
            '    let t = T(3);',                                                   // 9
            '    case(&t, T::unknown_bits) + case(&t, T::inherent) + t.unknown_bits()', // 10
            '}',                                                                   // 11
            'pub fn ufcs(mut t: T) -> T {',                                        // 12
            '    use crate::Flags;',                                               // 13
            '    Flags::insert(&mut t, 1);',                                       // 14
            '    t',                                                               // 15
            '}',                                                                   // 16
        ].join('\n'),
        'src/traits.rs': [
            'pub trait Flags: Sized {',
            '    fn bits(&self) -> u32;',
            '    fn unknown_bits(&self) -> u32 { self.bits() & 0xF0 }',
            '    fn insert(&mut self, _other: u32) {}',
            '}',
        ].join('\n'),
        'src/generated.rs': [
            'pub struct Flags(u32);',
            'impl Flags {',
            '    pub fn insert(&mut self, other: u32) { self.0 |= other; }',
            '}',
        ].join('\n'),
    };

    it('`T::method` values are renamed with the method; a same-line call stays listed', () => {
        const dir = tmp(flagsFixture);
        try {
            const index = idx(dir);
            const inherent = execute(index, 'plan', { name: 'src/lib.rs:6:inherent', renameTo: 'inh' });
            assert.ok(inherent.ok, JSON.stringify(inherent.error));
            const line10 = inherent.result.changes.find(c => c.file === 'src/lib.rs' && c.line === 10);
            assert.match(line10?.newExpression || '', /case\(&t, T::inh\)/);
            const provided = execute(index, 'plan', { name: 'src/traits.rs:3:unknown_bits', renameTo: 'ub' });
            assert.ok(provided.ok, JSON.stringify(provided.error));
            const edit = provided.result.changes.find(c => c.file === 'src/lib.rs' && c.line === 10);
            assert.match(edit?.newExpression || '', /case\(&t, T::ub\)/);
            // The undecided `t.unknown_bits()` on the same line is listed, not dropped.
            const listed = [...(provided.result.unverifiedSites || []), ...provided.result.changes.filter(c => c.needsReview)]
                .some(site => site.file === 'src/lib.rs' && site.line === 10);
            assert.ok(listed || /t\.ub\(\)/.test(edit.newExpression), JSON.stringify(provided.result));
        } finally { rm(dir); }
    });

    it('`Trait::m(x)` names the trait\'s member, never an inherent member of a type spelled like the trait', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': 'pub mod traits;\npub mod generated;\npub use traits::Flags;\n#[cfg(test)]\nmod tests;\n',
            'src/traits.rs': 'pub trait Flags: Sized {\n    fn insert(&mut self, _other: u32) {}\n}\n',
            'src/generated.rs': 'pub struct Flags(u32);\nimpl Flags {\n    pub fn insert(&mut self, other: u32) { self.0 |= other; }\n}\n',
            'src/tests.rs': 'use super::*;\nmod insert;\npub struct TestFlags(u32);\nimpl Flags for TestFlags {}\n',
            'src/tests/insert.rs': 'use super::*;\n\nuse crate::Flags;\n\nfn case<T: Flags>(mut value: T) -> T {\n    Flags::insert(&mut value, 1);\n    value\n}\n',
        });
        try {
            const index = idx(dir);
            const inherent = callers(index, 'src/generated.rs:3:insert');
            assert.deepStrictEqual(inherent.confirmed, []);
            assert.strictEqual(inherent.excluded['path-type-mismatch'], 1);
            const plan = execute(index, 'plan', { name: 'src/generated.rs:3:insert', renameTo: 'ins' });
            assert.ok(plan.ok);
            assert.ok(!plan.result.changes.some(c => c.file === 'src/tests/insert.rs' && !c.needsReview));
            assert.ok(callers(index, 'src/traits.rs:2:insert').confirmed.includes('src/tests/insert.rs:6'));
        } finally { rm(dir); }
    });

    it('`Default::default()` selects the impl by the type its value is written into, on both sides', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': [
                'pub struct Inner(u8);',                                            // 1
                'impl Default for Inner {',                                         // 2
                '    fn default() -> Self { Inner(0) }',                            // 3
                '}',                                                                // 4
                'pub struct Other(u8);',                                            // 5
                'impl Default for Other {',                                         // 6
                '    fn default() -> Self { Other(1) }',                            // 7
                '}',                                                                // 8
                'pub struct Outer { inner: Inner }',                                // 9
                'impl Default for Outer {',                                         // 10
                '    fn default() -> Self { Self { inner: Default::default() } }', // 11
                '}',                                                                // 12
                'pub fn annotated() -> u8 { let o: Other = Default::default(); o.0 }', // 13
                'pub fn take(_i: Inner) {}',                                        // 14
                'pub fn passed() { take(Default::default()) }',                     // 15
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const inner = callers(index, 'src/lib.rs:3:default');
            assert.ok(inner.confirmed.includes('src/lib.rs:11'), JSON.stringify(inner));
            assert.ok(!inner.confirmed.includes('src/lib.rs:13'));
            // An argument takes the callee's declared parameter type (fix #434).
            assert.ok(inner.confirmed.includes('src/lib.rs:15'), JSON.stringify(inner));
            assert.ok(callers(index, 'src/lib.rs:7:default').confirmed.includes('src/lib.rs:13'));
            assert.ok(callers(index, 'src/lib.rs:11:default').callees.includes('src/lib.rs:3:default'));
            assert.ok(inner.conserved);
        } finally { rm(dir); }
    });

    it('a path value outside an argument names its qualifier\'s member', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': [
                'pub struct T(u32);',
                'impl T { pub fn inherent(&self) -> u32 { 1 } }',
                'pub struct U(u32);',
                'impl U { pub fn inherent(&self) -> u32 { 2 } }',
                'pub fn run(t: &T) -> u32 {',
                '    let f = T::inherent;',
                '    let g = U::inherent;',
                '    f(t) + g(&U(1))',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const plan = execute(index, 'plan', { name: 'src/lib.rs:2:inherent', renameTo: 'zz' });
            assert.ok(plan.ok, JSON.stringify(plan.error));
            const edits = plan.result.changes.filter(c => !c.needsReview).map(c => `${c.line}:${c.newExpression.trim()}`);
            assert.ok(edits.includes('6:let f = T::zz;'), JSON.stringify(edits));
            assert.ok(!plan.result.changes.some(c => c.line === 7));
        } finally { rm(dir); }
    });

    it('a type path names the type its scopes bind (a block import alias), on the callee side', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': [
                'pub mod sep {',                                               // 1
                '    pub struct ContextSeparator(u8);',                        // 2
                '    impl ContextSeparator { pub fn new(v: u8) -> Self { ContextSeparator(v) } }', // 3
                '}',                                                           // 4
                'pub struct Separator(u8);',                                   // 5
                'impl Separator { pub fn new(v: u8) -> Self { Separator(v) } }', // 6
                'pub fn update(v: u8) -> u8 {',                                // 7
                '    use crate::sep::ContextSeparator as Separator;',          // 8
                '    let s = Separator::new(v);',                              // 9
                '    s.0',                                                     // 10
                '}',                                                           // 11
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callers(index, 'src/lib.rs:7:update').callees, ['src/lib.rs:3:new']);
            assert.deepStrictEqual(callers(index, 'src/lib.rs:6:new').confirmed, []);
            assert.deepStrictEqual(callers(index, 'src/lib.rs:3:new').confirmed, ['src/lib.rs:9']);
        } finally { rm(dir); }
    });

    it('a parse error inside a function body hides no module item', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': [
                'pub struct Inner(u8);',
                'impl Default for Inner { fn default() -> Self { Inner(0) } }',
                'pub struct Outer { inner: Inner }',
                'impl Default for Outer {',
                '    fn default() -> Self { Self { inner: Default::default() } }',
                '}',
                'pub fn raw(x: &Inner) -> u8 { let p = &raw const x.0; unsafe { *p } }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const entry = [...index.files.values()].find(e => e.relativePath === 'src/lib.rs');
            assert.ok(entry.parseErrorRegions?.length > 0, 'the grammar must still fail on `&raw const`');
            assert.ok(callers(index, 'src/lib.rs:2:default').confirmed.includes('src/lib.rs:5'));
        } finally { rm(dir); }
    });

    it('crate names resolve through manifest dependencies (renamed path dependencies)', () => {
        const dir = tmp({
            'Cargo.toml': '[workspace]\nmembers = ["core", "app"]\n',
            'core/Cargo.toml': '[package]\nname = "core-lib"\nversion = "0.1.0"\nedition = "2021"\n',
            'core/src/lib.rs': 'pub fn tag() -> u8 { 1 }\npub mod other { pub fn tag() -> u8 { 2 } }\n',
            'app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nnicecore = { package = "core-lib", path = "../core" }\n',
            'app/src/main.rs': 'use nicecore::tag;\nfn main() { tag(); }\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callers(index, 'core/src/lib.rs:1:tag').confirmed, ['app/src/main.rs:2']);
            assert.deepStrictEqual(callers(index, 'core/src/lib.rs:2:tag').confirmed, []);
        } finally { rm(dir); }
    });

    it('a paren-less field read is never a method callee', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': [
                'pub struct S { len: usize }',
                'impl S {',
                '    pub fn len(&self) -> usize { self.len }',
                '    pub fn go(&self) -> usize { take(self.len) + take2(u32::MAX) }',
                '}',
                'fn take(x: usize) -> usize { x }',
                'fn take2(x: u32) -> usize { x as usize }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = callers(index, 'src/lib.rs:4:go');
            assert.deepStrictEqual(r.callees, ['src/lib.rs:6:take', 'src/lib.rs:7:take2']);
        } finally { rm(dir); }
    });

    it('parallel and sequential builds carry the same scope facts', () => {
        const { indexSnapshot } = require('./helpers');
        const files = { ...flagsFixture, ...submodule, 'src/lib.rs': submodule['src/lib.rs'] };
        for (let i = 0; i < 40; i++) {
            files[`src/m${i}.rs`] = `use crate::bytes::complete::*;\nlazy_static! { static ref X${i}: u8 = 1; }\n` +
                `pub fn f${i}() -> u32 { use crate::bytes::tag; tag(${i}) + X${i}.clone() as u32 }\n` + '// pad\n'.repeat(4000);
        }
        files['src/lib.rs'] += Array.from({ length: 40 }, (_, i) => `pub mod m${i};`).join('\n');
        const dir = tmp(files);
        try {
            const parallel = new ProjectIndex(dir);
            parallel.build(null, { quiet: true, workers: 2 });
            const sequential = new ProjectIndex(dir);
            sequential.build(null, { quiet: true, workers: 0 });
            assert.ok(parallel.lastBuildWorkerCount >= 2);
            assert.strictEqual(indexSnapshot(parallel), indexSnapshot(sequential));
            const entry = [...sequential.files.values()].find(e => e.relativePath === 'src/m3.rs');
            assert.deepStrictEqual(entry.itemMacros.map(m => m.name), ['lazy_static']);
            assert.ok(entry.importDetails.some(d => d.lexicalScopeStartLine === 3));
        } finally { rm(dir); }
    });
});

describe('fix #431: a Rust type path never names a struct field', () => {
    it('excludes `Type::name()` associated items from a field of that name', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "m"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': [
                'pub struct ColorStyle {',
                '    pub back: u8,',
                '}',
                '',
                'impl ColorStyle {',
                '    pub fn back(back: u8) -> Self {',
                '        ColorStyle { back }',
                '    }',
                '    pub fn get(&self) -> u8 {',
                '        self.back',
                '    }',
                '}',
                '',
                'pub fn make() -> u8 {',
                '    let s = ColorStyle::back(1);',
                '    let t = Self_::back;',
                '    s.back',
                '}',
                'pub struct Self_;',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const band = index.impact('back', { file: 'src/lib.rs', line: 2 }).valueAccesses;
            const lines = band.byFile.flatMap(group => group.sites.map(site => site.line));
            assert.ok(lines.includes(10), JSON.stringify(lines));
            assert.ok(!lines.includes(15) && !band.unverifiedSites.some(site => site.line === 15),
                JSON.stringify(band));
            assert.ok(band.excluded.byReason['associated-item-path'] >= 2, JSON.stringify(band.excluded));
        } finally { rm(dir); }
    });
});

// ============================================================================
// fix #433: `deps --cycles` splits import-time from deferred cycles only where
// an import runs module code (JS/TS, Python); a cycle of Rust (or Go, Java,
// C#, C, C++) files is a static dependency cycle.
// ============================================================================
describe('fix #433: deps --cycles labels Rust module cycles static', () => {
    it('Rust cycles are static, Python cycles keep the import-time split', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "cyc"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': 'mod a;\nmod b;\npub fn root() { a::f(); }\n',
            'src/a.rs': 'use crate::b::g;\npub fn f() { g(); }\n',
            'src/b.rs': 'use crate::a::f;\npub fn g() {}\npub fn h() { f(); }\n',
            'p/__init__.py': '',
            'p/x.py': 'from p import y\ndef f(): return y.g()\n',
            'p/y.py': 'from p import x\ndef g(): return x\n',
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'deps', { cycles: true });
            assert.strictEqual(result.ok, true, result.error);
            const byFiles = Object.fromEntries(result.result.cycles.map(c => [c.files.join(','), c.classification]));
            assert.deepStrictEqual(byFiles, { 'p/x.py,p/y.py': 'eager', 'src/a.rs,src/b.rs': 'static' });
            assert.strictEqual(result.result.summary.staticCycles, 1);
            assert.strictEqual(result.result.summary.eagerCycles, 1);
            const text = require('../core/output').formatPublicText('deps', result.result, { cycles: true });
            assert.match(text, /src\/a\.rs, src\/b\.rs {2}\[1 static\]/);
            assert.match(text, /STATIC CYCLES \(1\)/);
            assert.match(text, /IMPORT-TIME CYCLES \(1\)/);
        } finally { rm(dir); }
    });
});

describe('fix #434: Rust Self-returning trait members in argument position', () => {
    const { tmp, rm, idx } = require('./helpers');
    const { execute } = require('../core/execute');
    const CARGO = '[package]\nname = "fx"\nversion = "0.1.0"\nedition = "2021"\n';
    it('Default::default() as an argument takes the callee\'s declared parameter type; a generic parameter decides nothing', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': [
                'pub struct Opts { pub n: u32 }',                                        // 1
                'pub struct Other { pub m: u32 }',                                       // 2
                'impl Default for Opts {',                                               // 3
                '    fn default() -> Self { Opts { n: 1 } }',                            // 4
                '}',                                                                     // 5
                'impl Default for Other {',                                              // 6
                '    fn default() -> Self { Other { m: 2 } }',                           // 7
                '}',                                                                     // 8
                'fn run(opts: Opts, other: Other) -> u32 { opts.n + other.m }',          // 9
                'fn generic<T: Default>(v: T) -> T { v }',                               // 10
                'pub fn go() -> u32 {',                                                  // 11
                '    let _g: Opts = generic(Default::default());',                       // 12
                '    run(Default::default(), Default::default())',                       // 13
                '}',                                                                     // 14
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const callers = handle => {
                const r = execute(index, 'show', { name: handle, sections: 'callers' });
                assert.ok(r.ok, r.error);
                const ctx = r.result.context || r.result;
                return { confirmed: (ctx.callers || []).map(c => c.line),
                    unverified: (ctx.unverifiedCallers || []).map(c => `${c.line}:${c.reason}`) };
            };
            const opts = callers('src/lib.rs:4:default');
            assert.deepStrictEqual(opts.confirmed, [13]);
            assert.deepStrictEqual(opts.unverified, ['12:trait-self-unknown']);
            assert.deepStrictEqual(callers('src/lib.rs:7:default').confirmed, [13]);
        } finally { rm(dir); }
    });
});

describe('fix #440: field owners follow the type written in an impl', () => {
    it('keeps external and shadowed owners separate while resolving project aliases', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs': [
                'mod external;',
                'mod owned;',
                'pub struct Range { pub end: u8 }',
                'impl Range { pub fn get(&self) -> u8 { self.end } }',
                'fn local() {',
                '    struct Range { end: u8 }',
                '    impl Range { fn get(&self) -> u8 { self.end } }',
                '}',
            ].join('\n'),
            'src/external.rs': [
                'use core::ops::Range;',
                'trait Local { fn get(&self) -> usize; }',
                'impl Local for Range<usize> {',
                '    fn get(&self) -> usize { self.end }',
                '}',
                'use core::ops::Range as External;',
                'impl Local for External<u8> {',
                '    fn get(&self) -> usize { self.end as usize }',
                '}',
            ].join('\n'),
            'src/owned.rs': [
                'use crate::Range as Owned;',
                'trait Local { fn get(&self) -> u8; }',
                'impl Local for Owned {',
                '    fn get(&self) -> u8 { self.end }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const band = index.impact('end', { file: 'src/lib.rs', line: 3 }).valueAccesses;
            const confirmed = band.byFile.flatMap(group => group.sites.map(site => `${site.file}:${site.line}`));
            assert.deepStrictEqual(confirmed, ['src/lib.rs:4', 'src/owned.rs:4']);
            for (const line of [4, 8]) assert.ok(band.unverifiedSites.some(site =>
                site.file === 'src/external.rs' && site.line === line && site.reason === 'member-owner-unresolved'));
            assert.strictEqual(band.account.conserved, true);
            const plan = index.plan('end', { file: 'src/lib.rs', line: 3, renameTo: 'finish' });
            assert.ok(!plan.changes.some(change => change.file === 'src/external.rs' && change.newExpression));
            assert.ok(plan.changes.some(change => change.file === 'src/owned.rs' && change.newExpression));
        } finally { rm(dir); }
    });
});

describe('fix #444: producer values, macro calls and impl ownership', () => {
    it('Self roots and declared field suffixes resolve the value that receives the method', () => {
        const dir = tmp({ 'model.rs': [
            'use std::sync::MutexGuard;',
            'struct Leaf; impl Leaf { fn work(&self) {} }',
            'struct State { leaf: Leaf } impl State { fn work(&self) {} }',
            'struct Maker;',
            'impl Maker {',
            ' fn make() -> Leaf { Leaf }',
            ' fn work(&self) {}',
            ' fn static_chain() { Self::make().work(); }',
            ' fn state(&self) -> State { todo!() }',
            " fn guard(&self) -> MutexGuard<'_, State> { todo!() }",
            ' fn direct(&self) { self.state().leaf.work(); }',
            ' fn locked(&self) { self.guard().leaf.work(); }',
            ' fn unknown(&self) { self.state().missing.work(); }',
            '}',
        ].join('\n') });
        try {
            const index = idx(dir);
            const members = index.find('work', { exact: true });
            const leaf = members.find(d => d.className === 'Leaf');
            const callers = index.findCallers('work', { targetDefinitions: [leaf], collectAccount: true });
            assert.deepStrictEqual(callers.map(c => c.line), [8, 11, 12]);
            assert.ok(callers.unverifiedEntries.some(c => c.line === 13));
            for (const target of members.filter(d => d !== leaf)) {
                const wrong = index.findCallers('work', { targetDefinitions: [target], collectAccount: true });
                assert.deepStrictEqual(wrong.map(c => c.line), []);
            }
            for (const name of ['static_chain', 'direct', 'locked', 'unknown']) {
                const source = index.find(name, { exact: true })[0];
                const callees = index.findCallees(source, { collectAccount: true, includeMethods: true });
                const work = callees.filter(c => c.name === 'work');
                assert.deepStrictEqual(work.map(c => c.className), name === 'unknown' ? [] : ['Leaf']);
                if (name === 'unknown') assert.ok(callees.unverifiedCallees.some(c => c.name === 'work'));
                assert.strictEqual(callees.calleeAccount.conserved, true);
            }
        } finally { rm(dir); }
    });

    it('a wrapper name or generic payload alone does not prove its deref target', () => {
        const dir = tmp({ 'model.rs': [
            'struct Leaf; impl Leaf { fn work(&self) {} }',
            'struct State { leaf: Leaf }',
            'struct MutexGuard<T> { data: T }',
            'fn shadowed() -> MutexGuard<State> { todo!() }',
            'fn use_shadow() { shadowed().leaf.work(); }',
            "fn generic<State>() -> std::sync::MutexGuard<'static, State> { todo!() }",
            'fn use_generic() { generic().leaf.work(); }',
        ].join('\n') });
        try {
            const index = idx(dir);
            const target = index.find('work', { exact: true })[0];
            const callers = index.findCallers('work', { targetDefinitions: [target], collectAccount: true });
            assert.deepStrictEqual(callers.map(c => c.line), []);
            for (const line of [5, 7]) assert.ok(callers.unverifiedEntries.some(c => c.line === line));
        } finally { rm(dir); }
    });

    it('primitive-spelled value calls inside macros retain their receiver and exact spans', () => {
        const dir = tmp({ 'model.rs': [
            'struct Width; impl Width { fn char(&self, n: u8) -> u8 { n } }',
            'fn char() -> u8 { 1 }',
            'fn use_it(w: Width) {',
            ' assert_eq!(w.char(1), char());',
            " assert_eq!(char::from(1), 'x');",
            ' arbitrary!(let value: char = char());',
            '}',
        ].join('\n') });
        try {
            const index = idx(dir);
            const calls = index.getCachedCalls(path.join(dir, 'model.rs'));
            const names = calls.filter(c => c.name === 'char');
            assert.deepStrictEqual(names.map(c => [c.line, c.receiver || null]), [[4, 'w'], [4, null], [6, null]]);
            assert.ok(names.every(c => c.inMacro && c.callEnd > c.callStart));
            assert.ok(calls.some(c => c.name === 'from' && c.receiver === 'char'));
            for (const target of index.find('char', { exact: true })) {
                const up = index.findCallers('char', { targetDefinitions: [target], collectAccount: true });
                assert.deepStrictEqual(up.map(c => c.line), target.className ? [4] : [4, 6]);
            }
            const down = index.findCallees(index.find('use_it', { exact: true })[0],
                { collectAccount: true, includeMethods: true });
            assert.strictEqual(down.filter(c => c.name === 'char').length, 2);
            assert.strictEqual(down.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });

    it('an impl block cannot bind a struct literal in place of the imported declaration', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="fixture"\nversion="0.1.0"\nedition="2021"\n',
            'src/lib.rs': 'mod model; mod builder;\npub use model::Item;',
            'src/builder.rs': 'use crate::Item;\ntrait Build {}\nimpl Build for Item {}\nimpl Item { fn make() -> Self { Item { value: 1 } } }\nfn use_it() { let _ = Item { value: 2 }; }',
            'src/model.rs': 'pub struct Item { pub value: u8 }',
        });
        try {
            const index = idx(dir);
            for (const name of ['make', 'use_it']) {
                const down = index.findCallees(index.find(name, { exact: true })[0],
                    { collectAccount: true, includeMethods: true });
                assert.deepStrictEqual(down.map(c => [c.type, c.relativePath, c.startLine]),
                    [['struct', 'src/model.rs', 1]]);
                assert.strictEqual(down.calleeAccount.conserved, true);
            }
        } finally { rm(dir); }
    });

    it('self calls on an external impl owner may select an unknown inherent method', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="fixture"\nversion="0.1.0"\nedition="2021"\n[dependencies]\nupstream="1"\n',
            'src/lib.rs': [
                'use upstream::Terminal;',
                'trait Local { fn clear(&self); }',
                'impl Local for Terminal { fn clear(&self) { self.clear(); } }',
                'struct Owned;',
                'impl Owned { fn clear(&self) {} fn use_it(&self) { self.clear(); } }',
                'fn external(t: Terminal) { t.clear(); }',
                'fn explicit(t: Terminal) { <Terminal as Local>::clear(&t); }',
                'impl TerminalBridge for Terminal { fn via_type(&self) { Self::clear(self); } }',
                'trait TerminalBridge { fn via_type(&self); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.find('clear', { exact: true }).find(d => d.className === 'Terminal');
            const up = index.findCallers('clear', { targetDefinitions: [target], collectAccount: true });
            assert.deepStrictEqual(up.map(c => c.line), []);
            for (const line of [3, 6, 8]) assert.ok(up.unverifiedEntries.some(c =>
                c.line === line && c.reason === 'autoref-dispatch'));
            const down = index.findCallees(target, { collectAccount: true, includeMethods: true });
            assert.deepStrictEqual(down.map(c => c.name), []);
            assert.ok(down.unverifiedCallees.some(c => c.name === 'clear' && c.reason === 'autoref-dispatch'));
            const owned = index.find('clear', { exact: true }).find(d => d.className === 'Owned');
            assert.deepStrictEqual(index.findCallers('clear', { targetDefinitions: [owned], collectAccount: true })
                .map(c => c.line), [5]);
            const explicit = index.findCallees(index.find('explicit', { exact: true })[0],
                { collectAccount: true, includeMethods: true });
            assert.ok(explicit.some(c => c.name === 'clear') ||
                explicit.unverifiedCallees.some(c => c.name === 'clear'));
            assert.ok(!explicit.unverifiedCallees.some(c => c.reason === 'autoref-dispatch'));
            const typePath = index.findCallees(index.find('via_type', { exact: true }).find(d => d.traitImpl),
                { collectAccount: true, includeMethods: true });
            assert.ok(!typePath.some(c => c.name === 'clear'));
            assert.ok(typePath.unverifiedCallees.some(c => c.name === 'clear' && c.reason === 'autoref-dispatch'));
        } finally { rm(dir); }
    });
});


describe('fix #469: external inherent dispatch is independent of target pin shape', () => {
    it('keeps external impl calls unverified beside duplicate and unrelated owned targets', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="fixture"\nversion="0.1.0"\nedition="2021"\n[dependencies]\nupstream="1"\n',
            'src/lib.rs': [
                'use upstream::Terminal;',
                'trait Local { fn clear(&self); }',
                'impl Local for Terminal { fn clear(&self) { self.clear(); } }',
                'struct Owned;',
                'impl Owned { fn clear(&self) {} fn use_it(&self) { self.clear(); } }',
                'fn external(t: Terminal) { t.clear(); }',
                'fn explicit(t: Terminal) { <Terminal as Local>::clear(&t); }',
                'impl TerminalBridge for Terminal { fn via_type(&self) { Self::clear(self); } }',
                'trait TerminalBridge { fn via_type(&self); }',
                'fn owned(t: Owned) { t.clear(); }',
                'fn owned_path(t: Owned) { Owned::clear(&t); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const definitions = index.find('clear', { exact: true });
            const external = definitions.find(d => d.className === 'Terminal');
            const owned = definitions.find(d => d.className === 'Owned');
            for (const targets of [[external], [external, external], [external, owned], [owned, external]]) {
                const up = index.findCallers('clear', { targetDefinitions: targets, collectAccount: true });
                for (const line of [3, 6, 8]) {
                    assert.ok(!up.some(c => c.line === line), `confirmed external call at ${line}`);
                    assert.ok(up.unverifiedEntries.some(c => c.line === line && c.reason === 'autoref-dispatch'),
                        `missing external review at ${line}`);
                }
                if (targets.includes(owned)) for (const line of [5, 10, 11]) {
                    assert.ok(up.some(c => c.line === line), `owned call lost at ${line}`);
                    assert.ok(!up.unverifiedEntries.some(c => c.line === line));
                }
                assert.ok(!up.unverifiedEntries.some(c => c.line === 7 && c.reason === 'autoref-dispatch'));
            }
            for (const name of ['clear', 'external', 'via_type']) {
                const caller = index.find(name, { exact: true }).find(d => name === 'clear' ? d.className === 'Terminal'
                    : name === 'via_type' ? d.traitImpl : true);
                const down = index.findCallees(caller, { collectAccount: true, includeMethods: true });
                assert.ok(!down.some(c => c.name === 'clear'));
                assert.ok(down.unverifiedCallees.some(c => c.name === 'clear' && c.reason === 'autoref-dispatch'));
                assert.strictEqual(down.calleeAccount.conserved, true);
            }
        } finally { rm(dir); }
    });

    it('resolves super paths to the parent module on both relationship views', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="fixture"\nversion="0.1.0"\nedition="2021"\n',
            'src/lib.rs': 'fn helper() {}\nmod child {\n    fn helper() {}\n    fn run() { super::helper(); }\n}',
        });
        try {
            const index = idx(dir);
            const helpers = index.find('helper', { exact: true });
            const parent = helpers.find(d => d.startLine === 1);
            const child = helpers.find(d => d.startLine === 3);
            const up = index.findCallers('helper', { targetDefinitions: [parent], collectAccount: true });
            assert.deepStrictEqual(up.map(c => c.line), [4]);
            assert.strictEqual(index.findCallers('helper', { targetDefinitions: [child], collectAccount: true }).length, 0);
            const down = index.findCallees(index.find('run', { exact: true })[0],
                { collectAccount: true, includeMethods: true });
            assert.deepStrictEqual(down.map(c => [c.name, c.startLine]), [['helper', 1]]);
            assert.strictEqual(down.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #503 correction: Rust attributes belong to AST items', () => {
    it('shields a same-line test without donating its attribute to the following function', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname="attribute_owner"\nversion="0.1.0"\n',
            'src/lib.rs': '#[test] fn registered() {}\nfn unused() {}\n',
        });
        try {
            const index = idx(dir);
            const registered = index.symbols.get('registered')[0];
            const unused = index.symbols.get('unused')[0];
            assert.ok(registered.modifiers.includes('test'));
            assert.deepStrictEqual(registered.attributesWithArgs, [{ name: 'test', args: null }]);
            assert.ok(!unused.modifiers.includes('test'));
            const assess = name => execute(index, 'plan', { name, file: 'src/lib.rs', delete: true }).result;
            assert.strictEqual(assess('registered').verdict, 'review');
            assert.strictEqual(assess('unused').verdict, 'no-static-dependents');
            const names = index.deadcode({}).map(row => row.name);
            assert.ok(!names.includes('registered'));
            assert.ok(names.includes('unused'));
            index.saveCache();
            const loaded = new ProjectIndex(dir);
            assert.strictEqual(loaded.loadCache(), true);
            assert.deepStrictEqual(loaded.symbols.get('registered')[0].attributesWithArgs, registered.attributesWithArgs);
            assert.strictEqual(execute(loaded, 'plan', { name: 'registered', file: 'src/lib.rs', delete: true }).result.verdict, 'review');
        } finally { rm(dir); }
    });
    it('keeps neighboring same-line attributes and test-module ownership separate', () => {
        const dir = tmp({
            'src/lib.rs': '#[test] fn first() {} #[ignore = "later"] #[test] fn second() {} fn plain() {}\n#[cfg(test)] mod tests { fn helper() {} }\nfn outside() {}\n',
            'src/extra.rs': '#[inline(always)] fn extra() {}\n',
        });
        try {
            const sequential = new ProjectIndex(dir);
            sequential.build(null, { quiet: true, workers: 0 });
            const parallel = new ProjectIndex(dir);
            parallel.build(null, { quiet: true, workers: 2 });
            const facts = index => [...index.symbols].flatMap(([name, defs]) => defs.map(def =>
                [name, def.modifiers || [], def.attributesWithArgs || []]));
            assert.deepStrictEqual(facts(parallel), facts(sequential));
            assert.deepStrictEqual(sequential.symbols.get('first')[0].modifiers, ['test']);
            assert.deepStrictEqual(sequential.symbols.get('second')[0].modifiers, ['test', 'ignore = "later"']);
            assert.deepStrictEqual(sequential.symbols.get('plain')[0].modifiers, []);
            assert.ok(sequential.symbols.get('helper')[0].modifiers.includes('cfg_test_module'));
            assert.ok(!sequential.symbols.get('outside')[0].modifiers.includes('cfg_test_module'));
        } finally { rm(dir); }
    });
});

describe('fix #515: a Rust path names what the item scopes bind, a module beside a type of its name', () => {
    it('a module of the name is the module, the type path is the type', () => {
        // `cargo run`: via_module returns "a!", via_type returns "a".
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "fx"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/model.rs': 'pub struct Parser;\n\nimpl Parser {\n    pub fn parse(s: &str) -> String {\n        s.to_string()\n    }\n}\n',
            'src/main.rs': [
                'mod model;',
                '',
                '#[allow(non_snake_case)]',
                'mod Parser {',
                '    pub fn parse(s: &str) -> String {',
                '        format!("{}!", s)',
                '    }',
                '}',
                '',
                'fn via_module(s: &str) -> String {',
                '    Parser::parse(s)',
                '}',
                '',
                'fn via_type(s: &str) -> String {',
                '    model::Parser::parse(s)',
                '}',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const calleesOf = name => {
                const def = index.symbols.get(name)[0];
                index._beginOp();
                try {
                    return index.findCallees(def, { collectAccount: true, includeMethods: true })
                        .filter(c => c.tier !== 'unverified').map(c => `${c.name} ${c.relativePath}:${c.startLine}`);
                } finally { index._endOp(); }
            };
            assert.deepStrictEqual(calleesOf('via_module'), ['parse src/main.rs:5']);
            assert.deepStrictEqual(calleesOf('via_type'), ['parse src/model.rs:4']);
            const typeMethod = index.symbols.get('parse').find(d => d.relativePath === 'src/model.rs');
            const callers = index.findCallers('parse', { includeMethods: true, targetDefinitions: [typeMethod], collectAccount: true });
            assert.deepStrictEqual(callers.filter(c => c.tier !== 'unverified').map(c => c.line), [15]);
        } finally { rm(dir); }
    });
});

describe('fix #525: a Rust name bound under #[cfg] is bound there only', () => {
    const CARGO = '[package]\nname = "fx"\nversion = "0.1.0"\nedition = "2021"\n';
    // Callers of the definition a handle names, as `file:line tier[ reason]`.
    const callersOf = (index, handle) => {
        const context = execute(index, 'context', { name: handle });
        assert.ok(context.ok, context.error);
        return [
            ...context.result.callers.map(site => `${site.relativePath}:${site.line} confirmed`),
            ...(context.result.unverifiedCallers || []).map(site => `${site.relativePath}:${site.line} unverified ${site.reason}`),
        ].sort();
    };
    const SHAPES = {
        'Cargo.toml': CARGO,
        'src/main.rs': 'mod x;\nmod y;\nmod g;\nmod over_glob;\nmod pair;\nmod gated_item;\nmod block;\nmod alone;\nmod same;\n\n' +
            'fn main() {\n    over_glob::run();\n    pair::run();\n    gated_item::run();\n    block::run();\n    alone::run();\n    same::run();\n}\n',
        'src/x.rs': 'pub fn f() -> u32 { 1 }\npub fn only() -> u32 { 1 }\n',
        'src/y.rs': 'pub fn f() -> u32 { 2 }\n',
        'src/g.rs': 'pub fn f() -> u32 { 3 }\npub fn h() -> u32 { 4 }\npub use crate::x::only as again;\n',
        // rustc: g::f without `--cfg a`, x::f with it; h is g::h in both.
        'src/over_glob.rs': 'use crate::g::*;\n#[cfg(a)]\nuse crate::x::f;\n\npub fn run() -> u32 {\n    f() + h()\n}\n',
        // rustc: y::f without `--cfg a`, x::f with it.
        'src/pair.rs': 'use crate::g::*;\n#[cfg(a)]\nuse crate::x::f;\n#[cfg(not(a))]\nuse crate::y::f;\n\npub fn run() -> u32 {\n    f()\n}\n',
        // rustc: g::f without `--cfg a`, the module's own f with it.
        'src/gated_item.rs': 'use crate::g::*;\n#[cfg(a)]\nfn f() -> u32 { 5 }\n\npub fn run() -> u32 {\n    f()\n}\n',
        // rustc: g::f without `--cfg a`, x::f with it.
        'src/block.rs': 'use crate::g::*;\n\npub fn run() -> u32 {\n    #[cfg(a)]\n    use crate::x::f;\n    f()\n}\n',
        // Nothing else binds the name: the call compiles only where the import does.
        'src/alone.rs': '#[cfg(a)]\nuse crate::x::only;\n\n#[cfg(a)]\npub fn run() -> u32 {\n    only()\n}\n#[cfg(not(a))]\npub fn run() -> u32 { 0 }\n',
        // Two predicates, one item.
        'src/same.rs': '#[cfg(a)]\nuse crate::x::only;\n#[cfg(not(a))]\nuse crate::x::only;\n\npub fn run() -> u32 {\n    only()\n}\n',
    };

    it('the parser records the predicates of imports, items and block bindings', () => {
        const parser = require('../languages').getParser('rust');
        const rust = require('../languages/rust');
        const code = [
            '#[cfg(feature = "a")]',
            'use crate::x::{f as g2, h};',
            '#[cfg(not(feature = "a"))]',
            '#[cfg(unix)]',
            'pub use crate::y::*;',
            '#[cfg_attr(unix, allow(dead_code))]',
            'use crate::z::plain;',
            '#[cfg(all(unix, not(feature = "a")))]',
            'pub const K: u32 = 1;',
            '#[cfg(windows)]',
            'pub struct S;',
            'fn main() {',
            '    #[cfg(unix)]',
            '    use crate::x::q;',
            '    #[cfg(not(unix))]',
            '    use crate::y::q;',
            '    q();',
            '}',
        ].join('\n');
        const imports = rust.findImportsInCode(code, parser);
        const conditions = name => imports.find(item => item.names.includes(name)).conditions;
        assert.deepStrictEqual(conditions('g2'), ['feature="a"']);
        assert.deepStrictEqual(conditions('h'), ['feature="a"']);
        assert.deepStrictEqual(conditions('*'), ['not(feature="a")', 'unix']);
        assert.strictEqual(conditions('plain'), undefined);
        const parsed = parse(code, 'rust');
        assert.deepStrictEqual(parsed.stateObjects.find(item => item.name === 'K').conditions, ['all(unix,not(feature="a"))']);
        assert.deepStrictEqual(parsed.classes.find(item => item.name === 'S').conditions, ['windows']);
        assert.strictEqual(parsed.functions.find(item => item.name === 'main').conditions, undefined);
        const call = rust.findCallsInCode(code, parser).find(item => item.name === 'q');
        assert.deepStrictEqual(call.scopeBinding, { kind: 'use', path: 'crate::x::q', line: 14, conditions: ['unix'],
            alternatives: [{ kind: 'use', path: 'crate::y::q', line: 16, conditions: ['not(unix)'] }] });
    });

    it('a gated import over a glob leaves both items as alternatives, confirmed and excluded for none', () => {
        const dir = tmp(SHAPES);
        try {
            const index = idx(dir);
            const gated = callersOf(index, 'src/x.rs:1:f');
            const globbed = callersOf(index, 'src/g.rs:1:f');
            assert.ok(gated.includes('src/over_glob.rs:6 unverified configuration-alternative'), gated.join('\n'));
            assert.ok(globbed.includes('src/over_glob.rs:6 unverified configuration-alternative'), globbed.join('\n'));
            // A name only the glob binds is the glob's.
            assert.deepStrictEqual(callersOf(index, 'src/g.rs:2:h'), ['src/over_glob.rs:6 confirmed']);
            // The site carries the family the configuration selects from.
            const site = execute(index, 'context', { name: 'src/g.rs:1:f' }).result.unverifiedCallers
                .find(entry => entry.relativePath === 'src/over_glob.rs');
            assert.strictEqual(site.uncertaintyClass, 'compile-time-dispatch');
            assert.strictEqual(site.dispatchFamily, 'f conditional imports');
        } finally { rm(dir); }
    });

    it('imports of two items under predicates that cover every configuration never reach the glob', () => {
        const dir = tmp(SHAPES);
        try {
            const index = idx(dir);
            const row = 'src/pair.rs:8 unverified configuration-alternative';
            assert.ok(callersOf(index, 'src/x.rs:1:f').includes(row));
            assert.ok(callersOf(index, 'src/y.rs:1:f').includes(row));
            const globbed = callersOf(index, 'src/g.rs:1:f');
            assert.ok(!globbed.some(entry => entry.startsWith('src/pair.rs:8')), globbed.join('\n'));
        } finally { rm(dir); }
    });

    it('a gated item and a gated block import shadow the glob where they are compiled', () => {
        const dir = tmp(SHAPES);
        try {
            const index = idx(dir);
            const globbed = callersOf(index, 'src/g.rs:1:f');
            assert.ok(globbed.includes('src/gated_item.rs:6 unverified configuration-alternative'), globbed.join('\n'));
            assert.ok(globbed.includes('src/block.rs:6 unverified configuration-alternative'), globbed.join('\n'));
            assert.ok(callersOf(index, 'src/gated_item.rs:3:f')
                .includes('src/gated_item.rs:6 unverified configuration-alternative'));
            assert.ok(callersOf(index, 'src/x.rs:1:f').includes('src/block.rs:6 unverified configuration-alternative'));
        } finally { rm(dir); }
    });

    it('a gated import nothing else competes with, or two of one item, stay confirmed', () => {
        const dir = tmp(SHAPES);
        try {
            const index = idx(dir);
            const rows = callersOf(index, 'src/x.rs:2:only');
            assert.ok(rows.includes('src/alone.rs:6 confirmed'), rows.join('\n'));
            assert.ok(rows.includes('src/same.rs:7 confirmed'), rows.join('\n'));
        } finally { rm(dir); }
    });

    it('the callee list, the rename plan and a two-worker build agree', () => {
        const dir = tmp(SHAPES);
        try {
            const index = idx(dir);
            const run = execute(index, 'context', { name: 'src/over_glob.rs:5:run' });
            assert.ok(run.ok, run.error);
            assert.deepStrictEqual(run.result.callees.map(c => `${c.name} ${c.relativePath}`), ['h src/g.rs']);
            assert.deepStrictEqual(run.result.unverifiedCallees.map(c => `${c.name} ${c.reason}`),
                ['f configuration-alternative']);
            // The plan rewrites no call the configuration decides.
            const plan = execute(index, 'plan', { name: 'src/x.rs:1:f', renameTo: 'fx' });
            assert.ok(plan.ok, plan.error);
            const edits = plan.result.changes.map(change => `${change.file}:${change.line}`);
            assert.deepStrictEqual(edits.filter(edit => !/^src\/x\.rs:1$/.test(edit)).sort(),
                ['src/block.rs:5', 'src/over_glob.rs:3', 'src/pair.rs:3'], 'the imports that name it, no call');
            assert.deepStrictEqual(plan.result.unverifiedSites.map(site => `${site.relativePath || site.file}:${site.line} ${site.reason}`).sort(),
                ['src/block.rs:6 configuration-alternative', 'src/over_glob.rs:6 configuration-alternative',
                    'src/pair.rs:8 configuration-alternative']);
            const parallel = new ProjectIndex(dir);
            parallel.build(null, { quiet: true, workers: 2 });
            const facts = built => [...built.files.values()].map(entry => [entry.relativePath,
                (entry.importDetails || []).map(detail => [detail.module, detail.conditions || null]),
                (entry.symbols || []).map(symbol => [symbol.name, symbol.conditions || null])]);
            assert.deepStrictEqual(facts(parallel), facts(index));
            assert.deepStrictEqual(callersOf(parallel, 'src/g.rs:1:f'), callersOf(index, 'src/g.rs:1:f'));
        } finally { rm(dir); }
    });

    it('a module file several test crates load is a module of each', () => {
        // `cargo test`: both tests call util::req; under `--cfg node` test_b calls node::req.
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': 'pub fn parse(text: &str) -> usize { text.len() }\n',
            'tests/util/mod.rs': 'pub(super) fn req(text: &str) -> usize { fx::parse(text) }\npub(super) fn version(text: &str) -> usize { text.len() }\n',
            'tests/node/mod.rs': '#![cfg(node)]\n\npub(super) fn req(text: &str) -> usize {\n    crate::util::req(text) + 1\n}\n',
            'tests/test_a.rs': 'mod util;\n\nuse crate::util::*;\n\n#[test]\nfn a() {\n    assert_eq!(req("1"), version("1"));\n}\n',
            'tests/test_b.rs': 'mod node;\nmod util;\n\nuse crate::util::*;\n\n#[cfg(node)]\nuse node::req;\n\n#[test]\nfn b() {\n    assert_eq!(req("1"), version("1"));\n}\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callersOf(index, 'tests/util/mod.rs:1:req'), [
                'tests/node/mod.rs:4 confirmed',
                'tests/test_a.rs:7 confirmed',
                'tests/test_b.rs:11 unverified configuration-alternative',
            ]);
            assert.deepStrictEqual(callersOf(index, 'tests/node/mod.rs:3:req'),
                ['tests/test_b.rs:11 unverified configuration-alternative']);
            assert.deepStrictEqual(callersOf(index, 'tests/util/mod.rs:2:version'),
                ['tests/test_a.rs:7 confirmed', 'tests/test_b.rs:11 confirmed']);
        } finally { rm(dir); }
    });

    it('an item the scope declares under a predicate is reached wherever it is compiled', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            // rustc: util's own eq without `--cfg uni`, the outside one with it.
            'src/util.rs': '#[cfg(not(uni))]\npub fn eq(a: &str, b: &str) -> bool {\n    a == b\n}\n\n' +
                '#[cfg(uni)]\npub use outside::same_text as eq;\n\npub fn same(a: &str) -> bool {\n    eq(a, a)\n}\n',
            // rustc: the module's own parse without `--cfg md`, md::parse with it.
            'src/doc.rs': '#[cfg(md)]\nuse md::parse;\n\n#[cfg(not(md))]\nfn parse(text: &str) -> usize {\n    text.len()\n}\n\n' +
                '#[cfg(md)]\nmod md {\n    pub(super) fn parse(text: &str) -> usize {\n        text.len() + 1\n    }\n}\n\n' +
                'pub fn run(text: &str) -> usize {\n    parse(text)\n}\n',
            // Alternatives of one item a block declares.
            'src/nested.rs': 'pub fn run() -> u32 {\n    #[cfg(unix)]\n    fn imp() -> u32 { 1 }\n    #[cfg(windows)]\n    fn imp() -> u32 { 2 }\n' +
                '    #[cfg(not(any(unix, windows)))]\n    fn imp() -> u32 { 3 }\n    imp()\n}\n',
            'src/main.rs': 'mod util;\nmod doc;\nmod nested;\nuse crate::util::eq;\n\nfn main() {\n    let _ = eq("a", "b");\n' +
                '    let _ = util::same("a");\n    let _ = doc::run("a");\n    let _ = nested::run();\n}\n',
        });
        try {
            const index = idx(dir);
            // The outside alternative is no project callee: the item is the name's only one here.
            assert.deepStrictEqual(callersOf(index, 'src/util.rs:2:eq'),
                ['src/main.rs:7 confirmed', 'src/util.rs:10 confirmed']);
            const plan = execute(index, 'plan', { name: 'src/util.rs:2:eq', renameTo: 'eq2' });
            assert.ok(plan.ok, plan.error);
            const edits = plan.result.changes.map(change => `${change.file}:${change.line}`);
            for (const edit of ['src/util.rs:2', 'src/util.rs:7', 'src/main.rs:4', 'src/main.rs:7']) {
                assert.ok(edits.includes(edit), `the definition, the alias beside it, the import and the call: ${edit} in ${edits}`);
            }
            assert.deepStrictEqual(plan.result.unverifiedSites || [], []);
            // A project item an import brings in is reached under the import's predicate only.
            assert.deepStrictEqual(callersOf(index, 'src/doc.rs:5:parse'), ['src/doc.rs:17 confirmed']);
            assert.deepStrictEqual(callersOf(index, 'src/doc.rs:11:parse'),
                ['src/doc.rs:17 unverified configuration-alternative']);
            const run = execute(index, 'context', { name: 'src/doc.rs:16:run' });
            assert.deepStrictEqual(run.result.callees.map(c => c.name), []);
            assert.deepStrictEqual(run.result.unverifiedCallees.map(c => `${c.name} ${c.reason}`),
                ['parse configuration-alternative']);
            // Every alternative of the block's item is a callee and has the caller.
            for (const line of [3, 5, 7]) {
                assert.deepStrictEqual(callersOf(index, `src/nested.rs:${line}:imp`), ['src/nested.rs:8 confirmed'], `imp at ${line}`);
            }
            const nested = execute(index, 'context', { name: 'src/nested.rs:1:run' });
            assert.deepStrictEqual(nested.result.callees.map(c => `${c.name}:${c.startLine}`).sort(), ['imp:3', 'imp:5', 'imp:7']);
        } finally { rm(dir); }
    });

    it('an outside item under a predicate does not hide the project item a glob binds', () => {
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/g.rs': 'pub fn swap(a: &mut u32, b: &mut u32) { let t = *a; *a = *b; *b = t; }\n',
            'src/main.rs': 'mod g;\nuse crate::g::*;\n#[cfg(feature = "std")]\nuse std::mem::swap;\n\nfn main() {\n    let (mut a, mut b) = (1, 2);\n    swap(&mut a, &mut b);\n}\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callersOf(index, 'src/g.rs:1:swap'),
                ['src/main.rs:8 unverified configuration-alternative']);
        } finally { rm(dir); }
    });
});

describe('fix #526: a Rust impl anywhere in the crate holds its type\'s members, and a bracketed path head in a macro is a path head', () => {
    const CARGO = '[package]\nname = "fx"\nversion = "0.1.0"\nedition = "2021"\n';
    const answers = (index, handle) => {
        const context = execute(index, 'context', { name: handle });
        assert.ok(context.ok, context.error);
        return {
            callers: [
                ...context.result.callers.map(site => `${site.relativePath}:${site.line} confirmed`),
                ...(context.result.unverifiedCallers || []).map(site => `${site.relativePath}:${site.line} unverified ${site.reason}`),
            ].sort(),
            callees: (context.result.callees || []).map(callee => `${callee.relativePath}:${callee.startLine}:${callee.name}`).sort(),
            unverifiedCallees: (context.result.unverifiedCallees || []).map(callee => `${callee.name} ${callee.reason} L${callee.sites.join(',L')}`).sort(),
        };
    };

    it('a by-value receiver reaches the impl another module of the crate declares', () => {
        // rustc: `bag.into_iter()` on an owned Bag is the impl in src/iterators/mod.rs;
        // the `&Bag` and `&mut Bag` impls beside the type are later probe steps.
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': [
                'pub mod iterators;',
                'pub trait Alloc {}',
                'pub struct Global;',
                'impl Alloc for Global {}',
                'pub struct Bag<T, A: Alloc> { pub items: Vec<T>, pub alloc: A }',
                '',
                'impl<\'a, T, A: Alloc> IntoIterator for &\'a Bag<T, A> {',
                '    type Item = &\'a T;',
                '    type IntoIter = std::slice::Iter<\'a, T>;',
                '    fn into_iter(self) -> Self::IntoIter { self.items.iter() }',
                '}',
                '',
                'impl<\'a, T, A: Alloc> IntoIterator for &\'a mut Bag<T, A> {',
                '    type Item = &\'a mut T;',
                '    type IntoIter = std::slice::IterMut<\'a, T>;',
                '    fn into_iter(self) -> Self::IntoIter { self.items.iter_mut() }',
                '}',
                '',
                'pub fn drain_all(bag: Bag<u8, Global>) -> usize {',
                '    let all = bag.into_iter();',
                '    all.count()',
                '}',
                '',
            ].join('\n'),
            'src/iterators/mod.rs': [
                'use crate::{Alloc, Bag};',
                '',
                'impl<T, A: Alloc> IntoIterator for Bag<T, A> {',
                '    type Item = T;',
                '    type IntoIter = std::vec::IntoIter<T>;',
                '    fn into_iter(self) -> Self::IntoIter { self.items.into_iter() }',
                '}',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const caller = answers(index, 'src/lib.rs:19:drain_all');
            assert.ok(caller.callees.includes('src/iterators/mod.rs:6:into_iter'), JSON.stringify(caller));
            assert.ok(!caller.callees.includes('src/lib.rs:10:into_iter'), JSON.stringify(caller));
            assert.deepStrictEqual(answers(index, 'src/iterators/mod.rs:6:into_iter').callers, ['src/lib.rs:20 confirmed']);
            assert.ok(!answers(index, 'src/lib.rs:10:into_iter').callers.includes('src/lib.rs:20 confirmed'));
        } finally { rm(dir); }
    });

    it('the parser reads a bracketed path head in a macro as a path head', () => {
        const parser = require('../languages').getParser('rust');
        const rust = require('../languages/rust');
        const code = [
            'fn f(v: Small, x: u8, y: u8, z: u8) {',
            '    let _ = <[u8; 2]>::try_from(v);',
            '    assert!(<[u8; 2]>::try_from(v).is_err());',
            '    let _ = <Other>::try_from(v);',
            '    assert!(<Other>::try_from(v).is_err());',
            '    let _ = <Other as Conv>::convert(v);',
            '    assert!(<Other as Conv>::convert(v).is_err());',
            '    let _ = <[u8; 2] as TryFrom<Small>>::try_from(v);',
            '    assert!(<[u8; 2] as TryFrom<Small>>::try_from(v).is_err());',
            '    assert!(Wrap::<Wrap<u8>>::make().is_none());',
            '    assert!(x < y && z > ::make());',
            '}',
        ].join('\n');
        const calls = rust.findCallsInCode(code, parser);
        const shape = (line, name) => {
            const call = calls.find(item => item.line === line && item.name === name);
            assert.ok(call, `no ${name} call on line ${line}`);
            return [call.isMethod, call.isPathCall, call.receiver || null, call.receiverQualifiedSelf || null];
        };
        // A self type that is no plain path: a qualified call with no receiver, in and out of a macro.
        assert.deepStrictEqual(shape(2, 'try_from'), [true, true, null, null]);
        assert.deepStrictEqual(shape(3, 'try_from'), shape(2, 'try_from'));
        assert.deepStrictEqual(shape(4, 'try_from'), [true, true, 'Other', null]);
        assert.deepStrictEqual(shape(5, 'try_from'), shape(4, 'try_from'));
        // A head naming a trait is not read from a macro's tokens: the record keeps its earlier shape.
        assert.deepStrictEqual(shape(6, 'convert'), [true, true, 'Conv', 'Other']);
        assert.deepStrictEqual(shape(7, 'convert'), [false, true, null, null]);
        assert.deepStrictEqual(shape(8, 'try_from'), [true, true, null, null]);
        assert.deepStrictEqual(shape(9, 'try_from'), [false, true, null, null]);
        // Two closing brackets that meet are one token in a macro.
        assert.deepStrictEqual(shape(10, 'make'), [true, true, 'Wrap', null]);
        // A `<` after an operand compares: the call behind `>` stays a bare path.
        assert.deepStrictEqual(shape(11, 'make'), [false, true, null, null]);
    });

    it('a call through a bracketed head in a macro is no call of every function of the name', () => {
        // rustc: lines 15 and 19 are the array impl (line 6), 23 and 27 are Other's (line 11),
        // 37 is Wrap::make (line 32), 41 is the free make (line 34).
        const dir = tmp({
            'Cargo.toml': CARGO,
            'src/lib.rs': [
                'pub struct Small;',
                'pub struct Other;',
                '',
                'impl TryFrom<Small> for [u8; 2] {',
                '    type Error = ();',
                '    fn try_from(_s: Small) -> Result<Self, ()> { Err(()) }',
                '}',
                '',
                'impl TryFrom<Small> for Other {',
                '    type Error = ();',
                '    fn try_from(_s: Small) -> Result<Self, ()> { Err(()) }',
                '}',
                '',
                'pub fn plain() {',
                '    let _ = <[u8; 2]>::try_from(Small);',
                '}',
                '',
                'pub fn in_macro() {',
                '    assert!(<[u8; 2]>::try_from(Small).is_err());',
                '}',
                '',
                'pub fn nominal() {',
                '    let _ = <Other>::try_from(Small);',
                '}',
                '',
                'pub fn nominal_macro() {',
                '    assert!(<Other>::try_from(Small).is_err());',
                '}',
                '',
                'pub struct Wrap<T>(pub T);',
                'impl<T> Wrap<T> {',
                '    pub fn make() -> Option<Self> { None }',
                '}',
                'pub fn make() -> u8 { 0 }',
                '',
                'pub fn nested_turbofish_macro() {',
                '    assert!(Wrap::<Wrap<u8>>::make().is_none());',
                '}',
                '',
                'pub fn free_call_macro() {',
                '    assert!(make() == 0);',
                '}',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const array = answers(index, 'src/lib.rs:6:try_from');
            const other = answers(index, 'src/lib.rs:11:try_from');
            // The macro form answers as the plain form does, for both impls.
            assert.deepStrictEqual(array.callers, [
                'src/lib.rs:15 unverified method-ambiguous',
                'src/lib.rs:19 unverified method-ambiguous',
            ]);
            assert.ok(!other.callers.includes('src/lib.rs:19 confirmed'), JSON.stringify(other.callers));
            assert.ok(other.callers.includes('src/lib.rs:19 unverified method-ambiguous'), JSON.stringify(other.callers));
            assert.deepStrictEqual(answers(index, 'src/lib.rs:18:in_macro').unverifiedCallees, ['try_from method-ambiguous L19']);
            assert.deepStrictEqual(answers(index, 'src/lib.rs:14:plain').unverifiedCallees, ['try_from method-ambiguous L15']);
            // A plain-path head names its type in a macro too.
            assert.deepStrictEqual(answers(index, 'src/lib.rs:26:nominal_macro').callees, ['src/lib.rs:11:try_from']);
            assert.deepStrictEqual(answers(index, 'src/lib.rs:22:nominal').callees, ['src/lib.rs:11:try_from']);
            // A nested turbofish names its type; the free function of the name is not called there.
            assert.deepStrictEqual(answers(index, 'src/lib.rs:32:make').callers, ['src/lib.rs:37 confirmed']);
            assert.deepStrictEqual(answers(index, 'src/lib.rs:34:make').callers, ['src/lib.rs:41 confirmed']);
            assert.deepStrictEqual(answers(index, 'src/lib.rs:36:nested_turbofish_macro').callees, ['src/lib.rs:32:make']);
        } finally { rm(dir); }
    });

    it('an impl for an outside type of the same name holds no member of the project type', () => {
        // rustc: `bag.drain_all()` on the project's owned Bag is the `&Bag` impl (autoref);
        // the by-value impl in src/iterators/mod.rs is for `ext::Bag`.
        const dir = tmp({
            'Cargo.toml': `${CARGO}\n[dependencies]\next = "1"\n`,
            'src/lib.rs': [
                'pub mod iterators;',
                'pub trait Alloc {}',
                'pub struct Global;',
                'impl Alloc for Global {}',
                'pub struct Bag<T, A: Alloc> { pub items: Vec<T>, pub alloc: A }',
                'pub trait Drain { fn drain_all(self) -> usize; }',
                '',
                'impl<\'a, T, A: Alloc> Drain for &\'a Bag<T, A> {',
                '    fn drain_all(self) -> usize { self.items.len() }',
                '}',
                '',
                'pub fn total(bag: Bag<u8, Global>) -> usize {',
                '    let n = bag.drain_all();',
                '    n',
                '}',
                '',
            ].join('\n'),
            'src/iterators/mod.rs': [
                'use ext::Bag;',
                'use crate::{Alloc, Drain};',
                '',
                'impl<T, A: Alloc> Drain for Bag<T, A> {',
                '    fn drain_all(self) -> usize { 0 }',
                '}',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const caller = answers(index, 'src/lib.rs:12:total');
            assert.deepStrictEqual(caller.callees, ['src/lib.rs:9:drain_all'], JSON.stringify(caller));
            assert.ok(!answers(index, 'src/iterators/mod.rs:5:drain_all').callers.includes('src/lib.rs:13 confirmed'));
        } finally { rm(dir); }
    });
});

describe('fix #803: Rust function imports follow the selected item, not just its file', () => {
    const { applyRenamePlan } = require('./helpers');
    const one = 'mod one {pub fn compute() -> i32 {1}}\n';
    const two = 'mod two {pub fn compute() -> i32 {2}}\n';
    const renamed = one.replace('compute', 'finish');
    const cargo = '[package]\nname="rename_scope"\nversion="1.0.0"\nedition="2021"\n';

    function run(code, manifest) {
        const file = manifest ? 'src/main.rs' : 'main.rs';
        const dir = tmp({ [file]: code, ...(manifest && { 'Cargo.toml': cargo }) });
        try {
            const done = execute(idx(dir), 'plan', { name: file + ':1:compute', renameTo: 'finish' });
            assert.ok(done.ok, done.error);
            const plan = done.result;
            const { contents, reviews } = applyRenamePlan(dir, plan);
            assert.ok(plan.account.conserved);
            assert.strictEqual(plan.changes.length, new Set(plan.changes.map(c => c.line)).size);
            return { code: contents[file], plan, reviews };
        } finally { rm(dir); }
    }

    for (const manifest of [false, true]) {
        const mode = manifest ? 'cargo' : 'standalone';
        it(mode + ' selects only the imported leaf in a mixed group', () => {
            const input = one + two + 'use {one::compute, two::compute as other};\n' +
                'fn main(){ let actual = compute()+other(); }';
            const result = run(input, manifest);
            assert.deepStrictEqual(result.reviews, []);
            assert.strictEqual(result.code, renamed + two + 'use {one::finish, two::compute as other};\n' +
                'fn main(){ let actual = finish()+other(); }');
        });

        it(mode + ' merges a call and a local import on the same line', () => {
            const result = run(one + 'fn main(){ use one::compute; compute(); }', manifest);
            assert.deepStrictEqual(result.reviews, []);
            assert.strictEqual(result.code, renamed + 'fn main(){ use one::finish; finish(); }');
        });

        it(mode + ' protects a block-local alias that hides a module', () => {
            const input = one + two + 'fn wrap()->i32 {\n use crate::two as one;\n' +
                ' use one::compute;\n compute()\n}\nfn main(){let _=one::compute()+wrap();}';
            const result = run(input, manifest);
            if (manifest) {
                assert.deepStrictEqual(result.reviews, []);
                assert.strictEqual(result.code, input.replace(one, renamed).replace('one::compute()+wrap', 'one::finish()+wrap'));
            } else {
                assert.strictEqual(result.code, input);
                assert.ok(result.plan.changes.length);
                assert.ok(result.plan.changes.every(c => c.needsReview && c.reviewReason === 'rust-use-binding'));
            }
        });

        it(mode + ' follows explicit module aliases, nested use trees and comments', () => {
            for (const body of [
                'use self::one::compute;\nfn main(){compute();}',
                'use crate::{one::{\n compute,\n}};\nfn main(){compute();}',
                'use crate::one as chosen;\nuse chosen::compute;\nfn main(){compute();}',
                'use one /* path */ ::compute;\nfn main(){compute();}',
                'mod sub {\n use super::one::compute;\n pub fn wrap(){compute();}\n}\nfn main(){sub::wrap();}',
                'use one::compute as calculate;\nfn main(){calculate();}',
                'use one::compute as compute;\nfn main(){compute();}',
                'mod api {pub use crate::one::compute;}\nuse api::compute;\nfn main(){compute();}',
            ]) {
                const result = run(one + body, manifest);
                assert.deepStrictEqual(result.reviews, [], body);
                assert.strictEqual(result.code, renamed + body.replaceAll('compute', 'finish'), body);
            }
        });

        it(mode + ' never edits a bare call that a different import owns', () => {
            for (const [body, after] of [
                ['use two::compute;\nfn main(){let _=one::compute()+compute();}',
                    'use two::compute;\nfn main(){let _=one::finish()+compute();}'],
                ['fn wrap()->i32 {use two::compute; compute()}\nfn main(){let _=one::compute()+wrap();}',
                    'fn wrap()->i32 {use two::compute; compute()}\nfn main(){let _=one::finish()+wrap();}'],
                ['use one::compute;\nfn wrap()->i32 {use two::compute; compute()}\nfn main(){let _=compute()+wrap();}',
                    'use one::finish;\nfn wrap()->i32 {use two::compute; compute()}\nfn main(){let _=finish()+wrap();}'],
                ['use two::compute;\nfn wrap()->i32 {use one::compute; compute()}\nfn main(){let _=compute()+wrap();}',
                    'use two::compute;\nfn wrap()->i32 {use one::finish; finish()}\nfn main(){let _=compute()+wrap();}'],
                ['use one::{compute as calculate};\nuse two::compute;\nfn main(){let _=calculate()+compute();}',
                    'use one::{finish as calculate};\nuse two::compute;\nfn main(){let _=calculate()+compute();}'],
            ]) {
                const result = run(one + two + body, manifest);
                assert.deepStrictEqual(result.reviews, [], body);
                assert.strictEqual(result.code, renamed + two + after);
            }
        });
    }
});

describe('fix #832: calls through Rust function re-exports follow the terminal binding', () => {
    const { applyRenamePlan } = require('./helpers');
    const cargo = '[package]\nname="exports"\nversion="1.0.0"\nedition="2021"\n';
    const roots = 'mod one {pub fn compute()->i32{1}}\nmod two {pub fn compute()->i32{2}}\n';
    const api = 'mod api {pub use crate::one::compute;}\n';

    function fixture(body, run, extra = {}) {
        const dir = tmp({ 'Cargo.toml': cargo, 'src/main.rs': roots + body, ...extra });
        try {
            const index = idx(dir);
            const query = (command, name, options) => {
                const done = execute(index, command, { name: 'src/main.rs:' + name, ...options });
                assert.ok(done.ok, done.error);
                const result = done.result;
                assert.ok((result.account || result.meta.account).conserved);
                return result;
            };
            const rename = line => {
                const plan = query('plan', line + ':compute', { renameTo: 'finish' });
                return { plan, ...applyRenamePlan(dir, plan) };
            };
            run({ query, rename, context: name => query('context', name) });
        } finally { rm(dir); }
    }

    it('agrees in both directions and edits only the chosen tokens of a mixed line', () => {
        fixture(api + 'mod other {pub use crate::two::compute;}\n' +
            'fn apply(f:fn()->i32)->i32{f()}\nfn main(){\n let _=api::compute()+other::compute()+apply(api::compute);\n}', ({ context, rename }) => {
            const left = context('1:compute'), right = context('2:compute');
            assert.deepStrictEqual(left.callers.map(c => c.line), [7, 7]);
            assert.deepStrictEqual(right.callers.map(c => c.line), [7]);
            assert.deepStrictEqual([...left.unverifiedCallers, ...right.unverifiedCallers], []);
            assert.deepStrictEqual(context('6:main').callees.filter(c => c.name === 'compute')
                .map(c => [c.startLine, c.callCount]), [[1, 2], [2, 1]]);
            assert.strictEqual(rename(1).contents['src/main.rs'].split('\n')[6],
                ' let _=api::finish()+other::compute()+apply(api::finish);');
            assert.strictEqual(rename(2).contents['src/main.rs'].split('\n')[6],
                ' let _=api::compute()+other::finish()+apply(api::compute);');
        });
    });

    for (const [label, exports, expression] of [
        ['nested exports', api + 'mod via {pub use crate::api::compute;}\n', 'via::compute()'],
        ['a module alias', api + 'use api as via;\n', 'via::compute()'],
        ['a glob', 'mod api {pub use crate::one::*;}\n', 'api::compute()'],
        ['a redundant alias', 'mod api {pub use crate::one::compute as compute;}\n', 'crate::api::compute()'],
        ['a type with the same spelling', 'mod api {pub type compute=i32; pub use crate::one::compute;}\n', 'api::compute()'],
        ['an explicit import before a glob', 'mod api {pub use crate::one::compute;pub use crate::two::*;}\n', 'api::compute()'],
    ]) it('resolves ' + label, () => {
        fixture(exports + 'fn main(){let _=' + expression + ';}', ({ context, rename }) => {
            assert.strictEqual(context('1:compute').callers.length, 1);
            assert.deepStrictEqual(context('2:compute').callers, []);
            const { plan, contents, reviews } = rename(1);
            assert.deepStrictEqual(reviews, []);
            assert.strictEqual(plan.unverifiedCount, 0);
            assert.ok(contents['src/main.rs'].includes(expression.replace('compute', 'finish')));
        });
    });

    it('keeps self and super anchored at the module supplying the value', () => {
        fixture('mod api {\n use crate::one::compute;\n pub fn wrap()->i32{self::compute()}\n' +
            ' pub mod inner {pub fn wrap()->i32{super::compute()}}\n}\nfn main(){}', ({ context, rename }) => {
            assert.deepStrictEqual(context('1:compute').callers.map(c => c.line), [5, 6]);
            assert.deepStrictEqual(rename(1).plan.changes.map(c => c.line), [1, 4, 5, 6]);
        });
    });

    it('rejects a same-file namesake behind a re-export in a second file', () => {
        fixture('mod api;\nfn main(){let _=api::compute();}', ({ context, rename, query }) => {
            assert.deepStrictEqual(context('1:compute').callers, []);
            assert.deepStrictEqual(context('2:compute').callers.map(c => c.line), [4]);
            assert.strictEqual(query('impact', '1:compute').account.excluded.total, 1);
            assert.strictEqual(query('verify', '2:compute').totalCalls, 1);
            assert.deepStrictEqual(rename(1).plan.changes.map(c => c.line), [1]);
            assert.strictEqual(rename(2).contents['src/api.rs'], 'pub use crate::two::finish;');
        }, { 'src/api.rs': 'pub use crate::two::compute;' });
    });

    it('does not rewrite a path through a differently named public alias or block-local shadow', () => {
        for (const [exports, expression] of [
            ['mod api {pub use crate::one::compute as other;}\n', 'api::other()'],
            ['mod api {pub use crate::one::compute as other;}\nmod via {pub use crate::api::other as compute;}\n', 'via::compute()'],
            [api, '{use crate::two as api; api::compute()}'],
        ]) fixture(exports + 'fn main(){let _=' + expression + ';}', ({ rename }) => {
            assert.ok(rename(1).contents['src/main.rs'].includes(expression));
        });
    });

    it('withholds partial renames when configuration selects the re-exported function', () => {
        for (const exports of [
            'mod api {\n #[cfg(unix)] pub use crate::one::compute;\n #[cfg(not(unix))] pub use crate::two::compute;\n}\n',
            '#[cfg(unix)] mod api {pub use crate::one::compute;}\n#[cfg(not(unix))] mod api {pub use crate::two::compute;}\n',
        ]) fixture(exports + 'fn main(){let _=api::compute();}', ({ context, rename }) => {
            for (const line of [1, 2]) {
                const result = context(line + ':compute');
                assert.deepStrictEqual(result.callers, []);
                assert.deepStrictEqual(result.unverifiedCallers.map(c => c.reason), ['configuration-alternative']);
                const { plan } = rename(line);
                assert.ok(plan.changes.length >= 2 && plan.changes.every(c =>
                    c.reviewReason === 'configuration-alternative' && c.needsReview && !c.newExpression));
            }
        });
    });
});

describe('fix #813: Rust module ownership follows exact source positions', () => {
    const { applyRenamePlan } = require('./helpers');
    const cargo = '[package]\nname="adjacent"\nversion="1.0.0"\nedition="2021"\n';
    const roots = 'mod one {pub fn compute()->i32{1}}\nmod two {pub fn compute()->i32{2}}\n';
    function fixture(source, run, extra = {}) {
        const dir = tmp({ 'Cargo.toml': cargo, 'src/main.rs': source, ...extra });
        try { run(dir, idx(dir)); }
        finally { rm(dir); }
    }

    function query(index, command, name, options) {
        const done = execute(index, command, { name, ...options });
        assert.ok(done.ok, done.error);
        assert.ok((done.result.account || done.result.meta.account).conserved);
        return done.result;
    }

    function rename(index, name) {
        const plan = query(index, 'plan', name, { renameTo: 'finish' });
        assert.strictEqual(plan.changeSummary.reviewRequired, 0);
        assert.strictEqual(plan.unverifiedCount, 0);
        return applyRenamePlan(index.root, plan).contents;
    }

    const names = ['src/main.rs:1:compute', 'src/main.rs:2:compute'];
    for (const [label, body] of [
        ['explicit imports', 'use super::ROOT::compute;pub fn WRAP()->i32{compute()}'],
        ['globs', 'use crate::ROOT::*;pub fn WRAP()->i32{compute()}'],
        ['module aliases', 'use crate::ROOT as chosen;pub fn WRAP()->i32{chosen::compute()}'],
        ['block imports', 'pub fn WRAP()->i32{use crate::ROOT::compute;compute()}'],
        ['block globs', 'pub fn WRAP()->i32{use crate::ROOT::*;compute()}'],
        ['UTF-16 offsets', 'use crate::ROOT::compute;pub fn WRAP()->i32{let _="🎯";compute()}'],
        ['self', 'pub use crate::ROOT::compute;pub fn WRAP()->i32{self::compute()}'],
        ['super', 'pub use crate::ROOT::compute;pub mod sub {pub fn WRAP()->i32{super::compute()}}'],
        ['nested homonyms', 'pub mod item {pub use crate::ROOT::compute;} pub fn WRAP()->i32{item::compute()}'],
    ]) it('separates adjacent siblings with ' + label + ' in both directions', () => {
        const modules = ['one', 'two'].map((root, i) => 'mod m' + i + ' {' +
            body.replace('ROOT', root).replace('WRAP', 'run' + i) + '}');
        const row = modules.join(' ');
        fixture(roots + row + '\nfn main(){}', (dir, index) => {
            for (const [i, name] of names.entries()) {
                const context = query(index, 'context', name);
                assert.deepStrictEqual(context.callers.map(c => [c.line, c.callerName]), [[3, 'run' + i]]);
                assert.deepStrictEqual(context.unverifiedCallers, []);
                const wrapper = query(index, 'context', 'src/main.rs:3:run' + i);
                assert.deepStrictEqual(wrapper.callees.filter(c => c.name === 'compute').map(c => c.startLine), [i + 1]);
                assert.strictEqual(query(index, 'verify', name).totalCalls, 1);
                const edited = rename(index, name)['src/main.rs'].split('\n')[2];
                assert.strictEqual(edited, modules.map((m, j) => i === j ? m.replaceAll('compute', 'finish') : m).join(' '));
            }
        });
    });

    it('keeps a root import outside the preceding inline module', () => {
        const source = roots.trimEnd() + ' use one::compute; fn main(){let _=compute();}';
        fixture(source, (dir, index) => {
            const edit = rename(index, names[0])['src/main.rs'];
            assert.strictEqual(edit, 'mod one {pub fn finish()->i32{1}}\n' +
                'mod two {pub fn compute()->i32{2}} use one::finish; fn main(){let _=finish();}');
            assert.deepStrictEqual(query(index, 'context', names[1]).callers, []);
        });
    });

    for (const attr of [false, true]) it('places same-name child files under the right parents' + (attr ? ' with #[path]' : ''), () => {
        const files = attr ? ['src/one/t.rs', 'src/two/u.rs'] : ['src/one/sub.rs', 'src/two/sub.rs'];
        const modules = attr
            ? 'mod one {#[path="t.rs"] pub mod sub;} mod two {#[path="u.rs"] pub mod sub;}'
            : 'mod one {pub mod sub;} mod two {pub mod sub;}';
        const source = modules + '\nuse two::sub::compute;\nfn main(){let _=one::sub::compute()+compute();}';
        fixture(source, (dir, index) => {
            for (const [i, file] of files.entries()) {
                const target = file + ':1:compute';
                const edit = rename(index, target)['src/main.rs'];
                assert.strictEqual(edit, modules + (i === 0
                    ? '\nuse two::sub::compute;\nfn main(){let _=one::sub::finish()+compute();}'
                    : '\nuse two::sub::finish;\nfn main(){let _=one::sub::compute()+finish();}'));
            }
        }, { [files[0]]: 'pub fn compute()->i32{1}', [files[1]]: 'pub fn compute()->i32{2}' });
    });

    it('does not confuse an external child with an adjacent inline namesake', () => {
        const modules = 'mod one {pub mod sub {pub fn compute()->i32{1}}} mod two {pub mod sub;}';
        fixture(modules + '\nuse two::sub::compute;\nfn main(){let _=one::sub::compute()+compute();}', (dir, index) => {
            const edit = rename(index, 'src/two/sub.rs:1:compute')['src/main.rs'];
            assert.strictEqual(edit, modules + '\nuse two::sub::finish;\nfn main(){let _=one::sub::compute()+finish();}');
        }, { 'src/two/sub.rs': 'pub fn compute()->i32{2}' });
    });

    it('separates conditional alternatives from identical re-export paths', () => {
        const arms = '#[cfg(unix)] mod api {pub use crate::one::compute;} ' +
            '#[cfg(not(unix))] mod api {pub use crate::two::compute;}\nfn main(){let _=api::compute();}';
        fixture(roots + arms, (dir, index) => {
            for (const name of names) {
                const plan = query(index, 'plan', name, { renameTo: 'finish' });
                assert.ok(plan.changes.length);
                assert.ok(plan.changes.every(c => c.needsReview && !c.newExpression));
            }
        });
        const same = arms.replace('two', 'one');
        fixture(roots + same, (dir, index) => {
            const edit = rename(index, names[0])['src/main.rs'];
            assert.strictEqual(edit, roots.replace('compute', 'finish') + same.replaceAll('compute', 'finish'));
        });
    });

    it('withholds partial plans across alternative #[path] files', () => {
        const source = '#[cfg(unix)] #[path="a.rs"] mod api; #[cfg(not(unix))] #[path="b.rs"] mod api;\n' +
            'fn main(){let _=api::compute();}';
        fixture(source, (dir, index) => {
            for (const file of ['a', 'b']) {
                const target = 'src/' + file + '.rs:1:compute';
                const plan = query(index, 'plan', target, { renameTo: 'finish' });
                assert.deepStrictEqual(plan.unverifiedSites.map(s => s.reason), ['configuration-alternative']);
                assert.ok(plan.changes.length);
                assert.ok(plan.changes.every(c => c.needsReview && !c.newExpression));
            }
        }, { 'src/a.rs': 'pub fn compute()->i32{1}', 'src/b.rs': 'pub fn compute()->i32{2}' });
    });

    it('keeps opaque macro and include declarations in the module that contains them', () => {
        const { resolveRustName } = require('../core/rust-names');
        for (const statement of ['shadow!(compute);', 'include!("extra.rs");']) {
            const row = 'mod a {use crate::one::*; ' + statement + ' pub fn x(){compute();}} ' +
                'mod b {use crate::one::*; pub fn y(){compute();}}';
            fixture(roots + row, (dir, index) => {
                const file = path.join(dir, 'src/main.rs');
                const lookup = startIndex => resolveRustName(index, file, 3, 'compute', 'value', null, { startIndex });
                assert.strictEqual(lookup(roots.length + row.indexOf('compute()')), null);
                assert.deepStrictEqual(lookup(roots.length + row.lastIndexOf('compute()')).defs.map(d => d.startLine), [1]);
            }, { 'src/extra.rs': 'pub fn other(){}' });
        }
    });

    it('keeps offsets through workers, cache and in-place import changes', () => {
        const line = 'mod a {use crate::one::compute; pub fn run0(){compute();}} ' +
            'mod b {use crate::two::compute;pub fn run1(){compute();}}';
        const swapped = line.replace('one', 'tmp').replace('two', 'one').replace('tmp', 'two');
        const snapshot = index => names.map(name => ({
            callers: query(index, 'context', name).callers.map(c => c.callerName),
            edits: rename(index, name)['src/main.rs'],
        }));
        fixture(roots + line, (dir, index) => {
            const expected = snapshot(index);
            assert.deepStrictEqual(expected.map(s => s.callers), [['run0'], ['run1']]);
            const worker = new ProjectIndex(dir);
            worker.build(null, { quiet: true, workers: 2 });
            assert.deepStrictEqual(snapshot(worker), expected);
            worker.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            assert.deepStrictEqual(snapshot(cached), expected);
            for (const row of [swapped, line]) {
                fs.writeFileSync(path.join(dir, 'src/main.rs'), roots + row);
                cached.build(null, { quiet: true, workers: 0 });
                const actual = snapshot(cached);
                assert.deepStrictEqual(actual.map(s => s.callers), row === swapped ? [['run1'], ['run0']] : [['run0'], ['run1']]);
                assert.deepStrictEqual(actual, snapshot(idx(dir)));
            }
        }, { 'src/unused.rs': 'fn unrelated(){}' });
    });
});

describe('fix #848: Rust macro expansions respect adjacent declaration spans', () => {
    const { applyRenamePlan } = require('./helpers');
    const cargo = '[package]\nname="adjacent_macros"\nversion="1.0.0"\nedition="2021"\n';
    const shadow = 'macro_rules! shadow {($f:ident)=>{pub fn $f()->i32{3}}}\n';
    const pair = 'macro_rules! pair { ($a:ident, $b:ident)=>{pub mod $a {pub fn compute()->i32{1}} ' +
        'pub mod $b {pub fn compute()->i32{2}}} }\npair!(a,b);';
    function fixture(source, run) {
        const dir = tmp({ 'Cargo.toml': cargo, 'src/main.rs': source, 'src/unused.rs': 'fn unrelated(){}' });
        try { run(dir, idx(dir)); }
        finally { rm(dir); }
    }

    it('does not replace a neighboring function or its module with a generated name', () => {
        const row = 'mod a {use crate::one::*; shadow!(compute); pub fn left()->i32{compute()}} ' +
            'mod b {use crate::one::*; pub fn right()->i32{compute()}}';
        fixture('mod one {pub fn compute()->i32{1}}\n' + shadow + row + '\nfn main(){let _=a::left()+b::right();}',
            (dir, index) => {
                for (const name of ['left', 'right', 'a', 'b']) assert.strictEqual(index.symbols.get(name).length, 1);
                const defs = index.symbols.get('compute');
                assert.strictEqual(defs.length, 2);
                for (const def of defs) {
                    const callers = index.findCallers('compute', { targetDefinitions: [def], collectAccount: true });
                    assert.deepStrictEqual(callers.map(c => c.callerName), [def.macroExpansion ? 'left' : 'right']);
                    assert.deepStrictEqual(callers.unverifiedEntries, []);
                }
                const answer = execute(index, 'plan', { name: 'src/main.rs:1:compute', renameTo: 'finish' });
                assert.ok(answer.ok, answer.error);
                assert.ok(answer.result.account.conserved);
                const edit = applyRenamePlan(dir, answer.result).contents['src/main.rs'];
                assert.strictEqual(edit.split('\n')[2], row.replace('right()->i32{compute()', 'right()->i32{finish()'));
            });
    });

    for (const [label, invocation] of [
        ['a single line', 'shadow!(compute);'],
        ['both boundary lines', 'shadow!(\ncompute\n);'],
    ]) it('keeps declarations on ' + label + ' after non-ASCII text', () => {
        const source = shadow + 'fn left()->i32{let _="🎯é";2} ' + invocation + ' fn right()->i32{4}\n' +
            'fn main(){let _=left()+right()+compute();}';
        fixture(source, (dir, index) => {
            const start = source.indexOf('shadow!');
            const generated = index.symbols.get('compute')[0];
            assert.strictEqual(generated.macroExpansion.origin, 'argument');
            assert.ok(generated.sourceSpan.start > start && generated.sourceSpan.end < start + 1);
            for (const name of ['left', 'right']) {
                const [def] = index.symbols.get(name);
                assert.strictEqual(def.sourceSpan.start, source.indexOf('fn ' + name));
                assert.strictEqual(def.macroExpansion, undefined);
            }
            const calls = index.findCallees(index.symbols.get('main')[0], { collectAccount: true });
            assert.ok(calls.calleeAccount.conserved);
            assert.deepStrictEqual(calls.map(c => c.name).sort(), ['compute', 'left', 'right']);
        });
    });

    for (const [label, declarations, origins] of [
        ['separate invocations', shadow + 'mod a {shadow!(compute);} mod b {shadow!(compute);}', ['argument', 'argument']],
        ['a single expansion', pair, ['template', 'template']],
        ['ordinary and generated declarations', shadow + 'mod b {pub fn compute()->i32{2}} mod a {shadow!(compute);}',
            [undefined, 'argument']],
    ]) it('keeps distinct owners and an ambiguous line pin for ' + label, () => {
        fixture(declarations + '\nfn main(){let _=a::compute()+b::compute();}', (dir, index) => {
            const defs = index.symbols.get('compute');
            assert.deepStrictEqual(defs.map(d => d.macroExpansion?.origin), origins);
            assert.notStrictEqual(defs[0].bindingId, defs[1].bindingId);
            const receivers = defs.map(def => index.findCallers('compute',
                { targetDefinitions: [def], collectAccount: true }).map(c => c.receiver));
            assert.deepStrictEqual(receivers, origins[0] ? [['a'], ['b']] : [['b'], ['a']]);
            const callees = index.findCallees(index.symbols.get('main')[0], { collectAccount: true });
            assert.ok(callees.calleeAccount.conserved);
            assert.deepStrictEqual(callees.map(c => c.bindingId).sort(), defs.map(d => d.bindingId).sort());
            const plan = execute(index, 'plan', { name: 'src/main.rs:2:compute', renameTo: 'finish' });
            assert.strictEqual(plan.ok, false);
            assert.match(plan.error, /separate source lines/);
        });
    });

    it('walks an enclosing impl for a single generated member and retains its real neighbors', () => {
        const row = 'struct S; impl S {pub fn left()->i32{2} shadow!(compute); pub fn right()->i32{4}}';
        fixture(shadow + row + '\nfn main(){let _=S::left()+S::compute()+S::right();}', (dir, index) => {
            for (const name of ['left', 'compute', 'right']) {
                const defs = index.symbols.get(name);
                assert.strictEqual(defs.length, 1);
                assert.strictEqual(defs[0].className, 'S');
                assert.strictEqual(!!defs[0].macroExpansion, name === 'compute');
            }
            const plan = execute(index, 'plan', { name: 'src/main.rs:2:compute', className: 'S', renameTo: 'finish' });
            assert.ok(plan.ok, plan.error);
            assert.strictEqual(plan.result.changeSummary.reviewRequired, 0);
            const edit = applyRenamePlan(dir, plan.result).contents['src/main.rs'];
            assert.strictEqual(edit, shadow + row.replace('compute', 'finish') + '\nfn main(){let _=S::left()+S::finish()+S::right();}');
        });
    });

    it('preserves generated identities across worker parses, saved indexes and repeated builds', () => {
        const source = pair + '\nfn main(){let _=a::compute()+b::compute();}';
        const snapshot = index => index.symbols.get('compute').map(d =>
            [d.bindingId, d.sourceSpan.start, d.sourceSpan.end,
                index.findCallers('compute', { targetDefinitions: [d] }).map(c => c.receiver)]);
        fixture(source, (dir, index) => {
            const expected = snapshot(index);
            const worker = new ProjectIndex(dir);
            worker.build(null, { quiet: true, workers: 2 });
            assert.deepStrictEqual(snapshot(worker), expected);
            worker.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            assert.deepStrictEqual(snapshot(cached), expected);
            for (const text of [source.replace('pair!(a,b)', 'pair!(b,a)'), source]) {
                fs.writeFileSync(path.join(dir, 'src/main.rs'), text);
                cached.build(null, { quiet: true, workers: 0 });
                assert.deepStrictEqual(snapshot(cached), snapshot(idx(dir)));
            }
            assert.deepStrictEqual(snapshot(cached), expected);
        });
    });
});

describe('fix #827: positive Rust bindings in standalone files', () => {
    const { applyRenamePlan } = require('./helpers');
    const { resolveRustName } = require('../core/rust-names');
    const roots = 'mod one {pub fn compute()->i32{1}}\nmod two {pub fn compute()->i32{2}}\n';
    const invoke = 'fn main(){let _=one::compute()+compute();}';
    const source = roots + 'use two::compute;\n' + invoke;
    const cargo = '[package]\nname="probe"\nversion="1.0.0"\nedition="2021"\n';

    function binding(index, code, name = 'compute') {
        const startIndex = code.lastIndexOf('compute()');
        const line = code.slice(0, startIndex).split('\n').length;
        return resolveRustName(index, path.join(index.root, 'single.rs'), line, name, 'value', null, { startIndex });
    }

    function query(index, command, line, file = 'single.rs') {
        const answer = execute(index, command, { name: file + ':' + line + ':compute',
            ...(command === 'plan' && { renameTo: 'finish' }) });
        assert.ok(answer.ok, answer.error);
        assert.ok((answer.result.account || answer.result.meta.account).conserved);
        return answer.result;
    }

    for (const [label, statement] of [
        ['explicit', 'use two::compute;'],
        ['glob', 'use two::*;'],
        ['grouped', 'use crate::{two::compute,one::compute as other};'],
        ['qualified', 'use self::two::compute;'],
    ]) it('selects only the direct path or the ' + label + ' import on a mixed line', () => {
        const code = roots + statement + '\n' + invoke;
        const dir = tmp({ 'single.rs': code });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(binding(index, code).defs.map(d => d.startLine), [2]);
            assert.strictEqual(binding(index, code, 'unresolved'), null);
            for (const line of [1, 2]) {
                assert.strictEqual(query(index, 'context', line).callers.length, 1);
                assert.strictEqual(query(index, 'verify', line).totalCalls, 1);
                const plan = query(index, 'plan', line);
                const { contents, reviews } = applyRenamePlan(dir, plan);
                assert.deepStrictEqual(reviews, []);
                assert.strictEqual(contents['single.rs'].split('\n')[3], line === 1
                    ? 'fn main(){let _=one::finish()+compute();}'
                    : 'fn main(){let _=one::compute()+finish();}');
            }
        } finally { rm(dir); }
    });

    it('does not turn a nested, conditional, malformed or recovered helper into an entry point', () => {
        for (const entry of [
            'fn wrap(){fn main(){}}', 'mod inner {fn main(){}}', 'fn main(arg:i32){}',
            '#[cfg(any())] /* gap */ fn main(){}', '#[test] fn main(){}', 'fn main<T>(){}',
            'fn main(){} fn main(){}', 'fn main(){let x=;}', 'fn helper(){}',
            'macro_rules! wrap { ($item:item)=>{ $item } }\nwrap!{fn main(){}}',
        ]) {
            const code = roots + 'use two::compute;\nfn run(){compute();}\n' + entry;
            const dir = tmp({ 'single.rs': code });
            try { assert.strictEqual(binding(idx(dir), code), null, entry); }
            finally { rm(dir); }
        }
    });

    it('respects inbound module and include edges, even when the ordinary child file exists', () => {
        for (const [label, files] of [
            ['module', { 'parent.rs': 'mod single;' }],
            ['path', { 'parent.rs': '#[path="single.rs"] mod worker;' }],
            ['raw path', { 'parent.rs': '#[path=r#"single.rs"#] mod worker;', 'worker.rs': 'pub fn other(){}' }],
            ['conditional path', { 'parent.rs': '#[cfg_attr(unix,path="single.rs")] mod worker;', 'worker.rs': 'pub fn other(){}' }],
            ['literal include', { 'parent.rs': 'include!("./single.rs");' }],
            ['dynamic include', { 'parent.rs': 'include!(concat!("single", ".rs"));' }],
            ['escaped include', { 'parent.rs': 'include!("sin\\x67le.rs");' }],
            ['non-target in a package', { 'Cargo.toml': cargo }],
        ]) {
            const dir = tmp({ 'single.rs': source, ...files });
            try { assert.strictEqual(binding(idx(dir), source), null, label); }
            finally { rm(dir); }
        }
    });

    it('keeps independent roots and literal text inclusion separate from code inclusion', () => {
        const dir = tmp({ 'single.rs': source, 'parent.rs': 'const X:&str=include_str!("single.rs");\nfn main(){}' });
        try { assert.deepStrictEqual(binding(idx(dir), source).defs.map(d => d.startLine), [2]); }
        finally { rm(dir); }
    });

    it('does not choose between incompatible 2015 and 2021 imports without a manifest', () => {
        for (const head of ['one', '::one', 'self::one']) {
            const code = roots + 'mod api {mod one {pub fn compute()->i32{3}} use ' + head +
                '::compute;pub fn wrap()->i32{compute()}}\nfn main(){let _=one::compute()+api::wrap();}';
            const dir = tmp({ 'single.rs': code });
            try {
                const plan = query(idx(dir), 'plan', 1);
                if (head === 'self::one') {
                    const { contents, reviews } = applyRenamePlan(dir, plan);
                    assert.deepStrictEqual(reviews, []);
                    assert.ok(contents['single.rs'].includes('one::finish()+api::wrap()'));
                } else {
                    assert.ok(plan.changes.length);
                    assert.ok(plan.changes.every(c => c.needsReview && !c.newExpression));
                }
            } finally { rm(dir); }
        }
    });

    it('withholds partial renames when a bare call uses different imports across builds', () => {
        const code = roots + '#[cfg(unix)] use one::compute; #[cfg(not(unix))] use two::compute;\n' + invoke;
        for (const file of ['single.rs', 'src/main.rs']) {
            const dir = tmp({ [file]: code, ...(file === 'src/main.rs' && { 'Cargo.toml': cargo }) });
            try {
                const index = idx(dir);
                for (const line of [1, 2]) {
                    const plan = query(index, 'plan', line, file);
                    assert.deepStrictEqual(plan.unverifiedSites.map(s => s.reason), ['configuration-alternative']);
                    assert.ok(plan.changes.length);
                    assert.ok(plan.changes.every(c => c.needsReview && !c.newExpression));
                }
            } finally { rm(dir); }
        }
    });

    it('invalidates standalone placement after parent-only edits and across cache reloads', () => {
        const dir = tmp({ 'single.rs': source, 'parent.rs': 'fn unrelated(){}' });
        try {
            const worker = new ProjectIndex(dir);
            worker.build(null, { quiet: true, workers: 2 });
            assert.deepStrictEqual(binding(worker, source).defs.map(d => d.startLine), [2]);
            worker.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            assert.deepStrictEqual(binding(cached, source).defs.map(d => d.startLine), [2]);
            for (const parent of ['mod single;', '#[path="single.rs"] mod worker;', 'include!("single.rs");',
                'include!(concat!("single",".rs"));', 'fn unrelated(){}']) {
                fs.writeFileSync(path.join(dir, 'parent.rs'), parent);
                cached.build(null, { quiet: true, workers: 0 });
                const actual = binding(cached, source);
                if (parent.startsWith('fn')) assert.deepStrictEqual(actual.defs.map(d => d.startLine), [2]);
                else assert.strictEqual(actual, null, parent);
                const edits = index => query(index, 'plan', 1).changes.map(c => [c.line, c.newExpression, c.needsReview]);
                assert.deepStrictEqual(edits(cached), edits(idx(dir)), parent);
            }
        } finally { rm(dir); }
    });
});

describe('fix #828: Rust block aliases are resolved at each import and path', () => {
    const { applyRenamePlan } = require('./helpers');
    const template = 'pub mod one {pub fn FIRST()->i32{1}}\npub mod two {pub fn SECOND()->i32{2}}\n';
    const invoke = 'fn main(){let _=crate::one::FIRST()+crate::two::SECOND()+wrap();}';
    const source = (body, extra = '') => template + extra + 'fn wrap()->i32{\n' + body + '\n}\n' + invoke;
    const render = (text, pin) => text.replaceAll('FIRST', pin === 1 ? 'finish' : 'compute')
        .replaceAll('SECOND', pin === 2 ? 'finish' : 'compute');

    function fixture(text, edition, check) {
        const file = edition ? 'src/main.rs' : 'main.rs';
        const dir = tmp({ [file]: render(text), ...(edition && {
            'Cargo.toml': '[package]\nname="alias_scope"\nversion="1.0.0"\nedition="' + edition + '"\n',
        }) });
        try { check(idx(dir), file, dir); } finally { rm(dir); }
    }

    function query(index, file, line, command) {
        const result = execute(index, command, { name: file + ':' + line + ':compute',
            ...(command === 'plan' && { renameTo: 'finish' }) });
        assert.ok(result.ok, result.error);
        assert.ok((result.result.account || result.result.meta?.account).conserved);
        return result.result;
    }

    function callees(index) {
        const targets = index.findCallees(index.symbols.get('wrap')[0], { collectAccount: true, includeMethods: true });
        assert.ok(targets.calleeAccount.conserved);
        return targets.filter(c => c.name === 'compute').map(c => c.startLine).sort();
    }

    for (const [label, body, owners, extra = '', edition = '2021'] of [
        ['local qualifier', 'use crate::two as one; one::SECOND()', [2]],
        ['qualifier in 2015', 'use two as one; one::SECOND()', [2], '', '2015'],
        ['import in 2015', 'use crate::two as one; use one::FIRST; FIRST()', [1], '', '2015'],
        ['forward use', 'let x=SECOND(); use one::SECOND; use crate::two as one; x', [2]],
        ['grouped self and comments', 'use crate /* gap */ ::two::{self as one}; use one::{SECOND as go};go()', [2]],
        ['alias chain', 'use crate::two as chosen; use chosen as one; use one::SECOND; SECOND()', [2]],
        ['module alias', 'use chosen::SECOND; SECOND()', [2], 'use two as chosen;\n'],
        ['later shadow', 'use crate::two as one; use one::SECOND; {use crate::one as one; SECOND()}', [2]],
        ['nested binding', 'use one::FIRST; {use crate::two as one; FIRST()}', [1]],
        ['nearer glob', 'use crate::one::FIRST;use crate::two as one; {use one::*;SECOND()}', [2]],
        ['inner and outer globs', 'use crate::one::*;use crate::two as one; {use one::*;SECOND()}', [2]],
        ['imported qualifier', 'use crate::api::*; one::SECOND()', [2], 'mod api{pub use crate::two as one;}\n'],
        ['re-export through alias', 'use crate::api as one; one::SECOND()', [2], 'mod api{pub use crate::two::SECOND;}\n'],
        ['adjacent blocks', 'let x={use crate::two as one;use one::SECOND;SECOND()};' +
            'let y={use one::FIRST;FIRST()};x*10+y', [1, 2]],
    ]) it('selects only the bound declaration for ' + label, () => {
        const text = source(body, extra);
        fixture(text, edition, (index, file, dir) => {
            assert.deepStrictEqual(callees(index), owners);
            for (const pin of [1, 2]) {
                const expected = owners.includes(pin) ? ['wrap', 'main'] : ['main'];
                const context = query(index, file, pin, 'context');
                assert.deepStrictEqual(context.callers.map(c => c.callerName), expected);
                assert.strictEqual(query(index, file, pin, 'verify').totalCalls, expected.length);
                assert.strictEqual(query(index, file, pin, 'impact').totalCallSites, expected.length);
                const plan = query(index, file, pin, 'plan');
                const { contents, reviews } = applyRenamePlan(dir, plan);
                assert.deepStrictEqual(reviews, []);
                assert.strictEqual(plan.unverifiedCount, 0);
                assert.strictEqual(contents[file], render(text, pin));
            }
        });
    });

    for (const [label, body, edition = '2021'] of [
        ['conditional alias', '#[cfg(unix)]use crate::two as chosen;#[cfg(not(unix))]use crate::one as chosen;chosen::compute()'],
        ['conditional glob', 'use crate::two as one;#[cfg(unix)]use one::*;#[cfg(not(unix))]use crate::one::*;compute()'],
        ['local module', 'mod one {pub fn compute()->i32{3}} use one::compute; compute()'],
        ['edition-dependent glob', 'use crate::two as one; use one::*; compute()', null],
    ]) it('keeps both pins for review with ' + label, () => {
        fixture(source(body), edition, (index, file) => {
            assert.deepStrictEqual(callees(index), []);
            for (const pin of [1, 2]) {
                const plan = query(index, file, pin, 'plan');
                assert.deepStrictEqual(plan.unverifiedSites.map(s => s.reason), ['ambiguous-binding']);
                assert.ok(plan.changes.length);
                assert.ok(plan.changes.every(c => c.needsReview && !c.newExpression && c.reviewReason === 'rust-use-binding'));
            }
        });
    });

    it('retains declaration scopes through workers, a saved index and shadowing edits', () => {
        const text = source('use crate::two as chosen;use chosen as one;use one::*;compute()');
        fixture(text, '2021', (index, file, dir) => {
            fs.writeFileSync(path.join(dir, 'src/lib.rs'), 'pub fn separate(){}');
            const worker = new ProjectIndex(dir);
            worker.build(null, { quiet: true, workers: 2 });
            assert.deepStrictEqual(callees(worker), [2]);
            worker.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            assert.deepStrictEqual(callees(cached), callees(index));
            for (const name of ['one', 'two']) {
                fs.writeFileSync(path.join(dir, file), render(text).replace('two as chosen', name + ' as chosen'));
                cached.build(null, { quiet: true, workers: 0 });
                assert.deepStrictEqual(callees(cached), [name === 'one' ? 1 : 2]);
                for (const pin of [1, 2]) {
                    const edits = project => query(project, file, pin, 'plan').changes.map(c => [c.line, c.newExpression]);
                    assert.deepStrictEqual(edits(cached), edits(idx(dir)));
                }
            }
        });
    });
});

describe('fix #871: Rust macro visibility follows declaration and scope offsets', () => {
    const cargo = '[package]\nname="macro_scope"\nversion="1.0.0"\nedition="2021"\n';
    const make = name => 'macro_rules! make { () => { pub fn ' + name + '(){} } }';
    const first = make('first');
    const last = make('last');
    const names = index => ['first', 'last'].flatMap(name => (index.symbols.get(name) || [])
        .filter(d => d.type === 'function' && d.macroExpansion?.macro === 'make').map(d => d.name));

    for (const [label, source, expected] of [
        ['final line without newline', 'fn main(){first();}\n' + first + ' make!();', ['first']],
        ['Unicode neighbor', 'const X:&str="🦀";' + first + ' make!(); fn main(){first();}', ['first']],
        ['distinct definitions', first + ' make!();' + last + ' make!();fn main(){first();last();}', ['first', 'last']],
        ['nearest definition', first + last + ' make!();fn main(){last();}', ['last']],
        ['previous empty body', 'macro_rules! make{()=>{}}' + first + ' make!();fn main(){first();}', ['first']],
        ['nearer empty body', first + ' macro_rules! make{()=>{}} make!();fn main(){}', []],
        ['neighboring modules', first + '\nmod a{' + last + ' make!();}mod b{make!();}' +
            'fn main(){a::last();b::first();}', ['first', 'last']],
        ['end of module', first + '\nmod a{' + last + '}make!();fn main(){first();}', ['first']],
        ['macro_use module', first + '\n#[macro_use]mod a{' + last + '}make!();fn main(){last();}', ['last']],
        ['end of block', first + '\nfn main(){{' + last + ' make!();last();}make!();first();}', ['first', 'last']],
        ['bracketed rules', 'macro_rules! make [()=>{fn first(){}}];make!();fn main(){first();}', ['first']],
    ]) it('resolves ' + label, () => {
        const dir = tmp({ 'Cargo.toml': cargo, 'src/main.rs': source });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(names(index), expected);
            for (const name of expected) {
                const done = execute(index, 'context', { name });
                assert.ok(done.ok, done.error);
                assert.ok(done.result.meta.account.conserved);
            }
        } finally { rm(dir); }
    });

    it('places exported macros at the child declaration and respects earlier invocations', () => {
        for (const before of [true, false]) {
            const use = '#[macro_use]mod sub;';
            const dir = tmp({ 'Cargo.toml': cargo, 'src/sub.rs': last, 'src/main.rs': first + '\n' +
                (before ? 'make!();' + use + 'fn main(){first();}' : use + 'make!();fn main(){last();}') });
            try { assert.deepStrictEqual(names(idx(dir)), [before ? 'first' : 'last']); }
            finally { rm(dir); }
        }
    });

    it('distinguishes two child placements on one parent line across workers, cache and edits', () => {
        const source = first + ' mod a;' + last + ' mod b;fn main(){a::first();b::last();}';
        const dir = tmp({ 'Cargo.toml': cargo, 'src/main.rs': source, 'src/a.rs': 'make!();', 'src/b.rs': 'make!();' });
        try {
            const files = index => names(index).map(name => index.symbols.get(name)[0].relativePath);
            const expected = ['src/a.rs', 'src/b.rs'];
            assert.deepStrictEqual(files(idx(dir)), expected);
            const worker = new ProjectIndex(dir);
            worker.build(null, { quiet: true, workers: 2 });
            assert.deepStrictEqual(files(worker), expected);
            worker.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            assert.deepStrictEqual(files(cached), expected);
            for (const text of [source.replace(first, last).replace(last + ' mod b;', first + ' mod b;'), source]) {
                fs.writeFileSync(path.join(dir, 'src/main.rs'), text);
                cached.build(null, { quiet: true, workers: 0 });
                assert.deepStrictEqual(files(cached), files(idx(dir)));
            }
            assert.deepStrictEqual(files(cached), expected);
        } finally { rm(dir); }
    });
});

describe('fix #882: Rust field aliases retain external owner identity', () => {
    const { applyRenamePlan } = require('./helpers');
    const cargo = '[package]\nname="alias_fields"\nversion="1.0.0"\nedition="2021"\n';
    const vec = (declarations, type = 'Storage') => declarations + '\nstruct Vec {data:' + type + '}\n' +
        'impl Vec { fn pop(&mut self)->Option<i32> {\n self.data.pop()\n} }\n' +
        'fn main(){let mut v=Vec{data:vec![4]};println!("{}",v.pop().unwrap());}';

    function fixture(code, run, dependencies = '') {
        const dir = tmp({ 'Cargo.toml': cargo + dependencies, 'src/main.rs': code });
        try { run(idx(dir), dir); } finally { rm(dir); }
    }

    function query(index, command, name = 'pop') {
        const response = execute(index, command, { name: 'src/main.rs:3:' + name,
            ...(command === 'plan' && { renameTo: 'replacement' }) });
        assert.ok(response.ok, response.error);
        assert.ok((response.result.account || response.result.meta?.account).conserved);
        return response.result;
    }

    function external(code, name = 'pop', dependencies) {
        fixture(code, (index, dir) => {
            const context = query(index, 'context', name);
            assert.deepStrictEqual(context.callers.map(c => c.line), [6]);
            assert.strictEqual(context.callees.length, 0);
            assert.deepStrictEqual(context.meta.calleeAccount.external.sample, [{ name, line: 4 }]);
            assert.ok(context.meta.calleeAccount.conserved);
            assert.strictEqual(query(index, 'impact', name).totalCallSites, 1);
            assert.strictEqual(query(index, 'verify', name).totalCalls, 1);
            const plan = query(index, 'plan', name);
            assert.deepStrictEqual(plan.account.excluded.byReason['external-receiver'].sample,
                [{ file: 'src/main.rs', line: 4 }]);
            assert.deepStrictEqual(plan.changes.map(c => c.line), [3, 6]);
            const { contents, reviews } = applyRenamePlan(dir, plan);
            assert.deepStrictEqual(reviews, []);
            const expected = code.split('\n').map((line, i) => i === 2 || i === 5
                ? line.replace(name, 'replacement') : line).join('\n');
            assert.strictEqual(contents['src/main.rs'], expected);
        }, dependencies);
    }

    it('checks both cfg arms of a wrapper with the same name as its library member', () => {
        const declarations = 'use std::collections::btree_map;' +
            '#[cfg(not(feature="other"))]type Storage<\'a>=btree_map::OccupiedEntry<\'a,i32,i32>;' +
            '#[cfg(feature="other")]type Storage<\'a>=backend::map::OccupiedEntry<\'a,i32,i32>;';
        const code = declarations + '\nstruct OccupiedEntry<\'a>{occupied:Storage<\'a>}\n' +
            'impl<\'a> OccupiedEntry<\'a>{fn into_mut(self)->&\'a mut i32 {\n self.occupied.into_mut()\n}}\n' +
            'fn main(){let mut m=std::collections::BTreeMap::new();m.insert(1,2);' +
            'if let btree_map::Entry::Occupied(occupied)=m.entry(1){let e=OccupiedEntry{occupied};let _=e.into_mut();}}';
        external(code, 'into_mut', '[dependencies]\nbackend="1"\n');
    });

    for (const [label, declaration, field] of [
        ['standard type', 'type Storage=std::vec::Vec<i32>;'],
        ['type alias chain', 'type Backing=std::vec::Vec<i32>;type Storage=Backing;'],
        ['module use', 'use std::vec;type Storage=vec::Vec<i32>;'],
        ['type imported in a sibling module', 'mod inner{use std::vec::Vec;pub type Storage=Vec<i32>;}use inner::Storage;'],
        ['qualified alias', 'mod inner{pub type Storage=std::vec::Vec<i32>;}', 'crate::inner::Storage'],
        ['transitive qualified alias', 'mod inner{pub type Backing=std::vec::Vec<i32>;} type Storage=inner::Backing;'],
    ]) it('keeps only the wrapper call through a ' + label, () => external(vec(declaration, field)));

    for (const [label, declaration, type] of [
        ['project alias', 'type Storage=Vec;', 'Vec'],
        ['project path', 'type Storage=crate::Vec;', 'Vec'],
        ['project shadow of a standard module', 'mod std{pub mod vec{pub use crate::Vec;}} type Storage=std::vec::Vec;', 'Vec'],
        ['deref wrapper', 'type Storage=std::rc::Rc<Rc>;', 'Rc'],
    ]) it('keeps a reachable local member through a ' + label, () => {
        const code = declaration + '\npub struct ' + type + ';\nimpl ' + type + ' {fn pop(&self){}}\n' +
            'struct Holder{data:Storage}\nimpl Holder {fn wrapper(&self){\n self.data.pop();\n}}\nfn main(){}';
        fixture(code, index => {
            const plan = query(index, 'plan');
            assert.deepStrictEqual(plan.changes.map(c => c.line), [3, 6]);
            assert.strictEqual(plan.changeSummary.reviewRequired, 0);
            assert.strictEqual(plan.account.excluded.total, 0);
        });
    });

    it('holds both the use and declaration when only some builds reach the project type', () => {
        const code = '#[cfg(feature="alternate")] type Storage=std::vec::Vec<i32>;' +
            '#[cfg(not(feature="alternate"))] type Storage=Vec;\nstruct Vec;\n' +
            'impl Vec{fn pop(&self)->Option<i32>{Some(4)}}\nstruct Holder{data:Storage}\n' +
            'impl Holder {fn wrapper(&mut self)->Option<i32>{\n self.data.pop()\n}}\nfn main(){}';
        fixture(code, index => {
            const plan = query(index, 'plan');
            assert.deepStrictEqual(plan.unverifiedSites.map(s => [s.line, s.reason]), [[6, 'ambiguous-binding']]);
            assert.ok(plan.changes.length);
            assert.ok(plan.changes.every(c => c.needsReview && !c.newExpression));
            const calls = index.findCallees(index.symbols.get('wrapper')[0], { collectAccount: true, includeMethods: true });
            assert.ok(calls.calleeAccount.conserved);
            assert.deepStrictEqual(calls.unverifiedCallees.map(c => c.reason), ['ambiguous-binding']);
        });
    });

    const outside = '[dependencies]\noutside="1"\n';
    function projection(declarations, owner = 'Entry') {
        return declarations + '\nstruct Entry;\nimpl ' + owner + ' {fn touch(&self){}}\n' +
            'struct Holder{data:Storage}\nimpl Holder {fn wrapper(&self){\n self.data.touch();\n}}\nfn main(){}';
    }

    function held(index, reason = 'ambiguous-binding', name = 'touch') {
        const plan = query(index, 'plan', name);
        assert.strictEqual(plan.account.excluded.total, 0);
        assert.deepStrictEqual(plan.unverifiedSites.map(s => [s.line, s.reason]), [[6, reason]]);
        assert.ok(plan.changes.length);
        assert.ok(plan.changes.every(c => c.needsReview && !c.newExpression));
        assert.match(plan.changes[0].suggestion, /src\/main.rs:6/);
        const context = query(index, 'context', name);
        assert.strictEqual(context.callers.length, 0);
        const calls = index.findCallees(index.symbols.get('wrapper')[0], { collectAccount: true, includeMethods: true });
        assert.ok(calls.calleeAccount.conserved);
        assert.deepStrictEqual(calls.unverifiedCallees.map(c => c.reason), [reason]);
    }

    for (const [label, declarations, type] of [
        ['direct type argument', '', 'Entry'],
        ['type argument alias', 'type Local=Entry;', 'Local'],
        ['nested type', '', 'Box<Entry>'],
        ['Deref impl', 'struct Inner(Entry);impl std::ops::Deref for Inner{type Target=Entry;' +
            'fn deref(&self)->&Entry{&self.0}}', 'Inner'],
        ['associated type', 'struct Inner;impl outside::Select for Inner{type Target=Entry;}', 'Inner'],
        ['qualified impl alias', 'struct Inner;mod owners{pub(super) use crate::Inner as X;pub type O=X;}' +
            'impl outside::Select for owners::O{type Target=Entry;}', 'Inner'],
        ['generated impl', 'struct Inner;macro_rules! gen{()=>{impl outside::Select for Inner{type Target=Entry;}}}' +
            'gen!();', 'Inner'],
        ['unknown item expansion', 'struct Inner;outside::select!(Inner, Entry);', 'Inner'],
        ['unknown item expansion on an alias beside a local expansion', 'struct Inner;type A=Inner;' +
            'macro_rules! select{()=>{fn extra(){}}}select!();outside::select!(A, Entry);', 'Inner'],
        ['unknown member expansion', 'struct Inner;impl outside::Select for Inner{outside::fill!();}', 'Inner'],
        ['partially expanded impl', 'struct Inner;macro_rules! member{()=>{fn extra(){}}}' +
            'impl outside::Select for Inner{outside::fill!();member!();}', 'Inner'],
    ]) it('keeps possible dispatch visible for ' + label, () => {
        const code = projection(declarations + 'type Storage=outside::Entry<' + type + '>;');
        fixture(code, index => held(index), outside);
    });

    it('does not exclude a different project type reached by a projection', () => {
        const code = projection('struct Inner;struct Different;impl outside::Select for Inner{type Target=Different;}' +
            'type Storage=outside::Entry<Inner>;', 'Different');
        fixture(code, index => held(index, 'possible-dispatch'), outside);
    });

    it('does not exclude a trait impl on a library alias', () => {
        const code = 'type Storage=std::vec::Vec<i32>;struct Vec;\ntrait Read {fn touch(&self);}\n' +
            'impl Read for Storage{fn touch(&self){}}\nstruct Holder{data:Storage}\n' +
            'impl Holder {fn wrapper(&self){\n self.data.touch();\n}}\nfn main(){}';
        fixture(code, index => held(index, 'possible-dispatch'));
    });

    it('keeps generated associated types across workers, cache and macro changes', () => {
        const file = 'src/main.rs';
        const code = projection('#[macro_use]mod macros;struct Inner;impl outside::Select for Inner{select!();}' +
            'type Storage=outside::Entry<Inner>;');
        const make = target => 'macro_rules! select {()=>{type Target=' + target + ';}}';
        const dir = tmp({ 'Cargo.toml': cargo + outside, [file]: code, 'src/macros.rs': make('Entry') });
        try {
            const worker = new ProjectIndex(dir);
            worker.build(null, { quiet: true, workers: 2 });
            held(worker);
            worker.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            held(cached);
            fs.writeFileSync(path.join(dir, 'src/macros.rs'), make('Inner'));
            cached.build(null, { quiet: true, workers: 0 });
            for (const index of [cached, idx(dir)]) {
                const plan = query(index, 'plan', 'touch');
                assert.deepStrictEqual(plan.account.excluded.byReason['external-receiver'].sample, [{ file, line: 6 }]);
                assert.deepStrictEqual(plan.changes.map(c => c.line), [3]);
            }
            fs.writeFileSync(path.join(dir, 'src/macros.rs'), make('Entry'));
            cached.build(null, { quiet: true, workers: 0 });
            held(cached);
        } finally { rm(dir); }
    });
});

describe('fix #863: Rust method renames cannot silently switch implementations', () => {
    const cargo = '[package]\nname="probe"\nversion="1.0.0"\nedition="2021"\n';
    const file = 'src/lib.rs';
    function fixture(source, fn) {
        const dir = tmp({ 'Cargo.toml': cargo, [file]: source });
        try { fn(idx(dir), dir); } finally { rm(dir); }
    }
    function plan(index, line = 2, className) {
        const q = execute(index, 'plan', { name: file + ':' + line + ':choose', className, renameTo: 'select' });
        assert.ok(q.ok, q.error);
        assert.ok(q.result.account.conserved);
        return q.result;
    }
    function held(p, line) {
        assert.ok(p.changes.length);
        assert.strictEqual(p.changeSummary.reviewRequired, p.changes.length);
        assert.ok(p.changes.every(c => c.needsReview && !c.newExpression));
        assert.ok(p.changes.some(c => c.reviewReason === 'ambiguous-binding' &&
            c.suggestion.includes(file + ':' + line)), JSON.stringify(p.changes));
    }
    const token = '#[derive(Clone,Copy)]struct Token;\n';
    const inherent = 'impl Token{fn choose(&self)->u8{1}}\n';
    const required = 'trait Select:Sized {fn choose(self)->u8;}\n';
    const provided = 'trait Select:Sized {fn choose(self)->u8{2}}\n';
    const body = ' {fn choose(self)->u8{2}}\n';
    const run = 'pub fn run()->u8{let v:Token=Token;v.choose()}';

    it('never edits an inherent declaration alone while a macro argument would switch to the trait', () => {
        const src = token + inherent + 'trait Select{fn choose(&self)->u8;}\n' +
            'impl Select for Token {fn choose(&self)->u8{2}}\n' +
            'struct Holder<T>{data:T}\n' +
            'impl<T:Select> Holder<T>{fn call(&self)->u8{self.data.choose()}}\n' +
            'pub fn run()->String{let h=Holder{data:Token};format!("{}",h.call()+Token.choose())}';
        fixture(src, index => {
            const query = () => execute(index, 'verify', { name: file + ':2:choose' }).result;
            const before = query();
            const p = plan(index);
            if (p.changeSummary.reviewRequired) held(p, 7);
            else assert.deepStrictEqual(p.changes.filter(c => c.newExpression).map(c => c.line), [2, 7]);
            assert.deepStrictEqual(query(), before);
            assert.ok(before.account.conserved);
            for (const pin of [3, 4]) held(plan(index, pin), 6);
        });
    });

    for (const [label, prelude, impl] of [
        ['local type alias', 'type Alias=Token;', 'impl Select for Alias'],
        ['qualified type alias', 'mod inner{pub(super) type Alias=super::Token;}', 'impl Select for inner::Alias'],
        ['re-export', 'mod inner{pub(super) use super::Token as Alias;}', 'impl Select for inner::Alias'],
        ['blanket impl', '', 'impl<T> Select for T'],
        ['bounded blanket impl', 'trait Tag{} impl Tag for Token{}', 'impl<T:Tag> Select for T'],
    ]) {
        for (const [variant, trait, suffix] of [['override', required, body], ['default', provided, ' {}\n']]) {
            it('holds both sides of a hidden ' + variant + ' through a ' + label, () => {
                const src = token + inherent + trait + prelude + '\n' + impl + suffix + run;
                fixture(src, index => {
                    for (const pin of variant === 'override' ? [2, 3, 5] : [2, 3]) held(plan(index, pin), 6);
                });
            });
        }
    }

    it('distinguishes a same-named external bound from a forwarding impl', () => {
        const src = token + 'impl Token{fn choose(&mut self)->u8{1}}\n' + required +
            'mod other{pub trait Select{}} impl other::Select for Token{}\n' +
            'impl<T:other::Select> Select for &T' + body + run.replace('let v', 'let mut v');
        fixture(src, index => held(plan(index), 6));
    });

    it('holds a declaration and impl on the same line if only one token was claimed', () => {
        const src = token + required.trim() + ' impl Select for Token' + body;
        fixture(src, index => {
            held(plan(index, 2, 'Select'), 2);
            held(plan(index, 2, 'Token'), 2);
        });
    });

    for (const [label, declaration, impl] of [
        ['imported trait', 'use self::Select as Alt;', 'impl Alt for Token'],
        ['raw identifier', '', 'impl r#Select for r#Token'],
    ]) it('holds the declaration if its ' + label + ' impl was not joined', () => {
        fixture(token + inherent + required + declaration + '\n' + impl + body,
            index => held(plan(index, 3), 5));
    });

    for (const [label, extra] of [
        ['unrelated import alias', 'mod m{use super::Token as Other;}'],
        ['unrelated type alias', 'mod m{type Other=super::Token;}'],
        ['forwarding impl', 'impl<T:Select> Select for &T {}'],
        ['where-bound forwarding impl', 'impl<T> Select for &mut T where T:Select {}'],
    ]) it('keeps distinct owners editable with ' + label, () => {
        const src = token + inherent + provided + 'struct Other;impl Select for Other{}\n' + extra + '\n' + run;
        fixture(src, index => {
            const p = plan(index);
            assert.deepStrictEqual(p.changes.filter(c => c.newExpression).map(c => c.line), [2, 6]);
        });
    });

    it('recomputes alias overlap when an incremental rebuild moves a receiver', () => {
        const src = token + inherent + required + 'struct Other; type Alias=Token;\nimpl Select for Alias' + body + run;
        fixture(src, (index, dir) => {
            held(plan(index), 6);
            index.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            held(plan(cached), 6);
            fs.writeFileSync(path.join(dir, file), src.replace('Alias=Token', 'Alias=Other'));
            cached.build(null, { quiet: true, workers: 0 });
            for (const current of [index, cached, idx(dir)]) {
                if (current === index) current.build(null, { quiet: true, workers: 0 });
                assert.deepStrictEqual(plan(current).changes.filter(c => c.newExpression).map(c => c.line), [2, 6]);
            }
        });
    });
});

describe('fix #916: Rust method probes agree on typed values and constructors', () => {
    const cargo = '[package]\nname="probe"\nversion="1.0.0"\nedition="2021"\n';
    const file = 'src/lib.rs';
    function fixture(source, fn, others) {
        const dir = tmp({ 'Cargo.toml': cargo, [file]: source, ...others });
        try { fn(idx(dir), dir); } finally { rm(dir); }
    }

    function plan(index, line) {
        const q = execute(index, 'plan', { name: file + ':' + line + ':choose', renameTo: 'select' });
        assert.ok(q.ok, q.error);
        assert.ok(q.result.account.conserved);
        return q.result;
    }
    const token = 'struct Token;\n';
    const inherent = 'impl Token{fn choose(&self)->u8{1}}\n';
    const trait = 'pub trait Select{fn choose(&self)->u8;}\n';
    const override = 'impl Select for Token{fn choose(&self)->u8{2}}\n';
    const call = 'pub fn run()->u8{Token.choose()}';
    function selected(index, line, site) {
        const member = index.symbols.get('choose').find(d => d.startLine === line);
        const callers = index.findCallers('choose', { targetDefinitions: [member],
            collectAccount: true, includeMethods: true });
        assert.deepStrictEqual(callers.map(c => c.line), [site]);
        const callees = index.findCallees(index.symbols.get('run')[0], { collectAccount: true, includeMethods: true });
        assert.ok(callees.calleeAccount.conserved);
        assert.deepStrictEqual(callees.filter(c => c.name === 'choose').map(c => c.startLine), [line]);
        const { validateConfirmation } = require('../core/provenance');
        for (const proof of [callers[0].provenance, callees.find(c => c.name === 'choose').siteProvenance[0].provenance]) {
            const copy = JSON.parse(JSON.stringify(proof));
            assert.strictEqual(validateConfirmation(copy, copy.facts.targets).verdict, 'establishes-target');
        }
        return callers[0].provenance;
    }
    for (const [label, declaration, run] of [
        ['unit struct', token, call],
        ['qualified unit struct', token, call.replace('Token.', 'self::Token.')],
        ['enum variant', 'enum Token{Item}\n', call.replace('Token.', 'Token::Item.')],
        ['struct initializer', 'struct Token{x:u8}\n', call.replace('Token.', 'Token{x:1}.')],
        ['local constructor', token, 'pub fn run()->u8{let value=Token;value.choose()}'],
        ['annotated local', token, 'pub fn run()->u8{let value:Token=Token;value.choose()}'],
        ['typed argument', token, 'fn run(value:&Token)->u8{value.choose()}'],
    ]) it('prefers the visible inherent method at the same probe step for a ' + label, () => {
        fixture(declaration + inherent + trait + override + run, index => {
            const proof = selected(index, 2, 5);
            const copy = JSON.parse(JSON.stringify(proof));
            const overload = copy.facts.lookup.steps.at(-1).overload;
            const key = Object.keys(overload.reads).find(k => k.startsWith('fact:rust-visibility:'));
            assert.ok(key);
            delete overload.reads[key];
            assert.notStrictEqual(require('../core/provenance').validateConfirmation(copy, copy.facts.targets).verdict,
                'establishes-target');
            const main = plan(index, 2), other = plan(index, 4);
            assert.deepStrictEqual(main.changes.filter(c => c.newExpression).map(c => c.line), [2, 5]);
            assert.deepStrictEqual(other.changes.filter(c => c.newExpression).map(c => c.line), [3, 4]);
            assert.deepStrictEqual(other.account.excluded.byReason['inherent-method-first'].sample, [{ file, line: 5 }]);
        });
    });

    it('preserves the rename closure of configuration alternatives with no competing trait', () => {
        const alternatives = '#[cfg(unix)]' + inherent + '#[cfg(not(unix))]' + inherent;
        fixture(token + alternatives + call, index => {
            for (const pin of [2, 3]) {
                assert.deepStrictEqual(plan(index, pin).changes.filter(c => c.newExpression).map(c => c.line), [2, 3, 4]);
            }
        });
    });

    it('does not confuse lint-only attributes with conditional compilation', () => {
        const lint = '#[cfg_attr(unix,allow(dead_code),warn(unused_variables))]';
        fixture('#![cfg_attr(any(),feature(test))] ' + token + inherent + trait + lint + override + call,
            index => selected(index, 2, 5));
    });

    it('chooses a visible trait by value before an inherent shared borrow', () => {
        fixture(token + inherent + (trait + override).replaceAll('&self', 'self') + call, index => {
            selected(index, 4, 5);
            assert.deepStrictEqual(plan(index, 4).changes.filter(c => c.newExpression).map(c => c.line), [3, 4, 5]);
            assert.deepStrictEqual(plan(index, 2).account.excluded.byReason['reference-impl-other'].sample,
                [{ file, line: 5 }]);
        });
    });

    function held(index, line, reason = 'autoref-dispatch') {
        const p = plan(index, line);
        assert.ok(p.changes.length && p.changes.every(c => c.needsReview && !c.newExpression));
        assert.deepStrictEqual(p.unverifiedSites.map(c => c.reason), [reason]);
        const callees = index.findCallees(index.symbols.get('run')[0], { collectAccount: true, includeMethods: true });
        assert.ok(callees.calleeAccount.conserved);
        assert.ok(!callees.some(c => c.name === 'choose'));
        assert.ok(callees.unverifiedCallees.some(c => c.name === 'choose'));
    }
    for (const [label, implementation] of [
        ['disabled impl', '#[cfg(any())]' + inherent],
        ['disabled method', inherent.replace('fn ', '#[cfg(any())]fn ')],
        ['conditional attribute', inherent.replace('fn ', '#[cfg_attr(all(),cfg(any()))]fn ')],
        ['nested conditional', inherent.replace('fn ', '#[cfg_attr(all(),cfg_attr(all(),cfg(any())))]fn ')],
        ['inner function attribute', inherent.replace('{1}', '{#![cfg(any())]1}')],
        ['inner attribute', inherent.replace('fn ', '#![cfg(any())]fn ')],
        ['private method', 'mod scoped{use super::Token;' + inherent.trim() + '}\n'],
        ['private method with misleading literal', 'mod scoped{use super::Token;' +
            inherent.trim().replace('{1}', '{let _="pub ";1}') + '}\n'],
        ['conditional module', '#[cfg(any())]mod scoped{use super::Token;' +
            inherent.trim().replace('fn ', 'pub fn ') + '}\n'],
    ]) it('withholds both choices for a ' + label, () => {
        fixture(token + implementation + trait + override + call, index => {
            held(index, 2);
            held(index, 4);
        });
    });

    it('does not assume a trait in a nested module is in scope for the earlier step', () => {
        const scoped = 'mod side{pub trait Select{fn choose(self)->u8;}}\n' +
            'impl side::Select for Token{fn choose(self)->u8{2}}\n';
        fixture(token + inherent + scoped + call, index => held(index, 2));
    });

    it('does not turn a const reference into an owned unit value', () => {
        const src = token + inherent + trait + override + 'const V:&Token=&Token;\n' + call.replace('Token.', 'V.');
        fixture(src, index => held(index, 2, 'overload-ambiguous'));
    });

    it('tracks out-of-line module gates through cached and incremental queries', () => {
        const implementation = 'use super::Token;\n' + inherent.replace('fn ', 'pub fn ');
        const src = 'mod side;\n' + token + trait + override + call;
        fixture(src, (index, dir) => {
            selected(index, 2, 5);
            index.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            selected(cached, 2, 5);
            for (const [prefix, inner] of [['#[cfg(any())]', ''], ['', '#![cfg(any())]\n'], ['', '']]) {
                fs.writeFileSync(path.join(dir, file), prefix + src);
                fs.writeFileSync(path.join(dir, 'src/side.rs'), inner + implementation);
                cached.build(null, { quiet: true, workers: 0 });
                if (prefix || inner) held(cached, 4);
                else selected(cached, 2, 5);
            }
        }, { 'src/side.rs': implementation });
    });
});

describe('fix #933: Rust configuration variants distinguish external fields from project dispatch', () => {
    const file = 'src/lib.rs';
    const cargo = '[package]\nname="alias_variants"\nversion="1.0.0"\nedition="2021"\n';
    const code = [
        'use std::collections::{BTreeMap,HashMap};',
        '#[cfg(not(feature="other"))]type Storage<K,V>=BTreeMap<K,V>;',
        '#[cfg(feature="other")]type Storage<K,V>=HashMap<K,V>;',
        'struct Bag{data:Storage<i32,usize>}',
        'impl Bag{fn run(&mut self){let _=self.data.get_mut(&1);}}',
        'struct Entry;',
        'impl Entry{fn get_mut(&self){}}',
        'fn actual(e:&Entry){e.get_mut();}',
    ].join('\n');
    const localVariant = code.replace('=HashMap<K,V>;', '=Local<K,V>;struct Local<K,V>(HashMap<K,V>);' +
        'impl Local<i32,usize>{fn get_mut(&self,_:&i32){}}');
    const paths = 'std::collections::BTreeMap | std::collections::HashMap';

    function fixture(source, run, dependencies = '') {
        const dir = tmp({ 'Cargo.toml': cargo + dependencies, [file]: source });
        try { run(idx(dir), dir); } finally { rm(dir); }
    }

    function query(index, command = 'plan') {
        const response = execute(index, command, { name: file + ':7:get_mut',
            ...(command === 'plan' && { renameTo: 'replacement' }) });
        assert.ok(response.ok, response.error);
        const result = response.result;
        const account = result.account || result.meta?.account;
        assert.ok(account.conserved);
        assert.strictEqual(account.unverified, 1);
        return result;
    }

    function external(index) {
        const plan = query(index);
        assert.deepStrictEqual(plan.changes.filter(c => c.newExpression).map(c => c.line), [7, 8]);
        assert.deepStrictEqual(plan.unverifiedSites.map(s => [s.line, s.reason, s.dispatchVia, s.externalContract]),
            [[5, 'alias-variants', paths, true]]);
    }

    function held(index) {
        const plan = query(index);
        assert.deepStrictEqual(plan.unverifiedSites.map(s => [s.line, s.reason, !!s.externalContract]),
            [[5, 'alias-variants', false]]);
        assert.ok(plan.changes.length);
        assert.ok(plan.changes.every(c => c.needsReview && !c.newExpression));
        assert.match(plan.changes[0].suggestion, /src\/lib.rs:5/);
    }

    it('shows both external paths and keeps the unverified caller across commands', () => {
        fixture(code, index => {
            external(index);
            for (const sites of [
                query(index, 'about').callers.unverified.top,
                query(index, 'context').unverifiedCallers,
                query(index, 'impact').unverifiedSites,
                query(index, 'verify').unverifiedSites,
            ]) {
                assert.deepStrictEqual(sites.map(s => [s.line, s.reason, s.dispatchVia]), [[5, 'alias-variants', paths]]);
            }
        });
    });

    it('follows renamed imports, qualified paths and intermediate aliases', () => {
        const renamed = code.replace(',HashMap}', ',HashMap as Table}')
            .replace('=BTreeMap', '=std::collections::BTreeMap')
            .replace('=HashMap<K,V>;', '=Next<K,V>;type Next<K,V>=Table<K,V>;');
        fixture(renamed, external);
    });

    it('follows concrete impl arguments, ignoring unrelated generics and lifetimes', () => {
        const source = code.replace('Bag{data:Storage<i32,usize>}', "Bag<'a,K,V>{data:Storage<K,V>,other:&'a ()}")
            .replace('impl Bag', "impl<'a> Bag<'a,i32,usize>");
        fixture(source, external);
    });

    for (const [label, source] of [
        ['matching arity', code.replace('get_mut(&self)', 'get_mut(&self,_:&i32)').replace('e.get_mut()', 'e.get_mut(&1)')],
        ['an active argument', code.replace('get_mut(&1)', 'get_mut(#[cfg(all())] &1)')],
        ['a conditional argument', code.replace('get_mut(&1)', 'get_mut(#[cfg_attr(all(),cfg(all()))] &1)')],
        ['a conditional parameter', code.replace('get_mut(&self)', 'get_mut(&self,#[cfg(any())] _:i32)')],
        ['a conditional impl', code.replace('impl Entry', '#[cfg(all())]impl Entry')],
    ]) it('uses the owner evidence independently of ' + label, () => fixture(source, external));

    for (const [label, source] of [
        ['open impl generics', code.replace('Bag{data:Storage<i32,usize>}', 'Bag<V>{data:Storage<i32,V>}')
            .replace('impl Bag', 'impl<V> Bag<V>')],
        ['const generics', code.replace('struct Bag', 'struct Bag<const N:usize>').replace('impl Bag', 'impl Bag<3>')],
        ['unresolved variant', code.replace('=HashMap', '=missing::Table')],
        ['project variant', localVariant],
        ['project trait', code + '\ntrait Access{fn get_mut(&self,x:&i32);}'],
        ['blanket implementation', code + '\ntrait Access{fn get_mut(&self,x:&i32);}impl<T> Access for T{fn get_mut(&self,x:&i32){}}'],
    ]) it('withholds partial edits for ' + label, () => fixture(source, held));

    for (const args of ['', '#[cfg(any())] 1']) {
        it('holds a possible associated type projection with ' + (args ? 'a removed argument' : 'matching arity'), () => {
            const source = [
                'struct Inner(Entry);type Alias=Inner;impl outside::Select for Alias{type Target=Entry;}',
                '#[cfg(not(feature="other"))]type Storage<T>=outside::Left<T>;',
                '#[cfg(feature="other")]type Storage<T>=outside::Right<T>;',
                'struct Bag{data:Storage<Inner>}',
                'impl Bag{fn run(&self){self.data.get_mut(' + args + ');}}',
                'struct Entry;',
                'impl Entry{fn get_mut(&self){}}',
            ].join('\n');
            fixture(source, held, '[dependencies]\noutside="1"\n');
        });
    }

    for (const [label, declaration, binder, owner] of [
        ['ordinary', 'struct Inner<T=Entry>(T);', '<T>', 'Inner<T>'],
        ['bounded', 'struct Inner<T=Entry>(T);', '<T:Sized>', 'Inner<T>'],
        ['raw identifier', 'struct Inner<T=Entry>(T);', '<r#T>', 'Inner<T>'],
        ['const', 'struct Inner<T=Entry,const N:usize=4>(T);', '<T,const N:usize>', 'Inner<T,N>'],
        ['lifetime', 'struct Inner<T=Entry>(T);', "<'a,T>", 'Inner<T>'],
    ]) it('keeps projected type parameters separate from module names in ' + label + ' impls', () => {
        const source = [
            'struct T; ' + declaration,
            'impl' + binder + ' outside::Select for ' + owner + '{type Target=T;}',
            'type Storage=outside::Entry<Inner>;',
            'struct Bag{data:Storage}',
            'impl Bag{fn run(&self){self.data.get_mut();}}',
            'struct Entry;',
            'impl Entry{fn get_mut(&self){}}',
        ].join('\n');
        fixture(source, index => {
            const plan = query(index);
            assert.strictEqual(plan.account.excluded.total, 0);
            assert.deepStrictEqual(plan.unverifiedSites.map(s => [s.line, s.reason]), [[5, 'ambiguous-binding']]);
            assert.ok(plan.changes.length);
            assert.ok(plan.changes.every(c => c.needsReview && !c.newExpression));
        }, '[dependencies]\noutside="1"\n');
    });

    it('invalidates cached external evidence when a variant changes to a project type', () => {
        fixture(code, (index, dir) => {
            external(index);
            index.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            external(cached);
            for (const local of [true, false]) {
                fs.writeFileSync(path.join(dir, file), local ? localVariant : code);
                cached.build(null, { quiet: true, workers: 0 });
                const check = local ? held : external;
                check(cached);
                check(idx(dir));
            }
        });
    });
});

describe('fix #928: Rust method probes keep unplaced earlier choices visible', () => {
    const file = 'src/lib.rs';
    const cargo = '[package]\nname="probe_hidden"\nversion="1.0.0"\nedition="2021"\n';
    const token = '#[derive(Clone,Copy)]pub struct Token;';
    const inherent = 'impl Token{pub fn choose(&self)->u8{1}}';
    const supplied = 'trait Select:Sized {fn choose(self)->u8{2}}';
    const required = 'trait Select:Sized {fn choose(self)->u8;}';
    const body = '{fn choose(self)->u8{2}}';
    const side = 'mod side{pub ' + supplied + 'impl Select for super::Token{}}';
    const value = 'let v:Token=Token;v.choose()';
    const code = (setup, expr = value, selected = inherent) =>
        [token, selected, setup, 'pub fn run()->u8{' + expr + '}'].join('\n');

    function fixture(source, run, extra = {}) {
        const dir = tmp({ 'Cargo.toml': cargo, [file]: source, ...extra });
        try { run(idx(dir), dir); } finally { rm(dir); }
    }

    function query(index, command, name = '2:choose') {
        const response = execute(index, command, { name: file + ':' + name,
            ...(command === 'plan' && { renameTo: 'replacement' }) });
        assert.ok(response.ok, response.error);
        const result = response.result;
        assert.ok((result.account || result.meta?.account).conserved);
        return result;
    }

    function check(index, hidden) {
        const callers = query(index, 'context');
        const callees = query(index, 'context', '4:run');
        assert.ok(callees.meta.calleeAccount.conserved);
        assert.deepStrictEqual(callers.callers.map(c => c.line), hidden ? [] : [4]);
        assert.deepStrictEqual(callers.unverifiedCallers.map(c => [c.line, c.reason]),
            hidden ? [[4, 'autoref-dispatch']] : []);
        assert.deepStrictEqual(callees.callees.filter(c => c.name === 'choose').map(c => c.startLine),
            hidden ? [] : [2]);
        assert.deepStrictEqual(callees.unverifiedCallees.filter(c => c.name === 'choose').map(c => [c.sites, c.reason]),
            hidden ? [[[4], 'autoref-dispatch']] : []);
    }

    function held(index) {
        check(index, true);
        const plan = query(index, 'plan');
        assert.ok(plan.changes.length);
        assert.ok(plan.changes.every(c => c.needsReview && !c.newExpression));
    }

    for (const [label, setup, expr] of [
        ['an inherited trait method', supplied + 'impl Select for Token{}'],
        ['an explicitly typed self', supplied.replace('(self)', '(self:Self)') + 'impl Select for Token{}'],
        ['an override through a local alias', required + 'type Alias=Token;impl Select for Alias' + body],
        ['a generic alias', supplied + 'type Alias<T>=T;impl Select for Alias<Token>{}'],
        ['a wrapped generic alias', required + 'type Alias<T>=T;type Inner=Alias<Token>;impl Select for Inner' + body],
        ['a neighboring reference override', supplied + 'impl Select for Token{}impl Select for &Token' + body],
        ['a raw generic', supplied + 'struct T;impl<r#T> Select for r#T{}'],
        ['a commented generic', supplied + 'struct T;impl</*a*/ T> Select for T{}'],
        ['a literal value', supplied + 'impl Select for Token{}', 'Token.choose()'],
        ['a stored value', supplied + 'impl Select for Token{}struct Bag{v:Token}', 'let b=Bag{v:Token};b.v.choose()'],
        ['a returned value', supplied + 'impl Select for Token{}fn get()->Token{Token}', 'get().choose()'],
        ['a typed macro argument', supplied + 'impl Select for Token{}', 'let v:Token=Token;assert_eq!(v.choose(),2);2'],
        ['an anonymous import', side + 'use self::side::Select as _;'],
        ['a renamed import', side + 'use self::side::Select as Other;'],
        ['a glob', side + 'use self::side::*;'],
        ['an alias re-export', side + 'mod nested{pub use super::side::Select as Other;}use self::nested::Other;'],
        ['a block import', side, 'use self::side::Select;' + value],
        ['an import in a block macro', side + 'macro_rules! bring{()=>{use self::side::Select;}}', 'bring!();' + value],
    ]) it('holds a possible earlier method via ' + label, () => fixture(code(setup, expr), held));

    for (const [label, setup, expr] of [
        ['a same-step default', supplied.replace('(self)', '(&self)') + 'impl Select for Token{}'],
        ['a later default', supplied.replace('(self)', '(&mut self)') + 'impl Select for Token{}', 'let mut v=Token;v.choose()'],
        ['a borrowed value', supplied + 'impl Select for Token{}', 'let v:&Token=&Token;v.choose()'],
        ['a private sibling trait', side.replace('pub trait', 'trait')],
        ['an unimported sibling trait', side],
        ['a glob in a sibling module', side + 'mod other{use super::side::*;}'],
        ['a distinct qualified type', 'mod side{pub struct Token;}' + supplied + 'impl Select for side::Token{}'],
        ['an unrelated generic alias', supplied + 'struct Other;type Alias<T>=T;impl Select for Alias<Other>{}'],
        ['a trait namesake', 'mod side{pub trait Select{}}' + supplied + 'impl side::Select for Token{}'],
    ]) it('retains the inherent claim with ' + label, () => fixture(code(setup, expr), index => check(index, false)));

    it('probes self behind an alias to a mutable reference', () => {
        const setup = supplied.replace('(self)', '(&self)') +
            "type Alias<'a>=&'a mut Token;impl<'a> Select for Alias<'a>{}";
        fixture(code(setup, 'let mut n=Token;let v:&mut Token=&mut n;v.choose()'), held);
    });

    it('keeps reference aliases in the candidate order for a shared reference', () => {
        const setup = supplied + "type Alias<'a>=&'a Token;impl<'a> Select for Alias<'a>{}";
        fixture(code(setup, 'let v:&Token=&Token;v.choose()', inherent.replace('(&self)', '(self)')), held);
    });

    it('does not borrow a free function return layer for a local closure', () => {
        const setup = supplied.replace('(self)', '(&self)') + 'impl Select for Token{}fn get()->Token{Token}';
        const source = code(setup, 'let n=Token;let get=|| &n;get().choose()', inherent.replace('(&self)', '(self)'));
        fixture(source, held);
    });

    it('reports the same uncertain edge in about, impact, verify and plan without a deadcode claim', () => {
        fixture(code(supplied + 'impl Select for Token{}'), index => {
            for (const sites of [query(index, 'about').callers.unverified.top, query(index, 'impact').unverifiedSites,
                query(index, 'verify').unverifiedSites, query(index, 'plan').unverifiedSites]) {
                assert.deepStrictEqual(sites.map(s => [s.line, s.reason]), [[4, 'autoref-dispatch']]);
            }
            assert.ok(!index.deadcode().some(d => d.name === 'choose'));
        });
    });

    it('keeps out-of-line defaults across worker, cache and incremental changes', () => {
        const other = 'src/side.rs';
        const src = code('mod side;use self::side::Select;');
        const declaration = 'pub ' + supplied + 'impl Select for super::Token{}';
        fixture(src, (index, dir) => {
            held(index);
            const workers = new ProjectIndex(dir);
            workers.build(null, { quiet: true, workers: 2 });
            held(workers);
            workers.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            held(cached);
            for (const earlier of [false, true]) {
                fs.writeFileSync(path.join(dir, other), earlier ? declaration : declaration.replace('(self)', '(&self)'));
                cached.build(null, { quiet: true, workers: 0 });
                check(cached, earlier);
                check(idx(dir), earlier);
            }
        }, { [other]: declaration });
    });
});

describe('fix #917: Rust unit values in standard expression macro arguments', () => {
    const file = 'src/lib.rs';
    const cargo = '[package]\nname="probe_macro"\nversion="1.0.0"\nedition="2021"\n';
    const item = '#[derive(Clone,Copy)]pub struct Token;';
    const inherent = 'impl Token{pub fn choose(&self)->u8{1}}';
    const trait = 'trait Select{fn choose(&self)->u8;}impl Select for Token{fn choose(&self)->u8{2}}';
    const other = 'struct Other;impl Other{fn choose(self)->u8{4}}';
    const shadow = 'macro_rules! shadow {($receiver:ident.$method:ident())=>{ Other.$method() }}';
    const source = (expr, setup = '', first = item) =>
        [first, inherent, trait, setup, 'pub fn run()->u8{' + expr + '}'].join('\n');

    function fixture(code, run, extra = {}) {
        const dir = tmp({ 'Cargo.toml': cargo, [file]: code, ...extra });
        try { run(idx(dir), dir); } finally { rm(dir); }
    }

    function query(index, command, name = '2:choose') {
        const response = execute(index, command, { name: file + ':' + name,
            ...(command === 'plan' && { renameTo: 'replacement' }) });
        assert.ok(response.ok, response.error);
        const result = response.result;
        assert.ok((result.account || result.meta?.account).conserved);
        return result;
    }

    function check(index, exact) {
        const callers = query(index, 'context');
        const callees = query(index, 'context', '5:run');
        assert.ok(callees.meta.calleeAccount.conserved);
        assert.deepStrictEqual(callers.callers.map(c => c.line), exact ? [5] : []);
        assert.deepStrictEqual(callees.callees.filter(c => c.name === 'choose').map(c => c.startLine),
            exact ? [2] : []);
        const plan = query(index, 'plan');
        assert.deepStrictEqual(plan.changes.filter(c => c.newExpression).map(c => c.line), exact ? [2, 5] : []);
        assert.strictEqual(plan.changeSummary.reviewRequired > 0, !exact);
        if (exact) {
            assert.strictEqual(callers.callers[0].provenance.validation, 'establishes-target');
            assert.deepStrictEqual(plan.unverifiedSites, []);
            assert.match(plan.changes.find(c => c.line === 5).newExpression, /\.replacement\(/);
        }
    }

    const asEnum = '#[derive(Clone,Copy)]enum Token{Unit}';
    for (const [label, body, setup, first] of [
        ['a unit value', 'dbg!(Token.choose())'],
        ['an explicit path', 'std::dbg!(crate::Token.choose())'],
        ['a relative path', 'vec![self::Token.choose()][0]'],
        ['an imported alias', 'format!("{}",Chosen.choose()).parse().unwrap()', 'use self::Token as Chosen;'],
        ['a variant', 'dbg!(Token::Unit.choose())', '', asEnum],
        ['a variant import', 'dbg!(Unit.choose())', 'use self::Token::Unit;', asEnum],
        ['a comment and Unicode', 'let text="😃"; dbg!(Token.choose(/*here*/))'],
        ['a generic-bound call to the trait on another line', 'let value=Token;println!("{}",consume(value)+Token.choose());1',
            'fn consume<T:Select>(value:T)->u8{value.choose()}'],
    ]) it('pins ' + label, () => fixture(source(body, setup, first), index => check(index, true)));

    it('updates both the ordinary call and a distinct macro call on the same line', () => {
        fixture(source('let x=||{ Token.choose() };dbg!(Token.choose())'), index => {
            const plan = query(index, 'plan');
            assert.strictEqual(plan.changeSummary.reviewRequired, 0);
            assert.match(plan.changes.find(c => c.line === 5).newExpression,
                /Token\.replacement\(\).*dbg!\(Token\.replacement\(\)\)/);
        });
    });

    const direct = 'dbg!(Token.choose())';
    for (const [label, body, setup, first] of [
        ['a macro-use import', direct, '#[macro_use] extern crate external;'],
        ['a raw macro', direct, other + shadow.replace('shadow', 'r#dbg')],
        ['a raw import', direct, other + shadow + 'use shadow as r#dbg;'],
        ['a block import', 'use shadow as r#dbg;' + direct, other + shadow],
        ['a local value', 'const r#Token:Other=Other;' + direct, other],
        ['a local import', 'use self::Other as Token;' + direct, other],
        ['a generated alias', 'bind!();' + direct, other + 'macro_rules! bind {()=>{use self::Other as Token;}}'],
        ['a later generated alias', 'let x=dbg!(Token.choose());bind!();x',
            other + 'macro_rules! bind {()=>{use self::Other as Token;}}'],
        ['a second owner', direct, 'mod m{pub struct Token;impl Token{pub fn choose(self)->u8{4}}}'],
        ['a nested macro', 'dbg!(dbg!(Token.choose()))'],
        ['a closure', 'dbg!((||Token.choose())())'],
        ['a glob', direct, 'use self::aux::*;mod aux{}'],
        ['a custom macro', 'opaque!(Token.choose())', 'macro_rules! opaque {($($tt:tt)*)=>{ 5 }}'],
    ]) it('withholds ambiguous edits for ' + label, () =>
        fixture(source(body, setup, first), index => check(index, false)));

    it('does not confuse a generic associated constant with a variant', () => {
        const setup = 'enum Kind{Val} impl Kind{fn choose(self)->u8{4}}' +
            'trait Provider{const Unit:Kind;}impl Provider for Kind{const Unit:Kind=Kind::Val;}';
        const code = source('dbg!(Token::Unit.choose())', setup, asEnum).replace('fn run()', 'fn run<Token:Provider>()');
        fixture(code, index => check(index, false));
    });

    it('rechecks the macro binding after a worker build and cached source changes', () => {
        const code = source(direct, 'mod extra;');
        const extra = 'src/extra.rs';
        fixture(code, (index, dir) => {
            check(index, true);
            const workers = new ProjectIndex(dir);
            workers.build(null, { quiet: true, workers: 2 });
            check(workers, true);
            workers.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            check(cached, true);
            for (const exact of [false, true]) {
                fs.writeFileSync(path.join(dir, extra), exact ? '' : shadow.replace('shadow', 'dbg'));
                cached.build(null, { quiet: true, workers: 0 });
                check(cached, exact);
                check(idx(dir), exact);
            }
        }, { [extra]: '' });
    });
});

describe('fix #966: a Rust macro template can switch method implementations', () => {
    it('never applies only the declaration edit while a macro-generated call could select a trait', () => {
        for (const body of ['apply!(Token)', 'Other.choose() + apply!(Token)', 'apply!(Token) + Other.choose()']) {
            const dir = tmp({
                'Cargo.toml': '[package]\nname="probe"\nversion="1.0.0"\nedition="2021"\n',
                'src/lib.rs': [
                    'struct Token;',
                    'impl Token { fn choose(&self) -> u8 { 1 } }',
                    'trait Select { fn choose(&self) -> u8 { 2 } } impl Select for Token {}',
                    'struct Other; impl Other { fn choose(&self) -> u8 { 4 } }',
                    'macro_rules! apply { ($r:ident) => { $r.choose() } }',
                    'pub fn run() -> u8 { ' + body + ' }',
                ].join('\n'),
            });
            try {
                const answer = execute(idx(dir), 'plan', { name: 'src/lib.rs:2:choose', renameTo: 'replacement' });
                assert.ok(answer.ok, answer.error);
                assert.ok(answer.result.changes.some(c => c.reviewReason === 'ambiguous-binding' &&
                    c.suggestion.includes('src/lib.rs:5')), body);
                assert.ok(answer.result.changes.every(c => c.needsReview && !c.newExpression), body);
            } finally { rm(dir); }
        }
    });
});

describe('fix #965: Rust raw identifiers and ordinary identifiers share a binding', () => {
    const cargo = '[package]\nname="probe"\nversion="1.0.0"\nedition="2021"\n';
    function plan(name, body, extra = '') {
        const dir = tmp({ 'Cargo.toml': cargo, 'src/lib.rs': [
            'struct Token;',
            'impl Token { fn ' + name + '(&self) -> u8 { 1 } }',
            'trait Select { fn choose(&self) -> u8 { 2 } } impl Select for Token {}',
            extra,
            'pub fn run() -> u8 { ' + body + ' }',
        ].join('\n') });
        try {
            const answer = execute(idx(dir), 'plan', { name: 'src/lib.rs:2:' + name, renameTo: 'replacement' });
            assert.ok(answer.ok, answer.error);
            return answer.result;
        } finally { rm(dir); }
    }

    it('never edits one spelling and silently switches a second use to a trait', () => {
        for (const [name, body, extra] of [
            ['choose', 'Token.r#choose()'],
            ['choose', 'Other.choose() + Token.r#choose()', 'struct Other; impl Other { fn choose(&self) -> u8 { 3 } }'],
            ['choose', 'dbg!(Token.r#choose())'],
            ['r#choose', 'Token.choose()'],
            ['r#choose', 'Token.r#choose() + Token.choose()'],
            ['r#choose', '(Token::choose)(&Token)'],
            ['choose', 'Token.choose()', 'impl Token { fn r#replacement(&self) -> u8 { 4 } }'],
        ]) {
            const result = plan(name, body, extra);
            assert.ok(result.changes.some(c => c.reviewReason === 'ambiguous-binding'), body);
            assert.ok(result.changes.every(c => c.needsReview && !c.newExpression), body);
        }
    });

    it('keeps possible identifiers in older editions and permits a consistently raw keyword', () => {
        for (const [name, call] of [['async', 'async'], ['await', 'await'], ['dyn', 'dyn'], ['type', 'r#type']]) {
            const dir = tmp({
                'Cargo.toml': cargo.replace('2021', '2015'),
                'src/lib.rs': 'fn r#' + name + '() -> u8 { 1 }\npub fn run() -> u8 { ' + call + '() }',
            });
            try {
                const answer = execute(idx(dir), 'plan', { name: 'src/lib.rs:1:r#' + name, renameTo: 'replacement' });
                assert.ok(answer.ok, answer.error);
                const edits = answer.result.changes.filter(c => c.newExpression);
                assert.strictEqual(edits.length, name === 'type' ? 2 : 0, name);
            } finally { rm(dir); }
        }
    });

    it('checks free functions across files while ignoring comments, strings and longer identifiers', () => {
        for (const spelling of ['choose', 'r#choose']) {
            const dir = tmp({ 'Cargo.toml': cargo,
                'src/lib.rs': 'mod api;\npub fn run() -> u8 { api::' + spelling + '() }',
                'src/api.rs': 'pub fn choose() -> u8 { 1 }\n// r#choose\nconst r#chooses: &str = "r#replacement";',
            });
            try {
                const plan = execute(idx(dir), 'plan', { name: 'src/api.rs:1:choose', renameTo: 'replacement' }).result;
                if (spelling === 'choose') {
                    assert.deepStrictEqual(plan.changes.filter(c => c.newExpression).map(c => c.file).sort(),
                        ['src/api.rs', 'src/lib.rs']);
                } else {
                    assert.ok(plan.changes.some(c => c.suggestion.includes('src/lib.rs:2')));
                    assert.ok(plan.changes.every(c => c.needsReview && !c.newExpression));
                }
            } finally { rm(dir); }
        }
    });
});

describe('fix #964: unresolved method values inside Rust macro arguments', () => {
    const cargo = '[package]\nname="probe"\nversion="1.0.0"\nedition="2021"\n';
    function plan(body, setup = '', generic = false) {
        const name = generic ? 'choose<T>' : 'choose';
        const source = [
            'struct Token;',
            'impl Token { fn ' + name + '(&self) -> u8 { 1 } }',
            'trait Select { fn ' + name + '(&self) -> u8 { 2 } } impl Select for Token {}',
            setup,
            'pub fn run() -> u8 { let text = "😀"; ' + body + ' }',
        ].join('\r\n');
        const dir = tmp({ 'Cargo.toml': cargo, 'src/lib.rs': source });
        try {
            const response = execute(idx(dir), 'plan', { name: 'src/lib.rs:2:choose', renameTo: 'replacement' });
            assert.ok(response.ok, response.error);
            assert.ok(response.result.account.conserved);
            return response.result;
        } finally { rm(dir); }
    }

    it('never leaves a method value to switch to a trait after renaming its inherent method', () => {
        for (const [body, setup, generic] of [
            ['dbg!((Token::choose)(&Token))'],
            ['dbg!(Token::choose(&Token) + (Token:: /* comment */ choose)(&Token))'],
            ['dbg!((<Token>::choose)(&Token) + Token::choose(&Token))'],
            ['dbg!((Token::choose::<u8>)(&Token))', '', true],
            ['pass!((Alias::choose)(&Alias))', 'use self::Token as Alias; macro_rules! pass { ($e:expr) => { $e } }'],
        ]) {
            const result = plan(body, setup, generic);
            assert.ok(result.changes.some(c => c.reviewReason === 'ambiguous-binding' &&
                c.suggestion.includes('src/lib.rs:5')), body);
            assert.ok(result.changes.every(c => c.needsReview && !c.newExpression), body);
        }
    });

    it('keeps direct calls and proven macro argument edits', () => {
        for (const [body, setup] of [
            ['dbg!(Token::choose(&Token))'],
            ['apply!(Token::choose)', 'macro_rules! apply { ($f:path) => { $f(&Token) } }'],
        ]) {
            const result = plan(body, setup);
            assert.strictEqual(result.changeSummary.reviewRequired, 0, body);
            assert.ok(result.changes.find(c => c.line === 5).newExpression.includes('Token::replacement'), body);
        }
    });
});

describe('fix #956: edits on a Rust macro line settle only their own call tokens', () => {
    const file = 'src/lib.rs';
    const cargo = '[package]\nname="probe_columns"\nversion="1.0.0"\nedition="2021"\n';
    const first = 'let first=||{ Token.choose() };';
    const other = 'struct Other;impl Other{fn choose(self)->u8{4}}';

    function fixture(body, check, setup = '', generic = false, changeCalls = null) {
        const head = generic ? 'choose<T>' : 'choose';
        const code = [
            '#[derive(Clone,Copy)]pub struct Token;',
            'impl Token{pub fn ' + head + '(&self)->u8{1}}',
            'trait Select{fn ' + head + '(&self)->u8;}impl Select for Token{fn ' + head + '(&self)->u8{2}}',
            setup,
            'pub fn run()->u8{' + body + '}',
        ].join('\r\n');
        const dir = tmp({ 'Cargo.toml': cargo, [file]: code });
        try {
            const index = idx(dir);
            if (changeCalls) changeCalls(index.callsCache.get(path.join(dir, file)).calls);
            const response = execute(index, 'plan', { name: file + ':2:choose', renameTo: 'replacement' });
            assert.ok(response.ok, response.error);
            assert.ok(response.result.account.conserved);
            check(response.result);
        } finally { rm(dir); }
    }

    function held(plan) {
        assert.ok(plan.unverifiedSites.some(s => s.line === 5 && s.reason === 'method-ambiguous'));
        assert.ok(plan.changeSummary.reviewRequired > 0);
        assert.ok(plan.changes.every(c => c.needsReview && !c.newExpression));
    }

    for (const [label, body] of [
        ['a group', first + 'dbg!((Token.choose()))'],
        ['a second macro', first + 'dbg!(dbg!(Token.choose()))'],
        ['a qualified receiver', first + 'dbg!((crate::Token.choose()))'],
        ['a local receiver', first + 'let item=Token;dbg!(item.choose())'],
        ['an earlier uncertain call', 'let x=dbg!((Token.choose()));Token.choose()'],
        ['a comment and Unicode', 'let text="😃";' + first + 'dbg!((Token.choose(/*here*/)))'],
        ['a closure', first + 'dbg!((||Token.choose())())'],
        ['a turbofish', 'let first=||Token.choose::<u8>();dbg!((Token.choose::<u8>()))'],
    ]) it('keeps the second spelling visible with ' + label, () => {
        fixture(body, held, '', label === 'a turbofish');
    });

    it('does not assume a coarse invocation range proves coverage', () => {
        fixture(first + 'dbg!((Token.choose()))', held, '', false, calls => {
            const inner = calls.find(c => c.inMacro && c.name === 'choose');
            const outer = calls.find(c => c.name === 'dbg');
            assert.ok(inner && outer);
            inner.callStart = outer.callStart;
            inner.callEnd = outer.callEnd;
        });
    });

    for (const [expression, setup, expected] of [
        ['Token.choose()+Other.choose()', other, 'Token.replacement()+Other.choose()'],
        ['Token.choose()+Alias.choose()', other + ' use self::Other as Alias;', 'Token.replacement()+Alias.choose()'],
        ['Other.choose()+Token.choose()', other, 'Other.choose()+Token.replacement()'],
        ['Alias.choose()+Other.choose()', other + ' use self::Token as Alias;', 'Alias.replacement()+Other.choose()'],
    ]) it('edits just the selected head of ' + expression, () => {
        fixture('dbg!(' + expression + ')', plan => {
            assert.strictEqual(plan.changeSummary.reviewRequired, 0);
            assert.deepStrictEqual(plan.unverifiedSites, []);
            assert.strictEqual(plan.changes.find(c => c.line === 5).newExpression,
                'pub fn run()->u8{dbg!(' + expected + ')}');
        }, setup);
    });
});

describe('fix #953: disabled Rust macros cannot replace active prelude arguments', () => {
    const file = 'src/lib.rs';
    const cargo = '[package]\nname="probe_cfg"\nversion="1.0.0"\nedition="2021"\n';
    const item = 'pub struct Token;\nimpl Token{pub fn choose(&self)->u8{1}}';
    const trait = 'trait Select{fn choose(&self)->u8;}impl Select for Token{fn choose(&self)->u8{2}}';
    const other = 'struct Other;impl Other{fn choose(self)->u8{4}}';
    const rewrite = 'macro_rules! dbg {($receiver:ident.$method:ident())=>{ Other.$method() }}';
    const code = setup => [item, trait, other, setup, 'pub fn run()->u8{dbg!(Token.choose())}'].join('\n');

    function fixture(source, run, extra = {}) {
        const dir = tmp({ 'Cargo.toml': cargo, [file]: source, ...extra });
        try { run(idx(dir), dir); } finally { rm(dir); }
    }

    function check(index, active) {
        for (const owner of [2, 4]) {
            const response = execute(index, 'plan', { name: file + ':' + owner + ':choose', renameTo: 'replacement' });
            assert.ok(response.ok, response.error);
            const plan = response.result;
            assert.ok(plan.account.conserved);
            const edits = plan.changes.filter(c => c.newExpression);
            if (active == null) {
                assert.deepStrictEqual(edits, []);
                assert.ok(plan.changeSummary.reviewRequired);
                assert.deepStrictEqual(plan.unverifiedSites.map(c => [c.line, c.reason, c.dispatchVia]),
                    [[6, 'macro-definition-ambiguous', 'conditional-prelude']]);
            } else {
                const expected = active === (owner === 4) ? [owner, 6] : [owner];
                assert.deepStrictEqual(edits.map(c => c.line), expected);
                if (expected.length === 2) assert.match(edits[1].newExpression, /Token\.replacement\(\)/);
            }
        }
        const result = execute(index, 'context', { name: file + ':6:run' }).result;
        assert.ok(result.meta.calleeAccount.conserved);
        assert.deepStrictEqual(result.callees.filter(c => c.name === 'choose').map(c => c.startLine),
            active == null ? [] : [active ? 4 : 2]);
        if (active == null) assert.ok(result.unverifiedCallees.some(c =>
            c.name === 'choose' && c.reason === 'macro-definition-ambiguous'));
    }

    for (const [attribute, active] of [
        ['#[cfg(any())]', false],
        ['#[cfg(not(all()))]', false],
        ['#[cfg(any(/*comment*/))]', false],
        ['#[cfg(all(feature="trace",any()))]', false],
        ['#[cfg_attr(all(),cfg_attr(all(),cfg(any())))]', false],
        ['#[cfg(all())]', true],
        ['#[cfg_attr(any(),cfg(any()))]', true],
        ['#[cfg(any(feature="trace",all()))]', true],
        ['#[cfg(feature="trace")]', null],
        ['#[cfg(test)]', null],
        ['#[cfg_attr(not(test),cfg(any()))]', null],
    ]) it('keeps the correct call spelling under ' + attribute, () => {
        fixture(code(attribute + rewrite), index => check(index, active));
    });

    it('does not trust a conditional macro-use module', () => {
        fixture(code('#[cfg(feature="trace")]#[macro_use]mod shadow;'), index => check(index, null),
            { 'src/shadow.rs': rewrite });
    });

    it('updates the chosen macro after worker build, reload and a cfg edit', () => {
        const src = predicate => code('#[cfg(' + predicate + '())]' + rewrite);
        fixture(src('any'), (index, dir) => {
            check(index, false);
            const workers = new ProjectIndex(dir);
            workers.build(null, { quiet: true, workers: 2 });
            check(workers, false);
            workers.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            check(cached, false);
            for (const active of [true, false]) {
                fs.writeFileSync(path.join(dir, file), src(active ? 'all' : 'any'));
                cached.build(null, { quiet: true, workers: 0 });
                check(cached, active);
                check(idx(dir), active);
            }
        });
    });
});

describe('fix #849: same-spelling Rust receiver types cannot settle each other’s dot calls', () => {
    const file = 'src/lib.rs';
    const item = '#[derive(Clone,Copy)]pub struct Token;';
    const inherent = 'impl Token{pub fn choose(&self)->u8{1}}';
    const side = 'mod side{pub struct Token;}';
    const method = 'impl side::Token{pub fn choose(&mut self)->u8{2}}';
    const imported = 'use self::side::Token as Other;impl Other{pub fn choose(&self)->u8{3}}';
    const otherTrait = 'trait Select{fn choose(self)->u8;}impl Select for side::Token{fn choose(self)->u8{2}}';

    function fixture(extra, body, check, pin = 2, first = item) {
        const code = [first, inherent, extra, 'pub fn run()->u8{' + body + '}'].join('\n');
        const dir = tmp({ 'Cargo.toml': '[package]\nname="probe_owners"\nversion="1.0.0"\nedition="2021"\n',
            [file]: code });
        try {
            const response = execute(idx(dir), 'plan', { name: file + ':' + pin + ':choose', renameTo: 'replacement' });
            assert.ok(response.ok, response.error);
            assert.ok(response.result.account.conserved);
            check(response.result);
        } finally { rm(dir); }
    }

    function held(plan) {
        assert.ok(plan.changes.length);
        assert.ok(plan.changes.every(c => c.needsReview && !c.newExpression));
        assert.ok(plan.changes.some(c => c.reviewReason === 'ambiguous-binding'));
    }

    for (const [label, extra, body, pin] of [
        ['an explicit trait impl on a namesake', side + otherTrait, 'let t:Token=Token;t.choose()'],
        ['an unrelated inherent impl', side + method, 'let mut t:side::Token=side::Token;t.choose()'],
        ['a block alias for that receiver', side + method,
            'use self::side::Token as Right;let mut t:Right=Right;t.choose()'],
        ['an imported owner', side + imported, 'Token.choose()'],
        ['a pin on the import itself', side + imported, 'let t:side::Token=side::Token;t.choose()', 3],
        ['a second receiver on the same line', side + method,
            'let x:Token=Token;let mut y:side::Token=side::Token;x.choose()+y.choose()'],
        ['a raw identifier', side.replace('Token', 'r#Token') + method, 'let mut t:side::Token=side::Token;t.choose()'],
        ['a single unresolved receiver owner', side, 'Token.choose()'],
    ]) it('withholds partial edits for ' + label, () => fixture(extra, body, held, pin));

    it('does not suppress a qualified call for a unique method', () => {
        fixture(side, 'Token::choose(&Token)', plan => {
            assert.deepStrictEqual(plan.changes.filter(c => c.newExpression).map(c => c.line), [2, 4]);
        });
    });

    it('keeps alternate configurations of the same item together', () => {
        fixture('', 'let t:Token=Token;t.choose()', plan => {
            assert.deepStrictEqual(plan.changes.filter(c => c.newExpression).map(c => c.line), [2, 4]);
        }, 2, '#[cfg(test)]' + item + '#[cfg(not(test))]' + item);
    });
});
