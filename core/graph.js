/**
 * core/graph.js — Graph and file-dependency analysis
 *
 * Extracted from project.js. All functions take an `index` (ProjectIndex)
 * as the first argument instead of using `this`.
 */

'use strict';

const { isGoExportedName } = require('../languages/utils');
const path = require('path');
const { codeUnitCompare } = require('./shared');
const { extractImports, resolveImport, rustModDeclarationFiles, isUnresolvedExpression } = require('./imports');
const { langTraits } = require('../languages');
const { esmApi, inJsNamespace, esmDeclarationFilter } = require('./esm-api');
const { isTestFile } = require('./discovery');

function importDeferralFields(imp, fileEntry) {
    // A project-local typing module can expose a true TYPE_CHECKING flag.
    // Parser spelling evidence alone cannot prove that guard runtime-false.
    if (imp.deferredReason === 'type-checking' && fileEntry.moduleResolved?.typing) {
        return { deferred: false };
    }
    return { deferred: !!imp.deferred,
        ...(imp.deferredReason && { deferredReason: imp.deferredReason }) };
}

// One module spelling can belong to distinct declarations in the same
// file. Rust mod declarations carry paths and cfg-selected alternatives.
// Resolve them with the graph builder, keeping each declaration separate.
function rustModTargets(index, filePath, entry, details, includeUnindexed = false) {
    if (!details.some(detail => detail.type === 'mod')) return null;
    const targets = new Map();
    const source = { symbols: entry.symbols, importDetails: details };
    const record = (detail, file) => targets.set(detail, file);
    rustModDeclarationFiles(filePath, source, file => index.files.has(file), null, record);
    if (includeUnindexed && details.some(d => d.type === 'mod' && !targets.has(d))) {
        const fs = require('fs');
        rustModDeclarationFiles(filePath, source, file => {
            try { return fs.statSync(file, { throwIfNoEntry: false })?.isFile(); }
            catch { return false; }
        }, null, (detail, file) => { if (!targets.has(detail)) record(detail, file); });
    }
    return targets;
}

function importKey(index, detail) {
    return detail.type === 'using' ? require('./graph-build')._csharpUsingModule(index, detail) : detail.module;
}

function rawImportDetails(index, file, entry) {
    return entry.importDetails || extractImports(index._readFile(file), entry.language).imports;
}

/**
 * Resolve imports in a file
 * @param {object} index - ProjectIndex instance
 * @param {string} filePath - File to analyze
 * @returns {Array} Resolved imports
 */
function imports(index, filePath) {
    const resolved = index.resolveFilePathForQuery(filePath);
    if (typeof resolved !== 'string') return resolved;

    const normalizedPath = resolved;
    const fileEntry = index.files.get(normalizedPath);
    if (!fileEntry) {
        return { error: 'file-not-found', filePath };
    }

    try {
        const rawImports = rawImportDetails(index, normalizedPath, fileEntry);
        const mods = rustModTargets(index, normalizedPath, fileEntry, rawImports, true);

        return rawImports.map(imp => {
            // Every parser records the import's AST line; use it directly.
            // (The old substring re-derivation matched 'os' inside 'osmosis',
            // comments, and collapsed repeated modules to the first line.)
            const line = imp.line ?? null;

            // Skip imports with null module (e.g. Rust include! with dynamic path)
            if (!imp.module) {
                return {
                    module: null,
                    names: imp.names?.slice(),
                    type: imp.type,
                    resolved: null,
                    isExternal: false,
                    isDynamic: true,
                    line,
                    ...importDeferralFields(imp, fileEntry),
                };
            }

            if (isUnresolvedExpression(imp)) {
                return {
                    module: imp.module,
                    names: imp.names?.slice(),
                    type: imp.type,
                    resolved: null,
                    isExternal: false,
                    isDynamic: true,
                    line,
                    ...importDeferralFields(imp, fileEntry),
                };
            }

            // The graph already knows the effective package or header.
            // A second bare-path lookup can silently find a namesake.
            const key = importKey(index, imp);
            const relative = fileEntry.moduleResolved?.[key];
            let resolvedPath = typeof relative === 'string' ? path.resolve(index.root, relative) : null;
            if (imp.type === 'mod') {
                resolvedPath = mods.get(imp);
            } else {
                // A namespace-relative using also registers its short
                // spelling. It is not evidence for a using at another scope.
                if (imp.type === 'using' && resolvedPath &&
                    !require('./graph-build')._csharpUsingKeys(index.files.get(resolvedPath)).has(key)) {
                    resolvedPath = null;
                }
                if (!resolvedPath) resolvedPath = resolveImport(key, normalizedPath, {
                    aliases: index.config.aliases,
                    includePaths: index.config.includePaths,
                    language: fileEntry.language,
                    root: index.root,
                    workspacePackages: require('./graph-build').jsWorkspacePackagesOf(index),
                });
            }

            // Java package imports: resolve by progressive suffix matching
            // Handles regular, static (com.pkg.Class.method), and wildcard (com.pkg.Class.*) imports
            if (!resolvedPath && fileEntry.language === 'java' && !imp.module.startsWith('.')) {
                resolvedPath = index._resolveJavaPackageImport(imp.module);
            }
            if (!resolvedPath && fileEntry.language === 'csharp') {
                resolvedPath = index._resolveCSharpUsing(key);
            }

            return {
                module: imp.module,
                names: imp.names?.slice(),
                type: imp.type,
                resolved: resolvedPath ? path.relative(index.root, resolvedPath) : null,
                indexed: !!(resolvedPath && index.files.has(resolvedPath)),
                isExternal: !resolvedPath,
                // A string-literal dynamic import (import('./x'), importlib.import_module("x"))
                // is still mechanically dynamic even when the path resolves —
                // `type: 'dynamic'` with `isDynamic: false` was a contradiction.
                isDynamic: imp.type === 'dynamic',
                line,
                ...importDeferralFields(imp, fileEntry),
            };
        });
    } catch (e) {
        return [];
    }
}

const pythonApiScopes = new WeakMap();
function pythonApiScope(entry) {
    let scope = pythonApiScopes.get(entry);
    if (!scope) {
        const { names, local } = entry.apiVisibility || {};
        scope = { local: new Set(local), names: Array.isArray(names) ? new Set(names) : null,
            dynamic: names === null };
        pythonApiScopes.set(entry, scope);
    }
    return scope;
}

/**
 * Decide whether a symbol is exported, using evidence at the right scope:
 * the file-level export list speaks for TOP-LEVEL names only — a struct
 * field or method sharing an exported function's name is not itself exported.
 * Member symbols (className set) are judged by their OWN visibility marker:
 * export/public modifiers, Rust `pub`/`pub(crate)`, or Go capitalization.
 */
function symbolIsExported(symbol, fileEntry, exportedNames) {
    const modifiers = symbol.modifiers || [];
    if (langTraits(fileEntry.language)?.nameReferenceFamily === 'js' && inJsNamespace(fileEntry, symbol)) return false;
    if (fileEntry.language === 'python') {
        if (symbol.className || symbol.isMethod || !symbol.name) return false;
        const api = pythonApiScope(fileEntry);
        if (api.local.has(symbol.nameLine || symbol.startLine)) return false;
        return api.names ? api.names.has(symbol.name) : !symbol.name.startsWith('_');
    }
    if ((fileEntry.language === 'csharp' || fileEntry.language === 'java') &&
        (symbol.className || symbol.enclosingType)) {
        const typeKinds = new Set([
            'class', 'struct', 'interface', 'record', 'enum', 'type',
        ]);
        const typeIsPublic = (name, namespace, seen = new Set()) => {
            const identity = `${namespace || ''}\0${name}`;
            if (seen.has(identity)) return false;
            seen.add(identity);
            return (fileEntry.symbols || []).some(candidate => {
                if (!typeKinds.has(candidate.type) || candidate.name !== name ||
                    (candidate.namespace || null) !== (namespace || null) ||
                    !(candidate.modifiers || []).includes('public')) return false;
                return !candidate.enclosingType || typeIsPublic(
                    candidate.enclosingType, candidate.namespace,
                    new Set(seen));
            });
        };
        if (!typeIsPublic(symbol.className || symbol.enclosingType,
            symbol.namespace)) return false;
    }
    if (langTraits(fileEntry.language)?.exportVisibility === 'capitalization') {
        return symbol.lexicalScopeStartLine == null && isGoExportedName(symbol.name);
    }
    if (modifiers.includes('export') || modifiers.includes('public')) return true;
    if (modifiers.some(m => typeof m === 'string' && /^pub\b/.test(m))) return true;
    // Rust trait-impl members cannot carry `pub` (the compiler forbids it) —
    // their visibility IS the implementing type's (fix #251:
    // `impl Default for Config` methods of a pub Config are publicly
    // callable but were listed nowhere).
    if (symbol.traitImpl && symbol.className && fileEntry.language === 'rust') {
        for (const s of fileEntry.symbols || []) {
            if (s.name === symbol.className &&
                ['struct', 'enum', 'class', 'type'].includes(s.type)) {
                return (s.modifiers || []).some(m => typeof m === 'string' && /^pub\b/.test(m));
            }
        }
        return exportedNames.has(symbol.className);
    }
    if (symbol.className) return false;
    return exportedNames.has(symbol.name);
}

// A broad structural search checks every symbol. Construct each file's
// export set once instead of once per candidate.
function exportedDeclarationFilter(entry) {
    const esm = esmDeclarationFilter(entry);
    if (esm) return esm;
    const names = new Set(entry.exports);
    return symbol => symbolIsExported(symbol, entry, names);
}

/**
 * Signature for export listings: members render as `Class.name(...)` so a
 * Go/Rust/Java method is distinguishable from a free function of the same name.
 */
function formatExportSignature(index, symbol) {
    if (!symbol.className) return index.formatSignature(symbol);
    return index.formatSignature({ ...symbol, name: `${symbol.className}.${symbol.name}` });
}

// A moduleResolved row holds one representative file. A declaration can
// reach many files, and repeated spellings need not reach the same one.
// Recover the actual statements for a known graph edge. Cache only within
// the query so repeated cycle edges share declaration and namespace work.
function importEvidence(index) {
    const sources = new Map();
    const namespaces = new Map();
    return (from, to) => {
        const entry = index.files.get(from);
        const target = index.files.get(to);
        if (!entry || !target) return [];
        const rel = target.relativePath;
        const traits = langTraits(entry.language);
        let source = sources.get(from);
        if (!source) {
            let raw;
            try { raw = rawImportDetails(index, from, entry); }
            catch { raw = []; }
            source = {
                mods: rustModTargets(index, from, entry, raw),
                records: raw.filter(imp => imp.module && !isUnresolvedExpression(imp))
                    .map(imp => ({ imp, key: importKey(index, imp) })),
            };
            sources.set(from, source);
        }
        const matches = [];
        for (const { imp, key } of source.records) {
            const representative = entry.moduleResolved?.[key];
            let spec = imp.module;
            let hit;
            if (imp.type === 'mod') {
                hit = source.mods.get(imp) === to;
            } else if (imp.type === 'using') {
                if (!namespaces.has(to)) {
                    namespaces.set(to, require('./graph-build')._csharpUsingKeys(target));
                }
                hit = namespaces.get(to).has(key);
            } else {
                hit = representative === rel;
                if (!hit && typeof representative === 'string') {
                    if (traits?.packageScope === 'directory') {
                        hit = path.dirname(representative) === path.dirname(rel);
                    } else if (traits?.typeNameScoping === 'package-on-demand' && key.endsWith('.*')) {
                        // Package wildcards span source roots. A type wildcard
                        // (e.g. static p.Type.*) does not import its siblings.
                        const suffix = path.sep + key.slice(0, -2).split('.').join(path.sep);
                        hit = path.dirname(to).endsWith(suffix) &&
                            path.dirname(path.resolve(index.root, representative)).endsWith(suffix);
                    }
                }
                if (!hit && traits?.submoduleImports) {
                    // `from . import jobs` records '.' + 'jobs' at the parser.
                    for (const name of imp.names || []) {
                        const submodule = (key.endsWith('.') ? key : key + '.') + name;
                        if (entry.moduleResolved?.[submodule] !== rel) continue;
                        spec = submodule;
                        hit = true;
                        break;
                    }
                }
            }
            if (hit) matches.push({
                module: spec, line: imp.line ?? null, ...importDeferralFields(imp, entry),
            });
        }
        return matches;
    };
}

/**
 * Get files that import a given file
 * @param {object} index - ProjectIndex instance
 * @param {string} filePath - File to check
 * @returns {Array} Files that import this file
 */
function exporters(index, filePath) {
    const resolved = index.resolveFilePathForQuery(filePath);
    if (typeof resolved !== 'string') return resolved;

    const targetPath = resolved;

    const importers = index.exportGraph.get(targetPath) || new Set();
    const evidence = importEvidence(index);
    const results = [...importers].map(importerPath => {
        let first = null;
        for (const detail of evidence(importerPath, targetPath)) {
            if (detail.line != null && (!first || detail.line < first.line)) first = detail;
        }
        return {
            file: index.files.get(importerPath)?.relativePath || path.relative(index.root, importerPath),
            importLine: first?.line ?? null,
            ...(first && { module: first.module }),
        };
    });

    results.sort((a, b) => codeUnitCompare(a.file, b.file));
    return results;
}

// A public import lives at the local alias token. Only a unique module
// declaration in the provider can supply its signature. An external or
// ambiguous provider still establishes a re-export, not its type.
function pythonPublicImports(index, entry, api) {
    const results = new Map();
    const candidates = api.names || new Set((entry.exportDetails || [])
        .filter(e => e.type === 're-export' && !api.local.has(e.line)).map(e => e.name));
    if (!candidates.size || !entry.importBindings?.some(b => candidates.has(b.alias || b.name))) return results;
    const { pythonStableImport } = require('./python-modules');
    const { pythonModuleMemberWritten } = require('./loaded-modules');
    const sourceOf = (spec, importer = entry) => {
        const rel = importer.moduleResolved?.[spec];
        return typeof rel === 'string' && index.files.get(path.resolve(index.root, rel));
    };
    const wildcardCache = new Map();
    const wildcardNames = (spec, importer) => {
        const source = sourceOf(spec, importer);
        if (!source || source.parseRecovery) return null;
        const visible = pythonApiScope(source);
        if (visible.names) return visible.names;
        if (visible.dynamic || source.importNames?.includes('*')) return null;
        if (wildcardCache.has(source)) return wildcardCache.get(source);
        // Without __all__, a wildcard binds public module names only.
        // Overestimate conditional bindings when guarding an earlier import.
        const names = new Set(source.moduleAssignedNames);
        for (const sym of source.symbols) names.add(sym.name);
        for (const imp of source.importBindings || []) names.add(imp.alias || imp.name);
        const result = new Set([...names].filter(name => !name.startsWith('_')));
        wildcardCache.set(source, result);
        return result;
    };
    const { imports } = extractImports(index._readFile(entry.path), 'python', {
        apiBindings: candidates, localTyping: !!entry.moduleResolved?.typing, wildcardNames,
    });
    const definitions = new Map();
    function lookup(source, name) {
        if (!source) return undefined;
        if (!definitions.has(source)) {
            const names = new Map();
            const { local } = pythonApiScope(source);
            for (const sym of source.symbols) {
                if (sym.className || sym.isMethod || local.has(sym.nameLine || sym.startLine)) continue;
                names.set(sym.name, names.has(sym.name) ? null : sym);
            }
            for (const imp of source.importBindings || []) {
                if (!local.has(imp.line)) names.delete(imp.alias || imp.name);
            }
            for (const assigned of source.moduleAssignedNames || []) {
                if (names.get(assigned)?.type !== 'state') names.delete(assigned);
            }
            definitions.set(source, names);
        }
        // A provider can publish a replacement function (decorator,
        // globals, or a mutation in a reachable importer). Keep the
        // re-export visible without borrowing the declaration's signature.
        const symbol = definitions.get(source).get(name);
        if (!symbol) return symbol;
        if (symbol.decorators?.length ||
            !pythonStableImport(index, source, name, { ordered: true, reader: entry, wildcardNames }) ||
            pythonModuleMemberWritten(index, source.relativePath, name, entry.path)) return null;
        return symbol;
    }

    for (const imp of imports) {
        const { local: name, names: [original], line, module } = imp;
        if (api.names ? !api.names.has(name) : !imp.explicit) continue;
        if (!pythonStableImport(index, entry, name, { ordered: true })) {
            if (api.names) {
                results.set(name, { name, type: 'variable', file: entry.relativePath,
                    startLine: line, endLine: line, signature: name + ' (binding unresolved)' });
            }
            continue;
        }
        const from = imp.type === 'from';
        const source = sourceOf(module);
        const symbol = from && lookup(source, original);
        // A withheld signature (null) is still a declaration in this
        // package. Only an absent binding can name a child module.
        const child = from && symbol === undefined && entry.moduleResolved?.[
            module + (module.endsWith('.') ? '' : '.') + original];
        const alias = name !== original ? ' as ' + name : '';
        const fallback = from ? `re-export ${original}${alias} from '${module}'`
            : `re-export ${original}${alias}`;
        results.set(name, {
            name,
            ...(alias && { sourceName: original }),
            type: symbol?.type || 're-export',
            file: entry.relativePath,
            startLine: line,
            endLine: line,
            params: symbol?.params,
            returnType: symbol ? symbol.returnType : null,
            signature: symbol ? index.formatSignature({ ...symbol, name }) : fallback,
            reExportedFrom: child || source?.relativePath || module,
        });
    }
    return results;
}

/**
 * Get exports for a specific file
 * @param {object} index - ProjectIndex instance
 * @param {string} filePath - File path
 * @param {Set} [_visited] - Internal visited set for re-export recursion
 * @param {Function} [modules] - Per-query module export resolver
 * @returns {Array} Exported symbols from that file
 */
function fileExports(index, filePath, _visited, modules = esmApi(index)) {
    const resolved = index.resolveFilePathForQuery(filePath);
    if (typeof resolved !== 'string') return resolved;

    const absPath = resolved;
    const visited = _visited || new Set();
    if (visited.has(absPath)) return [];
    visited.add(absPath);

    const fileEntry = index.files.get(absPath);
    if (!fileEntry) {
        return [];
    }

    const js = modules(fileEntry);
    if (js) return js;
    const results = [];
    const exportedNames = new Set(fileEntry.exports);

    // Names exported ONLY under an alias (`export { foo as myFoo }`, no
    // plain export) are importable only AS the alias — the alias entry is
    // added from exportDetails below; the bare name would be a lie (fix #245).
    const aliasedAway = new Set();
    if (fileEntry.exportDetails) {
        const plainClauseNames = new Set(fileEntry.exportDetails
            .filter(e => e.type === 'named' && !e.source && !e.alias)
            .map(e => e.name));
        for (const e of fileEntry.exportDetails) {
            if (e.type === 'named' && !e.source && e.alias && !plainClauseNames.has(e.name)) {
                aliasedAway.add(e.name);
            }
        }
    }

    const python = fileEntry.language === 'python' && pythonApiScope(fileEntry);
    const imported = python && pythonPublicImports(index, fileEntry, python);

    for (const symbol of fileEntry.symbols) {
        // impl blocks group members; the block itself is not an exportable
        // symbol (its name collides with the struct's, which IS listed).
        if (symbol.type === 'impl' || (imported && imported.has(symbol.name))) continue;
        if (aliasedAway.has(symbol.name) && !(symbol.modifiers || []).includes('export')) continue;
        const isExported = symbolIsExported(symbol, fileEntry, exportedNames);

        if (isExported) {
            const variable = symbol.type === 'state' && (fileEntry.exportDetails || [])
                .find(detail => detail.isVariable && detail.name === symbol.name);
            const details = (fileEntry.exportDetails || []).filter(detail =>
                (detail.localName || detail.name) === symbol.name);
            const defaultLike = detail => detail.type === 'default' ||
                detail.type === 'module.exports' && detail.defaultLike;
            const defaultOnly = details.some(defaultLike) &&
                !details.some(detail => !defaultLike(detail));
            results.push({
                name: symbol.name,
                type: variable ? 'variable' : symbol.type,
                file: fileEntry.relativePath,
                startLine: symbol.startLine,
                endLine: symbol.endLine,
                ...(symbol.className && { className: symbol.className }),
                params: symbol.params,
                returnType: variable ? variable.typeAnnotation || null : symbol.returnType,
                signature: variable
                    ? `${variable.declKind} ${variable.name}${variable.typeAnnotation ? ': ' + variable.typeAnnotation : ''}`
                    : formatExportSignature(index, symbol),
                ...(defaultOnly && { isDefault: true }),
            });
        }
    }

    // Add variable exports (export const/let/var) not matched to symbols
    if (fileEntry.exportDetails) {
        const matchedNames = new Set(results.map(r => r.name));
        for (const exp of fileEntry.exportDetails) {
            if (exp.isVariable && !matchedNames.has(exp.name)) {
                const sig = `${exp.declKind} ${exp.name}${exp.typeAnnotation ? ': ' + exp.typeAnnotation : ''}`;
                results.push({
                    name: exp.name,
                    type: 'variable',
                    file: fileEntry.relativePath,
                    startLine: exp.line,
                    endLine: exp.line,
                    params: undefined,
                    returnType: exp.typeAnnotation || null,
                    signature: sig
                });
            }
        }

        // Add re-exports: export { X } from './module'
        // Resolve to the source file and look up the symbol there
        for (const exp of python ? [] : fileEntry.exportDetails) {
            if ((exp.type === 're-export' || exp.type === 're-export-all') && exp.source && !matchedNames.has(exp.name)) {
                const resolvedSrc = resolveImport(exp.source, absPath, {
                    language: fileEntry.language,
                    root: index.root,
                    extensions: index.extensions,
                    workspacePackages: require('./graph-build').jsWorkspacePackagesOf(index),
                });
                if (resolvedSrc) {
                    const sourceEntry = index.files.get(resolvedSrc);
                    if (sourceEntry) {
                        // For star re-exports, include all exported symbols from source
                        if (exp.type === 're-export-all') {
                            const sourceExportsResult = fileExports(index, resolvedSrc, visited, modules);
                            for (const srcExp of sourceExportsResult) {
                                // `export *` never re-exports a default export.
                                if (srcExp.isDefault) continue;
                                if (!matchedNames.has(srcExp.name)) {
                                    matchedNames.add(srcExp.name);
                                    // The entry belongs to the BARREL file —
                                    // its line is the `export *` statement,
                                    // never the source's line numbers (fix
                                    // #245: barrel.ts:9-11 on a 1-line file).
                                    results.push({
                                        ...srcExp,
                                        file: fileEntry.relativePath,
                                        startLine: exp.line,
                                        endLine: exp.line,
                                        reExportedFrom: srcExp.file,
                                    });
                                }
                            }
                        } else {
                            // Named re-export: find the specific symbol.
                            // Consumers import the ALIAS when one exists —
                            // `export { foo as myFoo } from './lib'` is
                            // importable only as myFoo (fix #245); the
                            // source-side name stays in sourceName.
                            const displayName = exp.alias || exp.name;
                            const srcSymbol = sourceEntry.symbols.find(s => s.name === exp.name);
                            if (srcSymbol) {
                                matchedNames.add(exp.name);
                                results.push({
                                    name: displayName,
                                    ...(exp.alias && { sourceName: exp.name }),
                                    type: srcSymbol.type,
                                    file: fileEntry.relativePath,
                                    startLine: exp.line,
                                    endLine: exp.line,
                                    params: srcSymbol.params,
                                    returnType: srcSymbol.returnType,
                                    signature: index.formatSignature(srcSymbol),
                                    reExportedFrom: sourceEntry.relativePath
                                });
                            } else {
                                // Symbol not found in source — still list it as a re-export
                                matchedNames.add(exp.name);
                                results.push({
                                    name: displayName,
                                    ...(exp.alias && { sourceName: exp.name }),
                                    type: 're-export',
                                    file: fileEntry.relativePath,
                                    startLine: exp.line,
                                    endLine: exp.line,
                                    params: undefined,
                                    returnType: null,
                                    signature: `re-export ${exp.name} from '${exp.source}'`,
                                    reExportedFrom: sourceEntry.relativePath
                                });
                            }
                        }
                    }
                }
            }
        }

        // Local export clauses: `export { foo, bar }` / `export { foo as
        // myFoo }`. A clause-exported CONST has no isVariable flag and no
        // symbol entry, and a two-step barrel (`import { foo } from './lib';
        // export { foo };`) matched nothing — both rendered empty (fix
        // #245). Aliased local exports list under the ALIAS.
        for (const exp of fileEntry.exportDetails) {
            if (exp.type !== 'named' || exp.source || exp.isVariable) continue;
            const displayName = exp.alias || exp.name;
            if (matchedNames.has(displayName)) continue;
            if (!exp.alias && matchedNames.has(exp.name)) continue;
            const localSym = fileEntry.symbols.find(s => s.name === exp.name && !s.className);
            if (localSym) {
                matchedNames.add(displayName);
                results.push({
                    name: displayName,
                    ...(exp.alias && { sourceName: exp.name }),
                    type: localSym.type,
                    file: fileEntry.relativePath,
                    startLine: localSym.startLine,
                    endLine: localSym.endLine,
                    params: localSym.params,
                    returnType: localSym.returnType,
                    signature: index.formatSignature(localSym)
                });
                continue;
            }
            // Two-step barrel: the name is an import binding — resolve it
            const binding = (fileEntry.importBindings || []).find(b => b.name === exp.name);
            const resolvedRel = binding && fileEntry.moduleResolved && fileEntry.moduleResolved[binding.module];
            let srcSymbol = null, srcRel = null;
            if (resolvedRel) {
                for (const [, fe2] of index.files) {
                    if (fe2.relativePath === resolvedRel) {
                        srcSymbol = fe2.symbols.find(s => s.name === exp.name && !s.className) || null;
                        srcRel = fe2.relativePath;
                        break;
                    }
                }
            }
            matchedNames.add(displayName);
            results.push({
                name: displayName,
                ...(exp.alias && { sourceName: exp.name }),
                type: srcSymbol ? srcSymbol.type : 'variable',
                file: fileEntry.relativePath,
                startLine: exp.line,
                endLine: exp.line,
                params: srcSymbol ? srcSymbol.params : undefined,
                returnType: srcSymbol ? srcSymbol.returnType : null,
                signature: srcSymbol ? index.formatSignature(srcSymbol)
                    : `export ${exp.name}${exp.alias ? ' as ' + exp.alias : ''}`,
                ...(srcRel && { reExportedFrom: srcRel })
            });
        }
    }

    // fix #367d: default exports of a VALUE that is not an indexed symbol
    // (`const axios = createInstance(); export default axios;`,
    // `module.exports = instance`, `export default { ... }`). Import sites
    // bind these; leaving them out made `api` report no exports at all.
    if (fileEntry.exportDetails) {
        const matched = new Set(results.map(r => r.sourceName || r.name));
        for (const exp of fileEntry.exportDetails) {
            const defaultExport = exp.type === 'default' ||
                (exp.type === 'module.exports' && exp.defaultLike);
            if (!defaultExport || !exp.name || matched.has(exp.name)) continue;
            if (fileEntry.symbols.some(symbol => symbol.name === exp.name && !symbol.className)) continue;
            matched.add(exp.name);
            const anonymous = exp.type === 'default' && exp.name === 'default';
            results.push({
                name: exp.name,
                type: 'variable',
                file: fileEntry.relativePath,
                startLine: exp.line,
                endLine: exp.line,
                params: undefined,
                returnType: null,
                signature: exp.type === 'module.exports'
                    ? `module.exports = ${exp.localName || exp.name}`
                    : anonymous ? 'export default' : `export default ${exp.name}`,
                isDefault: true,
            });
        }
    }

    if (imported?.size) {
        results.push(...imported.values());
        results.sort((a, b) => a.startLine - b.startLine || codeUnitCompare(a.name, b.name));
    }
    if (python?.dynamic) {
        Object.defineProperty(results, 'apiInfo', { value: { pythonDynamicFiles: 1 } });
    }
    return results;
}

/**
 * Get all exported/public symbols
 * @param {object} index - ProjectIndex instance
 * @param {string} [filePath] - Optional file to limit to
 * @param {object} [options] - { includeTests }
 * @returns {Array} Exported symbols
 */
function api(index, filePath, options = {}) {
    const results = [];
    const modules = esmApi(index);
    let incompleteStarFiles = 0, ambiguousExports = 0;
    const ambiguousSamples = [];
    let scopedFiles = 0;
    let pythonImplicitFiles = 0;
    let pythonDynamicFiles = 0;
    let excludedTestFiles = 0;
    let explicitFile = false;

    let fileIterator;
    if (filePath) {
        // Try exact resolution first
        const resolved = index.resolveFilePathForQuery(filePath);
        if (typeof resolved === 'string') {
            const fileEntry = index.files.get(resolved);
            if (!fileEntry) return { error: 'file-not-found', filePath };
            fileIterator = [[resolved, fileEntry]];
            explicitFile = true;
        } else {
            // Fall back to pattern filter (substring match on relative path)
            const matches = [];
            for (const [absPath, fe] of index.files) {
                if (fe.relativePath.includes(filePath)) {
                    matches.push([absPath, fe]);
                }
            }
            if (matches.length === 0) return { error: 'file-not-found', filePath };
            fileIterator = matches;
        }
    } else {
        fileIterator = index.files.entries();
    }

    for (const [absPath, fileEntry] of fileIterator) {
        if (!fileEntry) continue;
        if (options.in &&
            !index.matchesFilters(fileEntry.relativePath, { in: options.in })) {
            continue;
        }

        // Skip test files by default (test classes aren't part of public API)
        if (!explicitFile && !options.includeTests && isTestFile(fileEntry.relativePath, fileEntry.language)) {
            excludedTestFiles++;
            continue;
        }
        scopedFiles++;
        if (fileEntry.language === 'python') {
            const api = pythonApiScope(fileEntry);
            if (api.dynamic) pythonDynamicFiles++;
            else if (!api.names) pythonImplicitFiles++;
        }
        const exports = fileExports(index, absPath, null, modules);
        const info = exports?.apiInfo;
        if (info?.incompleteStarFiles) incompleteStarFiles++;
        if (info?.ambiguousExports) {
            ambiguousExports += info.ambiguousExports;
            if (ambiguousSamples.length < 3) ambiguousSamples.push(...info.ambiguousSamples.slice(0, 3 - ambiguousSamples.length));
        }
        if (Array.isArray(exports)) results.push(...exports);
    }

    // Rule 11: (file, line) ordering regardless of parse order — file mode
    // used to emit symbols in extraction order (fix #251).
    results.sort((a, b) => codeUnitCompare(a.file, b.file) ||
        (a.startLine - b.startLine) || codeUnitCompare(a.name, b.name));
    Object.defineProperty(results, 'apiInfo', {
        value: { scopedFiles, pythonImplicitFiles, excludedTestFiles, ...(pythonDynamicFiles && { pythonDynamicFiles }),
            ...(incompleteStarFiles && { incompleteStarFiles }),
            ...(ambiguousExports && { ambiguousExports, ambiguousSamples }) },
        enumerable: false, writable: true, configurable: true,
    });
    return results;
}

/**
 * Get dependency graph for a file
 * @param {object} index - ProjectIndex instance
 * @param {string} filePath - Starting file
 * @param {object} options - { direction: 'imports' | 'importers' | 'both', maxDepth, exclude }
 * @returns {object} - Graph structure with root, nodes, edges
 */
function graph(index, filePath, options = {}) {
    // Normalize direction. Accept aliases (`in` ≡ importers, `out` ≡ imports),
    // reject anything else with an explicit error so users don't get a silent
    // empty-graph answer.
    const rawDirection = options.direction || 'both';
    const DIRECTION_ALIASES = {
        'imports': 'imports', 'out': 'imports', 'outgoing': 'imports', 'downstream': 'imports',
        'importers': 'importers', 'in': 'importers', 'incoming': 'importers', 'upstream': 'importers',
        'both': 'both',
    };
    const direction = DIRECTION_ALIASES[rawDirection];
    if (!direction) {
        return {
            error: 'invalid-direction',
            message: `Unknown direction "${rawDirection}". Valid: imports/out/outgoing/downstream, importers/in/incoming/upstream, both.`,
        };
    }
    // Sanitize depth: use default for null/undefined, clamp negative to 0
    const rawDepth = options.maxDepth ?? 5;
    const maxDepth = Math.max(0, rawDepth);

    const resolved = index.resolveFilePathForQuery(filePath);
    if (typeof resolved !== 'string') return resolved;

    const targetPath = resolved;

    const buildSubgraph = (dir) => {
        const adjacency = dir === 'imports' ? index.importGraph : index.exportGraph;
        const relative = file => index.files.get(file)?.relativePath ?? path.relative(index.root, file);
        const visited = new Set([targetPath]);
        const nodes = [{ file: targetPath, relativePath: relative(targetPath), depth: 0 }];
        const edges = [];
        let truncated = false;

        // Breadth first: when a direct import is also reachable by a longer
        // path, its shortest distance determines how far we can expand it.
        // At the cut all in-budget nodes are known, so keep cross-edges
        // without reporting excluded or already-reached nodes as truncated.
        for (const { file, depth } of nodes) {
            for (const neighbor of adjacency.get(file) || []) {
                if (!visited.has(neighbor)) {
                    const relativePath = relative(neighbor);
                    if (options.exclude?.length && !index.matchesFilters(relativePath, options)) continue;
                    if (depth >= maxDepth) {
                        truncated = true;
                        continue;
                    }
                    visited.add(neighbor);
                    nodes.push({ file: neighbor, relativePath, depth: depth + 1 });
                }
                edges.push({ from: file, to: neighbor });
            }
        }

        return { nodes, edges, truncated };
    };

    if (direction === 'both') {
        // Build separate sub-graphs for imports and importers
        const importsGraph = buildSubgraph('imports');
        const importersGraph = buildSubgraph('importers');

        return {
            root: targetPath,
            direction: 'both',
            maxDepth,
            depthTruncated: importsGraph.truncated || importersGraph.truncated,
            imports: { nodes: importsGraph.nodes, edges: importsGraph.edges },
            importers: { nodes: importersGraph.nodes, edges: importersGraph.edges },
            // Keep combined for backward compat
            nodes: [...importsGraph.nodes, ...importersGraph.nodes.filter(n =>
                !importsGraph.nodes.some(in_ => in_.file === n.file))],
            edges: [...importsGraph.edges, ...importersGraph.edges]
        };
    }

    const subgraph = buildSubgraph(direction);
    return {
        root: targetPath,
        direction,
        maxDepth,
        depthTruncated: subgraph.truncated,
        nodes: subgraph.nodes,
        edges: subgraph.edges
    };
}

/**
 * Detect circular dependencies in the import graph.
 * Uses DFS with 3-color marking to find all cycles.
 * @param {object} index - ProjectIndex instance
 * @param {object} options - { file, exclude }
 * @returns {object} - { cycles, totalFiles, summary }
 */
const DEFAULT_CYCLE_LIMIT = 500;
const MAX_ENUMERATED_COMPONENT = 2000;

function circularDeps(index, options = {}) {
    index._beginOp();
    try {
        const exclude = options.exclude || [];
        const fileFilter = options.file || null;

        const shouldSkip = (file) => {
            if (!index.files.has(file)) return true;
            if (exclude.length > 0) {
                const entry = index.files.get(file);
                if (entry && !index.matchesFilters(entry.relativePath, { exclude })) return true;
            }
            return false;
        };

        // Complete, order-independent enumeration (fix #339). The previous
        // 3-color DFS reported only back-edge cycles: a cycle closing through
        // an already-finished node was never emitted, so the answer depended
        // on traversal order (click: 10 cycles in canonical order, 20 with
        // reversed neighbor order, 4 shared). Tarjan strongly connected
        // components + Johnson's elementary-circuit search over a canonically
        // sorted adjacency — the same cycles for every build history — capped
        // and disclosed (`summary.truncated`) so a dense tangle cannot explode.
        const nodes = [...index.files.keys()].filter(f => !shouldSkip(f)).sort(codeUnitCompare);
        const nodeIndex = new Map(nodes.map((f, i) => [f, i]));
        const adj = nodes.map(f => {
            const out = new Set();
            for (const n of index.importGraph.get(f) || []) {
                const j = nodeIndex.get(n);
                if (j != null && n !== f) out.add(j);  // self-imports are not cycles
            }
            return [...out].sort((a, b) => a - b);
        });
        const components = [];
        {
            let counter = 0;
            const idxOf = new Array(nodes.length).fill(-1);
            const low = new Array(nodes.length).fill(0);
            const onStack = new Array(nodes.length).fill(false);
            const tarjanStack = [];
            for (let root = 0; root < nodes.length; root++) {
                if (idxOf[root] !== -1) continue;
                idxOf[root] = low[root] = counter++;
                tarjanStack.push(root); onStack[root] = true;
                const work = [[root, 0]];
                while (work.length > 0) {
                    const frame = work[work.length - 1];
                    const v = frame[0];
                    if (frame[1] < adj[v].length) {
                        const w = adj[v][frame[1]++];
                        if (idxOf[w] === -1) {
                            idxOf[w] = low[w] = counter++;
                            tarjanStack.push(w); onStack[w] = true;
                            work.push([w, 0]);
                        } else if (onStack[w]) {
                            low[v] = Math.min(low[v], idxOf[w]);
                        }
                    } else {
                        work.pop();
                        if (work.length > 0) {
                            const u = work[work.length - 1][0];
                            low[u] = Math.min(low[u], low[v]);
                        }
                        if (low[v] === idxOf[v]) {
                            const comp = [];
                            let w;
                            do { w = tarjanStack.pop(); onStack[w] = false; comp.push(w); } while (w !== v);
                            components.push(comp.sort((a, b) => a - b));
                        }
                    }
                }
            }
        }
        const cycleLimit = Number.isInteger(options.maxCycles) && options.maxCycles > 0
            ? options.maxCycles : DEFAULT_CYCLE_LIMIT;
        const cycles = [];
        let truncated = false;
        let limitReached = false;
        const truncationReasons = new Set();
        const cyclicComponents = components.filter(c => c.length >= 2).sort((a, b) => a[0] - b[0]);
        for (const comp of cyclicComponents) {
            if (limitReached) break;
            if (comp.length > MAX_ENUMERATED_COMPONENT) {
                truncated = true;
                truncationReasons.add('component-size');
                continue;
            }
            const inComp = new Set(comp);
            for (const s of comp) {
                if (limitReached) break;
                const allowed = (v) => v >= s && inComp.has(v);
                const blocked = new Map();
                const blockedBy = new Map();
                const trail = [];
                const unblock = (u) => {
                    blocked.set(u, false);
                    const set = blockedBy.get(u);
                    if (!set) return;
                    blockedBy.set(u, new Set());
                    for (const w of set) if (blocked.get(w)) unblock(w);
                };
                const circuit = (v) => {
                    let found = false;
                    trail.push(v);
                    blocked.set(v, true);
                    for (const w of adj[v]) {
                        if (!allowed(w)) continue;
                        if (w === s) {
                            // Probe one extra cycle to distinguish a full list
                            // of exactly N from a genuinely truncated list.
                            if (cycles.length === cycleLimit) {
                                truncated = limitReached = true;
                                truncationReasons.add('cycle-limit');
                                break;
                            }
                            cycles.push(trail.map(i => nodes[i]));
                            found = true;
                        } else if (!blocked.get(w)) {
                            if (circuit(w)) found = true;
                            if (limitReached) break;
                        }
                    }
                    if (found) {
                        unblock(v);
                    } else {
                        for (const w of adj[v]) {
                            if (!allowed(w)) continue;
                            if (!blockedBy.has(w)) blockedBy.set(w, new Set());
                            blockedBy.get(w).add(v);
                        }
                    }
                    trail.pop();
                    return found;
                };
                circuit(s);
            }
        }
        const componentSummaries = cyclicComponents.map(comp => ({
            files: comp.map(i => index.files.get(nodes[i])?.relativePath || path.relative(index.root, nodes[i]))
                .sort(codeUnitCompare),
            size: comp.length,
        }));

        const importEdgeDetails = importEvidence(index);

        // Convert to relative paths, classify edge execution, and deduplicate.
        // A cycle with at least one function-local Python import is still a
        // structural dependency loop, but not an unconditional import-time
        // loop. Preserve it as a deferred advisory rather than a false alarm.
        const seen = new Set();
        const uniqueCycles = [];
        for (const cycle of cycles) {
            const relCycle = cycle.map(f => index.files.get(f)?.relativePath || path.relative(index.root, f));
            // Normalize: rotate so lexicographically smallest file is first
            const sorted = relCycle.slice().sort();
            const minIdx = relCycle.indexOf(sorted[0]);
            const rotated = [...relCycle.slice(minIdx), ...relCycle.slice(0, minIdx)];
            const key = rotated.join('\0');
            if (!seen.has(key)) {
                seen.add(key);
                const rotatedAbs = [...cycle.slice(minIdx), ...cycle.slice(0, minIdx)];
                const edges = [];
                for (let edgeIndex = 0; edgeIndex < rotatedAbs.length; edgeIndex++) {
                    const from = rotatedAbs[edgeIndex];
                    const to = rotatedAbs[(edgeIndex + 1) % rotatedAbs.length];
                    const details = importEdgeDetails(from, to);
                    const deferred = details.length > 0 && details.every(detail => detail.deferred);
                    const deferredReasons = deferred
                        ? [...new Set(details.map(detail => detail.deferredReason).filter(Boolean))].sort()
                        : [];
                    edges.push({
                        from: rotated[edgeIndex],
                        to: rotated[(edgeIndex + 1) % rotated.length],
                        deferred,
                        ...(deferredReasons.length > 0 && { deferredReasons }),
                        ...(details.length > 0 && {
                            lines: [...new Set(details.map(detail => detail.line)
                                .filter(line => line != null))].sort((a, b) => a - b),
                        }),
                    });
                }
                // Go/Rust/Java/C#/C/C++ files run no module code when they
                // are imported or included: their cycles are static
                // dependency cycles, neither import-time nor deferred.
                const runsModules = rotatedAbs.some(file =>
                    langTraits(index.files.get(file)?.language)?.importsRunModules !== false);
                const deferredEdges = edges.filter(edge => edge.deferred)
                    .map(edge => ({
                        from: edge.from,
                        to: edge.to,
                        line: edge.lines?.[0] ?? null,
                        ...(edge.deferredReasons && { reasons: edge.deferredReasons }),
                        ...(edge.lines?.length > 1 && { lines: edge.lines }),
                    }));
                uniqueCycles.push({
                    files: rotated,
                    length: rotated.length,
                    classification: !runsModules ? 'static' : deferredEdges.length > 0 ? 'deferred' : 'eager',
                    edges,
                    deferredEdges,
                });
            }
        }

        // Filter by file pattern
        let result = uniqueCycles;
        if (fileFilter) {
            result = uniqueCycles.filter(c => c.files.some(f => f.includes(fileFilter)));
        }

        result.sort((a, b) => a.length - b.length || codeUnitCompare(a.files.join('\0'), b.files.join('\0')));

        // Count files that participate in import graph (have edges)
        let filesWithImports = 0;
        for (const [, targets] of index.importGraph) {
            if (targets && targets.size > 0) filesWithImports++;
        }

        const eagerCycles = result.filter(cycle => cycle.classification !== 'deferred' &&
            cycle.classification !== 'static').length;
        const deferredCycles = result.filter(cycle => cycle.classification === 'deferred').length;
        const staticCycles = result.length - eagerCycles - deferredCycles;
        const groupOf = new Map();
        componentSummaries.forEach((group, i) => { for (const f of group.files) groupOf.set(f, i); });
        for (const group of componentSummaries) { group.eagerCycles = 0; group.deferredCycles = 0; }
        for (const cycle of result) {
            const group = componentSummaries[groupOf.get(cycle.files[0])];
            if (!group) continue;
            if (cycle.classification === 'deferred') group.deferredCycles++;
            else if (cycle.classification === 'static') group.staticCycles = (group.staticCycles || 0) + 1;
            else group.eagerCycles++;
        }
        const cycleGroups = fileFilter
            ? componentSummaries.filter(c => c.files.some(f => f.includes(fileFilter)))
            : componentSummaries;
        return {
            cycles: result,
            // Strongly connected groups: every file in a group sits on at
            // least one cycle with every other member — the refactor unit.
            components: cycleGroups,
            totalFiles: index.files.size,
            filesWithImports,
            fileFilter: fileFilter || undefined,
            summary: {
                totalCycles: result.length,
                filesInCycles: new Set(cycleGroups.flatMap(c => c.files)).size,
                eagerCycles,
                deferredCycles,
                ...(staticCycles > 0 && { staticCycles }),
                componentCount: cycleGroups.length,
                ...(truncated && { truncated: true, cycleLimit,
                    maxComponentSize: MAX_ENUMERATED_COMPONENT,
                    truncationReasons: [...truncationReasons] }),
            }
        };
    } finally {
        index._endOp();
    }
}

module.exports = {
    imports, exporters, fileExports, api, graph, circularDeps,
    symbolIsExported, exportedDeclarationFilter, pythonApiScope,
};
