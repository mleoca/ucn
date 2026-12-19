'use strict';

// Node's command line expands test paths in lexical order. Pass exactly
// the manifest's files to the same runner so long suites can start first.
// Keep one process per file and the runner's default parallelism.
const { run } = require('node:test');
const { spec } = require('node:test/reporters');
const files = process.argv.slice(2);
if (!files.length || new Set(files).size !== files.length) throw Error('Expected distinct test files');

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
