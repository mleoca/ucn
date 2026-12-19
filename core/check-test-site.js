'use strict';

const path = require('path');
const { codeUnitCompare } = require('./shared');
const { testSite, unitLabel } = require('./test-units');

// A name or even a line can reach several declarations. Only a physical
// call or reference already confirmed for this declaration proves directness.
function keyOf(file, kind, site) {
    const point = testSite(site);
    if (point.callStart != null && point.callEnd != null) {
        return `${file}\0${kind}\0${point.callStart}:${point.callEnd}`;
    }
    return point.column == null ? null : `${file}\0${kind}\0${point.line}:${point.column}:column`;
}

function compare(a, b) {
    return a.rank - b.rank || codeUnitCompare(a.match.matchType, b.match.matchType) ||
        codeUnitCompare(a.file, b.file) || a.match.line - b.match.line ||
        (a.match.column ?? 0) - (b.match.column ?? 0) || (a.match.callStart ?? 0) - (b.match.callStart ?? 0) ||
        codeUnitCompare(a.match.functionName, b.match.functionName);
}

/**
 * One source location to inspect for this change. Use only confirmed
 * physical sites, shared by the aggregate and full affectedTests answers.
 * The file's nearest link can belong to a different site. A distinct
 * target names the last hop, but does not establish a path length.
 */
function reviewTestSite(index, model, fn, affected) {
    if (!affected?.testFiles?.length) return null;
    const direct = new Set();
    for (const site of fn.callers || []) {
        if (site.tier !== 'unverified') direct.add(keyOf(site.relativePath, 'call', site));
    }
    for (const site of fn.callableReferences || []) {
        if (site.tier === 'confirmed') direct.add(keyOf(site.file, 'reference', site));
    }
    direct.delete(null);
    let best;
    for (const { file, matches } of affected.testFiles) {
        const absolute = path.join(index.root, file);
        for (const match of matches || []) {
            if (!['call', 'reference'].includes(match.matchType) || match.evidenceTier === 'unverified') continue;
            const via = match.functionName !== fn.name && match.functionName;
            const rank = via ? 1 : direct.has(keyOf(file, match.matchType, match)) ? 0 : 2;
            const candidate = { file, match, rank };
            if (best && compare(candidate, best) >= 0) continue;
            const unit = model.unitAt(absolute, match);
            if (unit?.kind !== 'test' || !unit.name || unit.skipped || unit.conditional || unit.deselected ||
                unit.notInEveryBuild || unit.dynamic === 'declared-indirectly' || model.declared(absolute)?.off) continue;
            best = { ...candidate, name: unitLabel(unit) };
        }
    }
    if (!best) return null;
    const { file, name, match, rank } = best;
    return { file, line: match.line, ...(match.column != null && { column: match.column }),
        name, matchType: match.matchType, ...(rank === 0 && { direct: true }),
        ...(rank === 1 && { direct: false, via: match.functionName }) };
}

module.exports = { reviewTestSite };
