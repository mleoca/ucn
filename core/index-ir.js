'use strict';

/**
 * Convert normalized language IR into the persisted ProjectIndex shape.
 *
 * This is the only translation boundary used by sequential and worker builds.
 * Keeping it data-only prevents the two build paths from silently dropping
 * parser fields or changing symbol/binding behavior.
 */

function createImportBindings(imports) {
    return imports.flatMap(item => {
        const names = item.names || [];
        const typeLocals = item.typeLocals && new Set(item.typeLocals);
        let renames;
        if (item.renames?.length) {
            const sourceNames = new Set(names);
            renames = new Map();
            // Reverse once so each per-name stack pops in source order.
            for (let i = item.renames.length - 1; i >= 0; i--) {
                const rename = item.renames[i];
                const spelling = sourceNames.has(rename.original) ? rename.original : rename.local;
                if (!renames.has(spelling)) renames.set(spelling, []);
                renames.get(spelling).push(rename);
            }
        }
        return names
        .filter(name => name && name !== '*' && name !== '_' && name !== '.')
        .map(name => {
            // A rename may be recorded under its original name (Python
            // `from m import a as b` lists 'a') or under its local alias
            // (Rust `use m::a as b` lists 'b', fix #357); both yield the
            // binding {name: original, alias: local}.
            // Each rename belongs to one import specifier. Reusing it for
            // every repeated source name loses the unaliased binding in
            // `import { A, A as B }`. A local spelling is used only when
            // this record does not also list the original spelling (Rust).
            const rename = renames?.get(name)?.pop();
            return {
                name: rename ? rename.original : name,
                module: item.module,
                ...(item.type && { kind: item.type }),
                ...(item.line != null && { line: item.line }),
                ...(rename && { alias: rename.local }),
                ...(item.isReExport && { isReExport: true }),
                ...((item.deferredReason === 'type-only' || typeLocals?.has(rename?.local || name)) && { typeOnly: true }),
                ...(item.defaultLike && { defaultLike: true }),
                ...(item.deferred && { deferred: true }),
                ...(item.dynamic && { dynamic: true }),
                ...(item.namespace && { namespace: item.namespace }),
                // Rust block `use` (fix #422): visible in its block only.
                ...(item.lexicalScopeStartLine != null && {
                    lexicalScopeStartLine: item.lexicalScopeStartLine,
                    lexicalScopeEndLine: item.lexicalScopeEndLine,
                }),
            };
        });
    });
}

/** Names a C# slot-typed `new(..)` record depends on: the call or type it
 * is an argument of, the receiver member of that call, or the member it is
 * assigned to (fix #400). Null when the file has none. */
function targetTypedKeysOf(calls) {
    let keys = null;
    for (const call of calls || []) {
        const slot = call?.targetSlot;
        if (!slot) continue;
        if (!keys) keys = new Set();
        for (const key of [slot.ownerName, slot.receiverName, slot.member]) if (key) keys.add(key);
        // A generic receiver's written type (fix #401) is its own key.
        if (slot.receiverTypeText) keys.add(`~${slot.receiverTypeText}`);
    }
    return keys ? [...keys].sort() : null;
}

function createFileEntryFromIR({
    ir,
    filePath,
    relativePath,
    hash,
    mtime,
    stamp,
    size,
    lineCount,
    isBundled = false,
    isGenerated = false,
}) {
    const imports = ir.imports || [];
    const exports = ir.exports || [];
    return {
        path: filePath,
        relativePath,
        language: ir.language,
        lines: lineCount,
        hash,
        mtime,
        stamp,
        size,
        imports: imports.map(item => item.module),
        // Per-import detail records (fix #307, Python-only then; un-gated in
        // fix #338 so JS/TS function-local require()/import() and type-only
        // imports classify cycle edges the same way).
        importDetails: imports.map(item => ({
            module: item.module,
            names: [...(item.names || [])],
            ...(item.typeStar && { typeStar: item.typeStar }),
            ...(item.type && { type: item.type }),
            ...(item.dynamic && { dynamic: true }),
            ...(item.line != null && { line: item.line }),
            ...(item.deferred && { deferred: true }),
            ...(item.deferredReason && { deferredReason: item.deferredReason }),
            // C# using directives (fix #395): the namespace the directive
            // sits in (its name resolves from there), `using static`, and
            // `global using`.
            ...(item.namespace && { namespace: item.namespace }),
            ...(item.static && { static: true }),
            ...(item.global && { global: true }),
            // Go (fix #400): the import writes no local name.
            ...(item.implicitName && { implicitName: true }),
            ...(item.statementStart != null && { statementStart: item.statementStart }),
            // Rust block `use` (fix #422): visible in its block only; a
            // `use` item's visibility.
            ...(item.lexicalScopeStartLine != null && {
                lexicalScopeStartLine: item.lexicalScopeStartLine,
                lexicalScopeEndLine: item.lexicalScopeEndLine,
            }),
            ...(item.visibility && { visibility: item.visibility }),
            // Rust `#[cfg(..)] use` (fix #525): the predicates it binds under.
            ...(item.conditions && { conditions: [...item.conditions] }),
        })),
        globalImports: imports.filter(item => item.global).map(item => item.module),
        importNames: imports.flatMap(item => item.names || []),
        importBindings: createImportBindings(imports),
        exports: exports.map(item => item.name),
        exportDetails: exports,
        symbols: [],
        bindings: [],
        dynamicImports: ir.dynamicImports || 0,
        ...(ir.diagnostics?.parseRecovery && { parseRecovery: true }),
        ...(ir.diagnostics?.parseErrorRegions?.length > 0 && {
            parseErrorRegions: ir.diagnostics.parseErrorRegions,
        }),
        ...(ir.importAliases && { importAliases: ir.importAliases }),
        ...(ir.apiVisibility && { apiVisibility: ir.apiVisibility }),
        ...(ir.escapedIdentifiers?.length && { escapedIdentifiers: ir.escapedIdentifiers }),
        ...(ir.moduleAssignedNames?.length > 0 && {
            moduleAssignedNames: ir.moduleAssignedNames,
        }),
        ...(ir.asyncClosureNames?.length > 0 && {
            asyncClosureNames: ir.asyncClosureNames,
        }),
        ...(ir.directMain && { directMain: true }),
        ...(ir.uncertainModulePath && { uncertainModulePath: true }),
        ...(ir.itemMacros?.length > 0 && { itemMacros: ir.itemMacros }),
        ...(Array.isArray(ir.openCalls) && { openCalls: ir.openCalls }),
        ...(ir.typeConversions?.length > 0 && {
            typeConversions: ir.typeConversions,
        }),
        ...(ir.reflectionSites?.length > 0 && {
            reflectionSites: ir.reflectionSites,
        }),
        ...(ir.reflectionUses > 0 && { reflectionUses: ir.reflectionUses }),
        ...(ir.evalUses > 0 && { evalUses: ir.evalUses }),
        ...(typeof ir.stringRegions === 'string' && { stringRegions: ir.stringRegions }),
        ...(ir.pythonNamespaceSites?.length && { pythonNamespaceSites: ir.pythonNamespaceSites }),
        ...(Array.isArray(ir.normalizedIdentifiers) && { normalizedIdentifiers: ir.normalizedIdentifiers }),
        ...(Array.isArray(ir.computedDispatchSites) && {
            computedDispatchSites: ir.computedDispatchSites,
        }),
        ...(ir.macroScopeMarkers?.length > 0 && {
            macroScopeMarkers: ir.macroScopeMarkers,
        }),
        ...(ir.cppUsings?.length > 0 && {
            cppUsings: ir.cppUsings,
        }),
        ...(Array.isArray(ir.typeParameterNames) && { typeParameterNames: ir.typeParameterNames }),
        ...(ir.languageFeatures?.length > 0 && {
            languageFeatures: ir.languageFeatures,
        }),
        ...(Array.isArray(ir.conditionalViews) && { conditionalViews: ir.conditionalViews }),
        // C# target-typed `new(..)` records whose type a call or member
        // decides (fix #400): the names a query matches before reading them.
        ...(targetTypedKeysOf(ir.calls) && { targetTypedKeys: targetTypedKeysOf(ir.calls) }),
        ...(ir.packageName && { packageName: ir.packageName }),
        ...(ir.packageVars?.length > 0 && { packageVars: ir.packageVars }),
        ...(ir.buildConstraint && { buildConstraint: ir.buildConstraint }),
        ...(ir.requiredForward && { requiredForward: ir.requiredForward }),
        ...(ir.requiredWrites?.length > 0 && { requiredWrites: ir.requiredWrites }),
        ...(ir.moduleValueAliases?.length > 0 && { moduleValueAliases: ir.moduleValueAliases }),
        ...(ir.moduleConstructedValues?.length > 0 && { moduleConstructedValues: ir.moduleConstructedValues }),
        ...(ir.configurationItems?.length > 0 && { configurationItems: ir.configurationItems }),
        ...(Array.isArray(ir.cppBaseSyntax) && { cppBaseSyntax: ir.cppBaseSyntax }),
        ...(ir.recoveryReplay && { recoveryReplay: ir.recoveryReplay }),
        ...(Array.isArray(ir.recoveryBlanks) && { recoveryBlanks: ir.recoveryBlanks }),
        ...(Array.isArray(ir.recoveryCandidates) && { recoveryCandidates: ir.recoveryCandidates }),
        ...(Array.isArray(ir.externalMacroNames) && { externalMacroNames: ir.externalMacroNames }),
        ...(isBundled && { isBundled: true }),
        ...(isGenerated && { isGenerated: true }),
    };
}

const OPTIONAL_SYMBOL_FIELDS = Object.freeze([
    'sourceSpan', 'returnedFunctionResult', 'isFunctionVariable', 'paramTypes', 'isAsync',
    'isGenerator', 'generics', 'ownerGenerics', 'genericBounds', 'typeParameterConstraints', 'extends', 'implements', 'indent', 'isNested',
    'enclosingType', 'isMethod', 'receiver', 'memberType', 'fieldType', 'embedded',
    'aliasOf', 'aliasQualifier', 'aliasMembers', 'aliasTypeText', 'aliasTypeParameters', 'aliasTypeDefaults', 'derefTarget', 'associatedTypeNames', 'decorators', 'decoratorsWithArgs',
    'annotationsWithArgs', 'attributesWithArgs', 'registrationUnknown', 'runtimeOwnerPath', 'nameLine', 'traitImpl',
    'traitName', 'isSignature', 'memberAssigned', 'assignedReceiver', 'assignedObject', 'selfNamed', 'bodyScopedName',
    'registryMember', 'registryContainer', 'registryContainerType', 'objectLiteralLine', 'namespace', 'isConstructor',
    'isExtensionMethod', 'extensionReceiver', 'explicitInterface', 'primaryParams',
    'lexicalScopeStartLine', 'lexicalScopeEndLine', 'conditions',
    'returnTypeQualifier', 'returnTypeResolved', 'supertraits', 'ownerGenericBounds', 'ownerSelfArgs', 'implSelfRef', 'implSelfQualifier', 'blanketSelfBounds', 'selfParamKind', 'macroNeverReturns', 'callbackParamTypes', 'iteratorItemType', 'futureReturn',
    'returnedConcreteType', 'returnedConstructors', 'templateDependent',
    'returnedCallStart', 'returnedCallEnd',
    'returnedReceiverPath', 'valueType', 'valueDerefVia',
    'isSpecialization',
    'linkage', 'functionLike', 'callableAlias', 'exportedAlias',
    'aliasOwner', 'aliasMember', 'callableTarget', 'macroParamEffects',
    'namespaceScope', 'ppParams', 'ppVariadic', 'ppBody', 'ppConditional', 'languageBranch', 'macroExpansion', 'macroScope', 'macroAvailability', 'accessAfterMacro', 'ppBranch',
    'generatedByMacro',
    'typeArity', 'ownerTypeArity',
    'annotationType', 'valueShape', 'friendOf', 'templateParams', 'delegateParams',
        'typedefName', 'forwardDeclaration', 'anonymousNamespace', 'specialization',
        'memberConst', 'refQualifier', 'fieldPointers', 'memberPaths', 'instanceAttribute',
        'ambientAugmentation', 'requiredMember', 'protocolClass',
]);

function materializeSymbol(fileEntry, item) {
    const symbol = {
        name: item.name,
        type: item.kind,
        file: fileEntry.path,
        relativePath: fileEntry.relativePath,
        startLine: item.startLine,
        endLine: item.endLine,
        params: item.params,
        paramsStructured: item.paramsStructured,
        returnType: item.returnType,
        modifiers: item.modifiers,
        docstring: item.docstring,
        bindingId: item.id
            ? `${fileEntry.relativePath}:${item.id}`
            : `${fileEntry.relativePath}:${item.kind}:${item.startLine}`,
        ...(item.owner && { className: item.owner }),
    };
    for (const field of OPTIONAL_SYMBOL_FIELDS) {
        if (item[field] === undefined || item[field] === null) continue;
        // [] means an unresolved associated type, distinct from no projection.
        if (Array.isArray(item[field]) && item[field].length === 0 && field !== 'associatedTypeNames') continue;
        // Most false feature flags are omitted for compactness, but
        // functionLike=false is the semantic distinction between an
        // object-like macro and a callable macro (UCN5-170).
        if (item[field] === false && field !== 'functionLike' && field !== 'registrationUnknown') continue;
        symbol[field] = item[field];
    }
    return symbol;
}

const fileBindingIds = new WeakMap();

function addIRSymbol(fileEntry, item, symbolTable = null) {
    const symbol = materializeSymbol(fileEntry, item);
    // Several declarations can occupy one source line. Keep the ordinary
    // line-based id for its first declaration and give each later declaration
    // an id of its own, in the parser's stable source order.
    let ids = fileBindingIds.get(fileEntry);
    if (!ids) {
        ids = new Set(fileEntry.symbols.map(existing => existing.bindingId));
        fileBindingIds.set(fileEntry, ids);
    }
    if (!item.id && ids.has(symbol.bindingId)) {
        const base = symbol.bindingId;
        let ordinal = 2;
        while (ids.has(`${base}#${ordinal}`)) ordinal++;
        symbol.bindingId = `${base}#${ordinal}`;
    }
    ids.add(symbol.bindingId);
    fileEntry.symbols.push(symbol);
    // A Rust `impl X`/`impl Trait for X` block introduces NO name into any
    // scope (fix #286b, cursive-measured: the impl symbol stole the bare-name
    // binding of ColorPair from the cross-file struct, excluding a compiler-
    // true composite-literal caller as other-definition). The struct/enum
    // claim covers the impl — same discipline as deadcode's CLASS_AUDIT_KINDS.
    if (!item.memberAssigned && !item.bodyScopedName && !item.exportedAlias &&
        item.kind !== 'impl') {
        fileEntry.bindings.push({
            id: symbol.bindingId,
            name: symbol.name,
            type: symbol.type,
            startLine: symbol.startLine,
        });
    }
    if (symbolTable) {
        if (!symbolTable.has(symbol.name)) symbolTable.set(symbol.name, []);
        symbolTable.get(symbol.name).push(symbol);
    }
    return symbol;
}

function populateFileEntryFromIR(fileEntry, ir, symbolTable = null) {
    for (const symbol of ir.symbols) addIRSymbol(fileEntry, symbol, symbolTable);
    return fileEntry;
}

module.exports = {
    createImportBindings,
    createFileEntryFromIR,
    materializeSymbol,
    addIRSymbol,
    populateFileEntryFromIR,
};
