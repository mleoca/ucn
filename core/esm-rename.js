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
function aliasLookup(index, name) {
    const lookup = esmTables(index), answers = new Map();
    return entry => {
        if (!entry) return null;
        if (answers.has(entry)) return answers.get(entry);
        const pending = new Set([entry]);
        let fixed = false, moves = false, incomplete = false;
        for (const file of pending) {
            const table = lookup(file);
            if (!table) continue;
            const route = table.explicit.get(name);
            const link = table.members.get(name);
            if (file.parseRecovery || link === null || link?.typeOnly) incomplete = true;
            if (route) {
                if (route.typeOnly || route.spec && !route.source) incomplete = true;
                if (route.exp.alias && (route.exp.name !== name || route.exp.alias !== name) ||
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
        const verdict = !fixed ? null : incomplete || moves ? 'mixed' : 'fixed';
        answers.set(entry, verdict);
        return verdict;
    };
}

function protectPublicAliases(index, def, changes, retain) {
    const name = def.name;
    const origin = index.files.get(def.file);
    if (!origin || def.lexicalScopeStartLine != null || inJsNamespace(origin, def)) return null;
    // Avoid constructing an export inventory for ordinary rename queries.
    if (![...index.files.values()].some(entry =>
        entry.exportDetails?.some(e => e.alias && publicName(e.alias) === name &&
            (e.name !== name || e.alias !== name)) ||
        entry.importBindings?.some(b => b.kind === 'named' && b.alias === name && b.name !== name))) return null;

    const lookup = aliasLookup(index, name);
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
            files.set(file, fixed.size || dynamic || local ?
                { entry, provider, fixed, dynamic, memo: new Map() } : null);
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
                    const route = provider(stmt.childForFieldName('source').text.slice(1, -1));
                    if (route === 'mixed') return risk;
                    if (route === 'fixed') continue;
                    keep.push(column);
                    continue;
                }
            }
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
            if (dynamic || receiver && !independent && [...fixed.keys()].some(b => !b.isReExport)) return risk;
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

module.exports = { protectPublicAliases };
