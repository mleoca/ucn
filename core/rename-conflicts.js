'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { langTraits, getParser, safeParse } = require('../languages');
const { sameNode, visitNameNodes } = require('../languages/utils');
const { referenceScope } = require('../languages/lexical-scope');
const { csharpLocalBinding } = require('../languages/csharp-scope');
const { referenceRole, referenceBindingScope, referenceTypeParameterScope } = require('./type-references');
const { ownerRefOf, distinctOwnerDefinitions, relationToTargets, parentRefsOf } = require('./class-identity');
const { codeUnitCompare, isCallableMember } = require('./shared');

// A rename changes lookup in both directions. An edited occurrence can
// start referring to a local, and an untouched use can start referring to
// the newly named declaration. Use the actual edited token columns, even
// on a line merging several kinds of edits.
const CONFLICT = 'rename-target-conflict';
const CAPTURE = 'rename-target-capture';
const MEMBER_BODIES = new Set(['class_body', 'class_definition', 'declaration_list', 'field_declaration_list']);
const CALLABLES = new Set(['function_declaration', 'function_definition', 'function_item',
    'generator_function_declaration', 'local_function_statement']);
const TYPE_ONLY = new Set(['interface_declaration', 'type_alias_declaration']);
const DECLARATORS = new Set(['function_definition', 'declaration']);
const ITEM_SCOPES = new Set(['namespace_definition', 'mod_item']);
const PREPROCESSOR_BRANCHES = ['preproc_if', 'preproc_ifdef', 'preproc_elif', 'preproc_elifdef'];
const MACRO_INVOCATION = new Set(['macro_invocation']);
const CSHARP_MEMBERS = new Set(['method_declaration', 'constructor_declaration',
    'operator_declaration', 'accessor_declaration', 'property_declaration']);

function contains(scope, node) {
    return !!scope && scope.startIndex <= node.startIndex && scope.endIndex >= node.endIndex;
}

function ancestor(node, kinds) {
    for (let parent = node.parent; parent; parent = parent.parent) {
        if (kinds.has(parent.type)) return parent;
    }
    return null;
}

function importedAsAlias(node) {
    const parent = node.parent?.type === 'dotted_name' ? node.parent.parent : node.parent;
    return parent?.type === 'aliased_import' || parent?.type === 'use_as_clause' ||
        parent?.type === 'import_specifier' && parent.childForFieldName('alias');
}

/** The scope a declaration introduces a name into. In particular a
 * declaration's own body isn't the scope of its name. */
function binding(node, role, language, family, aliasColumn) {
    const imported = role.role === 'import' || ['import-local', 'import-alias'].includes(role.why);
    if (role.role === 'import' && !aliasColumn && importedAsAlias(node)) return null;
    if (!role.binding && !imported && role.role !== 'decl') return null;
    let declaration = node;
    if (role.why === 'function') {
        if (CALLABLES.has(node.parent.type)) declaration = node.parent;
        if (node.parent.type === 'function_declarator') {
            declaration = ancestor(node, DECLARATORS) || node;
        }
    }
    if (role.role === 'decl') declaration = node.parent;
    let scope = referenceBindingScope(declaration, language, role);
    // Block function declarations in two nested blocks have distinct
    // lexical names. A function's outermost body shares its parameters.
    const block = declaration.parent;
    if (family === 'js' && role.why === 'function' && block?.type === 'statement_block' &&
        !sameNode(block, scope?.childForFieldName('body'))) scope = block;
    // A namespace and a Rust inline module each own their item names.
    const container = ancestor(declaration, ITEM_SCOPES);
    if (container && contains(scope, container)) scope = container;
    if (!scope || MEMBER_BODIES.has(scope.type)) return null;
    return { node, scope, kind: imported ? 'import' : role.why || 'declaration', type: role.role === 'decl',
        typeOnly: family === 'js' && TYPE_ONLY.has(node.parent.type) };
}

function bareReference(node, role, family) {
    if (role.role !== 'value' && !(family === 'csharp' && role.why === 'method-call')) return false;
    const parent = node.parent;
    if (['scoped_identifier', 'qualified_identifier'].includes(parent?.type) &&
        sameNode(parent.childForFieldName('name'), node)) return false;
    return true;
}

function tokenFacts(node, syntax, change, aliasColumn = false) {
    const role = referenceRole(node, syntax.language);
    const declared = binding(node, role, syntax.language, syntax.family, aliasColumn);
    const exported = node.parent?.type === 'export_specifier'
        ? role.why === 'export-alias' || !node.parent.childForFieldName('alias')
        : declared && node.parent.parent?.type === 'export_statement' &&
            !node.parent.parent.children.some(child => child.type === 'default');
    // Inside a macro only an edit already resolved as a call establishes
    // a bare use. Ask about its lexical environment at the invocation.
    const invocation = change && role.role === 'macro' && node.parent.type === 'token_tree' &&
        !['.', '::'].includes(node.previousSibling?.type) &&
        ancestor(node, MACRO_INVOCATION)?.childForFieldName('macro');
    return { node, change, declared, exported, invocation,
        bare: !!invocation || !declared && bareReference(node, role, syntax.family),
        typeUse: role.role === 'type' && !role.qualifier,
        typeParameter: role.typeParam && referenceTypeParameterScope(node) };
}

function syntaxFor(index, file, name) {
    const language = index.files.get(file)?.language;
    if (!language) return null;
    let content;
    try { content = index._readFile(file); } catch { return null; }
    // A fresh name normally has no occurrences. Skip parsing in this case.
    if (!content.includes(name)) return null;
    const traits = langTraits(language);
    const embedded = traits?.embeddedSyntax;
    const regions = traits?.valueScopes?.(content, getParser(language));
    if (embedded) content = embedded.source(content, getParser(language));
    const tree = embedded ? require('./source-memo').parsedSource(embedded.language, content)
        : index._getParsedTree(file, content, language) || safeParse(getParser(language), content);
    if (!tree) return null;
    const branches = traits?.conditionalDefinitions === 'preprocessor' && content.includes('#')
        ? tree.rootNode.descendantsOfType(PREPROCESSOR_BRANCHES).flatMap(node => {
            const other = node.childForFieldName('alternative');
            return other ? [[node.startPosition.row, other.startPosition.row, node.endPosition.row]] : [];
        }) : [];
    return { tree, content, language: embedded?.language || language, family: traits?.nameReferenceFamily,
        regions, branches, memo: new Map() };
}

function scriptScope(syntax, node) {
    const { row, column } = node.startPosition;
    return syntax.regions?.find(region => region.module &&
        (row > region.startRow || row === region.startRow && column >= region.startCol) &&
        (row < region.endRow || row === region.endRow && column < region.endCol));
}

function visible(syntax, binding, node) {
    if (!shareContext(syntax, binding, node)) return false;
    // Block locals in these languages come into scope at the declaration.
    // referenceScope also handles a short declaration's own initializer.
    if (['go', 'rust', 'c'].includes(syntax.family) && binding.node.startIndex > node.startIndex &&
        binding.scope.parent && !['function', 'import', 'declaration'].includes(binding.kind)) return false;
    return true;
}

// Index by syntax scope once. Repeating a parameter in a large generated
// file must not compare every read to every other function's parameters.
function lexicalBindings(syntax, bindings) {
    const byScope = new Map();
    for (const binding of bindings) {
        const key = binding.scope.id;
        if (!byScope.has(key)) byScope.set(key, []);
        byScope.get(key).push(binding);
    }
    return node => {
        const found = [];
        for (let scope = node.parent; scope; scope = scope.parent) {
            const declarations = byScope.get(scope.id);
            if (!declarations) continue;
            for (const binding of declarations) {
                if (!binding.typeOnly && visible(syntax, binding, node)) found.push(binding);
            }
        }
        return found;
    };
}

function localLookup(syntax, name, node, candidates) {
    if (syntax.family === 'csharp') {
        const owner = ancestor(node, CSHARP_MEMBERS);
        return owner && csharpLocalBinding(owner, node, name) === 'local';
    }
    const verdict = referenceScope(node, syntax.language, syntax.memo, name);
    if (verdict?.local) return true;
    if (verdict === 'module' || verdict === 'none') return false;
    // The C++ grammar uses the shared C binding scopes and declaration
    // order. A block-scoped import may also be the only known binding.
    return candidates.some(candidate => candidate.scope.parent &&
        (syntax.family === 'c' || candidate.kind === 'import'));
}

// Two clauses of one #if chain cannot be compiled together. Distinct
// chains may overlap, even when their written conditions differ.
function oppositeBranches(syntax, a, b) {
    return syntax?.branches.some(([first, other, last]) =>
        first < Math.min(a, b) && Math.max(a, b) <= last && (a < other) !== (b < other));
}

function shareContext(syntax, binding, node) {
    if (syntax.regions && scriptScope(syntax, binding.node) !== scriptScope(syntax, node)) return false;
    return !syntax.branches.length || !oppositeBranches(syntax, binding.node.startPosition.row, node.startPosition.row);
}

/** Disjoint argument counts cannot redirect calls to another overload.
 * A default or variadic parameter can make two written counts overlap. */
function separateOverloads(traits, def, other) {
    if (!traits.hasArityOverloads || !Array.isArray(def.paramsStructured) ||
        !Array.isArray(other.paramsStructured)) return false;
    const outside = (a, b) => !a.some(param => param.rest) &&
        a.length < b.filter(p => !p.optional && p.default === undefined && !p.rest).length;
    return outside(def.paramsStructured, other.paramsStructured) ||
        outside(other.paramsStructured, def.paramsStructured);
}

// A macro can capture the *new* spelling even when the edited file never
// mentioned it. Check the prefix preceding each edit, including caller
// prefixes for an edited header. An unconditional #undef cuts off earlier
// definitions. A conditional one does not prove the name is free.
function macroCapture(index, file, changes, name, renameTo) {
    if (langTraits(index.files.get(file)?.language)?.macroInvocationSyntax !== 'call') return null;
    const definitions = index.symbols.get(renameTo)?.filter(d => d.type === 'macro' &&
        langTraits(index.files.get(d.file)?.language)?.macroInvocationSyntax === 'call');
    if (!definitions?.length) return null;
    const { includeClosure } = require('./cpp-scope');
    const { lexPP } = require('../languages/c-preprocessor');
    const files = new Map();
    const context = pathName => {
        if (files.has(pathName)) return files.get(pathName);
        const entry = index.files.get(pathName);
        const includes = [];
        for (const imp of entry?.importDetails || []) {
            const target = entry.moduleResolved?.[imp.module];
            if (imp.type === 'include' && typeof target === 'string') {
                includes.push({ file: path.resolve(index.root, target), line: imp.line });
            }
        }
        const root = syntaxFor(index, pathName, renameTo)?.tree.rootNode;
        const undefs = [];
        for (const node of root?.descendantsOfType('preproc_call') || []) {
            if (node.parent.type !== 'translation_unit' || node.hasError) continue;
            const tokens = lexPP(node.text);
            if (tokens.length === 3 && tokens[0].v === '#' && tokens[1].v === 'undef' &&
                tokens[2].v === renameTo) undefs.push(node.startPosition.row + 1);
        }
        const inactive = [];
        for (const branch of root?.descendantsOfType(['preproc_if', 'preproc_elif']) || []) {
            const condition = branch.childForFieldName('condition');
            if (branch.hasError || condition?.type !== 'number_literal' || condition.text !== '0') continue;
            const alternate = branch.childForFieldName('alternative');
            inactive.push([branch.startPosition.row, alternate?.startPosition.row ?? branch.endPosition.row]);
        }
        const result = { includes, undefs, inactive };
        files.set(pathName, result);
        return result;
    };
    const macros = definitions.filter(m => !m.ppConditional || !context(m.file).inactive.some(
        ([start, end]) => m.startLine - 1 > start && m.startLine - 1 < end));
    if (!macros.length) return null;
    const tree = macros.some(m => m.functionLike) && syntaxFor(index, file, name)?.tree;
    const invoked = edit => {
        if (!edit._edit?.columns?.length) return true;
        if (!tree) return true;
        return edit._edit.columns.some(column => {
            let token = tree.rootNode.descendantForPosition({ row: edit.line - 1, column });
            if (token?.text !== name) return true;
            while (token) {
                const next = token.nextSibling;
                if (!next) token = token.parent;
                else if (next.type === 'comment') token = next;
                else return next.text.startsWith('(');
            }
            return false;
        });
    };
    for (const change of changes) {
        const candidates = macros.some(m => m.functionLike) && !invoked(change)
            ? macros.filter(m => !m.functionLike) : macros;
        if (!candidates.length) continue;
        const queue = [{ file, line: change.line }];
        const seen = new Set();
        for (const site of queue) {
            const key = site.file + '\0' + site.line;
            if (seen.has(key)) continue;
            seen.add(key);
            const { includes, undefs } = context(site.file);
            const start = undefs.findLast(line => line < site.line) || 0;
            const before = line => line > start && line < site.line;
            const captured = candidates.some(m => m.file === site.file && before(m.startLine)) ||
                includes.some(i => before(i.line) && candidates.some(m => includeClosure(index, i.file).has(m.file)));
            if (captured) return { reason: CAPTURE, location: change.file + ':' + change.line,
                message: 'may expand as a preprocessor macro' };
            if (start) continue;
            for (const parent of index.exportGraph?.get(site.file) || []) {
                for (const edge of context(parent).includes) {
                    if (edge.file === site.file) queue.push({ file: parent, line: edge.line });
                }
            }
        }
    }
    return null;
}

function fileConflict(index, file, changes, def, name, renameTo) {
    const macro = macroCapture(index, file, changes, name, renameTo);
    if (macro) return macro;
    const syntax = syntaxFor(index, file, renameTo);
    if (!syntax) return null;
    const { tree, content } = syntax;
    const existing = [];
    visitNameNodes(tree, content, renameTo, node => {
        if (node.text === renameTo && node.isNamed) existing.push(tokenFacts(node, syntax));
    });
    if (!existing.length) return null;
    const edited = [];
    for (const change of changes) {
        const edit = change._edit;
        if (!edit || edit.oldName !== name || edit.newName !== renameTo) continue;
        for (const column of edit.columns) {
            const node = tree.rootNode.descendantForPosition({ row: change.line - 1, column });
            if (node?.text === name) edited.push(tokenFacts(node, syntax, change,
                edit.aliasColumns?.includes(column)));
        }
    }
    if (!edited.length) return null;
    const incoming = edited.flatMap(site => site.declared ? [site.declared] : []);
    const bindings = existing.flatMap(site => site.declared ? [site.declared] : []);
    const at = (reason, node, message) => ({ reason, message,
        location: index.files.get(file).relativePath + ':' + (node.startPosition.row + 1) });

    for (const old of existing) {
        if (old.exported && edited.some(site => site.exported && shareContext(syntax, old, site.node))) {
            return at(CONFLICT, old.node, 'is already exported');
        }
        if (old.typeParameter && edited.some(site => site.typeUse && contains(old.typeParameter, site.node))) {
            return at(CAPTURE, old.node, 'would resolve to a type parameter');
        }
    }

    const distinct = new Set();
    for (const old of bindings) {
        if (incoming.some(next => sameNode(old.scope, next.scope) &&
            (old.typeOnly === next.typeOnly || old.type && next.type) &&
            shareContext(syntax, old, next.node))) {
            if (old.kind === 'function' && syntax.family === 'c') {
                const candidates = (index.symbols.get(renameTo) || []).filter(d => d.file === file &&
                    (d.nameLine || d.startLine) === old.node.startPosition.row + 1);
                if (candidates.length && candidates.every(other =>
                    separateOverloads(langTraits(syntax.language), def, other))) {
                    distinct.add(old);
                    continue;
                }
            }
            return at(CONFLICT, old.node, 'already has a binding in the same scope');
        }
    }

    const introducedAt = lexicalBindings(syntax, incoming);
    const localAt = lexicalBindings(syntax, bindings);
    for (const site of incoming.length ? [...edited, ...existing] : edited) {
        if (!site.bare) continue;
        const node = site.node;
        const next = introducedAt(node)[0];
        if (!site.change && !next) continue;
        const local = localAt(node);
        if (node.parent.type === 'call_expression' && distinct.has(local[0])) continue;
        const bound = localLookup(syntax, renameTo, site.invocation || node, local);
        const inside = local.find(b => !next || contains(next.scope, b.scope));
        if (site.change && bound && (inside || !next || !next.scope.parent)) {
            return at(CAPTURE, inside?.node || node, 'would resolve to a local binding');
        }
        if (!site.change && (!bound || !inside && next.scope.parent)) {
            return at(CAPTURE, node, 'could capture an existing use');
        }
    }
    return null;
}

// A JavaScript member is indexed under its written spelling. Quoted,
// escaped and stable computed keys can all occupy an identifier's slot.
// Only inspect a computed declaration after its owner could conflict.
const jsAlternateMembers = new WeakMap();
function jsMemberCandidates(index, exact, owner) {
    // The owner memo belongs to one built index, including its import and
    // inheritance graphs. A rebuild, incremental edit or load replaces it.
    const generation = !index.isProvenanceFactIndex && index._classIdentity;
    let groups = generation && jsAlternateMembers.get(generation);
    const order = (a, b) => codeUnitCompare(a.file, b.file) || a.startLine - b.startLine;
    if (!groups) {
        const all = [], derived = [], roots = new Map();
        for (const [name, defs] of index.symbols) {
            if (name[0] !== '[' && name[0] !== '"' && name[0] !== "'" && !name.includes('\\')) continue;
            for (const def of defs) {
                if (!def.className || langTraits(index.files.get(def.file)?.language)?.nameReferenceFamily !== 'js') continue;
                all.push(def);
                const ref = ownerRefOf(index, def);
                if (!ref?.key || parentRefsOf(index, ref).length) derived.push(def);
                else {
                    if (!roots.has(ref.key)) roots.set(ref.key, []);
                    roots.get(ref.key).push(def);
                }
            }
        }
        groups = { all: all.sort(order), derived: derived.sort(order), roots };
        if (generation) jsAlternateMembers.set(generation, groups);
    }
    // Two distinct roots cannot be ancestors of each other. Keep all
    // candidates when the destination itself has a parent or is ambiguous.
    if (!groups.all.length) return exact;
    if (!owner.key || parentRefsOf(index, owner).length) return exact.concat(groups.all);
    const own = groups.roots.get(owner.key);
    return exact.concat(own ? groups.derived.concat(own).sort(order) : groups.derived);
}

function jsMemberSyntax(index) {
    const trees = new Map();
    const nodes = new Map();
    return member => {
        if (nodes.has(member)) return nodes.get(member);
        const { file, sourceSpan } = member;
        if (!sourceSpan) return null;
        if (!trees.has(file)) trees.set(file, syntaxFor(index, file, '')?.tree);
        const tree = trees.get(file);
        const { startLine, endLine, startColumn, endColumn } = sourceSpan;
        if (![startLine, startColumn, endLine, endColumn].every(Number.isInteger)) return null;
        const node = tree?.rootNode.descendantForPosition(
            { row: startLine - 1, column: startColumn }, { row: endLine - 1, column: endColumn });
        nodes.set(member, node);
        return node;
    };
}

function jsWrittenKey(member) {
    const { decodeJsSpelling, jsStaticKey } = require('../languages/static-js');
    const key = member?.childForFieldName('name') || member?.childForFieldName('property');
    if (!key) return null;
    if (key.type === 'computed_property_name') return jsStaticKey(key.namedChildren.find(n => n.type !== 'comment'));
    if (key.type === 'string') return jsStaticKey(key);
    return decodeJsSpelling(key.text, false);
}

function declarationConflict(index, def, renameTo) {
    const traits = langTraits(index.files.get(def.file)?.language);
    const owner = ownerRefOf(index, def);
    if (!owner && traits?.packageScope !== 'directory' && !(traits?.textualIncludes && def.namespace)) return null;
    const privateName = traits?.privateMemberName?.(renameTo);
    const jsMember = owner && !privateName && traits?.nameReferenceFamily === 'js' && jsMemberSyntax(index);
    const isStatic = member => {
        const node = jsMember && jsMember(member);
        if (node?.parent?.type === 'class_body') return node.children.some(token => token.type === 'static');
        return member.type === 'static' || member.modifiers?.includes('static') === true;
    };
    if (jsMember && (renameTo === 'constructor' || renameTo === 'prototype')) {
        // A static method named constructor is ordinary in JavaScript,
        // but the TypeScript compiler reads it as a constructor (TS1089).
        const declaration = jsMember(def);
        if (declaration?.parent?.type === 'class_body' && (renameTo === 'constructor'
            ? !isStatic(def) || def.type === 'field' || traits.callExpressionSyntax === 'typescript' : isStatic(def))) {
            return { reason: CONFLICT, location: index.files.get(def.file).relativePath + ':' + def.startLine,
                message: 'is reserved in this class declaration' };
        }
    }
    const exact = index.symbols.get(renameTo) || [];
    const candidates = jsMember ? jsMemberCandidates(index, exact, owner) : exact;
    let syntax;
    for (const other of candidates) {
        const entry = index.files.get(other.file);
        if (!entry || langTraits(entry.language)?.nameReferenceFamily !== traits?.nameReferenceFamily) continue;
        const location = entry.relativePath + ':' + (other.nameLine || other.startLine);
        if (def.file === other.file && traits?.conditionalDefinitions === 'preprocessor') {
            if (syntax === undefined) syntax = syntaxFor(index, def.file, renameTo);
            if (oppositeBranches(syntax, def.startLine - 1, other.startLine - 1)) continue;
        }
        const otherOwner = ownerRefOf(index, other);
        if (owner?.key && otherOwner?.key) {
            const sameOwner = owner.key === otherOwner.key && !distinctOwnerDefinitions(index, def, other);
            if (!sameOwner && (privateName || relationToTargets(index, owner, [other]) !== 'ancestor' &&
                relationToTargets(index, otherOwner, [def]) !== 'ancestor')) continue;
            if (jsMember && other.name !== renameTo && jsWrittenKey(jsMember(other)) !== renameTo) continue;
            if (traits.separateStaticStorage && !privateName && isStatic(def) !== isStatic(other)) continue;
            if (traits.fieldsAndMethodsSeparate && isCallableMember(def) !== isCallableMember(other)) continue;
            if (separateOverloads(traits, def, other)) continue;
            if (sameOwner) return { reason: CONFLICT, location, message: 'is already a member of ' + owner.name };
            return { reason: CAPTURE, location, message: 'could change dispatch through ' + otherOwner.name };
        }
        if (owner || otherOwner) continue;
        if (traits?.packageScope === 'directory' &&
            entry.packageName === index.files.get(def.file)?.packageName &&
            path.dirname(other.file) === path.dirname(def.file)) {
            return { reason: CONFLICT, location, message: 'is already declared in this package' };
        }
        if (traits?.textualIncludes && def.namespace && def.namespace === other.namespace &&
            def.file === other.file && !separateOverloads(traits, def, other)) {
            return { reason: CONFLICT, location, message: 'is already declared in ' + def.namespace };
        }
    }
    return null;
}

// A file move can collide with an ignored file, a directory or a dangling
// symlink. lstat checks the directory entry without following its target.
function destinationOccupied(index, { from, to }) {
    const target = path.resolve(index.root, to);
    if (index.files.has(target)) return true;
    try {
        const found = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!found) return false;
        // On a case-insensitive volume a spelling change can address the
        // source itself. A separate hard link still occupies the destination.
        const source = fs.lstatSync(path.resolve(index.root, from));
        if (source.dev !== found.dev || source.ino !== found.ino) return true;
        return fs.readdirSync(path.dirname(target)).includes(path.basename(target));
    } catch {
        // The parent directory may no longer be readable.
        return true;
    }
}

/**
 * A partial rename leaves the program inconsistent. Preserve all planned
 * sites, their kinds and the account, but withhold every replacement until
 * the destination can be chosen without a conflict.
 */
function guardRenameDestination(index, { def, name, renameTo, changes, fileRenames }) {
    // A private field's written key includes its sigil. The edit records
    // that exact destination even when the requested spelling omits it.
    const declaration = changes.find(change => change.isDefinition && change._edit?.oldName === name);
    if (declaration?._edit.newName) renameTo = declaration._edit.newName;
    const occupied = fileRenames.find(rename => destinationOccupied(index, rename));
    let conflict = occupied ? { reason: CONFLICT, location: occupied.to, message: 'needs a free destination path' }
        : declarationConflict(index, def, renameTo);
    if (!conflict) {
        const byFile = new Map();
        for (const change of changes) {
            if (!change.newExpression) continue;
            const file = path.resolve(index.root, change.file);
            if (!byFile.has(file)) byFile.set(file, []);
            byFile.get(file).push(change);
        }
        for (const file of [...byFile.keys()].sort(codeUnitCompare)) {
            conflict = fileConflict(index, file, byFile.get(file), def, name, renameTo);
            if (conflict) break;
        }
    }
    if (!conflict) return;
    withholdRenameEdits(changes, fileRenames, conflict.reason,
        'Choose another name. "' + renameTo + '" ' + conflict.message + ' at ' + conflict.location + '.');
}

function withholdRenameEdits(changes, fileRenames, reason, suggestion) {
    fileRenames.length = 0;
    for (const change of changes) {
        if (!change.newExpression && change.needsReview) continue;
        change.needsReview = true;
        change.reviewReason = reason;
        change.suggestion = suggestion;
        delete change.newExpression;
        delete change._edit;
    }
}

module.exports = { guardRenameDestination, withholdRenameEdits };
