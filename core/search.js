/**
 * core/search.js — Symbol search, text search, usages, example, typedef, tests
 *
 * Extracted from project.js. All functions take an `index` (ProjectIndex)
 * as the first argument instead of using `this`.
 */

'use strict';

const path = require('path');
const { escapeRegExp, codeUnitCompare, inlineTestRanges, lineInRanges, classDispatchNames, CALLABLE_SYMBOL_KINDS, literalNameRegex, isTestPath } = require('./shared');
const { isTestFile } = require('./discovery');
const { detectLanguage, getParser, getLanguageAdapter, langTraits } = require('../languages');
const { getCachedCalls } = require('./callers');
const { extractImports } = require('./imports');
const { isAccessorDefinition, findAccessorReferences } = require('./accessors');
const isSafeRegex = require('safe-regex2');
const { RE2JS } = require('re2js');
const { UcnError } = require('./errors');
const { paramValues } = require('./registry');
const { createTestModel, addTestCaseRows, linkFiles, testSite, testSiteKey, unitLabel } = require('./test-units');

/** A row the engine could not attribute to the target: it links no test. */
const isUnverifiedTestRow = match => match.matchType === 'unverified-call' || match.matchType === 'unverified-reference';

/**
 * The files of a `tests` answer that link a test: a file whose every row is
 * unverified links none (fix #507). Every surface that counts linked test
 * files reads this one rule (fix #513: `tests` text, its note, `about`).
 */
function linkedTestFiles(files) {
    return (Array.isArray(files) ? files : []).filter(file =>
        !(file.matches.length > 0 && file.matches.every(isUnverifiedTestRow)));
}

// Keep the established search-input contract for the canonical catastrophic
// nested-single-atom family even though the RE2-compatible engine could run it
// safely. Rejecting these patterns avoids silently changing behavior if an
// advanced construct later forces the guarded JavaScript fallback.
const NESTED_SINGLE_ATOM_REPEAT = /\((?:\?:)?(?:\\.|\[[^\]]*\]|[^\\()[\]{}|?+*])(?:[+*]|\{\d+(?:,\d*)?\})\)(?:[+*]|\{\d+(?:,\d*)?\})/;

/**
 * Build a glob-style matcher: * matches any sequence, ? matches one char.
 * Case-insensitive by default. Returns a function (string) => boolean.
 */
function buildGlobMatcher(pattern, caseSensitive) {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');
    const regex = new RegExp('^' + escaped + '$', caseSensitive ? '' : 'i');
    return (name) => regex.test(name);
}

// The kinds a structural search takes: the parameter table's set.
const STRUCTURAL_TYPES = new Set(paramValues('type', 'search'));

/**
 * Substring match. Case-insensitive by default.
 */
function matchesSubstring(text, pattern, caseSensitive) {
    if (!text) return false;
    if (caseSensitive) return text.includes(pattern);
    return text.toLowerCase().includes(pattern.toLowerCase());
}


/**
 * Complete the AST-classified usage inventory with literal-name lines that
 * occur only in comments, strings, or docstrings. Do not reintroduce code
 * references that the language adapter intentionally filtered (for example,
 * a Rust enum variant that shares a struct's name).
 * `usages` promises this observed-text complement unless codeOnly=true.
 */
function appendTextComplements(index, {
    usagesList,
    filePath,
    fileEntry,
    content,
    lines,
    name,
    context,
}) {
    const represented = new Set(usagesList
        .filter(usage => usage.file === filePath)
        .map(usage => usage.line));
    const pattern = literalNameRegex(name);
    let syntax;
    for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        const match = pattern.exec(line);
        if (!match || represented.has(idx + 1)) continue;
        const lineNum = idx + 1;
        syntax ||= require('./text-usage-syntax').textUsageSyntax(index, filePath, fileEntry, content, name);
        const textKind = syntax.kind(lineNum, match.index);
        // A literal match that no AST identifier record claimed and that is
        // not inside a comment or string is non-code text: JSX children,
        // HTML markup and attributes, regex bodies. The ACCOUNT counts these
        // lines as other-text; the escape hatch must list them too. A line
        // the AST scan classified and then deliberately dropped (Rust enum
        // variants against a struct pin, #234) is code, not text: skip it.
        if (textKind === 'identifier') continue;
        const usage = {
            file: filePath,
            relativePath: fileEntry.relativePath,
            line: lineNum,
            content: line,
            usageType: 'text',
            textKind,
            isDefinition: false,
        };
        if (context > 0) {
            usage.before = [];
            usage.after = [];
            for (let i = 1; i <= context; i++) {
                if (idx - i >= 0) usage.before.unshift(lines[idx - i]);
                if (idx + i < lines.length) usage.after.push(lines[idx + i]);
            }
        }
        usagesList.push(usage);
    }
    syntax?.save();
}

/**
 * Find symbols by name with fuzzy/glob matching.
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} name - Symbol name (supports glob patterns)
 * @param {object} options - { exact, file, className, exclude, in, skipCounts }
 * @returns {Array} Matching symbols with usage counts
 */
function find(index, name, options = {}) {
    index._beginOp();
    try {
    // Glob pattern matching (e.g., _update*, handle*Request, get?ata)
    const isGlob = name.includes('*') || name.includes('?');
    if (isGlob && !options.exact) {
        // Bare wildcard: return all symbols
        const stripped = name.replace(/[*?]/g, '');
        if (stripped.length === 0) {
            const all = [];
            for (const [, symbols] of index.symbols) {
                for (const sym of symbols) {
                    all.push({ ...sym, _fuzzyScore: 800 });
                }
            }
            all.sort((a, b) => codeUnitCompare((a.name || ''), b.name || ''));
            return _applyFindFilters(index, all, options);
        }
        const globRegex = new RegExp('^' + name.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
        const matches = [];
        for (const [symName, symbols] of index.symbols) {
            if (globRegex.test(symName)) {
                for (const sym of symbols) {
                    matches.push({ ...sym, _fuzzyScore: 800 });
                }
            }
        }
        matches.sort((a, b) => codeUnitCompare((a.name || ''), b.name || ''));
        return _applyFindFilters(index, matches, options);
    }

    const matches = index.symbols.get(name) || [];

    if (matches.length === 0 && !options.exact) {
        // Smart fuzzy search with scoring
        const candidates = [];
        for (const [symName, symbols] of index.symbols) {
            const score = index.fuzzyScore(name, symName);
            if (score > 0) {
                for (const sym of symbols) {
                    candidates.push({ ...sym, _fuzzyScore: score });
                }
            }
        }
        // Sort by fuzzy score descending
        candidates.sort((a, b) => b._fuzzyScore - a._fuzzyScore);
        matches.push(...candidates);
    }

    return _applyFindFilters(index, matches, options);
    } finally { index._endOp(); }
}

/**
 * Apply file/exclude/in filters and usage counts to find results
 *
 * @param {object} index - ProjectIndex instance
 * @param {Array} matches - Raw symbol matches
 * @param {object} options - { className, file, exclude, in, skipCounts }
 * @returns {Array} Filtered and sorted results
 */
function _applyFindFilters(index, matches, options) {
    let filtered = matches;

    // Filter by class name (Class.method syntax)
    if (options.className) {
        filtered = filtered.filter(m => m.className === options.className);
    }

    // Filter by file pattern
    if (options.file) {
        const resolved = index.resolveFilePathForQuery(options.file);
        filtered = typeof resolved === 'string'
            ? filtered.filter(m => m.file === resolved)
            : filtered.filter(m =>
                m.relativePath && m.relativePath.includes(options.file));
    }

    // Apply semantic filters (--exclude, --in)
    if (options.exclude || options.in) {
        filtered = filtered.filter(m =>
            index.matchesFilters(m.relativePath, { exclude: options.exclude, in: options.in })
        );
    }

    // Skip expensive usage counting when caller doesn't need it
    if (options.skipCounts) {
        return filtered;
    }

    // Rank cheaply before adjudicating callers. A broad inventory must never
    // pay for pinned caller resolution on rows the caller will not receive.
    const definitionOrder = (a, b) =>
        (b._fuzzyScore || 0) - (a._fuzzyScore || 0) ||
        Number(isTestFile(a.relativePath || '', a.language)) -
            Number(isTestFile(b.relativePath || '', b.language)) ||
        codeUnitCompare(a.relativePath || '', b.relativePath || '') ||
        a.startLine - b.startLine || codeUnitCompare(a.name, b.name);
    const ranked = filtered.map(symbol => ({
        symbol, counts: index.countSymbolUsages(symbol),
    }));
    if (options.limit > 0 && ranked.length > options.limit) {
        ranked.sort((a, b) => b.counts.total - a.counts.total ||
            definitionOrder(a.symbol, b.symbol));
    }
    const survivors = options.limit > 0 ? ranked.slice(0, options.limit) : ranked;
    const withCounts = survivors.map(({ symbol: m, counts }) => {
        // The fast count supplies cheap definition/import totals, but its
        // name-only call bucket cannot distinguish json.dumps from a project
        // dumps, or one class's save from another's. The public `find`
        // activity count must use the same pinned caller adjudication as
        // show/impact so command answers never contradict each other.
        const callers = index.findCallers(m.name, {
            targetDefinitions: [m],
            includeTests: true,
            collectAccount: true, separateReferences: true,
        });
        const confirmedCalls = callers.filter(caller =>
            caller.tier !== 'unverified').length;
        const unverifiedCalls = callers.unverifiedEntries?.length || 0;
        const otherTargetCalls = callers.accountRaw?.excludedEntries?.length || 0;
        // `find` is an inventory/orientation command. Its activity headline
        // must not turn engine abstention into "0 calls", but it also must not
        // attribute calls adjudicated as a different same-name target to this
        // pinned definition. Report confirmed + visible unverified candidates;
        // retain excluded same-name calls as an explicit boundary only.
        const targetCallCandidates = confirmedCalls + unverifiedCalls;
        const exactCounts = {
            ...counts,
            calls: targetCallCandidates,
            confirmedCalls,
            unverifiedCalls,
            otherTargetCalls,
            total: targetCallCandidates + counts.definitions + counts.imports +
                (counts.references || 0),
            countKind: 'target-call-candidates-with-tier-breakdown-excludes-references',
        };
        return {
            ...m,
            usageCount: exactCounts.total,
            usageCounts: exactCounts,
        };
    });

    // Sort by usage count (most-used first)
    withCounts.sort((a, b) => b.usageCount - a.usageCount || definitionOrder(a, b));

    return withCounts;
}

/**
 * Find all usages of a symbol grouped by type
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} name - Symbol name
 * @param {object} options - { codeOnly, context, exclude, in, file, className }
 * @returns {Array} Usages grouped as definitions, calls, imports, references
 */
function usages(index, name, options = {}) {
    index._beginOp();
    try {
    const usagesList = [];

    // Resolve file pattern for --file scan filter. A stable-handle caller can
    // separately pin definitions with definitionFile while scanning globally.
    const fileFilterRaw = options.file ? index.resolveFilePathForQuery(options.file) : null;
    // resolveFilePathForQuery may return error objects for ambiguous/not-found — fall back to substring matching
    const fileFilter = typeof fileFilterRaw === 'string' ? fileFilterRaw : null;
    const fileSubstring = options.file || null; // fallback for unresolved patterns

    // Get definitions (filtered)
    let allDefinitions = index.symbols.get(name) || [];
    if (options.className) {
        allDefinitions = allDefinitions.filter(d => d.className === options.className);
    }
    const definitionFileRaw = options.definitionFile
        ? index.resolveFilePathForQuery(options.definitionFile) : null;
    const definitionFile = typeof definitionFileRaw === 'string' ? definitionFileRaw : null;
    if (definitionFile) {
        allDefinitions = allDefinitions.filter(d => d.file === definitionFile);
    } else if (fileFilter) {
        allDefinitions = allDefinitions.filter(d => d.file === fileFilter);
    } else if (fileSubstring) {
        allDefinitions = allDefinitions.filter(d => d.relativePath && d.relativePath.includes(fileSubstring));
    }
    const definitions = options.exclude || options.in
        ? allDefinitions.filter(d => index.matchesFilters(d.relativePath, options))
        : allDefinitions;
    for (const def of definitions) {
        usagesList.push({
            ...def,
            usageType: 'definition',
            isDefinition: true,
            line: def.nameLine || def.startLine,
            content: index.getLineContent(def.file, def.nameLine || def.startLine),
            signature: index.formatSignature(def)
        });
    }

    // Scan all files for usages
    for (const [filePath, fileEntry] of index.files) {
        // Apply --file filter (exact match if resolved, substring fallback otherwise)
        if (fileFilter && filePath !== fileFilter) {
            continue;
        } else if (!fileFilter && fileSubstring && !fileEntry.relativePath.includes(fileSubstring)) {
            continue;
        }
        // Apply filters
        if (!index.matchesFilters(fileEntry.relativePath, options)) {
            continue;
        }

        try {
            const content = index._readFile(filePath);

            // Fast pre-check: skip if name doesn't appear in file at all
            if (!content.includes(name)) continue;

            const lines = content.split('\n');

            // Try AST-based detection first (with per-operation cache)
            // Refactoring internals also read each bare reference's lexical
            // scope verdict (fix #392).
            const astUsages = index._getCachedUsages(filePath, name,
                options.internalEvidence ? { lexicalScopes: true } : undefined);
            if (astUsages !== null) {
                for (const u of astUsages) {
                    // Public usages groups declaration lines into their definition
                    // entry. Refactoring needs every other AST token on that line.
                    if (definitions.some(d => d.file === filePath &&
                        (d.startLine === u.line || d.nameLine === u.line)) &&
                        (!options.internalEvidence || u.usageType === 'definition' || u.declarationName)) {
                        continue;
                    }

                    // `usages` is the literal-name escape hatch. Unlike callers,
                    // it must never discard an AST occurrence merely because
                    // ownership or receiver dispatch cannot be proven. Consumers
                    // can use usageType/receiver plus `show` for semantic tiers.

                    const lineContent = lines[u.line - 1] || '';

                    // BUG-4: enrich call usages with enclosing-function info so
                    // the JSON `handle` shows the real caller, not `_topLevel`.
                    // Only resolve for call usages — definitions, imports, and
                    // bare references don't need a caller token.
                    let callerSym = null;
                    if (u.usageType === 'call') {
                        callerSym = index.findEnclosingFunction(filePath, u.line, true);
                    }

                    const usage = {
                        file: filePath,
                        relativePath: fileEntry.relativePath,
                        line: u.line,
                        content: lineContent,
                        usageType: u.usageType,
                        isDefinition: false,
                        ...(u.receiver && { receiver: u.receiver }),
                        // Refactoring internals need the exact AST token and
                        // receiver provenance, but the public usages JSON is a
                        // stable line-oriented inventory. Keep this opt-in so
                        // plan gains precision without changing that surface.
                        ...(options.internalEvidence && {
                            ...(Number.isInteger(u.column) && { column: u.column }),
                            ...(u.receiverType && {
                                receiverType: u.receiverType,
                                ...(u.receiverTypeQualifier && { receiverTypeQualifier: u.receiverTypeQualifier }),
                                ...(Number.isInteger(u.receiverTypeArgs) && { receiverTypeArgs: u.receiverTypeArgs }),
                            }),
                            ...(u.receiverIsModule && { receiverIsModule: true }),
                            ...(u.receiverLocalBinding && { receiverLocalBinding: true }),
                            // A path-qualified reference (`T::m`, fix #422).
                            ...(u.scopedReference && { scopedReference: true }),
                            ...(u.namespace && { namespace: u.namespace }),
                            ...(u.scopeBinding && { scopeBinding: u.scopeBinding }),
                            ...(u.scopeDefLines && { scopeDefLines: u.scopeDefLines }),
                            ...(u.shorthandProperty && { shorthandProperty: true }),
                            ...(u.importAlias && { importAlias: true }),
                            ...(u.modulePath && { modulePath: true }),
                            ...(u.importSource && { importSource: true }),
                        }),
                        ...(callerSym && {
                            callerName: callerSym.name,
                            callerStartLine: callerSym.startLine
                        })
                    };

                    // Add context lines if requested
                    if (options.context && options.context > 0) {
                        const idx = u.line - 1;
                        const before = [];
                        const after = [];
                        for (let i = 1; i <= options.context; i++) {
                            if (idx - i >= 0) before.unshift(lines[idx - i]);
                            if (idx + i < lines.length) after.push(lines[idx + i]);
                        }
                        usage.before = before;
                        usage.after = after;
                    }

                    usagesList.push(usage);
                }
                if (!options.codeOnly) {
                    appendTextComplements(index, {
                        usagesList,
                        filePath,
                        fileEntry,
                        content,
                        lines,
                        name,
                        context: options.context || 0,
                    });
                }
                continue; // Skip to next file
            }

            // Fallback to regex-based detection
            const regex = literalNameRegex(name);
            lines.forEach((line, idx) => {
                const lineNum = idx + 1;

                // Skip if this is a definition line
                if (definitions.some(d => d.file === filePath && d.startLine === lineNum)) {
                    return;
                }

                if (regex.test(line)) {
                    // Skip if codeOnly and line is comment/string
                    if (options.codeOnly && index.isCommentOrStringAtPosition(content, lineNum, 0, filePath)) {
                        return;
                    }

                    // Classify usage type (AST-based, defaults to 'reference' for unsupported languages)
                    const inText = index.isInsideStringAST(
                        content, lineNum, line, name, filePath);
                    const usageType = !options.codeOnly && inText
                        ? 'text'
                        : (index.classifyUsageAST(
                            content, lineNum, name, filePath) ?? 'reference');

                    // BUG-4: enrich call usages with enclosing-function info.
                    let callerSym = null;
                    if (usageType === 'call') {
                        callerSym = index.findEnclosingFunction(filePath, lineNum, true);
                    }

                    const usage = {
                        file: filePath,
                        relativePath: fileEntry.relativePath,
                        line: lineNum,
                        content: line,
                        usageType,
                        isDefinition: false,
                        ...(usageType === 'text' && {
                            textKind: 'comment-or-string',
                        }),
                        ...(callerSym && {
                            callerName: callerSym.name,
                            callerStartLine: callerSym.startLine
                        })
                    };

                    // Add context lines if requested
                    if (options.context && options.context > 0) {
                        const before = [];
                        const after = [];
                        for (let i = 1; i <= options.context; i++) {
                            if (idx - i >= 0) before.unshift(lines[idx - i]);
                            if (idx + i < lines.length) after.push(lines[idx + i]);
                        }
                        usage.before = before;
                        usage.after = after;
                    }

                    usagesList.push(usage);
                }
            });
        } catch (e) {
            // Skip unreadable files
        }
    }

    // Deduplicate same-file, same-line, same-usageType entries
    // (e.g., `detectLanguage: parser.detectLanguage` has the name twice on one line)
    // Refactoring internals keep the other same-line records on the kept
    // one (`sameLine`): every token of a line is decided (fix #392).
    const seen = new Map();
    const deduped = [];
    for (const u of usagesList) {
        const key = `${u.file}:${u.line}:${u.usageType}:${u.isDefinition}`;
        if (!seen.has(key)) {
            seen.set(key, u);
            deduped.push(u);
        } else if (options.internalEvidence && !u.isDefinition) {
            const kept = seen.get(key);
            if (!kept.sameLine) {
                Object.defineProperty(kept, 'sameLine', {
                    value: [], enumerable: false, writable: true, configurable: true,
                });
            }
            kept.sameLine.push(u);
        }
    }
    return deduped;
    } finally { index._endOp(); }
}

// Apply explicit scope first. Only the remaining test files can be brought
// back by --include-tests. Use this same scope before sampling text-only hits.
function searchOmission(index, relativePath, options) {
    if (options.file && !relativePath.includes(options.file)) return 'file';
    if (!index.matchesFilters(relativePath, options)) return 'scope';
    if (options.hideTests && isTestPath(relativePath)) return 'test';
    return null;
}

function unsupportedSearchMatches(index, term, options, structural = false) {
    const flags = options.caseSensitive ? 'g' : 'gi';
    const matcher = structural ? literalNameRegex(term, flags) : new RegExp(escapeRegExp(term), flags);
    return require('./source-universe').scanTextOnly(index, term,
        relativePath => !searchOmission(index, relativePath, options), matcher);
}

/**
 * Text/regex search across all project files
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} term - Search term (string or regex)
 * @param {object} options - { caseSensitive, regex, codeOnly, file, exclude, in, context, top }
 * @returns {Array} Search results with meta
 */
function search(index, term, options = {}) {
    index._beginOp();
    try {
    const results = [];
    let filesScanned = 0;
    let filesSkipped = 0;
    let hiddenTestFiles = 0;
    let filesFilteredByFlag = 0;
    const regexFlags = options.caseSensitive ? 'g' : 'gi';
    const useRegex = options.regex === true; // Safe default: literal text
    let regex;
    let linearRegex = null;
    if (useRegex) {
        if (NESTED_SINGLE_ATOM_REPEAT.test(term)) {
            throw new UcnError(
                `Unsafe regular expression "${term}": nested repetition is not accepted. Simplify it or use ripgrep.`,
            );
        }
        try {
            regex = new RegExp(term, regexFlags);
        } catch (e) {
            throw new UcnError(
                `Invalid regular expression "${term}": ${e.message}`,
                { cause: e },
            );
        }
        // Prefer the RE2-compatible DFA engine: ordinary code-search patterns
        // stay linear-time even for ambiguous repetition such as `(a|a)*`.
        // Advanced JavaScript-only constructs (backreferences/lookarounds)
        // retain V8 compatibility only when the conservative fallback guard
        // can establish that their repetition shape is safe.
        try {
            let re2Flags = options.caseSensitive ? 0 : RE2JS.CASE_INSENSITIVE;
            if (/\(\?<([=!])/.test(term)) re2Flags |= RE2JS.LOOKBEHINDS;
            linearRegex = RE2JS.compile(term, re2Flags);
        } catch (re2Error) {
            if (!isSafeRegex(term)) {
                throw new UcnError(
                    `Unsafe regular expression "${term}": this JavaScript-only pattern cannot run in UCN's linear-time engine and its repetition shape may backtrack catastrophically. Simplify it or use ripgrep.`,
                    { cause: re2Error },
                );
            }
        }
    } else {
        regex = new RegExp(escapeRegExp(term), regexFlags);
    }

    for (const [filePath, fileEntry] of index.files) {
        const omission = searchOmission(index, fileEntry.relativePath, options);
        if (omission) {
            if (omission === 'file') filesFilteredByFlag++;
            else filesSkipped++;
            if (omission === 'test') hiddenTestFiles++;
            continue;
        }
        filesScanned++;
        try {
            const content = index._readFile(filePath);
            const lines = content.split('\n');
            const matches = [];

            // Use AST-based filtering for codeOnly mode when language is supported
            if (options.codeOnly) {
                const language = fileEntry.language || detectLanguage(filePath, index.root);
                if (language) {
                    try {
                        const parser = getParser(language);
                        const { findMatchesWithASTFilter } = require('../languages/utils');
                        const astMatches = findMatchesWithASTFilter(content, term, parser, {
                            codeOnly: true,
                            regex: useRegex,
                            caseSensitive: options.caseSensitive,
                            compiledRegex: linearRegex,
                        });

                        for (const m of astMatches) {
                            const match = {
                                line: m.line,
                                content: m.content
                            };

                            // Add context lines if requested
                            if (options.context && options.context > 0) {
                                const idx = m.line - 1;
                                const before = [];
                                const after = [];
                                for (let i = 1; i <= options.context; i++) {
                                    if (idx - i >= 0) before.unshift(lines[idx - i]);
                                    if (idx + i < lines.length) after.push(lines[idx + i]);
                                }
                                match.before = before;
                                match.after = after;
                            }

                            matches.push(match);
                        }

                        if (matches.length > 0) {
                            results.push({
                                file: fileEntry.relativePath,
                                matches
                            });
                        }
                        continue; // Skip to next file
                    } catch (e) {
                        // Fall through to regex-based search
                    }
                }
            }

            // Fallback to regex-based search (non-codeOnly or unsupported language)
            lines.forEach((line, idx) => {
                regex.lastIndex = 0; // Reset V8 fallback state
                if ((linearRegex && linearRegex.test(line)) ||
                    (!linearRegex && regex.test(line))) {
                    const lineNum = idx + 1;
                    // Skip if codeOnly and line is comment/string
                    if (options.codeOnly && index.isCommentOrStringAtPosition(content, lineNum, 0, filePath)) {
                        return;
                    }

                    const match = {
                        line: idx + 1,
                        content: line
                    };

                    // Add context lines if requested
                    if (options.context && options.context > 0) {
                        const before = [];
                        const after = [];
                        for (let i = 1; i <= options.context; i++) {
                            if (idx - i >= 0) before.unshift(lines[idx - i]);
                            if (idx + i < lines.length) after.push(lines[idx + i]);
                        }
                        match.before = before;
                        match.after = after;
                    }

                    matches.push(match);
                }
            });

            if (matches.length > 0) {
                results.push({
                    file: fileEntry.relativePath,
                    matches
                });
            }
        } catch (e) {
            // Expected: binary/minified files fail to read or parse.
            // These are not actionable errors — silently skip.
        }
    }

    // Apply top limit (limits total matches across all files)
    const totalMatches = results.reduce((sum, r) => sum + r.matches.length, 0);
    const totalMatchedFiles = results.length;
    let truncatedMatches = 0;
    if (options.top && options.top > 0 && totalMatches > options.top) {
        let remaining = options.top;
        const truncated = [];
        for (const r of results) {
            if (remaining <= 0) break;
            if (r.matches.length <= remaining) {
                truncated.push(r);
                remaining -= r.matches.length;
            } else {
                truncated.push({ ...r, matches: r.matches.slice(0, remaining) });
                remaining = 0;
            }
        }
        truncatedMatches = totalMatches - options.top;
        results.length = 0;
        results.push(...truncated);
    }

    results.meta = {
        filesScanned,
        filesSkipped,
        hiddenTestFiles,
        filesFilteredByFlag,
        totalFiles: index.files.size,
        mode: useRegex ? 'regex' : 'literal',
        totalMatches,
        totalMatchedFiles,
        shownMatches: totalMatches - truncatedMatches,
        truncatedMatches,
        limit: options.top || null,
        projectLanguage: index._getPredominantLanguage(),
    };
    return results;
    } finally { index._endOp(); }
}

/**
 * Structural search — query the symbol table and call index, not raw text.
 * Answers questions like "functions taking Request param", "all db.* calls",
 * "exported async functions", "decorated route handlers".
 *
 * @param {object} index - ProjectIndex instance
 * @param {object} options
 * @param {string} [options.term] - Name filter (glob: * and ? supported)
 * @param {string} [options.type] - Symbol kind: function, class, call, method, type
 * @param {string} [options.param] - Parameter name or type substring
 * @param {string} [options.receiver] - Call receiver pattern (for type=call)
 * @param {string} [options.returns] - Return type substring
 * @param {string} [options.decorator] - Decorator/annotation name substring
 * @param {boolean} [options.exported] - Only exported symbols
 * @param {boolean} [options.unused] - Only symbols with zero callers
 * @param {string[]} [options.exclude] - Exclude file patterns
 * @param {string} [options.in] - Restrict to subdirectory
 * @param {string} [options.file] - File pattern filter
 * @param {number} [options.top] - Limit results
 * @returns {{ results: Array, meta: object }}
 */
function structuralSearch(index, options = {}) {
    index._beginOp();
    try {
        const { term, param, receiver, returns: returnType, decorator, exported, unused } = options;
        let unusedDecoratorNames = null; // lazy — built once per --unused search (fix #234)
        let selfRecursiveMemo = null;    // lazy — per-name self-recursion verdicts (fix #253c)
        // Auto-infer type: --receiver implies type=call
        const type = options.type || (receiver ? 'call' : undefined);
        const results = [];
        const skippedTestFiles = new Set();

        // Validate type if provided
        if (type && !STRUCTURAL_TYPES.has(type)) {
            return {
                results: [],
                meta: {
                    mode: 'structural',
                    query: { type },
                    totalMatched: 0,
                    shown: 0,
                    error: `Invalid type "${type}". Valid types: ${[...STRUCTURAL_TYPES].join(', ')}`,
                }
            };
        }

        // Build glob-style name matcher from term
        const nameMatcher = term ? buildGlobMatcher(term, options.caseSensitive) : null;

        // Helper: check if file passes filters
        const passesFileFilter = (fileEntry) => {
            if (!fileEntry) return false;
            const omission = searchOmission(index, fileEntry.relativePath, options);
            if (omission === 'test') skippedTestFiles.add(fileEntry.relativePath);
            return !omission;
        };

        if (type === 'call') {
            // Search call sites from callee index
            const { getCachedCalls } = require('./callers');
            const seenFiles = new Set();

            // Index keys preserve source spelling. An insensitive query may
            // match several keys, even when the exact spelling also exists.
            if (term && !term.includes('*') && !term.includes('?')) {
                if (!index.calleeIndex) index.buildCalleeIndex();
                if (options.caseSensitive) {
                    for (const file of index.calleeIndex.get(term) || []) seenFiles.add(file);
                } else {
                    for (const [name, files] of index.calleeIndex) {
                        if (!nameMatcher(name)) continue;
                        for (const file of files) seenFiles.add(file);
                    }
                }
            } else {
                // Scan all files
                for (const fp of index.files.keys()) seenFiles.add(fp);
            }

            for (const filePath of seenFiles) {
                const fileEntry = index.files.get(filePath);
                if (!passesFileFilter(fileEntry)) continue;
                const calls = getCachedCalls(index, filePath);
                if (!calls) continue;
                for (const call of calls) {
                    // Potential callback/value references are useful to the
                    // caller engine, but they are not invocations.
                    if (call.isFunctionReference || call.isTypeReference) continue;
                    if (nameMatcher && !nameMatcher(call.name)) continue;
                    // Field-hop receivers (`tm.service.Save()`) carry
                    // receiverRoot/receiverField instead of receiver —
                    // expose the dotted form so --receiver can match them
                    // and the call renders with its receiver (fix #237).
                    const callReceiver = call.receiver ||
                        (call.receiverField
                            ? (call.receiverRoot ? `${call.receiverRoot}.${call.receiverField}` : call.receiverField)
                            : null);
                    if (receiver) {
                        if (!callReceiver) continue;
                        if (!matchesSubstring(callReceiver, receiver, options.caseSensitive)) continue;
                    }
                    results.push({
                        kind: 'call',
                        name: callReceiver ? `${callReceiver}.${call.name}` : call.name,
                        file: fileEntry.relativePath,
                        line: call.line,
                        receiver: callReceiver,
                        isMethod: call.isMethod || false,
                    });
                }
            }
        } else {
            // Search symbols (functions, classes, methods, types).
            // Every indexed symbol kind must be reachable through some type
            // filter (fix #237): 'private'/'property' are function defs
            // (Python underscore methods, @property members — both already
            // match --type method via isMethod); Java records and enums are
            // classes, and records are types too.
            const functionTypes = new Set(['function', 'constructor', 'method', 'arrow', 'static', 'classmethod', 'abstract', 'private', 'property']);
            const classTypes = new Set(['class', 'struct', 'interface', 'impl', 'trait', 'record', 'enum']);
            const typeTypes = new Set(['type', 'enum', 'interface', 'trait', 'record', 'namespace']);
            const methodTypes = new Set(['method', 'constructor']);
            const variableTypes = new Set(['state', 'field', 'constant', 'macro']);
            const groupedTypes = new Set(['function', 'class', 'method', 'type', 'variable']);

            for (const [symbolName, definitions] of index.symbols) {
                if (nameMatcher && !nameMatcher(symbolName)) continue;

                for (const def of definitions) {
                    // Type filter
                    if (type === 'function' && !functionTypes.has(def.type)) continue;
                    if (type === 'class' && !classTypes.has(def.type)) continue;
                    if (type === 'method' && !methodTypes.has(def.type) && !def.isMethod) continue;
                    if (type === 'type' && !typeTypes.has(def.type)) continue;
                    if (type === 'variable' && !variableTypes.has(def.type)) continue;
                    if (type && !groupedTypes.has(type) && def.type !== type) continue;

                    // File filters
                    const fileEntry = index.files.get(def.file);
                    if (!passesFileFilter(fileEntry)) continue;

                    // Param filter: match param name or type
                    if (param) {
                        const cs = options.caseSensitive;
                        const ps = def.paramsStructured || [];
                        const paramStr = def.params || '';
                        const hasMatch = ps.some(p =>
                            matchesSubstring(p.name, param, cs) ||
                            (p.type && matchesSubstring(p.type, param, cs))
                        ) || matchesSubstring(paramStr, param, cs);
                        if (!hasMatch) continue;
                    }

                    // Receiver filter: match className for methods
                    if (receiver) {
                        if (!def.className || !matchesSubstring(def.className, receiver, options.caseSensitive)) continue;
                    }

                    // Return type filter
                    if (returnType) {
                        if (!def.returnType || !matchesSubstring(def.returnType, returnType, options.caseSensitive)) continue;
                    }

                    // Decorator filter: checks decorators (Python), modifiers (Java annotations stored lowercase)
                    if (decorator) {
                        const cs = options.caseSensitive;
                        const hasDecorator = (def.decorators && def.decorators.some(d => matchesSubstring(d, decorator, cs))) ||
                            (def.modifiers && def.modifiers.some(m => matchesSubstring(m, decorator, cs)));
                        if (!hasDecorator) continue;
                    }

                    // Exported filter
                    if (exported) {
                        const { symbolIsExported } = require('./graph');
                        const isExp = fileEntry && symbolIsExported(
                            def, fileEntry, new Set(fileEntry.exports || []));
                        if (!isExp) continue;
                    }

                    // Unused filter (expensive — last check)
                    if (unused) {
                        // This query has call-edge semantics. Reference-live
                        // types/classes/fields are handled by `deadcode`.
                        if (!functionTypes.has(def.type)) continue;
                        // Named function expressions are consumed by their
                        // expression position — never "unused" (the deadcode
                        // twin of the bodyScopedName audit skip).
                        if (def.bodyScopedName) continue;
                        // buildCalleeIndex rebuilds the whole project. Reuse
                        // the eagerly built (or cache-loaded) index, including
                        // across every candidate in this operation.
                        if (!index.calleeIndex) index.buildCalleeIndex();
                        // A name whose every call site is its own recursion
                        // has zero callers (fix #253c — the deadcode
                        // carve-out, applied here). Class-kind names are
                        // exempt: class liveness is reference-based
                        // (`Color.RED` keeps enum Color alive) and --unused
                        // has no text scan to see references — deadcode is
                        // the command with that safety net. Memoized per search.
                        if (!selfRecursiveMemo) selfRecursiveMemo = new Map();
                        const selfOnly = (n) => {
                            if (!selfRecursiveMemo.has(n)) {
                                const defs = index.symbols.get(n) || [];
                                const classLike = defs.some(d => classTypes.has(d.type) || d.type === 'namespace');
                                const { nameOnlySelfRecursive } = require('./deadcode');
                                selfRecursiveMemo.set(n, !classLike && nameOnlySelfRecursive(index, n));
                            }
                            return selfRecursiveMemo.get(n);
                        };
                        if (index.calleeIndex.has(symbolName) && !selfOnly(symbolName)) continue;
                        // Constructor members are invoked through the CLASS
                        // name (fix #239): `new Widget()` indexes under
                        // 'Widget', never under 'constructor'/'__init__'.
                        if (def.className &&
                            (def.type === 'constructor' || symbolName === 'constructor' || symbolName === '__init__') &&
                            index.calleeIndex.has(def.className) && !selfOnly(def.className)) continue;
                        // Runtime-invoked entry points are never unused (fix
                        // #234, campaign G2 ×4 languages: Go main/init, Java
                        // main, Rust main/#[test] all listed — the deadcode
                        // protection, applied here).
                        const langModule = fileEntry && getLanguageAdapter(fileEntry.language);
                        if (langModule?.isEntryPoint?.(def)) continue;
                        // A bare decorator application (@with_logging) invokes
                        // the decorator at import time but is recorded as a
                        // reference, not a call — a name decorating any def is
                        // used (G2-python BUG-1).
                        if (!unusedDecoratorNames) {
                            unusedDecoratorNames = new Set();
                            for (const [, dDefs] of index.symbols) {
                                for (const d of dDefs) {
                                    for (const dec of d.decorators || []) {
                                        const base = String(dec).replace(/^@/, '').split('(')[0].trim();
                                        unusedDecoratorNames.add(base);
                                        // Dotted decorators (@bus.subscribe) invoke the
                                        // METHOD — protect the last segment too (fix
                                        // #243, the deadcode false-dead's twin here).
                                        const lastSeg = base.split('.').pop();
                                        if (lastSeg && lastSeg !== base) unusedDecoratorNames.add(lastSeg);
                                    }
                                }
                            }
                        }
                        if (unusedDecoratorNames.has(symbolName)) continue;
                    }

                    // Merge decorators from both Python-style decorators and Java-style modifiers
                    const allDecorators = def.decorators || null;

                    results.push({
                        kind: def.type,
                        name: symbolName,
                        file: def.relativePath,
                        line: def.startLine,
                        params: def.params || null,
                        returnType: def.returnType || null,
                        decorators: allDecorators,
                        className: def.className || null,
                        exported: exported ? true : undefined,
                    });
                }
            }
        }

        // Sort by file, then line
        results.sort((a, b) => codeUnitCompare(a.file, b.file) || a.line - b.line);

        // Apply top limit
        const total = results.length;
        const top = options.top;
        if (top && top > 0 && results.length > top) {
            results.length = top;
        }

        return {
            results,
            meta: {
                mode: 'structural',
                query: Object.fromEntries(Object.entries({
                    type: type || 'any', term, param, receiver, returns: returnType,
                    decorator, exported: exported || undefined, unused: unused || undefined,
                }).filter(([, v]) => v !== undefined && v !== null)),
                totalMatched: total,
                shown: results.length,
                limit: top,
                filesSkipped: skippedTestFiles.size,
                ...(unused && {
                    unusedScope: 'callable-symbols-only',
                    unusedSafety: 'candidate-only; use deadcode before deletion',
                }),
            }
        };
    } finally { index._endOp(); }
}

/**
 * Find the best usage example of a function (or, with `diverse`, one
 * representative per distinct argument-shape cluster).
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} name - Function name
 * @param {object} options - { className, diverse, top }
 * @returns {object|null} Best example with score; with diverse=true, also `clusters`
 */
function example(index, name, options = {}) {
    index._beginOp();
    try {
    // Resolve the exact target first. `--file`/stable handles identify the
    // DEFINITION; they must never restrict candidate call sites to that same
    // file (the old implementation did exactly that, selecting recursive or
    // sibling calls while hiding every external example).
    const { def } = index.resolveSymbol(name, {
        file: options.file,
        className: options.className,
        line: options.line,
    });
    if (!def) return null;

    // Candidate identity comes from the contracted caller engine, not raw
    // same-name usages. This prevents an example for Java A.equals from being
    // selected out of B.equals and lets module re-exports/receiver evidence
    // participate exactly as they do in about/context/impact.
    const rawCallers = index.findCallers(name, {
        targetDefinitions: [def],
        collectAccount: true,
    });
    const candidates = [
        ...rawCallers.filter(c => c.tier !== 'unverified')
            .map(c => ({ ...c, evidenceTier: 'confirmed' })),
        ...rawCallers.filter(c => c.tier === 'unverified')
            .map(c => ({ ...c, evidenceTier: 'unverified' })),
        ...(rawCallers.unverifiedEntries || [])
            .map(c => ({ ...c, evidenceTier: 'unverified' })),
    ].filter(c => !c.functionReference && !c.isFunctionReference && c.calledAs !== 'bound');

    // `about`/`context` expose conserved call lines that no engine candidate
    // claimed as `call-not-resolved`. `example` must preserve the same
    // evidence contract: when those are the only candidate sites, abstain
    // explicitly instead of returning a misleading "no examples" error.
    // Compose the text-ground account only on this empty-candidate path so
    // normal example selection does not pay for a second project-wide scan.
    if (candidates.length === 0) {
        const { composeAccount, callNotResolvedEntries } = require('./analysis');
        const callerAccount = composeAccount(index, name, rawCallers);
        candidates.push(...callNotResolvedEntries(index, callerAccount)
            .filter(c => !c.functionReference && c.calledAs !== 'bound')
            .map(c => ({ ...c, evidenceTier: 'unverified' })));
    }

    // Dedupe by site, preferring confirmed evidence when a parser shape
    // reaches the same line through more than one resolution path.
    candidates.sort((a, b) =>
        (a.evidenceTier === b.evidenceTier ? 0 : (a.evidenceTier === 'confirmed' ? -1 : 1)) ||
        codeUnitCompare(a.relativePath || a.file || '', b.relativePath || b.file || '') ||
        (a.line || 0) - (b.line || 0));
    const seenSites = new Set();
    const allCalls = [];
    for (const candidate of candidates) {
        const rel = candidate.relativePath || path.relative(index.root, candidate.file);
        const siteKey = `${rel}:${candidate.line}`;
        if (seenSites.has(siteKey)) continue;
        seenSites.add(siteKey);
        const filePath = path.isAbsolute(candidate.file)
            ? candidate.file : path.join(index.root, rel);
        let lines = [];
        try { lines = index._readFile(filePath).split('\n'); } catch { /* fail-loud metadata stays on the project */ }
        const at = candidate.line - 1;
        allCalls.push({
            ...candidate,
            file: filePath,
            relativePath: rel,
            usageType: 'call',
            content: candidate.content || lines[at] || '',
            before: lines.slice(Math.max(0, at - 5), at),
            after: lines.slice(at + 1, at + 6),
        });
    }

    const callSiteInScope = call => {
        if (!options.callSiteFile) return true;
        const resolved = index.resolveFilePathForQuery(options.callSiteFile);
        if (typeof resolved === 'string') return call.file === resolved;
        return call.relativePath.includes(options.callSiteFile);
    };
    const confirmedAllCalls = allCalls.filter(call =>
        call.evidenceTier === 'confirmed' && callSiteInScope(call));
    const unverifiedAllCalls = allCalls.filter(call =>
        call.evidenceTier === 'unverified' && callSiteInScope(call));
    const includeByTestPolicy = call => {
        if (options.includeTests) return true;
        const fe = index.files.get(call.file);
        return !isTestFile(call.relativePath, fe?.language);
    };
    // A command called `example` must never silently promote a same-name or
    // possible-dispatch candidate into a target example. Select only from the
    // confirmed evidence band; report the unverified pool as an abstention.
    const calls = confirmedAllCalls.filter(includeByTestPolicy);
    const visibleUnverified = unverifiedAllCalls.filter(includeByTestPolicy);
    if (calls.length === 0) {
        // Tell the user when compiler-shaped candidates exist only in tests.
        if (!options.includeTests && confirmedAllCalls.length > 0) {
            return {
                best: null,
                totalCalls: 0,
                confirmedCalls: 0,
                unverifiedCalls: visibleUnverified.length,
                excludedTestCalls: confirmedAllCalls.length,
            };
        }
        if (visibleUnverified.length > 0) {
            return {
                advisory: 'scored-selection',
                best: null,
                totalCalls: 0,
                confirmedCalls: 0,
                unverifiedCalls: visibleUnverified.length,
                unverifiedCandidates: visibleUnverified.slice(0, 10).map(c => ({
                    file: c.relativePath,
                    line: c.line,
                    content: c.content,
                    reason: c.reason || c.resolution || 'identity-unverified',
                })),
            };
        }
        return null;
    }

    const scored = calls.map(call => {
        let score = 0;
        const reasons = [];
        const line = call.content.trim();

        const astInfo = index._analyzeCallSiteAST(call.file, call.line, name);

        if (astInfo.isTypedAssignment) { score += 15; reasons.push('typed assignment'); }
        if (astInfo.isInReturn) { score += 10; reasons.push('in return'); }
        if (astInfo.isAwait) { score += 10; reasons.push('async usage'); }
        if (astInfo.isDestructured) { score += 8; reasons.push('destructured'); }
        if (astInfo.isStandalone) { score += 5; reasons.push('standalone'); }
        if (astInfo.hasComment) { score += 3; reasons.push('documented'); }
        if (astInfo.isInCatch) { score -= 5; reasons.push('in catch block'); }
        if (astInfo.isInConditional) { score -= 3; reasons.push('in conditional'); }

        if (score === 0) {
            if (/^(const|let|var|return)\s/.test(line) || /^\w+\s*=/.test(line)) {
                score += 10; reasons.push('return value used');
            }
            if (line.startsWith(name + '(') || /^(const|let|var)\s+\w+\s*=\s*\w*$/.test(line.split(name)[0])) {
                score += 5; reasons.push('clear usage');
            }
        }

        if (call.before && call.before.length > 0) score += 3;
        if (call.after && call.after.length > 0) score += 3;
        if (call.before?.length > 0 && call.after?.length > 0) reasons.push('has context');

        const beforeCall = line.split(name + '(')[0];
        if (!beforeCall.includes('(') || /^\s*(const|let|var|return)?\s*\w+\s*=\s*$/.test(beforeCall)) {
            score += 2;
        }
        if (call.line < 100) score += 1;

        return { ...call, score, reasons };
    });

    scored.sort((a, b) => b.score - a.score);
    const best = scored[0];

    // Default behavior: one best representative.
    // Advisory command (v4 two-tier surface): scored example selection, not
    // a verified "best" claim.
    if (!options.diverse) {
        return {
            advisory: 'scored-selection',
            best,
            totalCalls: calls.length,
            confirmedCalls: calls.filter(c => c.evidenceTier === 'confirmed').length,
            unverifiedCalls: visibleUnverified.length,
        };
    }

    // --diverse: cluster call sites by AST argument-shape and return one
    // representative per cluster (up to `top`, default 3).
    //
    // Shape key = "argCount:argKind1,argKind2,..." (see classifyArgNode in
    // verify.js for the kind set). Calls with no resolvable AST shape go into
    // a single 'unknown' cluster so they're still surfaced.
    //
    // Representative selection: highest existing example score within the
    // cluster — this reuses the quality heuristic above (typed assignment,
    // documented, standalone, etc.) so each cluster's example is the *best*
    // member of that shape, not just the first-seen one.
    const top = (options.top != null && Number(options.top) > 0) ? Number(options.top) : 3;
    const clusterMap = new Map(); // shapeKey -> { shapeKey, kinds, count, members:[] }

    for (const call of scored) {
        const shape = index._analyzeCallShape(call.file, call.line, name);
        const key = shape ? shape.shapeKey : 'unknown';
        if (!clusterMap.has(key)) {
            clusterMap.set(key, {
                shapeKey: key,
                argKinds: shape ? shape.argKinds : null,
                argCount: shape ? shape.argCount : null,
                count: 0,
                members: [],
            });
        }
        const c = clusterMap.get(key);
        c.count++;
        c.members.push({ ...call, _argTexts: shape ? shape.argTexts : null });
    }

    // Order clusters: largest first, ties broken by shapeKey for determinism.
    const clusterList = [...clusterMap.values()].sort((a, b) =>
        (b.count - a.count) || codeUnitCompare(a.shapeKey, b.shapeKey)
    );

    // Pick representative per cluster: highest-scoring member; ties broken
    // by (file, line) for stable output across runs.
    const clusters = clusterList.slice(0, top).map(cluster => {
        const sortedMembers = [...cluster.members].sort((a, b) =>
            (b.score - a.score) ||
            codeUnitCompare((a.relativePath || a.file || ''), b.relativePath || b.file || '') ||
            (a.line || 0) - (b.line || 0)
        );
        const rep = sortedMembers[0];
        return {
            shapeKey: cluster.shapeKey,
            argKinds: cluster.argKinds,
            argCount: cluster.argCount,
            count: cluster.count,
            representative: rep,
        };
    });

    return {
        advisory: 'scored-selection',
        best,
        totalCalls: calls.length,
        confirmedCalls: calls.filter(c => c.evidenceTier === 'confirmed').length,
        unverifiedCalls: visibleUnverified.length,
        clusters,
        totalClusters: clusterList.length,
    };
    } finally { index._endOp(); }
}

/**
 * Find type definitions
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} name - Type name to find
 * @param {object} options - Find options
 * @returns {Array} Matching type definitions
 */
function typedef(index, name, options = {}) {
    const typeKinds = ['type', 'interface', 'enum', 'struct', 'trait', 'class', 'record', 'namespace'];
    const matches = find(index, name, options);

    return matches.filter(m => typeKinds.includes(m.type)).map(m => ({
        ...m,
        code: index.extractCode(m)
    }));
}

// Exact-target evidence replaces the location-only reference from the
// usage pass. Separate tokens on one line keep their own identity and tier.
function addCallableTestMatch(index, matches, site) {
    const kind = site.referenceUse ? 'reference' : 'call';
    const evidence = {
        matchType: site._testEvidenceTier === 'confirmed' ? kind : 'unverified-' + kind,
        evidenceTier: site._testEvidenceTier,
        ...(site.referenceUse && { referenceUse: site.referenceUse }),
        ...(site.referenceConsumer && { referenceConsumer: site.referenceConsumer }),
        ...(site.resolution && { resolution: site.resolution }),
        ...(site.reason && { reason: site.reason }),
        ...(site._testEvidenceTier !== 'confirmed' && site.dispatchVia && { dispatchVia: site.dispatchVia }),
    };
    const existing = matches.find(m => testSiteKey(m) === testSiteKey(site) && m.matchType === evidence.matchType);
    if (existing) {
        Object.assign(existing, evidence);
        return;
    }
    const coarse = matches.findIndex(m => m.line === site.line && (m.matchType === 'test-case' ||
        (site.referenceUse && m.matchType === 'reference' && !m.referenceUse)));
    if (coarse >= 0) matches.splice(coarse, 1);
    matches.push({
        ...testSite(site),
        content: (site.content || index.getLineContent(site.file, site.line) || '').trim(),
        ...evidence,
    });
}

/**
 * Find tests for a function or file (AST-based).
 *
 * Uses _getCachedUsages() for AST-based detection of imports, calls, and references.
 * className scoping uses the AST receiver field from findUsagesInCode() instead of
 * regex heuristics. Test-case detection is language-aware via isEntryPoint().
 *
 * @param {object} index - ProjectIndex instance
 * @param {string} nameOrFile - Function name or file path
 * @param {object} options - { callsOnly, className, file, exclude }
 * @returns {Array} Test files and matches
 */
function tests(index, nameOrFile, options = {}) {
    index._beginOp();
    try {
    const results = [];
    const model = createTestModel(index);
    // Files where a title that names the term is a link (the term on a test
    // line is the project's symbol, not the file's own helper).
    const titled = new Set();

    // Check if it's a file path
    const isFilePath = nameOrFile.includes('/') || nameOrFile.includes('\\') ||
        nameOrFile.endsWith('.js') || nameOrFile.endsWith('.ts') ||
        nameOrFile.endsWith('.py') || nameOrFile.endsWith('.go') ||
        nameOrFile.endsWith('.java') || nameOrFile.endsWith('.rs');

    // Resolve --file scoping: find the source file that defines this symbol
    // and only include test files that import from it (directly or via re-exports).
    let sourceFileFilter = null;
    let targetDefs = [];
    if (options.file && !isFilePath) {
        targetDefs = index.find(nameOrFile, { exact: true, file: options.file, className: options.className, skipCounts: true });
        if (targetDefs.length > 0) {
            sourceFileFilter = _buildSourceFileImporters(index, targetDefs);
        }
        // If no defs found, sourceFileFilter stays null → no file scoping applied.
        // The execute handler validates before calling, so this path means
        // the file matched but no exact symbol — fall through gracefully.
    } else if (!isFilePath) {
        targetDefs = index.find(nameOrFile, { exact: true, className: options.className, skipCounts: true });
    }
    // A pinned definition among same-name ones (an overload, a constructor
    // beside its class and siblings, fix #430): calls are this definition's
    // only when the caller engine attributes them to it.
    if (!isFilePath && options.definition) targetDefs = [options.definition];

    // Find all test files
    const testFiles = [];
    for (const [filePath, fileEntry] of index.files) {
        if (isTestFile(fileEntry.relativePath, fileEntry.language)) {
            testFiles.push({ path: filePath, entry: fileEntry });
        } else if (fileEntry.language === 'rust') {
            // Rust idiomatically puts tests in #[cfg(test)] modules inside
            // source files. Such a file is test code ONLY within its inline
            // test ranges — matching its production lines claimed false
            // coverage (fix #244).
            const ranges = inlineTestRanges(fileEntry);
            if (ranges.length > 0) {
                testFiles.push({ path: filePath, entry: fileEntry, testRanges: ranges });
            }
        }
    }

    // A file's name does not decide what a test executes: the body of a
    // test a class inherits stands where its base class is, and a runner
    // takes tests from files of any name. A call site the caller engine
    // finds in such a file is a test's where the test model says a test
    // executes that line (core/test-units.js): the file joins the test
    // files, test code within those lines.
    const testInfoByPath = new Map(testFiles.map(info => [info.path, info]));
    const testInfoOf = filePath => {
        if (testInfoByPath.has(filePath)) return testInfoByPath.get(filePath);
        const entry = index.files.get(filePath);
        const ranges = entry ? model.testRangesOf(filePath) : [];
        const info = ranges.length > 0 ? { path: filePath, entry, testRanges: ranges } : null;
        testInfoByPath.set(filePath, info);
        if (info) testFiles.push(info);
        return info;
    };

    const searchTerm = isFilePath
        ? path.basename(nameOrFile, path.extname(nameOrFile))
        : nameOrFile;
    const callerSites = [];
    const excludedCallableLines = new Map();
    const globallyUniqueTarget = !isFilePath && targetDefs.length === 1;
    if (!isFilePath) for (const def of targetDefs) {
        const raw = index.findCallers(searchTerm, {
            targetDefinitions: [def], collectAccount: true, unverifiedEnrichLimit: Infinity,
        });
        callerSites.push(
            ...raw.map(site => ({ ...site, _testEvidenceTier: site.tier || 'confirmed' })),
            ...(globallyUniqueTarget ? (raw.unverifiedEntries || []).map(site => ({
                ...site, _testEvidenceTier: 'unverified',
            })) : []),
        );
        const counted = new Set();
        for (const site of raw.accountRaw?.excludedEntries || []) {
            const key = `${site.file}:${site.line}`;
            if (counted.has(key)) continue;
            counted.add(key);
            let lines = excludedCallableLines.get(site.file);
            if (!lines) { lines = new Map(); excludedCallableLines.set(site.file, lines); }
            lines.set(site.line, (lines.get(site.line) || 0) + 1);
        }
    }
    const acceptedCallableLines = new Set(callerSites.map(site => `${site.file}:${site.line}`));

    // File-path target: module specifiers are string literals, so the
    // basename usage scan is blind to import-linked tests in JS/TS
    // (fix #246). Resolve the target file(s) so each test file's resolved
    // imports can be checked against them.
    let targetRels = null;
    if (isFilePath) {
        const norm = nameOrFile.replace(/\\/g, '/');
        targetRels = new Set();
        for (const [, fe] of index.files) {
            const rp = fe.relativePath;
            if (rp === norm || rp.endsWith('/' + norm) || path.basename(rp) === norm) {
                targetRels.add(rp);
            }
        }
        if (targetRels.size === 0) targetRels = null;
    }

    // File targets answer "which tests exercise code from this file?", not
    // "which tests mention the file's basename?". The old basename scan turned
    // `tests cli/index.js` into a project-wide search for the symbol `index`,
    // producing huge, unrelated answers. Pin every callable declared by the
    // resolved file and let the caller engine prove test call sites instead.
    // Import-linked tests are still handled below so class/type-only use and
    // module-level coverage remain visible.
    const fileTargetCallerSites = new Map(); // absolute test file → tiered sites
    if (isFilePath && targetRels) {
        const fileTargetDefs = [];
        for (const [, fe] of index.files) {
            if (!targetRels.has(fe.relativePath)) continue;
            for (const symbol of fe.symbols || []) {
                if (CALLABLE_SYMBOL_KINDS.has(symbol.type)) fileTargetDefs.push(symbol);
            }
        }
        for (const def of fileTargetDefs) {
            const raw = index.findCallers(def.name, {
                targetDefinitions: [def],
                collectAccount: true,
            });
            const globallyUnique = index.symbols.get(def.name)?.length === 1;
            const sites = [
                ...raw.map(site => ({ ...site, _testEvidenceTier: site.tier || 'confirmed' })),
                ...(globallyUnique ? (raw.unverifiedEntries || []).map(site => ({
                    ...site,
                    _testEvidenceTier: 'unverified',
                })) : []),
            ];
            for (const site of sites) {
                const info = testInfoOf(site.file);
                if (!info) continue;
                if (info.testRanges && !lineInRanges(site.line, info.testRanges)) continue;
                let rows = fileTargetCallerSites.get(site.file);
                if (!rows) {
                    rows = [];
                    fileTargetCallerSites.set(site.file, rows);
                }
                rows.push(site);
            }
        }
    }

    const className = options.className || null;
    // className scoping accepts the class plus its non-overriding
    // descendants — a subclass instance without its own override dispatches
    // to the target class's method (fix #246).
    const dispatchNames = className ? classDispatchNames(index, className, searchTerm) : null;
    // Pre-compile string-ref pattern (only regex left — used on single AST-identified lines)
    const strPattern = new RegExp("['\"`]" + escapeRegExp(searchTerm) + "['\"`]");

    // --exclude filtering
    const excludeArr = options.exclude ? (Array.isArray(options.exclude) ? options.exclude : [options.exclude]) : [];

    for (const { path: testPath, entry, testRanges } of testFiles) {
        try {
            // Apply exclude filters
            if (excludeArr.length > 0 && !index.matchesFilters(entry.relativePath, { exclude: excludeArr })) continue;

            const content = index._readFile(testPath);

            // File-path target: import records resolving to the target file
            // link this test regardless of what the basename scan sees.
            let linkedRecords = null;
            if (targetRels && entry.moduleResolved) {
                const linkedModules = new Set();
                for (const [mod, rel] of Object.entries(entry.moduleResolved)) {
                    if (targetRels.has(rel)) linkedModules.add(mod);
                }
                if (linkedModules.size > 0) {
                    const { imports: recs } = extractImports(content, entry.language);
                    const hits = (recs || []).filter(r => linkedModules.has(r.module));
                    if (hits.length > 0) linkedRecords = hits;
                }
            }
            const provenFileSites = fileTargetCallerSites.get(testPath) || [];

            // Fast pre-check: skip if searchTerm doesn't appear in file
            if (!isFilePath && !content.includes(searchTerm) && !linkedRecords) continue;
            if (isFilePath && !linkedRecords && provenFileSites.length === 0) continue;
            // A test importing the name through any chain of re-exports and
            // renames the caller engine follows is linked too (fix #400).
            const sourceFileLinked = !sourceFileFilter || sourceFileFilter.has(testPath) ||
                _importBindingReachesTargets(index, entry, searchTerm, targetDefs);
            // A class-qualified query can still identify a possible test link
            // in source layouts that have no modeled module edge (notably
            // Rust macro/test fixtures). Keep it visibly unverified when the
            // test contains an AST reference to the exact class name; never
            // promote that hint to confirmed source ownership.
            const classIdentityHint = !sourceFileLinked && className &&
                (index._getCachedUsages(testPath, className) || []).some(u =>
                    u.usageType !== 'definition' && u.usageType !== 'import');

            // AST-based usage detection
            // A file path is not a symbol. Its basename must never be sent
            // through the usage index (e.g. `index.js` → every local `index`).
            const astUsages = isFilePath
                ? []
                : (index._getCachedUsages(testPath, searchTerm) || []);
            if (astUsages.length === 0 && !linkedRecords && provenFileSites.length === 0) continue;
            // Compiler attributes can invoke generated builder methods across
            // workspace/facade boundaries that the source import graph cannot
            // represent (`#[arg(value_delimiter = ',')]`). Keep these explicit
            // AST references as unverified instead of silently dropping a real
            // test. Ordinary calls/references still require source ownership.
            const hasAttributeReference = astUsages.some(u => u.inAttribute &&
                (!testRanges || lineInRanges(u.line, testRanges)));
            if (!sourceFileLinked && !hasAttributeReference && !classIdentityHint) continue;
            // className scoping normally requires the class or a dispatching
            // descendant in the file. Generated attribute references are the
            // conservative exception: they carry an explicit unverified tier.
            if (className && ![...dispatchNames].some(dn => content.includes(dn)) &&
                !hasAttributeReference) continue;

            // A test file that DEFINES searchTerm itself owns bare-name
            // calls of it (fix #246 — the #244 affectedTests rule, tests()
            // twin): such calls bind the test's own helper, not the project
            // symbol. Exception: inline-test-promoted files whose PRODUCTION
            // ranges define the symbol — the file defines AND tests it, so
            // bare calls in test ranges bind the project symbol.
            let localShadow = false;
            if (!isFilePath) {
                const localDefs = (entry.symbols || []).filter(s => s.name === searchTerm);
                const targetDefinedHere = !!options.file && targetDefs.some(d => d.file === testPath);
                if (localDefs.length > 0 &&
                    !targetDefinedHere &&
                    !(entry.importBindings || []).some(b => b.name === searchTerm)) {
                    localShadow = testRanges
                        ? localDefs.every(s => lineInRanges(s.startLine, testRanges))
                        : true;
                }
            }

            // Build instance variable → className map from getCachedCalls()
            // for receiver-precise className scoping.
            // e.g., `const svc = new B()` → svc maps to 'B'
            let instanceTypeMap = null; // lazily built
            if (className) {
                instanceTypeMap = new Map();
                for (const dn of dispatchNames) {
                    for (const [recv, cls] of _buildInstanceTypeMap(index, testPath, content, dn)) {
                        if (!instanceTypeMap.has(recv)) instanceTypeMap.set(recv, cls);
                    }
                }
            }

            const matches = [];
            const seenLines = new Set(); // deduplicate same-line matches

            for (const usage of astUsages) {
                if (usage.usageType === 'definition') continue; // not relevant in test files
                if (!sourceFileLinked && !usage.inAttribute && !classIdentityHint) continue;
                // Inline-test-promoted file: only lines inside the test
                // ranges are test code (fix #244).
                if (testRanges && !lineInRanges(usage.line, testRanges)) continue;
                // Local same-name shadow: bare usages bind the test file's
                // own definition (fix #246).
                if (localShadow && !usage.receiver && usage.usageType !== 'import') continue;

                // File eligibility only discovers candidates. A call's
                // spelling does not establish which declaration it reaches;
                // exact-target caller evidence below owns every call row.
                if (targetDefs.length > 0 && usage.usageType === 'call') continue;
                const classBodyProof = !usage.receiver && usage.usageType === 'reference' &&
                    classBodyReferenceTargets(index, testPath, entry.language, usage, targetDefs);
                // Method/function values are caller candidates too. A file
                // importing any sibling cannot resurrect a reference the
                // engine attributed to another declaration.
                if (usage.usageType !== 'import' &&
                    excludedCallableLines.get(testPath)?.get(usage.line) === targetDefs.length &&
                    !acceptedCallableLines.has(`${testPath}:${usage.line}`) && !classBodyProof) continue;
                // A line is claimed only by a usage that is recorded: two
                // same-kind tokens on one line (`a.m = b.m`) are judged
                // separately, so a rejected first token never hides a
                // matching second one.
                const lineKey = `${usage.line}:${usage.usageType}`;
                if (seenLines.has(lineKey)) continue;

                const lineContent = index.getLineContent(testPath, usage.line);

                let matchType;
                if (usage.usageType === 'import') {
                    matchType = 'import';
                } else if (usage.usageType === 'call') {
                    matchType = classIdentityHint ? 'unverified-call' : 'call';
                } else {
                    // 'reference' — check if inside string literal
                    matchType = strPattern.test(lineContent) ? 'string-ref' :
                        (usage.inAttribute ? 'unverified-reference' : 'reference');
                }

                // className scoping for calls: check receiver
                if (className && (matchType === 'call' || matchType === 'unverified-call')) {
                    if (!_receiverMatchesClass(usage, dispatchNames, instanceTypeMap, lineContent, searchTerm)) continue;
                }

                // className scoping for references: require class-associated receiver
                if (className && (matchType === 'reference' || matchType === 'string-ref' ||
                    matchType === 'unverified-reference')) {
                    // A bare name can bind an earlier class-body method.
                    // Other references need a receiver matching the target.
                    if (!usage.receiver && matchType !== 'unverified-reference') {
                        if (!classBodyReferenceTargets(index, testPath, entry.language, usage, targetDefs)) continue;
                        seenLines.add(lineKey);
                        matches.push({ line: usage.line, content: lineContent.trim(), matchType: 'reference' });
                        continue;
                    }
                    if (!usage.receiver && matchType === 'unverified-reference') {
                        seenLines.add(lineKey);
                        matches.push({
                            line: usage.line,
                            content: lineContent.trim(),
                            matchType,
                            evidenceTier: 'unverified',
                            reason: 'macro-generated-reference',
                        });
                        continue;
                    }
                    if (!dispatchNames.has(usage.receiver) &&
                        !(instanceTypeMap && dispatchNames.has(instanceTypeMap.get(usage.receiver)))) {
                        continue;
                    }
                }

                seenLines.add(lineKey);
                matches.push({
                    line: usage.line,
                    content: lineContent.trim(),
                    matchType,
                    ...(matchType === 'unverified-call' && {
                        evidenceTier: 'unverified',
                        reason: 'class-reference-without-source-ownership',
                    }),
                });
            }

            // File-path target: surface the linking import lines and usages
            // of each name imported from the target file (fix #246).
            if (linkedRecords) {
                for (const rec of linkedRecords) {
                    if (rec.line != null && !(testRanges && !lineInRanges(rec.line, testRanges))) {
                        const lineKey = `${rec.line}:import`;
                        if (!seenLines.has(lineKey)) {
                            seenLines.add(lineKey);
                            matches.push({
                                line: rec.line,
                                content: (index.getLineContent(testPath, rec.line) || '').trim(),
                                matchType: 'import'
                            });
                        }
                    }
                    for (const nm of rec.names || []) {
                        if (nm === searchTerm) continue; // basename scan covered it
                        const nmUsages = index._getCachedUsages(testPath, nm) || [];
                        for (const u of nmUsages) {
                            if (u.usageType === 'definition' || u.usageType === 'import') continue;
                            if (u.usageType === 'call') continue; // exact file-target evidence below
                            if (testRanges && !lineInRanges(u.line, testRanges)) continue;
                            const lineKey = `${u.line}:${u.usageType}:${nm}`;
                            if (seenLines.has(lineKey)) continue;
                            seenLines.add(lineKey);
                            const lc = index.getLineContent(testPath, u.line);
                            matches.push({
                                line: u.line,
                                content: lc.trim(),
                                matchType: u.usageType === 'call' ? 'call' : 'reference'
                            });
                        }
                    }
                }
            }

            // Exact-target caller evidence for callable declarations in a file
            // target. This covers same-package tests (notably Go) that do not
            // import the implementation file, without falling back to a
            // basename text heuristic.
            for (const site of provenFileSites) {
                if (options.callsOnly && site.referenceUse) continue;
                addCallableTestMatch(index, matches, site);
            }

            // Under a local same-name shadow the term in a test's title is
            // the file's OWN helper: titles link only where a match survived.
            if (!isFilePath && sourceFileLinked &&
                (!localShadow || matches.some(m => m.matchType !== 'import'))) {
                titled.add(entry.relativePath);
            }

            // Deduplicate: if a line already has a 'call' or 'import', don't also add 'test-case'
            let finalMatches = _deduplicateMatches(matches);

            // className scoping: only include imports if the file has class-scoped
            // call/reference/test-case matches. An import of the searchTerm alone
            // (e.g., `from app import B, save`) is not evidence of B.save() usage.
            if (className) {
                const hasClassScopedMatch = finalMatches.some(m => m.matchType !== 'import');
                if (!hasClassScopedMatch) {
                    finalMatches = [];
                }
            }

            const filtered = options.callsOnly
                ? finalMatches.filter(m => ['call', 'unverified-call', 'test-case'].includes(m.matchType))
                : finalMatches;
            if (filtered.length > 0) {
                results.push({
                    file: entry.relativePath,
                    matches: filtered
                });
            }
        } catch (e) {
            // Skip unreadable files
        }
    }

    // Callable test links use the caller engine's exact-target decisions,
    // including aliases and function values that do not spell the target's
    // name. The literal scan contributes imports/type/string references,
    // never an independent call identity. For a globally
    // unique callable name, also retain account-unverified sites under the
    // explicit `unverified-call` label: independent compiler/LSP evaluation
    // shows these contain real interface/trait dispatch that a test-discovery
    // command must not silently drop. Repeated names never receive that broad
    // supplement because it would leak sibling classes/files.
    if (!isFilePath && targetDefs.length > 0) {
        // A pinned definition's unverified sites were adjudicated against it
        // alone, like a globally unique name's (fix #430).
        for (const site of callerSites) {
            if (options.callsOnly && site.referenceUse) continue;
            const info = testInfoOf(site.file);
            if (!info) continue;
            if (info.testRanges && !lineInRanges(site.line, info.testRanges)) continue;
            // Every site here was adjudicated against the exact target
            // definition by the caller engine (fix #402), so neither the file
            // layout nor the call shape is a second identity test: a test
            // reaches the target through a fixture-injected or inherited
            // receiver without importing the defining file, and a
            // receiver-less call reaches a method through implicit `this`, a
            // static import, a destructured member or a macro-generated test
            // body, exactly when the engine says so and in the tier it says.
            // Unverified sites stay visibly tiered; they are not promoted.
            if (excludeArr.length > 0 &&
                !index.matchesFilters(info.entry.relativePath, { exclude: excludeArr })) continue;
            if (site._testEvidenceTier !== 'confirmed') {
                // An unverified bare call in a test file that defines the
                // name itself most likely binds that local definition.
                const localSameName = (info.entry.symbols || []).some(s => s.name === searchTerm);
                const importsTargetName = (info.entry.importBindings || []).some(b => b.name === searchTerm);
                const explicitlyScopedToLocal = !!options.file && targetDefs.some(d => d.file === site.file);
                if (localSameName && !importsTargetName && !explicitlyScopedToLocal &&
                    !site.receiver && !site.isMethod) continue;
            }

            let fileResult = results.find(r => r.file === info.entry.relativePath);
            if (!fileResult) {
                fileResult = { file: info.entry.relativePath, matches: [] };
                results.push(fileResult);
            }
            addCallableTestMatch(index, fileResult.matches, site);
        }

        // Accessor targets (fix #398F): a property is consumed by reads and
        // writes, never call syntax, so the caller supplement above sees
        // none of `result.stdout`. Test-file accessor references whose
        // receiver identity the accessor engine proves are test links; the
        // unverified ones join only for a globally unique name, as above.
        const accessorDefs = targetDefs.filter(isAccessorDefinition);
        // A nested type's annotations and qualifiers are type references,
        // not instance-member accesses of its containing class. Reuse the
        // same language lookup as impact instead of requiring a receiver.
        const nestedTypeDefs = targetDefs.filter(def => def.enclosingType &&
            ['class', 'struct', 'interface', 'type', 'enum', 'trait', 'record', 'union'].includes(def.type));
        if (accessorDefs.length > 0 || nestedTypeDefs.length > 0) {
            // Reference-only tests have no call site to add their file to
            // testFiles above. Let the reference engines find their sites
            // first, then ask the same model which lines a test executes.
            // The index-only gate spares files that cannot hold test code;
            // filenames alone never remove a candidate.
            const referencePaths = new Set([...index.files.keys()].filter(filePath =>
                testInfoByPath.get(filePath) || model.mayHoldTests(filePath)));
            const globallyUnique = index.find(searchTerm, { exact: true }).length === 1;
            for (const def of [...accessorDefs, ...nestedTypeDefs]) {
                const types = nestedTypeDefs.includes(def)
                    ? require('./analysis').findTypeReferences(index, searchTerm, def, { files: referencePaths }) : null;
                const typeSite = site => ({ ...site, absoluteFile: path.join(index.root, site.file) });
                const refs = types ? {
                    confirmed: types.byFile.flatMap(group => group.sites).map(typeSite),
                    unverified: types.unverifiedSites.map(typeSite),
                } : findAccessorReferences(index, searchTerm, def, { files: referencePaths });
                if (!refs) continue;
                const rows = [
                    ...refs.confirmed.map(r => ({ ...r, tierName: 'confirmed' })),
                    ...(globallyUnique || types && options.definition
                        ? refs.unverified.map(r => ({ ...r, tierName: 'unverified' })) : []),
                ];
                for (const ref of rows) {
                    const info = testInfoOf(ref.absoluteFile);
                    if (!info) continue;
                    if (info.testRanges && !lineInRanges(ref.line, info.testRanges)) continue;
                    if (excludeArr.length > 0 &&
                        !index.matchesFilters(info.entry.relativePath, { exclude: excludeArr })) continue;
                    let fileResult = results.find(r => r.file === info.entry.relativePath);
                    if (!fileResult) {
                        fileResult = { file: info.entry.relativePath, matches: [] };
                        results.push(fileResult);
                    }
                    const matchType = ref.tierName === 'confirmed' ? 'reference' : 'unverified-reference';
                    if (fileResult.matches.some(m => m.line === ref.line &&
                        ['reference', 'unverified-reference', 'call', 'unverified-call'].includes(m.matchType))) continue;
                    fileResult.matches = fileResult.matches.filter(m =>
                        !(m.line === ref.line && m.matchType === 'test-case'));
                    fileResult.matches.push({
                        line: ref.line,
                        content: ref.expression,
                        matchType,
                        evidenceTier: ref.tierName,
                        ...(ref.resolution && { resolution: ref.resolution }),
                        ...(ref.reason && { reason: ref.reason }),
                    });
                }
            }
        }

        for (const fileResult of results) {
            fileResult.matches.sort((a, b) => (a.line || 0) - (b.line || 0) ||
                codeUnitCompare(a.matchType || '', b.matchType || ''));
            if (options.callsOnly) {
                fileResult.matches = fileResult.matches.filter(m =>
                    ['call', 'test-case', 'unverified-call'].includes(m.matchType));
            }
        }
        results.sort((a, b) => codeUnitCompare(a.file || '', b.file || ''));
    }

    // The tests that hold the matches (core/test-units.js): one row per
    // test, then what the file is to its runner and how to run it. An
    // unverified row links no test (fix #507): it names the test that holds
    // it and is never counted or given a command; a file whose only rows
    // are unverified has no role, count or command.
    const absolute = new Map(testFiles.map(info => [info.entry.relativePath, info.path]));
    const linesByFile = new Map();
    for (const fileResult of results) {
        const testPath = absolute.get(fileResult.file);
        if (!testPath) continue;
        addTestCaseRows(model, index, testPath, isFilePath ? null : searchTerm, fileResult.matches, {
            counts: match => match.matchType !== 'import' && !isUnverifiedTestRow(match),
            titles: !options.callsOnly && titled.has(fileResult.file),
            titleNeedsMatch: !!className,
        });
        for (const match of fileResult.matches) {
            if (!isUnverifiedTestRow(match)) continue;
            const unit = model.unitAt(testPath, match);
            if (unit && unit.kind === 'test') match.test = unitLabel(unit);
        }
        if (fileResult.matches.length > 0 && fileResult.matches.every(isUnverifiedTestRow)) continue;
        linesByFile.set(testPath, fileResult.matches.filter(match =>
            match.matchType !== 'import' && !isUnverifiedTestRow(match)));
    }
    // A test a class inherits runs where the class is: the file of a class
    // that inherits a linked test is a result of its own, with the test.
    const byFile = new Map(results.map(fileResult => [fileResult.file, fileResult]));
    for (const [testPath, linked] of linkFiles(model, index, linesByFile)) {
        const relativePath = index.files.get(testPath).relativePath;
        let fileResult = byFile.get(relativePath);
        if (!fileResult) {
            fileResult = { file: relativePath, matches: [] };
            byFile.set(relativePath, fileResult);
            results.push(fileResult);
        }
        for (const unit of linked.units) {
            if (!unit.inheritedFrom) continue;
            fileResult.matches.push({
                line: unit.line,
                content: (index.getLineContent(testPath, unit.line) || '').trim(),
                matchType: 'inherited-test',
                name: unit.name,
                from: unit.inheritedFrom,
            });
        }
        fileResult.matches.sort((a, b) => (a.line || 0) - (b.line || 0) ||
            codeUnitCompare(a.matchType || '', b.matchType || '') || codeUnitCompare(a.name || '', b.name || ''));
        fileResult.role = linked.role;
        if (linked.runner) fileResult.runner = linked.runner;
        fileResult.tests = linked.tests;
        if (linked.moreTests) fileResult.moreTests = true;
        if (linked.conditionalTests) fileResult.conditionalTests = linked.conditionalTests;
        if (linked.units.length > 0) fileResult.units = linked.units;
        if (linked.run) fileResult.run = linked.run;
        else if (linked.runWithheld) fileResult.runWithheld = linked.runWithheld;
    }
    results.sort((a, b) => codeUnitCompare(a.file || '', b.file || ''));

    if (options.integrationCandidates && !options.callsOnly) {
        const files = isFilePath ? [index.resolveFilePathForQuery(nameOrFile)] : targetDefs.map(def => def.file);
        const candidates = require('./integration-candidates').integrationCandidates(index, model, files, 1, options.exclude);
        if (candidates.length) Object.defineProperty(results, 'integrationCandidates', { value: candidates });
    }
    return results;
    } finally { index._endOp(); }
}

/**
 * Build a map of instance variable names → class names from call objects and AST usages.
 * Language-generic: uses receiverType from getCachedCalls() (already inferred
 * by _buildTypedLocalTypeMap for Go/Java/Rust and binding analysis for JS/TS/Python),
 * plus AST usages of targetClassName for assignment patterns not captured by calls
 * (e.g., Rust `let svc = B;` inside macro bodies).
 *
 * Three sources:
/**
 * Build a set of absolute file paths that import (directly or transitively via
 * re-exports) from the source files where the symbol is defined.
 * Uses the index's resolved importGraph/exportGraph for path-precise matching.
 */
function _buildSourceFileImporters(index, defs) {
    const symbolName = defs[0]?.name;
    const sourceAbsPaths = new Set();
    for (const d of defs) {
        for (const [absPath, fe] of index.files) {
            if (fe.relativePath === d.relativePath) {
                sourceAbsPaths.add(absPath);
                break;
            }
        }
    }

    // Go imports own packages, not individual files. The resolver represents
    // a package import with one deterministic file (for example active_help.go),
    // so starting the reverse walk from only command.go loses real importers
    // of other declarations in that same package. Expand only languages whose
    // declared package scope is the directory; JS/TS/Python files in one
    // directory remain distinct modules, and Java imports remain class-exact.
    for (const srcPath of [...sourceAbsPaths]) {
        const srcEntry = index.files.get(srcPath);
        if (langTraits(srcEntry?.language)?.packageScope !== 'directory') continue;
        const srcDir = path.dirname(srcPath);
        for (const [candidatePath, candidateEntry] of index.files) {
            if (candidateEntry.language === srcEntry.language &&
                path.dirname(candidatePath) === srcDir &&
                !isTestFile(candidateEntry.relativePath, candidateEntry.language)) {
                sourceAbsPaths.add(candidatePath);
            }
        }
    }

    // BFS through the export graph: walk from source files outward through
    // re-export chains. At each hop, verify the intermediate file actually
    // exports the target symbol (prevents overmatching barrels that import
    // the source file for a different symbol).
    const importers = new Set();
    const queue = [...sourceAbsPaths];
    const visited = new Set(sourceAbsPaths);

    while (queue.length > 0) {
        const current = queue.shift();
        const directImporters = index.exportGraph?.get(current) || new Set();
        for (const imp of directImporters) {
            importers.add(imp);
            // Check if this importer re-exports the symbol (barrel pattern).
            // If so, add it to the queue so its importers are also discovered.
            if (!visited.has(imp)) {
                const fe = index.files.get(imp);
                const currentEntry = index.files.get(current);
                // C/C++ #include is textual inclusion, not a module import.
                // Names flow through every transitive include edge regardless
                // of extension (`common.h` may intentionally include a .c
                // implementation), so no re-export declaration is required.
                const cFamilyIncludeChain =
                    ['c', 'cpp'].includes(currentEntry?.language) &&
                    ['c', 'cpp'].includes(fe?.language);
                if (fe && (cFamilyIncludeChain ||
                    _fileReExportsSymbol(index, fe, symbolName, current))) {
                    visited.add(imp);
                    queue.push(imp);
                }
            }
        }
    }

    // Language-aware test file discovery: add test files matched by naming
    // convention or same-package membership, which don't use import statements.
    // Go: same directory (package-scoped), Java: *Test.java convention,
    // Rust: inline #[cfg(test)] in the source file itself.
    for (const srcPath of sourceAbsPaths) {
        const srcEntry = index.files.get(srcPath);
        if (!srcEntry) continue;
        const traits = langTraits(srcEntry.language);
        if (!traits?.testFileCandidates) continue;

        const srcBase = path.basename(srcPath, path.extname(srcPath));
        const srcExt = path.extname(srcPath);
        const srcDir = path.dirname(srcPath);
        const candidates = traits.testFileCandidates(srcBase, srcExt);

        // Build set of directories to check for convention-based test files:
        // same directory + configured testDirs (e.g., __tests__, tests/)
        // + Java src/main→src/test mirror convention
        const candidateDirs = new Set([srcDir]);
        for (const td of (traits.testDirs || [])) {
            candidateDirs.add(path.join(srcDir, td));
        }
        // Java convention: src/main/java/com/pkg → src/test/java/com/pkg
        let javaTestPackageDir = null;
        if (srcDir.includes(path.sep + 'main' + path.sep)) {
            javaTestPackageDir = srcDir.replace(path.sep + 'main' + path.sep, path.sep + 'test' + path.sep);
            candidateDirs.add(javaTestPackageDir);
        }

        // Cargo integration tests may be nested (`tests/testsuite/foo.rs`).
        // Derive the crate root from its conventional src/ segment; a
        // workspace can contain many independent crate-local test trees.
        const rustSrcMarker = path.sep + 'src' + path.sep;
        const rustSrcAt = srcEntry.language === 'rust' ? srcPath.lastIndexOf(rustSrcMarker) : -1;
        const rustIntegrationRoot = rustSrcAt >= 0
            ? path.join(srcPath.slice(0, rustSrcAt), 'tests')
            : null;

        for (const [absPath, fe] of index.files) {
            if (importers.has(absPath)) continue; // already included
            if (!isTestFile(fe.relativePath, fe.language) &&
                !(fe.language === 'rust' && fe.symbols?.some(s => s.modifiers?.includes('test')))) {
                continue; // not a test file
            }

            const testDir = path.dirname(absPath);

            // Check naming convention match — must be in same dir or a test subdir
            if (candidateDirs.has(testDir)) {
                const testBaseName = path.basename(absPath);
                if (candidates.some(c => testBaseName === c)) {
                    importers.add(absPath);
                    continue;
                }
            }

            // Go: same-directory tests (package-scoped, no imports needed)
            if (traits.packageScope === 'directory' && testDir === srcDir) {
                importers.add(absPath);
                continue;
            }

            // Java: same-package tests need no import statement either. The
            // source and test packages can be physical mirrors under
            // src/main and src/test, and ANY test class in that package may
            // exercise the target (not only TargetNameTest.java).
            if (srcEntry.language === 'java' &&
                (testDir === srcDir || testDir === javaTestPackageDir)) {
                importers.add(absPath);
                continue;
            }

            // Rust: Cargo integration tests live anywhere below
            // <crate-root>/tests/ and import via the crate's PACKAGE name,
            // which the import resolver does not map to project files.
            if (srcEntry.language === 'rust' &&
                rustIntegrationRoot &&
                (absPath === rustIntegrationRoot || absPath.startsWith(rustIntegrationRoot + path.sep))) {
                importers.add(absPath);
                continue;
            }

            // Rust: inline tests in the source file itself
            if (srcPath === absPath) {
                importers.add(absPath);
            }
        }
    }

    return importers;
}

/** Does an import binding of `name` in this file reach a target
 * definition's file under that name (fix #400)? The caller engine's
 * name-level export chase. */
function _importBindingReachesTargets(index, fileEntry, name, targetDefs) {
    if (!targetDefs || targetDefs.length === 0) return false;
    const targetFiles = new Set(targetDefs.map(d => d.file).filter(Boolean));
    const { _nameBindingReaches } = require('./callers');
    for (const binding of fileEntry.importBindings || []) {
        if ((binding.alias || binding.name) !== name || binding.module == null) continue;
        const rel = fileEntry.moduleResolved?.[binding.module];
        if (!rel) continue;
        const abs = path.isAbsolute(rel) ? rel : path.join(index.root, rel);
        if (_nameBindingReaches(index, abs, binding.name, targetFiles, 8, { exactName: true }) === 'yes') return true;
    }
    return false;
}

/**
 * Check if a file re-exports a symbol from a source file.
 * Handles: named re-exports, `module.exports = require(...)` blanket re-exports,
 * `export * from ...`, and files that both import from source and export the symbol.
 */
function _fileReExportsSymbol(index, fileEntry, symbolName, sourceAbsPath) {
    // Python module imports become module attributes. Package __init__.py
    // commonly exposes its public API through `from .core import Context as
    // Context`, which has no separate export statement in the AST.
    if (fileEntry.language === 'python' && symbolName) {
        for (const binding of (fileEntry.importBindings || [])) {
            if (binding.name !== symbolName && binding.alias !== symbolName) continue;
            const rel = fileEntry.moduleResolved?.[binding.module];
            if (rel && path.join(index.root, rel) === sourceAbsPath) return true;
        }
    }

    const exportNames = fileEntry.exports || [];
    const details = fileEntry.exportDetails || [];
    if (exportNames.length === 0 && details.length === 0) return false;
    // Check if any export matches the symbol name. fileEntry.exports is the
    // persisted string-name list; exportDetails carries source/type metadata.
    if (symbolName && (exportNames.includes(symbolName) ||
        details.some(exp => exp.name === symbolName || exp.alias === symbolName))) return true;
    // Blanket re-exports: module.exports = require(...), export * from ...
    // These have undefined or generic names but re-export everything from the imported module
    const hasBlanketExport = details.some(exp =>
        !exp.name || exp.type === 'module.exports' || exp.type === 're-export' || exp.type === 'export-all'
    );
    if (hasBlanketExport) return true;
    // `export * from './m'` re-exports every name of the module it names
    // (fix #400): it carries the symbol on when that module is the file the
    // chain came from.
    return details.some(exp => exp.type === 're-export-all' && exp.source &&
        fileEntry.moduleResolved?.[exp.source] &&
        path.join(index.root, fileEntry.moduleResolved[exp.source]) === sourceAbsPath);
}

/**
 * Build a map of instance variable names → class names from call objects and AST usages.
 * Language-generic: uses receiverType from getCachedCalls() (already inferred
 * by _buildTypedLocalTypeMap for Go/Java/Rust and binding analysis for JS/TS/Python),
 * plus AST usages of targetClassName for assignment patterns not captured by calls
 * (e.g., Rust `let svc = B;` inside macro bodies).
 *
 * Three sources:
 * 1. receiverType on method calls: `svc.Save()` with receiverType=B → svc maps to B
 * 2. Constructor calls: `new B()`, `B()`, `&B{}` assigned to a variable
 * 3. AST usages of className on assignment lines: `let svc = B;` or `svc = B{}`
 */
function _buildInstanceTypeMap(index, filePath, content, targetClassName) {
    const typeMap = new Map(); // varName → className

    const calls = getCachedCalls(index, filePath);
    if (calls) {
        for (const call of calls) {
            // Source 1: receiverType from method calls (works across all languages)
            // e.g., svc.Save() where receiverType='B' → svc maps to 'B'
            if (call.isMethod && call.receiver && call.receiverType === targetClassName) {
                typeMap.set(call.receiver, targetClassName);
            }

            // Source 2: Constructor/factory calls assigned to a variable
            // e.g., `const svc = new B()` (JS), `svc = B()` (Python), `svc := &B{}` (Go)
            if (call.name === targetClassName && !call.isMethod) {
                const lineContent = index.getLineContent(filePath, call.line);
                const assignMatch = lineContent.match(/(?:const|let|var|)\s*(\w+)\s*:?=\s/);
                if (assignMatch) {
                    typeMap.set(assignMatch[1], targetClassName);
                }
            }

            // Source 3: Factory methods — ClassName.create(), ClassName.build(), etc.
            if (call.isMethod && call.receiver === targetClassName) {
                const lineContent = index.getLineContent(filePath, call.line);
                const assignMatch = lineContent.match(/(?:const|let|var|)\s*(\w+)\s*:?=\s/);
                if (assignMatch) {
                    typeMap.set(assignMatch[1], targetClassName);
                }
            }
        }
    }

    // Source 4: AST usages of targetClassName on assignment lines.
    // Catches patterns not visible to getCachedCalls (e.g., Rust macro bodies
    // where `let svc = B;` is inside a token_tree, or Go `svc := B{}`).
    const classUsages = index._getCachedUsages(filePath, targetClassName);
    if (classUsages) {
        for (const u of classUsages) {
            if (u.usageType === 'import' || u.usageType === 'definition') continue;
            const lineContent = index.getLineContent(filePath, u.line);
            // Match: `let/const/var varName = ClassName` or `varName := ClassName`
            const assignMatch = lineContent.match(/(?:const|let|var|)\s*(\w+)\s*:?=\s/);
            if (assignMatch && assignMatch[1] !== targetClassName) {
                typeMap.set(assignMatch[1], targetClassName);
            }
        }
    }

    return typeMap;
}

/** A bare name bound by one preceding declaration in a Python class body. */
function classBodyReferenceTargets(index, file, language, usage, targets) {
    if (!langTraits(language)?.assignmentDeclaresLocal || !targets.length) return false;
    const tree = index._getParsedTree(file, index._readFile(file), language);
    if (!tree) return false;
    const node = tree.rootNode.namedDescendantForPosition({ row: usage.line - 1, column: usage.column });
    const owner = require('./value-references').pythonClassBodyOf(node);
    if (!owner) return false;
    const { pythonBindingSites, pythonClassBodyOrder } = require('../languages/lexical-scope');
    const bindings = pythonBindingSites(owner, node.text);
    if (bindings.length !== 1 || pythonClassBodyOrder(owner, node, node.text) !== 'class') return false;
    const binding = bindings[0];
    return targets.some(def => def.file === file && def.name === node.text &&
        def.startLine >= owner.startPosition.row + 1 && def.endLine <= owner.endPosition.row + 1 &&
        binding.startPosition.row + 1 === (def.nameLine || def.startLine));
}

/**
 * Check if a usage's receiver matches the target className.
 * Uses direct receiver check and instance type map for indirect bindings.
 * @param {object} usage - AST usage with optional receiver field
 * @param {string} className - Target class name
 * @param {Map} instanceTypeMap - varName → className map
 * @param {string} [lineContent] - Line content for fallback checks
 */
function _receiverMatchesClass(usage, dispatchNames, instanceTypeMap, lineContent, searchTerm) {
    // Direct receiver: ClassName.method() or ClassName.staticMethod().
    // dispatchNames is the target class plus its non-overriding descendants
    // (fix #246) — an instance of such a subclass runs the target's method.
    if (usage.receiver && dispatchNames.has(usage.receiver)) return true;
    // Instance variable: check if receiver is bound to a dispatching class
    if (usage.receiver && instanceTypeMap && dispatchNames.has(instanceTypeMap.get(usage.receiver))) return true;
    // Receiver is some other known identifier — doesn't match
    if (usage.receiver) return false;
    // No receiver: bare function call. Only match if a dispatching class is
    // the direct receiver expression — e.g., `new B().save()`, `B().save()`,
    // `B{}.save()`. Reject cases like `svc = B(); save()` where the class
    // name is elsewhere on the line.
    if (lineContent && searchTerm) {
        for (const className of dispatchNames) {
            // Check for chained call: ClassName followed by constructor/call then .methodName(
            const pat = new RegExp(
                '\\b' + escapeRegExp(className) + '\\s*(?:(?:\\([^)]*\\)|\\{[^}]*\\})\\s*\\.\\s*' +
                escapeRegExp(searchTerm) + '\\s*\\(|' +
                'new\\s+' + escapeRegExp(className) + '\\s*\\([^)]*\\)\\s*\\.\\s*' +
                escapeRegExp(searchTerm) + '\\s*\\()'
            );
            if (pat.test(lineContent)) return true;
        }
    }
    return false;
}

/**
 * Deduplicate matches: prefer more specific matchTypes on the same line.
 * Priority: test-case > call > import > string-ref > reference
 */
function _deduplicateMatches(matches) {
    const byLine = new Map();
    const priority = { 'test-case': 5, 'call': 4, 'import': 3, 'string-ref': 2, 'reference': 1 };
    for (const m of matches) {
        const key = testSiteKey(m);
        const existing = byLine.get(key);
        if (!existing || (priority[m.matchType] || 0) > (priority[existing.matchType] || 0)) {
            byLine.set(key, m);
        }
    }
    return [...byLine.values()].sort((a, b) => a.line - b.line);
}

module.exports = { find, _applyFindFilters, usages, search, structuralSearch, unsupportedSearchMatches, example, typedef, tests, isUnverifiedTestRow, linkedTestFiles };
