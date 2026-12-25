/**
 * core/project.js - Project symbol table and cross-file analysis
 *
 * Builds an in-memory index of all symbols in a project for fast queries.
 * Includes dependency weighting and disambiguation support.
 */

const fs = require('fs');
const { fileStamp } = require('./source-memo');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { paramDefault } = require('./registry');
const { UcnError, ParserLoadError } = require('./errors');
const { expandGlob, findProjectRoot, detectProjectPattern, isTestFile, parseGitignore, gitTrackedPaths, gitListing, compareNames, classifyUnsupportedSourceFile, projectDiscoveryOptions, readProjectFile } = require('./discovery');
const { cleanHtmlScriptTags } = require('./parser');
const { detectLanguage, getParser, getLanguageAdapter, safeParse, langTraits, PARSE_OPTIONS } = require('../languages');
const { validateFileIR } = require('./ir');
const { createFileEntryFromIR, populateFileEntryFromIR } = require('./index-ir');
const { getTokenTypeAtPosition } = require('../languages/utils');
const { escapeRegExp, isCallableMember, codeUnitCompare, literalNameRegex, calleeNames } = require('./shared');
const { containsCall } = require('./callable-scope');
const stacktrace = require('./stacktrace');
const indexCache = require('./cache');
// Loaded on first use (fix #375): most commands never reach dead-code
// analysis, and loading it (with entry-point detection) was a fixed cost of
// every CLI command.
const deadcodeModule = () => require('./deadcode');
const verifyModule = require('./verify');
const callersModule = require('./callers');
const tracingModule = require('./tracing');
const searchModule = require('./search');
const analysisModule = require('./analysis');
const graphModule = require('./graph');
const graphBuildModule = require('./graph-build');
const reportingModule = require('./reporting');

// Modules read lazily (load cycles), each resolved once: a require() per
// call in hot paths was measurable (fix #436).
let lazyClassIdentityModuleCache = null;
const lazyClassIdentityModule = () => lazyClassIdentityModuleCache || (lazyClassIdentityModuleCache = require('./class-identity'));

// Lazy-initialized per-language keyword sets (populated on first isKeyword call)
let LANGUAGE_KEYWORDS = null;

// Query-time ASTs are immutable for the lifetime of an indexed file. Keep a
// small cross-operation LRU so a sequence of agent queries does not reparse the
// same large headers/modules for every conservation-account classification.
// The source-byte budget is deliberately conservative because tree-sitter's
// native tree is larger than its source (~40x). Evictions explicitly release
// native memory instead of waiting for N-API finalizers. The bound is the
// source bytes (fix #436): a 128-tree cap evicted in scan order whenever one
// query read more files than that (clap `Command`: 164), so every later read
// of the same files re-parsed them, and freed trees left the heap larger.
const PARSED_TREE_CACHE_MAX_ENTRIES = 2048;
const PARSED_TREE_CACHE_MAX_SOURCE_BYTES = 8 * 1024 * 1024;
// The most recent tree alone stays up to the former budget, so one large
// file (an amalgamation) is still read once across operations.
const PARSED_TREE_CACHE_MAX_SINGLE_SOURCE_BYTES = 32 * 1024 * 1024;
// Automatic build parallelism (fix #375): source bytes to (re)parse before a
// build uses workers, and per worker. A worker's fixed cost (thread start
// and its own JIT warm-up of the parsers) is about the CPU of parsing 300KB
// on a warm thread (fix #388: at 128KB per worker from 256KB, start-up cost
// more CPU than the parsing it moved off the main thread).
const PARALLEL_MIN_WORK_BYTES = 2 * 1024 * 1024;
const PARALLEL_BYTES_PER_WORKER = 1024 * 1024;
// fileEntry.symbols array -> { length, byName } (see _symbolsNamedAt).
const symbolsByNameAndLine = new WeakMap();

/**
 * ProjectIndex - Manages symbol table for a project
 */
// The callables of a file spanning each line, in symbol order, for a file
// whose enclosing-function lookups miss often within one operation (fix
// #435: a C# type query looked every record of a file up against every
// symbol of the file). Fewer lookups scan the symbols as before.
const ENCLOSING_LINE_INDEX = new WeakMap(); // per-operation line cache -> { misses, lines }
const ENCLOSING_INDEX_AFTER = 16;
function enclosingCandidates(byLine, fileEntry, lineNum) {
    let state = ENCLOSING_LINE_INDEX.get(byLine);
    if (!state) ENCLOSING_LINE_INDEX.set(byLine, state = { misses: 0, lines: null, symbols: null });
    if (!state.lines || state.symbols !== fileEntry.symbols) {
        if (++state.misses <= ENCLOSING_INDEX_AFTER) return fileEntry.symbols;
        const lines = new Map();
        for (const symbol of fileEntry.symbols) {
            if (!isCallableMember(symbol) || !Number.isInteger(symbol.startLine) || !Number.isInteger(symbol.endLine)) continue;
            for (let line = symbol.startLine; line <= symbol.endLine; line++) {
                let list = lines.get(line);
                if (!list) lines.set(line, list = []);
                list.push(symbol);
            }
        }
        state.lines = lines;
        state.symbols = fileEntry.symbols;
    }
    return state.lines.get(lineNum) || [];
}

const stringList = value => Array.isArray(value) && value.every(item => typeof item === 'string');
const patterns = value => typeof value === 'string' || stringList(value);
const nonnegativeLimit = value => Number.isSafeInteger(value) && value >= 0;
const CONFIG_CHECKS = {
    exclude: patterns,
    outsideProject: patterns,
    aliases: value => value && typeof value === 'object' && !Array.isArray(value) &&
        Object.values(value).every(target => typeof target === 'string'),
    includePaths: stringList,
    maxFiles: value => nonnegativeLimit(value) && value > 0,
    maxDepth: nonnegativeLimit,
    maxFileSize: nonnegativeLimit,
    textScanBudgetBytes: nonnegativeLimit,
};

function readProjectConfig(root) {
    try {
        const config = JSON.parse(readProjectFile(root, path.join(root, '.ucn.json')));
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            return { config: {}, error: '.ucn.json must contain a JSON object.' };
        }
        // A null setting is an unset one.
        for (const key of Object.keys(CONFIG_CHECKS)) {
            if (config[key] === null) delete config[key];
        }
        // Keep valid settings (particularly outsideProject) if another key
        // cannot be used. Do not feed malformed paths to the import graph.
        const invalid = Object.keys(CONFIG_CHECKS).filter(key => Object.hasOwn(config, key) && !CONFIG_CHECKS[key](config[key]));
        if (!invalid.length) return { config };
        for (const key of invalid) delete config[key];
        return { config, error: `.ucn.json has invalid settings: ${invalid.join(', ')}` };
    } catch (e) {
        if (e.code === 'ENOENT') return { config: {} };
        return { config: {}, error: `.ucn.json could not be parsed: ${e.message}` };
    }
}

class ProjectIndex {
    /**
     * Create a new ProjectIndex
     * @param {string} rootDir - Project root directory
     */
    constructor(rootDir, options = {}) {
        // `exactRoot`: the directory IS the project root. A tree exported
        // from the git index has no `.git` to stop the walk toward a marker,
        // and must not adopt a directory above itself.
        this.root = options.exactRoot ? path.resolve(rootDir) : findProjectRoot(rootDir);
        this.files = new Map();           // path -> FileEntry
        this.symbols = new Map();         // name -> SymbolEntry[]
        this.importGraph = new Map();     // file -> [imported files]
        this.exportGraph = new Map();     // file -> [files that import it]
        this.extendsGraph = new Map();    // className -> [parentName, ...] (array of parents)
        this.extendedByGraph = new Map(); // parentName -> [childInfo]
        this.config = this.loadConfig();
        this.buildTime = null;
        // Build telemetry is intentionally transient (never cached). Release
        // performance gates use it to prove the requested worker shape was
        // actually exercised instead of inferring parallelism from host CPUs.
        this.lastBuildWorkerCount = 1;
        this.lastBuildParallelEligible = false;
        this.lastBuildRequestedWorkers = null;
        this.lastBuildWorkerLimit = null;
        // Parse workers the last build kept for Rust macro expansion (0: the
        // expansion ran in place or had nothing to expand).
        this.lastBuildExpansionWorkers = 0;
        this.callsCache = new Map();     // filePath -> { mtime, hash, calls, content }
        this.callsCacheDirty = false;    // set by getCachedCalls when entries are added or mutated
        this.computedDispatchDirty = false; // persisted project-wide AST blind-spot inventory
        this.macroExpansionDirty = false;  // persisted C/C++ macro-expansion records (core/macro-expansion.js)
        this._macroExpansionPersisted = null;
        this.failedFiles = new Set();    // files that failed to index (e.g. large minified bundles)
        this._failedFileStats = new Map(); // failed file -> { size, mtimeMs } AT the failure (see _noteFailedFile)
        this.unsupportedFiles = [];      // common source files skipped by the parser registry
        this.discoveryIssues = [];       // explicit reasons the index may be partial
        this._opContentCache = null;     // per-operation file content cache (Map<filePath, string>)
        this._opUsagesCache = null;      // per-operation findUsagesInCode cache (Map<"file:name", usages[]>)
        this._opTreeCache = null;        // per-operation parsed-tree cache (Map<filePath, tree|null>, bounded FIFO)
        this._opTransientTrees = null;   // evicted/errored trees kept alive until the active operation ends
        this._opLinesCache = null;       // per-operation split-lines cache (Map<filePath, string[]>, bounded FIFO)
        this._opInnerSymbolRangesCache = null; // per-operation sorted class-method ranges by file
        this._opFlowTypeOriginCache = null; // per-operation annotation type identity results
        this._opCppTypeCategoryCache = null; // per-operation normalized C++ parameter categories
        this._opDerefPairs = null;      // per-operation Rust Deref identity pairs
        this._opAliasPairs = null;      // per-operation language type-alias identity pairs
        this._parsedTreeCache = new Map(); // cross-operation LRU: `${language}\0${filePath}` -> immutable tree entry
        this._parsedTreeKeys = new Map(); // filePath -> its keys in _parsedTreeCache
        this._parsedTreeCacheSourceBytes = 0;
        // Cross-operation, content-hash-keyed usage classifications. Account
        // queries often ask several projections for the same hot symbol; the
        // AST answer is immutable until the file hash changes. Bounded by
        // both entries and approximate payload size to avoid turning a warm
        // MCP process into an unbounded repository mirror.
        this._usageResultCache = new Map();
        this._usageResultCacheWeight = 0;
        this.usageCacheDirty = false;
        // HOT rankings already computed for this index state, by request
        // (core/hot-summary.js); stored beside the index when dirty.
        this._hotSummaries = null;
        this._hotSummarySavedGeneration = null;
        this.hotSummaryDirty = false;
        // Exact text-ground sets are likewise immutable for one built index.
        // The cache is cleared at every build and bounded in account.js.
        this._groundSetCache = new Map();
        this._sourceUniverse = null; // non-indexed source classification (core/source-universe.js)
        this._groundSetCacheLines = 0;
        // Bounded cross-operation memo for immutable name-level export
        // ownership. Agent workflows ask show/impact/tests about related
        // symbols in sequence; retaining these tri-state barrel verdicts
        // avoids repeating the same bounded graph walks after every command.
        this._nameBindingReachCache = new Map();
        // Query-derived return flow depends on cross-file annotations and is
        // deliberately never persisted. It is safe across commands only
        // until the next build, which resets it below.
        this._returnTypeFlowCache = new Map();
        this._classIdentity = null;      // class-definition identity memo, reset at every build/load
        this._macroExpansion = null;     // C/C++ macro-expansion memo (core/macro-expansion.js), reset with _classIdentity
        this._macroSpellable = null; // fix #385: paste-spellability memo over the same symbols
        this._rustMacroState = null;     // Rust macro_rules! expansion state (core/rust-macro-expansion.js)
        this._cppScope = null;           // C++ qualified-name memo (core/cpp-scope.js)
        this._contractIndex = null;      // contract-membership index memo (core/contract-membership.js)
        this._implicitConversionOwners = null;
        this._constructionAliases = null;
        this._typeDenotation = null;     // type-name denotation memo (core/type-denotation.js), reset with _classIdentity
        this._languageFeatureMemo = null; // fix #380 protocol-type feature memo
        this._rustScopeMemo = null; // fix #368: Rust glob/bound resolution memo, index-lifetime
        require('./imports').resetRustResolveMemo(); // fix #372: the tree may have changed
        this.calleeIndex = null;         // name -> Set<filePath> — inverted call index (built lazily)
    }

    /**
     * The language a file is parsed in: the indexed language when the file is
     * indexed (a `.h` header's grammar is decided at build time from the
     * compilation database and the project's translation units), else the
     * detection the build would make. A relative path is project-relative,
     * never relative to the process directory (fix #436).
     */
    languageOf(filePath) {
        if (!filePath) return null;
        const absolute = path.isAbsolute(filePath) ? filePath : path.join(this.root, filePath);
        return this.files.get(absolute)?.language || detectLanguage(absolute, this.root);
    }

    /**
     * Read file content with per-operation caching.
     * When an operation cache is active (_opContentCache is set), reads are
     * cached for the duration of the operation to avoid redundant disk I/O.
     */
    _readFile(filePath) {
        if (this._opContentCache) {
            const cached = this._opContentCache.get(filePath);
            if (cached !== undefined) return cached;
            const content = fs.readFileSync(filePath, 'utf-8');
            this._opContentCache.set(filePath, content);
            return content;
        }
        return fs.readFileSync(filePath, 'utf-8');
    }

    /** Start a per-operation content cache scope (supports nesting) */
    _beginOp() {
        if (!this._opContentCache) {
            this._opContentCache = new Map();
            this._opUsagesCache = new Map();
            this._opCallsCountCache = new Map();
            this._opUsageTotalsCache = new Map();
            this._opEnclosingFnCache = new Map();
            this._opTreeCache = new Map();
            this._opTransientTrees = new Set();
            this._opLinesCache = new Map();
            // Query-time semantic derivations that depend only on one file's
            // immutable call records. Reachability may ask findCallees() for
            // thousands of symbols in the same few large files; rebuilding
            // these structures per symbol turns the walk quadratic.
            this._opReturnTypeFlowCache = new Map();
            this._opCallsByLineCache = new Map();
            this._opInnerSymbolRangesCache = new Map();
            this._opFlowTypeOriginCache = new Map();
            this._opImportReachCache = new Map();
            this._opCppTypeCategoryCache = new Map();
            // Literal-name ground sets (name -> groundSet): a rename plan
            // sweeps every slot member of one name (fix #376).
            this._opGroundSetCache = new Map();
            this._opDerefPairs = undefined;
            this._opAliasPairs = undefined;
            this._opFindCallersCaches = null; // fix #340: findCallers per-file derivations
            // Index-derived lookups that are pure functions of the symbol
            // table and graphs, memoized for one operation (fix #382):
            // ancestor closures, class-file resolution, same-name definitions
            // grouped by owner. An exact HOT ranking asks them once per
            // candidate for every same-name definition.
            this._opMemos = new Map();
            this._opDepth = 0;
        }
        this._opDepth++;
    }

    /** End a per-operation content cache scope (only clears when outermost scope ends) */
    _endOp() {
        if (!this._opContentCache) return; // Mismatched call — no active operation
        if (--this._opDepth <= 0) {
            this._opContentCache = null;
            this._opUsagesCache = null;
            this._opCallsCountCache = null;
            this._opUsageTotalsCache = null;
            this._opEnclosingFnCache = null;
            this._opTreeCache = null;
            if (this._opTransientTrees) {
                for (const tree of this._opTransientTrees) tree?.delete?.();
            }
            this._opTransientTrees = null;
            this._opLinesCache = null;
            this._opReturnTypeFlowCache = null;
            this._opCallsByLineCache = null;
            this._opInnerSymbolRangesCache = null;
            this._opFlowTypeOriginCache = null;
            this._opImportReachCache = null;
            this._opCppTypeCategoryCache = null;
            this._opGroundSetCache = null;
            this._opDerefPairs = null;
            this._opAliasPairs = null;
            this._opFindCallersCaches = null;
            this._opMemos = null;
            // Free cached file content from callsCache entries (retained during
            // operation for _readFile caching, not needed between operations)
            for (const entry of this.callsCache.values()) {
                if (entry.content !== undefined) entry.content = undefined;
            }
            this._opDepth = 0;
        }
    }

    /**
     * Run `fn` in an operation of its own, with fresh per-operation caches,
     * and give the enclosing operation (if any) its caches back afterwards
     * (fix #394). For work that queries the index under a temporary view of
     * a definition: no memo of the enclosing operation sees the view.
     */
    _isolatedOperation(fn) {
        const keys = Object.keys(this).filter(key => key.startsWith('_op') &&
            !['_opMemo'].includes(key) && typeof this[key] !== 'function');
        const saved = new Map(keys.map(key => [key, this[key]]));
        for (const key of keys) this[key] = key === '_opDepth' ? 0 : null;
        this._opDerefPairs = undefined;
        this._opAliasPairs = undefined;
        this._beginOp();
        try {
            return fn();
        } finally {
            this._endOp();
            for (const [key, value] of saved) this[key] = value;
        }
    }

    /**
     * Remove a file's persistent parsed trees (every grammar it was read in,
     * or only `language`'s), deferring disposal if an operation still uses one.
     */
    _evictParsedTree(filePath, language = null) {
        const keys = this._parsedTreeKeys.get(filePath);
        if (!keys) return;
        for (const key of [...keys]) {
            const entry = this._parsedTreeCache.get(key);
            if (!entry || (language !== null && entry.language !== language)) continue;
            this._parsedTreeCache.delete(key);
            keys.delete(key);
            this._parsedTreeCacheSourceBytes -= entry.sourceBytes;
            if (this._opTreeCache?.get(filePath) === entry.tree) {
                this._opTransientTrees?.add(entry.tree);
            } else {
                entry.tree?.delete?.();
            }
        }
        if (keys.size === 0) this._parsedTreeKeys.delete(filePath);
    }

    /** The persistent tree of a file in one grammar, or undefined. */
    _persistentParsedTree(filePath, language) {
        return this._parsedTreeCache.get(`${language}\0${filePath}`);
    }

    /** Dispose every cross-operation tree. Used when an index is replaced from cache. */
    _clearParsedTreeCache() {
        for (const filePath of [...this._parsedTreeKeys.keys()]) {
            this._evictParsedTree(filePath);
        }
        this._parsedTreeCacheSourceBytes = 0;
    }

    // Keyed by grammar and path: a file read in two grammars (a header a
    // reader detects as C, the index as C++) keeps both trees instead of
    // evicting one for the other on every alternating read (fix #435).
    _cacheParsedTree(filePath, language, tree, sourceBytes) {
        const fileHash = this.files.get(filePath)?.hash || null;
        this._evictParsedTree(filePath, language);
        const key = `${language}\0${filePath}`;
        this._parsedTreeCache.set(key, {
            tree, language, fileHash, sourceBytes, filePath,
        });
        if (!this._parsedTreeKeys.has(filePath)) this._parsedTreeKeys.set(filePath, new Set());
        this._parsedTreeKeys.get(filePath).add(key);
        this._parsedTreeCacheSourceBytes += sourceBytes;
        while (this._parsedTreeCache.size > PARSED_TREE_CACHE_MAX_ENTRIES ||
            (this._parsedTreeCacheSourceBytes > PARSED_TREE_CACHE_MAX_SOURCE_BYTES &&
                !(this._parsedTreeCache.size === 1 &&
                    this._parsedTreeCacheSourceBytes <= PARSED_TREE_CACHE_MAX_SINGLE_SOURCE_BYTES))) {
            const oldest = this._parsedTreeCache.values().next().value;
            this._evictParsedTree(oldest.filePath, oldest.language);
        }
    }

    /**
     * Parse a file once and reuse the immutable tree across operations.
     * Multi-symbol commands (diff-impact, check) classify ground lines for MANY
     * names against the SAME files; without this, each (file, name) pair costs a
     * full tree-sitter parse. Both operation and persistent caches are bounded
     * because trees hold native memory.
     * Returns null when parsing fails or no operation cache is active — callers
     * fall back to parsing themselves.
     */
    _peekParsedTree(filePath, language) {
        const cached = this._persistentParsedTree(filePath, language);
        return cached && cached.fileHash === (this.files.get(filePath)?.hash || null)
            ? cached.tree : null;
    }

    _getParsedTree(filePath, content, language) {
        if (!this._opTreeCache) return null;
        const cached = this._opTreeCache.get(filePath);
        if (cached !== undefined) return cached;

        const persistent = this._persistentParsedTree(filePath, language);
        const currentHash = this.files.get(filePath)?.hash || null;
        if (persistent && persistent.fileHash === currentHash) {
            // LRU touch.
            const key = `${language}\0${filePath}`;
            this._parsedTreeCache.delete(key);
            this._parsedTreeCache.set(key, persistent);
            this._opTreeCache.set(filePath, persistent.tree);
            return persistent.tree;
        }
        if (persistent) this._evictParsedTree(filePath, language);

        let tree;
        try {
            const parser = getParser(language);
            // A language may read files through its own view of the source
            // (C# conditional compilation, fix #391); queries read the same.
            const queryTree = parser && !langTraits(language)?.plainQueryTree &&
                getLanguageAdapter(language)?.queryTree;
            tree = !parser ? null : queryTree
                ? queryTree(content, parser, this.files.get(filePath))
                : safeParse(parser, content, undefined, PARSE_OPTIONS);
        } catch (e) {
            tree = null;
        }
        if (this._opTreeCache.size >= 512) {
            this._opTreeCache.delete(this._opTreeCache.keys().next().value);
        }
        this._opTreeCache.set(filePath, tree);
        if (tree) {
            this._cacheParsedTree(filePath, language, tree, Buffer.byteLength(content));
        }
        return tree;
    }

    /**
     * The plain parse of a file whose query view is another tree (C#
     * conditional compilation), kept in the persistent tree cache under its
     * own grammar key (fix #436). Null outside an operation, as
     * _getParsedTree.
     */
    _plainParsedTree(filePath, content, language) {
        if (!this._opTreeCache) return null;
        const key = `${language}:plain`;
        const persistent = this._persistentParsedTree(filePath, key);
        const currentHash = this.files.get(filePath)?.hash || null;
        if (persistent && persistent.fileHash === currentHash) {
            const cacheKey = `${key}\0${filePath}`;
            this._parsedTreeCache.delete(cacheKey);
            this._parsedTreeCache.set(cacheKey, persistent);
            return persistent.tree;
        }
        if (persistent) this._evictParsedTree(filePath, key);
        let tree;
        try {
            const parser = getParser(language);
            tree = parser ? safeParse(parser, content) : null;
        } catch (e) {
            tree = null;
        }
        if (tree) this._cacheParsedTree(filePath, key, tree, Buffer.byteLength(content));
        return tree;
    }

    /**
     * Split a file into lines once per operation. Callers must treat the
     * returned array as read-only — it is shared across the whole operation.
     */
    _getFileLines(filePath) {
        if (this._opLinesCache) {
            const cached = this._opLinesCache.get(filePath);
            if (cached !== undefined) return cached;
            const lines = this._readFile(filePath).split('\n');
            if (this._opLinesCache.size >= 2048) {
                this._opLinesCache.delete(this._opLinesCache.keys().next().value);
            }
            this._opLinesCache.set(filePath, lines);
            return lines;
        }
        return this._readFile(filePath).split('\n');
    }

    /**
     * Get findUsagesInCode results with per-operation caching.
     * Avoids redundant tree-sitter parsing when the same (file, name) is queried
     * multiple times within one operation (e.g., about() calls both countSymbolUsages and usages).
     * @param {string} filePath - File to scan
     * @param {string} name - Symbol name to find
     * @param {object} [options]
     * @param {boolean} [options.skipCallRecovery] - omit usage-only call
     * recovery when the caller has already classified lines from the call index
     * @param {boolean} [options.usageKindsOnly] - omit optional receiver facts
     * when the consumer needs only occurrence positions and kinds
     * @returns {Array|null} Array of usage objects or null if parsing failed
     */
    _getCachedUsages(filePath, name, options = {}) {
        // Account construction checks the complete calls cache before it asks
        // the language adapter to classify the remaining name occurrences.
        // C/C++ can therefore skip its expensive macro replacement-list call
        // recovery in that mode. Partition both cache layers so a partial
        // account classification can never poison the full `usages` result.
        // An adapter may also omit receiver facts for kind-only consumers;
        // lexical-scope requests always retain the complete usage records.
        const mode = [
            options.skipCallRecovery ? (langTraits(this.files.get(filePath)?.language)?.macroInvocationSyntax === 'call'
                ? 'skip-call-recovery-v2' : 'skip-call-recovery') : '',
            options.lexicalScopes ? 'lexical-scopes' : '',
            options.usageKindsOnly && !options.lexicalScopes &&
                langTraits(this.files.get(filePath)?.language)?.usageKindsOnly ? 'usage-kinds-v1' : '',
        ].filter(Boolean).join('+');
        const modeSuffix = mode ? `\0${mode}` : '';
        const cacheKey = `${filePath}\0${name}${modeSuffix}`;
        if (this._opUsagesCache) {
            const cached = this._opUsagesCache.get(cacheKey);
            if (cached !== undefined) return cached;
        }

        const cached = indexCache.getUsageResult(this, filePath, name, mode);
        if (cached !== undefined) {
            if (this._opUsagesCache) this._opUsagesCache.set(cacheKey, cached);
            return cached;
        }

        // Header language is resolved during indexing from compilation
        // databases/include context. Re-detecting `.h` here can choose C for
        // a C++ header and silently drop member/template usages from the raw
        // inventory. The indexed language is the authoritative parse mode.
        const lang = this.files.get(filePath)?.language ||
            detectLanguage(filePath, this.root);
        const langModule = getLanguageAdapter(lang);
        if (!langModule || typeof langModule.findUsagesInCode !== 'function') return null;

        try {
            // Fast pre-check: skip tree-sitter parsing if name doesn't appear in file
            const content = this._readFile(filePath);
            if (!content.includes(name)) {
                const empty = [];
                if (this._opUsagesCache) {
                    this._opUsagesCache.set(cacheKey, empty);
                }
                return empty;
            }

            const parser = getParser(lang);
            if (!parser) return null;
            // Language modules that accept a pre-parsed tree (4th param) reuse
            // the per-operation tree cache; others (html) parse internally.
            const tree = langModule.findUsagesInCode.length >= 4 &&
                !langModule.managesOwnParseTree
                ? this._getParsedTree(filePath, content, lang)
                : null;
            const usages = langModule.findUsagesInCode(
                content, name, parser, tree, options);
            if (this._opUsagesCache) {
                this._opUsagesCache.set(cacheKey, usages);
            }
            if (Array.isArray(usages) && this._usageResultCache) {
                indexCache.storeUsageResult(this, filePath, name, mode, usages);
            }
            return usages;
        } catch (e) {
            return null;
        }
    }

    /**
     * Record a file the parser could not ingest, with what it looked like
     * when it failed. A failed file is in no index, so its size and mtime
     * are the only way to tell that it changed and deserves another try;
     * they must be taken here, at the failure, never at the first later
     * check (by then a repaired file already looks "unchanged").
     */
    _noteFailedFile(filePath) {
        this.failedFiles.add(filePath);
        if (!this._failedFileStats) this._failedFileStats = new Map();
        try {
            const stat = fs.statSync(filePath);
            this._failedFileStats.set(filePath, { size: stat.size, mtimeMs: stat.mtimeMs, stamp: fileStamp(stat) });
        } catch (_) {
            this._failedFileStats.delete(filePath);
        }
    }

    _clearFailedFile(filePath) {
        this.failedFiles.delete(filePath);
        if (this._failedFileStats) this._failedFileStats.delete(filePath);
    }

    /**
     * Load .ucn.json config if present (data-only, no code execution)
     */
    loadConfig(parsed = readProjectConfig(this.root)) {
        // Keep the disk snapshot separate from the effective configuration:
        // callers can add in-memory exclusions before building.
        this._configSnapshot = JSON.stringify(parsed);
        this.configError = parsed.error;
        return parsed.config;
    }

    configChanged(parsed = readProjectConfig(this.root)) {
        return this._configSnapshot !== JSON.stringify(parsed);
    }

    /**
     * Build index for files matching pattern
     *
     * @param {string|null} [pattern=null] - Glob pattern (e.g., "**\/*.js")
     * @param {object} options - { forceRebuild, maxFiles, quiet }
     */
    build(pattern = null, options = {}) {
        const startTime = Date.now();
        const quiet = options.quiet !== false;
        const parsed = readProjectConfig(this.root);
        const configChanged = this.configChanged(parsed);
        if (configChanged) this.config = this.loadConfig(parsed);
        const changedInputs = require('./imports').changedResolutionInputs(this);
        const flagsChanged = changedInputs.some(([file]) => path.basename(file) === 'compile_commands.json');
        this._loadedConfigHash = null;
        this._loadedDiscoveryHash = null;
        this._lastFreshAt = null;
        this._walkedDirectories = null;

        // Build/discovery can add, remove, or reclassify files. Do not retain
        // a text-universe answer across that boundary. Hash-keyed usage
        // results remain safe and useful for unchanged files.
        this._groundSetCache = new Map();
        this._sourceUniverse = null; // non-indexed source classification (core/source-universe.js)
        this._groundSetCacheLines = 0;
        this._nameBindingReachCache = new Map();
        this._returnTypeFlowCache = new Map();
        this._classIdentity = null; // class-definition identity memo (core/class-identity.js)
        this._macroExpansion = null; // macro-expansion memo (core/macro-expansion.js)
        this._macroSpellable = null; // fix #385: paste-spellability memo over the same symbols
        this._rustMacroState = null; // Rust macro_rules! expansion state (core/rust-macro-expansion.js)
        this._cppScope = null; // C++ qualified-name memo (core/cpp-scope.js)
        this._contractIndex = null; // contract-membership memo (core/contract-membership.js)
        this._implicitConversionOwners = null;
        this._constructionAliases = null;
        this._typeDenotation = null; // type-name denotation memo (core/type-denotation.js)
        this._languageFeatureMemo = null; // fix #380 protocol-type feature memo
        this._rustScopeMemo = null; // fix #368: Rust glob/bound resolution memo, index-lifetime
        // Rust module resolutions and the directory listings behind them
        // describe the tree this build reads (fix #375).
        require('./imports').resetRustResolveMemo();

        // A (re)build invalidates any cache-loaded reachability set — the
        // fingerprint guard in computeReachability is content-shaped and
        // cannot see every rebuild (fix #249: a stale loaded set survived
        // the rebuild and poisoned "unreachable" notes). Recomputed lazily
        // on the next reachability query.
        if (this._reachableSymbols) {
            this._reachableSymbols = null;
            this._reachableFingerprint = null;
        }

        // Accept pre-expanded file array (glob mode) or a pattern string
        let files;
        let discoveredCargoManifests = null;
        const implicitProjectDiscovery = !Array.isArray(pattern) && !pattern;
        this.unsupportedFiles = [];
        this.discoveryIssues = [];
        this.includeBundled = options.includeBundled === true;
        const discoveryIssueKeys = new Set();
        const recordDiscoveryIssue = (issue) => {
            const rel = path.relative(this.root, issue.path || this.root) || '.';
            const key = `${issue.reason}\0${rel}`;
            if (discoveryIssueKeys.has(key)) return;
            discoveryIssueKeys.add(key);
            this.discoveryIssues.push({ ...issue, relativePath: rel, path: undefined });
        };
        if (this.configError) {
            recordDiscoveryIssue({
                path: path.join(this.root, '.ucn.json'),
                kind: 'file', reason: 'invalid-config', detail: this.configError,
            });
        }
        if (Array.isArray(pattern)) {
            files = pattern;
            // A pre-expanded glob can also hit file limits. Include the
            // walk's issues before computing truncation and source coverage.
            for (const issue of options.discoveryIssues || []) recordDiscoveryIssue(issue);
        } else {
            if (!pattern) {
                pattern = detectProjectPattern(this.root);
            }

            // Shared with the staleness walk (cache.js): both must read the
            // project's configuration the same way.
            this._discoveryOverrides = {
                maxFiles: options.maxFiles,
                maxDepth: options.maxDepth,
                maxFileSize: options.maxFileSize,
                followSymlinks: options.followSymlinks,
                includeBundled: this.includeBundled,
            };
            const globOpts = projectDiscoveryOptions(this.root, this.config, this._discoveryOverrides);

            // Merge .gitignore and .ucn.json exclude into file discovery
            // A snapshot exported from the git index is not a repository:
            // its tracked inventory and ignore files come with it.
            const listing = options.gitListing !== undefined ? options.gitListing : gitListing(this.root);
            const gitignoreRules = parseGitignore(this.root, listing);
            globOpts.gitignoreRules = gitignoreRules;
            globOpts.trackedPaths = gitTrackedPaths(this.root, listing);
            this._discoveryHash = indexCache.discoveryFingerprint(gitignoreRules, listing);
            // Git could not list the tracked files (fix #382): .gitignore
            // rules then apply to every path, so a tracked file matching a
            // rule is not indexed. Disclosed, never a silent file-set change.
            if (listing?.failure) {
                recordDiscoveryIssue({
                    path: this.root, kind: 'directory', reason: 'git-listing-failed',
                    detail: `${listing.failure.detail}; tracked files that match .gitignore rules could not be identified and are not indexed`,
                });
            }
            globOpts.onDiscoveryIssue = recordDiscoveryIssue;

            if (implicitProjectDiscovery) {
                discoveredCargoManifests = [];
                globOpts.onSkippedFile = (filePath) => {
                    if (path.basename(filePath) === 'Cargo.toml') {
                        discoveredCargoManifests.push(path.relative(this.root, filePath));
                    }
                    const kind = classifyUnsupportedSourceFile(filePath);
                    if (!kind) return;
                    this.unsupportedFiles.push({
                        relativePath: path.relative(this.root, filePath),
                        ...kind,
                    });
                };
            }
            files = expandGlob(pattern, globOpts);
            this.unsupportedFiles.sort((a, b) => compareNames(a.relativePath, b.relativePath));
        }
        this.discoveryIssues.sort((a, b) => compareNames(a.relativePath, b.relativePath));

        // Track if files were truncated by maxFiles limit
        const maxFiles = options.maxFiles || (!Array.isArray(pattern) && this.config.maxFiles) || paramDefault('maxFiles');
        const maxFileIssues = this.discoveryIssues.filter(issue => issue.reason === 'max-files');
        if (maxFileIssues.length > 0) {
            this.truncated = { indexed: files.length, maxFiles, skipped: maxFileIssues.length };
        } else {
            this.truncated = null;
        }

        if (!quiet) {
            console.error(`Indexing ${files.length} files in ${this.root}...`);
        }

        // Materialize a lazily-prepared calls cache BEFORE any indexing: the
        // stale-file path (indexFile → removeFileSymbols) and the deleted-file
        // cleanup below both delete callsCache entries, but with shards still
        // unloaded those deletes are no-ops on an empty map — and the later
        // ensureCallsCacheLoaded() (buildCalleeIndex) RESURRECTED the stale
        // entries, so queries in this process ran against the pre-edit call
        // records (fix #227). Cost-neutral: buildCalleeIndex loads all shards
        // at the end of build() anyway.
        if (this._callsCachePrepared && !this._callsCacheLoaded) {
            indexCache.ensureCallsCacheLoaded(this);
        }

        let deletedInRebuild = 0;
        if (options.forceRebuild || (implicitProjectDiscovery && this.files.size > 0)) {
            // A whole-project walk is authoritative even for a library caller
            // rebuilding without forceRebuild. A retained path could now be
            // a symlink outside the project. Explicit partial builds can add files.
            // indexFile() already skips unchanged files and calls removeFileSymbols()
            // for changed files, so we don't need to clear everything.
            const currentFileSet = new Set(files);
            for (const cachedPath of this.files.keys()) {
                // Compilation flags can change header language and macro recovery
                // without changing the source bytes.
                const entry = this.files.get(cachedPath);
                if (!currentFileSet.has(cachedPath) || (flagsChanged && (entry.language === 'c' || entry.language === 'cpp'))) {
                    this.removeFileSymbols(cachedPath);
                    this.files.delete(cachedPath);
                    this.callsCache.delete(cachedPath);
                    deletedInRebuild++;
                }
            }
        }

        // Always invalidate caches on rebuild
        this._callNameCache = null;
        this._callsGenerationKey = null;
        this._completenessCache = null;
        require('./hot-summary').reset(this);
        this._attrTypeCache = null;
        this._computedDispatchBlindspots = null;
        this._reflectionPatternIndex = null;
        this._cppVisibleFilesCache?.clear();
        this._textualIncludeClosureCache?.clear();
        this._translationUnitLanguageCache?.clear();
        if (this._compiledTranslationUnits !== undefined) this._compiledTranslationUnits = undefined;
        this._cppTargetVisibilityCache?.clear();
        this._cppMacroParamOutcomesCache?.clear();
        // Endpoints cache (server routes / client requests / bridges) becomes
        // stale when files change; clear on every rebuild.
        this._endpointsCache = null;

        let indexed = 0;
        let changed = 0;
        if (!this.failedFiles) this.failedFiles = new Set();
        if (!this._failedFileStats) this._failedFileStats = new Map();

        // Try parallel build for large projects
        const workersSetting = options.workers;
        const envWorkers = parseInt(process.env.UCN_WORKERS, 10);
        const disableParallel = workersSetting === 0 || envWorkers === 0;
        const explicitWorkerCount = workersSetting > 0 || envWorkers > 0;
        const requestedWorkerCount = workersSetting > 0
            ? workersSetting : (envWorkers > 0 ? envWorkers : null);
        this.lastBuildWorkerCount = 1;
        this.lastBuildRequestedWorkers = requestedWorkerCount;
        // Threads later phases may start (fix #422): none when the build
        // disabled workers, at most an explicit count, else their own choice.
        this.lastBuildWorkerLimit = disableParallel ? 0 : requestedWorkerCount;
        let usedParallel = false;

        // C/C++ recovery performs materially heavier parser work per file
        // (attribute normalization plus bounded preprocessor views). Medium
        // native projects therefore benefit from workers well before the
        // generic 150-file crossover; measured release repos cross over at
        // roughly 25 C-family files.
        let cFamilyFileCount = 0;
        let rustFileCount = 0;
        for (const filePath of files) {
            const language = detectLanguage(filePath, this.root);
            if (language === 'c' || language === 'cpp') cFamilyFileCount++;
            else if (language === 'rust') rustFileCount++;
        }
        // The project's C/C++ macro definitions, so each recovery sees the
        // decoration, statement and attribute macros other headers define
        // (fix #396). A sequential build reads them before its first file;
        // parse workers receive them while they parse and wait only when a
        // recovery consults them.
        this._macroDictionary = undefined;
        const readMacroDictionary = () => {
            if (this._macroDictionary === undefined && cFamilyFileCount > 0) {
                this._macroDictionary = require('./external-macros').projectMacroDictionary(this, files);
            }
            return this._macroDictionary;
        };
        // An explicit worker count is a request for a reproducible execution
        // shape (not merely an upper bound). This is useful to users tuning a
        // constrained host and lets the release gate compare like with like.
        // Without an explicit count, the worker count follows the parse work:
        // the source bytes of the files this build must (re)parse (fix #375).
        // A file count alone kept 100-file Rust projects (ripgrep: 1.8MB,
        // ~1.8s of parsing) on one thread while a 151-file project of stubs
        // paid for two workers, and an incremental rebuild of one changed
        // file in a large project spawned the full pool.
        const workSizes = new Map();
        let workBytes = 0;
        let workFiles = 0;
        if (!disableParallel && !explicitWorkerCount && cFamilyFileCount < 25 && files.length >= 2) {
            for (const filePath of files) {
                let stat;
                try { stat = fs.statSync(filePath); } catch (_) { continue; }
                workSizes.set(filePath, stat.size);
                const existing = this.files.get(filePath);
                if (existing && existing.stamp === fileStamp(stat)) continue;
                workBytes += stat.size;
                workFiles++;
            }
        }
        const availableCpus = typeof os.availableParallelism === 'function'
            ? os.availableParallelism() : os.cpus().length;
        const byteWorkers = Math.min(workFiles >> 1, Math.max(availableCpus - 1, 1),
            Math.ceil(workBytes / PARALLEL_BYTES_PER_WORKER));
        const parallelWorthwhile = explicitWorkerCount
            ? files.length >= 2
            : cFamilyFileCount >= 25 || (workBytes >= PARALLEL_MIN_WORK_BYTES && byteWorkers >= 2);
        this.lastBuildParallelEligible = !disableParallel && parallelWorthwhile;
        if (!disableParallel && parallelWorthwhile) {
            try {
                const { parallelBuild } = require('./parallel-build');
                const autoCFamily = cFamilyFileCount >= 25 && !explicitWorkerCount;
                const result = parallelBuild(this, files, {
                    macroDictionary: cFamilyFileCount > 0
                        ? () => require('./external-macros').serializeDictionary(readMacroDictionary()) : null,
                    workerCount: workersSetting > 0 ? workersSetting
                        : (envWorkers > 0 ? envWorkers : (autoCFamily ? undefined : byteWorkers)),
                    // After the recovery scorer stopped repeatedly walking
                    // every candidate tree, real-repo sweeps put the native
                    // throughput knee at 5-6 workers. Default to the lower
                    // knee (five) for RSS headroom; explicit user settings
                    // retain the ordinary eight-worker safety cap.
                    maxWorkers: autoCFamily ? 5 : 8,
                    minFilesPerWorker: autoCFamily ? 10 : 1,
                    sizes: workSizes,
                    // Rust macro expansion runs in parse workers kept for it
                    // (fix #388; fix #375 started fresh threads, whose parser
                    // code ran cold again).
                    retainWorkers: rustFileCount > 0
                        ? require('./rust-macro-expansion').EXPANSION_WORKERS : 0,
                    onParsed: rustFileCount > 0 ? (pool) => { this._buildPool = pool || null; } : null,
                    quiet,
                });
                if (result !== false) {
                    changed = result;
                    indexed = files.length;
                    usedParallel = true;
                }
            } catch (e) {
                this.lastBuildWorkerCount = 1;
                if (!quiet) {
                    console.error(`Parallel build failed, falling back to sequential: ${e.message}`);
                }
            }
        }

        // Parse workers kept for Rust macro expansion (fix #388); ended once
        // the expansion no longer needs them.
        const buildPool = this._buildPool || null;
        this._buildPool = null;
        try {
            if (!usedParallel) {
                readMacroDictionary();
                for (const file of files) {
                    try {
                        if (this.indexFile(file)) changed++;
                        indexed++;
                        this._clearFailedFile(file); // Succeeded now, remove from failed
                    } catch (e) {
                        if (e instanceof ParserLoadError) throw e;
                        this._noteFailedFile(file); // Track files that fail to index
                        if (!quiet) {
                            console.error(`  Warning: Could not index ${file}: ${e.message}`);
                        }
                    }
                }
            }

            // Project macro_rules! invocations (fix #374): what they generate
            // (functions, impls, calls) becomes ordinary facts of the invoking
            // file before any derived index is built. Persisted per file and
            // revalidated against the file, the macro definitions it used and
            // its module ancestry; a stale expanded file is re-parsed first.
            const rustMacroExpansion = require('./rust-macro-expansion');
            const pendingMacroFiles = rustMacroExpansion.planRustMacroExpansion(this, {
                reindex: file => { if (this.indexFile(file, { force: true })) changed++; },
            });

            // Canonical order BEFORE derived indexes, so graphs / dir index /
            // callee index inherit it. This is what makes incremental rebuilds
            // byte-equivalent to fresh builds (see _canonicalizeOrder).
            this._canonicalizeOrder();

            // Cargo manifests (fix #372): the workspace crate registry is scanned
            // here, once, and persisted; a query never walks the tree for it. An
            // incremental rebuild rescans only when a manifest changed, vanished
            // or appeared, and then the import graph is rebuilt even when no
            // source file changed (import resolution reads the manifests).
            const manifestsChanged = this._refreshCargoManifests(options.forceRebuild, discoveredCargoManifests);

            // Macro expansion workers run while the import graph is built (fix
            // #375); their records are applied after it.
            const macroOptions = { workers: options.workers, pool: buildPool };
            const macroRun = rustMacroExpansion.startRustMacroExpansion(this, pendingMacroFiles, macroOptions);
            this.lastBuildExpansionWorkers = macroRun?.results?.workerCount || 0;
            if (!macroRun?.results?.usesPool) buildPool?.dispose();
            try {
                // Skip graph rebuild when incremental rebuild found no changes
                if (changed > 0 || deletedInRebuild > 0 || manifestsChanged || changedInputs.length || configChanged || !options.forceRebuild) {
                    this.buildImportGraph();
                    const touched = rustMacroExpansion.applyRustMacroExpansion(this, pendingMacroFiles, macroOptions, macroRun);
                    if (touched) this._canonicalizeTouched(touched);
                    // Project macro definitions a C/C++ recovery used are
                    // checked against the file's include closure, and files
                    // whose recorded definitions changed are read again
                    // (fix #396). Their #include lines do not change, so the
                    // import graph stands.
                    if (this._macroDictionary !== undefined) {
                        const dictionary = this._macroDictionary;
                        const recovered = require('./external-macros').verifyExternalMacros(this, dictionary, {
                            reindex: (file, externalMacros) => {
                                if (this.indexFile(file, { force: true, externalMacros })) changed++;
                            },
                        });
                        if (recovered) this._canonicalizeTouched(recovered);
                    }
                    this.buildInheritanceGraph();
                } else {
                    const touched = rustMacroExpansion.applyRustMacroExpansion(this, pendingMacroFiles, macroOptions, macroRun);
                    if (touched) {
                        this._canonicalizeTouched(touched);
                        this.buildInheritanceGraph();
                    }
                }
            } finally {
                macroRun?.results?.dispose();
            }
        } finally {
            buildPool?.dispose();
        }

        // Build directory→files index for O(1) same-package lookups
        this._buildDirIndex();

        // Build callee index eagerly: leverages warm parse cache from indexFile() above,
        // avoiding the 2+ minute deferred cost when the first analysis command runs later.
        this.buildCalleeIndex();

        // Keep persisted iteration deterministic. Fresh and changed files
        // already populated callsCache through the shared IR ingestion path;
        // unchanged entries may have arrived from a sharded cache in a
        // different order.
        this.callsCache = new Map([...this.callsCache.entries()].sort((a, b) => compareNames(a[0], b[0])));

        this.buildTime = Date.now() - startTime;

        if (!quiet) {
            console.error(`Index complete: ${this.symbols.size} symbols in ${indexed} files (${this.buildTime}ms)`);
        }
    }

    /**
     * Keep `this.cargoManifests` (persisted Cargo manifest snapshot) current.
     * Rust projects only. Returns true when the snapshot changed on an
     * incremental rebuild.
     * @param {boolean} incremental
     * @param {string[]|null} discovered - Cargo.toml paths discovery saw
     */
    _refreshCargoManifests(incremental, discovered) {
        const {
            snapshotWorkspaceManifests, workspaceManifestsCurrent, resetCargoCaches,
            manifestSetFingerprint,
        } = require('./imports');
        let hasRust = false;
        for (const entry of this.files.values()) {
            if (entry.language === 'rust') { hasRust = true; break; }
        }
        const previous = this.cargoManifests || null;
        if (!hasRust) {
            this.cargoManifests = null;
            this.cargoManifestsSeen = null;
            if (previous) resetCargoCaches(this.root);
            return incremental && !!previous;
        }
        if (incremental && workspaceManifestsCurrent(this.root, previous, discovered,
            this.cargoManifestsSeen)) {
            return false;
        }
        this.cargoManifests = snapshotWorkspaceManifests(this.root);
        this.cargoManifestsSeen = discovered ? manifestSetFingerprint(discovered) : null;
        return incremental && JSON.stringify(previous) !== JSON.stringify(this.cargoManifests);
    }

    /**
     * Build a minimal index for a single file (no glob, no cache, no import graph).
     * Used by CLI file mode to route through execute().
     */
    buildSingleFile(filePath) {
        const absPath = path.resolve(filePath);
        if (!fs.existsSync(absPath)) {
            throw new UcnError(`File not found: ${filePath}`);
        }
        this.indexFile(absPath);
        const rustMacroExpansion = require('./rust-macro-expansion');
        rustMacroExpansion.applyRustMacroExpansion(this,
            rustMacroExpansion.planRustMacroExpansion(this, { files: [absPath] }));
        this.buildTime = 0;
    }

    /**
     * Index a single file
     */
    indexFile(filePath, options = {}) {
        const stat = fs.statSync(filePath);
        const existing = this.files.get(filePath);
        // `force` re-derives an unchanged file's parser facts (fix #374: a
        // macro-expanded file whose macro definitions changed).
        const force = options.force === true;

        // Fast path: skip read entirely when the file stamp matches
        if (!force && existing && existing.stamp === fileStamp(stat)) {
            return false;
        }

        const content = fs.readFileSync(filePath, 'utf-8');
        const hash = crypto.createHash('md5').update(content).digest('hex');

        // Content-based skip: mtime changed but content didn't (touch, git checkout)
        if (!force && existing && existing.hash === hash) {
            existing.stamp = fileStamp(stat);
            existing.mtime = stat.mtimeMs;
            existing.size = stat.size;
            return false;
        }

        // These query caches depend on project symbols and include closure.
        // A changed file can alter either even before a full rebuild reaches
        // its graph phase, so no prior call-identity verdict may survive.
        require('./hot-summary').reset(this);
        this._implicitConversionOwners = null;
        this._constructionAliases = null;
        this._cppScope = null;
        this._cppVisibleFilesCache?.clear();
        this._textualIncludeClosureCache?.clear();
        this._translationUnitLanguageCache?.clear();
        if (this._compiledTranslationUnits !== undefined) this._compiledTranslationUnits = undefined;
        this._cppTargetVisibilityCache?.clear();
        this._cppMacroParamOutcomesCache?.clear();

        if (existing) {
            this.removeFileSymbols(filePath);
        }

        const language = detectLanguage(filePath, this.root);
        if (!language) return;

        const adapter = getLanguageAdapter(language);
        const parser = getParser(language);
        // C/C++: the project macro dictionary of the current build (fix
        // #396), unless the caller supplies the view.
        const externalMacros = options.externalMacros !== undefined ? options.externalMacros
            : this._macroDictionary ? require('./external-macros').contextFor(this._macroDictionary, language) : null;
        const ir = adapter.analyze(content, parser, filePath,
            externalMacros ? { externalMacros } : undefined);
        const irFailures = validateFileIR(ir);
        if (irFailures.length > 0) {
            throw new Error(`Invalid ${language} IR: ${irFailures.join('; ')}`);
        }

        // Detect bundled/minified files (webpack bundles, minified code)
        // These are build artifacts, not user-written source code
        // Count lines without splitting: count newlines + 1 (avoids allocating array)
        let lineCount = 1;
        let longLineCount = 0;
        let lineStart = 0;
        for (let ci = 0; ci < content.length; ci++) {
            if (content.charCodeAt(ci) === 10) { // '\n'
                if (ci - lineStart > 1000) longLineCount++;
                lineStart = ci + 1;
                lineCount++;
            }
        }
        // Handle last line (no trailing newline)
        if (content.length - lineStart > 1000) longLineCount++;
        // A trailing newline TERMINATES the last line rather than opening a
        // new one (fix #251: stats reported wc -l + 1 for newline-terminated
        // files); an empty file has 0 lines.
        if (content.length === 0) lineCount = 0;
        else if (content.charCodeAt(content.length - 1) === 10) lineCount--;

        const isBundled = (() => {
            // Webpack bundles contain __webpack_require__ or __webpack_modules__
            if (content.includes('__webpack_require__') || content.includes('__webpack_modules__')) return true;
            // Minified files: large content with extreme bytes/line. Bundlers
            // often insert 50-200 licence/chunk-separator lines, so an
            // arbitrary <50 cap lets the same bytes flip classification when
            // a banner is added. The size floor protects authored small files.
            if (lineCount > 0 && content.length >= 100 * 1024 &&
                content.length / lineCount > 500) return true;
            // Very long single lines (> 1000 chars) in most of the file suggest minification
            if (lineCount > 0 && longLineCount > 0 && longLineCount / lineCount > 0.3) return true;
            return false;
        })();

        // Detect auto-generated files (e.g., Go client-gen, protobuf, code generators).
        // Check first ~500 chars for common markers. These files are indexed but
        // deprioritized in resolveSymbol() scoring.
        const isGenerated = /^\/\/\s*Code generated\b|^\/\/\s*DO NOT EDIT|^\/\/ @generated|^# Generated by/m.test(
            content.slice(0, 500)
        );

        const fileEntry = createFileEntryFromIR({
            ir,
            filePath,
            relativePath: path.relative(this.root, filePath),
            hash,
            mtime: stat.mtimeMs, stamp: fileStamp(stat),
            size: stat.size,
            lineCount,
            isBundled,
            isGenerated,
        });
        populateFileEntryFromIR(fileEntry, ir, this.symbols);

        this.files.set(filePath, fileEntry);
        this.callsCache.set(filePath, {
            mtime: stat.mtimeMs, stamp: fileStamp(stat),
            hash,
            calls: ir.calls,
        });
        this.callsCacheDirty = true;
        return true;
    }

    /**
     * Where a file of this index lives in the git repository it describes.
     * The same path, except for a snapshot exported from the git index
     * (core/snapshot.js), whose files stand in for the repository's.
     */
    repoPathOf(filePath) {
        if (!this.repoRoot || !filePath) return filePath;
        const relative = path.relative(this.root, filePath);
        return relative.startsWith('..') ? filePath : path.join(this.repoRoot, relative);
    }

    /**
     * The file entry another revision of a file would have: its symbols,
     * exports and bindings as the index records them, built from `content`
     * and attached to nothing. The index is not changed. Used to read a
     * base revision (a diff's old side) with the same eyes as the current
     * one. When the literal parse is available, onDeclarations receives
     * its language and original declarations for read-only use. Returns
     * null for a file no language claims or a parse the adapter rejects.
     */
    fileEntryForContent(filePath, content, onDeclarations) {
        const language = detectLanguage(filePath, this.root);
        if (!language || content == null) return null;
        try {
            const adapter = getLanguageAdapter(language);
            const parser = getParser(language);
            const externalMacros = this._macroDictionary
                ? require('./external-macros').contextFor(this._macroDictionary, language) : null;
            const ir = adapter.analyze(content, parser, filePath, { externalMacros, onDeclarations });
            if (validateFileIR(ir).length > 0) return null;
            const fileEntry = createFileEntryFromIR({
                ir,
                filePath,
                relativePath: path.relative(this.root, filePath),
                hash: null,
                mtime: 0,
                size: Buffer.byteLength(content),
                lineCount: content.length === 0 ? 0 : content.split('\n').length,
            });
            populateFileEntryFromIR(fileEntry, ir, null);
            return fileEntry;
        } catch (_) {
            return null;
        }
    }

    /**
     * Remove a file's symbols from the global map
     */
    removeFileSymbols(filePath) {
        const existing = this.files.get(filePath);
        if (!existing) return;

        require('./hot-summary').reset(this);
        this._implicitConversionOwners = null;
        this._constructionAliases = null;
        this._cppScope = null;
        this._evictParsedTree(filePath);

        for (const symbol of existing.symbols) {
            const entries = this.symbols.get(symbol.name);
            if (entries) {
                const filtered = entries.filter(e => e.file !== filePath);
                if (filtered.length > 0) {
                    this.symbols.set(symbol.name, filtered);
                } else {
                    this.symbols.delete(symbol.name);
                }
            }
        }

        // Incrementally update callee index before deleting cached calls
        const oldCached = this.callsCache.get(filePath);
        if (oldCached) {
            const { withMacroExpansion } = require('./macro-expansion');
            this._removeFromCalleeIndex(filePath, withMacroExpansion(this, filePath, oldCached.calls,
                { materialize: false }));
        }
        this.callsCache.delete(filePath);

        // Invalidate attribute type cache for this file
        if (this._attrTypeCache) this._attrTypeCache.delete(filePath);

        // Invalidate lazy Java file index (will be rebuilt on next use)
        this._javaFileIndex = null;
        // Computed-dispatch diagnostics are project-wide and read source text.
        this._computedDispatchBlindspots = null;
        this._reflectionPatternIndex = null;
        // Endpoints cache is project-wide; safest to clear on any file removal.
        this._endpointsCache = null;
    }

    /**
     * _canonicalizeOrder() after a change confined to `files` (their symbols
     * and bindings) and the symbol `names` involved (fix #375: Rust macro
     * expansion replaces a few files' declarations). Everything else is
     * already canonical, so the result equals a full pass.
     */
    _canonicalizeTouched({ files, names }) {
        this._classIdentity = null;
        this._macroExpansion = null;
        this._macroSpellable = null; // fix #385: paste-spellability memo over the same symbols
        this._rustMacroState = null;
        this._cppScope = null;
        this._contractIndex = null;
        this._implicitConversionOwners = null;
        this._constructionAliases = null;
        this._typeDenotation = null; // type-name denotation memo (core/type-denotation.js)
        this._languageFeatureMemo = null; // fix #380 protocol-type feature memo
        this._rustScopeMemo = null;
        const feCmp = (a, b) => (a.startLine - b.startLine)
            || codeUnitCompare(String(a.type), String(b.type))
            || codeUnitCompare(String(a.className || ''), String(b.className || ''))
            || codeUnitCompare(String(a.name), String(b.name));
        for (const file of files) {
            const fe = this.files.get(file);
            if (Array.isArray(fe?.symbols)) fe.symbols.sort(feCmp);
            if (Array.isArray(fe?.bindings)) fe.bindings.sort(feCmp);
        }
        const defCmp = (a, b) => compareNames(a.relativePath || '', b.relativePath || '')
            || (a.startLine - b.startLine)
            || codeUnitCompare(String(a.type), String(b.type))
            || codeUnitCompare(String(a.className || ''), String(b.className || ''))
            || ((a.endLine || 0) - (b.endLine || 0));
        const present = [...names].filter(name => this.symbols.has(name)).sort();
        for (const name of present) this.symbols.get(name).sort(defCmp);
        // Untouched names are still in canonical order; merge the touched ones in.
        const merged = new Map();
        let t = 0;
        for (const [name, defs] of this.symbols) {
            if (names.has(name)) continue;
            while (t < present.length && present[t] < name) {
                merged.set(present[t], this.symbols.get(present[t]));
                t++;
            }
            merged.set(name, defs);
        }
        for (; t < present.length; t++) merged.set(present[t], this.symbols.get(present[t]));
        this.symbols = merged;
        if (this.calleeIndex) this._canonicalizeOrder();
    }

    /**
     * Put every order-bearing index structure into ONE canonical order, so the
     * same repository content produces the same index state — and therefore
     * byte-identical command output — no matter how the state was reached
     * (fresh build, cache load, incremental rebuild, parallel build).
     *
     * Without this, three paths diverge: build fills fileEntry.symbols/bindings
     * in parse-emission order while loadCache rebuilds them from the name map
     * (name-grouped order); an incremental rebuild re-appends a changed file's
     * defs at the TAIL of each symbols.get(name) array; and calleeIndex sets
     * grow by tail-append. First-match resolution and account sampling then
     * give different answers on consecutive runs over identical content.
     *
     * Canonical orders: files/callsCache by path (discovery's compareNames, so
     * a fresh sequential build is already canonical); per-file symbols/bindings
     * by (startLine, type, className, name); symbols map by name with defs
     * sorted by (relativePath, startLine, type, className, endLine); calleeIndex
     * by name with file sets in path order.
     */
    _canonicalizeOrder() {
        // Symbol arrays are rebuilt below; identity memos keyed on them are stale.
        this._classIdentity = null;
        this._macroExpansion = null;
        this._macroSpellable = null; // fix #385: paste-spellability memo over the same symbols
        this._rustMacroState = null;
        this._cppScope = null;
        this._contractIndex = null;
        this._implicitConversionOwners = null;
        this._constructionAliases = null;
        this._typeDenotation = null; // type-name denotation memo (core/type-denotation.js)
        this._languageFeatureMemo = null; // fix #380 protocol-type feature memo
        this._rustScopeMemo = null; // fix #368: Rust glob/bound resolution memo, index-lifetime
        // Plain code-unit comparison — canonical order must not depend on the
        // host ICU locale (localeCompare does).
        const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

        this.files = new Map([...this.files.entries()].sort((a, b) => compareNames(a[0], b[0])));

        const feCmp = (a, b) => (a.startLine - b.startLine)
            || cmpStr(String(a.type), String(b.type))
            || cmpStr(String(a.className || ''), String(b.className || ''))
            || cmpStr(String(a.name), String(b.name));
        for (const fe of this.files.values()) {
            if (Array.isArray(fe.symbols)) fe.symbols.sort(feCmp);
            if (Array.isArray(fe.bindings)) fe.bindings.sort(feCmp);
        }

        const defCmp = (a, b) => compareNames(a.relativePath || '', b.relativePath || '')
            || (a.startLine - b.startLine)
            || cmpStr(String(a.type), String(b.type))
            || cmpStr(String(a.className || ''), String(b.className || ''))
            || ((a.endLine || 0) - (b.endLine || 0));
        const sortedNames = [...this.symbols.keys()].sort();
        const canonicalSymbols = new Map();
        for (const name of sortedNames) {
            canonicalSymbols.set(name, this.symbols.get(name).sort(defCmp));
        }
        this.symbols = canonicalSymbols;

        this.callsCache = new Map([...this.callsCache.entries()].sort((a, b) => compareNames(a[0], b[0])));

        if (this.calleeIndex) {
            const rebuilt = new Map();
            for (const name of [...this.calleeIndex.keys()].sort()) {
                rebuilt.set(name, new Set([...this.calleeIndex.get(name)].sort(compareNames)));
            }
            this.calleeIndex = rebuilt;
        }
    }

    /**
     * Build directory→files index for O(1) same-package lookups.
     * Replaces O(N) full-index scans in findCallers and countSymbolUsages.
     */
    _buildDirIndex() { graphBuildModule.buildDirIndex(this); }

    /**
     * Add a file's calls to the callee index (name → Set<filePath>).
     * Used by buildCalleeIndex (full build) and getCachedCalls (incremental update).
     */
    _addToCalleeIndex(filePath, calls) {
        if (!this.calleeIndex || !calls) return;
        for (const name of calleeNames(calls)) {
            let files = this.calleeIndex.get(name);
            if (!files) this.calleeIndex.set(name, files = new Set());
            files.add(filePath);
        }
    }

    /**
     * Remove a file's calls from the callee index.
     * Used by removeFileSymbols for incremental updates instead of full invalidation.
     */
    _removeFromCalleeIndex(filePath, calls) {
        if (!this.calleeIndex || !calls) return;
        for (const name of calleeNames(calls)) {
            const files = this.calleeIndex.get(name);
            if (files) {
                files.delete(filePath);
                if (files.size === 0) this.calleeIndex.delete(name);
            }
        }
    }

    /**
     * Build inverted call index: callee name -> Set<filePath>.
     * Built lazily on first findCallers call, from the calls cache.
     * Enables O(relevant files) lookup instead of O(all files) scan.
     */
    buildCalleeIndex() {
        const names = require('./call-name-cache');
        if (names.restore(this)) return;
        const collected = new Map();
        const { getCachedCalls } = require('./callers');
        const { ensureCallsCacheLoaded } = require('./cache');
        const { withMacroExpansion } = require('./macro-expansion');
        ensureCallsCacheLoaded(this);
        this.calleeIndex = new Map();

        for (const [filePath] of this.files) {
            // Fast path: use pre-populated callsCache (avoids stat per file)
            const cached = this.callsCache.get(filePath);
            const calls = cached ? withMacroExpansion(this, filePath, cached.calls, { materialize: false })
                : getCachedCalls(this, filePath, { forCalleeIndex: true });
            this._addToCalleeIndex(filePath, calls);
            names.capture(this, collected, filePath, calls);
        }
        names.remember(this, collected);
    }

    /**
     * Get the set of files that contain calls to a given name.
     * Returns null if callee index is not available (falls back to full scan).
     */
    getCalleeFiles(name) {
        if (!this.calleeIndex) {
            this.buildCalleeIndex();
        }
        return this.calleeIndex.get(name) || null;
    }

    /**
     * Resolve a Java package import to a project file.
     * Handles regular imports, static imports (strips member name), and wildcards (strips .*).
     * Progressively strips trailing segments to find the class file.
     */
    _resolveJavaPackageImport(importModule, javaFileIndex) {
        if (!javaFileIndex) {
            // Lazy-build index to avoid O(N) fallback scan of all files
            if (!this._javaFileIndex) {
                this._javaFileIndex = new Map();
                for (const [fp, fe] of this.files) {
                    if (fe.language === 'java') {
                        const name = path.basename(fp, '.java');
                        if (!this._javaFileIndex.has(name)) this._javaFileIndex.set(name, []);
                        this._javaFileIndex.get(name).push(fp);
                    }
                }
            }
            javaFileIndex = this._javaFileIndex;
        }
        return graphBuildModule._resolveJavaPackageImport(this, importModule, javaFileIndex);
    }

    _resolveCSharpUsing(importModule) {
        return graphBuildModule._resolveCSharpUsing(this, importModule);
    }

    /**
     * Build import/export relationship graphs
     */
    buildImportGraph() { graphBuildModule.buildImportGraph(this); }

    /**
     * Build inheritance relationship graphs
     */
    buildInheritanceGraph() { graphBuildModule.buildInheritanceGraph(this); }

    /**
     * Get inheritance parents for a class, scoped by file to handle
     * duplicate class names across files.
     * @param {string} className - Class name to look up
     * @param {string} contextFile - File path for scoping (prefer same-file match)
     * @returns {string[]|null} Parent class names, or null if none
     */
    _getInheritanceParents(className, contextFile) {
        const entries = this.extendsGraph.get(className);
        if (!entries || entries.length === 0) return null;

        // New format: array of {file, parents}
        if (typeof entries[0] === 'object' && entries[0].file !== undefined) {
            // Prefer same-file match
            const match = entries.find(e => e.file === contextFile);
            if (match) return match.parents;
            // A file that declares the class itself without a base clause
            // names no parents (fix #390): a same-name class elsewhere
            // (another package's `ListTest extends TestCase`) is a different
            // class. Only partial types gather bases from other files, and a
            // C/C++ declaration may be a forward declaration of a class
            // defined in another file.
            if (contextFile && lazyClassIdentityModule().fileDeclaresClass(this, className, contextFile)) return null;

            // Try imported file
            if (contextFile) {
                const imports = this.importGraph.get(contextFile);
                if (imports) {
                    const imported = entries.find(e => imports.has(e.file));
                    if (imported) return imported.parents;
                }
            }

            // Fallback to first entry
            return entries[0].parents;
        }

        // Old format (cache compat): plain array of parent names
        return entries;
    }

    /**
     * Def-exact inheritance parents (fix #300): resolve parents for ONE
     * specific class definition by (file, startLine). Same-name classes in
     * one file (function-local test classes) carry different parents; the
     * file-granular lookup above conflates them. Returns null when no entry
     * matches — for a known def that means it extends nothing (entries are
     * only recorded for extends-bearing defs), which callers must treat as
     * "no parents", never fall back to a sibling def's edges.
     * @param {string} className
     * @param {string} contextFile
     * @param {number} defStartLine
     * @returns {string[]|null}
     */
    _getInheritanceParentsAt(className, contextFile, defStartLine) {
        const entries = this.extendsGraph.get(className);
        if (!entries || entries.length === 0) return null;
        if (typeof entries[0] !== 'object' || entries[0].file === undefined) return null;
        const match = entries.find(e => e.file === contextFile &&
            e.startLine === defStartLine);
        return match ? match.parents : null;
    }

    /**
     * Resolve which file a class is defined in, preferring contextFile.
     * Used during inheritance BFS to find grandparent chains.
     * @param {string} className - Class name to resolve
     * @param {string} contextFile - Preferred file (e.g., child's file)
     * @returns {string|null} Resolved file path
     */
    _resolveClassFile(className, contextFile) {
        const memo = this._opMemo('resolveClassFile');
        if (!memo) return this._resolveClassFileUncached(className, contextFile);
        const key = `${className}\0${contextFile}`;
        let file = memo.get(key);
        if (file === undefined) {
            file = this._resolveClassFileUncached(className, contextFile);
            memo.set(key, file);
        }
        return file;
    }

    /**
     * A memo for the current operation (fix #382), or null outside one. Only
     * for values that are pure functions of the index, which an operation
     * never changes.
     */
    _opMemo(key, make) {
        const memos = this._opMemos;
        if (!memos) return null;
        let memo = memos.get(key);
        if (!memo) {
            memo = make ? make() : new Map();
            memos.set(key, memo);
        }
        return memo;
    }

    _resolveClassFileUncached(className, contextFile) {
        const symbols = this.symbols.get(className);
        if (!symbols) return contextFile;
        const classSymbols = symbols.filter(s =>
            ['class', 'interface', 'struct', 'trait'].includes(s.type));
        if (classSymbols.length === 0) return contextFile;
        // Prefer same file as context
        if (classSymbols.some(s => s.file === contextFile)) return contextFile;
        // Prefer imported
        if (contextFile) {
            const imports = this.importGraph.get(contextFile);
            if (imports) {
                const imported = classSymbols.find(s => imports.has(s.file));
                if (imported) return imported.file;
            }
        }
        return classSymbols[0].file;
    }


    // ========================================================================
    // QUERY METHODS
    // ========================================================================

    /**
     * Check if a file path matches filter criteria
     * @param {string} filePath - File path to check
     * @param {object} filters - { exclude: string[], in: string }
     * @returns {boolean} True if file passes filters
     */
    matchesFilters(filePath, filters = {}) {
        // Check exclusions (patterns like 'test', 'mock', 'spec')
        // Requires the pattern to be bounded on BOTH sides by path separators (/, ., _, -)
        // or start/end of string, with optional plural 's' suffix.
        // e.g. 'test' matches 'tests/', 'test_foo', '_test.', but NOT 'backtester' or 'contest'
        // e.g. 'spec' matches 'spec/', 'file.spec.js', but NOT 'spectrum' or 'inspector'
        if (filters.exclude && filters.exclude.length > 0) {
            const lowerPath = filePath.toLowerCase();
            for (const pattern of filters.exclude) {
                const lowerPattern = pattern.toLowerCase();
                // A trailing slash selects a literal directory path. The
                // slash is already its right boundary. Requiring another
                // separator after it silently included tests/example.js.
                if (lowerPattern.endsWith('/')) {
                    const relative = path.isAbsolute(filePath)
                        ? path.relative(this.root, filePath).toLowerCase() : lowerPath;
                    const candidate = path.sep === '/' ? relative : relative.split(path.sep).join('/');
                    if (lowerPattern.startsWith('./')
                        ? candidate.startsWith(lowerPattern.slice(2))
                        : candidate.startsWith(lowerPattern) || candidate.includes('/' + lowerPattern)) return false;
                    continue;
                }
                if (lowerPattern === 'test files') {
                    const rp = path.isAbsolute(filePath) ? path.relative(this.root, filePath) : filePath;
                    if (require('./shared').isTestPath(rp)) return false;
                    continue;
                }
                let regex = this._excludeRegexCache?.get(lowerPattern);
                if (!regex) {
                    const escaped = lowerPattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    regex = new RegExp(`(^|[/._\\-])${escaped}s?([/._\\-]|$)`);
                    if (!this._excludeRegexCache) this._excludeRegexCache = new Map();
                    this._excludeRegexCache.set(lowerPattern, regex);
                }
                if (regex.test(lowerPath)) {
                    return false;
                }
            }
        }

        // Check inclusion (directory or file path)
        if (filters.in) {
            const inPattern = filters.in.replace(/\/$/, ''); // strip trailing slash
            // '.' means current directory = entire project, always matches
            if (inPattern === '.') return true;
            // Detect if pattern looks like a file path (has an extension)
            const looksLikeFile = /\.\w+$/.test(inPattern);
            if (looksLikeFile) {
                // File path matching: exact match or suffix match
                // e.g. --in=tools/analyzer.py matches "tools/analyzer.py"
                // e.g. --in=analyzer.py matches "tools/analyzer.py"
                if (!(filePath === inPattern || filePath.endsWith('/' + inPattern))) {
                    return false;
                }
            } else {
                // Directory matching: path-boundary-aware
                // e.g. --in=src matches "src/foo.js" and "lib/src/foo.js" but NOT "my-src-backup/foo.js"
                if (!(filePath.startsWith(inPattern + '/') || filePath.includes('/' + inPattern + '/'))) {
                    return false;
                }
            }
        }

        return true;
    }

    /**
     * Calculate fuzzy match score (higher = better match)
     * Prefers: exact match > prefix match > camelCase match > substring match
     */
    fuzzyScore(query, target) {
        const lowerQuery = query.toLowerCase();
        const lowerTarget = target.toLowerCase();

        // Exact match
        if (target === query) return 1000;
        if (lowerTarget === lowerQuery) return 900;

        // Prefix match (handleReq -> handleRequest)
        if (lowerTarget.startsWith(lowerQuery)) return 800 + (query.length / target.length) * 100;

        // CamelCase match (hR -> handleRequest)
        const camelParts = target.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(' ');
        const queryParts = query.toLowerCase();
        let camelMatch = true;
        let partIndex = 0;
        for (const char of queryParts) {
            while (partIndex < camelParts.length && !camelParts[partIndex].startsWith(char)) {
                partIndex++;
            }
            if (partIndex >= camelParts.length) {
                camelMatch = false;
                break;
            }
            partIndex++;
        }
        if (camelMatch && query.length >= 2) return 600;

        // Substring match
        if (lowerTarget.includes(lowerQuery)) return 400 + (query.length / target.length) * 100;

        // Word boundary match (parse -> parseFile, fileParse)
        const words = target.split(/(?=[A-Z])|_|-/).map(w => w.toLowerCase());
        if (words.some(w => w.startsWith(lowerQuery))) return 300;

        return 0;
    }

    /**
     * Find symbol by name with disambiguation
     *
     * @param {string} name - Symbol name to find
     * @param {object} options - { file, prefer, exact, exclude, in }
     * @returns {Array} Matching symbols with usage counts
     */

    /**
     * Resolve a symbol name to the best matching definition.
     * Centralized selection logic used by all commands for consistency.
     *
     * Priority order:
     * 1. Filter by --file if specified
     * 2. Prefer class/struct/interface/type over functions/constructors
     * 3. Prefer non-test file definitions over test files
     * 4. Prefer higher usage count
     *
     * @param {string} name - Symbol name
     * @param {object} [options] - { file }
     * @returns {{ def: object|null, definitions: Array, warnings: Array }}
     */
    resolveSymbol(name, options = {}) {
        let definitions = this.symbols.get(name) || [];
        if (definitions.length === 0) {
            return { def: null, definitions: [], warnings: [] };
        }

        // A diff can pin a free function that shares a line with a method.
        // An omitted public class filter still means any owner.
        if (options._ownerless) {
            definitions = definitions.filter(d => !d.className);
        } else if (options.className) {
            const filtered = definitions.filter(d => d.className === options.className);
            if (filtered.length > 0) {
                definitions = filtered;
            }
        }

        // Filter by file if specified
        if (options.file) {
            const resolvedFile = this.resolveFilePathForQuery(options.file);
            const filtered = typeof resolvedFile === 'string'
                ? definitions.filter(d => d.file === resolvedFile)
                : definitions.filter(d =>
                    d.relativePath && d.relativePath.includes(options.file));
            if (filtered.length > 0) {
                definitions = filtered;
            }
        }

        // Filter by exact startLine when a handle was supplied. This pins
        // the resolution to one specific definition — no ambiguity allowed.
        if (options.line != null && options.line !== '') {
            const exactLine = Number(options.line);
            if (Number.isFinite(exactLine)) {
                // A line is an exact identity pin, never a ranking hint.
                // An unsatisfied pin must not fall back to another definition.
                definitions = definitions.filter(d =>
                    d.startLine === exactLine || d.nameLine === exactLine);
            }
        }
        if (definitions.length === 0) {
            return { def: null, definitions: [], warnings: [] };
        }

        // Score each definition for selection
        const typeOrder = new Set([
            'class', 'struct', 'interface', 'type', 'impl', 'enum', 'record',
        ]);
        const { isTestPath, CALLABLE_SYMBOL_KINDS } = require('./shared');
        const scored = definitions.map(d => {
            let score = 0;
            const rp = d.relativePath || '';
            // Prefer class/struct/interface types (+1000)
            if (typeOrder.has(d.type)) score += 1000;
            // BUG-M4: deprioritize test files (-500). Combine the filename-pattern
            // detector with the path-segment detector so `about` agrees with `find`'s
            // exclusion logic (e.g. `test/agent-benchmark.js` is treated as a test).
            if (isTestFile(rp, detectLanguage(d.file)) || isTestPath(rp)) {
                score -= 500;
            }
            // Deprioritize examples/docs/vendor directories (-300)
            if (/^(examples?|docs?|vendor|third[_-]?party|benchmarks?|samples?)\//i.test(rp)) {
                score -= 300;
            }
            // Deprioritize auto-generated files (client-gen, protobuf, etc.)
            // Light penalty (-100): generated code checked into the repo is often
            // first-class API surface (Go client-gen, Java GRPC stubs), so prefer
            // hand-written code but don't bury generated definitions.
            const fileEntry = this.files.get(d.file);
            if (fileEntry?.isGenerated) {
                score -= 100;
            }
            // Boost lib/src/core/internal directories (+200)
            if (/^(lib|src|core|internal|pkg|crates)\//i.test(rp)) {
                score += 200;
            }
            // Deprioritize type-only overload signatures (TypeScript function_signature)
            if (d.isSignature) score -= 200;
            // Prefer larger function bodies (implementation over overload signature)
            // Only for functions — not for class-level types (struct vs impl).
            // Same-named METHODS keep tying here on purpose: widening this to
            // every callable kind reshuffled method-vs-method picks project-wide
            // (httpx `send`), which is not the fix #343 defect.
            if (d.startLine && d.endLine && d.type === 'function') {
                score += Math.min(d.endLine - d.startLine, 100);
            }
            // Fix #343: a bare name denotes the CALLABLE when a field shares it.
            // A Rust/Go/Java method used to tie with a same-named field (the
            // builder idiom: `heap_limit` field + `heap_limit(&mut self)` setter)
            // and lose on file order, so `impact heap_limit` answered 0 call
            // sites against the field while the setter had 10 confirmed callers.
            // Callable kinds tie among themselves as before; only the
            // callable-vs-field tie is decided (a zero-line Java getter too).
            if (CALLABLE_SYMBOL_KINDS.has(d.type)) score += 25;
            // Prefer shallower paths (fewer directory levels = more central to project)
            // Max bonus 50 for root-level files, decreasing with depth
            const depth = (rp.match(/\//g) || []).length;
            score += Math.max(0, 50 - depth * 10);
            return { def: d, score };
        });

        // Sort by score descending, then by index order for stability
        scored.sort((a, b) => b.score - a.score);

        // Tiebreaker: when top candidates have equal score, prefer by import popularity
        // (how many files import the candidate's file), then by usage count
        if (scored.length > 1 && scored[0].score === scored[1].score) {
            const tiedScore = scored[0].score;
            const tiedCandidates = scored.filter(s => s.score === tiedScore);

            // Count how many files import each candidate's file (import popularity)
            // For Go, count importers of any file in the same directory (same package)
            for (const candidate of tiedCandidates) {
                let importerCount = 0;
                for (const [, importedFiles] of this.importGraph) {
                    if (importedFiles.has(candidate.def.file)) {
                        importerCount++;
                    }
                }
                // For Go, also count importers of sibling files (same package)
                const candidateEntry = this.files.get(candidate.def.file);
                if (langTraits(candidateEntry?.language)?.packageScope === 'directory') {
                    const candidateDir = path.dirname(candidate.def.file);
                    for (const [, importedFiles] of this.importGraph) {
                        for (const imp of importedFiles) {
                            if (imp !== candidate.def.file && path.dirname(imp) === candidateDir) {
                                importerCount++;
                                break; // count each importer once
                            }
                        }
                    }
                }
                candidate.importerCount = importerCount;
            }
            // Sort by import popularity (cheap — no file reads needed)
            // Skip usage count (expensive) — import popularity is a strong enough signal
            tiedCandidates.sort((a, b) => b.importerCount - a.importerCount);
            // Rebuild scored array: sorted tied candidates first, then rest
            const rest = scored.filter(s => s.score !== tiedScore);
            scored.length = 0;
            scored.push(...tiedCandidates, ...rest);
        }

        const def = scored[0].def;

        // Build warnings
        const warnings = [];
        if (definitions.length > 1) {
            const others = definitions.filter(d => d !== def);
            const shown = others.slice(0, 5);
            const extra = others.length - shown.length;
            const alsoIn = shown.map(d => `${d.relativePath}:${d.startLine}`).join(', ');
            const suffix = extra > 0 ? `, and ${extra} more` : '';
            // file= can only disambiguate when the alternatives live in other
            // files (fix #246: same-file collisions — a standalone fn and a
            // same-name method — need a line or class pin instead).
            const allSameFile = others.every(d => d.relativePath === def.relativePath);
            const hint = allSameFile
                ? 'Use line= or class_name= to disambiguate.'
                : 'Use file= to disambiguate.';
            warnings.push({
                type: 'ambiguous',
                message: `Found ${definitions.length} definitions for "${name}". Using ${def.relativePath}:${def.startLine}. Also in: ${alsoIn}${suffix}. ${hint}`,
                alternatives: others.map(d => ({
                    file: d.relativePath,
                    line: d.startLine
                }))
            });
        }

        return { def, definitions, warnings };
    }

    find(name, options) { return searchModule.find(this, name, options); }

    _applyFindFilters(matches, options) { return searchModule._applyFindFilters(this, matches, options); }


    /**
     * Count usages of a specific symbol (not just by name)
     * Only counts usages in files that could reference this specific definition
     * @param {object} symbol - Symbol with file, name, etc.
     * @returns {object} { total, calls, definitions, imports, references }
     */
    countSymbolUsages(symbol, options = {}) {
        const name = symbol.name;
        const defFile = symbol.file;

        // Fast path: use callee index + import graph for counting (no file reads)
        // This is an approximation — counts files containing calls, not individual call sites.
        // Use options.detailed = true for exact per-call-site counting via AST.
        if (!options.detailed) {
            // Ensure callee index is built (lazy, reused across operations)
            if (!this.calleeIndex) this.buildCalleeIndex();
            const hasFilters = options.exclude && options.exclude.length > 0;

            // Per-operation memo of the whole fast-path result: the callee
            // tiebreaker (findCallees priority 6) and reachability BFS ask
            // for the same (name, defFile) totals thousands of times per
            // walk. Result objects are read-only by contract.
            const memoKey = !hasFilters && this._opUsageTotalsCache
                ? `${name}\0${defFile}` : null;
            if (memoKey) {
                const hit = this._opUsageTotalsCache.get(memoKey);
                if (hit) return hit;
            }

            // Pre-compute which files can reference THIS specific definition
            const importersSet = this.exportGraph.get(defFile) || new Set();
            const defEntry = this.files.get(defFile);
            const isDirectoryScope = langTraits(defEntry?.language)?.packageScope === 'directory';
            const defDir = isDirectoryScope ? path.dirname(defFile) : null;

            // Count calls from callee index, filtered per-definition.
            // Use per-operation cache to avoid re-iterating getCachedCalls for the same name
            // (e.g., `find Run` with 268 definitions sharing the name "Run").
            let perFileCallCounts;
            if (this._opCallsCountCache && this._opCallsCountCache.has(name)) {
                perFileCallCounts = this._opCallsCountCache.get(name);
            } else {
                perFileCallCounts = new Map();
                const calleeFiles = this.calleeIndex.get(name);
                if (calleeFiles) {
                    const { getCachedCalls } = require('./callers');
                    for (const fp of calleeFiles) {
                        const fileCalls = getCachedCalls(this, fp);
                        if (!fileCalls) continue;
                        let fileCount = 0;
                        for (const c of fileCalls) {
                            if (c.name === name || c.resolvedName === name ||
                                (c.resolvedNames && c.resolvedNames.includes(name))) {
                                fileCount++;
                            }
                        }
                        if (fileCount > 0) perFileCallCounts.set(fp, fileCount);
                    }
                }
                if (this._opCallsCountCache) {
                    this._opCallsCountCache.set(name, perFileCallCounts);
                }
            }

            // Sum calls only from files that can reference THIS definition
            let calls = 0;
            for (const [fp, count] of perFileCallCounts) {
                if (hasFilters) {
                    const fe = this.files.get(fp);
                    if (fe && !this.matchesFilters(fe.relativePath, { exclude: options.exclude })) continue;
                }
                // Per-definition filtering for directory-scoped languages (Go/Java/Rust):
                // only count calls from files that import from defFile, are in the same
                // package, or are the definition file itself. For structural type systems
                // (JS/TS/Python), skip this filter — method calls can come from files
                // without import relationships (objects passed as parameters, etc.)
                if (isDirectoryScope && fp !== defFile && !importersSet.has(fp)) {
                    if (path.dirname(fp) !== defDir) continue;
                }
                calls += count;
            }

            // Count definitions from symbol table
            const defs = this.symbols.get(name) || [];
            let definitions = defs.length;
            if (hasFilters) {
                definitions = defs.filter(d =>
                    this.matchesFilters(d.relativePath, { exclude: options.exclude })
                ).length;
            }

            // Count imports from import graph (files that import from defFile and use this name)
            let imports = 0;
            for (const importer of importersSet) {
                const fe = this.files.get(importer);
                if (!fe) continue;
                if (hasFilters && !this.matchesFilters(fe.relativePath, { exclude: options.exclude })) continue;
                // Check if this file's importNames reference our symbol
                if (fe.importNames && fe.importNames.includes(name)) {
                    imports++;
                }
            }
            // Same-package: files in same directory don't need imports to
            // reference symbols. dirToFiles is canonical-ordered — same
            // iteration order as the full index scan it replaces.
            if (isDirectoryScope) {
                const pkgDir = defDir;
                for (const fp of this.dirToFiles?.get(pkgDir) || []) {
                    if (fp === defFile || !fp.endsWith('.go')) continue;
                    const fe = this.files.get(fp);
                    if (!fe) continue;
                    if (hasFilters && !this.matchesFilters(fe.relativePath, { exclude: options.exclude })) continue;
                    // Check if already counted as importer
                    if (importersSet.has(fp)) continue;
                    // Check callee index for actual calls from this file
                    if (perFileCallCounts.has(fp)) {
                        // Already counted in calls — don't double-count
                        continue;
                    }
                    // Check if this same-package file has text references to the symbol
                    if (fe.importNames && fe.importNames.includes(name)) {
                        imports++;
                    }
                }
            }

            const total = calls + definitions + imports;
            const result = {
                total,
                calls,
                definitions,
                imports,
                references: 0,
                complete: false,
                countKind: 'fast-disambiguation-excludes-references',
            };
            if (memoKey) this._opUsageTotalsCache.set(memoKey, result);
            return result;
        }

        // Detailed path: full AST-based counting (original algorithm)
        // Note: no 'g' flag - we only need to test for presence per line
        const regex = literalNameRegex(name);

        // Get files that could reference this symbol:
        // 1. The file where it's defined
        // 2. Files that import from the definition file
        // 3. Transitively: files that import from re-exporters of this symbol
        // 4. Go: all files in the same package directory (same-package references need no import)
        const relevantFiles = new Set([defFile]);
        const queue = [defFile];

        // Same-package: add all files in the same directory (Go package scope)
        const defEntry = this.files.get(defFile);
        if (langTraits(defEntry?.language)?.packageScope === 'directory') {
            const pkgDir = path.dirname(defFile);
            const siblings = this.dirToFiles?.get(pkgDir) || [];
            for (const fp of siblings) {
                if (fp !== defFile) {
                    relevantFiles.add(fp);
                }
            }
        }

        while (queue.length > 0) {
            const file = queue.pop();
            const importersArr = this.exportGraph.get(file) || new Set();
            for (const importer of importersArr) {
                if (!relevantFiles.has(importer)) {
                    relevantFiles.add(importer);
                    // If this importer re-exports the symbol, follow its importers too
                    const importerEntry = this.files.get(importer);
                    if (importerEntry && importerEntry.exports && importerEntry.exports.includes(name)) {
                        queue.push(importer);
                    }
                }
            }
        }

        // For methods (symbols with className), objects can be passed as parameters
        // to files with no import relationship to the definition file.
        // Expand to all project files that mention the name (fast text pre-check).
        if (symbol.className) {
            for (const filePath of this.files.keys()) {
                if (relevantFiles.has(filePath)) continue;
                try {
                    const content = this._readFile(filePath);
                    if (content.includes(name)) {
                        relevantFiles.add(filePath);
                    }
                } catch (e) { /* skip unreadable */ }
            }
        }

        let calls = 0;
        let definitions = 0;
        let imports = 0;
        let references = 0;

        const hasExclude = options.exclude && options.exclude.length > 0;
        for (const filePath of relevantFiles) {
            const fileEntry = this.files.get(filePath);
            if (!fileEntry) continue;
            // Apply exclude filters (e.g., test file exclusion)
            if (hasExclude && !this.matchesFilters(fileEntry.relativePath, { exclude: options.exclude })) continue;

            try {
                // Try AST-based counting first (with per-operation cache)
                const astUsages = this._getCachedUsages(filePath, name);
                if (astUsages !== null) {
                    // Deduplicate same-line same-type entries (e.g., `name: obj.name` has two AST nodes)
                    const seen = new Set();
                    for (const u of astUsages) {
                        const key = `${filePath}:${u.line}:${u.usageType}`;
                        if (seen.has(key)) continue;
                        seen.add(key);
                        switch (u.usageType) {
                            case 'call': calls++; break;
                            case 'definition': definitions++; break;
                            case 'import': imports++; break;
                            default: references++; break;
                        }
                    }
                    continue; // Skip to next file
                }

                // Fallback: count regex matches as references (unsupported language)
                const content = this._readFile(filePath);
                const lines = content.split('\n');
                lines.forEach((line) => {
                    if (regex.test(line)) {
                        references++;
                    }
                });
            } catch (e) {
                // Skip unreadable files
            }
        }

        return {
            total: calls + definitions + imports + references,
            calls,
            definitions,
            imports,
            references,
            complete: true,
            countKind: 'detailed-ast-usages',
        };
    }

    /**
     * Find all usages of a symbol grouped by type
     *
     * @param {string} name - Symbol name
     * @param {object} options - { codeOnly, context, exclude, in }
     * @returns {Array} Usages grouped as definitions, calls, imports, references
     */
    usages(name, options) { return searchModule.usages(this, name, options); }

    /**
     * Find methods that belong to a class/struct/type
     * Works for:
     * - Go: methods with receiver field (e.g., receiver: "*TypeName")
     * - Python/Java: methods with className field
     * - Rust: impl methods with receiver field
     * @param {string} typeName - The class/struct/interface name
     * @returns {Array} Methods belonging to this type
     */
    findMethodsForType(typeName, definition = null) {
        const methods = [];
        // Match both "TypeName" and "*TypeName" receivers (for Go/Rust pointer receivers)
        const baseTypeName = typeName.replace(/^\*/, '');

        const targetLanguage = definition?.file
            ? this.files.get(definition.file)?.language : null;
        const targetNamespace = definition?.namespace || null;
        const targetDir = definition?.file ? path.dirname(definition.file) : null;
        const sameCompilerType = symbol => {
            if (!definition || !targetLanguage) return true;
            const language = this.files.get(symbol.file)?.language;
            if (language !== targetLanguage) return false;
            if (['javascript', 'typescript', 'tsx', 'python', 'html']
                .includes(targetLanguage)) return symbol.file === definition.file;
            if (targetLanguage === 'go') return path.dirname(symbol.file) === targetDir;
            if (targetLanguage === 'java' || targetLanguage === 'csharp') {
                return (symbol.namespace || null) === targetNamespace;
            }
            if (targetLanguage === 'c' || targetLanguage === 'cpp') {
                if (symbol.file === definition.file) return true;
                const reachable = (from, to) => {
                    const queue = [from];
                    const seen = new Set(queue);
                    for (let depth = 0; queue.length > 0 && depth < 16; depth++) {
                        const current = queue.shift();
                        for (const imported of this.importGraph.get(current) || []) {
                            if (imported === to) return true;
                            if (!seen.has(imported)) {
                                seen.add(imported);
                                queue.push(imported);
                            }
                        }
                    }
                    return false;
                };
                return reachable(symbol.file, definition.file) ||
                    reachable(definition.file, symbol.file);
            }
            if (targetLanguage === 'rust') {
                const typeDefs = (this.symbols.get(baseTypeName) || []).filter(candidate =>
                    ['struct', 'enum', 'trait', 'type'].includes(candidate.type));
                return typeDefs.length === 1 || symbol.file === definition.file;
            }
            return symbol.file === definition.file;
        };

        // A member declared in another same-name type's body (a
        // function-local class beside its module-level namesake, C#
        // `Outcome` beside `Outcome<T>`) is not this type's (fix #389).
        const { ownerDefinitionOf, classKeyOf } = lazyClassIdentityModule();
        const typeKey = definition && definition.name === baseTypeName ? classKeyOf(this, definition) : null;
        const ownedHere = symbol => {
            if (!typeKey) return true;
            const owner = ownerDefinitionOf(this, symbol);
            return !owner || classKeyOf(this, owner) === typeKey;
        };

        for (const [, symbols] of this.symbols) {
            for (const symbol of symbols) {
                // Skip non-method types (fields, properties, etc.)
                if (symbol.type === 'field' || symbol.type === 'property') {
                    continue;
                }
                // Check Go/Rust-style receiver (e.g., func (r *Router) Method())
                // Also matches Rust associated functions (have receiver but isMethod=false)
                const receiverMatch = !!symbol.receiver &&
                    symbol.receiver.replace(/^\*/, '') === baseTypeName;
                // Check Python/Java/JS-style className (class members)
                // Must be a method type, not just any symbol with className
                const classMatch = symbol.className === baseTypeName &&
                    (symbol.isMethod || symbol.type === 'method' || symbol.type === 'constructor');
                // Ownership is resolved for members of the name only.
                if ((!receiverMatch && !classMatch) || !ownedHere(symbol)) continue;
                if (receiverMatch && sameCompilerType(symbol)) {
                    methods.push(symbol);
                    continue;
                }
                if (classMatch && sameCompilerType(symbol)) {
                    methods.push(symbol);
                    continue;
                }
            }
        }

        // Sort by file then line
        methods.sort((a, b) => {
            if (a.relativePath !== b.relativePath) return codeUnitCompare(a.relativePath, b.relativePath);
            return a.startLine - b.startLine;
        });

        return methods;
    }

    /**
     * Get context for a symbol (callers + callees)
     */
    context(name, options) { return analysisModule.context(this, name, options); }

    /** Get cached call sites for a file, with mtime/hash validation */
    getCachedCalls(filePath, options) { return callersModule.getCachedCalls(this, filePath, options); }

    /** Find all callers of a function using AST-based detection */
    findCallers(name, options) { return callersModule.findCallers(this, name, options); }

    /**
     * Check if a name appears inside a string literal using AST
     * @param {string} content - Full file content
     * @param {number} lineNum - 1-indexed line number
     * @param {string} line - Line content
     * @param {string} name - Name to check
     * @param {string} filePath - File path for language detection
     * @returns {boolean} true if ALL occurrences of name are inside strings
     */
    isInsideStringAST(content, lineNum, line, name, filePath) {
        const language = detectLanguage(filePath, this.root);
        if (!language) {
            return false; // Unsupported language - assume not inside string
        }

        try {
            const parser = getParser(language);
            if (!parser) {
                return false;
            }

            const tree = safeParse(parser, content);
            if (!tree) return false;

            // Find all occurrences of name in the line
            const nameRegex = new RegExp('(?<![a-zA-Z0-9_$])' + escapeRegExp(name) + '(?![a-zA-Z0-9_$])', 'g');
            let match;

            while ((match = nameRegex.exec(line)) !== null) {
                const column = match.index;
                const tokenType = getTokenTypeAtPosition(tree.rootNode, lineNum, column);

                // If this occurrence is NOT in a string, the name appears in code
                if (tokenType !== 'string') {
                    return false;
                }
            }

            // All occurrences were inside strings (or no occurrences found)
            return true;
        } catch (e) {
            return false; // On error, assume not inside string
        }
    }

    /** Find all functions called by a function using AST-based detection */
    findCallees(def, options) { return callersModule.findCallees(this, def, options); }

    /**
     * Calculate dependency weight based on usage
     */
    calculateWeight(callCount) {
        if (callCount >= 10) return 'core';
        if (callCount >= 3) return 'regular';
        if (callCount === 1) return 'utility';
        return 'normal';
    }

    /** Smart extraction: function + dependencies */
    smart(name, options) { return analysisModule.smart(this, name, options); }

    // ========================================================================
    // HELPER METHODS
    // ========================================================================

    /**
     * Get the predominant language of the project (cached).
     * Returns 'go', 'javascript', etc. if >80% of files are that language.
     */
    _getPredominantLanguage() {
        if (this._predominantLang !== undefined) return this._predominantLang;
        const counts = {};
        for (const [, fe] of this.files) {
            counts[fe.language] = (counts[fe.language] || 0) + 1;
        }
        const total = this.files.size;
        for (const [lang, count] of Object.entries(counts)) {
            if (count / total > 0.8) {
                this._predominantLang = lang;
                return lang;
            }
        }
        this._predominantLang = null;
        return null;
    }

    /**
     * Get line content from a file
     */
    getLineContent(filePath, lineNum) {
        try {
            // Within an operation the file's split lines are shared, so a
            // line is one lookup instead of a scan from the file's start
            // (fix #436: value bands read thousands of lines of one file).
            if (this._opLinesCache) {
                const lines = this._getFileLines(filePath);
                const at = lineNum >= 1 ? Math.ceil(lineNum) - 1 : 0;
                return at < lines.length ? lines[at] : '';
            }
            const content = this._readFile(filePath);
            // Find the Nth line without splitting the entire file
            let start = 0;
            for (let i = 1; i < lineNum; i++) {
                start = content.indexOf('\n', start) + 1;
                if (start === 0) return '';
            }
            const end = content.indexOf('\n', start);
            return end === -1 ? content.slice(start) : content.slice(start, end);
        } catch (e) {
            return '';
        }
    }

    /**
     * Extract code for a symbol
     */
    extractCode(symbol) {
        try {
            const content = this._readFile(symbol.file);
            const lines = content.split('\n');
            const extracted = lines.slice(symbol.startLine - 1, symbol.endLine);
            cleanHtmlScriptTags(extracted, detectLanguage(symbol.file), content, symbol);
            return extracted.join('\n');
        } catch (e) {
            // Expected: file may have been deleted or become unreadable since indexing.
            // Return empty string rather than crashing.
            return '';
        }
    }

    /**
     * Format a signature for display
     */
    formatSignature(def) {
        const parts = [];
        if (def.modifiers && def.modifiers.length) {
            parts.push(def.modifiers.join(' '));
        }
        parts.push(def.name);
        const dataMember = def.type === 'field' || def.type === 'state' ||
            def.memberType === 'field' || def.memberType === 'property';
        if (dataMember) {
            const declaredType = def.fieldType || def.returnType;
            if (declaredType) {
                parts.push(`: ${String(declaredType).replace(/\s+/g, ' ').trim()}`);
            }
            return parts.join(' ');
        }
        if (def.type === 'macro' && def.functionLike === false) {
            return parts.join(' ');
        }
        if (def.params !== undefined) {
            // Prefer typed rendering when paramTypes/paramsStructured carry annotations
            const { renderTypedParams } = require('./output/shared');
            const typed = renderTypedParams(def);
            // Zero-param functions render `()` — some parsers store the '...'
            // placeholder for EMPTY lists, which reads as unknown/variadic.
            const noParams = Array.isArray(def.paramsStructured) && def.paramsStructured.length === 0;
            parts.push(`(${typed != null ? typed : (noParams ? '' : def.params)})`);
        }
        if (def.returnType) {
            parts.push(`: ${String(def.returnType).replace(/\s+/g, ' ').trim()}`);
        }
        return parts.join(' ');
    }

    /**
     * Classify a usage as call, import, definition, or reference using AST
     * @param {string} content - File content
     * @param {number} lineNum - 1-indexed line number
     * @param {string} name - Symbol name
     * @param {string} filePath - File path for language detection
     * @returns {string} 'call', 'import', 'definition', or 'reference'
     */
    classifyUsageAST(content, lineNum, name, filePath) {
        const language = detectLanguage(filePath, this.root);
        if (!language) {
            return null; // Signal to use fallback
        }

        const langModule = getLanguageAdapter(language);
        if (!langModule || typeof langModule.findUsagesInCode !== 'function') {
            return null;
        }

        try {
            const parser = getParser(language);
            if (!parser) {
                return null;
            }

            const usages = langModule.findUsagesInCode(content, name, parser);

            // Find usage at this line
            const usage = usages.find(u => u.line === lineNum);
            if (usage) {
                return usage.usageType;
            }

            return 'reference'; // Default if not found
        } catch (e) {
            return null;
        }
    }

    /**
     * True when the AST node at (line, column) is an identifier token — code
     * the usage scan saw (and may have deliberately dropped), as opposed to
     * JSX children, HTML markup, or other non-code text (fix #350).
     */
    isIdentifierAtPosition(content, lineNum, column, filePath, name) {
        const language = detectLanguage(filePath, this.root);
        if (!language) return false;
        try {
            const tree = this._getParsedTree(filePath, content, language) ||
                safeParse(getParser(language), content);
            if (!tree) return false;
            const node = tree.rootNode.descendantForPosition({ row: lineNum - 1, column });
            if (!node || !/identifier|^name$|^word$/.test(node.type)) return false;
            // fix #352: the identifier node must BE the name — a hyphenated JSX
            // attribute (`data-cell-state`) is one property_identifier whose
            // text merely contains `cell`; the ACCOUNT counts that line as
            // other-text, so usages must list it (the #350 equality).
            return node.text === name;
        } catch (e) {
            return false;
        }
    }

    /**
     * Check if a position in code is inside a comment or string using AST
     * @param {string} content - File content
     * @param {number} lineNum - 1-indexed line number
     * @param {number} column - 0-indexed column
     * @param {string} filePath - File path (for language detection)
     * @returns {boolean}
     */
    isCommentOrStringAtPosition(content, lineNum, column, filePath) {
        const language = detectLanguage(filePath, this.root);
        if (!language) {
            return false; // Can't determine, assume code
        }

        try {
            const parser = getParser(language);
            if (!parser) {
                return false;
            }

            // The operation's shared tree when one is active (fix #365): a
            // rename plan parses the same large files for its own edits.
            const tree = (this.files.has(filePath) &&
                this._getParsedTree(filePath, content, language)) ||
                safeParse(parser, content);
            if (!tree) return false;
            const tokenType = getTokenTypeAtPosition(tree.rootNode, lineNum, column);
            return tokenType === 'comment' || tokenType === 'string';
        } catch (e) {
            return false; // On error, assume code
        }
    }

    /**
     * Check if a name is a language keyword
     */
    isKeyword(name, language) {
        if (!LANGUAGE_KEYWORDS) {
            // Initialize on first use — includes both keywords AND builtins
            // to prevent cross-language false positives (e.g. Python set() → JS bundle)
            LANGUAGE_KEYWORDS = {
                javascript: new Set([
                    // Keywords
                    'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break',
                    'continue', 'return', 'function', 'class', 'const', 'let', 'var',
                    'new', 'this', 'super', 'import', 'export', 'default', 'from',
                    'try', 'catch', 'finally', 'throw', 'async', 'await', 'yield',
                    'typeof', 'instanceof', 'in', 'of', 'delete', 'void', 'with',
                    // Global builtins
                    'undefined', 'NaN', 'Infinity', 'globalThis',
                    'parseInt', 'parseFloat', 'isNaN', 'isFinite',
                    'encodeURI', 'decodeURI', 'encodeURIComponent', 'decodeURIComponent',
                    'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
                    'console', 'JSON', 'Math', 'Date', 'RegExp',
                    'Object', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt',
                    'Map', 'Set', 'WeakMap', 'WeakSet', 'WeakRef',
                    'Promise', 'Proxy', 'Reflect',
                    'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError',
                    'URIError', 'EvalError', 'AggregateError',
                    'ArrayBuffer', 'SharedArrayBuffer', 'DataView',
                    'Int8Array', 'Uint8Array', 'Int16Array', 'Uint16Array',
                    'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array',
                    'BigInt64Array', 'BigUint64Array',
                    'TextEncoder', 'TextDecoder', 'URL', 'URLSearchParams',
                    'fetch', 'Request', 'Response', 'Headers',
                    'atob', 'btoa', 'structuredClone', 'queueMicrotask',
                    'require'
                ]),
                python: new Set([
                    // Keywords
                    'if', 'else', 'elif', 'for', 'while', 'def', 'class', 'return',
                    'import', 'from', 'try', 'except', 'finally', 'raise', 'async',
                    'await', 'yield', 'with', 'as', 'lambda', 'pass', 'break',
                    'continue', 'del', 'global', 'nonlocal', 'assert', 'is', 'not',
                    'and', 'or', 'in', 'True', 'False', 'None', 'self', 'cls',
                    // Type constructors
                    'int', 'float', 'str', 'bool', 'list', 'dict', 'set', 'tuple',
                    'bytes', 'bytearray', 'frozenset', 'complex', 'memoryview',
                    'object', 'type',
                    // Common builtins
                    'print', 'len', 'range', 'abs', 'round', 'min', 'max', 'sum',
                    'sorted', 'reversed', 'enumerate', 'zip', 'map', 'filter',
                    'any', 'all', 'iter', 'next', 'hash', 'id', 'repr', 'format',
                    'chr', 'ord', 'hex', 'oct', 'bin', 'pow', 'divmod',
                    'input', 'open', 'super',
                    // Introspection
                    'isinstance', 'issubclass', 'hasattr', 'getattr', 'setattr',
                    'delattr', 'callable', 'dir', 'vars', 'globals', 'locals', 'help',
                    // Decorators / descriptors
                    'property', 'staticmethod', 'classmethod',
                    // Exception types
                    'Exception', 'BaseException', 'ValueError', 'TypeError',
                    'KeyError', 'IndexError', 'AttributeError', 'RuntimeError',
                    'NotImplementedError', 'StopIteration', 'StopAsyncIteration',
                    'GeneratorExit', 'OSError', 'IOError', 'FileNotFoundError',
                    'FileExistsError', 'PermissionError', 'IsADirectoryError',
                    'ImportError', 'ModuleNotFoundError', 'NameError',
                    'UnboundLocalError', 'ZeroDivisionError', 'OverflowError',
                    'FloatingPointError', 'ArithmeticError', 'LookupError',
                    'RecursionError', 'MemoryError', 'SystemExit',
                    'KeyboardInterrupt', 'AssertionError',
                    'UnicodeError', 'UnicodeDecodeError', 'UnicodeEncodeError',
                    'Warning', 'DeprecationWarning', 'FutureWarning',
                    'UserWarning', 'SyntaxWarning', 'RuntimeWarning',
                    'ConnectionError', 'TimeoutError', 'BrokenPipeError',
                    // Other builtins
                    'NotImplemented', 'Ellipsis', '__import__', '__name__',
                    '__file__', '__doc__', '__all__', '__init__', '__new__',
                    '__del__', '__repr__', '__str__', '__len__', '__iter__'
                ]),
                go: new Set([
                    // Keywords
                    'if', 'else', 'for', 'switch', 'case', 'break', 'continue',
                    'return', 'func', 'type', 'struct', 'interface', 'package',
                    'import', 'go', 'defer', 'select', 'chan', 'map', 'range',
                    'fallthrough', 'goto', 'var', 'const', 'default',
                    // Builtins
                    'append', 'cap', 'close', 'copy', 'delete', 'len', 'make',
                    'new', 'panic', 'recover', 'print', 'println', 'complex',
                    'real', 'imag', 'clear', 'min', 'max',
                    // Builtin types (prevent cross-language matches)
                    'error', 'string', 'bool', 'byte', 'rune',
                    'int', 'int8', 'int16', 'int32', 'int64',
                    'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr',
                    'float32', 'float64', 'complex64', 'complex128',
                    'nil', 'true', 'false', 'iota'
                ]),
                rust: new Set([
                    // Keywords
                    'if', 'else', 'for', 'while', 'loop', 'fn', 'impl', 'pub',
                    'mod', 'use', 'crate', 'self', 'super', 'match', 'unsafe',
                    'move', 'ref', 'mut', 'where', 'let', 'const', 'struct',
                    'enum', 'trait', 'async', 'await', 'return', 'break',
                    'continue', 'type', 'as', 'in', 'dyn', 'static',
                    // Macros (common calls that aren't project functions)
                    'println', 'print', 'eprintln', 'eprint', 'format',
                    'vec', 'panic', 'assert', 'assert_eq', 'assert_ne',
                    'debug_assert', 'debug_assert_eq', 'debug_assert_ne',
                    'todo', 'unimplemented', 'unreachable',
                    'cfg', 'derive', 'include', 'include_str', 'include_bytes',
                    'env', 'concat', 'stringify', 'file', 'line', 'column',
                    // Std prelude types/traits
                    'Some', 'None', 'Ok', 'Err', 'Box', 'Vec', 'String',
                    'Option', 'Result', 'Clone', 'Copy', 'Drop',
                    'Default', 'Debug', 'Display', 'Iterator',
                    'From', 'Into', 'TryFrom', 'TryInto',
                    'AsRef', 'AsMut', 'Deref', 'DerefMut',
                    'Send', 'Sync', 'Sized', 'Unpin',
                    'Fn', 'FnMut', 'FnOnce',
                    'PartialEq', 'Eq', 'PartialOrd', 'Ord', 'Hash'
                ]),
                java: new Set([
                    // Keywords
                    'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break',
                    'continue', 'return', 'class', 'interface', 'enum', 'extends',
                    'implements', 'new', 'this', 'super', 'import', 'package',
                    'try', 'catch', 'finally', 'throw', 'throws', 'abstract',
                    'static', 'final', 'synchronized', 'volatile', 'transient',
                    'native', 'void', 'instanceof', 'default',
                    // Primitive types
                    'boolean', 'byte', 'char', 'short', 'int', 'long',
                    'float', 'double', 'null', 'true', 'false',
                    // java.lang builtins (auto-imported)
                    'System', 'String', 'Object', 'Class', 'Integer', 'Long',
                    'Double', 'Float', 'Boolean', 'Character', 'Byte', 'Short',
                    'Math', 'StringBuilder', 'StringBuffer',
                    'Thread', 'Runnable', 'Throwable',
                    'Exception', 'RuntimeException', 'Error',
                    'NullPointerException', 'IllegalArgumentException',
                    'IllegalStateException', 'IndexOutOfBoundsException',
                    'ClassCastException', 'UnsupportedOperationException',
                    'ArithmeticException', 'SecurityException',
                    'StackOverflowError', 'OutOfMemoryError',
                    'Override', 'Deprecated', 'SuppressWarnings',
                    'FunctionalInterface', 'SafeVarargs',
                    'Iterable', 'Comparable', 'AutoCloseable', 'Cloneable',
                    'Enum', 'Record', 'Void'
                ]),
                c: new Set([
                    'auto', 'break', 'case', 'char', 'const', 'continue',
                    'default', 'do', 'double', 'else', 'enum', 'extern',
                    'float', 'for', 'goto', 'if', 'inline', 'int', 'long',
                    'register', 'restrict', 'return', 'short', 'signed',
                    'sizeof', 'static', 'struct', 'switch', 'typedef', 'union',
                    'unsigned', 'void', 'volatile', 'while', '_Bool',
                    '_Complex', '_Atomic', '_Generic', '_Noreturn',
                    'NULL', 'true', 'false', 'size_t', 'ptrdiff_t',
                    'printf', 'fprintf', 'sprintf', 'snprintf', 'scanf',
                    'malloc', 'calloc', 'realloc', 'free', 'memcpy', 'memmove',
                    'memset', 'strlen', 'strcmp', 'strcpy', 'strncpy',
                    'fopen', 'fclose', 'fread', 'fwrite', 'exit', 'abort',
                ]),
                cpp: new Set([
                    'alignas', 'alignof', 'and', 'and_eq', 'asm', 'auto',
                    'bitand', 'bitor', 'bool', 'break', 'case', 'catch',
                    'char', 'char8_t', 'char16_t', 'char32_t', 'class',
                    'compl', 'concept', 'const', 'consteval', 'constexpr',
                    'constinit', 'const_cast', 'continue', 'co_await',
                    'co_return', 'co_yield', 'decltype', 'default', 'delete',
                    'do', 'double', 'dynamic_cast', 'else', 'enum', 'explicit',
                    'export', 'extern', 'false', 'float', 'for', 'friend',
                    'goto', 'if', 'inline', 'int', 'long', 'mutable',
                    'namespace', 'new', 'noexcept', 'not', 'nullptr',
                    'operator', 'or', 'private', 'protected', 'public',
                    'register', 'reinterpret_cast', 'requires', 'return',
                    'short', 'signed', 'sizeof', 'static', 'static_assert',
                    'static_cast', 'struct', 'switch', 'template', 'this',
                    'thread_local', 'throw', 'true', 'try', 'typedef',
                    'typeid', 'typename', 'union', 'unsigned', 'using',
                    'virtual', 'void', 'volatile', 'wchar_t', 'while',
                    'std', 'string', 'vector', 'map', 'unordered_map', 'set',
                    'unique_ptr', 'shared_ptr', 'weak_ptr', 'optional',
                    'variant', 'tuple', 'move', 'forward', 'make_shared',
                    'make_unique', 'cout', 'cerr', 'cin', 'endl',
                ]),
                csharp: new Set([
                    'abstract', 'as', 'base', 'bool', 'break', 'byte', 'case',
                    'catch', 'char', 'checked', 'class', 'const', 'continue',
                    'decimal', 'default', 'delegate', 'do', 'double', 'else',
                    'enum', 'event', 'explicit', 'extern', 'false', 'finally',
                    'fixed', 'float', 'for', 'foreach', 'goto', 'if',
                    'implicit', 'in', 'int', 'interface', 'internal', 'is',
                    'lock', 'long', 'namespace', 'new', 'null', 'object',
                    'operator', 'out', 'override', 'params', 'private',
                    'protected', 'public', 'readonly', 'record', 'ref',
                    'return', 'sbyte', 'sealed', 'short', 'sizeof',
                    'stackalloc', 'static', 'string', 'struct', 'switch',
                    'this', 'throw', 'true', 'try', 'typeof', 'uint', 'ulong',
                    'unchecked', 'unsafe', 'ushort', 'using', 'virtual',
                    'void', 'volatile', 'while', 'async', 'await', 'var',
                    'dynamic', 'yield', 'Console', 'Math', 'String', 'Object',
                    'Task', 'ValueTask', 'List', 'Dictionary', 'HashSet',
                    'IEnumerable', 'IDisposable', 'Exception',
                ])
            };
            // TypeScript/TSX share JavaScript keywords
            LANGUAGE_KEYWORDS.typescript = LANGUAGE_KEYWORDS.javascript;
            LANGUAGE_KEYWORDS.tsx = LANGUAGE_KEYWORDS.javascript;
        }

        const keywords = LANGUAGE_KEYWORDS[language];
        return keywords ? keywords.has(name) : false;
    }

    /**
     * A file's symbols with this name declared on this line, in file order
     * (fix #375: generated calls look up their parser-given enclosing
     * function; a file with hundreds of generated functions made that a scan
     * per call).
     */
    _symbolsNamedAt(fileEntry, name, startLine) {
        // Keyed by the symbols array itself (replaced whenever a file's
        // symbols are rebuilt) and its length.
        const symbols = fileEntry.symbols;
        let memo = symbolsByNameAndLine.get(symbols);
        if (!memo || memo.length !== symbols.length) {
            const byName = new Map();
            for (const symbol of symbols) {
                const at = `${symbol.name}\0${symbol.startLine}`;
                const list = byName.get(at);
                if (list) list.push(symbol);
                else byName.set(at, [symbol]);
            }
            memo = { length: symbols.length, byName };
            symbolsByNameAndLine.set(symbols, memo);
        }
        return memo.byName.get(`${name}\0${startLine}`) || [];
    }

    /**
     * Find the enclosing function at a line
     * @param {string} filePath - File path
     * @param {number} lineNum - Line number
     * @param {boolean} returnSymbol - If true, return full symbol info instead of just name
     * @returns {string|object|null} Function name, symbol object, or null
     */
    findEnclosingFunction(filePath, lineNum, returnSymbol = false, call = null) {
        const fileEntry = this.files.get(filePath);
        if (!fileEntry) return null;

        // A call generated by a macro expansion (fix #374) shares its line
        // with every function that expansion generated there; the parser's
        // own enclosing function picks among them.
        const hint = call?.macroExpansion && call.enclosingFunction;
        if (hint?.name) {
            const exact = this._symbolsNamedAt(fileEntry, hint.name, hint.startLine)
                .find(symbol => isCallableMember(symbol) &&
                    symbol.startLine <= lineNum && symbol.endLine >= lineNum);
            if (exact) return returnSymbol ? exact : exact.name;
        }

        // Call positions distinguish declarations sharing a line. Queries
        // without a position retain the line-local cache entry.
        let byLine = null;
        const column = call?.column ?? call?.callSite?.column;
        const offset = call?.callStart ?? call?.callSite?.start;
        const scopeKey = Number.isInteger(column) || Number.isInteger(offset)
            ? `${lineNum}:${column ?? ''}:${offset ?? ''}` : lineNum;
        if (this._opEnclosingFnCache) {
            byLine = this._opEnclosingFnCache.get(filePath);
            if (!byLine) this._opEnclosingFnCache.set(filePath, byLine = new Map());
            const cached = byLine.get(scopeKey);
            if (cached !== undefined) {
                return cached === null ? null : (returnSymbol ? cached : cached.name);
            }
        }

        let best = null;
        let bestSourceScope = false;
        // An arrow-function class field is a function body (fix #423).
        for (const symbol of byLine ? enclosingCandidates(byLine, fileEntry, lineNum) : fileEntry.symbols) {
            if (isCallableMember(symbol) &&
                symbol.startLine <= lineNum &&
                symbol.endLine >= lineNum) {
                const sourceScope = call ? containsCall(symbol, call) : null;
                if (sourceScope === false) continue;
                const size = candidate => sourceScope === true && candidate.sourceSpan
                    ? candidate.sourceSpan.end - candidate.sourceSpan.start : candidate.endLine - candidate.startLine;
                if (!best || sourceScope === true && !bestSourceScope ||
                    (sourceScope === true) === bestSourceScope && size(symbol) < size(best)) {
                    best = symbol;
                    bestSourceScope = sourceScope === true;
                }
            }
        }

        if (byLine) byLine.set(scopeKey, best);
        return best ? (returnSymbol ? best : best.name) : null;
    }

    /** Get instance attribute types for a class in a file */
    getInstanceAttributeTypes(filePath, className) { return callersModule.getInstanceAttributeTypes(this, filePath, className); }

    /**
     * Extract type names from a function definition
     * Finds all word-like type identifiers from param types, return type,
     * class membership, and function body — filters to project-defined types only.
     */
    extractTypeNames(def) {
        const TYPE_KINDS = ['type', 'interface', 'class', 'struct'];
        const types = new Set();

        const addIfType = (name) => {
            const syms = this.symbols.get(name);
            if (syms && syms.some(s => TYPE_KINDS.includes(s.type))) {
                types.add(name);
            }
        };

        // 1. From param and return type annotations
        const typeStrings = [];
        if (def.paramsStructured) {
            for (const param of def.paramsStructured) {
                if (param.type) typeStrings.push(param.type);
            }
        }
        if (def.returnType) typeStrings.push(def.returnType);
        for (const ts of typeStrings) {
            const matches = ts.match(/\b([A-Za-z_]\w*)\b/g);
            if (matches) {
                for (const m of matches) addIfType(m);
            }
        }

        // 2. From the class the method belongs to
        if (def.className) addIfType(def.className);

        // 3. From function body — always scan for project-defined type references
        //    (constructors, type annotations, isinstance checks)
        //    Not just a fallback — methods may reference types beyond their own class
        const code = this.extractCode(def);
        if (code) {
            // Find capitalized identifiers that match project types
            const bodyMatches = code.match(/\b([A-Z][A-Za-z0-9_]*)\b/g);
            if (bodyMatches) {
                const seen = new Set();
                for (const m of bodyMatches) {
                    if (!seen.has(m)) {
                        seen.add(m);
                        addIfType(m);
                    }
                }
            }
        }

        return types;
    }

    // ========================================================================
    // NEW COMMANDS (v2 Migration)
    // ========================================================================

    /**
     * Get imports for a file
     * @param {string} filePath - File to get imports for
     * @returns {Array} Imports with resolved paths
     */
    imports(filePath) { return graphModule.imports(this, filePath); }

    /**
     * Get files that import a given file
     * @param {string} filePath - File to check
     * @returns {Array} Files that import this file
     */
    exporters(filePath) { return graphModule.exporters(this, filePath); }

    /**
     * Find type definitions
     * @param {string} name - Type name to find
     * @returns {Array} Matching type definitions
     */
    typedef(name, options) { return searchModule.typedef(this, name, options); }

    /**
     * Find tests for a function or file
     * @param {string} nameOrFile - Function name or file path
     * @returns {Array} Test files and matches
     */
    tests(nameOrFile, options) { return searchModule.tests(this, nameOrFile, options); }

    /**
     * Get all exported/public symbols
     * @param {string} [filePath] - Optional file to limit to
     * @returns {Array} Exported symbols
     */
    api(filePath, options = {}) { return graphModule.api(this, filePath, options); }

    /**
     * Resolve a file path query to an indexed file (with ambiguity detection)
     * @param {string} filePath - File path to resolve
     * @returns {string|{error: string, filePath: string, candidates?: string[]}}
     */
    resolveFilePathForQuery(filePath) {
        // 1. Exact absolute/relative path match
        const normalizedPath = path.isAbsolute(filePath)
            ? filePath
            : path.join(this.root, filePath);

        if (this.files.has(normalizedPath)) {
            return normalizedPath;
        }

        // 2. Collect ALL suffix/partial candidates
        const candidates = [];
        for (const [absPath, entry] of this.files) {
            if (entry.relativePath === filePath || absPath.endsWith('/' + filePath)) {
                candidates.push(absPath);
            }
        }

        if (candidates.length === 0) {
            return { error: 'file-not-found', filePath };
        }
        if (candidates.length === 1) {
            return candidates[0];
        }
        return {
            error: 'file-ambiguous',
            filePath,
            candidates: candidates.map(c => this.files.get(c)?.relativePath || path.relative(this.root, c))
        };
    }

    /**
     * Find a file by path (supports partial paths)
     * Backward-compatible wrapper — returns null on error.
     */
    findFile(filePath) {
        const result = this.resolveFilePathForQuery(filePath);
        if (typeof result === 'string') return result;
        return null;
    }

    /**
     * Get exports for a specific file
     * @param {string} filePath - File path
     * @returns {Array} Exported symbols from that file
     */
    fileExports(filePath, _visited) { return graphModule.fileExports(this, filePath, _visited); }

    /** Check if a function is used as a callback anywhere in the codebase */
    findCallbackUsages(name) { return callersModule.findCallbackUsages(this, name); }


    /** Build a usage index for all identifiers in the codebase (optimized for deadcode) */
    buildUsageIndex() { return deadcodeModule().buildUsageIndex(this); }

    /** Find dead code (unused functions/classes) */
    deadcode(options) { return deadcodeModule().deadcode(this, options); }

    /**
     * Get dependency graph for a file
     * @param {string} filePath - Starting file
     * @param {object} options - { direction: 'imports' | 'importers' | 'both', maxDepth }
     * @returns {object} - Graph structure with root, nodes, edges
     */
    graph(filePath, options = {}) { return graphModule.graph(this, filePath, options); }

    /**
     * Detect circular dependencies in the import graph.
     * Uses DFS with 3-color marking to find all cycles.
     * @param {object} options - { file, exclude }
     * @returns {object} - { cycles, totalFiles, summary }
     */
    circularDeps(options = {}) { return graphModule.circularDeps(this, options); }

    /**
     * Detect patterns that may cause incomplete results
     * Returns warnings about dynamic code patterns
     * Cached to avoid rescanning on every query
     */
    detectCompleteness() { return analysisModule.detectCompleteness(this); }


    /** Find related functions — same file, similar names, shared dependencies */
    related(name, options) { return analysisModule.related(this, name, options); }

    /**
     * Trace call flow - show call tree visualization
     * This is the "what calls what" command
     *
     * @param {string} name - Function name to trace from
     * @param {object} options - { depth, direction }
     * @returns {object} Call tree structure
     */
    trace(name, options) { return tracingModule.trace(this, name, options); }

    /** Impact analysis — what call sites need updating if a function changes */
    impact(name, options) { return analysisModule.impact(this, name, options); }

    /**
     * Transitive blast radius — walk UP the caller chain recursively.
     * Answers: "What breaks transitively if I change this function?"
     *
     * @param {string} name - Function name
     * @param {object} options - { depth, file, className, all, exclude, includeMethods, includeUncertain }
     * @returns {object|null} Blast radius tree with summary
     */
    blast(name, options) { return tracingModule.blast(this, name, options); }

    /**
     * Reverse trace: walk UP the caller chain to entry points.
     * Like blast but focused on "how does execution reach this function?"
     * Marks leaf nodes (functions with no callers) as entry points.
     */
    reverseTrace(name, options) { return tracingModule.reverseTrace(this, name, options); }

    /**
     * Find tests affected by a change to the given function.
     * Composes blast() (transitive callers) with test file scanning.
     */
    affectedTests(name, options) { return tracingModule.affectedTests(this, name, options); }

    /** Plan a refactoring operation */
    plan(name, options) { return verifyModule.plan(this, name, options); }

    /** Parse a stack trace and show code for each frame */
    parseStackTrace(stackText) {
        return stacktrace.parseStackTrace(this, stackText);
    }

    /** Calculate path similarity score between two file paths */
    calculatePathSimilarity(query, candidate) {
        return stacktrace.calculatePathSimilarity(query, candidate);
    }

    /** Find the best matching file for a stack trace path */
    findBestMatchingFile(filePath, funcName, lineNum) {
        return stacktrace.findBestMatchingFile(this, filePath, funcName, lineNum);
    }

    /** Create a stack frame with code context */
    createStackFrame(filePath, lineNum, funcName, col, rawLine) {
        return stacktrace.createStackFrame(this, filePath, lineNum, funcName, col, rawLine);
    }

    /** Verify that all call sites match a function's signature */
    verify(name, options) { return verifyModule.verify(this, name, options); }

    /** Analyze a call site to understand how it's being called (AST-based) */
    analyzeCallSite(call, funcName) { return verifyModule.analyzeCallSite(this, call, funcName); }

    /** Find a call expression node at the target line matching funcName */
    _findCallNode(node, callTypes, targetRow, funcName) { return verifyModule.findCallNode(node, callTypes, targetRow, funcName); }

    /** Clear the AST tree cache (call after batch operations) */
    _clearTreeCache() { verifyModule.clearTreeCache(this); }

    /** Identify common calling patterns */
    identifyCallPatterns(callSites, funcName) { return verifyModule.identifyCallPatterns(callSites, funcName); }

    /** About: comprehensive symbol metadata */
    about(name, options) { return analysisModule.about(this, name, options); }

    search(term, options) { return searchModule.search(this, term, options); }

    structuralSearch(options) { return searchModule.structuralSearch(this, options); }

    // ========================================================================
    // PROJECT INFO
    // ========================================================================

    /**
     * Get project statistics
     */
    getStats(options) { return reportingModule.getStats(this, options); }

    getToc(options) { return reportingModule.getToc(this, options); }

    // ========================================================================
    // CACHE METHODS
    // ========================================================================

    /** Save index to cache file */
    saveCache(cachePath) { return indexCache.saveCache(this, cachePath); }

    /**
     * Derive whole the Rust files whose macro-expansion calls were derived
     * in part (fix #405), so a saved cache holds them. Returns the count.
     */
    completeMacroCallDerivations() {
        return this._rustMacroState ? require('./rust-macro-expansion').completeRustMacroCalls(this) : 0;
    }

    /** Load index from cache file */
    /**
     * Build under the cross-process build lock (fix #354) and save the cache.
     * Returns { built, waited }; when another process built meanwhile and its
     * cache is fresh, that cache is loaded instead of rebuilding.
     */
    buildCached(buildOpts = {}, options = {}) {
        return indexCache.buildWithLock(this, buildOpts, options);
    }

    loadCache(cachePath) { return indexCache.loadCache(this, cachePath); }

    /** Persist the bounded, content-hash-keyed usage-query cache. */
    saveUsageCache(cachePath = undefined) {
        return indexCache.saveUsageCache(this, cachePath);
    }

    /** Persist the HOT rankings computed for the saved index state. */
    saveHotSummaries(cachePath = undefined) {
        return require('./hot-summary').save(this, cachePath);
    }

    /** Return this project's default per-user cache file path. */
    getCachePath() { return indexCache.getProjectCachePath(this.root); }

    /** Remove this project's per-user cache and any legacy project-local cache. */
    clearCache() { return indexCache.clearProjectCache(this.root); }

    /** Load callsCache from separate file on demand (called by findCallers/findCallees) */
    loadCallsCache() { return indexCache.loadCallsCache(this); }

    /** Check for source changes using the discovery options of the active build. */
    isCacheStale() { return indexCache.isCacheStale(this); }

    /**
     * Find the best usage example of a function.
     * Scores call sites using AST analysis (await, destructuring, typed assignment, etc.)
     * @param {string} name - Symbol name
     * @returns {{ best: object, totalCalls: number } | null}
     */
    example(name, options) { return searchModule.example(this, name, options); }

    /** Analyze a call site using AST for example scoring */
    _analyzeCallSiteAST(filePath, lineNum, funcName) { return verifyModule.analyzeCallSiteAST(this, filePath, lineNum, funcName); }

    /** Analyze a call site's argument shape (used by `example --diverse`) */
    _analyzeCallShape(filePath, lineNum, funcName) { return verifyModule.analyzeCallShape(this, filePath, lineNum, funcName); }

    /** Diff-based impact analysis: find which functions changed and who calls them */
    diffImpact(options) { return analysisModule.diffImpact(this, options); }

    /** Audit async/await: find calls that are likely missing an `await`. */
    auditAsync(options) { return analysisModule.auditAsync(this, options); }
}

const { parseDiff } = require('./analysis');

module.exports = { ProjectIndex, parseDiff };
