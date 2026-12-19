'use strict';

// Node's command line expands test paths in lexical order. Pass exactly
// the manifest's files to the same runner so long suites can start first.
// Keep one process per file and the runner's default parallelism.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run } = require('node:test');
const { spec } = require('node:test/reporters');
const files = process.argv.slice(2);
if (!files.length || new Set(files).size !== files.length) throw Error('Expected distinct test files');

// Probe the selected installation once. All worker processes inherit
// the same lookup order, including any earlier custom Git executable.
require('./fixture-git').useFixtureGit();

// Child CLI and MCP processes still start fresh. Share only compiled
// JavaScript for the lifetime of this test run, outside UCN's cache.
if (require('node:module').enableCompileCache && !process.env.NODE_COMPILE_CACHE &&
    !process.env.NODE_DISABLE_COMPILE_CACHE && !process.env.NODE_V8_COVERAGE &&
    !process.execArgv.includes('--experimental-test-coverage')) {
    const compiled = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-compiled-'));
    process.env.NODE_COMPILE_CACHE = compiled;
    process.once('exit', () => fs.rmSync(compiled, { recursive: true, force: true, maxRetries: 5 }));
}

const results = run({ files, concurrency: true });
let passed = false;
results.on('test:pass', () => { passed = true; });
results.on('end', () => {
    if (!passed) {
        console.error('The suite ran no passing tests.');
        process.exitCode = 1;
    }
});
results.on('test:fail', () => { process.exitCode = 1; });
results.compose(spec).pipe(process.stdout);
