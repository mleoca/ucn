/**
 * core/output/refactoring.js - Verify/plan/stacktrace formatters
 */

const { unverifiedReasonLabel, advisoryLine } = require('./shared');
const { callableReferenceLines, formatAccountLines, formatAmbiguityCandidates } = require('./analysis');
const { parseSymbolHandle } = require('../shared');
const { formatSurfaceMessage } = require('../registry');

/**
 * Render the unverified band for verification: capped one-liners
 * with reasons. Returns [] when the band is empty.
 */
function _unverifiedBandLines(sites, cap = 10) {
    if (!sites || sites.length === 0) return [];
    const lines = [];
    lines.push('');
    lines.push(`UNVERIFIED CALL SITES (${sites.length}) — call syntax, no binding/receiver evidence; review manually:`);
    for (const u of sites.slice(0, cap)) {
        const caller = u.callerName ? ` [${u.callerName}]` : '';
        const reason = u.reason ? ` (${unverifiedReasonLabel(u)})` : '';
        const expr = u.expression ? `: ${u.expression.replace(/\s+/g, ' ').slice(0, 100)}` : '';
        lines.push(`  ${u.file}:${u.line}${caller}${expr}${reason}`);
    }
    if (sites.length > cap) {
        lines.push(`  (+${sites.length - cap} more unverified)`);
    }
    return lines;
}

// Render every location before the less urgent text dependencies. Only the
// output budget may cut this list. Put the review label before any source.
function appendPlanCandidates(lines, sites) {
    if (!sites?.length) return;
    lines.push('', `UNVERIFIED CALL SITES (${sites.length}) — check the target before editing:`);
    for (const site of sites) {
        const label = unverifiedReasonLabel(site);
        const reason = label ? ` (${label})` : '';
        const external = site.externalContract && site.reason !== 'possible-dispatch' ? ' [external contract]' : '';
        const attribute = site.moduleAttribute ? ' [module attribute]' : '';
        const caller = site.callerName ? ` [${site.callerName}]` : '';
        const expr = site.expression ? ' ' + site.expression.replace(/\s+/g, ' ').slice(0, 100) : '';
        lines.push(`  ${site.file}:${site.line}: [review required]${external}${attribute}${reason}${caller}${expr}`);
    }
}

/**
 * Review items grouped by finding: one finding (same reason, same
 * consequence) often holds at many sites, e.g. every place a type is used as
 * an interface, or every comment naming the symbol. Each finding is stated
 * once with its sites; at most `cap` sites are listed in total and every
 * group keeps its count.
 */
function groupedReviewLines(items, cap = 20) {
    const groups = new Map();
    for (const item of items) {
        const key = `${item.reviewReason || ''}\0${item.suggestion}`;
        if (!groups.has(key)) groups.set(key, { suggestion: item.suggestion, items: [] });
        groups.get(key).items.push(item);
    }
    const siteLine = item => `${item.file}:${item.line}: ${item.expression.replace(/\s+/g, ' ').slice(0, 120)}`;
    const lines = [];
    let budget = cap;
    for (const group of groups.values()) {
        if (group.items.length === 1) {
            const [item] = group.items;
            if (budget > 0) {
                lines.push(`  ${siteLine(item)}`);
                lines.push(`    → ${group.suggestion}`);
                budget--;
            } else {
                lines.push(`  ${item.file}:${item.line}: ${group.suggestion}`);
            }
            continue;
        }
        lines.push(`  ${group.suggestion} (${group.items.length} sites):`);
        const shown = group.items.slice(0, Math.max(1, budget));
        for (const item of shown) lines.push(`    ${siteLine(item)}`);
        budget -= shown.length;
        if (group.items.length > shown.length) {
            lines.push(`    (+${group.items.length - shown.length} more sites)`);
        }
    }
    return lines;
}

// A change can itself be pending review (even a declaration). Keep those
// entries out of the edit count, and never turn a candidate into an edit.
function planHeadline(plan) {
    const pending = plan.changes.filter(change => change.needsReview).length;
    const edits = plan.changes.length - pending;
    const calls = plan.unverifiedSites?.length || 0;
    const other = plan.reviewItems?.length || 0;
    const unit = pending ? 'unflagged edit' : 'proposed edit';
    const result = plan.contract?.blocked ? 'blocked' : `${edits} ${unit}${edits === 1 ? '' : 's'}`;
    const reviews = [];
    if (calls) reviews.push(`${calls} unverified call${calls === 1 ? '' : 's'}`);
    if (plan.ambiguityCandidates) {
        const others = plan.ambiguityCandidates.totalDefinitions - 1;
        reviews.push(`${others} other definition${others === 1 ? '' : 's'}`);
    }
    if (pending) reviews.push(`${pending} flagged change${pending === 1 ? '' : 's'}`);
    if (other) {
        const kind = other === plan.changeSummary?.textReferences
            ? `text dependenc${other === 1 ? 'y' : 'ies'}`
            : `other item${other === 1 ? '' : 's'}`;
        reviews.push(`${other} ${kind}`);
    }
    const operation = plan.operation === 'add-param' ? 'ADD PARAMETER'
        : plan.operation === 'remove-param' ? 'REMOVE PARAMETER' : 'RENAME';
    return `${operation}: ${result}` + (reviews.length ? ' | REVIEW REQUIRED: ' + reviews.join(', ') : '');
}

/**
 * A deletion assessment: the verdict, its basis and where the declaration
 * is. What the verdict never means (a guarantee) is stated once, in the
 * tool description and the usage guide.
 */
function formatDeletion(assessment) {
    const d = assessment.declaration;
    const owner = d.className ? `${d.className}.` : '';
    const lines = [
        `Deletion assessment: ${owner}${d.name}`,
        '═'.repeat(60),
        `${d.file}:${d.startLine}${d.type ? `  (${d.type})` : ''}`,
        ...(assessment.warnings || []).map(warning => `Note: ${warning.message}`),
        `VERDICT: ${assessment.verdict}`,
        `  basis: ${assessment.basis}`,
    ];
    if (assessment.site) {
        const site = assessment.site;
        lines.push(`  first use: ${site.file}${site.line != null ? `:${site.line}` : ''}`);
    }
    if (assessment.projectKind === 'application') {
        lines.push('  project kind: application (.ucn.json): exported symbols are assessed');
    }
    if (assessment.verdict === 'has-static-dependents') {
        lines.push(`  next: ucn show ${d.file}:${d.startLine}:${d.name} lists the callers; ucn usages ${d.name} lists every occurrence`);
    } else if (assessment.reason === 'downstream-exposure') {
        lines.push('  next: declare "kind": "application" in .ucn.json if nothing outside this repository consumes it');
    }
    return lines.join('\n');
}

function formatPlan(plan, options = {}) {
    if (!plan) {
        return 'Function not found.';
    }
    if (plan.operation === 'delete') return formatDeletion(plan);
    if (!plan.found) {
        return `Function "${plan.function}" not found.`;
    }
    if (plan.error) {
        // Only show the parameter list when the error result carries one —
        // unrelated errors (multi-op rejection) don't, and "none" would be
        // wrong for functions that have parameters.
        const nativeError = formatSurfaceMessage(plan.error, options.surface || 'cli');
        return plan.currentParams
            ? `Error: ${nativeError}\nCurrent parameters: ${plan.currentParams.join(', ') || 'none'}`
            : `Error: ${nativeError}`;
    }

    const lines = [];

    // Header
    lines.push(`Refactoring plan: ${plan.operation}`);
    lines.push(planHeadline(plan));
    lines.push('═'.repeat(60));
    lines.push(`${plan.file}:${plan.startLine}`);
    for (const warning of plan.warnings || []) {
        lines.push(`Note: ${warning.message}`);
    }
    formatAmbiguityCandidates(lines, plan.ambiguityCandidates, 12);
    lines.push('');

    // Before/After
    lines.push('SIGNATURE CHANGE:');
    lines.push(`  Before: ${plan.before.signature}`);
    lines.push(`  After:  ${plan.after.signature}`);
    lines.push('');

    // Summary
    const files = new Set();
    for (const group of [plan.changes, plan.reviewItems, plan.unverifiedSites]) {
        for (const site of group || []) files.add(site.file);
    }
    for (const candidate of plan.ambiguityCandidates?.items || []) {
        const handle = parseSymbolHandle(candidate.handle);
        if (handle) files.add(handle.file);
    }
    lines.push(`  Files to inspect: ${files.size}`);
    if (plan.changeSummary) {
        const summary = plan.changeSummary;
        lines.push(`  Definition ${summary.definitions}, calls ${summary.calls}, references ${summary.references || 0}, ${summary.examples ? `examples ${summary.examples}, ` : ''}text dependencies ${summary.textReferences || 0}, ${summary.contracts ? `contract sites ${summary.contracts}, ` : ''}imports ${summary.imports}, exports ${summary.exports}`);
    }
    if (plan.unchangedSites > 0) {
        lines.push(`  ${plan.unchangedSites} existing call site${plan.unchangedSites === 1 ? '' : 's'} require no edit because the new parameter has a default.`);
    }
    if (plan.scopeWarning) {
        lines.push(`  Note: ${plan.scopeWarning.hint}`);
    }
    // An assignment replacing a method (including a test double) can be
    // counted as a separate definition. It need not appear in the call
    // list or the edits. The counts alone cannot identify its receiver.
    if (plan.operation === 'rename' && !plan.ambiguityCandidates && !plan.contract?.blocked && plan.unverifiedSites?.length &&
        plan.account?.nonCall?.definitions > plan.changeSummary?.definitions) {
        lines.push('  Note: Use find to check other definitions of this name for overrides and test doubles.');
    }
    if (plan.outsideIndexedSource) {
        lines.push(`  Source boundary: ${plan.outsideIndexedSource.action}`);
    }
    for (const rename of plan.fileRenames || []) {
        lines.push(`  Rename file: ${rename.from} -> ${rename.to}`);
    }
    // The edit list can exhaust the entire default budget. Show the
    // unresolved sites while their reason and owner context are visible.
    appendPlanCandidates(lines, plan.unverifiedSites);
    lines.push('');

    // Group by file
    const byFile = new Map();
    for (const change of plan.changes) {
        if (!byFile.has(change.file)) {
            byFile.set(change.file, []);
        }
        byFile.get(change.file).push(change);
    }

    lines.push('BY FILE:');
    for (const [file, changes] of byFile) {
        // A withheld rename may have no replacement. Parameter plans still
        // describe signature changes even when they require manual editing.
        const noun = plan.operation === 'rename' && changes.some(change => change.needsReview) ? 'item' : 'change';
        lines.push(`\n${file} (${changes.length} ${noun}${changes.length === 1 ? '' : 's'})`);
        for (const change of changes) {
            const kind = change.editKind ? ` [${change.editKind}]` : '';
            const review = change.needsReview ? ' [review required]' : '';
            lines.push(`  :${change.line}${kind}${review}`);
            lines.push(`    ${change.expression}`);
            lines.push(`    → ${change.suggestion}`);
        }
    }

    const contractItems = (plan.reviewItems || []).filter(item => item.contractDependency);
    const templateItems = (plan.reviewItems || []).filter(item => item.templateDependency);
    const bindingItems = (plan.reviewItems || []).filter(item => item.testBinding);
    const textItems = (plan.reviewItems || []).filter(item =>
        !item.contractDependency && !item.templateDependency && !item.testBinding);
    if (plan.contract?.blocked || contractItems.length > 0) {
        const generatedName = (plan.contract?.external || []).some(entry =>
            entry.certainty === 'definite' && entry.reason === 'macro-generated-name');
        const heading = plan.contract?.blocked
            ? (generatedName
                ? 'CONTRACT: rename blocked, a macro invocation generates the name; no edits are proposed'
                : 'CONTRACT: rename blocked, the member fills a slot of a contract outside the project; no edits are proposed')
            : 'CONTRACT REVIEW — the member takes part in a contract this plan cannot complete by editing project declarations';
        lines.push(`\n${heading}:`);
        lines.push(...groupedReviewLines(contractItems));
    }
    if (templateItems.length > 0) {
        lines.push(`\nMACRO TEMPLATE SITES (${templateItems.length}) — tokens that bind at each macro expansion; review before renaming:`);
        lines.push(...groupedReviewLines(templateItems));
    }
    if (bindingItems.length > 0) {
        lines.push(`\nTEST FUNCTIONS BOUND BY NAME (${bindingItems.length}) — review before renaming:`);
        lines.push(...groupedReviewLines(bindingItems));
    }
    if (textItems.length > 0) {
        lines.push(`\nREVIEW ITEMS (${textItems.length}) — source text dependencies are never rewritten automatically:`);
        lines.push(...groupedReviewLines(textItems));
    }

    lines.push(...callableReferenceLines(plan.callableReferences, options));
    const planAccountLines = formatAccountLines(plan.account);
    if (planAccountLines.length > 0) {
        lines.push('');
        lines.push(...planAccountLines);
    }

    return lines.join('\n');
}

/**
 * Format plan command output - JSON
 */
function formatPlanJson(plan) {
    if (!plan) {
        return JSON.stringify({ found: false, error: 'Function not found' }, null, 2);
    }
    if (!plan.found) {
        return JSON.stringify({
            found: false,
            error: plan.error || `Function "${plan.function}" not found.`,
            ...(plan.currentParams && { currentParams: plan.currentParams })
        }, null, 2);
    }
    if (plan.error) {
        return JSON.stringify({
            found: true,
            error: plan.error,
            ...(plan.currentParams && { currentParams: plan.currentParams })
        }, null, 2);
    }

    // Standard {meta, data} envelope (fix #230 — plan was one of three
    // commands still emitting a bare result object).
    return JSON.stringify({
        meta: {
            complete: (plan.unverifiedCount || 0) === 0 &&
                (plan.changeSummary?.reviewRequired || 0) === 0,
            unverified: plan.unverifiedCount || 0,
            ...(plan.account && { account: plan.account }),
            ...(plan.warnings?.length > 0 && { warnings: plan.warnings }),
        },
        data: {
            found: true,
            function: plan.function,
            file: plan.file,
            startLine: plan.startLine,
            operation: plan.operation,
            before: { signature: plan.before.signature },
            after: { signature: plan.after.signature },
            totalChanges: plan.totalChanges,
            totalReviewItems: plan.totalReviewItems || 0,
            filesAffected: plan.filesAffected,
            ...(plan.changeSummary && { changeSummary: plan.changeSummary }),
            ...(plan.outsideIndexedSource && {
                outsideIndexedSource: plan.outsideIndexedSource,
            }),
            ...(plan.unchangedSites > 0 && { unchangedSites: plan.unchangedSites }),
            ...(plan.fileRenames?.length > 0 && { fileRenames: plan.fileRenames }),
            changes: plan.changes.map(c => ({
                file: c.file,
                line: c.line,
                expression: c.expression,
                suggestion: c.suggestion,
                ...(c.newExpression && { newExpression: c.newExpression }),
                ...(c.editKind && { editKind: c.editKind }),
                ...(c.isDefinition && { isDefinition: true }),
                ...(c.isImport && { isImport: true }),
                ...(c.isExport && { isExport: true }),
                ...(c.needsReview && { needsReview: true }),
                ...(c.reviewReason && { reviewReason: c.reviewReason }),
                ...(c.textDependency && { textDependency: true }),
            })),
            reviewItems: (plan.reviewItems || []).map(item => ({
                file: item.file,
                line: item.line,
                expression: item.expression,
                suggestion: item.suggestion,
                editKind: item.editKind,
                needsReview: true,
                ...(item.contractDependency
                    ? { contractDependency: true, reviewReason: item.reviewReason }
                    : item.templateDependency
                        ? { templateDependency: true, reviewReason: item.reviewReason }
                        : { textDependency: true }),
            })),
            ...(plan.contract && { contract: plan.contract }),
            // v4 tiered contract passthrough
            ...(plan.callableReferences && { callableReferences: plan.callableReferences }),
            unverifiedCount: plan.unverifiedCount,
            unverifiedSites: plan.unverifiedSites,
            ...(plan.ambiguityCandidates && { ambiguityCandidates: plan.ambiguityCandidates }),
        },
    }, null, 2);
}

/**
 * Render the per-site pattern flags as a compact suffix.
 * Returns "" when no flags are set, or " [loop, try, callback, test, awaited]"
 * with only the active flags.
 */
function _formatPatternFlags(p) {
    if (!p) return '';
    const flags = [];
    if (p.inLoop) flags.push('loop');
    if (p.inTry) flags.push('try');
    if (p.inCallback) flags.push('callback');
    if (p.inTestCase) flags.push('test');
    if (p.awaited) flags.push('awaited');
    return flags.length ? `  [${flags.join(', ')}]` : '';
}

/**
 * Format verify command output - text
 * Shows call site validation results
 */
function formatVerify(result, options = {}) {
    if (!result) {
        return 'Function not found.';
    }
    if (!result.found) {
        return `Function "${result.function}" not found.`;
    }

    const lines = [];

    // Header
    lines.push(`Verification: ${result.function}`);
    lines.push('═'.repeat(60));
    lines.push(`${result.file}:${result.startLine}`);
    lines.push(result.signature);
    if (result.changedSince) {
        lines.push(`Changed since ${result.changedSince.base}: was ${result.changedSince.signature}; ` +
            `${result.changedSince.callSites} call site(s) of the old declaration checked against the new one`);
    }
    for (const warning of result.warnings || []) {
        lines.push(`Note: ${warning.message}`);
    }
    lines.push('');

    // Expected args (max null = unbounded rest param)
    const { min, max } = result.expectedArgs;
    const expectedStr = max == null ? `${min}+` : (min === max ? `${min}` : `${min}-${max}`);
    lines.push(`Expected arguments: ${expectedStr}`);
    lines.push('');

    // Summary
    // A partial check is never a clean pass. Agents often consume the headline
    // and omit the counters, so any uncertain site must remain visible there.
    const incomplete = result.account?.contract?.textComplete === false;
    let status;
    if (result.mismatches > 0) {
        status = `✗ ${result.mismatches} mismatch${result.mismatches === 1 ? '' : 'es'}` +
            (result.uncertain > 0 ? `; ${result.uncertain} uncertain` : '');
    } else if (result.totalCalls === 0) {
        status = incomplete ? '⚠ No calls found in analyzed source (incomplete coverage)' : 'ℹ No calls found';
    } else if (result.valid === 0 && result.uncertain > 0) {
        status = '⚠ All calls uncertain (no resolved sites)';
    } else if (result.uncertain > 0) {
        status = `⚠ Partial verification: ${result.valid} valid, ${result.uncertain} uncertain`;
    } else if (result.unverifiedCount > 0) {
        status = `⚠ ${result.valid} confirmed call${result.valid === 1 ? '' : 's'} valid; ` +
            `${result.unverifiedCount} unverified site${result.unverifiedCount === 1 ? '' : 's'} not arg-checked`;
    } else if (incomplete) {
        status = '⚠ All observed calls valid (incomplete coverage)';
    } else {
        status = '✓ All calls valid';
    }
    lines.push(`STATUS: ${status}`);
    lines.push(`  Total calls: ${result.totalCalls}`);
    if (result.callableReferences?.length) {
        lines.push(`  Callable references: ${result.callableReferences.length} (no invocation arguments at these sites)`);
    }
    lines.push(`  Valid: ${result.valid}`);
    lines.push(`  Mismatches: ${result.mismatches}`);
    lines.push(`  Uncertain: ${result.uncertain}`);
    if (result.unverifiedCount > 0) {
        lines.push(`  Unverified (not arg-checked): ${result.unverifiedCount}`);
    }
    if (result.scopeWarning) {
        lines.push(`  Note: ${result.scopeWarning.hint}`);
    }

    // Feature A/B: show aggregate patterns counts when any are present.
    const p = result.patterns;
    if (p) {
        const parts = [];
        if (p.inLoop > 0) parts.push(`${p.inLoop} in loop`);
        if (p.inTry > 0) parts.push(`${p.inTry} in try`);
        if (p.inCallback > 0) parts.push(`${p.inCallback} in callback`);
        if (p.inTestCase > 0) parts.push(`${p.inTestCase} in test`);
        if (p.awaitedCalls > 0) parts.push(`${p.awaitedCalls} awaited`);
        if (parts.length > 0) {
            lines.push(`  Patterns: ${parts.join(', ')}`);
        }
    }

    // Show mismatches
    if (result.mismatchDetails.length > 0) {
        lines.push('');
        lines.push('MISMATCHES:');
        for (const m of result.mismatchDetails) {
            const flags = _formatPatternFlags(m.patterns);
            lines.push(`  ${m.file}:${m.line}${flags}`);
            lines.push(`    ${m.expression}`);
            // fix #281: keyword-binding problems carry their own sentence —
            // the raw count fits, so "Expected N, got N" would be misleading.
            if (m.problem) {
                lines.push(`    ${m.problem}: [${m.args?.join(', ') || ''}]`);
            } else {
                lines.push(`    Expected ${m.expected}, got ${m.actual}: [${m.args?.join(', ') || ''}]`);
            }
        }
    }

    // Show uncertain
    if (result.uncertainDetails.length > 0) {
        lines.push('');
        lines.push('UNCERTAIN (manual check needed):');
        for (const u of result.uncertainDetails) {
            const flags = _formatPatternFlags(u.patterns);
            lines.push(`  ${u.file}:${u.line}${flags}`);
            lines.push(`    ${u.expression}`);
            lines.push(`    Reason: ${u.reason}`);
        }
    }

    // v4 tiered contract: unverified band (distinct from UNCERTAIN above,
    // which is arg-parse uncertainty among CONFIRMED sites).
    lines.push(..._unverifiedBandLines(result.unverifiedSites));
    const accountLines = formatAccountLines(result.account);
    if (accountLines.length > 0) {
        lines.push('');
        lines.push(...accountLines);
    }

    return lines.join('\n');
}

/**
 * Format verify command output - JSON
 */
function formatVerifyJson(result) {
    if (!result) {
        return JSON.stringify({ found: false, error: 'Function not found' }, null, 2);
    }
    if (!result.found) {
        return JSON.stringify({ found: false, error: `Function "${result.function}" not found.` }, null, 2);
    }

    // Standard {meta, data} envelope (fix #230 — verify was one of three
    // commands still emitting a bare result object). Completeness signals
    // and the account live in meta, like context/impact/about.
    return JSON.stringify({
        meta: {
            complete: result.uncertain === 0 && (result.unverifiedCount || 0) === 0,
            uncertain: result.uncertain,
            unverified: result.unverifiedCount || 0,
            ...(result.account && { account: result.account }),
            ...(result.warnings?.length > 0 && { warnings: result.warnings }),
        },
        data: {
            found: true,
            function: result.function,
            file: result.file,
            startLine: result.startLine,
            signature: result.signature,
            expectedArgs: result.expectedArgs,
            totalCalls: result.totalCalls,
            ...(result.callableReferences?.length && { callableReferences: result.callableReferences }),
            valid: result.valid,
            mismatches: result.mismatches,
            uncertain: result.uncertain,
            // Feature A/B: surface aggregate patterns and per-site flags.
            patterns: result.patterns,
            mismatchDetails: result.mismatchDetails.map(m => ({
                file: m.file,
                line: m.line,
                expression: m.expression,
                expected: m.expected,
                actual: m.actual,
                ...(m.problem && { problem: m.problem }),
                args: m.args || [],
                patterns: m.patterns,
            })),
            uncertainDetails: result.uncertainDetails.map(u => ({
                ...(u.omittedParameters && { omittedParameters: u.omittedParameters }),
                ...(u.guardedParameters && { guardedParameters: u.guardedParameters }),
                ...(u.unusedParameters && { unusedParameters: u.unusedParameters }),
                file: u.file,
                line: u.line,
                expression: u.expression,
                reason: u.reason,
                patterns: u.patterns,
            })),
            // v4 tiered contract passthrough
            unverifiedCount: result.unverifiedCount,
            unverifiedSites: result.unverifiedSites,
        },
    }, null, 2);
}

/**
 * Format stack trace command output - text
 * Shows code context for each stack frame
 */
function formatStackTrace(result) {
    if (!result || (!result.frameCount && !result.skippedFrames)) {
        return 'No stack frames found in input.';
    }

    const lines = [];
    lines.push(`Stack trace: ${result.frameCount} frame${result.frameCount === 1 ? '' : 's'}`);
    lines.push('═'.repeat(60));
    const stAdvisory = advisoryLine(result.advisory);
    if (stAdvisory) lines.push(stAdvisory);
    if (result.skippedFrames > 0) {
        lines.push(`(${result.skippedFrames} runtime frame(s) outside the indexed project or without a resolvable project file — skipped)`);
    }

    for (let i = 0; i < result.frames.length; i++) {
        const frame = result.frames[i];
        const location = frame.column == null ? String(frame.line) : `${frame.line}:${frame.column}`;
        lines.push('');
        lines.push(`Frame ${i}: ${frame.function || '(anonymous)'}`);
        lines.push('─'.repeat(40));

        if (frame.error) {
            lines.push(`  ${frame.resolvedFile || frame.file}:${location} (${frame.error})`);
        } else if (frame.found) {
            lines.push(`  ${frame.resolvedFile}:${location}`);
            if (frame.sourceLineCount != null) {
                lines.push(`  ⚠ line ${frame.line} is beyond the current file (${frame.sourceLineCount} lines)`);
            }

            // Show code context
            if (frame.context) {
                lines.push('');
                for (const ctx of frame.context) {
                    const marker = ctx.isCurrent ? '→ ' : '  ';
                    const lineNum = ctx.line.toString().padStart(4);
                    lines.push(`  ${marker}${lineNum} │ ${ctx.code}`);
                }
            }

            if (frame.functionMatches > 1) {
                lines.push(`  ${frame.functionMatches} matching functions at this location`);
            }
            // Show function info if available
            if (frame.functionInfo) {
                lines.push('');
                lines.push(`  In: ${frame.functionInfo.name}(${frame.functionInfo.params || ''})`);
                lines.push(`  Range: ${frame.functionInfo.startLine}-${frame.functionInfo.endLine}`);
                if (frame.functionInfo.inferred) {
                    const trace = frame.functionInfo.traceName;
                    lines.push(`  Inferred from source${trace ? ' (trace reports ' + trace + ')' : ''}`);
                }
                // The engine computed this and both surfaces dropped it —
                // an out-of-range line got an unqualified attribution
                // (fix #251).
                if (frame.functionInfo.lineMismatch) {
                    lines.push(`  ⚠ line ${frame.line} is outside this range — nearest same-name definition shown`);
                }
            }
        } else if (frame.candidates?.length) {
            lines.push(`  ${frame.file}:${location} (${frame.candidateCount} matching files)`);
            for (const candidate of frame.candidates) lines.push(`    ${candidate}:${location}`);
            const more = frame.candidateCount - frame.candidates.length;
            if (more > 0) lines.push(`    (+${more} more)`);
            lines.push('  Supply a longer path to select a file.');
        } else {
            lines.push(`  ${frame.file}:${location} (file not found in project)`);
            lines.push(`  Raw: ${frame.raw}`);
        }
    }

    return lines.join('\n');
}

/**
 * Format stack trace command output - JSON
 */
function formatStackTraceJson(result) {
    if (!result || result.frameCount === 0) {
        return JSON.stringify({
            frameCount: 0,
            frames: [],
            ...(result && result.advisory && { advisory: result.advisory }),
            ...(result?.skippedFrames > 0 && { skippedFrames: result.skippedFrames }),
        }, null, 2);
    }

    return JSON.stringify({
        frameCount: result.frameCount,
        // The v4 two-tier surface: advisory commands self-label in JSON too
        // (fix #251 — the result carried this and the text rendered it, but
        // the JSON rebuild dropped it in every language cell).
        ...(result.advisory && { advisory: result.advisory }),
        ...(result.skippedFrames > 0 && { skippedFrames: result.skippedFrames }),
        frames: result.frames.map(f => ({
            function: f.function || null,
            file: f.file,
            line: f.line,
            ...(f.column != null && { column: f.column }),
            ...(f.error && { error: f.error }),
            ...(f.sourceLineCount != null && { sourceLineCount: f.sourceLineCount }),
            ...(f.verifiedFunction && { verifiedFunction: true }),
            ...(f.functionMatches && { functionMatches: f.functionMatches }),
            found: !!f.found,
            ...(f.candidates && { candidateCount: f.candidateCount, candidates: f.candidates }),
            ...(f.confidence !== undefined && { confidence: f.confidence }),
            ...(f.resolvedFile && { resolvedFile: f.resolvedFile }),
            ...(f.context && { context: f.context.map(c => ({
                line: c.line,
                code: c.code,
                isCurrent: !!c.isCurrent
            })) }),
            ...(f.functionInfo && { functionInfo: {
                name: f.functionInfo.name,
                params: f.functionInfo.params || null,
                startLine: f.functionInfo.startLine,
                endLine: f.functionInfo.endLine,
                ...(f.functionInfo.lineMismatch && { lineMismatch: true }),
                ...(f.functionInfo.inferred && { inferred: true }),
                ...(f.functionInfo.traceName && { traceName: f.functionInfo.traceName }),
            } }),
            ...(f.raw && { raw: f.raw })
        }))
    }, null, 2);
}

/**
 * Format audit-async command output - text.
 * Lists likely missing-await call sites grouped by file.
 */
function formatAuditAsync(result) {
    if (!result) return 'No async audit data.';
    const issues = Array.isArray(result.issues) ? result.issues : [];
    const skippedLines = [];
    if (result.skippedUnknown > 0) {
        skippedLines.push(`${result.skippedUnknown} unawaited call(s) to async functions whose call result is not known (unrecognized decorator or disagreeing same-name definitions) were not audited.`);
    }
    if (result.skippedFutures > 0) {
        skippedLines.push(`${result.skippedFutures} unpolled Rust future(s) not known to be lazy (a type implementing Future can be a handle to started work; a non-builtin attribute can rewrite an async fn) were not audited.`);
    }
    const skipped = skippedLines.length > 0 ? skippedLines.join('\n') : null;
    if (issues.length === 0) {
        return skipped
            ? `Async audit: no missing-await issues found.\n${skipped}`
            : 'Async audit: no missing-await issues found.';
    }
    const lines = [];
    lines.push(`Async audit: ${result.totalIssues} likely missing-await call site(s) across ${result.filesAffected} file(s)`);
    lines.push('═'.repeat(60));

    // Group by file (issues are already sorted by file then line).
    const byFile = new Map();
    for (const issue of issues) {
        if (!byFile.has(issue.file)) byFile.set(issue.file, []);
        byFile.get(issue.file).push(issue);
    }
    for (const [file, fileIssues] of byFile) {
        lines.push('');
        lines.push(`${file} (${fileIssues.length})`);
        for (const issue of fileIssues) {
            const caller = issue.callerName ? ` [${issue.callerName}]` : '';
            const detail = issue.reason === 'future-discarded'
                ? `${issue.calleeName}() — future created and never polled (discarded)`
                : issue.reason === 'future-dropped'
                    ? `${issue.calleeName}() — future dropped by ${issue.dropAssignment ? '`_ =`' : '`let _ =`'} without being polled`
                : issue.reason === 'stored-future-discarded'
                    ? `${issue.variable} discarded before polling the future from ${issue.calleeName}() at line ${issue.originLine}`
                : issue.reason === 'future-unused'
                    ? `${issue.calleeName}() — future bound to ${issue.variable} and never used`
                : issue.reason === 'stored-future-used-as-value'
                    ? `${issue.variable} used as its Output; future from ${issue.calleeName}() at line ${issue.originLine} is not awaited`
                : issue.reason === 'stored-promise-used-as-value'
                ? `${issue.variable} used as a resolved value; promise from ${issue.calleeName}() at line ${issue.originLine}`
                : issue.reason === 'stored-coroutine-used-as-value'
                    ? `${issue.variable} used as a resolved value; coroutine from ${issue.calleeName}() at line ${issue.originLine} is not awaited`
                : issue.reason === 'async-result-used-as-value'
                    ? `${issue.calleeName}() — result used as a resolved value, not awaited`
                : issue.reason === 'async-iterator-discarded'
                    ? `${issue.calleeName}() — async iterator created and never iterated`
                    : issue.reason === 'async-context-manager-discarded'
                        ? `${issue.calleeName}() — async context manager created and never entered`
                        : `${issue.calleeName}() — async, not awaited`;
            lines.push(`  :${issue.line}${caller}  ${detail}`);
        }
    }
    if (skipped) {
        lines.push('');
        lines.push(skipped);
    }
    return lines.join('\n');
}

/**
 * Format audit-async command output - JSON.
 */
function formatAuditAsyncJson(result) {
    if (!result) return JSON.stringify({ issues: [] }, null, 2);
    return JSON.stringify({
        totalIssues: result.totalIssues || 0,
        filesAffected: result.filesAffected || 0,
        issues: (result.issues || []).map(i => ({
            file: i.file,
            line: i.line,
            callerName: i.callerName,
            calleeName: i.calleeName,
            ...(i.reason && { reason: i.reason }),
            ...(i.reason && i.reason.startsWith('stored-') && { variable: i.variable, originLine: i.originLine }),
            ...(i.reason === 'future-unused' && { variable: i.variable }),
            ...(i.reason === 'future-dropped' && i.dropAssignment && { dropAssignment: true }),
        })),
        ...(result.skippedUnknown > 0 && { skippedUnknown: result.skippedUnknown }),
        ...(result.skippedFutures > 0 && { skippedFutures: result.skippedFutures }),
    }, null, 2);
}

module.exports = {
    formatPlan,
    formatPlanJson,
    formatVerify,
    formatVerifyJson,
    formatStackTrace,
    formatStackTraceJson,
    formatAuditAsync,
    formatAuditAsyncJson,
};
