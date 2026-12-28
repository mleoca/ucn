/**
 * core/cache.js - Index persistence (save/load/staleness detection)
 *
 * Extracted from project.js. All functions take an `index` (ProjectIndex)
 * as the first argument instead of using `this`.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const {
    expandGlob, detectProjectPattern, parseGitignore, gitTrackedPaths, gitListing,
    classifyUnsupportedSourceFile, projectDiscoveryOptions, readProjectFile,
} = require('./discovery');
const { codeUnitCompare } = require('./shared');
const { syntaxWeightKind, fileStamp } = require('./source-memo');

// Read UCN version for cache invalidation
const UCN_VERSION = require('../package.json').version;

const CACHE_DIRECTORY_NAME = 'ucn';
const CACHE_PROJECTS_DIRECTORY = 'projects';
const LEGACY_CACHE_DIRECTORY = '.ucn-cache';
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CACHE_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const CACHE_MAX_PROJECTS = 128;
const CACHE_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * Fingerprint of what decides the discovered file set besides the tree
 * itself: the compiled .gitignore rules and whether git could list the
 * tracked paths (a failed listing changes which files rules may exclude).
 */
function discoveryFingerprint(rules, listing) {
    return crypto.createHash('md5')
        .update(rules.fingerprint())
        .update(listing?.failure ? '\0git-listing-failed' : '')
        .digest('hex');
}

function discoveryRulesHash(root) {
    const listing = gitListing(root);
    return discoveryFingerprint(parseGitignore(root, listing), listing);
}

/**
 * Resolve the per-user cache root without writing anything.
 *
 * UCN_CACHE_DIR is the explicit override. Otherwise follow the host cache
 * convention: XDG_CACHE_HOME on Unix, Library/Caches on macOS, and
 * LOCALAPPDATA on Windows. Every fallback remains below the user's home.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.platform]
 * @param {string} [options.homeDir]
 * @returns {string}
 */
function getUserCacheRoot({
    env = process.env,
    platform = process.platform,
    homeDir = os.homedir(),
} = {}) {
    const resolveConfiguredPath = (configured) => {
        const value = String(configured || '').trim();
        if (!value) return null;
        if (value === '~') return homeDir;
        if (value.startsWith('~/') || value.startsWith('~\\')) {
            return path.resolve(homeDir, value.slice(2));
        }
        return path.resolve(value);
    };

    const explicit = resolveConfiguredPath(env.UCN_CACHE_DIR);
    if (explicit) return explicit;

    const xdg = resolveConfiguredPath(env.XDG_CACHE_HOME);
    if (xdg) return path.join(xdg, CACHE_DIRECTORY_NAME);

    if (platform === 'darwin') {
        return path.join(homeDir, 'Library', 'Caches', CACHE_DIRECTORY_NAME);
    }
    if (platform === 'win32') {
        const localAppData = resolveConfiguredPath(env.LOCALAPPDATA);
        return localAppData
            ? path.join(localAppData, CACHE_DIRECTORY_NAME, 'cache')
            : path.join(homeDir, 'AppData', 'Local', CACHE_DIRECTORY_NAME, 'cache');
    }
    return path.join(homeDir, '.cache', CACHE_DIRECTORY_NAME);
}

/**
 * Canonicalize a project root for cache identity. Symlinked paths to the same
 * checkout share one cache, while separate copies remain isolated.
 *
 * @param {string} projectRoot
 * @returns {string}
 */
function canonicalProjectRoot(projectRoot) {
    const resolved = path.resolve(projectRoot);
    try {
        const realpath = fs.realpathSync.native || fs.realpathSync;
        return realpath(resolved);
    } catch (_) {
        return resolved;
    }
}

/**
 * Return the default cache directory for one project.
 *
 * The readable basename aids manual inspection; the canonical-path hash
 * prevents collisions between unrelated projects with the same directory
 * name without exposing the full checkout path.
 *
 * @param {string} projectRoot
 * @param {object} [options] - Forwarded to getUserCacheRoot()
 * @returns {string}
 */
function getProjectCacheDir(projectRoot, options) {
    const canonicalRoot = canonicalProjectRoot(projectRoot);
    const slug = (path.basename(canonicalRoot) || 'project')
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'project';
    const identity = process.platform === 'win32'
        ? canonicalRoot.toLowerCase()
        : canonicalRoot;
    const hash = crypto.createHash('sha256').update(identity).digest('hex').slice(0, 20);
    return path.join(getUserCacheRoot(options), CACHE_PROJECTS_DIRECTORY, `${slug}-${hash}`);
}

/**
 * @param {string} projectRoot
 * @param {object} [options]
 * @returns {string}
 */
function getProjectCachePath(projectRoot, options) {
    return path.join(getProjectCacheDir(projectRoot, options), 'index.json');
}

/**
 * @param {string} projectRoot
 * @returns {string}
 */
function getLegacyProjectCacheDir(projectRoot) {
    return path.join(path.resolve(projectRoot), LEGACY_CACHE_DIRECTORY);
}

// A repository can supply arbitrary legacy cache contents. Never import or
// delete them during normal reads and writes, even for a matching version.
// Only an explicit cache clear removes the old project-local directory.

/**
 * Remove both the current per-user cache and the obsolete project-local cache
 * for one project.
 *
 * @param {string} projectRoot
 * @returns {string[]} Removed directories.
 */
function clearProjectCache(projectRoot) {
    const removed = [];
    for (const cacheDir of [
        getProjectCacheDir(projectRoot),
        getLegacyProjectCacheDir(projectRoot),
    ]) {
        try {
            if (!fs.existsSync(cacheDir)) continue;
            fs.rmSync(cacheDir, { recursive: true, force: true });
            removed.push(cacheDir);
        } catch (_) {
            // Cache cleanup is best-effort; callers can rebuild regardless.
        }
    }
    return removed;
}

function directorySize(root) {
    let total = 0;
    const pending = [root];
    while (pending.length > 0) {
        const current = pending.pop();
        let entries;
        try { entries = fs.readdirSync(current, { withFileTypes: true }); }
        catch (_) { continue; }
        for (const entry of entries) {
            const target = path.join(current, entry.name);
            if (entry.isSymbolicLink()) continue;
            if (entry.isDirectory()) pending.push(target);
            else {
                try { total += fs.statSync(target).size; } catch (_) { /* raced */ }
            }
        }
    }
    return total;
}

/** Bound the shared per-user cache by age, project count, and total bytes. */
function pruneUserCache({ force = false, now = Date.now() } = {}) {
    const cacheRoot = getUserCacheRoot();
    const projectsRoot = path.join(cacheRoot, CACHE_PROJECTS_DIRECTORY);
    const marker = path.join(cacheRoot, '.last-pruned');
    try {
        if (!force && fs.existsSync(marker) &&
            now - fs.statSync(marker).mtimeMs < CACHE_PRUNE_INTERVAL_MS) {
            return { removed: [], skipped: true };
        }
    } catch (_) { /* run maintenance */ }
    if (!fs.existsSync(projectsRoot)) return { removed: [], skipped: false };

    const removed = [];
    const entries = [];
    for (const dirent of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
        if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
        const dir = path.join(projectsRoot, dirent.name);
        const indexFile = path.join(dir, 'index.json');
        let root = null;
        let touched = 0;
        try {
            const stat = fs.statSync(indexFile);
            touched = stat.mtimeMs;
            const data = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
            root = data.root || null;
            touched = Math.max(touched, Number(data.timestamp) || 0);
        } catch (_) { /* malformed/incomplete cache expires below */ }
        // fix #354: a project whose FIRST build is in progress has no
        // index.json yet, only a live build.lock — another process's prune
        // must not delete the lock (or the dir) out from under the builder.
        const lockPath = path.join(dir, BUILD_LOCK_FILE);
        if (!root && fs.existsSync(lockPath) && !_lockIsStale(lockPath)) {
            entries.push({ dir, touched: now, bytes: null });
            continue;
        }
        if (!root || !fs.existsSync(root) || now - touched > CACHE_TTL_MS) {
            try {
                fs.rmSync(dir, { recursive: true, force: true });
                removed.push(dir);
            } catch (_) { /* best effort */ }
            continue;
        }
        entries.push({ dir, touched, bytes: null });
    }

    entries.sort((a, b) => a.touched - b.touched || codeUnitCompare(a.dir, b.dir));
    while (entries.length > CACHE_MAX_PROJECTS) {
        const victim = entries.shift();
        try { fs.rmSync(victim.dir, { recursive: true, force: true }); removed.push(victim.dir); }
        catch (_) { /* best effort */ }
    }

    let totalBytes = 0;
    for (const entry of entries) {
        entry.bytes = directorySize(entry.dir);
        totalBytes += entry.bytes;
    }
    while (entries.length > 1 && totalBytes > CACHE_MAX_BYTES) {
        const victim = entries.shift();
        try {
            fs.rmSync(victim.dir, { recursive: true, force: true });
            removed.push(victim.dir);
            totalBytes -= victim.bytes;
        } catch (_) { /* best effort */ }
    }
    try {
        fs.mkdirSync(cacheRoot, { recursive: true });
        fs.writeFileSync(marker, String(now));
    } catch (_) { /* maintenance must never block analysis */ }
    return { removed, skipped: false, totalBytes, projects: entries.length };
}

function clearAllCaches() {
    const cacheRoot = getUserCacheRoot();
    try {
        if (!fs.existsSync(cacheRoot)) return [];
        fs.rmSync(cacheRoot, { recursive: true, force: true });
        return [cacheRoot];
    } catch (_) {
        return [];
    }
}

// Index/calls cache format version — bump when the persisted call-record or
// symbol shape changes (saveCache writes it; loadCache rejects anything else).
// v14: Go qualified composite literals (pkg.Foo{...}) record the package
// qualifier as `receiver` (fix #206).
// v15: Go/Rust/Java calls record assignedTo (+assignedTuple/assignedUnwrap)
// for nominal return-type flow; Java declared-type locals feed receiverType
// (fix #207).
// v16: Rust/Go type-alias symbols record aliasOf (fix #208 — alias-qualified
// receivers are the aliased type); Go `type A = B` aliases now indexed.
// v17: TS type-alias symbols record aliasOf (fix #208 TS parity — alias-
// annotated receivers validate against the aliased type).
// v18: Go callback references carry localShadow (fix #203 Go parity —
// func-literal params and block locals shadow bare-identifier references).
// v19: Rust trait-impl member symbols carry traitName (fix #210 — external-
// contract attribution: `impl Iterator for X` members name their contract).
// v20: persisted extends/extendedBy graphs split parent lists on TOP-LEVEL
// commas and strip type-argument suffixes (fix #214 — `extends Base<string,
// object>` produced parents ["Base<string", "object>"], so every generically
// extended class had no usable ancestor edges).
// v21: fileEntry.moduleAssignedNames (fix #217)
// v22 (fix #219): JS/TS member fieldType; receiverRoot/receiverField/
// receiverRootType + receiverCall/receiverCallIsMethod/receiverCallAwaited on
// JS/TS/Python calls; build-worker symbol-field parity (paramTypes, isAsync,
// isGenerator, aliasOf, traitName, *WithArgs were silently dropped from
// parallel-built indexes).
// v23 (fix #220): receiverCall/receiverCallIsMethod on Go/Rust/Java calls
// (+receiverCallReceiver for Go package-qualified producers); Go receiverType
// from `var x T` declarations and new(T) allocations; Rust literal-receiver
// types ("...".parse() → str).
// v24 (fix #221): boundCall on JS/TS bind/call/apply call records (family B
// contract field — edges surface as calledAs:'bound').
// v25 (fix #222): turbofish path receivers — `Vec::<T>::new()` records
// receiver 'Vec' in BOTH the macro token-tree branch (was receiver-less) and
// the AST branch (was 'Vec::<T>').
// v26 (fix #223): Go selector-call line attribution moves to the FIELD
// node's line (the #201/RUST-2 name-node convention — multi-line receivers
// like `(&pkg.Name{...}).String()` reported the chain-start line; Go was the
// only parser still keying calls off the call node's start).
// v27 (fix #224): Python from-import submodules — `from . import jobs` binds
// jobs.py as a plain NAME; graph-build resolves the composed submodule
// specifier ('.jobs') into fileEntry.moduleResolved and adds the import edge,
// so submodule receivers behave like `import jobs` module receivers
// (persisted moduleResolved/importGraph shapes gain entries).
// v28 (fix #227): canonical index order — everything persisted is written from
// a canonicalized state (_canonicalizeOrder: files/callsCache by path, defs
// arrays by (relativePath, startLine, type, className), calleeIndex sorted),
// so fresh-build, cache-load, and incremental-rebuild states are
// byte-equivalent and command output no longer depends on cache history.
// v29 (fix #229): Rust impl members and Java class methods carry method-level
// `generics` — generic-param receiver types (t.wipe() on TStore: Wipe) resolve
// against the enclosing declaration instead of excluding as type mismatches.
// v30 (fix #230): TS parameter-property modifiers (protected/readonly/...)
// and parameter decorators are no longer recorded as parameter DEFAULTS in
// paramsStructured.
// v31 (fix #231): Java try-with-resources declarations type receivers —
// `try (Res r = new Res())` records receiverType on r.use() like a plain
// declared-type local (#220(7) typing-sources family).
// v32 (fix #238): super(...)/this(...) constructor-delegation call records
// (JS/TS 'constructor' with receiver 'super'; Java under the target class
// name), Java enum-constant constructor invocations (RED(1)), and Go/Rust
// zero-param signatures record '' instead of the '...' unknown sentinel.
// v33 (fix #240): persisted importGraph/exportGraph/moduleResolved content
// changed — Java wildcard imports link EVERY file directly in the package
// (non-recursively; subpackage false links dropped), Rust flat-layout crates
// (no src/) resolve crate:: paths, and super::/crate:: item imports fall back
// to the parent module FILE (mod.rs / <dir>.rs / lib.rs / main.rs).
// v34 (fix #241): Java/Python zero-param signatures record '' instead of the
// '...' unknown sentinel (completes #238's Go/Rust fix), and Rust struct field
// member symbols carry their own visibility in `modifiers` (pub/pub(crate)/...)
// so export listings judge fields per-symbol.
// v35 (fix #245): persisted exports/exportDetails/imports content changed —
// the JS/TS export scanner records `export abstract class`, `export declare`
// wrappers, and `export namespace` (the namespace is the importable name),
// and TS import-equals (`import x = require('./y')`) produces an import
// record (the dependency edge was invisible to all filedeps commands).
// v36 (fix #246): persisted importGraph/moduleResolved content changed —
// Rust own-package-name imports (`use my_crate::helper` in tests/, benches/,
// examples/) resolve into the package's source tree via the Cargo [package]
// name, so integration-test dependency edges exist.
// v37 (fix #247): JS/TS class members carry `private`/`protected`
// accessibility keywords in `modifiers` (deadcode's exported-member check
// treated every TS member as implicitly public).
// v38 (fix #248): Go generic receivers normalize to the type name
// (`Pair[K, V]` → `Pair` in receiver/className); Rust trait members carry
// the trait's own visibility instead of the non-Rust 'public', and Rust
// impl methods record async/unsafe/const/extern qualifiers in modifiers.
// v39 (fix #249): JS/TS modifiers come from AST tokens, not first-line
// text — cached symbols may carry export/async/default fabricated from
// string literals and comments.
// v40 (fix #251): Java field members carry visibility modifiers, enum
// constants carry their implicit public/static/final, and Python type
// aliases (PEP 695 + TypeAlias annotations) are indexed as 'type' symbols.
// v41 (fix #252): CJS export object maps index their shorthand/pair
// function properties (module.exports = { doThing(x){} }) and list them in
// exports; member-expression assignments record RHS identifier function
// references (window.onload = handler).
// v44 (fix #262): JS/TS literal ASSIGNMENTS type the variable (const lines
// = [] → Array), and untyped reassignment deletes inferred types — call
// records carry receiverType on literal-assigned receivers.
// v45 (fix #265): Python typing @overload-decorated defs carry isSignature
// (TS overload parity — pin identity closes over the overload group, and
// pickBestDefinition prefers the implementation).
// v46 (fix #266): Go call records mark New*-prefix-derived receiver types
// as guesses (receiverTypeGuessed / receiverRootTypeGuessed) — convention,
// not compiler truth; the return-type flow map overrides them and
// exclusions never trust them. (fix #267) String-named TS module
// declarations (`declare module '../x'` augmentations) no longer index as
// namespace symbols — they declare no nameable identifier.
// v47 (fix #269): Python absolute imports resolve through the PEP-517 src
// layout (`import click` → src/click/__init__.py) — persisted
// importGraph/exportGraph/moduleResolved content changed.
// v48 (fix #270): Java interface symbols record their extends clause (the
// grammar's extends_interfaces child carries no `extends` field, so the
// field lookup silently returned nothing) — cached interface symbols lack
// the supertypes the deadcode heritage walk reads.
// v49: JS/TS module-scope object-literal dispatch members carry
// registryMember/registryContainer so reachability does not classify live
// HANDLERS[command](...) implementations as dead code.
// v50: persist the same registry fields from parallel workers; v49 worker-built
// caches silently dropped them and therefore cannot be trusted.
// v51: JS/TS call aliases are lexical/position-aware; old calls caches can
// contain resolvedName values leaked from an unrelated block or later line.
// v55: Rust `Self { ... }` struct expressions persist the concrete enclosing
// impl type as their constructor-call name.
// v56: Java call records preserve typed identifiers/static-factory argument
// kinds and capitalized static-field receiver roots for overload/dispatch
// identity.
// v57: Java capitalized type receivers are no longer also persisted as
// implicit-this fields.
// v58: Java enhanced-for variables persist their declared receiver type.
// v59: Java class-literal argument kinds and capitalized static-field
// receivers are persisted for inherited overload/field ownership.
// v60: argument/comment scans ignore every tree-sitter comment node kind
// (line_comment, block_comment, documentation_comment), not only `comment`.
// v61: file entries persist tree-sitter parse-recovery state so doctor never
// reports a recovered/possibly-partial file as a clean parse.
// v62: Go call records preserve receiverTypeQualifier,
// receiverRootTypeQualifier, and package-owned value receiver shape; symbols
// preserve function-valued variables and returned-function result signatures.
// These fields feed package identity and higher-order return flow.
// v63: Python constructor-derived receiver types preserve the imported module
// qualifier (`threading.Thread()` -> receiverTypeQualifier:'threading').
// This prevents external/unresolved type owners from entering the confirmed
// project-method tier through a bare class-name collision.
// v64: Rust calls whose receiver is rebound by an enclosing if-let/while-let
// pattern preserve receiverPatternShadow. Query-time return flow must not
// smear an outer binding's type onto that inner pattern binding.
// v65: Rust turbofish calls inside macro token trees are persisted as calls
// (`m.get_many::<T>()`); v64 caches misclassified them as references.
// v66: Rust call records preserve receiverFlowInvalidated after a non-call
// lexical rebinding, preventing stale return types from excluding true calls.
// v67: JS/TS constructor calls preserve lexical-shadow evidence, and method
// calls on fresh constructions preserve the exact constructed receiver type.
// Both fields affect caller identity and must not be read from older shards.
// v68: unaliased dotted Python imports persist separate package and submodule
// ownership edges (`import pkg.sub` binds pkg and loads pkg.sub).
// v69: CommonJS simple-require bindings preserve defaultLike so callable
// module.exports values resolve exactly across caller and callee queries.
// v70: Python receiver records preserve exact constructor provenance and
// context-manager result bindings for conservative dispatch tiering.
// v71: structural method records preserve untyped local-receiver ownership;
// single-owner spelling alone cannot confirm a parameter/assigned value.
// v72: Rust type symbols preserve the compiler-declared Deref Target so
// wrapper receiver method lookup reaches the target type without guessing.
// v73: JS/TS call records preserve qualified-constructor provenance and bound
// local receivers; conditional reassignments no longer persist a definite
// inferred constructor type past a branch.
// v74: JS/TS CommonJS object-spread barrels persist `module.exports = {
// ...require('./source') }` as source-bearing re-export-all records. Namespace
// calls can therefore establish exact name ownership through the facade.
// Java nested type symbols preserve their enclosing type for exact constructor
// ownership across same-named top-level and inner classes, and cast receivers
// retain their compiler-declared type. Rust tuple fields are indexed by numeric
// position so `self.0.method()` participates in declared-field resolution.
// v75: v5's shared IR path persists lexical-owner ranges and C/C++/C# symbol
// metadata; JS/TS call records preserve inline CommonJS module ownership,
// explicit builtin-member reassignment, and the richer C-family receiver/flow
// evidence used by caller resolution.
// v76: Java member symbols retain their nested enclosing type so overload and
// owner identity cannot conflate same-named inner classes.
// v77: Java call records retain explicit type-qualified receivers and nested
// type qualifiers for receiver-owner routing before overload selection.
// v78: Java argument kinds retain qualified producer ownership, same-class
// helper calls, and generic collection value types for exact overload routing.
// v79: Java chained-call records retain their full producer type path for
// platform collection/receiver ownership.
// v80: Rust chained-call records retain exact producer byte offsets so
// same-line nested constructors cannot collide in the fold.
// v81: Rust producer identities include the complete byte span, separating
// repeated same-name hops whose nested call expressions share a start offset.
// v82: Rust macro symbols persist conservative transcriber return contracts;
// macro invocations and token-tree calls retain complete producer spans and
// path ownership for exact builder-chain folding.
// v83: Rust callable symbols persist callback parameter type contracts and
// calls inside closures retain their enclosing call/argument identity.
// v84: Rust token-tree call records retain their containing macro identity so
// code-generation templates (`quote!`) can use their own trust policy.
// v85: Rust callable symbols persist declared iterator Item types for exact
// closure and loop receiver inference.
// v86: JS/TS package self-references can resolve a source entry when exported
// build artifacts are absent, changing persisted module ownership graphs.
// v87: JS/TS and Rust call records retain their lexical function-scope chain
// so return-flow assignments remain visible inside nested closures.
// v88: JS/TS callable symbols persist a unanimous concrete constructor return
// for runtime dispatch through interface-typed factory annotations.
// v89: JS/TS call records retain exact producer byte spans for same-line
// return-flow assignments and chained-call identity.
// v90: TypeScript object type aliases persist their declared field/method
// members so structural field-hop resolution can use their type contracts;
// explicit Type.prototype method bindings retain their type owner.
// v91: Python call records retain complete attribute receiver paths and their
// annotated root type for multi-hop declared-field resolution.
// v92: Python calls retain isinstance-refined receiver types.
// v93: Python calls retain receiver types derived from annotated iterable
// tuple destructuring in loops and comprehensions.
// v94: Python variadic parameter receivers retain their container type
// (**kwargs is dict, *args is tuple).
// v95: Python static generic aliases normalize to their runtime identity;
// calls retain receiver types from same-file callable iterable returns and
// collection-protocol conditional normalization.
// v96: Python explicit instance-field type comments type receivers yielded
// by loops and comprehensions over those fields.
// v97: Python receiver records preserve compiler-declared variable types
// through later assignments and unwrap parenthesized chained receivers.
// v98: Python calls retain declared attribute paths that supply loop and
// comprehension receiver values.
// v99: Python context-manager producer calls retain their `as` target so
// Iterator/ContextManager return contracts type the bound receiver.
// v100: builtin open() context bindings retain their IO receiver type.
// v101: Python generator yield assignments retain the declared send type.
// v102: Python subscript receivers retain exact value types from local
// string-keyed dictionary literals.
// v103: Python pickle round-trip receivers retain the serialized value's
// type plus the stdlib provenance needed to validate that contract.
// v104: Python self-referential assignment calls retain the receiver's
// pre-assignment type.
// v105: Python calls persist nested lexical ownership, returned-constructor
// contracts, and runtime instance-field assignments used by exact receiver
// flow.
// v106: Go calls persist package-scope typed receivers and exact wrapper-call
// ownership used by the nominal dispatch path.
// v107: Rust imports persist fully flattened grouped-use leaves; call records
// retain iterator/collection contracts, match-payload provenance, multi-hop
// field paths, tuple/match assignment producers, and primitive slice roots.
// v108: JavaScript/TypeScript call records retain unresolved deep-member
// receiver provenance so name bindings cannot impersonate receiver identity.
// v109: Python call records retain positive receiver-exact hasattr capability
// guards so uncertainty can name the runtime dispatch boundary.
// v110: Rust untyped closure parameters block same-named outer receiver
// annotations instead of persisting a stale, unrelated receiver type.
// v111: Java call IR preserves lexical nested-type owners and uses declared
// field types for overload argument shapes.
// v112: Java argument kinds retain class-qualified field identity so the
// field declaration's static value type participates in overload selection.
// v113: persist common unsupported source files so cached repo/health output
// cannot silently lose the grep handoff discovered during a full scan.
// v114: Rust impl owners normalize nested generics and reference impls to the
// same concrete identity used by receiver-flow analysis.
// v115: C# callable symbols persist extension-method identity and their
// receiver parameter marker; string/char literal receiver typing changes the
// call evidence consumed from cached indexes.
// v116: C# call records persist overload argument kinds and callable-scoped
// receiver types; enum members are indexed as typed fields for exact overload
// selection.
// v117: nullable GetValueOrDefault argument shapes retain their underlying
// value type for C# inherited-overload selection.
// v118: C# declarations nested under preprocessor nodes and recovered
// namespace-level method siblings remain attached to their lexical class.
// v125: C/C++ multiline typedef/class symbols persist the declaration
// identifier's nameLine so compiler-selected handles survive caching.
// v126: C/C++ parser recovery recognizes calling-convention/export macros
// between a builtin return type and a function name.
// v127: ambiguous .h files use the repository translation-unit convention
// when no compilation database or same-directory source sibling is present.
// v128: C++ using-alias symbols are indexed and template-qualified
// out-of-line methods close with their in-class declarations.
// v150: C/C++ call records persist source spans and chained-receiver producer
// links so the nominal return-type fold can resolve call().member() identity.
// v151: inheritance graphs normalize compiler-owned qualified nominal bases
// (for example `detail::buffer<T>`) to their indexed type identity.
// v152: C/C++ callable signatures persist anonymous C-style variadic tails.
// v153: C++ callable symbols persist explicit C-language linkage identity.
// v154: C/C++ calls parsed from preprocessor replacement lists persist their
// macro-body and macro-parameter provenance.
// v155: C# method symbols persist explicit-interface ownership so ordinary
// member overload resolution cannot select an interface-only implementation.
// v156: C# calls persist cast receiver types and multi-hop/null-forgiving
// declared-field paths used for compiler-grade member ownership.
// v157: C# cast receivers distinguish `((IFace)this).M()` from an arbitrary
// interface-typed variable so explicit implementations are never overclaimed.
// v159: importBindings persist source lines so rename plans can edit aliased
// CJS/Python imports without relying on usage-kind heuristics.
// v160: C# file entries persist project-wide `global using` modules.
// v166: C++ nested aliases persist their lexical owner ranges, and `auto`
// return functions persist a unanimously inferred local concrete type. v165
// was used during prerelease development before both fields were complete.
// v173: JS/TS fluent methods persist AST-proven `this` return identity, and
// nested const/arrow callables persist their enclosing lexical owner range.
// v172: immutable JS/TS class-member aliases materialize their local and
// exported callable identities, preserving declared return types through
// factory aliases and chained receivers.
// v171: import bindings persist their syntactic kind (named/default/namespace)
// so an exported ESM namespace object can carry exact member ownership through
// a downstream named or default import.
// v170: statically-owned CommonJS property assignments persist their local
// callable identity, allowing exact module ownership to exclude a different
// same-name export without treating all CJS surfaces as opaque.
// v169: CommonJS export details distinguish the value assigned directly to
// module.exports (`defaultLike`) from property exports; this prevents a
// namespace require from becoming a confirmed call to every exported member.
// v168: JS/TS one-hop member-assignment defs persist assignedReceiver — the
// object they patch (`console.log = fn` → 'console') — so the builtin-global
// exclusion can see cross-file that a project def rebinds the global's
// member (fix #286a); impl-kind symbols leave the bindings table (#286b).
// v177: C++ `template <>` full-specialization defs persist isSpecialization
// (fix #299A — identity closure with the primary template), and C++
// argument-position calls through a local callable variable record kind
// 'expr' instead of call:NAME (fix #299B shadow guard).
// v178: extendsGraph entries persist the defining symbol's startLine so
// scope-aware consumers can pick the right def when several same-name
// classes live in one file — function-local test subclasses (fix #300,
// attrs-measured); Go range VALUE variables are typed from the container's
// element type (declared fields/params/vars/literals — `for _, route :=
// range r.routes` types route as Route; fix #300, mux-measured), changing
// persisted call-record receiverTypes.
// v179: Go unnamed interface parameters are retained in paramsStructured;
// old caches report zero-arity interface methods and break rename closure.
// v183: Go calls persist exact spans, builtin-new receiver types, indexed
// multi-return assignment targets, and lexical-closure result hints for exact
// chain/tuple flow; Rust macro-token calls retain compiler-declared closure
// parameter receiver types, and Rust functions retain generic trait bounds.
// v184: Python constructor-result records no longer retain a receiverType
// inferred from an uppercase name that is value-bound in the lexical scope
// (fix #304).  Reject v183 calls shards so stale false receiver evidence
// cannot survive an engine upgrade.
// v185: C# deep member receivers retain their root+field path instead of a
// false terminal receiverType copied from the root variable (fix #305).
// v188: C++ call records retain enclosing macro-argument positions and macro
// symbols retain AST-derived parameter qualification/forwarding effects, so
// replacement-list requalification cannot masquerade as lexical calls
// (fix #306).
// v189: Python import records retain function-local/deferred scope so cycle
// reporting can classify import-time vs lazy edges from fresh and cached
// indexes; C# properties retain property identity instead of masquerading as
// ordinary fields for accessor impact/refactoring.
// v190: members of Rust generic impl owners retain ownerGenerics so blanket
// impl parameters (`impl<I> Trait for I`) cannot be mistaken for concrete
// receiver types after a cache round-trip (fix #302).
// v191: Python call records retain untyped loop-element provenance so a
// same-spelled project method cannot gain confirmed identity after reload.
// v192: JS/TS callback records carry moduleLocalBinding so dynamically
// produced module values cannot borrow target identity from file imports.
// v193: overload-heavy JS/TS class-member aliases materialize when every
// declared return has one concrete runtime head, changing indexed symbols.
// v194: JS/TS static fields preserve direct same-file callable forwarding for
// immutable module/export aliases (fix #313).
// v195: JS/TS call records retain safe ordered namespace-spread receiver
// compositions for exact module export ownership (fix #314).
// v196: TS parameter type references no longer mark namespace receiver roots
// as locally shadowed, changing receiverLocalBinding evidence (fix #315).
// v197 (fix #317): JS/TS expression-bodied arrow symbols persist the exact
// returned call span so query-time flow can resolve compiler-inferred factory
// results without treating block bodies or arbitrary expressions as returns.
// v198 (fix #318): JS/TS one-return methods persist exact this-field paths for
// generic declared-field result flow.
// v199 (fix #321): Python call records persist receiver types derived from
// exact, scope-local class-value aliases such as `_Segment = Segment`.
// v200 (fix #323): Python dotted module calls persist their exact import
// specifier (`import rich.repr` → `rich.repr.auto()`).
// v201 (fix #324): Python method-call records persist simple subscript roots
// and their local type provenance for `items[key].method()` dispatch; local
// callable aliases/non-callable bindings no longer leak across functions.
// v202 (fix #325): Python call records preserve exact typed subscript sources
// across one local assignment (`item = items[key]; item.method()`).
// v203 (fix #326): Python call records type stable, direct module constructor
// globals even when their functions are declared before the assignment.
// v204 (fix #328): Python union-alias symbols retain their concrete members
// so imported annotations can participate in exact conditional narrowing.
// v205 (fix #332): Go method-call records retain capture-aware lexical scope
// chains so return-type flow reaches nested closures without crossing shadows.
// v206 (fix #333): Go calls assigned in `var` declarations retain their
// declaration targets for compiler-return-type receiver flow.
// v207 (fix #334): Go method-call records retain compiler-exact receiver
// types for values bound from declared map, slice, and array indexes.
// v208 (fix #335): Go indexed-value calls preserve receiver-root/field
// provenance so sibling-file container declarations resolve query-time.
// v210 (fixes #337-#339): importDetails persisted for every language (was Python-only),
// require(path.join(__dirname, ...)) composes to a static relative specifier,
// and import records carry deferredReason (function-local / type-checking / type-only).
// v211: path-utility composition requires unshadowed binding evidence; mixed
// default/type imports and inline type re-exports preserve execution timing.
// Python TYPE_CHECKING guards require typing ownership and no rebinding.
// v212 (fix #342): extendsGraph/extendedByGraph no longer persisted (rebuilt on load).
// v213 (fix #348): Python from-import records carry per-name `renames` so
// import bindings pair each alias with its own module.
// v215: receiver-type provenance records the originating AST fact (#355).
// v224 (#355 recovery): Go declaration origins; Rust aliases, wrapper patterns,
// copied bindings and qualified macro receivers; TS indexed array evidence.
// v225 (fix #357): Rust `use path::name as local` bindings record the original name with a paired `renames` alias.
// v226: bundled/minified filename exclusions are disclosed in discoveryIssues.
// v227: signature parameter/return text excludes AST comments in every language.
// v228: Python keyword arguments retain the same callable-reference facts as positional arguments.
// v229 (fix #359): subscripts of declared containers type their element
// receivers (Python dict/list/Sequence, TS Array/Record/index signatures and
// `const c = xs[i]`, Java/C/C++ arrays, C# BCL indexers, C++ std containers,
// Rust Vec/HashMap/arrays).
// v230 (fix #360): Go embedded-field symbols carry `embedded`; Go files carry
// typeConversions (concrete values flowing into differently-typed slots);
// Rust `fn name(...)` inside macro token trees is no longer a call record.
// v231 (fix #361): C/C++ recovery keeps include-guarded bodies and
// access-specifier/statement macros inside class bodies; C++ macros carry
// namespaceScope, C++ files carry macroScopeMarkers and cppUsings, C++ path
// calls carry qualifierTemplateParam; angle-bracket project includes resolve
// through include directories and basename-resolved quoted includes are
// recorded in fileEntry.includeFallback.
// v232 (fix #362): C/C++ function-like macros carry their replacement-list
// template (ppParams/ppVariadic/ppBody); `#define`/`#include` directives the
// grammar places inside enumerator lists or initializers are indexed; the
// index cache carries per-file macro-expansion records (`macroExpansion`).
// v233 (fix #363): file entries carry `reflectionSites` (reflective member
// accesses: literal names, name patterns built from literal fragments,
// receiver facts), extracted from each file's own parse at index time.
// v234 (fix #364): Python functions whose own body yields and C# iterator
// methods (`yield return`) carry `isGenerator`, so audit-async classifies
// async generators as async iterators rather than coroutines.
// v235 (fix #366): JS/TS and Python call records carry `requestConfig`
// (object-literal / keyword `url`/`path` request configuration), C#
// attributes keep non-literal `args`, and Python absolute imports resolve
// against nested source roots (moduleResolved/importGraph content changed).
// v236 (fix #367): C/C++ definitions and calls inside `__cplusplus` blocks
// the file's own language skips are indexed with `languageBranch`.
// v238 (fix #369): Rust path calls carry `returnPosition` (the value the
// enclosing fn returns) and aliased `extern crate x as y;` declarations
// become import bindings.
// v239 (fix #370): Rust functions, methods and type aliases carry
// `futureReturn`; Rust qualifiers (async/unsafe/const/extern) come from the
// AST, and trait `async fn` members carry isAsync.
// v242 (fix #372): the index carries `cargoManifests` (the workspace crate
// registry's manifest snapshot, stat-validated for staleness).
// v243 (fix #372): Rust call records mark every value that flows on or is
// read from its local (`valueConsumed` 'flow'/'stored'), and a method taken
// on a stored value as `consumingMethod`; file entries carry `openCalls`
// (call shapes, replacing openCallNames); large directories' calls shards
// are split into path buckets.
// v244 (fix #374): Rust files invoking project macro_rules! carry
// `rustMacroExpansion` (expansion record, revalidated per build); their
// symbols and call records are those of the expanded file, and facts
// produced inside an invocation carry `macroExpansion`.
// v245 (fix #375): calls shards store each file's enclosing-function,
// macro-expansion and receiver-evidence objects once (`fx` / `mx` / `rx`
// tables, referenced by position).
// v246 (fix #377): Rust `mod` declarations resolve by the module layout
// rules (foo.rs + foo/ children, #[path], inline-module nesting); persisted
// moduleResolved/importGraph content changed.
// v247 (fix #378): Go generic instantiation calls (`f[T](x)`, `pkg.F[T](x)`)
// are call records, generic receivers/parameters are typed by their base
// type, Go aliases record `aliasOf` for generic bases and `aliasQualifier`
// for package-qualified ones, package-qualified function values are function
// references, and function-local Go types and JS classes carry their lexical
// scope.
// v248 (fix #379): C/C++ recovery blanks a decoration macro before a second
// type specifier and in `class EXPORT Name : bases` heads, member-list macro
// invocations carry their access effect (`accessAfterMacro`), and functions
// under a preprocessor conditional record `ppBranch`.
// v249 (fix #380): C# type definitions carry `typeArity` and their members
// `ownerTypeArity`; call records carry the written type-argument count of
// constructors (`typeArgs`), type-qualified and typed receivers
// (`receiverTypeArgs`, `receiverRootTypeArgs`); generic type receivers
// (`Outcome<int>.Create()`) are type-qualified; Java `implements` keeps
// qualified supertypes.
// v250 (fix #381): Python function-local classes carry their lexical scope,
// and Python/JS/Java/C#/Go/Rust call records on a one-hop local alias of a
// field path or typed local receive like the aliased expression.
// v251 (fix #383): route registrations carry `handlerArgs` (JS/TS, Go),
// Go method-first registrations (`Handle(method, path, h)`)
// `methodFirstRoute`, Fastify route-config objects their `handler`, Go request constructors
// `requestTarget` { method, url }, and axum `.route()` calls `methodRouter`;
// Go file entries carry `packageName` (the package clause).
// v252 (fix #384): JS/TS member-assigned functions carry `assignedObject`
// ('global' | 'object') and `selfNamed` (bare-name reachability).
// v253 (fix #385): C/C++ members inside preprocessor conditionals of a class
// body are indexed (with `ppBranch`), invocations of a file's own
// function-like macros read as declarations are recovered (members they
// declare carry `generatedByMacro`), and macro invocations read as functions
// are not indexed.
// v254 (fix #386): specs of a grouped Go `type ( ... )` declaration carry
// `nameLine` (the line naming the type).
// v255 (fix #387): C/C++ recovery blanks declaration-specifier macros, never
// the type, scope or keyword next to them (return types, members and line
// numbers of recovered declarations changed); C/C++ file entries carry
// `recoveryBlanks` (the byte ranges the recovery blanked).
// v256 (fix #389): Java annotation types (`@interface`, `annotationType`) with
// their elements and interface constants, Java type `nameLine`, Rust unions,
// struct/variant `valueShape` ('unit' | 'tuple'), C/C++ function-local class
// scopes, file-level `moduleValueAliases` (Python/JS/TS), Rust call records'
// `receiverValuePath` for unbound identifiers / struct expressions / one-hop
// locals (`receiverValueKind`), Java annotation element call records
// (`annotationElement`, `implicitName`), C# typeof reflection `arity`.
// v257 (fix #390): C# declarations carry `nameLine` when attributes start
// them and `generics` (type parameter names) on generic types, methods and
// local functions; C++ class templates carry `generics`; Java fields and
// TS/JS decorated fields carry `nameLine`; Java/C# call records read a `+`
// with a string operand as a `string` argument.
// v259 (fix #391): C++ friend functions are namespace-scope functions
// (`friendOf` names the befriending class) instead of members, and member
// templates carry their return type and `templateDependent`; namespace-scope
// macro invocations followed by a body are generated callables
// (`generatedByMacro`); C# files whose `#if` splits a declaration are read
// through configuration views, recorded per file as `conditionalViews`;
// C# explicit interface properties, indexers and events carry
// `explicitInterface`; large C/C++ files resolve the conditionals the
// grammar could not place; C#/Java call records carry explicit method type
// arguments (`methodTypeArgs`) and lambda parameter counts (`lambda:N`), and
// C# argument kinds type `params` parameters, fields of the enclosing type
// and array creations by rank.
// v260 (fix #392): Rust top-level const/static items carry their declared
// type (`valueType`); Python module aliases bound on several module-level
// paths carry `alternatives`, JS/TS `let`/`var` aliases never reassigned are
// aliases; Java enums record `implements` and their methods' `nameLine` /
// annotations; Rust call records on locals destructured from `self` carry
// the field-hop receiver; Python usage records classify default values as
// references and bare/lambda parameters as definitions (plan's usage mode
// adds each bare reference's lexical scope verdict).
// v261 (fix #393): C/C++ unnamed parameters carry `unnamed` with their type
// as the name; C++ `v->m()` call records carry `receiverArrow` (and the
// declared object type `receiverArrowObject` when `v` is an object); C++
// function templates carry `templateParams`, member templates with a body
// are definitions, members in skipped conditional branches are indexed,
// namespaces left as ERROR tokens or closed early by the parse scope their
// declarations, large files resolve brace-splitting conditionals, pointer
// arguments keep their pointer level in `type:` argument kinds; C#
// delegates carry `delegateParams` and target-typed `new(..)` records a
// constructor call (`targetTyped`).
// v262 (fix #394): Java argument kinds keep array dimensions
// (`type:java.lang.String[]`, `new:..[]`, `cast:..[]`) and receivers
// declared with a package-qualified type carry the package as
// `receiverTypeQualifier`.
// v263 (fix #395): C# declarations carry their full namespace (every
// enclosing `namespace` block), C# using directives record the namespace
// they sit in, `using static` and `global using`.
// v264 (fix #396): C/C++ anonymous typedef'd specifiers record
// `typedefName`, nested classes (in-class and `struct Outer::Inner`)
// `enclosingType`, generated callables their identifier arguments
// (`generatedByMacro.args`) and pasted member-list names `unspelled`; calls
// on `#define` continuation lines are replacement-list calls; recovery blanks
// decoration macros before parenthesized names and return-type macro
// invocations; files record the project macro names their recovery used
// (`externalMacroNames`, `externalMacroKey`, `recoveryCandidates`).
// v265 (fix #396): a replacement-list receiver declared with a macro
// parameter as its type carries no receiver type.
// v266 (fix #396): a class body the grammar closed early is never read as
// the return type of the next member (no decoration blank there).
// v267 (fix #397): JS/TS bare records of names an object pattern binds carry
// `destructured` (property key, position, source receiver facts); local
// shadows carry the shadowing declaration's line as `localShadow` (-1 for a
// parameter) and plain calls carry them too; stored methods record `memberValue` references;
// `require('m').y` binds y under the local name; object-literal members
// carry `objectLiteralLine` (accessors their get/set kind); usages mark
// shorthand properties and import aliases; the index persists the
// in-repository JS packages (`jsWorkspacePackages`); JS call records carry
// `uncertain` only when true.
// v268 (fix #398): repeated import source names retain every local binding;
// an alias record applies to one specifier, not all same-name specifiers.
// v269 (fix #398F): Python files record `configurationItems` (names bound in
// one scope only in exclusive `if`/`try`/`match` branches).
// v270 (fix #399): Go files record `packageVars` (package-level variables
// with their declared static types) and their `buildConstraint`; Go method
// calls on a receiver no scope of the file binds carry `receiverPackageScope`.
// v271 (fix #400): Go imports that write no local name are marked
// `implicitName` (a project import's local name is its package clause) and
// carry the name the Go tools suggest (`go-json` is `json`, `core/v1` `v1`);
// `packageVars` also record constants and `valueFrom` initializers, and
// untyped package-level variables of the file carry `receiverPackageScope`.
// C# target-typed `new(..)` arguments and member assignments are `new`
// records with a `targetSlot` (files list their `targetTypedKeys`), C# types
// record `primaryParams`; Python bound-method reads assigned to a name
// (`loads = registry.loads`) are method-value records.
// v272 (fix #401): Rust receivers typed through std deref wrappers carry the
// target type with the wrapper chain on their evidence (`derefVia`), statics
// record `valueDerefVia`, array literal receivers are 'array'; C++ subscript
// receivers of class objects record `receiverSubscriptObject`, macro-body
// receivers declared with a macro parameter `receiverMacroParam`, and
// `T v(X());` initializer calls are `declarationReading` records; C#
// target-typed `new(..)` collection elements are typed, argument slots of
// generic receivers carry `receiverTypeText` (a `~` targetTypedKeys entry);
// Java `super` calls in enum-constant bodies carry `receiverSuperType`.
// v273 (fix #402): Python defs under compound statements of a class body
// are methods of the class and `Union[X, None]` annotations name X; JS/TS
// anonymous default exports and member-assigned functions record `isAsync`,
// a default import beside named or namespace imports is its own `default`
// import record; JS/TS and Python member-call records mark `awaited` and
// `passedAsArgument`.
// v274 (fix #403): a Python reference inside a lambda whose enclosing def
// binds the name records that def as its `localShadowScope`.
// v275 (fix #405): a Rust file whose macro-expansion calls are pending
// records every expansion's hygiene start and expanded length
// (`rustMacroExpansion.expansions`); its `words` leave out the text of
// literals and comments.
// v276 (fix #405b): a pending Rust file whose expansions the calls pass
// reads by groups records each group's lines, expanded length and the words
// its expansions output and its headers hold (`rustMacroExpansion.groups`).
// v277: refactoring usages distinguish declarator-name tokens from value
// references; C# local-function name tokens are definitions.
// v278: generic invocation usages preserve the terminal name and receiver.
// v279: C++ using facts retain their enclosing preprocessor branch groups.
// v291: Value declarations retain lexical scope and forward-declaration facts;
// value queries retain source-local shadow/text proofs and lexical block
// ranges with each parse view's error positions.
// v292: Python class syntax facts retain members, writes and dynamic stores.
// v300: Java constructor declarations, construction arguments and delegation
// records; qualified construction types, declaration source extents and
// JS/TS assigned value names.
// v303: Java producer chains retain argument counts for collection contracts.
// v304: Java receiver producer paths retain their written type and source scope.
// v305: Java variadic parameters retain their declared array type.
// v306: Overload witnesses omit absent optional object fields consistently.
// v307: Overload witnesses capture observed file fields separately.
// v308 (fix #419): Java records without a declared canonical constructor
// carry its parameters (`primaryParams`); record constructors delegate.
// v309 (fix #421): C++ out-of-class constructor mem-initializers and
// default initializations are call records.
// v310 (fix #422): Rust bare and path call records carry the binding the
// enclosing blocks give their name (`scopeBinding`, `receiverScopeBinding`),
// qualified-path receivers and `macroScopeUnknown`; block `use` imports carry
// their block lines and `use` items their visibility; files list their
// item-position macro invocations (`itemMacros`).
// v311 (fix #423): JS/TS module resolution follows a directory's package.json
// `main` and maps workspace subpath exports naming absent build output to
// their `src/` sources (persisted `moduleResolved` and import edges).
// v312 (fix #424): Python usage records mark module-path segments
// (`modulePath`) and the source-side name of an aliased from-import
// (`importSource`).
// v313 (fix #425): Go call records read method expressions `(*T).M` like
// `T.M`, mark receivers no local binds (`receiverPackageLevel`), record
// conversion operands, instantiated values and positional literal-element
// selectors as values, and type type-switch bindings per clause.
// v314 (fix #426): C# `out var` / implicitly typed pattern locals record no
// receiver type (was the written `var`).
// v315 (fix #427): C/C++ call records mark `field->m()` receivers
// (`receiverFieldArrow`), the implicit object's constness
// (`receiverConst`) and `(N)(x)` cast-or-call shapes
// (`parenthesizedCallee`); member functions record `memberConst` /
// `refQualifier`; a definition after a `static` declaration is `static`;
// out-of-class conversion operators, pointer-to-member parameters,
// `decltype(x)` locals and macro-wrapped C bodies are read; deduction
// guides are no functions.
// v316 (fix #428): C# call records mark implicitly typed lambda arguments
// (`lambda:N:i`); Java files whose only parse errors are type annotations
// before a variable arity `...` are read from the recovered parse (the
// parameter is kept); reflection sites keyed by a parameter of the enclosing
// callable record it (`keyParameter`).
// v317 (fix #430): Python instance attributes (`self.x = v`), every name of
// a Go multi-name field, Java enum fields, C/C++ members of unnamed nested
// structs and unions (`memberPaths`) and C++ variable templates are indexed;
// C# receivers drop the null-forgiving `!`; Java resources take their
// declared type; C/C++ macro bodies read `#param` as a string literal.
// v318 (fix #431): JS/TS properties a class's methods assign on `this` are
// indexed as fields (`instanceAttribute`); value-reference records read
// destructuring assignment targets as writes, parameter defaults as reads
// and Python dict keys as values.
// v319 (fix #433): a saved symbol keeps `file` (and a default `bindingId`)
// as a 0 placeholder at its built position, so a loaded symbol has the key
// order of a fresh build.
// v320 (fix #434): call records of constructions through a method's own
// receiver (`cls(..)`, `type(self)(..)`, `self.__class__(..)`, `new
// this(..)`, `new this.constructor(..)`) carry `ownClass`.
// v321 (fix #436): file entries carry `computedDispatchSites`, extracted
// from the literal parse at index time (the doctor read them by parsing every
// file on the first `repo` of a process).
// v322: C# constructions retain terminal names and arity; nested generic receivers retain their qualifier.
// v326: C++ files retain raw base-clause positions and their syntactic scopes.
// v327: Python explicit-argument super calls retain a producer, not a lexical parent receiver.
// v328: ambiguous C++ direct initializers retain empty template-call records.
// v331: source paths excluded by .ucn.json are recorded one issue per source
// file (searched as text per name), with `outside-project` and
// `text-scan-budget` reasons; parse-failed files keep their size and mtime.
// v332: members a subtype or a structural satisfier must supply carry
// `requiredMember` (interface and object-type signatures that are not
// optional, abstract members, bodiless trait methods, Go interface method
// elements, Python abstract and Protocol members, C++ pure virtuals); a
// Python protocol class carries `protocolClass`.
// v333: a JS/TS file's `moduleAssignedNames` leaves out writes to a name a
// function or block declares itself (they never reach the module's binding);
// a Python call whose only argument is a bare generator counts one argument.
// v334: file entries carry `reflectionUses` and `evalUses`, call sites of the
// language's reflection and code-execution vocabulary counted in the tree at
// index time (`repo` and the completeness footer counted them by reading
// every file's text on each query).
// v335: reflection/eval facts follow commented and parenthesized callees;
// package reflection qualifiers retain Unicode names and lexical ownership.
// v336 (fixes #501/#503): binding-resolved Python registration/reflection,
// nested runtime owner paths, JS computed calls, and owned Rust attributes.
// v337 (fix #505): `reflectionSites` hold the attributes a test double
// patches by name: pytest's `monkeypatch` and pytest-mock's `mocker`
// fixtures, a patch target with a runtime part (`runtimeTarget` is then a
// glob, `*.name`), a patch call on a receiver with no proven identity.
// v338 (fix #506c): a Go call whose callee is a local of the enclosing
// function carries `localShadow`, as the other languages' records do.
// v339 (fix #508): Python file entries carry `stringRegions`, where the
// file's string literals are (core/string-regions.js), and
// `normalizedIdentifiers`, the NFKC forms of identifiers written otherwise
// (core/python-binding-identity.js): the dead-code audit reads both instead
// of parsing and normalizing the files on each query.
// v340 (fix #512): a test double's patch site may be `deferred` (a name
// that is a parameter of the callable holding it, with the alternatives the
// callers' values complete) or `open` (a member no value closes, its
// `runtimeTarget` a glob such as `pkg.mod.*` or `*`); parametrize marks,
// `str.join`, literal container lookups and more than eight values are read.
// v341 (fix #515): Go, Java and C# method calls whose receiver is a
// parameter or local of the enclosing function carry `receiverLocalBinding`,
// as the Python and JavaScript records do; a C# receiver so bound is not
// `receiverIsTypeQualified`.
// v342 (fixes #517, #523): JS-family callable arguments carry their consumer and position.
// Go calls through a stable local copy of a package function carry its resolved name.
// v343 (fix #525): Rust items, `use` import details and block bindings under
// `#[cfg(..)]` carry `conditions`, the predicates they are compiled under; a
// conditional block binding lists the block's other bindings of the name as
// `alternatives`.
// v345 (fix #533): discard indexes that could include external symlink targets.
// v346 (fix #541): track resolution inputs, including absent manifests.
// v347 (fix #581): JS/TS wrapped arrow fields and callable declarations
// behind comments in wrappers are indexed as callables.
// v348 (fix #706): optional verified C-family recovery replay keys.
// v349 (fix #768): discard signatures and C++ call evidence that could
// depend on whether tree-sitter reused node wrappers.
// v350 (fix #772): file identity and ctime in source, failure, manifest
// and call metadata. Restoring an mtime can no longer hide a replacement.
// v351 (fix #783): rebuild Java graph edges that previously resolved a
// qualified type to an unrelated class of the same name in this package.
// v352 (fix #784): refresh Java edges with lexical shadowing, unnamed
// packages, annotation types and method references.
// v353 (fix #799): distinguish dynamic expressions from module specifiers
// in cached import details, dependency edges and receiver bindings.
// v354 (fix #800): include exact expression spans on indirect calls.
// v355 (fix #802): object shorthand with a default introduces a local,
// including in embedded scripts. Refresh persisted usage evidence.
// v356 (fix #810): rebuild indexes that omitted typed module sources.
// v357 (fix #804): static template loads now carry a module specifier
// on import and call records.
// v358 (fix #815): virtual HTML roots do not establish module bindings.
// v359 (fix #806): indirect calls carry lexical shadows and alias keys.
// v360 (fix #814): quoted loads depend on the lexical loader and its base.
// v361 (fix #811): proven call, apply and bind member invocations are direct calls.
// v362 (fix #829): indirect call locations follow the callable token.
// v363 (fix #839): disjoint declarations retain distinct symbol records on one line.
// v364 (fix #819): module receivers require evidence reaching their own binding.
// v365 (fix #813): Rust imports and inline modules carry exact lexical positions.
// v366 (fix #817): JavaScript aliases carry use-site ownership and write uncertainty.
// v367 (fix #848): Rust expansions retain physical neighbors and distinct synthetic spans.
// v368 (fix #827): cache Rust standalone entry and uncertain module placement evidence.
// v369 (fix #867): guard computed dispatch against hoists, dynamic keys and shadowing.
// v370 (fix #844): invalidate original JavaScript module ownership on property writes.
// v371 (fix #843): read async from each callable token and its own span.
// v372 (fix #828): retain Rust block import paths, glob boundaries and conditional bindings.
// v373 (fix #838): retain the selected static bracket member through adapter calls.
// v374 (fix #852): recognize complete Rust async closure token shapes in asyncClosureNames.
// v375 (fix #892): retain discarded and wildcard-dropped Rust aggregate futures.
// v376 (fix #871): Rust macro definitions carry exact lexical scope offsets.
// v377 (fix #881): Track assignments to mutable JavaScript aliases.
// v378 (fix #894): Reassess open Rust calls whose sole stored read is discarded.
// v379 (fix #882): Retain Rust associated type projections and item macro coverage.
// v380 (fix #885): Record the identifier line for decorated JS methods and applied member usage kinds.
// v381 (fix #857): Rebuild reachability with registration-specific entrypoint roots.
// v382 (fix #900): Scope inferred receiver types to the parameters and declarations that own them.
// v383 (fix #859): Regenerate reachable symbols for bound Python router decorators.
// v384 (fix #906): Recheck require receiver ownership through grouped or computed intrinsic mutations.
// v385 (fix #909): Preserve Python module API scope and explicit export list facts.
// v386 (fix #910): Index Unicode uppercase Go exports and visibility modifiers.
// v387 (fix #920): Keep lexical scope on local Go members and state and enumerate package exports.
// v388 (fix #850): Persist writes to members of shared CommonJS objects across modules.
// v389 (fix #923): Recover final grouped Go declarations without dropping the syntax warning.
// v390 (fix #896): Rebuild Go HTTP records with method-first literal and qualified verb support.
// v391 (fix #912): Record whole-object CommonJS forwards for shared write analysis.
// v392 (fix #926): Read explicit TS type-only clauses and export star syntax.
// v393 (fix #825): Recognize declared call/apply/bind methods reached through class fields.
// v394 (fix #940): Type local field receivers only from stable TypeScript declarations and assignments.
// v395 (fix #947): Read JS import, export and namespace aliases through comments.
// v396 (fix #946): Include direct Python calls unpacked into list and set displays.
// v397 (fix #948): Persist module paths and include fallback records even for __proto__ keys.
// v398 (fix #928): Persist Rust trait self parameter layers and explicit self types.
// v399 (fix #935): Store possible imported class methods alongside Function adapter calls.
// v400 (fix #931): Record property writes through module.exports on the forwarded object.
// v401 (fix #917): Rust standard macro arguments carry unit paths and empty-argument evidence.
// v402 (fix #951): Record namespace membership, TS export assignments and destructured export targets.
// v403 (fix #957): Track type-only stars, mixed import roles and re-export bindings separately.
// v404 (fix #953): Remember conditional Rust macro availability and conditional prelude gaps.
// v405 (fix #972): Recover exact multiline JS and TS forwarding clauses split by automatic semicolon insertion.
// v406 (fix #962): Preserve same-line inline scripts, with ambiguous syntax recorded as recovery.
// v407 (fix #968): Preserve split export declarations and default interface identity.
// v408 (fix #983): Parse event handler bodies and preserve token positions through HTML references.
// v409 (fix #970): Retain escaped identifier facts and resolve literal ESM source values.
// v410 (fix #981): Carry module and local bindings into JavaScript callback and adapter references.
// v411 (fix #991): Index the terminal token and explicit path of qualified C++ object calls.
// v412 (fix #997): Persist imported Python namespace sites for dictionary and attribute operations.
// v413 (fix #1005): Preserve C++ using positions, explicit global qualification and copied type locations.
// v414 (fix #1007): Distinguish imported Python module writes from reads for caller and callee routing.
// v415 (fix #1037): Use the original Go type declaration as evidence for indexed, ranged and copied receivers.
// v416 (fix #1038): Preserve aliased Python overload signatures and module namespace writes.
// v417 (fix #1041): Omit Python registry evictions from persisted module replacement sites.
// v418 (fix #1056): Preserve generic and argument arities of C# constructions after casts.
const CACHE_FORMAT_VERSION = 418;
const USAGE_CACHE_FILE = 'usage-results.json';

function usageResultKey(index, filePath, name, mode) {
    const hash = index.files.get(filePath)?.hash || '';
    return `${filePath}\0${hash}\0${name}${mode ? `\0${mode}` : ''}`;
}

// A syntax family's stored value weighs what its producer declares
// (core/source-memo.js SYNTAX_FAMILIES); a usage list weighs its sites.
function usageResultWeight(value, mode) {
    const kind = syntaxWeightKind(mode);
    if (kind === 'rows') return 128 + value.length * 128;
    return kind === 'json' ? 128 + 2 * Buffer.byteLength(JSON.stringify(value)) : 64 + value.length * 40;
}

/** Read an immutable, source-local analysis result from the shared LRU. */
function getUsageResult(index, filePath, name, mode = '') {
    const key = usageResultKey(index, filePath, name, mode);
    const cached = index._usageResultCache?.get(key);
    if (!cached) return undefined;
    index._usageResultCache.delete(key);
    index._usageResultCache.set(key, cached);
    return cached.value;
}

/** Store file-local facts only; project-dependent resolutions do not belong here. */
function storeUsageResult(index, filePath, name, mode, value) {
    if (!index._usageResultCache || !Array.isArray(value)) return;
    const key = usageResultKey(index, filePath, name, mode);
    const prior = index._usageResultCache.get(key);
    if (prior) index._usageResultCacheWeight -= prior.weight;
    const weight = usageResultWeight(value, mode);
    index._usageResultCache.delete(key);
    index._usageResultCache.set(key, { value, weight });
    index._usageResultCacheWeight += weight;
    index.usageCacheDirty = true;
    while (index._usageResultCache.size > 4096 || index._usageResultCacheWeight > 16 * 1024 * 1024) {
        const oldest = index._usageResultCache.entries().next().value;
        if (!oldest) break;
        index._usageResultCache.delete(oldest[0]);
        index._usageResultCacheWeight -= oldest[1].weight;
    }
}

/**
 * Persist the small hot-name usage cache independently of index/call shards.
 * This keeps one-shot CLI repeats fast without rewriting the whole project
 * cache after every read-only account query.
 */
function saveUsageCache(index, cachePath) {
    if (!index.usageCacheDirty) return null;
    const cacheDir = cachePath
        ? path.dirname(cachePath)
        : getProjectCacheDir(index.root);
    fs.mkdirSync(cacheDir, { recursive: true });
    const entries = [];
    for (const [key, cached] of index._usageResultCache || []) {
        const parts = key.split('\0');
        if (parts.length < 3 || !Array.isArray(cached?.value)) continue;
        const [filePath, fileHash, name, mode = ''] = parts;
        const fileEntry = index.files.get(filePath);
        // Drop removed/changed-file generations rather than carrying dead LRU
        // weight across incremental builds.
        if (!fileEntry || fileEntry.hash !== fileHash) continue;
        entries.push([
            path.relative(index.root, filePath), fileHash, name, mode,
            cached.value,
        ]);
    }
    const usageFile = path.join(cacheDir, USAGE_CACHE_FILE);
    const tmpFile = usageFile + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify({
        version: CACHE_FORMAT_VERSION,
        ucnVersion: UCN_VERSION,
        entries,
    }));
    fs.renameSync(tmpFile, usageFile);
    index.usageCacheDirty = false;
    return usageFile;
}

function loadUsageCache(index, cacheFile) {
    const usageFile = path.join(path.dirname(cacheFile), USAGE_CACHE_FILE);
    if (!fs.existsSync(usageFile)) return false;
    try {
        const payload = JSON.parse(fs.readFileSync(usageFile, 'utf-8'));
        if (payload.version !== CACHE_FORMAT_VERSION ||
            payload.ucnVersion !== UCN_VERSION ||
            !Array.isArray(payload.entries)) return false;
        const restored = new Map();
        let weightTotal = 0;
        for (const entry of payload.entries) {
            if (!Array.isArray(entry) || entry.length < 5) continue;
            const [relativePath, fileHash, name, mode, value] = entry;
            if (typeof relativePath !== 'string' ||
                typeof fileHash !== 'string' ||
                typeof name !== 'string' || typeof mode !== 'string' ||
                !Array.isArray(value)) continue;
            const filePath = path.resolve(index.root, relativePath);
            const fileEntry = index.files.get(filePath);
            if (!fileEntry || fileEntry.hash !== fileHash) continue;
            const suffix = mode ? `\0${mode}` : '';
            const key = `${filePath}\0${fileHash}\0${name}${suffix}`;
            const weight = usageResultWeight(value, mode);
            restored.set(key, { value, weight });
            weightTotal += weight;
            while (restored.size > 4096 || weightTotal > 16 * 1024 * 1024) {
                const oldest = restored.entries().next().value;
                if (!oldest) break;
                restored.delete(oldest[0]);
                weightTotal -= oldest[1].weight;
            }
        }
        index._usageResultCache = restored;
        index._usageResultCacheWeight = weightTotal;
        index.usageCacheDirty = false;
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * Save index to cache file
 * @param {object} index - ProjectIndex instance
 * @param {string} [cachePath] - Optional custom cache path
 * @returns {string} - Path to cache file
 */
function saveCache(index, cachePath = null) {
    const cacheDir = cachePath
        ? path.dirname(cachePath)
        : getProjectCacheDir(index.root);

    if (!fs.existsSync(cacheDir)) {
        fs.mkdirSync(cacheDir, { recursive: true });
    }

    const cacheFile = cachePath || path.join(cacheDir, 'index.json');

    // HOT rankings stored for the generation in memory describe the state
    // this save writes: read them before the generation is replaced, and
    // store them again under the new one below.
    const hotSummary = require('./hot-summary');
    hotSummary.ensure(index);

    // A partially loaded (per-file) calls cache must be complete before it
    // is rewritten: the shard directory is replaced wholesale below.
    if (index._callsCachePrepared && !index._callsCacheLoaded) {
        ensureCallsCacheLoaded(index);
    }

    // Prepare callsCache for serialization (exclude content, use relative paths)
    const callsCacheData = [];
    for (const [filePath, entry] of index.callsCache) {
        callsCacheData.push([path.relative(index.root, filePath), entry]);
    }

    // Hash config to detect when graph rebuild is needed on load
    const configHash = crypto.createHash('md5')
        .update(JSON.stringify(index.config || {})).digest('hex');
    // The rules the index was discovered with (fix #382: re-asking git at
    // save time cost a second listing and could describe newer rules).
    const discoveryHash = index._discoveryHash || index._loadedDiscoveryHash ||
        discoveryRulesHash(index.root);

    // Strip redundant fields from symbols and file entries to reduce cache size.
    // v6: All paths stored as relative paths (saves ~60% on large codebases).
    // symbol.file = path.join(root, symbol.relativePath) — reconstructable
    // Default symbol.bindingId = relativePath:type:startLine — reconstructable.
    // Preserve non-default IDs: synthetic declarations can share a source line
    // and need their explicit identity to survive a cache round-trip.
    // fileEntry.path = Map key — redundant
    // fileEntry.relativePath = now the Map key — redundant
    const root = index.root;
    const strippedSymbols = [];
    for (const [name, defs] of index.symbols) {
        const stripped = defs.map(s => {
            const defaultBindingId = s.relativePath && s.type && s.startLine
                ? `${s.relativePath}:${s.type}:${s.startLine}`
                : null;
            // `file` and a default `bindingId` are rebuilt on load; their 0
            // placeholders keep the key order of the built symbol (fix #433).
            const out = {};
            for (const key in s) {
                if (key === 'file') out.file = 0;
                else if (key === 'bindingId') out.bindingId = s.bindingId && s.bindingId !== defaultBindingId ? s.bindingId : 0;
                else out[key] = s[key];
            }
            return out;
        });
        strippedSymbols.push([name, stripped]);
    }
    // Files: use relativePath as key, strip path, relativePath, symbols, and bindings from entries.
    // symbols/bindings are already stored in the top-level symbols map — no need to duplicate.
    const strippedFiles = [];
    for (const [, entry] of index.files) {
        const { path: _p, relativePath: rp, symbols: _s, bindings: _b, ...rest } = entry;
        strippedFiles.push([rp, rest]);
    }

    // Convert graph paths from absolute to relative (Sets serialized as arrays)
    const relGraph = (graph) => {
        const result = [];
        for (const [absKey, absValues] of graph) {
            const relKey = path.relative(root, absKey);
            const relValues = [...absValues].map(v => path.relative(root, v));
            result.push([relKey, relValues]);
        }
        return result;
    };

    // calleeIndex is NOT persisted in index.json — it's rebuilt lazily from callsCache
    // on first findCallers/buildCalleeIndex call. Removing it saves ~22MB (14%) on large projects.

    // PERF-1: persist _reachableSymbols if computed. Set keys are
    // "absolutePath:line"; we strip the root prefix on save and re-attach on
    // load so paths stay portable. Sorted for stable output ordering.
    //
    // Also save a fingerprint so we can detect index drift on load: if the
    // saved fingerprint matches the loaded index state, the cached set is
    // still valid. If the index was rebuilt after load (stale cache → build),
    // the fingerprint won't match and computeReachability will recompute.
    let reachableSymbolsRel = undefined;
    let reachableFingerprint = undefined;
    if (index._reachableSymbols && index._reachableSymbols.size > 0) {
        const rels = [];
        for (const k of index._reachableSymbols) {
            const colon = k.lastIndexOf(':');
            if (colon < 0) continue;
            const absFile = k.slice(0, colon);
            const lineStr = k.slice(colon + 1);
            const relFile = path.relative(root, absFile);
            rels.push(`${relFile}:${lineStr}`);
        }
        rels.sort();  // stable ordering — output contract
        reachableSymbolsRel = rels;
        reachableFingerprint = _computeReachabilityFingerprint(index);
    }

    const cacheData = {
        // v10: persist _reachableSymbols set (computed by entrypoints.computeReachability)
        // v11: fix #202 — calls carry receiverRoot/receiverField/receiverRootType,
        //      Java classes emit field members with fieldType (stale shapes would
        //      silently disable declared-field receiver typing)
        // v12: fix #203 — callback references carry localShadow (lexical-scope
        //      shadowing computed parser-side)
        // v13: fix #205 — Python/Go/Rust/Java calls carry argCount (+argSpread
        //      where the language has call-site spread); Java calls carry
        //      argKinds for overload discipline (stale shapes would silently
        //      disable arity pruning)
        version: CACHE_FORMAT_VERSION,
        callsGeneration: crypto.randomBytes(16).toString('hex'),
        ucnVersion: UCN_VERSION,  // Invalidate cache when UCN is updated
        configHash,
        discoveryHash,
        root,
        // PERF-2: refresh buildTime on each save so partial rebuilds report
        // accurate stats. Falls back to original on first save.
        buildTime: index.buildTime,
        timestamp: Date.now(),
        files: strippedFiles,
        symbols: strippedSymbols,
        importGraph: relGraph(index.importGraph),
        exportGraph: relGraph(index.exportGraph),
        // extendsGraph/extendedByGraph are NOT persisted (fix #342): their
        // entries carry absolute file paths in the build-time spelling, and
        // the cache key is realpath-normalized — a root reached through a
        // symlink (/var → /private/var on macOS) loaded a graph whose files
        // matched nothing, so an overriding Go embed read as a non-overriding
        // subclass and confirmed two false callers. loadCache rebuilds both
        // from the rehydrated symbols (8ms on 1037 files).
        failedFiles: index.failedFiles
            ? Array.from(index.failedFiles).map(f => path.relative(root, f))
            : [],
        // A parse failure is retried when its file changes: keep what the
        // file looked like when it failed.
        failedFileStats: failedFileStats(index, root),
        unsupportedFiles: Array.isArray(index.unsupportedFiles)
            ? index.unsupportedFiles
            : [],
        resolutionInputs: index.resolutionInputs || [],
        ...(Array.isArray(index.cargoManifests) && {
            cargoManifests: index.cargoManifests,
            cargoManifestsSeen: index.cargoManifestsSeen || null,
        }),
        // In-repository JS packages (fix #397), so a cache-loaded query
        // never re-reads the manifests.
        // Names and directories only; a manifest is read again when an
        // import resolves through it.
        ...(index._jsWorkspacePackages !== undefined && {
            jsWorkspacePackages: index._jsWorkspacePackages
                ? [...index._jsWorkspacePackages].map(([name, pkg]) =>
                    [name, pkg.ambiguous ? null : path.relative(root, pkg.dir)])
                : null,
        }),
        includeBundled: index.includeBundled === true,
        discoveryIssues: Array.isArray(index.discoveryIssues)
            ? index.discoveryIssues
            : [],
        truncated: index.truncated || null,
        ...(reachableSymbolsRel !== undefined && {
            reachableSymbols: reachableSymbolsRel,
            reachableFingerprint,
        }),
        // C/C++ macro-expansion records (fix #362), revalidated per file on use.
        ...(() => {
            const { persistableMacroExpansion } = require('./macro-expansion');
            const macroExpansion = persistableMacroExpansion(index);
            return macroExpansion ? { macroExpansion } : {};
        })(),
        ...(index._computedDispatchBlindspots instanceof Map && {
            computedDispatchBlindspots: [...index._computedDispatchBlindspots]
                .map(([filePath, sites]) => [path.relative(root, filePath), sites]),
        }),
    };

    // PERF-3: atomic write — tmp file + rename so concurrent readers/writers
    // never see a torn JSON. The calls/ shard write below already does this.
    index._callsGenerationKey = cacheData.callsGeneration;
    const tmpFile = cacheFile + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(cacheData));
    fs.renameSync(tmpFile, cacheFile);
    index._cacheDir = path.dirname(cacheFile);

    // MED-1 (Round 5): clear the reachabilityDirty flag now that the set is
    // safely persisted. The cli/index.js cache-save guard checks this flag
    // along with needsCacheSave/callsCacheDirty.
    if (index.reachabilityDirty) {
        index.reachabilityDirty = false;
    }
    index.computedDispatchDirty = false;
    index.macroExpansionDirty = false;

    // Save callsCache sharded by directory for lazy loading.
    // Write to a temp directory first, then atomic swap to avoid data loss on crash.
    if (callsCacheData.length > 0) {
        const cacheDir = path.dirname(cacheFile);
        const callsDir = path.join(cacheDir, 'calls');
        const callsTmpDir = path.join(cacheDir, 'calls.tmp');

        // Clean up any leftover temp dir from a previous crashed save
        if (fs.existsSync(callsTmpDir)) {
            fs.rmSync(callsTmpDir, { recursive: true, force: true });
        }
        fs.mkdirSync(callsTmpDir, { recursive: true });

        // Group by directory
        const shards = new Map();
        for (const [relPath, entry] of callsCacheData) {
            const dir = path.dirname(relPath) || '.';
            if (!shards.has(dir)) shards.set(dir, []);
            shards.get(dir).push([relPath, entry]);
        }

        // Write all shards to temp directory. A large directory is split
        // into buckets by file path (fix #372), so a per-file consumer loads
        // roughly that file's records instead of its whole directory.
        const shardManifest = [];
        for (const [dir, entries] of shards) {
            const hash = crypto.createHash('md5').update(dir).digest('hex').slice(0, 10);
            const serialized = entries.map(([relPath, entry]) => serializeCallsEntry(relPath, entry));
            const bytes = serialized.reduce((total, text) => total + text.length + 1, 0);
            const buckets = Math.max(1, Math.min(entries.length, Math.ceil(bytes / CALLS_SHARD_TARGET_BYTES)));
            if (buckets === 1) {
                fs.writeFileSync(path.join(callsTmpDir, `${hash}.json`), `[${serialized.join(',')}]`);
                shardManifest.push([dir, hash, entries.length]);
                continue;
            }
            const parts = Array.from({ length: buckets }, () => []);
            entries.forEach(([relPath], i) => parts[callsShardBucket(relPath, buckets)].push(serialized[i]));
            parts.forEach((part, k) => {
                fs.writeFileSync(path.join(callsTmpDir, `${hash}.${k}.json`), `[${part.join(',')}]`);
            });
            shardManifest.push([dir, hash, entries.length, buckets]);
        }

        // Write manifest to temp directory
        fs.writeFileSync(path.join(callsTmpDir, 'manifest.json'), JSON.stringify(shardManifest));

        // Atomic swap: remove old, rename temp to final
        if (fs.existsSync(callsDir)) {
            fs.rmSync(callsDir, { recursive: true, force: true });
        }
        fs.renameSync(callsTmpDir, callsDir);
        require('./call-name-cache').save(index, callsDir);

        // Clean up legacy monolithic file
        const legacyFile = path.join(cacheDir, 'calls-cache.json');
        if (fs.existsSync(legacyFile)) {
            fs.rmSync(legacyFile, { force: true });
        }
    }

    // A failed save must not authorize a summary for a state that was never
    // completely written. In particular, direct indexFile mutations cannot
    // publish against the old calls generation while only in memory.
    hotSummary.adoptSavedGeneration(index);
    try { hotSummary.save(index, cacheFile); } catch (_) { /* the ranking is computed again */ }
    if (!cachePath) pruneUserCache();
    return cacheFile;
}

/**
 * Load index from cache file
 * @param {object} index - ProjectIndex instance
 * @param {string} [cachePath] - Optional custom cache path
 * @returns {boolean} - True if loaded successfully
 */
function loadCache(index, cachePath = null) {
    const cacheFile = cachePath || getProjectCachePath(index.root);

    if (!fs.existsSync(cacheFile)) {
        return false;
    }

    try {
        const cacheData = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));

        // Check version compatibility
        // v7: symbols/bindings stripped from file entries (dedup)
        // v9: addSymbol propagates isAsync/isGenerator/paramTypes (force rebuild for old)
        // v10: persists _reachableSymbols set
        if (cacheData.version !== CACHE_FORMAT_VERSION) {
            return false;
        }

        // Invalidate cache when UCN version changes (logic may have changed)
        if (cacheData.ucnVersion !== UCN_VERSION) {
            return false;
        }

        // Validate cache structure has required fields
        if (!Array.isArray(cacheData.files) ||
            !Array.isArray(cacheData.symbols) ||
            !Array.isArray(cacheData.importGraph) ||
            !Array.isArray(cacheData.exportGraph)) {
            return false;
        }

        // Rehydrate against the CURRENT root, never cacheData.root — the
        // cache stores relative paths precisely so a moved/copied project
        // keeps its cache. Using the recorded root re-attached every path to
        // the ORIGINAL directory: the staleness check then forced a rebuild
        // of files/symbols, but _reachableSymbols survived with old-root
        // keys (the fingerprint is path-blind), poisoning reachability notes
        // and --unreachable-only permanently (fix #249, G9-parity P1 —
        // repro: cp -r projA projB). The calls-shard loader already used
        // index.root.
        const root = index.root;
        // Fast path conversion: string concat is ~70x faster than path.join for
        // cache-stored relative paths (no '..' segments). On Windows, path.relative
        // produces backslash paths, so rootPrefix uses the native separator.
        const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
        const toAbs = path.sep === '/'
            ? (relPath) => rootPrefix + relPath
            : (relPath) => rootPrefix + relPath.replace(/\//g, path.sep);

        // Loading into a previously-used ProjectIndex replaces its indexed
        // contents, so no parsed tree or cross-file derived query answer from
        // the old state may survive. Usage results are content-hash keyed and
        // remain safe; these caches are graph/text-universe keyed instead.
        index._clearParsedTreeCache?.();
        index._groundSetCache = new Map();
        index._groundSetCacheLines = 0;
        index._sourceUniverse = null;
        index._nameBindingReachCache = new Map();
        index._returnTypeFlowCache = new Map();
        index._classIdentity = null;
        index._macroExpansion = null;
        index._macroSpellable = null; // fix #385: paste-spellability memo over the same symbols
        index._rustMacroState = null;
        index._cppScope = null;
        index._contractIndex = null;
        index._implicitConversionOwners = null;
        index._constructionAliases = null;
        index._typeDenotation = null;
        index._languageFeatureMemo = null; // fix #380 protocol-type feature memo

        // Reconstruct files Map: relative key → absolute key, restore path and relativePath
        // Initialize symbols/bindings arrays (will be populated from top-level symbols)
        index.files = new Map();
        for (const [relPath, entry] of cacheData.files) {
            const absPath = toAbs(relPath);
            entry.path = absPath;
            entry.relativePath = relPath;
            // JSON restores Object.prototype. Resolution dictionaries
            // use arbitrary source spellings as keys (fix #948).
            if (entry.moduleResolved) Object.setPrototypeOf(entry.moduleResolved, null);
            if (entry.includeFallback) Object.setPrototypeOf(entry.includeFallback, null);
            if (!entry.symbols) entry.symbols = [];
            if (!entry.bindings) entry.bindings = [];
            index.files.set(absPath, entry);
        }

        // Reconstruct symbols: restore file and bindingId from relativePath
        // Also rebuild fileEntry.symbols and fileEntry.bindings from top-level data
        index.symbols = new Map(cacheData.symbols);
        for (const [, defs] of index.symbols) {
            for (const s of defs) {
                if (!s.file && s.relativePath) s.file = toAbs(s.relativePath);
                if (!s.bindingId && s.relativePath && s.type && s.startLine) {
                    s.bindingId = `${s.relativePath}:${s.type}:${s.startLine}`;
                }
                // Rebuild fileEntry.symbols and bindings from top-level symbols
                const fileEntry = index.files.get(s.file);
                if (fileEntry) {
                    fileEntry.symbols.push(s);
                    if (!s.memberAssigned && !s.bodyScopedName && !s.exportedAlias &&
                        s.type !== 'impl') {
                        fileEntry.bindings.push({
                            id: s.bindingId,
                            name: s.name,
                            type: s.type,
                            startLine: s.startLine
                        });
                    }
                }
            }
        }

        // Canonical order (see ProjectIndex._canonicalizeOrder): the loop above
        // rebuilds fileEntry.symbols/bindings in NAME-MAP order, which differs
        // from build's parse order — canonicalize so a loaded index is
        // byte-equivalent to a freshly built one before anything derives from it.
        index._canonicalizeOrder();

        // Reconstruct graphs: relative paths → absolute paths (as Sets)
        // Uses string concat (toAbs) instead of path.join — 70x faster on 464K edges
        const absGraph = (data) => {
            const m = new Map();
            for (const [relKey, relValues] of data) {
                const absValues = new Set();
                for (const v of relValues) absValues.add(toAbs(v));
                m.set(toAbs(relKey), absValues);
            }
            return m;
        };
        index.importGraph = absGraph(cacheData.importGraph);
        index.exportGraph = absGraph(cacheData.exportGraph);
        index.buildTime = cacheData.buildTime;

        // Restore optional graphs if present
        // extendsGraph/extendedByGraph are derived below from the rehydrated
        // symbols (fix #342) — never read from the payload.

        index._callsGenerationKey = typeof cacheData.callsGeneration === 'string'
            ? cacheData.callsGeneration : null;
        index._callNameCache = null;
        index._callNameCacheReadGeneration = null;
        // HOT rankings stored beside this file are read when one is asked.
        index._cacheDir = path.dirname(cacheFile);
        require('./hot-summary').forget(index);

        // Prepare lazy calls cache loading — load manifest but defer shard parsing.
        // Shards are loaded on first getCachedCalls access via ensureCallsCacheLoaded().
        if (index.callsCache.size === 0) {
            _prepareCallsCache(index, cacheFile);
        }

        // Build directory→files index from loaded data
        if (typeof index._buildDirIndex === 'function') {
            index._buildDirIndex();
        }

        // Restore failedFiles if present (convert relative paths back to absolute)
        if (Array.isArray(cacheData.failedFiles)) {
            index.failedFiles = new Set(
                cacheData.failedFiles.map(f => path.isAbsolute(f) ? f : toAbs(f))
            );
        }
        index._failedFileStats = new Map(Object.entries(cacheData.failedFileStats || {})
            .map(([relative, stat]) => [toAbs(relative), { size: stat[0], mtimeMs: stat[1], stamp: stat[2] }]));
        index.unsupportedFiles = Array.isArray(cacheData.unsupportedFiles)
            ? cacheData.unsupportedFiles
            : [];
        index.resolutionInputs = cacheData.resolutionInputs || [];
        require('./imports').resetResolutionCaches();
        // Cargo manifest snapshot (fix #372): seeds the workspace crate
        // registry so queries never walk the tree for it.
        index.cargoManifests = Array.isArray(cacheData.cargoManifests)
            ? cacheData.cargoManifests
            : null;
        index.cargoManifestsSeen = cacheData.cargoManifestsSeen || null;
        if (index.cargoManifests) {
            require('./imports').seedWorkspaceManifests(index.root, index.cargoManifests);
        }
        if (cacheData.jsWorkspacePackages !== undefined) {
            index._jsWorkspacePackages = Array.isArray(cacheData.jsWorkspacePackages)
                ? new Map(cacheData.jsWorkspacePackages.map(([name, dir]) => [name, typeof dir === 'string'
                    ? { name, dir: path.join(index.root, dir), workspace: true, manifestPending: true }
                    : { ambiguous: true }]))
                : null;
        }
        index.includeBundled = cacheData.includeBundled === true;
        index.discoveryIssues = Array.isArray(cacheData.discoveryIssues)
            ? cacheData.discoveryIssues
            : [];
        index.truncated = cacheData.truncated || null;
        index._loadedConfigHash = cacheData.configHash || null;
        index._loadedDiscoveryHash = cacheData.discoveryHash || null;
        index._discoveryHash = null;
        index._discoveryOverrides = null;
        index._lastFreshAt = null;
        index._walkedDirectories = null;
        index._macroExpansionPersisted = cacheData.macroExpansion &&
            typeof cacheData.macroExpansion.signature === 'string'
            ? cacheData.macroExpansion : null;
        index.macroExpansionDirty = false;
        if (Array.isArray(cacheData.computedDispatchBlindspots)) {
            index._computedDispatchBlindspots = new Map(
                cacheData.computedDispatchBlindspots.map(([relPath, sites]) => [
                    path.isAbsolute(relPath) ? relPath : toAbs(relPath),
                    Array.isArray(sites) ? sites : [],
                ]),
            );
            index.computedDispatchDirty = false;
        }
        index._reflectionPatternIndex = null;

        // Restore calleeIndex if persisted (v7 caches only; v8+ rebuilds lazily)
        if (Array.isArray(cacheData.calleeIndex)) {
            index.calleeIndex = new Map();
            for (const [name, files] of cacheData.calleeIndex) {
                if (!Array.isArray(files)) continue;
                index.calleeIndex.set(name, new Set(
                    files.map(f => path.isAbsolute(f) ? f : toAbs(f))
                ));
            }
        }

        // PERF-1: restore _reachableSymbols if persisted (v10+).
        // Saved as relative-path keys; rehydrate to absolute keys here so the
        // in-memory set matches what computeReachability would produce fresh.
        // The fingerprint is checked by computeReachability before reuse — if
        // the index drifts (e.g. a rebuild after stale cache), the cached set
        // is dropped and recomputed.
        if (Array.isArray(cacheData.reachableSymbols)) {
            const reachable = new Set();
            for (const k of cacheData.reachableSymbols) {
                if (typeof k !== 'string') continue;
                const colon = k.lastIndexOf(':');
                if (colon < 0) continue;
                const relFile = k.slice(0, colon);
                const lineStr = k.slice(colon + 1);
                const absFile = path.isAbsolute(relFile) ? relFile : toAbs(relFile);
                reachable.add(`${absFile}:${lineStr}`);
            }
            index._reachableSymbols = reachable;
            if (cacheData.reachableFingerprint) {
                index._reachableFingerprint = cacheData.reachableFingerprint;
            }
        }

        // Only rebuild the import graph if config changed (e.g., aliases
        // modified); it is persisted with relative paths. The inheritance
        // graph is always derived from the rehydrated symbols (fix #342) so
        // its file paths agree with index.root whatever spelling built it.
        const currentConfigHash = crypto.createHash('md5')
            .update(JSON.stringify(index.config || {})).digest('hex');
        if (currentConfigHash !== cacheData.configHash) {
            index.buildImportGraph();
        }
        index.buildInheritanceGraph();

        loadUsageCache(index, cacheFile);

        return true;
    } catch (e) {
        return false;
    }
}

/**
 * Check if cache is stale (any files changed or new files added)
 * @param {object} index - ProjectIndex instance
 * @returns {boolean} - True if cache needs rebuilding
 */
function failedFileStats(index, root) {
    const stats = {};
    // Only what the build recorded at the failure: a stat taken now could
    // describe a file that was repaired since.
    for (const failedPath of index.failedFiles || []) {
        const known = index._failedFileStats && index._failedFileStats.get(failedPath);
        if (known) stats[path.relative(root, failedPath)] = [known.size, known.mtimeMs, known.stamp];
    }
    return stats;
}

function isCacheStale(index) {
    // Both an absent config and a parse failure use {} as the effective
    // config. Only the latter withdraws completeness, even on a warm cache.
    if (index.configChanged()) return true;
    if (require('./imports').changedResolutionInputs(index).length) return true;
    const configError = index.discoveryIssues?.find(issue => issue.reason === 'invalid-config')?.detail;
    if (configError !== index.configError) return true;
    const currentConfigHash = crypto.createHash('md5')
        .update(JSON.stringify(index.config || {})).digest('hex');
    if (index._loadedConfigHash && currentConfigHash !== index._loadedConfigHash) {
        return true;
    }
    // Parse gitignore rules once for both the discovery fingerprint and the
    // new-file walk below. On a fresh cache these used to run two identical
    // `git ls-files` subprocesses per one-shot CLI invocation, accounting for
    // roughly a third of warm-start staleness time on measured repositories.
    let gitignoreRules = null;
    // One git subprocess answers both questions discovery asks (fix #375).
    let listing;
    const gitListingOnce = () => (listing === undefined ? (listing = gitListing(index.root)) : listing);
    const discoveryHash = index._discoveryHash || index._loadedDiscoveryHash;
    if (discoveryHash) {
        gitignoreRules = parseGitignore(index.root, gitListingOnce());
        if (discoveryFingerprint(gitignoreRules, listing) !== discoveryHash) {
            return true;
        }
    }
    // Modified/deleted detection (stat sweep) runs UNCONDITIONALLY — agents
    // edit a file and re-query through MCP within seconds, and a stale answer
    // presented as fresh is the worst trust failure the tool can produce.
    // The 2s freshness window below shields only the expensive directory walk.

    // Fast path: check cached files for modifications/deletions first (stat-only).
    // This returns early without the expensive directory walk when any file changed.
    for (const [filePath, fileEntry] of index.files) {
        try {
            const stat = fs.statSync(filePath);

            // If size changed, file changed
            if (fileEntry.size !== undefined && stat.size !== fileEntry.size) {
                return true;
            }

            // Restoring an mtime alone does not establish freshness.
            if (fileEntry.stamp === fileStamp(stat)) {
                continue;
            }

            // Verify a changed stamp by content.
            const content = readProjectFile(index.root, filePath);
            const hash = crypto.createHash('md5').update(content).digest('hex');
            if (hash !== fileEntry.hash) {
                return true;
            }
        } catch (e) {
            return true; // File deleted or inaccessible
        }
    }

    // A file that failed to parse is a source file: when it changes, a
    // build must try it again (it is in no other sweep, so a repaired file
    // used to stay "failed" until something else forced a rebuild).
    if (index.failedFiles && index.failedFiles.size > 0) {
        for (const failedPath of index.failedFiles) {
            if (index.files.has(failedPath)) continue;
            let stat;
            try { stat = fs.statSync(failedPath); } catch (_) { return true; }
            // The build records what the file looked like when it failed
            // (ProjectIndex._noteFailedFile). Without that record nothing
            // shows the file is unchanged, so it is tried again: reading the
            // stat here instead would call a repaired file "unchanged".
            const known = index._failedFileStats && index._failedFileStats.get(failedPath);
            if (!known || known.stamp !== fileStamp(stat)) return true;
        }
    }

    // Text-only source (core/source-universe.js) is searched per name, never
    // indexed. An edit that leaves a file text-only changes no symbol: the
    // classification is refreshed and name scans are dropped, with no
    // rebuild. An edit that can change WHAT is indexed (a file gone, an
    // oversized file back under the limit) is a rebuild.
    const discovery = projectDiscoveryOptions(index.root, index.config || {},
        { ...index._discoveryOverrides, includeBundled: index.includeBundled === true });
    const refreshed = require('./source-universe').refreshTextOnly(index,
        { maxFileSize: discovery.maxFileSize ?? (8 * 1024 * 1024) });
    if (refreshed === 'reindex') return true;
    if (refreshed === 'refreshed') {
        index._groundSetCache = new Map();
        index._groundSetCacheLines = 0;
    }

    // Cargo manifests steer Rust import resolution (fix #372).
    if (index.cargoManifests &&
        !require('./imports').workspaceManifestsCurrent(index.root, index.cargoManifests)) {
        return true;
    }

    // Ultra-fast skip for the SLOW path only: last confirmed-fresh < 2s ago
    // (covers MCP burst calls). Uses _lastFreshAt (set at the end of a
    // successful full check), never the cache save timestamp.
    if (index._lastFreshAt && Date.now() - index._lastFreshAt < 2000 &&
        index._walkedDirectories?.every(([dir, time]) => time != null && directoryTime(dir) === time)) {
        return false;
    }

    // Slow path: glob the project to detect new files added since last build.
    // Only reached when all cached files are unchanged.
    const pattern = detectProjectPattern(index.root);
    const currentUnsupported = [];
    const currentIssues = [];
    const currentManifests = [];
    const walkedDirectories = [];
    // The same options the build used (shared with project.js): a walk that
    // reads the configuration differently sees a different file set.
    const globOpts = {
        ...discovery,
        // Capture every visited directory before listing it, including
        // empty ones. An addition invalidates the burst skip immediately.
        onDirectory: dir => walkedDirectories.push([dir, directoryTime(dir)]),
        onDiscoveryIssue: issue => {
            currentIssues.push(`${issue.reason}\0${path.relative(index.root, issue.path || index.root) || '.'}`);
        },
        onSkippedFile: (filePath) => {
            if (path.basename(filePath) === 'Cargo.toml') {
                currentManifests.push(path.relative(index.root, filePath));
            }
            const kind = classifyUnsupportedSourceFile(filePath);
            if (!kind) return;
            currentUnsupported.push({
                relativePath: path.relative(index.root, filePath),
                ...kind,
            });
        },
    };
    if (!gitignoreRules) gitignoreRules = parseGitignore(index.root, gitListingOnce());
    globOpts.gitignoreRules = gitignoreRules;
    globOpts.trackedPaths = gitTrackedPaths(index.root, gitListingOnce());
    const currentFiles = expandGlob(pattern, globOpts);
    // Every path the walk reports as not indexed, with its reason: a file
    // that became a bundle, crossed the size limit, entered or left an
    // excluded path changes what a claim ranges over. Issues the build
    // records about itself (an unusable config, a failed git listing) are
    // not the walk's to compare.
    const BUILD_ISSUES = new Set(['invalid-config', 'git-listing-failed']);
    const cachedIssues = [...new Set((index.discoveryIssues || [])
        .filter(issue => !BUILD_ISSUES.has(issue.reason))
        .map(issue => `${issue.reason}\0${issue.relativePath || '.'}`))].sort();
    const walkedIssues = [...new Set(currentIssues)].sort();
    if (cachedIssues.length !== walkedIssues.length ||
        cachedIssues.some((value, i) => value !== walkedIssues[i])) return true;
    const cachedPaths = new Set(index.files.keys());
    const currentPaths = new Set(currentFiles);

    // A cached file can still exist on disk while becoming excluded by a new
    // .gitignore/.ucn.json rule. Treat that set contraction as stale too;
    // otherwise ignored code remains queryable until an unrelated edit forces
    // a rebuild.
    for (const file of cachedPaths) {
        if (!currentPaths.has(file)) return true;
    }

    for (const file of currentFiles) {
        if (!cachedPaths.has(file) && !(index.failedFiles && index.failedFiles.has(file))) {
            return true; // New file found
        }
    }
    const cachedUnsupported = (index.unsupportedFiles || [])
        .map(f => `${f.relativePath}\0${f.language}`)
        .sort();
    const discoveredUnsupported = currentUnsupported
        .map(f => `${f.relativePath}\0${f.language}`)
        .sort();
    if (cachedUnsupported.length !== discoveredUnsupported.length ||
        cachedUnsupported.some((value, i) => value !== discoveredUnsupported[i])) {
        return true;
    }

    if (index.cargoManifests &&
        !require('./imports').workspaceManifestsCurrent(index.root, index.cargoManifests,
            currentManifests, index.cargoManifestsSeen)) {
        return true;
    }

    // Record when we last confirmed the cache is fresh (enables 2s skip on burst calls)
    index._walkedDirectories = walkedDirectories;
    index._lastFreshAt = Date.now();
    return false;
}

function directoryTime(dir) {
    try { return fileStamp(fs.statSync(dir)); } catch (_) { return null; }
}

/**
 * Prepare calls cache for lazy loading — reads manifest but defers shard parsing.
 * Called during loadCache() to set up the manifest without the ~1s shard parse cost.
 * Actual shards are loaded on first ensureCallsCacheLoaded() call.
 * @param {object} index - ProjectIndex instance
 */
function _prepareCallsCache(index, cacheFile) {
    if (index._callsCacheLoaded) return;
    // Shards live beside the selected index.json. A custom cachePath must be
    // a complete portable cache, not an index file that silently looks for
    // call shards under the default project cache. The latter caused cache-loaded
    // semantic queries to reparse source (or consume unrelated stale shards).
    const cacheDir = cacheFile
        ? path.dirname(cacheFile)
        : getProjectCacheDir(index.root);
    index._callsCacheDir = cacheDir;
    const manifestFile = path.join(cacheDir, 'calls', 'manifest.json');
    if (fs.existsSync(manifestFile)) {
        try {
            const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf-8'));
            index._callsManifest = new Map();
            for (const [dir, hash, count, buckets] of manifest) {
                index._callsManifest.set(dir, {
                    hash, count, buckets: buckets || 1,
                    loaded: false, loadedBuckets: buckets > 1 ? new Set() : null,
                });
            }
            index._callsCachePrepared = true;
            index._callNameCacheDir = path.join(cacheDir, 'calls');
            return;
        } catch (e) {
            // Corrupted manifest — fall through
        }
    }
    // Check legacy format
    const legacyFile = path.join(cacheDir, 'calls-cache.json');
    if (fs.existsSync(legacyFile)) {
        index._callsCacheLegacyFile = legacyFile;
        index._callsCachePrepared = true;
    }
}

/**
 * Load callsCache from separate file on demand.
 * Merges under existing entries (first writer wins) — anything already in
 * memory came from a fresh parse of current disk content, so persisted data
 * must never replace it (fix #227).
 * @param {object} index - ProjectIndex instance
 * @returns {boolean} - True if entries are available after the load
 */
function loadCallsCache(index) {
    if (index._callsCacheLoaded) return index.callsCache.size > 0;
    index._callsCacheLoaded = true;

    // If manifest was prepared lazily, load all shards now (a shard already
    // loaded for a single file is not parsed twice).
    if (index._callsManifest) {
        for (const [, shard] of index._callsManifest) {
            if (shard.loaded) continue;
            shard.loaded = true;
            if (shard.buckets > 1) {
                for (let k = 0; k < shard.buckets; k++) {
                    if (!shard.loadedBuckets.has(k)) _loadCallsShard(index, `${shard.hash}.${k}`);
                }
            } else {
                _loadCallsShard(index, shard.hash);
            }
        }
        return index.callsCache.size > 0;
    }

    // Legacy format: single calls-cache.json
    const callsCacheFile = index._callsCacheLegacyFile ||
        path.join(index._callsCacheDir || getProjectCacheDir(index.root), 'calls-cache.json');
    if (!fs.existsSync(callsCacheFile)) return index.callsCache.size > 0;

    try {
        const data = JSON.parse(fs.readFileSync(callsCacheFile, 'utf-8'));
        if (Array.isArray(data)) {
            for (const [relPath, entry] of data) {
                if (!relPath || !entry) continue;
                const absPath = path.isAbsolute(relPath) ? relPath : path.join(index.root, relPath);
                if (!index.callsCache.has(absPath)) {
                    index.callsCache.set(absPath, decodeCallsEntry(entry));
                }
            }
            return index.callsCache.size > 0;
        }
    } catch (e) {
        // Corrupted file — ignore
    }
    return index.callsCache.size > 0;
}

/**
 * Ensure calls cache is fully loaded (trigger lazy load if prepared but not loaded).
 * Call this before any operation that needs callsCache (findCallers, buildCalleeIndex, etc.)
 * @param {object} index - ProjectIndex instance
 */
function ensureCallsCacheLoaded(index) {
    if (index._callsCachePrepared && !index._callsCacheLoaded) {
        loadCallsCache(index);
    }
}

/**
 * Make one file's persisted call records available without loading every
 * shard (fix #365): a per-file consumer (audit-async's prefilter, single-file
 * queries) used to pay for parsing the whole sharded calls cache. Shards are
 * per directory, as saveCache writes them; whole-cache consumers still call
 * ensureCallsCacheLoaded, which loads the remaining shards.
 * @param {object} index - ProjectIndex instance
 * @param {string} filePath - Absolute file path
 */
function ensureCallsShardForFile(index, filePath) {
    if (!index._callsCachePrepared || index._callsCacheLoaded) return;
    if (!index._callsManifest) {
        loadCallsCache(index);
        return;
    }
    const relPath = path.relative(index.root, filePath);
    const shard = index._callsManifest.get(path.dirname(relPath) || '.');
    if (!shard || shard.loaded) return;
    if (shard.buckets > 1) {
        const bucket = callsShardBucket(relPath, shard.buckets);
        if (shard.loadedBuckets.has(bucket)) return;
        shard.loadedBuckets.add(bucket);
        if (shard.loadedBuckets.size === shard.buckets) shard.loaded = true;
        _loadCallsShard(index, `${shard.hash}.${bucket}`);
        return;
    }
    shard.loaded = true;
    _loadCallsShard(index, shard.hash);
}

// Calls shards are split into buckets of about this many serialized bytes
// (fix #372); small directories keep one shard.
const CALLS_SHARD_TARGET_BYTES = 64 * 1024;

/** Stable bucket of a project-relative path among `buckets` (FNV-1a). */
function callsShardBucket(relPath, buckets) {
    const key = String(relPath).split(path.sep).join('/');
    let h = 0x811c9dc5;
    for (let i = 0; i < key.length; i++) {
        h ^= key.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h % buckets;
}

/**
 * Record fields whose objects repeat within a file (the records of one
 * function share their `enclosingFunction`, those of one macro invocation
 * their `macroExpansion`, those of one typed local its receiver evidence),
 * persisted once per file in a table and referenced by position (fix #375:
 * they were a third of a large project's calls cache).
 */
const CALL_OBJECT_TABLES = [
    ['enclosingFunction', 'fx'],
    ['macroExpansion', 'mx'],
    ['receiverTypeEvidence', 'rx'],
    ['destructured', 'dx'],
];

/**
 * JSON text of `[relPath, entry]` for a calls shard, the repeated record
 * objects tabled (CALL_OBJECT_TABLES). The records are swapped in place
 * while serializing and restored.
 */
function serializeCallsEntry(relPath, entry) {
    const calls = entry.calls;
    const out = {
        mtime: entry.mtime, stamp: entry.stamp,
        hash: entry.hash,
        calls,
        // content is not persisted - will be read on demand
    };
    if (!Array.isArray(calls)) return JSON.stringify([relPath, out]);
    const tables = CALL_OBJECT_TABLES.map(() => new SlotTable());
    const swapped = [];
    try {
        for (const call of calls) {
            for (let t = 0; t < CALL_OBJECT_TABLES.length; t++) {
                const field = CALL_OBJECT_TABLES[t][0];
                const value = call[field];
                if (value === null || typeof value !== 'object') continue;
                swapped.push(call, field, value);
                call[field] = tables[t].slot(value);
            }
        }
        CALL_OBJECT_TABLES.forEach(([, key], t) => {
            if (tables[t].values.length > 0) out[key] = tables[t].values;
        });
        return JSON.stringify([relPath, out]);
    } finally {
        for (let i = 0; i < swapped.length; i += 3) swapped[i][swapped[i + 1]] = swapped[i + 2];
    }
}

/**
 * Distinct JSON values in first-seen order. Equal values (same keys in the
 * same order, same values) share a slot. Candidates are bucketed by name and
 * lines; a crowded bucket (minified code puts every function on one line)
 * switches to serialized keys. Consecutive records usually repeat the
 * previous value, which is checked first.
 */
class SlotTable {
    constructor() {
        this.values = [];
        this.buckets = new Map();
        this.last = undefined;
        this.lastKey = -1;
    }

    slot(value) {
        if (this.last !== undefined && (value === this.last || sameJsonValue(this.last, value))) {
            this.last = value;
            return this.lastKey;
        }
        const key = this._find(value);
        this.last = value;
        this.lastKey = key;
        return key;
    }

    _find(value) {
        const values = this.values;
        const probe = `${value.name ?? value.macro}\0${value.startLine ?? value.line}\0${value.endLine}`;
        let bucket = this.buckets.get(probe);
        if (!bucket) this.buckets.set(probe, bucket = { keys: [], byText: null });
        if (bucket.byText) {
            const text = JSON.stringify(value);
            let key = bucket.byText.get(text);
            if (key === undefined) {
                key = values.length;
                values.push(value);
                bucket.byText.set(text, key);
            }
            return key;
        }
        for (const key of bucket.keys) {
            if (sameJsonValue(values[key], value)) return key;
        }
        const key = values.length;
        values.push(value);
        bucket.keys.push(key);
        if (bucket.keys.length >= 32) {
            bucket.byText = new Map(bucket.keys.map(k => [JSON.stringify(values[k]), k]));
        }
        return key;
    }
}

/** Whether two JSON values serialize identically (key order included). */
function sameJsonValue(a, b) {
    if (a === b) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
    if (Array.isArray(a)) {
        if (!Array.isArray(b) || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
            if (!sameJsonValue(a[i], b[i])) return false;
        }
        return true;
    }
    if (Array.isArray(b)) return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i++) {
        const key = keysA[i];
        if (key !== keysB[i] || !sameJsonValue(a[key], b[key])) return false;
    }
    return true;
}

/** In-memory form of a persisted calls-cache entry (see serializeCallsEntry). */
function decodeCallsEntry(entry) {
    let tabled = null;
    for (const [field, key] of CALL_OBJECT_TABLES) {
        if (!entry[key]) continue;
        (tabled ||= []).push(field, entry[key]);
        delete entry[key];
    }
    if (!tabled) return entry;
    for (const call of entry.calls || []) {
        for (let i = 0; i < tabled.length; i += 2) {
            const at = call[tabled[i]];
            if (typeof at === 'number') call[tabled[i]] = tabled[i + 1][at];
        }
    }
    return entry;
}

/**
 * Load a single calls shard by hash.
 * @param {object} index - ProjectIndex instance
 * @param {string} hash - Shard hash from manifest
 */
function _loadCallsShard(index, hash) {
    const shardFile = path.join(
        index._callsCacheDir || getProjectCacheDir(index.root),
        'calls', `${hash}.json`);
    try {
        const data = JSON.parse(fs.readFileSync(shardFile, 'utf-8'));
        if (!Array.isArray(data)) return;
        const rootPrefix = index.root.endsWith(path.sep) ? index.root : index.root + path.sep;
        const toAbsShard = path.sep === '/'
            ? (rp) => rootPrefix + rp
            : (rp) => rootPrefix + rp.replace(/\//g, path.sep);
        for (const [relPath, entry] of data) {
            if (!relPath || !entry) continue;
            const absPath = path.isAbsolute(relPath) ? relPath : toAbsShard(relPath);
            // First writer wins: an entry already in memory came from a fresh
            // parse of current disk content (or an earlier load) — never
            // clobber it with persisted shard data (fix #227).
            if (!index.callsCache.has(absPath)) {
                index.callsCache.set(absPath, decodeCallsEntry(entry));
            }
        }
    } catch (e) {
        // Corrupted shard — skip
    }
}

/**
 * Compute a cheap fingerprint of the index used to detect drift since the
 * last reachability computation. Two states with the same fingerprint are
 * indistinguishable for reachability purposes (file count + symbol count are
 * monotonic with structural changes; an extra `entries[0]` byte detects most
 * incremental rebuilds even when counts happen to match).
 *
 * Used by entrypoints.computeReachability to decide whether the persisted
 * `_reachableSymbols` set is still valid.
 *
 * @param {object} index - ProjectIndex instance
 * @returns {string} compact fingerprint
 */
function _computeReachabilityFingerprint(index) {
    const fileCount = index.files ? index.files.size : 0;
    const symbolCount = index.symbols ? index.symbols.size : 0;
    // Sample a tiny prefix of the symbol map for a cheap structural check.
    // Map iteration order is insertion order, which is stable across an
    // unmodified load (built from cacheData.symbols in the same order).
    let sample = '';
    if (index.symbols && index.symbols.size > 0) {
        let count = 0;
        for (const [name, defs] of index.symbols) {
            sample += name + ':' + (Array.isArray(defs) ? defs.length : 0) + '|';
            if (++count >= 8) break;
        }
    }
    return `${fileCount}:${symbolCount}:${sample}`;
}

const BUILD_LOCK_FILE = 'build.lock';
const BUILD_LOCK_STALE_MS = 15 * 60 * 1000;
const BUILD_LOCK_WAIT_MS = 15 * 60 * 1000;
const BUILD_LOCK_POLL_MS = 150;

function _sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function _pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function _readLock(lockPath) {
    try { return JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (_) { return null; }
}

function _lockIsStale(lockPath) {
    const info = _readLock(lockPath);
    if (!info) {
        // Unreadable or half-written: judge by mtime alone
        try { return Date.now() - fs.statSync(lockPath).mtimeMs > BUILD_LOCK_STALE_MS; } catch (_) { return true; }
    }
    if (info.pid && !_pidAlive(info.pid)) return true;
    return Date.now() - (info.startedAt || 0) > BUILD_LOCK_STALE_MS;
}

/**
 * Cross-process build lock (fix #354): N concurrent cold-cache invocations
 * used to rebuild the whole index N times at once (6 processes on a 474k-line
 * repo: 9s each alone, 363s each together — the stampede fires after every
 * version bump, because the bump invalidates every cache). One process takes
 * the lock and builds; the others wait, then load the cache it saved. A lock
 * whose holder is dead, or older than 15 minutes, is broken. Waiters give up
 * after 15 minutes and build themselves (a wedged holder must never make the
 * tool hang forever).
 *
 * @returns {{ built: boolean, waited: boolean }}
 */
function buildWithLock(index, buildOpts = {}, options = {}) {
    const cacheDir = getProjectCacheDir(index.root);
    const lockPath = path.join(cacheDir, BUILD_LOCK_FILE);
    fs.mkdirSync(cacheDir, { recursive: true });
    const deadline = Date.now() + BUILD_LOCK_WAIT_MS;
    let announced = false;
    for (;;) {
        let fd = null;
        try {
            fd = fs.openSync(lockPath, 'wx');
        } catch (e) {
            if (e.code !== 'EEXIST') throw e;
        }
        if (fd !== null) {
            try {
                fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
                fs.closeSync(fd);
                index.build(null, buildOpts);
                if (options.save !== false) {
                    try { saveCache(index); } catch (_) { /* best-effort */ }
                }
                return { built: true, waited: announced };
            } finally {
                try { fs.unlinkSync(lockPath); } catch (_) { /* already gone */ }
            }
        }
        if (_lockIsStale(lockPath)) {
            try { fs.unlinkSync(lockPath); } catch (_) { /* raced */ }
            continue;
        }
        if (Date.now() > deadline) {
            index.build(null, buildOpts);
            if (options.save !== false) {
                try { saveCache(index); } catch (_) { /* best-effort */ }
            }
            return { built: true, waited: true };
        }
        if (!announced) {
            announced = true;
            if (typeof options.onWait === 'function') options.onWait(_readLock(lockPath));
        }
        _sleepSync(BUILD_LOCK_POLL_MS);
        if (!fs.existsSync(lockPath)) {
            // The holder finished: its cache is the answer unless it is
            // already stale again (or it never saved one)
            if (options.reload !== false && loadCache(index) && !isCacheStale(index)) {
                return { built: false, waited: true };
            }
            // fall through: take the lock ourselves
        }
    }
}

module.exports = {
    buildWithLock,
    saveCache, saveUsageCache, loadCache, loadCallsCache, isCacheStale, ensureCallsCacheLoaded,
    getUsageResult, storeUsageResult,
    ensureCallsShardForFile,
    getUserCacheRoot, getProjectCacheDir, getProjectCachePath,
    getLegacyProjectCacheDir, clearProjectCache,
    clearAllCaches, pruneUserCache,
    _computeReachabilityFingerprint, CACHE_FORMAT_VERSION, discoveryFingerprint,
};
