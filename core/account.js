/**
 * core/account.js - Conservation accounting for caller queries
 *
 * Implements the "never silently hide an occurrence" contract: the answer to
 * "who calls X" must be a PARTITION of the text-occurrence ground set, never a
 * subset. Every line that word-boundary-matches the symbol name is assigned to
 * exactly one bucket:
 *
 *   confirmed     - claimed by an engine caller edge with confirmed-tier evidence
 *   unverified    - claimed with unverified-tier evidence, or an AST call line
 *                   no engine candidate claimed (reason: call-not-resolved)
 *   excluded      - engine positively determined the call targets a DIFFERENT
 *                   symbol (receiver-type mismatch, other definition, ...)
 *   nonCall       - import / definition / reference per AST usage type, plus
 *                   unclassifiedText (no AST usage at the line: comments,
 *                   strings, and scanner-skipped tokens such as JS builtins —
 *                   deliberately named "unclassified", not "comment")
 *   unparsed      - line in a file that failed to parse (still readable text)
 *   unsupported   - line in TEXT-ONLY source: readable source UCN does not
 *                   analyze (an unsupported language such as .rb in a mixed
 *                   repo, a bundled/minified file, a file over the size or
 *                   file limit, a path `.ucn.json` excludes from indexing —
 *                   core/source-universe.js). Text-scanned only; sites are
 *                   listed so the answer is a superset of grep, and the
 *                   CONTRACT degrades for THIS name whenever the bucket is
 *                   non-zero. Without it a mixed-language repo got "partition
 *                   complete" over a ground set that silently excluded whole
 *                   languages; with a repo-wide withdrawal instead, one
 *                   vendored bundle degraded every answer in the repository.
 *   unaccounted   - residual; 0 when the arithmetic is conserved
 *
 * Conservation invariant:
 *   groundTotal === confirmed + unverified + nonCall.total + excluded.total
 *                   + unparsed.lines + unsupported.lines + unaccounted
 *
 * Engine finds that grep would MISS (alias-resolved call sites whose line does
 * not word-boundary-match the name) are reported in `beyondText` — additive
 * information OUTSIDE the invariant, like `unreadableFiles`.
 *
 * Ground-set semantics are grep `-n -w`: unit is the (file, line) pair, each
 * line with >= 1 word-boundary match counts once, case-sensitive.
 *
 * Performance: the first ground scan is one literal-name-gated read per project
 * file — the same I/O profile as the existing `search`/`usages` commands.
 * Exact results are retained in a small LRU for the lifetime of one built index
 * so context/about/impact projections of the same symbol do not rescan the
 * project. Deriving counts from callsCache (zero reads) was rejected because
 * comments/strings/references are not in the calls cache and the contract's
 * ground set is text-defined. AST parsing (the expensive part) is restricted
 * to files containing UNCLAIMED ground lines, via the content-hash-keyed
 * `index._getCachedUsages`. Build invalidation and cache bounds preserve the
 * same answer without retaining an unbounded repository mirror.
 */

'use strict';

const path = require('path');
const { codeUnitCompare, literalNameRegex } = require('./shared');
const { compareNames } = require('./discovery');
const { scanTextOnly, countNameLines, opaqueSummary } = require('./source-universe');

/**
 * Compute the text-occurrence ground set for a symbol name.
 *
 * @param {object} index - ProjectIndex
 * @param {string} name - Symbol name (matched with \b word boundaries)
 * @returns {{
 *   total: number,                      // matching lines incl. unparsed + unsupported files
 *   fileCount: number,                  // files (indexed + unparsed + unsupported) with >= 1 matching line
 *   perFile: Map<string, number[]>,     // absPath -> sorted 1-indexed line numbers (indexed files only)
 *   unparsed: { fileCount: number, lines: number, files: string[] },  // relative paths
 *   recovered: { fileCount, lines, files, sites },  // matched lines inside parse-error recovery regions (subset of perFile)
 *   unsupported: { fileCount: number, lines: number, files: string[],
 *                  languages: Object<string, number>,
 *                  sites: Array<{file: string, line: number, text: string}>,
 *                  sitesTruncated: boolean },
 *   unreadableFiles: string[],          // relative paths; OUTSIDE the arithmetic
 *   opaque: { count: number, reasons: Object<string, number>,
 *             sample: Array<{path: string, reason: string}> }  // paths no name can be checked against
 * }}
 */
function computeGroundSet(index, name) {
    if (index._groundSetCache?.has(name)) {
        const cached = index._groundSetCache.get(name);
        index._groundSetCache.delete(name);
        index._groundSetCache.set(name, cached);
        return cached.result;
    }
    const wordRe = literalNameRegex(name, name ? 'y' : '');
    const perFile = new Map();
    let total = 0;
    let fileCount = 0;

    for (const [filePath] of index.files) {
        let content;
        try {
            content = index._readFile(filePath);
        } catch (e) {
            continue; // deleted since indexing; not part of the universe anymore
        }
        const matched = matchingGroundLines(content, name, wordRe);
        if (matched.length > 0) {
            perFile.set(filePath, matched);
            total += matched.length;
            fileCount++;
        }
    }

    // Failed-to-parse files are still text: their matching lines are part of
    // the ground set, classified as `unparsed` (loud degradation, not silence).
    const { unparsed, unreadableFiles } = scanFailedFiles(index, name);

    // Unsupported-language source files (discovery classified them as source,
    // the parser registry cannot read them) are still text the contract must
    // cover: a literal `processPayment(order)` in a .rb file is exactly what
    // grep would show. Their matching lines join the ground set as
    // `unsupported`, with sites listed so the caller answer strictly
    // dominates grep instead of silently under-reporting it.
    const unsupported = scanUnsupportedFiles(index, name);
    // Paths whose contents cannot be read name by name (an unreadable
    // directory, a failed git listing, text beyond the scan budget). They
    // say nothing about this name in particular, so they weaken the claim
    // for every name; everything readable was scanned above.
    const opaque = opaqueSummary(index);
    unreadableFiles.sort();

    // fix #367e: ground lines inside a parser-recovery region of an indexed
    // file. They are classified like any other line, but from a partially
    // parsed tree - disclosed, never silently trusted.
    const recovered = { fileCount: 0, lines: 0, files: [], sites: [] };
    for (const [filePath, matchedLines] of perFile) {
        const regions = index.files.get(filePath)?.parseErrorRegions;
        if (!regions || regions.length === 0) continue;
        let inFile = 0;
        let r = 0;
        for (const line of matchedLines) {
            while (r < regions.length && regions[r][1] < line) r++;
            if (r < regions.length && regions[r][0] <= line) {
                inFile++;
                if (recovered.sites.length < 10) {
                    recovered.sites.push({ file: path.relative(index.root, filePath), line });
                }
            }
        }
        if (inFile > 0) {
            recovered.fileCount++;
            recovered.lines += inFile;
            recovered.files.push(path.relative(index.root, filePath));
        }
    }
    recovered.files.sort(codeUnitCompare);
    recovered.sites.sort((a, b) => codeUnitCompare(a.file, b.file) || a.line - b.line);

    const result = {
        total: total + unparsed.lines + unsupported.lines,
        fileCount: fileCount + unparsed.fileCount + unsupported.fileCount,
        perFile,
        unparsed,
        recovered,
        unsupported,
        unreadableFiles,
        opaque,
    };
    if (index._groundSetCache) {
        const weight = result.total + result.fileCount;
        index._groundSetCache.set(name, { result, weight });
        index._groundSetCacheLines = (index._groundSetCacheLines || 0) + weight;
        const maxNames = 64;
        const maxLines = 100000;
        while (index._groundSetCache.size > maxNames ||
            index._groundSetCacheLines > maxLines) {
            const oldest = index._groundSetCache.entries().next().value;
            if (!oldest) break;
            index._groundSetCache.delete(oldest[0]);
            index._groundSetCacheLines -= oldest[1].weight;
        }
    }
    return result;
}

// Find literal candidates natively, checking the same Unicode boundaries
// at their exact offsets. Count line breaks only up to matching positions;
// once a line matches, its remaining occurrences cannot change the account.
function matchingGroundLines(content, name, wordRe) {
    if (name.includes('\n')) return [];
    if (!name) return content.split('\n').flatMap((line, i) => wordRe.test(line) ? [i + 1] : []);
    const matched = [];
    let at = content.indexOf(name);
    if (at === -1) return matched;
    let line = 1, end = content.indexOf('\n');
    while (at !== -1) {
        wordRe.lastIndex = at;
        if (wordRe.test(content)) {
            while (end !== -1 && end < at) {
                line++;
                end = content.indexOf('\n', end + 1);
            }
            matched.push(line);
            if (end === -1) break;
            at = content.indexOf(name, end + 1);
        } else {
            // A rejected candidate can overlap a later valid occurrence.
            at = content.indexOf(name, at + 1);
        }
    }
    return matched;
}

/** Only explicit inventories supply a scope. Caller accounts remain project-wide. */
function scanFailedFiles(index, name, includePath = null) {
    const unparsed = { fileCount: 0, lines: 0, files: [] };
    const unreadableFiles = [];
    if (!index.failedFiles || index.failedFiles.size === 0) {
        return { unparsed, unreadableFiles };
    }
    for (const failedPath of index.failedFiles) {
        if (index.files.has(failedPath)) continue;
        const relativePath = path.relative(index.root, failedPath);
        if (includePath && !includePath(relativePath)) continue;
        let matched;
        try {
            matched = countNameLines(failedPath, name);
        } catch (_) {
            unreadableFiles.push(relativePath);
            continue;
        }
        if (matched > 0) {
            unparsed.fileCount++;
            unparsed.lines += matched;
            unparsed.files.push(relativePath);
        }
    }
    unparsed.files.sort(codeUnitCompare);
    unreadableFiles.sort(codeUnitCompare);
    return { unparsed, unreadableFiles };
}

/**
 * Word-boundary-scan the project's text-only source for `name`. Returns the
 * `unsupported` account bucket ({ fileCount, lines, files, languages,
 * reasons, sites, sitesTruncated }). Shared by computeGroundSet and by
 * commands whose result is not account-shaped (tests, usages) but still
 * must not stay silent when a repo has occurrences UCN cannot analyze. The
 * scan itself belongs to core/source-universe.js.
 *
 * A file that cannot be read while it is scanned becomes an unsearchable
 * path of the universe (reported through `opaqueSummary` / `unsearchedNote`),
 * never a silently shorter answer.
 *
 * @param {object} index - ProjectIndex
 * @param {string} name - Symbol name (matched with word boundaries)
 * @param {function} [includePath] - Explicit inventory scope only
 */
function scanUnsupportedFiles(index, name, includePath = null) {
    return scanTextOnly(index, name, includePath);
}

/**
 * A set of (file, line) keys held per file: `key(file, line)` names one,
 * and `add`/`has` take a key or a (file, line) pair. Lines compare by their
 * text, as `${file}:${line}` strings do.
 */
class LineKeys {
    constructor() { this.byFile = new Map(); }
    key(file, line) { return { file: String(file), line: String(line) }; }
    add(file, line) {
        const key = line === undefined ? file : this.key(file, line);
        let lines = this.byFile.get(key.file);
        if (!lines) this.byFile.set(key.file, lines = new Set());
        lines.add(key.line);
    }
    has(key) { return this.byFile.get(key.file)?.has(key.line) === true; }
}

// A claimed reference can share its line with an excluded call. Match
// only the exact syntax already accounted for. A separate or nested
// invocation without a claim still has to surface as call-not-resolved.
function invocationKey(start, end) {
    return Number.isInteger(start) && start >= 0 && Number.isInteger(end) && end > start
        ? start + ':' + end : null;
}

function rememberSpan(spans, entry) {
    const site = entry.callSite || entry.provenance?.facts?.site;
    const key = invocationKey(site?.start, site?.end);
    if (key) spans.add(key);
}

const INVOCATIONS = new Set(['call', 'call_expression', 'method_call_expression', 'method_invocation',
    'invocation_expression', 'object_creation_expression', 'new_expression']);

function explainedUsage(index, file, usage, row, syntax) {
    if (!Number.isInteger(usage.column) || usage.column < 0 || !row.references.size && !row.excluded.size) return false;
    if (syntax.tree === undefined) {
        const { getParser, langTraits, safeParse } = require('../languages');
        const language = index.files.get(file)?.language;
        const embedded = langTraits(language)?.embeddedSyntax;
        syntax.tree = null;
        try {
            const source = index._readFile(file);
            syntax.tree = embedded
                ? safeParse(getParser(embedded.language), embedded.source(source, getParser(language)))
                : index._getParsedTree(file, source, language) || safeParse(getParser(language), source);
        } catch { return false; }
    }
    const token = syntax.tree?.rootNode.descendantForPosition({ row: usage.line - 1, column: usage.column });
    for (let node = token; node; node = node.parent) {
        if (!INVOCATIONS.has(node.type)) continue;
        const target = node.childForFieldName('function') || node.childForFieldName('name') ||
            node.childForFieldName('method') || node.childForFieldName('constructor');
        if (!target || token.startIndex < target.startIndex || token.endIndex > target.endIndex) return false;
        const key = invocationKey(node.startIndex, node.endIndex);
        return row.references.has(key) || row.excluded.has(key);
    }
    return false;
}

/**
 * Classify ground lines not claimed by engine results.
 *
 * Precedence per line (first match wins):
 *   call       -> unverified, reason `call-not-resolved`
 *   import     -> nonCall.imports
 *   definition -> nonCall.definitions
 *   reference  -> nonCall.references
 *   (none)     -> nonCall.unclassifiedText
 *
 * @param {object} index - ProjectIndex
 * @param {string} name - Symbol name
 * @param {object} groundSet - from computeGroundSet
 * @param {LineKeys} claimedKeys - (absPath, line) keys already claimed
 *   (confirmed + unverified + excluded engine lines)
 * @returns {{
 *   nonCall: { imports: number, definitions: number, references: number, unclassifiedText: number, total: number },
 *   callNotResolved: Array<{file: string, relativePath: string, line: number}>
 * }}
 */
function classifyGroundLines(index, name, groundSet, claimedKeys, referenceRows) {
    const nonCall = { imports: 0, definitions: 0, references: 0, unclassifiedText: 0, total: 0 };
    const callNotResolved = [];

    // Cheap-first sources that need NO parsing: call lines from the calls
    // cache (populated at index build) and definition lines from the symbol
    // table. Only lines neither source explains fall through to the AST
    // usage scan — typically comment/string/reference lines in test files.
    // Same output as parse-everything, far fewer tree-sitter parses.
    const defLinesByFile = new Map();
    for (const def of index.symbols.get(name) || []) {
        if (!def.file) continue;
        if (!defLinesByFile.has(def.file)) defLinesByFile.set(def.file, new Set());
        defLinesByFile.get(def.file).add(def.nameLine || def.startLine);
    }
    let getCachedCallsBearing = null; // lazy require to avoid cycle at module load

    for (const [filePath, lineNumbers] of groundSet.perFile) {
        let unclaimed = null;
        for (const line of lineNumbers) {
            if (claimedKeys.has(claimedKeys.key(filePath, line))) continue;
            (unclaimed || (unclaimed = [])).push(line);
        }
        if (!unclaimed) continue;

        const fileEntry = index.files.get(filePath);
        const relativePath = fileEntry ? fileEntry.relativePath : path.relative(index.root, filePath);

        // Cheap pass: calls cache + symbol table (only records bearing the
        // name on unclaimed lines are read below).
        if (!getCachedCallsBearing) getCachedCallsBearing = require('./callers').getCachedCallsBearing;
        const unclaimedLines = new Set(unclaimed);
        const cachedCalls = getCachedCallsBearing(index, filePath, name, unclaimedLines);
        const { _recordIsNoCall: recordIsNoCall, callableReferenceUse } = require('./callers');
        const rows = referenceRows?.get(filePath);
        const callLines = new Set();
        // `(T)(x)` casts: uses of the type, not calls (fix #427).
        let castLines = null;
        if (Array.isArray(cachedCalls)) {
            for (const c of cachedCalls) {
                // The ordinary cache can return the whole file. Only these
                // name-bearing, unclaimed lines can affect this account.
                if (!(c.name === name || c.resolvedName === name ||
                    (c.resolvedNames && c.resolvedNames.includes(name))) || !unclaimedLines.has(c.line)) continue;
                // Unclaimed callback/type references have no invocation
                // syntax. Let the usage AST classify them as references;
                // merely entering the candidate cache is not a call fact.
                // An implicit initializer has no written invocation either.
                if (callableReferenceUse(c) || c.isTypeReference || c.constructorSyntax === 'implicit') continue;
                // Nor a data member's mem-initializer or a default
                // initialization of no class (fix #421).
                if ((c.memberInitializer || c.constructorSyntax === 'default') && recordIsNoCall(index, filePath, c)) continue;
                if (c.parenthesizedCallee && c.name === name && recordIsNoCall(index, filePath, c)) {
                    (castLines ||= new Set()).add(c.line);
                    continue;
                }
                if (rows?.get(String(c.line))?.excluded.has(invocationKey(c.callStart, c.callEnd))) continue;
                callLines.add(c.line);
            }
        }
        const defLines = defLinesByFile.get(filePath);

        let needsParse = null;
        for (const line of unclaimed) {
            if (callLines.has(line)) {
                callNotResolved.push({ file: filePath, relativePath, line });
            } else if (castLines?.has(line)) {
                nonCall.references++;
            } else if (defLines && defLines.has(line)) {
                nonCall.definitions++;
            } else {
                (needsParse || (needsParse = [])).push(line);
            }
        }
        if (!needsParse) continue;

        // Remainder: AST usage scan distinguishes import/definition/reference
        // from comment/string/skipped-token lines.
        // Call lines were classified from the complete calls cache above.
        // Language adapters may skip usage-only call recovery here; notably,
        // C/C++ avoids reparsing every matching macro replacement list.
        // Only occurrence kinds are consumed below, so receiver ownership
        // is optional on this path too.
        const usages = index._getCachedUsages(filePath, name, {
            skipCallRecovery: true,
            usageKindsOnly: true,
        });
        const byLine = new Map();
        if (Array.isArray(usages)) {
            const syntax = {};
            for (const u of usages) {
                const row = rows?.get(String(u.line));
                if (row && u.usageType === 'call' && explainedUsage(index, filePath, u, row, syntax)) {
                    if (!byLine.has(u.line)) byLine.set(u.line, 'reference');
                    continue;
                }
                const existing = byLine.get(u.line);
                // call outranks import outranks definition outranks reference
                if (!existing || RANK[u.usageType] < RANK[existing]) {
                    byLine.set(u.line, u.usageType);
                }
            }
        }
        for (const line of needsParse) {
            const usageType = byLine.get(line);
            if (usageType === 'call') {
                callNotResolved.push({ file: filePath, relativePath, line });
            } else if (usageType === 'import') {
                nonCall.imports++;
            } else if (usageType === 'definition') {
                nonCall.definitions++;
            } else if (usageType === 'reference') {
                nonCall.references++;
            } else {
                // No AST usage at this line (or parse returned null): comment,
                // string, or a token the usage scanner deliberately skips.
                nonCall.unclassifiedText++;
            }
        }
    }

    nonCall.total = nonCall.imports + nonCall.definitions + nonCall.references + nonCall.unclassifiedText;
    return { nonCall, callNotResolved };
}

const RANK = { call: 0, import: 1, definition: 2, reference: 3 };

/**
 * Build the account object from the ground set plus engine claims.
 *
 * Claims whose lines are NOT in the ground set (alias-resolved call sites —
 * lines that don't word-boundary-match the name) go to `beyondText` instead
 * of the conservation arithmetic: they are finds grep would miss.
 *
 * @param {object} index - ProjectIndex
 * @param {string} name - Symbol name
 * @param {object} parts
 * @param {object} parts.groundSet - from computeGroundSet
 * @param {Array<{file: string, line: number}>} [parts.confirmedEntries] - engine confirmed-tier caller lines
 * @param {Array<{file: string, line: number, reason?: string}>} [parts.unverifiedEntries] - engine unverified-tier lines
 * @param {Array<{file: string, line: number, reason: string}>} [parts.excludedEntries] - engine excluded lines (FULL list, not samples)
 * @param {object} [parts.filtered] - display-level hide counts { total, byFlag } (explanatory, outside invariant)
 * @returns {object} account (see file header for shape)
 */
function buildAccount(index, name, parts) {
    const { groundSet } = parts;
    // Entries in (file, line) order, stable (fix #407): samples, the evidence
    // list and the reason of a line excluded twice must not follow the order
    // the engine visited files in, which a warm session's derivation history
    // changes.
    const confirmedEntries = sortedSites(parts.confirmedEntries || []);
    const unverifiedEntries = sortedSites(parts.unverifiedEntries || []);
    const excludedEntries = sortedSites(parts.excludedEntries || []);

    // (file, line) keys, kept per file (fix #405b: one composed string per
    // ground line and per entry); a line is keyed by its text, as the
    // composed `${file}:${line}` keys were.
    const groundKeys = new LineKeys();
    for (const [filePath, lineNumbers] of groundSet.perFile) {
        for (const line of lineNumbers) groundKeys.add(filePath, line);
    }

    const claimedKeys = new LineKeys();
    const beyondText = { count: 0, sample: [] };
    let confirmed = 0;
    let unverified = 0;

    const claim = (entry, bucket) => {
        const key = claimedKeys.key(entry.file, entry.line);
        if (claimedKeys.has(key)) return; // one bucket per line; first claim wins
        if (!groundKeys.has(key)) {
            // Engine found a call site grep would miss (alias / indirect name).
            beyondText.count++;
            if (beyondText.sample.length < 3) {
                beyondText.sample.push({
                    file: relPath(index, entry.file),
                    line: entry.line,
                });
            }
            claimedKeys.add(key);
            return;
        }
        claimedKeys.add(key);
        bucket();
    };

    for (const e of confirmedEntries) claim(e, () => { confirmed++; });
    for (const e of unverifiedEntries) claim(e, () => { unverified++; });

    // A value can name the target exactly without calling it. A line
    // containing both a reference and an invocation keeps the call claim.
    const referenceRows = new Map();
    for (const e of sortedSites(parts.referenceEntries || [])) {
        const key = claimedKeys.key(e.file, e.line);
        if (claimedKeys.has(key)) continue;
        if (!groundKeys.has(key)) {
            claim(e, () => {}); // Alias beyond the literal-name ground set.
            continue;
        }
        if (!referenceRows.has(key.file)) referenceRows.set(key.file, new Map());
        const rows = referenceRows.get(key.file);
        if (!rows.has(key.line)) rows.set(key.line, { references: new Set(), excluded: new Set() });
        if (e.referenceUse === 'partial-application') rememberSpan(rows.get(key.line).references, e);
    }

    const excludedByReason = {};
    let excludedTotal = 0;
    for (const e of excludedEntries) {
        const key = claimedKeys.key(e.file, e.line);
        if (claimedKeys.has(key)) continue;
        const row = referenceRows.get(key.file)?.get(key.line);
        if (row) {
            rememberSpan(row.excluded, e);
            continue;
        }
        claimedKeys.add(key);
        if (!groundKeys.has(key)) continue; // excluded non-ground line: irrelevant to both grep and display
        excludedTotal++;
        const r = e.reason || 'excluded';
        if (!excludedByReason[r]) excludedByReason[r] = { count: 0, sample: [] };
        excludedByReason[r].count++;
        if (excludedByReason[r].sample.length < 3) {
            excludedByReason[r].sample.push({ file: relPath(index, e.file), line: e.line });
        }
    }

    const { nonCall, callNotResolved } = classifyGroundLines(index, name, groundSet, claimedKeys, referenceRows);
    // Ground call-lines nobody claimed are unverified by contract: the engine
    // saw call syntax it didn't resolve. This converts engine misses into
    // visible entries instead of silent gaps.
    unverified += callNotResolved.length;

    const unsupported = groundSet.unsupported ||
        { fileCount: 0, lines: 0, files: [], languages: {}, sites: [], sitesTruncated: false };
    const accountedTotal = confirmed + unverified + nonCall.total + excludedTotal +
        groundSet.unparsed.lines + unsupported.lines;
    const unaccounted = groundSet.total - accountedTotal;

    // The claim is about THIS name. An occurrence in text-only source
    // breaks it (UCN cannot adjudicate the line); a path nothing can be
    // read from breaks it for every name; unindexed source the name does
    // not occur in leaves it standing.
    const opaque = groundSet.opaque || { count: 0, reasons: {}, sample: [] };
    const textComplete = unaccounted === 0 &&
        groundSet.unparsed.fileCount === 0 &&
        unsupported.lines === 0 &&
        groundSet.unreadableFiles.length === 0 &&
        opaque.count === 0;
    const observedTextZero = textComplete && confirmed === 0 && unverified === 0 &&
        beyondText.count === 0;

    const account = {
        symbol: name,
        groundTotal: groundSet.total,
        fileCount: groundSet.fileCount,
        confirmed,
        unverified,
        nonCall,
        excluded: { total: excludedTotal, byReason: excludedByReason,
            ...(excludedEntries.some(e => e.provenance) && { evidence: excludedEntries
                .filter(e => e.provenance).map(e => ({ file: relPath(index, e.file),
                    line: e.line, reason: e.reason, provenance: e.provenance })) }),
        },
        unparsed: groundSet.unparsed,
        ...(groundSet.recovered?.lines > 0 && { recovered: groundSet.recovered }),
        unsupported,
        unreadableFiles: groundSet.unreadableFiles,
        opaque,
        beyondText,
        unaccounted,
        conserved: unaccounted === 0,
        // This deliberately describes a narrower guarantee than "all callers".
        // The conservation model proves that every literal-name text line was
        // classified. It cannot prove that aliases, indirect calls, generated
        // code, or runtime dispatch contain no additional semantic references.
        contract: {
            kind: 'literal-name-text-partition',
            textComplete,
            observedTextZero,
            semanticComplete: false,
            safeToDelete: false,
            requiresUsageReview: nonCall.references > 0 || nonCall.unclassifiedText > 0,
        },
    };
    if (parts.filtered && parts.filtered.total > 0) {
        account.filtered = parts.filtered;
    }
    // Internal (non-enumerable): unclaimed call lines, for engine diagnostics
    // and the Phase-1 baseline gap report. Not part of the JSON surface.
    Object.defineProperty(account, 'callNotResolved', {
        value: callNotResolved,
        enumerable: false,
        writable: true,
        configurable: true,
    });
    return account;
}

function relPath(index, filePath) {
    const fileEntry = index.files.get(filePath);
    return fileEntry ? fileEntry.relativePath : path.relative(index.root, filePath);
}

/** Sites by (file in the index's canonical order, line), stable; the input
 * itself when already in that order, else a sorted copy (fix #407). */
function sortedSites(entries) {
    const before = (a, b) => compareNames(String(a.file), String(b.file)) || ((a.line || 0) - (b.line || 0));
    for (let i = 1; i < entries.length; i++) {
        if (before(entries[i - 1], entries[i]) > 0) return [...entries].sort(before);
    }
    return entries;
}

module.exports = {
    computeGroundSet,
    classifyGroundLines,
    buildAccount,
    scanUnsupportedFiles,
    scanFailedFiles,
};
