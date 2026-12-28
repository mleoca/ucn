'use strict';

// A source offset. Facts produced inside a Rust macro expansion (fix #374)
// carry fractional offsets within the invocation: positions without a
// source token of their own, still ordered and paired.
const isOffset = value => Number.isFinite(value) && value >= 0;

const { codeUnitCompare } = require('./shared');

// Modules read lazily (load cycles), each resolved once: a require() per
// call in hot paths was measurable (fix #436).
let lazyProvenanceOverloadModuleCache = null;
const lazyProvenanceOverloadModule = () => lazyProvenanceOverloadModuleCache || (lazyProvenanceOverloadModuleCache = require('./provenance-overload'));
let lazyReceiverTypesModuleCache = null;
const lazyReceiverTypesModule = () => lazyReceiverTypesModuleCache || (lazyReceiverTypesModuleCache = require('./receiver-types'));

const TYPE_SOURCE_RULES = Object.freeze({
    annotation: 'receiver-annotation', constructor: 'constructor-typed',
    flow: 'return-flow', field: 'field-hop', literal: 'literal-receiver',
    'with-binding': 'with-binding', cast: 'receiver-cast',
    'type-assertion': 'receiver-type-assertion', guess: 'receiver-guess',
    fixture: 'pytest-fixture',
    unknown: 'receiver-type', 'type-qualified': 'type-qualified',
});

/** Declaration identity includes lexical ownership; sharing a file is not identity. */
function declarationIdentity(definition) {
    if (!definition) return null;
    return {
        file: definition.relativePath || definition.file,
        startLine: definition.startLine,
        endLine: definition.endLine,
        name: definition.name,
        kind: definition.kind || definition.type,
        className: definition.className || null,
        namespace: definition.namespace || null,
        enclosingType: definition.enclosingType || null,
        lexicalScopeStartLine: definition.lexicalScopeStartLine || null,
        lexicalScopeEndLine: definition.lexicalScopeEndLine || null,
        ...(definition.bindingId && { bindingId: definition.bindingId }),
    };
}

function validIdentity(identity) {
    return !!identity && !!identity.file && Number.isInteger(identity.startLine) &&
        !!identity.name && !!identity.kind;
}

/**
 * A declaration identity's key, or null when the identity is incomplete.
 * Fields are joined with NUL (no path, name or kind contains one); an
 * absent optional field is the empty string.
 */
function identityKey(identity) {
    if (!validIdentity(identity)) return null;
    return `${identity.file}\0${identity.startLine}\0${identity.endLine ?? ''}\0${identity.name}\0` +
        `${identity.kind}\0${identity.className || ''}\0${identity.namespace || ''}\0` +
        `${identity.enclosingType || ''}\0${identity.lexicalScopeStartLine || ''}\0` +
        `${identity.lexicalScopeEndLine || ''}\0${identity.bindingId || ''}`;
}

/** Do two complete identities name one declaration (field by field)? */
function sameDeclaration(left, right) {
    if (!validIdentity(left) || !validIdentity(right)) return false;
    return left.file === right.file && left.startLine === right.startLine &&
        (left.endLine ?? null) === (right.endLine ?? null) && left.name === right.name &&
        left.kind === right.kind && (left.className || null) === (right.className || null) &&
        (left.namespace || null) === (right.namespace || null) &&
        (left.enclosingType || null) === (right.enclosingType || null) &&
        (left.lexicalScopeStartLine || null) === (right.lexicalScopeStartLine || null) &&
        (left.lexicalScopeEndLine || null) === (right.lexicalScopeEndLine || null) &&
        (left.bindingId || null) === (right.bindingId || null);
}

function propertyReadMember(members) {
    const readers = members.filter(member => ['getter', 'property'].includes(member.kind));
    return readers.length === 1 && members.every(member =>
        ['getter', 'property', 'setter'].includes(member.kind)) ? readers[0] : null;
}

/**
 * Check a data-only witness, never infer a negative from a failed proof.
 * `establishes-other` requires its own complete lookup/binding witness.
 * Reports without a migrated witness remain explicitly incomplete (#356).
 */
function validateConfirmation(provenance, target, invalidCall = false) {
    const targets = (Array.isArray(target) ? target : [target]).filter(Boolean);
    const facts = provenance?.facts || {};
    const incomplete = diagnostic => ({ verdict: 'incomplete', diagnostic });
    const inconsistent = diagnostic => ({ verdict: 'inconsistent', diagnostic });
    const verdictFor = declaration => targets.some(t => sameDeclaration(t, declaration))
        ? { verdict: 'establishes-target' }
        : { verdict: 'establishes-other', declaration };
    if (!targets.length || targets.some(t => !validIdentity(t))) return incomplete('missing-target-identity');
    // In a nominal language an explicit construction cannot prove a call
    // to an ordinary method, even if its name and parameter list match.
    // A conflicting binding is insufficient evidence for either target.
    if (facts.isConstructor && targets.every(t => t.kind === 'method') &&
        require('../languages').langTraits(facts.language)?.typeSystem === 'nominal') {
        return inconsistent('construction-method-mismatch');
    }
    if (facts.implicitBaseBinding) {
        const owner = facts.implicitBaseBinding.binding?.owner;
        return validIdentity(owner) && require('./provenance-constructor-base').validateImplicitBase(facts.implicitBaseBinding, owner, facts.site)
            ? verdictFor(owner) : incomplete('unproven-implicit-base');
    }
    if (facts.constructionBinding) {
        const owner = facts.constructionBinding.owner;
        return validIdentity(owner) && require('./provenance-type').validateTypeLookup(facts.constructionBinding, owner, facts.site)
            ? verdictFor(owner) : incomplete('unproven-construction-type');
    }
    if (facts.constructorCall) {
        const constructor = facts.constructorCall;
        const { owner, members, selected, classBinding, call, overload } = constructor;
        const constructed = constructor.constructedOwner || owner;
        // A same-type delegation (`this(...)`) runs in one of the owner's
        // constructors, which is never its target: Java JLS 8.8.7, C#
        // CS0516, C++ [class.base.init] (fix #419).
        const delegating = constructor.delegating;
        // The parts of a C# partial type are one type (fix #430): a member
        // lies in one of them. Every part names the owner's type.
        const parts = constructor.parts === undefined ? [owner] : constructor.parts;
        if (constructor.parts !== undefined && (!Array.isArray(parts) || !validIdentity(owner) ||
            !parts.some(part => sameDeclaration(part, owner)) ||
            parts.some(part => !validIdentity(part) || part.name !== owner.name || part.kind !== owner.kind ||
                (part.namespace || null) !== (owner.namespace || null) ||
                (part.enclosingType || null) !== (owner.enclosingType || null)))) {
            return inconsistent('constructor-owner-mismatch');
        }
        const inPart = def => parts.some(part => def.file === part.file &&
            def.startLine >= part.startLine && def.endLine <= part.endLine);
        if (delegating !== undefined) {
            const site = facts.site;
            // An out-of-class definition (fix #421) holds the site and
            // defines the in-class declaration: same owner scope path and
            // parameter signature.
            const body = constructor.delegatingDefinition || delegating;
            const scopePath = def => [def.namespace, def.enclosingType].filter(Boolean).join('::');
            if (!validIdentity(owner) || !validIdentity(delegating) || call?.delegation !== 'this' ||
                call.syntax !== 'delegation' || delegating.kind !== 'constructor' ||
                delegating.className !== owner.name || !inPart(delegating) ||
                (delegating.namespace || null) !== (owner.namespace || null) ||
                !site || site.file !== body.file || site.line < body.startLine || site.line > body.endLine ||
                (members || []).some(member => sameDeclaration(member, delegating))) {
                return inconsistent('constructor-delegation-mismatch');
            }
            if (constructor.delegatingDefinition && (!validIdentity(body) || body.kind !== 'constructor' ||
                body.className !== owner.name || body.name !== delegating.name ||
                scopePath(body) !== [owner.namespace, owner.enclosingType].filter(Boolean).join('::') ||
                typeof body.signature !== 'string' || body.signature !== constructor.delegatingSignature)) {
                return inconsistent('constructor-delegation-mismatch');
            }
            if (targets.every(t => sameDeclaration(t, delegating))) {
                return { verdict: 'establishes-other', declaration: delegating, diagnostic: 'constructor-delegation-self' };
            }
        }
        const structural = require('../languages').langTraits(facts.language)?.typeSystem === 'structural';
        if (!validIdentity(owner) || !validIdentity(selected) || !Array.isArray(members) || !members.length ||
            !call || !(call.isConstructor || require('../languages').langTraits(facts.language)?.classesCallableWithoutNew ||
                require('../languages').langTraits(facts.language)?.functionalTypeConstruction) ||
            call.isFunctionReference || call.isPotentialCallback) return incomplete('missing-constructor-facts');
        if (!classBinding?.facts?.site || classBinding.facts.site.file !== facts.site?.file ||
            classBinding.facts.site.line !== facts.site?.line ||
            classBinding.facts.site.column !== facts.site?.column ||
            (structural || validateConfirmation(classBinding, constructed).verdict !== 'establishes-target') &&
                !require('./provenance-type').validateTypeLookup(constructor.typeLookup, constructed, facts.site)) {
            return incomplete('unproven-construction-binding');
        }
        if (require('../languages').langTraits(facts.language)?.inheritedOverloadSignatures &&
            overload?.call?.argumentFile !== facts.site?.file) {
            return incomplete('unproven-construction-argument-source');
        }
        if (!structural && !['implicit', 'delegation', 'enum'].includes(call.syntax) &&
            (constructor.nameScope?.query?.name !== overload?.call?.name ||
                constructor.nameScope?.query?.qualifier !== (overload?.call?.constructorQualifier || overload?.call?.receiver || null) ||
                !require('./provenance-type').validateTypeLookup(constructor.nameScope, constructed, facts.site))) {
            return incomplete('unproven-construction-name-scope');
        }
        if (call.syntax === 'implicit') {
            const base = classBinding.facts.implicitBaseBinding;
            if (!base || !require('./provenance-constructor-base').validateImplicitBase(base, constructed, facts.site)) {
                return incomplete('unproven-implicit-base');
            }
            if (base.base.potential) return incomplete('constructor-default-unresolved');
        }
        if (!sameDeclaration(owner, constructed) &&
            !require('./constructor-hierarchy').validateHierarchy(constructor.hierarchy, constructed, owner, members)) {
            return incomplete('unproven-constructor-inheritance');
        }
        const constructorProtocol = require('../languages').langTraits(facts.language)?.constructorProtocol;
        if (members.some(member => (member.kind !== 'constructor' && member.name !== constructorProtocol?.initializer) || member.className !== owner.name ||
            !inPart(member) ||
            (member.namespace || null) !== (owner.namespace || null) ||
            (member.enclosingType || null) !== (owner.enclosingType || null)) ||
            !members.some(member => sameDeclaration(member, selected))) return inconsistent('constructor-owner-mismatch');
        if (overload?.candidates?.some(def => def.type === 'constructor' &&
            (!Array.isArray(def.modifiers) || def.modifiers.includes('static')))) {
            return incomplete('constructor-instance-flags');
        }
        if (!call.isConstructor && require('../languages').langTraits(facts.language)?.functionalTypeConstruction) {
            if (!(constructor.typeLookup?.query?.functional &&
                require('./provenance-type').validateTypeLookup(constructor.typeLookup, owner, facts.site))) {
                return incomplete('constructor-functional-binding');
            }
        }
        const protocol = require('../languages').langTraits(facts.language)?.constructorProtocol;
        if (protocol) {
            if (!require('./constructor-protocol').validateConstructorProtocol(constructor.protocol, constructed, members, facts.language)) {
                return incomplete('constructor-protocol-unresolved');
            }
        }
        if (invalidCall && members.length !== 1) return incomplete('constructor-overload-unselected');
        if (!require('../languages').langTraits(facts.language)?.hasArityOverloads && members.length > 1 &&
            !overload?.candidates?.some(def => def.isSignature === true)) return incomplete('constructor-definition-ambiguous');
        if (!lazyProvenanceOverloadModule().validateOverload(overload, members, selected, invalidCall, false, facts.site)) {
            return incomplete('constructor-overload-unselected');
        }
        return verdictFor(selected);
    }
    if (facts.receiverOrigin?.externalFactory) {
        const factory = facts.receiverOrigin.externalFactory;
        const empty = value => Array.isArray(value) && !value.length;
        const span = origin => isOffset(origin?.start) && isOffset(origin?.end) && origin.end > origin.start;
        if (facts.language !== 'python' || facts.receiverTypeSource !== 'flow' ||
            !validIdentity(factory.owner) || !validIdentity(factory.enclosing) ||
            factory.owner.file !== facts.site?.file || factory.enclosing.file !== factory.owner.file ||
            factory.enclosing.className !== factory.owner.name || !factory.field ||
            facts.site.line < factory.enclosing.startLine || facts.site.line > factory.enclosing.endLine ||
            facts.receiverPath?.length !== 2 || facts.receiverPath[0] !== 'self' || facts.receiverPath[1] !== factory.field ||
            !Array.isArray(factory.assignments) || !factory.assignments.length) return incomplete('missing-external-field-flow');
        for (const write of factory.assignments) {
            const binding = write.binding, imported = ['from', 'relative'].includes(binding?.kind);
            if (!binding || !write.module || write.module !== binding.module || !write.producer ||
                !Array.isArray(write.path) || (binding.alias || binding.name) !== write.path[0] ||
                write.path.length !== (imported ? 1 : 2) || write.producer !== (imported ? binding.name : write.path[1]) ||
                !Number.isInteger(write.depth) || write.depth < 1 || write.depth > 3 ||
                !span(write.assignment) || write.assignment.nodeType !== 'assignment' ||
                write.assignment.line < factory.owner.startLine || write.assignment.line > factory.owner.endLine ||
                !span(write.expression) || write.expression.nodeType !== 'call' ||
                !empty(write.projectDeclarations) || !empty(write.projectBindings) || write.resolvedModule !== null) {
                return incomplete('invalid-external-factory-binding');
            }
        }
        if (new Set(factory.assignments.map(w => `${w.module}.${w.producer}:${w.depth}`)).size !== 1) {
            return inconsistent('conflicting-external-field-producers');
        }
        // Source ownership establishes runtime uncertainty, never a concrete
        // project target or an exclusion: an external factory may return one.
        return { verdict: 'establishes-dispatch' };
    }
    if (facts.receiverTypeSource === 'fixture' &&
        !require('./python-fixture-flow').validatePythonFixtureBinding(facts.receiverOrigin?.fixtureBinding, facts)) {
        return incomplete('invalid-pytest-fixture-binding');
    }
    if (facts.receiverOrigin?.aliasBinding) {
        const binding = facts.receiverOrigin.aliasBinding;
        if (facts.language !== 'rust' || binding.type !== facts.receiverType || binding.origin?.type !== binding.type ||
            !binding.variable || !['copy', 'borrow', 'reassignment'].includes(binding.kind) ||
            !['annotation', 'constructor', 'flow'].includes(binding.origin?.source) ||
            (binding.referenceAnnotation && (binding.origin.source !== 'annotation' ||
                !binding.referenceAnnotation.trim().startsWith('&'))) ||
            !isOffset(binding.assignment?.start) || !isOffset(binding.assignment?.end)) {
            return incomplete('invalid-copied-receiver-binding');
        }
    }
    if (facts.receiverOrigin?.assignments) {
        const assignments = facts.receiverOrigin.assignments;
        if (facts.language !== 'python' || !Array.isArray(assignments) || !assignments.length) {
            return incomplete('invalid-field-assignments');
        }
        const literals = { dictionary: 'dict', dictionary_comprehension: 'dict', list: 'list',
            list_comprehension: 'list', set: 'set', set_comprehension: 'set', tuple: 'tuple' };
        for (const write of assignments) {
            if (write.type !== facts.receiverType || !Number.isInteger(write.assignment?.start) ||
                !Number.isInteger(write.assignment?.end) || !Number.isInteger(write.expression?.start) ||
                !Number.isInteger(write.expression?.end)) return incomplete('invalid-field-assignment-origin');
            if (write.literal) {
                if (write.expression.nodeType !== write.literal || literals[write.literal] !== write.type) {
                    return inconsistent('field-literal-contract-mismatch');
                }
            } else {
                const call = write.importedCall;
                const binding = call?.binding;
                if (!binding || call.externalModule !== binding.module || write.expression.nodeType !== 'call' ||
                    call.type !== write.type || require('../languages/python').getBuiltinCallReturnType(
                        binding.module, binding.name) !== write.type) return inconsistent('field-call-contract-mismatch');
            }
        }
    }
    if (facts.receiverOrigin?.moduleProducer) {
        const producer = facts.receiverOrigin.moduleProducer;
        const call = producer.call, declaration = producer.declaration;
        if (facts.language !== 'rust' || !call?.receiver || !call.name || !call.file ||
            !isOffset(call.start) || !isOffset(call.end) ||
            !validIdentity(declaration) || declaration.className || !declaration.returnType ||
            declaration.name !== call.name ||
            declaration.file !== (producer.module?.reexportedFrom || producer.module?.file)) {
            return incomplete('invalid-module-producer-declaration');
        }
        const segments = call.receiver.split('::');
        const binding = producer.binding;
        if (binding && (binding.alias || binding.name) !== segments[0]) {
            return inconsistent('module-producer-binding-mismatch');
        }
        const specifier = binding ? [binding.module, ...segments.slice(1)].join('::') : call.receiver;
        const fileParts = producer.module.file.split('/');
        const base = fileParts.pop().replace(/\.rs$/, '');
        // A crate-name specifier (`cursive::default()`) owns the crate root
        // file, whose basename is lib/main (fix #369).
        const crateRoot = producer.module.crateRoot === true && !specifier.includes('::') &&
            (base === 'lib' || base === 'main');
        if (specifier !== producer.module.specifier ||
            (!crateRoot && specifier.split('::').at(-1) !== (base === 'mod' ? fileParts.pop() : base))) {
            return inconsistent('module-producer-path-mismatch');
        }
    }
    if (facts.standardWrapper) {
        const wrapper = facts.standardWrapper;
        if (facts.language !== 'rust' || wrapper.callKind !== 'method' || !wrapper.receiver ||
            !['unwrap', 'expect'].includes(wrapper.method)) {
            return incomplete('invalid-standard-wrapper-contract');
        }
        let kind;
        if (wrapper.contract) {
            if (!require('./rust-result-flow').validateRustWrapperContract(wrapper.contract, true)) {
                return incomplete('invalid-standard-wrapper-contract');
            }
            kind = wrapper.contract.kind;
        } else {
            const annotation = wrapper.annotationReceiver;
            const empty = value => Array.isArray(value) && !value.length;
            if (!annotation || !['Result', 'Option'].includes(annotation.type) ||
                annotation.origin?.source !== 'annotation' || annotation.genericParameter !== false ||
                !empty(annotation.wildcardImports) || !empty(annotation.rootDeclarations) || !empty(annotation.rootBindings) ||
                !Array.isArray(annotation.bindings)) return incomplete('invalid-standard-wrapper-annotation');
            const module = annotation.type === 'Result' ? 'result' : 'option';
            const paths = [`std::${module}::${annotation.type}`, `core::${module}::${annotation.type}`];
            if (annotation.qualifier ? !paths.includes(`${annotation.qualifier}::${annotation.type}`)
                : !empty(annotation.localDeclarations) || annotation.bindings.some(b =>
                    (b.alias || b.name) !== annotation.type || !paths.includes(b.module))) {
                return incomplete('shadowed-standard-wrapper-annotation');
            }
            kind = annotation.type;
        }
        return { verdict: 'establishes-other', declaration: {
            builtin: kind, method: wrapper.method, language: 'rust',
        } };
    }
    if (facts.receiverOrigin?.wrapperUnwrap || facts.receiverOrigin?.wrapperPattern) {
        const pattern = facts.receiverOrigin.wrapperPattern;
        const unwrap = pattern || facts.receiverOrigin.wrapperUnwrap;
        const validProjection = pattern
            ? ['Some', 'Ok'].includes(pattern.variant) &&
                pattern.contract?.kind === (pattern.variant === 'Some' ? 'Option' : 'Result') &&
                Array.isArray(pattern.shadowDeclarations) && !pattern.shadowDeclarations.length &&
                Array.isArray(pattern.shadowBindings) && !pattern.shadowBindings.length &&
                (pattern.source?.variable || (isOffset(pattern.source?.start) &&
                    isOffset(pattern.source?.end) && pattern.source.end > pattern.source.start))
            : ['unwrap', 'expect'].includes(unwrap.method);
        if (facts.language !== 'rust' || !validProjection ||
            !require('./rust-result-flow').validateRustWrapperContract(unwrap.contract)) {
            return incomplete('invalid-wrapper-unwrapping-contract');
        }
        if (facts.receiverOrigin.type !== unwrap.contract.type ||
            facts.receiverTypeFlowFile !== unwrap.contract.payload.declaration.file ||
            !sameDeclaration(unwrap.contract.payload.declaration,
                facts.receiverTypeDeclaration || facts.receiverResolvedIn)) {
            return inconsistent('wrapper-payload-identity-mismatch');
        }
    }
    if (facts.builtinReceiver) {
        if (!lazyReceiverTypesModule().isProvenanceBuiltinReceiver(facts.receiverType, facts.language) ||
            facts.builtinReceiver.type !== facts.receiverType ||
            facts.builtinReceiver.language !== facts.language) return inconsistent('builtin-receiver-mismatch');
        if (!facts.receiverOrigin || ['unknown', 'guess'].includes(facts.receiverTypeSource) ||
            facts.receiverOrigin.source !== facts.receiverTypeSource) return incomplete('builtin-origin-not-established');
        return { verdict: 'establishes-other', declaration: { builtin: facts.receiverType, language: facts.language } };
    }
    if (facts.typeReference) {
        const reference = facts.typeReference;
        if (!validIdentity(reference.declaration) || !reference.written ||
            String(reference.written).split(/::|\./).pop() !== reference.declaration.name) {
            return inconsistent('type-reference-mismatch');
        }
        return verdictFor(reference.declaration);
    }
    const castThis = facts.receiverCastThis;
    if (castThis) {
        const receiver = facts.lookup?.receiver;
        if (!validIdentity(castThis.enclosing) || castThis.interfaceType !== facts.receiverType ||
            (receiver && (castThis.enclosing.className !== receiver.name ||
                castThis.enclosing.file !== receiver.file))) return inconsistent('receiver-this-cast-mismatch');
        // Knowing the enclosing class does not prove the implementation an
        // interface cast of this invokes. A subclass may reimplement it.
        // This also applies when a qualified cast prevented member lookup:
        // that missing lookup must not fall through as an unsupported proof.
        return incomplete('receiver-this-cast-dispatch');
    }
    if (facts.lookup) {
        const { receiver, steps, selected } = facts.lookup;
        if (!validIdentity(receiver) || !validIdentity(selected) || !Array.isArray(steps) || !steps.length) {
            return incomplete('missing-receiver-lookup');
        }
        if (!sameDeclaration(receiver, steps[0].owner)) return inconsistent('lookup-origin-mismatch');
        if (!sameDeclaration(receiver, facts.receiverResolvedIn)) return inconsistent('receiver-identity-mismatch');
        const aliases = facts.receiverAliases || [];
        const typeDeclaration = facts.receiverTypeDeclaration || receiver;
        // The written qualifier spells the declaration's enclosing type, its
        // namespace, or (fix #430) its namespace and enclosing types, in full
        // or from an enclosing namespace of the site.
        const qualifiedPath = [typeDeclaration.namespace, typeDeclaration.enclosingType].filter(Boolean).join('.');
        if (facts.receiverTypeQualifier && ['java', 'csharp'].includes(facts.language) &&
            facts.receiverTypeQualifier !== typeDeclaration.enclosingType &&
            facts.receiverTypeQualifier !== typeDeclaration.namespace &&
            !(typeDeclaration.enclosingType && (qualifiedPath === facts.receiverTypeQualifier ||
                qualifiedPath.endsWith(`.${facts.receiverTypeQualifier}`)))) {
            return inconsistent('receiver-qualifier-mismatch');
        }
        if (facts.receiverImportChain && validateConfirmation({ facts: {
            importChain: facts.receiverImportChain,
        } }, typeDeclaration).verdict !== 'establishes-target') return inconsistent('receiver-import-chain-mismatch');
        let resolvedAlias = typeDeclaration;
        for (const alias of aliases) {
            if (!sameDeclaration(alias.declaration, resolvedAlias) ||
                !alias.aliasOf || !alias.name || !validIdentity(alias.target)) return inconsistent('receiver-alias-chain-mismatch');
            const head = String(alias.aliasOf).replace(/^[*&\s]+/, '').split(/[<[]/, 1)[0].trim().split(/::|\./).pop();
            if (head !== alias.name.split(/::|\./).pop() || head !== alias.target.name) return inconsistent('receiver-alias-target-mismatch');
            resolvedAlias = alias.target;
        }
        if (!sameDeclaration(resolvedAlias, receiver)) return inconsistent('receiver-alias-end-mismatch');
        const bound = facts.receiverGenericBound;
        if (bound && (!validIdentity(bound.declaration) || bound.parameter !== facts.receiverType ||
            !bound.bounds?.includes(typeDeclaration.name) || !sameDeclaration(bound.selected, typeDeclaration))) {
            return inconsistent('receiver-generic-bound-mismatch');
        }
        const overload = facts.lookup.overload;
        const group = overload && lazyProvenanceOverloadModule().overloadMemberGroup(steps);
        if (overload && !group) return incomplete('missing-overload-declarations');
        if (overload && !group.some(member => sameDeclaration(declarationIdentity(member), selected))) {
            return inconsistent('selected-member-outside-overload-group');
        }
        const ambiguousOverload = overload?.outcome === 'ambiguous';
        const configurationItem = !overload && Array.isArray(facts.lookup.configurationItem)
            ? facts.lookup.configurationItem : null;
        if (configurationItem && configurationItem.some(item => !validIdentity(item))) {
            return incomplete('missing-configuration-item');
        }
        // Every same-name member of the declaring class, the arguments
        // choosing none (fix #396): the callee is one of them.
        const memberSet = !overload && !configurationItem && facts.lookup.memberSet === true;
        let memberSetMembers = null;
        for (let i = 0; i < steps.length; i++) {
            const step = steps[i];
            if (!validIdentity(step.owner) || !Array.isArray(step.members) || !Array.isArray(step.parents)) {
                return incomplete('missing-member-lookup-facts');
            }
            const named = step.members.filter(member => member.name === selected.name);
            const delegation = step.constructorDelegation;
            if (delegation && (i !== 0 || facts.receiver !== 'super' || selected.kind !== 'constructor' ||
                delegation.enclosing?.kind !== 'constructor' ||
                delegation.enclosing.className !== step.owner.name ||
                delegation.enclosing.file !== step.owner.file ||
                facts.site?.line < delegation.enclosing.startLine || facts.site?.line > delegation.enclosing.endLine ||
                !Array.isArray(delegation.members) || named.length ||
                delegation.members.some(member => member.kind !== 'constructor' || member.className !== step.owner.name))) {
                return inconsistent('constructor-delegation-mismatch');
            }
            // A super lookup (fix #428) passes over the enclosing class's
            // own members: only the first step, for the language's super
            // receiver inside a member of that class.
            const superLookup = step.superLookup;
            if (superLookup) {
                const enclosing = facts.receiverOrigin?.declaration;
                const keyword = require('../languages').langTraits(facts.language)?.superReceiver;
                if (i !== 0 || !keyword || facts.receiver !== keyword || named.length ||
                    facts.receiverOrigin?.source !== 'same-class' || facts.receiverOrigin.superLookup !== true ||
                    !validIdentity(enclosing) || enclosing.className !== step.owner.name ||
                    enclosing.file !== facts.site?.file || facts.site.line < enclosing.startLine ||
                    facts.site.line > enclosing.endLine || !Array.isArray(superLookup.skipped) ||
                    superLookup.skipped.some(member => member.className !== step.owner.name)) {
                    return inconsistent('super-lookup-mismatch');
                }
            }
            // The parts of a C# partial type declare one class's members.
            const parts = Array.isArray(step.partialParts) ? step.partialParts : null;
            if (parts && (facts.language !== 'csharp' || !parts.some(part => sameDeclaration(part, step.owner)) ||
                parts.some(part => !validIdentity(part) || part.name !== step.owner.name || part.kind !== step.owner.kind ||
                    (part.namespace || null) !== (step.owner.namespace || null) ||
                    (part.enclosingType || null) !== (step.owner.enclosingType || null)))) {
                return inconsistent('partial-part-mismatch');
            }
            if (named.some(member => member.className !== step.owner.name ||
                (member.namespace || null) !== (step.owner.namespace || null) ||
                (member.enclosingType || null) !== (step.owner.enclosingType || null) ||
                (facts.language !== 'go' && member.file !== step.owner.file &&
                    !parts?.some(part => part.file === member.file) &&
                    // Rust impl blocks may sit in any file of the crate.
                    !require('../languages').langTraits(facts.language)?.itemScopeResolution))) {
                return inconsistent('member-owner-mismatch');
            }
            if (i + 1 < steps.length) {
                if (named.length && !overload) return inconsistent('overriding-member-before-target');
                const next = steps[i + 1];
                if (next.enclosingOf) {
                    // A lexical hop (fix #428): a bare call, a hierarchy that
                    // ends here with no member of the name since the type
                    // it started from, and the declaration enclosing it.
                    const inner = next.enclosingOf;
                    let start = 0;
                    for (let j = i; j > 0; j--) if (steps[j].enclosingOf) { start = j; break; }
                    const segments = String(inner?.enclosingType || '').split('.');
                    const outerName = segments.pop();
                    if (facts.receiver || facts.receiverOrigin?.source !== 'same-class' || !['java', 'csharp'].includes(facts.language) ||
                        step.parents.length !== 0 || !validIdentity(inner) || !sameDeclaration(inner, steps[start].owner) ||
                        steps.slice(start, i + 1).some(prior => prior.members.some(member => member.name === selected.name)) ||
                        next.owner.name !== outerName || next.owner.file !== inner.file ||
                        (next.owner.enclosingType || null) !== (segments.length ? segments.join('.') : null) ||
                        next.owner.startLine > inner.startLine || (next.owner.endLine ?? next.owner.startLine) < inner.endLine) {
                        return inconsistent('unproven-enclosing-hop');
                    }
                } else if (!step.parents.some(parent => sameDeclaration(parent, next.owner))) {
                    return inconsistent('unproven-inheritance-hop');
                }
            } else if (configurationItem) {
                // One member in several build configurations: the witness
                // names exactly the step's same-name members.
                if (named.length !== configurationItem.length ||
                    !named.every(member => configurationItem.some(item => sameDeclaration(item, member))) ||
                    !configurationItem.some(item => sameDeclaration(item, selected))) {
                    return inconsistent('configuration-item-mismatch');
                }
            } else if (memberSet) {
                if (named.length < 2 || !named.some(member => sameDeclaration(member, selected))) {
                    return inconsistent('member-set-mismatch');
                }
                memberSetMembers = named;
            } else if (!overload && (named.length !== 1 || !sameDeclaration(named[0], selected))) {
                const propertyRead = facts.valueReference && step.propertyRead &&
                    sameDeclaration(propertyReadMember(named), selected);
                if (!propertyRead && !lazyProvenanceOverloadModule().validateOverload(step.overload, named, selected, false, false, facts.site)) {
                    return incomplete('ambiguous-or-missing-member');
                }
            }
        }
        if (overload && !lazyProvenanceOverloadModule().validateOverload(
            overload, group.map(declarationIdentity), selected, invalidCall, ambiguousOverload, facts.site)) {
            return incomplete(overload.outcome === 'no-fit' ? 'no-applicable-overload' : 'ambiguous-or-missing-member');
        }
        if (facts.receiverTypeSource === 'guess' || facts.receiverTypeSource === 'unknown') {
            return incomplete('receiver-origin-not-established');
        }
        if (!facts.receiverOrigin || facts.receiverOrigin.source === 'unknown') {
            return incomplete('missing-receiver-origin');
        }
        if (facts.receiverOrigin.source !== facts.receiverTypeSource) {
            return inconsistent('receiver-source-mismatch');
        }
        if (memberSetMembers) {
            if (targets.some(target => memberSetMembers.some(member => sameDeclaration(target, member)))) {
                // A choice among them the replay cannot state (fix #428).
                return facts.lookupGap ? { verdict: 'incomplete', diagnostic: facts.lookupGap, gap: true }
                    : incomplete('ambiguous-or-missing-member');
            }
            return { verdict: 'establishes-other', declarations: memberSetMembers };
        }
        if (ambiguousOverload) {
            // Every overload is known, but the argument shape cannot choose
            // one. This proves no particular target. It can still establish
            // that an unrelated target is outside the entire member group.
            const declarations = group.map(declarationIdentity);
            if (targets.some(target => declarations.some(member => sameDeclaration(target, member)))) {
                return incomplete('ambiguous-or-missing-member');
            }
            return { verdict: 'establishes-other', declarations };
        }
        if (configurationItem) {
            return targets.some(target => configurationItem.some(item => sameDeclaration(target, item)))
                ? { verdict: 'establishes-target' }
                : { verdict: 'establishes-other', declarations: configurationItem };
        }
        return verdictFor(selected);
    }
    if (facts.binding) {
        if (!validIdentity(facts.binding.declaration) || !facts.binding.referenceId ||
            facts.binding.referenceId !== facts.binding.declaration.bindingId) {
            return incomplete('missing-binding-witness');
        }
        return verdictFor(facts.binding.declaration);
    }
    if (facts.importChain) {
        const chain = facts.importChain;
        if (!chain.length) return incomplete('empty-import-chain');
        for (let i = 0; i < chain.length; i++) {
            const hop = chain[i];
            if (!hop.localName || !hop.importedName || !hop.fromFile || !hop.toFile) {
                return incomplete('missing-import-name-hop');
            }
            if (hop.wildcards) {
                const sources = hop.wildcards;
                if (!Array.isArray(sources) || !sources.length || sources.some(source =>
                    !source.file || source.binding?.name !== '*' || !source.binding.topLevel || !source.binding.module ||
                    !Number.isInteger(source.binding.origin?.start) || source.exports?.name !== '__all__' ||
                    !Number.isInteger(source.exports.origin?.start) || !Array.isArray(source.exports.literals) ||
                    !Array.isArray(source.exports.otherReferences) || source.exports.otherReferences.length ||
                    source.exports.literals.some(literal => typeof literal.value !== 'string' ||
                        literal.origin?.nodeType !== 'string' || !Number.isInteger(literal.origin.start)))) {
                    return incomplete('missing-wildcard-export-list');
                }
                const selected = sources.filter(source => source.exports.literals.some(literal => literal.value === hop.importedName));
                if (selected.length !== 1 || selected[0].file !== hop.toFile ||
                    selected[0].binding.module !== hop.module || hop.localName !== hop.importedName) {
                    return inconsistent('wildcard-export-owner-mismatch');
                }
            }
            if (i > 0 && (chain[i - 1].toFile !== hop.fromFile ||
                chain[i - 1].importedName !== hop.localName)) {
                return inconsistent('import-name-chain-mismatch');
            }
        }
        const last = chain.at(-1);
        if (!validIdentity(last.declaration) || last.declaration.file !== last.toFile ||
            last.declaration.name !== last.importedName) return incomplete('missing-import-declaration');
        return verdictFor(last.declaration);
    }
    // A lookup this collector cannot state yet (fix #428: extension
    // invocations, impl selection, members a using-declaration brings in,
    // const/ref-qualified pairs, trait-provided methods, Rust name scopes)
    // proves nothing: for exclusion and receiver migration it is incomplete,
    // as before; on an edge another rule confirmed it reads `unsupported`.
    if (facts.lookupGap) return { verdict: 'incomplete', diagnostic: facts.lookupGap, gap: true };
    // An unsupported rule is an instrumentation result, not a failed proof.
    // A collector that entered a supported lookup must still fail closed if
    // its witness is absent (including when a saved witness was tampered with).
    if (facts.receiverResolvedIn && !facts.lookupUnsupported) return incomplete('missing-receiver-lookup');
    return { verdict: 'unsupported', diagnostic: 'rule-not-yet-validated' };
}

/** An invalid member-family call is a diagnostic, never a confirmed edge. */
function validateCallMismatch(provenance, target) {
    const constructor = provenance?.facts?.constructorCall;
    if (constructor) {
        if (constructor.overload?.outcome !== 'no-fit' ||
            !constructor.members?.some(member => sameDeclaration(member, target))) return false;
        return validateConfirmation(provenance, constructor.members, true).verdict === 'establishes-target';
    }
    const lookup = provenance?.facts?.lookup;
    if (lookup?.overload?.outcome !== 'no-fit') return false;
    const members = lookup.steps.flatMap(step => step.members || []);
    if (!members.some(member => sameDeclaration(member, target))) return false;
    return validateConfirmation(provenance, members, true).verdict === 'establishes-target';
}

function createProvenance(evidence, resolution) {
    const facts = { ...(evidence.facts || {}) };
    const source = facts.receiverTypeSource || 'unknown';
    const rules = [];
    if (evidence.possibleDispatch) rules.push('possible-dispatch');
    if (evidence.methodAmbiguous) rules.push('method-ambiguous');
    // A qualified static call resolved to its class is type-qualified, not
    // a same-class receiver (fix #428).
    if (evidence.resolvedBySameClass && !evidence.qualifiedOwner) rules.push('same-class');
    if (evidence.extensionMethod) rules.push('extension-method');
    if (evidence.hasReceiverType || evidence.resolvedByReceiverHint) {
        rules.push(TYPE_SOURCE_RULES[source] || 'receiver-type');
    }
    if (evidence.typeQualifiedReceiver) rules.push('type-qualified');
    if (evidence.moduleOwnedPath) rules.push('module-owned');
    if (evidence.itemScope) rules.push('item-scope');
    if (evidence.hasBindingId) rules.push('binding');
    if (evidence.hasSingleOwnerEvidence) rules.push('single-owner');
    if (evidence.hasImportEvidence) {
        // A C/C++ include closure that needs a basename-resolved include
        // edge (no compile database or include path proves it) is the
        // weaker include evidence (fix #361).
        rules.push(evidence.includeBasename ? 'include-basename'
            : facts.importChain ? 'import-chain' : 'import-supported');
    }
    if (evidence.hasReceiverEvidence) rules.push('receiver-binding');
    if (evidence.hasSamePackageEvidence) rules.push('same-package');
    // A call target produced by expanding a project macro invocation
    // (fix #362) leads the rule list: the name exists only after token
    // substitution, whatever scope evidence then bound it.
    if (evidence.macroExpansion) {
        rules.unshift('macro-expansion');
        facts.macroExpansion = {
            macro: evidence.macroExpansion.macro,
            definition: evidence.macroExpansion.definition,
            origin: evidence.macroExpansion.origin,
        };
    }
    if (!rules.length) rules.push(evidence.reason || resolution || 'unknown');
    const provenance = { rule: rules[0], rules: [...new Set(rules)], facts };
    if (facts.targets?.length) {
        const checked = validateConfirmation(provenance, facts.targets);
        provenance.validation = checked.gap ? 'unsupported' : checked.verdict;
        if (checked.diagnostic) provenance.diagnostic = checked.diagnostic;
    } else {
        provenance.validation = 'incomplete';
        provenance.diagnostic = 'missing-target-identity';
    }
    return provenance;
}

function summarizeProvenance(sites) {
    if (!sites?.length) return null;
    const provenance = sites.map(site => site.provenance || site).filter(p => p.rule);
    const rules = [...new Set(provenance.flatMap(p => p.rules || [p.rule]))].sort(codeUnitCompare);
    return {
        // Equal scores retain occurrence order; weaker evidence sets the
        // aggregate rule while every occurrence keeps its own full witness.
        rule: sites.reduce((weakest, site) =>
            (site.evidenceScore ?? Infinity) < (weakest.evidenceScore ?? Infinity) ? site : weakest
        ).provenance?.rule || provenance[0].rule,
        rules,
        validation: provenance.every(p => p.validation === 'establishes-target')
            ? 'establishes-target' : 'incomplete',
    };
}

module.exports = {
    TYPE_SOURCE_RULES, declarationIdentity, identityKey, validIdentity, sameDeclaration, propertyReadMember,
    validateConfirmation, validateCallMismatch, createProvenance, summarizeProvenance,
};
