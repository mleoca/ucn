/**
 * core/rust-names.js - Rust name resolution by item scopes (fix #422).
 *
 * A Rust name resolves through the scopes that bind it, innermost first:
 * the blocks around the site (their items and `use` declarations, recorded
 * on call records as `scopeBinding` by the parser), then the module the
 * site belongs to. A module binds a name by an item it declares or an
 * explicit `use`, which shadow its glob imports; a module never sees its
 * parent's names except through a `use`. Types, values and macros are
 * separate namespaces: a `mod x` never hides a function `x`.
 *
 * `resolveRustName` answers with the project definitions a name denotes
 * (`{ defs }`; configuration alternatives give several), `{ external }` for a
 * name bound outside the project (a standard-library path, or a value no
 * project scope binds: the prelude), or null when the module tree cannot
 * decide (a module whose item macros or includes may declare names, an
 * unresolvable path, a file the module tree cannot place). Callers keep
 * their other evidence rules for null.
 *
 * Conditional binders (fix #525): an item or `use` under `#[cfg(..)]` binds
 * its name, and shadows what lies behind it, only where its predicates
 * hold. When every binder of a name is conditional and their predicates do
 * not cover every configuration, the scope behind (the module's globs; for
 * a block, the scopes around it) still binds the name elsewhere. A name
 * that imports bind to different things in different configurations is
 * `conditional`: a reader that asks for alternatives gets `{ defs,
 * conditional: true }`, every other reader the answer it would get without
 * the conditional binders' fallback, or null where that answer would name
 * one configuration's binding as the only one. `settled` lists the
 * definitions of a conditional answer the name reaches wherever they are
 * compiled: the items the binding scope itself declares, while its binders
 * leave no configuration to the scope behind (`#[cfg(not(x))] fn f` beside
 * `#[cfg(x)] use other::f`). `open: true` marks an answer whose binders are
 * all conditional while the scope behind them is undecided: its items are
 * bound, others may be too.
 */

'use strict';

const path = require('path');
const { moduleTree, rustItemEncloses } = require('./rust-modules');
const { rustInlineChainAt, findCargoRoot, workspaceCrateRegistry } = require('./imports');

const FUNCTION_KINDS = new Set(['function', 'method', 'constructor', 'static']);
const TYPE_KINDS = new Set(['struct', 'enum', 'union', 'trait', 'type', 'module']);
const ITEM_KINDS = new Set(['function', 'state', 'struct', 'enum', 'union', 'trait', 'type', 'module']);

const UNKNOWN = Object.freeze({ unknown: true });
const ABSENT = Object.freeze({ absent: true });
const EXTERNAL = Object.freeze({ external: true });

function inNamespace(def, ns) {
    if (def.className || def.receiver) return false;
    if (ns === 'type') return TYPE_KINDS.has(def.type);
    if (def.type === 'function' || def.type === 'state') return true;
    return def.type === 'struct' && (def.valueShape === 'unit' || def.valueShape === 'tuple');
}

function stateOf(index) {
    const memo = index._rustScopeMemo || (index._rustScopeMemo = new Map());
    let state = memo.get('\x01rustNames');
    if (!state) {
        state = { lookups: new Map(), contents: new Map(), inProgress: new Set(), crates: new Map(),
            properRoots: new Map(), standalone: new Set(), standard: null, answers: new Map() };
        memo.set('\x01rustNames', state);
    }
    return state;
}

function moduleObject(tree, root, segs) {
    const key = `${root}\0${segs.join('::')}`;
    const entries = tree.entries.get(key);
    return entries ? { root, segs, key, entries } : null;
}

/** The module a source position belongs to. */
function moduleAt(index, file, line, startIndex) {
    const tree = moduleTree(index);
    const own = tree.moduleOf(file);
    return moduleObject(tree, own.root, [...own.segs, ...rustInlineChainAt(tree.inlineByFile.get(file) || [], line, startIndex)]);
}

/**
 * File-level main evidence is insufficient when another source could
 * consume this file as a fragment. Explicit mod and #[path] edges already
 * have parents in the module tree. Keep unresolved placements and dynamic
 * include! paths open rather than treating an apparent entry as a root.
 */
function standaloneRoot(index, root, state) {
    if (!index.files.get(root)?.directMain) return false;
    if (!state.fragments) {
        state.fragments = new Set();
        for (const [file, entry] of index.files) {
            if (entry.language !== 'rust') continue;
            const details = entry.importDetails || [];
            if (entry.uncertainModulePath) state.uncertainPlacement = true;
            for (const macro of entry.itemMacros || []) {
                if (macro.name !== 'include') continue;
                const arg = details.find(detail => detail.type === 'include' &&
                    detail.statementStart === macro.statementStart);
                if (!arg?.module || arg.dynamic || arg.module.includes('\\')) state.uncertainPlacement = true;
                else state.fragments.add(path.resolve(path.dirname(file), arg.module));
            }
        }
    }
    return !state.uncertainPlacement && !state.fragments.has(root);
}

/**
 * Is `root` a Cargo target or a standalone entry? An unplaced file alone
 * is insufficient evidence of a crate root. A standalone target only
 * supports positive value lookups, never a proof of an unbound name.
 */
function isProperCrateRoot(index, root) {
    const state = stateOf(index);
    if (state.properRoots.has(root)) return state.properRoots.get(root);
    let proper = false;
    const cargo = findCargoRoot(path.dirname(root));
    if (cargo) {
        const rel = path.relative(cargo.root, root).split(path.sep);
        const src = path.relative(cargo.srcDir, root).split(path.sep);
        const base = rel[rel.length - 1];
        if (rel.length === 1 && (base === 'build.rs' || base === 'lib.rs' || base === 'main.rs')) proper = true;
        else if (src.length === 1 && (src[0] === 'lib.rs' || src[0] === 'main.rs')) proper = true;
        else if (src[0] === 'bin' && (src.length === 2 || (src.length === 3 && src[2] === 'main.rs'))) proper = true;
        else if (['tests', 'examples', 'benches'].includes(rel[0]) &&
            (rel.length === 2 || (rel.length === 3 && base === 'main.rs'))) proper = true;
        else if ((cargo.targetDirs || []).includes(path.dirname(root))) proper = true;
    } else if (standaloneRoot(index, root, state)) {
        state.standalone.add(root);
        proper = true;
    }
    state.properRoots.set(root, proper);
    return proper;
}

// Crates every target links without a manifest entry.
const SYSROOT_CRATES = new Set(['std', 'core', 'alloc', 'proc_macro', 'test']);

/** The dependency entry a manifest gives `name`, workspace inheritance followed. */
function manifestDependency(cargo, name) {
    let dep = cargo?.dependencies?.[name];
    if (!dep?.workspace || dep.path) return dep || null;
    for (let dir = path.dirname(cargo.root), seen = 0; seen < 16; seen++) {
        const workspace = findCargoRoot(dir);
        if (!workspace) break;
        const inherited = workspace.dependencies?.[dep.package || name];
        if (inherited && !inherited.workspace) return { ...inherited, ...(dep.package && { package: dep.package }) };
        const up = path.dirname(workspace.root);
        if (up === workspace.root) break;
        dir = up;
    }
    return dep;
}

/**
 * What a crate name denotes from `fromFile` (fix #422): `{ module }` (the
 * library crate root of the own package, a path dependency or a workspace
 * member), `{ external }` (a registry dependency or a sysroot crate), or
 * null.
 */
function crateRef(index, tree, fromFile, name) {
    const state = stateOf(index);
    const key = `${path.dirname(fromFile)}\0${name}`;
    if (state.crates.has(key)) return state.crates.get(key);
    let result = null;
    const cargo = findCargoRoot(path.dirname(fromFile));
    let srcDir = null;
    if (cargo?.packageName === name) {
        srcDir = cargo.srcDir;
    } else {
        const dep = manifestDependency(cargo, name);
        if (dep?.path) {
            const target = findCargoRoot(dep.path);
            if (target && path.resolve(target.root) === path.resolve(dep.path)) srcDir = target.srcDir;
        } else if (dep && !dep.workspace) {
            result = EXTERNAL;
        } else if (SYSROOT_CRATES.has(name)) {
            result = EXTERNAL;
        } else if (!dep) {
            const member = workspaceCrateRegistry(index.root).get(name);
            if (member) srcDir = member.srcDir;
        }
    }
    if (srcDir) {
        const lib = path.join(srcDir, 'lib.rs');
        if (index.files.get(lib)?.language === 'rust' && tree.moduleOf(lib).root === lib) {
            result = { module: moduleObject(tree, lib, []) };
        }
    }
    state.crates.set(key, result);
    return result;
}

function sameChain(a, b) {
    return a.length === b.length && a.every((part, i) => part === b[i]);
}

/**
 * The scopes a module's own declarations give: explicit `use` bindings by
 * local name, glob imports, and whether an item macro or include may add
 * names the index does not hold.
 */
function moduleContent(index, tree, mod) {
    const state = stateOf(index);
    let content = state.contents.get(mod.key);
    if (content) return content;
    const uses = new Map();
    const globs = [];
    let opaque = false;
    // Words an item macro of the module is given: names its expansion may
    // declare (a declared name shadows the module's globs).
    const macroWords = new Set();
    for (const entry of mod.entries) {
        const fileEntry = index.files.get(entry.file);
        if (!fileEntry) { opaque = true; continue; }
        const inline = tree.inlineByFile.get(entry.file) || [];
        const inModule = (line, start) => sameChain(rustInlineChainAt(inline, line, start), entry.chain);
        // A parse error may hide items, unless it lies inside a function
        // body (`&raw const x` an older grammar cannot read).
        if ((fileEntry.parseErrorRegions || []).some(([start, end]) => !(fileEntry.symbols || []).some(symbol =>
            FUNCTION_KINDS.has(symbol.type) && symbol.startLine <= start && symbol.endLine >= end))) opaque = true;
        for (const detail of fileEntry.importDetails || []) {
            if (detail.lexicalScopeStartLine != null || detail.line == null) continue;
            if (detail.type !== 'use' && detail.type !== 'use-glob' && detail.type !== 'include') continue;
            if (!inModule(detail.line, detail.statementStart)) continue;
            if (detail.type === 'include') { opaque = true; continue; }
            const site = { path: detail.module, file: entry.file, line: detail.line, startIndex: detail.statementStart,
                visibility: detail.visibility || null, isUse: true,
                conditions: detail.conditions || null };
            if (detail.type === 'use-glob') { globs.push(site); continue; }
            for (const local of detail.names || []) {
                if (!uses.has(local)) uses.set(local, []);
                uses.get(local).push(site);
            }
        }
        for (const macro of fileEntry.itemMacros || []) {
            if (!inModule(macro.line, macro.statementStart)) continue;
            for (const word of macro.words || []) macroWords.add(word);
        }
    }
    content = { uses, globs, opaque, macroWords };
    state.contents.set(mod.key, content);
    return content;
}

/** Items named `name` declared directly in a module, in namespace `ns`. */
function moduleItems(index, tree, mod, name, ns) {
    const out = [];
    for (const def of index.symbols.get(name) || []) {
        if (!ITEM_KINDS.has(def.type) || !inNamespace(def, ns) || def.lexicalScopeStartLine != null) continue;
        const entry = mod.entries.find(candidate => candidate.file === def.file);
        if (!entry) continue;
        const inline = tree.inlineByFile.get(def.file) || [];
        let chain = rustInlineChainAt(inline, def.startLine, def.sourceSpan?.start);
        // An inline module's own lines lie inside it.
        if (def.type === 'module' && inline.some(mod2 => mod2.name === def.name &&
            mod2.startLine === def.startLine && (mod2.start == null || mod2.start === def.sourceSpan?.start))) {
            chain = chain.slice(0, -1);
        }
        if (!sameChain(chain, entry.chain)) continue;
        const fileEntry = index.files.get(def.file);
        if ((fileEntry?.symbols || []).some(symbol => symbol !== def && FUNCTION_KINDS.has(symbol.type) &&
            rustItemEncloses(symbol, def))) continue;
        out.push(def);
    }
    return out;
}

function childModuleOf(tree, mod, def) {
    return moduleObject(tree, mod.root, [...mod.segs, def.name]);
}

/** Can a glob in `site` (module position) import an item with `modifiers` declared at (file, line)? */
function visibleFrom(index, visibility, file, line, startIndex, site) {
    const { rustItemAccessible } = require('./rust-modules');
    const mods = Array.isArray(visibility) ? visibility : visibility ? [visibility] : [];
    const normalized = mods.map(m => String(m).replace(/\s+/g, ''));
    if (normalized.some(m => m.startsWith('pub(in'))) return null;
    return rustItemAccessible(index, normalized, file, line, site.file, site.line, startIndex, site.startIndex);
}

const defKey = item => `${item.def.file}\0${item.def.startLine}\0${item.def.type}\0${item.def.name}\0${item.def.bindingId ?? ''}`;

function merge(results) {
    const defs = new Map();
    let external = false;
    let unknown = false;
    let cut = false;
    let conditional = false;
    let widened = false;
    for (const result of results) {
        if (result.cut) cut = true;
        if (result.conditional) conditional = true;
        if (result.widened) widened = true;
        if (result.unknown) unknown = true;
        else if (result.external) external = true;
        for (const item of result.defs || []) defs.set(defKey(item), item);
    }
    return { defs: [...defs.values()], external, unknown, cut,
        ...(conditional && { conditional }), ...(widened && { widened }) };
}

/**
 * A `#[cfg(..)]` predicate as a boolean formula over its options: `{ op:
 * 'all' | 'any' | 'not', args }`, `{ value }` for `true`/`false`, `{ atom }`
 * for an option (`unix`, `feature="x"`) or anything else, read whole.
 */
function parseCfgPredicate(text) {
    let i = 0;
    const word = () => {
        const start = i;
        while (i < text.length && /[A-Za-z0-9_#]/.test(text[i])) i++;
        return text.slice(start, i);
    };
    const balanced = () => {
        for (let depth = 0; i < text.length; i++) {
            if (text[i] === '"') { string(); i--; continue; }
            if (text[i] === '(') depth++;
            else if (text[i] === ')' && --depth === 0) { i++; return; }
        }
        throw new Error('unbalanced');
    };
    const string = () => {
        for (i++; i < text.length; i++) {
            if (text[i] === '\\') i++;
            else if (text[i] === '"') { i++; return; }
        }
        throw new Error('unterminated');
    };
    const predicate = () => {
        const start = i;
        const name = word();
        if (!name) throw new Error('predicate');
        if (text[i] === '(') {
            if (name !== 'all' && name !== 'any' && name !== 'not') {
                balanced();
                return { atom: text.slice(start, i) };
            }
            i++;
            const args = [];
            while (text[i] !== ')') {
                if (i >= text.length) throw new Error('unbalanced');
                args.push(predicate());
                if (text[i] === ',') i++;
                else if (text[i] !== ')') throw new Error('separator');
            }
            i++;
            if (name === 'not' && args.length !== 1) throw new Error('not');
            return { op: name, args };
        }
        if (text[i] === '=') {
            i++;
            word();
            if (text[i] !== '"') throw new Error('value');
            string();
            return { atom: text.slice(start, i) };
        }
        if (name === 'true' || name === 'false') return { value: name === 'true' };
        return { atom: name };
    };
    try {
        const formula = predicate();
        if (i !== text.length) throw new Error('trailing');
        return formula;
    } catch (e) {
        return { atom: text };
    }
}

const CFG_ATOM_LIMIT = 10;
const coverMemo = new Map();

/**
 * Do the binders' predicates cover every configuration (fix #525)? Each
 * binder is compiled where all of its predicates hold; the answer is yes
 * only when every assignment of the options they read compiles one of them
 * (options are taken as independent, so `unix` beside `windows` is not a
 * cover). More than CFG_ATOM_LIMIT options: not proven.
 */
function coversEveryConfiguration(binders) {
    if (binders.some(conditions => !conditions || conditions.length === 0)) return true;
    const key = binders.map(conditions => conditions.join('\x01')).join('\x02');
    if (coverMemo.has(key)) return coverMemo.get(key);
    const formulas = binders.map(conditions => conditions.map(parseCfgPredicate));
    const atoms = new Map();
    const collect = formula => {
        if (formula.atom != null && !atoms.has(formula.atom)) atoms.set(formula.atom, atoms.size);
        for (const arg of formula.args || []) collect(arg);
    };
    for (const formula of formulas.flat()) collect(formula);
    let covers = atoms.size <= CFG_ATOM_LIMIT;
    const holds = (formula, row) => {
        if (formula.value != null) return formula.value;
        if (formula.atom != null) return (row >> atoms.get(formula.atom)) & 1;
        if (formula.op === 'not') return !holds(formula.args[0], row);
        return formula.op === 'all' ? formula.args.every(arg => holds(arg, row))
            : formula.args.some(arg => holds(arg, row));
    };
    for (let row = 0; covers && row < (1 << atoms.size); row++) {
        covers = formulas.some(all => all.every(formula => holds(formula, row)));
    }
    if (coverMemo.size > 4096) coverMemo.clear();
    coverMemo.set(key, covers);
    return covers;
}

/**
 * What the explicit binders of a name give with the scope behind them (fix
 * #525). `binders` are the bindings found (`{ result, conditions, use }`,
 * conditions null for one every configuration compiles); `behind()` answers
 * for the scope they shadow.
 */
function bindExplicit(binders, behind) {
    const merged = merge(binders.map(binder => binder.result));
    const cut = merged.cut;
    if (merged.unknown) return { unknown: true, cut };
    const allConditional = binders.every(binder => binder.conditions);
    const marks = { ...(merged.conditional && { conditional: true }), ...(merged.widened && { widened: true }) };
    const sets = binders.map(binder => (binder.result.defs || []).map(defKey).sort().join('\x01'));
    // Binders of different things, each compiled under its own predicate.
    const family = allConditional && sets.some(set => set !== sets[0]);
    // An item the scope declares is the name's binding wherever that item
    // is compiled; so is one an import carries over, unless the import is
    // one of a family's alternatives.
    const settled = new Set();
    for (const binder of binders) {
        if (!binder.use) for (const item of binder.result.defs || []) settled.add(defKey(item));
        else if (!family) for (const key of binder.result.settled || []) settled.add(key);
    }
    let result;
    if (merged.external && merged.defs.length > 0) {
        // A project item in some configurations, an outside one in others.
        result = allConditional ? { defs: merged.defs, cut, conditional: true, widened: true }
            : { unknown: true, cut };
    } else if (merged.defs.length > 0) {
        result = { defs: merged.defs, cut, ...marks };
        // Imports of different items under different predicates. Items a
        // module declares twice are one item's alternatives.
        if (family && binders.some(binder => binder.use)) result.conditional = true;
    } else {
        result = { external: true, cut, ...marks };
    }
    if (result.conditional && settled.size > 0) result.settled = settled;
    if (result.unknown || !allConditional || coversEveryConfiguration(binders.map(binder => binder.conditions))) {
        return result;
    }
    // Some configuration compiles none of the binders: the scope behind
    // binds the name there.
    const rest = behind();
    const restCut = cut || !!rest.cut;
    if (!(rest.defs?.length > 0)) {
        // Undecided behind the binders: what binds the name elsewhere is
        // not known, so the binders' items are not proven its only ones.
        return { ...result, cut: restCut, ...(rest.unknown && { open: true }) };
    }
    const own = new Set((result.defs || []).map(defKey));
    if (result.defs && rest.defs.every(item => own.has(defKey(item))) && !rest.conditional) {
        return restCut && !result.cut ? { ...result, cut: restCut } : result;
    }
    // Another item's name where no binder is compiled: the site names two
    // items, and none of them in every configuration that compiles it.
    return { defs: merge([{ defs: result.defs || [] }, rest]).defs, cut: restCut, conditional: true, widened: true };
}

function finish(state, key, result) {
    if (!result.cut) state.lookups.set(key, result);
    return result;
}

/**
 * What `name` denotes in namespace `ns` inside module `mod` (as a glob or a
 * path of another module reaches it). `site` is the importing position for
 * glob visibility, or null for a path (a compiling path names an item its
 * site may access).
 */
function lookupInModule(index, tree, mod, name, ns, site, depth) {
    const state = stateOf(index);
    if (!isProperCrateRoot(index, mod.root)) return UNKNOWN;
    const key = `${mod.key}\0${name}\0${ns}\0${site ? `${site.file}\0${site.line}\0${site.startIndex ?? ''}` : ''}`;
    const memo = state.lookups.get(key);
    if (memo) return memo;
    if (state.inProgress.has(key)) return { absent: true, cut: true };
    if (depth > 16) return UNKNOWN;
    state.inProgress.add(key);
    try {
        const content = moduleContent(index, tree, mod);
        const explicit = [];
        for (const def of moduleItems(index, tree, mod, name, ns)) {
            if (site) {
                const visible = visibleFrom(index, def.modifiers, def.file, def.startLine, def.sourceSpan?.start, site);
                if (visible === null) { explicit.push({ result: UNKNOWN }); continue; }
                if (!visible) continue;
            }
            explicit.push({ result: { defs: [{ def, module: mod }] }, conditions: def.conditions || null });
        }
        for (const use of content.uses.get(name) || []) {
            if (site) {
                const visible = visibleFrom(index, use.visibility, use.file, use.line, use.startIndex, site);
                if (visible === null) { explicit.push({ result: UNKNOWN }); continue; }
                if (!visible) continue;
            }
            explicit.push({ result: resolveUsePath(index, tree, mod, use, ns, depth + 1),
                conditions: use.conditions || null, use: true });
        }
        const found = explicit.filter(binder => !binder.result.absent);
        const cutExplicit = explicit.some(binder => binder.result.cut);
        // Globs: an explicit name (an item a macro may still declare)
        // shadows them wherever it is compiled.
        const globs = () => {
            const fromGlobs = [];
            const opaque = content.opaque || content.macroWords.has(name);
            let globUnknown = opaque;
            let globExternal = false;
            let cut = cutExplicit;
            for (const glob of content.globs) {
                // An outer glob reaches this module's glob imports only where
                // the `use` is visible to it.
                if (site) {
                    const visible = visibleFrom(index, glob.visibility, glob.file, glob.line, glob.startIndex, site);
                    if (visible === null) { globUnknown = true; continue; }
                    if (!visible) continue;
                }
                const result = resolveGlob(index, tree, mod, glob, name, ns, depth + 1);
                if (result.cut) cut = true;
                if (result.defs?.length > 0) fromGlobs.push({ result, conditions: glob.conditions || null });
                else if (result.unknown) globUnknown = true;
                else if (result.external) globExternal = true;
            }
            if (fromGlobs.length > 0 && !opaque) {
                const merged = merge(fromGlobs.map(from => from.result));
                // Globs of different items, one of them conditional (fix #525).
                const sets = fromGlobs.map(from => from.result.defs.map(defKey).sort().join('\x01'));
                const differing = sets.some(set => set !== sets[0]);
                const conditional = merged.conditional || (fromGlobs.some(from => from.conditions) && differing);
                const settled = new Set();
                if (conditional && !differing) {
                    for (const from of fromGlobs) for (const key of from.result.settled || []) settled.add(key);
                }
                return { defs: merged.defs, cut: cut || merged.cut,
                    ...(conditional && { conditional: true }), ...(merged.widened && { widened: true }),
                    ...(settled.size > 0 && { settled }) };
            }
            if (globUnknown) return { unknown: true, cut };
            if (globExternal) return { external: true, cut };
            return cut ? { absent: true, cut: true } : ABSENT;
        };
        if (found.length > 0) {
            const bound = bindExplicit(found, globs);
            return finish(state, key, cutExplicit && !bound.cut ? { ...bound, cut: true } : bound);
        }
        return finish(state, key, globs());
    } finally {
        state.inProgress.delete(key);
    }
}

/** A glob import's contribution of `name`. */
function resolveGlob(index, tree, mod, glob, name, ns, depth) {
    const target = resolvePathPrefix(index, tree, mod, glob, String(glob.path || '').split('::'), depth);
    const cut = !!target.cut;
    if (target.unknown) return cut ? { unknown: true, cut } : UNKNOWN;
    if (target.external) return cut ? { external: true, cut } : EXTERNAL;
    const site = { file: glob.file, line: glob.line, startIndex: glob.startIndex };
    if (target.module) {
        const result = lookupInModule(index, tree, target.module, name, ns, site, depth);
        return cut && !result.cut ? { ...result, cut } : result;
    }
    if (target.enumDef) {
        const variants = (index.symbols.get(name) || []).filter(def => def.type === 'variant' &&
            def.className === target.enumDef.name && def.file === target.enumDef.file);
        return variants.length > 0 ? { defs: variants.map(def => ({ def, module: null })), cut }
            : { absent: true, cut };
    }
    return { unknown: true, cut };
}

// A standalone file gives no edition. A nested plain use starts at
// the crate root in 2015 and in its own module since 2018. Absolute
// paths may name an external crate instead of a root item.
function editionDependent(index, mod, first, isUse) {
    return stateOf(index).standalone.has(mod.root) && (first === '' ||
        (isUse && mod.segs.length > 0 && !['crate', 'self', 'super', '$crate'].includes(first)));
}

/**
 * Resolve the module (or type) a path prefix names from `mod`. Returns `{
 * module }`, `{ enumDef }`, `{ typeDefs }`, `{ external }` or `{ unknown }`,
 * with `cut` when a lookup on the way met a glob cycle.
 */
function resolvePathPrefix(index, tree, mod, use, segments, depth) {
    if (depth > 16 || segments.length === 0) return UNKNOWN;
    let i = 0;
    let current;
    let cut = false;
    const done = result => (cut ? { ...result, cut } : result);
    const first = segments[0];
    if (editionDependent(index, mod, first, use.isUse)) return UNKNOWN;
    if (first === 'crate' || first === '$crate') {
        current = moduleObject(tree, mod.root, []);
        i = 1;
    } else if (first === 'self' || first === 'super') {
        let segs = mod.segs;
        if (first === 'self') i = 1;
        while (segments[i] === 'super') {
            if (segs.length === 0) return UNKNOWN;
            segs = segs.slice(0, -1);
            i++;
        }
        current = moduleObject(tree, mod.root, segs);
    } else if (first === '') {
        // `::name` is an extern crate.
        const crate = crateRef(index, tree, use.file, segments[1]);
        if (!crate) return UNKNOWN;
        if (crate.external) return EXTERNAL;
        current = crate.module;
        i = 2;
    } else {
        // A name in scope, else an extern crate (a name both would be is
        // an ambiguity error). In the 2015 edition a `use` path starts at
        // the crate root.
        const scope = use.isUse && findCargoRoot(path.dirname(use.file))?.edition === '2015'
            ? moduleObject(tree, mod.root, []) || mod : mod;
        const local = use.local || lookupInModule(index, tree, scope, first, 'type', null, depth + 1);
        if (local.cut) cut = true;
        // A segment only some configurations bind here (fix #525) names no
        // one module.
        if (local.widened) return done(UNKNOWN);
        if (local.defs?.length > 0) {
            const step = stepInto(tree, local.defs, segments.length === 1);
            if (!step) return done(UNKNOWN);
            if (!step.module) return done(segments.length === 1 ? step : UNKNOWN);
            current = step.module;
        } else {
            const crate = crateRef(index, tree, use.file, first);
            if (crate?.external) return done(EXTERNAL);
            if (!crate) return done(UNKNOWN);
            current = crate.module;
        }
        i = 1;
    }
    if (!current) return done(UNKNOWN);
    for (; i < segments.length; i++) {
        const result = lookupInModule(index, tree, current, segments[i], 'type', null, depth + 1);
        if (result.cut) cut = true;
        if (result.widened) return done(UNKNOWN);
        if (result.external) return done(EXTERNAL);
        if (!(result.defs?.length > 0)) return done(UNKNOWN);
        const step = stepInto(tree, result.defs, i === segments.length - 1);
        if (!step) return done(UNKNOWN);
        if (!step.module) return done(i === segments.length - 1 ? step : UNKNOWN);
        current = step.module;
    }
    return done({ module: current });
}

/** The next path segment's scope from the definitions it names. */
function stepInto(tree, items, last) {
    const modules = items.filter(item => item.def.type === 'module');
    if (modules.length === items.length) {
        const targets = modules.map(item => item.crate || (item.module && childModuleOf(tree, item.module, item.def)));
        if (targets.some(target => !target)) return null;
        const keys = new Set(targets.map(target => target.key));
        return keys.size === 1 ? { module: targets[0] } : null;
    }
    if (modules.length > 0 || !last) return null;
    const enums = items.filter(item => item.def.type === 'enum');
    if (enums.length === items.length && enums.length === 1) return { enumDef: enums[0].def };
    return { typeDefs: items.map(item => item.def) };
}

/** What a `use` path binds in `ns`, resolved from the module that declares it. */
function resolveUsePath(index, tree, mod, use, ns, depth) {
    const segments = String(use.path || '').split('::');
    if (segments.length === 0 || segments.slice(1).some(segment => segment === '')) return UNKNOWN;
    const last = segments[segments.length - 1];
    if (segments.length === 1 || (segments.length === 2 && segments[0] === '')) {
        // `use name;` binds a crate (type namespace) or an item in scope.
        if (ns === 'type') {
            // `use m as local`: a module declared alongside the alias.
            // Avoid recursively resolving imports of the same name.
            if (segments.length === 1 && !editionDependent(index, mod, last, use.isUse)) {
                const scope = use.isUse && findCargoRoot(path.dirname(use.file))?.edition === '2015'
                    ? moduleObject(tree, mod.root, []) : mod;
                const items = scope && moduleItems(index, tree, scope, last, ns);
                if (items?.length === 1 && items[0].type === 'module' && !items[0].conditions) {
                    return { defs: [{ def: items[0], module: scope }] };
                }
            }
            const crate = crateRef(index, tree, use.file, last);
            if (crate?.external) return EXTERNAL;
            if (crate?.module) return { defs: [{ def: { type: 'module', name: last, file: crate.module.root, startLine: 0 },
                module: null, crate: crate.module }] };
        }
        return UNKNOWN;
    }
    const target = resolvePathPrefix(index, tree, mod, use, segments.slice(0, -1), depth);
    const cut = !!target.cut;
    if (target.unknown) return cut ? { unknown: true, cut } : UNKNOWN;
    if (target.external) return cut ? { external: true, cut } : EXTERNAL;
    if (target.module) {
        const result = lookupInModule(index, tree, target.module, last, ns, null, depth);
        return cut && !result.cut ? { ...result, cut } : result;
    }
    if (target.enumDef) {
        const variants = (index.symbols.get(last) || []).filter(def => def.type === 'variant' &&
            def.className === target.enumDef.name && def.file === target.enumDef.file);
        return variants.length > 0 ? { defs: variants.map(def => ({ def, module: null })), cut }
            : { unknown: true, cut };
    }
    return { unknown: true, cut };
}

/**
 * The answer a reader gets. One that asks for `alternatives` gets a
 * conditional answer marked (fix #525); any other reader is never told that
 * one configuration's binding is the name's only one.
 */
function publicResult(result, alternatives = false) {
    if (!result || result.unknown) return null;
    if (result.widened && !alternatives) return null;
    const open = alternatives && result.open ? { open: true } : null;
    if (result.defs?.length > 0) {
        // `settled`: the definitions the name reaches wherever they are
        // compiled, the scope's own alternatives of a conditional answer.
        const settled = alternatives && result.conditional && result.settled
            ? result.defs.filter(item => result.settled.has(defKey(item))).map(item => item.def) : null;
        return { defs: result.defs.map(item => item.def),
            ...(alternatives && result.conditional && { conditional: true }),
            ...(settled?.length > 0 && { settled }), ...open };
    }
    if (result.external || result.absent) return { external: true, ...(result.absent && { unbound: true }), ...open };
    return null;
}

/**
 * What a bare name written at (file, line) denotes in namespace `ns`
 * ('value' or 'type'). `scopeBinding` is the parser's record of the
 * enclosing blocks' binding of the name (fix #422), if any.
 * @returns {{ defs: object[] } | { external: true, unbound?: true } | null}
 */
function resolveRustName(index, file, line, name, ns, scopeBinding = null, options = null) {
    const alternatives = !!options?.alternatives;
    const startIndex = options?.startIndex;
    return answer(index, `n\0${file}\0${line}\0${startIndex ?? ''}\0${name}\0${ns}\0${bindingKey(scopeBinding)}\0${alternatives ? 'a' : ''}`,
        () => resolveRustNameUncached(index, file, line, name, ns, scopeBinding, alternatives, startIndex));
}

/**
 * One answer per question for the index's lifetime: a public answer is
 * complete (no lookup of it is in progress when it starts), and every
 * engine query asks the same names at the same sites again.
 */
function answer(index, key, compute) {
    const answers = stateOf(index).answers;
    if (answers.has(key)) return answers.get(key);
    const result = compute();
    answers.set(key, result);
    return result;
}

function bindingKey(binding) {
    if (!binding) return '';
    return `${binding.kind}\x02${binding.path || ''}\x02${binding.line ?? ''}\x02` +
        `${(binding.innerGlobs || []).join(',')}\x02${(binding.paths || []).join(',')}\x02` +
        `${binding.localPath === null ? '?' : binding.localPath || ''}\x02${binding.localPaths?.join(',') ?? '-'}\x02` +
        `${binding.globEnds?.join(',') || ''}\x02${binding.conditionalGlobs?.join(',') || ''}\x02` +
        `${(binding.conditions || []).join('\x03')}\x02${(binding.alternatives || []).map(bindingKey).join('\x04')}`;
}

// Block-local imports start at the crate root in 2015. Since 2018
// they see enclosing block bindings, including aliases of other modules.
// When the edition could change the answer, neither path is evidence.
function rustUseBindingPath(file, written, local) {
    if (local === undefined || local === written) return written;
    const edition = findCargoRoot(path.dirname(file))?.edition;
    return edition === '2015' ? written : edition ? local : null;
}

// Globs of a nearer block can hide an explicit use in an outer one.
// Merge only the globs of one block. Conditional, unresolved or mixed
// imports cannot prove which definition the call reaches.
function blockGlobs(index, tree, mod, binding, site, name, ns) {
    const paths = binding.innerGlobs || binding.paths;
    if (!paths) return null;
    let from = 0;
    for (const end of [...binding.globEnds || [], paths.length]) {
        const results = [];
        let unknown = false;
        for (; from < end; from++) {
            const path = rustUseBindingPath(site.file, paths[from], binding.localPaths?.[from]);
            if (!path) return UNKNOWN;
            const result = resolveGlob(index, tree, mod, { ...site, path, isUse: true }, name, ns, 0);
            if (result.defs?.length) {
                if (binding.conditionalGlobs?.includes(from)) return UNKNOWN;
                results.push(result);
            } else if (result.unknown || result.external) unknown = true;
        }
        if (results.length) return merge(results);
        if (unknown) return UNKNOWN;
    }
    return null;
}

function resolveRustNameUncached(index, file, line, name, ns, scopeBinding, alternatives, startIndex) {
    const entry = index.files.get(file);
    if (entry?.language !== 'rust' || !name) return null;
    const tree = moduleTree(index);
    const mod = moduleAt(index, file, line, startIndex);
    if (!mod || !isProperCrateRoot(index, mod.root)) return null;
    const standalone = stateOf(index).standalone.has(mod.root);
    if (standalone && (ns !== 'value' || tree.placementsOf(file).length !== 1)) return null;
    // Only positive local bindings, never failed lookups, are conclusive
    // without a manifest.
    const projectResult = result => standalone && !result.defs?.length ? null : publicResult(result, alternatives);
    // What a block's `use` or item binds, as a lookup result.
    const blockBinding = binding => {
        if (binding.kind === 'use') {
            const path = rustUseBindingPath(file, binding.path, binding.localPath);
            return path ? resolveUsePath(index, tree, mod, { path, file, line: binding.line, startIndex, isUse: true }, ns, 0)
                : UNKNOWN;
        }
        const defs = (index.symbols.get(name) || []).filter(def => def.file === file &&
            def.startLine === binding.line && inNamespace(def, ns));
        return defs.length > 0 ? { defs: defs.map(def => ({ def, module: null })) } : UNKNOWN;
    };
    if (scopeBinding) {
        if (scopeBinding.innerGlobs || scopeBinding.kind === 'globs') {
            const result = blockGlobs(index, tree, mod, scopeBinding, { file, line, startIndex }, name, ns);
            if (result) return projectResult(result);
        }
        // A block binding under `#[cfg(..)]` (fix #525): the block's other
        // bindings of the name are its alternatives, and where none is
        // compiled the module's scope binds it (a block between the two
        // that binds the name is not read: the answer stays an alternative).
        if (scopeBinding.conditions && (scopeBinding.kind === 'use' || scopeBinding.kind === 'item')) {
            const binders = [scopeBinding, ...(scopeBinding.alternatives || [])].map(binding => ({
                result: blockBinding(binding), conditions: binding.conditions || null, use: binding.kind === 'use' }));
            const found = binders.filter(binder => !binder.result.absent);
            if (found.length === 0) return null;
            return projectResult(bindExplicit(found, () => lookupInModule(index, tree, mod, name, ns, null, 0)));
        }
        if (scopeBinding.kind === 'use') {
            const result = blockBinding(scopeBinding);
            if (result.absent) return null;
            return projectResult(result);
        }
        if (scopeBinding.kind === 'item') {
            const result = blockBinding(scopeBinding);
            return result.defs ? { defs: result.defs.map(item => item.def) } : null;
        }
    }
    const result = lookupInModule(index, tree, mod, name, ns, null, 0);
    if (result.absent) {
        // No scope binds it: a value or a prelude type/trait is the
        // prelude's; any other type name is unbound here.
        const prelude = ns === 'value' ||
            !!require('../languages').langTraits(entry.language)?.implicitPreludeNames?.has(name);
        return !standalone && prelude ? { external: true, unbound: true } : null;
    }
    return projectResult(result);
}

/**
 * What the qualifier of a path written at (file, line) names in the type
 * namespace: `{ defs }` (a trait, type or module), `{ external: true }`, or
 * null. `receiverScopeBinding` is the parser's block binding of its first
 * segment.
 */
function resolveRustPathQualifier(index, file, line, qualifier, receiverScopeBinding = null, startIndex) {
    return answer(index, `q\0${file}\0${line}\0${startIndex ?? ''}\0${qualifier}\0${bindingKey(receiverScopeBinding)}`,
        () => resolveRustPathQualifierUncached(index, file, line, qualifier, receiverScopeBinding, startIndex));
}

function resolveRustPathQualifierUncached(index, file, line, qualifier, receiverScopeBinding, startIndex) {
    const entry = index.files.get(file);
    if (entry?.language !== 'rust' || !qualifier) return null;
    const segments = String(qualifier).split('::');
    if (segments.some(segment => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(segment) && segment !== '$crate')) return null;
    const tree = moduleTree(index);
    const mod = moduleAt(index, file, line, startIndex);
    if (!mod || !isProperCrateRoot(index, mod.root)) return null;
    if (stateOf(index).standalone.has(mod.root)) return null;
    if (segments.length === 1) {
        if (['Self', 'self', 'super', 'crate'].includes(segments[0])) return null;
        return resolveRustName(index, file, line, segments[0], 'type', receiverScopeBinding, { startIndex });
    }
    if (receiverScopeBinding) return null;
    const use = { path: qualifier, file, line, startIndex };
    const result = resolveUsePath(index, tree, mod, use, 'type', 0);
    if (result.absent) return null;
    return publicResult(result);
}

/**
 * What a module-level `use` path written in `file` at `line` binds in `ns`
 * (fix #422): `{ defs }`, `{ external: true }`, or null. An ambiguous
 * standalone edition returns `{ uncertainEdition: root }` to prevent a
 * module-relative fallback from editing the wrong import.
 */
function resolveRustUsePath(index, file, line, usePath, ns, startIndex) {
    return answer(index, `u\0${file}\0${line}\0${startIndex ?? ''}\0${usePath}\0${ns}`,
        () => resolveRustUsePathUncached(index, file, line, usePath, ns, startIndex));
}

function resolveRustUsePathUncached(index, file, line, usePath, ns, startIndex) {
    if (index.files.get(file)?.language !== 'rust' || !usePath) return null;
    const tree = moduleTree(index);
    const mod = moduleAt(index, file, line, startIndex);
    if (!mod || !isProperCrateRoot(index, mod.root)) return null;
    if (ns === 'value' && editionDependent(index, mod, usePath.split('::')[0], true)) {
        return { uncertainEdition: mod.root };
    }
    const result = resolveUsePath(index, tree, mod, { path: usePath, file, line, startIndex, isUse: true }, ns, 0);
    if (stateOf(index).standalone.has(mod.root) &&
        (ns !== 'value' || !result.defs?.length || tree.placementsOf(file).length !== 1)) return null;
    if (result.absent) return null;
    return publicResult(result);
}

/**
 * A module path can call an imported function without spelling the module
 * that declares it. Follow the value binding in the terminal module. The
 * written name has to survive every hop: `pub use f as g` reaches f but a
 * rename of f keeps the public spelling g. A block alias's own path
 * follows use rules even when the ultimate use is a call expression.
 * An async audit needs the producer's identity even across public renames
 * (#893). Its opt-in requires one accessible target at every hop. This
 * proof does not transfer the rename of a definition to an alias.
 */
function rustPathFunction(index, file, call, { followRenames = false } = {}) {
    if (call.inMacroDefinition || call.macroScopeUnknown || !call.receiver || !call.name) return null;
    const binding = call.receiverScopeBinding;
    const free = def => def.type === 'function' && !def.className && !def.receiver;
    if (!followRenames && !index.symbols.get(call.name)?.some(free)) return null;
    const tree = moduleTree(index);
    const mod = moduleAt(index, file, call.line, call.callStart);
    if (!mod || !isProperCrateRoot(index, mod.root)) return null;
    if (stateOf(index).standalone.has(mod.root) && tree.placementsOf(file).length !== 1) return null;
    let name = call.name;
    const segments = call.receiver.split('::');
    const site = { file, line: call.line, startIndex: call.callStart };
    if (binding) {
        const glob = blockGlobs(index, tree, mod, binding, site, segments[0], 'type');
        if (glob) {
            if (glob.unknown || glob.conditional) return null;
            site.local = glob;
        } else if (binding.kind !== 'globs') {
            if (binding.kind !== 'use' || binding.conditions) return null;
            const path = rustUseBindingPath(file, binding.path, binding.localPath);
            if (!path) return null;
            segments.splice(0, 1, ...path.split('::'));
            site.isUse = true;
        }
    }
    const scope = resolvePathPrefix(index, tree, mod, site, segments, 0);
    if (scope.cut) return null;
    let current = scope.module;
    // A one-segment `use m as local` can name a module in this scope,
    // alongside the extern crates handled by ordinary use lookup.
    if (scope.unknown) {
        const aliases = moduleContent(index, tree, mod).uses.get(segments[0]);
        const alias = aliases?.length === 1 && aliases[0];
        if (!alias || alias.conditions || alias.path.includes('::') || alias.path === segments[0]) return null;
        current = resolvePathPrefix(index, tree, mod, alias, [alias.path, ...segments.slice(1)], 0).module;
    }
    let from = site, target = null;
    let renamed = false;
    for (let depth = 0; current && depth < 16; depth++) {
        const result = lookupInModule(index, tree, current, name, 'value', null, 0);
        if (!result.defs?.length || result.unknown || result.open || result.external || result.cut) return null;
        const items = result.defs.map(item => item.def);
        if (!items.every(def => free(def) && (followRenames || def.name === name))) return null;
        if (followRenames) {
            if (items.length !== 1 || result.conditional || result.widened || (target && target !== items[0])) return null;
            target = items[0];
        }
        // A module declared in multiple cfg arms can re-export different
        // functions even though its individual use statements are ungated.
        if (result.conditional || result.widened || items.length > 1 &&
            result.defs.some(item => item.module?.key !== current.key)) return { items, conditional: true };
        if (items.length !== 1) return null;
        if (result.defs[0].module?.key === current.key && items[0].name === name) {
            if (followRenames && !visibleFrom(index, target.modifiers, target.file, target.startLine,
                target.sourceSpan?.start, from)) return null;
            return renamed ? { items, renamed } : { items };
        }
        const content = moduleContent(index, tree, current);
        const explicit = content.uses.get(name);
        const paths = explicit || content.globs;
        // Mutually exclusive inline modules can expose the same binding
        // through identical paths. Only follow a single, agreed spelling.
        const [use] = paths;
        if (!use || content.opaque || content.macroWords.has(name) ||
            paths.some(other => other.path !== use.path || other.file !== use.file)) return null;
        if (followRenames && paths.some(path => path.conditions ||
            !visibleFrom(index, path.visibility, path.file, path.line, path.startIndex, from))) return null;
        const prefix = use.path.split('::');
        if (explicit) {
            const original = prefix.pop();
            if (original !== name) {
                if (!followRenames) return null;
                name = original;
                renamed = true;
            }
        }
        const next = resolvePathPrefix(index, tree, current, use, prefix, 0);
        if (followRenames && next.cut) return null;
        current = next.module;
        from = use;
    }
    return null;
}

// Exact use paths naming a module or type at an alias declaration.
// Only explicit bindings qualify. A glob or unplaceable import leaves
// the terminal name and its owner unknown.
function rustExternalUses(index, file, line, name, startIndex) {
    const tree = moduleTree(index);
    const mod = moduleAt(index, file, line, startIndex);
    if (!mod || !isProperCrateRoot(index, mod.root) || tree.placementsOf(file).length !== 1) return [];
    const named = lookupInModule(index, tree, mod, name, 'type', null, 0);
    if (!named.external || named.open || named.cut || named.widened || named.conditional) return [];
    const content = moduleContent(index, tree, mod);
    // An explicit binding wins over glob imports and names that are
    // merely tokens in an invocation, as in lookupInModule.
    return content.opaque ? [] : content.uses.get(name) || [];
}

module.exports = {
    resolveRustName, resolveRustPathQualifier, resolveRustUsePath, rustPathFunction, rustUseBindingPath, rustExternalUses,
};
