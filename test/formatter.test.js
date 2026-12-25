/**
 * UCN Formatter Tests
 *
 * Output formatting tests — existing extractions + new coverage for untested formatters.
 * Extracted from parser.test.js with new tests added.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const { parse } = require('../core/parser');
const { ProjectIndex } = require('../core/project');
const output = require('../core/output');
const { tmp, rm, idx, FIXTURES_PATH, PROJECT_DIR, CLI_PATH } = require('./helpers');

describe('fix #1045 and #1046: rename and signature previews disclose the full review workload', () => {
    const { execute } = require('../core/execute');
    const { applyOutputBudget } = require('../core/output-budget');

    for (const [operation, expected] of [
        [{ renameTo: 'send' }, 'RENAME: 1 proposed edit | REVIEW REQUIRED: 36 unverified calls, 1 text dependency'],
        [{ addParam: 'code' }, 'ADD PARAMETER: 1 unflagged edit | REVIEW REQUIRED: 36 unverified calls, 1 flagged change'],
        [{ removeParam: 'value' }, 'REMOVE PARAMETER: 0 unflagged edits | REVIEW REQUIRED: 36 unverified calls, 1 flagged change'],
    ]) {
        it(`${Object.keys(operation)[0]} keeps every uncertain location separate from edits and text`, () => {
            const dir = tmp({
                'api.js': 'export class Catalog { publish(value) {} }' +
                    (operation.renameTo ? '\n// publish' : operation.addParam ? '\nconst books = new Catalog();\nbooks.publish(3);' : ''),
                'use.js': ['function run(catalog) {',
                    ...Array.from({ length: 36 }, () => '  catalog.publish(1);'), '}'].join('\n'),
            });
            try {
                const params = { name: 'api.js:1:publish', ...operation };
                const { result } = execute(idx(dir), 'plan', params);
                const json = JSON.parse(output.formatPlanJson(result)).data;
                assert.strictEqual(json.changes.length, operation.addParam ? 2 : 1);
                assert.strictEqual(json.totalChanges, json.changes.length);
                assert.strictEqual(json.changes.filter(change => change.needsReview).length, operation.renameTo ? 0 : 1);
                assert.strictEqual(json.unverifiedSites.length, 36);
                assert.strictEqual(json.reviewItems.length, operation.renameTo ? 1 : 0);
                for (const surface of ['cli', 'mcp']) {
                    const full = output.formatPublicText('plan', result, params, { surface });
                    assert.ok(full.indexOf(expected) >= 0 && full.indexOf(expected) < full.indexOf('SIGNATURE CHANGE'));
                    assert.match(full, /Files to inspect: 2/);
                    assert.doesNotMatch(full, /CHANGES NEEDED|more unverified|manual review items/);
                    assert.deepStrictEqual([...full.matchAll(/^  (use\.js:\d+): \[review required\]/gm)].map(m => m[1]),
                        json.unverifiedSites.map(site => `${site.file}:${site.line}`));
                    for (const maxChars of [300, 500, 1000, 1800]) {
                        const { text } = applyOutputBudget(full, { command: 'plan', surface, maxChars });
                        assert.ok(text.length <= maxChars);
                        assert.ok(text.includes(expected), text);
                        assert.match(text, /TRUNCATED/);
                        assert.doesNotMatch(text, /--all|all=true/);
                        for (const line of text.split('\n').filter(line => line.includes('use.js:'))) {
                            assert.ok(full.split('\n').includes(line), line);
                        }
                    }
                }
            } finally { rm(dir); }
        });
    }

    it('separates withheld changes and preserves external and module attribution in text', () => {
        const plan = {
            operation: 'rename', found: true, file: 'lib.py', startLine: 1,
            before: { signature: 'load()' }, after: { signature: 'fetch()' },
            changes: [{ file: 'lib.py', line: 1, needsReview: true, expression: 'def load():', suggestion: 'Check the binding.' }],
            unverifiedSites: [
                { file: 'other.py', line: 2, reason: 'alias-variants', externalContract: true },
                { file: 'other.py', line: 3, reason: 'single-owner', moduleAttribute: true },
            ],
        };
        const text = output.formatPlan(plan);
        assert.match(text, /RENAME: 0 unflagged edits \| REVIEW REQUIRED: 2 unverified calls, 1 flagged change/);
        assert.match(text, /other\.py:2: \[review required\] \[external contract\]/);
        assert.match(text, /other\.py:3: \[review required\] \[module attribute\]/);
        assert.match(output.formatPlan({ ...plan, contract: { blocked: true } }), /^RENAME: blocked/m);
    });
});

describe('fix #1047: pinned rename plans identify competing dispatch owners', () => {
    const { execute } = require('../core/execute');
    const { applyOutputBudget } = require('../core/output-budget');

    it('lists the replacement with its handle, separate from edits and same-spelled functions', () => {
        const dir = tmp({
            'api.js': 'export class Catalog { publish() {} }',
            'stub.js': 'function setup(item) {\n  item.publish = () => 6;\n}',
            'use.js': 'function run(item) { item.publish(); }',
            'helpers.js': 'function publish() {}\nclass Field { publish = 1; }',
        });
        try {
            const index = idx(dir);
            const params = { name: 'api.js:1:publish', renameTo: 'send' };
            const { result } = execute(index, 'plan', params);
            const json = JSON.parse(output.formatPlanJson(result)).data;
            assert.deepStrictEqual(json.changes.map(c => c.file), ['api.js']);
            assert.strictEqual(json.unverifiedSites.length, 1);
            assert.deepStrictEqual(json.ambiguityCandidates, {
                name: 'publish', totalDefinitions: 2, dispatchOwners: 2, truncated: false,
                items: [
                    { handle: 'api.js:1:publish', type: 'method', owner: 'Catalog', selected: true },
                    { handle: 'stub.js:2:publish', type: 'function', owner: 'item', memberAssignment: true, selected: false },
                ],
            });
            for (const surface of ['cli', 'mcp']) {
                const text = output.formatPublicText('plan', result, params, { surface });
                const headline = 'RENAME: 1 proposed edit | REVIEW REQUIRED: 1 unverified call, 1 other definition';
                assert.ok(text.includes(headline));
                assert.match(text, /stub\.js:2:publish — function on item \(member assignment\)/);
                assert.doesNotMatch(text, /helpers\.js|Use find/);
                assert.match(text, /Files to inspect: 3/);
                const cut = applyOutputBudget(text, { command: 'plan', surface, maxChars: 300 }).text;
                assert.ok(cut.includes(headline), cut);
            }
            const signature = execute(index, 'plan', { name: params.name, addParam: 'count' }).result;
            assert.ok(!signature.ambiguityCandidates);
        } finally { rm(dir); }
    });

    it('distinguishes callable fields from ordinary properties and ignores bare functions', () => {
        const dir = tmp({
            'api.ts': 'export class Catalog { publish() {} }',
            'others.ts': 'interface Other { publish: () => void }\ninterface Wrong { publish: number }\nfunction publish() {}',
            'use.ts': 'function run(item: any) { item.publish(); }',
        });
        try {
            const result = idx(dir).plan('publish', { file: 'api.ts', line: 1, renameTo: 'send' });
            assert.deepStrictEqual(result.ambiguityCandidates.items.map(c => c.handle),
                ['api.ts:1:publish', 'others.ts:1:publish']);
        } finally { rm(dir); }
    });

    it('fix #1048: a function pin names the competing owners and keeps review rows ahead of a large edit list', () => {
        const dir = tmp({
            'api.js': 'export function publish() {}\n' + 'publish();\n'.repeat(230),
            'other.js': 'function publish() {}\nclass A { publish() {} }\nclass B { publish() {} }',
            'use.js': 'function use(item) {\n' + '  item.publish();\n'.repeat(33) + '}',
        });
        try {
            const params = { name: 'api.js:1:publish', renameTo: 'send' };
            const { result } = execute(idx(dir), 'plan', params);
            const data = JSON.parse(output.formatPlanJson(result)).data;
            const group = data.ambiguityCandidates;
            assert.strictEqual(group.dispatchOwners, 2);
            assert.strictEqual(group.selectedIsDispatchOwner, false);
            assert.deepStrictEqual(group.items.map(row => row.handle),
                ['api.js:1:publish', 'other.js:2:publish', 'other.js:3:publish']);
            assert.ok(data.changes.every(row => row.file === 'api.js'));
            assert.strictEqual(data.unverifiedSites.length, 33);
            for (const surface of ['cli', 'mcp']) {
                const full = output.formatPublicText('plan', result, params, { surface });
                const { text } = applyOutputBudget(full, { command: 'plan', surface });
                assert.match(text, /TRUNCATED/);
                assert.match(text, /33 unverified calls, 2 other definitions/);
                assert.match(text, /selected target and competing method definitions \(3; 2 dispatch owners\)/);
                assert.deepStrictEqual([...text.matchAll(/^  (use\.js:\d+): \[review required\]/gm)].map(m => m[1]),
                    data.unverifiedSites.map(site => `${site.file}:${site.line}`));
                assert.match(text, /^ACCOUNT:/m);
                assert.match(text, /^CONTRACT:/m);
            }
        } finally { rm(dir); }
    });

    for (const ext of ['py', 'js', 'ts']) {
        it('fix #1053: shows a single competing method beside a free function in .' + ext, () => {
            const api = 'api.' + ext;
            const service = 'service.' + ext;
            const python = ext === 'py';
            const dir = tmp({
                [api]: python ? 'def send(value): return value' : 'export function send(value) { return value }',
                [service]: python
                    ? 'class Client:\n    def send(self, value): return value\ndef deliver(app): return app.client.send(1)'
                    : 'class Client { send(value) { return value } }\nfunction deliver(client) { client.send(1) }',
            });
            try {
                const index = idx(dir);
                const params = { name: api + ':1:send', renameTo: 'publish' };
                const method = service + ':' + (python ? 2 : 1) + ':send';
                const { result } = execute(index, 'plan', params);
                const { data } = JSON.parse(output.formatPlanJson(result));
                assert.deepStrictEqual(data.changes.map(c => c.file), [api]);
                assert.strictEqual(data.unverifiedSites.length, 1);
                const group = data.ambiguityCandidates;
                assert.strictEqual(group.dispatchOwners, 1);
                assert.strictEqual(group.selectedIsDispatchOwner, false);
                assert.deepStrictEqual(group.items.map(c => [c.handle, c.selected]), [[params.name, true], [method, false]]);
                for (const surface of ['cli', 'mcp']) {
                    const text = output.formatPublicText('plan', result, params, { surface });
                    assert.match(text, /1 unverified call, 1 other definition/);
                    assert.match(text, /\(2; 1 dispatch owner\)/);
                    assert.ok(text.includes(method + ' — method on Client'));
                    assert.doesNotMatch(text, /Use find/);
                }
                // Pinning the sole method leaves no competing method owner.
                const pinned = execute(index, 'plan', { ...params, name: method }).result;
                assert.ok(!pinned.ambiguityCandidates);
            } finally { rm(dir); }
        });
    }

    it('does not turn a collection of nested functions into dispatch owners', () => {
        const dir = tmp({ 'f.py': Array.from({ length: 13 }, (_, i) =>
            `def factory${i}():\n    def decorate(fn): return fn\n    return decorate\n`).join('\n') });
        try {
            const result = idx(dir).plan('decorate', { file: 'f.py', line: 2, renameTo: 'wrap' });
            assert.ok(result.found && !result.error);
            assert.ok(!result.ambiguityCandidates);
            assert.doesNotMatch(output.formatPlan(result), /competing definitions|other definitions/);
        } finally { rm(dir); }
    });

    it('counts unique handles and owners separately and retains all handles in JSON', () => {
        const dir = tmp({
            'api.js': 'export class Catalog { publish() {} }',
            'use.js': 'function go(item) { item.publish(); }',
            'both.js': 'function setup(a,b) {\n  a.publish = () => 1;\n  b.publish = () => 2;\n}',
            ...Object.fromEntries(Array.from({ length: 12 }, (_, i) =>
                [`owner${i}.js`, `class Class${i} { publish() {} }`])),
        });
        try {
            const result = idx(dir).plan('publish', { file: 'api.js', line: 1, renameTo: 'send' });
            const json = JSON.parse(output.formatPlanJson(result)).data;
            assert.strictEqual(json.ambiguityCandidates.items.length, 15);
            assert.strictEqual(json.ambiguityCandidates.dispatchOwners, 14);
            assert.deepStrictEqual(json.ambiguityCandidates.items.slice(0, 3).map(c => c.handle),
                ['api.js:1:publish', 'both.js:2:publish', 'both.js:3:publish']);
            const text = output.formatPlan(result);
            assert.match(text, /14 other definitions/);
            assert.match(text, /\(\+3 more — use find publish\)/);
            assert.match(text, /Files to inspect: 15/);
        } finally { rm(dir); }
    });
});

describe('fix #913: entrypoint locations identify the registration and definition separately', () => {
    it('never joins two line numbers or invents a symbol handle for an anonymous route', () => {
        const entries = [
            { type: 'http', framework: 'express', name: 'show', file: 'handlers.js', line: 2,
                evidence: ['GET route handler — registered at routes.js:14'] },
            { type: 'http', framework: 'express', name: '<anonymous>', file: 'routes.js', line: 17,
                evidence: ['POST /save — inline anonymous handler'] },
        ];
        assert.match(output.formatEntrypoints(entries), /registered at routes\.js:14 +:2\n/);
        const rows = JSON.parse(output.formatEntrypointsJson(entries)).data.entrypoints;
        assert.strictEqual(rows[0].handle, 'handlers.js:2:show');
        assert.ok(!('handle' in rows[1]));
        assert.strictEqual(rows[1].line, 17);
    });
});

describe('fix #571: receiver summaries yield to sites under a text limit', () => {
    it('keeps confirmed and unverified evidence as well as the trust lines', () => {
        const { execute } = require('../core/execute');
        const { applyOutputBudget } = require('../core/output-budget');
        const dir = tmp({
            'lib.js': 'export function target() {}',
            'use.js': [
                'import { target } from "./lib.js";',
                ...Array.from({ length: 25 }, () => 'target();'),
                ...Array.from({ length: 12 }, (_, i) =>
                    `someLongFactoryOrWrapperWithAnotherVeryLongName${i % 6}().target();`),
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            for (const command of ['show', 'impact']) {
                const params = { name: 'lib.js:1:target', ...(command === 'show' && { sections: ['callers'] }) };
                const { result } = execute(index, command, params);
                for (const surface of ['cli', 'mcp']) {
                    const full = output.formatPublicText(command, result, params, { surface });
                    assert.match(full, /by receiver spelling/);
                    const { text } = applyOutputBudget(full, { command, surface, maxChars: 900 });
                    assert.ok(text.length <= 900);
                    assert.match(text, /use\.js:2: target/);
                    assert.match(text, /use\.js:27: .*target.*method-ambiguous/);
                    assert.match(text, /^ACCOUNT: .*25 confirmed, 12 unverified/m);
                    assert.match(text, /^CONTRACT: text-complete/m);
                }
            }
        } finally { rm(dir); }
    });
});

describe('fix #504: usable test selectors and qualified empty audit results', () => {
    it('prints the selected test command as well as the broader file command', () => {
        const dir = tmp({
            'package.json': '{"type":"module"}',
            'lib.js': 'export function scale(value) { return value * 2; }',
            'test/scale.test.js': [
                "import { test } from 'node:test';",
                "import { scale } from '../lib.js';",
                "test('scales input', () => { scale(2); });",
                "test('unrelated', () => { });",
            ].join('\n'),
        });
        try {
            const result = idx(dir).tests('scale');
            const text = output.formatTests(result, 'scale');
            assert.match(text, /run: node --test test\/scale\.test\.js/);
            assert.match(text, /run test: node --test --test-name-pattern='\^scales input\$' test\/scale\.test\.js/);
            assert.doesNotMatch(text, /run test:.*unrelated/);
            const json = JSON.parse(output.formatTestsJson(result, 'scale'));
            assert.strictEqual(json.testFiles[0].units.length, 1);
        } finally { rm(dir); }
    });

    it('does not invent selectors for units whose runner cannot select them', () => {
        const result = [{ file: 'test/sample.cs', role: 'tests', matches: [],
            runWithheld: 'fixture arguments cannot be selected',
            units: [{ name: 'example', selector: null }] }];
        const text = output.formatTests(result, 'target');
        assert.match(text, /no command: fixture arguments cannot be selected/);
        assert.doesNotMatch(text, /run test:/);
    });

    it('retains the zero candidate result beside a coverage warning', () => {
        const result = [];
        result.coverage = { complete: false, claimsWithdrawn: true, reasons: { unreadable: 1 } };
        const text = output.formatDeadcode(result);
        assert.match(text, /^Dead code: 0 unused symbol\(s\)/);
        assert.match(text, /WARNING: dead-code claims withdrawn/);
    });

    it('keeps ignored-option notes with result counts and full sizes in tiny budgets', () => {
        const { applyOutputBudget } = require('../core/output-budget');
        const summary = 'Dead code: 100 unused symbol(s)';
        const note = 'Note: framework ignored (not applicable to deadcode).';
        const text = [summary, '', 'lib.js', '  unused()\n'.repeat(100), note].join('\n');
        for (const surface of ['cli', 'mcp']) {
            const trailingChars = surface === 'cli' ? 1 : 0;
            const result = applyOutputBudget(text, { command: 'deadcode', surface,
                maxChars: 120, trailingChars, peerText: text });
            assert.ok(result.text.length + trailingChars <= 120, result.text);
            const lines = result.text.split('\n');
            assert.ok(lines.includes(summary), result.text);
            assert.ok(lines.includes(note), result.text);
            assert.ok(lines.includes(`... OUTPUT TRUNCATED (${text.length}→120).`), result.text);
            assert.ok(lines.indexOf(summary) < lines.indexOf(note), result.text);
            assert.strictEqual(result.contractMetadataComplete, true);
        }
    });

    it('does not hide macro uncertainty when no deadcode candidate remains', () => {
        for (const metadata of [
            { macroPaste: { blind: { count: 1, fileCount: 1, files: ['bridge.c'] } } },
            { macroRulesBlind: { count: 1, fileCount: 1, files: ['bridge.rs'] } },
        ]) {
            const text = output.formatDeadcode(Object.assign([], metadata));
            assert.match(text, /^Dead code: 0 unused symbol\(s\)/);
            assert.match(text, /WARNING: .*unattributed/);
            assert.doesNotMatch(text, /^No dead code found\.$/);
        }
    });

    it('names each changed outgoing call that requires review', () => {
        const result = { base: 'HEAD', changed: [{
            name: 'run', file: 'app.ts', line: 2, verdict: 'review',
            reasons: ['outgoing-call-unverified'],
            outgoingReview: [{ file: 'app.ts', line: 4, column: 3,
                name: 'scale', reason: 'outgoing-target-unresolved' }],
        }] };
        assert.match(output.formatCheck(result, { all: true }), /app\.ts:4:4 {2}scale: outgoing-target-unresolved/);
    });

    it('fix #761: labels outgoing call totals for partial answers and keeps notes separate', () => {
        const { outgoingSiteTotals } = require('../core/output/check');
        const start = { file: 'a.ts', line: 4, column: 7, span: { start: 5, end: 9 } };
        const rows = [
            { ...start, role: 'note', reason: 'a' },
            { ...start, role: 'verdict', reason: 'b' },
            { ...start, role: 'verdict', reason: 'b' },
            { ...start, span: { start: 5, end: 15 }, role: 'note', reason: 'a' },
        ];
        const outgoingSites = outgoingSiteTotals(rows);
        assert.deepStrictEqual(outgoingSites, { verdict: 1, notes: 1, verdictReasons: [{ reason: 'b', calls: 1 }] });
        const result = { base: 'HEAD', changed: [], totalChanged: 2, outgoingSites };
        assert.match(output.formatCheck(result), /^Outgoing call sites · 1 for review · 1 note$/m);
        assert.match(output.formatCheck({ ...result, truncated: true }), /^Outgoing call sites in listed changes · 1 for review · 1 note$/m);
    });

    it('fix #506: unverified outgoing calls are one line per symbol, each call a row when all is asked for', () => {
        const rows = [
            { file: 'app.py', line: 4, column: 11, name: 'Box', reason: 'call-interface-unverified' },
            { file: 'app.py', line: 4, column: 11, name: '__init__', reason: 'call-interface-unverified' },
            { file: 'app.py', line: 5, column: 4, name: 'scale', reason: 'result-use-unverified' },
            { file: 'app.py', line: 6, column: 4, name: 'add', reason: 'argument-compatibility-unverified' },
            { file: 'app.py', line: 7, column: 4, name: 'add', reason: 'argument-compatibility-unverified' },
        ];
        const result = { base: 'HEAD', changed: [{
            name: 'run', file: 'app.py', line: 2, verdict: 'blocked', signatureMismatches: 1,
            reasons: ['outgoing-signature-mismatch'],
            mismatches: [{ file: 'app.py', line: 3, expression: 'add(1)', expected: '2 arg(s)', actual: 1, target: 'add' }],
            outgoingReview: rows,
        }] };
        const text = output.formatCheck(result, { allHint: 'use --all' });
        // Two rows of one construction are one call; reasons by count, then name.
        assert.match(text, /^ {4}↳ 4 outgoing call\(s\) not verified \(argument-compatibility-unverified 2, call-interface-unverified 1, result-use-unverified 1\); use --all to list each$/m);
        assert.doesNotMatch(text, /app\.py:5:5/);
        // The definite mismatch keeps its row and names the callee; the tag
        // of a drifted signature is for call sites of the item itself.
        assert.match(text, /↳ app\.py:3 {2}add\(1\) {2}add: {2}expected 2 arg\(s\), got 1/);
        assert.doesNotMatch(text, /SIG-DRIFT/);
        const all = output.formatCheck(result, { all: true, allHint: 'use --all' });
        for (const row of rows) assert.ok(all.includes(`↳ ${row.file}:${row.line}:${row.column + 1}  ${row.name}: ${row.reason}`), all);
        assert.doesNotMatch(all, /outgoing call\(s\) not verified/);
        assert.strictEqual(output.formatCheck(result, { allHint: 'use --all' }), text, 'the same answer twice');
    });

    it('fix #511: a READY item counts its noted calls, and a row says when it is a note', () => {
        const { outgoingSummary } = require('../core/output/check');
        const notes = [
            { file: 'app.py', line: 5, column: 4, name: 'scale', reason: 'argument-compatibility-unverified', role: 'note' },
            { file: 'app.py', line: 6, column: 4, name: 'add', reason: 'result-use-unverified', role: 'note' },
        ];
        const ready = { base: 'HEAD', changed: [{ name: 'run', file: 'app.py', line: 2, kind: 'modified', verdict: 'ready',
            reasons: [], outgoingReview: notes, outgoingCalls: outgoingSummary(notes) }] };
        assert.deepStrictEqual(ready.changed[0].outgoingCalls.notes, 2);
        const text = output.formatCheck(ready, { allHint: 'use --all' });
        assert.match(text, /^READY \(1\)/m);
        assert.match(text, /^ {4}↳ 2 outgoing call\(s\) not verified \(argument-compatibility-unverified 1, result-use-unverified 1\): written by this change, the toolchain decides them; use --all to list each$/m);
        const all = output.formatCheck(ready, { all: true });
        assert.match(all, /app\.py:5:5 {2}scale: argument-compatibility-unverified {2}\(note\)$/m);
        // A row with no role holds the verdict, as one marked so.
        const held = [...notes, { file: 'app.py', line: 7, column: 4, name: 'grow', reason: 'uncertain-receiver', role: 'verdict', reach: 'read-on-unwritten-line' }];
        const review = { base: 'HEAD', changed: [{ name: 'run', file: 'app.py', line: 2, kind: 'modified', verdict: 'review',
            reasons: ['outgoing-call-unverified'], outgoingReview: held, outgoingCalls: outgoingSummary(held) }] };
        assert.match(output.formatCheck(review, {}), /3 outgoing call\(s\) not verified \(argument-compatibility-unverified 1, result-use-unverified 1, uncertain-receiver 1\); 1 for review, 2 notes/);
        assert.match(output.formatCheck(review, { all: true }), /app\.py:7:5 {2}grow: uncertain-receiver {2}\(read-on-unwritten-line\)$/m);
        assert.deepStrictEqual(outgoingSummary(held.map(row => ({ ...row, role: undefined }))).notes, 0);
    });

    it('fix #618: suggests an inspection at the first specific risk and counts all other sites', () => {
        const { outgoingSummary, outgoingAction } = require('../core/output/check');
        const site = { file: 'app.py', line: 8, column: 3, reason: 'call-interface-unverified', role: 'verdict' };
        const outgoingReview = [
            { ...site, line: 7, name: 'first', role: 'note', reach: 'argument-type-conflict' },
            { ...site, name: 'Box', reach: 'lines-replaced' },
            { ...site, name: '__init__', reach: 'lines-replaced' },
            { ...site, name: 'send', line: 9, reach: 'discarded-coroutine' },
            { ...site, name: 'audit', line: 11, reach: 'argument-type-conflict' },
        ];
        assert.strictEqual(outgoingAction({ name: 'run', outgoingReview, outgoingCalls: outgoingSummary(outgoingReview) }),
            'run: review send at app.py:9:4 (check whether to await or schedule this coroutine) (+2 more)');
        assert.strictEqual(outgoingReview[3].reach, 'discarded-coroutine');
    });

    it('fix #578: the action points past notes and counts remaining sites once', () => {
        const { outgoingSummary, outgoingAction } = require('../core/output/check');
        const site = { file: 'app.py', line: 8, column: 3, reason: 'call-interface-unverified', reach: 'lines-replaced' };
        const outgoingReview = [
            { ...site, line: 7, name: 'first', role: 'note' },
            { ...site, name: 'Box' },
            { ...site, name: '__init__' },
            { ...site, line: 9, name: 'other' },
        ];
        assert.strictEqual(outgoingAction({ name: 'run', outgoingReview, outgoingCalls: outgoingSummary(outgoingReview) }),
            'run: review Box at app.py:8:4 (call-interface-unverified, lines-replaced) (+1 more) — look for removed assignments, guards or uses');
    });

    it('fix #639: gives a next check for edits near a call without claiming the call changed', () => {
        const { outgoingSummary, outgoingAction } = require('../core/output/check');
        const site = { file: 'app.go', line: 8, name: 'send', reason: 'argument-compatibility-unverified', role: 'verdict' };
        for (const [reach, hint] of [
            ['unwritten-line', ' — check whether the edit affects the target or inputs'],
            ['read-on-unwritten-line', ' — check which values existing code reads'],
            ['binding-facts-unread', ' — trace where the result is stored or used'],
            ['call-not-located', ' — match the call to its declaration manually'],
            ['construction-unverified', ' — compare the initialized fields with the struct declaration'],
            ['unknown', ''],
        ]) {
            const outgoingReview = [{ ...site, reach }];
            const item = { name: 'run', className: 'App', outgoingReview, outgoingCalls: outgoingSummary(outgoingReview) };
            const expected = `App.run: review send at app.go:8 (argument-compatibility-unverified, ${reach})${hint}`;
            assert.strictEqual(outgoingAction(item), expected);
            assert.deepStrictEqual(outgoingReview, [{ ...site, reach }]);
        }
    });
});

// ============================================================================
// EXTRACTED: Output Formatting (parser.test.js lines 605-645)
// ============================================================================

describe('Output Formatting', () => {

    it('formats disambiguation output', () => {
        const matches = [
            { name: 'parse', relativePath: 'file1.js', startLine: 10, params: 'code', usageCount: 5 },
            { name: 'parse', relativePath: 'file2.js', startLine: 20, params: 'input', usageCount: 3 }
        ];
        const result = output.formatDisambiguation(matches, 'parse', 'fn');
        assert.ok(result.includes('Multiple matches'), 'Should show multiple matches');
        assert.ok(result.includes('file1.js'), 'Should include file paths');
        assert.ok(result.includes('--file'), 'Should suggest --file flag');
    });

    it('formats imports output', () => {
        const imports = [
            { module: './parser', resolved: 'core/parser.js', isExternal: false, names: ['parse'] },
            { module: 'fs', resolved: null, isExternal: true, names: ['fs'] }
        ];
        const result = output.formatImports(imports, 'test.js');
        assert.ok(result.includes('INTERNAL'), 'Should show internal section');
        assert.ok(result.includes('EXTERNAL'), 'Should show external section');
    });

    it('formats tests output', () => {
        const tests = [{
            file: 'test.spec.js',
            matches: [
                { line: 10, content: 'it("should parse")', matchType: 'test-case' }
            ]
        }];
        const result = output.formatTests(tests, 'parse');
        assert.ok(result.includes('[test]'), 'Should show test-case label');
        assert.ok(result.includes('test.spec.js'), 'Should show file name');
    });

    it('formatTests handles undefined result gracefully', () => {
        // Defensive guard: caller passes undefined when no tests payload available.
        // Must not throw and must produce a reasonable empty-message string.
        let text;
        assert.doesNotThrow(() => {
            text = output.formatTests(undefined, 'parse');
        });
        assert.ok(typeof text === 'string', 'Should return a string');
        assert.ok(text.includes('parse'), 'Should reference the query name');
        assert.ok(text.includes('no statically linked tests found'),
            'Should state that only static linkage was searched');
    });

    it('formatTests handles null result gracefully', () => {
        let text;
        assert.doesNotThrow(() => {
            text = output.formatTests(null, 'parse');
        });
        assert.ok(typeof text === 'string', 'Should return a string');
        assert.ok(text.includes('no statically linked tests found'),
            'Should state that only static linkage was searched');
    });

    it('formatTestsJson handles undefined gracefully', () => {
        let json;
        assert.doesNotThrow(() => {
            json = output.formatTestsJson(undefined, 'parse');
        });
        const parsed = JSON.parse(json);
        assert.strictEqual(parsed.testFileCount, 0);
        assert.strictEqual(parsed.totalMatches, 0);
        assert.deepStrictEqual(parsed.testFiles, []);
    });
});

// ============================================================================
// EXTRACTED: formatFunctionSignature has correct spacing (parser.test.js lines 7316-7353)
// ============================================================================

describe('Regression: formatFunctionSignature has correct spacing', () => {
    it('should separate modifiers from function name with space', () => {
        const sig = output.formatFunctionSignature({
            name: 'getSymbol',
            modifiers: ['public'],
            params: 'String key'
        });
        assert.ok(sig.startsWith('public getSymbol('), `Expected "public getSymbol(" but got "${sig}"`);
    });

    it('should handle multiple modifiers', () => {
        const sig = output.formatFunctionSignature({
            name: 'main',
            modifiers: ['public', 'static'],
            params: 'String[] args',
            returnType: 'void'
        });
        assert.ok(sig.startsWith('public static main('), `Expected "public static main(" but got "${sig}"`);
        assert.ok(sig.includes('): void'), `Expected return type but got "${sig}"`);
    });

    it('should not add leading space when no modifiers', () => {
        const sig = output.formatFunctionSignature({
            name: 'helper',
            modifiers: [],
            params: ''
        });
        assert.ok(sig.startsWith('helper('), `Expected "helper(" but got "${sig}"`);
    });
});

// ============================================================================
// EXTRACTED: JSON formatters (parser.test.js lines 13366-13506)
// ============================================================================

describe('JSON formatters', () => {

    it('formatPlanJson structures output correctly', () => {
        const plan = {
            found: true,
            function: 'myFunc',
            file: 'src/app.js',
            startLine: 10,
            operation: 'add-param',
            before: { signature: 'myFunc(a, b)' },
            after: { signature: 'myFunc(a, b, c)' },
            totalChanges: 2,
            filesAffected: 1,
            changes: [
                { file: 'src/app.js', line: 20, expression: 'myFunc(1, 2)', suggestion: 'myFunc(1, 2, undefined)', _internal: 'leaked' }
            ]
        };
        const json = JSON.parse(output.formatPlanJson(plan));
        // {meta, data} envelope (fix #230)
        assert.ok(json.meta, 'meta envelope present');
        assert.strictEqual(json.meta.complete, true);
        assert.strictEqual(json.data.found, true);
        assert.strictEqual(json.data.function, 'myFunc');
        assert.strictEqual(json.data.totalChanges, 2);
        assert.strictEqual(json.data.changes[0].suggestion, 'myFunc(1, 2, undefined)');
        // Internal fields should not leak
        assert.strictEqual(json.data.changes[0]._internal, undefined);
    });

    it('formatPlanJson handles not-found', () => {
        const json = JSON.parse(output.formatPlanJson(null));
        assert.strictEqual(json.found, false);
    });

    it('formatStackTraceJson structures output correctly', () => {
        const result = {
            frameCount: 1,
            frames: [{
                function: 'doWork',
                file: 'src/worker.js',
                line: 42,
                found: true,
                resolvedFile: '/abs/src/worker.js',
                context: [{ line: 41, code: 'function doWork() {', isCurrent: false }, { line: 42, code: '  throw new Error();', isCurrent: true }],
                functionInfo: { name: 'doWork', params: '', startLine: 41, endLine: 50 },
                raw: '    at doWork (src/worker.js:42:5)'
            }]
        };
        const json = JSON.parse(output.formatStackTraceJson(result));
        assert.strictEqual(json.frameCount, 1);
        assert.strictEqual(json.frames[0].found, true);
        assert.strictEqual(json.frames[0].context[1].isCurrent, true);
        assert.strictEqual(json.frames[0].functionInfo.name, 'doWork');
    });

    it('formatStackTraceJson handles empty result', () => {
        const json = JSON.parse(output.formatStackTraceJson(null));
        assert.strictEqual(json.frameCount, 0);
    });

    it('formatVerifyJson structures output correctly', () => {
        const result = {
            found: true,
            function: 'parse',
            file: 'src/parser.js',
            startLine: 5,
            signature: 'parse(input, options)',
            expectedArgs: { min: 1, max: 2 },
            totalCalls: 3,
            valid: 2,
            mismatches: 1,
            uncertain: 0,
            mismatchDetails: [{ file: 'src/main.js', line: 10, expression: 'parse()', expected: '1-2', actual: 0, args: [] }],
            uncertainDetails: []
        };
        const json = JSON.parse(output.formatVerifyJson(result));
        // {meta, data} envelope (fix #230)
        assert.ok(json.meta, 'meta envelope present');
        assert.strictEqual(json.meta.complete, true);
        assert.strictEqual(json.data.found, true);
        assert.strictEqual(json.data.mismatches, 1);
        assert.strictEqual(json.data.mismatchDetails[0].actual, 0);
    });

    // BUG M1: STATUS banner must reflect actual outcome, not just mismatch count.
    describe('formatVerify status banner (BUG M1)', () => {
        const baseResult = {
            found: true,
            function: 'parse',
            file: 'src/parser.js',
            startLine: 5,
            signature: 'parse(input, options)',
            expectedArgs: { min: 1, max: 2 },
            mismatchDetails: [],
            uncertainDetails: []
        };

        it('valid > 0, mismatches === 0 → "All calls valid"', () => {
            const text = output.formatVerify({
                ...baseResult,
                totalCalls: 3, valid: 3, mismatches: 0, uncertain: 0
            });
            assert.match(text, /STATUS: ✓ All calls valid/);
        });

        it('valid === 0, uncertain > 0 → "All calls uncertain"', () => {
            const text = output.formatVerify({
                ...baseResult,
                totalCalls: 9, valid: 0, mismatches: 0, uncertain: 9
            });
            assert.ok(!text.includes('✓ All calls valid'),
                'must NOT show "All calls valid" when valid=0 and uncertain>0');
            assert.match(text, /STATUS: ⚠ All calls uncertain/);
        });

        it('valid > 0 and uncertain > 0 → partial verification, never a clean pass', () => {
            const text = output.formatVerify({
                ...baseResult,
                totalCalls: 5, valid: 2, mismatches: 0, uncertain: 3
            });
            assert.ok(!text.includes('✓ All calls valid'));
            assert.match(text, /STATUS: ⚠ Partial verification: 2 valid, 3 uncertain/);
        });

        it('mismatches > 0 → "N mismatches"', () => {
            const text = output.formatVerify({
                ...baseResult,
                totalCalls: 5, valid: 3, mismatches: 2, uncertain: 0,
                mismatchDetails: [
                    { file: 'a.js', line: 1, expression: 'parse()', expected: '1-2', actual: 0, args: [] },
                    { file: 'b.js', line: 1, expression: 'parse()', expected: '1-2', actual: 0, args: [] }
                ]
            });
            assert.match(text, /STATUS: ✗ 2 mismatches/);
        });

        it('mismatches === 1 → singular "mismatch"', () => {
            const text = output.formatVerify({
                ...baseResult,
                totalCalls: 2, valid: 1, mismatches: 1, uncertain: 0,
                mismatchDetails: [
                    { file: 'a.js', line: 1, expression: 'parse()', expected: '1-2', actual: 0, args: [] }
                ]
            });
            assert.match(text, /STATUS: ✗ 1 mismatch\b/);
            assert.ok(!text.includes('mismatches'),
                'singular "mismatch" should not have plural s');
        });

        it('totalCalls === 0 → "No calls found"', () => {
            const text = output.formatVerify({
                ...baseResult,
                totalCalls: 0, valid: 0, mismatches: 0, uncertain: 0
            });
            assert.match(text, /STATUS: ℹ No calls found/);
        });
    });

    it('formatExampleJson structures output correctly', () => {
        const result = {
            best: {
                relativePath: 'src/main.js',
                line: 15,
                content: 'parse(data, { strict: true })',
                score: 85,
                reasons: ['has named args', 'in src/'],
                before: ['const data = load();'],
                after: ['console.log(result);']
            },
            totalCalls: 5
        };
        const json = JSON.parse(output.formatExampleJson(result, 'parse'));
        assert.strictEqual(json.found, true);
        assert.strictEqual(json.query, 'parse');
        assert.strictEqual(json.totalCalls, 5);
        assert.strictEqual(json.best.score, 85);
        assert.ok(Array.isArray(json.best.reasons));
    });

    it('formatExampleJson handles not-found', () => {
        const json = JSON.parse(output.formatExampleJson(null, 'missing'));
        assert.strictEqual(json.found, false);
        assert.strictEqual(json.query, 'missing');
    });

    it('formatDeadcodeJson structures output correctly', () => {
        const results = [
            { name: 'unusedFn', type: 'function', file: 'src/utils.js', startLine: 10, endLine: 20 },
            { name: 'OldClass', type: 'class', file: 'src/old.js', startLine: 1, endLine: 50, isExported: true, decorators: ['deprecated'] }
        ];
        results.excludedExported = 3;
        results.excludedDecorated = 1;
        const parsed = JSON.parse(output.formatDeadcodeJson(results));
        const json = parsed.data || parsed;  // accept legacy or wrapped shape
        assert.strictEqual(json.count, 2);
        assert.strictEqual(json.excludedExported, 3);
        assert.strictEqual(json.excludedDecorated, 1);
        assert.strictEqual(json.symbols[0].name, 'unusedFn');
        assert.strictEqual(json.symbols[1].decorators[0], 'deprecated');
    });

    it('show example --json works via CLI', () => {
        const { execFileSync } = require('child_process');
        // Use the compact fixture rather than cold-indexing the whole UCN
        // repository in a parallel test process. The assertion is formatter
        // routing, not large-repository build performance.
        const result = execFileSync('node', [
            CLI_PATH,
            path.join(FIXTURES_PATH, 'javascript'),
            'show',
            'processData',
            '--sections=example',
            '--json',
        ], {
            encoding: 'utf-8',
            cwd: PROJECT_DIR,
            timeout: 30000,
            stdio: ['pipe', 'pipe', 'pipe']
        });
        const json = JSON.parse(result);
        // Should have structured output, not raw text
        assert.strictEqual(json.meta.command, 'show');
        assert.ok(json.data.example, 'JSON output should include the example section');
    });
});

// ============================================================================
// EXTRACTED: formatImports DYNAMIC classification (parser.test.js lines 8889-8912)
// ============================================================================

describe('MCP Demo Fixes — formatImports', () => {

    it('formatImports shows DYNAMIC (unresolved) group', () => {
        const imports = [
            { module: './utils', names: ['helper'], type: 'esm', resolved: 'src/utils.js', isExternal: false, isDynamic: false },
            { module: 'lodash', names: ['map'], type: 'esm', resolved: null, isExternal: true, isDynamic: false },
            { module: 'configPath', names: [], type: 'require', resolved: null, isExternal: false, isDynamic: true }
        ];
        const text = output.formatImports(imports, 'test.js');
        assert.ok(text.includes('INTERNAL:'), 'Should have INTERNAL section');
        assert.ok(text.includes('EXTERNAL:'), 'Should have EXTERNAL section');
        assert.ok(text.includes('DYNAMIC (unresolved):'), 'Should have DYNAMIC section');
        assert.ok(text.includes('configPath'), 'DYNAMIC section should contain configPath');
        // configPath should NOT be under EXTERNAL
        const externalIdx = text.indexOf('EXTERNAL:');
        const dynamicIdx = text.indexOf('DYNAMIC (unresolved):');
        const configIdx = text.indexOf('configPath');
        assert.ok(configIdx > dynamicIdx, 'configPath should appear after DYNAMIC header, not EXTERNAL');
    });

});

// ============================================================================
// EXTRACTED: formatTrace output (parser.test.js lines 8993-9012)
// ============================================================================

describe('MCP Demo Fixes — formatTrace', () => {

    it('formatTrace notes hidden method edges only when the account filtered some', () => {
        const traceData = {
            root: 'test',
            file: 'a.js',
            line: 1,
            direction: 'down',
            maxDepth: 3,
            includeMethods: false,
            tree: { name: 'test', file: 'a.js', line: 1, children: [] }
        };
        const text = output.formatTrace(traceData);
        assert.ok(!text.includes('hidden'), 'nothing filtered — no note');

        const withFiltered = {
            ...traceData,
            treeAccount: { callSites: { total: 2, confirmed: 1, unverified: 0, external: 0, excluded: 0, filtered: 1 } },
        };
        const text2 = output.formatTrace(withFiltered);
        assert.ok(text2.includes('obj.method() callee edge(s) hidden'), 'filtered edges reported');

        const text3 = output.formatTrace({ ...withFiltered, includeMethods: true });
        assert.ok(!text3.includes('hidden'), 'no note when includeMethods=true');
    });

});

// ============================================================================
// EXTRACTED: formatExample (parser.test.js lines 9107-9140)
// ============================================================================

describe('MCP Issues Fixes — formatExample', () => {

    it('formatExample formats result correctly (issue 2)', () => {
        const result = {
            best: {
                relativePath: 'app.js',
                line: 5,
                content: 'const x = greet("hi")',
                before: ['// setup'],
                after: ['console.log(x)'],
                score: 15,
                reasons: ['typed assignment']
            },
            totalCalls: 3
        };

        const text = output.formatExample(result, 'greet');
        assert.ok(text.includes('Best example of "greet"'), 'should include header');
        assert.ok(text.includes('app.js:5'), 'should include file:line');
        assert.ok(text.includes('greet'), 'should include function name');
        assert.ok(text.includes('Score: 15'), 'should include score');
        assert.ok(text.includes('3 total calls'), 'should include total calls');
        assert.ok(text.includes('typed assignment'), 'should include reasons');
    });

    it('formatExample handles null result (issue 2)', () => {
        const text = output.formatExample(null, 'missing');
        assert.ok(text.includes('No call examples found'), 'should show not found message');
    });

});

// ============================================================================
// EXTRACTED: formatDeadcode hints (parser.test.js lines 9273-9320)
// ============================================================================

describe('Reliability Hints — formatDeadcode', () => {

    it('formatDeadcode shows decorator hints', () => {
        const results = [
            { name: 'cleanup', type: 'function', file: 'app.py', startLine: 2, endLine: 5, isExported: false, decorators: ['app.route("/cleanup")'] },
            { name: 'helper', type: 'function', file: 'app.py', startLine: 10, endLine: 12, isExported: false },
            { name: 'scheduled', type: 'method', file: 'Service.java', startLine: 5, endLine: 8, isExported: true, annotations: ['scheduled'] }
        ];
        const text = output.formatDeadcode(results);
        assert.ok(text.includes('[has @app.route("/cleanup")]'), 'Should show Python decorator hint');
        assert.ok(!text.includes('helper (function) [has'), 'helper should not have decorator hint');
        assert.ok(text.includes('[has @scheduled]'), 'Should show Java annotation hint');
    });

});

// ============================================================================
// EXTRACTED: formatContext hints (parser.test.js lines 9312-9350)
// ============================================================================

describe('Reliability Hints — formatContext', () => {

    it('context includes isMethod/className in meta for class methods', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-ctx-hint-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
            fs.writeFileSync(path.join(tmpDir, 'service.py'), `
class UserService:
    def get_user(self, user_id):
        return self._fetch(user_id)

    def _fetch(self, uid):
        return {'id': uid}
`);
            fs.writeFileSync(path.join(tmpDir, 'pyproject.toml'), '[project]\nname = "test"');
            const index = new ProjectIndex(tmpDir);
            index.build('**/*.py', { quiet: true });

            const ctx = index.context('get_user');
            assert.ok(ctx, 'Should find get_user');
            assert.ok(ctx.meta, 'Should have meta');
            assert.ok(ctx.meta.isMethod || ctx.meta.className, 'Should indicate it is a class method');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('formatContext never prints the legacy instance-dispatch hedge note', () => {
        // Under the tiered contract, instance-dispatch candidates render in
        // the unverified band with reasons and the ACCOUNT line reconciles
        // every occurrence — the old "not tracked by static analysis" note
        // asserted an untracked category that no longer exists.
        const ctx1 = {
            function: 'get_user',
            file: 'service.py',
            startLine: 3,
            endLine: 5,
            callers: [{ relativePath: 'router.py', line: 10, callerName: 'handle_request', content: 'svc.get_user(id)' }],
            callees: [],
            meta: { complete: true, skipped: 0, dynamicImports: 0, uncertain: 0, includeMethods: true, isMethod: true, className: 'UserService' }
        };
        const { text: text1 } = output.formatContext(ctx1);
        assert.ok(!text1.includes('not tracked by static analysis'), 'hedge note must not render');
        assert.ok(!text1.includes('constructed or injected'), 'hedge note must not render');

    });

});

// ============================================================================
// EXTRACTED: formatDeadcode exclusion counts, top option (parser.test.js lines 9619-9700)
// ============================================================================

describe('Reliability Hints — formatDeadcode exclusion counts and top', () => {

    it('formatDeadcode shows exclusion counts in hints', () => {
        // Simulate results with exclusion counts
        const results = [
            { name: 'helper', type: 'function', file: 'utils.py', startLine: 1, endLine: 3, isExported: false }
        ];
        results.excludedDecorated = 5;
        results.excludedExported = 12;

        const text = output.formatDeadcode(results);
        assert.ok(text.includes('5 decorated/annotated symbol(s) hidden'), 'Should show decorated count');
        assert.ok(text.includes('--include-decorated'), 'Should hint at --include-decorated flag');
        assert.ok(text.includes('12 exported symbol(s) excluded'), 'Should show exported count');
        assert.ok(text.includes('--include-exported'), 'Should hint at --include-exported flag');
    });

    it('formatDeadcode handles zero exclusions without hints', () => {
        const results = [
            { name: 'helper', type: 'function', file: 'utils.py', startLine: 1, endLine: 3, isExported: false }
        ];
        results.excludedDecorated = 0;
        results.excludedExported = 0;

        const text = output.formatDeadcode(results);
        assert.ok(!text.includes('hidden'), 'Should not show any hidden hints when counts are 0');
        assert.ok(text.includes('helper'), 'Should still show the result');
    });

    it('formatDeadcode respects --top option', () => {
        const results = [
            { name: 'a', type: 'function', file: 'a.js', startLine: 1, endLine: 3, isExported: false },
            { name: 'b', type: 'function', file: 'b.js', startLine: 1, endLine: 3, isExported: false },
            { name: 'c', type: 'function', file: 'c.js', startLine: 1, endLine: 3, isExported: false },
            { name: 'd', type: 'function', file: 'd.js', startLine: 1, endLine: 3, isExported: false },
            { name: 'e', type: 'function', file: 'e.js', startLine: 1, endLine: 3, isExported: false }
        ];
        results.excludedDecorated = 0;
        results.excludedExported = 0;

        // With top=2, should show only 2 results
        const text = output.formatDeadcode(results, { top: 2 });
        assert.ok(text.includes('(showing 2)'), 'Should indicate showing 2');
        assert.ok(text.includes('a (function)'), 'Should show first result');
        assert.ok(text.includes('b (function)'), 'Should show second result');
        assert.ok(!text.includes('c (function)'), 'Should not show third result');
        assert.ok(text.includes('3 more result(s) not shown'), 'Should show hidden count');

        // Without top, should show all results
        const textAll = output.formatDeadcode(results);
        assert.ok(!textAll.includes('showing'), 'Should not indicate partial results');
        assert.ok(textAll.includes('e (function)'), 'Should show all results');
        assert.ok(!textAll.includes('more result(s) not shown'), 'Should not show hidden hint');
    });

});

// ============================================================================
// EXTRACTED: formatImports/formatExporters/formatFileExports/formatGraph error display (FIX #78)
// ============================================================================

describe('FIX #78: format error display for file-not-found', () => {

    it('fix #78: formatImports shows error for file-not-found', () => {
        const result = output.formatImports({ error: 'file-not-found', filePath: 'missing.js' }, 'missing.js');
        assert.ok(result.includes('Error: File not found in project: missing.js'));
    });

    it('fix #78: formatExporters shows error for file-not-found', () => {
        const result = output.formatExporters({ error: 'file-not-found', filePath: 'missing.js' }, 'missing.js');
        assert.ok(result.includes('Error: File not found in project: missing.js'));
    });

    it('fix #78: formatFileExports shows error for file-not-found', () => {
        const result = output.formatFileExports({ error: 'file-not-found', filePath: 'missing.js' }, 'missing.js');
        assert.ok(result.includes('Error: File not found in project: missing.js'));
    });

    it('fix #78: formatGraph shows error for file-not-found', () => {
        const result = output.formatGraph({ error: 'file-not-found', filePath: 'missing.js' });
        assert.ok(result.includes('Error: File not found in project: missing.js'));
    });

});

// ============================================================================
// EXTRACTED: formatToc truncation hint (FIX #79)
// ============================================================================

describe('FIX #79: formatToc truncation', () => {

    it('fix #79: formatToc shows truncation hint when hiddenFiles > 0', () => {
        const toc = {
            totals: { files: 60, lines: 600, functions: 60, classes: 0, state: 0, testFiles: 0 },
            meta: {},
            summary: {},
            files: [{ file: 'a.js', lines: 10, functions: 1 }],
            hiddenFiles: 59
        };
        const result = output.formatToc(toc);
        assert.ok(result.includes('... and 59 more files'));
    });

});

// ============================================================================
// EXTRACTED: formatTrace warnings (FIX #80)
// ============================================================================

describe('FIX #80: formatTrace warnings', () => {

    it('fix #80: formatTrace displays warnings', () => {
        const trace = {
            root: 'doWork',
            file: 'delegate.js',
            line: 1,
            direction: 'down',
            maxDepth: 3,
            includeMethods: true,
            tree: { name: 'doWork', children: [] },
            warnings: [{ message: 'Resolved to delegate.js:1 which has no callees. 1 other definition(s) exist — use --file to pick a different one.' }]
        };
        const result = output.formatTrace(trace);
        assert.ok(result.includes('Note: Resolved to delegate.js:1 which has no callees'));
        assert.ok(result.includes('--file'));
    });

});

// ============================================================================
// EXTRACTED: search metadata — formatSearch (parser.test.js lines 13939-14082)
// ============================================================================

describe('Feature: search metadata in results', () => {

    it('results include meta with filesScanned count', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-search-meta-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'a.js'), 'const x = 1;\n');
            fs.writeFileSync(path.join(tmpDir, 'b.js'), 'const y = 2;\n');
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const results = index.search('nonexistent_term_xyz');
            assert.ok(results.meta, 'Results should have meta property');
            assert.strictEqual(results.meta.filesScanned, 2, 'Should have scanned 2 files');
            assert.strictEqual(results.meta.totalFiles, 2, 'Total files should be 2');
        } finally {
            fs.rmSync(tmpDir, { recursive: true });
        }
    });

    it('meta tracks filesSkipped with exclude filter', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-search-meta2-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'app.js'), 'const x = 1;\n');
            fs.mkdirSync(path.join(tmpDir, 'test'));
            fs.writeFileSync(path.join(tmpDir, 'test', 'app.test.js'), 'const y = 2;\n');
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
            const index = new ProjectIndex(tmpDir);
            index.build('**/*.js', { quiet: true });

            const results = index.search('nonexistent', { exclude: ['test'] });
            assert.ok(results.meta, 'Results should have meta property');
            assert.strictEqual(results.meta.filesScanned, 1, 'Should scan 1 file (test excluded)');
            assert.strictEqual(results.meta.filesSkipped, 1, 'Should skip 1 file');
        } finally {
            fs.rmSync(tmpDir, { recursive: true });
        }
    });

    it('formatSearch shows scope info when no matches', () => {
        const results = [];
        results.meta = { filesScanned: 15, filesSkipped: 3, totalFiles: 18 };
        const formatted = output.formatSearch(results, 'nonexistent');
        assert.ok(formatted.includes('Searched 15 of 18 files'), `Should mention scanned/total: "${formatted}"`);
        assert.ok(formatted.includes('3 excluded'), `Should mention excluded: "${formatted}"`);
    });

    it('formatSearch shows simple scope when no files skipped', () => {
        const results = [];
        results.meta = { filesScanned: 10, filesSkipped: 0, totalFiles: 10 };
        const formatted = output.formatSearch(results, 'nonexistent');
        assert.ok(formatted.includes('Searched 10 files'), `Should mention scanned count: "${formatted}"`);
        assert.ok(!formatted.includes('excluded'), 'Should not mention excluded when none skipped');
    });

    it('formatSearch uses singular "file" when 1 file matches', () => {
        const results = [{ file: 'test.js', matches: [{ line: 1, content: 'foo' }] }];
        results.meta = { filesScanned: 5, filesSkipped: 0, totalFiles: 5 };
        const formatted = output.formatSearch(results, 'foo');
        assert.ok(formatted.includes('in 1 file:'), `Should say "1 file" not "1 files": "${formatted}"`);
    });

    it('formatSearch uses plural "files" when multiple files match', () => {
        const results = [
            { file: 'a.js', matches: [{ line: 1, content: 'foo' }] },
            { file: 'b.js', matches: [{ line: 2, content: 'foo' }] }
        ];
        results.meta = { filesScanned: 5, filesSkipped: 0, totalFiles: 5 };
        const formatted = output.formatSearch(results, 'foo');
        assert.ok(formatted.includes('in 2 files:'), `Should say "2 files": "${formatted}"`);
    });

    it('formatSearch uses singular "match" when 1 match found', () => {
        const results = [{ file: 'test.js', matches: [{ line: 1, content: 'foo' }] }];
        results.meta = { filesScanned: 5, filesSkipped: 0, totalFiles: 5 };
        const formatted = output.formatSearch(results, 'foo');
        assert.ok(formatted.includes('Found 1 match for'), `Should say "1 match" not "1 matches": "${formatted}"`);
    });

    it('detectDoubleEscaping detects double-escaped dot', () => {
        const hint = output.detectDoubleEscaping('CONFIG\\\\.speed');
        assert.ok(hint.includes('\\\\.' ), `Should mention \\\\.: "${hint}"`);
        assert.ok(hint.includes('\\.'), `Should suggest \\.: "${hint}"`);
        assert.ok(hint.includes('single backslash'), `Should mention single backslash: "${hint}"`);
    });

    it('detectDoubleEscaping detects double-escaped \\d', () => {
        const hint = output.detectDoubleEscaping('\\\\d+');
        assert.ok(hint.includes('\\\\d'), `Should mention \\\\d: "${hint}"`);
        assert.ok(hint.includes('\\d'), `Should suggest \\d: "${hint}"`);
    });

    it('detectDoubleEscaping returns empty for normal patterns', () => {
        assert.strictEqual(output.detectDoubleEscaping('CONFIG.speed'), '');
        assert.strictEqual(output.detectDoubleEscaping('foo'), '');
        assert.strictEqual(output.detectDoubleEscaping('\\.speed'), '');
    });

    it('formatSearch shows double-escaping hint on 0 results', () => {
        const results = [];
        results.meta = { filesScanned: 10, filesSkipped: 0, totalFiles: 10 };
        const formatted = output.formatSearch(results, 'CONFIG\\\\.speed');
        assert.ok(formatted.includes('No matches'), `Should show no matches: "${formatted}"`);
        assert.ok(formatted.includes('Hint:'), `Should show hint: "${formatted}"`);
        assert.ok(formatted.includes('single backslash'), `Should mention single backslash: "${formatted}"`);
    });

    it('formatSearch does not show hint when matches exist', () => {
        const results = [{ file: 'test.js', matches: [{ line: 1, content: 'x' }] }];
        results.meta = { filesScanned: 5, filesSkipped: 0, totalFiles: 5 };
        const formatted = output.formatSearch(results, 'CONFIG\\\\.speed');
        assert.ok(!formatted.includes('Hint:'), `Should not show hint when matches exist: "${formatted}"`);
    });

    it('formatSearch does not show hint on 0 results without double-escaping', () => {
        const results = [];
        results.meta = { filesScanned: 10, filesSkipped: 0, totalFiles: 10 };
        const formatted = output.formatSearch(results, 'nonexistent');
        assert.ok(!formatted.includes('Hint:'), `Should not show hint for normal pattern: "${formatted}"`);
    });

    it('formatSearch scope uses singular "file" when 1 file scanned', () => {
        const results = [];
        results.meta = { filesScanned: 1, filesSkipped: 0, totalFiles: 1 };
        const formatted = output.formatSearch(results, 'nonexistent');
        assert.ok(formatted.includes('Searched 1 file.'), `Should say "1 file" not "1 files": "${formatted}"`);
    });

});

// ============================================================================
// PART 2: New Formatter Coverage
// ============================================================================

describe('New Formatter Coverage', () => {

    // ────────────────────────────────────────────────────────────────────────
    // 1. formatAbout
    // ────────────────────────────────────────────────────────────────────────

    describe('formatAbout', () => {

        it('returns "Symbol not found." for null input', () => {
            const text = output.formatAbout(null);
            assert.strictEqual(text, 'Symbol not found.');
        });

        it('returns "Symbol not found." with suggestions when found=false', () => {
            const about = {
                found: false,
                suggestions: [
                    { name: 'parseJSON', type: 'function', file: 'utils.js', line: 5, usageCount: 3 }
                ]
            };
            const text = output.formatAbout(about);
            assert.ok(text.includes('Symbol not found.'), 'Should say not found');
            assert.ok(text.includes('Did you mean:'), 'Should show suggestions');
            assert.ok(text.includes('parseJSON'), 'Should include suggestion name');
            assert.ok(text.includes('utils.js'), 'Should include suggestion file');
        });

        it('formats found symbol with callers, callees, tests, and code', () => {
            const about = {
                found: true,
                symbol: {
                    name: 'processData',
                    type: 'function',
                    file: 'src/processor.js',
                    startLine: 10,
                    endLine: 25,
                    signature: 'processData(input, options)'
                },
                totalUsages: 8,
                usages: { calls: 5, imports: 2, references: 1 },
                callers: {
                    total: 2,
                    top: [
                        { file: 'src/main.js', line: 15, callerName: 'main', expression: 'processData(data, opts)' },
                        { file: 'src/api.js', line: 30, callerName: 'handleRequest', expression: 'processData(req.body)' }
                    ]
                },
                callees: {
                    total: 1,
                    top: [
                        { name: 'validate', weight: 'core', file: 'src/validator.js', line: 5, callCount: 3 }
                    ]
                },
                tests: {
                    totalMatches: 3,
                    fileCount: 1,
                    files: ['test/processor.test.js']
                },
                otherDefinitions: [],
                code: 'function processData(input, options) {\n  validate(input);\n  return transform(input);\n}'
            };
            const text = output.formatAbout(about);

            // Header
            assert.ok(text.includes('processData (function)'), 'Should show name and type');
            assert.ok(text.includes('src/processor.js:10-25'), 'Should show file location');
            assert.ok(text.includes('processData(input, options)'), 'Should show signature');

            // Usages
            assert.ok(text.includes('USAGES: 8 total'), 'Should show usage summary');
            assert.ok(text.includes('5 calls'), 'Should show call count');

            // Callers (tiered contract header)
            assert.ok(text.includes('CALLERS — CONFIRMED (2):'), 'Should show confirmed callers section');
            assert.ok(text.includes('src/main.js:15'), 'Should show caller location');
            assert.ok(text.includes('[main]'), 'Should show caller name');

            // Callees
            assert.ok(text.includes('CALLEES (1):'), 'Should show callees section');
            assert.ok(text.includes('validate'), 'Should show callee name');
            assert.ok(text.includes('[core]'), 'Should show callee weight');

            // Tests
            assert.ok(text.includes('TESTS:'), 'Should show tests section');
            assert.ok(text.includes('test/processor.test.js'), 'Should show test file');

            // Code
            assert.ok(text.includes('CODE'), 'Should show code section');
            assert.ok(text.includes('function processData'), 'Should include function code');
        });

        it('shows truncation hint when callers/callees exceed top', () => {
            const about = {
                found: true,
                symbol: { name: 'fn', type: 'function', file: 'a.js', startLine: 1, endLine: 5 },
                totalUsages: 20,
                usages: { calls: 15, imports: 3, references: 2 },
                callers: {
                    total: 15,
                    top: [{ file: 'b.js', line: 1, callerName: 'caller1', expression: 'fn()' }]
                },
                callees: { total: 0, top: [] },
                tests: { totalMatches: 0, fileCount: 0, files: [] },
                otherDefinitions: [],
                code: 'function fn() {}'
            };
            const text = output.formatAbout(about);
            assert.ok(text.includes('showing 1 of 15'), 'Should show truncated count');
            assert.ok(text.includes('truncated'), 'Should mention truncation');
        });

        it('flags "0 prod + N test" with method-style unverified callers as not-dead (field-report #5)', () => {
            const base = {
                found: true,
                symbol: { name: 'compute', type: 'function', file: 'scoring.py', startLine: 10, endLine: 12 },
                totalUsages: 4,
                usages: { calls: 4, imports: 0, references: 0 },
                callees: { total: 0, top: [] },
                tests: { totalMatches: 0, fileCount: 0, files: [] },
                otherDefinitions: [],
                code: 'def compute(s):\n    return sum(s)',
            };
            // 0 prod confirmed (only a test caller) + method-ambiguous unverified
            const withHint = { ...base, callers: {
                total: 1,
                top: [{ file: 'tests/test_scoring.py', line: 7, callerName: 'test_compute', expression: 'compute([1, 2])' }],
                unverified: { total: 3, top: [
                    { file: 'prod.py', line: 12, callerName: 'main', expression: 'a.compute(x)', reason: 'method-ambiguous' },
                ] },
            } };
            const t1 = output.formatAbout(withHint);
            assert.ok(t1.includes('0 production callers CONFIRMED'), 'shows the not-dead-code note');
            assert.ok(t1.includes('method-style') && t1.includes('not dead code'), 'explains why');

            // Negative control: a production confirmed caller → no note
            const noHint = { ...base, callers: {
                total: 1,
                top: [{ file: 'src/main.py', line: 3, callerName: 'main', expression: 'compute(x)' }],
                unverified: { total: 1, top: [
                    { file: 'prod.py', line: 12, callerName: 'other', expression: 'a.compute(x)', reason: 'method-ambiguous' },
                ] },
            } };
            assert.ok(!output.formatAbout(noHint).includes('0 production callers CONFIRMED'),
                'no note when a production caller is confirmed');
        });

        it('shows other definitions when present', () => {
            const about = {
                found: true,
                symbol: { name: 'process', type: 'function', file: 'a.js', startLine: 1, endLine: 3 },
                totalUsages: 5,
                usages: { calls: 3, imports: 1, references: 1 },
                callers: { total: 0, top: [] },
                callees: { total: 0, top: [] },
                tests: { totalMatches: 0, fileCount: 0, files: [] },
                otherDefinitions: [{ file: 'b.js', line: 10, usageCount: 2 }],
                code: 'function process() {}'
            };
            const text = output.formatAbout(about);
            assert.ok(text.includes('OTHER DEFINITIONS (1):'), 'Should show other definitions');
            assert.ok(text.includes('b.js:10'), 'Should show other definition location');
        });

        it('no methods-excluded hint under the tiered contract (method calls always analyzed)', () => {
            const about = {
                found: true,
                symbol: { name: 'fn', type: 'function', file: 'a.js', startLine: 1, endLine: 3 },
                totalUsages: 1,
                usages: { calls: 1, imports: 0, references: 0 },
                callers: { total: 0, top: [] },
                callees: { total: 0, top: [] },
                tests: { totalMatches: 0, fileCount: 0, files: [] },
                otherDefinitions: [],
                code: 'function fn() {}',
                includeMethods: false
            };
            const text = output.formatAbout(about);
            assert.ok(!text.includes('obj.method()'), 'Hint is superseded by the UNVERIFIED tier');
        });

        it('shows confidence note when confidenceFiltered is set', () => {
            const about = {
                found: true,
                symbol: { name: 'fn', type: 'function', file: 'lib.js', startLine: 1, endLine: 1 },
                usages: { calls: 0, imports: 0, references: 0 },
                totalUsages: 0,
                callers: { total: 0, top: [] },
                callees: { total: 0, top: [] },
                tests: { totalMatches: 0, fileCount: 0, files: [] },
                otherDefinitions: [],
                code: 'function fn() {}',
                includeMethods: false,
                confidenceFiltered: 3
            };
            const text = output.formatAbout(about);
            assert.ok(text.includes('3 edge(s) below evidence threshold hidden'), 'Should show filtered count');
        });

        it('shows aggregate evidence line instead of per-edge confidence', () => {
            const about = {
                found: true,
                symbol: { name: 'fn', type: 'function', file: 'lib.js', startLine: 1, endLine: 3 },
                usages: { calls: 1, imports: 0, references: 0 },
                totalUsages: 1,
                callers: { total: 1, top: [{ file: 'app.js', line: 5, expression: 'fn()', callerName: 'main', confidence: 0.98, resolution: 'exact-binding' }] },
                callees: { total: 0, top: [] },
                tests: { totalMatches: 0, fileCount: 0, files: [] },
                otherDefinitions: [],
                code: 'function fn() {}',
                includeMethods: false
            };
            const text = output.formatAbout(about, { showConfidence: true });
            assert.ok(text.includes('evidence: exact-binding (all)'), 'Should show aggregate evidence line');
            assert.ok(!text.includes('confidence: 0.98'), 'Per-edge decimals removed from text output');
        });

    });

    // ────────────────────────────────────────────────────────────────────────
    // 2. formatContext
    // ────────────────────────────────────────────────────────────────────────

    describe('formatContext', () => {

        it('returns "Symbol not found." for null input', () => {
            const { text } = output.formatContext(null);
            assert.strictEqual(text, 'Symbol not found.');
        });

        it('formats function context with callers and callees', () => {
            const ctx = {
                function: 'handleRequest',
                file: 'src/server.js',
                startLine: 10,
                endLine: 30,
                callers: [
                    { relativePath: 'src/app.js', line: 20, callerName: 'startServer', content: 'handleRequest(req, res)' }
                ],
                callees: [
                    { name: 'parseBody', weight: 'core', relativePath: 'src/parser.js', file: 'src/parser.js', startLine: 5, endLine: 15 },
                    { name: 'sendResponse', weight: 'utility', relativePath: 'src/response.js', file: 'src/response.js', startLine: 1, endLine: 8 }
                ],
                meta: { complete: true, skipped: 0, dynamicImports: 0, uncertain: 0, includeMethods: true }
            };
            const { text, expandable } = output.formatContext(ctx);

            assert.ok(text.includes('Context for handleRequest:'), 'Should show function name');
            assert.ok(text.includes('CALLERS — CONFIRMED (1):'), 'Should show confirmed callers section');
            assert.ok(text.includes('src/app.js:20'), 'Should show caller location');
            assert.ok(text.includes('[startServer]'), 'Should show caller name');
            assert.ok(text.includes('CALLEES (2):'), 'Should show callees section');
            assert.ok(text.includes('src/parser.js:5:parseBody'), 'Should show a copyable callee handle');
            assert.ok(output.formatContext(ctx, { compact: true }).text.includes('src/response.js:1:sendResponse'));
            assert.ok(text.includes('[core]'), 'Should show core weight');
            assert.ok(text.includes('[utility]'), 'Should show utility weight');

            // Expandable items
            assert.ok(expandable.length === 3, 'Should have 3 expandable items (1 caller + 2 callees)');
            assert.strictEqual(expandable[0].type, 'caller');
            assert.strictEqual(expandable[1].type, 'callee');
        });

        it('formats class/struct context with methods', () => {
            const ctx = {
                name: 'UserService',
                type: 'class',
                file: 'src/service.js',
                methods: [
                    { name: 'getUser', params: 'id', file: 'src/service.js', line: 5, endLine: 10 },
                    { name: 'saveUser', params: 'user', file: 'src/service.js', line: 12, endLine: 20 }
                ],
                callers: [
                    { relativePath: 'src/api.js', line: 8, callerName: 'handler', content: 'new UserService()' }
                ]
            };
            const { text, expandable } = output.formatContext(ctx);

            assert.ok(text.includes('Context for class UserService:'), 'Should identify as class context');
            assert.ok(text.includes('METHODS (2):'), 'Should show methods section');
            assert.ok(text.includes('getUser(id)'), 'Should show method signature');
            assert.ok(text.includes('saveUser(user)'), 'Should show second method');
            assert.ok(text.includes('CALLERS — CONFIRMED (1):'), 'Should show confirmed callers section');

            // Expandable: 2 methods + 1 caller = 3
            assert.strictEqual(expandable.length, 3);
            assert.strictEqual(expandable[0].type, 'method');
            assert.strictEqual(expandable[2].type, 'caller');
        });

        it('no methods-excluded hint under the tiered contract', () => {
            const ctx = {
                function: 'fn',
                file: 'a.js',
                startLine: 1,
                endLine: 3,
                callers: [],
                callees: [],
                meta: { complete: true, skipped: 0, dynamicImports: 0, uncertain: 0, includeMethods: false }
            };
            const { text } = output.formatContext(ctx);
            assert.ok(!text.includes('obj.method() calls excluded'), 'Hint superseded by the UNVERIFIED tier');
        });

        it('renders unverified callers section with reasons and cap', () => {
            const ctx = {
                function: 'fn',
                file: 'a.js',
                startLine: 1,
                endLine: 3,
                callers: [],
                unverifiedCallers: [
                    { relativePath: 'svc.js', line: 4, content: 'm.fn()', callerName: 'run', reason: 'method-no-evidence' },
                    { relativePath: 'svc.js', line: 9, content: 'x.fn()', callerName: null, reason: 'ambiguous-binding' },
                ],
                callees: [],
                meta: { complete: true, skipped: 0, dynamicImports: 0, uncertain: 2, includeMethods: false }
            };
            const { text, expandable } = output.formatContext(ctx);
            assert.ok(text.includes('CALLERS — UNVERIFIED (2) — call or callable-reference syntax, no binding/receiver evidence:'),
                'Should render unverified tier header');
            assert.ok(text.includes('svc.js:4 [run]: m.fn() (method-no-evidence)'), 'Entry shows expression and reason');
            assert.ok(text.includes('(ambiguous-binding)'), 'Second entry shows its reason');
            assert.strictEqual(expandable.length, 2, 'Unverified entries are expandable');
        });

        it('identifies competing definitions once for same-name ambiguity', () => {
            const ctx = {
                function: 'send',
                file: 'lib/reply.js',
                startLine: 10,
                endLine: 20,
                callers: [],
                unverifiedCallers: [
                    { relativePath: 'route.js', line: 4, content: 'reply.send()',
                        reason: 'method-ambiguous', dispatchCandidates: 2 },
                    { relativePath: 'other.js', line: 9, content: 'res.send()',
                        reason: 'method-ambiguous', dispatchCandidates: 2 },
                ],
                ambiguityCandidates: {
                    name: 'send',
                    totalDefinitions: 2,
                    dispatchOwners: 2,
                    items: [
                        { handle: 'lib/reply.js:10:send', type: 'function',
                            owner: 'Reply', selected: true },
                        { handle: 'test/mock.js:3:send', type: 'function',
                            owner: 'reply', memberAssignment: true, selected: false },
                    ],
                    truncated: false,
                },
                callees: [],
                meta: { complete: false, uncertain: 2 },
            };
            const { text } = output.formatContext(ctx);
            assert.ok(text.includes('competing definitions (2; 2 dispatch owners):'));
            assert.ok(text.includes('lib/reply.js:10:send — function on Reply [selected target]'));
            assert.ok(text.includes(
                'test/mock.js:3:send — function on reply (member assignment)'));
            assert.ok(text.includes('(method-ambiguous — 2 dispatch owners)'));
            assert.strictEqual(text.match(/lib\/reply\.js:10:send/g).length, 1,
                'definition list renders once, not once per unverified site');

            const json = JSON.parse(output.formatContextJson(ctx));
            assert.strictEqual(json.data.ambiguityCandidates.totalDefinitions, 2);
            assert.strictEqual(json.data.ambiguityCandidates.items[0].selected, true);
        });

        it('caps unverified display at 10 with a +more hint, --all lifts it', () => {
            const mk = (i) => ({ relativePath: 'a.js', line: i + 1, content: `m.fn(${i})`, reason: 'method-no-evidence' });
            const ctx = {
                function: 'fn', file: 'a.js', startLine: 1, endLine: 3,
                callers: [], callees: [],
                unverifiedCallers: Array.from({ length: 13 }, (_, i) => mk(i)),
                meta: { complete: true, skipped: 0, dynamicImports: 0, uncertain: 13 }
            };
            const { text } = output.formatContext(ctx);
            assert.ok(text.includes('(+3 more unverified — use --all)'), 'Cap note shows remainder');
            const all = output.formatContext({ ...ctx, meta: { ...ctx.meta, all: true } });
            assert.ok(!all.text.includes('more unverified'), '--all lifts the cap');
            assert.ok(all.text.includes('m.fn(12)'), 'All entries rendered under --all');
        });

        it('groups named runtime-dispatch sites while preserving --all expansion', () => {
            const ctx = {
                function: 'name_long', file: 'defs.rs', startLine: 1, endLine: 3,
                callers: [], callees: [],
                unverifiedCallers: Array.from({ length: 4 }, (_, i) => ({
                    relativePath: 'help.rs',
                    line: i + 10,
                    content: 'flag.name_long()',
                    reason: 'possible-dispatch',
                    dispatchVia: 'Flag',
                    dispatchCandidates: 104,
                })),
                meta: { complete: true, skipped: 0, dynamicImports: 0, uncertain: 4 }
            };
            const { text, expandable } = output.formatContext(ctx);
            assert.ok(text.includes('CALLERS — RUNTIME DISPATCH (4 sites, 1 family)'));
            assert.ok(text.includes('via Flag: 4 sites; 1 of 104 implementations'));
            assert.ok(text.includes('(+2 more runtime-dispatch sites — use --all)'));
            assert.ok(!text.includes('CALLERS — UNVERIFIED'),
                'known runtime boundaries are not presented as actionable ambiguity');
            assert.strictEqual(expandable.length, 2, 'default view keeps two representative samples');

            const all = output.formatContext({ ...ctx, meta: { ...ctx.meta, all: true } });
            assert.ok(!all.text.includes('more runtime-dispatch sites'));
            assert.ok(all.text.includes('help.rs:13'));
            assert.strictEqual(all.expandable.length, 4);
        });

        it('groups compiler-dependent template overloads without hiding JSON sites', () => {
            const ctx = {
                function: 'copy', file: 'base.h', startLine: 10, endLine: 15,
                callers: [], callees: [],
                unverifiedCallers: Array.from({ length: 4 }, (_, i) => ({
                    relativePath: 'format.h',
                    line: i + 20,
                    content: 'copy<T>(begin, end, out)',
                    reason: 'overload-ambiguous',
                    uncertaintyClass: 'compile-time-dispatch',
                    dispatchFamily: 'copy template overload set',
                    dispatchCandidates: 3,
                })),
                meta: { complete: true, skipped: 0, dynamicImports: 0, uncertain: 4 }
            };
            const { text, expandable } = output.formatContext(ctx);
            assert.ok(text.includes(
                'CALLERS — COMPILE-TIME DISPATCH (4 sites, 1 family)'));
            assert.ok(text.includes(
                'copy template overload set: 4 sites; 3 candidate overloads'));
            assert.ok(text.includes(
                '(+2 more compile-time-dispatch sites — use --all)'));
            assert.ok(!text.includes('CALLERS — UNVERIFIED'),
                'compiler handoffs are not presented as human-resolvable ambiguity');
            assert.equal(expandable.length, 2);

            const json = JSON.parse(output.formatContextJson(ctx));
            assert.equal(json.data.unverifiedCallers.length, 4,
                'the raw audit surface retains every source site');
            assert.equal(
                json.data.unverifiedCallers[0].uncertaintyClass,
                'compile-time-dispatch');
            assert.equal(
                json.data.unverifiedCallers[0].dispatchFamily,
                'copy template overload set');
        });

        it('renders ACCOUNT line and unparsed WARNING from meta.account', () => {
            const ctx = {
                function: 'fn', file: 'a.js', startLine: 1, endLine: 3,
                callers: [], callees: [],
                meta: {
                    complete: true, skipped: 0, dynamicImports: 0, uncertain: 0,
                    account: {
                        symbol: 'fn', groundTotal: 7, fileCount: 3,
                        confirmed: 2, unverified: 1,
                        nonCall: { imports: 1, definitions: 1, references: 0, unclassifiedText: 1, total: 3 },
                        excluded: { total: 0, byReason: {} },
                        unparsed: { fileCount: 1, lines: 1, files: ['legacy/old-parser.js'] },
                        unreadableFiles: [],
                        beyondText: { count: 1, sample: [] },
                        unaccounted: 0, conserved: true,
                    }
                }
            };
            const { text } = output.formatContext(ctx);
            assert.ok(text.includes('ACCOUNT: "fn" occurs on 7 lines in 3 files: 2 confirmed, 1 unverified, 3 non-call (1 import, 1 definition, 0 reference, 1 other-text), 0 other-target, 0 unaccounted (+1 beyond-text caller)'),
                `ACCOUNT line exact format: ${text}`);
            assert.ok(text.includes('CONTRACT: degraded; see WARNING'),
                `CONTRACT line explains the guarantee boundary: ${text}`);
            assert.ok(text.includes('WARNING: 1 unparsed file contains "fn" (1 line, NOT analyzed): legacy/old-parser.js'),
                'Unparsed warning rendered');
            assert.ok(text.includes('NON-CALL OCCURRENCES: 3 (1 imports, 1 definitions, 0 references, 1 other-text)'),
                'Non-call summary rendered');
        });

        it('dynamic imports note still renders; uncertain note superseded by tier section', () => {
            const ctx = {
                function: 'fn',
                file: 'a.js',
                startLine: 1,
                endLine: 3,
                callers: [],
                callees: [],
                meta: { complete: true, skipped: 0, dynamicImports: 2, uncertain: 3, includeMethods: true }
            };
            const { text } = output.formatContext(ctx);
            assert.ok(text.includes('2 dynamic import(s)'), 'Should show dynamic import count');
            assert.ok(!text.includes('uncertain call(s) skipped'), 'Uncertain note superseded by UNVERIFIED tier');
        });

    });

    // ────────────────────────────────────────────────────────────────────────
    // 3. formatUsages
    // ────────────────────────────────────────────────────────────────────────

    describe('formatUsages', () => {

        it('formats usages with all sections', () => {
            const usages = [
                { relativePath: 'src/parser.js', line: 10, startLine: 10, isDefinition: true, usageType: 'definition', signature: 'parse(input)' },
                { relativePath: 'src/main.js', line: 20, isDefinition: false, usageType: 'call', content: 'parse(data)' },
                { relativePath: 'src/app.js', line: 5, isDefinition: false, usageType: 'call', content: 'parse(config)' },
                { relativePath: 'src/index.js', line: 1, isDefinition: false, usageType: 'import', content: "const { parse } = require('./parser')" },
                { relativePath: 'src/helper.js', line: 15, isDefinition: false, usageType: 'reference', content: 'const fn = parse' }
            ];
            const text = output.formatUsages(usages, 'parse');

            assert.ok(text.includes('Usages of "parse" (syntax-classified):'), 'Should show header with name and classification basis');
            assert.ok(text.includes('1 definitions'), 'Should count definitions');
            assert.ok(text.includes('2 calls'), 'Should count calls');
            assert.ok(text.includes('1 imports'), 'Should count imports');
            assert.ok(text.includes('1 references'), 'Should count references');
            assert.ok(text.includes('DEFINITIONS:'), 'Should have definitions section');
            assert.ok(text.includes('src/parser.js:10'), 'Should show definition location');
            assert.ok(text.includes('CALLS:'), 'Should have calls section');
            assert.ok(text.includes('parse(data)'), 'Should show call content');
            assert.ok(text.includes('IMPORTS:'), 'Should have imports section');
            assert.ok(text.includes('REFERENCES:'), 'Should have references section');
        });

        it('omits empty sections', () => {
            const usages = [
                { relativePath: 'src/main.js', line: 20, isDefinition: false, usageType: 'call', content: 'parse(data)' }
            ];
            const text = output.formatUsages(usages, 'parse');
            assert.ok(text.includes('CALLS:'), 'Should have calls section');
            assert.ok(!text.includes('DEFINITIONS:'), 'Should not have definitions section');
            assert.ok(!text.includes('IMPORTS:'), 'Should not have imports section');
            assert.ok(!text.includes('REFERENCES:'), 'Should not have references section');
        });

        it('includes context lines when present', () => {
            const usages = [
                {
                    relativePath: 'src/main.js', line: 20, isDefinition: false, usageType: 'call',
                    content: 'parse(data)',
                    before: ['const data = loadFile();'],
                    after: ['console.log(result);']
                }
            ];
            const text = output.formatUsages(usages, 'parse');
            assert.ok(text.includes('const data = loadFile()'), 'Should include before context');
            assert.ok(text.includes('console.log(result)'), 'Should include after context');
        });

    });

    // ────────────────────────────────────────────────────────────────────────
    // 4. formatFind
    // ────────────────────────────────────────────────────────────────────────

    describe('formatFind', () => {

        it('returns not found message for empty results', () => {
            const text = output.formatFind([], 'missing');
            assert.ok(text.includes('No symbols found for "missing"'), 'Should show not found');
        });

        it('formats found symbols with usage counts', () => {
            const symbols = [
                { name: 'parseJSON', relativePath: 'src/parser.js', startLine: 10, params: 'input', usageCount: 12 },
                { name: 'parseXML', relativePath: 'src/xml.js', startLine: 5, params: 'data, options', usageCount: 3 }
            ];
            const text = output.formatFind(symbols, 'parse');

            assert.ok(text.includes('Found 2 match(es) for "parse"'), 'Should show match count');
            assert.ok(text.includes('src/parser.js:10'), 'Should show first file location');
            assert.ok(text.includes('parseJSON(input)'), 'Should show first signature');
            assert.ok(text.includes('12 usages'), 'Should show usage count');
            assert.ok(text.includes('src/xml.js:5'), 'Should show second file location');
        });

        it('shows hidden count when results exceed limit', () => {
            const symbols = [];
            for (let i = 0; i < 15; i++) {
                symbols.push({ name: `fn${i}`, relativePath: `file${i}.js`, startLine: 1, params: '', usageCount: i });
            }
            const text = output.formatFind(symbols, 'fn');
            assert.ok(text.includes('showing top 10'), 'Should indicate truncation at default limit');
            assert.ok(text.includes('5 more result(s)'), 'Should show hidden count');
        });

        it('respects custom top parameter', () => {
            const symbols = [
                { name: 'a', relativePath: 'a.js', startLine: 1, params: '', usageCount: 5 },
                { name: 'b', relativePath: 'b.js', startLine: 1, params: '', usageCount: 3 },
                { name: 'c', relativePath: 'c.js', startLine: 1, params: '', usageCount: 1 }
            ];
            const text = output.formatFind(symbols, 'fn', 2);
            assert.ok(text.includes('showing top 2'), 'Should show top 2');
            assert.ok(text.includes('1 more result(s)'), 'Should show 1 hidden');
        });

        it('formats usageCounts breakdown when available', () => {
            const symbols = [
                {
                    name: 'handler', relativePath: 'api.js', startLine: 1, params: 'req',
                    usageCounts: { total: 10, calls: 6, definitions: 1, imports: 2, references: 1 }
                }
            ];
            const text = output.formatFind(symbols, 'handler');
            assert.ok(text.includes('10 usages:'), 'Should show total usages');
            assert.ok(text.includes('6 calls'), 'Should show calls breakdown');
            assert.ok(text.includes('2 imports'), 'Should show imports breakdown');
        });

        it('labels fast find counts as activity when references were not counted', () => {
            const text = output.formatFindDetailed([
                {
                    name: 'parse',
                    relativePath: 'src/a.js',
                    startLine: 1,
                    endLine: 1,
                    type: 'function',
                    params: '',
                    usageCounts: {
                        total: 4,
                        calls: 2,
                        definitions: 1,
                        imports: 1,
                        references: 0,
                        complete: false,
                    },
                },
            ], 'parse');
            assert.match(text, /4 indexed activity/);
            assert.match(text, /references not counted — use usages/);
            assert.doesNotMatch(text, /4 usages/);
        });

    });

    // ────────────────────────────────────────────────────────────────────────
    // 5. formatSmart
    // ────────────────────────────────────────────────────────────────────────

    describe('formatSmart', () => {

        it('returns "Function not found." for null input', () => {
            const text = output.formatSmart(null);
            assert.strictEqual(text, 'Function not found.');
        });

        it('formats main function with dependencies', () => {
            const smart = {
                target: {
                    name: 'processOrder',
                    file: 'src/orders.js',
                    startLine: 20,
                    code: 'function processOrder(order) {\n  validate(order);\n  return save(order);\n}'
                },
                dependencies: [
                    { name: 'validate', weight: 'core', relativePath: 'src/validator.js', startLine: 5, code: 'function validate(obj) { return true; }' },
                    { name: 'save', weight: 'utility', relativePath: 'src/db.js', startLine: 10, code: 'function save(data) { db.insert(data); }' }
                ],
                meta: { dynamicImports: 0, uncertain: 0 }
            };
            const text = output.formatSmart(smart);

            assert.ok(text.includes('processOrder (src/orders.js:20)'), 'Should show target header');
            assert.ok(text.includes('function processOrder(order)'), 'Should include main function code');
            assert.ok(text.includes('DEPENDENCIES'), 'Should show dependencies section');
            assert.ok(text.includes('// validate [core] (src/validator.js:5)'), 'Should show dependency header with weight');
            assert.ok(text.includes('function validate(obj)'), 'Should include dependency code');
            assert.ok(text.includes('// save [utility] (src/db.js:10)'), 'Should show second dependency');
        });

        it('formats function with no dependencies', () => {
            const smart = {
                target: {
                    name: 'helper',
                    file: 'src/utils.js',
                    startLine: 1,
                    code: 'function helper() { return 42; }'
                },
                dependencies: [],
                meta: { dynamicImports: 0, uncertain: 0 }
            };
            const text = output.formatSmart(smart);
            assert.ok(text.includes('helper (src/utils.js:1)'), 'Should show target');
            assert.ok(text.includes('function helper()'), 'Should show code');
            assert.ok(!text.includes('DEPENDENCIES'), 'Should not show dependencies section');
        });

        it('includes types section when present', () => {
            const smart = {
                target: {
                    name: 'fn',
                    file: 'a.ts',
                    startLine: 1,
                    code: 'function fn(x: Config): void {}'
                },
                dependencies: [],
                types: [
                    { name: 'Config', relativePath: 'types.ts', startLine: 5, code: 'interface Config { key: string; }' }
                ],
                meta: { dynamicImports: 0, uncertain: 0 }
            };
            const text = output.formatSmart(smart);
            assert.ok(text.includes('TYPES'), 'Should show types section');
            assert.ok(text.includes('// Config (types.ts:5)'), 'Should show type header');
            assert.ok(text.includes('interface Config'), 'Should show type code');
        });

        it('shows meta notes for uncertain and dynamic imports', () => {
            const smart = {
                target: { name: 'fn', file: 'a.js', startLine: 1, code: 'function fn() {}' },
                dependencies: [],
                meta: { dynamicImports: 2, uncertain: 1 }
            };
            const text = output.formatSmart(smart);
            assert.ok(text.includes('2 dynamic import(s)'), 'Should show dynamic imports note');
            assert.ok(text.includes('1 uncertain call(s) skipped'), 'Should show uncertain note');
        });

    });

    // ────────────────────────────────────────────────────────────────────────
    // 6. formatImpact
    // ────────────────────────────────────────────────────────────────────────

    describe('formatImpact', () => {

        it('returns "Function not found." for null input', () => {
            const text = output.formatImpact(null);
            assert.strictEqual(text, 'Function not found.');
        });

        it('formats impact with call sites grouped by file', () => {
            const impact = {
                function: 'saveUser',
                file: 'src/db.js',
                startLine: 15,
                signature: 'saveUser(user)',
                totalCallSites: 3,
                byFile: [
                    {
                        file: 'src/api.js',
                        count: 2,
                        sites: [
                            { line: 20, callerName: 'createUser', expression: 'saveUser(newUser)', args: ['newUser'] },
                            { line: 45, callerName: 'updateUser', expression: 'saveUser(updatedUser)', args: ['updatedUser'] }
                        ]
                    },
                    {
                        file: 'src/admin.js',
                        count: 1,
                        sites: [
                            { line: 10, callerName: 'bulkImport', expression: 'saveUser(record)' }
                        ]
                    }
                ],
                patterns: { constantArgs: 0, variableArgs: 3, awaitedCalls: 0, chainedCalls: 0, spreadCalls: 0 }
            };
            const text = output.formatImpact(impact);

            assert.ok(text.includes('Impact analysis for saveUser'), 'Should show header');
            assert.ok(text.includes('src/db.js:15'), 'Should show definition location');
            assert.ok(text.includes('saveUser(user)'), 'Should show signature');
            assert.ok(text.includes('CALL SITES: 3'), 'Should show total call sites');
            assert.ok(text.includes('Files affected: 2'), 'Should show affected file count');
            assert.ok(text.includes('3 with variables'), 'Should show variable args pattern');
            assert.ok(text.includes('BY FILE:'), 'Should have by-file section');
            assert.ok(text.includes('src/api.js (2 calls)'), 'Should show file group');
            assert.ok(text.includes('[createUser]'), 'Should show caller name');
            assert.ok(text.includes('saveUser(newUser)'), 'Should show expression');
            assert.ok(text.includes('args: newUser'), 'Should show args');
            assert.ok(text.includes('src/admin.js (1 calls)'), 'Should show second file group');
        });

        it('formats impact without patterns when all zero', () => {
            const impact = {
                function: 'fn',
                file: 'a.js',
                startLine: 1,
                signature: 'fn()',
                totalCallSites: 1,
                byFile: [
                    { file: 'b.js', count: 1, sites: [{ line: 5, callerName: null, expression: 'fn()' }] }
                ],
                patterns: { constantArgs: 0, variableArgs: 0, awaitedCalls: 0, chainedCalls: 0, spreadCalls: 0 }
            };
            const text = output.formatImpact(impact);
            assert.ok(!text.includes('Patterns:'), 'Should not show patterns when all zero');
        });

        it('every unverified list of an impact answer takes its rows from top and all', () => {
            const sites = (count, extra) => Array.from({ length: count }, (_, i) =>
                ({ file: 'u.ts', line: i + 1, expression: `site${i}`, reason: 'ambiguous-type', ...extra }));
            const impact = {
                function: 'Box', file: 'a.ts', startLine: 1, signature: 'class Box', totalCallSites: 0, byFile: [],
                patterns: { constantArgs: 0, variableArgs: 0, awaitedCalls: 0, chainedCalls: 0, spreadCalls: 0 },
                unverifiedSites: sites(12, { reason: 'method-ambiguous' }),
                typeReferences: { confirmedCount: 0, unverifiedCount: 13, byFile: [], unverifiedSites: sites(13, { kind: 'type' }) },
                valueAccesses: { confirmedCount: 0, unverifiedCount: 14, byFile: [],
                    unverifiedSites: sites(14, { accessKind: 'read' }) },
            };
            const count = (text, pattern) => text.split('\n').filter(line => pattern.test(line)).length;
            const byDefault = output.formatImpact(impact, { compact: true });
            assert.equal(count(byDefault, /^ {2}u\.ts:\d+/), 30, 'ten rows of each list');
            assert.ok(byDefault.includes('(+2 more unverified — use --all)'));
            assert.ok(byDefault.includes('(+3 more unverified — use --all)'));
            assert.ok(byDefault.includes('(+4 more unverified — use --all)'));
            const top = output.formatImpact(impact, { compact: true, top: 2, allHint: 'use all=true' });
            assert.equal(count(top, /^ {2}u\.ts:\d+/), 6);
            assert.ok(top.includes('(+10 more unverified — use all=true)'));
            const all = output.formatImpact(impact, { compact: true, all: true });
            assert.equal(count(all, /^ {2}u\.ts:\d+/), 39);
            assert.ok(!all.includes('more unverified'));
        });

        it('the remaining call sites of a deleted function take their rows from top and all', () => {
            const result = {
                base: 'HEAD', summary: {}, functions: [], newFunctions: [], moduleLevelChanges: [],
                deletedFunctions: [{ name: 'gone', relativePath: 'a.js', startLine: 3,
                    remainingCallSites: Array.from({ length: 12 }, (_, i) =>
                        ({ relativePath: 'b.js', line: i + 1, content: `gone(${i})` })) }],
            };
            const count = text => text.split('\n').filter(line => /^ {4}b\.js:\d+/.test(line)).length;
            assert.equal(count(output.formatDiffImpact(result)), 10);
            assert.ok(output.formatDiffImpact(result).includes('... and 2 more'));
            assert.equal(count(output.formatDiffImpact(result, { top: 4 })), 4);
            assert.equal(count(output.formatDiffImpact(result, { all: true })), 12);
        });

    });

    // ────────────────────────────────────────────────────────────────────────
    // 7. formatDiffImpact
    // ────────────────────────────────────────────────────────────────────────

    describe('formatDiffImpact', () => {

        it('returns "No diff data." for null input', () => {
            const text = output.formatDiffImpact(null);
            assert.strictEqual(text, 'No diff data.');
        });

        it('formats diff impact with modified, new, and deleted functions', () => {
            const result = {
                base: 'HEAD',
                summary: {
                    modifiedFunctions: 1,
                    deletedFunctions: 1,
                    newFunctions: 1,
                    totalCallSites: 5,
                    affectedFiles: 3
                },
                functions: [
                    {
                        name: 'processData',
                        relativePath: 'src/app.js',
                        startLine: 10,
                        signature: 'processData(input)',
                        addedLines: [12, 13],
                        deletedLines: [11],
                        callers: [
                            { relativePath: 'src/main.js', line: 20, callerName: 'main', content: 'processData(data)' }
                        ]
                    }
                ],
                newFunctions: [
                    { name: 'validateInput', relativePath: 'src/validate.js', startLine: 5, signature: 'validateInput(data)' }
                ],
                deletedFunctions: [
                    { name: 'oldHelper', relativePath: 'src/old.js', startLine: 1 }
                ],
                moduleLevelChanges: [
                    { relativePath: 'src/config.js', addedLines: [1, 2, 3], deletedLines: [] }
                ]
            };
            const text = output.formatDiffImpact(result);

            assert.ok(text.includes('Diff Impact Analysis (vs HEAD)'), 'Should show header with base');
            assert.ok(text.includes('1 modified'), 'Should mention modified count');
            assert.ok(text.includes('1 deleted'), 'Should mention deleted count');
            assert.ok(text.includes('1 new'), 'Should mention new count');
            assert.ok(text.includes('5 call sites'), 'Should mention call sites');

            // Modified
            assert.ok(text.includes('MODIFIED FUNCTIONS:'), 'Should have modified section');
            assert.ok(text.includes('processData'), 'Should show modified function name');
            assert.ok(text.includes('Added at lines:'), 'Should show added line locations');
            assert.ok(text.includes('Deleted at old lines:'), 'Should show deleted line locations');
            assert.ok(text.includes('Callers (1):'), 'Should show callers');
            assert.ok(text.includes('src/main.js:20'), 'Should show caller location');

            // New
            assert.ok(text.includes('NEW FUNCTIONS:'), 'Should have new section');
            assert.ok(text.includes('validateInput'), 'Should show new function name');

            // Deleted
            assert.ok(text.includes('DELETED FUNCTIONS:'), 'Should have deleted section');
            assert.ok(text.includes('oldHelper'), 'Should show deleted function name');

            // Module-level
            assert.ok(text.includes('MODULE-LEVEL CHANGES:'), 'Should have module-level section');
            assert.ok(text.includes('src/config.js'), 'Should show changed config file');
            assert.ok(text.includes('+3 lines'), 'Should show added lines count');
        });

        it('omits sections when empty', () => {
            const result = {
                base: 'main',
                summary: { modifiedFunctions: 1, deletedFunctions: 0, newFunctions: 0, totalCallSites: 0, affectedFiles: 0 },
                functions: [
                    {
                        name: 'fn',
                        relativePath: 'a.js',
                        startLine: 1,
                        signature: 'fn()',
                        addedLines: [2],
                        deletedLines: [],
                        callers: []
                    }
                ],
                newFunctions: [],
                deletedFunctions: [],
                moduleLevelChanges: []
            };
            const text = output.formatDiffImpact(result);
            assert.ok(text.includes('MODIFIED FUNCTIONS:'), 'Should show modified section');
            assert.ok(!text.includes('NEW FUNCTIONS:'), 'Should not show new functions section');
            assert.ok(!text.includes('DELETED FUNCTIONS:'), 'Should not show deleted section');
            assert.ok(!text.includes('MODULE-LEVEL CHANGES:'), 'Should not show module-level section');
            // v4 tiered contract: zero confirmed callers ≠ none exist — wording
            // says "none confirmed" (unverified candidates render separately).
            assert.ok(text.includes('Callers: none confirmed'), 'Should say no confirmed callers');
        });

    });

    // ────────────────────────────────────────────────────────────────────────
    // 8. formatRelated
    // ────────────────────────────────────────────────────────────────────────

    describe('formatRelated', () => {

        it('returns "Function not found." for null input', () => {
            const text = output.formatRelated(null);
            assert.strictEqual(text, 'Function not found.');
        });

        it('formats related with all sections', () => {
            const related = {
                target: { name: 'parseJSON', file: 'src/parser.js', line: 10 },
                sameFile: [
                    { name: 'parseXML', line: 30, params: 'data' },
                    { name: 'parseCSV', line: 50, params: 'data, delimiter' }
                ],
                similarNames: [
                    { name: 'parseYAML', file: 'src/yaml.js', line: 5, sharedParts: ['parse'] }
                ],
                sharedCallers: [
                    { name: 'formatJSON', file: 'src/format.js', line: 15, sharedCallerCount: 3 }
                ],
                sharedCallees: [
                    { name: 'validate', file: 'src/validator.js', line: 1, sharedCalleeCount: 2 }
                ]
            };
            const text = output.formatRelated(related);

            assert.ok(text.includes('Related to parseJSON'), 'Should show header');
            assert.ok(text.includes('src/parser.js:10'), 'Should show target location');

            // Same file
            assert.ok(text.includes('SAME FILE (2):'), 'Should show same file section');
            assert.ok(text.includes('parseXML(data)'), 'Should show same-file function');
            assert.ok(text.includes('parseCSV(data, delimiter)'), 'Should show second function with params');

            // Similar names
            assert.ok(text.includes('SIMILAR NAMES (1):'), 'Should show similar names section');
            assert.ok(text.includes('parseYAML'), 'Should show similar name');
            assert.ok(text.includes('shared: parse'), 'Should show shared parts');

            // Shared callers
            assert.ok(text.includes('CALLED BY SAME FUNCTIONS (1):'), 'Should show shared callers');
            assert.ok(text.includes('formatJSON'), 'Should show shared caller name');
            assert.ok(text.includes('3 shared callers'), 'Should show shared count');

            // Shared callees
            assert.ok(text.includes('CALLS SAME FUNCTIONS (1):'), 'Should show shared callees');
            assert.ok(text.includes('validate'), 'Should show shared callee name');
        });

        it('omits empty sections', () => {
            const related = {
                target: { name: 'fn', file: 'a.js', line: 1 },
                sameFile: [],
                similarNames: [],
                sharedCallers: [],
                sharedCallees: []
            };
            const text = output.formatRelated(related);
            assert.ok(text.includes('Related to fn'), 'Should show header');
            assert.ok(!text.includes('SAME FILE'), 'Should not show empty same file');
            assert.ok(!text.includes('SIMILAR NAMES'), 'Should not show empty similar names');
            assert.ok(!text.includes('CALLED BY SAME'), 'Should not show empty shared callers');
            assert.ok(!text.includes('CALLS SAME'), 'Should not show empty shared callees');
        });

        it('shows truncation hint when same file exceeds limit', () => {
            const sameFile = [];
            for (let i = 0; i < 12; i++) {
                sameFile.push({ name: `fn${i}`, line: i + 1 });
            }
            const related = {
                target: { name: 'main', file: 'a.js', line: 1 },
                sameFile,
                similarNames: [],
                sharedCallers: [],
                sharedCallees: []
            };
            const text = output.formatRelated(related);
            assert.ok(text.includes('... and 4 more'), 'Should show truncation (12 - 8 default = 4 more)');
            assert.ok(text.includes('truncated'), 'Should indicate truncation');
        });

        it('shows all with all option', () => {
            const sameFile = [];
            for (let i = 0; i < 12; i++) {
                sameFile.push({ name: `fn${i}`, line: i + 1 });
            }
            const related = {
                target: { name: 'main', file: 'a.js', line: 1 },
                sameFile,
                similarNames: [],
                sharedCallers: [],
                sharedCallees: []
            };
            const text = output.formatRelated(related, { all: true });
            assert.ok(!text.includes('... and'), 'Should not truncate with --all');
            assert.ok(text.includes('fn11'), 'Should show last function');
        });

    });

});

// ============================================================================
// NEW: Additional Formatter Coverage
// ============================================================================

describe('Additional Formatter Coverage', () => {

    // --- formatFn ---
    describe('formatFn', () => {
        it('formats function with location and code', () => {
            const match = { relativePath: 'src/utils.js', startLine: 10, endLine: 15, name: 'helper', params: 'x, y' };
            const code = 'function helper(x, y) {\n  return x + y;\n}';
            const text = output.formatFn(match, code);
            assert.ok(text.includes('src/utils.js:10'), 'Should show file:line');
            assert.ok(text.includes('10-'), 'Should show line range');
            assert.ok(text.includes('helper(x, y)'), 'Should show function signature');
            assert.ok(text.includes('function helper(x, y)'), 'Should include code');
        });
    });

    // --- formatClass ---
    describe('formatClass', () => {
        it('formats class with location and code', () => {
            const cls = { relativePath: 'src/model.js', file: '/abs/src/model.js', startLine: 5, endLine: 20, type: 'class', name: 'User' };
            const code = 'class User {\n  constructor() {}\n}';
            const text = output.formatClass(cls, code);
            assert.ok(text.includes('src/model.js:5'), 'Should show file:line');
            assert.ok(text.includes('5-'), 'Should show line range');
            assert.ok(text.includes('class User'), 'Should include class signature and code');
        });

        it('falls back to file when relativePath missing', () => {
            const cls = { file: '/abs/src/model.js', startLine: 1, endLine: 10, type: 'class', name: 'Foo' };
            const text = output.formatClass(cls, 'class Foo {}');
            assert.ok(text.includes('/abs/src/model.js:1'), 'Should fall back to file');
        });
    });

    // --- formatApi ---
    describe('formatApi', () => {
        it('formats project API with grouped symbols', () => {
            const symbols = [
                { file: 'src/a.js', name: 'foo', type: 'function', startLine: 1, endLine: 5, signature: 'function foo()' },
                { file: 'src/a.js', name: 'bar', type: 'function', startLine: 10, endLine: 15, signature: 'function bar(x)' },
                { file: 'src/b.js', name: 'Baz', type: 'class', startLine: 1, endLine: 20, signature: 'class Baz' }
            ];
            const text = output.formatApi(symbols);
            assert.ok(text.includes('Project API'), 'Should have project header');
            assert.ok(text.includes('src/a.js'), 'Should group by file');
            assert.ok(text.includes('src/b.js'), 'Should show second file');
            assert.ok(text.includes('1-') && text.includes('5]'), 'Should show line ranges');
        });

        it('formats file-scoped API', () => {
            const symbols = [{ file: 'lib.js', name: 'init', type: 'function', startLine: 1, endLine: 3 }];
            const text = output.formatApi(symbols, 'lib.js');
            assert.ok(text.includes('Exports from lib.js'), 'Should mention file path in header');
        });

        it('returns none found for empty symbols', () => {
            const text = output.formatApi([]);
            assert.ok(text.includes('(none found)'), 'Should say none found');
        });

        it('dedupes TS overload entries with identical name+signature', () => {
            // TypeScript overloads emit one symbol per overload declaration with
            // identical signatures. They should collapse to a single rendered line.
            const symbols = [
                { file: 'src/foo.ts', name: 'foo', type: 'function', startLine: 1, endLine: 1, signature: 'function foo(a: string): void' },
                { file: 'src/foo.ts', name: 'foo', type: 'function', startLine: 2, endLine: 2, signature: 'function foo(a: string): void' },
                { file: 'src/foo.ts', name: 'foo', type: 'function', startLine: 3, endLine: 7, signature: 'function foo(a: string): void' },
                { file: 'src/foo.ts', name: 'bar', type: 'function', startLine: 10, endLine: 12, signature: 'function bar(): number' }
            ];
            const text = output.formatApi(symbols);
            // Only one foo line and one bar line should render
            const fooMatches = text.match(/function foo\(a: string\): void/g) || [];
            assert.strictEqual(fooMatches.length, 1, 'Should collapse 3 identical foo overloads to 1');
            assert.ok(text.includes('function bar(): number'), 'Should still show bar');
        });

        it('formatApiJson dedupes TS overload entries', () => {
            const symbols = [
                { file: 'src/foo.ts', relativePath: 'src/foo.ts', name: 'foo', type: 'function', startLine: 1, endLine: 1, signature: 'function foo(a: string): void' },
                { file: 'src/foo.ts', relativePath: 'src/foo.ts', name: 'foo', type: 'function', startLine: 2, endLine: 2, signature: 'function foo(a: string): void' },
                { file: 'src/foo.ts', relativePath: 'src/foo.ts', name: 'foo', type: 'function', startLine: 3, endLine: 7, signature: 'function foo(a: string): void' }
            ];
            const json = JSON.parse(output.formatApiJson(symbols));
            assert.strictEqual(json.data.exportCount, 1, 'Should dedup count');
            assert.strictEqual(json.data.exports.length, 1, 'Should dedup exports array');
        });
    });

    // --- formatFileExports overload dedup ---
    describe('formatFileExports overload dedup', () => {
        it('dedupes TS overload entries with identical signatures', () => {
            const exports = [
                { name: 'parse', startLine: 1, endLine: 1, signature: 'function parse(input: string): Foo' },
                { name: 'parse', startLine: 2, endLine: 2, signature: 'function parse(input: string): Foo' },
                { name: 'parse', startLine: 3, endLine: 10, signature: 'function parse(input: string): Foo' },
                { name: 'helper', startLine: 12, endLine: 14, signature: 'function helper(): void' }
            ];
            const text = output.formatFileExports(exports, 'lib.ts');
            const parseMatches = text.match(/function parse\(input: string\): Foo/g) || [];
            assert.strictEqual(parseMatches.length, 1, 'Should collapse 3 identical parse overloads to 1');
            assert.ok(text.includes('function helper(): void'), 'Should still show helper');
        });

        it('formatFileExportsJson dedupes overloads', () => {
            const exports = [
                { name: 'parse', startLine: 1, endLine: 1, signature: 'function parse(s: string): Foo' },
                { name: 'parse', startLine: 2, endLine: 2, signature: 'function parse(s: string): Foo' }
            ];
            const json = JSON.parse(output.formatFileExportsJson(exports, 'lib.ts'));
            assert.strictEqual(json.data.exports.length, 1, 'Should dedup overload entries');
        });
    });

    // --- formatTypedef ---
    describe('formatTypedef', () => {
        it('formats type definitions with usage count', () => {
            const types = [
                { relativePath: 'types.ts', startLine: 10, type: 'interface', name: 'Config', usageCount: 5, code: 'interface Config { port: number; }' }
            ];
            const text = output.formatTypedef(types, 'Config');
            assert.ok(text.includes('Type definitions for "Config"'), 'Should show query name');
            assert.ok(text.includes('types.ts:10'), 'Should show location');
            assert.ok(text.includes('interface'), 'Should show type kind');
            assert.ok(text.includes('5 usages'), 'Should show usage count');
            assert.ok(text.includes('interface Config'), 'Should include code');
        });

        it('shows zero usage count', () => {
            const types = [{ relativePath: 'a.ts', startLine: 1, type: 'type', name: 'X', usageCount: 0 }];
            const text = output.formatTypedef(types, 'X');
            assert.ok(text.includes('0 usages'), 'Should show 0 usages');
        });

        it('returns none found for empty', () => {
            const text = output.formatTypedef([], 'Missing');
            assert.ok(text.includes('(none found)'), 'Should say none found');
        });
    });

    // --- formatStats ---
    describe('formatStats', () => {
        it('formats project stats with language and type breakdown', () => {
            const stats = {
                root: '/project',
                files: 10,
                symbols: 50,
                buildTime: 123,
                byLanguage: { javascript: { files: 8, lines: 500, symbols: 40 }, python: { files: 2, lines: 100, symbols: 10 } },
                byType: { function: 30, class: 10, variable: 10 }
            };
            const text = output.formatStats(stats);
            assert.ok(text.includes('PROJECT STATISTICS'), 'Should have header');
            assert.ok(text.includes('10'), 'Should show file count');
            assert.ok(text.includes('50'), 'Should show symbol count');
            assert.ok(text.includes('javascript'), 'Should show language');
            assert.ok(text.includes('python'), 'Should show second language');
            assert.ok(text.includes('function'), 'Should show type');
        });

        it('includes function line counts when present', () => {
            const stats = {
                root: '/p',
                files: 1,
                symbols: 2,
                buildTime: 10,
                byLanguage: { javascript: { files: 1, lines: 100, symbols: 2 } },
                byType: { function: 2 },
                functions: [
                    { file: 'a.js', startLine: 1, name: 'big', lines: 50 },
                    { file: 'a.js', startLine: 60, name: 'small', lines: 10 }
                ]
            };
            const text = output.formatStats(stats);
            assert.ok(text.includes('big'), 'Should show function name');
            assert.ok(text.includes('50'), 'Should show line count');
        });
    });

    // --- formatImports ---
    describe('formatImports', () => {
        it('formats internal and external imports', () => {
            const imports = [
                { isExternal: false, isDynamic: false, module: './utils', resolved: 'src/utils.js', names: ['helper'] },
                { isExternal: true, isDynamic: false, module: 'lodash', names: ['map', 'filter'] }
            ];
            const text = output.formatImports(imports, 'src/index.js');
            assert.ok(text.includes('Imports in src/index.js'), 'Should show file header');
            assert.ok(text.includes('INTERNAL'), 'Should have internal section');
            assert.ok(text.includes('EXTERNAL'), 'Should have external section');
            assert.ok(text.includes('src/utils.js'), 'Should show resolved path');
            assert.ok(text.includes('lodash'), 'Should show external module');
        });

        it('formats dynamic imports', () => {
            const imports = [
                { isExternal: false, isDynamic: true, module: '', names: [] }
            ];
            const text = output.formatImports(imports, 'a.js');
            assert.ok(text.includes('DYNAMIC'), 'Should have dynamic section');
        });

        it('handles file-not-found error', () => {
            const text = output.formatImports({ error: 'file-not-found', filePath: 'missing.js' }, 'missing.js');
            assert.ok(text.includes('not found') || text.includes('Error'), 'Should show error');
        });
    });

    // --- formatExporters ---
    describe('formatExporters', () => {
        it('formats list of importing files', () => {
            const exporters = [
                { file: 'src/a.js', importLine: 5 },
                { file: 'src/b.js', importLine: 12 }
            ];
            const text = output.formatExporters(exporters, 'src/utils.js');
            assert.ok(text.includes('src/utils.js'), 'Should mention target file');
            assert.ok(text.includes('src/a.js'), 'Should list importer');
            assert.ok(text.includes('src/b.js'), 'Should list second importer');
        });

        it('returns none found for empty', () => {
            const text = output.formatExporters([], 'lonely.js');
            assert.ok(text.includes('(none found)'), 'Should say none found');
        });

        it('handles file-not-found error', () => {
            const text = output.formatExporters({ error: 'file-not-found', filePath: 'x.js' }, 'x.js');
            assert.ok(text.includes('not found') || text.includes('Error'), 'Should show error');
        });
    });

    // --- formatFileExports ---
    describe('formatFileExports', () => {
        it('formats export list with signatures', () => {
            const exports = [
                { startLine: 1, endLine: 5, name: 'parse', signature: 'function parse(code)' },
                { startLine: 10, endLine: 12, name: 'VERSION' }
            ];
            const text = output.formatFileExports(exports, 'lib.js');
            assert.ok(text.includes('Exports from lib.js'), 'Should show header');
            assert.ok(text.includes('1-') && text.includes('5]'), 'Should show line range');
            assert.ok(text.includes('function parse(code)'), 'Should show signature');
            assert.ok(text.includes('VERSION'), 'Should show name fallback');
        });

        it('returns no exports for empty', () => {
            const text = output.formatFileExports([], 'empty.js');
            assert.ok(text.includes('No exports found'), 'Should say no exports');
        });

        it('handles file-not-found error', () => {
            const text = output.formatFileExports({ error: 'file-not-found', filePath: 'x.js' }, 'x.js');
            assert.ok(text.includes('not found') || text.includes('Error'), 'Should show error');
        });
    });

    // --- formatToc ---
    describe('formatToc', () => {
        it('formats compact toc with totals and files', () => {
            const toc = {
                totals: { files: 3, lines: 300, functions: 15, classes: 2, state: 1 },
                files: [
                    { file: 'a.js', lines: 150, functions: 10, classes: 1, state: 0 },
                    { file: 'b.js', lines: 100, functions: 3, classes: 1, state: 1 },
                    { file: 'c.js', lines: 50, functions: 2, classes: 0, state: 0 }
                ]
            };
            const text = output.formatToc(toc);
            assert.ok(text.includes('3 files'), 'Should show file count');
            assert.ok(text.includes('300 lines'), 'Should show line count');
            assert.ok(text.includes('a.js'), 'Should list files');
        });

        it('formats detailed toc with symbols', () => {
            const toc = {
                totals: { files: 1, lines: 50, functions: 2, classes: 0, state: 0 },
                files: [{
                    file: 'lib.js', lines: 50, functions: 2, classes: 0, state: 0,
                    symbols: {
                        functions: [{ name: 'parse', startLine: 1, endLine: 10, signature: 'function parse(code)' }],
                        classes: []
                    }
                }]
            };
            const text = output.formatToc(toc);
            assert.ok(text.includes('parse'), 'Should show function names in detailed mode');
        });

        it('shows hidden files hint', () => {
            const toc = {
                totals: { files: 100, lines: 5000, functions: 200, classes: 20, state: 5 },
                files: [{ file: 'a.js', lines: 50, functions: 5, classes: 1, state: 0 }],
                hiddenFiles: 99
            };
            const text = output.formatToc(toc);
            assert.ok(text.includes('99'), 'Should mention hidden file count');
        });

        it('shows entry points from summary', () => {
            const toc = {
                totals: { files: 2, lines: 100, functions: 5, classes: 0, state: 0 },
                files: [{ file: 'index.js', lines: 50, functions: 3, classes: 0, state: 0 }],
                summary: { entryFiles: ['index.js'] }
            };
            const text = output.formatToc(toc);
            assert.ok(text.includes('index.js'), 'Should show entry point');
        });
    });

    // --- formatGraph ---
    describe('formatGraph', () => {
        it('formats single-direction import tree', () => {
            const graph = {
                root: 'src/index.js',
                nodes: [{ file: 'src/index.js', relativePath: 'src/index.js' }, { file: 'src/utils.js', relativePath: 'src/utils.js' }],
                edges: [{ from: 'src/index.js', to: 'src/utils.js' }],
                direction: 'imports'
            };
            const text = output.formatGraph(graph);
            assert.ok(text.includes('src/index.js'), 'Should show root');
            assert.ok(text.includes('src/utils.js'), 'Should show dependency');
        });

        it('formats both-direction graph', () => {
            const graph = {
                root: 'src/lib.js',
                nodes: [{ file: 'src/lib.js', relativePath: 'src/lib.js' }],
                edges: [],
                direction: 'both',
                imports: { nodes: [{ file: 'src/dep.js', relativePath: 'src/dep.js' }], edges: [{ from: 'src/lib.js', to: 'src/dep.js' }] },
                importers: { nodes: [{ file: 'src/main.js', relativePath: 'src/main.js' }], edges: [{ from: 'src/main.js', to: 'src/lib.js' }] }
            };
            const text = output.formatGraph(graph);
            assert.ok(text.includes('IMPORTS') || text.includes('imports'), 'Should have imports section');
            assert.ok(text.includes('IMPORTERS') || text.includes('importers'), 'Should have importers section');
        });

        it('handles empty graph', () => {
            const graph = { root: 'missing.js', nodes: [], edges: [] };
            const text = output.formatGraph(graph);
            assert.ok(text.includes('not found') || text.includes('File not found') || text.length > 0, 'Should handle empty');
        });

        it('handles file-not-found error', () => {
            const text = output.formatGraph({ error: 'file-not-found', filePath: 'x.js' });
            assert.ok(text.includes('not found') || text.includes('Error'), 'Should show error');
        });
    });

    // --- JSON Formatters ---
    describe('JSON Formatters', () => {

        it('formatTocJson returns meta and structured data', () => {
            const toc = { totals: { files: 1, lines: 10 }, files: [{ file: 'a.js' }] };
            const json = JSON.parse(output.formatTocJson(toc));
            assert.ok(json.meta, 'Should have meta');
            assert.ok(json.totals || json.files, 'Should have toc data');
        });

        it('formatSymbolJson wraps results with query', () => {
            const symbols = [{ name: 'foo', type: 'function', file: 'a.js', startLine: 1, endLine: 5 }];
            const json = JSON.parse(output.formatSymbolJson(symbols, 'foo'));
            assert.ok(json.meta, 'Should have meta');
            assert.strictEqual(json.data.query, 'foo', 'Should include query');
            assert.strictEqual(json.data.count, 1, 'Should count results');
        });

        it('formatUsagesJson splits by type', () => {
            const usages = [
                { type: 'definition', file: 'a.js', line: 1 },
                { type: 'call', file: 'b.js', line: 5 },
                { type: 'import', file: 'c.js', line: 1 }
            ];
            const json = JSON.parse(output.formatUsagesJson(usages, 'x'));
            assert.ok(json.data, 'Should have data');
            assert.strictEqual(json.data.symbol, 'x', 'Should include symbol name');
        });

        it('formatUsagesJson emits per-occurrence handle for call site', () => {
            // FIX: each occurrence must have a `handle` pointing at the call SITE
            // itself (relativePath:line:callerName) — not just enclosing function.
            const usages = [
                {
                    isDefinition: false, usageType: 'call',
                    relativePath: 'src/app.js', line: 42, content: 'helper()',
                    callerName: 'main', callerStartLine: 30
                },
                {
                    // call at module scope (no enclosing function)
                    isDefinition: false, usageType: 'call',
                    relativePath: 'src/init.js', line: 5, content: 'helper()'
                }
            ];
            const json = JSON.parse(output.formatUsagesJson(usages, 'helper'));
            const calls = json.data.calls;
            assert.strictEqual(calls.length, 2, 'Should have 2 call entries');

            // Per-site handle present on both
            assert.strictEqual(calls[0].handle, 'src/app.js:42:main',
                'Site handle should be relativePath:line:callerName');
            assert.strictEqual(calls[1].handle, 'src/init.js:5:_topLevel',
                'Top-level call should use _topLevel sentinel');

            // Enclosing-function handle present only when known
            assert.strictEqual(calls[0].enclosingHandle, 'src/app.js:30:main',
                'Should expose enclosing function handle when known');
            assert.strictEqual(calls[1].enclosingHandle, undefined,
                'No enclosing handle when topLevel');
        });

        it('formatUsagesJson emits site handle for imports and references', () => {
            const usages = [
                {
                    isDefinition: false, usageType: 'import',
                    relativePath: 'src/x.js', line: 1, content: "import { y } from 'lib'"
                },
                {
                    isDefinition: false, usageType: 'reference',
                    relativePath: 'src/y.js', line: 8, content: 'const z = y',
                    callerName: 'compute', callerStartLine: 5
                }
            ];
            const json = JSON.parse(output.formatUsagesJson(usages, 'y'));
            assert.strictEqual(json.data.imports[0].handle, 'src/x.js:1:_topLevel');
            assert.strictEqual(json.data.references[0].handle, 'src/y.js:8:compute');
        });

        it('formatContextJson handles function context', () => {
            const ctx = {
                name: 'parse',
                file: 'a.js',
                callers: [{ name: 'main', file: 'b.js', line: 10 }],
                callees: [{ name: 'tokenize', file: 'a.js', line: 20, weight: 'core' }]
            };
            const json = JSON.parse(output.formatContextJson(ctx));
            assert.ok(json.meta, 'Should have meta');
            assert.ok(json.data.callerCount !== undefined || json.data.function, 'Should include function info');
        });

        it('formatFunctionJson returns flat object', () => {
            const fn = { name: 'go', params: ['x'], startLine: 1, endLine: 3 };
            const json = JSON.parse(output.formatFunctionJson(fn, 'function go(x) {}'));
            assert.strictEqual(json.name, 'go', 'Should have name');
            assert.strictEqual(json.code, 'function go(x) {}', 'Should have code');
        });

        it('formatSearchJson includes term and files', () => {
            const results = [{ file: 'a.js', matches: [{ line: 1, content: 'hello' }] }];
            results.meta = { filesScanned: 1 };
            const json = JSON.parse(output.formatSearchJson(results, 'hello'));
            assert.strictEqual(json.term, 'hello', 'Should include term');
            assert.strictEqual(json.totalMatches, 1, 'Should count matches');
        });

        it('formatImportsJson handles normal and error', () => {
            const imports = [{ module: 'fs', names: ['readFileSync'], isExternal: true, isDynamic: false }];
            const json = JSON.parse(output.formatImportsJson(imports, 'a.js'));
            assert.strictEqual(json.file, 'a.js', 'Should include file');
            assert.ok(json.importCount >= 0, 'Should have count');

            const errJson = JSON.parse(output.formatImportsJson({ error: 'file-not-found', filePath: 'x.js' }, 'x.js'));
            assert.strictEqual(errJson.found, false, 'Error should set found=false');
        });

        it('formatStatsJson returns stringified stats', () => {
            const stats = { root: '/p', files: 1, symbols: 2 };
            const json = JSON.parse(output.formatStatsJson(stats));
            assert.strictEqual(json.root, '/p', 'Should passthrough');
        });

        it('formatGraphJson handles normal and error', () => {
            const graph = { root: 'a.js', direction: 'both', nodes: [], edges: [] };
            const json = JSON.parse(output.formatGraphJson(graph));
            assert.strictEqual(json.root, 'a.js', 'Should include root');

            const errJson = JSON.parse(output.formatGraphJson({ error: 'file-not-found', filePath: 'x.js' }));
            assert.strictEqual(errJson.found, false, 'Error should set found=false');
        });

        it('formatSmartJson includes target and dependencies', () => {
            const result = {
                target: { name: 'fn', file: 'a.js', startLine: 1, endLine: 5, params: [], code: 'function fn() {}' },
                dependencies: [],
                types: []
            };
            const json = JSON.parse(output.formatSmartJson(result));
            assert.ok(json.data.target, 'Should have target');
            assert.strictEqual(json.data.target.name, 'fn', 'Target should have name');
        });

        it('formatExportersJson handles normal and error', () => {
            const exporters = [{ file: 'b.js', importLine: 3 }];
            const json = JSON.parse(output.formatExportersJson(exporters, 'a.js'));
            assert.strictEqual(json.file, 'a.js', 'Should include file');
            assert.strictEqual(json.importerCount, 1, 'Should count importers');

            const errJson = JSON.parse(output.formatExportersJson({ error: 'file-not-found', filePath: 'x.js' }, 'x.js'));
            assert.strictEqual(errJson.found, false, 'Error should set found=false');
        });

        it('formatTypedefJson includes query and types', () => {
            const types = [{ name: 'Cfg', type: 'interface', file: 'a.ts', startLine: 1, endLine: 5 }];
            const parsed = JSON.parse(output.formatTypedefJson(types, 'Cfg'));
            const json = parsed.data || parsed;
            assert.strictEqual(json.query, 'Cfg', 'Should include query');
            assert.strictEqual(json.count, 1, 'Should count types');
        });

        it('formatTestsJson includes query and count', () => {
            const tests = [{ file: 'test/a.test.js', matches: [{ line: 5, content: 'it("works")' }] }];
            const json = JSON.parse(output.formatTestsJson(tests, 'fn'));
            assert.strictEqual(json.query, 'fn', 'Should include query');
            assert.ok(json.testFileCount >= 0, 'Should have count');
        });

        it('formatApiJson includes exports', () => {
            const symbols = [{ name: 'init', type: 'function', file: 'a.js', startLine: 1, endLine: 3 }];
            const parsed = JSON.parse(output.formatApiJson(symbols));
            const json = parsed.data || parsed;
            assert.strictEqual(json.exportCount, 1, 'Should count exports');
        });

        it('formatTraceJson handles null and data', () => {
            const errJson = JSON.parse(output.formatTraceJson(null));
            assert.strictEqual(errJson.found, false, 'Null should return not found');

            const json = JSON.parse(output.formatTraceJson({ name: 'fn', children: [] }));
            assert.ok(json.name, 'Should passthrough data');
        });

        it('formatRelatedJson handles null and data', () => {
            const errJson = JSON.parse(output.formatRelatedJson(null));
            assert.strictEqual(errJson.found, false, 'Null should return not found');
        });

        it('formatImpactJson handles null and data', () => {
            const errJson = JSON.parse(output.formatImpactJson(null));
            assert.strictEqual(errJson.found, false, 'Null should return not found');
        });

        it('formatAboutJson handles null and data', () => {
            const errJson = JSON.parse(output.formatAboutJson(null));
            assert.strictEqual(errJson.found, false, 'Null should return not found');
        });

        it('formatPlanJson handles null and found/not-found', () => {
            const errJson = JSON.parse(output.formatPlanJson(null));
            assert.strictEqual(errJson.found, false, 'Null should return not found');

            const notFound = JSON.parse(output.formatPlanJson({ found: false }));
            assert.strictEqual(notFound.found, false, 'Not found should propagate');
        });

        it('formatStackTraceJson handles empty result', () => {
            const json = JSON.parse(output.formatStackTraceJson(null));
            assert.strictEqual(json.frameCount, 0, 'Null should return 0 frames');
        });

        it('formatVerifyJson handles null and not-found', () => {
            const errJson = JSON.parse(output.formatVerifyJson(null));
            assert.strictEqual(errJson.found, false, 'Null should return not found');

            const notFound = JSON.parse(output.formatVerifyJson({ found: false }));
            assert.strictEqual(notFound.found, false, 'Not found should propagate');
        });

        it('formatExampleJson handles null and found', () => {
            const errJson = JSON.parse(output.formatExampleJson(null, 'fn'));
            assert.strictEqual(errJson.found, false, 'Null should return not found');
            assert.strictEqual(errJson.query, 'fn', 'Should include query');
        });

        it('formatDeadcodeJson returns count and symbols', () => {
            const results = [{ name: 'unused', type: 'function', file: 'a.js', startLine: 1, endLine: 3 }];
            const parsed = JSON.parse(output.formatDeadcodeJson(results));
            const json = parsed.data || parsed;
            assert.strictEqual(json.count, 1, 'Should count symbols');
            assert.strictEqual(json.symbols[0].name, 'unused', 'Should include symbol');
        });

        it('formatDiffImpactJson wraps the result in {meta, data}', () => {
            const result = { changedFunctions: [], deletedFunctions: [] };
            const json = JSON.parse(output.formatDiffImpactJson(result));
            assert.ok(json.meta, 'meta envelope present');
            assert.strictEqual(json.meta.complete, true);
            assert.ok(Array.isArray(json.data.changedFunctions), 'result inside data');
        });
    });
});

describe('Bug Hunt: Formatter regressions', () => {
    it('formatFind shows clean output when all usage counts are zero', () => {
        const results = [{
            relativePath: 'test.js',
            startLine: 1,
            name: 'test',
            type: 'function',
            params: 'a',
            usageCounts: { calls: 0, definitions: 0, imports: 0, references: 0, total: 0 }
        }];
        const text = output.formatFind(results, 'test');
        assert.ok(!text.includes('usages: )'), 'should not have trailing colon-space before paren');
        assert.ok(text.includes('(0 usages)'), 'should show clean (0 usages) without breakdown');
    });

    it('formatAbout depth works with both string and numeric values', () => {
        const about = {
            found: true,
            symbol: { name: 'hello', type: 'function', file: 'test.js', startLine: 1, endLine: 3 },
            source: 'function hello() {}',
            callers: [],
            callees: [],
            tests: [],
            usages: { calls: 0, imports: 0, references: 0 },
            totalUsages: 0,
        };

        // String depth (from CLI) should work
        const textStr = output.formatAbout(about, { depth: '0' });
        assert.ok(textStr.includes('test.js:1'), 'string depth 0 should return location');
        assert.ok(!textStr.includes('═'), 'string depth 0 should be compact');

        // Numeric depth (from MCP) should also work
        const textNum = output.formatAbout(about, { depth: 0 });
        assert.ok(textNum.includes('test.js:1'), 'numeric depth 0 should return location');
        assert.ok(!textNum.includes('═'), 'numeric depth 0 should be compact');

        // Numeric depth 1 should also work
        const textNum1 = output.formatAbout(about, { depth: 1 });
        assert.ok(textNum1.includes('test.js:1'), 'numeric depth 1 should include location');
        assert.ok(textNum1.includes('usages'), 'numeric depth 1 should include usage counts');
    });

    it('formatGraph uses correct tree connectors (last child gets └──)', () => {
        const graph = {
            root: '/project/src/index.js',
            nodes: [
                { file: '/project/src/index.js', relativePath: 'src/index.js' },
                { file: '/project/src/a.js', relativePath: 'src/a.js' },
                { file: '/project/src/b.js', relativePath: 'src/b.js' },
            ],
            edges: [
                { from: '/project/src/index.js', to: '/project/src/a.js' },
                { from: '/project/src/index.js', to: '/project/src/b.js' },
            ]
        };
        const text = output.formatGraph(graph, { showAll: true });
        // Last child (b.js) should use └── connector
        assert.ok(text.includes('└── src/b.js'), `last child should use └── connector, got:\n${text}`);
        // First child (a.js) should use ├── connector
        assert.ok(text.includes('├── src/a.js'), `non-last child should use ├── connector, got:\n${text}`);
    });
});

// ============================================================================
// BUG HUNT: FORMATTER REGRESSION TESTS (2026-03-02)
// ============================================================================

describe('Bug Hunt: formatDiffImpact null summary guard', () => {
    it('should not crash when result.summary is missing', () => {
        const result = output.formatDiffImpact({
            base: 'HEAD',
            functions: [],
            newFunctions: [],
            deletedFunctions: [],
            moduleLevelChanges: []
        });
        assert.ok(typeof result === 'string', 'should return a string');
        assert.ok(result.includes('Diff Impact Analysis'), 'should include header');
    });
});

// ============================================================================
// FIX #121: formatRelated uses options.all not options.showAll
// ============================================================================

describe('Bug Hunt: formatRelated respects --all flag', () => {
    it('should truncate sameFile to 8 by default', () => {
        const sameFile = [];
        for (let i = 0; i < 12; i++) {
            sameFile.push({ name: `fn${i}`, line: i + 1 });
        }
        const related = {
            target: { name: 'main', file: 'a.js', line: 1 },
            sameFile,
            similarNames: [],
            sharedCallers: [],
            sharedCallees: []
        };
        const text = output.formatRelated(related, {});
        assert.ok(text.includes('... and'), 'should truncate by default');
        assert.ok(!text.includes('fn11'), 'should not show fn11');
    });

    it('should show all sameFile items with all: true', () => {
        const sameFile = [];
        for (let i = 0; i < 12; i++) {
            sameFile.push({ name: `fn${i}`, line: i + 1 });
        }
        const related = {
            target: { name: 'main', file: 'a.js', line: 1 },
            sameFile,
            similarNames: [],
            sharedCallers: [],
            sharedCallees: []
        };
        const text = output.formatRelated(related, { all: true });
        assert.ok(!text.includes('... and'), 'should not truncate with all: true');
        assert.ok(text.includes('fn11'), 'should show fn11 with all: true');
    });
});

// Bug Hunt: formatExampleJson crash when result.best is null
describe('Bug Hunt: formatExampleJson null best', () => {
    it('should not crash when result exists but result.best is null', () => {
        const json = JSON.parse(output.formatExampleJson({ totalCalls: 0, best: null }, 'missing'));
        assert.strictEqual(json.found, false);
        assert.strictEqual(json.query, 'missing');
    });

    it('should not crash when result exists but result.best is undefined', () => {
        const json = JSON.parse(output.formatExampleJson({ totalCalls: 0 }, 'missing'));
        assert.strictEqual(json.found, false);
    });
});

// ============================================================================
// Confidence rendering in formatContext
// ============================================================================

describe('Confidence rendering in formatContext', () => {
    it('shows aggregate evidence lines instead of per-edge confidence', () => {
        const ctx = {
            function: 'myFn',
            file: 'a.js',
            callers: [{
                relativePath: 'b.js', line: 10, content: 'myFn()',
                callerName: 'caller1', callerFile: 'b.js', callerStartLine: 5, callerEndLine: 15,
                confidence: 0.98, resolution: 'exact-binding',
            }],
            callees: [{
                name: 'dep', relativePath: 'c.js', startLine: 1, endLine: 5,
                weight: 'normal', file: 'c.js',
                confidence: 0.65, resolution: 'scope-match',
            }],
            meta: { complete: true, skipped: 0, dynamicImports: 0, uncertain: 0, confidenceFiltered: 0, includeMethods: false },
        };
        const { text } = output.formatContext(ctx, { showConfidence: true });
        assert.ok(text.includes('evidence: exact-binding (all)'), 'caller section shows evidence aggregate');
        assert.ok(text.includes('evidence: scope-match (all)'), 'callee section shows evidence aggregate');
        assert.ok(!text.includes('confidence: 0.98'), 'per-edge decimals removed from text output');
    });

    it('mixed resolutions render as ordered counts', () => {
        const ctx = {
            function: 'myFn',
            file: 'a.js',
            callers: [
                { relativePath: 'b.js', line: 10, content: 'myFn()', callerName: 'c1', confidence: 0.98, resolution: 'exact-binding' },
                { relativePath: 'b.js', line: 20, content: 'myFn()', callerName: 'c2', confidence: 0.98, resolution: 'exact-binding' },
                { relativePath: 'c.js', line: 5, content: 'myFn()', callerName: 'c3', confidence: 0.65, resolution: 'scope-match' },
            ],
            callees: [],
            meta: { complete: true, skipped: 0, dynamicImports: 0, uncertain: 0, confidenceFiltered: 0, includeMethods: false },
        };
        const { text } = output.formatContext(ctx);
        assert.ok(text.includes('evidence: 2 exact-binding, 1 scope-match'),
            `mixed evidence aggregated in resolution order: ${text}`);
    });

    it('shows confidenceFiltered note when edges filtered', () => {
        const ctx = {
            function: 'myFn',
            file: 'a.js',
            callers: [],
            callees: [],
            meta: { complete: false, skipped: 0, dynamicImports: 0, uncertain: 0, confidenceFiltered: 5, includeMethods: false },
        };
        const { text } = output.formatContext(ctx);
        assert.ok(text.includes('5 edge(s) below evidence threshold hidden'));
    });

    it('labels JSON call-edge scores as ordinal evidence, not probability', () => {
        const ctx = {
            function: 'myFn',
            file: 'a.js',
            callers: [{
                relativePath: 'b.js', line: 10, content: 'myFn()',
                callerName: 'caller1', confidence: 0.98, evidenceScore: 0.98,
                scoreKind: 'ordinal-evidence-not-probability', resolution: 'exact-binding',
            }],
            callees: [{
                name: 'dep', relativePath: 'c.js', startLine: 1, type: 'function',
                weight: 'normal', confidence: 0.65, evidenceScore: 0.65,
                scoreKind: 'ordinal-evidence-not-probability', resolution: 'scope-match',
            }],
            meta: { complete: true, skipped: 0, dynamicImports: 0, uncertain: 0, confidenceFiltered: 0, includeMethods: false },
        };
        const json = JSON.parse(output.formatContextJson(ctx));
        assert.strictEqual(json.data.callers[0].confidence, 0.98);
        assert.strictEqual(json.data.callers[0].evidenceScore, 0.98);
        assert.strictEqual(json.data.callers[0].scoreKind, 'ordinal-evidence-not-probability');
        assert.strictEqual(json.data.callers[0].resolution, 'exact-binding');
        assert.strictEqual(json.data.callees[0].confidence, 0.65);
        assert.strictEqual(json.data.callees[0].evidenceScore, 0.65);
        assert.strictEqual(json.data.callees[0].scoreKind, 'ordinal-evidence-not-probability');
        assert.strictEqual(json.data.callees[0].resolution, 'scope-match');
    });
});

// ============================================================================
// Formatter truncation / --all bypass tests (K8s MCP fixes 2026-03-13)
// ============================================================================

describe('formatCheck trust gate', () => {
    it('renders blocked evidence and preserves machine-readable safety limits', () => {
        const result = {
            base: 'HEAD',
            staged: false,
            changed: [{
                name: 'widened', file: 'src/a.js', line: 5, kind: 'modified', change: 'contract',
                verdict: 'blocked', reasons: ['signature-mismatch', 'header'],
                callerCount: 4, unverifiedCallerCount: 0, signatureMismatches: 4,
                mismatches: [1, 2, 3, 4].map(n => ({
                    file: 'src/use.js', line: n * 10, expression: `widened(${n})`, expected: '2 arg(s)', actual: 1,
                })),
                account: { available: true, textComplete: false, safeToDelete: false },
            }, {
                name: 'removedFn', file: 'src/a.js', line: 9, kind: 'deleted',
                verdict: 'blocked', reasons: ['still-referenced'],
                sites: [{ file: 'src/use.js', line: 1, kind: 'import' }],
                callerCount: 0, unverifiedCallerCount: 0, signatureMismatches: 0,
                account: { available: false, textComplete: false, safeToDelete: false },
            }, {
                name: 'tidy', file: 'src/a.js', line: 20, kind: 'modified', change: 'inert',
                verdict: 'ready', reasons: [],
                callerCount: 7, unverifiedCallerCount: 3, signatureMismatches: 0,
                account: { available: true, textComplete: false, safeToDelete: false },
            }],
            totalChanged: 3,
            testFiles: [],
            actions: [{ severity: 'error', kind: 'signature_drift', message: 'widened: 4 call site(s) no longer fit the signature' }],
            trust: {
                status: 'BLOCKED', passes: false, blocked: 2, review: 0, ready: 1,
                accountsChecked: 2, incompleteAccounts: 1,
                unverifiedCallSites: 0, signatureMismatches: 4, filteredEdges: 0,
                usageReviewSymbols: 0, semanticComplete: false, safeToDelete: false,
                requiresCompilerAndTests: true,
            },
        };
        const text = output.formatCheck(result);
        assert.ok(text.includes('TRUST: BLOCKED'));
        assert.ok(text.includes('2 blocked · 1 ready · 4 signature mismatch(es)'));
        assert.ok(text.includes('compiler and tests are required'));
        // Worst first, and every site of a break: four call sites to fix
        // are four lines.
        assert.ok(text.indexOf('BLOCKED (2)') < text.indexOf('READY (1)'));
        for (const n of [1, 2, 3, 4]) {
            assert.ok(text.includes(`↳ src/use.js:${n * 10}  widened(${n})  expected 2 arg(s), got 1`), `site ${n}`);
        }
        assert.ok(text.includes('↳ src/use.js:1  import'));
        // Caller evidence is flagged where the callers matter: on the
        // changed contract, never on the inert edit or the deletion.
        assert.match(text, /widened \(src\/a\.js:5\) \[MODIFIED, header, SIG-DRIFT\(4\), ACCOUNT-INCOMPLETE\]/);
        assert.match(text, /tidy \(src\/a\.js:20\) \[MODIFIED, contract unchanged\] {2}7 callers \(\+3 unverified\)/);
        assert.match(text, /removedFn \(src\/a\.js:9\) \[DELETED, still-referenced\]/);

        const json = JSON.parse(output.formatCheckJson(result));
        assert.strictEqual(json.trust.semanticComplete, false);
        assert.strictEqual(json.trust.safeToDelete, false);
        assert.strictEqual(json.trust.requiresCompilerAndTests, true);
    });
});

describe('formatDiffImpact caller truncation and --all bypass', () => {
    function makeDiffResult(callerCount) {
        const callers = [];
        for (let i = 0; i < callerCount; i++) {
            callers.push({ relativePath: `src/file${i}.js`, line: i + 1, callerName: `fn${i}`, content: `doStuff(${i})` });
        }
        return {
            base: 'HEAD',
            summary: { modifiedFunctions: 1, deletedFunctions: 0, newFunctions: 0, totalCallSites: callerCount, affectedFiles: callerCount },
            functions: [{
                name: 'doStuff',
                relativePath: 'src/core.js',
                startLine: 10,
                signature: 'doStuff(x)',
                addedLines: [12],
                deletedLines: [],
                callers
            }],
            newFunctions: [],
            deletedFunctions: [],
            moduleLevelChanges: []
        };
    }

    it('caps callers at 30 by default', () => {
        const text = output.formatDiffImpact(makeDiffResult(50));
        assert.ok(text.includes('Callers (50):'), 'should show total count');
        assert.ok(text.includes('... 20 more callers'), 'should show truncation note');
        assert.ok(!text.includes('fn49'), 'should not show caller #49');
        assert.ok(text.includes('fn0'), 'should show first caller');
        assert.ok(text.includes('fn29'), 'should show caller #29 (last before cap)');
    });

    it('shows all callers with all: true', () => {
        const text = output.formatDiffImpact(makeDiffResult(50), { all: true });
        assert.ok(text.includes('Callers (50):'), 'should show total count');
        assert.ok(!text.includes('more callers'), 'should NOT show truncation note');
        assert.ok(text.includes('fn49'), 'should show last caller');
    });

    it('does not truncate when under the cap', () => {
        const text = output.formatDiffImpact(makeDiffResult(10));
        assert.ok(text.includes('Callers (10):'), 'should show total count');
        assert.ok(!text.includes('more callers'), 'should NOT show truncation note');
    });
});

describe('fix #535: direct links in transitive test results', () => {
    it('distinguishes a caller tested directly from the function it calls', () => {
        const dir = tmp({
            'lib.mjs': 'export function total() { return 3; }\nexport function checkout() { return total(); }',
            'test/cart.test.mjs': [
                "import { test } from 'node:test';",
                "import { checkout } from '../lib.mjs';",
                "test('adds prices', () => { checkout(); });",
            ].join('\n'),
        });
        try {
            const result = idx(dir).affectedTests('total', { depth: 3 });
            const { data } = JSON.parse(output.formatPublicJson('tests', result));
            assert.deepStrictEqual(data.testFiles[0].linkedFunctions, ['checkout']);
            assert.deepStrictEqual(data.notStaticallyLinked, ['total']);
            for (const surface of ['cli', 'mcp']) {
                const text = output.formatPublicText('tests', result, {}, { surface });
                assert.match(text, /test\/cart\.test\.mjs \(links: checkout\)/);
                assert.match(text, /No confirmed direct test link \(1\): total/);
                assert.match(text, /through callers.*runtime coverage/);
                assert.match(text, /1 statically linked test file \(1 test\), 1\/2 functions with direct test links/);
                assert.doesNotMatch(text, /No indexed test call\/reference path/);
            }
        } finally { rm(dir); }
    });
});

describe('formatAffectedTests test file truncation and --all bypass', () => {
    it('fix #518: names every selected unit before capping its file\'s call evidence', () => {
        const dir = tmp({
            'lib.mjs': 'export function sample() { return 1; }',
            'test/sample.test.mjs': [
                "import { test } from 'node:test';",
                "import { sample } from '../lib.mjs';",
                "test('first scenario', () => {",
                ...Array(5).fill('  sample();'),
                '});',
                'test(',
                "  'second scenario', () => {",
                '    sample();',
                '    sample();',
                '});',
            ].join('\n'),
        });
        try {
            const result = idx(dir).affectedTests('sample', { depth: 3 });
            const { data } = JSON.parse(output.formatPublicJson('tests', result));
            const file = data.testFiles[0];
            assert.deepStrictEqual(file.units.map(unit => unit.name), ['first scenario', 'second scenario']);
            assert.strictEqual(file.matches.filter(match => match.matchType === 'call').length, 7);
            for (const surface of ['cli', 'mcp']) {
                const render = all => output.formatPublicText('tests', result, { all }, { surface });
                const excerpt = render(false);
                const full = render(true);
                for (const text of [excerpt, full]) {
                    for (const unit of file.units) {
                        const name = text.indexOf(`L${unit.line}: ${unit.name}  [test-case]`);
                        assert.ok(name >= 0 && name < text.indexOf('[call]'), text);
                    }
                }
                assert.strictEqual(excerpt.match(/\[call\]/g).length, 5);
                assert.ok(excerpt.includes(`2 more evidence rows (use ${surface === 'cli' ? '--all' : 'all=true'})`), excerpt);
                assert.strictEqual(full.match(/\[call\]/g).length, 7);
                assert.doesNotMatch(full, /more evidence/);
            }
        } finally { rm(dir); }
    });

    function makeAffectedResult(fileCount) {
        const testFiles = [];
        for (let i = 0; i < fileCount; i++) {
            testFiles.push({
                file: `test/test_${i}.js`,
                linkedFunctions: [`fn${i}`],
                matches: [{ line: 1, content: `fn${i}()`, matchType: 'call' }]
            });
        }
        return {
            root: 'doStuff',
            file: 'src/core.js',
            line: 10,
            depth: 3,
            summary: {
                totalAffected: fileCount,
                totalTestFiles: fileCount,
                staticallyLinkedFunctions: fileCount,
            },
            testFiles,
            notStaticallyLinked: [],
        };
    }

    it('caps test files at 30 by default', () => {
        const text = output.formatAffectedTests(makeAffectedResult(50));
        assert.ok(text.includes('Test files to run (50)'), 'should show total count');
        assert.ok(text.includes('... 20 more test files'), 'should show truncation note');
        assert.ok(!text.includes('test_49'), 'should not show file #49');
    });

    it('shows all test files with all: true', () => {
        const text = output.formatAffectedTests(makeAffectedResult(50), { all: true });
        assert.ok(!text.includes('more test files'), 'should NOT show truncation note');
        assert.ok(text.includes('test_49'), 'should show last file');
    });
});

describe('checkFilePatternMatch suggests similar paths', () => {
    it('suggests directories containing the basename when pattern matches nothing', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'src/controllers/user.js': 'function getUser() {}',
            'src/controllers/admin.js': 'function getAdmin() {}',
            'src/models/user.js': 'function UserModel() {}',
        });
        try {
            const index = idx(dir);
            const { execute } = require('../core/execute');
            // Pattern 'controller' won't match 'controllers' exactly in the path
            // but the basename 'controllers' contains it — should suggest
            const result = execute(index, 'context', { name: 'getUser', file: 'handlers' });
            // 'handlers' matches nothing, but should get an error
            if (!result.ok && result.error) {
                assert.ok(result.error.includes('No files matched'), 'should indicate no match');
            }
        } finally {
            rm(dir);
        }
    });
});

describe('impact() no-receiver filtering for Go methods on many types', () => {
    it('filters chained method calls when method exists on many types', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'types.go': `package cache

type FakeCache struct{}
func (c *FakeCache) Get(key string) string { return "" }

type RealCache struct{}
func (c *RealCache) Get(key string) string { return "" }

type HttpClient struct{}
func (c *HttpClient) Get(url string) string { return "" }

type Store struct{}
func (s *Store) Get(id int) string { return "" }
`,
            'user.go': `package cache

func directCall() {
    c := &FakeCache{}
    c.Get("key")
}
`,
        });
        try {
            const index = idx(dir);
            // Impact for FakeCache.Get should not include thousands of unrelated callers
            const result = index.impact('Get', { className: 'FakeCache' });
            assert.ok(result, 'should return impact result');
            assert.ok(result.totalCallSites >= 1, 'should find at least 1 call site');
            // byFile groups call sites — check the actual call expression
            const allSites = [];
            for (const group of result.byFile) {
                allSites.push(...group.sites);
            }
            assert.ok(allSites.some(s => s.expression && s.expression.includes('Get')),
                'should find direct call with receiverType evidence');
        } finally {
            rm(dir);
        }
    });
});

describe('formatOrient', () => {
    const { formatOrient, formatOrientJson } = require('../core/output');

    it('renders all sections and survives null entrypoints', () => {
        const mock = {
            root: '/p', files: 3, symbols: 12, buildTime: 5,
            byLanguage: { javascript: { files: 2, lines: 100, symbols: 10 }, python: { files: 1, lines: 20, symbols: 2 } },
            dirs: [{ dir: 'src', files: 2, symbols: 10 }, { dir: '.', files: 1, symbols: 2 }],
            hot: { total: 4, top: 8, production: true, items: [{ name: 'run', file: 'src/a.js', line: 3, callCount: 7 }] },
            entrypoints: null,
            trust: { level: 'HIGH', blindSpots: { dynamicImports: 0, evalCalls: 0, reflection: 0, parseFailures: 0 } },
            suggest: 'run',
        };
        const text = formatOrient(mock);
        assert.ok(text.includes('PROJECT ORIENTATION — p'), text.split('\n')[0]);
        assert.ok(!text.includes('PROJECT ORIENTATION — /p'), 'title shows the project name, not the absolute root (fix #343)');
        assert.ok(text.includes('3 files · 12 symbols · language mix by symbols: javascript 83%, python 17%'));
        assert.ok(text.includes('TOP DIRS'));
        assert.ok(text.includes('HOT (most-called production functions, top 1 of 4):'));
        assert.ok(text.includes('run — 7 call(s) · src/a.js:3'));
        assert.ok(text.includes('ENTRY POINTS: (detection unavailable)'));
        assert.ok(text.includes('TRUST: HIGH'));
        assert.ok(text.includes('Next: ucn show run'));
        const j = JSON.parse(formatOrientJson(mock));
        assert.strictEqual(j.meta.trust, 'HIGH');
        assert.strictEqual(j.data.suggest, 'run');
    });

    it('renders entrypoint type counts and blind-spot summary', () => {
        const mock = {
            root: '/p', files: 1, symbols: 1, byLanguage: { go: { files: 1, lines: 10, symbols: 1 } },
            dirs: [], hot: { total: 0, top: 8, production: false, items: [] },
            entrypoints: { total: 5, byType: [{ type: 'test', count: 3 }, { type: 'http', count: 2 }] },
            trust: { level: 'MEDIUM', blindSpots: { dynamicImports: 4, evalCalls: 1, reflection: 0, parseFailures: 2 } },
            suggest: null,
        };
        const text = formatOrient(mock);
        assert.ok(text.includes('ENTRY POINTS: 5 — test 3, http 2'));
        assert.ok(text.includes('TRUST: MEDIUM — 4 dynamic import(s), 1 eval, 2 parse failure(s)'));
        assert.ok(!text.includes('ucn show null'), 'no suggestion when none available');
    });
});

describe('fix: usages renders bulk CALLS section last', () => {
    it('imports/references/other-text precede CALLS so truncation eats bulk, not rare sections', () => {
        const usages = [
            { relativePath: 'a.js', line: 1, isDefinition: false, usageType: 'import', content: "const { f } = require('./f')" },
            { relativePath: 'a.js', line: 5, isDefinition: false, usageType: 'call', content: 'f(1)' },
            { relativePath: 'a.js', line: 7, isDefinition: false, usageType: 'reference', content: 'const g = f' },
            { relativePath: 'a.js', line: 9, isDefinition: false, usageType: 'text', content: '// f in a comment' },
        ];
        const text = output.formatUsages(usages, 'f');
        const order = ['IMPORTS:', 'REFERENCES:', 'OTHER TEXT', 'CALLS:']
            .map(section => text.indexOf(section));
        assert.ok(order.every(i => i >= 0), `all sections present: ${text}`);
        for (let i = 1; i < order.length; i++) {
            assert.ok(order[i] > order[i - 1],
                `section order must be IMPORTS < REFERENCES < OTHER TEXT < CALLS, got indexes ${order}`);
        }
    });
});

describe('fix: usages caps the DEFINITIONS section display', () => {
    it('shows 10 of many definitions with a recovery hint; --all lifts the cap', () => {
        const usages = [];
        for (let i = 1; i <= 25; i++) {
            usages.push({ relativePath: 'src/p.java', line: i * 10, startLine: i * 10, isDefinition: true, usageType: 'definition', signature: `parse(a${i})` });
        }
        usages.push({ relativePath: 'src/q.java', line: 999, isDefinition: false, usageType: 'text', content: '// parse note' });
        const text = output.formatUsages(usages, 'parse');
        assert.ok(text.includes('25 definitions'), 'header count stays complete');
        assert.ok(text.includes('... and 15 more definitions'), text.split('\n').slice(0, 5).join('\n'));
        assert.ok(text.includes('OTHER TEXT'), 'later sections still render');
        const full = output.formatUsages(usages, 'parse', { all: true });
        assert.ok(!full.includes('more definitions'), '--all lifts the cap');
        assert.ok(full.includes('src/p.java:250'), 'last definition rendered under --all');
    });
});
