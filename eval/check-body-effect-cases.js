/** A deleted call and the retained local or handler that depended on it. */
'use strict';

const lines = (...rows) => rows.join('\n') + '\n';
const go = (...body) => lines('package m', '', 'func use(x int) {}', '', 'func f(a int) int {',
    '\tvar count = a + 1', ...body, '\treturn a', '}');
const java = (...body) => lines('public class Lib {',
    '    static void pause() throws InterruptedException {}', '    static int run() {',
    '        try {', ...body, '            return 1;', '        } catch (InterruptedException ex) {',
    '            return 0;', '        }', '    }', '}');

module.exports = [
    { id: 'body-effect-go-remove-last-use', lang: 'go', expect: 'break', answer: 'REVIEW_REQUIRED',
        detail: 'f:modified=review(local-use-removed)',
        base: { 'go.mod': 'module example.com/m\n\ngo 1.21\n', 'a.go': go('\tuse(count)') },
        after: { 'a.go': go() } },
    { id: 'body-effect-go-keep-other-use', lang: 'go', expect: 'clean', answer: 'READY_FOR_TOOLCHAIN',
        detail: 'f:modified=ready',
        base: { 'go.mod': 'module example.com/m\n\ngo 1.21\n', 'a.go': go('\tuse(count)', '\t_ = count') },
        after: { 'a.go': go('\t_ = count') } },
    { id: 'body-effect-java-remove-last-throwing-call', lang: 'java', expect: 'break', answer: 'REVIEW_REQUIRED',
        detail: 'run:modified=review(try-call-removed)',
        base: { 'Lib.java': java('            pause();') },
        after: { 'Lib.java': java() } },
    { id: 'body-effect-java-keep-throwing-call', lang: 'java', expect: 'clean', answer: 'READY_FOR_TOOLCHAIN',
        detail: 'run:modified=ready',
        base: { 'Lib.java': java('            pause();', '            Thread.sleep(1);') },
        after: { 'Lib.java': java('            Thread.sleep(1);') } },
    // The remaining call keeps the handler reachable. The outgoing review
    // still checks its changed context when two identical calls become one.
    { id: 'body-effect-java-keep-identical-call', lang: 'java', expect: 'clean', answer: 'REVIEW_REQUIRED',
        detail: 'run:modified=review(outgoing-call-unverified)',
        base: { 'Lib.java': java('            pause();', '            pause();') },
        after: { 'Lib.java': java('            pause();') } },
];

// A changed local can affect an unchanged return or a later comparison.
// Controls keep the type, change a different name, or rewrite the reader.
function flowEdit(id, lang, base, after, expect, reason) {
    const file = 'lib.' + lang;
    return {
        id: 'body-effect-' + id, lang, expect,
        base: { [file]: base }, after: { [file]: after },
        answer: reason ? 'REVIEW_REQUIRED' : 'READY_FOR_TOOLCHAIN',
        detail: reason ? `f:modified=review(${reason})` : 'f:modified=ready',
    };
}
const tsBinding = 'export function f(): number {\n  const n = 1;\n  return n;\n}\n';
const pyBinding = 'def f() -> int:\n    n = 1\n    return n\n';
const tsGuard = 'export function f(k: "a" | "b"): number {\n  if (k === "b") return 2;\n  return 1;\n}\n';
const pyGuard = 'def f(x: int | None, y: int) -> int:\n    if x is None:\n        return 0\n    return y\n';
module.exports.push(
    flowEdit('ts-number', 'ts', tsBinding, tsBinding.replace('1', '2'), 'clean'),
    flowEdit('py-number', 'py', pyBinding, pyBinding.replace('1', '2'), 'clean'),
    flowEdit('py-float', 'py', pyBinding, pyBinding.replace('1', '1.5'), 'break', 'literal-type-changed'),
    flowEdit('ts-boolean', 'ts', tsBinding, tsBinding.replace('1', 'false'), 'break', 'literal-type-changed'),
    flowEdit('ts-reader-rewritten', 'ts', tsBinding, tsBinding.replace('1', '"s"').replace('return n;', 'return n.length;'), 'clean'),
    flowEdit('py-unrelated-guard', 'py', pyGuard, pyGuard.replace('is None', 'is not None'), 'clean'),
    flowEdit('ts-nonexit', 'ts', tsGuard, tsGuard.replace('  if', '  if (k !== "a") { void k; }\n  if'), 'clean'),
    flowEdit('ts-early-exit', 'ts', tsGuard, tsGuard.replace('  if', '  if ("b" === k) { return 0; }\n  if'), 'break', 'guard-changed'),
);
