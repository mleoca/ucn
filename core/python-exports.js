'use strict';

const path = require('node:path');
const { langTraits } = require('../languages');
const { sameNode } = require('../languages/utils');
const { universe } = require('./source-universe');
const { parseRevision } = require('./change-kinds');

const field = (node, key) => node?.childForFieldName(key);
const normalize = text => text.normalize('NFKC');
const identifier = text => text.length > 0 && !'0123456789'.includes(text[0]) &&
    [...text].every(c => '_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.includes(c));

// An extra iteration can throw even when every name is defined. The
// module's namespace supplies the new binding. An arbitrary registry,
// callback or destructuring loop has no corresponding guarantee.
const namespaceBuiltins = new Set(['globals', 'locals', 'setattr']);
function namespaceLoop(loop) {
    const only = node => {
        const code = node?.namedChildren.filter(n => n.type !== 'comment');
        return code?.length === 1 ? code[0] : null;
    };
    const string = n => n?.type === 'string' && ['"', "'"].includes(n.firstNamedChild?.text) &&
        n.namedChildCount === 3 && n.namedChild(1).type === 'string_content';
    const key = field(loop, 'left');
    if (key?.type !== 'identifier' || field(loop, 'alternative') || loop.nextNamedSibling) return false;
    let stmt = only(field(loop, 'body'));
    if (stmt?.type === 'if_statement') {
        const condition = field(stmt, 'condition'), call = field(condition, 'argument');
        if (field(stmt, 'alternative') || condition?.type !== 'not_operator' || call?.type !== 'call' ||
            field(call, 'function').text !== key.text + '.startswith' || !string(only(field(call, 'arguments')))) return false;
        stmt = only(field(stmt, 'consequence'));
    }
    const update = only(stmt), args = field(update, 'arguments');
    if (stmt?.type !== 'expression_statement' || update?.type !== 'call' ||
        field(update, 'function').text !== 'setattr' || args.namedChildCount !== 3) return false;
    const [item, attr, value] = args.namedChildren;
    // ns[key,] has the same named children as ns[key], but uses a tuple.
    if (item.type !== 'subscript' || item.childCount !== 4 || item.namedChildCount !== 2 ||
        field(item, 'subscript')?.text !== key.text ||
        !string(attr) || attr.namedChild(1).text !== '__module__' || !string(value)) return false;
    let lookup = field(item, 'value');
    if (lookup?.type === 'identifier') {
        const alias = only(loop.previousNamedSibling);
        if (alias?.type !== 'assignment' || field(alias, 'left')?.type !== 'identifier' || field(alias, 'left').text !== lookup.text ||
            field(alias, 'type') || normalize(lookup.text) === normalize(key.text)) return false;
        lookup = field(alias, 'right');
    }
    if (lookup?.type !== 'call' || !['globals()', 'locals()'].includes(lookup.text)) return false;
    return loop.parent.descendantsOfType('identifier').every(n => !namespaceBuiltins.has(normalize(n.text)) ||
        sameNode(n, field(update, 'function')) || sameNode(n, field(lookup, 'function')));
}

// A custom metaclass can refuse setattr even on an existing class.
// Follow at most one plain, unambiguous local base for metadata writes.
function plainMetadataTarget(def) {
    const bases = field(def, 'superclasses');
    if (!bases?.namedChildCount) return true;
    const base = bases.firstNamedChild;
    if (bases.namedChildCount !== 1 || base.type !== 'identifier' ||
        def.parent.descendantsOfType('wildcard_import').length) return false;
    const prior = def.parent.descendantsOfType('identifier').filter(n =>
        n.startIndex < def.startIndex && normalize(n.text) === normalize(base.text));
    const parent = prior[0]?.parent;
    return prior.length === 1 && parent.type === 'class_definition' && parent.parent.type === 'module' &&
        sameNode(field(parent, 'name'), prior[0]) && !field(parent, 'superclasses')?.namedChildCount;
}

function exportsOf(root) {
    const ids = root.descendantsOfType('identifier').filter(n => normalize(n.text) === '__all__');
    const id = ids[0], assignment = id?.parent;
    if (id?.text !== '__all__' || assignment.type !== 'assignment' || field(assignment, 'type') ||
        !sameNode(field(assignment, 'left'), id) || assignment.parent.type !== 'expression_statement' ||
        assignment.parent.parent.type !== 'module') return;
    // A type comment on the closing bracket constrains the whole list,
    // even if the change never touched the line with the directive.
    const tail = assignment.parent.nextNamedSibling;
    if (tail?.type === 'comment' && tail.startPosition.row === assignment.endPosition.row) return;
    // A module-level loop can resolve an export immediately. Its
    // provider must already have executed, even when the list is valid.
    const readers = ids.slice(1);
    if (readers.length > 1 || readers.some(n => n.parent.type !== 'for_statement' || n.parent.parent.type !== 'module' ||
        !sameNode(field(n.parent, 'right'), n) || !namespaceLoop(n.parent))) return;
    const value = field(assignment, 'right');
    if (value?.type !== 'list' || !value.namedChildCount) return;
    const names = new Set();
    for (const n of value.namedChildren) {
        const name = n.text.slice(1, -1);
        if (n.type !== 'string' || !["'", '"'].includes(n.text[0]) || !identifier(name) || names.has(name)) return;
        names.add(name);
    }
    return { names, value, firstRead: readers[0]?.startIndex ?? Infinity };
}

function addedName(before, after, sameAround) {
    const a = exportsOf(before), b = exportsOf(after);
    if (!a || !b || !sameAround(a.value, b.value) || b.names.size !== a.names.size + 1) return;
    const added = [...b.names].filter(n => !a.names.has(n));
    if (added.length !== 1 || added[0].startsWith('_') ||
        [...a.names].join(' ') !== [...b.names].filter(n => n !== added[0]).join(' ')) return;
    return added[0];
}

// Only skip an actual typing.TYPE_CHECKING guard. A local flag with
// the same spelling can execute the import during initialization.
function typeOnly(block, files) {
    const condition = field(block, 'condition');
    if (block.parent.type !== 'module' || field(block, 'alternative') ||
        !['TYPE_CHECKING', 'typing.TYPE_CHECKING'].includes(condition?.text)) return false;
    const direct = condition.type === 'identifier';
    const name = direct ? 'TYPE_CHECKING' : 'typing';
    for (const file of files.keys()) if (['typing.py', 'typing'].includes(path.basename(file)) ||
        path.basename(path.dirname(file)) === 'typing') return false;
    const ids = block.parent.descendantsOfType('identifier').filter(n =>
        normalize(n.text) === name && n.startIndex < block.startIndex);
    if (ids.length !== 1 || ids[0].parent.type !== 'dotted_name' || ids[0].parent.text !== name) return false;
    const decl = ids[0].parent.parent;
    return decl.parent.type === 'module' && (direct
        ? decl.type === 'import_from_statement' && field(decl, 'module_name')?.text === 'typing'
        : decl.type === 'import_statement');
}

// The package must not be re-entered while the exporting module is
// partially initialized. Follow eager sibling imports only.
function acyclic(files, file, seen = new Set(), done = new Set()) {
    if (done.has(file)) return true;
    if (seen.has(file) || !files.has(file)) return false;
    seen.add(file);
    const root = files.get(file), dir = path.dirname(file);
    for (const stmt of root.descendantsOfType(['import_from_statement', 'import_statement'])) {
        let deferred = false;
        for (let p = stmt.parent; p; p = p.parent) {
            if (p.type === 'function_definition' || (p.type === 'if_statement' && typeOnly(p, files))) deferred = true;
        }
        if (deferred) continue;
        const spec = field(stmt, 'module_name');
        if (spec?.type === 'relative_import') {
            if (spec.firstNamedChild.text !== '.' || !identifier(spec.text.slice(1)) ||
                !acyclic(files, path.join(dir, spec.text.slice(1) + '.py'), seen, done)) return false;
        } else {
            const names = spec ? [spec] : stmt.childrenForFieldName('name');
            if (names.some(n => (field(n, 'name') || n).text.split('.')[0] === path.basename(dir))) return false;
        }
    }
    seen.delete(file);
    done.add(file);
    return true;
}

function provesAddition(index, file, before, after, { sameAround, baseSources, hiddenName }) {
    const name = addedName(before, after, sameAround);
    if (!name || !baseSources?.has(file) || baseSources.size > 2 || index.files.size > 256) return false;
    // Both halves of a reexport need the same inventory. Keep only the
    // decision for this immutable pair of revisions, not the parsed trees.
    const memo = index._opMemo?.('pythonExportAdditions');
    if (!memo?.has(baseSources)) {
        const accepted = closedExports(index, file, after, name, sameAround, baseSources, hiddenName);
        if (!memo) return accepted;
        memo.set(baseSources, accepted ? name : null);
    }
    return memo.get(baseSources) === name;
}

function closedExports(index, file, after, name, sameAround, baseSources, hiddenName) {
    const { opaque, textOnly } = universe(index);
    const python = f => ['.py', '.pyi', '.pyw'].some(ext => f.relativePath.toLowerCase().endsWith(ext));
    if (opaque.length || textOnly.some(python)) return false;
    const files = new Map(), changed = new Set(baseSources.keys());
    let owner, definition, writesMetadata = false;
    let budget = 1024 * 1024;
    for (const [source, entry] of index.files) {
        if (langTraits(entry.language)?.callExpressionSyntax !== 'python') {
            if (python(entry)) return false;
            continue;
        }
        const text = index._readFile(source);
        if (!source.endsWith('.py') || text == null || (budget -= text.length) < 0 ||
            text.replaceAll('\r\n', '').includes('\r')) return false;
        const root = source === file ? after : index._getParsedTree(source, text, entry.language)?.rootNode;
        if (!root || root.hasError || hiddenName(root, name)) return false;
        files.set(source, root);
        if (!changed.has(source)) continue;
        if (source !== file) {
            const old = parseRevision(baseSources.get(source), entry.language);
            if (!old || old.hasError || addedName(old, root, sameAround) !== name) return false;
        }
        const { value: exported, firstRead } = exportsOf(root);
        if (firstRead !== Infinity) writesMetadata = true;
        for (const n of root.descendantsOfType(['string_content', 'comment'])) {
            if (normalize(n.text).includes(name) &&
                (n.startIndex < exported.startIndex || n.endIndex > exported.endIndex)) return false;
        }
        for (const n of root.descendantsOfType('identifier')) {
            if (normalize(n.text) === '__getattr__') return false;
            if (normalize(n.text) !== name) continue;
            const def = n.parent;
            if (owner || def.endIndex > firstRead || def.parent.type !== 'module' ||
                !['class_definition', 'function_definition'].includes(def.type) ||
                !sameNode(field(def, 'name'), n) || n.text !== name) return false;
            owner = source;
            definition = def;
        }
    }
    if (!owner || (writesMetadata && !plainMetadataTarget(definition))) return false;
    const dir = path.dirname(owner), pkg = path.join(dir, '__init__.py');
    const sibling = '.' + path.basename(owner, '.py');
    let paired = false;
    for (const [source, root] of files) {
        // Only a package initializer can receive the new binding. No
        // further wildcard consumer or second provider may shadow it.
        for (const star of root.descendantsOfType('wildcard_import')) {
            const stmt = star.parent, spec = field(stmt, 'module_name');
            if (path.basename(source) !== '__init__.py' || stmt.parent.type !== 'module' ||
                spec?.type !== 'relative_import' || !identifier(spec.text.slice(1))) return false;
            const target = path.join(path.dirname(source), spec.text.slice(1));
            const candidates = [target + '.py', path.join(target, '__init__.py')].filter(s => files.has(s));
            if (candidates.length !== 1) return false;
            const list = exportsOf(files.get(candidates[0]));
            if (!list || [...namespaceBuiltins].some(key => list.names.has(key))) return false;
            if (!list.names.has(name)) continue;
            if (candidates[0] !== owner || paired || source !== pkg || !changed.has(pkg) ||
                stmt.endIndex > exportsOf(root).firstRead) return false;
            paired = true;
        }
        // Explicit sibling imports already bound the original definition.
        // An attribute read or a quoted annotation could now bind to a
        // different API, even when the file contains no wildcard import.
        if (changed.has(source) || !normalize(root.text).includes(name)) continue;
        let imported = false;
        for (const n of root.descendantsOfType('identifier')) {
            if (normalize(n.text) !== name) continue;
            const stmt = n.parent.parent;
            if (n.parent.type === 'dotted_name' && stmt.type === 'import_from_statement' &&
                stmt.parent.type === 'module' && path.dirname(source) === dir &&
                field(stmt, 'module_name').text === sibling && n.parent.text === name) imported = true;
            else if (!imported || n.parent.type !== 'call' || !sameNode(field(n.parent, 'function'), n)) return false;
        }
        if (!imported || root.descendantsOfType(['string_content', 'comment']).some(n => normalize(n.text).includes(name))) return false;
    }
    return changed.size === (paired ? 2 : 1) && (!paired || acyclic(files, owner));
}

module.exports = { provesAddition };
