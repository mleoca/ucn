'use strict';

const path = require('node:path');
const { familyOf } = require('../languages/lexical-scope');
const { codeUnitCompare } = require('./shared');
const { nodeBuiltinMember, nodeFileArgument } = require('./node-file-arguments');

const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises']);
const FS_READS = new Set(['readFile', 'readFileSync', 'createReadStream']);

// A source-relative file argument at a Node filesystem read is evidence of
// a resource dependency. Module imports and their transitive graph stay separate.
function resourceReads(index, target, direction) {
    const sites = [];
    for (const [filePath, entry] of index.files) {
        if (direction === 'imports' && filePath !== target) continue;
        if (familyOf(entry.language) !== 'js' || !entry.imports?.some(module => FS_MODULES.has(module))) continue;
        let content;
        try { content = index._readFile(filePath); } catch { continue; }
        const tree = index._getParsedTree(filePath, content, entry.language);
        if (!tree) continue;
        const ctx = { filePath, entry, tree, sites: new Map() };
        const names = new Set(FS_READS);
        for (const binding of entry.importBindings || []) {
            if (FS_MODULES.has(binding.module) && FS_READS.has(binding.name) && binding.alias) names.add(binding.alias);
        }
        for (const call of tree.rootNode.descendantsOfType('call_expression')) {
            const callee = call.childForFieldName('function');
            if (!names.has(callee?.type === 'identifier' ? callee.text : callee?.childForFieldName('property')?.text)) continue;
            let reader = nodeBuiltinMember(callee, 'fs', ctx);
            if (!FS_READS.has(reader)) {
                reader = nodeBuiltinMember(callee, 'fs/promises', ctx);
                if (reader !== 'readFile') continue;
            }
            const argument = call.childForFieldName('arguments')?.namedChildren.find(node => node.type !== 'comment');
            const value = nodeFileArgument(argument, ctx);
            if (!value || !path.isAbsolute(value.path)) continue;
            const resource = index.files.get(value.path);
            if (!resource) continue;
            const outgoing = direction !== 'importers' && filePath === target;
            if (!outgoing && value.path !== target) continue;
            sites.push({
                file: entry.relativePath, line: call.startPosition.row + 1, column: call.startPosition.column,
                reader, resource: resource.relativePath, pathLine: value.line,
            });
        }
    }
    return sites.sort((a, b) => codeUnitCompare(a.file, b.file) || a.line - b.line || a.column - b.column);
}

module.exports = { resourceReads };
