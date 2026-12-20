/**
 * Shared Command Executor — single dispatch for CLI, MCP, and interactive mode.
 *
 * Handles: input validation, exclude normalization, test exclusion, index calls,
 * and code extraction (fn, class, lines).
 *
 * Each handler returns { ok: true, result } or { ok: false, error }.
 * Adapters handle formatting, path security (MCP), and surface-specific concerns.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { addTestExclusions, pickBestDefinition, parseSymbolHandle, formatSymbolHandle, looksLikeHandle } = require('./shared');
const { cleanHtmlScriptTags, detectLanguage } = require('./parser');
const { renderExpandItem } = require('./expand-cache');
const { CANONICAL_COMMANDS, FLAG_APPLICABILITY, commandMode, paramDefault, paramTableError, toCliName } = require('./registry');
const { sourceRangeTarget, scopeProjectPaths } = require('./public-command');
const { isAccessorDefinition } = require('./accessors');
const { describeError } = require('./errors');
const { externalSymlinkSummary } = require('./source-universe');

// ============================================================================
// HELPERS
// ============================================================================

// A state, said once and short: what the absence never means is in the
// tool description and the usage guide.
const NO_STATIC_TEST_LINK_NOTE =
    'No static test link found; this is not runtime coverage evidence ' +
    '(a subprocess, reflection or generated code may still reach the target).';

function requireName(name) {
    if (!name || (typeof name === 'string' && !name.trim())) {
        return 'Symbol name is required.';
    }
    return null;
}

function requireFile(file) {
    if (!file || (typeof file === 'string' && !file.trim())) {
        return 'File parameter is required.';
    }
    return null;
}

function requireTerm(term) {
    if (!term || (typeof term === 'string' && !term.trim())) {
        return 'Search term is required.';
    }
    return null;
}

function editDistance(a, b) {
    const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        let diagonal = prev[0];
        prev[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const above = prev[j];
            prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1,
                diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
            diagonal = above;
        }
    }
    return prev[b.length];
}

function symbolNotFound(index, name, label = 'Symbol') {
    const query = String(name || '');
    // Malformed handle (fix #283): `path:name` is a handle missing its line
    // segment, not a symbol whose name contains a colon (identifiers can't).
    // Saying "not found" here steered users into concluding the index missed
    // the symbol. Single colon only — Rust `Type::method` paths never match.
    const handleish = query.match(/^([^:]+):([A-Za-z_$][\w$]*)$/);
    if (handleish && /[/\\]|\.[A-Za-z0-9]{1,8}$/.test(handleish[1])) {
        return `Malformed handle "${query}": expected file:line:name. ` +
            `Run find "${handleish[2]}" to get the exact handle.`;
    }
    const lower = query.toLowerCase();
    let best = null;
    for (const candidate of index.symbols.keys()) {
        const value = String(candidate);
        const candidateLower = value.toLowerCase();
        const distance = editDistance(lower, candidateLower);
        const prefixBonus = candidateLower.startsWith(lower) || lower.startsWith(candidateLower)
            ? -2 : 0;
        const score = distance + prefixBonus;
        if (!best || score < best.score ||
            (score === best.score && value < best.value)) {
            best = { value, score, distance };
        }
    }
    const threshold = Math.max(2, Math.floor(query.length * 0.3));
    let message;
    if (best && best.distance <= threshold) {
        message = `${label} "${query}" not found. Did you mean "${best.value}"? ` +
            'Use find to confirm the symbol and obtain a stable handle.';
    } else {
        message = `${label} "${query}" not found. Use find with a shorter name, or search for a literal occurrence.`;
    }
    // Unanalyzed source is searched for this name; it is mentioned only
    // when the name occurs in it, or when part of the project could not be
    // searched at all.
    const universeTools = require('./source-universe');
    const unsupported = require('./account').scanUnsupportedFiles(index, query);
    if (unsupported.lines > 0) {
        const labels = universeTools.matchLabels(unsupported);
        message += ` ${unsupported.lines} literal match(es) exist in ` +
            `${unsupported.fileCount} unanalyzed file(s)` +
            `${labels ? ` (${labels})` : ''}; this is not a semantic zero. ` +
            universeTools.matchAdvice(unsupported);
    }
    const unsearched = universeTools.unsearchedNote(index);
    if (unsearched) message += ` ${unsearched}`;
    return message;
}

/**
 * Split Class.method syntax into className and methodName.
 * Returns { className, methodName } or null if not applicable.
 * Handles: "Class.method" → { className: "Class", methodName: "method" }
 * Skips: ".method", "a.b.c" (multi-dot), names without dots
 */
function splitClassMethod(name) {
    if (!name || typeof name !== 'string') return null;
    const dotIndex = name.indexOf('.');
    if (dotIndex <= 0 || dotIndex === name.length - 1) return null;
    // Only split on first dot, and only if there's exactly one dot
    if (name.indexOf('.', dotIndex + 1) !== -1) return null;
    const className = name.substring(0, dotIndex);
    const methodName = name.substring(dotIndex + 1);
    // This is authored identifier syntax, not a generic string splitter.
    // Preserve computed names, malformed handles, paths, and source text.
    const identifier = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
    if (!identifier.test(className) || !identifier.test(methodName)) return null;
    return { className, methodName };
}

function validateInFilter(index, value) {
    if (!value) return null;
    for (const [, fileEntry] of index.files) {
        if (index.matchesFilters(fileEntry.relativePath, { in: value })) return null;
    }
    return `No files matched the 'in' directory filter '${value}'.`;
}

/**
 * Apply Class.method syntax to params object.
 * If name contains ".", splits it and sets p.name and p.className.
 * When p.className is already set, still split the name to extract the method
 * part (explicit --class-name takes precedence over the class from dot notation).
 */
function applyClassMethodSyntax(p) {
    // Run handle normalization first — handles can be passed where a name is expected.
    applyHandleSyntax(p);
    const split = splitClassMethod(p.name);
    if (split) {
        p.name = split.methodName;
        if (!p.className) p.className = split.className;
    }
}

/**
 * If p.name is a stable handle (file:line[:name]), parse it and set p.name,
 * p.file, p.line so downstream resolution targets the exact symbol. Idempotent.
 *
 * Why: lets multi-step workflows roundtrip without name disambiguation. A
 * `find` result emits `lib/api.ts:42:handler`; piping that to `brief`/`impact`
 * pins resolution to that exact definition even if 5 other `handler`s exist.
 */
function applyHandleSyntax(p) {
    if (!p || !p.name) return;
    if (!looksLikeHandle(p.name)) return;
    const h = parseSymbolHandle(p.name);
    if (!h) return;
    p._handleFile = h.file;
    p._handleLine = h.line;
    // Pull name out of handle. If the handle has no name suffix, we need to
    // recover it from the index — but at this layer we only have params.
    // The downstream resolveSymbol path will look up by file+line if name is empty.
    if (h.name) p.name = h.name;
    // Only override p.file/p.line if they weren't explicitly set by the user
    if (h.file && !p.file) {
        p.file = h.file;
        p._fileFromHandle = true;
    }
    if (h.line && !p.line) p.line = h.line;
}

/** Normalize exclude to an array (accepts string CSV, array, or falsy). */
function toExcludeArray(exclude) {
    if (!exclude) return [];
    if (Array.isArray(exclude)) return exclude.map(value => String(value).trim()).filter(Boolean);
    // Programmatic callers can pass anything — a number here used to
    // surface the raw "exclude.split is not a function" TypeError (fix #245).
    return String(exclude).split(',').map(s => s.trim()).filter(Boolean);
}

/** Apply test exclusions unless includeTests is set. */
function applyTestExclusions(exclude, includeTests) {
    const arr = toExcludeArray(exclude);
    return includeTests ? arr : addTestExclusions(arr);
}

// Inventories scope the files searched. In a caller or dependency
// query the file pins a target, but other files may still depend on it.
const INVENTORIES = new Set([
    'find', 'search', 'usages', 'deadcode', 'endpoints', 'entrypoints', 'repo', 'api', 'auditAsync',
]);
const RELATIONSHIPS = new Set([
    'impact', 'check', 'plan', 'trace', 'tests', 'deps',
    'about', 'context', 'smart', 'blast', 'reverseTrace', 'affectedTests',
    'verify', 'diffImpact', 'graph', 'exporters', 'circularDeps',
]);

// A scope containing only skipped links still fails validation. Distinguish
// this from invalid handles, invalid options and internal errors (#1039).
function unmatchedScope(error) {
    return { ok: false, error, unmatchedScope: true };
}

// Inventories with exact-file selection must not warn about unrelated
// links sharing a substring. Usages also considers text-only files.
function inventoryLinkSelector(index, command, file) {
    // A unique suffix match may select pkg/src/a.js even though the
    // requested src/a.js was itself skipped. Always disclose that scope.
    const relative = path.relative(index.root, path.resolve(index.root, file));
    const requestedLink = name => relative === name || relative.startsWith(name + path.sep);
    if (command === 'usages') {
        const selected = require('./search').resolveUsagePath(index, file);
        if (selected) return name => requestedLink(name) || selected.matches(name);
    }
    if (['find', 'repo', 'api'].includes(command) && typeof index.resolveFilePathForQuery(file) === 'string') {
        return requestedLink;
    }
    // For a rejected path, recognize a request beneath the link without
    // resolving it. An absolute path can only name its own root-relative link.
    return path.isAbsolute(file) ? requestedLink : name => name.includes(file) || requestedLink(name);
}

function externalLinksForQuery(index, command, p, result) {
    // A staged answer must never inherit the worktree's discovery scope.
    if (p.staged) return result?.externalSymlinks;
    const inventory = INVENTORIES.has(command);
    if (command === 'show') {
        if (!result.context && !result.tests && !result.dependencies) return null;
    } else if (!inventory && !RELATIONSHIPS.has(command)) return null;
    if ((command === 'deps' || command === 'graph') && p.direction === 'imports') return null;
    if (command === 'repo' && !selectedSections('repo', p).includes('files')) return null;
    const file = inventory && !(command === 'usages' && p._fileFromHandle) ? p.file : null;
    const hideTests = p.excludeTests || (p.includeTests === false && command !== 'api') ||
        (['search', 'deadcode', 'entrypoints'].includes(command) && !p.includeTests);
    const exclude = applyTestExclusions(p.exclude, !hideTests);
    const excludedDirs = exclude.filter(item => item.endsWith('/'));
    const directory = inventory && p.in;
    let matchesFile;
    return externalSymlinkSummary(index, relativePath => {
        if (file) {
            // Resolve once, only on projects with links.
            matchesFile ||= inventoryLinkSelector(index, command, file);
            if (!matchesFile(relativePath)) return false;
        }
        if (command === 'api' && !p.includeTests &&
            !(file && path.resolve(index.root, file) === path.resolve(index.root, relativePath))) {
            // API uses language-specific filename conventions. Don't probe
            // the filesystem for the language of a .h header (#396).
            const language = path.extname(relativePath).toLowerCase() === '.h' ? 'c' : detectLanguage(relativePath);
            if (require('./discovery').isTestFile(relativePath, language)) return false;
        }
        // A directory filter can name the skipped link itself. Its trailing
        // slash is also significant for literal directory exclusions.
        if (!index.matchesFilters(relativePath, { exclude })) return false;
        if (excludedDirs.length && !index.matchesFilters(relativePath + '/', { exclude: excludedDirs })) return false;
        if (!directory) return true;
        // --in accepts a directory at any component boundary. Even a
        // requested descendant can be hidden behind that directory link.
        for (let slash = directory.indexOf('/'); slash > 0; slash = directory.indexOf('/', slash + 1)) {
            const prefix = directory.slice(0, slash);
            if (relativePath === prefix || relativePath.endsWith('/' + prefix)) return true;
        }
        return index.matchesFilters(relativePath, { in: directory }) ||
            index.matchesFilters(relativePath + '/', { in: directory });
    });
}

/**
 * Build common caller/callee analysis options from handler params.
 * Used by about, context, blast, reverseTrace, smart, trace, affectedTests.
 */
function buildCallerOptions(p) {
    return {
        file: p.file,
        className: p.className,
        ...(p.line && { line: p.line }),
        includeMethods: p.includeMethods,
        includeUncertain: p.includeUncertain || false,
        includeTests: p.includeTests,
        exclude: toExcludeArray(p.exclude),
        minConfidence: num(p.minConfidence, paramDefault('minConfidence')),
    };
}

/** Kinds the `class` command extracts (fix #248: Java records and their
 *  fn-side suggestion were unreachable — indexed as type 'record'). */
const CLASS_KIND_TYPES = ['class', 'interface', 'type', 'enum', 'struct', 'trait', 'record', 'namespace'];

/**
 * Disambiguation advice that can actually work (fix #248): --file cannot
 * split same-file matches, and repeating it when already given is circular.
 * Class.method (or --class-name) splits same-name methods across classes.
 */
function disambiguationHint(matches, chosen, fileGiven) {
    const sameFile = matches.every(m => m.relativePath === chosen.relativePath);
    if (sameFile || fileGiven) {
        const classes = new Set(matches.map(m => m.className).filter(Boolean));
        if (classes.size > 1) {
            return 'Use Class.method syntax (or --class-name) to disambiguate, or --all to show all.';
        }
        return 'Use --all to show all.';
    }
    return 'Use --file to disambiguate or --all to show all.';
}

/** Check if a file-based result has a file error. */
function checkFileError(result, file, index = null) {
    if (!result) return null;
    if (result.error === 'file-not-found') {
        if (index) {
            const exactUnsupported = (index.unsupportedFiles || []).find(entry =>
                entry.relativePath === file || entry.relativePath.endsWith('/' + file));
            const candidate = path.isAbsolute(file)
                ? path.resolve(file) : path.resolve(index.root, file);
            if (exactUnsupported || fs.existsSync(candidate)) {
                const language = exactUnsupported?.language ||
                    exactUnsupported?.extension || 'unsupported/excluded';
                return `File exists but is not indexed by UCN: ${file} (${language}). ` +
                    'Use grep/ripgrep plus a language-native analyzer.';
            }
        }
        return `File not found in project: ${file}`;
    }
    if (result.error === 'file-ambiguous') {
        const candidates = result.candidates ? result.candidates.map(c => '  ' + c).join('\n') : '';
        return `Ambiguous file "${file}". Candidates:\n${candidates}`;
    }
    return null;
}

/**
 * Validate that className filter actually matches a definition.
 * Returns error string if className is invalid, null if OK.
 */
function validateClassName(index, name, className) {
    if (!className) return null;
    const allDefs = index.symbols.get(name);
    if (!allDefs || allDefs.length === 0) return null; // no defs at all — let the command handle "not found"
    const matching = allDefs.filter(d => d.className === className);
    if (matching.length > 0) return null; // className matched
    // Namespace-qualified names (fix #252): namespace members are indexed
    // at top level, so "Geometry.area" must not misdirect to an unrelated
    // class that happens to define an `area` method.
    if ((index.symbols.get(className) || []).some(d => d.type === 'namespace')) {
        return `"${className}" is a namespace — its members are indexed at top level. Use \`${name}\` directly (with --file to scope).`;
    }
    // className specified but no definitions match
    const available = [...new Set(allDefs.filter(d => d.className).map(d => d.className))];
    if (available.length > 0) {
        return `Symbol "${name}" not found in class "${className}". Available in: ${available.join(', ')}.`;
    }
    return `Symbol "${name}" is not a method of any class. Defined in: ${allDefs[0].relativePath}:${allDefs[0].startLine}.`;
}

/** Parse a number param (handles string from CLI, number from MCP). */
function num(val, fallback) {
    if (val == null) return fallback;
    const n = Number(val);
    return isNaN(n) ? fallback : n;
}

/**
 * The listing bound of `command`: an explicit limit, else the command's
 * default limit. Shell listings and `all` have no default bound.
 */
function listingLimit(p, command) {
    return num(p.limit, undefined) || (p.lines || p.all ? undefined : paramDefault('limit', command));
}

// Where top and limit bound the same list, neither may widen the other.
function rowLimit(p) {
    if (p.top && p.limit) return Math.min(p.top, p.limit);
    return num(p.top ?? p.limit, undefined);
}

/**
 * Apply limit to an array result.
 * Returns { items, total, limited } where limited is true if truncated.
 */
function applyLimit(arr, limit) {
    if (!arr || !limit || limit <= 0 || arr.length <= limit) {
        return { items: arr, total: arr ? arr.length : 0, limited: false };
    }
    return { items: arr.slice(0, limit), total: arr.length, limited: true };
}

/** Build a limit note string */
function limitNote(limit, total) {
    return `Showing ${limit} of ${total} results. Use --limit N to see more.`;
}

/** Build a truncation warning when index is incomplete */
function truncationNote(index) {
    if (!index.truncated) return null;
    return `Index limited to ${index.truncated.indexed} files (max ${index.truncated.maxFiles}). Results may be incomplete. Use --max-files N to increase.`;
}

/** Build notes for tree-based results (blast, trace, reverseTrace, affectedTests). */
function treeNote(result) {
    const parts = [];
    // result.warnings are NOT copied here — the tree formatters render them
    // in the body (Note: lines under the header); copying them into the
    // handler note printed each warning twice (fix #237).
    const countTruncated = node => !node ? 0 :
        (node.truncatedChildren || 0) +
        (node.children || []).reduce((sum, child) => sum + countTruncated(child), 0);
    const truncatedChildren = countTruncated(result?.tree);
    if (truncatedChildren > 0) {
        parts.push(`${truncatedChildren} children truncated by the per-node cap. Use --all to expand them; --depth controls hops only.`);
    }
    if (result?.truncatedCallers > 0) {
        parts.push(`${result.truncatedCallers} callers truncated. Use --all to expand.`);
    }
    return parts.length > 0 ? parts.join('\n') : null;
}

/**
 * Check if a --file pattern matches any files in the index.
 * Returns error string if no files match, null otherwise.
 */
function checkFilePatternMatch(index, filePattern) {
    if (!filePattern) return null;
    for (const [, fileEntry] of index.files) {
        if (fileEntry.relativePath.includes(filePattern)) return null;
    }
    // Suggest similar directories/files to help user refine
    const basename = filePattern.split('/').pop().toLowerCase();
    const suggestions = new Set();
    for (const [, fileEntry] of index.files) {
        const rp = fileEntry.relativePath.toLowerCase();
        // Check if any path component contains the last segment of the pattern
        if (basename && rp.includes(basename)) {
            // Extract the directory containing the match
            const dir = fileEntry.relativePath.split('/').slice(0, -1).join('/');
            if (dir) suggestions.add(dir);
            if (suggestions.size >= 5) break;
        }
    }
    if (suggestions.size > 0) {
        return `No files matched pattern '${filePattern}'. Similar paths:\n${[...suggestions].map(s => '  ' + s).join('\n')}`;
    }
    return `No files matched pattern '${filePattern}'.`;
}

/** Match an indexed path without accepting a suffix or a file-pattern match. */
function exactIndexedFile(index, file) {
    const absolute = path.resolve(index.root, file);
    const entry = index.files.get(absolute);
    if (entry || !path.isAbsolute(file) || absolute.startsWith(index.root + path.sep)) return entry;
    // A shell's physical cwd and the path used to open the project can
    // spell the root differently (e.g. /var and /private/var). Allow only
    // an alias of the root itself, keeping every in-project component.
    try {
        const root = fs.realpathSync(index.root);
        const relative = path.relative(root, fs.realpathSync(absolute));
        if (relative && absolute.endsWith(path.sep + relative) &&
            fs.realpathSync(absolute.slice(0, -relative.length)) === root) {
            return index.files.get(path.join(index.root, relative));
        }
    } catch { /* Missing or inaccessible. */ }
    return null;
}

/** Offer replacement handles without silently changing the selected definition. */
function refusedPin(message, candidates) {
    if (!candidates.length) return { ok: false, error: message };
    const shown = candidates.slice(0, 10);
    const suggestedHandles = shown.map(formatSymbolHandle);
    const locations = shown.map((d, i) => `  ${suggestedHandles[i]}${d.className ? ` (${d.className})` : ''}`);
    if (candidates.length > shown.length) locations.push(`  ... and ${candidates.length - shown.length} more`);
    return { ok: false, error: [message, ...locations].join('\n'), suggestedHandles };
}

/**
 * Definition-pin validation for commands that analyze ONE symbol: when
 * `file`/`line` are given, some definition of the symbol must actually match
 * them. Without this, resolution silently falls back to the full definition
 * set and the command answers about a DIFFERENT definition than the one the
 * user pinned. Returns a refusal with replacement handles, or null when the pin is satisfiable
 * (or for a plain name when the downstream not-found path owns that case).
 */
function checkDefinitionPin(index, p) {
    if (!p.name || (!p.file && !p.line)) return null;
    const defs = index.symbols.get(p.name) || [];
    if (defs.length === 0) {
        // A disappearing declaration cannot turn an inventory handle into
        // a fuzzy name lookup or a search for leftover text references.
        return p._handleFile ? { ok: false, error: symbolNotFound(index, p.name) } : null;
    }
    let candidates = defs;
    if (p.className) {
        const byClass = candidates.filter(d => d.className === p.className);
        if (byClass.length > 0) candidates = byClass;
    }
    const refusal = message => refusedPin(message, candidates);
    if (p.file) {
        const resolvedFile = index.resolveFilePathForQuery(p.file);
        const byFile = typeof resolvedFile === 'string'
            ? candidates.filter(d => d.file === resolvedFile)
            : candidates.filter(d => d.relativePath && d.relativePath.includes(p.file));
        if (byFile.length === 0) {
            return refusal(`Symbol "${p.name}" not found in files matching "${p.file}". Found ${candidates.length} definition(s) elsewhere:`);
        }
        candidates = byFile;
    }
    const line = Number(p.line);
    if (p.line && Number.isFinite(line)) {
        const atLine = candidates.filter(d =>
            d.startLine === line || d.nameLine === line);
        if (atLine.length === 0) {
            return refusal(`No definition of "${p.name}" at line ${line}${p.file ? ` in files matching "${p.file}"` : ''}. Definitions:`);
        }
    }
    return null;
}

/** Read a file and extract lines for a symbol match, applying HTML cleanup. */
function readAndExtract(match) {
    const content = fs.readFileSync(match.file, 'utf-8');
    const lines = content.split('\n');
    const extracted = lines.slice(match.startLine - 1, match.endLine);
    return cleanHtmlScriptTags(extracted, detectLanguage(match.file), content, match).join('\n');
}

/**
 * The sections a `show` or `repo` request selects: the ones it names, else
 * the command's default for its mode. The parameter table has already
 * refused a name outside the command's set.
 */
function selectedSections(command, p) {
    const supplied = p.sections != null && p.sections !== '';
    const raw = !supplied
        ? paramDefault('sections', command, commandMode(command, p))
        : (Array.isArray(p.sections) ? p.sections : String(p.sections).split(','));
    return [...new Set(raw.map(s => String(s).trim().toLowerCase()).filter(Boolean))];
}

function addMode(result, mode) {
    if (result && typeof result === 'object') {
        Object.defineProperty(result, '_publicMode', {
            value: mode,
            enumerable: false,
            configurable: true,
        });
    }
    return result;
}

function combineNotes(notes) {
    return notes.filter(Boolean).join('\n') || undefined;
}

function exportLimits(info) {
    if (!info) return undefined;
    const notes = [];
    if (info.ambiguousExports) {
        const samples = info.ambiguousSamples.map(s => s.file + ' (' + JSON.stringify(s.name) + ')').join(', ');
        notes.push(`Omitted ${info.ambiguousExports} ambiguous wildcard export(s) with competing providers, including ${samples}.`);
    }
    if (info.incompleteStarFiles) {
        notes.push(`Wildcard exports in ${info.incompleteStarFiles} file(s) have unresolved providers. The listing may be incomplete.`);
    }
    return combineNotes(notes);
}

// A bridge is one result even though it refers to two inventory records.
// Limit the visible rows once, then keep only their associated JSON records.
function limitEndpoints(result, limit, bridge) {
    if (!limit) return;
    const groups = bridge ? ['bridges', 'unmatchedRoutes', 'unmatchedRequests']
        : ['routes', 'requests', 'uncertainRequests'];
    const total = groups.reduce((sum, key) => sum + result[key].length, 0);
    if (total <= limit) return;
    result.meta = { total, shown: limit, truncated: true,
        availableRoutes: result.routes.length, availableRequests: result.requests.length };
    let remaining = limit;
    for (const key of groups) {
        result[key] = result[key].slice(0, remaining);
        remaining -= result[key].length;
    }
    if (bridge) {
        const key = r => JSON.stringify([r.file, r.line, r.method, r.path]);
        const retain = (rows, unmatched, side) => {
            const kept = new Set([...unmatched.map(key), ...result.bridges.map(b => key(b[side]))]);
            return rows.filter(r => kept.has(key(r)));
        };
        result.routes = retain(result.routes, result.unmatchedRoutes, 'route');
        result.requests = retain(result.requests, result.unmatchedRequests, 'request');
        result.uncertainRequests = [];
    }
    return limitNote(limit, total);
}

const PUBLIC_COMMAND_SET = new Set(CANONICAL_COMMANDS);

/**
 * Validate mode-dependent parameter combinations before a handler chooses a
 * branch. This is deliberately inside the engine so CLI, MCP, interactive,
 * glob, file, and programmatic callers receive the same answer.
 */
function validatePublicParams(command, p) {
    for (const key of ['file', 'in', 'className', 'param', 'receiver', 'returns', 'decorator', 'framework', 'prefix', 'base']) {
        if (typeof p[key] === 'string' && !p[key].trim() && FLAG_APPLICABILITY[command].includes(key)) {
            return `${command} requires a non-empty value for --${toCliName(key)}.`;
        }
    }
    if (p.exclude != null && (!Array.isArray(p.exclude) || p.exclude.length) && !toExcludeArray(p.exclude).length) {
        return 'Supply a non-empty --exclude pattern.';
    }
    // The shell modes change the shape of the whole answer: on a command
    // that has none they are refused, not ignored.
    for (const shape of ['raw', 'lines']) {
        if (!p[shape] || FLAG_APPLICABILITY[command].includes(shape)) continue;
        const takers = CANONICAL_COMMANDS.filter(name => FLAG_APPLICABILITY[name].includes(shape)).map(toCliName);
        return takers.length === 1
            ? `--${shape} is supported only by ${takers[0]}.`
            : `--${shape} is supported by ${takers.slice(0, -1).join(', ')}, and ${takers.at(-1)}.`;
    }
    const tableError = paramTableError(command, p);
    if (tableError) return tableError;
    const hasName = typeof p.name === 'string' && p.name.trim() !== '';
    const gitScope = p.staged || (typeof p.base === 'string' && p.base.trim() !== '');
    if (command === 'impact' && hasName && gitScope) {
        return `${command} accepts either a symbol target or Git diff scope (base/staged), not both.`;
    }
    // `check <symbol>` compares the declaration with its version at base;
    // staged selects the target-less diff check.
    if (command === 'check' && hasName && p.staged) {
        return 'check accepts staged=true only without a symbol target; a symbol target compares with base.';
    }
    if (command === 'check' && hasName && (p.strict || p.limit != null)) {
        return 'check accepts --strict and --limit only without a symbol target.';
    }
    if ((command === 'check' || command === 'impact') && !hasName && (p.line || p.className)) {
        return `${command} requires a symbol target for --line or --class-name.`;
    }
    if (command === 'impact' && !hasName && (p.unreachableOnly || toExcludeArray(p.exclude).length)) {
        return 'impact requires a symbol target for --unreachable-only or --exclude. Use --file to scope a diff.';
    }
    if ((command === 'impact' || command === 'check') && p.staged && p.base) {
        return `${command} accepts either staged=true or base, not both.`;
    }
    if (command === 'source' && p.range != null &&
        (!p.file || !String(p.file).trim())) {
        return 'source range mode requires file.';
    }
    if (command === 'source' && p.range != null &&
        typeof p.name === 'string' && p.name.trim()) {
        return 'source accepts either a symbol target or a file range, not both.';
    }
    if (command === 'source' && p.range != null && (p.line || p.className || p.maxLines)) {
        return 'source --line, --class-name and --max-lines require a declaration. Use the range itself to select lines.';
    }
    if (command === 'search' && p.receiver && p.type && p.type !== 'call') {
        return 'search receiver filtering requires type=call (or omit type to select call mode).';
    }
    if (command === 'search' && commandMode(command, p) === 'structural') {
        if (p.regex || p.context) return 'search --regex and --context require text search. Structural search matches names with * and ? wildcards.';
        if ((p.type === 'call' || p.receiver) && (p.param || p.returns || p.decorator || p.exported || p.unused)) {
            return 'search call sites cannot be filtered by declaration options --param, --returns, --decorator, --exported or --unused.';
        }
    }
    if (command === 'trace' && p.expandUnverified && p.direction !== 'callers') {
        return 'trace --expand-unverified requires --direction=callers.';
    }
    if (command === 'trace' && p.to === 'entrypoints' &&
        (p.direction || paramDefault('direction', 'trace')) !== 'callers') {
        return 'trace --to=entrypoints requires --direction=callers.';
    }
    if (command === 'deps' && p.cycles &&
        (p.file || p.direction || p.depth != null || p.detailed || p.all)) {
        return 'deps cycles mode cannot be combined with file, direction, depth, detailed, or all.';
    }
    if (command === 'tests' && Number(p.depth || paramDefault('depth', 'tests')) > 0 && p.callsOnly) {
        return 'tests callsOnly applies to direct mode and cannot be combined with depth>0.';
    }
    if (command === 'entrypoints' && p.includeTests === true && p.excludeTests === true) {
        return 'entrypoints includeTests and excludeTests cannot both be true.';
    }
    if (command === 'endpoints' && p.serverOnly && p.clientOnly) {
        return 'endpoints serverOnly and clientOnly cannot both be true.';
    }
    if (command === 'endpoints' && p.bridge && !p.unmatched && (p.serverOnly || p.clientOnly)) {
        return 'endpoints --bridge displays both sides. Use --unmatched to list one side without its matches.';
    }
    if (command === 'plan') {
        const operations = [p.addParam, p.removeParam, p.renameTo].filter(value => value != null);
        if (operations.some(value => typeof value !== 'string' || !value.trim())) {
            return 'plan requires a non-empty string for each supplied rename or parameter operation.';
        }
        if (p.delete) operations.push('delete');
        if (operations.length !== 1) {
            return 'plan requires exactly one operation: addParam, removeParam, renameTo, or delete.';
        }
        if (p.defaultValue != null && !p.addParam) {
            return 'plan defaultValue is valid only with addParam.';
        }
        // Names that land in declarations and call sites must at least be
        // identifier-shaped — "foo bar" or "x-y" in a rename would write
        // syntax errors into every planned edit. Language-specific reserved
        // words are checked after symbol resolution (plan() knows the file).
        const IDENTIFIER_SHAPE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
        if (p.renameTo != null && !IDENTIFIER_SHAPE.test(p.renameTo.trim())) {
            return `plan renameTo "${p.renameTo.trim()}" is not a valid identifier.`;
        }
        // addParam also accepts a typed spec (`suffix: string`, `opt?: number`)
        // — only the NAME portion must be identifier-shaped.
        const ADD_PARAM_SHAPE = /^[A-Za-z_$][A-Za-z0-9_$]*\??(\s*:\s*\S.*)?$/;
        if (p.addParam != null && !ADD_PARAM_SHAPE.test(p.addParam.trim())) {
            return `plan addParam "${p.addParam.trim()}" is not a valid parameter name (use \`name\` or \`name: type\`).`;
        }
    }
    return null;
}

// ============================================================================
// COMMAND HANDLERS
// ============================================================================

const HANDLERS = {

    // ── Public v5 compositions ─────────────────────────────────────────

    show: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        const originalTarget = p.name;
        const query = { ...p };
        applyClassMethodSyntax(query);
        const fileErr = checkFilePatternMatch(index, query.file);
        if (fileErr) return { ok: false, error: fileErr };
        const classErr = validateClassName(index, query.name, query.className);
        if (classErr) return { ok: false, error: classErr };
        const pinErr = checkDefinitionPin(index, query);
        if (pinErr) return pinErr;
        const resolved = index.resolveSymbol(query.name, {
            file: query.file,
            className: query.className,
            line: query.line,
        });
        if (!resolved.def) return { ok: false, error: symbolNotFound(index, query.name) };
        // A composed answer must use one exact definition in every section.
        // Let the child handler provide the normal not-found/filter error, but
        // once resolution succeeds pin every composition to the selected file
        // and line. Otherwise brief/context and source can apply different
        // legitimate ranking policies and contradict each other.
        const targetParams = resolved.def ? {
            ...query,
            name: resolved.def.name,
            file: resolved.def.relativePath,
            line: resolved.def.nameLine || resolved.def.startLine,
            ...(resolved.def.className && { className: resolved.def.className }),
        } : query;
        const parsed = { sections: selectedSections('show', p) };
        if (p.withTypes && !parsed.sections.includes('types')) parsed.sections.push('types');

        const selected = new Set(parsed.sections);
        const result = { target: originalTarget, sections: parsed.sections };
        const notes = (resolved.warnings || []).map(warning => warning.message);
        if (p.git && !selected.has('summary')) notes.push('--git applies to --sections=summary.');
        if (p.diverse && !selected.has('example')) notes.push('--diverse applies to --sections=example.');
        if (resolved.warnings?.length) result.warnings = resolved.warnings;
        const run = (section, handler, params) => {
            const response = HANDLERS[handler](index, { ...params });
            if (!response.ok) {
                if (!result.unavailableSections) result.unavailableSections = [];
                result.unavailableSections.push({ section, reason: response.error });
                notes.push(`Section "${section}" unavailable: ${response.error}`);
                return null;
            }
            if (response.note) notes.push(response.note);
            return response;
        };

        if (selected.has('summary')) {
            const response = run('summary', 'brief', targetParams);
            if (response) result.summary = response.result;
        }
        if (selected.has('callers') || selected.has('callees')) {
            const response = run('relationships', 'context', {
                ...targetParams, separateReferences: true, relationshipSections: selected,
                exclude: applyTestExclusions(p.exclude, p.includeTests !== false),
            });
            if (response) {
                result.context = response.result;
                result.context.omittedSections = ['callers', 'callees'].filter(s => !selected.has(s));
            }
        }
        if (selected.has('source')) {
            const response = run('source', 'source', targetParams);
            if (response) result.source = response.result;
        }
        if (selected.has('dependencies')) {
            const response = run('dependencies', 'smart', targetParams);
            if (response) result.dependencies = response.result;
        }
        if (selected.has('tests')) {
            const response = run('tests', 'tests', { ...targetParams, depth: 0 });
            if (response) result.tests = response.result;
        }
        if (selected.has('types')) {
            const response = run('types', 'about', {
                ...targetParams, withTypes: true, compact: true,
            });
            if (response) {
                result.types = {
                    types: response.result.types || [],
                    otherDefinitions: response.result.otherDefinitions || [],
                };
            }
        }
        if (selected.has('example')) {
            const response = run('example', 'example', targetParams);
            if (response) result.example = response.result;
        }
        if (selected.has('related')) {
            const response = run('related', 'related', targetParams);
            if (response) result.related = response.result;
        }

        const note = combineNotes(notes);
        return note ? { ok: true, result, note } : { ok: true, result };
    },

    source: (index, p) => {
        if (p.range != null) {
            const response = HANDLERS.lines(index, { file: p.file, range: p.range });
            if (response.ok) addMode(response.result, 'lines');
            return response;
        }
        const err = requireName(p.name);
        if (err) return { ok: false, error: 'Symbol name or file range is required.' };
        const query = { ...p };
        applyClassMethodSyntax(query);
        const fileErr = checkFilePatternMatch(index, query.file);
        if (fileErr) return { ok: false, error: fileErr };
        const classErr = validateClassName(index, query.name, query.className);
        if (classErr) return { ok: false, error: classErr };
        const pinErr = checkDefinitionPin(index, query);
        if (pinErr) return pinErr;

        // Use the same ranker as `show`; once selected, pin extraction to the
        // exact definition so a second handler cannot choose differently.
        const resolved = index.resolveSymbol(query.name, {
            file: query.file,
            className: query.className,
            line: query.line,
        });
        if (!resolved.def) return { ok: false, error: symbolNotFound(index, query.name) };

        const isClass = CLASS_KIND_TYPES.includes(resolved.def.type);
        const targetParams = query.all ? query : {
            ...query,
            name: resolved.def.name,
            file: resolved.def.relativePath,
            line: resolved.def.nameLine || resolved.def.startLine,
            ...(resolved.def.className && { className: resolved.def.className }),
        };
        const response = HANDLERS[isClass ? 'class' : 'fn'](index, targetParams);
        if (!response.ok) return response;
        addMode(response.result, isClass ? 'class' : 'function');
        const notes = [
            ...(resolved.warnings || []).map(warning => warning.message),
            response.note,
            ...(p.raw ? (response.result.entries || []).filter(entry => entry.truncated)
                .map(entry => `Source truncated: ${entry.match.relativePath}:${entry.match.startLine}; showing ${entry.shownLines || entry.maxLines} of ${entry.totalLines} lines (--max-lines).`) : []),
        ].filter(Boolean);
        return notes.length > 0
            ? { ...response, note: combineNotes(notes) }
            : response;
    },

    deps: (index, p) => {
        if (p.cycles) {
            const response = HANDLERS.circularDeps(index, { file: p.file, exclude: p.exclude });
            if (response.ok) addMode(response.result, 'cycles');
            return response;
        }
        const err = requireFile(p.file);
        if (err) return { ok: false, error: err };
        const direction = p.direction || paramDefault('direction', 'deps');
        const graphResponse = HANDLERS.graph(index, {
            file: p.file,
            direction,
            depth: p.depth,
            exclude: p.exclude,
            all: p.all,
        });
        if (!graphResponse.ok) return graphResponse;
        const result = {
            file: p.file,
            direction,
            graph: graphResponse.result,
        };
        const exclude = toExcludeArray(p.exclude);
        const included = file => !file || !exclude.length || index.matchesFilters(file, { exclude });
        if (p.detailed && (direction === 'imports' || direction === 'both')) {
            const response = HANDLERS.imports(index, { file: p.file });
            if (!response.ok) return response;
            result.imports = response.result.filter(row => included(row.resolved));
        }
        if (p.detailed && (direction === 'importers' || direction === 'both')) {
            const response = HANDLERS.exporters(index, { file: p.file });
            if (!response.ok) return response;
            result.importers = response.result.filter(row => included(row.file));
        }
        const { resourceReads } = require('./resource-reads');
        const reads = resourceReads(index, result.graph.root, result.graph.direction)
            .filter(row => included(row.file) && included(row.resource));
        if (reads.length) result.resourceReads = reads;
        addMode(result, 'graph');
        return { ok: true, result };
    },

    repo: (index, p) => {
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return unmatchedScope(fileErr);
        const inErr = validateInFilter(index, p.in);
        if (inErr) return unmatchedScope(inErr);
        const parsed = { sections: selectedSections('repo', p) };
        const selected = new Set(parsed.sections);
        const result = { sections: parsed.sections };
        const notes = [];
        if (!selected.has('files') && (p.detailed || p.topLevel || p.limit)) {
            notes.push('File listing options apply to --sections=files.');
        }
        if (!selected.has('stats') && (p.hot || p.functions)) {
            notes.push('Function statistics options apply to --sections=stats.');
        }
        if (!selected.has('health') && p.deep) notes.push('--deep applies to --sections=health.');
        if (selected.has('summary') && p.top > 100) notes.push('The summary lists at most 100 entries per group.');
        const collect = (key, handler, params) => {
            const response = HANDLERS[handler](index, { ...params });
            if (!response.ok) return response;
            result[key] = response.result;
            if (response.note) notes.push(response.note);
            return null;
        };
        let failure;
        if (selected.has('summary')) failure = collect('summary', 'orient', {
            ...p, preferMap: !p.all && !p.hot,
        });
        if (!failure && selected.has('files')) failure = collect('files', 'toc', {
            ...p,
            // repo's public limit caps the file result set. Direct toc's
            // legacy symbol-list cap is intentionally not composed here.
            top: rowLimit(p) || listingLimit(p, 'repo'),
            limit: undefined,
        });
        if (!failure && selected.has('stats')) failure = collect('stats', 'stats', p);
        if (!failure && selected.has('health')) failure = collect('health', 'doctor', p);
        if (failure) return failure;
        const note = combineNotes(notes);
        return note ? { ok: true, result, note } : { ok: true, result };
    },

    // ── Understanding Code ──────────────────────────────────────────────

    about: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        applyClassMethodSyntax(p);
        const result = index.about(p.name, {
            ...buildCallerOptions(p),
            withTypes: p.withTypes || false,
            all: p.all,
            maxCallers: num(p.top, undefined),
            maxCallees: num(p.top, undefined),
            unreachableOnly: !!p.unreachableOnly,
            git: !!p.git,
        });
        if (!result) {
            // Give better error if file/className filter is the problem
            if (p.file || p.className) {
                // Show ALL definitions so user can pick the right file= filter
                const allDefs = index.symbols.get(p.name) || [];
                if (allDefs.length > 0) {
                    const filterDesc = p.className ? `class "${p.className}"` : `file "${p.file}"`;
                    const locations = allDefs
                        .slice(0, 10)
                        .map(d => `  ${d.relativePath}:${d.startLine}${d.className ? ` (${d.className})` : ''}`)
                        .join('\n');
                    const more = allDefs.length > 10 ? `\n  ... and ${allDefs.length - 10} more` : '';
                    return { ok: false, error: `Symbol "${p.name}" not found in ${filterDesc}. Found ${allDefs.length} definition(s) elsewhere:\n${locations}${more}\nUse file= with a path fragment from the list above to disambiguate.` };
                }
            }
            return { ok: false, error: symbolNotFound(index, p.name) };
        }
        const tNote = truncationNote(index);
        return { ok: true, result, showConfidence: !!p.showConfidence, ...(tNote && { note: tNote }) };
    },

    context: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        applyClassMethodSyntax(p);
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };
        const classErr = validateClassName(index, p.name, p.className);
        if (classErr) return { ok: false, error: classErr };
        const pinErr = checkDefinitionPin(index, p);
        if (pinErr) return pinErr;
        const result = index.context(p.name, {
            ...buildCallerOptions(p), separateReferences: p.separateReferences,
            relationshipSections: p.relationshipSections, receiverHints: !!p.relationshipSections && !p.lines,
            maxCallers: num(p.top, undefined),
            maxCallees: num(p.top, undefined),
            unreachableOnly: !!p.unreachableOnly,
            all: !!p.all,
        });
        if (!result) return { ok: false, error: symbolNotFound(index, p.name) };
        const tNote = truncationNote(index);
        return { ok: true, result, showConfidence: !!p.showConfidence, ...(tNote && { note: tNote }) };
    },

    impact: (index, p) => {
        // Public v5 overload: no symbol means Git-diff impact. This replaces
        // the separate diff-impact command without changing the symbol path.
        // An EXPLICIT empty string is an error, not diff mode (fix #283): a
        // pipeline whose handle extraction produced "" would otherwise get a
        // diff answer indistinguishable from "this symbol has no callers".
        if (typeof p.name === 'string' && p.name.trim() === '') {
            return { ok: false, error: 'Empty symbol target. Omit the argument entirely for Git-diff impact, or pass a symbol name/handle.' };
        }
        if (p.name == null) {
            const response = HANDLERS.diffImpact(index, { ...p });
            if (response.ok) addMode(response.result, 'diff');
            return response;
        }
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        applyClassMethodSyntax(p);
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };
        const classErr = validateClassName(index, p.name, p.className);
        if (classErr) return { ok: false, error: classErr };
        const pinErr = checkDefinitionPin(index, p);
        if (pinErr) return pinErr;
        const result = index.impact(p.name, {
            file: p.file,
            className: p.className,
            line: p.line,
            exclude: toExcludeArray(p.exclude),
            top: rowLimit(p),
            all: !!p.all,
            unreachableOnly: !!p.unreachableOnly,
            // BUG-H3: pass through user-supplied flags. impact defaults to including
            // method calls because "what breaks if I change this" should include
            // every callable site, not just bare-name calls. User can disable with
            // --no-include-methods.
            ...(p.includeMethods !== undefined && { includeMethods: p.includeMethods }),
            ...(p.includeUncertain !== undefined && { includeUncertain: p.includeUncertain }),
        });
        if (!result) return { ok: false, error: symbolNotFound(index, p.name, 'Function') };
        const tNote = truncationNote(index);
        addMode(result, 'symbol');
        return { ok: true, result, ...(tNote && { note: tNote }) };
    },

    blast: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        applyClassMethodSyntax(p);
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };
        const classErr = validateClassName(index, p.name, p.className);
        if (classErr) return { ok: false, error: classErr };
        const pinErr = checkDefinitionPin(index, p);
        if (pinErr) return pinErr;
        const depthVal = num(p.depth, undefined);
        const result = index.blast(p.name, {
            ...buildCallerOptions(p),
            depth: depthVal ?? paramDefault('depth', 'trace'),
            all: !!p.all,
            expandUnverified: !!p.expandUnverified,
        });
        if (!result) return { ok: false, error: symbolNotFound(index, p.name, 'Function') };
        const note = treeNote(result);
        const tNote = truncationNote(index);
        const combined = [note, tNote].filter(Boolean).join('\n') || undefined;
        return { ok: true, result, ...(combined && { note: combined }) };
    },

    reverseTrace: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        applyClassMethodSyntax(p);
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };
        const classErr = validateClassName(index, p.name, p.className);
        if (classErr) return { ok: false, error: classErr };
        const pinErr = checkDefinitionPin(index, p);
        if (pinErr) return pinErr;
        const depthVal = num(p.depth, undefined);
        const result = index.reverseTrace(p.name, {
            ...buildCallerOptions(p),
            depth: depthVal ?? paramDefault('depth', 'trace', 'entrypoints'),
            all: !!p.all,
            expandUnverified: !!p.expandUnverified,
        });
        if (!result) return { ok: false, error: symbolNotFound(index, p.name, 'Function') };
        const note = treeNote(result);
        const tNote = truncationNote(index);
        const combined = [note, tNote].filter(Boolean).join('\n') || undefined;
        return { ok: true, result, ...(combined && { note: combined }) };
    },

    smart: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        applyClassMethodSyntax(p);
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };
        const classErr = validateClassName(index, p.name, p.className);
        if (classErr) return { ok: false, error: classErr };
        const pinErr = checkDefinitionPin(index, p);
        if (pinErr) return pinErr;
        const result = index.smart(p.name, {
            ...buildCallerOptions(p),
            withTypes: p.withTypes || false,
        });
        if (!result) return { ok: false, error: symbolNotFound(index, p.name, 'Function') };
        const tNote = truncationNote(index);
        return { ok: true, result, ...(tNote && { note: tNote }) };
    },

    trace: (index, p) => {
        const direction = p.direction || paramDefault('direction', 'trace');
        if (direction === 'callers') {
            const response = p.to === 'entrypoints'
                ? HANDLERS.reverseTrace(index, { ...p, direction: undefined, to: undefined })
                : HANDLERS.blast(index, { ...p, direction: undefined, to: undefined });
            if (response.ok) addMode(response.result, p.to === 'entrypoints' ? 'entrypoints' : 'callers');
            return response;
        }
        if (p.to) {
            return { ok: false, error: 'trace --to=entrypoints requires --direction=callers.' };
        }
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        applyClassMethodSyntax(p);
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };
        const classErr = validateClassName(index, p.name, p.className);
        if (classErr) return { ok: false, error: classErr };
        const pinErr = checkDefinitionPin(index, p);
        if (pinErr) return pinErr;
        const depthVal = num(p.depth, undefined);
        const result = index.trace(p.name, {
            ...buildCallerOptions(p),
            depth: depthVal ?? paramDefault('depth', 'trace'),
            all: !!p.all,
            expandUnverified: !!p.expandUnverified,
        });
        if (!result) return { ok: false, error: symbolNotFound(index, p.name, 'Function') };
        const note = treeNote(result);
        const tNote = truncationNote(index);
        const combined = [note, tNote].filter(Boolean).join('\n') || undefined;
        addMode(result, 'callees');
        return { ok: true, result, ...(combined && { note: combined }) };
    },

    example: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        const targetWasHandle = looksLikeHandle(p.name);
        applyClassMethodSyntax(p);
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };
        const classErr = validateClassName(index, p.name, p.className);
        if (classErr) return { ok: false, error: classErr };
        const result = index.example(p.name, {
            file: p.file,
            className: p.className,
            line: p.line,
            // Preserve legacy plain-name `--file` as a call-site scope while
            // letting a stable handle use its file component purely as exact
            // target identity. Without this distinction, handles could never
            // find examples outside the definition file.
            callSiteFile: !targetWasHandle ? p.file : null,
            diverse: !!p.diverse,
            top: num(p.top, undefined),
            // MEDIUM-8: thread includeTests so test-file callers are included
            // when the user asks for them.
            includeTests: !!p.includeTests,
        });
        if (!result) return { ok: false, error: `No examples found for "${p.name}".` };
        // MEDIUM-8: when no non-test examples found but test-file usages
        // exist, the formatter surfaces that fact in the body ("No call
        // examples found ... excluded N test-file usages") — no handler
        // note, which printed the same message twice (fix #237).
        return { ok: true, result };
    },

    related: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        applyClassMethodSyntax(p);
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };
        const pinErr = checkDefinitionPin(index, p);
        if (pinErr) return pinErr;
        const classErr = validateClassName(index, p.name, p.className);
        if (classErr) return { ok: false, error: classErr };
        const result = index.related(p.name, {
            file: p.file,
            className: p.className,
            top: num(p.top, undefined),
            all: p.all,
        });
        if (!result) return { ok: false, error: symbolNotFound(index, p.name, 'Function') };
        const parts = [];
        if (result.similarNamesTotal > result.similarNames.length)
            parts.push(`similar names: showing ${result.similarNames.length} of ${result.similarNamesTotal}`);
        if (result.sharedCallersTotal > result.sharedCallers.length)
            parts.push(`shared callers: showing ${result.sharedCallers.length} of ${result.sharedCallersTotal}`);
        if (result.sharedCalleesTotal > result.sharedCallees.length)
            parts.push(`shared callees: showing ${result.sharedCallees.length} of ${result.sharedCalleesTotal}`);
        const relatedNote = parts.length ? `Truncated: ${parts.join(', ')}. Use --all to show all.` : null;
        const tNote = truncationNote(index);
        const combined = [relatedNote, tNote].filter(Boolean).join('\n') || undefined;
        return { ok: true, result, ...(combined && { note: combined }) };
    },

    brief: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        applyClassMethodSyntax(p);
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };
        const classErr = validateClassName(index, p.name, p.className);
        if (classErr) return { ok: false, error: classErr };
        const pinErr = checkDefinitionPin(index, p);
        if (pinErr) return pinErr;
        const { brief } = require('./brief');
        // Thread the line pin (fix #249: a `lib.js:5:run` handle silently
        // resolved the OTHER same-name def — the pin's whole point).
        const result = brief(index, p.name, { file: p.file, className: p.className, line: p.line, git: !!p.git });
        if (!result) return { ok: false, error: symbolNotFound(index, p.name) };
        return { ok: true, result };
    },

    orient: (index, p) => {
        let top;
        if (p.top != null) {
            const n = Number(String(p.top).trim());
            if (!Number.isInteger(n) || n <= 0) {
                return { ok: false, error: `Invalid --top value: must be a positive integer (got "${p.top}")` };
            }
            top = Math.min(n, 100);
        }
        const { orient } = require('./reporting');
        const result = orient(index, {
            top, preferMap: p.preferMap,
            file: p.file,
            in: p.in,
            exclude: toExcludeArray(p.exclude),
        });
        return { ok: true, result };
    },

    doctor: (index, p) => {
        const { doctor } = require('./reporting');
        const result = doctor(index, {
            in: p.in,
            file: p.file,
            exclude: toExcludeArray(p.exclude),
            deep: !!p.deep,
        });
        return { ok: true, result };
    },

    check: (index, p) => {
        // Public v5 overload: a symbol target performs the former verify
        // operation; a target-less invocation remains the diff/precommit check.
        // An EXPLICIT empty string is an error, not diff mode (fix #283).
        if (typeof p.name === 'string' && p.name.trim() === '') {
            return { ok: false, error: 'Empty symbol target. Omit the argument entirely for the pre-commit diff check, or pass a symbol name/handle.' };
        }
        if (p.name && String(p.name).trim()) {
            const response = HANDLERS.verify(index, { ...p });
            if (response.ok) addMode(response.result, 'symbol');
            return response;
        }
        const { check } = require('./check');
        try {
            const result = check(index, {
                base: p.base || paramDefault('base'),
                staged: !!p.staged,
                file: p.file,
                limit: num(p.limit, undefined),
                strict: !!p.strict,
            });
            addMode(result, 'diff');
            return { ok: true, result };
        } catch (e) {
            return { ok: false, ...describeError(e) };
        }
    },

    // ── Finding Code ────────────────────────────────────────────────────

    find: (index, p) => {
        const inErr = validateInFilter(index, p.in);
        if (inErr) return unmatchedScope(inErr);
        if (p.type === 'type') {
            const response = HANDLERS.typedef(index, { ...p, includeTests: p.includeTests !== false });
            if (response.ok) {
                if (!p.withSource && Array.isArray(response.result)) {
                    response.result = response.result.map(({ code, ...item }) => item);
                }
                const limit = listingLimit(p, 'find');
                if (limit && limit > 0 && Array.isArray(response.result)) {
                    const { items, total, limited } = applyLimit(response.result, limit);
                    response.result = items;
                    Object.defineProperty(items, 'findInfo', {
                        value: { total, shown: items.length }, enumerable: false,
                    });
                    if (limited) {
                        const note = limitNote(limit, total);
                        response.note = response.note ? `${response.note}\n${note}` : note;
                    }
                }
                addMode(response.result, 'type');
            }
            return response;
        }
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        applyClassMethodSyntax(p);
        // Check if --file pattern matches any files
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return unmatchedScope(fileErr);
        if (p.className) {
            const classErr = validateClassName(index, p.name, p.className);
            if (classErr) return { ok: false, error: classErr };
        }
        if (p.line) {
            const pinErr = checkDefinitionPin(index, p);
            if (pinErr) return pinErr;
        }
        // Symbol lookup is an inventory operation: a definition must not
        // disappear merely because it lives in a test file. Call-bearing
        // analysis commands retain their conservative test defaults; find
        // includes every indexed definition unless explicitly asked not to.
        const includeTests = p.includeTests !== false;
        const exclude = applyTestExclusions(p.exclude, includeTests);
        let result = index.find(p.name, {
            file: p.file,
            className: p.className,
            exact: !!p._handleFile || p.exact || false,
            // Filter and bound the inventory before resolving any callers.
            // Shell listings do not need the activity pass at all.
            skipCounts: true,
            exclude,
            in: p.in,
        });
        const line = Number(p.line);
        if (p.line && Number.isFinite(line)) {
            result = result.filter(item =>
                item.startLine === line || item.nameLine === line);
        }
        if (p.type) {
            // A Map: a kind may be named like an inherited object property
            // (`constructor`), which a plain object lookup would return.
            const kindGroups = new Map([
                ['function', new Set(['function', 'method', 'constructor', 'get', 'set'])],
                ['class', new Set(CLASS_KIND_TYPES)],
                ['variable', new Set(['state', 'constant', 'field'])],
            ]);
            const kinds = kindGroups.get(p.type) || new Set([p.type]);
            result = result.filter(item => kinds.has(item.type));
        }
        const fullFindCount = result.length;
        const nameWideDefinitionCounts = Object.fromEntries(
            [...new Set(result.map(item => item.name))].map(name => [
                name,
                (index.symbols.get(name) || []).length,
            ]),
        );
        // Warn if exact mode silently disables glob expansion
        const notes = [];
        if (p.exact && p.name && (p.name.includes('*') || p.name.includes('?'))) {
            notes.push(`Note: exact=true treats "${p.name}" as a literal name (glob expansion disabled).`);
        }
        let unsupportedMatches = null;
        if (fullFindCount === 0) {
            const universeTools = require('./source-universe');
            if (universeTools.hasTextOnly(index)) {
                const matches = require('./account').scanUnsupportedFiles(index, p.name);
                if (matches.lines > 0) {
                    unsupportedMatches = matches;
                    const labels = universeTools.matchLabels(matches);
                    notes.push(`${matches.lines} literal match(es) exist in ` +
                        `${matches.fileCount} unanalyzed file(s)` +
                        `${labels ? ` (${labels})` : ''}; this is not a semantic zero. ` +
                        universeTools.matchAdvice(matches));
                }
            }
            const unsearched = universeTools.unsearchedNote(index);
            if (unsearched) notes.push(unsearched);
        }
        // Apply limit
        const limit = listingLimit(p, 'find');
        if (!p.lines) {
            index._beginOp();
            try {
                result = index._applyFindFilters(result, { limit });
            } finally { index._endOp(); }
        } else {
            result = applyLimit(result, limit).items;
        }
        if (result.length < fullFindCount) {
            notes.push(limitNote(result.length, fullFindCount));
            if (!p.lines) notes.push('Selection ranked by approximate usage totals; returned activity counts use definition-pinned caller evidence.');
        }
        if (p.withSource) {
            result = result.map(item => ({ ...item, code: readAndExtract(item) }));
        }
        Object.defineProperty(result, 'findInfo', {
            value: {
                total: fullFindCount,
                shown: result.length,
                nameWideDefinitionCounts,
            },
            enumerable: false, writable: true, configurable: true,
        });
        if (unsupportedMatches) {
            Object.defineProperty(result, 'unsupportedMatches', {
                value: unsupportedMatches,
                enumerable: false, writable: true, configurable: true,
            });
        }
        const tNote = truncationNote(index);
        if (tNote) notes.push(tNote);
        return { ok: true, result, note: notes.length ? notes.join('\n') : undefined };
    },

    usages: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        applyClassMethodSyntax(p);
        const { usagePathFilter, resolveUsagePath, hasUnclassifiedUsagePath, addUsageContext } = require('./search');
        // A handle pins the definition. Only an explicit --file scopes sites.
        const file = p._fileFromHandle ? undefined : p.file;
        if (p._handleFile && !resolveUsagePath(index, p._handleFile)?.uniqueIndexed) {
            return { ok: false, error: checkFilePatternMatch(index, p._handleFile) ||
                `No unique indexed file matched handle path '${p._handleFile}'.` };
        }
        if (p._handleFile) {
            const pinErr = checkDefinitionPin(index, { ...p, file: p._handleFile, line: p._handleLine });
            if (pinErr) return pinErr;
        }
        const inErr = validateInFilter(index, p.in);
        if (inErr && !hasUnclassifiedUsagePath(index, usagePathFilter(index, { in: p.in }))) {
            return unmatchedScope(inErr);
        }
        if (file && !resolveUsagePath(index, file)) {
            return unmatchedScope(checkFilePatternMatch(index, file) || `No files matched pattern '${file}'.`);
        }
        // The literal-name inventory lists every line the ACCOUNT counts,
        // test files included (fix #394); --exclude-tests hides them with a
        // disclosed count.
        const exclude = applyTestExclusions(p.exclude, !p.excludeTests);
        if (p.className) {
            const classErr = validateClassName(index, p.name, p.className);
            if (classErr) return { ok: false, error: classErr };
        }
        // Scan once WITHOUT the test exclusion, then filter in the handler —
        // the hidden count must be VISIBLE (fix #234).
        // Normalize the user's exclude first (fix #239): MCP delivers a CSV
        // STRING, and matchesFilters iterates its CHARACTERS — exclude=test
        // emptied every TypeScript project ('t' matched the .ts extension).
        const userExclude = toExcludeArray(p.exclude);
        const context = num(p.context, paramDefault('context'));
        const limit = num(p.limit, undefined);
        const notes = [];
        const unfiltered = index.usages(p.name, {
            codeOnly: p.codeOnly || false,
            className: p.className,
            file,
            definitionFile: p._fileFromHandle ? p.file : undefined,
            exclude: userExclude,
            in: p.in,
        });
        let result = unfiltered;
        if (exclude.length !== userExclude.length && Array.isArray(unfiltered)) {
            result = unfiltered.filter(u => index.matchesFilters(u.relativePath, { exclude }));
            const hidden = unfiltered.length - result.length;
            if (hidden > 0) notes.push(`${hidden} test-file usage(s) hidden by --exclude-tests; omit it to list them.`);
        }
        // Only an explicit limit caps this escape-hatch inventory (fix #284).
        // execute() keeps the source view alive while we copy visible excerpts.
        const limited = limit > 0 && result.length > limit ? result.slice(0, limit) : result;
        if (context > 0) addUsageContext(index, limited, context);
        if (limited !== result) {
            notes.push(limitNote(limit, result.length));
            Object.defineProperty(limited, 'limitInfo', {
                value: { total: result.length, shown: limited.length },
                enumerable: false,
            });
            // Summary counts describe the FULL result set — the limit applies
            // to listed entries only (fix #237: the header claimed '0 calls'
            // for a called function whenever the definition filled the limit).
            // Non-enumerable so the JSON array shape is unchanged.
            Object.defineProperty(limited, 'summaryCounts', {
                value: {
                    definitions: result.filter(u => u.isDefinition).length,
                    calls: result.filter(u => u.usageType === 'call').length,
                    imports: result.filter(u => u.usageType === 'import').length,
                    // Exhaustive complement (fix #241): every non-definition
                    // record that isn't a call or import is a reference —
                    // same-name definer sites (usageType 'definition' with
                    // isDefinition false) used to render in NO band.
                    references: result.filter(u => !u.isDefinition &&
                        !['call', 'import', 'text', 'definition'].includes(u.usageType)).length,
                    otherDefinitions: result.filter(u => !u.isDefinition &&
                        u.usageType === 'definition').length,
                    text: result.filter(u => u.usageType === 'text').length,
                },
                enumerable: false, writable: true, configurable: true,
            });
        }
        // Escape-hatch integrity: usages is the raw name-match view, so it
        // must not silently omit matches in files UCN cannot parse (.rb in a
        // mixed repo). Counts ride a note + non-enumerable field; the
        // account-bearing commands list the actual sites.
        const accountTools = require('./account');
        const includePath = usagePathFilter(index, { file, in: p.in, exclude });
        const unsupportedMatches = accountTools.scanUnsupportedFiles(index, p.name, includePath);
        if (unsupportedMatches.lines > 0) {
            const langs = require('./source-universe').matchLabels(unsupportedMatches);
            notes.push(`${unsupportedMatches.lines} line(s) in ${unsupportedMatches.fileCount} ` +
                `unanalyzed file(s)${langs ? ` (${langs})` : ''} also match — ` +
                'NOT analyzed by UCN; verify with grep/ripgrep.');
            Object.defineProperty(limited, 'unsupportedMatches', {
                value: unsupportedMatches,
                enumerable: false, writable: true, configurable: true,
            });
        }
        // An inventory is incomplete wherever a path could not be searched
        // (asked after the scan above: a file that fails to read while being
        // scanned becomes such a path).
        const unsearched = require('./source-universe').unsearchedNote(index);
        if (unsearched) notes.push(unsearched);
        const failed = accountTools.scanFailedFiles(index, p.name, includePath);
        if (failed.unparsed.lines > 0) {
            notes.push(`${failed.unparsed.lines} matching line(s) in ${failed.unparsed.fileCount} unparsed file(s) were not classified: ${failed.unparsed.files.join(', ')}.`);
        }
        if (failed.unreadableFiles.length > 0) {
            notes.push(`${failed.unreadableFiles.length} unreadable file(s) could not be searched: ${failed.unreadableFiles.join(', ')}.`);
        }
        if (failed.unparsed.lines > 0 || failed.unreadableFiles.length > 0) {
            Object.defineProperty(limited, 'analysisGaps', {
                value: failed,
                enumerable: false, writable: true, configurable: true,
            });
        }
        return { ok: true, result: limited, note: notes.length ? notes.join(' ') : undefined };
    },

    toc: (index, p) => {
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };
        const result = index.getToc({
            detailed: p.detailed,
            topLevel: p.topLevel,
            all: p.all,
            top: num(p.top, undefined),
            file: p.file,
            // Normalized (fix #239) — a raw MCP CSV string iterated
            // per-character emptied whole projects (exclude=test vs .ts).
            exclude: toExcludeArray(p.exclude),
            in: p.in,
        });
        // Apply limit to detailed toc entries (symbols are in f.symbols.functions/classes arrays)
        const limit = num(p.limit, undefined);
        let note;
        if (limit && limit > 0 && !p.detailed) {
            // --limit only bounds the per-symbol listing, which compact mode
            // doesn't render (fix #234 — three campaign cells hit the silent
            // no-op; FLAG_APPLICABILITY lists limit for toc, so no
            // inapplicable-flag warning fires either).
            note = '--limit applies to the symbol listing — combine it with --detailed.';
        }
        if (limit && limit > 0 && p.detailed && result.files) {
            let totalEntries = result.files.reduce((s, f) => {
                const syms = f.symbols || {};
                return s + (syms.functions?.length || 0) + (syms.classes?.length || 0);
            }, 0);
            if (totalEntries > limit) {
                let remaining = limit;
                for (const f of result.files) {
                    const syms = f.symbols || {};
                    if (remaining <= 0) {
                        if (syms.functions) syms.functions = [];
                        if (syms.classes) syms.classes = [];
                        continue;
                    }
                    const fns = syms.functions?.length || 0;
                    const cls = syms.classes?.length || 0;
                    if (fns + cls <= remaining) {
                        remaining -= fns + cls;
                    } else {
                        if (syms.functions && remaining > 0) {
                            syms.functions = syms.functions.slice(0, remaining);
                            remaining -= syms.functions.length;
                        }
                        if (syms.classes && remaining > 0) {
                            syms.classes = syms.classes.slice(0, remaining);
                            remaining -= syms.classes.length;
                        } else if (syms.classes) {
                            syms.classes = [];
                        }
                    }
                }
                note = limitNote(limit, totalEntries);
            }
        }
        const tNote = truncationNote(index);
        if (tNote) note = note ? `${note}\n${tNote}` : tNote;
        return { ok: true, result, note };
    },

    search: (index, p) => {
        const fileErr = checkFilePatternMatch(index, p.file);
        // A text-only path exists even though it has no indexed symbols.
        // Keep the search disclosure available for an explicit file filter.
        if (fileErr && !require('./source-universe').universe(index).textOnly
            .some(entry => entry.relativePath.includes(p.file))) return unmatchedScope(fileErr);
        const fileNote = fileErr ? 'Only unanalyzed files match the file filter. Verify with grep/ripgrep.' : undefined;
        const { unsupportedSearchMatches } = require('./search');
        const scope = {
            caseSensitive: p.caseSensitive || false, in: p.in, file: p.file, exclude: toExcludeArray(p.exclude), hideTests: !p.includeTests,
        };
        // Detect structural search mode: any of these flags triggers index-based search
        const isStructural = commandMode('search', p) === 'structural';
        if (isStructural) {
            const topVal = rowLimit(p);
            const result = index.structuralSearch({
                term: p.term || p.name,
                type: p.type,
                param: p.param,
                receiver: p.receiver,
                returns: p.returns,
                decorator: p.decorator,
                exported: p.exported || false,
                unused: p.unused || false,
                ...scope,
                top: topVal || (p.lines ? undefined : paramDefault('limit', 'search', 'structural')),
            });
            if (result.meta.error) return { ok: false, error: result.meta.error };
            const unsupported = (!p.regex && (p.term || p.name))
                ? unsupportedSearchMatches(index, p.term || p.name, scope, true)
                : null;
            let note = result.meta.filesSkipped > 0
                ? `${result.meta.filesSkipped} test file(s) hidden by default (--include-tests).`
                : undefined;
            if (result.meta.pythonDynamicFiles) {
                note = combineNotes([note, `Skipped declarations in ${result.meta.pythonDynamicFiles} Python file(s) with a dynamic __all__. Use api to see estimated names.`]);
            }
            if (unsupported?.lines > 0) {
                Object.defineProperty(result, 'unsupportedMatches', {
                    value: unsupported,
                    enumerable: false, writable: true, configurable: true,
                });
                note = combineNotes([note, `${unsupported.lines} matching line(s) in ${unsupported.fileCount} unanalyzed file(s) were not structurally analyzed; verify with grep/ripgrep.`]);
            }
            if (fileNote && !unsupported?.lines) note = combineNotes([note, fileNote]);
            return { ok: true, result, structural: true, note };
        }

        const err = requireTerm(p.term);
        if (err) return { ok: false, error: err };
        // JSON is intentionally structured rather than byte-truncated, so
        // text search needs a row bound of its own: the default limit, with
        // total/truncated metadata for controlled expansion by an explicit
        // top/limit.
        const topVal = rowLimit(p);
        const effectiveLimit = topVal || (p.lines ? undefined : paramDefault('limit', 'search'));
        const result = index.search(p.term, {
            codeOnly: p.codeOnly || false,
            context: num(p.context, paramDefault('context')),
            ...scope,
            regex: p.regex,
            top: effectiveLimit,
        });
        if (result.meta) result.meta.testsExcluded = scope.hideTests;
        const notes = [];
        if (p.regex && fileNote) notes.push(fileNote);
        if (!p.regex) {
            const unsupported = unsupportedSearchMatches(index, p.term, scope);
            if (fileNote && !unsupported.lines) notes.push(fileNote);
            if (unsupported.lines > 0) {
                Object.defineProperty(result, 'unsupportedMatches', {
                    value: unsupported,
                    enumerable: false, writable: true, configurable: true,
                });
                notes.push(`${unsupported.lines} matching line(s) in ${unsupported.fileCount} unanalyzed file(s) were not searched; verify with grep/ripgrep.`);
            }
            const unsearched = require('./source-universe').unsearchedNote(index);
            if (unsearched) notes.push(unsearched);
        }
        const tNote = truncationNote(index);
        if (tNote) notes.push(tNote);
        return { ok: true, result, ...(notes.length && { note: notes.join('\n') }) };
    },

    tests: (index, p) => {
        const depth = num(p.depth, paramDefault('depth', 'tests'));
        if (depth > 0) {
            const response = HANDLERS.affectedTests(index, { ...p, depth });
            if (response.ok) addMode(response.result, 'affected');
            return response;
        }
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        // tests() accepts a FILE PATH as the target ("tests helper.go" — the
        // engine's isFilePath branch searches the basename). Class.method
        // splitting would shear the filename at the dot into
        // className='helper', name='go' and silently return nothing
        // (fix #239, G3-go-measured). Mirror the engine's file-path test.
        const testsTargetIsHandle = looksLikeHandle(p.name);
        const testsTargetIsFile = !testsTargetIsHandle && typeof p.name === 'string' && (
            p.name.includes('/') || p.name.includes('\\') ||
            /\.(js|ts|py|go|java|rs)$/.test(p.name));
        if (!testsTargetIsFile) applyClassMethodSyntax(p);
        if (!testsTargetIsFile && p.line) {
            const line = Number(p.line);
            const resolvedFile = p.file ? index.resolveFilePathForQuery(p.file) : null;
            const pinned = (index.symbols.get(p.name) || []).filter(d =>
                (d.startLine === line || d.nameLine === line) &&
                (!p.file || (typeof resolvedFile === 'string'
                    ? d.file === resolvedFile
                    : d.relativePath?.includes(p.file))));
            if (pinned.length === 1 && !p.className && pinned[0].className) {
                p.className = pinned[0].className;
            }
            const pinErr = checkDefinitionPin(index, p);
            if (pinErr) return pinErr;
        }
        if (p.file) {
            const fileErr = checkFilePatternMatch(index, p.file);
            if (fileErr) return { ok: false, error: fileErr };
            // Validate that the symbol exists in the target file
            const defs = index.find(p.name, { exact: true, file: p.file, className: p.className });
            if (defs.length === 0) {
                const allDefs = index.find(p.name, { exact: true });
                if (allDefs.length > 0) {
                    const files = allDefs.map(d => d.relativePath).join(', ');
                    return { ok: false, error: `Symbol "${p.name}" not found in files matching "${p.file}". Defined in: ${files}` };
                }
                return { ok: false, error: symbolNotFound(index, p.name) };
            }
        }
        const classErr = validateClassName(index, p.name, p.className);
        if (classErr) return { ok: false, error: classErr };
        let testsResolution = null;
        if (!testsTargetIsFile) {
            testsResolution = index.resolveSymbol(p.name, {
                file: p.file,
                className: p.className,
                line: p.line,
            });
            if (!testsResolution.def) return { ok: false, error: symbolNotFound(index, p.name) };
        }
        const result = index.tests(p.name, {
            callsOnly: p.callsOnly || false,
            integrationCandidates: true,
            className: p.className,
            // A line pin names one definition, including the file/line
            // parameters passed by a composed command such as show.
            ...(!testsTargetIsFile && p.line && testsResolution?.def && { definition: testsResolution.def }),
            // Bare ambiguous names use the same deterministic definition as
            // the rest of the semantic surface. The warning below discloses
            // that choice and gives the caller a stable file= escape hatch.
            file: p.file || testsResolution?.def?.relativePath,
            exclude: toExcludeArray(p.exclude),
        });
        addMode(result, 'direct');
        if (testsResolution?.warnings?.length > 0) {
            Object.defineProperty(result, 'warnings', {
                value: testsResolution.warnings,
                enumerable: false, writable: true, configurable: true,
            });
        }
        const testNotes = [];
        // No linked test file, whatever unverified rows the answer lists
        // apart (fix #513): the note says so, as the text does.
        if (require('./search').linkedTestFiles(result).length === 0) testNotes.push(NO_STATIC_TEST_LINK_NOTE);
        // Mixed-language honesty: test files in unsupported languages (RSpec
        // for a .rb service, etc.) are invisible to the static scan — say so
        // whenever the target name occurs in unsupported files at all.
        if (!testsTargetIsFile) {
            const unsupportedMatches = require('./account').scanUnsupportedFiles(index, p.name);
            if (unsupportedMatches.lines > 0) {
                const langs = require('./source-universe').matchLabels(unsupportedMatches);
                testNotes.push(`"${p.name}" also occurs on ${unsupportedMatches.lines} line(s) in ` +
                    `${unsupportedMatches.fileCount} unanalyzed file(s)${langs ? ` (${langs})` : ''} — ` +
                    'their test files are invisible to UCN; verify with grep/ripgrep.');
                Object.defineProperty(result, 'unsupportedMatches', {
                    value: unsupportedMatches,
                    enumerable: false, writable: true, configurable: true,
                });
            }
            const unsearched = require('./source-universe').unsearchedNote(index);
            if (unsearched) testNotes.push(unsearched);
        }
        return {
            ok: true,
            result,
            ...(testNotes.length > 0 && { note: testNotes.join(' ') }),
        };
    },

    affectedTests: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        applyClassMethodSyntax(p);
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };
        const classErr = validateClassName(index, p.name, p.className);
        if (classErr) return { ok: false, error: classErr };
        const pinErr = checkDefinitionPin(index, p);
        if (pinErr) return pinErr;
        const depthVal = num(p.depth, undefined);
        const result = index.affectedTests(p.name, {
            ...buildCallerOptions(p),
            depth: depthVal ?? 3,
            integrationCandidates: !p.callsOnly,
        });
        if (!result) return { ok: false, error: symbolNotFound(index, p.name, 'Function') };
        const note = treeNote(result);
        const tNote = truncationNote(index);
        const selectionNote = result.testFiles.length === 0 ? NO_STATIC_TEST_LINK_NOTE : null;
        const combined = [note, tNote, selectionNote].filter(Boolean).join('\n') || undefined;
        return { ok: true, result, ...(combined && { note: combined }) };
    },

    deadcode: (index, p) => {
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return unmatchedScope(fileErr);
        // A typo'd 'in' directory used to yield a clean-sounding 'No dead
        // code found.' (fix #243) — validate it like the file pattern.
        const inErr = validateInFilter(index, p.in);
        if (inErr) return unmatchedScope(inErr);
        let result = index.deadcode({
            includeExported: p.includeExported || false,
            includeDecorated: p.includeDecorated || false,
            includeTests: p.includeTests || false,
            exclude: toExcludeArray(p.exclude),
            in: p.in,
            file: p.file,
        });
        // Apply limit to dead code results (result is an array with custom properties)
        const limit = listingLimit(p, 'deadcode');
        let note;
        if (limit && limit > 0 && Array.isArray(result) && result.length > limit) {
            note = limitNote(limit, result.length);
            const sliced = result.slice(0, limit);
            // Preserve custom properties (excludedExported, excludedDecorated, excludedExternalContract) from deadcode()
            if (result.excludedExported != null) sliced.excludedExported = result.excludedExported;
            if (result.excludedDecorated != null) sliced.excludedDecorated = result.excludedDecorated;
            if (result.excludedExternalContract != null) sliced.excludedExternalContract = result.excludedExternalContract;
            if (result.excludedRuntimeContract != null) sliced.excludedRuntimeContract = result.excludedRuntimeContract;
            if (result.excludedConstructors != null) sliced.excludedConstructors = result.excludedConstructors;
            if (result.excludedDynamicDispatch != null) sliced.excludedDynamicDispatch = result.excludedDynamicDispatch;
            if (result.excludedRequiredSlot != null) sliced.excludedRequiredSlot = result.excludedRequiredSlot;
            if (result.projectKind != null) sliced.projectKind = result.projectKind;
            if (result.pythonImplicitExportFiles != null) sliced.pythonImplicitExportFiles = result.pythonImplicitExportFiles;
            if (result.pythonDynamicExportFiles) sliced.pythonDynamicExportFiles = result.pythonDynamicExportFiles;
            if (result.computedDispatch != null) sliced.computedDispatch = result.computedDispatch;
            if (result.reflection != null) sliced.reflection = result.reflection;
            if (result.coverage != null) sliced.coverage = result.coverage;
            // Truncation must be visible IN the JSON payload, not only in the
            // stderr note (fix #242) — the formatter reads this to emit
            // meta.total + truncated.
            Object.defineProperty(sliced, 'limitInfo', {
                value: { total: result.length, shown: limit },
                enumerable: false, writable: true, configurable: true,
            });
            result = sliced;
        }
        const tNote = truncationNote(index);
        if (tNote) note = note ? `${note}\n${tNote}` : tNote;
        return { ok: true, result, note };
    },

    entrypoints: (index, p) => {
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return unmatchedScope(fileErr);
        const { detectEntrypoints } = require('./entrypoints');
        // JAVA-2: tests ARE entry points (JUnit @Test, pytest fixtures,
        // Rust #[test], etc.) — show them by default. Previously this command
        // applied addTestExclusions() unconditionally, which stripped Java
        // *Tests.java entries while letting Rust #[test] through (asymmetric).
        // Tests are excluded by default, matching search/usages/deadcode —
        // an agent orienting via entrypoints needs the routes that describe
        // the project, not every fixture route under test/. --include-tests
        // restores the full universe; --exclude-tests stays accepted as the
        // explicit spelling of the default. Internal consumers (reachability
        // seeding, check's orphan detection) call detectEntrypoints directly
        // and always see the full universe.
        const userExclude = toExcludeArray(p.exclude);
        const exclude = p.includeTests === true
            ? userExclude
            : addTestExclusions(userExclude);
        const fullResult = detectEntrypoints(index, {
            type: p.type,
            framework: p.framework,
            file: p.file,
            exclude: userExclude,
        });
        if (fullResult && fullResult.error) {
            return { ok: false, error: fullResult.message || fullResult.error };
        }
        let result = p.includeTests === true
            ? fullResult
            : detectEntrypoints(index, {
                type: p.type,
                framework: p.framework,
                file: p.file,
                exclude,
            });
        if (result && result.error) {
            return { ok: false, error: result.message || result.error };
        }
        const hiddenTests = p.includeTests === true || !Array.isArray(fullResult)
            ? 0
            : Math.max(0, fullResult.length - result.length);
        Object.defineProperty(result, 'filterInfo', {
            value: { hiddenTests, testsIncluded: p.includeTests === true },
            enumerable: false, writable: true, configurable: true,
        });
        const limit = num(p.limit, undefined);
        let note = hiddenTests > 0
            ? `${hiddenTests} test-path entry point(s) hidden by default. Use --include-tests to include them.`
            : undefined;
        if (limit && limit > 0 && Array.isArray(result) && result.length > limit) {
            const limitMessage = limitNote(limit, result.length);
            note = note ? `${note}\n${limitMessage}` : limitMessage;
            const sliced = result.slice(0, limit);
            // Full-set size travels with the payload so --json can carry
            // meta.total + truncated (fix #247 — mirrors deadcode's #242
            // shape; the stderr note alone loses the signal).
            Object.defineProperty(sliced, 'limitInfo', {
                value: { total: result.length, shown: limit },
                enumerable: false, writable: true, configurable: true,
            });
            Object.defineProperty(sliced, 'filterInfo', {
                value: result.filterInfo,
                enumerable: false, writable: true, configurable: true,
            });
            result = sliced;
        }
        return { ok: true, result, note };
    },

    endpoints: (index, p) => {
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return unmatchedScope(fileErr);
        // The method is one of the table's verbs in any letter case; a typo
        // is refused there instead of filtering everything out.
        const normMethod = p.method != null && String(p.method).trim() !== ''
            ? String(p.method).trim().toUpperCase()
            : null;
        const { endpoints, ENDPOINT_FRAMEWORKS } = require('./bridge');
        // HIGH-2: --unmatched implies --bridge (we need bridges to know what's
        // unmatched). Without bridges computed, we can't separate matched from
        // unmatched on either side.
        const wantUnmatched = !!p.unmatched;
        const wantBridge = !!p.bridge || wantUnmatched;
        const result = endpoints(index, {
            bridge: wantBridge,
            // Determine matches on both sides before projecting one side.
            serverOnly: !wantBridge && !!p.serverOnly,
            clientOnly: !wantBridge && !!p.clientOnly,
            exclude: toExcludeArray(p.exclude),
            unmatched: wantUnmatched,
            method: normMethod,
            prefix: p.prefix || null,
            showUncertain: !p.hideUncertain,
            in: p.in,
            excludeTests: !!p.excludeTests,
        });
        const framework = p.framework && String(p.framework).trim().toLowerCase();
        if (framework) {
            const present = [...result.routes, ...result.requests].map(row => row.framework).filter(Boolean);
            const known = [...new Set([...ENDPOINT_FRAMEWORKS, ...present])].sort();
            if (!known.includes(framework)) {
                return {
                    ok: false,
                    error: `Invalid endpoints framework "${p.framework}". Valid: ${known.join(', ')}.`,
                };
            }
        }
        // Select an endpoint on either side of a bridge. A combination of
        // filters must hold on the same endpoint, not one on each side.
        if (p.file || framework) {
            const selected = row => (!p.file || row.file.includes(p.file)) &&
                (!framework || row.framework === framework);
            for (const key of ['routes', 'requests', 'unmatchedRoutes', 'unmatchedRequests', 'uncertainRequests']) {
                result[key] = result[key].filter(selected);
            }
            result.bridges = result.bridges.filter(b => selected(b.route) || selected(b.request));
        }
        if (wantUnmatched) {
            // Matched records must not leak back through the JSON inventory.
            result.bridges = [];
            if (p.serverOnly) result.unmatchedRequests = [];
            if (p.clientOnly) result.unmatchedRoutes = [];
            result.routes = result.unmatchedRoutes;
            result.requests = result.unmatchedRequests;
            result.uncertainRequests = [];
        }
        const note = limitEndpoints(result, num(p.limit, undefined), wantBridge);
        // Recompute meta after filtering
        result.meta = {
            ...result.meta,
            ...(wantBridge && (p.file || p.framework) && { filteredBridges: true }),
            totalRoutes: result.routes.length,
            testRoutes: result.routes.filter(r => r.isTest).length,
            totalRequests: result.requests.length,
            uncertainRequests: (result.uncertainRequests || []).length,
            totalBridges: result.bridges.length,
            unmatchedRoutes: result.unmatchedRoutes.length,
            unmatchedRequests: result.unmatchedRequests.length,
            byFramework: result.routes.reduce((acc, r) => {
                acc[r.framework] = (acc[r.framework] || 0) + 1;
                return acc;
            }, {}),
        };
        // Pass display flags through to formatter via result properties.
        // (HIGH-2: --unmatched implies --bridge for computation, but the
        // formatter needs to know which mode the user ASKED for so it can
        // suppress the "Matched" section in unmatched-only mode.)
        result._bridge = wantBridge;
        result._unmatched = wantUnmatched;
        result._serverOnly = !!p.serverOnly;
        result._clientOnly = !!p.clientOnly;
        result._limit = p.limit;
        return { ok: true, result, note };
    },

    // ── Extracting Code ─────────────────────────────────────────────────

    fn: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        // Comma lists split Class.method PER ITEM below — the whole-string
        // splitter mangled "helper,Service.buildUrl" into className
        // "helper,Service" (fix #252). Handles contain no commas.
        if (p.name.includes(',')) applyHandleSyntax(p);
        else applyClassMethodSyntax(p);
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };
        if (p.className) {
            const classErr = validateClassName(index, p.name, p.className);
            if (classErr) return { ok: false, error: classErr };
        }

        const fnNames = p.name.includes(',')
            ? p.name.split(',').map(n => n.trim()).filter(Boolean)
            : [p.name];

        const entries = [];
        const notes = [];
        const maxLines = num(p.maxLines, null);
        if (p.maxLines != null &&
            (maxLines === null || !Number.isInteger(maxLines) || maxLines < 1)) {
            return { ok: false, error: '--max-lines must be a positive integer.' };
        }

        for (const fnName of fnNames) {
            // For comma-separated names, each may have Class.method syntax
            const fnSplit = splitClassMethod(fnName);
            const actualName = fnSplit ? fnSplit.methodName : fnName;
            const fnClassName = fnSplit ? fnSplit.className : p.className;
            let matches = index.find(actualName, { file: p.file, className: fnClassName, skipCounts: true })
                .filter(m => m.type === 'function' || m.params !== undefined ||
                    isAccessorDefinition(m));

            // Line pin from a stable handle or explicit line= (fix #249:
            // `fn both.js:5:run` returned the OTHER same-name def — the
            // pin's whole point is exactness, so a non-matching line errors
            // instead of falling back).
            const pinLine = num(p.line, null);
            if (pinLine != null && matches.length > 0) {
                const atLine = matches.filter(m => m.startLine === pinLine || m.nameLine === pinLine);
                if (atLine.length === 0) {
                    notes.push(`No definition of "${fnName}" at line ${pinLine}. Found: ${matches.map(m => `${m.relativePath}:${m.startLine}`).join(', ')}.`);
                    continue;
                }
                matches = atLine;
            }

            if (matches.length === 0) {
                // Check if it's a class — suggest `class` command instead
                const classMatches = index.find(actualName, { file: p.file, className: fnClassName, skipCounts: true })
                    .filter(m => CLASS_KIND_TYPES.includes(m.type));
                if (classMatches.length > 0) {
                    {
                    const kind = classMatches[0].type;
                    const article = /^[aeiou]/.test(kind) ? 'an' : 'a';
                    notes.push(`"${fnName}" is ${article} ${kind}, not a function. Use \`source ${fnName}\` to extract it.`);
                }
                } else if ((index.symbols.get(actualName) || []).some(s => s.type === 'macro')) {
                    notes.push(`"${fnName}" is a macro. Use \`source <file>:<start>-<end>\` for its body.`);
                } else {
                    notes.push(`Function "${fnName}" not found.`);
                }
                continue;
            }

            // Fuzzy substitution is never silent (fix #248: `fn run`
            // returned runAll with no indication).
            const isFuzzy = !matches.some(m => m.name === actualName);
            if (isFuzzy) {
                const shown = [...new Set(matches.map(m => m.name))].join('", "');
                notes.push(`No exact match for "${fnName}" — showing closest match: "${shown}".`);
            }

            // --all and the disambiguation note apply whenever the pattern
            // matched several definitions — a --file filter narrows the set
            // but does not make it single (fix #248: with --file, extra
            // in-file matches were silently dropped in three languages).
            if (matches.length > 1 && p.all) {
                for (const m of matches) {
                    const fullCode = readAndExtract(m);
                    const totalLines = m.endLine - m.startLine + 1;
                    const truncated = !!maxLines && totalLines > maxLines;
                    const code = truncated
                        ? fullCode.split('\n').slice(0, maxLines).join('\n')
                        : fullCode;
                    entries.push({ match: m, code, totalLines, truncated,
                        shownLines: truncated ? maxLines : totalLines });
                }
                continue;
            }

            const match = matches.length > 1
                ? pickBestDefinition(matches)
                : matches[0];

            if (matches.length > 1) {
                const others = matches.filter(m => m !== match)
                    .map(m => `${m.relativePath}:${m.startLine}`).join(', ');
                const what = isFuzzy ? 'fuzzy matches' : 'definitions';
                notes.push(`Found ${matches.length} ${what} for "${fnName}". Showing ${match.relativePath}:${match.startLine}. Also in: ${others}. ${disambiguationHint(matches, match, p.file)}`);
            }

            const fullCode = readAndExtract(match);
            const totalLines = match.endLine - match.startLine + 1;
            const truncated = !!maxLines && totalLines > maxLines;
            const code = truncated
                ? fullCode.split('\n').slice(0, maxLines).join('\n')
                : fullCode;
            entries.push({ match, code, totalLines, truncated,
                shownLines: truncated ? maxLines : totalLines });
        }

        if (entries.length === 0 && notes.length > 0) {
            return { ok: false, error: notes.join('\n') };
        }
        return { ok: true, result: { entries }, note: notes.length ? notes.map(n => 'Note: ' + n).join('\n') : undefined };
    },

    class: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        // Stable handles roundtrip here too (fix #249: `class svc.js:7:Service`
        // errored "not found" — find→class was the one broken hop).
        applyHandleSyntax(p);
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };

        let matches = index.find(p.name, { file: p.file, skipCounts: true })
            .filter(m => CLASS_KIND_TYPES.includes(m.type));

        const classPinLine = num(p.line, null);
        if (classPinLine != null && matches.length > 0) {
            const atLine = matches.filter(m => m.startLine === classPinLine || m.nameLine === classPinLine);
            if (atLine.length === 0) {
                return { ok: false, error: `No definition of "${p.name}" at line ${classPinLine}. Found: ${matches.map(m => `${m.relativePath}:${m.startLine}`).join(', ')}.` };
            }
            matches = atLine;
        }

        if (matches.length === 0) {
            // Cross-kind hint parity with fn (fix #252): a function by this
            // name deserves a redirect, not a bare "not found".
            const fnMatches = index.find(p.name, { file: p.file, skipCounts: true })
                .filter(m => m.type === 'function' || (m.params !== undefined && !CLASS_KIND_TYPES.includes(m.type)));
            if (fnMatches.length > 0) {
                return { ok: false, error: `Class "${p.name}" not found — "${p.name}" is a ${fnMatches[0].type}. Use \`source ${p.name}\` instead.` };
            }
            return { ok: false, error: symbolNotFound(index, p.name, 'Class') };
        }

        const entries = [];
        const notes = [];
        const maxLines = num(p.maxLines, null);

        if (p.maxLines != null && (maxLines === null || !Number.isInteger(maxLines) || maxLines < 1)) {
            return { ok: false, error: '--max-lines must be a positive integer.' };
        }

        // Fuzzy substitution is never silent (fix #248).
        const classFuzzy = !matches.some(m => m.name === p.name);
        if (classFuzzy) {
            const shown = [...new Set(matches.map(m => m.name))].join('", "');
            notes.push(`No exact match for "${p.name}" — showing closest match: "${shown}".`);
        }

        if (matches.length > 1 && p.all) {
            for (const m of matches) {
                const fullCode = readAndExtract(m);
                const totalLines = m.endLine - m.startLine + 1;
                const truncated = !!maxLines && totalLines > maxLines;
                const code = truncated ? fullCode.split('\n').slice(0, maxLines).join('\n') : fullCode;
                entries.push({ match: m, code, totalLines, summaryMode: false, truncated,
                    ...(truncated && { maxLines }) });
            }
            return { ok: true, result: { entries }, note: notes.length ? notes.map(n => 'Note: ' + n).join('\n') : undefined };
        }

        const match = matches.length > 1
            ? pickBestDefinition(matches)
            : matches[0];

        if (matches.length > 1) {
            const others = matches.filter(m => m !== match)
                .map(m => `${m.relativePath}:${m.startLine}`).join(', ');
            const what = classFuzzy ? 'fuzzy matches' : 'definitions';
            notes.push(`Found ${matches.length} ${what} for "${p.name}". Showing ${match.relativePath}:${match.startLine}. Also in: ${others}. ${disambiguationHint(matches, match, p.file)}`);
        }

        const totalLines = match.endLine - match.startLine + 1;

        // Large class summary mode (>200 lines, no maxLines)
        if (totalLines > 200 && !maxLines && !p.raw) {
            const methods = index.findMethodsForType(match.name, match);
            entries.push({ match, code: null, methods, totalLines, summaryMode: true, truncated: false });
            return { ok: true, result: { entries }, note: notes.length ? notes.map(n => 'Note: ' + n).join('\n') : undefined };
        }

        // Truncated mode (maxLines specified and class exceeds it)
        if (maxLines && totalLines > maxLines) {
            const content = fs.readFileSync(match.file, 'utf-8');
            const fileLines = content.split('\n');
            const truncated = fileLines.slice(match.startLine - 1, match.startLine - 1 + maxLines);
            const code = cleanHtmlScriptTags(truncated, detectLanguage(match.file), content, match).join('\n');
            entries.push({ match, code, totalLines, summaryMode: false, truncated: true, maxLines });
            return { ok: true, result: { entries }, note: notes.length ? notes.map(n => 'Note: ' + n).join('\n') : undefined };
        }

        // Full extraction
        const code = readAndExtract(match);
        entries.push({ match, code, totalLines, summaryMode: false, truncated: false });
        return { ok: true, result: { entries }, note: notes.length ? notes.map(n => 'Note: ' + n).join('\n') : undefined };
    },

    lines: (index, p) => {
        const err = requireFile(p.file);
        if (err) return { ok: false, error: err };
        if (!p.range || (typeof p.range === 'string' && !p.range.trim())) {
            return { ok: false, error: 'Line range is required (e.g. "10-20" or "15").' };
        }

        const rangeStr = String(p.range).trim();
        const rangeMatch = rangeStr.match(/^(\d+)(?:-(\d+))?$/);
        if (!rangeMatch) {
            return { ok: false, error: `Invalid line range: "${p.range}". Expected format: <start>-<end> or <line>.` };
        }

        const rawStart = parseInt(rangeMatch[1], 10);
        const rawEnd = rangeMatch[2] !== undefined ? parseInt(rangeMatch[2], 10) : rawStart;
        if (rawStart < 1 || rawEnd < 1) {
            return { ok: false, error: 'Invalid line range: line numbers must be >= 1.' };
        }

        // Auto-swap reversed ranges
        const startLine = Math.min(rawStart, rawEnd);
        const endLine = Math.max(rawStart, rawEnd);

        // Ambiguity-aware resolution (fix #248: an ambiguous basename
        // reported "File not found" — factually wrong; imports/exporters
        // list the candidates for the same input).
        const resolved = index.resolveFilePathForQuery(p.file);
        const resolveErr = checkFileError(typeof resolved === 'string' ? null : resolved, p.file, index);
        if (resolveErr) return { ok: false, error: resolveErr };
        const filePath = resolved;

        const content = fs.readFileSync(filePath, 'utf-8');
        const fileLines = content.split('\n');
        // A trailing newline is a line TERMINATOR, not a phantom last line
        // (fix #248: a 279-line file counted as 280 — the empty split tail
        // was retrievable and skewed the bounds error).
        if (fileLines.length > 1 && fileLines[fileLines.length - 1] === '') {
            fileLines.pop();
        }

        if (startLine > fileLines.length) {
            return { ok: false, error: `Line ${startLine} is out of bounds. File has ${fileLines.length} lines.` };
        }

        const actualEnd = Math.min(endLine, fileLines.length);
        const extracted = [];
        for (let i = startLine - 1; i < actualEnd; i++) {
            extracted.push(fileLines[i]);
        }

        return {
            ok: true,
            result: {
                filePath,
                relativePath: path.relative(index.root, filePath),
                lines: extracted,
                startLine,
                endLine: actualEnd,
            },
        };
    },

    // ── File Dependencies ───────────────────────────────────────────────

    imports: (index, p) => {
        const err = requireFile(p.file);
        if (err) return { ok: false, error: err };
        const result = index.imports(p.file);
        const fileErr = checkFileError(result, p.file, index);
        if (fileErr) return { ok: false, error: fileErr };
        return { ok: true, result };
    },

    exporters: (index, p) => {
        const err = requireFile(p.file);
        if (err) return { ok: false, error: err };
        const result = index.exporters(p.file);
        const fileErr = checkFileError(result, p.file, index);
        if (fileErr) return { ok: false, error: fileErr };
        return { ok: true, result };
    },

    fileExports: (index, p) => {
        const err = requireFile(p.file);
        if (err) return { ok: false, error: err };
        const result = index.fileExports(p.file);
        const fileErr = checkFileError(result, p.file, index);
        if (fileErr) return { ok: false, error: fileErr };
        const note = combineNotes([exportLimits(result.apiInfo), result.apiInfo?.pythonDynamicFiles &&
            'This file has a dynamic __all__. Its public names are estimates.']);
        return { ok: true, result, ...(note && { note }) };
    },

    graph: (index, p) => {
        const err = requireFile(p.file);
        if (err) return { ok: false, error: err };
        const result = index.graph(p.file, {
            direction: p.direction || paramDefault('direction', 'deps'),
            maxDepth: num(p.depth, paramDefault('depth', 'deps')),
            exclude: toExcludeArray(p.exclude),
        });
        if (result && result.error === 'invalid-direction') {
            return { ok: false, error: result.message };
        }
        const fileErr = checkFileError(result, p.file, index);
        if (fileErr) return { ok: false, error: fileErr };
        return { ok: true, result };
    },

    circularDeps: (index, p) => {
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };
        const result = index.circularDeps({
            file: p.file,
            exclude: toExcludeArray(p.exclude),
        });
        return { ok: true, result };
    },

    // ── Refactoring ─────────────────────────────────────────────────────

    verify: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        applyClassMethodSyntax(p);
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };
        const classErr = validateClassName(index, p.name, p.className);
        if (classErr) return { ok: false, error: classErr };
        const pinErr = checkDefinitionPin(index, p);
        if (pinErr) return pinErr;
        const result = index.verify(p.name, {
            file: p.file,
            className: p.className,
            // Pin to an exact definition (stable-handle roundtrip: `verify
            // lib.js:4:save`). resolveSymbol filters by startLine — without
            // this passthrough the pin was silently dropped and scoring picked
            // among same-name defs (fix #227).
            ...(p.line && { line: p.line }),
            // BUG-H3: pass through user-supplied flags. Verify defaults to including
            // method calls (current behavior) so call-arity checks reach all forms,
            // including obj.method() invocations. User can disable with
            // --no-include-methods.
            ...(p.includeMethods !== undefined && { includeMethods: p.includeMethods }),
            ...(p.includeUncertain !== undefined && { includeUncertain: p.includeUncertain }),
            // The revision whose declaration the call sites were written
            // against (default HEAD).
            ...(typeof p.base === 'string' && p.base.trim() && { base: p.base.trim(), checkBaseRef: true }),
        });
        if (result && result.found === false) {
            return { ok: false, error: symbolNotFound(index, p.name, 'Function') };
        }
        return { ok: true, result };
    },

    plan: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        applyClassMethodSyntax(p);
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return { ok: false, error: fileErr };
        const classErr = validateClassName(index, p.name, p.className);
        if (classErr) return { ok: false, error: classErr };
        const pinErr = checkDefinitionPin(index, p);
        if (pinErr) return pinErr;
        if (p.delete) {
            // The same eligibility rule the dead-code audit runs over every
            // name, asked about this one declaration (core/deletion.js).
            const resolved = index.resolveSymbol(p.name, {
                file: p.file, className: p.className, line: p.line,
            });
            if (!resolved.def) return { ok: false, error: symbolNotFound(index, p.name) };
            const assessment = require('./deletion').assessDeletion(index, resolved.def);
            return { ok: true, result: {
                found: true, operation: 'delete', ...assessment,
                // Which declaration a bare name selected, and the others it
                // could have meant: the verdict is about one of them.
                ...(resolved.warnings.length > 0 && { warnings: resolved.warnings }),
            } };
        }
        if (!p.addParam && !p.removeParam && !p.renameTo) {
            return { ok: false, error: 'Plan requires an operation: add_param, remove_param, rename_to, or delete.' };
        }
        const result = index.plan(p.name, {
            // Use the spelling validated above for edits and conflict checks.
            addParam: p.addParam?.trim(),
            removeParam: p.removeParam?.trim(),
            renameTo: p.renameTo?.trim(),
            defaultValue: p.defaultValue,
            file: p.file,
            className: p.className,
            // Exact-definition pin (stable-handle roundtrip) — see verify.
            ...(p.line && { line: p.line }),
        });
        if (result && result.found === false) {
            return { ok: false, error: symbolNotFound(index, p.name, 'Function') };
        }
        if (result && result.error) return { ok: false, error: result.error };
        return { ok: true, result };
    },

    diffImpact: (index, p) => {
        // A staged diff describes the git index: its new side is read from
        // the tree that holds it (core/snapshot.js), never from a worktree
        // that has moved on.
        const { resolveTarget, rebasePaths } = require('./snapshot');
        let target = null;
        try {
            target = resolveTarget(index, { staged: !!p.staged });
        } catch (e) {
            if (!e || e.code !== 'staged-snapshot-unavailable') throw e;
            // Outside a repository the diff itself says so, below. Anything
            // else is a staged tree that could not be read: an answer from
            // the worktree would be an answer about another tree.
            if (e.reason !== 'not-a-repository') {
                return { ok: false, error: `The staged tree could not be exported and indexed (${e.message}); nothing was analyzed.` };
            }
        }
        let result, stagedLinks;
        try {
            const view = target ? target.index : index;
            result = view.diffImpact({
                base: p.base || paramDefault('base'),
                staged: p.staged || false,
                file: p.file,
                all: !!p.all,
                top: rowLimit(p),
                ...(target && { repoRoot: target.repoRoot }),
            });
            // Paths of an exported snapshot are reported where the
            // repository has them.
            if (target && target.ephemeral) rebasePaths(result, target.index.root, target.repoRoot);
            if (p.staged) stagedLinks = externalSymlinkSummary(view);
        } finally {
            if (target) target.dispose();
        }
        const limit = num(p.limit, undefined);
        let note;
        if (limit && limit > 0 && result) {
            const groups = ['functions', 'symbols', 'newSymbols', 'deletedSymbols', 'moduleLevelChanges', 'newFunctions', 'deletedFunctions'];
            const total = groups.reduce((sum, key) => sum + (result[key]?.length || 0), 0);
            if (total > limit) {
                let remaining = limit;
                const limited = { ...result };
                for (const key of groups) {
                    const values = result[key] || [];
                    limited[key] = values.slice(0, Math.max(0, remaining));
                    remaining -= limited[key].length;
                }
                limited.limitInfo = { total, shown: limit };
                result = limited;
                note = limitNote(limit, total);
            }
        }
        if (stagedLinks && result) Object.defineProperty(result, 'externalSymlinks', { value: stagedLinks });
        return { ok: true, result, note };
    },

    // ── Other ───────────────────────────────────────────────────────────

    typedef: (index, p) => {
        const err = requireName(p.name);
        if (err) return { ok: false, error: err };
        applyClassMethodSyntax(p);
        const fileErr = checkFilePatternMatch(index, p.file);
        if (fileErr) return unmatchedScope(fileErr);
        const classErr = validateClassName(index, p.name, p.className);
        if (classErr) return { ok: false, error: classErr };
        if (p.line) {
            const pinErr = checkDefinitionPin(index, p);
            if (pinErr) return pinErr;
        }
        const result = index.typedef(p.name, {
            exact: !!p.line || p.exact || false,
            className: p.className,
            file: p.file,
            exclude: applyTestExclusions(p.exclude, p.includeTests),
            in: p.in,
        });
        return { ok: true, result: p.line ? result.filter(item =>
            item.startLine === Number(p.line) || item.nameLine === Number(p.line)) : result };
    },

    stacktrace: (index, p) => {
        if (!p.stack || (typeof p.stack === 'string' && !p.stack.trim())) {
            return { ok: false, error: 'Stack trace text is required.' };
        }
        const result = index.parseStackTrace(p.stack);
        return { ok: true, result };
    },

    api: (index, p) => {
        if (p.file && typeof index.resolveFilePathForQuery(p.file) !== 'string') {
            const fileErr = checkFilePatternMatch(index, p.file);
            if (fileErr) return unmatchedScope(fileErr);
        }
        const inErr = validateInFilter(index, p.in);
        if (inErr) return unmatchedScope(inErr);
        let result = index.api(p.file, { in: p.in, includeTests: p.includeTests });
        if (p.file) {
            const fileErr = checkFileError(result, p.file, index);
            if (fileErr) return { ok: false, error: fileErr };
        }
        // Apply limit to api results (api returns an array)
        const limit = listingLimit(p, 'api');
        let note;
        if (limit && limit > 0 && Array.isArray(result)) {
            const { items, total, limited } = applyLimit(result, limit);
            const apiInfo = result.apiInfo;
            if (limited) {
                note = limitNote(limit, total);
                // Full-set size travels with the payload for --json
                // (fix #251 — the deadcode/entrypoints #242/#247 shape).
                Object.defineProperty(items, 'limitInfo', {
                    value: { total, shown: limit },
                    enumerable: false, writable: true, configurable: true,
                });
            }
            if (apiInfo) {
                Object.defineProperty(items, 'apiInfo', {
                    value: apiInfo,
                    enumerable: false, writable: true, configurable: true,
                });
            }
            result = items;
        }
        if (result.apiInfo?.pythonDynamicFiles) {
            const dynamic = `${result.apiInfo.pythonDynamicFiles} Python file(s) have a dynamic __all__. Their public names are estimates.`;
            note = note ? `${note}\n${dynamic}` : dynamic;
        }
        if (result.apiInfo?.excludedTestFiles > 0) {
            const excluded = `${result.apiInfo.excludedTestFiles} test file(s) excluded from API; use --include-tests to include them, or name an exact file.`;
            note = note ? `${note}\n${excluded}` : excluded;
        }
        note = combineNotes([note, exportLimits(result.apiInfo)]);
        return { ok: true, result, note };
    },

    stats: (index, p) => {
        // MEDIUM-7: validate `--top`. Previously non-numeric, zero, and
        // negative values silently fell back to 10 — confusing when a typo
        // hides a request to show MORE entries.
        // BUG-2: reject 0 and negative explicitly — the rendering ("top 0 of
        // 718 called: (no inbound calls detected)") was misleading because
        // it implied no calls exist when the user simply asked for nothing.
        let top;
        let note;
        if (p.top != null) {
            const raw = String(p.top).trim();
            const n = Number(raw);
            if (raw === '' || isNaN(n) || !isFinite(n)) {
                return {
                    ok: false,
                    error: `Invalid --top value: must be a positive integer (got "${p.top}")`,
                };
            }
            if (!Number.isInteger(n)) {
                return {
                    ok: false,
                    error: `Invalid --top value: must be an integer (got ${n})`,
                };
            }
            if (n <= 0) {
                return {
                    ok: false,
                    error: `Invalid --top value: must be a positive integer (got ${n})`,
                };
            }
            if (n > 10000) {
                top = 10000;
                note = `--top capped at 10000 (requested ${n})`;
            } else {
                top = n;
            }
        }
        // --top only shapes the --hot leaderboard (fix #251: validated then
        // silently ignored without it).
        if (p.top != null && !p.hot) {
            const depNote = 'Note: --top applies to the --hot leaderboard — add --hot to rank functions by call count.';
            note = note ? `${note}\n${depNote}` : depNote;
        }
        const result = index.getStats({
            functions: p.functions || false,
            hot: p.hot || false,
            top,
            file: p.file,
            in: p.in,
            exclude: toExcludeArray(p.exclude),
        });
        return note ? { ok: true, result, note } : { ok: true, result };
    },

    auditAsync: (index, p) => {
        if (p.file) {
            const fileErr = checkFilePatternMatch(index, p.file);
            if (fileErr) return unmatchedScope(fileErr);
        }
        let result = index.auditAsync({
            file: p.file,
            exclude: toExcludeArray(p.exclude),
        });
        // Apply limit to the issues array.
        const limit = num(p.limit, undefined);
        let note;
        if (limit && limit > 0 && result && Array.isArray(result.issues) && result.issues.length > limit) {
            note = limitNote(limit, result.issues.length);
            result = { ...result, issues: result.issues.slice(0, limit) };
        }
        const tNote = truncationNote(index);
        if (tNote) note = note ? `${note}\n${tNote}` : tNote;
        return { ok: true, result, note };
    },

    // ── Expand (context drill-down) ──────────────────────────────────────

    expand: (index, p) => {
        if (p.itemNum == null || isNaN(p.itemNum)) {
            return { ok: false, error: 'Item number is required.' };
        }
        if (!p.match) {
            if (p.itemCount > 0) {
                const scopeHint = p.symbolName ? ` (from context for "${p.symbolName}")` : '';
                return { ok: false, error: `Item ${p.itemNum} not found${scopeHint}. Available: 1-${p.itemCount}` };
            }
            return { ok: false, error: 'No expandable items. Run show first.' };
        }
        const rendered = renderExpandItem(p.match, index.root, { validateRoot: p.validateRoot || false });
        if (!rendered.ok) return { ok: false, error: rendered.error };
        return { ok: true, result: rendered };
    },
};

// ============================================================================
// MAIN DISPATCH
// ============================================================================

/**
 * Execute a UCN command.
 *
 * @param {object} index - Built ProjectIndex instance
 * @param {string} command - Canonical command name (camelCase)
 * @param {object} params - Normalized parameters
 * @returns {{ ok: boolean, result?: any, error?: string }}
 */
function execute(index, command, params = {}) {
    const handler = HANDLERS[command];
    if (!handler) {
        return { ok: false, error: `Unknown command: ${command}` };
    }
    // Handlers normalize params in place (handle syntax, Class.method
    // splitting) — dispatch on a shallow copy so the caller's object
    // survives reuse (fix #255: `execute(index, 'fn', p)` rewrote p.name
    // 'Service.buildUrl' → 'buildUrl' + className, corrupting a reused or
    // logged params object; a frozen object silently no-oped the
    // normalizers and returned wrong not-found answers).
    params = scopeProjectPaths(command, params, '.');
    if (command === 'source') params = sourceRangeTarget(params);
    // Listing completeness belongs to execution, including direct API calls.
    if (params.lines) params.all = true;
    // Composed commands share one source snapshot and its derived facts.
    // Child operations still balance their scopes; the outer command owns
    // the lifetime so summary/relationships/source do not repeat reads.
    let operation = false;
    try {
        if (typeof index?._beginOp === 'function' && typeof index?._endOp === 'function') {
            index._beginOp();
            operation = true;
        }
        if (PUBLIC_COMMAND_SET.has(command)) {
            const validationError = validatePublicParams(command, params);
            if (validationError) return { ok: false, error: validationError };
        }
        // Public JSON paths and pasted stack frames may be absolute. Resolve
        // only indexed files, then use the same relative scope as our handles.
        if (params.file && path.isAbsolute(params.file)) {
            params.file = exactIndexedFile(index, params.file)?.relativePath || params.file;
        }
        const pin = parseSymbolHandle(params.name);
        if (pin) {
            // After a deletion even a unique suffix can point at an unrelated
            // definition. Only file queries and bare locations allow shortcuts.
            const named = pin.name && PUBLIC_COMMAND_SET.has(command) && FLAG_APPLICABILITY[command].includes('name');
            const entry = named || path.isAbsolute(pin.file) ? exactIndexedFile(index, pin.file) : null;
            if (named && !entry) {
                const member = splitClassMethod(pin.name);
                const definitions = member
                    ? (index.symbols.get(member.methodName) || []).filter(d => d.className === member.className)
                    : index.symbols.get(pin.name) || [];
                return refusedPin(`No files matched the exact handle path "${pin.file}". Use find to refresh the handle.`, definitions);
            }
            if (entry && entry.relativePath !== pin.file) {
                params.name = entry.relativePath + params.name.slice(pin.file.length);
                pin.file = entry.relativePath;
            }
        }
        // A matching file filter may narrow a search, but cannot broaden
        // a handle to other files with a definition on the same line.
        // For usages the explicit file scopes the listed sites independently.
        if (pin && command !== 'usages' && command !== 'search') {
            if (params.file) {
                const resolved = index.resolveFilePathForQuery(pin.file);
                const target = typeof resolved === 'string' ? index.files.get(resolved).relativePath : pin.file;
                if (!target.includes(path.normalize(params.file))) {
                    return { ok: false, error: `File filter "${params.file}" conflicts with handle "${params.name}".` };
                }
                params.file = target;
            }
            if (params.line && Number(params.line) !== pin.line) {
                return { ok: false, error: `Line ${params.line} conflicts with handle "${params.name}".` };
            }
        }
        // Resolve name-less handles (e.g. `lib.js:42`) via index lookup before dispatch.
        // Handles WITH a name suffix are handled later by applyClassMethodSyntax.
        if (pin && !pin.name) {
            const sym = lookupByLocation(index, pin.file, pin.line);
            if (sym) {
                params.name = sym.name;
                if (!params.file) params.file = pin.file;
                if (!params.line) params.line = pin.line;
            }
        }
        const response = handler(index, params);
        response.projectRoot = index.root;
        if (response.unmatchedScope || (response.ok && response.result?.ok !== false)) {
            if (response.unmatchedScope) delete response.unmatchedScope;
            const links = externalLinksForQuery(index, command, params, response.result);
            if (links) response.externalSymlinks = links;
        }
        return response;
    } catch (e) {
        // A deliberate refusal keeps its message; an exception inside the
        // engine is marked internal on every surface (fix #394).
        return { ok: false, ...describeError(e) };
    } finally {
        if (operation) index._endOp();
    }
}

/**
 * Look up a symbol record by file path + start line. Used to recover a name
 * from a name-less handle (`relativePath:line`). Returns the first matching
 * symbol or null. Path matching is permissive (substring) so handles emitted
 * with relative paths still resolve when callers pass partial paths.
 */
function lookupByLocation(index, file, line) {
    if (!index || !index.symbols || !file || !line) return null;
    const exact = index.files?.get(path.resolve(index.root, file));
    if (exact) return exact.symbols.find(sym => sym.startLine === line) || null;
    for (const arr of index.symbols.values()) {
        for (const sym of arr) {
            if (sym.startLine !== line) continue;
            const rp = sym.relativePath || '';
            if (rp === file || rp.endsWith('/' + file) || file.endsWith('/' + rp) || rp.includes(file)) {
                return sym;
            }
        }
    }
    return null;
}

module.exports = { execute, validatePublicParams, exactIndexedFile };
