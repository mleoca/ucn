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

describe('fix #758: early return from an empty collection in a Rust method', () => {
    const source = 'pub struct Output;\nimpl Output {\n    pub fn fresh() -> Output { Output }\n}\n' +
        'pub struct Builder { entries: Vec<u8> }\nimpl Builder {\n' +
        '    pub fn run(&self) -> Result<Output, ()> {\n        Ok(Output)\n    }\n}\n';
    const guard = 'if self.entries.is_empty() {\n            return Ok(Output::fresh());\n        }\n        ';
    function run(src, ready, files, edit = guard) {
        compare(src, src.replace('Ok(Output)', edit + 'Ok(Output)'), ready, files);
    }

    it('requires an available, ordinary inherent constructor of the success type', () => {
        run(source, true);
        run(source.replace('-> Output', '-> Self'), true);
        for (const prefix of ['unsafe ', 'async ']) run(source.replace('fn fresh', prefix + 'fn fresh'), false);
        run(source.replace('fresh()', 'fresh<T>()'), false);
        run(source.replace('pub fn fresh', '#[cfg(any())] pub fn fresh'), false);
        run(source.replace('{ Output }', '{ #![cfg(any())] Output }'), false);
        run(source.replace('impl Output {', 'impl Output { #![cfg(any())]'), false);
        run(source.replace('-> Output { Output }', '-> usize { 4 }'), false);
        run(source.replace('entries:', '#[cfg(any())] entries:'), false);
        run(source.replace('pub struct Builder', '#[repr(packed)] pub struct Builder'), false);
        run(source, false, {}, guard.replace('entries', 'absent'));
        run(source + 'impl Output { pub fn is_empty(&self) -> bool {false} }\n', false, {}, guard.replace('fresh', 'bad'));
    });

    it('rejects prelude shadows and by-value trait dispatch in another module', () => {
        // An item declared below the guard is in scope throughout its block.
        for (const local of ['static Ok: usize = 0;', 'union Output { field: u8 }']) {
            const original = source.replace('Ok(Output)', local + '\n        std::result::Result::Ok(crate::Output)');
            compare(original, original.replace(local, guard + local), false);
        }
        const macro = 'mod h { macro_rules! vec { () => { static Ok: usize = 0; } } pub(crate) use vec; } use h::vec;\n';
        const original = macro + source.replace('Ok(Output)', 'vec![];\n        std::result::Result::Ok(crate::Output)');
        compare(original, original.replace('vec![]', guard + 'vec![]'), false);
        run('mod h { macro_rules! item { ($m:ident) => { $m!() as usize } } pub(crate) use item; }\n' +
            source + 'const N: [u8; 12] = [0; h::item!(line)];\n', false);
        run('type Vec<T> = Option<T>;\n' + source, false);
        run('use std::option::Option as Vec;\n' + source, false);
        run('mod a { pub trait Read { fn is_empty(self) -> usize; }\n' +
            'impl Read for Vec<u8> { fn is_empty(self) -> usize { 1 } } }\nuse a::Read;\n' + source, false);
        run('mod a { macro_rules! def { ($n:ident) => { pub trait Read { fn $n(self) -> usize; }\n' +
            'impl Read for Vec<u8> { fn $n(self) -> usize { 1 } } } } def!(is_empty); }\nuse a::Read;\n' + source, false);
        run('mod a { macro_rules! def { ($o:ident . $m:ident) => { pub trait Read { fn $m(self) -> usize; }\n' +
            'impl Read for Vec<u8> { fn $m(self) -> usize { 1 } } } } def!(v.is_empty); }\nuse a::Read;\n' + source, false);
        run(source + 'const N: [u8; 11] = [0; line!() as usize];\n', false);
    });

    it('accepts isolated Cargo codegen flags and rejects lint settings', () => {
        const flags = '[target.x86_64-unknown-linux-musl]\nrustflags = [\n  "-C", "target-feature=+crt-static",\n]\n';
        run(source, true, { '.cargo/config.toml': flags });
        run(source, false, { '.cargo/config.toml': flags + '[build]\nrustflags = ["-Dwarnings"]\n' });
        run(source, false, { '.cargo/config.toml': flags, '.cargo/config': '[build]\nrustflags = ["-Dwarnings"]\n' });
    });
});

describe('fix #762: unverified Rust associated functions', () => {
    it('sends an unanswered call on a local struct to review even when no other call needs checking', () => {
        const base = 'pub struct Data;\nimpl Data {\n    pub fn good() -> Self { Data }\n' +
            '    pub fn read() -> Self {\n        Data\n    }\n}\n';
        for (const expression of ['Data::absent()', 'Self::absent::<usize>()', 'Data::const()', 'Data::value()']) {
            const source = base.replace('impl Data {', 'impl Data {\n    const value: Self = Data;\n    pub fn r#const() -> Self { Data }');
            const result = compare(source, source.replace('        Data\n', '        ' + expression + '\n'), false);
            const item = result.changed.find(r => r.name === 'read');
            assert.strictEqual(item.reviewGuide.reason, 'associated-function-unverified');
            assert.strictEqual(item.outgoingReview[0].role, 'verdict');
        }
    });
});
