/**
 * core/output/endpoints.js — Formatters for the `endpoints` command.
 *
 * Two surfaces: text (human) and JSON (machine).
 *
 * Layout principles:
 *   - Routes grouped by file when no --bridge flag.
 *   - With --bridge: routes listed individually, each followed by matched clients
 *     and a confidence tag, then unmatched routes/requests.
 *   - Counts at the top so the user knows the size up front.
 */

'use strict';

const { advisoryLine } = require('./shared');
const { codeUnitCompare } = require('../shared');

function pad(s, n) {
    if (typeof s !== 'string') s = String(s);
    return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

function formatEndpoints(result, options = {}) {
    if (!result) return 'No endpoints data.';
    const { routes, requests, bridges, unmatchedRoutes, unmatchedRequests, meta } = result;
    const showBridge = options.bridge ?? result._bridge;

    if (!showBridge) {
        return formatRoutesAndRequests(routes, requests, meta, options, result.advisory, result);
    }
    return formatBridges(bridges, unmatchedRoutes, unmatchedRequests, meta,
        { unmatched: result._unmatched, ...options }, result.advisory);
}

/**
 * Compute the unique-request match percentage. A single client request that
 * matches multiple server routes (e.g., trailing-slash dups) must count once,
 * not once per bridge — otherwise "Matched: N (200%)" shows up. Returns an
 * integer percentage clamped to [0, 100].
 */
function uniqueMatchPercent(bridges, totalRequests) {
    if (!totalRequests || totalRequests <= 0) return 0;
    const matchedRequestKeys = new Set();
    for (const b of bridges) {
        const r = b.request;
        matchedRequestKeys.add(`${r.absoluteFile || r.file}:${r.line}:${r.method}:${r.path}`);
    }
    const pct = Math.round((matchedRequestKeys.size / totalRequests) * 100);
    return Math.min(100, Math.max(0, pct));
}

function formatUncertainRequests(result, options) {
    const list = result?.uncertainRequests || [];
    if (list.length === 0) return [];
    const lines = [];
    lines.push(`Possible client requests (${list.length}) — request-shaped call with a path literal, receiver or helper not proven to be an HTTP client:`);
    const cap = options.all || result._limit ? Infinity : 10;
    for (const r of list.slice(0, cap)) {
        const callee = r.receiver ? `${r.receiver}.${r.method}` : r.method;
        const why = String(r.reason || '').startsWith('request-helper-unproven')
            ? ` [${r.reason.replace(/^request-helper-unproven:?/, 'helper not proven HTTP: ')}]` : '';
        lines.push(`  ${r.file}:${r.line} ${callee}(${JSON.stringify(r.path)}) in ${r.callerName}${r.isTest ? ' [test]' : ''}${why}`);
    }
    if (list.length > cap) lines.push(`  (+${list.length - cap} more — increase --limit)`);
    return lines;
}

function formatRoutesAndRequests(routes, requests, meta, options, advisory = null, result = null) {
    const lines = [];
    const showServer = !options.clientOnly;
    const showClient = !options.serverOnly;

    if (showServer) {
        if (routes.length === 0) {
            lines.push('No server routes detected.');
        } else {
            lines.push(`Server Routes: ${routes.length}`);
            const fwSummary = Object.entries(meta.byFramework || {})
                .map(([k, v]) => `${k}=${v}`)
                .join(', ');
            if (fwSummary) lines.push(`Frameworks: ${fwSummary}`);
            lines.push('');

            const byFile = new Map();
            for (const r of routes) {
                const list = byFile.get(r.file) || [];
                list.push(r);
                byFile.set(r.file, list);
            }
            for (const [file, list] of byFile) {
                lines.push(`${file}`);
                for (const r of list) {
                    const handler = r.handler || '<anonymous>';
                    const fw = r.framework ? `[${r.framework}]` : '';
                    const derived = r.derived ? ` [${r.derived}]` : '';
                    lines.push(`  ${pad(r.method, 7)} ${pad(r.path, 40)} → ${handler} ${fw}${derived}${r.isTest ? ' [test]' : ''} :${r.line}`);
                }
                lines.push('');
            }
        }
    }

    if (showClient) {
        if (requests.length === 0) {
            if (meta.availableRequests) lines.push(`Client requests omitted by --limit: ${meta.availableRequests}`);
            else lines.push('Client Requests: 0 — no static route literal found in the selected scope (wrapped or dynamically built request paths are invisible to this scan).');
        } else {
            if (showServer) lines.push('');
            lines.push(`Client Requests: ${requests.length}`);
            lines.push('');

            const byFile = new Map();
            for (const r of requests) {
                const list = byFile.get(r.file) || [];
                list.push(r);
                byFile.set(r.file, list);
            }
            for (const [file, list] of byFile) {
                lines.push(`${file}`);
                for (const r of list) {
                    const inferred = r.methodInferred ? '?' : '';
                    const interp = r.interp ? ' (interp)' : '';
                    const fw = r.framework ? `[${r.framework}]` : '';
                    lines.push(`  ${pad(r.method + inferred, 7)} ${pad(r.path + interp, 40)} from ${r.callerName} ${fw}${r.isTest ? ' [test]' : ''} :${r.line}`);
                }
                lines.push('');
            }
        }
    }

    if (showClient) {
        const uncertain = formatUncertainRequests(result, options);
        if (uncertain.length > 0) lines.push('', ...uncertain);
    }
    const routeAdvisory = advisoryLine(advisory);
    if (routeAdvisory) lines.push('', routeAdvisory);
    return lines.join('\n').trimEnd();
}

function formatBridges(bridges, unmatchedRoutes, unmatchedRequests, meta, options = {}, advisory = null) {
    const lines = [];
    const matched = bridges.length;
    const unmatchedOnly = !!options.unmatched;

    lines.push(`Endpoint Bridges`);
    lines.push(`================`);
    const brAdvisory = advisoryLine(advisory);
    if (brAdvisory) lines.push(brAdvisory);
    if (meta.filteredBridges && !unmatchedOnly) {
        lines.push('Counts cover the selected inventory. Matches include peers outside the file or framework filter.');
    }
    if (meta.truncated) lines.push('Counts describe the rows shown.');
    lines.push(`Server routes: ${meta.totalRoutes}    Client requests: ${meta.totalRequests}`);
    // HIGH-3: percentage = unique matched client requests / total client
    // requests. Counting bridges directly inflates >100% on many-to-many
    // matches (trailing-slash dups, wildcard overlap, etc.).
    const pct = meta.truncated || meta.filteredBridges ? '' : ` (${uniqueMatchPercent(bridges, meta.totalRequests)}%)`;
    const prefix = unmatchedOnly ? '' : `Matched: ${matched}${pct}    `;
    lines.push(`${prefix}Unmatched routes: ${unmatchedRoutes.length}    Unmatched requests: ${unmatchedRequests.length}`);
    lines.push('');

    // HIGH-2: in --unmatched mode, suppress the Matched section entirely.
    if (matched > 0 && !unmatchedOnly) {
        // Group bridges by route for display
        const byRoute = new Map();
        for (const b of bridges) {
            const key = `${b.route.absoluteFile}:${b.route.line}:${b.route.method}:${b.route.path}`;
            const list = byRoute.get(key) || { route: b.route, clients: [] };
            list.clients.push(b);
            byRoute.set(key, list);
        }
        // Sort routes alphabetically
        const sorted = [...byRoute.values()].sort((a, b) => {
            if (a.route.file !== b.route.file) return codeUnitCompare(a.route.file, b.route.file);
            return a.route.line - b.route.line;
        });

        lines.push(`Matched (${sorted.length} routes):`);
        for (const { route, clients } of sorted) {
            lines.push(`  ${pad(route.method, 7)} ${route.path}  [${route.framework}]${route.derived ? ` [${route.derived}]` : ''}${route.isTest ? ' [test]' : ''}  ${route.file}:${route.line}`);
            for (const b of clients) {
                const conf = b.confidence.toFixed(2);
                const tier = b.matchType.toUpperCase();
                const inf = b.methodInferred ? ' method?' : '';
                // An in-process client whose app did not resolve matches by path
                // across every app (fix #392).
                const unscoped = b.unscoped ? ' [unscoped]' : '';
                lines.push(`    ↔ ${pad(b.request.method + inf, 9)} ${pad(b.request.path, 30)}  ${tier} (${conf})${unscoped}  from ${b.request.callerName}${b.request.isTest ? ' [test]' : ''}  ${b.request.file}:${b.request.line}`);
            }
            lines.push('');
        }
    }

    if (unmatchedRoutes.length > 0) {
        lines.push(`Unmatched server routes (${unmatchedRoutes.length}):`);
        for (const r of unmatchedRoutes) {
            lines.push(`  ${pad(r.method, 7)} ${pad(r.path, 40)} → ${r.handler}  [${r.framework}]${r.derived ? ` [${r.derived}]` : ''}${r.isTest ? ' [test]' : ''}  ${r.file}:${r.line}`);
        }
        lines.push('');
    }

    if (unmatchedRequests.length > 0) {
        lines.push(`Unmatched client requests (${unmatchedRequests.length}):`);
        for (const r of unmatchedRequests) {
            const inferred = r.methodInferred ? '?' : '';
            const interp = r.interp ? ' (interp)' : '';
            lines.push(`  ${pad(r.method + inferred, 7)} ${pad(r.path + interp, 40)} from ${r.callerName}  [${r.framework}]${r.isTest ? ' [test]' : ''}  ${r.file}:${r.line}`);
        }
    }

    return lines.join('\n').trimEnd();
}

function formatEndpointsJson(result, options = {}) {
    if (!result) return JSON.stringify({ meta: {}, data: {} }, null, 2);
    const { routes, requests, bridges, unmatchedRoutes, unmatchedRequests, meta } = result;
    // Read `unmatched` from explicit options OR sticky result property (set by
    // execute.js when the user passed --unmatched). The CLI/MCP wrappers may
    // not pass options through to JSON output, so we use both as fallbacks.
    const unmatchedOnly = !!(options.unmatched || result._unmatched);

    const trimRoute = (r) => ({
        method: r.method,
        path: r.path,
        normalizedPath: r.normalizedPath,
        handler: r.handler,
        file: r.file,
        line: r.line,
        framework: r.framework,
        isTest: !!r.isTest,
        ...(r.classPrefix && { classPrefix: r.classPrefix }),
        ...(r.derived && { derived: r.derived }),
    });
    const trimReq = (r) => ({
        method: r.method,
        path: r.path,
        normalizedPath: r.normalizedPath,
        ...(r.interp && { interp: true }),
        file: r.file,
        line: r.line,
        callerName: r.callerName,
        ...(r.callerStartLine && { callerStartLine: r.callerStartLine }),
        framework: r.framework,
        isTest: !!r.isTest,
        ...(r.methodInferred && { methodInferred: true }),
    });
    const trimBridge = (b) => ({
        route: trimRoute(b.route),
        request: trimReq(b.request),
        matchType: b.matchType,
        confidence: b.confidence,
        ...(b.methodInferred && { methodInferred: true }),
        ...(b.unscoped && { unscoped: true }),
    });

    return JSON.stringify({
        meta: {
            ok: true,
            ...meta,
            ...(result.advisory && { advisory: result.advisory }),
            // HIGH-2: signal to consumers that bridges array was suppressed
            // because the user filtered to unmatched-only.
            ...(unmatchedOnly && { filterMode: 'unmatched' }),
        },
        data: {
            routes: routes.map(trimRoute),
            requests: requests.map(trimReq),
            uncertainRequests: (result.uncertainRequests || []).map(r => ({
                receiver: r.receiver, method: r.method, path: r.path,
                file: r.file, line: r.line, callerName: r.callerName, reason: r.reason,
                isTest: !!r.isTest,
            })),
            // In unmatched-only mode, the matched bridges array is suppressed
            // — consumers that want both should not pass --unmatched.
            bridges: unmatchedOnly ? [] : bridges.map(trimBridge),
            unmatchedRoutes: unmatchedRoutes.map(trimRoute),
            unmatchedRequests: unmatchedRequests.map(trimReq),
        },
    }, null, 2);
}

module.exports = {
    formatEndpoints,
    formatEndpointsJson,
};
