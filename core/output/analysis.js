/**
 * core/output/analysis.js - Understanding/analysis formatters
 */
const fs = require('fs');
const path = require('path');
const { langTraits } = require('../../languages');
const { dynamicImportsNote, formatScopePath, formatGitLine, unverifiedReasonLabel, referenceEdgeSuffix } = require('./shared');
const { formatSymbolHandle } = require('../shared');
const { paramFact } = require('../registry');
const { provenanceReplacer } = require('./provenance');
const { matchLabelCounts, reasonList } = require('../source-universe');
const { uncertaintyClassOf, partitionUnverified, runtimeFamilyKey } = require('../review-items');
const { reasonSummaryLine } = require('../evidence-bands');

/**
 * One short sentence (~80 chars) of a docstring, suitable for inline display
 * in caller/callee listings.
 */
function calleeDocstringSnippet(text) {
    if (!text) return null;
    const trimmed = text.trim();
    const m = trimmed.match(/^(.+?[.!?])(?:\s|$)/);
    let s = m ? m[1] : trimmed;
    if (s.length > 80) s = s.slice(0, 77) + '...';
    return s;
}

/**
 * Reachability display policy for a section: per-line [unreachable] markers
 * ONLY when reachability is mixed (they distinguish which); when ALL items are
 * unreachable a single aggregate note carries the information without
 * repeating a marker on every line. Suppressed entirely when the project has
 * no detected entry points (hasEntrypoints === false) — "unreachable" would
 * be meaningless for library code.
 *
 * @returns {{ perLine: boolean, note: string|null }}
 */
function reachabilityDisplay(items, hasEntrypoints, label) {
    if (hasEntrypoints === false || !items || items.length === 0) return { perLine: false, note: null };
    const unreachable = items.filter(c => c.reachable === false).length;
    if (unreachable === 0) return { perLine: false, note: null };
    if (unreachable === items.length) {
        return { perLine: false, note: `  Note: all ${unreachable} ${label}${unreachable === 1 ? '' : 's'} unreachable from any entry point` };
    }
    return { perLine: true, note: `  Note: ${unreachable} of ${items.length} ${label}s unreachable from any entry point` };
}

// Display order for resolution labels in evidence aggregates (most → least confident)
const RESOLUTION_ORDER = ['exact-binding', 'same-class', 'receiver-hint', 'scope-match', 'single-owner', 'name-only', 'uncertain'];

/**
 * One aggregate evidence line per tier section, replacing per-edge confidence
 * decimals: uniform → "evidence: scope-match (all)"; mixed → counts in
 * RESOLUTION_ORDER. Returns null when no items carry a resolution.
 */
function formatEvidenceLine(items) {
    if (!items || items.length === 0) return null;
    const counts = new Map();
    for (const it of items) {
        const rule = it.provenance?.rule || it.resolution;
        if (!rule) continue;
        counts.set(rule, (counts.get(rule) || 0) + 1);
    }
    if (counts.size === 0) return null;
    if (counts.size === 1) {
        return `  evidence: ${counts.keys().next().value} (all)`;
    }
    const parts = [];
    for (const r of RESOLUTION_ORDER) {
        if (counts.has(r)) parts.push(`${counts.get(r)} ${r}`);
    }
    for (const [r, n] of counts) {
        if (!RESOLUTION_ORDER.includes(r)) parts.push(`${n} ${r}`);
    }
    return `  evidence: ${parts.join(', ')}`;
}

/** Classify a caller entry as test or prod by its path. */
function isTestEntry(entry) {
    const { isTestPath } = require('../shared');
    return isTestPath(entry.relativePath || entry.file || '');
}

function formatAmbiguityCandidates(lines, ambiguity, limit) {
    if (!ambiguity?.items?.length) return;
    const owners = ambiguity.dispatchOwners
        ? `; ${ambiguity.dispatchOwners} dispatch owner${ambiguity.dispatchOwners === 1 ? '' : 's'}` : '';
    const heading = ambiguity.selectedIsDispatchOwner === false
        ? 'selected target and competing method definitions' : 'competing definitions';
    lines.push(`  ${heading} (${ambiguity.totalDefinitions}${owners}):`);
    const shown = limit ? ambiguity.items.slice(0, limit) : ambiguity.items;
    for (const candidate of shown) {
        const owner = candidate.owner
            ? ` on ${candidate.owner}${candidate.memberAssignment ? ' (member assignment)' : ''}` : '';
        const selected = candidate.selected ? ' [selected target]' : '';
        lines.push(`    - ${candidate.handle} — ${candidate.type}${owner}${selected}`);
    }
    if (ambiguity.totalDefinitions > shown.length) {
        lines.push(`    (+${ambiguity.totalDefinitions - shown.length} more — ` +
            `use find ${ambiguity.name})`);
    }
}

/**
 * The account lines that hold for every symbol of the repository: paths
 * nothing could be read from, so no name can be cleared against them. One
 * line, with the reasons; the paths are listed in `repo` health.
 */
function formatSharedAccountLines(account) {
    const opaque = account && account.opaque;
    if (!opaque || opaque.count === 0) return [];
    const sample = (opaque.sample || []).map(entry => `${entry.path} (${entry.reason})`);
    const more = opaque.count - sample.length;
    return [`WARNING: ${opaque.count} path${opaque.count === 1 ? '' : 's'} could not be searched ` +
        `(${reasonList(opaque.reasons)}), so no name is cleared against ${opaque.count === 1 ? 'it' : 'them'}: ` +
        `${sample.join(', ')}${more > 0 ? `, +${more} more` : ''}. See repo --sections=health.`];
}

/**
 * Render the conservation contract lines: ACCOUNT and CONTRACT (always),
 * WARNING (what weakens the claim for THIS symbol), FILTERED (display-filter
 * hides). Returns [] when no account is present (e.g. class-type context).
 *
 * CONTRACT is a state, not a sentence. What the states never mean is the
 * same for every answer and is stated where it is read once (the tool
 * description, the usage guide, `repo` health): a complete text partition
 * is not semantic completeness, and a zero is not deletion proof.
 *   text-complete                      every literal-name line of project
 *                                      source was classified;
 *   text-complete, zero observed       ... and none is a use;
 *   text-complete over indexed source  ... except lines in source UCN reads
 *                                      but does not analyze, listed below;
 *   degraded                           some line or path could not be
 *                                      classified at all; see WARNING.
 *
 * `shared: false` leaves out the lines that hold for every symbol of the
 * repository (paths nothing could be read from): a caller that prints many
 * accounts prints those once, through formatSharedAccountLines.
 */
function formatAccountLines(account, { shared = true } = {}) {
    if (!account) return [];
    const lines = [];
    const nc = account.nonCall || { imports: 0, definitions: 0, references: 0, unclassifiedText: 0, total: 0 };
    let line = `ACCOUNT: "${account.symbol}" occurs on ${account.groundTotal} line${account.groundTotal === 1 ? '' : 's'}` +
        ` in ${account.fileCount} file${account.fileCount === 1 ? '' : 's'}: ` +
        `${account.confirmed} confirmed, ${account.unverified} unverified, ` +
        `${nc.total} non-call (${nc.imports} import, ${nc.definitions} definition, ${nc.references} reference, ${nc.unclassifiedText} other-text), ` +
        `${account.excluded ? account.excluded.total : 0} other-target, ` +
        `${account.unsupported && account.unsupported.lines > 0 ? `${account.unsupported.lines} unanalyzed, ` : ''}` +
        `${account.unaccounted} unaccounted`;
    if (account.beyondText && account.beyondText.count > 0) {
        line += ` (+${account.beyondText.count} beyond-text caller${account.beyondText.count === 1 ? '' : 's'})`;
    }
    lines.push(line);
    const contract = account.contract || {};
    const unsupported = account.unsupported ||
        { fileCount: 0, lines: 0, files: [], languages: {}, reasons: {}, sites: [], sitesTruncated: false };
    const opaqueCount = account.opaque ? account.opaque.count : 0;
    const textComplete = contract.textComplete !== undefined
        ? contract.textComplete
        : Boolean(account.conserved) && !(account.unparsed && account.unparsed.fileCount > 0) &&
            unsupported.lines === 0 &&
            !(account.unreadableFiles && account.unreadableFiles.length > 0) &&
            opaqueCount === 0;
    // When the ONLY gap is occurrences in unanalyzed source, say exactly
    // that: the partition over indexed source is still conserved, and the
    // gap is enumerated below.
    const unanalyzedOnly = !textComplete && unsupported.lines > 0 &&
        Boolean(account.conserved) &&
        !(account.unparsed && account.unparsed.fileCount > 0) &&
        !(account.unreadableFiles && account.unreadableFiles.length > 0) &&
        opaqueCount === 0;
    if (unanalyzedOnly) {
        lines.push('CONTRACT: text-complete over indexed source; ' +
            `${unsupported.lines} line${unsupported.lines === 1 ? '' : 's'} in unanalyzed source (see WARNING)`);
    } else if (!textComplete) {
        lines.push('CONTRACT: degraded; see WARNING');
    } else if (contract.observedTextZero) {
        lines.push('CONTRACT: text-complete, zero observed; not deletion proof');
    } else {
        lines.push('CONTRACT: text-complete');
    }
    if (account.unparsed && account.unparsed.fileCount > 0) {
        lines.push(`WARNING: ${account.unparsed.fileCount} unparsed file${account.unparsed.fileCount === 1 ? '' : 's'} ` +
            `contain${account.unparsed.fileCount === 1 ? 's' : ''} "${account.symbol}" ` +
            `(${account.unparsed.lines} line${account.unparsed.lines === 1 ? '' : 's'}, NOT analyzed): ` +
            account.unparsed.files.join(', '));
    }
    if (account.recovered && account.recovered.lines > 0) {
        const rec = account.recovered;
        const shown = rec.sites.slice(0, 5).map(site => `${site.file}:${site.line}`);
        lines.push(`WARNING: ${rec.lines} line${rec.lines === 1 ? '' : 's'} with "${account.symbol}" in ` +
            `${rec.fileCount} file${rec.fileCount === 1 ? '' : 's'} sit${rec.lines === 1 ? 's' : ''} in syntax-error recovery ` +
            `regions (partially parsed; classification there may be wrong): ${shown.join(', ')}` +
            `${rec.lines > shown.length ? `, ... and ${rec.lines - shown.length} more` : ''}`);
    }
    if (unsupported.lines > 0) {
        const kinds = matchLabelCounts(unsupported);
        lines.push(`WARNING: ${unsupported.lines} line${unsupported.lines === 1 ? '' : 's'} in ` +
            `${unsupported.fileCount} unanalyzed file${unsupported.fileCount === 1 ? '' : 's'} ` +
            `contain${unsupported.lines === 1 ? 's' : ''} "${account.symbol}"` +
            `${kinds ? ` (${kinds})` : ''} — NOT analyzed; verify with grep/ripgrep:`);
        const shown = unsupported.sites.slice(0, 5);
        for (const site of shown) {
            lines.push(`  ${site.file}:${site.line}  ${site.text}`);
        }
        if (unsupported.lines > shown.length) {
            lines.push(`  ... and ${unsupported.lines - shown.length} more line${unsupported.lines - shown.length === 1 ? '' : 's'}`);
        }
    }
    if (account.unreadableFiles && account.unreadableFiles.length > 0) {
        lines.push(`WARNING: ${account.unreadableFiles.length} unreadable file(s) skipped: ${account.unreadableFiles.join(', ')}`);
    }
    if (shared) lines.push(...formatSharedAccountLines(account));
    if (account.filtered && account.filtered.total > 0) {
        const parts = [];
        const f = account.filtered.byFlag || {};
        if (f.exclude) parts.push(`${f.exclude} --exclude`);
        if (f.minConfidence) parts.push(`${f.minConfidence} --min-confidence`);
        if (f.unreachableOnly) parts.push(`${f.unreachableOnly} --unreachable-only`);
        lines.push(`FILTERED: ${account.filtered.total} hidden by flags (${parts.join(', ')})`);
    }
    return lines;
}

/**
 * Rows an unverified list prints: every one with `all`, `top` when it was
 * given, ten otherwise. The header always states the full count.
 */
function unverifiedRowCap(options) {
    if (options?.all) return Infinity;
    return Number.isInteger(options?.top) && options.top > 0 ? options.top : paramFact('top', 'unverifiedRows');
}

// A count is of matching spellings, including across different scopes.
// Only an agreed inspection handle can guide a whole group to one source.
function receiverLines(groups, options, allHint, total) {
    if (!groups?.length) return [];
    const shown = groups.slice(0, options?.all ? Infinity : Math.min(6, unverifiedRowCap(options)));
    const labels = shown.map(({ expression, count, inspect }) => {
        const label = !options?.all && expression.length > 60 ? expression.slice(0, 59) + '…' : expression;
        const hint = inspect ? ` → inspect ${formatScopePath(inspect)}` : '';
        return `${formatScopePath(label, true)} (${count})${hint}`;
    });
    if (shown.length < groups.length) labels.push(`+${groups.length - shown.length} more (${allHint})`);
    const title = total > 1 ? `  by receiver spelling across ${total} unverified sites` :
        '  by receiver spelling (binding unverified)';
    return [`${title}: ${labels.join(', ')}`];
}

/**
 * Single-node CALLEE ACCOUNT line (context/smart — the per-def callee
 * contract from #223). Matches the tree rollup's arithmetic phrasing.
 */
function formatCalleeAccountLine(acct) {
    if (!acct) return null;
    const references = acct.referenceSites > 0
        ? ` (${acct.referenceSites} callable reference${acct.referenceSites === 1 ? '' : 's'})` : '';
    let line = `CALLEE ACCOUNT: ${acct.totalSites} call site${acct.totalSites === 1 ? '' : 's'} = ` +
        `${acct.confirmed} confirmed${references} + ${acct.unverified} unverified + ` +
        `${acct.external.count} external/builtin + ${acct.excluded.total} excluded`;
    if (acct.filtered.count > 0) line += ` + ${acct.filtered.count} filtered`;
    if (!acct.conserved) line += ` — ${acct.unaccounted} UNACCOUNTED`;
    return line;
}

/**
 * Render unverified callee entries (aggregated name+reason from findCallees
 * collectAccount) as one-liners. Returns [] when the band is empty.
 */
function unverifiedCalleeLines(entries, compact) {
    if (!entries || entries.length === 0) return [];
    const lines = [];
    lines.push(`${compact ? '' : '\n'}CALLEES — UNVERIFIED (${entries.length}) — call or callable-reference syntax, receiver/binding unresolved:`);
    for (const u of entries) {
        const owners = u.ownerCount > 1 ? ` (${u.ownerCount} owners)` : '';
        const sites = u.sites && u.sites.length > 0 ? ` L${u.sites.join(',L')}` : '';
        lines.push(`  ${u.name} ×${u.callCount} — ${u.reason}${owners}${sites}`);
    }
    return lines;
}

/**
 * " (constructs X)" for a constructor body edge beside its class callee (fix
 * #421); " (build alternative of F:L)" for a Go declaration of the callee in
 * a file of another build constraint (fix #425).
 */
function constructsSuffix(callee) {
    if (callee?.initializerOf) return ` (constructs ${callee.initializerOf})`;
    return callee?.configurationAlternativeOf ? ` (build alternative of ${callee.configurationAlternativeOf})` : '';
}

/**
 * Constructions whose class edge is confirmed while the constructor body
 * they run is undecided (fix #421). Their sites are in the class edge's
 * account; these lines say which body is not proven.
 */
function initializerReviewLines(entries, compact) {
    if (!entries || entries.length === 0) return [];
    const lines = [`${compact ? '' : '\n'}CONSTRUCTOR BODIES — UNDECIDED (${entries.length}) — class dependency confirmed above; which constructor runs is not proven:`];
    for (const entry of entries) {
        const candidates = entry.candidates > 1 ? ` (${entry.candidates} candidates)` : '';
        const sites = entry.sites?.length ? ` L${entry.sites.join(',L')}` : '';
        const label = entry.name === entry.initializerOf ? entry.name : `${entry.initializerOf}.${entry.name}`;
        lines.push(`  ${label} ×${entry.callCount} — ${entry.reason}${candidates}${sites}`);
    }
    return lines;
}

/** "NON-CALL OCCURRENCES" summary line from the account. */
function formatNonCallLine(account, hintName, usagesHint) {
    if (!account || !account.nonCall || account.nonCall.total === 0) return null;
    const nc = account.nonCall;
    const hint = usagesHint || `ucn usages ${hintName}`;
    // Classification differs across the two surfaces by contract: these
    // counts are engine-adjudicated (a method reference that resolves to
    // this target is a confirmed caller, not a reference), while `usages`
    // classifies each line by syntax alone — the breakdowns can
    // legitimately differ.
    return `NON-CALL OCCURRENCES: ${nc.total} (${nc.imports} imports, ${nc.definitions} definitions, ` +
        `${nc.references} references, ${nc.unclassifiedText} other-text) — engine-adjudicated counts; ` +
        `syntax-classified line records: ${hint}`;
}

/** Format context (callers + callees) as JSON */
function formatContextJson(context) {
    const meta = context.meta || { complete: true, skipped: 0, dynamicImports: 0, uncertain: 0 };
    // Handle struct/interface types differently
    if (context.type && ['class', 'struct', 'interface', 'type'].includes(context.type)) {
        const callers = context.callers || [];
        const methods = context.methods || [];
        return JSON.stringify({
            meta,
            data: {
                type: context.type,
                name: context.name,
                file: context.file,
                startLine: context.startLine,
                endLine: context.endLine,
                methodCount: methods.length,
                usageCount: callers.length,
                methods: methods.map(m => ({
                    name: m.name,
                    file: m.file,
                    line: m.line,
                    params: m.params,
                    returnType: m.returnType,
                    receiver: m.receiver
                })),
                usages: callers.map(c => ({
                    file: c.relativePath || c.file,
                    line: c.line,
                    ...(Number.isInteger(c.column) && { column: c.column }),
                    expression: c.content,
                    callerName: c.callerName,
                    ...(c.calledAs && { calledAs: c.calledAs }),
                    ...(c.isFunctionReference && { functionReference: true }),
                    // Tier parity with the function-path callers list: class
                    // usages are the confirmed-tier answer for type symbols.
                    ...(c.confidence !== undefined && { confidence: c.confidence }),
                    ...(c.evidenceScore !== undefined && { evidenceScore: c.evidenceScore }),
                    ...(c.scoreKind && { scoreKind: c.scoreKind }),
                    ...(c.resolution && { resolution: c.resolution }),
                    ...(c.provenance && { provenance: c.provenance }),
                    ...(c.siteProvenance && { siteProvenance: c.siteProvenance }),
                    ...(c.macroExpansion && { macroExpansion: c.macroExpansion }),
                    ...(c.tier && { tier: c.tier })
                })),
                unverifiedCallers: (context.unverifiedCallers || []).map(c => ({
                    file: c.relativePath || c.file,
                    line: c.line,
                    ...(Number.isInteger(c.column) && { column: c.column }),
                    expression: c.content,
                    callerName: c.callerName ?? null,
                    ...(c.calledAs && { calledAs: c.calledAs }),
                    ...(c.isFunctionReference && { functionReference: true }),
                    tier: 'unverified',
                    ...(c.confidence !== undefined && { confidence: c.confidence }),
                    ...(c.evidenceScore !== undefined && { evidenceScore: c.evidenceScore }),
                    ...(c.scoreKind && { scoreKind: c.scoreKind }),
                    ...(c.resolution && { resolution: c.resolution }),
                    ...(c.provenance && { provenance: c.provenance }),
                    ...(c.siteProvenance && { siteProvenance: c.siteProvenance }),
                    ...(c.macroExpansion && { macroExpansion: c.macroExpansion }),
                    ...(c.reason && { reason: c.reason }),
                    ...(c.dispatchVia && { dispatchVia: c.dispatchVia }),
                    ...(c.dispatchCandidates != null && { dispatchCandidates: c.dispatchCandidates }),
                    ...(c.externalContract && { externalContract: true }),
                    uncertaintyClass: uncertaintyClassOf(c),
                    ...(c.dispatchFamily && { dispatchFamily: c.dispatchFamily }),
                })),
                ...(context.ambiguityCandidates && {
                    ambiguityCandidates: context.ambiguityCandidates,
                }),
                ...(context.warnings && { warnings: context.warnings })
            }
        }, provenanceReplacer);
    }

    // Standard function/method context
    const callers = context.callers || [];
    const unverifiedCallers = context.unverifiedCallers || [];
    const callees = context.callees || [];
    return JSON.stringify({
        meta,
        data: {
            function: context.function,
            file: context.file,
            callerCount: callers.length,
            unverifiedCount: unverifiedCallers.length,
            calleeCount: callees.length,
            callerHistogram: context.callerHistogram || null,
            calleeHistogram: context.calleeHistogram || null,
            callers: callers.map(c => ({
                file: c.relativePath || c.file,
                line: c.line,
                ...(Number.isInteger(c.column) && { column: c.column }),
                expression: c.content,  // FULL expression
                callerName: c.callerName,
                ...(c.calledAs && { calledAs: c.calledAs }),
                ...(c.isFunctionReference && { functionReference: true }),
                ...(c.confidence != null && { confidence: c.confidence, resolution: c.resolution }),
                ...(c.provenance && { provenance: c.provenance }),
                ...(c.siteProvenance && { siteProvenance: c.siteProvenance }),
                ...(c.macroExpansion && { macroExpansion: c.macroExpansion }),
                ...(c.evidenceScore != null && { evidenceScore: c.evidenceScore }),
                ...(c.scoreKind && { scoreKind: c.scoreKind }),
                ...(c.tier && { tier: c.tier }),
                ...(c.reachable !== undefined && { reachable: c.reachable }),
            })),
            unverifiedCallers: unverifiedCallers.map(c => ({
                file: c.relativePath || c.file,
                line: c.line,
                ...(Number.isInteger(c.column) && { column: c.column }),
                expression: c.content,  // FULL expression
                callerName: c.callerName ?? null,
                ...(c.calledAs && { calledAs: c.calledAs }),
                ...(c.isFunctionReference && { functionReference: true }),
                ...(c.confidence != null && { confidence: c.confidence, resolution: c.resolution }),
                ...(c.provenance && { provenance: c.provenance }),
                ...(c.siteProvenance && { siteProvenance: c.siteProvenance }),
                ...(c.macroExpansion && { macroExpansion: c.macroExpansion }),
                ...(c.evidenceScore != null && { evidenceScore: c.evidenceScore }),
                ...(c.scoreKind && { scoreKind: c.scoreKind }),
                tier: 'unverified',
                ...(c.reason && { reason: c.reason }),
                ...(c.dispatchVia && { dispatchVia: c.dispatchVia }),
                ...(c.dispatchCandidates != null && { dispatchCandidates: c.dispatchCandidates }),
                ...(c.externalContract && { externalContract: true }),
                uncertaintyClass: uncertaintyClassOf(c),
                ...(c.dispatchFamily && { dispatchFamily: c.dispatchFamily }),
            })),
            ...(context.ambiguityCandidates && {
                ambiguityCandidates: context.ambiguityCandidates,
            }),
            callees: callees.map(c => ({
                name: c.name,
                type: c.type,
                file: c.relativePath || c.file,
                line: c.startLine,
                params: c.params,  // FULL params
                weight: c.weight || 'normal',  // Dependency weight: core, setup, utility
                ...(c.confidence != null && { confidence: c.confidence, resolution: c.resolution }),
                ...(c.provenance && { provenance: c.provenance }),
                ...(c.siteProvenance && { siteProvenance: c.siteProvenance }),
                ...(c.macroExpansion && { macroExpansion: c.macroExpansion }),
                ...(c.evidenceScore != null && { evidenceScore: c.evidenceScore }),
                ...(c.scoreKind && { scoreKind: c.scoreKind }),
                ...(c.tier && { tier: c.tier }),
                ...(c.sites && { sites: c.sites }),
                ...(c.functionReference && { functionReference: true }),
                ...(c.referenceSites && { referenceSites: c.referenceSites, referenceUses: c.referenceUses }),
                ...(c.initializerOf && { initializerOf: c.initializerOf }),
                ...(c.configurationAlternativeOf && { configurationAlternativeOf: c.configurationAlternativeOf }),
                ...(c.reachable !== undefined && { reachable: c.reachable }),
            })),
            // v4 callee contract: visible unresolved-call entries (aggregated
            // name+reason), reconciled by meta.calleeAccount.
            unverifiedCallees: context.unverifiedCallees || [],
            ...(context.initializerReviews?.length && { initializerReviews: context.initializerReviews }),
            ...(context.warnings && { warnings: context.warnings })
        }
    }, provenanceReplacer);
}

/**
 * Format context command output.
 * Returns { text, expandable } where expandable is an array of items for expand.
 */
function formatContext(ctx, options = {}) {
    if (!ctx) return { text: 'Symbol not found.', expandable: [] };

    const expandHint = options.expandHint != null ? options.expandHint : 'Use ucn_expand with item number to see code for any item.';
    const allHint = options.allHint || 'use --all';

    const lines = [];
    const expandable = [];
    let itemNum = 1;

    // Handle struct/interface types
    if (ctx.type && ['class', 'struct', 'interface', 'type', 'enum', 'record', 'trait', 'namespace'].includes(ctx.type)) {
        lines.push(`Context for ${ctx.type} ${ctx.name}:`);
        lines.push('═'.repeat(60));

        if (ctx.warnings && ctx.warnings.length > 0) {
            for (const w of ctx.warnings) {
                lines.push(`  Note: ${w.message}`);
            }
        }

        const methods = ctx.methods || [];
        lines.push(`\nMETHODS (${methods.length}):`);
        for (const m of methods) {
            const receiver = m.receiver ? `(${m.receiver}) ` : '';
            const params = m.params || '...';
            const returnType = m.returnType ? `: ${m.returnType}` : '';
            lines.push(`  [${itemNum}] ${receiver}${m.name}(${params})${returnType}`);
            lines.push(`    ${m.file}:${m.line}`);
            expandable.push({
                num: itemNum++,
                type: 'method',
                name: m.name,
                file: null,
                relativePath: m.file,
                startLine: m.line,
                endLine: m.endLine || m.line
            });
        }

        const members = ctx.members || [];
        if (members.length > 0) {
            lines.push(`\nMEMBERS (${members.length}):`);
            for (const member of members) {
                lines.push(`  ${member.name} (${member.type})`);
                lines.push(`    ${member.file}:${member.line}`);
            }
        }

        const callers = ctx.callers || [];
        lines.push(...callableReferenceLines(ctx.callableReferences, ctx.meta));
        const typeCallerTotal = ctx.meta?.callerTotal ?? callers.length;
        const typeCallerLabel = typeCallerTotal > callers.length
            ? `${callers.length} shown of ${typeCallerTotal}` : `${callers.length}`;
        lines.push(`\nCALLERS — CONFIRMED (${typeCallerLabel}):`);
        for (const c of callers) {
            const callerName = c.callerName ? ` [${c.callerName}]` : '';
            lines.push(`  [${itemNum}] ${c.relativePath}:${c.line}${callerName}`);
            lines.push(`    ${c.content.trim()}`);
            expandable.push({
                num: itemNum++,
                type: 'caller',
                name: c.callerName || '(module level)',
                file: c.callerFile || c.file,
                relativePath: c.relativePath,
                line: c.line,
                startLine: c.callerStartLine || c.line,
                endLine: c.callerEndLine || c.line
            });
        }

        const typeUnverified = ctx.unverifiedCallers || [];
        if (typeUnverified.length > 0) {
            lines.push(`\nCALLERS — UNVERIFIED (${typeUnverified.length}) — call or callable-reference syntax, no binding/receiver evidence:`);
            lines.push(...receiverLines(ctx.unverifiedReceivers, ctx.meta, allHint));
            formatAmbiguityCandidates(lines, ctx.ambiguityCandidates);
            const typeReasons = reasonSummaryLine(typeUnverified, options.evidenceBands);
            if (typeReasons) lines.push(typeReasons);
            const cap = unverifiedRowCap(ctx.meta);
            let shown = 0;
            for (const u of typeUnverified) {
                if (shown >= cap) break;
                const callerName = u.callerName ? ` [${u.callerName}]` : '';
                const reason = u.reason ? ` (${unverifiedReasonLabel(u)})` : '';
                const expr = u.content ? `: ${u.content.trim().replace(/\s+/g, ' ').slice(0, 100)}` : '';
                lines.push(`  [${itemNum}] ${u.relativePath}:${u.line}${callerName}${expr}${reason}`);
                expandable.push({
                    num: itemNum++,
                    type: 'caller',
                    name: u.callerName || '(module level)',
                    file: u.callerFile || u.file,
                    relativePath: u.relativePath,
                    line: u.line,
                    startLine: u.callerStartLine || u.line,
                    endLine: u.callerEndLine || u.line
                });
                shown++;
            }
            if (typeUnverified.length > shown) {
                lines.push(`  (+${typeUnverified.length - shown} more unverified — ${allHint})`);
            }
        }

        const typeAccountLines = formatAccountLines(ctx.meta && ctx.meta.account);
        if (typeAccountLines.length > 0) {
            lines.push('');
            lines.push(...typeAccountLines);
        }

        if (expandable.length > 0) {
            lines.push(`\n${expandHint}`);
        }

        return { text: lines.join('\n'), expandable };
    }

    // Standard function/method context
    const compact = !!options.compact;
    const concise = compact && !ctx.meta?.all;
    if (compact) {
        lines.push(`Context: ${ctx.function}`);
    } else {
        lines.push(`Context for ${ctx.function}:`);
        lines.push('═'.repeat(60));
    }

    if (ctx.meta) {
        const notes = [];
        if (ctx.meta.dynamicImports) { const dn = dynamicImportsNote(ctx.meta.dynamicImports, ctx.meta); if (dn) notes.push(dn); }
        if (ctx.meta.confidenceFiltered) notes.push(`${ctx.meta.confidenceFiltered} edge(s) below evidence threshold hidden`);
        if (notes.length) {
            lines.push(`  Note: ${notes.join(', ')}`);
        }
    }

    if (ctx.warnings && ctx.warnings.length > 0) {
        for (const w of ctx.warnings) {
            lines.push(`  Note: ${w.message}`);
        }
    }

    // Reachability markers are suppressed when the project has no detected
    // entry points (library code) — "unreachable" would be meaningless noise.
    const hasEntrypoints = !ctx.meta || ctx.meta.hasEntrypoints !== false;

    const callers = ctx.callers || [];
    const prodCallers = callers.filter(c => !isTestEntry(c));
    const testCallers = callers.filter(c => isTestEntry(c));
    const callerTotal = ctx.meta?.callerTotal ?? callers.length;
    const tierHeader = callerTotal > callers.length
        ? `CALLERS — CONFIRMED (${callers.length} shown of ${callerTotal}):`
        : testCallers.length > 0
            ? `CALLERS — CONFIRMED (${callers.length}, ${prodCallers.length} prod + ${testCallers.length} test):`
            : `CALLERS — CONFIRMED (${callers.length}):`;
    lines.push(`${compact ? '' : '\n'}${tierHeader}`);
    const callerEvidence = options.showConfidence !== false ? formatEvidenceLine(callers) : null;
    if (callerEvidence) lines.push(callerEvidence);
    const callerReach = reachabilityDisplay(callers, hasEntrypoints, 'caller');
    const renderCaller = (c) => {
        const callerName = c.callerName ? ` [${c.callerName}]` : '';
        const unreachableMark = (callerReach.perLine && c.reachable === false) ? ' [unreachable]' : '';
        // The call target is produced by expanding a macro invocation on
        // this line; the line itself does not spell the name (fix #362).
        const viaMacro = c.macroExpansion ? ` [via macro ${c.macroExpansion.macro}]` : '';
        if (compact) {
            // One line per caller: "[N] file:line [callerName]: expression"
            const expr = c.content ? c.content.trim().replace(/\s+/g, ' ').slice(0, 100) : '';
            lines.push(`  [${itemNum}] ${c.relativePath}:${c.line}${callerName}${unreachableMark}${viaMacro}: ${expr}`);
        } else {
            lines.push(`  [${itemNum}] ${c.relativePath}:${c.line}${callerName}${unreachableMark}${viaMacro}`);
            lines.push(`    ${c.content.trim()}`);
        }
        expandable.push({
            num: itemNum++,
            type: 'caller',
            name: c.callerName || '(module level)',
            file: c.callerFile || c.file,
            relativePath: c.relativePath,
            line: c.line,
            startLine: c.callerStartLine || c.line,
            endLine: c.callerEndLine || c.line
        });
    };
    for (const c of prodCallers) renderCaller(c);
    if (testCallers.length > 0) {
        if (!compact) lines.push('  test callers:');
        for (const c of testCallers) renderCaller(c);
    }
    if (callerReach.note && !compact) lines.push(callerReach.note);
    lines.push(...callableReferenceLines(ctx.callableReferences, ctx.meta));

    // No hedge note here: under the tiered contract, instance-dispatch caller
    // candidates ARE analyzed — they render in the unverified band with
    // reasons, and the ACCOUNT line reconciles every text occurrence.

    // Runtime dispatch has a known boundary (trait/interface/supertype or a
    // capability guard), but the concrete implementation is selected at
    // runtime. Present repeated sites as one decision family with samples:
    // the raw sites remain in JSON/accounting and --all expands every one.
    // This separates unavoidable language semantics from ambiguity the agent
    // can investigate.
    const unverified = ctx.unverifiedCallers || [];
    const receiverGroups = ctx.unverifiedReceivers || [];
    // A summary across bands belongs inside the first unverified section.
    // The text budget can then keep the actual sites ahead of a long hint.
    const receiverSummary = receiverGroups.some(group => group.count > 1 || group.inspect) || ctx.meta?.all
        ? receiverLines(receiverGroups, ctx.meta, allHint, unverified.length) : [];
    // One classification for the text, the JSON and the review counts
    // (core/review-items.js).
    const {
        runtime: runtimeDispatch, compileTime: compileTimeDispatch, actionable: actionableUnverified,
    } = partitionUnverified(unverified);
    if (runtimeDispatch.length > 0) {
        const groups = new Map();
        for (const site of runtimeDispatch) {
            const key = runtimeFamilyKey(site);
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(site);
        }
        lines.push(`${compact ? '' : '\n'}CALLERS — RUNTIME DISPATCH ` +
            `(${runtimeDispatch.length} site${runtimeDispatch.length === 1 ? '' : 's'}, ` +
            `${groups.size} ${groups.size === 1 ? 'family' : 'families'}) — ` +
            'implementation selected at runtime:');
        lines.push(...receiverSummary);
        const showAll = !!ctx.meta?.all;
        let summarized = 0;
        for (const sites of groups.values()) {
            const first = sites[0];
            const implementation = first.dispatchCandidates > 1
                ? `; 1 of ${first.dispatchCandidates} implementations`
                : first.externalContract ? '; open external implementation set' : '';
            lines.push(`  via ${first.dispatchVia}: ${sites.length} ` +
                `site${sites.length === 1 ? '' : 's'}${implementation}`);
            const samples = showAll ? sites : sites.slice(0, 2);
            for (const u of samples) {
                const callerName = u.callerName ? ` [${u.callerName}]` : '';
                const expr = u.content
                    ? `: ${u.content.trim().replace(/\s+/g, ' ').slice(0, 100)}` : '';
                lines.push(`    [${itemNum}] ${u.relativePath}:${u.line}${callerName}${expr}`);
                expandable.push({
                    num: itemNum++,
                    type: 'caller',
                    name: u.callerName || '(module level)',
                    file: u.callerFile || u.file,
                    relativePath: u.relativePath,
                    line: u.line,
                    startLine: u.callerStartLine || u.line,
                    endLine: u.callerEndLine || u.line
                });
            }
            summarized += sites.length - samples.length;
        }
        if (summarized > 0) {
            lines.push(`  (+${summarized} more runtime-dispatch sites — ${allHint})`);
        }
    }

    // Template substitution, constraints, and dependent calls are selected by
    // the C++ compiler. Repeating every source site as generic actionable
    // ambiguity makes an agent inspect code it cannot settle statically. Keep
    // every raw site in JSON/accounting and group the text view by the exact
    // overload family that needs a compiler handoff.
    if (compileTimeDispatch.length > 0) {
        const groups = new Map();
        for (const site of compileTimeDispatch) {
            const key = `${site.dispatchFamily || 'template overload set'}\0` +
                `${site.dispatchCandidates ?? ''}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(site);
        }
        lines.push(`${compact ? '' : '\n'}CALLERS — COMPILE-TIME DISPATCH ` +
            `(${compileTimeDispatch.length} site${compileTimeDispatch.length === 1 ? '' : 's'}, ` +
            `${groups.size} ${groups.size === 1 ? 'family' : 'families'}) — ` +
            'exact overload depends on template substitution or constraints:');
        if (!runtimeDispatch.length) lines.push(...receiverSummary);
        const showAll = !!ctx.meta?.all;
        let summarized = 0;
        for (const sites of groups.values()) {
            const first = sites[0];
            const candidates = first.dispatchCandidates > 1
                ? `; ${first.dispatchCandidates} candidate overloads` : '';
            lines.push(`  ${first.dispatchFamily || 'template overload set'}: ` +
                `${sites.length} site${sites.length === 1 ? '' : 's'}${candidates}`);
            const samples = showAll ? sites : sites.slice(0, 2);
            for (const u of samples) {
                const callerName = u.callerName ? ` [${u.callerName}]` : '';
                const expr = u.content
                    ? `: ${u.content.trim().replace(/\s+/g, ' ').slice(0, 100)}` : '';
                lines.push(`    [${itemNum}] ${u.relativePath}:${u.line}${callerName}${expr}`);
                expandable.push({
                    num: itemNum++,
                    type: 'caller',
                    name: u.callerName || '(module level)',
                    file: u.callerFile || u.file,
                    relativePath: u.relativePath,
                    line: u.line,
                    startLine: u.callerStartLine || u.line,
                    endLine: u.callerEndLine || u.line
                });
            }
            summarized += sites.length - samples.length;
        }
        if (summarized > 0) {
            lines.push(`  (+${summarized} more compile-time-dispatch sites — ${allHint})`);
        }
    }

    // Actionable ambiguity: call syntax without enough identity evidence.
    // Always visible; ten one-liners unless --top or --all says otherwise.
    if (actionableUnverified.length > 0) {
        lines.push(`${compact ? '' : '\n'}CALLERS — UNVERIFIED (${actionableUnverified.length}) — call or callable-reference syntax, no binding/receiver evidence:`);
        if (!runtimeDispatch.length && !compileTimeDispatch.length) lines.push(...receiverSummary);
        formatAmbiguityCandidates(lines, ctx.ambiguityCandidates);
        const reasons = reasonSummaryLine(actionableUnverified, options.evidenceBands);
        if (reasons) lines.push(reasons);
        const cap = unverifiedRowCap(ctx.meta);
        let shown = 0;
        // A shared factory is already shown above. Keep every anchor and
        // reason, with the original call text available in the full view.
        const sharedFactory = concise && receiverGroups.length === 1 &&
            receiverGroups[0].count > 1 && receiverGroups[0].inspect;
        for (const u of actionableUnverified) {
            if (shown >= cap) break;
            const callerName = u.callerName ? ` [${u.callerName}]` : '';
            const reason = u.reason ? ` (${unverifiedReasonLabel(u)})` : '';
            const expr = u.content && !(sharedFactory && u.receiverExpression) ? `: ${u.content.trim().replace(/\s+/g, ' ').slice(0, 100)}` : '';
            lines.push(`  [${itemNum}] ${u.relativePath}:${u.line}${callerName}${expr}${reason}`);
            expandable.push({
                num: itemNum++,
                type: 'caller',
                name: u.callerName || '(module level)',
                file: u.callerFile || u.file,
                relativePath: u.relativePath,
                line: u.line,
                startLine: u.callerStartLine || u.line,
                endLine: u.callerEndLine || u.line
            });
            shown++;
        }
        if (actionableUnverified.length > shown) {
            lines.push(`  (+${actionableUnverified.length - shown} more unverified — ${allHint})`);
        }
    }

    const callees = ctx.callees || [];
    const calleeTotal = ctx.meta?.calleeTotal ?? callees.length;
    const calleeLabel = calleeTotal > callees.length
        ? `${callees.length} shown of ${calleeTotal}` : `${callees.length}`;
    lines.push(`${compact ? '' : '\n'}CALLEES (${calleeLabel}):`);
    const calleeEvidence = options.showConfidence !== false ? formatEvidenceLine(callees) : null;
    if (calleeEvidence) lines.push(calleeEvidence);
    const calleeReach = reachabilityDisplay(callees, hasEntrypoints, 'callee');
    for (const c of callees) {
        const handle = formatSymbolHandle(c) || c.relativePath;
        const weight = c.weight && c.weight !== 'normal' ? ` [${c.weight}]` : '';
        const returnSuffix = c.returnType ? ` → ${c.returnType}` : '';
        const sideEffects = (c.sideEffects && c.sideEffects.length) ? ` {${c.sideEffects.join(',')}}` : '';
        const unreachableMark = (calleeReach.perLine && c.reachable === false) ? ' [unreachable]' : '';
        if (compact) {
            const snip = !concise && c.docstring ? calleeDocstringSnippet(c.docstring) : '';
            const docPart = snip ? `: ${snip}` : '';
            lines.push(`  [${itemNum}] ${c.name}${returnSuffix}${sideEffects} - ${handle}${constructsSuffix(c)}${referenceEdgeSuffix(c, c.callCount)}${docPart}${unreachableMark}`);
        } else {
            lines.push(`  [${itemNum}] ${c.name}${weight}${returnSuffix}${sideEffects} - ${handle}${constructsSuffix(c)}${referenceEdgeSuffix(c, c.callCount)}${unreachableMark}`);
            if (c.docstring) {
                const snip = calleeDocstringSnippet(c.docstring);
                if (snip) lines.push(`    "${snip}"`);
            }
        }
        expandable.push({
            num: itemNum++,
            type: 'callee',
            name: c.name,
            file: c.file,
            relativePath: c.relativePath,
            startLine: c.startLine,
            endLine: c.endLine
        });
    }
    if (calleeReach.note && !compact) lines.push(calleeReach.note);

    // Unverified callee band (v4): aggregated name+reason entries — visible,
    // never silently dropped. Not expandable (no definition resolved).
    lines.push(...unverifiedCalleeLines(ctx.unverifiedCallees, compact));
    lines.push(...initializerReviewLines(ctx.initializerReviews, compact));

    // Conservation contract lines: non-call summary + ACCOUNT/WARNING/FILTERED
    const account = ctx.meta && ctx.meta.account;
    if (account) {
        // ACCOUNT already gives the same non-call breakdown.
        const nonCallLine = !concise && formatNonCallLine(account, ctx.function, options.usagesHint);
        if (nonCallLine) lines.push(`${compact ? '' : '\n'}${nonCallLine}`);
        const accountLines = formatAccountLines(account);
        if (accountLines.length > 0) {
            if (!compact && !nonCallLine) lines.push('');
            lines.push(...accountLines);
        }
    }
    const ctxCalleeAcct = formatCalleeAccountLine(ctx.meta && ctx.meta.calleeAccount);
    if (ctxCalleeAcct) lines.push(ctxCalleeAcct);

    if (expandable.length > 0) {
        lines.push(`\n${expandHint}`);
    }

    return { text: lines.join('\n'), expandable };
}

/** Format impact command output - text. Shows what would need updating if a function signature changes. */
/**
 * The value band's token account (fix #420): every name token of the
 * scanned lines is an access (confirmed, unverified, excluded by reason) or
 * a declaration token.
 */
function formatValueAccount(name, band) {
    const account = band.account;
    const reasons = Object.entries(band.excluded?.byReason || {})
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .slice(0, 4).map(([reason, count]) => `${reason} ${count}`).join(', ');
    return `VALUE ACCOUNT: "${name}" is ${account.tokens} name token(s) on ${account.lines} line(s) in ` +
        `${account.files} file(s): ${account.confirmed} confirmed, ${account.unverified} unverified, ` +
        `${account.excluded} excluded${reasons ? ` (${reasons})` : ''}, ${account.declarations} declaration` +
        `${account.textLines ? `; ${account.textLines} text-only line(s)` : ''}` +
        `${account.conserved ? '' : ' [NOT CONSERVED]'}`;
}

function formatTypeAccount(name, band) {
    const account = band.account;
    const reasons = Object.entries(band.excluded?.byReason || {})
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .slice(0, 4).map(([reason, count]) => `${reason} ${count}`).join(', ');
    return `TYPE ACCOUNT: "${name}" is ${account.tokens} name token(s) on ${account.lines} line(s) in ` +
        `${account.files} file(s): ${account.confirmed} confirmed, ${account.unverified} unverified, ` +
        `${account.excluded} excluded${reasons ? ` (${reasons})` : ''}, ${account.constructions} at call sites, ` +
        `${account.declarations} declaration` +
        `${account.attributeTokens ? ` (${account.attributeTokens} attribute short name(s))` : ''}` +
        `${account.unparsedLines ? `; ${account.unparsedLines} unparsed line(s)` : ''}` +
        `${account.textLines ? `; ${account.textLines} text-only line(s)` : ''}` +
        `${account.conserved ? '' : ' [NOT CONSERVED]'}`;
}

function callableReferenceLines(sites, options = {}) {
    if (!sites?.length) return [];
    const cap = unverifiedRowCap(options);
    const lines = [`CALLABLE REFERENCES (${sites.length}) — tier describes the target identity:`];
    for (const site of sites.slice(0, cap)) {
        const use = site.referenceUse.replaceAll('-', ' ');
        const consumer = site.referenceConsumer ? ` to ${site.referenceConsumer}` : '';
        const why = site.reason ? `, ${site.reason}` : '';
        lines.push(`  ${site.file}:${site.line} [${use}${consumer}, ${site.tier}${why}] ${site.expression}`);
    }
    if (sites.length > cap) lines.push(`  (+${sites.length - cap} more callable references — ${options.allHint || 'use --all'})`);
    return lines;
}

function formatImpact(impact, options = {}) {
    if (!impact) {
        return 'Function not found.';
    }

    const compact = !!options.compact;
    const allHint = options.allHint || 'use --all';
    const unverifiedCap = unverifiedRowCap(options);
    const lines = [];

    // Header
    lines.push(`Impact analysis for ${impact.function}`);
    if (!compact) lines.push('═'.repeat(60));
    lines.push(`${impact.file}:${impact.startLine}`);
    if (!compact) lines.push(impact.signature);
    for (const warning of impact.warnings || []) {
        lines.push(`Note: ${warning.message}`);
    }
    if (!compact) lines.push('');

    // Summary (confirmed + unverified tiers reported separately)
    const impactUnverified = impact.unverifiedSites || [];
    const unverifiedSuffix = impactUnverified.length > 0 ? ` confirmed + ${impactUnverified.length} unverified` : '';
    if (impact.propertyAccesses || impact.valueAccesses || impact.typeReferences) {
        const pa = impact.propertyAccesses || impact.valueAccesses || impact.typeReferences;
        const uv = pa.unverifiedCount ? ` + ${pa.unverifiedCount} unverified` : '';
        lines.push(`DEPENDENCY SITES: ${impact.totalDependencySites} confirmed${uv}`);
    }
    if (impact.shownCallSites !== undefined && impact.shownCallSites < impact.totalCallSites) {
        lines.push(`CALL SITES: ${impact.shownCallSites} shown of ${impact.totalCallSites}${unverifiedSuffix ? ` total${unverifiedSuffix}` : ' total'}`);
    } else {
        lines.push(`CALL SITES: ${impact.totalCallSites}${unverifiedSuffix}`);
    }
    lines.push(`  Files affected: ${impact.affectedFiles ?? impact.byFile.length}`);

    // Patterns
    // BUG-1: also surface structural classification counts (inLoop / inTry /
    // inCallback / inTestCase) — they're already in the JSON shape and in
    // verify text, but were dropped from impact text.
    const p = impact.patterns;
    if (p && !compact) {
        const patternParts = [];
        if (p.constantArgs > 0) patternParts.push(`${p.constantArgs} with literals`);
        if (p.variableArgs > 0) patternParts.push(`${p.variableArgs} with variables`);
        if (p.awaitedCalls > 0) patternParts.push(`${p.awaitedCalls} awaited`);
        if (p.chainedCalls > 0) patternParts.push(`${p.chainedCalls} chained`);
        if (p.spreadCalls > 0) patternParts.push(`${p.spreadCalls} with spread`);
        if (p.inLoop > 0) patternParts.push(`${p.inLoop} in loop`);
        if (p.inTry > 0) patternParts.push(`${p.inTry} in try`);
        if (p.inCallback > 0) patternParts.push(`${p.inCallback} in callback`);
        if (p.inTestCase > 0) patternParts.push(`${p.inTestCase} in test`);
        if (patternParts.length > 0) {
            lines.push(`  Patterns: ${patternParts.join(', ')}`);
        }
    }

    // Scope pollution warning
    if (impact.scopeWarning) {
        lines.push(`  Note: ${impact.scopeWarning.hint}`);
    }

    // By file (confirmed tier)
    if (impact.byFile.length > 0) {
        if (!compact) lines.push('');
        lines.push('BY FILE:');
    }

    // Evidence aggregate over ALL sites (replaces per-edge confidence lines)
    const allSites = impact.byFile.flatMap(g => g.sites);
    const impactEvidence = formatEvidenceLine(allSites);
    if (impactEvidence && !compact) lines.push(impactEvidence);

    // Reachability policy across ALL sites (not per-file); suppressed entirely
    // when the project has no detected entry points.
    const impactReach = reachabilityDisplay(allSites, impact.hasEntrypoints, 'call site');

    for (const fileGroup of impact.byFile) {
        if (compact) {
            // One line per call site, prefixed with file: "file (N) line [caller]: expr"
            for (const site of fileGroup.sites) {
                const caller = site.callerName ? ` [${site.callerName}]` : '';
                const expr = site.expression ? site.expression.replace(/\s+/g, ' ').slice(0, 100) : '';
                const reach = (impactReach.perLine && site.reachable === false) ? ' [unreachable]' : '';
                lines.push(`  ${fileGroup.file}:${site.line}${caller}${reach}: ${expr}`);
            }
        } else {
            lines.push(`\n${fileGroup.file} (${fileGroup.count} calls)`);
            for (const site of fileGroup.sites) {
                const caller = site.callerName ? `[${site.callerName}]` : '';
                const reach = (impactReach.perLine && site.reachable === false) ? ' [unreachable]' : '';
                lines.push(`  :${site.line} ${caller}${reach}`);
                lines.push(`    ${site.expression}`);
                if (site.args && site.args.length > 0) {
                    lines.push(`    args: ${site.args.join(', ')}`);
                }
            }
        }
    }
    if (impactReach.note && !compact) lines.push(impactReach.note);

    lines.push(...callableReferenceLines(impact.callableReferences, options));

    if (impact.propertyAccesses || impact.valueAccesses) {
        const access = impact.propertyAccesses || impact.valueAccesses;
        const label = impact.propertyAccesses ? 'PROPERTY' : 'VALUE';
        lines.push(`${compact ? '' : '\n'}${label} ACCESS SITES: ${access.confirmedCount} confirmed` +
            (access.unverifiedCount ? ` + ${access.unverifiedCount} unverified` : ''));
        for (const group of access.byFile) {
            for (const site of group.sites) {
                const caller = site.callerName ? ` [${site.callerName}]` : '';
                const expr = site.expression ? `: ${site.expression.replace(/\s+/g, ' ').slice(0, 100)}` : '';
                lines.push(`  ${group.file}:${site.line}${caller} [${site.accessKind || 'access'}${Number.isInteger(site.column) ? `, column ${site.column + 1}` : ''}]${expr}`);
            }
        }
        if (access.unverifiedSites.length > 0) {
            const reason = impact.propertyAccesses ? 'matching attribute syntax, receiver identity unresolved'
                : 'matching value syntax, binding identity unresolved';
            lines.push(`${compact ? '' : '\n'}UNVERIFIED ${label} ACCESS CANDIDATES (${access.unverifiedSites.length}) — ${reason}:`);
            for (const site of access.unverifiedSites.slice(0, unverifiedCap)) {
                const caller = site.callerName ? ` [${site.callerName}]` : '';
                const expr = site.expression ? `: ${site.expression.replace(/\s+/g, ' ').slice(0, 100)}` : '';
                const why = impact.valueAccesses && site.reason ? ` (${site.reason})` : '';
                lines.push(`  ${site.file}:${site.line}${caller} [${site.accessKind || 'access'}${Number.isInteger(site.column) ? `, column ${site.column + 1}` : ''}]${expr}${why}`);
            }
            if (access.unverifiedSites.length > unverifiedCap) {
                lines.push(`  (+${access.unverifiedSites.length - unverifiedCap} more unverified — ${allHint})`);
            }
        }
        const valueAccount = impact.valueAccesses?.account;
        if (valueAccount) lines.push(formatValueAccount(impact.function, impact.valueAccesses));
    }

    // fixes #345, #428: the tokens naming a type outside its call sites,
    // tiered by the type lookup, with their own account.
    if (impact.typeReferences) {
        const refs = impact.typeReferences;
        lines.push(`${compact ? '' : '\n'}TYPE REFERENCE SITES: ${refs.confirmedCount} confirmed` +
            (refs.unverifiedCount ? ` + ${refs.unverifiedCount} unverified` : ''));
        const position = site => `${site.kind || 'type'}${Number.isInteger(site.column) ? `, column ${site.column + 1}` : ''}`;
        for (const group of refs.byFile) {
            for (const site of group.sites) {
                const expr = site.expression ? `: ${site.expression.replace(/\s+/g, ' ').slice(0, 100)}` : '';
                lines.push(`  ${group.file}:${site.line} [${position(site)}]${expr}`);
            }
        }
        if (refs.unverifiedSites.length > 0) {
            lines.push(`${compact ? '' : '\n'}UNVERIFIED TYPE REFERENCE CANDIDATES (${refs.unverifiedSites.length}) — the name, the type lookup cannot decide what it names:`);
            for (const site of refs.unverifiedSites.slice(0, unverifiedCap)) {
                const expr = site.expression ? `: ${site.expression.replace(/\s+/g, ' ').slice(0, 100)}` : '';
                lines.push(`  ${site.file}:${site.line} [${position(site)}]${expr} (${site.reason})`);
            }
            if (refs.unverifiedSites.length > unverifiedCap) {
                lines.push(`  (+${refs.unverifiedSites.length - unverifiedCap} more unverified — ${allHint})`);
            }
        }
        if (refs.account) lines.push(formatTypeAccount(impact.function, refs));
    }

    // Unverified tier: visible; ten one-liners unless --top or --all says otherwise
    if (impactUnverified.length > 0) {
        lines.push(`${compact ? '' : '\n'}UNVERIFIED CALL SITES (${impactUnverified.length}) — call or callable-reference syntax, no binding/receiver evidence:`);
        const reasons = reasonSummaryLine(impactUnverified, options.evidenceBands);
        if (reasons) lines.push(reasons);
        const cap = unverifiedCap;
        lines.push(...receiverLines(impact.unverifiedReceivers, options, allHint));
        for (const site of impactUnverified.slice(0, cap)) {
            const caller = site.callerName ? ` [${site.callerName}]` : '';
            const reason = site.reason ? ` (${unverifiedReasonLabel(site)})` : '';
            const expr = site.expression ? `: ${site.expression.replace(/\s+/g, ' ').slice(0, 100)}` : '';
            lines.push(`  ${site.file}:${site.line}${caller}${expr}${reason}`);
        }
        if (impactUnverified.length > cap) {
            lines.push(`  (+${impactUnverified.length - cap} more unverified — ${allHint})`);
        }
    }

    if (impact.runtimeHints?.length) {
        lines.push('POSSIBLE SCRIPT USES (script API name matched, execution unverified):');
        for (const hint of impact.runtimeHints) {
            lines.push(`  ${hint.file}:${hint.line} ${hint.reference} in script text → ${hint.sink} at ${hint.file}:${hint.sinkLine}`);
        }
    }

    // Conservation contract lines
    const impactAccountLines = formatAccountLines(impact.account);
    if (impactAccountLines.length > 0) {
        if (!compact) lines.push('');
        lines.push(...impactAccountLines);
    }

    return lines.join('\n');
}

/** Format impact command output - JSON */
function formatImpactJson(impact) {
    if (!impact) {
        return JSON.stringify({ found: false, error: 'Function not found' }, null, 2);
    }
    return JSON.stringify(impact, provenanceReplacer, 2);
}

/** Format about command output - text. The "tell me everything" output for AI agents. */
function formatAbout(about, options = {}) {
    if (!about) {
        return 'Symbol not found.';
    }
    if (!about.found) {
        const lines = ['Symbol not found.\n'];
        if (about.suggestions && about.suggestions.length > 0) {
            lines.push('Did you mean:');
            for (const s of about.suggestions) {
                lines.push(`  ${s.name} (${s.type}) - ${s.file}:${s.line}`);
                lines.push(`    ${s.usageCount} usages`);
            }
        }
        return lines.join('\n');
    }

    const lines = [];
    const allHint = options.allHint || 'use --all';
    const sym = about.symbol;
    const { expand, root, depth } = options;

    // Depth=0: location only
    if (depth !== null && depth !== undefined && Number(depth) === 0) {
        return `${sym.file}:${sym.startLine}`;
    }

    // Depth=1: location + signature + usage counts
    if (depth !== null && depth !== undefined && Number(depth) === 1) {
        lines.push(`${sym.file}:${sym.startLine}`);
        if (sym.signature) {
            lines.push(sym.signature);
        }
        lines.push(`(${about.totalUsages} usages: ${about.usages.calls} calls, ${about.usages.imports} imports, ${about.usages.references} refs)`);
        return lines.join('\n');
    }

    const compact = !!options.compact;

    // Header with signature
    lines.push(`${sym.name} (${sym.type})`);
    if (!compact) lines.push('═'.repeat(60));
    lines.push(`${sym.file}:${sym.startLine}-${sym.endLine}${sym.handle ? '  →  ' + sym.handle : ''}`);
    if (sym.signature) {
        lines.push(sym.signature);
    }
    if (sym.docstring) {
        lines.push(`"${sym.docstring}"`);
    }

    // Git enrichment (opt-in via --git). Only render when available — non-git
    // dirs and untracked files are skipped silently.
    if (about.git && about.git.available) {
        lines.push(formatGitLine(about.git));
    }

    // Warnings (show early for visibility)
    if (about.warnings && about.warnings.length > 0) {
        for (const w of about.warnings) {
            lines.push(`  Note: ${w.message}`);
        }
    }
    if (about.confidenceFiltered) {
        lines.push(`  Note: ${about.confidenceFiltered} edge(s) below evidence threshold hidden`);
    }

    // Usage summary (fast-path approximation; ACCOUNT below is the exact
    // text-ground truth — both are labeled to avoid confusion)
    lines.push('');
    if (compact) {
        lines.push(`USAGES: ${about.totalUsages} total (${about.usages.calls} calls, ${about.usages.imports} imports, ${about.usages.references} references)`);
    } else {
        lines.push(`USAGES: ${about.totalUsages} total`);
        lines.push(`  ${about.usages.calls} calls, ${about.usages.imports} imports, ${about.usages.references} references`);
    }

    // Callers — CONFIRMED tier, prod before test
    const hasEntrypoints = about.hasEntrypoints !== false;
    let aboutTruncated = false;
    if (about.callers.total > 0) {
        lines.push('');
        const top = about.callers.top;
        const prodTop = top.filter(c => !isTestEntry(c));
        const testTop = top.filter(c => isTestEntry(c));
        const split = testTop.length > 0 ? `, ${prodTop.length} prod + ${testTop.length} test shown` : '';
        if (about.callers.total > top.length) {
            lines.push(`CALLERS — CONFIRMED (showing ${top.length} of ${about.callers.total}${split}):`);
            aboutTruncated = true;
        } else {
            lines.push(`CALLERS — CONFIRMED (${about.callers.total}${testTop.length > 0 ? `, ${prodTop.length} prod + ${testTop.length} test` : ''}):`);
        }
        const callerEvidence = options.showConfidence !== false ? formatEvidenceLine(top) : null;
        if (callerEvidence) lines.push(callerEvidence);
        const aboutCallerReach = reachabilityDisplay(top, hasEntrypoints, 'caller');
        const renderAboutCaller = (c) => {
            const caller = c.callerName ? `[${c.callerName}]` : '';
            const unreachableMark = (aboutCallerReach.perLine && c.reachable === false) ? ' [unreachable]' : '';
            lines.push(`  ${c.file}:${c.line} ${caller}${unreachableMark}`);
            if (!compact && c.expression) lines.push(`    ${c.expression}`);
        };
        for (const c of prodTop) renderAboutCaller(c);
        if (testTop.length > 0) {
            lines.push('  test callers:');
            for (const c of testTop) renderAboutCaller(c);
        }
        if (aboutCallerReach.note) lines.push(aboutCallerReach.note);

        // Field-report #5: when every CONFIRMED caller is a test and the
        // production call sites are method-style (landed in UNVERIFIED as
        // method-ambiguous — e.g. a module function sharing a name with a
        // method), the bare "0 prod" count reads like dead code. Flag it so the
        // empty prod count isn't misread; the real calls are listed below.
        if (prodTop.length === 0 && testTop.length > 0) {
            const uv = about.callers.unverified;
            const methodStyle = uv && uv.top
                ? uv.top.some(u => u.reason === 'method-ambiguous' || u.reason === 'possible-dispatch')
                : false;
            if (uv && uv.total > 0 && methodStyle) {
                lines.push(`  Note: 0 production callers CONFIRMED — the ${uv.total} call site(s) under UNVERIFIED below include method-style calls that may bind to this or a same-name method, so this is not dead code.`);
            }
        }
    }

    // Callers — UNVERIFIED tier (always visible; the contract forbids hiding)
    const aboutUnverified = about.callers.unverified;
    if (aboutUnverified && aboutUnverified.total > 0) {
        lines.push('');
        lines.push(`CALLERS — UNVERIFIED (${aboutUnverified.total}) — call or callable-reference syntax, no binding/receiver evidence:`);
        const reasons = reasonSummaryLine(aboutUnverified.reasons || aboutUnverified.top, options.evidenceBands);
        if (reasons) lines.push(reasons);
        for (const u of aboutUnverified.top) {
            const caller = u.callerName ? ` [${u.callerName}]` : '';
            const reason = u.reason ? ` (${unverifiedReasonLabel(u)})` : '';
            const expr = !compact && u.expression ? `: ${u.expression.replace(/\s+/g, ' ').slice(0, 100)}` : '';
            lines.push(`  ${u.file}:${u.line}${caller}${expr}${reason}`);
        }
        if (aboutUnverified.total > aboutUnverified.top.length) {
            lines.push(`  (+${aboutUnverified.total - aboutUnverified.top.length} more unverified — ${allHint})`);
        }
    }

    // Callees
    if (about.callees.total > 0) {
        lines.push('');
        if (about.callees.total > about.callees.top.length) {
            lines.push(`CALLEES (showing ${about.callees.top.length} of ${about.callees.total}):`);
            aboutTruncated = true;
        } else {
            lines.push(`CALLEES (${about.callees.total}):`);
        }
        const calleeEvidence = options.showConfidence !== false ? formatEvidenceLine(about.callees.top) : null;
        if (calleeEvidence) lines.push(calleeEvidence);
        const aboutCalleeReach = reachabilityDisplay(about.callees.top, hasEntrypoints, 'callee');
        for (const c of about.callees.top) {
            const weight = c.weight && c.weight !== 'normal' ? ` [${c.weight}]` : '';
            const returnSuffix = c.returnType ? ` → ${c.returnType}` : '';
            const sideEffects = (c.sideEffects && c.sideEffects.length) ? ` {${c.sideEffects.join(',')}}` : '';
            const unreachableMark = (aboutCalleeReach.perLine && c.reachable === false) ? ' [unreachable]' : '';
            lines.push(`  ${c.name}${weight}${returnSuffix}${sideEffects} - ${c.file}:${c.line} (${c.callCount}x)${constructsSuffix(c)}${unreachableMark}`);
            if (!compact && c.docstring) {
                const snip = calleeDocstringSnippet(c.docstring);
                if (snip) lines.push(`    "${snip}"`);
            }

            // Inline expansion: show first 3 lines of callee code
            if (!compact && expand && root && c.file && c.startLine) {
                try {
                    const filePath = path.isAbsolute(c.file) ? c.file : path.join(root, c.file);
                    const content = fs.readFileSync(filePath, 'utf-8');
                    const fileLines = content.split('\n');
                    const endLine = c.endLine || c.startLine + 5;
                    const previewLines = Math.min(3, endLine - c.startLine + 1);
                    for (let i = 0; i < previewLines && c.startLine - 1 + i < fileLines.length; i++) {
                        const codeLine = fileLines[c.startLine - 1 + i];
                        lines.push(`      │ ${codeLine}`);
                    }
                    if (endLine - c.startLine + 1 > 3) {
                        lines.push(`      │ ... (${endLine - c.startLine - 2} more lines)`);
                    }
                } catch (e) {
                    // Skip expansion on error
                }
            }
        }
        if (aboutCalleeReach.note) lines.push(aboutCalleeReach.note);
    }

    // Conservation contract: exact text-ground reconciliation (ACCOUNT) plus
    // unparsed-file warnings and display-filter notes.
    if (about.account) {
        const accountLines = formatAccountLines(about.account);
        if (accountLines.length > 0) {
            lines.push('');
            lines.push(...accountLines);
        }
    }

    // Tests
    if (about.tests.totalMatches > 0) {
        lines.push('');
        if (compact) {
            const shown = about.tests.files.length > 0 ? `: ${about.tests.files.join(', ')}` : '';
            const partial = about.tests.fileCount > about.tests.files.length
                ? ` (showing ${about.tests.files.length} of ${about.tests.fileCount} files)`
                : '';
            lines.push(`TESTS: ${about.tests.totalMatches} matches${partial}${shown}`);
        } else {
        if (about.tests.fileCount > about.tests.files.length) {
            lines.push(`TESTS: ${about.tests.totalMatches} matches in ${about.tests.fileCount} file(s), showing ${about.tests.files.length}:`);
            aboutTruncated = true;
        } else {
            lines.push(`TESTS: ${about.tests.totalMatches} matches in ${about.tests.fileCount} file(s)`);
        }
        for (const f of about.tests.files) {
            lines.push(`  ${f}`);
        }
        }
    }

    // Other definitions
    if (about.otherDefinitions.length > 0) {
        lines.push('');
        lines.push(`OTHER DEFINITIONS (${about.otherDefinitions.length}):`);
        for (const d of about.otherDefinitions) {
            lines.push(`  ${d.file}:${d.line} (${d.usageCount} usages)`);
        }
    }

    // Types
    if (about.types && about.types.length > 0) {
        lines.push('');
        lines.push('TYPES:');
        for (const t of about.types) {
            lines.push(`  ${t.name} (${t.type}) - ${t.file}:${t.line}`);
        }
    }

    // Completeness warnings (condensed single line)
    if (about.completeness && about.completeness.warnings && about.completeness.warnings.length > 0) {
        const lang = about.completeness?.projectLanguage;
        const parts = about.completeness.warnings.map(w => {
            if (w.type === 'dynamic_imports' && lang && !langTraits(lang)?.hasDynamicImports) return `${w.count} blank/dot import(s)`;
            return `${w.count} ${w.type.replace('_', ' ')}`;
        });
        lines.push('');
        lines.push(`Note: Results may be incomplete (${parts.join(', ')} in project)`);
    }

    // Code
    if (about.code && !compact) {
        lines.push('');
        lines.push('─── CODE ───');
        lines.push(about.code);
    } else if (about.code && compact) {
        lines.push('');
        lines.push(`SOURCE: omitted in compact mode; use source ${sym.handle || sym.name} to extract it.`);
    }

    if (aboutTruncated) {
        const allHint = options.allHint || 'Use --all to show all.';
        lines.push(`\nSome sections truncated. ${allHint}`);
    }

    return lines.join('\n');
}

/** Format about command output - JSON */
function formatAboutJson(about) {
    if (!about) {
        return JSON.stringify({ found: false, error: 'Symbol not found' }, null, 2);
    }
    return JSON.stringify(about, provenanceReplacer, 2);
}

module.exports = {
    formatContext,
    formatContextJson,
    formatAmbiguityCandidates,
    formatImpact,
    callableReferenceLines,
    formatImpactJson,
    formatAbout,
    formatAboutJson,
    // Shared with output/tracing.js: the tree commands render the same
    // root-hop ACCOUNT/WARNING/FILTERED lines as context/impact.
    formatAccountLines,
    formatSharedAccountLines,
    // Shared with output/analysis-ext.js (smart): single-node callee contract.
    formatCalleeAccountLine,
    unverifiedCalleeLines,
    initializerReviewLines,
    constructsSuffix,
};
