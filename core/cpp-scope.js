/**
 * core/cpp-scope.js - C++ qualified-name resolution for call qualifiers.
 *
 * A path call `Q::f(...)` names a member of a class when Q denotes a type and
 * a namespace-scope function when Q denotes a namespace. The two AST shapes
 * are identical (qualified_identifier), so the caller contract must decide
 * what Q denotes before it may confirm or exclude anything:
 *
 *   - `type`:      Q resolves (through `using`/`typedef` aliases, template
 *                  arguments stripped) to project class definitions
 *   - `namespace`: Q names a namespace the project declares and no visible
 *                  type of that spelling exists
 *   - `unknown`:   anything else (template parameters, external types,
 *                  unresolved aliases); callers route such sites UNVERIFIED
 *
 * Namespaces come from the AST (`namespace a { ... }`) plus namespaces opened
 * by object-like macros whose replacement list is a namespace opener
 * (`#define LIB_BEGIN namespace lib { inline namespace v1 {`): the parser
 * records each macro's namespace effect from its replacement tokens and each
 * standalone macro line at namespace scope; this module replays those
 * markers per file to give every definition its effective namespace.
 *
 * Everything is memoized on the index (`_cppScope`) and reset at build/load.
 */

const { codeUnitCompare, isValueDefinition, symbolsSpanning } = require('./shared');
const { projectFact, sharedRead } = require('./provenance-overload');

const TYPE_KINDS = new Set(['class', 'struct', 'union', 'enum', 'interface']);
const MAX_ALIAS_HOPS = 8;

function _state(index) {
    let state = index._cppScope;
    if (!state) {
        state = {
            macroEffects: new Map(),
            filePrefixes: new Map(),
            inventory: null,
            resolved: new Map(),
        };
        index._cppScope = state;
    }
    return state;
}

// Source-derived conversion declarations share this build's invalidation.
function conversionSyntaxMemo(index) {
    const state = _state(index);
    return state.conversionSyntax || (state.conversionSyntax = new Map());
}

// Live queries can reuse pure conversion results until index facts change.
// Witness views recompute from their recorded raw declarations instead.
function conversionResultMemo(index) {
    const state = _state(index);
    return state.conversionResults || (state.conversionResults = new Map());
}

function resetCppScope(index) {
    index._cppScope = null;
}

function _isCppFile(index, file) {
    return index.files.get(file)?.language === 'cpp';
}

// Lookup consumes declaration inventories by kind. Record that raw subset
// so a type or macro query does not copy unrelated same-name value members
// into every overload witness. Scope and visibility still replay below.
function _declarationsOfKind(index, name, kind) {
    return projectFact(index, `cpp-${kind}-declarations:${name}`, live => {
        const state = _state(live);
        const memo = state.declarationKinds || (state.declarationKinds = new Map());
        const key = `${kind}\0${name}`;
        if (!memo.has(key)) memo.set(key, (live.symbols.get(name) || []).filter(definition => kind === 'macro'
            ? definition.type === 'macro'
            : _isCppFile(live, definition.file) && (TYPE_KINDS.has(definition.type) ||
                definition.type === 'type' && definition.aliasOf)));
        return memo.get(key);
    });
}

/** Files a translation unit rooted at `file` sees through its includes. */
function includeClosure(index, file) {
    const state = _state(index);
    if (!state.closures) state.closures = new Map();
    const cached = state.closures.get(file);
    if (cached) return cached;
    const visible = sharedRead(index, `cpp-include-closure:${file}`, view => {
        const seen = new Set([file]);
        const queue = [file];
        for (let i = 0; i < queue.length; i++) {
            for (const imported of view.importGraph?.get(queue[i]) || []) {
                if (seen.has(imported)) continue;
                seen.add(imported);
                queue.push(imported);
            }
        }
        return seen;
    });
    state.closures.set(file, visible);
    return visible;
}

/**
 * Namespace effect of macro NAME as seen from `file`: the definitions in the
 * file or its include closure must agree on one effect (a project may
 * redefine the macro for another configuration elsewhere). Disagreeing or
 * unmodeled definitions are never scope evidence.
 */
function _macroEffect(index, name, file) {
    const state = _state(index);
    const cacheKey = `${name}\0${file}`;
    if (state.macroEffects.has(cacheKey)) return state.macroEffects.get(cacheKey);
    const visible = includeClosure(index, file);
    let effect = null;
    let key = null;
    for (const definition of _declarationsOfKind(index, name, 'macro')) {
        if (!visible.has(definition.file)) continue;
        const scope = definition.namespaceScope;
        const scopeKey = scope ? JSON.stringify(scope) : '';
        if (key === null) {
            key = scopeKey;
            effect = scope || null;
        } else if (key !== scopeKey) {
            effect = null;
            break;
        }
    }
    if (effect && (effect.opens || []).length > 0) {
        effect = { ...effect, opens: effect.opens.map(group =>
            group.flatMap(name => _expandedNamespaceName(index, name, visible))) };
    }
    state.macroEffects.set(cacheKey, effect);
    return effect;
}

/**
 * A namespace name an opener spells with an object-like macro (`namespace
 * LIB_NAMESPACE {` beside `#define LIB_NAMESPACE lib`) names the namespace the
 * macro expands to (fix #396): the segments of its replacement list when every
 * definition the file sees agrees on a (qualified) identifier. Otherwise the
 * spelling itself.
 */
function _expandedNamespaceName(index, name, visible, depth = 0) {
    if (depth > 4) return [name];
    let body = null;
    for (const definition of _declarationsOfKind(index, name, 'macro')) {
        if (!visible.has(definition.file)) continue;
        if (Array.isArray(definition.ppParams) || typeof definition.ppBody !== 'string') return [name];
        const text = definition.ppBody.replace(/\s+/g, '');
        if (!/^[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*$/.test(text)) return [name];
        if (body === null) body = text;
        else if (body !== text) return [name];
    }
    if (body === null || body === name) return [name];
    return body.split('::').flatMap(segment => _expandedNamespaceName(index, segment, visible, depth + 1));
}

/**
 * Line-ordered namespace prefixes opened by macro markers in `file`:
 * `[{ line, prefix }]` where `prefix` applies to lines after `line`. Null
 * when the markers do not balance (a close with nothing open): the file's
 * macro scopes are then unknown and contribute nothing.
 */
function _filePrefixes(index, file) {
    const state = _state(index);
    if (state.filePrefixes.has(file)) return state.filePrefixes.get(file);
    // Every witness of an operation reads a file's macro scopes alike: a
    // capture derives them once and records that derivation's reads (fix
    // #435: each type-lookup capture re-derived them).
    const transitions = index.isProvenanceFactIndex && typeof index.sharedRead === 'function'
        ? index.sharedRead(`cpp-file-prefixes\0${file}`, view => _filePrefixesUncached(view, file))
        : _filePrefixesUncached(index, file);
    state.filePrefixes.set(file, transitions);
    return transitions;
}

function _filePrefixesUncached(index, file) {
    const entry = index.files.get(file);
    const markers = entry?.macroScopeMarkers || [];
    let transitions = [];
    const stack = [];
    for (const marker of markers) {
        const effect = _macroEffect(index, marker.name, file);
        if (!effect) continue;
        if (effect.closes > 0) {
            if (effect.closes > stack.length) {
                transitions = null;
                break;
            }
            stack.length -= effect.closes;
        }
        for (const group of effect.opens || []) stack.push(group);
        transitions.push({ line: marker.line, prefix: stack.flat().join('::') });
    }
    return transitions;
}

function _macroPrefixAt(index, file, line) {
    const transitions = _filePrefixes(index, file);
    if (!transitions) return '';
    let prefix = '';
    for (const transition of transitions) {
        if (transition.line >= line) break;
        prefix = transition.prefix;
    }
    return prefix;
}

/** Effective namespace of a definition: macro-opened prefix + AST namespace. */
function effectiveNamespace(index, definition) {
    if (!definition?.file) return definition?.namespace || '';
    const prefix = _macroPrefixAt(index, definition.file, definition.startLine);
    const own = definition.namespace || '';
    return prefix && own ? `${prefix}::${own}` : prefix || own;
}

/** Effective namespace enclosing an arbitrary source position. */
function namespaceAt(index, file, line) {
    const prefix = _macroPrefixAt(index, file, line);
    let own = '';
    let ownSpan = Infinity;
    // The innermost definition containing the line carries the AST
    // namespace of that position.
    const enclosing = projectFact(index, `cpp-namespace-spans:${file}:${line}`, live =>
        symbolsSpanning(live.files.get(file)?.symbols, line).map(symbol => ({
            startLine: symbol.startLine, endLine: symbol.endLine, namespace: symbol.namespace,
        })));
    for (const symbol of enclosing) {
        const span = symbol.endLine - symbol.startLine;
        if (span < ownSpan) {
            ownSpan = span;
            own = symbol.namespace || '';
        }
    }
    return prefix && own ? `${prefix}::${own}` : prefix || own;
}

function* _namespaceInventory(index, namespaces) {
    for (const entry of index.files.values()) {
        if (entry.language !== 'cpp') continue;
        for (const symbol of entry.symbols || []) {
            const namespace = effectiveNamespace(index, symbol);
            if (!namespace || namespaces.has(namespace)) continue;
            const parts = namespace.split('::');
            for (let i = 1; i <= parts.length; i++) {
                yield parts.slice(0, i).join('::');
            }
        }
    }
}

function _hasNamespace(index, namespace) {
    // A witness records the answer, never the project-wide inventory (fix #418).
    if (index.isProvenanceFactIndex) {
        return projectFact(index, `cpp-namespace:${namespace}`, live => _hasNamespace(live, namespace));
    }
    const state = _state(index);
    if (!state.inventory) state.inventory = new Set();
    if (state.inventory.has(namespace)) return true;
    if (state.inventoryComplete) return false;
    if (!state.inventoryScan) state.inventoryScan = _namespaceInventory(index, state.inventory);
    // A successful lookup needs only the prefix it found. Keep the scan
    // position so later lookups can discover every remaining namespace.
    let next;
    while (!(next = state.inventoryScan.next()).done) {
        const name = next.value;
        state.inventory.add(name);
        if (name === namespace) return true;
    }
    state.inventoryComplete = true;
    state.inventoryScan = null;
    return false;
}

/** Remove template argument lists (depth-aware) and whitespace. */
function stripTemplateArguments(text) {
    let plain = '';
    let depth = 0;
    for (const character of String(text || '')) {
        if (character === '<') {
            depth++;
            continue;
        }
        if (character === '>') {
            depth = Math.max(0, depth - 1);
            continue;
        }
        if (depth === 0) plain += character;
    }
    // A leading keyword is a separate token (`typename T::x`, `struct S`);
    // a name that merely starts with its letters (`classify_object`,
    // `constant`) is not (fix #386).
    return plain.replace(/^\s*(?:typename|class|struct|const)\s+/, '').replace(/\s+/g, '');
}

/** `A<x::y>::B` -> ['A<x::y>', 'B']: `::` outside template arguments. */
function _splitScope(text) {
    const parts = [];
    let depth = 0;
    let current = '';
    const value = String(text || '');
    for (let i = 0; i < value.length; i++) {
        const character = value[i];
        if (character === '<') depth++;
        else if (character === '>') depth = Math.max(0, depth - 1);
        if (depth === 0 && character === ':' && value[i + 1] === ':') {
            if (current) parts.push(current.trim());
            current = '';
            i++;
            continue;
        }
        current += character;
    }
    if (current.trim()) parts.push(current.trim());
    return parts;
}

function _enclosingPrefixes(namespace) {
    const parts = namespace ? namespace.split('::') : [];
    const prefixes = [];
    for (let i = parts.length; i >= 0; i--) prefixes.push(parts.slice(0, i).join('::'));
    return prefixes;
}

function _join(left, right) {
    return left && right ? `${left}::${right}` : left || right;
}

function _scopeOf(index, definition) {
    return _join(effectiveNamespace(index, definition), definition.enclosingType || '');
}

function _typeCandidates(index, name) {
    return _declarationsOfKind(index, name, 'type');
}

/**
 * Using-declarations, using-directives and namespace aliases in scope at a
 * source position: the position's own file (earlier lines, block scope
 * respected) plus namespace-scope facts of every header it includes.
 */
function _usingsInScope(index, context, visibleFiles) {
    const out = [];
    const take = (file, fact) => {
        if (file === context.file) {
            if (fact.line > context.line) return;
            if (Number.isInteger(context.column)) {
                if (fact.line === context.line && fact.column > context.column) return;
                if (fact.scopeStartLine === context.line && context.column < fact.scopeStartColumn) return;
                if (fact.scopeEndLine === context.line && context.column >= fact.scopeEndColumn) return;
            }
            if (fact.ppGroups?.some(group => {
                const branch = _branchAt(group, context.line);
                return branch >= 0 && branch !== _branchAt(group, fact.line);
            })) return;
            if (fact.scopeStartLine != null &&
                (context.line < fact.scopeStartLine || context.line > fact.scopeEndLine)) return;
        } else if (fact.scopeStartLine != null) {
            return;
        }
        const state = _state(index);
        if (!state.expandedFacts) state.expandedFacts = new WeakMap();
        let expanded = state.expandedFacts.get(fact);
        if (!expanded) {
            expanded = _withExpandedTarget(index, { ...fact, file });
            state.expandedFacts.set(fact, expanded);
        }
        out.push(expanded);
    };
    for (const fact of index.files.get(context.file)?.cppUsings || []) take(context.file, fact);
    for (const file of visibleFiles || []) {
        if (file === context.file) continue;
        for (const fact of index.files.get(file)?.cppUsings || []) take(file, fact);
    }
    return out;
}

function _branchAt(group, line) {
    return Number.isInteger(line) ? group.branches.findIndex(([start, end]) =>
        start <= line && line <= end) : -1;
}

/** An import and a local declaration can bind one name in different builds. */
function _conditionalImports(index, definition) {
    if (!definition?.file || definition.className || definition.receiver || definition.enclosingType ||
        definition.type === 'macro') return [];
    const facts = index.files.get(definition.file)?.cppUsings;
    if (!facts?.some(fact => fact.name === definition.name && fact.ppGroups?.length)) return [];
    const state = _state(index);
    state.conditionalImports ||= new WeakMap();
    if (state.conditionalImports.has(definition)) return state.conditionalImports.get(definition);
    const namespace = effectiveNamespace(index, definition);
    const out = [];
    // Qualifier lookup can revisit this declaration through a namespace alias.
    state.conditionalImports.set(definition, out);
    for (const raw of facts) {
        if (!['declaration', 'namespace-alias'].includes(raw.kind) ||
            raw.name !== definition.name || raw.scopeStartLine != null) continue;
        const groups = (raw.ppGroups || []).filter(group => {
            const branch = _branchAt(group, definition.startLine);
            return branch >= 0 && branch !== _branchAt(group, raw.line);
        });
        if (groups.length === 0 || effectiveNamespace(index,
            { file: definition.file, startLine: raw.line, namespace: raw.namespace }) !== namespace) continue;
        if (raw.kind === 'namespace-alias') {
            out.push({ groups });
            continue;
        }
        const fact = _withExpandedTarget(index, { ...raw, file: definition.file });
        const qualifier = fact.target.replace(/^::/, '').split('::').slice(0, -1).join('::');
        const supplier = resolveQualifier(index, _factContext(index, fact, definition.file),
            qualifier, includeClosure(index, definition.file));
        if (supplier.kind === 'namespace' &&
            (supplier.resolvedNamespace || supplier.namespace) === namespace) continue;
        out.push({ groups });
    }
    state.conditionalImports.set(definition, out);
    return out;
}

/** null: unchanged binding; other: absent here; uncertain: build selects it. */
function conditionalImportBinding(index, definitions, site) {
    let affected = false;
    let allOther = true;
    for (const definition of definitions) {
        const imports = _conditionalImports(index, definition);
        // The import alternatives live in the definition's file: a
        // translation unit that cannot include it reaches the definition
        // by linkage alone, whatever that file's configuration (fix #419).
        if (imports.length === 0 || site.file !== definition.file &&
            require('./callers')._cppTargetVisibility(index, site.file, [definition]) === 'no') {
            allOther = false;
            continue;
        }
        affected = true;
        let other = false;
        let unknown = false;
        for (const item of imports) for (const group of item.groups) {
            const branch = site.file === definition.file ? _branchAt(group, site.line) : -1;
            if (branch < 0) unknown = true;
            else if (branch !== _branchAt(group, definition.startLine)) other = true;
        }
        // One known incompatible branch excludes this definition even if
        // an outer or nested condition remains unknown.
        if (other) continue;
        allOther = false;
        if (!unknown) return null;
    }
    return affected ? (allOther ? 'other' : 'uncertain') : null;
}

/**
 * A using fact whose target spells a namespace through an object-like macro
 * (`using namespace LIB_NAMESPACE;`, `using LIB_NAMESPACE::f;`) names what
 * the macro expands to where the directive is written (fix #396). The last
 * segment of a using-declaration is the declared name, never expanded.
 */
function _withExpandedTarget(index, fact) {
    const target = typeof fact.target === 'string' ? fact.target : null;
    if (!target || !/[A-Za-z_]/.test(target)) return fact;
    const global = target.startsWith('::');
    const segments = target.replace(/^::/, '').split('::').filter(Boolean);
    if (segments.some(part => !/^[A-Za-z_]\w*$/.test(part))) return fact;
    const keepLast = fact.kind === 'declaration' && segments.length > 1;
    const head = keepLast ? segments.slice(0, -1) : segments;
    if (!head.some(part => _declarationsOfKind(index, part, 'macro').length)) {
        return fact;
    }
    const visible = includeClosure(index, fact.file);
    const expanded = [...head.flatMap(part => _expandedNamespaceName(index, part, visible)),
        ...(keepLast ? [segments[segments.length - 1]] : [])];
    if (expanded.join('::') === segments.join('::')) return fact;
    return { ...fact, target: `${global ? '::' : ''}${expanded.join('::')}` };
}

/**
 * Can `::name` (qualified lookup in the global namespace) reach a
 * declaration in namespace `targetNamespace` (fix #393)? Only through a
 * using-directive or using-declaration at global namespace scope visible at
 * the site: 'no' when none can nominate it, 'maybe' when one may.
 */
function globalQualifiedReaches(index, context, targetNamespace, name, visibleFiles) {
    if (!targetNamespace) return 'yes';
    const target = targetNamespace.split('::');
    for (const fact of _usingsInScope(index, context, visibleFiles)) {
        if (fact.scopeStartLine != null) continue;
        const where = _join(_macroPrefixAt(index, fact.file, fact.line), fact.namespace || '');
        if (where) continue;
        const spelled = String(fact.target || '').replace(/^::/, '').split('::').filter(Boolean);
        if (fact.kind === 'directive') {
            // `using namespace a::b;` nominates the namespace its (possibly
            // partial) spelling resolves to: any suffix of the target.
            const tail = target.slice(-spelled.length);
            if (spelled.length > 0 && tail.join('::') === spelled.join('::')) return 'maybe';
        } else if (fact.kind === 'declaration' && fact.name === name) {
            return 'maybe';
        }
    }
    return 'no';
}

function _factContext(index, fact, origin) {
    return {
        file: fact.file,
        line: fact.line,
        namespace: _join(_macroPrefixAt(index, fact.file, fact.line), fact.namespace || ''),
        className: null,
        origin,
    };
}

/**
 * Resolve a (possibly qualified) type spelling from a source context to the
 * class definitions it denotes.
 * @returns {{kind:'type', classes:object[], visible:boolean}|{kind:'namespace', namespace:string}|{kind:'unknown', why:string}}
 */
function resolveQualifier(index, context, spelling, visibleFiles, depth = 0, options = {}) {
    // `declarations` (fix #386): report the declarations name lookup finds
    // for the last segment (a class, or a typedef/alias of that spelling)
    // instead of the classes an alias denotes.
    const declarationsOnly = options.declarations === true;
    const values = declarationsOnly && options.values === true;
    const plain = stripTemplateArguments(spelling);
    const global = plain.startsWith('::');
    let segments = plain.replace(/^::/, '').split('::').filter(Boolean);
    if (segments.length === 0 || segments.some(part => !/^[A-Za-z_]\w*$/.test(part))) {
        return { kind: 'unknown', why: 'unparsed-qualifier' };
    }
    // A qualifier segment spelled by an object-like macro
    // (`LIB_NAMESPACE::detail::X`) is the name the macro expands to, as in
    // macro-opened namespaces (fix #396).
    if (segments.length > 1 && visibleFiles && segments.slice(0, -1).some(part =>
        _declarationsOfKind(index, part, 'macro').length)) {
        segments = [...segments.slice(0, -1).flatMap(part => _expandedNamespaceName(index, part, visibleFiles)),
            segments[segments.length - 1]];
    }
    if (depth > MAX_ALIAS_HOPS) return { kind: 'unknown', why: 'alias-depth' };
    const origin = context.origin || context.file;
    const cacheKey = `${origin}\0${context.file}\0${context.line}:${context.column ?? ''}\0${context.className || ''}\0${plain}` +
        `${declarationsOnly ? '\0d' : ''}${options.externalTypes ? '\0external' : ''}${values ? `\0v:${options.valueSite?.index ?? ''}` : ''}${context.namespace != null ? `\0ns:${context.namespace}` : ''}`;
    const state = _state(index);
    if (state.resolved.has(cacheKey)) return state.resolved.get(cacheKey);
    const finish = result => {
        state.resolved.set(cacheKey, result);
        return result;
    };
    const name = segments[segments.length - 1];
    const qualifier = segments.slice(0, -1).join('::');
    const contextNamespace = context.namespace ??
        namespaceAt(index, context.file, context.line);
    const usings = global ? [] : _usingsInScope(index, context, visibleFiles);

    // A using-declaration or namespace alias that introduces the first
    // segment rewrites it to the introduced entity, resolved where the
    // declaration sits.
    const introducers = usings.filter(fact =>
        (fact.kind === 'declaration' || fact.kind === 'namespace-alias') &&
        fact.name === segments[0]);
    if (introducers.some(fact => fact.ppGroups?.length > 0)) {
        const scopes = new Set(_enclosingPrefixes(contextNamespace));
        const local = (index.symbols.get(segments[0]) || []).filter(definition =>
            visibleFiles?.has(definition.file) && scopes.has(effectiveNamespace(index, definition)));
        if (conditionalImportBinding(index, local, context) === 'uncertain') {
            return finish({ kind: 'unknown', why: 'configuration-alternative' });
        }
    }
    if (introducers.length > 0) {
        const targets = new Set(introducers.map(fact => fact.target));
        if (targets.size !== 1) {
            // Different namespace aliases leave identity undecided while
            // still proving the qualifier cannot name a class. A type
            // alternative keeps even that category uncertain.
            const scopes = new Set(_enclosingPrefixes(contextNamespace));
            const localTypes = _typeCandidates(index, segments[0]).some(definition =>
                visibleFiles?.has(definition.file) && scopes.has(effectiveNamespace(index, definition)));
            const namespaceOnly = segments.length === 1 && !localTypes &&
                introducers.every(fact => fact.kind === 'namespace-alias');
            return finish({ kind: 'unknown', why: 'ambiguous-using',
                ...(namespaceOnly && { namespaceOnly: true }) });
        }
        const fact = introducers[0];
        const rewritten = [fact.target, ...segments.slice(1)].join('::');
        return finish(resolveQualifier(index, _factContext(index, fact, origin),
            rewritten, visibleFiles, depth + 1, options));
    }

    const scopes = global ? [''] : _enclosingPrefixes(contextNamespace);
    if (!global && context.className) {
        // Member types of the enclosing class are found before namespace
        // scope, then those of each lexically enclosing class, innermost
        // first (fix #396: a nested class body or an out-of-line member of
        // `SkipList<K, C>::Node` sees Node's and SkipList's member types). A
        // declaration's scope names its immediate class; out-of-line template
        // members spell that class with arguments.
        const classScopes = [_join(contextNamespace, context.className)];
        const chain = _splitScope(context.className);
        for (let i = chain.length - 1; i >= 0; i--) {
            classScopes.push(_join(contextNamespace, chain[i]));
            const plainClass = stripTemplateArguments(chain[i]);
            if (plainClass) classScopes.push(_join(contextNamespace, plainClass));
        }
        scopes.unshift(...new Set(classScopes));
    }
    // using-directives make a namespace's members visible to unqualified
    // lookup of the first segment.
    for (const fact of usings) {
        if (fact.kind !== 'directive') continue;
        const target = fact.target.replace(/^::/, '');
        const factNamespace = _factContext(index, fact, origin).namespace;
        for (const prefix of _enclosingPrefixes(factNamespace)) {
            const full = _join(prefix, target);
            if (!scopes.includes(full)) scopes.push(full);
        }
    }
    const enumScopes = new Map();
    const candidates = values ? (index.symbols.get(name) || []).filter(definition => {
        if (!_isCppFile(index, definition.file) || !isValueDefinition(definition)) return false;
        const info = require('./value-references').enumValueBindingInfo(index, definition);
        if (info?.scope?.type === 'field_declaration_list') return false;
        if (!definition.className) return true;
        const owner = info?.unscoped && require('./class-identity').ownerRefOf(index, definition);
        if (!owner?.def) return false;
        const local = info.scope && !['translation_unit', 'field_declaration_list'].includes(info.scope.type);
        if (local && (options.valueSite?.file !== definition.file ||
            info.scope.startIndex > options.valueSite.index || info.scope.endIndex <= options.valueSite.index)) return false;
        enumScopes.set(definition, { definition: owner.def, ...(local && { scope: info.scope }) });
        return true;
    })
        : _typeCandidates(index, name);
    let matched = [];
    // Innermost scope wins (C++ unqualified and qualified lookup both stop
    // at the first scope that declares the name).
    for (const scope of scopes) {
        const want = _join(scope, qualifier);
        matched = candidates.filter(definition => {
            const declared = enumScopes.get(definition)?.definition || definition;
            if (_scopeOf(index, declared) !== want) return false;
            // Block-scope aliases are visible only inside their own block.
            if (declared.lexicalScopeStartLine != null &&
                declared.lexicalScopeEndLine != null &&
                !(declared.type === 'type' && declared.enclosingType)) {
                return declared.file === context.file &&
                    declared.lexicalScopeStartLine <= context.line &&
                    context.line <= declared.lexicalScopeEndLine;
            }
            return true;
        });
        if (matched.length > 0) break;
    }
    const localEnums = matched.filter(definition => enumScopes.get(definition)?.scope);
    if (localEnums.length) {
        const width = definition => {
            const scope = enumScopes.get(definition).scope;
            return scope.endIndex - scope.startIndex;
        };
        const closest = Math.min(...localEnums.map(width));
        matched = localEnums.filter(definition => width(definition) === closest);
    }
    if (matched.length === 0) {
        const full = segments.join('::');
        // Platform type facts are usable only after ordinary name lookup.
        // A local namespace/type called std shadows the global root, and
        // conditional imports cannot establish a platform identity.
        if (options.externalTypes && !usings.some(fact => fact.ppGroups?.length)) {
            const shadowed = !global && segments.length > 1 &&
                _enclosingPrefixes(contextNamespace).filter(Boolean).some(prefix => {
                    const first = _join(prefix, segments[0]);
                    return _hasNamespace(index, first) || _typeCandidates(index, segments[0])
                        .some(definition => visibleFiles?.has(definition.file) && _scopeOf(index, definition) === prefix);
                });
            const external = !shadowed && scopes.map(scope => _join(scope, full))
                .find(name => name.startsWith('std::'));
            if (external) return finish({ kind: 'external', qualified: external });
        }
        const scope = scopes.find(candidate => _hasNamespace(index, _join(candidate, full)));
        if (scope !== undefined) {
            // `resolvedNamespace` (fix #393): the namespace the spelling
            // names from this scope (innermost first).
            return finish({ kind: 'namespace', namespace: full, resolvedNamespace: _join(scope, full) });
        }
        return finish({ kind: 'unknown', why: 'no-declaration' });
    }
    // Only declarations the translation unit can see are in scope. A
    // qualified spelling may still name a declaration behind an include
    // the resolver could not follow; that match is reported as not visible.
    const visible = matched.filter(definition =>
        definition.file === context.file || definition.file === origin ||
        visibleFiles?.has(definition.file));
    if (visible.length === 0 && !qualifier) {
        return finish({ kind: 'unknown', why: 'not-visible' });
    }
    const chosen = visible.length > 0 ? visible : matched;
    if (conditionalImportBinding(index, chosen, context)) {
        return finish({ kind: 'unknown', why: 'configuration-alternative' });
    }
    if (declarationsOnly) {
        return finish({ kind: values ? 'value' : 'type', declarations: chosen, visible: visible.length > 0 });
    }
    const classes = [];
    for (const definition of chosen) {
        if (definition.type !== 'type') {
            classes.push(definition);
            continue;
        }
        const target = resolveQualifier(index, {
            file: definition.file,
            line: definition.startLine,
            namespace: effectiveNamespace(index, definition),
            className: definition.enclosingType || null,
            origin,
        }, definition.aliasOf, visibleFiles, depth + 1);
        if (target.kind !== 'type') {
            return finish({ kind: 'unknown', why: `alias-${target.why || target.kind}` });
        }
        classes.push(...target.classes);
    }
    const unique = [...new Map(classes.map(definition =>
        [`${definition.file}\0${definition.startLine}\0${definition.name}`, definition])).values()]
        .sort((a, b) => codeUnitCompare(a.file, b.file) || a.startLine - b.startLine);
    return finish({ kind: 'type', classes: unique, visible: visible.length > 0 });
}

module.exports = {
    conversionSyntaxMemo,
    conversionResultMemo,
    conditionalImportBinding,
    macroPrefixAt: _macroPrefixAt,
    globalQualifiedReaches,
    resetCppScope,
    includeClosure,
    macroNamespacePrefixAt: _macroPrefixAt,
    effectiveNamespace,
    namespaceAt,
    resolveQualifier,
    stripTemplateArguments,
};
