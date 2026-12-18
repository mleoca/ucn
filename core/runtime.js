'use strict';

// Keep this module dependency-free. Check before loading parsers, reading
// project configuration or attaching an MCP stdin listener. npm's engines
// check is normally advisory and catching a JSON syntax error is too late.
function checkRuntime({ executable = false } = {}) {
    const version = process.versions.node;
    const stable = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    if (stable) {
        const [, major, minor, patch] = stable.map(Number);
        if (major >= 20 && (major !== 26 || minor > 15 || (minor === 15 && patch >= 1))) return;
    }

    // engines excludes prereleases, including affected Node 27 alphas.
    const message = `UCN cannot run on Node.js ${version}. Use a patched Node.js LTS release ` +
        '(22.x, 24.x or 26.15.1+). Earlier Node 26 releases and early Node 27 alphas ' +
        'have a critical JSON.parse vulnerability (CVE-2026-143945).';
    if (executable) {
        console.error(message);
        process.exit(2);
    }
    throw Object.assign(new Error(message), { code: 'ERR_UCN_UNSUPPORTED_NODE' });
}

module.exports = { checkRuntime };
