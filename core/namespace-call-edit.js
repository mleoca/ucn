'use strict';

// A namespace re-export can add a path component to an argument without
// changing the value passed. Prove the two import routes in this diff,
// including the leaf declaration, before settling the enclosing call.
const path = require('path');
const { sameNode } = require('../languages/utils');
const { langTraits } = require('../languages');
const { parseRevision } = require('./change-kinds');
const { validBinding } = require('./typed-call-edit');

const field = (node, key) => node?.childForFieldName(key);
const only = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;
const unique = list => list.length === 1 ? list[0] : null;
const imports = root => root.namedChildren.filter(n => n.type === 'import_statement');

function route(statement, kind, key) {
    const source = field(statement, 'source');
    const clause = statement.firstNamedChild;
    const binding = kind === 'namespace_import' ? only(clause) : clause;
    if (statement.hasError || statement.child(1)?.type !== clause?.type || binding?.type !== kind ||
        only(binding)?.text !== key || !validBinding(only(binding)) || statement.namedChildCount !== 2 ||
        only(source)?.type !== 'string_fragment') return;
    const spec = only(source).text;
    if (spec.startsWith('./') || spec.startsWith('../')) return spec;
}

// Accept one unambiguous relative module. The direct import may only
// exist in the base, so also check the spelling against the resolved
// re-export path independently of the current file's resolution table.
function moduleFile(index, file, spec, revision) {
    if (!spec || spec.includes('\\') || spec.includes('%')) return;
    const stem = path.resolve(path.dirname(file), spec.endsWith('.js') ? spec.slice(0, -3) : spec);
    const target = stem + '.ts';
    const entry = index.files.get(target);
    if (!entry || langTraits(entry.language)?.callExpressionSyntax !== 'typescript' ||
        revision.added.has(entry.relativePath)) return;
    for (const ext of ['.js', '.jsx', '.tsx', '.d.ts']) {
        if (index.files.has(stem + ext) || revision.deleted.has(path.relative(index.root, stem + ext))) return;
    }
    return target;
}

function read(node) {
    if (node.childCount !== 3 || node.child(1).type !== '.' ||
        field(node, 'property')?.type !== 'property_identifier') return;
    const object = field(node, 'object');
    if (validBinding(object)) return { local: object.text, name: field(node, 'property').text };
    if (object?.type === 'member_expression' && object.childCount === 3 && object.child(1).type === '.' &&
        validBinding(field(object, 'object')) && field(object, 'property')?.type === 'property_identifier') {
        return { local: field(object, 'object').text, namespace: field(object, 'property').text,
            name: field(node, 'property').text };
    }
}

function edits(before, after) {
    const values = fn => fn.descendantsOfType('member_expression').filter(n =>
        n.parent.type === 'arguments' || (n.parent.type === 'pair' && sameNode(field(n.parent, 'value'), n)));
    const left = values(before), right = values(after);
    if (left.length !== right.length) return;
    let x = 0, y = 0, result;
    const was = before.text, now = after.text;
    for (const [i, a] of left.entries()) {
        const b = right[i];
        if (a.text === b.text) continue;
        if (was.slice(x, a.startIndex - before.startIndex) !== now.slice(y, b.startIndex - after.startIndex)) return;
        const l = read(a), r = read(b);
        if (!l || !r || l.name !== r.name || !!l.namespace === !!r.namespace) return;
        const [via, direct] = l.namespace ? [l, r] : [r, l];
        if (!result) result = { root: via.local, namespace: via.namespace, leaf: direct.local,
            adding: !!l.namespace, names: new Set() };
        if (result.root !== via.local || result.namespace !== via.namespace || result.leaf !== direct.local ||
            result.adding !== !!l.namespace || result.leaf === result.root) return;
        result.names.add(l.name);
        x = a.endIndex - before.startIndex;
        y = b.endIndex - after.startIndex;
    }
    if (was.slice(x) === now.slice(y)) return result;
}

function bindings(root, keys) {
    // Decline shadows in any scope, including a destructuring binding
    // and a parameter. A repeated spelling in an unrelated type position
    // is only allowed as the qualifier of a type name.
    return root.descendantsOfType(['identifier', 'type_identifier', 'shorthand_property_identifier_pattern'])
        .every(n => !n.text.includes('\\') && (!keys.has(n.text) ||
            ['namespace_import', 'nested_type_identifier', 'nested_identifier'].includes(n.parent.type) ||
            (n.parent.type === 'member_expression' && sameNode(field(n.parent, 'object'), n))));
}

function exported(root, name) {
    const item = unique(root.namedChildren.filter(n => n.type === 'export_statement' &&
        field(only(field(n, 'declaration')), 'name')?.text === name));
    const decl = field(item, 'declaration'), variable = only(decl);
    if (decl?.type === 'lexical_declaration' && decl.firstChild.type === 'const' &&
        variable?.type === 'variable_declarator' && field(variable, 'value') && field(variable, 'type')) return item.text;
}

// Checking the selected declaration alone would miss a conflicting
// export clause or a changed local dependency. Allow a single independent
// literal constant to be added or removed, with its ordinary comments.
function stableModule(a, b) {
    if (a.text === b.text) return true;
    const statements = root => root.namedChildren.filter(n => n.type !== 'comment' ||
        n.text.startsWith('///') || n.text.includes('@ts-'));
    let left = statements(a), right = statements(b);
    if (left.length > right.length) [left, right] = [right, left];
    if (right.length !== left.length + 1) return false;
    const extra = right.findIndex((n, i) => n.text !== left[i]?.text);
    if (!left.every((n, i) => n.text === right[i < extra ? i : i + 1].text)) return false;
    const item = right[extra], decl = field(item, 'declaration'), variable = only(decl);
    const id = field(variable, 'name'), value = field(variable, 'value');
    const annotation = field(variable, 'type'), type = only(annotation);
    if (item.type !== 'export_statement' || decl?.firstChild.type !== 'const' || !validBinding(id) ||
        !value || !['number', 'string', 'regex'].includes(value.type) ||
        (annotation && type?.text !== (value.type === 'regex' ? 'RegExp' : value.type))) return false;
    if (value.type === 'number' && String(Number(value.text)) !== value.text) return false;
    if (value.type === 'string' && value.text.includes('\\')) return false;
    if (value.type === 'regex' && (field(value, 'flags') || !type ||
        !left.some(n => {
            const v = only(field(n, 'declaration'));
            return field(v, 'value')?.type === 'regex' && only(field(v, 'type'))?.text === type.text;
        }))) return false;
    if (value.type === 'regex') {
        // Only validate the grammar of an AST regex literal. The pattern
        // is never applied to source or executed against input.
        const pattern = field(value, 'pattern');
        if (!pattern || pattern.text.length > 2048) return false;
        try { new RegExp(pattern.text); } catch { return false; }
    }
    return !left.some(n => n.descendantsOfType(['identifier', 'type_identifier', 'string_fragment'])
        .some(t => t.text.includes('\\') || t.text === id.text));
}

// Named and namespace re-exports can introduce ambiguity without any
// change to the original declaration. Protect the entry point's export
// clauses and the public names supplied by every export-star contributor.
function exportList(root, names) {
    const list = [];
    for (const n of root.namedChildren) {
        if (n.type !== 'export_statement') continue;
        const decl = field(n, 'declaration');
        if (!decl || n.children.some(c => c.type === 'default')) list.push(n.text);
        else if (names) {
            const id = field(decl, 'name') || field(only(decl), 'name');
            list.push(id ? [decl.type, id.text] : n.text);
        }
    }
    return JSON.stringify(list);
}

function stableContributors(index, revision, start, root, current) {
    const pending = [[start, root]], seen = new Set([start]);
    for (const [file, node] of pending) {
        for (const n of node.namedChildren) {
            if (n.type !== 'export_statement' || !n.children.some(c => c.type === '*')) continue;
            const source = only(field(n, 'source'));
            if (source?.type !== 'string_fragment' || seen.size > 64) return false;
            const target = moduleFile(index, file, source.text, revision);
            if (!target || index.files.get(file).moduleResolved?.[source.text] !== index.files.get(target).relativePath) return false;
            if (seen.has(target)) continue;
            seen.add(target);
            const next = current(target);
            if (!next) return false;
            if (revision.base.has(target)) {
                const before = parseRevision(revision.base.get(target), index.files.get(target).language);
                if (!before || exportList(before, true) !== exportList(next, true)) return false;
            }
            pending.push([target, next]);
        }
    }
    return true;
}

// Adding a name to a leaf forwarded with export * can conflict with
// another contributor, even through a quoted or escaped export alias.
function forwarded(index, leaf, current) {
    const target = index.files.get(leaf).relativePath;
    for (const [file, entry] of index.files) {
        if (!entry.moduleResolved || !Object.values(entry.moduleResolved).includes(target)) continue;
        const root = current(file);
        if (!root || root.namedChildren.some(n => n.type === 'export_statement' &&
            n.children.some(c => c.type === '*') && entry.moduleResolved[only(field(n, 'source'))?.text] === target)) return true;
    }
    return false;
}

function sameNamespaceCall(index, definition, pair, issues, revision) {
    const [before, after] = pair;
    if (!revision || ![before, after].every(n => n?.type === 'function_declaration' && !n.hasError &&
        n.parent.type === 'export_statement' && n.parent.parent.type === 'program' &&
        n.endIndex - n.startIndex <= 4096 && n.tree.rootNode.endIndex <= 256 * 1024 &&
        only(field(n, 'body'))?.type === 'return_statement') ||
        !issues.every(i => i.span && ['argument-compatibility-unverified', 'uncertain-receiver'].includes(i.reason))) return false;
    const edit = edits(before, after);
    if (!edit) return false;
    const { file } = definition;
    // A changed target, overload or absent declaration needs its own
    // argument check, even when the value route itself is identical.
    const stable = issues.every(i => {
        const target = unique(index.symbols.get(i.name) || []);
        return target && !revision.base.has(target.file) && !revision.added.has(target.relativePath);
    });
    if (!stable) return false;
    const routes = revision.namespaceRoutes || (revision.namespaceRoutes = new Map());
    const routeKey = JSON.stringify([file, edit.root, edit.namespace, edit.leaf, edit.adding]);
    if (!routes.has(routeKey)) routes.set(routeKey, proveRoute(index, file, pair, edit, revision));
    const route = routes.get(routeKey);
    if (!route) return false;
    const { target, previous } = route;
    for (const key of edit.names) {
        const value = exported(target, key);
        if (!value || exported(previous, key) !== value) return false;
    }
    return true;
}

// The base and working sources and their bindings are fixed for a single
// check. Share the route proof, while checking the actual members and
// callee declarations separately for every changed function.
function proveRoute(index, file, pair, edit, revision) {
    const [a, b] = pair.map(n => n.tree.rootNode);
    // A triple-slash directive can change the module environment before
    // the first import. Even moving it below a statement changes its effect.
    if ([a, b].some(root => root.namedChildren.some(n => n.type === 'comment' &&
        n.text.startsWith('///') && n.text.slice(3).trimStart().startsWith('<')))) return false;
    const [direct, indirect] = edit.adding ? [b, a] : [a, b];
    const leafImport = unique(imports(direct).filter(n => route(n, 'namespace_import', edit.leaf)));
    const barrelImport = unique(imports(indirect).filter(n => route(n, 'namespace_import', edit.root)));
    if (!leafImport || !barrelImport) return false;
    const rest = imports(direct).filter(n => !sameNode(n, leafImport)).map(n => n.text);
    if (JSON.stringify(rest) !== JSON.stringify(imports(indirect).map(n => n.text))) return false;
    const barrelSpec = route(barrelImport, 'namespace_import', edit.root);
    const leafSpec = route(leafImport, 'namespace_import', edit.leaf);
    const barrel = moduleFile(index, file, barrelSpec, revision);
    const leaf = moduleFile(index, file, leafSpec, revision);
    const resolves = (f, spec, target) => index.files.get(f).moduleResolved?.[spec] === index.files.get(target).relativePath;
    if (!barrel || !leaf || new Set([barrel, leaf, file]).size !== 3 || revision.base.has(barrel) ||
        !resolves(file, barrelSpec, barrel) || (edit.adding && !resolves(file, leafSpec, leaf))) return false;
    // Unrelated interfaces may use newer grammar. No recovery in the
    // changed function, its imports or any changed top-level error.
    const errors = root => root.namedChildren.filter(n => n.hasError).map(n => n.text);
    if (JSON.stringify(errors(a)) !== JSON.stringify(errors(b)) || exportList(a) !== exportList(b) ||
        indirect.descendantsOfType(['identifier', 'type_identifier', 'shorthand_property_identifier'])
            .some(n => n.text === edit.leaf) ||
        !bindings(direct, new Set([edit.leaf, edit.root])) || !bindings(indirect, new Set([edit.root]))) return false;
    const current = f => {
        const source = index._readFile(f);
        const lang = index.files.get(f).language;
        if (source?.length <= 256 * 1024) return index._getParsedTree(f, source, lang)?.rootNode || parseRevision(source, lang);
    };
    const hub = current(barrel), target = current(leaf);
    const previous = revision.base.has(leaf) ? parseRevision(revision.base.get(leaf), index.files.get(leaf).language) : target;
    if (!hub || !target || !previous || hub.hasError || target.hasError || previous.hasError ||
        !stableModule(previous, target)) return false;
    const spec = unique(hub.namedChildren.filter(n => n.type === 'export_statement')
        .map(n => route(n, 'namespace_export', edit.namespace)).filter(Boolean));
    if (moduleFile(index, barrel, spec, revision) !== leaf || !resolves(barrel, spec, leaf)) return false;
    const cache = revision.contributors || (revision.contributors = new Map());
    if (!cache.has(barrel)) cache.set(barrel, stableContributors(index, revision, barrel, hub, current));
    const key = 'leaf:' + leaf;
    if (revision.base.has(leaf) && !cache.has(key)) cache.set(key, !forwarded(index, leaf, current));
    if (!cache.get(barrel) || (revision.base.has(leaf) && !cache.get(key))) return false;
    return { target, previous };
}

module.exports = { sameNamespaceCall };
