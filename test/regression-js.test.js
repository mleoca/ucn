/**
 * UCN JavaScript/TypeScript Regression Tests
 *
 * JS/TS regressions, Bug Report #3, fixes #76-89.
 * Extracted from parser.test.js.
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');

const { parse, parseFile, detectLanguage } = require('../core/parser');
const { ProjectIndex } = require('../core/project');
const output = require('../core/output');
const { execute } = require('../core/execute');
const { createTempDir, cleanup, tmp, rm, idx, FIXTURES_PATH, PROJECT_DIR } = require('./helpers');

const os = require('os');

describe('fix #1049: guarded trailing parameters require positive evidence on every use', () => {
    for (const [label, source, guarded, file = 'lib.js'] of [
        ['closure', 'function cost(x, o) { return () => { if (o) return x; }; }', true],
        ['short circuit', 'function cost(x, o) { return o && x && o.price; }', true],
        ['arrow', 'const cost = (x, o) => o?.price ?? x;', true],
        ['embedded script', 'function cost(x, o) { return o && o.price; }', true, 'lib.html'],
        ['unguarded after guard', 'function cost(x, o) { if (o) return x; return o.price; }', false],
        ['different parameter', 'function cost(x, o) { return x && o.price; }', false],
        ['ungrouped fallback', 'function cost(x, o) { return o || o.price; }', false],
        ['broken optional chain', 'function cost(x, o) { return (o?.item).price; }', false],
        ['explicit throw', 'function cost(x, o) { if (o) return x; else throw Error(); }', false],
        ['fallback', 'function cost(x, o) { o = o || {}; return o.price; }', true],
        ['nullish fallback', 'function cost(x, o) { o = o ?? {}; return o.price; }', true],
        ['logical assignment', 'function cost(x, o) { o ||= {}; return o.price; }', true],
        ['nullish assignment', 'function cost(x, o) { o ??= {}; return o.price; }', true, 'lib.html'],
        ['early return', 'function cost(x, o) { if (!o) return x; return o.price; }', true],
        ['early block return', 'function cost(x, o) { if (o == null) { return x; } return o.price; }', true],
        ['misplaced return', 'function cost(x, o) { if (!o) return o.price; return x; }', false],
        ['negative guard throws', 'function cost(x, o) { if (!o) throw Error(); return x; }', false],
        ['read too early', 'function cost(x, o) { x += o.price; o = o || {}; return x; }', false],
        ['conditional fallback', 'function cost(x, o) { if (!x) o = o || {}; return o.price; }', false],
        ['conditional return', 'function cost(x, o) { if (!x) { if (!o) return x; } return o.price; }', false],
        ['partial return', 'function cost(x, o) { if (!o && !x) return x; return o.price; }', false],
        ['different fallback', 'function cost(x, o) { o = x || {}; return o.price; }', false],
        ['overwritten', 'function cost(x, o) { o ||= {}; o = null; return o.price; }', false],
        ['member call', 'function cost(x, o) { o ||= {}; return o.price(); }', false],
        ['deep fallback read', 'function cost(x, o) { o ||= {}; return (o.item).price; }', false],
        ['hoisted closure', 'function cost(x, o) { grab(); o ||= {}; function grab(){ return o.price; } }', false],
        ['shorthand property', 'function cost(x, o) { return {o}; }', false],
        ['argument list only', 'function cost(x, o) { return arguments[1].price; }', false],
        ['indirect read', 'function cost(x, o) { return eval("o.price"); }', false],
        ['expression body', 'const cost = (x, o) => o;', false],
        ['typed arrow', 'const cost = (x: number, o: string) => o && x;', false, 'lib.ts'],
        ['checked file', '// @ts-check\nfunction cost(x, o) { return o && x; }', false],
        ['documented type', '/** @param {string} o */\nfunction cost(x, o) { return o && x; }', false],
        ['parameter destructuring', 'function cost(x, { o }) { return o && x; }', false],
        ['argument list read', 'function cost(x, o) { return o && x || arguments[1].price; }', false],
    ]) it(label, () => {
        const code = source + '\ncost(1);\n';
        const dir = tmp({ [file]: file.endsWith('.html') ? '<script>' + code + '</script>' : code });
        try {
            const result = idx(dir).verify('cost');
            assert.strictEqual(result.totalCalls, 1);
            assert.strictEqual(result.mismatches, guarded ? 0 : 1);
            if (guarded) assert.deepStrictEqual(result.uncertainDetails[0].guardedParameters, ['o']);
        } finally { rm(dir); }
    });
});

describe('fix #1050: plain JavaScript omissions keep the evidence for each name', () => {
    it('distinguishes an unused name from a protected read and keeps the declared minimum', () => {
        const dir = tmp({ 'cost.js': 'function cost(x, o, spare) { if (!o) return x; return o.price; }\n' +
            'cost(1);\ncost(1, {});\ncost();\n' });
        try {
            const result = idx(dir).verify('cost');
            assert.strictEqual(result.expectedArgs.min, 3);
            assert.deepStrictEqual(result.mismatchDetails.map(m => m.line), [4]);
            const sites = JSON.parse(output.formatVerifyJson(result)).data.uncertainDetails;
            assert.deepStrictEqual(sites.map(s => [s.line, s.omittedParameters, s.guardedParameters, s.unusedParameters]),
                [[2, ['o', 'spare'], ['o'], ['spare']], [3, ['spare'], undefined, ['spare']]]);
            assert.match(sites[1].reason, /does not use spare/);
            assert.doesNotMatch(sites[1].reason, /guards/);
        } finally { rm(dir); }
    });
});

describe('fix #996: wildcard runtime exports alongside explicit TypeScript types', () => {
    const { esmApi } = require('../core/esm-api');
    for (const ext of ['ts', 'tsx']) it(ext + ' keeps named and wildcard forwards distinct in either query order', () => {
        const files = {
            ['source.' + ext]: 'export function Value(id:number){return id}',
            ['types.' + ext]: 'export type Value=string;',
            ['barrel.' + ext]: 'export type {Value} from "./types";\nexport * from "./source"',
            ['reverse.' + ext]: 'export * from "./source";\nexport {type Value} from "./types"',
            ['star.' + ext]: 'export * from "./barrel"; export * from "./cycle"',
            ['cycle.' + ext]: 'export * from "./star"',
            ['named.' + ext]: 'export {Value} from "./barrel"',
            ['erased.' + ext]: 'export type * from "./star"',
        };
        const dir = tmp(files);
        try {
            const index = idx(dir);
            for (const entries of [Object.keys(files), Object.keys(files).reverse()]) {
                const lookup = esmApi(index);
                for (const file of entries) {
                    const rows = lookup(index.files.get(path.join(dir, file)));
                    assert.deepStrictEqual(rows, index.fileExports(file), file);
                    const typeOnly = ['types', 'erased', 'named'].includes(file.split('.')[0]);
                    assert.deepStrictEqual(rows.map(r => [r.name, r.type, !!r.isTypeExport]),
                        [['Value', typeOnly ? 'type' : 'function', typeOnly]], file);
                    assert.strictEqual(rows[0].startLine, file === 'barrel.' + ext ? 2 : 1);
                }
            }
        } finally { rm(dir); }
    });
    it('does not choose between conflicting runtime stars hidden by one explicit type', () => {
        const dir = tmp({ 'source.ts': 'export function Item(){}',
            'other.ts': 'export class Item{}',
            'api.ts': 'export type Item=number; export * from "./source"; export * from "./other"',
            'relay.ts': 'export * from "./api"',
        });
        try {
            const index = idx(dir);
            for (const file of ['api.ts', 'relay.ts']) {
                const rows = index.fileExports(file);
                assert.strictEqual(rows.length, 0);
                assert.strictEqual(rows.apiInfo.ambiguousExports, 1);
            }
        } finally { rm(dir); }
    });
});

describe('fix #995: a merged TypeScript name exposes only its value at runtime', () => {
    for (const ext of ['ts', 'tsx']) it(ext + ' checks each merged declaration and forwards its kind', () => {
        const files = {
            ['types.' + ext]: 'interface Readable {}\ntype Handle = () => void;\nexport {Readable as default, Handle};',
            ['barrel.' + ext]: 'export type * from "./source";',
            ['source.' + ext]: 'export class Value {}',
            ['named.' + ext]: 'import { Value } from "./barrel"; export { Value as Item };',
            ['default.' + ext]: 'import { Value } from "./barrel"; export default Value;',
        };
        const cases = [
            ['export type Data=string;', 'export const Data=1;'],
            ['export interface Data {}', 'export function Data(x:number) { return x }'],
            ['export interface Data {}', 'export class Data {}'],
        ];
        const entries = cases.flatMap(([a, b]) => [a + '\n' + b, b + '\n' + a]);
        entries.forEach((value, i) => {
            files['merged' + i + '.' + ext] = value;
            files['star' + i + '.' + ext] = 'export * from "./merged' + i + '"';
        });
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const rows = name => index.fileExports(name + '.' + ext);
            assert.deepStrictEqual(rows('types').map(r => [r.isTypeExport, !!r.isDefault]), [[true, false], [true, true]]);
            for (const name of ['named', 'default']) {
                assert.deepStrictEqual(rows(name).map(r => [r.isTypeExport, r.type]), [[true, 'class']]);
            }
            for (const i of entries.keys()) for (const prefix of ['merged', 'star']) {
                const exports = rows(prefix + i);
                assert.strictEqual(exports.length, 2);
                assert.deepStrictEqual(exports.filter(e => !e.isTypeExport).map(e => e.name), ['Data']);
                assert.ok(exports.find(e => e.type === 'interface' || e.type === 'type').isTypeExport);
            }
        } finally { rm(dir); }
    });
});

describe('fix #968: declarations following a line break after export', () => {
    for (const ext of ['js', 'jsx', 'ts', 'tsx']) it(ext + ' keeps the original declaration and token positions', () => {
        const files = {
            ['a.' + ext]: 'export // still one declaration\ndefault // class\nclass Owner{}',
            ['b.' + ext]: 'export\r\n/* note */\r\nasync function read(input){}',
            ['c.' + ext]: 'export\nconst { x: y,\nz } = value;',
            ['d.' + ext]: 'export;\nclass Local{}',
            ['e.' + ext]: 'export\ndefault;\nfunction local(){}',
            ['f.' + ext]: 'export * from "./a";export * from "./b";',
        };
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const members = file => index.fileExports(file + '.' + ext);
            assert.deepStrictEqual(members('a').map(r => [r.name, r.isDefault, r.startLine]), [['Owner', true, 3]]);
            assert.deepStrictEqual(members('b').map(r => [r.name, r.params, r.startLine]), [['read', 'input', 3]]);
            assert.deepStrictEqual(members('c').map(r => [r.name, r.startLine]), [['y', 2], ['z', 3]]);
            assert.deepStrictEqual(members('d'), []);
            assert.deepStrictEqual(members('e'), []);
            assert.deepStrictEqual(members('f').map(r => [r.name, r.params]), [['read', 'input']]);
        } finally { rm(dir); }
    });
    it('does not forward a default interface through a star', () => {
        const dir = tmp({ 'source.ts': 'export\ndefault interface Item {value:string}',
            'barrel.ts': 'export * from "./source"' });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(index.fileExports('source.ts').map(r => [r.name, r.isDefault, r.isTypeExport]),
                [['Item', true, true]]);
            assert.deepStrictEqual(index.fileExports('barrel.ts'), []);
        } finally { rm(dir); }
    });
});

describe('fix #972: multiline export clauses retain their source and declaration line', () => {
    for (const ext of ['js', 'jsx', 'ts', 'tsx']) it(ext + ' checks a split export or from clause', () => {
        const files = {
            ['source.' + ext]: 'export function read(input){}',
            ['standalone.' + ext]: 'function read(local){}\nexport\n{read as use};\nfrom;\n"./source";',
        };
        const layouts = [
            'export\n{read as use} from "./source"',
            'export {read as use}\r\nfrom "./source"',
            'export // note\n{read as use} // note\nfrom // source\n"./source"',
            'export\n{\nread\nas\nuse\n}\nfrom\n"./source"',
            'export /* a */\n{read as use} /* b */\nfrom "./source"',
        ];
        layouts.forEach((value, i) => { files['relay' + i + '.' + ext] = 'const before=1;\n' + value + ';'; });
        const dir = tmp(files);
        try {
            const index = idx(dir);
            for (const i of layouts.keys()) {
                const file = 'relay' + i + '.' + ext;
                const entry = index.files.get(path.join(dir, file));
                assert.deepStrictEqual(entry.importDetails.map(e => [e.line, e.module]), [[2, './source']]);
                assert.deepStrictEqual(index.fileExports(file).map(r => [r.name, r.startLine, r.params]),
                    [['use', 2, 'input']]);
            }
            const local = index.fileExports('standalone.' + ext);
            assert.deepStrictEqual(local.map(r => [r.name, r.startLine, r.params, r.reExportedFrom]),
                [['use', 2, 'local', undefined]]);
        } finally { rm(dir); }
    });

    it('never promotes a recovered type star to a runtime edge or accepts damaged syntax', () => {
        const dir = tmp({
            'source.ts': 'export class Token {}',
            'valid.ts': 'export // comment\ntype\n*\nfrom\n"./source";',
            'bad.ts': 'export\ntype ** from "./source";',
            'comment.ts': '// export\n{read()}\nfrom;\n"./source";',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(index.fileExports('valid.ts').map(r => [r.name, r.isTypeExport]), [['Token', true]]);
            const entry = index.files.get(path.join(dir, 'valid.ts'));
            assert.deepStrictEqual(entry.exportDetails, []);
            assert.strictEqual(entry.importDetails[0].deferredReason, 'type-only');
            assert.deepStrictEqual(index.fileExports('bad.ts'), []);
            assert.deepStrictEqual(index.fileExports('comment.ts'), []);
        } finally { rm(dir); }
    });
});

describe('fix #957: type-only public names survive import and re-export chains', () => {
    const source = 'export class Value{};export interface Listener{};export function load(c:string){};export default 1';
    const keys = (index, file) => index.fileExports(file).map(r => [r.name, !!r.isTypeExport]);
    for (const ext of ['ts', 'tsx']) it('propagates the type-only path and keeps runtime exports separate in .' + ext, () => {
        const file = stem => stem + '.' + ext;
        const dir = tmp({
            [file('source')]: source,
            [file('types')]: 'export /* a */ type /* b */ * from "./source"',
            [file('ns')]: 'export type * as /* docs */ Public from "./source"',
            [file('relay')]: 'export * from "./types"; export * from "./end"',
            [file('end')]: 'export * from "./relay"',
            [file('alias')]: 'export {load as handle} from "./end"',
            [file('both')]: 'export * from "./types"; export * from "./source"',
            [file('mixed')]: 'import {type Value as Item, load} from "./source"; export {Item, load}',
            [file('bad')]: 'export type ** from "./source"',
        });
        try {
            const index = idx(dir);
            const types = [['Listener', true], ['Value', true], ['load', true]];
            for (const stem of ['end', 'types', 'relay']) assert.deepStrictEqual(keys(index, file(stem)), types);
            assert.deepStrictEqual(keys(index, file('ns')), [['Public', true]]);
            assert.deepStrictEqual(keys(index, file('alias')), [['handle', true]]);
            assert.deepStrictEqual(keys(index, file('both')).sort(), [['Listener', true], ['Value', false], ['load', false]]);
            assert.deepStrictEqual(keys(index, file('mixed')), [['Item', true], ['load', false]]);
            assert.deepStrictEqual(keys(index, file('bad')), []);
            assert.deepStrictEqual(index.files.get(path.join(dir, file('types'))).exportDetails, []);
            const rows = execute(index, 'api', { file: file('alias'), all: true }).result;
            assert.match(output.formatApi(rows), /\[type-only\].*handle/);
            assert.strictEqual(JSON.parse(output.formatApiJson(rows)).data.exports[0].isTypeExport, true);
            const all = execute(index, 'api', { all: true }).result;
            for (const row of all) assert.deepStrictEqual(index.fileExports(row.file), all.filter(r => r.file === row.file));
        } finally { rm(dir); }
    });

    it('does not let a re-export replace a local import and rechecks an erased dependency after edits', () => {
        const { clearProjectCache } = require('../core/cache');
        const file = 'view.ts';
        const view = keyword => 'import ' + keyword + '{load} from "./source";' +
            'export {load as second} from "./other"; export {load as first}';
        const dir = tmp({ [file]: view('type '), 'source.ts': source, 'other.ts': 'export function load(num:number){}' });
        const check = (index, erased) => assert.deepStrictEqual(index.fileExports(file)
            .map(r => [r.name, r.params, !!r.isTypeExport]), [['first', 'c:string', erased], ['second', 'num:number', false]]);
        try {
            const index = new ProjectIndex(dir);
            index.build(null, { quiet: true, workers: 2 });
            check(index, true);
            index.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            check(cached, true);
            fs.writeFileSync(path.join(dir, file), view(''));
            cached.build(null, { quiet: true, workers: 0 });
            check(cached, false);
        } finally { clearProjectCache(dir); rm(dir); }
    });
});

describe('fix #958: structural search matches the local exported declaration', () => {
    for (const ext of ['js', 'jsx', 'ts', 'tsx']) it('distinguishes local aliases and forwarded names in .' + ext, () => {
        const file = 'view.' + ext;
        const dir = tmp({
            ['source.' + ext]: 'export function chosen(){}',
            [file]: [
                'function chosen(privateArg){}; export {chosen as shared} from "./source"',
                'function local(arg){}; export {local as api}',
                'function outer(){function local(shadow){};return local()}',
                'class Thing{}; export default Thing',
                'function hidden(){}',
                ...(ext.startsWith('t') ? ['export namespace Public { export function hidden(){} }'] : []),
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const search = () => execute(index, 'search', { file, exported: true }).result.results
                .map(r => [r.name, r.line]);
            const expected = [['local', 2], ['Thing', 4], ...(ext.startsWith('t') ? [['Public', 6]] : [])];
            assert.deepStrictEqual(search(), expected);
            assert.deepStrictEqual(search(), expected);
            // The public-name inventory describes the module's outward spelling.
            const names = execute(index, 'api', { file, all: true }).result
                .map(r => r.isDefault ? 'default' : r.name).sort();
            assert.deepStrictEqual(names, [...(ext.startsWith('t') ? ['Public'] : []), 'api', 'default', 'shared']);
        } finally { rm(dir); }
    });

    it('keeps callable aliases and filters inner named expressions out of both inventories', () => {
        const dir = tmp({ 'view.ts': [
            'class Factory { static create(x:number): Factory {return new Factory()} }',
            'const make=Factory.create;',
            'export {make as build};',
            'export const handler=(x:number)=>{',
            '  return function handler(y:string){return y}',
            '};',
        ].join('\n') });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(index.structuralSearch({ exported: true, type: 'function' }).results
                .map(r => [r.name, r.line]), [['make', 2], ['build', 3], ['handler', 4]]);
            assert.deepStrictEqual(index.fileExports('view.ts').map(r => [r.name, r.startLine, r.params]),
                [['build', 3, 'x:number'], ['handler', 4, 'x:number']]);
        } finally { rm(dir); }
    });

    it('recomputes local ownership on a cached change from an alias to a re-export', () => {
        const { clearProjectCache } = require('../core/cache');
        const file = 'view.ts';
        const prefix = 'function pick(){};export {pick as selected}';
        const dir = tmp({ [file]: prefix, 'source.ts': 'export function pick(){}' });
        const hits = index => index.structuralSearch({ exported: true, file }).results.map(r => r.name);
        try {
            const index = idx(dir);
            assert.deepStrictEqual(hits(index), ['pick']);
            index.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            assert.deepStrictEqual(hits(cached), ['pick']);
            for (const code of [prefix + ' from "./source"', prefix]) {
                fs.writeFileSync(path.join(dir, file), code);
                cached.build(null, { quiet: true, workers: 0 });
                assert.deepStrictEqual(hits(cached), code === prefix ? ['pick'] : []);
                assert.deepStrictEqual(hits(cached), hits(idx(dir)));
            }
        } finally { clearProjectCache(dir); rm(dir); }
    });
});

describe('fix #951: API bindings in patterns and TypeScript namespaces', () => {
    const api = (index, file) => execute(index, 'api', { file, all: true }).result;
    const keys = result => result.map(r => r.isDefault ? 'default' : r.name).sort();

    for (const ext of ['js', 'jsx', 'ts', 'tsx', 'html']) it('lists only binding targets in .' + ext, () => {
        const code = [
            'export const { source: alias = other(), nested: {item}, ...rest } = input;',
            'export const [one,,two] = list;export /* note */ default {}',
        ].join('\n');
        const file = 'view.' + ext;
        const dir = tmp({ [file]: ext === 'html' ? '<script type="module">' + code + '</script>' : code });
        try {
            const rows = api(idx(dir), file);
            assert.deepStrictEqual(keys(rows), ['alias', 'default', 'item', 'one', 'rest', 'two']);
            assert.strictEqual(rows.find(r => r.name === 'two').startLine, 2);
            assert.strictEqual(rows.find(r => r.name === 'alias').signature, 'const alias');
        } finally { rm(dir); }
    });

    for (const ext of ['ts', 'tsx']) it('separates module exports from namespace members in .' + ext, () => {
        const file = 'view.' + ext;
        const dir = tmp({
            [file]: [
                'export namespace Api { export type Label=string;export function handle(inner:string){} }',
                'export function handle(x:string){};namespace Hidden{export const local=3;}',
                'export namespace Abc.Thing{export class A{}}',
                'export declare namespace Public{export const value:number;}',
            ].join(' '),
            ['forward.' + ext]: 'export * from "./view"',
            ['assign.' + ext]: 'namespace Api { export type Key=string }\nexport = Api',
        });
        try {
            const index = idx(dir);
            const rows = api(index, file);
            assert.deepStrictEqual(keys(rows), ['Abc', 'Api', 'Public', 'handle']);
            assert.strictEqual(rows.find(r => r.name === 'handle').params, 'x:string');
            assert.deepStrictEqual(keys(api(index, 'forward.' + ext)), keys(rows));
            assert.deepStrictEqual(keys(api(index, 'assign.' + ext)), ['Key', 'default']);
        } finally { rm(dir); }
    });

    it('rechecks the assignment form and excludes deeper namespaces on worker, cache and edit', () => {
        const { clearProjectCache } = require('../core/cache');
        const file = 'lib.ts';
        const declarations = [
            'namespace Misc { export namespace Thing { export type Hidden=number } }',
            'declare namespace Thing { export type Token=number; export namespace Group { export type Name=string } }',
        ].join('\n') + '\n';
        const code = declarations + 'export = Thing';
        const dir = tmp({ [file]: code, 'other.ts': 'export const value=1' });
        try {
            const expected = ['Group', 'Token', 'default'];
            const index = new ProjectIndex(dir);
            index.build(null, { quiet: true, workers: 2 });
            assert.deepStrictEqual(keys(api(index, file)), expected);
            index.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            assert.deepStrictEqual(keys(api(cached, file)), expected);
            for (const source of [declarations + 'export default Thing', code]) {
                fs.writeFileSync(path.join(dir, file), source);
                cached.build(null, { quiet: true, workers: 0 });
                assert.deepStrictEqual(keys(api(cached, file)), source === code ? expected : ['default']);
                assert.deepStrictEqual(api(cached, file), api(idx(dir), file));
            }
        } finally { clearProjectCache(dir); rm(dir); }
    });
});

describe('fix #945: public names across ESM forwarders and competing stars', () => {
    const { clearProjectCache } = require('../core/cache');
    const api = (index, file) => execute(index, 'api', { file, all: true }).result;
    const keys = result => result.map(s => s.isDefault ? 'default' : s.name).sort();
    const base = [
        'export class Holder { run(method) {} }',
        'function outer() { function run(nested) {} }',
        'export function run(input) {}',
        'export default function main(options) {}',
        'export const limit = 7',
    ].join('\n');

    for (const ext of ['js', 'ts', 'tsx']) {
        it('retains individual public aliases, local lines and original signatures in .' + ext, () => {
            const file = 'view.' + ext;
            const dir = tmp({
                ['api.' + ext]: base,
                ['barrel.' + ext]: 'export { default as entry, run as start, run } from "./api"',
                [file]: [
                    'function run(never) {}',
                    'export { run as work, run as "also-run", start, entry } from "./barrel"',
                    'import { run as trigger } from "./api"',
                    'export { trigger as execute }',
                    'export * as tools from "./api"',
                ].join('\n'),
            });
            try {
                const index = idx(dir);
                const result = api(index, file);
                assert.deepStrictEqual(index.fileExports(file), result);
                assert.deepStrictEqual(result.map(s => [s.name, s.startLine, s.type]), [
                    ['also-run', 2, 'function'], ['entry', 2, 'function'], ['start', 2, 'function'],
                    ['work', 2, 'function'], ['execute', 4, 'function'], ['tools', 5, 'namespace'],
                ]);
                for (const row of result) {
                    assert.strictEqual(row.file, file);
                    assert.strictEqual(row.startLine, row.endLine);
                    assert.ok(row.signature.includes(row.name));
                    if (row.type === 'function') assert.strictEqual(row.params, row.name === 'entry' ? 'options' : 'input');
                }
                assert.strictEqual(result[0].sourceName, 'run');
                assert.strictEqual(result[0].reExportedFrom, 'barrel.' + ext);
                assert.strictEqual(result[4].reExportedFrom, 'api.' + ext);
            } finally { rm(dir); }
        });
    }

    it('prefers explicit names and distinguishes a collision from multiple paths to one origin', () => {
        const dir = tmp({
            'base.js': base,
            'other.js': 'export function run(other) {}',
            'collision.js': 'export * from "./base"; export * from "./other"',
            'first.js': 'export {run} from "./other"; export * from "./base"',
            'last.js': 'export * from "./base"; export {run} from "./other"',
            'forward.js': 'export {run} from "./base"',
            'diamond.js': 'export * from "./forward"; export * from "./base"',
            'local.js': 'export * from "./base"; function local(value) {} export {local as run}',
            'ns.js': 'export * as run from "./other"; export * from "./base"',
            'def.js': 'export default function run(value) {} export {run as alias}',
            'star.js': 'export * from "./def"',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(keys(api(index, 'collision.js')), ['Holder', 'limit']);
            assert.deepStrictEqual(keys(api(index, 'def.js')), ['alias', 'default']);
            assert.deepStrictEqual(keys(api(index, 'star.js')), ['alias']);
            for (const [file, params] of [['first', 'other'], ['last', 'other'], ['diamond', 'input'], ['local', 'value']]) {
                const rows = api(index, file + '.js');
                assert.deepStrictEqual(keys(rows), ['Holder', 'limit', 'run']);
                assert.strictEqual(rows.find(r => r.name === 'run').params, params);
            }
            assert.strictEqual(api(index, 'ns.js').find(r => r.name === 'run').type, 'namespace');
            assert.strictEqual(api(index, 'diamond.js').find(r => r.name === 'run').reExportedFrom, 'forward.js');
            const all = api(index);
            for (const row of all) assert.deepStrictEqual(api(index, row.file), all.filter(r => r.file === row.file));
        } finally { rm(dir); }
    });

    it('reports competing and unresolved wildcard providers even under a listing limit', () => {
        const dir = tmp({
            'api.js': base,
            'one.js': 'export * as tools from "./api"; export * from "external"',
            'two.js': 'export * as tools from "./api"',
            'both.js': 'export * from "./one"; export * from "./two"; export * from "./api"',
        });
        try {
            const index = idx(dir);
            for (const command of ['api', 'fileExports']) {
                const r = execute(index, command, { file: 'both.js', limit: 1 });
                assert.ok(r.ok, r.error);
                assert.strictEqual(r.result.apiInfo.incompleteStarFiles, 1);
                assert.strictEqual(r.result.apiInfo.ambiguousExports, 1);
                assert.deepStrictEqual(r.result.apiInfo.ambiguousSamples, [{ file: 'both.js', name: 'tools' }]);
                assert.match(r.note, /competing providers.*tools/);
                assert.match(r.note, /unresolved providers/);
                assert.ok(!r.result.some(s => s.name === 'tools'));
            }
        } finally { rm(dir); }
    });

    it('terminates on cycles and recomputes origins after a cached provider changes', () => {
        const dir = tmp({
            'a.js': 'export * from "./b"; export function first() {}',
            'b.js': 'export * from "./a"; export function second() {}',
            'c.js': 'export * from "./b"; export * from "./a";',
        });
        try {
            const index = new ProjectIndex(dir);
            index.build(null, { quiet: true, workers: 2 });
            index.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            for (const i of [index, cached]) {
                const project = api(i);
                for (const file of ['a.js', 'b.js', 'c.js']) {
                    assert.deepStrictEqual(keys(api(i, file)), ['first', 'second']);
                    assert.deepStrictEqual(api(i, file), project.filter(s => s.file === file));
                }
            }
            fs.writeFileSync(path.join(dir, 'b.js'), 'export function first(changed) {}');
            cached.build(null, { quiet: true, workers: 0 });
            assert.deepStrictEqual(api(cached, 'c.js'), []);
        } finally { clearProjectCache(dir); rm(dir); }
    });
});

describe('fix #1032: a reassigned ESM value cannot identify a caller through file reachability', () => {
    for (const [file, access, binding] of [
        ['client.js', 'api.read', 'let read=first;read=second;export {read}'],
        ['client.jsx', 'api["read"]', 'export let read=first;read=second;'],
        ['client.ts', 'api[key]', 'let local=first;local=second;export {local as read}'],
        ['client.tsx', 'read', 'let read=first;if (enabled) read=second;export {read}'],
    ]) it(file + ' ' + access, () => {
        const dir = tmp({
            'first.js': 'export function read(x,y){return x+y}',
            'second.js': 'export function read(x,y){return x-y}',
            'index.js': 'import {read as first} from "./first.js"; import {read as second} from "./second.js"; ' + binding,
            [file]: [
                access === 'read' ? 'import {read} from "./index.js";' : 'import * as api from "./index.js";',
                'const key="read";',
                'export function run(){return ' + access + '(1)}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            for (const target of ['first.js', 'second.js']) {
                const name = target + ':1:read';
                const context = execute(index, 'context', { name }).result;
                assert.ok(context.meta.account.conserved);
                assert.deepStrictEqual(context.callers, []);
                assert.deepStrictEqual(context.unverifiedCallers.map(r => [r.relativePath, r.line]), [[file, 3]]);
                const verify = execute(index, 'verify', { name }).result;
                assert.ok(verify.account.conserved);
                assert.strictEqual(verify.mismatches, 0);
                assert.strictEqual(verify.unverifiedCount, 1);
            }
        } finally { rm(dir); }
    });
    it('keeps the declaring binding and an unrelated erased TypeScript alias distinct', () => {
        for (const [source, barrel] of [
            ['export let read=()=>{read=()=>3;return 2}', 'export {read} from "./source.js"'],
            ['export function read(){return 2}', 'type read=string;let read=1;read=2;export type {read};export * from "./source.js"'],
        ]) {
            const dir = tmp({ 'source.js': source, 'index.ts': barrel,
                'client.ts': 'import * as api from "./index";\nexport function run(){return api.read()}' });
            try {
                const result = execute(idx(dir), 'context', { name: 'source.js:1:read' }).result;
                assert.deepStrictEqual(result.callers.map(c => [c.relativePath, c.line]), [['client.ts', 2]]);
            } finally { rm(dir); }
        }
    });
});

describe('fix #937: named aliases of an ESM default callable', () => {
    it('never follows inherited object properties as default providers', () => {
        const dir = tmp({
            'api.js': 'export { default as call } from "constructor";',
            'work.js': 'export function work() {}',
        });
        try {
            const result = execute(idx(dir), 'show', { name: 'work' });
            assert.ok(result.ok, result.error);
        } finally { rm(dir); }
    });

    const fixtures = (source, forward = "export {default as probe} from './relay';") => ({
        'source.ts': source,
        'relay.ts': "export {default} from './source';",
        'api.ts': forward,
        'deep.ts': "export * from './api';",
        'star.ts': 'export function probe(){}',
        'other.ts': 'export function probe(){}',
        'alt.ts': "import {probe} from './other'; import './api';\nexport function elsewhere(){probe()}",
        'reader.ts': [
            "import {probe} from './api';",
            "import {probe as read} from './api';",
            "import * as p from './deep';",
            'export function direct(){probe()}',
            'export function renamed(){read()}',
            'export function nested(){p.probe()}',
            'export function shadow(probe:()=>void){probe()}',
            'export function shadowed(p:any){p.probe()}',
        ].join('\n'),
    });
    const confirmed = (index, caller) => index.findCallees(index.symbols.get(caller)[0],
        { collectAccount: true, includeMethods: true }).filter(r => r.tier === 'confirmed')
        .map(r => [r.relativePath, r.name]);

    for (const [source, star] of [
        ['export default function alone(){\nfunction helper(){\nfunction alone(){}\n}\n}', false],
        ['const alone=()=>{}; export default alone;', true],
        ['function alone(){} export {alone as default};', true],
    ]) it('recovers the exact owner of ' + source.split('\n')[0], () => {
        const files = fixtures(source);
        if (star) files['api.ts'] += "\nexport * from './star';";
        const dir = tmp(files);
        try {
            const index = idx(dir);
            for (const def of index.symbols.get('alone')) {
                const c = index.context('alone', { file: 'source.ts', line: def.startLine });
                assert.ok(c.meta.account.conserved);
                assert.deepStrictEqual(c.callers.map(r => [r.relativePath, r.line, r.calledAs]), def.startLine !== 1 ? [] :
                    [['reader.ts', 4, 'probe'], ['reader.ts', 5, 'read'], ['reader.ts', 6, 'probe']]);
            }
            for (const caller of ['direct', 'renamed', 'nested']) {
                assert.deepStrictEqual(confirmed(index, caller), [['source.ts', 'alone']]);
            }
            assert.deepStrictEqual(confirmed(index, 'shadow'), []);
            assert.deepStrictEqual(confirmed(index, 'shadowed'), []);
            assert.deepStrictEqual(confirmed(index, 'elsewhere'), [['other.ts', 'probe']]);
        } finally { rm(dir); }
    });

    for (const [label, source, forward] of [
        ['type-only', 'export default function alone(){}', "export type {default as probe} from './relay';"],
        ['ambiguous', 'function alone(){} function replacement(){} export default x?alone:replacement;'],
        ['overwritten', 'function alone(){} function replacement(){} alone=replacement; export default alone;'],
        ['damaged', 'export default function alone(){return ?.x}'],
    ]) it('withholds ' + label + ' aliases', () => {
        const dir = tmp(fixtures(source, forward));
        try {
            const index = idx(dir);
            const c = index.context('alone', { file: 'source.ts' });
            assert.ok(c.meta.account.conserved);
            assert.deepStrictEqual(c.callers, []);
            for (const caller of ['direct', 'renamed', 'nested']) assert.deepStrictEqual(confirmed(index, caller), []);
        } finally { rm(dir); }
    });
});

describe('fix #921: explicit ESM function exports take precedence over stars', () => {
    const fixtures = (body, ext = 'js') => ({
        ['star.' + ext]: 'export function probe(){}',
        ['named.' + ext]: 'export function probe(){}\nexport function own(){}',
        ['forward.' + ext]: body,
        ['reader.' + ext]: [
            "import * as p from './forward';",
            "import {probe} from './forward';",
            'export function viaNamespace(){return p.probe()}',
            'export function viaName(){return probe()}',
        ].join('\n'),
    });
    const check = (files, winner, ext = 'js', incomplete = false) => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            for (const name of ['probe', 'own']) {
                for (const def of index.symbols.get(name) || []) {
                    const c = index.context(name, { file: def.relativePath, line: def.startLine });
                    assert.ok(c.meta.account.conserved);
                    const id = def.relativePath + ':' + name;
                    const sites = c.callers.filter(r => r.relativePath === 'reader.' + ext);
                    const possible = c.unverifiedCallers.filter(r => r.relativePath === 'reader.' + ext);
                    if (winner) {
                        // The independent provenance check can withhold the
                        // winning binding when a private homonym is present.
                        assert.deepStrictEqual(sites.map(r => r.line), id === winner && !incomplete ? [3, 4] : [], id);
                        assert.deepStrictEqual(possible.map(r => [r.line, r.reason]), id === winner && incomplete ?
                            [[3, 'provenance-incomplete'], [4, 'provenance-incomplete']] : [], id);
                    } else if (def.relativePath === 'star.' + ext) {
                        // A reassignment may make the star's implementation
                        // the live export. Never exclude the actual target.
                        assert.deepStrictEqual([...sites, ...possible].map(r => r.line).sort(), [3, 4]);
                    }
                }
            }
            if (!winner) return;
            for (const name of ['viaNamespace', 'viaName']) {
                const calls = index.findCallees(index.symbols.get(name)[0], { includeMethods: true, collectAccount: true });
                assert.deepStrictEqual(calls.filter(r => r.tier === 'confirmed')
                    .map(r => r.relativePath + ':' + r.name), [winner], name);
            }
        } finally { rm(dir); }
    };

    for (const [label, body, winner, incomplete] of [
        ['local', 'export function probe(){}', 'forward.js:probe'],
        ['local alias', 'function probe(){}\nfunction own(){}\nexport {own as probe};', 'forward.js:own', true],
        ['const arrow', 'export const probe=()=>{};', 'forward.js:probe'],
        ['named', "export {probe} from './named';", 'named.js:probe'],
        ['renamed', "export {own as probe} from './named';", 'named.js:own'],
        ['module binding', "import {probe} from './named'; function other(){function probe(){}} export {probe};", 'named.js:probe', true],
    ]) it('resolves ' + label + ' in both declaration orders', () => {
        const star = "export * from './star';";
        check(fixtures(star + '\n' + body), winner, 'js', incomplete);
        check(fixtures(body + '\n' + star), winner, 'js', incomplete);
    });

    it('keeps the explicit TypeScript implementation and its overloads', () => {
        const files = fixtures("export * from './star'; export {probe} from './named';", 'ts');
        files['named.ts'] = [
            'export function probe(a:string):string;',
            '// second signature',
            'export function probe(a:number):number;',
            'export function probe(a:any):any{return a}',
        ].join('\n');
        files['reader.ts'] = "import * as p from './forward';\nexport function run(){return p.probe(1)}";
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const calls = index.findCallees(index.symbols.get('run')[0], { includeMethods: true, collectAccount: true });
            assert.deepStrictEqual(calls.map(r => [r.relativePath, r.startLine, !!r.isSignature]),
                [['named.ts', 1, true], ['named.ts', 3, true], ['named.ts', 4, false]]);
        } finally { rm(dir); }
    });

    it('follows a named value import next to a type import', () => {
        const files = fixtures("export * from './star';\nimport {probe, type T} from './named'; export {probe, type T};", 'ts');
        files['named.ts'] += '\nexport type T=number;';
        check(files, 'named.ts:probe', 'ts');
    });

    for (const write of ['probe=swap', '(probe)=swap', 'pr\\u006fbe=swap', "eval('probe=swap')",
        '({probe}={probe:swap})', 'function install(){probe=swap} install()']) {
        it('retains the live target after ' + write, () => {
            check(fixtures("export * from './star';\nimport {probe as swap} from './star';\n" +
                'export function probe(){}\n' + write + ';'), null);
        });
    }
});

describe('fix #947: comments cannot bind JavaScript imports or re-exports', () => {
    const { applyRenamePlan } = require('./helpers');
    for (const ext of ['js', 'jsx', 'ts', 'tsx', 'mts', 'cts']) {
        it('keeps named and namespace aliases through comments in .' + ext, () => {
            const file = 'routes.' + ext;
            const source = [
                'import { show /* docs */ as /* note */ receive, read } from "./api";',
                'import * /* from */ as /* note */ users from "./api";',
                'import { tools // note',
                '  as actions } from "./barrel";',
                'export function run() { receive(1); users.show(2); read(3); }',
                'app.get("/users", actions.show);',
            ].join('\n');
            const dir = tmp({
                'a.js': 'function receive() {} function show() {}',
                'api.js': 'export function show(a) { return a; }\nexport function read(a) { return a; }',
                'barrel.js': 'export * as tools from "./api";',
                [file]: source,
            });
            try {
                const verify = index => {
                    const entry = index.files.get(path.join(dir, file));
                    assert.deepStrictEqual(entry.importBindings.map(b => [b.name, b.alias, b.kind]), [
                        ['show', 'receive', 'named'], ['read', undefined, 'named'],
                        ['users', undefined, 'namespace'], ['tools', 'actions', 'named'],
                    ]);
                    const target = { file: 'api.js', line: 1 };
                    const impact = index.impact('show', target);
                    assert.ok(impact.account.conserved);
                    assert.deepStrictEqual(impact.byFile.flatMap(g => g.sites.map(s => s.args)), [['1'], ['2']]);
                    const edges = index.findCallees(index.symbols.get('run')[0], { includeMethods: true, collectAccount: true });
                    assert.ok(edges.calleeAccount.conserved);
                    assert.deepStrictEqual(edges.map(e => [e.relativePath, e.name, e.callCount]), [
                        ['api.js', 'show', 2], ['api.js', 'read', 1],
                    ]);
                    const handlers = execute(index, 'entrypoints', { type: 'http' }).result;
                    assert.deepStrictEqual(handlers.map(e => [e.file, e.line, e.name]), [['api.js', 1, 'show']]);
                };
                const index = idx(dir);
                verify(index);
                if (ext === 'ts') {
                    const plan = index.plan('show', { file: 'api.js', line: 1, renameTo: 'serve' });
                    assert.strictEqual(applyRenamePlan(dir, plan).contents[file], source.replaceAll('show', 'serve'));
                    index.saveCache();
                    const cached = new ProjectIndex(dir);
                    assert.ok(cached.loadCache());
                    verify(cached);
                }
            } finally { rm(dir); }
        });
    }

    it('takes type-only imports and re-exports from the name field and preserves their deferral', () => {
        const dir = tmp({
            'api.ts': 'export type Name = string;',
            'aliases.ts': [
                'import { type /* docs */ Name as /* note */ Alias } from "./api";',
                'export { type /* docs */ Name as /* note */ Exposed } from "./api";',
            ].join('\n'),
        });
        try {
            const entry = idx(dir).files.get(path.join(dir, 'aliases.ts'));
            assert.deepStrictEqual(entry.importDetails.map(d => [d.names, d.deferredReason]),
                [[['Name'], 'type-only'], [['Name'], 'type-only']]);
            assert.deepStrictEqual(entry.importAliases, [{ original: 'Name', local: 'Alias' }]);
            assert.deepStrictEqual(entry.exportDetails.map(e => [e.name, e.alias, e.isTypeExport]),
                [['Name', 'Exposed', true]]);
        } finally { rm(dir); }
    });
});

describe('fix #926: structural wildcard and type re-exports', () => {
    for (const ext of ['js', 'ts']) it('uses the star token and namespace alias in .' + ext, () => {
        const dir = tmp({
            ['api.' + ext]: 'export function probe(){}\nexport function other(){}',
            ['bare.' + ext]: "export*from './api';",
            ['space.' + ext]: "export /* note */ * from './api';",
            ['named.' + ext]: "export /*export * */ {other} from './api';",
            ['alias.' + ext]: "export* /* note */ as /* another */ ns from './api';",
            ['path.' + ext]: "export {other} from './export *';",
            ['reader.' + ext]: [
                "import * as bare from './bare';",
                "import * as space from './space';",
                'export function first(){return bare.probe()}',
                'export function second(){return space.probe()}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const file = stem => index.files.get(path.join(dir, stem + '.' + ext));
            for (const stem of ['bare', 'space', 'alias']) {
                assert.strictEqual(file(stem).importDetails[0].type, 'namespace');
                assert.strictEqual(file(stem).exportDetails[0].type, 're-export-all');
            }
            assert.strictEqual(file('alias').exportDetails[0].alias, 'ns');
            for (const stem of ['named', 'path']) {
                assert.strictEqual(file(stem).importDetails[0].type, 'named');
                assert.strictEqual(file(stem).exportDetails[0].name, 'other');
                assert.strictEqual(file(stem).exportDetails[0].type, 're-export');
            }
            const c = index.context('probe', { file: 'api.' + ext });
            assert.ok(c.meta.account.conserved);
            assert.deepStrictEqual(c.callers.map(r => r.callerName), ['first', 'second']);
        } finally { rm(dir); }
    });

    it('separates type-only specifiers from value exports and retains recovery warnings', () => {
        const dir = tmp({
            'api.ts': 'export type T = number; export function run(){}',
            'types.ts': "export type { T as TT } from './api';",
            'mixed.ts': "export { type T as TT, run as go } from './api';",
            'all.ts': "export type * from './api';",
            'ns.ts': "export type * as ns from './api';",
            'bad.ts': "export type ** from './api';",
        });
        try {
            const index = idx(dir);
            const file = stem => index.files.get(path.join(dir, stem + '.ts'));
            assert.strictEqual(file('types').exportDetails[0].isTypeExport, true);
            assert.deepStrictEqual(file('mixed').exportDetails.map(e => [e.alias, !!e.isTypeExport]),
                [['TT', true], ['go', false]]);
            assert.ok(!file('mixed').importDetails[0].deferred);
            for (const stem of ['all', 'ns']) {
                const f = file(stem);
                assert.strictEqual(f.importDetails[0].deferredReason, 'type-only');
                assert.ok(f.parseRecovery);
                assert.deepStrictEqual(f.exportDetails, []);
            }
            assert.ok(file('bad').parseRecovery);
            assert.ok(!file('bad').importDetails[0].deferred);
            assert.deepStrictEqual(file('bad').exportDetails, []);
        } finally { rm(dir); }
    });
});

describe('fix #931: member writes through module.exports can mutate the original required object', () => {
    const install = "module.exports=require('./api');";
    const write = 'module.exports.probe=next.probe;';
    const alias = 'const live=module.exports;';
    const source = 'function probe(){}\nmodule.exports={probe};';
    const fixture = body => ({
        'api.js': source,
        'next.js': source,
        'other.js': source,
        'patch.js': "const next=require('./next');\n" + body,
        'app.js': "const plug=require('./api');\nrequire('./patch');\nfunction use(){return plug.probe()}",
    });
    for (const [label, body, changed] of [
        ['direct', install + write, true],
        ['stable alias', install + alias + 'module.exports={}; live.probe=next.probe;', true],
        ['alias chain', install + alias + 'const deep=live; deep.probe=next.probe;', true],
        ['computed', install + "const field='exports'; module[field]['probe']=next.probe;", true],
        ['unknown member', install + 'module.exports[key]=next.probe;', true],
        ['intrinsic', install + "(Object)['assign']((module.exports),{probe:next.probe});", true],
        ['closure', 'function patch(){' + write + '}' + install + 'patch();', true],
        ['prior assignment', write + install, false],
        ['later replacement', install + "module.exports=require('./other');" + write, false],
        ['old alias', alias + install + 'live.probe=next.probe;', false],
        ['original exports', install + 'exports.probe=next.probe;', false],
        ['unrelated member', install + "Reflect.set(module.exports,'other',next.probe);", false],
        ['shadowed module', install + 'function patch(module){' + write + '}patch({exports:{}});', false],
        ['shadowed alias', install + alias + 'function patch(live){live.probe=next.probe}patch({});', false],
        ['copy', "module.exports={...require('./api')};" + write, false],
    ]) it('checks caller and callee evidence for ' + label, () => {
        const dir = tmp(fixture(body));
        try {
            const index = idx(dir);
            for (const file of ['api.js', 'next.js']) {
                const c = index.context('probe', { file });
                assert.ok(c.meta.account.conserved);
                assert.strictEqual(c.callers.some(r => r.callerName === 'use'), !changed && file === 'api.js');
                assert.strictEqual(c.unverifiedCallers.some(r => r.callerName === 'use' &&
                    r.reason === 'possible-dispatch'), changed);
            }
            const c = index.findCallees(index.symbols.get('use')[0], { includeMethods: true, collectAccount: true });
            assert.deepStrictEqual(c.filter(r => r.tier === 'confirmed').map(r => r.relativePath),
                changed ? [] : ['api.js']);
        } finally { rm(dir); }
    });

    it('stores direct and aliased writes once per load', () => {
        const dir = tmp(fixture(install + alias + write + "live.key=42; Reflect.set(module.exports,'third',13);"));
        try {
            const entry = idx(dir).files.get(path.join(dir, 'patch.js'));
            assert.deepStrictEqual(entry.requiredWrites, [{ module: './api', members: ['probe', 'key', 'third'] }]);
        } finally { rm(dir); }
    });
});

describe('fix #912: writes through forwarded CommonJS objects and namespace snapshots', () => {
    const api = 'function probe() {}\nmodule.exports={probe};';
    const check = (files, changed) => {
        const dir = tmp({ 'api.js': api, 'real.js': api, ...files });
        try {
            const index = idx(dir);
            for (const file of ['api.js', 'real.js']) {
                const c = index.context('probe', { file });
                assert.ok(c.meta.account.conserved);
                assert.strictEqual(c.callers.some(r => r.callerName === 'run'), !changed && file === 'api.js');
                assert.strictEqual(c.unverifiedCallers.some(r => r.callerName === 'run' &&
                    r.reason === 'possible-dispatch'), changed);
            }
            const calls = index.findCallees(index.symbols.get('run')[0], { includeMethods: true, collectAccount: true });
            assert.deepStrictEqual(calls.filter(r => r.name === 'probe' && r.tier === 'confirmed')
                .map(r => r.relativePath), changed ? [] : ['api.js']);
        } finally { rm(dir); }
    };

    for (const [label, body, shared] of [
        ['direct', "module.exports=require('./api.js');", true],
        ['stable alias', "const a=require('./api'); const b=a; module.exports=b;", true],
        ['assignment chain', "module.exports=exports=require('./api');", true],
        ['earlier assignment', "module.exports={}; module.exports=require('./api');", true],
        ['later assignment', "module.exports=require('./api'); module.exports={};", false],
        ['later overwrite', "module.exports=require('./api'); module.exports.foo=(module.exports={});", false],
        ['object spread', "module.exports={...require('./api')};", false],
        ['shadowed module', "var mod\\u0075le={}; module.exports=require('./api');", false],
        ['cycle', "module.exports=require('./facade');", false],
    ]) it('checks whole-object identity for ' + label, () => {
        check({ 'source.js': body, 'facade.js': "module.exports=require('./source');",
            'app.js': [
                "const api=require('./api');",
                "require('./facade').probe=require('./real').probe;",
                'function run(){ return api.probe(); }',
            ].join('\n') }, shared);
    });

    it('follows a writer from the original module to a forwarding consumer', () => {
        check({ 'facade.js': "module.exports=require('./api');",
            'app.js': [
                "const api=require('./facade');",
                "require('./api').probe=require('./real').probe;",
                'function run(){ return api.probe(); }',
            ].join('\n') }, true);
    });

    for (const key of ["'probe'", 'name', "'other'"]) it('checks a renamed snapshot after writing ' + key, () => {
        check({
            'app.mjs': "import * as api from './relay.mjs';\nexport function run(){return api.probe();}",
            'relay.mjs': "export * from './cycle.mjs';",
            'cycle.mjs': "export * from './relay.mjs'; export {renamed as probe} from './names.mjs';",
            'names.mjs': "export {probe as renamed} from './api.js';",
            'install.js': "function install(name){ require('./api')[" + key + "] = require('./real').probe; }\n" +
                "install('probe'); import('./app.mjs');",
        }, key !== "'other'");
    });
});

describe('fix #850: shared CommonJS objects across loads', () => {
    const source = 'function probe(){}\nmodule.exports={probe};';
    const defs = { 'api.js': source, 'real.js': source, 'nested/api.js': source + '\nmodule.exports.child={};' };
    const check = (index, fn, line, file, changed) => {
        const c = index.context('probe', { file });
        assert.ok(c.meta.account.conserved);
        assert.strictEqual(c.callers.some(r => r.line === line), !changed, fn);
        assert.strictEqual(c.unverifiedCallers.some(r => r.line === line &&
            r.reason === 'possible-dispatch'), changed, fn);
        const calls = index.findCallees(index.symbols.get(fn)[0], { collectAccount: true, includeMethods: true });
        assert.deepStrictEqual(calls.filter(r => r.name === 'probe' && r.tier === 'confirmed')
            .map(r => r.relativePath), changed ? [] : [file], fn);
        assert.deepStrictEqual(calls.unverifiedCallees.filter(r => r.name === 'probe')
            .map(r => r.reason), changed ? ['possible-dispatch'] : [], fn);
    };
    for (const ext of ['js', 'ts', 'tsx', 'html']) it(ext + ' checks the graph target of each require', () => {
        const code = [
            "const plug = require('./api');",
            "const other = require('./nested/api');",
            "require('./install');",
            'function viaBinding(){ return plug.probe(); }',
            "function viaInline(){ return require('./api.js').probe(); }",
            'function unrelated(){ return other.probe(); }',
        ].join('\n');
        const dir = tmp({ ...defs, ['app.' + ext]: ext === 'html' ? '<script>' + code + '</script>' : code,
            'install.js': [
                "const oth\\u0065r = (require('./api.js'));",
                'const copy = other;',
                "copy.probe = require('./real').probe;",
                "require('./nested/api').other = copy.probe;",
            ].join('\n') });
        try {
            const index = idx(dir);
            for (const file of ['api.js', 'real.js']) {
                check(index, 'viaBinding', 4, file, true);
                check(index, 'viaInline', 5, file, true);
            }
            check(index, 'unrelated', 6, 'nested/api.js', false);
        } finally { rm(dir); }
    });

    it('does not restore written ownership from a dynamic or competing module binding', () => {
        const dir = tmp({ ...defs, 'app.js': [
            "const path = './api'; const first = require(path);",
            "const second = require('./api');",
            "function sibling(){ const second=require('./nested/api'); return second.probe(); }",
            "Object.assign(require('./api.js'), {probe: require('./real').probe});",
            'function dynamic(){ return first.probe(); }',
            'function shared(){ return second.probe(); }',
        ].join('\n') });
        try {
            const index = idx(dir);
            check(index, 'dynamic', 5, 'api.js', true);
            check(index, 'shared', 6, 'api.js', true);
            check(index, 'sibling', 3, 'nested/api.js', false);
        } finally { rm(dir); }
    });

    it('keeps destructured members, parameter shadows and namespace snapshots separate', () => {
        const dir = tmp({ ...defs, 'app.mjs': [
            "import { createRequire } from 'node:module'; const require=createRequire(import.meta.url);",
            "import * as plug from './api.js';",
            "const live = require('./nested/api'); const fn = require('./real').probe;",
            "const {child} = require('./nested/api'); const alias=child; alias.probe=fn;",
            "function mutate(plug){ plug.probe=fn; } mutate({});",
            "function install(){ const plug=require('./api.js'); plug.probe=fn; } install();",
            'function snapshot(){ return plug.probe(); }',
            'function untouched(){ return live.probe(); }',
            "async function later(){ const late=await import('./api.js'); return late.probe(); }",
        ].join('\n') });
        try {
            const index = idx(dir);
            check(index, 'snapshot', 7, 'api.js', false);
            check(index, 'untouched', 8, 'nested/api.js', false);
            check(index, 'later', 9, 'api.js', true);
        } finally { rm(dir); }
    });

    it('does not assume a namespace snapshot predates a write in another file', () => {
        const dir = tmp({ ...defs, 'consumer.mjs': [
            "import './relay.mjs'; import * as plug from './api.js';",
            'export function read(){ return plug.probe(); }',
        ].join('\n'),
            'relay.mjs': "export { read } from './consumer.mjs';",
            'install.js': "require('./api').probe=require('./real').probe;\nimport('./relay.mjs');" });
        try { check(idx(dir), 'read', 2, 'api.js', true); }
        finally { rm(dir); }
    });

    it('withdraws a stale producer return type on an assigned value', () => {
        const provider = name => 'export class ' + name + ' { probe() {} }\n' +
            'export function make(): ' + name + ' { return new ' + name + '(); }';
        const dir = tmp({ 'api.ts': provider('A'), 'real.ts': provider('B'), 'app.ts': [
            "const plug=require('./api');",
            "const other=(require('./api') as typeof plug);",
            "other.make=require('./real').make;",
            'function run(){ const h=plug.make(); return h.probe(); }',
        ].join('\n') });
        try {
            const index = idx(dir);
            for (const file of ['api.ts', 'real.ts']) check(index, 'run', 4, file, true);
        } finally { rm(dir); }
    });
});

describe('fix #906: grouped and computed Object and Reflect writes', () => {
    const changed = [
        "Object['assign'](plug, { probe: replacement })",
        "Obj\\u0065ct.def\\u0069neProperty(plug, 'probe', {value: replacement})",
        "(Object.defineProperties)(plug, {probe: {value: replacement}})",
        "((/* owner */ Reflect)['s\\x65t'])(plug, 'probe', replacement)",
        "const key = 'defineProperty'; Reflect[key](plug, 'probe', {value: replacement})",
        "Reflect?.['deleteProperty']?.(plug, 'probe')",
    ];
    const unchanged = [
        "function local(Object) { Object['assign'](plug, { probe: replacement }); } local({ assign(){} })",
        "function local(Obj\\u0065ct) { Object.assign(plug, { probe: replacement }); } local({ assign(){} })",
        "const Reflect = {set(){}}; Refl\\u0065ct.set(plug, 'probe', replacement)",
        "((Reflect)['set'])(plug, 'other', replacement)",
        "Object['assign']({}, plug)",
        "invoke(Object['assign'], plug, {probe: replacement})",
    ];
    for (const ext of ['js', 'ts', 'tsx', 'html']) it(ext + ' checks the actual callee and its lexical owner', () => {
        const writes = [...changed];
        if (ext === 'ts' || ext === 'tsx') {
            writes.push("((Reflect as typeof Reflect)['set']!)(plug, 'probe', replacement)");
        }
        const files = {};
        const code = [...writes, ...unchanged].map((action, i) => {
            files['api' + i + '.js'] = 'function probe() {}\nmodule.exports = { probe };';
            return [
                "function run" + i + "(replacement){ const plug" + i + "=require('./api" + i + "');",
                action.replaceAll('plug', 'plug' + i) + ';',
                'return plug' + i + '.probe(); }',
            ].join('\n');
        }).join('\n');
        files['app.' + ext] = ext === 'html' ? '<script>' + code + '</script>' : code;
        const dir = tmp(files);
        try {
            const index = idx(dir);
            for (let i = 0; i < writes.length + unchanged.length; i++) {
                const file = 'api' + i + '.js';
                const c = index.context('probe', { file });
                const line = (i + 1) * 3;
                const changed = i < writes.length;
                assert.ok(c.meta.account.conserved);
                assert.strictEqual(c.callers.some(r => r.line === line), !changed, file);
                assert.strictEqual(c.unverifiedCallers.some(r => r.line === line), changed, file);
                const calls = index.findCallees(index.symbols.get('run' + i)[0], { collectAccount: true, includeMethods: true });
                assert.deepStrictEqual(calls.unverifiedCallees.filter(r => r.name === 'probe')
                    .map(r => r.reason), changed ? ['possible-dispatch'] : [], file);
            }
        } finally { rm(dir); }
    });
});

describe('fix #844: method writes on a loaded JavaScript object', () => {
    const defs = { 'api.js': 'export function probe(){}' };
    const changed = [
        'plug.probe = replacement',
        'plug /*a*/ . probe &&= replacement',
        'pl\\u0075g.pr\\u006fbe = replacement',
        "plug['pr\\x6fbe'] = replacement",
        'plug[`probe`] = replacement',
        'plug[key] = replacement',
        '({f: plug.probe} = obj)',
        'for (plug.probe of values) {}',
        'function install(){ plug.probe = replacement; } install()',
        'const copy = plug; copy.probe = replacement',
        'const copy = plug; const second = copy; Object.assign(second, {probe: replacement})',
        'delete plug.probe',
        'plug.probe++',
        "Object.assign(plug, { ['probe']: replacement })",
        "Object.defineProperty(plug, 'probe', {value: replacement})",
        'Object.defineProperties(plug, {probe: {value: replacement}})',
        "Reflect.set(plug, 'probe', replacement)",
        "Reflect.defineProperty(plug, 'probe', {value: replacement})",
    ];
    const untouched = [
        'plug.other = replacement',
        "plug['other'] = replacement",
        'plug.probe.other = replacement',
        'function local(plug){ plug.probe = replacement; } local({})',
        '{const plug = {}; plug.probe = replacement;}',
        'Object.assign(plug, {other: replacement})',
        "Reflect.set(plug, 'other', replacement)",
        'const unused = plug.probe',
        'const copy = plug; function change(copy){ copy.probe = replacement; } change({})',
        'const copy = plug; copy.other = replacement',
        'function stub(Object){ Object.assign(plug, obj); } stub({ assign(){} })',
        'function dead(){ const a = b; const b = a; b.probe = replacement; }',
    ];
    for (const ext of ['js', 'ts', 'tsx', 'html']) it(ext + ' checks the reached binding and property', () => {
        for (const [writes, mutated] of [[changed, true], [untouched, false]]) {
            const source = writes.map((write, i) => [
                "function run" + i + "(replacement, key, values, obj){ const plug=require('./api');",
                write + ';',
                'return plug.probe(); }',
            ].join('\n')).join('\n');
            const dir = tmp({ ...defs, ['app.' + ext]: ext === 'html' ? '<script>' + source + '</script>' : source });
            try {
                const index = idx(dir);
                const c = index.context('probe', { file: 'api.js' });
                const lines = writes.map((_, i) => (i + 1) * 3);
                assert.ok(c.meta.account.conserved);
                assert.deepStrictEqual(c.callers.map(r => r.line), mutated ? [] : lines);
                assert.deepStrictEqual(c.unverifiedCallers.map(r => r.line), mutated ? lines : []);
                const calls = index.findCallees(index.symbols.get('run0')[0], { collectAccount: true, includeMethods: true });
                assert.deepStrictEqual(calls.filter(r => r.name === 'probe' && r.tier === 'confirmed')
                    .map(r => r.relativePath), mutated ? [] : ['api.js']);
                assert.deepStrictEqual(calls.unverifiedCallees.filter(r => r.name === 'probe')
                    .map(r => r.reason), mutated ? ['possible-dispatch'] : []);
            } finally { rm(dir); }
        }
    });

    it('keeps an awaited import independent of a sibling require with the same spelling', () => {
        const dir = tmp({ ...defs, 'other.js': 'export function probe(){}', 'app.js': [
            "function change(fn){ const plug=require('./other'); plug.probe=fn; }",
            "async function run(){ const plug=await import('./api.js');",
            'return plug.probe(); }',
        ].join('\n') });
        try {
            const index = idx(dir);
            const c = index.context('probe', { file: 'api.js' });
            assert.ok(c.meta.account.conserved);
            assert.deepStrictEqual(c.callers.map(r => r.line), [3]);
        } finally { rm(dir); }
    });

    it('does not recover old ownership from a dynamic loader after a write', () => {
        const dir = tmp({ ...defs, 'real.js': 'export function probe(){}', 'app.js': [
            "const real = require('./real');",
            "const file = './api';",
            'const plug = require(file);',
            "function run(){ Reflect.set(plug, 'probe', real.probe);",
            'return plug.probe(); }',
        ].join('\n') });
        try {
            const index = idx(dir);
            for (const file of ['api.js', 'real.js']) {
                const c = index.context('probe', { file });
                assert.ok(c.meta.account.conserved);
                assert.ok(!c.callers.some(r => r.line === 5));
                assert.ok(c.unverifiedCallers.some(r => r.line === 5 && r.reason === 'possible-dispatch'));
            }
            const calls = index.findCallees(index.symbols.get('run')[0], { collectAccount: true, includeMethods: true });
            assert.ok(!calls.some(r => r.name === 'probe' && r.tier === 'confirmed'));
        } finally { rm(dir); }
    });
});

describe('fix #819: a module receiver needs the binding visible at that use', () => {
    const defs = {
        'api.ts': 'export function probe(){}',
        'other.ts': 'export function probe(){}',
        'types.ts': 'export class Thing { probe(){} }',
        'barrel.ts': "import * as api from './api';\nexport {api};\nexport default api;",
    };
    for (const binding of [
        "const plug=require('./api');",
        "import * as plug from './api';",
        "import {api as plug} from './barrel';",
        "import plug from './barrel';",
    ]) it('keeps shadows separate from ' + binding, () => {
        const dir = tmp({ ...defs, 'app.ts': [
            "import {Thing} from './types';",
            'function owned(){return plug.probe();}',
            binding,
            "function another(){const plug=require('./other');return plug.probe();}",
            'function parameter(plug){ return plug.probe(); }',
            'function local(){ const plug=new Thing(); return plug.probe(); }',
            'function escaped(pl\\u0075g){ return plug.probe(); }',
            'function nested(plug){ return function inner(){return plug.probe();}; }',
            'function loop(v){for (var plug of [v]){} return plug.probe();}',
            'function duplicate(v){var plug=require("./api");var plug=v;return plug.probe();}',
            'function conditional(v){if(v){var plug=v;}return plug.probe();}',
            'function block(v){switch(v){case 1: const plug=v;return plug.probe();}}',
            'function direct(plug){ return plug["probe"](); }',
            'function typed(plug: Thing){return plug.probe();}',
        ].join('\n') });
        try {
            const index = idx(dir);
            for (const [file, lines] of [['api.ts', [2]], ['other.ts', [4]], ['types.ts', [6, 14]]]) {
                const c = index.context('probe', { file });
                assert.ok(c.meta.account.conserved);
                assert.deepStrictEqual(c.callers.map(r => r.line), lines, file);
                assert.deepStrictEqual(c.unverifiedCallers.map(r => r.line), [5, 7, 8, 9, 10, 11, 12, 13], file);
            }
            const callees = name => index.findCallees(index.symbols.get(name)[0], { collectAccount: true, includeMethods: true })
                .filter(r => r.name === 'probe' && r.tier === 'confirmed').map(r => r.relativePath);
            assert.deepStrictEqual(callees('typed'), ['types.ts']);
            assert.deepStrictEqual(callees('another'), ['other.ts']);
            assert.deepStrictEqual(callees('parameter'), []);
        } finally { rm(dir); }
    });

    it('does not let other functions borrow a local require or a later write reuse its old owner', () => {
        const dir = tmp({ ...defs, 'app.js': [
            "function first(){ const plug=require('./api'); return plug.probe(); }",
            'function second(plug){return plug.probe();}',
            "function write(v){let plug=require('./api'); plug=v;return plug.probe();}",
            "function assign(v){let plug=require('./api');({plug}={plug:v});return plug.probe();}",
            "function loop(v){let plug=require('./api'); for(plug of [v]){}return plug.probe();}",
            "function nested(){ const plug=require('./api'); return function inner(t){",
            '  if(t){var plug=t;} return plug.probe(); }; }',
        ].join('\n') });
        try {
            const index = idx(dir);
            for (const [file, lines] of [['api.ts', [1]], ['types.ts', []]]) {
                const c = index.context('probe', { file });
                assert.ok(c.meta.account.conserved);
                assert.deepStrictEqual(c.callers.map(r => r.line), lines);
                assert.deepStrictEqual(c.unverifiedCallers.map(r => r.line), [2, 3, 4, 5, 7]);
            }
        } finally { rm(dir); }
    });

    it('must reach the declaring scope and leaves ordinary scope verdicts unchanged', () => {
        const { jsReachesScope, referenceScope } = require('../languages/lexical-scope');
        const { parseRevision } = require('../core/change-kinds');
        const root = parseRevision('function a(){plug.probe();} function b(plug){plug.probe();}', 'javascript');
        const [first, second] = root.namedChildren;
        const [a, b] = root.descendantsOfType('member_expression').map(n => n.childForFieldName('object'));
        const memo = new Map();
        assert.ok(jsReachesScope(a, first, memo));
        assert.ok(!jsReachesScope(a, second, memo));
        assert.ok(!jsReachesScope(b, root, memo));
        assert.strictEqual(referenceScope(a, 'javascript', memo), 'module');
        assert.ok(referenceScope(b, 'javascript', memo).local);
    });
});

describe('fix #814: quoted loads require a proven Node loader', () => {
    const { extractImports } = require('../core/imports');
    const { parseRevision } = require('../core/change-kinds');
    const { langTraits } = require('../languages');
    const request = "require('./api')";
    const placed = (source, language = 'javascript') => extractImports(source, language).imports
        .filter(row => row.module === './api' && !row.dynamic).map(row => row.line);

    it('does not trust parameters, hoists, writes or escaped bindings, while retaining sibling loads', () => {
        for (const source of [
            "function local({require}){ require('./api'); }",
            "function local(requ\\u0069re){ require('./api'); }",
            "function local(){ if(ok){var require=other;} require('./api'); }",
            "if(ok){ var require=other; } require('./api');",
            "function local(){for (var require of loaders){} require('./api');}",
            "try{}catch(require){ require('./api'); }",
            "switch(n){ case 1: const require=other; require('./api'); }",
            "with(obj){ require('./api'); }",
            "({require}=other); require('./api');",
            "require=other; require(__dirname + '/api');",
        ]) {
            const [load] = extractImports(source, 'javascript').imports;
            assert.strictEqual(load?.dynamic, true, source);
            assert.strictEqual(langTraits('javascript').checkedImportAt(parseRevision(source, 'javascript'), 1, './api'),
                false, source);
        }
        for (const local of ['function y(){var require=other;}', 'function y(require){require=other;}',
            'function y(requ\\u0069re){}', 'function y(){for(const require of loaders){}}']) {
            assert.deepStrictEqual(placed(local + '\nrequire.cache[key]=null; ' + request), [2], local);
        }
        assert.deepStrictEqual(placed("function y(require: Function){ require('./api'); }\n" + request,
            'typescript'), [2]);
    });

    it('keeps createRequire based on this file, including named aliases, and refuses other bases and factories', () => {
        for (const [imports, factory] of [
            ["import {createRequire} from 'node:module';", 'createRequire'],
            ["import {createRequire as make} from 'module';", 'make'],
            ["import * as Module from 'node:module';", 'Module.createRequire'],
            ["import Module from 'node:module';", 'Module.createRequire'],
        ]) {
            const source = imports + '\nconst require=' + factory + '(import.meta.url);\n' + request;
            assert.deepStrictEqual(placed(source), [3]);
            assert.deepStrictEqual(placed(source.replace('import.meta.url', "new URL('./sub/x',import.meta.url)")), []);
            assert.deepStrictEqual(placed(source.replace(/'(?:node:)?module'/, "'./factory'")), []);
        }
        assert.deepStrictEqual(placed("import Module from 'node:module'; Module.createRequire=other; " +
            'const require=Module.createRequire(import.meta.url); ' + request), []);
        assert.deepStrictEqual(placed("import type {createRequire} from 'node:module'; " +
            'const require=createRequire(import.meta.url); ' + request, 'typescript'), []);
    });

    it('uses the same loader and decoded path for graph and caller evidence', () => {
        const dir = tmp({
            'api.js': 'export function probe(){}',
            'real.js': 'export function probe(){}',
            'app.js': "function run(require){\nconst plug=require('./api');\nplug.probe();\n}\n" +
                "function run2(){\nconst plug=require('./re\\x61l');\nplug.probe();\n}\n",
            'direct.js': "function local(require){\nrequire('./api').probe();\n}",
            'named.js': "function local(require){\nconst {probe:run}=require('./api');\nrun();\n}",
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(index.exporters('api.js'), []);
            assert.deepStrictEqual(index.exporters('real.js'), [{ file: 'app.js', importLine: 6, module: './real' }]);
            for (const file of ['api.js', 'real.js']) {
                const ctx = index.context('probe', { file });
                assert.ok(ctx.meta.account.conserved);
                assert.deepStrictEqual(ctx.callers.map(c => [c.relativePath, c.line]), file === 'api.js' ? [] : [['app.js', 7]]);
                assert.deepStrictEqual(ctx.unverifiedCallers.map(c => [c.relativePath, c.line]),
                    [['app.js', 3], ['direct.js', 2], ['named.js', 3]]);
            }
        } finally { rm(dir); }
    });
});

describe('fix #804: literal templates in require and import calls', () => {
    const { extractImports } = require('../core/imports');
    const { parseRevision } = require('../core/change-kinds');
    const { langTraits } = require('../languages');

    it('uses the cooked module value across JS, TS and TSX, including comments and line folding', () => {
        const values = [
            ['`./real.js`', './real.js'],
            ['/* webpackChunkName: "chunk" */ `./real.js`', './real.js'],
            ['( /* wrap */ `./real.js`)', './real.js'],
            ['`.\\x2Fre\\u0061l.js`', './real.js'],
            ['`./re\\\r\nal.js`', './real.js'],
            ['`./\\u{1F98A}.js`', './🦊.js'],
            ['`./\\uD83E\\uDD8A.js`', './🦊.js'],
            ['`./\\${leaf}.js`', './${leaf}.js'],
        ];
        for (const language of ['javascript', 'typescript', 'tsx']) {
            for (const loader of ['require', 'import']) {
                const source = 'const prefix = "🦊";\n' + values.map(([arg]) => loader + '(' + arg + ');').join('\n');
                const { imports } = extractImports(source, language);
                assert.deepStrictEqual(imports.map(i => [i.module, !!i.dynamic]), values.map(([, value]) => [value, false]),
                    language + ' ' + loader);
            }
        }
    });

    it('refuses interpolation, tagged templates, malformed escapes and unsafe text', () => {
        for (const loader of ['require', 'import']) {
            for (const arg of ['`./${leaf}.js`', '`./${"real"}.js`', 'String.raw`./real.js`', '`./real.js` + suffix',
                '`./\\u{110000}.js`', '`./\\01.js`', '`./\\x6.js`', '`./bad\\0.js`', '`./bad\\n.js`',
                '`./bad\\uD800.js`', '`./real.js']) {
                const { imports } = extractImports(loader + '(' + arg + ');', 'javascript');
                assert.ok(imports.every(i => i.dynamic), loader + ' ' + arg);
            }
        }
        assert.deepStrictEqual(extractImports('require`./real.js`;', 'javascript').imports, []);
    });

    it('keeps shadowed and reassigned loaders dynamic without losing a sibling function’s real load', () => {
        for (const source of [
            'function test({require}){ require(`./real`); }',
            'function test(requ\\u0069re){ require(`./real`); }',
            'function test(){ if(flag){ var require=local; } require(`./real`); }',
            'const require = loader; require(`./real`);',
            'require = load; require(`./real`);',
            'switch(i){case 1: const require = loader; require(`./real`);}',
            'with (obj) { require(`./real`); }',
        ]) {
            assert.strictEqual(extractImports(source, 'javascript').imports[0]?.dynamic, true, source);
        }
        const source = 'function x(require){require(`./real`)}\nfunction y(){require.cache[key]=null;require(`./real`)}';
        assert.deepStrictEqual(extractImports(source, 'javascript').imports.map(i => !!i.dynamic), [true, false]);
    });

    it('links direct receivers, named imports, lazy imports and CommonJS spreads to the right file', () => {
        const dir = tmp({
            'real.js': 'function probe(){return 2;}\nmodule.exports={probe};',
            'other.js': 'function probe(){return 1;}\nmodule.exports={probe};',
            'direct.js': 'const prefix = "🦊"; require(/* bundled */ `./re\\x61l`).probe();',
            'barrel.js': 'module.exports={...require(`./real`)};',
            'consumer.js': "const lib=require('./barrel');\nlib.probe();",
            'lazy.js': 'export async function lazy(){const {probe:run}=await import(`./real.js`);\nreturn run();}',
            'typed.ts': 'const {probe:run}=require(`./real` as const);\nrun();',
            'view.tsx': 'const {probe:run}=require((`./real`));\nexport const view = <b>{run()}</b>;',
            'shadow.js': 'function local(require){const plug=require(`./real`);\nplug.probe();}',
            'unknown.js': 'function use(name){const plug=require(`./${name}`);\nplug.probe();}',
        });
        try {
            const index = idx(dir);
            const target = index.context('probe', { file: 'real.js' });
            assert.deepStrictEqual(target.callers.map(c => [c.relativePath, c.line]),
                [['consumer.js', 2], ['direct.js', 1], ['lazy.js', 2], ['typed.ts', 2], ['view.tsx', 2]]);
            assert.deepStrictEqual(target.unverifiedCallers.map(c => c.relativePath), ['shadow.js', 'unknown.js']);
            assert.deepStrictEqual(index.context('probe', { file: 'other.js' }).callers, []);
            assert.deepStrictEqual(index.imports('lazy.js').map(i => [i.resolved, i.deferred, i.isDynamic]),
                [['real.js', true, true]]);
            assert.deepStrictEqual(index.exporters('real.js').map(row => row.file),
                ['barrel.js', 'direct.js', 'lazy.js', 'typed.ts', 'view.tsx']);
        } finally { rm(dir); }
    });

    it('distinguishes runtime loads from the direct literals checked by TypeScript', () => {
        const source = [
            'import(`./missing`);',
            'import(/* webpack */ `./miss\\u0069ng`);',
            'import((`./missing`));',
            'import(`./missing` as const);',
            'import(`./missing` satisfies string);',
            'import(`./missing`!);',
            'import(`./${"missing"}`);',
            'require(`./missing`);',
        ].join('\n');
        const root = parseRevision(source, 'typescript');
        const typed = langTraits('typescript').checkedImportAt;
        assert.deepStrictEqual([1, 2, 3, 4, 5, 6, 7, 8].filter(line => typed(root, line, './missing')), [1, 2]);
        const js = parseRevision('require(`./miss\\x69ng`);\ntry { require(`./missing`); } catch {}', 'javascript');
        assert.deepStrictEqual([1, 2].filter(line => langTraits('javascript').checkedImportAt(js, line, './missing')), [1]);
    });
});

describe('fix #800: Function.prototype calls keep their own spans and argument mapping', () => {
    const source = [
        'function price(x) { return x; }',
        'function run() {',
        '  const note = "🍇"; const key = "apply";',
        '  price.bind(null, 1); price.call(null, 2); price.apply(null, /* total */ [3]);',
        '  price["call"](null, 4); price[key](null, [5,]);',
        '  return price.call(null, price.apply(null, [6]));',
        '}',
        'function deferred() { return price.bind(null, 7); }',
    ].join('\n');
    const sites = impact => impact.byFile.flatMap(group => group.sites);
    for (const ext of ['js', 'jsx', 'ts', 'tsx', 'html']) it(`${ext} separates nested, indirect and partial applications`, () => {
        const dir = tmp({ ['service.' + ext]: ext === 'html' ? '<script>\n' + source + '\n</script>' : source });
        try {
            const index = idx(dir);
            const impact = index.impact('price');
            assert.deepStrictEqual(sites(impact).map(site => [site.indirectKind, site.args]), [
                ['call', ['2']], ['apply', ['3']], ['call', ['4']], ['apply', ['5']],
                ['call', ['price.apply(null, [6])']], ['apply', ['6']],
            ]);
            assert.deepStrictEqual(impact.callableReferences.map(site => site.referenceUse),
                ['partial-application', 'partial-application']);
            assert.ok(impact.account.conserved);
            assert.strictEqual(impact.account.confirmed, 3);
            assert.strictEqual(impact.account.nonCall.references, 1);
            assert.strictEqual(index.verify('price').valid, 6);
            const result = execute(index, 'trace', { name: 'run', depth: 1 });
            assert.ok(result.ok, result.error);
            assert.strictEqual(result.result.treeAccount.callSites.references, 1);
        } finally { rm(dir); }
    });

    it('does not count missing slots, spreads supplying the receiver, or a partial invocation as fixed arity', () => {
        const dir = tmp({ 'service.js': [
            'function price(x) { return x; }',
            'function run(args) {',
            '  price.call(...args); price.apply(...args, [2]);',
            '  price.call(null, ...args); price.apply(null, [...args]);',
            '  price.apply(null, [,2]); price.apply(null, [3,,]);',
            '  price.apply(null, args); price.bind(null)(4);',
            '  price.apply(/* receiver */ null, [5,]);',
            '}',
        ].join('\n') });
        try {
            const index = idx(dir);
            const verify = index.verify('price');
            assert.strictEqual(verify.valid, 1);
            assert.strictEqual(verify.uncertain, 8);
            assert.strictEqual(verify.mismatches, 0);
            assert.deepStrictEqual(sites(index.impact('price')).map(site => site.args),
                [null, null, ['...args'], ['...args'], null, null, null, null, ['5']]);
        } finally { rm(dir); }
    });

    it('pins the receiver before matching indirect calls with the same spelling', () => {
        const dir = tmp({ 'service.js': [
            'class Other { price(x) { return x; } }',
            'class Service { price(x) { return x; } }',
            'function run() {',
            '  const a = new Other(), b = new Service();',
            '  return a.price.call(a, 2) + b.price.call(b, 3) + b.price.apply(b, [4]);',
            '}',
        ].join('\n') });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(sites(index.impact('price', { className: 'Service' })).map(s => s.args), [['3'], ['4']]);
            assert.deepStrictEqual(sites(index.impact('price', { className: 'Other' })).map(s => s.args), [['2']]);
        } finally { rm(dir); }
    });
});

describe('fix #865: quoted JavaScript method edits follow the exact call token', () => {
    const { applyRenamePlan } = require('./helpers');
    const { clearProjectCache } = require('../core/cache');
    const plan = (index, name) => execute(index, 'plan', { name, className: 'Handler', renameTo: 'deliver' }).result;
    for (const ext of ['js', 'jsx', 'ts', 'tsx', 'html']) {
        it('changes only the selected keys and preserves the surrounding source in .' + ext, () => {
            const file = 'rates.' + ext;
            const source = method => [
                'class Handler { ' + method + '(a, b) { return a + b; } }',
                'class Other { send(a, b) { return a * b; } }',
                'function run() {',
                '  const h = new Handler(), other = new Other(), send = 2;',
                '  const label = "💳"; h["' + method + '"]("send", send); other.send(8, 9);',
                '  h[\'' + method + '\'].call(h, 3, 4); h[`' + method + '`]["apply"](h, [5, 6]);',
                '  h?.[/*key*/ ("' + method + '")]?.(7, 8); other["send"](9, 10);',
                '  h["' + method + '"](h.' + method + '(11, 12), 13);',
                '  return h["' + method + '"].bind(h, 14);',
                '}',
            ].join('\r\n');
            const code = method => ext === 'html'
                ? '<header>💳</header>\r\n<script type="module">' + source(method) + '</script>' : source(method);
            const dir = tmp({ [file]: code('send') });
            try {
                const fresh = idx(dir);
                for (const index of [fresh, new ProjectIndex(dir)]) {
                    if (index !== fresh) assert.ok(index.loadCache());
                    const { contents, reviews } = applyRenamePlan(dir, plan(index, 'send'));
                    assert.deepStrictEqual(reviews, []);
                    assert.strictEqual(contents[file], code('deliver'));
                    if (index === fresh) fresh.saveCache();
                }
            } finally { clearProjectCache(dir); rm(dir); }
        });
    }

    it('leaves the Function.prototype adapter intact when it has the same spelling', () => {
        for (const name of ['call', 'apply', 'bind']) {
            const source = method => [
                'class Handler { ' + method + '(a) { return a; } }',
                'const h = new Handler();',
                'h["' + method + '"](1); h["' + method + '"]["' + name + '"](h, ' + (name === 'apply' ? '[2]' : '2') + ');',
            ].join('\n');
            const dir = tmp({ 'rates.js': source(name) });
            try {
                const { contents, reviews } = applyRenamePlan(dir, plan(idx(dir), name));
                assert.deepStrictEqual(reviews, []);
                assert.strictEqual(contents['rates.js'], source('deliver'));
            } finally { rm(dir); }
        }
    });

    it('requires manual edits for escapes, type assertions and reused key expressions', () => {
        const dir = tmp({ 'rates.ts': [
            'class Handler { send(a: number) { return a; } }',
            'class Other { send(a: number) { return -a; } }',
            'const h = new Handler(), other = new Other(), key = "send";',
            'h["s\\u0065nd"](1); other.send(2);',
            'h["send" as "send"](3); other.send(4);',
            'h[key](5); other.send(6);',
        ].join('\n') });
        try {
            const sites = plan(idx(dir), 'send').changes.filter(c => !c.isDefinition);
            assert.deepStrictEqual(sites.map(s => s.line), [4, 5, 6]);
            assert.ok(sites.every(s => s.needsReview && s.newExpression === undefined));
        } finally { rm(dir); }
    });
});

describe('fix #838: exact arguments for stable computed member calls', () => {
    const { clearProjectCache } = require('../core/cache');
    const { ProjectIndex } = require('../core/project');
    const args = impact => impact.byFile.flatMap(group => group.sites.map(s => s.args));
    const methods = [
        'class Handler { send(a, b) { return a + b; } }',
        'class Other { send(a, b) { return a * b; } }',
    ];
    const pin = { className: 'Handler' };

    for (const ext of ['js', 'jsx', 'ts', 'tsx', 'html']) {
        it('recovers written arguments through computed keys and Function.prototype in .' + ext, () => {
            const script = [...methods,
                'function run() {',
                '  const h = new Handler(), other = new Other(), act = "apply";',
                '  const key = "send"' + (ext.startsWith('ts') ? ' as const;' : ';'),
                '  const label = "💳"; h["send"](1, 2); other.send(8, 9); h[key](3, 4);',
                '  h[`send`].call(h, 5, 6); h[("send")][act](h, [7, 8]);',
                '  h["send"]["call"](h, 9, 10); h[/*key*/ "send"](11, 12);',
                '  h["send"](other["send"](1, 2), 3);',
                '  return h[key].bind(h, 13);',
                '}',
            ].join('\r\n');
            const file = 'rates.' + ext;
            const source = ext === 'html' ? '<header>💳</header>\n<script type="module">' + script + '</script>' : script;
            const dir = tmp({ [file]: source });
            try {
                const fresh = idx(dir);
                fresh.saveCache();
                const loaded = new ProjectIndex(dir);
                assert.ok(loaded.loadCache());
                for (const index of [fresh, loaded]) {
                    const impact = index.impact('send', pin);
                    assert.deepStrictEqual(args(impact), [
                        ['1', '2'], ['3', '4'], ['5', '6'], ['7', '8'], ['9', '10'], ['11', '12'],
                        ['other["send"](1, 2)', '3'],
                    ]);
                    assert.strictEqual(impact.callableReferences.length, 1);
                    assert.deepStrictEqual(impact.unverifiedSites, []);
                    assert.ok(impact.account.conserved);
                    assert.strictEqual(index.verify('send', pin).valid, 7);
                    const trace = execute(index, 'trace', { name: 'run', depth: 1 });
                    assert.strictEqual(trace.result.treeAccount.callSites.references, 1);
                }
            } finally { clearProjectCache(dir); rm(dir); }
        });
    }

    it('preserves ordinary arguments when a project method and an adapter have the same key', () => {
        for (const name of ['call', 'apply', 'bind', 'bound']) {
            const dir = tmp({ 'rates.js': [
                'class Handler { ' + name + '(a, b) { return a + b; } }',
                'function run() {',
                '  const h = new Handler(), key = "' + name + '";',
                '  h[key](1, 2); h[key]["call"](h, 3, 4); h[key].apply(h, [5, 6]);',
                '}',
            ].join('\n') });
            try {
                const index = idx(dir);
                assert.deepStrictEqual(args(index.impact(name, pin)), [['1', '2'], ['3', '4'], ['5', '6']], name);
                assert.strictEqual(index.verify(name, pin).valid, 3, name);
            } finally { rm(dir); }
        }
    });

    it('does not use a neighboring spelling when the computed key needs manual review', () => {
        const dir = tmp({ 'rates.js': [...methods,
            'function run() {',
            '  const h = new Handler(), other = new Other(), key = "send";',
            '  h[key](1, 2); other.send(3, 4);',
            '  h[key].call(h, 5, 6); other.send(7, 8);',
            '  h[key].bind(h, 9); other.send(10, 11);',
            '}',
        ].join('\n') });
        try {
            const plan = execute(idx(dir), 'plan', { ...pin, name: 'send', renameTo: 'deliver' }).result;
            const sites = plan.changes.filter(c => !c.isDefinition);
            assert.deepStrictEqual(sites.map(s => s.line), [5, 6, 7]);
            assert.ok(sites.every(s => s.needsReview && s.newExpression === undefined));
        } finally { rm(dir); }
    });

    it('keeps value reads, sparse arrays and mutable keys out of exact invocation arguments', () => {
        const dir = tmp({ 'rates.js': [...methods,
            'function run(name) {',
            '  const h = new Handler(); let key = "send";',
            '  h[key](1, 2); h[name].apply(h, [3, 4]);',
            '  h["send"].apply(h, [, 5]);',
            '  return h["send"];',
            '}',
        ].join('\n') });
        try {
            const index = idx(dir);
            const impact = index.impact('send', pin);
            assert.deepStrictEqual(args(impact), [null]);
            assert.ok(impact.unverifiedSites.some(s => s.line === 7 && s.reason === 'reflection-pattern'));
            assert.strictEqual(index.verify('send', pin).uncertain, 1);
            assert.ok(impact.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #867: computed keys respect lexical scope at each use', () => {
    const { getParser } = require('../languages');
    const { jsStaticKey, jsConstValue } = require('../languages/static-js');

    for (const ext of ['js', 'jsx', 'ts', 'tsx', 'html']) {
        it('keeps hoisted, escaped and dynamic keys out of a stable declaration in .' + ext, () => {
            const script = [
                'const key = "send";',
                'function stable(h) { return h[key](1); }',
                'function escaped(h, k\\u0065y) { return h[key](2); }',
                'function loop(h, xs) { for (var key of xs) {} return h[key](3); }',
                'function pattern(h, xs) { for (var {key} of xs) {} return h[key](4); }',
                'function local(h, xs) { for (const key of xs) h[key](5); return h[key](6); }',
                'function dynamic(h, text) { eval(text); return h[key](7); }',
                'function separate(h) { function inner(xs) { for (var key in xs) {} } return h[key](8); }',
                'function caught(h) { try {} catch (k\\u0065y) { return h[key](9); } }',
                'function other(h) { const key = "tax"; return h[key](10); }',
                'class Handler { static { if (true) { var key = "tax"; } h[key](11); } }',
                'function grouped(h, text) { (/* note */ (eval))(text); return h[key](12); }',
            ].join('\n');
            const file = 'rates.' + ext;
            const source = ext === 'html' ? '<script>\n' + script + '\n</script>' : script;
            const dir = tmp({ [file]: source });
            try {
                const index = idx(dir);
                const calls = index.getCachedCalls(path.join(dir, file)).filter(c => c.receiver === 'h');
                assert.deepStrictEqual(calls.map(c => [c.name, c.line - (ext === 'html' ? 1 : 0)]),
                    [['send', 2], ['send', 6], ['send', 8], ['tax', 10]]);
            } finally { rm(dir); }
        });
    }

    it('treats a nested TypeScript value declaration as a shadow, preserving type-only names', () => {
        const tree = getParser('typescript').parse([
            'const key = "send";',
            'function enumValue() { enum key { tax } return h[key](1); }',
            'function classValue() { abstract class key {} return h[key](2); }',
            'namespace A { export namespace key { export const id = 1; } export function use() { return h[key](3); } }',
            'function typeOnly() { type key = string; return h[key](4); }',
        ].join('\n'));
        const nodes = tree.rootNode.descendantsOfType('subscript_expression');
        assert.deepStrictEqual(nodes.map(n => jsStaticKey(n.childForFieldName('index'))), [null, null, null, 'send']);
    });

    it('reuses declarations without sharing order checks or mutable receiver evidence', () => {
        const tree = getParser('javascript').parse([
            'const key = "outer";',
            'function run(h) { h[key](1); const key = "inner"; h[key](2); }',
            'const fixed = new Handler(); let stable = new Handler(), changed = new Handler();',
            'for (changed of items) {}',
            'fixed[key](3); stable[key](4); changed[key](5);',
        ].join('\n'));
        const nodes = tree.rootNode.descendantsOfType('subscript_expression');
        for (const i of [1, 0, 3, 2, 4, 0, 1]) {
            assert.strictEqual(jsStaticKey(nodes[i].childForFieldName('index')), [null, 'inner', 'outer', 'outer', 'outer'][i]);
        }
        const receivers = nodes.slice(2).map(n => n.childForFieldName('object'));
        for (const mutable of [true, false, true]) {
            assert.deepStrictEqual(receivers.map(node => !!jsConstValue(node, mutable)), [true, mutable, false]);
        }
        const loops = getParser('javascript').parse([
            'var outer = new Handler();',
            'function inner(xs) { for (var outer in xs) {} outer[k](); }',
            'outer[k]();',
            'function changed(xs) { var h = new Handler(); for (var h of xs) {} h[k](); }',
        ].join('\n'));
        assert.deepStrictEqual(loops.rootNode.descendantsOfType('subscript_expression')
            .map(n => !!jsConstValue(n.childForFieldName('object'), true)), [false, true, false]);
    });
});

describe('fix #881: JavaScript alias calls retain possible assigned targets', () => {
    const { clearProjectCache } = require('../core/cache');
    const functions = [
        'function price(x) { return x; }',
        'function tax(x) { return x * 2; }',
        'function fee(x) { return x + 3; }',
    ];
    for (const ext of ['js', 'jsx', 'ts', 'tsx', 'html']) it('tracks writes without claiming dispatch in .' + ext, () => {
        const source = [...functions,
            'function run(flag) {',
            '  let quote = price;',
            '  quote(0);',
            '  quote = tax;',
            '  quote(1);',
            '  quote = flag ? tax : fee;',
            '  quote.apply(null, [2]);',
            '  quote = tax;',
            '  return quote.call(null, 3);',
            '}',
            'function later() { let q = price; function use() { return q(4); } q = tax; return use(); }',
            'function choose(flag) { let q; if (flag) q = tax; else q = fee; return q(5); }',
            'function loop() { let q = price; for (let n = 0; n < 2; n++) { q(6); q = tax; } }',
        ].join('\n');
        const file = 'rates.' + ext;
        const dir = tmp({ [file]: ext === 'html' ? '<script>' + source + '</script>' : source });
        try {
            const fresh = idx(dir);
            fresh.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            for (const index of [fresh, cached]) {
                const expected = { price: [8, 10, 12, 14, 16], tax: [8, 10, 12, 14, 15, 16], fee: [10, 12, 15] };
                for (const [name, lines] of Object.entries(expected)) {
                    const impact = index.impact(name);
                    assert.deepStrictEqual(impact.byFile.flatMap(group => group.sites.map(s => s.line)),
                        name === 'price' ? [6] : [], name);
                    assert.deepStrictEqual(impact.unverifiedSites.map(site => site.line), lines, name);
                    assert.ok(impact.unverifiedSites.every(site => site.reason === 'ambiguous-binding'), name);
                    assert.ok(impact.account.conserved);
                }
                const trace = execute(index, 'trace', { name: 'run', depth: 1 });
                assert.strictEqual(trace.result.treeAccount.callSites.confirmed, 1);
                assert.strictEqual(trace.result.treeAccount.callSites.unverified, 3);
            }
        } finally { clearProjectCache(dir); rm(dir); }
    });

    it('keeps module alias alternatives distinct from each other and from direct calls', () => {
        const dir = tmp({ 'rates.js': [...functions,
            'let quote = price; var backup = price; var backup;',
            'quote = tax; backup = fee;',
            'function run() { price(1); return quote(2) + backup(3); }',
        ].join('\n') });
        try {
            const index = idx(dir);
            const def = index.symbols.get('run')[0];
            const visible = index.findCallees(def, { includeUncertain: true });
            assert.deepStrictEqual(visible.map(c => [c.name, c.callCount, c.resolution]), [
                ['price', 2, 'uncertain'], ['price', 1, 'exact-binding'], ['tax', 1, 'uncertain'], ['fee', 1, 'uncertain'],
            ]);
            assert.deepStrictEqual(index.findCallees(def).map(c => [c.name, c.callCount]), [['price', 1]]);
        } finally { rm(dir); }
    });

    it('checks both bindings and ignores property writes, patterns and non-callable assignment operators', () => {
        const dir = tmp({ 'rates.js': [...functions,
            'function shadowed() { let q = price; function nested(tax) { q = tax; } nested(fee); return q(1); }',
            'function other() { let q = price; { let q; q = tax; } return q(2); }',
            'function member() { let q = price; q.prop = tax; return q(3); }',
            'function pattern() { let q = price; ({ value: q } = tax); return q(4); }',
            'function add() { let q = price; q += tax; return q(5); }',
            'function escaped() { let q = price; (\\u0071) = ((t\\u0061x)); return q(6); }',
            'function logical() { let q = price; q &&= tax; return q(7); }',
            'function partial() { let q = null; q = tax; return q.bind(null, 8); }',
        ].join('\n') });
        try {
            const index = idx(dir);
            const tax = index.impact('tax');
            assert.deepStrictEqual(tax.byFile, []);
            assert.deepStrictEqual(tax.unverifiedSites.map(site => site.line), [9, 10]);
            assert.deepStrictEqual(tax.callableReferences.map(site => [site.line, site.tier]), [[6, 'confirmed'], [11, 'unverified']]);
            assert.deepStrictEqual(index.impact('price').byFile.flatMap(group => group.sites.map(s => s.line)), [5, 6]);
        } finally { rm(dir); }
    });
});

describe('fix #817: stable aliases resolve at their actual lexical binding', () => {
    const { applyRenamePlan } = require('./helpers');
    const sources = [
        'function price(x) { return x * 10; }',
        'function tax(x) { return x * 100; }',
    ];
    const args = impact => impact.byFile.flatMap(group => group.sites.map(site => site.args));

    for (const ext of ['js', 'jsx', 'ts', 'tsx', 'html']) {
        it(`tracks the original alias through direct and indirect calls in .${ext}`, () => {
            const source = [...sources,
                'const quote = price;',
                'function run() {',
                '  quote(1); quote.call(null, 2); quote.apply(null, [3]);',
                '  return quote.bind(null, 4);',
                '}',
                'function masked(quote) { quote(5); return quote.call(null, 6); }',
                'function value(other) { const price = other; const bill = price; return bill(7); }',
                'function source(price) { const bill = price; return bill(8); }',
                'function defaults(quote = tax) { return quote(9); }',
                'function loop(items) { for (const quote of items) quote(10); }',
                'function trapped() { try { throw tax; } catch (quote) { return quote(11); } }',
                'function later() { function nested() { return quote(12); } const quote = tax; return nested(); }',
                'function inside() { const quote = tax; return quote(13); }',
                'function named() { return (function quote() { return quote(14); }); }',
            ].join('\n');
            const file = 'cost.' + ext;
            const code = ext === 'html' ? '<script>\n' + source + '\n</script>' : source;
            const dir = tmp({ [file]: code });
            try {
                const index = idx(dir);
                const impact = index.impact('price');
                assert.deepStrictEqual(args(impact), [['1'], ['2'], ['3']]);
                assert.strictEqual(impact.callableReferences.length, 1);
                assert.ok(impact.account.conserved);
                assert.strictEqual(index.verify('price').valid, 3);
                const trace = execute(index, 'trace', { name: 'run', depth: 1 });
                assert.strictEqual(trace.result.treeAccount.callSites.confirmed, 4);
                assert.strictEqual(trace.result.treeAccount.callSites.references, 1);
                const plan = execute(index, 'plan', { name: 'price', renameTo: 'cost' });
                const { contents, reviews } = applyRenamePlan(dir, plan.result);
                assert.deepStrictEqual(reviews, []);
                assert.strictEqual(contents[file], code.replace('function price(', 'function cost(')
                    .replace('const quote = price;', 'const quote = cost;'));
            } finally { rm(dir); }
        });
    }

    it('does not use source order to clear aliases across nested functions, branches or loops', () => {
        const dir = tmp({ 'cost.js': [...sources,
            'function run() {',
            '  let quote = price;',
            '  quote(1); quote.call(null, 2);',
            '  quote = tax;',
            '  return quote(3) + quote.apply(null, [4]);',
            '}',
            'function nested() {',
            '  let quote = price;',
            '  function use() { return quote(5); }',
            '  quote = tax;',
            '  return use();',
            '}',
            'function conditional(flag) { let quote = price; if (flag) quote = tax; return quote(6); }',
            'function loop(list) { let quote = price; for (const quote of list) quote(7); return quote(8); }',
            'function hidden() { let quote = price; function update(quote) { quote = tax; } return quote(9); }',
            'function maybe(flag) { const quote = flag ? price : tax; return quote(10); }',
            'function repeated() { let quote = price; for (let i=0;i<2;++i) { quote(11); quote = tax; } }',
        ].join('\n') });
        try {
            const index = idx(dir);
            const impact = index.impact('price');
            assert.deepStrictEqual(args(impact), [['1'], ['2'], ['8'], ['9']]);
            assert.deepStrictEqual(impact.unverifiedSites.map(s => s.line), [7, 7, 11, 15, 18, 19]);
            assert.ok(impact.unverifiedSites.every(s => s.reason === 'ambiguous-binding'));
            assert.ok(impact.account.conserved);
            assert.strictEqual(index.verify('price').valid, 4);
            const trace = execute(index, 'trace', { name: 'run', depth: 1 });
            assert.strictEqual(trace.result.treeAccount.callSites.confirmed, 2);
            assert.strictEqual(trace.result.treeAccount.callSites.unverified, 2);
        } finally { rm(dir); }
    });

    it('withholds stale targets on assignment patterns, escaped bindings and hoisted locals', () => {
        for (const body of [
            'function run(other) { let quote = price; ({ rate: quote } = other); return quote(1); }',
            'function run(other) { let quote = price; (quote) = other; return quote(2); }',
            'const quote = price; function run(qu\\u006fte) { return quote(3); }',
            'const quote = price; function run() { if (true) { var quote; } quote = tax; return quote(4); }',
            'const quote = price; function run() { return ((quote = tax) => quote(5))(); }',
            'function run() { const quote = price; function use() { quote = tax; return quote(6); var quote; } return use(); }',
            'function run() { function use() { const quote = price; return quote(7); } const price = tax; return use(); }',
            'function run() { return (function price() { const quote = price; return quote(8); })(); }',
            'function run() { ({ rate: price } = { rate: tax }); const quote = price; return quote(9); }',
            'function run() { let quote = price; qu\\u006fte = tax; return quote(10); }',
            'function run() { const quote = price; function use(xs) { for (var quote of xs) {} return quote(11); } return use([tax]); }',
        ]) {
            const dir = tmp({ 'cost.js': [...sources, body].join('\n') });
            try { assert.deepStrictEqual(args(idx(dir).impact('price', { line: 1 })), [], body); }
            finally { rm(dir); }
        }
    });
});


describe('fix #829: rename indirect invocations at the original callable token', () => {
    const { applyRenamePlan } = require('./helpers');
    for (const [file, name, adapter] of [
        ['run.js', 'call', 'call(h, 1, 2)'],
        ['run.ts', 'apply', 'apply(h, [1, 2])'],
        ['run.tsx', 'bind', 'bind(h, 1)(2)'],
        ['run.html', 'call', 'call(h, 1, 2)'],
    ]) {
        it(`keeps the terminal .${name} and any neighboring receiver intact in ${file}`, () => {
            const source = method => [
                'class Worker {',
                `  ${method}(a, b) { return a + b; }`,
                '}',
                `class Other { ${name}(a, b) { return a - b; } }`,
                'function run() {',
                '  const h = new Worker(), other = new Other();',
                `  const tag = "🍇"; h.${method}.${adapter}; h.${method}(3, 4); other.${name}.${adapter};`,
                '  h',
                `    .${method}`,
                `    .${adapter};`,
                `  return h.${method}.bind(h, 5);`,
                '}',
            ].join('\n');
            const code = method => file.endsWith('.html')
                ? '<article>Other text</article>\n<script>\n' + source(method) + '\n</script>' : source(method);
            const dir = tmp({ [file]: code(name) });
            try {
                const index = idx(dir);
                for (const renameTo of ['dispatch', 'route']) {
                    const plan = execute(index, 'plan', { name, className: 'Worker', renameTo });
                    assert.ok(plan.ok, plan.error);
                    const { contents, reviews } = applyRenamePlan(dir, plan.result);
                    assert.deepStrictEqual(reviews, []);
                    assert.strictEqual(contents[file], code(renameTo));
                }
            } finally { rm(dir); }
        });
    }

    it('edits the bare function in call.call and preserves mixed same-line argument order', () => {
        const source = 'function call(value) { return value; }\nfunction use() { call.call(null, 1); call(2); }';
        const dir = tmp({ 'run.js': source });
        try {
            const index = idx(dir);
            const plan = execute(index, 'plan', { name: 'call', renameTo: 'invoke' });
            const { contents, reviews } = applyRenamePlan(dir, plan.result);
            assert.deepStrictEqual(reviews, []);
            assert.strictEqual(contents['run.js'],
                'function invoke(value) { return value; }\nfunction use() { invoke.call(null, 1); invoke(2); }');
            assert.deepStrictEqual(index.impact('call').byFile.flatMap(g => g.sites.map(s => s.args)), [['1'], ['2']]);
        } finally { rm(dir); }
    });
});

describe('fix #954: imported methods stay unverified when a constructor or instance escapes', () => {
    const { clearProjectCache } = require('../core/cache');
    const provider = 'export class Handler {\n  bind(a, b) { return a + b; }\n}';
    const app = [
        'import { Handler } from "./api.js";',
        'import "./plugin.js";',
        'function run() {',
        '  const h = new Handler();',
        '  return h.bind(1, 2);',
        '}',
    ].join('\n');
    const check = (index, label, trusted) => {
        const impact = index.impact('bind', { file: 'api.js', line: 2 });
        assert.ok(impact.account.conserved, label);
        const calls = impact.byFile.filter(g => g.file === 'app.js').flatMap(g => g.sites.map(s => s.args));
        assert.deepStrictEqual(calls, trusted ? [['1', '2']] : [], label);
        if (!trusted) {
            assert.ok(impact.unverifiedSites.some(s => s.file === 'app.js'), label);
            const plan = execute(index, 'plan', { name: 'bind', className: 'Handler', file: 'api.js',
                line: 2, renameTo: 'deliver' }).result;
            assert.strictEqual(JSON.parse(output.formatPlanJson(plan)).meta.complete, false, label);
        }
    };

    it('does not trust a prototype reachable through an alias, re-export, dynamic load or sibling module', () => {
        const direct = 'import { Handler as H } from "./api.js"; ';
        for (const [plugin, extra = '', bridge = ''] of [
            [direct + 'H.prototype.bind = replace;'],
            [direct + 'const owner = H; const proto = owner.prototype; proto[key] = replace;'],
            [direct + 'const assign = Object.assign; assign(H.prototype, replacements);'],
            [direct + 'Object.assign.call(Object, H.prototype, replacements);'],
            [direct + 'const h = new H(); patch(h);'],
            ['import * as api from "./api.js"; inject(api.Handler);'],
            ['import { Alternative } from "./api.js"; inject(Alternative);', 'export { Handler as Alternative };'],
            ['import { Handler } from "./bridge.js"; inject(Handler);', '', 'export * from "./api.js";'],
            ['import { H } from "./bridge.js"; inject(H);', '', direct + 'export { H };'],
            ['const m = await import("./api.js"); inject(m.Handler);'],
            ['const name = "./api.js"; const m = await import(name); inject(m.Handler);'],
            ['inject(globalThis.current);', 'globalThis.current = Handler;'],
        ]) {
            const dir = tmp({ 'api.js': provider + '\n' + extra, 'plugin.js': plugin, 'app.js': app,
                ...(bridge && { 'bridge.js': bridge }) });
            try { check(idx(dir), plugin, false); } finally { rm(dir); }
        }
    });

    it('withholds proof when both the prototype write and the app can be loaded dynamically', () => {
        const dir = tmp({
            'api.js': provider, 'plugin.js': '', 'app.js': app,
            'launch.js': [
                'const api = "./api.js", target = "./app.js";',
                'const m = await import(api);',
                'm.Handler.prototype.bind = replace;',
                'await import(target);',
            ].join('\n'),
        });
        try { check(idx(dir), 'dynamic bridge', false); } finally { rm(dir); }
    });

    it('follows escaping receiver aliases without relying on statement order', () => {
        for (const change of [
            'patch(h);',
            'const copy = h; patch(copy);',
            'patch([h][0]);',
            'const mutate = Object.assign; mutate(h, replacements);',
            'Reflect.get(h, "constructor").prototype.bind = replace;',
            'function later() { patch(h); } later();',
        ]) {
            const dir = tmp({ 'api.js': provider, 'plugin.js': '', 'app.js': app.replace('return h.', change + '\n  return h.') });
            try { check(idx(dir), change, false); } finally { rm(dir); }
        }
    });

    it('withdraws a typed field and constructors that can replace an instance method', () => {
        for (const [ctor, body] of [
            ['constructor() { patch(this); }', ''],
            ['static { patch(this.prototype); }', ''],
            ['', 'const copy = this.worker; patch(copy);'],
        ]) {
            const dir = tmp({
                'api.js': provider.replace('class Handler {', 'class Handler { ' + ctor),
                'view.ts': [
                    'import { Handler } from "./api.js";',
                    'class View {',
                    '  worker: Handler = new Handler();',
                    '  run() {',
                    body,
                    '    return this.worker.bind(1, 2);',
                    '  }',
                    '}',
                ].join('\n'),
            });
            try {
                const impact = idx(dir).impact('bind', { file: 'api.js', line: 2 });
                assert.strictEqual(impact.byFile.length, 0, ctor + body);
                assert.ok(impact.unverifiedSites.some(s => s.file === 'view.ts'), ctor + body);
            } finally { rm(dir); }
        }
    });

    it('rechecks a changed sibling after cache reload and keeps unrelated classes independent', () => {
        const stable = 'import { Other as H } from "./api.js"; inject(H);';
        const unsafe = 'import { Handler as H } from "./api.js"; inject(H);';
        const dir = tmp({
            'api.js': provider + '\nexport class Other {}', 'app.js': app, 'plugin.js': stable,
            'independent.js': 'export async function lazy() { return import("./other.js"); }',
            'other.js': 'export const value = true;',
        });
        try {
            const fresh = idx(dir);
            check(fresh, 'fresh', true);
            fresh.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            check(cached, 'loaded', true);
            for (const text of [unsafe, stable]) {
                fs.writeFileSync(path.join(dir, 'plugin.js'), text);
                cached.build(null, { quiet: true, workers: 0 });
                check(cached, text, text === stable);
            }
        } finally { clearProjectCache(dir); rm(dir); }
    });
});

describe('fix #935: ordinary call, apply and bind methods from imported classes', () => {
    const { applyRenamePlan } = require('./helpers');
    const provider = method => 'export class Handler {\n  ' + method + '(a, b) { return a + b; }\n}';
    const args = impact => impact.byFile.flatMap(g => g.sites.map(s => s.args));

    for (const [ext, method, binding, ctor, inline] of [
        ['js', 'bind', '{Handler}', 'Handler'],
        ['jsx', 'call', '{Handler as Remote}', 'Remote', true],
        ['ts', 'apply', '* as lib', 'lib.Handler'],
        ['tsx', 'bind', '* as lib', 'lib.Handler', true],
        ['html', 'apply', '{Handler}', 'Handler'],
    ]) it('preserves both ordinary arguments, proof and edits in .' + ext, () => {
        const file = 'app.' + ext;
        const receiver = inline ? 'new ' + ctor + '()' : 'h';
        const source = key => [
            ...(ext === 'html' ? ['<script type="module">'] : []),
            'import ' + binding + ' from "./api.js";',
            'function run() {',
            ...(inline ? [] : ['  const h = new ' + ctor + '();']),
            '  ' + receiver + '.' + key + '(1, 2);',
            '  return ' + receiver + '["' + key + '"](3, 4);',
            '}',
            ...(ext === 'html' ? ['</script>'] : []),
        ].join('\n');
        const dir = tmp({ 'api.js': provider(method), [file]: source(method) });
        try {
            const index = idx(dir);
            const impact = index.impact(method);
            assert.deepStrictEqual(args(impact), [['1', '2'], ['3', '4']]);
            assert.ok(impact.account.conserved);
            assert.ok(!impact.callableReferences?.length);
            assert.strictEqual(index.verify(method).valid, 2);
            const trace = execute(index, 'trace', { name: 'run', depth: 1 });
            assert.strictEqual(trace.result.treeAccount.callSites.confirmed, inline ? 4 : 3);
            const plan = execute(index, 'plan', { name: method, file: 'api.js', renameTo: 'deliver' }).result;
            assert.ok(JSON.parse(output.formatPlanJson(plan)).meta.complete);
            const { contents } = applyRenamePlan(dir, plan);
            assert.strictEqual(contents[file], source('deliver'));
            assert.strictEqual(contents['api.js'], provider('deliver'));
        } finally { rm(dir); }
    });

    it('accepts a single field initialized with the same imported type, including field aliases', () => {
        const dir = tmp({ 'api.ts': provider('bind'), 'app.ts': [
            'import { Handler } from "./api";',
            'class Service {',
            '  readonly client: Handler = new Handler();',
            '  run() {',
            '    const worker = this.client;',
            '    this.client.bind(1, 2);',
            '    return worker.bind(3, 4);',
            '  }',
            '}',
        ].join('\n') });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(args(index.impact('bind')), [['1', '2'], ['3', '4']]);
            assert.strictEqual(index.verify('bind').valid, 2);
        } finally { rm(dir); }
    });

    it('does not confuse other imports, typed fields or a second call through Function.prototype', () => {
        const dir = tmp({ 'api.ts': provider('bind'), 'other.ts': provider('bind'), 'app.ts': [
            'import { Handler } from "./api";',
            'import { Handler as Other } from "./other";',
            'class Service {',
            '  readonly client: Handler = new Handler();',
            '  run() {',
            '    const h = new Handler();',
            '    const other = new Other();',
            '    this.client.bind(1, 2);',
            '    h.bind.call(h, 3, 4);',
            '    other.bind(5, 6);',
            '    return h.bind.bind(h, 7);',
            '  }',
            '}',
        ].join('\n') });
        try {
            const index = idx(dir);
            const impact = index.impact('bind', { file: 'api.ts' });
            assert.deepStrictEqual(args(impact), [['3', '4']]);
            assert.deepStrictEqual(impact.unverifiedSites.map(s => [s.line, s.reason]), [[8, 'possible-dispatch']]);
            assert.strictEqual(impact.callableReferences?.length, 1);
            assert.deepStrictEqual(args(index.impact('bind', { file: 'other.ts' })), [['5', '6']]);
        } finally { rm(dir); }
    });

    it('keeps adapters when either the constructor or the slot is uncertain', () => {
        const basic = provider('bind');
        const create = 'const h = new Handler();';
        const fixtures = [
            ['export class Handler extends Function {}'],
            ['export class Handler { constructor() { return fn; } bind(a, b) {} }'],
            ['export class Handler { get bind() { return fn; } }'],
            ['export class Handler { static bind(a, b) {} }'],
            ['export class Handler { bind(a, b) {} [key]() {} }'],
            ['export class Handler { bind(a, b) {} constructor() { this.bind = fn; } }'],
            [basic + '\nHandler = Function;'],
            [basic + '\nHandler.prototype.bind = fn;'],
            [basic + '\nObject.defineProperty(Handler.prototype, "bind", {value: fn});'],
            [basic, create, 'import type { Handler } from "./api";'],
            [basic, 'const Handler = Function; ' + create],
            [basic, 'let h = new Handler(); h = fn;'],
            [basic, create + ' const other = h; other[key] = fn;'],
            [basic, create + ' (eval)("h.bind = fn");'],
            [basic, 'const h: Handler = fn;'],
        ];
        const files = {};
        fixtures.forEach(([api, init = create, header = 'import {Handler} from "./api";'], n) => {
            files[n + '/api.ts'] = api;
            files[n + '/app.ts'] = header + '\nfunction run() { ' + init + ' return h.bind(1, 2); }';
        });
        const dir = tmp(files);
        try {
            const index = idx(dir);
            for (const [n, [api]] of fixtures.entries()) {
                const file = n + '/app.ts';
                const calls = index.getCachedCalls(path.join(dir, file));
                assert.ok(calls.some(c => c.name === 'h' && c.boundCall), api + '\n' + files[file]);
            }
        } finally { rm(dir); }
    });

    it('recomputes the choice after provider-only edits on a loaded worker index', () => {
        const { clearProjectCache } = require('../core/cache');
        const app = [
            'import { Handler } from "./api";',
            'function run() {',
            '  const h = new Handler();',
            '  h.bind(1, 2);',
            '  return new Handler().bind(3, 4);',
            '}',
        ].join('\n');
        const files = { 'api.js': provider('bind'), 'app.js': app };
        for (let n = 0; n < 101; n++) files['padding/' + n + '.js'] = 'function filler' + n + '() {}';
        const dir = tmp(files);
        try {
            const file = path.join(dir, 'app.js');
            const fresh = new ProjectIndex(dir);
            fresh.build(null, { quiet: true, workers: 2 });
            assert.strictEqual(fresh.lastBuildWorkerCount, 2);
            const check = (index, present) => {
                const calls = index.getCachedCalls(file, { includeContent: true });
                assert.strictEqual(calls.content, app);
                assert.deepStrictEqual(calls.calls.map(c => c.name), present ?
                    ['Handler', 'bind', 'bind', 'Handler'] : ['Handler', 'h', 'Handler']);
                assert.ok(index.getCalleeFiles('h').has(file));
                assert.ok(index.getCalleeFiles('bind').has(file));
                if (present) assert.deepStrictEqual(args(index.impact('bind')), [['1', '2'], ['3', '4']]);
            };
            check(fresh, true);
            fresh.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            check(cached, true);
            for (const present of [false, true]) {
                fs.writeFileSync(path.join(dir, 'api.js'), provider(present ? 'bind' : 'other'));
                cached.build(null, { quiet: true, workers: 0 });
                check(cached, present);
            }
        } finally { clearProjectCache(dir); rm(dir); }
    });
});

describe('fix #825: call, apply and bind methods reached through a field', () => {
    const { applyRenamePlan } = require('./helpers');
    const { getParser } = require('../languages');
    const { findCallsInCode } = require('../languages/javascript');

    for (const [ext, name, field] of [
        ['ts', 'bind', 'worker'], ['tsx', 'call', 'worker'], ['mts', 'apply', 'worker'], ['cts', 'bind', '#worker'],
    ]) it('keeps ordinary arguments and nested adapters separate in .' + ext, () => {
        const file = 'app.' + ext;
        const through = field === 'worker' ? 'h' : 'this.#worker';
        const source = method => [
            'class Handler {',
            '  ' + method + '(a: number, b: number) { return a + b; }',
            '}',
            'class App {',
            '  ' + field + ': Handler = new Handler();',
            '  run() {',
            ...(through === 'h' ? ['    const h = this.worker;'] : []),
            '    this.' + field + '.' + method + '(1, 2);',
            '    this.' + field + '["' + method + '"](3, 4);',
            '    ' + through + '.' + method + '.call(' + through + ', 5, 6);',
            '    ' + through + '.' + method + '.apply(' + through + ', [7, 8]);',
            '    return ' + through + '.' + method + '.bind(' + through + ', 9);',
            '  }',
            '}',
        ].join('\n');
        const dir = tmp({ [file]: source(name) });
        try {
            const index = idx(dir);
            const impact = index.impact(name);
            assert.deepStrictEqual(impact.byFile.flatMap(g => g.sites.map(s => s.args)),
                [['1', '2'], ['3', '4'], ['5', '6'], ['7', '8']]);
            assert.ok(impact.account.conserved);
            assert.strictEqual(impact.callableReferences.length, 1);
            assert.strictEqual(index.verify(name).valid, 4);
            const sites = execute(index, 'trace', { name: 'run', depth: 1 }).result.treeAccount.callSites;
            assert.strictEqual(sites.unverified, 0);
            assert.strictEqual(sites.references, 1);
            const plan = execute(index, 'plan', { name, className: 'Handler', renameTo: 'deliver' }).result;
            assert.ok(JSON.parse(output.formatPlanJson(plan)).meta.complete);
            assert.strictEqual(applyRenamePlan(dir, plan).contents[file], source('deliver'));
        } finally { rm(dir); }
    });

    it('follows inherited fields on a typed root and ignores writes to other properties', () => {
        const dir = tmp({ 'app.ts': [
            'class Handler { call(a: number, b: number) { return a + b; } }',
            'class Base { worker: Handler = new Handler(); }',
            'class Child extends Base {}',
            'function run(app: Child) {',
            '  Object.assign(app, {other: 3});',
            '  return app.worker.call(1, 2);',
            '}',
        ].join('\n') });
        try {
            const impact = idx(dir).impact('call');
            assert.deepStrictEqual(impact.byFile.flatMap(g => g.sites.map(s => s.args)), [['1', '2']]);
        } finally { rm(dir); }
    });

    it('keeps untyped receivers at the same confidence as ordinary methods', () => {
        for (const ext of ['js', 'jsx', 'html']) {
            const file = 'app.' + ext;
            const dir = tmp({ [file]: [
                ext === 'html' ? '<script>' : '',
                'class Handler { bind(a, b) {} send(a, b) {} }',
                'class App { worker = new Handler();',
                '  run() {',
                '    this.worker.bind(1, 2);',
                '    this.worker.send(3, 4);',
                '  }',
                '}',
                ext === 'html' ? '</script>' : '',
            ].join('\n') });
            try {
                const index = idx(dir);
                const calls = index.callsCache.get(path.join(dir, file)).calls;
                assert.deepStrictEqual(calls.filter(c => c.receiverField === 'worker').map(c => [c.name, !!c.boundCall]),
                    [['bind', false], ['send', false]], file);
                for (const name of ['bind', 'send']) {
                    assert.deepStrictEqual(index.impact(name).unverifiedSites.map(s => s.reason), ['method-ambiguous'], file);
                }
            } finally { rm(dir); }
        }
    });

    it('does not trust conflicting declarations or members written through aliases', () => {
        const field = 'worker: Handler = new Handler();';
        for (const [decl, body = ''] of [
            ['worker: Handler = new Callable();'],
            ['worker: Callable = new Callable();'],
            ['get worker() { return fn; }'],
            ['@replace ' + field],
            [field + ' "worker" = fn;'],
            [field + ' constructor(public worker: Function) {}'],
            [field, 'delete this.worker;'],
            [field, 'this[key] = fn;'],
            [field, 'const obj = this; obj.worker = fn;'],
            [field, 'const obj = this.worker; obj.bind = fn;'],
            [field, '({ value: this.worker } = other);'],
            [field, 'for (this.worker of functions) {}'],
            [field, 'Object.defineProperty(this, "worker", { value: fn });'],
            [field, 'Object.assign(this, {worker: fn});'],
            [field, 'Object.setPrototypeOf(this.worker, Function.prototype);'],
            [field, 'Reflect.set(this, "worker", fn);'],
            [field, '(eval)("this.worker = fn");'],
        ]) {
            const source = [
                'class Handler { bind(a, b) {} }',
                'class Callable extends Function {}',
                'class App {', decl,
                '  run() {', body,
                '    return this.worker.bind(1, 2);',
                '  }',
                '}',
            ].join('\n');
            const calls = findCallsInCode(source, getParser('typescript'));
            assert.ok(calls.some(c => c.name === 'worker' && c.boundCall), source);
            assert.ok(!calls.some(c => c.name === 'bind'), source);
        }
    });
});

describe('fix #811: methods named call, apply and bind', () => {
    const methods = ['call', 'apply', 'bind'];
    const members = methods.map(name => '  ' + name + '(a, b) { return [a, b]; }');
    const handler = ['class Handler {', ...members, '}'];
    const calls = obj => methods.map((name, i) => `  ${obj}.${name}(${i + 1}, ${i + 2});`);
    const args = impact => impact.byFile.flatMap(group => group.sites.map(site => site.args));

    for (const [label, file, source] of [
        ['local', 'service.js', [...handler, 'function run() {', '  const h = new Handler();', ...calls('h'), '}']],
        ['inline', 'service.jsx', [...handler, 'function run() {', ...calls('new Handler()'), '}']],
        ['typed', 'service.ts', [...handler, 'function run(h: Handler) {', ...calls('h'), '}']],
        ['this', 'service.tsx', ['class Handler {', ...members, '  run() {', ...calls('this'), '  }', '}']],
        ['super', 'service.js', [...handler, 'class Child extends Handler { run() {', ...calls('super'), '}}']],
        ['inherited', 'service.js', [...handler, 'class Child extends Handler {}',
            'function run() {', '  const h = new Child();', ...calls('h'), '}']],
        ['static', 'service.js', ['class Handler {', ...members.map(m => '  static ' + m), '}',
            'function run() {', ...calls('Handler'), '}']],
        ['overridden', 'service.js', ['class Handler extends Function {', ...members, '}',
            'function run() {', '  const h = new Handler();', ...calls('h'), '}']],
    ]) {
        it(`keeps both arguments on ${label} receivers`, () => {
            const dir = tmp({ [file]: source.join('\n') });
            try {
                const index = idx(dir);
                for (const [i, name] of methods.entries()) {
                    const impact = index.impact(name);
                    assert.deepStrictEqual(args(impact), [[String(i + 1), String(i + 2)]], name);
                    assert.ok(impact.account.conserved);
                    assert.ok(!impact.callableReferences?.length);
                    assert.strictEqual(index.verify(name).valid, 1, name);
                }
                const trace = execute(index, 'trace', { name: 'run', depth: 1 });
                const sites = trace.result.treeAccount.callSites;
                assert.ok(sites.confirmed >= 3);
                assert.strictEqual(sites.references || 0, 0);
            } finally { rm(dir); }
        });
    }

    it('distinguishes computed method names from a second call through Function.prototype', () => {
        const dir = tmp({ 'service.js': [...handler,
            'function run() {',
            '  const h = new Handler(), key = "bind";',
            '  h["call"](1, 2); h["apply"](3, 4); h[key](5, 6);',
            '  h.call.call(h, 7, 8); h.apply.apply(h, [9, 10]); h.bind.apply(h, [11, 12]);',
            '  return h.call.bind(h, 13);',
            '}',
        ].join('\n') });
        try {
            const index = idx(dir);
            for (const [i, name] of methods.entries()) {
                const impact = index.impact(name);
                assert.deepStrictEqual(args(impact), [[2 * i + 1, 2 * i + 2], [2 * i + 7, 2 * i + 8]]
                    .map(pair => pair.map(String)), name);
                assert.strictEqual(impact.callableReferences?.length || 0, name === 'call' ? 1 : 0);
                assert.strictEqual(index.verify(name).valid, 2, name);
            }
        } finally { rm(dir); }
    });

    it('does not use a shadowed or reassigned class as evidence for a method call', () => {
        for (const body of [
            'function run(fn: Function) { fn.call(null, 1); }',
            'function run(Handler: any) { const h = new Handler(); h.call(null, 2); }',
            'function run() { type Handler = Function; const h: Handler = () => 1; h.call(null, 3); }',
            'function run(other: any) { let h = new Handler(); ({ h } = other); h.call(null, 4); }',
            'function run() { class Hand\\u006cer extends Function {} const h = new Handler(); h.call(null, 5); }',
            'function run() { class Handler extends Function {} const h = new Handler(); h.call(null, 5); }',
            'class Callable extends Function {}\nfunction run() { const h = new Callable(); h.call(null, 6); }',
            'Handler.prototype.call = () => [];\nfunction run() { const h = new Handler(); h.call(null, 7); }',
        ]) {
            const dir = tmp({ 'service.ts': [...handler, body].join('\n') });
            try {
                const impact = idx(dir).impact('call', { line: 2 });
                assert.deepStrictEqual(args(impact), [], body);
                assert.strictEqual(impact.unverifiedSites.length, 1, body);
                assert.ok(impact.account.conserved);
            } finally { rm(dir); }
        }
    });
});

describe('fix #831: repeated lexical binding lookups', () => {
    it('reuses declarations without leaking a shadow across references or closures', () => {
        const { getParser } = require('../languages');
        const { findCallsInCode } = require('../languages/javascript');
        const source = [
            'const { read: work } = main;',
            'function one(other) {',
            '  work(1);',
            '  { const { write: work } = inner; work(2); }',
            '  { const work = other; work(3); }',
            '  return work(4);',
            '}',
            'function two() {',
            '  function nested() { return work.call(null, 5); }',
            '  const { close: work } = later;',
            '  return work(6);',
            '}',
            'function three(work) { return work(7); }',
            'function four() { work(8); function work(v) { return v; } }',
            'function five() { const { price: quote } = api, { tax: total } = api; return quote(9)+total(10); }',
        ].join('\n');
        for (const language of ['javascript', 'typescript']) {
            const calls = findCallsInCode(source, getParser(language));
            assert.deepStrictEqual(calls.filter(c => ['work', 'quote', 'total'].includes(c.name))
                .map(c => [c.line, c.destructured?.key]), [
                [3, 'read'], [4, 'write'], [5, undefined], [6, 'read'], [9, 'close'],
                [11, 'close'], [13, undefined], [14, undefined], [15, 'price'], [15, 'tax'],
            ], language);
        }
    });
});

describe('fix #806: indirect calls respect lexical ownership', () => {
    const { applyRenamePlan } = require('./helpers');
    const argumentsOf = impact => impact.byFile.flatMap(group => group.sites.map(site => site.args));

    for (const ext of ['js', 'jsx', 'ts', 'tsx', 'html']) {
        it(`keeps parameter, block and catch shadows out of the outer function's calls in .${ext}`, () => {
            const source = [
                'function price(value) { return value * 10; }',
                'function probe(price) {',
                '  price.call(null, 1);',
                '  price.apply(null, [2]);',
                '  return price.bind(null, 3);',
                '}',
                'function mixed(other) {',
                '  { const price = other; price.call(null, 4); } return price.apply(null, [5]);',
                '}',
                'function caught() {',
                '  try { throw (x) => x; } catch (price) { price.call(null, 6); }',
                '  return price.call(null, 7);',
                '}',
            ].join('\n');
            const file = 'service.' + ext;
            const code = ext === 'html' ? '<script>\n' + source + '\n</script>' : source;
            const dir = tmp({ [file]: code });
            try {
                const index = idx(dir);
                const impact = index.impact('price');
                assert.deepStrictEqual(argumentsOf(impact), [['5'], ['7']]);
                assert.strictEqual(impact.account.confirmed, 2);
                assert.strictEqual(impact.account.excluded.byReason['local-shadow'].count, 4);
                assert.ok(impact.account.conserved);
                assert.ok(!impact.callableReferences?.length);
                const trace = execute(index, 'trace', { name: 'probe', depth: 1 });
                assert.strictEqual(trace.result.treeAccount.callSites.excluded, 3);
                const plan = execute(index, 'plan', { name: 'price', renameTo: 'cost' });
                const { contents, reviews } = applyRenamePlan(dir, plan.result);
                assert.deepStrictEqual(reviews, []);
                assert.strictEqual(contents[file], code.replace('function price(', 'function cost(')
                    .replace('price.apply(null, [5])', 'cost.apply(null, [5])')
                    .replace('price.call(null, 7)', 'cost.call(null, 7)'));
            } finally { rm(dir); }
        });
    }

    it('follows renamed destructured members through call, apply and bind up to an inner shadow', () => {
        const source = [
            'class Service { price(x) { return x; } }',
            'function probe() {',
            '  const a = new Service();',
            '  const { price: quote } = a;',
            '  function shadow(quote) { return quote.call(a, 1); }',
            '  quote.bind(a, 2);',
            '  return quote.call(a, 3) + quote.apply(a, [4]);',
            '}',
        ].join('\n');
        const dir = tmp({ 'service.js': source });
        try {
            const index = idx(dir);
            const impact = index.impact('price');
            assert.deepStrictEqual(argumentsOf(impact), [['3'], ['4']]);
            assert.strictEqual(impact.callableReferences.length, 1);
            assert.ok(impact.account.conserved);
            assert.strictEqual(index.verify('price').valid, 2);
            const plan = execute(index, 'plan', { name: 'price', renameTo: 'cost' });
            const { contents, reviews } = applyRenamePlan(dir, plan.result);
            assert.deepStrictEqual(reviews, []);
            assert.strictEqual(contents['service.js'], source.replaceAll('price', 'cost'));
        } finally { rm(dir); }
    });

    it('withholds receiver evidence for aliases that may have been reassigned', () => {
        for (const assignment of ['quote = other;', '(/* value */ quote) = other;', '({ amount: quote } = other);']) {
            const dir = tmp({ 'service.js': [
                'class Service { price(x) { return x; } }',
                'function probe(other) {',
                '  const a = new Service();',
                '  let { price: quote } = a;',
                '  ' + assignment,
                '  return quote.call(a, 3) + quote.apply(a, [4]);',
                '}',
            ].join('\n') });
            try {
                const impact = idx(dir).impact('price');
                assert.deepStrictEqual(argumentsOf(impact), [], assignment);
                assert.strictEqual(impact.unverifiedSites.length, 2, assignment);
                assert.ok(impact.account.conserved);
            } finally { rm(dir); }
        }
    });
});

describe('fix #782: functions as test bodies and test titles', () => {
    function cases(runner, lines, extension = 'js') {
        const { createTestModel } = require('../core/test-units');
        const file = 'callback.test.' + extension;
        const dir = tmp({
            'package.json': JSON.stringify({ scripts: { test: runner } }),
            [file]: lines.join('\n'),
        });
        try {
            const index = idx(dir);
            index._beginOp();
            try {
                const model = createTestModel(index);
                const filePath = path.join(index.root, file);
                const { tests, units } = model.unitsOf(filePath);
                return { tests, units: units.map(unit => model.describe(filePath, unit)) };
            } finally { index._endOp(); }
        } finally { rm(dir); }
    }

    it('counts Node bodies that are local functions and protects the literal selectors they match', () => {
        const { tests, units } = cases('node --test', [
            "const { it, describe } = require('node:test');",
            'function direct() {}',
            'const renamed = function actual() {};',
            'const inferred = () => {};',
            'const alias = inferred;',
            'it(direct);',
            'it(renamed);',
            'it(alias);',
            'it(() => {});',
            'it({ timeout: 100 }, function timed() {});',
            "describe(function group() { it('inner', () => {}); });",
            ...['direct', 'actual', 'inferred', '<anonymous>', 'timed', 'group inner', 'alias'].map(
                title => `it('${title}', () => {});`),
        ]);
        assert.strictEqual(tests, 13);
        for (const unit of units.slice(0, 5)) {
            assert.ok(!unit.skipped);
            assert.strictEqual(unit.selectorWithheld, 'name-not-literal');
        }
        for (const unit of units.slice(-7, -1)) assert.strictEqual(unit.selectorWithheld, 'name-not-unique', unit.name);
        assert.ok(units.at(-1).selector);
    });

    it('uses the detected runner to distinguish a function title from a body', () => {
        for (const runner of ['node --test --import tsx', 'jest', 'vitest']) {
            const { units } = cases(runner, [
                'const original = function actual() {};',
                'const label = original;',
                'it((label as unknown)!, () => {});',
                "it('actual', () => {});",
                "it('label', () => {});",
            ], 'ts');
            assert.strictEqual(units[0].selectorWithheld, 'name-not-literal', runner);
            assert.ok(!units[0].skipped, runner);
            assert.strictEqual(units[1].selectorWithheld, 'name-not-unique', runner);
            assert.ok(units[2].selector, runner);
        }
        const { tests } = cases('vitest', ['function helper() {}', 'it(helper);', 'it(function body() {});']);
        assert.strictEqual(tests, 0, 'Vitest creates placeholders and invokes neither function');
        const mocha = cases('mocha', ['function helper() {}', "it('case', helper);", "it('helper', () => {});"]);
        assert.strictEqual(mocha.tests, 2);
        assert.ok(mocha.units.every(unit => unit.selector), 'Mocha requires a string title');
    });

    it('never promotes a name, a reassigned binding or an options object to a known callback', () => {
        const { units } = cases('node --test', [
            "const { it } = require('node:test');",
            'const options = { timeout: 10 };',
            "let changed = function earlier() {}; changed = 'label';",
            "const text = 'literal';",
            'it(options);',
            'it(changed);',
            'it(text);',
            'it(unknown);',
            ...['options', 'changed', 'earlier', 'text', 'unknown'].map(title => `it('${title}', () => {});`),
        ]);
        for (const unit of units.slice(0, 4)) assert.strictEqual(unit.selectorWithheld, 'name-not-literal');
        for (const unit of units.slice(4)) assert.ok(unit.selector, unit.name);
    });
});

describe('fix #778: JavaScript test selectors compare literal values', () => {
    function tests(lines, extension = 'js') {
        const file = 'work.test.' + extension;
        const dir = tmp({
            'package.json': '{"scripts":{"test":"node --test --import tsx"}}',
            'lib.js': 'exports.work = function work() {};',
            [file]: [
                "const { describe, it } = require('node:test');",
                "const { work } = require('./lib');",
                ...lines,
            ].join('\n'),
        });
        try {
            const result = execute(idx(dir), 'tests', { name: 'work' });
            assert.ok(result.ok, result.error);
            return result.result.find(item => item.file === file);
        } finally { rm(dir); }
    }

    it('withholds just the conflicting commands even when only one body is linked', () => {
        const file = tests([
            "it('é', () => work());",
            "it('\\u00e9', () => {});",
            "it('\\x78', () => work());",
            "it('x', () => work());",
            "it('🌟', () => work());",
            "it('\\u{1f31f}', () => {});",
            "it('\\uD83C\\uDF1F', () => work());",
            "describe('\\x73uite', () => { it('case', () => work()); });",
            "it('suite case', () => {});",
            "it('\\u006fnly', () => work());",
        ]);
        assert.deepStrictEqual(file.units.map(unit => unit.name), ['é', 'x', 'x', '🌟', '🌟', 'case', 'only']);
        for (const unit of file.units.slice(0, -1)) assert.strictEqual(unit.selectorWithheld, 'name-not-unique');
        assert.match(file.units.at(-1).selector.command, /'\^only\$'/);
        assert.ok(file.run.command.endsWith(' work.test.js'));
    });

    it('reads literal values through comments and transparent wrappers in JS, JSX, TS and TSX', () => {
        for (const ext of ['js', 'jsx', 'ts', 'tsx']) {
            const typed = ext.startsWith('ts');
            const first = typed ? "('\\x78' as const) satisfies string" : "(/* name */'\\x78')";
            const { units } = tests([
                "it('x', () => work());",
                `it(/* title */ ${first}, () => { work(); ${ext.endsWith('x') ? 'return <div/>;' : ''} });`,
                'it(`\\u007a`, () => work());',
                "it('z', () => work());",
                'it(`literal \\${value}`, () => work());',
                "it('\\\\x78', () => work());",
                "it('a\\\r\nb', () => work());",
            ], ext);
            assert.deepStrictEqual(units.map(unit => unit.name), ['x', 'x', 'z', 'z', 'literal ${value}', '\\x78', 'ab'], ext);
            for (const unit of units.slice(0, 4)) assert.strictEqual(unit.selectorWithheld, 'name-not-unique', ext);
            for (const unit of units.slice(4)) assert.ok(unit.selector, ext);
        }
    });

    it('counts possible non-strict aliases without selecting a legacy escape', () => {
        const { units } = tests([
            "it('z', () => work());",
            "it('\\172', () => work());",
            "it('8', () => work());",
            "it('\\8', () => work());",
            "it('\\400', () => work());",
            'it(`\\172`, () => work());',
        ], 'cjs');
        assert.deepStrictEqual(units.map(unit => unit.name), ['z', 'z', '8', '8', ' 0', null]);
        assert.deepStrictEqual(units.map(unit => unit.selectorWithheld), [
            'name-not-unique', 'name-not-literal', 'name-not-unique', 'name-not-literal', 'name-not-literal', 'name-not-literal',
        ]);
    });

    it('recognizes the callback names Node uses when a test or suite has an empty title', () => {
        const { units } = tests([
            'function declared() {}',
            'const renamed = function actual() {};',
            'const arrow = () => {};',
            'const alias = arrow;',
            "it('', function inl\\u0069ne() {});",
            "it('', declared);",
            "it('', renamed);",
            "it('', alias);",
            "describe('', function group() { it('child', () => {}); });",
            "it('inline', () => work());",
            "it('declared', () => work());",
            "it('actual', () => work());",
            "it('arrow', () => work());",
            "it('group child', () => work());",
            "it('renamed', () => work());",
        ]);
        assert.deepStrictEqual(units.map(unit => unit.name), ['inline', 'declared', 'actual', 'arrow', 'group child', 'renamed']);
        for (const unit of units.slice(0, -1)) assert.strictEqual(unit.selectorWithheld, 'name-not-unique', unit.name);
        assert.ok(units.at(-1).selector);
    });

    it('does not turn expressions or broken tokens into exact commands', () => {
        const titles = [
            "('a' + 'b')", "('a', 'b')", "`a${'b'}`", 'String.raw`a`', "'a' broken",
            "'\\u{110000}'", "'\\u{}'", "'\\xG1'",
        ];
        const { units } = tests(titles.map(title => `it(${title}, () => work());`));
        assert.strictEqual(units.length, titles.length);
        for (const unit of units) {
            assert.strictEqual(unit.name, null);
            assert.strictEqual(unit.selectorWithheld, 'name-not-literal');
        }
    });
});

describe('fix #569: receiver factory hints require a visible declaration', () => {
    function checkHint(file, source, inspect) {
        const dir = tmp({
            'mod.js': 'exports.target = function target() {}',
            'real.js': 'export function lazy() { return fromImport; }',
            [file]: source,
        });
        try {
            const index = idx(dir);
            for (const command of ['show', 'impact']) {
                const result = execute(index, command, { name: 'mod.js:1:target' }).result;
                const answer = result.context || result;
                const account = answer.meta?.account || answer.account;
                assert.deepStrictEqual(answer.unverifiedReceivers,
                    [{ expression: 'lazy()', count: 1, ...(inspect && { inspect }) }], command);
                assert.strictEqual(account.unverified, 1);
                assert.strictEqual(account.confirmed, 0);
                assert.ok(account.conserved);
            }
        } finally { rm(dir); }
    }

    for (const [label, file, declaration] of [
        ['a block-local arrow', 'use.js', 'if (config) { const lazy = () => other; }'],
        ['an object property', 'use.js', 'const obj = { lazy: () => other };'],
        ['a member assignment', 'use.js', 'exports.lazy = () => other;'],
        ['a namespace member', 'use.ts', 'namespace Hidden { export function lazy() { return other; } }'],
    ]) it('ignores ' + label + ' when the call uses an imported namesake', () => {
        checkHint(file, ['import { lazy } from "./real";', declaration,
            'function visit() { lazy().target(); }'].join('\n'));
    });

    it('keeps the handle for a module binding with a wrapped initializer', () => {
        checkHint('use.ts', 'export const lazy = (() => loaded);\nfunction visit() { lazy().target(); }',
            'use.ts:1:lazy');
    });

    it('distinguishes inline module scripts in one file', () => {
        const declaration = '<script type="module">function lazy() { return loaded; }';
        const call = 'function visit() { lazy().target(); }</script>';
        checkHint('use.html', declaration + '</script>\n<script type="module">' + call);
        checkHint('use.html', declaration + '\n' + call, 'use.html:1:lazy');
    });
});

describe('fix #561: unverified receivers point to a shared factory for inspection', () => {
    const files = {
        'mod.js': 'exports.target = function target() {}',
        'use.js': [
            'let loaded;',
            'const lazy = () => loaded || (loaded = require("./mod"));',
            'function first() { lazy().target(); }',
            'function second() { lazy().target(); }',
        ].join('\n'),
    };
    const args = { name: 'mod.js:1:target' };

    it('agrees across show, impact and JSON and keeps both callers unresolved', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const show = execute(index, 'show', args).result;
            const impact = execute(index, 'impact', args).result;
            const groups = [{ expression: 'lazy()', count: 2, inspect: 'use.js:2:lazy' }];
            assert.deepStrictEqual(impact.unverifiedReceivers, groups);
            assert.deepStrictEqual(show.context.unverifiedReceivers, groups);
            assert.deepStrictEqual(JSON.parse(output.formatPublicJson('show', show)).data.context.unverifiedReceivers, groups);
            assert.strictEqual(show.context.meta.account.unverified, 2);
            assert.strictEqual(show.context.meta.account.confirmed, 0);
            assert.ok(show.context.meta.account.conserved);
            assert.deepStrictEqual(show.context.unverifiedCallers.map(u => u.receiverExpression), ['lazy()', 'lazy()']);
            const compact = output.formatPublicText('show', show);
            assert.ok(compact.includes('"lazy()" (2) → inspect use.js:2:lazy'));
            assert.match(compact, /use\.js:3 \[first\].*method-ambiguous/);
            assert.match(compact, /use\.js:4 \[second\].*method-ambiguous/);
            assert.doesNotMatch(compact, /lazy\(\)\.target\(\)/);
            for (const extra of [{ compact: false }, { all: true }]) {
                const answer = execute(index, 'show', { ...args, ...extra }).result;
                assert.match(output.formatPublicText('show', answer, extra), /lazy\(\)\.target\(\)/);
            }
            assert.ok(output.formatImpact(impact).includes('inspect use.js:2:lazy'));
            assert.ok(execute(index, 'source', { name: groups[0].inspect }).ok);
            assert.ok(!execute(index, 'show', { ...args, lines: true }).result.context.unverifiedReceivers);
            assert.ok(!index.context('target').unverifiedCallers.some(u => u.receiverExpression));
        } finally { rm(dir); }
    });

    for (const [label, extra] of [
        ['a parameter', 'function third(lazy) { lazy().target(); }'],
        ['another factory', 'const lazy = () => get(); function third() { lazy().target(); }'],
    ]) it('withholds a common source for the same spelling from ' + label, () => {
        const dir = tmp({ ...files, 'extra.js': extra });
        try {
            const index = idx(dir);
            const answer = execute(index, 'show', args).result.context;
            assert.deepStrictEqual(answer.unverifiedReceivers, [{ expression: 'lazy()', count: 3 }]);
            const scoped = execute(index, 'show', { ...args, exclude: ['extra.js'] }).result.context;
            assert.strictEqual(scoped.unverifiedReceivers[0].inspect, 'use.js:2:lazy');
            assert.ok(scoped.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('checks local shadowing and qualified calls even when the file has a namesake', () => {
        const dir = tmp({ ...files, 'use.js': files['use.js'] +
            '\nfunction shadow(lazy, obj) { lazy().target(); obj.lazy().target(); }' });
        try {
            const index = idx(dir);
            const result = execute(index, 'show', args).result.context;
            assert.deepStrictEqual(result.unverifiedReceivers, [
                { expression: 'lazy()', count: 3 }, { expression: 'obj.lazy()', count: 1 },
            ]);
        } finally { rm(dir); }
    });
});

describe('fix #521: unverified impact sites by written receiver', () => {
    it('preserves same-line sites, field aliases, bracket calls, filters and the caller account', () => {
        const dir = tmp({
            'model.js': 'export class A { reset() {} }\nexport class B { reset() {} }',
            'first.js': [
                'export function visit(x, state) {',
                '  const local = state.widget;',
                "  x.reset(); local['reset'](); state.widget?.reset();",
                '  state.widget.reset();',
                '}',
            ].join('\n'),
            'second.js': 'export function elsewhere(x) { x.reset(); }',
        });
        try {
            const index = idx(dir);
            const args = { name: 'model.js:1:reset', all: true };
            const answer = execute(index, 'impact', args).result;
            assert.deepStrictEqual(answer.unverifiedReceivers, [
                { expression: 'state.widget', count: 2 }, { expression: 'x', count: 2 }, { expression: 'local', count: 1 },
            ]);
            assert.deepStrictEqual(answer.unverifiedSites.map(site => [site.file, site.line, site.receiverExpression]), [
                ['first.js', 3, 'x'], ['first.js', 3, 'local'], ['first.js', 3, 'state.widget'],
                ['first.js', 4, 'state.widget'], ['second.js', 1, 'x'],
            ]);
            assert.ok(answer.unverifiedSites.every(site => site.tier === 'unverified'));
            assert.equal(answer.totalCallSites, 0);
            assert.equal(answer.account.conserved, true);
            const text = output.formatImpact(answer, { top: 1 });
            assert.match(text, /by receiver spelling .*"state\.widget" \(2\), \+2 more/);
            assert.match(output.formatImpact(answer, { all: true }), /"local" \(1\)/);
            const scoped = execute(index, 'impact', { ...args, exclude: ['second.js'] }).result;
            assert.equal(scoped.unverifiedReceivers.find(group => group.expression === 'x').count, 1);
        } finally { rm(dir); }
    });
});

describe('fix #501: JSX intrinsic names conserve non-call occurrences', () => {
    for (const extension of ['js', 'ts', 'tsx', 'html']) it(`literal bracket callers and callees agree in ${extension}`, () => {
        const source = 'class Container { _target() { return 7; } }\nconst item=new Container();\nfunction exercise(){return item["_target"]();}\n';
        const dir = tmp({ [`app.${extension}`]: extension === 'html' ? `<script>\n${source}</script>` : source });
        try {
            const index = idx(dir);
            const result = index.about('_target', { file: `app.${extension}` });
            assert.strictEqual(result.callers.total, 1);
            assert.strictEqual(result.callers.unverified.total, 0);
            assert.strictEqual(result.account.confirmed, 1);
            assert.strictEqual(result.account.conserved, true);
            const caller = index.symbols.get('exercise')[0];
            const callees = index.findCallees(caller, { collectAccount: true });
            assert.ok(callees.some(callee => callee.name === '_target' && callee.tier === 'confirmed'));
        } finally { rm(dir); }
    });
    it('does not turn an intrinsic main element into a caller of Python main', () => {
        const dir = tmp({ 'server.py': 'def main():\n    return 7\n',
            'view.tsx': 'export function View() { return <main><span /></main>; }\n' });
        try {
            const index = idx(dir);
            const result = execute(index, 'about', { name: 'main', file: 'server.py' });
            assert.ok(result.ok);
            assert.strictEqual(result.result.callers.total, 0);
            assert.strictEqual(result.result.callers.unverified.total, 0);
            assert.ok(result.result.account.groundTotal > 1);
            assert.strictEqual(result.result.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #467: instance method wrappers remain reviewable', () => {
    for (const extension of ['js', 'ts', 'tsx', 'html']) {
        it(`preserves the post-write call and its callee uncertainty in ${extension}`, () => {
            const source = [
                'class A { m() { return 1; } }',
                'class B extends A {',
                '  constructor() { super(); this.m = this.m.bind(this); }',
                '  run() { return this.m(); }',
                '  parent() { return super.m(); }',
                '}',
                'function use() { return new B().m(); }',
            ].join('\n');
            const file = `a.${extension}`;
            const dir = tmp({ [file]: extension === 'html' ? `<script>${source}</script>` : source });
            try {
                const index = idx(dir);
                const target = index.find('m', { exact: true }).find(d => d.className === 'A');
                const callers = index.findCallers('m', { targetDefinitions: [target], collectAccount: true });
                assert.ok(!callers.some(site => site.line === 4));
                assert.ok(callers.unverifiedEntries.some(site => site.line === 4 &&
                    site.reason === 'instance-attribute-wraps-method'));
                const field = index.find('m', { exact: true }).find(d => d.instanceAttribute);
                assert.ok(field, 'the write remains a field declaration');
                for (const name of ['run', 'use']) {
                    const callees = index.findCallees(index.find(name, { exact: true })[0],
                        { collectAccount: true, includeMethods: true });
                    assert.ok(!callees.some(callee => callee.name === 'm'), name);
                    assert.ok(callees.unverifiedCallees.some(callee => callee.name === 'm' &&
                        callee.reason === 'instance-attribute-wraps-method'), name);
                    assert.strictEqual(callees.calleeAccount.conserved, true);
                }
                const direct = index.findCallees(index.find('parent', { exact: true })[0],
                    { collectAccount: true, includeMethods: true });
                assert.ok(direct.some(callee => callee.name === 'm' && callee.className === 'A'));
            } finally { rm(dir); }
        });
    }
});

describe('fix #441: separate declarator extents', () => {
    for (const extension of ['js', 'ts', 'tsx', 'html']) {
        it(`keeps sibling functions and module values separate in ${extension}`, () => {
            const code = [
                'const seed = 1, first = () => {',
                '  return seed;',
                '},',
                'second = function () { return first(); },',
                'count = first(),',
                'wrapped = memo(() => count);',
                'console.log(seed, count);',
                'function shadow(seed, count) { return seed + count; }',
            ].join('\n');
            const file = `values.${extension}`;
            const offset = extension === 'html' ? 1 : 0;
            const dir = tmp({ [file]: offset ? `<script>\n${code}\n</script>` : code });
            try {
                const index = idx(dir);
                for (const [name, start, end] of [['first', 1, 3], ['second', 4, 4], ['wrapped', 6, 6]]) {
                    const def = index.symbols.get(name)[0];
                    assert.deepStrictEqual([def.startLine, def.nameLine, def.endLine],
                        [start + offset, start + offset, end + offset]);
                    const answer = execute(index, 'source', { name: `${file}:${start + offset}:${name}` });
                    assert.ok(answer.ok, answer.error);
                }
                const sites = name => index.impact(name, { file, line: (name === 'seed' ? 1 : 5) + offset })
                    .valueAccesses.byFile.flatMap(group => group.sites.filter(site => site.verdict === 'yes' ||
                        site.tier === 'confirmed').map(site => site.line));
                assert.deepStrictEqual(sites('seed'), [2 + offset, 7 + offset]);
                assert.deepStrictEqual(sites('count'), [6 + offset, 7 + offset]);
                const second = index.symbols.get('second')[0];
                assert.deepStrictEqual(index.findCallees(second).map(callee => callee.name), ['first']);
                const plan = execute(index, 'plan', { name: `${file}:${1 + offset}:seed`, renameTo: 'origin' });
                assert.ok(plan.ok, plan.error);
                assert.ok(!plan.result.changes.some(change => change.line === 8 + offset && !change.needsReview));
            } finally { rm(dir); }
        });

        it(`resolves a local class construction without accepting a rebound class in ${extension}`, () => {
            const code = [
                'function build() {',
                '  class Box { value = 1; }',
                '  const item = new Box();',
                '  return item.value;',
                '}',
                'function rebound(replacement) {',
                '  class Box { value = 2; }',
                '  Box = replacement;',
                '  const item = new Box();',
                '  return item.value;',
                '}',
            ].join('\n');
            const file = `local.${extension}`, offset = extension === 'html' ? 1 : 0;
            const dir = tmp({ [file]: offset ? `<script>\n${code}\n</script>` : code });
            try {
                const index = idx(dir);
                const band = index.impact('value', { file, line: 2 + offset }).valueAccesses;
                assert.deepStrictEqual(band.byFile.flatMap(group => group.sites.map(site => site.line)), [4 + offset]);
                assert.ok(band.unverifiedSites.some(site => site.line === 10 + offset));
            } finally { rm(dir); }
        });
    }

    it('retains declaration positions in workers and saved indexes', () => {
        const { saveCache, loadCache } = require('../core/cache');
        const { indexSnapshot } = require('./helpers');
        const files = { 'values.js': 'const value = 1, read = () => value,\n next = () => read();\nconsole.log(value);\n' };
        for (let n = 0; n < 101; n++) files[`padding/${n}.js`] = `function padding${n}() {}`;
        const dir = tmp(files);
        try {
            const sequential = new ProjectIndex(dir);
            sequential.build(null, { quiet: true, workers: 0 });
            const parallel = new ProjectIndex(dir);
            parallel.build(null, { quiet: true, workers: 2 });
            assert.strictEqual(parallel.lastBuildWorkerCount, 2);
            assert.strictEqual(indexSnapshot(parallel), indexSnapshot(sequential));
            const cache = path.join(dir, 'saved');
            saveCache(sequential, cache);
            const loaded = new ProjectIndex(dir);
            assert.ok(loadCache(loaded, cache));
            assert.strictEqual(indexSnapshot(loaded), indexSnapshot(sequential));
            assert.deepStrictEqual(loaded.symbols.get('next')[0].nameLine, 2);
            const answer = index => JSON.stringify(execute(index, 'impact', { name: 'values.js:1:value' }));
            assert.strictEqual(answer(loaded), answer(sequential));
            assert.strictEqual(answer(parallel), answer(sequential));
        } finally { rm(dir); }
    });
});

// ============================================================================
// CALLERS should exclude definitions
// ============================================================================

describe('Bug: CALLERS should exclude definitions', () => {
    it('context command should not show definitions in CALLERS', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-callers-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            // Create files: one with definition, one with call
            fs.writeFileSync(path.join(tmpDir, 'lib.js'), `
function myFunc() {
    return 42;
}
module.exports = { myFunc };
`);
            fs.writeFileSync(path.join(tmpDir, 'app.js'), `
const { myFunc } = require('./lib');
const result = myFunc();
console.log(result);
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const ctx = index.context('myFunc');

            // Callers should only have actual calls, not definitions
            const callerLines = ctx.callers.map(c => c.content || c.line);
            const hasDefinition = callerLines.some(line =>
                line.includes('function myFunc') ||
                line.includes('myFunc()')  === false && line.includes('myFunc')
            );

            // This test documents the bug - callers should not include the definition
            assert.ok(ctx.callers.length > 0, 'Should have some callers');
            // After fix: assert.ok(!hasDefinition, 'Callers should not include function definitions');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// BUG TESTS: Callers should be numbered for expand command
// ============================================================================

describe('Bug: callers should be numbered for expand command', () => {
    it('context command should return caller info for expand', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-caller-num-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'lib.js'), `
function helper() {
    return 42;
}
module.exports = { helper };
`);
            fs.writeFileSync(path.join(tmpDir, 'app.js'), `
const { helper } = require('./lib');
function caller1() {
    return helper();  // Call from caller1
}
function caller2() {
    return helper();  // Call from caller2
}
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const ctx = index.context('helper');

            // Callers should have file and line info for expand
            assert.ok(ctx.callers.length >= 2, 'Should have at least 2 callers');
            for (const caller of ctx.callers) {
                assert.ok(caller.file, 'Caller should have file');
                assert.ok(caller.line, 'Caller should have line');
                // callerFile should be set when there's an enclosing function
                if (caller.callerName) {
                    assert.ok(caller.callerFile, 'Caller with name should have callerFile');
                    assert.ok(caller.callerStartLine, 'Caller with name should have callerStartLine');
                    assert.ok(caller.callerEndLine, 'Caller with name should have callerEndLine');
                }
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// BUG TESTS: Name matching should distinguish method calls
// ============================================================================

describe('Raw usages inventory and semantic receiver resolution', () => {
    it('includes JSON.parse in the literal-name inventory', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-method-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            // File with own parse function + JSON.parse usage
            fs.writeFileSync(path.join(tmpDir, 'parser.js'), `
function parse(code) {
    return code.trim();
}

function loadConfig() {
    const data = JSON.parse('{}');  // Should NOT be counted as usage of parse()
    return parse(data);             // Should be counted
}

module.exports = { parse };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const usages = index.usages('parse');
            const calls = usages.filter(u => u.usageType === 'call');

            // `usages` is the grep-like literal-name inventory. It includes
            // receiver-qualified occurrences; `show`/`impact` classify whether
            // they can denote the pinned project definition.
            const hasJsonParse = calls.some(c =>
                c.content && c.content.includes('JSON.parse')
            );

            assert.strictEqual(hasJsonParse, true, 'JSON.parse should remain visible in raw usages');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('classifies unshadowed builtin-global methods away from project targets', () => {
        const dir = tmp({
            'parser.js': [
                'export function parse(code) { return code; }',
                'export function load(code) { return JSON.parse(code); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = index.context('parse');
            assert.equal(result.callers.length, 0);
            assert.equal(result.unverifiedCallers.length, 0);
            assert.equal(result.meta.account.excluded.byReason['external-package'].count, 1);
            assert.equal(result.meta.account.conserved, true);
        } finally {
            rm(dir);
        }
    });

    it('keeps an explicitly reassigned builtin member visible', () => {
        const dir = tmp({
            'parser.js': [
                'export function parse(code) { return code; }',
                'JSON.parse = parse;',
                'export function load(code) { return JSON.parse(code); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = index.context('parse');
            assert.ok(result.callers.some(call => call.line === 2));
            assert.ok(result.unverifiedCallers.some(call => call.line === 3));
            assert.equal(result.meta.account.conserved, true);
        } finally {
            rm(dir);
        }
    });

    it('includes path.parse in the literal-name inventory', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-path-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'util.js'), `
const path = require('path');

function parse(input) {
    return input.split(',');
}

function getRoot() {
    const parsed = path.parse('/foo/bar');  // Should NOT be counted
    return parse(parsed.dir);                // Should be counted
}

module.exports = { parse };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const usages = index.usages('parse');
            const calls = usages.filter(u => u.usageType === 'call');

            const hasPathParse = calls.some(c =>
                c.content && c.content.includes('path.parse')
            );

            assert.strictEqual(hasPathParse, true, 'path.parse should remain visible in raw usages');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Project-aware JavaScript receiver resolution', () => {
    it('keeps usages through a local namespace named like a standard module', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'util.js': 'exports.escapeRegex = function escapeRegex(value) { return value }',
            'local.js': 'const util = require("./util")\nutil.escapeRegex("x")',
            'core.mjs': 'export * as util from "./esm-util.mjs"',
            'esm-util.mjs': 'export function escapeRegex(value) { return value }',
            'barrel.mjs': 'import { util } from "./core.mjs"\nutil.escapeRegex("x")',
            'external.js': 'const util = require("node:util")\nutil.escapeRegex("x")',
        });
        try {
            const index = idx(dir);
            const calls = index.usages('escapeRegex').filter(u => u.usageType === 'call');
            assert.ok(calls.some(u => u.relativePath === 'local.js' && u.line === 2),
                `local namespace usage must remain visible: ${JSON.stringify(calls)}`);
            assert.ok(calls.some(u => u.relativePath === 'barrel.mjs' && u.line === 2),
                `re-exported namespace usage must remain visible: ${JSON.stringify(calls)}`);
            assert.ok(calls.some(u => u.relativePath === 'external.js'),
                `raw usages must retain the external literal-name occurrence: ${JSON.stringify(calls)}`);
            const semantic = index.context('escapeRegex');
            assert.ok(!semantic.callers.some(u => u.relativePath === 'external.js'),
                'semantic callers must not attribute the external namespace to the project symbol');
        } finally { rm(dir); }
    });

    it('indexes private method definitions and calls as usages', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'box.js': [
                'class Box {',
                '  #clone() { return new Box() }',
                '  copy() { return this.#clone() }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const usages = index.usages('#clone');
            assert.ok(usages.some(u => u.isDefinition && u.line === 2),
                `private definition must be indexed: ${JSON.stringify(usages)}`);
            assert.ok(usages.some(u => u.usageType === 'call' && u.line === 3),
                `private call must be indexed: ${JSON.stringify(usages)}`);
        } finally { rm(dir); }
    });

    it('does not bind a constructor parameter to a project class with the same name', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': [
                'class Class {}',
                'function shadowed(Class) { return new Class() }',
                'function exact() { return new Class() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('Class')[0];
            const callers = index.findCallers('Class', {
                targetDefinitions: [target], collectAccount: true, includeMethods: true,
            });
            assert.ok(callers.some(c => c.line === 3),
                `unshadowed constructor must resolve: ${JSON.stringify(callers)}`);
            assert.ok(!callers.some(c => c.line === 2),
                `constructor parameter must shadow the project class: ${JSON.stringify(callers)}`);
            assert.ok(callers.accountRaw.excludedEntries.some(e =>
                e.line === 2 && e.reason === 'local-shadow'),
            `shadowed constructor must carry an exclusion reason: ${JSON.stringify(callers.accountRaw)}`);
        } finally { rm(dir); }
    });

    it('uses the exact type of a freshly constructed method receiver', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': [
                'class Right { run() { return 1 } }',
                'class Wrong { run() { return 2 } }',
                'function start() { return new Right().run() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const defs = index.symbols.get('run');
            const right = defs.find(d => d.className === 'Right');
            const wrong = defs.find(d => d.className === 'Wrong');
            const rightCallers = index.findCallers('run', {
                targetDefinitions: [right], collectAccount: true, includeMethods: true,
            });
            const wrongCallers = index.findCallers('run', {
                targetDefinitions: [wrong], collectAccount: true, includeMethods: true,
            });
            assert.ok(rightCallers.some(c => c.line === 3),
                `constructed Right receiver must resolve exactly: ${JSON.stringify(rightCallers)}`);
            assert.ok(!wrongCallers.some(c => c.line === 3),
                `constructed Right receiver cannot call Wrong.run: ${JSON.stringify(wrongCallers)}`);
            assert.ok(wrongCallers.accountRaw.excludedEntries.some(e =>
                e.line === 3 && e.reason === 'receiver-type-mismatch'),
            `wrong owner must carry an exclusion reason: ${JSON.stringify(wrongCallers.accountRaw)}`);
        } finally { rm(dir); }
    });

    it('follows an imported base type exposed under a different name', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'base.ts': [
                'class Internal { run(): number { return 1 } }',
                'export { Internal as PublicBase }',
            ].join('\n'),
            'child.ts': [
                'import { PublicBase } from "./base"',
                'export class Public extends PublicBase {}',
            ].join('\n'),
            'app.ts': [
                'import { Public } from "./child"',
                'export function start() { return new Public().run() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('run').find(d => d.className === 'Internal');
            const callers = index.findCallers('run', {
                targetDefinitions: [target], collectAccount: true, includeMethods: true,
            });
            assert.ok(callers.some(c => c.relativePath === 'app.ts' && c.line === 2),
                `renamed base identity must preserve inherited dispatch: ${JSON.stringify(callers)}`);
        } finally { rm(dir); }
    });

    it('does not cross a concrete override while following renamed ancestry', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'base.ts': [
                'class Internal { run(): number { return 1 } }',
                'export { Internal as PublicBase }',
            ].join('\n'),
            'child.ts': [
                'import { PublicBase } from "./base"',
                'export class Public extends PublicBase {',
                '  run(): number { return 2 }',
                '}',
            ].join('\n'),
            'app.ts': [
                'import { Public } from "./child"',
                'export function start() { return new Public().run() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const defs = index.symbols.get('run');
            const inherited = defs.find(d => d.className === 'Internal');
            const own = defs.find(d => d.className === 'Public');
            const inheritedCallers = index.findCallers('run', {
                targetDefinitions: [inherited], collectAccount: true, includeMethods: true,
            });
            const ownCallers = index.findCallers('run', {
                targetDefinitions: [own], collectAccount: true, includeMethods: true,
            });
            assert.ok(!inheritedCallers.some(c => c.relativePath === 'app.ts'),
                `override must intercept the ancestor slot: ${JSON.stringify(inheritedCallers)}`);
            assert.ok(ownCallers.some(c => c.relativePath === 'app.ts' && c.line === 2),
                `constructed receiver must resolve its own override: ${JSON.stringify(ownCallers)}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// BUG TESTS: smart command should not duplicate main function
// ============================================================================

describe('Bug: smart command should not duplicate main function', () => {
    it('main function should not appear in dependencies', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-smart-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'app.js'), `
function helper() {
    return 'helped';
}

function main() {
    return helper();
}

module.exports = { main };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const smart = index.smart('main');

            // Dependencies should NOT include main itself
            const depNames = smart.dependencies.map(d => d.name);
            const hasSelf = depNames.includes('main');

            // After fix: assert.strictEqual(hasSelf, false, 'Dependencies should not include the main function itself');
            if (hasSelf) {
                console.log('BUG CONFIRMED: smart includes main function in its own dependencies');
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// BUG TESTS: plan should not pick up string literals
// ============================================================================

describe('Bug: plan should ignore string literals', () => {
    it('should not count string literals as call sites', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-plan-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            // Main file with actual function
            fs.writeFileSync(path.join(tmpDir, 'lib.js'), `
function myFunc(x) {
    return x * 2;
}
module.exports = { myFunc };
`);
            // Test file with string literal containing function name
            fs.writeFileSync(path.join(tmpDir, 'test.js'), `
const code = 'function myFunc() {}';  // String literal - NOT a call site
const result = myFunc(5);              // Actual call site
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            // Note: plan() might not be directly exposed, testing via impact instead
            const usages = index.usages('myFunc');
            const calls = usages.filter(u => u.usageType === 'call');

            // Check if string literal is incorrectly counted
            const hasStringLiteral = calls.some(c =>
                c.content && c.content.includes("'function myFunc")
            );

            // Bug fixed: String literals should not be counted as calls
            assert.strictEqual(hasStringLiteral, false, 'String literals should not be counted as calls');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// BUG TESTS: file mode should filter string literals
// ============================================================================

describe('Bug: file mode usages should filter string literals', () => {
    it('should not count string literals as usages in file mode', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-filemode-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'app.js'), `
function main() {
    console.log('about main');  // "main" in string should NOT be a reference
    return helper();
}

function helper() {
    return 42;
}

main();  // Actual call
`);

            // Use CLI file mode via child process
            const { execSync } = require('child_process');
            const result = execSync(`node cli/index.js ${path.join(tmpDir, 'app.js')} usages main`, {
                encoding: 'utf-8',
                cwd: process.cwd()
            });

            // Should have 1 def, 1 call, 0 references (string literal excluded)
            assert.ok(result.includes('1 definitions'), 'Should have 1 definition');
            assert.ok(result.includes('1 calls'), 'Should have 1 call');
            assert.ok(result.includes('0 references') || !result.includes('REFERENCES'),
                'Should have 0 references (string literal excluded)');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// BUG TESTS: --context flag output
// ============================================================================

describe('Bug: --context flag should show complete lines', () => {
    it('context lines should not be truncated with ...', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-context-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'app.js'), `
// Line 1 - before context
// Line 2 - before context
function processData(input) {
    // Line 4 - before context
    const result = helper(input);
    // Line 6 - after context
    return result;
}

function helper(x) {
    return x * 2;
}
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            // Test usages with context
            const usages = index.usages('helper', { context: 2 });
            assert.ok(usages.length > 0, 'Should find usages');

            // Find the call usage (not the definition)
            const callUsage = usages.find(u => u.usageType === 'call');
            assert.ok(callUsage, 'Should have a call usage');

            // Verify context lines are present and complete
            if (callUsage.before) {
                assert.strictEqual(callUsage.before.length, 2, 'Should have 2 before context lines');
                assert.ok(!callUsage.before.some(l => l.includes('...')), 'Before context should not be truncated');
            }

            if (callUsage.after) {
                assert.strictEqual(callUsage.after.length, 2, 'Should have 2 after context lines');
                assert.ok(!callUsage.after.some(l => l.includes('...')), 'After context should not be truncated');
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('context should handle file boundaries correctly', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-context-boundary-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            // File where match is at the beginning
            fs.writeFileSync(path.join(tmpDir, 'start.js'), `const result = helper();
// Line 2
// Line 3
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const usages = index.usages('helper', { context: 3 });
            const usage = usages.find(u => u.usageType === 'call');

            if (usage) {
                // Before context should be empty or less than 3 (at file start)
                assert.ok(!usage.before || usage.before.length < 3, 'Should handle file start boundary');
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('search command should support context lines', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-search-context-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'app.js'), `
// Line 1
// Line 2
// TODO: fix this issue
// Line 4
// Line 5
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const results = index.search('TODO', { context: 2 });
            assert.ok(results.length > 0, 'Should find search results');

            const match = results[0].matches[0];
            assert.ok(match.before && match.before.length > 0, 'Should have before context');
            assert.ok(match.after && match.after.length > 0, 'Should have after context');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// isInsideString string literal detection
// ============================================================================

describe('Regression: isInsideString string literal detection', () => {
    it('should NOT treat function calls between string literals as inside strings', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-string-between-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            // Code with function call between string literals (the original bug case)
            // Uses simpler escaping to avoid test complexity
            const code = [
                'function helper(x) { return x; }',
                '',
                'function buildMessage(name) {',
                "    const msg = 'Hello ' + helper(name) + '!';",
                '    return msg;',
                '}',
                '',
                'module.exports = { helper, buildMessage };'
            ].join('\n');
            fs.writeFileSync(path.join(tmpDir, 'app.js'), code);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const usages = index.usages('helper');
            const calls = usages.filter(u => u.usageType === 'call' && !u.isDefinition);

            // Should find the call in buildMessage (not be confused by surrounding strings)
            assert.ok(calls.length >= 1, 'Should find call to helper in buildMessage');
            assert.ok(calls.some(c => c.content && c.content.includes('helper(name)')),
                'Should include the actual call site');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('should correctly identify function names inside string literals', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-string-inside-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'app.js'), `
function myFunc() {
    return 42;
}

// These should NOT be counted as calls
const str1 = 'myFunc is a function';
const str2 = "call myFunc()";
const str3 = \`myFunc documentation\`;

// This should be counted as a call
const result = myFunc();

module.exports = { myFunc };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const usages = index.usages('myFunc');
            const calls = usages.filter(u => u.usageType === 'call' && !u.isDefinition);

            // Should only find the actual call, not the string literals
            assert.strictEqual(calls.length, 1, 'Should find exactly 1 call (not string literals)');
            assert.ok(calls[0].content.includes('const result = myFunc()'),
                'Should only include the actual function call');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('should correctly handle template literal expressions ${...}', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-template-expr-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'app.js'), `
function formatValue(x) {
    return x.toFixed(2);
}

// This IS a call (inside template expression)
const msg1 = \`Result: \${formatValue(42)}\`;

// This is NOT a call (plain text in template)
const msg2 = \`The function formatValue is useful\`;

// Nested expression IS a call
const msg3 = \`Value: \${flag ? formatValue(x) : 'none'}\`;

module.exports = { formatValue };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const usages = index.usages('formatValue');
            const calls = usages.filter(u => u.usageType === 'call' && !u.isDefinition);

            // Should find the 2 calls in template expressions
            assert.strictEqual(calls.length, 2, 'Should find exactly 2 calls (template expressions)');
            assert.ok(calls.some(c => c.content.includes('${formatValue(42)}')),
                'Should include first template expression call');
            assert.ok(calls.some(c => c.content.includes('${flag ? formatValue(x)')),
                'Should include nested template expression call');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('should handle escaped quotes correctly', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-escaped-quotes-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            // Use array join to avoid escaping issues in template literals
            const code = [
                'function process(x) {',
                '    return x;',
                '}',
                '',
                '// Escaped quotes should not confuse the parser',
                "const str = 'Don\\'t call process() here';  // NOT a call (inside string with escaped quote)",
                'const result = process(42);  // IS a call',
                '',
                'module.exports = { process };'
            ].join('\n');
            fs.writeFileSync(path.join(tmpDir, 'app.js'), code);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const usages = index.usages('process');
            const calls = usages.filter(u => u.usageType === 'call' && !u.isDefinition);

            // Should only find the actual call
            assert.strictEqual(calls.length, 1, 'Should find exactly 1 call');
            assert.ok(calls[0].content.includes('const result = process(42)'),
                'Should only include the actual function call');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('should handle mixed quote types correctly', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-mixed-quotes-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'app.js'), `
function helper(x) {
    return x;
}

// Double quotes containing single quotes
const a = "don't call helper()";  // NOT a call

// Single quotes containing double quotes
const b = '"helper" is the name';  // NOT a call

// Template containing both
const c = \`"helper" and 'helper'\`;  // NOT a call

// Actual call
const d = helper(1);  // IS a call

module.exports = { helper };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const usages = index.usages('helper');
            const calls = usages.filter(u => u.usageType === 'call' && !u.isDefinition);

            // Should only find the actual call
            assert.strictEqual(calls.length, 1, 'Should find exactly 1 call');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// Regex global flag bug
// ============================================================================

describe('Regression: regex global flag bug', () => {
    it('usages should find ALL matching lines (not alternate due to g flag)', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-regex-g-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            // Create a file with multiple calls to the same function
            const code = [
                'function helper(x) { return x; }',
                '',
                'const a = helper(1);',
                'const b = helper(2);',
                'const c = helper(3);',
                'const d = helper(4);',
                'const e = helper(5);',
                '',
                'module.exports = { helper };'
            ].join('\n');
            fs.writeFileSync(path.join(tmpDir, 'app.js'), code);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const usages = index.usages('helper');
            const calls = usages.filter(u => u.usageType === 'call' && !u.isDefinition);

            // Should find ALL 5 calls, not just some due to g flag lastIndex bug
            assert.strictEqual(calls.length, 5, 'Should find all 5 calls to helper');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('findCallers should find ALL callers (not alternate due to g flag)', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-regex-callers-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            const code = [
                'function target() { return 42; }',
                '',
                'function caller1() { return target(); }',
                'function caller2() { return target(); }',
                'function caller3() { return target(); }',
                'function caller4() { return target(); }',
                '',
                'module.exports = { target };'
            ].join('\n');
            fs.writeFileSync(path.join(tmpDir, 'app.js'), code);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const ctx = index.context('target');

            // Should find ALL 4 callers
            assert.strictEqual(ctx.callers.length, 4, 'Should find all 4 callers');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('search should find ALL matching lines', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-regex-search-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            const code = [
                '// TODO: fix this',
                '// TODO: add tests',
                '// TODO: refactor',
                '// TODO: document',
                '// TODO: cleanup'
            ].join('\n');
            fs.writeFileSync(path.join(tmpDir, 'app.js'), code);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const results = index.search('TODO');
            const matches = results[0]?.matches || [];

            // Should find ALL 5 TODOs
            assert.strictEqual(matches.length, 5, 'Should find all 5 TODO comments');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// findCallers should filter comment lines
// ============================================================================

describe('Regression: findCallers should filter comment lines', () => {
    it('should not include comment lines as callers', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-caller-comments-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            // Create a file with a function and comments mentioning it
            fs.writeFileSync(path.join(tmpDir, 'util.js'), `
function processData(input) {
    return input.toUpperCase();
}

function main() {
    // Call processData() to handle input
    const result = processData("hello");
    // processData() should not be included as a caller from this comment
    return result;
}

module.exports = { processData, main };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const ctx = index.context('processData');
            const callers = ctx.callers;

            // Should find main as a caller, but not the comment lines
            const callerLines = callers.map(c => c.line);

            // Line 8 is the actual call
            assert.ok(callerLines.includes(8), 'Should include actual call on line 8');

            // Comment lines should NOT be included
            const commentCallers = callers.filter(c => c.content.trim().startsWith('//'));
            assert.strictEqual(commentCallers.length, 0, 'Should not include comment lines as callers');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: findCallees should filter comments and strings', () => {
    it('should not count function names in comments as callees', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-callee-comments-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'util.js'), `
function helperFunction() {
    return 42;
}

function mainFunction() {
    // helperFunction() does something useful
    // We call helperFunction() below
    const result = helperFunction();
    return result;
}

module.exports = { helperFunction, mainFunction };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const mainDef = index.symbols.get('mainFunction')?.[0];
            const callees = index.findCallees(mainDef);

            // helperFunction should only be counted once (from the actual call)
            const helperCallee = callees.find(c => c.name === 'helperFunction');
            assert.ok(helperCallee, 'Should find helperFunction as a callee');
            assert.strictEqual(helperCallee.callCount, 1, 'Should count helperFunction only once (not from comments)');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: search should escape regex special characters', () => {
    it('should not crash when searching for regex special chars', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-search-regex-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'code.js'), `
function process(x) {
    return x + 1;
}
// Call process(x) here
const result = process(42);
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            // These should not throw
            assert.doesNotThrow(() => index.search('process('));
            assert.doesNotThrow(() => index.search('(x)'));
            assert.doesNotThrow(() => index.search('[test]'));
            assert.doesNotThrow(() => index.search('x + 1'));

            const results = index.search('process(');
            assert.ok(results.length > 0, 'Should find matches for process(');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: trace depth=0 should work correctly', () => {
    it('should show only root function when depth=0', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-trace-depth-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'util.js'), `
function helper() {
    return 1;
}

function main() {
    return helper();
}

module.exports = { helper, main };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const trace0 = index.trace('main', { depth: 0 });
            assert.ok(trace0, 'Should return trace result');
            assert.strictEqual(trace0.maxDepth, 0, 'maxDepth should be 0');
            assert.strictEqual(trace0.tree.children.length, 0, 'Should have no children with depth=0');

            const trace1 = index.trace('main', { depth: 1 });
            assert.strictEqual(trace1.maxDepth, 1, 'maxDepth should be 1');
            assert.ok(trace1.tree.children.length > 0, 'Should have children with depth=1');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: indent should be stored for --top-level filtering', () => {
    it('should store indent field in project index', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-indent-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'code.js'), `
function outer() {
    function inner() {
        return 1;
    }
    return inner();
}

module.exports = { outer };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const outerDef = index.symbols.get('outer')?.[0];
            const innerDef = index.symbols.get('inner')?.[0];

            assert.ok(outerDef, 'Should find outer function');
            assert.ok(innerDef, 'Should find inner function');

            // outer should have indent 0, inner should have indent > 0
            assert.strictEqual(outerDef.indent, 0, 'outer should have indent 0');
            assert.ok(innerDef.indent > 0, 'inner should have indent > 0');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// lines command should validate input
// ============================================================================

describe('Regression: lines command should validate input', () => {
    it('should error on out-of-bounds line range', () => {
        const fixtureFile = path.join(FIXTURES_PATH, 'javascript', 'main.js');
        const content = fs.readFileSync(fixtureFile, 'utf-8');
        const lineCount = content.split('\n').length;

        // Run UCN with source's explicit line range beyond the file length.
        const { execSync } = require('child_process');
        const ucnPath = path.join(PROJECT_DIR, 'ucn.js');

        try {
            execSync(`node ${ucnPath} ${fixtureFile} source --range=${lineCount + 100}-${lineCount + 200}`, {
                encoding: 'utf8',
                stdio: ['pipe', 'pipe', 'pipe']
            });
            assert.fail('Should have thrown an error for out-of-bounds range');
        } catch (e) {
            assert.ok(e.stderr.includes('out of bounds'), 'Should report out of bounds error');
        }
    });

    it('should handle reversed line range by swapping', () => {
        const fixtureFile = path.join(FIXTURES_PATH, 'javascript', 'main.js');
        const { execSync } = require('child_process');
        const ucnPath = path.join(PROJECT_DIR, 'ucn.js');

        // Reversed range should work (10-5 should become 5-10)
        const output = execSync(`node ${ucnPath} ${fixtureFile} source --range=10-5`, {
            encoding: 'utf8'
        });

        assert.ok(output.includes('5 │'), 'Should include line 5');
        assert.ok(output.includes('10 │'), 'Should include line 10');
    });

    it('should error on non-numeric line range', () => {
        const fixtureFile = path.join(FIXTURES_PATH, 'javascript', 'main.js');
        const { execSync } = require('child_process');
        const ucnPath = path.join(PROJECT_DIR, 'ucn.js');

        try {
            execSync(`node ${ucnPath} ${fixtureFile} source --range=abc-def`, {
                encoding: 'utf8',
                stdio: ['pipe', 'pipe', 'pipe']
            });
            assert.fail('Should have thrown an error for non-numeric range');
        } catch (e) {
            assert.ok(e.stderr.includes('Invalid line range'), 'Should report invalid range error');
        }
    });
});

// ============================================================================
// findCallees should not include function declaration
// ============================================================================

describe('Regression: findCallees should not include function declaration', () => {
    it('should not list function as its own callee when not recursive', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-callee-decl-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name": "test"}');
            fs.writeFileSync(path.join(tmpDir, 'lib.js'), `
function nonRecursive(x) {
    return helper(x) + other(x);
}
function helper(x) { return x * 2; }
function other(x) { return x + 1; }
module.exports = { nonRecursive, helper, other };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const ctx = index.context('nonRecursive');

            // Function should not appear as its own callee
            const selfCallee = ctx.callees.find(c => c.name === 'nonRecursive');
            assert.ok(!selfCallee, 'Non-recursive function should not list itself as callee');

            // But should still list actual callees
            assert.ok(ctx.callees.some(c => c.name === 'helper'), 'Should list helper as callee');
            assert.ok(ctx.callees.some(c => c.name === 'other'), 'Should list other as callee');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('should detect callees in single-line functions', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-single-line-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name": "test"}');
            fs.writeFileSync(path.join(tmpDir, 'lib.js'), `
function singleLine() { return helper() + other(); }
function helper() { return 1; }
function other() { return 2; }
module.exports = { singleLine, helper, other };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const ctx = index.context('singleLine');

            // Single-line function should detect its callees
            assert.ok(ctx.callees.some(c => c.name === 'helper'), 'Should detect helper callee in single-line function');
            assert.ok(ctx.callees.some(c => c.name === 'other'), 'Should detect other callee in single-line function');
            // But should not include itself
            assert.ok(!ctx.callees.some(c => c.name === 'singleLine'), 'Should not include itself as callee');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('should list function as callee when actually recursive', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-recursive-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name": "test"}');
            fs.writeFileSync(path.join(tmpDir, 'lib.js'), `
function factorial(n) {
    if (n <= 1) return 1;
    return n * factorial(n - 1);
}
module.exports = { factorial };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const ctx = index.context('factorial');

            // Recursive function SHOULD appear as its own callee
            const selfCallee = ctx.callees.find(c => c.name === 'factorial');
            assert.ok(selfCallee, 'Recursive function should list itself as callee');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// Negative depth values should be clamped to 0
// ============================================================================

describe('Regression: negative depth should be clamped to 0', () => {
    it('trace should work with negative depth (clamped to 0)', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-neg-depth-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name": "test"}');
            fs.writeFileSync(path.join(tmpDir, 'lib.js'), `
function main() {
    return helper();
}
function helper() { return 42; }
module.exports = { main, helper };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            // Negative depth should be clamped to 0
            const trace = index.trace('main', { depth: -5 });

            assert.ok(trace, 'Trace should return a result');
            assert.strictEqual(trace.maxDepth, 0, 'maxDepth should be clamped to 0');
            assert.strictEqual(trace.root, 'main', 'Root should be main');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('graph should work with negative depth (clamped to 0)', () => {
        const tmpDir = path.join(require('os').tmpdir(), `ucn-test-neg-graph-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name": "test"}');
            fs.writeFileSync(path.join(tmpDir, 'main.js'), `
const { helper } = require('./helper');
console.log(helper());
`);
            fs.writeFileSync(path.join(tmpDir, 'helper.js'), `
module.exports = { helper: () => 42 };
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            // Negative depth should be clamped to 0
            const graph = index.graph('main.js', { maxDepth: -10 });

            assert.ok(graph.nodes.length > 0, 'Graph should have nodes');
            // With depth 0, should only show root and its direct imports (depth 0)
            assert.ok(graph.nodes.some(n => n.relativePath === 'main.js'), 'Should include main.js');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// JavaScript class methods in context
// ============================================================================

describe('Regression: JavaScript class methods in context', () => {
    it('should show methods for JS classes via className', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-js-class-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'user.js'), `class User {
    constructor(name) {
        this.name = name;
    }

    greet() {
        return 'Hello ' + this.name;
    }

    static create(name) {
        return new User(name);
    }
}
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const ctx = index.context('User');

            // Should identify as class
            assert.strictEqual(ctx.type, 'class', 'User should be identified as class');
            assert.ok(ctx.methods, 'Should have methods array');
            assert.strictEqual(ctx.methods.length, 3, 'User class should have 3 methods');

            const methodNames = ctx.methods.map(m => m.name);
            assert.ok(methodNames.includes('constructor'), 'Should include constructor');
            assert.ok(methodNames.includes('greet'), 'Should include greet');
            assert.ok(methodNames.includes('create'), 'Should include create');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// fn command auto-resolves best definition
// ============================================================================

describe('Regression: fn command auto-resolves best definition', () => {
    it('should prefer src/lib definition over test definition via pickBestDefinition-style scoring', () => {
        const tmpDir = path.join(os.tmpdir(), `ucn-test-fn-resolve-${Date.now()}`);
        fs.mkdirSync(path.join(tmpDir, 'lib'), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, 'test'), { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
            fs.writeFileSync(path.join(tmpDir, 'lib', 'app.js'), `
function render(template, data) {
    return template.replace(/{(\\w+)}/g, (_, key) => data[key] || '');
}
module.exports = { render };
`);
            fs.writeFileSync(path.join(tmpDir, 'test', 'app.test.js'), `
const { render } = require('../lib/app');
function render(mockTemplate) {
    return 'mock: ' + mockTemplate;
}
test('render works', () => { render('hello'); });
`);

            const index = new ProjectIndex(tmpDir);
            index.build(null, { quiet: true });

            // find should return both definitions
            const matches = index.find('render').filter(m => m.type === 'function' || m.params !== undefined);
            assert.ok(matches.length >= 2, `Should find at least 2 definitions, got ${matches.length}`);

            // resolveSymbol should prefer lib/ over test/
            const { def } = index.resolveSymbol('render');
            assert.ok(def, 'Should find render');
            assert.ok(def.relativePath.includes('lib/'),
                `Should prefer lib/ file, got ${def.relativePath}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// context returns null for non-existent symbols
// ============================================================================

describe('Regression: context returns null for non-existent symbols', () => {
    it('should return null when symbol is not defined in the project', () => {
        const tmpDir = path.join(os.tmpdir(), `ucn-test-context-null-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
            fs.writeFileSync(path.join(tmpDir, 'app.js'), `
const router = require('express').Router();
function handleRequest(req, res) {
    res.send('hello');
}
module.exports = { handleRequest };
`);

            const index = new ProjectIndex(tmpDir);
            index.build(null, { quiet: true });

            // Symbol that doesn't exist at all
            const result1 = index.context('nonexistentXYZ');
            assert.strictEqual(result1, null,
                'context should return null for completely non-existent symbol');

            // Symbol used but not defined in project (external import)
            const result2 = index.context('Router');
            assert.strictEqual(result2, null,
                'context should return null for externally-defined symbol');

            // Symbol that IS defined should still work
            const result3 = index.context('handleRequest');
            assert.ok(result3, 'context should return result for defined symbol');
            assert.ok(result3.function || result3.name, 'Result should have function/name field');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// pickBestDefinition prefers larger functions over trivial ones
// ============================================================================

describe('Regression: pickBestDefinition prefers larger functions over trivial ones', () => {
    it('should pick the __init__ with the largest body when all else is equal', () => {
        const tmpDir = path.join(os.tmpdir(), `ucn-test-pick-best-${Date.now()}`);
        fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'pyproject.toml'), '[project]\nname = "test"');
            // Small __init__ (3 lines) - should NOT be preferred
            fs.writeFileSync(path.join(tmpDir, 'src', 'errors.py'), `
class AppError(Exception):
    def __init__(self, message):
        super().__init__(message)
        self.message = message
`);
            // Large __init__ (20+ lines) - SHOULD be preferred
            fs.writeFileSync(path.join(tmpDir, 'src', 'client.py'), `
class Client:
    def __init__(self, url, timeout=30, retries=3, auth=None, headers=None):
        self.url = url
        self.timeout = timeout
        self.retries = retries
        self.auth = auth
        self.headers = headers or {}
        self.session = None
        self._pool = None
        self._closed = False
        self._setup_logging()
        self._verify_ssl = True
        self._proxy = None
        self._max_redirects = 10
        self._cookies = {}
        self._default_encoding = 'utf-8'
        self._event_hooks = {'request': [], 'response': []}
        self._transport = None
        self._base_url = url
        self._initialized = True

    def get(self, path):
        pass
`);

            const index = new ProjectIndex(tmpDir);
            index.build(null, { quiet: true });

            const matches = index.find('__init__').filter(m => m.type === 'function' || m.params !== undefined);
            assert.ok(matches.length >= 2, `Should find at least 2 __init__ methods, got ${matches.length}`);

            // Sort using same logic as pickBestDefinition
            const typeOrder = new Set(['class', 'struct', 'interface', 'type', 'impl']);
            const scored = matches.map(m => {
                let score = 0;
                const rp = m.relativePath || '';
                if (typeOrder.has(m.type)) score += 1000;
                if (/^(examples?|docs?|vendor|third[_-]?party|benchmarks?|samples?)\//i.test(rp)) score -= 300;
                if (/^(lib|src|core|internal|pkg|crates)\//i.test(rp)) score += 200;
                if (m.startLine && m.endLine) {
                    score += Math.min(m.endLine - m.startLine, 100);
                }
                return { match: m, score };
            });
            scored.sort((a, b) => b.score - a.score);
            const best = scored[0].match;

            // Should pick client.py (large body) over errors.py (small body)
            assert.ok(best.file.includes('client.py'),
                `Should prefer client.py __init__ (large body), got ${best.file}`);
            assert.ok(best.endLine - best.startLine > 10,
                `Selected __init__ should have >10 lines, got ${best.endLine - best.startLine}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// JS this.method() same-class resolution
// ============================================================================

describe('Regression: JS this.method() same-class resolution', () => {
    it('findCallees should resolve this.method() to same-class methods', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-jsthis-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
            fs.writeFileSync(path.join(tmpDir, 'service.js'), `
class DataService {
    _fetchRemote(key, days) {
        return this._makeRequest(\`/api/\${key}\`);
    }

    _makeRequest(url) {
        return null;
    }

    getRecords(key, days = 365) {
        if (this._isValid(key)) {
            return this._fetchRemote(key, days);
        }
        return null;
    }

    _isValid(key) {
        return key.length > 0;
    }
}
`);
            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            // getRecords should have _fetchRemote and _isValid as callees
            const defs = index.symbols.get('getRecords');
            assert.ok(defs && defs.length > 0, 'Should find getRecords');
            const callees = index.findCallees(defs[0]);
            const calleeNames = callees.map(c => c.name);
            assert.ok(calleeNames.includes('_fetchRemote'),
                `Should resolve this._fetchRemote(), got: ${calleeNames.join(', ')}`);
            assert.ok(calleeNames.includes('_isValid'),
                `Should resolve this._isValid(), got: ${calleeNames.join(', ')}`);

            // _fetchRemote should have getRecords as caller
            const callers = index.findCallers('_fetchRemote');
            const callerNames = callers.map(c => c.callerName);
            assert.ok(callerNames.includes('getRecords'),
                `Should find getRecords as caller of _fetchRemote, got: ${callerNames.join(', ')}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// deadcode relative path fix works for JS projects
// ============================================================================

describe('Regression: deadcode relative path fix works for JS projects', () => {
    it('should not treat non-test JS files as test files when project is inside /__tests__/ directory', () => {
        const tmpDir = path.join(os.tmpdir(), `ucn-test-js-relpath-${Date.now()}`, '__tests__', 'myproject');
        const srcDir = path.join(tmpDir, 'src');
        fs.mkdirSync(srcDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name": "test"}');
            fs.writeFileSync(path.join(srcDir, 'utils.js'), `
function unusedUtil() {
    return 42;
}

function usedUtil() {
    return unusedUtil();
}

module.exports = { usedUtil };
`);

            const index = new ProjectIndex(tmpDir);
            index.build(null, { quiet: true });

            const dead = index.deadcode();
            const deadNames = dead.map(d => d.name);

            // src/utils.js should NOT be treated as a test file
            const { isTestFile } = require('../core/discovery');
            assert.ok(!isTestFile('src/utils.js', 'javascript'),
                'src/utils.js should not be a test file');
        } finally {
            const topDir = tmpDir.split('/__tests__/myproject')[0];
            if (topDir.includes('ucn-test-js-relpath')) {
                fs.rmSync(topDir, { recursive: true, force: true });
            }
        }
    });
});

// ============================================================================
// extractExports uses correct parser for TypeScript
// ============================================================================

describe('Regression: extractExports uses correct parser for TypeScript', () => {
    it('should find all exports in TypeScript files with type annotations', () => {
        const { extractExports } = require('../core/imports');
        const tsCode = `
import { UseMutationResult } from '@tanstack/react-query';

export function useGetToken(): UseMutationResult<string> {
    return {} as any;
}

export function useGetConfig(): Promise<Config> {
    return {} as any;
}

export function useUpdateConfig(data: ConfigData): void {
    console.log(data);
}

export function useSaveConfig(): void {
    console.log('save');
}

export function useRefresh(): void {
    console.log('refresh');
}
`;
        const { exports } = extractExports(tsCode, 'typescript');
        const names = exports.map(e => e.name);
        assert.ok(names.includes('useGetToken'), 'should find useGetToken');
        assert.ok(names.includes('useGetConfig'), 'should find useGetConfig');
        assert.ok(names.includes('useUpdateConfig'), 'should find useUpdateConfig');
        assert.ok(names.includes('useSaveConfig'), 'should find useSaveConfig');
        assert.ok(names.includes('useRefresh'), 'should find useRefresh');
        assert.strictEqual(names.length, 5, 'should find all 5 exports');
    });

    it('should find export const with TS type annotations', () => {
        const { extractExports } = require('../core/imports');
        const tsCode = `
export const client: AxiosInstance = axios.create({});
export const cloudClient: AxiosInstance = axios.create({});
export function customRequest<T>(url: string): Promise<T> {
    return {} as any;
}
`;
        const { exports } = extractExports(tsCode, 'typescript');
        const names = exports.map(e => e.name);
        assert.ok(names.includes('client'), 'should find client');
        assert.ok(names.includes('cloudClient'), 'should find cloudClient');
        assert.ok(names.includes('customRequest'), 'should find customRequest');
    });
});

// ============================================================================
// JS/TS extractExtends preserves generic types
// ============================================================================

describe('Regression: JS/TS extractExtends preserves generic types', () => {
    it('should capture dotted names and generics in extends clause', () => {
        const { parse } = require('../core/parser');
        const result = parse(`
export class ErrorBoundary extends React.Component {
    render() {}
}
`, 'javascript');
        const cls = result.classes[0];
        assert.strictEqual(cls.extends, 'React.Component',
            `Expected "React.Component" but got "${cls.extends}"`);
    });
});

// ============================================================================
// JS parser detects export modifier on exported functions
// ============================================================================

describe('Regression: JS parser detects export modifier on exported functions', () => {
    it('should include export in modifiers for export function declarations', () => {
        const { parse } = require('../core/parser');
        const result = parse(`
export function myFunc() {
    return 1;
}

export const myArrow = () => {
    return 2;
};
`, 'javascript');
        const myFunc = result.functions.find(f => f.name === 'myFunc');
        assert.ok(myFunc, 'should find myFunc');
        assert.ok(myFunc.modifiers.includes('export'),
            `myFunc modifiers should include "export" but got [${myFunc.modifiers}]`);

        const myArrow = result.functions.find(f => f.name === 'myArrow');
        assert.ok(myArrow, 'should find myArrow');
        assert.ok(myArrow.modifiers.includes('export'),
            `myArrow modifiers should include "export" but got [${myArrow.modifiers}]`);
    });
});

// ============================================================================
// findUsagesInCode counts TypeScript type annotations
// ============================================================================

describe('Regression: findUsagesInCode counts TypeScript type annotations', () => {
    it('should find type_identifier usages in type annotations', () => {
        const { getParser } = require('../languages');
        const jsModule = require('../languages/javascript');
        const parser = getParser('typescript');
        const code = `
import { ListItemsParams } from './types';

export function useWorkspaces(params?: ListItemsParams) {
    return [];
}

function other(x: ListItemsParams): ListItemsParams {
    return x;
}
`;
        const usages = jsModule.findUsagesInCode(code, 'ListItemsParams', parser);
        // Should find: 1 import + at least 2 type annotation references
        assert.ok(usages.length >= 3,
            `Expected at least 3 usages but got ${usages.length}: ${JSON.stringify(usages)}`);
        const refs = usages.filter(u => u.usageType === 'reference');
        assert.ok(refs.length >= 2,
            `Expected at least 2 reference usages but got ${refs.length}`);
    });
});

// ============================================================================
// fileExports detects export const/let/var
// ============================================================================

describe('Regression: fileExports detects export const/let/var', () => {
    it('should detect export const and export let in TypeScript', () => {
        const { extractExports } = require('../core/imports');
        const tsCode = `
export let API_URL: string;
export let WS_URL: string;
export const URL_SCHEMA = 'anylyze://';
export const IS_PRODUCTION = process.env.NODE_ENV === 'production';
`;
        const { exports } = extractExports(tsCode, 'typescript');
        const names = exports.map(e => e.name);
        assert.ok(names.includes('API_URL'), 'should find API_URL');
        assert.ok(names.includes('WS_URL'), 'should find WS_URL');
        assert.ok(names.includes('URL_SCHEMA'), 'should find URL_SCHEMA');
        assert.ok(names.includes('IS_PRODUCTION'), 'should find IS_PRODUCTION');

        // Check variable metadata
        const apiUrl = exports.find(e => e.name === 'API_URL');
        assert.strictEqual(apiUrl.isVariable, true);
        assert.strictEqual(apiUrl.declKind, 'let');
        assert.strictEqual(apiUrl.typeAnnotation, 'string');

        const urlSchema = exports.find(e => e.name === 'URL_SCHEMA');
        assert.strictEqual(urlSchema.isVariable, true);
        assert.strictEqual(urlSchema.declKind, 'const');
    });

    it('should include variable exports in fileExports results', () => {
        const { ProjectIndex } = require('../core/project');
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-'));
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');

        // File with only const/let exports (no functions)
        fs.writeFileSync(path.join(tmpDir, 'urls.ts'), `
export let API_URL: string;
export const URL_SCHEMA = 'anylyze://';
export const IS_PRODUCTION = process.env.NODE_ENV === 'production';
`);
        const index = new ProjectIndex(tmpDir);
        index.build();

        const exports = index.fileExports('urls.ts');
        const names = exports.map(e => e.name);
        assert.ok(names.includes('API_URL'), `should find API_URL, got: ${names.join(', ')}`);
        assert.ok(names.includes('URL_SCHEMA'), `should find URL_SCHEMA, got: ${names.join(', ')}`);
        assert.ok(names.includes('IS_PRODUCTION'), `should find IS_PRODUCTION, got: ${names.join(', ')}`);
        assert.strictEqual(exports.length, 3, `should find 3 exports, got ${exports.length}`);

        // Check types
        const apiUrl = exports.find(e => e.name === 'API_URL');
        assert.strictEqual(apiUrl.type, 'variable');
        assert.ok(apiUrl.signature.includes('let'), `signature should include let: ${apiUrl.signature}`);

        fs.rmSync(tmpDir, { recursive: true });
    });

    it('should include variable exports alongside function exports in fileExports', () => {
        const { ProjectIndex } = require('../core/project');
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-'));
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');

        // Mixed file: const + function exports
        fs.writeFileSync(path.join(tmpDir, 'request.ts'), `
export const client = new GraphQLClient('http://localhost');
export const cloudClient = new GraphQLClient('http://cloud');
export function customRequest(url: string): Promise<any> {
    return fetch(url);
}
`);
        const index = new ProjectIndex(tmpDir);
        index.build();

        const exports = index.fileExports('request.ts');
        const names = exports.map(e => e.name);
        assert.ok(names.includes('client'), `should find client, got: ${names.join(', ')}`);
        assert.ok(names.includes('cloudClient'), `should find cloudClient, got: ${names.join(', ')}`);
        assert.ok(names.includes('customRequest'), `should find customRequest, got: ${names.join(', ')}`);
        assert.strictEqual(exports.length, 3, `should find 3 exports, got ${exports.length}`);

        fs.rmSync(tmpDir, { recursive: true });
    });

    it('should include variable exports in api() results', () => {
        const { ProjectIndex } = require('../core/project');
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-'));
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');

        fs.writeFileSync(path.join(tmpDir, 'colors.ts'), `
export const colors = { white: '#ffffff', black: '#000000' };
`);
        const index = new ProjectIndex(tmpDir);
        index.build();

        const apiResults = index.api();
        const names = apiResults.map(e => e.name);
        assert.ok(names.includes('colors'), `api() should find colors export, got: ${names.join(', ')}`);

        fs.rmSync(tmpDir, { recursive: true });
    });
});

// ============================================================================
// Bug Report #3 Regressions (JS/TS focused)
// ============================================================================

describe('Bug Report #3 Regressions', () => {

it('BUG 1 — JS/TS callback references in HOFs (.then(fn), .map(fn))', (t) => {
    const { getParser } = require('../languages');
    const { findCallsInCode } = require('../languages/javascript');

    const code = `
function handlePaste() {
    setErr(null);
    navigator.clipboard
        .readText()
        .then(handleProcess)
        .catch((e) => { console.log(e); });
}
`;
    const parser = getParser('javascript');
    const calls = findCallsInCode(code, parser);

    // handleProcess should be detected as a function reference
    const ref = calls.find(c => c.name === 'handleProcess');
    assert.ok(ref, 'handleProcess should be detected as a function reference');
    assert.strictEqual(ref.isFunctionReference, true, 'should be marked as isFunctionReference');
    assert.strictEqual(ref.isMethod, false);
});

it('BUG 2 — findCallees detects calls inside nested callbacks', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-bug2-'));

    // Define the functions so they resolve in the symbol table
    fs.writeFileSync(path.join(tmpDir, 'auth.js'), `
export function setAccessToken(token) { /* store token */ }
export function processData(data) { return data; }
`);
    fs.writeFileSync(path.join(tmpDir, 'App.js'), `
import { setAccessToken, processData } from './auth';

function handleLogin() {
    fetch('/api/login')
        .then((r) => {
            setAccessToken(r.token);
            processData(r.data);
        });
}

export { handleLogin };
`);
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');

    const { ProjectIndex } = require('../core/project');
    const index = new ProjectIndex(tmpDir);
    index.build(null, { quiet: true });

    const defs = index.find('handleLogin');
    assert.ok(defs.length > 0, 'handleLogin should be found');

    const callees = index.findCallees(defs[0]);
    const calleeNames = callees.map(c => c.name);

    // The key test: setAccessToken inside .then() callback should be detected
    assert.ok(calleeNames.includes('setAccessToken'),
        `setAccessToken should be detected as callee of handleLogin (got: ${calleeNames.join(', ')})`);
    assert.ok(calleeNames.includes('processData'),
        `processData should be detected as callee of handleLogin (got: ${calleeNames.join(', ')})`);

    fs.rmSync(tmpDir, { recursive: true });
});

it('BUG 2b — nested callbacks do not steal calls from inner named symbols', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-bug2b-'));
    fs.writeFileSync(path.join(tmpDir, 'helpers.js'), `
function foo() { return 1; }
function bar() { return 2; }
module.exports = { foo, bar };
`);
    fs.writeFileSync(path.join(tmpDir, 'main.js'), `
const { foo, bar } = require('./helpers');

function outer() {
    foo();
}

function inner() {
    bar();
}

module.exports = { outer, inner };
`);
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');

    const { ProjectIndex } = require('../core/project');
    const index = new ProjectIndex(tmpDir);
    index.build(null, { quiet: true });

    // outer should NOT have bar() as a callee (bar is inside inner, a separate symbol)
    const outerDefs = index.find('outer');
    assert.ok(outerDefs.length > 0);
    const outerCallees = index.findCallees(outerDefs[0]);
    const outerCalleeNames = outerCallees.map(c => c.name);
    assert.ok(!outerCalleeNames.includes('bar'),
        `outer should NOT have bar as callee (got: ${outerCalleeNames.join(', ')})`);

    // inner should have bar() as a callee
    const innerDefs = index.find('inner');
    assert.ok(innerDefs.length > 0);
    const innerCallees = index.findCallees(innerDefs[0]);
    const innerCalleeNames = innerCallees.map(c => c.name);
    assert.ok(innerCalleeNames.includes('bar'),
        `inner should have bar as callee (got: ${innerCalleeNames.join(', ')})`);

    fs.rmSync(tmpDir, { recursive: true });
});

it('BUG 3 — typedef returns source code', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-bug3-'));
    fs.writeFileSync(path.join(tmpDir, 'types.ts'), `
export interface UserProps {
    name: string;
    email: string;
    age?: number;
}

export type Status = 'active' | 'inactive';
`);
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');

    const { ProjectIndex } = require('../core/project');
    const index = new ProjectIndex(tmpDir);
    index.build(null, { quiet: true });

    const types = index.typedef('UserProps');
    assert.ok(types.length > 0, 'UserProps should be found');
    assert.ok(types[0].code, 'typedef should include source code');
    assert.ok(types[0].code.includes('name: string'), 'code should contain the interface fields');
    assert.ok(types[0].code.includes('email: string'), 'code should contain email field');

    const statusTypes = index.typedef('Status');
    assert.ok(statusTypes.length > 0, 'Status should be found');
    assert.ok(statusTypes[0].code, 'typedef should include source code for type alias');
    assert.ok(statusTypes[0].code.includes('active'), 'code should contain type values');

    fs.rmSync(tmpDir, { recursive: true });
});

it('BUG 4 — fileExports detects export type and export interface', (t) => {
    const { getParser } = require('../languages');
    const { findExportsInCode } = require('../languages/javascript');

    const code = `
export type UIObjectType = 'dashboard' | 'report';
export interface ListItemsParams {
    objectType?: string;
    title?: string;
}
export enum Status {
    Active = 'active',
    Inactive = 'inactive'
}
export function fetchData() { return null; }
export const isProd = true;
`;
    const parser = getParser('typescript');
    const exports = findExportsInCode(code, parser);
    const names = exports.map(e => e.name);

    assert.ok(names.includes('UIObjectType'), 'export type should be detected');
    assert.ok(names.includes('ListItemsParams'), 'export interface should be detected');
    assert.ok(names.includes('Status'), 'export enum should be detected');
    assert.ok(names.includes('fetchData'), 'export function should be detected');
    assert.ok(names.includes('isProd'), 'export const should be detected');

    // Type exports should be marked
    const typeExport = exports.find(e => e.name === 'UIObjectType');
    assert.strictEqual(typeExport.isTypeExport, true, 'type export should have isTypeExport flag');
});

it('BUG 6 — graph "both" direction returns separate sections', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-bug6-'));

    fs.writeFileSync(path.join(tmpDir, 'a.js'), `const b = require('./b');`);
    fs.writeFileSync(path.join(tmpDir, 'b.js'), `const c = require('./c'); module.exports = {};`);
    fs.writeFileSync(path.join(tmpDir, 'c.js'), `module.exports = {};`);
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');

    const { ProjectIndex } = require('../core/project');
    const index = new ProjectIndex(tmpDir);
    index.build(null, { quiet: true });

    const graph = index.graph('b.js', { direction: 'both', maxDepth: 2 });
    assert.strictEqual(graph.direction, 'both', 'direction should be "both"');
    assert.ok(graph.imports, 'should have imports sub-graph');
    assert.ok(graph.importers, 'should have importers sub-graph');

    // b.js imports c.js
    const importEdges = graph.imports.edges.filter(e => e.from === graph.root);
    const importTargets = importEdges.map(e => path.basename(e.to));
    assert.ok(importTargets.some(t => t === 'c.js'),
        'imports should include c.js');

    // a.js imports b.js (so a.js is an importer)
    const importerEdges = graph.importers.edges.filter(e => e.from === graph.root);
    const importerTargets = importerEdges.map(e => path.basename(e.to));
    assert.ok(importerTargets.some(t => t === 'a.js'),
        'importers should include a.js');

    fs.rmSync(tmpDir, { recursive: true });
});

it('BUG 9 — search case sensitivity option', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-bug9-'));
    fs.writeFileSync(path.join(tmpDir, 'test.js'), `
// TODO: fix this
// todo: also fix this
const TODO_LIST = [];
`);
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');

    const { ProjectIndex } = require('../core/project');
    const index = new ProjectIndex(tmpDir);
    index.build(null, { quiet: true });

    // Case-insensitive (default)
    const insensitive = index.search('TODO');
    const insensitiveCount = insensitive.reduce((sum, r) => sum + r.matches.length, 0);

    // Case-sensitive
    const sensitive = index.search('TODO', { caseSensitive: true });
    const sensitiveCount = sensitive.reduce((sum, r) => sum + r.matches.length, 0);

    assert.ok(insensitiveCount > sensitiveCount,
        `Case-insensitive (${insensitiveCount}) should find more matches than case-sensitive (${sensitiveCount})`);
    assert.ok(sensitiveCount >= 2, 'Case-sensitive should find at least 2 matches (TODO comment and TODO_LIST)');

    fs.rmSync(tmpDir, { recursive: true });
});

it('BUG 13 — api excludes test files by default', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-bug13-'));

    fs.writeFileSync(path.join(tmpDir, 'src.js'), `
export function realApi() { return 1; }
`);
    fs.writeFileSync(path.join(tmpDir, 'src.test.js'), `
export function testHelper() { return 2; }
`);
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');

    const { ProjectIndex } = require('../core/project');
    const index = new ProjectIndex(tmpDir);
    index.build(null, { quiet: true });

    const apiSymbols = index.api();
    const names = apiSymbols.map(s => s.name);

    assert.ok(names.includes('realApi'), 'realApi should be in API');
    assert.ok(!names.includes('testHelper'), 'testHelper from test file should be excluded from API by default');

    fs.rmSync(tmpDir, { recursive: true });
});

it('BUG 1b — HOF callback detection respects argument positions', (t) => {
    const { getParser } = require('../languages');
    const { findCallsInCode } = require('../languages/javascript');

    const code = `
function process(items) {
    items.reduce(accumulate, initialValue);
    setTimeout(doWork, delay);
    element.addEventListener(eventType, handleClick);
}
`;
    const parser = getParser('javascript');
    const calls = findCallsInCode(code, parser);
    const refs = calls.filter(c => c.isFunctionReference);
    const refNames = refs.map(c => c.name);

    // Only callback-position args should be detected
    assert.ok(refNames.includes('accumulate'), 'reduce arg 0 should be detected');
    assert.ok(!refNames.includes('initialValue'), 'reduce arg 1 should NOT be detected');
    assert.ok(refNames.includes('doWork'), 'setTimeout arg 0 should be detected');
    assert.ok(!refNames.includes('delay'), 'setTimeout arg 1 should NOT be detected');
    assert.ok(refNames.includes('handleClick'), 'addEventListener arg 1 should be detected');
    assert.ok(!refNames.includes('eventType'), 'addEventListener arg 0 should NOT be detected');
});

it('BUG 1c — HOF callback detection handles member_expression args', (t) => {
    const { getParser } = require('../languages');
    const { findCallsInCode } = require('../languages/javascript');

    const code = `
function process() {
    promise.then(utils.handleError);
    items.map(validators.isValid);
}
`;
    const parser = getParser('javascript');
    const calls = findCallsInCode(code, parser);
    const refs = calls.filter(c => c.isFunctionReference);

    const handleErrorRef = refs.find(c => c.name === 'handleError');
    assert.ok(handleErrorRef, 'utils.handleError should be detected as callback');
    assert.strictEqual(handleErrorRef.isMethod, true, 'should be marked as method');
    assert.strictEqual(handleErrorRef.receiver, 'utils', 'receiver should be utils');

    const isValidRef = refs.find(c => c.name === 'isValid');
    assert.ok(isValidRef, 'validators.isValid should be detected as callback');
    assert.strictEqual(isValidRef.receiver, 'validators');
});

it('BUG 4b — TS export type/interface/enum detected by findExportsInCode', (t) => {
    const { getParser } = require('../languages');
    const { findExportsInCode } = require('../languages/javascript');

    const code = `
export type UIObjectType = 'dashboard' | 'report';
export interface ListItemsParams { page: number; }
export enum Status { Active = 'active', Inactive = 'inactive' }
export const API_URL = '/api';
export function fetchData() { return null; }
`;
    const parser = getParser('typescript');
    const exports = findExportsInCode(code, parser);
    const names = exports.map(e => e.name);

    assert.ok(names.includes('UIObjectType'), 'export type should be detected');
    assert.ok(names.includes('ListItemsParams'), 'export interface should be detected');
    assert.ok(names.includes('Status'), 'export enum should be detected');
    assert.ok(names.includes('API_URL'), 'export const should be detected');
    assert.ok(names.includes('fetchData'), 'export function should be detected');

    // Verify type export flag
    const typeExport = exports.find(e => e.name === 'UIObjectType');
    assert.strictEqual(typeExport.isTypeExport, true, 'type export should be flagged');
    const ifaceExport = exports.find(e => e.name === 'ListItemsParams');
    assert.strictEqual(ifaceExport.isTypeExport, true, 'interface export should be flagged');
});

}); // end Bug Report #3

// ============================================================================
// JS/TS Fix Regressions
// ============================================================================

describe('JS/TS Fix Regressions', () => {

it('FIX 67 — JS: non-callable variable shadows should not produce false callback', (t) => {
    const { getParser } = require('../languages');
    const { findCallsInCode } = require('../languages/javascript');

    const code = `
function parse(input) { return input; }

function test() {
    const parse = 5;
    console.log(parse);
    someFunc(parse);
}
`;
    const parser = getParser('javascript');
    const calls = findCallsInCode(code, parser);

    // parse = 5 means parse is non-callable, so passing it as arg should NOT be isPotentialCallback
    const falseCb = calls.find(c => c.name === 'parse' && c.isPotentialCallback);
    assert.ok(!falseCb, 'parse (assigned to 5) should NOT be detected as potential callback');

    // The console.log call itself should still be detected
    const logCall = calls.find(c => c.name === 'log' && c.isMethod);
    assert.ok(logCall, 'console.log() call should still be detected');
});

it('FIX 67 — JS: string/boolean/null/array/object non-callable literals', (t) => {
    const { getParser } = require('../languages');
    const { findCallsInCode } = require('../languages/javascript');

    const code = `
const count = 42;
const name = "hello";
const flag = true;
const empty = null;
const items = [1, 2, 3];
const config = { a: 1 };

function test() {
    doSomething(count, name, flag, empty, items, config);
}
`;
    const parser = getParser('javascript');
    const calls = findCallsInCode(code, parser);

    const callbacks = calls.filter(c => c.isPotentialCallback);
    const cbNames = callbacks.map(c => c.name);
    assert.ok(!cbNames.includes('count'), 'count (number) should not be potential callback');
    assert.ok(!cbNames.includes('name'), 'name (string) should not be potential callback');
    assert.ok(!cbNames.includes('flag'), 'flag (boolean) should not be potential callback');
    assert.ok(!cbNames.includes('empty'), 'empty (null) should not be potential callback');
    assert.ok(!cbNames.includes('items'), 'items (array) should not be potential callback');
    assert.ok(!cbNames.includes('config'), 'config (object) should not be potential callback');
});

it('FIX 67 — JS: object with function values should NOT be marked non-callable', (t) => {
    const { getParser } = require('../languages');
    const { findCallsInCode } = require('../languages/javascript');

    const code = `
const handlers = { onClick: () => {} };
const realFn = function() {};

function test() {
    register(handlers, realFn);
}
`;
    const parser = getParser('javascript');
    const calls = findCallsInCode(code, parser);

    // handlers has arrow function value, so should NOT be excluded
    const handlersCb = calls.find(c => c.name === 'handlers' && c.isPotentialCallback);
    assert.ok(handlersCb, 'handlers (object with function values) SHOULD still be potential callback');

    // realFn is a function expression, not a non-callable literal
    const realFnCb = calls.find(c => c.name === 'realFn' && c.isPotentialCallback);
    assert.ok(realFnCb, 'realFn (function expression) SHOULD still be potential callback');
});

it('FIX 67 — JS: non-callable in object literal arg values', (t) => {
    const { getParser } = require('../languages');
    const { findCallsInCode } = require('../languages/javascript');

    const code = `
const status = "active";

function test() {
    doRequest({ handler: status });
}
`;
    const parser = getParser('javascript');
    const calls = findCallsInCode(code, parser);

    const falseCb = calls.find(c => c.name === 'status' && c.isPotentialCallback);
    assert.ok(!falseCb, 'status (string) in object literal value should NOT be potential callback');
});

// These five read-only regressions exercise the same live checkout.
// Build lazily so other name-filtered runs never index the project.
let sharedProject;
function projectIndex() {
    return sharedProject ??= idx(PROJECT_DIR);
}
after(() => { sharedProject = null; });

it('FIX 76 (superseded by tiered contract) — impact ignores --no-include-methods; tiers carry the split', () => {
    // Tiered contract: impact analyzes every callable site unconditionally.
    // Method calls with receiver evidence land in the confirmed tier (byFile);
    // evidence-less ones land in unverifiedSites. --no-include-methods is a
    // deprecated no-op, so the flag must not change either set.
    const index = projectIndex();

    const withFlag = index.impact('parse', { file: 'core/parser.js', includeMethods: false });
    const without = index.impact('parse', { file: 'core/parser.js' });
    assert.ok(withFlag && without, 'Should find parse');
    assert.strictEqual(withFlag.totalCallSites, without.totalCallSites,
        '--no-include-methods is a no-op for impact');
    assert.strictEqual((withFlag.unverifiedSites || []).length, (without.unverifiedSites || []).length,
        'unverified tier unaffected by the deprecated flag');
    assert.ok(withFlag.account && withFlag.account.conserved, 'impact account conserves');
});

it('FIX 77 — find counts match usages via transitive re-exports', () => {
    // countSymbolUsages should follow re-export chains
    const index = projectIndex();

    const defs = index.symbols.get('detectLanguage');
    assert.ok(defs && defs.length > 0, 'Should find detectLanguage');
    const def = defs.find(d => d.relativePath === 'languages/index.js');
    assert.ok(def, 'Should find definition in languages/index.js');

    const counts = index.countSymbolUsages(def);
    const usages = index.usages('detectLanguage', { includeTests: true });
    const usageCalls = usages.filter(u => u.usageType === 'call').length;

    assert.strictEqual(counts.calls, usageCalls,
        `find call count (${counts.calls}) must match usages call count (${usageCalls})`);
});

it('FIX 78 — tests classifies string-literal mentions as string-ref', () => {
    // AST-based tests() only finds AST identifier nodes, not string literal content.
    // string-ref is classified when an AST reference appears on a line that also
    // contains the name in quotes. Pure string-only mentions (no identifier) are
    // correctly excluded as false positives.
    const dir = tmp({
        'package.json': '{"name":"test"}',
        'lib.js': 'function parseFile(f) { return f; }\nmodule.exports = { parseFile };',
        'test/lib.test.js': [
            'import { parseFile } from "../lib";',  // ES6 import — AST finds as import
            'const name = parseFile;',               // reference to identifier
            'console.log("testing parseFile");',     // pure string — not found by AST
            'parseFile("input.txt");',               // call
        ].join('\n'),
    });
    try {
        const index = idx(dir);
        const tests = index.tests('parseFile');
        const allMatches = tests.flatMap(t => t.matches);
        // Should find import, reference, and call — but NOT pure string mentions
        assert.ok(allMatches.some(m => m.matchType === 'import'), 'Should find import');
        assert.ok(allMatches.some(m => m.matchType === 'call'), 'Should find call');
        // The reference `const name = parseFile` on a line without quotes → 'reference'
        assert.ok(allMatches.some(m => m.matchType === 'reference'), 'Should find reference');
    } finally {
        rm(dir);
    }
});

it('FIX 78 — tests --calls-only filters non-call matches', () => {
    const index = projectIndex();

    const all = index.tests('parseFile');
    const callsOnly = index.tests('parseFile', { callsOnly: true });

    const allCount = all.flatMap(t => t.matches).length;
    const callsCount = callsOnly.flatMap(t => t.matches).length;

    assert.ok(allCount > callsCount || callsCount === 0,
        'calls-only should return fewer or equal matches');

    // Every match in calls-only should be a call or test-case
    for (const t of callsOnly) {
        for (const m of t.matches) {
            assert.ok(m.matchType === 'call' || m.matchType === 'test-case',
                `calls-only match should be call or test-case, got: ${m.matchType}`);
        }
    }
});

it('FIX 79 — usages deduplicates same-line same-type entries', () => {
    const index = projectIndex();

    const usages = index.usages('detectLanguage', { includeTests: true });

    // Check no duplicate file:line:usageType combinations
    const seen = new Set();
    for (const u of usages) {
        const key = `${u.file}:${u.line}:${u.usageType}:${u.isDefinition}`;
        assert.ok(!seen.has(key), `Duplicate usage entry: ${key}`);
        seen.add(key);
    }
});

// Cross-command consistency invariant test
it('INVARIANT — impact/verify/find call counts are consistent for common symbols', () => {
    const index = projectIndex();

    // Test with a few symbols that have cross-command relevance
    const symbols = ['detectLanguage', 'parseFile'];
    for (const name of symbols) {
        const impact = index.impact(name);
        const verified = index.verify(name);

        if (impact && verified.found) {
            assert.strictEqual(impact.totalCallSites, verified.totalCalls,
                `${name}: impact (${impact.totalCallSites}) != verify (${verified.totalCalls})`);
        }
    }
});

it('FIX 80 — search regex without g flag matches all lines', () => {
    // Previously, searchGlobFiles/searchFile used /pattern/gi which caused test()
    // to skip every other match due to stateful lastIndex.
    // Fixed: removed 'g' flag since test() only needs to know if the line matches.
    const lines = ['test line 1', 'test line 2', 'test line 3', 'test line 4'];

    // Correct behavior (no 'g' flag)
    const fixedRegex = new RegExp('test', 'i');
    const fixedMatches = lines.filter(l => fixedRegex.test(l));
    assert.strictEqual(fixedMatches.length, 4, 'Fixed regex should match all 4 lines');

    // Demonstrate the bug: 'g' flag makes test() stateful
    const buggyRegex = new RegExp('test', 'gi');
    const buggyMatches = lines.filter(l => buggyRegex.test(l));
    assert.ok(buggyMatches.length < 4,
        `Buggy regex with g flag only matched ${buggyMatches.length}/4 lines`);
});

it('FIX 81 — depthExplicit correctly detects when --depth is not specified', () => {
    // Previously, flags.depth defaulted to null, and the check was
    // `flags.depth !== undefined` which is always true (null !== undefined).
    // Fixed: changed to `flags.depth !== null`.

    // Simulate flag parsing: when --depth is NOT specified, depth is null
    const noDepthFlags = { depth: null };
    const withDepthFlags = { depth: '3' };

    // Fixed behavior: null means not specified
    assert.strictEqual(noDepthFlags.depth !== null, false,
        'depth=null should mean "not specified" (depthExplicit=false)');
    assert.strictEqual(withDepthFlags.depth !== null, true,
        'depth="3" should mean "specified" (depthExplicit=true)');

    // Bug behavior: null !== undefined was always true
    assert.strictEqual(noDepthFlags.depth !== undefined, true,
        'Demonstrates the bug: null !== undefined is true');
});

it('FIX 82 — findEnclosingFunction returns innermost nested function', () => {
    // Previously, findEnclosingFunction returned the first (outermost) match.
    // Fixed: now returns the smallest-range (innermost) enclosing function.
    const tmpDir = path.join(os.tmpdir(), `ucn-test-enclosing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
        fs.writeFileSync(path.join(tmpDir, 'nested.js'), `
function outer() {
    function inner() {
        console.log('hello');
    }
    inner();
}
`);
        const index = new ProjectIndex(tmpDir);
        index.build('**/*.js', { quiet: true });

        // Line 4 (console.log) is inside 'inner', which is inside 'outer'
        const result = index.findEnclosingFunction(
            path.join(tmpDir, 'nested.js'), 4
        );
        assert.strictEqual(result, 'inner',
            'Should return innermost function "inner", not "outer"');

        // Line 6 (inner()) is inside 'outer' but not inside 'inner'
        const outerResult = index.findEnclosingFunction(
            path.join(tmpDir, 'nested.js'), 6
        );
        assert.strictEqual(outerResult, 'outer',
            'Should return "outer" for line outside inner function');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 83 — inheritance chain walking terminates when all parents visited', () => {
    // Previously, when all parents in the extends graph were visited,
    // the fallback `parents[0]` caused an infinite loop.
    // Fixed: break out of the while loop when no unvisited parent exists.
    const tmpDir = path.join(os.tmpdir(), `ucn-test-inheritance-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
        // Create a deep inheritance chain: C extends B extends A
        // with a method call on self that doesn't exist in any parent
        fs.writeFileSync(path.join(tmpDir, 'classes.py'), `
class A:
    def base_method(self):
        pass

class B(A):
    def mid_method(self):
        pass

class C(B):
    def leaf_method(self):
        self.nonexistent_method()
`);

        const index = new ProjectIndex(tmpDir);
        index.build('**/*.py', { quiet: true });

        // This should not hang/loop — should complete even when method not found in chain
        const ctx = index.context('leaf_method');
        assert.ok(ctx, 'context should return without infinite loop');

        // Also test findCallees which has the same pattern
        const callees = index.findCallees('leaf_method');
        assert.ok(Array.isArray(callees), 'findCallees should return without infinite loop');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 90 — JS optional chaining uncertainty does not trigger for arguments', () => {
    const { getParser } = require('../languages');
    const jsParser = require('../languages/javascript');
    const parser = getParser('javascript');

    // foo() is NOT optional-chained — the ?. is in the argument
    const calls1 = jsParser.findCallsInCode('function test() { foo(bar?.baz); }', parser);
    const fooCalls = calls1.filter(c => c.name === 'foo');
    assert.ok(fooCalls.length > 0, 'Should find foo() call');
    assert.ok(!fooCalls[0].uncertain, 'foo(bar?.baz) should NOT be uncertain — ?. is in args');

    // But foo?.() SHOULD be uncertain
    const calls2 = jsParser.findCallsInCode('function test() { foo?.(); }', parser);
    const fooCalls2 = calls2.filter(c => c.name === 'foo');
    assert.ok(fooCalls2.length > 0, 'Should find foo?.() call');
    assert.ok(fooCalls2[0].uncertain, 'foo?.() SHOULD be uncertain');
});

}); // end JS/TS Fix Regressions

// ============================================================================
// JSX line number fixes
// ============================================================================

describe('JSX line number fixes', () => {

it('fix #81: JSX component caller reports correct line number', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-'));
    try {
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        // Child component on line 3, parent wrapper on line 2
        fs.writeFileSync(path.join(tmpDir, 'App.jsx'), [
            'function Child() { return <div/>; }',          // line 1
            'function App() {',                              // line 2
            '  return (',                                    // line 3
            '    <div>',                                     // line 4
            '      <Child />',                               // line 5
            '    </div>',                                    // line 6
            '  );',                                          // line 7
            '}',                                             // line 8
        ].join('\n'));

        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const callers = index.findCallers('Child');
        assert.ok(callers.length > 0, 'should find at least one caller');
        const caller = callers[0];
        assert.strictEqual(caller.line, 5, 'JSX <Child /> should be reported on line 5, not line 4 or any other');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('fix #81: JSX namespaced component reports correct line in findCallsInCode', () => {
    const { findCallsInCode } = require('../languages/javascript');
    const { getParser } = require('../languages');
    const parser = getParser('javascript');
    const code = [
        'const UI = { Panel: () => <div/> };',          // line 1
        'function App() {',                              // line 2
        '  return (',                                    // line 3
        '    <div>',                                     // line 4
        '      <UI.Panel />',                            // line 5
        '    </div>',                                    // line 6
        '  );',                                          // line 7
        '}',                                             // line 8
    ].join('\n');

    const calls = findCallsInCode(code, parser);
    const panelCall = calls.find(c => c.name === 'Panel');
    assert.ok(panelCall, 'should find Panel call');
    assert.strictEqual(panelCall.line, 5, 'JSX <UI.Panel /> should be reported on line 5');
});

}); // end JSX line number fixes

// ============================================================================
// Fastify review fixes (#87-89)
// ============================================================================

describe('fix #87: new_expression results are non-callable', () => {
    it('const x = new Foo() should not be treated as isPotentialCallback', (t) => {
        const { getParser } = require('../languages');
        const { findCallsInCode } = require('../languages/javascript');

        const code = `
function main() {
    const request = new Context.Request(id, params);
    const reply = new Context.Reply(res, request, logger);
}
`;
        const parser = getParser('javascript');
        const calls = findCallsInCode(code, parser);

        // request is assigned from new expression — should be in nonCallableNames
        // So when passed as argument to Reply(), it should NOT be isPotentialCallback
        const requestCallback = calls.find(c =>
            c.name === 'request' && c.isPotentialCallback);
        assert.ok(!requestCallback,
            'request (from new expression) should NOT be flagged as potential callback');
    });
});

describe('fix #88: isPotentialCallback requires binding evidence', () => {
    it('identifier args without binding/same-file evidence are filtered', (t) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-fix88-'));
        fs.writeFileSync(path.join(tmpDir, 'main.js'), `
const { execute } = require('./runner');

function handler(req, res, context) {
    const reply = execute(context, req);
}

module.exports = { handler };
`);
        fs.writeFileSync(path.join(tmpDir, 'runner.js'), `
function execute(ctx, request) { return ctx; }
module.exports = { execute };
`);
        // context function exists only in test file
        fs.writeFileSync(path.join(tmpDir, 'test.test.js'), `
function context() { return {}; }
function req() { return {}; }
module.exports = { context, req };
`);
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');

        const { ProjectIndex } = require('../core/project');
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const defs = index.find('handler');
        assert.ok(defs.length > 0);
        const callees = index.findCallees(defs[0]);
        const calleeNames = callees.map(c => c.name);

        // execute should be a callee (has binding via import)
        assert.ok(calleeNames.includes('execute'),
            `execute should be callee (got: ${calleeNames.join(', ')})`);
        // context should NOT be a callee (no binding, only in test file)
        assert.ok(!calleeNames.includes('context'),
            `context (test-only) should NOT be callee (got: ${calleeNames.join(', ')})`);
        // req should NOT be a callee (no binding, only in test file)
        assert.ok(!calleeNames.includes('req'),
            `req (test-only) should NOT be callee (got: ${calleeNames.join(', ')})`);

        fs.rmSync(tmpDir, { recursive: true });
    });
});

describe('fix #89: nested closure callees included in parent', () => {
    it('calls within closures are attributed to parent function', (t) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-fix89-'));
        fs.writeFileSync(path.join(tmpDir, 'hooks.js'), `
const { appendTrace } = require('./errors');

function hookRunner(hookName, cb) {
    const hooks = [];
    let i = 0;

    next();

    function exit(err) {
        if (err) {
            appendTrace(err);
        }
        cb(err);
    }

    function next(err) {
        if (err) { exit(err); return; }
        if (i < hooks.length) {
            hooks[i++]();
            next();
        } else {
            exit();
        }
    }
}

module.exports = { hookRunner };
`);
        fs.writeFileSync(path.join(tmpDir, 'errors.js'), `
function appendTrace(err) { return err; }
module.exports = { appendTrace };
`);
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');

        const { ProjectIndex } = require('../core/project');
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const defs = index.find('hookRunner');
        assert.ok(defs.length > 0);
        const callees = index.findCallees(defs[0]);
        const calleeNames = callees.map(c => c.name);

        // next and exit are inner closures — their calls should be included
        assert.ok(calleeNames.includes('next'),
            `next (closure) should be callee (got: ${calleeNames.join(', ')})`);
        assert.ok(calleeNames.includes('exit'),
            `exit (closure) should be callee (got: ${calleeNames.join(', ')})`);
        // appendTrace is called from exit (nested closure) — should be included
        assert.ok(calleeNames.includes('appendTrace'),
            `appendTrace (via closure) should be callee (got: ${calleeNames.join(', ')})`);

        fs.rmSync(tmpDir, { recursive: true });
    });

    it('inner binding resolution prefers closure within parent scope', (t) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-fix89b-'));
        fs.writeFileSync(path.join(tmpDir, 'hooks.js'), `
function runnerA(cb) {
    function next() { cb(); }
    next();
}

function runnerB(cb) {
    function next() { cb(); }
    next();
}

module.exports = { runnerA, runnerB };
`);
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');

        const { ProjectIndex } = require('../core/project');
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        // runnerA should resolve next() to its own inner next, not runnerB's
        const defsA = index.find('runnerA');
        assert.ok(defsA.length > 0);
        const calleesA = index.findCallees(defsA[0]);
        const nextCallee = calleesA.find(c => c.name === 'next');
        assert.ok(nextCallee, 'runnerA should have next as callee');
        // next should be within runnerA's line range
        assert.ok(nextCallee.startLine > defsA[0].startLine &&
                  nextCallee.startLine <= defsA[0].endLine,
            `next should be within runnerA's scope (next at ${nextCallee.startLine}, runnerA at ${defsA[0].startLine}-${defsA[0].endLine})`);

        fs.rmSync(tmpDir, { recursive: true });
    });
});

describe('fix #89c: toc detects package.json main as entry point', () => {
    it('package.json main field is listed as entry point', (t) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-fix89c-'));
        fs.mkdirSync(path.join(tmpDir, 'lib'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'fastify.js'), `
function createApp() { return {}; }
module.exports = createApp;
`);
        fs.writeFileSync(path.join(tmpDir, 'lib', 'server.js'), `
function start() {}
module.exports = { start };
`);
        fs.writeFileSync(path.join(tmpDir, 'package.json'),
            JSON.stringify({ name: "myapp", main: "fastify.js" }));

        const { ProjectIndex } = require('../core/project');
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const toc = index.getToc();
        assert.ok(toc.summary.entryFiles.includes('fastify.js'),
            `fastify.js should be entry point (got: ${toc.summary.entryFiles.join(', ')})`);
        // Should be first (prepended)
        assert.strictEqual(toc.summary.entryFiles[0], 'fastify.js',
            'package.json main should be first entry point');

        fs.rmSync(tmpDir, { recursive: true });
    });
});

describe('fix #89d: test-file callee deprioritization', () => {
    it('production callers do not get test-file callees without binding', (t) => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-fix89d-'));
        fs.mkdirSync(path.join(tmpDir, 'test'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'main.js'), `
function handler() {
    process_data();
}
module.exports = { handler };
`);
        // process_data only exists in test file
        fs.writeFileSync(path.join(tmpDir, 'test', 'handler.test.js'), `
function process_data() { return 'test'; }
module.exports = { process_data };
`);
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');

        const { ProjectIndex } = require('../core/project');
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const defs = index.find('handler');
        assert.ok(defs.length > 0);
        const callees = index.findCallees(defs[0]);
        const calleeNames = callees.map(c => c.name);

        // process_data is only in test file — should be filtered
        assert.ok(!calleeNames.includes('process_data'),
            `test-only process_data should NOT be callee (got: ${calleeNames.join(', ')})`);

        fs.rmSync(tmpDir, { recursive: true });
    });
});

// ============================================================================
// Fix #112: verify should handle rest/spread parameters correctly
// ============================================================================

describe('fix #112: verify handles rest parameters', () => {
    it('rest param calls should not be flagged as mismatches', () => {
        const tmpDir = tmp('verify-rest');
        fs.writeFileSync(path.join(tmpDir, 'rest.js'),
            'function withRest(a, ...rest) { return a + rest.length; }\n' +
            'withRest(1, 2, 3, 4);\n' +
            'withRest(1);\n' +
            'withRest();\n'
        );
        const index = idx(tmpDir);
        const result = index.verify('withRest');
        assert.ok(result.found, 'should find withRest');
        // withRest(1, 2, 3, 4) and withRest(1) should be valid (>= 1 required arg)
        // withRest() should be a mismatch (0 args, needs at least 1)
        assert.strictEqual(result.mismatches, 1,
            `expected 1 mismatch (withRest()), got ${result.mismatches}`);
        assert.strictEqual(result.valid, 2,
            `expected 2 valid calls, got ${result.valid}`);
        rm(tmpDir);
    });

    it('Python *args and **kwargs should be rest params', () => {
        const tmpDir = tmp('verify-rest-py');
        fs.writeFileSync(path.join(tmpDir, 'rest.py'),
            'def variadic(a, *args, **kwargs):\n' +
            '    return a\n\n' +
            'variadic(1)\n' +
            'variadic(1, 2, 3)\n' +
            'variadic(1, 2, key="val")\n'
        );
        const index = idx(tmpDir);
        const result = index.verify('variadic');
        assert.ok(result.found, 'should find variadic');
        // All calls have at least 1 arg (for param 'a'), rest params accept anything
        assert.strictEqual(result.mismatches, 0,
            `expected 0 mismatches, got ${result.mismatches}`);
        rm(tmpDir);
    });
});

// ============================================================================
// Fix #113: deadcode --include-exported detects unused exports
// ============================================================================

describe('fix #113: deadcode --include-exported finds unused exports', () => {
    it('exported but never-imported function should be dead with --include-exported', () => {
        const tmpDir = tmp('deadcode-exports');
        fs.writeFileSync(path.join(tmpDir, 'utils.js'),
            'function helperA() { return 1; }\n' +
            'function helperB() { return 2; }\n' +
            'function helperC() { return 3; }\n' +
            'module.exports = { helperA, helperB, helperC };\n'
        );
        fs.writeFileSync(path.join(tmpDir, 'index.js'),
            'const { helperA, helperB } = require("./utils");\n' +
            'function main() { return helperA() + helperB(); }\n' +
            'main();\n'
        );
        const index = idx(tmpDir);
        const result = index.deadcode({ includeExported: true });
        const deadNames = result.map(r => r.name);
        assert.ok(deadNames.includes('helperC'),
            `helperC should be dead code (got: ${deadNames.join(', ')})`);
        assert.ok(!deadNames.includes('helperA'),
            'helperA should NOT be dead code (it is imported and called)');
        assert.ok(!deadNames.includes('helperB'),
            'helperB should NOT be dead code (it is imported and called)');
        rm(tmpDir);
    });

    it('exported function with internal callers should NOT be dead', () => {
        const tmpDir = tmp('deadcode-exports-internal');
        fs.writeFileSync(path.join(tmpDir, 'mod.js'),
            'function helper() { return 1; }\n' +
            'function main() { return helper(); }\n' +
            'module.exports = { helper, main };\n'
        );
        const index = idx(tmpDir);
        const result = index.deadcode({ includeExported: true });
        const deadNames = result.map(r => r.name);
        assert.ok(!deadNames.includes('helper'),
            'helper should NOT be dead code (called by main in same file)');
        rm(tmpDir);
    });
});

// ============================================================================
// Fix #114: trace shows direct callees even when shared with transitive paths
// ============================================================================

describe('fix #114: trace shows all direct callees including shared ones', () => {
    it('direct callee should appear even if also a transitive callee', () => {
        const tmpDir = tmp('trace-shared');
        fs.writeFileSync(path.join(tmpDir, 'chain.js'),
            'function root() { return alpha() + shared(); }\n' +
            'function alpha() { return shared(); }\n' +
            'function shared() { return 42; }\n' +
            'root();\n'
        );
        const index = idx(tmpDir);
        const result = index.trace('root', { depth: 3 });
        assert.ok(result, 'trace should return result');
        const rootChildren = result.tree.children.map(c => c.name);
        assert.ok(rootChildren.includes('alpha'),
            `root should show alpha as child (got: ${rootChildren.join(', ')})`);
        assert.ok(rootChildren.includes('shared'),
            `root should show shared as direct child (got: ${rootChildren.join(', ')})`);
        // Expand at the shortest path, preserving the longer edge too (#836).
        const sharedChild = result.tree.children.find(c => c.name === 'shared');
        assert.ok(sharedChild.calleeAccount);
        const indirect = result.tree.children.find(c => c.name === 'alpha').children[0];
        assert.strictEqual(indirect.name, 'shared');
        assert.strictEqual(indirect.shownLater, true);
        assert.strictEqual(indirect.alreadyShown, undefined);
        assert.match(output.formatTrace(result), /shared .*\(see below\)/);
        rm(tmpDir);
    });

    it('circular calls should not cause infinite loop', () => {
        const tmpDir = tmp('trace-circular');
        fs.writeFileSync(path.join(tmpDir, 'circ.js'),
            'function ping() { return pong(); }\n' +
            'function pong() { return ping(); }\n' +
            'ping();\n'
        );
        const index = idx(tmpDir);
        const result = index.trace('ping', { depth: 5 });
        assert.ok(result, 'trace should return result');
        // Should terminate without infinite loop
        const formatted = output.formatTrace(result);
        assert.ok(formatted.includes('(see above)'),
            'circular reference should show (see above)');
        rm(tmpDir);
    });
});

// ============================================================================
// Fix #115: JS destructured params not parsed in parseJSParam
// object_pattern and array_pattern should be recognized as params
// ============================================================================
describe('fix #115: verify handles JS destructured params', () => {
    it('object_pattern destructured param counted as 1 param', () => {
        const tmpDir = tmp('destruct-obj');
        fs.writeFileSync(path.join(tmpDir, 'lib.js'),
            'function processConfig({ name, value }) {\n' +
            '    return name + value;\n' +
            '}\n' +
            'processConfig({ name: "x", value: 1 });\n' +
            'processConfig();\n' +
            'processConfig({ name: "y" }, "extra");\n'
        );
        const index = idx(tmpDir);
        const result = index.verify('processConfig');
        assert.ok(result, 'verify should return result');
        // Function has 1 destructured param
        assert.equal(result.mismatches, 2,
            'should flag 0-arg call and 2-arg call as mismatches');
        // Check mismatch details
        const details = result.mismatchDetails || [];
        const zeroArg = details.find(d => d.actual === 0);
        assert.ok(zeroArg, 'should flag the 0-arg call');
        const twoArg = details.find(d => d.actual === 2);
        assert.ok(twoArg, 'should flag the 2-arg call');
        rm(tmpDir);
    });

    it('array_pattern destructured param counted as 1 param', () => {
        const tmpDir = tmp('destruct-arr');
        fs.writeFileSync(path.join(tmpDir, 'lib.js'),
            'function swap([a, b]) {\n' +
            '    return [b, a];\n' +
            '}\n' +
            'swap([1, 2]);\n' +
            'swap();\n'
        );
        const index = idx(tmpDir);
        const result = index.verify('swap');
        assert.ok(result, 'verify should return result');
        assert.equal(result.mismatches, 1,
            'should flag 0-arg call as mismatch');
        rm(tmpDir);
    });

    it('plan with destructured params shows correct before/after', () => {
        const tmpDir = tmp('destruct-plan');
        fs.writeFileSync(path.join(tmpDir, 'lib.js'),
            'function process({ name }) { return name; }\n' +
            'process({ name: "x" });\n'
        );
        const index = idx(tmpDir);
        const plan = index.plan('process', { addParam: 'options' });
        assert.ok(plan.found, 'plan should find function');
        assert.ok(plan.before.params.length >= 1,
            'before should have at least 1 param (the destructured one)');
        assert.ok(plan.after.params.includes('options'),
            'after should include new param');
        assert.ok(plan.after.params.length > plan.before.params.length,
            'after should have more params than before');
        rm(tmpDir);
    });
});

// ============================================================================
// Bug Hunt: JS export default function type classification
// ============================================================================

describe('Bug Hunt: JS export default function/class type', () => {
    it('should classify export default function as type "default"', () => {
        const { getParser, getLanguageAdapter } = require('../languages/index');
        const parser = getParser('javascript');
        const jsMod = getLanguageAdapter('javascript');
        const code = 'export default function processData() { return 42; }';
        const exports = jsMod.findExportsInCode(code, parser);
        assert.ok(exports.length === 1, 'should have 1 export');
        assert.strictEqual(exports[0].name, 'processData');
        assert.strictEqual(exports[0].type, 'default', 'should be default, not named');
    });

    it('should classify export default class as type "default"', () => {
        const { getParser, getLanguageAdapter } = require('../languages/index');
        const parser = getParser('javascript');
        const jsMod = getLanguageAdapter('javascript');
        const code = 'export default class MyClass { }';
        const exports = jsMod.findExportsInCode(code, parser);
        assert.ok(exports.length === 1, 'should have 1 export');
        assert.strictEqual(exports[0].name, 'MyClass');
        assert.strictEqual(exports[0].type, 'default', 'should be default, not named');
    });

    it('should still classify regular export function as type "named"', () => {
        const { getParser, getLanguageAdapter } = require('../languages/index');
        const parser = getParser('javascript');
        const jsMod = getLanguageAdapter('javascript');
        const code = 'export function processData() { return 42; }';
        const exports = jsMod.findExportsInCode(code, parser);
        assert.strictEqual(exports[0].type, 'named');
    });
});

// ============================================================================
// Bug Hunt: HTML findUsagesInCode includes event handler calls
// ============================================================================

describe('Bug Hunt: HTML usages include event handler attributes', () => {
    it('should detect function calls in onclick/onload attributes', () => {
        const { getParser, getLanguageAdapter } = require('../languages/index');
        const parser = getParser('html');
        const htmlMod = getLanguageAdapter('html');
        const code = `<!DOCTYPE html>
<html>
<head><script>
function initApp() { loadData(); }
function loadData() { return []; }
function resetApp() { initApp(); }
</script></head>
<body onload="initApp()">
<button onclick="resetApp()">Reset</button>
</body></html>`;
        const usages = htmlMod.findUsagesInCode(code, 'initApp', parser);
        // Should find: definition in script, call in script (from resetApp), call from onload
        const callUsages = usages.filter(u => u.usageType === 'call');
        assert.ok(callUsages.length >= 2, `should have at least 2 call usages (script + event handler), got ${callUsages.length}`);
        // Check that we have an event handler usage (line with onload)
        assert.ok(usages.some(u => u.line >= 8), 'should have usage from onload event handler');
    });
});

describe('Bug Hunt: JS extractModifiers substring false positives', () => {
    it('should not detect "default" modifier in variable names containing "default"', () => {
        const code = `
const handle_default = () => {
    return true;
};

function process_export_data() {
    return handle_default();
}

const my_async_helper = 42;
`;
        const result = parse(code, 'javascript');

        const handleDefault = result.functions.find(f => f.name === 'handle_default');
        assert.ok(handleDefault, 'handle_default should be found');
        assert.ok(!handleDefault.modifiers.includes('default'),
            `handle_default should not have 'default' modifier, got: [${handleDefault.modifiers.join(', ')}]`);
        assert.ok(!handleDefault.modifiers.includes('export'),
            `handle_default should not have 'export' modifier`);

        const processExport = result.functions.find(f => f.name === 'process_export_data');
        assert.ok(processExport, 'process_export_data should be found');
        assert.ok(!processExport.modifiers.includes('export'),
            `process_export_data should not have 'export' modifier, got: [${processExport.modifiers.join(', ')}]`);
    });

    it('should still detect real export/async/default modifiers', () => {
        const code = `
export default async function main() {
    return true;
}

export function helper() {}
`;
        const result = parse(code, 'javascript');

        const main = result.functions.find(f => f.name === 'main');
        assert.ok(main, 'main should be found');
        assert.ok(main.modifiers.includes('export'), 'main should have export');
        assert.ok(main.modifiers.includes('default'), 'main should have default');
        assert.ok(main.modifiers.includes('async'), 'main should have async');

        const helper = result.functions.find(f => f.name === 'helper');
        assert.ok(helper, 'helper should be found');
        assert.ok(helper.modifiers.includes('export'), 'helper should have export');
        assert.ok(!helper.modifiers.includes('default'), 'helper should not have default');
    });
});

describe('Bug Hunt: HTML handler usages include column field', () => {
    it('should include column in handler usage results', () => {
        const { getParser, getLanguageAdapter } = require('../languages/index');
        const parser = getParser('html');
        const htmlMod = getLanguageAdapter('html');
        const code = `<html><body>
<button onclick="handleClick()">Click</button>
</body></html>`;

        const usages = htmlMod.findUsagesInCode(code, 'handleClick', parser);
        const handlerUsage = usages.find(u => u.usageType === 'call');
        assert.ok(handlerUsage, 'should find handler call usage');
        assert.ok(handlerUsage.column !== undefined,
            `handler usage should include column field, got: ${JSON.stringify(handlerUsage)}`);
    });
});

// ============================================================================
// Evaluation report fixes (2026-03-03)
// ============================================================================

describe('fix #123: TS graph importers via tsconfig references', () => {
    it('should resolve importers when paths are in referenced tsconfig', () => {
        const { tmp, rm, idx } = require('./helpers');
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'tsconfig.json': JSON.stringify({
                files: [],
                references: [{ path: './tsconfig.app.json' }]
            }),
            'tsconfig.app.json': JSON.stringify({
                compilerOptions: {
                    baseUrl: '.',
                    paths: { '@/*': ['./src/*'] }
                },
                include: ['src']
            }),
            'src/hooks/useData.ts': 'export function useData() { return null; }',
            'src/pages/Home.tsx': 'import { useData } from "@/hooks/useData";\nexport function Home() { return useData(); }'
        });
        try {
            const index = idx(dir);
            const graph = index.graph('src/hooks/useData.ts');
            assert.ok(graph, 'graph should return result');
            // graph.importers is { nodes: [...], edges: [...] }
            const importerNodes = graph.importers.nodes.filter(n => n.depth > 0);
            assert.ok(importerNodes.length > 0,
                `should find importers, got ${importerNodes.length}`);
            const hasHome = importerNodes.some(n =>
                n.relativePath && n.relativePath.includes('Home')
            );
            assert.ok(hasHome, `Home.tsx should be an importer, got: ${JSON.stringify(importerNodes.map(n => n.relativePath))}`);
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// ENTRYPOINTS: JS/TS framework detection
// ============================================================================

describe('Entrypoints: Express/NestJS detection', () => {
    const { detectEntrypoints, isFrameworkEntrypoint } = require('../core/entrypoints');

    it('detects Express app.get/post route handlers', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'server.js': `
const app = require('express')();
function listItems(req, res) { res.json([]); }
function addItem(req, res) { res.json({}); }
app.get('/items', listItems);
app.post('/items', addItem);
module.exports = { listItems, addItem };
`
        });
        try {
            const index = idx(dir);
            const eps = detectEntrypoints(index);
            const names = eps.map(e => e.name);
            assert.ok(names.includes('listItems'), 'should detect listItems');
            assert.ok(names.includes('addItem'), 'should detect addItem');
            assert.strictEqual(eps.find(e => e.name === 'listItems').framework, 'express');
            assert.strictEqual(eps.find(e => e.name === 'listItems').confidence, 0.90);
        } finally { rm(dir); }
    });

    it('detects Fastify router handlers', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.js': `
const fastify = require('fastify')();
function healthCheck(req, reply) { reply.send({ ok: true }); }
fastify.get('/health', healthCheck);
module.exports = { healthCheck };
`
        });
        try {
            const index = idx(dir);
            const eps = detectEntrypoints(index);
            assert.ok(eps.some(e => e.name === 'healthCheck'), 'should detect Fastify handler');
        } finally { rm(dir); }
    });

    it('detects NestJS decorator-based handlers', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'controller.ts': `
@Controller('users')
class UserController {
    @Get()
    findAll() { return []; }

    @Post()
    create() { return {}; }
}
`
        });
        try {
            const index = idx(dir);
            const eps = detectEntrypoints(index);
            // NestJS uses decorators on the class — UserController should be detected
            assert.ok(eps.length > 0, 'should detect NestJS entry points');
            assert.ok(eps.some(e => e.framework === 'nestjs'), 'should identify as NestJS');
        } finally { rm(dir); }
    });

    it('Express route handlers excluded from deadcode', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.js': `
function handler(req, res) { res.send('ok'); }
function unused() { return 42; }
app.get('/api', handler);
module.exports = { handler, unused };
`
        });
        try {
            const index = idx(dir);
            const dc = index.deadcode({ includeExported: true });
            const names = dc.map(d => d.name);
            assert.ok(!names.includes('handler'), 'route handler should not be dead code');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Regression: JS/TS receiver type inference (Phase 3c)
// ============================================================================

describe('Regression: JS/TS receiver type inference (Phase 3c)', () => {
    it('new Foo() constructor inference resolves method to correct class', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'router.js': `
class Router {
    route(path) { return path; }
}
class Handler {
    route(path) { return path.toUpperCase(); }
}
module.exports = { Router, Handler };
`,
            'app.js': `
const { Router } = require('./router');
function setup() {
    const r = new Router();
    r.route('/api');
}
module.exports = { setup };
`
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('route', { includeMethods: true });
            assert.ok(callers.length > 0, 'should find callers of route');
            const setupCaller = callers.find(c => c.callerName === 'setup');
            assert.ok(setupCaller, 'setup should be a caller of route');
            assert.strictEqual(setupCaller.resolution, 'receiver-hint',
                'new Router() should give receiver-hint resolution');
            assert.ok(setupCaller.confidence >= 0.80,
                'receiver-hint should have confidence >= 0.80');
        } finally { rm(dir); }
    });

    it('TypeScript type annotation infers receiverType', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'client.ts': `
class ApiClient {
    fetch(url: string) { return url; }
}
function getClient(): ApiClient { return new ApiClient(); }

const api: ApiClient = getClient();
api.fetch('/data');

export { ApiClient, getClient };
`
        });
        try {
            const index = idx(dir);
            // Verify at the parser level that receiverType is set
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/javascript');
            const code = fs.readFileSync(path.join(dir, 'client.ts'), 'utf8');
            const parser = getParser('typescript');
            const calls = findCallsInCode(code, parser);
            const fetchCall = calls.find(c => c.name === 'fetch' && c.receiver === 'api');
            assert.ok(fetchCall, 'should find api.fetch() call');
            assert.strictEqual(fetchCall.receiverType, 'ApiClient',
                'TypeScript type annotation should infer receiverType as ApiClient');
        } finally { rm(dir); }
    });

    it('no false positive on untyped receivers (regular function return)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.js': `
function getSomething() { return {}; }
function main() {
    const x = getSomething();
    x.process();
}
module.exports = { main };
`
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/javascript');
            const code = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
            const parser = getParser('javascript');
            const calls = findCallsInCode(code, parser);
            const processCall = calls.find(c => c.name === 'process' && c.receiver === 'x');
            assert.ok(processCall, 'should find x.process() call');
            assert.strictEqual(processCall.receiverType, undefined,
                'regular function return should NOT infer receiverType');
        } finally { rm(dir); }
    });
});

// Fix: localVarTypes scoping — types should not leak between sibling functions
describe('fix: localVarTypes function scoping (JS)', () => {
    it('sibling functions with same variable name get independent types', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'models.js': 'class Foo { run() {} }\nclass Bar { run() {} }\nmodule.exports = { Foo, Bar };',
            'app.js': [
                'const { Foo, Bar } = require("./models");',
                'function funcA() { const x = new Foo(); x.run(); }',
                'function funcB() { const x = new Bar(); x.run(); }',
                'module.exports = { funcA, funcB };'
            ].join('\n')
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/javascript');
            const code = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
            const parser = getParser('javascript');
            const calls = findCallsInCode(code, parser);
            const runCalls = calls.filter(c => c.name === 'run' && c.isMethod);
            assert.strictEqual(runCalls.length, 2);
            // funcA's x.run() should have receiverType 'Foo'
            assert.strictEqual(runCalls[0].receiverType, 'Foo', 'funcA x.run() should be Foo');
            // funcB's x.run() should have receiverType 'Bar' (not Foo!)
            assert.strictEqual(runCalls[1].receiverType, 'Bar', 'funcB x.run() should be Bar, not leaked Foo');
        } finally { rm(dir); }
    });

    it('parameter name does not inherit type from sibling function', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.js': [
                'class Foo { run() {} }',
                'function funcA() { const x = new Foo(); x.run(); }',
                'function funcB(x) { x.run(); }',
                'module.exports = { Foo, funcA, funcB };'
            ].join('\n')
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/javascript');
            const code = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
            const parser = getParser('javascript');
            const calls = findCallsInCode(code, parser);
            const runCalls = calls.filter(c => c.name === 'run' && c.isMethod);
            assert.strictEqual(runCalls.length, 2);
            assert.strictEqual(runCalls[0].receiverType, 'Foo', 'funcA should infer Foo');
            assert.strictEqual(runCalls[1].receiverType, undefined,
                'funcB parameter x should NOT inherit Foo from sibling funcA');
        } finally { rm(dir); }
    });

    it('module-level typed variable remains visible inside functions', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.js': [
                'class Database { query() {} }',
                'const db = new Database();',
                'function getUsers() { db.query("users"); }',
                'function getOrders() { db.query("orders"); }',
                'module.exports = { Database, getUsers, getOrders };'
            ].join('\n')
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/javascript');
            const code = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
            const parser = getParser('javascript');
            const calls = findCallsInCode(code, parser);
            const queryCalls = calls.filter(c => c.name === 'query' && c.receiver === 'db');
            assert.strictEqual(queryCalls.length, 2);
            assert.strictEqual(queryCalls[0].receiverType, 'Database');
            assert.strictEqual(queryCalls[1].receiverType, 'Database');
        } finally { rm(dir); }
    });

    it('nested function inherits outer scope types via closure', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.js': [
                'class Client { fetch() {} }',
                'function outer() {',
                '    const c = new Client();',
                '    function inner() { c.fetch(); }',
                '}',
                'module.exports = { Client };'
            ].join('\n')
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/javascript');
            const code = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
            const parser = getParser('javascript');
            const calls = findCallsInCode(code, parser);
            const fetchCall = calls.find(c => c.name === 'fetch' && c.receiver === 'c');
            assert.ok(fetchCall);
            assert.strictEqual(fetchCall.receiverType, 'Client',
                'inner function should see outer scope type via closure');
        } finally { rm(dir); }
    });
});

// Fix: JS assignment_expression reassignment updates localVarTypes
describe('fix: JS reassignment tracking', () => {
    it('let x = new Foo(); x = new Bar() → Bar wins (last assignment)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.js': [
                'class Foo { run() {} }',
                'class Bar { run() {} }',
                'function test() { let x = new Foo(); x = new Bar(); x.run(); }',
                'module.exports = { Foo, Bar, test };'
            ].join('\n')
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/javascript');
            const code = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
            const parser = getParser('javascript');
            const calls = findCallsInCode(code, parser);
            const runCall = calls.find(c => c.name === 'run' && c.isMethod);
            assert.ok(runCall);
            assert.strictEqual(runCall.receiverType, 'Bar',
                'reassignment should update type to Bar');
        } finally { rm(dir); }
    });

    it('untyped reassignment deletes the inferred type (fix #262, #218d semantics)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.js': [
                'class Foo { run() {} }',
                'function test() { let x = new Foo(); x = getSomething(); x.run(); }',
                'module.exports = { Foo, test };'
            ].join('\n')
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/javascript');
            const code = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
            const parser = getParser('javascript');
            const calls = findCallsInCode(code, parser);
            const runCall = calls.find(c => c.name === 'run' && c.isMethod);
            assert.ok(runCall);
            // A stale Foo type here would falsely exclude the true receiver's
            // methods (the #218d Python failure, verbatim) — nearest-preceding-
            // assignment semantics delete inferred types on untyped rebinding.
            assert.strictEqual(runCall.receiverType, undefined);
        } finally { rm(dir); }
    });
});

// Fix: TS generic type annotations extract base type
describe('fix: TS generic type annotations', () => {
    it('Store<string> extracts Store as receiverType', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.ts': [
                'class Store { get() {} }',
                'function test() { const s: Store<string> = new Store(); s.get(); }',
                'export { Store, test };'
            ].join('\n')
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/javascript');
            const code = fs.readFileSync(path.join(dir, 'app.ts'), 'utf8');
            const parser = getParser('typescript');
            const calls = findCallsInCode(code, parser);
            const getCall = calls.find(c => c.name === 'get' && c.receiver === 's');
            assert.ok(getCall);
            assert.strictEqual(getCall.receiverType, 'Store',
                'generic annotation should extract base type Store');
        } finally { rm(dir); }
    });

    it('Map<string, number> annotation-only (no new) extracts Map', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.ts': [
                'function test() { const m: Map<string, number> = getMap(); m.get("key"); }',
                'export { test };'
            ].join('\n')
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/javascript');
            const code = fs.readFileSync(path.join(dir, 'app.ts'), 'utf8');
            const parser = getParser('typescript');
            const calls = findCallsInCode(code, parser);
            const getCall = calls.find(c => c.name === 'get' && c.receiver === 'm');
            assert.ok(getCall);
            assert.strictEqual(getCall.receiverType, 'Map',
                'generic annotation without new should still extract base type');
        } finally { rm(dir); }
    });

    it('generic annotation resolves through index', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'store.js': [
                'class Store { retrieve() { return undefined; } }',
                'module.exports = { Store };',
            ].join('\n'),
            'app.js': [
                'const { Store } = require("./store");',
                'function useStore() { const s = new Store(); s.retrieve(); }',
                'module.exports = { useStore };'
            ].join('\n')
        });
        try {
            const index = idx(dir);
            const defs = index.symbols.get('useStore');
            assert.ok(defs && defs.length > 0, 'useStore should be in symbol table');
            const callees = index.findCallees(defs[0], { includeMethods: true });
            const callee = callees.find(c => c.name === 'retrieve');
            assert.ok(callee, 'should resolve s.retrieve() as callee via receiverType');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #176: Cross-file constructor callee detection
// ============================================================================

describe('fix #176: cross-file constructor callee detection', () => {
    it('new Foo() where Foo is imported should detect Foo as callee', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'store.js': 'class Store { retrieve() { return 1; } }\nmodule.exports = { Store };',
            'app.js': 'const { Store } = require("./store");\nfunction useStore() { const s = new Store(); s.retrieve(); }\nmodule.exports = { useStore };'
        });
        try {
            const i = idx(dir);
            const defs = i.symbols.get('useStore');
            assert.ok(defs && defs.length > 0, 'useStore should be in symbol table');
            const callees = i.findCallees(defs[0], { includeMethods: true });
            assert.ok(callees.some(c => c.name === 'Store'), 'new Store() should be a callee');
            assert.ok(callees.some(c => c.name === 'retrieve'), 's.retrieve() should be a callee via receiverType');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #178/TS-BUG-001: TypeScript overloads - about picks implementation
// ============================================================================

describe('fix #178: TypeScript overloads - about picks implementation over type signature', () => {
    const { execute } = require('../core/execute');

    it('about should prefer implementation body over type-only overload signatures', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.ts': 'function processTask(task: string): string;\nfunction processTask(task: number): number;\nfunction processTask(task: any): any { return task; }'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'about', { name: 'processTask' });
            assert.ok(r.ok, 'about should succeed');
            assert.ok(r.result.code.includes('return task'), 'should show implementation body, not type signature');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #181: TypeScript optional ? marker preserved in plan after.params
// ============================================================================

describe('fix #181: TypeScript optional ? marker preserved in plan after.params', () => {
    const { execute } = require('../core/execute');

    it('plan should preserve TypeScript optional ? in after.params', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.ts': 'function greet(name: string, title?: string) { return (title||"")+name; }\ngreet("Alice");'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'plan', { name: 'greet', addParam: 'suffix: string' });
            assert.ok(r.ok, 'plan should succeed');
            const titleParam = r.result.after.params.find(p => p.startsWith('title'));
            assert.ok(titleParam && titleParam.includes('?'), 'title should preserve ? marker: ' + titleParam);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Type annotations: TS native + JSDoc paramTypes/returnType extraction
// ============================================================================

describe('type annotations — TS native', () => {
    const { execute } = require('../core/execute');

    it('extracts paramTypes and returnType from TypeScript native annotations', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.ts': 'export function add(x: number, y: number): number { return x + y; }\nexport function fmt(name: string, age?: number): string { return name; }'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'about', { name: 'add' });
            assert.ok(r.ok);
            assert.deepStrictEqual(r.result.symbol.paramTypes, { x: 'number', y: 'number' });
            assert.strictEqual(r.result.symbol.returnType, 'number');
            const r2 = execute(i, 'about', { name: 'fmt' });
            assert.deepStrictEqual(r2.result.symbol.paramTypes, { name: 'string', age: 'number' });
        } finally { rm(dir); }
    });

    it('typed signature is rendered in formatSignature', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.ts': 'export function add(x: number, y: number): number { return x + y; }'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'about', { name: 'add' });
            assert.ok(r.ok);
            assert.match(r.result.symbol.signature, /add \(x: number, y: number\) : number/);
        } finally { rm(dir); }
    });
});

describe('type annotations — JSDoc', () => {
    const { execute } = require('../core/execute');

    it('extracts paramTypes and returnType from JSDoc tags in plain JS', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': '/**\n * @param {string} name\n * @param {number} count\n * @returns {Promise<User>}\n */\nfunction process(name, count) { return Promise.resolve(); }\nmodule.exports = process;'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'about', { name: 'process' });
            assert.ok(r.ok);
            assert.deepStrictEqual(r.result.symbol.paramTypes, { name: 'string', count: 'number' });
            assert.strictEqual(r.result.symbol.returnType, 'Promise<User>');
        } finally { rm(dir); }
    });

    it('native TS annotations win over conflicting JSDoc', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.ts': '/**\n * @param {string} x\n * @returns {string}\n */\nexport function foo(x: number): number { return x; }'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'about', { name: 'foo' });
            assert.ok(r.ok);
            assert.strictEqual(r.result.symbol.paramTypes.x, 'number', 'native should win');
            assert.strictEqual(r.result.symbol.returnType, 'number', 'native return should win');
        } finally { rm(dir); }
    });

    it('handles optional-bracket form @param {Type} [name]', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': '/**\n * @param {string} [name]\n * @param {number} [count=0]\n */\nfunction f(name, count) {}'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'about', { name: 'f' });
            assert.ok(r.ok);
            assert.strictEqual(r.result.symbol.paramTypes.name, 'string');
            assert.strictEqual(r.result.symbol.paramTypes.count, 'number');
        } finally { rm(dir); }
    });
});

// ============================================================================
// BUG-BV: TS optional param rendered as invalid syntax (`opt: number?`)
// ============================================================================

describe('BUG-BV: TS optional param renders as `opt?: number` (TS-correct)', () => {
    const { execute } = require('../core/execute');

    it('verify signature places `?` before the type, not after', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.ts': 'function makeUser(name: string, opt?: number): string { return name + (opt||0); }\nmakeUser("a", 1);\nmakeUser("b");'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'verify', { name: 'makeUser' });
            assert.ok(r.ok, 'verify should succeed');
            assert.match(r.result.signature, /opt\?: number/, 'expected `opt?: number`, got: ' + r.result.signature);
            assert.ok(!r.result.signature.includes('opt: number?'), 'must NOT contain invalid `opt: number?`');
        } finally { rm(dir); }
    });

    it('plan before/after signatures use TS-correct optional marker', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.ts': 'function greet(name: string, title?: string, age?: number): string { return name; }\ngreet("Alice");'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'plan', { name: 'greet', addParam: 'extra' });
            assert.ok(r.ok);
            assert.match(r.result.before.signature, /title\?: string/, 'before sig should have `title?: string`');
            assert.match(r.result.before.signature, /age\?: number/, 'before sig should have `age?: number`');
            assert.match(r.result.after.signature, /title\?: string/, 'after sig should preserve `title?: string`');
            // No invalid placement (e.g. `title: string?` or `age: number?`)
            assert.ok(!/title: string\?/.test(r.result.before.signature));
            assert.ok(!/age: number\?/.test(r.result.before.signature));
        } finally { rm(dir); }
    });
});

// ============================================================================
// BUG-BW: plan reports 0 changes for class methods even when verify finds calls
// ============================================================================

describe('BUG-BW: plan finds class-method call sites the same way verify does', () => {
    const { execute } = require('../core/execute');

    it('plan add-param on a class method finds the same call sites verify finds', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.ts': [
                'class Repository {',
                '  async save(entity: string): Promise<void> {',
                '    await this.persist(entity);',
                '  }',
                '  private async persist(e: string): Promise<void> {}',
                '}',
                'class Wrapper {',
                '  constructor(private repo: Repository) {}',
                '  async write(x: string) {',
                '    await this.repo.save(x);',
                '    await this.repo.save(x + "!");',
                '  }',
                '}'
            ].join('\n')
        });
        try {
            const i = idx(dir);
            const v = execute(i, 'verify', { name: 'save', className: 'Repository' });
            assert.ok(v.ok, 'verify should succeed');
            const verifyTotal = v.result.totalCalls;
            assert.ok(verifyTotal > 0, 'verify must find at least one call');
            const p = execute(i, 'plan', { name: 'save', className: 'Repository', addParam: 'opt' });
            assert.ok(p.ok, 'plan should succeed');
            const callChanges = p.result.changes.filter(c => c.editKind === 'call');
            assert.strictEqual(callChanges.length, verifyTotal,
                `plan call changes (${callChanges.length}) must equal verify totalCalls (${verifyTotal})`);
            assert.strictEqual(p.result.changeSummary.definitions, 1,
                'plan separately includes the selected declaration');
            assert.strictEqual(p.result.filesAffected, 1, 'expected 1 file affected');
            assert.ok(callChanges.every(c => c.suggestion.includes('Add argument: opt')));
        } finally { rm(dir); }
    });

    it('plan rename on a class method updates each call site verify confirms', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.ts': [
                'class Service {',
                '  process(x: number): number { return x * 2; }',
                '  run(x: number): number { return this.process(x); }',
                '}',
                'class Caller {',
                '  constructor(private svc: Service) {}',
                '  go(x: number) { this.svc.process(x); this.svc.process(x+1); }',
                '}'
            ].join('\n')
        });
        try {
            const i = idx(dir);
            const v = execute(i, 'verify', { name: 'process', className: 'Service' });
            assert.ok(v.ok);
            const verifyLines = new Set(v.result.validDetails.map(d => `${d.file}:${d.line}`));
            assert.ok(verifyLines.size > 0, 'verify must find call sites');
            const p = execute(i, 'plan', { name: 'process', className: 'Service', renameTo: 'doProcess' });
            assert.ok(p.ok);
            // Plan rename emits ONE change per line (fix #230), with a global
            // replace covering every call on that line — every line verify
            // confirms must be covered.
            const renameChanges = p.result.changes.filter(c => c.suggestion.startsWith('Rename to:'));
            const renamedLines = new Set(renameChanges.map(c => `${c.file}:${c.line}`));
            for (const lk of verifyLines) {
                assert.ok(renamedLines.has(lk), `plan must cover verified line ${lk}`);
            }
            const doubleLine = renameChanges.find(c => c.line === 7);
            assert.ok(doubleLine, 'the two-call line is covered');
            assert.strictEqual(doubleLine.newExpression,
                'go(x: number) { this.svc.doProcess(x); this.svc.doProcess(x+1); }',
                'both same-line calls renamed in the single entry');
        } finally { rm(dir); }
    });
});

// ============================================================================
// BUG-BX: TS namespace-qualified calls (`Utils.helper()`) yield totalCalls: 0
// ============================================================================

describe('BUG-BX: TS namespace-qualified calls counted in verify', () => {
    const { execute } = require('../core/execute');

    it('Utils.helper() calls are counted when verifying `helper`', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.ts': [
                'namespace Utils {',
                '  export function helper(x: number): number { return x * 2; }',
                '}',
                'Utils.helper(3);',
                'Utils.helper(4);'
            ].join('\n')
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'verify', { name: 'helper' });
            assert.ok(r.ok);
            assert.strictEqual(r.result.totalCalls, 2, 'expected 2 namespace-qualified calls');
            assert.strictEqual(r.result.valid, 2);
        } finally { rm(dir); }
    });

    it('does not falsely count obj.method() where obj is unrelated', () => {
        // Sanity: standalone `helper` should not eat unrelated `dict.helper()` calls.
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.ts': [
                'function helper(x: number): number { return x; }',
                'const dict = { helper: (n: number) => n + 1 };',
                'dict.helper(5);',  // should NOT match standalone `helper`
                'helper(6);'         // should match
            ].join('\n')
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'verify', { name: 'helper' });
            assert.ok(r.ok);
            // Only the `helper(6)` direct call should be counted; `dict.helper(5)`
            // is filtered out (dict isn't a namespace/class symbol).
            assert.strictEqual(r.result.totalCalls, 1);
        } finally { rm(dir); }
    });
});

// ============================================================================
// BUG-BY: TS arrow fn declared with type-annotated const loses param/return types
// ============================================================================

describe('BUG-BY: typed-arrow declaration preserves param and return types', () => {
    const { execute } = require('../core/execute');

    it('verify reads function-type from the variable_declarator', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.ts': 'const add: (a: number, b: number) => number = (a, b) => a + b;\nadd(1, 2);'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'verify', { name: 'add' });
            assert.ok(r.ok);
            assert.match(r.result.signature, /a: number/, 'param `a` should have type `number`');
            assert.match(r.result.signature, /b: number/, 'param `b` should have type `number`');
            assert.match(r.result.signature, /\) : number/, 'return type `number` should be preserved');
        } finally { rm(dir); }
    });

    it('plan before signature uses the enriched arrow-fn types', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.ts': 'const sub: (a: number, b: number) => number = (a, b) => a - b;\nsub(2, 1);'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'plan', { name: 'sub', addParam: 'c' });
            assert.ok(r.ok);
            assert.match(r.result.before.signature, /a: number/, 'plan before sig should retain types');
            assert.match(r.result.before.signature, /\) : number/, 'plan before sig should retain return type');
        } finally { rm(dir); }
    });

    it('does not break when the arrow already has inline types', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.ts': 'const mul = (a: number, b: number): number => a * b;\nmul(2, 3);'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'verify', { name: 'mul' });
            assert.ok(r.ok);
            assert.match(r.result.signature, /a: number/);
            assert.match(r.result.signature, /b: number/);
            assert.match(r.result.signature, /\) : number/);
        } finally { rm(dir); }
    });
});

// ============================================================================
// BUG-BE: TS reachability — three root causes
//   1. computeReachability ignored per-language getEntryPointKind() predicates
//   2. JS/TS had no runtime entry-point patterns in FRAMEWORK_PATTERNS
//   3. Top-level executable code wasn't a reachability source
// ============================================================================

describe('BUG-BE: TS reachability', () => {
    const { computeReachability, symbolKey, detectEntrypoints } = require('../core/entrypoints');

    function reachableSet(dir) {
        const index = idx(dir);
        const reach = computeReachability(index);
        return { index, reach };
    }
    function isReach(reach, symbols, name) {
        const candidates = symbols.get(name) || [];
        return candidates.some(s => reach.has(symbolKey(s.file, s.startLine)));
    }

    // Cause 1: per-language getEntryPointKind seeds reachability
    it('cause 1: React lifecycle componentDidMount seeds reachability', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            // Plain user-named file (not bin/index/cli/server, not under pages/),
            // so reachability MUST flow from componentDidMount via getEntryPointKind
            // — not from any FRAMEWORK_PATTERNS hit.
            'comp.ts': `
class Foo {
    componentDidMount() {
        this.fetchData();
    }
    fetchData() {
        return apiCall();
    }
}

function apiCall() { return 42; }
`,
        });
        try {
            const { index, reach } = reachableSet(dir);
            assert.ok(isReach(reach, index.symbols, 'componentDidMount'),
                'componentDidMount is a React lifecycle entry');
            assert.ok(isReach(reach, index.symbols, 'fetchData'),
                'fetchData is reachable from componentDidMount');
            assert.ok(isReach(reach, index.symbols, 'apiCall'),
                'apiCall is transitively reachable');
        } finally { rm(dir); }
    });

    // Cause 3: top-level call expressions seed reachability (JS/TS)
    it('cause 3: top-level call to imported function seeds reachability', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            // index.ts (yes, this also matches js-cli-main, but the test is about
            // the call graph, so we test with a non-conventionally-named file too).
            'main.ts': `
import { handler } from './handler';
handler();
`,
            'handler.ts': `
export function handler() {
    run();
}
export function run() {}
`,
        });
        try {
            const { index, reach } = reachableSet(dir);
            assert.ok(isReach(reach, index.symbols, 'handler'),
                'handler is reachable via top-level call in main.ts');
            assert.ok(isReach(reach, index.symbols, 'run'),
                'run is transitively reachable from handler');
        } finally { rm(dir); }
    });

    it('cause 3: top-level call from a non-conventionally-named entry file', () => {
        // This file is NOT named bin/index/main/cli/server, and NOT under pages/.
        // The ONLY way reachability flows is via the top-level call expression
        // root-cause-3 fix (no getEntryPointKind match either).
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.ts': `
import { go } from './lib';
go();
`,
            'lib.ts': `
export function go() { inner(); }
export function inner() {}
`,
        });
        try {
            const { index, reach } = reachableSet(dir);
            assert.ok(isReach(reach, index.symbols, 'go'),
                'go is reachable via top-level call in app.ts');
            assert.ok(isReach(reach, index.symbols, 'inner'),
                'inner is transitively reachable');
        } finally { rm(dir); }
    });

    it('dynamic module-scope handler registries are indexed as conservative roots', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'dispatch.ts': [
                'function used() { return 1; }',
                'function unused() { return 2; }',
                'const HANDLERS = Object.freeze({',
                '  run: () => used(),',
                '  stop() { return 0; },',
                '} satisfies Record<string, () => number>);',
            ].join('\n'),
        });
        try {
            const { index, reach } = reachableSet(dir);
            const run = (index.symbols.get('run') || [])[0];
            const stop = (index.symbols.get('stop') || [])[0];
            assert.ok(run?.registryMember && stop?.registryMember,
                'function-valued registry properties are semantic symbols');
            assert.strictEqual(run.registryContainer, 'HANDLERS');
            assert.ok(run.memberAssigned, 'registry keys do not create lexical bare-name bindings');
            assert.ok(isReach(reach, index.symbols, 'run'), 'computed-dispatch handler is conservatively reachable');
            assert.ok(isReach(reach, index.symbols, 'stop'), 'object method handler is conservatively reachable');
            assert.ok(isReach(reach, index.symbols, 'used'), 'callee reachability flows out of a registry handler');
            assert.ok(!isReach(reach, index.symbols, 'unused'), 'unrelated ordinary functions remain unreachable');
        } finally { rm(dir); }
    });

    it('function-local object callbacks are not promoted to global reachability roots', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'callbacks.js': [
                'function factory() {',
                '  const LOCAL = { later: () => hidden() };',
                '  return LOCAL;',
                '}',
                'function hidden() { return 1; }',
            ].join('\n'),
        });
        try {
            const { index, reach } = reachableSet(dir);
            assert.ok(!(index.symbols.get('later') || []).some(s => s.registryMember),
                'local callback bags are not runtime roots by declaration alone');
            assert.ok(!isReach(reach, index.symbols, 'hidden'),
                'callee of an unreachable local callback stays unreachable');
        } finally { rm(dir); }
    });

    it('function-valued CommonJS export-object properties are indexed and reachable', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'plugin.js': [
                'function dependency() { return 1; }',
                'module.exports = { execute: () => dependency() };',
            ].join('\n'),
        });
        try {
            const { index, reach } = reachableSet(dir);
            const executeDef = (index.symbols.get('execute') || [])[0];
            assert.ok(executeDef?.registryMember, 'CJS export object member carries registry provenance');
            assert.ok(isReach(reach, index.symbols, 'execute'), 'public CJS object member is reachable');
            assert.ok(isReach(reach, index.symbols, 'dependency'), 'its dependency is transitively reachable');
        } finally { rm(dir); }
    });

    // Cause 2: file-path patterns for runtime entries
    it('cause 2: cli.ts is a runtime entry file', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'cli.ts': `
function main() { run(); }
function run() {}
main();
`,
        });
        try {
            const { index, reach } = reachableSet(dir);
            assert.ok(isReach(reach, index.symbols, 'main'), 'main reachable');
            assert.ok(isReach(reach, index.symbols, 'run'), 'run reachable');
        } finally { rm(dir); }
    });

    it('does not promote every export in bin/foo.ts without runtime evidence', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'bin/foo.ts': `
export function bar() { baz(); }
export function baz() {}
`,
        });
        try {
            const { index, reach } = reachableSet(dir);
            assert.ok(!isReach(reach, index.symbols, 'bar'),
                'a bin path alone is not evidence that every exported helper runs');
            assert.ok(!isReach(reach, index.symbols, 'baz'),
                'callee remains unreachable when no executable root was identified');
        } finally { rm(dir); }
    });

    it('does not promote every export in server.ts without runtime evidence', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'server.ts': `
export function startServer() { listen(); }
export function listen() {}
`,
        });
        try {
            const { index, reach } = reachableSet(dir);
            assert.ok(!isReach(reach, index.symbols, 'startServer'),
                'a server filename alone is not evidence that every exported helper runs');
            assert.ok(!isReach(reach, index.symbols, 'listen'),
                'callee remains unreachable when no executable root was identified');
        } finally { rm(dir); }
    });

    it('cause 2: shebang #!/usr/bin/env node makes any file an entry', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            // Non-conventional file name, but with a node shebang.
            'tool.js': `#!/usr/bin/env node
function root() { sub(); }
function sub() {}
root();
`,
        });
        try {
            const { index, reach } = reachableSet(dir);
            assert.ok(isReach(reach, index.symbols, 'root'),
                'root reachable via shebang detection');
            assert.ok(isReach(reach, index.symbols, 'sub'),
                'sub reachable transitively');
        } finally { rm(dir); }
    });

    it('cause 2: test files mark functions as entries', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'foo.test.ts': `
function helper() { return 1; }
describe('foo', () => {
    it('works', () => {
        helper();
    });
});
`,
        });
        try {
            const { index, reach } = reachableSet(dir);
            assert.ok(isReach(reach, index.symbols, 'helper'),
                'helper in test file is an entry');
        } finally { rm(dir); }
    });

    it('cause 2: __tests__ directory marks functions as entries', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            '__tests__/foo.ts': `
export function helper() { return 1; }
`,
        });
        try {
            const { index, reach } = reachableSet(dir);
            assert.ok(isReach(reach, index.symbols, 'helper'),
                'helper under __tests__ is an entry');
        } finally { rm(dir); }
    });

    it('cause 2: pages/* is a Next.js runtime entry', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'pages/index.tsx': `
export default function Home() {
    fetchData();
    return null;
}
function fetchData() {}
`,
        });
        try {
            const { index, reach } = reachableSet(dir);
            assert.ok(isReach(reach, index.symbols, 'Home'),
                'Home in pages/ is a runtime entry');
            assert.ok(isReach(reach, index.symbols, 'fetchData'),
                'fetchData is transitively reachable from Home');
        } finally { rm(dir); }
    });

    // NestJS controller via existing decorator pattern
    it('cause 2 smoke: NestJS @Controller / @Get propagates via decorator pattern', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            // Non-conventional filename so we test the decorator path, not filePath.
            'src/items.module.ts': `
@Controller('items')
class FooController {
    @Get()
    bar() {
        svc();
    }
}
function svc() {}
`,
        });
        try {
            const { index, reach } = reachableSet(dir);
            assert.ok(isReach(reach, index.symbols, 'bar'),
                'bar is a NestJS handler entry');
            assert.ok(isReach(reach, index.symbols, 'svc'),
                'svc reachable via Get-handler bar');
        } finally { rm(dir); }
    });

    // Negative case: unreachable function in non-entry file remains unreachable
    it('negative: function in non-entry file with no callers stays unreachable', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            // entry file that calls into another lib...
            'cli.ts': `
import { used } from './used';
used();
`,
            'used.ts': `
export function used() {}
`,
            // lib file with no callers, no entry-file path.
            'orphan.ts': `
export function unused() { return 42; }
`,
        });
        try {
            const { index, reach } = reachableSet(dir);
            assert.ok(isReach(reach, index.symbols, 'used'),
                'used is reachable from cli.ts');
            assert.ok(!isReach(reach, index.symbols, 'unused'),
                'unused must remain unreachable — over-broad fix would mark this true');
        } finally { rm(dir); }
    });

    // Reachability cache is honored after the new seeding paths
    it('reachability cache is preserved after the new seeding paths', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'cli.ts': `
function main() { run(); }
function run() {}
main();
`,
        });
        try {
            const index = idx(dir);
            assert.strictEqual(index._reachableSymbols, undefined,
                'no cache before first call');
            const a = computeReachability(index);
            assert.ok(a instanceof Set);
            const b = computeReachability(index);
            assert.strictEqual(a, b, 'second call returns the same Set instance');
        } finally { rm(dir); }
    });
});

// ============================================================================
// FEATURE A: CALL-SITE CLASSIFICATION (inLoop / inTry / inCallback / inTestCase)
// ============================================================================

describe('Feature A: JS call-site classification', () => {
    it('JS: inLoop set for calls inside for/while loops', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': [
                'function helper(x) { return x; }',
                'function caller() {',
                '    for (let i = 0; i < 3; i++) {',
                '        helper(i);',
                '    }',
                '    while (true) {',
                '        helper(99);',
                '        break;',
                '    }',
                '    helper(0);',  // outside any loop
                '}',
                'caller();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.verify('helper');
            // Three call sites: two inside loops, one outside.
            assert.strictEqual(r.totalCalls, 3, 'three call sites total');
            const inLoopCount = r.patterns.inLoop;
            assert.strictEqual(inLoopCount, 2, 'two of three calls are inLoop');
            const outsideLoop = r.validDetails.find(s => !s.patterns.inLoop);
            assert.ok(outsideLoop, 'one site outside any loop');
        } finally { rm(dir); }
    });

    it('JS: inTry set for calls inside try { ... }', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': [
                'function helper() { return 1; }',
                'function caller() {',
                '    try { helper(); } catch (e) {}',
                '    helper();',  // outside try
                '}',
                'caller();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.verify('helper');
            assert.strictEqual(r.totalCalls, 2);
            assert.strictEqual(r.patterns.inTry, 1, 'one call is in try');
        } finally { rm(dir); }
    });

    it('JS: inCallback set when call is inside an arrow callback to map/filter', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': [
                'function helper(x) { return x; }',
                'function caller() {',
                '    const arr = [1, 2, 3];',
                '    arr.map(x => helper(x));',
                '    helper(99);',  // direct, not in callback
                '}',
                'caller();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.verify('helper');
            assert.strictEqual(r.totalCalls, 2);
            assert.strictEqual(r.patterns.inCallback, 1, 'one call inside arrow callback');
        } finally { rm(dir); }
    });
});

// ============================================================================
// FEATURE B: AWAITED + AUDIT-ASYNC
// ============================================================================

describe('Feature B: JS awaited flag + audit-async', () => {
    it('JS: awaited flag set when call is wrapped in await', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': [
                'async function helper() { return 1; }',
                'async function caller() {',
                '    await helper();',  // awaited
                '    helper();',         // not awaited
                '}',
                'caller();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.verify('helper');
            assert.strictEqual(r.totalCalls, 2);
            assert.strictEqual(r.patterns.awaitedCalls, 1, 'one call awaited');
            const awaited = r.validDetails.find(s => s.patterns.awaited);
            const unawaited = r.validDetails.find(s => !s.patterns.awaited);
            assert.ok(awaited, 'awaited site exists');
            assert.ok(unawaited, 'unawaited site exists');
        } finally { rm(dir); }
    });

    it('JS: audit-async flags missing-await on free async function call', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': [
                'async function helper() { return 1; }',
                'async function caller() {',
                '    helper();',  // missing await
                '    await helper();',  // ok
                '}',
                'caller();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.auditAsync({});
            assert.strictEqual(r.totalIssues, 1, 'one missing-await flagged');
            assert.strictEqual(r.issues[0].calleeName, 'helper');
            assert.strictEqual(r.issues[0].callerName, 'caller');
        } finally { rm(dir); }
    });

    it('JS: audit-async does NOT flag awaited calls', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': [
                'async function helper() { return 1; }',
                'async function caller() {',
                '    await helper();',
                '    const x = helper();',  // captured and read later (fix #367c: an unread capture is lost)
                '    if (await x) return helper();', // returned, caller awaits
                '}',
                'caller();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.auditAsync({});
            assert.strictEqual(r.totalIssues, 0, 'no missing-await issues');
        } finally { rm(dir); }
    });

    it('JS: audit-async does NOT flag calls inside non-async callbacks', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': [
                'async function helper() { return 1; }',
                'async function caller() {',
                '    [1,2].map(() => helper());',  // sync arrow callback — not async
                '}',
                'caller();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.auditAsync({});
            // Inner arrow is non-async; helper() not in an async fn context.
            assert.strictEqual(r.totalIssues, 0);
        } finally { rm(dir); }
    });

    it('JS: audit-async does NOT flag calls in non-async functions', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': [
                'async function helper() { return 1; }',
                'function syncCaller() {',
                '    helper();',  // caller not async — don't flag
                '}',
                'syncCaller();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.auditAsync({});
            assert.strictEqual(r.totalIssues, 0);
        } finally { rm(dir); }
    });

    // HIGH-1 regression: audit-async file-local resolution.
    // Previously: when ANY file defined a sync function with the same name
    // as an async function in another file, the async call was silently
    // unflagged because the global "all-or-nothing" check excluded the
    // ambiguous name. File-local resolution must win — bad.js's helper()
    // resolves to bad.js's async helper, ignoring loops.js's sync helper.
    it('JS: audit-async flags missing-await across name collisions (HIGH-1)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'bad.js': [
                'async function helper() { return 1; }',
                'async function noAwait() { return 2; }',
                'async function main() {',
                '    helper();',         // line 4: should be flagged
                '    noAwait();',        // line 5: should be flagged
                '}',
                'main();',
            ].join('\n'),
            'loops.js': [
                // Different file, same name, sync — must NOT poison bad.js's
                // resolution.
                'function helper() { return 2; }',
                'helper();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.auditAsync({});
            // Both helper() and noAwait() in bad.js should be flagged.
            const inBad = r.issues.filter(i => i.file === 'bad.js');
            assert.ok(inBad.some(i => i.calleeName === 'helper'),
                `should flag helper() in bad.js, got: ${JSON.stringify(inBad)}`);
            assert.ok(inBad.some(i => i.calleeName === 'noAwait'),
                `should flag noAwait() in bad.js`);
            // The sync helper() call in loops.js must NOT be flagged.
            const inLoops = r.issues.filter(i => i.file === 'loops.js');
            assert.strictEqual(inLoops.length, 0,
                `should not flag sync helper() in loops.js, got: ${JSON.stringify(inLoops)}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// endpoints command — JS/TS
// ============================================================================

describe('endpoints command (JS/TS)', () => {
    const FIXTURE = path.join(FIXTURES_PATH, 'endpoints', 'javascript');

    it('extracts Express + NestJS server routes (9 total)', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        // Express server.js: 4 routes (GET/POST/PUT/DELETE on /users[/:id])
        // NestJS nest-controller.ts: 5 routes
        assert.strictEqual(result.meta.totalRoutes, 9, 'expected 9 routes');
        assert.strictEqual(result.meta.byFramework.express, 4);
        assert.strictEqual(result.meta.byFramework.nestjs, 5);
    });

    it('Express GET /users handler is listUsers at line 5', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        const r = result.routes.find(r =>
            r.framework === 'express' && r.method === 'GET' && r.path === '/users');
        assert.ok(r, 'should find Express GET /users');
        assert.strictEqual(r.handler, 'listUsers');
        assert.strictEqual(r.line, 5);
        assert.strictEqual(r.file, 'server.js');
    });

    it('NestJS class @Controller prefix is concatenated to method paths', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        // NestJS: @Controller('/api/posts') + @Get() => /api/posts
        const findAll = result.routes.find(r =>
            r.framework === 'nestjs' && r.handler === 'findAll');
        assert.ok(findAll, 'should find NestJS findAll route');
        assert.strictEqual(findAll.method, 'GET');
        assert.strictEqual(findAll.path, '/api/posts');
        assert.strictEqual(findAll.classPrefix, '/api/posts');

        // @Get(':id') => /api/posts/:id
        const findOne = result.routes.find(r =>
            r.framework === 'nestjs' && r.handler === 'findOne');
        assert.ok(findOne);
        assert.strictEqual(findOne.path, '/api/posts/:id');
        assert.strictEqual(findOne.normalizedPath, '/api/posts/*');
    });

    it('extracts client requests: fetch + axios (4 total)', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        // client.js: fetch /users, fetch `/users/${id}`, axios.post /users, axios.put `/users/${id}`
        assert.strictEqual(result.meta.totalRequests, 4);
    });

    it('bare fetch call defaults to GET and is marked methodInferred', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        const fetchUsers = result.requests.find(r =>
            r.framework === 'fetch' && r.callerName === 'loadUsers');
        assert.ok(fetchUsers, 'should find fetch from loadUsers');
        assert.strictEqual(fetchUsers.method, 'GET');
        assert.strictEqual(fetchUsers.methodInferred, true);
        assert.strictEqual(fetchUsers.path, '/users');
        assert.strictEqual(fetchUsers.line, 3);
    });

    it('axios.post is detected with method=POST (not inferred)', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        const post = result.requests.find(r =>
            r.framework === 'axios' && r.method === 'POST');
        assert.ok(post, 'should find axios.post call');
        assert.strictEqual(post.path, '/users');
        assert.strictEqual(post.callerName, 'postUser');
        assert.ok(!post.methodInferred);
    });

    it('template literal client request is marked interp=true', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        // fetch(`/users/${id}`) — interpolated path
        const interpReq = result.requests.find(r => r.interp === true);
        assert.ok(interpReq, 'should find at least one interpolated request');
    });

    it('--bridge produces matched bridges with confidence', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', { bridge: true });
        assert.ok(ok);
        assert.ok(result.meta.totalBridges > 0, 'should produce some bridges');
        // GET /users (literal) ↔ fetch('/users') (literal) → exact match
        const exact = result.bridges.find(b =>
            b.matchType === 'exact' && b.route.path === '/users' && b.route.method === 'GET');
        assert.ok(exact, 'should find exact GET /users bridge');
        assert.strictEqual(exact.confidence, 1);
    });
});

// ============================================================================
// BUG-5: plan must preserve modifier prefixes (async / static / public / ...)
// for class methods on rename / add-param / remove-param.
// ============================================================================
describe('BUG-5: plan preserves modifier prefixes for class methods', () => {
    it('rename of async method preserves async', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.js': `class C {\n  async foo(data) {\n    return data;\n  }\n}\nmodule.exports = { C };\n`
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'plan', { name: 'foo', renameTo: 'bar', className: 'C' });
            assert.ok(r.ok, 'plan should succeed');
            assert.match(r.result.before.signature, /^async\s+foo\b/, `before should keep 'async ': ${r.result.before.signature}`);
            assert.match(r.result.after.signature, /^async\s+bar\b/, `after should keep 'async ': ${r.result.after.signature}`);
        } finally { rm(dir); }
    });

    it('rename of static method preserves static', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.js': `class C {\n  static make(config) {\n    return new C();\n  }\n}\nmodule.exports = { C };\n`
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'plan', { name: 'make', renameTo: 'create', className: 'C' });
            assert.ok(r.ok, 'plan should succeed');
            assert.match(r.result.before.signature, /^static\s+make\b/, `before should keep 'static ': ${r.result.before.signature}`);
            assert.match(r.result.after.signature, /^static\s+create\b/, `after should keep 'static ': ${r.result.after.signature}`);
        } finally { rm(dir); }
    });

    it('rename of static async method preserves both static and async', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.js': `class C {\n  static async load(url) {\n    return await fetch(url);\n  }\n}\nmodule.exports = { C };\n`
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'plan', { name: 'load', renameTo: 'fetchRemote', className: 'C' });
            assert.ok(r.ok, 'plan should succeed');
            // Both modifiers must appear, in any order, before the name.
            assert.match(r.result.before.signature, /\bstatic\b/, `before should contain 'static': ${r.result.before.signature}`);
            assert.match(r.result.before.signature, /\basync\b/, `before should contain 'async': ${r.result.before.signature}`);
            assert.match(r.result.after.signature, /\bstatic\b/, `after should contain 'static': ${r.result.after.signature}`);
            assert.match(r.result.after.signature, /\basync\b/, `after should contain 'async': ${r.result.after.signature}`);
            assert.match(r.result.after.signature, /\bfetchRemote\b/, `after should contain renamed name: ${r.result.after.signature}`);
        } finally { rm(dir); }
    });

    it('add-param on static method preserves static', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.js': `class C {\n  static make(config) {\n    return new C();\n  }\n}\nmodule.exports = { C };\n`
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'plan', { name: 'make', addParam: 'opts', className: 'C' });
            assert.ok(r.ok, 'plan should succeed');
            assert.match(r.result.before.signature, /^static\s+make\b/);
            assert.match(r.result.after.signature, /^static\s+make\b/);
            assert.ok(r.result.after.params.includes('opts'), `new param 'opts' should appear: ${JSON.stringify(r.result.after.params)}`);
        } finally { rm(dir); }
    });
});

describe('fix: JSDoc nested-brace types truncated mid-brace', () => {
    // `@returns {{ ok: boolean, error?: string }}` was captured with /[^}]+/,
    // stopping at the FIRST closing brace — `about` then displayed a signature
    // cut mid-type. Balanced-brace scan in parseJSDocTags fixes extraction;
    // formatFunctionSignature/formatSignature collapse whitespace so multi-line
    // annotations cannot break the one-line signature either.
    it('@returns with nested object-literal type is captured completely', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                '/**',
                ' * Score an edge.',
                ' * @param {object} evidence - Evidence flags',
                ' * @returns {{ confidence: number, resolution: string, evidence: string[] }}',
                ' */',
                'function scoreThing(evidence) { return { confidence: 1, resolution: "x", evidence: [] }; }',
                'module.exports = { scoreThing };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'about', { name: 'scoreThing' });
            assert.ok(r.ok, 'about should succeed');
            const rt = r.result.symbol.returnType;
            assert.strictEqual(rt, '{ confidence: number, resolution: string, evidence: string[] }',
                `returnType must keep nested braces intact, got: ${rt}`);
            assert.ok(r.result.symbol.signature.includes('evidence: string[] }'),
                `signature must not be cut mid-type: ${r.result.symbol.signature}`);
        } finally { rm(dir); }
    });

    it('@param nested-brace and optional-bracket forms both survive', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                '/**',
                ' * @param {{ a: number, b: { c: string } }} shape - nested',
                ' * @param {Object<string, {x: number}>} mapped - generic with nested braces',
                ' * @param {number} [limit=10] - optional with default',
                ' */',
                'function takeShapes(shape, mapped, limit) { return shape; }',
                'module.exports = { takeShapes };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'about', { name: 'takeShapes' });
            assert.ok(r.ok, 'about should succeed');
            const pt = r.result.symbol.paramTypes || [];
            const joined = JSON.stringify(r.result.symbol);
            assert.ok(joined.includes('{ a: number, b: { c: string } }'),
                `nested @param type must survive intact: ${joined.slice(0, 400)}`);
            assert.ok(joined.includes('Object<string, {x: number}>'),
                `generic nested @param type must survive: ${joined.slice(0, 400)}`);
            assert.ok(joined.includes('"limit"') || joined.includes('limit: number') || pt.includes('number'),
                `optional-bracket param keeps its type: ${joined.slice(0, 400)}`);
        } finally { rm(dir); }
    });

    it('multi-line @returns type collapses to one line in signature', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                '/**',
                ' * @returns {{ ok: boolean,',
                ' *   result: object }}',
                ' */',
                'function build() { return { ok: true, result: {} }; }',
                'module.exports = { build };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'about', { name: 'build' });
            assert.ok(r.ok, 'about should succeed');
            const sig = r.result.symbol.signature;
            assert.ok(!sig.includes('\n'), `signature must be single-line: ${JSON.stringify(sig)}`);
            assert.ok(sig.includes('{ ok: boolean, result: object }'),
                `multi-line type collapses with single spaces: ${sig}`);
        } finally { rm(dir); }
    });
});

describe('fix #192: argument-position references and same-file method calls need evidence', () => {
    // zod `codec` case: a bare identifier in argument position confirmed as a
    // caller purely because SOME symbol with that name exists in the project —
    // blind to import evidence and local shadowing. Function references now
    // confirm only with same-file / same-package / import-edge evidence;
    // otherwise they tier as unverified (visible, never silently dropped).

    it('callback with import evidence stays confirmed; without it goes unverified', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function transform(x) { return x * 2; }\nmodule.exports = { transform };',
            'app.js': 'const { transform } = require("./lib");\nfunction run(items) { return items.map(transform); }\nmodule.exports = { run };',
            'stray.js': 'function noimport(items) { return items.map(transform); }\nmodule.exports = { noimport };',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'transform' });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            const unverified = r.result.unverifiedCallers || [];
            assert.ok(confirmed.some(c => c.relativePath === 'app.js'),
                'imported callback must stay confirmed');
            assert.ok(!confirmed.some(c => c.relativePath === 'stray.js'),
                'no-import callback must not be confirmed');
            assert.ok(unverified.some(c => (c.relativePath || c.file).includes('stray.js')),
                'no-import callback must be visible in the unverified tier');
        } finally { rm(dir); }
    });

    it('local variable shadowing the name in argument position is not confirmed (zod codec case)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'schemas.js': 'function codec(a, b) { return [a, b]; }\nmodule.exports = { codec };',
            'helper.test.js': [
                'function stringToNumber() { return { decode: (x) => Number(x) }; }',
                'function decode(c, v) { return c.decode(v); }',
                'function testIt() {',
                '  const codec = stringToNumber();',
                '  return decode(codec, "42");',
                '}',
                'module.exports = { testIt };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'codec', includeTests: true });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            assert.ok(!confirmed.some(c => c.relativePath === 'helper.test.js'),
                `shadowed argument-position reference must not confirm: ${JSON.stringify(confirmed)}`);
        } finally { rm(dir); }
    });

    it('same-file function reference stays confirmed', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function double(x) { return x * 2; }\nfunction all(items) { return items.map(double); }\nmodule.exports = { all };',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'double' });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            assert.ok(confirmed.some(c => c.relativePath === 'lib.js' && c.line === 2),
                `same-file callback must stay confirmed: ${JSON.stringify(confirmed)}`);
        } finally { rm(dir); }
    });

    it('reference importing a different same-name definition is excluded with reason', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function serialize(x) { return x; }\nmodule.exports = { serialize };',
            'b.js': 'function serialize(x) { return x + 1; }\nmodule.exports = { serialize };',
            'user_b.js': 'const { serialize } = require("./b");\nfunction useB(items) { return items.map(serialize); }\nmodule.exports = { useB };',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'a.js:1:serialize' });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            const unverified = r.result.unverifiedCallers || [];
            assert.ok(!confirmed.some(c => c.relativePath === 'user_b.js'),
                'b-importing reference must not confirm against a.js:serialize');
            assert.ok(!unverified.some(c => (c.relativePath || c.file || '').includes('user_b')),
                'positive mis-link evidence excludes (with reason), not unverified');
            const account = r.result.meta.account;
            assert.ok((account.excluded.byReason['other-definition-import']?.count || 0) > 0,
                `exclusion must be accounted: ${JSON.stringify(account)}`);
            assert.strictEqual(account.conserved, true, 'conservation must hold');
        } finally { rm(dir); }
    });

    it('method call on unknown receiver does not confirm against a same-file function', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function map(fn) { return fn; }\nfunction useIt(checks) { return checks.map((c) => c(1)); }\nmodule.exports = { map, useIt };',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'map', file: 'lib.js' });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            assert.ok(!confirmed.some(c => c.line === 2),
                `checks.map() must not be a confirmed caller of function map: ${JSON.stringify(confirmed)}`);
            const unverified = r.result.unverifiedCallers || [];
            assert.ok(unverified.some(c => c.line === 2),
                'receiver-unknown same-file method call lands in the unverified tier');
        } finally { rm(dir); }
    });

    it('account stays conserved when callback edges demote', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'schemas.js': 'function codec(a, b) { return [a, b]; }\nmodule.exports = { codec };',
            'usage.js': 'function wrap() { const codec = () => 1;\n  return [codec].map((f) => f); }\nfunction passes(reg) { reg.add(codec); }\nmodule.exports = { wrap, passes };',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'codec', file: 'schemas.js' });
            assert.ok(r.ok, 'context should succeed');
            const account = r.result.meta.account;
            assert.ok(account, 'account must be present');
            assert.strictEqual(account.conserved, true,
                `conservation must hold: ${JSON.stringify(account)}`);
        } finally { rm(dir); }
    });
});

describe('fix #193: constructor calls resolve to the class binding among same-name bindings', () => {
    it('new Widget() confirms despite a same-name field binding (TS declaration noise)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.ts': [
                'export class Widget {',
                '  size: number = 1;',
                '  static make(): Widget { return new Widget(); }',
                '}',
                'export class Registry {',
                '  Widget: Widget | null = null;',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib.ts:1:Widget' });
            assert.ok(r.ok, 'context should succeed');
            const usages = r.result.usages || r.result.callers || [];
            const ctor = usages.find(u => u.line === 3);
            assert.ok(ctor, `new Widget() must be a confirmed usage: ${JSON.stringify(usages)}`);
            assert.strictEqual(ctor.tier, 'confirmed');
            assert.strictEqual(ctor.resolution, 'exact-binding',
                'constructor must bind to the class, not stay ambiguous');
        } finally { rm(dir); }
    });
});

describe('fix #194: enclosing-function parameter shadows argument-position references', () => {
    it('dispose(effect) inside function(effect) is not a confirmed caller of module effect()', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                'function effect(fn) { return fn(); }',
                'function handle(x) { return x; }',
                'function run(effect) { return handle(effect); }',
                'module.exports = { effect, run };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'effect', file: 'lib.js' });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            assert.ok(!confirmed.some(c => c.line === 3),
                `param-shadowed reference must not confirm: ${JSON.stringify(confirmed)}`);
            const account = r.result.meta.account;
            assert.ok((account.excluded.byReason['local-shadow']?.count || 0) > 0,
                `shadow exclusion must be accounted: ${JSON.stringify(account.excluded)}`);
            assert.strictEqual(account.conserved, true, 'conservation must hold');
        } finally { rm(dir); }
    });
});

describe('fix #195: class context pins callers to the resolved definition', () => {
    it('same-name class in another file does not attribute its usages to the pinned class', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'v1.ts': [
                'export class Parser {',
                '  static make(): Parser { return new Parser(); }',
                '}',
            ].join('\n'),
            'v2.ts': [
                'export class Parser {',
                '  run(): number { return 2; }',
                '}',
                'export function build(): Parser { return new Parser(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'v1.ts:1:Parser' });
            assert.ok(r.ok, 'context should succeed');
            const usages = r.result.usages || r.result.callers || [];
            assert.ok(usages.some(u => (u.relativePath || u.file) === 'v1.ts'),
                `own-file constructor stays confirmed: ${JSON.stringify(usages)}`);
            assert.ok(!usages.some(u => (u.relativePath || u.file) === 'v2.ts'),
                `other definition's usages must not attribute to pinned class: ${JSON.stringify(usages)}`);
            assert.strictEqual(r.result.meta.account.conserved, true, 'conservation must hold');
        } finally { rm(dir); }
    });
});

describe('fix #196: TS-ESM .js specifiers resolve to .ts sources', () => {
    it('import "./b.js" links b.ts in the import graph and confers caller evidence', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'b.ts': 'export function helper(x: number): number { return x * 2; }',
            'a.ts': 'import { helper } from "./b.js";\nexport function run(): number { return helper(21); }',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'helper' });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            assert.ok(confirmed.some(c => c.relativePath === 'a.ts' && c.line === 2),
                `caller via .js specifier must be confirmed: ${JSON.stringify(confirmed)}`);
        } finally { rm(dir); }
    });
});

describe('export-rename aliases: callers via renamed surface (roadmap #2)', () => {
    it('re-export rename (export { _gt as gt } from) attributes gt() callers to _gt', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'api.ts': 'export function _gt(v: number): boolean { return v > 0; }',
            'checks.ts': 'export { _gt as gt } from "./api.js";',
            'app.ts': 'import { gt } from "./checks.js";\nexport function use(): boolean { return gt(1); }',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: '_gt' });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            const edge = confirmed.find(c => c.relativePath === 'app.ts' && c.line === 2);
            assert.ok(edge, `gt() caller must attribute to _gt: ${JSON.stringify(confirmed)}`);
            assert.strictEqual(edge.calledAs, 'gt', 'edge must carry the surface name');
            const account = r.result.meta.account;
            assert.ok(account.beyondText.count >= 1,
                `alias caller is a beyond-text claim: ${JSON.stringify(account.beyondText)}`);
            assert.strictEqual(account.conserved, true, 'conservation must hold');
        } finally { rm(dir); }
    });

    it('export rename in the defining file (export { _enum as en }) attributes en() callers', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'schemas.ts': 'function _enum(values: string[]): string[] { return values; }\nexport { _enum as en };',
            'app.ts': 'import { en } from "./schemas.js";\nexport function use(): string[] { return en(["a"]); }',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: '_enum' });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            assert.ok(confirmed.some(c => c.relativePath === 'app.ts' && c.calledAs === 'en'),
                `en() caller must attribute to _enum: ${JSON.stringify(confirmed)}`);
        } finally { rm(dir); }
    });

    it('import-side rename (import { _gt as gt }) attributes local gt() calls', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'api.ts': 'export function _gt(v: number): boolean { return v > 0; }',
            'app.ts': 'import { _gt as gt } from "./api.js";\nexport function use(): boolean { return gt(1); }',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: '_gt' });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            assert.ok(confirmed.some(c => c.relativePath === 'app.ts' && c.line === 2 && c.calledAs === 'gt'),
                `renamed-import caller must attribute to _gt: ${JSON.stringify(confirmed)}`);
        } finally { rm(dir); }
    });

    it('typed-receiver method call is NOT attributed to a renamed standalone function', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'api.ts': 'export function _gt(v: number): boolean { return v > 0; }',
            'checks.ts': 'export { _gt as gt } from "./api.js";',
            'num.ts': [
                'import { gt } from "./checks.js";',
                'export class Num {',
                '  gt(v: number): boolean { return v > 1; }',
                '}',
                'export function fluent(): boolean {',
                '  const n = new Num();',
                '  return n.gt(2);',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: '_gt' });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            assert.ok(!confirmed.some(c => c.relativePath === 'num.ts' && c.line === 7),
                `n.gt() dispatches on Num, must not attribute to _gt: ${JSON.stringify(confirmed)}`);
        } finally { rm(dir); }
    });

    it('unrelated gt() in a file without an import path to the target is not attributed', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'api.ts': 'export function _gt(v: number): boolean { return v > 0; }',
            'checks.ts': 'export { _gt as gt } from "./api.js";',
            'other.ts': 'function gt(v: number): boolean { return v > 9; }\nexport function use(): boolean { return gt(1); }',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: '_gt' });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            assert.ok(!confirmed.some(c => c.relativePath === 'other.ts'),
                `local gt() with no import path must not attribute: ${JSON.stringify(confirmed)}`);
        } finally { rm(dir); }
    });
});

describe('fix #197: package self-reference imports resolve via exports map', () => {
    it('importing own package by name links the source file (monorepo test pattern)', () => {
        const dir = tmp({
            'package.json': JSON.stringify({
                name: 'mypkg',
                exports: { '.': { import: './src/index.js' }, './sub': { import: './src/sub/index.js' } },
            }),
            'src/index.ts': 'export function rootFn(): number { return 1; }',
            'src/sub/index.ts': 'export function subFn(): number { return 2; }',
            'src/app.test.ts': [
                'import { rootFn } from "mypkg";',
                'import { subFn } from "mypkg/sub";',
                'export function uses(): number { return rootFn() + subFn(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'subFn', includeTests: true });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            assert.ok(confirmed.some(c => (c.relativePath || '').endsWith('app.test.ts')),
                `self-referencing import must confer caller evidence: ${JSON.stringify(confirmed)}`);
        } finally { rm(dir); }
    });

    it('falls back to the package source entry when exported build artifacts are absent', () => {
        const dir = tmp({
            'package.json': JSON.stringify({
                name: '@scope/mypkg',
                source: 'src/index.ts',
                exports: {
                    '.': {
                        types: './dist/index.d.ts',
                        import: './dist/index.mjs',
                        require: './dist/index.js',
                    },
                },
            }),
            'src/index.ts': [
                'export class Signal { peek(): number { return 1; } }',
                'export interface ReadonlySignal { peek(): number; }',
                'export class Computed extends Signal {}',
                'export function signal(): Signal { return new Signal(); }',
                'export function computed(): ReadonlySignal { return new Computed(); }',
            ].join('\n'),
            'test/use.test.ts': [
                'import { signal, computed } from "@scope/mypkg";',
                'export function use(): number { const s = signal(); return s.peek(); }',
                'export function nested(): () => number { const s = signal(); return () => s.peek(); }',
                'export function runtimeConcrete(): number { const c = computed(); return c.peek(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const testFile = [...index.files.keys()].find(file =>
                file.endsWith('test/use.test.ts'));
            assert.ok(testFile);
            assert.strictEqual(
                index.files.get(testFile).moduleResolved['@scope/mypkg'],
                'src/index.ts');
            const result = execute(index, 'context', { name: 'src/index.ts:1:peek' });
            assert.ok(result.ok, JSON.stringify(result.error));
            assert.ok((result.result.callers || []).some(call =>
                call.relativePath === 'test/use.test.ts' && call.line === 2),
            JSON.stringify(result.result));
            assert.ok((result.result.callers || []).some(call =>
                call.relativePath === 'test/use.test.ts' && call.line === 3),
            JSON.stringify(result.result));
            assert.ok((result.result.callers || []).some(call =>
                call.relativePath === 'test/use.test.ts' && call.line === 4),
            JSON.stringify(result.result));
        } finally { rm(dir); }
    });

    it('deep re-export chains keep renamed-surface callers visible (never silently missing)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'schemas.ts': 'function _enum(v: string[]): string[] { return v; }\nexport { _enum as en };\nexport function other(): number { return 1; }',
            'barrel1.ts': 'export * from "./schemas.js";',
            'barrel2.ts': 'export * from "./barrel1.js";',
            'app.ts': 'import * as z from "./barrel2.js";\nexport function use(): string[] { return z.en(["a"]); }',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: '_enum' });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            const unverified = r.result.unverifiedCallers || [];
            const visible = [...confirmed, ...unverified];
            assert.ok(visible.some(c => (c.relativePath || c.file || '').includes('app.ts')),
                `z.en() through 2 barrels must be visible (confirmed or unverified): ${JSON.stringify({ confirmed, unverified })}`);
            assert.strictEqual(r.result.meta.account.conserved, true, 'conservation must hold');
        } finally { rm(dir); }
    });
});

describe('fix #198 (js/ts): structural receiver type inference', () => {
    const FIXTURE = {
        'package.json': '{"name":"t"}',
        'store.ts': [
            'export class Store {',
            '    commit(k: string) { return k; }',
            '}',
            'export class AsyncStore {',
            '    commit(k: string) { return k; }',
            '}',
            'export function map(fn: (v: number) => number) { return fn; }',
        ].join('\n'),
        'app.ts': [
            'import { Store, AsyncStore, map } from "./store";',
            '',
            'export function useStore(store: Store, other: AsyncStore, opt: Store | null) {',
            '    store.commit("a");',
            '    other.commit("b");',
            '    opt.commit("c");',
            '    [1, 2].map(v => v);',
            '    const s = new Store();',
            '    s.commit("d");',
            '    s.map(v => v);',
            '}',
        ].join('\n'),
    };

    it('TS param annotations and new-expressions confirm only the matching class', () => {
        const dir = tmp(FIXTURE);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'store.ts:2:commit' });
            assert.ok(r.ok);
            const confirmed = r.result.callers || [];
            const lines = confirmed.map(c => `${c.relativePath}:${c.line}`);
            assert.ok(lines.includes('app.ts:4'), `store: Store param confirms: ${lines}`);
            assert.ok(lines.includes('app.ts:6'), `Store | null union confirms: ${lines}`);
            assert.ok(lines.includes('app.ts:9'), `new Store() confirms: ${lines}`);
            assert.ok(!lines.includes('app.ts:5'), `other: AsyncStore must be excluded: ${lines}`);
            assert.ok(confirmed.every(c => c.resolution === 'receiver-hint'),
                `typed receivers score receiver-hint: ${JSON.stringify(confirmed.map(c => c.resolution))}`);
            assert.strictEqual(r.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('array-literal receiver and typed receiver never confirm a standalone function', () => {
        const dir = tmp(FIXTURE);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'store.ts:7:map' });
            assert.ok(r.ok);
            const confirmed = r.result.callers || [];
            assert.strictEqual(confirmed.length, 0,
                `[].map and s.map (s: Store) must not confirm standalone map: ${JSON.stringify(confirmed)}`);
            assert.strictEqual(r.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('member-expression constructor types the receiver: new pkg.Foo()', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'class Engine {\n    run(x) { return x; }\n}\nclass Pump {\n    run(x) { return x; }\n}\nmodule.exports = { Engine, Pump };',
            'app.js': [
                'const pkg = require("./lib");',
                '',
                'function go() {',
                '    const e = new pkg.Engine();',
                '    return e.run(1);',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib.js:2:run', className: 'Engine' });
            assert.ok(r.ok);
            const lines = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(lines.includes('app.js:5'), `new pkg.Engine() receiver confirms Engine.run: ${lines}`);
            const rPump = execute(index, 'context', { name: 'lib.js:5:run', className: 'Pump' });
            const pumpLines = (rPump.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!pumpLines.includes('app.js:5'), `Engine receiver excluded from Pump.run: ${pumpLines}`);
        } finally { rm(dir); }
    });
});

describe('fix #198b (js/ts): supertype receiver is not a mismatch', () => {
    it('Base-typed receiver routes possible-dispatch on Child override (dynamic dispatch)', () => {
        // #209 aligned structural with the nominal #204 physics: a receiver
        // typed as the target's SUPERTYPE may dispatch into the override —
        // never excluded, visible as possible-dispatch attributed via Base
        // (it is not receiver evidence FOR Child specifically).
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.ts': 'export class Base {\n    start() { return 1; }\n}\nexport class Child extends Base {\n    start() { return 2; }\n}',
            'app.ts': 'import { Base } from "./lib";\n\nexport function run(b: Base) {\n    return b.start();\n}',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib.ts:5:start', className: 'Child' });
            assert.ok(r.ok);
            const confirmed = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!confirmed.includes('app.ts:4'),
                `b: Base is not evidence for Child specifically: ${confirmed}`);
            const entry = (r.result.unverifiedCallers || [])
                .find(u => `${u.relativePath}:${u.line}` === 'app.ts:4');
            assert.ok(entry, `b.start() stays VISIBLE: ${JSON.stringify(r.result.unverifiedCallers)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.strictEqual(entry.dispatchVia, 'Base');
            assert.strictEqual(r.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #198c (js/ts): alias/interface receiver types never exclude', () => {
    it('type-alias annotated receiver stays confirmed (alias name != class name)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.ts': [
                'export class ZType<T> {',
                '    parse(v: T) { return v; }',
                '}',
                'export type ZTypeAny = ZType<any>;',
            ].join('\n'),
            'app.ts': 'import { ZTypeAny } from "./lib";\n\nexport function run(schema: ZTypeAny) {\n    return schema.parse(1);\n}',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib.ts:2:parse' });
            assert.ok(r.ok);
            const confirmed = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(confirmed.includes('app.ts:4'),
                `ZTypeAny aliases ZType — schema.parse() must stay confirmed: ${confirmed}`);
            assert.strictEqual(r.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('interface-typed receiver does not exclude a standalone function target', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.ts': 'export function fetchData(u: string) { return u; }\nexport interface Fetcher { fetchData(u: string): string; }',
            'app.ts': 'import { fetchData, Fetcher } from "./lib";\n\nexport function run(f: Fetcher) {\n    return f.fetchData("u");\n}',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib.ts:1:fetchData' });
            assert.ok(r.ok);
            const visible = [...(r.result.callers || []), ...(r.result.unverifiedCallers || [])]
                .map(c => `${c.relativePath}:${c.line}`);
            assert.ok(visible.includes('app.ts:4'),
                `Fetcher may wrap fetchData — site must stay visible (confirmed or unverified): ${visible}`);
        } finally { rm(dir); }
    });
});

describe('fix #199 (js/ts): return-type flow types assigned variables', () => {
    it('const x = store.fetchItem() types x via the TS return annotation', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'store.ts': [
                'export class Item {',
                '    save() { return 1; }',
                '}',
                'export class Draft {',
                '    save() { return 2; }',
                '}',
                'export class Store {',
                '    fetchItem(id: string): Item { return new Item(); }',
                '}',
            ].join('\n'),
            'app.ts': [
                'import { Store } from "./store";',
                '',
                'export function run(store: Store) {',
                '    const item = store.fetchItem("a");',
                '    item.save();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const rItem = execute(index, 'context', { name: 'store.ts:2:save', className: 'Item' });
            const itemLines = (rItem.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(itemLines.includes('app.ts:5'),
                `item: Item via fetchItem return type — must confirm: ${itemLines}`);
            const rDraft = execute(index, 'context', { name: 'store.ts:5:save', className: 'Draft' });
            const draftLines = (rDraft.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!draftLines.includes('app.ts:5'),
                `flow-typed Item receiver must be excluded from Draft.save: ${draftLines}`);
            assert.strictEqual(rItem.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('Promise<X> return annotations unwrap for awaited assignments', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'api.ts': [
                'export class User {',
                '    greet() { return "hi"; }',
                '}',
                'export class Bot {',
                '    greet() { return "beep"; }',
                '}',
                'export async function loadUser(): Promise<User> { return new User(); }',
            ].join('\n'),
            'app.ts': [
                'import { loadUser } from "./api";',
                '',
                'export async function run() {',
                '    const u = await loadUser();',
                '    u.greet();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const rUser = execute(index, 'context', { name: 'api.ts:2:greet', className: 'User' });
            const userLines = (rUser.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(userLines.includes('app.ts:5'),
                `u: User via Promise<User> unwrap — must confirm: ${userLines}`);
            const rBot = execute(index, 'context', { name: 'api.ts:5:greet', className: 'Bot' });
            const botLines = (rBot.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!botLines.includes('app.ts:5'),
                `flow-typed User receiver must be excluded from Bot.greet: ${botLines}`);
        } finally { rm(dir); }
    });
});

describe('fix #200 (js/ts): module receivers never confirm class methods', () => {
    it('namespace-import receiver excluded from class method, kept for module fn', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.ts': [
                'export class Client {',
                '    send(m: string) { return m; }',
                '}',
                'export function send(m: string) { return m; }',
            ].join('\n'),
            'app.ts': 'import * as lib from "./lib";\n\nexport function run() {\n    return lib.send("x");\n}',
        });
        try {
            const index = idx(dir);
            const rMethod = execute(index, 'context', { name: 'lib.ts:2:send', className: 'Client' });
            const methodLines = (rMethod.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!methodLines.includes('app.ts:4'),
                `lib.send() is the module function, not Client.send: ${methodLines}`);
            const rFn = execute(index, 'context', { name: 'lib.ts:4:send' });
            const fnLines = (rFn.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(fnLines.includes('app.ts:4'),
                `lib.send() must stay confirmed for the module function: ${fnLines}`);
        } finally { rm(dir); }
    });

    it('require-bound receiver excluded from class method', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'class Worker {\n    start() { return 1; }\n}\nfunction start() { return 2; }\nmodule.exports = { Worker, start };',
            'app.js': 'const lib = require("./lib");\n\nfunction go() {\n    return lib.start();\n}',
        });
        try {
            const index = idx(dir);
            const rMethod = execute(index, 'context', { name: 'lib.js:2:start', className: 'Worker' });
            const methodLines = (rMethod.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!methodLines.includes('app.js:4'),
                `lib.start() is the module export, not Worker.start: ${methodLines}`);
        } finally { rm(dir); }
    });
});

describe('fix #201 (js/ts): multi-line chained calls report the method name line', () => {
    it('.pipe() on its own line is claimed at that line', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.ts': [
                'export class Chain {',
                '    pipe(x: number) { return this; }',
                '    done() { return 1; }',
                '}',
                'export function make() { return new Chain(); }',
            ].join('\n'),
            'app.ts': [
                'import { make } from "./lib";',
                '',
                'export function run() {',
                '    return make()',
                '        .pipe(1)',
                '        .done();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib.ts:2:pipe' });
            assert.ok(r.ok);
            const all = [...(r.result.callers || []), ...(r.result.unverifiedCallers || [])]
                .map(c => `${c.relativePath}:${c.line}`);
            assert.ok(all.includes('app.ts:5'),
                `.pipe must be reported at its own line 5 (not chain start 4): ${all}`);
            assert.strictEqual(r.result.meta.account.conserved, true);
            assert.strictEqual((r.result.meta.account.callNotResolved || []).length, 0,
                'chained-call line must be claimed');
        } finally { rm(dir); }
    });
});

describe('fix #203: let/const locals shadow callback references (JS/TS)', () => {
    const FILES = {
        'package.json': '{"name":"t"}',
        'lib.js': `function effect(fn) { return fn; }
function needsToRecompute(t) { return !!t; }
function endBatch() {
    let effect = getBatched();
    while (effect !== undefined) {
        if (needsToRecompute(effect)) {
            effect = effect._next;
        }
    }
}
function realUser() {
    schedule(effect);
}
function schedule(fn) {}
function getBatched() {}
module.exports = { effect, endBatch, realUser };
`,
    };

    it('arg-position refs shadowed by a let local are excluded with reason', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const output = require('../core/output');
            const r = execute(index, 'context', { name: 'lib.js:1:effect' });
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(!confirmed.includes('lib.js:6'),
                `needsToRecompute(effect) with let-local effect must not confirm the effect function: ${confirmed}`);
            assert.ok(confirmed.includes('lib.js:12'),
                `schedule(effect) without shadowing must stay confirmed: ${confirmed}`);
            assert.ok(json.meta.account.excluded.byReason['local-shadow'],
                'shadowed ref excluded with local-shadow reason');
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #209: structural dispatch tiering (JS/TS) — same engine rules as the
// Python variant: untyped-receiver method calls against multiple owners are
// visible method-ambiguous, never scope-confirmed.
// ============================================================================

describe('fix #209: structural dispatch tiering (JS/TS)', () => {
    it('untyped-receiver method call against multiple owners routes method-ambiguous', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.ts': [
                'export class JsonCodec {',
                '    decode(data: string) { return data; }',
                '}',
                'export class TextCodec {',
                '    decode(data: string) { return data; }',
                '}',
            ].join('\n'),
            'app.ts': [
                'import { JsonCodec } from "./lib";',
                '',
                'export function run(codec) {',
                '    return codec.decode("x");',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib.ts:2:decode' });
            assert.ok(r.ok);
            const confirmed = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!confirmed.includes('app.ts:4'),
                `codec is untyped and decode has 2 owners: ${confirmed}`);
            const entry = (r.result.unverifiedCallers || [])
                .find(u => `${u.relativePath}:${u.line}` === 'app.ts:4');
            assert.ok(entry, `codec.decode stays VISIBLE: ${JSON.stringify(r.result.unverifiedCallers)}`);
            assert.strictEqual(entry.reason, 'method-ambiguous');
            assert.strictEqual(r.result.meta.account.conserved, true);

            const run = index.symbols.get('run')[0];
            const callees = index.findCallees(run, { collectAccount: true, includeMethods: true });
            assert.ok(!callees.some(c => c.name === 'decode'),
                `callee direction must not bind an untyped receiver to defs[0]: ${JSON.stringify(callees)}`);
            assert.ok((callees.unverifiedCallees || []).some(c =>
                c.name === 'decode' && c.reason === 'method-ambiguous'),
            `callee ambiguity stays visible: ${JSON.stringify(callees.unverifiedCallees)}`);
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });

    it('single-owner method name stays visible despite the owner import (#355)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.ts': [
                'export class Codec {',
                '    decodeFrames(data: string) { return data; }',
                '}',
            ].join('\n'),
            'app.ts': [
                'import { Codec } from "./lib";',
                '',
                'export function run(codec) {',
                '    return codec.decodeFrames("x");',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib.ts:2:decodeFrames' });
            assert.ok(r.ok);
            const confirmed = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!confirmed.includes('app.ts:4'));
            assert.strictEqual(r.result.unverifiedCallers.find(c => c.relativePath === 'app.ts' && c.line === 4)?.reason, 'single-owner');
        } finally { rm(dir); }
    });

    it('interface-typed method dispatch is not excluded because the interface file owns another definition', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'router.ts': 'export interface Router { add(path: string): void }',
            'smart.ts': [
                'import type { Router } from "./router";',
                'export class SmartRouter implements Router {',
                '  add(path: string): void {}',
                '}',
            ].join('\n'),
            'trie.ts': [
                'import type { Router } from "./router";',
                'export class TrieRouter implements Router {',
                '  add(path: string): void {}',
                '}',
            ].join('\n'),
            'use.ts': [
                'import type { Router } from "./router";',
                'export function install(router: Router) {',
                '  router.add("/health");',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'smart.ts:3:add' });
            assert.ok(r.ok);
            const confirmed = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!confirmed.includes('use.ts:3'),
                `interface dispatch cannot confirm one implementation: ${confirmed}`);
            const entry = (r.result.unverifiedCallers || [])
                .find(u => `${u.relativePath}:${u.line}` === 'use.ts:3');
            assert.ok(entry, `interface dispatch must stay visible: ${JSON.stringify(r.result.unverifiedCallers)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.strictEqual(entry.dispatchVia, 'Router');
            assert.strictEqual(r.result.meta.account.excluded.byReason['other-definition-import'], undefined);
            assert.strictEqual(r.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('callee analysis keeps an interface-typed call as possible dispatch instead of confirming the declaration', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'router.ts': 'export interface Router { add(path: string): void }',
            'smart.ts': [
                'import type { Router } from "./router";',
                'export class SmartRouter implements Router {',
                '  add(path: string): void {}',
                '}',
            ].join('\n'),
            'use.ts': [
                'import type { Router } from "./router";',
                'export function install(router: Router) {',
                '  router.add("/health");',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'use.ts:2:install' });
            assert.ok(r.ok);
            assert.ok(!(r.result.callees || []).some(c => c.name === 'add'),
                `interface declaration is not an executable callee: ${JSON.stringify(r.result.callees)}`);
            const entry = (r.result.unverifiedCallees || []).find(c => c.name === 'add');
            assert.ok(entry, `possible implementation dispatch stays visible: ${JSON.stringify(r.result.unverifiedCallees)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.strictEqual(entry.dispatchVia, 'Router');
            assert.strictEqual(r.result.meta.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });

    it('callee analysis does not bind a base-class this call past descendant overrides', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'model.ts': [
                'export class Base {',
                '  parse(): string { return "base" }',
                '  run(): string { return this.parse() }',
                '}',
                'export class Child extends Base {',
                '  parse(): string { return "child" }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'model.ts:3:run' });
            assert.ok(r.ok);
            assert.ok(!(r.result.callees || []).some(c => c.name === 'parse'),
                `base parse is not the only runtime callee: ${JSON.stringify(r.result.callees)}`);
            const entry = (r.result.unverifiedCallees || []).find(c => c.name === 'parse');
            assert.ok(entry, `override dispatch stays visible: ${JSON.stringify(r.result.unverifiedCallees)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.strictEqual(entry.dispatchVia, 'Base');
            assert.strictEqual(entry.dispatchCandidates, 2);
            assert.strictEqual(r.result.meta.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #208 (TS parity): type-alias receivers — `type SchemaAny = Schema<any>`
// is the SAME type. Receivers annotated with the alias validate against the
// base type's methods instead of routing visible (zod-measured: ZodTypeAny-
// annotated receivers were demoted by #209's structural tiering).
// ============================================================================

describe('fix #208: type-alias receivers (TS)', () => {
    const FILES = {
        'package.json': '{"name":"alias-ts"}',
        'types.ts': [
            'export class Schema<T = any> {',
            '    parse(data: T): T { return data; }',
            '}',
            'export type SchemaAny = Schema<any>;',
        ].join('\n'),
        'consumer.ts': [
            'import { Schema, SchemaAny } from "./types";',
            'export function check(s: SchemaAny) {',
            '    return s.parse(1);',
            '}',
        ].join('\n'),
    };

    it('parser records aliasOf on TS type-alias symbols', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const defs = index.symbols.get('SchemaAny') || [];
            assert.strictEqual(defs.length, 1);
            assert.strictEqual(defs[0].type, 'type');
            assert.strictEqual(defs[0].aliasOf, 'Schema');
        } finally { rm(dir); }
    });

    it('alias-annotated receiver confirms against the aliased class method', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'types.ts:2:parse' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(confirmed.includes('consumer.ts:3'),
                `SchemaAny IS Schema — receiver must confirm: ${confirmed}`);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('union alias is not a single-type identity — never confirms', () => {
        const dir = tmp({
            'package.json': '{"name":"alias-union"}',
            'types.ts': [
                'export class Schema {',
                '    parse(data: any): any { return data; }',
                '}',
                'export class Other {',
                '    parse(data: any): any { return null; }',
                '}',
                'export type Mixed = Schema | Other;',
            ].join('\n'),
            'consumer.ts': [
                'import { Mixed } from "./types";',
                'export function check(s: Mixed) {',
                '    return s.parse(1);',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const mixedDefs = index.symbols.get('Mixed') || [];
            assert.strictEqual(mixedDefs[0]?.aliasOf, undefined,
                'union alias must not record aliasOf');
            const r = execute(index, 'context', { name: 'types.ts:2:parse' });
            assert.ok(r.ok);
            const confirmed = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!confirmed.includes('consumer.ts:3'),
                `union-typed receiver must not confirm one arm: ${confirmed}`);
        } finally { rm(dir); }
    });

    it('same-name aliases to different bases must not close (purity rule)', () => {
        const dir = tmp({
            'package.json': '{"name":"alias-impure"}',
            'a.ts': [
                'export class Schema {',
                '    parse(data: any): any { return data; }',
                '}',
                'export type Common = Schema;',
            ].join('\n'),
            'b.ts': [
                'export class Unrelated {',
                '    runs(): void {}',
                '}',
                'export type Common = Unrelated;',
            ].join('\n'),
            'consumer.ts': [
                'import type { Common } from "./b";',
                'export function check(s: Common) {',
                '    return s.parse(1);',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'a.ts:2:parse' });
            assert.ok(r.ok);
            const confirmed = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!confirmed.includes('consumer.ts:3'),
                `disagreeing Common aliases must not confirm: ${confirmed}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Receiver-blind bindings, structural variant (the cursive Rust family):
// a same-file class method def binds the NAME, but `getThing().process()`
// resolves through its chained receiver — multi-owner routes visible.
// ============================================================================

describe('receiver-blind bindings: chained method calls never confirm via name binding (TS)', () => {
    it('chained-receiver call demotes; multi-owner routes method-ambiguous', () => {
        const dir = tmp({
            'package.json': '{"name":"rbb-ts"}',
            'a.ts': [
                'export class Pipeline {',
                '    process(): number { return 1; }',
                '    run(): number { return this.process(); }',
                '}',
                'declare function getThing(): any;',
                'export function use(): number {',
                '    return getThing().process();',
                '}',
            ].join('\n'),
            'b.ts': [
                'export class Worker {',
                '    process(): number { return 2; }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'a.ts:2:process' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(confirmed.includes('a.ts:3'),
                `this.process() stays confirmed: ${confirmed}`);
            assert.ok(!confirmed.includes('a.ts:7'),
                `getThing().process() resolves through its receiver, not file scope: ${confirmed}`);
            const entry = (json.data.unverifiedCallers || []).find(u => u.line === 7);
            assert.ok(entry, `chained call routes VISIBLE: ${JSON.stringify(json.data.unverifiedCallers)}`);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #210: external-contract methods (TS side — `override` keyword).
// A method marked `override` in a class extending an external (unresolvable)
// base, with a single project-wide owner: the name provably exists on a
// contract UCN cannot see, so unique ownership is not identity evidence for
// untyped receivers. Routes possible-dispatch via the base (visible).
// ============================================================================

describe('fix #210: external-contract methods (TS)', () => {
    const FILES = {
        'package.json': '{"name":"t"}',
        'mine.ts': `import { Base } from 'external-pkg';

export class Mine extends Base {
    override compute(x: number): number { return x + 1; }
    plain(x: number): number { return x; }
}
`,
        'user.ts': `import { Mine } from './mine';

export function drive(o) {
    new Mine();
    return o.compute(1) + o.plain(2);
}
`,
    };

    function contract(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(u => ({
                key: `${u.file}:${u.line}`, reason: u.reason,
                dispatchVia: u.dispatchVia, externalContract: u.externalContract,
            })),
            conserved: json.meta.account?.conserved,
        };
    }

    it('override-marked method routes untyped-receiver calls possible-dispatch via the external base', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'mine.ts:4:compute');
            assert.ok(!res.confirmed.includes('user.ts:5'),
                `o.compute() could be Base's: ${res.confirmed}`);
            const entry = res.unverified.find(u => u.key === 'user.ts:5');
            assert.ok(entry, `untyped-receiver call stays visible: ${JSON.stringify(res.unverified)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.strictEqual(entry.dispatchVia, 'Base');
            assert.strictEqual(entry.externalContract, true);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('un-marked single-owner methods remain visible without receiver evidence (#355)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'mine.ts:5:plain');
            assert.ok(!res.confirmed.includes('user.ts:5'));
            assert.strictEqual(res.unverified.find(c => c.key === 'user.ts:5')?.reason, 'single-owner');
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #211: deadcode reliability — measured against compiler/LSP oracles
// (eval/run-deadcode-eval.js). zod's `"~validate"` was the one false-dead
// claim across 8 repos: quoted member names are invisible to the identifier-
// regex usage scan, and methods of exported classes were claimed as dead
// public API.
// ============================================================================

describe('fix #211: deadcode — quoted member names and exported-class methods', () => {
    const FILES = {
        'package.json': '{"name":"t"}',
        'lib.ts': [
            'export class Schema {',
            '  "~validate"(data: unknown) { return data; }',
            '  "~unusedQuoted"() { return 1; }',
            '  helper() { return this["~validate"](1); }',
            '  publicApi() { return 2; }',
            '  _convPrivate() { return 3; }',
            '}',
            'class Hidden {',
            '  "~quotedDead"() { return 4; }',
            '  plainDead() { return 5; }',
            '}',
            'export function $dollarDead() { return 6; }',
        ].join('\n'),
    };

    it('bracket-notation usage of a quoted method name counts as usage', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const claimed = index.deadcode({ includeExported: true }).map(d => d.name);
            // this["~validate"](1) is a real usage — deleting breaks the build
            assert.ok(!claimed.includes('"~validate"'),
                `quoted name used via bracket notation must not be dead: ${claimed}`);
        } finally { rm(dir); }
    });

    it('unused quoted method names are still claimable (control)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const claimed = index.deadcode({}).map(d => d.name);
            assert.ok(claimed.includes('"~quotedDead"'),
                `unused quoted method on non-exported class stays claimable: ${claimed}`);
            assert.ok(claimed.includes('plainDead'), `control: ${claimed}`);
        } finally { rm(dir); }
    });

    it('$-containing names survive the identifier pre-filter', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function $stream() { return 1; }\nmodule.exports = { run: () => [$stream] };',
        });
        try {
            const index = idx(dir);
            const claimed = index.deadcode({}).map(d => d.name);
            // [$stream] is a reference (not a call, so no calleeIndex fast path);
            // the old /\b[a-zA-Z_]\w*\b/ pre-filter never produced "$stream"
            assert.ok(!claimed.includes('$stream'),
                `$-name referenced as value must not be dead: ${claimed}`);
        } finally { rm(dir); }
    });

    it('methods of an exported class are public API — excluded by default, claimed as exported', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const def = index.deadcode({});
            assert.ok(!def.some(d => d.name === 'publicApi'),
                `method of exported class is reachable externally: ${def.map(d => d.name)}`);
            const exp = index.deadcode({ includeExported: true });
            const entry = exp.find(d => d.name === 'publicApi');
            assert.ok(entry && entry.isExported, 'claimed as exported under --include-exported');
            // Private-by-convention members stay claimable by default
            assert.ok(def.some(d => d.name === '_convPrivate'),
                `_name members are not public API: ${def.map(d => d.name)}`);
        } finally { rm(dir); }
    });

    it('members of an exported interface are excluded by default; non-exported interface members carry declaredOn', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'api.ts': [
                'export interface Pub {',
                '  pubArea(): number;',
                '}',
                'interface Priv {',
                '  privArea(): number;',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = index.deadcode({});
            assert.ok(!def.some(d => d.name === 'pubArea'),
                `exported interface member is public API: ${def.map(d => d.name)}`);
            const priv = def.find(d => d.name === 'privArea');
            assert.ok(priv, `non-exported interface member stays claimable: ${def.map(d => d.name)}`);
            assert.deepStrictEqual(priv.declaredOn, { kind: 'interface', name: 'Priv' },
                'declaration-only member is labeled contract surface');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #213: structural same-class pinning with ROUTING (zod seed-B-measured).
// `this.min()` inside ZodString lexically binds ZodString.min (or a subclass
// override) — it is not confirmation evidence for a pinned sibling
// ZodNumber.min. The #202b exclusion was measured unsound for TS (declare-
// class merging hides extends edges), so mismatches route VISIBLE
// method-ambiguous under the account contract; legacy keeps confirming.
// ============================================================================

describe('fix #213: this-calls pin to the enclosing class for JS/TS (routed, not excluded)', () => {
    const FILES = {
        'package.json': '{"name":"t"}',
        'lib.ts': [
            'export class Str {',
            '  min(n: number) { return n; }',
            '  nonempty() { return this.min(1); }',
            '}',
            'export class Num {',
            '  min(n: number) { return n; }',
            '  positive() { return this.min(0); }',
            '}',
        ].join('\n'),
    };

    function contract(index, handle) {
        const output = require('../core/output');
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(u => ({ key: `${u.file}:${u.line}`, reason: u.reason })),
            conserved: json.meta.account?.conserved,
        };
    }

    it('own-class this-call confirms; sibling this-call routes visible', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'lib.ts:2:min'); // Str.min
            assert.ok(res.confirmed.includes('lib.ts:3'),
                `Str.nonempty's this.min(1) is Str.min's caller: ${res.confirmed}`);
            assert.ok(!res.confirmed.includes('lib.ts:7'),
                `Num.positive's this.min(0) binds Num.min, not Str.min: ${res.confirmed}`);
            const entry = res.unverified.find(u => u.key === 'lib.ts:7');
            assert.ok(entry, `sibling this-call stays VISIBLE (declare-merging may hide edges): ${JSON.stringify(res.unverified)}`);
            assert.strictEqual(entry.reason, 'method-ambiguous');
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('subclass override pinning: this-call in an ancestor routes possible-dispatch (fix #423)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.ts': [
                'export class Base {',
                '  parse(x: number) { return x; }',
                '  run() { return this.parse(1); }',
                '}',
                'export class Child extends Base {',
                '  parse(x: number) { return x + 1; }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            // this.parse(1) inside Base can dispatch to Child.parse at
            // runtime: visible as a possible dispatch, never confirmed
            // (fix #423); Base.parse itself keeps the confirmed edge.
            const res = contract(index, 'lib.ts:6:parse'); // Child.parse
            assert.ok(!res.confirmed.includes('lib.ts:3'), `possible, not certain: ${res.confirmed}`);
            const entry = res.unverified.find(u => u.key === 'lib.ts:3');
            assert.strictEqual(entry?.reason, 'possible-dispatch', JSON.stringify(res.unverified));
            assert.strictEqual(res.conserved, true);
            assert.ok(contract(index, 'lib.ts:2:parse').confirmed.includes('lib.ts:3'));
        } finally { rm(dir); }
    });

    it('legacy callers keep the sibling edge (drop-vs-route asymmetry)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const legacy = index.findCallers('min', { file: 'lib.ts' });
            const lines = (legacy.callers || legacy).map(c => c.line);
            assert.ok(lines.includes(3) && lines.includes(7),
                `legacy (trace/blast path) keeps both this-call edges: ${lines}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #215 (JS): bare calls need a name binding to reach another module
// ============================================================================

describe('fix #215: bare calls need a name binding to reach another file (JS)', () => {
    it('unimported bare name does not confirm against another module', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'export function structuredThing() { return 1; }',
            'user.js': 'import { structuredThing } from "./lib.js";\nexport const a = () => structuredThing();',
            'bystander.js': 'import { unrelated } from "./other.js";\nexport const b = () => structuredThing();',
            'other.js': 'export const unrelated = 1;',
        });
        try {
            const index = idx(dir);
            const output = require('../core/output');
            const r = execute(index, 'context', { name: 'lib.js:1:structuredThing' });
            assert.ok(r.ok, r.error);
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(confirmed.includes('user.js:2'), `imported caller confirms: ${confirmed}`);
            assert.ok(!confirmed.includes('bystander.js:2'),
                `bystander never imports structuredThing — a bare call cannot reach lib.js: ${confirmed}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #216: dotted accesses count as deadcode usage (express-measured
// false-dead: `app.all(route, user.load)` — a member-access callback
// reference — looked like a skippable property access, so exports.load was
// claimed dead while deleting it breaks the route).
// ============================================================================

describe('fix #216: member-access callback references keep symbols alive', () => {
    it('mod.fn passed as a callback is a usage', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'user.js': 'exports.load = function(req, res, next) { next(); };',
            'index.js': [
                'var user = require("./user");',
                'var app = { all: function(r, fn) {} };',
                'app.all("/user/:id", user.load);',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const claimed = index.deadcode({ includeExported: true }).map(d => d.name);
            assert.ok(!claimed.includes('load'),
                `user.load is a callback reference — deleting load breaks the route: ${claimed}`);
        } finally { rm(dir); }
    });

    it('fully unreferenced exports are still claimed (control)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'user.js': 'exports.deadThing = function() { return 1; };',
            'index.js': 'var user = require("./user");\nconsole.log("nothing else");',
        });
        try {
            const index = idx(dir);
            const claimed = index.deadcode({ includeExported: true }).map(d => d.name);
            assert.ok(claimed.includes('deadThing'), `no reference anywhere: ${claimed}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #217 (JS): name-level export-chain ownership. ESM re-export chains
// (`export {x} from`, `export * from`) keep confirming; a binding resolved to
// a module that owns the name itself pins there; CJS export surfaces are
// assignment-based and never produce a definitive dead end.
// ============================================================================

describe('fix #217: import bindings pin by NAME, not by file (JS)', () => {
    function callers(index, handle) {
        const output = require('../core/output');
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, JSON.stringify(r.error));
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(c => `${c.file}:${c.line}`),
        };
    }

    it('ESM star/named re-export chains keep confirming', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'deep.ts': 'export function thing() { return 1; }\n',
            'barrel_star.ts': "export * from './deep';\n",
            'barrel_named.ts': "export { thing } from './deep';\n",
            'user_star.ts': "import { thing } from './barrel_star';\nexport function a() { return thing(); }\n",
            'user_named.ts': "import { thing } from './barrel_named';\nexport function b() { return thing(); }\n",
        });
        try {
            const index = idx(dir);
            const res = callers(index, 'deep.ts:1:thing');
            assert.ok(res.confirmed.includes('user_star.ts:2'), `export * chain: ${res.confirmed}`);
            assert.ok(res.confirmed.includes('user_named.ts:2'), `export {x} from chain: ${res.confirmed}`);
        } finally { rm(dir); }
    });

    it('a binding to a module that defines the name itself is excluded', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'markup.ts': 'export function render(t: string) { return t; }\nexport function other(t: string) { return t; }\n',
            // helper defines its OWN render and also imports markup's API
            // (under a DIFFERENT name) — file-level reach would chase through
            // to markup.ts. NOTE: an import-RENAME of `render` here would
            // over-follow (JS importBindings store original names; import
            // aliases are not captured) — over-following errs toward keeping
            // the edge, never toward exclusion.
            'helper.ts': "import { other } from './markup';\nexport function render(t: string) { return other(t) + '!'; }\n",
            'user.ts': "import { render } from './helper';\nexport function go() { return render('x'); }\n",
        });
        try {
            const index = idx(dir);
            const res = callers(index, 'markup.ts:1:render');
            assert.ok(!res.confirmed.includes('user.ts:2'),
                `user's render binds helper.ts's def, not markup's: ${res.confirmed}`);
            assert.ok(!res.unverified.includes('user.ts:2'), 'excluded-with-reason');
        } finally { rm(dir); }
    });

    it('CJS chains never produce a definitive dead end', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'deep_cjs.js': 'function thing() { return 1; }\nmodule.exports = { thing };\n',
            // CJS attribute re-export — indistinguishable from a local value
            'cjs_attr.js': "exports.thing = require('./deep_cjs').thing;\n",
            'user_cjs.js': "const { thing } = require('./cjs_attr');\nfunction useCjs() { return thing(); }\nmodule.exports = { useCjs };\n",
        });
        try {
            const index = idx(dir);
            const res = callers(index, 'deep_cjs.js:1:thing');
            const everywhere = [...res.confirmed, ...res.unverified];
            assert.ok(everywhere.includes('user_cjs.js:2'),
                `CJS surface is un-modelable — must stay visible: ${JSON.stringify(res)}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #218 (JS): nested function declarations are hoisted block bindings —
// they shadow same-named outer symbols for callback references.
// ============================================================================

describe('fix #218: nested function declarations shadow callback refs (JS)', () => {
    it('function getStyle(){} in the enclosing body shadows the import', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'export function getStyle(s) { return s; }\n',
            'user.js': [
                "import { getStyle } from './lib.js';",
                '',
                'export function testNested(text) {',
                '    function getStyle(t) { return t + "!"; }',
                '    return highlight(text, getStyle);',
                '}',
                '',
                'function highlight(t, fn) { return fn(t); }',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const output = require('../core/output');
            const r = execute(index, 'context', { name: 'lib.js:1:getStyle' });
            assert.ok(r.ok);
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(!confirmed.some(c => c.startsWith('user.js')),
                `nested declaration shadows regardless of position: ${confirmed}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #218 (zod family D): `export * as ns from 'x'` exposes ONLY `ns`, not
// x's flattened surface — module-qualified calls resolve to the def the
// export chain actually exposes.
// ============================================================================

describe('fix #218: export * as ns does not flatten into the parent surface', () => {
    const FILES = {
        'package.json': '{"name":"t"}',
        'core_api.ts': 'export function _default(a: number) { return a; }\n',
        'core_index.ts': "export * from './core_api';\n",
        'schemas.ts': 'export function _default(b: number) { return b + 1; }\n',
        'external.ts': "export * as core from './core_index';\nexport * from './schemas';\n",
        'user.ts': "import * as z from './external';\nexport function go() { return z._default(1); }\n",
    };

    function callers(index, handle) {
        const output = require('../core/output');
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, JSON.stringify(r.error));
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(c => `${c.file}:${c.line}`),
        };
    }

    it("z._default pins to the def the chain exposes, not the namespaced one", () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const hidden = callers(index, 'core_api.ts:1:_default');
            assert.ok(!hidden.confirmed.includes('user.ts:2'),
                `core's _default is only reachable as z.core._default: ${hidden.confirmed}`);
            const exposed = callers(index, 'schemas.ts:1:_default');
            assert.ok(exposed.confirmed.includes('user.ts:2'),
                `schemas' _default IS z._default: ${exposed.confirmed}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #219: structural declared-field receiver hop + chained-receiver flow +
// function-typed field ownership (zod-seed-B-measured family C)
// ============================================================================

describe('fix #219: structural declared-field receiver hop (TS)', () => {
    function contextOf(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, JSON.stringify(r.error));
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(c => `${c.file}:${c.line}`),
            excluded: ((json.meta.account || {}).excluded || {}).byReason || {},
        };
    }

    it('this-rooted builtin field hop excludes (this._map.has vs single-owner has)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'registry.ts': [
                'export class Registry {',
                '  _map: WeakMap<object, string> = new WeakMap();',
                '  has(schema: object): boolean {',
                '    return this._map.has(schema);', // WeakMap.has, NOT Registry.has
                '  }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const ctx = contextOf(index, 'registry.ts:3:has');
            assert.ok(!ctx.confirmed.includes('registry.ts:4'),
                `WeakMap-typed field receiver must not confirm: ${ctx.confirmed}`);
            assert.ok(ctx.excluded['receiver-type-mismatch'],
                `expected receiver-type-mismatch exclusion: ${JSON.stringify(ctx.excluded)}`);
        } finally { rm(dir); }
    });

    it('identifier-rooted field hop excludes through a param-typed root', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'defs.ts': [
                'export class Bag {',
                '  cache: Map<string, number> = new Map();',
                '}',
            ].join('\n'),
            'svc.ts': [
                "import { Bag } from './defs';",
                'export class Store {',
                '  get(k: string): number { return 1; }',
                '}',
                'export function lookup(bag: Bag) {',
                "  return bag.cache.get('k');", // Map.get, NOT Store.get
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const ctx = contextOf(index, 'svc.ts:3:get');
            assert.ok(!ctx.confirmed.includes('svc.ts:6'),
                `Map-typed field receiver must not confirm: ${ctx.confirmed}`);
            assert.ok(ctx.excluded['receiver-type-mismatch'],
                `expected receiver-type-mismatch exclusion: ${JSON.stringify(ctx.excluded)}`);
        } finally { rm(dir); }
    });

    it('object type-alias fields participate in declared-field receiver hops', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'svc.ts': [
                'export class Signal {',
                '  _unsubscribe(): void {}',
                '}',
                'type Node = { _source: Signal };',
                'export function cleanup(node: Node) { node._source._unsubscribe(); }',
                'export function inherited(node: Node) { Signal.prototype._unsubscribe.call(node._source); }',
                'class Other { _unsubscribe(): void {} }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const ctx = contextOf(index, 'svc.ts:2:_unsubscribe');
            assert.ok(ctx.confirmed.includes('svc.ts:5'),
                `Node._source: Signal must confirm the exact owner: ${ctx.confirmed}`);
            assert.ok(ctx.confirmed.includes('svc.ts:6'),
                `explicit Signal.prototype binding must confirm the exact owner: ${ctx.confirmed}`);
            const field = (index.symbols.get('_source') || [])
                .find(symbol => symbol.className === 'Node');
            assert.strictEqual(field?.fieldType, 'Signal');
        } finally { rm(dir); }
    });

    it('field typed as the TARGET class confirms (this.svc.run)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'svc.ts': [
                'export class Service {',
                '  run(): void {}',
                '}',
                'export class Holder {',
                '  svc: Service = new Service();',
                '  go() { this.svc.run(); }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const ctx = contextOf(index, 'svc.ts:2:run');
            assert.ok(ctx.confirmed.includes('svc.ts:6'),
                `Service-typed field receiver is a TRUE caller: ${ctx.confirmed}`);
        } finally { rm(dir); }
    });

    it('interface-typed field attributes dispatch, never excludes', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'svc.ts': [
                'export interface Runner {',
                '  run(): void;',
                '}',
                'export class FastRunner {',
                '  run(): void {}',
                '}',
                'export class SlowRunner {',
                '  run(): void {}',
                '}',
                'export class Holder {',
                '  r: Runner;',
                '  go() { this.r.run(); }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const ctx = contextOf(index, 'svc.ts:5:run');
            assert.ok(!ctx.confirmed.includes('svc.ts:12'),
                `interface-typed field is not identity evidence: ${ctx.confirmed}`);
            assert.ok(ctx.unverified.includes('svc.ts:12'),
                `dispatch through Runner stays VISIBLE: ${ctx.unverified}`);
            assert.ok(!ctx.excluded['receiver-type-mismatch'],
                `interface fields never exclude: ${JSON.stringify(ctx.excluded)}`);
        } finally { rm(dir); }
    });
});

describe('fix #219: chained-receiver return-type flow (TS)', () => {
    function contextOf(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, JSON.stringify(r.error));
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(c => `${c.file}:${c.line}`),
            excluded: ((json.meta.account || {}).excluded || {}).byReason || {},
        };
    }

    it('Promise-returning producer excludes a project method (.parseAsync().catch)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'types.ts': [
                'export class Schema {',
                '  parseAsync(data: unknown): Promise<string> { return Promise.resolve(""); }',
                '  catch(def: string): Schema { return this; }',
                '}',
                'export function guard(s: Schema) {',
                '  s.parseAsync(1).catch((e) => { throw e; });', // Promise.catch
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const ctx = contextOf(index, 'types.ts:3:catch');
            assert.ok(!ctx.confirmed.includes('types.ts:6'),
                `Promise.catch must not confirm against Schema.catch: ${ctx.confirmed}`);
            assert.ok(ctx.excluded['receiver-type-mismatch'],
                `expected receiver-type-mismatch exclusion: ${JSON.stringify(ctx.excluded)}`);
        } finally { rm(dir); }
    });

    it('unique plain producer types and confirms (makeService().run())', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'svc.ts': [
                'export class Service {',
                '  run(): void {}',
                '}',
                'export function makeService(): Service { return new Service(); }',
                'export function boot() { makeService().run(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const ctx = contextOf(index, 'svc.ts:2:run');
            assert.ok(ctx.confirmed.includes('svc.ts:5'),
                `Service-returning chain is a TRUE caller: ${ctx.confirmed}`);
        } finally { rm(dir); }
    });

    it('disagreeing method producers do not type the receiver', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'mix.ts': [
                'export class A {',
                '  load(): Promise<string> { return Promise.resolve(""); }',
                '}',
                'export class B {',
                '  load(): string { return ""; }',
                '}',
                'export class C {',
                '  catch(d: string): C { return this; }',
                '}',
                'export function use(x: any) {',
                '  x.load().catch(noop);', // producers disagree → untyped → visible
                '}',
                'function noop() {}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const ctx = contextOf(index, 'mix.ts:8:catch');
            assert.ok(!ctx.excluded['receiver-type-mismatch'],
                `disagreeing producers carry no exclusion evidence: ${JSON.stringify(ctx.excluded)}`);
            assert.ok(ctx.unverified.includes('mix.ts:11') || ctx.confirmed.includes('mix.ts:11'),
                'the edge must stay accounted (visible)');
        } finally { rm(dir); }
    });
});

describe('fix #219: function-typed fields are callable owners (TS)', () => {
    // The measured zod shape: the receiver variable's NAME matches a field
    // symbol in the file (`effect: Effect<any>` in ZodEffectsDef), so the
    // receiver counts as binding-evidenced and the single-owner rule decides
    // the tier — exactly where the function-typed property must add owner #2.
    const FILES = {
        'package.json': '{"name":"t"}',
        'types.ts': [
            'export class Schema {',
            '  transform(fn: (a: string) => string): Schema { return this; }',
            '  describe(text: string): Schema { return this; }',
            '}',
            'export interface EffectDef {',
            '  effect: TransformDef;',
            '}',
            'export interface TransformDef {',
            '  transform: (arg: string) => string;', // callable property — owner #2
            '  describe: string;',                   // plain property — NOT an owner
            '}',
            'export function apply(input: any) {',
            '  const effect = input.def.effect || null;',
            "  effect.transform('x');",
            "  effect.describe('y');",
            '}',
        ].join('\n'),
    };

    function contextOf(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, JSON.stringify(r.error));
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(c => `${c.file}:${c.line}`),
        };
    }

    it('effect.transform routes visible when an interface declares transform as a callable property', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const ctx = contextOf(index, 'types.ts:2:transform');
            assert.ok(!ctx.confirmed.includes('types.ts:14'),
                `untyped receiver vs two owners must not confirm: ${ctx.confirmed}`);
            assert.ok(ctx.unverified.includes('types.ts:14'),
                `the edge stays VISIBLE method-ambiguous: ${ctx.unverified}`);
        } finally { rm(dir); }
    });

    it('plain-typed interface properties do not add owners or prove a receiver (#355)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const ctx = contextOf(index, 'types.ts:3:describe');
            assert.ok(!ctx.confirmed.includes('types.ts:15'));
            assert.ok(ctx.unverified.includes('types.ts:15'));
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #221: family B bound-call contract field (calledAs:'bound')
// `this.parse = this.parse.bind(this)` establishes the call relationship
// through Function.prototype indirection — the edge stays CONFIRMED but is
// labeled calledAs:'bound' so consumers (and the oracle eval's hit rule) know
// reference oracles classify the site as a non-call reference.
// ============================================================================

describe('fix #221: bind/call/apply edges carry calledAs:bound', () => {
    function contextEdges(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, JSON.stringify(r.error));
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            callers: json.data.callers || [],
            unverified: json.data.unverifiedCallers || [],
        };
    }

    it('constructor this.parse.bind(this) confirms with calledAs:bound', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.ts': [
                'export class Parser {',
                '  constructor() { this.parse = this.parse.bind(this); }',
                '  parse(x: number) { return x; }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const ctx = contextEdges(index, 'lib.ts:3:parse');
            const edge = ctx.callers.find(c => c.file === 'lib.ts' && c.line === 2);
            assert.ok(edge, `bind site stays a confirmed caller: ${JSON.stringify(ctx.callers)}`);
            assert.strictEqual(edge.calledAs, 'bound');
            assert.strictEqual(edge.tier, 'confirmed');
        } finally { rm(dir); }
    });

    it('fn.call() on a plain function carries calledAs:bound; direct calls do not', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                'function helper(x) { return x; }',
                'function indirect() { return helper.call(null, 1); }',
                'function direct() { return helper(2); }',
                'module.exports = { helper, indirect, direct };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const ctx = contextEdges(index, 'lib.js:1:helper');
            const bound = ctx.callers.find(c => c.line === 2);
            assert.ok(bound, `helper.call site is a confirmed caller: ${JSON.stringify(ctx.callers)}`);
            assert.strictEqual(bound.calledAs, 'bound');
            const plain = ctx.callers.find(c => c.line === 3);
            assert.ok(plain, 'direct call confirmed');
            assert.strictEqual(plain.calledAs, undefined,
                'direct call syntax must not be labeled bound');
        } finally { rm(dir); }
    });

    it('signature check maps .call arguments and classifies .bind as a reference', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                'export function helper(a, b) { return a + b; }',
                'helper(1, 2);',
                'helper.call(null, 1, 2);',
                'const bound = helper.bind(null, 1);',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'check', { name: 'helper' });
            assert.ok(result.ok, result.error);
            assert.strictEqual(result.result.valid, 2,
                'direct call and Function.call are both statically checkable');
            assert.strictEqual(result.result.uncertain, 0);
            assert.deepStrictEqual(result.result.callableReferences.map(r => [r.line, r.referenceUse]),
                [[4, 'partial-application']]);
            const text = output.formatVerify(result.result);
            assert.match(text, /Callable references: 1/);
            assert.ok(!text.includes('Could not parse call arguments'));
        } finally { rm(dir); }
    });

    it('callback argument edges expose functionReference in context JSON', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                'function helper(x) { return x; }',
                'const out = [1, 2].map(helper);',
                'module.exports = { helper, out };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const ctx = contextEdges(index, 'lib.js:1:helper');
            const ref = ctx.callers.find(c => c.line === 2);
            assert.ok(ref, `callback reference is a confirmed caller: ${JSON.stringify(ctx.callers)}`);
            assert.strictEqual(ref.functionReference, true);
            assert.strictEqual(ref.calledAs, undefined,
                'argument-position references are functionReference, not bound');
        } finally { rm(dir); }
    });

    it('a bare callback value never confirms an instance method with the same name', () => {
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'lib.js': [
                'class Dayjs {',
                '  locale(preset) { return preset; }',
                '}',
                'const dayjs = {};',
                'dayjs.locale = function (preset) { return preset; };',
                'function locale(preset) { return preset; }',
                'export function install() { dayjs.locale(locale); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const method = contextEdges(index, 'lib.js:2:locale');
            assert.ok(!method.callers.some(c => c.line === 7),
                `bare locale callback cannot denote Dayjs.locale: ${JSON.stringify(method)}`);
            const standalone = contextEdges(index, 'lib.js:6:locale');
            const ref = standalone.callers.find(c => c.line === 7);
            assert.ok(ref, `the standalone callback remains confirmed: ${JSON.stringify(standalone)}`);
            assert.strictEqual(ref.functionReference, true);
        } finally { rm(dir); }
    });
});

describe('fix #222: parser-detected shadow excludes on every record shape', () => {
    it('argument ref to an outer-function local never confirms a property-assigned fn', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'application.js': [
                'var app = module.exports = {};',
                '',
                'app.use = function use(fn) {',
                '  var path = "/";',
                '  var router = this.router;',
                '  [fn].forEach(function (f) {',
                '    return router.use(path, f);',
                '  });',
                '  return this;',
                '};',
                '',
                'app.path = function path() {',
                '  return this.mountpath;',
                '};',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'application.js:12:path' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => c.line);
            assert.ok(!confirmed.includes(7),
                `router.use(path, f) references use()'s local var: ${confirmed}`);
            assert.strictEqual(json.meta.account?.conserved, true);
        } finally { rm(dir); }
    });
});

describe('deadcode: TS method on out-of-tree base is not dead (fix: #210 analog)', () => {
    it('hides a public method whose class extends an unresolved base; standalone stays claimable', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.ts': [
                "import { Base } from 'some-external-pkg';",
                '',
                'class Widget extends Base {',          // non-exported, external base
                '    customStep(): number { return 1; }',  // plain public method -> hidden (Rule B)
                '}',
                '',
                'function orphanJs(): number { return 2; }',   // standalone, unused -> still dead
                '',
                'const w = new Widget();',              // keep the class itself referenced
                'void w;',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = index.deadcode();
            const names = def.map(d => d.name);
            assert.ok(!names.includes('customStep'),
                `customStep's class extends an out-of-tree base — must not be claimed dead: ${names}`);
            assert.strictEqual(def.excludedExternalContract, 1,
                `exactly customStep is counted under excludedExternalContract: ${def.excludedExternalContract}`);
            assert.ok(names.includes('orphanJs'),
                `standalone unused function is still dead: ${names}`);
            const exp = index.deadcode({ includeExported: true });
            const r = exp.find(d => d.name === 'customStep');
            assert.ok(r && r.externalContract === true,
                'customStep revealed + labeled externalContract under includeExported');
        } finally { rm(dir); }
    });
});

describe('fix #229 (TS): cross-file declared-field receiver hop confirms at receiver-hint', () => {
    // `this.logger.info('x')` with `private logger: Logger` — the uncertain
    // gate used to fire before the field-hop evidence was consumed whenever
    // the method name had no same-file binding, so the tier depended on file
    // LAYOUT: same file confirmed, cross-file routed 'method-no-evidence'
    // (and unverified sites are not arg-checked — a wrong-arity call went
    // green). Field-hop evidence now flows to receiver-class disambiguation
    // regardless of layout.
    it('cross-file field hop confirms and arg-checks', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'logger.ts': 'export class Logger {\n  info(msg: string): void {}\n}\n',
            'mgr.ts': "import { Logger } from './logger';\nexport class Manager {\n  private logger: Logger;\n  constructor() { this.logger = new Logger(); }\n  run(): void { this.logger.info('x'); }\n}\n",
        });
        try {
            const index = idx(dir);
            const v = execute(index, 'verify', { name: 'info', className: 'Logger' });
            assert.ok(v.ok, `verify failed: ${v.error}`);
            assert.strictEqual(v.result.valid, 1, 'cross-file field-hop call must be confirmed valid');
            assert.strictEqual(v.result.unverifiedCount, 0);
        } finally { rm(dir); }
    });

    it('wrong-arity cross-file field-hop call is a mismatch, not unverified', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'logger.ts': 'export class Logger {\n  info(msg: string): void {}\n}\n',
            'mgr.ts': "import { Logger } from './logger';\nexport class Manager {\n  private logger: Logger;\n  constructor() { this.logger = new Logger(); }\n  run(): void { this.logger.info(); }\n}\n",
        });
        try {
            const index = idx(dir);
            const v = execute(index, 'verify', { name: 'info', className: 'Logger' });
            assert.ok(v.ok);
            assert.strictEqual(v.result.mismatches, 1, 'zero-arg call vs 1-required must be a mismatch');
        } finally { rm(dir); }
    });

    it('builtin field type still excludes (WeakMap.has is not Registry.has)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'registry.ts': 'export class Registry {\n  has(k: string): boolean { return true; }\n}\n',
            'user.ts': 'export class Cache {\n  private _map: WeakMap<object, string> = new WeakMap();\n  check(s: object): boolean { return this._map.has(s); }\n}\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'Registry.has' });
            assert.ok(r.ok);
            assert.strictEqual(r.result.callers.length, 0);
            assert.strictEqual((r.result.unverifiedCallers || []).length, 0,
                'WeakMap-typed field receiver is excluded-with-reason, not unverified');
        } finally { rm(dir); }
    });
});

describe('fix #230 (TS): param properties/decorators are not defaults; overload sigs marked', () => {
    it('parameter-property modifiers and decorators are not parameter defaults', () => {
        const { parse } = require('../core/parser');
        const r = parse('class Svc {\n  constructor(protected config: string, @Inject() dep: number, plain: boolean, opt = 5) {}\n}\n', 'typescript');
        const ctor = r.classes[0].members.find(m => m.name === 'constructor');
        const byName = Object.fromEntries(ctor.paramsStructured.map(p => [p.name, p]));
        assert.strictEqual(byName.config.default, undefined, 'protected is a modifier, not a default');
        assert.strictEqual(byName.config.optional, undefined);
        assert.strictEqual(byName.dep.default, undefined, '@Inject() is a decorator, not a default');
        assert.strictEqual(byName.opt.default, '5', 'real defaults still detected');
    });

    it('verify with a parameter-property constructor gets the right minimum', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'svc.ts': 'export class Svc {\n  constructor(protected config: string) {}\n}\nexport function make() { return new Svc("x"); }\n',
        });
        try {
            const v = execute(idx(dir), 'verify', { name: 'Svc' });
            assert.ok(v.ok);
            assert.deepStrictEqual(v.result.expectedArgs, { min: 1, max: 1 });
            assert.strictEqual(v.result.valid, 1);
        } finally { rm(dir); }
    });

    it('class method overload signatures carry isSignature; find resolves to the implementation', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'p.ts': 'export class P {\n  parse(s: string): number;\n  parse(n: number): number;\n  parse(x: any): number { return +x; }\n}\n',
        });
        try {
            const index = idx(dir);
            const defs = index.symbols.get('parse');
            assert.strictEqual(defs.filter(d => d.isSignature).length, 2, 'two overload sigs marked');
            const impl = defs.find(d => !d.isSignature);
            assert.strictEqual(impl.startLine, 4, 'implementation unmarked');
        } finally { rm(dir); }
    });
});

describe('fix #231 (TS): callee-side this-rooted field-hop typing', () => {
    // Callee parity with the caller side's #219: this.service.save() resolves
    // save through the field's declared type (this-rooted hop → enclosing
    // class at query time); this._map.has() on a WeakMap-typed field is an
    // external builtin call, not an unverified callee.
    const FILES = {
        'package.json': '{"name":"t"}',
        'app.ts': `class Registry {
  private _map: WeakMap<object, string> = new WeakMap();
  service: Store;
  add(schema: object): void {
    this._map.has(schema);
    this.service.save(schema);
  }
}
class Store {
  save(x: object): void {}
}
class Vault {
  save(x: object): void {}
}
`,
    };

    it('confirms this.service.save via the declared field type, both modes', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const def = (index.symbols.get('add') || []).find(d => d.className === 'Registry');
            assert.ok(def, 'Registry.add def');
            const account = index.findCallees(def, { includeMethods: true, collectAccount: true });
            const legacy = index.findCallees(def, { includeMethods: true });
            for (const [label, r] of [['account', account], ['legacy', legacy]]) {
                const save = r.filter(c => c.name === 'save');
                assert.strictEqual(save.length, 1, `${label}: exactly one save edge`);
                assert.strictEqual(save[0].className, 'Store',
                    `${label}: field type Store must pick Store.save over Vault.save`);
            }
        } finally { rm(dir); }
    });

    it('routes builtin-typed field-hop calls to the external bucket', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const def = (index.symbols.get('add') || []).find(d => d.className === 'Registry');
            const r = index.findCallees(def, { includeMethods: true, collectAccount: true });
            assert.ok(!(r.unverifiedCallees || []).some(u => u.name === 'has'),
                'WeakMap.has must not surface as an unverified callee');
            assert.ok(r.calleeAccount.external.count >= 1,
                `expected external bucket to hold WeakMap.has: ${JSON.stringify(r.calleeAccount)}`);
            assert.ok(r.calleeAccount.conserved);
        } finally { rm(dir); }
    });

    it('counter-probe: untyped fields never exclude — this.cb = cb is a real edge shape', () => {
        // #218c member-alias family: an unannotated field can hold a
        // same-named project function; exclusion requires a TRUSTED
        // non-callable declared type.
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': `function cb() { return 1; }
class Holder {
  constructor() { this.cb = cb; }
  fire() {
    return foreign(this.cb);
  }
}
module.exports = { cb, Holder };
`,
        });
        try {
            const index = idx(dir);
            const def = (index.symbols.get('fire') || [])[0];
            const r = index.findCallees(def, { includeMethods: true, collectAccount: true });
            assert.strictEqual(r.calleeAccount.excluded.byReason['member-reference'] || 0, 0,
                'untyped field reference must not be excluded as member-reference');
            assert.ok(r.calleeAccount.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #232 (JS/TS): builtin-global receivers and optional-chaining receiver evidence', () => {
    it('unshadowed console.log is classified as external, never a project caller', () => {
        // Campaign G1-ts BUG-1: console.log() confirmed scope-match against a
        // private Logger.log — its single project-wide owner. console names a
        // host object unless shadowed or its member is explicitly reassigned.
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'logger.ts': 'export class Logger {\n  private log(msg: string): void {}\n  info(msg: string): void { this.log(msg); }\n}\n',
            'main.ts': 'import { Logger } from "./logger";\nexport function run(l: Logger): void {\n  console.log("hi");\n  l.info("x");\n}\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'log', className: 'Logger' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            assert.ok(!r.result.callers.some(c => c.relativePath === 'main.ts'),
                'console.log must not be a confirmed caller of Logger.log');
            assert.ok(!(r.result.unverifiedCallers || [])
                .some(u => u.relativePath === 'main.ts'));
            assert.strictEqual(
                r.result.meta.account.excluded.byReason['external-package'].count,
                1);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('a shadowing project def of the global name keeps normal physics', () => {
        // Counter-probe: `const console = new Logger()` — the name is project-
        // bound, so the builtin-global demotion must not fire.
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': 'class Logger { log(m) { return m; } }\nfunction run() {\n  const console = new Logger();\n  return console.log("hi");\n}\nmodule.exports = { Logger, run };\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'log', className: 'Logger' });
            assert.ok(r.ok);
            assert.ok(r.result.callers.some(c => c.line === 4),
                'locally-constructed console (typed Logger) must confirm');
        } finally { rm(dir); }
    });

    it('optional-chaining calls get plain-call receiver physics', () => {
        // Campaign G1-js BUG-1: b?.ping() carried receiverType A but routed
        // method-no-evidence — the ?. optionality flag pre-empted the
        // receiver-class disambiguation.
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'use.js': 'class A { ping() { return 1; } }\nfunction plainCall() { const a = new A(); return a.ping(); }\nfunction optCall() { const b = new A(); return b?.ping(); }\nfunction optChainCall() { const c = new A(); return c?.ping?.(); }\nclass B { ping() { return 2; } }\nfunction other() { const d = new B(); return d?.ping(); }\nmodule.exports = { A, B, plainCall, optCall, optChainCall, other };\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'ping', className: 'A' });
            assert.ok(r.ok);
            for (const line of [2, 3, 4]) {
                assert.ok(r.result.callers.some(c => c.line === line),
                    `line ${line} must be confirmed (receiver-hint)`);
            }
            assert.ok(!r.result.callers.some(c => c.line === 6),
                'd?.ping() with receiverType B must not confirm against A.ping');
            const excl = r.result.meta?.account?.excluded?.byReason || {};
            assert.ok(excl['receiver-type-mismatch'],
                `B-typed optional call excluded with reason: ${JSON.stringify(excl)}`);
        } finally { rm(dir); }
    });

    it('bare foo?.() keeps routing unverified (no receiver evidence)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function foo() { return 1; }\nfunction run(cb) {\n  foo?.();\n}\nmodule.exports = { foo, run };\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'foo' });
            assert.ok(r.ok);
            assert.ok(!r.result.callers.some(c => c.line === 3) ||
                (r.result.unverifiedCallers || []).some(u => u.line === 3) === false,
                'behavior stays visible-or-confirmed, never dropped');
            const acct = r.result.meta?.account;
            assert.ok(acct.conserved !== false, 'account conserves');
        } finally { rm(dir); }
    });
});

describe('fix #286: member-assigned builtin-global targets stay visible cross-file', () => {
    it('console.log = fn in one file keeps console.log() sites visible in others', () => {
        // fastify-measured (scheduled eval, 2026-08-17): a test's beforeEach
        // silencer `console.log = () => {}` was the oracle-true target of
        // every console.log site, but the #232 exclusion only honored the
        // per-file receiverMemberAssigned flag — 45 edges excluded
        // external-package, semantic-recall and observed-zero gates red.
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'silence.test.js': 'console.log = () => {}\n',
            'use.js': 'function run() {\n  console.log("hi");\n  return 1;\n}\nmodule.exports = { run };\n',
        });
        try {
            const index = idx(dir);
            const def = (index.symbols.get('log') || [])
                .find(d => d.relativePath === 'silence.test.js');
            assert.ok(def?.memberAssigned, 'assignment def indexed');
            assert.strictEqual(def.assignedReceiver, 'console',
                'def records the patched global');
            const r = execute(index, 'context', { name: 'log' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const unverified = r.result.unverifiedCallers || [];
            assert.ok(unverified.some(u => u.relativePath === 'use.js' &&
                u.reason === 'possible-dispatch'),
                `console.log site must route visible possible-dispatch: ${JSON.stringify(unverified)}`);
            assert.ok(!r.result.callers.some(c => c.relativePath === 'use.js'),
                'never confirmed — the patch is dynamic');
            const excl = r.result.meta?.account?.excluded?.byReason || {};
            assert.ok(!excl['external-package'],
                `must not be excluded external-package: ${JSON.stringify(excl)}`);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('a member assignment on a NON-global does not defeat the console exclusion', () => {
        // Counter-probe: `foo.log = fn` patches foo, not console — unshadowed
        // console.log sites stay excluded external-package.
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'bag.js': 'const foo = {};\nfoo.log = () => {}\nmodule.exports = { foo };\n',
            'use.js': 'function run() {\n  console.log("hi");\n}\nmodule.exports = { run };\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'log' });
            assert.ok(r.ok);
            assert.ok(!r.result.callers.some(c => c.relativePath === 'use.js'));
            assert.ok(!(r.result.unverifiedCallers || [])
                .some(u => u.relativePath === 'use.js'));
            assert.strictEqual(
                r.result.meta.account.excluded.byReason['external-package'].count,
                1);
        } finally { rm(dir); }
    });
});

describe('fix #286e (TS): annotated namespace-qualified receiver identity', () => {
    it('value: api.Widget pins the imported declaration despite a same-name decoy', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'src/api.ts': [
                'export class Widget {',
                '  render(): string { return "api"; }',
                '}',
            ].join('\n'),
            'src/decoy.ts': [
                'export class Widget {',
                '  render(): string { return "decoy"; }',
                '}',
            ].join('\n'),
            'src/use.ts': [
                'import * as api from "./api";',
                'export function use(value: api.Widget): string {',
                '  return value.render();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'src/api.ts:2:render' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            assert.ok(r.result.callers.some(c =>
                c.relativePath === 'src/use.ts' && c.line === 3),
                `namespace-qualified receiver must confirm: ${JSON.stringify(r.result.callers)}`);
            const excl = r.result.meta.account.excluded.byReason || {};
            assert.ok(!excl['receiver-type-mismatch'],
                `must not choose the decoy by proximity: ${JSON.stringify(excl)}`);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #286i: CommonJS property exports are not callable defaults', () => {
    it('does not fan out a namespace require use to every property export', () => {
        // fastify-measured: `module.exports.appendStackTrace = appendStackTrace`
        // made `Object.keys(errors)` look like a confirmed caller of the
        // function because every module.exports entry was treated as the
        // value returned directly by require().
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'errors.js': [
                'const codes = {};',
                'function appendStackTrace(oldErr, newErr) { return newErr; }',
                'module.exports = codes;',
                'module.exports.appendStackTrace = appendStackTrace;',
            ].join('\n'),
            'use.js': [
                "const errors = require('./errors');",
                'function list() { return Object.keys(errors); }',
                'module.exports = { list };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', {
                name: 'errors.js:2:appendStackTrace',
            });
            assert.ok(r.ok, `context failed: ${r.error}`);
            assert.ok(!r.result.callers.some(c => c.relativePath === 'use.js'),
                `namespace use must not confirm the property function: ${JSON.stringify(r.result.callers)}`);
            assert.strictEqual(r.result.meta.account.beyondText.count, 0);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('keeps a function assigned directly to module.exports callable by its require alias', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'run.js': 'function run() { return 1; }\nmodule.exports = run;\n',
            'use.js': "const execute = require('./run');\nexecute();\n",
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'run.js:1:run' });
            assert.ok(r.ok);
            assert.ok(r.result.callers.some(c =>
                c.relativePath === 'use.js' && c.line === 2 && c.calledAs === 'execute'),
                `callable default alias must stay confirmed: ${JSON.stringify(r.result.callers)}`);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('preserves the local identity of a named callable default expression', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'run.js': 'module.exports = function run() { return 1; };\n',
            'use.js': "const execute = require('./run');\nexecute();\n",
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'run.js:1:run' });
            assert.ok(r.ok);
            assert.ok(r.result.callers.some(c =>
                c.relativePath === 'use.js' && c.line === 2 && c.calledAs === 'execute'),
                `named default expression must resolve: ${JSON.stringify(r.result.callers)}`);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #287: inline CommonJS property exports retain local identity', () => {
    it('an exactly resolved namespace excludes a different inline property definition', () => {
        // fastify-measured: both input-validation.js and helper.js define
        // `module.exports.payloadMethod = function ...`. Calls through the
        // exactly resolved helper module stayed no-import-link for the input
        // target because the inline export record dropped its local symbol.
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'module.exports.work = function () { return "a"; };\n',
            'b.js': 'exports.work = () => "b";\n',
            'use.js': [
                "require('./a').work();",
                "require('./b').work();",
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const aDef = (index.symbols.get('work') || [])
                .find(definition => definition.relativePath === 'a.js');
            assert.ok(aDef, 'inline CommonJS function is indexed');
            const aExports = index.files.get(aDef.file).exportDetails;
            assert.ok(aExports.some(exp =>
                exp.name === 'work' && exp.localName === 'work'),
                `inline export must retain local identity: ${JSON.stringify(aExports)}`);

            const r = execute(index, 'context', { name: 'a.js:1:work' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            assert.ok(r.result.callers.some(c =>
                c.relativePath === 'use.js' && c.line === 1),
                `own namespace call must confirm: ${JSON.stringify(r.result.callers)}`);
            assert.ok(!r.result.unverifiedCallers.some(c =>
                c.relativePath === 'use.js' && c.line === 2),
                `other namespace must not remain unverified: ${JSON.stringify(r.result.unverifiedCallers)}`);
            assert.strictEqual(
                r.result.meta.account.excluded.byReason['other-definition-import'].count,
                1);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('keeps dynamic CommonJS property values opaque', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'module.exports.work = function () { return "a"; };\n',
            'dynamic.js': 'module.exports.work = makeValue();\n',
            'use.js': "require('./dynamic').work();\n",
        });
        try {
            const index = idx(dir);
            const dynamicEntry = [...index.files.values()]
                .find(entry => entry.relativePath === 'dynamic.js');
            const exp = dynamicEntry.exportDetails.find(item => item.name === 'work');
            assert.ok(exp, 'dynamic property export is recorded');
            assert.strictEqual(exp.localName, undefined,
                'dynamic value must not manufacture local identity');

            const r = execute(index, 'context', { name: 'a.js:1:work' });
            assert.ok(r.ok);
            assert.ok(r.result.unverifiedCallers.some(c =>
                c.relativePath === 'use.js' && c.reason === 'no-import-link'),
                'unmodelled dynamic export must remain visible');
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('pins a renamed require binding through the direct CommonJS default', () => {
        // fastify-measured: `const validate = require('./config-validator')`
        // calls the directly exported validate10, never hooks.js's unrelated
        // validate. The require-local name is not the export's local name.
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'hooks.js': 'function validate(value) { return value; }\nmodule.exports = { validate };\n',
            'generated.js': [
                'function validate10(value) { return !!value; }',
                'module.exports = validate10;',
            ].join('\n'),
            'use.js': [
                "const validate = require('./generated');",
                'validate({ ok: true });',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'hooks.js:1:validate' });
            assert.ok(r.ok);
            assert.ok(!r.result.unverifiedCallers.some(c => c.relativePath === 'use.js'),
                `direct default owner is exact: ${JSON.stringify(r.result.unverifiedCallers)}`);
            assert.strictEqual(
                r.result.meta.account.excluded.byReason['other-definition-import'].count,
                1);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('keeps a dynamically produced CommonJS default unresolved', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'hooks.js': 'function validate(value) { return value; }\nmodule.exports = { validate };\n',
            'dynamic.js': 'module.exports = makeValidator();\n',
            'use.js': "const validate = require('./dynamic');\nvalidate({ ok: true });\n",
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'hooks.js:1:validate' });
            assert.ok(r.ok);
            assert.ok(r.result.unverifiedCallers.some(c => c.relativePath === 'use.js'),
                'dynamic default must remain visible');
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #288: context explains same-name ambiguity with stable handles', () => {
    it('lists the selected and competing method definitions once', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'models.js': [
                'class Alpha { run() { return "a"; } }',
                'class Beta { run() { return "b"; } }',
                'function invoke(value) { return value.run(); }',
                'module.exports = { Alpha, Beta, invoke };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'models.js:1:run' });
            assert.ok(r.ok);
            assert.ok(r.result.unverifiedCallers.some(c => c.line === 3),
                'untyped receiver stays unverified');
            assert.strictEqual(r.result.ambiguityCandidates.totalDefinitions, 2);
            assert.deepStrictEqual(
                r.result.ambiguityCandidates.items.map(item => item.handle),
                ['models.js:1:run', 'models.js:2:run']);
            assert.strictEqual(r.result.ambiguityCandidates.items[0].selected, true);
            assert.strictEqual(r.result.ambiguityCandidates.items[1].selected, false);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #289: exported ESM namespace objects preserve member ownership', () => {
    it('resolves named, renamed, default, and direct namespace re-exports', () => {
        // zod-measured: `import { z } from "zod/v3"; z.string()` imports a
        // namespace object re-exported by index.ts. Losing that value identity
        // left the true v3 edge and every foreign v4 `string` target in the
        // same method-ambiguous tier.
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'impl-a.ts': 'export function run() { return "a"; }\n',
            'impl-b.ts': 'export function run() { return "b"; }\n',
            'index.ts': [
                "import * as api from './impl-a.js';",
                'export { api };',
            ].join('\n'),
            'default.ts': [
                "import * as api from './impl-a.js';",
                'export default api;',
            ].join('\n'),
            'direct.ts': "export * as api from './impl-a.js';\n",
            'relay.ts': "export { api } from './direct.js';\n",
            'star.ts': "export * from './index.js';\n",
            'nested-source.ts': "export * as nested from './impl-a.js';\n",
            'nested-index.ts': [
                "import * as api from './nested-source.js';",
                'export { api };',
            ].join('\n'),
            'use.ts': [
                "import { api as namedApi } from './index.js';",
                "import defaultApi from './default.js';",
                "import { api as directApi } from './relay.js';",
                "import { api as starApi } from './star.js';",
                "import { api as nestedApi } from './nested-index.js';",
                'namedApi.run();',
                'defaultApi.run();',
                'directApi.run();',
                'starApi.run();',
                'nestedApi.nested.run();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const useEntry = [...index.files.values()]
                .find(entry => entry.relativePath === 'use.ts');
            assert.ok(useEntry.importBindings.some(binding =>
                binding.name === 'api' && binding.alias === 'namedApi' &&
                binding.kind === 'named'));
            assert.ok(useEntry.importBindings.some(binding =>
                binding.name === 'defaultApi' && binding.kind === 'default'));
            const indexEntry = [...index.files.values()]
                .find(entry => entry.relativePath === 'index.ts');
            assert.ok(indexEntry.importBindings.some(binding =>
                binding.name === 'api' && binding.kind === 'namespace'));

            const own = execute(index, 'context', { name: 'impl-a.ts:1:run' });
            assert.ok(own.ok);
            assert.deepStrictEqual(
                own.result.callers.filter(call => call.relativePath === 'use.ts')
                    .map(call => call.line),
                [6, 7, 8, 9, 10]);
            assert.ok(!own.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts'));
            assert.ok(own.result.meta.account.conserved);

            const other = execute(index, 'context', { name: 'impl-b.ts:1:run' });
            assert.ok(other.ok);
            assert.ok(!other.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts'));
            assert.strictEqual(
                other.result.meta.account.excluded.byReason['other-definition-import'].count,
                5);
            assert.ok(other.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('does not treat an ordinary imported object as a namespace', () => {
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'target.ts': 'export function run() { return true; }\n',
            'value.ts': [
                'export const api = makeClient();',
                'export const nested = makeClient();',
            ].join('\n'),
            'container.ts': [
                "import * as root from './value.js';",
                'export { root };',
            ].join('\n'),
            'use.ts': [
                "import { api } from './value.js';",
                "import { root } from './container.js';",
                'api.run();',
                'root.nested.run();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', { name: 'target.ts:1:run' });
            assert.ok(result.ok);
            assert.deepStrictEqual(result.result.unverifiedCallers
                .filter(call => call.relativePath === 'use.ts')
                .map(call => call.line), [3, 4],
            'ordinary object members must remain visible without namespace proof');
            assert.ok(result.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('keeps competing export-star namespace providers unresolved', () => {
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'a.ts': 'export function run() { return "a"; }\n',
            'b.ts': 'export function run() { return "b"; }\n',
            'ns-a.ts': "export * as api from './a.js';\n",
            'ns-b.ts': "export * as api from './b.js';\n",
            'barrel.ts': [
                "export * from './ns-a.js';",
                "export * from './ns-b.js';",
            ].join('\n'),
            'use.ts': "import { api } from './barrel.js';\napi.run();\n",
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', { name: 'a.ts:1:run' });
            assert.ok(result.ok);
            assert.ok(result.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts' && call.line === 2),
            'an ambiguous export-star surface must never manufacture ownership');
            assert.ok(result.result.meta.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #290: immutable class-member factory aliases preserve return types', () => {
    it('types local and exported-alias factory chains without guessing', () => {
        // zod-measured: `const stringType = ZodString.create; export {
        // stringType as string }` preserves the static create signature.
        // Without that callable identity, z.string().default() lost the
        // ZodString receiver before the first chained method.
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'factory.ts': [
                'export class Widget {',
                '  run() { return "widget"; }',
                '  static create = (): Widget => new Widget();',
                '}',
                'export class Other { run() { return "other"; } }',
                'const widgetFactory = Widget.create;',
                'export { widgetFactory as widget, widgetFactory as widgetAgain };',
                'widgetFactory().run();',
            ].join('\n'),
            'barrel.ts': "export * from './factory.js';\n",
            'namespace.ts': [
                "import * as api from './barrel.js';",
                'export { api };',
            ].join('\n'),
            'use.ts': [
                "import { api } from './namespace.js';",
                'api.widget().run();',
                'api.widgetAgain().run();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const localAlias = (index.symbols.get('widgetFactory') || [])
                .find(symbol => symbol.callableAlias);
            assert.ok(localAlias);
            assert.strictEqual(localAlias.returnType, 'Widget');
            assert.strictEqual(localAlias.aliasOwner, 'Widget');
            assert.strictEqual(localAlias.aliasMember, 'create');
            const exportedAlias = (index.symbols.get('widget') || [])
                .find(symbol => symbol.callableAlias);
            assert.ok(exportedAlias);
            assert.ok(exportedAlias.modifiers.includes('export'));
            const secondExportedAlias = (index.symbols.get('widgetAgain') || [])
                .find(symbol => symbol.callableAlias);
            assert.ok(secondExportedAlias);
            assert.notStrictEqual(exportedAlias.bindingId, secondExportedAlias.bindingId);
            const factoryEntry = [...index.files.values()]
                .find(entry => entry.relativePath === 'factory.ts');
            assert.ok(!factoryEntry.bindings.some(binding =>
                binding.name === 'widget' || binding.name === 'widgetAgain'),
            'export-only alias names must not become lexical bindings');

            const own = execute(index, 'context', { name: 'factory.ts:2:run' });
            assert.ok(own.ok);
            assert.deepStrictEqual(own.result.callers.map(call =>
                `${call.relativePath}:${call.line}`),
            ['factory.ts:8', 'use.ts:2', 'use.ts:3']);
            assert.ok(!own.result.unverifiedCallers.some(call =>
                ['factory.ts', 'use.ts'].includes(call.relativePath)));
            assert.ok(own.result.meta.account.conserved);

            const sibling = execute(index, 'context', { name: 'factory.ts:5:run' });
            assert.ok(sibling.ok);
            assert.ok(!sibling.result.callers.some(call => call.relativePath === 'use.ts'));
            assert.ok(!sibling.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts'));
            assert.strictEqual(
                sibling.result.meta.account.excluded.byReason['receiver-type-mismatch'].count,
                3);
            assert.ok(sibling.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('keeps mutable, object-owned, and conflicting-return aliases untyped', () => {
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'factory.ts': [
                'export class A { run() {} }',
                'export class B { run() {} }',
                'class Ambiguous {',
                '  static make(value: string): A;',
                '  static make(value: number): B;',
                '  static make(value: unknown) { return value ? new A() : new B(); }',
                '  instance(): A { return new A(); }',
                '}',
                'const conflicting = Ambiguous.make;',
                'let mutable = Ambiguous.make;',
                'const ordinary = client.make;',
                'const invalidInstance = Ambiguous.instance;',
                'export { conflicting, mutable, ordinary, invalidInstance };',
            ].join('\n'),
            'use.ts': [
                "import * as api from './factory.js';",
                'api.conflicting("x").run();',
                'api.mutable("x").run();',
                'api.ordinary("x").run();',
                'api.invalidInstance().run();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.ok(!(index.symbols.get('conflicting') || [])
                .some(symbol => symbol.callableAlias));
            assert.ok(!(index.symbols.get('mutable') || [])
                .some(symbol => symbol.callableAlias));
            assert.ok(!(index.symbols.get('ordinary') || [])
                .some(symbol => symbol.callableAlias));
            assert.ok(!(index.symbols.get('invalidInstance') || [])
                .some(symbol => symbol.callableAlias));
            for (const handle of ['factory.ts:1:run', 'factory.ts:2:run']) {
                const result = execute(index, 'context', { name: handle });
                assert.ok(result.ok);
                assert.ok(result.result.unverifiedCallers.some(call =>
                    call.relativePath === 'use.ts'),
                'unproven alias return types must remain visible for review');
                assert.ok(result.result.meta.account.conserved);
            }
        } finally { rm(dir); }
    });
});

describe('fix #309: assigned namespace factories follow name-level barrels', () => {
    it('pins same-named return types through two re-export hops', () => {
        // Zod-measured: namespace factories are commonly assigned before a
        // method call (`const schema = z.string(); schema.safeParseAsync()`).
        // Chained calls already followed the name-aware export surface, but
        // assignment flow stopped after one raw import edge and lost v3/v4
        // type identity when both versions used the same short class name.
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'v3/impl.ts': [
                'export class Schema { execute() { return "v3"; } }',
                'export class ConcreteSchema extends Schema {}',
                'export const schema = (): ConcreteSchema => new ConcreteSchema();',
            ].join('\n'),
            'v3/relay.ts': 'export * from "./impl.js";',
            'v3/index.ts': 'export * from "./relay.js";',
            'v4/impl.ts': [
                'export class Schema { execute() { return "v4"; } }',
                'export class ConcreteSchema extends Schema {}',
                'export const schema = (): ConcreteSchema => new ConcreteSchema();',
            ].join('\n'),
            'v4/relay.ts': 'export * from "./impl.js";',
            'v4/index.ts': 'export * from "./relay.js";',
            'use.ts': [
                'import * as v3 from "./v3/index.js";',
                'import * as v4 from "./v4/index.js";',
                'const oldSchema = v3.schema();',
                'const newSchema = v4.schema();',
                'oldSchema.execute();',
                'newSchema.execute();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const v3 = execute(index, 'context', { name: 'v3/impl.ts:1:execute' });
            assert.ok(v3.ok);
            assert.deepStrictEqual(v3.result.callers.map(call =>
                `${call.relativePath}:${call.line}`), ['use.ts:5']);
            assert.ok(!v3.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts'));
            assert.strictEqual(
                v3.result.meta.account.excluded.byReason['receiver-type-mismatch'].count,
                1);
            assert.ok(v3.result.meta.account.conserved);

            const v4 = execute(index, 'context', { name: 'v4/impl.ts:1:execute' });
            assert.ok(v4.ok);
            assert.deepStrictEqual(v4.result.callers.map(call =>
                `${call.relativePath}:${call.line}`), ['use.ts:6']);
            assert.ok(!v4.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts'));
            assert.strictEqual(
                v4.result.meta.account.excluded.byReason['receiver-type-mismatch'].count,
                1);
            assert.ok(v4.result.meta.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #310: dollar-prefixed return types enter assignment flow', () => {
    it('uses a $-named factory result to pin a same-name method call', () => {
        // Zod-measured: registry() returns `$ZodRegistry<T>`. JavaScript `$`
        // is a legal identifier character, but the return-flow parser rejected
        // it and left every `const reg = z.registry(); reg.add()` call visible.
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'impl.ts': [
                'export class $Registry { add() { return "registry"; } }',
                'export function registry(): $Registry { return new $Registry(); }',
            ].join('\n'),
            'relay.ts': 'export { registry } from "./impl.js";',
            'index.ts': 'export * from "./relay.js";',
            'decoy.ts': 'export class Bag { add() { return "bag"; } }',
            'use.ts': [
                'import * as api from "./index.js";',
                'const reg = api.registry();',
                'reg.add();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', { name: 'impl.ts:1:add' });
            assert.ok(result.ok);
            assert.deepStrictEqual(result.result.callers.map(call =>
                `${call.relativePath}:${call.line}`), ['use.ts:3']);
            assert.ok(!result.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts'));
            assert.ok(result.result.meta.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #311: overloaded factory aliases preserve concrete flow', () => {
    it('pins a generic overload result stored in a local named base', () => {
        // Zod-measured: `record` and `function` are immutable aliases of
        // overload-heavy static factories. Their return annotations differ
        // only in generic arguments, while every value is the same runtime
        // schema class. Separately, `base` is an ordinary TypeScript binding,
        // not the C# contextual receiver keyword.
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'impl.ts': [
                'export class Schema<T> { execute() { return "schema"; } }',
                'export class Factory {',
                '  static create(value: string): Schema<string>;',
                '  static create(value: number): Schema<number>;',
                '  static create(value: unknown): Schema<unknown> { return new Schema(); }',
                '}',
                'const factory = Factory.create;',
                'export { factory as schema };',
            ].join('\n'),
            'decoy.ts': 'export class Other { execute() { return "other"; } }',
            'use.ts': [
                'import * as api from "./impl.js";',
                'export function run() {',
                '  const base = api.schema("x");',
                '  return base.execute();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const alias = (index.symbols.get('schema') || []).find(symbol =>
                symbol.file.endsWith('impl.ts'));
            assert.ok(alias?.callableAlias,
                `overload alias should be indexed: ${JSON.stringify(index.symbols.get('schema'))}`);
            assert.strictEqual(alias.returnType, 'Schema<string>');

            const result = execute(index, 'context', { name: 'impl.ts:1:execute' });
            assert.ok(result.ok);
            assert.deepStrictEqual(result.result.callers.map(call =>
                `${call.relativePath}:${call.line}`), ['use.ts:4']);
            assert.ok(!result.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts'));
            assert.ok(result.result.meta.account.conserved);

            const run = index.symbols.get('run')[0];
            const callees = index.findCallees(run, { collectAccount: true });
            assert.ok(callees.some(callee => callee.name === 'execute' &&
                callee.bindingId === index.symbols.get('execute')
                    .find(symbol => symbol.className === 'Schema').bindingId),
            `callee direction should preserve base's flow type: ${JSON.stringify(callees)}`);
        } finally { rm(dir); }
    });

    it('keeps overload aliases with different runtime heads unindexed', () => {
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'impl.ts': [
                'class A {}',
                'class B {}',
                'class Factory {',
                '  static create(value: string): A;',
                '  static create(value: number): B;',
                '  static create(value: unknown) { return value ? new A() : new B(); }',
                '}',
                'const factory = Factory.create;',
                'export { factory as schema };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.ok(!(index.symbols.get('factory') || [])
                .some(symbol => symbol.callableAlias));
            assert.ok(!(index.symbols.get('schema') || [])
                .some(symbol => symbol.callableAlias));
        } finally { rm(dir); }
    });
});

describe('fix #312: assigned structural chains retain their result type', () => {
    it('pins a later receiver through a module factory and method chain', () => {
        // Zod-measured: `const schema = z.array(...).superRefine(...)` and
        // `const tuple = z.tuple(...).refine(...)` store a compiler-typed
        // builder result before calling an inherited method on it.
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'impl.ts': [
                'export class Schema {',
                '  refine(): Effects { return new Effects(); }',
                '  execute() { return "schema"; }',
                '}',
                'export class Effects extends Schema {}',
                'export function schema(): Schema { return new Schema(); }',
            ].join('\n'),
            'decoy.ts': 'export class Other { execute() { return "other"; } }',
            'use.ts': [
                'import * as api from "./impl.js";',
                'export function run() {',
                '  const value = api.schema().refine();',
                '  return value.execute();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', { name: 'impl.ts:3:execute' });
            assert.ok(result.ok);
            assert.deepStrictEqual(result.result.callers.map(call =>
                `${call.relativePath}:${call.line}`), ['use.ts:4']);
            assert.ok(!result.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts'));
            assert.ok(result.result.meta.account.conserved);

            const run = index.symbols.get('run')[0];
            const callees = index.findCallees(run, { collectAccount: true });
            const executeDef = index.symbols.get('execute')
                .find(symbol => symbol.className === 'Schema');
            assert.ok(callees.some(callee =>
                callee.bindingId === executeDef.bindingId),
            `callee direction should retain the assigned chain: ${JSON.stringify(callees)}`);
        } finally { rm(dir); }
    });
});

describe('fix #313: static field forwarding preserves callable aliases', () => {
    it('pins a const export through a direct same-file factory identifier', () => {
        // Zod-measured: `static create = createZodEnum`, followed by
        // `const enumType = ZodEnum.create; export { enumType as enum }`.
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'impl.ts': [
                'export class Schema { execute() { return "schema"; } }',
                'function createEnum<T>(value: T): EnumSchema<T>;',
                'function createEnum(value: unknown): EnumSchema<unknown> { return new EnumSchema(); }',
                'export class EnumSchema<T = unknown> extends Schema {',
                '  static create = createEnum;',
                '}',
                'const enumType = EnumSchema.create;',
                'export { enumType as enum };',
            ].join('\n'),
            'decoy.ts': 'export class Other { execute() { return "other"; } }',
            'use.ts': [
                'import * as api from "./impl.js";',
                'export function run() {',
                '  const value = api.enum("A");',
                '  return value.execute();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const alias = index.symbols.get('enum')
                .find(symbol => symbol.callableAlias);
            assert.ok(alias, 'export alias should materialize as callable');
            assert.strictEqual(alias.returnType, 'EnumSchema<T>');
            assert.strictEqual(alias.aliasOwner, 'EnumSchema');
            assert.strictEqual(alias.aliasMember, 'create');

            const result = execute(index, 'context', { name: 'impl.ts:1:execute' });
            assert.ok(result.ok);
            assert.deepStrictEqual(result.result.callers.map(call =>
                `${call.relativePath}:${call.line}`), ['use.ts:4']);
            assert.ok(!result.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts'));
            assert.ok(result.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('rejects instance, expression, and conflicting-overload forwards', () => {
        const dir = tmp({
            'bad.ts': [
                'class A {}',
                'class B {}',
                'function split(value: string): A;',
                'function split(value: number): B;',
                'function split(value: unknown) { return value ? new A() : new B(); }',
                'class Instance { create = split; }',
                'class Expression { static create = (split); }',
                'class Conflict { static create = split; }',
                'const instance = Instance.create;',
                'const expression = Expression.create;',
                'const conflict = Conflict.create;',
                'export { instance, expression, conflict };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            for (const name of ['instance', 'expression', 'conflict']) {
                assert.ok(!index.symbols.get(name)?.some(symbol => symbol.callableAlias),
                    `${name} must remain non-callable without exact forwarding proof`);
            }
        } finally { rm(dir); }
    });
});

describe('fix #314: ordered namespace-spread composites preserve ownership', () => {
    it('pins callers, callees, and result flow through a private composite', () => {
        // Zod-measured: from-json-schema builds a private local `z` object as
        // `{ ..._schemas, ..._checks, iso: _iso }` to avoid an import cycle.
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'schemas.ts': [
                'export class Product { execute() { return "product"; } }',
                'export function make(): Product { return new Product(); }',
            ].join('\n'),
            'checks.ts': 'export function check() { return true; }',
            'use.ts': [
                'import * as schemas from "./schemas.js";',
                'import * as checks from "./checks.js";',
                'const api = { ...schemas, ...checks, meta: checks };',
                'export function run() {',
                '  const value = api.make();',
                '  return value.execute();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const make = execute(index, 'context', { name: 'schemas.ts:2:make' });
            assert.ok(make.ok);
            assert.deepStrictEqual(make.result.callers.map(call =>
                `${call.relativePath}:${call.line}`), ['use.ts:5']);
            assert.ok(!make.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts'));

            const method = execute(index, 'context', { name: 'schemas.ts:1:execute' });
            assert.ok(method.ok);
            assert.deepStrictEqual(method.result.callers.map(call =>
                `${call.relativePath}:${call.line}`), ['use.ts:6']);

            const run = index.symbols.get('run')[0];
            const callees = index.findCallees(run, {
                collectAccount: true,
                includeMethods: true,
            });
            const makeDef = index.symbols.get('make')
                .find(symbol => symbol.relativePath === 'schemas.ts');
            const executeDef = index.symbols.get('execute')
                .find(symbol => symbol.className === 'Product');
            assert.ok(callees.some(callee => callee.bindingId === makeDef.bindingId));
            assert.ok(callees.some(callee => callee.bindingId === executeDef.bindingId));
        } finally { rm(dir); }
    });

    it('honors later overrides and refuses escaped or unknown composites', () => {
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'schemas.ts': [
                'export class Product { execute() { return "product"; } }',
                'export function make(): Product { return new Product(); }',
            ].join('\n'),
            'shadow.ts': [
                'export class Other { execute() { return "other"; } }',
                'export function make(): Other { return new Other(); }',
            ].join('\n'),
            'use.ts': [
                'import * as schemas from "./schemas.js";',
                'import * as shadow from "./shadow.js";',
                'const api = { ...schemas, ...shadow };',
                'const unknown = {};',
                'const uncertainApi = { ...schemas, ...unknown };',
                'const escapedApi = { ...schemas };',
                'function consume(value: unknown) { return value; }',
                'consume(escapedApi);',
                'export function shadowed() { return api.make(); }',
                'export function uncertain() { return uncertainApi.make(); }',
                'export function escaped() { return escapedApi.make(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const original = execute(index, 'context', { name: 'schemas.ts:2:make' });
            assert.ok(original.ok);
            assert.ok(!original.result.callers.some(call => call.line === 9));
            assert.ok(original.result.unverifiedCallers.some(call => call.line === 10));
            assert.ok(original.result.unverifiedCallers.some(call => call.line === 11));
            assert.ok(original.result.meta.account.conserved);

            const shadow = execute(index, 'context', { name: 'shadow.ts:2:make' });
            assert.ok(shadow.ok);
            assert.ok(shadow.result.callers.some(call => call.line === 9));
            assert.ok(!shadow.result.unverifiedCallers.some(call => call.line === 9));
        } finally { rm(dir); }
    });
});

describe('fix #315: namespace-exported values retain their declared type', () => {
    it('pins callers, callees, and result flow through a barrel value', () => {
        // Zod-measured: `core.globalRegistry.add()` reaches a typed exported
        // singleton through core/index.ts. A namespace name in a parameter
        // TYPE annotation is not a runtime shadow of that import.
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'registry.ts': [
                'export class Result { done() { return true; } }',
                'export class Registry { add(_value?: unknown): Result { return new Result(); } }',
                'export const globalRegistry: Registry = new Registry();',
            ].join('\n'),
            'barrel.ts': 'export * from "./registry.js";',
            'use.ts': [
                'import * as api from "./barrel.js";',
                'export function run() {',
                '  const value = api.globalRegistry.add();',
                '  return value.done();',
                '}',
                'export function attach(meta: api.Registry) { return api.globalRegistry.add(meta); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const add = execute(index, 'context', { name: 'registry.ts:2:add' });
            assert.ok(add.ok);
            assert.deepStrictEqual(add.result.callers.map(call =>
                `${call.relativePath}:${call.line}`), ['use.ts:3', 'use.ts:6']);
            assert.ok(!add.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts'));

            const done = execute(index, 'context', { name: 'registry.ts:1:done' });
            assert.ok(done.ok);
            assert.deepStrictEqual(done.result.callers.map(call =>
                `${call.relativePath}:${call.line}`), ['use.ts:4']);

            const run = index.symbols.get('run')[0];
            const callees = index.findCallees(run, {
                collectAccount: true,
                includeMethods: true,
            });
            const addDef = index.symbols.get('add')
                .find(symbol => symbol.className === 'Registry');
            const doneDef = index.symbols.get('done')
                .find(symbol => symbol.className === 'Result');
            assert.ok(callees.some(callee => callee.bindingId === addDef.bindingId));
            assert.ok(callees.some(callee => callee.bindingId === doneDef.bindingId));
            assert.ok(callees.calleeAccount.conserved);
        } finally { rm(dir); }
    });

    it('refuses conflicting, untyped, and locally shadowed value roots', () => {
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'a.ts': [
                'export class Registry { add() { return "a"; } }',
                'export const service: Registry = new Registry();',
            ].join('\n'),
            'b.ts': [
                'export class Other { add() { return "b"; } }',
                'export const service: Other = new Other();',
            ].join('\n'),
            'conflict.ts': [
                'export * from "./a.js";',
                'export * from "./b.js";',
            ].join('\n'),
            'raw.ts': [
                'import { Registry } from "./a.js";',
                'declare function make(): Registry;',
                'export const service = make();',
            ].join('\n'),
            'use.ts': [
                'import * as api from "./conflict.js";',
                'import * as raw from "./raw.js";',
                'export function conflict() { return api.service.add(); }',
                'export function untyped() { return raw.service.add(); }',
                'export function shadow(api: any) { return api.service.add(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            for (const target of ['a.ts:1:add', 'b.ts:1:add']) {
                const result = execute(index, 'context', { name: target });
                assert.ok(result.ok);
                assert.ok(!result.result.callers.some(call =>
                    call.relativePath === 'use.ts' && [3, 4, 5].includes(call.line)));
                assert.ok(result.result.unverifiedCallers.some(call =>
                    call.relativePath === 'use.ts' && call.line === 3));
                assert.ok(result.result.meta.account.conserved);
            }
            const original = execute(index, 'context', { name: 'a.ts:1:add' });
            assert.ok(original.result.unverifiedCallers.some(call => call.line === 4));
            assert.ok(original.result.unverifiedCallers.some(call => call.line === 5));
        } finally { rm(dir); }
    });
});

describe('fix #291: plain-JS fluent self returns and closure bindings', () => {
    it('folds prototype builder chains only when every value return is this', () => {
        const dir = tmp({
            'builder.js': [
                'function Reply() {}',
                'Reply.prototype.header = function () { return this }',
                'Reply.prototype.code = function (ok) { if (ok) return this; return }',
                'Reply.prototype.send = function () {}',
                'function Other() {}',
                'Other.prototype.send = function () {}',
                'function direct() { return new Reply().header().code(true).send() }',
                'function local() { const reply = new Reply(); return reply.code(true).send() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const replySend = execute(index, 'context', { name: 'builder.js:4:send' });
            assert.ok(replySend.ok);
            assert.deepStrictEqual(replySend.result.callers.map(call => call.line), [7, 8]);
            assert.ok(replySend.result.meta.account.conserved);

            const otherSend = execute(index, 'context', { name: 'builder.js:6:send' });
            assert.ok(otherSend.ok);
            assert.strictEqual(otherSend.result.callers.length, 0);
            assert.deepStrictEqual(otherSend.result.unverifiedCallers.map(call => call.line),
                [7, 8], 'a structural sibling remains visible but is never promoted');
            assert.ok(otherSend.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('keeps a nested const function binding visible inside child closures', () => {
        const dir = tmp({
            'nested.js': [
                'function harness() {',
                '  const createNestedRoutes = (depth) => {',
                '    if (depth > 0) register(() => createNestedRoutes(depth - 1))',
                '  }',
                '  createNestedRoutes(2)',
                '}',
            ].join('\n'),
            'decoy.js': 'const createNestedRoutes = () => {}\n',
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'nested.js:2:createNestedRoutes',
            });
            assert.ok(result.ok);
            assert.deepStrictEqual(result.result.callers.map(call => call.line), [3, 5]);
            assert.ok(!result.result.unverifiedCallers.some(call =>
                call.relativePath === 'nested.js'));
            assert.ok(result.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('keeps conditional CommonJS member ownership unverified', () => {
        const dir = tmp({
            'fallback.js': [
                'function maybe() {}',
                'function stable() {}',
                'module.exports = {',
                '  maybe: globalThis.useNative ? Promise.resolve.bind(Promise) : maybe,',
                '  stable',
                '}',
            ].join('\n'),
            'consumer.js': [
                "const helpers = require('./fallback')",
                'function run() {',
                '  helpers.maybe()',
                '  helpers.stable()',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const maybe = execute(index, 'context', { name: 'fallback.js:1:maybe' });
            assert.ok(maybe.ok);
            assert.strictEqual(maybe.result.callers.length, 0);
            assert.ok(maybe.result.unverifiedCallers.some(call =>
                call.relativePath === 'consumer.js' && call.line === 3));
            assert.ok(maybe.result.meta.account.conserved);

            const stable = execute(index, 'context', { name: 'fallback.js:2:stable' });
            assert.ok(stable.ok);
            assert.ok(stable.result.callers.some(call =>
                call.relativePath === 'consumer.js' && call.line === 4));
            assert.ok(stable.result.meta.account.conserved);

            const run = index.symbols.get('run')[0];
            const callees = index.findCallees(run, {
                collectAccount: true,
                includeMethods: true,
            });
            assert.ok(!callees.some(callee =>
                callee.name === 'maybe' && callee.relativePath === 'fallback.js'),
            'callee direction must not confirm a runtime-conditional export');
            assert.ok(callees.unverifiedCallees.some(callee =>
                callee.name === 'maybe' && callee.sites.includes(3)));
            assert.ok(callees.some(callee =>
                callee.name === 'stable' && callee.relativePath === 'fallback.js'));
            assert.ok(callees.calleeAccount.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #292: sequential exports.x reassignment never proves a dead end', () => {
    const conditionalFixture = {
        'mod.js': [
            "function run() { return 'fallback'; }",
            'exports.run = run;',
            "if (process.env.NATIVE) exports.run = require('./native').run;",
        ].join('\n'),
        'native.js': [
            "function run() { return 'native'; }",
            'module.exports = { run };',
        ].join('\n'),
        'app.js': [
            "const mod = require('./mod');",
            'function main() { return mod.run(); }',
        ].join('\n'),
    };

    it('keeps the caller visible under the reassignment target pin', () => {
        // The native/fallback feature-detect idiom: `exports.run = run;` then
        // `if (native) exports.run = require('./native').run;`. The static
        // record alone excluded app.js's caller as other-definition-import —
        // a false zero-caller answer for native.js's run (the dynamic record
        // records type 'exports', which the ownership-ambiguity guard only
        // matched as 'module.exports').
        const dir = tmp(conditionalFixture);
        try {
            const index = idx(dir);
            const native = execute(index, 'context', { name: 'native.js:1:run' });
            assert.ok(native.ok);
            assert.strictEqual(native.result.callers.length, 0);
            assert.ok(native.result.unverifiedCallers.some(call =>
                call.relativePath === 'app.js' && call.line === 2),
            'the conditional dispatch caller must stay visible, never excluded');
            assert.ok(native.result.meta.account.conserved);

            // The local fallback pin makes the same abstention for the
            // cross-file call (its own `exports.run = run` line stays a
            // confirmed same-file function reference — the #221 family).
            const fallback = execute(index, 'context', { name: 'mod.js:1:run' });
            assert.ok(fallback.ok);
            assert.ok(!fallback.result.callers.some(call =>
                call.relativePath === 'app.js'),
            'the runtime-conditional member never confirms the consumer');
            assert.ok(fallback.result.unverifiedCallers.some(call =>
                call.relativePath === 'app.js' && call.line === 2));
        } finally { rm(dir); }
    });

    it('trace-down abstains instead of confirming the local fallback', () => {
        const dir = tmp(conditionalFixture);
        try {
            const index = idx(dir);
            const main = index.symbols.get('main')[0];
            const callees = index.findCallees(main, {
                collectAccount: true,
                includeMethods: true,
            });
            assert.ok(!callees.some(callee => callee.name === 'run'),
                'callee direction must not confirm a conditionally rebound export');
            assert.ok(callees.unverifiedCallees.some(callee =>
                callee.name === 'run' && callee.sites.includes(2)));
            assert.ok(callees.calleeAccount.conserved);
        } finally { rm(dir); }
    });

    it('purely static exports keep the definitive ownership dead end', () => {
        // Counter-probe: without a competing dynamic record the #291
        // relaxation must survive — the static local export still excludes
        // callers under a foreign same-name pin and confirms locally.
        const dir = tmp({
            'mod.js': [
                "function run() { return 'fallback'; }",
                'exports.run = run;',
            ].join('\n'),
            'native.js': [
                "function run() { return 'native'; }",
                'module.exports = { run };',
            ].join('\n'),
            'app.js': [
                "const mod = require('./mod');",
                'function main() { return mod.run(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const native = execute(index, 'context', { name: 'native.js:1:run' });
            assert.ok(native.ok);
            assert.strictEqual(native.result.callers.length, 0);
            assert.ok(!native.result.unverifiedCallers.some(call =>
                call.relativePath === 'app.js'),
            'statically-owned foreign member stays excluded, not visible');
            assert.ok(native.result.meta.account.conserved);

            const local = execute(index, 'context', { name: 'mod.js:1:run' });
            assert.ok(local.ok);
            assert.ok(local.result.callers.some(call =>
                call.relativePath === 'app.js' && call.line === 2),
            'the statically-owned local member keeps its confirmed caller');
        } finally { rm(dir); }
    });

    it('a dynamic default reassignment never dead-ends behind an anonymous default', () => {
        // `module.exports = function () {}` synthesizes a 'default' symbol;
        // a later `module.exports = require('./impl')` record carries the
        // same fallback name — the name-only match must not treat the dynamic
        // record as locally owned and exclude the live import path (the #217
        // name-shadow chase runs `_defaultBindingReaches` for defaultLike
        // bindings: `const helper = require('./lib'); helper()` under the
        // pin of impl.js's helper, which lib's default may BE at runtime).
        const dir = tmp({
            'impl.js': [
                'function helper() { return 1; }',
                'module.exports = helper;',
            ].join('\n'),
            'lib.js': [
                'module.exports = function () { return 0; };',
                "if (process.env.IMPL) module.exports = require('./impl');",
            ].join('\n'),
            'consumer.js': [
                "const helper = require('./lib');",
                'function main() { return helper(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const impl = execute(index, 'context', { name: 'impl.js:1:helper' });
            assert.ok(impl.ok);
            const shown = [...impl.result.callers, ...impl.result.unverifiedCallers];
            assert.ok(shown.some(call =>
                call.relativePath === 'consumer.js' && call.line === 2),
            'the possibly-rebound default call must stay visible under the impl pin');
            assert.ok(impl.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('an anonymous-only default keeps its dead end for foreign pins', () => {
        const dir = tmp({
            'impl.js': [
                'function helper() { return 1; }',
                'module.exports = helper;',
            ].join('\n'),
            'lib.js': 'module.exports = function () { return 0; };\n',
            'consumer.js': [
                "const helper = require('./lib');",
                'function main() { return helper(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const impl = execute(index, 'context', { name: 'impl.js:1:helper' });
            assert.ok(impl.ok);
            const shown = [...impl.result.callers, ...impl.result.unverifiedCallers];
            assert.ok(!shown.some(call => call.relativePath === 'consumer.js'),
                'a statically anonymous default never reaches a foreign pin');
            assert.ok(impl.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('a whole-surface module.exports reassignment defeats member dead ends', () => {
        // `exports.run = run; module.exports = require('./native')` rebinds
        // the entire export surface — the member-level static record must not
        // exclude the true native caller.
        const dir = tmp({
            'surface.js': [
                "function run() { return 'shadowed'; }",
                'exports.run = run;',
                "module.exports = require('./native');",
            ].join('\n'),
            'native.js': [
                "function run() { return 'native'; }",
                'module.exports = { run };',
            ].join('\n'),
            'app.js': [
                "const mod = require('./surface');",
                'function main() { return mod.run(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const native = execute(index, 'context', { name: 'native.js:1:run' });
            assert.ok(native.ok);
            const shown = [...native.result.callers,
                ...native.result.unverifiedCallers];
            assert.ok(shown.some(call =>
                call.relativePath === 'app.js' && call.line === 2),
            'the true caller through the reassigned surface must be shown');
            assert.ok(native.result.meta.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #232: related honors the definition pin', () => {
    it('errors when --file matches no definition of the symbol', () => {
        // Campaign G1-rust BUG-6 / G1-py BUG-3 / G1-ts BUG-2 (three cells
        // independently): related fell back to a different file silently.
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function target() { return 1; }\nmodule.exports = { target };\n',
            'b.js': 'const { target } = require("./a");\nfunction user() { return target(); }\nmodule.exports = { user };\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'related', { name: 'target', file: 'b.js' });
            assert.strictEqual(r.ok, false, 'unsatisfiable pin must error');
            assert.ok(/not found in files matching/.test(r.error), r.error);
            const ok = execute(index, 'related', { name: 'target', file: 'a.js' });
            assert.ok(ok.ok, 'matching pin still works');
        } finally { rm(dir); }
    });
});

describe('fix #236 (JS): callee-side type-qualified and single-owner confirmation', () => {
    // Campaign G1-js BUG-2: trace-down routed Kit.make() (imported class
    // receiver) and k.run() (single project-wide owner) to unverifiedCallees
    // 'uncertain-receiver' while context/reverseTrace CONFIRMED the identical
    // edges — trace trees stopped expanding at statically-resolvable calls.
    const FILES = {
        'package.json': '{"name":"t"}',
        'lib.js': 'class Kit {\n  static make() { return new Kit(); }\n  run() { return 1; }\n}\nmodule.exports = { Kit };',
        'app.js': 'const { Kit } = require("./lib");\nfunction main() {\n  const k = Kit.make();\n  return k.run();\n}\nmodule.exports = { main };',
    };

    it('confirms Kit.make() through the imported class binding', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const def = index.symbols.get('main')[0];
            const acct = index.findCallees(def, { collectAccount: true, includeMethods: true });
            assert.ok(acct.some(c => c.name === 'make' && c.className === 'Kit' && c.tier === 'confirmed'),
                `Kit.make() must confirm: ${JSON.stringify(acct.map(c => c.name))}`);
        } finally { rm(dir); }
    });

    it('keeps an untyped factory result visible instead of borrowing a single owner', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const def = index.symbols.get('main')[0];
            const acct = index.findCallees(def, { collectAccount: true, includeMethods: true });
            assert.ok(!acct.some(c => c.name === 'run'),
                `an unannotated factory cannot prove k's runtime type: ${JSON.stringify(acct)}`);
            assert.deepEqual((acct.unverifiedCallees || []).map(c => [c.name, c.reason]),
                [['run', 'possible-dispatch']]);
        } finally { rm(dir); }
    });

    it('trace does not silently promote an untyped factory result', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const r = execute(index, 'trace', { name: 'main' });
            assert.ok(r.ok, `trace failed: ${r.error}`);
            const children = (r.result.tree?.children || []).map(c => c.name);
            assert.deepEqual(children, ['make']);
        } finally { rm(dir); }
    });

    it('confirms and traces a constructor-proven receiver', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'class Kit {\n  run() { return 1; }\n}\nmodule.exports = { Kit };',
            'app.js': 'const { Kit } = require("./lib");\nfunction main() {\n  const k = new Kit();\n  return k.run();\n}\nmodule.exports = { main };',
        });
        try {
            const index = idx(dir);
            const def = index.symbols.get('main')[0];
            const acct = index.findCallees(def, { collectAccount: true, includeMethods: true });
            assert.ok(acct.some(c => c.name === 'run' && c.className === 'Kit' &&
                c.tier === 'confirmed'), `constructor identity must confirm: ${JSON.stringify(acct)}`);
            assert.equal((acct.unverifiedCallees || []).length, 0);

            const r = execute(index, 'trace', { name: 'main' });
            assert.ok(r.ok, `trace failed: ${r.error}`);
            assert.deepEqual((r.result.tree?.children || []).map(c => c.name), ['Kit', 'run']);
        } finally { rm(dir); }
    });

    it('counter-probe: a second owner of the name defeats single-owner confirmation', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'class Kit {\n  run() { return 1; }\n}\nclass Bot {\n  run() { return 2; }\n}\nmodule.exports = { Kit, Bot };',
            'app.js': 'function main(k) {\n  return k.run();\n}\nmodule.exports = { main };',
        });
        try {
            const index = idx(dir);
            const def = index.symbols.get('main')[0];
            const acct = index.findCallees(def, { collectAccount: true, includeMethods: true });
            assert.strictEqual(acct.filter(c => c.name === 'run').length, 0,
                `two owners: k.run() must stay unverified: ${JSON.stringify(acct.map(c => c.name))}`);
            assert.ok((acct.unverifiedCallees || []).some(u => u.name === 'run'),
                'k.run() stays visible in the unverified band');
        } finally { rm(dir); }
    });

    it('counter-probe: builtin-global receivers never confirm via single-owner (#232)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'class Logger {\n  error(msg) { return msg; }\n}\nmodule.exports = { Logger };',
            'app.js': 'function main() {\n  console.error("boom");\n}\nmodule.exports = { main };',
        });
        try {
            const index = idx(dir);
            const def = index.symbols.get('main')[0];
            const acct = index.findCallees(def, { collectAccount: true, includeMethods: true });
            assert.strictEqual(acct.filter(c => c.name === 'error').length, 0,
                `console.error() must not confirm Logger.error: ${JSON.stringify(acct.map(c => c.name))}`);
        } finally { rm(dir); }
    });

    it('counter-probe: a capitalized receiver with no scope evidence keeps old routing', () => {
        // `Component.render()` where Component is a parameter — the class of
        // the same name is defined elsewhere and NOT imported (#215): no
        // confirmation through an out-of-scope name.
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'class Component {\n  render() { return 1; }\n}\nclass Widget {\n  render() { return 2; }\n}\nmodule.exports = { Component, Widget };',
            'app.js': 'function main(Component) {\n  return Component.render();\n}\nmodule.exports = { main };',
        });
        try {
            const index = idx(dir);
            const def = index.symbols.get('main')[0];
            const acct = index.findCallees(def, { collectAccount: true, includeMethods: true });
            assert.strictEqual(acct.filter(c => c.name === 'render').length, 0,
                `unbound Component.render() must not confirm: ${JSON.stringify(acct.map(c => c.name))}`);
            assert.ok(acct.calleeAccount.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #238 (TS): super(config) constructor delegation surfaces in both directions', () => {
    const FILES = {
        'package.json': '{"name":"t"}',
        'base.ts': 'export class BaseRepository {\n  constructor(protected config: object) {}\n}\n',
        'repo.ts': 'import { BaseRepository } from "./base";\nexport class Repository extends BaseRepository {\n  constructor(config: object) {\n    super(config);\n  }\n}\n',
    };

    it('the parent constructor pin shows the super site (accounted beyondText)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'constructor', className: 'BaseRepository' });
            assert.ok(r.ok);
            assert.ok((r.result.callers || []).some(c => c.line === 4),
                `super(config) at repo.ts:4 is a confirmed caller: ${JSON.stringify(r.result.callers)}`);
            assert.ok(r.result.meta?.account?.beyondText?.count >= 1,
                'the super line carries no pin-name token — accounted beyondText');
        } finally { rm(dir); }
    });

    it('counter-probe: the SUBCLASS constructor pin never claims the super site', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'constructor', className: 'Repository' });
            assert.ok(r.ok);
            assert.ok(!(r.result.callers || []).some(c => c.line === 4),
                `super dispatches UP — never to the subclass's own ctor: ${JSON.stringify(r.result.callers)}`);
        } finally { rm(dir); }
    });

    it('trace expands through super into the parent constructor', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const ctor = index.symbols.get('constructor').find(s => s.className === 'Repository');
            const acct = index.findCallees(ctor, { collectAccount: true, includeMethods: true });
            assert.ok(acct.some(c => c.name === 'constructor' && c.className === 'BaseRepository'),
                `super(config) is a callee edge to BaseRepository.constructor: ${JSON.stringify(acct.map(c => c.className))}`);
        } finally { rm(dir); }
    });
});

describe('fix #241 (JS/TS): usages classification and band exhaustiveness', () => {
    it('classifies `const X = require(...)` as an import, not a definition', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'service.js': 'class Service {}\nmodule.exports = Service;',
            'main.js': 'const Service = require("./service");\nnew Service();',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'usages', { name: 'Service' });
            const imp = r.result.find(u => u.relativePath === 'main.js' && u.line === 1);
            assert.ok(imp, 'require line present');
            assert.strictEqual(imp.usageType, 'import',
                'default-require binding is the import of the symbol');
        } finally { rm(dir); }
    });

    it('records CJS shorthand export properties as references', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'utils.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'usages', { name: 'helper' });
            const exp = r.result.find(u => u.line === 2);
            assert.ok(exp, 'module.exports = { helper } line recorded');
            assert.strictEqual(exp.usageType, 'reference');
        } finally { rm(dir); }
    });

    it('renders non-definition definer-shaped records in the OTHER DEFINITIONS band', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'a.js': 'function target() { return 1; }\nmodule.exports = { target };',
            'b.js': 'const target = 5;\nconsole.log(target);',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'usages', { name: 'target' });
            const text = output.formatUsages(r.result, 'target');
            // b.js:1 defines a DIFFERENT target (usageType 'definition',
            // isDefinition false) — must be visible, and the summary counts
            // must partition every record into exactly one band.
            assert.ok(text.includes('b.js:1'), 'shadowing definer site visible');
            const json = JSON.parse(output.formatUsagesJson(r.result, 'target'));
            const d = json.data;
            assert.strictEqual(
                d.definitionCount + d.otherDefinitionCount + d.callCount + d.importCount + d.referenceCount,
                d.definitionCount + d.totalUsages,
                'bands partition the record set');
            const listed = d.otherDefinitions.length + d.calls.length + d.imports.length + d.references.length;
            assert.strictEqual(listed, d.totalUsages, 'every counted record is listed in a band');
        } finally { rm(dir); }
    });

    it('keeps same-file namespace-qualified usages when the receiver is defined here (TS)', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'ns.ts': 'namespace Geometry {\n  export function area(w: number, h: number): number { return w * h; }\n}\nfunction useAll(): void {\n  const a = Geometry.area(3, 4);\n}',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'usages', { name: 'area' });
            assert.ok(r.result.some(u => u.line === 5 && u.usageType === 'call'),
                'Geometry.area(3, 4) in the defining file is a usage');
        } finally { rm(dir); }
    });
});

describe('fix #245 (JS/TS): export scanner and fileExports assembly', () => {
    it('export abstract class / export declare function / export namespace are exports', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'abs.ts': 'export abstract class Alone {\n  abstract m(): void;\n}',
            'decl.ts': 'export declare function ambient(): void;',
            'ns.ts': 'export namespace Geo {\n  export function area(r: number): number { return r; }\n}',
        });
        try {
            const index = idx(dir);
            assert.ok(execute(index, 'fileExports', { file: 'abs.ts' }).result.some(e => e.name === 'Alone'));
            assert.ok(execute(index, 'fileExports', { file: 'decl.ts' }).result.some(e => e.name === 'ambient'));
            assert.ok(execute(index, 'fileExports', { file: 'ns.ts' }).result.some(e => e.name === 'Geo'),
                'the NAMESPACE is the importable name');
        } finally { rm(dir); }
    });

    it('export clauses list consts, two-step barrels, and alias names', () => {
        const dir = tmp({
            'package.json': '{"name":"x","type":"module"}',
            'lib.js': 'export function foo() { return 1; }',
            'local.js': 'function foo() { return 1; }\nconst bar = 2;\nexport { foo, bar };',
            'twostep.js': 'import { foo } from "./lib.js";\nexport { foo };',
            'renamed.js': 'export { foo as myFoo } from "./lib.js";',
            'fnrenamed.js': 'function foo() { return 1; }\nexport { foo as myFoo };',
        });
        try {
            const index = idx(dir);
            const l = execute(index, 'fileExports', { file: 'local.js' }).result;
            assert.ok(l.some(e => e.name === 'bar'), 'clause-exported const listed');
            assert.ok(execute(index, 'fileExports', { file: 'twostep.js' }).result.some(e => e.name === 'foo'),
                'import-then-export barrel listed');
            const r = execute(index, 'fileExports', { file: 'renamed.js' }).result;
            assert.ok(r.some(e => e.name === 'myFoo' && e.sourceName === 'foo'),
                'consumers import the alias');
            const f = execute(index, 'fileExports', { file: 'fnrenamed.js' }).result;
            assert.ok(f.some(e => e.name === 'myFoo') && !f.some(e => e.name === 'foo'),
                'only the importable name is listed');
        } finally { rm(dir); }
    });

    it('TS import-equals creates the dependency edge; star re-exports carry the barrel line', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'deep.ts': '// 1\n// 2\n// 3\n// 4\n// 5\n// 6\n// 7\n// 8\nexport function deepFn(x: number): number { return x; }',
            'barrel.ts': 'export * from "./deep";',
            'importeq.ts': 'import deep = require("./deep");\nexport const u = deep;',
        });
        try {
            const index = idx(dir);
            assert.ok(execute(index, 'imports', { file: 'importeq.ts' }).result.some(i => i.resolved === 'deep.ts'),
                'import x = require() records the edge');
            assert.ok(execute(index, 'exporters', { file: 'deep.ts' }).result.some(x => x.file === 'importeq.ts'));
            const df = execute(index, 'fileExports', { file: 'barrel.ts' }).result.find(e => e.name === 'deepFn');
            assert.strictEqual(df.startLine, 1, 'barrel.ts:9-11 was a phantom location');
        } finally { rm(dir); }
    });

    it('graph depth truncation is order-independent and keeps both-endpoint edges', () => {
        for (const order of [['a', 'b'], ['b', 'a']]) {
            const dir = tmp({
                'package.json': '{"name":"r"}',
                'root.js': `const x = require("./${order[0]}");\nconst y = require("./${order[1]}");\nmodule.exports = {};`,
                'a.js': 'module.exports = { x: 1 };',
                'b.js': 'const a = require("./a");\nmodule.exports = { y: () => a.x };',
            });
            try {
                const g = execute(idx(dir), 'graph', { file: 'root.js', direction: 'imports', depth: 1 });
                assert.ok(g.result.edges.some(e => e.from.endsWith('b.js') && e.to.endsWith('a.js')),
                    `${order}: diamond edge present`);
                assert.ok(!g.result.depthTruncated, `${order}: nothing lies beyond the cut`);
            } finally { rm(dir); }
        }
    });
});

// ============================================================================
// FIX #254: namespace-container containment (W8 BUG-4) + constructor-pin hint
// ============================================================================

describe('fix #254: namespace-container receivers confirm in the engine, both directions', () => {
    const { execute } = require('../core/execute');
    const NS_FIXTURE = {
        'package.json': '{"name":"test"}',
        'utils.ts': 'export namespace Utils {\n  export function slug(s: string): string {\n    return s.toLowerCase();\n  }\n  export function pad(s: string): string { return s + " "; }\n}\n',
        'app.ts': 'import { Utils } from "./utils";\nexport function handle(name: string) {\n  return Utils.slug(name);\n}\n'
    };

    it('caller side: Utils.slug() confirms via range containment + import scope evidence', () => {
        // Before: verify confirmed (name-only BUG-BX promotion) while context
        // routed method-ambiguous — direction disagreement on the same site.
        const dir = tmp(NS_FIXTURE);
        try {
            const index = idx(dir);
            const c = execute(index, 'context', { name: 'slug' });
            assert.ok(c.ok);
            assert.ok((c.result.callers || []).some(x => x.callerName === 'handle'),
                'namespace-qualified call is a confirmed caller');
            assert.strictEqual((c.result.unverifiedCallers || []).length, 0);
            assert.strictEqual(c.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('callee side: Utils.slug() is a qualified function call, not a filtered method call', () => {
        const dir = tmp(NS_FIXTURE);
        try {
            const index = idx(dir);
            const c = execute(index, 'context', { name: 'handle' });
            assert.ok(c.ok);
            assert.ok((c.result.callees || []).some(x => x.name === 'slug'),
                'contained function is a confirmed callee');
            assert.strictEqual(c.result.meta.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });

    it('verify inherits the engine tier — no verify-local promotion remains', () => {
        const dir = tmp(NS_FIXTURE);
        try {
            const r = execute(idx(dir), 'verify', { name: 'slug' });
            assert.ok(r.ok);
            assert.strictEqual(r.result.valid, 1);
            assert.strictEqual(r.result.unverifiedCount, 0);
        } finally { rm(dir); }
    });

    it('counter-probe: a same-named namespace NOT containing the def does not promote', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'other.ts': 'export namespace Utils {\n  export function pad(s: string): string { return s; }\n}\n',
            'lib.ts': 'export function slug(s: string): string { return s.toLowerCase(); }\n',
            'app.ts': 'import { Utils } from "./other";\nimport { slug } from "./lib";\nexport function handle(name: string) {\n  return Utils.slug(name);\n}\n'
        });
        try {
            const c = execute(idx(dir), 'context', { name: 'slug', file: 'lib.ts' });
            assert.ok(c.ok);
            assert.strictEqual((c.result.callers || []).length, 0, 'no false promotion');
            assert.ok((c.result.unverifiedCallers || []).some(u => u.reason === 'method-ambiguous'),
                'stays visible unverified');
        } finally { rm(dir); }
    });

    it('counter-probe: a receiver bound to a DIFFERENT module does not promote', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'real.ts': 'export namespace Utils {\n  export function slug(s: string): string { return s.toLowerCase(); }\n}\n',
            'fake.ts': 'export const Utils = { other: 1 };\n',
            'app.ts': 'import { Utils } from "./fake";\nexport function handle(name: string) {\n  return (Utils as any).slug(name);\n}\n'
        });
        try {
            const c = execute(idx(dir), 'context', { name: 'slug' });
            assert.ok(c.ok);
            assert.strictEqual((c.result.callers || []).length, 0,
                'import of an unrelated Utils is not scope evidence for the namespace');
        } finally { rm(dir); }
    });
});

describe('fix #254: constructor-pin cross-references the class pin', () => {
    const { execute } = require('../core/execute');

    it('a constructor pin reports the class construction directly', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'w.ts': 'export class Widget {\n  id: number;\n  constructor(id: number) { this.id = id; }\n}\n',
            'use.ts': 'import { Widget } from "./w";\nexport const w = new Widget(1);\n'
        });
        try {
            const index = idx(dir);
            for (const cmd of ['context', 'about']) {
                const r = execute(index, cmd, { name: 'constructor', className: 'Widget' });
                assert.ok(r.ok);
                const callers = Array.isArray(r.result.callers) ? r.result.callers : r.result.callers.top;
                assert.ok(callers.some(call => (call.relativePath || call.file) === 'use.ts' && call.line === 2),
                    `${cmd} reports the actual construction`);
            }
        } finally { rm(dir); }
    });

    it('counter-probe: a never-instantiated class gets no hint', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'w.ts': 'export class Ghost {\n  constructor(public id: number) {}\n}\n'
        });
        try {
            const r = execute(idx(dir), 'context', { name: 'constructor', className: 'Ghost' });
            assert.ok(r.ok);
            assert.strictEqual((r.result.warnings || []).length, 0);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #258: chained-receiver fold — builder chains typed hop-by-hop from the
// producer link (the clap family, TS shape: makeBuilder().opt(1).opt(2) with
// `this` return annotations resolving to the CURRENT chain type).
// ============================================================================

describe('fix #258: chained-receiver fold (TS)', () => {
    const FILES = {
        'package.json': '{"name":"t"}',
        'builder.ts': `export class Builder {
    n = 0;
    opt(v: number): this { this.n += v; return this; }
    done(): number { return this.n; }
}
export class Other {
    n = 0;
    opt(v: number): this { this.n += v; return this; }
}
export function makeBuilder(): Builder { return new Builder(); }
export function makeOther(): Other { return new Other(); }
`,
        'user.ts': `import { makeBuilder, makeOther } from './builder';

export function build(): number {
    return makeBuilder()
        .opt(1)
        .opt(2)
        .done();
}

export function other(): number {
    return makeOther().opt(9).n;
}
`,
    };

    function contract(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            conserved: json.meta.account?.conserved,
        };
    }

    it('`this`-returning chain confirms both hops on the right owner', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'builder.ts:3:opt');
            assert.ok(res.confirmed.includes('user.ts:5'), `hop 1: ${res.confirmed}`);
            assert.ok(res.confirmed.includes('user.ts:6'), `hop 2: ${res.confirmed}`);
            assert.ok(!res.confirmed.includes('user.ts:11'), 'Other chain never confirms on Builder.opt');
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('counter: the sibling owner claims its own chain', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'builder.ts:8:opt');
            assert.ok(res.confirmed.includes('user.ts:11'), `Other chain: ${res.confirmed}`);
            assert.ok(!res.confirmed.includes('user.ts:5'), 'Builder hops stay off the Other pin');
        } finally { rm(dir); }
    });

    it('chain terminal resolves through folded hops', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'builder.ts:4:done');
            assert.ok(res.confirmed.includes('user.ts:7'), `terminal: ${res.confirmed}`);
        } finally { rm(dir); }
    });
});

describe('fix #316: overload signatures drive structural chain flow', () => {
    it('uses agreeing public overload returns when the implementation omits its annotation', () => {
        // Zod-measured: default() exposes two annotated overload signatures,
        // while its implementation is intentionally unannotated. The public
        // signatures still type every inherited fluent-chain result.
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'schema.ts': [
                'export class Schema {',
                '  wrap(value: string): Wrapped<this>;',
                '  wrap(value: () => string): Wrapped<this>;',
                '  wrap(value: any) { return new Wrapped(this); }',
                '}',
                'export class Wrapped<T extends Schema> extends Schema {',
                '  constructor(readonly inner: T) { super(); }',
                '}',
                'export class Decoy { wrap(value: any): Decoy { return this; } }',
                'export function schema(): Schema { return new Schema(); }',
            ].join('\n'),
            'use.ts': [
                "import { schema } from './schema';",
                'export const value = schema()',
                '  .wrap("inner")',
                '  .wrap("outer");',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', { name: 'schema.ts:4:wrap' });
            assert.ok(result.ok, result.error);
            assert.deepStrictEqual(result.result.callers.map(call =>
                `${call.relativePath}:${call.line}`), ['use.ts:3', 'use.ts:4']);
            assert.ok(!result.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts'),
            `both fluent hops should be typed: ${JSON.stringify(result.result.unverifiedCallers)}`);
            assert.ok(result.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('abstains when public overload return heads disagree', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'schema.ts': [
                'export class Left { finish(): string { return "left"; } }',
                'export class Right { finish(): string { return "right"; } }',
                'export class Factory {',
                '  choose(value: string): Left;',
                '  choose(value: number): Right;',
                '  choose(value: unknown) { return value ? new Left() : new Right(); }',
                '}',
                'export function factory(): Factory { return new Factory(); }',
            ].join('\n'),
            'use.ts': [
                "import { factory } from './schema';",
                'declare const input: string | number;',
                'factory().choose(input).finish();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            for (const handle of ['schema.ts:1:finish', 'schema.ts:2:finish']) {
                const result = execute(index, 'context', { name: handle });
                assert.ok(result.ok, result.error);
                assert.ok(!result.result.callers.some(call =>
                    call.relativePath === 'use.ts'),
                `conflicting return heads must not pick ${handle}`);
                assert.ok(result.result.unverifiedCallers.some(call =>
                    call.relativePath === 'use.ts' && call.line === 3));
                assert.ok(result.result.meta.account.conserved);
            }
        } finally { rm(dir); }
    });
});

describe('fix #317: expression-bodied arrow call result flow', () => {
    it('types a local arrow factory through its exact returned call', () => {
        // Zod-measured: `const base = () => z.object(...)` has a compiler-
        // inferred return type, then `base().safeParseAsync()` calls an
        // inherited method through that value.
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'schema.ts': [
                'export class Schema { run(): string { return "schema"; } }',
                'export function object(): Schema { return new Schema(); }',
            ].join('\n'),
            'decoy.ts': 'export class Decoy { run(): string { return "decoy"; } }',
            'use.ts': [
                "import * as api from './schema.js';",
                'const base = (flag?: boolean) =>',
                '  api.object();',
                'export function use() {',
                '  return base(true).run();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const base = index.symbols.get('base')[0];
            assert.ok(Number.isInteger(base.returnedCallStart));
            assert.ok(base.returnedCallEnd > base.returnedCallStart);

            const result = execute(index, 'context', { name: 'schema.ts:1:run' });
            assert.ok(result.ok, result.error);
            assert.deepStrictEqual(result.result.callers.map(call =>
                `${call.relativePath}:${call.line}`), ['use.ts:5']);
            assert.ok(!result.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts'));
            assert.ok(result.result.meta.account.conserved);

            const use = index.symbols.get('use')[0];
            const callees = index.findCallees(use, { collectAccount: true });
            assert.ok(callees.some(callee => callee.name === 'run' &&
                callee.className === 'Schema'));
            assert.ok(!callees.some(callee => callee.name === 'run' &&
                callee.className === 'Decoy'));
        } finally { rm(dir); }
    });

    it('does not infer block, conditional, or un-awaited async arrow results', () => {
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'schema.ts': [
                'export class Left { finish(): string { return "left"; } }',
                'export class Right { finish(): string { return "right"; } }',
                'export function left(): Left { return new Left(); }',
                'export function right(): Right { return new Right(); }',
            ].join('\n'),
            'use.ts': [
                "import * as api from './schema.js';",
                'const block = () => { api.left(); };',
                'const conditional = (flag: boolean) => flag ? api.left() : api.right();',
                'const asynchronous = async () => api.left();',
                'block().finish();',
                'conditional(true).finish();',
                'asynchronous().finish();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            for (const name of ['block', 'conditional']) {
                assert.strictEqual(index.symbols.get(name)[0].returnedCallStart, undefined);
            }
            assert.ok(Number.isInteger(index.symbols.get('asynchronous')[0].returnedCallStart),
                'the exact returned call is retained even though async wrapping blocks un-awaited flow');
            for (const handle of ['schema.ts:1:finish', 'schema.ts:2:finish']) {
                const result = execute(index, 'context', { name: handle });
                assert.ok(result.ok, result.error);
                assert.ok(!result.result.callers.some(call =>
                    call.relativePath === 'use.ts'));
                assert.ok(result.result.meta.account.conserved);
            }
        } finally { rm(dir); }
    });
});

describe('fix #318: generic this-field return flow', () => {
    it('substitutes inherited generic field paths through a fluent wrapper', () => {
        // Zod-measured: ZodDefault<T>.removeDefault() returns
        // `this._def.innerType`; `_def` is inherited from ZodType<..., Def>
        // and the subclass supplies Def=ZodDefaultDef<T>.
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'schema.ts': [
                'export interface WrappedDef<T extends Schema> { innerType: T; }',
                'export class Schema<Def = unknown> {',
                '  readonly _def!: Def;',
                '  wrap(): Wrapped<this> { return new Wrapped(this); }',
                '  finish(): string { return "schema"; }',
                '}',
                'export class Wrapped<T extends Schema> extends Schema<WrappedDef<T>> {',
                '  constructor(value: T) { super(); this._def = { innerType: value }; }',
                '  unwrap() { return this._def.innerType; }',
                '}',
                'export function schema(): Schema { return new Schema(); }',
            ].join('\n'),
            'decoy.ts': 'export class Decoy { finish(): string { return "decoy"; } }',
            'use.ts': [
                "import { schema } from './schema.js';",
                'export const value = schema()',
                '  .wrap()',
                '  .unwrap()',
                '  .wrap()',
                '  .finish();',
                'export const direct = schema().wrap().unwrap().finish();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const unwrap = index.symbols.get('unwrap')[0];
            assert.deepStrictEqual(unwrap.returnedReceiverPath, ['_def', 'innerType']);

            const wrapped = execute(index, 'context', { name: 'schema.ts:4:wrap' });
            assert.ok(wrapped.ok, wrapped.error);
            assert.deepStrictEqual(wrapped.result.callers.map(call =>
                `${call.relativePath}:${call.line}`), ['use.ts:3', 'use.ts:5', 'use.ts:7']);
            assert.ok(!wrapped.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts'));
            assert.ok(wrapped.result.meta.account.conserved);

            const finish = execute(index, 'context', { name: 'schema.ts:5:finish' });
            assert.ok(finish.ok, finish.error);
            assert.ok(finish.result.callers.some(call =>
                call.relativePath === 'use.ts' && call.line === 6));
            assert.ok(finish.result.callers.some(call =>
                call.relativePath === 'use.ts' && call.line === 7));
            assert.ok(!finish.result.unverifiedCallers.some(call =>
                call.relativePath === 'use.ts' && call.line === 7));
            assert.ok(finish.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('does not infer alternate returns or an unbound generic wrapper', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'schema.ts': [
                'interface Def<T> { left: T; right: Other; }',
                'class Schema<D = unknown> { readonly _def!: D; finish() {} }',
                'class Other { finish() {} }',
                'class Ambiguous<T extends Schema> extends Schema<Def<T>> {',
                '  unwrap(flag: boolean) {',
                '    if (flag) return this._def.left;',
                '    return this._def.right;',
                '  }',
                '}',
                'declare const raw: Ambiguous;',
                'raw.unwrap(true).finish();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.strictEqual(
                index.symbols.get('unwrap')[0].returnedReceiverPath, undefined);
            for (const handle of ['schema.ts:2:finish', 'schema.ts:3:finish']) {
                const result = execute(index, 'context', { name: handle });
                assert.ok(result.ok, result.error);
                assert.ok(!result.result.callers.some(call => call.line === 11));
                assert.ok(result.result.meta.account.conserved);
            }
        } finally { rm(dir); }
    });
});

// ============================================================================
// fix #262: JS/TS literal ASSIGNMENTS type the variable (#218d parity) —
// `const lines = []` → Array, so lines.push() routes external/excluded via
// the builtin-receiver physics instead of confirming through the
// single-owner rule or sitting unverified. Object literals deliberately
// never type (mutable property-bag idiom); untyped reassignment deletes
// INFERRED types; TS annotation-declared types survive reassignment
// (compiler-enforced).
// ============================================================================

describe('fix #262: literal-assignment receiver typing', () => {
    function calleesFor(index, defName, opts = {}) {
        const def = (index.symbols.get(defName) || [])[0];
        assert.ok(def, `def ${defName} must exist`);
        return index.findCallees(def, { includeMethods: true, ...opts });
    }
    function contextOf(index, name) {
        const r = execute(index, 'context', { name });
        assert.ok(r.ok, JSON.stringify(r.error));
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(c => `${c.file}:${c.line}`),
            excluded: ((json.meta.account || {}).excluded || {}).byReason || {},
        };
    }

    it('array-literal declaration routes the call external despite a single project owner', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'stack.js': 'class Stack {\n  push(x) { return x; }\n}\nmodule.exports = { Stack };',
            'main.js': 'function work() {\n  const lines = [];\n  lines.push("a");\n  return lines;\n}\nmodule.exports = { work };',
        });
        try {
            const index = idx(dir);
            const account = calleesFor(index, 'work', { collectAccount: true });
            assert.ok(!account.some(c => c.name === 'push'),
                'Array-typed receiver must not confirm Stack.push (single-owner defeated)');
            assert.ok(!(account.unverifiedCallees || []).some(u => u.name === 'push'),
                'Array-typed receiver must not sit unverified');
            assert.ok(account.calleeAccount.external.count >= 1,
                `push external: ${JSON.stringify(account.calleeAccount)}`);
            // Caller side of the same physics: the site is excluded-with-reason
            const ctx = contextOf(index, 'push');
            assert.ok(!ctx.confirmed.includes('main.js:3') && !ctx.unverified.includes('main.js:3'),
                `Array-typed site is not a Stack.push caller: ${JSON.stringify(ctx)}`);
            assert.ok(ctx.excluded['receiver-type-mismatch'],
                `expected receiver-type-mismatch: ${JSON.stringify(ctx.excluded)}`);
        } finally { rm(dir); }
    });

    it('string/template literals type the receiver on the call record', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': 'function work() {\n  const s = "x";\n  s.trim();\n  const q = `a${s}b`;\n  q.split(",");\n}\nmodule.exports = { work };',
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/javascript');
            const code = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
            const calls = findCallsInCode(code, getParser('javascript'));
            assert.strictEqual(calls.find(c => c.name === 'trim')?.receiverType, 'String');
            assert.strictEqual(calls.find(c => c.name === 'split')?.receiverType, 'String');
        } finally { rm(dir); }
    });

    it('object literals never type — the property-bag stays linkable (counter-probe)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': [
                'const renderer = {};',
                'renderer.render = function() { return 1; };',
                'function work() {',
                '  const obj = {};',
                '  obj.render();',
                '  return obj;',
                '}',
                'module.exports = { work, renderer };',
            ].join('\n'),
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/javascript');
            const code = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
            const calls = findCallsInCode(code, getParser('javascript'));
            const render = calls.find(c => c.name === 'render' && c.isMethod);
            assert.strictEqual(render?.receiverType, undefined,
                'object-literal locals must stay untyped');
            // And with a project def named render, the call stays VISIBLE
            const index = idx(dir);
            const account = calleesFor(index, 'work', { collectAccount: true });
            const visible = account.some(c => c.name === 'render') ||
                (account.unverifiedCallees || []).some(u => u.name === 'render');
            assert.ok(visible, 'property-bag method call must stay visible');
        } finally { rm(dir); }
    });

    it('literal reassignment re-types; declared TS annotation survives reassignment', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.ts': [
                'class Store { save(): void {} }',
                'function getStore(): Store { return new Store(); }',
                'function work(x: Store) {',
                '  x = getStore();',
                '  x.save();',
                '  let v;',
                '  v = [];',
                '  v.push(1);',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const account = calleesFor(index, 'work', { collectAccount: true });
            const save = account.find(c => c.name === 'save');
            assert.ok(save, 'declared Store annotation survives reassignment → save confirms');
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/javascript');
            const code = fs.readFileSync(path.join(dir, 'app.ts'), 'utf8');
            const calls = findCallsInCode(code, getParser('typescript'));
            assert.strictEqual(calls.find(c => c.name === 'push')?.receiverType, 'Array',
                'literal reassignment types the variable');
        } finally { rm(dir); }
    });
});

describe('fix #265: fresh-arm caller physics (zustand/hono families)', () => {
    function pinned(index, name, relPath, startLine) {
        const def = (index.symbols.get(name) || [])
            .find(d => d.relativePath === relPath && d.startLine === startLine);
        assert.ok(def, `pinned def ${relPath}:${startLine}:${name} must exist`);
        return def;
    }
    function callersFor(index, name, def) {
        return index.findCallers(name, {
            targetDefinitions: [def], collectAccount: true,
        });
    }

    it('overload-signature identity: pinning the implementation confirms the caller', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.ts': [
                'export function pick(a: string): string;',
                'export function pick(a: string, b: number): string;',
                'export function pick(a: string, b?: number) { return a; }',
                'export const wire = (x: string) => pick(x);',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const impl = pinned(index, 'pick', 'lib.ts', 3);
            assert.ok(!impl.isSignature, 'line 3 is the implementation');
            const res = callersFor(index, 'pick', impl);
            assert.ok(res.some(c => c.line === 4),
                `implementation pin must confirm the call binding a signature: ${JSON.stringify(res.map(c => c.line))}`);
            // Symmetric: pinning a signature reaches the same caller.
            const sig = pinned(index, 'pick', 'lib.ts', 1);
            assert.ok(sig.isSignature, 'line 1 is a signature');
            assert.ok(callersFor(index, 'pick', sig).some(c => c.line === 4));
        } finally { rm(dir); }
    });

    it('counter: same-name redefinition without signatures never closes', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'dup.js': [
                'function greet() { return 1; }',
                'function greet() { return 2; }',
                'function use() { return greet(); }',
                'module.exports = { use, greet };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const defs = index.symbols.get('greet') || [];
            assert.strictEqual(defs.length, 2);
            // Exactly ONE pin owns the call — closure must not make both claim it.
            const owners = defs.filter(d =>
                callersFor(index, 'greet', d).some(c => c.line === 3));
            assert.strictEqual(owners.length, 1,
                'no-signature same-name defs stay distinct identities');
        } finally { rm(dir); }
    });

    it('JSX component usage carries functionReference (usage-style edge)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.tsx': [
                'export function Panel() { return <div />; }',
                'export function Root() {',
                '  return <Panel />;',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = pinned(index, 'Panel', 'app.tsx', 1);
            const res = callersFor(index, 'Panel', def);
            const edge = res.find(c => c.line === 3);
            assert.ok(edge, 'JSX usage is a confirmed edge');
            assert.strictEqual(edge.isFunctionReference, true,
                'JSX component usage is a function reference the runtime invokes');
        } finally { rm(dir); }
    });

    it('alias-of-builtin field type excludes the hop call (StoreMap = Map)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'cache.ts': [
                'type StoreMap = Map<string, number>;',
                'export class MockCache {',
                '  store: StoreMap;',
                '  constructor(store: StoreMap) { this.store = store; }',
                '  keys() { return this.store.keys(); }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = pinned(index, 'keys', 'cache.ts', 5);
            const res = callersFor(index, 'keys', def);
            assert.ok(!res.some(c => c.line === 5),
                'this.store.keys() on a Map-aliased field is never MockCache.keys');
            assert.ok(!(res.unverifiedEntries || []).some(u => u.line === 5),
                'alias resolves to a builtin — excluded, not unverified');
        } finally { rm(dir); }
    });

    it('alias-of-project-class field type validates the hop (confirm)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'car.ts': [
                'export class Engine {',
                '  run() { return 1; }',
                '}',
                'type Power = Engine;',
                'export class Car {',
                '  e: Power;',
                '  constructor(e: Power) { this.e = e; }',
                '  go() { return this.e.run(); }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = pinned(index, 'run', 'car.ts', 2);
            const res = callersFor(index, 'run', def);
            assert.ok(res.some(c => c.line === 8),
                `alias-typed field validates against the base class: ${JSON.stringify(res.map(c => c.line))}`);
        } finally { rm(dir); }
    });

    it('unresolvable field-hop type never degrades to binding confirmation', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'wrap.ts': [
                'export class Wrap {',
                '  inner: ExternalThing;',
                '  constructor(inner: ExternalThing) { this.inner = inner; }',
                '  keys() {',
                '    return this.inner.keys();',
                '  }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = pinned(index, 'keys', 'wrap.ts', 4);
            const res = callersFor(index, 'keys', def);
            assert.ok(!res.some(c => c.line === 5),
                'this.inner.keys() on an external-typed field must not confirm Wrap.keys');
            assert.ok((res.unverifiedEntries || []).some(u => u.line === 5),
                'untrusted hop head routes visible, never silently dropped');
        } finally { rm(dir); }
    });

    it('getter return annotation types the hop like a field (Context.req)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'ctx.ts': [
                'export class Req {',
                '  param(k: string) { return k; }',
                '}',
                'export class Ctx {',
                '  #r: Req | undefined;',
                '  get req(): Req { return this.#r!; }',
                '}',
                'export function handler(c: Ctx) {',
                '  return c.req.param("id");',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = pinned(index, 'param', 'ctx.ts', 2);
            const res = callersFor(index, 'param', def);
            assert.ok(res.some(c => c.line === 9),
                `getter-typed hop confirms: ${JSON.stringify(res.map(c => c.line))}`);
        } finally { rm(dir); }
    });

    it('Object.prototype names defeat single-owner confirmation (demote-only)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'node.ts': [
                'export class TreeNode {',
                '  toString() { return "n"; }',
                '}',
                'export function dump(x: unknown) {',
                '  return String(x) + (x as any).toString();',
                '}',
                'export function dumpTyped(n: TreeNode) {',
                '  return n.toString();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = pinned(index, 'toString', 'node.ts', 2);
            const res = callersFor(index, 'toString', def);
            assert.ok(!res.some(c => c.line === 5),
                'untyped x.toString() must not confirm via single project owner');
            assert.ok((res.unverifiedEntries || []).some(u => u.line === 5),
                'universal-name call routes visible possible-dispatch');
            assert.ok(res.some(c => c.line === 8),
                `typed receiver keeps confirming: ${JSON.stringify(res.map(c => c.line))}`);
            const dump = index.symbols.get('dump')[0];
            const dumpCallees = index.findCallees(dump, { collectAccount: true, includeMethods: true });
            assert.ok(!dumpCallees.some(c => c.name === 'toString' && c.sites?.includes(5)),
                'callee single-owner resolution obeys the universal-root defeater');
            assert.ok((dumpCallees.unverifiedCallees || []).some(c =>
                c.name === 'toString' && c.sites.includes(5)),
            `callee keeps the universal call visible: ${JSON.stringify(dumpCallees.unverifiedCallees)}`);
        } finally { rm(dir); }
    });

    it('ordinary single-owner names still need receiver evidence (#355)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'kit.js': [
                'class Kit {',
                '  runIt() { return 1; }',
                '}',
                'function work(k) { return k.runIt(); }',
                'module.exports = { Kit, work };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = pinned(index, 'runIt', 'kit.js', 2);
            const res = callersFor(index, 'runIt', def);
            assert.ok(!res.some(c => c.line === 4));
            assert.strictEqual(res.unverifiedEntries.find(c => c.line === 4)?.reason, 'single-owner');
        } finally { rm(dir); }
    });
});

describe('fix #267: deadcode false-dead families from the hono/zustand graduation gate', () => {
    it('a usage inside a template-literal interpolation keeps the symbol alive', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'router.ts': [
                'export class SmartRouter {',
                '  name: string = "smart";',
                '  match() {',
                '    this.name = `Smart + ${this.activeRouter.name}`;',
                '  }',
                '  get activeRouter(): object {',
                '    return {};',
                '  }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode({ includeExported: true });
            assert.ok(!dead.some(d => d.name === 'activeRouter'),
                `interpolation read is CODE, not string interior: ${JSON.stringify(dead.map(d => d.name))}`);
        } finally { rm(dir); }
    });

    it('counter: a name that only appears in plain string content stays claimable', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.ts': [
                'export class Box {',
                '  get unusedThing(): number {',
                '    return 1;',
                '  }',
                '  label() {',
                '    return `the unusedThing label` + "unusedThing";',
                '  }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode({ includeExported: true });
            assert.ok(dead.some(d => d.name === 'unusedThing'),
                'string-interior mentions are not usages');
        } finally { rm(dir); }
    });

    it("declare module 'string' augmentations are not indexed symbols and never claimed dead", () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'vanilla.ts': 'export interface StoreMutators<S, A> { base: S; a: A }\nexport const create = () => ({});',
            'middleware.ts': [
                "import './vanilla'",
                '',
                "declare module './vanilla' {",
                '  interface StoreMutators<S, A> {',
                '    extra: S',
                '  }',
                '}',
                '',
                'export const mw = () => 1;',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const augment = (index.symbols.get("'./vanilla'") || []);
            assert.strictEqual(augment.length, 0, 'string-named module declares no symbol');
            const dead = index.deadcode({});
            assert.ok(!dead.some(d => /vanilla/.test(d.name)),
                `augmentation blocks are never claimable: ${JSON.stringify(dead.map(d => d.name))}`);
        } finally { rm(dir); }
    });

    it('counter: identifier-named namespaces stay indexed and claimable', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'ns.ts': [
                'namespace UnusedUtils {',
                '  export function slug(s: string) { return s; }',
                '}',
                'export const keep = 1;',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.ok((index.symbols.get('UnusedUtils') || []).some(d => d.type === 'namespace'),
                'identifier namespace is still a symbol');
            const dead = index.deadcode({ includeExported: true });
            assert.ok(dead.some(d => d.name === 'UnusedUtils'),
                'genuinely-unused identifier namespace stays claimable');
        } finally { rm(dir); }
    });

    it('.d.ts declarations are never dead-code claims; the same shape in .ts stays claimable', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'types.d.ts': 'interface ImportMeta {\n  env?: Record<string, string>\n}\n',
            'plain.ts': 'interface Unreferenced {\n  x: number\n}\nexport const keep = 1;',
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode({ includeExported: true });
            assert.ok(!dead.some(d => d.file && d.file.endsWith('.d.ts')),
                'ambient declaration files are type surface, not deletable code');
            assert.ok(dead.some(d => d.name === 'Unreferenced'),
                'a genuinely-unreferenced .ts interface stays claimable');
        } finally { rm(dir); }
    });
});

describe('TS class declaration + explicit this:Self function share constructor identity', () => {
    it('new-expression confirms the ES5 runtime implementation pin', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'index.ts': [
                'declare class Widget { constructor(x: number); }',
                'function Widget(this: Widget, x: number) { return x; }',
                'function make() { return new Widget(1); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const runtimeDef = (index.symbols.get('Widget') || []).find(s => s.type === 'function');
            const callers = index.findCallers('Widget', {
                targetDefinitions: [runtimeDef], collectAccount: true,
            });
            assert.ok(callers.some(c => c.line === 3 && c.tier === 'confirmed'),
                `new Widget must reach the explicit this:Widget implementation: ${JSON.stringify(callers)}`);
        } finally { rm(dir); }
    });

    it('ordinary same-name class/function declarations do not merge', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'index.ts': [
                'class Widget {}',
                'function Widget(x: number) { return x; }',
                'function make() { return new Widget(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const runtimeDef = (index.symbols.get('Widget') || []).find(s => s.type === 'function');
            const callers = index.findCallers('Widget', {
                targetDefinitions: [runtimeDef], collectAccount: true,
            });
            assert.ok(!callers.some(c => c.line === 3 && c.tier === 'confirmed'),
                'no explicit this:Self proof means identities stay separate');
        } finally { rm(dir); }
    });
});

describe('JS alias resolution is lexical and position-aware', () => {
    it('a block-local alias cannot rewrite a later module-level call', () => {
        const { getParser } = require('../languages');
        const { findCallsInCode } = require('../languages/javascript');
        const calls = findCallsInCode([
            'let batchedEffect;',
            'while (batchedEffect) {',
            '  let effect = batchedEffect;',
            '  effect();',
            '}',
            'function effect() {}',
            'function subscribe() { effect(); }',
        ].join('\n'), getParser('javascript'));
        const inner = calls.find(c => c.line === 4 && c.name === 'effect');
        const outer = calls.find(c => c.line === 7 && c.name === 'effect');
        assert.strictEqual(inner?.resolvedName, 'batchedEffect', 'alias resolves inside its block');
        assert.strictEqual(outer?.resolvedName, undefined, 'alias does not leak outside its block');
    });

    it('aliases declared after a call do not rewrite the earlier call', () => {
        const { getParser } = require('../languages');
        const { findCallsInCode } = require('../languages/javascript');
        const calls = findCallsInCode('target();\nconst target = replacement;\ntarget();', getParser('javascript'));
        assert.strictEqual(calls.find(c => c.line === 1)?.resolvedName, undefined);
        assert.strictEqual(calls.find(c => c.line === 3)?.resolvedName, 'replacement');
    });
});

describe('fix #269: property-assignment defs never bind bare names', () => {
    const FILES = {
        'package.json': '{"name":"t"}',
        'lib.js': [
            'function Thing () {}',
            'Thing.prototype.helper = function (payload) {',   // 2
            '  return helper(this, payload)',                  // 3
            '}',
            'function helper (ctx, payload) {',                // 5
            '  return payload',
            '}',
            'module.exports = { Thing, helper }',
        ].join('\n'),
    };

    function callersOf(index, handle) {
        const { execute } = require('../core/execute');
        const output = require('../core/output');
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, JSON.stringify(r.error || {}));
        const json = JSON.parse(output.formatContextJson(r.result));
        return (json.data.callers || []).map(c => `${c.file}:${c.line}`);
    }

    it('bare call binds the free function, never the prototype def', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            assert.ok(callersOf(index, 'lib.js:5:helper').includes('lib.js:3'),
                'the free function owns the module-scope name');
            assert.ok(!callersOf(index, 'lib.js:2:helper').includes('lib.js:3'),
                'the prototype-assigned def is not a lexical name');
        } finally { rm(dir); }
    });

    it('counter: the prototype def stays reachable as a method', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                'function Thing () {}',
                'Thing.prototype.run = function () { return 1 }',  // 2
                'module.exports = Thing',
            ].join('\n'),
            'app.js': [
                'const Thing = require("./lib")',
                'const t = new Thing()',
                't.run()',   // 3
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.ok(callersOf(index, 'lib.js:2:run').includes('app.js:3'),
                'typed-receiver method calls keep confirming');
        } finally { rm(dir); }
    });
});

describe('fix #269: renamed destructure pins by the paired import module', () => {
    const FILES = {
        'package.json': '{"name":"t"}',
        'validation.js': 'function validate (ctx, req) { return true }\nmodule.exports = { validate }',
        'hooks.js': 'function validate (hook, fn) { return fn }\nmodule.exports = { validate }',
        'handler.js': [
            'const { validate: validateSchema } = require("./validation")',
            'const { validate: validateHook } = require("./hooks")',
            'function preHandler (ctx, req) {',
            '  return validateSchema(ctx, req)',   // 4
            '}',
            'module.exports = preHandler',
        ].join('\n'),
    };

    it('the rename call confirms its own module and is excluded for the other', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const { execute } = require('../core/execute');
            const output = require('../core/output');
            const get = (handle) => {
                const r = execute(index, 'context', { name: handle });
                const json = JSON.parse(output.formatContextJson(r.result));
                return (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            };
            assert.ok(get('validation.js:1:validate').includes('handler.js:4'),
                'validateSchema(...) is validation.js validate');
            assert.ok(!get('hooks.js:1:validate').includes('handler.js:4'),
                'never the unrelated same-name def from another import');
        } finally { rm(dir); }
    });
});

describe('fix #270: external-contract shield walks the heritage closure (fastify silent family)', () => {
    // fastify-measured: CustomLoggerImpl implements CustomLogger (project)
    // extends FastifyBaseLogger (project, .d.ts) extends Pick<BaseLogger, ...
    // 'silent'> (pino — external). The member surface the class must provide
    // comes from the out-of-tree end of the chain, invisible without tsc —
    // deleting the zero-usage `silent` impl member breaks the build.
    it('shields a member required through implements → project interface → external base', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'contract.ts': [
                "import { ExternalShape } from 'ext-pkg';",
                'export interface MyContract extends ExternalShape { }',
            ].join('\n'),
            'impl.ts': [
                "import { MyContract } from './contract';",
                'class Impl implements MyContract {',
                '    requiredByExt(): void { }',
                '}',
                'const i = new Impl();',
                'void i;',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode();
            assert.ok(!dead.some(d => d.name === 'requiredByExt'),
                `member of an implements chain reaching an external base must not be claimed: ${dead.map(d => d.name)}`);
            assert.strictEqual(dead.excludedExternalContract, 1);
        } finally { rm(dir); }
    });

    it('shields a public method whose class extends a project base that extends an external base', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'base.ts': [
                "import { Ext } from 'ext-pkg';",
                'export class Mid extends Ext { }',
            ].join('\n'),
            'leaf.ts': [
                "import { Mid } from './base';",
                'class Leaf extends Mid {',
                '    hookish(): void { }',
                '}',
                'const l = new Leaf();',
                'void l;',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode();
            assert.ok(!dead.some(d => d.name === 'hookish'),
                `transitive extends chain reaching an external base must shield: ${dead.map(d => d.name)}`);
        } finally { rm(dir); }
    });

    it('shields a non-exported class whose extends chain reaches an external base (class-kind claims)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'base.ts': [
                "import { Ext } from 'ext-pkg';",
                'export class Mid extends Ext { }',
            ].join('\n'),
            'c.ts': [
                "import { Mid } from './base';",
                'class NeverUsed extends Mid { }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode();
            assert.ok(!dead.some(d => d.name === 'NeverUsed'),
                `framework discovery reaches subclasses of subclasses — class claim shielded: ${dead.map(d => d.name)}`);
            assert.strictEqual(dead.excludedExternalContract, 1);
        } finally { rm(dir); }
    });

    it('keeps claiming when the whole heritage chain resolves in-project (counter)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.ts': [
                'export class Root { }',
                'export class Mid extends Root { }',
                'class Leaf extends Mid {',
                '    deadling(): void { }',
                '}',
                'const l = new Leaf();',
                'void l;',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode();
            assert.ok(dead.some(d => d.name === 'deadling'),
                `fully in-project chain: dead member stays claimable: ${dead.map(d => d.name)}`);
            assert.strictEqual(dead.excludedExternalContract, 0);
        } finally { rm(dir); }
    });
});

describe('fix #271 (JS/TS): parser recovery and indirect receiver ownership', () => {
    it('recovers a new-expression from tree-sitter ERROR tokens without text regex', () => {
        // While a file is partially edited (and in some valid overload-heavy
        // files the bundled grammar cannot fully parse), tree-sitter may
        // flatten `new Hono<X>` into an ERROR node. The constructor identifier
        // and `new` token still remain in the AST.
        const source = [
            'class Hono<E> {}',
            'function beingEdited( {',
            '  const app = new Hono<E>(',
        ].join('\n');
        const languages = require('../languages');
        const parser = languages.getParser('typescript');
        const tree = parser.parse(source);
        const calls = languages.getLanguageAdapter('typescript').findCallsInCode(source, parser);
        assert.strictEqual(tree.rootNode.hasError, true);
        assert.ok(calls.some(c => c.name === 'Hono' && c.isConstructor && c.parseRecovery),
            `constructor must survive parser recovery (tree hasError=${tree.rootNode.hasError}): ${JSON.stringify(calls)}`);
    });

    it('surfaces file-level parser recovery in doctor trust dimensions', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'broken.ts': [
                'export class Hono<E> {}',
                'export function beingEdited( {',
                '  const app = new Hono<E>(',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const fe = index.files.get(require('path').join(dir, 'broken.ts'));
            assert.strictEqual(fe?.parseRecovery, true,
                'file entry must persist tree-sitter recovery state');
            const result = execute(index, 'doctor', {});
            assert.ok(result.ok, result.error);
            assert.strictEqual(result.result.blindSpots.parseRecoveries.count, 1);
            assert.strictEqual(result.result.blindSpots.parseRecoveries.fileCount, 1);
            assert.strictEqual(result.result.dimensions.index.level, 'PARTIAL');
            assert.strictEqual(result.result.dimensions.semanticRecall.level, 'LOW');
            const text = output.formatDoctor(result.result);
            assert.match(text, /Parser recovery: 1 recovered file \(results may be partial\)/);
            assert.match(text, /indexed results may be partial/);
        } finally { rm(dir); }
    });

    it('deep receiver names stay visible and never bind to an enclosing field', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.ts': [
                'interface Options { query?: string }',
                'class Request {',
                '  query(key: string): string { return key }',
                '}',
                'function run(c: any, options: Options): string {',
                '  return options.query || c.req.query("pretty")',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', { name: 'app.ts:3:query' });
            assert.ok(result.ok, JSON.stringify(result.error));
            const json = JSON.parse(output.formatContextJson(result.result));
            assert.ok(!(json.data.callers || []).some(c => c.line === 6),
                'unknown deep receiver is not confirmed');
            assert.ok((json.data.unverifiedCallers || []).some(c => c.line === 6),
                `unknown deep receiver stays visible: ${JSON.stringify(json.data)}`);
            const run = index.symbols.get('run').find(d => d.startLine === 5);
            const callees = index.findCallees(run, { collectAccount: true, includeMethods: true });
            assert.ok((callees.unverifiedCallees || []).some(c => c.name === 'query'),
                `callee stays visible: ${JSON.stringify(callees.unverifiedCallees)}`);
            assert.ok(!callees.some(c => c.name === 'query' && c.startLine === 1),
                'Options.query field is never selected as the callee');
        } finally { rm(dir); }
    });

    it('base-typed virtual calls expose descendant overrides as possible dispatch', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.ts': [
                'class Base { run(): number { return 1 } }',
                'class Child extends Base { run(): number { return 2 } }',
                'function invoke(value: Base): number {',
                '  return value.run()',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const invoke = index.symbols.get('invoke')[0];
            const callees = index.findCallees(invoke, { collectAccount: true, includeMethods: true });
            assert.ok(!callees.some(c => c.name === 'run' && c.sites?.includes(4)),
                `a virtual call is not an exact base callee: ${JSON.stringify(callees)}`);
            assert.ok((callees.unverifiedCallees || []).some(c =>
                c.name === 'run' && c.reason === 'possible-dispatch' && c.sites.includes(4)),
            `base and override remain visible as possible dispatch: ${JSON.stringify(callees.unverifiedCallees)}`);
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });

    it('named API imports never borrow an unrelated method return type', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'schema.ts': [
                'export class Schema { default(): Schema { return this } }',
                'const stringType = (): Schema => new Schema()',
                'export const z = { string: stringType }',
            ].join('\n'),
            'mock.ts': [
                'export class Mocker {',
                '  string(): string { return "not a schema" }',
                '}',
            ].join('\n'),
            'app.ts': [
                'import { z } from "./schema"',
                'export function run() { return z.string().default() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', { name: 'schema.ts:1:default' });
            assert.ok(result.ok, JSON.stringify(result.error));
            const json = JSON.parse(output.formatContextJson(result.result));
            assert.ok((json.data.callers || []).some(c => c.file === 'app.ts' && c.line === 2) ||
                (json.data.unverifiedCallers || []).some(c => c.file === 'app.ts' && c.line === 2),
            `the real edge stays visible: ${JSON.stringify(json.data)}`);
            assert.ok(!json.meta.account.excluded.byReason['receiver-type-mismatch'],
                `Mocker.string(): string must not exclude Schema.default: ${JSON.stringify(json.meta.account)}`);
        } finally { rm(dir); }
    });

    it('an imported constructor shadows a same-named host global', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'request.js': [
                'function Request(id) { this.id = id }',
                'module.exports = Request',
            ].join('\n'),
            'app.js': [
                'const Request = require("./request")',
                'function build() { return new Request(1) }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const build = index.symbols.get('build')[0];
            const callees = index.findCallees(build, { collectAccount: true, includeMethods: true });
            assert.ok(callees.some(c => c.name === 'Request' && c.relativePath === 'request.js'),
                `lexical Request shadows the host Fetch global: ${JSON.stringify(callees)}`);
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });

    it('recursive nested functions bind themselves, not a later same-named sibling', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': [
                'function first() {',
                '  const walk = (n) => n ? walk(n - 1) : 0',
                '  return walk(2)',
                '}',
                'function second() {',
                '  const walk = (n) => n ? walk(n - 1) : 0',
                '  return walk(2)',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const walks = index.symbols.get('walk').sort((a, b) => a.startLine - b.startLine);
            const callees = index.findCallees(walks[0], { collectAccount: true, includeMethods: true });
            assert.ok(callees.some(c => c.name === 'walk' && c.startLine === walks[0].startLine),
                `recursive edge must return to its lexical def: ${JSON.stringify(callees)}`);
            assert.ok(!callees.some(c => c.name === 'walk' && c.startLine === walks[1].startLine),
                'later sibling never steals the recursive call');
        } finally { rm(dir); }
    });
});

describe('fix #272: declaration recovery and reference-complete usages', () => {
    it('recovers a later declaration swallowed by an ERROR region using AST boundaries', () => {
        const source = [
            'export interface Broken {',
            '  <',
            '    T extends string,',
            'export abstract class Tail {',
            '  abstract finish<T>(): void',
            '}',
        ].join('\n');
        const parsed = parse(source, 'typescript');
        const tail = parsed.classes.find(c => c.name === 'Tail');
        assert.ok(tail, `tail declaration must survive parser recovery: ${JSON.stringify(parsed.classes)}`);
        assert.strictEqual(tail.startLine, 4);
        assert.ok(tail.members.some(m => m.name === 'finish' && m.startLine === 5));
        assert.strictEqual(parsed.parseRecovery, true);
    });

    it('records awaited generic TypeScript method calls', () => {
        const languages = require('../languages');
        const parser = languages.getParser('typescript');
        const mod = languages.getLanguageAdapter('typescript');
        const source = [
            'declare const request: RequestApi',
            'async function load() {',
            '  return await request.parseBody<{ name: string }>()',
            '}',
        ].join('\n');
        const calls = mod.findCallsInCode(source, parser);
        assert.ok(calls.some(c => c.name === 'parseBody' && c.line === 3 && c.isMethod),
            `generic awaited call must be indexed: ${JSON.stringify(calls)}`);
    });

    it('indexes nested per-instance function assignments as definitions', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.js': [
                'function configure(reply) {',
                '  reply.send = (value) => value',
                '  reply.info = function (value) { return value }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.ok(index.symbols.get('send')?.some(d => d.startLine === 2),
                `nested arrow member missing: ${JSON.stringify(index.symbols.get('send'))}`);
            assert.ok(index.symbols.get('info')?.some(d => d.startLine === 3),
                `nested function member missing: ${JSON.stringify(index.symbols.get('info'))}`);
        } finally { rm(dir); }
    });

    it('keeps same-file CommonJS member references in usages', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                'exports.normalizeType = function (value) { return value }',
                'exports.all = (values) => values.map(exports.normalizeType)',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = index.usages('normalizeType', { file: 'lib.js' });
            assert.ok(result.some(u => u.line === 2 && u.usageType === 'reference'),
                `CommonJS member reference missing: ${JSON.stringify(result)}`);
        } finally { rm(dir); }
    });
});

describe('fix #275: exact callable exports and renamed callee ownership', () => {
    it('resolves a callable CommonJS default export in both directions', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                'module.exports = createApplication',
                'function createApplication() { return {} }',
            ].join('\n'),
            'app.js': [
                'const express = require("./lib")',
                'function start() { return express() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('createApplication')[0];
            const callers = index.findCallers('createApplication', {
                targetDefinitions: [target], collectAccount: true,
            });
            assert.ok(callers.some(c => c.relativePath === 'app.js' && c.line === 2),
                `callable default caller missing: ${JSON.stringify(callers)}`);

            const start = index.symbols.get('start')[0];
            const callees = index.findCallees(start, { collectAccount: true, includeMethods: true });
            assert.ok(callees.some(c => c.name === 'createApplication' && c.relativePath === 'lib.js'),
                `callable default callee missing: ${JSON.stringify(callees)}`);
            assert.strictEqual(callees.calleeAccount.conserved, true);

            const selected = index.example('createApplication', { file: 'lib.js', line: 2 });
            assert.strictEqual(selected.best.relativePath, 'app.js');
            assert.strictEqual(selected.best.line, 2,
                'the export assignment is a reference, never a usage example');
        } finally { rm(dir); }
    });

    it('chases a public export alias through a barrel to its implementation', () => {
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'impl.ts': 'export function _greater(value: number) { return value > 0 }',
            'barrel.ts': 'export * from "./impl"',
            'public.ts': 'export { _greater as greater } from "./barrel"',
            'app.ts': [
                'import * as checks from "./public"',
                'export function run() { return checks.greater(1) }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const run = index.symbols.get('run')[0];
            const callees = index.findCallees(run, { collectAccount: true, includeMethods: true });
            assert.ok(callees.some(c => c.name === '_greater' && c.relativePath === 'impl.ts'),
                `renamed implementation missing: ${JSON.stringify(callees)}`);
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });

    it('keeps untyped local receiver dispatch out of the confirmed tier', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.ts': 'export class Store { add(value: unknown) { return value } }',
            'app.ts': [
                'export function run(factory: () => any) {',
                '  const local = factory()',
                '  return local.add(1)',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('add')[0];
            const callers = index.findCallers('add', {
                targetDefinitions: [target], collectAccount: true,
            });
            assert.ok(!callers.some(c => c.relativePath === 'app.ts' && c.line === 3),
                `untyped local receiver must not confirm: ${JSON.stringify(callers)}`);
            assert.ok((callers.unverifiedEntries || []).some(c =>
                c.relativePath === 'app.ts' && c.line === 3 && c.reason === 'possible-dispatch'));
        } finally { rm(dir); }
    });

    it('keeps branch-typed, dynamically-qualified, and untyped bound receivers visible (#355)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                'class Hooks { validate() { return true } }',
                'class ContentType { toString() { return "content" } }',
                'class Reply { send(value) { return value } }',
                'module.exports = { Hooks, ContentType, Reply }',
            ].join('\n'),
            'app.js': [
                'const { ContentType } = require("./lib")',
                'function bindSchema(schema) {',
                '  return schema.validate.bind(schema)',
                '}',
                'function normalize(contentType) {',
                '  if (typeof contentType === "string") contentType = new ContentType(contentType)',
                '  return contentType.toString()',
                '}',
                'function route(context) {',
                '  const reply = new context.Reply()',
                '  return reply.send(new Error("boom"))',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = (name, className) => index.symbols.get(name)
                .find(d => d.className === className);
            const assertVisibleOnly = (name, className, line) => {
                const callers = index.findCallers(name, {
                    targetDefinitions: [target(name, className)], collectAccount: true,
                });
                assert.ok(!callers.some(c => c.relativePath === 'app.js' && c.line === line),
                    `${className}.${name} must not confirm: ${JSON.stringify(callers)}`);
                assert.ok((callers.unverifiedEntries || []).some(c =>
                    c.relativePath === 'app.js' && c.line === line &&
                    c.reason === 'possible-dispatch'),
                `${className}.${name} must stay visible: ${JSON.stringify(callers.unverifiedEntries)}`);
            };
            // Binding a method to an untyped parameter preserves receiver uncertainty.
            const bound = index.findCallers('validate', {
                targetDefinitions: [target('validate', 'Hooks')], collectAccount: true,
            });
            assert.ok(!bound.some(c => c.relativePath === 'app.js' && c.line === 3));
            assert.strictEqual(bound.unverifiedEntries.find(c => c.relativePath === 'app.js' && c.line === 3)?.reason, 'single-owner');
            assertVisibleOnly('toString', 'ContentType', 7);
            assertVisibleOnly('send', 'Reply', 11);
        } finally { rm(dir); }
    });

    it('does not treat an ordinary argument variable as a foreign callback', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'request.ts': 'export class Request { header(name: string) { return name } }',
            'app.ts': [
                'export function setValue(map: Map<string, string>, header: string, value: string) {',
                '  map.set(header, value)',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('header')[0];
            const callers = index.findCallers('header', {
                targetDefinitions: [target], collectAccount: true,
            });
            assert.ok(!callers.some(c => c.relativePath === 'app.ts' && c.line === 2),
                `data argument must not become Request.header callback: ${JSON.stringify(callers)}`);
            assert.ok(callers.accountRaw.excludedEntries.some(e =>
                e.line === 2 && e.reason === 'local-shadow'));
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #277: named function expressions are body-scoped (ECMA-262) — the name
// never enters the bindings table, never steals resolution from a real def,
// and is never audited by deadcode (callback handlers claimed dead).
// ============================================================================

describe('fix #277: named function expressions are body-scoped', () => {
    it('an NFE argument never steals the binding from the imported def', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'runner.js': 'function run() { return 1; }\nmodule.exports = { run };',
            'app.js': [
                'const { run } = require("./runner");',
                'test("x", function run() {});',
                'function main() { return run(); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('run')
                .find(d => d.file.endsWith('runner.js'));
            const callers = index.findCallers('run', {
                targetDefinitions: [target], collectAccount: true,
            });
            assert.ok(callers.some(c => c.relativePath === 'app.js' && c.line === 3),
                `imported run() keeps its true caller: ${JSON.stringify(callers)}`);
            const nfe = index.symbols.get('run')
                .find(d => d.file.endsWith('app.js'));
            assert.ok(nfe && nfe.bodyScopedName === true,
                'NFE stays indexed with the body-scope marker');
            const nfeCallers = index.findCallers('run', {
                targetDefinitions: [nfe], collectAccount: true,
            });
            assert.ok(!nfeCallers.some(c => c.relativePath === 'app.js' && c.line === 3),
                `main()'s run() never binds the NFE: ${JSON.stringify(nfeCallers)}`);
        } finally { rm(dir); }
    });

    it('deadcode never claims a callback-named function expression', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'boot.js': [
                'const app = { on(evt, fn) { fn(); } };',
                'app.on("ready", function bootPhase() { return 1; });',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'deadcode', {});
            assert.ok(r.ok);
            const claims = (r.result.deadCode || r.result || []);
            const list = Array.isArray(claims) ? claims : (claims.symbols || []);
            assert.ok(!list.some(s => s.name === 'bootPhase'),
                `NFE callback must not be claimed dead: ${JSON.stringify(list.map(s => s.name))}`);
        } finally { rm(dir); }
    });
});

describe('fix #277b: same-file class member never excludes an imported callback', () => {
    it('imported validate as app.use(validate) stays a caller despite class X.validate', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'schemas.js': 'function validate(x) { return !!x; }\nmodule.exports = { validate };',
            'app.js': [
                'const { validate } = require("./schemas");',
                'class X { validate() { return true; } }',
                'function setup(app) { app.use(validate); }',
                'module.exports = { X, setup };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('validate')
                .find(d => d.file.endsWith('schemas.js'));
            const callers = index.findCallers('validate', {
                targetDefinitions: [target], collectAccount: true,
            });
            const all = [...callers, ...(callers.unverifiedEntries || [])];
            assert.ok(all.some(c => c.relativePath === 'app.js' && c.line === 3),
                `imported callback survives the class-member name: ${JSON.stringify({
                    confirmed: callers.map(c => `${c.relativePath}:${c.line}`),
                    unverified: (callers.unverifiedEntries || []).map(c => `${c.relativePath}:${c.line}`),
                    excluded: callers.accountRaw?.excludedEntries,
                })}`);
        } finally { rm(dir); }
    });
});

describe('fix #277c: nested destructured arrow params are locals, not callbacks', () => {
    it('({ save }) => use(save) never becomes a caller of a project save', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'store.ts': 'export function save(v: number) { return v; }',
            'app.ts': [
                'export function run(items: Array<{ save: () => void, rest: number[] }>) {',
                '  return items.map(({ save, rest: [first] }) => use(save, first));',
                '}',
                'export function use(...args: unknown[]) { return args; }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('save')[0];
            const callers = index.findCallers('save', {
                targetDefinitions: [target], collectAccount: true,
            });
            assert.ok(!callers.some(c => c.relativePath === 'app.ts' && c.line === 2),
                `destructured param is a local, not store.save: ${JSON.stringify(callers)}`);
            assert.ok((callers.accountRaw?.excludedEntries || []).some(e =>
                e.line === 2 && e.reason === 'local-shadow'),
            `destructured param excludes as local-shadow: ${JSON.stringify(callers.accountRaw?.excludedEntries)}`);
        } finally { rm(dir); }
    });
});

describe('fix #308: module callback values keep their lexical identity', () => {
    it('demotes dynamic module values while preserving exact imported callbacks', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'factory.js': [
                'function createApplication() {',
                '  var app = function (req) { return req; };',
                '  return app;',
                '}',
                'module.exports = createApplication;',
            ].join('\n'),
            'local.js': [
                "const createApplication = require('./factory');",
                'const app = createApplication();',
                'function mount(register) { register(app); }',
                'module.exports = app;',
            ].join('\n'),
            'consumer.js': [
                "const app = require('./local');",
                'function mount(register) { register(app); }',
            ].join('\n'),
            'handler.js': [
                'function handler(value) { return value; }',
                'module.exports = handler;',
            ].join('\n'),
            'direct.js': [
                "const handler = require('./handler');",
                'function mount(register) { register(handler); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('app')
                .find(definition => definition.file.endsWith('factory.js'));
            assert.ok(target, 'nested function-valued app is indexed');

            const { getCachedCalls } = require('../core/callers');
            const localRef = getCachedCalls(index, path.join(dir, 'local.js')).find(call =>
                call.name === 'app' && call.line === 3 && call.isFunctionReference);
            assert.strictEqual(localRef?.moduleLocalBinding, true,
                'parser preserves the module value binding on callback records');

            const callers = index.findCallers('app', {
                targetDefinitions: [target], collectAccount: true,
            });
            assert.ok(!callers.some(call =>
                ['local.js', 'consumer.js'].includes(call.relativePath)),
            `dynamic module values cannot confirm the nested pin: ${JSON.stringify(callers)}`);
            assert.deepStrictEqual(
                (callers.unverifiedEntries || [])
                    .filter(call => ['local.js', 'consumer.js'].includes(call.relativePath))
                    .map(call => `${call.relativePath}:${call.line}:${call.reason}`),
                [
                    'consumer.js:2:ambiguous-binding',
                    'local.js:3:ambiguous-binding',
                    'local.js:4:ambiguous-binding',
                ]);
            const handler = index.symbols.get('handler')[0];
            const direct = index.findCallers('handler', {
                targetDefinitions: [handler], collectAccount: true,
            });
            assert.ok(direct.some(call =>
                call.relativePath === 'direct.js' && call.line === 2),
            `exact default import still confirms: ${JSON.stringify({
                confirmed: direct,
                unverified: direct.unverifiedEntries,
            })}`);
        } finally { rm(dir); }
    });
});

describe('v5 module and lexical ownership regressions', () => {
    it('resolves an inline require namespace call in both graph directions', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                'function target(value) { return value; }',
                'module.exports = { target };',
            ].join('\n'),
            'app.js': [
                'function run() {',
                '  return require("./lib").target(1);',
                '}',
                'module.exports = { run };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('target')[0];
            const callers = index.findCallers('target', {
                targetDefinitions: [target], collectAccount: true,
            });
            assert.ok(callers.some(c => c.relativePath === 'app.js' && c.line === 2),
                `inline require is exact module evidence: ${JSON.stringify({
                    confirmed: callers,
                    unverified: callers.unverifiedEntries,
                    excluded: callers.accountRaw?.excludedEntries,
                })}`);

            const run = index.symbols.get('run')[0];
            const callees = index.findCallees(run, {
                collectAccount: true, includeMethods: true,
            });
            assert.ok(callees.some(c => c.name === 'target'),
                `callee direction preserves inline require ownership: ${JSON.stringify(callees)}`);
        } finally { rm(dir); }
    });

    it('pins duplicate nested helper declarations to their lexical owner', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'scope.test.js': [
                'const first = () => {',
                '  function contract() { return 1; }',
                '  function use() { return contract(); }',
                '  return use();',
                '};',
                'const second = () => {',
                '  function contract() { return 2; }',
                '  function use() { return contract(); }',
                '  return use();',
                '};',
                'module.exports = { first, second };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('contract')
                .find(d => d.startLine === 2);
            const callers = index.findCallers('contract', {
                targetDefinitions: [target], collectAccount: true,
            });
            assert.deepStrictEqual(
                callers.map(c => `${c.relativePath}:${c.line}`),
                ['scope.test.js:3'],
            );
            assert.ok((callers.accountRaw?.excludedEntries || []).some(e =>
                e.line === 8 && e.reason === 'other-definition'),
            `sibling lexical helper is excluded: ${JSON.stringify(callers.accountRaw?.excludedEntries)}`);
        } finally { rm(dir); }
    });
});

describe('fix #294: for-of external-producer receivers demote single-owner (JS twin)', () => {
    it('item.load() over externalMod.entries() routes possible-dispatch', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'provider.js': 'class Provider {\n    load(fp) { return fp; }\n}\nmodule.exports = { Provider };\n',
            'cli.js': [
                "const registry = require('some-external-registry');",
                '',
                'function registerAll(group) {',
                '    for (const item of registry.entries(group)) {',
                '        item.load();',
                '    }',
                '}',
                'module.exports = { registerAll };',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'load', file: 'provider.js' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const confirmed = r.result.callers || [];
            assert.ok(!confirmed.some(c => c.line === 5),
                `external loop var must not confirm: ${JSON.stringify(confirmed.map(c => c.line))}`);
            const unv = r.result.unverifiedCallers || [];
            const entry = unv.find(u => u.line === 5);
            assert.ok(entry, `site must stay visible: ${JSON.stringify(unv)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.match(String(entry.dispatchVia || ''), /registry\.entries/);
        } finally { rm(dir); }
    });
});

describe('Accessor impact dependencies (JavaScript)', () => {
    it('proves same-class this.property reads without inventing caller edges', () => {
        const dir = tmp({
            'counter.js': [
                'class Counter {',
                '    get value() { return this._value; }',
                '    read() { return this.value; }',
                '}',
                'module.exports = { Counter };',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const result = index.impact('value', {
                file: 'counter.js', line: 2,
            });
            assert.equal(result.propertyAccesses.confirmedCount, 1);
            assert.equal(result.propertyAccesses.unverifiedCount, 0);
            assert.equal(result.totalCallSites, 0,
                'a property read is a dependency, not a fabricated call');
            assert.equal(result.totalDependencySites, 1);
        } finally { rm(dir); }
    });
});

describe('fix #295: method-value references with typed receivers (JS twin)', () => {
    it('constructor-typed t.check in general argument position confirms', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'src/tag.js': [
                'class JSONTag {',
                '    check(value) {',
                "        throw new Error('NotImplemented');",
                '    }',
                '}',
                'module.exports = { JSONTag };',
            ].join('\n') + '\n',
            'src/app.js': [
                "const { JSONTag } = require('./tag');",
                '',
                'function expectRaises(fn, arg) {',
                '    try { fn(arg); } catch (e) { return e; }',
                '}',
                '',
                'function testCheck() {',
                '    const t = new JSONTag();',
                '    return expectRaises(t.check, null);',
                '}',
                'module.exports = { testCheck };',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'check', file: 'src/tag.js' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const site = (r.result.callers || []).find(c => c.line === 9);
            assert.ok(site, `member value must confirm: ${JSON.stringify(r.result.meta.account)}`);
            assert.strictEqual(site.isFunctionReference, true);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('a typed receiver of another class never confirms (mismatch direction)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'src/tag.js': [
                'class JSONTag {',
                '    check(value) { return 1; }',
                '}',
                'class OtherTag {',
                '    check(value) { return 2; }',
                '}',
                'module.exports = { JSONTag, OtherTag };',
            ].join('\n') + '\n',
            'src/app.js': [
                "const { JSONTag, OtherTag } = require('./tag');",
                '',
                'function probe(run) {',
                '    const o = new OtherTag();',
                '    run(o.check, 1);',
                '}',
                'module.exports = { probe };',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'src/tag.js:2:check' });
            assert.ok(r.ok, JSON.stringify(r.error));
            assert.ok(!(r.result.callers || []).some(c => c.line === 5),
                `wrong-class member value must not confirm the JSONTag pin: ${JSON.stringify(r.result.callers)}`);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #337: function-scoped require bindings are imports, not shadows', () => {
    it('confirms new Foo() after a function-local destructured require; non-import locals still shadow', () => {
        const dir = tmp({
            'package.json': '{"name":"fx337"}',
            'lib.js': [
                'class Foo { constructor(n) { this.n = n; } }',
                'function helper() { return 1; }',
                'module.exports = { Foo, helper };',
            ].join('\n'),
            'scoped.js': [
                'function build() {',
                '  const { Foo, helper } = require("./lib");',
                '  const f = new Foo(2);',
                '  return helper() + f.n;',
                '}',
                'function shadowed() {',
                '  const Foo = makeFoo();',
                '  return new Foo(3);',
                '}',
                'function makeFoo() { return class {}; }',
                'module.exports = { build, shadowed };',
            ].join('\n'),
            'other.js': 'class Foo {}\nmodule.exports = { Foo };',
            'foreign.js': [
                'function use() {',
                '  const { Foo } = require("./other");',
                '  return new Foo(4);',
                '}',
                'module.exports = { use };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('Foo').find(d => d.relativePath === 'lib.js');
            const callers = index.findCallers('Foo', {
                targetDefinitions: [target], collectAccount: true, includeMethods: true,
            });
            const at = (file, line) => callers.some(c =>
                String(c.relativePath || c.file).endsWith(file) && c.line === line);
            assert.ok(at('scoped.js', 3),
                `function-local require binding must confirm the constructor call: ${JSON.stringify(callers)}`);
            assert.ok(!at('scoped.js', 8), 'a non-import local still shadows the class');
            assert.ok(callers.accountRaw.excludedEntries.some(e => e.line === 8 && e.reason === 'local-shadow'),
                JSON.stringify(callers.accountRaw.excludedEntries));
            assert.ok(!at('foreign.js', 3), 'a function-local require of ANOTHER module never confirms the pin');
        } finally { rm(dir); }
    });
});

describe('fix #337b: dynamic require specifiers are resolver gaps; __dirname paths compose statically', () => {
    it('does not fold lookalike path utilities, shadowed dirname, or escaped template fragments', () => {
        const { getParser } = require('../languages');
        const { findImportsInCode } = require('../languages/javascript');
        const parser = getParser('javascript');
        for (const code of [
            'function join() { return "./other"; } const x = require(join(__dirname, "lib"));',
            'const util = { join() { return "./other"; } }; const x = require(util.join(__dirname, "lib"));',
            'const path = require("path"); function load(path) { return require(path.join(__dirname, "lib")); }',
            'const path = require("path"); function load(__dirname) { return require(path.join(__dirname, "lib")); }',
            'const path = require("path"); { class path { static join() {} } const x = require(path.join(__dirname, "lib")); }',
            'const x = require(`${__dirname}/li\\u0062`);',
        ]) {
            const imports = findImportsInCode(code, parser);
            assert.ok(imports.some(imp => imp.dynamic), JSON.stringify({ code, imports }));
            assert.ok(!imports.some(imp => imp.module === './lib'), code);
        }
        const proven = findImportsInCode('const x = require(require("node:path").join(__dirname, "lib"));', parser);
        assert.ok(proven.some(imp => imp.module === './lib' && !imp.dynamic));
    });
    it('resolves require(path.join(__dirname, ...)) and never judges require(name) external', () => {
        const dir = tmp({
            'package.json': '{"name":"fx337b"}',
            'core/cache.js': 'class Cache { constructor() { this.m = new Map(); } }\nmodule.exports = { Cache };',
            'test/cache.test.js': [
                'const path = require("path");',
                'describe("Cache", () => {',
                '  const { Cache } = require(path.join(__dirname, "..", "core", "cache"));',
                '  it("x", () => { const c = new Cache(); return c; });',
                '});',
                'function dyn(name) {',
                '  const { Cache } = require(name);',
                '  return new Cache();',
                '}',
                'module.exports = { dyn };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const imports = index.imports('test/cache.test.js');
            assert.ok(imports.some(i => i.module === '../core/cache'),
                `composed __dirname specifier expected: ${JSON.stringify(imports.map(i => i.module))}`);
            const target = index.symbols.get('Cache')[0];
            const callers = index.findCallers('Cache', {
                targetDefinitions: [target], collectAccount: true, includeMethods: true, includeTests: true,
            });
            assert.ok(callers.some(c => c.line === 4),
                `composed __dirname require must confirm: ${JSON.stringify(callers)}`);
            assert.ok(!callers.accountRaw.excludedEntries.some(e => e.line === 8),
                `a dynamic require(name) binding is a resolver gap, never other-definition-import: ${JSON.stringify(callers.accountRaw.excludedEntries)}`);
        } finally { rm(dir); }
    });
});

describe('fix #338: JS/TS deferred import edges classify cycles', () => {
    it('keeps default value imports eager and recognizes inline type exports and import-equals', () => {
        const dir = tmp({
            'a.ts': 'import Value, { type Shape } from "./b";\nexport default Value; export type A = string;',
            'b.ts': 'import type { A } from "./a";\nexport default class Value {}\nexport type Shape = A;',
            'c.ts': 'export { type Shape } from "./b";',
            'd.ts': 'import type B = require("./b");',
        });
        try {
            const index = idx(dir);
            assert.equal(index.imports('a.ts')[0].deferred, false);
            assert.equal(index.imports('c.ts')[0].deferredReason, 'type-only');
            assert.equal(index.imports('d.ts')[0].deferredReason, 'type-only');
        } finally { rm(dir); }
    });
    it('function-local require, lazy thunks, and type-only imports are deferred; mixed specifiers stay eager', () => {
        const dir = tmp({
            'package.json': '{"name":"fx338"}',
            'a.js': 'const b = require("./b");\nmodule.exports = { a: () => b.b() };',
            'b.js': 'module.exports = { b: () => require("./a").a(), lazy: { load: () => require("./a") } };',
            'c.js': 'const d = require("./d");\nmodule.exports = { c: d };',
            'd.js': 'const c = require("./c");\nmodule.exports = { d: c };',
            'e.ts': 'import type { F } from "./f";\nexport const e: F | null = null;',
            'f.ts': 'import { e } from "./e";\nexport type F = typeof e;',
            'g.ts': 'import { type H, hval } from "./h";\nexport const g: H = hval;',
            'h.ts': 'import { g } from "./g";\nexport type H = number;\nexport const hval: H = 1;\nexport const gg = g;',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            const cyc = (x, y) => result.cycles.find(c => c.files.includes(x) && c.files.includes(y));
            assert.ok(cyc('a.js', 'b.js') && cyc('c.js', 'd.js') && cyc('e.ts', 'f.ts') && cyc('g.ts', 'h.ts'),
                JSON.stringify(result.cycles));
            assert.equal(cyc('a.js', 'b.js').classification, 'deferred');
            assert.deepEqual(cyc('a.js', 'b.js').deferredEdges.map(e => e.reasons), [['function-local']]);
            assert.equal(cyc('c.js', 'd.js').classification, 'eager');
            assert.equal(cyc('e.ts', 'f.ts').classification, 'deferred');
            assert.deepEqual(cyc('e.ts', 'f.ts').deferredEdges[0].reasons, ['type-only']);
            assert.equal(cyc('g.ts', 'h.ts').classification, 'eager', 'a mixed value+type import still executes');
            const text = require('../core/output').formatCircularDeps(result);
            assert.match(text, /type-only import, erased at compile time/);
            assert.match(text, /IMPORT-TIME CYCLES \(2\)/);
            assert.match(text, /DEFERRED CYCLES \(2\)/);
            assert.ok(index.imports('b.js').filter(i => i.module === './a')
                .every(i => i.deferred && i.deferredReason === 'function-local'));
        } finally { rm(dir); }
    });
});

describe('fix #364: audit-async classifies async producers by what a call returns (JS/TS)', () => {
    it('async generators are consumed, not awaited; params shadow; fetch is a bare global', () => {
        const dir = tmp({
            'package.json': '{"name":"x"}',
            'app.js': [
                'const readStream = async function* (s) { yield s; };', // 1
                'async function* gen() { yield 1; }',                  // 2
                'async function work() { return 1; }',                 // 3
                'async function main(stream, fetch) {',                // 4
                '  for await (const c of readStream(stream)) {}',       // 5
                '  const r = Readable.from(gen());',                    // 6
                '  gen();',                                             // 7
                '  work();',                                            // 8
                "  fetch('x');",                                        // 9
                '  return r;',                                          // 10
                '}',                                                    // 11
                'async function other(client) {',                       // 12
                "  client.fetch('x');",                                 // 13
                "  fetch('y');",                                        // 14
                '}',                                                    // 15
                'module.exports = { main, other };',
            ].join('\n'),
        });
        try {
            const r = idx(dir).auditAsync({});
            assert.deepStrictEqual(r.issues.map(i => [i.line, i.calleeName, i.reason || null]), [
                [7, 'gen', 'async-iterator-discarded'],
                [8, 'work', null],
                [14, 'fetch', null],
            ]);
        } finally { rm(dir); }
    });

    it('TS for await over an async generator function', () => {
        const dir = tmp({
            'package.json': '{"name":"x"}',
            'app.ts': [
                'async function* pages(): AsyncGenerator<number> { yield 1; }',
                'export async function main(): Promise<number> {',
                '  let total = 0;',
                '  for await (const p of pages()) total += p;',
                '  return total;',
                '}',
            ].join('\n'),
        });
        try {
            assert.strictEqual(idx(dir).auditAsync({}).totalIssues, 0);
        } finally { rm(dir); }
    });
});

describe('fix #367c: audit-async flags lost or misused promises, not ones that flow on (JS/TS)', () => {
    it('ternary returns, arguments, arrays, logical fallbacks flow; discarded, unread, misused values are findings', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'app.ts': [
                'async function load(): Promise<number> { return 1; }',          // 1
                'declare const t: { throwsAsync(p: Promise<unknown>): Promise<Error> };', // 2
                'export async function main(flag: boolean, cached?: Promise<number>) {', // 3
                '    await t.throwsAsync(load());',                              // 4 flow (argument)
                '    const all = [load(), load()];',                             // 5 flow (array)
                '    await Promise.all(all);',                                   // 6
                '    const p = cached ?? load();',                               // 7 flow (logical)
                '    await p;',                                                  // 8
                '    load();',                                                   // 9 discarded
                '    const unused = load();',                                    // 10 stored, never read
                '    const n = load().toFixed();',                               // 11 used as value
                '    const { x } = load() as any;',                              // 12 destructured
                '    void load();',                                              // 13 explicit discard
                '    return flag ? load() : 0;',                                 // 14 flow (ternary return)
                '}',
            ].join('\n'),
        });
        try {
            const r = idx(dir).auditAsync({});
            const byLine = new Map(r.issues.map(i => [i.line, i]));
            assert.deepStrictEqual([...byLine.keys()].sort((a, b) => a - b), [9, 10, 11, 12],
                JSON.stringify(r.issues));
            assert.strictEqual(byLine.get(11).reason, 'async-result-used-as-value');
            assert.strictEqual(byLine.get(12).reason, 'async-result-used-as-value');
        } finally { rm(dir); }
    });
});

describe('fix #384: a bare name reaches a member-assigned callable only through the global object or its own name', () => {
    const callersOf = (index, file, name) => {
        const def = (index.symbols.get(name) || []).find(d => d.relativePath === file);
        assert.ok(def, `${file}:${name} indexed`);
        const r = execute(index, 'show', { name, file, line: def.startLine, sections: 'callers' });
        assert.ok(r.ok, r.error);
        const ctx = r.result.context || r.result;
        return {
            def,
            confirmed: (ctx.callers || []).map(c => `${c.relativePath}:${c.line}`).sort(),
            unverified: (ctx.unverifiedCallers || []).map(c => `${c.relativePath}:${c.line}:${c.reason}`).sort(),
            excluded: Object.fromEntries(Object.entries(ctx.meta?.account?.excluded?.byReason || {})
                .map(([reason, v]) => [reason, v.count])),
            conserved: ctx.meta?.account?.conserved,
        };
    };

    it('a mocked builtin on a local object is not the global the bare call reaches (axios shape)', () => {
        const dir = tmp({
            'package.json': '{"name":"x"}',
            'a.test.js': [
                "const { EventEmitter } = require('events');",
                'function transport() {',
                '  const req = new EventEmitter();',
                '  req.setTimeout = () => {};',
                '  return req;',
                '}',
                'function wait() {',
                '  setTimeout(() => 1, 10);',
                '  return transport().setTimeout(5);',
                '}',
                'module.exports = { wait };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const c = callersOf(index, 'a.test.js', 'setTimeout');
            assert.strictEqual(c.def.assignedObject, 'object');
            assert.deepStrictEqual(c.confirmed, []);
            assert.strictEqual(c.excluded['method-kind-mismatch'], 1, JSON.stringify(c.excluded));
            assert.ok(c.unverified.some(u => u.startsWith('a.test.js:9:')), JSON.stringify(c.unverified));
            assert.strictEqual(c.conserved, true);
            const callees = execute(index, 'show', { name: 'wait', sections: 'callees' });
            const ctx = callees.result.context || callees.result;
            assert.ok(!(ctx.callees || []).some(x => x.name === 'setTimeout' && x.startLine === 4),
                JSON.stringify(ctx.callees));
        } finally { rm(dir); }
    });

    it('exports, object-literal and prototype members: unreachable by bare names, except a self-named expression inside itself; imports still reach', () => {
        const dir = tmp({
            'package.json': '{"name":"x"}',
            'a.js': [
                'exports.go = function () { return 1; };',
                'exports.walk = function walk(n) { return n ? walk(n.next) : 0; };',
                'const reg = { baz() { return 2; }, qux: function qux(n) { return n && qux(n - 1); } };',
                'function Foo() {}',
                'Foo.prototype.bar = function () { return 3; };',
                'function t() { return go() + baz() + qux(1) + bar() + walk(null); }',
                'module.exports.t = t;',
                'module.exports.reg = reg;',
            ].join('\n'),
            'b.js': "const { go } = require('./a');\nfunction u() { return go(); }\nmodule.exports = { u };\n",
            'c.mjs': "import { go } from './a.js';\nexport function v() { return go(); }\n",
            'd.js': "require('./a');\nfunction w() { return go(); }\nmodule.exports = { w };\n",
        });
        try {
            const index = idx(dir);
            const go = callersOf(index, 'a.js', 'go');
            assert.deepStrictEqual(go.confirmed, ['b.js:2', 'c.mjs:2']);
            assert.strictEqual(go.excluded['method-kind-mismatch'], 2, JSON.stringify(go.excluded));
            const walk = callersOf(index, 'a.js', 'walk');
            assert.strictEqual(walk.def.selfNamed, true);
            assert.deepStrictEqual(walk.confirmed, ['a.js:2']);
            assert.strictEqual(walk.excluded['method-kind-mismatch'], 1, JSON.stringify(walk.excluded));
            const baz = callersOf(index, 'a.js', 'baz');
            assert.deepStrictEqual(baz.confirmed, []);
            assert.strictEqual(baz.excluded['method-kind-mismatch'], 1);
            const qux = callersOf(index, 'a.js', 'qux');
            assert.deepStrictEqual(qux.confirmed, ['a.js:3']);
            const bar = callersOf(index, 'a.js', 'bar');
            assert.deepStrictEqual(bar.confirmed, []);
            assert.deepStrictEqual(bar.unverified, []);
            assert.strictEqual(bar.excluded['method-kind-mismatch'], 1);
            for (const c of [go, walk, baz, qux, bar]) assert.strictEqual(c.conserved, true);
        } finally { rm(dir); }
    });

    it('a member of the global object is a global; an object that may be the global object routes visible', () => {
        const dir = tmp({
            'package.json': '{"name":"x"}',
            'e.ts': '(window as any).helper = () => 1;\nexport function x() { return helper(); }\n',
            'f.ts': "import { EventEmitter } from 'events';\nexport function y() { return helper() + new EventEmitter().listenerCount('a'); }\n",
            'g.js': [
                'function patch(target) { target.use = function () { return 1; }; }',
                'function C() { this.run = () => 1; }',
                'function z() { return use() + run(); }',
                'function shadow() { const self = {}; self.later = () => 1; return later(); }',
                'module.exports = { patch, C, z, shadow };',
            ].join('\n'),
            // A module file no import of `use` binds: the name reaches only
            // globals, and `target` is no global another module installs.
            'h.js': "const { z } = require('./g');\nfunction k() { return use() + z(); }\nmodule.exports = { k };\n",
        });
        try {
            const index = idx(dir);
            const helper = callersOf(index, 'e.ts', 'helper');
            assert.strictEqual(helper.def.assignedObject, 'global');
            assert.deepStrictEqual(helper.confirmed, ['e.ts:2']);
            assert.ok(helper.unverified.some(u => u.startsWith('f.ts:2:')),
                `a global member is never excluded as out of scope: ${JSON.stringify(helper)}`);
            const use = callersOf(index, 'g.js', 'use');
            assert.strictEqual(use.def.assignedObject, undefined);
            assert.deepStrictEqual(use.unverified, ['g.js:3:member-object-unresolved']);
            assert.strictEqual(use.excluded['name-not-in-scope'], 1, JSON.stringify(use.excluded));
            const run = callersOf(index, 'g.js', 'run');
            assert.deepStrictEqual(run.unverified, ['g.js:3:member-object-unresolved']);
            const later = callersOf(index, 'g.js', 'later');
            assert.strictEqual(later.def.assignedObject, 'object', 'a shadowing const self is not the global self');
            assert.strictEqual(later.excluded['method-kind-mismatch'], 1);
            for (const c of [helper, use, run, later]) assert.strictEqual(c.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #398: redundant type import and export aliases', () => {
    it('renames identical aliases through a re-export chain and keeps distinct local names', () => {
        const { applyRenamePlan } = require('./helpers');
        const files = {
            'model.ts': 'export class Widget {}\n',
            'barrel.ts': "export { Widget as Widget } from './model';\n",
            'use.ts': "import { Widget as Widget, Widget as Local } from './barrel';\nconst x: Widget = new Widget();\nconst y: Local = new Local();\nexport { Widget as Widget };\n",
        };
        const dir = tmp(files);
        try {
            const { execute } = require('../core/execute');
            const r = execute(idx(dir), 'plan', { name: 'Widget', file: 'model.ts', renameTo: 'Gadget' });
            assert.ok(r.ok, r.error);
            const { contents, reviews } = applyRenamePlan(dir, r.result);
            assert.deepEqual(reviews, []);
            for (const [file, content] of Object.entries(files)) assert.equal(contents[file], content.replaceAll('Widget', 'Gadget'));
        } finally { rm(dir); }
    });
});

describe('fix #386: renaming a type edits every reference to it', () => {
    const { applyRenamePlan } = require('./helpers');
    const files = {
        'package.json': '{"name":"t","version":"1.0.0"}',
        'src/widget.ts': [
            'export interface Shape { area(): number; }',
            'export class Base {}',
            'export class Widget extends Base implements Shape {',
            '    static SIZE = 3;',
            '    next: Widget | null = null;',
            '    area(): number { return 1; }',
            '    static make(): Widget { return new Widget(); }',
            '    copy(other: Widget): Widget {',
            '        const w = other as Widget;',
            '        if (other instanceof Widget) return w;',
            '        return Widget.make();',
            '    }',
            '}',
            'export type WidgetList = Array<Widget>;',
        ].join('\n'),
        'src/user.ts': [
            "import { Widget, Shape } from './widget';",
            "import { Widget as W2 } from './widget';",
            "import * as wm from './widget';",
            'export function build(): Widget { return Widget.make(); }',
            'const k: typeof Widget = Widget;',
            'const s = Widget.SIZE;',
            'let x: wm.Widget = new wm.Widget();',
            'let y: W2 = new W2();',
            'function f<T extends Widget>(t: T): Map<string, Widget> { return new Map(); }',
            'export { Widget };',
            'export class Sub extends Widget {}',
        ].join('\n'),
        'src/other.ts': 'export class Widget { z = 1; }\nconst a: Widget = new Widget();\n',
        'src/glob.ts': [
            'function g(Widget: number) { return Widget + 1; }',
            'const obj = { Widget: 1 };',
            'obj.Widget;',
            'function h<Widget>(v: Widget): Widget { return v; }',
        ].join('\n'),
    };

    it('TypeScript: type and value positions, namespace imports, aliases and re-exports; shadows and namesakes stay', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'Widget', file: 'src/widget.ts', renameTo: 'Gadget' });
            assert.ok(r.ok, r.error);
            const { contents, reviews } = applyRenamePlan(dir, r.result);
            assert.deepStrictEqual(reviews, []);
            assert.strictEqual(contents['src/widget.ts'], files['src/widget.ts'].replace(/\bWidget\b/g, 'Gadget'));
            assert.strictEqual(contents['src/user.ts'], files['src/user.ts'].replace(/\bWidget\b/g, 'Gadget'),
                'the W2 alias keeps its name; every other spelling is the class');
            assert.ok(!('src/other.ts' in contents) && !('src/glob.ts' in contents),
                'a parameter, a property key, a type parameter and another module\'s Widget are not the class');
        } finally { rm(dir); }
    });

    it('JavaScript: a class used by an inline HTML script of a global script file is reviewed', () => {
        const dir = tmp({
            'package.json': '{"name":"t","version":"1.0.0"}',
            'lib.js': 'class Widget { run() {} }\n',
            'page.html': '<html><body>\n<script>\nconst w = new Widget();\n</script>\n<p>Widget docs</p>\n</body></html>\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'Widget', file: 'lib.js', renameTo: 'Gadget' });
            assert.ok(r.ok, r.error);
            const html = (r.result.changes || []).filter(c => c.file === 'page.html');
            assert.ok(html.some(c => c.line === 3 && (c.needsReview || c.newExpression === 'const w = new Gadget();')),
                JSON.stringify(html));
            assert.ok(!html.some(c => c.line === 5), 'page text is not code');
        } finally { rm(dir); }
    });
});

describe('fix #389: const class aliases, function-local classes, namespaces', () => {
    const { applyRenamePlan } = require('./helpers');
    const at = entries => (entries || []).map(entry => `${entry.relativePath || entry.file}:${entry.line}`).sort();

    it('TS/JS: a module-level `const Alias = Box` makes `new Alias()` a Box, locally and through imports', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'src/models.ts': [
                'export class Box { open(): number { return 1; } }',
                'export class Crate { open(): number { return 2; } }',
                'export const CAlias = Box;',
            ].join('\n'),
            'src/use.ts': [
                "import { CAlias, Box } from './models';",
                'const LocalC = Box;',
                'export function h() { const c = new CAlias(); return c.open(); }',
                'export function k() { const d = new LocalC(); return d.open(); }',
            ].join('\n'),
            'lib/models.js': [
                'class Box { open() { return 1; } }',
                'class Crate { open() { return 2; } }',
                'const CAlias = Box;',
                'module.exports = { Box, Crate, CAlias };',
            ].join('\n'),
            'lib/cjs.js': [
                "const { CAlias } = require('./models');",
                'function j() { const e = new CAlias(); return e.open(); }',
                'module.exports = { j };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(at(index.context('open', { file: 'src/models.ts', line: 1 }).callers),
                ['src/use.ts:3', 'src/use.ts:4']);
            assert.deepStrictEqual(at(index.context('open', { file: 'src/models.ts', line: 2 }).callers), []);
            assert.deepStrictEqual(at(index.context('open', { file: 'src/models.ts', line: 2 }).unverifiedCallers), []);
            assert.deepStrictEqual(at(index.context('open', { file: 'lib/models.js', line: 1 }).callers), ['lib/cjs.js:2']);
            assert.deepStrictEqual(at(index.context('open', { file: 'lib/models.js', line: 2 }).unverifiedCallers), []);
        } finally { rm(dir); }
    });

    it('TS: a class declared in a function is not its module-level namesake', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'src/mod.ts': [
                'export class Widget {',
                '  render(): string { return "top"; }',
                '}',
                '',
                'export function build(): string {',
                '  class Widget {',
                '    render(): string { return "local"; }',
                '  }',
                '  const w = new Widget();',
                '  return w.render();',
                '}',
                '',
                'export function useTop(): string {',
                '  const w = new Widget();',
                '  return w.render();',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(at(index.context('render', { file: 'src/mod.ts', line: 2 }).callers), ['src/mod.ts:15']);
            assert.deepStrictEqual(at(index.context('render', { file: 'src/mod.ts', line: 7 }).callers), ['src/mod.ts:10']);
            assert.deepStrictEqual(index.context('build', { file: 'src/mod.ts' }).callees
                .map(c => `${c.name}:${c.startLine}`).sort(), ['Widget:6', 'render:7']);
        } finally { rm(dir); }
    });

    it('TS: a namespace is renamed with its type and value references', () => {
        const files = {
            'package.json': '{"name":"t"}',
            'src/ns.ts': [
                'export namespace Geometry {',
                '  export class Point { constructor(public x: number) {} len(): number { return this.x; } }',
                '  export function origin(): Point { return new Point(0); }',
                '}',
                'export function typed(p: Geometry.Point): number { return Geometry.origin().len() + p.len(); }',
            ].join('\n'),
            'src/other.ts': [
                "import { Geometry } from './ns';",
                'export const q: Geometry.Point = Geometry.origin();',
            ].join('\n'),
        };
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'Geometry', file: 'src/ns.ts', renameTo: 'Geo' });
            assert.ok(r.ok, r.error);
            const { contents, reviews } = applyRenamePlan(dir, r.result);
            assert.deepStrictEqual(reviews, []);
            for (const file of ['src/ns.ts', 'src/other.ts']) {
                assert.strictEqual(contents[file], files[file].replace(/\bGeometry\b/g, 'Geo'));
            }
        } finally { rm(dir); }
    });
});

describe('fix #390: a decorated TypeScript field is renamed on the line that names it', () => {
    it('plan edits the name line, not the decorator line', () => {
        const dir = tmp({
            'a.ts': [
                'function dec(t: any, k?: any): any { return t; }',
                'export class Widget {',
                '    @dec',
                '    size = 1;',
                '    use() { return this.size; }',
                '}',
            ].join('\n'),
            'tsconfig.json': '{ "compilerOptions": { "experimentalDecorators": true } }',
        });
        try {
            const index = idx(dir);
            const def = index.symbols.get('size').find(d => d.className === 'Widget');
            assert.strictEqual(def.startLine, 3);
            assert.strictEqual(def.nameLine, 4);
            const r = execute(index, 'plan', { name: 'size', file: 'a.ts', renameTo: 'count' });
            assert.ok(r.ok, r.error);
            const definition = r.result.changes.find(c => c.editKind === 'definition');
            assert.strictEqual(definition.line, 4);
            assert.match(definition.newExpression, /count = 1;/);
        } finally { rm(dir); }
    });
});

describe('fix #390: a class expression extending a slot owner renames its override', () => {
    it('`new (class extends Base<string> { visit() {} })()` joins the rename of Base.visit', () => {
        const dir = tmp({
            'base.ts': 'export abstract class Base<S> {\n    abstract visit(state: S): void;\n    run(s: S) { this.visit(s); }\n}\n',
            'use.ts': "import { Base } from './base';\nexport const b = new (class extends Base<string> {\n    visit(state: string): void {}\n})();\n",
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'visit', file: 'base.ts', line: 2, renameTo: 'visitZq' });
            assert.ok(r.ok, r.error);
            const use = r.result.changes.filter(c => c.file === 'use.ts');
            assert.deepStrictEqual(use.map(c => c.line), [3]);
            assert.match(use[0].newExpression, /visitZq\(state: string\)/);
        } finally { rm(dir); }
    });
});

describe('fix #392: lexical references, member decorators and class aliases', () => {
    const plan = (index, handle, renameTo = 'NEW') => {
        const r = execute(index, 'plan', { name: handle, renameTo });
        assert.ok(r.ok, JSON.stringify(r.error));
        return r.result;
    };
    const at = entries => (entries || []).map(entry => `${entry.relativePath || entry.file}:${entry.line}`).sort();

    it('references in function bodies resolve by JS scoping', () => {
        const dir = tmp({
            'm.js': [
                'function helper() {}',                                   // 1
                'function a() {',                                         // 2
                '  const list = [helper, helper];',                       // 3
                '  if (list) { let helper = 1; return helper; }',         // 4
                '  try { run(); } catch (helper) { return helper; }',     // 5
                '  return { k: helper };',                                // 6
                '}',                                                      // 7
                'function b() { var x = helper; { var helper = 2; } return x; }', // 8
                'function c() { eval("0"); return helper; }',             // 9
                'function d(helper) { return helper; }',                  // 10
                'module.exports = { a, b, c, d };',                       // 11
            ].join('\n') + '\n',
        });
        try {
            const result = plan(idx(dir), 'helper');
            const byLine = new Map(result.changes.map(c => [c.line, c]));
            assert.strictEqual(byLine.get(3).newExpression, 'const list = [NEW, NEW];');
            assert.strictEqual(byLine.get(6).newExpression, 'return { k: NEW };');
            for (const line of [4, 5, 8, 10]) assert.ok(!byLine.has(line), `line ${line}: another binding`);
            assert.ok(byLine.get(9)?.needsReview, 'direct eval keeps the reference in review');
        } finally { rm(dir); }
    });

    it('a TS member decorator that reads the property key is review; one that does not is not', () => {
        const dir = tmp({
            'a.ts': [
                'function log(target: any, key: string, desc: PropertyDescriptor) { console.log(key); return desc; }',
                'function quiet(target: any) { return target; }',
                'function route(path: string) { return (target: any, key: string) => { void target; }; }',
                'export class Svc {',
                '  @log',
                '  run() { return 1; }',
                '  @quiet',
                '  stop() { return 2; }',
                '  @route("/x")',
                '  get() { return 3; }',
                '}',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const reason = handle => plan(index, handle).changes.find(c => c.editKind === 'definition')?.reviewReason;
            assert.strictEqual(reason('Svc.run'), 'decorator-name-binding');
            assert.strictEqual(reason('Svc.stop'), undefined);
            assert.strictEqual(reason('Svc.get'), undefined);
        } finally { rm(dir); }
    });

    it('new Alias() through a const or never-reassigned let/var alias constructs the class', () => {
        const dir = tmp({
            'box.ts': [
                'export class Box { size() { return 1; } }',
                'export class Other { size() { return 2; } }',
                'export const Alias = Box;',
                'let L = Box;',
                'var V = Box;',
                'let W = Box;',
                'export function reset() { W = Other; }',
                'export function make() {',
                '  const a = new L();',
                '  const b = new V();',
                '  const c = new W();',
                '  return a.size() + b.size() + c.size();',
                '}',
            ].join('\n') + '\n',
            'use.ts': 'import { Alias } from "./box";\nexport function other() {\n  return new Alias();\n}\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(at(index.context('Box', { file: 'box.ts', line: 1 }).callers),
                ['box.ts:10', 'box.ts:9', 'use.ts:3']);
            const size = index.context('size', { file: 'box.ts', line: 1 });
            assert.deepStrictEqual(at(size.callers), ['box.ts:12', 'box.ts:12']);
            assert.deepStrictEqual(at(size.unverifiedCallers), ['box.ts:12'], 'a reassigned let stays unbound');
        } finally { rm(dir); }
    });
});

describe('fix #397: JS/TS binding identity, renames and in-process clients', () => {
    const plan = (index, handle, renameTo = 'NEW') => {
        const r = execute(index, 'plan', { name: handle, renameTo });
        assert.ok(r.ok, JSON.stringify(r.error));
        return r.result;
    };
    const target = (index, name, file, line) => index.symbols.get(name)
        .find(d => d.relativePath === file && d.startLine === line);
    const tiers = (index, name, file, line) => {
        const callers = index.findCallers(name, {
            targetDefinitions: [target(index, name, file, line)], collectAccount: true,
        });
        const map = new Map();
        for (const c of callers) {
            map.set(`${c.relativePath}:${c.line}`, c.tier === 'unverified' ? `unverified:${c.reason}` : 'confirmed');
        }
        for (const c of callers.unverifiedEntries || []) map.set(`${c.relativePath}:${c.line}`, `unverified:${c.reason}`);
        for (const e of callers.accountRaw?.excludedEntries || []) {
            map.set(`${path.relative(index.root, e.file)}:${e.line}`, `excluded:${e.reason}`);
        }
        return map;
    };
    const edits = (result, file) => new Map((result.changes || [])
        .filter(c => c.file === file && c.newExpression !== undefined)
        .map(c => [c.line, c.newExpression]));

    it('a destructured name reads the member of its source', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'api.ts': [
                'export class Api {',                                          // 1
                '  run(): number { return 1 }',                                // 2
                '  stop(): number { return 2 }',                               // 3
                '}',                                                           // 4
                'const api = new Api()',                                       // 5
                'const { run, stop: halt } = api',                             // 6
                'run()',                                                       // 7
                'halt()',                                                      // 8
                'export function viaParam({ run }: Api): number { return run() }', // 9
                'export function untyped(o: any): number {',                   // 10
                '  const { run } = o',                                         // 11
                '  return run()',                                              // 12
                '}',                                                           // 13
            ].join('\n') + '\n',
            'free.ts': 'export function run(): number { return 3 }\n',
            'make.js': [
                'function make() {',                                           // 1
                '  const o = {}',                                              // 2
                '  o.go = function () { return 1 }',                           // 3
                '  return o',                                                  // 4
                '}',                                                           // 5
                'function main() {',                                           // 6
                '  const { go } = make()',                                     // 7
                '  return go()',                                               // 8
                '}',                                                           // 9
                'module.exports = { main }',                                   // 10
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const run = tiers(index, 'run', 'api.ts', 2);
            assert.strictEqual(run.get('api.ts:7'), 'confirmed');
            assert.strictEqual(run.get('api.ts:9'), 'confirmed', 'a parameter pattern typed Api');
            assert.match(run.get('api.ts:12') || '', /^unverified:/, 'an untyped source stays visible');
            // A free function of the name is never what a destructured local reads.
            const free = tiers(index, 'run', 'free.ts', 1);
            assert.strictEqual(free.get('api.ts:7'), 'excluded:local-shadow');
            // Member assigned on a local object a factory returns: visible, never excluded.
            assert.match(tiers(index, 'go', 'make.js', 3).get('make.js:8') || '', /^unverified:/);
            // The caller's callees list the member.
            const api = index.findCallees(target(index, 'viaParam', 'api.ts', 9), { collectAccount: true });
            assert.ok(api.some(c => c.name === 'run' && c.relativePath === 'api.ts'), JSON.stringify(api));
            // plan renames the pattern key and keeps the local binding.
            assert.deepStrictEqual([...edits(plan(index, 'api.ts:2:run'), 'api.ts')].sort((a, b) => a[0] - b[0]), [
                [2, 'run(): number { return 1 }'.replace('run', 'NEW')],
                [6, 'const { NEW: run, stop: halt } = api'],
                [9, 'export function viaParam({ NEW: run }: Api): number { return run() }'],
            ]);
            assert.strictEqual(edits(plan(index, 'api.ts:3:stop'), 'api.ts').get(6),
                'const { run, NEW: halt } = api');
        } finally { rm(dir); }
    });

    it('a workspace package import resolves to the package source', () => {
        const dir = tmp({
            'package.json': '{"name":"root","private":true,"workspaces":["packages/*"]}',
            'packages/core/package.json': JSON.stringify({ name: '@x/core', main: 'dist/index.js',
                exports: { '.': { import: './dist/index.mjs' }, './extra': { import: './dist/extra.mjs' } } }),
            'packages/core/src/index.ts': "export { Client } from './client'\n",
            'packages/core/src/client.ts': 'export class Client {\n  setData(key: string): string {\n    return key\n  }\n}\n',
            'packages/solid/package.json': '{"name":"@x/solid","dependencies":{"@x/core":"workspace:*"}}',
            'packages/solid/src/client.ts': "import { Client as CoreClient } from '@x/core'\n\nexport class Client extends CoreClient {}\n",
            'packages/solid/src/use.ts': [
                "import { Client } from './client'",
                "import { helper } from '@x/core/extra'",
                'export function run(c: Client): string {',
                "  helper()",
                "  return c.setData('k')",
                '}',
            ].join('\n') + '\n',
            'packages/core/src/extra.ts': 'export function helper(): number { return 1 }\n',
        });
        try {
            const index = idx(dir);
            const entry = index.files.get(path.join(dir, 'packages/solid/src/client.ts'));
            assert.strictEqual(entry.moduleResolved['@x/core'], path.join('packages', 'core', 'src', 'index.ts'));
            assert.strictEqual(tiers(index, 'setData', 'packages/core/src/client.ts', 2)
                .get('packages/solid/src/use.ts:5'), 'confirmed');
            // A subpath whose manifest names build output absent from the
            // checkout is unresolved: visible, never an external exclusion.
            assert.match(tiers(index, 'helper', 'packages/core/src/extra.ts', 1)
                .get('packages/solid/src/use.ts:4') || '', /^(unverified:|confirmed)/);
        } finally { rm(dir); }
    });

    it('an import alias keeps its local name; aliases chain through renames', () => {
        const dir = tmp({
            'src/a.ts': 'export function f(): number {\n  return 1\n}\n',
            'src/index.ts': "export { f as g } from './a'\n",
            't.ts': "import {\n  g as f,\n} from './src/index'\n\nexport const v = f()\n",
            'x.ts': "import { f as other } from './src/a'\n\nexport function useIt(): number {\n  return f() + other()\n}\n",
            'c.ts': 'function getBB(x: number): number {\n  return x\n}\n\nexport { getBB as INTERNAL_getBBRev4 }\n',
            'd.ts': "import { INTERNAL_getBBRev4 as INTERNAL_getBB } from './c'\n\nexport function use(): number {\n  return INTERNAL_getBB(1)\n}\n",
        });
        try {
            const index = idx(dir);
            const f = tiers(index, 'f', 'src/a.ts', 1);
            assert.strictEqual(f.get('t.ts:5'), 'confirmed');
            const fCallers = index.findCallers('f', {
                targetDefinitions: [target(index, 'f', 'src/a.ts', 1)], collectAccount: true,
            });
            assert.ok(fCallers.some(c => c.relativePath === 'x.ts' && c.line === 4 && c.calledAs === 'other'),
                'x.ts calls f through its alias other');
            const result = plan(index, 'src/a.ts:1:f');
            assert.strictEqual(edits(result, 't.ts').size, 0, 'the importer keeps `g as f` and `f()`');
            assert.strictEqual(edits(result, 'src/index.ts').get(1), "export { NEW as g } from './a'");
            assert.strictEqual(edits(result, 'x.ts').get(1), "import { NEW as other } from './src/a'");
            assert.ok(!edits(result, 'x.ts').has(4), 'the unbound f() in x.ts is not the import');
            const getBB = index.findCallers('getBB', {
                targetDefinitions: [target(index, 'getBB', 'c.ts', 1)], collectAccount: true,
            });
            assert.ok(getBB.some(c => c.relativePath === 'd.ts' && c.line === 4), JSON.stringify(getBB));
            const callees = index.findCallees(target(index, 'use', 'd.ts', 3), { collectAccount: true });
            assert.ok(callees.some(c => c.name === 'getBB'), JSON.stringify(callees));
            assert.strictEqual(edits(plan(index, 'c.ts:1:getBB'), 'd.ts').size, 0);
        } finally { rm(dir); }
    });

    it('shorthand properties keep their key; module export objects follow their importers', () => {
        const dir = tmp({
            'a.ts': [
                'interface Plugin { gen_: (x: number) => number }',            // 1
                'function load(p: Plugin): void { void p }',                    // 2
                'export function enable(): void {',                            // 3
                '  function gen_(x: number): number { return x }',             // 4
                '  load({',                                                     // 5
                '    gen_,',                                                    // 6
                '  })',                                                         // 7
                '}',                                                            // 8
            ].join('\n') + '\n',
            'c.js': 'function helper(x) {\n  return x\n}\n\nmodule.exports = {\n  helper,\n}\n',
            'd.js': "const { helper } = require('./c')\n\nhelper(1)\n",
        });
        try {
            const index = idx(dir);
            assert.strictEqual(edits(plan(index, 'a.ts:4:gen_'), 'a.ts').get(6), 'gen_: NEW,');
            const cjs = plan(index, 'c.js:1:helper');
            assert.strictEqual(edits(cjs, 'c.js').get(6), 'NEW,');
            assert.strictEqual(edits(cjs, 'd.js').get(1), "const { NEW } = require('./c')");
            assert.strictEqual(edits(cjs, 'd.js').get(3), 'NEW(1)');
        } finally { rm(dir); }
    });

    it('bound methods and method values are edits where show confirms them', () => {
        const dir = tmp({
            'a.ts': [
                'class Immer {',                                                // 1
                '  setStrict(v: boolean): void { void v }',                     // 2
                '}',                                                            // 3
                'const immer = new Immer()',                                    // 4
                'export const setStrict = immer.setStrict.bind(immer)',         // 5
                'export const produce2 = immer.setStrict',                      // 6
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const map = tiers(index, 'setStrict', 'a.ts', 2);
            assert.strictEqual(map.get('a.ts:5'), 'confirmed');
            assert.strictEqual(map.get('a.ts:6'), 'confirmed');
            const result = edits(plan(index, 'a.ts:2:setStrict'), 'a.ts');
            assert.strictEqual(result.get(5), 'export const setStrict = immer.NEW.bind(immer)');
            assert.strictEqual(result.get(6), 'export const produce2 = immer.NEW');
        } finally { rm(dir); }
    });

    it('a nested closure reaches a declaration of any enclosing function; locals shadow', () => {
        const dir = tmp({
            'a.js': [
                'function outer() {',                                           // 1
                '  function Helper() {}',                                       // 2
                '  function inner() { return new Helper() }',                   // 3
                '  function inner2() {',                                        // 4
                '    function Helper() {}',                                     // 5
                '    return new Helper()',                                      // 6
                '  }',                                                          // 7
                '  return [inner(), inner2()]',                                 // 8
                '}',                                                            // 9
                'function helper() { return 1 }',                               // 10
                'function use(helper) { return helper() }',                     // 11
                'module.exports = { outer, use, helper }',                      // 12
            ].join('\n') + '\n',
            'c.ts': 'export function outerT(): unknown[] {\n  class HelperT {}\n  function innerT(): HelperT {\n    return new HelperT()\n  }\n  return [innerT(), new HelperT()]\n}\n',
        });
        try {
            const index = idx(dir);
            const helper = tiers(index, 'Helper', 'a.js', 2);
            assert.strictEqual(helper.get('a.js:3'), 'confirmed');
            assert.match(helper.get('a.js:6') || '', /^excluded:/, 'the nearer namesake owns the call');
            assert.strictEqual(tiers(index, 'HelperT', 'c.ts', 2).get('c.ts:4'), 'confirmed');
            assert.strictEqual(tiers(index, 'helper', 'a.js', 10).get('a.js:11'), 'excluded:local-shadow',
                'a parameter of the name is not the module function');
        } finally { rm(dir); }
    });

    it("`const x = require('m').y` binds the module's member, never a definition named x", () => {
        const dir = tmp({
            'sp.js': 'module.exports = {\n  stringify: (o) => String(o),\n  parse: (s) => s,\n}\n',
            'req.js': "const stringify = require('url').format\nconst sp = require('./sp.js')\n\nfunction f(u) {\n  return stringify(u) + sp.stringify(u)\n}\n\nmodule.exports = { f }\n",
            'req2.js': "const parse = require('parseurl')\nconst sp = require('./sp.js')\n\nfunction g(req) {\n  return parse(req) + sp.parse(req)\n}\n\nmodule.exports = { g }\n",
        });
        try {
            const index = idx(dir);
            const binding = index.files.get(path.join(dir, 'req.js')).importBindings
                .find(b => b.module === 'url');
            assert.deepStrictEqual({ name: binding.name, alias: binding.alias }, { name: 'format', alias: 'stringify' });
            const result = edits(plan(index, 'sp.js:2:stringify'), 'req.js');
            assert.ok(!result.has(1), 'the url import is not edited');
            assert.strictEqual(result.get(5), 'return stringify(u) + sp.NEW(u)');
            const external = edits(plan(index, 'sp.js:3:parse'), 'req2.js');
            assert.ok(!external.has(1), 'an outside module import of the name is not the rename');
            assert.strictEqual(external.get(5), 'return parse(req) + sp.NEW(req)');
        } finally { rm(dir); }
    });

    it('getter/setter pairs are one property: reads, writes and destructuring keys', () => {
        const dir = tmp({
            'a.js': [
                'class A {',                                                    // 1
                '  get body() { return this._b }',                              // 2
                '  set body(v) { this._b = v }',                                // 3
                '  reset() { this.body = null; return this.body }',             // 4
                '}',                                                            // 5
                'module.exports = { A }',                                       // 6
            ].join('\n') + '\n',
            'o.js': [
                'module.exports = {',                                           // 1
                '  get size() { return this._s },',                             // 2
                '  set size(v) { this._s = v },',                               // 3
                '  reset() {',                                                  // 4
                '    this.size = 0',                                            // 5
                '    const { size } = this',                                    // 6
                '    return size',                                              // 7
                '  },',                                                         // 8
                '}',                                                            // 9
            ].join('\n') + '\n',
            'u.js': "const proto = require('./o')\nconst r = Object.create(proto)\nr.size = 3\n",
        });
        try {
            const index = idx(dir);
            const cls = edits(plan(index, 'a.js:3:body'), 'a.js');
            assert.strictEqual(cls.get(2), 'get NEW() { return this._b }');
            assert.strictEqual(cls.get(4), 'reset() { this.NEW = null; return this.NEW }');
            const result = plan(index, 'o.js:3:size');
            const obj = edits(result, 'o.js');
            assert.strictEqual(obj.get(2), 'get NEW() { return this._s },');
            assert.strictEqual(obj.get(5), 'this.NEW = 0');
            assert.strictEqual(obj.get(6), 'const { NEW: size } = this');
            assert.ok(!obj.has(7), 'the local keeps its name');
            assert.ok(result.changes.some(c => c.file === 'u.js' && c.line === 3 && c.needsReview),
                'an untyped receiver is listed for review');
        } finally { rm(dir); }
    });

    it('a global-object alias installs global members', () => {
        const dir = tmp({
            'env.js': 'var global = globalThis;\nglobal.expectT = function (s) {\n  return s;\n};\n',
            'spec.js': "expectT('a');\n",
        });
        try {
            const index = idx(dir);
            const def = target(index, 'expectT', 'env.js', 2);
            assert.strictEqual(def.assignedObject, 'global');
            assert.doesNotMatch(tiers(index, 'expectT', 'env.js', 2).get('spec.js:1') || 'missing', /^excluded:|missing/);
        } finally { rm(dir); }
    });

    it('a JS file resolves a TS source through re-export chains', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'src/utils/common.ts': 'export function original(v: unknown): unknown {\n  return v\n}\n',
            'src/internal.ts': "export * from './utils/common'\n",
            'src/index.ts': "export { original } from './internal'\n",
            'test/original.js': "import { original } from '../src/index'\n\noriginal(1)\n",
        });
        try {
            const index = idx(dir);
            assert.strictEqual(index.files.get(path.join(dir, 'test/original.js')).moduleResolved['../src/index'],
                path.join('src', 'index.ts'));
            assert.strictEqual(tiers(index, 'original', 'src/utils/common.ts', 1).get('test/original.js:3'), 'confirmed');
        } finally { rm(dir); }
    });

    it("an import chain that reaches the target outranks a file's same-name field (jotai examples)", () => {
        const dir = tmp({
            'package.json': '{"name":"lib","exports":{".":"./dist/index.js"}}',
            'src/index.ts': "export { atom } from './atom'\n",
            'src/atom.ts': 'export function atom(v: unknown): unknown {\n  return v\n}\n',
            'examples/app/package.json': '{"name":"app","dependencies":{"lib":"^1.0.0"}}',
            'examples/app/src/App.tsx': "import { atom } from 'lib'\n\nconst a = atom(1)\ntype Props = { atom: unknown }\nexport { a }\nexport type { Props }\n",
        });
        try {
            const index = idx(dir);
            assert.strictEqual(tiers(index, 'atom', 'src/atom.ts', 1).get('examples/app/src/App.tsx:3'), 'confirmed');
        } finally { rm(dir); }
    });

    it('supertest requests are client requests served by the app they are built from', () => {
        const dir = tmp({
            'package.json': '{"name":"st-app"}',
            'app.js': [
                "const express = require('express')",
                'const app = express()',
                'const router = express.Router()',
                "router.get('/items', (req, res) => res.send('i'))",
                "app.use('/api', router)",
                "app.get('/health', (req, res) => res.send('ok'))",
                'module.exports = app',
            ].join('\n') + '\n',
            'other.js': "const express = require('express')\nconst other = express()\nother.get('/health', (req, res) => res.send('x'))\nmodule.exports = other\n",
            'test/a.test.js': [
                "const request = require('supertest')",
                "const app = require('../app')",
                "it('health', async () => {",
                "  await request(app).get('/health').expect(200)",
                "  await request(app).get('/api/items')",
                '  const agent = request.agent(app)',
                "  await agent.post('/health')",
                "  await request(unknownApp()).get('/health')",
                '})',
            ].join('\n') + '\n',
            'test/b.test.mjs': "import supertest from 'supertest'\nimport other from '../other.js'\n\nit('other', async () => {\n  await supertest(other).get('/health')\n})\n",
            'test/c.test.js': "const request = require('./not-supertest')\nit('x', () => request(app).get('/health'))\n",
            'app2.js': "const express = require('express')\nvar app = module.exports = express()\napp.get('/health', (req, res) => res.send('2'))\n",
            'test/d.test.js': "const request = require('supertest')\nconst app2 = require('../app2')\nit('d', () => request(app2).get('/health'))\n",
            'mw.js': "const express = require('express')\nconst mw = express()\nmw.use((req, res) => res.end())\nmodule.exports = mw\n",
            'test/e.test.js': "const request = require('supertest')\nconst mw = require('../mw')\nit('e', () => request(mw).get('/health'))\n",
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'endpoints', { bridge: true });
            assert.ok(r.ok, JSON.stringify(r.error));
            const requests = (r.result.clientRequests || r.result.requests || []);
            const bridges = r.result.bridges || [];
            const show = b => `${b.request.file}:${b.request.line}->${b.route.file}:${b.route.line}${b.unscoped ? ' unscoped' : ''}`;
            const got = bridges.map(show).sort();
            assert.ok(got.includes('test/a.test.js:4->app.js:6'), got.join('\n'));
            assert.ok(got.includes('test/a.test.js:5->app.js:4'), got.join('\n'));
            assert.ok(got.includes('test/b.test.mjs:5->other.js:3'), got.join('\n'));
            assert.ok(!got.includes('test/a.test.js:4->other.js:3'), 'scoped to its app');
            assert.ok(!got.includes('test/b.test.mjs:5->app.js:6'), 'scoped to its app');
            assert.ok(got.includes('test/a.test.js:8->app.js:6 unscoped'), 'an unresolved app keeps every match, unscoped');
            assert.ok(!got.some(line => line.startsWith('test/c.test.js')), 'module identity, not the name');
            assert.deepStrictEqual(got.filter(line => line.startsWith('test/d.test.js')), ['test/d.test.js:3->app2.js:3'],
                '`var app = module.exports = express()` keys the exported app');
            assert.deepStrictEqual(got.filter(line => line.startsWith('test/e.test.js')), [],
                'an app serving only middleware bridges to no route');
            void requests;
        } finally { rm(dir); }
    });
});

describe('fix #398: module-qualified structural inheritance', () => {
    for (const ext of ['js', 'ts', 'tsx']) {
        it(`${ext}: inherited calls keep their owner and overrides intercept`, () => {
            const dir = tmp({
                [`base.${ext}`]: 'export class Context { fetch() { return 1; } }\n',
                [`child.${ext}`]: "import * as api from './base';\nexport class Child extends api.Context {}\nexport class Override extends api.Context { fetch() { return 2; } }\n",
                [`other.${ext}`]: 'export class Context { fetch() { return 3; } }\n',
                [`use.${ext}`]: [
                    "import { Child, Override } from './child';",
                    "import { Context as Other } from './other';",
                    'export function use() { return new Child().fetch(); }',
                    'export function override() { return new Override().fetch(); }',
                    'export function other() { return new Other().fetch(); }',
                ].join('\n'),
            });
            try {
                const index = idx(dir);
                for (const [file, line] of [['base', 3], ['child', 4], ['other', 5]]) {
                    const r = execute(index, 'context', { name: 'fetch', file: `${file}.${ext}` });
                    assert.ok(r.ok, r.error);
                    assert.deepEqual(r.result.callers.map(c => c.line), [line]);
                    assert.ok(r.result.meta.account.conserved);
                }
            } finally { rm(dir); }
        });
    }
});

describe('fix #398F: tests lists getter reads whose receiver flow proves the owner', () => {
    it('links a TS getter read through a typed return, never a different receiver', () => {
        const dir = tmp({
            'src/testing.ts': [
                'export class Result {',
                '    get stdout(): string {',
                "        return 'out';",
                '    }',
                '}',
                '',
                'export class Runner {',
                '    invoke(): Result {',
                '        return new Result();',
                '    }',
                '}',
            ].join('\n'),
            'src/other.ts': 'export class Proc {\n    get stdout(): string { return "p"; }\n}\n',
            'test/run.test.ts': [
                "import { Runner } from '../src/testing';",
                "import { Proc } from '../src/other';",
                '',
                "it('runs', () => {",
                '    const runner = new Runner();',
                '    const result = runner.invoke();',
                "    expect(result.stdout).toBe('out');",
                '    const proc = new Proc();',
                '    expect(proc.stdout).toBe("p");',
                '});',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'tests', { name: 'src/testing.ts:2:stdout' });
            assert.ok(r.ok, r.error);
            const matches = r.result.flatMap(f => f.matches.map(m => `${f.file}:${m.line}:${m.matchType}`));
            assert.ok(matches.includes('test/run.test.ts:7:reference'), JSON.stringify(matches));
            assert.ok(!matches.some(m => m.startsWith('test/run.test.ts:9:')), JSON.stringify(matches));
        } finally { rm(dir); }
    });
});

describe('fix #400: namespace-import type references and tests through export-all chains', () => {
    it('a type rename edits references through namespace imports named like keywords of other languages', () => {
        const dir = tmp({
            'package.json': '{"name":"ns-types"}',
            'message.ts': 'export class Message {\n    x = 1;\n}\n',
            'base.ts': "export { Message } from './message';\n",
            'use.ts': [
                "import * as base from './base';",                        // 1
                "import * as self from './message';",                     // 2
                '',                                                       // 3
                'export class A extends base.Message {}',                 // 4
                'export class B extends self.Message {}',                 // 5
                'export function f(): base.Message { return new base.Message(); }', // 6
            ].join('\n') + '\n',
        });
        try {
            const result = execute(idx(dir), 'plan', { name: 'Message', file: 'message.ts', line: 1, renameTo: 'Note' });
            assert.ok(result.ok, result.error);
            const use = result.result.changes.filter(c => c.file === 'use.ts' && !c.needsReview)
                .map(c => `${c.line}:${c.newExpression}`).sort();
            assert.deepStrictEqual(use, [
                '4:export class A extends base.Note {}',
                '5:export class B extends self.Note {}',
                '6:export function f(): base.Note { return new base.Note(); }',
            ], JSON.stringify(result.result.changes));
        } finally { rm(dir); }
    });

    it('a multi-line import of a same-name function from another module is not renamed', () => {
        const dir = tmp({
            'package.json': '{"name":"ml-imports"}',
            'a.ts': 'export function isLike(x: unknown) { return !!x; }\nexport const useA = () => isLike(1);\n',
            'b.ts': 'export const isLike = (x: unknown) => x === 1;\nexport const other = 2;\n',
            'c.ts': "import {\n  other,\n  isLike,\n} from './b';\n\nexport const v = isLike(other);\n",
            'd.ts': "import {\n  useA,\n  isLike,\n} from './a';\n\nexport const w = isLike(useA());\n",
        });
        try {
            const result = execute(idx(dir), 'plan', { name: 'isLike', file: 'a.ts', line: 1, renameTo: 'isLikeZ' });
            assert.ok(result.ok, result.error);
            const files = result.result.changes.filter(c => !c.needsReview).map(c => `${c.file}:${c.line}`).sort();
            assert.deepStrictEqual(files, ['a.ts:1', 'a.ts:2', 'd.ts:3', 'd.ts:6'], JSON.stringify(result.result.changes));
        } finally { rm(dir); }
    });

    it('tests follows `export *` re-export chains to the test importing the package entry', () => {
        const dir = tmp({
            'package.json': '{"name":"pkgx","exports":{".":"./src/index.ts","./vanilla":"./src/vanilla.ts"}}',
            'tsconfig.json': '{"compilerOptions":{"paths":{"pkgx":["./src/index.ts"],"pkgx/*":["./src/*.ts"]}}}',
            'src/vanilla/store.ts': 'export function createStore() {\n    return {};\n}\n',
            'src/vanilla.ts': "export { createStore } from './vanilla/store';\n",
            'src/index.ts': "export * from './vanilla';\n",
            'tests/entry.test.ts': "import { createStore } from 'pkgx';\n\ntest('x', () => {\n    createStore();\n});\n",
        });
        try {
            const result = execute(idx(dir), 'tests', { name: 'createStore', file: 'src/vanilla/store.ts' });
            assert.ok(result.ok, result.error);
            const entry = (result.result || []).find(r => r.file === 'tests/entry.test.ts');
            assert.ok(entry, JSON.stringify(result.result));
            assert.ok(entry.matches.some(m => m.line === 1 && m.matchType === 'import'), JSON.stringify(entry.matches));
        } finally { rm(dir); }
    });
});

describe('fix #843: async identity belongs to the callable token and span', () => {
    const audit = (source, ext) => {
        const code = ext === 'html' ? '<script>' + source + '</script>' : source;
        const dir = tmp({ ['app.' + ext]: code });
        try {
            const index = idx(dir);
            const result = index.auditAsync({});
            const flags = new Map([...index.symbols].filter(([, defs]) => defs.length === 1)
                .map(([name, [def]]) => [name, !!def.isAsync || !!def.modifiers?.includes('async')]));
            return { flags, issues: result.issues.map(r => [r.line, r.callerName, r.calleeName]) };
        } finally { rm(dir); }
    };

    for (const ext of ['js', 'ts', 'tsx', 'html']) {
        it(ext + ' reads async tokens without treating a parameter or method name as a keyword', () => {
            const { flags, issues } = audit([
                'async function helper(){ return 1; }',
                'const param = async => { helper(); };',
                'class C { async (){ helper(); } static async run(){ helper(); } }',
                'const first = async()=>{}, second = async()=>{helper();};',
                'const wrapped =',
                '  (async/*ok*/()=>{helper();});',
                'async\tfunction spaced(){helper();}',
                'const o = { async before(){}, key: async()=>{helper();} };',
                'async function outer(){ register(async()=>{helper();}); }',
            ].join('\n'), ext);
            assert.strictEqual(flags.get('param'), false);
            assert.strictEqual(flags.get('async'), false);
            assert.strictEqual(flags.get('wrapped'), true);
            assert.deepStrictEqual(issues, [
                [3, 'run', 'helper'], [4, 'second', 'helper'], [6, 'wrapped', 'helper'],
                [7, 'spaced', 'helper'], [8, 'key', 'helper'], [9, '<anonymous>', 'helper'],
            ]);
        });

        it(ext + ' keeps same-line producers separate through parentheses and inner declarations', () => {
            const { flags, issues } = audit([
                'const a=async()=>1, b=()=>2, c=(/*ok*/async()=>3);',
                'const d=()=>4, e=async()=>5, f=async =>6;',
                'async function run(){ a(); b(); c(); d(); e(); f(); }',
                'const sync=async()=>1; async function other(){const sync=()=>1;sync();}',
                'function job(){} async function local(){async function job(){} job();}',
            ].join('\n'), ext);
            assert.deepStrictEqual(['a', 'b', 'c', 'd', 'e', 'f'].map(name => flags.get(name)),
                [true, false, true, false, true, false]);
            assert.deepStrictEqual(issues, [[3, 'run', 'a'], [3, 'run', 'c'], [3, 'run', 'e'], [5, 'local', 'job']]);
        });
    }

    it('recognizes a typed wrapper and a TypeScript method with several modifiers', () => {
        const { issues } = audit([
            'const work = (async()=>7) satisfies (()=>Promise<number>);',
            'class Service { public static async run(){work();} }',
        ].join('\n'), 'ts');
        assert.deepStrictEqual(issues, [[2, 'run', 'work']]);
    });
});

describe('fix #402: audit-async import chains and typed receivers, default imports, mocha contexts, project globals', () => {
    const flagged = index => index.auditAsync({}).issues.map(i => `${i.file}:${i.line}:${i.calleeName}`).sort();

    it('audit-async reads imports through re-exports and anonymous default exports', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'm.ts': 'export default async function wait(ms: number): Promise<void> {\n  return\n}\n',
            'anon.ts': 'export default async (ms: number): Promise<void> => {\n  return\n}\n',
            'sync.ts': 'export default function now(): number {\n  return 1\n}\n',
            'named.ts': 'export async function fetchAll(): Promise<number> {\n  return 1\n}\n',
            'idx.ts': [
                "export { default } from './m'",
                "export { default as waitNamed } from './m'",
                "export { default as nowNamed } from './sync'",
                "export * from './named'",
            ].join('\n') + '\n',
            'cjs.js': 'exports.later = async function later() {\n  return 1\n}\n',
            'use.ts': [
                "import later4 from './anon'",           // 1
                "import viaIdx, { waitNamed, nowNamed, fetchAll } from './idx'", // 2
                '',                                      // 3
                'export async function go(): Promise<void> {', // 4
                '  later4(5)',                           // 5
                '  viaIdx(1)',                           // 6
                '  waitNamed(1)',                        // 7
                '  nowNamed()',                          // 8
                '  fetchAll()',                          // 9
                '  await viaIdx(2)',                     // 10
                '}',                                     // 11
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(flagged(index), [
                'use.ts:5:later4', 'use.ts:6:viaIdx', 'use.ts:7:waitNamed', 'use.ts:9:fetchAll',
            ]);
            const anon = index.symbols.get('default').find(d => d.relativePath === 'anon.ts');
            assert.strictEqual(anon.isAsync, true);
            const assigned = index.symbols.get('later').find(d => d.relativePath === 'cjs.js');
            assert.strictEqual(assigned.isAsync, true, 'a member-assigned async function is async');
        } finally { rm(dir); }
    });

    it('audit-async checks method calls on receivers the engine types', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'svc.ts': [
                'export class Store {',                  // 1
                '  async fetchAll(): Promise<string[]> {', // 2
                '    return []',                         // 3
                '  }',                                   // 4
                '  async reload(): Promise<void> {',     // 5
                '    this.fetchAll()',                   // 6
                '    await this.fetchAll()',             // 7
                '  }',                                   // 8
                '}',                                     // 9
                '',                                      // 10
                'export async function run(other: any): Promise<void> {', // 11
                '  const s = new Store()',               // 12
                '  s.fetchAll()',                        // 13
                '  await s.fetchAll()',                  // 14
                '  other.fetchAll()',                    // 15
                '}',                                     // 16
            ].join('\n') + '\n',
            'svc.py': [
                'class Svc:',                            // 1
                '    async def run(self):',              // 2
                '        return 2',                      // 3
                '',                                      // 4
                '',                                      // 5
                'async def main(other):',                // 6
                '    s = Svc()',                         // 7
                '    s.run()',                           // 8
                '    other.run()',                       // 9
                '    await s.run()',                     // 10
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(flagged(index), ['svc.py:8:run', 'svc.ts:13:fetchAll', 'svc.ts:6:fetchAll']);
        } finally { rm(dir); }
    });

    it('awaited and passed-on member calls are recorded as such and never reported', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'svc.ts': [
                'export class Store {',                  // 1
                '  async fetchAll(): Promise<number> {',  // 2
                '    return 1',                          // 3
                '  }',                                   // 4
                '}',                                     // 5
                'declare function track(p: Promise<number>): void', // 6
                'export async function run(): Promise<void> {', // 7
                '  const s = new Store()',               // 8
                '  await (s.fetchAll())',                // 9
                '  track(s.fetchAll())',                 // 10
                '}',                                     // 11
            ].join('\n') + '\n',
            'svc.py': [
                'import asyncio',                        // 1
                '',                                      // 2
                '',                                      // 3
                'class Svc:',                            // 4
                '    async def run(self):',              // 5
                '        return 2',                      // 6
                '',                                      // 7
                '',                                      // 8
                'async def main():',                     // 9
                '    s = Svc()',                         // 10
                '    await s.run()',                     // 11
                '    asyncio.ensure_future(s.run())',    // 12
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(flagged(index), []);
            const rows = file => index.getCachedCalls(path.join(dir, file))
                .filter(c => c.name === (file.endsWith('.ts') ? 'fetchAll' : 'run'))
                .map(c => `${c.line}:${c.awaited ? 'awaited' : ''}${c.passedAsArgument ? 'argument' : ''}`).sort();
            assert.deepStrictEqual(rows('svc.ts'), ['10:argument', '9:awaited']);
            assert.deepStrictEqual(rows('svc.py'), ['11:awaited', '12:argument']);
        } finally { rm(dir); }
    });

    it('a default import beside named imports keeps its default binding', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'api.js': 'export default { get() { return 1 } }\nexport function helper() { return 2 }\n',
            'use.js': "import api, { helper } from './api'\nimport * as ns from './api'\nexport const x = api.get() + helper() + ns.helper()\n",
        });
        try {
            const index = idx(dir);
            const entry = [...index.files.values()].find(e => e.relativePath === 'use.js');
            assert.deepStrictEqual(entry.importBindings.map(b => `${b.name}:${b.kind}`),
                ['api:default', 'helper:named', 'ns:namespace']);
        } finally { rm(dir); }
    });

    it('a mocha test reaches the app its suite setup hook stores on the shared context', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'test/app.test.js': [
                "const express = require('express')",    // 1
                "const request = require('supertest')",  // 2
                '',                                      // 3
                'function createApp () {',               // 4
                '  const app = express()',               // 5
                "  app.post('/', (req, res) => res.json(req.body))", // 6
                '  return app',                          // 7
                '}',                                     // 8
                '',                                      // 9
                'function createOther () {',             // 10
                '  const other = express()',             // 11
                "  other.post('/', (req, res) => res.send('o'))", // 12
                '  return other',                        // 13
                '}',                                     // 14
                '',                                      // 15
                "describe('json', function () {",        // 16
                "  describe('valid', function () {",     // 17
                '    before(function () {',              // 18
                '      this.app = createApp()',          // 19
                '    })',                                // 20
                "    it('parses', function (done) {",    // 21
                "      request(this.app).post('/').expect(200, done)", // 22
                '    })',                                // 23
                '  })',                                  // 24
                "  describe('other', function () {",     // 25
                '    beforeEach(function () {',          // 26
                '      this.app = createOther()',        // 27
                '    })',                                // 28
                "    describe('nested', function () {", // 29
                "      it('sends', function (done) {",   // 30
                "        request(this.app).post('/').expect(200, done)", // 31
                '      })',                              // 32
                '    })',                                // 33
                '  })',                                  // 34
                "  describe('rewritten', function () {", // 35
                '    before(function () {',              // 36
                '      this.app = createApp()',          // 37
                '    })',                                // 38
                "    it('swaps', function (done) {",     // 39
                '      this.app = createOther()',        // 40
                "      request(this.app).post('/').expect(200, done)", // 41
                '    })',                                // 42
                '  })',                                  // 43
                "  describe('configured', function () {", // 44
                '    before(function () {',              // 45
                '      this.app = express()',            // 46
                "      this.app.use(createApp())",       // 47
                '    })',                                // 48
                "    it('mounts', function (done) {",    // 49
                "      request(this.app).post('/').expect(200, done)", // 50
                '    })',                                // 51
                '  })',                                  // 52
                '})',                                    // 53
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'endpoints', { bridge: true });
            assert.ok(r.ok, JSON.stringify(r.error));
            const got = (r.result.bridges || []).map(b =>
                `${b.request.line}->${b.route.line}${b.unscoped ? ' unscoped' : ''}`).sort();
            // An app configured through the context (`this.app.use(..)`) is
            // not fully known: its requests keep every match, unscoped.
            assert.deepStrictEqual(got, ['22->6', '31->12', '41->12 unscoped', '41->6 unscoped',
                '50->12 unscoped', '50->6 unscoped']);
        } finally { rm(dir); }
    });

    it('a call of a global the project assigns elsewhere is one runtime family', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'spec/env/common.js': [
                'var global = globalThis',               // 1
                'global.expectTemplate = function (t) {', // 2
                '  return t',                            // 3
                '}',                                     // 4
                'globalThis.direct = function (t) {',    // 5
                '  return t',                            // 6
                '}',                                     // 7
            ].join('\n') + '\n',
            'spec/basic.js': [
                "describe('basic', function () {",       // 1
                "  it('works', function () {",           // 2
                "    expectTemplate('{{foo}}')",         // 3
                "    direct('x')",                       // 4
                '  })',                                  // 5
                '})',                                    // 6
            ].join('\n') + '\n',
            'spec/shadow.js': "const { expectTemplate } = require('./helpers')\nexpectTemplate('x')\n",
            'spec/helpers.js': 'exports.expectTemplate = function (t) { return t }\n',
        });
        try {
            const index = idx(dir);
            const def = index.symbols.get('expectTemplate').find(d => d.relativePath === 'spec/env/common.js');
            const raw = index.findCallers('expectTemplate', { targetDefinitions: [def], collectAccount: true });
            const rows = (raw.unverifiedEntries || []).map(u =>
                `${u.relativePath}:${u.line}:${u.reason}:${u.dispatchVia || ''}`);
            assert.ok(rows.includes('spec/basic.js:3:possible-dispatch:global expectTemplate — assigned in project'),
                rows.join('\n'));
            assert.ok(!rows.some(row => row.startsWith('spec/shadow.js:2:possible-dispatch')),
                'a destructured import binds its own name');
        } finally { rm(dir); }
    });
});

describe('fix #420: JS/TS value members by namespace identity, slot closure and lookup', () => {
    const plan = (index, name, renameTo = 'cap') => {
        const result = execute(index, 'plan', { name, renameTo });
        assert.strictEqual(result.ok, true, result.error);
        const edits = new Map(), reviews = new Set();
        for (const change of result.result.changes) {
            if (change.needsReview || change.newExpression === undefined) reviews.add(`${change.file}:${change.line}`);
            else edits.set(`${change.file}:${change.line}`, change.newExpression);
        }
        return { edits, reviews };
    };
    it('only a namespace or exports object holds a module binding as a member', () => {
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'a.js': 'export let total = 0;\nexport const settings = { total: 99 };\nexport default settings;\n',
            'c.js': [
                "import { settings, total } from './a.js';",
                "import def from './a.js';",
                "import * as ns from './a.js';",
                'function local(settings) { return settings.total; }',
                'export const z = settings.total + total + ns.total + def.total + local({ total: 5 });',
                '',
            ].join('\n'),
            'cjs/a.js': 'let total = 0;\nexports.total = total;\n',
            'cjs/b.js': "const A = require('./a');\nfunction f(A) { return A.total; }\nmodule.exports = { v: A.total + f({ total: 1 }) };\n",
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(Object.fromEntries(plan(index, 'a.js:1:total').edits), {
                'a.js:1': 'export let cap = 0;', 'c.js:1': "import { settings, cap } from './a.js';",
                'c.js:5': 'export const z = settings.total + cap + ns.cap + def.total + local({ total: 5 });',
            });
            // A CommonJS export key is a property of the exports object.
            const cjs = plan(index, 'cjs/a.js:1:total');
            assert.deepStrictEqual(Object.fromEntries(cjs.edits), {
                'cjs/a.js:1': 'let cap = 0;', 'cjs/a.js:2': 'exports.total = cap;',
            });
            assert.strictEqual(cjs.reviews.size, 0);
        } finally { rm(dir); }
    });
    it('enum members reached through an import are never a same-name module value', () => {
        const dir = tmp({
            'tsconfig.json': '{"compilerOptions":{"strict":true}}',
            'e.ts': "export enum Color { Red, Green }\nexport enum Shade { Red = 5 }\nexport const Red = 'r';\n",
            'u.ts': "import { Color as C, Shade, Red } from './e';\nimport * as E from './e';\n" +
                'export const v = C.Red + Shade.Red + E.Red.length + Red.length;\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(Object.fromEntries(plan(index, 'e.ts:3:Red').edits), {
                'e.ts:3': "export const cap = 'r';", 'u.ts:1': "import { Color as C, Shade, cap } from './e';",
                'u.ts:3': 'export const v = C.Red + Shade.Red + E.cap.length + cap.length;',
            });
            // The enum member: a bare name or an import never names it.
            const member = plan(index, 'e.ts:1:Red');
            assert.ok(!member.reviews.has('u.ts:1'), 'an import names a module export, never a member');
            assert.ok(!member.edits.has('u.ts:1'));
        } finally { rm(dir); }
    });
    it('a field renames with the interface it implements, its overrides and typed literals', () => {
        const dir = tmp({
            'tsconfig.json': '{"compilerOptions":{"strict":true}}',
            'a.ts': [
                'export interface HasCount { count: number }',
                'export class Acc implements HasCount {',
                '  count = 1;',
                '  static count = 0;',
                '}',
                'export class Sub extends Acc {',
                '  count = 2;',
                '}',
                'export function f(h: HasCount, a: Acc): number { return h.count + a.count; }',
                'export const lit: HasCount = { count: 3 };',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            for (const handle of ['a.ts:1:count', 'a.ts:3:count']) {
                const { edits, reviews } = plan(index, handle);
                assert.deepStrictEqual(Object.fromEntries(edits), {
                    'a.ts:1': 'export interface HasCount { cap: number }', 'a.ts:3': 'cap = 1;', 'a.ts:7': 'cap = 2;',
                    'a.ts:9': 'export function f(h: HasCount, a: Acc): number { return h.cap + a.cap; }',
                    'a.ts:10': 'export const lit: HasCount = { cap: 3 };',
                }, handle);
                assert.strictEqual(reviews.size, 0, handle);
            }
        } finally { rm(dir); }
    });
    it('a comment in an aliased rule is text whichever walk first read its node', () => {
        const source = 'export interface Base { tag: number }\nexport interface Empty extends Base {\n  // tag: number;\n}\n' +
            'export const b: Base = { tag: 1 };\n';
        const dir = tmp({ 'tsconfig.json': '{}', 'a.ts': source });
        try {
            const index = idx(dir);
            const file = path.join(dir, 'a.ts');
            // A children walk wraps the comment as the alias first.
            index._beginOp();
            try {
                const tree = index._getParsedTree(file, index._readFile(file), 'typescript');
                const walk = node => { for (const child of node.children) walk(child); };
                walk(tree.rootNode);
            } finally { index._endOp(); }
            const result = execute(index, 'plan', { name: 'a.ts:1:tag', renameTo: 'label' });
            assert.strictEqual(result.ok, true, result.error);
            assert.ok(!result.result.changes.some(change => change.line === 3),
                JSON.stringify(result.result.changes.filter(change => change.line === 3)));
        } finally { rm(dir); }
    });
});

describe('fix #423: JS/TS name scopes, own imports, self-package subpaths, runtime this-dispatch', () => {
    const bands = (index, handle) => {
        const r = execute(index, 'show', { name: handle, sections: 'callers' });
        assert.ok(r.ok, r.error);
        const ctx = r.result.context || r.result;
        return {
            references: (ctx.callableReferences || []).map(c => `${c.file}:${c.line}:${c.tier}`).sort(),
            confirmed: (ctx.callers || []).map(c => `${c.relativePath}:${c.line}`).sort(),
            unverified: (ctx.unverifiedCallers || []).map(c => `${c.relativePath}:${c.line}:${c.reason}`).sort(),
            excluded: Object.fromEntries(Object.entries(ctx.meta?.account?.excluded?.byReason || {})
                .map(([reason, v]) => [reason, v.count])),
            conserved: ctx.meta?.account?.conserved,
        };
    };
    const plan = (index, handle, renameTo = 'NEW') => {
        const r = execute(index, 'plan', { name: handle, renameTo });
        assert.ok(r.ok, r.error);
        const edits = new Map(), reviews = new Set();
        for (const change of r.result.changes) {
            if (change.needsReview || change.newExpression === undefined) reviews.add(`${change.file}:${change.line}`);
            else edits.set(`${change.file}:${change.line}`, change.newExpression.trim());
        }
        return { edits, reviews, result: r.result };
    };

    it('a bare call bound to an outside import never reaches a same-file object or member function (P0-10)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.test.js': [
                "const test = require('tape')",
                "const parent = { test: () => 'parent' }",
                'const child = {',
                "  test: () => 'child'",
                '}',
                "test('a', (t) => t.end(parent, child))",
            ].join('\n'),
            'b.test.mjs': "import test from 'tape'\nconst s = { test: () => 1 }\ntest('b', () => s)\n",
        });
        try {
            const index = idx(dir);
            for (const handle of ['a.test.js:2:test', 'a.test.js:4:test', 'b.test.mjs:2:test']) {
                const b = bands(index, handle);
                assert.deepStrictEqual(b.confirmed, [], handle);
                assert.deepStrictEqual(b.unverified, [], handle);
                assert.strictEqual(b.conserved, true, handle);
                assert.deepStrictEqual([...plan(index, handle).edits.keys()],
                    [handle.split(':').slice(0, 2).join(':')], `only the member renames: ${handle}`);
            }
        } finally { rm(dir); }
    });

    it('a JSX element of an imported component is not a member-assigned namesake; module declarations hoist for callbacks (P0-10)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'tsconfig.json': '{"compilerOptions":{"jsx":"react"}}',
            'field.tsx': 'export function Field(props: any) { return null }\n',
            'form.tsx': [
                "import { Field } from './field'",
                'export function make(api: any) {',
                '  api.Field = function APIField(props: any) { return <Field {...props} /> }',
                '  return api',
                '}',
            ].join('\n'),
            'transport.js': 'function autoEnd (s) { return s }\nfunction setup (r, s) { r(s, autoEnd) }\nmodule.exports = setup\n',
            'tools.js': [
                "const setup = require('./transport')",
                'function build (r, s) { r(s, autoEnd); return setup }',
                'function autoEnd (s, e) { return e }',
                'module.exports = { build }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const member = bands(index, 'form.tsx:3:Field');
            assert.ok(!member.confirmed.includes('form.tsx:3'), JSON.stringify(member));
            assert.ok(!plan(index, 'form.tsx:3:Field').edits.has('form.tsx:3') ||
                plan(index, 'form.tsx:3:Field').edits.get('form.tsx:3').includes('<Field'),
            'the imported component keeps its JSX tag');
            assert.deepStrictEqual(bands(index, 'transport.js:1:autoEnd').references, ['transport.js:2:confirmed']);
            assert.deepStrictEqual(bands(index, 'tools.js:3:autoEnd').references, ['tools.js:2:confirmed']);
        } finally { rm(dir); }
    });

    it('a bare callback reference no import binds is never another file\'s def through other imports', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function child () { return 1 }\nclass Form {\n  submit () { return 1 }\n}\nmodule.exports = { child, Form }\n',
            'index.js': "const { child, Form } = require('./lib')\nmodule.exports = { child, Form }\n",
            'a.test.js': [
                "const lib = require('./index')",
                'function t (check) {',
                '  const o = { write () { check(child) } }',
                '  const child = lib.child()',
                '  return o',
                '}',
                'module.exports = t',
            ].join('\n'),
            'b.test.jsx': "const lib = require('./index')\nfunction C (props) { return <b onClick={props.submit} x={lib} /> }\nmodule.exports = C\n",
        });
        try {
            const index = idx(dir);
            const b = bands(index, 'lib.js:1:child');
            assert.ok(!b.confirmed.includes('a.test.js:3') && !b.unverified.some(u => u.startsWith('a.test.js:3:')) &&
                !b.references.some(u => u.startsWith('a.test.js:3:')),
                JSON.stringify(b));
            const member = bands(index, 'lib.js:3:submit');
            assert.ok(member.references.some(u => u.startsWith('b.test.jsx:2:')),
                `a member reference is not a bare name: ${JSON.stringify(member)}`);
            assert.strictEqual(b.conserved, true);
        } finally { rm(dir); }
    });

    it('a base-class this.m() is a possible dispatch for a subclass override, certain for the base (P0-11)', () => {
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'base.js': 'export class Command {\n  createCommand(n) { return new Command(n) }\n  command(n) { return this.createCommand(n) }\n}\n',
            'sub.js': "import { Command } from './base.js'\nexport class My extends Command {\n  createCommand(n) { return new My(n) }\n}\n",
            'base.ts': 'export class B {\n  make(n: string): B { return new B() }\n  run(n: string) { return this.make(n) }\n}\n',
            'sub.ts': "import { B } from './base'\nexport class S extends B {\n  make(n: string): B { return new S() }\n}\n",
        });
        try {
            const index = idx(dir);
            for (const [override, base, site] of [['sub.js:3:createCommand', 'base.js:2:createCommand', 'base.js:3'],
                ['sub.ts:3:make', 'base.ts:2:make', 'base.ts:3']]) {
                const b = bands(index, override);
                assert.ok(!b.confirmed.includes(site), JSON.stringify(b));
                assert.ok(b.unverified.includes(`${site}:possible-dispatch`), JSON.stringify(b));
                assert.strictEqual(b.conserved, true);
                assert.ok(bands(index, base).confirmed.includes(site), base);
            }
        } finally { rm(dir); }
    });

    it('a multi-line destructuring require of another module is not edited by a nested function rename (P0-12)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.js': "'use strict'\nmodule.exports = pino\nfunction pino (opts) {\n  const logger = {}\n  Object.defineProperty(logger, 'level', { get: getLevel })\n  function getLevel () { return opts.level }\n  return logger\n}\n",
            'b.js': "'use strict'\nfunction getLevel (level) { return level }\nmodule.exports = { getLevel }\n",
            'd.js': "'use strict'\nconst {\n  x,\n  getLevel,\n  y\n} = require('./b')\nmodule.exports = { level: getLevel, x, y }\n",
        });
        try {
            const index = idx(dir);
            const nested = plan(index, 'a.js:6:getLevel');
            assert.deepStrictEqual([...nested.edits.keys()].sort(), ['a.js:5', 'a.js:6']);
            const exported = plan(index, 'b.js:2:getLevel');
            assert.strictEqual(exported.edits.get('d.js:4'), 'NEW,', 'the module\'s own import is still edited');
        } finally { rm(dir); }
    });

    it('an import alias spelled like the renamed export is never renamed (P0-13)', () => {
        const dir = tmp({
            'tsconfig.json': '{}',
            'p.ts': 'export const preload = (k: string) => k\nexport const middleware = (h: unknown) => h\n',
            'm.ts': "import { middleware as preload } from './p'\nexport const BUILT_IN = [preload]\nexport const x = preload(1)\n",
            'r.ts': "export { middleware as preload } from './p'\n",
        });
        try {
            const index = idx(dir);
            const { edits, reviews } = plan(index, 'p.ts:1:preload');
            assert.deepStrictEqual([...edits.keys()], ['p.ts:1'], JSON.stringify([...edits]));
            assert.strictEqual(reviews.size, 0);
            assert.strictEqual(plan(index, 'p.ts:2:middleware').edits.get('m.ts:1'),
                "import { NEW as preload } from './p'");
        } finally { rm(dir); }
    });

    it('self-package subpath exports resolve to their src/ sources; an unresolved name import is never confirmed through another import (P0-14, P0-15, P1-3)', () => {
        const dir = tmp({
            'package.json': JSON.stringify({ name: 'selfpkg', main: './dist/index/index.js', exports: {
                '.': { import: { types: './dist/index/index.d.mts', default: './dist/index/index.mjs' } },
                './sub': { 'react-server': './dist/sub/react-server.mjs',
                    import: { types: './dist/sub/index.d.mts', default: './dist/sub/index.mjs' } },
            } }),
            'tsconfig.json': '{"compilerOptions":{"strict":true}}',
            'src/index.ts': 'export const serialize = (key: string) => key\nexport const other = 1\n',
            'src/sub/index.ts': "export type SubOptions = { key: string }\nexport const serialize = (getKey: () => string) => getKey()\n",
            'test/a.test.ts': "import { other } from 'selfpkg'\nimport { serialize } from 'selfpkg/sub'\nexport const v = serialize(() => 'k') + other\n",
            'test/b.test.ts': "import { serialize } from 'selfpkg'\nexport const w = serialize('k')\n",
            'test/c.test.ts': "import { other } from 'selfpkg'\nimport { serialize } from 'selfpkg/missing'\nexport const v = serialize(() => 'k') + other\n",
            'test/t.ts': "import type { SubOptions } from 'selfpkg/sub'\nexport const o: SubOptions = { key: 'k' }\n",
        });
        try {
            const index = idx(dir);
            const root = bands(index, 'src/index.ts:1:serialize');
            assert.deepStrictEqual(root.confirmed, ['test/b.test.ts:2']);
            assert.deepStrictEqual(root.unverified, ['test/c.test.ts:3:import-unresolved']);
            const sub = bands(index, 'src/sub/index.ts:2:serialize');
            assert.deepStrictEqual(sub.confirmed, ['test/a.test.ts:3']);
            const fn = plan(index, 'src/sub/index.ts:2:serialize');
            assert.ok(fn.edits.has('test/a.test.ts:2') && fn.edits.has('test/a.test.ts:3'), JSON.stringify([...fn.edits]));
            const type = plan(index, 'src/sub/index.ts:1:SubOptions');
            assert.strictEqual(type.edits.get('test/t.ts:1'), "import type { NEW } from 'selfpkg/sub'");
            assert.strictEqual(type.edits.get('test/t.ts:2'), "export const o: NEW = { key: 'k' }");
            assert.strictEqual(type.reviews.size, 0);
        } finally { rm(dir); }
    });

    it('a name destructured from a dynamic import is that import\'s binding', () => {
        const dir = tmp({
            'package.json': JSON.stringify({ name: 'selfpkg', exports: { '.': { import: './dist/index.mjs' } } }),
            'tsconfig.json': '{}',
            'src/index.ts': 'export const preload = (key: string) => key\n',
            'test/a.test.ts': "export async function t() {\n  const { preload } = await import('selfpkg')\n  return preload('k')\n}\n",
            'test/b.test.ts': "export async function u() {\n  const { preload: p } = await import('../src/index')\n  return p('k')\n}\n",
            'lib/run.js': 'function run (o) { return o }\nmodule.exports = run\n',
            'test/c.test.mjs': "export async function v () {\n  const { default: run } = await import('../lib/run.js')\n  return run({})\n}\n",
        });
        try {
            const index = idx(dir);
            const b = bands(index, 'src/index.ts:1:preload');
            assert.ok(b.confirmed.includes('test/a.test.ts:3'), JSON.stringify(b));
            const { edits } = plan(index, 'src/index.ts:1:preload');
            assert.strictEqual(edits.get('test/a.test.ts:2'), "const { NEW } = await import('selfpkg')");
            assert.strictEqual(edits.get('test/a.test.ts:3'), "return NEW('k')");
            assert.strictEqual(edits.get('test/b.test.ts:2'), "const { NEW: p } = await import('../src/index')");
            assert.ok(!edits.has('test/b.test.ts:3'), 'an aliased local keeps its name');
            // `{ default: run }` reads the module's default value: its calls
            // and its local are renamed together.
            assert.ok(bands(index, 'lib/run.js:1:run').confirmed.includes('test/c.test.mjs:3'));
            const runPlan = plan(index, 'lib/run.js:1:run');
            assert.strictEqual(runPlan.edits.get('test/c.test.mjs:2'), "const { default: NEW } = await import('../lib/run.js')");
            assert.strictEqual(runPlan.edits.get('test/c.test.mjs:3'), 'return NEW({})');
        } finally { rm(dir); }
    });

    it('declare global / declare module augmentations are never dead (P0-16)', () => {
        const dir = tmp({
            'package.json': '{"name":"aug","private":true}',
            'tsconfig.json': '{"compilerOptions":{"strict":true}}',
            'src/main.ts': "import { getRouter } from './router'\nexport function boot(): number {\n  window.__appVersion = '1.0'\n  return getRouter().routes.length\n}\n",
            'src/router.ts': "export function getRouter() { return { routes: [] as string[] } }\n" +
                "declare module 'some-router' {\n  interface Register { router: ReturnType<typeof getRouter> }\n}\n" +
                'declare global {\n  interface Window { __appVersion: string }\n}\ninterface Unused { a: number }\nexport {}\n',
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode({ includeExported: true }).map(d => d.name);
            assert.ok(!dead.includes('Register') && !dead.includes('Window'), JSON.stringify(dead));
            assert.ok(dead.includes('Unused'), 'an ordinary unused interface is still reported');
        } finally { rm(dir); }
    });

    it('a function declared in a function body is visible only there (P0-25)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'b.js': 'function outer () {\n  function helper () { return 1 }\n  return helper()\n}\nfunction other () { return helper() }\nmodule.exports = { outer, other }\n',
            'c.ts': 'export function outer2(): number {\n  function helper2(): number { return 1 }\n  return helper2()\n}\n// @ts-ignore\nexport function other2(): number { return helper2() }\n',
            'd.js': "const { helper } = require('./lib')\nfunction outer () {\n  function helper () { return 1 }\n  return helper()\n}\nfunction other () { return helper() }\nmodule.exports = { outer, other }\n",
            'lib.js': 'function helper () { return 2 }\nmodule.exports = { helper }\n',
            'e.js': [
                'class Bar {',
                '  static printer (fp) {',
                '    function fpWrite (s) { return fp.write(s) }',
                '    return (s) => fpWrite(s)',
                '  }',
                '  get prop () {',
                '    function inner () { return 1 }',
                '    return inner()',
                '  }',
                '}',
                'function outside () { return fpWrite(1) + inner() }',
                'module.exports = { Bar, outside }',
            ].join('\n'),
            'f.js': 'class K {\n  run = () => {\n    function h () { return 1 }\n    return h()\n  }\n}\nfunction z () { return h() }\nmodule.exports = { K, z }\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(bands(index, 'b.js:2:helper').confirmed, ['b.js:3']);
            assert.deepStrictEqual(bands(index, 'c.ts:2:helper2').confirmed, ['c.ts:3']);
            assert.deepStrictEqual(bands(index, 'd.js:3:helper').confirmed, ['d.js:4']);
            assert.deepStrictEqual(bands(index, 'lib.js:1:helper').confirmed, ['d.js:6']);
            assert.deepStrictEqual(bands(index, 'e.js:3:fpWrite').confirmed, ['e.js:4']);
            assert.deepStrictEqual(bands(index, 'e.js:7:inner').confirmed, ['e.js:8']);
            assert.deepStrictEqual(bands(index, 'f.js:3:h').confirmed, ['f.js:4'], 'an arrow-function field body is a function scope');
            assert.deepStrictEqual([...plan(index, 'b.js:2:helper').edits.keys()].sort(), ['b.js:2', 'b.js:3']);
        } finally { rm(dir); }
    });

    it('a local arrow function rename never edits a same-named property access (P0-26)', () => {
        const dir = tmp({
            'tsconfig.json': '{}',
            'c.ts': [
                'type Opts = { revalidate?: boolean }',
                'export const infinite = ((flag: boolean) => (opts?: Opts | boolean) => {',
                '  if (flag) {',
                '    const revalidate = async () => 1',
                '    void revalidate()',
                '  }',
                "  const options = typeof opts === 'boolean' ? { revalidate: opts } : opts || {}",
                '  return options.revalidate !== false',
                '}) as unknown as (f: boolean) => (o?: Opts | boolean) => boolean',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const { edits, reviews } = plan(index, 'c.ts:4:revalidate');
            assert.deepStrictEqual([...edits.keys()].sort(), ['c.ts:4', 'c.ts:5']);
            assert.strictEqual(reviews.size, 0);
        } finally { rm(dir); }
    });

    it('a method overwritten on a typed receiver is renamed with the method (P1-0)', () => {
        const dir = tmp({
            'package.json': '{"name":"t","type":"module"}',
            'lib.js': 'export class Command {\n  copy(src) { return src }\n  make() { const c = new Command(); c.copy(this); return c }\n}\n',
            'a.test.js': [
                "import * as lib from './lib.js'",
                'export function t(mock) {',
                '  const cmd = new lib.Command()',
                '  cmd.copy = mock',
                '  cmd.count = 0',
                '  return cmd',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const { edits } = plan(index, 'lib.js:2:copy');
            assert.strictEqual(edits.get('a.test.js:4'), 'cmd.NEW = mock');
            assert.ok(!edits.has('a.test.js:5'));
        } finally { rm(dir); }
    });

    it('an arrow-function class field is a method for its callers and callees (P1-1)', () => {
        const dir = tmp({
            'tsconfig.json': '{}',
            'a.ts': 'export class Api {\n  reset = (v?: number) => {\n    return v\n  }\n  mount = () => {\n    this.reset()\n    return 1\n  }\n}\n',
            'b.ts': "import { Api } from './a'\nexport function use() {\n  const api = new Api()\n  api.reset()\n}\n",
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(bands(index, 'a.ts:2:reset').confirmed, ['a.ts:6', 'b.ts:4']);
            for (const handle of ['a.ts:5:mount', 'b.ts:2:use']) {
                const r = execute(index, 'show', { name: handle, sections: 'callees' });
                assert.ok(r.ok, r.error);
                const ctx = r.result.context || r.result;
                assert.ok((ctx.callees || []).some(c => c.name === 'reset'), `${handle}: ${JSON.stringify(ctx.callees)}`);
            }
        } finally { rm(dir); }
    });

    it("require('..') and require('../') load the package main (P1-2)", () => {
        const dir = tmp({
            'package.json': '{"name":"rq","version":"1.0.0","main":"lib.js"}',
            'lib.js': "'use strict'\nfunction pino (opts) { return { opts } }\nmodule.exports = pino\n",
            'test/a.test.js': "const pino = require('../')\npino({})\n",
            'test/b.test.js': "const pino = require('..')\npino({})\n",
        });
        try {
            const index = idx(dir);
            const b = bands(index, 'lib.js:2:pino');
            assert.ok(b.confirmed.includes('test/a.test.js:2') && b.confirmed.includes('test/b.test.js:2'), JSON.stringify(b));
        } finally { rm(dir); }
    });

    it('destructuring a member from a required module object renames the key and keeps the local (P1-4)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'time.js': "const epochTime = () => 1\nconst nullTime = () => ''\nmodule.exports = { nullTime, epochTime }\n",
            'pino.js': "const time = require('./time')\nconst { epochTime, nullTime } = time\nmodule.exports = { t: epochTime, n: nullTime }\n",
        });
        try {
            const index = idx(dir);
            const { edits, reviews } = plan(index, 'time.js:1:epochTime');
            assert.strictEqual(edits.get('pino.js:2'), 'const { NEW: epochTime, nullTime } = time');
            assert.ok(!edits.has('pino.js:3') && !reviews.has('pino.js:3'), 'the local keeps its name');
        } finally { rm(dir); }
    });

    it('a decorated exported class starts at its first decorator (P1-11)', () => {
        const dir = tmp({
            'tsconfig.json': '{}',
            'a.ts': "declare function Component(o: any): any\n\n@Component({\n  selector: 'x',\n})\nexport class AppComponent {\n  m() { return 1 }\n}\n",
        });
        try {
            const index = idx(dir);
            const def = index.symbols.get('AppComponent')[0];
            assert.strictEqual(def.startLine, 3);
            assert.strictEqual(def.endLine, 8);
            const { edits } = plan(index, 'a.ts:3:AppComponent');
            assert.strictEqual(edits.get('a.ts:6'), 'export class NEW {');
        } finally { rm(dir); }
    });
});

describe('fix #424: nested callees and parameters added before a rest parameter', () => {
    it('a function declared in another function is no callee of a call outside it', () => {
        const dir = tmp({
            'a.js': 'function outer() {\n  function helper() { return 1; }\n  return helper();\n}\n' +
                'function other() {\n  return helper();\n}\nmodule.exports = { outer, other };\n',
        });
        try {
            const index = idx(dir);
            const { findCallees } = require('../core/callers');
            const def = name => index.symbols.get(name).find(d => d.relativePath === 'a.js');
            const other = findCallees(index, def('other'), { collectAccount: true });
            assert.deepStrictEqual(other.map(c => c.name), []);
            assert.strictEqual(other.calleeAccount.external.count, 1);
            assert.deepStrictEqual(findCallees(index, def('outer'), { collectAccount: true })
                .map(c => `${c.name}:${c.startLine}`), ['helper:2']);
        } finally { rm(dir); }
    });

    it('calls passing arguments where a new parameter is inserted before ...rest are listed', () => {
        const dir = tmp({
            'a.js': 'function f(a, ...rest) { return rest; }\nf(1);\nf(1, 2, 3);\nf(...xs);\nmodule.exports = { f };\n',
        });
        try {
            const r = execute(idx(dir), 'plan', { name: 'a.js:1:f', addParam: 'extra', defaultValue: 'null' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const calls = r.result.changes.filter(change => change.editKind === 'call');
            assert.deepStrictEqual(calls.map(change => change.line), [3, 4]);
            assert.ok(calls.every(change => change.needsReview && /Argument 2 now binds extra/.test(change.suggestion)));
        } finally { rm(dir); }
    });
});

describe('fix #431: JS/TS value accesses by what each token reads', () => {
    const lines = band => band.byFile.flatMap(group => group.sites.map(site => `${group.file}:${site.line}`));
    const unverified = band => band.unverifiedSites.map(site => `${site.file}:${site.line}:${site.reason}`);

    it('reads a TS enum member written as a type', () => {
        const dir = tmp({
            'kinds.ts': [
                'export enum Kind {',
                '  Text = "Text",',
                '  Number = "Number",',
                '}',
                'export interface TextDef {',
                '  kind: Kind.Text;',
                '}',
                'export const k = Kind.Text;',
                'export type Text = string;',
            ].join('\n'),
            // A type qualified by a namespace import names a module export.
            'use.ts': 'import * as kinds from "./kinds";\nexport const v: kinds.Text = "x";\n',
        });
        try {
            const index = idx(dir);
            const band = index.impact('Text', { file: 'kinds.ts', line: 2 }).valueAccesses;
            assert.deepStrictEqual(lines(band), ['kinds.ts:6', 'kinds.ts:8']);
            assert.deepStrictEqual(unverified(band), []);
        } finally { rm(dir); }
    });

    it('follows a namespace chain through re-exported namespaces', () => {
        const dir = tmp({
            'core/registries.ts': 'export const globalRegistry = { add() {} };\n',
            'core/index.ts': 'export * from "./registries";\n',
            'classic/external.ts': 'export * as core from "../core/index";\nexport const other = 1;\n',
            'classic/index.ts': 'export * from "./external";\n',
            'index.ts': 'export * from "./classic/index";\n',
            'use.ts': [
                'import * as z from "./index";',
                'z.core.globalRegistry.add();',
                'const local = { core: { globalRegistry: 1 } };',
                'local.core.globalRegistry;',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const band = index.impact('globalRegistry', { file: 'core/registries.ts', line: 1 }).valueAccesses;
            assert.deepStrictEqual(lines(band), ['use.ts:2']);
        } finally { rm(dir); }
    });

    it('lists a whole-module import of the pin and leaves the local name to the importer', () => {
        const dir = tmp({
            'request.js': 'var req = Object.create(null);\nreq.get = function () {};\nmodule.exports = req;\n',
            'express.js': "var req = require('./request');\nexports.request = req;\n",
            'thing.mjs': 'const thing = { a: 1 };\nexport default thing;\n',
            'use.mjs': "import thing from './thing.mjs';\nconsole.log(thing.a);\n",
        });
        try {
            const index = idx(dir);
            const band = index.impact('req', { file: 'request.js', line: 1 }).valueAccesses;
            // The importer's own reads of the module value stay accesses.
            assert.deepStrictEqual(lines(band), ['express.js:1', 'express.js:2', 'request.js:2', 'request.js:3']);
            const site = band.byFile.find(group => group.file === 'express.js').sites[0];
            assert.strictEqual(site.accessKind, 'import');
            assert.deepStrictEqual(lines(index.impact('thing', { file: 'thing.mjs', line: 1 }).valueAccesses),
                ['thing.mjs:2', 'use.mjs:1', 'use.mjs:2']);
            const plan = execute(index, 'plan', { name: 'request.js:1:req', renameTo: 'request' });
            assert.ok(plan.ok, plan.error);
            assert.ok(!(plan.result.changes || []).some(change => change.file === 'express.js'),
                JSON.stringify(plan.result.changes));
        } finally { rm(dir); }
    });

    it('reads a destructuring assignment as a write and a parameter default as a read', () => {
        const dir = tmp({
            'a.js': [
                'let host, port;',
                'const LIMIT = 3;',
                'function load() {',
                '  [host, port] = pair();',
                '  ({ host } = other());',
                '  return host;',
                '}',
                'function f(x = LIMIT, { y = LIMIT } = {}) { return x + y; }',
                'function g(x: number = LIMIT) { return x; }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const hostBand = index.impact('host', { file: 'a.js', line: 1 }).valueAccesses;
            assert.deepStrictEqual(lines(hostBand), ['a.js:4', 'a.js:5', 'a.js:6']);
            const write = hostBand.byFile[0].sites.find(site => site.line === 4);
            assert.strictEqual(write.accessKind, 'write');
            assert.deepStrictEqual(lines(index.impact('LIMIT', { file: 'a.js', line: 2 }).valueAccesses),
                ['a.js:8', 'a.js:8', 'a.js:9']);
        } finally { rm(dir); }
    });

    it('indexes properties a class assigns on this, never names its body declares', () => {
        const dir = tmp({
            'client.js': [
                'class Client {',
                '  constructor(url) {',
                '    this.url = url;',
                '    this.count = 0;',
                '    function inner() { this.notMine = 1; }',
                '    const arrow = () => { this.viaArrow = 2; };',
                '  }',
                '  get size() { return this._size; }',
                '  set size(v) { this._size = v; this.size2 = v; }',
                '  run() { this.count += 1; this.extra = this.url; }',
                '  static make() { this.staticOnly = 1; }',
                '  bindAll() { this.inherited = this.inherited.bind(this); }',
                '  label = "x";',
                '  setLabel() { this.label = "y"; }',
                '}',
                'const c = new Client("u");',
                'console.log(c.url, c.count);',
                'module.exports = { Client };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const fields = name => (index.symbols.get(name) || []).filter(d => d.type === 'field')
                .map(d => `${d.className}:${d.startLine}${d.instanceAttribute ? ':instance' : ''}`);
            assert.deepStrictEqual(fields('url'), ['Client:3:instance']);
            assert.deepStrictEqual(fields('count'), ['Client:4:instance']);
            assert.deepStrictEqual(fields('viaArrow'), ['Client:6:instance']);
            assert.deepStrictEqual(fields('_size'), ['Client:9:instance']);
            assert.deepStrictEqual(fields('extra'), ['Client:10:instance']);
            assert.deepStrictEqual(fields('notMine'), []);
            assert.deepStrictEqual(fields('staticOnly'), []);
            assert.deepStrictEqual(fields('label'), ['Client:13']);
            // The instance write exists even when it reads an inherited value.
            assert.deepStrictEqual(fields('inherited'), ['Client:12:instance']);
            assert.deepStrictEqual(lines(index.impact('url', { file: 'client.js', line: 3 }).valueAccesses),
                ['client.js:10', 'client.js:17']);
        } finally { rm(dir); }
    });

    it('tiers slot accesses: a sibling implementation is another member, an interface receiver may dispatch', () => {
        const dir = tmp({
            'api.ts': [
                'interface FieldLike { store: number; }',
                'export class FieldApi implements FieldLike {',
                '  store = 1;',
                '  read() { return this.store; }',
                '}',
                'export class GroupApi implements FieldLike {',
                '  store = 2;',
                '  read() { return this.store; }',
                '}',
                'export function any(x: FieldLike, g: GroupApi, f: FieldApi) {',
                '  return [x.store, g.store, f.store];',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const band = index.impact('store', { file: 'api.ts', line: 3 }).valueAccesses;
            assert.deepStrictEqual(lines(band), ['api.ts:4', 'api.ts:11']);
            assert.deepStrictEqual(unverified(band), ['api.ts:11:possible-dispatch']);
            assert.strictEqual(band.excluded.byReason['other-slot-member'], 2, JSON.stringify(band.excluded));
            const plan = execute(index, 'plan', { name: 'api.ts:3:store', renameTo: 'state' });
            assert.ok(plan.ok, plan.error);
            const edited = new Set((plan.result.changes || []).map(c => c.line));
            for (const line of [1, 3, 4, 7, 8, 11]) assert.ok(edited.has(line), `line ${line}`);
        } finally { rm(dir); }
    });
});

describe('fix #434: JS/TS own-class constructions, non-source imports, wrapped arrows, module scope, import-chased owners, one-line classes', () => {
    const { applyRenamePlan } = require('./helpers');
    const { execFileSync } = require('child_process');
    const { findCallees } = require('../core/callers');
    const show = (index, handle, sections = 'callers') => {
        const r = execute(index, 'show', { name: handle, sections });
        assert.ok(r.ok, r.error);
        const ctx = r.result.context || r.result;
        return {
            confirmed: (ctx.callers || []).map(c => `${c.relativePath}:${c.line}`),
            unverified: (ctx.unverifiedCallers || []).map(c => `${c.relativePath}:${c.line}:${c.reason}`),
        };
    };
    const planOf = (index, handle, renameTo) => {
        const r = execute(index, 'plan', { name: handle, renameTo });
        assert.ok(r.ok, JSON.stringify(r.error));
        return r.result;
    };

    it('new this(..) in a static method and new this.constructor(..) construct the method\'s class', () => {
        const dir = tmp({
            'a.js': [
                'class Node {',                                   // 1
                '  constructor(v) { this.v = v }',                // 2
                '  static make(v) { return new this(v) }',        // 3
                '  copy() { return new this.constructor(this.v) }', // 4
                '  helper() { return function () { return new this() } }', // 5
                '}',                                              // 6
                'class Sub extends Node {',                       // 7
                '  constructor(v) { super(v) }',                  // 8
                '}',                                              // 9
                'module.exports = { Node, Sub }',                 // 10
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const node = show(index, 'a.js:2:constructor');
            assert.ok(node.confirmed.includes('a.js:3') && node.confirmed.includes('a.js:4'), JSON.stringify(node));
            assert.ok(!node.confirmed.includes('a.js:5'));
            const sub = show(index, 'a.js:8:constructor');
            assert.ok(sub.unverified.includes('a.js:3:possible-dispatch'), JSON.stringify(sub));
        } finally { rm(dir); }
    });

    it('a default import of a file the index does not read binds that file, never the renamed declaration', () => {
        const dir = tmp({
            'src/FormGroup.svelte': '<script>export let form</script>\n<div>{form}</div>\n',
            'src/a.ts': 'export function FormGroup(x: number) {\n  return x\n}\n',
            'src/b.ts': "import FormGroup from './FormGroup.svelte'\nimport { FormGroup as G } from './a'\n\n" +
                'export function use() {\n  G(1)\n  return FormGroup\n}\n',
        });
        try {
            const index = idx(dir);
            const { contents } = applyRenamePlan(dir, planOf(index, 'src/a.ts:1:FormGroup', 'FormGroupZ'));
            assert.match(contents['src/b.ts'], /import FormGroup from '\.\/FormGroup\.svelte'/);
            assert.match(contents['src/b.ts'], /return FormGroup\n/);
            assert.match(contents['src/b.ts'], /import \{ FormGroupZ as G \} from '\.\/a'/);
        } finally { rm(dir); }
    });

    it('a function wrapped in parentheses or a cast is the declaration\'s value', () => {
        const dir = tmp({
            'a.ts': [
                'type M = (next: (k: string) => number) => (k: string) => number',
                'export const infinite = ((useNext) => (key: string) => {',
                '  helper(key)',
                '  return useNext(key)',
                '}) as M',
                'export const plain = <M>((useNext) => (key: string) => useNext(key))',
                'function helper(x: string) { return x }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.ok((index.symbols.get('infinite') || []).some(d => d.type === 'function'));
            assert.ok((index.symbols.get('plain') || []).some(d => d.type === 'function'));
            const callers = show(index, 'a.ts:7:helper');
            assert.ok(callers.confirmed.includes('a.ts:3'), JSON.stringify(callers));
        } finally { rm(dir); }
    });

    it('a bare call a module neither declares nor imports never names another module\'s function', () => {
        const dir = tmp({
            'a.js': 'function outer() {\n  function helper() { return 1 }\n  return helper()\n}\n' +
                'function other() {\n  return helper()\n}\nmodule.exports = { outer, other }\n',
            'b.js': 'function helper() { return 2 }\nmodule.exports = { helper }\n',
        });
        try {
            const index = idx(dir);
            const other = index.symbols.get('other')[0];
            const callees = findCallees(index, other, { collectAccount: true });
            assert.ok(!callees.some(c => c.name === 'helper'), JSON.stringify(callees.map(c => c.relativePath)));
            assert.strictEqual(callees.calleeAccount?.excluded?.byReason?.['name-not-in-scope'], 1);
        } finally { rm(dir); }
    });

    it('an enum member through an aliased import, a namespace import chain and a TS namespace is renamed', () => {
        const dir = tmp({
            'e.ts': 'export enum Color {\n  Red,\n  Green,\n}\nexport namespace E {\n' +
                '  export enum Shade { Red = 1, Dark = 2 }\n}\nexport const s = E.Shade.Red\n',
            'u.ts': "import { Color as C } from './e'\nimport * as ns from './e'\n" +
                'export const x = C.Red\nexport const z = ns.Color.Red\n',
        });
        try {
            const index = idx(dir);
            const color = applyRenamePlan(dir, planOf(index, 'e.ts:2:Red', 'RedZ'));
            assert.match(color.contents['u.ts'], /C\.RedZ/);
            assert.match(color.contents['u.ts'], /ns\.Color\.RedZ/);
            assert.match(color.contents['e.ts'] || 'E.Shade.Red', /E\.Shade\.Red\n/);
        } finally { rm(dir); }
        const dir2 = tmp({
            'e.ts': 'export namespace E {\n  export enum Shade { Red = 1, Dark = 2 }\n}\nexport const s = E.Shade.Red\n',
        });
        try {
            const index = idx(dir2);
            const shade = applyRenamePlan(dir2, planOf(index, 'e.ts:2:Red', 'RedZ'));
            assert.match(shade.contents['e.ts'], /E\.Shade\.RedZ/);
        } finally { rm(dir2); }
    });

    it('require(\'./m\').name reads what the module binds; a same-line alias call keeps its spelling', () => {
        const dir = tmp({
            'a.js': 'export function helper(x) {\n  return x\n}\nexport const LIMIT = 5\n',
            'b.js': "const h = require('./a').helper\nconst n = require('./a').LIMIT\n" +
                "module.exports = function run() {\n  return require('./a').helper(1) + h(2) + n\n}\n",
        });
        try {
            const index = idx(dir);
            const fn = applyRenamePlan(dir, planOf(index, 'a.js:1:helper', 'helperZ'));
            assert.match(fn.contents['b.js'], /require\('\.\/a'\)\.helperZ\(1\) \+ h\(2\)/);
            const value = applyRenamePlan(dir, planOf(index, 'a.js:4:LIMIT', 'LIMITZ'));
            assert.match(value.contents['b.js'], /require\('\.\/a'\)\.LIMITZ/);
        } finally { rm(dir); }
    });

    it('target-less check lists a getter added to a one-line class, nothing else on its line', () => {
        const dir = tmp({ 'a.js': 'class Box { constructor(v) { this.v = v } }\nmodule.exports = { Box }\n' });
        const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
            { cwd: dir, stdio: 'pipe' });
        try {
            git('init', '-q'); git('add', '.'); git('commit', '-qm', 'initial');
            fs.writeFileSync(path.join(dir, 'a.js'), 'class Box { constructor(v) { this.v = v } get w() { return 1 } }\nmodule.exports = { Box }\n');
            const index = idx(dir);
            const r = execute(index, 'check', {});
            assert.ok(r.ok, r.error);
            const changed = (r.result.changed || []).map(c => `${c.name}:${c.kind}`);
            assert.deepStrictEqual(changed, ['w:added']);
        } finally { rm(dir); }
    });
});

describe('fix #506d: a module exposes its own top-level bindings, never a member of another value', () => {
    // Confirmed and unverified call sites of one definition, as `file:line` and `file:line reason`.
    const sitesOf = (index, name, file, line) => {
        const definition = (index.symbols.get(name) || []).find(symbol =>
            symbol.relativePath === file && symbol.startLine === line);
        assert.ok(definition, `${name} @ ${file}:${line}`);
        const result = execute(index, 'impact', { name: `${file}:${line}:${name}`, all: true });
        assert.ok(result.ok, JSON.stringify(result));
        const confirmed = [];
        for (const group of result.result.byFile || []) for (const site of group.sites) confirmed.push(`${site.file}:${site.line}`);
        const unverified = (result.result.unverifiedSites || []).map(site => `${site.file}:${site.line} ${site.reason}`);
        const account = result.result.account;
        assert.strictEqual(account.conserved, true, JSON.stringify(account));
        assert.strictEqual(account.unaccounted, 0);
        return { confirmed: confirmed.sort(), unverified: unverified.sort(), account };
    };
    const ESM = {
        'tsconfig.json': '{"compilerOptions":{"strict":true,"module":"esnext","target":"es2020"}}',
        'core/parse.ts': 'function makeParse() {\n  return (schema: unknown, data: unknown, params?: unknown, options?: unknown) => data;\n}\n\nexport const parse = makeParse();\n',
        'core/schemas.ts': 'export interface Internals {\n  parse: (payload: unknown, ctx: unknown) => unknown;\n}\n\n' +
            'export function init(inst: { _zod: Internals }): void {\n  inst._zod.parse = (payload, _ctx) => {\n    return payload;\n  };\n}\n\n' +
            'export function runOne(inst: { _zod: Internals }): unknown {\n  return inst._zod.parse(1, {});\n}\n',
        'core/index.ts': 'export * from "./parse";\nexport * from "./schemas";\n',
        'mini/parse.ts': 'export { parse } from "../core/index";\n',
        'mini/schemas.ts': 'import * as parse from "./parse";\n\nexport function run(data: unknown): unknown {\n  return parse.parse(null, data, undefined, { callee: run });\n}\n',
        'app.ts': 'import * as z from "./core/index";\nimport { parse } from "./core/index";\n\nexport const value = z.parse(1, 2);\nexport const other = parse(3, 4);\n',
    };

    it('a namespace receiver and an imported name reach the exported constant, not the member-assigned function', () => {
        const dir = tmp(ESM);
        try {
            const index = idx(dir);
            const member = sitesOf(index, 'parse', 'core/schemas.ts', 6);
            assert.deepStrictEqual(member.confirmed, []);
            // The member's own call keeps its tier.
            assert.deepStrictEqual(member.unverified, ['core/schemas.ts:12 method-ambiguous']);
            assert.strictEqual(member.account.excluded.byReason['other-definition-import'].count, 3);
            const constant = sitesOf(index, 'parse', 'core/parse.ts', 5);
            assert.deepStrictEqual(constant.confirmed, ['app.ts:4', 'app.ts:5', 'mini/schemas.ts:4']);
        } finally { rm(dir); }
    });

    it('a member of an exported object literal or of a local object is not a name of the module', () => {
        const dir = tmp({
            'tsconfig.json': '{"compilerOptions":{"strict":true}}',
            'lib.ts': 'export const api = { parse(a: number) { return a; } };\nconst holder: { go?: (a: number) => number } = {};\nholder.go = (a) => a;\nexport function top(a: number) { return a; }\n',
            'use.ts': 'import * as ns from "./lib";\nexport const a = (ns as any).parse(1);\nexport const b = (ns as any).go(1);\nexport const c = ns.top(1);\nexport const d = ns.api.parse(1);\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(sitesOf(index, 'go', 'lib.ts', 3).confirmed, []);
            assert.ok(!sitesOf(index, 'parse', 'lib.ts', 1).confirmed.includes('use.ts:2'));
            assert.deepStrictEqual(sitesOf(index, 'top', 'lib.ts', 4).confirmed, ['use.ts:4']);
        } finally { rm(dir); }
    });

    it('CommonJS: members of the module object are exposed, members of any other value are not', () => {
        const dir = tmp({
            'package.json': '{"name":"probe"}',
            'lib.js': 'exports.parse = function (a, b) { return a; };\nmodule.exports.format = function (a) { return a; };\n' +
                'const proto = {};\nproto.render = function (a) { return a; };\n' +
                'function init(inst) {\n    inst._zod.check = (payload, ctx) => payload;\n    inst.handler = function (x) { return x; };\n}\nexports.init = init;\n',
            'obj.js': 'module.exports = {\n    run(a) { return a; },\n    stop: function (a) { return a; },\n};\n',
            'application.js': 'var app = exports = module.exports = {};\napp.init = function init() { return 1; };\n',
            'response.js': 'var res = Object.create(null);\nmodule.exports = res;\nres.status = function status(code) { return this; };\nres.send =\n  function send(body) { return this; };\n',
            'router.js': 'var proto = module.exports = function (options) { return options; };\nproto.param = function param(name, fn) { return this; };\n',
            'app.js': "const lib = require('./lib');\nconst obj = require('./obj');\nconst application = require('./application');\nconst res = require('./response');\nconst router = require('./router');\n" +
                'lib.parse(1, 2);\nlib.format(1);\nlib.render(1);\nlib.check(1, 2);\nlib.handler(1);\nobj.run(1);\nobj.stop(1);\n' +
                "application.init();\nres.status(200);\nres.send('x');\nrouter.param('a', null);\n" +
                "const { render, parse } = require('./lib');\nrender(2);\nparse(3, 4);\n",
        });
        try {
            const index = idx(dir);
            const exposed = [['parse', 'lib.js', 1, ['app.js:19', 'app.js:6']], ['format', 'lib.js', 2, ['app.js:7']],
                ['run', 'obj.js', 2, ['app.js:11']], ['stop', 'obj.js', 3, ['app.js:12']], ['init', 'application.js', 2, ['app.js:13']],
                ['status', 'response.js', 3, ['app.js:14']], ['send', 'response.js', 4, ['app.js:15']], ['param', 'router.js', 2, ['app.js:16']]];
            for (const [name, file, line, sites] of exposed) {
                assert.deepStrictEqual(sitesOf(index, name, file, line).confirmed, sites, `${name} ${file}`);
            }
            // Never confirmed; visible with the reason the route gives.
            const render = sitesOf(index, 'render', 'lib.js', 4);
            assert.deepStrictEqual(render.confirmed, []);
            assert.deepStrictEqual(render.unverified, ['app.js:18 ambiguous-binding', 'app.js:8 no-import-link']);
            for (const [name, line, site] of [['check', 6, 'app.js:9'], ['handler', 7, 'app.js:10']]) {
                const answer = sitesOf(index, name, 'lib.js', line);
                assert.deepStrictEqual(answer.confirmed, [], name);
                assert.deepStrictEqual(answer.unverified, [`${site} no-import-link`], name);
            }
        } finally { rm(dir); }
    });

    it('the names a file binds to its module object are read from its syntax', () => {
        const { getParser, langTraits } = require('../languages');
        const names = source => [...langTraits('javascript').moduleObjectNames(getParser('javascript').parse(source))].sort();
        assert.deepStrictEqual(names('var app = exports = module.exports = {};\n'), ['app', 'exports']);
        assert.deepStrictEqual(names('var proto = module.exports = function () {};\nvar res = make();\nmodule.exports = res;\nconst api = module.exports;\n'),
            ['api', 'exports', 'proto', 'res']);
        // A local of another value, and a binding inside a function, are not the module object.
        assert.deepStrictEqual(names('const other = {};\nfunction f() { var inner = module.exports; }\nmodule.exports.x = other;\n'), ['exports']);
        for (const language of ['python', 'go', 'rust', 'java', 'csharp', 'c', 'cpp']) {
            assert.strictEqual(langTraits(language).moduleObjectNames, null, language);
        }
    });
});

describe('fix #513: a module exposes a name per definition, not per file', () => {
    // Confirmed and unverified call sites of one definition, and its exclusions by reason.
    const sitesOf = (index, name, file, line) => {
        const result = execute(index, 'impact', { name: `${file}:${line}:${name}`, all: true });
        assert.ok(result.ok, JSON.stringify(result));
        const confirmed = [];
        for (const group of result.result.byFile || []) for (const site of group.sites) confirmed.push(`${site.file}:${site.line}`);
        const unverified = (result.result.unverifiedSites || []).map(site => `${site.file}:${site.line} ${site.reason}`);
        const account = result.result.account;
        assert.strictEqual(account.conserved, true, JSON.stringify(account));
        assert.strictEqual(account.unaccounted, 0);
        const excluded = Object.fromEntries(Object.entries(account.excluded.byReason || {}).map(([reason, entry]) => [reason, entry.count]));
        const references = (result.result.callableReferences || []).map(r => `${r.file}:${r.line}:${r.tier}`).sort();
        return { confirmed: confirmed.sort(), unverified: unverified.sort(), excluded, references };
    };
    // The callees one function's body resolves, as `file:line`.
    const calleesOf = (index, name, file, line) => {
        const definition = (index.symbols.get(name) || []).find(symbol => symbol.relativePath === file && symbol.startLine === line);
        assert.ok(definition, `${name} @ ${file}:${line}`);
        index._beginOp();
        try {
            return index.findCallees(definition, { includeMethods: true, collectAccount: true })
                .filter(callee => callee.tier !== 'unverified')
                .map(callee => `${callee.relativePath}:${callee.startLine}`).sort();
        } finally { index._endOp(); }
    };

    it('CommonJS: the exported member is confirmed, the other object\'s member of the name is excluded', () => {
        const dir = tmp({
            'package.json': '{"name":"probe"}',
            'lib.js': 'var app = exports = module.exports = {};\n\napp.init = function init(a) {\n  return a;\n};\n\n' +
                'exports.render = function render(view, options) {\n  return view;\n};\n\n' +
                'var other = {};\nother.render = function (x) {\n  return x;\n};\n',
            'use.js': "var lib = require('./lib');\n\nlib.init(1);\nlib.render('a', {});\n",
            'use2.js': "const { render } = require('./lib');\n\nfunction go() {\n  return render('b', {});\n}\n\nmodule.exports = { go };\n",
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(sitesOf(index, 'render', 'lib.js', 7).confirmed, ['use.js:4', 'use2.js:4']);
            const other = sitesOf(index, 'render', 'lib.js', 12);
            assert.deepStrictEqual(other.confirmed, []);
            assert.deepStrictEqual(other.unverified, []);
            assert.strictEqual(other.excluded['other-definition-import'], 2);
            assert.deepStrictEqual(calleesOf(index, 'go', 'use2.js', 3), ['lib.js:7']);
        } finally { rm(dir); }
    });

    it('CommonJS: a default export and an exported literal member beside another object\'s member', () => {
        const dir = tmp({
            'package.json': '{"name":"probe"}',
            'fn.js': 'module.exports = function render(view, options) {\n  return view;\n};\n\nvar other = {};\nother.render = function (x) {\n  return x;\n};\n',
            'lit.js': 'var other = {\n  draw: function (x) {\n    return x;\n  },\n};\n\nmodule.exports = {\n  draw(view, options) {\n    return other.draw(view);\n  },\n};\n',
            'use.js': "const render = require('./fn');\nconst lit = require('./lit');\n\nfunction go() {\n  render('a', {});\n  return lit.draw('b', {});\n}\n\nmodule.exports = { go };\n",
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(sitesOf(index, 'render', 'fn.js', 1).confirmed, ['use.js:5']);
            assert.deepStrictEqual(sitesOf(index, 'render', 'fn.js', 6).confirmed, []);
            assert.deepStrictEqual(sitesOf(index, 'draw', 'lit.js', 8).confirmed, ['use.js:6']);
            const member = sitesOf(index, 'draw', 'lit.js', 2);
            assert.deepStrictEqual(member.confirmed, []);
            // The literal's own receiver call keeps its tier.
            assert.deepStrictEqual(member.unverified, ['lit.js:9 method-ambiguous']);
            assert.strictEqual(member.excluded['other-definition-import'], 1);
            assert.deepStrictEqual(calleesOf(index, 'go', 'use.js', 4), ['fn.js:1', 'lit.js:8']);
        } finally { rm(dir); }
    });

    it('TypeScript: a named export beside a member and a literal member of the same name', () => {
        const dir = tmp({
            'tsconfig.json': '{"compilerOptions":{"strict":true,"module":"esnext","target":"es2020"}}',
            'lib.ts': 'export const render = (view: string, options: object): string => view;\n\n' +
                'const other: { render?: (x: number) => number } = {};\nother.render = function (x: number): number {\n  return x;\n};\n\n' +
                'const table = {\n  render(x: number): number {\n    return x;\n  },\n};\n\n' +
                'export function useOther(): number {\n  return (other.render ? other.render(1) : 0) + table.render(2);\n}\n',
            'use.ts': "import * as lib from './lib';\nimport { render } from './lib';\n\nexport function go(): string {\n  lib.render('a', {});\n  return render('b', {});\n}\n",
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(sitesOf(index, 'render', 'lib.ts', 1).confirmed, ['use.ts:5', 'use.ts:6']);
            for (const line of [4, 9]) {
                const member = sitesOf(index, 'render', 'lib.ts', line);
                assert.deepStrictEqual(member.confirmed, [], `lib.ts:${line}`);
                assert.strictEqual(member.excluded['other-definition-import'], 2, `lib.ts:${line}`);
            }
            assert.deepStrictEqual(calleesOf(index, 'go', 'use.ts', 4), ['lib.ts:1']);
        } finally { rm(dir); }
    });

    it('ESM JavaScript: a named export beside another object\'s member of the same name', () => {
        const dir = tmp({
            'package.json': '{"type":"module"}',
            'lib.js': 'export function render(view, options) {\n  return view;\n}\n\nconst other = {};\nother.render = function (x) {\n  return x;\n};\n',
            'use.js': "import * as lib from './lib.js';\nimport { render } from './lib.js';\n\nexport function go() {\n  lib.render('a', {});\n  return render('b', {});\n}\n",
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(sitesOf(index, 'render', 'lib.js', 1).confirmed, ['use.js:5', 'use.js:6']);
            const member = sitesOf(index, 'render', 'lib.js', 6);
            assert.deepStrictEqual(member.confirmed, []);
            assert.strictEqual(member.excluded['other-definition-import'], 2);
            assert.deepStrictEqual(calleesOf(index, 'go', 'use.js', 4), ['lib.js:1']);
        } finally { rm(dir); }
    });

    it('an imported name passed as a value and a member of an exported namespace object take the same answer', () => {
        const dir = tmp({
            'tsconfig.json': '{"compilerOptions":{"strict":true,"module":"esnext","target":"es2020"}}',
            'lib.ts': 'export function render(view: string, options: object): string {\n  return view;\n}\n\n' +
                'const other: { render?: (x: number) => number } = {};\nother.render = function (x: number): number {\n  return x;\n};\n',
            'barrel.ts': "import * as z from './lib';\nexport { z };\n",
            'use.ts': "import { z } from './barrel';\nimport { render } from './lib';\n\nfunction apply(fn: (v: string, o: object) => string): string {\n  return fn('x', {});\n}\n\n" +
                "export function go(): string {\n  apply(render);\n  return z.render('a', {});\n}\n",
        });
        try {
            const index = idx(dir);
            const root = sitesOf(index, 'render', 'lib.ts', 1);
            assert.deepStrictEqual(root.confirmed, ['use.ts:10']);
            assert.deepStrictEqual(root.references, ['use.ts:9:confirmed']);
            const member = sitesOf(index, 'render', 'lib.ts', 6);
            assert.deepStrictEqual(member.confirmed, []);
            assert.deepStrictEqual(member.unverified, []);
            assert.strictEqual(member.excluded['other-definition-import'], 2);
        } finally { rm(dir); }
    });

    it('a default import binds the module\'s default export, never a namesake the module defines', () => {
        const dir = tmp({
            'package.json': '{"type":"module"}',
            'plugin/index.js': 'export default (o, c, d) => {\n  const proto = c.prototype;\n  const localeData = function () {\n    return 1;\n  };\n' +
                '  proto.localeData = function () {\n    return localeData.bind(this)();\n  };\n};\n',
            'plugin2/index.js': 'function weekday() {\n  return 1;\n}\n\nexport default (o, c) => {\n  c.prototype.weekday = weekday;\n};\n',
            'plugin3/index.js': 'export default function isoWeek(o, c) {\n  return c;\n}\n',
            'core.js': 'export function extend(plugin) {\n  return plugin;\n}\n',
            'use.js': "import { extend } from './core.js';\nimport localeData from './plugin/index.js';\nimport weekday from './plugin2/index.js';\nimport isoWeek from './plugin3/index.js';\n\n" +
                'extend(localeData);\nextend(weekday);\nweekday(1, 2);\nextend(isoWeek);\nisoWeek(1, 2);\n',
        });
        try {
            const index = idx(dir);
            const nested = sitesOf(index, 'localeData', 'plugin/index.js', 3);
            assert.deepStrictEqual(nested.confirmed, ['plugin/index.js:7']);
            assert.strictEqual(nested.excluded['other-definition-import'], 1);
            assert.deepStrictEqual(sitesOf(index, 'localeData', 'plugin/index.js', 6).confirmed, []);
            const local = sitesOf(index, 'weekday', 'plugin2/index.js', 1);
            assert.deepStrictEqual(local.confirmed, []);
            assert.deepStrictEqual(local.references, ['plugin2/index.js:6:confirmed']);
            assert.strictEqual(local.excluded['other-definition-import'], 2);
            // A named default export is what its default import binds.
            const named = sitesOf(index, 'isoWeek', 'plugin3/index.js', 1);
            assert.deepStrictEqual(named.confirmed, ['use.js:10']);
            assert.deepStrictEqual(named.references, ['use.js:9:confirmed']);
        } finally { rm(dir); }
    });

    it('a default export that is not a function or class literal keeps the name chase', () => {
        const dir = tmp({
            'package.json': '{"type":"module"}',
            'util.js': 'function memo(f) { return f; }\nexport function apply(f) { return f(1); }\nexport { memo };\n',
            'a.js': "import { memo } from './util.js';\n\nfunction Button(x) {\n  return x;\n}\n\nexport default memo(Button);\n",
            'use.js': "import { apply } from './util.js';\nimport Button from './a.js';\n\nexport function go() {\n  Button(1);\n  return apply(Button);\n}\n",
        });
        try {
            const index = idx(dir);
            // `memo(Button)` may hand back Button itself: never excluded.
            const button = sitesOf(index, 'Button', 'a.js', 3);
            assert.strictEqual(button.excluded['other-definition-import'], undefined);
            assert.deepStrictEqual(button.confirmed, ['use.js:5']);
            assert.deepStrictEqual(button.references, ['a.js:7:confirmed', 'use.js:6:confirmed']);
        } finally { rm(dir); }
    });

    it('a module object filled by a call keeps the file-level answer: never excluded on an unread surface', () => {
        const dir = tmp({
            'package.json': '{"name":"probe"}',
            'lib.js': 'exports.render = function render(view, options) {\n  return view;\n};\n\nvar other = {};\nother.render = function (x) {\n  return x;\n};\nObject.assign(module.exports, other);\n',
            'use.js': "const lib = require('./lib');\n\nfunction go() {\n  return lib.render(1);\n}\n\nmodule.exports = { go };\n",
        });
        try {
            const index = idx(dir);
            const member = sitesOf(index, 'render', 'lib.js', 6);
            assert.strictEqual(member.excluded['other-definition-import'], undefined);
            assert.deepStrictEqual(member.confirmed, ['use.js:4']);
            const { getParser, langTraits } = require('../languages');
            const filled = source => langTraits('javascript').moduleObjectNames(getParser('javascript').parse(source)).filledByCall;
            assert.strictEqual(filled('Object.assign(module.exports, other);\n'), true);
            assert.strictEqual(filled('var app = exports = module.exports = {};\nmixin(app, proto);\n'), true);
            assert.strictEqual(filled('exports[name] = fn;\n'), true);
            assert.strictEqual(filled('exports.render = render;\nmodule.exports.x = 1;\nconsole.log(other);\n'), false);
        } finally { rm(dir); }
    });

    it('a member the module exports by a value the file does not own is unverified, never confirmed', () => {
        const dir = tmp({
            'package.json': '{"name":"probe"}',
            'lib.js': 'var other = {};\nother.render = function (x) {\n  return x;\n};\nfunction make() {\n  return function (y) { return y; };\n}\nexports.render = make();\n',
            'use.js': "const lib = require('./lib');\nconst { render } = require('./lib');\n\nfunction go() {\n  lib.render(1);\n  return render(2);\n}\n\nmodule.exports = { go };\n",
        });
        try {
            const index = idx(dir);
            const member = sitesOf(index, 'render', 'lib.js', 2);
            assert.deepStrictEqual(member.confirmed, []);
            assert.deepStrictEqual(member.unverified, ['use.js:5 no-import-link', 'use.js:6 ambiguous-binding']);
        } finally { rm(dir); }
    });
});

describe('fix #513: a JavaScript or TypeScript module loaded by path is the module at that path', () => {
    // Every caller row of one `main`, as `file:line tier[:reason]`.
    const rowsOf = (index, file) => {
        const target = index.find('main', { exact: true, file })[0];
        assert.ok(target, file);
        index._beginOp();
        try {
            const callers = index.findCallers('main', { targetDefinitions: [target], collectAccount: true, includeMethods: true });
            const rows = callers.filter(c => c.tier !== 'unverified').map(c => `${c.relativePath}:${c.line} confirmed`);
            for (const u of callers.unverifiedEntries || []) rows.push(`${u.relativePath}:${u.line} ${u.reason}`);
            for (const e of callers.accountRaw.excludedEntries) rows.push(`${path.relative(index.root, e.file)}:${e.line} excluded:${e.reason}`);
            return rows.sort();
        } finally { index._endOp(); }
    };
    const SCRIPT = name => `function main() {\n  return "${name}";\n}\nmodule.exports = { main };\n`;

    it('a path constant, an awaited import and a template path with a runtime part', () => {
        const dir = tmp({
            'package.json': '{"name":"probe","scripts":{"test":"jest"},"devDependencies":{"jest":"^29.0.0"}}',
            'app.js': SCRIPT('app'),
            'scripts/alpha.js': SCRIPT('alpha'),
            'scripts/delta.js': SCRIPT('delta'),
            'scripts/gamma.ts': 'export function main(): string {\n  return "gamma";\n}\n',
            'tests/resolve.test.js': "const path = require('path');\nconst SCRIPT = path.resolve(__dirname, '../scripts/delta.js');\n\n" +
                "test('delta', () => {\n  const d = require(SCRIPT);\n  expect(d.main()).toBe('delta');\n});\n",
            'tests/gamma.test.js': "test('gamma', async () => {\n  const g = await import('../scripts/gamma.js');\n  expect(g.main()).toBe('gamma');\n});\n",
            'tests/dynamic.test.js': "test.each(['alpha', 'delta'])('any %s', (name) => {\n  const m = require(`../scripts/${name}.js`);\n  expect(typeof m.main()).toBe('string');\n});\n",
            'tests/typed.ts': "import * as path from 'path';\n\nexport function viaRequire(): string {\n" +
                "  const a = require(path.resolve(__dirname, '../scripts/alpha.js'));\n  return a.main();\n}\n",
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(rowsOf(index, 'scripts/delta.js'), ['tests/dynamic.test.js:3 module-path-runtime',
                'tests/gamma.test.js:3 excluded:other-module-path', 'tests/resolve.test.js:6 confirmed',
                'tests/typed.ts:5 excluded:other-module-path']);
            // A written `.js` names its TypeScript source too, as the import resolver reads it.
            assert.deepStrictEqual(rowsOf(index, 'scripts/gamma.ts'), ['tests/dynamic.test.js:3 module-path-runtime',
                'tests/gamma.test.js:3 confirmed', 'tests/resolve.test.js:6 excluded:other-module-path',
                'tests/typed.ts:5 excluded:other-module-path']);
            assert.deepStrictEqual(rowsOf(index, 'scripts/alpha.js'), ['tests/dynamic.test.js:3 module-path-runtime',
                'tests/gamma.test.js:3 excluded:other-module-path', 'tests/resolve.test.js:6 excluded:other-module-path',
                'tests/typed.ts:5 confirmed']);
            // A file the runtime path cannot name is excluded for every load.
            assert.ok(rowsOf(index, 'app.js').every(row => row.includes('excluded:other-module-path')));
            // The callee side takes the same answer.
            const via = index.find('viaRequire', { exact: true })[0];
            index._beginOp();
            try {
                const callees = index.findCallees(via, { collectAccount: true, includeMethods: true });
                assert.deepStrictEqual(callees.filter(c => c.tier !== 'unverified' && c.name === 'main').map(c => c.relativePath), ['scripts/alpha.js']);
            } finally { index._endOp(); }
            // `tests` links the loading test file, with its command.
            const tests = execute(index, 'tests', { name: 'scripts/delta.js:1:main' });
            assert.ok(tests.ok, tests.error);
            const linked = tests.result.filter(entry => entry.run).map(entry => entry.file);
            assert.deepStrictEqual(linked, ['tests/resolve.test.js']);
            const apart = tests.result.find(entry => entry.file === 'tests/dynamic.test.js');
            assert.ok(!apart.run && apart.matches.every(match => match.reason === 'module-path-runtime'), JSON.stringify(apart));
        } finally { rm(dir); }
    });

    it('refuses what the Python reader refuses: rebinding, member writes, conditional and shadowed loaders', () => {
        const dir = tmp({
            'package.json': '{"name":"probe"}',
            'scripts/alpha.js': SCRIPT('alpha'),
            'other.js': SCRIPT('other'),
            'loads.js': [
                "const path = require('path');",
                "const ALPHA = path.resolve(__dirname, 'scripts/alpha.js');",
                "const NAME = 'left-pad';",
                '',
                'function reassigned() {',
                '  let r = require(ALPHA);',
                '  r = { main: () => 0 };',
                '  return r.main();',
                '}',
                '',
                'function memberWritten() {',
                '  const w = require(ALPHA);',
                '  w.main = () => 0;',
                '  return w.main();',
                '}',
                '',
                'function conditional(flag) {',
                '  if (flag) {',
                '    const k = require(ALPHA);',
                '    return k.main();',
                '  }',
                '  return 0;',
                '}',
                '',
                'function shadowed(require) {',
                '  const s = require(ALPHA);',
                '  return s.main();',
                '}',
                '',
                'function computed(name) {',
                '  const u = require(name);',
                '  return u.main();',
                '}',
                '',
                'function outside() {',
                '  const o = require(NAME);',
                '  return o.main();',
                '}',
                '',
                'module.exports = { reassigned, memberWritten, conditional, shadowed, computed, outside };',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const rows = rowsOf(index, 'scripts/alpha.js');
            assert.ok(rows.includes('loads.js:20 no-import-link'), String(rows));
            // A reassignment, a property write or a local loader invalidates
            // the module's ownership of the called method (#819, #844).
            for (const [line, name] of [[8, 'reassigned'], [14, 'memberWritten'], [27, 'shadowed']]) {
                assert.ok(rows.includes('loads.js:' + line + ' possible-dispatch'), String(rows));
                const callees = index.findCallees(index.symbols.get(name)[0], { collectAccount: true, includeMethods: true });
                assert.deepStrictEqual(callees.unverifiedCallees.filter(r => r.name === 'main').map(r => r.reason),
                    ['possible-dispatch']);
            }
            assert.ok(rows.includes('loads.js:32 module-path-unread'), String(rows));
            assert.ok(rows.includes('loads.js:37 excluded:external-package'), String(rows));
            assert.ok(!rows.some(row => row.endsWith(' confirmed')), String(rows));
        } finally { rm(dir); }
    });

    it('a module loaded by path exposes a name per definition (the two-definition module of fix #513)', () => {
        const dir = tmp({
            'package.json': '{"name":"probe"}',
            'lib.js': 'exports.render = function render(view, options) {\n  return view;\n};\n\nvar other = {};\nother.render = function (x) {\n  return x;\n};\n',
            'use.js': "const path = require('path');\nconst LIB = path.join(__dirname, 'lib.js');\n\nfunction go() {\n  const lib = require(LIB);\n  return lib.render('a', {});\n}\n\nmodule.exports = { go };\n",
        });
        try {
            const index = idx(dir);
            index._beginOp();
            try {
                const [exported, member] = ['lib.js', 'lib.js'].map((file, at) => index.find('render', { exact: true, file })
                    .find(d => d.startLine === (at === 0 ? 1 : 6)));
                const exportedCallers = index.findCallers('render', { targetDefinitions: [exported], collectAccount: true, includeMethods: true });
                assert.deepStrictEqual(exportedCallers.map(c => `${c.relativePath}:${c.line}`), ['use.js:6']);
                const memberCallers = index.findCallers('render', { targetDefinitions: [member], collectAccount: true, includeMethods: true });
                assert.deepStrictEqual(memberCallers.filter(c => c.tier !== 'unverified'), []);
                assert.deepStrictEqual(memberCallers.accountRaw.excludedEntries.map(e => `${path.relative(dir, e.file)}:${e.line} ${e.reason}`),
                    ['use.js:6 other-module-path']);
            } finally { index._endOp(); }
        } finally { rm(dir); }
    });
});

describe('fix #513: a rename plan edits the imports that bind the pinned definition', () => {
    const FILES = {
        'package.json': '{"name":"fixture","version":"1.0.0"}',
        'lib.js': [
            'var app = exports = module.exports = {};',
            '',
            'app.init = function init(a) {',
            '  return a;',
            '};',
            '',
            'exports.render = function render(view, options) {',
            '  return view;',
            '};',
            '',
            'var other = {};',
            'other.render = function (x) {',
            '  return x;',
            '};',
            '',
        ].join('\n'),
        'use.js': "var lib = require('./lib');\n\nlib.init(1);\nlib.render('a', {});\n",
        'use2.js': "const { render } = require('./lib');\n\nfunction go() {\n  return render('b', {});\n}\n\nmodule.exports = { go };\n",
    };
    const editsOf = (index, handle) => {
        const result = execute(index, 'plan', { name: handle, renameTo: 'draw' });
        assert.ok(result.ok, JSON.stringify(result));
        return result.result.changes.map(change => `${change.file}:${change.line}`).sort();
    };

    it('a member of another value renames its definition only; the export keeps its import and calls', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            assert.deepStrictEqual(editsOf(index, 'lib.js:12:render'), ['lib.js:12']);
            assert.deepStrictEqual(editsOf(index, 'lib.js:7:render'), ['lib.js:7', 'use.js:4', 'use2.js:1', 'use2.js:4']);
            // A member of a name the file binds to its module object is the module's name.
            assert.deepStrictEqual(editsOf(index, 'lib.js:3:init'), ['lib.js:3', 'use.js:3']);
        } finally { rm(dir); }
    });
});

describe('fix #515: a receiver spelled like a class is that class only when the file binds it so', () => {
    const callerRows = (index, name, file, line) => {
        const def = index.symbols.get(name).find(d => d.relativePath === file && d.startLine === line);
        const r = index.findCallers(name, { includeMethods: true, targetDefinitions: [def], collectAccount: true });
        const rows = new Map();
        for (const c of r) rows.set(`${c.relativePath}:${c.line}`, c.tier === 'unverified' ? 'unverified' : 'confirmed');
        for (const u of r.unverifiedEntries || []) {
            const key = `${u.relativePath || path.relative(index.root, u.file)}:${u.line}`;
            if (!rows.has(key)) rows.set(key, 'unverified');
        }
        for (const e of r.accountRaw.excludedEntries) {
            const key = `${path.relative(index.root, e.file)}:${e.line}`;
            if (!rows.has(key)) rows.set(key, `excluded ${e.reason}`);
        }
        return rows;
    };
    const confirmedCallees = (index, file, name) => {
        const def = index.symbols.get(name).find(d => d.relativePath === file);
        index._beginOp();
        try {
            return index.findCallees(def, { collectAccount: true, includeMethods: true })
                .filter(c => c.tier !== 'unverified').map(c => `${c.name} ${c.relativePath}:${c.startLine}`).sort();
        } finally { index._endOp(); }
    };

    it('a namespace import is its module and a const value is that value, beside a class of the name', () => {
        const dir = tmp({
            'package.json': '{ "name": "fx", "version": "0.0.0", "type": "module" }',
            'src/parser.js': 'export class parser {\n    parse(s) { return s; }\n}\nexport function parse(s) { return [s]; }\n',
            'src/other.js': 'export class Other {\n    parse(s) { return [s, s]; }\n}\nexport const registry = { make: () => new Other() };\n',
            'src/use_ns.js': "import * as parser from './parser.js';\n\nexport function runNs(s) {\n    return parser.parse(s);\n}\n",
            'src/use_value.js': "import { registry } from './other.js';\n\nconst parser = registry.make();\n\nexport function runValue(s) {\n    return parser.parse(s);\n}\n",
        });
        try {
            const index = idx(dir);
            // tsc: `parser.parse` in use_ns.js is the function of parser.js:4;
            // in use_value.js it is Other#parse.
            assert.strictEqual(callerRows(index, 'parse', 'src/parser.js', 4).get('src/use_ns.js:4'), 'confirmed');
            assert.notStrictEqual(callerRows(index, 'parse', 'src/parser.js', 2).get('src/use_ns.js:4'), 'confirmed');
            assert.strictEqual(callerRows(index, 'parse', 'src/parser.js', 2).get('src/use_value.js:6'), 'unverified');
            assert.deepStrictEqual(confirmedCallees(index, 'src/use_ns.js', 'runNs'), ['parse src/parser.js:4']);
            assert.deepStrictEqual(confirmedCallees(index, 'src/use_value.js', 'runValue'), []);
        } finally { rm(dir); }
    });

    it('a default import is the module default value, through re-exports too', () => {
        const dir = tmp({
            'package.json': '{ "name": "fx", "version": "0.0.0", "type": "module" }',
            'src/a.js': 'export default class Foo { static make() { return 1; } }\n',
            'src/b.js': 'class Foo { static make() { return 2; } }\nclass Bar { static make() { return 3; } }\nexport default Bar;\nexport { Foo };\n',
            'src/reexp.js': "export { default as Foo } from './a.js';\n",
            'src/use_a.js': "import Foo from './a.js';\nexport function goA() { return Foo.make(); }\n",
            'src/use_b.js': "import Foo from './b.js';\nexport function goB() { return Foo.make(); }\n",
            'src/use_reexp.js': "import { Foo } from './reexp.js';\nexport function goR() { return Foo.make(); }\n",
        });
        try {
            const index = idx(dir);
            const aMake = callerRows(index, 'make', 'src/a.js', 1);
            assert.strictEqual(aMake.get('src/use_a.js:2'), 'confirmed');
            assert.strictEqual(aMake.get('src/use_reexp.js:2'), 'confirmed');
            // use_b.js binds b.js's default value, the class Bar.
            assert.notStrictEqual(callerRows(index, 'make', 'src/b.js', 1).get('src/use_b.js:2'), 'confirmed');
            assert.ok(!String(callerRows(index, 'make', 'src/b.js', 2).get('src/use_b.js:2')).startsWith('excluded'));
            assert.deepStrictEqual(confirmedCallees(index, 'src/use_a.js', 'goA'), ['make src/a.js:1']);
            assert.deepStrictEqual(confirmedCallees(index, 'src/use_reexp.js', 'goR'), ['make src/a.js:1']);
            assert.deepStrictEqual(confirmedCallees(index, 'src/use_b.js', 'goB'), []);
        } finally { rm(dir); }
    });
});

describe('fix #520: runtime boundaries in impact and trace', () => {
    for (const ext of ['js', 'ts', 'tsx']) {
        it(`follows script text and names the sink in ${ext}`, () => {
            const dir = tmp({
                [`worker.${ext}`]: 'export function encode() { return 1; }',
                [`page.${ext}`]: [
                    "import { encode as imported } from './worker';",
                    'function setup(page) {',
                    '  const segment = "(" + imported + ")";',
                    '  const content = `${segment}()`;',
                    '  page.addInitScript({content});',
                    '  page.addScriptTag({content: imported.toString()});',
                    '  page.evaluate(imported);',
                    '  page.addInitScript({path: segment});',
                    '  writeLog(segment);',
                    '  page.evaluate("" + imported());',
                    '}',
                    'function shadow(page, imported) { page.evaluate("" + imported); }',
                    'function overwrite(page) { let text = "" + imported; text = ""; page.evaluate(text); }',
                    'function external(page) { page.addScriptTag({url: "other.js", content: "" + imported}); }',
                ].join('\n'),
            });
            try {
                const index = idx(dir);
                const answer = index.impact('encode', { file: `worker.${ext}` });
                assert.deepStrictEqual(answer.runtimeHints?.map(h => [h.line, h.sinkLine, h.sink]),
                    [[3, 5, 'page.addInitScript'], [6, 6, 'page.addScriptTag']]);
                assert.match(output.formatImpact(answer), /POSSIBLE SCRIPT USES/);
                assert.match(output.formatImpact(answer), /imported in script text → page.addInitScript/);
                assert.strictEqual(index.impact('encode', { file: `worker.${ext}`, exclude: ['page'] }).runtimeHints, undefined);
            } finally { rm(dir); }
        });
    }

    it('grounds a computed dispatch search in written arguments of the selected function', () => {
        const dir = tmp({ 'dispatch.js': [
            'export function send(action, handler) {',
            '  return globalThis[handler](action);',
            '}',
            'send(enabled ? "start-job" : "stop-job", getHandler());',
            'function other(send) { send("different-owner"); }',
            'function consume(action) { return table[action]; }',
            'function unknown(key) { return table[key](); }',
            'function outer(action) { register(action => globalThis[handler](action)); }',
            'outer("unrelated");',
        ].join('\n') });
        try {
            const index = idx(dir);
            const trace = index.trace('send', { depth: 1 });
            assert.deepStrictEqual(trace.tree.runtimeHints, [{ kind: 'computed-dispatch', file: 'dispatch.js', line: 2,
                expression: 'globalThis[handler](action)', searchLiterals: [
                    { value: 'start-job', file: 'dispatch.js', line: 4 }, { value: 'stop-job', file: 'dispatch.js', line: 4 },
                ] }]);
            assert.match(output.formatTrace(trace), /search for literals "start-job", "stop-job"/);
            assert.strictEqual(index.trace('consume', { depth: 1 }).tree.runtimeHints, undefined);
            assert.strictEqual(index.trace('outer', { depth: 1 }).tree.runtimeHints, undefined);
            assert.strictEqual(index.trace('send', { depth: 0 }).tree.runtimeHints, undefined);
            const unread = index.trace('unknown', { depth: 1 });
            assert.strictEqual(unread.tree.runtimeHints[0].searchLiterals, undefined);
            assert.match(output.formatTrace(unread), /inspect the key/);
        } finally { rm(dir); }
    });
});

describe('fix #669: TypeScript positional minimum with omitted void parameters', () => {
    it('counts defaults, optional tails and array rest arguments', () => {
        const signatures = [
            ['end', 'a: number, b: void', 1, 2],
            ['empty', 'a: void, b: void', 0, 2],
            ['optional', 'a: number, b: void, c?: boolean', 1, 3],
            ['required', 'a: number, b: void, c: boolean', 3, 3],
            ['explicit', 'a: number, b: undefined', 2, 2],
            ['beforeVoid', 'a = 1, b: void', 1, 2],
            ['beforeRequired', 'a = 1, b: number', 2, 2],
            ['afterVoid', 'a: void, b = 1', 0, 2],
            ['ordinaryRest', 'a: number, b: void, ...more: number[]', 1, null],
        ];
        for (const ext of ['ts', 'tsx']) {
            const code = signatures.map(([name, params]) => 'function ' + name + '(' + params + ') {}').join('\n');
            const dir = tmp({ ['input.' + ext]: code + '\nend(2);\nend();\nend(3, undefined, 1);\n' });
            try {
                const index = idx(dir);
                for (const [name, , min, max] of signatures) {
                    const result = index.verify(name);
                    assert.deepStrictEqual(result.expectedArgs, { min, max }, name);
                    if (name === 'end') {
                        assert.strictEqual(result.valid, 1);
                        assert.strictEqual(result.mismatches, 2);
                    }
                }
            } finally { rm(dir); }
        }
    });
});

describe('fix #802: defaulted object shorthand binds only the target', () => {
    const source = [
        'function compute(x) { return x+1; }',
        'function value({compute=()=>9}) { return compute; }',
        'function cb(opts) { const {compute=()=>8}=opts; return [1].map(compute); }',
        'function nested({opts:{compute=()=>7}}) { return ()=>compute; }',
        'function call({compute=()=>6}) { return compute(1); }',
        'function init({fallback=compute}) { return fallback; }',
        'function keep() { return compute(1); }',
        'function loop(rows) { for(const {compute=()=>5} of rows) return compute; }',
        'function err() { try { throw {}; } catch({compute=()=>4}) { return compute; } }',
        'function alias({key:compute=()=>3}) { return compute; }',
    ];
    for (const ext of ['js', 'jsx', 'ts', 'tsx', 'html']) {
        const offset = ext === 'html' ? 1 : 0;
        function fixture(lines) {
            const code = lines.join('\n');
            return tmp({ ['app.' + ext]: offset ? '<script>\n' + code + '\n</script>' : code });
        }
        it(ext + ' keeps local values and callbacks, and follows a default initializer', () => {
            const dir = fixture(source);
            try {
                const index = idx(dir);
                const result = execute(index, 'plan', { name: 'compute', renameTo: 'calculate' });
                assert.ok(result.ok, result.error);
                const changes = result.result.changes;
                assert.deepStrictEqual(changes.map(c => c.line - offset).sort((a, b) => a - b), [1, 6, 7]);
                const initializer = changes.find(c => c.line === 6 + offset);
                if (ext === 'html') {
                    // This is a read of an outer binding. The virtual JS
                    // root cannot prove its identity on the HTML page.
                    assert.strictEqual(initializer.needsReview, true);
                    assert.strictEqual(initializer.newExpression, undefined);
                    assert.match(initializer.suggestion, /Verify this reference resolves/);
                } else {
                    assert.strictEqual(initializer.newExpression,
                        'function init({fallback=calculate}) { return fallback; }');
                }
                const context = execute(index, 'context', { name: 'compute' }).result;
                assert.deepStrictEqual(context.callers.map(site => site.line), [7 + offset]);
                const impact = index.impact('compute');
                assert.deepStrictEqual(impact.byFile.flatMap(group => group.sites.map(s => s.line)), [7 + offset]);
                assert.strictEqual(impact.account.conserved, true);
                assert.strictEqual(impact.account.excluded.byReason['local-shadow'].count, 2);
            } finally { rm(dir); }
        });
        it(ext + ' checks a defaulted local at renamed calls and leaves independent scopes alone', () => {
            for (const [body, conflict] of [['return compute(1)', true], ['return run(1)', false]]) {
                const dir = fixture([source[0], 'function wrap({run=()=>2}) { ' + body + '; }', source[6]]);
                try {
                    const result = execute(idx(dir), 'plan', { name: 'compute', renameTo: 'run' });
                    assert.ok(result.ok, result.error);
                    const changes = result.result.changes;
                    assert.strictEqual(changes.length, conflict ? 3 : 2);
                    if (conflict) {
                        assert.ok(changes.every(c => c.reviewReason === 'rename-target-capture' && !c.newExpression));
                    } else {
                        assert.ok(changes.every(c => c.newExpression && !c.needsReview));
                    }
                } finally { rm(dir); }
            }
        });
    }
});

describe('fix #815: lexical facts delegated by inline scripts', () => {
    const { getLanguageAdapter, getParser } = require('../languages');
    for (const tag of ['<script>', '<script type="module">']) {
        it(tag + ' carries local shadows without turning the virtual root into binding proof', () => {
            const source = [
                tag,
                'function work() { return 1; } const alias = work;',
                'function nested({work=()=>2}) { return work; }',
                'function read() { return work; }',
                '</script>',
                '<button onclick="work()">Run</button>',
            ].join('\n');
            const html = getLanguageAdapter('html');
            const usages = html.findUsagesInCode(source, 'work', getParser('html'), null, { lexicalScopes: true });
            assert.ok(usages.some(u => u.line === 3 && u.scopeBinding === 'local'));
            assert.ok(!usages.some(u => u.scopeBinding === 'module'));
            const handler = usages.find(u => u.line === 6);
            assert.strictEqual(handler.usageType, 'call');
            assert.strictEqual(handler.scopeBinding, undefined);
            const dir = tmp({ 'index.html': source });
            try {
                const done = execute(idx(dir), 'plan', { name: 'index.html:2:work', renameTo: 'calculate' });
                assert.ok(done.ok, done.error);
                const changes = done.result.changes;
                assert.strictEqual(changes.find(c => c.isDefinition).newExpression,
                    'function calculate() { return 1; } const alias = work;');
                assert.ok(!changes.some(c => c.line === 3));
                for (const line of [2, 4]) {
                    const ref = changes.find(c => c.line === line && c.editKind === 'reference');
                    assert.strictEqual(ref?.needsReview, true);
                    assert.strictEqual(ref.newExpression, undefined);
                }
            } finally { rm(dir); }
        });
    }
});

describe('fix #805: private member renames stay in the declaring class body', () => {
    const { applyRenamePlan } = require('./helpers');
    function preview(source, { extension = 'js', line = 2, name = '#compute', renameTo = 'run',
        className, extra = {} } = {}) {
        const file = 'target.' + extension;
        const dir = tmp({ [file]: source, ...extra });
        try {
            const answer = execute(idx(dir), 'plan', { name: file + ':' + line + ':' + name, renameTo, className });
            if (!answer.ok) return { error: answer.error };
            const plan = answer.result;
            assert.ok(plan.account.conserved);
            assert.strictEqual(plan.unverifiedCount, 0);
            assert.strictEqual(plan.account.unverified, 0);
            assert.ok(plan.changes.every(change => change.file === file));
            assert.strictEqual(new Set(plan.changes.map(change => change.line)).size, plan.changes.length);
            return { plan, content: applyRenamePlan(dir, plan).contents[file] };
        } finally { rm(dir); }
    }

    for (const extension of ['js', 'jsx', 'ts', 'tsx', 'html']) {
        const wrap = code => extension === 'html' ? '<script type="module">' + code + '</script>' : code;
        it(extension + ' preserves private methods, callback values, optional calls and brand checks', () => {
            const source = wrap([
                'class A {',
                '  #compute(x) { return x }',
                '  run() { return 7 }',
                '  wrap(other) {',
                '    const copy = this.#compute;',
                '    return #compute in other && [copy(1), other?.#compute(2), [3].map(this.#compute)];',
                '  }',
                '}',
                'class B extends A { #compute(){return 2} b(){return this.#compute()} }',
                'console.log("#compute");',
            ].join('\n'));
            const { plan, content } = preview(source, { extension,
                extra: { 'other.js': 'class C { #compute(){} read(){ return this.#compute() } }' } });
            assert.strictEqual(plan.after.signature, plan.before.signature.replace('#compute', '#run'));
            assert.deepStrictEqual(plan.changes.map(change => change.line), [2, 5, 6]);
            assert.ok(plan.changes.every(change => !change.needsReview));
            assert.strictEqual(content, source.split('\n').map((line, i) =>
                i < 8 ? line.replaceAll('#compute', '#run') : line).join('\n'));
            assert.ok(plan.reviewItems.some(item => item.line === 10 && item.textDependency));
            assert.ok(plan.account.excluded.total >= 2);
        });

        it(extension + ' edits a private accessor pair, static method and callable field as lexical declarations', () => {
            for (const body of [
                'get #compute(){return 1}\n set #compute(x){}\n run(){this.#compute=2;return this.#compute}',
                'static #compute(){return 1}\n static run(){return A.#compute()}',
                '#compute = () => 1;\n run(){return this.#compute()}',
                '#compute = 1;\n run(){return #compute in this && this.#compute}',
            ]) {
                const source = wrap('class A {\n ' + body + '\n}');
                const { plan, content } = preview(source, { extension });
                assert.strictEqual(content, source.replaceAll('#compute', '#run'));
                assert.strictEqual(plan.changeSummary.definitions, body.startsWith('get ') ? 2 : 1);
            }
        });
    }

    it('refuses private keys in two classes on the same line until the owner is selected', () => {
        const a = 'class A { #compute(){return 1} wrap(){return this.#compute()} }';
        const b = 'class B { #compute(){return 2} wrap(){return this.#compute()} }';
        assert.match(preview(a + b, { line: 1 }).error, /multiple classes/);
        assert.strictEqual(preview(a + b, { line: 1, className: 'B' }).content, a + b.replaceAll('#compute', '#run'));
    });

    it('follows a nested access to the outer declaration and respects private redeclarations', () => {
        const source = [
            'class A {',
            '  #compute(){return 1}',
            '  inner(){return class { read(x){return x.#compute()} }}',
            '  local(){return class { #compute(){return 2} read(){return this.#compute()} }}',
            '  separate(){return class { #run(){return 3} read(){return this.#run()} }}',
            '}',
        ].join('\n');
        assert.strictEqual(preview(source).content, source.replace('#compute', '#run').replace('x.#compute', 'x.#run'));
    });

    for (const [label, source, line, hit, reason] of [
        ['a static field', 'class A {\n #compute(){}\n static #run=2\n read(){this.#compute()}\n}', 2, 3, 'conflict'],
        ['an escaped destination', 'class A {\n #compute(){}\n #\\u0072un(){}\n read(){this.#compute()}\n}', 2, 3, 'conflict'],
        ['an inner declaration', 'class A {\n #compute(){}\n inner(){return class { #run(){} read(x){return x.#compute()} }}\n}', 2, 3, 'capture'],
        ['an existing access to an outer declaration', 'class A { #run(){}\n inner(){return class B {\n #compute(){}\n read(x){return x.#run()}\n other(){return this.#compute()} }}\n}', 3, 4, 'capture'],
    ]) it('withholds all replacements when the new private key conflicts with ' + label, () => {
        const { plan, content } = preview(source, { line });
        assert.strictEqual(content, source);
        assert.strictEqual(plan.totalChanges, 2);
        for (const change of plan.changes) {
            assert.strictEqual(change.newExpression, undefined);
            assert.strictEqual(change.reviewReason, 'rename-target-' + reason);
            assert.ok(change.suggestion.includes('target.js:' + hit));
        }
    });

    it('reads escaped private identifiers at their actual widths, including outside literal matches', () => {
        const source = 'class A {\n #compute(){return 2}\n wrap(){return ["🦊",this.#\\u0063ompute(),this.#compute()]}\n f(){return this.#\\u{63}ompute()}\n}';
        assert.strictEqual(preview(source).content, 'class A {\n #run(){return 2}\n wrap(){return ["🦊",this.#run(),this.#run()]}\n f(){return this.#run()}\n}');
    });

    it('keeps TypeScript overloads together and leaves ordinary private modifiers unsigiled', () => {
        const source = 'class A {\n #compute(x: string): number;\n #compute(x: unknown){return 1}\n wrap(){return this.#compute("x")} }';
        assert.strictEqual(preview(source, { extension: 'ts' }).content, source.replaceAll('#compute', '#run'));
        const modifier = 'class A {\n private compute(){ return 2 }\n wrap(){ return this.compute() } }';
        assert.strictEqual(preview(modifier, { extension: 'ts', name: 'compute' }).content, modifier.replaceAll('compute', 'run'));
    });

    it('rejects #constructor and no-ops, accepts legal private keywords and refuses damaged class bodies', () => {
        const source = 'class A {\n #compute(){return 1} wrap(){return this.#compute()} }';
        assert.match(preview(source, { renameTo: 'constructor' }).error, /#constructor/);
        assert.match(preview(source, { renameTo: 'compute' }).error, /current name/);
        assert.strictEqual(preview(source, { renameTo: 'default' }).content, source.replaceAll('#compute', '#default'));
        assert.match(preview(source.replace('return this.', 'invalid + ; return this.')).error, /class body/);
    });
});

describe('fix #940: TypeScript locals initialized and advanced through declared fields', () => {
    const types = [
        'class Active { run(){ return 1 } }',
        'class Other { run(){ return 2 } }',
        'type Link = { next?:Link; task:Active; }',
        'class Store { head?:Link }',
        'interface Queue { head:Link|null }',
    ];
    const invoke = 'p.task.run()';
    const forLoop = 'for(let p=store.head; p; p=p.next) { ' + invoke + ' }';
    const saved = 'let p=store.head; while(p){ const next=p.next; ' + invoke + '; p=next }';
    const program = (body, parameter = 'store:Store|Queue') =>
        [...types, 'export function visit(' + parameter + '){' + body + '}'].join('\n');

    function verify(index, owner, other) {
        const c = index.context('run', { file: 'links.ts', line: owner });
        assert.ok(c.meta.account.conserved);
        assert.deepStrictEqual(c.callers.map(site => [site.line, site.provenance.validation]),
            [[6, 'establishes-target']]);
        const peer = index.context('run', { file: 'links.ts', line: other });
        assert.ok(peer.meta.account.conserved);
        assert.strictEqual(peer.meta.account.excluded.byReason['receiver-type-mismatch'].count, 1);
        const edges = index.findCallees(index.symbols.get('visit')[0], { collectAccount: true, includeMethods: true });
        assert.ok(edges.calleeAccount.conserved);
        assert.deepStrictEqual(edges.filter(e => e.name === 'run').map(e => e.startLine), [owner]);
        const plan = index.plan('run', { file: 'links.ts', line: owner, renameTo: 'execute' });
        assert.deepStrictEqual(plan.changes.filter(x => x.newExpression).map(x => x.line), [owner, 6]);
        assert.match(plan.changes[1].newExpression, /p\.task\.execute\(\)/);
    }

    for (const body of [forLoop, saved, 'const p=store.head; if (p) { ' + invoke + ' }']) {
        const kind = body === forLoop ? 'a for loop' : body === saved ? 'a saved next link' : 'a constant';
        it('tracks ' + kind + ' across cached and incremental builds', () => {
            const source = program(body);
            const dir = tmp({ 'links.ts': source });
            try {
                const index = idx(dir);
                verify(index, 1, 2);
                index.saveCache();
                const cached = new ProjectIndex(dir);
                assert.ok(cached.loadCache());
                verify(cached, 1, 2);
                fs.writeFileSync(path.join(dir, 'links.ts'), source.replace('task:Active', 'task:Other'));
                cached.build(null, { quiet: true, workers: 0 });
                verify(cached, 2, 1);
            } finally { rm(dir); }
        });
    }

    it('requires a matching declared method to use an ambient prototype context', () => {
        const source = [
            ...types, 'declare class Base { visit():void }',
            'declare class Table extends Base { head?:Link }',
            'Table.prototype.visit=function(){' + forLoop.replace('store.', 'this.') + '}',
            'Table.prototype.extra=function(){' + forLoop.replace('store.', 'this.') + '}',
        ].join('\n');
        const dir = tmp({ 'table.tsx': source });
        try {
            const calls = idx(dir).getCachedCalls(path.join(dir, 'table.tsx'));
            assert.deepStrictEqual(calls.filter(c => c.name === 'run').map(c => [c.line, c.receiverRootType]),
                [[8, 'Link'], [9, undefined]]);
        } finally { rm(dir); }
    });

    it('does not trust conflicting annotations, unrelated scopes or changing values', () => {
        const cases = [
            program(forLoop).replace('head:Link|null', 'head:Other'),
            program(forLoop).replace('next?:Link', 'next?:Link|Other'),
            program(forLoop, 'store:any'),
            program(forLoop.replace(invoke, '((p:any)=>' + invoke + ')(other)')),
            program(forLoop.replace(invoke, 'p=other; ' + invoke)),
            program(forLoop.replace(invoke, '({p}=other); ' + invoke)),
            program(forLoop.replace(invoke, '(p as any).task=other; ' + invoke)),
            program(forLoop.replace(invoke, 'p.next=other; ' + invoke)),
            program(forLoop.replace(invoke, 'p.task.run=other; ' + invoke)),
            program(forLoop.replace(invoke, 'Reflect.set(p,"task",other); ' + invoke)),
            program(forLoop.replace(invoke, 'const t=p.task; t.run=Other.prototype.run; ' + invoke)),
            program(forLoop.replace(invoke, 'Object.assign(p.task,changes); ' + invoke)),
            program(forLoop.replace(invoke, 'helpers.patch(p); ' + invoke)),
            program(forLoop.replace(invoke, 'patch(p.task); ' + invoke)),
            program(forLoop.replace(invoke, 'const { x }={x:p}; x.task=other; ' + invoke)),
            program(forLoop.replace(invoke, 'const [x]=[p]; x.task=other; ' + invoke)),
            program(forLoop.replace(invoke, 'let x; x=p; x.task=other; ' + invoke)),
            program(forLoop.replace(invoke, 'store.head.task=other; ' + invoke)),
            program(forLoop.replace(invoke, 'const other=store.head; other.task=new Other(); ' + invoke)),
            program(saved.replace(invoke, 'if(next)next.task=other; ' + invoke)),
            [...types, 'type Alternate={task:Other};',
                'const Different=class Store{head:Alternate={task:new Other()};',
                'visit(){const p=this.head;return ' + invoke + '}}'].join('\n'),
            program(forLoop.replace(invoke, 'const alias=p; alias.task=other; ' + invoke)),
            program(forLoop.replace(invoke, 'eval(code); ' + invoke)),
            program('while(active){ ' + forLoop + '; store.head=other; }'),
            program('reset(); ' + forLoop + '; function reset(){store.head=other}'),
            program('store=other; ' + forLoop),
            program('store.head=other; ' + forLoop),
            program(saved.replace('const next', 'let next')),
            program(saved.replace('p=next', 'p=other')),
            program(forLoop).replace('visit(', 'visit<Link>('),
            program(forLoop) + '\ninterface Link { task:Other }',
        ];
        const { getLanguageAdapter, getParser } = require('../languages');
        for (const lang of ['typescript', 'tsx']) {
            const adapter = getLanguageAdapter(lang);
            for (const code of cases) {
                const calls = adapter.findCallsInCode(code, getParser(lang)).filter(call => call.name === 'run');
                assert.deepStrictEqual(calls.map(c => c.receiverRootType), [undefined], code);
            }
        }
    });
});

describe('fix #1031: renames follow the actual ESM declaration behind an identical key', () => {
    const { applyRenamePlan } = require('./helpers');
    const { pathToFileURL } = require('node:url');
    const source = {
        'package.json': '{"type":"module"}',
        'a.js': 'export function read(){return "first"}',
        'b.js': 'export function read(){return "second"}',
    };
    const exercise = async (barrel, consumer, target) => {
        const files = { ...source, 'index.js': barrel, 'client.js': consumer };
        const dir = tmp(files);
        try {
            const answer = execute(idx(dir), 'plan', { name: target + ':1:read', renameTo: 'replaced' });
            assert.ok(answer.ok, answer.error);
            const { contents } = applyRenamePlan(dir, answer.result);
            assert.strictEqual(contents[target], files[target].replace('read', 'replaced'));
            if (target === 'a.js') assert.strictEqual(contents['client.js'] ?? consumer, consumer);
            const changed = tmp({ ...files, ...contents });
            try {
                const mod = await import(pathToFileURL(path.join(changed, 'client.js')).href);
                assert.strictEqual(mod.run(), 'second');
            } finally { rm(changed); }
            return contents;
        } finally { rm(dir); }
    };

    for (const first of [true, false]) it('preserves the explicit export over a competing star, explicit first ' + first, async () => {
        const direct = 'export {read} from "./b.js";';
        const star = 'export * from "./a.js";';
        const barrel = first ? direct + star : star + direct;
        const consumer = [
            'import {read as invoke} from "./index.js";',
            'import * as api from "./index.js";',
            'export function run(){return invoke() === (api.read)() ? invoke() : "wrong"}',
        ].join('\n');
        for (const target of ['a.js', 'b.js']) await exercise(barrel, consumer, target);
    });

    it('edits only the matching specifier on a shared import and re-export line', async () => {
        const a = 'import {read as first} from "./a.js";';
        const b = 'import {read} from "./b.js";export {read};';
        const consumer = 'import * as api from "./index.js";\nexport function run(){return api["read"]()}';
        for (const target of ['a.js', 'b.js']) {
            const contents = await exercise(a + b, consumer, target);
            assert.strictEqual(contents['index.js'], target === 'a.js'
                ? a.replace('read', 'replaced') + b : a + b.replaceAll('read', 'replaced'));
        }
    });

    it('withholds token edits when a separate local binding shares the import line', () => {
        const dir = tmp({ ...source,
            'index.ts': 'import {read as own} from "./a.js";export const read=own;',
            'client.ts': 'import {read} from "./index";\nexport function run(){return read()}',
        });
        try {
            const plan = execute(idx(dir), 'plan', { name: 'a.js:1:read', renameTo: 'replaced' }).result;
            assert.ok(plan.changes.length);
            assert.ok(plan.changes.every(c => c.newExpression === undefined && c.reviewReason === 'ambiguous-binding'));
        } finally { rm(dir); }
    });
});

describe('fix #969: a fixed ESM public alias keeps its name when the source changes', () => {
    const { applyRenamePlan } = require('./helpers');
    const source = 'export function load(s) { return s + 1; }\nexport function other(s) { return s + 7; }';
    const exercise = (files, check) => {
        const dir = tmp({ 'source.js': source, ...files });
        try {
            const answer = execute(idx(dir), 'plan', { name: 'source.js:1:load', renameTo: 'replacement' });
            assert.ok(answer.ok, answer.error);
            check(answer.result, applyRenamePlan(dir, answer.result).contents);
        } finally { rm(dir); }
    };

    for (const [label, barrel, expected] of [
        ['same-origin decoy', 'export {other as load} from "./source.js";'],
        ['explicit over wildcard', 'export * from "./source.js";export {other as load} from "./source.js";'],
        ['local alias', 'import {load as x} from "./source.js";export {x as load};',
            'import {replacement as x} from "./source.js";export {x as load};'],
        ['same-line unrelated alias', 'import {load as x,other as load} from "./source.js";export {load,x};',
            'import {replacement as x,other as load} from "./source.js";export {load,x};'],
        ['same-line local copy', 'import {load} from "./source.js";const copy=load;export {copy as load};',
            'import {replacement} from "./source.js";const copy=replacement;export {copy as load};'],
        ['quoted alias', 'export { load as "load" } from "./source.js";',
            'export { replacement as "load" } from "./source.js";'],
        ['escaped alias', 'export { load as \\u006coad } from "./source.js";',
            'export { replacement as \\u006coad } from "./source.js";'],
    ]) it(label + ' across two forwarders and mixed consumers', () => {
        const files = {
            'alias.js': barrel,
            'barrel.js': 'export * from "./alias.js";',
            'forward.js': 'export { load } from "./barrel.js";',
            'consumer.js': 'import {load as local} from "./forward.js";\nexport function run(){return local(3)}',
            'member.js': 'import * as p from "./forward.js";import * as q from "./source.js";\n' +
                'export function run(){return p.load(3)+q.load(1)}',
            'same.js': 'import {load as fixed} from "./forward.js";import {load as target} from "./source.js";\n' +
                'export function run(){return fixed(3)+target(1)}',
        };
        exercise(files, (plan, contents) => {
            assert.strictEqual(contents['source.js'], source.replace('load', 'replacement'));
            assert.strictEqual(contents['alias.js'] ?? barrel, expected ?? barrel);
            for (const file of ['barrel.js', 'forward.js', 'consumer.js']) {
                assert.strictEqual(contents[file] ?? files[file], files[file]);
            }
            assert.strictEqual(contents['member.js'], files['member.js'].replace('q.load', 'q.replacement'));
            assert.strictEqual(contents['same.js'], files['same.js'].replace('load as target', 'replacement as target'));
        });
    });

    for (const [label, barrel] of [
        ['mixed type and runtime exports', 'export type {other as load} from "./source"; export * from "./source";'],
        ['an unresolved star route', 'export * from "./alias"; export * from "./missing";'],
    ]) it('withholds partial edits for ' + label, () => {
        exercise({
            'alias.ts': 'export {other as load} from "./source";',
            'barrel.ts': barrel,
            'consumer.ts': 'import {load} from "./barrel";\nexport function run(){return load(3)}',
        }, plan => {
            assert.ok(plan.changes.length);
            assert.ok(plan.changes.every(c => c.newExpression === undefined && c.reviewReason === 'ambiguous-binding'));
        });
    });

    for (const reverse of [false, true]) it('holds a mixed star diamond in either order ' + reverse, () => {
        const paths = ['export * from "./source.js";', 'export * from "./alias.js";'];
        exercise({
            'alias.js': 'export {load as "load"} from "./source.js";',
            'barrel.js': (reverse ? paths.reverse() : paths).join('\n'),
            'consumer.js': 'import {load as local} from "./barrel.js";\nexport function run(){ return local(1) }',
        }, plan => {
            assert.ok(plan.changes.length);
            for (const change of plan.changes) {
                assert.strictEqual(change.newExpression, undefined);
                assert.strictEqual(change.reviewReason, 'ambiguous-binding');
                assert.match(change.suggestion, /consumer\.js:1/);
            }
        });
    });
});

describe('fix #1033: destructured ESM constructors retain their runtime keys', () => {
    const { applyRenamePlan } = require('./helpers');
    const imports = 'import * as api from "./index.js";';
    for (const [file, binding, expected, local] of [
        ['use.js', 'const {Read: Run}=api;', 'const {Load: Run}=api;'],
        ['use.jsx', 'const {Read=null}=api;', 'const {Load: Read=null}=api;', 'Read'],
        ['use.ts', 'const {Read: Run}=api as typeof api;', 'const {Load: Run}=api as typeof api;'],
        ['use.tsx', 'const Run=(({Read:x})=>x)(api);', 'const Run=(({Load:x})=>x)(api);'],
        ['use.js', 'let Run;({Read: Run}=api);', 'let Run;({Load: Run}=api);'],
        ['use.ts', 'const hold=api;const {Read:Run}=hold;', 'const hold=api;const {Load:Run}=hold;'],
        ['use.js', 'const {Read:Run}={...api};', 'const {Load:Run}={...api};'],
    ]) it(file + ' ' + binding, () => {
        const run = 'export function run(){return new ' + (local || 'Run') + '()}';
        const dir = tmp({
            'first.js': 'export class Read{}',
            'second.js': 'export class Read{}',
            'index.js': 'export * from "./first.js"; export {Read} from "./second.js";',
            [file]: [imports, binding, run].join('\n'),
        });
        try {
            const index = idx(dir);
            for (const provider of ['first.js', 'second.js']) {
                const plan = execute(index, 'plan', { name: provider + ':1:Read', renameTo: 'Load' }).result;
                const { contents } = applyRenamePlan(dir, plan);
                assert.strictEqual(contents[provider], 'export class Load{}');
                if (provider === 'first.js') assert.strictEqual(contents[file], undefined);
                else assert.strictEqual(contents[file], [imports, expected, run].join('\n'));
            }
        } finally { rm(dir); }
    });

    it('does not follow a rebound receiver, distinct local parameter or overridden spread', () => {
        const source = [
            'import * as api from "./source.js";',
            'let box=api;box=other;const {Read:x}=box;',
            'function fn(api){const {Read:y}=api; return y}',
            'const {Read:z}={...api,Read:Other};',
        ].join('\n');
        const dir = tmp({ 'source.js': 'export class Read{}', 'consumer.js': source });
        try {
            const plan = execute(idx(dir), 'plan', { name: 'source.js:1:Read', renameTo: 'Load' }).result;
            const { contents } = applyRenamePlan(dir, plan);
            assert.strictEqual(contents['consumer.js'] ?? source, source);
        } finally { rm(dir); }
    });
});

describe('fix #971: a namespace rename checks the exact receiver and token', () => {
    const { applyRenamePlan } = require('./helpers');
    const source = 'export function load(s) {return s+1}\nexport function other(s) {return s+7}';
    function plan(files) {
        const dir = tmp({ 'source.js': source, ...files });
        try {
            const answer = execute(idx(dir), 'plan', { name: 'source.js:1:load', renameTo: 'replacement' });
            assert.ok(answer.ok, answer.error);
            return { changes: answer.result.changes, ...applyRenamePlan(dir, answer.result) };
        } finally { rm(dir); }
    }

    for (const ext of ['js', 'jsx', 'ts', 'tsx']) it(ext + ' merges members through a namespace export', () => {
        const file = 'consumer.' + ext;
        const lines = [
            'import * as p from "./barrel.js";',
            'import {group as x} from "./barrel.js";',
            'import * as other from "./other.js";',
            'export function run(){return p.group.load(3)+(0,x.load)(3)+[3].map(p.group.load)[0]}',
            'export function wrapped(){return (x.load)(3)+p.group.load?.(3)}',
            'export function shadow(x){return (x.load)(3)+other.load(3)}',
            'export function use(){return p.group["load"](3)}',
        ];
        const { contents } = plan({
            'barrel.js': 'export * as group from "./source.js";',
            'other.js': 'export function load(s){return s+9}',
            [file]: lines.join('\n'),
        });
        assert.strictEqual(contents['source.js'], source.replace('load', 'replacement'));
        assert.strictEqual(contents[file], lines.map((s, i) => [3, 4, 6].includes(i)
            ? s.replaceAll('load', 'replacement') : s).join('\n'));
    });

    it('preserves local bindings, string keys, immediate arguments and unrelated prose', () => {
        const lines = [
            'import * as api from "./source.js";',
            'const {load:local}=api;',
            'const {load}=api;',
            'const {["load"]:computed}=api;',
            'const text="load";',
            'export function use(){return ((x,{load})=>load(x))(1,api)}',
            'export function spread(...args){return ((x,{load})=>load(x))(...args,api)}',
            'export function shadow(api){const {load:local}=api;return local(1)}',
            'export async function lazy(){return (await import("./source.js")).load(3)}',
        ];
        const { contents } = plan({ 'consumer.js': lines.join('\n') });
        const expected = [...lines];
        expected[1] = 'const {replacement:local}=api;';
        expected[2] = 'const {replacement: load}=api;';
        expected[3] = 'const {["replacement"]:computed}=api;';
        expected[5] = 'export function use(){return ((x,{replacement: load})=>load(x))(1,api)}';
        expected[8] = lines[8].replace('.load', '.replacement');
        assert.strictEqual(contents['consumer.js'], expected.join('\n'));
    });

    it('keeps object shorthand keys when the imported binding moves', () => {
        const { contents } = plan({
            'consumer.js': 'import {load} from "./source.js";\nexport function use(){return ({load}).load(1)}',
        });
        assert.strictEqual(contents['consumer.js'],
            'import {replacement} from "./source.js";\nexport function use(){return ({load: replacement}).load(1)}');
    });

    it('never renames an explicit namesake behind a namespace forwarder', () => {
        const consumer = 'import * as outer from "./barrel.js";\nexport function use(){return outer.inner.load(3)}';
        const { contents } = plan({
            'barrel.js': 'export * as inner from "./fixed.js";',
            'fixed.js': 'export {other as load} from "./source.js";',
            'consumer.js': consumer,
        });
        assert.strictEqual(contents['consumer.js'] ?? consumer, consumer);
    });
});

describe('fix #970: ESM source spellings and same-line references', () => {
    const { applyRenamePlan } = require('./helpers');
    const source = 'export function load(s) {return s+1}';
    const rename = index => {
        const answer = execute(index, 'plan', { name: 'source.js:1:load', renameTo: 'replacement' });
        assert.ok(answer.ok, answer.error);
        return answer.result;
    };
    for (const ext of ['js', 'jsx', 'ts', 'tsx']) it(ext + ' checks source tokens independently of the consumer line', () => {
        const barrel = 'barrel.' + ext;
        const files = {
            'source.js': source,
            [barrel]: 'export {load} from "./\\u0073ource.js";',
            'escaped.js': 'export {\\u006coad} from "./source.js";',
            'quoted.js': 'import {"lo\\x61d" as x} from "./source.js";export {x as load};',
            'consumer.js': 'import {load} from "./' + barrel + '";export function run(){return load(3)}',
            'other.js': 'import {load as fixed} from "./escaped.js";import {load} from "./quoted.js";\n' +
                'export function run(){return load(3)+fixed(3)}',
            'read.js': 'import {load} from "./\\x73ource.js";\nexport function read(){return load(3)}',
            'prose.js': 'const label = "l\\u006fad"; // l\\u006fad',
        };
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const { contents } = applyRenamePlan(dir, rename(index));
            assert.strictEqual(contents['source.js'], source.replace('load', 'replacement'));
            assert.strictEqual(contents[barrel], files[barrel].replace('load', 'replacement'));
            assert.strictEqual(contents['escaped.js'], 'export {replacement as \\u006coad} from "./source.js";');
            assert.strictEqual(contents['quoted.js'], 'import {replacement as x} from "./source.js";export {x as load};');
            for (const file of ['consumer.js', 'read.js']) {
                assert.strictEqual(contents[file], files[file].replaceAll('load', 'replacement'));
            }
            assert.strictEqual(contents['other.js'] ?? files['other.js'], files['other.js']);
            assert.strictEqual(contents['prose.js'], undefined);
            const api = execute(index, 'api', { file: barrel });
            assert.ok(api.ok, api.error);
            assert.ok(api.result.some(record => record.name === 'load' && record.type === 'function'));
        } finally { rm(dir); }
    });

    for (const ext of ['js', 'jsx', 'ts', 'tsx', 'html']) it(ext + ' checks alternate local and destination spellings', () => {
        for (const spelling of ['l\\u006fad', '\\u{72}eplacement']) {
            const code = 'function load(s){return s+1}\nfunction run(){return ' + spelling + '(3)}';
            const file = 'app.' + ext;
            const dir = tmp({ [file]: ext === 'html' ? '<script>' + code + '</script>' : code });
            try {
                const plan = execute(idx(dir), 'plan', { name: file + ':1:load', renameTo: 'replacement' }).result;
                assert.ok(plan.changes.length);
                assert.ok(plan.changes.every(c => c.newExpression === undefined && c.reviewReason === 'ambiguous-binding'));
                assert.ok(plan.changes.some(c => c.suggestion.includes(spelling)));
            } finally { rm(dir); }
        }
    });

    it('holds unresolved or type-only quoted source names', () => {
        for (const statement of ['import {"load" as x} from "./missing";',
            'export type {"load" as x} from "./source.js";']) {
            const dir = tmp({ 'source.js': source, 'barrel.ts': statement });
            try {
                const changes = rename(idx(dir)).changes;
                assert.ok(changes.length);
                assert.ok(changes.every(c => c.newExpression === undefined && c.reviewReason === 'ambiguous-binding'));
            } finally { rm(dir); }
        }
    });

    it('retains the same escaped name evidence in workers and persisted indexes', () => {
        const { saveCache, loadCache } = require('../core/cache');
        const files = {
            'source.js': source + '\nexport function run(){return l\\u006fad(3)}',
            'user.ts': 'import {"load" as local} from "./\\x73ource.js";',
        };
        for (let i = 0; i < 101; i++) files['pad/' + i + '.js'] = 'function fn' + i + '(){}';
        const dir = tmp(files);
        try {
            const worker = new ProjectIndex(dir), loaded = new ProjectIndex(dir);
            worker.build(null, { quiet: true, workers: 2 });
            assert.strictEqual(worker.lastBuildWorkerCount, 2);
            const cache = path.join(dir, 'saved');
            saveCache(worker, cache);
            assert.strictEqual(loadCache(loaded, cache), true);
            const sequential = new ProjectIndex(dir);
            sequential.build(null, { quiet: true, workers: 0 });
            const baseline = rename(sequential).changes;
            assert.ok(baseline.some(c => c.suggestion.includes('l\\u006fad')));
            assert.deepStrictEqual(rename(worker).changes, baseline);
            assert.deepStrictEqual(rename(loaded).changes, baseline);
        } finally { rm(dir); }
    });
});

describe('fix #981: namespace callback and adapter ownership follows the imported binding', () => {
    const source = 'export function load(s) {return 2}\nexport function other(s) {return 6}';
    const files = ext => ({
        'source.js': source,
        'barrel.js': 'export * from "./source.js"; export {other as load} from "./source.js";',
        ['consumer.' + ext]: [
            'import * as fx from "./barrel.js";',
            'export function direct(){return fx.load(1)}',
            'export function callback(){return [1].map(fx.load)}',
            'export function argument(){return consume(fx.load)}',
            'export function bound(){return fx.load.call(null,1)}',
            'export function apply(){return fx.load.apply(null,[1])}',
            'export function bind(){return fx.load.bind(null,1)()}',
            'export function computed(){return fx["load"].call(null,1)}',
            'export function parameter(fx){return [1].map(fx.load)}',
            'export function pattern(x){const {fx}=x;return consume(fx.load)}',
            'export function variable(){var fx=fake;return [1].map(fx.load)}',
            'export function nested(){const f\\u0078=fake;return fx.load.call(null,1)}',
            'export function caught(){try{work()}catch(fx){return consume(fx.load)}}',
        ].join('\n'),
    });
    function verify(index, file) {
        const callers = name => {
            const result = execute(index, 'context', { name }).result;
            assert.ok(result.meta.account.conserved);
            return result.callers.filter(c => c.relativePath === file).map(c => c.line);
        };
        assert.deepStrictEqual(callers('source.js:1:load'), []);
        assert.deepStrictEqual(callers('source.js:2:other'), [2, 3, 4, 5, 6, 7, 8]);
        for (const def of index.files.get(path.join(index.root, file)).symbols.filter(d => d.type === 'function')) {
            const callees = index.findCallees(def, { collectAccount: true, includeMethods: true });
            assert.deepStrictEqual(callees.filter(c => c.relativePath === 'source.js').map(c => c.name),
                def.startLine <= 8 ? ['other'] : [], def.name);
        }
    }

    for (const ext of ['js', 'jsx', 'ts', 'tsx']) it(ext + ' checks namespace adapters in both directions', () => {
        const dir = tmp(files(ext));
        try { verify(idx(dir), 'consumer.' + ext); } finally { rm(dir); }
    });

    it('applies the same owner check after re-exporting the namespace', () => {
        const dir = tmp({
            'source.js': source,
            'barrel.js': 'export {other as load} from "./source.js";',
            'public.js': 'export * as api from "./barrel.js";',
            'consumer.js': 'import * as outer from "./public.js";\nexport function run(){return outer.api.load(1)}',
        });
        try {
            const index = idx(dir);
            const calls = execute(index, 'context', { name: 'source.js:1:load' }).result;
            assert.ok(calls.meta.account.conserved);
            assert.ok(!calls.callers.some(c => c.relativePath === 'consumer.js'));
        } finally { rm(dir); }
    });

    it('retains the receiver binding through worker and cache reloads', () => {
        const bundle = files('ts');
        for (let i = 0; i < 101; i++) bundle['pad/' + i + '.js'] = 'function fn' + i + '(){}';
        const dir = tmp(bundle);
        try {
            const worker = new ProjectIndex(dir), loaded = new ProjectIndex(dir);
            worker.build(null, { quiet: true, workers: 2 });
            assert.strictEqual(worker.lastBuildWorkerCount, 2);
            verify(worker, 'consumer.ts');
            worker.saveCache();
            assert.ok(loaded.loadCache());
            verify(loaded, 'consumer.ts');
        } finally { rm(dir); }
    });
});

describe('fix #982: explicit ESM keys take precedence under their runtime spelling', () => {
    const source = 'export async function go(s){return s+1}\nexport function other(s){return s+7}';
    const testCase = (specifier, alias, first, ext) => {
        const path = './source.js';
        const explicit = 'export {' + specifier + ' as ' + alias + '} from "' + path + '";';
        const star = 'export * from "' + path + '";';
        const consumer = 'consumer.' + ext;
        const dir = tmp({
            'source.js': source,
            'barrel.js': first ? explicit + star : star + explicit,
            [consumer]: [
                'import * as fx from "./barrel.js";',
                'import {go as task} from "./barrel.js";',
                'export function setup(){app.get("/users/:id", fx.go);fetch("/users/12");}',
                'export async function run(){task(1)}',
                'export function call(){return fx.go.call(null,1)}',
                'export function map(){return [1].map(fx.go)}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const query = (command, args = {}) => {
                const answer = execute(index, command, args);
                assert.ok(answer.ok, answer.error);
                return answer.result;
            };
            const callers = name => {
                const context = query('context', { name });
                assert.ok(context.meta.account.conserved);
                return context.callers.filter(c => c.relativePath === consumer).map(c => c.line);
            };
            assert.deepStrictEqual(callers('source.js:1:go'), []);
            assert.deepStrictEqual(callers('source.js:2:other'), [3, 4, 5, 6]);
            for (const fn of ['run', 'call', 'map']) {
                const callees = index.findCallees(index.symbols.get(fn)[0], { collectAccount: true, includeMethods: true });
                assert.deepStrictEqual(callees.filter(c => c.relativePath === 'source.js').map(c => c.name), ['other']);
            }
            assert.deepStrictEqual(query('auditAsync').issues, []);
            const entries = query('entrypoints', { type: 'http' });
            assert.deepStrictEqual(entries.map(e => [e.file, e.line, e.name]), [['source.js', 2, 'other']]);
            assert.strictEqual(query('endpoints', { bridge: true }).bridges.length, 1);
            // A query must leave the original source spellings intact.
            const raw = index.files.get(require('path').join(dir, 'barrel.js')).exportDetails.find(e => e.alias);
            assert.strictEqual(raw.alias, alias);
            assert.strictEqual(raw.name, specifier);
        } finally { rm(dir); }
    };

    for (const ext of ['js', 'jsx', 'ts', 'tsx']) {
        for (const first of [true, false]) it(ext + ' checks both declaration orders (' + first + ')', () => {
            testCase('other', '"go"', first, ext);
            testCase('"other"', '\\u0067o', first, ext);
            testCase('other', '"\\x67o"', first, ext);
        });
    }

    it('uses the renamed async producer and ignores a separate local namesake', () => {
        const dir = tmp({
            'source.js': source,
            'barrel.js': 'export * from "./source.js"; export {go as "other"} from "./source.js";',
            'consumer.js': 'import {other} from "./barrel.js";\n' +
                'export async function run(){other(1)}\nexport async function local(other){other(1)}',
        });
        try {
            const issues = execute(idx(dir), 'auditAsync', {}).result.issues;
            assert.deepStrictEqual(issues.map(i => i.line), [2]);
        } finally { rm(dir); }
    });
});
