/**
 * An explicit public alias is independent of the source identifier. In
 * particular, renaming f in a module that ALSO exports g must not rewrite
 * import {f} from a barrel forwarding {g as f}. Binding reachability alone
 * also cannot tell whether a spelling travels through {f as 'f'}.
 */
'use strict';

const path = require('path');
const { sameNode } = require('../languages/utils');
const { getParser, safeParse, langTraits } = require('../languages');
const { referenceScope } = require('../languages/lexical-scope');
const { esmTables, esmSpelling: publicName, inJsNamespace } = require('./esm-api');

// Follow *every* forwarding route for this key. Two stars can deliver
// the same declaration today but disagree on its spelling after an edit.
// A direct explicit export takes precedence even over an earlier star.
function aliasLookup(index, name, lookup = esmTables(index), def) {
    const answers = new Map();
    return entry => {
        if (!entry) return null;
        if (answers.has(entry)) return answers.get(entry);
        const pending = new Set([entry]);
        let fixed = false, other = false, moves = false, incomplete = false;
        for (const file of pending) {
            const table = lookup(file);
            if (!table) continue;
            const route = table.explicit.get(name);
            const link = table.members.get(name);
            // The public key can belong to another declaration even
            // when the source and local spellings are both identical.
            // In particular a named export shadows an earlier star.
            if (def && !file.parseRecovery && !link?.typeOnly && link?.origin.symbols.length &&
                link.origin.symbols.every(s => (s.type === 'function' || s.type === 'class') &&
                    s.file !== def.file && s.name === name)) {
                if (table.open && !route) incomplete = true;
                other = true;
                continue;
            }
            if (file.parseRecovery || link === null || link?.typeOnly) incomplete = true;
            if (route) {
                if (route.typeOnly || route.spec && !route.source) incomplete = true;
                if (route.exp.name !== name || route.exp.alias && route.exp.alias !== name ||
                    route.imported !== name) fixed = true;
                else if (route.source) pending.add(route.source);
                else moves = true;
            } else {
                if (table.open) incomplete = true;
                for (const star of table.stars) {
                    const provider = lookup(star.source);
                    if (provider?.members.has(name)) {
                        if (star.typeOnly) incomplete = true;
                        pending.add(star.source);
                    }
                }
            }
        }
        const verdict = !fixed && !other ? null : incomplete || moves ? 'mixed' : fixed ? 'fixed' : 'other';
        answers.set(entry, verdict);
        return verdict;
    };
}

function protectPublicAliases(index, def, changes, retain) {
    const name = def.name;
    const origin = index.files.get(def.file);
    if (!origin || def.lexicalScopeStartLine != null || inJsNamespace(origin, def)) return null;
    // Avoid constructing an export inventory for ordinary rename queries.
    if (!changes.some(c => c.file !== origin.relativePath && c.newExpression) &&
        ![...index.files.values()].some(entry =>
        entry.exportDetails?.some(e => publicName(e.alias || e.name) === name &&
            (e.name !== name || e.alias && e.alias !== name)) ||
        entry.importBindings?.some(b => b.kind === 'named' && b.alias === name && b.name !== name))) return null;

    const lookup = aliasLookup(index, name, esmTables(index), def);
    const files = new Map(), pending = new Map();
    for (const change of changes) {
        if (!change.newExpression) continue;
        const file = path.resolve(index.root, change.file);
        if (!files.has(file)) {
            const entry = index.files.get(file);
            if (!entry || langTraits(entry.language)?.nameReferenceFamily !== 'js') continue;
            const provider = spec => {
                const rel = entry.moduleResolved?.[spec];
                return rel && lookup(index.files.get(path.resolve(index.root, rel)));
            };
            const fixed = new Map();
            for (const b of entry.importBindings || []) {
                if (!b.isReExport && b.kind === 'named' && b.alias === name && publicName(b.name) !== name) {
                    fixed.set(b, b.typeOnly ? 'mixed' : 'fixed');
                    continue;
                }
                if (b.kind !== 'namespace' && publicName(b.name) !== name) continue;
                const route = provider(b.module);
                if (route) fixed.set(b, b.typeOnly ? 'mixed' : route);
            }
            const dynamic = entry.importDetails?.some(i => i.type === 'dynamic' && provider(i.module));
            const local = entry.exportDetails?.some(e => e.alias === name && e.name !== name);
            const separate = file !== def.file && entry.importBindings?.some(b =>
                b.kind === 'named' && b.alias && b.alias !== name && publicName(b.name) === name) &&
                entry.symbols.some(s => s.name === name && s.type === 'state' && s.lexicalScopeStartLine == null);
            files.set(file, fixed.size || dynamic || local || separate ?
                { entry, provider, fixed, dynamic, separate, memo: new Map() } : null);
        }
        const info = files.get(file);
        if (!info) continue;
        const { entry, provider, fixed, dynamic } = info;
        const risk = change.file + ':' + change.line;
        if (!change._edit || change._edit.oldName !== name) return risk;
        if (!info.tree) {
            const content = index._readFile(file);
            info.tree = index._getParsedTree?.(file, content, entry.language) ||
                safeParse(getParser(entry.language), content);
        }
        if (!info.tree || entry.parseRecovery) return risk;
        const keep = [];
        for (const column of change._edit.columns) {
            const node = info.tree.rootNode.descendantForPosition({ row: change.line - 1, column });
            const parent = node?.parent;
            if (!parent) return risk;
            if (parent.type === 'export_specifier' || parent.type === 'import_specifier') {
                const source = parent.childForFieldName('name');
                // 'f as f' is a redundant alias: both tokens change (#398).
                if (sameNode(parent.childForFieldName('alias'), node) && source?.text !== name) continue;
                let stmt = parent.parent;
                while (stmt && !stmt.childForFieldName('source')) stmt = stmt.parent;
                if (stmt) {
                    const route = provider(publicName(stmt.childForFieldName('source').text));
                    if (route === 'mixed') return risk;
                    if (route === 'fixed' || route === 'other') continue;
                    keep.push(column);
                    continue;
                }
            }
            // A local binding can collide with an imported name on
            // one line. The import columns alone cannot authorize it.
            if (info.separate) return risk;
            let member = node;
            if (parent.type === 'string') member = parent;
            const access = member.parent;
            const object = access?.type === 'subscript_expression' || access?.type === 'member_expression'
                ? access.childForFieldName('object') : null;
            const receiver = object && !sameNode(object, member) ? object : null;
            let skip = false;
            for (const [b, route] of fixed) {
                if (b.isReExport) continue;
                const local = b.alias || b.name;
                if (b.kind === 'namespace' ? receiver?.text !== local : receiver || local !== name) continue;
                if (route === 'mixed' || parent.type !== 'export_specifier' &&
                    referenceScope(receiver || node, entry.language, info.memo, local) !== 'module') {
                    return risk;
                }
                skip = true;
            }
            if (skip) continue;
            const independent = receiver && entry.importBindings?.some(b =>
                b.kind === 'namespace' && b.name === receiver.text && !fixed.has(b));
            // An unrelated named export says nothing about a nested
            // namespace (api.group.f). Let namespaceSites check that path.
            if (dynamic || receiver && !independent &&
                [...fixed].some(([b, route]) => !b.isReExport && route !== 'other')) return risk;
            keep.push(column);
        }
        if (keep.length !== change._edit.columns.length) pending.set(change, keep);
    }
    // Only prune tokens once all edits are unambiguous. A mixed plan
    // retains its full review burden, including the conflicting lines.
    for (let i = changes.length - 1; i >= 0; i--) {
        const keep = pending.get(changes[i]);
        if (!keep) continue;
        if (keep.length) retain(changes[i], keep);
        else changes.splice(i, 1);
    }
    return null;
}

// In a destructuring parameter the only direct binding evidence is an
// argument of a call to that very function expression. An earlier spread
// erases its position. Comments do not count as arguments or parameters.
function patternInput(pattern) {
    if (pattern?.parent?.type === 'required_parameter') pattern = pattern.parent;
    const parent = pattern?.parent;
    if (parent?.type === 'variable_declarator') return parent.childForFieldName('value');
    if (parent?.type === 'assignment_expression' && sameNode(parent.childForFieldName('left'), pattern)) {
        return parent.childForFieldName('right');
    }
    if (parent?.type !== 'formal_parameters') return null;
    let fn = parent.parent;
    if (fn?.type !== 'arrow_function' && fn?.type !== 'function_expression') return null;
    while (fn.parent?.type === 'parenthesized_expression') fn = fn.parent;
    const call = fn.parent;
    if (call?.type !== 'call_expression' || !sameNode(call.childForFieldName('function'), fn)) return null;
    const pos = parent.namedChildren.filter(c => c.type !== 'comment').findIndex(c => sameNode(c, pattern));
    const args = call.childForFieldName('arguments')?.namedChildren.filter(c => c.type !== 'comment');
    if (pos < 0 || !args || args.slice(0, pos + 1).some(c => c.type === 'spread_element')) return null;
    return args[pos];
}

// A namespace import denotes one module, including when that module
// forwards a namespace of its own. Resolve the key on the exact receiver,
// without using the imported module as evidence for unrelated members.
function namespaceSites(index, def, usages, changes) {
    const name = def.name, sites = [];
    const origin = index.files.get(def.file);
    if (!origin || def.lexicalScopeStartLine != null || inJsNamespace(origin, def)) return { sites };
    const tables = esmTables(index), alias = aliasLookup(index, name, tables);
    function namespace(source, key, depth) {
        if (!source || depth > 12) return null;
        const table = tables(source), link = table?.members.get(key);
        if (!link?.origin.namespace || link.typeOnly || table.open || source.parseRecovery) return null;
        const { route } = link;
        return route.imported === '*' ? route.source : namespace(route.source, route.imported || key, depth + 1);
    }
    const rows = new Map(), edits = new Map();
    for (const change of changes) {
        if (change.newExpression) edits.set(change.file + ':' + change.line, change);
    }
    for (const u of usages) {
        if (!u.line || u.isDefinition || !['text', 'reference', 'call'].includes(u.usageType)) continue;
        const entry = index.files.get(u.file);
        if (!entry || langTraits(entry.language)?.nameReferenceFamily !== 'js' ||
            !entry.importDetails?.length) continue;
        if (!rows.has(u.file)) rows.set(u.file, new Set());
        rows.get(u.file).add(u.line);
    }
    for (const [file, lines] of rows) {
        const entry = index.files.get(file);
        const provider = spec => {
            const rel = entry.moduleResolved?.[spec];
            return rel && index.files.get(path.resolve(index.root, rel));
        };
        const bindings = new Map();
        let bare = null;
        for (const b of entry.importBindings || []) {
            if (b.isReExport || b.typeOnly) continue;
            const source = provider(b.module);
            if (!source) continue;
            const local = b.alias || b.name;
            if (b.kind === 'named' && local === name && b.name === name) bare = source;
            if (b.kind === 'namespace' || b.kind === 'named') bindings.set(local, { b, source });
        }
        if (!bindings.size && !bare && !entry.importDetails.some(i => i.type === 'dynamic')) continue;
        const content = index._readFile(file);
        const tree = index._getParsedTree?.(file, content, entry.language) ||
            safeParse(getParser(entry.language), content);
        if (!tree) continue;
        const memo = new Map();
        const { jsConstValue, unwrapValueExpression } = require('../languages/static-js');
        function receiver(node, depth = 0) {
            node = unwrapValueExpression(node, true);
            if (!node || depth > 12) return null;
            if (node.type === 'identifier') {
                const binding = bindings.get(node.text);
                if (!binding || referenceScope(node, entry.language, memo) !== 'module') {
                    // A const alias of a namespace retains its identity.
                    // Do not follow a copied object that could be mutated.
                    const value = unwrapValueExpression(jsConstValue(node), true);
                    return value?.type === 'identifier' ? receiver(value, depth + 1) : null;
                }
                const { b, source } = binding;
                return b.kind === 'namespace' ? source : namespace(source, publicName(b.name), 0);
            }
            if (node.type === 'member_expression') {
                return namespace(receiver(node.childForFieldName('object'), depth + 1),
                    node.childForFieldName('property')?.text, 0);
            }
            if (node.type === 'await_expression') {
                const call = node.firstNamedChild;
                if (call?.childForFieldName('function')?.type === 'import') {
                    const arg = call.childForFieldName('arguments')?.firstNamedChild;
                    if (arg?.type === 'string') return provider(publicName(arg.text));
                }
            }
            return null;
        }
        // Usages can group several references on one line. Visit all
        // key tokens on those lines, including a quoted key counted
        // as text, while preserving comments and unrelated strings.
        const types = ['string', 'property_identifier', 'shorthand_property_identifier',
            'shorthand_property_identifier_pattern'];
        const candidates = lines.size < 16
            ? [...lines].flatMap(line => tree.rootNode.descendantsOfType(types,
                { row: line - 1, column: 0 }, { row: line, column: 0 })
                .filter(t => t.startPosition.row === line - 1))
            : tree.rootNode.descendantsOfType(types).filter(t => lines.has(t.startPosition.row + 1));
        for (const token of candidates) {
            if ((token.type === 'string' ? token.text.slice(1, -1) : token.text) !== name) continue;
            const { row, column: start } = token.startPosition;
            const line = row + 1, column = start + (token.type === 'string' ? 1 : 0);
            const risk = entry.relativePath + ':' + line;
            const covered = edits.get(risk)?._edit?.columns.includes(column);
            const parent = token.parent?.type === 'computed_property_name' ? token.parent.parent : token.parent;
            let source, shorthand = null;
            if (parent.type === 'member_expression' && token.type === 'property_identifier' ||
                parent.type === 'subscript_expression' && token.type === 'string' &&
                sameNode(parent.childForFieldName('index'), token)) {
                source = receiver(parent.childForFieldName('object'));
            } else if (parent.type === 'pair_pattern' && sameNode(parent.childForFieldName('key'),
                token.parent.type === 'computed_property_name' ? token.parent : token) ||
                token.type === 'shorthand_property_identifier_pattern') {
                const pattern = parent.type === 'pair_pattern' || parent.type === 'object_assignment_pattern'
                    ? parent.parent : parent;
                let input = unwrapValueExpression(patternInput(pattern), true);
                // Only an immediate single spread has no competing keys
                // and no time for another statement to replace a property.
                if (input?.type === 'object' && input.namedChildCount === 1 &&
                    input.firstNamedChild.type === 'spread_element') input = input.firstNamedChild.firstNamedChild;
                source = receiver(input);
                if (parent.type !== 'pair_pattern') shorthand = 'binding';
            } else if (token.type === 'shorthand_property_identifier' && bare &&
                referenceScope(token, entry.language, memo) === 'module') {
                source = bare;
                shorthand = 'property';
            }
            if (!source) continue;
            const table = tables(source);
            const link = table?.members.get(name);
            const stable = alias(source);
            if (stable === 'fixed') {
                if (covered) return { risk };
                continue;
            }
            if (!link?.origin.symbols.some(s => s.file === def.file && s.startLine === def.startLine &&
                s.name === name && s.type === def.type) || covered) continue;
            if (stable || table.open || link.typeOnly || source.parseRecovery || entry.parseRecovery ||
                link.origin.symbols.length !== 1) return { risk };
            sites.push({ file, line, column, shorthand, risk });
        }
    }
    return { sites };
}

// Module source names have a dedicated token pass. A local spelling,
// including the destination, must be checked before proposing edits.
function alternateIdentifier(index, def, renameTo) {
    for (const entry of index.files.values()) {
        for (const token of entry.escapedIdentifiers || []) {
            if (token.name === renameTo || token.name === def.name && (!token.specifier || entry.language === 'html')) {
                return { file: entry.relativePath, line: token.line, spelling: token.spelling };
            }
        }
    }
    return null;
}

// A caller edit on an import's line does not cover the specifier token.
// Quoted and escaped source names need a syntax walk even when a text
// search for the plain identifier found no occurrences in the file.
function esmImportSites(index, def, changes) {
    const name = def.name;
    const sites = [];
    const origin = index.files.get(def.file);
    if (!origin || def.lexicalScopeStartLine != null || inJsNamespace(origin, def)) return { sites };
    const byFile = new Map(), lookup = esmTables(index), alias = aliasLookup(index, name, lookup);
    for (const change of changes) {
        if (!change.newExpression) continue;
        if (!byFile.has(change.file)) byFile.set(change.file, new Map());
        byFile.get(change.file).set(change.line, change);
    }
    for (const [file, entry] of index.files) {
        if (!entry.importBindings?.length || langTraits(entry.language)?.nameReferenceFamily !== 'js') continue;
        const lines = byFile.get(entry.relativePath);
        const wanted = entry.importBindings.filter(b => b.kind === 'named' &&
            (b.name !== name ? publicName(b.name) === name : lines?.has(b.line) &&
                !lines.get(b.line).isImport && !lines.get(b.line).isExport));
        if (!wanted.length) continue;
        const content = index._readFile(file);
        const tree = index._getParsedTree?.(file, content, entry.language) ||
            safeParse(getParser(entry.language), content);
        const statements = new Map(), inspected = new Set();
        for (const stmt of tree?.rootNode.namedChildren || []) {
            if (stmt.type !== 'import_statement' && stmt.type !== 'export_statement') continue;
            const key = stmt.startPosition.row + 1;
            if (!statements.has(key)) statements.set(key, []);
            statements.get(key).push(stmt);
        }
        for (const b of wanted) {
            const unusual = b.name !== name;
            const risk = entry.relativePath + ':' + b.line;
            const rel = entry.moduleResolved?.[b.module];
            const provider = rel && index.files.get(path.resolve(index.root, rel));
            const table = provider && lookup(provider);
            const link = table?.members.get(name);
            const route = alias(provider);
            if (route === 'fixed') continue;
            if (!tree || entry.parseRecovery || !link || link.typeOnly || b.typeOnly || table.open ||
                provider.parseRecovery || route === 'mixed' || !link.origin.symbols.length) {
                if (unusual) return { risk };
                continue;
            }
            const owners = link.origin.symbols.filter(s => s.file === def.file && s.startLine === def.startLine &&
                s.name === name && s.type === def.type);
            if (!owners.length) continue;
            if (owners.length !== 1 || link.origin.symbols.length !== 1) return { risk };
            let matched = false;
            for (const stmt of statements.get(b.line) || []) {
                if (stmt.type !== (b.isReExport ? 'export_statement' : 'import_statement') ||
                    publicName(stmt.childForFieldName('source')?.text) !== b.module) continue;
                const key = stmt.startIndex + ':' + b.name;
                if (inspected.has(key)) { matched = true; continue; }
                inspected.add(key);
                for (const item of stmt.descendantsOfType(b.isReExport ? 'export_specifier' : 'import_specifier')) {
                    const token = item.childForFieldName('name'), as = item.childForFieldName('alias');
                    if (token?.text !== b.name) continue;
                    matched = true;
                    if (stmt.hasError || token.startPosition.row !== token.endPosition.row) return { risk };
                    const line = token.startPosition.row + 1;
                    const existing = lines?.get(line);
                    if (unusual && (existing || !b.isReExport && !as)) return { risk };
                    const columns = [token.startPosition.column];
                    if (as?.text === b.name) {
                        if (unusual || as.startPosition.row !== token.startPosition.row) return { risk };
                        columns.push(as.startPosition.column);
                    }
                    // A plain re-export of an escaped spelling retains the
                    // old public key so consumers need no compensating edit.
                    sites.push({ file, line, existing, columns, old: token.text, keep: unusual && !as,
                        forward: b.isReExport, risk });
                }
            }
            if (unusual && !matched) return { risk };
        }
    }
    return { sites };
}

module.exports = { protectPublicAliases, namespaceSites, alternateIdentifier, esmImportSites };
