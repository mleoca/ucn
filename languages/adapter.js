'use strict';

const { createFileIR, validateFileIR } = require('../core/ir');

const REQUIRED_ADAPTER_OPERATIONS = Object.freeze([
    'parse',
    'findCallsInCode',
    'findImportsInCode',
    'findExportsInCode',
    'findUsagesInCode',
    'isEntryPoint',
    'getEntryPointKind',
]);

const OPTIONAL_HELPERS = Object.freeze([
    'annotatedReceiverType',
    'findFunctions',
    'findClasses',
    'findStateObjects',
    'findMacros',
    'findCallbackUsages',
    'findInstanceAttributeTypes',
    'findClassFieldFacts',
    'findReExports',
    'extractScriptBlocks',
    'buildVirtualJSContent',
    'extractEventHandlerCalls',
    'findTestCallRanges',
    'getBuiltinCallReturnType',
    'getBuiltinFieldType',
    'getPrimitiveTypeInfo',
    'getDerefTypeInfo',
    'getAliasTypeArguments',
    'findPytestFunctions',
    'findPythonModuleEvidence',
    'findScopeAlternativeBindings',
    'isPlatformConcreteCall',
    'isPlatformConcreteType',
    'selectorReceiverIsLocal',
    'queryTree',
    'queryTreeIsPlain',
    'queryUsingDirectives',
    'implicitBaseCallsOf',
]);

function adapterCapabilities(languageModule) {
    return Object.freeze({
        symbols: typeof languageModule.parse === 'function',
        calls: typeof languageModule.findCallsInCode === 'function',
        imports: typeof languageModule.findImportsInCode === 'function',
        exports: typeof languageModule.findExportsInCode === 'function',
        usages: typeof languageModule.findUsagesInCode === 'function',
        callbacks: typeof languageModule.findCallbackUsages === 'function',
        reExports: typeof languageModule.findReExports === 'function',
        entrypoints: typeof languageModule.getEntryPointKind === 'function',
        semanticProvider: false,
    });
}

/**
 * Wrap one parser implementation in the v5 language-adapter contract.
 * Generic code receives normalized methods and capabilities. Optional
 * grammar-specific helpers are explicitly named on the adapter; the raw
 * parser module is never exposed.
 */
function createLanguageAdapter(config) {
    if (!config || !config.name) throw new Error('Language adapter name is required');
    if (typeof config.module !== 'function') {
        throw new Error(`${config.name}: language module factory is required`);
    }
    const languageModule = config.module();
    const capabilities = adapterCapabilities(languageModule);
    const adapter = {
        id: config.name,
        extensions: Object.freeze([...(config.extensions || [])]),
        grammar: config.treeSitterLang || config.name,
        traits: Object.freeze({ ...(config.traits || {}) }),
        capabilities,
        managesOwnParseTree: !!languageModule.managesOwnParseTree,
        loadGrammar: config.treeSitterModule,
        parse(code, parser) {
            return languageModule.parse(code, parser);
        },
        findCalls(code, parser, options) {
            // Options carry what the build passes too (Go import names, fix
            // #400): a query-time re-read must see the same file.
            return options ? languageModule.findCallsInCode(code, parser, options)
                : languageModule.findCallsInCode(code, parser);
        },
        findImports(code, parser, options) {
            return options ? languageModule.findImportsInCode(code, parser, options)
                : languageModule.findImportsInCode(code, parser);
        },
        findExports(code, parser) {
            return languageModule.findExportsInCode(code, parser);
        },
        findUsages(code, name, parser, tree, options) {
            // Account callers have already classified indexed call records.
            // Only parsers of call-shaped macros recover calls here. Kind-only
            // scans are a separate opt-in; other parsers keep their usual path.
            const skipCallRecovery = options?.skipCallRecovery && config.traits?.macroInvocationSyntax === 'call';
            const usageKindsOnly = options?.usageKindsOnly && !options.lexicalScopes && config.traits?.usageKindsOnly;
            return options?.lexicalScopes || skipCallRecovery || usageKindsOnly
                ? languageModule.findUsagesInCode(code, name, parser, tree, {
                    ...(options.lexicalScopes && { lexicalScopes: true }),
                    ...(skipCallRecovery && { skipCallRecovery: true }),
                    ...(usageKindsOnly && { usageKindsOnly: true }),
                })
                : languageModule.findUsagesInCode(code, name, parser, tree);
        },
        getEntryPointKind(symbol) {
            return languageModule.getEntryPointKind(symbol);
        },
        isEntryPoint(symbol) {
            return languageModule.isEntryPoint(symbol);
        },
        analyze(code, parser, file = null, analyzeOptions = {}) {
            // Full-file indexing consumes immutable records, not native ASTs.
            // Parsers with a heavier internal recovery cache (notably C/C++)
            // may release analysis-only trees as soon as those records have
            // been extracted. Direct parser/query calls omit this option and
            // retain their bounded cross-operation cache.
            require('./index').captureLiteralParse(parser, code);
            const parsed = languageModule.parse(code, parser, {
                releaseAnalysisTree: true,
                // Where the file's string literals are (core/string-regions.js),
                // recorded by a parser that reads them.
                stringRegions: true,
                // Macro definitions the file's include closure supplies
                // (C/C++ recovery, fix #396).
                ...(analyzeOptions.externalMacros && { externalMacros: analyzeOptions.externalMacros }),
            });
            // A diff also needs the parser's original declarations, before
            // IR normalization adds aliases and flattens class members.
            // Its standalone parse has no include-supplied macro context.
            if (analyzeOptions.onDeclarations && !analyzeOptions.externalMacros) {
                const { functions, classes, stateObjects } = parsed;
                analyzeOptions.onDeclarations(config.name, { functions, classes, stateObjects });
            }
            const parseProvidesFacts = !!languageModule.parseProvidesAnalysisFacts;
            const imports = parseProvidesFacts
                ? (parsed.imports || [])
                : languageModule.findImportsInCode(code, parser);
            const exports = parseProvidesFacts
                ? (parsed.exports || [])
                : languageModule.findExportsInCode(code, parser);
            if (!parseProvidesFacts) {
                parsed.imports = imports;
                parsed.exports = exports;
            }
            const callOptions = {
                onRequiredWrites(writes) { parsed.requiredWrites = writes; },
            };
            if (config.traits?.hasReceiverPackageCalls) {
                callOptions.imports = imports.flatMap(item => item.names || []);
            }
            const calls = parseProvidesFacts && Array.isArray(parsed.calls)
                ? parsed.calls
                : languageModule.findCallsInCode(code, parser, callOptions);
            // Reflective member accesses (fix #363), from the same parse:
            // safeParse returns the tree the extractors above just built.
            if (config.traits?.reflectionApi && !parsed.reflectionSites) {
                const { safeParse } = require('./index');
                const { reflectionFactsInTree } = require('../core/reflection');
                // A language reading the file through its own view (C#
                // conditional compilation, fix #391) supplies that tree.
                const analysisTree = typeof languageModule.analysisTree === 'function'
                    ? languageModule.analysisTree(code, parser) : safeParse(parser, code);
                const facts = reflectionFactsInTree(analysisTree, config.name, code, { imports });
                if (facts.sites.length > 0) parsed.reflectionSites = facts.sites;
                // How often the file uses the reflection and code-execution
                // vocabulary: what `repo` and the completeness footer count,
                // read from the index instead of from every file's text.
                if (facts.reflectionUses > 0) parsed.reflectionUses = facts.reflectionUses;
                if (facts.evalUses > 0) parsed.evalUses = facts.evalUses;
            }
            // The file's part of the normalized-identifier inventory
            // (core/python-binding-identity.js), from the same parse: the
            // dead-code audit reads it from the index instead of reading and
            // normalizing every file again. Left out when it cannot be
            // computed here; it is then read from the file when asked.
            if (config.traits?.reflectionApi?.pythonBindingIdentity) {
                const { safeParse } = require('./index');
                const { fileNormalizedNames } = require('../core/python-binding-identity');
                const { pythonNamespaceSites } = require('../core/python-rename');
                const sites = pythonNamespaceSites(safeParse(parser, code), code, parsed.reflectionSites, imports);
                if (sites.length) parsed.pythonNamespaceSites = sites;
                try {
                    parsed.normalizedIdentifiers = fileNormalizedNames(() => code, () => safeParse(parser, code));
                } catch { /* read when asked */ }
            }
            // Computed dispatch sites (`handlers[name]()`) of the literal
            // parse the doctor's blind-spot inventory reads (fix #436): a
            // query reads them from the index instead of parsing every file.
            const literalTree = require('./index').takeLiteralParse();
            if (!Array.isArray(parsed.computedDispatchSites)) {
                const { safeParse } = require('./index');
                const { computedDispatchSites } = require('../core/ast-analysis');
                const tree = literalTree || (parser ? safeParse(parser, code) : null);
                parsed.computedDispatchSites = tree ? computedDispatchSites(code, config.name, tree) : [];
            }
            return createFileIR({
                language: config.name,
                file,
                parsed,
                calls,
                capabilities,
            });
        },
    };

    // AST implementation aliases retained inside the adapter contract so
    // focused parser tests and HTML delegation exercise the same object as
    // production. These are not a second module surface.
    adapter.findCallsInCode = adapter.findCalls;
    adapter.findImportsInCode = adapter.findImports;
    adapter.findExportsInCode = adapter.findExports;
    adapter.findUsagesInCode = adapter.findUsages;
    for (const helper of OPTIONAL_HELPERS) {
        if (typeof languageModule[helper] === 'function') {
            adapter[helper] = languageModule[helper].bind(languageModule);
        }
    }
    return Object.freeze(adapter);
}

/**
 * Skeleton adapter used by conformance tests and new-language scaffolding.
 * It proves a language can join the registry with navigation-safe empty
 * results before grammar-specific extraction is implemented. It is never
 * advertised as a supported language.
 */
function createNoopLanguageAdapter({
    id = 'noop',
    extensions = ['.noop'],
    traits = {},
} = {}) {
    const emptyParse = code => ({
        language: id,
        totalLines: code ? code.split('\n').length : 0,
        functions: [],
        classes: [],
        stateObjects: [],
        imports: [],
        exports: [],
    });
    const languageModule = {
        parse: emptyParse,
        findCallsInCode: () => [],
        findImportsInCode: () => [],
        findExportsInCode: () => [],
        findUsagesInCode: () => [],
        isEntryPoint: () => false,
        getEntryPointKind: () => null,
    };
    return createLanguageAdapter({
        name: id,
        extensions,
        treeSitterLang: id,
        module: () => languageModule,
        treeSitterModule: () => null,
        traits,
    });
}

function validateLanguageAdapter(adapter, { analyzeSample = false } = {}) {
    const failures = [];
    if (!adapter || typeof adapter !== 'object') return ['adapter must be an object'];
    if (!adapter.id) failures.push('id is required');
    if (!Array.isArray(adapter.extensions) || adapter.extensions.length === 0) {
        failures.push(`${adapter.id || 'adapter'}: at least one extension is required`);
    }
    for (const method of ['parse', 'findCalls', 'findImports', 'findExports',
        'findUsages', 'getEntryPointKind', 'isEntryPoint', 'analyze']) {
        if (typeof adapter[method] !== 'function') {
            failures.push(`${adapter.id || 'adapter'}: missing ${method}()`);
        }
    }
    for (const method of REQUIRED_ADAPTER_OPERATIONS) {
        if (typeof adapter[method] !== 'function') {
            failures.push(`${adapter.id || 'adapter'}: missing parser operation ${method}()`);
        }
    }
    if (!adapter.capabilities || typeof adapter.capabilities !== 'object') {
        failures.push(`${adapter.id || 'adapter'}: capabilities are required`);
    }
    if (analyzeSample && failures.length === 0) {
        try {
            const ir = adapter.analyze('', null, 'empty' + adapter.extensions[0]);
            failures.push(...validateFileIR(ir).map(failure => `${adapter.id}: ${failure}`));
        } catch (error) {
            failures.push(`${adapter.id}: sample analysis failed: ${error.message}`);
        }
    }
    return failures;
}

module.exports = {
    REQUIRED_ADAPTER_OPERATIONS,
    OPTIONAL_HELPERS,
    createLanguageAdapter,
    createNoopLanguageAdapter,
    validateLanguageAdapter,
};
