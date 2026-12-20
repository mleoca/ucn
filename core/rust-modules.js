/**
 * core/rust-modules.js - Rust module tree (fix #377).
 *
 * A Rust source file is a module of a crate: crate roots are the files no
 * `mod` declaration loads, and a declared file's module path is its
 * parent's path plus the enclosing inline modules plus the declared name.
 * Inline `mod NAME { ... }` blocks are modules too. A file several `mod`
 * declarations load (`tests/common/mod.rs` under each integration test) is
 * a module of each of them (fix #525): `moduleOf` answers with its first
 * placement, `placementsOf` with all, and `entries` holds every one.
 *
 * `rustPathModule` resolves the qualifier of a path call (`crate::a::b`,
 * `super::super`, `self::inner`, `net::conn`) from the call site's own
 * module to the module entries (file + inline chain) that hold its items;
 * `rustModuleItems` lists the definitions of a name declared directly in
 * those modules. Anything the tree cannot prove (a `use` alias, an extern
 * crate, a type, a re-export) resolves to null: the caller keeps its other
 * evidence rules.
 */

'use strict';

const { rustModDeclarationFiles, rustInlineModules, rustInlineChainAt } = require('./imports');

const FUNCTION_KINDS = new Set(['function', 'method', 'constructor', 'static']);
const PLACEMENT_LIMIT = 64;

function isRustEntry(entry) {
    return entry?.language === 'rust';
}

function moduleTree(index) {
    const memo = index._rustScopeMemo || (index._rustScopeMemo = new Map());
    const cached = memo.get('\x01rustModuleTree');
    if (cached) return cached;
    const parents = new Map(); // child file -> [{ file, chain, name }], the first declaration first
    const inlineByFile = new Map();
    const exists = candidate => isRustEntry(index.files.get(candidate));
    for (const [file, entry] of index.files) {
        if (!isRustEntry(entry)) continue;
        const inline = rustInlineModules(entry);
        inlineByFile.set(file, inline);
        rustModDeclarationFiles(file, entry, exists, inline, (detail, child) => {
            const chain = rustInlineChainAt(inline, detail.line, detail.statementStart);
            const declarations = parents.get(child);
            const placement = { file, chain, name: detail.module, start: detail.statementStart };
            if (!declarations) parents.set(child, [placement]);
            else if (!declarations.some(parent => parent.file === file && parent.name === detail.module &&
                parent.chain.length === chain.length && parent.chain.every((part, i) => part === chain[i]))) {
                declarations.push(placement);
            }
        });
    }
    const fileModules = new Map(); // file -> { root, segs }
    const moduleOf = (file, seen = new Set()) => {
        const hit = fileModules.get(file);
        if (hit) return hit;
        const parent = parents.get(file)?.[0];
        let result;
        if (!parent || seen.has(file)) {
            result = { root: file, segs: [] };
        } else {
            seen.add(file);
            const up = moduleOf(parent.file, seen);
            result = { root: up.root, segs: [...up.segs, ...parent.chain, parent.name] };
        }
        fileModules.set(file, result);
        return result;
    };
    // Every module a file is (fix #525), `moduleOf`'s first. A file loaded
    // through more than PLACEMENT_LIMIT declaration paths keeps the first.
    const filePlacements = new Map(); // file -> [{ root, segs }]
    const placementsOf = (file, seen = new Set()) => {
        const hit = filePlacements.get(file);
        if (hit) return hit;
        const declarations = parents.get(file);
        const result = [moduleOf(file)];
        if (!declarations || seen.has(file)) return result;
        seen.add(file);
        const keys = new Set([`${result[0].root}\0${result[0].segs.join('::')}`]);
        for (const parent of declarations) {
            for (const up of placementsOf(parent.file, seen)) {
                const placement = { root: up.root, segs: [...up.segs, ...parent.chain, parent.name] };
                const key = `${placement.root}\0${placement.segs.join('::')}`;
                if (keys.has(key) || result.length >= PLACEMENT_LIMIT) continue;
                keys.add(key);
                result.push(placement);
            }
        }
        seen.delete(file);
        // An answer cut at a declaration cycle is not kept.
        if (seen.size === 0) filePlacements.set(file, result);
        return result;
    };
    const entries = new Map(); // root \0 path -> [{ file, chain }]
    const add = (root, segs, file, chain) => {
        const key = `${root}\0${segs.join('::')}`;
        if (!entries.has(key)) entries.set(key, []);
        entries.get(key).push({ file, chain });
    };
    for (const [file, inline] of inlineByFile) {
        for (const own of placementsOf(file)) {
            add(own.root, own.segs, file, []);
            for (const mod of inline) {
                const chain = rustInlineChainAt(inline, mod.startLine, mod.start);
                add(own.root, [...own.segs, ...chain], file, chain);
            }
        }
    }
    const tree = { moduleOf, placementsOf, entries, inlineByFile, parents };
    memo.set('\x01rustModuleTree', tree);
    return tree;
}

// A method can be absent even when its immediate impl is unconditional.
// Check its own attributes, enclosing items, and every out-of-line mod
// declaration up to the crate root. A cfg_attr can apply another cfg.
function rustMethodUngated(index, member) {
    if (member.macroExpansion) return false;
    const tree = moduleTree(index);
    const memo = index._opMemo?.('rustProbeDeclaration', () => new Map());
    const conditional = attr => {
        const header = attr.firstNamedChild;
        const name = header?.firstNamedChild?.text;
        if (name === 'cfg' || name === 'r#cfg') return true;
        if (name !== 'cfg_attr' && name !== 'r#cfg_attr') return false;
        // A lint, documentation or crate feature attribute alone
        // does not remove a declaration. A cfg nested in cfg_attr can.
        const args = header.childForFieldName('arguments');
        return !args || args.hasError || args.descendantsOfType('identifier')
            .some(id => id.text === 'cfg' || id.text === 'r#cfg');
    };
    const comments = node => node.type === 'line_comment' || node.type === 'block_comment';
    const visit = (file, start, kind, depth) => {
        if (!Number.isInteger(start) || depth > 32) return false;
        const key = file + ':' + start;
        if (memo?.has(key)) return memo.get(key);
        memo?.set(key, false);
        let ast;
        try { ast = index._getParsedTree(file, index._readFile(file), 'rust'); }
        catch { return false; }
        let item = ast?.rootNode.descendantForIndex(start);
        while (item && item.type !== kind) item = item.parent;
        if (!item) return false;
        if (kind === 'function_item') {
            const written = item.namedChildren.find(c => c.type === 'visibility_modifier')?.text;
            const recorded = member.modifiers?.find(m => m === 'pub' || m.startsWith('pub('));
            if (written !== recorded) return false;
        }
        for (let node = item; node; node = node.parent) {
            for (let prev = node.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
                if (comments(prev)) continue;
                if (prev.type !== 'attribute_item') break;
                if (conditional(prev)) return false;
            }
            // An inner attribute in the body applies to its function.
            const body = node.type === 'function_item' ? node.childForFieldName('body') : node;
            for (let child = body?.firstNamedChild; child; child = child.nextNamedSibling) {
                if (comments(child)) continue;
                if (child.type !== 'inner_attribute_item') break;
                if (conditional(child)) return false;
            }
        }
        const parents = tree.parents.get(file) || [];
        if (parents.length > 1 || parents.length && !visit(parents[0].file, parents[0].start, 'mod_item', depth + 1)) {
            return false;
        }
        memo?.set(key, true);
        return true;
    };
    return visit(member.file, member.sourceSpan?.start, 'function_item', 0);
}

/**
 * Module entries a path qualifier names from (filePath, line), or null when
 * the qualifier is not provably a module path of this crate.
 * @returns {{ root: string, segs: string[], entries: Array<{file: string, chain: string[]}> }|null}
 */
function rustPathModule(index, filePath, line, qualifier, startIndex) {
    if (!isRustEntry(index.files.get(filePath)) || !qualifier) return null;
    const tree = moduleTree(index);
    const inline = tree.inlineByFile.get(filePath) || [];
    // The answer depends on the line only through the inline modules around
    // it (fix #405: path calls asked once per site; fix #405b: files with
    // inline modules too).
    const memo = tree.pathMemo || (tree.pathMemo = new Map());
    let byFile = memo.get(filePath);
    if (!byFile) memo.set(filePath, byFile = new Map());
    const chain = inline.length > 0 ? rustInlineChainAt(inline, line, startIndex) : null;
    const key = chain?.length > 0 ? `${chain.join('::')}\0${qualifier}` : qualifier;
    let resolved = byFile.get(key);
    if (resolved === undefined) {
        resolved = resolvePathModule(tree, filePath, qualifier, chain);
        byFile.set(key, resolved);
    }
    return resolved;
}

function resolvePathModule(tree, filePath, qualifier, chain) {
    const segments = String(qualifier).split('::');
    if (segments.some(segment => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(segment))) return null;
    const own = tree.moduleOf(filePath);
    const current = [...own.segs, ...(chain || [])];
    const has = segs => tree.entries.has(`${own.root}\0${segs.join('::')}`);
    let segs;
    let i = 0;
    if (segments[0] === 'crate') {
        segs = [];
        i = 1;
    } else if (segments[0] === 'self' || segments[0] === 'super') {
        segs = current;
        if (segments[0] === 'self') i = 1;
        while (segments[i] === 'super') {
            if (segs.length === 0) return null;
            segs = segs.slice(0, -1);
            i++;
        }
    } else {
        // A leading plain name is a child module of the current module; a
        // `use` binding, extern crate, or type is not the tree's to prove.
        segs = current;
    }
    for (; i < segments.length; i++) {
        const next = [...segs, segments[i]];
        if (!has(next)) return null;
        segs = next;
    }
    return { root: own.root, segs, entries: tree.entries.get(`${own.root}\0${segs.join('::')}`) || [] };
}

/**
 * Does function `outer` enclose item `inner`? By source spans (byte offsets;
 * generated items carry ordered fractional offsets within their expansion),
 * else by lines.
 */
function rustItemEncloses(outer, inner) {
    const a = outer.sourceSpan;
    const b = inner.sourceSpan;
    if (Number.isFinite(a?.start) && Number.isFinite(a?.end) && Number.isFinite(b?.start) && Number.isFinite(b?.end)) {
        return a.start <= b.start && a.end >= b.end && (a.start !== b.start || a.end !== b.end);
    }
    return outer.startLine <= inner.startLine && outer.endLine >= inner.endLine &&
        !(outer.startLine === inner.startLine && outer.name === inner.name);
}

/**
 * Definitions of `name` declared as items directly in the resolved module
 * (not inside an impl, trait, nested inline module, or function body).
 */
function rustModuleItems(index, resolved, name) {
    if (!resolved?.entries?.length) return [];
    const tree = moduleTree(index);
    const out = [];
    for (const def of index.symbols.get(name) || []) {
        if (def.className || def.receiver || def.type === 'module' || def.type === 'field' ||
            def.type === 'macro' || def.type === 'impl') continue;
        const entry = resolved.entries.find(candidate => candidate.file === def.file);
        if (!entry) continue;
        const chain = rustInlineChainAt(tree.inlineByFile.get(def.file) || [], def.startLine, def.sourceSpan?.start);
        if (chain.length !== entry.chain.length || chain.some((part, k) => part !== entry.chain[k])) continue;
        const fileEntry = index.files.get(def.file);
        const nested = (fileEntry?.symbols || []).some(symbol => symbol !== def &&
            FUNCTION_KINDS.has(symbol.type) && rustItemEncloses(symbol, def));
        if (nested) continue;
        out.push(def);
    }
    return out;
}

/**
 * The crate root and module path of a source position (fix #399), or null
 * for a file that is not Rust.
 * @returns {{ root: string, segs: string[] }|null}
 */
function rustModulePathAt(index, filePath, line, startIndex) {
    if (!isRustEntry(index.files.get(filePath))) return null;
    const tree = moduleTree(index);
    const own = tree.moduleOf(filePath);
    return { root: own.root, segs: [...own.segs, ...rustInlineChainAt(tree.inlineByFile.get(filePath) || [], line, startIndex)] };
}

/**
 * Is an item with Rust visibility `modifiers`, declared at (file, line),
 * accessible at (siteFile, siteLine)? `pub` items are; `pub(crate)` ones
 * within their crate; private, `pub(self)` and `pub(super)` items within
 * the module tree under their module (or its parent). `pub(in path)` and
 * unknown layouts are not provable (false).
 */
function rustItemAccessible(index, modifiers, file, line, siteFile, siteLine, startIndex, siteIndex) {
    const mods = (modifiers || []).map(m => String(m).replace(/\s+/g, ''));
    if (mods.includes('pub')) return true;
    let item = rustModulePathAt(index, file, line, startIndex);
    let site = rustModulePathAt(index, siteFile, siteLine, siteIndex);
    if (!item || !site) return false;
    if (item.root !== site.root) {
        // A file several crates load is a module of each (fix #525): the
        // item and the site are read in a crate that holds both.
        const tree = moduleTree(index);
        const at = (placement, path, position, offset) => ({ root: placement.root, segs: [...placement.segs,
            ...rustInlineChainAt(tree.inlineByFile.get(path) || [], position, offset)] });
        const sites = tree.placementsOf(siteFile);
        let shared = null;
        for (const placed of tree.placementsOf(file)) {
            const other = sites.find(candidate => candidate.root === placed.root);
            if (other) { shared = [placed, other]; break; }
        }
        if (!shared) return false;
        item = at(shared[0], file, line, startIndex);
        site = at(shared[1], siteFile, siteLine, siteIndex);
    }
    if (mods.includes('pub(crate)')) return true;
    let scope = item.segs;
    if (mods.includes('pub(super)')) {
        if (scope.length === 0) return false;
        scope = scope.slice(0, -1);
    } else if (mods.some(m => m.startsWith('pub(') && m !== 'pub(self)')) {
        return false;
    }
    return scope.length <= site.segs.length && scope.every((seg, i) => site.segs[i] === seg);
}

module.exports = { rustPathModule, rustModuleItems, rustModulePathAt, rustItemAccessible, rustItemEncloses,
    rustMethodUngated, moduleTree };
