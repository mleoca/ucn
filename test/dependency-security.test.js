'use strict';

require('./helpers/cache-root'); // isolated cache root (fix #433)
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const manifest = require('../package.json');
const lock = require('../package-lock.json');

describe('fix #533: refuse vulnerable Node.js before consuming project or MCP input', () => {
    // Test version boundaries without sending malformed JSON to any runtime.
    function launch(version, program) {
        return spawnSync(process.execPath, ['-e', `
            Object.defineProperty(process.versions, 'node', { value: '${version}' });
            ${program}
        `], { cwd: ROOT, encoding: 'utf8', timeout: 10000 });
    }

    it('matches the release boundary in both manifests and at runtime', () => {
        assert.strictEqual(manifest.engines.node, '>=20 <26 || >=26.15.1');
        assert.deepStrictEqual(lock.packages[''].engines, manifest.engines);
        for (const version of ['20.19.0', '22.24.0', '24.24.0', '26.15.1', '26.16.0', '27.0.0']) {
            const result = launch(version, "require('./core/runtime').checkRuntime()");
            assert.strictEqual(result.status, 0, result.stderr);
        }
        for (const version of ['18.20.0', '26.0.0', '26.14.99', '26.15.0', '26.15.1-rc.1', '27.0.0-alpha.0.3.0']) {
            const result = launch(version, `
                const assert = require('node:assert');
                assert.throws(() => require('.'), { code: 'ERR_UCN_UNSUPPORTED_NODE' });
                assert.ok(!require.cache[require.resolve('./core/project')]);
                assert.ok(!require.cache[require.resolve('./core/parser')]);
            `);
            assert.strictEqual(result.status, 0, result.stderr);
        }
    });

    it('stops both executables and the CLI wrapper before startup, keeping stdout clean', () => {
        for (const entry of [...Object.values(manifest.bin), 'ucn.js']) {
            const result = launch('26.15.0', `require('./${entry}')`);
            assert.strictEqual(result.status, 2, result.stderr);
            assert.strictEqual(result.stdout, '');
            assert.match(result.stderr, /26\.15\.0.*26\.15\.1.*CVE-2026-143945/);
        }
    });

    it('fix #557: distinguishes affected runtimes from unsupported versions before MCP startup', () => {
        for (const [version, reason, affected] of [
            ['18.20.0', /requires Node\.js 20 or later/, false],
            ['26.15.0', /26\.15\.1 fixes/, true],
            ['26.15.1-rc.1', /prerelease/, false],
            ['27.0.0-alpha.0.2.0', /prerelease/, true],
            ['27.0.0-alpha.0.3.0', /prerelease/, true],
            ['27.0.0-alpha.0.4.0', /prerelease/, false],
            ['27.0.0-rc.1', /prerelease/, false],
        ]) {
            const result = launch(version, `
                JSON.parse = () => { throw new Error('unexpected JSON input'); };
                require('./mcp/server');
            `);
            assert.strictEqual(result.status, 2, result.stderr);
            assert.strictEqual(result.stdout, '');
            assert.ok(result.stderr.includes(version));
            assert.match(result.stderr, reason);
            assert.match(result.stderr, /patched Node\.js LTS/);
            if (affected) assert.match(result.stderr, /JSON\.parse.*CVE-2026-143945/);
            else assert.doesNotMatch(result.stderr, /CVE-|JSON\.parse|vulnerab/i);
        }
    });
});

function resolveLockedDependency(from, name) {
    let cursor = from;
    for (;;) {
        const candidate = cursor
            ? `${cursor}/node_modules/${name}`
            : `node_modules/${name}`;
        if (lock.packages[candidate]) return candidate;
        const parentMarker = cursor.lastIndexOf('/node_modules/');
        if (parentMarker >= 0) {
            cursor = cursor.slice(0, parentMarker);
        } else if (cursor) {
            cursor = '';
        } else {
            return null;
        }
    }
}

function productionClosure() {
    const seen = new Set(['']);
    const queue = [''];
    while (queue.length > 0) {
        const key = queue.shift();
        const entry = lock.packages[key] || {};
        for (const bucket of ['dependencies', 'optionalDependencies']) {
            for (const name of Object.keys(entry[bucket] || {})) {
                const resolved = resolveLockedDependency(key, name);
                if (resolved && !seen.has(resolved)) {
                    seen.add(resolved);
                    queue.push(resolved);
                }
            }
        }
    }
    return seen;
}

function lockedPackageName(key) {
    if (key === '') return manifest.name;
    return lock.packages[key]?.name || key.slice(key.lastIndexOf('node_modules/') + 13);
}

describe('published dependency security policy', () => {
    it('repeated lookbehind matching avoids CVE-2026-116795', () => {
        const { execFileSync } = require('child_process');
        const count = execFileSync(process.execPath, ['-e', `
            const { RE2JS } = require('re2js');
            const matcher = RE2JS.compile('(?<=a)b', RE2JS.LOOKBEHINDS).matcher('ab'.repeat(8000));
            let matches = 0;
            while (matcher.find()) matches++;
            process.stdout.write(String(matches));
        `], { cwd: ROOT, encoding: 'utf8', timeout: 10000 });
        assert.equal(count, '8000');
    });

    it('pins every runtime dependency and has no optional hidden feature tree', () => {
        assert.deepEqual(manifest.optionalDependencies, undefined);
        for (const [name, version] of Object.entries(manifest.dependencies)) {
            assert.match(version, /^\d+\.\d+\.\d+$/,
                `${name} must be pinned so the reviewed npm graph is reproducible`);
        }
        assert.deepEqual(lock.packages[''].optionalDependencies, undefined);
    });

    it('keeps the production closure limited to parsers and regex safety', () => {
        const allowed = new Set([...Object.keys(manifest.dependencies), 'ucn']);
        const closure = productionClosure();
        const unexpected = [...closure]
            .map(lockedPackageName)
            .filter(name => !allowed.has(name));
        assert.deepEqual(unexpected, [],
            `unexpected production packages: ${unexpected.join(', ')}`);

        const unpinnedTransitives = [...closure]
            .map(lockedPackageName)
            .filter(name => name !== manifest.name && !manifest.dependencies[name]);
        assert.deepEqual(unpinnedTransitives, [],
            'every production transitive must be promoted to an exact reviewed pin');
    });

    it('does not ship general-purpose HTTP, shell, or dynamic-schema stacks', () => {
        const forbidden = new Set([
            '@hono/node-server',
            '@modelcontextprotocol/sdk',
            'ajv',
            'cors',
            'cross-spawn',
            'eventsource',
            'express',
            'express-rate-limit',
            'hono',
            'jose',
            'require-from-string',
            'router',
            'zod',
            'zod-to-json-schema',
        ]);
        const present = [...productionClosure()]
            .map(lockedPackageName)
            .filter(name => forbidden.has(name));
        assert.deepEqual(present, []);

        const mcpSource = [
            fs.readFileSync(path.join(ROOT, 'mcp', 'server.js'), 'utf8'),
            fs.readFileSync(path.join(ROOT, 'mcp', 'stdio-server.js'), 'utf8'),
        ].join('\n');
        assert.doesNotMatch(mcpSource,
            /require\(['"](?:child_process|http|https|net|tls|@modelcontextprotocol\/sdk|zod)['"]\)/);
    });
});
