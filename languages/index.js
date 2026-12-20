/**
 * languages/index.js - Language registry and detection
 *
 * Manages language parsers and provides extension-based detection.
 */

const path = require('path');
const { UcnError } = require('../core/errors');
const { createLanguageAdapter } = require('./adapter');

// Modules read lazily (load cycles), each resolved once: a require() per
// call in hot paths was measurable (fix #436).
let lazyJavaUnicodeModuleCache = null;
const lazyJavaUnicodeModule = () => lazyJavaUnicodeModuleCache || (lazyJavaUnicodeModuleCache = require('./java-unicode'));

// Lazy-loaded tree-sitter
let TreeSitter = null;

// Cached parser instances
const parsers = {};
const adapters = {};

// Shared trait presets for languages with the same type-system characteristics
/**
 * Build a `languageProtocolMember` predicate from rules (fix #360, #363).
 * A rule names members the language runtime or compiler invokes BY NAME:
 *   { pattern | names, member?: true, owners?: [bare type names] }
 * `member` restricts it to class members; `owners` restricts it to classes
 * whose heritage reaches one of those out-of-project types (Enum hooks on
 * Enum subclasses only). The predicate takes (name, ctx) with ctx
 * { isMember, derivesFrom(ownerNames) }; without derivesFrom an owner-gated
 * rule never matches.
 */
function protocolMembers(rules) {
    return (name, ctx = {}) => {
        let possible = false;
        for (const rule of rules) {
            const named = rule.pattern ? rule.pattern.test(name) : rule.names.includes(name);
            if (!named) continue;
            if (rule.member && ctx.isMember === false) continue;
            // A member type alias (fix #427: `typedef int& reference;`).
            if (rule.typeMember && !ctx.isTypeMember) continue;
            if (!rule.typeMember && ctx.isTypeMember) continue;
            // Owner kinds the runtime exempts from the protocol (fix #392:
            // Java enum constants serialize by name and ignore the callbacks).
            if (rule.exceptOwnerKinds && typeof ctx.ownerKinds === 'function' &&
                ctx.ownerKinds().some(kind => rule.exceptOwnerKinds.includes(kind))) continue;
            if (!rule.owners) return 'definite';
            if (typeof ctx.derivesFrom === 'function' && ctx.derivesFrom(rule.owners)) return 'definite';
            // An owner whose heritage leaves the project through another
            // out-of-project supertype may still derive from the contract
            // (fix #389: `extends IOException` is Serializable through the
            // JDK): possible, when the member has the protocol's shape.
            const via = rule.possibleViaExternal;
            if (via && typeof ctx.externalSupertypes === 'function' &&
                ctx.externalSupertypes().some(type => !via.except.includes(type)) &&
                (!via.shape || via.shape(name, ctx))) possible = true;
        }
        return possible ? 'possible' : false;
    };
}

/**
 * Build a `languageProtocolType` predicate from rules (fix #380): types the
 * compiler references by their full name when a language feature appears
 * (C# `init` lowers to `System.Runtime.CompilerServices.IsExternalInit`).
 * A project declaration of such a type in that namespace is used exactly
 * when the project uses the feature. `ctx.hasFeature(name)` answers from the
 * parser's per-file `languageFeatures`.
 */
function protocolTypes(rules) {
    return (name, ctx = {}) => rules.some(rule => rule.names.includes(name) &&
        (ctx.namespace || '') === rule.namespace &&
        typeof ctx.hasFeature === 'function' && rule.features.some(feature => ctx.hasFeature(feature)));
}

/**
 * The shape the Java serialization runtime looks for (fix #389): instance
 * methods `writeObject(ObjectOutputStream)` / `readObject(ObjectInputStream)`,
 * `readResolve()` / `writeReplace()` / `readObjectNoData()` without
 * parameters, static fields `serialVersionUID` and `serialPersistentFields`.
 */
function javaSerializationShape(name, ctx) {
    const modifiers = ctx.modifiers || [];
    if (name === 'serialVersionUID' || name === 'serialPersistentFields') {
        return ctx.isField === true && modifiers.includes('static');
    }
    if (ctx.isField || modifiers.includes('static')) return false;
    const params = ctx.paramTypes;
    if (!Array.isArray(params)) return true;
    if (name === 'writeObject' || name === 'readObject') {
        const stream = name === 'writeObject' ? 'ObjectOutputStream' : 'ObjectInputStream';
        return params.length === 1 && (!params[0] || params[0] === stream);
    }
    return params.length === 0;
}

// java.lang types that do not implement java.io.Serializable (JDK API):
// an unqualified supertype spelled like one of these, and not imported
// from elsewhere, carries no serialization contract.
const JAVA_LANG_NOT_SERIALIZABLE = ['Object', 'Runnable', 'AutoCloseable', 'Comparable', 'Iterable',
    'CharSequence', 'Cloneable', 'Appendable', 'Readable', 'Thread', 'ThreadGroup', 'ClassLoader',
    'ThreadLocal', 'InheritableThreadLocal', 'ClassValue', 'SecurityManager', 'Process', 'Record'];

// TypeScript: the syntax of a binding that holds a callable under a written
// type (trait `bindingCallInterface`).
const TS_BINDING_CALL_INTERFACE = Object.freeze({
    holders: ['variable_declarator', 'public_field_definition'],
    callables: ['arrow_function', 'function_expression', 'function'],
    // These expressions can reject a changed result even when the binding
    // has no annotation. They do not prove which results are admissible.
    checkedExpressions: ['satisfies_expression', 'as_expression', 'type_assertion'],
    annotation: 'type_annotation',
    functionTypes: ['function_type'],
    callSignatures: ['call_signature'],
    objectTypes: ['object_type', 'interface_body'],
    typeNames: ['type_identifier'],
    genericTypes: ['generic_type'],
    wrappers: ['parenthesized_type'],
    extendsClauses: ['extends_type_clause'],
    // Declaration node -> the field holding what it declares, and the
    // symbol kinds those declarations are indexed as.
    declarations: { interface_declaration: 'body', type_alias_declaration: 'value' },
    declarationKinds: ['interface', 'type'],
    // The return types a signature writes as a keyword (core/verify.js
    // `boundReturnType`), and whether a result expression is a value of
    // one by its syntax alone (core/change-kinds.js `boundReturnOf`).
    keywordTypes: ['predefined_type'],
    resultFits: tsResultFits,
});

/**
 * Is every value `node` can have a value of the keyword type, whatever the
 * names in it denote? A function type returning `unknown`, `any` or `void`
 * accepts any result (a `return` with no value and a body that falls off
 * its end included). `node` null: a `return` with no value.
 */
function tsResultFits(node, keyword) {
    if (['unknown', 'any', 'void'].includes(keyword)) return true;
    while (node && node.type === 'parenthesized_expression' && node.namedChildCount === 1) node = node.namedChild(0);
    if (!node) return false;
    const operator = node.childForFieldName('operator')?.text;
    const numeric = candidate => candidate?.type === 'number' && !/n$/i.test(candidate.text);
    switch (keyword) {
        case 'string':
            if (node.type === 'string' || node.type === 'template_string') return true;
            if (node.type === 'unary_expression') return operator === 'typeof';
            // A `+` with a string operand concatenates.
            return node.type === 'binary_expression' && operator === '+' &&
                (tsResultFits(node.childForFieldName('left'), 'string') ||
                    tsResultFits(node.childForFieldName('right'), 'string'));
        case 'number':
            // A bigint literal (`1n`) is no number.
            if (numeric(node)) return true;
            return node.type === 'unary_expression' && ['-', '+'].includes(operator) &&
                numeric(node.childForFieldName('argument'));
        case 'boolean':
            if (node.type === 'true' || node.type === 'false') return true;
            if (node.type === 'unary_expression') return operator === '!';
            return node.type === 'binary_expression' &&
                ['===', '!==', '==', '!=', '<', '>', '<=', '>=', 'instanceof', 'in'].includes(operator);
        default:
            return false;
    }
}

// An initializer before a required slot still needs a position. Only
// strengthen that lower bound for known required types. A named or
// compound type could include void, and a rest type may require slots
// even when its spelling ends in [] (e.g. [number] & number[]).
const TS_REQUIRED_TYPES = new Set(['number', 'string', 'boolean', 'bigint', 'symbol', 'object',
    'never', 'null', 'undefined']);
const TS_ARRAY_RESTS = new Set(['number[]', 'string[]', 'boolean[]', 'bigint[]', 'symbol[]',
    'object[]', 'unknown[]', 'any[]', 'never[]', 'null[]', 'undefined[]', 'void[]']);

function tsMinimumArguments(parameters, rest) {
    const required = p => !p.optional && p.default === undefined;
    let count = parameters.length;
    while (count && !required(parameters[count - 1])) count--;
    if (!count) return 0;
    if (parameters[count - 1].type === 'void' && (!rest || TS_ARRAY_RESTS.has(rest.type))) {
        while (count && parameters[count - 1].type === 'void') count--;
    }
    if (!count || TS_REQUIRED_TYPES.has(parameters[count - 1].type)) return count;
    return Math.min(count, parameters.filter(required).length);
}

const STRUCTURAL_TRAITS = {
    typeSystem: 'structural',
    // How a callable's return contract can come from its body instead of its
    // header. 'unannotated': a callable with no return annotation takes the
    // type its body returns; 'placeholder': a written placeholder type is
    // deduced from the body; 'opaque': a declared opaque type still exposes
    // properties of the concrete value. Empty: the header is the contract.
    inferredReturnForms: ['unannotated'],
    // Callable kinds a body statement alone selects, with no header change.
    callableKindFromBody: [],
    // A write on the instance can replace an inherited method with a
    // callable value, including a wrapper of the previous method.
    instanceAttributesShadowMethods: true,
    // An external type can supply an inherent method before a project
    // trait implementation at the same receiver probe step.
    inherentMethodsPrecedeTraitImpls: false,
    // Field access follows proven dereference wrappers on a return value.
    derefFieldAccess: false,
    // Whether importing a module runs its top-level code when the importer
    // loads (JS/TS/HTML scripts, Python): only then is an import cycle an
    // import-time cycle (fix #433).
    importsRunModules: true,
    // The receiver keyword whose member lookup starts at the enclosing
    // class's bases, skipping its own members (`super.m()`, Python
    // `super().m()`, C# `base.M()`), or null (fix #428).
    superReceiver: 'super',
    // The methods whose own receiver constructs their class (fix #434):
    // `new this(..)` in a static method, `new this.constructor(..)` in an
    // instance method. `binding` is the parser's 'class' or 'instance'.
    ownClassMethod: (method, binding) => binding === 'class' ? method.type === 'static' : method.type !== 'static',
    // Whether files without module syntax share one global scope (classic
    // scripts): their top-level declarations are globals (fix #434).
    scriptsShareGlobalScope: true,
    plainQueryTree: true,
    physicalCallTokenSyntax: true,
    scopeAlternativeBindings: false,
    nameReferenceFamily: 'js',
    discardIdentifierNames: [],
    staticValueImportSyntax: null,
    implicitEnumCaseLabels: false,
    valuePatternConstants: false,
    moduleValueLookup: false,
    typeArgumentValues: null,
    separateStaticStorage: true,
    valueScopes: null,
    // A type's identity is its declaring module (a source file or inline
    // module), not the directory (fix #384): two same-name types in two
    // modules of one directory are distinct (JS/TS, Python modules, Rust
    // modules). Go packages, Java packages, C# namespaces and C/C++
    // namespaces keep their own identity rules.
    moduleTypeIdentity: true,
    // Leading path segments that always name the language's own standard
    // library (fix #371): a type written under one of them (`std::fs::File`)
    // denotes an external type, never a same-name project type.
    standardPathRoots: [],
    // How an unqualified type name reaches a file beyond its own
    // declarations and single-name imports (fix #372): 'package-on-demand'
    // (Java: same package, then on-demand imports plus the implicit ones),
    // 'namespace-usings' (C#: enclosing namespaces, then using directives,
    // global usings and project-file <Using> items), or null.
    typeNameScoping: null,
    // The platform's generic types a language writes with a syntax of its
    // own: { nullable, tuple }, each the type's qualified name (C#:
    // `System.Nullable<T>` is `T?`). Two spellings of one type.
    platformTypeForms: null,
    typeNameSourceCanonical: null,
    typeNameOwnersAt: null,
    implementationOwnerSyntax: null,
    // Types every file imports on demand without writing it (Java java.lang,
    // JLS 7.3): { module, names }. A project type of the same name in another
    // package is visible only through an import.
    implicitTypeImport: null,
    methodCallInclusion: 'explicit',
    packageScope: 'file',
    hasReceiverPackageCalls: false,
    exportVisibility: 'keyword',
    hasDynamicImports: true,
    testDirs: [],
    // Whether the language supports default parameter values in function
    // signatures (JS/TS/Python: yes). Drives plan --add-param --default:
    // without them, every call site needs the new argument and the rendered
    // signature must not use `= value` syntax (Go/Java/Rust).
    hasDefaultParams: true,
    allMethodsVirtual: false,
    // A class member fills the slot of every supertype declaring that member
    // (an override of `A.m` in `D(A, B)` overrides `B.m` too), and a member a
    // class inherits implements its own interfaces' members (TS `class Impl
    // extends Base implements Bean`): plan's rename closure climbs from
    // every slot holder (fix #426). memberHidingModifier: the modifier of a
    // member that hides the inherited one instead (C# `new`).
    memberFillsSupertypeSlots: true,
    inheritedMemberFillsSlots: true,
    memberHidingModifier: null,
    virtualMemberModifiers: null,
    hasArityOverloads: false,
    minimumCallArguments: null,
    // Bounded literal proofs for changed project calls; absent means unknown.
    checkLiteralArguments: null,
    // What a checker requires of a call beyond the binding of its callee.
    // true: a call that binds one project declaration is available as it
    // is written. false: access, safety, exception or constraint rules can
    // still refuse it, and none of them is modeled.
    callAvailableByBinding: true,
    // What a checker makes of a parameter with no written type. null:
    // every parameter has one, or none is checked. Otherwise
    // { defaultTypes: the type a literal default gives the parameter, by
    // the literal's kind; openDefaults: defaults that leave it open;
    // resultFollowsArguments: an unannotated result is read again from
    // the arguments of each call }. A parameter with neither a type nor a
    // default takes any argument.
    untypedParameters: null,
    // (callee identifier node, index) => true when the bare name is shown
    // to have no binding where it is written: no local, enclosing or
    // module binding, no import that can supply it, no builtin. null: the
    // names a file can use are not all written in it.
    unboundCallee: null,
    // Where the value of a call a change wrote can go past the lines the
    // change wrote (fix #511, core/call-fit.js resultReach). null: what a
    // statement binds is not read, so a call whose value a statement uses
    // holds the check's verdict. Otherwise { assignmentDeclares: assigning
    // a bare name declares it in the callable (else the assignment writes
    // the binding the name already has), narrowing: { condition: a written
    // result type through which a call whose value is tested narrows the
    // names it is handed (a type predicate), statement: one through which
    // a call statement does (an assertion signature), unannotatedCondition:
    // a callee with parameters and no written result may narrow too (an
    // inferred predicate) }, receiversRetyped: a local's type can grow with
    // what a call of its method is handed (a TypeScript array declared
    // empty) }.
    callResultFlow: {
        assignmentDeclares: false,
        receiversRetyped: true,
        narrowing: { condition: /(?:^|[\s(])(?:this|[A-Za-z_$][\w$]*)\s+is\s/, statement: /^\s*asserts\s/, unannotatedCondition: true },
    },
    // What a call the change wrote does to what it is handed, beyond its
    // value (fix #511, core/call-fit.js callEffectsReach). null: nothing the
    // engine models. Otherwise any of { evolvingLocals: a local declared with
    // no written type and no value or an empty array takes its type from its
    // uses, so handing it to a call reaches its declaration;
    // argumentDeclarations: node types of an argument that declares a name
    // in the enclosing block (C# `out var`); handedValues: an argument or a
    // receiver handed by value is moved unless its written type copies, and
    // a local with no fixed type takes its type from its uses ({ borrowNodes,
    // copyTypes, fixedInitializers }) }.
    callEffects: { evolvingLocals: true },
    // true where the receiver is an ordinary first parameter named by
    // convention (`self`, `cls`): a function that is not a member takes
    // that parameter as an argument like any other.
    // Decorators that declare an overload of a name (the last segment of
    // the decorator's dotted name): the declarations so marked are one
    // call interface, and a call is counted against each of them
    // (core/verify.js). null: overloads are syntax, or the language has
    // none.
    overloadDecorators: null,
    receiverParameterByConvention: false,
    // Files that only declare what other files implement (Python stubs,
    // TypeScript ambient declarations): a checker reads a name's interface
    // there. null: the language has none.
    declarationFilePattern: null,
    // (index, declaration) => true when every decorator of the declaration
    // is shown, by the identity its binding resolves to, to register
    // nothing: it hands back the declaration or a wrapper and records it
    // nowhere. null: a decorator's identity is not resolved, so any
    // decorator may register what it decorates.
    decoratorsRegisterNothing: null,
    checkDirectiveComment: null,
    checkFileDirectiveComment: null,
    checkDirectiveTarget: null,
    checkDirectiveBarrier: null,
    checkTypedComment: null,
    userDefinedConversions: null,
    overloadPhases: null,
    overloadFileSymbols: false,
    inheritedOverloadSignatures: false,
    // Interface instance members join lookup after the superclass chain.
    interfaceMembersInMethodLookup: false,
    // Whether `from pkg import name` can bind a SUBMODULE file as a plain
    // name (fix #224). Python sets true: graph-build resolves the composed
    // dotted specifier and records it in moduleResolved, making the receiver
    // a module receiver at query time. JS from-imports bind values only.
    submoduleImports: false,
    // Class members are public unless marked otherwise (#name, _name,
    // `private`). An exported class therefore exposes its non-private methods
    // as public API — deadcode treats them as exported (fix #211). Languages
    // with explicit member visibility (Rust `pub`, Java `public` — already
    // captured as modifiers) or capitalization rules (Go) set false: there
    // the member's own marker decides.
    implicitlyPublicMembers: true,
    // Member names the language itself keeps private to the declaring class
    // (JS/TS `#x`; Python mangles `__x`): such a member never implements or
    // overrides a supertype's member. A leading `_` is a naming convention
    // only: Node stream hooks (`_transform`, `_flush`) and Python
    // `TextWrapper._handle_long_word` are members an outside base calls
    // (fix #397). Languages without the trait keep the conservative
    // underscore rule.
    privateMemberName: name => String(name).startsWith('#'),
    privateNameSyntax: { prefix: '#', renameSites: (...args) => require('./javascript').privateRenameSites(...args) },
    // A bare (receiver-less) name can never denote a METHOD here — JS/Python
    // methods are reached through their receiver; only a rebound alias could,
    // which is separate name-level evidence. Java sets true: `execute()`
    // inside a class means this.execute(), and static imports bind foreign
    // class methods to bare names (fix #220).
    bareCallReachesMethods: false,
    // A function declared in a function body is a binding of that body
    // (JS/TS function scope, fix #423; Python defs, fix #402): a bare name
    // outside the enclosing function never names it.
    nestedItemsBlockScoped: true,
    // Whether a declaration binds its name in its whole scope whatever its
    // position (JS/TS: function declarations hoist, `let`/`const`/`class`
    // names resolve statically; fix #423). Python binds names as statements
    // run, so a module-level reference sees only earlier bindings.
    staticModuleScope: true,
    // Where a bare (receiver-less) name can denote a class or enum MEMBER
    // value when bare names never reach methods (fix #420): 'declaration-body'
    // (JS/TS: only inside the enum or namespace declaring it), 'class-body'
    // (Python: directly in the class body, never in its methods), 'imports'
    // (Rust: enum variants a `use` brings in), 'none' (Go struct fields, C).
    // Imports in these languages never name a member either.
    bareValueMemberScope: 'declaration-body',
    // An enum member names a type of its own (TS literal enum member types:
    // `kind: Kind.Text` in an annotation reads the member, fix #431).
    enumMemberTypes: true,
    // A type path can name a field (`T::f` for a static member): Rust sets
    // false (fix #431).
    typePathReachesFields: true,
    // Classes whose synthesized initializer takes their fields as keyword
    // parameters (Python dataclasses, NamedTuple, TypedDict), or null.
    fieldInitializers: null,
    // A method-shaped call CAN reach a standalone function here: attribute
    // assignment rebinds functions onto objects (obj.print = print), so the
    // #218b gate routes such calls visible instead of excluding (fix #220).
    methodCallReachesFunctions: true,
    // Generic-parameter receivers can reach inherited/structural satisfiers
    // (see the nominal preset); only Rust closes dispatch over bound traits.
    genericBoundDispatchClosed: false,
    // Whether `Type(...)` constructs a class without a `new` token. Python
    // classes are ordinary callable objects; JS/TS classes require `new`.
    classesCallableWithoutNew: false,
    hasConstructors: true,
    fixedConstructorName: 'constructor',
    constructorArgumentNodes: { delegation: { nodeType: 'call_expression', argsField: 'arguments' } },
    functionalTypeConstruction: false,
    constructorInheritance: { order: 'single', classNodes: ['class_declaration', 'class'], headerNode: 'class_heritage' },
    // Methods whose result a context-manager statement binds (`with X() as
    // v` binds `X().__enter__()`), or null when the language has none.
    contextEnterMethods: null,
    implicitBaseConstruction: null,
    // Whether a constructor delegation is spelled by a keyword (`this(..)`,
    // `super(..)`, `base(..)`) rather than by the type's name (C++
    // mem-initializers): such a site holds no token a type rename edits
    // (fix #421).
    keywordConstructorDelegation: false,
    constructorUsesAreTypeReferences: false,
    packExpansionArguments: false,
    // Whether a call may pass more or fewer arguments than the callee
    // declares without error (JavaScript): argument count then never decides
    // which one callable runs. TypeScript reports the mismatch at compile time
    // and Python raises at run time, so there it stays evidence (fix #421).
    lenientCallArity: false,
    // A guarded trailing parameter merits review on omission. This never
    // changes binding, overload selection or the declaration's arity.
    guardedTrailingParameters: null,
    // Whether a decorator REPLACES the callable it decorates with its own
    // return value (Python/JS decorators, fix #364). What a decorated async
    // function's call returns is then decided by the decorator, not by the
    // `async` keyword. Attribute/annotation languages (C#, Java, Rust) only
    // attach metadata and set false.
    decoratorsWrapCallables: true,
    callableDecorators: null,
    // Runtime-provided global functions that return an awaitable (JS
    // `fetch`), audited by audit-async as bare calls (fix #364).
    knownAsyncGlobals: null,
    // Whether a plain assignment `x = v` inside a function declares a local
    // (Python, unless `global`/`nonlocal` names it). Elsewhere an undeclared
    // name is an outer variable or an implicit-this field, so an awaitable
    // stored there flows on (audit-async, fix #380).
    assignmentDeclaresLocal: false,
    // Whether a type's generic arity is part of its identity (C#: `Outcome`,
    // `Outcome<T>` and `Outcome<T1, T2>` are distinct types that coexist).
    // Java erases generics and TS/Rust/C++ cannot declare two same-name types
    // differing only in arity, so a written arity decides nothing there.
    // Drives arity-aware constructor, type-qualified and typed-receiver
    // resolution (fix #380).
    genericArityIsIdentity: false,
    // Whether a generic method's type arguments are inferred from its call
    // ARGUMENTS only (C#: a type parameter no parameter type mentions makes
    // the method inapplicable without explicit type arguments). Java infers
    // from the target type too; C++ templates are not overload-applicability
    // evidence here (fix #393).
    typeArgumentsFromArgumentsOnly: false,
    // Test functions the toolchain binds to a declared identifier by NAME
    // (fix #383): Go examples (GO_EXAMPLE_NAMES). Rust doc tests and
    // Java/C#/Python doc references are comment text, listed by plan as
    // text dependencies; no other language checks a test function's name
    // against a declaration.
    nameBoundTestFunctions: null,
    // Methods a type declares to satisfy a standard-library contract it
    // never names (interfaces satisfied implicitly): name -> parameter
    // count. A zero textual use of one is not evidence that it is unused.
    implicitStandardContracts: null,
    // Is this project type a contract a value can satisfy WITHOUT naming it
    // (assigned, passed or returned as the type with no implements clause)?
    // null: types are satisfied by declaration only, or the language has
    // its own model (Go's method sets). A type that satisfies such a
    // contract by its member names keeps the members the contract requires.
    structuralContract: null,
    // Can another file import ANY module-level name of a module, declared
    // or merely imported there, with no export syntax (Python)? Removing
    // such a name, an import included, takes it from its importers.
    moduleNamesImportable: false,
    // Is a directory importable as a package without its package file
    // (Python namespace packages)? Then deleting that file takes away the
    // names it declared, not the package.
    packageFileOptional: false,
    // Module-level names that let a module supply names it does not write
    // (Python: a module `__getattr__`, a rewritten package `__path__`). A
    // package that declares one cannot be shown to lack a submodule.
    moduleSupplyHooks: [],
    // Is a member's type whatever the class's methods assign to it (Python
    // instance attributes)? Then an assignment to a receiver member in any
    // method is part of the class's contract.
    memberTypesFromAssignments: false,
    // Does an async function's anonymous future expose properties of its
    // body to callers (Rust auto traits: Send, Sync)?
    asyncReturnIsOpaque: false,
    // Modifiers that let the compiler run a callable and hand callers its
    // VALUE (C++ constexpr/consteval, Rust `const fn`): the body is then
    // part of what a caller relies on. null: no such callables.
    compileTimeCallableMarkers: null,
    // Callable names the language supplies with no import and no
    // declaration (builtins, globals): a bare call of one always means
    // something. null: every callable name is declared or imported.
    ambientCallables: null,
    // Builtins among `ambientCallables` that never return (Python `exit`),
    // and global objects whose every member returns (`console`).
    ambientNeverCallables: null,
    ambientReturningNamespaces: null,
    // How a declaration says "a call of this never returns" (`never`,
    // `NoReturn`): a type checker ends the caller's path at a call of one,
    // and only at a declared one. []: the language has no such type; null:
    // no return contract is read from a body in this language.
    neverReturnTypes: null,
    // What the toolchain holds a body to through where its paths end
    // (core/change-kinds.js `pathEndsOf`): a missing result, a name read
    // where it is no longer narrowed or assigned. null: it rejects nothing
    // of the kind (no checker, or a warning only). Otherwise:
    //   calls               how a call can end a path: 'declared' (the
    //                       callee is declared never to return, so a callee
    //                       that is not read may be one), 'named' (only a
    //                       call of `neverCallables`), null (no call does);
    //   neverMacros,        macros the language defines as diverging, and
    //   returningMacros     as expressions that complete (any other macro
    //                       is not read);
    //   blockValues         a block's last expression is what it ends in;
    //   unitTypes,          written result types that accept falling off
    //   unitWhenUnwritten   the end, and whether no written type is one;
    //   unreachableRejected the toolchain rejects code that is not reached;
    //   neverAliases,       a written type name can stand for a never type;
    //   neverModules        the modules a never type that is a name (not a
    //                       keyword) is imported from.
    pathEnds: null,
    // Effects a retained line depends on in a changed body (core/body-effects.js).
    unusedLocalCheck: false,
    localCallRisks: null,
    scalarParameters: null,
    restrictedLineBreaks: false,
    equivalentCallContext: null,
    checkedCatchCheck: null,
    // What a call-shaped expression is when its callee names a declaration
    // that has no parameter list of its own, or null when the language
    // gives such a name no call form (core/verify.js `calledDeclarationShape`):
    //   positionalFields   { list, field }: the node holding a declaration's
    //                      positional fields and the field name of each; the
    //                      expression constructs the declaration with one
    //                      value per field (Rust tuple structs and variants);
    //   conversions        symbol kind -> [fewest, most] values: a type
    //                      of that kind applied to a value converts it
    //                      (Go `T(x)`, a C++ functional cast to an enum).
    calledDeclarations: null,
    // A callable held by a binding whose written type is its call interface
    // (`const run: Runner = async (a, b, c) => ..`): its call sites are
    // checked against that type, read where the project declares it, never
    // against the list the callable writes (core/verify.js
    // `bindingCallInterface`). The node types of the language's syntax:
    // the bindings (`holders`) and callable values, the annotation, inline
    // function types, call signatures and the declarations that hold them.
    // null: a binding's type is no call interface.
    bindingCallInterface: null,
    // The names a file binds to its own module object, read from its
    // syntax tree (CommonJS `exports`, `module.exports` and the locals
    // written into one assignment with them): a member assigned to one is
    // what importers of the module get under that name. The set's
    // `filledByCall` says the file also fills the module object by a call
    // or a computed member write, so not every name is read. null: the
    // language has no module object to assign members to (core/callers.js
    // `_moduleExposesName`, `_moduleExposesTarget`).
    moduleObjectNames: null,
    // `(index, filePath, call) => answer | null`: the module object a
    // call's receiver holds when the program loads it by path or by a
    // literal name (Python `importlib.util.module_from_spec` of a spec from
    // `spec_from_file_location`, `SourceFileLoader(..).load_module()`,
    // `importlib.import_module("m")`; JavaScript `require(p)` and `await
    // import(p)` of a path the import graph does not read), read from the
    // syntax tree (core/loaded-modules.js, fixes #507, #513). null: not read.
    loadedModule: null,
    // Can a type checker decide a condition from the names in it (Python:
    // `sys.version_info`, `sys.platform`, `TYPE_CHECKING`, constants its
    // configuration defines)? Then a condition that guards part of what a
    // body returns is part of it; elsewhere only a condition that names
    // nothing (`while (true)`) is decided.
    namedConditionsDecidable: false,
    // Do files without module syntax share one global scope (classic
    // JavaScript scripts)? Then a top-level name of one is visible in all.
    scriptGlobalScope: false,
    // Are the members of a class compared and enumerated by SHAPE
    // (TypeScript)? Then the trait answers whether anything with the
    // class's members is a value of it: `(classNode, ignoredLines) =>
    // boolean`, true unless the class itself declares a private or
    // protected instance member (members starting on `ignoredLines` left
    // out). null: a class is its declaration, and its members are reached
    // by name only.
    classComparedByShape: null,
    // How a class member takes part in the class's type: `(classNode,
    // name, line) => { role: 'instance' | 'optional' | 'static', hidden }
    // | null`; hidden: private, protected or `#`.
    classMemberRole: null,
    provedMemberAddition: null,
    duplicateImplementations: null,
    classMethodShapeSafe: null,
    callExpressionSyntax: null,
    compatibleHeader: null,
    // Members of an object literal declared as a type, read from syntax:
    // `(root, line) => { names, open } | null` (languages/javascript.js).
    typedLiteralMembers: null,
    // The interface whose members every object has (`Object`): a project
    // that declares one adds members to every literal.
    universalObjectInterface: null,
    // Has the language's checker been told not to report a break, as its
    // own scanner reads comments (`// @ts-ignore` above the line the break
    // is reported on, `# type: ignore` on a line of the reported range, a
    // rule turned off for the file)? `(site) => boolean` with site
    // { lines, root, line, kind: 'arity' | 'import-name' | 'import-module'
    // | 'undefined-name' | 'literal', name, most, memo }. A break at such a
    // site is one the toolchain will not show: check lists it and does not
    // block on it.
    checkSuppressedAt: null,
    // The tests a file declares, as its runner collects them:
    // `(fileEntry, helpers) => { units, inheriting }` where a unit is
    // { kind: 'test' | 'suite', name, suite: [names], line, endLine } plus
    // what a selector needs (core/test-units.js). Null: the language's
    // tests are not read, and nothing is said about them.
    testUnits: null,
    // (fileEntry, helpers) => boolean: does this file hold code the runner
    // asks at run time that may leave tests out (a conftest hook, a TestMain).
    testGate: null,
    // `(fileEntry, projectDeclaresType) => { marked, bases }` or null: can
    // a file hold test code, from the index alone (no tree)? Asked before
    // a file whose name is no test file's is read for the tests in it.
    testCodeGate: null,
    // Which family of runners executes the language's tests; the family's
    // manifests are the evidence a runner is named on. Null: none modeled.
    testRunnerFamily: null,
    // Modules whose import in a test file names its runner: `() => Map` of
    // module name to runner id; null where an import says nothing of it.
    testRunnerModules: null,
    // What a module of the language exports under a name, as far as
    // declaring tests goes: `(fileEntry, helpers, name) => binding | null`.
    // A test file that takes its runner through a project module is read
    // through it. Null: imports are not followed.
    testExport: null,
    // How the language's runners name a test file. A test-path file that
    // declares no test and is not named like one is support code.
    testFileNames: [],
    // Is the import of `module` written on a line one the project's judge
    // resolves (an import statement), not a call it never looks into?
    // `(root, line, module) => boolean`; null: every import of the language
    // is a statement.
    checkedImportAt: null,
    // Does a virtual member change what a type IS to existing code (C++: a
    // class with one is no aggregate, so `T t{1, 2}` stops compiling)?
    virtualMemberChangesShape: false,
    // Whether a top-level type is declared in a source file named after it
    // (fix #386): javac requires `public class Widget` in Widget.java, so a
    // type rename renames that file too.
    typeNamedSourceFile: false,
    // Documentation references the compiler resolves (fix #390): C# XML doc
    // `cref` attributes (CS1574 when documentation is generated). A member
    // rename edits the crefs that name the renamed member.
    docCrefReferences: false,
    // Whether a method's simple name in value position is a method group
    // (fix #395, C#: `new(Build, 4)`, `x += OnChanged`, `.Select(Build)`,
    // `Func<int> f = Build`): plan renames it by the language's simple-name
    // lookup. Java spells method values apart (`Type::m`).
    methodGroupReferences: false,
    methodGroupReceiver: null,
    // AST terminal-name test for invocations wrapped in generic syntax.
    isInvokedName: null,
    accessorReferenceShape: null,
    accessorTypeSyntax: null,
    // Whether a class may declare a field and a method of one name, so a
    // paren-less member access (`this.size`) names the field and a method
    // value is spelled apart (`obj::m`, `Type::m`) (fix #390: Java, Rust).
    fieldsAndMethodsSeparate: false,
    // Whether call sites bind arguments by parameter NAME (Python keyword
    // arguments). Drives verify/check keyword binding validation (fix #281):
    // keyword names checked against the signature, keyword-only/positional-only
    // markers honored, required coverage enforced. Languages without named
    // arguments must stay false — a JS call with fewer args than params is
    // legal, so required-coverage checks would false-flag.
    keywordArguments: false,
    // Members whose NAME is fixed by the language itself (fix #360): Python
    // data-model dunders (`__eq__`, `__iter__`) implement a protocol the
    // interpreter dispatches by name. Renaming one never renames a project
    // symbol; it withdraws the protocol. null = no such name class.
    languageProtocolMember: null,
    // Types the compiler itself references when a language feature is used
    // (fix #380; C# polyfills such as IsExternalInit). null = none.
    languageProtocolType: null,
    // Runtime reflection vocabulary (fix #307, #363): calls that select a
    // member by a string name. `functions` match the callee text (name and
    // receiver by argument position), `members` match a method name on a
    // receiver object; `computedMembers` treats `obj[expr]` as member access;
    // `membersOnly` when the API can only reach class members; `formatCalls`
    // are string-formatting calls whose first argument is a format template;
    // `selfTypeCalls`/`typeLiteralNodes` spell "the runtime class of this" and
    // class literals. `hintPattern` locates vocabulary spellings whose
    // enclosing call nodes are inspected (the AST decides); `namespaceLookups` are module-namespace lookups by
    // name (eval, globals()[k]). `family` groups languages sharing one
    // runtime. `unnamed` are reflective calls that carry no member name and
    // `codeExecution` calls and constructions that run code built at
    // runtime: both are counted per file with the rest of the vocabulary
    // (fileEntry.reflectionUses / evalUses, what `repo` and the completeness
    // footer disclose) and never matched against names. Such a rule is
    // `{ callee }` (the callee as written; `qualified` when it has a
    // receiver), `{ package }` (a call qualified by a local name the file's
    // imports bind to that module) or `{ construct }` (the constructed
    // class). null = no runtime reflection.
    reflectionApi: null,
    // Members every class inherits from the implicit root supertype, keyed by
    // name with their parameter count (Java Object.toString/equals/...,
    // C# object.ToString/Equals/...). A same-name same-arity member overrides
    // the root contract even without an override marker (fix #360). null =
    // no universal supertype surface.
    universalSupertypeMembers: null,
    // Whether macro definitions hold token-level TEMPLATES whose identifiers
    // bind at each expansion site (Rust macro_rules!). Plan renames model
    // their transcriber tokens explicitly (fix #360).
    macroTemplateBodies: false,
    // Whether a translation unit sees every declaration reachable through its
    // transitive #include closure (C/C++ textual inclusion, fix #361). Free
    // function visibility then follows the include closure, not one import
    // hop, and several external-linkage definitions of one name are resolved
    // by the linker, which source evidence alone cannot choose between.
    textualIncludes: false,
};
const NOMINAL_TRAITS = {
    typeSystem: 'nominal',
    // See STRUCTURAL_TRAITS: a declared return type is the whole contract.
    inferredReturnForms: [],
    callableKindFromBody: [],
    instanceAttributesShadowMethods: false,
    inherentMethodsPrecedeTraitImpls: false,
    derefFieldAccess: false,
    importsRunModules: false,
    superReceiver: null,
    ownClassMethod: null,
    scriptsShareGlobalScope: false,
    hasConstructors: false,
    fixedConstructorName: null,
    constructorInheritance: null,
    contextEnterMethods: null,
    implicitBaseConstruction: null,
    keywordConstructorDelegation: false,
    constructorUsesAreTypeReferences: false,
    packExpansionArguments: false,
    // Whether a member may be defined outside its class body (C++
    // `W::W(int) {}` in a source file, its class in a header): such a
    // definition holds the body of one in-class declaration (fix #421).
    outOfClassMemberDefinitions: false,
    plainQueryTree: true,
    physicalCallTokenSyntax: true,
    scopeAlternativeBindings: false,
    nameReferenceFamily: null,
    discardIdentifierNames: [],
    staticValueImportSyntax: null,
    implicitEnumCaseLabels: false,
    valuePatternConstants: false,
    moduleValueLookup: false,
    typeArgumentValues: null,
    separateStaticStorage: false,
    valueScopes: null,
    moduleTypeIdentity: false,
    standardPathRoots: [],
    typeNameScoping: null,
    platformTypeForms: null,
    typeNameSourceCanonical: null,
    typeNameOwnersAt: null,
    implicitTypeImport: null,
    implementationOwnerSyntax: null,
    methodCallInclusion: 'auto',
    packageScope: 'file',
    hasReceiverPackageCalls: false,
    exportVisibility: 'keyword',
    hasDynamicImports: true,
    testDirs: [],
    // Call sites don't bind arguments by parameter name here (see
    // STRUCTURAL_TRAITS.keywordArguments — Python overrides true). C# HAS
    // named arguments but its parser doesn't record them yet; the trait stays
    // false there until that family is measured (fix #281, classified-deferred).
    keywordArguments: false,
    // See STRUCTURAL_TRAITS for the three contract-membership traits (fix #360).
    languageProtocolMember: null,
    languageProtocolType: null,
    reflectionApi: null,
    universalSupertypeMembers: null,
    macroTemplateBodies: false,
    textualIncludes: false,
    // Go/Java/Rust have no default parameter values — see STRUCTURAL_TRAITS.
    hasDefaultParams: false,
    // Whether ANY instance method call can dynamically dispatch to a subtype
    // override (Java: all instance methods are virtual). Go struct method
    // sets and Rust inherent methods bind statically — only interface/trait
    // receivers dispatch there, which is detected per-type, not per-language.
    allMethodsVirtual: false,
    // See STRUCTURAL_TRAITS (fix #426): Go and Rust members never fill
    // other supertypes' slots (structural satisfaction and trait impls have
    // closures of their own); Java, C# and C++ override.
    memberFillsSupertypeSlots: false,
    inheritedMemberFillsSlots: false,
    memberHidingModifier: null,
    virtualMemberModifiers: null,
    // Whether one class can define several same-name methods differing only
    // in parameters (Java overloading). Drives the overload discipline in
    // the caller contract: a pinned overload is only confirmed when the call
    // site provably binds it.
    hasArityOverloads: false,
    minimumCallArguments: null,
    // Bounded literal proofs for changed project calls; absent means unknown.
    checkLiteralArguments: null,
    // See STRUCTURAL_TRAITS.
    callAvailableByBinding: false,
    untypedParameters: null,
    unboundCallee: null,
    callResultFlow: null,
    callEffects: null,
    decoratorsRegisterNothing: null,
    declarationFilePattern: null,
    overloadDecorators: null,
    receiverParameterByConvention: false,
    checkDirectiveComment: null,
    checkFileDirectiveComment: null,
    checkDirectiveTarget: null,
    checkDirectiveBarrier: null,
    checkTypedComment: null,
    // User-defined conversions keep otherwise incompatible argument types
    // possible; selecting an overload still needs a positive conversion proof.
    userDefinedConversions: null,
    overloadPhases: null,
    overloadFileSymbols: false,
    inheritedOverloadSignatures: false,
    interfaceMembersInMethodLookup: false,
    // What a TYPE-QUALIFIED method call looks like, so a receiver that merely
    // shares the target type's NAME isn't mistaken for the type itself:
    //   'static'      — Type.method() static form, any arity (Java).
    //   'method-expr' — Go method expressions T.M(recv, ...): the receiver
    //                   instance is the FIRST argument, so a zero-arg call on
    //                   a type-named receiver must be a variable (grpc-go
    //                   names builder structs and Builder locals both `bb`).
    //   'path'        — Rust Type::method (isPathCall); a DOT-call receiver
    //                   matching a type name is a variable, never the type.
    typeQualifiedCallStyle: 'static',
    implicitlyPublicMembers: false,
    // The implicit root supertype every class extends without declaring it
    // (Java `Object`). A receiver declared with this type can hold ANY project
    // instance, so it is dispatch-capable toward every override — but the
    // edge is invisible to declared-ancestry walks (fix #212). Routing only,
    // never exclusion evidence. Go/Rust: null — Go's interface{}/any cannot
    // receive method calls without an assertion, Rust has no universal
    // supertype. Structural languages: null — any/object/unknown receivers
    // are already refused as exclusion evidence by the trust gate.
    universalSupertype: null,
    // A bare (receiver-less) call or reference can never denote a METHOD:
    // Go method values/expressions require an explicit receiver or type
    // qualifier (m.Helper(), T.Helper); Rust requires self./Type:: and `use`
    // cannot import associated functions. A bare MarkFlagDirname(...) inside
    // Command.MarkFlagDirname denotes the package FUNCTION (fix #220,
    // cobra/grpc-go-measured). Java overrides true (implicit this-calls,
    // static imports).
    bareCallReachesMethods: false,
    bareValueMemberScope: 'none',
    enumMemberTypes: false,
    typePathReachesFields: true,
    fieldInitializers: null,
    // Whether a method-shaped call (x.f()) can reach a standalone FUNCTION:
    // Go func-typed fields are name-callable (s.Run() may invoke a stored
    // function), so exclusion needs !bindingId there; Rust requires (s.f)()
    // parens and Java requires .apply() — a dot-call provably never binds a
    // free function (fix #220, ripgrep-measured).
    methodCallReachesFunctions: false,
    // Whether a call on a receiver typed by a GENERIC PARAMETER can reach a
    // concrete method only through the traits in that parameter's bound
    // closure (fix #368). Rust: no implementation inheritance, so
    // `c.split_at()` with `C: Consumer` never reaches a Producer impl member
    // or an inherent method. Java/C#/Go/TS: a subclass or structural
    // satisfier can inherit the target through the bound, so false.
    genericBoundDispatchClosed: false,
    // Whether a paren-less member access (x.name) can denote a METHOD. Rust
    // sets true for the inverse — `x.name` is ALWAYS a field there (method
    // values are path-only: Type::method), so a member-access reference
    // against a method target is excluded (fix #220, ripgrep-measured:
    // `self.paths.has_implicit_path` is the bool FIELD, not the method).
    // Go method values (obj.Method) and Java `::` references DO denote
    // methods — false. Per-language override, not preset-wide.
    memberAccessNeverMethod: false,
    classesCallableWithoutNew: false,
    constructorArgumentNodes: {},
    functionalTypeConstruction: false,
    decoratorsWrapCallables: false,
    callableDecorators: null,
    knownAsyncGlobals: null,
    assignmentDeclaresLocal: false,
    genericArityIsIdentity: false,
    typeArgumentsFromArgumentsOnly: false,
    // Test functions the toolchain binds to a declared identifier by NAME
    // (fix #383); see GO_EXAMPLE_NAMES. null: no such convention.
    nameBoundTestFunctions: null,
    // Methods a type declares to satisfy a standard-library contract it
    // never names (interfaces satisfied implicitly): name -> parameter
    // count. A zero textual use of one is not evidence that it is unused.
    implicitStandardContracts: null,
    // Is this project type a contract a value can satisfy WITHOUT naming it
    // (assigned, passed or returned as the type with no implements clause)?
    // null: types are satisfied by declaration only, or the language has
    // its own model (Go's method sets). A type that satisfies such a
    // contract by its member names keeps the members the contract requires.
    structuralContract: null,
    // Can another file import ANY module-level name of a module, declared
    // or merely imported there, with no export syntax (Python)? Removing
    // such a name, an import included, takes it from its importers.
    moduleNamesImportable: false,
    // Is a directory importable as a package without its package file
    // (Python namespace packages)? Then deleting that file takes away the
    // names it declared, not the package.
    packageFileOptional: false,
    // Module-level names that let a module supply names it does not write
    // (Python: a module `__getattr__`, a rewritten package `__path__`). A
    // package that declares one cannot be shown to lack a submodule.
    moduleSupplyHooks: [],
    // Is a member's type whatever the class's methods assign to it (Python
    // instance attributes)? Then an assignment to a receiver member in any
    // method is part of the class's contract.
    memberTypesFromAssignments: false,
    // Does an async function's anonymous future expose properties of its
    // body to callers (Rust auto traits: Send, Sync)?
    asyncReturnIsOpaque: false,
    // Modifiers that let the compiler run a callable and hand callers its
    // VALUE (C++ constexpr/consteval, Rust `const fn`): the body is then
    // part of what a caller relies on. null: no such callables.
    compileTimeCallableMarkers: null,
    // Callable names the language supplies with no import and no
    // declaration (builtins, globals): a bare call of one always means
    // something. null: every callable name is declared or imported.
    ambientCallables: null,
    // Builtins among `ambientCallables` that never return (Python `exit`),
    // and global objects whose every member returns (`console`).
    ambientNeverCallables: null,
    ambientReturningNamespaces: null,
    // How a declaration says "a call of this never returns" (`never`,
    // `NoReturn`): a type checker ends the caller's path at a call of one,
    // and only at a declared one. []: the language has no such type; null:
    // no return contract is read from a body in this language.
    neverReturnTypes: null,
    // See STRUCTURAL_TRAITS.
    pathEnds: null,
    unusedLocalCheck: false,
    localCallRisks: null,
    scalarParameters: null,
    restrictedLineBreaks: false,
    equivalentCallContext: null,
    checkedCatchCheck: null,
    calledDeclarations: null,
    bindingCallInterface: null,
    moduleObjectNames: null,
    loadedModule: null,
    // Can a type checker decide a condition from the names in it (Python:
    // `sys.version_info`, `sys.platform`, `TYPE_CHECKING`, constants its
    // configuration defines)? Then a condition that guards part of what a
    // body returns is part of it; elsewhere only a condition that names
    // nothing (`while (true)`) is decided.
    namedConditionsDecidable: false,
    // Do files without module syntax share one global scope (classic
    // JavaScript scripts)? Then a top-level name of one is visible in all.
    scriptGlobalScope: false,
    // Are the members of a class compared and enumerated by SHAPE
    // (TypeScript)? Then the trait answers whether anything with the
    // class's members is a value of it: `(classNode, ignoredLines) =>
    // boolean`, true unless the class itself declares a private or
    // protected instance member (members starting on `ignoredLines` left
    // out). null: a class is its declaration, and its members are reached
    // by name only.
    classComparedByShape: null,
    // How a class member takes part in the class's type: `(classNode,
    // name, line) => { role: 'instance' | 'optional' | 'static', hidden }
    // | null`; hidden: private, protected or `#`.
    classMemberRole: null,
    provedMemberAddition: null,
    duplicateImplementations: null,
    classMethodShapeSafe: null,
    callExpressionSyntax: null,
    compatibleHeader: null,
    // Members of an object literal declared as a type, read from syntax:
    // `(root, line) => { names, open } | null` (languages/javascript.js).
    typedLiteralMembers: null,
    // The interface whose members every object has (`Object`): a project
    // that declares one adds members to every literal.
    universalObjectInterface: null,
    // Has the language's checker been told not to report a break, as its
    // own scanner reads comments (`// @ts-ignore` above the line the break
    // is reported on, `# type: ignore` on a line of the reported range, a
    // rule turned off for the file)? `(site) => boolean` with site
    // { lines, root, line, kind: 'arity' | 'import-name' | 'import-module'
    // | 'undefined-name' | 'literal', name, most, memo }. A break at such a
    // site is one the toolchain will not show: check lists it and does not
    // block on it.
    checkSuppressedAt: null,
    // The tests a file declares, as its runner collects them:
    // `(fileEntry, helpers) => { units, inheriting }` where a unit is
    // { kind: 'test' | 'suite', name, suite: [names], line, endLine } plus
    // what a selector needs (core/test-units.js). Null: the language's
    // tests are not read, and nothing is said about them.
    testUnits: null,
    // (fileEntry, helpers) => boolean: does this file hold code the runner
    // asks at run time that may leave tests out (a conftest hook, a TestMain).
    testGate: null,
    // `(fileEntry, projectDeclaresType) => { marked, bases }` or null: can
    // a file hold test code, from the index alone (no tree)? Asked before
    // a file whose name is no test file's is read for the tests in it.
    testCodeGate: null,
    // Which family of runners executes the language's tests; the family's
    // manifests are the evidence a runner is named on. Null: none modeled.
    testRunnerFamily: null,
    // Modules whose import in a test file names its runner: `() => Map` of
    // module name to runner id; null where an import says nothing of it.
    testRunnerModules: null,
    // What a module of the language exports under a name, as far as
    // declaring tests goes: `(fileEntry, helpers, name) => binding | null`.
    // A test file that takes its runner through a project module is read
    // through it. Null: imports are not followed.
    testExport: null,
    // How the language's runners name a test file. A test-path file that
    // declares no test and is not named like one is support code.
    testFileNames: [],
    // Is the import of `module` written on a line one the project's judge
    // resolves (an import statement), not a call it never looks into?
    // `(root, line, module) => boolean`; null: every import of the language
    // is a statement.
    checkedImportAt: null,
    // Does a virtual member change what a type IS to existing code (C++: a
    // class with one is no aggregate, so `T t{1, 2}` stops compiling)?
    virtualMemberChangesShape: false,
    // A top-level type lives in a file named after it (fix #386, Java).
    typeNamedSourceFile: false,
    // Compiler-resolved doc references (fix #390, C# crefs).
    docCrefReferences: false,
    // Simple-name method groups (fix #395, C#).
    methodGroupReferences: false,
    methodGroupReceiver: null,
    // AST terminal-name test for invocations wrapped in generic syntax.
    isInvokedName: null,
    accessorReferenceShape: null,
    accessorTypeSyntax: null,
    // A static import of a type brings only the members the type itself
    // declares, never inherited ones (fix #392, C# `using static`). Java's
    // static imports reach inherited static members.
    staticImportsDeclaredOnly: false,
    // Fields and methods are separate namespaces (fix #390, Java/Rust).
    fieldsAndMethodsSeparate: false,
};

/**
 * Go example functions (fix #383): go vet's `tests` analyzer (run by
 * `go test`) and godoc bind `Example<Ident>[_<Member>][_<suffix>]` in a
 * _test.go file to the identifier it names. The name is split the way vet
 * splits it: at most three parts at '_', and a part starting with a
 * lower-case letter is a suffix, not a member. Renaming the identifier or
 * member without the example fails vet ("refers to unknown field or method").
 */
// Go satisfies interfaces implicitly, so no `implements` edge exists for
// compiler/stdlib callbacks. A zero textual usage for one of these exact
// method shapes is not evidence of deadness (sort.Interface, http.Handler,
// io.Reader, encoding marshalers, database/sql contracts, errors helpers).
const GO_STANDARD_CONTRACT_METHODS = new Map([
    ['Len', 0], ['Less', 2], ['Swap', 2], ['ServeHTTP', 2],
    ['Error', 0], ['String', 0], ['Read', 1], ['Write', 1], ['Close', 0],
    ['Seek', 2], ['ReadAt', 2], ['WriteAt', 2], ['ReadByte', 0],
    ['WriteByte', 1], ['ReadRune', 0], ['UnreadByte', 0], ['UnreadRune', 0],
    ['MarshalJSON', 0], ['UnmarshalJSON', 1], ['MarshalText', 0],
    ['UnmarshalText', 1], ['MarshalBinary', 0], ['UnmarshalBinary', 1],
    ['Scan', 1], ['Value', 0], ['LogValue', 0], ['Unwrap', 0],
    ['Is', 1], ['As', 1],
]);

const GO_EXAMPLE_NAMES = {
    kind: 'go-example',
    prefix: 'Example',
    testFile: /_test\.go$/,
    parse(fnName) {
        if (typeof fnName !== 'string' || !fnName.startsWith('Example')) return null;
        const exName = fnName.slice('Example'.length);
        const first = exName.indexOf('_');
        const ident = first < 0 ? exName : exName.slice(0, first);
        if (!ident) return null; // Example / Example_suffix: package examples
        let member = null;
        if (first >= 0) {
            const after = exName.slice(first + 1);
            const second = after.indexOf('_');
            const part = second < 0 ? after : after.slice(0, second);
            if (part && !/^\p{Ll}/u.test(part)) member = part;
        }
        return {
            ident,
            member,
            // The function name with its ident and/or member part replaced.
            rename({ ident: newIdent = ident, member: newMember = member } = {}) {
                const tail = exName.slice(ident.length);
                if (!member) return `Example${newIdent}${tail}`;
                return `Example${newIdent}_${newMember}${tail.slice(1 + member.length)}`;
            },
        };
    },
};

// JS/TS runtime protocol members: JSON.stringify calls toJSON, await and
// promise resolution call then, coercion calls toString/valueOf, and
// well-known symbols (`[Symbol.iterator]`) are invoked by the runtime.
const JS_PROTOCOL_MEMBERS = protocolMembers([
    { names: ['toJSON', 'then', 'toString', 'valueOf', 'toLocaleString'], member: true },
    { pattern: /^\[Symbol\.[A-Za-z]+\]$/, member: true },
]);
const JS_REFLECTION_API = {
    hintPattern: /\b(?:Reflect|eval|Function|spyOn|spyOnProperty|stub|spy|replace|replaceGetter|replaceSetter|mock|expects)\b/,
    functions: [{ callee: /^(?:globalThis\.)?Reflect\.(?:get|set|has|deleteProperty)$/,
        nameArg: 1, receiverArg: 0, qualified: true }],
    computedMembers: true,
    // Test doubles that replace an existing member by its name. Matched as
    // written, on any receiver (a sandbox, a runner object under any local
    // name): `name` is the callee's last segment, `bare` admits a global
    // or an imported function, `owner` constrains what the callee is a
    // member of, `ownerArg` and `nameArg` are the patched object and the
    // member name, `valueArg` is a replacement that is never a literal.
    patches: [
        // jest / vitest / jasmine / bun: spyOn(obj, 'name').
        { name: /^(?:spyOn|spyOnProperty)$/, bare: true, ownerArg: 0, nameArg: 1 },
        // sinon, its sandboxes and wrappers of them. A text replacement
        // (`replace(text, 'a', 'b')`) has a literal where the fake goes.
        { name: /^(?:stub|spy)$/, bare: true, ownerArg: 0, nameArg: 1 },
        { name: /^(?:replace|replaceGetter|replaceSetter)$/, bare: true, ownerArg: 0, nameArg: 1, valueArg: 2 },
        { name: /^expects$/, nameArg: 0, ownerOfCall: /^mock$/ },
        // node:test: mock.method(obj, 'name'), t.mock.getter(obj, 'name').
        { name: /^(?:method|getter|setter)$/, owner: /(?:^|\.)mock$/, ownerArg: 0, nameArg: 1 },
        // testdouble: td.replace(obj, 'name') throws when the member is
        // absent. `package`: the callee is the module's own (imported or
        // required), or a member of it.
        { name: /^replace$/, package: 'testdouble', ownerArg: 0, nameArg: 1 },
    ],
    // Runners that call a test callback once per row of a table
    // (`test.each(rows)(title, fn)`): a row gives the callback's parameters
    // their values, as a parametrize mark does in Python.
    eachRunners: /^(?:test|it|describe)(?:\.(?:only|skip|concurrent|failing|sequential))*$/,
    namespaceLookups: { calls: /^eval$/ },
    // Every other operation of the Reflect namespace (apply, construct,
    // ownKeys, defineProperty, a decorator's Reflect.metadata).
    unnamed: [{ callee: /^(?:globalThis\.)?Reflect\.\w+$/, qualified: true }],
    // `eval` reached through the global object, and `new Function(code)`.
    codeExecution: [
        { callee: /^(?:globalThis|window|self)\.eval$/, qualified: true },
        { construct: /^Function$/ },
    ],
    family: 'javascript',
};

// Python's builtin callables: names a bare call can mean with nothing
// declared or imported.
const PY_AMBIENT_CALLABLES = new Set([
    'abs', 'aiter', 'all', 'anext', 'any', 'ascii', 'bin', 'bool', 'breakpoint', 'bytearray', 'bytes',
    'callable', 'chr', 'classmethod', 'compile', 'complex', 'copyright', 'credits', 'delattr', 'dict',
    'dir', 'divmod', 'enumerate', 'eval', 'exec', 'exit', 'filter', 'float', 'format', 'frozenset',
    'getattr', 'globals', 'hasattr', 'hash', 'help', 'hex', 'id', 'input', 'int', 'isinstance',
    'issubclass', 'iter', 'len', 'license', 'list', 'locals', 'map', 'max', 'memoryview', 'min', 'next',
    'object', 'oct', 'open', 'ord', 'pow', 'print', 'property', 'quit', 'range', 'repr', 'reversed',
    'round', 'set', 'setattr', 'slice', 'sorted', 'staticmethod', 'str', 'sum', 'super', 'tuple', 'type',
    'vars', 'zip', '__import__',
]);
// Global functions of the JavaScript runtimes (ECMAScript, Node, browsers).
const JS_AMBIENT_CALLABLES = new Set([
    'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURI', 'encodeURIComponent', 'decodeURI',
    'decodeURIComponent', 'escape', 'unescape', 'eval', 'require', 'fetch', 'setTimeout', 'setInterval',
    'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask', 'structuredClone',
    'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'alert', 'confirm', 'prompt',
    'atob', 'btoa', 'postMessage', 'importScripts', 'close', 'open', 'print', 'stop', 'focus', 'blur',
    'scroll', 'scrollTo', 'scrollBy', 'getComputedStyle', 'matchMedia', 'reportError', 'describe', 'it',
    'test', 'expect', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll',
]);

// Global objects of the JavaScript runtimes whose members all return.
const JS_RETURNING_NAMESPACES = new Set(['console', 'Math', 'JSON', 'Object', 'Array', 'Reflect', 'Number', 'String']);

// A TypeScript interface or object type is satisfied by shape: any class or
// object with its members is one.
const TS_STRUCTURAL_CONTRACT = typeDef => typeDef.type === 'interface' || typeDef.type === 'type';
// A Python class that lists Protocol among its bases is a protocol class:
// type checkers accept any object with its members (PEP 544). A class that
// only inherits from a protocol is an implementation, not a protocol. The
// parser records the fact (`protocolClass`), import aliases resolved.
const PY_STRUCTURAL_CONTRACT = typeDef => typeDef.protocolClass === true;

// The parser and the receiver reader must agree about the loader and
// the exact argument it sees. Both modules load lazily.
function jsLoadedModule(index, filePath, call) {
    return require('../core/loaded-modules').javascriptLoadedModule(index, filePath, call,
        require('./javascript').loadArgument);
}

// Language configurations
const LANGUAGES = {
    javascript: {
        name: 'javascript',
        extensions: ['.js', '.jsx', '.mjs', '.cjs'],
        treeSitterLang: 'javascript',
        module: () => require('./javascript'),
        treeSitterModule: () => require('tree-sitter-javascript'),
        traits: {
            ...STRUCTURAL_TRAITS,
            checkTypedComment: text => /@ts-check\b|@(?:param|type|returns?)\s*\{/.test(text),
            restrictedLineBreaks: true,
            checkDirectiveComment: text => require('./javascript').checkDirectiveComment(text),
            checkFileDirectiveComment: text => require('./javascript').checkFileDirectiveComment(text),
            checkDirectiveTarget: 'next-line',
            checkDirectiveBarrier: text => text.startsWith('/*'),
            testUnits: (fileEntry, helpers) => require('./javascript').testUnits(fileEntry, helpers),
            moduleObjectNames: tree => require('./javascript').moduleObjectNames(tree),
            loadedModule: jsLoadedModule,
            testRunnerModules: () => require('./javascript').TEST_RUNNER_MODULES,
            testExport: (fileEntry, helpers, name) => require('./javascript').testExport(fileEntry, helpers, name),
            testRunnerFamily: 'javascript',
            testFileNames: [/\.(test|spec)\.[cm]?[jt]sx?$/, /(^|\/)(test|spec)\.[cm]?[jt]sx?$/, /[-_]test\.[cm]?[jt]sx?$/, /(^|\/)test-[^/]*\.[cm]?[jt]sx?$/],
            selfParam: ['this'],
            reflectionApi: JS_REFLECTION_API,
            languageProtocolMember: JS_PROTOCOL_MEMBERS,
            structuralContract: TS_STRUCTURAL_CONTRACT,
            ambientCallables: JS_AMBIENT_CALLABLES,
            ambientReturningNamespaces: JS_RETURNING_NAMESPACES,
            neverReturnTypes: [],
            checkedImportAt: (root, line, module) => require('./javascript').checkedImportAt(root, line, false, module),
            scriptGlobalScope: true,
            storedPromises: true,
            knownAsyncGlobals: ['fetch'],
            lenientCallArity: true,
            guardedTrailingParameters: (node, params) => require('./javascript').guardedTrailingParameters(node, params),
            testFileCandidates: (base, ext) => [`${base}.test${ext}`, `${base}.spec${ext}`, `${base}.test.ts`, `${base}.test.js`, `${base}.spec.ts`, `${base}.spec.js`],
            testDirs: ['__tests__'],
        },
    },
    typescript: {
        name: 'typescript',
        extensions: ['.ts', '.mts', '.cts'],
        treeSitterLang: 'typescript',
        module: () => require('./javascript'),  // Same module, different parser
        treeSitterModule: () => require('tree-sitter-typescript').typescript,
        traits: {
            ...STRUCTURAL_TRAITS,
            scalarParameters: { kinds: ['required_parameter', 'optional_parameter'], name: 'pattern', shadowable: false,
                types: ['boolean', 'number', 'string', 'bigint', 'symbol'] },
            callExpressionSyntax: 'typescript',
            minimumCallArguments: tsMinimumArguments,
            writtenCallRisk: context => require('./javascript').writtenCallRisk(context),
            checkLiteralArguments: { smallInteger: ['number'], string: ['string'], boolean: ['boolean'] },
            untypedParameters: { defaultTypes: { integer: 'number', float: 'number', string: 'string', boolean: 'boolean' },
                openDefaults: [], resultFollowsArguments: false },
            declarationFilePattern: /\.d\.[cm]?ts$/,
            restrictedLineBreaks: true,
            checkDirectiveComment: text => require('./javascript').checkDirectiveComment(text),
            checkFileDirectiveComment: text => require('./javascript').checkFileDirectiveComment(text),
            checkDirectiveTarget: 'next-line',
            checkDirectiveBarrier: text => text.startsWith('/*'),
            testUnits: (fileEntry, helpers) => require('./javascript').testUnits(fileEntry, helpers),
            moduleObjectNames: tree => require('./javascript').moduleObjectNames(tree),
            loadedModule: jsLoadedModule,
            testRunnerModules: () => require('./javascript').TEST_RUNNER_MODULES,
            testExport: (fileEntry, helpers, name) => require('./javascript').testExport(fileEntry, helpers, name),
            testRunnerFamily: 'javascript',
            testFileNames: [/\.(test|spec)\.[cm]?[jt]sx?$/, /(^|\/)(test|spec)\.[cm]?[jt]sx?$/, /[-_]test\.[cm]?[jt]sx?$/, /(^|\/)test-[^/]*\.[cm]?[jt]sx?$/],
            selfParam: ['this'],
            reflectionApi: JS_REFLECTION_API,
            languageProtocolMember: JS_PROTOCOL_MEMBERS,
            classComparedByShape: (classNode, ignoredLines) => !require('./javascript').classHasNominalMember(classNode, ignoredLines),
            provedMemberAddition: context => require('./typescript-shape').provedMemberAddition(context),
            duplicateImplementations: context => require('./typescript-shape').duplicateImplementations(context),
            classMethodShapeSafe: context => require('./typescript-shape').classMethodShapeSafe(context),
            classMemberRole: (classNode, name, line) => require('./javascript').classMemberRole(classNode, name, line),
            typedLiteralMembers: (root, line) => require('./javascript').typedLiteralMembers(root, line),
            universalObjectInterface: 'Object',
            checkSuppressedAt: site => require('./javascript').checkSuppressedAt(site),
            checkedImportAt: (root, line, module) => require('./javascript').checkedImportAt(root, line, true, module),
            structuralContract: TS_STRUCTURAL_CONTRACT,
            ambientCallables: JS_AMBIENT_CALLABLES,
            ambientReturningNamespaces: JS_RETURNING_NAMESPACES,
            neverReturnTypes: ['never'],
            pathEnds: { calls: 'declared', unitTypes: ['void'], neverAliases: true },
            bindingCallInterface: TS_BINDING_CALL_INTERFACE,
            scriptGlobalScope: true,
            storedPromises: true,
            knownAsyncGlobals: ['fetch'],
            testFileCandidates: (base, ext) => [`${base}.test${ext}`, `${base}.spec${ext}`, `${base}.test.ts`, `${base}.test.js`, `${base}.spec.ts`, `${base}.spec.js`],
            testDirs: ['__tests__'],
        },
    },
    tsx: {
        name: 'tsx',
        extensions: ['.tsx'],
        treeSitterLang: 'tsx',
        module: () => require('./javascript'),
        treeSitterModule: () => require('tree-sitter-typescript').tsx,
        traits: {
            ...STRUCTURAL_TRAITS,
            scalarParameters: { kinds: ['required_parameter', 'optional_parameter'], name: 'pattern', shadowable: false,
                types: ['boolean', 'number', 'string', 'bigint', 'symbol'] },
            callExpressionSyntax: 'typescript',
            minimumCallArguments: tsMinimumArguments,
            writtenCallRisk: context => require('./javascript').writtenCallRisk(context),
            checkLiteralArguments: { smallInteger: ['number'], string: ['string'], boolean: ['boolean'] },
            untypedParameters: { defaultTypes: { integer: 'number', float: 'number', string: 'string', boolean: 'boolean' },
                openDefaults: [], resultFollowsArguments: false },
            declarationFilePattern: /\.d\.[cm]?ts$/,
            restrictedLineBreaks: true,
            checkDirectiveComment: text => require('./javascript').checkDirectiveComment(text),
            checkFileDirectiveComment: text => require('./javascript').checkFileDirectiveComment(text),
            checkDirectiveTarget: 'next-line',
            checkDirectiveBarrier: text => text.startsWith('/*'),
            testUnits: (fileEntry, helpers) => require('./javascript').testUnits(fileEntry, helpers),
            moduleObjectNames: tree => require('./javascript').moduleObjectNames(tree),
            loadedModule: jsLoadedModule,
            testRunnerModules: () => require('./javascript').TEST_RUNNER_MODULES,
            testExport: (fileEntry, helpers, name) => require('./javascript').testExport(fileEntry, helpers, name),
            testRunnerFamily: 'javascript',
            testFileNames: [/\.(test|spec)\.[cm]?[jt]sx?$/, /(^|\/)(test|spec)\.[cm]?[jt]sx?$/, /[-_]test\.[cm]?[jt]sx?$/, /(^|\/)test-[^/]*\.[cm]?[jt]sx?$/],
            selfParam: ['this'],
            reflectionApi: JS_REFLECTION_API,
            languageProtocolMember: JS_PROTOCOL_MEMBERS,
            classComparedByShape: (classNode, ignoredLines) => !require('./javascript').classHasNominalMember(classNode, ignoredLines),
            provedMemberAddition: context => require('./typescript-shape').provedMemberAddition(context),
            duplicateImplementations: context => require('./typescript-shape').duplicateImplementations(context),
            classMethodShapeSafe: context => require('./typescript-shape').classMethodShapeSafe(context),
            classMemberRole: (classNode, name, line) => require('./javascript').classMemberRole(classNode, name, line),
            typedLiteralMembers: (root, line) => require('./javascript').typedLiteralMembers(root, line),
            universalObjectInterface: 'Object',
            checkSuppressedAt: site => require('./javascript').checkSuppressedAt(site),
            checkedImportAt: (root, line, module) => require('./javascript').checkedImportAt(root, line, true, module),
            structuralContract: TS_STRUCTURAL_CONTRACT,
            ambientCallables: JS_AMBIENT_CALLABLES,
            ambientReturningNamespaces: JS_RETURNING_NAMESPACES,
            neverReturnTypes: ['never'],
            pathEnds: { calls: 'declared', unitTypes: ['void'], neverAliases: true },
            bindingCallInterface: TS_BINDING_CALL_INTERFACE,
            scriptGlobalScope: true,
            storedPromises: true,
            knownAsyncGlobals: ['fetch'],
            testFileCandidates: (base, ext) => [`${base}.test${ext}`, `${base}.spec${ext}`, `${base}.test.ts`, `${base}.test.js`, `${base}.spec.ts`, `${base}.spec.js`],
            testDirs: ['__tests__'],
        },
    },
    python: {
        name: 'python',
        extensions: ['.py', '.pyi'],
        treeSitterLang: 'python',
        module: () => require('./python'),
        treeSitterModule: () => require('tree-sitter-python'),
        traits: {
            ...STRUCTURAL_TRAITS,
            scalarParameters: { kinds: ['typed_parameter', 'typed_default_parameter'], name: null, callableGuard: 'callable', shadowable: true,
                types: ['bool', 'int', 'float', 'str', 'bytes', 'complex'] },
            callExpressionSyntax: 'python',
            writtenCallRisk: context => require('../core/python-call-risk').writtenCallRisk(context),
            checkLiteralArguments: { smallInteger: ['int', 'float'], string: ['str'], boolean: ['bool'] },
            // An unannotated parameter takes its type from a literal default
            // (`factor=2` is an int); `None` leaves it open, and so does no
            // default. An unannotated result is inferred per call site.
            untypedParameters: { defaultTypes: { integer: 'int', float: 'float', string: 'str', boolean: 'bool' },
                openDefaults: ['None'], resultFollowsArguments: true },
            unboundCallee: (identifier, index) => require('../core/python-binding-identity').pythonNameUnbound(identifier, index, PY_AMBIENT_CALLABLES),
            // Assigning a name declares it in the function unless `global` or
            // `nonlocal` says otherwise; `TypeGuard`/`TypeIs` results narrow.
            callEffects: null,
            callResultFlow: { assignmentDeclares: true, receiversRetyped: false,
                narrowing: { condition: /\b(?:TypeGuard|TypeIs)\s*\[/, statement: null, unannotatedCondition: false } },
            loadedModule: (index, filePath, call) => require('../core/loaded-modules').pythonLoadedModule(index, filePath, call),
            declarationFilePattern: /\.pyi$/,
            // `@overload` / `@typing.overload` stubs (typing semantics).
            overloadDecorators: ['overload'],
            receiverParameterByConvention: true,
            decoratorsRegisterNothing: (index, declaration) => require('../core/python-binding-identity').pythonDecoratorsRegisterNothing(index, declaration),
            checkDirectiveComment: text => require('./python').checkDirectiveComment(text),
            checkFileDirectiveComment: text => require('./python').checkFileDirectiveComment(text),
            testUnits: (fileEntry, helpers) => require('./python').testUnits(fileEntry, helpers),
            testRunnerFamily: 'python',
            testFileNames: [/^test_[^/]*\.py$/, /_test\.py$/],
            // `yield` in the body makes the callable a generator.
            callableKindFromBody: ['generator'],
            selfParam: ['self', 'cls'],
            structuralContract: PY_STRUCTURAL_CONTRACT,
            moduleNamesImportable: true,
            moduleSupplyHooks: ['__getattr__', '__path__'],
            packageFileOptional: true,
            memberTypesFromAssignments: true,
            ambientCallables: PY_AMBIENT_CALLABLES,
            ambientNeverCallables: new Set(['exit', 'quit']),
            neverReturnTypes: ['NoReturn', 'Never'],
            pathEnds: { calls: 'declared', unitTypes: ['None'], neverAliases: true, neverModules: ['typing', 'typing_extensions'] },
            namedConditionsDecidable: true,
            checkSuppressedAt: site => require('./python').checkSuppressedAt(site),
            checkedImportAt: (root, line, module) => require('./python').checkedImportAt(root, line, module),
            // `cls(..)` in a classmethod (or an implicit one), `type(self)(..)`
            // and `self.__class__(..)` in an instance method construct the
            // method's class through its first parameter (fix #434).
            ownClassMethod: (method, binding, receiver) => method.paramsStructured?.[0]?.name === receiver &&
                (binding === 'class'
                    ? method.type === 'classmethod' || ['__init_subclass__', '__class_getitem__'].includes(method.name)
                    : !['classmethod', 'staticmethod'].includes(method.type) && method.name !== '__new__'),
            // An inherited member shadows other bases' members in the MRO,
            // no interface contract: not modeled as slot evidence (fix #426).
            inheritedMemberFillsSlots: false,
            memberLookupOrder: 'c3',
            fixedConstructorName: null,
            nameReferenceFamily: 'python',
            scriptsShareGlobalScope: false,
            separateStaticStorage: false,
            // fix #224: `from pkg import name` may bind a SUBMODULE file, not
            // a symbol — graph-build resolves the composed dotted specifier
            // and query code treats such receivers as module receivers. JS
            // from-imports bind values only (`import * as ns` is parser-marked).
            submoduleImports: true,
            // `__x` (not a dunder) is name-mangled per class (fix #397).
            privateNameSyntax: null,
            privateMemberName: name => /^__/.test(String(name)) && !/__$/.test(String(name)),
            classesCallableWithoutNew: true,
            constructorInheritance: { order: 'c3', classNodes: ['class_definition'], headerField: 'superclasses', keywordNode: 'keyword_argument' },
            constructorProtocol: { initializer: '__init__', allocator: '__new__', metaclass: 'metaclass', builtinRoot: 'object',
                metaclassMethods: ['__call__', '__new__', '__init__'], identityMembers: ['__class__', '__getattribute__', '__getattr__'], identityOverrides: ['__getattribute__', '__setattr__', '__delattr__'],
                functionNode: 'function_definition', classNode: 'class_definition',
                headerField: 'superclasses', keywordNode: 'keyword_argument' },
            contextEnterMethods: ['__enter__', '__aenter__'],
            // Call sites bind by parameter name (f(x=1)); signatures carry
            // keyword-only (`*`) and positional-only (`/`) markers (fix #281).
            keywordArguments: true,
            assignmentDeclaresLocal: true,
            bareValueMemberScope: 'class-body',
            enumMemberTypes: false,
            // Classes whose initializer the standard library synthesizes from
            // their own fields (fix #431): a keyword argument of their
            // construction names a field. Resolved qualified names.
            fieldInitializers: {
                decorators: ['dataclasses.dataclass'],
                bases: ['typing.NamedTuple', 'typing_extensions.NamedTuple',
                    'typing.TypedDict', 'typing_extensions.TypedDict'],
            },
            // Calling an async def creates a coroutine object in any scope:
            // audit-async checks such calls in sync functions too, and
            // follows a local assigned from the call to the uses that need
            // its result (fix #398).
            storedCoroutines: true,
            // A name bound in one scope only in exclusive branches (`if
            // sys.platform ...: def f` / `else: def f`, `try: from m import
            // f` / `except ImportError: def f`) is one item with an
            // alternative per runtime configuration (fix #398F).
            conditionalDefinitions: 'branch',
            scopeAlternativeBindings: true,
            // A def inside a function body binds a local of that function: a
            // bare name outside it never names it (fix #402), unless the
            // function declares the name `global`.
            nestedItemsBlockScoped: true,
            staticModuleScope: false,
            // Decorators with a known effect on what calling the decorated
            // function returns (fix #364), as resolved qualified names (a
            // trailing `()` marks a decorator factory call). Any other
            // decorator makes an async function's result unknown.
            callableDecorators: {
                builtins: ['staticmethod', 'classmethod', 'property', 'callable', 'isinstance'],
                transparent: [
                    'builtins.staticmethod', 'builtins.classmethod', 'abc.abstractmethod',
                    'typing.override', 'typing_extensions.override', 'typing.final',
                    'typing_extensions.final', 'typing.overload', 'typing_extensions.overload',
                    'functools.wraps()',
                ],
                asyncContextManagers: ['contextlib.asynccontextmanager'],
                // Standard-library decorators that never read the decorated
                // callable's name (fix #392): a rename of the definition and
                // its references is complete under them.
                namePreserving: [
                    'builtins.property', 'abc.abstractproperty', 'abc.abstractclassmethod',
                    'abc.abstractstaticmethod', 'functools.cached_property', 'functools.cache',
                    'functools.lru_cache', 'functools.lru_cache()', 'functools.singledispatch',
                    'functools.singledispatchmethod', 'functools.total_ordering',
                    'contextlib.contextmanager', 'typing.no_type_check',
                    'typing.runtime_checkable', 'typing_extensions.runtime_checkable',
                    'typing_extensions.deprecated()', 'warnings.deprecated()',
                    'dataclasses.dataclass', 'dataclasses.dataclass()', 'enum.unique',
                    'unittest.mock.patch()', 'unittest.mock.patch.object()', 'unittest.mock.patch.dict()',
                    'unittest.mock.patch.multiple()', 'unittest.skip()', 'unittest.skipIf()',
                    'unittest.skipUnless()', 'unittest.expectedFailure',
                ],
            },
            languageProtocolMember: protocolMembers([
                // Data-model dunders (__eq__, __init_subclass__, __set_name__,
                // __reduce__, module __getattr__) are dispatched by name.
                { pattern: /^__[A-Za-z][A-Za-z0-9_]*__$/ },
                // Enum machinery hooks (auto() values, lookup fallback).
                { names: ['_generate_next_value_', '_missing_'], member: true,
                    owners: ['Enum', 'IntEnum', 'StrEnum', 'Flag', 'IntFlag', 'ReprEnum'] },
            ]),
            reflectionApi: {
                pythonBindingIdentity: true,
                hintPattern: /\b(?:getattr|setattr|hasattr|delattr|eval|exec|globals|vars|patch|MonkeyPatch|spy)\b/,
                functions: [{ callee: /^(?:getattr|setattr|hasattr|delattr)$/, nameArg: 1, receiverArg: 0 }],
                namespaceLookups: { calls: /^eval$/, subscriptOf: /^(?:globals|vars)\(\)$/ },
                // `exec(code)` runs statements; it names nothing a lookup
                // could be matched against.
                codeExecution: [{ callee: /^exec$/ }],
            },
            testFileCandidates: (base, ext) => [`test_${base}.py`, `${base}_test.py`],
            testDirs: ['tests'],
        },
    },
    go: {
        name: 'go',
        extensions: ['.go'],
        treeSitterLang: 'go',
        module: () => require('./go'),
        treeSitterModule: () => require('tree-sitter-go'),
        parseRecovery: () => require('./go').recoverGoDeclarations,
        traits: {
            ...NOMINAL_TRAITS,
            scalarParameters: { kinds: ['parameter_declaration'], name: 'name', shadowable: true,
                types: ['bool', 'string', 'int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'byte', 'rune', 'float32', 'float64', 'complex64', 'complex128'] },
            callExpressionSyntax: 'go',
            // The compiler ends a path at `panic` alone (`os.Exit` before
            // the end of a function with a result is still a missing
            // return), and `go vet` rejects unreachable code.
            pathEnds: { calls: 'named', neverCallables: ['panic'], unitTypes: [], unitWhenUnwritten: true, unreachableRejected: true },
            unusedLocalCheck: true,
            equivalentCallContext: (before, after) => require('../core/go-call-context').equivalentCallContext(before, after),
            localCallRisks: (body, calls) => require('../core/go-local-call').localCallRisks(body, calls),
            // `T(x)` converts a value to a named type, an alias included.
            calledDeclarations: { conversions: { type: [1, 1], struct: [1, 1], interface: [1, 1] } },
            checkLiteralArguments: { smallInteger: ['int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'float32', 'float64'], string: ['string'], boolean: ['bool'] },
            testUnits: (fileEntry, helpers) => require('./go').testUnits(fileEntry, helpers),
            testGate: (fileEntry, helpers) => require('./go').testGate(fileEntry, helpers),
            testRunnerFamily: 'go',
            testFileNames: [/_test\.go$/],
            selfParam: null,
            packageScope: 'directory',
            nameReferenceFamily: 'go',
            discardIdentifierNames: ['_'],
            closedQueryBodies: ['function_declaration', 'method_declaration', 'func_literal'],
            hasReceiverPackageCalls: true,
            exportVisibility: 'capitalization',
            hasDynamicImports: false,
            typeQualifiedCallStyle: 'method-expr',
            methodCallReachesFunctions: true,
            reflectionApi: {
                hintPattern: /\b(?:MethodByName|FieldByName)\b/,
                members: [{ member: /^(?:MethodByName|FieldByName)$/, nameArg: 0 }],
                membersOnly: true,
                formatCalls: { 'fmt.Sprintf': 'percent' },
                // Every function of the reflect package, under whatever
                // name the file imports it.
                unnamed: [{ package: 'reflect' }],
            },
            testFileCandidates: (base, ext) => [`${base}_test.go`],
            nameBoundTestFunctions: GO_EXAMPLE_NAMES,
            implicitStandardContracts: GO_STANDARD_CONTRACT_METHODS,
            // One package-level name declared in files of one package under
            // different build constraints is one item (fix #425).
            conditionalDefinitions: 'build-constraint',
        },
    },
    rust: {
        name: 'rust',
        extensions: ['.rs'],
        treeSitterLang: 'rust',
        module: () => require('./rust'),
        treeSitterModule: () => require('tree-sitter-rust'),
        traits: {
            ...NOMINAL_TRAITS,
            scalarParameters: { kinds: ['parameter'], name: 'pattern', shadowable: true,
                types: ['bool', 'char', 'i8', 'i16', 'i32', 'i64', 'i128', 'isize', 'u8', 'u16', 'u32', 'u64', 'u128', 'usize', 'f32', 'f64'] },
            callExpressionSyntax: 'rust',
            duplicateImplementations: context => require('../core/rust-retained-calls').duplicateImplementations(context),
            checkLiteralArguments: { smallInteger: ['i8', 'i16', 'i32', 'i64', 'i128', 'isize', 'u8', 'u16', 'u32', 'u64', 'u128', 'usize'], string: ['&str'], boolean: ['bool'] },
            // A value handed to a call is moved unless borrowed or of a type
            // that copies; a `let` with no written type takes its type from
            // its uses unless its value names it.
            callEffects: { handedValues: {
                borrowNodes: ['reference_expression'],
                copyTypes: ['i8', 'i16', 'i32', 'i64', 'i128', 'isize', 'u8', 'u16', 'u32', 'u64', 'u128', 'usize', 'f32', 'f64', 'bool', 'char'],
                fixedInitializers: ['struct_expression', 'string_literal', 'raw_string_literal', 'boolean_literal', 'char_literal'],
            } },
            testUnits: (fileEntry, helpers) => require('./rust').testUnits(fileEntry, helpers),
            testRunnerFamily: 'rust',
            testFileNames: [/(^|\/)tests\/[^/]+\.rs$/],
            // `-> impl Trait` hides the type but leaks the value's auto traits.
            inferredReturnForms: ['opaque', 'evaluated'],
            // `-> !` is the one way a function says it never returns (no
            // alias of the never type is stable). A block ends in its last
            // expression; a macro's expansion is not read.
            neverReturnTypes: ['!'],
            pathEnds: { calls: 'declared', blockValues: true, unitTypes: ['()'], unitWhenUnwritten: true, neverAliases: false,
                neverMacros: ['panic', 'unreachable', 'todo', 'unimplemented'],
                returningMacros: ['println', 'eprintln', 'print', 'eprint', 'dbg', 'assert', 'assert_eq', 'assert_ne',
                    'debug_assert', 'debug_assert_eq', 'debug_assert_ne', 'write', 'writeln', 'format', 'vec'] },
            // A tuple struct's or tuple variant's name is its constructor.
            calledDeclarations: { positionalFields: { list: 'ordered_field_declaration_list', field: 'type' } },
            // `async fn` returns an anonymous future whose auto traits
            // (Send, Sync) come from what the body holds across an await.
            asyncReturnIsOpaque: true,
            compileTimeCallableMarkers: ['const'],
            selfParam: ['self', '&self', '&mut self', 'mut self'],
            inherentMethodsPrecedeTraitImpls: true,
            derefFieldAccess: true,
            nameReferenceFamily: 'rust',
            // Members live in impl blocks, separate from the declaration
            // of the type. Resolve the written self type in the impl scope.
            implementationOwnerSyntax: { node: 'impl_item', field: 'type' },
            staticEnumReferenceSyntax: true,
            valuePatternConstants: true,
            moduleValueLookup: true,
            typeArgumentValues: 'generic-parameter',
            // A struct's fields are reached through a value (`x.f`, struct
            // expressions and patterns); a type path `T::f` names an
            // associated item (fix #431).
            typePathReachesFields: false,
            hasDynamicImports: false,
            moduleTypeIdentity: true,
            // Same-scope definitions of one name are configuration
            // alternatives selected by `#[cfg]` (fix #376).
            conditionalDefinitions: 'attribute',
            typeQualifiedCallStyle: 'path',
            // A path segment's case tells a type from a module (CamelCase
            // types, snake_case modules: the language's naming lints); C++
            // namespaces are not case-coded, its qualifiers are resolved by
            // name lookup (fix #427).
            caseCodedPathQualifiers: true,
            standardPathRoots: ['std', 'core', 'alloc'],
            // Call records say whether their value is consumed where it is
            // produced (`valueConsumed`, `consumingMethod`; fix #371).
            callValueFacts: true,
            memberAccessNeverMethod: true,
            fieldsAndMethodsSeparate: true,
            bareValueMemberScope: 'imports',
            genericBoundDispatchClosed: true,
            macroTemplateBodies: true,
            // Macro invocations are written `name!(...)` / `#[name]`: a
            // separate namespace from fns and values (fix #377).
            macroInvocationSyntax: 'marked',
            // A fn declared inside a fn body is an item of that block: a
            // bare path outside the block never names it (fix #377).
            nestedItemsBlockScoped: true,
            // A name resolves through the scopes that bind it, innermost
            // first: block items and `use` declarations, then the module's
            // items and explicit `use` bindings, then its globs, with types,
            // values and macros in separate namespaces (fix #422,
            // core/rust-names.js).
            itemScopeResolution: true,
            // A file-based mod declaration searches specific layouts. Test
            // the new path alone so a competing foo/mod.rs is visible even
            // when the resolver finds the original foo.rs first.
            competesForModuleFile(file, entry, detail, added) {
                if (detail.type !== 'mod') return null;
                const { rustInlineModules, rustModDeclarationFiles } = require('../core/imports');
                const inline = rustInlineModules(entry);
                // A line-only scope cannot distinguish a sibling declaration
                // from a child on the same line as an opening or closing brace.
                if (inline.some(mod => mod.startLine === detail.line || mod.endLine === detail.line)) return true;
                return rustModDeclarationFiles(file, entry, candidate => candidate === added, inline).has(detail.module);
            },
            // Names every module sees without a `use` (the std prelude of
            // editions 2015-2024 and the primitive types): a name no `use`,
            // glob or item binds must be one of them, or come from a macro
            // expansion (fix #386).
            implicitPreludeNames: new Set([
                'Option', 'Some', 'None', 'Result', 'Ok', 'Err', 'Vec', 'String', 'Box',
                'ToString', 'ToOwned', 'Clone', 'Copy', 'Send', 'Sync', 'Sized', 'Unpin',
                'Drop', 'Fn', 'FnMut', 'FnOnce', 'AsyncFn', 'AsyncFnMut', 'AsyncFnOnce',
                'Iterator', 'IntoIterator', 'Extend', 'DoubleEndedIterator', 'ExactSizeIterator',
                'FromIterator', 'Default', 'Eq', 'PartialEq', 'Ord', 'PartialOrd', 'AsRef',
                'AsMut', 'Into', 'From', 'TryFrom', 'TryInto', 'Future', 'IntoFuture', 'Debug',
                'Hash', 'bool', 'char', 'str', 'u8', 'u16', 'u32', 'u64', 'u128', 'usize',
                'i8', 'i16', 'i32', 'i64', 'i128', 'isize', 'f32', 'f64',
            ]),
            testFileCandidates: (base, ext) => [`${base}_test.rs`],
            testDirs: ['tests'],
        },
    },
    java: {
        name: 'java',
        extensions: ['.java'],
        treeSitterLang: 'java',
        module: () => require('./java'),
        treeSitterModule: () => require('tree-sitter-java'),
        // tree-sitter-java misreads a type annotation before a variable
        // arity parameter's `...` (`Object @Nullable ... args`, JLS 8.4.1).
        parseRecovery: () => require('./java').recoverTypeAnnotatedVarargs,
        traits: {
            ...NOMINAL_TRAITS,
            callExpressionSyntax: 'java',
            // No call ends a path for javac (`System.exit` before the end
            // of an `int` method is still a missing return); a statement
            // that cannot be reached is an error.
            pathEnds: { calls: null, unitTypes: ['void'], unreachableRejected: true },
            checkedCatchCheck: { uncheckedRoots: ['Throwable', 'Exception', 'RuntimeException', 'Error'] },
            testUnits: (fileEntry, helpers) => require('./java').testUnits(fileEntry, helpers),
            testCodeGate: (fileEntry, projectDeclaresType) => require('./java').testCodeGate(fileEntry, projectDeclaresType),
            testRunnerFamily: 'java',
            testFileNames: [/^Test[^/]*\.java$/, /Tests?\.java$/, /TestCase\.java$/, /IT\.java$/],
            // A method overrides/implements every supertype's same-signature
            // member, an inherited one included (JLS 8.4.8) (fix #426).
            memberFillsSupertypeSlots: true,
            inheritedMemberFillsSlots: true,
            superReceiver: 'super',
            hasConstructors: true,
            implicitBaseConstruction: { classes: ['class_declaration'], headerField: 'superclass',
                constructors: ['constructor_declaration'], delegationNodes: ['explicit_constructor_invocation'],
                ownerScope: node => require('./java').implicitOwnerScope(node),
                baseKinds: ['class'], separator: '.' },
            keywordConstructorDelegation: true,
            constructorArgumentNodes: {
                delegation: { nodeType: 'explicit_constructor_invocation', argsField: 'arguments' },
                enum: { nodeType: 'enum_constant', argsField: 'arguments' },
            },
            fieldsAndMethodsSeparate: true,
            nameReferenceFamily: 'java',
            staticEnumReferenceSyntax: true,
            closedQueryBodies: ['method_declaration', 'constructor_declaration',
                'compact_constructor_declaration', 'lambda_expression'],
            staticValueImportSyntax: tree => require('./java').staticValueImportSyntax(tree),
            // Pattern variables are scoped by the pattern's flow (fix #420).
            patternBindingReach: (binding, reference) => require('./java').patternBindingReach(binding, reference),
            implicitEnumCaseLabels: true,
            standardPathRoots: ['java', 'javax'],
            typeNameScoping: 'package-on-demand',
            typeNameSourceCanonical: (source, parseError, lines) => lazyJavaUnicodeModule().typeNameSourceCanonical(source, parseError, lines),
            typeNameOwnersAt: (source, site) => lazyJavaUnicodeModule().typeNameOwnersAt(source, site),
            typeNamedSourceFile: true,
            // The public top-level types of java.lang (JDK 8-21, preview
            // included): a spec-level list, not project knowledge.
            implicitTypeImport: { module: 'java.lang', names: new Set([
                'AbstractMethodError', 'Appendable', 'ArithmeticException',
                'ArrayIndexOutOfBoundsException', 'ArrayStoreException', 'AssertionError',
                'AutoCloseable', 'Boolean', 'BootstrapMethodError', 'Byte', 'Character',
                'CharSequence', 'Class', 'ClassCastException', 'ClassCircularityError',
                'ClassFormatError', 'ClassLoader', 'ClassNotFoundException', 'ClassValue',
                'CloneNotSupportedException', 'Cloneable', 'Comparable', 'Compiler', 'Deprecated',
                'Double', 'Enum', 'EnumConstantNotPresentException', 'Error', 'Exception',
                'ExceptionInInitializerError', 'Float', 'FunctionalInterface',
                'IllegalAccessError', 'IllegalAccessException', 'IllegalArgumentException',
                'IllegalCallerException', 'IllegalMonitorStateException', 'IllegalStateException',
                'IllegalThreadStateException', 'IncompatibleClassChangeError',
                'IndexOutOfBoundsException', 'InheritableThreadLocal', 'InstantiationError',
                'InstantiationException', 'Integer', 'InternalError', 'InterruptedException',
                'Iterable', 'LayerInstantiationException', 'LinkageError', 'Long',
                'MatchException', 'Math', 'Module', 'ModuleLayer', 'NegativeArraySizeException',
                'NoClassDefFoundError', 'NoSuchFieldError', 'NoSuchFieldException',
                'NoSuchMethodError', 'NoSuchMethodException', 'NullPointerException', 'Number',
                'NumberFormatException', 'Object', 'OutOfMemoryError', 'Override', 'Package',
                'Process', 'ProcessBuilder', 'ProcessHandle', 'Readable', 'Record',
                'ReflectiveOperationException', 'Runnable', 'Runtime', 'RuntimeException',
                'RuntimePermission', 'SafeVarargs', 'ScopedValue', 'SecurityException',
                'SecurityManager', 'Short', 'StackOverflowError', 'StackTraceElement',
                'StackWalker', 'StrictMath', 'String', 'StringBuffer', 'StringBuilder',
                'StringIndexOutOfBoundsException', 'StringTemplate', 'SuppressWarnings', 'System',
                'Thread', 'ThreadDeath', 'ThreadGroup', 'ThreadLocal', 'Throwable',
                'TypeNotPresentException', 'UnknownError', 'UnsatisfiedLinkError',
                'UnsupportedClassVersionError', 'UnsupportedOperationException', 'VerifyError',
                'VirtualMachineError', 'Void', 'WrongThreadException',
            ]) },
            selfParam: ['this'],
            allMethodsVirtual: true,
            hasArityOverloads: true,
            overloadPhases: 'strict-loose-variable',
            overloadFileSymbols: true,
            inheritedOverloadSignatures: true,
            interfaceMembersInMethodLookup: true,
            universalSupertype: 'Object',
            universalSupertypeMembers: { toString: 0, equals: 1, hashCode: 0, clone: 0, finalize: 0 },
            // Serialization callbacks and fields the JVM uses reflectively.
            languageProtocolMember: protocolMembers([
                // java.lang roots that implement java.io.Serializable (JDK API):
                // a project subclass inherits the contract (fix #380). Any
                // other out-of-project supertype but Object may implement it
                // too (`extends IOException`, `extends ArrayList`): possible.
                { names: ['readObject', 'writeObject', 'readResolve', 'writeReplace', 'readObjectNoData',
                    'serialVersionUID', 'serialPersistentFields'],
                member: true, owners: ['Serializable', 'Externalizable', 'Number', 'Throwable',
                    'Exception', 'RuntimeException', 'Error'],
                // Enum constants are serialized by name: readObject,
                // writeObject, readResolve, writeReplace, readObjectNoData and
                // serialVersionUID/serialPersistentFields of an enum type are
                // ignored (Java Object Serialization Specification 1.12).
                exceptOwnerKinds: ['enum'],
                possibleViaExternal: { except: JAVA_LANG_NOT_SERIALIZABLE, shape: javaSerializationShape } },
            ]),
            reflectionApi: {
                hintPattern: /\b(?:getMethod|getDeclaredMethod|getField|getDeclaredField|forName)\b/,
                members: [{ member: /^(?:getMethod|getDeclaredMethod|getField|getDeclaredField)$/, nameArg: 0 }],
                membersOnly: true,
                formatCalls: { 'String.format': 'percent' },
                selfTypeCalls: ['getClass'],
                typeLiteralNodes: ['class_literal'],
                // A class loaded by its name.
                unnamed: [{ callee: /^(?:java\.lang\.)?Class\.forName$/, qualified: true }],
            },
            bareCallReachesMethods: true,
            testFileCandidates: (base, ext) => [`${base}Test.java`, `${base}Tests.java`, `${base}TestCase.java`],
        },
    },
    c: {
        name: 'c',
        extensions: ['.c', '.h'],
        treeSitterLang: 'c',
        module: () => require('./c'),
        treeSitterModule: () => require('tree-sitter-c'),
        traits: {
            ...NOMINAL_TRAITS,
            scalarParameters: { kinds: ['parameter_declaration'], name: 'declarator', shadowable: false,
                types: ['_Bool', 'char', 'short', 'int', 'long', 'float', 'double'] },
            checkLiteralArguments: { smallInteger: ['int', 'short', 'long', 'long long', 'unsigned', 'unsigned int', 'unsigned short', 'unsigned long', 'unsigned long long', 'float', 'double'] },
            selfParam: null,
            packageScope: 'file',
            nameReferenceFamily: 'c',
            hasDynamicImports: false,
            exportVisibility: 'linkage',
            // Same-signature definitions in one file are `#if` alternatives.
            conditionalDefinitions: 'preprocessor',
            textualIncludes: true,
            // Function-like macros are invoked with call syntax: a call
            // spelled NAME( where #define NAME( is in effect is the macro
            // (fix #377).
            macroInvocationSyntax: 'call',
            usageKindsOnly: true,
            typeQualifiedCallStyle: 'static',
            bareCallReachesMethods: false,
            methodCallReachesFunctions: true,
            testFileCandidates: (base, ext) => [
                `${base}_test${ext}`, `test_${base}${ext}`, `${base}.test${ext}`,
            ],
            testDirs: ['test', 'tests'],
        },
    },
    cpp: {
        name: 'cpp',
        extensions: ['.cc', '.cpp', '.cxx', '.c++', '.hpp', '.hh', '.hxx', '.h++'],
        treeSitterLang: 'cpp',
        module: () => require('./cpp'),
        treeSitterModule: () => require('tree-sitter-cpp'),
        traits: {
            ...NOMINAL_TRAITS,
            scalarParameters: { kinds: ['parameter_declaration', 'optional_parameter_declaration'], name: 'declarator', shadowable: false,
                types: ['bool', 'char', 'short', 'int', 'long', 'float', 'double'] },
            callExpressionSyntax: 'cpp',
            compatibleHeader: (index, before, after) => require('./cpp-call').defaultedMember(index, before, after),
            // `auto` / `decltype(auto)` return types are deduced from the body.
            // 'instantiated': a template's body is checked against each
            // caller's arguments.
            inferredReturnForms: ['placeholder', 'instantiated', 'evaluated'],
            virtualMemberChangesShape: true,
            compileTimeCallableMarkers: ['constexpr', 'consteval'],
            // An override overrides every base's virtual of its signature; an
            // inherited member never implements another base's pure virtual
            // (fix #426).
            memberFillsSupertypeSlots: true,
            virtualMemberModifiers: ['virtual', 'override'],
            hasConstructors: true,
            implicitBaseConstruction: { classes: ['class_specifier', 'struct_specifier'], headerNode: 'base_class_clause',
                constructors: ['function_definition', 'field_declaration', 'declaration'], defaultPotential: true,
                constructorInfo: (...args) => require('./c-family').implicitConstructorInfo(...args),
                ownerScope: node => require('./c-family').implicitOwnerScope(node),
                baseKinds: ['class', 'struct'], separator: '::' },
            functionalTypeConstruction: true,
            // `Color(1)` is a functional cast: one value, or none (`Color()`).
            calledDeclarations: { conversions: { enum: [0, 1] } },
            outOfClassMemberDefinitions: true,
            constructorArgumentNodes: { initializer: (...args) => require('./c-family').constructorInitializer(...args),
                delegation: { nodeType: 'field_initializer', argsNodeType: 'argument_list' } },
            isInvokedName: (node, options) => require('./c-family').isInvokedName(node, options),
            nameReferenceFamily: 'c',
            typeArgumentValues: 'ordinary',
            // A call's arguments may expand a parameter pack (`f(params...)`):
            // the written count is not the argument count (fix #430).
            packExpansionArguments: true,
            selfParam: ['this'],
            packageScope: 'file',
            hasDynamicImports: false,
            conditionalDefinitions: 'preprocessor',
            exportVisibility: 'linkage',
            textualIncludes: true,
            // Function-like macros are invoked with call syntax: a call
            // spelled NAME( where #define NAME( is in effect is the macro
            // (fix #377).
            macroInvocationSyntax: 'call',
            usageKindsOnly: true,
            typeQualifiedCallStyle: 'path',
            standardPathRoots: ['std'],
            hasArityOverloads: true,
            userDefinedConversions: 'constructors-and-operators',
            // Range-for lowers onto member begin()/end() with no name token.
            // The standard library's traits read member types by name
            // (fix #427): std::iterator_traits (value_type, difference_type,
            // pointer, reference, iterator_category, iterator_concept),
            // std::pointer_traits (element_type), container adaptors
            // (size_type, const_reference), transparent comparators.
            languageProtocolMember: protocolMembers([
                { names: ['begin', 'end'], member: true },
                { names: ['value_type', 'difference_type', 'pointer', 'reference', 'iterator_category',
                    'iterator_concept', 'element_type', 'size_type', 'const_reference', 'is_transparent'],
                member: true, typeMember: true },
            ]),
            // C++ instance dispatch is virtual only when the declaration
            // explicitly says virtual/override (unlike Java's implicit rule).
            explicitVirtualDispatch: true,
            bareCallReachesMethods: true,
            // `obj.f()` performs member lookup and cannot bind a namespace
            // free function. `ns::f()` remains supported through isPathCall.
            methodCallReachesFunctions: false,
            testFileCandidates: (base, ext) => [
                `${base}_test${ext}`, `test_${base}${ext}`, `${base}.test${ext}`,
            ],
            testDirs: ['test', 'tests'],
        },
    },
    csharp: {
        name: 'csharp',
        extensions: ['.cs', '.csx'],
        treeSitterLang: 'c_sharp',
        module: () => require('./csharp'),
        treeSitterModule: () => require('tree-sitter-c-sharp'),
        traits: {
            ...NOMINAL_TRAITS,
            scalarParameters: { kinds: ['parameter'], name: 'name', shadowable: false,
                types: ['bool', 'char', 'string', 'int', 'sbyte', 'byte', 'short', 'ushort', 'uint', 'long', 'ulong', 'float', 'double', 'decimal'] },
            callExpressionSyntax: 'csharp',
            // `M(out var x)` declares `x` in the block that holds the call.
            callEffects: { argumentDeclarations: ['declaration_expression'] },
            // No call ends a path for the compiler. No unit type is listed:
            // an `out` parameter must be assigned on every path that leaves
            // a `void` method.
            pathEnds: { calls: null, unitTypes: [] },
            testUnits: (fileEntry, helpers) => require('./csharp').testUnits(fileEntry, helpers),
            testCodeGate: (fileEntry, projectDeclaresType) => require('./csharp').testCodeGate(fileEntry, projectDeclaresType),
            testRunnerFamily: 'dotnet',
            testFileNames: [/Tests?\.cs$/],
            // Interface mapping takes inherited members (C# spec 18.6.5); a
            // `new` member hides the inherited one, starting a slot of its
            // own (fix #426).
            memberFillsSupertypeSlots: true,
            inheritedMemberFillsSlots: true,
            superReceiver: 'base',
            memberHidingModifier: 'new',
            virtualMemberModifiers: ['virtual', 'abstract', 'override'],
            hasConstructors: true,
            implicitBaseConstruction: { classes: ['class_declaration', 'record_declaration'], headerNode: 'base_list',
                constructors: ['constructor_declaration'], delegationNodes: ['constructor_initializer'],
                ownerScope: node => require('./csharp').implicitOwnerScope(node),
                firstBaseOnly: true, referenceTypesOnly: true, baseKinds: ['class', 'record'], separator: '.' },
            keywordConstructorDelegation: true,
            // A use of a constructor is a use of its type (fix #430): a
            // `: this(..)` initializer depends on the type as `: base(..)`
            // depends on the base.
            constructorUsesAreTypeReferences: true,
            plainQueryTree: false,
            isInvokedName: (node, options) => require('./csharp').isInvokedName(node, options),
            nameReferenceFamily: 'csharp',
            staticEnumReferenceSyntax: true,
            enumReferenceContext: node => ({
                scopes: require('./csharp-scope').usingScopesOf(node),
                directives: require('./csharp').queryUsingDirectives(node.tree),
            }),
            closedQueryBodies: ['method_declaration', 'constructor_declaration', 'destructor_declaration',
                'operator_declaration', 'conversion_operator_declaration', 'local_function_statement',
                'accessor_declaration', 'lambda_expression', 'anonymous_method_expression'],
            queryBodyViews: tree => require('./csharp').queryBodyViews(tree),
            queryBodyTree: (...args) => require('./csharp').queryBodyTree(...args),
            standardPathRoots: ['System'],
            conditionalDefinitions: 'preprocessor',
            typeNameScoping: 'namespace-usings',
            platformTypeForms: { nullable: 'System.Nullable', tuple: 'System.ValueTuple' },
            constructorArgumentNodes: {
                delegation: { nodeType: 'constructor_initializer', argsNodeType: 'argument_list' },
                targetTyped: { nodeType: 'implicit_object_creation_expression', argsNodeType: 'argument_list', atStart: true },
            },
            genericArityIsIdentity: true,
            typeArgumentsFromArgumentsOnly: true,
            selfParam: ['this', 'base'],
            packageScope: 'namespace',
            hasDynamicImports: false,
            hasArityOverloads: true,
            userDefinedConversions: 'operators',
            bareCallReachesMethods: true,
            // The type the compiler synthesizes for top-level statements: a
            // local function there has no other class in lexical scope.
            topLevelStatementsType: 'Program',
            inheritedOverloadSignatures: true,
            typeQualifiedCallStyle: 'static',
            universalSupertype: 'Object',
            universalSupertypeMembers: { ToString: 0, Equals: 1, GetHashCode: 0, Finalize: 0 },
            docCrefReferences: true,
            methodGroupReferences: true,
            methodGroupReceiver: node => require('./csharp').methodGroupReceiver(node),
            accessorReferenceShape: (tree, usage) => require('./csharp').accessorReferenceShape(tree, usage),
            accessorTypeSyntax: text => require('./csharp').accessorTypeSyntax(text),
            staticImportsDeclaredOnly: true,
            // Pattern-bound members the compiler lowers syntax onto
            // (foreach, await, deconstruction) - invoked with no name token.
            languageProtocolMember: protocolMembers([
                { names: ['GetEnumerator', 'GetAsyncEnumerator', 'MoveNext', 'MoveNextAsync', 'Current',
                    'GetAwaiter', 'GetResult', 'IsCompleted', 'OnCompleted', 'UnsafeOnCompleted',
                    'Deconstruct'], member: true },
            ]),
            // Compiler-required types a feature's lowering names (C# spec;
            // polyfilled by projects targeting older frameworks).
            languageProtocolType: protocolTypes([
                { names: ['IsExternalInit'], namespace: 'System.Runtime.CompilerServices', features: ['init'] },
                { names: ['RequiredMemberAttribute', 'CompilerFeatureRequiredAttribute'],
                    namespace: 'System.Runtime.CompilerServices', features: ['required'] },
                { names: ['ExtensionAttribute'], namespace: 'System.Runtime.CompilerServices',
                    features: ['extension-method'] },
                { names: ['NullableAttribute', 'NullableContextAttribute', 'NullablePublicOnlyAttribute'],
                    namespace: 'System.Runtime.CompilerServices', features: ['nullable'] },
                { names: ['IsByRefLikeAttribute'], namespace: 'System.Runtime.CompilerServices', features: ['ref-struct'] },
                { names: ['IsReadOnlyAttribute'], namespace: 'System.Runtime.CompilerServices', features: ['readonly'] },
                { names: ['IsUnmanagedAttribute'], namespace: 'System.Runtime.CompilerServices', features: ['unmanaged'] },
                { names: ['TupleElementNamesAttribute'], namespace: 'System.Runtime.CompilerServices',
                    features: ['tuple-names'] },
                { names: ['Index', 'Range'], namespace: 'System', features: ['index-range'] },
            ]),
            reflectionApi: {
                hintPattern: /\b(?:GetMethod|GetProperty|GetField|GetMember)\b/,
                members: [{ member: /^(?:GetMethod|GetProperty|GetField|GetMember)$/, nameArg: 0 }],
                membersOnly: true,
                formatCalls: { 'string.Format': 'brace', 'String.Format': 'brace' },
                selfTypeCalls: ['GetType'],
                typeLiteralNodes: ['typeof_expression'],
            },
            testFileCandidates: (base, ext) => [
                `${base}Tests${ext}`, `${base}Test${ext}`, `${base}.Tests${ext}`,
            ],
            testDirs: ['test', 'tests'],
        },
    },
    html: {
        name: 'html',
        extensions: ['.html', '.htm'],
        treeSitterLang: 'html',
        module: () => require('./html'),
        treeSitterModule: () => require('tree-sitter-html'),
        traits: {
            ...STRUCTURAL_TRAITS,
            checkTypedComment: text => /@ts-check\b|@(?:param|type|returns?)\s*\{/.test(text),
            restrictedLineBreaks: true,
            checkDirectiveComment: text => require('./javascript').checkDirectiveComment(text),
            checkFileDirectiveComment: text => require('./javascript').checkFileDirectiveComment(text),
            checkDirectiveTarget: 'next-line',
            checkDirectiveBarrier: text => text.startsWith('/*'),
            lenientCallArity: true,
            guardedTrailingParameters: (node, params) => require('./javascript').guardedTrailingParameters(node, params),
            // Embedded scripts supply their own parse trees.
            physicalCallTokenSyntax: false,
            // The script source with its rows and columns kept, parsed in its
            // own language where an edit reads tokens (fix #419).
            embeddedSyntax: {
                language: 'javascript',
                source: (content, parser) => {
                    const html = require('./html');
                    return html.buildVirtualJSContent(content, html.extractScriptBlocks(content, parser));
                },
                searchToken: () => require('./html').createSearchTokenClassifier(),
                renameRisk: (...args) => require('./html').scriptRenameRisk(...args),
                callVisibility: (content, parser) => require('./html').scriptCallVisibility(content, parser),
            },
            constructorInheritance: { ...STRUCTURAL_TRAITS.constructorInheritance, syntaxLanguage: 'javascript',
                source: (content, parser) => {
                    const html = require('./html');
                    return html.buildVirtualJSContent(content, html.extractScriptBlocks(content, parser));
                } },
            valueScopes: (content, parser) => require('./html')
                .extractScriptBlocks(content, parser, { includeScopes: true }),
            selfParam: ['this'],
            storedPromises: true,
            knownAsyncGlobals: ['fetch'],
            testFileCandidates: (base, ext) => [`${base}.test${ext}`, `${base}.spec${ext}`],
        },
    }
};

// Extension to language mapping
const EXT_MAP = {};
for (const [langName, config] of Object.entries(LANGUAGES)) {
    for (const ext of config.extensions) {
        EXT_MAP[ext] = langName;
    }
}

/**
 * Load tree-sitter module (lazy)
 * @returns {object} TreeSitter class
 */
function loadTreeSitter() {
    if (!TreeSitter) {
        try {
            TreeSitter = require('tree-sitter');
        } catch (e) {
            throw new UcnError(
                'tree-sitter is required but not installed.\n' +
                'Install with: npm install',
                { cause: e }
            );
        }
        _installNodeTypeCache(TreeSitter);
        _installNodeParentCache(TreeSitter);
        _installNodeFieldCaches(TreeSitter);
    }
    return TreeSitter;
}

// Immutable facts of a node wrapper, read natively once (fix #385). They
// live in one record per wrapper, created with every field at once (fix
// #388): a wrapper gains a single property whichever fact is read first,
// instead of one per fact in read order.
const NODE_FACTS = Symbol('ucn.nodeFacts');
const UNREAD = Symbol('ucn.unread');

function NodeFacts() {
    this.parent = UNREAD;
    this.startIndex = -1;
    this.endIndex = -1;
    this.fields = null;
    this.namedChildren = null;
}

// Internal read of a node's named children without a defensive copy: the
// caller never mutates the array (the flat node list builder in utils.js).
const NAMED_CHILDREN_LIST = Symbol.for('ucn.namedChildrenList');
const NO_CHILDREN = Object.freeze([]);

function nodeFactsOf(node) {
    let facts = node[NODE_FACTS];
    if (facts === undefined) {
        facts = new NodeFacts();
        node[NODE_FACTS] = facts;
    }
    return facts;
}

/**
 * Same discipline as the parent cache for the other immutable facts hot
 * walks re-read: byte offsets and field children (fix #385).
 */
function _installNodeFieldCaches(TS) {
    try {
        const base = TS?.SyntaxNode?.prototype;
        if (!base) return;
        const startDesc = Object.getOwnPropertyDescriptor(base, 'startIndex');
        if (startDesc?.get && !startDesc.set) {
            const nativeStart = startDesc.get;
            Object.defineProperty(base, 'startIndex', {
                configurable: true,
                get() {
                    const facts = nodeFactsOf(this);
                    let value = facts.startIndex;
                    if (value < 0) {
                        value = nativeStart.call(this);
                        facts.startIndex = value;
                    }
                    return value;
                },
            });
        }
        const endDesc = Object.getOwnPropertyDescriptor(base, 'endIndex');
        if (endDesc?.get && !endDesc.set) {
            const nativeEnd = endDesc.get;
            Object.defineProperty(base, 'endIndex', {
                configurable: true,
                get() {
                    const facts = nodeFactsOf(this);
                    let value = facts.endIndex;
                    if (value < 0) {
                        value = nativeEnd.call(this);
                        facts.endIndex = value;
                    }
                    return value;
                },
            });
        }
        // Named children (fix #388): the flat node list reads every named
        // node's children once; later reads of the same node (child loops,
        // counts, walks) are served from that array. Callers always get a
        // fresh array, as from the binding.
        const namedDesc = Object.getOwnPropertyDescriptor(base, 'namedChildren');
        const countDesc = Object.getOwnPropertyDescriptor(base, 'namedChildCount');
        const firstDesc = Object.getOwnPropertyDescriptor(base, 'firstNamedChild');
        const lastDesc = Object.getOwnPropertyDescriptor(base, 'lastNamedChild');
        const nativeNamedChild = base.namedChild;
        if (namedDesc?.get && !namedDesc.set && countDesc?.get && !countDesc.set &&
            firstDesc?.get && !firstDesc.set && lastDesc?.get && !lastDesc.set &&
            typeof nativeNamedChild === 'function') {
            const nativeNamed = namedDesc.get;
            const nativeCount = countDesc.get;
            const nativeFirst = firstDesc.get;
            const nativeLast = lastDesc.get;
            // A leaf's empty list is not stored unless the node already has
            // a facts record: most named nodes are leaves, and a record per
            // leaf would only hold an empty array (build-worker RSS).
            const namedList = node => {
                const existing = node[NODE_FACTS];
                if (existing !== undefined && existing.namedChildren !== null) return existing.namedChildren;
                const list = nativeNamed.call(node);
                if (list.length > 0) nodeFactsOf(node).namedChildren = list;
                else if (existing !== undefined) existing.namedChildren = NO_CHILDREN;
                return list;
            };
            Object.defineProperty(base, NAMED_CHILDREN_LIST, {
                configurable: true,
                writable: true,
                value(parent) {
                    const children = namedList(this);
                    // The traversal already knows this native child edge.
                    // Keep leaf facts lazy: an empty list alone needs none.
                    const facts = this[NODE_FACTS];
                    if (parent !== undefined && facts !== undefined) facts.parent = parent;
                    return children;
                },
            });
            Object.defineProperty(base, 'namedChildren', {
                configurable: true,
                get() { return namedList(this).slice(); },
            });
            const cachedList = node => {
                const facts = node[NODE_FACTS];
                return facts === undefined ? null : facts.namedChildren;
            };
            Object.defineProperty(base, 'namedChildCount', {
                configurable: true,
                get() {
                    const list = cachedList(this);
                    return list === null ? nativeCount.call(this) : list.length;
                },
            });
            Object.defineProperty(base, 'namedChild', {
                configurable: true,
                writable: true,
                value(index) {
                    const list = cachedList(this);
                    if (list !== null && Number.isInteger(index) && index >= 0 && index < list.length) {
                        return list[index];
                    }
                    return nativeNamedChild.call(this, index);
                },
            });
            Object.defineProperty(base, 'firstNamedChild', {
                configurable: true,
                get() {
                    const list = cachedList(this);
                    return list === null ? nativeFirst.call(this) : (list.length > 0 ? list[0] : null);
                },
            });
            Object.defineProperty(base, 'lastNamedChild', {
                configurable: true,
                get() {
                    const list = cachedList(this);
                    return list === null ? nativeLast.call(this) : (list.length > 0 ? list[list.length - 1] : null);
                },
            });
        }
        const nativeField = base.childForFieldName;
        if (typeof nativeField === 'function') {
            Object.defineProperty(base, 'childForFieldName', {
                configurable: true,
                writable: true,
                value(fieldName) {
                    const facts = nodeFactsOf(this);
                    let fields = facts.fields;
                    if (fields === null) {
                        fields = new Map();
                        facts.fields = fields;
                    } else if (fields.has(fieldName)) {
                        return fields.get(fieldName);
                    }
                    const child = nativeField.call(this, fieldName);
                    fields.set(fieldName, child);
                    return child;
                },
            });
        }
    } catch { /* stock accessors keep working */ }
}

/**
 * Make SyntaxNode#parent a native call only once per node wrapper.
 *
 * The binding returns one wrapper object per node of a tree (its node cache),
 * trees are never edited here, and a node's parent is immutable, so the first
 * native read is stored on the wrapper and later reads are property hits.
 * Enclosing-scope helpers climb to the translation unit from every call
 * site and declaration; on C++ headers those climbs were the single largest
 * native-bridge cost of a cold build (fix #385).
 */
function _installNodeParentCache(TS) {
    try {
        const base = TS?.SyntaxNode?.prototype;
        const desc = base && Object.getOwnPropertyDescriptor(base, 'parent');
        if (!desc?.get || desc.set) return; // shape changed upstream: leave it alone
        const nativeGet = desc.get;
        Object.defineProperty(base, 'parent', {
            configurable: true,
            get() {
                const facts = nodeFactsOf(this);
                let parent = facts.parent;
                if (parent === UNREAD) {
                    parent = nativeGet.call(this);
                    facts.parent = parent;
                }
                return parent;
            },
        });
    } catch { /* stock getter keeps working */ }
}

/**
 * Make SyntaxNode#type a cheap data-property read.
 *
 * The binding generates one node subclass per grammar type id and intends
 * `nodeSubclass.prototype.type = typeName` to shadow the base getter — but
 * SyntaxNode.prototype.type is a getter-only accessor, so that plain
 * assignment silently no-ops and EVERY `.type` read marshals into native
 * code. Hot walks read `.type` many times per node; on a ~300-file build
 * this getter alone costs seconds.
 *
 * A node's type is immutable and each generated subclass maps to exactly
 * one grammar type, so the first native read per CLASS plants the string as
 * a data property on that class's prototype — all later reads on any node
 * of that type are plain property hits. Nodes using the base class itself
 * (anonymous tokens, ERROR) keep the native getter.
 */
function _installNodeTypeCache(TS) {
    try {
        const base = TS?.SyntaxNode?.prototype;
        const desc = base && Object.getOwnPropertyDescriptor(base, 'type');
        if (!desc?.get || desc.set) return; // shape changed upstream — leave it alone
        const nativeGet = desc.get;
        Object.defineProperty(base, 'type', {
            configurable: true,
            get() {
                const t = nativeGet.call(this);
                const ctor = this.constructor;
                if (ctor && ctor !== TS.SyntaxNode && ctor.prototype instanceof TS.SyntaxNode) {
                    Object.defineProperty(ctor.prototype, 'type', {
                        value: t, configurable: true
                    });
                }
                return t;
            }
        });
    } catch { /* stock getter keeps working */ }
}

/**
 * Get or create parser for a language
 * @param {string} language - Language name
 * @returns {object} Tree-sitter parser instance
 */
function getParser(language) {
    if (parsers[language]) return parsers[language];

    const TS = loadTreeSitter();
    const parser = new TS();
    const config = LANGUAGES[language];

    if (!config) {
        throw new UcnError(`Unsupported language: ${language}`);
    }

    try {
        const lang = config.treeSitterModule();
        parser.setLanguage(lang);
    } catch (e) {
        throw new UcnError(
            `Failed to load tree-sitter grammar for ${language}.\n` +
            `Install with: npm install tree-sitter-${language}\n` +
            `Original error: ${e.message}`,
            { cause: e }
        );
    }

    parsers[language] = parser;
    parserLanguages.set(parser, language);
    return parser;
}

// The language each cached parser reads, for grammar-gap recovery (fix #428).
const parserLanguages = new WeakMap();

/**
 * Detect language from file path
 * @param {string} filePath - File path
 * @returns {string|null} Language name or null if unsupported
 */
function detectLanguage(filePath, projectRoot = null) {
    const rawExt = path.extname(filePath);
    const ext = rawExt.toLowerCase();
    if (ext === '.h') {
        const { detectHeaderLanguage } = require('../core/compilation-database');
        return detectHeaderLanguage(filePath, projectRoot);
    }
    return EXT_MAP[ext] || null;
}

/**
 * Get the normalized v5 adapter for a language.
 * @param {string} language - Language name
 * @returns {object} Language adapter
 */
function getLanguageAdapter(language) {
    if (adapters[language]) return adapters[language];
    const config = LANGUAGES[language];
    if (!config) {
        throw new UcnError(`Unsupported language: ${language}`);
    }
    adapters[language] = createLanguageAdapter(config);
    return adapters[language];
}

/**
 * Check if a language is supported
 * @param {string} language - Language name
 * @returns {boolean}
 */
function isSupported(language) {
    return language in LANGUAGES;
}

/**
 * Get all supported extensions
 * @returns {string[]}
 */
function getSupportedExtensions() {
    return Object.keys(EXT_MAP);
}

/**
 * Get all supported languages
 * @returns {string[]}
 */
function getSupportedLanguages() {
    return Object.keys(LANGUAGES);
}

// Buffer size for tree-sitter parser (workaround for default 32KB limit)
// Default 1MB handles most files; can be overridden via UCN_BUFFER_SIZE env var
const DEFAULT_BUFFER_SIZE = 1024 * 1024; // 1MB
const MAX_BUFFER_SIZE = 64 * 1024 * 1024; // 64MB cap
const SMALL_BUFFER_SIZE = 32 * 1024;

const PARSE_OPTIONS = {
    bufferSize: parseInt(process.env.UCN_BUFFER_SIZE, 10) || DEFAULT_BUFFER_SIZE
};

/**
 * Get parse options with dynamic buffer sizing based on content size
 * @param {number} contentLength - Length of content to parse
 * @returns {object} Parse options with appropriate buffer size
 */
function getParseOptions(contentLength = 0) {
    // Start with configured/default size, scale up for large files
    // Buffer needs room for syntax tree which can be 2-3x content size
    const minBuffer = parseInt(process.env.UCN_BUFFER_SIZE, 10) || DEFAULT_BUFFER_SIZE;
    const scaledBuffer = Math.max(minBuffer, contentLength * 3);
    const bufferSize = Math.min(scaledBuffer, MAX_BUFFER_SIZE);
    return { bufferSize };
}

/**
 * Safely parse content with automatic buffer retry on failure
 * @param {object} parser - tree-sitter parser instance
 * @param {string} content - Source code to parse
 * @param {object} oldTree - Previous tree for incremental parsing (optional)
 * @param {object} options - Additional parse options
 * @returns {object} Parsed tree
 */
// Single-entry parse cache: during indexFile(), the same (parser, content) is parsed
// 5 times (findFunctions + findClasses + findStateObjects + findImports + findExports).
// Caching the last result eliminates 4 out of 5 parses per file (80% reduction).
let _lastParseParser = null;
let _lastParseContent = null;
let _lastParseTree = null;
// The plain parse of the file an analysis reads (fix #436): a language may
// parse other views of the source after it (recoveries, configurations),
// and an index-time fact of the literal tree then needs no second parse.
let _literalCapture = null;

/** Remember the tree of the next plain parse of exactly (parser, content). */
function captureLiteralParse(parser, content) {
    _literalCapture = { parser, content, tree: null };
}

/** The tree captureLiteralParse remembered (null if none), ending the capture. */
function takeLiteralParse() {
    const capture = _literalCapture;
    _literalCapture = null;
    return capture?.tree || null;
}

function noteLiteralParse(parser, content, tree) {
    if (_literalCapture && !_literalCapture.tree && tree && parser === _literalCapture.parser &&
        content === _literalCapture.content) _literalCapture.tree = tree;
}

function safeParse(parser, content, oldTree = undefined, options = {}) {
    // Fast path: return cached tree if same parser and content (no oldTree override)
    if (!oldTree && parser === _lastParseParser && content === _lastParseContent && _lastParseTree) {
        noteLiteralParse(parser, content, _lastParseTree);
        return _lastParseTree;
    }

    const contentLength = content.length;

    // Try with escalating buffer sizes. The first holds the content with
    // room to spare but no more: a 1MB buffer for a one-line probe or a
    // macro body costs 20x the parse itself (fix #396).
    const bufferSizes = [
        parseInt(process.env.UCN_BUFFER_SIZE, 10) ||
            Math.min(DEFAULT_BUFFER_SIZE, Math.max(SMALL_BUFFER_SIZE, contentLength * 2)),
        DEFAULT_BUFFER_SIZE,
        Math.max(DEFAULT_BUFFER_SIZE, contentLength * 2),
        Math.max(4 * 1024 * 1024, contentLength * 3),
        Math.max(16 * 1024 * 1024, contentLength * 4),
        MAX_BUFFER_SIZE
    ].filter((size, i, arr) => i === 0 || size > arr[i - 1]); // Remove duplicates

    let lastError;
    for (const bufferSize of bufferSizes) {
        try {
            let tree = parser.parse(content, oldTree, { ...options, bufferSize });
            // A language whose grammar misses a construct of valid source
            // recovers that construct by a reparse with the construct's
            // inert tokens blanked (positions unchanged, fix #428).
            const recovery = oldTree ? null : LANGUAGES[parserLanguages.get(parser)]?.parseRecovery;
            if (recovery && tree?.rootNode?.hasError) {
                const recovered = recovery()(tree, content,
                    text => parser.parse(text, undefined, { ...options, bufferSize }));
                if (recovered) tree = recovered;
            }
            // Cache the result for same-(parser, content) reuse
            if (!oldTree) {
                _lastParseParser = parser;
                _lastParseContent = content;
                _lastParseTree = tree;
                noteLiteralParse(parser, content, tree);
            }
            return tree;
        } catch (e) {
            lastError = e;
            // Only retry on buffer-related errors
            // tree-sitter throws "Invalid argument" when buffer is too small
            const msg = e.message?.toLowerCase() || '';
            if (!msg.includes('buffer') &&
                !msg.includes('memory') &&
                !msg.includes('alloc') &&
                !msg.includes('invalid argument')) {
                throw e; // Non-buffer error, don't retry
            }
            // Continue to next buffer size
        }
    }

    // All attempts failed
    throw lastError;
}

/**
 * Get trait object for a language.
 * @param {string} language - Language name (e.g. 'go', 'python')
 * @returns {object|undefined} Trait object or undefined if unknown language
 */
function langTraits(language) {
    return LANGUAGES[language]?.traits;
}

module.exports = {
    detectLanguage,
    getParser,
    getLanguageAdapter,
    isSupported,
    getSupportedExtensions,
    getSupportedLanguages,
    LANGUAGES,
    PARSE_OPTIONS,
    getParseOptions,
    safeParse,
    captureLiteralParse,
    takeLiteralParse,
    langTraits,
    DEFAULT_BUFFER_SIZE,
    MAX_BUFFER_SIZE
};
