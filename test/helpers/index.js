/**
 * Shared test helpers for UCN test suite
 */

const { spawn, execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Keep default-cache tests and spawned CLI/MCP processes out of the real user
// cache: each test process gets an isolated root inside UCN_CACHE_DIR when it
// is set, else under the OS temp dir, removed on exit (./cache-root.js).
const { TEST_CACHE_ROOT } = require('./cache-root');

const { ProjectIndex } = require('../../core/project');
const { LANGUAGES, langTraits } = require('../../languages');

// ── Path constants ──────────────────────────────────────────────────────────

const PROJECT_DIR = path.resolve(__dirname, '../..');
const FIXTURES_PATH = path.join(__dirname, '..', 'fixtures');
const CLI_PATH = path.join(__dirname, '../../cli/index.js');
const MCP_PATH = path.join(__dirname, '../../mcp/server.js');
// The full suite runs parser/oracle-heavy files concurrently. Interactive and
// spawned CLI tests complete in a few seconds in isolation but can exceed 30s
// under that intentional CPU pressure, producing a false release failure after
// the child has already emitted valid output. Keep a bounded one-minute guard;
// MCP gets two minutes because it also owns cold index construction.
const TIMEOUT_MS = 60000;
const MCP_TIMEOUT_MS = TIMEOUT_MS * 2;

// ── Temp directory helpers ──────────────────────────────────────────────────

let counter = 0;

function createTempDir() {
    const tmpDir = path.join(os.tmpdir(), `ucn-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    return tmpDir;
}

function cleanup(dir) {
    if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/** Create a temp dir with files. Returns the dir path. */
function tmp(files) {
    const dir = path.join(os.tmpdir(), `ucn-test-${Date.now()}-${++counter}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
        const fp = path.join(dir, name);
        fs.mkdirSync(path.dirname(fp), { recursive: true });
        fs.writeFileSync(fp, content.replace(/^\n/, ''));
    }
    return dir;
}

/** Remove a directory recursively. */
function rm(dir) {
    fs.rmSync(dir, { recursive: true, force: true });
}

/** Build a ProjectIndex for a directory. */
function idx(dir, glob) {
    const i = new ProjectIndex(dir);
    i.build(glob || null, { quiet: true });
    return i;
}

// ── CLI helpers ─────────────────────────────────────────────────────────────

function runCli(fixtureDir, command, args = [], flags = []) {
    const allArgs = [CLI_PATH, fixtureDir, command, ...args, ...flags];
    try {
        return execFileSync('node', allArgs, {
            timeout: TIMEOUT_MS,
            encoding: 'utf-8',
            stdio: ['pipe', 'pipe', 'pipe']
        });
    } catch (e) {
        return (e.stdout || '') + (e.stderr || '');
    }
}

function runInteractive(fixtureDir, commands, flags = []) {
    const input = commands.join('\n') + '\nquit\n';
    try {
        return execFileSync('node', [CLI_PATH, '--interactive', ...flags, fixtureDir], {
            input,
            timeout: TIMEOUT_MS,
            encoding: 'utf-8',
            stdio: ['pipe', 'pipe', 'pipe']
        });
    } catch (e) {
        return (e.stdout || '') + (e.stderr || '');
    }
}

// ── MCP Client ──────────────────────────────────────────────────────────────

class McpClient {
    constructor({ timeoutMs = MCP_TIMEOUT_MS } = {}) {
        this.proc = null;
        this.requestId = 0;
        this.pending = new Map();
        this.buffer = '';
        this.timeoutMs = timeoutMs;
    }

    start() {
        return new Promise((resolve, reject) => {
            this.proc = spawn('node', [MCP_PATH], {
                stdio: ['pipe', 'pipe', 'pipe'],
                env: { ...process.env, NODE_ENV: 'test' }
            });

            this.proc.stderr.on('data', () => {
                // MCP server logs to stderr - ignore
            });

            this.proc.stdout.on('data', (chunk) => {
                this.buffer += chunk.toString();
                this._processBuffer();
            });

            this.proc.on('error', (err) => {
                reject(err);
            });

            this.proc.on('exit', (code) => {
                for (const [, entry] of this.pending) {
                    clearTimeout(entry.timer);
                    entry.reject(new Error(`Server exited with code ${code}`));
                }
                this.pending.clear();
            });

            // The pipe can queue initialize as soon as the process exists.
            // Its JSON-RPC response establishes readiness, even on a busy host.
            this.proc.once('spawn', resolve);
        });
    }

    _processBuffer() {
        while (true) {
            const nlIndex = this.buffer.indexOf('\n');
            if (nlIndex === -1) break;

            const line = this.buffer.substring(0, nlIndex).replace(/\r$/, '');
            this.buffer = this.buffer.substring(nlIndex + 1);

            if (!line.trim()) continue;

            try {
                const msg = JSON.parse(line);
                this._handleMessage(msg);
            } catch (e) {
                // ignore parse errors
            }
        }
    }

    _handleMessage(msg) {
        if (msg.id !== undefined && this.pending.has(msg.id)) {
            const entry = this.pending.get(msg.id);
            clearTimeout(entry.timer);
            this.pending.delete(msg.id);
            if (msg.error) {
                entry.resolve({ error: msg.error });
            } else {
                entry.resolve({ result: msg.result });
            }
        }
    }

    send(method, params) {
        const id = ++this.requestId;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error('TIMEOUT'));
            }, this.timeoutMs);

            this.pending.set(id, { resolve, reject, timer });

            const message = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
            this.proc.stdin.write(message);
        });
    }

    notify(method, params) {
        const message = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
        this.proc.stdin.write(message);
    }

    async initialize() {
        const res = await this.send('initialize', {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test-client', version: '1.0.0' }
        });
        this.notify('notifications/initialized', {});
        return res;
    }

    async callTool(nameOrArgs, args) {
        // Support both signatures:
        //   callTool('ucn', { command: 'show', ... })  — mcp-edge-cases style
        //   callTool({ command: 'show', ... })          — parity-test style
        if (typeof nameOrArgs === 'string') {
            return this.send('tools/call', { name: nameOrArgs, arguments: args });
        }
        const res = await this.send('tools/call', { name: 'ucn', arguments: nameOrArgs });
        if (res.error) return { error: res.error };
        const content = res.result?.content;
        const isError = res.result?.isError === true;
        if (content && content.length > 0) return { text: content[0].text, isError };
        return { text: '', isError };
    }

    stop() {
        if (this.proc) {
            this.proc.stdin.end();
            this.proc.kill();
        }
    }
}

// ── Language helpers ─────────────────────────────────────────────────────────

/**
 * Iterate over all primary languages (skips html/tsx which delegate to JS).
 * Calls fn(langName, traits, primaryExtension) for each.
 */
function forEachLanguage(fn) {
    for (const [name, config] of Object.entries(LANGUAGES)) {
        if (name === 'html' || name === 'tsx') continue;
        fn(name, config.traits, config.extensions[0]);
    }
}

/**
 * Get primary file extension for a language (without dot).
 * @param {string} lang - Language name (e.g. 'go')
 * @returns {string|null} Extension without dot (e.g. 'go')
 */
function extensionFor(lang) {
    const ext = LANGUAGES[lang]?.extensions[0];
    return ext ? ext.slice(1) : null;
}

/**
 * Deterministic semantic snapshot of an index: every symbol field, file
 * entry semantics, and per-file calls — sorted so Map insertion order never
 * leaks in. Two indexes over the same tree must snapshot byte-identical
 * regardless of HOW they were built (fresh / cache round-trip / incremental
 * rebuild / parallel workers). Used by the index-reliability guards.
 */
function indexSnapshot(index) {
    const { getCachedCalls } = require('../../core/callers');
    const symbols = [...index.symbols.entries()]
        .map(([name, syms]) => [name, syms.map(s => {
            const o = {};
            for (const k of Object.keys(s).sort()) o[k] = s[k];
            return o;
        }).sort((a, b) => `${a.relativePath}:${a.startLine}:${a.type}`
            .localeCompare(`${b.relativePath}:${b.startLine}:${b.type}`))])
        .filter(([, syms]) => syms.length > 0)
        .sort((a, b) => a[0].localeCompare(b[0]));
    const files = [...index.files.values()]
        .map(fe => ({
            relativePath: fe.relativePath,
            language: fe.language,
            // stats reads this — the worker once counted +1 line per
            // newline-terminated file (fix #251 synced to indexFile only).
            lines: fe.lines,
            exports: [...(fe.exports || [])].sort(),
            importCount: (fe.imports || []).length,
            // Name-level scope/ownership inputs (#209/#215/#217): these MUST
            // be identical across build paths — build-worker.js once dropped
            // importBindings entirely and the snapshot missed it.
            importNames: [...(fe.importNames || [])].sort(),
            importBindings: (fe.importBindings || [])
                .map(binding => JSON.stringify(Object.fromEntries(
                    Object.entries(binding).sort(([a], [b]) => a.localeCompare(b)))))
                .sort(),
            importDetails: (fe.importDetails || [])
                .map(detail => JSON.stringify(Object.fromEntries(
                    Object.entries(detail).sort(([a], [b]) => a.localeCompare(b)))))
                .sort(),
            globalImports: [...(fe.globalImports || [])].sort(),
            importAliases: (fe.importAliases || []).map(a => `${a.original} ${a.local}`).sort(),
            exportDetails: (fe.exportDetails || []).map(e => JSON.stringify(e)).sort(),
            moduleAssignedNames: [...(fe.moduleAssignedNames || [])].sort(),
            // Module-level value aliases (fix #389) come from the worker parse too.
            moduleValueAliases: (fe.moduleValueAliases || []).map(alias => JSON.stringify(alias)),
            // Reflection inventory (fix #363) is extracted in the worker too.
            reflectionSites: (fe.reflectionSites || []).map(site => JSON.stringify(site)),
            // The use counts `repo` discloses are counted in the worker too.
            reflectionUses: fe.reflectionUses || 0,
            evalUses: fe.evalUses || 0,
            // Python string regions and normalized identifiers (fix #508) come
            // from the worker parse too.
            stringRegions: fe.stringRegions ?? null,
            normalizedIdentifiers: fe.normalizedIdentifiers || null,
            // C# compiler-feature facts (fix #380) come from the worker parse too.
            languageFeatures: [...(fe.languageFeatures || [])],
            conditionalViews: fe.conditionalViews || null,
            // C/C++ recovery facts (fix #387, #396) come from the worker parse too.
            recoveryBlanks: fe.recoveryBlanks || null,
            parseErrorRegions: fe.parseErrorRegions || null,
            recoveryCandidates: fe.recoveryCandidates || null,
            externalMacroNames: fe.externalMacroNames || null,
            externalMacroKey: fe.externalMacroKey || null,
            // Go package-level variables (fix #399) come from the worker parse too.
            packageVars: (fe.packageVars || []).map(variable => JSON.stringify(variable)),
            buildConstraint: fe.buildConstraint || null,
            // Rust item-position macro invocations (fix #422) come from the worker parse too.
            itemMacros: (fe.itemMacros || []).map(macro => JSON.stringify(macro)),
            bindings: (fe.bindings || []).map(binding => JSON.stringify(Object.fromEntries(
                Object.entries(binding).sort(([a], [b]) => a.localeCompare(b))))).sort(),
            parseRecovery: !!fe.parseRecovery,
        }))
        .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    const calls = [...index.files.keys()].sort().map(f => [
        path.relative(index.root, f),
        (getCachedCalls(index, f) || []).map(c => JSON.stringify(c)).sort(),
    ]);
    return JSON.stringify({ symbols, files, calls });
}

/**
 * Apply a rename plan's concrete edits the way an agent would (fix #386):
 * each change's `expression` is replaced by its `newExpression` on its
 * line, and `fileRenames` move files. Changes without a newExpression are
 * review items and are not applied. Returns the resulting file contents by
 * relative path plus the list of review changes.
 */
function applyRenamePlan(dir, plan) {
    const byFile = new Map();
    for (const change of plan.changes || []) {
        if (!byFile.has(change.file)) byFile.set(change.file, []);
        byFile.get(change.file).push(change);
    }
    const contents = {};
    for (const [file, changes] of byFile) {
        const lines = fs.readFileSync(path.join(dir, file), 'utf-8').split('\n');
        for (const change of changes) {
            if (change.newExpression === undefined) continue;
            const line = lines[change.line - 1];
            const at = line.indexOf(change.expression.trim());
            if (at < 0) throw new Error(`expression not on ${file}:${change.line}: ${change.expression}`);
            lines[change.line - 1] = line.slice(0, at) + change.newExpression.trim() +
                line.slice(at + change.expression.trim().length);
        }
        contents[file] = lines.join('\n');
    }
    for (const rename of plan.fileRenames || []) {
        contents[rename.to] = contents[rename.from] ?? fs.readFileSync(path.join(dir, rename.from), 'utf-8');
        contents[rename.from] = null;
    }
    const reviews = (plan.changes || []).filter(change => change.needsReview)
        .map(change => `${change.file}:${change.line}`);
    return { contents, reviews };
}

module.exports = {
    applyRenamePlan,
    PROJECT_DIR,
    FIXTURES_PATH,
    CLI_PATH,
    MCP_PATH,
    TIMEOUT_MS,
    createTempDir,
    cleanup,
    tmp,
    rm,
    idx,
    runCli,
    runInteractive,
    McpClient,
    LANGUAGES,
    langTraits,
    forEachLanguage,
    extensionFor,
    indexSnapshot,
};
