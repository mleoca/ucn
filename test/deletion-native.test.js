'use strict';

// These independent native before/deleted/repaired checks run in a
// separate test worker from the index checks in deletion.test.js.
// Both groups consume the same frozen inputs.
require('./helpers/cache-root');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { tmp, rm } = require('./helpers');

describe('fix #501: runtime identity and metadata witnesses', () => {
    const cases = require('./runtime-liveness-cases.json');
    const witness = (row, python) => {
        const { spawnSync } = require('child_process');
        const dir = tmp(row.files);
        try {
            const isNode = path.basename(row.native) === 'node';
            const command = isNode ? process.execPath : python;
            const args = isNode ? ['-e', row.run] : ['-B', '-c', row.run];
            const options = { cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } };
            const before = spawnSync(command, args, options);
            assert.strictEqual(before.status, 0, `${row.id} baseline: ${before.stdout}${before.stderr}`);
            fs.writeFileSync(path.join(dir, row.file), row.after);
            const deleted = spawnSync(command, args, options);
            assert.strictEqual(deleted.status !== 0, row.breaks, `${row.id} deletion: ${deleted.stdout}${deleted.stderr}`);
            fs.writeFileSync(path.join(dir, row.file), row.files[row.file]);
            const repaired = spawnSync(command, args, options);
            assert.strictEqual(repaired.status, 0, `${row.id} repaired: ${repaired.stdout}${repaired.stderr}`);
        } finally { rm(dir); }
    };
    it('native witnesses agree before deletion, after deletion, and after repair', t => {
        const { spawnSync } = require('child_process');
        const python = process.env.PYTHON || 'python3';
        if (spawnSync(python, ['--version']).error) { t.skip('Python runtime unavailable'); return; }
        for (const row of cases) if (!row.requires) witness(row, python);
    });
    // Rows that run under a test runner name the modules they import
    // (`requires`). PYTHON selects an interpreter that has them.
    it('native test-runner witnesses agree before deletion, after deletion, and after repair', t => {
        const { spawnSync } = require('child_process');
        const python = process.env.PYTHON || 'python3';
        const rows = cases.filter(row => row.requires);
        assert.ok(rows.length > 0);
        const modules = [...new Set(rows.flatMap(row => row.requires))].sort();
        const probe = spawnSync(python, ['-B', '-c', `import ${modules.join(', ')}`]);
        if (probe.error || probe.status !== 0) { t.skip(`${python} cannot import ${modules.join(', ')}`); return; }
        for (const row of rows) witness(row, python);
    });
});
