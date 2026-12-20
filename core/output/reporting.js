/**
 * core/output/reporting.js - Stats/TOC/deadcode/entrypoints formatters
 */
const path = require('path');

const {
    lineRange,
    formatScopePath,
    dynamicImportsNote,
    formatFunctionSignature,
    formatClassSignature,
} = require('./shared');

const LIST_TEXT_LIMIT = 240;

function elideListText(value, limit = LIST_TEXT_LIMIT) {
    const text = String(value ?? '');
    if (text.length <= limit) return text;
    const kept = limit - 18;
    return `${text.slice(0, kept)}… [${text.length} chars]`;
}

/**
 * Format toc command output
 * @param {object} toc - TOC data
 * @param {object} [options] - Formatting options
 * @param {string} [options.detailedHint] - Custom hint text for non-detailed mode
 * @param {string} [options.uncertainHint] - Custom hint text for uncertain references
 */
function formatToc(toc, options = {}) {
    const lines = [];
    const t = toc.totals;
    lines.push(`PROJECT: ${t.files} files, ${t.lines} lines`);
    lines.push(`  ${t.functions} functions, ${t.classes} types (classes/interfaces/enums), ${t.state} state objects`);

    const meta = toc.meta || {};
    if (meta.filteredBy) {
        lines.push(`  Filtered by: --file=${meta.filteredBy} (${meta.matchedFiles} files matched)`);
        if (meta.emptyFiles) {
            lines.push(`  Note: ${meta.emptyFiles} file(s) have no detected symbols (may be generated or data files)`);
        }
    }
    const warnings = [];
    if (meta.dynamicImports) { const dn = dynamicImportsNote(meta.dynamicImports, meta); if (dn) warnings.push(dn); }
    if (meta.uncertain) warnings.push(`${meta.uncertain} uncertain reference(s)`);
    if (warnings.length) {
        const uncertainSuffix = meta.uncertain && options.uncertainHint ? ` — ${options.uncertainHint}` : '';
        lines.push(`  Note: ${warnings.join(', ')}${uncertainSuffix}`);
    }

    if (toc.summary) {
        if (toc.summary.topFunctionFiles?.length) {
            const hint = toc.summary.topFunctionFiles.map(f => `${f.file} (${f.functions})`).join(', ');
            lines.push(`  Most functions: ${hint}`);
        }
        if (toc.summary.topLineFiles?.length) {
            const hint = toc.summary.topLineFiles.map(f => `${f.file} (${f.lines})`).join(', ');
            lines.push(`  Largest files: ${hint}`);
        }
        if (toc.summary.entryFiles?.length) {
            lines.push(`  Entry points: ${toc.summary.entryFiles.join(', ')}`);
        }
    }

    lines.push('═'.repeat(60));
    const hasDetail = toc.files.some(f => f.symbols);
    for (const file of toc.files) {
        const parts = [`${file.lines} lines`];
        if (file.functions) parts.push(`${file.functions} fn`);
        if (file.classes) parts.push(`${file.classes} types`);
        if (file.state) parts.push(`${file.state} state`);

        if (hasDetail) {
            lines.push(`\n${file.file} (${parts.join(', ')})`);
            if (file.symbols) {
                for (const fn of file.symbols.functions) {
                    lines.push(`  ${lineRange(fn.startLine, fn.endLine)} ${elideListText(formatFunctionSignature(fn))}`);
                }
                for (const cls of file.symbols.classes) {
                    lines.push(`  ${lineRange(cls.startLine, cls.endLine)} ${elideListText(formatClassSignature(cls))}`);
                }
            }
        } else {
            lines.push(`  ${file.file} — ${parts.join(', ')}`);
        }
    }

    if (!hasDetail) {
        const hint = options.detailedHint || 'Use detailed=true to list all functions and classes.';
        lines.push(`\n${hint}`);
    }

    if (toc.hiddenFiles > 0) {
        const topHint = options.topHint || 'Use --top=N or --all to show more.';
        lines.push(`\n... and ${toc.hiddenFiles} more files. ${topHint}`);
    }

    return lines.join('\n');
}

/**
 * Format TOC data as JSON
 */
function formatTocJson(data) {
    const obj = {
        meta: data.meta || { complete: true, skipped: 0, dynamicImports: 0, uncertain: 0 },
        totals: data.totals,
        summary: data.summary,
        files: data.files
    };
    if (data.hiddenFiles > 0) obj.hiddenFiles = data.hiddenFiles;
    return JSON.stringify(obj);
}

/**
 * Format stats command output
 */
function formatStats(stats, options = {}) {
    const lines = [];
    lines.push('PROJECT STATISTICS');
    lines.push('═'.repeat(60));
    lines.push(`Root: ${stats.root}`);
    if (stats.truncated) {
        lines.push(`Files: ${stats.files} (truncated at ${stats.truncated.maxFiles} — use --max-files to increase)`);
    } else {
        lines.push(`Files: ${stats.files}`);
    }
    lines.push(`Symbols: ${stats.symbols}`);
    lines.push(`Last index build: ${stats.buildTime}ms (excludes cache I/O and query execution; reused from cache)`);

    lines.push('\nBy Language:');
    for (const [lang, info] of Object.entries(stats.byLanguage)) {
        lines.push(`  ${lang}: ${info.files} files, ${info.lines} lines, ${info.symbols} symbols`);
    }

    lines.push('\nBy Type:');
    for (const [type, count] of Object.entries(stats.byType)) {
        lines.push(`  ${type}: ${count}`);
    }

    if (stats.warnings) {
        lines.push(`\nWarnings: ${stats.warnings.count} file(s) failed to parse:`);
        for (const f of stats.warnings.failedFiles.slice(0, 10)) {
            lines.push(`  ${f}`);
        }
        if (stats.warnings.count > 10) {
            lines.push(`  ... and ${stats.warnings.count - 10} more`);
        }
    }

    if (stats.functions) {
        const top = options.top || 30;
        const shown = stats.functions.slice(0, top);
        lines.push(`\nFunctions by line count (top ${shown.length} of ${stats.functions.length}):`);
        for (const fn of shown) {
            const loc = `${fn.file}:${fn.startLine}`;
            lines.push(`  ${String(fn.lines).padStart(5)} lines  ${elideListText(fn.name, 100)}  (${loc})`);
        }
        if (stats.functions.length > top) {
            lines.push(`  ... ${stats.functions.length - top} more (${options.topHint || 'use --top=N to show more'})`);
        }
    }

    if (stats.hot) {
        const items = stats.hot.items || [];
        const total = stats.hot.total || items.length;
        const population = stats.hot.totalKind === 'raw-call-candidates'
            ? `${total} raw candidates`
            : `${total} called`;
        lines.push(`\nHottest functions (top ${items.length} of ${population}):`);
        if (stats.hot.budgetExhausted) {
            lines.push(`  Refinement budget reached after ${stats.hot.refined} of ${total} candidates ` +
                `(${stats.hot.work ?? stats.hot.refined} ${stats.hot.work !== undefined ? 'call records' : 'refinements'}): ` +
                'ranking approximate, counts exact; narrow with --in=<dir> for an exact list.');
        }
        if (items.length === 0) {
            lines.push('  (no inbound calls detected)');
        } else {
            for (const fn of items) {
                const loc = `${fn.file}:${fn.startLine}`;
                lines.push(`  ${String(fn.callCount).padStart(5)} calls  ${elideListText(fn.name, 100)}  (${loc})`);
                // MEDIUM-6: when the same name has multiple definitions across
                // files (e.g. test helpers vs. test fixtures both named `tmp`),
                // list the additional locations indented so the user knows
                // the count covers ambiguous resolution.
                if (Array.isArray(fn.locations) && fn.locations.length > 1) {
                    for (let i = 1; i < fn.locations.length; i++) {
                        const l = fn.locations[i];
                        lines.push(`         ↳ also defined at ${l.file}:${l.startLine}`);
                    }
                }
            }
            if (total > items.length) {
                lines.push(`  ... ${total - items.length} more (${options.topHint || 'use --top=N to show more'})`);
            }
        }
    }

    return lines.join('\n');
}

/**
 * Format project stats as JSON
 */
function formatStatsJson(stats) {
    return JSON.stringify(stats, null, 2);
}

/**
 * Format deadcode command output
 * @param {Array} results - Dead code results
 * @param {object} [options] - Formatting options
 * @param {string} [options.exportedHint] - Hint about exported symbols exclusion
 */
function formatDeadcode(results, options = {}) {
    if (results.length === 0 && !results.excludedDecorated &&
        !results.excludedExported && !results.excludedExternalContract &&
        !results.excludedRuntimeContract && !results.excludedConstructors && !results.pythonImplicitExportFiles &&
        !results.pythonDynamicExportFiles && !results.excludedDynamicDispatch && !results.excludedRequiredSlot &&
        results.projectKind !== 'application' && !results.computedDispatch?.count &&
        !results.reflection?.withheld && !results.reflection?.dynamicCount && !results.reflection?.literalCount &&
        !results.reflection?.withheldByTable?.length && !results.macroPaste?.withheld &&
        !results.macroPaste?.blind?.count && !results.macroRulesBlind?.count &&
        results.coverage?.complete !== false) {
        return 'No dead code found.';
    }

    const lines = [];
    const top = options.top > 0 ? options.top : 0;
    const showing = top > 0 ? results.slice(0, top) : results;
    const hidden = results.length - showing.length;

    if (results.length > 0) {
        if (hidden > 0) {
            lines.push(`Dead code: ${results.length} unused symbol(s) (showing ${showing.length})\n`);
        } else {
            lines.push(`Dead code: ${results.length} unused symbol(s)\n`);
        }
    } else {
        lines.push('Dead code: 0 unused symbol(s)\n');
    }

    let currentFile = null;
    for (const item of showing) {
        if (item.file !== currentFile) {
            currentFile = item.file;
            lines.push(item.file);
        }
        const exported = item.isExported ? ' [exported]' : '';
        // Surface decorators/annotations — structural hint that a framework may invoke this
        const hints = [];
        if (item.decorators && item.decorators.length > 0) {
            hints.push(...item.decorators.map(d => `@${d}`));
        }
        if (item.annotations && item.annotations.length > 0) {
            hints.push(...item.annotations.map(a => `@${a}`));
        }
        const hintStr = hints.length > 0 ? ` [has ${hints.join(', ')}]` : '';
        // Interface/trait member declarations: unreferenced is true, but
        // deleting one changes the contract, not dead logic — say so.
        const declStr = item.declaredOn
            ? ` [declared on ${item.declaredOn.kind} ${item.declaredOn.name} — contract surface, not executable code]`
            : '';
        // Revealed under --include-exported: mark as external-reachable, not dead.
        const extStr = item.externalContract
            ? ' [reachable via out-of-tree base — external contract, not dead]'
            : '';
        // The only references are the symbol's own recursion (fix #253c).
        const recStr = item.selfRecursive ? ' [only self-references — recursive]' : '';
        const displayName = elideListText(
            item.className ? `${item.className}.${item.name}` : item.name,
            120,
        );
        lines.push(`  ${lineRange(item.startLine, item.endLine)} ${displayName} (${item.type})${exported}${hintStr}${declStr}${extStr}${recStr}`);
    }

    if (hidden > 0) {
        lines.push(`\n${hidden} more result(s) not shown. ${options.topHint ||
            `Use --top=${results.length} or --all to see all.`}`);
    }

    // Show counts of excluded items with expansion hints
    if (results.length === 0) {
        lines.push('No dead code found.');
    }
    if (results.excludedDecorated > 0) {
        const decoratedHint = options.decoratedHint || `${results.excludedDecorated} decorated/annotated symbol(s) hidden (framework-registered). Use --include-decorated to include them.`;
        lines.push(`\n${decoratedHint}`);
    }
    if (results.excludedExported > 0) {
        const exportedHint = options.exportedHint || `${results.excludedExported} exported symbol(s) excluded from the audit (public API may have external callers). Use --include-exported to audit them.`;
        lines.push(`\n${exportedHint}`);
    }
    if (results.excludedExternalContract > 0) {
        const extHint = options.externalContractHint || `${results.excludedExternalContract} symbol(s) hidden (override an out-of-tree base class — reachable via external contract, not dead). Use --include-exported to include them.`;
        lines.push(`\n${extHint}`);
    }
    if (results.excludedRuntimeContract > 0) {
        lines.push(`\n${results.excludedRuntimeContract} runtime callback(s) hidden (language/runtime registrations, not dead).`);
    }
    if (results.excludedConstructors > 0) {
        lines.push(`\n${results.excludedConstructors} constructor(s) not listed: a constructor belongs to its type's allocation protocol, so the type is audited instead.`);
    }
    if (results.pythonImplicitExportFiles > 0) {
        lines.push(`\nPython public-surface rule active in ${results.pythonImplicitExportFiles} file(s) without __all__: top-level non-underscore names are treated as externally reachable.`);
    }
    if (results.pythonDynamicExportFiles > 0) {
        lines.push(`\n${results.pythonDynamicExportFiles} Python file(s) have a dynamic __all__. Other projects may import names that cannot be confirmed as exports here.`);
    }
    if (results.excludedDynamicDispatch > 0) {
        lines.push(`\n${results.excludedDynamicDispatch} registry member(s) hidden because a matching computed dispatch (registry[key]()) may invoke them.`);
    }
    if (results.excludedRequiredSlot > 0) {
        lines.push(`\n${results.excludedRequiredSlot} member(s) withheld: required by an interface, abstract class or trait of the project, overridden by a descendant that says so, or matching a project interface or protocol by shape. Removing one can break a type.`);
    }
    if (results.projectKind === 'application') {
        lines.push('\nProject kind: application (.ucn.json). Exported symbols are audited; contracts, registrations and reflection still withhold.');
    }
    if (results.computedDispatch?.count > 0) {
        lines.push(`\nWARNING: ${results.computedDispatch.count} computed dispatch call(s) in ${results.computedDispatch.fileCount} file(s). Dead-code results are review candidates; runtime-selected members may not have a named static edge.`);
    }
    if (results.reflection?.literalCount > 0) {
        lines.push(`\n${results.reflection.literalCount} literal reflection use(s) name ${results.reflection.names.length} member spelling(s); matching symbols were withheld from deletion candidates.`);
    }
    if (results.reflection?.withheld > 0) {
        const byPattern = results.reflection.withheldByPattern || [];
        const sample = byPattern.slice(0, 5).map(w => `\`${w.pattern}\`${w.namespaceOf ? ` in the module namespace of ${w.namespaceOf}` : ''} (${w.count})`).join(', ');
        lines.push(`\n${results.reflection.withheld} candidate(s) withheld by reflection pattern: ${sample}${byPattern.length > 5 ? ', ...' : ''}. A reflective access builds these member names at runtime.`);
    }
    if (results.reflection?.dynamicCount > 0) {
        lines.push(`\nWARNING: ${results.reflection.dynamicCount} dynamic reflection use(s) have no static member spelling. Dead-code results remain review candidates because runtime-selected members cannot be attributed.`);
    }
    if (results.reflection?.withheldByTable?.length > 0) {
        lines.push('\nConservatively withheld: exact string literals in a file with dynamic reflection (flow to the reflection call is unproven):');
        for (const site of results.reflection.withheldByTable) {
            lines.push(`  ${site.name}: named in possible reflection table ${site.file}:${site.line}`);
        }
    }
    if (results.macroPaste) {
        const m = results.macroPaste;
        if (m.withheld > 0) {
            const sample = m.withheldNames.slice(0, 3)
                .map(w => `${w.name} (${w.macro} at ${w.file}:${w.line})`).join(', ');
            lines.push(`\n${m.withheld} candidate(s) withheld: a token-pasting macro whose expansions are not all visible could produce the name - ${sample}${m.withheld > 3 ? ', ...' : ''}.`);
        }
        if (m.blind?.count > 0) {
            lines.push(`\nWARNING: ${m.blind.count} token-pasting macro dispatch invocation(s) in ${m.blind.fileCount} file(s) could not be expanded; names they produce are unattributed (${m.blind.files.slice(0, 3).join(', ')}).`);
        }
    }
    if (results.macroRulesBlind?.count > 0) {
        const b = results.macroRulesBlind;
        lines.push(`\nWARNING: ${b.count} macro_rules! invocation(s) in ${b.fileCount} file(s) could not be expanded; calls and definitions they generate are unattributed (${b.files.slice(0, 3).join(', ')}).`);
    }
    if (results.coverage?.complete === false) {
        const c = results.coverage;
        const reasonText = Object.entries(c.reasons || {})
            .map(([reason, count]) => `${count} ${reason}`)
            .join(', ');
        if (c.claimsWithdrawn) {
            lines.push(`\nWARNING: dead-code claims withdrawn because source coverage is incomplete (${reasonText || 'unknown gap'}).`);
        } else {
            lines.push(`\nWARNING: source coverage is incomplete (${reasonText || 'unknown gap'}); ${c.suppressedMatched || 0} candidate name(s) found in skipped source were suppressed.`);
        }
    }

    if (lines.length === 0) {
        return 'No dead code found.';
    }

    return lines.join('\n');
}

/**
 * Format deadcode command output - JSON
 */
function formatDeadcodeJson(results) {
    const { formatSymbolHandle } = require('../shared');
    // Under --limit the handler slices the array and attaches the full-set
    // size (fix #242) — the payload itself must say it is truncated.
    const li = results.limitInfo;
    return JSON.stringify({
        meta: {
            command: 'deadcode',
            count: results.length,
            ...(li && { total: li.total, truncated: true }),
        },
        data: {
            count: results.length,
            ...(li && { total: li.total, truncated: true }),
            ...(results.excludedExported > 0 && { excludedExported: results.excludedExported }),
            ...(results.excludedDecorated > 0 && { excludedDecorated: results.excludedDecorated }),
            ...(results.excludedExternalContract > 0 && { excludedExternalContract: results.excludedExternalContract }),
            ...(results.excludedRuntimeContract > 0 && { excludedRuntimeContract: results.excludedRuntimeContract }),
            ...(results.excludedConstructors > 0 && { excludedConstructors: results.excludedConstructors }),
            ...(results.pythonImplicitExportFiles > 0 && { pythonImplicitExportFiles: results.pythonImplicitExportFiles }),
            ...(results.pythonDynamicExportFiles && { pythonDynamicExportFiles: results.pythonDynamicExportFiles }),
            ...(results.excludedDynamicDispatch > 0 && { excludedDynamicDispatch: results.excludedDynamicDispatch }),
            ...(results.excludedRequiredSlot > 0 && { excludedRequiredSlot: results.excludedRequiredSlot }),
            ...(results.projectKind === 'application' && { projectKind: results.projectKind }),
            ...(results.computedDispatch?.count > 0 && { computedDispatch: results.computedDispatch }),
            ...(results.reflection?.count > 0 && { reflection: results.reflection }),
            ...(results.macroPaste && { macroPaste: results.macroPaste }),
            ...(results.macroRulesBlind && { macroRulesBlind: results.macroRulesBlind }),
            ...(results.coverage?.complete === false && { coverage: results.coverage }),
            symbols: results.map(item => {
                const handleSym = { ...item, relativePath: item.relativePath || item.file };
                const handle = formatSymbolHandle(handleSym);
                return {
                    name: item.name,
                    type: item.type,
                    file: item.file,
                    startLine: item.startLine,
                    endLine: item.endLine,
                    ...(item.className && { className: item.className }),
                    ...(handle && { handle }),
                    ...(item.isExported && { isExported: true }),
                    ...(item.decorators && item.decorators.length > 0 && { decorators: item.decorators }),
                    ...(item.annotations && item.annotations.length > 0 && { annotations: item.annotations }),
                    ...(item.declaredOn && { declaredOn: item.declaredOn }),
                    ...(item.externalContract && { externalContract: true }),
                    ...(item.selfRecursive && { selfRecursive: true })
                };
            }),
        },
    }, null, 2);
}

/**
 * Format entrypoints command output (text)
 */
function formatEntrypoints(results, options = {}) {
    if (!results || results.length === 0) {
        return 'No framework entry points detected.';
    }

    const lines = [];
    lines.push(`Framework Entry Points: ${results.length} detected\n`);

    // Group by type
    const byType = new Map();
    for (const ep of results) {
        if (!byType.has(ep.type)) byType.set(ep.type, []);
        byType.get(ep.type).push(ep);
    }

    const typeLabels = {
        http: 'HTTP Routes',
        cli: 'CLI Handlers',
        di: 'Dependency Injection',
        jobs: 'Job Schedulers',
        test: 'Test Fixtures',
        runtime: 'Runtime Entry Points',
        ui: 'UI Handlers',
        events: 'Event Handlers',
    };

    let itemNum = 0;
    for (const [type, entries] of byType) {
        const label = typeLabels[type] || type;
        lines.push(`${label} (${entries.length}):`);

        let currentFile = null;
        for (const ep of entries) {
            if (ep.file !== currentFile) {
                currentFile = ep.file;
                lines.push(`  ${ep.file}`);
            }
            itemNum++;
            const evidence = ep.evidence.join(', ');
            // Evidence can end with "registered at routes.js:14". Keep
            // the definition's line separate from that file location.
            const gap = Math.max(1, 40 - ep.name.length - ep.framework.length - evidence.length);
            lines.push(`    [${itemNum}] ${ep.name} (${ep.framework}) — ${evidence}${' '.repeat(gap)}:${ep.line}`);
        }
        lines.push('');
    }

    return lines.join('\n').trimEnd();
}

/**
 * Format entrypoints command output (JSON)
 */
function formatEntrypointsJson(results) {
    // Under --limit the handler slices the array and attaches the full-set
    // size (fix #247, the deadcode #242 shape) — meta.total must describe
    // the FULL set, with `truncated` saying the list below is a prefix.
    const li = results.limitInfo;
    return JSON.stringify({
        meta: {
            count: results.length,
            total: li ? li.total : results.length,
            ...(li && { truncated: true }),
        },
        data: {
            entrypoints: results.map(ep => {
                const handle = ep.line && ep.name && ep.name !== '<anonymous>'
                    ? `${ep.file}:${ep.line}:${ep.name}` : null;
                return {
                    name: ep.name,
                    file: ep.file,
                    line: ep.line,
                    ...(handle && { handle }),
                    type: ep.type,
                    framework: ep.framework,
                    patternId: ep.patternId,
                    evidence: ep.evidence,
                    ...(ep.registeredAt && { registeredAt: ep.registeredAt }),
                    confidence: ep.confidence,
                };
            }),
        }
    }, null, 2);
}

/**
 * formatOrient — one-screen cold-repo orientation.
 */
function formatOrient(result, options = {}) {
    const lines = [];
    // The title names the project (fix #343); the absolute root is the
    // caller's own argument and `--sections=stats` prints it in full.
    const projectName = path.basename(String(result.root || '')) || String(result.root || '');
    lines.push(`PROJECT ORIENTATION — ${projectName}${result.scope ? ` (scoped to ${result.scope})` : ''}`);
    lines.push('═'.repeat(60));

    // Size + language mix (percent by symbols, largest first)
    const langs = Object.entries(result.byLanguage || {})
        .map(([lang, v]) => ({ lang, symbols: v.symbols || 0 }))
        .sort((a, b) => b.symbols - a.symbols || (a.lang < b.lang ? -1 : a.lang > b.lang ? 1 : 0));
    const totalSym = result.symbols || 1;
    const langStr = langs
        .map(l => `${l.lang} ${Math.round((l.symbols / totalSym) * 100)}%`)
        .join(', ');
    lines.push(`${result.files} files · ${result.symbols} symbols · ` +
        `language mix by symbols: ${langStr || 'none'}`);
    lines.push('');

    const map = result.navigation;
    if (result.entrypoints) {
        const byType = result.entrypoints.byType
            .map(t => `${t.type} ${t.count}`).join(', ');
        lines.push(`ENTRY POINTS: ${result.entrypoints.total}${byType ? ` — ${byType}` : ''}`);
    } else {
        lines.push('ENTRY POINTS: (detection unavailable)');
    }
    const scope = map?.excludeTests ? ' excluding test paths' : '';
    if (map?.entryFiles.length) {
        lines.push(`  Entry files (${map.entryFiles.length} of ${map.entryFileCount}) · direct dependencies${scope}`);
        for (const entry of map.entryFiles) {
            const location = entry.count === 1 ? entry.handle || `${entry.file}:${entry.line}`
                : `${entry.file} · ${entry.count} entries`;
            lines.push(`  ${formatScopePath(location)} · ${entry.dependencies} file${entry.dependencies === 1 ? '' : 's'}`);
        }
    }
    if (map?.shared.length) {
        lines.push('');
        lines.push(`SHARED DEPENDENCIES (${map.shared.length} of ${map.sharedCount}) · direct dependents${scope}`);
        for (const dep of map.shared) {
            const entries = dep.fromEntries.length > 2
                ? `${dep.fromEntries.length} of ${map.entryFiles.length} entry files shown`
                : dep.fromEntries.map(file => formatScopePath(file)).join(', ');
            lines.push(`  ${formatScopePath(dep.file)} · ${dep.dependents} files${dep.fromEntries.length ? ' including ' + entries : ''}`);
        }
    }
    lines.push('');

    if (result.dirs?.length) {
        lines.push('TOP DIRS (by symbols):');
        const width = Math.max(...result.dirs.map(d => d.dir.length));
        for (const d of result.dirs) {
            lines.push(`  ${d.dir.padEnd(width)}  ${d.symbols} symbols · ${d.files} file(s)`);
        }
        lines.push('');
    }

    if (result.hot?.deferred) {
        lines.push(`HOT ranking deferred · ${options.rankingHint || 'ucn repo --top=8'} for production call counts`, '');
    } else if (result.hot?.items?.length) {
        const scope = result.hot.production ? 'production functions' : 'functions';
        const population = result.hot.totalKind === 'raw-call-candidates'
            ? `${result.hot.total} raw candidates`
            : result.hot.total;
        const budgetNote = !result.hot.budgetExhausted ? ''
            : result.hot.maxRefine !== undefined
                ? `; refinement budget ${result.hot.maxRefine} reached — ranking approximate, exact list: ucn repo --sections=stats --hot`
                : `; refinement budget reached after ${result.hot.refined} of ${result.hot.total} candidates (${result.hot.work} call records) — ranking approximate, narrow with --in=<dir> for an exact list`;
        const items = result.hot.items;
        lines.push(`HOT (most-called ${scope}, top ${items.length} of ${population}${budgetNote}):`);
        for (const h of items) {
            const label = h.className ? `${h.className}.${h.name}` : h.name;
            lines.push(`  ${label} — ${h.callCount} call(s) · ${h.file}:${h.line}`);
        }
        lines.push('');
    }

    const bs = result.trust?.blindSpots || {};
    const bsParts = [];
    if (bs.dynamicImports) {
        const note = dynamicImportsNote(bs.dynamicImports, {
            projectLanguage: result.projectLanguage || result.trust?.projectLanguage,
        });
        if (note) bsParts.push(note);
    }
    if (bs.evalCalls) bsParts.push(`${bs.evalCalls} eval`);
    if (bs.reflection) bsParts.push(`${bs.reflection} reflection`);
    if (bs.computedDispatch) bsParts.push(`${bs.computedDispatch} computed dispatch`);
    if (bs.parseFailures) bsParts.push(`${bs.parseFailures} parse failure(s)`);
    if (bs.parseRecoveries) bsParts.push(`${bs.parseRecoveries} parser-recovery file(s)`);
    if (bs.unsupportedSources) bsParts.push(`${bs.unsupportedSources} unsupported source file(s)`);
    if (bs.skippedSources) bsParts.push(`${bs.skippedSources} skipped source path(s)`);
    lines.push(`TRUST: ${result.trust?.level || 'UNKNOWN'}${bsParts.length ? ' — ' + bsParts.join(', ') : ''}  (${options.healthHint || 'ucn repo --sections=health --deep for detail'})`);
    if (result.unsupportedSources?.count > 0) {
        const languages = Object.entries(result.unsupportedSources.languages || {})
            .map(([language, count]) => `${language} ${count}`)
            .join(', ');
        lines.push(`SKIPPED SOURCE: ${result.unsupportedSources.count} file(s)${languages ? ` (${languages})` : ''} — use grep/ripgrep plus a language-native analyzer.`);
    }
    if (result.skippedSources?.count > 0) {
        const reasons = Object.entries(result.skippedSources.reasons || {})
            .map(([reason, count]) => `${reason} ${count}`).join(', ');
        const unsearchable = result.skippedSources.unsearchable || 0;
        lines.push(`SKIPPED SOURCE: ${result.skippedSources.count} path(s) not indexed${reasons ? ` (${reasons})` : ''} — ` +
            (unsearchable > 0
                ? `${unsearchable} could not be searched, so no caller account is complete.`
                : 'searched as text for each name; an occurrence there is listed, not analyzed.'));
    }
    lines.push('');

    const next = options.nextHints
        ? options.nextHints(result)
        : [
            ...(map?.dependencyFile ? [`ucn deps ${map.dependencyFile} --depth=1`]
                : result.suggest ? [`ucn show ${result.suggest}`] : []),
            'ucn repo --sections=files --detailed',
            'ucn repo --sections=stats --hot --top=20',
            'ucn repo --sections=health --deep',
        ];
    lines.push(`Next: ${next.join(' · ')}`);

    return lines.join('\n');
}

function formatOrientJson(result) {
    return JSON.stringify({
        meta: {
            command: 'orient',
            files: result.files,
            symbols: result.symbols,
            trust: result.trust?.level ?? null,
        },
        data: result,
    }, null, 2);
}

module.exports = {
    formatToc,
    formatTocJson,
    formatOrient,
    formatOrientJson,
    formatStats,
    formatStatsJson,
    formatDeadcode,
    formatDeadcodeJson,
    formatEntrypoints,
    formatEntrypointsJson,
};
