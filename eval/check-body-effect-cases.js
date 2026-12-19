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
