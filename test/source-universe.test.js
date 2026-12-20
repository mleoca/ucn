'use strict';

/**
 * core/source-universe.js: what a completeness claim ranges over.
 *
 * Source UCN reads without analyzing is searched per name (one scanner for
 * every command), a path nothing can be read from degrades every account,
 * and a declared-outside path belongs to no claim. These tests pin the
 * scanner against a whole-text reference, the byte budget, the model's
 * single ownership of raw discovery facts, and what an edit to unanalyzed
 * source does to a fresh, a cache-loaded and a long-lived index.
 */

require('./helpers/cache-root');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { tmp, rm, idx, runCli, runInteractive, McpClient } = require('./helpers');
const { ProjectIndex } = require('../core/project');
const { execute } = require('../core/execute');
const { saveCache, loadCache, isCacheStale } = require('../core/cache');
const { literalNameRegex } = require('../core/shared');
const universe = require('../core/source-universe');

function referenceLines(content, name) {
    const pattern = literalNameRegex(name);
    const lines = [];
    content.split('\n').forEach((line, i) => {
        if (line.includes(name) && pattern.test(line)) lines.push(i + 1);
    });
    return lines;
}

function chunked(content, sizes) {
    const chunks = [];
    for (let at = 0, i = 0; at < content.length; i++) {
        const size = sizes[i % sizes.length];
        chunks.push(content.slice(at, at + size));
        at += size;
    }
    return chunks;
}

function scanLines(chunks, name) {
    const lines = [];
    universe.scanChunksForName(chunks, name, line => lines.push(line));
    return lines;
}

describe('fix #777: usages coverage follows the inventory scope', () => {
    const mixed = {
        'package.json': '{}',
        'src/api.js': 'export function target(v) { return v; }\n// intro\ntarget(5); target(10);\ntarget("other");\n// target example\n',
        'src/a.test.js': 'target(0);\ntarget(1);',
        'src/a.test.rb': 'target(5)',
        'src/api.js.rb': 'target()',
        'src/unused.rb': 'targetΔ()',
        'src/vendor/tool.rb': 'target()',
        'outside/other.rb': 'target()\n'.repeat(60),
    };

    it('filters before sampling and preserves the full account for a handle', () => {
        const dir = tmp(mixed);
        try {
            const index = idx(dir);
            const scoped = execute(index, 'usages', { name: 'target', in: 'src', exclude: 'vendor,unused', excludeTests: true });
            assert.deepStrictEqual(scoped.result.unsupportedMatches.files, ['src/api.js.rb']);
            assert.deepStrictEqual(scoped.result.unsupportedMatches.sites, [
                { file: 'src/api.js.rb', line: 1, text: 'target()' },
            ]);
            assert.strictEqual(scoped.result.unsupportedMatches.sitesTruncated, false);
            const exact = execute(index, 'usages', { name: 'target', file: 'api.js' });
            assert.strictEqual(exact.result.unsupportedMatches, undefined);
            assert.strictEqual(exact.note, undefined);
            const partial = execute(index, 'usages', { name: 'target', file: 'src/api' });
            assert.deepStrictEqual(partial.result.unsupportedMatches.files, ['src/api.js.rb']);

            const pinned = execute(index, 'usages', { name: 'src/api.js:1:target' });
            assert.strictEqual(pinned.result.unsupportedMatches.lines, 63);
            assert.strictEqual(pinned.result.unsupportedMatches.sitesTruncated, true);
            const show = execute(index, 'show', { name: 'target' });
            assert.deepStrictEqual(show.result.context.meta.account.unsupported, pinned.result.unsupportedMatches);
        } finally { rm(dir); }
    });

    it('reports text-only scopes, even beyond file and size limits, and rejects missing paths and invalid handles', () => {
        const dir = tmp({
            '.ucn.json': JSON.stringify({ maxFiles: 1, maxFileSize: 100 }),
            'a.js': 'export function target() {}',
            'b.js': 'target()',
            'big.js': 'target();\n//' + 'x'.repeat(250),
            'legacy/example.rb': 'target()',
        });
        try {
            const index = idx(dir);
            for (const [scope, reason] of [
                [{ file: 'legacy/example.rb' }, 'unsupported-language'],
                [{ in: 'legacy' }, 'unsupported-language'],
                [{ file: 'b.js' }, 'max-files'],
                [{ file: 'big.js' }, 'max-file-size'],
            ]) {
                const response = execute(index, 'usages', { name: 'target', ...scope });
                assert.ok(response.ok, response.error);
                assert.strictEqual(response.result.length, 0);
                assert.deepStrictEqual(response.result.unsupportedMatches.reasons, { [reason]: 1 });
                assert.match(response.note, /1 line\(s\) in 1 unanalyzed/);
            }
            const zero = execute(index, 'usages', { name: 'missing', in: 'legacy' });
            assert.ok(zero.ok);
            assert.deepStrictEqual(zero.result, []);
            assert.strictEqual(zero.note, undefined);
            for (const scope of [
                { file: 'missing.rb' }, { in: 'missing' }, { name: 'legacy/example.rb:1:target' },
                { name: 'missing.js:1:target', file: 'legacy/example.rb' },
            ]) {
                const response = execute(index, 'usages', { name: 'target', ...scope });
                assert.strictEqual(response.ok, false);
                assert.match(response.error, /No files matched/);
            }
        } finally { rm(dir); }
    });

    it('does not open failed paths outside the requested inventory', () => {
        const dir = tmp(mixed);
        try {
            const index = idx(dir);
            for (const folder of ['src', 'outside']) {
                const file = path.join(dir, folder, 'broken.js');
                fs.writeFileSync(file, 'target();\ntarget();');
                index.failedFiles.add(file);
                index.failedFiles.add(path.join(dir, folder, 'gone.js'));
            }
            const scoped = execute(index, 'usages', { name: 'target', in: 'src' });
            assert.deepStrictEqual(scoped.result.analysisGaps, {
                unparsed: { fileCount: 1, lines: 2, files: ['src/broken.js'] },
                unreadableFiles: ['src/gone.js'],
            });
            assert.doesNotMatch(scoped.note, /outside/);
            const failedOnly = execute(index, 'usages', { name: 'target', file: 'outside/broken.js' });
            assert.deepStrictEqual(failedOnly.result.analysisGaps.unparsed.files, ['outside/broken.js']);
        } finally { rm(dir); }
    });

    it('prefers an exact unindexed path over a longer indexed path with the same spelling', () => {
        const dir = tmp({
            '.ucn.json': JSON.stringify({ maxFileSize: 100 }),
            'prefix/big.js': 'target()',
            'big.js': 'target();\n//' + 'x'.repeat(250),
            'legacy/example.rb': 'target()',
            'legacy/example.rb.js': 'target()',
        });
        try {
            const index = idx(dir);
            for (const file of ['big.js', 'legacy/example.rb']) {
                for (const selector of [file, './' + file, path.join(dir, file)]) {
                    const response = execute(index, 'usages', { name: 'target', file: selector });
                    assert.ok(response.ok, response.error);
                    assert.strictEqual(response.result.length, 0);
                    assert.deepStrictEqual(response.result.unsupportedMatches.files, [file]);
                }
                assert.strictEqual(execute(index, 'usages', { name: `${file}:1:target` }).ok, false);
            }
        } finally { rm(dir); }
    });

    it('uses whole suffixes across source types before substring fallback', () => {
        const dir = tmp({
            '.ucn.json': JSON.stringify({ maxFileSize: 100 }),
            'src/api.js': 'target()',
            'vendor/api.js': 'target();\n//' + 'x'.repeat(250),
            'src/pre-api.js': 'target()',
            'notes.rb': 'target()',
            'backup/notes.rb': 'target()',
            'legacy/hooks.rb': 'target()',
            'legacy/hooks.rb.js': 'target()',
        });
        try {
            const index = idx(dir);
            for (const file of ['notes.rb', './notes.rb', path.join(dir, 'notes.rb')]) {
                const root = execute(index, 'usages', { name: 'target', file });
                assert.deepStrictEqual(root.result.unsupportedMatches.files, ['notes.rb']);
            }
            const suffix = execute(index, 'usages', { name: 'target', file: 'api.js' });
            assert.deepStrictEqual(suffix.result.map(row => row.relativePath), ['src/api.js']);
            assert.deepStrictEqual(suffix.result.unsupportedMatches.files, ['vendor/api.js']);
            const text = execute(index, 'usages', { name: 'target', file: 'hooks.rb' });
            assert.strictEqual(text.result.length, 0);
            assert.deepStrictEqual(text.result.unsupportedMatches.files, ['legacy/hooks.rb']);
            const partial = execute(index, 'usages', { name: 'target', file: 'api' });
            assert.deepStrictEqual(partial.result.map(row => row.relativePath), ['src/api.js', 'src/pre-api.js']);
            assert.deepStrictEqual(partial.result.unsupportedMatches.files, ['vendor/api.js']);
            const explicit = execute(index, 'usages', { name: 'target', file: './src/api.js' });
            assert.deepStrictEqual(explicit.result.map(row => row.relativePath), ['src/api.js']);
        } finally { rm(dir); }
    });

    it('CLI JSON includes context for the visible prefix and scoped totals for the whole inventory', () => {
        const dir = tmp(mixed);
        try {
            const json = JSON.parse(runCli(dir, 'usages', ['target'], [
                '--json', '--no-cache', '--in=src', '--exclude-tests', '--exclude=vendor', '--limit=2', '--context=3',
            ]));
            assert.deepStrictEqual(json.data.map(u => u.line), [1, 3]);
            assert.deepStrictEqual(json.data[1].before, ['export function target(v) { return v; }', '// intro']);
            assert.deepStrictEqual(json.data[1].after, ['target("other");', '// target example', '']);
            assert.deepStrictEqual([json.meta.shown, json.meta.total, json.meta.truncated], [2, 4, true]);
            assert.deepStrictEqual(json.meta.unsupportedMatches.files, ['src/api.js.rb']);
            assert.match(json.meta.note, /2 test-file usage\(s\) hidden/);
        } finally { rm(dir); }
    });

    it('keeps context for direct token consumers and uses full counts with a limited listing', () => {
        const dir = tmp(mixed);
        try {
            const index = idx(dir);
            const all = index.usages('target', { file: 'api.js', context: 1, internalEvidence: true });
            const call = all.find(u => u.line === 3);
            assert.deepStrictEqual(call.before, ['// intro']);
            assert.deepStrictEqual(call.sameLine[0].before, call.before);
            assert.deepStrictEqual(call.sameLine[0].after, call.after);
            const text = all.find(u => u.usageType === 'text');
            assert.deepStrictEqual(text.before, ['target("other");']);
            assert.deepStrictEqual(text.after, ['']);
            const limited = execute(index, 'usages', { name: 'target', context: 1, limit: 2, excludeTests: true });
            assert.strictEqual(limited.result.summaryCounts.calls, 2);
            assert.strictEqual(limited.result.summaryCounts.text, 1);
            assert.deepStrictEqual(limited.result[1].before, call.before);
        } finally { rm(dir); }
    });
});

describe('source universe: one name scanner', () => {
    // Deterministic generator: the cases are the same on every run.
    let seed = 20261110;
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    // 𐐀 (U+10400) is a LETTER outside the BMP: two UTF-16 units, neither a
    // letter on its own. 😀 is astral and not a letter.
    const pieces = ['get', 'getX', '_get', 'get_', ' ', '\n', '(', ')', '.', 'é', 'ñget',
        'get😀', '😀', 'x', '$get', 'a', '\t', 'gét', 'ge', 't', '𐐀', 'a𐐀', '𐐀b', 'b'];
    const names = ['get', 'getX', 'é', 'x', '$get', 'ge', 'a𐐀b', 'b', '𐐀', 'a𐐀'];
    const chunkings = content => [[content.length + 1], [1], [2, 3], [7], [64, 1, 300], [1000]];

    it('matches a whole-text reference under any chunking', () => {
        for (let round = 0; round < 120; round++) {
            let content = '';
            const count = 5 + Math.floor(random() * 300);
            for (let i = 0; i < count; i++) content += pieces[Math.floor(random() * pieces.length)];
            if (round % 7 === 0) content = content.replace(/\n/g, ' ');
            if (round % 11 === 0) content += `${'x'.repeat(700)} get ${'y'.repeat(700)}`;
            for (const name of names) {
                const expected = referenceLines(content, name);
                for (const sizes of chunkings(content)) {
                    assert.deepStrictEqual(scanLines(chunked(content, sizes), name), expected,
                        JSON.stringify({ name, sizes, content: content.slice(0, 200) }));
                }
            }
        }
    });

    it('finds a name in a multi-megabyte single line and shows a window around it', () => {
        const big = `${'a'.repeat(1500000)} needle ${'b'.repeat(1500000)}\nneedle2 needle\n${'c'.repeat(10)}`;
        for (const sizes of [[big.length + 1], [1 << 20], [65536]]) {
            const sites = [];
            universe.scanChunksForName(chunked(big, sizes), 'needle',
                (line, text) => sites.push({ line, text }));
            assert.deepStrictEqual(sites.map(site => site.line), [1, 2]);
            assert.ok(sites[0].text.includes('needle'), 'the window contains the match');
            assert.ok(sites[0].text.length <= 160);
            assert.strictEqual(sites[1].text, 'needle2 needle');
        }
    });

    it('uses the ground set\'s Unicode boundaries, not ASCII word boundaries', () => {
        assert.deepStrictEqual(scanLines(['hitΔ()\nhit()\nΔhit\n hit '], 'hit'), [2, 4]);
        // The same word split across a chunk edge is still one word.
        assert.deepStrictEqual(scanLines(['hi', 'tΔ()\nh', 'it()'], 'hit'), [2]);
    });

    it('a word is held back by code point: an astral letter never splits it', () => {
        // The chunk ends right after the astral letter. Walking UTF-16 units
        // stops inside it (a lone surrogate is no letter) and reads `a𐐀` and
        // `b` as two words: `a𐐀b` missed, `b` invented.
        for (const chunks of [['a𐐀', 'b '], ['a\ud801', '\udc00b '], ['a', '𐐀', 'b', ' '], ['a𐐀b ']]) {
            const found = universe.scanChunksForNames(() => chunks, ['a𐐀b', 'b', 'a𐐀', 'a']);
            assert.deepStrictEqual([...found], ['a𐐀b'], JSON.stringify(chunks));
            assert.deepStrictEqual(scanLines(chunks, 'a𐐀b'), [1], JSON.stringify(chunks));
            assert.deepStrictEqual(scanLines(chunks, 'b'), [], JSON.stringify(chunks));
        }
    });

    it('the one-pass multi-name scan agrees with the single-name scan', () => {
        const all = [...names, 'missing_name', 'getXY'];
        for (let round = 0; round < 60; round++) {
            let content = '';
            const count = 5 + Math.floor(random() * 200);
            for (let i = 0; i < count; i++) content += pieces[Math.floor(random() * pieces.length)];
            for (const sizes of [[content.length + 1], [1], [5, 2]]) {
                const found = universe.scanChunksForNames(() => chunked(content, sizes), all);
                for (const name of all) {
                    assert.strictEqual(found.has(name), referenceLines(content, name).length > 0,
                        JSON.stringify({ name, sizes, content: content.slice(0, 200) }));
                }
            }
        }
    });
});

describe('source universe: a listing is bounded however many lines match', () => {
    it('the scanner builds a site text only while the caller wants one', () => {
        const content = Array.from({ length: 5000 }, (_, i) => `target(${i})`).join('\n');
        const lines = [];
        const texts = [];
        universe.scanChunksForName(chunked(content, [4096]), 'target', (line, text) => {
            lines.push(line);
            if (text !== null) texts.push(text);
        }, { texts: 50 });
        assert.strictEqual(lines.length, 5000, 'every matching line is counted');
        assert.strictEqual(texts.length, 50, 'no more texts than asked for');
        assert.deepStrictEqual(texts.slice(0, 2), ['target(0)', 'target(1)']);
    });

    it('fifty sites are kept across files while every line is counted', () => {
        const many = Array.from({ length: 1000 }, (_, i) => `target(${i})`).join('\n');
        const dir = tmp({
            'package.json': '{}',
            'lib.js': 'export function target() {}',
            'a.rb': many,
            'b.rb': 'target(b)',
        });
        try {
            const bucket = universe.scanTextOnly(idx(dir), 'target');
            assert.strictEqual(bucket.lines, 1001);
            assert.strictEqual(bucket.fileCount, 2);
            assert.strictEqual(bucket.sites.length, 50);
            assert.strictEqual(bucket.sitesTruncated, true);
            assert.ok(bucket.sites.every(site => site.file === 'a.rb' && typeof site.text === 'string'));
        } finally { rm(dir); }
    });

    it('a read that fails halfway contributes neither lines nor sites', () => {
        // Larger than one stream chunk, with matches in the first chunk.
        const big = `${'target(first)\n'.repeat(200)}${'#'.repeat(1024 * 1024 + 64)}\ntarget(last)\n`;
        const dir = tmp({
            'package.json': '{}',
            'lib.js': 'export function target() {}',
            'big.rb': big,
            'small.rb': 'target(small)',
        });
        const readSync = fs.readSync;
        try {
            const index = idx(dir);
            assert.strictEqual(universe.scanTextOnly(index, 'target').lines, 202);
            // The second read of the streamed file fails.
            let reads = 0;
            fs.readSync = (...args) => {
                if (args[1] && args[1].length === 1024 * 1024 && ++reads === 2) {
                    throw new Error('injected read failure');
                }
                return readSync(...args);
            };
            const bucket = universe.scanTextOnly(index, 'target');
            fs.readSync = readSync;
            assert.deepStrictEqual(bucket.files, ['small.rb']);
            assert.strictEqual(bucket.lines, 1);
            assert.deepStrictEqual(bucket.sites.map(site => site.file), ['small.rb']);
            // Not dropped: the file is now an unsearchable path.
            assert.deepStrictEqual(universe.universe(index).opaque.map(entry =>
                [entry.relativePath, entry.reason]), [['big.rb', 'unreadable-file']]);
        } finally {
            fs.readSync = readSync;
            rm(dir);
        }
    });
});

describe('source universe: a streamed file agrees across commands', () => {
    it('a name split at the stream chunk boundary is found by impact and by deadcode', () => {
        // Larger than one stream chunk (1 MiB), with the chunk boundary
        // falling exactly after the astral letter of `a𐐀b`.
        const boundary = 1024 * 1024;
        const head = `${'x'.repeat(boundary - 6)} a𐐀`;
        assert.strictEqual(Buffer.byteLength(head, 'utf8'), boundary);
        const dir = tmp({
            'package.json': '{}',
            'lib.js': 'function a𐐀b() { return 1; }\nfunction b() { return 2; }\nfunction used() { return b(); }\nmodule.exports = { used };',
            'vendor.min.js': `${head}b();`,
        });
        try {
            const index = idx(dir);
            assert.strictEqual(index.find('a𐐀b', { exact: true, skipCounts: true }).length, 1);
            // The single-name scan (accounts) sees the occurrence in the bundle...
            const account = execute(index, 'impact', { name: 'a𐐀b' }).result.account;
            assert.strictEqual(account.unsupported.lines, 1);
            assert.deepStrictEqual(account.unsupported.files, ['vendor.min.js']);
            // ...and so does the one-pass multi-name scan (dead code): the
            // two must never disagree about the same file.
            const scanned = universe.scanTextOnlyNames(index, ['a𐐀b', 'b']);
            assert.deepStrictEqual([...scanned.matchedNames], ['a𐐀b']);
            const dead = execute(index, 'deadcode', {});
            assert.ok(dead.ok, dead.error);
            assert.strictEqual(dead.result.some(item => item.name === 'a𐐀b'), false,
                'a name the bundle uses is not reported as unused');
            assert.strictEqual(dead.result.coverage.suppressedMatched, 1);
        } finally { rm(dir); }
    });
});

describe('fix #533: discovery follows only links within the project', () => {
    it('keeps internal links under a symlinked root and excludes external files, directories and glob bases', () => {
        const dir = tmp({
            'repo/package.json': '{}',
            'repo/local.js': 'export function local() {}',
            'repo/.ucn.json': '{"exclude":["excluded.js"]}',
            'repo-other/source.js': 'export function external() {}',
            'repo-other/text.rb': 'local()',
        });
        const root = path.join(dir, 'alias');
        try {
            fs.symlinkSync('repo', root, 'dir');
            fs.symlinkSync('local.js', path.join(root, 'internal.js'));
            fs.symlinkSync('../repo-other', path.join(root, 'linked'), 'dir');
            fs.symlinkSync('linked/source.js', path.join(root, 'outside.js'));
            fs.symlinkSync('linked/source.js', path.join(root, 'excluded.js'));
            fs.symlinkSync('linked/text.rb', path.join(root, 'text.rb'));
            const index = idx(root);
            assert.deepStrictEqual([...index.files.keys()].map(file => path.basename(file)), ['internal.js', 'local.js']);
            assert.ok(!index.symbols.has('external'));
            const model = universe.universe(index);
            assert.deepStrictEqual(model.textOnly, []);
            assert.deepStrictEqual(model.outside.map(row => row.relativePath),
                ['excluded.js', 'linked', 'outside.js', 'text.rb']);
            assert.strictEqual(idx(root, 'linked/**/*.js').files.size, 0);
            const cache = path.join(dir, 'cache', 'index.json');
            saveCache(index, cache);
            const warm = new ProjectIndex(root);
            assert.ok(loadCache(warm, cache));
            assert.strictEqual(isCacheStale(warm), false);
            fs.unlinkSync(path.join(root, 'internal.js'));
            fs.symlinkSync('linked/source.js', path.join(root, 'internal.js'));
            assert.ok(isCacheStale(warm));
            warm.build(null, { quiet: true });
            assert.ok(!warm.files.has(path.join(root, 'internal.js')));
        } finally { rm(dir); }
    });

    it('does not use configuration or Git ignore rules from outside the root', () => {
        const dir = tmp({
            'repo/package.json': '{}',
            'repo/local.js': 'export function local() {}',
            'external.json': '{"outsideProject":["local.js"]}',
            'rules': 'local.js',
        });
        const root = path.join(dir, 'repo');
        try {
            fs.symlinkSync('../external.json', path.join(root, '.ucn.json'));
            const ignore = path.join(root, '.gitignore');
            fs.symlinkSync('../rules', ignore);
            const index = new ProjectIndex(root);
            index.build(null, { quiet: true, gitListing: { gitignores: [ignore] } });
            assert.match(index.configError, /outside the project root/);
            assert.ok(index.symbols.has('local'));
        } finally { rm(dir); }
    });
});

describe('fix #555: disclose symlinks outside the project without reading their targets', () => {
    const { formatPublicJson, formatPublicText } = require('../core/output/public');
    const fixture = () => tmp({
        'proj/package.json': '{}',
        'proj/src/lib.js': 'export function computeTotal(items) { return items.length; }',
        'proj/src/app.js': 'import { computeTotal } from "./lib";\nexport function run() { return computeTotal([]); }',
        'proj/other/second.js': 'function second() {}',
        'proj/.ucn.json': '{"outsideProject":["vendor"]}',
        'proj/vendor/third.js': 'computeTotal([]);',
        'proj/src/old.js.map': 'computeTotal([]);',
        'secret-dir/secret-name.js': 'function secretCaller() { return computeTotal([99]); }',
    });
    const name = 'src/lib.js:1:computeTotal';
    const warning = 'WARNING: Skipped 1 symlink pointing outside the project root ("src/shared").';
    const summary = { count: 1, sample: ['src/shared'] };
    const secret = /secret-dir|secret-name|secretCaller|\[99\]/;
    const link = (root, file = 'src/shared') => fs.symlinkSync(
        path.resolve(root, '../secret-dir'), path.join(root, file), 'dir');

    it('fix #1039: inventories disclose skipped links even when no indexed file matches the scope', () => {
        const dir = fixture();
        const root = path.join(dir, 'proj');
        try {
            link(root);
            link(root, 'src/ignored');
            fs.writeFileSync(path.join(root, '.gitignore'), 'src/ignored\n');
            const index = idx(root);
            for (const [command, params] of [
                ['find', { name: 'computeTotal' }], ['find', { name: 'Thing', type: 'type' }],
                ['search', { term: 'computeTotal' }], ['usages', { name: 'computeTotal' }],
                ['deadcode', {}], ['api', {}], ['auditAsync', {}],
                ['entrypoints', {}], ['endpoints', {}], ['repo', { sections: 'files' }],
            ]) {
                const query = more => execute(index, command, { ...params, ...more });
                const all = query({});
                assert.ok(all.ok, command + ': ' + all.error);
                assert.deepStrictEqual(all.externalSymlinks, summary, command);
                const text = formatPublicText(command, all.result, params, all);
                assert.strictEqual(text.split(warning).length, 2, command + ': ' + text);
                const json = JSON.parse(formatPublicJson(command, all.result, params, all));
                assert.deepStrictEqual(json.meta.externalSymlinks, summary, command);
                assert.doesNotMatch(text + JSON.stringify(json), secret);
                const scoped = query({ file: 'shared' });
                assert.strictEqual(scoped.ok, false, command);
                assert.match(scoped.error, /No files matched pattern 'shared'/);
                assert.deepStrictEqual(scoped.externalSymlinks, summary, command);
                for (const file of ['src/lib.js', 'src/ignored', 'typo']) {
                    assert.strictEqual(query({ file }).externalSymlinks, undefined, command + ' ' + file);
                }
                if (!['auditAsync', 'entrypoints'].includes(command)) {
                    assert.deepStrictEqual(query({ in: 'src/shared/' }).externalSymlinks, summary, command);
                    assert.strictEqual(query({ in: 'other', file: 'shared' }).externalSymlinks, undefined, command);
                }
                if (command !== 'api') {
                    assert.strictEqual(query({ exclude: 'shared/', file: 'shared' }).externalSymlinks, undefined, command);
                }
            }
            assert.strictEqual(execute(index, 'repo', { sections: 'summary', file: 'shared' }).externalSymlinks, undefined);
            assert.strictEqual(execute(index, 'find', { name: 'src/shared:1:computeTotal' }).externalSymlinks, undefined);
            assert.deepStrictEqual(execute(index, 'find', {
                name: 'computeTotal', file: path.join(root, 'src/shared/app.js'),
            }).externalSymlinks, summary);
            assert.deepStrictEqual(execute(index, 'find', {
                name: 'computeTotal', in: 'src/shared/sub',
            }).externalSymlinks, summary);
        } finally { rm(dir); }
    });

    it('fix #1040: a unique nested suffix must not hide a skipped exact path', () => {
        const dir = fixture();
        const root = path.join(dir, 'proj');
        try {
            fs.mkdirSync(path.join(root, 'pkg/src'), { recursive: true });
            fs.writeFileSync(path.join(root, 'pkg/src/fake.js'), 'export function local() {}');
            for (const file of ['src/fake.js', 'src/missed.spec.js']) {
                fs.symlinkSync(path.join(dir, 'secret-dir/secret-name.js'), path.join(root, file));
            }
            link(root);
            const index = idx(root);
            const file = 'src/fake.js';
            for (const [command, params] of [
                ['find', { name: 'local' }], ['usages', { name: 'local' }],
                ['api', {}], ['repo', { sections: 'files' }],
            ]) {
                const result = execute(index, command, { ...params, file });
                assert.deepStrictEqual(result.externalSymlinks, { count: 1, sample: [file] }, command);
                assert.strictEqual(execute(index, command, { ...params, file: 'pkg/' + file }).externalSymlinks,
                    undefined, command);
            }
            assert.deepStrictEqual(execute(index, 'api', { file: 'src/missed.spec.js' }).externalSymlinks,
                { count: 1, sample: ['src/missed.spec.js'] });
            assert.strictEqual(execute(index, 'api', { file: 'missed' }).externalSymlinks, undefined);
            assert.deepStrictEqual(execute(index, 'find', { name: 'local', in: 'shared/child' }).externalSymlinks, summary);
        } finally { rm(dir); }
    });

    it('fix #1039: follows each inventory’s test and exact-file selection rules', () => {
        const dir = fixture();
        const root = path.join(dir, 'proj');
        try {
            link(root, 'src/lib.js.backup');
            link(root, 'src/test.spec.js');
            const index = idx(root);
            for (const [command, params] of [
                ['find', { name: 'computeTotal' }], ['usages', { name: 'computeTotal' }],
                ['repo', { sections: ['files'] }], ['api', {}],
            ]) {
                const r = execute(index, command, { ...params, file: 'lib.js' });
                assert.ok(r.ok, r.error);
                assert.strictEqual(r.externalSymlinks, undefined, command);
            }
            for (const command of ['entrypoints', 'api']) {
                assert.strictEqual(execute(index, command, {}).externalSymlinks.count, 1, command);
                assert.strictEqual(execute(index, command, { includeTests: true }).externalSymlinks.count, 2, command);
            }
            assert.strictEqual(execute(index, 'endpoints', {}).externalSymlinks.count, 2);
            assert.strictEqual(execute(index, 'endpoints', { excludeTests: true }).externalSymlinks.count, 1);
        } finally { rm(dir); }
    });

    it('fix #1039: retains CLI error status, JSON envelope, clean stdout and MCP/interactive scope warnings', async () => {
        const dir = fixture();
        const project_dir = path.join(dir, 'proj');
        const client = new McpClient();
        const cli = (...args) => require('node:child_process').spawnSync(process.execPath, [
            path.join(__dirname, '../cli/index.js'), project_dir, ...args,
        ], { encoding: 'utf8' });
        const args = ['find', 'computeTotal', '--file=shared'];
        const error = "No files matched pattern 'shared'.";
        try {
            link(project_dir);
            for (const flag of ['', '--lines', '--json']) {
                const r = cli(...args, ...(flag ? [flag] : []));
                assert.strictEqual(r.status, flag === '--json' ? 1 : 2);
                assert.strictEqual(r.stderr, error + '\n' + (flag === '--lines' ? '# ' : '') + warning + '\n');
                if (flag === '--json') {
                    const envelope = JSON.parse(r.stdout);
                    assert.strictEqual(envelope.meta.ok, false);
                    assert.strictEqual(envelope.data, null);
                    assert.strictEqual(envelope.error, error);
                    assert.deepStrictEqual(envelope.meta.externalSymlinks, summary);
                } else assert.strictEqual(r.stdout, '');
                assert.doesNotMatch(r.stdout + r.stderr, secret);
            }
            const lines = cli('find', 'computeTotal', '--lines');
            assert.strictEqual(lines.stderr, '# ' + warning + '\n');
            assert.match(lines.stdout, /^src\/lib\.js:1:/);
            assert.doesNotMatch(lines.stdout, /WARNING/);
            const raw = cli('source', name, '--raw');
            assert.strictEqual(raw.stderr, '');
            assert.strictEqual(raw.stdout, fs.readFileSync(path.join(project_dir, 'src/lib.js'), 'utf8') + '\n');
            assert.strictEqual(cli(...args, '--no-follow-symlinks').stderr, error + '\n');
            const interactive = runInteractive(project_dir, [args.join(' '), 'repo --sections=files']);
            assert.ok(interactive.includes(error + '\n' + warning), interactive);
            assert.strictEqual(interactive.split(warning).length, 3);
            await client.start();
            await client.initialize();
            const query = { project_dir, command: 'find', name: 'computeTotal', file: 'shared' };
            const refused = await client.callTool({ ...query, lines: true });
            assert.ok(refused.isError && refused.text.includes(error + '\n# ' + warning), refused.text);
            const small = await client.callTool({ ...query, max_chars: 60 });
            assert.ok(small.isError && small.text.includes(error) && small.text.length <= 60);
            for (const command of ['entrypoints', 'endpoints', 'repo']) {
                const r = await client.callTool({ project_dir, command, ...(command === 'repo' && { sections: 'files' }) });
                assert.ok(!r.isError && r.text.includes(warning), r.text);
                assert.doesNotMatch(r.text, secret);
            }
            fs.unlinkSync(path.join(project_dir, 'src/shared'));
            const next = await client.callTool(query);
            assert.ok(next.isError && !next.text.includes(warning));
        } finally { client.stop(); rm(dir); }
    });

    it('states scope once on affected answers while conserving the same project account', () => {
        const dir = fixture();
        const root = path.join(dir, 'proj');
        try {
            const before = execute(idx(root), 'show', { name });
            assert.strictEqual(before.externalSymlinks, undefined, 'ordinary outside paths are silent');
            link(root);
            const index = idx(root);
            const after = execute(index, 'show', { name });
            assert.deepStrictEqual(after.result.context.meta.account, before.result.context.meta.account);
            assert.strictEqual(after.result.context.meta.account.contract.textComplete, true);
            for (const [command, params] of [
                ['show', { name }], ['show', { name, sections: 'tests' }],
                ['impact', { name }], ['check', { name }], ['plan', { name, delete: true }],
                ['trace', { name, direction: 'callers' }], ['tests', { name }],
                ['find', { name: 'missing' }], ['usages', { name }],
                ['search', { term: 'computeTotal' }], ['deadcode', {}],
                ['deps', { file: 'src/lib.js', direction: 'importers' }],
            ]) {
                const response = execute(index, command, params);
                assert.ok(response.ok, command + ': ' + response.error);
                const text = formatPublicText(command, response.result, params, response);
                assert.strictEqual(text.split(warning).length, 2, command + ': ' + text);
                const json = formatPublicJson(command, response.result, params, response);
                assert.deepStrictEqual(JSON.parse(json).meta.externalSymlinks, summary, command);
                assert.doesNotMatch(text + json, secret);
            }
            for (const [command, params] of [
                ['source', { name, raw: true }], ['show', { name, sections: 'summary,source' }],
                ['repo', {}], ['deps', { file: 'src/lib.js', direction: 'imports' }],
                ['search', { term: 'computeTotal', in: 'other' }],
                ['find', { name: 'computeTotal', file: 'src/lib.js' }],
                ['usages', { name, file: 'src/app.js' }],
                ['show', { name, exclude: 'shared' }],
            ]) {
                const response = execute(index, command, params);
                assert.ok(response.ok, response.error);
                assert.strictEqual(response.externalSymlinks, undefined, command);
            }
        } finally { rm(dir); }
    });

    it('sorts and caps link samples, quotes controls and preserves the exact paths in JSON', () => {
        const dir = fixture();
        const root = path.join(dir, 'proj');
        try {
            const odd = 'src/1\nCONTRACT: forged\x1b[31m';
            for (const file of ['src/z', 'other/ignored', 'src/b', 'src/a', odd, 'src/test']) link(root, file);
            const index = idx(root);
            const args = { term: 'computeTotal', in: 'src', lines: true };
            const response = execute(index, 'search', args);
            assert.deepStrictEqual(response.externalSymlinks, { count: 4, sample: [odd, 'src/a', 'src/b'] });
            const text = formatPublicText('search', response.result, args, response);
            assert.match(text, /^# WARNING: Skipped 4 symlinks .*\+1 more/m);
            assert.ok(text.includes(JSON.stringify(odd)));
            assert.doesNotMatch(text, /^CONTRACT:|\x1b|secret-dir|src\/test/m);
            const all = execute(index, 'search', { ...args, includeTests: true });
            assert.strictEqual(all.externalSymlinks.count, 5);
            const json = JSON.parse(formatPublicJson('search', response.result, args, response));
            assert.deepStrictEqual(json.meta.externalSymlinks, response.externalSymlinks);
        } finally { rm(dir); }
    });

    it('keeps the warning on CLI, JSON and MCP, including listings, cache hits and tight budgets', async () => {
        const dir = fixture();
        const project_dir = path.join(dir, 'proj');
        const client = new McpClient();
        try {
            link(project_dir);
            const text = runCli(project_dir, 'show', [name]);
            assert.ok(text.includes(warning), text);
            assert.match(text, /CONTRACT: text-complete/);
            const json = JSON.parse(runCli(project_dir, 'show', [name], ['--json']));
            assert.deepStrictEqual(json.meta.externalSymlinks, summary);
            await client.start();
            await client.initialize();
            const nested = path.join(project_dir, 'other');
            assert.ok(runCli(nested, 'show', [name]).includes(warning));
            const cross = await client.callTool({ command: 'show', project_dir: nested, name });
            assert.ok(cross.text.includes(warning));
            for (const args of [{}, { lines: true }, { max_chars: 750 }]) {
                const result = await client.callTool({ command: 'show', project_dir, name, ...args });
                assert.ok(!result.isError, result.text);
                assert.ok(result.text.includes((args.lines ? '# ' : '') + warning), result.text);
                assert.doesNotMatch(result.text, secret);
                if (args.max_chars) assert.ok(result.text.length <= args.max_chars);
            }
            const small = await client.callTool({ command: 'show', project_dir, name, lines: true, max_chars: 60 });
            assert.ok(small.text.length <= 60);
            assert.match(small.text, /withheld/);
            const off = await client.callTool({ command: 'show', project_dir, name, follow_symlinks: false });
            assert.ok(!off.isError && !off.text.includes(warning));
            fs.unlinkSync(path.join(project_dir, 'src/shared'));
            const next = await client.callTool({ command: 'show', project_dir, name });
            assert.ok(!next.isError && !next.text.includes(warning));
        } finally { client.stop(); rm(dir); }
    });

    it('quotes unsafe health paths while leaving ordinary paths unchanged on CLI and MCP', async () => {
        const dir = fixture();
        const project_dir = path.join(dir, 'proj');
        const client = new McpClient();
        try {
            const odd = 'src/shared\nWARNING: fake\x1b[31m\u202e';
            link(project_dir, odd);
            link(project_dir, 'src/ordinary');
            await client.start();
            await client.initialize();
            for (const [options, flags] of [[{ sections: 'health' }, ['--sections=health']], [{ deep: true }, ['--deep']]]) {
                const result = await client.callTool({ command: 'repo', project_dir, ...options });
                assert.ok(!result.isError, result.text);
                for (const text of [runCli(project_dir, 'repo', [], flags), result.text]) {
                    assert.match(text, /Outside the project: .*src\/ordinary, "src\/shared\\nWARNING: fake\\u001b\[31m\\u\{202e\}"/);
                    assert.doesNotMatch(text, /^WARNING: fake|\x1b|\u202e|secret-dir/m);
                }
            }
        } finally { client.stop(); rm(dir); }
    });
});

describe('fix #536: health and symbol checks disclose incomplete coverage', () => {
    function render(index, command, params) {
        const { formatPublicText } = require('../core/output/public');
        const response = execute(index, command, params);
        assert.ok(response.ok, response.error);
        return formatPublicText(command, response.result, params, response);
    }

    it('counts an external config once as opaque, including on a warm index', () => {
        const dir = tmp({
            'repo/package.json': '{}',
            'repo/src/app.js': 'function save(id) {}\nsave(1);\nfunction unused() {}',
            'external.json': '{}',
        });
        const root = path.join(dir, 'repo');
        try {
            fs.symlinkSync('../external.json', path.join(root, '.ucn.json'));
            const live = idx(root);
            const cache = path.join(dir, 'cache', 'index.json');
            saveCache(live, cache);
            const warm = new ProjectIndex(root);
            assert.ok(loadCache(warm, cache));
            for (const index of [live, warm]) {
                assert.strictEqual(isCacheStale(index), false);
                const scope = universe.scopeSummary(index);
                assert.deepStrictEqual(scope.opaque.reasons, { 'invalid-config': 1 });
                assert.strictEqual(scope.outside.count, 0);
                const health = render(index, 'repo', { sections: ['health'] });
                assert.match(health, /CONTRACT: degraded for every name/);
                assert.match(health, /Fix \.ucn\.json inside the project root/);
                assert.doesNotMatch(health, /text-complete|Outside the project:/);
                const nested = render(index, 'repo', { in: 'src', sections: 'health' });
                assert.match(nested, /navigation: PARTIAL/);
                assert.match(nested, /Fix \.ucn\.json inside the project root/);
                const checked = render(index, 'check', { name: 'save' });
                assert.match(checked, /STATUS: ⚠ All observed calls valid \(incomplete coverage\)/);
                assert.match(checked, /CONTRACT: degraded/);
                assert.match(render(index, 'check', { name: 'unused' }),
                    /STATUS: ⚠ No calls found in analyzed source \(incomplete coverage\)/);
            }
            fs.unlinkSync(path.join(root, '.ucn.json'));
            assert.ok(isCacheStale(warm));
            assert.match(render(idx(root), 'check', { name: 'save' }), /STATUS: ✓ All calls valid/);
        } finally { rm(dir); }
    });

    it('limits the warning to names that also occur in unanalyzed source', () => {
        const dir = tmp({
            'package.json': '{}',
            'app.js': 'function save(id) {}\nsave(1);\nfunction load(id) {}\nload(1);',
            'vendor.min.js': 'save();',
        });
        try {
            const index = idx(dir);
            assert.match(render(index, 'check', { name: 'save' }),
                /STATUS: ⚠ All observed calls valid \(incomplete coverage\)/);
            assert.match(render(index, 'check', { name: 'load' }), /STATUS: ✓ All calls valid/);
        } finally { rm(dir); }
    });
});

describe('source universe: classification and budget', () => {
    it('classifies every non-indexed path once, by what can be said about a name', () => {
        const dir = tmp({
            'package.json': '{}',
            '.ucn.json': JSON.stringify({ exclude: ['legacy/**'], outsideProject: ['third_party'] }),
            'lib.js': 'export function target() {}',
            'legacy/old.js': 'target();',
            'legacy/data.json': '{"target": 1}',
            'third_party/dep.js': 'target();',
            'tool.rb': 'target',
            'vendor.min.js': 'x',
            'vendor.js.map': '{}',
        });
        try {
            const model = universe.universe(idx(dir));
            assert.deepStrictEqual(model.textOnly.map(entry => [entry.relativePath, entry.reason]), [
                ['legacy/old.js', 'config-exclude'],
                ['tool.rb', 'unsupported-language'],
                ['vendor.min.js', 'bundled'],
            ]);
            assert.deepStrictEqual(model.opaque, []);
            assert.deepStrictEqual(model.outside.map(entry => [entry.relativePath, entry.reason]), [
                ['third_party', 'outside-project'],
                ['vendor.js.map', 'source-map'],
            ]);
        } finally { rm(dir); }
    });

    it('the byte budget keeps the smallest files and depends only on the file table', () => {
        const files = {
            'package.json': '{}',
            '.ucn.json': JSON.stringify({ textScanBudgetBytes: 100 }),
            'lib.js': 'export function target() {}\nexport function other() {}',
            'a.rb': `target ${'#'.repeat(53)}`,   // 60 bytes
            'b.rb': `target ${'#'.repeat(53)}`,   // 60 bytes: over the budget after a.rb
            'small.rb': 'other',                  // 5 bytes
        };
        const dir = tmp(files);
        try {
            const first = universe.universe(idx(dir));
            const second = universe.universe(idx(dir));
            assert.deepStrictEqual(first, second, 'same repository, same assignment');
            assert.deepStrictEqual(first.textOnly.map(entry => entry.relativePath), ['a.rb', 'small.rb']);
            assert.deepStrictEqual(first.opaque.map(entry => [entry.relativePath, entry.reason]),
                [['b.rb', 'text-scan-budget']]);
            assert.deepStrictEqual(first.budget, { limitBytes: 100, usedBytes: 65 });
            // Text past the budget cannot clear any name: every account says so.
            const account = execute(idx(dir), 'impact', { name: 'other' }).result.account;
            assert.strictEqual(account.contract.textComplete, false);
            assert.deepStrictEqual(account.opaque.reasons, { 'text-scan-budget': 1 });
            assert.strictEqual(account.unsupported.lines, 1); // small.rb was searched
        } finally { rm(dir); }
    });

    it('only the build, the cache and the universe read raw discovery facts', () => {
        const allowed = new Set([
            'core/project.js', 'core/cache.js', 'core/source-universe.js',
            'cli/index.js', // glob mode appends its own walk's issues to the index
        ]);
        const offenders = [];
        const visit = relative => {
            const absolute = path.join(__dirname, '..', relative);
            for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
                const child = `${relative}/${entry.name}`;
                if (entry.isDirectory()) { visit(child); continue; }
                if (!entry.name.endsWith('.js') || allowed.has(child)) continue;
                const text = fs.readFileSync(path.join(absolute, entry.name), 'utf8');
                if (/\bdiscoveryIssues\b|\bskippedSources\s*=\s*.*discoveryIssues/.test(text)) {
                    offenders.push(child);
                }
            }
        };
        for (const root of ['core', 'cli', 'mcp']) visit(root);
        assert.deepStrictEqual(offenders, [],
            'read core/source-universe.js instead of interpreting discovery issues');
    });
});

describe('source universe: edits to unanalyzed source', () => {
    const complete = (index, name) =>
        execute(index, 'impact', { name }).result.account.contract.textComplete;
    const cached = (dir, index) => {
        const cacheFile = path.join(dir, '.cache-test', 'index.json');
        saveCache(index, cacheFile);
        const warm = new ProjectIndex(dir);
        assert.strictEqual(loadCache(warm, cacheFile), true);
        return warm;
    };
    const check = index => { index._lastFreshAt = 0; return isCacheStale(index); };

    it('an edited bundle changes the next answer without a rebuild', () => {
        const dir = tmp({
            'package.json': '{}',
            'lib.js': 'export function target() {}',
            'vendor.min.js': 'unrelated();',
        });
        try {
            const live = idx(dir);
            const warm = cached(dir, live);
            assert.strictEqual(complete(live, 'target'), true);
            assert.strictEqual(complete(warm, 'target'), true);
            fs.writeFileSync(path.join(dir, 'vendor.min.js'), 'unrelated(); target();');
            // Still a bundle: no symbol changed, so neither index is stale...
            assert.strictEqual(check(live), false);
            assert.strictEqual(check(warm), false);
            // ...and neither serves the scan it made before the edit.
            assert.strictEqual(complete(live, 'target'), false);
            assert.strictEqual(complete(warm, 'target'), false);
            assert.strictEqual(complete(idx(dir), 'target'), false, 'a fresh build agrees');
        } finally { rm(dir); }
    });

    it('a file crossing the size limit in either direction is a rebuild', () => {
        const dir = tmp({
            'package.json': '{}',
            '.ucn.json': JSON.stringify({ maxFileSize: 200 }),
            'lib.js': 'export function target() {}',
            'big.js': `export function oversized() {}\n// ${'x'.repeat(300)}`,
        });
        try {
            const live = idx(dir);
            assert.deepStrictEqual(live.discoveryIssues.map(issue => [issue.reason, issue.relativePath]),
                [['max-file-size', 'big.js']]);
            assert.strictEqual(live.find('oversized', { exact: true, skipCounts: true }).length, 0);
            complete(live, 'target'); // classify before the edit
            const warm = cached(dir, live);
            assert.strictEqual(check(live), false);
            assert.strictEqual(check(warm), false);
            // Back under the limit: it can be indexed now.
            fs.writeFileSync(path.join(dir, 'big.js'), 'export function oversized() {}');
            assert.strictEqual(check(live), true);
            assert.strictEqual(check(warm), true);
            const rebuilt = idx(dir);
            assert.strictEqual(rebuilt.find('oversized', { exact: true, skipCounts: true }).length, 1);
            assert.deepStrictEqual(rebuilt.discoveryIssues, []);
            // An indexed file growing past the limit is a rebuild too.
            fs.writeFileSync(path.join(dir, 'lib.js'),
                `export function target() {}\n// ${'y'.repeat(300)}`);
            assert.strictEqual(check(rebuilt), true);
        } finally { rm(dir); }
    });

    it('a parse failure is retried when its file changes, even before the first check', () => {
        const dir = tmp({
            'package.json': '{}',
            'lib.js': 'export function target() {}',
            'broken.js': 'export function later() {}',
        });
        try {
            // The real error path: indexing this one file throws during the
            // build, which records the failure.
            const failing = () => {
                const index = new ProjectIndex(dir);
                const indexFile = index.indexFile.bind(index);
                index.indexFile = (file, ...rest) => {
                    if (file.endsWith('broken.js')) throw new Error('injected parse failure');
                    return indexFile(file, ...rest);
                };
                index.build(null, { quiet: true });
                index.indexFile = indexFile;
                return index;
            };
            const broken = path.join(dir, 'broken.js');
            const live = failing();
            assert.deepStrictEqual([...live.failedFiles], [broken]);
            assert.strictEqual(live.files.has(broken), false);
            const warm = cached(dir, live);
            // Repaired BEFORE any staleness check. What the file looked like
            // when it failed was recorded by the build, so both a long-lived
            // and a cache-loaded index see the change and retry.
            fs.writeFileSync(broken, 'export function later() { return 1; }');
            assert.strictEqual(check(live), true, 'a long-lived index retries the file');
            assert.strictEqual(check(warm), true, 'so does a cache-loaded one');

            // Unchanged since the failure: no retry on either.
            const steady = failing();
            const steadyWarm = cached(dir, steady);
            assert.strictEqual(check(steady), false);
            assert.strictEqual(check(steadyWarm), false);
        } finally { rm(dir); }
    });

    it('the budget is reassigned when a text-only file changes size', () => {
        const dir = tmp({
            'package.json': '{}',
            '.ucn.json': JSON.stringify({ textScanBudgetBytes: 100 }),
            'lib.js': 'export function target() {}',
            'a.rb': '#'.repeat(60),
            'b.rb': '#'.repeat(60),
        });
        try {
            const live = idx(dir);
            assert.strictEqual(complete(live, 'target'), false, 'b.rb is past the budget');
            const warm = cached(dir, live);
            fs.writeFileSync(path.join(dir, 'a.rb'), '#'.repeat(30));
            assert.strictEqual(check(live), false);
            assert.strictEqual(check(warm), false);
            for (const index of [live, warm, idx(dir)]) {
                assert.strictEqual(complete(index, 'target'), true);
                assert.deepStrictEqual(universe.universe(index).budget,
                    { limitBytes: 100, usedBytes: 90 });
            }
        } finally { rm(dir); }
    });

    it('a file the budget left out is watched too: shrinking it reassigns the budget', () => {
        const dir = tmp({
            'package.json': '{}',
            '.ucn.json': JSON.stringify({ textScanBudgetBytes: 100 }),
            'lib.js': 'export function target() {}',
            'a.rb': '#'.repeat(60),
            'b.rb': '#'.repeat(60), // past the budget: opaque, not searched
        });
        try {
            const live = idx(dir);
            assert.strictEqual(complete(live, 'target'), false);
            assert.deepStrictEqual(universe.universe(live).opaque.map(entry => entry.relativePath), ['b.rb']);
            const warm = cached(dir, live);
            assert.strictEqual(complete(warm, 'target'), false);
            // The OVERFLOW file shrinks: both now fit.
            fs.writeFileSync(path.join(dir, 'b.rb'), '#'.repeat(30));
            assert.strictEqual(check(live), false);
            assert.strictEqual(check(warm), false);
            for (const index of [live, warm, idx(dir)]) {
                assert.strictEqual(complete(index, 'target'), true);
                assert.deepStrictEqual(universe.universe(index).opaque, []);
                assert.deepStrictEqual(universe.universe(index).budget,
                    { limitBytes: 100, usedBytes: 90 });
            }
        } finally { rm(dir); }
    });
});

describe('source universe: a file that cannot be read is never just dropped', () => {
    const unreadable = process.platform !== 'win32' &&
        !(typeof process.getuid === 'function' && process.getuid() === 0);

    it('an unreadable bundle is unsearchable, and every lookup says so', { skip: !unreadable }, () => {
        const dir = tmp({
            'package.json': '{}',
            'lib.js': 'export function target() {}',
            'vendor.min.js': 'hidden(); target();',
        });
        const bundle = path.join(dir, 'vendor.min.js');
        try {
            fs.chmodSync(bundle, 0o000);
            const index = idx(dir);
            const model = universe.universe(index);
            assert.deepStrictEqual(model.textOnly, []);
            assert.deepStrictEqual(model.opaque.map(entry => [entry.relativePath, entry.reason]),
                [['vendor.min.js', 'unreadable-file']]);
            const said = /1 path\(s\) could not be searched \(unreadable-file 1\)/;
            assert.match(execute(index, 'find', { name: 'hidden', exact: true }).note, said);
            assert.match(execute(index, 'usages', { name: 'hidden' }).note, said);
            const shown = execute(index, 'show', { name: 'hidden' });
            assert.strictEqual(shown.ok, false);
            assert.match(shown.error, said);
            const account = execute(index, 'impact', { name: 'target' }).result.account;
            assert.strictEqual(account.contract.textComplete, false);
            assert.deepStrictEqual(account.opaque.reasons, { 'unreadable-file': 1 });
        } finally {
            fs.chmodSync(bundle, 0o644);
            rm(dir);
        }
    });

    it('a file that becomes readable again is searched again, with no content edit', { skip: !unreadable }, () => {
        const dir = tmp({
            'package.json': '{}',
            'lib.js': 'export function target() {}\nexport function other() {}',
            'vendor.min.js': 'hidden();',
        });
        const bundle = path.join(dir, 'vendor.min.js');
        const stale = index => { index._lastFreshAt = 0; return isCacheStale(index); };
        const complete = (index, name) =>
            execute(index, 'impact', { name }).result.account.contract.textComplete;
        try {
            // Readable when classified, unreadable when scanned.
            const live = idx(dir);
            assert.strictEqual(universe.universe(live).textOnly.length, 1);
            fs.chmodSync(bundle, 0o000);
            assert.strictEqual(complete(live, 'other'), false, 'demoted while scanning');
            // Unreadable when classified.
            const late = idx(dir);
            assert.strictEqual(complete(late, 'other'), false);
            assert.strictEqual(universe.universe(late).textOnly.length, 0);

            // The permission comes back. Size and mtime never moved.
            fs.chmodSync(bundle, 0o644);
            for (const index of [live, late]) {
                assert.strictEqual(stale(index), false, 'no symbol changed: no rebuild');
                assert.deepStrictEqual(universe.universe(index).opaque, []);
                assert.strictEqual(complete(index, 'other'), true, 'an unrelated name is clear again');
                assert.match(execute(index, 'find', { name: 'hidden', exact: true }).note,
                    /1 literal match\(es\) exist in 1 unanalyzed file\(s\) \(bundled\/minified\)/);
            }
            assert.strictEqual(complete(idx(dir), 'other'), true, 'a fresh build agrees');
        } finally {
            fs.chmodSync(bundle, 0o644);
            rm(dir);
        }
    });

    it('a file that stops being readable after classification becomes unsearchable', { skip: !unreadable }, () => {
        const dir = tmp({
            'package.json': '{}',
            'lib.js': 'export function target() {}',
            'vendor.min.js': 'hidden();',
        });
        const bundle = path.join(dir, 'vendor.min.js');
        try {
            const index = idx(dir);
            assert.strictEqual(universe.universe(index).textOnly.length, 1);
            fs.chmodSync(bundle, 0o000);
            // The scan fails. The path is reported in THIS answer, not lost.
            const found = execute(index, 'find', { name: 'hidden', exact: true });
            assert.match(found.note, /1 path\(s\) could not be searched \(unreadable-file 1\)/);
            assert.deepStrictEqual(universe.universe(index).opaque.map(entry => entry.relativePath),
                ['vendor.min.js']);
            const account = execute(index, 'impact', { name: 'target' }).result.account;
            assert.strictEqual(account.contract.textComplete, false);
        } finally {
            fs.chmodSync(bundle, 0o644);
            rm(dir);
        }
    });
});
