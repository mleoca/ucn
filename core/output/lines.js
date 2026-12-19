/**
 * core/output/lines.js - grep-shaped and raw output modes (fix #341).
 *
 * `--lines`: one `path:line:text` record per line — the `grep -n` shape — so
 * `ucn` composes with head/cut/xargs and reads like the tool agents already
 * reach for in a shell. Everything that is not a record (ACCOUNT/CONTRACT
 * lines, disambiguation, notes) follows the records as `# ` comment lines:
 * the CLI routes those to stderr, MCP keeps them in its single text block.
 * Records outside the confirmed tier carry a trailing `\t# tag`, so the
 * `path:line:` prefix stays parseable while the tier stays visible.
 *
 * `--raw` (source): the code text and nothing else — no header, no gutter —
 * so an agent can extract pristine text for an exact-string edit.
 */
'use strict';

const { CALLABLE_SYMBOL_KINDS } = require('../shared');
const { CANONICAL_COMMANDS, FLAG_APPLICABILITY, formatSurfaceMessage } = require('../registry');
const { formatAccountLines, formatCalleeAccountLine } = require('./analysis');
const { referenceEdgeSuffix } = require('./shared');

// The commands that take `lines`: the registry's applicability.
const LINES_COMMANDS = new Set(CANONICAL_COMMANDS.filter(command => FLAG_APPLICABILITY[command].includes('lines')));

function record(pathLike, line, text, tag = '') {
    // One record per line is the contract: a multi-line signature or a
    // wrapped call expression folds onto one line, and the source line's
    // indentation is dropped (a locate result needs the text, `--raw` has
    // the layout).
    const body = String(text == null ? '' : text).replace(/\s*\n\s*/g, ' ').trim();
    // Keep unusual filenames from becoming notes or extra physical records.
    let file = String(pathLike).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
    if (file.startsWith('# ')) file = './' + file;
    const tagText = String(tag || '').replace(/\s+/g, ' ').trim();
    return `${file}:${line == null ? 0 : line}:${body}${tagText ? `\t# ${tagText}` : ''}`;
}

function commentLines(text) {
    return String(text || '').split(/\r?\n/).filter(Boolean).map(line => `# ${line}`);
}

function signatureOf(symbol) {
    const owner = symbol.className ? `${symbol.className}.` : '';
    const callable = CALLABLE_SYMBOL_KINDS.has(symbol.type) || symbol.params != null;
    // A multi-line parameter list folds onto one line and drops the trailing
    // comma the source may carry before its closing paren.
    const params = String(symbol.params || '').replace(/\s*\n\s*/g, ' ').replace(/,\s*$/, '');
    return callable ? `${owner}${symbol.name}(${params})` : `${owner}${symbol.name}`;
}

function pathOf(entry) {
    return entry.relativePath || entry.file || '';
}

function unverifiedTag(entry) {
    const reason = entry.reason || 'unverified';
    const via = entry.dispatchVia ? ` via ${entry.dispatchVia}` : '';
    return `unverified: ${reason}${via}`;
}

function accountComments(account) {
    if (!account) return [];
    return [].concat(formatAccountLines(account) || [])
        .join('\n').split('\n').filter(Boolean).map(line => `# ${line}`);
}

function findRecords(result) {
    const out = [];
    const notes = [];
    if (Array.isArray(result)) {
        for (const symbol of result) {
            out.push(record(pathOf(symbol), symbol.startLine, signatureOf(symbol), symbol.type));
            if (symbol.nameLine && symbol.nameLine !== symbol.startLine) {
                notes.push(`# ${record(pathOf(symbol), symbol.startLine, symbol.name)} starts at the declaration; name token at line ${symbol.nameLine} (usages reports the token line).`);
            }
        }
    } else if (result && Array.isArray(result.types)) {
        for (const type of result.types) {
            out.push(record(pathOf(type), type.startLine ?? type.line, type.name, type.type || type.kind));
        }
    }
    return { records: out, notes };
}

function usagesRecords(result) {
    const out = [];
    const notes = [];
    const byLine = new Map();
    for (const usage of Array.isArray(result) ? result : []) {
        const kind = usage.isDefinition ? 'definition' : (usage.usageType || 'reference');
        const key = `${pathOf(usage)}\0${usage.line}`;
        if (!byLine.has(key)) byLine.set(key, { usage, kinds: new Set(), count: 0 });
        const row = byLine.get(key);
        row.kinds.add(kind);
        row.count++;
    }
    for (const { usage, kinds, count } of byLine.values()) {
        const tags = [...kinds].filter(kind => kind !== 'call');
        if (kinds.has('call') && tags.length) tags.unshift('call');
        if (count > 1) tags.push(`${count} occurrences`);
        out.push(record(pathOf(usage), usage.line, usage.content, tags.join('; ')));
    }
    const counts = result && result.summaryCounts;
    if (counts && counts.hiddenTestUsages > 0) {
        notes.push(`# ${counts.hiddenTestUsages} test-file usage(s) hidden by default (--include-tests)`);
    }
    return { records: out, notes };
}

function searchRecords(result) {
    const out = [];
    const notes = [];
    // Structural search (--type=...) returns { meta, results: [{file, line,
    // name, kind, receiver, params?}] }; text search returns file groups.
    if (result && !Array.isArray(result) && Array.isArray(result.results)) {
        for (const item of result.results) {
            const text = item.params != null ? `${item.name}(${item.params})` : item.name;
            const decorators = (item.decorators || []).map(d => `@${String(d).replace(/^@/, '')}`).join(', ');
            const tag = [item.kind || item.type, decorators].filter(Boolean).join('; ');
            out.push(record(item.file, item.line, text, tag));
        }
        const meta = result.meta;
        if (meta?.query?.unused) {
            notes.push(...commentLines(require('./search').unusedSearchNote()));
        }
        if (meta && meta.totalMatched > meta.shown) {
            notes.push(`# ${meta.totalMatched - meta.shown} more match(es) (--limit=N / --all)`);
        }
        return { records: out, notes };
    }
    for (const item of Array.isArray(result) ? result : []) {
        if (Array.isArray(item.matches)) {
            for (const match of item.matches) out.push(record(item.file, match.line, match.content));
        } else if (item.file != null && item.line != null) {
            const text = item.content != null ? item.content : signatureOf(item);
            out.push(record(pathOf(item), item.line, text, item.type || item.kind));
        }
    }
    const meta = result && result.meta;
    if (meta?.hiddenTestFiles > 0) {
        notes.push(`# ${meta.hiddenTestFiles} test file(s) hidden by default (--include-tests)`);
    }
    if (meta && meta.truncatedMatches > 0) {
        notes.push(`# ${meta.truncatedMatches} more match(es) omitted by --top/--limit`);
    }
    return { records: out, notes };
}

function pushCallableReferences(out, sites) {
    for (const site of sites || []) {
        out.push(record(site.file, site.line, site.expression,
            `${site.tier} callable reference: ${site.referenceUse}${site.referenceConsumer ? ' to ' + site.referenceConsumer : ''}`));
    }
}

function callerRecords(context) {
    const out = [];
    pushCallableReferences(out, context.callableReferences);
    for (const caller of context.callers || []) {
        const tag = caller.tier && caller.tier !== 'confirmed' ? unverifiedTag(caller) : '';
        out.push(record(pathOf(caller), caller.line, caller.content, tag));
    }
    for (const caller of context.unverifiedCallers || []) {
        out.push(record(pathOf(caller), caller.line, caller.content, unverifiedTag(caller)));
    }
    return out;
}

function showRecords(result, params = {}) {
    const out = [];
    const notes = [];
    const context = result && result.context;
    // Only an EXPLICIT --sections selects the band: the resolved defaults
    // (summary, callers, callees) would mix callee records into a caller
    // listing and skew `cut -d: -f1 | sort | uniq -c`.
    const explicit = (Array.isArray(params.sections) ? params.sections : String(params.sections || '').split(','))
        .map(s => String(s).trim().toLowerCase()).filter(Boolean);
    const selected = new Set(explicit.length > 0 ? explicit : ['callers']);
    if (context) {
        if (selected.has('callers')) out.push(...callerRecords(context));
        if (selected.has('callees')) {
            for (const callee of context.callees || []) {
                const count = callee.callCount > 1 ? ` x${callee.callCount}` : '';
                const references = referenceEdgeSuffix(callee, callee.callCount);
                out.push(record(pathOf(callee), callee.startLine, signatureOf(callee), `callee${count}${references}`));
            }
            for (const callee of context.unverifiedCallees || []) {
                for (const site of callee.sites || []) {
                    out.push(record(pathOf(context), site, callee.name, `${unverifiedTag(callee)}; callee`));
                }
            }
        }
        notes.push(...accountComments(context.meta && context.meta.account));
        if (context.meta && context.meta.calleeAccount && selected.has('callees')) {
            notes.push(`# ${formatCalleeAccountLine(context.meta.calleeAccount)}`);
        }
        // --top slices the confirmed arrays independently. Unverified sites
        // and the separate callable-reference band stay in the listing.
        if (selected.has('callers') && context.meta?.callerTotal > context.callers?.length) {
            notes.push(`# ${context.meta.callerTotal - context.callers.length} confirmed caller site(s) omitted by --top`);
        }
        if (selected.has('callees') && context.meta?.calleeTotal > context.callees?.length) {
            notes.push(`# ${context.meta.calleeTotal - context.callees.length} confirmed callee(s) omitted by --top`);
        }
    }
    if (result && result.target && result.target.alternatives && result.target.alternatives.length > 0) {
        notes.push(`# ${result.target.alternatives.length + 1} definitions; using ${result.target.handle || result.target.file}. Pass a file:line:name handle to pin another.`);
    }
    return { records: out, notes };
}

function impactRecords(result) {
    const out = [];
    const notes = [];
    if (!result) return { records: out, notes };
    if (Array.isArray(result.functions)) {
        for (const fn of result.functions) {
            out.push(...callerRecords(fn));
            notes.push(...accountComments(fn.account));
        }
        for (const fn of result.deletedFunctions || []) {
            for (const site of fn.remainingCallSites || []) {
                out.push(record(pathOf(site), site.line, site.content, 'unverified: deleted-target-name-match'));
            }
        }
        for (const symbol of [...(result.symbols || []), ...(result.newSymbols || []), ...(result.deletedSymbols || [])]) {
            out.push(record(symbol.relativePath, symbol.startLine, symbol.name, `${symbol.type} declaration change`));
            if (symbol.impact) {
                const nested = impactRecords(symbol.impact);
                out.push(...nested.records);
                notes.push(...nested.notes);
            }
            for (const site of symbol.remainingReferences || []) {
                out.push(record(site.file, site.line, site.expression, 'unverified: deleted-target-name-match'));
            }
        }
        const summary = result.summary || {};
        notes.push(`# Diff: ${summary.modifiedFunctions || 0} modified, ${summary.newFunctions || 0} new, ${summary.deletedFunctions || 0} deleted functions; ${(result.moduleLevelChanges || []).length} file(s) with module-level changes.`);
        if (result.nonSourcePaths) notes.push(`# ${result.nonSourcePaths} changed path(s) outside supported source files not analyzed.`);
        if (result.untrackedPaths) notes.push(`# ${result.untrackedPaths} untracked source file(s) included as whole-file additions.`);
        return { records: [...new Set(out)], notes };
    }
    for (const group of result.byFile || []) {
        for (const site of group.sites || []) {
            const tag = site.tier && site.tier !== 'confirmed' ? unverifiedTag(site) : '';
            out.push(record(group.file, site.line, site.expression, tag));
        }
    }
    for (const site of result.unverifiedSites || []) {
        out.push(record(pathOf(site), site.line, site.content || site.expression, unverifiedTag(site)));
    }
    pushCallableReferences(out, result.callableReferences);
    if (result.propertyAccesses) {
        const accesses = result.propertyAccesses;
        for (const group of accesses.byFile || []) {
            for (const access of group.sites || []) {
                out.push(record(group.file, access.line, access.expression, `property-access: ${access.accessKind || 'access'}${Number.isInteger(access.column) ? `, column ${access.column + 1}` : ''}`));
            }
        }
        for (const access of accesses.unverifiedSites || []) {
            out.push(record(pathOf(access), access.line, access.expression, `${unverifiedTag(access)}; property-access: ${access.accessKind || 'access'}${Number.isInteger(access.column) ? `, column ${access.column + 1}` : ''}`));
        }
        notes.push(`# PROPERTY ACCESS SITES: ${accesses.confirmedCount} confirmed, ${accesses.unverifiedCount} unverified, ${accesses.excluded?.total || 0} other-target (separate from caller ACCOUNT).`);
    }
    if (result.typeReferences) {
        const refs = result.typeReferences;
        const where = site => `type-reference: ${site.kind || 'type'}${Number.isInteger(site.column) ? `, column ${site.column + 1}` : ''}`;
        for (const group of refs.byFile || []) {
            for (const site of group.sites || []) {
                out.push(record(group.file, site.line, site.expression, where(site)));
            }
        }
        for (const site of refs.unverifiedSites || []) {
            out.push(record(pathOf(site), site.line, site.expression, `unverified: ${site.reason}; ${where(site)}`));
        }
        notes.push(`# TYPE REFERENCE SITES: ${refs.confirmedCount} confirmed, ${refs.unverifiedCount} unverified, ${refs.excluded?.total || 0} excluded (separate from caller ACCOUNT).`);
    }
    notes.push(...accountComments(result.account));
    for (const warning of result.warnings || []) notes.push(...commentLines(warning.message));
    if (result.scopeWarning?.hint) notes.push(...commentLines(result.scopeWarning.hint));
    if (result.shownCallSites < result.totalCallSites) {
        notes.push(`# ${result.totalCallSites - result.shownCallSites} more confirmed call site(s) omitted by --top/--limit`);
    }
    return { records: out, notes };
}

/**
 * Render a public command result as grep-shaped records followed by `# `
 * comment lines. Returns '' when the command has nothing to list.
 */
function formatPublicLines(command, result, params = {}, execution = {}) {
    let shaped;
    switch (command) {
        case 'find': shaped = findRecords(result); break;
        case 'usages': shaped = usagesRecords(result); break;
        case 'search': shaped = searchRecords(result); break;
        case 'show': shaped = showRecords(result, params); break;
        case 'impact': shaped = impactRecords(result); break;
        default: return null;
    }
    const lines = [...shaped.records, ...shaped.notes];
    if (execution.note) lines.push(...commentLines(execution.note));
    return lines.map(line => line.startsWith('# ')
        ? commentLines(formatSurfaceMessage(line.slice(2), execution.surface)).join('\n') : line).join('\n');
}

/**
 * Render a `source` result as the code text alone.
 */
function formatPublicRaw(result, execution = {}) {
    let code = '';
    if (result && Array.isArray(result.lines)) code = result.lines.join('\n');
    else if (result && Array.isArray(result.entries)) {
        code = result.entries.map(entry => entry.code == null ? '' : String(entry.code)).join('\n\n');
    } else if (result && typeof result.code === 'string') code = result.code;
    // A note (the same-name disambiguation, a hidden-section warning) must
    // not vanish in raw mode. Code lines are never reinterpreted, so it
    // cannot ride inside the text: the CLI prints `execution.note` to stderr
    // itself (see emitCliText); the single-block surfaces get it appended as
    // one trailing `# ` line after the code.
    if (execution.note && execution.surface !== 'cli') {
        return `${code.replace(/\n$/, '')}\n${commentLines(execution.note).join('\n')}`;
    }
    return code;
}

/**
 * A line listing cut to `limit` characters: the records that fit, in their
 * order, then every comment line, then one `# truncated` line counting the
 * records left out. A record is never cut and a comment line is never
 * dropped: the accounting still describes the whole answer. Null when the
 * listing has no record to drop or when not one record fits beside the
 * comment lines. `allowNoRows` may return no rows, but still keeps every
 * comment; if that cannot fit, it explicitly withholds the whole answer.
 */
function budgetLineListing(text, limit, surface = 'cli', { allowNoRows = false } = {}) {
    const lines = String(text).split('\n').filter(line => line !== '');
    const records = lines.filter(line => !line.startsWith('# '));
    const comments = lines.filter(line => line.startsWith('# '));
    if (records.length === 0 && !allowNoRows) return null;
    const advice = surface === 'mcp'
        ? 'raise max_chars or narrow the query'
        : 'raise --max-chars or omit it';
    const trailer = omitted => `# truncated: ${omitted} of ${records.length} rows omitted; ${advice}`;
    // The most records whose text, with every comment line and the trailer
    // that counts the rest, is within the limit.
    const fixed = comments.reduce((sum, line) => sum + line.length + 1, 0);
    const withheld = () => {
        const flag = surface === 'mcp' ? 'max_chars' : '--max-chars';
        const needed = Math.min(String(text).length, fixed + trailer(records.length).length);
        const notices = [
            `# Answer withheld: accounting does not fit; raise ${flag} to at least ${needed}.`,
            `# Answer withheld; ${flag}>=${needed}`,
            `# withheld; >=${needed}`,
        ];
        return {
            text: notices.find(notice => notice.length <= limit) || '',
            rows: records.length, omitted: records.length, contractMetadataComplete: false,
        };
    };
    if (records.length === 0) return withheld();
    const prefix = [0];
    for (const record of records) prefix.push(prefix[prefix.length - 1] + record.length + 1);
    let kept = 0;
    for (let count = records.length - 1; count >= 1; count--) {
        if (prefix[count] + fixed + trailer(records.length - count).length <= limit) { kept = count; break; }
    }
    if (kept === 0) {
        // No row fits. Never present a partial accounting as the complete
        // answer: all comment lines accompany the row count, or the entire
        // answer is withheld explicitly.
        const all = trailer(records.length);
        if (!allowNoRows) return null;
        if (fixed + all.length > limit) return withheld();
        return { text: [...comments, all].join('\n'), rows: records.length, omitted: records.length,
            contractMetadataComplete: true };
    }
    return {
        text: [...records.slice(0, kept), ...comments, trailer(records.length - kept)].join('\n'),
        rows: records.length,
        omitted: records.length - kept,
        contractMetadataComplete: true,
    };
}

module.exports = { LINES_COMMANDS, formatPublicLines, formatPublicRaw, commentLines, budgetLineListing };
