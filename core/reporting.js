/**
 * core/reporting.js — Project statistics and table of contents
 *
 * Extracted from project.js. All functions take an `index` (ProjectIndex)
 * as the first argument instead of using `this`.
 */

'use strict';

const fs = require('fs');
const { codeUnitCompare, CALLABLE_SYMBOL_KINDS, formatSymbolHandle } = require('./shared');
const path = require('path');
const { isTestFile } = require('./discovery');
const { paramFact } = require('./registry');
const { summarizeCommandTrust } = require('./trust-matrix');
const { projectComputedDispatch } = require('./ast-analysis');
const { langTraits } = require('../languages');

// Modules read lazily (load cycles), each resolved once: a require() per
// call in hot paths was measurable (fix #436).
let lazySharedModuleCache = null;
const lazySharedModule = () => lazySharedModuleCache || (lazySharedModuleCache = require('./shared'));

function matchesReportingScope(index, relativePath, options = {}) {
    if (!relativePath) return false;
    if (options.file && !relativePath.includes(options.file)) return false;
    const exclude = Array.isArray(options.exclude)
        ? options.exclude
        : (options.exclude
            ? String(options.exclude).split(',').map(s => s.trim()).filter(Boolean)
            : []);
    return index.matchesFilters(relativePath, {
        ...(exclude.length > 0 && { exclude }),
        ...(options.in && { in: options.in }),
    });
}

// Fix #539: HOT prunes candidates before it runs a pinned caller query.
// An import rename is local, an export rename may reach other files. Only
// widen the bound here. The exact pass still decides ownership and counts.
function hotAliases(index) {
    const locals = new Map();
    const exported = new Map();
    function add(map, alias, original) {
        if (!alias || !original || alias === original) return;
        if (!map.has(alias)) map.set(alias, new Set());
        map.get(alias).add(original);
    }
    for (const [file, entry] of index.files) {
        const local = new Map();
        for (const a of entry.importAliases || []) {
            add(local, a.local, a.original);
            // Module-level imports can expose a new name without an explicit
            // export. The pinned pass verifies scope and module ownership.
            if (langTraits(entry.language)?.moduleNamesImportable) add(exported, a.local, a.original);
        }
        for (const binding of entry.importBindings || []) {
            if (!binding.defaultLike) continue;
            const rel = entry.moduleResolved?.[binding.module];
            if (!rel) continue;
            for (const e of index.files.get(path.join(index.root, rel))?.exportDetails || []) {
                if (e.type === 'module.exports' && e.defaultLike) add(local, binding.alias || binding.name, e.localName || e.name);
            }
        }
        if (local.size) locals.set(file, local);
        for (const e of entry.exportDetails || []) {
            add(exported, e.alias, e.name);
            if (!e.source) {
                for (const original of local.get(e.name) || []) add(exported, e.alias || e.name, original);
            }
        }
    }
    return { locals, exported };
}

/**
 * Get project statistics: file counts, symbol counts, LOC, language breakdown.
 *
 * @param {object} index - ProjectIndex instance
 * @param {object} options - { functions, hot, top }
 * @returns {object}
 */
function getStats(index, options = {}) {
    const scopedFiles = [...index.files].filter(([, fileEntry]) =>
        matchesReportingScope(index, fileEntry.relativePath, options));
    const scopedPaths = new Set(scopedFiles.map(([filePath]) => filePath));
    const totalSymbols = scopedFiles.reduce(
        (sum, [, fileEntry]) => sum + (fileEntry.symbols || []).length, 0);

    const stats = {
        root: index.root,
        files: scopedFiles.length,
        symbols: totalSymbols,  // Total symbol count, not unique names
        buildTime: index.buildTime,
        buildTimeNote: 'Last index build, including discovery and graphs; excludes cache I/O and query execution. Reused when loading a cached index.',
        byLanguage: {},
        byType: {},
        ...(index.truncated && { truncated: index.truncated })
    };

    for (const [, fileEntry] of scopedFiles) {
        const lang = fileEntry.language;
        if (!stats.byLanguage[lang]) {
            stats.byLanguage[lang] = { files: 0, lines: 0, symbols: 0 };
        }
        stats.byLanguage[lang].files++;
        stats.byLanguage[lang].lines += fileEntry.lines;
        stats.byLanguage[lang].symbols += fileEntry.symbols.length;
    }

    for (const [, fileEntry] of scopedFiles) {
        for (const sym of fileEntry.symbols || []) {
            if (!Object.hasOwn(stats.byType, sym.type)) {
                stats.byType[sym.type] = 0;
            }
            stats.byType[sym.type]++;
        }
    }

    // Surface build warnings (parse failures, skipped files)
    if (index.failedFiles && index.failedFiles.size > 0) {
        const failedFiles = [...index.failedFiles]
            .map(f => path.relative(index.root, f))
            .filter(rel => matchesReportingScope(index, rel, options));
        if (failedFiles.length > 0) {
            stats.warnings = {
                failedFiles,
                count: failedFiles.length,
            };
        }
    }

    // Per-function line counts for complexity audits
    if (options.functions) {
        const functions = [];
        for (const [, fileEntry] of scopedFiles) {
            for (const sym of fileEntry.symbols || []) {
                if (CALLABLE_SYMBOL_KINDS.has(sym.type)) {
                    const lineCount = sym.endLine - sym.startLine + 1;
                    const relativePath = sym.relativePath || (sym.file ? path.relative(index.root, sym.file) : '');
                    functions.push({
                        name: sym.className ? `${sym.className}.${sym.name}` : sym.name,
                        file: relativePath,
                        startLine: sym.startLine,
                        lines: lineCount
                    });
                }
            }
        }
        functions.sort((a, b) => b.lines - a.lines);
        stats.functions = functions;
    }

    // Hot list: top N functions by inbound call-site count.
    // "callCount" = number of distinct call-site lines that resolve to this name
    // across the project. Multiple definitions of the same name are listed
    // separately (per file:line) since callers may differ. The count is
    // name-keyed (not per-definition) — same trade-off as `usages` and matches
    // the rest of the codebase's call-graph approximation.
    if (options.hot) {
        // MEDIUM-7: caller (execute.js) validates and passes either a
        // positive integer, 0 (show nothing), or undefined (default 10).
        const top = options.top === 0
            ? 0
            : ((options.top != null && Number(options.top) > 0) ? Number(options.top) : paramFact('top', 'hot'));
        const FUNCTION_TYPES = CALLABLE_SYMBOL_KINDS;
        const maxRefine = Number.isInteger(options.maxRefine) && options.maxRefine > 0
            ? options.maxRefine : Infinity;
        // Refinement work is bounded by call records, not wall time, so the
        // answer is the same on every run and machine (fix #382). One
        // refinement scans the call records of its name in the countable
        // files; `workBudget` caps their sum. Exact answers on real projects
        // stay far below it; a very large repository (kubernetes: ~68M
        // records under its candidate ceilings) stops and says so.
        const workBudget = Number.isFinite(options.workBudget) && options.workBudget > 0
            ? options.workBudget : STATS_HOT_WORK_BUDGET;

        // The ranking is a function of the index and of these options, so an
        // answer already computed for this index state is the answer
        // (core/hot-summary.js). Nothing below runs for it.
        const hotSummary = require('./hot-summary');
        const summaryKey = hotSummary.keyOf({
            top, productionCallsOnly: options.productionCallsOnly, maxRefine, workBudget,
            file: options.file, in: options.in,
            exclude: Array.isArray(options.exclude)
                ? options.exclude
                : (options.exclude
                    ? String(options.exclude).split(',').map(s => s.trim()).filter(Boolean)
                    : []),
        });
        const keptSummary = hotSummary.get(index, summaryKey);
        if (keptSummary) {
            stats.hot = keptSummary;
            return stats;
        }

        // Ensure the calls cache is fully populated before counting.
        // First-time stats --hot may need to parse files to extract calls;
        // subsequent runs use the persisted calls cache.
        require('./cache').ensureCallsCacheLoaded(index);
        if (typeof index.buildCalleeIndex === 'function' && !index.calleeIndex) {
            index.buildCalleeIndex();
        }

        // Build a cheap, provenance-independent upper bound per spelling.
        // Every confirmed caller must first exist as a call record bearing the
        // target name (or resolved import alias), so this count can safely
        // decide which definitions are capable of entering the requested top
        // N. Exact pinned caller resolution is then run only until no unseen
        // candidate can beat the current Nth result.
        // A record whose receiver is provably EXTERNAL (fix #340) cannot
        // confirm a project definition — the engine routes such calls
        // external-package / possible-dispatch, never confirmed — so it leaves
        // the bound. `t.Fatalf(...)` (receiverType T, qualifier `testing`)
        // used to hand every project `Fatalf`/`Fatal`/`Errorf`/`String` a
        // four-digit upper bound, so the early stop never fired and grpc-go's
        // `repo` refined 1375 candidates. Resolution is the engine's own
        // module physics: an import naming the qualifier that resolves to a
        // project file keeps the record; a resolver gap keeps it; only an
        // import that is non-relative, non-project, and unresolved drops it.
        const { _unresolvedModuleIsGap } = require('./callers');
        const externalQualifierMemo = new Map(); // filePath + qualifier -> boolean
        const receiverProvablyExternal = (filePath, fileEntry, c) => {
            if (!c.isMethod || !fileEntry) return false;
            const qualifier = c.receiverTypeQualifier ||
                (c.receiverIsModule && c.receiver) || null;
            if (!qualifier || typeof qualifier !== 'string') return false;
            const key = filePath + '\u0000' + qualifier;
            const memo = externalQualifierMemo.get(key);
            if (memo !== undefined) return memo;
            const head = qualifier.split('.')[0];
            const modules = new Set();
            for (const binding of fileEntry.importBindings || []) {
                if (binding.name === head || binding.alias === head) modules.add(binding.module);
            }
            for (const mod of fileEntry.imports || []) {
                const text = String(mod || '');
                if (text === head || text.split('/').pop() === head ||
                    text.split('.').pop() === head) modules.add(text);
            }
            let verdict = false;
            if (modules.size > 0) {
                verdict = true;
                for (const mod of modules) {
                    // A nonliteral load has no static module specifier.
                    // Its receiver can still name a project declaration.
                    if (!mod || fileEntry.moduleResolved?.[mod] || _unresolvedModuleIsGap(index, mod)) {
                        verdict = false;
                        break;
                    }
                }
            }
            externalQualifierMemo.set(key, verdict);
            return verdict;
        };
        // Per-DEFINITION bound (fix #340). A record with a trusted parser
        // receiver type can confirm only that type's own same-name method,
        // or an inherited/promoted one when that type defines none itself —
        // so it is charged to that class alone (or to every definition when
        // the class is not a definer). Untyped and convention-guessed
        // receivers (#266: never exclusion evidence) stay charged to every
        // definition. grpc-go: `String` has 278 same-name methods and `Close`
        // 146; under the per-NAME bound every one of them inherited the whole
        // name's ceiling and had to be refined.
        const normalizeTypeName = (text) => String(text || '')
            .replace(/^[*&\s]+/, '').replace(/[<[(].*$/, '').split('.').pop() || null;
        const untypedByName = new Map(); // name -> records with no trusted receiver type
        const typedByName = new Map();   // name -> Map<className, records typed to it>
        const chargeRecord = (name, c) => {
            const typed = c.isMethod && c.receiverType && !c.receiverTypeGuessed
                ? normalizeTypeName(c.receiverType) : null;
            if (typed) {
                let byClass = typedByName.get(name);
                if (!byClass) { byClass = new Map(); typedByName.set(name, byClass); }
                byClass.set(typed, (byClass.get(typed) || 0) + 1);
            } else {
                untypedByName.set(name, (untypedByName.get(name) || 0) + 1);
            }
        };
        // Fix #343: symbols and call sites inside inline test modules
        // (`#[cfg(test)] mod tests` / `#[test]` fns, fix #244's ranges) are
        // test code even though their FILE is production — ripgrep's
        // `TempDir.path` (197 calls, all from tests) ranked second among
        // "production functions". Under productionCallsOnly they leave the
        // candidate set, the exact count, AND the upper bound (a bound that
        // still counted them stopped the early exit from firing, so the
        // orientation fell back to its approximate refinement budget).
        const { inlineTestRanges, lineInRanges } = lazySharedModule();
        const inlineTestRangesByFile = new Map();
        const inInlineTest = (file, line) => {
            if (!file || !line) return false;
            let ranges = inlineTestRangesByFile.get(file);
            if (!ranges) {
                ranges = inlineTestRanges(index.files.get(file) || {});
                inlineTestRangesByFile.set(file, ranges);
            }
            return ranges.length > 0 && lineInRanges(line, ranges);
        };
        // Files whose callers can COUNT (fix #365). The exact count below
        // keeps only callers in scope, outside bundles, and - for a
        // production-only ranking - outside test files, so records elsewhere
        // can never raise a definition's count: they leave the bound, and
        // the exact passes never scan them (every per-site verdict is
        // file-local). Orientation on django spent most of its time
        // resolving the test suite's calls, which it then discarded.
        const { isTestPath } = lazySharedModule();
        const countableFile = (filePath) => {
            if (!scopedPaths.has(filePath)) return false;
            const fileEntry = index.files.get(filePath);
            if (!fileEntry || fileEntry.isBundled) return false;
            return !options.productionCallsOnly || !isTestPath(fileEntry.relativePath || filePath);
        };
        const countableFiles = new Set([...index.files.keys()].filter(countableFile));
        // Call records per name in the countable files: what one exact
        // refinement of that name scans (the HOT work unit, fix #382).
        const recordsByName = new Map();
        const { locals, exported } = hotAliases(index);
        // The bound must count calls macro expansions generate (fix #374).
        require('./rust-macro-expansion').materializeRustMacroCalls(index);
        for (const [filePath, entry] of index.callsCache) {
            if (!countableFiles.has(filePath)) continue;
            const fileEntry = index.files.get(filePath);
            if (!entry || !Array.isArray(entry.calls)) continue;
            const seenInFile = new Set();
            const local = locals.get(filePath);
            const names = new Set();
            for (const c of entry.calls) {
                if (!c || !c.name) continue;
                names.clear();
                names.add(c.name);
                if (c.resolvedName) names.add(c.resolvedName);
                for (const name of c.resolvedNames || []) if (name) names.add(name);
                for (const original of local?.get(c.name) || []) names.add(original);
                // Set iteration visits new entries once, including chained
                // re-exports, and terminates on rename cycles.
                for (const name of names) {
                    for (const original of exported.get(name) || []) names.add(original);
                    recordsByName.set(name, (recordsByName.get(name) || 0) + 1);
                }
                if (receiverProvablyExternal(filePath, fileEntry, c)) continue;
                if (options.productionCallsOnly && inInlineTest(filePath, c.line)) continue;
                // Distinct receiver types on one line can confirm DIFFERENT
                // definitions. Dedup within a type bucket, never across them.
                // Mixed typed/untyped buckets may overcount, which is safe for
                // an upper bound; dropping a bucket can erase a true HOT item.
                const bucket = c.isMethod && c.receiverType && !c.receiverTypeGuessed
                    ? normalizeTypeName(c.receiverType) : '';
                for (const name of names) {
                    const key = `${name}::${c.line || 0}::${bucket}`;
                    if (seenInFile.has(key)) continue;
                    seenInFile.add(key);
                    chargeRecord(name, c);
                }
            }
        }
        const ownerOf = (symbol) => normalizeTypeName(symbol.className || symbol.receiver || '');

        // One HOT entry per callable IDENTITY (fix #382). The caller engine
        // closes a pinned definition over its identity group (overload
        // signatures with their implementation, C/C++ prototypes with their
        // definitions, C++ specializations with their primary template), so
        // definitions whose closed groups are the same set answer the same
        // query: HOT listed a Python @overload stub pair beside the
        // implementation and each TS overload signature of `h` with one
        // count. Members of one closed set collapse into one entry, shown at
        // its first implementation (else its first declaration).
        const { _closeCallableIdentityGroup } = require('./callers');
        const candidates = [];
        const seenDefinitions = new Set();
        for (const [name, symbols] of index.symbols) {
            const untyped = untypedByName.get(name) || 0;
            const typedByClass = typedByName.get(name);
            if (untyped === 0 && !typedByClass) continue;
            const callable = symbols.filter(symbol =>
                FUNCTION_TYPES.has(symbol.type) &&
                matchesReportingScope(index, symbol.relativePath, options));
            const definers = new Set(callable.map(ownerOf).filter(Boolean));
            const eligible = [];
            for (const symbol of callable) {
                let upper = untyped;
                if (typedByClass) {
                    const owner = ownerOf(symbol);
                    for (const [cls, count] of typedByClass) {
                        if (cls === owner || !definers.has(cls)) upper += count;
                    }
                }
                if (upper === 0) continue;
                if (index.files.get(symbol.file)?.isBundled) continue;
                if (options.productionCallsOnly &&
                    (lazySharedModule().isTestPath(symbol.relativePath) ||
                        inInlineTest(symbol.file, symbol.startLine))) continue;
                const identity = `${symbol.file}:${symbol.startLine}:${name}:` +
                    `${symbol.className || symbol.receiver || ''}:${symbol.params || ''}`;
                if (seenDefinitions.has(identity)) continue;
                seenDefinitions.add(identity);
                eligible.push({ name, symbol, upper });
            }
            // Groups close only over a signature or a C++ template
            // specialization; names with neither keep one entry per
            // definition without asking.
            const grouped = eligible.length > 1 && symbols.some(definition =>
                definition.isSignature || definition.isSpecialization || definition.templateDependent);
            if (!grouped) {
                candidates.push(...eligible);
                continue;
            }
            // Entries whose closures reach each other are one entity (a C
            // prototype closes over every definition of its linkage, each
            // definition over the prototypes). The entity is counted through
            // a member whose closure covers all of it (the implementation
            // when it does, else the declaration), so the count is the
            // entity's; without such a member, each distinct closure keeps
            // its own entry.
            const closures = eligible.map(entry =>
                new Set(_closeCallableIdentityGroup(index, [entry.symbol], symbols)));
            const parent = eligible.map((entry, i) => i);
            const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
            for (let i = 0; i < eligible.length; i++) {
                for (let j = i + 1; j < eligible.length; j++) {
                    if (closures[i].has(eligible[j].symbol) || closures[j].has(eligible[i].symbol)) {
                        parent[find(j)] = find(i);
                    }
                }
            }
            const components = new Map(); // root -> entry indexes in symbol order
            for (let i = 0; i < eligible.length; i++) {
                const root = find(i);
                if (!components.has(root)) components.set(root, []);
                components.get(root).push(i);
            }
            const position = new Map(symbols.map((definition, i) => [definition, i]));
            for (const members of components.values()) {
                const covering = members.filter(i =>
                    members.every(j => closures[i].has(eligible[j].symbol)));
                const groups = covering.length > 0 ? [covering] : [...members.reduce((byKey, i) => {
                    const key = [...closures[i]].map(definition => position.get(definition))
                        .sort((a, b) => a - b).join(',');
                    if (!byKey.has(key)) byKey.set(key, []);
                    byKey.get(key).push(i);
                    return byKey;
                }, new Map()).values()];
                for (const group of groups) {
                    const shown = group.find(i => !eligible[i].symbol.isSignature) ?? group[0];
                    candidates.push({
                        ...eligible[shown],
                        upper: Math.max(...(covering.length > 0 ? members : group).map(i => eligible[i].upper)),
                    });
                }
            }
        }
        const workOf = candidate => recordsByName.get(candidate.name) || 0;
        // Ceilings in descending order: the early stop fires as soon as no
        // unseen ceiling can reach the current Nth count, so exactly the
        // candidates able to enter the top N are refined.
        candidates.sort((a, b) =>
            (b.upper - a.upper) ||
            codeUnitCompare(a.symbol.relativePath, b.symbol.relativePath) ||
            (a.symbol.startLine || 0) - (b.symbol.startLine || 0));
        // Ceiling order is the cheapest exact walk. When the budget binds
        // first, the ceiling walk has spent it on the definitions of a few
        // names shared by hundreds of types (every `String`, `Name`,
        // generated `DeepCopyInto` carries its whole name's ceiling), so a
        // second budget walks the rest in fair-share order (ceiling per
        // same-name candidate) and the approximate list spans many names.
        // Exactness is proven the same way in both walks: no unrefined
        // ceiling can reach the current Nth count.
        const fairShareOrder = () => {
            const definitionsOf = new Map();
            for (const candidate of candidates) {
                definitionsOf.set(candidate.name, (definitionsOf.get(candidate.name) || 0) + 1);
            }
            return candidates.map((candidate, i) => i).sort((a, b) =>
                (candidates[b].upper / definitionsOf.get(candidates[b].name)) -
                    (candidates[a].upper / definitionsOf.get(candidates[a].name)) || a - b);
        };
        const completionBudget = Number.isFinite(workBudget)
            ? Math.floor(workBudget * HOT_COMPLETION_BUDGET_SHARE) : 0;

        const hotList = [];
        const { findCallers } = require('./callers');
        const scopedCallerQuery = !!(options.file || options.in ||
            (options.exclude && options.exclude.length > 0));
        let refined = 0;
        let work = 0;
        // One test-path verdict per caller file (fix #382: asked per caller
        // of every refinement).
        const testPathMemo = new Map();
        const testPath = (file) => {
            let verdict = testPathMemo.get(file);
            if (verdict === undefined) {
                verdict = lazySharedModule().isTestPath(file);
                testPathMemo.set(file, verdict);
            }
            return verdict;
        };
        let budgetExhausted = false;
        const topCounts = []; // the `top` largest counts so far, descending
        const done = new Uint8Array(candidates.length);
        let ceilingHead = 0; // first candidate in ceiling order not refined
        // One operation scope for the whole refinement loop (fix #340): the
        // per-file derivations findCallers builds are shared across candidates.
        if (top > 0) index._beginOp();
        try {
        if (top > 0) {
            let order = null; // null = ceiling order
            let limit = workBudget;
            let exact = false;
            for (let step = 0; step < candidates.length && !exact;) {
                const candidateIndex = order ? order[step] : step;
                step++;
                if (done[candidateIndex]) continue;
                if (refined >= maxRefine) { budgetExhausted = true; break; }
                if (work >= limit) {
                    budgetExhausted = true;
                    if (order || completionBudget === 0) break;
                    // Ceiling budget spent: complete in fair-share order.
                    order = fairShareOrder();
                    limit = work + completionBudget;
                    step = 0;
                    continue;
                }
                const { name, symbol } = candidates[candidateIndex];
                const callers = findCallers(index, name, {
                    targetDefinitions: [symbol],
                    includeTests: true,
                    collectAccount: true,
                    ...(countableFiles.size < index.files.size && { candidateFiles: countableFiles }),
                });
                refined++;
                work += workOf(candidates[candidateIndex]);
                done[candidateIndex] = 1;
                while (ceilingHead < candidates.length && done[ceilingHead]) ceilingHead++;
                const count = callers.filter(caller =>
                    caller.tier !== 'unverified' &&
                    (!scopedCallerQuery || scopedPaths.has(caller.file)) &&
                    !index.files.get(caller.file)?.isBundled &&
                    (!options.productionCallsOnly ||
                        (!testPath(caller.relativePath || caller.file) &&
                            !inInlineTest(caller.file, caller.line)))).length;
                if (count > 0) {
                    const owner = symbol.className ||
                        (symbol.receiver || '').replace(/^\*/, '');
                    hotList.push({
                        name: owner ? `${owner}.${name}` : name,
                        file: symbol.relativePath,
                        startLine: symbol.startLine,
                        endLine: symbol.endLine,
                        callCount: count,
                        evidence: 'confirmed-callers',
                    });
                    // The stop test needs only the top-th largest count;
                    // the full list is sorted once below (fix #365: sorting
                    // it per refinement was quadratic in refinements).
                    let at = topCounts.length;
                    while (at > 0 && topCounts[at - 1] < count) at--;
                    if (at < top) {
                        topCounts.splice(at, 0, count);
                        if (topCounts.length > top) topCounts.pop();
                    }
                }
                // Exact once no unrefined ceiling can reach the Nth count
                // (the highest unrefined ceiling is the ceiling-order head).
                if (topCounts.length >= top && (ceilingHead >= candidates.length ||
                    candidates[ceilingHead].upper < topCounts[top - 1])) exact = true;
            }
            if (exact) budgetExhausted = false;
        }
        } finally { if (top > 0) index._endOp(); }

        // Stable order: callCount desc, then (relativePath, startLine) asc.
        hotList.sort((a, b) =>
            (b.callCount - a.callCount) ||
            codeUnitCompare(a.file, b.file) ||
            (a.startLine || 0) - (b.startLine || 0)
        );

        stats.hot = hotSummary.put(index, summaryKey, {
            top,
            total: refined === candidates.length ? hotList.length : candidates.length,
            totalKind: refined === candidates.length ? 'confirmed' : 'raw-call-candidates',
            refined,
            items: hotList.slice(0, top),
            ...(budgetExhausted && {
                budgetExhausted: true,
                ...(refined >= maxRefine ? { maxRefine } : { workBudget, work }),
            }),
            note: refined === candidates.length
                ? 'Counts are confirmed caller-engine edges pinned to each displayed definition; unverified dispatch is excluded.'
                : `Displayed counts are exact confirmed caller-engine edges; ${candidates.length} raw candidates were bounded and ${refined} required exact refinement.`,
        });
    }

    return stats;
}

/**
 * Get table of contents for all files in the project.
 *
 * @param {object} index - ProjectIndex instance
 * @param {object} options - { file, exclude, in, detailed, topLevel, all, top }
 * @returns {object}
 */
function getToc(index, options = {}) {
    const files = [];
    let totalFunctions = 0;
    let totalClasses = 0;
    let totalState = 0;
    let totalLines = 0;
    let totalDynamic = 0;
    let totalTests = 0;

    // When file= is specified, scope to matching files only
    let fileFilter = null;
    if (options.file) {
        const resolved = index.findFile(options.file);
        if (resolved) {
            fileFilter = new Set([resolved]);
        } else {
            // Try substring match for partial paths
            const matching = [];
            for (const fp of index.files.keys()) {
                const rp = path.relative(index.root, fp);
                if (rp.includes(options.file) || fp.includes(options.file)) {
                    matching.push(fp);
                }
            }
            if (matching.length > 0) {
                fileFilter = new Set(matching);
            } else {
                return {
                    meta: { complete: true, skipped: 0, dynamicImports: 0, uncertain: 0 },
                    totals: { files: 0, lines: 0, functions: 0, classes: 0, state: 0, testFiles: 0 },
                    summary: { topFunctionFiles: [], topLineFiles: [], entryFiles: [] },
                    files: [],
                    hiddenFiles: 0,
                    error: `File not found in project: ${options.file}`
                };
            }
        }
    }

    for (const [filePath, fileEntry] of index.files) {
        if (fileFilter && !fileFilter.has(filePath)) continue;
        if (options.exclude && options.exclude.length > 0) {
            if (!index.matchesFilters(fileEntry.relativePath, { exclude: options.exclude })) continue;
        }
        if (options.in) {
            if (!index.matchesFilters(fileEntry.relativePath, { in: options.in })) continue;
        }
        // Every callable kind, incl. accessors/properties/indexers — a
        // hand-rolled subset here silently dropped C# `this[]` (kind
        // 'property') and Python accessor kinds from the detailed listing.
        let functions = fileEntry.symbols.filter(s => CALLABLE_SYMBOL_KINDS.has(s.type));
        const classes = fileEntry.symbols.filter(s =>
            ['class', 'interface', 'type', 'enum', 'struct', 'trait', 'impl', 'record', 'namespace'].includes(s.type)
        );
        const state = fileEntry.symbols.filter(s => s.type === 'state');

        if (options.topLevel) {
            functions = functions.filter(fn => !fn.isNested && (!fn.indent || fn.indent === 0));
        }

        totalFunctions += functions.length;
        totalClasses += classes.length;
        totalState += state.length;
        totalLines += fileEntry.lines;
        totalDynamic += fileEntry.dynamicImports || 0;
        if (isTestFile(fileEntry.relativePath, fileEntry.language)) totalTests += 1;

        const entry = {
            file: fileEntry.relativePath,
            language: fileEntry.language,
            lines: fileEntry.lines,
            functions: functions.length,
            classes: classes.length,
            state: state.length
        };

        if (options.detailed) {
            entry.symbols = { functions, classes, state };
        }

        files.push(entry);
    }

    // Hints: top files by function count and lines
    const hintLimit = options.all ? Infinity : 3;
    const topFunctionFiles = [...files]
        .sort((a, b) => b.functions - a.functions || b.lines - a.lines)
        .filter(f => f.functions > 0)
        .slice(0, hintLimit)
        .map(f => ({ file: f.file, functions: f.functions }));

    const topLineFiles = [...files]
        .sort((a, b) => b.lines - a.lines)
        .slice(0, hintLimit)
        .map(f => ({ file: f.file, lines: f.lines }));

    // Entry point candidates
    const entryPattern = /(main|index|server|app)\.(js|jsx|ts|tsx|py|go|rs|java)$/i;
    const entryFiles = files
        .filter(f => entryPattern.test(f.file))
        .slice(0, options.all ? Infinity : 5)
        .map(f => f.file);

    // Also detect entry points from package.json main/exports fields
    const pkgJsonPath = path.join(index.root, 'package.json');
    try {
        const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8'));
        const mainField = pkgJson.main || pkgJson.module;
        if (mainField) {
            const mainFile = path.relative(index.root, path.resolve(index.root, mainField));
            if (files.some(f => f.file === mainFile) && !entryFiles.includes(mainFile)) {
                entryFiles.unshift(mainFile);
            }
        }
    } catch {
        // No package.json or invalid JSON — skip
    }

    // Apply top limit for detailed mode to avoid massive output
    const top = options.top > 0 ? options.top : (options.detailed && !options.all ? 50 : Infinity);
    let hiddenFiles = 0;
    let displayFiles = files;
    if (top < files.length) {
        hiddenFiles = files.length - top;
        displayFiles = files.slice(0, top);
    }

    // Count files with no symbols (generated/empty files)
    const emptyFiles = files.filter(f => f.functions === 0 && f.classes === 0 && f.state === 0).length;

    return {
        meta: {
            // `complete` describes this returned list, while the narrower
            // dynamic-import fact has an unambiguous name of its own.
            complete: hiddenFiles === 0 && totalDynamic === 0,
            noDynamicImports: totalDynamic === 0,
            skipped: 0,
            dynamicImports: totalDynamic,
            uncertain: 0,
            projectLanguage: index._getPredominantLanguage(),
            ...(fileFilter && { filteredBy: options.file, matchedFiles: files.length }),
            ...(options.in && { scopedTo: options.in }),
            ...(emptyFiles > 0 && fileFilter && { emptyFiles })
        },
        totals: {
            files: files.length,
            lines: totalLines,
            functions: totalFunctions,
            classes: totalClasses,
            state: totalState,
            testFiles: totalTests
        },
        summary: {
            topFunctionFiles,
            topLineFiles,
            entryFiles
        },
        files: displayFiles,
        hiddenFiles
    };
}

/**
 * Project trust report. Tells the caller how much UCN itself trusts the index
 * for this project: sampled resolution evidence, blind spots (dynamic imports, eval,
 * reflection), parse failures, and a quick verdict.
 *
 * Cheap-by-default: counts + blind-spot scan are O(files). The expensive
 * confidence-coverage computation is deferred unless options.deep is set
 * (then samples a slice of symbols).
 *
 * @param {object} index - ProjectIndex
 * @param {object} options - { deep, sampleSize, in, file }
 */
function doctor(index, options = {}) {
    const projectLanguage = index._getPredominantLanguage();
    const staticSpecialImports = projectLanguage &&
        !langTraits(projectLanguage)?.hasDynamicImports;
    const importBlindspotLabel = staticSpecialImports
        ? (projectLanguage === 'rust' ? 'glob import(s)' : 'blank/dot import(s)')
        : 'dynamic import(s)';
    const normalizedExclude = Array.isArray(options.exclude)
        ? options.exclude.filter(Boolean)
        : (options.exclude
            ? String(options.exclude).split(',').map(s => s.trim()).filter(Boolean)
            : []);
    const hasFilter = !!(options.in || options.file || normalizedExclude.length > 0);
    const matchInFilter = (rel) => matchesReportingScope(index, rel, options);

    const fileCounts = { total: 0, scanned: 0 };
    const langs = {};
    let totalSymbols = 0;  // counted post-filter for accuracy when --in is set
    // Each category tracks: count = total OCCURRENCES (uses), fileCount = TRUE
    // number of files affected (uncapped), files = a capped sample for display.
    // Keeping count and fileCount distinct is what lets the formatter say
    // "481 uses in 121 files" instead of mislabeling a file count as uses or
    // presenting the 10-file display cap as the population (field-report #2).
    const BLINDSPOT_FILE_CAP = 10;
    const blindSpots = {
        dynamicImports: { count: 0, fileCount: 0, files: [] },
        evalCalls:      { count: 0, fileCount: 0, files: [] },
        reflection:     { count: 0, fileCount: 0, files: [] },
        computedDispatch:{ count: 0, fileCount: 0, files: [] },
        parseFailures:  { count: 0, fileCount: 0, files: [] },
        parseRecoveries:{ count: 0, fileCount: 0, files: [] },
        unsupportedSources: {
            count: 0, fileCount: 0, files: [], languages: {}, extensions: {},
        },
        skippedSources: { count: 0, fileCount: 0, files: [], reasons: {} },
    };

    const computedDispatch = projectComputedDispatch(index);
    for (const [filePath, fe] of index.files) {
        fileCounts.total++;
        const rel = fe.relativePath || filePath;
        if (!matchInFilter(rel)) continue;
        fileCounts.scanned++;

        const lang = fe.language || 'unknown';
        if (!langs[lang]) langs[lang] = { files: 0, symbols: 0, lines: 0 };
        langs[lang].files++;
        langs[lang].symbols += (fe.symbols || []).length;
        langs[lang].lines += fe.lines || 0;
        totalSymbols += (fe.symbols || []).length;

        const recordBlind = (cat, occurrences) => {
            if (occurrences <= 0) return;
            cat.count += occurrences;
            cat.fileCount++;
            if (cat.files.length < BLINDSPOT_FILE_CAP) cat.files.push(rel);
        };

        if (fe.dynamicImports && fe.dynamicImports > 0) recordBlind(blindSpots.dynamicImports, fe.dynamicImports);
        if (computedDispatch.has(filePath)) {
            recordBlind(blindSpots.computedDispatch,
                computedDispatch.get(filePath).length);
        }
        if (fe.parseError) recordBlind(blindSpots.parseFailures, 1);
        if (fe.parseRecovery) recordBlind(blindSpots.parseRecoveries, 1);

        // Code execution and reflection: call sites of each language's
        // vocabulary (langTraits().reflectionApi), counted in the file's
        // tree when it was indexed. The completeness footer reads the same
        // two numbers, so the two never drift, and no file is read here.
        recordBlind(blindSpots.evalCalls, fe.evalUses || 0);
        recordBlind(blindSpots.reflection, fe.reflectionUses || 0);
    }

    // Files that failed before a fileEntry could be created are absent from
    // index.files, so the loop above can never see them. They are the most
    // important parse failures to surface: otherwise doctor can report a
    // clean index precisely when entire files are missing from it.
    const recordedParseFailureFiles = new Set(blindSpots.parseFailures.files);
    for (const failedPath of index.failedFiles || []) {
        const rel = path.relative(index.root, failedPath);
        if (!matchInFilter(rel) || recordedParseFailureFiles.has(rel)) continue;
        blindSpots.parseFailures.count++;
        blindSpots.parseFailures.fileCount++;
        fileCounts.failed = (fileCounts.failed || 0) + 1;
        if (blindSpots.parseFailures.files.length < BLINDSPOT_FILE_CAP) {
            blindSpots.parseFailures.files.push(rel);
        }
        recordedParseFailureFiles.add(rel);
    }

    // Project-wide discovery also records common source languages for which
    // UCN has no parser. These are not parse failures: they are an explicit
    // engine boundary and a required grep/ripgrep handoff.
    for (const skipped of index.unsupportedFiles || []) {
        const rel = skipped.relativePath;
        if (!matchInFilter(rel)) continue;
        const unsupported = blindSpots.unsupportedSources;
        unsupported.count++;
        unsupported.fileCount++;
        unsupported.languages[skipped.language] =
            (unsupported.languages[skipped.language] || 0) + 1;
        unsupported.extensions[skipped.extension] =
            (unsupported.extensions[skipped.extension] || 0) + 1;
        if (unsupported.files.length < BLINDSPOT_FILE_CAP) unsupported.files.push(rel);
    }
    fileCounts.unsupported = blindSpots.unsupportedSources.fileCount;

    // Source that is not indexed, from the one model every claim uses
    // (core/source-universe.js): files searched as text only (a bundle, an
    // excluded path, an oversized file; unsupported languages are counted
    // above) and paths nothing can be read from. `unsearchable` is the part
    // no name can be cleared against.
    const sourceUniverse = require('./source-universe').universe(index);
    let unsearchablePaths = 0;
    const noteSkipped = (rel, reason) => {
        // The root configuration governs discovery even in a subdirectory.
        if (reason !== 'invalid-config' && !matchInFilter(rel)) return false;
        const skipped = blindSpots.skippedSources;
        skipped.count++;
        skipped.fileCount++;
        skipped.reasons[reason] = (skipped.reasons[reason] || 0) + 1;
        if (skipped.files.length < BLINDSPOT_FILE_CAP) skipped.files.push(rel);
        return true;
    };
    for (const entry of sourceUniverse.textOnly) {
        if (entry.reason === 'unsupported-language') continue;
        noteSkipped(entry.relativePath, entry.reason);
    }
    for (const entry of sourceUniverse.opaque) {
        if (!noteSkipped(entry.relativePath, entry.reason || 'unknown')) continue;
        unsearchablePaths++;
        // The path alone does not say which setting could not be used.
        if (entry.reason === 'invalid-config' && entry.detail) {
            blindSpots.skippedSources.configError = entry.detail;
        }
    }
    blindSpots.skippedSources.unsearchable = unsearchablePaths;
    fileCounts.skipped = blindSpots.skippedSources.fileCount;

    // C/C++ token-pasting macro invocations whose expansion cannot be
    // computed (fix #362). Deep mode only: it reads the calls of every
    // C/C++ file.
    if (options.deep && [...index.files.values()].some(fe => langTraits(fe.language)?.textualIncludes)) {
        const { macroExpansionSummary } = require('./macro-expansion');
        const summary = macroExpansionSummary(index);
        blindSpots.macroPasteDispatch = {
            count: summary.blind.count,
            fileCount: summary.blind.fileCount,
            files: summary.blind.files,
            expandedSites: summary.sites,
            unexpandedPatterns: summary.patterns.length,
        };
    }

    // Rust macro_rules! invocations of project macros that could not be
    // expanded (fix #374): read from the persisted per-file records.
    if ([...index.files.values()].some(fe => fe.rustMacroExpansion)) {
        const { rustMacroExpansionSummary } = require('./rust-macro-expansion');
        const summary = rustMacroExpansionSummary(index);
        if (summary.sites > 0 || summary.blind.count > 0) {
            blindSpots.macroRulesExpansion = {
                count: summary.blind.count,
                fileCount: summary.blind.fileCount,
                files: summary.blind.files,
                expandedSites: summary.sites,
                ...(summary.blind.reasons && { reasons: summary.blind.reasons }),
            };
        }
    }

    // Evidence profile — sampled only in deep mode. This is deliberately NOT
    // called "accuracy" or "coverage": it describes how UCN classified edges
    // it found. Compiler/LSP oracle evaluation is the accuracy measurement.
    let evidenceProfile = null;
    if (options.deep || options.sampleSize) {
        evidenceProfile = computeEvidenceProfile(index, {
            sampleSize: options.sampleSize || 200,
            matchInFilter,
        });
    }

    // Cache info
    let cache = { fresh: null };
    try {
        cache.fresh = !index.isCacheStale();
        cache.buildMs = index.buildTime || null;
    } catch (e) { /* ignore */ }

    const blindSignals = [];
    if (blindSpots.parseFailures.count > 0) blindSignals.push(`${blindSpots.parseFailures.count} parse failure(s)`);
    if (blindSpots.parseRecoveries.count > 0) blindSignals.push(`${blindSpots.parseRecoveries.count} parse-recovery file(s)`);
    if (blindSpots.evalCalls.count > 0) blindSignals.push(`${blindSpots.evalCalls.count} eval/exec use(s) in ${blindSpots.evalCalls.fileCount} file(s)`);
    if (blindSpots.reflection.count > 0) blindSignals.push(`${blindSpots.reflection.count} reflection use(s) in ${blindSpots.reflection.fileCount} file(s)`);
    if (blindSpots.computedDispatch.count > 0) {
        blindSignals.push(`${blindSpots.computedDispatch.count} computed dispatch call(s) in ${blindSpots.computedDispatch.fileCount} file(s)`);
    }
    if (blindSpots.macroPasteDispatch?.count > 0) {
        blindSignals.push(`${blindSpots.macroPasteDispatch.count} token-pasting macro dispatch invocation(s) not expanded in ${blindSpots.macroPasteDispatch.fileCount} file(s)`);
    }
    if (blindSpots.macroRulesExpansion?.count > 0) {
        blindSignals.push(`${blindSpots.macroRulesExpansion.count} macro_rules! invocation(s) not expanded in ${blindSpots.macroRulesExpansion.fileCount} file(s)`);
    }
    if (blindSpots.dynamicImports.count > 0) blindSignals.push(`${blindSpots.dynamicImports.count} ${importBlindspotLabel} in ${blindSpots.dynamicImports.fileCount} file(s)`);
    if (blindSpots.unsupportedSources.count > 0) {
        const mix = Object.entries(blindSpots.unsupportedSources.languages)
            .map(([language, count]) => `${language} ${count}`)
            .join(', ');
        blindSignals.push(`${blindSpots.unsupportedSources.count} unsupported source file(s): ${mix}`);
    }
    if (blindSpots.skippedSources.count > 0) {
        const reasons = Object.entries(blindSpots.skippedSources.reasons)
            .map(([reason, count]) => `${reason} ${count}`).join(', ');
        blindSignals.push(`${blindSpots.skippedSources.count} source path(s) not indexed: ${reasons}`);
    }

    // Trust is task-specific. A healthy index can be excellent for navigation
    // while still requiring review before a breaking refactor or deletion.
    // Never infer semantic accuracy from rule-assigned confidence decimals.
    const unsupportedCount = blindSpots.unsupportedSources.count;
    const incompleteIndex = blindSpots.parseFailures.count > 0 ||
        blindSpots.parseRecoveries.count > 0 || cache.fresh === false ||
        !!index.truncated || unsupportedCount > 0 || blindSpots.skippedSources.count > 0;
    const indexLevel = fileCounts.scanned === 0 && unsupportedCount > 0 ? 'UNSUPPORTED'
        : fileCounts.scanned === 0 ? 'UNKNOWN'
            : incompleteIndex ? 'PARTIAL' : 'HIGH';
    const indexReason = fileCounts.scanned === 0 && unsupportedCount > 0
        ? `0 supported files indexed; ${unsupportedCount} unsupported source file(s) require grep/ripgrep`
        : fileCounts.scanned === 0 ? 'empty scope'
        : blindSpots.parseFailures.count > 0
            ? `${blindSpots.parseFailures.count} file(s) failed to parse`
            : blindSpots.parseRecoveries.count > 0
                ? `${blindSpots.parseRecoveries.count} file(s) required parser recovery; indexed results may be partial`
                : cache.fresh === false ? 'index cache is stale'
                    : index.truncated ? `file discovery stopped at maxFiles=${index.truncated.maxFiles}`
                        : unsearchablePaths > 0
                            ? `${unsearchablePaths} path(s) could not be searched; no caller account is complete until they can`
                        : blindSpots.skippedSources.count > 0
                            ? `${blindSpots.skippedSources.count} source file(s) are searched as text only; a name that occurs in them is listed, not analyzed`
                        : unsupportedCount > 0
                            ? `${fileCounts.scanned} supported file(s) indexed; ${unsupportedCount} unsupported source file(s) require grep/ripgrep`
                            : 'fresh index; no parse failures';

    let evidenceLevel = 'UNKNOWN';
    let evidenceReason = 'not sampled; run --deep for a stratified evidence profile';
    if (evidenceProfile) {
        if (evidenceProfile.total === 0) {
            evidenceLevel = 'NONE';
            evidenceReason = 'sample contained no caller edges';
        } else {
            const confirmedShare = evidenceProfile.confirmed / evidenceProfile.total;
            // Confirmed share is a classification mix, not accuracy and not a
            // readiness score. A conservative engine can be excellent while
            // intentionally routing many edges to visible unverified bands.
            evidenceLevel = evidenceProfile.adequate ? 'PROFILED' : 'LIMITED';
            evidenceReason = `${(confirmedShare * 100).toFixed(1)}% confirmed-evidence edges across ${evidenceProfile.sampled} pinned definitions`;
            if (!evidenceProfile.adequate) evidenceReason += '; sample too small for a readiness decision';
        }
    }

    const dynamicCount = blindSpots.evalCalls.count + blindSpots.reflection.count +
        blindSpots.dynamicImports.count + blindSpots.computedDispatch.count;
    const semanticLevel = blindSpots.parseFailures.count > 0 || blindSpots.parseRecoveries.count > 0 ? 'LOW'
        : unsupportedCount > 0 ? 'PARTIAL'
            : dynamicCount > 0 ? 'REVIEW' : 'UNKNOWN';
    const semanticReason = blindSignals.length
        ? `semantic recall may miss runtime-resolved edges: ${blindSignals.join(', ')}`
        : 'no known runtime blind spots detected; alias/dynamic completeness is not compiler-verified locally';

    const navigationLevel = indexLevel;
    // A path nothing can be read from leaves every caller account
    // incomplete, which is what blocks `check`: the two must agree.
    const hardIndexRisk = blindSpots.parseFailures.count > 0 ||
        blindSpots.parseRecoveries.count > 0 || cache.fresh === false || !!index.truncated ||
        unsearchablePaths > 0;
    const refactorLevel = indexLevel === 'UNKNOWN' ? 'UNKNOWN'
        : indexLevel === 'UNSUPPORTED' ? 'UNSUPPORTED'
            : hardIndexRisk ? 'LOW'
                : unsupportedCount > 0 ? 'PARTIAL' : 'REVIEW';
    const deletionLevel = refactorLevel === 'LOW' ? 'LOW' : 'REVIEW';
    const dimensions = {
        index: { level: indexLevel, reason: indexReason },
        evidence: { level: evidenceLevel, reason: evidenceReason },
        semanticRecall: { level: semanticLevel, reason: semanticReason },
        navigation: { level: navigationLevel, reason: indexReason },
        refactor: {
            level: refactorLevel,
            reason: indexLevel === 'UNKNOWN'
                ? 'no supported source scope was indexed'
                : indexLevel === 'UNSUPPORTED'
                    ? 'UCN cannot analyze this source scope; use grep/ripgrep and a language-native tool'
                    : unsupportedCount > 0
                        ? 'supported files are analyzable, but skipped language files require grep/ripgrep before cross-language changes'
                        : 'text-ground accounting is available; aliases, reflection, and unverified edges still require review',
        },
        deletion: {
            level: deletionLevel,
            reason: 'deletion additionally requires usages/deadcode review and tests; caller accounting alone is insufficient',
        },
    };
    // `repo` is an orientation/navigation command. Its headline must answer
    // that task, while refactor/deletion remain separately visible dimensions.
    const trust = navigationLevel;
    const trustReason = dimensions.navigation.reason;

    return {
        root: index.root,
        projectLanguage,
        version: require('../package.json').version,  // running ucn version — surfaces MCP/CLI drift (field-report #3)
        files: fileCounts,
        symbols: totalSymbols,
        languages: langs,
        blindSpots,
        // What completeness claims range over: text-only, unsearchable and
        // declared-outside paths, stated here once.
        scope: require('./source-universe').scopeSummary(index),
        evidenceProfile,
        cache,
        commandTrust: summarizeCommandTrust(),
        trust,
        trustReason,
        trustScope: 'navigation-readiness',
        dimensions,
        ...(hasFilter && {
            filter: {
                ...(options.file && { file: options.file }),
                ...(options.in && { in: options.in }),
                ...(normalizedExclude.length > 0 && { exclude: normalizedExclude }),
            },
        }),
    };
}

/**
 * Sample-based coverage: pick up to N symbols, run findCallers, bucket confidence.
 * Doesn't pretend to be exhaustive — meant for a fast trust signal, not an audit.
 */
function computeEvidenceProfile(index, { sampleSize, matchInFilter }) {
    const profile = {
        kind: 'evidence-profile-not-accuracy',
        high: 0, medium: 0, low: 0,
        confirmed: 0, unverified: 0, total: 0,
        sampled: 0, candidateSymbols: 0,
        adequate: false, representative: false,
        byLanguage: Object.create(null), byKind: Object.create(null),
    };
    const groups = new Map();
    const seenHandles = new Set();
    for (const [, arr] of index.symbols) {
        for (const sym of arr) {
            if (!sym || !sym.relativePath || !matchInFilter(sym.relativePath)) continue;
            if (sym.type !== 'method' && sym.type !== 'function' && sym.type !== 'constructor') continue;
            const handle = `${sym.relativePath}:${sym.startLine}:${sym.name}`;
            if (seenHandles.has(handle)) continue;
            seenHandles.add(handle);
            const lang = index.files.get(sym.file)?.language || 'unknown';
            const key = `${lang}:${sym.type}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push({ sym, handle, lang });
        }
    }
    profile.candidateSymbols = seenHandles.size;
    for (const items of groups.values()) {
        items.sort((a, b) => codeUnitCompare(a.handle, b.handle));
    }

    // Round-robin across language+kind buckets so discovery order, duplicate
    // names, and one large language cannot dominate the verdict.
    const orderedGroups = [...groups.entries()].sort((a, b) => codeUnitCompare(a[0], b[0]));
    const sample = [];
    for (let round = 0; sample.length < sampleSize; round++) {
        let added = false;
        for (const [, items] of orderedGroups) {
            if (items[round]) {
                sample.push(items[round]);
                added = true;
                if (sample.length >= sampleSize) break;
            }
        }
        if (!added) break;
    }
    profile.sampled = sample.length;

    for (const { sym, lang } of sample) {
        profile.byLanguage[lang] = (profile.byLanguage[lang] || 0) + 1;
        profile.byKind[sym.type] = (profile.byKind[sym.type] || 0) + 1;
        const callers = index.findCallers(sym.name, {
            includeMethods: true,
            includeUncertain: true,
            targetDefinitions: [sym],
            collectAccount: true,
        });
        const allEdges = [...callers, ...(callers.unverifiedEntries || [])];
        const seenSites = new Set();
        for (const c of allEdges) {
            const rel = c.relativePath ||
                (c.file && path.isAbsolute(c.file) ? path.relative(index.root, c.file) : c.file);
            if (!matchInFilter(rel)) continue;
            const site = `${c.file || c.relativePath}:${c.line}:${c.tier || c.reason || ''}`;
            if (seenSites.has(site)) continue;
            seenSites.add(site);
            const conf = c.confidence != null ? c.confidence : 0;
            profile.total++;
            if (c.tier === 'unverified' || c.reason) profile.unverified++;
            else profile.confirmed++;
            if (conf > 0.8) profile.high++;
            else if (conf >= 0.5) profile.medium++;
            else profile.low++;
        }
    }
    const representedGroups = Object.keys(profile.byLanguage).length;
    profile.representative = representedGroups === new Set(
        [...groups.keys()].map(k => k.split(':')[0])
    ).size;
    const minSymbols = Math.min(30, profile.candidateSymbols);
    profile.adequate = profile.sampled >= minSymbols && profile.total >= 20 && profile.representative;
    return profile;
}

/**
 * orient — one-call cold-repo orientation: size + language mix, densest
 * directories, entry files and shared dependencies, most-called functions, and the doctor
 * trust verdict. Composes existing engine reads; counts and pointers only
 * (no caller claims, so no account — the toc/stats category).
 */
// Orientation's HOT list is exact unless exact refinement would examine more
// call records than this (fix #382; a count of 10000 refinements before, fix
// #340/#365). A production ranking charges its bound only with production
// call records and scans only production files, so exact lists on real
// projects examine well under a million records (django ~450k, tokio ~500k).
// The budget binds only on very large repositories (kubernetes), where the
// header says the ranking is approximate.
const ORIENT_HOT_WORK_BUDGET = 1500000;
// `repo --sections=stats --hot` ranks by all callers and is the explicit
// request for an exact list: a larger budget, disclosed the same way.
const STATS_HOT_WORK_BUDGET = 8000000;
// When a ceiling-order walk exhausts its budget, this share of it again is
// spent completing the ranking in fair-share order.
const HOT_COMPLETION_BUDGET_SHARE = 0.5;

// Use the same one-hop file edges as deps. An import can mean a package
// dependency (or even a whole namespace), never evidence of a call.
function orientationMap(index, files, entries, { top, includeTests }) {
    const roots = new Map();
    for (const entry of entries) {
        const file = files.get(entry.absoluteFile);
        if (!file) continue;
        const previous = roots.get(entry.absoluteFile);
        if (!previous) {
            roots.set(entry.absoluteFile, { file, count: 1, entry, dir: path.dirname(file), links: [] });
        } else {
            previous.count++;
        }
    }

    const targets = new Map();
    for (const file of files.keys()) {
        const root = roots.get(file);
        for (const dependency of index.importGraph.get(file) || []) {
            if (file === dependency || !files.has(dependency)) continue;
            let target = targets.get(dependency);
            if (!target) {
                target = { file: files.get(dependency), dependents: 0, fromEntries: [] };
                targets.set(dependency, target);
            }
            target.dependents++;
            if (root) {
                root.links.push(target);
                target.entryDir ??= root.dir;
                if (target.entryDir !== root.dir) target.crossesDirs = true;
            }
        }
    }

    // Favor entry files that meet at dependencies across directories.
    // A folder full of related scripts should not crowd out other surfaces.
    // Choose the samples by rank, then present them in canonical path order.
    const byPath = (a, b) => codeUnitCompare(a.file, b.file);
    const ranked = [...roots.values()];
    for (const root of ranked) root.shared = root.links.filter(t => t.crossesDirs).length;
    ranked.sort((a, b) => b.shared - a.shared || b.links.length - a.links.length || byPath(a, b));
    const shown = ranked.slice(0, top || 3);
    const shared = [...targets.values()].filter(target => target.dependents > 1);
    for (const root of shown) {
        for (const target of root.links) target.fromEntries.push(root.file);
    }
    shared.sort((a, b) => b.fromEntries.length - a.fromEntries.length ||
        b.dependents - a.dependents || byPath(a, b));
    const dependencies = shared.slice(0, top || 4);
    // The suggestion is pasted into a shell. Only suggest a file shown
    // here, and prefer a detected entry with local dependencies.
    const safe = row => /^[a-zA-Z0-9_./-]+$/.test(row.file) && !row.file.startsWith('-');
    const start = shown.find(row => row.links.length && safe(row)) || dependencies.find(safe);
    const entryFiles = shown.sort(byPath).map(({ file, count, entry, links }) => {
        const row = { file, count, dependencies: links.length };
        // A callback or a route may point at registration syntax. Only
        // suggest a symbol if that location pins a unique declaration.
        if (count === 1) {
            row.line = entry.line;
            const matches = (index.symbols.get(entry.name) || []).filter(symbol =>
                symbol.file === entry.absoluteFile && symbol.startLine === entry.line);
            if (matches.length === 1) row.handle = formatSymbolHandle(matches[0]);
        }
        return row;
    });
    return {
        excludeTests: includeTests !== true,
        entryFileCount: roots.size,
        entryFiles,
        sharedCount: shared.length,
        shared: dependencies.sort(byPath).map(({ file, dependents, fromEntries }) =>
            ({ file, dependents, fromEntries: fromEntries.sort(codeUnitCompare) })),
        ...(start && { dependencyFile: start.file }),
    };
}

function orient(index, options = {}) {
    const top = options.top || 8;
    const scope = {
        file: options.file,
        in: options.in,
        exclude: options.exclude,
    };
    const { isTestPath } = lazySharedModule();
    const files = new Map();
    const dirMap = new Map();
    for (const [file, fe] of index.files) {
        const rp = fe.relativePath;
        if (!rp || !matchesReportingScope(index, rp, scope)) continue;
        if (options.includeTests === true || !isTestPath(rp)) files.set(file, rp);
        const slash = rp.lastIndexOf('/');
        const dir = slash === -1 ? '.' : rp.slice(0, slash);
        const e = dirMap.get(dir) || { dir, files: 0, symbols: 0 };
        e.files += 1;
        e.symbols += (fe.symbols || []).length;
        dirMap.set(dir, e);
    }
    const health = doctor(index, scope);

    // Densest directories (leaf dirname rollup — "where does the code live")
    const dirs = [...dirMap.values()]
        .sort((a, b) => b.symbols - a.symbols || codeUnitCompare(a.dir, b.dir))
        .slice(0, top);

    // Entry-point counts by type — orientation must not fail on detection
    let entrypoints = null;
    let entries = [];
    try {
        const { detectEntrypoints } = require('./entrypoints');
        const { addTestExclusions } = lazySharedModule();
        const orientExclude = Array.isArray(options.exclude)
            ? options.exclude
            : (options.exclude
                ? String(options.exclude).split(',').map(s => s.trim()).filter(Boolean)
                : []);
        // Same default as the entrypoints command: the orientation count
        // describes the project's own entry surface, not test fixtures.
        const detected = detectEntrypoints(index, {
            file: options.file,
            exclude: options.includeTests === true
                ? orientExclude
                : addTestExclusions(orientExclude),
        });
        const eps = Array.isArray(detected)
            ? detected.filter(entry => matchesReportingScope(
                index, entry.relativePath || entry.file, scope))
            : detected;
        if (Array.isArray(eps)) {
            entries = eps;
            const byType = new Map();
            for (const e of eps) byType.set(e.type, (byType.get(e.type) || 0) + 1);
            entrypoints = {
                total: eps.length,
                byType: [...byType.entries()]
                    .map(([type, count]) => ({ type, count }))
                    .sort((a, b) => b.count - a.count || codeUnitCompare(a.type, b.type)),
            };
        }
    } catch { /* detection error → entrypoints stays null, rendered as unavailable */ }

    const navigation = orientationMap(index, files, entries, options);
    // When multiple entry files visibly converge, that gives the reader a
    // concrete path into the project. Avoid the separate caller sweeps on
    // this first look. Never vary the answer based on a warm HOT cache.
    const deferRanking = options.preferMap && !options.top &&
        navigation.shared.some(dep => dep.fromEntries.length > 1);
    const stats = getStats(index, {
        ...scope,
        hot: !deferRanking,
        top,
        // A production-only call count is useful only when the selected scope
        // actually contains production files. In an all-test repository it
        // would erase the raw ranking that orient promises as its fallback.
        productionCallsOnly: options.includeTests !== true && files.size > 0,
        ...(Number.isInteger(options.hotRefineBudget) && options.hotRefineBudget > 0 &&
            { maxRefine: options.hotRefineBudget }),
        workBudget: Number.isFinite(options.hotWorkBudget) && options.hotWorkBudget > 0
            ? options.hotWorkBudget : ORIENT_HOT_WORK_BUDGET,
    });

    // Orientation wants the ENGINE's hot functions, not fixture helpers —
    // prefer production-path entries (labeled as such by the formatter);
    // an all-test project falls back to the raw ranking.
    const allHot = (stats.hot?.items || []).map(i => ({
        name: i.name,
        file: i.file,
        line: i.startLine,
        callCount: i.callCount,
        ...(i.className ? { className: i.className } : {}),
    }));
    const prodHot = allHot.filter(i => i.file && !isTestPath(i.file));
    const production = prodHot.length > 0;
    const hotItems = (production ? prodHot : allHot).slice(0, top);
    const hottestProd = hotItems[0];
    let suggest = hottestProd?.name;
    if (suggest && index.symbols.get(suggest)?.length > 1) {
        suggest = formatSymbolHandle({ ...hottestProd, startLine: hottestProd.line });
    }
    // A standalone program may have no local imports. Prefer the actual
    // entry to a frequent helper if there is a unique, pinnable declaration.
    suggest = navigation.entryFiles.find(root => root.handle)?.handle || suggest;
    // The suggestion is also pasted into a shell command.
    if (!suggest || !/^[a-zA-Z0-9_./:-]+$/.test(suggest) || suggest.startsWith('-')) suggest = null;

    return {
        root: stats.root,
        ...(options.in && { scope: options.in }),
        ...(options.file && !options.in && { scope: options.file }),
        files: stats.files,
        symbols: stats.symbols,
        buildTime: stats.buildTime,
        buildTimeNote: stats.buildTimeNote,
        byLanguage: stats.byLanguage,
        dirs,
        hot: deferRanking ? { deferred: true, reason: 'shared-entry-dependencies', items: [] } : {
            total: stats.hot?.total ?? 0,
            totalKind: stats.hot?.totalKind || 'confirmed',
            refined: stats.hot?.refined ?? 0,
            ...(stats.hot?.budgetExhausted && {
                budgetExhausted: true,
                ...(stats.hot.maxRefine !== undefined
                    ? { maxRefine: stats.hot.maxRefine }
                    : { workBudget: stats.hot.workBudget, work: stats.hot.work }),
            }),
            top,
            production,
            items: hotItems,
        },
        entrypoints,
        navigation,
        trust: {
            level: health.trust,
            projectLanguage: health.projectLanguage,
            blindSpots: {
                dynamicImports: health.blindSpots?.dynamicImports?.count ?? 0,
                evalCalls: health.blindSpots?.evalCalls?.count ?? 0,
                reflection: health.blindSpots?.reflection?.count ?? 0,
                computedDispatch: health.blindSpots?.computedDispatch?.count ?? 0,
                parseFailures: health.blindSpots?.parseFailures?.count ?? 0,
                parseRecoveries: health.blindSpots?.parseRecoveries?.count ?? 0,
                unsupportedSources: health.blindSpots?.unsupportedSources?.count ?? 0,
                skippedSources: health.blindSpots?.skippedSources?.count ?? 0,
            },
        },
        unsupportedSources: health.blindSpots?.unsupportedSources ?? null,
        skippedSources: health.blindSpots?.skippedSources ?? null,
        projectLanguage: health.projectLanguage,
        suggest,
    };
}

module.exports = { getStats, getToc, doctor, orient };
