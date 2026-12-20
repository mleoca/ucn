/**
 * Resolve Python module objects through imported names and package attributes.
 * A module import, a from-imported submodule and an ordinary package value
 * have different bindings. Unknown or conflicting bindings never pin a file.
 * The caller owns the memo and discards it when the index changes.
 */
'use strict';

const path = require('path');

/**
 * Runtime bindings of one Python module or function. Keep nodes local to the borrowed
 * tree. A normalized spelling, pattern capture, or explicit namespace write
 * may replace an otherwise unique public import (fixes #1009, #1010).
 */
function pythonRuntimeBindings(root, ordered = false) {
    const { pythonScopeBindings, pythonSourceName } = require('./python-binding-identity');
    const names = new Map();
    const add = (name, entry) => {
        if (!names.has(name)) names.set(name, []);
        names.get(name).push(entry);
    };
    for (const [spelling, sites] of pythonScopeBindings(root)) {
        const name = pythonSourceName(spelling);
        for (const { node, kind } of sites) {
            const item = node.parent;
            if (spelling !== name || kind === 'binding') {
                add(name, { kind: 'binding', normalized: spelling !== name });
            } else if (kind === 'def') {
                if (item.type !== 'function_definition') add(name, { kind: 'binding' });
                else add(name, { kind: 'def', node: item, start: item.startIndex, topLevel: item.parent?.type === 'module' });
            } else {
                const statement = item.parent;
                const from = statement?.childForFieldName('module_name');
                const original = item.childForFieldName('name') || item;
                const module = from ? from.text : original.text;
                add(name, {
                    kind: 'external', start: statement?.startIndex, topLevel: statement?.parent?.type === 'module',
                    ...(from && { module, imported: original.text }),
                    ...(!from && (item.type === 'aliased_import' || !module.includes('.')) && { namespace: module }),
                });
            }
        }
    }
    // At EOF the Python grammar can read a match on a list as a
    // subscript annotation, even without an ERROR node. Its captures
    // are unknown, so no module import can safely cross that scope.
    for (const constraint of root.descendantsOfType('constrained_type')) {
        const statement = constraint.parent?.parent;
        if (statement?.type === 'assignment' && statement.childForFieldName('left')
            ?.childForFieldName('value')?.text === 'match') add('<dynamic>', { kind: 'binding' });
    }
    if (root.type !== 'module') {
        for (const declaration of root.descendantsOfType(['global_statement', 'nonlocal_statement'])) {
            let scope = declaration.parent;
            while (scope && !['function_definition', 'class_definition'].includes(scope.type)) scope = scope.parent;
            if (scope?.startIndex !== root.startIndex) continue;
            for (const part of declaration.namedChildren) {
                if (part.type === 'identifier') add(pythonSourceName(part.text), { kind: 'binding' });
            }
        }
        return names;
    }
    // Index alias uses at most once, even when a generated module takes
    // many local references to its own namespace (#1016).
    let identifiers;
    const aliasUses = target => {
        if (!identifiers) {
            identifiers = new Map();
            for (const site of root.descendantsOfType('identifier')) {
                const name = pythonSourceName(site.text);
                if (!identifiers.has(name)) identifiers.set(name, []);
                identifiers.get(name).push(site);
            }
        }
        return identifiers.get(pythonSourceName(target.text));
    };
    for (const token of root.descendantsOfType(['wildcard_import', 'global_statement', 'call'])) {
        if (token.type === 'global_statement') {
            let scope = token.parent;
            while (scope && !['module', 'function_definition', 'class_definition'].includes(scope.type)) scope = scope.parent;
            if (scope?.type !== 'module') {
                for (const part of token.namedChildren) {
                    if (part.type !== 'identifier') continue;
                    if (scope?.type === 'function_definition' && !pythonScopeBindings(scope).has(part.text)) continue;
                    add(pythonSourceName(part.text), { kind: 'binding', namespaceWrite: true });
                }
            }
            continue;
        }
        if (token.type === 'wildcard_import') {
            const statement = token.parent;
            add('*', { kind: 'external', module: statement.childForFieldName('module_name')?.text,
                topLevel: statement.parent?.type === 'module', start: statement.startIndex });
            continue;
        }
        const callee = token.childForFieldName('function');
        if (callee?.type !== 'identifier') continue;
        const name = pythonSourceName(callee.text);
        // A live namespace can escape through a variable, even to nested
        // code. Without a closed key set the affected spelling is unknown.
        if (!['exec', 'globals', 'vars', 'locals'].includes(name)) continue;
        if (name === 'vars' && token.childForFieldName('arguments')?.namedChildCount) continue;
        if (name !== 'exec' && namespaceReadOnly(token, names, aliasUses)) continue;
        if (name === 'locals' || name === 'vars') {
            let scope = token.parent;
            while (scope && !['module', 'function_definition', 'class_definition', 'lambda'].includes(scope.type)) {
                scope = scope.parent;
            }
            if (scope?.type !== 'module') continue;
        }
        // In the API view, a direct literal assignment replaces just
        // one key. An escaping dictionary still invalidates every key.
        const sub = token.parent;
        if (ordered && name !== 'exec' && sub.type === 'subscript' && sub.parent?.type === 'assignment' &&
            require('../languages/utils').sameNode(sub.parent.childForFieldName('left'), sub)) {
            const key = require('./runtime-entrypoints').pythonStringLiteral(sub.childForFieldName('subscript'));
            if (key) {
                add(key, { kind: 'binding', namespaceWrite: true });
                continue;
            }
        }
        add('<dynamic>', { kind: 'binding' });
    }
    return names;
}

// Reading namespace keys or getting a value is not a write. In the
// alias form require every reference to be a direct subscript read.
function namespaceReadOnly(token, names, aliasUses) {
    const { sameNode } = require('../languages/utils');
    const parent = token.parent;
    // Only the operation is read-only. Passing on the bound method
    // exposes the original dictionary through method.__self__.
    if (parent?.type === 'attribute' && parent.parent?.type === 'call' &&
        sameNode(parent.parent.childForFieldName('function'), parent) &&
        ['get', 'keys', '__contains__'].includes(parent.childForFieldName('attribute')?.text)) return true;
    if (parent?.type === 'argument_list') {
        const owner = parent.parent?.childForFieldName('function');
        return owner?.type === 'identifier' && ['list', 'set', 'tuple', 'sorted'].includes(owner.text) &&
            !names.has(owner.text) && require('../languages/lexical-scope').referenceScopeNode(owner, owner.text)?.type === 'module';
    }
    const target = parent?.type === 'assignment' && parent.childForFieldName('left');
    if (target?.type !== 'identifier' || parent.parent?.parent?.type !== 'module') return false;
    return aliasUses(target).every(site => {
        if (sameNode(site, target)) return true;
        const sub = site.parent;
        if (sub?.type !== 'subscript' || !sameNode(sub.childForFieldName('value'), site)) return false;
        // A call argument reads the stored value. Assignment, deletion,
        // iteration targets and destructuring may mutate this slot.
        return sub.parent?.type === 'argument_list';
    });
}

// sys.modules[__name__] is another handle to the current namespace.
// Record known writes by module and key. An escaping module object
// can invalidate every member. Keep no nodes beyond this operation.
function pythonTableWrites(tree, visit = null) {
    const { sameNode } = require('../languages/utils');
    const { pythonResolvedOrigins, pythonIdentity, pythonWriteTargets, pythonSourceName,
        pythonPossibleValues } = require('./python-binding-identity');
    const { pythonStringLiteral } = require('./runtime-entrypoints');
    const memo = new Map(), writes = [];
    const indirect = new Set(['__dict__', '__setattr__', '__delattr__']);
    const ownName = node => node?.type === 'identifier' && pythonSourceName(node.text) === '__name__';
    const registryKey = key => {
        while (key?.type === 'parenthesized_expression') key = key.firstNamedChild;
        if (!key) return null;
        const self = ownName(key) || pythonPossibleValues(key, memo)?.some(ownName);
        const module = self ? null : pythonStringLiteral(key);
        return self || module ? { self, module } : null;
    };
    const replace = (call, key) => {
        if (key && !visit?.(call, { ...key, replace: true })) writes.push({ ...key, member: null });
    };
    let targets;
    for (const token of tree.rootNode.descendantsOfType(['subscript', 'call'])) {
        const call = token.type === 'call';
        const fn = token.childForFieldName(call ? 'function' : 'value');
        const method = call && fn?.childForFieldName('attribute')?.text;
        if (call && !['get', 'update', '__setitem__'].includes(method)) continue;
        if (!pythonResolvedOrigins(fn, memo).includes(call ? 'sys.modules.' + method : 'sys.modules')) continue;
        const args = call && token.childForFieldName('arguments')?.namedChildren.filter(n => n.type !== 'comment');
        if (call && !args?.length) continue;
        // A registry update replaces only the named module slots. A keyword
        // is the key itself, regardless of any variable with that spelling.
        if (method === '__setitem__') {
            if (args.length === 2) replace(token, registryKey(args[0]));
            continue;
        }
        if (method === 'update') {
            for (const arg of args) {
                if (arg.type === 'keyword_argument') {
                    const keyword = arg.childForFieldName('name');
                    if (keyword) replace(token, { module: pythonSourceName(keyword.text) });
                } else if (arg.type === 'dictionary') {
                    for (const pair of arg.namedChildren) {
                        if (pair.type === 'pair') replace(token, registryKey(pair.childForFieldName('key')));
                    }
                }
            }
            continue;
        }
        const key = registryKey(call ? args[0] : token.childForFieldName('subscript'));
        // An arbitrary registry lookup (e.g. metadata requested from
        // another module) alone does not identify this API or its provider.
        if (!key) continue;
        const { self, module } = key;
        let site = token;
        while (site.parent?.type === 'parenthesized_expression') site = site.parent;
        // Eviction lets the next import load the same source again. It
        // neither installs a replacement module nor mutates an existing
        // reference. Stop at any member or subscript of the module so that
        // deleting an attribute or a dictionary entry remains a write.
        if (!call) {
            let target = site;
            while (['parenthesized_expression', 'expression_list', 'tuple', 'list'].includes(target.parent?.type)) {
                target = target.parent;
            }
            if (target.parent?.type === 'delete_statement') continue;
        }
        // The namespace collector can classify the exact attribute or
        // dictionary operation itself. Other readers treat escapes as writes.
        if (visit?.(site, { self, module })) continue;
        const parent = site.parent;
        let member = null;
        if (parent?.type === 'attribute' && sameNode(parent.childForFieldName('object'), site)) {
            const name = pythonSourceName(parent.childForFieldName('attribute').text);
            if (!indirect.has(name)) {
                targets ||= new Set(pythonWriteTargets(tree).writes.map(node => node.endIndex));
                if (!targets.has(parent.endIndex)) continue;
                member = name;
            }
        } else if (parent?.type === 'argument_list') {
            const [owner, attr] = parent.namedChildren.filter(n => n.type !== 'comment');
            if (sameNode(site, owner)) {
                const operation = pythonIdentity(parent.parent.childForFieldName('function'), memo);
                const name = pythonStringLiteral(attr);
                if (operation === 'builtins.hasattr' || operation === 'builtins.getattr' && name && !indirect.has(name)) continue;
                if (operation === 'builtins.setattr' || operation === 'builtins.delattr') member = name;
            }
        }
        writes.push({ self, module, member });
    }
    return writes;
}

function tableWritten(summary, writer, target, name, reader) {
    return summary?.tableWrites?.some(site => (site.member === null || site.member === name) &&
        (site.self ? writer.path === target.path :
            (writer.moduleResolved?.[site.module] || reader?.moduleResolved?.[site.module]) === target.relativePath));
}

// A spelling such as @other.overload is not proof of a typing stub.
// Resolve each signature on the borrowed tree, then keep just its origin
// and count. Recheck project-local typing modules against the current graph.
function overloadOrigins(sites, identities) {
    const { pythonIdentity } = require('./python-binding-identity');
    const origins = [];
    for (const site of sites.slice(0, -1)) {
        const statement = site.node.parent;
        if (statement.type !== 'decorated_definition' || statement.parent.type !== 'module') return null;
        const decorators = statement.namedChildren.filter(child => child.type === 'decorator');
        if (decorators.length !== 1) return null;
        const origin = pythonIdentity(decorators[0].namedChild(0), identities);
        if (origin !== 'typing.overload' && origin !== 'typing_extensions.overload') return null;
        origins.push(origin.split('.')[0]);
    }
    return origins;
}

// The public spelling in __all__ is independent of the binding supplying
// it. Check the same scope as audit-async, retaining only names across
// operations, never nodes of the borrowed tree.
const stableImports = new WeakMap(), apiImports = new WeakMap();
function moduleSummary(index, entry, ordered) {
    if (entry.parseRecovery) return null;
    const summaries = ordered ? apiImports : stableImports;
    let summary = summaries.get(entry);
    if (!summary || summary.hash !== entry.hash) {
        const { getParser, safeParse } = require('../languages');
        let owned;
        try {
            const source = index._readFile(entry.path);
            const tree = index._getParsedTree(entry.path, source, entry.language) ||
                (owned = safeParse(getParser(entry.language), source));
            if (!tree) return null;
            const bindings = pythonRuntimeBindings(tree.rootNode, ordered);
            const imports = new Set(), unresolved = new Set(), repeated = new Set();
            // A later explicit top-level import replaces any earlier wildcard
            // binding of its local name. A subsequent star may replace it again.
            const wildcards = bindings.get('*') || [];
            const dynamic = bindings.has('<dynamic>');
            const functions = new Map(), identities = new Map();
            const signatures = new Set(entry.symbols.filter(d => d.isSignature).map(d => d.startLine));
            if (!dynamic) {
                for (const [local, sites] of bindings) {
                    const [site] = sites;
                    if (sites.length > 1) repeated.add(local);
                    if (sites.some(s => s.normalized || s.namespaceWrite)) unresolved.add(local);
                    if (sites.length === 1 && site.kind === 'external' && site.topLevel &&
                        wildcards.every(star => star.start < site.start)) imports.add(local);
                    if (ordered || !sites.every(s => s.kind === 'def')) continue;
                    const last = sites.at(-1);
                    const body = last.node.parent.type === 'decorated_definition' ? last.node.parent : last.node;
                    if (wildcards.length && (body.parent.type !== 'module' ||
                        wildcards.some(star => star.start >= body.startIndex))) continue;
                    if (signatures.has(body.startPosition.row + 1)) continue;
                    if (sites.length === 1) functions.set(local, { count: 1 });
                    else if (last.topLevel) {
                        if (!sites.slice(0, -1).every(s => signatures.has(s.node.parent.startPosition.row + 1))) continue;
                        const origins = overloadOrigins(sites, identities);
                        if (origins) functions.set(local, { count: sites.length, origins });
                    }
                }
            }
            const stars = bindings.get('*')?.map(site => site.module);
            // Cheap absence check only. The AST supplies every identity.
            let tableWrites;
            if (ordered) {
                const inspect = entry.importBindings?.some(binding => binding.module === 'sys') &&
                    source.normalize('NFKC').includes('modules');
                tableWrites = inspect ? pythonTableWrites(tree) : null;
            }
            summary = { hash: entry.hash, imports, functions, unresolved, dynamic, repeated, stars, tableWrites };
            summaries.set(entry, summary);
        } catch { return null; }
        finally { owned?.delete?.(); }
    }
    return summary;
}

// Inspect one scope per file, including pattern captures, normalized
// spellings and namespace writes absent from the declaration list (#1038).
function pythonFunctionOwner(index, entry, name, declarations) {
    const owner = moduleSummary(index, entry, false)?.functions.get(name);
    if (!owner || owner.count !== declarations.length) return false;
    return !owner.origins?.some(module => entry.moduleResolved?.[module]);
}

function pythonStableImport(index, entry, name, { ordered = false, reader, wildcardNames } = {}) {
    const summary = moduleSummary(index, entry, ordered);
    if (!summary) return false;
    // API has already resolved declaration order and TYPE_CHECKING
    // alternatives. Hidden namespace writes can still invalidate its source.
    if (ordered ? summary.dynamic || summary.unresolved.has(name) : !summary.imports.has(name)) return false;
    if (ordered && tableWritten(summary, entry, entry, name, reader)) return false;
    // Only the public alias has been ordered. Its provider must have a
    // single binding with no conflicting wildcard or module-table write.
    if (reader && (summary.repeated.has(name) ||
        summary.stars?.some(spec => wildcardNames(spec, entry)?.has(name) !== false) ||
        tableWritten(apiImports.get(reader), reader, entry, name))) return false;
    // A module may import itself and write through that alias. Writes
    // elsewhere require reader-specific evidence at the consumer.
    const selfWrite = entry.pythonNamespaceSites?.some(site => site.write &&
        (site.self || site.modules.some(spec => entry.moduleResolved?.[spec] === entry.relativePath)));
    return !selfWrite || !require('./loaded-modules').pythonModuleMemberWritten(
        index, entry.relativePath, name, entry.path);
}

function moduleFile(index, entry, name) {
    const rel = entry.moduleResolved?.[name];
    return rel ? path.isAbsolute(rel) ? rel : path.join(index.root, rel) : null;
}

function pythonModulePath(index, file, receiver, memo = new Map(), seen = new Set()) {
    memo ||= new Map();
    const key = `py-module\0${file}\0${receiver}`;
    if (memo.has(key)) return memo.get(key);
    if (seen.has(key) || seen.size >= 16) return { files: [], unknown: true };
    const next = new Set(seen).add(key);
    const entry = index.files.get(file);
    if (!entry) return { files: [], unknown: true };
    const [head, ...tail] = receiver.split('.');
    const named = (entry.importBindings || []).filter(b => (b.alias || b.name) === head);
    const bindings = named.filter(b =>
        !(entry.symbols || []).some(s => s.startLine <= b.line && s.endLine >= b.line));
    if (bindings.length === 0) return named.length ? { files: [], unknown: true } : null;
    const files = new Set();
    let unknown = (entry.moduleAssignedNames || []).includes(head) ||
        (entry.symbols || []).some(s => s.name === head && !s.className &&
            s.lexicalScopeStartLine == null);
    let bound = false;
    let external = false;
    for (const b of bindings) {
        const module = String(b.module || '');
        if (b.kind !== 'import') {
            const parent = moduleFile(index, entry, module);
            const parentEntry = index.files.get(parent);
            if ((parentEntry?.moduleAssignedNames || []).includes(b.name) ||
                (parentEntry?.symbols || []).some(s => s.name === b.name && !s.className &&
                    s.lexicalScopeStartLine == null)) {
                // A from-import reads the package's attribute before
                // loading a same-named child module.
                bound = true;
                unknown = true;
                continue;
            }
        }
        const spec = b.kind === 'import' ? module
            : module.endsWith('.') ? module + b.name : `${module}.${b.name}`;
        const start = moduleFile(index, entry, spec);
        if (start) {
            bound = true;
            files.add(start);
        } else if (b.kind === 'import') {
            bound = true;
            const { bindingIsExternal } = require('./type-denotation');
            if (bindingIsExternal(index, entry, file, b) !== true) unknown = true;
            else external = true;
        } else {
            // A package can re-export a module imported under another
            // name. Chase that binding, never a same-spelled disk path.
            const parent = moduleFile(index, entry, module);
            const imported = parent && pythonModulePath(index, parent, b.name, memo, next);
            if (imported) {
                bound = true;
                unknown ||= imported.unknown;
                external ||= imported.files.length === 0 && !imported.unknown;
                for (const target of imported.files) files.add(target);
            } else if (bindings.length > 1) unknown = true;
        }
    }
    if (!bound) return null;
    unknown ||= external && files.size > 0;
    let current = [...files];
    for (const part of tail) {
        const children = new Set();
        let externalChild = false;
        for (const parent of current) {
            const imported = pythonModulePath(index, parent, part, memo, next);
            if (imported) {
                unknown ||= imported.unknown;
                externalChild ||= imported.files.length === 0 && !imported.unknown;
                for (const target of imported.files) children.add(target);
                continue;
            }
            const parentEntry = index.files.get(parent);
            const rebound = (parentEntry?.moduleAssignedNames || []).includes(part) ||
                (parentEntry?.symbols || []).some(s => s.name === part) ||
                (parentEntry?.importBindings || []).some(b => (b.alias || b.name) === part);
            // `import pkg.sub` loads sub onto the package object. Its
            // indexed child is usable unless the package binds that
            // attribute to a different (or unknown) value.
            const child = path.basename(parent) === '__init__.py' && !rebound
                ? [path.join(path.dirname(parent), part + '.py'),
                    path.join(path.dirname(parent), part, '__init__.py')]
                    .find(candidate => index.files.has(candidate)) : null;
            if (child) children.add(child);
            else unknown = true;
        }
        unknown ||= externalChild && children.size > 0;
        current = [...children];
    }
    const result = { files: current, unknown };
    memo.set(key, result);
    return result;
}

/** Whether a module root is read from global scope at its written origin.
 * An annotation's origin is its annotation node, not a later call in the
 * function body; a class's bases are evaluated outside its own body. */
function pythonModuleScope(index, file, receiver, site, memo = new Map()) {
    if (!site) return true;
    memo ||= new Map();
    const head = receiver.split('.')[0];
    const key = `py-module-scope\0${file}\0${head}\0${site.start ?? ''}\0${site.end ?? ''}\0${site.startLine ?? ''}`;
    if (memo.has(key)) return memo.get(key);
    let ownedTree;
    let result = false;
    try {
        const content = index._readFile(file);
        const { getParser, safeParse } = require('../languages');
        const tree = index._getParsedTree(file, content, 'python') ||
            (ownedTree = safeParse(getParser('python'), content));
        let node;
        if (Number.isInteger(site.start) && Number.isInteger(site.end)) {
            node = tree?.rootNode.descendantForIndex(site.start, Math.max(site.start, site.end - 1));
        } else if (site.startLine != null && site.endLine != null) {
            const stack = tree ? [tree.rootNode] : [];
            while (stack.length) {
                const current = stack.pop();
                if (current.endPosition.row + 1 < site.startLine ||
                    current.startPosition.row + 1 > site.endLine) continue;
                if (current.type === 'class_definition' &&
                    current.childForFieldName('name')?.text === site.name &&
                    current.endPosition.row + 1 === site.endLine) {
                    node = current.childForFieldName('superclasses');
                    break;
                }
                for (const child of current.namedChildren) stack.push(child);
            }
        }
        // The name token of `module.Name`: the module root is read where
        // the whole attribute is.
        const { sameNode } = require('../languages/utils');
        if (node?.parent?.type === 'attribute' && sameNode(node.parent.childForFieldName('attribute'), node)) {
            node = node.parent;
        }
        if (node) {
            const { referenceScope } = require('../languages/lexical-scope');
            const scopesKey = 'py-module-scopes';
            let trees = memo.get(scopesKey);
            if (!trees) { trees = new WeakMap(); memo.set(scopesKey, trees); }
            let scopes = trees.get(tree);
            if (!scopes) { scopes = new Map(); trees.set(tree, scopes); }
            result = referenceScope(node, 'python', scopes, head) === 'module';
        }
    } finally {
        ownedTree?.delete?.();
    }
    memo.set(key, result);
    return result;
}

/** Definitions a resolved module exposes under this exact type name.
 * Preserve the file-closure witness for unmodeled wildcard exports. A
 * definitive different binding never takes that fallback. */
function pythonModuleTypes(index, file, name, definitions) {
    const { _nameBindingReaches, _importReaches } = require('./callers');
    const verdicts = definitions.map(def => ({ def, verdict: _nameBindingReaches(
        index, file, name, new Set([def.file]), 8, { exactName: true }) }));
    const named = verdicts.filter(row => row.verdict === 'yes').map(row => row.def);
    if (named.length) return named;
    return verdicts.filter(row => row.verdict === 'unknown' &&
        _importReaches(index, file, new Set([row.def.file]))).map(row => row.def);
}

module.exports = { pythonModulePath, pythonModuleScope, pythonModuleTypes, pythonRuntimeBindings, pythonStableImport,
    pythonFunctionOwner, pythonTableWrites };
