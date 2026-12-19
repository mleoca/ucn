'use strict';

require('./helpers/fixture-git').useFixtureGit();
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { tmp, rm, idx } = require('./helpers');
const { execute } = require('../core/execute');
const cases = require('../eval/check-outgoing-cases');
const { READY_LOCAL_BREAKS } = require('../eval/check-scoring');
// Breaks answered READY because every new error is on a line the change
// wrote (fix #511): the matrix's list.
const LOCAL_BREAKS = new Set(READY_LOCAL_BREAKS);

function git(dir, ...args) {
    // Skip template copies and automatic maintenance only for disposable fixtures.
    if (args[0] === 'init') args.push('--template=');
    if (args[0] === 'commit') args.unshift('-c', 'maintenance.auto=false');
    return execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', ...args],
        { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function write(dir, files) {
    for (const [file, source] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), source);
    }
}
function check(dir, options = {}) {
    const result = execute(idx(dir), 'check', options);
    assert.ok(result.ok, JSON.stringify(result));
    return result.result;
}

describe('fix #654: preserving a Python receiver or an integer through a call', () => {
    function compare(declarations, before, after, settled, extra = {}) {
        const source = value => declarations + '\n\ndef caller() -> int:\n    return ' + value + '\n';
        const base = { 'app.py': source(before), ...extra };
        const dir = tmp(base);
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, { 'app.py': source(after) });
            const live = check(dir);
            git(dir, 'add', '-A');
            write(dir, base);
            const staged = check(dir, { staged: true, forceStagedSnapshot: true });
            for (const result of [live, staged]) {
                const caller = result.changed.find(item => item.name === 'caller');
                assert.ok(caller, after);
                assert.strictEqual(caller.verdict === 'ready', settled, after + ' ' + JSON.stringify(caller));
            }
        } finally { rm(dir); }
    }

    const owner = 'class Meter:\n    def read(self, n: int) -> int:\n        return n\n';
    it('checks the receiver, argument and exact keyword of a direct method call', () => {
        for (const [argumentsText, settled] of [
            ['Meter(), 3', true], ['Meter(), n=3', true], ['Meter(), value=3', false],
            ['3, 3', false], ['Meter(), "x"', false], ['Meter(1), 3', false],
        ]) compare(owner, 'Meter().read(3)', 'Meter.read(' + argumentsText + ')', settled);
        compare(owner.replace('    def read(self, ', '    @staticmethod\n    def read('),
            'Meter().read(3)', 'Meter.read(Meter(), 3)', false);
    });

    it('follows an imported, empty subclass only when it inherits the very same call', () => {
        const imports = 'from source import Meter, Gauge\n';
        for (const [member, settled] of [
            ['pass', true], ['def __init__(self, x: int): pass', false],
            ['def read(self, n: int) -> str: return str(n)', false],
        ]) {
            compare(imports, 'Meter().read(3)', 'Gauge.read(Gauge(), 3)', settled,
                { 'source.py': owner + '\nclass Gauge(Meter):\n    ' + member + '\n' });
        }
        compare(imports, 'Meter().read(3)', 'Gauge.read(Gauge(), 3)', false, {
            'source.py': owner + '\nclass Gauge(Meter): pass\n',
            'typings/source.pyi': owner + '\nclass Gauge(Meter):\n    def __init__(self, x: str): ...\n',
        });
    });

    it('tracks a constructor assignment through an alias to the exact field read', () => {
        const alias = 'class Point:\n    def __init__(self, x: int) -> None:\n        self.column = x\n\nLocation = Point\n';
        for (const [expression, settled] of [
            ['Location(2).column', true], ['Location(2).row', false], ['Location("x").column', false],
        ]) compare(alias, '2', expression, settled);
        compare(alias.replace('self.column = x', 'self.column = str(x)'), '2', 'Location(2).column', false);
    });

    it('requires the typing.NewType factory and the original integer under an unshadowed int', () => {
        const alias = 'from typing import NewType\nItem = NewType("Item", int)\n';
        compare(alias, '2', 'Item(2)', true);
        compare(alias, '2', 'Item("bad")', false);
        compare(alias, '2', 'Item(2, 2)', false);
        compare(alias, '2', 'Item(2)', false, {
            'typings/typing.pyi': 'def NewType(name: str, parent: type[int]) -> type[str]: ...\n',
        });
        compare(alias.replace('int)', 'str)'), '2', 'Item(2)', false);
        compare(alias + 'class int: pass\n', '2', 'Item(2)', false);
        compare(alias + 'def Item(x: str) -> str: return x\n', '2', 'Item(2)', false);
    });
});

describe('fix #502: outgoing calls in changed code', () => {
    for (const fixture of cases) it(fixture.id, () => {
        const dir = tmp(fixture.base);
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, fixture.after);
            const result = check(dir);
            assert.strictEqual(result.trust.status, fixture.answer, fixture.id);
            const items = result.changed.filter(item => item.name === fixture.name);
            assert.ok(items.length, JSON.stringify(result));
            if (fixture.expect === 'break' && !LOCAL_BREAKS.has(fixture.id)) assert.ok(items.some(item => item.verdict !== 'ready'), JSON.stringify(items));
            else assert.ok(items.every(item => item.verdict !== 'blocked'), JSON.stringify(items));
            git(dir, 'add', '-A');
            write(dir, fixture.base);
            const staged = check(dir, { staged: true });
            assert.deepStrictEqual(staged.changed.map(item => [item.name, item.verdict, item.reasons]),
                result.changed.map(item => [item.name, item.verdict, item.reasons]));
        } finally { rm(dir); }
    });

    it('new owner members do not capture unrelated homonyms', () => {
        const dir = tmp({ 'old.py': 'class Existing:\n    close: int = 1\n    date: str = "old"\n\ndef read():\n    return Existing.close\n' });
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, { 'fresh.py': 'class FreshRecord:\n    close: int = 5\n    date: str = "new"\n' });
            const result = check(dir);
            assert.ok(result.changed.every(item => item.verdict === 'ready'), JSON.stringify(result.changed));
        } finally { rm(dir); }
    });

    it('invalidly placed pyright setting still suppresses the call diagnostic', () => {
        const source = 'sentinel = 0  # pyright: reportCallIssue=false\n' +
            'def compute(value: int) -> int:\n    return value\n' +
            'def changed() -> int:\n    return compute()\n';
        const dir = tmp({ 'lib.py': source });
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, { 'lib.py': source.replace('return compute()', 'return compute(1, 2)') });
            const result = check(dir);
            assert.strictEqual(result.trust.status, 'REVIEW_REQUIRED', JSON.stringify(result.changed));
            const item = result.changed.find(row => row.name === 'changed');
            assert.ok(item.mismatches.length > 0);
            assert.ok(item.mismatches.every(row => row.unchecked));
            assert.deepStrictEqual(item.reasons, ['site-not-checked']);
            assert.strictEqual(item.reviewGuide.line, 5);
            assert.match(item.reviewGuide.missingEvidence, /compute/);
            git(dir, 'add', '-A');
            write(dir, { 'lib.py': source });
            const staged = check(dir, { staged: true });
            assert.deepStrictEqual(staged.changed.map(row => [row.name, row.verdict, row.reasons]),
                result.changed.map(row => [row.name, row.verdict, row.reasons]));
        } finally { rm(dir); }
    });
});

describe('fix #502: unchanged call context controls', () => {
    const controls = [
        ['ts comment', 'lib.ts',
            'function compute(value: number): number { return value; }\nfunction changed(): number {\n const value = 1;\n return compute(value);\n}\nfunction consumer(): number { return changed(); }\n',
            ' return compute(value);', ' // An ordinary explanation.\n return compute(value);'],
        ['ts blank line', 'lib.ts',
            'function compute(value: number): number { return value; }\nfunction changed(): number {\n const value = 1;\n return compute(value);\n}\nfunction consumer(): number { return changed(); }\n',
            ' return compute(value);', '\n return compute(value);'],
        ['py comment', 'lib.py',
            'def compute(value: int) -> int:\n    return value\n\ndef changed() -> int:\n    value = 1\n    return compute(value)\n\ndef consumer() -> int:\n    return changed()\n',
            '    return compute(value)', '    # An ordinary explanation.\n    return compute(value)'],
        ['py blank line', 'lib.py',
            'def compute(value: int) -> int:\n    return value\n\ndef changed() -> int:\n    value = 1\n    return compute(value)\n\ndef consumer() -> int:\n    return changed()\n',
            '    return compute(value)', '\n    return compute(value)'],
    ];
    for (const [name, file, source, from, to] of controls) it(name, () => {
        const dir = tmp({ [file]: source });
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, { [file]: source.replace(from, to) });
            const result = check(dir);
            assert.strictEqual(result.trust.status, 'READY_FOR_TOOLCHAIN', JSON.stringify(result.changed));
        } finally { rm(dir); }
    });

    it('visible checked-JS contracts do not claim argument fit', () => {
        const source = '// @ts-check\n/** @param {number} value */\nfunction compute(value) { return value; }\n' +
            'function changed() { compute(1); return 0; }\nfunction consumer() { return changed(); }\n';
        const dir = tmp({ 'lib.js': source });
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, { 'lib.js': source.replace('compute(1)', 'compute("bad")') });
            const result = check(dir);
            assert.strictEqual(result.trust.status, 'REVIEW_REQUIRED', JSON.stringify(result.changed));
        } finally { rm(dir); }
    });
});

describe('fix #506: what settles a changed call, and what is said of the rest', () => {
    // One changed function per fixture; the rows of its outgoing review.
    function rowsOf(base, after, name, options = {}) {
        const dir = tmp(base);
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, after);
            const result = check(dir, options);
            const item = result.changed.find(row => row.name === name);
            assert.ok(item, JSON.stringify(result.changed));
            return { result, item, rows: (item.outgoingReview || []).map(row => `${row.line} ${row.name}: ${row.reason}`),
                roles: (item.outgoingReview || []).map(row => row.role) };
        } finally { rm(dir); }
    }
    const LIB = 'def add(a, b):\n    return a + b\n\n\ndef scale(x, factor=2):\n    return x * factor\n\n\n' +
        'def typed(value: int) -> int:\n    return value\n\n\nasync def later(x):\n    return x\n\n\n' +
        'class Box:\n    def __init__(self, w, h):\n        self.w = w\n        self.h = h\n\n' +
        '    def grow(self, by):\n        return Box(self.w + by, self.h + by)\n';
    const APP = 'from lib import Box, add, later, scale, typed\n\n\ndef use():\n    return scale(3)\n';
    const edit = body => ({ 'app.py': APP.replace('    return scale(3)\n', body) });

    it('fix #761: separates notes from calls that need review across the diff', () => {
        const added = APP.replace('    return scale(3)', '    Box(1, 2)\n    later(3)\n    return scale(3)');
        const base = { 'lib.py': LIB, 'app.py': APP };
        const { result } = rowsOf(base, { 'app.py': added }, 'use');
        assert.deepStrictEqual(result.outgoingSites, {
            verdict: 1, notes: 1, verdictReasons: [{ reason: 'result-use-unverified', calls: 1 }],
        });
        const spread = rowsOf(base, edit('    args = (1, 2)\n    return add(*args)\n'), 'use');
        assert.match(spread.item.reviewGuide.nextStep, /spread or unpacked values/);
        assert.deepStrictEqual(spread.result.outgoingSites, {
            verdict: 1, notes: 0, verdictReasons: [{ reason: 'argument-count-not-static', calls: 1 }],
        });
    });

    it('an argument into a parameter with no written type needs no proof', () => {
        for (const body of ['    return scale(3, 5)\n', '    return scale(x=[1], factor=1)\n', '    return add(object(), None)\n']) {
            const { item } = rowsOf({ 'lib.py': LIB, 'app.py': APP }, edit(body), 'use');
            assert.strictEqual(item.verdict, 'ready', body);
            assert.strictEqual(item.outgoingReview, undefined, body);
        }
    });

    it('each unsettled call names the one thing that is not shown', () => {
        // Each edit replaces a line: what the removed text supplied to the
        // lines the change did not write is not read, so every call holds
        // the verdict (fix #511, `lines-replaced`); a name nothing binds
        // holds it wherever it is.
        const expected = [
            // A literal default types the parameter: another kind is not shown to fit.
            ['    return scale(3, "x")\n', ['5 scale: argument-compatibility-unverified']],
            ['    return typed(len("ab"))\n', ['5 typed: argument-compatibility-unverified']],
            // The value goes where its type is checked.
            ['    return add(1, 2) + scale(1)\n', ['5 add: result-use-unverified', '5 scale: result-use-unverified']],
            ['    value = typed(1)\n    return value\n', ['5 typed: result-use-unverified']],
            ['    later(1)\n    return 1\n', ['5 later: result-use-unverified']],
            // A spread is not counted.
            ['    args = (1, 2)\n    return add(*args)\n', ['6 add: argument-count-not-static']],
            // A construction is not its initializer's parameter list alone.
            ['    Box(1, 2)\n    return 1\n', ['5 Box: call-interface-unverified', '5 __init__: call-interface-unverified']],
            // Nothing binds the name.
            ['    return scalee(3)\n', ['5 scalee: unresolved-callee']],
        ];
        for (const [body, rows] of expected) {
            const found = rowsOf({ 'lib.py': LIB, 'app.py': APP }, edit(body), 'use');
            assert.deepStrictEqual(found.rows, rows, body);
            const unbound = body.includes('scalee');
            assert.deepStrictEqual(found.item.outgoingReview.map(row => [row.role, row.reach]),
                rows.map(() => ['verdict', unbound ? 'unresolved-callee' : 'lines-replaced']), body);
            assert.strictEqual(found.item.verdict, 'review', body);
            assert.deepStrictEqual(found.item.reasons, ['outgoing-call-unverified'], body);
        }
    });

    it('fix #511: a call the change inserted, whose value stays on the lines it wrote, is a note', () => {
        const insert = body => ({ 'app.py': APP.replace('    return scale(3)\n', `${body}    return scale(3)\n`) });
        const expected = [
            ['    scale(3, "x")\n', ['5 scale: argument-compatibility-unverified']],
            ['    value = typed(1)\n    print(value)\n', ['5 typed: result-use-unverified']],
            ['    Box(1, 2)\n', ['5 Box: call-interface-unverified', '5 __init__: call-interface-unverified']],
        ];
        for (const [body, rows] of expected) {
            const found = rowsOf({ 'lib.py': LIB, 'app.py': APP }, insert(body), 'use');
            assert.deepStrictEqual(found.rows, rows, body);
            assert.deepStrictEqual(found.roles, rows.map(() => 'note'), body);
            assert.strictEqual(found.item.verdict, 'ready', body);
            assert.deepStrictEqual(found.item.reasons, [], body);
        }
        // The discarded coroutine itself is a risk on the inserted line (#610).
        const discarded = rowsOf({ 'lib.py': LIB, 'app.py': APP }, insert('    later(1)\n'), 'use');
        assert.deepStrictEqual(discarded.rows, ['5 later: result-use-unverified']);
        assert.deepStrictEqual(discarded.roles, ['verdict']);
        assert.strictEqual(discarded.item.outgoingReview[0].reach, 'discarded-coroutine');
        assert.strictEqual(discarded.item.verdict, 'review');
        assert.match(discarded.item.reviewGuide.effect, /never run/);
        // A name nothing binds holds the verdict, inserted or not.
        const unbound = rowsOf({ 'lib.py': LIB, 'app.py': APP }, insert('    scalee(3)\n'), 'use');
        assert.deepStrictEqual(unbound.item.outgoingReview.map(row => [row.name, row.role, row.reach]), [['scalee', 'verdict', 'unresolved-callee']]);
        assert.strictEqual(unbound.item.verdict, 'review');
        assert.match(unbound.item.reviewGuide.nextStep, /spelling/);
    });

    it('fix #511: a call whose value reaches a line the change did not write holds the verdict', () => {
        const base = 'from lib import Box, add, later, scale, typed\n\n\ndef use():\n    value = 1\n    return value\n';
        const cases = [
            // Bound to a name an unwritten line reads.
            ['    value = 1\n    value = typed(len("a"))\n', ['6 typed: argument-compatibility-unverified'], ['read-on-unwritten-line']],
            // Stored where the function does not hold it.
            ['    value = 1\n    Box.last = typed(len("a"))\n', ['6 typed: argument-compatibility-unverified'], ['member-write']],
        ];
        for (const [body, rows, reach] of cases) {
            const found = rowsOf({ 'lib.py': LIB, 'app.py': base }, { 'app.py': base.replace('    value = 1\n', body) }, 'use');
            assert.deepStrictEqual(found.rows, rows, body);
            assert.deepStrictEqual(found.item.outgoingReview.map(row => [row.role, row.reach]), reach.map(code => ['verdict', code]), body);
            assert.strictEqual(found.item.verdict, 'review', body);
            assert.deepStrictEqual(found.item.reasons, ['outgoing-call-unverified'], body);
        }
        // A call on a line the change did not write, whose argument's
        // binding the change wrote.
        const lib = 'def typed(value: int) -> int:\n    return value\n\n\ndef use(a: str) -> int:\n    v = 1\n    return typed(v)\n';
        const unwritten = rowsOf({ 'lib.py': lib }, { 'lib.py': lib.replace('    v = 1\n', '    v = len(a)\n') }, 'use');
        assert.deepStrictEqual(unwritten.item.outgoingReview.map(row => [row.line, row.role, row.reach]), [[7, 'verdict', 'unwritten-line']]);
        assert.strictEqual(unwritten.item.verdict, 'review');
    });

    it('a bound name is never an unresolved callee', () => {
        const bodies = [
            '    return len([1])\n',
            '    raise ValueError("no")\n',
            '    scale = lambda: 1\n    return scale()\n',
            '    helper = print\n    return helper(1)\n',
            '    return [scalee(1) for scalee in (len,)]\n',
            '    for missing in (len,):\n        missing("a")\n    return 1\n',
            '    return (lambda fn: fn(1))(abs)\n',
            '    return _("text")\n',
        ];
        for (const body of bodies) {
            const { rows } = rowsOf({ 'lib.py': LIB, 'app.py': APP }, edit(body), 'use');
            assert.deepStrictEqual(rows.filter(row => row.includes('unresolved-callee')), [], body);
        }
        // A star import, a `global` declaration and a file that names the
        // builtins namespace can each supply a name the file does not write.
        const supplied = [
            [{ 'lib.py': LIB, 'app.py': 'from lib import *\n\n\ndef use():\n    return 1\n' },
                { 'app.py': 'from lib import *\n\n\ndef use():\n    return anything(1)\n' }],
            [{ 'app.py': 'def setup():\n    global helper\n    helper = len\n\n\ndef use():\n    return 1\n' },
                { 'app.py': 'def setup():\n    global helper\n    helper = len\n\n\ndef use():\n    return helper("a")\n' }],
            [{ 'boot.py': 'import builtins\n\nbuiltins.tr = str\n', 'app.py': 'def use():\n    return 1\n' },
                { 'app.py': 'def use():\n    return tr(1)\n' }],
            // Code run from text binds what it likes.
            [{ 'app.py': 'exec("def helper():\\n    return 1")\n\n\ndef use():\n    return 1\n' },
                { 'app.py': 'exec("def helper():\\n    return 1")\n\n\ndef use():\n    return helper()\n' }],
        ];
        for (const [base, after] of supplied) {
            const { rows, item } = rowsOf(base, after, 'use');
            assert.deepStrictEqual(rows, [], JSON.stringify(after));
            assert.strictEqual(item.verdict, 'ready');
        }
    });

    it('a local the function binds after the call is unresolved there', () => {
        const base = { 'app.py': 'def outer():\n    def inner():\n        return 1\n\n    return inner()\n' };
        const before = rowsOf(base, { 'app.py': 'def outer():\n    inner()\n\n    def inner():\n        return 1\n\n    return inner()\n' }, 'outer');
        assert.deepStrictEqual(before.rows, ['2 inner: unresolved-callee']);
        // A loop can run the later statement first.
        const looped = rowsOf(base, { 'app.py': 'def outer():\n    for _ in range(2):\n        if _:\n            inner()\n\n        def inner():\n            return 1\n\n    return 1\n' }, 'outer');
        assert.deepStrictEqual(looped.rows.filter(row => row.includes('unresolved-callee')), []);
    });

    it('a member through a receiver typed by its construction is checked: a wrong count is a break', () => {
        for (const body of ['    return Box(1, 2).grow()\n', '    box = Box(1, 2)\n    return box.grow()\n']) {
            const { result, item } = rowsOf({ 'lib.py': LIB, 'app.py': APP }, edit(body), 'use');
            assert.strictEqual(item.verdict, 'blocked', body);
            assert.deepStrictEqual(item.mismatches.map(row => [row.target, row.expected, row.actual]), [['grow', '1 arg(s)', 0]], body);
            // The error names the callee and the call; no line counts zero.
            const errors = result.actions.filter(action => action.severity === 'error').map(action => action.message);
            assert.strictEqual(errors.length, 1, JSON.stringify(errors));
            assert.match(errors[0], /^use: 1 call\(s\) it makes do not fit the callee: grow at app\.py:\d+:\d+ \(expected 1 arg\(s\), got 0\)$/);
            assert.ok(!result.actions.some(action => /\b0 [a-z]/.test(action.message)), JSON.stringify(result.actions));
        }
        // A receiver nothing types stays a candidate, never a break.
        // The edit replaces a line, so the call holds the verdict (fix #511).
        const { item } = rowsOf({ 'lib.py': LIB, 'app.py': 'from lib import Box\n\n\ndef use(box):\n    return 1\n' },
            { 'app.py': 'from lib import Box\n\n\ndef use(box):\n    return box.grow()\n' }, 'use');
        assert.strictEqual(item.verdict, 'review');
        assert.deepStrictEqual(item.outgoingReview.map(row => [row.name, row.role]), [['grow', 'verdict']]);
    });

    it('a function that is not a member and names its first parameter self is not counted without it', () => {
        const lib = 'def helper(self, x):\n    return x\n\n\ndef use():\n    return 1\n';
        const { item, rows, roles } = rowsOf({ 'lib.py': lib }, { 'lib.py': lib.replace('    return 1\n', '    helper(1, 2)\n    return 1\n') }, 'use');
        // A discarded call the change wrote is a note (fix #511).
        assert.strictEqual(item.verdict, 'ready');
        assert.strictEqual(item.mismatches, undefined);
        assert.deepStrictEqual(rows, ['6 helper: call-interface-unverified']);
        assert.deepStrictEqual(roles, ['note']);
    });

    it('an added declaration with a call that does not fit says which call, and nothing about object literals', () => {
        const { result, item } = rowsOf({ 'lib.py': LIB, 'app.py': APP },
            { 'app.py': APP + '\n\ndef fresh():\n    return add(1)\n' }, 'fresh');
        assert.strictEqual(item.verdict, 'blocked');
        const messages = result.actions.map(action => action.message);
        assert.ok(messages.includes('fresh: 1 call(s) it makes do not fit the callee: add at app.py:9:12 (expected 2 arg(s), got 1)'), JSON.stringify(messages));
        assert.ok(!messages.some(message => /object literal|its signature|outgoing-signature-mismatch/.test(message)), JSON.stringify(messages));
    });

    it('fix #576: identical arity errors on one line keep both call spans', () => {
        const base = 'export function add(x: number, y: number) { return x + y; }\nexport function f() { return 0; }\n';
        const after = base.replace('return 0', 'return add(1) + add(1)');
        const { item, result } = rowsOf({ 'lib.ts': base }, { 'lib.ts': after }, 'f');
        assert.strictEqual(item.signatureMismatches, 2);
        assert.deepStrictEqual(item.mismatches.map(row => row.span),
            [after.indexOf('add(1)'), after.lastIndexOf('add(1)')].map(start => ({ start, end: start + 'add(1)'.length })));
        const line = after.split('\n')[1];
        assert.deepStrictEqual(item.mismatches.map(row => row.column), [line.indexOf('add(1)'), line.lastIndexOf('add(1)')]);
        const text = require('../core/output').formatCheck(result);
        for (const row of item.mismatches) {
            assert.ok(text.includes(`↳ lib.ts:2:${row.column + 1}  `), text);
            assert.ok(text.includes(`add at lib.ts:2:${row.column + 1} (`), text);
        }
    });

    it('fix #578: nested arguments and multiline chains point to each called name', () => {
        const base = 'export function add(x, y) { return x + y; }\nexport function f() { return 0; }\n';
        const nested = base.replace('return 0', 'return add(add(1))');
        const { item } = rowsOf({ 'lib.js': base }, { 'lib.js': nested }, 'f');
        const line = nested.split('\n')[1];
        assert.deepStrictEqual(item.outgoingReview.map(row => [row.name, row.line, row.column]),
            [['add', 2, line.indexOf('add')], ['add', 2, line.lastIndexOf('add')]]);

        const before = 'class Box { with(a: number) { return this; } }\nexport function f() { return new Box(); }\n';
        const after = before.replace('new Box()', 'new Box()\n    .with(1)\n        .with(2)');
        const chain = rowsOf({ 'lib.ts': before }, { 'lib.ts': after }, 'f');
        const methods = chain.item.outgoingReview.filter(row => row.name === 'with');
        assert.deepStrictEqual(methods.map(row => [row.line, row.column]), [[3, 5], [4, 9]]);
        const text = require('../core/output').formatPublicText('check', chain.result, { all: true }, { surface: 'cli' });
        assert.ok(text.includes('lib.ts:3:6  with:') && text.includes('lib.ts:4:10  with:'), text);

        // A computed key has no identifier token. Never borrow the next
        // method's column, even when it has the same spelling.
        const computed = before.replace('new Box()', 'new Box()["with"](1).with(2)');
        const mixed = rowsOf({ 'lib.ts': before }, { 'lib.ts': computed }, 'f');
        assert.deepStrictEqual(mixed.item.outgoingReview.filter(row => row.name === 'with').map(row => row.column),
            [undefined, computed.split('\n')[1].lastIndexOf('with')]);
    });

    it('the summary counts calls, the rows stay in the result, and the text lists them only on request', () => {
        const output = require('../core/output');
        // Inserted above the kept `return`: nothing is replaced.
        const body = '    Box(1, 2)\n    value = typed(1)\n    add(*[value, 2]) + typed(len("a"))\n    return scale(3)\n';
        const { result, item } = rowsOf({ 'lib.py': LIB, 'app.py': APP }, edit(body), 'use');
        // Two rows of one construction are one call. Every one is written
        // by the change and stays on its lines: notes (fix #511), counted
        // under a READY item and left to the toolchain.
        assert.strictEqual(item.outgoingReview.length, 5);
        const construction = item.outgoingReview.filter(row => row.name === 'Box' || row.name === '__init__');
        assert.deepStrictEqual(construction.map(row => row.name), ['Box', '__init__']);
        assert.ok(construction[0].span);
        assert.deepStrictEqual(construction[0].span, construction[1].span);
        assert.strictEqual(item.verdict, 'ready');
        assert.ok(item.outgoingReview.every(row => row.role === 'note'), JSON.stringify(item.outgoingReview));
        assert.deepStrictEqual(item.outgoingCalls, { unverified: 4, reasons: [
            { reason: 'argument-compatibility-unverified', calls: 1 },
            { reason: 'argument-count-not-static', calls: 1 },
            { reason: 'call-interface-unverified', calls: 1 },
            { reason: 'result-use-unverified', calls: 1 },
        ], notes: 4 });
        const line = '4 outgoing call(s) not verified (argument-compatibility-unverified 1, argument-count-not-static 1, ' +
            'call-interface-unverified 1, result-use-unverified 1): written by this change, the toolchain decides them';
        const text = output.formatPublicText('check', result, {}, { surface: 'cli' });
        assert.ok(text.includes(`    ↳ ${line}; use --all to list each`), text);
        assert.ok(!text.includes('app.py:6:'), text);
        assert.ok(!text.includes('  ⚠ use:'), text);
        const all = output.formatPublicText('check', result, { all: true }, { surface: 'cli' });
        for (const row of item.outgoingReview) assert.ok(all.includes(`${row.file}:${row.line}:${row.column + 1}  ${row.name}: ${row.reason}  (note)`), all);
        assert.ok(output.formatPublicText('check', result, {}, { surface: 'mcp' }).includes(`${line}; use all=true to list each`));
        // A note is no reason: --strict passes the READY answer.
        const strict = rowsOf({ 'lib.py': LIB, 'app.py': APP }, edit(body), 'use', { strict: true }).result;
        assert.deepStrictEqual([strict.trust.status, strict.trust.passes], ['READY_FOR_TOOLCHAIN', true]);
        // One call that holds the verdict and one that is a note: the
        // summary counts both and the action sends the reader only to the
        // call that matters for the verdict, even if a note comes first.
        const base = 'from lib import Box, add, later, scale, typed\n\n\ndef use():\n    value = 1\n    return value\n';
        const mixed = rowsOf({ 'lib.py': LIB, 'app.py': base },
            { 'app.py': base.replace('    value = 1\n', '    value = 1\n    typed(len("b"))\n    value = typed(len("a"))\n') }, 'use');
        assert.strictEqual(mixed.item.verdict, 'review');
        assert.deepStrictEqual(mixed.item.outgoingCalls.notes, 1);
        const mixedLine = '2 outgoing call(s) not verified (argument-compatibility-unverified 2); 1 for review, 1 note';
        const mixedText = output.formatPublicText('check', mixed.result, {}, { surface: 'cli' });
        assert.ok(mixedText.includes(`    ↳ ${mixedLine}; use --all to list each`), mixedText);
        const action = 'use: review typed at app.py:7:13 (argument-compatibility-unverified, read-on-unwritten-line)';
        assert.ok(mixedText.includes(`  ⚠ ${action}`), mixedText);
        assert.ok(output.formatPublicText('check', mixed.result, {}, { surface: 'mcp' }).includes(action));
    });

    it('fix #639: orders a local conflict after a break and ahead of an unchanged call', () => {
        const output = require('../core/output');
        const source = 'package m\nfunc g(n int) int { return n }\nfunc f(a int) int {\n' +
            ' h := func(s string) {}\n _ = h\n g(a)\n return a\n}\n';
        const { result } = rowsOf({ 'lib.go': source },
            { 'lib.go': source.replace('g(a)', 'h(a)\n g()\n g(a)') }, 'f');
        assert.deepStrictEqual(result.actions.map(action => action.kind),
            ['outgoing_call_mismatch', 'body_change', 'outgoing_calls_unverified']);
        assert.match(result.actions[1].message, /compare the argument type with the local function parameter \(h at lib\.go:6:2\)/);
        assert.match(result.actions[2].message, /g at lib\.go:8:2 \(call-requirements-unverified, unwritten-line\) — check whether/);
        for (const surface of ['cli', 'mcp']) {
            const text = output.formatPublicText('check', result, { all: true }, { surface });
            assert.match(text, /lib\.go:6:2 {2}h: local-call-type-conflict/);
            assert.match(text, /lib\.go:8:2 {2}g: call-requirements-unverified {2}\(unwritten-line\)/);
            for (const action of result.actions) assert.ok(text.includes(action.message), text);
        }
    });

    it('a language with no checker of calls settles a new call that binds one declaration', () => {
        const lib = 'exports.scale = function scale(x) { return x * 2; };\n';
        const app = 'const { scale } = require("./lib");\nfunction use() {\n return 0;\n}\nexports.use = use;\n';
        const { item } = rowsOf({ 'lib.js': lib, 'app.js': app }, { 'app.js': app.replace(' return 0;', ' const n = scale(2);\n console.log(n);\n return 0;') }, 'use');
        assert.strictEqual(item.verdict, 'ready');
        assert.strictEqual(item.outgoingReview, undefined);
    });

    it('a new call where the language requires more than the binding is named as such', () => {
        const source = 'package probe\n\nfunc note(level int) {}\n\nfunc changed() int {\n return 1\n}\n';
        const { rows, roles, item } = rowsOf({ 'go.mod': 'module example.invalid/probe\n\ngo 1.20\n', 'main.go': source },
            { 'main.go': source.replace(' return 1', ' note(2)\n return 1') }, 'changed');
        assert.deepStrictEqual(rows, ['6 note: call-requirements-unverified']);
        // Discarded on a line the change wrote: a note (fix #511). Bound,
        // in a language whose statement bindings are not read, it holds.
        assert.deepStrictEqual(roles, ['note']);
        assert.strictEqual(item.verdict, 'ready');
        const bound = rowsOf({ 'go.mod': 'module example.invalid/probe\n\ngo 1.20\n', 'main.go': source.replace('func note(level int) {}', 'func note(level int) int { return level }') },
            { 'main.go': source.replace('func note(level int) {}', 'func note(level int) int { return level }').replace(' return 1', ' n := note(2)\n _ = n\n return 1') }, 'changed');
        assert.deepStrictEqual(bound.item.outgoingReview.map(row => [row.role, row.reach]), [['verdict', 'binding-facts-unread']]);
        assert.strictEqual(bound.item.verdict, 'review');
    });
});

// Native-judged under C++20; the release matrix deliberately remains C++17.
it('fix #502: compile-time argument domains are not runtime literal proofs', () => {
    const fixture = {
    "id": "outgoing-review3-cpp-consteval-literal-domain",
    "lang": "cpp",
    "base": {
        "lib.cpp": "consteval int compute(int value) { if(value != 1) throw 1; return value; }\nint changed() { return compute(1); }\nint consumer() { return changed(); }\n"
    },
    "after": {
        "lib.cpp": "consteval int compute(int value) { if(value != 1) throw 1; return value; }\nint changed() { return compute(2); }\nint consumer() { return changed(); }\n"
    },
    "expect": "break",
    "name": "changed",
    "answer": "REVIEW_REQUIRED",
    "detail": "changed:modified=review(outgoing-call-unverified)"
};
    const dir = tmp(fixture.base);
    try {
        git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
        write(dir, fixture.after);
        // fix #511: the edit replaces the line, so the call holds the
        // verdict (`lines-replaced`).
        const result = check(dir);
        assert.strictEqual(result.trust.status, 'REVIEW_REQUIRED');
        const item = result.changed.find(row => row.name === 'changed');
        assert.deepStrictEqual(item.outgoingReview.map(row => [row.role, row.reach]), [['verdict', 'lines-replaced']]);
        git(dir, 'add', '-A'); write(dir, fixture.base);
        assert.strictEqual(check(dir, { staged: true }).trust.status, 'REVIEW_REQUIRED');
    } finally { rm(dir); }
});

describe('fix #506c: what a call-shaped expression is counted against', () => {
    const shapes = require('../eval/check-call-shape-cases');
    const answers = new Map();
    // The changed symbol's item for one judged case, with its rows as text.
    function answerOf(id, transform) {
        if (!transform && answers.has(id)) return answers.get(id);
        const fixture = structuredClone(shapes.find(testCase => testCase.id === `callshape-${id}`));
        assert.ok(fixture, id);
        if (transform) {
            const [file] = Object.keys(fixture.after);
            fixture.base[file] = transform(fixture.base[file]);
            fixture.after[file] = transform(fixture.after[file]);
        }
        const dir = tmp(fixture.base);
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, fixture.after);
            const result = check(dir);
            const item = result.changed.find(row => row.name === fixture.name);
            assert.ok(item, JSON.stringify(result.changed));
            const answer = { fixture, item, status: result.trust.status,
                mismatches: (item.mismatches || []).map(row => `${row.target}: expected ${row.expected}, got ${row.actual}`),
                rows: (item.outgoingReview || []).map(row => `${row.name}: ${row.reason}`) };
            if (!transform) answers.set(id, answer);
            return answer;
        } finally { rm(dir); }
    }
    const clean = id => {
        const { item, mismatches } = answerOf(id);
        assert.notStrictEqual(item.verdict, 'blocked', id);
        assert.deepStrictEqual(mismatches, [], id);
    };
    const broken = (id, expected) => {
        const { item, mismatches } = answerOf(id);
        assert.strictEqual(item.verdict, 'blocked', id);
        assert.deepStrictEqual(mismatches, expected, id);
    };

    it('each call of a chain is counted with its own arguments', () => {
        for (const lang of ['go', 'ts', 'py', 'java', 'cs', 'cpp']) clean(`${lang}-chain-receiver-call`);
        clean('rs-builder-chain');
        clean('rs-function-path-argument-in-chain');
        // Every call of a chain needing review is a row of its own.
        // The extra alias puts this outside exact receiver identity.
        const chain = answerOf('go-chain-receiver-call', text => text.replace(
            'func (c *Command) Root() *Command', 'type Parent = Command\n\nfunc (c *Command) Root() *Parent'));
        assert.deepStrictEqual(chain.rows.filter(row => /^(Root|Traverse):/.test(row)),
            ['Root: call-interface-unverified', 'Root: call-interface-unverified', 'Traverse: call-interface-unverified']);
        broken('go-chain-receiver-call-wrong-count', ['Traverse: expected 1 arg(s), got 0']);
        broken('go-chain-inner-wrong-count', ['Root: expected 0 arg(s), got 1']);
        broken('rs-builder-chain-wrong-count', ['require_git: expected 1 arg(s), got 0']);
        broken('rs-chain-method-wrong-count', ['map: expected 1 arg(s), got 2']);
        broken('ts-chain-receiver-call-wrong-count', ['walk: expected 1 arg(s), got 0']);
        broken('py-chain-receiver-call-wrong-count', ['walk: expected 1 arg(s), got 0']);
        broken('cpp-chain-receiver-call-wrong-count', ['walk: expected 1 arg(s), got 0']);
    });

    it('fix #576: outgoing reviews distinguish calls sharing a start, even with repeated names', () => {
        const at = (fixture, row) => fixture.after[row.file].slice(row.span.start, row.span.end);
        const chain = answerOf('ts-chain-receiver-call', text => text.replace('root(): Node', 'root(): Pick<Node, "walk">'));
        assert.deepStrictEqual(chain.item.outgoingReview.map(row => at(chain.fixture, row)),
            ['node.root()', 'node.root().walk(args)']);
        assert.strictEqual(chain.item.outgoingCalls.unverified, 2);
        // The direct Box return now settles the chain. Keep both review
        // sites visible by returning a projection, as in the case above.
        const repeated = answerOf('ts-same-name-twice-in-a-chain', text =>
            text.replace('with(n: number): Box', 'with(n: number): Pick<Box, "with" | "n">'));
        const methods = repeated.item.outgoingReview.filter(row => row.name === 'with');
        assert.deepStrictEqual(methods.map(row => at(repeated.fixture, row)),
            ['new Box().with(1)', 'new Box().with(1).with(2)']);
        assert.deepStrictEqual(methods.map(row => [row.line, row.column]), [[18, 21], [18, 29]]);
        assert.strictEqual(repeated.item.outgoingCalls.unverified, 3); // includes the construction
    });

    it('two calls of one name on a line, or in one chain, are two sites', () => {
        for (const lang of ['go', 'rs', 'ts']) {
            clean(`${lang}-two-calls-of-a-name-on-a-line`);
            broken(`${lang}-two-calls-on-a-line-second-wrong-count`, ['add: expected 2 arg(s), got 1']);
        }
        clean('go-same-name-twice-in-a-chain');
        clean('ts-same-name-twice-in-a-chain');
        clean('rs-self-tuple-constructor-chain');
        broken('go-same-name-twice-in-a-chain-second-wrong-count', ['With: expected 1 arg(s), got 0']);
        broken('ts-same-name-twice-in-a-chain-second-wrong-count', ['with: expected 1 arg(s), got 0']);
    });

    it('a constructor written on a declaration header is one of its constructors', () => {
        clean('cs-record-construction');
        clean('java-record-construction');
        broken('cs-record-construction-wrong-count', ['Point: expected 2 arg(s), got 1']);
        broken('java-record-construction-wrong-count', ['Point: expected 2 arg(s), got 1']);
    });

    it('a tuple struct or tuple variant takes one value per field', () => {
        for (const id of ['rs-tuple-variant-construction', 'rs-tuple-variant-pair', 'rs-tuple-struct-construction']) clean(id);
        broken('rs-tuple-variant-two-values', ['Literal: expected 1 arg(s), got 2']);
        broken('rs-tuple-variant-pair-one-value', ['Pair: expected 2 arg(s), got 1']);
        broken('rs-tuple-struct-two-values', ['Meters: expected 1 arg(s), got 2']);
    });

    it('a type name applied to a value converts it', () => {
        for (const id of ['go-conversion-to-named-type', 'go-conversion-to-alias', 'cpp-functional-cast-to-enum']) clean(id);
        broken('go-conversion-two-values', ['byName: expected 1 arg(s), got 2']);
        broken('go-function-beside-alias-wrong-count', ['Join: expected 2 arg(s), got 1']);
        broken('cpp-functional-cast-to-enum-two-values', ['Color: expected 0-1 arg(s), got 2']);
    });

    it('a declaration with no parameter list is never counted against an empty one', () => {
        for (const id of ['cpp-functional-cast-to-alias', 'cs-delegate-construction', 'java-anonymous-interface',
            'go-function-typed-field', 'ts-function-typed-field', 'py-newtype', 'py-alias-of-class']) clean(id);
        assert.deepStrictEqual(answerOf('cpp-functional-cast-to-alias').rows, []);
        const unknown = answerOf('cpp-functional-cast-to-alias', code =>
            code.replace('typedef double Meters;', 'typedef double* Meters;'));
        assert.deepStrictEqual(unknown.rows, ['Meters: call-interface-unverified']);
    });

    it('a callee the enclosing function binds is not the project function of that name', () => {
        for (const id of ['go-local-callee-of-method-result', 'go-local-callee-from-call', 'go-local-callee-declared',
            'go-parameter-callee', 'rs-local-callee-from-call', 'py-local-callee-from-call', 'ts-local-callee-from-call',
            'cs-local-callee-from-call', 'cpp-local-callee-from-call']) {
            clean(id);
            const { fixture, rows } = answerOf(id);
            const callee = id.startsWith('go-') ? 'fn' : id.startsWith('cs-') ? 'run' : 'run';
            assert.ok(!rows.some(row => row.startsWith(`${callee}:`)), `${fixture.id} ${rows.join(' | ')}`);
        }
        broken('go-package-function-wrong-count', ['fn: expected 0 arg(s), got 2']);
    });

    it('a name a module exposes is its own function, never a member of a type it declares', () => {
        for (const lang of ['py', 'ts']) {
            clean(`${lang}-module-function-beside-namesake-methods`);
            assert.deepStrictEqual(answerOf(`${lang}-module-function-wrong-count`).mismatches.map(row => row.replace(/^isatty: /, '')),
                ['expected 1 arg(s), got 2']);
        }
        clean('rs-function-beside-namesake-methods');
        clean('go-function-beside-namesake-methods');
        broken('rs-function-beside-namesake-methods-wrong-count', ['isatty: expected 1 arg(s), got 2']);
        broken('go-function-beside-namesake-methods-wrong-count', ['isatty: expected 1 arg(s), got 2']);
    });

    it('a callable held by a typed binding is called as the type says', () => {
        for (const id of ['ts-variable-typed-callable-optional-parameter', 'ts-variable-typed-callable-call-added',
            'ts-variable-typed-callable-fewer-parameters']) clean(id);
        broken('ts-variable-typed-callable-call-wrong-count', ['toSite: expected 2-3 arg(s), got 1']);
        // The declaration no longer fits its type: the toolchain rejects the
        // changed line, and no call site is blamed for it.
        const added = answerOf('ts-variable-typed-callable-parameter-added');
        assert.strictEqual(added.item.verdict, 'review');
        assert.deepStrictEqual(added.item.reasons, ['header']);
    });

    it('the binding type is read where the project declares it, and is unknown anywhere else', () => {
        const use = "export function run(): unknown {\n    return held('a');\n}\n";
        const project = declaration => ({ 'lib.ts': `${declaration}\n${use}` });
        const verifyOf = declaration => {
            const dir = tmp(project(declaration));
            try {
                const result = execute(idx(dir), 'verify', { name: 'held' });
                assert.ok(result.ok, JSON.stringify(result));
                return [result.result.valid, result.result.mismatches, result.result.uncertain];
            } finally { rm(dir); }
        };
        // [valid, mismatches, uncertain] for the one call `held('a')`.
        const expected = [
            ['type Fn = (a: string, b?: string) => string;\nexport const held: Fn = (a, b) => a + (b ?? "");', [1, 0, 0]],
            ['type Fn = (a: string, b: string) => string;\nexport const held: Fn = (a) => a;', [0, 1, 0]],
            ['interface Fn { (a: string): string; (a: string, b: string): string }\nexport const held: Fn = (a: string, b?: string) => a + (b ?? "");', [1, 0, 0]],
            ['type Inner = (a: string, ...rest: string[]) => string;\ntype Fn = Inner;\nexport const held: Fn = (a, ...rest) => a + rest.join("");', [1, 0, 0]],
            ['type Fn<T> = (a: T, b?: T) => T;\nexport const held: Fn<string> = (a, b) => a + (b ?? "");', [1, 0, 0]],
            // A supertype, a composition or a type from outside the project: not read.
            ['interface Base { (a: string, b?: string): string }\ninterface Fn extends Base { tag?: string }\nexport const held: Fn = (a, b) => a + (b ?? "");', [0, 0, 1]],
            ['type Fn = ((a: string) => string) & { tag?: string };\nexport const held: Fn = (a: string) => a;', [0, 0, 1]],
            ['export const held: Parameters<typeof String>[0] extends never ? never : (a: string, b?: string) => string = (a, b) => a + (b ?? "");', [0, 0, 1]],
        ];
        for (const [declaration, counts] of expected) assert.deepStrictEqual(verifyOf(declaration), counts, declaration);
    });

    it('every reason of an unverified call is a code', () => {
        for (const fixture of shapes) {
            const { rows } = answerOf(fixture.id.replace(/^callshape-/, ''));
            for (const row of rows) assert.match(row, /^[^:]+: [a-z][a-z-]*$/, `${fixture.id} ${row}`);
        }
        // A call written in a macro's tokens, and a construction by literal.
        const rust = { 'lib.rs': 'pub fn helper(a: i32) -> i32 {\n    a\n}\n\npub fn run() -> i32 {\n    1\n}\n' };
        const dir = tmp(rust);
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, { 'lib.rs': `${rust['lib.rs']}\npub fn more() -> i32 {\n    assert_eq!(helper(1), 1);\n    1\n}\n` });
            const item = check(dir).changed.find(row => row.name === 'more');
            assert.deepStrictEqual((item.outgoingReview || []).map(row => `${row.name}: ${row.reason}`), ['helper: call-arguments-unread']);
            assert.deepStrictEqual(item.outgoingCalls.reasons, [{ reason: 'call-arguments-unread', calls: 1 }]);
        } finally { rm(dir); }
    });

    it('verify keeps the sentence and adds the code beside it', () => {
        const dir = tmp({ 'lib.rs': 'pub fn helper(a: i32) -> i32 {\n    a\n}\n\npub fn run() -> i32 {\n    assert_eq!(helper(1), 1);\n    1\n}\n' });
        try {
            const result = execute(idx(dir), 'verify', { name: 'helper' });
            assert.ok(result.ok, JSON.stringify(result));
            const [row] = result.result.uncertainDetails;
            assert.strictEqual(row.reason, 'Could not parse call arguments');
            assert.strictEqual(row.code, 'call-arguments-unread');
            assert.ok(!Object.keys(row).includes('code'), 'the code is not part of what verify prints');
        } finally { rm(dir); }
    });

    describe('fix #652: whole expressions with a closed local contract', () => {
        it('checks every receiver, argument and result before removing the review', () => {
            const settled = [
                ...['go', 'ts', 'py', 'java', 'cs', 'cpp'].map(lang => lang + '-chain-receiver-call'),
                ...['go', 'ts', 'py', 'rs', 'cs', 'cpp'].map(lang => lang + '-local-callee-from-call'),
                ...['go', 'ts', 'rs'].map(lang => lang + '-two-calls-of-a-name-on-a-line'),
                ...['go', 'rs'].map(lang => lang + '-function-beside-namesake-methods'),
                'go-local-callee-declared', 'java-local-lambda-beside-method',
                'java-record-construction', 'cs-record-construction',
                'rs-tuple-variant-construction', 'rs-tuple-variant-pair', 'rs-tuple-struct-construction',
            ];
            for (const id of settled) {
                const { item, status, rows } = answerOf(id);
                assert.strictEqual(status, 'READY_FOR_TOOLCHAIN', id);
                assert.strictEqual(item.verdict, 'ready', id);
                assert.deepStrictEqual(rows, [], id);
            }
        });

        const held = (id, transform) => {
            const { status, item } = answerOf(id, transform);
            assert.notStrictEqual(status, 'READY_FOR_TOOLCHAIN', id);
            assert.notStrictEqual(item.verdict, 'ready', id);
        };
        it('holds a new hop that changes access, effect, addressability or arguments', () => {
            held('ts-chain-receiver-call', s => s.replace('root(): Node', 'private root(): Node'));
            held('py-chain-receiver-call', s => s.replace('def root(', 'async def root(')
                .replace('return self.parent.root()', 'return await self.parent.root()'));
            held('java-chain-receiver-call', s => s.replace('Node root()', 'Node root() throws Exception'));
            held('cs-chain-receiver-call', s => s.replace('public Node Root()', 'private Node Root()'));
            held('cpp-chain-receiver-call', s => s.replace('int complete(Node& node', 'int complete(const Node& node')
                .replace('int walk(int args) {', 'int walk(int args) const {'));
            held('go-chain-receiver-call', s => s.replace('Root().Traverse(args)', 'Root().Traverse(1)'));
        });

        it('uses the callable returned by the factory, including its argument and return types', () => {
            held('go-local-callee-from-call', s => s.replaceAll('a int, b int', 'a int, b string')
                .replace('a + b', 'a + len(b)'));
            held('ts-local-callee-from-call', s => s.replace('b: number', 'b: string').replace('a + b', 'a + b.length'));
            held('py-local-callee-from-call', s => s.replace('Callable[[int, int], int]', 'Callable[[int, str], int]')
                .replace('b: int', 'b: str').replace('a + b', 'a + len(b)'));
            held('rs-local-callee-from-call', s => s.replace('fn(i32, i32) -> i32', 'fn(i32, i32) -> bool')
                .replace('b: i32) -> i32', 'b: i32) -> bool').replace('a + b', 'a == b'));
            held('cs-local-callee-from-call', s => s.replace('Func<int, int, int>', 'Func<int, int, bool>')
                .replace('a + b', 'a == b'));
            held('cpp-local-callee-from-call', s => s.replace('int (*adder)(int, int)', 'int (*adder)(int, int*)')
                .replace('int b) { return a + b;', 'int* b) { return a + *b;'));
            held('java-local-lambda-beside-method', s => s.replace('render() {', 'render() throws Exception {'));
        });

        it('rejects a bad argument at any depth, a non-fitting projection or an invalid guard', () => {
            for (const lang of ['go', 'rs', 'ts']) {
                held(lang + '-two-calls-of-a-name-on-a-line', s => s.replace('one(2)', 'one("x")'));
            }
            for (const lang of ['go', 'rs']) {
                held(lang + '-function-beside-namesake-methods', s => s.replace('!isatty(0)', '!isatty(false)'));
            }
            held('rs-two-calls-of-a-name-on-a-line', s => s.replace('one(2)', 'one(2147483647 + 1)'));
            held('rs-tuple-variant-pair', s => s.replace('Pair(text, 1)', 'Pair(1, text)'));
            held('rs-tuple-struct-construction', s => s.replace('Meters(1.0).0', 'Meters(1.0).1'));
            held('java-record-construction', s => s.replace('Point(1, 2).x()', 'Point(1, 2).z()'));
            held('cs-record-construction', s => s.replace('Point(1, 2).X', 'Point(1, 2).Z'));
        });
    });
});

describe('fix #506d: a changed member-assigned function is not checked against calls of a module export', () => {
    const shapes = require('../eval/check-call-shape-cases');
    const itemsOf = id => {
        const fixture = shapes.find(testCase => testCase.id === `callshape-${id}`);
        assert.ok(fixture, id);
        const dir = tmp(fixture.base);
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, fixture.after);
            const result = check(dir);
            return { status: result.trust.status, items: result.changed.filter(item => item.name === fixture.name) };
        } finally { rm(dir); }
    };

    it('namespace calls of the exported constant are not its call sites', () => {
        const { status, items } = itemsOf('ts-member-assigned-beside-namespace-export');
        assert.strictEqual(status, 'REVIEW_REQUIRED');
        assert.ok(items.length > 0);
        for (const item of items) {
            assert.notStrictEqual(item.verdict, 'blocked', JSON.stringify(item.reasons));
            assert.strictEqual(item.signatureMismatches || 0, 0);
            assert.deepStrictEqual(item.mismatches || [], []);
            assert.ok(!(item.reasons || []).includes('signature-mismatch'));
        }
    });

    it('a wrong count through the member\'s own receiver is review: its receiver is not established, and no other call is blamed', () => {
        const { status, items } = itemsOf('ts-member-assigned-own-receiver-wrong-count');
        assert.strictEqual(status, 'REVIEW_REQUIRED');
        for (const item of items) assert.deepStrictEqual(item.mismatches || [], []);
    });
});

describe('fix #609: local TypeScript calls with a concrete risk', () => {
    const edits = [
        ['shadow', 'k: string', '{ const k = (1); audit((k)); }', 'argument-type-conflict'],
        ['matchingShadow', 'k: string', '{ const k = "ok"; audit(k); }'],
        ['optional', 'k?: string', 'console.log(k); audit((k));', 'possibly-undefined-argument'],
        ['guarded', 'k?: string', 'if (k !== undefined) audit(k);'],
        ['earlyExit', 'k?: string', 'if (k === undefined) return 1; audit(k);'],
        ['initialized', 'k?: string', 'k ??= "default"; audit(k);'],
        ['reset', 'k?: string', 'if (!k) return 1; k = undefined; audit(k);', 'possibly-undefined-argument'],
        ['reassigned', 'k?: string, other?: string', 'if (k) { k = other; audit(k); }', 'possibly-undefined-argument'],
        ['restored', 'k?: string', 'k = undefined; k = "default"; audit(k);'],
        ['defaulted', 'k: string = "default"', 'audit(k);'],
        ['conditional', 'k?: string', 'k && audit(k);'],
        ['nested', 'a: string', 'count((/* result */ (a).charAt(0)));', 'argument-type-conflict'],
        ['numeric', 'a: string', 'count(a.charCodeAt(0));'],
        ['otherReceiver', 'a: { charAt(i: number): number }', 'count(a.charAt(0));'],
        ['literal', '', 'count((false));', 'argument-type-conflict'],
    ];
    const methods = [
        ['rebound', '[1].forEach(function () { this.log(); });', 'this-rebound'],
        ['arrow', '[1].forEach(() => { this.log(); });'],
        ['explicit', '[1].forEach(function (this: Picker) { this.log(); }, this);'],
    ];
    const source = changed => {
        const insert = code => changed ? '  ' + code + '\n' : '';
        return 'function audit(k: string): void {}\nfunction count(k: number): void {}\n' +
            edits.map(([name, params, code]) =>
                `export function ${name}(${params}): number {\n${insert(code)}  return 1;\n}\n`).join('') +
            'export class Picker {\n  log(): void {}\n' +
            methods.map(([name, code]) => `  ${name}(): number {\n${insert(code)}  return 1;\n  }\n`).join('') + '}\n';
    };

    for (const ext of ['ts', 'tsx']) it(ext + ': distinguish conflicts, narrowing and the receiver of a callback', () => {
        const file = 'lib.' + ext;
        const base = { [file]: source(false) };
        const dir = tmp(base);
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, { [file]: source(true) });
            const result = check(dir);
            for (const [name, risk] of [...edits.map(([name, , , risk]) => [name, risk]),
                ...methods.map(([name, , risk]) => [name, risk])]) {
                const item = result.changed.find(row => row.name === name);
                assert.strictEqual(item?.verdict, risk ? 'review' : 'ready', name + ': ' + JSON.stringify(item));
                const held = (item.outgoingReview || []).filter(row => row.role === 'verdict');
                assert.deepStrictEqual(held.map(row => row.reach), risk ? [risk] : [], name);
                assert.strictEqual(item.signatureMismatches, 0, name);
            }
            git(dir, 'add', '-A');
            write(dir, base);
            assert.deepStrictEqual(check(dir, { staged: true }).changed, result.changed);
        } finally { rm(dir); }
    });
});

function assertWrittenArguments(edits, helpers = '') {
    const source = changed => 'function audit(k: string): void {}\n' + helpers +
        edits.map(([name, param, code]) => `export function ${name}(flag: boolean, ${param}): number {\n` +
            (changed ? `  ${code}\n` : '') + '  return 1;\n}\n').join('');

    for (const ext of ['ts', 'tsx']) it(ext + ': review only the conflicting or possibly absent arguments', () => {
        const file = 'lib.' + ext;
        const base = { [file]: source(false) };
        const dir = tmp(base);
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, { [file]: source(true) });
            const result = check(dir);
            assert.deepStrictEqual(result.changed.map(item => [
                item.name, item.verdict, (item.outgoingReview || []).filter(r => r.role === 'verdict').map(r => r.reach),
            ]), edits.map(([name, , , risk]) => [name, risk ? 'review' : 'ready', risk ? [risk] : []]));
            git(dir, 'add', '-A');
            write(dir, base);
            assert.deepStrictEqual(check(dir, { staged: true }).changed, result.changed);
        } finally { rm(dir); }
    });
}

describe('fix #615: TypeScript written arguments follow local bindings and conditional writes', () => {
    const absent = 'possibly-undefined-argument';
    const wrong = 'argument-type-conflict';
    const edits = [
        ['reset', 'k?: string', 'if (!k) return 1; if (flag) k = undefined; audit(k);', absent],
        ['nestedReset', 'k?: string', 'if (k !== undefined) { if (flag) { k = undefined; } audit(k); }', absent],
        ['logicalReset', 'k?: string', 'if (!k) return 1; flag && (k = undefined); audit(k);', absent],
        ['switchReset', 'k?: string', 'if (!k) return 1; switch (flag) { case true: k = undefined; } audit(k);', absent],
        ['keep', 'k?: string', 'if (k !== undefined) { if (flag) { k = "v"; } audit(k); }'],
        ['shadowWrite', 'k?: string', 'if (!k) return 1; if (flag) { let k: string | undefined; k = undefined; } audit(k);'],
        ['initialized', 'k?: string', 'if (!k) k = "v"; audit(k);'],
        ['conjunction', 'k?: string', 'if (flag && k !== undefined) audit(k);'],
        ['disjunction', 'k?: string', 'if (flag || k !== undefined) audit(k);', absent],
        ['guard', 'k?: string', 'if (!k || flag) return 1; audit(k);'],
        ['weakGuard', 'k?: string', 'if (!k && flag) return 1; audit(k);', absent],
        ['union', 'k: string | undefined', 'audit(k);', absent],
        ['guardedUnion', 'k: undefined | string', 'if (k === "v") audit(k);'],
        ['chain', 'k?: string', 'audit(k?.trim());', absent],
        ['guardedChain', 'k?: string', 'if (k) audit(k?.trim());'],
        ['local', 'k: string', '{ const k: number = 1; audit(k); }', wrong],
        ['matchingLocal', 'k: number', '{ const k: string = "v"; audit(k); }'],
        ['caseLocal', 'k: string', 'switch (flag) { case true: const k = 1; audit(k); break; }', wrong],
        ['caseOnly', 'n: string', 'switch (flag) { case true: const k = 1; audit(k); break; }', wrong],
        ['caseMatch', 'k: number', 'switch (flag) { case true: const k = "v"; audit(k); break; }'],
        ['defaultLocal', 'k: string', 'switch (flag) { default: const k: number = 1; audit(k); }', wrong],
    ];
    assertWrittenArguments(edits);
});

describe('fix #620: TypeScript written literals, optional receivers and local resets', () => {
    const absent = 'possibly-undefined-argument';
    const wrong = 'argument-type-conflict';
    const receiver = 'possibly-undefined-receiver';
    const param = 'v: string, k?: string';
    assertWrittenArguments([
        ['missing', param, 'audit(undefined);', absent],
        ['explicitNull', param, 'audit(null);', wrong],
        ['optional', param, 'accept(undefined);'],
        ['defaulted', param, 'fallback(undefined);'],
        ['negative', param, 'audit(-1);', wrong],
        ['positive', param, 'const n = +(1); audit(n);', wrong],
        ['numeric', param, 'count(-1);'],
        ['unsafe', param, 'audit(k.trim());', receiver],
        ['unsafeAt', param, 'audit(k.at(0));', receiver],
        ['safe', param, 'if (k) audit(k.trim());'],
        ['property', param, 'if (k?.length) audit(k);'],
        ['method', param, 'if (!k?.trim()) return 1; audit(k);'],
        ['weak', param, 'if (k?.length !== 0) audit(k);', absent],
        ['block', param, 'if (!k) return 1; { k = undefined; } audit(k);', absent],
        ['parens', param, 'if (k) { (k) = undefined; audit(k); }', absent],
        ['initializer', param, 'if (!k) return 1; const other = (k = undefined); audit(k);', absent],
        ['sequence', param, 'if (!k) return 1; (k = undefined, audit(k));', absent],
        ['pattern', param, 'if (!k) return 1; [k] = [undefined]; audit(k);', absent],
        ['exit', param, 'if (!k) return 1; if (flag) { k = undefined; return 1; } audit(k);'],
        ['normalized', param, 'if (!k) return 1; k = k.trim(); audit(k);'],
        ['normalizedOptional', param, 'k = k?.trim(); audit(k);', absent],
        ['forwarded', param, 'if (!k) k = v; audit(k);'],
        ['both', param, 'if (flag) k = "v"; else k = "w"; audit(k);'],
        ['assigned', param, 'if ((k = "v")) audit(k);'],
    ], 'function count(n: number): void {}\nfunction accept(v?: string): void {}\nfunction fallback(k: string = ""): void {}\n');
});

describe('fix #627: TypeScript nullish constants and shadowed undefined guards', () => {
    const absent = 'possibly-undefined-argument';
    const wrong = 'argument-type-conflict';
    const param = 'k?: string';
    const shadow = 'undefined: string, k?: string';
    assertWrittenArguments([
        ['missingConst', param, 'const foo = (undefined); audit(foo);', absent],
        ['nullConst', param, 'const foo = null; audit(foo);', wrong],
        ['missingShadow', param, 'if (k) { const k = undefined; audit(k); }', absent],
        ['nullShadow', param, 'if (k) { const k = null; audit(k); }', wrong],
        ['localValue', param, 'const undefined = "v"; const foo = undefined; audit(foo);'],
        ['localGuard', param, 'const undefined = "v"; if (k !== undefined) audit(k);', absent],
        ['paramGuard', shadow, 'if (undefined !== k) audit(k);', absent],
        ['exitGuard', shadow, 'if (k === undefined) return 1; audit(k);', absent],
        ['shadowValue', shadow, 'const foo = undefined; audit(foo);'],
        ['realGuard', param, 'if (undefined !== k) audit(k);'],
        ['realExitGuard', param, 'if (k === undefined) return 1; audit(k);'],
        ['optionalRead', param, 'if (k?.trim() !== undefined) audit(k);'],
        ['optionalShadow', shadow, 'if (k?.trim() !== undefined) audit(k);', absent],
        ['reset', param, 'if (!k) return 1; k = undefined; audit(k);', absent],
        ['conditionalReset', param, 'k = flag ? "v" : undefined; audit(k);', absent],
    ]);
});

describe('fix #629: defined defaults are initial evidence for primitive unions', () => {
    const absent = 'possibly-undefined-argument';
    const missing = 'k: string | undefined = undefined';
    const initial = 'k: undefined | string = "ok"';
    const conditional = 'k: string | undefined = flag ? "ok" : undefined';
    assertWrittenArguments([
        ['absentDefault', missing, 'audit(k);', absent],
        ['checkedDefault', missing, 'if (k !== undefined) audit(k);'],
        ['assignedDefault', missing, 'k ??= "ok"; audit(k);'],
        ['safeDefault', initial, 'audit(k);'],
        ['lostDefault', initial, 'k = undefined; audit(k);', absent],
        ['conditionalReset', initial, 'if (flag) k = undefined; audit(k);', absent],
        ['afterReset', initial, 'if (flag) k = undefined; if (k) audit(k);'],
        ['maybeDefault', conditional, 'audit(k);', absent],
        ['checkedMaybe', conditional, 'if (k) audit(k);'],
        ['bothDefined', 'k: string | undefined = flag ? "a" : "b"', 'audit(k);'],
        ['missingLiteral', initial, 'const v: string | undefined = undefined; audit(v);', absent],
        ['guardedTrim', missing, 'if (k) { k = k.trim(); audit(k); }'],
        ['guardedCase', 'k: undefined | string', 'if (!k) return 1; k = k.toLowerCase(); audit(k);'],
        ['unguardedTrim', missing, 'k = k?.trim(); audit(k);', absent],
        ['optionalResult', initial, 'k = k.at(0); audit(k);', absent],
        ['validLiteral', initial, 'const v: undefined | string = "ok"; audit(v);'],
    ]);
});

describe('fix #636: Go calls through local function values', () => {
    const header = 'package m\nfunc g(n int) int { return n }\nfunc h(n int) int { return n }\n';
    const local = 'h := func(s string) {}; _ = h';
    const cases = [
        ['forwarded', 'a int', local, 'h(a)', true],
        ['declared', 'a int', 'var h func(int); _ = h', 'h("text")', true],
        ['grouped', 'a int', 'var h = func(x, y string) {}; _ = h', 'h("ok", /* next */ a)', true],
        ['parameter', 'a int, h func(string)', '', 'h(3)', true],
        ['boolean', 'a int, h func(int)', '', 'h(false)', true],
        ['nested', 'a int', '{ ' + local, 'h(a)', true, '}'],
        ['compatible', 'a int', local, 'h("ok")'],
        ['variadic', 'a int, h func(string, ...int)', '', 'h("ok", a, 2)'],
        ['spread', 'a int, h func(...int)', '', 'h([]int{a}...)'],
        ['runeValue', 'a int, h func(rune)', '', "h('x')"],
        ['shadowArgument', 'a int', local + '; { a := "ok"; _ = a', 'h(a)', false, '}'],
        ['shadowFunction', 'a int', local + '; { h := func(int) {}; _ = h', 'h(a)', false, '}'],
        ['shadowBool', 'a int, h func(int)', 'false := 1; _ = false', 'h(false)'],
        ['shadowType', 'a int', 'type string = int; ' + local, 'h(a)'],
        ['branch', 'a int', local + '; if a := "ok"; a != "" {', 'h(a)', false, '}'],
    ];

    function exercise(rows, extra = {}, reason = 'local-call-type-conflict') {
        const source = changed => header + rows.map(([name, parameters, body, replacement, , end = '']) =>
            `func ${name}(${parameters}) int {\n ${body}\n ${changed ? replacement : 'g(1)'}\n ${end}\n return a\n}\n`).join('');
        const base = { 'lib.go': source(false), ...extra };
        const dir = tmp(base);
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, { 'lib.go': source(true) });
            const worktree = check(dir);
            for (const [name, , , , conflict] of rows) {
                const item = worktree.changed.find(entry => entry.name === name);
                assert.ok(item, name);
                assert.deepStrictEqual(item.reasons, conflict ? [reason] : [], name);
                assert.strictEqual(item.verdict, conflict ? 'review' : 'ready', name);
                if (conflict) {
                    const line = source(true).split('\n').findIndex(s => s.startsWith('func ' + name + '(')) + 3;
                    assert.deepStrictEqual(item.bodyReview, [{ name: 'h', line, column: 1, reason }], name);
                }
            }
            git(dir, 'add', '-A');
            write(dir, base);
            const summary = result => result.changed.map(item => [item.name, item.verdict, item.reasons, item.bodyReview]);
            assert.deepStrictEqual(summary(check(dir, { staged: true })), summary(worktree));
        } finally { rm(dir); }
    }

    it('reviews disjoint builtin families and respects lexical shadows', () => exercise(cases));
    it('does not assume a predeclared type when a sibling defines an alias', () => {
        exercise([['alias', 'a int', local, 'h(a)']], { 'alias.go': 'package m\ntype string = int\n' });
    });

    it('fix #642: compares direct local literals and explicitly typed constants', () => {
        const callback = 'a int, h func(string)';
        exercise([
            ['shortNumber', callback, 'x := 1; _ = x', 'h(x)', true],
            ['varNumber', callback, 'var x = 1; _ = x', 'h(x)', true],
            ['typedConstant', callback, 'const x int = 1', 'h(x)', true],
            ['negative', callback, '', 'h(-1)', true],
            ['signedNumber', callback, 'x := -(+1); _ = x', 'h((x))', true],
            ['literalString', 'a int, h func(int)', 'const x = "text"', 'h(x)', true],
            ['boolLocal', callback, 'var x = false; _ = x', 'h(x)', true],
            ['localString', callback, 'x := ("ok"); _ = x', 'h(x)'],
            ['shadowConstant', callback, 'type int = string; const x int = "ok"', 'h(x)'],
            ['shadowLiteral', callback, 'false := "ok"; x := false; _ = x', 'h(x)'],
            ['innerValue', callback, 'x := 1; _ = x; { x := "ok"; _ = x', 'h(x)', false, '}'],
            ['copyBeforeShadow', callback, 'x := "ok"; y := x; _ = y; { x := 1; _ = x', 'h(y)', false, '}'],
        ]);
    });

    it('fix #642: counts fixed callback slots unless a single call could supply multiple results', () => {
        const pair = 'a int, h func(int, int), values func() (int, int)';
        exercise([
            ['tooFew', 'a int', local, 'h()', true],
            ['tooMany', 'a int, h func()', '', 'h(a)', true],
            ['missingGrouped', 'a int, h func(x, y int)', '', 'h(a)', true],
            ['extraGrouped', 'a int, h func(x, y int)', '', 'h(1, a, 3)', true],
            ['exactGrouped', 'a int, h func(x, y int)', '', 'h(a, /* second */ 1)'],
            ['multipleValues', pair, '', 'h(values())'],
            ['parenthesizedValues', pair, '', 'h(((values())))'],
            ['variadicValues', 'a int, h func(...int)', '', 'h([]int{a, 2}...)'],
            ['nestedSlotCount', 'a int, h func(int, int)', '{ h := func() {}; _ = h', 'h()', false, '}'],
        ], {}, 'local-call-arity-conflict');
    });

    it('fix #642: skips spread syntax and ambiguous generic conversions before counting', () => {
        const { getParser } = require('../languages');
        const { localCallRisks } = require('../core/go-local-call');
        const source = 'package m\nfunc changed(h func(int, int), args []int) { h(args...); h((pair[int](1))); h(1) }';
        const body = getParser('go').parse(source).rootNode.lastNamedChild.childForFieldName('body');
        const calls = body.descendantsOfType('call_expression').map(node => ({
            node, start: node.startIndex, bare: { name: node.childForFieldName('function').text },
        }));
        localCallRisks(body, calls);
        assert.deepStrictEqual(calls.map(call => call.localRisk?.reason), [undefined, undefined, 'local-call-arity-conflict']);
        assert.deepStrictEqual(calls[2].localRisk.typeNames, []);
        assert.deepStrictEqual(Object.keys(calls[2].localRisk), ['name', 'reason']);
    });
});

describe('fix #680: Go sole arguments forward local function results', () => {
    it('counts declared results at the lexical call site in the worktree and staged snapshot', () => {
        const pair = 'next := func() (int, int) { return 1, 2 }';
        const rows = [
            ['edited', 'next := func() (int, int) { return 2, 3 }', 'next()'],
            ['grouped', 'var next = func() (x, y int) { return 2, 3 }', '/* pair */ ((next()))'],
            ['typed', 'var next func() (int, int) = func() (int, int) { return 2, 3 }', 'next()'],
            ['immediate', '', 'func() (int, int) { return 2, 3 }()'],
            ['triple', 'next := func() (a, b int, c bool) { return 1, 2, true }', 'next()', 3],
            ['single', 'next := func() int { return 1 }', 'next()', 1],
            ['shadow', pair + '; _ = next; { next := func() int { return 1 }', 'next()', 1, '}'],
            ['ordinary', 'next := 1', 'next', 1],
            ['mixed', pair, '1, next(), 2', 3],
        ];
        const source = changed => 'package m\nfunc add(a, b int) int { return a + b }\n' +
            rows.map(([name, decl, args, , end = '']) =>
                `func ${name}() int {\n ${changed ? decl : pair}\n return add(${changed ? args : 'next()'})\n${changed ? end : ''}}\n`).join('');
        const base = { 'lib.go': source(false) };
        const dir = tmp(base);
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, { 'lib.go': source(true) });
            const live = check(dir);
            git(dir, 'add', '-A');
            write(dir, base);
            const staged = check(dir, { staged: true, forceStagedSnapshot: true });
            for (const result of [live, staged]) {
                for (const [name, , , count] of rows) {
                    const item = result.changed.find(entry => entry.name === name);
                    assert.ok(item, name);
                    assert.strictEqual(item.verdict === 'blocked', !!count, name);
                    assert.deepStrictEqual((item.mismatches || []).map(m => [m.target, m.actual]),
                        count ? [['add', count]] : [], name);
                }
            }
        } finally { rm(dir); }
    });
});

describe('fix #645: grouped names still call the local binding', () => {
    const { callableContract, classifyChange, parseRevision } = require('../core/change-kinds');
    const samples = {
        javascript: 'function f() { const h = a; ((h))(1); }',
        typescript: 'function f() { const h = a; ((h))(1); }',
        tsx: 'function f() { const h = a; ((h))(1); }',
        python: 'def f():\n    h = a\n    ((h))(1)\n',
        go: 'package m\nfunc f() { h := a; ((h))(1) }\n',
        rust: 'fn f() { let h = a; ((h))(1); }',
        c: 'void f() { int (*h)(int) = a; ((h))(1); }',
        cpp: 'void f() { auto h = a; ((h))(1); }',
        csharp: 'class A { void F() { Action<int> h = a; ((h))(1); } }',
    };
    for (const [language, code] of Object.entries(samples)) {
        it(language + ': locates the wrapped identifier and retains its declaration', () => {
            const contract = source => callableContract(parseRevision(source, language), language,
                { startLine: language === 'go' ? 2 : 1, endLine: source.split('\n').length });
            const before = contract(code);
            const after = contract(code.replace('= a', '= b'));
            const sites = classifyChange(before, after, language).shadowedCalls;
            const lines = code.split('\n');
            const line = lines.findIndex(text => text.includes('((h))'));
            assert.deepStrictEqual(sites, [{ name: 'h', line: line + 1, column: lines[line].indexOf('((h))') + 2 }]);
            assert.deepStrictEqual(classifyChange(before, before, language).shadowedCalls, []);
        });
    }

    it('never promotes a member or sequence to the same-named local', () => {
        for (const callee of ['(obj.h)', '(other, h)', '(cond ? h : other)']) {
            const source = samples.javascript.replace('((h))', callee);
            const contract = callableContract(parseRevision(source, 'javascript'), 'javascript', { startLine: 1, endLine: 1 });
            assert.strictEqual(contract.outgoingCalls.length, 1);
            assert.strictEqual(contract.outgoingCalls[0].bare, undefined);
        }
    });
});

describe('fix #661: direct calls to scalar parameters', () => {
    const cases = [
        ['lib.go', 'package sample\nfunc test(f, g bool) int {\nreturn 1\n}\n'],
        ['lib.rs', 'pub fn test(f: bool) -> i32 {\nreturn 1;\n}\n'],
        ['lib.ts', 'export function test(f: number): number {\nreturn 1;\n}\n'],
        ['lib.tsx', 'export function test(f: string): number {\nreturn 1;\n}\n'],
        ['lib.py', 'def test(f: int) -> int:\n    return 1\n'],
        ['lib.cs', 'public class Demo { public static int test(int f) {\nreturn 1;\n}}\n'],
        ['lib.cpp', 'int test(int f) {\nreturn 1;\n}\n'],
        ['lib.c', 'int test(int f) {\nreturn 1;\n}\n'],
        // A Java method call is resolved separately from a local variable.
        ['Lib.java', 'class Lib { static int f() { return 2; } static int test(int f) {\nreturn 1;\n}}\n', false],
        ['lib.js', 'export function test(f) {\nreturn 1;\n}\n', false],
        ['lib.go', 'package sample\nfunc test(f func() int) int {\nreturn 1\n}\n', false],
        ['lib.rs', 'pub fn test(f: bool) -> i32 {\nlet f = || 2;\nreturn 1;\n}\n', false],
        ['lib.cpp', 'int test(int (*f)()) {\nreturn 1;\n}\n', false],
        ['lib.ts', 'export function test(f?: boolean): number { return 1; }', true, 'return f!()'],
        ['lib.py', 'def test(f: bool = True) -> int:\n    return 1\n'],
        ['lib.cpp', 'int test(int f = 1) { return 1; }'],
        ['lib.go', 'package sample\nfunc test(f bool) bool { return f }', false,
            'for _, f := range []func() bool{} { return f() }; return f', 'return f'],
        ['lib.go', 'package sample\nfunc test(f bool) bool { return f }', true,
            'for _, f := range f() { return f() }; return f', 'return f'],
        ['lib.go', 'package sample\nfunc test(f bool) bool { return f }', false,
            'var ch chan func() bool; select { case f := <- ch: return f(); default: return f }', 'return f'],
        ['lib.rs', 'pub fn test(f: bool) -> bool { f }', false,
            '{ if let Some(f) = Some(||true) { f() } else { false } }', '{ f }'],
        ['lib.rs', 'pub fn test(f: bool) -> bool { f }', false,
            '{ match Some(||true) { Some(f) => f(), None => false } }', '{ f }'],
        ['lib.rs', 'pub fn test(f: bool) -> bool { match true { _ if f => f, _ => false } }',
            true, '=> f(),', '=> f,'],
        ['lib.rs', 'pub fn test(f: bool) -> bool { f }',
            false, '{ for f in [||true] { return f(); } f }', '{ f }'],
        ['lib.py', 'def test(f: int) -> int:\n    return 1\n', false, 'if callable(f): return f()\n    return 1'],
    ];
    for (const [i, [file, source, conflict = true, replacement = 'return f()', original = 'return 1']] of cases.entries()) {
        it(file + ' case ' + (i + 1), () => {
            const dir = tmp({ [file]: source });
            try {
                git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
                write(dir, { [file]: source.replace(original, replacement) });
                const live = check(dir);
                git(dir, 'add', '-A');
                write(dir, { [file]: source });
                const staged = check(dir, { staged: true, forceStagedSnapshot: true });
                for (const result of [live, staged]) {
                    const item = result.changed.find(row => row.name === 'test');
                    assert.strictEqual(item.reasons.includes('non-callable-parameter'), conflict, JSON.stringify(item));
                    if (conflict) {
                        assert.notStrictEqual(item.verdict, 'ready');
                        assert.strictEqual(item.bodyReview.find(site => site.reason === 'non-callable-parameter').name, 'f');
                    }
                }
            } finally { rm(dir); }
        });
    }
});

describe('fix #666: scalar parameter calls in entirely new declarations', () => {
    for (const [file, added] of [
        ['lib.ts', 'export function read(f: boolean): number { return f(); }'],
        ['lib.tsx', 'export function read(f: number): number { return f(); }'],
        ['lib.rs', 'pub fn read(f: bool) -> i32 { f() }'],
        ['lib.go', 'func read(f bool) int { return f() }'],
        ['lib.cpp', 'int read(int f) { return f(); }'],
        ['lib.c', 'int read(int f) { return f(); }'],
        ['lib.cs', 'public class Reader { public static int read(int f) { return f(); } }'],
        ['lib.py', 'def read(f: bool) -> int:\n    return f()'],
    ]) it(file, () => {
        const base = file.endsWith('.go') ? 'package sample\n' : '\n';
        const dir = tmp({ [file]: base });
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, { [file]: base + added + '\n' });
            const live = check(dir);
            git(dir, 'add', '-A');
            write(dir, { [file]: base });
            for (const result of [live, check(dir, { staged: true, forceStagedSnapshot: true })]) {
                const item = result.changed.find(c => c.name === 'read');
                assert.strictEqual(item.kind, 'added');
                assert.strictEqual(item.verdict, 'review');
                assert.ok(item.reasons.includes('non-callable-parameter'));
            }
        } finally { rm(dir); }
    });
});

describe('fix #667: the arity of a locally declared closure belongs to its binding', () => {
    const examples = [
        ['lib.rs', 'pub fn total() -> i32 {\n    let fee = |n: i32| n * 2;\n    fee(3)\n}'],
        ['lib.py', 'def total() -> int:\n    fee = lambda n: n * 2\n    return fee(3)'],
        ['lib.cpp', 'int total() {\n    auto fee = [](int n) { return n * 2; };\n    return fee(3);\n}'],
        ['lib.cs', 'class M { static int total() {\n    var fee = (int n) => n * 2;\n    return fee(3);\n}}'],
        ['lib.ts', 'export function total(): number {\n    const fee = (n: number) => n * 2;\n    return fee(3);\n}'],
        ['lib.go', 'package fees\nfunc total() int {\n    fee := func(n int) int { return n * 2 };\n    return fee(3)\n}'],
    ];

    // Give each callable a separate name and file. Check each group with
    // one Git diff and the staged snapshot against a reverted worktree.
    function assertCalls(rows, conflict) {
        const base = {}, after = {};
        const names = rows.map(([file, source, edit], index) => {
            const name = 'total' + index;
            const key = index + '/' + file;
            const code = text => text.replace('total', name).replace('class M ', 'class M' + index + ' ') + '\n';
            base[key] = code(source);
            after[key] = code(edit);
            return name;
        });
        const dir = tmp(base);
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, after);
            const live = check(dir);
            git(dir, 'add', '-A');
            write(dir, base);
            for (const result of [live, check(dir, { staged: true, forceStagedSnapshot: true })]) {
                for (const name of names) {
                    const item = result.changed.find(c => c.name === name);
                    assert.ok(item, name);
                    const reports = item.bodyReview || [];
                    assert.strictEqual(reports.some(r => r.name === 'fee' && r.reason === 'local-call-arity-conflict'),
                        conflict, JSON.stringify(item));
                    if (conflict) assert.notStrictEqual(item.verdict, 'ready');
                }
                if (conflict) assert.notStrictEqual(result.trust.status, 'READY_FOR_TOOLCHAIN');
            }
        } finally { rm(dir); }
    }

    it('checks calls to local closures in six languages', () => {
        const calls = args => examples.map(([file, source]) => [file, source, source.replace('fee(3)', args)]);
        const reads = examples[1][1].replace('return', 'print(fee(1))\n    return');
        assertCalls([...calls('fee(3, 5)'), ['lib.py', reads, reads.replace('fee(3)', 'fee(3, 5)')]], true);
        assertCalls(calls('fee(5)'), false);
    });

    it('checks new functions with a local closure and no parameters', () => {
        assertCalls(examples.slice(0, 4).map(([file, source]) => [file, '', source.replace('fee(3)', 'fee()')]), true);
    });

    it('leaves default, variadic and spread arity open', () => {
        const rows = [
            ['lib.py', 'def total():\n    fee = lambda n, more=0: n + more\n    return fee(3)'],
            ['lib.ts', 'function total() {\n    const fee = (...args: number[]) => args.length;\n    return fee(3);\n}'],
            ['lib.cpp', 'int total() {\n    auto fee = [](int n, int more = 0) { return n + more; };\n    return fee(3);\n}'],
        ].map(([file, source]) => [file, source, source.replace('fee(3)', 'fee(3, 5)')]);
        const tuple = 'def total():\n    fee = lambda x, y: x + y\n    return fee(1, 2)';
        rows.push(['lib.py', tuple, tuple.replace('1, 2', '*(1, 2)')]);
        assertCalls(rows, false);
    });

    it('does not count comments, conditional arguments or generator children as arguments', () => {
        const rows = [
            ['lib.rs', 'fn total() -> i32 {\n    let fee = |_| 2;\n    fee(3)\n}', 'fee(5)'],
            ['lib.rs', examples[0][1], 'fee(/* changed */ 5)'],
            ['lib.rs', examples[0][1], 'fee(5, #[cfg(any())] 1)'],
        ].map(([file, source, call]) => [file, source, source.replace('fee(3)', call)]);
        const gen = 'def total():\n    fee = lambda n: sum(n)\n    return fee([3])';
        rows.push(['lib.py', gen, gen.replace('fee([3])', 'fee(i for i in [3])')]);
        const empty = 'int total() {\n    auto fee = [](void) { return 1; };\n    return fee();\n}';
        rows.push(['lib.cpp', empty, empty.replace('fee()', 'fee( ) + 1')]);
        assertCalls(rows, false);
    });

    it('respects conditional and destructured rebinding', () => {
        const rs = examples[0][1].replace('fee(3)', 'let (fee, _) = (|a: i32, b: i32| a+b, 1);\n    fee(3, 5)');
        const conditional = examples[0][1].replace('fee(3)', '#[cfg(any())] let fee = |a:i32,b:i32| a+b;\n    fee(3)');
        const nested = examples[4][1].replace('return fee(3);',
            '{ const { fee } = { fee: (x: number, y: number) => x + y }; return fee(3, 5); }');
        const rows = [
            ['lib.rs', rs, rs.replace('3, 5', '4, 5')],
            ['lib.rs', conditional, conditional.replace('fee(3)', 'fee(5)')],
            ['lib.ts', nested, nested.replace('3, 5', '4, 5')],
        ];
        for (const body of [
            'for fee in [lambda x,y: x+y]:\n        return fee(3, 5)',
            'if flag:\n        fee = lambda x,y: x+y\n        return fee(1, 2)\n    return fee(3)',
            'return (fee := lambda x,y: x+y) and fee(3, 5)',
            'fee, a = (lambda x,y: x+y), 5\n    return fee(3, 5)',
        ]) {
            const py = 'def total(flag):\n    fee = lambda n: n*2\n    ' + body;
            rows.push(['lib.py', py, py.replace('fee(3', 'fee(4')]);
        }
        assertCalls(rows, false);
    });
});

describe('fix #668: Go format checks across repeated operands and fixed string sums', () => {
    const header = 'package m\nimport "fmt"\nfunc keep(s string, rest []any) {}\n';
    const show = (name, args) => [
        'func ' + name + '(s string, n int, rest ...any) string {', '  keep(s, rest)',
        '  return fmt.Sprintf(' + args + ')', '}', '',
    ].join('\n');

    const examples = [
        ['repeat', '`%-8[1]s %[2]d`, s, n', '`%-8[1]s %% %[2]d %-8[1]s`, s, n', 'ready'],
        ['wording', '`old %s` + ("\\n" + `line`), s', '`new %s` + ("\\n" + `other`), s', 'ready'],
        ['changedVerb', '"%[1]s %[2]d", s, n', '"%[1]s %[2]d %[1]d", s, n', 'review'],
        ['mixedIndex', '"%[1]s %[2]d" + " %s", s, n, s',
            '"%[1]s %[2]d %[1]s" + " %s", s, n, s', 'review'],
        ['split', '"%" + "s", s', '"%" + "d", s', 'review'],
        ['concealed', '"\\x25" + "s", s', '"\\x25" + "d", s', 'review'],
        ['spread', '"ok" + " %%", rest...', '"ok" + " now", rest...', 'review'],
    ];
    it('checks compatible edits and vet failures in both snapshots', () => {
        const source = side => header + examples.map(row => show(row[0], row[side])).join('');
        const base = { 'go.mod': 'module example.com/m\n\ngo 1.21\n', 'm.go': source(1) };
        const dir = tmp(base);
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, { 'm.go': source(2) });
            const live = check(dir);
            git(dir, 'add', '-A');
            write(dir, base);
            for (const result of [live, check(dir, { staged: true, forceStagedSnapshot: true })]) {
                for (const [name, , , verdict] of examples) {
                    const item = result.changed.find(c => c.name === name);
                    assert.strictEqual(item?.verdict, verdict, name);
                    if (verdict === 'review') assert.ok(item.reasons.includes('outgoing-call-unverified'), name);
                }
            }
        } finally { rm(dir); }
    });

    it('checks every literal, the operand sequence and the source outside the format', () => {
        const { equivalentCallContext } = require('../core/go-call-context');
        const { parseRevision } = require('../core/change-kinds');
        const read = text => parseRevision(text, 'go').descendantsOfType('function_declaration')[1];
        const same = (a, b) => equivalentCallContext(read(a), read(b));
        const source = args => header + show('render', args);
        const original = source('"hi %s" + "!", s');
        const changed = original.replace('hi', 'bye');
        assert.ok(same(original, changed));
        for (const [from, to] of [
            ['"!"', 's'], ['"!"', '"%[1]"'],
            ['"!"', 'string("!")'], ['keep(s, rest)', 'fmt := printer'],
        ]) {
            assert.ok(!same(original.replace(from, to), changed.replace(from, to)), to);
        }
        assert.ok(!same(original, changed.replace('+', '+ /* changed */')));
        for (const [a, b] of [
            ['%s', '%s %s'], ['%[1]s', '%[1]s %4[1]s'], ['%[1]s %[2]d', '%[1]s'],
            ['%[1]s', '%[1]s %[3]s'], ['%[1]s', '%[1]s %*[1]s'],
        ]) assert.ok(!same(source('"' + a + '", s, n'), source('"' + b + '", s, n')), b);
        for (const port of ['%d', '%s']) {
            const address = '"%s" + ":' + port + '", s, n';
            assert.ok(!same(source(address.replace(port, port + '!')), source(address)));
            assert.ok(!same(source('"%s:' + port + '!", s, n'), source('"%s:' + port + '", s, n')));
        }
        const wrap = source('"%[1]w", err').replace('Sprintf', 'Errorf');
        assert.ok(!same(wrap, wrap.replace('%[1]w', '%[1]w %[1]w')));
    });

    it('retains the unchanged hostport diagnostic site of a split format', () => {
        const code = [
            'package m', 'import ("fmt"; "net")', 'func keep(s string, n int) {}',
            'func Dial(host string, port int) (net.Conn, error) {', '    keep(host, port)',
            '    return net.Dial("tcp", fmt.Sprintf("%s" +', '        ":%d!", host, port))', '}', '',
        ].join('\n');
        const dir = tmp({ 'm.go': code });
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, { 'm.go': code.replace(':%d!', ':%d') });
            const live = check(dir);
            git(dir, 'add', '-A');
            write(dir, { 'm.go': code });
            for (const result of [live, check(dir, { staged: true, forceStagedSnapshot: true })]) {
                assert.strictEqual(result.trust.status, 'REVIEW_REQUIRED');
                assert.ok(result.changed.find(item => item.name === 'Dial')?.reasons.includes('outgoing-call-unverified'));
            }
        } finally { rm(dir); }
    });
});

describe('fix #669: a trailing TypeScript void does not make an argument mandatory', () => {
    it('retains the required positions and the distinction from undefined', () => {
        const cases = [
            ['omitted', 'a: number, b: void', '1, undefined', '1', 'review'],
            ['missing', 'a: number, b: void', '1', '', 'blocked'],
            ['explicit', 'a: number, b: undefined', '1, undefined', '1', 'blocked'],
            ['defaulted', 'a = 1, b: number', '1, 2', '1', 'blocked'],
            ['beforeVoid', 'a = 1, b: void', '1, undefined', '', 'blocked'],
            ['tupleRest', 'a: number, b: void, ...more: [number]', '1, undefined, 2', '1', 'blocked'],
        ];
        const source = side => cases.map(row => {
            const [name, params] = row;
            return 'export function ' + name + '(): number {\n    const add' + name + ' = (' + params +
                ') => a + 1;\n    return add' + name + '(' + row[side] + ');\n}\n';
        }).join('\n');
        const base = { 'app.ts': source(2) };
        const dir = tmp(base);
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, { 'app.ts': source(3) });
            const live = check(dir);
            git(dir, 'add', '-A');
            write(dir, base);
            for (const result of [live, check(dir, { staged: true, forceStagedSnapshot: true })]) {
                for (const [name, , , , verdict] of cases) {
                    const item = result.changed.find(c => c.name === name);
                    assert.strictEqual(item?.verdict, verdict, name);
                    assert.strictEqual(item.reasons.includes('outgoing-signature-mismatch'), verdict === 'blocked');
                }
            }
        } finally { rm(dir); }
    });
});

describe('fix #670: TypeScript argument counts follow the exposed call signature', () => {
    function verifyEdits(cases, source) {
        const base = { 'app.ts': source(2) };
        const dir = tmp(base);
        try {
            git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
            write(dir, { 'app.ts': source(3) });
            const live = check(dir);
            git(dir, 'add', '-A');
            write(dir, base);
            for (const result of [live, check(dir, { staged: true, forceStagedSnapshot: true })]) {
                for (const [name, , , , verdict] of cases) {
                    const item = result.changed.find(c => c.name === name);
                    assert.ok(item, name);
                    if (verdict) assert.strictEqual(item.verdict, verdict, name);
                    else assert.notStrictEqual(item.verdict, 'blocked', name);
                }
            }
        } finally { rm(dir); }
    }

    it('never decides the minimum from an unknown type or an array suffix', () => {
        const cases = [
            ['unionArg', 'a = 1, b: void | string', '1, undefined', '1'],
            ['aliasArg', 'a = 1, b: Nothing', '1, undefined', '1'],
            ['optionalTuple', 'a = 1, b: void, ...xs: [number?]', '1, undefined', '1'],
            ['arrayArg', 'b: void, ...xs: number[]', 'undefined, 1', ''],
            ['requiredTuple', 'b: void, ...xs: [number] & number[]', 'undefined, 1', '', 'blocked'],
            ['fixedLength', 'b: void, ...xs: { length: 1 } & number[]', 'undefined, 1', '', 'blocked'],
        ];
        const source = side => 'type Nothing = void;\n' + cases.map(row => {
            const [name, params] = row;
            return 'function use' + name + '(' + params + '): void {}\n' +
                'export function ' + name + '(): void {\n    use' + name + '(' + row[side] + ');\n}\n';
        }).join('\n');
        verifyEdits(cases, source);
    });

    it('does not let implementation defaults, void or an unused rest erase a requirement', () => {
        const cases = [
            ['marker', '(x: undefined) => void = (x: void): void => {}', 'undefined', '', 'blocked'],
            ['defaults', '(x: void, y: number) => void = (x, y = 1) => {}', 'undefined, 1', '', 'blocked'],
            ['tuple', '(...args: [number]) => void = () => {}', '1', '', 'review'],
            ['permitted', '(x?: number) => void = (y = 1) => {}', '1', '', 'ready'],
        ];
        const source = side => cases.map(row => {
            const [name, value] = row;
            return 'const use' + name + ': ' + value + ';\n' +
                'export function ' + name + '(): void {\n    use' + name + '(' + row[side] + ');\n}\n';
        }).join('\n');
        verifyEdits(cases, source);
    });
});
