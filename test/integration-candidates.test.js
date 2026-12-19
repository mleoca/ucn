'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { idx, tmp, rm } = require('./helpers');
const { execute } = require('../core/execute');
const { formatPublicText, formatPublicJson } = require('../core/output/public');

describe('fix #574: compact integration candidates', () => {
    it('shares only adjacent identical routes and preserves every launch, status and import path', () => {
        const launch = {
            file: 'test/a.js', line: 12, pathLine: 10, entry: 'cli.js', launcher: 'spawn',
            importPath: ['cli.js', 'lib.js'], scope: 'test', test: 'example', testLine: 11,
        };
        const rows = [
            launch,
            { ...launch, line: 13, test: 'other', skipped: true, cwdLine: 4, conditionalCommand: true },
            { ...launch, line: 14, importPath: ['cli.js', 'via.js', 'lib.js'], conditionalTest: true },
            { ...launch, line: 15 },
            { ...launch, file: 'test/b.js', line: 2, scope: 'test-file' },
        ];
        const result = Object.assign([], { integrationCandidates: rows });
        for (const surface of ['cli', 'mcp']) {
            const compact = formatPublicText('tests', result, { name: 'work' }, { surface });
            assert.match(compact, /test\/a\.js .*spawn → cli\.js \(2 candidates\)/);
            assert.match(compact, /L12 \(entry path L10\) .*test "example" at L11/);
            assert.match(compact, /L13 .*working directory L4.*test "other".*skipped test, one command alternative/);
            assert.match(compact, /test\/a\.js:14 .*conditional test.*\n .*cli\.js → via\.js → lib\.js/);
            assert.match(compact, /test\/a\.js:15 /);
            assert.match(compact, /test\/b\.js:2 .*individual scenario unknown/);
            const full = formatPublicText('tests', result, { name: 'work', all: true }, { surface });
            assert.equal((compact.match(/import path:/g) || []).length, 4);
            assert.equal((full.match(/import path:/g) || []).length, 5);
            assert.match(full, /test\/a\.js:13 /);
        }
        assert.deepEqual(JSON.parse(formatPublicJson('tests', result)).meta.integrationCandidates, rows);
    });
});

describe('fix #532: reuse launch sites across test queries', () => {
    it('reuses syntax across targets and invalidates it when a launcher changes', () => {
        const script = file => `
const {fork} = require('node:child_process');
const path = require('node:path');
fork(path.join(__dirname, '../${file}.js'));`;
        const dir = tmp({
            'package.json': '{}',
            'a.js': 'export function firstTarget() {}',
            'b.js': 'export function secondTarget() {}',
            'tests/worker.js': script('a'),
        });
        try {
            const index = idx(dir);
            const query = name => {
                const result = execute(index, 'tests', { name });
                assert.ok(result.ok, result.error);
                return (result.result.integrationCandidates || []).map(row => row.entry);
            };
            assert.deepEqual(query('firstTarget'), ['a.js']);
            index._clearParsedTreeCache();
            assert.deepEqual(query('secondTarget'), []);
            const worker = path.join(index.root, 'tests/worker.js');
            assert.ok(!index._parsedTreeKeys.has(worker), 'unrelated targets should not reparse the launcher');
            fs.writeFileSync(worker, script('b'));
            index.build(null, { quiet: true, forceRebuild: true });
            assert.deepEqual(query('firstTarget'), []);
            assert.deepEqual(query('secondTarget'), ['b.js']);
        } finally { rm(dir); }
    });
});

describe('fix #519: tests that launch entry scripts', () => {
    it('reports the launch, its path and the file import chain apart from selected tests', () => {
        const dir = tmp({
            'package.json': '{"type":"module"}',
            'lib.mjs': 'export function act() {}',
            'entry.mjs': "import {act} from './lib.mjs'; export function start() { act(); }",
            'tests/worker.mjs': `
import { spawn as startChild } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
const script = fileURLToPath(new URL('../entry.mjs', import.meta.url));
function launch(wrapper) {
    const command = wrapper ? ['wrapper', script] : [process.execPath, script];
    return startChild(command[0], command.slice(1));
}
test('does work', () => launch(false));`,
            'tests/scenario.mjs': `
import * as cp from 'node:child_process';
cp.spawn(process.execPath, ['entry.mjs'], {
    cwd: new URL('../', import.meta.url)
});`,
            'tests/focused.test.cjs': `
const {fork: launch} = require('node:child_process');
const path = require('node:path');
const {test} = require('node:test');
test('launches worker', () => launch(path.join(__dirname, '../entry.mjs')));`,
        });
        try {
            const index = idx(dir);
            for (const depth of [0, 3]) {
                const p = { name: 'lib.mjs:1:act', depth };
                const execution = execute(index, 'tests', p);
                assert.equal(execution.ok, true, execution.error);
                const json = JSON.parse(formatPublicJson('tests', execution.result, p, execution));
                const text = formatPublicText('tests', execution.result, p, execution);
                const candidates = depth ? json.data.integrationCandidates : json.meta.integrationCandidates;
                assert.deepEqual(candidates.map(row => row.file), [
                    'tests/focused.test.cjs', 'tests/scenario.mjs', 'tests/worker.mjs',
                ]);
                assert.ok(candidates.every(row => row.entry === 'entry.mjs' && !row.selector && !row.run));
                assert.deepEqual(candidates[0].importPath, ['entry.mjs', 'lib.mjs']);
                assert.equal(candidates[0].test, 'launches worker');
                assert.equal(candidates[0].scope, 'test');
                assert.equal(candidates[1].scope, 'test-path-script');
                assert.equal(candidates[1].cwdLine, 3);
                assert.equal(candidates[2].scope, 'test-file');
                assert.equal(candidates[2].runner, 'node-test');
                assert.equal(candidates[2].line, 7);
                assert.equal(candidates[2].pathLine, 4);
                assert.equal(candidates[2].conditionalCommand, true);
                assert.match(text, /INTEGRATION CANDIDATES/);
                assert.match(text, /tests\/worker\.mjs:7/);
                assert.match(text, /entry path L4/);
                if (depth) {
                    assert.equal(json.data.summary.totalTests, 0);
                    assert.deepEqual(json.data.commands, []);
                } else assert.deepEqual(json.data, []);
            }
            const excluded = execute(index, 'tests', { name: 'act', exclude: ['scenario'] });
            assert.ok(!excluded.result.integrationCandidates.some(row => row.file.includes('scenario')));
            const narrow = execute(index, 'tests', { name: 'act', callsOnly: true });
            assert.equal(narrow.result.integrationCandidates, undefined);
        } finally { rm(dir); }
    });

    it('requires a bound launcher, a Node entry argument and a resolved base directory', () => {
        const dir = tmp({
            'entry.mjs': 'export function start() {}',
            'other.mjs': 'export function unrelated() {}',
            'tests/evidence.mjs': `
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
const file = fileURLToPath(new URL('../entry.mjs', import.meta.url));
const other = fileURLToPath(new URL('../other.mjs', import.meta.url));
test('options and operands', () => {
    spawn(process.execPath, [other, file]);
    spawn(process.execPath, ['-e', file]);
    spawn(process.execPath, ['entry.mjs']);
    spawn(process.execPath, [file], {shell: true});
    spawn(process.execPath, [file], {...opts});
    spawn(process.execPath, [new URL('../entry.mjs', import.meta.url)]);
    spawn('wrapper', [file]);
    const command = [process.execPath, file];
    command.shift();
    spawn(command[0], command.slice(1));
});
function shadowed(spawn) { spawn(process.execPath, [file]); }
function otherRuntime(process) { spawn(process.execPath, [file]); }
function otherPath(URL) { spawn(process.execPath, [fileURLToPath(new URL('../entry.mjs', import.meta.url))]); }`,
            'tests/replaced.test.mjs': `
import cp from 'node:child_process';
import {fileURLToPath} from 'node:url';
const file = fileURLToPath(new URL('../entry.mjs', import.meta.url));
cp.spawn = () => 'fake';
cp.spawn(process.execPath, [file]);`,
            'tests/rewritten-runtime.mjs': `
import {fork, spawn} from 'node:child_process';
import url from 'node:url';
const file = new URL('../entry.mjs', import.meta.url);
url.fileURLToPath = () => '/somewhere/else';
fork(url.fileURLToPath(file));
process.execPath = '/another/interpreter';
spawn(process.execPath, ['entry.mjs'], {cwd: new URL('../', import.meta.url)});`,
        });
        try {
            const index = idx(dir);
            const response = execute(index, 'tests', { name: 'start', depth: 3 });
            assert.equal(response.ok, true, response.error);
            assert.equal(response.result.integrationCandidates, undefined);
        } finally { rm(dir); }
    });
});
