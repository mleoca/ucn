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
