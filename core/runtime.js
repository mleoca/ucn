'use strict';

// Keep this module dependency-free. Check before loading parsers, reading
// project configuration or attaching an MCP stdin listener. npm's engines
// check is normally advisory and catching a JSON syntax error is too late.
function checkRuntime({ executable = false } = {}) {
    const version = process.versions.node;
    const stable = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    let reason;
    if (stable) {
        const [, major, minor, patch] = stable.map(Number);
        if (major >= 20 && (major !== 26 || minor > 15 || (minor === 15 && patch >= 1))) return;
        reason = major === 26
            ? 'Node.js 26.15.1 fixes a critical JSON.parse vulnerability in earlier 26.x releases (CVE-2026-143945).'
            : 'UCN requires Node.js 20 or later.';
    } else {
        // The Node.js advisory covers 27 alphas through alpha.0.3.0.
        // The fixed alpha.0.4.0 is still a prerelease under npm engines.
        reason = 'UCN requires a stable release and does not support prerelease builds.';
        if (/^27\.0\.0-alpha\.0\.(?:[0-2]\.\d+|3\.0)$/.test(version)) {
            reason += ' This alpha has a critical JSON.parse vulnerability (CVE-2026-143945).';
        }
    }

    const message = `UCN cannot run on Node.js ${version}. ${reason} Use a patched Node.js LTS release.`;
    if (executable) {
        console.error(message);
        process.exit(2);
    }
    throw Object.assign(new Error(message), { code: 'ERR_UCN_UNSUPPORTED_NODE' });
}

module.exports = { checkRuntime };
