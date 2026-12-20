/**
 * core/output/check.js — Pre-commit check formatter.
 *
 * Items are grouped by verdict, worst first: what broke, what to look at,
 * what nothing depends on. Every site of a break is listed: a reader who
 * has to fix thirteen call sites needs thirteen lines.
 */

'use strict';

const SECTIONS = [
    ['blocked', 'BLOCKED', 'static checks found a conflict'],
    ['review', 'REVIEW', 'change exposure or call requirements not settled'],
    ['ready', 'READY', 'no unresolved exposure in the modeled checks'],
];
// Occurrences of a name are context, not a worklist: a head is enough.
const NAME_SITE_LIMIT = 10;

function callersText(it) {
    if (it.kind === 'module') return '';
    let callers = it.callerCount != null ? `${it.callerCount} caller${it.callerCount === 1 ? '' : 's'}` : '';
    if (it.unverifiedCallerCount > 0) callers += ` (+${it.unverifiedCallerCount} unverified)`;
    if (it.callableReferenceCount) callers += `, ${it.callableReferenceCount} callable reference(s)`;
    return callers;
}

/**
 * `3 outgoing call(s) not verified (reason 2, reason 1)`, then what decides
 * them. A review need not mean an observed effect on an unchanged line:
 * removing a line, for instance, can make that effect impossible to rule out.
 */
function outgoingSummaryText(summary) {
    const line = `${summary.unverified} outgoing call(s) not verified (` +
        `${summary.reasons.map(entry => `${entry.reason} ${entry.calls}`).join(', ')})`;
    const notes = summary.notes || 0;
    if (notes === 0) return line;
    if (notes === summary.unverified) return `${line}: written by this change, the toolchain decides them`;
    return `${line}; ${summary.unverified - notes} for review, ${notes} note${notes === 1 ? '' : 's'}`;
}

function siteLocation(row, file = row.file) {
    return `${file}:${row.line}${row.column != null ? `:${row.column + 1}` : ''}`;
}

function checkItemName(item) {
    return item.className ? `${item.className}.${item.name}` : item.name;
}

// Keep the evidence codes in the detailed rows. The action should tell
// the reader what to inspect even when the detail exceeds the budget.
const CALL_ADVICE = new Map([
    ['discarded-coroutine', 'check whether to await or schedule this coroutine'],
    ['argument-type-conflict', 'compare the argument type with the declared parameter type'],
    ['inherited-argument-type-conflict', 'compare the argument type with the inherited parameter type'],
    ['operator-type-conflict', 'check that the two operands of + have compatible types'],
    ['possibly-undefined-argument', 'guard the argument against undefined or supply a default'],
    ['possibly-undefined-receiver', 'check the receiver for undefined before calling its method'],
    ['this-rebound', 'check which object this refers to inside the callback'],
]);

// Explain where verification stopped. Keep the codes and give
// concrete risks priority over these suggestions.
const REACH_HINT = new Map([
    ['unwritten-line', 'check whether the edit affects the target or inputs'],
    ['lines-replaced', 'look for removed assignments, guards or uses'],
    ['read-on-unwritten-line', 'check which values existing code reads'],
    ['binding-facts-unread', 'trace where the result is stored or used'],
    ['construction-unverified', 'compare the initialized fields with the struct declaration'],
    ['call-not-located', 'match the call to its declaration manually'],
]);

// Prefer the first concrete risk in source order. Count distinct sites,
// including earlier generic review sites, and never send a reader to a note.
function firstHeldCall(item) {
    const rows = item.outgoingReview || [];
    return rows.find(row => row.role !== 'note' && CALL_ADVICE.has(row.reach)) ||
        rows.find(row => row.role !== 'note');
}

function outgoingAction(item) {
    const first = firstHeldCall(item);
    const more = item.outgoingCalls.unverified - item.outgoingCalls.notes - 1;
    const advice = CALL_ADVICE.get(first.reach);
    const hint = REACH_HINT.get(first.reach);
    const why = first.reach && first.reach !== first.reason ? `${first.reason}, ${first.reach}` : first.reason;
    return `${checkItemName(item)}: review ${first.name} at ${siteLocation(first)} (${advice || why})` +
        (more > 0 ? ` (+${more} more)` : '') + (hint ? ` — ${hint}` : '');
}

/**
 * The calls behind the rows of an item's outgoing review: how many call
 * sites are not verified, how many of them each reason holds (a site can
 * have several), and how many are notes (no row of the site reaches a line
 * the change did not write). Reasons are in a fixed order: most sites
 * first, then by name.
 */
function outgoingSummary(rows, verdictReasonsOnly = false) {
    const sites = new Set();
    const holding = new Set();
    const byReason = new Map();
    for (const row of rows) {
        // Calls in one chain can share a start, and a constructor and
        // initializer can describe one site with two different names.
        const site = Number.isInteger(row.span?.start) && Number.isInteger(row.span.end)
            ? `${row.file}\0span:${row.span.start}:${row.span.end}`
            : `${row.file}\0${row.line}\0${row.column ?? ''}`;
        sites.add(site);
        if (row.role !== 'note') holding.add(site);
        else if (verdictReasonsOnly) continue;
        if (!byReason.has(row.reason)) byReason.set(row.reason, new Set());
        byReason.get(row.reason).add(site);
    }
    const reasons = [...byReason].map(([reason, held]) => ({ reason, calls: held.size }))
        .sort((a, b) => b.calls - a.calls || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0));
    return { unverified: sites.size, reasons, notes: sites.size - holding.size };
}

// A changed method and its enclosing type may cover the very same call.
// Count it once across the visible diff, including mixed note/verdict rows.
function outgoingSiteTotals(rows) {
    const { unverified, reasons, notes } = outgoingSummary(rows, true);
    return { verdict: unverified - notes, notes, verdictReasons: reasons };
}

function sentence(text) {
    return text.charAt(0).toUpperCase() + text.slice(1) + '.';
}

function itemLines(it, options = {}) {
    const tags = [];
    if (it.kind && it.kind !== 'changed') tags.push(it.kind.toUpperCase());
    if (it.verdict === 'ready' && it.kind === 'modified') {
        if (it.change === 'inert') tags.push('contract unchanged');
        else if (it.noDependents) tags.push('no static dependents');
    }
    if (it.verdict !== 'ready') {
        for (const reason of it.reasons || []) if (reason !== 'signature-mismatch') tags.push(reason);
    }
    // Call sites that do not fit this declaration. A call it makes that
    // does not fit its callee is named by its own reason and row.
    const made = (it.mismatches || []).filter(row => row.target && !row.unchecked).length;
    if (it.signatureMismatches - made > 0) tags.push(`SIG-DRIFT(${it.signatureMismatches - made})`);
    if (it.orphan) tags.push('ORPHAN');
    if (it.symbolType) tags.push(it.symbolType);
    // Caller evidence matters where the callers do.
    if (it.verdict !== 'ready' && it.kind !== 'deleted' && it.account && !it.account.textComplete) {
        tags.push('ACCOUNT-INCOMPLETE');
    }
    const lines = [`  ${checkItemName(it)} (${it.file}:${it.line})${tags.length ? ` [${tags.join(', ')}]` : ''}  ${callersText(it)}`.trimEnd()];
    if (it.reviewGuide) {
        const g = it.reviewGuide;
        const where = siteLocation(g) + (g.revision === 'base' ? ' (base)' : g.scope === 'file' ? ' (whole file)' : '');
        lines.push(`    Verify ${g.missingEvidence} at ${where}. ${sentence(g.effect)} ${sentence(g.nextStep)}`
            .replace(/[\r\n]/g, ' '));
    }
    if (it.symbolType) {
        lines.push(`    Dependencies: ${it.dependencyCount || 0} confirmed, ${it.unverifiedDependencyCount || 0} unverified`);
    }
    if (it.signatureChange) {
        const { before, after } = it.signatureChange;
        lines.push(`    Signature: ${before} → ${after}`.replace(/[\r\n]/g, ' '));
    }
    for (const site of [it.typeSite, it.reviewSite, it.candidateSite]) {
        if (!site) continue;
        const label = site.kind === 'reference' ? 'Reference' : site.kind === 'call' ? 'Caller' : 'Enclosing type';
        const title = site.tier === 'unverified' ? `Unverified ${label.toLowerCase()}` : label;
        const caller = site.callerName ? ` [${site.callerName}]` : '';
        const reason = site.reason ? ` (${site.reason})` : '';
        const code = site.expression || '';
        const excerpt = code.length > 160 ? `${code.slice(0, 159)}…` : code;
        lines.push(`    ${title}: ${siteLocation(site)}${caller}${reason}  ${excerpt}`.trimEnd().replace(/[\r\n]/g, ' '));
    }
    if (it.testSite) {
        const site = it.testSite;
        const link = site.direct ? 'direct' : site.via ? `via ${site.via}` : 'linked';
        lines.push(`    Test (${link}): ${siteLocation(site)}  ${site.name}`.replace(/[\r\n]/g, ' '));
    }
    for (const site of it.guardedOmissions || []) {
        const evidence = [];
        if (site.guardedParameters) evidence.push('guarded ' + site.guardedParameters.join(', '));
        if (site.unusedParameters) evidence.push('unused ' + site.unusedParameters.join(', '));
        lines.push(`    ↳ ${siteLocation(site)}  omitted ${site.omittedParameters.join(', ')} (${evidence.join(', ')}, review behavior)`);
    }
    for (const m of it.mismatches || []) {
        const problem = m.expected ? `expected ${m.expected}, got ${m.actual}` : (m.reason || 'arity mismatch');
        const where = m.file ? (m.target ? siteLocation(m) : `${m.file}:${m.line}`) : '';
        const expression = m.expression ? `  ${String(m.expression).trim()}` : '';
        // A call the item makes: the callee it does not fit.
        const callee = m.target ? `  ${m.target}:` : '';
        lines.push(`    ↳ ${where}${expression}${callee}  ${problem}${m.unchecked ? '  (not checked by the toolchain)' : ''}`);
    }
    // The action points to the first retained site for each reason. In
    // the full listing keep every site, including repeated uses on a line.
    if (options.all) {
        for (const site of it.bodyReview || []) {
            lines.push(`    ↳ ${siteLocation(site, it.file)}  ${site.name}: ${site.reason}`);
        }
    }
    // Calls the item makes that are not verified: one line with the count
    // and the reasons; each call is a row of its own when everything is
    // asked for. A definite mismatch is always listed above.
    const review = it.outgoingReview || [];
    if (review.length > 0 && options.all) {
        for (const site of review) {
            const detail = site.role === 'note' ? 'note' : site.reach !== site.reason && site.reach;
            lines.push(`    ↳ ${siteLocation(site)}  ${site.name}: ${site.reason}` +
                (detail ? `  (${detail})` : ''));
        }
    } else if (review.length > 0) {
        lines.push(`    ↳ ${outgoingSummaryText(it.outgoingCalls || outgoingSummary(review))}` +
            `${options.allHint ? `; ${options.allHint} to list each` : ''}`);
    }
    const sites = it.sites || [];
    const definite = it.verdict === 'blocked';
    const shown = definite ? sites : sites.slice(0, NAME_SITE_LIMIT);
    for (const site of shown) {
        lines.push(`    ↳ ${site.file}${site.line ? `:${site.line}` : ''}${site.kind ? `  ${site.kind}` : ''}` +
            `${site.unchecked ? '  (not checked by the toolchain)' : ''}`);
    }
    if (sites.length > shown.length) lines.push(`    (+${sites.length - shown.length} more occurrence(s))`);
    return lines;
}

/**
 * @param {object} result - core/check.js check()
 * @param {object} [options] - { all: list each body review site and unverified outgoing call,
 *   allHint: how this surface asks for that }
 */
function formatCheck(result, options = {}) {
    if (!result) return 'No check result.';
    if (result.ok === false) {
        // The gate could not run — never render this like a clean tree.
        const advice = result.status === 'staged-snapshot-unavailable'
            ? 'This is not a pass, and says nothing about the worktree. Resolve what keeps the git index from being exported (unmerged paths, a missing object) and rerun.'
            : 'This is not a pass. Fix the git context (run inside a git repository with a valid base ref) and rerun.';
        return `Pre-commit Check (${result.base}${result.staged ? ', staged' : ''})\n${'═'.repeat(60)}\nCHECK DID NOT RUN [${result.status || 'diff-failed'}] — ${result.error || 'git diff failed'}\n${advice}`;
    }
    const pathNotes = [];
    if (result.nonSourcePaths > 0) pathNotes.push(`Note: ${result.nonSourcePaths} changed path(s) outside supported source files not analyzed.`);
    if (result.untrackedPaths > 0) pathNotes.push(`Note: ${result.untrackedPaths} untracked source file(s) included as whole-file additions.`);
    if (result.empty) {
        return [`Pre-commit Check (${result.base}${result.staged ? ', staged' : ''})\n${'═'.repeat(60)}\nNo changes to analyze${result.reason ? ` (${result.reason})` : ''}.`, ...pathNotes].join('\n');
    }

    const lines = [];
    lines.push(`Pre-commit Check vs ${result.base}${result.staged ? ' (staged)' : ''}`);
    lines.push('═'.repeat(60));
    lines.push(...pathNotes);
    for (const note of result.notes || []) lines.push(`Note: ${note}`);
    const items = result.changed || [];
    if (result.trust) {
        const trust = result.trust;
        lines.push(`TRUST: ${trust.status} — UCN evidence is not semantic proof; compiler and tests are required`);
        const counts = [];
        if (trust.blocked) counts.push(`${trust.blocked} blocked`);
        if (trust.review) counts.push(`${trust.review} to review`);
        if (trust.ready) counts.push(`${trust.ready} ready`);
        const details = [];
        if (trust.signatureMismatches) details.push(`${trust.signatureMismatches} signature mismatch(es)`);
        if (trust.unverifiedCallSites) details.push(`${trust.unverifiedCallSites} unverified caller(s)`);
        if (trust.incompleteAccounts) details.push(`${trust.incompleteAccounts} incomplete account(s)`);
        if (trust.filteredEdges) details.push(`${trust.filteredEdges} filtered edge(s)`);
        if (trust.usageReviewSymbols) details.push(`${trust.usageReviewSymbols} symbol(s) need usages review`);
        if (trust.unvalidatedDeclarations) details.push(`${trust.unvalidatedDeclarations} declaration change(s) need toolchain validation`);
        if (trust.strict) details.push('strict: review does not pass');
        if (counts.length > 0 || details.length > 0) lines.push(`  ${[...counts, ...details].join(' · ')}`);
    }

    const calls = result.outgoingSites;
    if (calls?.verdict) {
        const scope = result.truncated ? ' in listed changes' : '';
        lines.push(`Outgoing call sites${scope} · ${calls.verdict} for review · ${calls.notes} note${calls.notes === 1 ? '' : 's'}`);
    }
    const noun = items.some(it => it.symbolType) ? 'symbol' : 'function';
    if (result.truncated) {
        lines.push(`Changed: ${items.length} of ${result.totalChanged} ${noun}s`);
    } else {
        lines.push(`Changed: ${items.length} ${noun}${items.length === 1 ? '' : 's'}`);
    }
    if (items.length === 0) {
        lines.push('  (none — only non-function changes)');
    } else {
        for (const [verdict, title, meaning] of SECTIONS) {
            const group = items.filter(it => (it.verdict || 'review') === verdict);
            if (group.length === 0) continue;
            lines.push(`${title} (${group.length}) — ${meaning}:`);
            for (const it of group) lines.push(...itemLines(it, options));
        }
    }

    // Tests
    lines.push('');
    if (result.testFiles && result.testFiles.length > 0) {
        const files = result.testFiles.length;
        // A count of tests is printed only when tests were counted: files
        // whose tests are not read have none to report.
        // "at least": a file among them holds tests that are not listed.
        const conditional = result.conditionalTests ? ` (${result.conditionalTests} conditional)` : '';
        lines.push(result.totalTests > 0
            ? `Tests potentially affected: ${result.moreTests ? 'at least ' : ''}${result.totalTests} in ${files} file${files === 1 ? '' : 's'}${conditional}`
            : `Test files potentially affected: ${files}${result.moreTests ? ' (tests not listed)' : ''}`);
        for (const tf of result.testFiles.slice(0, 8)) {
            const cnt = tf.testCount ? ` (${tf.moreTests ? 'at least ' : ''}${tf.testCount})`
                : tf.moreTests ? ' (tests not listed)' : '';
            lines.push(`  ${tf.file}${cnt}`);
        }
        if (result.testFiles.length > 8) {
            lines.push(`  ... and ${result.testFiles.length - 8} more`);
        }
    } else {
        lines.push('Tests: none detected for changed functions');
    }
    if (result.supportFiles && result.supportFiles.length > 0) {
        const names = result.supportFiles.slice(0, 5).map(row => row.file).join(', ');
        const more = result.supportFiles.length > 5 ? `, +${result.supportFiles.length - 5} more` : '';
        lines.push(`Test support code reached (declares no test, runs with the tests that load it): ${names}${more}`);
    }

    // Action items
    if (result.actions && result.actions.length > 0) {
        lines.push('');
        lines.push('Action items:');
        for (const a of result.actions) {
            const marker = a.severity === 'warn' ? '⚠' : a.severity === 'error' ? '✖' : '·';
            lines.push(`  ${marker} ${a.message}`);
        }
    }

    return lines.join('\n');
}

function formatCheckJson(result) {
    return JSON.stringify(result, null, 2);
}

module.exports = { formatCheck, formatCheckJson, outgoingSummary, outgoingSiteTotals, outgoingSummaryText, outgoingAction, siteLocation, checkItemName, firstHeldCall, CALL_ADVICE };
