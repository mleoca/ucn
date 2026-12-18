'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('path');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport, getDefaultEnvironment } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { tmp, rm } = require('./helpers');

const pkg = require('../package.json');
const manifest = require('../server.json');

describe('official MCP SDK interoperability', () => {
    it('initializes, discovers UCN, validates the schema, and calls the tool via ucn-mcp', async () => {
        await checkServer([path.join(__dirname, '..', pkg.bin['ucn-mcp'])]);
    });

    it('starts the npm default executable with the arguments advertised by the MCP registry', async () => {
        const entry = manifest.packages.find(p => p.registryType === 'npm' && p.identifier === pkg.name);
        assert.ok(entry, 'the registry must identify the published npm package');
        assert.equal(manifest.name, pkg.mcpName);
        assert.equal(entry.version, pkg.version);
        assert.equal(entry.transport.type, 'stdio');
        // npx selects the bin matching the package name. Starting ucn-mcp
        // directly here would hide a missing --mcp in generated configs.
        const args = (entry.packageArguments || []).map(arg => {
            assert.equal(arg.type, 'positional');
            assert.equal(arg.isRequired, true);
            return arg.value;
        });
        assert.deepStrictEqual(args, ['--mcp']);
        await checkServer([path.join(__dirname, '..', pkg.bin[entry.identifier]), ...args]);
    });

    it('ships a self-contained skill and the same pinned stdio server in both plugin marketplaces', () => {
        const claude = require('../.claude-plugin/marketplace.json');
        const codex = require('../.agents/plugins/marketplace.json');
        for (const marketplace of [claude, codex]) {
            assert.equal(marketplace.name, 'ucn');
            const entry = marketplace.plugins.find(plugin => plugin.name === 'ucn');
            assert.equal(marketplace === claude ? entry.source : entry.source.path, './plugins/ucn');
        }
        const root = path.join(__dirname, '../plugins/ucn');
        for (const host of ['claude', 'codex']) {
            const plugin = require(path.join(root, `.${host}-plugin/plugin.json`));
            assert.equal(plugin.name, 'ucn');
            assert.equal(plugin.version, pkg.version);
            if (host === 'codex') {
                assert.equal(plugin.skills, './skills/');
                assert.equal(plugin.mcpServers, './.mcp.json');
            }
        }
        const skill = fs.realpathSync(path.join(root, 'skills/ucn/SKILL.md'));
        assert.ok(skill.startsWith(fs.realpathSync(root) + path.sep), 'plugin caches only copy the plugin directory');
        assert.match(fs.readFileSync(skill, 'utf8'), /^name: ucn$/m);
        assert.deepStrictEqual(require('../plugins/ucn/.mcp.json').mcpServers.ucn, {
            command: 'npx', args: ['-y', `${pkg.name}@${pkg.version}`, '--mcp'],
        });
    });

    async function checkServer(args) {
        const dir = tmp({
            'package.json': '{"name":"mcp-sdk-compat"}',
            'index.js': 'function greet(name) { return `hello ${name}`; }\nmodule.exports = { greet };\n',
        });
        const client = new Client({ name: 'ucn-sdk-compat-test', version: '1.0.0' });
        // The SDK passes only a minimal environment by default; the test
        // cache root must reach the server so it never writes the user cache
        // (fix #400).
        const transport = new StdioClientTransport({
            command: process.execPath,
            args,
            env: { ...getDefaultEnvironment(), UCN_CACHE_DIR: process.env.UCN_CACHE_DIR },
            stderr: 'pipe',
        });
        try {
            await client.connect(transport);
            assert.equal(client.getServerVersion().version, manifest.version);
            const listed = await client.listTools();
            assert.equal(listed.tools.length, 1);
            assert.equal(listed.tools[0].name, 'ucn');
            assert.equal(listed.tools[0].inputSchema.type, 'object');
            assert.equal(listed.tools[0].annotations.readOnlyHint, true);

            const result = await client.callTool({
                name: 'ucn',
                arguments: { command: 'find', project_dir: dir, name: 'greet' },
            });
            assert.notEqual(result.isError, true);
            assert.equal(result.content[0].type, 'text');
            assert.match(result.content[0].text, /greet/);
        } finally {
            await client.close();
            rm(dir);
        }
    }
});
