'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { parseRevision } = require('../core/change-kinds');
const { retainedCalls } = require('../core/retained-call');
const { stableInference, tupleExpansion, typedIncrement } = require('../core/python-body-proof');

function read(code, syntax = 'python') {
    const root = parseRevision(code, syntax);
    assert.ok(!root.hasError, code);
    return root.descendantsOfType(syntax === 'python' ? 'function_definition' : 'function_declaration')[0];
}

describe('fix #674: only unrelated calls survive a proved local substitution', () => {
    function paired(before, after, syntax = 'python', index) {
        const a = read(before, syntax), b = read(after, syntax);
        const site = b.descendantsOfType(['call_expression', 'call']).find(n => n.text.startsWith('keep('));
        assert.ok(site);
        const span = { start: site.startIndex, end: site.endIndex };
        assert.ok(!retainedCalls(a, b, syntax, [{ span, reach: 'lines-replaced' }]));
        return retainedCalls(a, b, syntax, [{ span, reach: 'unwritten-line' }], index);
    }

    it('recognizes byte escapes, preserving the raw string distinction', () => {
        const code = s => 'def f():\n    a = ' + s + '\n    keep(a)\n';
        assert.ok(paired(code('b"\\x1C"'), code('b"\\x1c"')));
        for (const prefix of ['r', 'br']) assert.ok(!paired(code(prefix + '"\\x1C"'), code(prefix + '"\\x1c"')));
        assert.ok(!paired(code('b"\\x1C"'), code('b"\\x1b"')));
    });

    it('accepts a spelling correction in a builtin exception, declining a new read or a shadow', () => {
        const src = s => 'def f(x):\n    keep(x)\n    raise RuntimeError(' + s + ')\n';
        assert.ok(paired(src('"nmae"'), src('"name"')));
        assert.ok(!paired(src('"value"'), src('f"{x.unknown!r}"')));
        const shadow = 'def f(RuntimeError):\n    keep(RuntimeError)\n    raise RuntimeError("ok")\n';
        assert.ok(!paired(shadow, shadow.replace('"ok"', '"no"')));
    });

    it('requires an actual same-branch attribute read before interpolating it', () => {
        const before = 'def f(x):\n    keep(x)\n    if x.status == 1:\n        return\n' +
            '    else:\n        raise ValueError("Bad " "{x.status!r}")';
        const after = before.replace('"{x.status', 'f"{x.status');
        assert.ok(paired(before, after));
        assert.ok(!paired(before, after.replace('{x.status', '{x.total')));
    });

    it('preserves string checks only for the same typed input and a valid expression', () => {
        const code = test => 'function f(key: string) { if (' + test + ') return; keep(key); }';
        const before = code('key.startsWith("A")');
        assert.ok(paired(before, code('/^foo-/i.test(key)'), 'typescript'));
        const nested = test => 'function f(key: string, keys: Code[]) { keys.forEach(key => { if (' +
            test + ') { keep(key); } }); }';
        assert.ok(!paired(nested('key.startsWith("A")'), nested('/^foo/.test(key)'), 'typescript'));
        const guard = test => 'function f(key: string) { if (isCode(key)) { if (' + test + ') keep(key); } }';
        assert.ok(!paired(guard('key.startsWith("A")'), guard('/^foo/.test(key)'), 'typescript'));
        const early = test => 'function f(key: string) { if (!isCode(key)) return; if (' + test + ') keep(key); }';
        assert.ok(!paired(early('key.startsWith("A")'), early('/^foo/.test(key)'), 'typescript'));
        const escaped = test => early(test).replace('isCode(key)', 'isCode(\\u006bey)');
        assert.ok(!paired(escaped('key.startsWith("A")'), escaped('/^foo/.test(key)'), 'typescript'));
        const project = { symbols: new Map([['String', [{}]]]) };
        assert.ok(!paired(before, code('/^foo/i.test(key)'), 'typescript', project));
        const escapedType = { symbols: new Map([['Str\\u0069ng', [{}]]]) };
        assert.ok(!paired(before, code('/^foo/i.test(key)'), 'typescript', escapedType));
        for (const test of ['/^foo/i.test(other)', '/^foo/.test<number>(key)', '/[a-z]/.test(key)', '/^foo/.test(key) && other']) {
            assert.ok(!paired(before, code(test), 'typescript'));
        }
        assert.ok(!paired(before, code('/^foo/i.test(key)').replace('keep(key)', 'keep(1)'), 'typescript'));
    });

    it('scans an unaugmented symbol table only once per operation', () => {
        const { ProjectIndex } = require('../core/project');
        const index = new ProjectIndex(__dirname);
        let scans = 0;
        index.symbols.keys = function() { scans++; return Map.prototype.keys.call(this); };
        const before = 'function f(key: string) { if (key.startsWith("A")) return; keep(key); }';
        const after = before.replace('key.startsWith("A")', '/^foo/.test(key)');
        for (let op = 1; op <= 2; op++) {
            index._beginOp();
            try {
                for (let i = 0; i < 3; i++) assert.ok(paired(before, after, 'typescript', index));
                assert.strictEqual(scans, op);
            } finally { index._endOp(); }
        }
    });

    it('requires a number default in the same argument position', () => {
        const code = value => 'function f(x: number, precision?: number) { keep(x); const a = x.toFixed(' + value + '); }';
        assert.ok(paired(code('precision || 2'), code('precision ?? 2'), 'typescript'));
        assert.ok(!paired(code('precision || 2'), code('precision ?? "2"'), 'typescript'));
        assert.ok(!paired(code('precision || 2'), code('precision ?? 3'), 'typescript'));
    });
});

describe('fix #675: Python inferred results and fixed tuple inputs', () => {
    it('does not drop a changed branch result, test expression or narrowing', () => {
        const def = name => read('def f(a: bool, b: bool):\n    if ' + name + ':\n        return 1\n    return 2');
        assert.ok(stableInference(def('a'), def('b')));
        assert.ok(!stableInference(def('a'), def('not b')));
        const after = 'def f(a: bool, b: bool):\n    if b:\n        return "one"\n    return 2';
        assert.ok(!stableInference(def('a'), read(after)));
    });

    it('declines shadowed output and updates to untyped attributes', () => {
        const first = 'def f(x: int):\n    return x';
        const next = first.replace('return', 'print(x)\n    return');
        assert.ok(stableInference(read(first), read(next)));
        const shadow = 'from custom import print\n';
        assert.ok(!stableInference(read(shadow + first), read(shadow + next)));
        const code = 'class Stats:\n    hits = 1\n    def run(self):\n        self.hits += 1\n        return 1';
        const typed = code.replace('hits =', 'hits: int =');
        assert.ok(typedIncrement(read(typed), read(typed.replace('+= 1', '+= 2'))));
        for (const value of ['2j', '02', '2J', '20.0']) {
            assert.ok(!typedIncrement(read(typed), read(typed.replace('+= 1', '+= ' + value))));
        }
        assert.ok(!typedIncrement(read(code), read(code.replace('+= 1', '+= 2'))));
    });

    it('checks exact literal values and requires a distinct local name', () => {
        const original = read('def f():\n    return calculate(1, 2)');
        const after = 'def f():\n    args = (1, 2)\n    return calculate(*args)';
        assert.ok(tupleExpansion(original, read(after)));
        for (const edit of [after.replace('1, 2', '1,'), after.replace('1, 2', '1, 3'),
            ...['async', 'await', 'as', 'in', 'is', 'else', 'except', 'finally', '__ｄebug__', 'calculate'].map(name => after.replaceAll('args', name)), after.replace('calculate', 'other')]) {
            assert.ok(!tupleExpansion(original, read(edit)));
        }
    });
});

describe('fix #684: changes reaching existing reads', () => {
    const { retainedUses } = require('../core/retained-use');
    function inspect(lang, before, after, lines = [2]) {
        const owner = code => parseRevision(code, lang).descendantsOfType([
            'function_definition', 'function_item', 'method_declaration', 'function_declaration',
        ])[0];
        return retainedUses(owner(before), owner(after), lang, new Set(lines));
    }

    it('points to a later use across changes of inferred type, binding and availability', () => {
        for (const [language, code, from, to, target] of [
            ['python', 'def f(m: dict[str, str]):\n    name = m["a"]\n    return name.strip()', 'm["a"]', 'm.get("a")', 'name'],
            ['go', 'package p\nfunc Get(s any) string {\n v := s.(Item)\n return v.Name\n}', 's.(Item)', 's.(interface{ Name() string })', 'v'],
            ['rust', 'fn f(s: &str) -> bool {\n let key = s.trim();\n key == "test"\n}', 's.trim()', 's.to_lowercase().trim()', 'key'],
            ['java', 'class A { int get(boolean b) {\n int n = 0;\n return n;\n}}', 'int n = 0;', 'if(b){int n = 0;}', 'n'],
            ['cpp', 'int main(){\n char t[] = "a";\n t[0] = 66;\n}', 'char t[]', 'auto t', 't'],
            ['csharp', 'class A { int Size(object tag) {\n if(tag is not string text) return 0;\n return text.Length;\n}}',
                'is not', 'is', 'text'],
            ['typescript', 'function f(m: Map<string, string>) {\n const label = "ok";\n return label.trim();\n}',
                '"ok"', 'm.get("ok")', 'label'],
        ]) {
            const go = language === 'go';
            const sites = inspect(language, code, code.replace(from, to), [go ? 3 : 2]);
            assert.deepStrictEqual(sites.map(s => [s.name, s.line]), [[target, go ? 4 : 3]], language);
        }
    });

    it('keeps sibling scopes, neighboring declarators and implicit lambda arguments independent', () => {
        for (const [language, code, from, to] of [
            ['typescript', 'function f(p:number){\n {const x=p;}\n const x=1;\n return x;}', '=p;', '=p+1;'],
            ['typescript', 'function f(){\n const a=1,b=2;\n return b;}', 'a=1', 'a=3'],
            ['csharp', 'class A { Func<int,int> F(){\n return x =>\n x + 1;\n}}', 'return x', 'return static x'],
            ['rust', 'fn f() -> u32 {\n let x = 1u32;\n let x = 3;\n x\n}', '1u32', '1u8'],
        ]) assert.deepStrictEqual(inspect(language, code, code.replace(from, to)), [], language);
    });

    it('follows a Rust read inside the initializer and past a nested shadow', () => {
        for (const [middle, line] of [[' let x = x + 1;', 3], [' { let x = 2; }', 4]]) {
            const code = 'fn f() -> u32 {\n let x = 1u32;\n' + middle + '\n x\n}';
            assert.strictEqual(inspect('rust', code, code.replace('1u32', '1u8'))[0]?.line, line);
        }
    });
});
