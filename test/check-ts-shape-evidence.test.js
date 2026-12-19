'use strict';

require('./helpers/fixture-git').useFixtureGit();
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { rm } = require('./helpers');
const { materialize, answersFor, detailOf } = require('../eval/run-check-matrix');

function compare({ file = 'lib.ts', before, after, extra, ready }) {
    const change = { base: { [file]: before, ...extra }, after: { [file]: after } };
    const dir = materialize(change);
    try {
        const { worktree, staged } = answersFor(change, dir);
        assert.strictEqual(detailOf(worktree), detailOf(staged));
        for (const result of [worktree, staged]) {
            assert.strictEqual(result.trust.status === 'READY_FOR_TOOLCHAIN', ready, detailOf(result));
            if (!ready) assert.ok(['REVIEW_REQUIRED', 'BLOCKED'].includes(result.trust.status));
        }
    } finally { rm(dir); }
}

describe('fix #671: prove a structural addition together with its typed literals', () => {
    const api = 'class Api {\n  run(): number { return 0; }\n}\nconst calc = () => 2;\n' +
        'export const item: Api = { run: () => 1 };\n';
    const contract = api.replace('class Api', 'interface Api').replace(': number { return 0; }', ': number;');
    const member = 'rate(): number { return 1; }';
    const mapped = 'export const keys: Record<keyof typeof item, number> = { run: 1 };\n';
    const spread = value => api.replace('const calc = () => 2;', 'const partial = { rate: () => ' + value + ' };')
        .replace('{ run:', '{ ...partial, run:');
    const insert = (before, change) => before.replace('  run()', '  ' + change + '\n  run()');
    const implement = (before, change) => insert(before, change).replace('run: () => 1', 'run: () => 1, rate: calc');
    const constructor = 'export const ctor: typeof Api = class Other { run() { return 0; } };\n';

    for (const [label, before, change, ready, edit = insert, file = 'lib.ts'] of [
        ['a compatible referenced function in TSX', api, member, true, implement, 'lib.tsx'],
        ['a function with an incompatible result', api.replace('() => 2', '() => "two"'), member, false, implement],
        ['a static method does not permit an excess instance key', api, 'public static ' + member, false, implement],
        ['an interface with a second literal still missing the member',
            contract + 'export const old: Api = { run: () => 1 };\n', 'rate(): number;', false, implement],
        ['a mapped type observes the updated literal', contract + mapped, 'rate(): number;', false, implement],
        ['a spread source supplies the required method', spread('2'), member, true],
        ['a spread supplies the wrong result', spread('"two"'), member, false],
        ['an optional field is required to fit when present', spread('2'), 'rate?: number;', false],
        ['a built-in constructor key cannot become a field', api, 'static name = 0;', false],
        ['a constructor value does not owe a lexical private name', api + constructor, 'static #' + member, true],
        ['a declared private member changes the constructor type', api + constructor, 'private static ' + member, false],
        ['a private method must implement its own annotation', api, 'static #rate(): string { return 0; }', false],
    ]) it(label, () => compare({ before, after: edit(before, change), ready, file }));

    it('a property addition cannot cover a simultaneous change of a different property', () => {
        compare({ before: api, after: implement(api, member).replace('run: () => 1', 'run: () => "one"'), ready: false });
    });

    it('an importer can observe an optional member through the exported value', () => {
        compare({ before: api, after: insert(api, 'rate?(): number;'), ready: false,
            extra: { 'use.ts': 'import { item } from "./lib";\n' + mapped } });
    });
});
