'use strict';

require('./helpers/fixture-git').useFixtureGit();
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { rm } = require('./helpers');
const { CASES } = require('../eval/check-matrix-cases');
const { materialize, answersFor, detailOf } = require('../eval/run-check-matrix');

// Keep the entire added expression identical to a compiler-accepted edit.
// Change a declaration in both revisions so the base still compiles, but
// the exact same edit now fails. The separate matrix twins vary the call.
describe('fix #672: a call chain requires the actual receiver and its complete contract', () => {
    const changes = [
        ['rs-builder-chain', ['pub fn require_git', 'pub unsafe fn require_git']],
        ['rs-self-tuple-constructor-chain', ['with(self, value: f64)', 'with(self, value: i32)']],
        ['go-function-typed-field', ['handler func(a int)', 'handler func(a bool)']],
        ['ts-function-typed-field', ['handler: (a: number) => number = (a) => a;', 'handler?: (a: number) => number;']],
        ['go-same-name-twice-in-a-chain', ['(b Box) With', '(b *Box) With']],
        ['ts-same-name-twice-in-a-chain', ['with(n: number)', 'private with(n: number)']],
        ['java-anonymous-interface', ['int area();', 'int area();\n    int perimeter();']],
        ['cs-delegate-construction', ['public delegate int Op(int a);', 'public delegate int Op(long a);']],
        ['go-conversion-to-named-type', ['(s byName) Len()', '(s *byName) Len()'], ['return len(s)', 'return len(*s)']],
        ['go-conversion-to-alias', ['type Label = string', 'type Label string'], ['return a + b', 'return Label(a + b)']],
        ['go-local-callee-of-method-result', ['out io.Writer', 'out io.Reader']],
    ];

    for (const [suffix, ...replacements] of changes) it(suffix, () => {
        const accepted = CASES.find(c => c.id === 'callshape-' + suffix);
        const file = Object.keys(accepted.after)[0];
        const revise = files => {
            let code = files[file];
            for (const [before, after] of replacements) {
                assert.ok(code.includes(before));
                code = code.replace(before, after);
            }
            return { ...files, [file]: code };
        };
        const testCase = { base: revise(accepted.base), after: revise(accepted.after) };
        const dir = materialize(testCase);
        try {
            const { worktree, staged } = answersFor(testCase, dir);
            assert.strictEqual(worktree.trust.status, 'REVIEW_REQUIRED');
            assert.strictEqual(worktree.trust.status, staged.trust.status);
            assert.match(detailOf(worktree), /outgoing-call-unverified/);
            assert.strictEqual(detailOf(worktree), detailOf(staged));
        } finally { rm(dir); }
    });
});

describe('fix #717: missing method on a direct Go receiver field', () => {
    const cases = [
        ['local struct', 'type B struct{}\ntype W struct{ B }', true],
        ['different B', 'type B struct{}\nfunc (B) apply() {}\ntype W struct{ B int }', true],
        ['grouped field', 'type W struct{ A, B uint16 }', true],
        ['function field', 'type B struct{ apply func() }\ntype W struct{ B }', false],
        ['promotion', 'type B struct{ C }\ntype C struct{ apply func() }\ntype W struct{ B }', false],
        ['alias', 'type T struct{}\nfunc (T) apply() {}\ntype B = T\ntype W struct{ B }', false],
        ['generic', 'type B[T any] struct{ apply func() }\ntype W struct{ B[int] }', false],
        ['other file', 'type B struct{}\ntype W struct{ B }', false, 'func (B) apply() {}'],
        ['shadow', 'type W struct{ B int }\ntype V struct{ B struct{ apply func() } }', false, '', 'w := V{}; '],
    ];

    for (const [label, types, missing, other, setup = ''] of cases) it(label, () => {
        const owner = statement => 'package p\n' + types + '\nfunc (w *W) run() {\n {\n' +
            setup + statement + '\n }\n}\n';
        const input = {
            lang: 'go',
            base: {
                'go.mod': 'module example.com/field\n\ngo 1.22\n',
                'main.go': owner('println(&w)'),
                ...(other && { 'other.go': 'package p\n' + other + '\n' }),
            },
            after: { 'main.go': owner('w.B.apply()') },
        };
        const dir = materialize(input);
        try {
            const { worktree, staged } = answersFor(input, dir);
            for (const result of [worktree, staged]) {
                const run = result.changed.find(item => item.name === 'run');
                const unresolved = (run.outgoingReview || []).filter(r => r.reason === 'unresolved-callee');
                assert.deepStrictEqual(unresolved.map(r => r.name), missing ? ['apply'] : []);
                if (missing) assert.strictEqual(result.trust.status, 'REVIEW_REQUIRED');
            }
        } finally { rm(dir); }
    });
});

describe('fix #720: construction sites without saved call spans', () => {
    const first = 'A{b:true}', second = 'A{b:false}';
    for (const [label, lang, file, base, addition] of [
        ['Go', 'go', 'lib.go', 'package p\ntype A struct{ b bool }\n',
            'func edit(){\n _, _ = ' + first + ', ' + second + '\n}\n'],
        ['Rust', 'rs', 'lib.rs', 'struct A {b:bool}\n',
            'pub fn edit(){\n let _ = (' + first + ', ' + second + ');\n}\n'],
    ]) it('keeps both ' + label + ' literals even on one line', () => {
        const source = base + addition;
        const input = {
            lang, base: { [file]: base, ...(lang === 'go' && { 'go.mod': 'module example.com/c\n\ngo 1.22\n' }) },
            after: { [file]: source },
        };
        const dir = materialize(input);
        try {
            const { worktree, staged } = answersFor(input, dir);
            const found = result => result.changed.find(item => item.name === 'edit');
            const item = found(worktree);
            assert.deepStrictEqual(found(staged).outgoingReview, item.outgoingReview);
            assert.strictEqual(item.verdict, 'review');
            assert.strictEqual(item.outgoingCalls.unverified, 2);
            assert.deepStrictEqual(item.outgoingReview.map(r => source.slice(r.span.start, r.span.end)), [first, second]);
            for (const row of item.outgoingReview) {
                assert.strictEqual(row.reach, 'construction-unverified');
                assert.strictEqual(row.role, 'verdict');
                assert.strictEqual(row.column, row.span.start - source.lastIndexOf('\n', row.span.start) - 1);
            }
        } finally { rm(dir); }
    });

    it('never pairs a Rust Self spelling with another construction', () => {
        const base = 'struct A {b:bool}\nimpl A {\n}\n';
        const code = base.replace('impl A {', 'impl A {\n fn edit() { let _ = (Self{b:true}, A{b:false}); }');
        const input = { lang: 'rs', base: { 'lib.rs': base }, after: { 'lib.rs': code } };
        const dir = materialize(input);
        try {
            const { worktree, staged } = answersFor(input, dir);
            for (const result of [worktree, staged]) {
                const item = result.changed.find(c => c.name === 'edit');
                assert.strictEqual(item.verdict, 'review');
                assert.ok(item.outgoingReview.length);
                assert.ok(item.outgoingReview.every(r => !r.span && r.reach === 'call-not-located'));
            }
        } finally { rm(dir); }
    });
});

it('fix #720: one source line can contain constructions from separate Rust functions', () => {
    const source = 'struct A { n: u64 }\n';
    const after = source + 'fn other(){ let _ = A{n:1}; } fn edit(){ let _ = A{n:2}; }\n';
    const input = { lang: 'rs', base: { 'lib.rs': source }, after: { 'lib.rs': after } };
    const dir = materialize(input);
    try {
        const { worktree, staged } = answersFor(input, dir);
        for (const result of [worktree, staged]) {
            for (const [name, expected] of [['other', 'A{n:1}'], ['edit', 'A{n:2}']]) {
                const item = result.changed.find(c => c.name === name);
                assert.deepStrictEqual(item.outgoingReview.map(r => after.slice(r.span.start, r.span.end)), [expected]);
            }
        }
    } finally { rm(dir); }
});

describe('fix #726: missing Go selectors through parentheses and closures', () => {
    function checkFields(declarations, cases) {
        const source = changed => ['package p', declarations, ...cases.map(([call], i) =>
            'func (w *W) run' + i + '() {\n ' + (changed ? call : 'println(w)') + '\n}')].join('\n') + '\n';
        const input = {
            lang: 'go',
            base: { 'go.mod': 'module example.com/fields\n\ngo 1.22\n', 'main.go': source(false) },
            after: { 'main.go': source(true) },
        };
        const dir = materialize(input);
        try {
            const { worktree, staged } = answersFor(input, dir);
            assert.strictEqual(detailOf(worktree), detailOf(staged));
            for (const [i, [call, missing]] of cases.entries()) {
                const caller = worktree.changed.find(item => item.name === 'run' + i);
                const unresolved = (caller.outgoingReview || []).filter(r => r.reason === 'unresolved-callee');
                assert.deepStrictEqual(unresolved.map(r => r.name), missing ? ['apply'] : [], call);
                if (missing) assert.strictEqual(caller.verdict, 'review', call);
            }
        } finally { rm(dir); }
    }

    it('checks builtin and unnamed field types without rejecting the error method', () => {
        checkFields('type W struct { a complex64; b complex128; c any; d error; e []string; f [2]byte; ' +
            'g map[string]int; h chan int; i interface{} }', [
            ...Array.from('abcdefghi', key => ['w.' + key + '.apply()', true]),
            ['println(w.d.Error())', false],
        ]);
    });

    it('distinguishes captured receivers from intervening parameters and local variables', () => {
        checkFields('type W struct{ a int }\ntype V struct{ a struct{ apply func() } }', [
            ['(w.a).apply()', true],
            ['(w).a.apply()', true],
            ['func(){ w.a.apply() }()', true],
            ['defer func(){ ((w).a).apply() }()', true],
            ['func(w V){ w.a.apply() }(V{})', false],
            ['func(){ w := V{}; (w).a.apply() }()', false],
            ['{ w := V{}; func(){ (w.a).apply() }() }', false],
        ]);
    });

    it('preserves aliases, promoted members, named collections and explicit interfaces', () => {
        checkFields([
            'type V struct{ apply func() }',
            'type any = V',
            'type error struct{ V }',
            'type List []int',
            'func (List) apply() {}',
            'type W struct{ a any; b error; c List; d interface{ apply() } }',
        ].join('\n'), Array.from('abcd', key => ['w.' + key + '.apply()', false]));
    });
});

describe('fix #725: named fields in a changed struct literal', () => {
    for (const [lang, file, header, statement, cases] of [
        ['rs', 'lib.rs', 'struct A { n: u64, m: u64 }\n',
            literal => 'fn edit(n: u64, m: u64) -> A { ' + literal + ' }\n', [
                ['A { m, n }', true], ['A { n }'], ['A { bad, n }'], ['A { m, n, n }'],
                ['A { /* none */ }'], ['self::A { n: 1, bad: 0 }'], ['A { n: false, m }'],
            ]],
        ['go', 'lib.go', 'package p\ntype ( B struct{}; A struct{ N, M int } )\n',
            literal => 'func Edit() A { return ' + literal + ' }\n', [
                ['A{M:1, N:2}', true], ['A{N:1,N:2}'], ['A{Bad:0}'], ['A{N:false}'], ['A{1, 2, 3}'],
            ]],
    ]) it('checks changed ' + lang + ' fields without confusing the declaration with an ordinary call', () => {
        for (const [literal, valid] of cases) {
            const original = lang === 'rs' ? 'A { n: 1, m }' : 'A{N:1}';
            const input = {
                lang,
                base: { [file]: header + statement(original),
                    ...(lang === 'go' && { 'go.mod': 'module example.com/edited\n\ngo 1.22\n' }) },
                after: { [file]: header + statement(literal) },
            };
            const dir = materialize(input);
            try {
                const { worktree, staged } = answersFor(input, dir);
                assert.strictEqual(detailOf(worktree), detailOf(staged));
                const item = worktree.changed.find(i => i.name.toLowerCase() === 'edit');
                assert.strictEqual(item.verdict, valid ? 'ready' : 'review', literal);
                if (!valid) assert.strictEqual(item.outgoingReview[0].reach, 'construction-unverified');
            } finally { rm(dir); }
        }
    });
});
