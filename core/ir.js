'use strict';

/**
 * Normalized language-analysis boundary for v5.
 *
 * ProjectIndex and build workers consume this shape directly. Language
 * adapters must not leak tree-sitter nodes or raw parser-module objects across
 * this boundary. The shape is deliberately data-only and versioned.
 */

const { openCallShape } = require('../languages/rust-value-flow');

const IR_SCHEMA_VERSION = 1;
const EVIDENCE_TIERS = Object.freeze(['confirmed', 'unverified', 'excluded']);

// Runtime receiver identity for overload-heavy JS/TS member aliases. Generic
// arguments may differ while the produced value still has one concrete owner
// (`Factory.create(): Schema<A>` / `Schema<B>`). Transparent/async wrappers
// are deliberately rejected here: downstream assignment flow unwraps them,
// so agreement on Promise/Optional alone would not prove the inner receiver.
function callableAliasReturnHead(returnType) {
    if (!returnType || typeof returnType !== 'string') return null;
    const text = returnType.trim();
    const match = text.match(
        /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*(?:<[\s\S]*>|\[[\s\S]*\])?$/);
    if (!match) return null;
    const head = match[1].split('.').pop();
    if (['Promise', 'Awaitable', 'Optional', 'Annotated', 'Final'].includes(head)) {
        return null;
    }
    return head;
}

function normalizeSymbol(symbol, family, language, kind, owner = null) {
    let normalizedOwner = owner || symbol.className || null;
    if (!normalizedOwner && symbol.receiver && family === 'callable') {
        // Go and some Rust parser records expose methods as top-level
        // functions with a receiver. Normalize their owning type here so
        // every index consumer sees the same method identity.
        normalizedOwner = String(symbol.receiver)
            .replace(/^[*&]\s*/, '')
            .replace(/^mut\s+/, '')
            .replace(/<.*$/, '')
            .trim();
        if (normalizedOwner === 'self' || normalizedOwner === 'Self') {
            normalizedOwner = null;
        }
    }
    const normalized = {
        id: symbol.bindingId || null,
        name: symbol.name,
        kind,
        family,
        language,
        startLine: symbol.startLine,
        endLine: symbol.endLine,
        ...(normalizedOwner && { owner: normalizedOwner }),
        ...(symbol.receiver && { receiver: symbol.receiver }),
        ...(symbol.params !== undefined && { params: symbol.params }),
        ...(symbol.paramsStructured && { paramsStructured: symbol.paramsStructured }),
        ...(symbol.returnType && { returnType: symbol.returnType }),
        modifiers: [...(symbol.modifiers || [])],
    };
    const passthrough = [
        'docstring', 'sourceSpan', 'returnedFunctionResult', 'isFunctionVariable', 'paramTypes',
        'isAsync', 'isGenerator', 'generics', 'ownerGenerics', 'genericBounds', 'typeParameterConstraints', 'extends', 'implements', 'indent',
        'isNested', 'enclosingType', 'isMethod', 'memberType', 'fieldType', 'embedded',
        'aliasOf', 'aliasQualifier', 'aliasMembers', 'aliasTypeText', 'aliasTypeParameters', 'aliasTypeDefaults', 'derefTarget', 'associatedTypeNames', 'decorators', 'decoratorsWithArgs',
        'annotationsWithArgs', 'attributesWithArgs', 'registrationUnknown', 'runtimeOwnerPath', 'nameLine', 'traitImpl',
        'traitName', 'isSignature', 'memberAssigned', 'assignedReceiver', 'assignedObject', 'selfNamed', 'bodyScopedName',
        'registryMember', 'registryContainer', 'registryContainerType', 'objectLiteralLine', 'isConstructor',
        'isExtensionMethod', 'extensionReceiver', 'explicitInterface', 'primaryParams',
        'namespace', 'lexicalScopeStartLine', 'lexicalScopeEndLine', 'conditions',
        'returnTypeQualifier', 'returnTypeResolved', 'supertraits', 'ownerGenericBounds', 'ownerSelfArgs', 'implSelfRef', 'implSelfQualifier', 'blanketSelfBounds', 'selfParamKind', 'macroNeverReturns', 'callbackParamTypes', 'iteratorItemType', 'futureReturn',
        'returnedConcreteType', 'returnedConstructors', 'templateDependent',
        'returnedCallStart', 'returnedCallEnd',
        'returnedReceiverPath', 'valueType', 'valueDerefVia',
        'isSpecialization',
        'linkage', 'functionLike', 'callableAlias', 'exportedAlias',
        'aliasOwner', 'aliasMember', 'callableTarget', 'macroParamEffects',
        'namespaceScope', 'ppParams', 'ppVariadic', 'ppBody', 'ppConditional', 'languageBranch', 'macroScope', 'macroAvailability', 'accessAfterMacro', 'ppBranch',
        'generatedByMacro',
        'typeArity', 'ownerTypeArity',
        'annotationType', 'valueShape', 'friendOf', 'templateParams', 'delegateParams',
        'typedefName', 'forwardDeclaration', 'anonymousNamespace', 'specialization',
        'memberConst', 'refQualifier', 'fieldPointers', 'memberPaths', 'instanceAttribute',
        'ambientAugmentation', 'requiredMember', 'protocolClass',
    ];
    for (const field of passthrough) {
        if (symbol[field] !== undefined && symbol[field] !== null) {
            normalized[field] = Array.isArray(symbol[field])
                ? [...symbol[field]]
                : symbol[field];
        }
    }
    return normalized;
}

function declarationShape(symbol, kind = symbol.type, owner = null) {
    // Members one macro invocation declares share its lines (fix #385):
    // their own binding ids keep overloads apart.
    return JSON.stringify([
        owner || symbol.className || '', symbol.name, kind,
        symbol.startLine, symbol.endLine, symbol.namespace || '',
        symbol.enclosingType || '', symbol.lexicalScopeStartLine ?? null,
        symbol.lexicalScopeEndLine ?? null, symbol.anonymousNamespace || false,
        symbol.typeArity ?? null, symbol.ownerTypeArity ?? null,
        symbol.params ?? null,
        symbol.generatedByMacro ? symbol.bindingId || '' : '',
    ]);
}

function hasSourceRange(symbol) {
    const span = symbol.sourceSpan;
    if (!Number.isFinite(span?.start) || !Number.isFinite(span.end) ||
        span.start < 0 || span.end <= span.start) return false;
    if (Number.isInteger(span.start) && Number.isInteger(span.end)) return true;
    // Macro expansion maps synthetic tokens strictly inside the first
    // source unit of their invocation. Ordinary spans stay integral.
    const expansion = symbol.macroExpansion;
    return (expansion?.origin === 'template' || expansion?.origin === 'argument') &&
        typeof expansion.macro === 'string' && expansion.macro.length > 0 &&
        typeof expansion.definition === 'string' && expansion.definition.length > 0 &&
        Number.isInteger(expansion.line) && expansion.line > 0 && expansion.line <= symbol.startLine &&
        !Number.isInteger(span.start) && Math.floor(span.start) === Math.floor(span.end);
}

function disjointDeclarations(left, right) {
    if (left.bindingId && left.bindingId === right.bindingId) return false;
    const a = left.sourceSpan, b = right.sourceSpan;
    return hasSourceRange(left) && hasSourceRange(right) && (a.end <= b.start || b.end <= a.start);
}

// A line pin cannot select one of these, even by qualifying its owner.
// Distinct overload signatures and parser-proven owners stay distinguishable.
function sameLineDeclarationCollision(left, right) {
    return left.file === right.file && left.startLine === right.startLine &&
        disjointDeclarations(left, right) && declarationShape(left) === declarationShape(right);
}

function createFileIR({
    language,
    file = null,
    parsed = {},
    calls = [],
    capabilities = {},
} = {}) {
    const functions = parsed.functions || [];
    const classes = parsed.classes || [];
    const stateObjects = parsed.stateObjects || [];
    const macros = parsed.macros || [];
    const normalizedSymbols = [];
    const seen = new Map();
    const append = (symbol, family, kind, owner = null) => {
        const key = declarationShape(symbol, kind, owner);
        // A method emitted both as a function and as a member can have
        // overlapping spans. Preserve the old fold unless positive source
        // evidence distinguishes separate declarations on the same line.
        const previous = seen.get(key);
        if (previous) {
            const prior = Array.isArray(previous) ? previous : [previous];
            for (const other of prior) {
                if (!disjointDeclarations(symbol, other)) return;
            }
            prior.push(symbol);
            seen.set(key, prior);
        } else seen.set(key, symbol);
        normalizedSymbols.push(normalizeSymbol(symbol, family, language, kind, owner));
    };
    for (const symbol of functions) {
        append(symbol, 'callable',
            symbol.type || (symbol.isConstructor ? 'constructor' : 'function'));
    }
    for (const type of classes) {
        append(type, 'type', type.type || 'class');
        for (const member of type.members || []) {
            const inherited = {
                ...member,
                ...(type.namespace && member.namespace == null && {
                    namespace: type.namespace,
                }),
                ...(type.enclosingType && member.enclosingType == null && {
                    enclosingType: type.enclosingType,
                }),
                ...(type.traitName && {
                    traitImpl: true,
                    traitName: type.traitName,
                }),
                ...(type.generics && {
                    ownerGenerics: type.generics,
                }),
            };
            append(inherited,
                ['field', 'property'].includes(inherited.memberType)
                    ? 'state' : 'callable',
                inherited.memberType || (inherited.isConstructor ? 'constructor' : 'method'),
                type.name);
        }
    }
    for (const symbol of stateObjects) append(symbol, 'state', 'state');
    for (const symbol of macros) append(symbol,
        symbol.functionLike ? 'callable' : 'state', 'macro');
    // An immutable module-scope member alias has the callable signature of
    // the class member it captures: `const make = Widget.create`. Materialize
    // the local value and each explicit export alias as real function symbols
    // only when its member is static and every declared return type has the
    // same concrete runtime head. Generic arguments may differ across legal
    // overloads; a different head remains ambiguous. This is compiler-visible
    // identity; mutable aliases and ambiguous overload returns stay rejected.
    for (const alias of (parsed.callableAliases || [])) {
        let sources = normalizedSymbols.filter(symbol =>
            symbol.name === alias.member && symbol.owner === alias.owner &&
            (symbol.params !== undefined || symbol.paramsStructured) &&
            (symbol.modifiers?.includes('static') ||
                String(symbol.memberType || symbol.kind).startsWith('static')) &&
            symbol.returnType);
        if (sources.length === 0) {
            // Static callable forwarding (zod-measured):
            // `static create = createSchema; const schema = Type.create`.
            // The parser records only a direct identifier initializer. Pin it
            // to top-level callables in this file, and require every matching
            // field declaration to agree before borrowing its signatures.
            const forwarded = normalizedSymbols.filter(symbol =>
                symbol.name === alias.member && symbol.owner === alias.owner &&
                symbol.family === 'state' && symbol.callableTarget &&
                symbol.modifiers?.includes('static'));
            const targets = new Set(forwarded.map(symbol => symbol.callableTarget));
            if (forwarded.length > 0 && targets.size === 1) {
                const [target] = targets;
                sources = normalizedSymbols.filter(symbol =>
                    symbol.name === target && symbol.family === 'callable' &&
                    !symbol.owner && !symbol.isNested &&
                    (symbol.params !== undefined || symbol.paramsStructured) &&
                    symbol.returnType);
            }
        }
        if (sources.length === 0) continue;
        const sourceReturns = new Set(sources.map(source => source.returnType));
        if (sourceReturns.size !== 1) {
            const heads = new Set(sources.map(source =>
                callableAliasReturnHead(source.returnType)));
            if (heads.has(null) || heads.size !== 1) continue;
        }
        const source = sources[0];
        const exported = (parsed.exports || []).filter(item =>
            !item.source && item.name === alias.name);
        const exposed = exported.map(item => ({
            name: item.type === 'default' ? 'default' : (item.alias || item.name),
            line: item.line || alias.startLine,
        }));
        const localIsExported = exposed.some(item => item.name === alias.name);
        const makeAlias = (name, startLine, isExported, exportedAlias = false) => ({
            bindingId: `callable-alias:${alias.owner}.${alias.member}:${name}:${startLine}`,
            name,
            startLine,
            endLine: startLine,
            params: source.params,
            ...(source.paramsStructured && { paramsStructured: source.paramsStructured }),
            returnType: source.returnType,
            modifiers: isExported ? ['export'] : [],
            callableAlias: true,
            ...(exportedAlias && { exportedAlias: true }),
            aliasOwner: alias.owner,
            aliasMember: alias.member,
        });
        append(makeAlias(alias.name, alias.startLine, localIsExported),
            'callable', 'function');
        for (const item of exposed) {
            if (item.name === alias.name) continue;
            append(makeAlias(item.name, item.line, true, true), 'callable', 'function');
        }
    }
    const imports = [...(parsed.imports || [])];
    return {
        schemaVersion: IR_SCHEMA_VERSION,
        language,
        file,
        totalLines: parsed.totalLines || 0,
        symbols: normalizedSymbols,
        calls: [...calls],
        imports,
        exports: [...(parsed.exports || [])],
        dynamicImports: imports.filter(item => item.dynamic).length,
        importAliases: parsed.imports?.aliases || null,
        ...(parsed.apiVisibility && { apiVisibility: parsed.apiVisibility }),
        moduleAssignedNames: [...(parsed.moduleAssignedNames || [])],
        ...(parsed.escapedIdentifiers?.length && { escapedIdentifiers: parsed.escapedIdentifiers.map(e => ({ ...e })) }),
        ...(parsed.asyncClosureNames?.length > 0 && {
            asyncClosureNames: [...parsed.asyncClosureNames],
        }),
        // Rust item-position macro invocations of each module (fix #422).
        ...(parsed.directMain && { directMain: true }),
        ...(parsed.uncertainModulePath && { uncertainModulePath: true }),
        ...(parsed.itemMacros?.length > 0 && {
            itemMacros: parsed.itemMacros.map(item => ({ ...item })),
        }),
        // Shapes of calls whose value is not consumed where it is produced
        // (fix #371/#372): audit-async reads a file's call records only when
        // one of these can reach a future producer.
        ...(require('../languages').langTraits(language)?.callValueFacts && {
            openCalls: [...new Set(calls.filter(call => call?.name && !call.inMacro &&
                !call.valueConsumed).map(openCallShape))].sort(),
        }),
        ...(parsed.typeConversions?.length > 0 && {
            typeConversions: parsed.typeConversions.map(item => ({ ...item })),
        }),
        ...(parsed.reflectionSites?.length > 0 && {
            reflectionSites: parsed.reflectionSites.map(item => ({ ...item })),
        }),
        // Uses of the reflection and code-execution vocabulary, counted in
        // the tree (core/reflection.js).
        ...(parsed.reflectionUses > 0 && { reflectionUses: parsed.reflectionUses }),
        ...(parsed.evalUses > 0 && { evalUses: parsed.evalUses }),
        // Where the file's string literals are (core/string-regions.js);
        // an empty string when it has none.
        ...(typeof parsed.stringRegions === 'string' && { stringRegions: parsed.stringRegions }),
        ...(parsed.pythonNamespaceSites?.length && {
            pythonNamespaceSites: parsed.pythonNamespaceSites.map(site => ({ ...site, modules: [...site.modules] })),
        }),
        // The file's identifiers Python reads under another spelling (NFKC,
        // core/python-binding-identity.js), when analysis read them; an
        // empty list when it has none.
        ...(Array.isArray(parsed.normalizedIdentifiers) && {
            normalizedIdentifiers: [...parsed.normalizedIdentifiers],
        }),
        ...(Array.isArray(parsed.computedDispatchSites) && {
            computedDispatchSites: parsed.computedDispatchSites.map(item => ({ ...item })),
        }),
        ...(parsed.macroScopeMarkers?.length > 0 && {
            macroScopeMarkers: parsed.macroScopeMarkers.map(item => ({ ...item })),
        }),
        ...(parsed.cppUsings?.length > 0 && {
            cppUsings: parsed.cppUsings.map(item => ({ ...item })),
        }),
        // Type-parameter names a file declares (fix #421), when the parser
        // read them from the raw source.
        ...(Array.isArray(parsed.typeParameterNames) && { typeParameterNames: [...parsed.typeParameterNames] }),
        ...(parsed.languageFeatures?.length > 0 && {
            languageFeatures: [...parsed.languageFeatures],
        }),
        // C# conditional groups read through configuration views (fix #391).
        ...(Array.isArray(parsed.conditionalViews) && {
            conditionalViews: parsed.conditionalViews.map(group => [...group]),
        }),
        ...(parsed.packageName && { packageName: parsed.packageName }),
        // Go package-level variables with their declared static types (fix #399).
        ...(parsed.buildConstraint && { buildConstraint: parsed.buildConstraint }),
        ...(parsed.packageVars?.length > 0 && {
            packageVars: parsed.packageVars.map(item => ({ ...item, ...(item.origin && { origin: { ...item.origin } }) })),
        }),
        // CommonJS whole-object aliases and mutations of required members.
        ...(parsed.requiredForward && { requiredForward: parsed.requiredForward }),
        ...(parsed.requiredWrites?.length > 0 && {
            requiredWrites: parsed.requiredWrites.map(write => ({ ...write, members: [...write.members] })),
        }),
        // Module-level names bound once to another name (fix #389): class
        // aliases when the target resolves to a class.
        ...(parsed.moduleValueAliases?.length > 0 && {
            moduleValueAliases: parsed.moduleValueAliases.map(item => ({ ...item })),
        }),
        // Module values built by calling a name that an alias reads an
        // attribute of (fix #398F).
        ...(parsed.moduleConstructedValues?.length > 0 && {
            moduleConstructedValues: parsed.moduleConstructedValues.map(item => ({ ...item })),
        }),
        // Python names bound only in exclusive branches (fix #398F): one
        // item per configuration alternative set.
        ...(parsed.configurationItems?.length > 0 && {
            configurationItems: parsed.configurationItems.map(item => ({
                ...item,
                sites: item.sites.map(site => ({ ...site, branch: site.branch.map(step => [...step]) })),
                clauses: item.clauses.map(([line, ranges]) => [line, ranges.map(range => [...range])]),
            })),
        }),
        // The byte ranges the C/C++ recovery blanked (fix #387): a query
        // rebuilds the recovered tree with one parse.
        ...(Array.isArray(parsed.cppBaseSyntax) && { cppBaseSyntax: parsed.cppBaseSyntax.map(row => ({
            ...row, syntax: row.syntax && { ...row.syntax, namespaces: [...row.syntax.namespaces], classes: [...row.syntax.classes] },
        })) }),
        ...(parsed.recoveryReplay && { recoveryReplay: parsed.recoveryReplay }),
        ...(Array.isArray(parsed.recoveryBlanks) && {
            recoveryBlanks: parsed.recoveryBlanks.map(range => [...range]),
        }),
        // Names at the C/C++ parse damage (fix #396).
        ...(Array.isArray(parsed.recoveryCandidates) && {
            recoveryCandidates: [...parsed.recoveryCandidates],
        }),
        ...(Array.isArray(parsed.externalMacroNames) && {
            externalMacroNames: [...parsed.externalMacroNames],
        }),
        diagnostics: {
            parseRecovery: !!parsed.parseRecovery,
            ...(parsed.parseErrorRegions?.length > 0 && {
                parseErrorRegions: parsed.parseErrorRegions.map(region => [...region]),
            }),
        },
        capabilities: { ...capabilities },
    };
}

function validateFileIR(ir) {
    const failures = [];
    if (!ir || typeof ir !== 'object') return ['IR must be an object'];
    if (ir.schemaVersion !== IR_SCHEMA_VERSION) {
        failures.push(`schemaVersion must be ${IR_SCHEMA_VERSION}`);
    }
    if (typeof ir.language !== 'string' || !ir.language) failures.push('language is required');
    for (const field of ['symbols', 'calls', 'imports', 'exports']) {
        if (!Array.isArray(ir[field])) failures.push(`${field} must be an array`);
    }
    if (!Number.isInteger(ir.totalLines) || ir.totalLines < 0) {
        failures.push('totalLines must be a non-negative integer');
    }
    for (const [index, symbol] of (ir.symbols || []).entries()) {
        if (!symbol?.name) failures.push(`symbols[${index}].name is required`);
        if (!symbol?.kind) failures.push(`symbols[${index}].kind is required`);
        if (!symbol?.family) failures.push(`symbols[${index}].family is required`);
        if (!Number.isInteger(symbol?.startLine) || symbol.startLine < 1) {
            failures.push(`symbols[${index}].startLine must be a positive integer`);
        }
        if (!Number.isInteger(symbol?.endLine) || symbol.endLine < symbol.startLine) {
            failures.push(`symbols[${index}].endLine must be >= startLine`);
        }
    }
    return failures;
}

function createEvidenceEdge({
    from = null,
    to = null,
    site,
    tier,
    resolution,
    reason = null,
    evidence = {},
} = {}) {
    if (!EVIDENCE_TIERS.includes(tier)) {
        throw new Error(`Unknown evidence tier: ${tier}`);
    }
    if (!resolution) throw new Error('Evidence resolution is required');
    return {
        schemaVersion: IR_SCHEMA_VERSION,
        from,
        to,
        site,
        tier,
        resolution,
        ...(reason && { reason }),
        evidence: { ...evidence },
    };
}

module.exports = {
    IR_SCHEMA_VERSION,
    EVIDENCE_TIERS,
    createFileIR,
    sameLineDeclarationCollision,
    validateFileIR,
    createEvidenceEdge,
};
