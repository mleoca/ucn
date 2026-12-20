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
        const code = value => 'function f(x: number, precision?: number) { const a = x.toFixed(' + value + '); keep(a); }';
        assert.ok(paired(code('precision || 2'), code('precision ?? 2'), 'typescript'));
        assert.ok(!paired(code('precision || 2'), code('precision ?? "2"'), 'typescript'));
        assert.ok(!paired(code('precision || 2'), code('precision ?? 3'), 'typescript'));
    });

    it('fix #822: requires an unshadowed primitive at the numeric default', () => {
        const pairedDefault = (type, prefix, guard = false) => {
            const body = 'const a = x.toFixed(precision || 2);';
            const source = 'function f(x: ' + type + ', precision?: number) { ' + prefix +
                (guard ? 'if (typeof x === "number") { ' + body + ' }' : body) + ' keep(1); }';
            return paired(source, source.replace('||', '??'), 'typescript');
        };
        assert.ok(pairedDefault('number | string | undefined', '', true));
        for (const type of ['Branded', 'number & {toFixed(n: 2): "two"}', 'unknown', 'any']) {
            assert.ok(!pairedDefault(type, '', true), type);
        }
        for (const guarded of [true, false]) {
            for (const prefix of ['keep(x);', 'if (!valid(x)) return;', 'if (precision !== 0) return;',
                'validate(precision);', 'const { \\u0078 } = model;',
                'const { precisi\\u006fn } = model;', 'const box = {x};']) {
                assert.ok(!pairedDefault('number', prefix, guarded), prefix);
            }
        }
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

describe('fix #712: Go slice size offsets at retained calls', () => {
    const { settledGoEdit } = require('../core/go-retained-calls');
    const issue = { reason: 'argument-compatibility-unverified', reach: 'unwritten-line' };
    const code = (expr, params = 'buf []byte') =>
        'package p\nfunc send(' + params + ') int {\n n := ' + expr + '\n return sink(n)\n}\n';
    const owner = text => parseRevision(text, 'go').descendantsOfType('function_declaration')[0];
    const proof = (a, b, symbols = new Map(), site = issue) =>
        settledGoEdit({ symbols }, {}, owner(a), owner(b), [site]);

    it('requires the same nonconstant slice size, local name and retained expression', () => {
        for (const size of ['len(buf)', 'cap(buf)']) {
            const before = code(size), after = code(size + ' + 3');
            assert.ok(proof(before, after));
            assert.ok(proof(after, code(size + ' - 2')));
            for (const arg of [size + ' + 3000000000', size + ' + 1.2', 'uint32(' + size + ')',
                'len(other) + 1', size + ' / 0']) assert.ok(!proof(before, code(arg)), arg);
            assert.ok(!proof(before, after.replace('sink(n)', 'sink(n, n)')));
            assert.ok(!proof(before, after.replace('n :=', 'num :=')));
            assert.ok(!proof(before, after, new Map(), { ...issue, reach: 'lines-replaced' }));
        }
    });

    it('keeps possible shadows, array lengths and other source edits in review', () => {
        const a = code('len(buf)'), b = code('len(buf) + 3');
        assert.ok(!proof(a, b, new Map([['len', []]])));
        for (const params of ['buf [8]byte', 'buf []byte, len func([]byte) string']) {
            assert.ok(!proof(code('len(buf)', params), code('len(buf) + 3', params)));
        }
        assert.ok(!proof(a, b + 'type Extra int\n'));
        const imports = s => s.replace('package p', 'package p\nimport . "other"');
        assert.ok(!proof(imports(a), imports(b)));
    });
});

describe('fix #697: preserving the source of a retained read', () => {
    const { retainedUses } = require('../core/retained-use');
    function probe(syntax, code, from, to, symbols = new Map()) {
        const owner = text => {
            const root = parseRevision(text, syntax);
            assert.ok(!root.hasError, text);
            return root.descendantsOfType(['method_declaration', 'function_definition', 'function_declaration', 'function_item']).at(-1);
        };
        const revised = code.replace(from, to);
        const written = new Set(revised.split('\n').map((line, i) => code.split('\n').includes(line) ? 0 : i + 1));
        return retainedUses(owner(code), owner(revised), syntax, written, { symbols, root: '/' }, '/unit.go');
    }
    function pair(syntax, code, from, good, ...bad) {
        assert.deepStrictEqual(probe(syntax, code, from, good), [], good);
        for (const edit of bad) assert.ok(probe(syntax, code, from, edit).length, edit);
    }

    it('requires the builtin container, a matching fallback and the same subscription key', () => {
        const code = 'def f(m: dict[str, str]):\n    v = m["a"]\n    return v.upper()';
        pair('python', code, 'm["a"]', 'm.get("a", "")', 'm.get("a")', 'm.get("b", "")', 'm.get("a", b"x")');
        assert.ok(probe('python', 'from other import dict\n' + code, 'm["a"]', 'm.get("a", "")').length);
        pair('python', 'def f(m: dict[int,list[int]]):\n    xs = m[2]\n    return len(xs)',
            'm[2]', 'm.get(2, [])', 'm.get(2, 0)', 'm.get(2, ["a"])');
        pair('python', 'def f(m: list[int]):\n    xs = m[:]\n    return len(xs)',
            'm[:]', '[i for i in m if i >= 3]', '(i for i in m if i >= 3)', '[str(i) for i in m if i >= 3]',
            '[i for i in m, if i >= 3]', '[i for i in m,m if i >= 3]');
    });

    it('tracks Java nominal types and each use of a promoted array element', () => {
        pair('java', 'class F { int size(){\n StringBuilder b = new StringBuilder();\n return b.length();\n}}',
            'StringBuilder b', 'var b', 'Object b');
        const code = 'class F { int size(){\n var a = new int[2];\n return a[1] + 1;\n}}';
        pair('java', code, 'int[2]', 'short[2]', 'short[2][1]', 'double[2]');
        assert.ok(probe('java', code.replace('return', 'int[] copy = a; return'), 'int[2]', 'byte[2]').length);
        pair('java', 'class F { String s; int len(){\n\n return s.length();\n}}',
            '\n\n', '\n String s = this.s;\n', '\n Object s = this.s;\n');
    });

    it('keeps C# tuple names, element width and yield conversions', () => {
        pair('csharp', 'class C { int Count(int x, int n) {\n var t = (x, n);\n return t.x;\n}}',
            '(x, n)', '(x: x + 1, n)', '(x + 1, n)', '(z: x + 1, n)', '(x: x + 1L, n)');
        assert.ok(probe('csharp', 'class C { int Count(int x) {\n var t = (x, x);\n return t.Item1;\n}}',
            '(x, x)', '(x: x + 1, x: x + 2)').length);
        pair('csharp', 'class C { int Count(bool ok) {\n var n = ok ? 1 : 0;\n return n;\n}}',
            '? 1', '? 10', '? 2147483648', '? 1L');
        pair('csharp', 'class C { IEnumerable<int> Read() {\n var a = new int[] {1};\n foreach (var n in a) yield return n;\n}}',
            'int[] {1}', 'byte[] {9}', 'byte[] {256}', 'double[] {9}');
    });

    it('fix #709: changing a tuple array must keep the deconstruction in review', () => {
        const code = 'class C { IEnumerable<int> Read() {\n var nums = new (int, int)[]{(1,2)};\n' +
            ' foreach(var (a,b) in nums) yield return a+b;\n}}';
        for (const body of ['yield return a+b;', 'yield break;']) {
            assert.ok(probe('csharp', code.replace('yield return a+b;', body),
                '(int, int)[]{(1,2)}', 'int[]{1,2}').length);
        }
    });

    it('fix #709: escaped C++ names can hide a retained array bound', () => {
        const code = 'int f(){\n char café[] = "tag";\n static_assert(sizeof(caf\\u00E9) == 4);\n return café[1];\n}';
        assert.ok(probe('cpp', code, 'café[]', 'café[5]').length);
        assert.ok(probe('cpp', code.replace('static_assert(sizeof(caf\\u00E9) == 4);', 'char (&ref)[4] = caf\\u00E9;'),
            'café[]', 'café[5]').length);
    });

    it('does not drop C++ qualifiers, array bounds or aggregate structure', () => {
        pair('cpp', 'int f(){\n int xs[] = {2};\n for(int& x : xs){\n  x++;\n }\n return xs[0];\n}',
            'int& x', 'auto& x', 'const auto& x');
        pair('cpp', 'int f(){\n int x = 1;\n int& y = x;\n return ++y;\n}',
            'int& y', 'auto& y', 'const auto& y');
        pair('cpp', 'int f(){\n char s[] = "tag";\n return s[1];\n}',
            's[] = "tag"', 's[5] = "data"', 's[2] = "data"', 's[static 6] = "data"', 's[volatile 6] = "data"');
        const src = 'struct P { int k; }; int f(){\n auto p = P{1};\n return p.k;\n}';
        pair('cpp', src, 'P{1}', 'P{3}', 'P{2.1}', 'P{1, 2}');
        assert.ok(probe('cpp', src.replace('int k', 'unsigned char k'), 'P{1}', 'P{300}').length);
    });

    it('checks map entry identity, pointer depth and the builtin make', () => {
        const code = 'package p\nfunc Get(n *int) int {\n m := map[int]*int{1: n}\n return *m[1]\n}';
        const init = 'map[int]*int{1: n}', next = 'make(map[int]*int)\n m[1] = n';
        pair('go', code, init, next, next.replace('*int', 'int'), next.replace('[1]', '[2]'));
        assert.ok(probe('go', code, init, next, new Map([['make', [{}]]])).length);
        const alias = 'package p\ntype m int\nfunc Get() int {\n m := map[int]m{1: m(2)}\n return int(m[1])\n}';
        assert.ok(probe('go', alias, 'map[int]m{1: m(2)}', 'make(map[int]m)\n m[1] = m(2)').length);
        const point = 'package p\ntype P struct{ x, y int }\nfunc Get() int {\n m := map[int]P{1: {2,3}}\n return m[1].x\n}';
        const broken = point.replace('map[int]P{1: {2,3}}', 'make(map[int]P)\n m[1] = {2,3}');
        const owner = text => parseRevision(text, 'go').descendantsOfType('function_declaration')[0];
        assert.ok(!require('../core/local-source-proof').stableSource(owner(point), owner(broken), 'go',
            [{ name: 'm', reason: 'local-source-changed' }], { symbols: new Map() }));
    });

    it('fix #704: refuses ignorable name spellings and tuple modifiers', () => {
        const java = 'class C { int read(){\n var ids = new int[2];\n int[] copy = i\u200cds;\n return ids[0] + 1;\n}}';
        assert.ok(probe('java', java, 'new int[2]', 'new byte[2]').length);
        const cs = 'class C { int read(int x, int y){\n var p = (x, y);\n return p.x;\n}}';
        for (const modifier of ['ref', 'in', 'out']) {
            assert.ok(probe('csharp', cs, '(x, y)', '(x: ' + modifier + ' x + 1, y)').length);
        }
        const invisible = cs.replaceAll('x', 'To\u200cString').replace('p.To\u200cString', 'p.Item1');
        assert.ok(probe('csharp', invisible, '(To\u200cString, y)', '(To\u200cString: To\u200cString + 1, y)').length);
    });

    it('accepts a Rust comparison against a named, owned string, never a dangling slice', () => {
        const code = 'fn same(s: &str) -> bool {\n let k = s.trim();\n k == "hi"\n}';
        const from = 'let k = s.trim();', next = 'let temp = s.to_uppercase();\n let k = temp.trim();';
        pair('rust', code, from, next, 'let k = s.to_uppercase().trim();');
        for (const word of ['abstract', 'typeof', 'gen', 'None', 'Err', 'r#self']) {
            assert.ok(probe('rust', code, from, next.replaceAll('temp', word)).length, word);
        }
        assert.ok(probe('rust', code.replace('bool', '&str').replace('k == "hi"', 'k'), from, next).length);
    });
});

describe('fix #715: Rust boolean conversions and enum predicates', () => {
    const { settledRustEdit, settledRustAddition } = require('../core/rust-retained-calls');
    const span = node => ({ start: node.startIndex, end: node.endIndex });

    function conversion(source, expr, next = expr, symbols = new Map(), extra = [], parent = 'mod inner;') {
        const owner = replacement => {
            const root = parseRevision(source.replace('EXPR', replacement), 'rust');
            assert.ok(!root.hasError);
            return root.descendantsOfType('function_item').find(f => f.childForFieldName('name').text === 'edit');
        };
        const before = owner('(' + expr + ') as usize'), after = owner('usize::from(' + next + ')');
        const site = after.descendantsOfType('call_expression').find(n => n.text.startsWith('usize::from('));
        const issue = { name: 'from', reason: 'method-ambiguous', reach: 'lines-replaced', span: span(site) };
        const index = {
            symbols, files: new Map([['lib.rs', { language: 'rust' }], ['inner.rs', { language: 'rust' }]]),
            _readFile: file => file === 'lib.rs' ? parent : after.tree.rootNode.text,
            _getParsedTree: (_, text) => parseRevision(text, 'rust').tree,
        };
        return settledRustEdit(index, { name: 'edit' }, before, after, [issue, ...extra]);
    }

    it('requires an identical boolean operand in a runtime expression and no competing trait', () => {
        const code = 'fn edit(n: u64) -> usize { EXPR }';
        for (const test of ['false', 'n < 10', 'n > 0 && n < 20', 'matches!(n, 0 | 1)']) {
            assert.ok(conversion(code, test), test);
        }
        for (const expr of ['n', 'n as u64', 'n & 1', 'n.is_some()']) assert.ok(!conversion(code, expr));
        assert.ok(!conversion(code, 'n < 10', 'other < 10'));
        assert.ok(!conversion(code, 'true', 'true', new Map(), [{ reason: 'unresolved-callee' }]));
        for (const prefix of ['const ', 'use extra::*; ', 'use crate::Other; ',
            'trait Other { fn from(b: bool) -> Self; } ', 'use helper as matches; ']) {
            assert.ok(!conversion(prefix + code, 'n > 0'), prefix);
        }
        assert.ok(!conversion(code, 'matches!(n, 0)', 'matches!(n, 0)', new Map([['matches', [{}]]])));
    });

    it('uses the single explicit predicate bound only while that parameter is unshadowed', () => {
        const code = 'fn edit<F>(mut f: F) -> usize where F: FnMut(u64) -> bool { EXPR }';
        assert.ok(conversion(code, 'f(1)'));
        assert.ok(!conversion(code.replace('bool', 'u64'), 'f(1)'));
        for (const name of ['f', 'r#f']) {
            assert.ok(!conversion(code.replace('EXPR', 'let ' + name + ' = |_| 9u64; EXPR'), 'f(1)'));
        }
    });

    it('fix #719: a raw or decomposed Rust identifier can rebind the predicate', () => {
        for (const name of ['a\u0301', 'r#a\u0301']) {
            const code = 'fn edit<F>(mut á: F) -> usize where F: FnMut(u64) -> bool { ' +
                'let ' + name + ' = |_:u64| 42u64; EXPR }';
            assert.ok(!conversion(code, 'á(1)'));
        }
    });

    it('fix #722: a shorthand field pattern can rebind a predicate parameter', () => {
        for (const binding of ['f', 'mut f', 'r#f']) {
            const code = 'struct P { f: fn(u64) -> u64 }\n' +
                'fn edit<F>(mut f: F) -> usize where F: FnMut(u64) -> bool { ' +
                'let P { ' + binding + ' } = P { f: |x| x }; EXPR }';
            assert.ok(!conversion(code, 'f(1)'));
        }
    });

    it('fix #722: the parent can suppress the prelude for a child module', () => {
        const check = parent => conversion('fn edit() -> usize { EXPR }', 'true', 'true', new Map(), [], parent);
        assert.ok(check('// no_implicit_prelude\nmod inner;'));
        for (const attr of ['#![no_implicit_prelude]', '#[no_implicit_prelude]',
            '#[cfg_attr(all(), no_implicit_prelude)]']) assert.ok(!check(attr + '\nmod inner;'));
    });

    function addition(code, macro = { type: 'macro', file: 'else.rs', macroScope: { kind: 'mod' } },
        offset = 0, parent = 'mod inner;') {
        const root = parseRevision(code, 'rust');
        assert.ok(!root.hasError);
        const caller = root.descendantsOfType('function_item')[0];
        const call = caller.descendantsOfType('macro_invocation')[0];
        const tokens = call.lastNamedChild;
        const index = {
            symbols: new Map([['matches', [macro]]]),
            files: new Map([['lib.rs', { language: 'rust' }], ['inner.rs', { language: 'rust' }]]),
            _readFile: file => file === 'lib.rs' ? parent : code,
            _getParsedTree: file => file === 'lib.rs' ? parseRevision(parent, 'rust').tree : root.tree,
        };
        return settledRustAddition(index, { name: 'is_one', file: 'inner.rs', sourceSpan: span(caller) }, [
            { name: 'matches', reason: 'macro-scope-unknown', reach: 'call-not-located', span: span(call) },
            { name: 'One', reason: 'call-arguments-unread', reach: 'call-not-located',
                span: { start: tokens.child(4).startIndex + offset, end: tokens.child(7).endIndex } },
        ]);
    }

    it('fix #728: parent lint attributes can reject a newly added private method', () => {
        const code = 'pub enum Choice { One(u32), Two }\n' +
            'impl Choice { fn is_one(&self) -> bool { matches!(*self, Choice::One(..)) } }';
        const check = attr => addition(code, undefined, 0, attr + '\npub mod inner;');
        for (const attr of ['#![deny(dead_code)]', '#[deny(warnings)]', '#![forbid(unused)]',
            '#[cfg_attr(all(), deny(dead_code))]', '#![no_implicit_prelude]']) assert.ok(!check(attr), attr);
        for (const attr of ['// #![deny(dead_code)]', '#![allow(dead_code)]',
            '#![deny(missing_docs)]\n#![allow(dead_code)]']) assert.ok(check(attr), attr);
    });

    it('settles only a complete matches! predicate against the local tuple variant', () => {
        const code = '#[derive(Clone)] enum Choice { One(u32), Two }\n' +
            'impl Choice { fn is_one(&self) -> bool { matches!(*self, Choice::One(..)) } }';
        assert.ok(addition(code));
        for (const edit of [code.replace('One(u32)', 'One'), code.replace('One(u32)', 'Other(u32)'),
            code.replace('One(u32)', '#[cfg(any())] One(u32)'), code.replace('derive(Clone)', 'cfg(any())'),
            code.replace('Choice::', 'Other::'), code.replace('(..)', '(_, _)'), code.replace('bool', 'u64'),
            'use custom::*; ' + code, 'use custom::matches; ' + code, 'emit! {} ' + code,
            '#[cfg(any())] /* gap */ ' + code]) assert.ok(!addition(edit), edit);
        assert.ok(!addition(code, undefined, 1));
        for (const macro of [{}, { macroScope: { kind: 'mod', macroUse: true } },
            { macroScope: { kind: 'mod' }, modifiers: ['macro_export'] }]) {
            assert.ok(!addition(code, { type: 'macro', file: 'else.rs', ...macro }));
        }
    });
});

describe('fix #731: duplicate Rust inherent method bodies', () => {
    const detect = require('../languages').langTraits('rust').duplicateImplementations;
    const base = 'struct A;\nimpl A { fn read(&self) {} }\n';
    function groups(after, before = base) {
        const root = parseRevision(after, 'rust');
        assert.ok(!root.hasError);
        const index = {
            files: new Map([['lib.rs', { language: 'rust' }]]),
            _readFile: () => after, _getParsedTree: () => root.tree,
        };
        return detect({ index, file: 'lib.rs', before });
    }

    it('reports both source locations across impl blocks, including repeated identical bodies', () => {
        const duplicate = base + 'impl A { fn read(&self) {} }';
        assert.deepStrictEqual(groups(duplicate), [[
            { name: 'read', startLine: 2, line: 2, column: 12 },
            { name: 'read', startLine: 3, line: 3, column: 12 },
        ]]);
        assert.strictEqual(groups(base + 'impl A { fn r#read(n: u32) {} }').length, 1);
        assert.strictEqual(groups('struct A; impl A { fn read() {} fn read() {} }', null).length, 1);
        assert.deepStrictEqual(groups(duplicate + '\nfn other() {}', duplicate), []);
    });

    it('keeps trait implementations, distinct types, generics and conditional duplicates separate', () => {
        for (const extra of ['trait T { fn read(&self); } impl T for A { fn read(&self) {} }',
            'struct B; impl B { fn read(&self) {} }', '#[cfg(any())] /* gap */ impl A { fn read(&self) {} }',
            'impl A { #[cfg(any())] fn read(&self) {} }']) assert.deepStrictEqual(groups(base + extra), []);
        assert.deepStrictEqual(groups('struct B<T>(T); impl B<u8> { fn read() {} } impl B<i8> { fn read() {} }'), []);
    });
});

describe('fix #738: Rust method metadata on an unchanged declaration', () => {
    const { stableValues } = require('../core/stable-value');
    const base = 'pub trait T {\n    fn foo(&self) -> u8 { 1 }\n}\nimpl T for u8 {}\npub fn f() -> u8 { 1u8.foo() }\n';
    const deprecate = '#[deprecated(note = "use bar instead", since = "0.2.0")]';
    const edit = (src, attr = deprecate) => src.replace('    fn foo', '    ' + attr + '\n    fn foo');
    function proof(before, after, sibling = '', universe = { opaque: [], textOnly: [] }) {
        const index = {
            root: __dirname,
            files: new Map([['lib.rs', { language: 'rust' }], ['consumer.rs', { language: 'rust' }]]),
            _sourceUniverse: universe,
            _readFile: name => name === 'lib.rs' ? after : sibling,
            _getParsedTree: (_, text) => parseRevision(text, 'rust').tree,
        };
        return stableValues(index, 'lib.rs', before);
    }

    it('matches the exact owner and accepts a single simple attribute line', () => {
        for (const attr of [deprecate, '#[deprecated(since="1",note="try .other()")]', '#[doc(alias("bar"))]', '#[inline]']) {
            assert.deepStrictEqual(proof(base, edit(base, attr)), new Set(['T\0' + 1]));
        }
        const impl = 'struct S<T>(T);\nimpl<T> S<T> {\n    fn foo(&self) {}\n}\n';
        assert.deepStrictEqual(proof(impl, edit(impl, '#[inline]')), new Set(['S\0' + 2]));
        assert.ok(!proof(impl, edit(impl)));
        const flags = '#![doc(test(attr(deny(warnings), allow(deprecated))))]\n';
        assert.ok(proof(flags + base, flags + edit(base)));
        assert.ok(proof(base, edit(base), 'macro_rules! x { () => { #[deny(unused)] fn f() {} }; }'));
    });

    it('keeps strict, conditional, generated and unavailable consumers in review', () => {
        for (const flags of ['#![deny(deprecated)]', '#![r#forbid(r#warnings)]',
            '#![cfg_attr(all(), cfg_attr(all(), forbid(deprecated)))]', '#![expect(deprecated)]',
            '#![doc(test(attr(deny(warnings))))]', 'macro_rules! x { () => { #[deny(warnings)] fn f() {} }; }',
            'macro_rules! x { ($i:ident) => { #[deny($i)] fn f() {} }; }',
            '#[path="read.txt"] mod read;', '#[cfg_attr(all(),path="read.txt")] mod read;',
            'const DATA: &[u8] = include_bytes!("lib.rs");']) {
            assert.ok(!proof(base, edit(base), flags), flags);
        }
        assert.ok(!proof(base, edit(base), '', { opaque: [{}], textOnly: [] }));
        assert.ok(!proof(base, edit(base), '', { opaque: [], textOnly: [{ relativePath: 'another.rs' }] }));
    });

    it('holds changes to the body, stacked attributes, invalid metadata and source positions', () => {
        const nested = base.replace('{ 1 }', '{ #![deprecated] 1 }');
        assert.ok(!proof(nested, edit(nested)));
        assert.ok(!proof(base, edit(base).replace('{ 1 }', '{ false }')));
        assert.ok(!proof(base, edit(base).replace('1u8.foo()', '1u8.bar()')));
        for (const attr of ['#[cfg(any())]', '#[deprecated(note="a",note="b")]',
            '#[doc(alias("foo"))]', '#[doc(alias("bar\\""))]', '#[deprecated(since = 3, note = "wrong")]']) {
            assert.ok(!proof(base, edit(base, attr)), attr);
        }
        for (const src of [edit(base), edit(base, '#[cfg(all())]\n    // gap'),
            base + 'const CHECK: [(); 6] = [(); std::panic::Location::caller().line() as usize];\n',
            '#[attr]\n// gap\n' + base, base + 'const CHECK:[(); 6] = [(); line /* gap */ !() as usize];\n']) {
            assert.ok(!proof(src, edit(src)), src);
        }
    });
});

describe('fix #739: preserve an Option guard and the path it exits together', () => {
    const { materialize, answersFor, detailOf } = require('../eval/run-check-matrix');
    const { rm } = require('./helpers');
    const source = guard => 'pub struct Bag<K> { key: Option<K> }\nimpl<K: PartialEq> Bag<K> {\n' +
        '    pub fn insert(&mut self, next: K) -> Option<K> {\n        loop {\n            ' + guard +
        '\n            self.key = Some(next);\n            return None;\n        }\n        self.key.take()\n    }\n}\n';
    const exit = 'self.key = Some(next); break;';
    const nested = 'if old != next { ' + exit + ' }';
    const a = source('match self.key.take() { None => {} Some(old) => { ' + nested + ' } }');
    const b = source('match self.key.take() { Some(old) if old != next => { ' + exit + ' } _ => {} }');
    const c = source('if let Some(old) = self.key.take() { ' + nested + ' }');
    function check(before, after, ready) {
        const edit = { base: { 'lib.rs': before }, after: { 'lib.rs': after } };
        const dir = materialize(edit);
        try {
            const { worktree, staged } = answersFor(edit, dir);
            assert.strictEqual(detailOf(worktree), detailOf(staged));
            for (const result of [worktree, staged]) {
                assert.strictEqual(result.trust.status, ready ? 'READY_FOR_TOOLCHAIN' : 'REVIEW_REQUIRED', detailOf(result));
            }
        } finally { rm(dir); }
    }

    it('checks both exit forms and a non-Copy binding', () => {
        for (const [before, after] of [[a, b], [b, c], [c, b]]) {
            check(before, after, true);
            const returns = s => s.replace('break;', 'return None;').replace('        self.key.take()', '');
            check(returns(before), returns(after), true);
        }
    });
    it('holds a move into a guard, a different comparison, body or exit, and independent edits', () => {
        const moves = s => s.replace('old != next', 'Some(old).is_none()');
        check(moves(a), moves(b), false);
        check(b, a, false); // introduces a potentially shadowed None
        for (const after of [c.replace('old != next', 'old != None'), c.replace('Some(next)', 'Some(0)'),
            c.replace('break;', 'return Some(next);'), c.replace('take()', 'take(0)'),
            c.replace('        self.key.take()', '        self.key.take(2)')]) check(b, after, false);
        const line = 'const LINE: usize = line!() as usize;\n';
        check(b + line, c + line, false);
        const generated = 'macro_rules! hide { () => {} } hide!();\n';
        check(generated + b, generated + c, false);
    });
});
