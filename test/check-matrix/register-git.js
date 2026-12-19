'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { useFixtureGit } = require('../helpers/fixture-git');

describe('fix #643: Git selection in check test workers', () => {
    const search = 'tools:/opt/my-tools:/usr/bin:/bin';
    const core = '/Developer Tools/usr/libexec/git-core';
    const selected = '/Developer Tools/usr/bin/git';
    const probes = {
        '/usr/bin/which git': '/usr/bin/git',
        '/usr/bin/git --exec-path': core,
        '/usr/bin/xcrun --find git': selected,
        [core + '/git --exec-path']: core,
        [core + '/git --version']: 'git version 2',
        '/usr/bin/git --version': 'git version 2',
    };
    const host = () => ({ platform: 'darwin', env: { PATH: search } });
    const resolve = file => file === core + '/git' ? selected : file;
    const read = overrides => (...args) => ({ ...probes, ...overrides })[args.join(' ')];

    it('reuses the selected Git after custom PATH entries', () => {
        const worker = host();
        useFixtureGit(worker, read(), resolve);
        assert.strictEqual(worker.env.PATH, 'tools:/opt/my-tools:' + core + ':/usr/bin:/bin');
    });

    it('preserves shims, nonstandard installations and failed lookups', () => {
        for (const probe of [
            read({ '/usr/bin/which git': '/opt/my-tools/git' }),
            read({ '/usr/bin/git --exec-path': '/tmp:/usr/libexec/git-core' }),
            read({ '/usr/bin/xcrun --find git': '/other/git' }),
            read({ [core + '/git --exec-path']: '/other/libexec/git-core' }),
            read({ [core + '/git --version']: 'git version 3' }),
            () => { throw new Error('unavailable'); },
        ]) {
            const worker = host();
            useFixtureGit(worker, probe, resolve);
            assert.strictEqual(worker.env.PATH, search);
        }
    });

    it('does not probe other systems, a custom Git exec path or a missing system path', () => {
        let calls = 0;
        for (const worker of [
            { ...host(), platform: 'linux' },
            { ...host(), env: { PATH: search, GIT_EXEC_PATH: '/opt/git' } },
            { ...host(), env: { PATH: '/opt/tools' } },
        ]) useFixtureGit(worker, () => { calls++; });
        assert.strictEqual(calls, 0);
    });
});
