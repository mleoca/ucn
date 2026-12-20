/**
 * core/deadcode.js - Dead code detection (unused functions/classes)
 *
 * Extracted from project.js. All functions take an `index` (ProjectIndex)
 * as the first argument instead of using `this`.
 */

const { isGoExportedName } = require('../languages/utils');
const { detectLanguage, getParser, getLanguageAdapter, safeParse, langTraits } = require('../languages');
const fs = require('fs');
const path = require('path');
const { dirname: pathDirname } = path;
const { isTestFile } = require('./discovery');
const { isFrameworkEntrypoint } = require('./entrypoints');
const { splitParentList } = require('./graph-build');
const { isOverrideMarked, codeUnitCompare, lineInRanges, maskBlockComments, escapeRegExp } = require('./shared');
const { projectComputedDispatch, projectReflectionSites } = require('./ast-analysis');
const { reflectionPatternReferences, reflectionLiteralNames } = require('./reflection');
const { protocolMemberOf, protocolTypeOf, typedLiteralContract, rustProjectTraits,
    hierarchySlotClosure, goContractClosure, structuralContractsRequiring,
    requirementIn, resetContractIndex } = require('./contract-membership');
const { projectKind, downstreamExposureBlocks } = require('./deletion');
const { pythonIdentity, registrationUnknown, pythonSourceName, pythonNormalizedNames,
    pythonProjectIdentityAffected } = require('./python-binding-identity');
const { runtimeEntrypoints, runtimeTargetReaches } = require('./runtime-entrypoints');
const { stringRegionLookup } = require('./string-regions');
const { indexedContent } = require('./source-memo');
const { pythonApiScope } = require('./graph');

const _CLASS_KINDS = ['class', 'struct', 'interface', 'trait', 'record'];

// Class-like kinds the audit claims directly (fix #253a — unused classes were
// never reported: the audit surface had no class kinds). 'impl' stays out (an
// impl block belongs to its struct — the struct claim covers it); 'type'
// aliases and macros stay out (deferred — each is its own claim family).
const CLASS_AUDIT_KINDS = ['class', 'struct', 'interface', 'trait', 'record', 'enum', 'namespace'];

// These Python decorators change descriptor/call syntax, but do not register
// the callable with an external runtime. They therefore remain eligible for a
// name/usage-based dead-code proof. Every other unknown decorator/annotation
// stays conservative: it may be the only evidence of framework registration.
function _decoratorName(value) {
    const raw = typeof value === 'string'
        ? value
        : value?.name || value?.decorator || value?.annotation || value?.attribute;
    if (!raw) return null;
    return String(raw).trim().replace(/^@/, '').split('(')[0].trim();
}

const PYTHON_DECLARATIONS = new WeakMap();

function pythonDeclaration(index, symbol) {
    try {
        const operation = index._opTreeCache;
        let byFile = operation && PYTHON_DECLARATIONS.get(operation);
        if (!byFile) {
            byFile = new Map();
            if (operation) PYTHON_DECLARATIONS.set(operation, byFile);
        }
        let byName = byFile.get(symbol.file);
        if (!byName) {
            byName = new Map();
            const tree = index._getParsedTree(symbol.file, index._readFile(symbol.file), 'python');
            for (const node of tree.rootNode.descendantsOfType(['function_definition', 'class_definition'])) {
                const name = node.childForFieldName('name')?.text;
                if (!byName.has(name)) byName.set(name, []);
                byName.get(name).push(node);
            }
            byFile.set(symbol.file, byName);
        }
        return (byName.get(symbol.name) || []).find(node =>
            node.startPosition.row + 1 >= symbol.startLine && node.endPosition.row + 1 <= symbol.endLine);
    } catch { return null; }
}

function hasUnknownRegistrationDecorator(symbol, index) {
    const values = [
        symbol.decorators,
        symbol.decoratorsWithArgs,
        symbol.annotationsWithArgs,
        symbol.attributesWithArgs,
    ].flatMap(items => Array.isArray(items) ? items : []);

    if (values.length === 0) return false;
    if (index?.files.get(symbol.file)?.language === 'python') {
        if (typeof symbol.registrationUnknown === 'boolean') return symbol.registrationUnknown || pythonProjectIdentityAffected(index, 'builtins.*');
        const declaration = pythonDeclaration(index, symbol);
        return declaration ? registrationUnknown(declaration) || pythonProjectIdentityAffected(index, 'builtins.*') : true;
    }
    return values.some(value => {
        const qualified = _decoratorName(value);
        if (!qualified) return false;
        return true;
    });
}

/** Strip a base-type expression to its bare name: `Mapping[str, int]`→Mapping, `java.util.List<Foo>`→List, `a::b::C`→C. */
function _bareBaseName(raw) {
    return String(raw).replace(/[<[(].*$/s, '').split('.').pop().split('::').pop().trim();
}

// The universal object root (Python `object`, Java/JS `Object`) has a fixed,
// known method surface — Object/dunder methods, themselves entry points — so it
// never dispatches an arbitrary subclass method by name or override. It is NOT
// an external *dispatching* base: `class Foo(object)` must still report its
// genuinely-dead inherent methods, exactly like `class Foo`, instead of
// diverging on a purely cosmetic base declaration. (Java `Object` is the
// universalSupertype trait; `object` is the Python equivalent — a language
// convention, rule #9.)
const _UNIVERSAL_ROOTS = new Set(['object', 'Object']);

// Python typing bases with a fixed, known surface that never dispatch an
// arbitrary subclass method by name (fix #253b): `class DataService(Generic[T])`
// is exactly `class DataService` for dispatch purposes — Generic contributes
// __class_getitem__ machinery, nothing that calls subclass methods. Without
// this, the external-base shield hid every public method of every generic
// class. Python-gated: an external class literally named Generic in another
// language could genuinely dispatch. Protocol stays OUT — protocol classes
// are contract surface, and their members' "deadness" is a different claim.
const _PY_NON_DISPATCHING_BASES = new Set(['Generic']);

/** True when a base name resolves to NO in-project class/struct/interface/trait/record (an out-of-tree type). */
function _baseIsExternal(index, bare, lang, fromDef, raw) {
    if (!bare) return false;
    if (lang === 'python' && fromDef) {
        const declaration = pythonDeclaration(index, fromDef);
        let base = declaration?.childForFieldName('superclasses')?.namedChildren.find(node =>
            node.text === raw || (node.type === 'subscript' && node.childForFieldName('value')?.text === raw));
        while (base?.type === 'subscript') base = base.childForFieldName('value');
        const identity = pythonIdentity(base);
        if (identity === 'builtins.object' || identity === 'typing.Generic') return pythonProjectIdentityAffected(index, identity);
        // A source import can reuse a builtin's spelling without its semantics.
        if (identity && (_UNIVERSAL_ROOTS.has(bare) || _PY_NON_DISPATCHING_BASES.has(bare))) return true;
    } else if (_UNIVERSAL_ROOTS.has(bare) &&
        !(index.files.get(fromDef?.file)?.importBindings || []).some(binding => (binding.alias || binding.name) === bare) &&
        !(index.symbols.get(bare) || []).some(def => def.file === fromDef?.file)) return false;
    const defs = index.symbols.get(bare);
    return !(defs && defs.some(d => _CLASS_KINDS.includes(d.type) &&
        // `class EnvironBuilder(werkzeug.test.EnvironBuilder)` must not
        // resolve its qualified OUT-OF-TREE base back to itself merely
        // because both have the same bare name. A definition cannot be its
        // own base; only a distinct project definition is resolution evidence.
        !(fromDef && d.file === fromDef.file && d.startLine === fromDef.startLine &&
            d.endLine === fromDef.endLine && d.type === fromDef.type)));
}

// Bounded heritage-closure depth (fix #270) — matches the engine's other
// inheritance walks.
const _HERITAGE_WALK_DEPTH = 8;

/**
 * Does this CLASS DEF reach at least one base that is NOT in the project
 * index, walking `extends` chains transitively THROUGH resolved project types
 * (fix #270)? One level was not enough — fastify-measured: CustomLoggerImpl
 * implements CustomLogger (project) extends FastifyBaseLogger (project,
 * .d.ts) extends Pick<BaseLogger, ...'silent'> (pino — external). The member
 * surface the class must provide comes from the OUT-OF-TREE end of the chain,
 * invisible without tsc, so a zero-usage impl member (`silent`) is contract
 * surface — deleting it breaks the build. Same dispatch physics as one level;
 * only the verdict moved from "direct parent external" to "heritage closure
 * reaches external".
 *
 * `followImplements` additionally walks the def's OWN `implements` clause
 * (first hop only — the measured family; deeper implements hops are
 * classified-deferred). Method claims pass true only when the member sits
 * INSIDE the def's source range: TS/Java members live in the class body, so
 * the implements contract constrains them. Rust surfaces trait impls as
 * `implements` on the struct (rust.js), but inherent methods live in separate
 * `impl X` blocks OUTSIDE the struct's range — an unrelated `impl Display
 * for X` must never shield a genuinely-dead inherent method (the original
 * reason implements was not consulted here at all; trait-impl members
 * themselves carry traitImpl/@Override markers → Rule A). Class-kind claims
 * pass false: deleting the whole class removes its implements clause with it.
 */
function _heritageReachesExternalBase(index, classDef, lang, followImplements) {
    const seen = new Set();
    let frontier = [classDef];
    for (let depth = 0; depth < _HERITAGE_WALK_DEPTH && frontier.length; depth++) {
        const next = [];
        for (const def of frontier) {
            // Copy array-shaped extends — the implements push below must
            // never mutate the symbol's own heritage data in the index.
            const parents = def.extends
                ? (Array.isArray(def.extends) ? [...def.extends] : splitParentList(def.extends))
                : [];
            if (depth === 0 && followImplements && Array.isArray(def.implements)) {
                parents.push(...def.implements);
            }
            for (const raw of parents) {
                const bare = _bareBaseName(raw);
                if (!bare || seen.has(bare)) continue;
                seen.add(bare);
                if (_baseIsExternal(index, bare, lang, def, raw)) return true;
                for (const pd of index.symbols.get(bare) || []) {
                    if (_CLASS_KINDS.includes(pd.type)) next.push(pd);
                }
            }
        }
        frontier = next;
    }
    return false;
}

/**
 * Does the method's enclosing class reach at least one base that is NOT in
 * the project index through its heritage closure? An out-of-tree base is a
 * framework/library type UCN can't see; via inheritance it may dispatch into
 * a public method of the subclass polymorphically (Starlette →
 * build_middleware_stack), by name convention (Pydantic → bytes_schema), or
 * REQUIRE the member outright (fastify → CustomLoggerImpl.silent, via an
 * implements chain ending in pino). The class def is matched in the method's
 * own file; `implements` is walked only when the member sits inside the class
 * def's own range (see _heritageReachesExternalBase — the Rust guard).
 */
function _classHasExternalBase(index, symbol) {
    const lang = index.files.get(symbol.file)?.language;
    // The implements hop shields only contract-SATISFIABLE members: an
    // interface implementation must be public, so in explicit-visibility
    // languages a package-private/non-pub member provably cannot implement
    // any interface member (javac rejects it) — `implements Runnable` never
    // shields a package-private helper. Implicit-public languages satisfy
    // contracts with unmarked members; the caller's public-by-shape check
    // already screened those. Compiler physics, not a heuristic.
    const contractSatisfiable = langTraits(lang)?.implicitlyPublicMembers ||
        (symbol.modifiers || []).includes('public');
    const classDefs = (index.symbols.get(symbol.className) || []).filter(c =>
        c.file === symbol.file && _CLASS_KINDS.includes(c.type));
    return classDefs.some(cd => _heritageReachesExternalBase(index, cd, lang,
        contractSatisfiable &&
        symbol.startLine >= cd.startLine && symbol.startLine <= cd.endLine));
}

/**
 * A method that may be reached through an out-of-tree base class — the deadcode
 * analog of fix #210's external-contract methods. A zero in-project usage count
 * is NOT evidence of deadness here; claiming the symbol dead invites deleting a
 * live framework override (e.g. FastAPI.build_middleware_stack overriding
 * Starlette, or GenerateJsonSchema.bytes_schema name-dispatched by Pydantic —
 * the only caller lives in an unindexed dependency).
 *   (A) explicit override marker (@Override / `override` / typing.@override /
 *       Rust `impl Trait for X`) AND a single project-wide method owner of the
 *       name (no in-project supertype defines it → the contract is external —
 *       the #210 ownerCount===1 rule).
 *   (B) a public-by-shape method whose class reaches an unresolved base
 *       through its heritage closure (extends chains walked transitively,
 *       plus the class's own `implements` clause when the member sits in the
 *       class body — fix #270). Private/underscore members are never
 *       external-contract surface, so a genuinely-dead one stays claimable
 *       (the fix #211 shape predicate).
 * Data-driven, not language-keyed: classes without an `extends` clause (Go
 * embedding, Rust structs / inherent impls) never trip (B), and Rust trait
 * impls trip (A) via traitImpl — so new languages inherit correct behavior.
 */
function overridesOutOfTreeBase(index, symbol) {
    if (!symbol.className) return false; // standalone function can't override
    // A member that names its contract (Rust `impl Trait for X`, fix #422):
    // the trait's identity decides, not the number of same-name owners. Two
    // project types implementing one external trait (`FromIterator`) are
    // each reached through it (`.collect::<A>()`), the impls being owners
    // of nothing the project declares.
    if (symbol.traitName &&
        rustProjectTraits(index, symbol.traitName, symbol.file, symbol.startLine).length === 0) return true;
    if (isOverrideMarked(symbol)) {
        const owners = (index.symbols.get(symbol.name) || []).filter(s => s.className);
        if (owners.length <= 1) return true;
    }
    const mods = symbol.modifiers || [];
    // Language-private spellings (`#x`, Python `__x`) never override a base
    // member; a leading `_` is only a convention in languages that say so
    // (fix #397: Node stream `_transform` hooks).
    const privateName = langTraits(index.files.get(symbol.file)?.language)?.privateMemberName;
    const publicByShape = !mods.includes('private') && !symbol.name.startsWith('#') &&
        (typeof privateName === 'function' ? !privateName(symbol.name) : !symbol.name.startsWith('_'));
    if (publicByShape && _classHasExternalBase(index, symbol)) return true;
    return false;
}

/**
 * A member of an object literal declared with an out-of-project type
 * (`const traps: ProxyHandler<T> = { get() {} }`, fix #397): the type's
 * consumer (the runtime, a library) calls it by name, so a zero in-project
 * usage count is not evidence of deadness.
 */
function typedLiteralExternalMember(index, symbol) {
    if (!symbol.registryContainerType || symbol.className) return false;
    return !!typedLiteralContract(index, symbol)?.external;
}

/**
 * A member a subtype or a structural satisfier MUST supply. A parser fact
 * (`requiredMember`), read from the declaration's own syntax: an interface
 * or object-type signature that is not optional, an abstract member, a
 * trait method without a body, a Go interface method element, a Python
 * abstract or Protocol member, a C++ pure virtual. A default-bodied
 * interface or trait member is an implementation, not a requirement.
 */
function isRequiredDeclaration(member) {
    return member.requiredMember === true;
}

/**
 * Is this member held in place by a contract of the PROJECT? Invisible to a
 * name count, because a same-name declaration line is a declaration, never
 * a use. Returns the reason, or null:
 *
 *   'required-slot'        it is the implementation a type owes to an
 *                          interface, abstract class or trait it declares
 *                          (deleting it leaves the type incomplete); or,
 *                          where interfaces are satisfied implicitly by
 *                          method set, the method that makes a type satisfy
 *                          a project interface; or a descendant declares
 *                          that it overrides it (deleting it leaves an
 *                          override of nothing);
 *   'structural-contract'  its type has every member a project interface,
 *                          object type or protocol requires, so the type
 *                          can be used as that contract without naming it.
 *
 * A plain override of a concrete method is neither: with it gone, calls
 * fall back to the inherited one.
 */
function requiredByProjectContract(index, symbol) {
    if (!symbol.className) {
        // A member of an object literal declared against a project
        // interface (`const impl: Contract = { slot() {} }`): the literal
        // owes the interface that member unless the interface says it is
        // optional. An out-of-project supertype may require it too.
        const declaredAs = typedLiteralContract(index, symbol)?.projectInterface;
        if (!declaredAs) return null;
        const contracts = (index.symbols.get(declaredAs.name) || []).filter(type =>
            _CLASS_KINDS.includes(type.type) && (!declaredAs.file || type.file === declaredAs.file));
        const requirement = requirementIn(index, contracts, symbol.name);
        return requirement === 'required' || requirement === 'unknown' ? 'required-slot' : null;
    }
    // An implementation written against this contract BY NAME holds the
    // member it implements, required or default-bodied: Rust's
    // `impl Contract for T { fn slot() }` and C#'s `void IContract.Slot()`
    // are errors once the contract has no such member. Matched on the
    // contract's bare name: wider than identity, and only ever withholds.
    const contractNamedBy = member => {
        const named = member.traitName || member.explicitInterface;
        return named ? String(named).replace(/<.*$/s, '').split('::').pop().split('.').pop().trim() : null;
    };
    if ((index.symbols.get(symbol.name) || []).some(member =>
        member !== symbol && contractNamedBy(member) === symbol.className)) return 'required-slot';
    // A requirement is the contract, not an implementation of one: only a
    // descendant that says it overrides it (below) holds it in place.
    const isRequirement = isRequiredDeclaration(symbol) ||
        (index.symbols.get(symbol.className) || []).some(type =>
            (type.type === 'interface' || type.type === 'trait') &&
            path.dirname(type.file) === path.dirname(symbol.file));
    if (!isRequirement) {
        // Interfaces satisfied implicitly by method set: the closure joins
        // a project interface when the type satisfies it or is converted
        // to it.
        const implicit = goContractClosure(index, symbol);
        const joined = implicit && implicit.interfaceNames;
        if (joined && (joined.size ?? joined.length ?? 0) > 0) return 'required-slot';
    }
    const closure = hierarchySlotClosure(index, symbol);
    if (closure) {
        if (!isRequirement && (closure.ancestors || []).some(ancestor =>
            (ancestor.members || []).some(member => isRequiredDeclaration(member)))) return 'required-slot';
        if ((closure.descendants || []).some(descendant =>
            (descendant.members || []).some(member => isOverrideMarked(member)))) return 'required-slot';
    }
    if (!isRequirement && structuralContractsRequiring(index, symbol).length > 0) return 'structural-contract';
    return null;
}

/**
 * What holds a declaration in place whatever names it: facts about the
 * declaration itself, the same for an audit, a deletion and an addition.
 *   runtimeContract   the language runtime or the compiler invokes it;
 *   externalContract  it implements or overrides something defined outside
 *                     the project;
 *   projectContract   a contract of the project requires it (the reason:
 *                     'required-slot' or 'structural-contract'), or null;
 *   registered        a decorator or a framework registration may invoke
 *                     it without naming it.
 */
function contractFactsOf(index, declared, lang) {
    return {
        runtimeContract: !!(protocolMemberOf(index, declared) || protocolTypeOf(index, declared)),
        externalContract: !!(CLASS_AUDIT_KINDS.includes(declared.type)
            ? _heritageReachesExternalBase(index, declared, lang, false)
            : overridesOutOfTreeBase(index, declared) ||
                typedLiteralExternalMember(index, declared) ||
                implicitStandardContract(declared, lang)),
        projectContract: requiredByProjectContract(index, declared),
        registered: !!(isFrameworkEntrypoint(declared, index) || hasUnknownRegistrationDecorator(declared, index)),
    };
}

/**
 * An absent declaration, placed back in its owner for the questions that
 * depend on where a member stands (which type owns it, what that type
 * implements, what overrides it). Its recorded lines describe a revision
 * the index does not hold; the owner's lines are the index's. Returns the
 * record itself when it has no owner type, a re-anchored copy when its
 * owner is the one type of that name in its file, the record unchanged when
 * the owner is declared elsewhere (a receiver method, an impl block, an
 * out-of-class definition), and null when several types of that name share
 * the file and nothing says which one it stood in.
 */
function anchoredInOwner(index, symbol) {
    if (!symbol.className) return symbol;
    const owners = (index.symbols.get(symbol.className) || []).filter(type =>
        _CLASS_KINDS.includes(type.type) && type.file === symbol.file);
    if (owners.length > 1) return null;
    if (owners.length === 0) return { ...symbol };
    const line = owners[0].endLine || owners[0].startLine;
    const anchored = { ...symbol, startLine: line, endLine: line };
    delete anchored.nameLine;
    delete anchored.sourceSpan;
    return anchored;
}

/**
 * Run `question` with an absent declaration declared again: the record
 * joins the name's definitions for the duration, and every index derived
 * from them (contract closures, class identity) is rebuilt before and
 * dropped after, so nothing computed with it outlives the call.
 */
function withDeclared(index, declared, question) {
    const { resetClassIdentity } = require('./class-identity');
    const existing = index.symbols.get(declared.name);
    if (existing) existing.push(declared);
    else index.symbols.set(declared.name, [declared]);
    resetContractIndex(index);
    resetClassIdentity(index);
    try {
        return question(declared);
    } finally {
        if (existing) existing.splice(existing.lastIndexOf(declared), 1);
        else index.symbols.delete(declared.name);
        resetContractIndex(index);
        resetClassIdentity(index);
    }
}

/**
 * A method shaped like a member of a standard contract the language lets a
 * type satisfy without naming it (trait `implicitStandardContracts`: Go's
 * sort.Interface, http.Handler, io.Reader, the encoding marshalers ...).
 */
function implicitStandardContract(symbol, lang) {
    const methods = langTraits(lang)?.implicitStandardContracts;
    if (!methods || !symbol.className || !methods.has(symbol.name)) return false;
    const arity = Array.isArray(symbol.paramsStructured)
        ? symbol.paramsStructured.length
        : null;
    return arity == null || arity === methods.get(symbol.name);
}

// Symbol types whose definition NAME line provably cannot reference a
// same-name VALUE — used to stop same-name defs keeping each other alive
// (fix #243). 'state' and 'field' stay OUT: `helper = other.helper` and
// Java `int helper = Other.helper();` genuinely reference the name.
const DEF_NAME_LINE_KINDS = new Set([
    'function', 'method', 'static', 'public', 'abstract', 'constructor',
    'private', 'classmethod', 'property', 'setter', 'deleter', 'get', 'set',
    'override', 'static get', 'static set', 'override get', 'override set',
    'static override', 'static override get', 'static override set',
    'class', 'struct', 'interface', 'trait', 'record', 'enum', 'namespace', 'impl',
]);

/**
 * Is EVERY call site of `name` inside the body of a same-name definition?
 * Recursion is not liveness (fix #253c): if no code outside defs of the name
 * calls the name, the whole same-name group is unreachable from outside —
 * `function retry() { ...retry()... }` with no external caller is dead, but
 * the calleeIndex fast path saw a call site and skipped it. Transitively
 * sound for the group: a same-name def called only by another same-name def
 * is dead exactly when its caller is. findCallees already excludes
 * self-recursion; this mirrors that rule at the deadcode pre-filter.
 * Conservative on any uncertainty: unknown def ranges or an outside site
 * keep the name "used".
 */
function nameOnlySelfRecursive(index, name) {
    const files = index.calleeIndex && index.calleeIndex.get(name);
    if (!files || files.size === 0) return false;
    const defs = (index.symbols.get(name) || []).filter(d => DEF_NAME_LINE_KINDS.has(d.type));
    if (defs.length === 0) return false;
    const defFiles = new Set(defs.map(d => d.file));
    for (const f of files) {
        if (!defFiles.has(f)) return false; // call site in a def-less file — external
    }
    const { getCachedCalls } = require('./callers');
    for (const f of files) {
        const calls = getCachedCalls(index, f);
        if (!calls) return false;
        for (const call of calls) {
            if (call.name !== name && call.resolvedName !== name &&
                !(call.resolvedNames && call.resolvedNames.includes(name))) continue;
            const containing = defs.filter(d => d.file === f &&
                call.line >= d.startLine && call.line <= d.endLine);
            if (containing.length !== 1) return false;
            const def = containing[0];
            const enc = call.enclosingFunction;

            // Same spelling and lexical containment do not make an overload
            // recursive. Nominal compilers bind by signature: render() calling
            // render("x", 2) reaches its sibling overload, so treating that
            // edge as self-recursion creates a false-dead deletion claim.
            const { _callArityCompatible } = require('./callers');
            const language = index.files.get(f)?.language;
            if (!_callArityCompatible(call, [def], language)) return false;

            // A class constructed only inside its own otherwise-unreachable
            // impl/class body is not made externally live by that cycle.
            if ((def.type === 'impl' || _CLASS_KINDS.includes(def.type) ||
                CLASS_AUDIT_KINDS.includes(def.type)) && call.isConstructor) {
                // Java enum constants invoke their matching constructor by
                // language definition. That is compiler-required wiring, not
                // the constructor recursively calling itself.
                if (call.enumConstant) return false;
                continue;
            }
            if (!enc || enc.name !== def.name ||
                (enc.startLine != null && enc.startLine !== def.startLine)) return false;

            // Name equality and lexical containment are not dispatch
            // identity. `new Inner().emit()` inside Outer.emit(),
            // `super().m()`, and `self.storage.clear()` all used to be called
            // "self recursion". Only receiver-less standalone functions and
            // explicit self/this receivers pinned to the same class qualify.
            if (def.className) {
                const nominalUnqualified = !call.isMethod && !call.receiver &&
                    langTraits(language)?.typeSystem === 'nominal';
                if (!nominalUnqualified &&
                    !['self', 'this', 'cls', 'Self'].includes(call.receiver)) return false;
                if (enc.className && enc.className !== def.className) return false;
            } else if (call.isMethod || call.receiver || call.receiverType ||
                call.receiverCall || call.receiverRoot) {
                return false;
            }
        }
    }
    return true;
}

/**
 * Scan source that was discovered but could not be semantically indexed.
 * Dead-code is a deletion-oriented command, so a readable skipped file that
 * mentions a candidate suppresses that candidate; an unreadable or
 * directory-sized gap withdraws all claims because no name-specific proof is
 * possible. The returned object is deliberately serializable and becomes
 * part of both text and JSON output.
 */
function scanDeadcodeCoverage(index, names) {
    const reasons = {};
    let parseRecoveries = 0;

    // One classification and one scanner for every command
    // (core/source-universe.js): parse failures and text-only source are
    // searched for the candidate names in a single pass per file; a path
    // nothing can be read from withdraws every claim.
    const sourceUniverse = require('./source-universe');
    const failed = [];
    for (const failedPath of index.failedFiles || []) {
        if (index.files.has(failedPath)) continue;
        failed.push({
            absolutePath: failedPath,
            relativePath: path.relative(index.root, failedPath),
            reason: 'parse-failure',
        });
    }
    const scanned = sourceUniverse.scanTextOnlyNames(index, names, failed);
    const matchedNames = scanned.matchedNames;
    const files = new Set(scanned.files);
    const unreadableFiles = new Set(scanned.unreadableFiles);
    for (const [reason, count] of Object.entries(scanned.reasons)) reasons[reason] = count;
    const { opaque } = sourceUniverse.universe(index);
    for (const entry of opaque) {
        files.add(entry.relativePath);
        const key = entry.reason || 'discovery-gap';
        reasons[key] = (reasons[key] || 0) + 1;
        if (entry.reason === 'unreadable-file') unreadableFiles.add(entry.relativePath);
    }
    const unknownCoverage = opaque.length > 0 || unreadableFiles.size > 0;

    for (const [, fileEntry] of index.files) {
        if (fileEntry.parseRecovery || fileEntry.parseError) parseRecoveries++;
    }
    if (parseRecoveries > 0) reasons['parse-recovery'] = parseRecoveries;

    return {
        complete: files.size === 0 && parseRecoveries === 0,
        claimsWithdrawn: unknownCoverage,
        suppressedMatched: matchedNames.size,
        files: [...files].sort(codeUnitCompare),
        unreadableFiles: [...unreadableFiles].sort(codeUnitCompare),
        reasons,
        parseRecoveries,
        matchedNames,
    };
}

/** Check if a position in a line is inside a string literal (quotes/backticks).
 *  Language-aware (fix #259, clap-measured): a Rust apostrophe is a LIFETIME
 *  unless it closes as a char literal within a few chars — `impl<E: Send +
 *  'static> MyTrait` read everything after 'static as "inside a string" and
 *  dropped the line's only reference to MyTrait (FALSE-DEAD on clap's
 *  autoref-specialization traits). */
function isInsideString(line, pos, language) {
    let inSingle = false, inDouble = false, inBacktick = false;
    // Template-literal interpolations are CODE (fix #267, hono-measured:
    // `${this.activeRouter.name}` was the getter's ONLY read — masked as
    // string interior, the symbol claimed FALSE-DEAD). JS family only: Go
    // backtick strings are raw, no interpolation. Brace-depth tracked so
    // `${ {a: 1} }` closes at the right brace; quotes inside interpolations
    // are not tracked — the misjudgment direction is UNMASK (counting a
    // usage keeps the symbol alive), never masking code (#253 rule).
    let interpDepth = 0;
    const jsTemplates = language === 'javascript' || language === 'typescript' ||
        language === 'tsx' || language === 'html';
    for (let j = 0; j < pos; j++) {
        const ch = line[j];
        if (ch === '\\') { j++; continue; }
        if (inBacktick && jsTemplates) {
            if (interpDepth === 0) {
                if (ch === '$' && line[j + 1] === '{') { interpDepth = 1; j++; }
                else if (ch === '`') inBacktick = false;
                continue;
            }
            if (ch === '{') interpDepth++;
            else if (ch === '}') interpDepth--;
            continue;
        }
        if (ch === '"' && !inSingle && !inBacktick) inDouble = !inDouble;
        if (ch === "'" && !inDouble && !inBacktick) {
            if (language === 'rust') {
                // Char literal ('x', '\n', '\u{1F600}') — skip past it; a
                // non-closing apostrophe is a lifetime and never opens a
                // string (Rust strings are double-quoted only).
                const m = line.slice(j).match(/^'(?:\\u\{[0-9a-fA-F_]+\}|\\.|[^'\\])'/);
                if (m) j += m[0].length - 1;
            } else {
                inSingle = !inSingle;
            }
        }
        if (ch === '`' && !inDouble && !inSingle) inBacktick = !inBacktick;
    }
    return inSingle || inDouble || (inBacktick && interpDepth === 0);
}

/**
 * Build a usage index for identifiers in the codebase (optimized for deadcode)
 * Scans all files ONCE and builds a reverse index: name -> [usages]
 * @param {object} index - ProjectIndex instance
 * @param {Set<string>} [filterNames] - If provided, only track these names (reduces memory)
 * @returns {Map<string, Array>} Usage index
 */
function buildUsageIndex(index, filterNames) {
    const usageIndex = new Map(); // name -> [{file, line}]

    for (const [filePath, fileEntry] of index.files) {
        try {
            const language = fileEntry.language || detectLanguage(filePath, index.root);
            if (!language) continue;

            const content = index._readFile(filePath);

            // Text pre-filter: skip files that don't contain any target names
            // (avoids expensive tree-sitter parse + AST traversal for irrelevant files)
            if (filterNames && filterNames.size > 0) {
                let hasAny = false;
                for (const name of filterNames) {
                    if (content.includes(name)) {
                        hasAny = true;
                        break;
                    }
                }
                if (!hasAny) continue;
            }

            // For HTML files, parse the virtual JS content instead of raw HTML
            // (HTML tree-sitter sees script content as raw_text, not JS identifiers)
            let tree;
            if (language === 'html') {
                const htmlModule = getLanguageAdapter('html');
                const htmlParser = getParser('html');
                const jsParser = getParser('javascript');
                const blocks = htmlModule.extractScriptBlocks(content, htmlParser);
                if (blocks.length === 0 && !htmlModule.extractEventHandlerCalls) continue;
                if (blocks.length > 0) {
                    const virtualJS = htmlModule.buildVirtualJSContent(content, blocks);
                    tree = safeParse(jsParser, virtualJS);
                }
            } else {
                const parser = getParser(language);
                if (!parser) continue;
                tree = safeParse(parser, content);
            }

            // Collect all identifiers from this file in one pass
            const traverse = (node) => {
                // Match all identifier-like nodes across languages
                if (node.type === 'identifier' ||
                    node.type === 'property_identifier' ||
                    node.type === 'type_identifier' ||
                    node.type === 'shorthand_property_identifier' ||
                    node.type === 'shorthand_property_identifier_pattern' ||
                    node.type === 'field_identifier') {
                    // Skip property_identifier/field_identifier when they're:
                    // 1. The property part of a member expression (e.g., obj.Separator)
                    // 2. An object literal key (e.g., { Separator: value })
                    // These are NOT references to standalone symbols.
                    // Shorthand properties ({ Separator }) use shorthand_property_identifier instead.
                    if ((node.type === 'property_identifier' || node.type === 'field_identifier') && node.parent) {
                        const parentType = node.parent.type;
                        // Object literal key: { Separator: 'value' } — not a reference
                        if (parentType === 'pair' || parentType === 'key_value_pair' ||
                            parentType === 'dictionary_entry' || parentType === 'field_declaration') {
                            // Check if this is the key (first child) of the pair
                            const firstChild = node.parent.child(0);
                            if (firstChild === node) {
                                for (let i = 0; i < node.childCount; i++) {
                                    traverse(node.child(i));
                                }
                                return;
                            }
                        }
                        // Member expression property: obj.Separator — not a standalone reference
                        // EXCEPTION: If the selector/member expression is part of a call_expression,
                        // this IS a method call (e.g., dc.syncDeployment()) and should count as usage.
                        if (parentType === 'member_expression' ||
                            parentType === 'field_expression' ||
                            parentType === 'member_access_expression' ||
                            parentType === 'selector_expression' ||       // Go
                            parentType === 'field_access_expression' ||   // Rust
                            parentType === 'scoped_identifier') {         // Rust
                            // Check if this is the property (right side) of the member expression
                            // by checking if it's NOT the object (left side)
                            const firstChild = node.parent.child(0);
                            if (firstChild !== node) {
                                // Check if this member expression is part of a call or
                                // used as a function reference (callback argument)
                                const grandparent = node.parent.parent;
                                const isCall = grandparent &&
                                    (grandparent.type === 'call_expression' ||
                                     grandparent.type === 'argument_list' ||
                                     grandparent.type === 'arguments');
                                if (!isCall) {
                                    // Pure field access — skip for deadcode counting
                                    for (let i = 0; i < node.childCount; i++) {
                                        traverse(node.child(i));
                                    }
                                    return;
                                }
                                // Method call or callback — fall through to count as usage
                            }
                        }
                    }
                    const name = node.text;
                    if (filterNames && !filterNames.has(name)) {
                        for (let i = 0; i < node.childCount; i++) {
                            traverse(node.child(i));
                        }
                        return;
                    }
                    if (!usageIndex.has(name)) {
                        usageIndex.set(name, []);
                    }
                    usageIndex.get(name).push({
                        file: filePath,
                        line: node.startPosition.row + 1,
                        relativePath: fileEntry.relativePath
                    });
                }
                for (let i = 0; i < node.childCount; i++) {
                    traverse(node.child(i));
                }
            };
            if (tree) traverse(tree.rootNode);

            // For HTML files, also extract identifiers from event handler attributes
            // (onclick="foo()" etc. — these are in HTML, not in <script> blocks)
            if (language === 'html') {
                const htmlModule = getLanguageAdapter('html');
                const htmlParser = getParser('html');
                const handlerCalls = htmlModule.extractEventHandlerCalls(content, htmlParser);
                for (const call of handlerCalls) {
                    if (!usageIndex.has(call.name)) {
                        usageIndex.set(call.name, []);
                    }
                    usageIndex.get(call.name).push({
                        file: filePath,
                        line: call.line,
                        relativePath: fileEntry.relativePath
                    });
                }
            }
        } catch (e) {
            // Skip files that can't be processed
        }
    }

    return usageIndex;
}

// A Python module can expose a class under its own name. The public
// methods of that class can have downstream callers too. A nested
// function cannot be exported by a same-named module binding.
function pythonExposureName(symbol, entry) {
    if (symbol.className) {
        return symbol.name.startsWith('_') || symbol.modifiers?.includes('private') ? null : symbol.className;
    }
    return pythonApiScope(entry).local.has(symbol.nameLine || symbol.startLine) ? null : symbol.name;
}

function possiblePythonExport(symbol, entry) {
    return entry?.language === 'python' && entry.apiVisibility?.names === null &&
        !!pythonExposureName(symbol, entry);
}

/**
 * Is a symbol part of the public/exported API surface?
 *
 * Beyond direct evidence (export list, export/public modifiers, Go
 * capitalization), methods of an exported class count as exported in
 * languages where class members are public by default (implicitlyPublicMembers
 * trait — JS/TS/Python): they are reachable through the class from outside
 * the project, so claiming them dead invites deleting public API (fix #211 —
 * zod's `strictImplement` is called by zero project files but is documented
 * public API). Private-by-shape members (#name, _name, `private` modifier)
 * stay claimable.
 */
function symbolIsExported(index, symbol, fileEntry) {
    if (!fileEntry) return false;
    const name = symbol.name;
    const mods = symbol.modifiers || [];
    if (fileEntry.exports.includes(name) || mods.includes('export') || mods.includes('public')) {
        return true;
    }
    // fix #379: a C++ member that follows a macro invocation whose access
    // effect the parser could not read (the macro is defined in another
    // file) takes the access its project definitions spell; an external or
    // configuration-dependent macro leaves it unknown, and an unknown-access
    // member is treated as public API.
    if (symbol.accessAfterMacro && symbol.className) {
        const access = memberAccessAfterMacro(index, symbol.accessAfterMacro);
        if (access === null || access === 'public') return true;
    }
    const traits = langTraits(fileEntry.language);
    // The ordered list also covers append, extend, += and concatenation.
    // Keep earlier export facts as conservative shields even when later
    // statements replace the list. An unresolved list is handled by the
    // downstream policy, never declared a known export.
    if (fileEntry.language === 'python' &&
        pythonApiScope(fileEntry).names?.has(pythonExposureName(symbol, fileEntry))) return true;
    // Preserve the implicit package rule when no explicit export list
    // remains (including after del __all__ or a class-local assignment).
    const hasPythonAll = fileEntry.language === 'python' &&
        fileEntry.apiVisibility?.names !== undefined &&
        (fileEntry.exportDetails || []).some(exp => exp.type === '__all__');
    if (fileEntry.language === 'python' && isPythonPackageFile(index, fileEntry) && !hasPythonAll &&
        name && !name.startsWith('_')) {
        if (!symbol.className && !symbol.isMethod) return true;
        if (symbol.className && !mods.includes('private')) {
            const cls = (index.symbols.get(symbol.className) || []).find(candidate =>
                candidate.file === symbol.file && candidate.type === 'class');
            if (cls && !cls.name.startsWith('_')) return true;
        }
    }
    if (traits?.exportVisibility === 'capitalization') {
        return isGoExportedName(name);
    }
    // fix #367f: members of an interface/trait carry the container's
    // visibility (Rust trait items cannot be marked `pub`; Java and C#
    // interface members are implicitly public), so the members of an
    // exported interface/trait are public API exactly as `api` lists them.
    if (symbol.className && !mods.includes('private')) {
        const container = (index.symbols.get(symbol.className) || []).find(c =>
            c.file === symbol.file && (c.type === 'interface' || c.type === 'trait') &&
            c.startLine <= symbol.startLine && symbol.startLine <= (c.endLine ?? c.startLine));
        if (container) {
            const cmods = container.modifiers || [];
            if (fileEntry.exports.includes(container.name) || cmods.includes('export') ||
                cmods.includes('public') || cmods.includes('pub')) {
                return true;
            }
        }
    }
    if (traits?.implicitlyPublicMembers && symbol.className &&
        !mods.includes('private') && !name.startsWith('#') && !name.startsWith('_')) {
        const classSyms = index.symbols.get(symbol.className) || [];
        const cls = classSyms.find(c => c.file === symbol.file &&
            (c.type === 'class' || c.type === 'interface'));
        if (cls) {
            const cmods = cls.modifiers || [];
            if (fileEntry.exports.includes(symbol.className) ||
                cmods.includes('export') || cmods.includes('public')) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Access in effect after `macro` for a member whose lexical access before the
 * invocation was `before`: the last access specifier every project
 * definition of the macro spells (or `before` when none spells one). Null
 * when the macro has no readable project definition or its definitions
 * disagree.
 */
function memberAccessAfterMacro(index, { macro, before } = {}) {
    const { macroAccessEffect } = require('../languages/c-family');
    const definitions = (index.symbols.get(macro) || []).filter(d => d.type === 'macro');
    if (definitions.length === 0 || definitions.some(d => typeof d.ppBody !== 'string')) return null;
    const effects = new Set(definitions.map(d => macroAccessEffect(d.ppBody) || before || null));
    return effects.size === 1 ? [...effects][0] : null;
}

function isPythonPackageFile(index, fileEntry) {
    if (fileEntry?.language !== 'python' || !fileEntry.relativePath) return false;
    const start = path.dirname(path.join(index.root, fileEntry.relativePath));
    // The answer depends on the directory alone: once per directory per
    // operation (an operation asks it of every file, per declaration).
    const memo = index._opMemo?.('pythonPackageDirectories', () => new Map());
    if (memo?.has(start)) return memo.get(start);
    const answer = pythonPackageDirectory(index, start);
    memo?.set(start, answer);
    return answer;
}

function pythonPackageDirectory(index, start) {
    let dir = start;
    while (dir === index.root || dir.startsWith(`${index.root}${path.sep}`)) {
        if (fs.existsSync(path.join(dir, '__init__.py'))) return true;
        if (dir === index.root) break;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return false;
}

/**
 * Find dead code (unused functions/classes)
 * @param {object} index - ProjectIndex instance
 * @param {object} options - { includeExported, includeTests }
 * @returns {Array} Unused symbols
 */
function deadcode(index, options = {}) {
    index._beginOp();
    try {
    const results = [];
    // This pipeline IS the deletion eligibility rule. The audit runs it over
    // every name; a deletion assessment (core/deletion.js) runs the same
    // code over one name and asks why each declaration was or was not
    // claimed. `names` restricts the pass, `explain(symbol, reason, detail)`
    // reports every outcome (detail: the audit row of a claim, the sites of
    // a use). Neither changes what is claimed.
    const onlyNames = options.names instanceof Set ? options.names : null;
    const packagingEntrypoints = runtimeEntrypoints(index);
    const explain = typeof options.explain === 'function' ? options.explain : null;
    const withhold = (symbol, reason, detail) => { if (explain) explain(symbol, reason, detail); };
    // Assessment only: names whose every call site the caller has shown to
    // lie inside the declaration being assessed. Those calls are deleted
    // with it, so the name goes on to the text scan under the recursion
    // carve-out below. The audit never sets this.
    const ownBodyOnly = options.ownBodyOnly instanceof Set ? options.ownBodyOnly : null;
    // Assessment only: names of types for which the caller has shown that
    // no call reaches one of their members. A call of a member's NAME then
    // does not end the chain, and the uses of the type's own name are
    // reported. The audit never sets this.
    const memberCallsUnproven = options.memberCallsUnproven instanceof Set ? options.memberCallsUnproven : null;
    // Declarations the index does not hold (deleted since, or read from a
    // base revision), assessed from their own record against this index's
    // uses of the name. Their line numbers describe a file that no longer
    // has them, so they never mark a definition site in the current text.
    const absent = new Map(); // symbol record -> file entry of its revision
    const absentByName = new Map();
    for (const extra of Array.isArray(options.declarations) ? options.declarations : []) {
        const symbol = extra.symbol;
        if (!symbol || !symbol.name) continue;
        if (!symbol.relativePath) {
            symbol.relativePath = path.relative(index.root, symbol.file).split(path.sep).join('/');
        }
        // With no file facts from the revision it was declared in, only what
        // the record itself says is known: nothing is exported by a list the
        // file no longer has.
        absent.set(symbol, extra.fileEntry || index.files.get(symbol.file) || {
            language: detectLanguage(symbol.file, index.root),
            relativePath: symbol.relativePath,
            symbols: [], exports: [], exportDetails: [], imports: [], bindings: [],
        });
        if (!absentByName.has(symbol.name)) absentByName.set(symbol.name, []);
        absentByName.get(symbol.name).push(symbol);
    }
    // Where a member stands decides what it implements and what overrides
    // it. An absent declaration answers those questions standing in its
    // owner again (anchoredInOwner); null means it cannot be placed, and
    // its contracts cannot be checked.
    const anchored = new Map();
    for (const symbol of absent.keys()) anchored.set(symbol, anchoredInOwner(index, symbol));
    // The answers that depend on where a member stands. For an absent
    // declaration they are computed together, under one overlay.
    const standingFacts = (declared, lang) => contractFactsOf(index, declared, lang);
    const absentFacts = new Map();
    const standing = (symbol, lang) => {
        if (!absent.has(symbol)) return null;
        if (!absentFacts.has(symbol)) {
            absentFacts.set(symbol, withDeclared(index, anchored.get(symbol),
                declared => standingFacts(declared, lang)));
        }
        return absentFacts.get(symbol);
    };
    const symbolsOf = name => (absentByName.has(name)
        ? [...(index.symbols.get(name) || []), ...absentByName.get(name)]
        : index.symbols.get(name) || []);
    const fileEntryOf = symbol => absent.get(symbol) || index.files.get(symbol.file);
    const namedSymbols = absent.size === 0 ? index.symbols : (function* merged() {
        for (const [name] of index.symbols) yield [name, symbolsOf(name)];
        for (const name of absentByName.keys()) {
            if (!index.symbols.has(name)) yield [name, symbolsOf(name)];
        }
    })();
    let excludedDecorated = 0;
    let excludedExported = 0;
    let excludedExternalContract = 0;
    let excludedRuntimeContract = 0;
    let excludedConstructors = 0;
    let excludedDynamicDispatch = 0;
    let excludedRequiredSlot = 0;
    const computedDispatchByFile = projectComputedDispatch(index);
    const computedDispatchReceivers = new Set();
    const computedDispatchInfo = { count: 0, fileCount: 0, files: [] };
    for (const [dispatchFile, sites] of computedDispatchByFile) {
        const fe = index.files.get(dispatchFile);
        if (!fe || !index.matchesFilters(fe.relativePath, options)) continue;
        computedDispatchInfo.count += sites.length;
        for (const site of sites) {
            if (site.receiver) computedDispatchReceivers.add(site.receiver);
        }
        computedDispatchInfo.fileCount++;
        if (computedDispatchInfo.files.length < 10) {
            computedDispatchInfo.files.push(fe.relativePath);
        }
    }
    const literalReflectionNames = new Set();
    const dynamicReflectionFiles = new Set();
    const reflectionTables = new Map();
    const reflectionInfo = {
        count: 0,
        literalCount: 0,
        patternCount: 0,
        dynamicCount: 0,
        fileCount: 0,
        files: [],
        names: [],
        patterns: [],
        withheld: 0,
        withheldByPattern: [],
        withheldByTable: [],
    };
    // Reflection is liveness evidence wherever it sits (a test or script
    // outside --in still reaches the member); the disclosure counts cover the
    // audited scope.
    const reflectionPatterns = new Set();
    for (const [reflectionFile, sites] of projectReflectionSites(index)) {
        const fe = index.files.get(reflectionFile);
        if (!fe || sites.length === 0) continue;
        for (const site of sites) {
            if (site.dynamic) dynamicReflectionFiles.add(reflectionFile);
            // A patch site whose owner object is proven reaches only what
            // that owner holds (fix #512): the pattern matcher decides it.
            if (site.name && !site.runtimeTarget && !site.owner) literalReflectionNames.add(site.name);
            if (site.patterns && site.patterns.length > 0 && !site.name && !site.runtimeTarget && !site.owner) {
                // Exact alternatives of a multi-spelling site are literals.
                for (const pattern of site.patterns) {
                    if (!pattern.includes('*')) literalReflectionNames.add(pattern);
                }
            }
        }
        if (!index.matchesFilters(fe.relativePath, options)) continue;
        reflectionInfo.count += sites.length;
        for (const site of sites) {
            if (site.name) reflectionInfo.literalCount++;
            else if (site.patterns && site.patterns.length > 0) reflectionInfo.patternCount++;
            if (site.dynamic) reflectionInfo.dynamicCount++;
            for (const pattern of site.patterns || []) {
                if (pattern.includes('*')) reflectionPatterns.add(pattern);
            }
        }
        reflectionInfo.fileCount++;
        if (reflectionInfo.files.length < 10) {
            reflectionInfo.files.push(fe.relativePath);
        }
    }
    reflectionInfo.patterns = [...reflectionPatterns].sort(codeUnitCompare);
    const reflectionWithheldByPattern = new Map();
    reflectionInfo.names = [...literalReflectionNames].sort(codeUnitCompare);

    // Ensure callee index is built (lazy, reused across operations)
    if (!index.calleeIndex) {
        index.buildCalleeIndex();
    }

    // Collect callable symbol names to reduce usage index scope.
    // Accessor and visibility kinds joined in fix #247 — #private methods,
    // getters/setters, Python underscore/@property/@classmethod/@x.setter/
    // @x.deleter members were silently unaudited in BOTH modes (no exclusion
    // counter said so). Property accessors count reads/writes as usage: the
    // scan totals ALL usage types, so `obj.value` keeps a getter alive.
    const callableTypes = ['function', 'method', 'static', 'public', 'abstract', 'constructor',
        'private', 'get', 'set', 'property', 'setter', 'deleter', 'classmethod',
        'override', 'static get', 'static set', 'override get', 'override set',
        'static override', 'static override get', 'static override set',
        // Class-like kinds joined in fix #253a — unused classes/structs/
        // interfaces were never audited in either mode.
        ...CLASS_AUDIT_KINDS];
    const auditTypeSet = new Set(callableTypes);
    const classAuditSet = new Set(CLASS_AUDIT_KINDS);
    const callableNames = new Set();
    for (const [symbolName, symbols] of index.symbols) {
        if (onlyNames && !onlyNames.has(symbolName)) continue;
        if (symbols.some(s => auditTypeSet.has(s.type))) {
            callableNames.add(symbolName);
        }
    }
    for (const [symbolName, symbols] of absentByName) {
        if (onlyNames && !onlyNames.has(symbolName)) continue;
        if (symbols.some(s => auditTypeSet.has(s.type))) callableNames.add(symbolName);
    }

    // Pre-filter: names in the callee index have call sites → definitely used → not dead.
    // Exception (fix #253c): a name whose EVERY call site sits inside a
    // same-name definition's own body is only self-recursive — recursion is
    // not liveness. Those names fall through to the text scan, which excludes
    // in-body references for them (selfRecursiveNames below).
    let potentiallyDeadNames = new Set();
    const selfRecursiveNames = new Set();
    for (const name of callableNames) {
        if (!index.calleeIndex.has(name)) {
            potentiallyDeadNames.add(name);
        } else if ((ownBodyOnly && ownBodyOnly.has(name)) || nameOnlySelfRecursive(index, name)) {
            selfRecursiveNames.add(name);
            potentiallyDeadNames.add(name);
        }
    }

    // Pre-filter exported symbols from the scan set when not auditing exports.
    // Go exports ~63K capitalized names on K8s — scanning these in Phase 2 only to
    // skip them in Phase 3 wastes O(63K × 11K files) = ~700M comparisons.
    if (downstreamExposureBlocks(index, true, options)) {
        const narrowed = new Set();
        for (const name of potentiallyDeadNames) {
            const syms = symbolsOf(name);
            // Keep the name only if at least one definition is NOT exported
            const allExported = syms.every(s => {
                const entry = fileEntryOf(s);
                return symbolIsExported(index, s, entry) || possiblePythonExport(s, entry);
            });
            if (!allExported) narrowed.add(name);
        }
        potentiallyDeadNames = narrowed;
    }

    // When --file is provided, pre-filter to only names of symbols in the target scope.
    // The text scan below is O(potentiallyDeadNames × files) — narrowing the name set
    // avoids scanning all files for names that will be filtered out at the result stage.
    if (options.file) {
        const filteredNames = new Set();
        for (const name of potentiallyDeadNames) {
            const syms = symbolsOf(name);
            if (syms.some(s => s.relativePath && s.relativePath.includes(options.file))) {
                filteredNames.add(name);
            }
        }
        potentiallyDeadNames = filteredNames;
    }

    // A literal reflection target is a statically named runtime use. We may
    // not know which same-name member receives it, so conservatively withdraw
    // every deletion claim for that spelling rather than invent identity.
    for (const reflectedName of literalReflectionNames) {
        potentiallyDeadNames.delete(reflectedName);
    }

    // C/C++ token-pasting macros (fix #362): names an expanded invocation
    // produces in value position (`{ #name, handle_##name }` tables) are
    // uses. A paste pattern whose produced names cannot be enumerated (a
    // pasting macro with a blind invocation, or one never seen expanded)
    // withholds every candidate the pattern could spell.
    const macroPaste = { sites: 0, blind: null, withheld: 0, withheldNames: [], patterns: 0 };
    const macroSuppressedNames = new Set();
    if ([...index.files.values()].some(fe => langTraits(fe.language)?.textualIncludes)) {
        const { macroExpansionSummary } = require('./macro-expansion');
        const { matchesPastePattern } = require('../languages/c-preprocessor');
        const summary = macroExpansionSummary(index);
        macroPaste.sites = summary.sites;
        macroPaste.blind = summary.blind;
        for (const name of summary.refNames) {
            potentiallyDeadNames.delete(name);
            macroSuppressedNames.add(name);
        }
        const patterns = summary.patterns.filter(p => p.pattern.some(piece => piece && piece.length > 0));
        macroPaste.patterns = patterns.length;
        if (patterns.length > 0) {
            for (const name of [...potentiallyDeadNames].sort(codeUnitCompare)) {
                const cFamily = (index.symbols.get(name) || []).some(def =>
                    langTraits(index.files.get(def.file)?.language)?.textualIncludes);
                if (!cFamily) continue;
                const pattern = patterns.find(p => matchesPastePattern(p.pattern, name));
                if (!pattern) continue;
                potentiallyDeadNames.delete(name);
                macroSuppressedNames.add(name);
                macroPaste.withheld++;
                if (macroPaste.withheldNames.length < 10) {
                    macroPaste.withheldNames.push({ name, macro: pattern.macro,
                        file: pattern.file, line: pattern.line });
                }
            }
        }
    }

    const coverage = scanDeadcodeCoverage(index, potentiallyDeadNames);
    if (coverage.claimsWithdrawn) {
        // An unreadable file/directory can contain a use of any candidate.
        // Returning no deletion candidates is the only sound verdict.
        potentiallyDeadNames.clear();
    } else {
        for (const name of coverage.matchedNames) potentiallyDeadNames.delete(name);
    }

    // Export-site line ranges per file (lazy, --include-exported only): the
    // precise AST regions where a name's appearance is a re-statement of the
    // export, not consumption (fix #247 — the line-prefix check missed
    // multi-line `export { a,\n b }` blocks, so every symbol exported that
    // way was silently absent from the audit). Ranges are identifier-pure by
    // construction: export clauses, `export default <identifier>`, and
    // identifier/shorthand values of module.exports/exports.* object maps —
    // a function body inside an export assignment still counts as usage.
    const exportRangeCache = new Map();
    const exportSiteRanges = (filePath) => {
        let ranges = exportRangeCache.get(filePath);
        if (ranges) return ranges;
        ranges = [];
        exportRangeCache.set(filePath, ranges);
        const fe = index.files.get(filePath);
        if (!fe || !['javascript', 'typescript', 'tsx'].includes(fe.language)) return ranges;
        let content;
        try { content = index._readFile(filePath); } catch { return ranges; }
        const tree = index._getParsedTree(filePath, content, fe.language);
        if (!tree) return ranges;
        const push = (node) => ranges.push([node.startPosition.row + 1, node.endPosition.row + 1]);
        // A re-statement is filterable only when consumers reach the symbol
        // under ITS OWN NAME (text-visible elsewhere). Renaming surfaces are
        // consumption wiring, never filtered: `export { x as y }` (consumers
        // use y), `module.exports = x` and `export default x` (consumers
        // rename at require/import) — the eval measured all three as
        // FALSE-DEAD when filtered (express createApplication, zod
        // instanceOfType).
        const visit = (node) => {
            if (node.type === 'export_statement') {
                for (const child of node.namedChildren) {
                    if (child.type === 'export_clause') {
                        for (const spec of child.namedChildren) {
                            if (spec.type !== 'export_specifier') continue;
                            if (spec.childForFieldName('alias')) continue;
                            push(spec);
                        }
                    }
                }
                return; // never descend into exported declarations
            }
            if (node.type === 'assignment_expression') {
                const lhs = node.childForFieldName('left');
                const rhs = node.childForFieldName('right');
                const lhsText = lhs ? lhs.text : '';
                const wholeModule = lhsText === 'module.exports' || lhsText === 'exports';
                const namedExport = lhsText.startsWith('module.exports.') || lhsText.startsWith('exports.');
                if (rhs && (wholeModule || namedExport)) {
                    if (rhs.type === 'identifier') {
                        if (namedExport) push(rhs); // exports.helper = helper — name-preserving
                    } else if (rhs.type === 'object') {
                        for (const prop of rhs.namedChildren) {
                            if (prop.type === 'shorthand_property_identifier') push(prop);
                            else if (prop.type === 'pair') {
                                const v = prop.childForFieldName('value');
                                const k = prop.childForFieldName('key');
                                // `{ helper: helper }` filters; `{ other: helper }`
                                // renames — consumption wiring.
                                if (v && v.type === 'identifier' && k && k.text === v.text) push(v);
                            }
                        }
                    }
                    if (!wholeModule) return;
                    // exports = module.exports = X chains: descend the RHS.
                }
            }
            for (const child of node.namedChildren) visit(child);
        };
        try { visit(tree.rootNode); } catch { /* partial ranges are fine */ }
        return ranges;
    };

    // Build usage index for potentially dead names using text scan (no tree-sitter reparsing).
    // The callee index already covers all call-based usages. For remaining names, a word-boundary
    // text scan catches imports, exports, shorthand properties, type refs, and variable refs.
    // Trade-off: may match names in comments/strings (false "used" → fewer dead code reports),
    // but avoids ~1.9s of tree-sitter re-parsing. buildUsageIndex() is kept for direct callers.
    // Names owned by an ACCESSOR-kind definition (getter/setter/@property):
    // their entire consumption form is a paren-less attribute read
    // (`response.num_bytes_downloaded`), whose receiver is usually a local
    // the #123/#216 dotted discipline can't resolve. Dropping those reads
    // claimed 15 live properties dead across httpx/rich (fix #247, eval-
    // measured) — for these names the read keeps the usage UNSCOPED
    // (conservative: keeps every same-name symbol alive), exactly the #243
    // decorator rule. Non-accessor names keep the strict discipline.
    const ACCESSOR_KINDS = new Set(['property', 'setter', 'deleter', 'get', 'set',
        'static get', 'static set', 'override get', 'override set',
        'static override get', 'static override set']);
    const accessorNames = new Set();
    // Names owned by a class-kind definition (fix #253a): in PYTHON files,
    // string-interior matches count as usage for these — PEP 484 forward
    // references (`x: "Foo"`, `Optional["Foo"]`) are real type references
    // the type checker resolves; skipping them claimed live classes dead.
    // Conservative direction only (docstring mentions also keep the class
    // alive). Other languages keep the string skip: their in-string names
    // are reflection (a documented limitation), not a language feature.
    const classKindNames = new Set();
    const memberReferenceNames = new Set();
    for (const name of potentiallyDeadNames) {
        const defs = index.symbols.get(name) || [];
        if (defs.some(s => ACCESSOR_KINDS.has(s.type))) {
            accessorNames.add(name);
        }
        if (defs.some(s => classAuditSet.has(s.type))) {
            classKindNames.add(name);
        }
        if (defs.some(s => !!s.className || classAuditSet.has(s.type))) {
            memberReferenceNames.add(name);
        }
    }

    const usageIndex = new Map();
    if (potentiallyDeadNames.size > 0) {
        // Whether the identifier regex below can produce a name, decided
        // once per name.
        const identifierShaped = new Map();
        for (const name of potentiallyDeadNames) identifierShaped.set(name, /^[a-zA-Z_]\w*$/.test(name));
        // A few names (one declaration's assessment) are looked for one by
        // one instead: the regex produces exactly the maximal \w runs that
        // do not begin with a digit, so it produces such a name exactly
        // when the name occurs between word boundaries. Many names (the
        // audit) share one identifier set per file.
        const fewNames = potentiallyDeadNames.size <= 32;
        const wordPattern = new Map();
        if (fewNames) {
            for (const name of potentiallyDeadNames) {
                if (identifierShaped.get(name)) wordPattern.set(name, new RegExp(`\\b${name}\\b`));
            }
        }
        // A file's lines depend on its content alone: an operation that
        // assesses many declarations splits each file once (one audit over
        // every name splits each file once anyway, and keeps none).
        const maskedLines = fewNames ? index._opMemo?.('deadcodeMaskedLines', () => new Map()) : null;
        const stringRegionLookups = index._opMemo?.('stringRegionLookups', () => new Map());
        for (const [filePath, fileEntry] of index.files) {
            try {
                const content = index._readFile(filePath);
                // Fast pre-filter: extract identifiers from file, intersect with target names.
                // One regex pass over content (O(content)) vs O(names × content) substring searches.
                // Names the identifier regex can never produce — quoted member names
                // (zod's `"~validate"`), $-containing JS names — fall back to a substring
                // check, or they would scan as zero-usage and be falsely claimed dead
                // (fix #211: `this["~validate"](data)` is a real usage; the quotes in
                // the symbol name make the substring search self-delimiting).
                const fileIdentifiers = fewNames ? null : new Set(content.match(/\b[a-zA-Z_]\w*\b/g));
                const namesInFile = [];
                for (const name of potentiallyDeadNames) {
                    const present = !identifierShaped.get(name) ? content.includes(name)
                        : fewNames ? content.includes(name) && wordPattern.get(name).test(content)
                            : fileIdentifiers.has(name);
                    if (present) namesInFile.push(name);
                }
                if (namesInFile.length === 0) continue;
                // Block-comment interiors masked to spaces (fix #253d): the
                // per-line skip below only handles // and # comments, so a
                // name inside /* ... */ counted as usage — commented-out code
                // silently kept its symbols "alive" and hid true dead claims.
                let lines = maskedLines?.get(filePath);
                if (!lines) {
                    lines = maskBlockComments(content, fileEntry.language).split('\n');
                    maskedLines?.set(filePath, lines);
                }
                let stringTree;
                let inStringAt;
                let lineStarts;
                const multilinePython = fileEntry.language === 'python' && (content.includes('"""') || content.includes("'''"));
                const inMultilineString = (line, column) => {
                    if (!multilinePython) return false;
                    // The parser recorded where the file's strings are: the
                    // answer the tree below gives, without parsing again,
                    // for the text the file was indexed from.
                    if (inStringAt || (typeof fileEntry.stringRegions === 'string' &&
                        indexedContent(index, filePath, fileEntry, content))) {
                        if (!inStringAt) {
                            inStringAt = stringRegionLookups?.get(fileEntry);
                            if (!inStringAt) {
                                inStringAt = stringRegionLookup(fileEntry.stringRegions);
                                stringRegionLookups?.set(fileEntry, inStringAt);
                            }
                            lineStarts = [0];
                            for (let row = 0; row + 1 < lines.length; row++) {
                                lineStarts.push(lineStarts[row] + lines[row].length + 1);
                            }
                        }
                        return inStringAt(lineStarts[line] + column);
                    }
                    stringTree ||= index._getParsedTree(filePath, content, fileEntry.language);
                    let node = stringTree.rootNode.descendantForPosition({ row: line, column });
                    for (; node; node = node.parent) {
                        if (node.type === 'interpolation') return false;
                        if (node.type === 'string') return true;
                    }
                    return false;
                };
                for (const name of namesInFile) {
                    const nameLen = name.length;
                    for (let i = 0; i < lines.length; i++) {
                        const line = lines[i];
                        if (!line.includes(name)) continue;
                        // Skip line if entirely inside a line comment — the
                        // markers are language-shaped (fix #259, clap-measured):
                        // `#` comments PYTHON ONLY (a Rust attribute line
                        // `#[arg(value_parser = helper)]` is code, and the old
                        // skip dropped every reference on it — clap's derive-
                        // attribute callbacks claimed FALSE-DEAD); `//` comments
                        // everywhere EXCEPT Python, where it is floor division.
                        const isPython = fileEntry.language === 'python';
                        const commentIdx = isPython ? -1 : line.indexOf('//');
                        const hashIdx = isPython ? line.indexOf('#') : -1;
                        let searchFrom = 0;
                        while (searchFrom < line.length) {
                            const pos = line.indexOf(name, searchFrom);
                            if (pos === -1) break;
                            searchFrom = pos + 1;
                            // Word boundary check
                            if (pos > 0 && /\w/.test(line[pos - 1])) continue;
                            if (pos + nameLen < line.length && /\w/.test(line[pos + nameLen])) continue;
                            // Skip if inside a // comment (not :// URL)
                            if (commentIdx !== -1 && commentIdx < pos &&
                                (commentIdx === 0 || line[commentIdx - 1] !== ':')) continue;
                            // Skip if inside a # comment (Python — # preceded by whitespace or at start)
                            if (hashIdx !== -1 && hashIdx < pos &&
                                (hashIdx === 0 || /\s/.test(line[hashIdx - 1]))) continue;
                            // Skip if inside a string literal — EXCEPT class-
                            // kind names in Python (fix #253a): `x: "Foo"`
                            // forward references are real type references.
                            const rustAttributePath = fileEntry.language === 'rust' &&
                                /^\s*#\[\s*serde\s*\(/.test(line) &&
                                new RegExp(`\\b(?:serialize_with|deserialize_with|default|with)\\s*=\\s*["'][^"']*\\b${escapeRegExp(name)}\\b`).test(line);
                            if ((isInsideString(line, pos, fileEntry.language) || inMultilineString(i, pos)) &&
                                !(fileEntry.language === 'python' && classKindNames.has(name)) &&
                                !rustAttributePath) continue;
                            // Property/field access (preceded by '.'), not a
                            // call: resolve the RECEIVER (fix #216, express-
                            // measured false-dead — `app.all(route, user.load)`
                            // is a callback reference to user.js's load, and
                            // deleting it breaks the route).
                            //   - import-bound module receiver → usage scoped
                            //     to the module's resolved file
                            //   - this/self/cls receiver → usage scoped to the
                            //     same file (same-class member reference)
                            //   - any other receiver (local object literal,
                            //     instance) → NOT a usage of a standalone
                            //     symbol (fix #123: `Primitives.Separator` has
                            //     its own key; must not keep the export alive)
                            let dottedScope;
                            if (pos > 0 && line[pos - 1] === '.' &&
                                (pos + nameLen >= line.length || line[pos + nameLen] !== '(')) {
                                // Bare dotted DECORATOR application (@bus.subscribe,
                                // @a.b.helper) executes at import time — always a
                                // usage, whatever the receiver is (fix #243,
                                // FALSE-DEAD: deleting @bus.subscribe's subscribe
                                // breaks the module at import; the receiver `bus`
                                // is a local instance, not an import binding).
                                const before = line.slice(0, pos);
                                const atIdx = before.lastIndexOf('@');
                                const isDecoratorRef = atIdx !== -1 &&
                                    /^[\w$.]*$/.test(before.slice(atIdx + 1)) &&
                                    before.slice(0, atIdx).trim() === '';
                                let r = pos - 2;
                                while (r >= 0 && /[\w$]/.test(line[r])) r--;
                                const receiver = line.slice(r + 1, pos - 1);
                                // A CHAINED receiver (`z.string().email().isEmail`)
                                // extracts as empty — for accessor-kind names
                                // that read is still the consumption form, so
                                // the #247 unscoped fallback below must get
                                // its chance (zod-measured false-dead: eight
                                // v3 getters whose only references are
                                // chained reads; the empty-receiver drop
                                // fired before the accessor exemption).
                                if (!receiver && !isDecoratorRef &&
                                    !memberReferenceNames.has(name) &&
                                    !accessorNames.has(name)) continue;
                                // Unknown/chained receivers are unresolved,
                                // not negative evidence. Keep the reference
                                // unscoped so method values and nested static
                                // paths cannot produce false deletion claims.
                                if (['this', 'self', 'cls'].includes(receiver)) {
                                    // An inherited member may live in another
                                    // file; same-file scoping drops exactly the
                                    // base definition this syntax consumes.
                                    dottedScope = undefined;
                                } else {
                                    // The receiver is a binding's local name
                                    // (fix #424: `from pkg import sub as x`).
                                    const binding = (fileEntry.importBindings || [])
                                        .find(b => (b.alias || b.name) === receiver);
                                    let resolved;
                                    if (binding && fileEntry.moduleResolved) {
                                        // `from . import types` binds the
                                        // concrete `.types` submodule even
                                        // though the import record's module is
                                        // the package (`.`). Graph building
                                        // records both resolutions. Prefer the
                                        // composed submodule so qualified type
                                        // and value references are attributed
                                        // to the file that actually owns them.
                                        const mod = String(binding.module);
                                        const submodule = mod.endsWith('.')
                                            ? mod + binding.name : mod + '.' + binding.name;
                                        resolved = fileEntry.moduleResolved[submodule] ||
                                            fileEntry.moduleResolved[mod];
                                    }
                                    if (resolved) {
                                        dottedScope = resolved;
                                    } else if (!isDecoratorRef &&
                                        !memberReferenceNames.has(name) &&
                                        !accessorNames.has(name)) {
                                        continue;
                                    }
                                    // decorator with unresolvable receiver, or
                                    // an attribute read of an ACCESSOR-kind
                                    // name (fix #247 — the read IS how
                                    // getters/properties are consumed): keep
                                    // the usage UNSCOPED (conservative —
                                    // keeps every same-name symbol alive)
                                }
                            }
                            // Skip object literal key: name followed by ':' (not '::' for Rust paths).
                            // A DOTTED access is never a literal key — object keys are bare
                            // (fix #247, eval-measured: Python's block colon made
                            // `if merge_url.is_relative_url:` read as a key, dropping the
                            // property's only consumption).
                            // Python is exempt entirely (fix #253a): it has NO
                            // bare-identifier-key syntax where the name is not
                            // an expression — dict keys are expressions, and
                            // `except Foo:` / `-> Foo:` / `while Foo:` are all
                            // real usages the skip was dropping. `case Foo:`
                            // (switch/match) is likewise an expression usage in
                            // every language.
                            const afterChar = pos + nameLen < line.length ? line[pos + nameLen] : '';
                            const afterChar2 = pos + nameLen + 1 < line.length ? line[pos + nameLen + 1] : '';
                            if (afterChar === ':' && afterChar2 !== ':' &&
                                fileEntry.language !== 'python' &&
                                !(pos > 0 && line[pos - 1] === '.') &&
                                !/(^|[^\w$])case\s+$/.test(line.slice(0, pos))) continue;
                            // Valid reference found
                            if (!usageIndex.has(name)) usageIndex.set(name, []);
                            usageIndex.get(name).push({
                                file: filePath,
                                line: i + 1,
                                relativePath: fileEntry.relativePath,
                                ...(dottedScope && { dottedScope })
                            });
                            break; // one match per line is enough for deadcode
                        }
                    }
                }
            } catch { /* skip unreadable files */ }
        }
    }

    for (const [name, symbols] of namedSymbols) {
        if (onlyNames && !onlyNames.has(name)) continue;
        // A name-level withdrawal: no declaration of this name is claimed.
        // The audit skips the name; an assessment still walks the chain so
        // a more specific reason (the name has callers) is reported first.
        const withdrawn = coverage.claimsWithdrawn ? 'unsearchable-source'
            : literalReflectionNames.has(name) ? 'reflection'
                : macroSuppressedNames.has(name) ? 'macro-reference'
                    : coverage.matchedNames.has(name) ? 'unanalyzed-occurrence' : null;
        if (withdrawn && !explain) continue;
        // Definition NAME lines of same-name def-kind symbols are
        // declarations, not usages — two never-called same-name methods used
        // to keep each other alive (fix #243: three unreferenced `delete`
        // methods invisible). nameLine only (never a decorated def's
        // startLine — a `@helper` decorator line IS a usage of the name).
        let sameNameDefLines = null;
        const defNameLines = () => {
            if (sameNameDefLines) return sameNameDefLines;
            sameNameDefLines = new Map();
            for (const other of symbols) {
                if (absent.has(other)) continue;
                if (!DEF_NAME_LINE_KINDS.has(other.type)) continue;
                const ln = other.nameLine ?? other.startLine;
                if (ln == null) continue;
                let set = sameNameDefLines.get(other.file);
                if (!set) { set = new Set(); sameNameDefLines.set(other.file, set); }
                set.add(ln);
            }
            return sameNameDefLines;
        };

        // Same-name definition BODY ranges — consulted only for names the
        // self-recursion carve-out (fix #253c) admitted: for those, a usage
        // inside a same-name def's own body is the recursion itself, never
        // outside liveness. Scoped to carve-out names so a sibling-method
        // call (`self.f()` from another method) keeps counting elsewhere.
        let sameNameDefRanges = null;
        const defRanges = () => {
            if (sameNameDefRanges) return sameNameDefRanges;
            sameNameDefRanges = new Map();
            for (const other of symbols) {
                if (absent.has(other)) continue;
                if (!DEF_NAME_LINE_KINDS.has(other.type)) continue;
                let arr = sameNameDefRanges.get(other.file);
                if (!arr) { arr = []; sameNameDefRanges.set(other.file, arr); }
                arr.push([other.startLine, other.endLine]);
            }
            return sameNameDefRanges;
        };

        for (const symbol of symbols) {
            // Skip non-audited types (callableTypes defined above)
            if (!auditTypeSet.has(symbol.type)) {
                withhold(symbol, 'kind-not-audited');
                continue;
            }

            // Named function expressions are consumed by their expression
            // position (argument / assigned value) — the enclosing call
            // executes them, and the name itself creates no deletable
            // surface (ECMA-262 body-only scope). Auditing them claims
            // callback handlers dead (`app.on('ready', function boot(){})`).
            if (symbol.bodyScopedName) {
                withhold(symbol, 'expression-scoped-name');
                continue;
            }
            // Generated by a project macro_rules! invocation (fix #374): the
            // definition is the macro's template or the invocation's
            // arguments, never a deletable declaration of its own.
            if (symbol.macroExpansion) {
                withhold(symbol, 'macro-generated');
                continue;
            }
            const fileEntry = fileEntryOf(symbol);
            const lang = fileEntry?.language;

            // Skip bundled/minified files (webpack bundles, build artifacts)
            if (fileEntry?.isBundled) {
                withhold(symbol, 'bundled-file');
                continue;
            }

            // These callable surfaces are invoked by syntax that never
            // contains their indexed name (`a < b`, `bag[i]`). A name-based
            // dead-code proof is impossible without compiler operator/indexer
            // binding, so they are outside this audit rather than false
            // deletion candidates.
            if (/^operator(?:\b|[^a-zA-Z0-9_$])/.test(symbol.name) ||
                symbol.name === 'this[]' ||
                ((lang === 'c' || lang === 'cpp') && symbol.name.startsWith('~'))) {
                withhold(symbol, 'operator-surface');
                continue;
            }

            // Rust procedural-macro runtime surfaces are invoked outside the
            // source call graph. PyO3 exposes every #[pymethods] member to
            // CPython and invokes #[pymodule_init] from generated module glue.
            if (lang === 'rust' && (symbol.modifiers || []).some(modifier =>
                modifier === 'pymethods' || modifier === 'pymodule_init')) {
                excludedRuntimeContract++;
                withhold(symbol, 'runtime-contract');
                continue;
            }

            // Skip test files unless requested
            if (!options.includeTests && isTestFile(symbol.relativePath, lang)) {
                withhold(symbol, 'test-file');
                continue;
            }

            // Apply file filter (scopes deadcode to matching files)
            if (options.file && !symbol.relativePath.includes(options.file)) {
                withhold(symbol, 'out-of-scope');
                continue;
            }

            // Apply exclude and in filters
            if ((options.exclude && options.exclude.length > 0) || options.in) {
                if (!index.matchesFilters(symbol.relativePath, { exclude: options.exclude, in: options.in })) {
                    withhold(symbol, 'out-of-scope');
                    continue;
                }
            }

            const mods = symbol.modifiers || [];

            // Ambient declaration files are never dead CODE (fix #267,
            // zustand-measured: `interface ImportMeta` in src/types.d.ts —
            // global lib merging UCN cannot see). TypeScript declaration
            // files and Python stubs describe other implementations.
            if (langTraits(lang)?.declarationFilePattern?.test(symbol.relativePath)) {
                withhold(symbol, 'ambient-declaration');
                continue;
            }
            // The same holds for a `declare global` / `declare module 'x'`
            // block in a source file (fix #423): its declarations merge
            // with declarations outside the project, whose readers UCN
            // cannot see (`interface Window`, a library's `Register`).
            if (symbol.ambientAugmentation) {
                withhold(symbol, 'ambient-declaration');
                continue;
            }

            // Language-specific entry points (called by runtime/test runner, not user code)
            // Each language module declares its own isEntryPoint() rules.
            const langModule = getLanguageAdapter(lang);
            if (langModule.isEntryPoint?.(symbol)) {
                withhold(symbol, 'entry-point');
                continue;
            }
            // A constructor participates in the type's allocation protocol,
            // including reflective/framework construction and the implicit
            // initializer that deleting it may introduce. A zero name count
            // cannot establish that this declaration is independently dead.
            // Ordinary methods with a constructor-like name remain auditable.
            // Counted apart from runtime callbacks (fix #421): the type is
            // audited instead, its constructors are not claims of their own.
            if (symbol.type === 'constructor' ||
                (symbol.className && !classAuditSet.has(symbol.type) &&
                    langTraits(lang)?.constructorProtocol?.initializer === name)) {
                excludedConstructors++;
                withhold(symbol, 'constructor');
                continue;
            }
            // Members the runtime/compiler invokes by name (trait
            // languageProtocolMember): Java serialization callbacks on
            // Serializable types, Python Enum hooks on Enum subclasses, C#
            // pattern-bound members, JS toJSON/then/[Symbol.*] (fix #363).
            // An absent member that cannot be placed in one owner type
            // cannot have its contracts checked: no claim, and no guess.
            if (absent.has(symbol) && anchored.get(symbol) === null) {
                withhold(symbol, 'owner-ambiguous');
                continue;
            }
            if (standing(symbol, lang)
                ? standing(symbol, lang).runtimeContract
                : protocolMemberOf(index, symbol) || protocolTypeOf(index, symbol)) {
                excludedRuntimeContract++;
                withhold(symbol, 'runtime-contract');
                continue;
            }

            // Explicit interface implementations are compiler-required and
            // are normally invoked only through the interface, so a name scan
            // cannot observe their liveness. Removing one breaks the type's
            // contract (CS0535); classify it with other external contracts.
            if (lang === 'csharp' && symbol.explicitInterface) {
                excludedExternalContract++;
                withhold(symbol, 'external-contract');
                continue;
            }

            // Framework entry point detection — excluded by default to reduce noise
            // Detects decorator/annotation patterns (Python, Java, Rust, JS/TS) and
            // call-pattern-based registration (Express routes, Gin handlers, etc.)
            // These functions are invoked by frameworks, not by user code.
            const hasFrameworkEntrypoint = isFrameworkEntrypoint(symbol, index);
            const hasDecoratorMetadata = hasUnknownRegistrationDecorator(symbol, index);
            if (lang === 'python' && packagingEntrypoints.some(entry => entry.unknown || runtimeTargetReaches(index, symbol, entry.target))) {
                withhold(symbol, 'runtime-entrypoint');
                continue;
            }

            if (langTraits(lang)?.reflectionApi?.pythonBindingIdentity && symbol.registrationUnknown === false &&
                (symbol.decorators || []).length && pythonProjectIdentityAffected(index, 'builtins.*')) {
                excludedDecorated++;
                withhold(symbol, 'builtin-namespace-effect');
                continue;
            }

            // Unknown decorators are conservative runtime-registration
            // boundaries. A decorator necessarily consumes/replaces the
            // callable, and framework registries commonly invoke it without
            // a textual name reference. The curated detector adds labels,
            // but must never be the safety boundary for deletion claims.
            if ((hasFrameworkEntrypoint || hasDecoratorMetadata) &&
                !options.includeDecorated) {
                excludedDecorated++;
                withhold(symbol, 'registered');
                continue;
            }

            // The caller graph retains source spellings. Python can bind a
            // different written identifier to this runtime name via NFKC;
            // until that graph models the equivalence, do not clear it. The
            // inventory is AST-only and shared by every symbol in this op.
            if (langTraits(lang)?.reflectionApi?.pythonBindingIdentity &&
                (pythonSourceName(symbol.name) !== symbol.name ||
                 (symbol.runtimeOwnerPath || [symbol.className]).filter(Boolean)
                     .some(owner => pythonSourceName(owner) !== owner) ||
                 pythonNormalizedNames(index).has(pythonSourceName(symbol.name)))) {
                withhold(symbol, 'identifier-normalization');
                continue;
            }

            const isExported = symbolIsExported(index, symbol, fileEntry);

            // `target.onmessage = function ...` / `target.onopen = (...) =>`
            // is itself the runtime registration. The assigned function has
            // no free name that could produce a later usage record, so a zero
            // name count is not deletion evidence. CommonJS export assignments
            // use the same syntax shape but remain auditable when the caller
            // explicitly enables exported-surface review.
            if (symbol.memberAssigned && !symbol.registryMember && !isExported) {
                excludedRuntimeContract++;
                withhold(symbol, 'runtime-contract');
                continue;
            }

            // Skip exported unless requested
            // POLICY, not fact: an exported symbol may have consumers outside
            // the repository. A library keeps it out of the audit; a project
            // declared an application, or --include-exported, audits it.
            // `isExported` stays the fact other shields read (above).
            if (downstreamExposureBlocks(index, isExported || possiblePythonExport(symbol, fileEntry), options)) {
                if (isExported) excludedExported++;
                withhold(symbol, isExported ? 'downstream-exposure' : 'python-exports-dynamic');
                continue;
            }

            // Fast path: name has call sites in callee index → definitely used → not dead
            // (unless every site is the name's own recursion — fix #253c).
            if (index.calleeIndex.has(name) && !selfRecursiveNames.has(name)) {
                withhold(symbol, 'has-callers');
                continue;
            }
            // Class-kind claims (fix #253a): a class whose member the runtime
            // or a framework invokes is live with zero textual references of
            // the class NAME — `class Main { public static void main }`,
            // a class with @app.route methods. Deleting the class deletes the
            // entry point. Framework-registered members follow the same
            // --include-decorated reveal as directly decorated symbols.
            if (classAuditSet.has(symbol.type)) {
                const members = (fileEntry?.symbols || []).filter(s =>
                    s !== symbol && s.className === name);
                // A type reached only through one of its members is still
                // live. This is the normal invocation form for C# extension
                // containers and other static helper types.
                if (members.some(m => index.calleeIndex.has(m.name)) &&
                    !(memberCallsUnproven && memberCallsUnproven.has(name))) {
                    withhold(symbol, 'member-in-use', explain && {
                        members: members.filter(m => index.calleeIndex.has(m.name)).map(m => m.name),
                    });
                    continue;
                }
                if (members.some(m => langModule.isEntryPoint?.(m))) {
                    withhold(symbol, 'entry-point');
                    continue;
                }
                if (members.some(m => isFrameworkEntrypoint(m, index) ||
                    hasUnknownRegistrationDecorator(m, index))) {
                    if (!options.includeDecorated) {
                        excludedDecorated++;
                        withhold(symbol, 'registered');
                        continue;
                    }
                }
            }

            // Slow path: check AST-based usage index for remaining names
            const allUsages = usageIndex.get(name) || [];

            // Filter out usages that are at the definition location
            // nameLine: when decorators/annotations are present, startLine is the decorator line
            // but the name identifier is on a different line (nameLine). Check both.
            // Dotted usages (fix #216) are scoped to the file their receiver
            // resolves to — `user.load` keeps user.js's load alive, never an
            // unrelated module's same-name symbol.
            let nonDefUsages = allUsages.filter(u =>
                // (an absent declaration has no definition site in this text)
                !(!absent.has(symbol) && u.file === symbol.file &&
                    (u.line === symbol.startLine || u.line === symbol.nameLine)) &&
                !(defNameLines().get(u.file)?.has(u.line)) &&
                // Self-recursion carve-out names (fix #253c): a reference
                // inside a same-name def's own body is the recursion itself.
                !(selfRecursiveNames.has(name) &&
                    lineInRanges(u.line, defRanges().get(u.file) || [])) &&
                (!u.dottedScope ||
                    (u.dottedScope === 'same-file'
                        ? u.file === symbol.file
                        // Directory-scoped packages (Go): the import binds the
                        // package DIRECTORY, so the resolved module file may
                        // be any sibling of the symbol's file (fix #253,
                        // grpc-go-measured false-dead: the only usages of
                        // `internal.EnforceSubConnEmbedding` resolved to a
                        // sibling of internal/internal.go and were dropped).
                        : (u.dottedScope === symbol.relativePath ||
                            (langTraits(lang)?.packageScope === 'directory' &&
                                pathDirname(u.dottedScope) === pathDirname(symbol.relativePath)))))
            );

            // For exported symbols in --include-exported mode, also filter out export-site
            // references (e.g., `module.exports = { helperC }` or `export { helperC }`).
            // These are just re-statements of the export, not actual consumption.
            // AST ranges, not line prefixes (fix #247): a multi-line
            // `export { a,\n b }` block's continuation lines counted as
            // consumption, silently hiding every symbol exported that way.
            if (isExported && !downstreamExposureBlocks(index, isExported, options)) {
                nonDefUsages = nonDefUsages.filter(u => {
                    if (u.file !== symbol.file) return true; // cross-file usage always counts
                    const ranges = exportSiteRanges(u.file);
                    return !lineInRanges(u.line, ranges);
                });
            }

            // Total includes all usage types (calls, references, callbacks, re-exports)
            const totalUsages = nonDefUsages.length;

            if (totalUsages > 0) withhold(symbol, 'has-usages', explain && { usages: nonDefUsages });
            if (totalUsages === 0) {
                // A name-level withdrawal applies to every declaration the
                // chain did not already explain (assessment only: the audit
                // skipped this name before the chain).
                if (withdrawn) {
                    withhold(symbol, withdrawn);
                    continue;
                }
                // External-contract override: the method may be invoked through
                // an out-of-tree base class UCN can't index (deadcode analog of
                // fix #210). A zero usage count is not evidence of deadness.
                // Hidden by default; revealed under --include-exported, since
                // it is external-reachable surface, not internal dead code.
                // Class-kind claims (fix #253a) get the same shield when the
                // class itself EXTENDS an unresolved base: frameworks discover
                // such subclasses non-textually (django `Command(BaseCommand)`
                // by module path, pytest plugins by registration) — zero
                // in-project references is not evidence of deadness there.
                const isExternalContract = standing(symbol, lang)
                    ? standing(symbol, lang).externalContract
                    : (classAuditSet.has(symbol.type)
                        ? _heritageReachesExternalBase(index, symbol, lang, false)
                        : overridesOutOfTreeBase(index, symbol) ||
                            typedLiteralExternalMember(index, symbol) ||
                            implicitStandardContract(symbol, lang));
                if (isExternalContract && !options.includeExported) {
                    excludedExternalContract++;
                    withhold(symbol, 'external-contract');
                    continue;
                }
                // Held in place by a contract of the project itself: the
                // implementation a type owes to an interface, abstract class
                // or trait, a member a descendant declares it overrides, or
                // a member that lets its type stand in for a project
                // interface or protocol by shape. A fact about the
                // declaration, so no flag reveals it.
                const projectContract = standing(symbol, lang)
                    ? standing(symbol, lang).projectContract
                    : requiredByProjectContract(index, symbol);
                if (projectContract) {
                    excludedRequiredSlot++;
                    withhold(symbol, projectContract);
                    continue;
                }
                // Collect decorators/annotations for hint display
                // Python: symbol.decorators (e.g., ['app.route("/path")', 'login_required'])
                // Java/Rust/Go: symbol.modifiers may contain annotations (e.g., 'bean', 'scheduled')
                const decorators = symbol.decorators || [];
                // For Java, extract annotation-like modifiers
                const javaKw = new Set(['public', 'private', 'protected', 'static', 'final', 'abstract', 'synchronized', 'native', 'default']);
                const annotations = lang === 'java'
                    ? mods.filter(m => !javaKw.has(m))
                    : [];

                // Interface/trait member declarations are contract surface, not
                // executable code: "unreferenced" is true, but deleting one
                // changes the API contract rather than removing dead logic (Go
                // marker interfaces exist SOLELY as uncallable declarations —
                // grpc-go-measured: its entire default deadcode output was this
                // family). Label so the claim self-explains (fix #211). Only
                // body-less declarations qualify — Java `default` and Rust
                // default-bodied trait methods are executable code, detected
                // generically by a brace in the member's source range.
                const declaredOn = (() => {
                    if (!symbol.className) return null;
                    const enclosing = (index.symbols.get(symbol.className) || []).find(c =>
                        c.file === symbol.file && (c.type === 'interface' || c.type === 'trait'));
                    if (!enclosing) return null;
                    try {
                        const content = index._readFile(symbol.file);
                        const range = content.split('\n').slice(symbol.startLine - 1, symbol.endLine).join('\n');
                        if (range.includes('{')) return null;
                    } catch { return null; }
                    return { kind: enclosing.type, name: symbol.className };
                })();

                // Object-literal registry members invoked through
                // `registry[key]()` have no statically named call edge. The
                // parser records their owning registry, so a matching
                // computed receiver is positive evidence that "unused" is
                // unsafe. Hide them from candidates and report the exclusion.
                const dynamicallyDispatched = symbol.registryMember &&
                    symbol.registryContainer &&
                    computedDispatchReceivers.has(symbol.registryContainer);
                if (dynamicallyDispatched) {
                    excludedDynamicDispatch++;
                    withhold(symbol, 'dynamic-dispatch');
                    continue;
                }

                // Reflection by name pattern (fix #363): a reflective access
                // whose name is built from literal fragments around a runtime
                // part (`getattr(self, "_get_%s_permissions" % src)`) can
                // reach every member the pattern spells on a receiver that may
                // hold this class. That is a runtime use, not deadness.
                const reflected = reflectionPatternReferences(index, symbol);
                if (reflected.length > 0) {
                    const first = reflected[0];
                    const pattern = first.site.receiver?.kind === 'module'
                        ? `${first.pattern}\u0000${first.relativePath}` : first.pattern;
                    reflectionWithheldByPattern.set(pattern,
                        (reflectionWithheldByPattern.get(pattern) || 0) + 1);
                    reflectionInfo.withheld++;
                    withhold(symbol, 'reflection');
                    continue;
                }

                // A table may feed a dynamic reflection site through a loop
                // or helper. Withhold exact same-file literal spellings,
                // conservatively: this is possible dispatch, not proven flow.
                if (dynamicReflectionFiles.has(symbol.file)) {
                    if (!reflectionTables.has(symbol.file)) {
                        const source = index._readFile(symbol.file);
                        const tree = index._getParsedTree(symbol.file, source,
                            index.files.get(symbol.file).language);
                        reflectionTables.set(symbol.file, reflectionLiteralNames(tree));
                    }
                    const line = reflectionTables.get(symbol.file).get(symbol.name);
                    if (line) {
                        reflectionInfo.withheldByTable.push({ name: symbol.name,
                            file: symbol.relativePath, line, startLine: symbol.startLine,
                            reason: 'literal-name-near-dynamic-reflection' });
                        withhold(symbol, 'reflection');
                        continue;
                    }
                }

                results.push({
                    name: symbol.name,
                    type: symbol.type,
                    file: symbol.relativePath,
                    startLine: symbol.startLine,
                    endLine: symbol.endLine,
                    // Two dead constructors in one file rendered identically
                    // without their class (fix #247).
                    ...(symbol.className && { className: symbol.className }),
                    isExported,
                    usageCount: 0,
                    // The name's only references are its own recursion
                    // (fix #253c) — say so, the reader will see call sites.
                    ...(selfRecursiveNames.has(name) && { selfRecursive: true }),
                    ...(decorators.length > 0 && { decorators }),
                    ...(annotations.length > 0 && { annotations }),
                    ...(declaredOn && { declaredOn }),
                    ...(isExternalContract && { externalContract: true })
                });
                if (explain) explain(symbol, 'claimed', results[results.length - 1]);
            }
        }
    }

    // Sort by file then line
    results.sort((a, b) => {
        if (a.file !== b.file) return codeUnitCompare(a.file, b.file);
        return a.startLine - b.startLine;
    });

    // Attach exclusion counts as array properties (backwards-compatible)
    results.excludedDecorated = excludedDecorated;
    results.excludedExported = excludedExported;
    results.excludedExternalContract = excludedExternalContract;
    results.excludedRuntimeContract = excludedRuntimeContract;
    results.excludedConstructors = excludedConstructors;
    results.excludedDynamicDispatch = excludedDynamicDispatch;
    results.excludedRequiredSlot = excludedRequiredSlot;
    results.computedDispatch = computedDispatchInfo;
    reflectionInfo.withheldByTable.sort((a, b) => codeUnitCompare(a.file, b.file) ||
        a.startLine - b.startLine || codeUnitCompare(a.name, b.name));
    reflectionInfo.withheldByPattern = [...reflectionWithheldByPattern]
        .map(([key, count]) => {
            const [pattern, namespaceOf] = key.split('\u0000');
            return { pattern, count, ...(namespaceOf && { namespaceOf }) };
        })
        .sort((a, b) => b.count - a.count || codeUnitCompare(a.pattern, b.pattern));
    results.reflection = reflectionInfo;
    if (macroPaste.sites > 0 || macroPaste.blind?.count > 0 || macroPaste.withheld > 0) {
        results.macroPaste = macroPaste;
    }
    // Project macro_rules! invocations that could not be expanded (fix #374).
    if ([...index.files.values()].some(fe => fe.rustMacroExpansion?.blind)) {
        const { rustMacroExpansionSummary } = require('./rust-macro-expansion');
        const summary = rustMacroExpansionSummary(index);
        if (summary.blind.count > 0) results.macroRulesBlind = summary.blind;
    }
    results.coverage = {
        complete: coverage.complete,
        claimsWithdrawn: coverage.claimsWithdrawn,
        suppressedMatched: coverage.suppressedMatched,
        files: coverage.files,
        unreadableFiles: coverage.unreadableFiles,
        reasons: coverage.reasons,
        parseRecoveries: coverage.parseRecoveries,
    };
    // The Python public-surface rule is an exposure rule: it shields nothing
    // in a project declared an application.
    results.projectKind = projectKind(index);
    let implicit = 0, dynamic = 0;
    for (const entry of index.files.values()) {
        if (entry.language !== 'python') continue;
        if (entry.apiVisibility?.names === null) dynamic++;
        if (entry.apiVisibility?.names === undefined && results.projectKind !== 'application' &&
            isPythonPackageFile(index, entry)) implicit++;
    }
    results.pythonImplicitExportFiles = implicit;
    if (dynamic) results.pythonDynamicExportFiles = dynamic;

    return results;
    } finally { index._endOp(); }
}

module.exports = { buildUsageIndex, deadcode, nameOnlySelfRecursive, contractFactsOf, DEF_NAME_LINE_KINDS };
