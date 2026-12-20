'use strict';

// Python module and lexical binding checks for a rename. These passes
// operate on the original source before any of the suggested edits.
const path = require('path');
const { langTraits, getParser, safeParse } = require('../languages');
const { sameNode } = require('../languages/utils');

function fileTree(index, file, entry) {
    let source;
    try { source = index._readFile(file); } catch { return null; }
    return index._getParsedTree?.(file, source, entry.language) || safeParse(getParser(entry.language), source);
}

// A configured import binds one spelling across alternative providers. Edit
// just its source token. A multiline item may place the local alias on an
// entirely different line and a repeated spelling may be the fallback's
// own import, a use after a semicolon, or an explicit alias (fix #976).
function pythonAlternativeImports(index, name, renameTo, sourceBindsPin, changes) {
    const rows = new Set();
    let conflict;
    for (const [file, entry] of index.files) {
        if (!entry.configurationItems || !langTraits(entry.language)?.assignmentDeclaresLocal) continue;
        const alternatives = new Set();
        for (const binding of entry.importBindings || []) {
            if (binding.kind !== 'from' || binding.name !== name) continue;
            const configured = entry.configurationItems.some(item => item.name === (binding.alias || name) &&
                item.sites.some(site => site.line === binding.line && site.kind === 'import'));
            if (configured) alternatives.add(binding.line);
        }
        if (!alternatives.size) continue;
        const tree = fileTree(index, file, entry);
        const relative = entry.relativePath;
        if (!tree) {
            conflict ||= relative + ':' + [...alternatives][0];
            continue;
        }
        const byLine = new Map();
        for (const stmt of tree.rootNode.descendantsOfType('import_from_statement')) {
            const line = stmt.startPosition.row + 1;
            if (!alternatives.has(line)) continue;
            for (let row = line; row <= stmt.endPosition.row + 1; row++) rows.add(file + ':' + row);
            const source = stmt.childForFieldName('module_name');
            if (!source || !sourceBindsPin(file, line, null, source.text)) continue;
            for (const item of stmt.namedChildren) {
                if (sameNode(item, source)) continue;
                const alias = item.type === 'aliased_import';
                const token = alias ? item.childForFieldName('name') : item;
                if (token?.type !== 'dotted_name' || token.text !== name) continue;
                const row = token.startPosition.row + 1;
                if (!byLine.has(row)) byLine.set(row, []);
                byLine.get(row).push({ column: token.startPosition.column, alias });
            }
        }
        for (const [line, edits] of byLine) {
            if (changes.some(c => c.file === relative && c.line === line)) {
                conflict ||= relative + ':' + line;
                continue;
            }
            const raw = index._getFileLines(file)[line - 1];
            let updated = raw;
            for (const { column, alias } of edits.sort((a, b) => b.column - a.column)) {
                const replacement = alias ? renameTo : renameTo + ' as ' + name;
                updated = updated.slice(0, column) + replacement + updated.slice(column + name.length);
            }
            const change = {
                file: relative, line, expression: raw.trim(), newExpression: updated.trim(),
                suggestion: 'Update import: ' + updated.trim(), isImport: true, editKind: 'import',
            };
            Object.defineProperty(change, 'keepsLocalName', { value: true });
            changes.push(change);
        }
    }
    return { rows, conflict };
}

// A renamed import can change the binding observed by every consumer
// downstream. Check it even when the importing file has no other edit.
// Consecutive unconditional imports at the start of a module leave the last
// provider in place. A later write, a deferred read or a branch cannot get
// that guarantee from source order alone (fix #992).
function competingPythonImport(index, file, tree, name, edits) {
    const { pythonScopeBindings, pythonSourceName } = require('./python-binding-identity');
    const { pythonNameEscapes } = require('./loaded-modules');
    // Two statements can share a physical row, even when their aliases
    // differ. A whole-line token edit must not cross provider boundaries.
    for (const edit of edits) {
        if (edit._edit.columns.length < 2) continue;
        let provider;
        for (const column of edit._edit.columns) {
            let item = tree.rootNode.descendantForPosition({ row: edit.line - 1, column });
            while (item && ['identifier', 'dotted_name', 'aliased_import'].includes(item.type)) item = item.parent;
            if (item?.type !== 'import_from_statement') continue;
            const source = item.childForFieldName('module_name')?.text;
            if (provider && source !== provider) return edit;
            provider = source;
        }
    }
    const table = pythonScopeBindings(tree.rootNode);
    const bindings = table.get(name) || [];
    const collision = [...table.keys()].some(key => key !== name && pythonSourceName(key) === pythonSourceName(name));
    const stars = tree.rootNode.descendantsOfType('wildcard_import');
    const escaped = pythonNameEscapes(tree, name) && tree.rootNode.descendantsOfType('global_statement')
        .some(stmt => stmt.namedChildren.some(node => pythonSourceName(node.text) === pythonSourceName(name) &&
            pythonScopeBindings(stmt).has(node.text)));
    if (!escaped && !collision && !stars.length && bindings.length <= 1) return null;
    const statements = [];
    for (const binding of bindings) {
        if (binding.kind !== 'import') continue;
        const part = binding.node.parent;
        if (part.type !== 'aliased_import' && part.type !== 'dotted_name') continue;
        const token = part.type === 'aliased_import' ? part.childForFieldName('name') : part;
        const statement = part.parent;
        if (!token || !statement) continue;
        const change = edits.find(c => c.line === token.startPosition.row + 1 &&
            c._edit?.columns?.includes(token.startPosition.column));
        statements.push({ statement, change, token });
    }
    const selected = statements.filter(s => s.change && s.token.text === name);
    if (!selected.length) return null;
    const first = selected[0].change;
    if (escaped || collision) return first;
    // A competing local definition can deliberately retain its name via
    // "from api import new as old". No edit may then follow that alias.
    if (first.keepsLocalName && edits.length === 1 && first._edit.columns.length === 1 &&
        !index.exportGraph.get(file)?.size) return null;
    if (statements.length !== bindings.length) return first;
    const last = statements.at(-1);
    if (!last.change || last.token.text !== name || last.statement.parent.type !== 'module') return first;
    if (stars.some(star => star.startIndex > last.statement.startIndex)) return first;
    const module = last.statement.childForFieldName('module_name')?.text;
    if (!module || selected.some(s => s.statement.childForFieldName('module_name')?.text !== module)) return first;
    for (const stmt of tree.rootNode.namedChildren) {
        if (sameNode(stmt, last.statement)) break;
        if (!['import_statement', 'import_from_statement', 'comment', 'future_import_statement'].includes(stmt.type)) return first;
    }
    return null;
}

// A capture binds throughout its enclosing function, including deferred
// reads in nested functions. A dotted value pattern instead names a member.
// Neither is a bare read authorized by the file's import (fix #979).
function patternRisk(tree, name, edits) {
    const { referenceScopeNode } = require('../languages/lexical-scope');
    const { pythonScopeBindings } = require('./python-binding-identity');
    const memo = new Map();
    const ambiguous = new Set();
    // In the sequence form "match [value]: / case [capture]: pass"
    // tree-sitter can read the entire pair as a subscript annotation
    // without an ERROR node. Require both soft keywords in that exact
    // multiline syntax before distrusting its apparent type parameters.
    for (const assignment of tree.rootNode.descendantsOfType('assignment')) {
        const lhs = assignment.childForFieldName('left');
        if (lhs?.type !== 'subscript' || lhs.childForFieldName('value')?.text !== 'match') continue;
        const type = assignment.childForFieldName('type')?.namedChild(0);
        const first = type?.namedChild(0)?.namedChild(0);
        if (type?.type !== 'constrained_type' || first?.type !== 'generic_type' ||
            first.namedChild(0)?.text !== 'case' || first.startPosition.row <= lhs.endPosition.row) continue;
        for (const token of first.namedChild(1)?.descendantsOfType('identifier') || []) {
            if (token.parent?.type !== 'attribute') ambiguous.add(token.text);
        }
    }
    function inPattern(node) {
        for (let cursor = node; cursor; cursor = cursor.parent) {
            if (cursor.type === 'case_pattern') return true;
            if (['block', 'module', 'function_definition'].includes(cursor.type)) break;
        }
        return false;
    }
    for (const edit of edits) {
        for (const column of edit._edit.columns) {
            const node = tree.rootNode.descendantForPosition({ row: edit.line - 1, column });
            if (node?.type !== 'identifier' || node.text !== name) continue;
            if (node.parent?.type === 'attribute' && sameNode(node.parent.childForFieldName('attribute'), node)) {
                if (ambiguous.has(node.parent.childForFieldName('object')?.text)) return edit;
                continue;
            }
            if (node.parent?.type === 'dotted_name') {
                if (inPattern(node)) return edit;
                continue;
            }
            if (ambiguous.has(name)) return edit;
            const scope = referenceScopeNode(node, name, memo);
            if (scope && pythonScopeBindings(scope).get(name)?.some(site => inPattern(site.node))) return edit;
        }
    }
    return null;
}

// A file-wide import match cannot authorize rewriting a different module's
// attribute (fix #967). Check the binding visible at each edited occurrence,
// including bare method values. Several imports of one local name are safe
// only if the possible origins at this occurrence all name our provider.
function pythonReceiverRenameRisk(index, def, changes) {
    const { referenceScopeNode } = require('../languages/lexical-scope');
    const { pythonScopeBindings, pythonResolvedOrigins, pythonSourceName } = require('./python-binding-identity');
    const { pythonNameEscapes } = require('./loaded-modules');
    const grouped = new Map();
    for (const change of changes) {
        if (!change.newExpression || !change._edit?.columns?.length) continue;
        if (!grouped.has(change.file)) grouped.set(change.file, []);
        grouped.get(change.file).push(change);
    }
    for (const [file, edits] of grouped) {
        const abs = path.resolve(index.root, file);
        const entry = index.files.get(abs);
        if (!langTraits(entry?.language)?.assignmentDeclaresLocal) continue;
        const modules = Object.keys(entry.moduleResolved || {}).filter(spec => entry.moduleResolved[spec] === def.relativePath);
        const names = new Map();
        for (const binding of entry.importBindings || []) {
            if (!binding.module) continue;
            const spec = binding.kind === 'import' ? binding.module :
                binding.module + (binding.module.endsWith('.') ? '' : '.') + binding.name;
            for (const provider of modules) {
                if (spec !== provider && !provider.startsWith(spec + '.')) continue;
                const name = pythonSourceName((binding.alias || binding.name) + provider.slice(spec.length));
                if (!names.has(name)) names.set(name, new Set());
                // A relative 'from . import child' has one more separator in
                // the source identity than in the resolved module key.
                names.get(name).add(pythonSourceName(binding.kind === 'import'
                    ? spec : binding.module + '.' + binding.name));
            }
        }
        const checkImport = edits.some(c => c.editKind === 'import') && entry.importBindings?.some(b =>
            b.kind === 'from' && b.name === def.name);
        let pattern;
        try {
            const code = index._readFile(abs);
            pattern = code.includes('match') && code.includes('case');
        } catch { return edits[0]; }
        if (!names.size && !checkImport && !pattern) continue;
        const tree = fileTree(index, abs, entry);
        if (!tree) return edits[0];
        if (pattern) {
            const risk = patternRisk(tree, def.name, edits);
            if (risk) return risk;
        }
        if (checkImport) {
            const risk = competingPythonImport(index, abs, tree, def.name, edits);
            if (risk) return risk;
        }
        if (!names.size) continue;
        const memo = new Map();
        for (const change of edits) {
            for (const column of change._edit.columns) {
                const token = tree.rootNode.descendantForPosition({ row: change.line - 1, column });
                if (token?.parent?.type !== 'attribute' ||
                    !sameNode(token.parent.childForFieldName('attribute'), token)) continue;
                let root = token.parent.childForFieldName('object');
                let tail = '';
                while (root?.type === 'parenthesized_expression' || root?.type === 'attribute') {
                    if (root.type === 'attribute') {
                        tail = '.' + root.childForFieldName('attribute')?.text + tail;
                        root = root.childForFieldName('object');
                    } else root = root.namedChild(0);
                }
                if (root?.type !== 'identifier') continue;
                const expected = names.get(pythonSourceName(root.text + tail));
                if (!expected) continue;
                const scope = referenceScopeNode(root, root.text, memo);
                if (!scope || !['module', 'function_definition'].includes(scope.type) ||
                    pythonNameEscapes(tree, root.text) ||
                    (scope.type === 'module' && entry.importNames?.includes('*'))) return change;
                const sites = pythonScopeBindings(scope).get(root.text);
                if (!sites?.length || sites.some(site => site.kind !== 'import')) return change;
                const origins = pythonResolvedOrigins(root, memo);
                if (origins.length !== 1 || !expected.has(origins[0])) return change;
            }
        }
    }
    return null;
}

// A module can pass through several imports before a consumer reads its
// attribute (fix #977). Resolve only paths actually observed on a receiver.
// These origins include alternatives: they may withdraw an edit, never
// grant one. Keep the operation cache free of syntax nodes.
function moduleOriginReader() {
    const { pythonScopeBindings, pythonResolvedOrigins, pythonImportedIdentity } = require('./python-binding-identity');
    const { referenceScopeNode } = require('../languages/lexical-scope');
    // The generic identity joins module and member with a dot. With
    // "from . import child" the module specifier already ends in one.
    function importOrigin(node) {
        const origin = pythonImportedIdentity(node);
        const source = node.parent?.parent?.childForFieldName('module_name');
        return source?.text.endsWith('.') ? origin?.slice(1) : origin;
    }
    // Most spelling collisions are ordinary instance calls. Only an
    // import or an alias of an imported module can supply this receiver.
    // Avoid the full Python origin walk for lexical imports and parameters.
    function origins(node, memo) {
        let root = node, tail = '';
        while (root?.type === 'attribute' || root?.type === 'parenthesized_expression') {
            if (root.type === 'attribute') {
                tail = '.' + root.childForFieldName('attribute')?.text + tail;
                root = root.childForFieldName('object');
            } else root = root.namedChild(0);
        }
        if (root?.type !== 'identifier') return [];
        const scope = referenceScopeNode(root, root.text, memo);
        if (!scope) return pythonResolvedOrigins(node, memo);
        const sites = pythonScopeBindings(scope).get(root.text) || [];
        if (sites.length && sites.every(site => site.kind === 'import')) {
            return sites.map(site => importOrigin(site.node)).filter(Boolean).map(spec => spec + tail);
        }
        if (sites.length && sites.every(site => ['parameters', 'typed_parameter'].includes(site.node.parent?.type))) return [];
        return pythonResolvedOrigins(node, memo);
    }
    return { origins, importOrigin };
}

function moduleReceiverChecker(index, providers) {
    const { pythonScopeBindings, pythonResolvedOrigins } = require('./python-binding-identity');
    const { origins, importOrigin } = moduleOriginReader();
    const forwarded = new Map();
    function memberOrigins(file, name) {
        const key = file + '\0' + name;
        if (forwarded.has(key)) return forwarded.get(key);
        const entry = index.files.get(file);
        const tree = entry && fileTree(index, file, entry);
        const origins = new Set();
        if (tree) {
            const memo = new Map();
            for (const { kind, node } of pythonScopeBindings(tree.rootNode).get(name) || []) {
                if (kind === 'import') {
                    const origin = importOrigin(node);
                    if (origin) origins.add(origin);
                    continue;
                }
                const value = node.parent?.type === 'assignment'
                    ? node.parent.childForFieldName('right') : null;
                if (!value) continue;
                for (const origin of pythonResolvedOrigins(value, memo)) origins.add(origin);
            }
        }
        forwarded.set(key, origins);
        return origins;
    }
    function reaches(file, origin, seen) {
        const key = file + '\0' + origin;
        if (seen.has(key) || seen.size >= 64) return false;
        seen.add(key);
        const resolved = index.files.get(file)?.moduleResolved;
        if (!resolved) return false;
        // Prefer a concrete submodule to interpreting its name as an
        // attribute. Otherwise follow the binding exported by the package.
        let spec = origin;
        while (spec) {
            const relative = resolved[spec];
            if (typeof relative === 'string') {
                const owner = path.resolve(index.root, relative);
                if (spec === origin) return providers.has(owner);
                const rest = origin.slice(spec.length + 1);
                const [name] = rest.split('.');
                for (const next of memberOrigins(owner, name)) {
                    if (reaches(owner, next + rest.slice(name.length), seen)) return true;
                }
                return false;
            }
            const dot = spec.lastIndexOf('.');
            if (dot <= 0) break;
            spec = spec.slice(0, dot);
        }
        return false;
    }
    return { origins, reaches };
}

// A module can expose a function through a runtime member name even in a
// sibling with no occurrence of that spelling (fix #978). Reconcile the
// indexed builtin and patch sites with the current provider graph. Only
// a matching site needs a lookup of the receiver's lexical binding.
function pythonRuntimeMemberRisk(index, def, providers, checker) {
    const { reflectionPatternReferences, globMatches } = require('./reflection');
    const { pythonSourceName } = require('./python-binding-identity');
    const { pythonModuleFiles } = require('./runtime-entrypoints');
    const name = pythonSourceName(def.name);
    const matches = site => site.dynamic || site.name === name ||
        site.patterns?.some(pattern => globMatches(pattern, name));
    for (const { site, relativePath } of reflectionPatternReferences(index, def)) {
        if (site.open || !matches(site)) continue;
        const target = site.kind === 'runtime-target' && site.runtimeTarget;
        if ((site.kind === 'runtime-member' && site.owner) || (target && target.endsWith('.' + name) &&
            pythonModuleFiles(index, target.slice(0, -name.length - 1)).some(file => providers.has(file)))) {
            return { file: relativePath, line: site.line };
        }
    }
    for (const [file, entry] of index.files) {
        if (!entry.pythonNamespaceSites) continue;
        for (const site of entry.pythonNamespaceSites) {
            if (matches(site) && site.modules.some(module => checker.reaches(file, module, new Set()))) {
                return { file: entry.relativePath, line: site.line };
            }
        }
    }
    return null;
}

// Sparse source-only inventory (fix #997). The parser has both the tree
// and reflection facts here. Retain possible imported module names, never
// nodes or resolved files: a provider can change without another parse.
function pythonNamespaceSites(tree, source, reflectionSites, imports) {
    const rows = new Map();
    for (const site of reflectionSites || []) {
        if (!['getattr', 'setattr', 'delattr', 'hasattr'].includes(site.kind)) continue;
        // An open read (getattr(mod, x) for x in dir(mod)) names nothing
        // specific. An open write can install the old binding.
        if (!site.name && !site.patterns && !['setattr', 'delattr'].includes(site.kind)) continue;
        if (!rows.has(site.line)) rows.set(site.line, []);
        rows.get(site.line).push(site);
    }
    const special = ['__dict__', '__globals__', '__setattr__', '__delattr__', '__getattribute__'];
    const attributes = special.some(key => source.includes(key));
    const vars = source.includes('vars');
    if (!tree || (!rows.size && !attributes && !vars && !imports?.length)) return [];
    const { classifyNameExpression } = require('./reflection');
    const { pythonResolvedOrigins, pythonWriteTargets, pythonSourceName, pythonPossibleValues, pythonScopeBindings } =
        require('./python-binding-identity');
    const { referenceScopeNode } = require('../languages/lexical-scope');
    const { origins } = moduleOriginReader();
    const memo = new Map();
    const sites = [];
    // sys.modules is a second way to reach an imported module (#1038).
    // Remember the receiver, then classify the operation below just like
    // a normal import. Merely looking up a module never writes its members.
    const registry = new Map();
    if (imports?.some(imp => imp.module === 'sys') && source.normalize('NFKC').includes('modules')) {
        require('./python-modules').pythonTableWrites(tree, (node, { self, module, replace }) => {
            const receiver = self ? { modules: [], self: true } : { modules: [module], registry: true };
            if (replace) add(node, [receiver], { dynamic: true }, true);
            else registry.set(node.id, receiver);
            return true;
        });
    }
    function receivers(owner) {
        if (!owner) return [];
        if (registry.has(owner.id)) return [registry.get(owner.id)];
        const modules = origins(owner, memo);
        const results = modules.length ? [{ modules }] : [];
        if (registry.size && owner.type === 'identifier') {
            for (const value of pythonPossibleValues(owner, memo) || []) {
                if (registry.has(value.id)) results.push(registry.get(value.id));
            }
        }
        return results;
    }
    // An imported function's globals belong to its defining module.
    // Resolve both m.fn.__globals__ and from m import fn as callback.
    function globalsOf(fn) {
        while (fn?.type === 'parenthesized_expression') fn = fn.firstNamedChild;
        if (fn?.type === 'attribute') {
            const name = pythonSourceName(fn.childForFieldName('attribute')?.text);
            return receivers(fn.childForFieldName('object')).map(owner => ({ ...owner, globalsOf: name }));
        }
        if (fn?.type !== 'identifier') return [];
        const results = [];
        for (const origin of origins(fn, memo)) {
            const dot = origin.lastIndexOf('.');
            if (dot < 0) continue;
            const prefix = origin.slice(0, dot + 1);
            const module = prefix === '.'.repeat(prefix.length) ? prefix : origin.slice(0, dot);
            results.push({ modules: [module], globalsOf: origin.slice(dot + 1) });
        }
        const scope = referenceScopeNode(fn, fn.text, memo);
        if (scope && pythonScopeBindings(scope).get(fn.text)?.some(site => site.kind === 'def')) {
            results.push({ modules: [], self: true });
        }
        return results;
    }
    function add(node, owner, key, write = false) {
        if (!key || !owner) return;
        for (const receiver of Array.isArray(owner) ? owner : receivers(owner)) sites.push({
            line: node.startPosition.row + 1, ...receiver, ...(write && { write: true }),
            ...(key.name && { name: key.name }),
            ...(key.patterns && { patterns: key.patterns }),
            ...(key.dynamic && { dynamic: true }),
        });
    }
    const subscripts = new Set();
    const { writes } = pythonWriteTargets(tree);
    // Skip ordinary instance fields. An imported module must reach the
    // receiver through an import, an assignment or a parameter default.
    const candidates = new Set();
    for (const imp of imports || []) {
        for (const name of imp.names || []) candidates.add(pythonSourceName(name));
        for (const rename of imp.renames || []) candidates.add(pythonSourceName(rename.local));
    }
    const attributesWritten = [];
    for (const target of writes) {
        if (target.type === 'subscript') {
            subscripts.add(target.startIndex);
            // Replacing a registry entry changes every later imported key.
            if (registry.has(target.id)) add(target, target, { dynamic: true }, true);
        }
        if (target.type === 'identifier') candidates.add(pythonSourceName(target.text));
        if (target.type === 'attribute') attributesWritten.push(target);
    }
    if (attributesWritten.length) {
        for (const param of tree.rootNode.descendantsOfType(['default_parameter', 'typed_default_parameter'])) {
            candidates.add(pythonSourceName(param.childForFieldName('name')?.text));
        }
        for (const target of attributesWritten) {
            const owner = target.childForFieldName('object');
            if (owner?.type === 'identifier' && !candidates.has(pythonSourceName(owner.text))) continue;
            const key = target.childForFieldName('attribute');
            if (key) add(target, owner, { name: pythonSourceName(key.text) }, true);
        }
    }
    function namespace(node, owner, method) {
        let value = node;
        while (value.parent?.type === 'parenthesized_expression') value = value.parent;
        const parent = value.parent;
        const classify = key => key ? classifyNameExpression(key, { language: 'python' }) : { dynamic: true };
        if (method) {
            const key = parent?.type === 'call' && sameNode(parent.childForFieldName('function'), value)
                ? parent.childForFieldName('arguments')?.namedChildren.find(n => n.type !== 'comment') : null;
            add(node, owner, classify(key), method !== '__getattribute__');
            return;
        }
        if (parent?.type === 'subscript' && sameNode(parent.childForFieldName('value'), value)) {
            add(node, owner, classify(parent.childForFieldName('subscript')), subscripts.has(parent.startIndex));
            return;
        }
        if (parent?.type === 'comparison_operator' || parent?.type === 'expression_statement') return;
        if (parent?.type === 'argument_list') {
            const fn = parent.parent?.childForFieldName('function');
            if (fn?.type === 'identifier' && ['len', 'list', 'set', 'tuple', 'sorted'].includes(fn.text) &&
                !pythonScopeBindings(tree.rootNode).has(fn.text) &&
                referenceScopeNode(fn, fn.text, memo)?.type === 'module') return;
        }
        if (parent?.type === 'attribute') {
            const member = parent.childForFieldName('attribute')?.text;
            if (['keys', 'items', 'values', 'copy', '__contains__', '__iter__', '__len__'].includes(member)) return;
            const call = parent.parent;
            if (call?.type === 'call' && sameNode(call.childForFieldName('function'), parent)) {
                const args = call.childForFieldName('arguments')?.namedChildren.filter(n => n.type !== 'comment') || [];
                if (['get', '__getitem__', '__setitem__', '__delitem__', 'setdefault', 'pop'].includes(member)) {
                    add(node, owner, classify(args[0]), !['get', '__getitem__'].includes(member));
                    return;
                }
                if (member === 'update' && args.every(a => a.type === 'keyword_argument')) {
                    for (const arg of args) add(node, owner, { name: pythonSourceName(arg.childForFieldName('name')?.text) }, true);
                    return;
                }
            }
        }
        // A namespace or bound mutator passed on can receive any key.
        add(node, owner, { dynamic: true }, true);
    }
    if (vars || rows.size) {
        for (const call of tree.rootNode.descendantsOfType('call')) {
            const line = call.startPosition.row + 1;
            const arg = () => call.childForFieldName('arguments')?.namedChildren.find(n => n.type !== 'comment');
            for (const site of rows.get(line) || []) {
                if (site.expression === call.text ||
                    (site.expression.endsWith('...') && call.text.startsWith(site.expression.slice(0, -3)))) {
                    add(call, arg(), site, ['setattr', 'delattr'].includes(site.kind));
                }
            }
            if (!vars) continue;
            const fn = call.childForFieldName('function');
            if (fn?.text === 'vars' && pythonResolvedOrigins(fn, memo).includes('builtins.vars')) {
                namespace(call, arg());
            }
        }
    }
    if (attributes) {
        for (const access of tree.rootNode.descendantsOfType('attribute')) {
            if (!special.includes(access.childForFieldName('attribute')?.text)) continue;
            const key = access.childForFieldName('attribute').text;
            const owner = access.childForFieldName('object');
            if (key === '__globals__') namespace(access, globalsOf(owner));
            else namespace(access, owner, key === '__dict__' ? null : key);
        }
    }
    return sites.sort((a, b) => a.line - b.line);
}

function uneditedPythonReceiver(index, def, usages, changes, providers, stars) {
    if (!providers.size) return null;
    const checker = moduleReceiverChecker(index, providers);
    const runtime = pythonRuntimeMemberRisk(index, def, providers, checker);
    if (runtime) return runtime;
    for (const change of changes) {
        if (change.needsReview && change.editKind === 'reference' && stars.size) {
            const file = path.resolve(index.root, change.file);
            const entry = index.files.get(file);
            if (stars.has(file) || entry?.importBindings?.some(binding => {
                const rel = entry.moduleResolved?.[binding.module];
                return binding.name === def.name && rel && stars.has(path.resolve(index.root, rel));
            })) return change;
        }
    }
    return uneditedAttribute(index, def, usages, changes, (file, object, memo) =>
        checker.origins(object, memo).some(origin => checker.reaches(file, origin, new Set())));
}

function uneditedAttribute(index, def, usages, changes, reaches) {
    const edits = new Map();
    for (const change of changes) {
        if (!change.newExpression || !change._edit) continue;
        edits.set(change.file + ':' + change.line, change._edit.columns);
    }
    // The usages pass already collected UTF-16 columns for every spelling,
    // including the remaining tokens on a line. Avoid another file walk.
    let previousFile, tree, memo;
    for (const usage of usages) {
        const { file, line } = usage;
        const entry = index.files.get(file);
        if (!langTraits(entry?.language)?.assignmentDeclaresLocal || (!def.className && !entry.moduleResolved)) continue;
        const edited = edits.get(entry.relativePath + ':' + line);
        for (const token of usage.sameLine ? [usage, ...usage.sameLine] : [usage]) {
            if (!Number.isInteger(token.column) || edited?.includes(token.column) ||
                (token.usageType !== 'reference' && (def.className || token.usageType !== 'call'))) continue;
            if (previousFile !== file) {
                previousFile = file;
                tree = fileTree(index, file, entry);
                memo = new Map();
            }
            const node = tree?.rootNode.descendantForPosition({ row: line - 1, column: token.column });
            if (node?.parent?.type !== 'attribute' || node.text !== def.name ||
                !sameNode(node.parent.childForFieldName('attribute'), node)) continue;
            const object = node.parent.childForFieldName('object');
            if (reaches(file, object, memo)) {
                return { file: entry.relativePath, line };
            }
        }
    }
    return null;
}

// A bound method can be kept as a default, placed in a container, or
// selected through an imported class alias. Such a read need not produce
// a parser call record (fix #980). Reuse Python's runtime owner lookup at
// the precise token before allowing a definition-only rename.
function pythonMethodRenameRisk(index, def, usages, changes) {
    const { pythonPatchOwner } = require('./python-binding-identity');
    const { knownPythonMemberOwner } = require('./runtime-entrypoints');
    return uneditedAttribute(index, def, usages, changes, (file, object, memo) => {
        const owner = pythonPatchOwner(object, memo);
        return owner && knownPythonMemberOwner(index, file, owner, def);
    });
}

module.exports = { pythonNamespaceSites, pythonMethodRenameRisk, pythonAlternativeImports, pythonReceiverRenameRisk, uneditedPythonReceiver };
