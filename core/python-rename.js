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
        if (!names.size) continue;
        const tree = fileTree(index, abs, entry);
        if (!tree) return edits[0];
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

module.exports = { pythonAlternativeImports, pythonReceiverRenameRisk };
