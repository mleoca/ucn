'use strict';

const { getParser, safeParse, langTraits } = require('../languages');
const { sameNode } = require('../languages/utils');
const { declarationIdentity, sameDeclaration } = require('./provenance');
const { walkRustUseTree, rustBlockUsePath, rustBlockScopeBinding, rustPlainPathText, typePathScopeBinding } = require('../languages/rust');
const { resolveRustUsePath, rustUseBindingPath, resolveRustName, rustPathFunction } = require('./rust-names');
const { rustPathModule, rustModuleItems, rustModulePathAt } = require('./rust-modules');

// A path in value position can denote a free function rather than a
// member. Resolve the entire path at this token, including block imports.
// A path exposed only through a renamed re-export keeps its local spelling.
function rustFunctionValueTarget(index, ref, name) {
    if (!Number.isInteger(ref.column)) return null;
    const source = index._readFile(ref.file);
    const language = index.files.get(ref.file).language;
    const tree = index._getParsedTree(ref.file, source, language) || safeParse(getParser(language), source);
    const node = tree?.rootNode.descendantForPosition({ row: ref.line - 1, column: ref.column });
    const path = node?.parent;
    if (path?.type !== 'scoped_identifier' || path.hasError || !sameNode(path.childForFieldName('name'), node) ||
        node.text !== name || path.parent?.type === 'scoped_identifier') return null;
    const receiver = rustPlainPathText(path.childForFieldName('path'));
    if (!receiver) return null;
    const resolved = rustPathFunction(index, ref.file, {
        name, receiver, line: ref.line, callStart: path.startIndex,
        receiverScopeBinding: typePathScopeBinding(path, receiver),
    }, { followRenames: true });
    return resolved && !resolved.renamed && !resolved.conditional && resolved.items.length === 1
        ? resolved.items[0] : null;
}

// A bare function name in a macro_rules template resolves where the macro
// is invoked. An import or item emitted by the template itself can shadow
// that binding, but the token tree has no lexical declarations of its own.
function templateMayBind(token, name) {
    for (let group = token?.parent; group?.type === 'token_tree'; group = group.parent) {
        let importing = false;
        for (const child of group.children) {
            if (child.type === 'use') importing = true;
            else if (child.type === ';') importing = false;
            else if (child.type === 'identifier' && child.text === name &&
                (importing || child.previousSibling?.type === 'fn')) return true;
            else if (importing && (child.type === '*' || child.type === 'token_tree' &&
                child.descendantsOfType(['identifier', '*']).some(n => n.type === '*' || n.text === name))) return true;
        }
    }
    return false;
}

// Only a veto. Names and aliases locate possible expansions, never prove
// one. Compare the planned template edit with each invocation's value scope
// and hold a conflicting rename on either side of the shadow (fix #1014).
function rustMacroCallRisk(index, name, closure, sites) {
    const targets = closure.map(declarationIdentity);
    const matches = candidate => targets.some(target => sameDeclaration(declarationIdentity(candidate), target));
    const treeOf = file => {
        const lang = index.files.get(file)?.language;
        if (!langTraits(lang)?.itemScopeResolution) return null;
        const source = index._readFile(file);
        return index._getParsedTree(file, source, lang) || safeParse(getParser(lang), source);
    };
    // An imported alias is indexed as the callee under its local spelling.
    const aliasFiles = new Map();
    for (const [file, entry] of index.files) {
        if (!langTraits(entry.language)?.itemScopeResolution) continue;
        for (const imp of entry.importBindings || []) {
            if (!imp.alias || !index.calleeIndex.get(imp.alias)?.has(file)) continue;
            if (!aliasFiles.has(imp.name)) aliasFiles.set(imp.name, new Set());
            aliasFiles.get(imp.name).add(file);
        }
    }
    const seen = new Set();
    for (const { site, edited } of sites) {
        const token = treeOf(site.file)?.rootNode.descendantForPosition({ row: site.line - 1, column: site.column });
        if (templateMayBind(token, name)) return site;
        const key = site.file + '\0' + site.macroName + '\0' + edited;
        if (seen.has(key)) continue;
        seen.add(key);
        const queue = new Set([site.macroName]);
        for (const macroName of queue) {
            if (queue.size > 64) return site;
            const files = new Set([site.file, ...(index.calleeIndex.get(macroName) || []),
                ...(aliasFiles.get(macroName) || [])]);
            for (const file of files) {
                const tree = treeOf(file);
                if (!tree) continue;
                const names = new Set([macroName]);
                for (const imp of index.files.get(file).importBindings || []) {
                    if (imp.name === macroName && imp.alias) names.add(imp.alias);
                }
                // Follow a forwarding template to its outer invocation.
                for (const macro of tree.rootNode.descendantsOfType('macro_definition')) {
                    const wrapper = macro.childForFieldName('name')?.text;
                    if (wrapper && macro.descendantsOfType('identifier').some(id =>
                        id.nextSibling?.type === '!' && names.has(id.text))) queue.add(wrapper);
                }
                for (const invocation of tree.rootNode.descendantsOfType('macro_invocation')) {
                    const macro = invocation.childForFieldName('macro');
                    if (!names.has((macro?.childForFieldName('name') || macro)?.text)) continue;
                    const line = invocation.startPosition.row + 1;
                    const binding = rustBlockScopeBinding(invocation, name, 'value');
                    const result = resolveRustName(index, file, line, name, 'value', binding,
                        { startIndex: invocation.startIndex });
                    if (result?.defs?.some(def => matches(def) !== edited) ||
                        (!result?.defs?.length && binding && edited)) return site;
                }
            }
        }
    }
    return null;
}

// Rust binds each terminal use-tree leaf separately. The module path and a
// distinct local alias stay unchanged, even if they contain the old name.
function importsOf(tree) {
    const leaves = [];
    for (const statement of tree.rootNode.descendantsOfType('use_declaration')) {
        const argument = statement.childForFieldName('argument');
        walkRustUseTree(argument, '', leaf => {
            if (leaf.glob) return;
            const path = leaf.node.type === 'use_as_clause'
                ? leaf.node.childForFieldName('path') : leaf.node;
            const source = path?.type === 'scoped_identifier' ? path.childForFieldName('name') : path;
            if (source?.type !== 'identifier') return;
            leaves.push({ ...leaf, statement, source, line: statement.startPosition.row + 1 });
        });
    }
    return leaves;
}

function visibleImports(leaves, node, name) {
    for (let scope = node.parent; scope; scope = scope.parent) {
        if (!['block', 'source_file', 'declaration_list'].includes(scope.type)) continue;
        const found = leaves.filter(leaf => leaf.local === name && sameNode(leaf.statement.parent, scope));
        if (found.length || scope.type === 'declaration_list') return found;
    }
    return [];
}

function sameModule(index, file, leaf, target) {
    const source = rustModulePathAt(index, file, leaf.line, leaf.statement.startIndex);
    return source && target && source.root === target.root &&
        source.segs.length === target.segs.length && source.segs.every((segment, i) => segment === target.segs[i]);
}

// Cargo lookup can be unavailable for an individual file. Follow only
// module paths the project's module tree can place and explicit aliases
// visible in this scope. A module body does not inherit its parent's use.
function directItems(index, file, leaf, leaves, seen = new Set()) {
    if (seen.has(leaf) || seen.size >= 16) return [];
    seen.add(leaf);
    const parts = leaf.path.split('::');
    const name = parts.pop();
    if (!parts.length) return [];
    let site = leaf;
    while (!['crate', 'self', 'super'].includes(parts[0])) {
        const found = visibleImports(leaves, site.statement, parts[0]).filter(other => other !== site);
        if (!found.length) break;
        if (found.length !== 1 || seen.has(found[0])) return [];
        site = found[0];
        seen.add(site);
        parts.splice(0, 1, ...site.path.split('::'));
    }
    const module = rustPathModule(index, file, site.line, parts.join('::'), site.statement.startIndex);
    if (!module) return [];
    const items = rustModuleItems(index, module, name);
    if (items.length) return items;
    // A module may re-export a sibling's item instead of declaring it.
    const reexports = leaves.filter(other => other.local === name &&
        other.statement.parent.type !== 'block' && sameModule(index, file, other, module));
    return reexports.length === 1 ? directItems(index, file, reexports[0], leaves, seen) : [];
}

// A bare use in an unplaced crate can have weaker evidence than the import
// itself. Do not offer a partial rename when those two answers disagree.
function conflictingUse(index, file, tree, leaves, name, changes, relative, matches) {
    if (!leaves.some(leaf => leaf.other && leaf.local === name)) return null;
    for (const change of changes) {
        if (change.file !== relative || change._edit?.oldName !== name) continue;
        for (const column of change._edit.columns) {
            const node = tree.rootNode.descendantForPosition({ row: change.line - 1, column });
            if (node?.type !== 'identifier' || node.text !== name) continue;
            if (node.parent.type === 'scoped_identifier' || ['.', '::'].includes(node.previousSibling?.type)) continue;
            const imports = visibleImports(leaves, node, name);
            if (imports.length !== 1 || !imports[0].other) continue;
            const binding = rustBlockScopeBinding(node, name, 'value');
            if (binding?.innerGlobs || binding?.kind === 'globs') {
                const named = resolveRustName(index, file, change.line, name, 'value', binding, { startIndex: node.startIndex });
                if (named?.defs?.length && named.defs.every(matches)) continue;
            }
            return imports[0].line;
        }
    }
    return null;
}

function rustUseRenameSites(index, file, name, closure, changes) {
    const entry = index.files.get(file);
    const content = index._readFile(file);
    const tree = index._getParsedTree(file, content, entry.language) || safeParse(getParser(entry.language), content);
    if (!tree) return { sites: [] };
    const leaves = importsOf(tree);
    const targets = closure.map(declarationIdentity);
    const matches = candidate => targets.some(target => sameDeclaration(declarationIdentity(candidate), target));
    const lines = new Map();
    function add(node, review) {
        const line = node.startPosition.row + 1;
        if (!lines.has(line)) lines.set(line, { line, columns: [], review: false });
        const site = lines.get(line);
        site.columns.push(node.startPosition.column);
        if (review) site.review = true;
    }
    for (const leaf of leaves) {
        if (leaf.original !== name || leaf.source.text !== name) {
            // A conditional re-export can supply the pin's own spelling
            // in the configurations that do not compile its declaration.
            if (leaf.local === name && leaf.node.type === 'use_as_clause' &&
                entry.importDetails?.some(detail => detail.line === leaf.line && detail.conditions?.length) &&
                entry.exportDetails?.some(detail => detail.line === leaf.line && detail.alias === name) &&
                closure.some(def => def.file === file && def.conditions?.length &&
                    sameModule(index, file, leaf, rustModulePathAt(index, file, def.startLine, def.sourceSpan?.start)))) {
                add(leaf.node.childForFieldName('alias'), false);
            } else if (leaf.local === name) leaf.other = true;
            continue;
        }
        const localPath = rustBlockUsePath(leaf.statement.parent, leaf.path);
        const path = rustUseBindingPath(file, leaf.path, localPath);
        const named = path && resolveRustUsePath(index, file, leaf.line, path, 'value', leaf.statement.startIndex);
        // A module-relative fallback can disagree with rustc's default
        // edition in a standalone file. Hold only plans in this crate.
        if (named?.uncertainEdition) {
            if (closure.some(def => rustModulePathAt(index, def.file, def.startLine, def.sourceSpan?.start)
                ?.root === named.uncertainEdition)) add(leaf.source, true);
            continue;
        }
        // A local alias or item shadows the module. Never resolve a
        // failed lookup through the physical module of the old spelling.
        if (!named && localPath !== leaf.path) {
            if (closure.some(def => def.file === file ||
                rustModulePathAt(index, file, leaf.line, leaf.statement.startIndex)?.root ===
                rustModulePathAt(index, def.file, def.startLine, def.sourceSpan?.start)?.root)) add(leaf.source, true);
            continue;
        }
        const head = leaf.path.split('::')[0];
        const items = named ? named.defs || [] : directItems(index, file, leaf, leaves);
        if (named?.external || items.length && !items.some(matches) ||
            !items.length && langTraits(entry.language).standardPathRoots.includes(head)) {
            leaf.other = true;
            continue;
        }
        if (!items.length && !closure.some(def => def.file === file)) continue;
        const review = !items.length || !items.every(matches);
        add(leaf.source, review);
        if (leaf.node.type === 'use_as_clause' && leaf.local === name) {
            add(leaf.node.childForFieldName('alias'), review);
        }
    }
    return { sites: [...lines.values()].sort((a, b) => a.line - b.line),
        conflict: conflictingUse(index, file, tree, leaves, name, changes, entry.relativePath, matches) };
}

module.exports = { rustUseRenameSites, rustFunctionValueTarget, rustMacroCallRisk };
