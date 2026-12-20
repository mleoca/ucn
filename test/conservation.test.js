/**
 * Conservation-law tests: the answer to "who calls X" must be a PARTITION of
 * the text-occurrence ground set, never a subset.
 *
 * Invariant (core/account.js):
 *   groundTotal === confirmed + unverified + nonCall.total + excluded.total
 *                   + unparsed.lines + unsupported.lines + unaccounted
 *
 * Phase 1 (baseline): the invariant arithmetic must hold exactly; engine
 * misses surface as `call-not-resolved` unverified lines, and the per-symbol
 * gap is logged. Phase 2 instruments the engine so every drop carries a
 * reason; Phase 3 makes the unverified tier visible in output.
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');

const { tmp, rm, idx, forEachLanguage } = require('./helpers');
const { computeGroundSet, buildAccount } = require('../core/account');

describe('fix #878: a reference edit cannot resolve a neighboring invocation', () => {
    const { execute } = require('../core/execute');
    const { formatPlan, formatPlanJson } = require('../core/output');
    for (const ext of ['js', 'tsx', 'html']) it('keeps unresolved calls visible in the final .' + ext + ' plan', () => {
        const source = [
            'class Handler { bind(a, b) { return a + b; } }',
            'function run(other) {',
            '  const h = new Handler();',
            '  const f = h.bind.bind(h, other.bind(5, 6), 7);',
            '  const g = h["bind"]["bind"](h, 8, 9); other.bind(10, 11); other.bind(12, 13);',
            '  const safe = h.bind.bind(h, 1, 2);',
            '  return f() + g() + safe();',
            '}',
            'run(new Handler());',
        ].join('\n');
        const file = 'rates.' + ext;
        const dir = tmp({ [file]: ext === 'html' ? '<script>' + source + '</script>' : source });
        try {
            const result = execute(idx(dir), 'plan', { name: 'bind', className: 'Handler', renameTo: 'deliver' });
            assert.ok(result.ok, result.error);
            const plan = result.result;
            const json = JSON.parse(formatPlanJson(plan));
            assert.strictEqual(json.meta.complete, false);
            assert.strictEqual(json.meta.unverified, 2);
            assert.deepStrictEqual(json.data.unverifiedSites.map(site => site.line), [4, 5]);
            assert.deepStrictEqual(plan.account.callNotResolved.map(site => site.line), [4, 5]);
            assert.strictEqual(plan.changes.find(change => change.line === 4).newExpression,
                'const f = h.deliver.bind(h, other.bind(5, 6), 7);');
            const text = formatPlan(plan);
            assert.ok(text.includes(file + ':4:') && text.includes(file + ':5:'), text);
        } finally { rm(dir); }
    });
});

describe('fix #875: callable references can share a row with other invocations', () => {
    const { execute } = require('../core/execute');
    function checkAccounts(index, name, counts, unresolved = []) {
        for (const command of ['impact', 'context', 'about', 'verify', 'plan', 'trace']) {
            const result = execute(index, command, { name, className: 'Handler',
                ...(command === 'plan' && { renameTo: 'deliver' }),
                ...(command === 'trace' && { direction: 'callers', depth: 1 }),
            });
            assert.ok(result.ok, result.error);
            const account = result.result.account || result.result.meta?.account;
            assert.ok(account.conserved, command);
            assert.deepStrictEqual([account.confirmed, account.unverified, account.nonCall.references], counts, command);
            assert.deepStrictEqual(account.callNotResolved.map(site => site.line), unresolved, command);
        }
    }

    for (const ext of ['js', 'jsx', 'ts', 'tsx', 'html']) {
        it('distinguishes confirmed, uncertain and unrelated calls next to a reference in .' + ext, () => {
            const script = [
                'class Handler { send(a, b) { return a + b; } }',
                'class Other { send(a, b) { return a * b; } }',
                'function run(unknown) {',
                '  const h = new Handler(), other = new Other();',
                '  const f = h.send.bind(h, 1, 2); other.send(3, 4);',
                '  const g = h.send; other.send(5, 6); other.send(7, 8);',
                '  const q = h.send.bind(h, 9); other.send(10, 11); unknown.send(12, 13);',
                '  const p = h.send.bind(h, 14); h.send(15, 16);',
                '  const label = "💳"; h["send"].bind(h, 17); other["send"](18, 19);',
                '  other.send(h.send, 20);',
                '}',
            ].join('\r\n');
            const source = ext === 'html' ? '<header>💳</header>\n<script type="module">' + script + '</script>' : script;
            const dir = tmp({ ['rates.' + ext]: source });
            try {
                const index = idx(dir);
                checkAccounts(index, 'send', [1, 1, 4]);
                const impact = index.impact('send', { className: 'Handler' });
                assert.strictEqual(impact.callableReferences.length, 6);
                assert.deepStrictEqual(impact.unverifiedSites.map(site => site.reason), ['method-ambiguous']);
            } finally { rm(dir); }
        });
    }

    it('uses physical columns after an HTML and Unicode prefix on the same row', () => {
        const dir = tmp({ 'rates.html': [
            '<script>class Handler { send(a) { return a; } } class Other { send(a) { return 2*a; } }</script>',
            '<header>💳</header><script>const h = new Handler(), other = new Other(); ' +
                'const f = h.send.bind(h, 1); other.send(2);</script>',
        ].join('\n') });
        try {
            const impact = idx(dir).impact('send', { className: 'Handler' });
            assert.deepStrictEqual(impact.callableReferences.map(site => site.line), [2]);
            assert.strictEqual(impact.account.nonCall.references, 1);
            assert.deepStrictEqual(impact.unverifiedSites, []);
        } finally { rm(dir); }
    });

    it('matches the precise adapter span and retains a nested unresolved call', () => {
        const dir = tmp({ 'rates.js': [
            'class Handler { bind(a, b) { return a + b; } }',
            'function run(unknown) {',
            '  const h = new Handler();',
            '  const f = h.bind.bind(h, 1, 2);',
            '  const g = h["bind"]["bind"](h, 3, 4);',
            '  const p = h.bind.bind(h, unknown.bind(5, 6), 7);',
            '}',
        ].join('\n') });
        try { checkAccounts(idx(dir), 'bind', [0, 1, 2], [6]); } finally { rm(dir); }
    });

    it('retains the unresolved row when the exclusion has no span or covers just one other invocation', () => {
        const dir = tmp({ 'rates.js': 'other.send(h.send); third.send(1);\nother.send(h.send);' });
        try {
            const index = idx(dir);
            const file = path.join(dir, 'rates.js');
            const call = index.getCachedCalls(file).find(c => c.receiver === 'other');
            const site = { start: call.callStart, end: call.callEnd, line: 1 };
            assert.ok(Number.isInteger(site.start) && site.end > site.start);
            for (const exact of [false, true]) {
                const account = buildAccount(index, 'send', {
                    groundSet: computeGroundSet(index, 'send'),
                    referenceEntries: [1, 2].map(line => ({ file, line, referenceUse: 'value-argument' })),
                    excludedEntries: [{ file, line: 1, reason: 'receiver-type-mismatch',
                        ...(exact && { provenance: { facts: { site } } }) },
                    { file, line: 2, reason: 'receiver-type-mismatch' }],
                });
                assert.ok(account.conserved);
                assert.deepStrictEqual(account.callNotResolved.map(row => row.line), [1, 2]);
            }
        } finally { rm(dir); }
    });

    it('does not turn a Rust method pointer into an invocation of an unrelated method', () => {
        const dir = tmp({ 'lib.rs': [
            'struct Folder { nested: Vec<Folder> }',
            'impl Folder {',
            '    fn iter(&self) -> std::slice::Iter<\'_, Folder> {',
            '        self.nested.iter()',
            '    }',
            '    fn count(&self) -> usize {',
            '        self.nested.iter().flat_map(Folder::iter).count()',
            '    }',
            '}',
        ].join('\n') });
        try {
            const impact = idx(dir).impact('iter', { className: 'Folder' });
            assert.deepStrictEqual(impact.callableReferences.map(site => site.line), [7]);
            assert.strictEqual(impact.account.nonCall.references, 1);
            assert.strictEqual(impact.account.excluded.total, 1);
            assert.deepStrictEqual(impact.unverifiedSites, []);
            assert.ok(impact.account.conserved);
        } finally { rm(dir); }
    });

    it('preserves Go method values next to a distinct receiver call', () => {
        const dir = tmp({ 'rates.go': [
            'package rates',
            'type Handler struct{}',
            'func (h Handler) Send(a, b int) int { return a + b }',
            'type Other struct{}',
            'func (h Other) Send(a, b int) int { return a * b }',
            'func Run() {',
            '  h, other := Handler{}, Other{}',
            '  f := h.Send; other.Send(1, 2); _ = f',
            '  g := h.Send; h.Send(3, 4); _ = g',
            '}',
        ].join('\n') });
        try { checkAccounts(idx(dir), 'Send', [1, 0, 1]); } finally { rm(dir); }
    });
});

describe('fix #789: display filters count unresolved ground calls', () => {
    const { execute } = require('../core/execute');
    const { formatPublicJson, formatPublicText } = require('../core/output/public');
    const files = {
        'pricing.go': 'package pricing\nfunc quoteOrder(order int) int { return order * 100 }',
        'adapter.go': 'package pricing\nfunc run(quoteOrder func(int) int, order int) int { return quoteOrder(order) }',
        'adapter_test.go': 'package pricing\nfunc runTest(quoteOrder func(int) int, order int) int { return quoteOrder(order) }',
    };

    it('reconciles omitted, partial and unfiltered listings in text, lines and JSON', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            for (const [command, options] of [
                ['show', { sections: 'callers' }], ['show', { lines: true }],
                ['impact', {}], ['impact', { lines: true }],
                ['trace', { direction: 'callers' }], ['trace', { direction: 'callers', to: 'entrypoints' }],
            ]) {
                for (const [scope, hidden] of [[{}, 0], [{ exclude: 'test' }, 1], [{ exclude: 'adapter' }, 2]]) {
                    const params = { name: 'quoteOrder', all: true, ...options, ...scope };
                    const response = execute(index, command, { ...params });
                    assert.ok(response.ok, response.error);
                    const text = formatPublicText(command, response.result, params, response);
                    const json = JSON.parse(formatPublicJson(command, response.result, params, response)).data;
                    const account = json.context?.meta.account || json.account;
                    assert.strictEqual(account.unverified, 2);
                    assert.strictEqual(account.conserved, true);
                    assert.strictEqual(account.filtered?.total || 0, hidden, text);
                    assert.strictEqual(account.filtered?.byFlag.exclude || 0, hidden);
                    assert.strictEqual(text.includes('FILTERED:'), hidden > 0);
                    assert.strictEqual(text.includes('adapter_test.go:2'), hidden === 0);
                    assert.strictEqual(text.includes('adapter.go:2'), hidden < 2);
                }
            }
        } finally { rm(dir); }
    });

    it('adds hidden ground calls to existing exclusions, including type and about accounts', () => {
        const dir = tmp({ ...files, 'adapter_direct.go': 'package pricing\nfunc direct(x int) int { return quoteOrder(x) }' });
        try {
            const index = idx(dir);
            const options = { exclude: ['adapter'] };
            const name = 'quoteOrder';
            for (const account of [
                index.about(name, options).account,
                index.context(name, options).meta.account,
                index.impact(name, options).account,
            ]) {
                assert.strictEqual(account.filtered.total, 3);
                assert.strictEqual(account.filtered.byFlag.exclude, 3);
                assert.strictEqual(account.confirmed, 1);
                assert.strictEqual(account.unverified, 2);
            }
            const response = execute(index, 'show', { name, sections: 'callers', includeTests: false });
            assert.strictEqual(response.result.context.meta.account.filtered.total, 1);
            assert.strictEqual(response.result.context.unverifiedCallers.length, 1);
            const down = execute(index, 'show', { name, sections: 'callees,dependencies', exclude: 'adapter' });
            assert.strictEqual(down.result.context.meta.account, undefined);
            assert.ok(down.result.dependencies.meta.calleeAccount.conserved);

            fs.writeFileSync(path.join(dir, 'pricing.go'), 'package pricing\ntype quoteOrder int');
            index.build(null, { quiet: true });
            const type = index.context(name, options);
            assert.strictEqual(type.meta.account.filtered.total, 3);
            assert.strictEqual(type.unverifiedCallers.length, 0);
        } finally { rm(dir); }
    });

    it('counts hidden candidates beyond the enrichment cap once per applied filter', () => {
        const many = { ...files };
        for (let i = 0; i < 8; i++) {
            many[`adapter_${i}.go`] = `package pricing\nfunc direct${i}(x int) int { return quoteOrder(x) }`;
        }
        const dir = tmp(many);
        try {
            const index = idx(dir);
            const hidden = index.about('quoteOrder', { maxCallers: 1, exclude: ['adapter'] });
            assert.strictEqual(hidden.account.filtered.total, 10);
            const options = { maxCallers: 1, minConfidence: 1, exclude: ['test'] };
            const about = index.about('quoteOrder', options);
            assert.strictEqual(about.confidenceFiltered, 8);
            assert.strictEqual(about.account.filtered.total, 9);
            assert.deepStrictEqual(about.account.filtered, index.context('quoteOrder', options).meta.account.filtered);
        } finally { rm(dir); }
    });
});

describe('account record eligibility', () => {
    it('classifies only matching unclaimed constructions while preserving aliases and non-call kinds', () => {
        const callers = require('../core/callers');
        const { classifyGroundLines } = require('../core/account');
        const original = { get: callers.getCachedCallsBearing, noCall: callers._recordIsNoCall };
        const file = path.join(process.cwd(), 'account-input.cpp');
        const calls = [
            { name: 'unrelated', line: 1, constructorSyntax: 'default' },
            { name: 'target', line: 2, constructorSyntax: 'default' },
            { name: 'target', line: 3, constructorSyntax: 'default', noCall: true },
            { name: 'target', line: 4, memberInitializer: true, noCall: true },
            { name: 'target', line: 5, parenthesizedCallee: true, noCall: true },
            { name: 'target', line: 6 },
            { name: 'alias', resolvedName: 'target', line: 7, parenthesizedCallee: true },
            { name: 'alias', resolvedNames: ['target'], line: 8 },
            { name: 'target', line: 9, isFunctionReference: true },
            { name: 'target', line: 10, constructorSyntax: 'implicit' },
            { name: 'target', line: 11, isTypeReference: true },
            { name: 'target', line: 12, constructorSyntax: 'default' },
            { name: 'target', line: 99, memberInitializer: true },
        ];
        const index = {
            files: new Map([[file, { relativePath: 'account-input.cpp' }]]),
            symbols: new Map([['target', [{ file, startLine: 13 }]]]),
            _getCachedUsages: () => [1, 3, 4, 5, 9, 10, 11].map(line =>
                ({ line, usageType: line === 5 ? 'call' : 'reference' })),
        };
        const ground = { perFile: new Map([[file, Array.from({ length: 14 }, (_, i) => i + 1)]]) };
        const claimed = { key: (_file, line) => line, has: line => line === 2 };
        try {
            for (const records of [calls, [...calls].reverse()]) {
                const inspected = [];
                callers.getCachedCallsBearing = () => records;
                callers._recordIsNoCall = (_index, _file, call) => {
                    inspected.push(call.line);
                    return !!call.noCall;
                };
                const result = classifyGroundLines(index, 'target', ground, claimed);
                assert.deepStrictEqual(result.nonCall,
                    { imports: 0, definitions: 1, references: 7, unclassifiedText: 1, total: 9 });
                assert.deepStrictEqual(result.callNotResolved.map(site => site.line), [6, 7, 8, 12]);
                assert.deepStrictEqual(inspected.sort((a, b) => a - b), [3, 4, 5, 12]);
            }
        } finally {
            callers.getCachedCallsBearing = original.get;
            callers._recordIsNoCall = original.noCall;
        }
    });
});

/**
 * Build the account for a symbol. Prefers the ENGINE-composed account
 * (ctx.meta.account from collectAccount instrumentation); falls back to a
 * manual composition for symbols with no definition (context returns null).
 * STRICT since Phase 2: the invariant must hold exactly, always.
 */
function accountForSymbol(index, name, { log = false } = {}) {
    index._beginOp();
    try {
        const ctx = index.context(name);
        let account;
        if (ctx && ctx.meta && ctx.meta.account) {
            account = ctx.meta.account;
        } else {
            // No definition (or class-type context) — manual composition over
            // the raw text ground set with no engine claims.
            const groundSet = computeGroundSet(index, name);
            const confirmedEntries = ((ctx && ctx.callers) || []).map(c => ({ file: c.file, line: c.line }));
            account = buildAccount(index, name, { groundSet, confirmedEntries });
        }

        // The arithmetic identity must hold unconditionally — a non-zero
        // residual means double-counting or a classification bug.
        const sum = account.confirmed + account.unverified + account.nonCall.total
            + account.excluded.total + account.unparsed.lines
            + (account.unsupported ? account.unsupported.lines : 0) + account.unaccounted;
        assert.strictEqual(sum, account.groundTotal,
            `buckets must sum to groundTotal for "${name}": ${JSON.stringify(account)}`);
        assert.strictEqual(account.unaccounted, 0,
            `unaccounted must be 0 for "${name}": ${JSON.stringify(account)}`);
        assert.ok(account.conserved, `account.conserved must be true for "${name}"`);
        assert.strictEqual(account.contract.kind, 'literal-name-text-partition');
        assert.strictEqual(account.contract.semanticComplete, false,
            'text conservation must never be represented as semantic completeness');
        assert.strictEqual(account.contract.safeToDelete, false,
            'a zero literal-name partition is not deletion proof');
        assert.strictEqual(account.contract.textComplete,
            account.unparsed.fileCount === 0 && account.unreadableFiles.length === 0 &&
                (!account.unsupported || account.unsupported.lines === 0),
            'parse/read failures and unsupported-language occurrences must degrade the text contract');

        if (log && account.callNotResolved && account.callNotResolved.length > 0) {
            console.log(`  [gap] "${name}": ${account.callNotResolved.length} call line(s) not claimed by engine`,
                account.callNotResolved.slice(0, 3).map(c => `${c.relativePath}:${c.line}`).join(', '));
        }
        return account;
    } finally {
        index._endOp();
    }
}

// ── Per-language ground-set fixtures with hand-counted occurrences ──────────
// Each template defines exactly which lines word-boundary-match `target`.
const CONSERVATION_FIXTURES = {
    javascript: {
        files: {
            'package.json': '{"name":"t"}',
            'lib.js': [
                'function target() { return 1; }',            // def
                'function caller() { return target(); }',     // call
                '// target appears in this comment',           // comment
                'const s = "target in string";',               // string
                'module.exports = { target, caller };',        // export ref
            ].join('\n'),
        },
        expectedTotal: 5,
        minUnclassified: 2, // comment + string
    },
    typescript: {
        files: {
            'package.json': '{"name":"t"}',
            'lib.ts': [
                'export function target(): number { return 1; }',
                'export function caller(): number { return target(); }',
                '// target appears in this comment',
                'const s = "target in string";',
            ].join('\n'),
        },
        expectedTotal: 4,
        minUnclassified: 2,
    },
    python: {
        files: {
            'lib.py': [
                'def target():',
                '    return 1',
                '',
                'def caller():',
                '    # target appears in this comment',
                '    s = "target in string"',
                '    return target()',
            ].join('\n'),
        },
        expectedTotal: 4,
        minUnclassified: 2,
    },
    go: {
        files: {
            'go.mod': 'module test\n\ngo 1.21',
            'lib.go': [
                'package main',
                '',
                'func target() int { return 1 }',
                '',
                'func caller() int {',
                '\t// target appears in this comment',
                '\ts := "target in string"',
                '\t_ = s',
                '\treturn target()',
                '}',
            ].join('\n'),
        },
        expectedTotal: 4,
        minUnclassified: 2,
    },
    rust: {
        files: {
            'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"',
            'lib.rs': [
                'fn target() -> i32 { 1 }',
                '',
                'fn caller() -> i32 {',
                '    // target appears in this comment',
                '    let s = "target in string";',
                '    let _ = s;',
                '    target()',
                '}',
            ].join('\n'),
        },
        expectedTotal: 4,
        minUnclassified: 2,
    },
    java: {
        files: {
            'Lib.java': [
                'public class Lib {',
                '    public static int target() { return 1; }',
                '    public static int caller() {',
                '        // target appears in this comment',
                '        String s = "target in string";',
                '        return target();',
                '    }',
                '}',
            ].join('\n'),
        },
        expectedTotal: 4,
        minUnclassified: 2,
    },
};

describe('conservation: ground-set semantics', () => {
    it('JS: hand-counted ground set with exact buckets', () => {
        const dir = tmp(CONSERVATION_FIXTURES.javascript.files);
        try {
            const index = idx(dir);
            index._beginOp();
            try {
                const ground = computeGroundSet(index, 'target');
                assert.strictEqual(ground.total, 5, 'def + call + comment + string + export = 5 lines');
                assert.strictEqual(ground.fileCount, 1);
                assert.strictEqual(ground.unparsed.lines, 0);
            } finally { index._endOp(); }

            const account = accountForSymbol(index, 'target', { log: true });
            assert.strictEqual(account.groundTotal, 5);
            // comment + string can never be claimed by anything
            assert.ok(account.nonCall.unclassifiedText >= 2,
                `comment+string lines must land in unclassifiedText: ${JSON.stringify(account.nonCall)}`);
            // the call line must be claimed (confirmed) or surface as unverified — never vanish
            assert.ok(account.confirmed + account.unverified >= 1,
                `call line must be confirmed or unverified: ${JSON.stringify(account)}`);
        } finally { rm(dir); }
    });

    it('JS: word-boundary semantics — substring inside identifier does not count', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                'function parse(x) { return x; }',
                'function myParse(x) { return x; }',          // "parse" inside myParse: NOT a \\bparse\\b match
                'const spectrum = 1;',                          // unrelated
                'module.exports = { parse, myParse };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            index._beginOp();
            try {
                const ground = computeGroundSet(index, 'parse');
                // line 1 (def) and line 4 (export) only
                assert.strictEqual(ground.total, 2, `\\bparse\\b must not match inside myParse: ${ground.total}`);
            } finally { index._endOp(); }
        } finally { rm(dir); }
    });

    it('JS: builtin token lands in unclassifiedText (scanner-skipped, honestly unclassified)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                'function run(s) { return JSON.parse(s); }',   // `parse` via builtin member — scanner skips
                'module.exports = { run };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const account = accountForSymbol(index, 'parse');
            assert.strictEqual(account.groundTotal, 1);
            assert.strictEqual(account.conserved, true);
            // however the line is classified, it must be accounted — not silently dropped
            const sum = account.confirmed + account.unverified + account.nonCall.total + account.excluded.total;
            assert.strictEqual(sum, 1, `the JSON.parse line must land in exactly one bucket: ${JSON.stringify(account)}`);
        } finally { rm(dir); }
    });

    forEachLanguage((lang) => {
        const fixture = CONSERVATION_FIXTURES[lang];
        if (!fixture) return;
        it(`${lang}: ground total matches hand count and arithmetic conserves`, () => {
            const dir = tmp(fixture.files);
            try {
                const index = idx(dir);
                index._beginOp();
                try {
                    const ground = computeGroundSet(index, 'target');
                    assert.strictEqual(ground.total, fixture.expectedTotal,
                        `${lang}: hand-counted ground total`);
                } finally { index._endOp(); }

                const account = accountForSymbol(index, 'target', { log: true });
                assert.strictEqual(account.groundTotal, fixture.expectedTotal);
                assert.ok(account.nonCall.unclassifiedText >= fixture.minUnclassified,
                    `${lang}: comment/string lines land in unclassifiedText: ${JSON.stringify(account.nonCall)}`);
                assert.ok(account.confirmed + account.unverified >= 1,
                    `${lang}: the call line must be visible (confirmed or unverified): ${JSON.stringify(account)}`);
            } finally { rm(dir); }
        });
    });
});

describe('conservation: parse-failure surfacing', () => {
    it('failed-file lines are counted as unparsed, never silently missing', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'ok.js': 'function target() { return 1; }\nfunction c() { return target(); }\nmodule.exports = { target, c };',
        });
        try {
            const index = idx(dir);
            // Deterministic injection: a readable file the index failed to parse.
            // (Real triggers are platform-dependent; the contract is about how
            // failedFiles are SURFACED, not how they got there.)
            const failedPath = path.join(dir, 'legacy', 'old-parser.js');
            fs.mkdirSync(path.dirname(failedPath), { recursive: true });
            fs.writeFileSync(failedPath, 'function uses() { return target(); }\n// target mentioned\n');
            index.failedFiles.add(failedPath);

            index._beginOp();
            try {
                const ground = computeGroundSet(index, 'target');
                assert.strictEqual(ground.unparsed.fileCount, 1);
                assert.strictEqual(ground.unparsed.lines, 2, 'both matching lines in the failed file count');
                assert.deepStrictEqual(ground.unparsed.files, [path.join('legacy', 'old-parser.js')]);
                // 3 lines in ok.js + 2 unparsed
                assert.strictEqual(ground.total, 5);
            } finally { index._endOp(); }

            const account = accountForSymbol(index, 'target');
            assert.strictEqual(account.unparsed.lines, 2);
            assert.strictEqual(account.conserved, true);
        } finally { rm(dir); }
    });

    it('unreadable failed files are listed but stay outside the arithmetic', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'ok.js': 'function target() { return 1; }\nmodule.exports = { target };',
        });
        try {
            const index = idx(dir);
            index.failedFiles.add(path.join(dir, 'gone.js')); // never existed on disk
            index._beginOp();
            try {
                const ground = computeGroundSet(index, 'target');
                assert.deepStrictEqual(ground.unreadableFiles, ['gone.js']);
                assert.strictEqual(ground.unparsed.lines, 0);
                assert.strictEqual(ground.total, 2);
            } finally { index._endOp(); }
        } finally { rm(dir); }
    });
});

describe('conservation: beyond-text claims (alias-resolved callers)', () => {
    it('alias call site is counted in beyondText, not the ground arithmetic', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function parse(input) { return input; }\nmodule.exports = { parse };',
            'app.js': [
                'const { parse } = require("./lib");',
                'const myParse = parse;',
                'function run() { return myParse("x"); }',     // engine resolves via alias; line has NO \\bparse\\b
                'module.exports = { run };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const account = accountForSymbol(index, 'parse');
            assert.strictEqual(account.conserved, true, `invariant holds with alias claims: ${JSON.stringify(account)}`);
            assert.ok(account.beyondText.count >= 1,
                `alias caller line (no word-boundary match) must be counted beyondText: ${JSON.stringify(account)}`);
        } finally { rm(dir); }
    });
});

describe('conservation: baseline invariant across fixture symbols', () => {
    // Lenient mode (Phase 1): arithmetic identity asserted, engine gaps logged.
    // Phase 2 flips allowUnaccounted to false project-wide.
    it('every defined function in a mixed fixture conserves', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'service.js': [
                'const { helper } = require("./util");',
                'function processData(input) {',
                '  // processData is the entry — helper does the work',
                '  return helper(input);',
                '}',
                'class Engine {',
                '  start() { return processData("go"); }',
                '  stop() { return this.start(); }',
                '}',
                'module.exports = { processData, Engine };',
            ].join('\n'),
            'util.js': [
                'function helper(x) { return x; }',
                'function unused() { return "helper unused"; }',
                'module.exports = { helper };',
            ].join('\n'),
            'app.test.js': [
                'const { processData } = require("./service");',
                'test("processData works", () => { processData("x"); });',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            for (const name of ['processData', 'helper', 'start', 'unused']) {
                const account = accountForSymbol(index, name, { log: true });
                assert.strictEqual(account.conserved, true, `"${name}" must conserve`);
                assert.ok(account.groundTotal > 0, `"${name}" must have ground occurrences`);
            }
        } finally { rm(dir); }
    });
});

describe('conservation: drop points carry reasons (Phase 2 engine instrumentation)', () => {
    function engineAccount(index, name, options = {}) {
        index._beginOp();
        try {
            const ctx = index.context(name, options);
            assert.ok(ctx && ctx.meta && ctx.meta.account, `context must carry meta.account for "${name}"`);
            return ctx.meta.account;
        } finally { index._endOp(); }
    }

    it('JS: obj.method() without receiver evidence -> unverified, not invisible', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'svc.js': 'function run(m) { return m.helper(); }\nmodule.exports = { run };',
        });
        try {
            const account = engineAccount(idx(dir), 'helper');
            assert.ok(account.unverified >= 1,
                `m.helper() must surface as unverified: ${JSON.stringify(account)}`);
            assert.strictEqual(account.conserved, true);
        } finally { rm(dir); }
    });

    it('Go: stdlib package call -> excluded external-package', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21',
            'lib.go': 'package main\n\nfunc Println(s string) {}\n',
            'app.go': 'package main\n\nimport "fmt"\n\nfunc run() {\n\tfmt.Println("x")\n}\n',
        });
        try {
            const account = engineAccount(idx(dir), 'Println');
            assert.ok(account.excluded.byReason['external-package'],
                `fmt.Println must be excluded as external-package: ${JSON.stringify(account.excluded)}`);
            assert.strictEqual(account.conserved, true);
        } finally { rm(dir); }
    });

    it('Go: method call vs standalone target -> excluded method-kind-mismatch', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21',
            'lib.go': 'package main\n\nfunc Errorf(s string) {}\n',
            'app.go': [
                'package main',
                '',
                'type T struct{}',
                '',
                'func (t *T) Errorf(s string) {}',
                '',
                'func run(t *T) {',
                '\tt.Errorf("x")',
                '}',
            ].join('\n') + '\n',
        });
        try {
            // Scope the query to the standalone definition in lib.go
            const account = engineAccount(idx(dir), 'Errorf', { file: 'lib.go' });
            assert.strictEqual(account.conserved, true);
            // t.Errorf() targets the method, not the standalone — it must land in
            // a non-confirmed bucket (excluded with a kind/definition reason).
            assert.ok(account.excluded.total >= 1,
                `t.Errorf() must be excluded with a reason: ${JSON.stringify(account)}`);
        } finally { rm(dir); }
    });

    it('JS: call bound to a different same-name definition -> excluded other-definition', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'a.js': 'function process(x) { return x; }\nmodule.exports = { process };',
            'b.js': 'function process(y) { return y * 2; }\nfunction useB() { return process(1); }\nmodule.exports = { useB };',
        });
        try {
            // Scope the query to a.js's definition — b.js's call binds to b.js's own process
            const account = engineAccount(idx(dir), 'process', { file: 'a.js' });
            assert.strictEqual(account.conserved, true);
            assert.ok(account.excluded.total >= 1,
                `b.js process(1) must be excluded (bound to other definition): ${JSON.stringify(account)}`);
            assert.strictEqual(account.confirmed, 0,
                `no confirmed callers for a.js process: ${JSON.stringify(account)}`);
        } finally { rm(dir); }
    });

    it('engine account equals manual ground arithmetic on the same fixture', () => {
        const dir = tmp(CONSERVATION_FIXTURES.javascript.files);
        try {
            const index = idx(dir);
            const account = engineAccount(index, 'target');
            index._beginOp();
            try {
                const ground = computeGroundSet(index, 'target');
                assert.strictEqual(account.groundTotal, ground.total,
                    'engine account ground total must equal raw computeGroundSet');
            } finally { index._endOp(); }
        } finally { rm(dir); }
    });
});

describe('conservation: tree/diffImpact/verify/plan/context-callees/smart run the contract', () => {
    it('blast/reverseTrace carry root account + tree account; trace down carries callee rollup', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function inner() { return 1; }\nfunction outer() { return inner(); }\nmodule.exports = { inner, outer };',
            'app.js': 'const { outer } = require("./lib");\nfunction main() { return outer(); }\nmodule.exports = { main };',
        });
        try {
            const index = idx(dir);
            const { execute } = require('../core/execute');
            for (const cmd of ['blast', 'reverseTrace']) {
                const r = execute(index, cmd, { name: 'inner' });
                assert.ok(r.ok, `${cmd} should succeed`);
                assert.ok(r.result.account, `${cmd} must carry the root text-ground account`);
                assert.ok(r.result.account.conserved, `${cmd} root account must conserve`);
                assert.ok(r.result.treeAccount, `${cmd} must carry the tree account`);
                assert.ok(Array.isArray(r.result.unverifiedFrontier), `${cmd} must carry the frontier array`);
            }
            const t = execute(index, 'trace', { name: 'outer' });
            assert.ok(t.ok, 'trace should succeed');
            assert.ok(t.result.treeAccount, 'trace down must carry the callee rollup');
            assert.ok(t.result.treeAccount.callSites, 'callee rollup has callSites buckets');
            const cs = t.result.treeAccount.callSites;
            assert.strictEqual(cs.total,
                cs.confirmed + cs.unverified + cs.external + cs.excluded + cs.filtered,
                'callee rollup must conserve');
        } finally { rm(dir); }
    });

    it('diffImpact runs the contract — per-symbol account + tiered callers (v4)', () => {
        const { execFileSync } = require('child_process');
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                'class Store {',
                '  save(x) { return x; }',
                '}',
                'function save(x) { return x + 1; }',
                'module.exports = { Store, save };',
            ].join('\n'),
            'app.js': [
                'const { save } = require("./lib");',
                '// save is called at startup',
                'function main() { return save(5); }',
                'function other(db) { return db.save(1); }',
            ].join('\n'),
        });
        try {
            execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
            execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
            execFileSync('git', ['-c', 'user.email=t@t.c', '-c', 'user.name=T', 'commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
            // Modify the standalone save()
            fs.writeFileSync(path.join(dir, 'lib.js'), [
                'class Store {',
                '  save(x) { return x; }',
                '}',
                'function save(x) { return x + 2; }',
                'module.exports = { Store, save };',
            ].join('\n'));

            const index = idx(dir);
            const { execute } = require('../core/execute');
            const r = execute(index, 'diffImpact', { base: 'HEAD' });
            assert.ok(r.ok, 'diffImpact should succeed');
            const fn = (r.result.functions || []).find(f => f.name === 'save');
            assert.ok(fn, 'modified save should be reported');

            // Confirmed tier: the bound direct call
            assert.ok(fn.callers.some(c => c.callerName === 'main' && c.tier === 'confirmed'),
                'main() direct call must be a confirmed caller');
            // Unverified tier: evidence-less method call is VISIBLE with a reason,
            // never silently dropped (pre-v4 diffImpact dropped it)
            assert.ok(fn.unverifiedCallers.some(u => u.callerName === 'other' && u.reason),
                `db.save(1) must appear in unverifiedCallers with a reason: ${JSON.stringify(fn.unverifiedCallers)}`);

            // Per-symbol conservation account
            assert.ok(fn.account, 'per-symbol account must be present');
            assert.ok(fn.account.conserved, `account must conserve: ${JSON.stringify(fn.account)}`);
            const a = fn.account;
            assert.strictEqual(
                a.confirmed + a.unverified + a.nonCall.total + a.excluded.total + a.unparsed.lines
                    + (a.unsupported ? a.unsupported.lines : 0) + a.unaccounted,
                a.groundTotal, 'buckets must sum to groundTotal');

            // Summary carries both bands
            assert.strictEqual(r.result.summary.totalCallSites, 1, 'confirmed count');
            assert.strictEqual(r.result.summary.unverifiedCallSites, 1, 'unverified count');
        } finally { rm(dir); }
    });

    it('verify/plan run the contract — account + visible unverified band (v4)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': [
                'class Store {',
                '  save(x) { return x; }',
                '}',
                'function save(x) { return x + 1; }',
                'module.exports = { Store, save };',
            ].join('\n'),
            'app.js': [
                'const { save } = require("./lib");',
                'function main() { return save(5); }',
                'function other(db) { return db.save(1, 2); }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const { execute } = require('../core/execute');

            const v = execute(index, 'verify', { name: 'save', file: 'lib.js', line: 4 });
            assert.ok(v.ok, 'verify should succeed');
            // Confirmed band arg-checked as before
            assert.strictEqual(v.result.totalCalls, 1, 'confirmed band: the bound direct call');
            assert.strictEqual(v.result.valid, 1);
            // Unverified band visible with reason — pre-v4 verify silently dropped it
            assert.strictEqual(v.result.unverifiedCount, 1, 'db.save must be visible unverified');
            assert.ok(v.result.unverifiedSites[0].reason, 'unverified site carries a reason');
            // Conservation account
            assert.ok(v.result.account, 'verify must carry the account');
            assert.ok(v.result.account.conserved, `verify account must conserve: ${JSON.stringify(v.result.account)}`);

            // BUG-BW lockstep under the contract: plan's confirmed sites === verify's
            const p = execute(index, 'plan', { name: 'save', file: 'lib.js', line: 4, addParam: 'opt' });
            assert.ok(p.ok, 'plan should succeed');
            assert.strictEqual(p.result.changeSummary.calls, v.result.totalCalls,
                'plan call edits must equal verify totalCalls');
            assert.strictEqual(p.result.changeSummary.definitions, 1,
                'plan must separately include the selected declaration edit');
            assert.strictEqual(
                p.result.totalChanges,
                v.result.totalCalls + p.result.changeSummary.definitions,
                'plan totalChanges includes calls plus the declaration edit');
            assert.strictEqual(p.result.unverifiedCount, v.result.unverifiedCount,
                'plan and verify agree on the unverified band');
            assert.ok(p.result.account && p.result.account.conserved, 'plan account must conserve');
        } finally { rm(dir); }
    });

    it('advisory commands self-label (v4 two-tier surface)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function helperFn(x) { return x; }\nfunction helperUtil() { return helperFn(2); }\nmodule.exports = { helperFn, helperUtil };',
            'app.js': 'const { helperFn } = require("./lib");\nfunction main() { return helperFn(1); }',
        });
        try {
            const index = idx(dir);
            assert.strictEqual(index.related('helperFn').advisory, 'similarity-heuristics',
                'related must self-label advisory');
            assert.strictEqual(index.example('helperFn').advisory, 'scored-selection',
                'example must self-label advisory');
            assert.strictEqual(index.parseStackTrace('at main (app.js:2:20)').advisory,
                'best-effort-frame-matching', 'stacktrace must self-label advisory');
        } finally { rm(dir); }
    });

    it('context/smart callee sides run the contract — calleeAccount + visible unverified callees (v4)', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.js': 'function inner() { return 1; }\nmodule.exports = { inner };',
            'app.js': [
                'const { inner } = require("./lib");',
                'function outer(db) {',
                '  db.mystery(1);',       // uncertain receiver — unresolved callee
                '  return inner();',       // confirmed callee
                '}',
                'module.exports = { outer };',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const { execute } = require('../core/execute');

            const c = execute(index, 'context', { name: 'outer' });
            assert.ok(c.ok, 'context should succeed');
            assert.ok(c.result.callees.some(x => x.name === 'inner'), 'inner is a confirmed callee');
            const acct = c.result.meta.calleeAccount;
            assert.ok(acct, 'context must carry the calleeAccount');
            assert.strictEqual(acct.totalSites,
                acct.confirmed + acct.unverified + acct.external.count + acct.excluded.total + acct.filtered.count,
                `callee account must conserve: ${JSON.stringify(acct)}`);
            assert.ok(Array.isArray(c.result.unverifiedCallees), 'unverifiedCallees band present');

            const s = execute(index, 'smart', { name: 'outer' });
            assert.ok(s.ok, 'smart should succeed');
            assert.ok(s.result.meta.calleeAccount, 'smart must carry the calleeAccount');
            assert.ok(Array.isArray(s.result.unverifiedCallees), 'smart unverifiedCallees band present');
            assert.strictEqual(s.result.meta.calleeAccount.conserved, true, 'smart callee account conserves');
        } finally { rm(dir); }
    });
});

describe('mixed-language repos: unsupported files enter the ground set', () => {
    const MIXED_FILES = {
        'package.json': '{"name":"mixed"}',
        'lib.js': 'function processPayment(order) { return order.total; }\nmodule.exports = { processPayment };',
        'app.js': 'const { processPayment } = require("./lib");\nfunction main() { processPayment({ total: 5 }); }\nmain();',
        'payments/processor.rb': 'def charge(order)\n  processPayment(order)\nend',
        'payments/report.rb': '# processPayment summary generator\nputs "processPayment totals"',
    };

    it('unsupported-language occurrences join groundTotal and conserve', () => {
        const dir = tmp(MIXED_FILES);
        try {
            const index = idx(dir);
            const account = accountForSymbol(index, 'processPayment');

            // grep truth: 4 JS lines + 3 Ruby lines
            assert.strictEqual(account.groundTotal, 7);
            assert.strictEqual(account.fileCount, 4);
            assert.strictEqual(account.unsupported.lines, 3);
            assert.strictEqual(account.unsupported.fileCount, 2);
            assert.deepStrictEqual(account.unsupported.files,
                [path.join('payments', 'processor.rb'), path.join('payments', 'report.rb')]);
            assert.deepStrictEqual(account.unsupported.languages, { Ruby: 3 });
            assert.strictEqual(account.unsupported.sitesTruncated, false);

            // Sites make the answer a superset of grep: file, line, text.
            assert.deepStrictEqual(account.unsupported.sites[0], {
                file: path.join('payments', 'processor.rb'),
                line: 2,
                text: 'processPayment(order)',
            });
            assert.strictEqual(account.unsupported.sites.length, 3);

            // Conserved, but the whole-text claim must be withdrawn.
            assert.strictEqual(account.conserved, true);
            assert.strictEqual(account.unaccounted, 0);
            assert.strictEqual(account.contract.textComplete, false,
                'partition-complete must not be claimed over a ground set with unanalyzed languages');
        } finally { rm(dir); }
    });

    it('a Ruby-only caller blocks the observed-text-zero claim', () => {
        const dir = tmp({
            'package.json': '{"name":"mixed"}',
            'lib.js': 'function orphanish() { return 1; }\nmodule.exports = { orphanish };',
            'worker.rb': 'orphanish()',
        });
        try {
            const index = idx(dir);
            const account = accountForSymbol(index, 'orphanish');
            assert.strictEqual(account.confirmed, 0);
            assert.strictEqual(account.unsupported.lines, 1);
            assert.strictEqual(account.contract.observedTextZero, false,
                'a possible .rb caller means zero-callers is NOT observed');
            assert.strictEqual(account.contract.textComplete, false);
        } finally { rm(dir); }
    });

    it('single-language repos keep the complete contract (zero bucket)', () => {
        const dir = tmp({
            'package.json': '{"name":"pure"}',
            'lib.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'app.js': 'const { helper } = require("./lib");\nhelper();',
        });
        try {
            const index = idx(dir);
            const account = accountForSymbol(index, 'helper');
            assert.strictEqual(account.unsupported.lines, 0);
            assert.strictEqual(account.unsupported.fileCount, 0);
            assert.strictEqual(account.contract.textComplete, true);
        } finally { rm(dir); }
    });

    it('contract lines state a claim over indexed source and list the unanalyzed sites', () => {
        const dir = tmp(MIXED_FILES);
        try {
            const index = idx(dir);
            const { execute } = require('../core/execute');
            const output = require('../core/output');
            const execution = execute(index, 'show', { name: 'processPayment' });
            assert.ok(execution.ok);
            const text = output.formatPublicText('show', execution.result,
                { name: 'processPayment' }, execution);
            assert.match(text, /ACCOUNT: "processPayment" occurs on 7 lines in 4 files/);
            assert.match(text, /3 unanalyzed, 0 unaccounted/);
            assert.match(text, /CONTRACT: text-complete over indexed source; 3 lines in unanalyzed source \(see WARNING\)/);
            assert.match(text, /WARNING: 3 lines in 2 unanalyzed files contain "processPayment" \(Ruby: 3\)/);
            assert.match(text, /payments\/processor\.rb:2 {2}processPayment\(order\)/);
        } finally { rm(dir); }
    });

    it('usages and tests disclose unsupported matches in note and JSON meta', () => {
        const dir = tmp(MIXED_FILES);
        try {
            const index = idx(dir);
            const { execute } = require('../core/execute');
            const output = require('../core/output');

            const usages = execute(index, 'usages', { name: 'processPayment' });
            assert.ok(usages.ok);
            assert.match(usages.note, /3 line\(s\) in 2 unanalyzed file\(s\) \(Ruby\) also match/);
            const usagesJson = JSON.parse(output.formatPublicJson(
                'usages', usages.result, { name: 'processPayment' },
                { ...usages, surface: 'cli' }));
            assert.strictEqual(usagesJson.meta.unsupportedMatches.lines, 3);
            assert.deepStrictEqual(usagesJson.meta.unsupportedMatches.languages, { Ruby: 3 });

            const tests = execute(index, 'tests', { name: 'processPayment' });
            assert.ok(tests.ok);
            assert.match(tests.note, /unanalyzed file\(s\) \(Ruby\) — their test files are invisible to UCN/);
            const testsJson = JSON.parse(output.formatPublicJson(
                'tests', tests.result, { name: 'processPayment' },
                { ...tests, surface: 'cli' }));
            assert.strictEqual(testsJson.meta.unsupportedMatches.lines, 3);
        } finally { rm(dir); }
    });

    it('site listings cap at 50 with sitesTruncated and full counts', () => {
        const manyLines = Array.from({ length: 60 }, (_, i) => `probe(${i})`).join('\n');
        const dir = tmp({
            'package.json': '{"name":"mixed"}',
            'lib.js': 'function probe() { return 1; }\nmodule.exports = { probe };',
            'bulk.rb': manyLines,
        });
        try {
            const index = idx(dir);
            const account = accountForSymbol(index, 'probe');
            assert.strictEqual(account.unsupported.lines, 60);
            assert.strictEqual(account.unsupported.sites.length, 50);
            assert.strictEqual(account.unsupported.sitesTruncated, true);
            assert.strictEqual(account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #507: calls through a module loaded by path stay in the partition', () => {
    it('confirmed for the loaded file, excluded for namesakes, unverified for runtime and unread paths', () => {
        const dir = tmp({
            'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
            'scripts/alpha.py': 'def main():\n    return 0\n',
            'scripts/beta.py': 'def main():\n    return 1\n',
            'tests/test_loads.py': [
                'import importlib.util',
                '',
                '',
                'def _load(path):',
                '    spec = importlib.util.spec_from_file_location("_x", path)',
                '    mod = importlib.util.module_from_spec(spec)',
                '    spec.loader.exec_module(mod)',
                '    return mod',
                '',
                '',
                'def test_alpha():',
                '    mod = importlib.util.module_from_spec(importlib.util.spec_from_file_location("_a", "scripts/alpha.py"))',
                '    assert mod.main() == 0',
                '',
                '',
                'def test_runtime(name="beta"):',
                '    mod = importlib.util.module_from_spec(importlib.util.spec_from_file_location("_r", f"scripts/{name}.py"))',
                '    assert mod.main() == 1',
                '',
                '',
                'def test_unread():',
                '    assert _load("scripts/beta.py").main() == 1',
                '    mod = _load("scripts/beta.py")',
                '    assert mod.main() == 1',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            // The strict invariant (buckets sum to the ground set, nothing unaccounted).
            assert.strictEqual(accountForSymbol(index, 'main').conserved, true);
            for (const file of ['scripts/alpha.py', 'scripts/beta.py']) {
                const def = index.find('main', { exact: true, file })[0];
                index._beginOp();
                try {
                    const raw = index.findCallers('main', { targetDefinitions: [def], collectAccount: true });
                    const excluded = raw.accountRaw.excludedEntries.filter(entry => entry.reason === 'other-module-path');
                    assert.deepStrictEqual(excluded.map(entry => entry.line), file === 'scripts/alpha.py' ? [] : [13]);
                } finally { index._endOp(); }
            }
        } finally { rm(dir); }
    });
});

describe('fix #513: one site, two definitions of a name in one module, one confirmation', () => {
    it('the export\'s site is confirmed for the exported member and excluded for the other one, both conserved', () => {
        const dir = tmp({
            'package.json': '{"name":"probe"}',
            'lib.js': 'var app = exports = module.exports = {};\n\napp.init = function init(a) {\n  return a;\n};\n\n' +
                'exports.render = function render(view, options) {\n  return view;\n};\n\n' +
                'var other = {};\nother.render = function (x) {\n  return x;\n};\n',
            'use.js': "var lib = require('./lib');\n\nlib.init(1);\nlib.render('a', {});\n",
        });
        try {
            const index = idx(dir);
            const { execute } = require('../core/execute');
            const tiers = {};
            for (const line of [7, 12]) {
                const result = execute(index, 'impact', { name: `lib.js:${line}:render`, all: true });
                assert.ok(result.ok, JSON.stringify(result));
                const account = result.result.account;
                const sum = account.confirmed + account.unverified + account.nonCall.total + account.excluded.total +
                    account.unparsed.lines + (account.unsupported ? account.unsupported.lines : 0) + account.unaccounted;
                assert.strictEqual(sum, account.groundTotal, JSON.stringify(account));
                assert.strictEqual(account.unaccounted, 0);
                assert.strictEqual(account.conserved, true);
                tiers[line] = { confirmed: account.confirmed, unverified: account.unverified, excluded: account.excluded.total };
            }
            assert.deepStrictEqual(tiers, {
                7: { confirmed: 1, unverified: 0, excluded: 0 },
                12: { confirmed: 0, unverified: 0, excluded: 1 },
            });
        } finally { rm(dir); }
    });
});

describe('fix #513: calls through a JavaScript module loaded by path stay in the partition', () => {
    it('confirmed for the loaded file, excluded for namesakes, unverified for runtime paths', () => {
        const script = name => `function main() {\n  return "${name}";\n}\nmodule.exports = { main };\n`;
        const dir = tmp({
            'package.json': '{"name":"probe"}',
            'app.js': script('app'),
            'scripts/alpha.js': script('alpha'),
            'scripts/beta.js': script('beta'),
            'tests/loads.js': "const path = require('path');\nconst ALPHA = path.resolve(__dirname, '../scripts/alpha.js');\n\n" +
                "function one() {\n  const a = require(ALPHA);\n  return a.main();\n}\n\n" +
                "function any(name) {\n  const m = require(`../scripts/${name}.js`);\n  return m.main();\n}\n\nmodule.exports = { one, any };\n",
        });
        try {
            const index = idx(dir);
            assert.strictEqual(accountForSymbol(index, 'main').conserved, true);
            const { execute } = require('../core/execute');
            const tiers = {};
            for (const file of ['app.js', 'scripts/alpha.js', 'scripts/beta.js']) {
                const result = execute(index, 'impact', { name: `${file}:1:main`, all: true });
                assert.ok(result.ok, JSON.stringify(result));
                const account = result.result.account;
                assert.strictEqual(account.unaccounted, 0);
                assert.strictEqual(account.conserved, true);
                tiers[file] = { confirmed: account.confirmed, unverified: account.unverified, excluded: account.excluded.total };
            }
            assert.deepStrictEqual(tiers, {
                'app.js': { confirmed: 0, unverified: 0, excluded: 2 },
                'scripts/alpha.js': { confirmed: 1, unverified: 1, excluded: 0 },
                'scripts/beta.js': { confirmed: 0, unverified: 1, excluded: 1 },
            });
        } finally { rm(dir); }
    });
});
