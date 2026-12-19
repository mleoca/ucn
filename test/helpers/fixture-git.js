'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

function read(command, ...args) {
    return execFileSync(command, args, {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    }).trimEnd();
}

// Each check fixture runs many short Git commands. On macOS /usr/bin/git
// is a launcher that repeats developer-tool selection for every command.
// Use the very same Git through its own git-core directory in these test
// workers. A symlink in a temporary directory changes Git's template path.
function useFixtureGit(host = process, run = read, realpath = fs.realpathSync) {
    const { env } = host;
    if (host.platform !== 'darwin' || !env.PATH || env.GIT_EXEC_PATH !== undefined) return;
    const dirs = env.PATH.split(':');
    const system = dirs.indexOf('/usr/bin');
    if (system < 0) return;
    try {
        const launcher = '/usr/bin/git';
        if (run('/usr/bin/which', 'git') !== launcher) return;
        const dir = run(launcher, '--exec-path');
        if (!dir.startsWith('/') || !dir.endsWith('/libexec/git-core') || dir.includes(':')) return;
        const git = dir + '/git';
        const selected = run('/usr/bin/xcrun', '--find', 'git');
        if (!selected.startsWith('/') || realpath(git) !== realpath(selected)) return;
        if (run(git, '--exec-path') !== dir || run(git, '--version') !== run(launcher, '--version')) return;
        // Keep earlier PATH entries, including relative test shims, ahead
        // of the selected installation. This affects just this worker and
        // the processes it spawns.
        dirs.splice(system, 0, dir);
        env.PATH = dirs.join(':');
    } catch {
        // A missing probe or nonstandard installation keeps normal lookup.
    }
}

module.exports = { useFixtureGit };
