'use strict';

require('./helpers/fixture-git').useFixtureGit();
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { rm } = require('./helpers');
const { materialize, answersFor, detailOf } = require('../eval/run-check-matrix');

function compare(before, after, ready, files) {
    const change = { base: { 'lib.rs': before, ...files }, after: { 'lib.rs': after } };
    const dir = materialize(change);
    try {
        const { worktree, staged } = answersFor(change, dir);
        assert.strictEqual(detailOf(worktree), detailOf(staged));
        for (const result of [worktree, staged]) {
            assert.strictEqual(result.trust.status, ready ? 'READY_FOR_TOOLCHAIN' : 'REVIEW_REQUIRED', detailOf(result));
            if (ready) assert.ok(result.changed.every(c => !c.orphan && !c.sites && !c.outgoingReview));
        }
        return worktree;
    } finally { rm(dir); }
}

describe('fix #749: distinguish Rust declaration moves and method documentation from new code', () => {
    const call = 'pub fn read() -> i32 { alpha::get() }\n';
    const before = (attr = '') => attr + 'mod alpha;\nmod beta;\nmod gamma;\n' + call;
    const after = (attr = '') => 'mod beta;\nmod gamma;\n' + attr + 'mod alpha;\n' + call;
    const files = { 'alpha.rs': 'pub fn get() -> i32 { 4 }\n', 'beta.rs': '', 'gamma.rs': '' };
    const cfg = '#[cfg(not(test))]\n';

    it('moves complete adjacent declarations including their own cfg', () => {
        for (const attr of ['', cfg]) compare(before(attr), after(attr), true, files);
        compare(before(cfg), after('#[cfg(test)]\n'), false, files);
    });

    it('keeps external and internal macro_use order sensitive', () => {
        const exports = 'macro_rules! id { () => { 4 } }\n' + files['alpha.rs'];
        for (const inner of [false, true]) {
            const attr = inner ? '' : '#[macro_use]\n';
            compare(before(attr), after(attr), false, {
                ...files, 'alpha.rs': (inner ? '#![macro_use]\n' : '') + exports,
                'beta.rs': 'pub fn f() -> i32 { id!() }\n',
            });
        }
    });

    it('preserves the import obligation when a module was renamed', () => {
        const result = compare(before(), after().replace('mod alpha;', 'mod delta;'), false, files);
        assert.ok(result.changed.some(c => c.reasons.includes('import-removed-still-used')));
    });

    const source = (doc = '') => 'struct A;\nfn id(x: i32) -> i32 { x }\nmacro_rules! methods {\n' +
        '    () => {\n        impl A {\n' + doc + '            fn value(x: i32) -> i32 { id(x) }\n' +
        '        }\n    }\n}\nmethods!();\npub fn run() -> i32 { A::value(1) }\n';
    const doc = '            /// Return the value.\n';
    it('admits only a prose line on a literal method of an impl in the transcriber', () => {
        compare(source(), source(doc), true);
        compare(source(), source(doc).replace('id(x)', 'id("x")'), false);
        compare(source(), source(doc + '            #[cfg(test)]\n'), false);
        compare(source(), source().replace('() =>', '(\n' + doc + '    ) =>'), false);
        compare(source(), source('            /// [missing]\n'), false);
        compare(source(), source(doc.replace('\n', '\r \n')), false);
    });

    it('rejects line-sensitive constants even outside the macro', () => {
        const guard = 'const N: [u8; 12] = [0; line!() as usize];\n';
        compare(source() + guard, source(doc) + guard, false);
    });
});
