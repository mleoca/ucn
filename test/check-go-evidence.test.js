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
        for (const [i, [, before, after]] of cases.entries()) {
            const file = 'p' + i + '/example.go';
            base[file] = before.replace('func run(', 'func run' + i + '(').replace(') run()', ') run' + i + '()');
            edits[file] = after.replace('func run(', 'func run' + i + '(').replace(') run()', ') run' + i + '()');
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
