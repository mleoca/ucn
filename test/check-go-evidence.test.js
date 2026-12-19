'use strict';

require('./helpers/fixture-git').useFixtureGit();
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { tmp, rm, idx } = require('./helpers');
const { execute } = require('../core/execute');

const cut = [
    'package proof',
    'import "strings"',
    'func keep(lines map[string]bool) {}',
    'func run(s string) {',
    '    lines := map[string]bool{}',
    '    if strings.HasPrefix(s, "#") {',
    '        lines[strings.TrimPrefix(s, "#")] = true',
    '    }',
    '    keep(lines)',
    '}', '',
].join('\n');
const reduced = cut.replace('strings.HasPrefix(s, "#")', 'suffix, ok := strings.CutPrefix(s, "#"); ok')
    .replace('strings.TrimPrefix(s, "#")', 'suffix');
const reverse = [
    'package proof',
    'import "slices"',
    'func first(xs []int) int { return slices.Index(xs, 0) }',
    'type items []int',
    'func (xs items) keep(i int) {}',
    'func (xs items) run() {',
    '    for i := len(xs) - 1; i >= 0; i-- {',
    '        if xs[i] > 0 {',
    '            xs.keep(i)',
    '        }',
    '    }',
    '}', '',
].join('\n');
const iter = reverse.replace('i := len(xs) - 1; i >= 0; i--', 'i, x := range slices.Backward(xs)').replace('xs[i]', 'x');
const bench = [
    'package proof',
    'import "testing"',
    'func keep(s *testing.B) {}',
    'func run(b *testing.B) {',
    '    b.ResetTimer()',
    '    b.ReportAllocs()',
    '    for i := 0; i < b.N; i++ {',
    '        keep(b)',
    '    }',
    '}', '',
].join('\n');
const loop = bench.replace('    b.ResetTimer()\n', '').replace('i := 0; i < b.N; i++', 'b.Loop()');
const migration = [
    'package proof',
    'import (',
    '    "io/ioutil"',
    '    "os"',
    ')',
    'func keep(f *os.File) {}',
    'func run() {',
    '    file, _ := ioutil.TempFile("", "prefix")',
    '    keep(file)',
    '}', '',
].join('\n');
const moved = migration.replace('    "io/ioutil"\n', '').replace('ioutil.TempFile', 'os.CreateTemp');
const checks = [
    'package proof',
    'func check(s string, want string) error { return nil }',
    'func run(s string) {',
    '    if err := check(s, "first"); err != nil { panic(err) }',
    '    if err := check(s, "second"); err != nil { panic(err) }',
    '}', '',
].join('\n');
const removed = checks.replace('    if err := check(s, "first"); err != nil { panic(err) }\n', '');
const examples = [
    ['cut', cut, reduced, true],
    ['cut operand', cut, reduced.replace('CutPrefix(s, "#")', 'CutPrefix(s, 1)'), false],
    ['discarded trim', cut.replace('lines[strings.TrimPrefix(s, "#")] = true', 'lines[s] = true; strings.TrimPrefix(s, "#")'),
        reduced.replace('lines[suffix] = true', 'lines[s] = true; suffix'), false],
    ['backwards', reverse, iter, true],
    ['loop shadow', reverse, iter.replace('i, x :=', 'i, xs :=').replace('if x >', 'if xs >'), false],
    ['unused index', reverse.replace('xs.keep(i)', 'xs.keep(len(xs))'),
        iter.replace('xs.keep(i)', 'xs.keep(len(xs))'), false],
    ['benchmark', bench, loop, true],
    ['tester shadow', bench, loop.replace('for b.Loop()', 'b := 1; for b.Loop()'), false],
    ['moved import', migration, moved, true],
    ['moved argument', migration, moved.replace('"prefix"', '1'), false],
    ['removed', checks, removed, true],
    ['checked argument', checks, removed.replace('"second"', '1'), false],
];

describe('fix #673: retained Go calls after library substitutions and scoped check removal', () => {
    function checkPairs(cases, version = '1.24') {
        const base = { 'go.mod': 'module example.com/check\n\ngo ' + version + '\n' };
        const edits = {};
        for (const [i, [, before, after, , sibling]] of cases.entries()) {
            const file = 'p' + i + '/example.go';
            if (sibling) base['p' + i + '/sibling_test.go'] = 'package proof\n' + sibling + '\n';
            const rename = code => code.replace('func run(', 'func run' + i + '(')
                .replace(') run(', ') run' + i + '(').replace('[]func(){run}', '[]func(){run' + i + '}');
            base[file] = rename(before);
            edits[file] = rename(after);
        }
        const dir = tmp(base);
        try {
            const git = (...args) => execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t',
                '-c', 'maintenance.auto=false', ...args], { cwd: dir, stdio: 'pipe' });
            const check = params => {
                const r = execute(idx(dir), 'check', params);
                assert.ok(r.ok);
                for (const [i, [description, , , ready]] of cases.entries()) {
                    const item = r.result.changed.find(row => row.name === 'run' + i);
                    assert.ok(item, description);
                    assert.strictEqual(item.verdict === 'ready', ready, description + ' ' + JSON.stringify(item));
                }
            };
            git('init', '--template=', '-q');
            git('add', '-A');
            git('commit', '-qm', 'base');
            for (const [file, code] of Object.entries(edits)) fs.writeFileSync(path.join(dir, file), code);
            check({});
            git('add', '-A');
            for (const [file, code] of Object.entries(base)) fs.writeFileSync(path.join(dir, file), code);
            check({ staged: true, forceStagedSnapshot: true });
        } finally { rm(dir); }
    }

    it('counts valid and rejected edits separately in live and staged snapshots', () => {
        checkPairs(examples);
    });

    it('fix #746: checks the type and binding of a dynamic table size', () => {
        const table = [
            'package proof',
            'var words = []string{"a", "b"}',
            'func sink(s string) {}',
            'func run() {',
            '    rows := []struct{ name string; n int }{{name:"old",n:1}}',
            '    for _, row := range rows { sink(row.name) }',
            '}', '',
        ].join('\n');
        const size = table.replace('n:1', 'n:len(words)');
        const cycle = s => s.replace('[]string{"a", "b"}', '[]func(){run}');
        checkPairs([
            ['int', table, size, true],
            ['capacity', table, size.replace('len(', 'cap('), true],
            ['narrow', table.replace('n int', 'n int8'), size.replace('n int', 'n int8'), false],
            ['hidden', table.replace('run()', 'run(len int)'), size.replace('run()', 'run(len int)'), false],
            ['missing', table, size.replace('len(words)', 'len(unknown)'), false],
            ['test shadow', table, size, false, 'var len = 42'],
            ['test type', table, size, false, 'type int int8'],
            ['initialization cycle', cycle(table), cycle(size), false],
            ['other edit', table, size.replace('sink(row.name)', 'sink(row.n)'), false],
        ]);
    });

    it('fix #746: requires a typed library parse, a fresh binding and a matching return', () => {
        const code = [
            'package proof',
            'import (',
            ' "strings"',
            ' "slices"',
            ')',
            'func keep(s string) string { return s }',
            'func run(s string, xs ...string) bool {',
            ' return slices.Contains(xs, keep(strings.TrimSpace(s)))',
            '}', '',
        ].join('\n');
        const guard = code.replace('import (', 'import (\n "mime"').replace(' return slices.',
            ' _, m, err := mime.ParseMediaType(s)\n if err == nil { return slices.Contains(xs, strings.ToLower(m["key"])) }\n return slices.');
        checkPairs([
            ['map', code, guard, true],
            ['wrong key', code, guard.replace('"key"', '1'), false],
            ['wrong map', code, guard.replace('m["key"]', 'm'), false],
            ['unused', code, guard.replace('m["key"]', 's'), false],
            ['argument', code, guard.replace('ParseMediaType(s)', 'ParseMediaType(xs)'), false],
            ['import conflict', code, guard, false, 'var mime = 42'],
            ['captured nil', code, guard, false, 'var nil = 42'],
            ['illegal binding', code, guard.replaceAll('err', 's.err'), false],
            ['joiner', code, guard.replaceAll('err', 'e\u200drr'), false],
        ]);
    });

    it('fix #746: checks pointer comparisons, assertion scope, layout and panic format', () => {
        const method = [
            'package proof',
            'import "fmt"',
            'type Node struct { link *int; items []int }',
            'func sink(s string) {}',
            'func (n *Node) run(s string, v any) {',
            '    if v == nil { panic(fmt.Sprintf("%s", s)) }',
            '    a, ok := v.(*Node)',
            '    if ok { _ = a }',
            '    sink(s)',
            '}', '',
        ].join('\n');
        const guard = method.replace('    if ok {',
            '    if ok && a.link == n.link { panic(fmt.Sprintf("recursive %s", s)) }\n    if ok {');
        const shadow = s => s.replace('    a,', '    type Node = string\n    a,');
        checkPairs([
            ['pointer', method, guard, true],
            ['slice', method, guard.replaceAll('.link', '.items'), false],
            ['format', method, guard.replace('recursive %s', 'recursive %d'), false],
            ['newline', method, guard.replace('n.link {', 'n.link\n {'), false],
            ['shadow', shadow(method), shadow(guard), false],
            ['reassigned', method.replace('v any', 'v, a any'), guard.replace('v any', 'v, a any'), false],
        ]);
    });

    it('fix #736: validates complete changes to guards, formatted writes and record tables', () => {
        const guard = [
            'package proof',
            'func sink(a string) {}',
            'func run(a string, ok bool) {',
            '    if !(ok && a != "" && len(a) > 0) { sink(a) }',
            '    sink(a)',
            '}', '',
        ].join('\n');
        const inverted = guard.replace('!(ok && a != "" && len(a) > 0)', '!ok || a == "" || len(a) <= 0');
        const suffix = [
            'package proof',
            'import "strings"',
            'func sink(a string) {}',
            'func run(a string) {',
            '    if strings.Contains(a, "old") { sink(a) }',
            '    sink(a)',
            '}', '',
        ].join('\n');
        const extra = suffix.replace(' { sink(a)', ' || strings.HasPrefix(a, "new") { sink(a)');
        const writes = [
            'package proof',
            'import ("bytes"; "fmt")',
            'func text(a string) string { return a }',
            'func run(a string) {',
            '    buf := new(bytes.Buffer)',
            '    buf.WriteString(fmt.Sprintf("%s", text(a)))',
            '    buf.WriteString(fmt.Sprintf("%s", a))',
            '    println(buf.String())',
            '}', '',
        ].join('\n');
        const forwarded = writes.replaceAll('buf.WriteString(fmt.Sprintf(', 'fmt.Fprintf(buf, ').replace('text(a)))', 'text(a))').replace('a))\n    println', 'a)\n    println');
        const cases = [
            'package proof',
            'func sink(a []string) {}',
            'func run() {',
            '    rows := []struct{ name string; n int; args []string }{',
            '        {"old", 2, []string{"a"}},',
            '        {name:"old", args:[]string{"a"}},',
            '    }',
            '    for _, row := range rows { sink(row.args) }',
            '}', '',
        ].join('\n');
        const added = cases.replace('    }\n', '        {"new", 2, []string{"b"}},\n        {name:"new", args:[]string{"b"}},\n    }\n');
        const check = [
            'package proof',
            'import ("fmt"; "strings")',
            'func sink(a string) {}',
            'func run(a string) {',
            '    if a == "x" { panic(fmt.Sprintf("bad %s", a)) }',
            '    if part, ok := strings.CutSuffix(a, "!"); ok {',
            '        sink(part)',
            '    }',
            '    sink(a)',
            '}', '',
        ].join('\n');
        const indexed = cases.replace('{name:"old"', '1: {name:"old"');
        const more = check.replace('bad %s', 'invalid %s').replace('        sink(part)',
            '        if part == "" { panic(fmt.Sprintf("invalid %s", a)) }\n        sink(part)');
        const condition = value => guard.replace('!(ok && a != "" && len(a) > 0)', value);
        const pair = src => src.replace('func run', 'func pair(a string) (string, string) { return "%s", a }\nfunc run')
            .replace('"%s", text(a)', 'pair(a)');
        const nestedPair = src => pair(src).replace('a, "old"', 'pair(a) /* comment */');
        checkPairs([
            ['de Morgan', guard, inverted, true],
            ['altered operand', guard, inverted.replace('len(a)', 'len(ok)'), false],
            ['additional predicate', suffix, extra, true],
            ['comment beside pair', nestedPair(suffix), nestedPair(extra).replace('HasPrefix(a,', 'HasPrefix(pair(a),'), false],
            ['newline before operator', suffix, extra.replace(' ||', '\n ||'), false],
            ['comment semicolon', suffix, extra.replace(' ||', ' /*\n*/ ||'), false],
            ['newline before opening brace', suffix, extra.replace(') { sink(a)', ')\n { sink(a)'), false],
            ['newline inside call', suffix, extra.replace('a, "new"', 'a\n, "new"'), false],
            ['wrong argument', suffix, extra.replace('"new"', 'true'), false],
            ['formatted writes', writes, forwarded, true],
            ['format mismatch', writes, forwarded.replace('%s', '%d'), false],
            ['table rows', cases, added, true],
            ['missing trailing comma', cases, added.replace('{"b"}},\n    }', '{"b"}}\n    }'), false],
            ['unreadable unused function', cases, added.replace('name:"new"', 'na me:"new"'), false],
            ['duplicate index', indexed, indexed.replace('1: {', '{"new", 2, []string{"b"}},\n        1: {'), false],
            ['misplaced build tag', cases, added.replace('{"new"', '//  +build linux\n        {"new"'), false],
            ['unknown field', cases, added.replace('name:"new"', 'typo:"new"'), false],
            ['repeated panic', check, more, true],
            ['bad whitespace', check, more.replace('if part ==', '\u200bif part =='), false],
            ['repeated conjunct', condition('ok && !!ok'), condition('ok && ok'), false],
            ['under negation', condition('!ok || !!!ok'), condition('!(ok && ok)'), false],
            ['reversed comparisons', condition('!(a == "x") || !("y" == a)'), condition('a != "x" || "y" != a'), false],
            ['extra edit', cases, added.replace('sink(row.args)', 'sink(row.name)'), false],
            ['guard directive', check, more.replaceAll('invalid %s', 'invalid %d'), false],
            ['multiple returns', pair(writes), pair(forwarded), false],
        ]);
    });

    it('does not assume the module supports benchmark or iteration APIs', () => {
        checkPairs([['benchmark loop', bench, loop, false], ['iterator', reverse, iter, false]], '1.22');
    });

    it('fix #677: retained inputs and new range variables must still be read in their own scope', () => {
        const shadow = code => code.replace('        lines[', '        s := "inner"\n        lines[');
        const suffix = code => code.replaceAll('Prefix', 'Suffix').replace('s string', 's, affix string')
            .replaceAll('"#"', 'affix').replace('        lines[', '        var affix = "#"\n        lines[');
        const qualify = code => code.replace('import "strings"', 'import "strings"\nimport suffix "time"')
            .replace('        lines[', '        var t suffix.Time\n        _ = t\n        lines[');
        const write = (code, key) => code.replace('if ' + key + ' > 0 {\n            xs.keep(i)\n        }',
            key + ' = 4\n        xs.keep(i)');
        checkPairs([
            ['shadowed subject', shadow(cut), shadow(reduced), false],
            ['shadowed suffix', suffix(cut), suffix(reduced), false],
            ['hidden package', qualify(cut), qualify(reduced), false],
            ['write-only item', write(reverse, 'xs[i]'), write(iter, 'x'), false],
        ]);
    });

    it('fix #677: a blank method cannot be selected in a chain or as a callback factory', () => {
        const chain = [
            'package proof',
            'type Box struct { n int }',
            'func (b Box) With(n int) Box { return Box{n:n} }',
            'func (b Box) _(n int) Box { return Box{n:n} }',
            'func run() int {',
            '    return 0',
            '}', '',
        ].join('\n');
        const callback = [
            'package proof',
            'type Command struct{}',
            'func (c *Command) _() func(data interface{}) error {',
            '    return func(data interface{}) error { return nil }',
            '}',
            'func fn() int { return 1 }',
            'func (c *Command) run() error {',
            '    return nil',
            '}', '',
        ].join('\n');
        checkPairs([
            ['chain', chain, chain.replace('return 0', 'return Box{}.With(1)._(2).n'), false],
            ['factory', callback, callback.replace('    return nil', '    fn := c._()\n    return fn(c)'), false],
        ]);
    });
});

describe('fix #700: Go header compatibility under retained consumers', () => {
    const { materialize, answersFor, answerOf } = require('../eval/run-check-matrix');
    function pair(before, after, consumer, ready) {
        const source = code => 'package helpers\n' + code + '\n';
        const input = { lang: 'go', base: {
            'go.mod': 'module example.invalid/helpers\n\ngo 1.22\n',
            'logic.go': source(before), 'client.go': source(consumer),
        }, after: { 'logic.go': source(after) } };
        const dir = materialize(input);
        try {
            const { worktree, staged } = answersFor(input, dir);
            for (const result of [worktree, staged]) {
                assert.strictEqual(answerOf(result) === 'READY_FOR_TOOLCHAIN', ready, JSON.stringify(result.changed));
            }
        } finally { rm(dir); }
    }

    it('distinguishes an alias from a distinct named type even through a function value', () => {
        const before = 'func Step(v int) int { return v }';
        const after = 'type Index = int\nfunc Step(v Index) Index { return v }';
        const caller = 'var Next func(int) int = Step';
        pair(before, after, caller, true);
        pair(before, after.replace('= ', ''), caller, false);
        pair(before, after.replace('= int', '= string'), caller, false);
        pair(before, after.replace('return v', 'return nil'), caller, false);
    });

    it('fix #711: compares existing file aliases in both directions but keeps defined types distinct', () => {
        const before = 'type Key = string\ntype Code string\nfunc Echo(v string) string { return v }';
        const after = before.replace('(v string) string', '(v Key) Key');
        const caller = 'var Next func(string) string = Echo';
        pair(before, after, caller, true);
        pair(after, before, caller, true);
        pair(before, before.replace('(v string) string', '(v Code) Code'), caller, false);
        pair(before, after.replace('return v', 'return 0'), caller, false);
        const grouped = 'type (\n Rank = int\n Count = int\n)\ntype Box struct{}\nfunc (Box) Get(n Rank) Rank { return n }';
        pair(grouped, grouped.replace('(n Rank) Rank', '(n int) Count'), 'var Read func(Box, int) int = Box.Get', true);
        const embedded = 'type N = int\nfunc Extract(s struct{ int }) int { return s.int }';
        pair(embedded, embedded.replace('struct{ int }', 'struct{ N }'), 'var _ = Extract(struct{ int }{})', false);
        const method = 'type Key = int\ntype Box[T any] struct{}\nfunc (b Box[Key]) Get(v int) int { return v }';
        pair(method, method.replace('v int', 'v Key'), 'var Read func(Box[string], int) int = Box[string].Get', false);
    });

    it('fix #711: names a single result without changing its type, body or receiver', () => {
        const before = 'type Box struct { n int }\nfunc (b Box) Get() int { return b.n }';
        const caller = 'var Read func(Box) int = Box.Get';
        const after = before.replace('Get() int', 'Get() (value int)');
        pair(before, after, caller, true);
        pair(before, after.replace('b Box', 'b *Box'), caller, false);
        pair(before, after.replace('value int', 'b int'), caller, false);
        pair(before, after.replace('value int', 'value string'), caller, false);
        pair(before, after.replace('return b.n', 'return nil'), caller, false);
    });

    it('fix #711: keeps shadowed result names and multiple results under review', () => {
        const before = 'func Step(v int) int { total := v + 1; return total }';
        const caller = 'var Next func(int) int = Step';
        const result = text => before.replace(') int', ') (' + text + ')');
        pair(before, result('answer int'), caller, true);
        pair(result('int'), result('answer int'), caller, true);
        for (const name of ['v', 'total', 'nil', 'len', '_']) pair(before, result(name + ' int'), caller, false);
        pair(before, result('a, b int'), caller, false);
    });

    it('requires an immediate receive at every channel use and no interface signature', () => {
        const before = 'type Pipe struct { c chan int }\nfunc (p Pipe) Read() chan int { return p.c }';
        const after = before.replace('() chan', '() <-chan');
        const caller = 'func Take(p Pipe) int { return <-p.Read() }';
        pair(before, after, caller, true);
        pair(before, before.replace('() chan', '() chan<-'), caller, false);
        pair(before, after, caller + '\nfunc Write(p Pipe) { p.Read() <- 1 }', false);
        pair(before, after, caller + '\ntype Ports interface { Read() chan int }\nvar _ Ports = Pipe{}', false);
    });

    it('keeps callbacks, shadowing and unguarded indexes under review after a variadic addition', () => {
        const before = 'func Wrap(f func() int) int { return f() }';
        const after = before.replace('int) int', 'int, opts ...int) int')
            .replace('{ return', '{ if len(opts) > 0 && opts[0] == 1 { return f() }; return');
        const caller = 'func Start(f func() int) int { return Wrap(f) }';
        pair(before, after, caller, true);
        pair(before, after, caller + '\nvar wrap func(func() int) int = Wrap', false);
        pair(before, after.replace('len(opts) > 0 && ', ''), caller, false);
        pair(before, after.replace('opts[0]', 'opts[1]'), caller, false);
        pair(before, after.replace('opts ...int', 'f ...int'), caller, false);
    });
});

describe('fix #714: only complete substitutions preserve Go outgoing calls and local results', () => {
    const { materialize, answersFor, detailOf } = require('../eval/run-check-matrix');
    function pair(before, after, ready, other, subject = 'run') {
        const source = code => 'package p\n' + code + '\n';
        const input = {
            lang: 'go',
            base: {
                'go.mod': 'module example.com/local\n\ngo 1.22\n',
                'main.go': source(before),
                ...(other && { 'consumer.go': source(other) }),
            },
            after: { 'main.go': source(after) },
        };
        const dir = materialize(input);
        try {
            const { worktree, staged } = answersFor(input, dir);
            assert.strictEqual(detailOf(worktree), detailOf(staged));
            for (const result of [worktree, staged]) {
                const item = result.changed.find(c => c.name === subject);
                assert.ok(item, detailOf(result));
                assert.strictEqual(item?.verdict === 'ready', ready, detailOf(result));
                if (!ready) assert.notStrictEqual(result.trust.status, 'READY_FOR_TOOLCHAIN');
            }
        } finally { rm(dir); }
    }

    const method = [
        'type T struct{}',
        'func (t *T) name() string { return "n" }',
        'func sink(v string) {}',
        'func (t *T) run() {',
        ' v := t.name()',
        ' sink(v)',
        '}',
    ].join('\n');
    const renamed = method.replaceAll('name', 'Name');

    it('requires a direct receiver, the same result and no unrelated edit', () => {
        pair(method, renamed, true);
        pair(method, renamed.replace('string { return "n"', 'int { return 0'), false);
        pair(method, renamed.replace('sink(v)', 'sink(22)'), false);
        const hidden = method.replace('type T struct{}', 'type T struct{}\ntype U struct{}\nfunc (u *U) name() string { return "" }')
            .replace(' v :=', ' { t := &U{}\n v :=').replace(' sink(v)', ' sink(v)\n }');
        pair(hidden, hidden.replace('t.name()', 't.Name()').replace('T) name', 'T) Name'), false);
    });

    it('fix #730: a method rename cannot change the active build', () => {
        for (const tag of ['//go:build not_foo', '// +build not_foo']) {
            const input = {
                lang: 'go',
                base: { 'go.mod': 'module example.com/rename\n\ngo 1.22\n', 'main.go': 'package p\n' + method },
                after: { 'main.go': tag + '\n\npackage p\n' + renamed },
            };
            const dir = materialize(input);
            try {
                const { worktree, staged } = answersFor(input, dir);
                assert.strictEqual(detailOf(worktree), detailOf(staged));
                assert.strictEqual(worktree.changed.find(item => item.name === 'run').verdict, 'review');
            } finally { rm(dir); }
        }
    });

    it('preserves implicit obligations, method values and promotion conflicts in another file', () => {
        const src = method.replace(' sink(v)', ' sink(v)\n consume(t)');
        pair(src, src.replaceAll('name', 'Name'), false, 'func consume(v interface{ name() string }) {}');
        pair(src.replaceAll('name', 'Error'), src.replaceAll('name', 'Label'), false, 'func consume(v error) {}');
        pair(method, renamed, false, 'var f func() string = (&T{}).name');
        pair(method, method.replaceAll('name', 'Read'), false,
            'import "io"\ntype V struct{ *T; io.Reader }\nvar _ io.Reader = V{}');
        const stale = method.replace('sink(v)', 'sink(t.name()+v)');
        pair(stale, stale.replace('T) name', 'T) Name').replace('v := t.name', 'v := t.Name'), false);
    });

    it('checks both argument and index reads of untyped string constants', () => {
        const src = [
            'const key = "x"',
            'func sink(k string, v int) error { return nil }',
            'func run(m map[string]int) {',
            ' if err := sink(key, m[key]); err != nil {',
            '  println(err)',
            ' }',
            '}',
        ].join('\n');
        pair(src, src.replaceAll('key', 'alias'), true);
        pair(src, src.replaceAll('key', 'alias').replace('"x"', '22'), false);
        const shadow = src.replace('run(', 'run(alias int, ').replace('println(err)', 'println(err,alias)');
        pair(shadow, shadow.replaceAll('key', 'alias'), false);
    });

    it('fix #746: a private rename accounts for every constant and every use', () => {
        const code = [
            'const (',
            ' oldKey = "k"',
            ' oldValue = "z"',
            ')',
            'func send(s string, t string) {}',
            'func run(m map[string]string) { send(oldKey, m[oldValue]) }',
        ].join('\n');
        const renamed = code.replaceAll('oldKey', 'newKey').replaceAll('oldValue', 'newValue');
        pair(code, renamed, true, null, 'oldKey');
        pair(code, renamed, true, null, 'oldValue');
        pair(code, renamed.replaceAll('newKey', 'new\u0301Key'), false, null, 'oldKey');
        pair(code, renamed, false, 'import newKey "time"\nvar _ newKey.Time', 'oldKey');
        pair(code, renamed, false, 'var m = map[string]int{oldKey: 3}', 'oldKey');
        pair(code, renamed.replace('m[newValue]', 'm[newKey]'), false, null, 'oldKey');
        const shadow = s => s.replace('run(m', 'run(newKey int, m');
        pair(shadow(code), shadow(renamed), false, null, 'oldKey');
    });

    it('checks delegation to a real embedded method and preserves package uses', () => {
        const src = [
            'type B struct { dirty bool }',
            'func (b *B) flush() { b.dirty = true }',
            'type W struct { B }',
            'func (w *W) run() {',
            ' w.dirty = true',
            ' println(w.dirty)',
            '}',
        ].join('\n');
        const whole = src.replace('w.dirty = true\n println(w.dirty)', 'w.B.flush()');
        pair(src, src.replace('w.dirty = true', 'w.B.flush()'), true);
        pair(src, whole, true);
        pair(src, whole.replace('w.B.flush()', 'w.B.unknown()'), false);
        pair('import "fmt"\n' + src.replace('println', 'fmt.Println'), 'import "fmt"\n' + whole, false);
        const promoted = src.replace('type W struct { B }', 'type C struct { B }\ntype W struct { C }');
        pair(promoted, promoted.replace('w.dirty = true', 'w.B.flush()'), false);
    });
});

describe('fix #724: a newly exported Go method can violate a standard signature', () => {
    const { materialize, answersFor, detailOf } = require('../eval/run-check-matrix');
    const methods = ['As', 'Is', 'Unwrap', 'GobDecode', 'GobEncode', 'MarshalJSON', 'MarshalXML',
        'UnmarshalJSON', 'UnmarshalXML', 'ReadByte', 'ReadRune', 'UnreadByte', 'UnreadRune', 'WriteByte',
        'Label'];
    function source(spelling) {
        const types = methods.map((key, i) => {
            const name = spelling(key, i);
            const receiver = '(r *Item' + i + ') ';
            return [
                'type Item' + i + ' struct{}',
                ...(['As', 'Is', 'Unwrap'].includes(key) ? ['func ' + receiver + 'Error() string { return "err" }'] : []),
                'func ' + receiver + name + '() string { return "data" }',
                'func ' + receiver + 'run' + i + '() {',
                ' value := r.' + name + '()',
                ' consume(value)',
                '}',
            ].join('\n');
        });
        return 'package p\nfunc consume(string) {}\n' + types.join('\n') + '\n';
    }

    for (const [label, old] of [
        ['capitalization change', key => key[0].toLowerCase() + key.slice(1)],
        ['unrelated spelling', (_, i) => 'local' + i],
    ]) it(label, () => {
        const input = {
            lang: 'go',
            base: { 'go.mod': 'module example.com/standard\n\ngo 1.22\n', 'main.go': source(old) },
            after: { 'main.go': source(key => key) },
        };
        const dir = materialize(input);
        try {
            const { worktree, staged } = answersFor(input, dir);
            assert.strictEqual(detailOf(worktree), detailOf(staged));
            for (const [i, key] of methods.entries()) {
                const caller = worktree.changed.find(item => item.name === 'run' + i);
                assert.strictEqual(caller?.verdict, key === 'Label' ? 'ready' : 'review', key);
            }
        } finally { rm(dir); }
    });
});

describe('fix #756: Go slice concatenation and repeated test calls', () => {
    const { materialize, answersFor, answerOf, detailOf } = require('../eval/run-check-matrix');
    function check(before, after, ready, file = 'a_test.go', version = '1.22') {
        const input = {
            lang: 'go',
            base: { 'go.mod': 'module example.com/fixture\n\ngo ' + version + '\n', [file]: before },
            after: { [file]: after },
        };
        const dir = materialize(input);
        try {
            const { worktree, staged } = answersFor(input, dir);
            assert.strictEqual(answerOf(worktree), answerOf(staged));
            assert.strictEqual(detailOf(worktree), detailOf(staged));
            assert.strictEqual(answerOf(worktree) === 'READY_FOR_TOOLCHAIN', ready, detailOf(worktree));
        } finally { rm(dir); }
    }

    it('checks the module version and every use of a possibly named Concat result', () => {
        const before = [
            'package proof', 'import (', '    "fmt"', ')',
            'type items []int', 'type other []int', 'type list struct{}',
            'func (x list) Values() items { return nil }',
            'func use(args ...int) { fmt.Print(args) }',
            'func combine(x list, src ...int) {',
            '    values := make([]int, len(src))',
            '    copy(values, src)',
            '    values = append(values, x.Values()...)',
            '    use(values...)', '}', '',
        ].join('\n');
        const after = before.replace('"fmt"', '"fmt"\n    "slices"').replace(
            'make([]int, len(src))\n    copy(values, src)\n    values = append(values, x.Values()...)',
            'slices.Concat(src, x.Values())');
        check(before, after, true, 'a.go');
        check(before, after, false, 'a.go', '1.21');
        check(before, after.replace('src, x.', 'x, x.'), false, 'a.go');
        check(before, after.replace('x.Values()', 'x.Values(1)'), false, 'a.go');
        const assign = text => text.replace('use(values...)', 'var v other = values; use(v...)');
        check(assign(before), assign(after), false, 'a.go');
        const bytes = text => text.replaceAll('[]int', '[]byte').replaceAll('...int', '...byte')
            .replace('Values() items { return nil }', 'Values() string { return "" }');
        check(bytes(before), bytes(after), false, 'a.go');
    });

    it('checks repeated subtest callbacks against a sibling in the same scope', () => {
        const start = [
            'package proof', 'import "testing"', 'type item struct{}',
            'func (x item) Set(s string) {}', 'func decide(callback func(x item)) string { return "" }',
            'func TestTable(t *testing.T) {', '',
        ].join('\n');
        const witness = [
            '    t.Run("case", func(t *testing.T) {',
            '        got := decide(func(x item) {',
            '            x.Set("a")', '            x.Set("b")', '        })',
            '        if got != "old" {', '            t.Errorf("got %q", got)', '        }', '    })', '',
        ].join('\n');
        const added = witness.replace('case', 'second').replace('            x.Set("b")\n', '')
            .replace('old', 'new').replace('got %q', 'unexpected %q');
        const compare = (s, ready) => check(start + witness + '}\n', start + witness + s + '}\n', ready);
        compare(added, true);
        compare(added.replace('x.Set("a")', 'x.Set(1)'), false);
        compare(added.replace('got != "new"', 'got != 2'), false);
        compare(added.replace('%q', '%d'), false);
        compare(added.replace('second', 'invalid\nlabel'), false);
    });

    it('requires fresh string and error results for a repeated call and an appended assertion', () => {
        const start = [
            'package proof', 'import (', '    "strings"', '    "testing"', ')',
            'type item struct{}', 'func (x item) Set(s string) {}',
            'func helper(x item, key string) (output string, err error) { return key, nil }',
            'func TestRepeated(t *testing.T) {', '    obj := item{}', '    obj.Set("first")',
            '    got, err := helper(obj, "begin")', '    if err != nil { t.Errorf("error %v", err) }',
            '    if !strings.Contains(got, "a") { t.Errorf("unexpected %q", got) }', '',
        ].join('\n');
        const added = [
            '    obj.Set("")', '    got, err = helper(obj, "begin")',
            '    if err != nil { t.Errorf("error %v", err) }',
            '    if !strings.Contains(got, "second") { t.Errorf("want %q got %q", "second", got) }', '',
        ].join('\n');
        const compare = (s, ready, prefix = start) => check(prefix + '}\n', prefix + s + '}\n', ready);
        compare(added, true);
        compare(added.replace('obj.Set("")', 'obj.Set(1)'), false);
        compare(added.replace('want %q', 'want %d'), false);
        compare(added.replace('got, err =', 'got, err :='), false);
        const shadow = s => s.replace('error %v", err', 'error %v %d", err, code');
        compare(shadow(added), false, shadow(start).replace('type item', 'var code int\ntype item')
            .replace('    if !strings', '    code := "bad"\n    _ = code\n    if !strings'));
        for (const binding of ['nil := 1', 'const nil = false']) {
            compare(added, false, start.replace('    if !strings', '    ' + binding + '\n    _ = nil\n    if !strings'));
        }
        compare(added, false, start.replace('obj.Set("first")', 'var got any\n    obj.Set("first")')
            .replace('Contains(got', 'Contains(got.(string)'));
    });
});
