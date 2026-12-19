'use strict';

require('./helpers/fixture-git').useFixtureGit();
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { materialize, answersFor, answerOf, detailOf } = require('../eval/run-check-matrix');
const { rm } = require('./helpers');

function check(before, after, ready, extra = {}) {
    const edit = { base: { 'lib.py': before, ...extra }, after: { 'lib.py': after } };
    const dir = materialize(edit);
    try {
        const { worktree, staged } = answersFor(edit, dir);
        assert.equal(answerOf(worktree), answerOf(staged));
        assert.equal(detailOf(worktree), detailOf(staged));
        assert.equal(answerOf(worktree) === 'READY_FOR_TOOLCHAIN', ready, detailOf(worktree));
    } finally { rm(dir); }
}

const header = 'def keep(value: str) -> str:\n    return value\n\ndef run(n: int) -> str:\n';

describe('fix #767: one guard fact per syntax node', () => {
    const { parseRevision } = require('../core/change-kinds');
    const { retainedUses } = require('../core/retained-use');
    const read = text => parseRevision(text, 'python').firstNamedChild;
    const source = 'def f(value):\n    a = 1\n    if isinstance(value, str):\n        return value.upper()\n';

    it('does not report a retained guard when the traversal returns a fresh wrapper', () => {
        const before = read(source), after = read(source.replace('a = 1', 'a = 2'));
        const cond = after.descendantsOfType('if_statement')[0].childForFieldName('condition');
        const original = cond.descendantsOfType;
        // The native binding may reuse a wrapper until garbage collection.
        // Model a fresh wrapper without relying on collection timing.
        cond.descendantsOfType = function (...args) {
            return original.apply(this, args).map(node => Object.create(node));
        };
        assert.deepEqual(retainedUses(before, after, 'python', new Set([2])), []);
    });

    it('still finds changed root and nested type tests', () => {
        for (const before of [source, source.replace('str):', 'str) and flag:')]) {
            const after = before.replace('str)', 'int)');
            assert.deepEqual(retainedUses(read(before), read(after), 'python', new Set([3])), [
                { reason: 'guard-changed', name: 'value', line: 4, column: 15, sourceLine: 3 },
            ]);
        }
    });
});

describe('fix #716: retain Python calls through a complete local edit', () => {
    const use = '    return keep(json.dumps(n))\n';
    const moved = '    import json\n';
    function move(prefix = '', beforeImport = '', ready = false, extra) {
        const first = prefix + header + beforeImport;
        check('import json\n' + first + use, first + moved + use, ready, extra);
    }

    it('requires an unconditional import before every read', () => {
        move('', '', true);
        move('', '    assert n != 0\n', true);
        move('', '    n = len(json.dumps(n))\n');
        move('def other():\n    return json.dumps(2)\n\n');
        check('import json\n' + header + use, header + '    if n > 0:\n    ' + moved + use, false);
        check('import json\n' + header + use, header + moved + '    return keep(n)\n', false);
    });

    it('keeps global imports observed through quoted annotations, aliases and other modules', () => {
        move('def other(v: "json.JSONDecoder") -> str:\n    return str(v)\n\n');
        move('from typing import TypeAlias\nAlias: TypeAlias = "json.JSONDecoder"\n');
        for (const consumer of [
            'from lib import json as encoder\nprint(encoder.dumps(1))\n',
            'import lib as codec\nprint(codec.json.dumps(1))\n',
            'from lib import *\nprint(json.dumps(1))\n',
            'import lib\nfrom typing import cast\nprint(cast("lib.\\x6ason.JSONDecoder", None))\n',
            'import lib\nfrom typing import Protocol, Any\nclass Codec(Protocol):\n    json: Any\n' +
                'def read(x: Codec) -> None: pass\nread(lib)\n',
        ]) move('', '', false, { 'user.py': consumer });
    });

    it('fix #729: checks __all__ assignments and mutations before moving an import', () => {
        const strict = '# pyright: strict\n';
        for (const exported of [
            '__all__ = ("run", "json")',
            '__all__ = ["run"]\n__all__.append("json")',
            '__all__ = ["run"]\n__all__.extend(["json"])',
            '__all__ = ["run"]\n__all__ += ["json"]',
            '__all__ = ["run"]\n__all__.append("j\\x73on")',
        ]) move(strict + exported + '\n');
        move(strict + '__all__ = ("run",)\n', '', true);
        move(strict + '__all__ = ["run"]\n__all__.append("keep")\n', '', true);
    });

    it('accepts a warning stacklevel but rejects bad options and shadowed bindings', () => {
        const before = 'import warnings\n' + header + '    message = str(n)\n' +
            '    warnings.warn(message, DeprecationWarning)\n    return keep(message)\n';
        const option = (src, arg) => src.replace('DeprecationWarning)', 'DeprecationWarning, ' + arg + ')');
        check(before, option(before, 'stacklevel=2'), true);
        check(before, option(before, 'stacklevel="bad"'), false);
        check(before, option(before, 'stacklevel=2').replace('keep(message)', 'keep(n)'), false);
        const ignored = before.replace('warn(message, DeprecationWarning)', 'warn(n, DeprecationWarning) # type: ignore');
        check(ignored, option(ignored, '\n        stacklevel=2'), false);
        const shadow = 'class Sink:\n    @staticmethod\n    def warn(msg: str, cls: object) -> None: pass\n' +
            before.replace('    warnings.warn', '    warnings = Sink()\n    warnings.warn');
        check(shadow, option(shadow, 'stacklevel=2'), false);
    });

    it('checks the actual concatenated string value even at a literal-typed parameter', () => {
        const before = 'from typing import Literal\n' + header.replace('value: str', 'value: Literal["a b"]') +
            '    text = ("a " "b")\n    return keep(text)\n';
        check(before, before.replace('("a " "b")', '"a b"'), true);
        check(before, before.replace('("a " "b")', '"ab"'), false);
        check(before, before.replace('("a " "b")', 'b"a b"'), false);
    });

    it('limits JSON formatting changes to checked keyword values on the same input', () => {
        const before = 'from json import dumps as encode\n' + header +
            '    text = encode(n)\n    return keep(text)\n';
        const withArgs = args => before.replace('encode(n)', 'encode(n, ' + args + ')');
        check(before, withArgs('ensure_ascii=False, separators=(",", ":"), allow_nan=False'), true);
        check(before, withArgs('ensure_ascii=1'), false);
        check(before, withArgs('separators=(",", 0)'), false);
        check(before, withArgs('allow_nan=True, allow_nan=False'), false);
    });

    it('fix #723: preserves the last translation read and the inferred string type', () => {
        const before = 'from gettext import gettext as translate\n' + header + '    text = str(n)\n' +
            '    text = f"{translate(text)} {keep(text)}"\n    return keep(text)\n';
        const after = before.replace('translate(text)', 'text');
        const used = '\ndef label() -> str:\n    return translate("label")\n';
        check(before + used, after + used, true);
        check('# pyright: strict\n' + before, '# pyright: strict\n' + after, false);
        const narrow = 'from typing import assert_type\n' + before.replace('str(n)', '"sample"')
            .replace(' {keep(text)}', '').replace('    return keep(text)', '    assert_type(text, str)\n    return keep(text)') + used;
        check(narrow, narrow.replace('translate(text)', 'text'), false);
        const literal = narrow.replace('{translate(text)}', '{translate(text)} {text}');
        check(literal, literal.replace('translate(text)', 'text'), false);
        check(before + used, after.replace('{keep(text)}', '{keep(n)}') + used, false);
        check(before + used, before.replace('translate(text)', 'missing') + used, false);
        check(before + used, before.replace('translate(text)', 'text:5') + used, false);
    });
});

describe('fix #737: Python module strings read as interpolated text', () => {
    const before = 'TAG = "blue"\n';
    const after = 'TAG = "rose"\n';
    const literal = 'from typing import Literal\n';
    const bridge = 'from lib import TAG\n__all__ = ["TAG"]\n';
    const use = 'from bridge import TAG\ntext = f"label/{TAG}"\n';

    it('follows unaliased reexports and member reads across modules', () => {
        check(before, after, true, { 'bridge.py': bridge, 'read.py': use,
            'render.py': 'import lib as colors\ntext = f"label/{colors.TAG}"\n' });
        check(before, after, false, { 'bridge.py': bridge, 'read.py': use,
            'another.py': literal + 'from bridge import TAG\nvalue: Literal["blue"] = TAG\n' });
        check(before, after, false, { 'read.py': 'from lib import TAG as label\ntext = f"{label}"\n' });
    });

    it('requires a plain string, no declared type and no other edit', () => {
        const render = 'text = f"{TAG}"\n';
        check(before + render, after + render, true);
        check(before + render, 'TAG = f"{missing}"\n' + render, false);
        check(before + render, after + 'text = f"{TAG + 1}"\n', false);
        const typed = value => literal + 'TAG: Literal["blue"] = ' + value + '\n';
        check(typed('"blue"'), typed('"rose"'), false);
        const comment = value => literal + 'TAG = ' + value + '  # type: Literal["blue"]\n';
        check(comment('"blue"'), comment('"rose"'), false);
    });

    it('retains literal consumers, comparisons, protocols and reflective access', () => {
        for (const body of [
            'from lib import *\ntext: Literal["blue"] = TAG',
            'import lib\ntext: Literal["blue"] = lib.TAG',
            'import lib\nif lib.TAG == "blue": print("ok")',
            'import lib\ndef select(x: Literal["blue"]) -> str: return x\ntext = f"{select(lib.TAG)}"',
            'from lib import TAG\ntext: Literal["blue"] = ＴＡＧ',
            'import lib\nfrom typing import Protocol\nclass P(Protocol):\n    @property\n' +
                '    def TAG(self) -> Literal["blue"]: ...\nvalue: P = lib',
            'import lib\nprint(getattr(lib, "TAG"))',
            'import lib\nprint(getattr(lib, "\\x54AG"))',
            'import lib\nprint(getattr(lib, "T" "AG"))',
        ]) check(before, after, false, { 'read.py': literal + body + '\n' });
    });

    it('keeps excluded or ambiguous readers and distinguishes an imported external member', () => {
        const reader = literal + 'from lib import TAG\nvalue: Literal["blue"] = TAG\n';
        check(before, after, false, { 'reader.py': reader, '.ucn.json': '{"exclude":["reader.py"]}' });
        const optional = m => 'try:\n    import ' + m + ' as pkg\nexcept ImportError:\n    pkg = None\nelse:\n';
        check(before, after, false, { 'read.py': literal + 'def check(x: Literal["blue"]) -> None: pass\n' +
            optional('lib') + '    check(pkg.TAG)\n' });
        check('version = "blue"\n', 'version = "rose"\n', true, {
            'read.py': 'from lib import version\ntext = f"{version}"\n',
            'compat.py': optional('sys') + '    length = len(pkg.version)\n',
        });
    });

    it('treats a bare carriage return as a possible hidden statement', () => {
        const use = 'from lib import TAG\n# note\rtext: Literal["blue"] = TAG\n';
        check(before, after, false, { 'read.py': literal + use });
        check(before, 'TAG = "r\rose"\n', false);
        check(before, after, true, { 'read.py': 'from lib import TAG\r\ntext = f"{TAG}"\r\n' });
    });

    it('never takes a delayed or rebound receiver as an external import', () => {
        const head = literal + 'def check(x: Literal["blue"] | bool): pass\n' +
            'try:\n    import typing as pkg\nexcept ImportError:\n    pass\nelse:\n    fn = ';
        for (const expression of [
            'lambda: check(pkg.TYPE_CHECKING)',
            'list([lambda: check(pkg.TYPE_CHECKING)])',
            '(check(pkg.TYPE_CHECKING) for _ in range(1))',
            '[check(pkg.TYPE_CHECKING) for _ in range(1)]',
            '(result := lambda: check(pkg.TYPE_CHECKING))',
            'check(pkg.TYPE_CHECKING)',
        ]) check('TYPE_CHECKING = "blue"\n', 'TYPE_CHECKING = "rose"\n', false,
            { 'read.py': head + expression + '\nimport lib as pkg\n' });
        check('TYPE_CHECKING = "blue"\n', 'TYPE_CHECKING = "rose"\n', false,
            { 'read.py': head + 'lambda: check(pkg.TYPE_CHECKING)\nfinally:\n    import lib as pkg\n' });
        check('TYPE_CHECKING = "blue"\n', 'TYPE_CHECKING = "rose"\n', false, {
            '__init__.py': 'from lib import TYPE_CHECKING\n',
            'read.py': head + 'check(pkg.TYPE_CHECKING)\n',
            'pyrightconfig.json': '{"extraPaths":[".."]}',
        });
    });
});

it('fix #742: a truncated declaration cannot prove that a retained import broke', () => {
    const edit = {
        base: { 'lib.py': 'TAG = "test"\n', 'read.py': 'from lib import TAG\ntext = f"{TAG}"\n' },
        after: { 'lib.py': 'TAG = "x\0x"\n' },
    };
    const dir = materialize(edit);
    try {
        const { worktree, staged } = answersFor(edit, dir);
        assert.strictEqual(detailOf(worktree), detailOf(staged));
        for (const result of [worktree, staged]) {
            assert.strictEqual(answerOf(result), 'REVIEW_REQUIRED');
            assert.match(detailOf(result), /contract-unreadable/);
        }
    } finally { rm(dir); }
});

it('fix #745: share only negative Python escape scans across a batch', () => {
    const { stableValues } = require('../core/stable-value');
    const { parseRevision } = require('../core/change-kinds');
    const names = ['VALUE', 'VARIANT', 'VERSION', 'VISIBLE'];
    const source = (name, value) => name + ' = "' + value + '"\n';
    const files = new Map(names.map(name => [name + '.py', source(name, 'new')]));
    files.set('read.py', 'import lib\nprint(getattr(lib, "VER" "SION"))\n');
    const memo = new Map(), reads = new Map();
    const index = {
        files: new Map([...files.keys()].map(relativePath => [relativePath, { relativePath, language: 'python' }])),
        _sourceUniverse: { opaque: [], textOnly: [] },
        _opMemo(key, make) {
            if (!memo.has(key)) memo.set(key, make());
            return memo.get(key);
        },
        _readFile: file => files.get(file),
        _getParsedTree(file, text) {
            reads.set(file, (reads.get(file) || 0) + 1);
            return parseRevision(text, 'python').tree;
        },
    };
    for (const name of names) {
        const proof = stableValues(index, name + '.py', source(name, 'old'));
        assert.strictEqual(!!proof, name !== 'VERSION');
    }
    assert.ok(names.every(name => reads.get(name + '.py') <= 2));
    assert.ok(reads.get('read.py') >= 2);
    memo.clear();
    files.set('read.py', 'import lib\nprint(lib.VALUE)\n');
    assert.ok(!stableValues(index, 'VALUE.py', source('VALUE', 'old')));
});

describe('fix #748: Python export additions and local annotations', () => {
    const old = '__all__ = ["Alpha"]\n';
    const current = '__all__ = ["Alpha", "Beta"]\n';
    const defs = 'class Alpha: pass\nclass Beta: pass\n';

    it('requires an unconditional definition and a nonempty, ordered export list', () => {
        check(old + defs, current + defs, true);
        const annotated = 'from typing import Literal\n__all__ = [\n    "Alpha",\n]  # type: list[Literal["Alpha"]]\n';
        check(annotated + defs, annotated.replace(']', '    "Beta",\n]') + defs, false);
        check(old + defs, current.replace('Beta', 'Missing') + defs, false);
        check(old + defs, current.replace('Alpha', 'Beta') + defs, false);
        check(current + defs, old + defs, false);
        check(old + defs, current + defs + 'del Beta\n', false);
        const nested = defs.replace('class Beta', 'if False:\n    class Beta');
        check(old + nested, current + nested, false);
        check(old + defs, current + defs, false, {
            'consumer.py': 'Beta: int = 2\nfrom lib import *\nx: int = Beta\n',
        });
        check(old + defs, current + defs, false, { 'consumer.pyi': 'from lib import *\n' });
    });

    it('fix #752: an eager export lookup cannot precede its definition', () => {
        const source = list => 'class Alpha: pass\n' + list +
            'for item in __all__:\n    setattr(locals()[item], "__module__", "lib")\nclass Beta: pass\n';
        check(source(old), source(current), false);
    });

    it('fix #755: only the module namespace supplies every exported name to a loop', () => {
        const loop = 'ns = locals()\nfor key in __all__:\n    if not key.startswith("_"):\n' +
            '        setattr(ns[key], "__module__", "lib")\n';
        const edit = (suffix, ok) => check(defs + old + suffix, defs + current + suffix, ok);
        edit(loop, true);
        edit(loop.replace('locals()', '{"Alpha": Alpha}'), false);
        edit('registry = {"Alpha": Alpha}\nfor item in __all__:\n    obj = registry[item]\n', false);
        edit(loop.replace('ns[key]', 'ns[key.upper()]'), false);
        edit(loop.replace('startswith("_")', 'startswith("A")').replace('ns[key]', 'ns[key,]'), false);
        edit(loop.replace('__module__', 'label'), false);
        edit('def locals(): return {"Alpha": Alpha}\n' + loop, false);
        edit(loop + 'assert key == "Alpha"\n', false);
        const plain = defs.replace('Beta:', 'Beta(Alpha):');
        check(plain + old + loop, plain + current + loop, true);
        const custom = 'class Meta(type):\n    def __setattr__(cls, name, value): raise TypeError()\n' +
            'class Base(metaclass=Meta): pass\n';
        for (const base of ['metaclass=Meta', 'Base']) {
            const src = custom + defs.replace('Beta:', 'Beta(' + base + '):');
            check(src + old + loop, src + current + loop, false);
        }
    });

    function pair(ready, prefix = '', extra = {}, sourcePrefix = '') {
        const files = text => ({
            'pkg/__init__.py': prefix + 'from .worker import *\n' + text,
            'pkg/worker.py': sourcePrefix + text + defs,
        });
        const edit = { base: { ...files(old), ...extra }, after: files(current) };
        const dir = materialize(edit);
        try {
            const { worktree, staged } = answersFor(edit, dir);
            assert.equal(answerOf(worktree), answerOf(staged));
            assert.equal(detailOf(worktree), detailOf(staged));
            assert.equal(answerOf(worktree) === 'READY_FOR_TOOLCHAIN', ready, detailOf(worktree));
        } finally { rm(dir); }
    }

    it('follows exactly one package reexport and refuses collisions and further consumers', () => {
        pair(true, '', { 'pkg/client.py': 'from .worker import Beta\nb = Beta()\n' });
        pair(false, 'Ｂeta: int = 2\n');
        pair(false, 'from .other import *\n', { 'pkg/other.py': '__all__ = ["Beta"]\nBeta = 2\n' });
        pair(false, 'from .other import Alpha as Beta\n', { 'pkg/other.py': 'Alpha = 1\n' });
        pair(false, 'def __getattr__(name: str) -> str: return name\n');
        pair(false, '', { 'use.py': 'Beta: int = 2\nfrom pkg import *\nx: int = Beta\n' });
        pair(false, '', { 'pkg/other.py': 'from .worker import Alpha\n' }, 'from .other import Alpha\n');
    });

    it('moves a single local type comment without erasing any other edit', () => {
        const before = 'def f() -> list[str]:\n    out = []  # type: list[str]\n    out.append("a")\n    return out\n';
        const after = before.replace('out = []  # type: list[str]', 'out: list[str] = []');
        check(before, after, true);
        check('class C:\n    """docs"""\n' + before, 'class C:\n    """new docs"""\n' + after, true);
        check('class C:\n    """docs"""\n' + before, 'class C:\n    f"""{missing}"""\n' + after, false);
        check('class C:\n    """docs"""\n' + before, 'class C:\n    """bad\0docs"""\n' + after, false);
        check(before, after.replace('out: list[str]', 'out: list[int]'), false);
        check(before, after.replace('out: list[str]', 'out: list[Missing]'), false);
        check(before, after.replace('"a"', '0'), false);
        check(before, after.replace('out:', 'other:'), false);
        check(before, after.replace('    out:', '    if False:\n        out:'), false);
        check(before + 'bad: str = 1  # type: ignore\n', after + 'bad: str = 1\n', false);
    });
});
