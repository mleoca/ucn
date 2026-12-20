/**
 * core/output/tracing.js - Trace/blast/reverse tree formatters
 *
 * Tree contract rendering: the trunk is confirmed-tier; unverified caller
 * edges render in an UNVERIFIED EDGES section with parent attribution and a
 * reason; unresolved callee calls render as [unverified] leaves under their
 * node; ACCOUNT (root text-ground) and TREE ACCOUNT (interior candidate
 * conservation) lines close the arithmetic.
 */

const { testCountText, unitLabel } = require('../test-units');
const { unverifiedReasonLabel, referenceEdgeSuffix } = require('./shared');
const { codeUnitCompare } = require('../shared');
const { formatAccountLines } = require('./analysis');

/**
 * Render the caller-direction unverified frontier. Returns true if anything
 * was rendered.
 */
function renderFrontier(lines, frontier, options = {}, expanded = false) {
    if (!frontier || frontier.length === 0) return false;
    lines.push('');
    const count = expanded ? frontier.filter(f => f.expanded).length : 0;
    const followed = count < frontier.length ? `${count} of ${frontier.length} followed` : 'followed';
    const suffix = expanded
        ? `${followed} (${options.expandUnverifiedHint || '--expand-unverified'}); downstream nodes are possible impact`
        : 'not expanded; possible additional impact';
    lines.push(`UNVERIFIED EDGES (${frontier.length}) — call syntax, no binding/receiver evidence; ${suffix}:`);
    const cap = options.all ? Infinity : 20;
    let shown = 0;
    for (const f of frontier) {
        if (shown >= cap) break;
        const callerName = f.callerName ? ` [${f.callerName}]` : '';
        const expr = f.content ? `: ${f.content.trim().replace(/\s+/g, ' ').slice(0, 100)}` : '';
        const omitted = expanded && !f.expanded ? ' [not followed]' : '';
        const reason = f.reason ? ` (${unverifiedReasonLabel(f)})` : '';
        lines.push(`  at ${f.atNode.name} (hop ${f.hop}): ${f.relativePath}:${f.line}${callerName}${expr}${reason}${omitted}`);
        shown++;
    }
    if (frontier.length > shown) {
        lines.push(`  (+${frontier.length - shown} more unverified — ${options.allHint || 'use --all'})`);
    }
    return true;
}

/**
 * A node's unresolved callee calls as [unverified] leaves, then the
 * constructions whose constructor body is undecided (fix #421; their class
 * edge is a child of the node).
 */
function undecidedLeafLines(node) {
    const out = [];
    for (const hint of node.runtimeHints || []) {
        const terms = hint.searchLiterals?.map(item => JSON.stringify(item.value));
        const next = terms?.length ? `search for literals ${terms.join(', ')}` : 'inspect the key and search for its possible values';
        out.push(`[computed dispatch] ${hint.file}:${hint.line} ${hint.expression} — ${next}`);
    }
    for (const u of node.unverifiedCallees || []) {
        const owners = u.ownerCount > 1 ? ` (${u.ownerCount} owners)` : '';
        const linesPart = u.sites && u.sites.length > 0 ? ` L${u.sites.join(',L')}` : '';
        out.push(`[unverified] ${u.name} — ${u.reason}${owners}${linesPart}`);
    }
    for (const r of node.initializerReviews || []) {
        const candidates = r.candidates > 1 ? ` (${r.candidates} candidates)` : '';
        const linesPart = r.sites && r.sites.length > 0 ? ` L${r.sites.join(',L')}` : '';
        const label = r.name === r.initializerOf ? r.name : `${r.initializerOf}.${r.name}`;
        out.push(`[constructor undecided] ${label} — ${r.reason}${candidates}${linesPart}`);
    }
    return out;
}

function renderUnverifiedCallees(lines, node, prefix, isParentLast) {
    const leaves = undecidedLeafLines(node);
    const extension = isParentLast ? '    ' : '│   ';
    leaves.forEach((text, i) => lines.push(`${prefix}${extension}${i === leaves.length - 1 ? '└── ' : '├── '}${text}`));
}

/** TREE ACCOUNT line for caller-direction trees. */
function treeAccountLine(ta) {
    if (!ta) return null;
    const reasons = Object.entries(ta.unverifiedByReason || {})
        .sort((a, b) => codeUnitCompare(a[0], b[0]))
        .map(([r, n]) => `${n} ${r}`).join(', ');
    const excludedReasons = Object.entries(ta.excludedByReason || {})
        .sort((a, b) => codeUnitCompare(a[0], b[0]))
        .map(([r, n]) => `${n} ${r}`).join(', ');
    let line = `TREE ACCOUNT: ${ta.nodesExpanded} node${ta.nodesExpanded === 1 ? '' : 's'} expanded · ` +
        `${ta.confirmedEdges} confirmed edge${ta.confirmedEdges === 1 ? '' : 's'} · ` +
        (ta.referenceEdges > 0 ? `${ta.referenceEdges} callable-reference edge${ta.referenceEdges === 1 ? '' : 's'} · ` : '') +
        `${ta.unverifiedEdges} unverified${reasons ? ` (${reasons})` : ''} · ` +
        `${ta.excludedTotal} excluded${excludedReasons ? ` (${excludedReasons})` : ''}`;
    if (ta.recursiveEdges > 0) {
        line += ` · ${ta.recursiveEdges} self-recursive edge${ta.recursiveEdges === 1 ? '' : 's'} (not external impact)`;
    }
    if (ta.filteredEdges > 0) line += ` · ${ta.filteredEdges} hidden by --exclude`;
    if (ta.depthLimitNodes > 0) line += ` · ${ta.depthLimitNodes} node${ta.depthLimitNodes === 1 ? '' : 's'} at depth limit (callers not expanded)`;
    if (ta.truncatedChildren > 0) {
        line += ` · ${ta.truncatedChildren} child branch${ta.truncatedChildren === 1 ? '' : 'es'} not expanded (account covers the displayed subtree only)`;
    }
    return line;
}

/** CALLEE ACCOUNT rollup line for down-direction trees. */
function calleeAccountLine(ta) {
    if (!ta || !ta.callSites) return null;
    const cs = ta.callSites;
    const reasons = Object.entries(ta.unverifiedByReason || {})
        .sort((a, b) => codeUnitCompare(a[0], b[0]))
        .map(([r, n]) => `${n} ${r}`).join(', ');
    let line = `CALLEE ACCOUNT: ${ta.nodesExpanded} node${ta.nodesExpanded === 1 ? '' : 's'} expanded · ` +
        `${cs.total} call site${cs.total === 1 ? '' : 's'} = ${cs.confirmed} confirmed` +
        `${cs.references > 0 ? ` (${cs.references} callable reference${cs.references === 1 ? '' : 's'})` : ''} + ` +
        `${cs.unverified} unverified${reasons ? ` (${reasons})` : ''} + ` +
        `${cs.external} external/builtin + ${cs.excluded} excluded`;
    if (cs.filtered > 0) line += ` + ${cs.filtered} filtered`;
    if (ta.filteredByReason?.exclude) line += ` (${ta.filteredByReason.exclude} by path)`;
    return line;
}

// Older accounts carried only a total. A path filter never indicates that
// turning method display back on would restore those edges.
function hiddenMethods(account) {
    if (account?.filteredByReason) return account.filteredByReason['method-calls-excluded'] || 0;
    return account?.callSites?.filtered ?? account?.filteredEdges ?? 0;
}

// A deliberately limited view cannot establish that the root has no callers.
function limitedCallerSummary(result) {
    if (result.maxDepth === 0) return 'Summary: Callers were not searched at depth 0.';
    if (result.account?.filtered?.total) {
        return 'Summary: Caller sites hidden by the path filter. Entry-point status is unknown.';
    }
    return null;
}

/**
 * Format trace command output - text
 * Shows call tree visualization
 */
function formatTrace(trace, options = {}) {
    if (!trace) {
        return 'Function not found.';
    }

    const lines = [];

    // Header
    lines.push(`Call tree for ${trace.root}`);
    lines.push('═'.repeat(60));
    lines.push(`${trace.file}:${trace.line}`);
    lines.push(`Direction: ${trace.direction}, Max depth: ${trace.maxDepth}`);

    if (trace.warnings && trace.warnings.length > 0) {
        for (const w of trace.warnings) {
            lines.push(`Note: ${w.message}`);
        }
    }

    lines.push('');

    // Render tree
    let hasTruncation = false;
    const renderNode = (node, prefix = '', isLast = true) => {
        const connector = isLast ? '└── ' : '├── ';
        const extension = isLast ? '    ' : '│   ';

        let label = node.name;
        if (node.external) {
            label += ' [external]';
        } else if (node.file) {
            label += ` (${node.file}:${node.line})`;
        }
        if (node.constructs) label += ` (constructs ${node.constructs})`;
        if (node.weight && node.weight !== 'normal') {
            label += ` [${node.weight}]`;
        }
        if (node.callCount) {
            label += ` ${node.callCount}x`;
        }
        label += referenceEdgeSuffix(node, node.callCount);
        if (node.alreadyShown) label += ' (see above)';
        if (node.shownLater) label += ' (see below)';

        lines.push(prefix + connector + label);

        if (node.children && !node.alreadyShown) {
            const hasMore = node.truncatedChildren > 0;
            const hasUnverified = node.unverifiedCallees?.length > 0 || node.initializerReviews?.length > 0 || node.runtimeHints?.length > 0;
            for (let i = 0; i < node.children.length; i++) {
                const isChildLast = !hasMore && !hasUnverified && i === node.children.length - 1;
                renderNode(node.children[i], prefix + extension, isChildLast);
            }
            if (hasMore) {
                hasTruncation = true;
                lines.push(prefix + extension + (hasUnverified ? '├── ' : '└── ') + `... and ${node.truncatedChildren} more callees`);
            }
            renderUnverifiedCallees(lines, node, prefix, isLast);
        }
    };

    // Root node
    lines.push(trace.root);
    if (trace.tree && trace.tree.children) {
        const rootHasMore = trace.tree.truncatedChildren > 0;
        const rootLeaves = undecidedLeafLines(trace.tree);
        const rootHasUnverified = rootLeaves.length > 0;
        for (let i = 0; i < trace.tree.children.length; i++) {
            const isLast = !rootHasMore && !rootHasUnverified && i === trace.tree.children.length - 1;
            renderNode(trace.tree.children[i], '', isLast);
        }
        if (rootHasMore) {
            hasTruncation = true;
            lines.push((rootHasUnverified ? '├── ' : '└── ') + `... and ${trace.tree.truncatedChildren} more callees`);
        }
        // Root-level unverified callees: render with no prefix
        rootLeaves.forEach((text, i) => lines.push(`${i === rootLeaves.length - 1 ? '└── ' : '├── '}${text}`));
    }

    // Callers section
    if (trace.callers && trace.callers.length > 0) {
        lines.push('');
        lines.push('CALLED BY:');
        for (const c of trace.callers) {
            lines.push(`  ${c.name} - ${c.file}:${c.line}${referenceEdgeSuffix(c, 1)}`);
            lines.push(`    ${c.expression}`);
        }
        if (trace.truncatedCallers) {
            hasTruncation = true;
            lines.push(`  ... and ${trace.truncatedCallers} more callers`);
        }
    }

    // Caller-direction unverified frontier (up/both)
    renderFrontier(lines, trace.unverifiedFrontier, options);

    // Conservation lines: callee rollup (down/both), root account (up/both)
    const accountParts = [];
    const downLine = calleeAccountLine(trace.treeAccount);
    if (downLine) accountParts.push(downLine);
    accountParts.push(...formatAccountLines(trace.account));
    if (accountParts.length > 0) {
        lines.push('');
        lines.push(...accountParts);
    }

    if (hasTruncation) {
        const allHint = options.allHint || 'Use --all to show all.';
        lines.push(`\nSome results truncated. ${allHint}`);
    }

    // Only claim filtering when the account actually filtered edges — the
    // flag is a no-op for languages where method callees are always analyzed.
    const traceFiltered = hiddenMethods(trace.treeAccount);
    if (trace.includeMethods === false && traceFiltered > 0) {
        const methodsHint = options.methodsHint || `Note: ${traceFiltered} obj.method() callee edge(s) hidden (counted as filtered in the account). ${options.includeMethodsHint || 'Use --include-methods to show them.'}`;
        lines.push(`\n${methodsHint}`);
    }

    return lines.join('\n');
}

/**
 * Format trace command output - JSON
 */
function formatTraceJson(trace) {
    if (!trace) {
        return JSON.stringify({ found: false, error: 'Function not found' }, null, 2);
    }
    return JSON.stringify(trace, null, 2);
}

/**
 * Format blast command output - text
 * Shows transitive blast radius (callers of callers)
 */
function formatBlast(blast, options = {}) {
    if (!blast) {
        return 'Function not found.';
    }

    const lines = [];

    // Header
    lines.push(`Blast radius for ${blast.root}`);
    lines.push('═'.repeat(60));
    lines.push(`${blast.file}:${blast.line}`);
    lines.push(`Depth: ${blast.maxDepth}`);

    if (blast.warnings && blast.warnings.length > 0) {
        for (const w of blast.warnings) {
            lines.push(`Note: ${w.message}`);
        }
    }

    lines.push('');

    // Render tree (same structure as trace but showing callers)
    let hasTruncation = false;
    let hiddenLines = false;
    const siteLabel = (label, sites) => {
        if (!sites?.length) return '';
        const shown = options.all ? sites : sites.slice(0, 4);
        const extra = sites.length - shown.length;
        if (extra) hiddenLines = true;
        return ` [${label} L${shown.join(',')}${extra ? ` +${extra} more` : ''}]`;
    };
    const siteLabels = node => !node ? '' :
        siteLabel(node.viaUnverified ? 'possible calls' : 'calls', node.callLines) +
        siteLabel(node.viaUnverified ? 'possible refs' : 'refs', node.referenceLines) +
        siteLabel('self', node.selfCallLines) + siteLabel('self refs', node.selfReferenceLines);
    const renderNode = (node, prefix = '', isLast = true) => {
        const connector = isLast ? '└── ' : '├── ';
        const extension = isLast ? '    ' : '│   ';

        let label = node.name;
        if (node.file) {
            label += ` (${node.file}:${node.line})`;
        }
        if (node.callSites && node.callSites > 1) {
            label += ` ${node.callSites}x`;
        }
        label += referenceEdgeSuffix(node, node.callSites);
        if (node.viaUnverified) {
            label += ` [⚠ via ${node.viaUnverified}]`;
        } else if (node.chainUnverified) {
            label += ' [⚠ unverified chain]';
        }
        if (node.confirmedAtHop) label += ` [also confirmed at hop ${node.confirmedAtHop}]`;
        if (node.alreadyShown) label += ' (see above)';
        if (node.shownLater) label += ' (see below)';

        lines.push(prefix + connector + label + siteLabels(node));

        if (node.children && !node.alreadyShown) {
            const hasMore = node.truncatedChildren > 0;
            for (let i = 0; i < node.children.length; i++) {
                const isChildLast = !hasMore && i === node.children.length - 1;
                renderNode(node.children[i], prefix + extension, isChildLast);
            }
            if (hasMore) {
                hasTruncation = true;
                lines.push(prefix + extension + `└── ... and ${node.truncatedChildren} more callers`);
            }
        }
    };

    // Root node
    lines.push(blast.root + siteLabels(blast.tree));
    if (blast.tree && blast.tree.children) {
        const rootHasMore = blast.tree.truncatedChildren > 0;
        for (let i = 0; i < blast.tree.children.length; i++) {
            const isLast = !rootHasMore && i === blast.tree.children.length - 1;
            renderNode(blast.tree.children[i], '', isLast);
        }
        if (rootHasMore) {
            hasTruncation = true;
            lines.push(`└── ... and ${blast.tree.truncatedChildren} more callers`);
        }
    }

    // Unverified frontier
    renderFrontier(lines, blast.unverifiedFrontier, options, !!blast.expandUnverified);

    // Summary
    if (blast.summary) {
        lines.push('');
        const { totalAffected, totalFiles, unverifiedEdges, possiblyAffected, referenceReached = 0 } = blast.summary;
        const limited = limitedCallerSummary(blast);
        const followed = blast.expandUnverified && blast.unverifiedFrontier
            ? blast.unverifiedFrontier.filter(f => f.expanded).length : unverifiedEdges;
        const edgeCount = followed < unverifiedEdges ? `${followed} of ${unverifiedEdges}` : unverifiedEdges;
        if (totalAffected > 0 || referenceReached > 0) {
            // A node behind a callable reference runs when its consumer runs
            // it: listed and walked, never counted as an invocation.
            const invoked = totalAffected > 0
                ? `${totalAffected} affected caller node${totalAffected !== 1 ? 's' : ''}` : 'no confirmed invocation';
            const handed = referenceReached > 0
                ? ` · ${referenceReached} caller node${referenceReached !== 1 ? 's' : ''} reached through a callable reference` : '';
            let s = `Summary: ${invoked}${handed} across ${totalFiles} file${totalFiles !== 1 ? 's' : ''}`;
            if (unverifiedEdges > 0) {
                s += blast.expandUnverified
                    ? ` · ${edgeCount} unverified edge${unverifiedEdges !== 1 ? 's' : ''} followed (${possiblyAffected || 0} possibly affected)`
                    : ` · ${unverifiedEdges} unverified edge${unverifiedEdges !== 1 ? 's' : ''} (${options.expandUnverifiedHint || '--expand-unverified'} to follow them)`;
            }
            lines.push(s);
        } else if (limited) {
            lines.push(limited);
        } else if (unverifiedEdges > 0) {
            lines.push(blast.expandUnverified
                ? `Summary: no confirmed callers · ${edgeCount} unverified edge${unverifiedEdges !== 1 ? 's' : ''} followed (${possiblyAffected || 0} possibly affected)`
                : `Summary: no confirmed callers · ${unverifiedEdges} unverified edge${unverifiedEdges !== 1 ? 's' : ''} (${options.expandUnverifiedHint || '--expand-unverified'} to follow them)`);
        } else if (blast.summary.selfRecursive) {
            lines.push('Summary: No external callers found — this function is self-recursive; entry-point status is not established by the self-edge.');
        } else if (blast.tree?.selfReferenceLines) {
            lines.push('Summary: No external callers found — this function references itself as a value.');
        } else {
            lines.push('Summary: No callers found — this function is a root/entry point.');
        }
    }

    // Conservation lines
    const taLine = treeAccountLine(blast.treeAccount);
    const accountLines = formatAccountLines(blast.account);
    if (taLine || accountLines.length > 0) {
        lines.push('');
        if (accountLines.length > 0) lines.push(...accountLines);
        if (taLine) lines.push(taLine);
    }

    if (hasTruncation) {
        const allHint = options.allHint || 'Use --all to show all.';
        lines.push(`\nSome results truncated. ${allHint}`);
    }
    if (hiddenLines) lines.push(`\nSome site lines hidden — ${options.siteHint || 'use --all'} to show them.`);

    const blastFiltered = hiddenMethods(blast.treeAccount);
    if (blast.includeMethods === false && blastFiltered > 0) {
        lines.push(`\nNote: ${blastFiltered} obj.method() caller edge(s) hidden (counted as filtered in the account). ${options.includeMethodsHint || 'Use --include-methods to show them.'}`);
    }

    return lines.join('\n');
}

/**
 * Format blast command output - JSON
 */
function formatBlastJson(blast) {
    if (!blast) {
        return JSON.stringify({ found: false, error: 'Function not found' }, null, 2);
    }
    return JSON.stringify(blast, null, 2);
}

/**
 * Format reverse-trace command output - text
 * Shows upward call chain to entry points
 */
function formatReverseTrace(result, options = {}) {
    if (!result) {
        return 'Function not found.';
    }

    const lines = [];

    // Header
    lines.push(`Reverse trace for ${result.root}`);
    lines.push('═'.repeat(60));
    lines.push(`${result.file}:${result.line}`);
    lines.push(`Depth: ${result.maxDepth}`);

    if (result.warnings && result.warnings.length > 0) {
        for (const w of result.warnings) {
            lines.push(`Note: ${w.message}`);
        }
    }

    lines.push('');

    // Render tree
    let hasTruncation = false;
    const renderNode = (node, prefix = '', isLast = true) => {
        const connector = isLast ? '└── ' : '├── ';
        const extension = isLast ? '    ' : '│   ';

        let label = node.name;
        if (node.file) {
            label += ` (${node.file}:${node.line})`;
        }
        if (node.callSites && node.callSites > 1) {
            label += ` ${node.callSites}x`;
        }
        label += referenceEdgeSuffix(node, node.callSites);
        if (node.viaUnverified) {
            label += ` [⚠ via ${node.viaUnverified}]`;
        } else if (node.chainUnverified) {
            label += ' [⚠ unverified chain]';
        }
        if (node.confirmedAtHop) label += ` [also confirmed at hop ${node.confirmedAtHop}]`;
        if (node.possibleEntryPoint) {
            label += ' ⚠ possible entry point';
        } else if (node.entryPoint) {
            label += ' ★ entry point';
        } else if (node.filteredCallerCount && !node.children?.length) {
            label += ` (${node.filteredCallerCount} caller site${node.filteredCallerCount === 1 ? '' : 's'} hidden by path)`;
        } else if (node.selfRecursive && (!node.children || node.children.length === 0)) {
            label += ' ↻ self-recursive (no external caller proven)';
        } else if (node.unverifiedCallerCount > 0 && (!node.children || node.children.length === 0)) {
            label += ` ⚠ no confirmed callers — ${node.unverifiedCallerCount} unverified`;
        }
        if (node.alreadyShown) label += ' (see above)';
        if (node.shownLater) label += ' (see below)';

        lines.push(prefix + connector + label);

        if (node.children && !node.alreadyShown) {
            const hasMore = node.truncatedChildren > 0;
            for (let i = 0; i < node.children.length; i++) {
                const isChildLast = !hasMore && i === node.children.length - 1;
                renderNode(node.children[i], prefix + extension, isChildLast);
            }
            if (hasMore) {
                hasTruncation = true;
                lines.push(prefix + extension + `└── ... and ${node.truncatedChildren} more callers`);
            }
        }
    };

    // Root node
    let rootLabel = result.root;
    if (result.tree && result.tree.entryPoint) {
        rootLabel += ' ★ entry point (no callers)';
    } else if (result.tree?.filteredCallerCount && !result.tree.children.length) {
        rootLabel += ' (caller sites hidden by path)';
    } else if (result.tree && result.tree.selfRecursive && result.tree.children.length === 0) {
        rootLabel += ' ↻ self-recursive (no external caller proven)';
    } else if (result.tree && result.tree.unverifiedCallerCount > 0 && result.tree.children.length === 0) {
        rootLabel += ` ⚠ no confirmed callers — ${result.tree.unverifiedCallerCount} unverified`;
    }
    lines.push(rootLabel);
    if (result.tree && result.tree.children) {
        const rootHasMore = result.tree.truncatedChildren > 0;
        for (let i = 0; i < result.tree.children.length; i++) {
            const isLast = !rootHasMore && i === result.tree.children.length - 1;
            renderNode(result.tree.children[i], '', isLast);
        }
        if (rootHasMore) {
            hasTruncation = true;
            lines.push(`└── ... and ${result.tree.truncatedChildren} more callers`);
        }
    }

    // Unverified frontier
    renderFrontier(lines, result.unverifiedFrontier, options, !!result.expandUnverified);

    // Entry points summary
    if (result.entryPoints && result.entryPoints.length > 0) {
        lines.push('');
        lines.push(`Entry points (${result.entryPoints.length}):`);
        for (const ep of result.entryPoints) {
            lines.push(`  ★ ${ep.name} (${ep.file}:${ep.line})`);
        }
    }
    if (result.possibleEntryPoints?.length) {
        lines.push('');
        lines.push(`Possible entry points reached via unverified edges (${result.possibleEntryPoints.length}):`);
        for (const ep of result.possibleEntryPoints) lines.push(`  ⚠ ${ep.name} (${ep.file}:${ep.line})`);
    }

    // Summary
    if (result.summary) {
        lines.push('');
        const { totalEntryPoints, totalFunctions, unverifiedEdges } = result.summary;
        // totalFunctions counts every traversed node incl. the entry points
        // themselves — "intermediate" excludes them (fix #237: '4 entry
        // points reach X through 6 intermediate functions' counted the 4
        // entry points among the 6).
        const intermediates = Math.max(0, totalFunctions - (totalEntryPoints || 0) - (result.summary.possibleFunctions || 0));
        const limited = limitedCallerSummary(result);
        let s;
        if (totalFunctions > 0 && !totalEntryPoints) {
            s = 'Summary: No entry points established within this trace.';
        } else if (totalFunctions > 0) {
            s = `Summary: ${totalEntryPoints} entry point${totalEntryPoints !== 1 ? 's' : ''} reach${totalEntryPoints === 1 ? 'es' : ''} ${result.root}${intermediates > 0 ? ` through ${intermediates} intermediate function${intermediates !== 1 ? 's' : ''}` : ' directly'}`;
        } else if (limited) {
            s = limited;
        } else if (unverifiedEdges > 0) {
            s = `Summary: no confirmed callers — ${unverifiedEdges} unverified edge${unverifiedEdges !== 1 ? 's' : ''} (not an entry-point claim)`;
        } else if (result.summary.selfRecursive) {
            s = 'Summary: No external callers found — this function is self-recursive; no entry point is proven.';
        } else {
            s = 'Summary: No callers found — this function is itself an entry point.';
        }
        if (totalFunctions > 0 && unverifiedEdges > 0) {
            s += ` · ${unverifiedEdges} unverified edge${unverifiedEdges !== 1 ? 's' : ''}`;
        }
        lines.push(s);
    }

    // Conservation lines
    const taLine = treeAccountLine(result.treeAccount);
    const accountLines = formatAccountLines(result.account);
    if (taLine || accountLines.length > 0) {
        lines.push('');
        if (accountLines.length > 0) lines.push(...accountLines);
        if (taLine) lines.push(taLine);
    }

    if (hasTruncation) {
        const allHint = options.allHint || 'Use --all to show all.';
        lines.push(`\nSome results truncated. ${allHint}`);
    }

    const rtFiltered = hiddenMethods(result.treeAccount);
    if (result.includeMethods === false && rtFiltered > 0) {
        lines.push(`\nNote: ${rtFiltered} obj.method() caller edge(s) hidden (counted as filtered in the account). ${options.includeMethodsHint || 'Use --include-methods to show them.'}`);
    }

    return lines.join('\n');
}

/**
 * Format reverse-trace command output - JSON
 */
function formatReverseTraceJson(result) {
    if (!result) {
        return JSON.stringify({ found: false, error: 'Function not found' }, null, 2);
    }
    return JSON.stringify(result, null, 2);
}

/**
 * Format affected-tests command output - text
 */
// fix #347: a hub symbol at depth 2 links hundreds of names per test file;
// the list is the answer only for leaves. Cap at 8 unless --all.
function linkList(names, options) {
    const MAX_LINKS = options?.all ? Infinity : 8;
    if (!Array.isArray(names) || names.length <= MAX_LINKS) return (names || []).join(', ');
    return `${names.slice(0, MAX_LINKS).join(', ')}, +${names.length - MAX_LINKS} more`;
}

function linkDistance(file) {
    const link = file.nearestLink;
    if (!link) return '';
    const path = link.hops === 1 ? 'direct link' : `${link.hops} hops via ${link.via.name}`;
    const uncertainty = link.unverifiedEdges ? `, ${link.unverifiedEdges} unverified` : '';
    return ` · ${path}${uncertainty}`;
}

function renderAffectedTestEvidence(lines, file, options) {
    // A single source row can hold several tests, or a test's title can
    // be on another line. Use the same units that JSON reports.
    for (const unit of file.units || []) {
        const kind = unit.inheritedFrom ? 'inherited-test' : unit.kind === 'test' ? 'test-case' : unit.kind;
        const origin = unit.inheritedFrom ? ` (from ${unit.inheritedFrom})` : '';
        const status = unit.skipped ? ' [skipped]' : unit.conditional ? ' [conditional]' : '';
        lines.push(`    L${unit.line}: ${unitLabel(unit)}${origin}  [${kind}]${status}`);
    }
    if (!file.units?.length) {
        // Languages without modeled units still supply source declarations.
        for (const match of file.matches) {
            if (match.matchType !== 'test-case' && match.matchType !== 'inherited-test') continue;
            const origin = match.matchType === 'inherited-test' ? `  ${match.name} (from ${match.from})` : '';
            lines.push(`    L${match.line}: ${match.content}${origin}  [${match.matchType}]`);
        }
    }
    const evidence = file.matches.filter(match => match.matchType === 'call' || match.matchType === 'reference');
    const shown = options.all ? evidence : evidence.slice(0, 5);
    for (const match of shown) {
        lines.push(`    L${match.line}: ${match.content}  [${match.matchType}]`);
    }
    const omitted = evidence.length - shown.length;
    if (omitted) lines.push(`    ... ${omitted} more evidence row${omitted === 1 ? '' : 's'} (${options.allHint || 'use --all'})`);
}

function formatAffectedTests(result, options = {}) {
    if (!result) return 'Function not found.';

    const lines = [];
    const { summary } = result;

    lines.push(`affected-tests: ${result.root}`);
    lines.push('═'.repeat(60));
    lines.push(`${result.file}:${result.line}`);
    lines.push(`1 function changed → ${summary.totalAffected} function${summary.totalAffected !== 1 ? 's' : ''} affected (depth ${result.depth})`);
    lines.push('');

    if (result.testFiles.length === 0) {
        lines.push('No confirmed static test links found for any affected function.');
    } else {
        const MAX_TEST_FILES = options.all ? Infinity : 30;
        const runnable = result.testFiles.filter(tf => tf.role !== 'support');
        const support = result.testFiles.filter(tf => tf.role === 'support');
        const displayFiles = runnable.slice(0, MAX_TEST_FILES);
        const truncatedFiles = runnable.length - displayFiles.length;
        // A count is exact only where every test of the files is listed:
        // "at least" says a file holds tests that are not.
        const total = testCountText(summary.totalTests, summary.moreTests, summary.conditionalTests);
        if (runnable.length && runnable.every(tf => tf.nearestLink?.hops > 1)) {
            lines.push(`Only indirect links to ${result.root} are confirmed in the listed test files. The tests may run without reaching it.`);
        }
        lines.push(`Test files to run (${runnable.length})${total ? `, ${total}` : ''}:`);
        lines.push('');
        for (const tf of displayFiles) {
            const counted = testCountText(tf.testCount, tf.moreTests, tf.conditionalTests);
            const count = counted ? ` · ${counted}` : '';
            const refusal = tf.runWithheld ? ` · no command: ${tf.runWithheld}` : '';
            lines.push(`  ${tf.file} (links: ${linkList(tf.linkedFunctions, options)})${count}${refusal}${linkDistance(tf)}`);
            renderAffectedTestEvidence(lines, tf, options);
        }
        if (truncatedFiles > 0) {
            lines.push(`\n  ... ${truncatedFiles} more test files (use file= and exclude= to narrow scope)`);
        }
        if (support.length > 0) {
            lines.push('');
            lines.push(`Test support code reached (${support.length}) — declares no test, runs with the tests that load it:`);
            for (const tf of support.slice(0, options.all ? Infinity : 10)) {
                lines.push(`  ${tf.file} (links: ${linkList(tf.linkedFunctions, options)})`);
            }
        }
        const commands = result.commands || [];
        if (commands.length > 0) {
            lines.push('');
            lines.push('Run:');
            const MAX_COMMANDS = options.all ? Infinity : 5;
            for (const line of commands.slice(0, MAX_COMMANDS)) lines.push(`  ${line}`);
            if (commands.length > MAX_COMMANDS) {
                lines.push(`  ... ${commands.length - MAX_COMMANDS} more (${options.allHint || 'use --all'})`);
            }
        }
    }

    // Possible band: functions reachable only through unverified chains.
    if ((result.possiblyAffected && result.possiblyAffected.length > 0) ||
        (result.possiblyAffectedTests && result.possiblyAffectedTests.length > 0)) {
        lines.push('');
        const pa = result.possiblyAffected || [];
        lines.push(`POSSIBLY AFFECTED (${pa.length}) — reachable only through unverified call edges:`);
        const pat = result.possiblyAffectedTests || [];
        if (pat.length > 0) {
            lines.push(`  Test files with possible links (${pat.length}):`);
            const MAX_POSSIBLE = options.all ? Infinity : 10;
            for (const tf of pat.slice(0, MAX_POSSIBLE)) {
                const extra = tf.linkedFunctions.length - 1;
                const names = tf.nearestLink && !options.all
                    ? (extra > 0 ? ` (+${extra} other linked name${extra === 1 ? '' : 's'})` : '')
                    : ` (links: ${linkList(tf.linkedFunctions, options)})`;
                lines.push(`    ${tf.file}${linkDistance(tf)}${names}`);
            }
            if (pat.length > MAX_POSSIBLE) {
                lines.push(`    ... ${pat.length - MAX_POSSIBLE} more (${options.allHint || 'use --all'})`);
            } else if (!options.all && pat.some(tf => tf.nearestLink && tf.linkedFunctions.length > 1)) {
                lines.push(`    For all linked names, ${options.allHint || 'use --all'}.`);
            }
        }
        if (pa.length > 0) {
            const cut = !options.all && pa.length > 8 ? ` (${options.allHint || 'use --all'})` : '';
            lines.push(`  Functions: ${linkList(pa, options)}${cut}`);
        }
    }

    const notStaticallyLinked = result.notStaticallyLinked || [];
    if (notStaticallyLinked.length > 0) {
        lines.push('');
        lines.push(`No confirmed direct test link (${notStaticallyLinked.length}): ${notStaticallyLinked.join(', ')}`);
        lines.push('  Tests may reach these functions through callers. UCN does not measure runtime coverage.');
    }

    lines.push('');
    const pct = summary.totalAffected > 0
        ? Math.round(summary.staticallyLinkedFunctions / summary.totalAffected * 100)
        : 0;
    const totalTests = testCountText(summary.totalTests, summary.moreTests, summary.conditionalTests);
    const files = summary.totalTestFiles === 1 ? 'file' : 'files';
    let summaryLine = `Summary: ${summary.totalAffected} affected → ${summary.totalTestFiles} statically linked test ${files}${totalTests ? ` (${totalTests})` : ''}, ${summary.staticallyLinkedFunctions}/${summary.totalAffected} functions with direct test links (${pct}%)`;
    if (summary.possiblyAffected > 0) {
        summaryLine += ` · ${summary.possiblyAffected} possibly affected (unverified chains)`;
    }
    lines.push(summaryLine);

    // Conservation lines (root hop)
    const accountLines = formatAccountLines(result.account);
    if (accountLines.length > 0) {
        lines.push('');
        lines.push(...accountLines);
    }

    if (result.warnings?.length > 0) {
        lines.push('');
        for (const w of result.warnings) lines.push(`Note: ${w.message}`);
    }

    return lines.join('\n');
}

function formatAffectedTestsJson(result) {
    if (!result) {
        return JSON.stringify({ found: false, error: 'Function not found' }, null, 2);
    }
    return JSON.stringify(result, null, 2);
}

module.exports = {
    formatTrace,
    formatTraceJson,
    formatBlast,
    formatBlastJson,
    formatReverseTrace,
    formatReverseTraceJson,
    formatAffectedTests,
    formatAffectedTestsJson,
};
