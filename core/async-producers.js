'use strict';

const { moduleExportDetails } = require('./esm-api');

/**
 * core/async-producers.js - what calling an async definition RETURNS (fix #364).
 *
 * audit-async flags a call as "missing await" only when the callee returns an
 * awaitable. The `async` keyword alone does not decide that:
 *   - coroutine        `async def` / `async function` / C# `async Task`: awaitable
 *   - iterator         async generators (`async def` with an own-body `yield`,
 *                      `async function*`, C# `async IAsyncEnumerable` iterators):
 *                      consumed by `async for` / `for await` / `await foreach`,
 *                      never awaited
 *   - context-manager  a decorator resolving to the language's async
 *                      context-manager factory: entered by `async with`
 *   - void             C# `async void`: nothing to await
 *   - unknown          a decorator whose effect is not known replaces the
 *                      callable, or same-name definitions disagree: not audited
 * The callee definition is resolved lexically first (nearest enclosing scope
 * that binds the name: a local def, a parameter, a variable), then by the
 * call site's proven import identity. A same-name function elsewhere in the
 * project is only a candidate, not evidence of an async producer.
 */

const path = require('path');
const { langTraits } = require('../languages');
const { sameNode } = require('../languages/utils');

const CALLABLE_TYPES = new Set(['function', 'method', 'constructor', 'arrow']);

function isCallableDef(def) {
    return !!def && (CALLABLE_TYPES.has(def.type) || def.params != null || def.paramsStructured != null);
}

function isDefAsync(def) {
    return def.isAsync === true || (Array.isArray(def.modifiers) && def.modifiers.includes('async'));
}

/**
 * Resolve a decorator expression to its qualified identity through the
 * defining file's import bindings. Returns { name, called } or null.
 */
function resolveDecorator(text, fileEntry, vocab) {
    let expr = String(text || '').trim();
    let called = false;
    const paren = expr.indexOf('(');
    if (paren >= 0) {
        called = true;
        expr = expr.slice(0, paren).trim();
    }
    if (!/^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*$/.test(expr)) return null;
    const dot = expr.indexOf('.');
    const head = dot < 0 ? expr : expr.slice(0, dot);
    const rest = dot < 0 ? '' : expr.slice(dot);
    const binding = (fileEntry?.importBindings || []).find(b =>
        (b.alias || b.name) === head && b.module && (b.kind === 'from' || b.kind === 'import'));
    let name = null;
    if (binding) {
        name = binding.kind === 'from'
            ? `${binding.module}.${binding.name}${rest}`
            : `${binding.module}${rest}`;
    } else if (!rest && (vocab.builtins || []).includes(head)) {
        name = `builtins.${head}`;
    }
    return name ? { name, called } : null;
}

/**
 * Classify one definition. Memoized per definition object in `memo`.
 */
function producerKind(index, def, memo) {
    if (memo.has(def)) return memo.get(def);
    let kind;
    if (!isDefAsync(def)) {
        kind = 'sync';
    } else if (typeof def.returnType === 'string' && def.returnType.trim() === 'void') {
        kind = 'void';
    } else {
        // The body decides first; a wrapping decorator then replaces it.
        kind = def.isGenerator ? 'iterator' : 'coroutine';
        const decorators = Array.isArray(def.decorators) ? def.decorators : [];
        const fileEntry = decorators.length > 0 ? index.files.get(def.file) : null;
        const traits = fileEntry ? langTraits(fileEntry.language) : null;
        if (traits?.decoratorsWrapCallables) {
            const vocab = traits.callableDecorators || {};
            let contextManager = false;
            for (const decorator of decorators) {
                const resolved = resolveDecorator(decorator, fileEntry, vocab);
                const key = resolved ? resolved.name + (resolved.called ? '()' : '') : null;
                if (key && !contextManager && (vocab.asyncContextManagers || []).includes(key)) {
                    contextManager = true;
                } else if (!key || !(vocab.transparent || []).includes(key)) {
                    kind = 'unknown';
                    break;
                }
            }
            if (contextManager && kind !== 'unknown') kind = 'context-manager';
        }
    }
    memo.set(def, kind);
    return kind;
}

/**
 * Collapse the kinds of the definitions a call may reach.
 * `requireAllAsync`: a sync definition anywhere makes the name ambiguous
 * (project-wide lookup); otherwise the async definitions win (file-local).
 * Returns null (not an async producer), a kind, or 'unknown' (disagreeing).
 */
function collapseKinds(index, defs, memo, requireAllAsync) {
    const kinds = new Set();
    let sync = false;
    for (const def of defs) {
        if (!isCallableDef(def)) continue;
        const kind = producerKind(index, def, memo);
        if (kind === 'sync') sync = true;
        else kinds.add(kind);
    }
    if (kinds.size === 0 || (sync && requireAllAsync)) return null;
    return kinds.size === 1 ? [...kinds][0] : 'unknown';
}

// ── Lexical resolution (structural languages resolve bare calls by scope) ──

const PY_SCOPES = new Set(['function_definition', 'lambda', 'module', 'class_definition',
    'list_comprehension', 'set_comprehension', 'dictionary_comprehension', 'generator_expression']);
const PY_NESTED = new Set(['function_definition', 'lambda', 'class_definition',
    'list_comprehension', 'set_comprehension', 'dictionary_comprehension', 'generator_expression']);
const JS_FUNCTIONS = new Set(['function_declaration', 'function_expression', 'arrow_function',
    'method_definition', 'generator_function', 'generator_function_declaration']);
const JS_FUNCTION_VALUES = new Set(['function_expression', 'arrow_function', 'generator_function']);
const JS_SCOPES = new Set([...JS_FUNCTIONS, 'statement_block', 'program', 'for_statement',
    'for_in_statement', 'catch_clause']);

const LEXICAL_FAMILY = {
    python: 'python',
    javascript: 'js', typescript: 'js', tsx: 'js', html: 'js',
};

function addBinding(map, name, entry) {
    if (!name) return;
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(entry);
}

function collectPatternNames(node, out, skipFields) {
    if (!node) return;
    if (node.type === 'identifier' || node.type === 'shorthand_property_identifier_pattern') {
        out.push(node.text);
        return;
    }
    for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i);
        if (skipFields.some(field => sameNode(node.childForFieldName(field), child))) continue;
        if (child.type === 'type_annotation' || child.type === 'type') continue;
        collectPatternNames(child, out, skipFields);
    }
}

function pythonScopeBindings(scope) {
    if (scope.type === 'module' || scope.type === 'function_definition') {
        return require('./python-modules').pythonRuntimeBindings(scope);
    }
    const map = new Map();
    const bindTarget = (target, entry) => {
        const names = [];
        collectPatternNames(target, names, ['value', 'subscript', 'attribute', 'object']);
        if (target && (target.type === 'attribute' || target.type === 'subscript')) return;
        for (const name of names) addBinding(map, name, entry);
    };
    if (scope.type === 'lambda') {
        const params = scope.childForFieldName('parameters');
        for (const param of params?.namedChildren || []) {
            const names = [];
            const nameNode = param.childForFieldName('name');
            if (nameNode) names.push(nameNode.text);
            else collectPatternNames(param, names, ['value', 'type']);
            for (const name of names) addBinding(map, name, { kind: 'binding' });
        }
    }
    if (PY_NESTED.has(scope.type) && scope.type !== 'lambda' && scope.type !== 'class_definition') {
        for (const clause of scope.namedChildren) {
            if (clause.type === 'for_in_clause') bindTarget(clause.childForFieldName('left'), { kind: 'binding' });
        }
        return map;
    }
    const body = scope.childForFieldName('body');
    const stack = body ? [body] : [];
    while (stack.length > 0) {
        const node = stack.pop();
        for (let i = 0; i < node.namedChildCount; i++) {
            const child = node.namedChild(i);
            switch (child.type) {
                case 'function_definition':
                    addBinding(map, child.childForFieldName('name')?.text, { kind: 'def', node: child });
                    continue;
                case 'class_definition':
                    addBinding(map, child.childForFieldName('name')?.text, { kind: 'binding' });
                    continue;
                case 'lambda': case 'list_comprehension': case 'set_comprehension':
                case 'dictionary_comprehension': case 'generator_expression':
                    continue;
                case 'import_statement': case 'import_from_statement':
                case 'future_import_statement': case 'global_statement':
                case 'nonlocal_statement': {
                    // Resolved through import identity, or not ours. The
                    // module a from-import reads is not bound by it.
                    const source = child.type === 'import_from_statement'
                        ? child.childForFieldName('module_name') : null;
                    for (const name of child.namedChildren) {
                        if (source && sameNode(name, source)) continue;
                        if (name.type === 'wildcard_import') {
                            // `from m import *` binds whichever names m
                            // exports; only a module-level one is known.
                            addBinding(map, '*', { kind: 'external', module: source?.text || null,
                                topLevel: child.parent?.type === 'module' });
                            continue;
                        }
                        const alias = name.childForFieldName('alias') || name.childForFieldName('name') || name;
                        const text = alias.type === 'identifier' ? alias.text : alias.text.split('.')[0];
                        // A from-import names the module and the name it reads there.
                        const imported = source ? (name.type === 'aliased_import'
                            ? name.childForFieldName('name') : name)?.text : null;
                        addBinding(map, text, imported
                            ? { kind: 'external', module: source.text, imported } : { kind: 'external' });
                    }
                    continue;
                }
                case 'assignment': case 'augmented_assignment':
                    bindTarget(child.childForFieldName('left'), { kind: 'binding' });
                    break;
                case 'named_expression':
                    addBinding(map, child.childForFieldName('name')?.text, { kind: 'binding' });
                    break;
                case 'for_statement':
                    bindTarget(child.childForFieldName('left'), { kind: 'binding' });
                    break;
                case 'as_pattern_target':
                    bindTarget(child, { kind: 'binding' });
                    continue;
                case 'except_clause':
                    for (const part of child.namedChildren) {
                        if (part.type === 'as_pattern') bindTarget(part.childForFieldName('alias'), { kind: 'binding' });
                    }
                    break;
                default:
                    break;
            }
            stack.push(child);
        }
    }
    return map;
}

function jsScopeBindings(scope, exactImports = false) {
    const { unwrapValueExpression, hasTypeKeyword } = require('../languages/static-js');
    const map = new Map();
    if (JS_FUNCTIONS.has(scope.type)) {
        const params = scope.childForFieldName('parameters') || scope.childForFieldName('parameter');
        const names = [];
        if (params?.type === 'identifier') names.push(params.text);
        else collectPatternNames(params, names, ['right', 'value', 'type']);
        for (const name of names) addBinding(map, name, { kind: 'binding' });
        return map;
    }
    if (scope.type === 'catch_clause') {
        const names = [];
        collectPatternNames(scope.childForFieldName('parameter'), names, ['right', 'value']);
        for (const name of names) addBinding(map, name, { kind: 'binding' });
        return map;
    }
    if (scope.type === 'for_statement' || scope.type === 'for_in_statement') {
        const init = scope.childForFieldName('initializer') || scope.childForFieldName('left');
        const names = [];
        if (init?.type === 'lexical_declaration' || init?.type === 'variable_declaration') {
            for (const decl of init.namedChildren) collectPatternNames(decl.childForFieldName('name'), names, []);
        } else if (scope.type === 'for_in_statement' && init) {
            collectPatternNames(init, names, ['right', 'value']);
        }
        for (const name of names) addBinding(map, name, { kind: 'binding' });
        return map;
    }
    for (const child of scope.namedChildren) {
        let statement = child;
        if (statement.type === 'export_statement') {
            statement = statement.childForFieldName('declaration') || statement;
        }
        switch (statement.type) {
            case 'function_declaration': case 'generator_function_declaration':
                addBinding(map, statement.childForFieldName('name')?.text, { kind: 'def', node: statement });
                break;
            case 'class_declaration':
                addBinding(map, statement.childForFieldName('name')?.text, { kind: 'binding' });
                break;
            case 'lexical_declaration': case 'variable_declaration':
                for (const decl of statement.namedChildren) {
                    if (decl.type !== 'variable_declarator') continue;
                    const nameNode = decl.childForFieldName('name');
                    const value = unwrapValueExpression(decl.childForFieldName('value'), true);
                    if (nameNode?.type === 'identifier' && JS_FUNCTION_VALUES.has(value?.type)) {
                        addBinding(map, nameNode.text, { kind: 'def', node: value });
                    } else {
                        const names = [];
                        collectPatternNames(nameNode, names, []);
                        for (const name of names) addBinding(map, name, { kind: 'binding' });
                    }
                }
                break;
            case 'import_statement': {
                // Each import records the module and the name it reads
                // there (a default import reads `default`; a namespace
                // import binds the module object itself).
                const source = statement.childForFieldName('source');
                const module = exactImports && (source?.namedChildCount !== 1 || hasTypeKeyword(statement))
                    ? null : source?.namedChildren.find(part => part.type === 'string_fragment')?.text || null;
                for (const clause of statement.namedChildren) {
                    if (clause.type !== 'import_clause') continue;
                    const bind = (local, imported) => addBinding(map, local.text,
                        module && imported ? { kind: 'external', module, imported } : { kind: 'external' });
                    for (const part of clause.namedChildren) {
                        if (part.type === 'identifier') bind(part, exactImports ? null : 'default');
                        else if (part.type === 'named_imports') {
                            for (const specifier of part.namedChildren) {
                                if (specifier.type !== 'import_specifier') continue;
                                const name = specifier.childForFieldName('name');
                                bind(specifier.childForFieldName('alias') || name,
                                    exactImports && hasTypeKeyword(specifier) ? null : name?.text);
                            }
                        } else if (part.type === 'namespace_import') {
                            const local = part.namedChildren.find(child => child.type === 'identifier');
                            if (local) bind(local, null);
                        }
                    }
                }
                break;
            }
            default:
                break;
        }
    }
    return map;
}

/** Callable symbols of a file, grouped by name. */
function callableSymbolsByName(fileEntry) {
    const byName = new Map();
    for (const symbol of fileEntry?.symbols || []) {
        if (!symbol?.name || !isCallableDef(symbol)) continue;
        if (!byName.has(symbol.name)) byName.set(symbol.name, []);
        byName.get(symbol.name).push(symbol);
    }
    return byName;
}

// A declaration's line may also contain a different, synchronous
// definition of the same name. The indexed span belongs to the function.
function jsSymbolAt(symbolsByName, name, node) {
    return (symbolsByName.get(name) || []).find(symbol =>
        symbol.sourceSpan?.start === node.startIndex && symbol.sourceSpan.end === node.endIndex);
}

/** The indexed symbol of a definition whose name token is on `line`. */
function symbolAtLine(symbolsByName, name, line) {
    let best = null;
    for (const symbol of symbolsByName.get(name) || []) {
        const anchor = symbol.nameLine || symbol.startLine;
        if (anchor === line) return symbol;
        if (symbol.startLine <= line && symbol.endLine >= line &&
            (!best || symbol.startLine > best.startLine)) best = symbol;
    }
    return best;
}

/**
 * Per-file lexical resolver. `resolve(callNode, name)` returns:
 *   { defs: [symbol...] }  the name binds to local definitions
 *   { shadowed: true }     a parameter/variable binds the name (not provably async)
 *   { external: true }     an import or global/nonlocal declaration binds it
 *                          (`imports`: Python from-imports, when only those bind it)
 *   { star: [binding...] } only a Python module's `from m import *` can bind it
 *   null                   no enclosing scope binds it
 */
function createLexicalResolver(fileEntry, language, moduleImports) {
    const family = LEXICAL_FAMILY[language];
    if (!family) return null;
    const scopes = new Map();
    const bindingsOf = scope => {
        let map = scopes.get(scope.id);
        if (!map) {
            map = family === 'python' ? pythonScopeBindings(scope) : jsScopeBindings(scope);
            scopes.set(scope.id, map);
        }
        return map;
    };
    const symbolsByName = callableSymbolsByName(fileEntry);
    const symbolFor = (entry, name) => {
        if (family === 'js') return jsSymbolAt(symbolsByName, name, entry.node);
        const nameNode = entry.node.childForFieldName('name');
        return symbolAtLine(symbolsByName, name, (nameNode || entry.node).startPosition.row + 1);
    };
    return function resolve(callNode, name) {
        let passedFunction = false;
        let star = null;
        for (let scope = callNode.parent; scope; scope = scope.parent) {
            const isScope = family === 'python' ? PY_SCOPES.has(scope.type) : JS_SCOPES.has(scope.type);
            if (!isScope) continue;
            // A class body is not an enclosing scope for the methods it holds.
            if (family === 'python' && scope.type === 'class_definition' && passedFunction) continue;
            if (family === 'python' && (scope.type === 'function_definition' || scope.type === 'lambda')) {
                passedFunction = true;
            }
            const bindings = bindingsOf(scope);
            const entries = bindings.get(name);
            if (family === 'python' && bindings.has('<dynamic>')) return { shadowed: true };
            if (family === 'python' && scope.type === 'module') {
                star = bindings.get('*') || null;
                if (entries && star && moduleImports.starConflict(fileEntry, name, entries, star)) return { shadowed: true };
            }
            if (!entries) continue;
            if (family === 'python') {
                if (entries.length === 1 && entries[0].namespace && entries[0].topLevel) {
                    return { external: true, namespace: entries[0].namespace };
                }
                if (entries.some(e => e.kind === 'external') &&
                    !entries.every(e => e.kind === 'external')) return { shadowed: true };
            }
            if (entries.some(entry => entry.kind === 'external')) {
                return entries.every(entry => entry.kind === 'external' && entry.imported)
                    ? { external: true, imports: entries } : { external: true };
            }
            if (entries.some(entry => entry.kind === 'binding')) return { shadowed: true };
            const defs = [];
            for (const entry of entries) {
                const symbol = symbolFor(entry, name);
                // A local definition the index does not hold still binds
                // the name: nothing else can be its producer.
                if (!symbol) return { shadowed: true };
                defs.push(symbol);
            }
            return { defs };
        }
        return star ? { star } : null;
    };
}

/** Program-scope bindings of a JS/TS module, memoized in `memo`. */
function jsProgramScope(index, file, entry, memo) {
    const key = 'js\0' + file;
    if (!memo.has(key)) {
        let names = null;
        try {
            const tree = index._getParsedTree(file, index._readFile(file), entry.language);
            if (tree) names = jsScopeBindings(tree.rootNode, true);
        } catch (_) { names = null; }
        memo.set(key, names);
    }
    return memo.get(key);
}

// A module's export of `name` (`default` for the default export), read
// through re-exports (`export { f as g } from`, `export { default } from`,
// `export * from`) to the module that declares the function (fix #402).
// With `want`, only whether some definition satisfies it is kept: a module
// with no wanted callable of the exported name answers null unread.
function jsModuleExportDefinitions(index, file, name, memo = new Map(), depth = 0, seen = new Set(),
    want = null, explicit = false) {
    const key = `${file}\0${name}`;
    if (depth > 8 || seen.has(key)) return null;
    const memoKey = (explicit ? 'jsexplicit\0' : want ? 'jswant\0' : 'jsexport\0') + key;
    if (depth === 0 && memo.has(memoKey)) return memo.get(memoKey);
    seen.add(key);
    let result = jsModuleExportDefinitionsUncached(index, file, name, memo, depth, seen, want, explicit);
    // 'absent' (the module exports no such name) only steers `export *`
    // lookups; callers get null, as for an undecided export.
    if (depth === 0) {
        if (result === ABSENT) result = null;
        memo.set(memoKey, result);
    }
    return result;
}
const ABSENT = Object.freeze([]);

// A single module can supply many queried names. Partition its static
// exports once per operation, including the source names of re-exports.
function jsExportSurface(entry, memo) {
    if (memo.has(entry)) return memo.get(entry);
    const locals = new Map(), forwards = new Map(), stars = [], namedDefaults = [];
    let mixed = false;
    for (const detail of moduleExportDetails(entry)) {
        if (detail.isTypeExport) continue;
        if (detail.type === 'exports' || detail.type === 'module.exports') mixed = true;
        if (detail.source && detail.type === 're-export-all' && !detail.alias) stars.push(detail);
        const key = detail.type === 'default' ? 'default' : detail.alias || detail.name;
        if (detail.source) {
            if (detail.type !== 're-export') continue;
        } else if (detail.type === 'named' && key === 'default') {
            namedDefaults.push(detail);
            continue;
        } else if (detail.type !== 'default' && detail.type !== 'named') continue;
        const table = detail.source ? forwards : locals;
        let definitions = table.get(key);
        if (!definitions) table.set(key, definitions = []);
        definitions.push(detail);
    }
    const surface = { locals, forwards, stars, namedDefaults, mixed };
    memo.set(entry, surface);
    return surface;
}

function jsModuleExportDefinitionsUncached(index, file, name, memo, depth, seen, want, explicit) {
    const entry = file ? index.files.get(file) : null;
    if (!entry || LEXICAL_FAMILY[entry.language] !== 'js' || entry.language === 'html') return null;
    const surface = jsExportSurface(entry, memo);
    if (explicit && (entry.parseRecovery || surface.mixed)) return null;
    const local = explicit && name === 'default' && surface.namedDefaults.length
        ? [...(surface.locals.get(name) || []), ...surface.namedDefaults]
        : surface.locals.get(name) || [];
    const forwarded = surface.forwards.get(name) || [];
    const stars = name === 'default' ? [] : surface.stars;
    if (forwarded.length > 1 || (forwarded.length === 1 && local.length > 0)) return null;
    const resolveSource = specifier => {
        const relative = entry.moduleResolved?.[specifier];
        return typeof relative === 'string' && relative ? path.resolve(index.root, relative) : null;
    };
    const forward = (specifier, imported) => {
        if (explicit && specifier.includes('\\')) return null;
        const source = resolveSource(specifier);
        const defs = source ? jsModuleExportDefinitions(index, source, imported,
            memo, depth + 1, seen, want, explicit) : null;
        return defs === ABSENT ? null : defs;
    };
    if (forwarded.length === 1) return forward(forwarded[0].source, forwarded[0].name);
    if (local.length === 0) {
        if (explicit) return null;
        // `export * from` re-exports every named export: exactly one
        // star source may supply the name.
        let found = null;
        for (const star of stars) {
            const source = resolveSource(star.source);
            if (!source) return null;
            const defs = jsModuleExportDefinitions(index, source, name, memo, depth + 1, new Set(seen), want);
            if (defs === ABSENT) continue;
            if (!defs || found) return null;
            found = defs;
        }
        return found || ABSENT;
    }
    surface.symbols ||= callableSymbolsByName(entry);
    const symbols = surface.symbols;
    if (want && !local.some(detail => (symbols.get(detail.name) || []).some(want))) return null;
    const defs = [];
    for (const detail of local) {
        const declared = (symbols.get(detail.name) || []).filter(symbol =>
            !symbol.className && (symbol.startLine === detail.line || symbol.nameLine === detail.line));
        if (!explicit && declared.length === 1) {
            defs.push(declared[0]);
            continue;
        }
        if (!explicit && (declared.length > 1 || !symbols.has(detail.name))) return null;
        const bound = jsProgramScope(index, file, entry, memo)?.get(detail.name);
        // An explicit export can name a top-level named value import.
        if (explicit && local.length === 1 && bound?.length === 1 && bound[0].kind === 'external') {
            const { module, imported } = bound[0];
            return module && imported ? forward(module, imported) : null;
        }
        if (!bound || bound.some(binding => binding.kind !== 'def')) return null;
        for (const def of bound) {
            // Overriding a star in the caller graph excludes competitors.
            // Require an exact module binding, not merely a line match, and
            // reject a live binding that may be assigned another function.
            if (explicit && require('../languages/static-js').jsMayWriteModuleName(def.node, detail.name)) return null;
            const symbol = jsSymbolAt(symbols, detail.name, def.node);
            if (!symbol || symbol.className) return null;
            // Keep the overload signatures attached to this implementation.
            // A same-named signature in a nested scope is not a sibling.
            if (explicit && def.node.type === 'function_declaration' &&
                symbols.get(detail.name).some(s => s.isSignature)) {
                let statement = def.node.parent?.type === 'export_statement' ? def.node.parent : def.node;
                while ((statement = statement.previousNamedSibling)) {
                    if (statement.type === 'comment') continue;
                    const decl = statement.type === 'export_statement'
                        ? statement.childForFieldName('declaration') : statement;
                    if (decl?.type !== 'function_signature' ||
                        decl.childForFieldName('name')?.text !== detail.name) break;
                    const signature = jsSymbolAt(symbols, detail.name, decl);
                    if (!signature?.isSignature) return null;
                    defs.push(signature);
                }
            }
            defs.push(symbol);
        }
    }
    return defs;
}

/**
 * The function definitions an import binds, read from the imported project
 * module itself (null when that does not prove them):
 *   fromImports(entries)  the import bindings of one name. Python
 *                         `from m import f [as g]`: m's module scope must bind f
 *                         only by function definitions or by one unconditional
 *                         named import that reaches them; JS/TS
 *                         `import { f as g }` / `import g`: m must export f (or
 *                         its default) by declaring the function. A re-export,
 *                         alias, value or class is left to the engine.
 *   star(name, bindings)  a name no scope binds, reached only through the
 *                         module's `from m import *` imports: m's closed literal
 *                         `__all__`, or without one every public name m's module
 *                         scope binds; a source m that star-imports itself and
 *                         declares no `__all__` exports unknown names. Every source
 *                         must be an unconditional import of a project module and
 *                         exactly one may export the name.
 * Anything else (a builtin, an external or conditional source) is not a
 * provable producer. `memo` (per source file) may be shared across files.
 */
function createModuleImportResolver(index, fileEntry, memo = new Map()) {
    const path = require('path');
    const moduleOf = (module, from = fileEntry) => {
        const relative = module ? from.moduleResolved?.[module] : null;
        const file = relative ? path.resolve(index.root, relative) : null;
        const entry = file ? index.files.get(file) : null;
        if (entry?.language !== 'python') return null;
        if (!memo.has(file)) {
            let scope = null;
            try {
                const tree = index._getParsedTree(file, index._readFile(file), 'python');
                if (tree) {
                    const names = new Map();
                    for (const [name, entries] of pythonScopeBindings(tree.rootNode)) {
                        names.set(name, {
                            entries: entries.map(({ node, ...binding }) => binding),
                            defLines: entries.filter(binding => binding.kind === 'def').map(binding =>
                                (binding.node.childForFieldName('name') || binding.node).startPosition.row + 1),
                        });
                    }
                    scope = { file, entry, names };
                }
            } catch (_) { scope = null; }
            memo.set(file, scope);
        }
        return memo.get(file);
    };
    // A competing import is evidence against falling back to a callee
    // selected solely by spelling. Return [] for a blocked binding, null
    // when the lexical resolver has no facts to contribute.
    const definitions = (scope, name, seen = new Set()) => {
        const bound = scope.names.get(name);
        const stars = scope.names.get('*')?.entries;
        if (scope.names.has('<dynamic>') || scope.entry.parseRecovery || seen.has(scope.file) ||
            seen.size >= 8 || (scope.entry.moduleAssignedNames || []).includes(name) ||
            (stars && starConflict(scope.entry, name, bound?.entries || [], stars))) return [];
        if (!bound) return null;
        const { pythonModuleMemberWritten } = require('./loaded-modules');
        if (pythonModuleMemberWritten(index, scope.entry.relativePath, name, fileEntry.path)) return [];
        if (bound.entries.length !== bound.defLines.length) {
            const [binding] = bound.entries;
            if (bound.entries.length !== 1 || !binding.topLevel || !binding.imported) return [];
            const source = moduleOf(binding.module, scope.entry);
            if (!source) return [];
            seen.add(scope.file);
            return definitions(source, binding.imported, seen) || [];
        }
        const symbols = callableSymbolsByName(scope.entry);
        const defs = [];
        for (const line of bound.defLines) {
            const symbol = symbolAtLine(symbols, name, line);
            if (!symbol) return null;
            defs.push(symbol);
        }
        return defs;
    };
    // 'yes' | 'no' | 'unknown'
    const exports = (scope, name) => {
        if (scope.names.has('__all__')) {
            const names = scope.entry.apiVisibility?.names;
            if (!names || scope.names.has('<dynamic>')) return 'unknown';
            return names.includes(name) ? 'yes' : 'no';
        }
        if (name.startsWith('_')) return 'no';
        if (scope.names.has(name)) return 'yes';
        return scope.names.has('*') ? 'unknown' : 'no';
    };
    // Earlier stars cannot overwrite a later unconditional declaration.
    // Later or conditional stars must provably leave the name untouched.
    const starConflict = (from, name, entries, stars) => stars.some(star => {
        if (entries.some(e => e.topLevel && e.start > star.start)) return false;
        const source = star.topLevel && moduleOf(star.module, from);
        return !source || exports(source, name) !== 'no';
    });
    // JS/TS: the module's export of that name must be its own function: an
    // exported declaration on the export's line, or a name (`export { f }`,
    // `export default f`) its module scope binds only by function
    // definitions, read through re-exports (jsModuleExportDefinitions). Any
    // other export (an alias of a value, a class) is left to the engine.
    const exportedDefinitions = binding => {
        const relative = fileEntry.moduleResolved?.[binding.module];
        const file = relative ? path.resolve(index.root, relative) : null;
        return file ? jsModuleExportDefinitions(index, file, binding.imported, memo) : null;
    };
    const namespaces = new Map();
    const referenceScopes = new Map();
    return {
        starConflict,
        namespace(receiver) {
            if (!namespaces.has(receiver)) {
                const bindings = (fileEntry.importBindings || []).filter(b =>
                    b.kind === 'import' && (b.alias || b.name) === receiver);
                namespaces.set(receiver, bindings.length === 1 ? bindings[0].module : null);
            }
            return namespaces.get(receiver);
        },
        member(call, name, resolveLexical) {
            const receiver = call.childForFieldName('function')?.childForFieldName('object');
            if (receiver?.type !== 'identifier') return null;
            const module = this.namespace(receiver.text);
            if (!module) return null;
            // A parameter or a pattern capture can hide an imported module.
            // Do not fall back to a callee selected from a hidden import.
            const source = moduleOf(module);
            if (!source) return null;
            const { referenceScopeNode } = require('../languages/lexical-scope');
            const local = resolveLexical(call, receiver.text);
            if (local?.namespace !== module ||
                referenceScopeNode(receiver, receiver.text, referenceScopes)?.type !== 'module') return [];
            return definitions(source, name);
        },
        // Name-only prefilter over the cached import graph. The AST must
        // still prove every import and the final producer at the actual site.
        forwardedAsync(binding, candidates) {
            let from = fileEntry;
            for (let depth = 0; depth < 8; depth++) {
                const relative = from.moduleResolved?.[binding.module];
                const entry = relative && index.files.get(path.resolve(index.root, relative));
                const matches = entry?.importBindings?.filter(b => (b.alias || b.name) === binding.name);
                if (!matches?.length) return false;
                if (matches.length > 1 || candidates.has(matches[0].name)) return true;
                from = entry;
                binding = matches[0];
            }
            return false;
        },
        fromImports(entries) {
            const defs = [];
            for (const binding of entries) {
                let found;
                if (LEXICAL_FAMILY[fileEntry.language] === 'python') {
                    const scope = moduleOf(binding.module);
                    found = scope && definitions(scope, binding.imported);
                } else {
                    found = exportedDefinitions(binding);
                }
                if (!found) return null;
                if (found.length === 0) return [];
                defs.push(...found);
            }
            return defs;
        },
        star(name, bindings) {
            let supplier = null;
            for (const binding of bindings) {
                const scope = binding.topLevel ? moduleOf(binding.module) : null;
                if (!scope) return null;
                const verdict = exports(scope, name);
                if (verdict === 'unknown') return null;
                if (verdict === 'yes') {
                    if (supplier && supplier !== scope) return null;
                    supplier = scope;
                }
            }
            return supplier ? definitions(supplier, name) : null;
        },
    };
}

/**
 * Enclosing callable for a producer site (#889). Neighboring functions
 * can occupy a single line, including an inner function and its caller.
 * Search the indexed UTF-16 spans, walking out of earlier siblings via
 * their parent links. Only declarations without spans use line ranges.
 */
function createSiteOwner(fileEntry) {
    const ranges = [];
    const lineOnly = [];
    for (const symbol of fileEntry.symbols || []) {
        if (!isCallableDef(symbol) || !symbol.startLine || !symbol.endLine) continue;
        const span = symbol.sourceSpan;
        if (Number.isInteger(span?.start) && span.end > span.start) {
            ranges.push({ start: span.start, end: span.end, symbol, parent: null });
        } else {
            lineOnly.push(symbol);
        }
    }
    ranges.sort((a, b) => a.start - b.start || b.end - a.end);
    let last = null;
    for (const range of ranges) {
        while (last && last.end <= range.start) last = last.parent;
        range.parent = last;
        last = range;
    }
    return (line, start, end) => {
        let low = 0, high = ranges.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (ranges[mid].start <= start) low = mid + 1;
            else high = mid;
        }
        let range = ranges[low - 1];
        while (range && (start >= range.end || end > range.end)) range = range.parent;
        let owner = range?.symbol;
        for (const symbol of lineOnly) {
            if (symbol.startLine <= line && symbol.endLine >= line &&
                (!owner || symbol.startLine > owner.startLine ||
                    (!range && symbol.startLine === owner.startLine))) owner = symbol;
        }
        return owner;
    };
}

/**
 * The producers an import-bound bare call reaches: the engine's confirmed
 * callees at that call site whose evidence establishes the target, from one
 * restricted findCallees run per enclosing callable (module-level calls run
 * as a synthetic module owner). A same-name definition the import does not
 * reach is never borrowed.
 */
function createImportedProducerResolver(index, filePath, fileEntry, calls) {
    if (!calls.length) return () => [];
    const siteOwner = createSiteOwner(fileEntry);
    const moduleOwner = { file: filePath, startLine: 1, endLine: Infinity, name: '<module>' };
    const byOwner = new Map();
    const byStart = new Map();
    for (const call of calls) {
        const start = call.callStart ?? call.callSite?.start;
        if (!Number.isInteger(start)) continue;
        const owner = siteOwner(call.line, start, call.callEnd ?? call.callSite?.end) || moduleOwner;
        byStart.set(start, owner);
        if (!byOwner.has(owner)) byOwner.set(owner, new Set());
        byOwner.get(owner).add(start);
    }
    const memo = new Map();
    // `start` is the call record's site start: the call node's for most
    // records, the method name token's for a record that keeps only the
    // token (Python method calls).
    return (callNode, start = callNode.startIndex) => {
        const owner = byStart.get(start);
        if (!owner) return [];
        if (!memo.has(owner)) {
            memo.set(owner, index.findCallees(owner, {
                collectAccount: true, siteStarts: byOwner.get(owner),
            }) || []);
        }
        return memo.get(owner).filter(def => (def.siteProvenance || []).some(site =>
            site.start === start && site.provenance?.validation === 'establishes-target'));
    };
}

// ── Async protocol consumers ──

function hasChildToken(node, tokenType) {
    for (let i = 0; i < node.childCount; i++) {
        if (node.child(i).type === tokenType) return true;
    }
    return false;
}

// A directly declared bool in this block cannot be a captured name
// shadowed by a nested lambda's parameter. Keep one table per block.
function csharpBooleanLocal(value, invoke, locals) {
    const statement = invoke.parent;
    const block = statement?.parent;
    if (!locals || value?.type !== 'identifier' || statement?.type !== 'expression_statement' ||
        block?.type !== 'block') return false;
    let names = locals.get(block.id);
    if (!names) {
        names = new Map();
        for (const stmt of block.namedChildren) {
            if (stmt.type !== 'local_declaration_statement') continue;
            const declaration = stmt.namedChildren.find(n => n.type === 'variable_declaration');
            if (declaration?.childForFieldName('type')?.text !== 'bool') continue;
            for (const binding of declaration.namedChildren) {
                if (binding.type !== 'variable_declarator') continue;
                const name = binding.childForFieldName('name')?.text;
                if (name) names.set(name, binding.endIndex);
            }
        }
        locals.set(block.id, names);
    }
    return names.get(value.text) <= statement.startIndex;
}

/**
 * The async consumer a call feeds directly, or null:
 * 'async-for' (Python `async for` / async comprehension, JS `for await`,
 * C# `await foreach`), 'async-with' (Python `async with`, TS/C# `await using`)
 * or 'configured-discard' (C# throwing away a configured awaitable).
 */
function asyncConsumerRole(callNode, csharpLocals = null) {
    let expr = callNode;
    while (VALUE_TRANSPARENT.has(expr.parent?.type)) expr = expr.parent;
    let parent = expr.parent;
    if (!parent) return null;
    switch (parent.type) {
        case 'member_access_expression': {
            // Task and ValueTask have ConfigureAwait(bool). The instance
            // method wins over extensions for that signature. Another named
            // argument, a generic method or a different argument type may
            // select an extension with unrelated semantics.
            const name = parent.childForFieldName('name');
            const invoke = parent.parent;
            let receiver = callNode;
            while (receiver.parent?.type === 'parenthesized_expression') receiver = receiver.parent;
            if (name?.type !== 'identifier' || name.text !== 'ConfigureAwait' ||
                !fieldIs(parent, 'expression', receiver) || invoke?.type !== 'invocation_expression' ||
                !fieldIs(invoke, 'function', parent) || !isDiscardedCall(invoke) || invoke.hasError) return null;
            const args = invoke.childForFieldName('arguments')?.namedChildren.filter(n => n.type === 'argument');
            if (args?.length !== 1) return null;
            const label = args[0].childForFieldName('name');
            if (label && label.text !== 'continueOnCapturedContext') return null;
            let value = args[0].namedChildren.filter(n => n.type !== 'comment').at(-1);
            while (value?.type === 'parenthesized_expression') {
                value = value.namedChildren.find(n => n.type !== 'comment');
            }
            return value?.type === 'boolean_literal' || csharpBooleanLocal(value, invoke, csharpLocals)
                ? 'configured-discard' : null;
        }
        case 'for_statement':
        case 'for_in_clause':
            return sameNode(parent.childForFieldName('right'), expr) && hasChildToken(parent, 'async')
                ? 'async-for' : null;
        case 'for_in_statement':
            return sameNode(parent.childForFieldName('right'), expr) && hasChildToken(parent, 'await')
                ? 'async-for' : null;
        case 'foreach_statement':
            return sameNode(parent.childForFieldName('right'), expr) && hasChildToken(parent, 'await')
                ? 'async-for' : null;
        case 'using_statement':
            return !sameNode(parent.childForFieldName('body'), expr) && hasChildToken(parent, 'await')
                ? 'async-with' : null;
        case 'assignment_expression':
            // TypeScript's await applies to disposal, not initialization.
            return sameNode(parent.childForFieldName('right'), expr) && hasChildToken(parent, 'using') &&
                parent.parent?.type === 'await_expression' ? 'async-with' : null;
        case 'variable_declarator': {
            // C# await using var x = Open() or await using (var x = Open()).
            const declaration = parent.parent;
            if (declaration?.type !== 'variable_declaration' ||
                sameNode(parent.childForFieldName('name'), expr)) return null;
            const statement = declaration.parent;
            return (statement?.type === 'using_statement' || statement?.type === 'local_declaration_statement') &&
                hasChildToken(statement, 'await') && hasChildToken(statement, 'using') ? 'async-with' : null;
        }
        case 'as_pattern':
            if (!sameNode(parent.namedChild(0), expr)) return null;
            parent = parent.parent;
            if (parent?.type !== 'with_item') return null;
            // falls through
        case 'with_item': {
            const statement = parent.parent?.parent;
            return statement?.type === 'with_statement' && hasChildToken(statement, 'async')
                ? 'async-with' : null;
        }
        default:
            return null;
    }
}

/** Whether the call's value is discarded (a bare expression statement). */
function isDiscardedCall(callNode) {
    let expr = callNode;
    while (expr.parent?.type === 'parenthesized_expression') expr = expr.parent;
    return expr.parent?.type === 'expression_statement';
}

// fix #367c: where an unawaited coroutine/promise value GOES. Only a lost
// value (discarded, or stored in a local that is never read) or a value used
// as if it were already resolved is a missing await; any other destination
// (an argument, a collection/generator, a returned or yielded
// value, a conditional/logical branch that itself flows, a stored field)
// hands the awaitable on.
const VALUE_TRANSPARENT = new Set([
    'parenthesized_expression', 'as_expression', 'satisfies_expression',
    'non_null_expression', 'type_assertion',
]);
const VALUE_FLOW_PARENTS = new Set([
    // arguments
    'arguments', 'argument_list', 'argument', 'keyword_argument',
    // collections, spreads, generators, comprehensions
    'array', 'list', 'tuple', 'set', 'dictionary', 'pair', 'object',
    'expression_list',
    'generator_expression', 'list_comprehension', 'set_comprehension',
    'dictionary_comprehension', 'initializer_expression',
    'collection_expression', 'spread_expression',
    // handed to the caller
    'return_statement', 'yield_expression', 'yield', 'arrow_function', 'lambda',
    'lambda_expression', 'arrow_expression_clause', 'export_statement',
    // stored somewhere other than a plain local
    'assignment_pattern', 'default_parameter', 'public_field_definition',
    'field_definition', 'jsx_expression', 'sequence_expression',
]);
const RESOLVED_OPERATORS = new Set(['+', '-', '*', '/', '%', '**', '//', '@', '<', '>',
    '<=', '>=', '==', '!=', '===', '!==', '|', '&', '^', '<<', '>>', '>>>', 'in', 'instanceof']);
const AWAITABLE_MEMBERS = {
    // Promise protocol and Object.prototype members.
    promise: new Set(['then', 'catch', 'finally', 'constructor', 'toString', 'toLocaleString',
        'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable',
        '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__']),
    // Coroutine object protocol and attributes, and members every object has.
    coroutine: new Set(['send', 'throw', 'close', '__await__', 'cr_await', 'cr_frame',
        'cr_running', 'cr_code', 'cr_origin', 'cr_suspended', '__name__', '__qualname__',
        '__class__', '__doc__', '__repr__', '__str__', '__format__', '__hash__', '__eq__', '__ne__',
        '__sizeof__', '__dir__', '__reduce__', '__reduce_ex__']),
};

function fieldIs(parent, field, node) {
    const child = parent.childForFieldName(field);
    return !!child && sameNode(child, node);
}

function conditionOf(parent) {
    // Python conditional_expression has no field names: body `if` cond `else` alt.
    return parent.childForFieldName('condition') ||
        (parent.type === 'conditional_expression' && !parent.childForFieldName('consequence')
            ? parent.namedChild(1) : null);
}

/**
 * Classify an unawaited call's value. Returns
 *   { kind: 'flow' }                          handed on (no finding)
 *   { kind: 'discarded' }                     bare expression statement
 *   { kind: 'stored', binding, scopeNode }    plain local; caller checks reads
 *   { kind: 'used-as-value' }                 treated as the resolved value
 *   { kind: 'intentional' }                   explicit discard (`void`, C# `_ =`)
 */
function valueFlow(callNode, language, stored) {
    let expr = callNode;
    for (let depth = 0; depth < 32; depth++) {
        const parent = expr.parent;
        if (!parent) return { kind: 'flow' };
        const type = parent.type;
        if (VALUE_TRANSPARENT.has(type)) { expr = parent; continue; }
        if (type === 'expression_statement') return { kind: 'discarded' };
        if (VALUE_FLOW_PARENTS.has(type)) return { kind: 'flow' };
        switch (type) {
            case 'ternary_expression':
            case 'conditional_expression': {
                const condition = conditionOf(parent);
                if (condition && sameNode(condition, expr)) return { kind: 'used-as-value' };
                expr = parent;
                continue;
            }
            case 'binary_expression':
            case 'boolean_operator': {
                const operator = parent.childForFieldName('operator')?.text ||
                    parent.children.find(child => !child.isNamed)?.text;
                if (operator === '??' || operator === '||' || operator === '&&' ||
                    operator === 'or' || operator === 'and') {
                    // The left operand is tested for truthiness (an
                    // awaitable is always truthy / never null); the right
                    // operand is the expression's value.
                    if (fieldIs(parent, 'left', expr)) return { kind: 'used-as-value' };
                    expr = parent;
                    continue;
                }
                return RESOLVED_OPERATORS.has(operator) ? { kind: 'used-as-value' } : { kind: 'flow' };
            }
            case 'comparison_operator':
            case 'binary_operator':
            case 'not_operator':
            case 'update_expression':
            case 'augmented_assignment_expression':
            case 'augmented_assignment':
            case 'template_substitution':
            case 'interpolation':
            case 'list_splat':
            case 'dictionary_splat':
            case 'element_access_expression':
                return { kind: 'used-as-value' };
            case 'unary_expression':
            case 'unary_operator':
            case 'prefix_unary_expression': {
                const operator = parent.childForFieldName('operator')?.text ||
                    parent.children.find(child => !child.isNamed)?.text;
                if (operator === 'void') return { kind: 'intentional' };
                return operator === 'typeof' ? { kind: 'flow' } : { kind: 'used-as-value' };
            }
            case 'subscript':
                return fieldIs(parent, 'value', expr) ? { kind: 'used-as-value' } : { kind: 'flow' };
            case 'spread_element':
                // Argument and array spreads need an iterable. Object
                // spread copies own properties and has no such requirement.
                return ['array', 'arguments'].includes(parent.parent?.type)
                    ? { kind: 'used-as-value' } : { kind: 'flow' };
            case 'member_expression':
            case 'subscript_expression': {
                if (!fieldIs(parent, 'object', expr)) {
                    return type === 'subscript_expression' ? { kind: 'used-as-value' } : { kind: 'flow' };
                }
                // Static subscript keys are already decoded. Only decode
                // identifier escapes on a dot property.
                const { jsMemberName, decodeJsSpelling } = require('../languages/static-js');
                const key = jsMemberName(parent);
                const member = type === 'member_expression' ? decodeJsSpelling(key, false) : key;
                return AWAITABLE_MEMBERS.promise.has(member) ? { kind: 'flow' } : { kind: 'used-as-value' };
            }
            case 'attribute':
                return !fieldIs(parent, 'object', expr) ||
                    AWAITABLE_MEMBERS.coroutine.has(parent.childForFieldName('attribute')?.text)
                    ? { kind: 'flow' } : { kind: 'used-as-value' };
            case 'member_access_expression':
                // Task members (ConfigureAwait, Result, ContinueWith, ...).
                return { kind: 'flow' };
            case 'call_expression':
            case 'call':
                // `fn()(...)` calls the awaitable itself.
                return fieldIs(parent, 'function', expr) ? { kind: 'used-as-value' } : { kind: 'flow' };
            case 'if_statement':
            case 'while_statement':
            case 'do_statement':
            case 'elif_clause':
            case 'assert_statement':
                return fieldIs(parent, 'condition', expr) || type === 'assert_statement'
                    ? { kind: 'used-as-value' } : { kind: 'flow' };
            case 'for_statement':
            case 'for_in_statement':
            case 'for_in_clause':
            case 'foreach_statement':
                // A loop needs the iterable itself, including async loops.
                return fieldIs(parent, 'right', expr) ? { kind: 'used-as-value' } : { kind: 'flow' };
            case 'with_item':
            case 'as_pattern':
                return { kind: 'used-as-value' };
            case 'variable_declarator':
            case 'assignment_expression':
            case 'assignment':
            case 'named_expression':
            case 'equals_value_clause': {
                let holder = parent;
                if (type === 'equals_value_clause') holder = parent.parent;
                const target = holder?.childForFieldName('name') || holder?.childForFieldName('left');
                if (!target || (holder.type !== 'variable_declarator' && fieldIs(holder, 'left', expr)) ||
                    (target && sameNode(target, expr))) return { kind: 'flow' };
                if (['object_pattern', 'array_pattern', 'pattern_list', 'tuple_pattern', 'list_pattern']
                    .includes(target.type)) return { kind: 'used-as-value' };
                if (target.type !== 'identifier') return { kind: 'flow' };
                if (language === 'csharp' && target.text === '_') return { kind: 'intentional' };
                // fix #380: a plain assignment (not a declaration) whose
                // name is not a local of the enclosing function stores into
                // a field/property (implicit this) or an outer variable:
                // the value outlives the function and flows on.
                if ((holder.type === 'assignment_expression' || holder.type === 'assignment') &&
                    !assignmentTargetIsLocal(holder, target.text, language, stored)) return { kind: 'flow' };
                return { kind: 'stored', binding: target.text, holder };
            }
            default:
                return { kind: 'flow' };
        }
    }
    return { kind: 'flow' };
}

// Function-like nodes that open a local scope, across the audited grammars.
const LOCAL_SCOPE_TYPES = new Set([
    'function_declaration', 'function_expression', 'arrow_function', 'method_definition',
    'generator_function', 'generator_function_declaration', 'function_definition',
    'async_function_definition', 'lambda', 'method_declaration', 'local_function_statement',
    'anonymous_method_expression', 'lambda_expression', 'constructor_declaration',
    'accessor_declaration', 'operator_declaration', 'conversion_operator_declaration',
    'destructor_declaration',
]);
// Declaration parents whose `name`/`left`/`pattern` child binds a local.
const LOCAL_DECLARATION_PARENTS = new Set([
    'variable_declarator', 'parameter', 'required_parameter', 'optional_parameter',
    'rest_pattern', 'catch_declaration', 'catch_clause', 'foreach_statement', 'for_in_statement',
    'declaration_expression', 'typed_parameter', 'default_parameter', 'typed_default_parameter',
    'formal_parameters', 'parameters', 'lambda_parameters', 'implicit_parameter',
    'single_variable_designation', 'for_each_statement', 'using_statement',
]);

/**
 * fix #380: whether the name assigned by `holder` is a local of its enclosing
 * function. Languages whose plain assignment declares a local (Python, unless
 * a `global`/`nonlocal` statement names it) answer from the statement; the
 * others (JS/TS: outer variables, C#: implicit-this fields and properties)
 * need a declaration or parameter of that name inside the function.
 */
function assignmentTargetIsLocal(holder, name, language, stored = new Map()) {
    const declaresLocal = !!langTraits(language)?.assignmentDeclaresLocal;
    let scope = holder.parent;
    while (scope && !LOCAL_SCOPE_TYPES.has(scope.type)) {
        // An assignment in a class body sets a class attribute.
        if (declaresLocal && scope.type === 'class_definition') return false;
        scope = scope.parent;
    }
    if (!scope) return false;
    const facts = storedScope(scope, stored);
    if (facts.declared) return declaresLocal ? !facts.declared.has(name) : facts.declared.has(name);
    const declared = facts.declared = new Set();
    const visit = node => {
        if (!sameNode(node, scope) && LOCAL_SCOPE_TYPES.has(node.type)) return;
        if (declaresLocal) {
            if (node.type === 'global_statement' || node.type === 'nonlocal_statement') {
                for (let i = 0; i < node.namedChildCount; i++) {
                    declared.add(node.namedChild(i).text);
                }
            }
        } else if (node.type === 'identifier') {
            const parent = node.parent;
            if (parent && LOCAL_DECLARATION_PARENTS.has(parent.type) &&
                !(parent.type === 'foreach_statement' && !fieldIs(parent, 'left', node)) &&
                !(parent.type === 'for_in_statement' && !fieldIs(parent, 'left', node))) {
                const value = parent.childForFieldName('value');
                const init = parent.childForFieldName('default_value') || parent.childForFieldName('right');
                if (!(value && sameNode(value, node)) && !(init && sameNode(init, node))) {
                    declared.add(node.text);
                    return;
                }
            }
        }
        for (let i = 0; i < node.namedChildCount; i++) visit(node.namedChild(i));
    };
    visit(scope);
    return declaresLocal ? !declared.has(name) : declared.has(name);
}

// A generated dispatcher can store hundreds of independent awaitables.
// Collect the identifier tokens once per body and project just the paths
// that can bind or use each name. The existing visitors still decide where
// shadowing, assignments, comprehensions and nested scopes stop the walk.
function storedScope(root, stored) {
    if (!stored.has(root.id)) stored.set(root.id, {});
    return stored.get(root.id);
}

function storedTokens(root, name, stored) {
    const facts = storedScope(root, stored);
    if (!facts.tokens) {
        facts.tokens = new Map();
        for (const token of root.descendantsOfType(
            ['identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern'])) {
            const text = token.text;
            if (!facts.tokens.has(text)) facts.tokens.set(text, []);
            facts.tokens.get(text).push(token);
        }
    }
    return facts.tokens.get(name) || [];
}

function storedPaths(root, name, stored) {
    const facts = storedScope(root, stored);
    facts.paths ||= new Map();
    if (facts.paths.has(name)) return facts.paths.get(name);
    const children = new Map();
    facts.paths.set(name, children);
    for (const token of storedTokens(root, name, stored)) {
        let node = token;
        while (!sameNode(node, root)) {
            const parent = node.parent;
            if (!parent) break;
            let list = children.get(parent.id);
            if (!list) children.set(parent.id, list = []);
            // Tokens are in source order. A shared path was added by
            // the preceding token and its ancestors are already present.
            if (sameNode(list.at(-1), node)) break;
            list.push(node);
            node = parent;
        }
    }
    return children;
}

function visitAllChildren(node, visit) {
    for (const child of node.namedChildren) if (visit(child) === false) break;
}

// The token list and each sibling list are both in source order.
function firstAfter(list, after) {
    let lo = 0, hi = list.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (list[mid].endIndex <= after) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

function storedChildren(root, name, stored, after) {
    // The common case stores only one awaitable. Keep that visit direct,
    // preparing the scope index only when another store needs it.
    const facts = storedScope(root, stored);
    if (!facts.visited) {
        facts.visited = true;
        return visitAllChildren;
    }
    // Reassignments can store many results under the same name. Start
    // at the first branch after the assignment and stop when rebound.
    const paths = storedPaths(root, name, stored);
    return (node, visit) => {
        const list = paths.get(node.id);
        if (!list) return;
        for (let i = firstAfter(list, after); i < list.length; i++) {
            if (visit(list[i]) === false) break;
        }
    };
}

// A declaration or a plain assignment only binds the spelling. Defaults
// and computed keys still read their operands. A compound assignment, too,
// needs the previous value.
function jsStoredWrite(token) {
    const parent = token.parent;
    if (!parent) return null;
    if (parent.type === 'formal_parameters' ||
        (['required_parameter', 'optional_parameter'].includes(parent.type) && fieldIs(parent, 'pattern', token)) ||
        (['arrow_function', 'catch_clause'].includes(parent.type) && fieldIs(parent, 'parameter', token))) return parent;
    let target = token;
    if (parent.type.endsWith('_pattern')) {
        const role = require('../languages/lexical-scope').jsPatternTarget(token);
        if (!role) return null;
        if (role === 'declaration') return parent;
        while (target.parent && !['assignment_expression', 'for_in_statement'].includes(target.parent.type)) {
            target = target.parent;
        }
    }
    while (target.parent?.type === 'parenthesized_expression') target = target.parent;
    const owner = target.parent;
    return ['assignment_expression', 'for_in_statement'].includes(owner?.type) &&
        fieldIs(owner, 'left', target) ? owner : null;
}

// A replacement inside a branch or closure may never run. Count a
// write only on a straight path through a statement list containing the
// shorthand read, or as the loop target on entry into the loop body.
function jsReplacementScope(write, read) {
    if (write.type === 'for_in_statement' && !write.childForFieldName('kind')) {
        const body = write.childForFieldName('body');
        return body && body.startIndex <= read.startIndex && body.endIndex >= read.endIndex ? body : null;
    }
    if (write.type !== 'assignment_expression' || write.endIndex > read.startIndex) return null;
    let parent = write.parent;
    while (parent?.type === 'parenthesized_expression') parent = parent.parent;
    const block = parent?.type === 'expression_statement' && parent.parent;
    return ['statement_block', 'program'].includes(block?.type) && block.endIndex >= read.endIndex ? block : null;
}

// Object shorthand reads the local binding. A pattern with the same
// spelling can instead declare or replace it. A later write must not
// credit an earlier, unread promise just because its name is reused.
function shorthandReadsStore(node, holder, root, name, stored) {
    if (node.parent?.type !== 'object') return false;
    const { jsReachesScope } = require('../languages/lexical-scope');
    const scopes = storedScope(root, stored).scopes ||= new Map();
    const declaration = holder.parent;
    let boundary = declaration?.type === 'lexical_declaration' ? declaration.parent : root;
    if (holder.type === 'assignment_expression' &&
        !jsReachesScope(holder.childForFieldName('left'), root, scopes, name)) {
        boundary = holder.parent;
        while (boundary && boundary.type !== 'statement_block') boundary = boundary.parent;
    }
    if (!jsReachesScope(node, boundary, scopes, name)) return false;
    if (declaration?.firstChild?.type === 'const') return true;
    const tokens = storedTokens(root, name, stored);
    for (let i = firstAfter(tokens, holder.endIndex); i < tokens.length; i++) {
        const token = tokens[i];
        if (token.startIndex >= node.startIndex) break;
        const write = jsStoredWrite(token);
        const replaced = write && jsReplacementScope(write, node);
        if (!replaced || !jsReachesScope(token, boundary, scopes, name)) continue;
        // A straight-line replacement in the search root covers every
        // later shorthand in this body. An inner block only covers this use.
        return sameNode(root, replaced) ? 'replaced' : false;
    }
    return true;
}

/**
 * Whether a local that received an awaitable is read after the assignment
 * anywhere in its function (nested closures included) - a stored value that
 * is never read is as lost as a discarded one.
 */
function storedValueRead(holder, name, functionTypes, stored = new Map(), promise = false) {
    let scope = holder.parent;
    while (scope && !functionTypes.has(scope.type)) scope = scope.parent;
    const root = scope ? (scope.childForFieldName('body') || scope) : null;
    let top = holder;
    while (!root && top.parent) top = top.parent;
    const searchRoot = root || top;
    const after = holder.endIndex;
    const ordinary = node => {
        if (node.type !== 'identifier' || (promise && jsStoredWrite(node))) return false;
        const parent = node.parent;
        return !parent || !['assignment', 'assignment_expression', 'variable_declarator'].includes(parent.type) ||
            !(fieldIs(parent, 'left', node) || fieldIs(parent, 'name', node));
    };
    const shorthand = node => shorthandReadsStore(node, holder, searchRoot, name, stored);
    const facts = storedScope(searchRoot, stored);
    if (facts.read || facts.tokens) {
        const tokens = storedTokens(searchRoot, name, stored);
        const first = firstAfter(tokens, after);
        if (first === tokens.length) return false;
        if (!promise) {
            for (let i = first; i < tokens.length; i++) if (ordinary(tokens[i])) return true;
            return false;
        }
        let candidates = facts.reads?.get(name);
        if (!candidates) {
            // A direct use is the common case. Build the per-name summary
            // only if the next token left something to search for.
            const next = tokens[first];
            if (ordinary(next) || (next.type === 'shorthand_property_identifier' && shorthand(next) === true)) return true;
            if (first + 1 === tokens.length) return false;
            // Ordinary read roles depend only on the token, but a shorthand
            // use depends on which stored value is being traced. Keep the last
            // ordinary read and a sorted list of only the shorthand candidates.
            candidates = { last: -1, shorthand: [] };
            for (const token of tokens) {
                if (token.type === 'shorthand_property_identifier') candidates.shorthand.push(token);
                else if (ordinary(token)) candidates.last = token.startIndex;
            }
            facts.reads ||= new Map();
            facts.reads.set(name, candidates);
        }
        if (candidates.last >= after) return true;
        const list = candidates.shorthand;
        for (let i = firstAfter(list, after); i < list.length; i++) {
            const state = shorthand(list[i]);
            if (state === 'replaced') break;
            if (state) return true;
        }
        return false;
    }
    facts.read = true;
    const visit = node => {
        if (node.endIndex <= after) return false;
        if (node.startIndex >= after && (node.type === 'identifier' || node.type === 'shorthand_property_identifier') &&
            node.text === name && (node.type === 'identifier' ? ordinary(node) : shorthand(node) === true)) return true;
        for (let i = 0; i < node.namedChildCount; i++) if (visit(node.namedChild(i))) return true;
        return false;
    };
    return visit(searchRoot);
}

/**
 * Python (fix #398): where a local assigned straight from a coroutine call
 * is used as the coroutine's result. A use counts only where every value the
 * local can hold there is that coroutine: the assignment is the name's only
 * binding in the function, or the use lies in the block holding the
 * assignment (so it ran first), before any later binding, and outside any
 * loop of that block that rebinds the name. A value chosen by a conditional
 * or boolean expression, a walrus target, uses inside nested functions,
 * classes, lambdas and generator expressions (they run later), identity
 * tests, comparison with None, membership of the coroutine in a container
 * and formatting the object into a string are not uses of its result.
 */
function storedCoroutineMisuse(callNode, holder, name, functionTypes, language, stored = new Map()) {
    if (holder.type !== 'assignment') return null;
    let value = holder.childForFieldName('right');
    while (value?.type === 'parenthesized_expression' && value.namedChildCount === 1) value = value.namedChild(0);
    if (!value || !sameNode(value, callNode)) return null;
    let scope = holder.parent;
    while (scope && !functionTypes.has(scope.type)) scope = scope.parent;
    let block = holder.parent;
    while (block && block.type !== 'block') block = block.parent;
    if (!scope || !block || scope.type === 'lambda') return null;
    const facts = storedScope(scope, stored);
    // A nested function declaring the name nonlocal can rebind it unseen.
    if (facts.nonlocals === undefined) {
        facts.nonlocals = scope.text.includes('nonlocal') && new Set(scope.descendantsOfType('nonlocal_statement')
            .flatMap(statement => statement.namedChildren.map(child => child.text)));
    }
    if (facts.nonlocals && facts.nonlocals.has(name)) return null;
    facts.bindings ||= require('../languages/lexical-scope').pythonScopeBindingTable(scope);
    facts.writes ||= new Map();
    if (!facts.writes.has(name)) {
        const sites = (facts.bindings.get(name) || []).map(site => site.node);
        facts.writes.set(name, { sites, starts: new Set(sites.map(site => site.startIndex)) });
    }
    const { sites, starts } = facts.writes.get(name);
    const writes = at => at > holder.endIndex && starts.has(at);
    const root = scope.childForFieldName('body') || scope;
    const visitChildren = storedChildren(root, name, stored, holder.endIndex);
    const inside = (node, outer) => node.startIndex >= outer.startIndex && node.endIndex <= outer.endIndex;
    // Parameters, imports and every other binding of the name are sites.
    const onlyBinding = sites.length === 1;
    const holds = use => {
        if (onlyBinding) return true;
        if (!inside(use, block)) return false;
        for (let node = use.parent; node && !sameNode(node, block); node = node.parent) {
            if ((node.type === 'for_statement' || node.type === 'while_statement') &&
                sites.some(site => inside(site, node))) return false;
        }
        return true;
    };
    const binds = node => !!node && (node.type === 'identifier' ? node.text === name
        : STORED_PATTERN_TYPES.has(node.type) && node.namedChildren.some(binds));
    let stopped = false;
    let misuse = null;
    const visit = node => {
        if (stopped || misuse) return false;
        if (node.endIndex <= holder.endIndex) return;
        if (functionTypes.has(node.type) || node.type === 'class_definition') {
            if (writes(node.childForFieldName('name')?.startIndex)) stopped = true;
            return;
        }
        if (COMPREHENSION_TYPES.has(node.type)) {
            const clauses = node.namedChildren.filter(child => child.type === 'for_in_clause');
            // Only the first iterable is evaluated here and now; the rest
            // runs in the comprehension's own scope (later, for a generator).
            if (node.type === 'generator_expression' || clauses.some(clause => binds(clause.childForFieldName('left')))) {
                const right = clauses[0]?.childForFieldName('right');
                if (right) visit(right);
                return;
            }
        }
        if ((node.type === 'assignment' || node.type === 'named_expression' || node.type === 'for_statement') &&
            binds(node.childForFieldName('left') || node.childForFieldName('name'))) {
            // The right side is evaluated before the name is rebound.
            const right = node.childForFieldName('right') || node.childForFieldName('value');
            if (right) visit(right);
            stopped = true;
            return;
        }
        if (node.type === 'identifier' && node.text === name) {
            // `v += 1` reads the coroutine before rebinding it.
            const augmented = node.parent?.type === 'augmented_assignment' && fieldIs(node.parent, 'left', node);
            if (!augmented && writes(node.startIndex)) { stopped = true; return; }
            if (holds(node) && storedValueUsedAsResult(node, language)) misuse = node;
            if (augmented) { stopped = true; return; }
        }
        visitChildren(node, visit);
    };
    visit(root);
    return misuse ? { line: misuse.startPosition.row + 1, variable: name,
        originLine: callNode.startPosition.row + 1, reason: 'stored-coroutine-used-as-value' } : null;
}

const STORED_PATTERN_TYPES = new Set(['tuple_pattern', 'list_pattern', 'pattern_list', 'tuple', 'list',
    'as_pattern_target', 'list_splat_pattern', 'parenthesized_expression']);
const COMPREHENSION_TYPES = new Set(['list_comprehension', 'set_comprehension',
    'dictionary_comprehension', 'generator_expression']);

/** Whether a read of a stored awaitable needs its result (see valueFlow). */
function storedValueUsedAsResult(node, language) {
    let use = node;
    while (use.parent?.type === 'parenthesized_expression') use = use.parent;
    const parent = use.parent;
    if (parent?.type === 'interpolation') return false;
    if (parent?.type === 'comparison_operator') {
        const operators = parent.children.filter(child => !child.isNamed).map(child => child.text);
        const operands = parent.namedChildren.filter(child => !sameNode(child, use));
        if (operators.every(operator => operator === 'is' || operator === 'is not')) return false;
        if (operators.every(operator => operator === '==' || operator === '!=') &&
            operands.every(operand => operand.type === 'none')) return false;
        if (sameNode(parent.namedChild(0), use) && ['in', 'not in'].includes(operators[0])) return false;
    }
    if (parent?.type === 'binary_operator' && fieldIs(parent, 'right', use) &&
        parent.childForFieldName('operator')?.text === '%' &&
        ['string', 'concatenated_string'].includes(parent.childForFieldName('left')?.type)) return false;
    return valueFlow(node, language).kind === 'used-as-value';
}

// ── Rust futures (fix #370) ──
//
// Calling an `async fn` (or a fn whose return type is a future) creates a
// lazy future that runs only when polled: awaited, spawned, joined, selected,
// boxed/stored and used, or returned. A future that is discarded, dropped by
// `let _ =`, bound to a local that is never used, or used as if it were its
// Output never runs. The enclosing function does not matter: a sync fn that
// creates a future and drops it loses it too.

/** Base type name of a declared type string (`&'a mut foo::Bar<T>` -> Bar). */
function rustTypeBase(text) {
    let rest = String(text || '').trim();
    for (;;) {
        const before = rest;
        rest = rest.replace(/^&\s*/, '').replace(/^'[A-Za-z_]\w*\s+/, '').replace(/^mut\s+/, '').replace(/^dyn\s+/, '');
        if (rest === before) break;
    }
    const lt = rest.indexOf('<');
    const head = (lt >= 0 ? rest.slice(0, lt) : rest).trim();
    if (!/^[A-Za-z_][\w]*(?:::[A-Za-z_][\w]*)*$/.test(head)) return null;
    const parts = head.split('::');
    return parts[parts.length - 1];
}

/**
 * Project types a returned value can be a future through: aliases of future
 * types (`type Fut = Pin<Box<dyn Future..>>`) and structs/enums with an
 * `impl Future for T`. Map name -> { kind, output }.
 */
function rustProjectFutureTypes(index) {
    const out = new Map();
    for (const [name, defs] of index.symbols) {
        let future = null;
        let other = false;
        for (const def of defs) {
            if (def.type === 'type' && def.futureReturn) {
                future = future || { kind: 'future', output: def.futureReturn.output ?? null };
            } else if ((def.type === 'struct' || def.type === 'enum') && Array.isArray(def.implements) &&
                def.implements.some(trait => rustTypeBase(trait) === 'Future')) {
                // A concrete type implementing Future may be a handle to work
                // that already started (a join handle): not known to be lazy.
                future = future || { kind: 'named', output: null, type: name };
            } else if (['struct', 'enum', 'type', 'trait', 'union'].includes(def.type)) {
                other = true;
            }
        }
        // A name shared with a non-future type cannot be told apart by name.
        if (future && !other) out.set(name, future);
    }
    return out;
}

// Future kinds whose loss is reported. 'named' (a type implementing Future)
// and 'wrapped' (a proc-macro attribute may rewrite the fn) are not known to
// be lazy: counted as not audited.
const RUST_LAZY_FUTURE_KINDS = new Set(['async', 'future']);

/** What calling a Rust definition returns when it is a future, else null. */
function rustDefFuture(def, futureTypes) {
    if (!def) return null;
    if (def.futureReturn) return def.futureReturn;
    if (futureTypes.size === 0 || typeof def.returnType !== 'string') return null;
    return futureTypes.get(rustTypeBase(def.returnType)) || null;
}




const rustFlow = require('../languages/rust-value-flow');
const { rustPatternBinds, rustLetPattern, rustFutureClosure } = rustFlow;

/**
 * Where an unpolled Rust future value goes (languages/rust-value-flow.js).
 * A method called on it is judged here: a method of the future's own named
 * type flows; a project method of its Output type takes it for its Output.
 */
function rustMemberVerdict(index) {
    return (future, member, isMethod) => {
        if (!isMethod) {
            // An opaque future has no fields; a project future type
            // may declare its own.
            return future.kind === 'named' ? { kind: 'flow' } : { kind: 'used-as-value', member };
        }
        if (future.kind === 'named' && rustOwnedMethods(index, member, future.type).length > 0) {
            return { kind: 'flow' };
        }
        const outputOwner = rustTypeBase(future.output);
        return rustOwnedMethods(index, member, outputOwner).length > 0
            ? { kind: 'used-as-value', member } : { kind: 'flow' };
    };
}

function rustValueFlow(index, exprNode, future) {
    return rustFlow.rustValueFlow(exprNode, future, rustMemberVerdict(index));
}

function rustStoredFutureUse(index, holder, name, future) {
    return rustFlow.rustStoredFutureUse(holder, name, future, rustMemberVerdict(index));
}

/**
 * Lexical binding of a bare call name inside the enclosing function:
 * { future } for a local future-producing closure,
 * { shadowed: true } for any other local/parameter, null when none binds it.
 */
function rustLocalCallee(callNode, name) {
    let child = callNode;
    for (let scope = callNode.parent; scope; child = scope, scope = scope.parent) {
        if (scope.type === 'block') {
            let found = null;
            for (let i = 0; i < scope.namedChildCount; i++) {
                const statement = scope.namedChild(i);
                if (statement.startIndex >= child.startIndex) break;
                if (statement.type === 'let_declaration' && rustPatternBinds(rustLetPattern(statement), name)) {
                    found = statement;
                }
            }
            if (found) {
                return rustFutureClosure(found) ? { future: { kind: 'future', output: null } } : { shadowed: true };
            }
        } else if (scope.type === 'closure_expression') {
            if (rustPatternBinds(scope.childForFieldName('parameters'), name)) return { shadowed: true };
        } else if (scope.type === 'function_item') {
            const params = scope.childForFieldName('parameters');
            for (const param of params?.namedChildren || []) {
                if (rustPatternBinds(param.childForFieldName('pattern'), name)) return { shadowed: true };
            }
            return null;
        } else if (scope.type === 'match_arm' || scope.type === 'if_expression' || scope.type === 'while_expression') {
            const pattern = scope.type === 'match_arm'
                ? scope.childForFieldName('pattern')
                : scope.childForFieldName('condition');
            if (pattern && !sameNode(pattern, child) && rustPatternBinds(
                pattern.type === 'let_condition' ? pattern.childForFieldName('pattern') : pattern, name)) {
                return { shadowed: true };
            }
        } else if (scope.type === 'for_expression') {
            if (!sameNode(scope.childForFieldName('value'), child) &&
                rustPatternBinds(scope.childForFieldName('pattern'), name)) return { shadowed: true };
        }
    }
    return null;
}

/** Project methods named `method` owned by type `owner`. */
function rustOwnedMethods(index, method, owner) {
    if (!owner) return [];
    return (index.symbols.get(method) || []).filter(def =>
        isCallableDef(def) && (def.className === owner || def.receiver === owner));
}




/**
 * Index of future-producing definitions by name, split by the call shapes
 * that can reach them: free functions (bare/module-path calls), members by
 * owner type, and trait-declared members (reachable through dispatch).
 */
function rustFutureDefIndex(index, futureTypes) {
    const byName = new Map();
    for (const [name, defs] of index.symbols) {
        let entry = null;
        for (const def of defs) {
            if (!isCallableDef(def) || !rustDefFuture(def, futureTypes)) continue;
            entry = entry || { defs: [] };
            const owner = def.className || def.receiver;
            const ownerDefs = owner ? index.symbols.get(def.className || '') || [] : [];
            entry.defs.push({
                def,
                owner: owner || null,
                traitDeclared: ownerDefs.some(ownerDef => ownerDef.type === 'trait'),
                // Private items are visible only inside their own module.
                moduleScope: rustPrivateModuleScope(def, ownerDefs),
            });
        }
        if (entry) byName.set(name, entry);
    }
    // A public rename may be re-exported through another module, or
    // imported under yet another alias (#889). Compute spelling reachability
    // once, only for the open-call prefilter. This is never target evidence.
    if (!byName.size) return byName;
    const aliases = new Map();
    for (const file of index.files.values()) {
        if (!langTraits(file.language)?.itemScopeResolution) continue;
        for (const binding of file.importBindings || []) {
            if (binding.kind !== 'use' || !binding.alias || binding.alias === '_') continue;
            if (!aliases.has(binding.name)) aliases.set(binding.name, new Set());
            aliases.get(binding.name).add(binding.alias);
        }
    }
    const pending = [...aliases.keys()].filter(name => byName.get(name)?.defs.some(entry => !entry.owner));
    while (pending.length) {
        const name = pending.pop();
        for (const alias of aliases.get(name) || []) {
            if (!byName.has(alias)) byName.set(alias, { defs: [] });
            const entry = byName.get(alias);
            if (entry.mayAlias) continue;
            entry.mayAlias = true;
            pending.push(alias);
        }
    }
    return byName;
}

/**
 * The module a private (no `pub`) Rust item is confined to, as
 * { file, dir }: its own file and, for `mod.rs`/`lib.rs`/`main.rs` or a
 * `name.rs` with a `name/` directory, the child module files. Null when the
 * item is visible beyond its module (any `pub`, trait declarations and trait
 * impl members, which take the trait's visibility).
 */
function rustPrivateModuleScope(def, ownerDefs) {
    const modifiers = Array.isArray(def.modifiers) ? def.modifiers : [];
    if (modifiers.some(modifier => /^pub\b/.test(modifier))) return null;
    if (def.traitImpl || ownerDefs.some(ownerDef => ownerDef.type === 'trait')) return null;
    if (!def.file || !def.file.endsWith('.rs')) return null;
    const path = require('path');
    const base = path.basename(def.file);
    const dir = ['mod.rs', 'lib.rs', 'main.rs'].includes(base)
        ? path.dirname(def.file)
        : def.file.slice(0, -3);
    return { file: def.file, dir: dir + path.sep };
}

function rustDefVisibleFrom(entryDef, filePath) {
    const scope = entryDef.moduleScope;
    return !scope || filePath === scope.file || String(filePath).startsWith(scope.dir);
}

/**
 * `a.producer().name()`: every project definition of `producer` declares a
 * return type whose own `name` method is not a future (and the type has no
 * future `name`). Then the chained call cannot reach a future producer.
 */
function rustProducerReturnsSyncOwner(index, producer, name, owners) {
    const producers = (index.symbols.get(producer) || []).filter(isCallableDef);
    if (producers.length === 0) return false;
    for (const def of producers) {
        let owner = rustTypeBase(def.returnTypeResolved || def.returnType);
        if (owner === 'Self') owner = def.className || def.receiver || null;
        if (!owner || owners.has(owner)) return false;
        const methods = (index.symbols.get(name) || []).filter(method =>
            isCallableDef(method) && (method.className === owner || method.receiver === owner));
        if (methods.length === 0) return false;
    }
    return true;
}

/**
 * Cheap name-level test on an indexed call record: can this call shape reach
 * any future producer of its name? (A bare call never reaches a method; a
 * typed receiver reaches only its own type's members or a trait's.)
 */
function rustRecordMayReachFuture(record, futureDefs, index, filePath) {
    const all = record?.name ? futureDefs.get(record.name) : null;
    if (!all) return false;
    if (all.mayAlias && record.isPathCall && record.receiver &&
        !['std', 'core', 'alloc'].includes(record.receiver.split('::')[0])) return true;
    if (all.mayAlias && !record.isMethod && !record.localShadow) {
        const file = index?.files.get(filePath);
        if (!file || file.importBindings?.some(binding => binding.kind === 'use' &&
            (binding.alias || binding.name) === record.name) ||
            file.importDetails?.some(detail => detail.type === 'use-glob')) return true;
    }
    const visible = filePath ? all.defs.filter(entryDef => rustDefVisibleFrom(entryDef, filePath)) : all.defs;
    if (visible.length === 0) return false;
    const entry = {
        free: visible.some(entryDef => !entryDef.owner),
        owners: new Set(visible.filter(entryDef => entryDef.owner).map(entryDef => entryDef.owner)),
        traitDeclared: visible.some(entryDef => entryDef.traitDeclared),
    };
    if (!record.isMethod) return entry.free;
    if (index && record.receiverCall && !record.receiverType && !record.isPathCall &&
        rustProducerReturnsSyncOwner(index, record.receiverCall, record.name, entry.owners)) return false;
    if (record.isPathCall) {
        const parts = String(record.receiver || '').split('::').filter(Boolean);
        const last = parts[parts.length - 1];
        if (['std', 'core', 'alloc'].includes(parts[0])) return false;
        return entry.free || last === 'Self' || entry.owners.has(last) || entry.traitDeclared;
    }
    if (record.receiverType) return entry.owners.has(record.receiverType) || entry.traitDeclared;
    return entry.owners.size > 0;
}

/**
 * Whether the type through which a call reached a project method can be that
 * method's owner. The engine pins receivers by type NAME; a `use std::fs::File`
 * or a `crate::loom::sync::Mutex` field type names a different type than a
 * same-name project type, and such a site is not audited.
 */
function rustTargetTypeNamed(index, filePath, record, def) {
    const owner = def.className || def.receiver;
    if (!owner) return true;
    const { rustTypeNameDenotes } = require('./callers');
    const external = qualifier => ['std', 'core', 'alloc'].includes(String(qualifier || '').split('::')[0]);
    // Several project types share the owner's name: the naming site must
    // positively reach the target's file.
    const ambiguous = (index.symbols.get(owner) || []).filter(symbol =>
        ['struct', 'enum', 'type', 'trait', 'union'].includes(symbol.type)).length > 1;
    const denotes = (file) => {
        const verdict = rustTypeNameDenotes(index, file, owner, def.file);
        return verdict === 'yes' || (verdict === 'unknown' && !ambiguous);
    };
    if (record.receiverTypeQualifier && external(record.receiverTypeQualifier)) return false;
    if (record.isPathCall && record.receiver) {
        const parts = String(record.receiver).split('::').filter(Boolean);
        if (parts.length > 1 && external(parts[0])) return false;
        const last = parts[parts.length - 1];
        if (last === owner && parts.length === 1 && !denotes(filePath)) return false;
        return true;
    }
    if (record.receiverRootType && Array.isArray(record.receiverFields) && record.receiverFields.length > 0) {
        // The last field's declared type is written in its struct's file.
        let type = record.receiverRootType;
        let field = null;
        for (const name of record.receiverFields) {
            field = (index.symbols.get(name) || []).find(symbol =>
                symbol.type === 'field' && symbol.className === type && symbol.fieldType);
            if (!field) return !ambiguous;
            type = rustTypeBase(field.fieldType);
        }
        if (type !== owner) return !ambiguous;
        return denotes(field.file);
    }
    if (record.receiverType === owner && ['annotation', 'guess', 'constructor'].includes(record.receiverTypeSource) &&
        !denotes(filePath)) return false;
    return true;
}


function rustEnclosingName(node) {
    for (let cur = node.parent; cur; cur = cur.parent) {
        if (cur.type === 'function_item') return cur.childForFieldName('name')?.text || '<anonymous>';
    }
    return '<module>';
}

/**
 * Can calling project method `member` on the value of a `name(..)` call take
 * a future for its Output? Only when some producer of that name is not
 * known, is a named future type, or has an Output type owning `member`.
 * Name-level: needs no syntax tree (fix #371 uses it as a prefilter).
 */
function rustMemberMayMisuse(index, futureDefs, futureTypes, name, member) {
    const entry = futureDefs?.get(name);
    if (!entry || entry.mayAlias) return true;
    return entry.defs.some(({ def }) => {
        const future = rustDefFuture(def, futureTypes);
        return !future || future.kind === 'named' ||
            rustOwnedMethods(index, member, rustTypeBase(future.output)).length > 0;
    });
}

/**
 * Whether a call record's value is provably not lost without reading the
 * file (fix #371): awaited or passed on where it is produced, or the
 * receiver of a method that cannot take a future for its Output.
 */
function rustRecordValueConsumed(index, futureDefs, futureTypes, record) {
    if (record.valueConsumed) return true;
    return !!record.consumingMethod &&
        !rustMemberMayMisuse(index, futureDefs, futureTypes, record.name, record.consumingMethod);
}

/**
 * Engine targets of the call named `name` starting at `start`, read from the
 * owner's findCallees result: confirmed callees at that site, plus the
 * trait's own declaration for a possible dispatch through a trait (every
 * implementation must match it). [] when a dispatch trait has no declared
 * member of that name.
 */
function rustSiteTargets(ctx, callees, record) {
    const { index, futureDefs, filePath } = ctx;
    const { callStart: start, callEnd: end, line, name } = record;
    const aliasFits = defs => require('./callers')._callArityCompatible(record, defs, ctx.fileEntry.language);
    const atSite = callee => callee.name === name && (callee.siteProvenance || []).some(site =>
        (site.start === start && (!Number.isInteger(site.end) || site.end === end)) ||
        (!Number.isInteger(site.start) && site.line === line));
    // A differently spelled free function is the target only when the
    // engine resolved this exact bare call through Rust's item scopes.
    // No line fallback, possible dispatch or import-graph guess (#889).
    const targets = callees.filter(callee => atSite(callee) || (
        !record.isMethod && !record.localShadow && callee.name !== name &&
        callee.type === 'function' && !callee.className && !callee.receiver &&
        callee.siteProvenance?.some(site => site.start === start && site.end === end &&
            site.provenance?.rules?.includes('item-scope')) && aliasFits([callee])));
    for (const entry of callees.unverifiedCallees || []) {
        if (entry.reason !== 'possible-dispatch' || !entry.dispatchVia || !atSite(entry)) continue;
        const declared = rustOwnedMethods(index, name, entry.dispatchVia);
        if (declared.length === 0) return [];
        targets.push(...declared);
    }
    // A qualified public alias has no source-spelling edge to rename.
    // The exact record must also resolve through a complete, unchanged
    // chain of module bindings before attributing a producer (#893).
    if (!targets.length && record.isPathCall && futureDefs.get(name)?.mayAlias &&
        callees.unverifiedCallees?.some(entry =>
            (entry.reason === 'provenance-incomplete' || entry.reason === 'method-ambiguous') &&
            entry.name === name && entry.siteProvenance?.some(site => site.start === start && site.end === end))) {
        const resolved = require('./rust-names').rustPathFunction(index, filePath, record, { followRenames: true });
        if (resolved?.renamed && aliasFits(resolved.items)) return resolved.items;
    }
    return targets;
}

/**
 * Resolve every possibly-lost candidate call record of a file through the
 * engine, before any parse (fix #371): one restricted findCallees run per
 * enclosing function. Returns { calleeMemo, needsTree } - needsTree is false
 * when no candidate can reach a future producer, so the file is not read.
 */
function rustResolveCandidates(ctx, records) {
    const { index, futureTypes, fileEntry, filePath } = ctx;
    const siteOwner = createSiteOwner(fileEntry);
    const byOwner = new Map();
    for (const record of records) {
        const owner = siteOwner(record.line, record.callStart, record.callEnd);
        if (!owner) continue;
        if (!byOwner.has(owner)) byOwner.set(owner, new Set());
        byOwner.get(owner).add(record.callStart);
    }
    const calleeMemo = new Map();
    for (const [owner, siteStarts] of byOwner) {
        let callees;
        try {
            callees = index.findCallees(owner, { collectAccount: true, siteStarts }) || [];
        } catch (_) {
            callees = [];
        }
        calleeMemo.set(owner, callees);
    }
    let needsTree = false;
    for (const record of records) {
        const owner = siteOwner(record.line, record.callStart, record.callEnd);
        if (!owner) continue;
        const targets = rustSiteTargets(ctx, calleeMemo.get(owner), record);
        if (targets.length > 0 && targets.every(def => rustTargetTypeNamed(index, filePath, record, def) &&
            rustDefFuture(def, futureTypes))) {
            needsTree = true;
            break;
        }
    }
    return { calleeMemo, needsTree };
}

/**
 * Audit one Rust file. `ctx`: { index, futureTypes, futureDefs,
 * fileEntry, filePath, tree, calls }. Returns issue records.
 */
function auditRustFile(ctx) {
    const { index, futureTypes, futureDefs, fileEntry, filePath, tree } = ctx;
    const issues = [];
    const relativePath = fileEntry.relativePath || filePath;
    const calls = Array.isArray(ctx.calls) ? ctx.calls : [];
    const siteOwner = createSiteOwner(fileEntry);
    // Engine resolution is batched per enclosing function and restricted to
    // the sites that need it (fix #371): a collecting pass records them, one
    // findCallees run per function resolves exactly those sites. A caller
    // may pass sites it already resolved (ctx.calleeMemo).
    const calleeMemo = ctx.calleeMemo || new Map();
    let pendingSites = null;
    const lostCandidates = [];
    const confirmedTargets = record => {
        const owner = siteOwner(record.line, record.callStart, record.callEnd);
        if (!owner) return null;
        if (pendingSites) {
            if (!calleeMemo.has(owner)) {
                if (!pendingSites.has(owner)) pendingSites.set(owner, new Set());
                pendingSites.get(owner).add(record.callStart);
            }
            return null;
        }
        if (!calleeMemo.has(owner)) {
            let callees;
            try {
                callees = index.findCallees(owner, { collectAccount: true }) || [];
            } catch (_) {
                callees = [];
            }
            calleeMemo.set(owner, callees);
        }
        return rustSiteTargets(ctx, calleeMemo.get(owner), record);
    };
    const futureOfCall = (callNode, fnNode, record) => {
        let target = fnNode;
        if (target.type === 'generic_function') target = target.childForFieldName('function');
        if (!target) return null;
        let name;
        if (target.type === 'identifier') name = target.text;
        else if (target.type === 'scoped_identifier') name = target.childForFieldName('name')?.text;
        else if (target.type === 'field_expression') name = target.childForFieldName('field')?.text;
        if (!name) return null;
        if (target.type === 'identifier') {
            const local = rustLocalCallee(callNode, name);
            if (local?.shadowed) return null;
            if (local?.future) return { name, future: local.future };
        }
        if (record.name !== name || !rustRecordMayReachFuture(record, futureDefs, index, filePath)) return null;
        const targets = confirmedTargets(record);
        if (!targets || targets.length === 0) return null;
        if (targets.some(def => !rustTargetTypeNamed(index, filePath, record, def))) return null;
        const futures = targets.map(def => rustDefFuture(def, futureTypes));
        if (futures.some(future => !future)) return null;
        return { name, future: futures[0] };
    };
    const lazy = future => RUST_LAZY_FUTURE_KINDS.has(future.kind);
    const push = (node, name, reason, extra) => issues.push({
        file: relativePath,
        line: node.startPosition.row + 1,
        callerName: rustEnclosingName(node),
        calleeName: name,
        reason,
        ...extra,
    });
    const skipped = ctx.skipped || { count: 0 };
    // A value that is awaited or handed on needs no producer resolution;
    // only a possibly lost or misused value is resolved (engine callees).
    // A method called on the value is a misuse only when it is a project
    // method of some producer's Output type (or a field of an opaque future).
    const memberMayMisuse = (name, memberNode) => {
        const parent = memberNode?.parent;
        const call = parent?.parent;
        if (!(call?.type === 'call_expression' && fieldIs(call, 'function', parent))) return true;
        const member = parent.childForFieldName('field')?.text;
        return rustMemberMayMisuse(index, futureDefs, futureTypes, name, member);
    };
    const mayBeLost = (node, name) => {
        const flow = rustValueFlow(index, node, null);
        if (flow.kind === 'awaited' || flow.kind === 'flow') return false;
        if (flow.kind === 'member') return memberMayMisuse(name, flow.node);
        if (flow.kind !== 'stored') return true;
        const use = rustStoredFutureUse(index, flow.holder, flow.binding, null);
        if (!use.read || use.discarded) return true;
        if (!use.misuse) return false;
        const misuseFlow = rustValueFlow(index, use.misuse, null);
        return misuseFlow.kind !== 'member' || memberMayMisuse(name, misuseFlow.node);
    };
    const visit = site => {
        const { node, record } = site;
        if (node.type === 'call_expression') {
            const fnNode = node.childForFieldName('function');
            const target = fnNode?.type === 'generic_function' ? fnNode.childForFieldName('function') : fnNode;
            const quickName = target?.type === 'identifier' ? target.text
                : (target?.childForFieldName('name') || target?.childForFieldName('field'))?.text;
            const plausible = quickName && (futureDefs.has(quickName) ||
                (target.type === 'identifier' && ctx.asyncClosures?.has(quickName)));
            if (pendingSites) {
                // Collecting pass: record the sites that need resolution.
                if (plausible && mayBeLost(node, quickName)) {
                    lostCandidates.push(site);
                    futureOfCall(node, fnNode, record);
                }
                return;
            }
            const resolved = plausible && mayBeLost(node, quickName) ? futureOfCall(node, fnNode, record) : null;
            if (resolved) {
                const { name, future } = resolved;
                const flow = rustValueFlow(index, node, future);
                const use = flow.kind === 'stored'
                    ? rustStoredFutureUse(index, flow.holder, flow.binding, future) : null;
                const lost = flow.kind === 'discarded' || flow.kind === 'dropped' ||
                    flow.kind === 'used-as-value' || (use && (use.misuse || use.discarded || !use.read));
                if (lost && !lazy(future)) {
                    skipped.count++;
                } else if (flow.kind === 'discarded') {
                    push(node, name, 'future-discarded');
                } else if (flow.kind === 'dropped') {
                    push(node, name, 'future-dropped', flow.dropAssignment ? { dropAssignment: true } : null);
                } else if (flow.kind === 'used-as-value') {
                    push(node, name, 'async-result-used-as-value');
                } else if (use) {
                    if (use.misuse || use.discarded) {
                        issues.push({
                            file: relativePath,
                            line: (use.misuse || use.discarded).startPosition.row + 1,
                            callerName: rustEnclosingName(node),
                            calleeName: name,
                            reason: use.misuse ? 'stored-future-used-as-value' : 'stored-future-discarded',
                            variable: flow.binding,
                            originLine: node.startPosition.row + 1,
                        });
                    } else if (!use.read) {
                        push(node, name, 'future-unused', { variable: flow.binding });
                    }
                }
            }
        }
    };
    // Only indexed call records can be resolved: jump to each candidate
    // record's call node instead of walking the whole tree.
    const root = tree.rootNode;
    const seen = new Set();
    const starts = [];
    for (const record of calls) {
        if (!Number.isInteger(record?.callStart) || !Number.isInteger(record?.callEnd) || record.inMacro) continue;
        if (!(record.localShadow && ctx.asyncClosures?.has(record.name)) &&
            !rustRecordMayReachFuture(record, futureDefs, index, filePath)) continue;
        // The inner and outer calls in `make().read()` share a start.
        const key = record.callStart + ':' + record.callEnd;
        if (seen.has(key)) continue;
        seen.add(key);
        // Awaited, passed on, or the receiver of a method that cannot take
        // it for its Output (parser facts): nothing to resolve (fix #371).
        if (rustRecordValueConsumed(index, futureDefs, futureTypes, record)) continue;
        starts.push(record);
    }
    starts.sort((a, b) => a.callStart - b.callStart);
    const nodes = [];
    for (const record of starts) {
        let node = root.descendantForIndex(record.callStart, record.callEnd);
        while (node && !(node.type === 'call_expression' && node.startIndex === record.callStart &&
            node.endIndex === record.callEnd)) node = node.parent;
        if (node) nodes.push({ node, record });
    }
    // Collect the sites whose producer needs engine resolution, resolve them
    // per enclosing function, then audit in source order.
    pendingSites = new Map();
    for (const site of nodes) visit(site);
    const batches = pendingSites;
    pendingSites = null;
    for (const [owner, siteStarts] of batches) {
        if (calleeMemo.has(owner)) continue;
        let callees;
        try {
            callees = index.findCallees(owner, { collectAccount: true, siteStarts }) || [];
        } catch (_) {
            callees = [];
        }
        calleeMemo.set(owner, callees);
    }
    for (const site of lostCandidates) visit(site);
    return issues;
}

module.exports = {
    auditRustFile,
    rustResolveCandidates,
    rustRecordValueConsumed,
    rustFutureDefIndex,
    rustRecordMayReachFuture,
    rustProjectFutureTypes,
    rustDefFuture,
    valueFlow,
    storedValueRead,
    storedChildren,
    storedCoroutineMisuse,
    isCallableDef,
    isDefAsync,
    producerKind,
    collapseKinds,
    createLexicalResolver,
    createImportedProducerResolver,
    createModuleImportResolver,
    jsModuleExportDefinitions,
    jsExplicitModuleCallables(index, file, name, memo) {
        const surface = jsExportSurface(index.files.get(file), memo);
        const renamedDefault = surface.forwards.get(name)?.some(e => e.name === 'default' && e.alias);
        if (!renamedDefault && (!surface.stars.length ||
            (!surface.locals.has(name) && !surface.forwards.has(name)))) return null;
        const defs = jsModuleExportDefinitions(index, file, name, memo, 0, new Set(), null, true);
        return defs?.filter(def => !def.isSignature).length === 1 ? defs : null;
    },
    jsModuleExportReaches: (index, file, name, want, memo) =>
        !!jsModuleExportDefinitions(index, file, name, memo, 0, new Set(), want)?.some(want),
    asyncConsumerRole,
    isDiscardedCall,
    resolveDecorator,
};
