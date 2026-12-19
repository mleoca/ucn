#!/usr/bin/env node

/**
 * MCP Server Edge Case Test Suite
 *
 * Tests UCN MCP tools with null/crash safety, input validation,
 * and normal operation edge cases.
 *
 * Communicates with the MCP server over stdio using newline-delimited JSON-RPC.
 */

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { McpClient, tmp, rm, TIMEOUT_MS } = require('./helpers');
// This suite proves protocol and error-handling behavior. The dedicated
// performance gate owns latency budgets; allow headroom when node --test runs
// the repository's CPU-heavy suites concurrently.
const EDGE_TIMEOUT_MS = TIMEOUT_MS * 2;

// Keep the protocol cases independent of checkout size, shallow clones and
// the developer's current diff. The two valid Git refs intentionally differ.
const PROJECT_DIR = fs.realpathSync(tmp({
    'package.json': '{"name":"edge-project","main":"index.js"}\n',
    'index.js': `const { defaultPolicy } = require('./core/discovery');
const { normalize } = require('./core/utils');
class ProjectIndex {
    constructor(policy) { this.policy = policy; }
    include(file) { return !this.policy.excluded.includes(normalize(file)); }
}
function getIndex() { return new ProjectIndex(defaultPolicy()); }
module.exports = { getIndex, ProjectIndex };
`,
    'core/utils.js': 'function normalize(name) { return name.trim(); }\nmodule.exports = { normalize };\n',
    'cli/utils.js': 'function format(name) { return name.toUpperCase(); }\nmodule.exports = { format };\n',
    'core/discovery.js': `// TODO: configure [test] paths separately
function defaultPolicy() {
    return { excluded: ['build'], depth: 1 };
}
function unusedPolicy() { return { excluded: [], depth: 0 }; }
module.exports = { defaultPolicy };
`,
}));

function createHistory() {
    const git = (...args) => execFileSync('git', [
        '-c', 'user.email=t@example.test', '-c', 'user.name=Test',
        '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args,
    ], { cwd: PROJECT_DIR, stdio: 'pipe' });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'base');
    for (const [file, before, after] of [
        ['cli/utils.js', 'toUpperCase()', 'toLowerCase()'],
        ['core/discovery.js', 'depth: 1', 'depth: 2'],
        ['core/discovery.js', "['build']", "['build', 'dist']"],
    ]) {
        const target = path.join(PROJECT_DIR, file);
        fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace(before, after));
        git('commit', '-qam', 'update ' + file);
    }
    git('update-ref', 'refs/remotes/origin/main', 'HEAD~2');
}

function assertImpact(base) {
    return (res, text, isError) => (!isError && text.includes(`Diff Impact Analysis (vs ${base})`) &&
        text.includes('defaultPolicy') && text.includes('core/discovery.js') &&
        text.includes('cli/utils.js') === (base === 'HEAD~3')) || `Expected the changes since ${base}`;
}

// ============================================================================
// Test definitions
// ============================================================================

const tests = [
    // ========================================================================
    // CATEGORY 1: Null/Crash Safety (nonexistent symbols/files)
    // ========================================================================
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'about - nonexistent symbol',
        args: { command: 'show', project_dir: PROJECT_DIR, name: 'zzz_nonexistent_symbol_xyz' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'context - nonexistent symbol',
        args: { command: 'show', project_dir: PROJECT_DIR, name: 'zzz_nonexistent_symbol_xyz' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'impact - nonexistent symbol',
        args: { command: 'impact', project_dir: PROJECT_DIR, name: 'zzz_nonexistent_symbol_xyz' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'smart - nonexistent symbol',
        args: { command: 'show', project_dir: PROJECT_DIR, name: 'zzz_nonexistent_symbol_xyz' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'trace - nonexistent symbol',
        args: { command: 'trace', project_dir: PROJECT_DIR, name: 'zzz_nonexistent_symbol_xyz' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'verify - nonexistent symbol',
        args: { command: 'check', project_dir: PROJECT_DIR, name: 'zzz_nonexistent_symbol_xyz' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'related - nonexistent symbol',
        args: { command: 'show', project_dir: PROJECT_DIR, name: 'zzz_nonexistent_symbol_xyz' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'example - nonexistent symbol',
        args: { command: 'show', project_dir: PROJECT_DIR, name: 'zzz_nonexistent_symbol_xyz' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'fn - nonexistent function',
        args: { command: 'source', project_dir: PROJECT_DIR, name: 'zzz_nonexistent_function_xyz' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'class - nonexistent class',
        args: { command: 'source', project_dir: PROJECT_DIR, name: 'ZzzNonexistentClassXyz' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'tests - nonexistent name',
        args: { command: 'tests', project_dir: PROJECT_DIR, name: 'zzz_nonexistent_test_xyz' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'typedef - nonexistent type',
        args: { command: 'find', project_dir: PROJECT_DIR, name: 'ZzzNonexistentTypeXyz' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'graph - nonexistent file',
        args: { command: 'deps', project_dir: PROJECT_DIR, file: 'nonexistent/path/to/file.js' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'file_exports - nonexistent file',
        args: { command: 'api', project_dir: PROJECT_DIR, file: 'nonexistent/path/to/file.js' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'imports - nonexistent file',
        args: { command: 'deps', project_dir: PROJECT_DIR, file: 'nonexistent/path/to/file.js' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'exporters - nonexistent file',
        args: { command: 'deps', project_dir: PROJECT_DIR, file: 'nonexistent/path/to/file.js' }
    },

    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'api - nonexistent file',
        args: { command: 'api', project_dir: PROJECT_DIR, file: 'nonexistent/path/to/file.js' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'lines - nonexistent file',
        args: { command: 'source', project_dir: PROJECT_DIR, file: 'nonexistent/path/to/file.js', range: '1-10' }
    },
    {
        category: 'Null/Crash Safety',
        tool: 'ucn',
        desc: 'expand - no prior context call',
        args: { command: 'source', project_dir: PROJECT_DIR, item: 1 }
    },

    // ========================================================================
    // CATEGORY 2: Input Validation
    // ========================================================================
    {
        category: 'Input Validation',
        tool: 'ucn',
        desc: 'find - whitespace-only name',
        args: { command: 'find', project_dir: PROJECT_DIR, name: '   ' }
    },
    {
        category: 'Input Validation',
        tool: 'ucn',
        desc: 'about - name with special chars "foo()"',
        args: { command: 'show', project_dir: PROJECT_DIR, name: 'foo()' }
    },
    {
        category: 'Input Validation',
        tool: 'ucn',
        desc: 'search - regex special chars "[test"',
        args: { command: 'search', project_dir: PROJECT_DIR, term: '[test' }
    },
    {
        category: 'Input Validation',
        tool: 'ucn',
        desc: 'plan - no operation specified',
        args: { command: 'plan', project_dir: PROJECT_DIR, name: 'getIndex' }
    },
    {
        category: 'Input Validation',
        tool: 'ucn',
        desc: 'stacktrace - empty stack',
        args: { command: 'stacktrace', project_dir: PROJECT_DIR, stack: '' }
    },
    {
        category: 'Input Validation',
        tool: 'ucn',
        desc: 'toc - nonexistent project_dir',
        args: { command: 'repo', project_dir: '/nonexistent/fake/directory/abc123' }
    },
    {
        category: 'Input Validation',
        tool: 'ucn',
        desc: 'find - top=0',
        args: { command: 'find', project_dir: PROJECT_DIR, name: 'getIndex', top: 0 }
    },
    {
        category: 'Input Validation',
        tool: 'ucn',
        desc: 'find - top=-1',
        args: { command: 'find', project_dir: PROJECT_DIR, name: 'getIndex', top: -1 }
    },

    // ========================================================================
    // CATEGORY 3: Normal Operations (verify no crash)
    // ========================================================================
    {
        category: 'Normal Operations',
        tool: 'ucn',
        desc: 'toc - project overview',
        args: { command: 'repo', project_dir: PROJECT_DIR }
    },
    {
        category: 'Normal Operations',
        tool: 'ucn',
        desc: 'find - find "getIndex"',
        args: { command: 'find', project_dir: PROJECT_DIR, name: 'getIndex' },
        assert: (res, text) => (text.includes('getIndex') && text.includes('index.js')) || 'Expected the index factory'
    },
    {
        category: 'Normal Operations',
        tool: 'ucn',
        desc: 'deadcode - find dead code',
        args: { command: 'deadcode', project_dir: PROJECT_DIR }
    },
    {
        category: 'Normal Operations',
        tool: 'ucn',
        desc: 'search - search for "TODO"',
        args: { command: 'search', project_dir: PROJECT_DIR, term: 'TODO' }
    },
    {
        category: 'Normal Operations',
        tool: 'ucn',
        desc: 'api - project API',
        args: { command: 'api', project_dir: PROJECT_DIR }
    },
    {
        category: 'Normal Operations',
        tool: 'ucn',
        desc: 'stats - project stats',
        args: { command: 'repo', project_dir: PROJECT_DIR }
    },
    {
        category: 'Normal Operations',
        tool: 'ucn',
        desc: 'lines - extract lines 1-5 from discovery.js',
        args: { command: 'source', project_dir: PROJECT_DIR, file: 'core/discovery.js', range: '1-5' }
    },

    // ========================================================================
    // Correctness Assertions
    // ========================================================================
    {
        category: 'Correctness',
        tool: 'ucn',
        desc: 'api(file=nonexistent) returns error message',
        args: { command: 'api', project_dir: PROJECT_DIR, file: 'nonexistent/path/to/file.js' },
        assert: (res, text, isError) => (isError === true && /no files matched/i.test(text)) || 'Expected isError with "No files matched" message'
    },
    {
        category: 'Correctness',
        tool: 'ucn',
        desc: 'api(file=nonexistent) message contains "No files matched"',
        args: { command: 'api', project_dir: PROJECT_DIR, file: 'nonexistent.js' },
        assert: (res, text, isError) => (isError && /no files matched/i.test(text)) || 'Expected file-not-found error message'
    },
    {
        category: 'Correctness',
        tool: 'ucn',
        desc: 'smart(nonexistent) returns "not found" message',
        args: { command: 'show', project_dir: PROJECT_DIR, name: 'zzz_nonexistent_symbol_xyz' },
        assert: (res, text, isError) => (isError && /not found/i.test(text)) || 'Expected "not found" message for nonexistent smart target'
    },
    {
        category: 'Correctness',
        tool: 'ucn',
        desc: 'context(nonexistent) returns "not found" message',
        args: { command: 'show', project_dir: PROJECT_DIR, name: 'zzz_nonexistent_symbol_xyz' },
        assert: (res, text, isError) => (isError && /not found/i.test(text)) || 'Expected "not found" message for nonexistent context target'
    },
    {
        category: 'Correctness',
        tool: 'ucn',
        desc: 'example(nonexistent) returns "no examples" message',
        args: { command: 'show', project_dir: PROJECT_DIR, name: 'zzz_nonexistent_symbol_xyz' },
        assert: (res, text, isError) => (isError && /no.*examples found|not found/i.test(text)) || 'Expected "no examples found" message for nonexistent example target'
    },
    {
        category: 'Correctness',
        tool: 'ucn',
        desc: 'related(nonexistent) returns "not found" message',
        args: { command: 'show', project_dir: PROJECT_DIR, name: 'zzz_nonexistent_symbol_xyz' },
        assert: (res, text, isError) => (isError && /not found/i.test(text)) || 'Expected "not found" message for nonexistent related target'
    },
    {
        category: 'Correctness',
        tool: 'ucn',
        desc: 'lines(range="5-0") returns validation error for end=0',
        args: { command: 'source', project_dir: PROJECT_DIR, file: 'core/discovery.js', range: '5-0' },
        assert: (res, text, isError) => (isError && /line numbers must be >= 1/i.test(text)) || 'Expected validation error for end line 0'
    },
    {
        category: 'Correctness',
        tool: 'ucn',
        desc: 'class(max_lines=-1) returns validation error',
        args: { command: 'source', project_dir: PROJECT_DIR, name: 'ProjectIndex', max_lines: -1 },
        assert: (res, text, isError) => isError === true || 'Expected isError: true for negative max_lines'
    },
    {
        category: 'Correctness',
        tool: 'ucn',
        desc: 'lines - unique partial file resolves successfully',
        args: { command: 'source', project_dir: PROJECT_DIR, file: 'core/discovery.js', range: '1-3' },
        assert: (res, text, isError) => isError === false || 'Expected success for unique partial file'
    },
    // fix #549: a symbol accepts a file filter; a range needs a concrete path.
    {
        category: 'Correctness',
        tool: 'ucn',
        desc: 'subdirectory preserves explicit empty in for validation',
        args: { command: 'find', project_dir: path.join(PROJECT_DIR, 'core'), name: 'defaultPolicy', in: '' },
        assert: (res, text, isError) => (isError && /non-empty value for in/.test(text) && !text.includes('results scoped')) || 'Expected empty filter refusal'
    },
    {
        category: 'Correctness',
        tool: 'ucn',
        desc: 'source accepts a directory as a symbol filter',
        args: { command: 'source', project_dir: PROJECT_DIR, file: 'core', name: 'defaultPolicy' },
        assert: (res, text, isError) => (!isError && text.includes('function defaultPolicy(')) || 'Expected core/discovery.js definition'
    },
    {
        category: 'Correctness',
        tool: 'ucn',
        desc: 'source raw appends parameter notes as comments',
        args: { command: 'source', project_dir: PROJECT_DIR, name: 'defaultPolicy', raw: true, maxLines: 5 },
        assert: (res, text, isError) => (!isError && /^# Note: maxLines .*max_lines/m.test(text)) || 'Expected commented spelling guidance'
    },
    {
        category: 'Correctness',
        tool: 'ucn',
        desc: 'source path errors retain parameter notes',
        args: { command: 'source', project_dir: PROJECT_DIR, file: 'missing.js', range: '1-2', typo: true },
        assert: (res, text, isError) => (isError && /File not found/.test(text) && /unknown parameter typo/.test(text)) || 'Expected path error and typo note'
    },
    ...[
        { command: 'source', file: 'missing.js', range: '1-2' },
        { command: 'show' },
        { command: 'show', name: 7 },
        { command: 'sow' },
    ].map(args => ({
        category: 'Correctness',
        tool: 'ucn',
        desc: 'error respects max_chars',
        args: { ...args, project_dir: PROJECT_DIR, max_chars: 12 },
        assert: (res, text, isError) => (isError && text.startsWith('Error:') && text.length <= 12) || 'Expected a bounded error'
    })),
    {
        category: 'Correctness',
        tool: 'ucn',
        desc: 'api(file=utils.js) accepts a basename pattern',
        args: { command: 'api', project_dir: PROJECT_DIR, file: 'utils.js' },
        assert: (res, text, isError) => (!isError && /utils\.js/i.test(text)) || 'Expected API results for matching utils.js files'
    },
    {
        category: 'Correctness',
        tool: 'ucn',
        desc: 'imports(file=utils.js) returns ambiguity error',
        args: { command: 'deps', project_dir: PROJECT_DIR, file: 'utils.js' },
        assert: (res, text, isError) => /ambiguous/i.test(text) || 'Expected file-ambiguous error message for utils.js'
    },

    // ========================================================================
    // CATEGORY 3: Security (path traversal, argument injection)
    // ========================================================================
    {
        category: 'Security',
        tool: 'ucn',
        desc: 'lines rejects path traversal (../../../../etc/passwd)',
        args: { command: 'source', project_dir: PROJECT_DIR, file: '../../../../etc/passwd', range: '1-5' },
        assert: (res, text, isError) => (/not found/i.test(text) || /outside project/i.test(text)) || 'Expected error message for path traversal'
    },
    {
        category: 'Security',
        tool: 'ucn',
        desc: 'lines rejects path traversal (../../other-project/secret.js)',
        args: { command: 'source', project_dir: PROJECT_DIR, file: '../../other-project/secret.js', range: '1-5' },
        assert: (res, text, isError) => (/not found/i.test(text) || /outside project/i.test(text)) || 'Expected error message for path traversal'
    },
    {
        category: 'Security',
        tool: 'ucn',
        desc: 'lines works with valid file',
        args: { command: 'source', project_dir: PROJECT_DIR, file: 'core/discovery.js', range: '1-3' },
        assert: (res, text, isError) => (!isError && text.length > 0) || 'Expected valid output for core/discovery.js'
    },
    {
        category: 'Security',
        tool: 'ucn',
        desc: 'diff_impact rejects --config argument injection',
        args: { command: 'impact', project_dir: PROJECT_DIR, base: '--config=malicious' },
        assert: (res, text, isError) => /invalid git ref/i.test(text) || 'Expected error message for argument injection in base'
    },
    {
        category: 'Security',
        tool: 'ucn',
        desc: 'diff_impact rejects -o flag injection',
        args: { command: 'impact', project_dir: PROJECT_DIR, base: '-o /tmp/evil' },
        assert: (res, text, isError) => /invalid git ref/i.test(text) || 'Expected error message for flag injection in base'
    },
    {
        category: 'Security',
        tool: 'ucn',
        desc: 'diff_impact accepts valid ref HEAD~3',
        args: { command: 'impact', project_dir: PROJECT_DIR, base: 'HEAD~3' },
        assert: assertImpact('HEAD~3')
    },
    {
        category: 'Security',
        tool: 'ucn',
        desc: 'diff_impact accepts valid ref origin/main',
        args: { command: 'impact', project_dir: PROJECT_DIR, base: 'origin/main' },
        assert: assertImpact('origin/main')
    },
];

// ============================================================================
// Test runner
// ============================================================================

async function run(client) {
    createHistory();
    const results = [];

    console.log('Starting MCP server...');
    await client.start();

    console.log('Sending initialize...');
    const initRes = await client.initialize();
    if (initRes.error) {
        console.error('Initialize failed:', JSON.stringify(initRes.error));
        return 1;
    }
    console.log('Server initialized successfully.\n');
    console.log('Running ' + tests.length + ' edge case tests...\n');

    // Run tests sequentially
    for (let i = 0; i < tests.length; i++) {
        const t = tests[i];
        const label = `[${i + 1}/${tests.length}] ${t.tool} ${t.args.command} - ${t.desc}`;
        process.stdout.write(`  ${label} ... `);

        const startTime = Date.now();
        let status = 'FAIL';
        let detail = '';

        try {
            const res = await client.callTool(t.tool, t.args);
            const elapsed = Date.now() - startTime;

            if (res.error) {
                // A protocol failure must not bypass a tool-level assertion.
                detail = `RPC error: ${res.error.message || JSON.stringify(res.error)} (${elapsed}ms)`;
            } else if (res.result) {
                const content = res.result.content;
                const isError = res.result.isError === true;
                const text = content && content[0] && content[0].text || '';
                const preview = text.substring(0, 120).replace(/\n/g, '\\n');
                status = t.category === 'Normal Operations' && (isError || !text) ? 'FAIL' : 'PASS';
                detail = `${isError ? 'ERROR response' : 'OK'}: "${preview}" (${elapsed}ms)`;

                // Run assertion if provided
                if (t.assert && status === 'PASS') {
                    const assertResult = t.assert(res, text, isError);
                    if (assertResult !== true) {
                        status = 'FAIL';
                        detail = `ASSERTION: ${assertResult} (${elapsed}ms)`;
                    }
                }
            } else {
                detail = `Empty result (${elapsed}ms)`;
            }
        } catch (e) {
            const elapsed = Date.now() - startTime;
            if (e.message === 'TIMEOUT') {
                status = 'FAIL';
                detail = `TIMEOUT after ${EDGE_TIMEOUT_MS}ms`;
            } else {
                status = 'FAIL';
                detail = `CRASH: ${e.message} (${elapsed}ms)`;
            }
        }

        console.log(status);
        results.push({
            num: i + 1,
            category: t.category,
            tool: t.tool,
            command: t.args.command,
            desc: t.desc,
            status,
            detail
        });
    }

    // ========================================================================
    // Summary table
    // ========================================================================
    console.log('\n' + '='.repeat(140));
    console.log('SUMMARY');
    console.log('='.repeat(140));

    const categories = [...new Set(results.map(r => r.category))];

    for (const cat of categories) {
        console.log(`\n--- ${cat} ---`);
        console.log(
            '#'.padEnd(5) +
            'Command'.padEnd(22) +
            'Description'.padEnd(42) +
            'Status'.padEnd(8) +
            'Detail'
        );
        console.log('-'.repeat(140));

        const catResults = results.filter(r => r.category === cat);
        for (const r of catResults) {
            console.log(
                String(r.num).padEnd(5) +
                r.command.padEnd(22) +
                r.desc.padEnd(42) +
                r.status.padEnd(8) +
                r.detail.substring(0, 100)
            );
        }
    }

    const passed = results.filter(r => r.status === 'PASS').length;
    const failed = results.filter(r => r.status === 'FAIL').length;
    const total = results.length;

    console.log('\n' + '='.repeat(140));
    console.log(`TOTAL: ${total} tests | PASS: ${passed} | FAIL: ${failed}`);
    console.log('='.repeat(140));

    if (failed > 0) {
        console.log('\nFailed tests:');
        for (const r of results.filter(r => r.status === 'FAIL')) {
            console.log(`  ${r.num}. ${r.command} - ${r.desc}: ${r.detail}`);
        }
    }

    return failed > 0 ? 1 : 0;
}

const client = new McpClient({ timeoutMs: EDGE_TIMEOUT_MS });
run(client).then(code => {
    process.exitCode = code;
}).catch(e => {
    console.error('Test runner crashed:', e);
    process.exitCode = 2;
}).finally(() => {
    client.stop();
    rm(PROJECT_DIR);
});
