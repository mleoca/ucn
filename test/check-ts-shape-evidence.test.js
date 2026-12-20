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

    it('keeps declarations that interrupt an overload group in review', () => {
        const before = 'export class Api {\n  run(x:number):number;\n  // implementation\n  run(x:number){return x;}\n}\n';
        for (const field of ['score?: number;', 'static flag = 1;']) {
            const after = before.replace('  run(x:number){', '  ' + field + '\n  run(x:number){');
            compare({ before, after, ready: false });
        }
    });

    it('an importer can observe an optional member through the exported value', () => {
        compare({ before: api, after: insert(api, 'rate?(): number;'), ready: false,
            extra: { 'use.ts': 'import { item } from "./lib";\n' + mapped } });
    });
});

describe('fix #676: concrete TypeScript member implementations', () => {
    function inspect(before, after, assertRows, file = 'lib.ts') {
        const change = { base: { 'marker.ts': 'export const flag = 1;\n', ...(before && { [file]: before }) },
            after: { [file]: after } };
        const dir = materialize(change);
        try {
            const { worktree, staged } = answersFor(change, dir);
            assert.strictEqual(detailOf(worktree), detailOf(staged));
            assert.deepStrictEqual(worktree.actions, staged.actions);
            for (const result of [worktree, staged]) {
                const actions = result.actions.filter(a => a.kind === 'duplicate_implementation');
                assertRows(result, actions);
            }
        } finally { rm(dir); }
    }

    const score = '  score() { return 1; }';
    const wrap = methods => ['class Price {', ...methods, '}', 'export const version = 1;', ''].join('\n');
    const review = (result, actions) => {
        assert.strictEqual(result.trust.status, 'REVIEW_REQUIRED');
        assert.strictEqual(actions.length, 1);
        assert.match(actions[0].message, /lib\.tsx?:2:\d+, lib\.tsx?:3:\d+/);
        assert.ok(result.changed.some(item => item.reasons.includes('duplicate-implementation')));
    };

    it('shows both locations when an added body looks like a modified method', () => {
        inspect(wrap([score]), wrap([score, score.replace('1', '2')]), review);
    });

    it('retains the evidence even when duplicate identical bodies coalesce', () => {
        inspect(wrap([score]), wrap([score, score]), review);
        inspect(wrap(['  constructor() {}']), wrap(['  constructor() {}', '  constructor() {}']), review);
    });

    it('checks a newly added file and lexical private names', () => {
        const hidden = score.replace('score', 'static #score');
        inspect(null, wrap([hidden, hidden.replace('1', '2')]), review, 'lib.tsx');
    });

    it('recognizes a repeated accessor and the same literal key in a method pair', () => {
        const getter = score.replace('score', 'get score');
        inspect(wrap([getter]), wrap([getter, getter.replace('1', '2')]), review);
        const object = methods => ['export const item = {', ...methods, '};', ''].join('\n');
        inspect(object([score + ',']), object([score + ',', score.replace('score', '["score"]')]), review);
    });

    it('keeps legal overloads, accessor pairs, distinct owners and class sides separate', () => {
        const before = wrap([score]);
        const after = wrap([
            score, '  static score() { return 2; }',
            '  get cost() { return 1; }', '  set cost(value: number) {}',
            '  label(x: string): string;', '  label(x: number): string;',
            '  label(x: string | number) { return String(x); }',
        ]) + 'class Other { score() { return 1; } }\n' +
            'interface Rating { rate(x: number): number; rate(x: string): number; }\n' +
            'abstract class A { abstract rate(x: number): number; abstract rate(x: string): number; }\n';
        inspect(before, after, (result, actions) => {
            assert.strictEqual(actions.length, 0);
            assert.ok(result.changed.every(row => !row.reasons.includes('duplicate-implementation')));
        });
    });

    it('does not re-report an unchanged conflict after an unrelated edit', () => {
        const before = wrap([score, score.replace('1', '2')]);
        inspect(before, before.replace('version = 1', 'version = 2'), (result, actions) => {
            assert.strictEqual(actions.length, 0);
        });
    });
});

describe('fix #699: primitive results of complete TypeScript implementations', () => {
    // All uses, including the final return, must still type check. A
    // widened return alone cannot settle the local declarations or calls.
    for (const [label, before, prior, next, broken] of [
        ['a nullable receiver checked before a wider early exit',
            'type Row = { name: string };\nexport function trim(row: Row | null, skip: boolean) {\n' +
            '  if (!row) return "";\n  return row.name.trim();\n}\n',
            '!row', '!row || !skip', '!row && !skip'],
        ['narrowing by a union tag',
            'type Event = {tag: "start"; id: number} | {tag: "end"; note: string};\n' +
            'export function report(e: Event) {\n  if (e.tag === "start") return "";\n  return e.note.trim();\n}\n',
            '=== "start"', '!== "end"', '=== "end"'],
        ['both sides of a key test',
            'type Event = {id: number} | {cost: number};\nexport function price(e: Event) {\n' +
            '  if ("id" in e) return e.id;\n  return e.cost;\n}\n',
            'return e.id', 'return Math.max(0, e.id)', 'return Math.max(0, e.cost)'],
        ['a copy of a readonly array',
            'export function format(queue: readonly string[]) {\n  const values = queue.slice();\n' +
            '  return values.reverse().join();\n}\n',
            'queue.slice()', 'queue.slice(-2)', 'queue'],
        ['the accumulator binding and callback result',
            'export function show(points: number[]) {\n  const n = points.reduce((a, b) => a + b, 0);\n  return n.toFixed();\n}\n',
            'a + b, 0', 'a + Math.min(b, 5), 0', 'a + b, ""'],
        ['required record fields',
            'export function normalize(amount: number) {\n  const data = {amount};\n  return data.amount.toFixed();\n}\n',
            '{amount}', '{amount: amount / 10}', '{other: amount / 10}'],
        ['typed positional defaults',
            'export function trim(n: string, count?: number) {\n  const end = count === undefined ? 2 : count;\n' +
            '  return n.slice(0, end);\n}\n',
            'count === undefined ? 2 : count', 'count ?? 3', 'count ?? null'],
        ['primitive arguments into a closed helper',
            'function clean(name: string) { return name.trim(); }\nexport function show(n: number) {\n' +
            '  const value = String(n);\n  return clean(value);\n}\n',
            'String(n)', 'n.toFixed(2)', 'Math.min(n, 2)'],
        ['a spread still has a fixed tuple type',
            'function sub(a: number, b: number) { return a - b; }\nexport function calc(a: number, b: number) {\n' +
            '  const pair: [number, number] = [a, b];\n  return sub(...pair);\n}\n',
            'pair: [number, number] = [a, b]', 'pair = [b, a] as const', 'pair = [b, a]'],
    ]) it(label, () => {
        compare({ before, after: before.replace(prior, next), ready: true });
        compare({ before, after: before.replace(prior, broken), ready: false });
    });

    const source = 'export function print(n: number) {\n  return n.toFixed(2);\n}\n';
    const extra = { 'use.ts': 'import { print } from "./lib";\nexport const width: number = print(1).length;\n' };
    it('applies to TSX and rejects a different widened result', () => {
        compare({ file: 'lib.tsx', before: source, after: source.replace('2', '1'), ready: true });
        compare({ before: source, after: source.replace('n.toFixed(2)', 'n + 1'), extra, ready: false });
    });

    it('requires unaugmented, unshadowed and unambiguous calls', () => {
        const after = source.replace('2', '1');
        compare({ before: source, after, ready: false, extra: { ...extra,
            'extra.ts': 'export {};\ndeclare global {interface Number {toFixed(n: 1): never}}\n',
        } });
        for (const prefix of ['export function print(n: number): string;\n', 'const String = (x: number) => x;\n',
            'const Str\\u0069ng = (x: number) => x;\n']) {
            compare({ before: prefix + source, after: prefix + source.replace('n.toFixed(2)', 'String(n)'), extra, ready: false });
        }
        for (const edit of ['n.toFixed<string>(1)', 'n.toFixed(1, 2)', 'n.toFixed("1")', 'Math.min(n, missing)']) {
            compare({ before: source, after: source.replace('n.toFixed(2)', edit), ready: false });
        }
    });
});

describe('fix #701: inspect the consumers of a modified public member', () => {
    const before = 'export class Port {\n  constructor(public name: string) {}\n  display() { return this.name; }\n}\n';
    const after = before.replace('public ', 'public readonly ');
    const use = 'import { Port } from "./lib";\nconst port = new Port("input");\n';
    it('allows readonly when consumers only project scalar values', () => {
        compare({ before, after, extra: { 'app.ts': use + 'export const name = port.name;\n' }, ready: true });
    });
    it('withholds readonly on assignments, escaping instances and aliases', () => {
        for (const suffix of ['port.name = "x";', 'port["name"] = "x";', 'export const other = port;',
            'type Alias = Port;', 'export const { name } = port;']) {
            compare({ before, after, extra: { 'app.ts': use + suffix + '\n' }, ready: false });
        }
        const write = s => s.replace('return this.name;', 'this.name = "x";');
        compare({ before: write(before), after: write(after), ready: false });
        compare({ before, after: after.replace('public', 'private'), extra: { 'app.ts': use + 'port.name;\n' }, ready: false });
    });
    const options = 'export interface Data {\n  key: string;\n  slot?: number;\n}\n' +
        'export function read(data: Data) { return data.key; }\n';
    const wider = options.replace('number;', 'number | "last";');
    const extra = { 'app.ts': 'import {read} from "./lib";\nexport const label = read({key: "x"});\n' };
    it('allows an unused optional scalar input to widen while another field is read', () => {
        compare({ before: options, after: wider, extra, ready: true });
    });
    it('keeps new obligations, changed output types and outside observers', () => {
        compare({ before: options, after: wider.replace('slot?', 'slot'), extra, ready: false });
        const returns = s => s.replace('data.key', 'data.slot');
        compare({ before: returns(options), after: returns(wider), extra, ready: false });
        compare({ before: options, after: wider, extra: { ...extra, 'observer.ts':
            'import {Data} from "./lib";\nexport const run = (d: Data) => d.slot?.toFixed();\n' }, ready: false });
    });
});

describe('fix #705: punctuation and indirect receivers in TypeScript proofs', () => {
    it('requires every operand, including those inside a nested call', () => {
        const before = 'export function show(n: number) { return String(n); }\n';
        const extra = { 'app.ts': 'import { show } from "./lib"; export const x = show(1);\n' };
        for (const edit of ['n.toFixed(,2)', 'String(Math.min(n,,2))', 'n.toFixed(,)']) {
            compare({ before, after: before.replace('String(n)', edit), extra, ready: false });
        }
        compare({ before, after: before.replace('String(n)', 'n.toFixed(1,)'), extra, ready: true });
    });

    it('counts writes reached through new.target before accepting readonly', () => {
        const before = 'export class Box {\n constructor(public id: number){\n  new.target.prototype.id = 3;\n }\n}\n';
        compare({ before, after: before.replace('public id', 'public readonly id'), ready: false });
    });
});

describe('fix #710: broad string fallbacks and readonly tuple results', () => {
    const text = 'export function title(raw: string) {\n  return raw.trim().toLowerCase();\n}\n';
    const consumer = { 'use.ts': 'import {title} from "./lib";\nexport const size: number = title("a").length;\n' };
    const fallback = text.replace('();', '() || "untitled";');
    it('checks a plain string fallback on a broad call result in both directions', () => {
        compare({ before: text, after: fallback, extra: consumer, ready: true });
        compare({ file: 'lib.tsx', before: fallback, after: text, extra: consumer, ready: true });
        for (const edit of ['null', '0', 'missing', '"\\1"']) {
            compare({ before: text, after: fallback.replace('"untitled"', edit), extra: consumer, ready: false });
        }
        compare({ before: text, after: fallback.replace('trim()', 'trim(1)'), extra: consumer, ready: false });
        compare({ before: text, after: fallback.replace('raw.trim().toLowerCase()', 'Math.round(0)'),
            extra: consumer, ready: false });
        compare({ before: text, after: fallback.replace('toLowerCase', 'toUpperCase'), extra: { ...consumer,
            'other.ts': 'export {};\ndeclare global {interface String {toUpperCase(): number}}\n',
        }, ready: false });
    });

    const bounds = 'export function bounds(name: string, low: number, high: number, open: boolean) {\n' +
        '  return [name, low, high, open] as const;\n}\n';
    const tuple = { 'use.ts': 'import {bounds} from "./lib";\n' +
        'export const box: readonly [string, number, number, boolean] = bounds("x", 1, 2, false);\n' };
    const rounded = bounds.replace('low, high', 'Math.floor(low), Math.ceil(high)');
    it('compares each readonly position and allows a trailing comma', () => {
        compare({ before: bounds, after: rounded, extra: tuple, ready: true });
        compare({ before: rounded, after: rounded.replace('floor(low)', 'round(low,)').replace('open]', 'open,]'),
            file: 'lib.tsx', extra: tuple, ready: true });
        for (const after of [rounded.replace(' as const', ''), rounded.replace(', open]', ']'),
            rounded.replace('name, Math.floor(low)', 'low, name'), rounded.replace('low), Math', 'low),, Math')]) {
            compare({ before: bounds, after, extra: tuple, ready: false });
        }
    });

    it('checks unary calls, shadowing and augmentation before accepting tuple elements', () => {
        for (const edit of ['round()', 'round(,low)', 'round(low, high)', 'round(name)', 'round(missing)',
            'round<number>(low)', 'unknown(low)']) {
            compare({ before: bounds, after: rounded.replace('floor(low)', edit), extra: tuple, ready: false });
        }
        const shadow = s => s.replace('name: string', 'Math: string').replace('[name,', '[Math,');
        compare({ before: shadow(bounds), after: shadow(rounded), extra: tuple, ready: false });
        compare({ before: bounds, after: rounded, extra: { ...tuple,
            'other.ts': 'export {};\ndeclare global {interface Math {floor(x: number): string}}\n',
        }, ready: false });
    });

    it('keeps literal subtypes and aliases visible to retained consumers', () => {
        const extra = { 'use.ts': 'import {bounds} from "./lib";\n' +
            'export const low: 0 = bounds("x", 1, 2, false)[1];\n' };
        compare({ before: bounds.replace('low, high', '0, high'), after: rounded, extra, ready: false });
        const local = bounds.replace('return [name, low', 'const start = 0;\n  return [name, start');
        compare({ before: local, after: local.replace('start = 0', 'start = Math.round(low)'), extra, ready: false });
    });
});

describe('fix #718: preserve a constant through a TypeScript namespace re-export', () => {
    const hub = 'export * as values from "./value.js";\nexport * from "./consume.js";\n';
    const extra = {
        'index.ts': hub,
        'value.ts': 'export const hint: number = 1;\n',
        'consume.ts': 'export function take(n: number) { return n; }\n',
    };
    const header = 'import * as hub from "./index.js";\n';
    const invoke = v => 'export function invoke(): number { return hub.take(' + v + '); }\n';
    const left = header + invoke('hub.values.hint');
    const right = header + 'import * as src from "./value.js";\n' + invoke('src.hint');

    for (const [label, before, after, ready, more] of [
        ['a direct value import', left, right, true],
        ['fix #734: a new type reference', left, '/// <reference types="missing" />\n' + right, false],
        ['fix #735: a decorative divider', left + '////////////\n', right + '////////////\n', true],
        ['a re-export instead', right, left, true],
        ['a type import', left, right.replace('import * as src', 'import type * as src'), false],
        ['a type re-export', right, left, false, { 'index.ts': hub.replace('export * as', 'export type * as') }],
        ['a different member', left, right.replace('src.hint', 'src.other'), false],
        ['a different module', left, right.replace('value.js', 'other.js'), false,
            { 'other.ts': 'export const hint: string = "one";\n' }],
        ['a parameter hiding the import', ...[left, right].map(s =>
            s.replace('invoke()', 'invoke(src: { hint: string })')), false],
        ['a second edit in the argument list', left, right.replace('src.hint', 'src.hint, 2'), false],
        ['a surviving use of the removed import', right + 'export const saved = src.hint;\n',
            left + 'export const saved = src.hint;\n', false],
    ]) it(label, () => compare({ before, after, extra: { ...extra, ...more }, ready }));

    for (const [label, changed, ready] of [
        ['an independent export', { 'value.ts': extra['value.ts'] + 'export const other = 1;\n' }, true],
        ['a changed constant', { 'value.ts': 'export const hint: string = "one";\n' }, false],
        ['fix #727: an invalid numeric addition', { 'value.ts': extra['value.ts'] + 'export const other = 010;\n' }, false],
        ['a mismatched integer kind', { 'value.ts': extra['value.ts'] + 'export const other: number = 1n;\n' }, false],
        ['fix #733: a comment cannot hide an annotation', {
            'value.ts': extra['value.ts'] + 'export const other: /*note*/ string = 1;\n',
        }, false],
        ['a conflicting regex type', { 'value.ts': extra['value.ts'] + 'export const other: RegExp = /ok/;\n' }, false],
        ['fix #721: a duplicate export', {
            'value.ts': extra['value.ts'] + 'const other = "oops"; export { other as hint };\n',
        }, false],
        ['a different callee', { 'consume.ts': 'export function take(n: string) { return 1; }\n' }, false],
        ['a changed path', { 'index.ts': hub.replace('export * as', 'export type * as') }, false],
    ]) it(label, () => {
        const input = {
            base: { ...extra, 'entry.ts': left }, after: { ...changed, 'entry.ts': right },
        };
        const dir = materialize(input);
        try {
            const { worktree, staged } = answersFor(input, dir);
            assert.strictEqual(detailOf(worktree), detailOf(staged));
            assert.strictEqual(worktree.changed.find(item => item.name === 'invoke').verdict === 'ready', ready);
        } finally { rm(dir); }
    });
});

describe('fix #721: conflicts at the caller or another export-star contributor', () => {
    const header = 'import * as hub from "./index.js";\n';
    const invoke = v => 'export function invoke(): number { return hub.take(' + v + '); }\n';
    const before = header + invoke('hub.values.hint');
    const after = header + 'import * as src from "./value.js";\n' + invoke('src.hint');
    for (const [label, change] of [
        ['a duplicate entry export', { 'entry.ts': after + 'export { invoke };\n' }],
        ['an ambiguous star export', { 'another.ts': 'const x = 1; export { x as take };\n' }],
        ['an ambiguous namespace export', { 'another.ts': 'export * as take from "./value.js";\n' }],
    ]) it(label, () => {
        const input = {
            base: {
                'index.ts': 'export * as values from "./value.js";\nexport * from "./consume.js";\n' +
                    'export /* public */ * from "./another.js";\n',
                'value.ts': 'export const hint: number = 1;\n',
                'consume.ts': 'export function take(n: number) { return n; }\n',
                'another.ts': 'export {};\n', 'entry.ts': before,
            },
            after: { 'entry.ts': after, ...change },
        };
        const dir = materialize(input);
        try {
            const { worktree, staged } = answersFor(input, dir);
            assert.strictEqual(detailOf(worktree), detailOf(staged));
            assert.strictEqual(worktree.changed.find(item => item.name === 'invoke').verdict, 'review');
        } finally { rm(dir); }
    });
});

it('fix #727: an export added beside a retained TypeScript constant must be independent', () => {
    const header = 'import * as hub from "./index.js";\n';
    const invoke = v => 'export function invoke(): number { return hub.take(' + v + '); }\n';
    const value = 'export const hint: RegExp = /a/;\n';
    const base = {
        'index.ts': 'export * as values from "./value.js";\nexport * from "./consume.js";\n',
        'consume.ts': 'export function take(n: RegExp) { return n.source.length; }\n',
        'value.ts': value, 'entry.ts': header + invoke('hub.values.hint'),
    };
    for (const [pattern, ready, more] of [
        ['/b/', true], ['/(/', false], ['/[z-a]/', false], ['/a/gg', false],
        ['/b/', false, { 'forward.ts': 'export * from "./value.js";\nexport * from "./other.js";\n',
            'other.ts': 'const v = 2; export { v as oth\\u0065r };\n' }],
    ]) {
        const input = {
            base: { ...base, ...more },
            after: {
                'value.ts': value + 'export const other: RegExp = ' + pattern + ';\n',
                'entry.ts': header + 'import * as src from "./value.js";\n' + invoke('src.hint'),
            },
        };
        const dir = materialize(input);
        try {
            const { worktree, staged } = answersFor(input, dir);
            assert.strictEqual(detailOf(worktree), detailOf(staged));
            assert.strictEqual(worktree.changed.find(i => i.name === 'invoke').verdict === 'ready', ready, pattern);
        } finally { rm(dir); }
    }
});

it('fix #732: sharing a namespace route still checks every exported member', () => {
    const source = direct => 'import * as hub from "./index.js";\n' +
        (direct ? 'import * as src from "./value.js";\n' : '') +
        ['good', 'unknown', 'last'].map(key => 'export function ' + key + '(): number { return hub.take(' +
            (direct ? 'src' : 'hub.values') + '.' + key + '); }\n').join('');
    const input = {
        base: {
            'index.ts': 'export * as values from "./value.js";\nexport * from "./consume.js";\n',
            'consume.ts': 'export function take(n: number) { return n; }\n',
            'value.ts': 'export const good: number = 1;\nexport const unknown = 2;\nexport const last: number = 3;\n',
            'entry.ts': source(false),
        },
        after: { 'entry.ts': source(true) },
    };
    const dir = materialize(input);
    try {
        const { worktree, staged } = answersFor(input, dir);
        assert.strictEqual(detailOf(worktree), detailOf(staged));
        assert.deepStrictEqual(Object.fromEntries(worktree.changed.map(i => [i.name, i.verdict])),
            { good: 'ready', unknown: 'review', last: 'ready' });
    } finally { rm(dir); }
});

describe('fix #973: TypeScript literals joined into a declared string', () => {
    const make = values => 'const parts: string = [\n  ' + values + '\n].join("|");\n' +
        'export const expression = new RegExp(parts); // initial pattern\n';
    const before = make('"a", "b",');
    const extra = { 'use.ts': 'import {expression} from "./lib";export const ok=expression.test("other");\n' };

    it('widens dense string arrays before the unchanged member lookup', () => {
        const after = make('"a", // literal\n  "b", "c\\\\d",').replace('initial pattern', 'extended pattern');
        for (const file of ['lib.ts', 'lib.tsx']) compare({ file, before, after, extra, ready: true });
        const global = 'export {}; declare global { interface Array<T> { join(s: string): T } }';
        compare({ before, after, extra: { ...extra, 'custom.ts': global }, ready: false });
    });

    it('holds changes to element types, density, literal validity, directives and other code', () => {
        const next = make('"x"');
        for (const after of [
            ...['', '"a",,', '"a",undefined', '"a",1', '"a", ...other', '"a", missing',
                '"a", "\\01"', '"a", "\\u{110000}"', '"a", // @ts-ignore\n unknown'].map(make),
            next.replace('.join', '.map'), next.replace('.join', '?.join'), next.replace('"|"', '2'),
            next.replace(': string', ''), next.replace('initial pattern', '@ts-expect-error'),
            next.replace('RegExp(parts)', 'RegExp(missing)'),
        ]) compare({ before, after, extra, ready: false });
    });
});

describe('fix #740: standalone TypeScript record arrays', () => {
    const a = '{ name: "red", count: 1, active: true }';
    const b = '{ name: "blue", count: 2, active: false }';
    const local = rows => 'export const entries = () => {\n    const data = [' + rows + '];\n' +
        '    return data.map(r => [r.name.toLowerCase(), r.count.toFixed(), r.active.valueOf()]);\n};\n';
    const exported = rows => 'export const data = [' + rows + '];\n';
    it('widens only identical, mutable row shapes, preserving every other statement', () => {
        for (const code of [local, exported]) {
            compare({ before: code(a), after: code(b + ', ' + a + ','), ready: true });
            compare({ before: code(a + ', ' + b), after: code(b), ready: true });
            for (const row of [b.replace('2', '"two"'), b.replace('name', 'label'), ',' + b, '...others',
                b.replace('2', 'missing()'), b.replace('2', '2 as const'), b.replace('2', '2, count: 3')]) {
                compare({ before: code(a), after: code(row), ready: false });
            }
        }
        compare({ before: local(a), after: local(b).replace('toFixed()', 'toFixed(false)'), ready: false });
    });
    it('keeps moved diagnostics under review for all block directive line endings', () => {
        for (const separator of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
            const code = rows => '/* comment' + separator + ' * @ts-expect-error */\nexport const data = [' +
                rows + ']; const n: number = data[0].name;\n';
            compare({ before: code(a), after: code('\n' + b + ',\n'), ready: false });
        }
    });
    it('compares the logical lines and unusual whitespace a directive crosses', () => {
        for (const sep of ['\r', '\u2028', '\u2029']) {
            const code = gap => '// @ts-ignore\nexport const data = [' + gap + a + ']; const n: number = data[0].name;\n';
            compare({ before: code(''), after: code(sep), ready: false });
        }
        for (const c of ['\u00a0', '\ufeff', '\f', '\v']) {
            const code = gap => '// @ts-expect-error\n' + gap + 'const n: number = "bad";\n';
            compare({ before: code('\n' + c + ' '), after: code(' ' + c + '\n'), ready: false });
        }
    });
    it('fix #743: a block directive beside code still affects the next line', () => {
        for (const directive of ['@ts-ignore', '@ts-expect-error']) {
            const prefix = '/* ' + directive + ' */ export const data = [\n';
            const suffix = a + ']; const n: number = data[0].name;\n';
            compare({ before: prefix + suffix, after: prefix + b + ',\n' + suffix, ready: false });
        }
    });
    it('retains tuple literals, contextual restrictions and mixed rows', () => {
        for (const code of [local, exported]) {
            for (const edit of [s => s.replace('];', '] as const;'), s => s.replace('];',
                '] satisfies { name: "red", count: number, active: boolean }[];'),
            s => s.replace('data =', 'data: { name: "red", count: number, active: boolean }[] =')]) {
                compare({ before: edit(code(a)), after: edit(code(b)), ready: false });
            }
            compare({ before: code(a), after: code(a + ', ' + b.replace('active: false', 'note: "ok"')), ready: false });
        }
    });
});

describe('fix #747: local TypeScript dictionaries with an open, optional key set', () => {
    const source = (items, {
        keys = 'Known | (string & {})', value = 'string', suffix = '?',
        read = 'names[key] ?? key', generic = '',
    } = {}) => 'type Known = "red" | "green";\n' +
        'export const lookup: () => (key: string) => string = ' + generic + '() => {\n' +
        '    const names: { [K in ' + keys + ']' + suffix + ': ' + value + '; } = { ' + items + ' };\n' +
        '    return key => ' + read + ';\n};\n';
    const a = 'red: "R"', b = a + ', blue: "B"';
    it('checks both initializers against the declared type, including every field of a record', () => {
        for (const keys of ['Known | (string & {})', 'string']) {
            compare({ before: source(a, { keys }), after: source(b, { keys }), ready: true });
            compare({ before: source(b, { keys }), after: source(a, { keys }), ready: true, file: 'lib.tsx' });
        }
        const entries = items => source(items, {
            value: '{ label: string; tag: "x" | "y" }', read: 'names[key]?.label ?? key',
        });
        const before = entries('red: { label: "R", tag: "x" }');
        compare({ before, after: entries('blue: { label: "B", tag: "y" }'), ready: true });
        for (const row of ['label: "B"', 'label: "B", tag: "z"', 'label: "B", tag: "x", extra: 1',
            'label: "B", unknown: "x"', 'label: "B", tag: undefined']) {
            compare({ before, after: entries('blue: { ' + row + ' }'), ready: false });
        }
    });
    it('retains unresolved keys, restrictions, duplicate spellings and unrelated edits', () => {
        for (const row of ['blue: 1', 'blue: missing()', 'red: "R", red: "r"', 'red: "R", \\u0072ed: "r"',
            'red: "R", "red": "r"', '...other', 'red: "\\xZZ"', '__proto__: "abc"', 'red: "R", ☃: "B"']) {
            compare({ before: source(a), after: source(row), ready: false });
        }
        for (const opts of [{ keys: 'Known', read: 'names.red ?? key' },
            { keys: 'string as "red"', read: 'names.red ?? key' }, { value: '"R"' }]) {
            compare({ before: source(a, opts), after: source(b, opts), ready: false });
        }
        const restricted = { value: 'K extends "green" ? "G" : string' };
        compare({ before: source(a, restricted), after: source('green: "B"', restricted), ready: false });
        const required = { suffix: '' };
        compare({ before: source(a + ', green: "G"', required), after: source(b, required), ready: false });
        for (const opts of [{ value: 'string & {readonly brand: unique symbol}' },
            { keys: 'T | (string & {})', generic: '<T extends string>' }]) {
            compare({ before: source('', opts), after: source(b, opts), ready: false });
        }
        compare({ before: source(a), after: source(b, { read: 'names[key]?.toFixed() ?? key' }), ready: false });
    });
});

describe('fix #747: changed TypeScript template text and private predicate patterns', () => {
    it('widens uncontextualized string templates with the same direct operands only', () => {
        const template = (text, head = 'const f = (s: string) => ', tail = '') =>
            'export interface Box<out T> { readonly x: T }\n' +
            head + '`' + text + '`' + tail + ';\nexport const g: string = f("x");\n';
        const start = 'left ${s}', end = 'right\n${s}';
        compare({ before: template(start), after: template(end), ready: true });
        for (const bad of ['right ${missing}', 'right ${s.toFixed()}', '\\xZZ ${s}', 'right ${s}${s}']) {
            compare({ before: template(start), after: template(bad), ready: false });
        }
        const typed = 'const f: (s: string) => `left ${string}` = (s) => ';
        compare({ before: template(start, typed), after: template(end, typed), ready: false });
        const literal = ' as const; const consume: `left ${string}` = f("x")';
        compare({ before: template(start, undefined, literal), after: template(end, undefined, literal), ready: false });
        compare({ before: template(start), after: template(end).replace('f("x")', 'f(1)'), ready: false });
    });

    it('requires a module-private, non-stateful regex used only for boolean tests', () => {
        const code = (pattern, flags = 'i', extra = '') => 'const re = /' + pattern + '/' + flags + ';\n' +
            'export function matches(s: string) { return re.test(s); }\n' + extra;
        const before = code('abc');
        compare({ before, after: code('^a(;\\s*[a-zA-Z0-9\\-]+\\=([^;]+))*$'), ready: true });
        for (const pattern of ['(abc', '[z-a]', '[a-\\-]', 'abc\\1', 'a{9,3}', '(?<part>foo)',
            '*abc', '\\xZZ', 'a\u2028b']) {
            compare({ before, after: code(pattern), ready: false });
        }
        for (const flags of ['ii', 'd', 'g', 'q']) compare({ before, after: code('def', flags), ready: false });
        for (const extra of ['export { re };', 'export const copy = { re };', 'export const m = re.exec("s");',
            'export const p = "abc".match(re);', 'export const escaped = r\\u0065;']) {
            compare({ before: code('abc', 'i', extra), after: code('def', 'i', extra), ready: false });
        }
        compare({ before, after: code('def').replace('.test(s)', '.test(1)'), ready: false });
    });
});

describe('fix #757: TypeScript guard edits with retained calls', () => {
    const spread = [
        'const collect = (tag: string, ...args: string[]): string => args.join(tag)',
        'export function show(input: string|string[]): string {',
        '  let items',
        '  const x = input',
        '  items = Array.isArray(x) ? x : [x]',
        '  return collect("-", ...items)',
        '}', '',
    ].join('\n');
    const guard = text => text.replace('Array.isArray(x) ? x : [x]', 'x !== undefined ? (Array.isArray(x) ? x : [x]) : []');

    it('accepts zero extra arguments only for a retained homogeneous rest target', () => {
        for (const file of ['lib.ts', 'lib.tsx']) compare({ file, before: spread, after: guard(spread), ready: true });
        for (const after of [
            guard(spread).replace(': []', ': [42]'),
            guard(spread).replace('x !== undefined', 'missing !== undefined'),
            guard(spread).replace('string[]', 'number[]'),
            guard(spread).replace('...items)', '...items, 42)'),
        ]) compare({ before: spread, after, ready: false });
    });

    it('declines tuple, generic, escaped, shadowed and otherwise observed alternatives', () => {
        for (const before of [
            'const {u:undefined} = {u:1}\n' + spread,
            spread.replace('show(input:', 'show(undefined: number, input:'),
            spread.replace('show(input:', 'show(und\\u0065fined: number, input:'),
            spread.replace('...args: string[]', '...args: [...string[]]'),
            spread.replace('(tag:', '<T extends string>(tag:').replace('...args: string[]', '...args: T[]'),
            spread.replaceAll('items', 'it\\u0065ms'),
            spread.replace('  let items', '  const Array = { isArray: globalThis.Array.isArray }\n  let items'),
            spread.replace('  return collect', '  const other = items\n  return collect'),
        ]) compare({ before, after: guard(before), ready: false });
        compare({ before: spread, after: guard(spread), ready: false,
            extra: { 'global.ts': 'interface ArrayConstructor { isArray(value: unknown): boolean; }\n' } });
    });

    const lookup = [
        'function use(x: string): void {}',
        'export function copy(o: object, keys: string[]): void {',
        '  for (const key of keys) {',
        '    const d = Object.getOwnPropertyDescriptor(o, key)!;',
        '    if (!d.enumerable) continue;',
        '    use(d.value);',
        '  }',
        '}', '',
    ].join('\n');
    const skip = text => text.replace(')!;', ');\n    if (!d) continue;');
    const chain = text => text.replace(')!;', ');').replace('!d.enumerable', '!d?.enumerable');

    it('preserves the non-null descriptor type on the remaining path only', () => {
        for (const after of [skip(lookup), chain(lookup)]) compare({ before: lookup, after, ready: true });
        for (const after of [
            lookup.replace(')!;', ');'),
            skip(lookup).replace('if (!d)', 'if (d)'),
            chain(lookup).replace('d?.enumerable', 'd?.unavailable'),
            skip(lookup).replace('use(d.value)', 'use(d.get)'),
            chain(lookup).replace('const d =', 'const other ='),
        ]) compare({ before: lookup, after, ready: false });
        for (const before of [
            lookup.replace('use(d.value)', 'use(() => d.value)'),
            lookup.replace('use(d.value)', 'const item: typeof d = d; use(d.value)'),
            lookup.replace('const d =', 'const Object = globalThis.Object; const d ='),
        ]) compare({ before, after: chain(before), ready: false });
    });

    it('a lifted literal exclusion needs a stable general string parameter', () => {
        const source = [
            'function emit(s: string | null): void {}',
            'export function update(key: string, value: unknown): void {',
            '  if (value === null || value === undefined) { return }',
            '  if (typeof value === "function") {',
            '    if (!key.startsWith("on") && key !== "skip") { throw new Error(`bad ${key}`) }',
            '    return',
            '  }',
            '  emit(key)',
            '}', '',
        ].join('\n');
        const move = text => text.replace('if (value ===', 'if (key === "skip" || value ===')
            .replace(' && key !== "skip"', '');
        compare({ before: source, after: move(source), ready: true });
        compare({ before: source, after: move(source), ready: true,
            extra: { 'codes.ts': 'export enum Code { Error = 1 }\n' } });
        for (const before of [
            source.replace('key: string', 'key: "skip" | "emit"'),
            source.replace('  emit(key)', '  key = "emit"\n  emit(key)'),
        ]) compare({ before, after: move(before), ready: false });
        compare({ before: source, after: move(source).replace('emit(key)', 'emit(value)'), ready: false });
    });

    it('fix #765: a lifted filter cannot widen a narrowed argument on the throw path', () => {
        const source = [
            'function narrow(k: string): k is "skip" | "ok" { return k === "skip" || k === "ok" }',
            'function make(row: {key: "ok"}) { return row.key }',
            'function tag(parts: TemplateStringsArray, k: "ok") { return k }',
            'function message(k: "bad ok") { return k }',
            'function emit(s: string | null): void {}',
            'export function update(key: string, value: unknown): void {',
            '  if (value === null || value === undefined) { return }',
            '  if (narrow(key)) {',
            '    if (!key.startsWith("on") && key !== "skip") {',
            '      throw EXPR',
            '    }',
            '    return',
            '  }',
            '  emit(key)',
            '}', '',
        ].join('\n');
        for (const expr of [
            'make({key})', 'make({k\\u0065y})', 'tag`bad ${key}`', 'message(`bad ${key}`)',
            'new Error(message(`bad ${key}`))', 'new Error(tag`bad ${key}`)',
            'new Error(`bad ${key}`)',
        ]) {
            const shadow = expr === 'new Error(`bad ${key}`)' ? 'class Error { constructor(s: "bad ok") {} }\n' : '';
            const before = shadow + source.replace('EXPR', expr);
            const after = before.replace('if (value ===', 'if (key === "skip" || value ===')
                .replace(' && key !== "skip"', '');
            compare({ before, after, ready: false });
        }
    });
});

describe('fix #763: a settled outgoing call cannot validate a new guard', () => {
    const before = [
        'function use(x: string): void {}',
        'export function example(arg: string): void {',
        '    if (arg === "exit") return',
        '    use(arg)',
        '}', '',
    ].join('\n');
    it('checks names and scalar method reads in the changed condition itself', () => {
        for (const [condition, ready] of [
            ['missing === "exit"', false],
            ['"exit" === missing', false],
            ['arg === "exit" || unknownFlag !== 0', false],
            ['arg.noSuch("exit")', false],
            ['arg.length()', false],
            ['arg.endsWith("exit")', true],
            ['arg === "other"', true],
        ]) compare({ before, after: before.replace('arg === "exit"', condition), ready });
    });
});

describe('fix #795: checker directives identify the enclosing declaration across revisions', () => {
    const { parseRevision, moduleChange } = require('../core/change-kinds');
    const { langTraits } = require('../languages');
    const changed = (a, b, language = 'typescript') => {
        const read = text => ({ root: parseRevision(text, language) });
        return moduleChange(read(a), read(b), langTraits(language)).checkingChanged;
    };
    const ts = (name, marked) => [
        'function ' + name + '() {', '  function nested() {',
        ...(marked ? ['    // @ts-ignore'] : []),
        '    use(value);', '  }', '}',
    ].join('\n') + '\n';

    it('does not renumber the target when unrelated scopes are inserted or reordered', () => {
        const target = ts('target', true);
        assert.strictEqual(changed(target, ts('other', false) + target), false);
        assert.strictEqual(changed(ts('other', false) + target, target + ts('other', false)), false);
        assert.strictEqual(changed(target, ts('renamed', true)), true);
    });

    it('separates identical siblings and nested scopes in different parents', () => {
        for (const second of ['first', 'second']) {
            const before = ts('first', true) + ts(second, false);
            const after = ts('first', false) + ts(second, true);
            assert.strictEqual(changed(before, after), true);
            assert.strictEqual(changed(after, before), true);
        }
    });

    it('keeps the complete header, even when the last parameter changes in a long signature', () => {
        const parameters = Array.from({ length: 256 }, (_, i) => 'input' + i).join(', ');
        const code = 'def f(' + parameters + '):\n' + '    use(input0)  # type: ignore\n'.repeat(2);
        assert.strictEqual(changed(code, code.replace('input255', 'other'), 'python'), true);
        assert.strictEqual(changed(code, 'def other(): pass\n' + code, 'python'), false);
    });
});
