'use strict';

const { sameNode } = require('../languages/utils');
const { langTraits } = require('../languages');
const { universe } = require('./source-universe');
const field = (node, key) => node?.childForFieldName(key);
const nameOf = node => field(node, 'name')?.text;
// Rust resolves identifiers after removing raw prefixes and NFC normalization.
const canonical = name => (name?.startsWith('r#') ? name.slice(2) : name)?.normalize('NFC');
const only = nodes => nodes?.length === 1 ? nodes[0] : null;
const ungroup = node => node?.type === 'parenthesized_expression' && node.childCount === 3 ? node.child(1) : node;

const ordinary = new Set(['method-ambiguous', 'provenance-incomplete', 'possible-dispatch',
    'call-interface-unverified', 'call-requirements-unverified', 'argument-compatibility-unverified',
    'result-use-unverified']);
const integers = new Set(['u8', 'u16', 'u32', 'u64', 'u128', 'usize', 'i8', 'i16', 'i32', 'i64', 'i128', 'isize']);
const booleanOps = new Set(['&&', '||', '==', '!=', '<', '>', '<=', '>=']);

// A new private method can be an error under a parent module's lint
// settings. Include groups and conditional attributes. A spelling in a
// doc comment, or another independent attribute, is not a lint setting.
const methodLints = ['dead_code', 'unused', 'warnings', 'non_snake_case', 'nonstandard_style', 'bad_style'];
function deniesMethod(attr) {
    const names = attr.descendantsOfType('identifier').map(n => canonical(n.text));
    return ['deny', 'forbid', 'cfg_attr'].includes(names[0]) &&
        (names.includes('deny') || names.includes('forbid')) && names.some(n => methodLints.includes(n));
}

// A crate or parent module can disable both matches! and From in child
// files. Bound the prelude and lint checks to one scan per operation.
// The substring prefilter skips parsing files without a relevant attribute.
function projectScope(index) {
    const { opaque, textOnly } = universe(index);
    if (opaque.length || textOnly.some(item => item.relativePath.toLowerCase().endsWith('.rs'))) return false;
    let remaining = 4 * 1024 * 1024, files = 512, additions = true;
    for (const [file, entry] of index.files) {
        if (langTraits(entry.language)?.callExpressionSyntax !== 'rust') continue;
        if (--files < 0 || entry.size > remaining) return false;
        try {
            const text = index._readFile(file);
            if (text == null || (remaining -= text.length) < 0) return false;
            const lint = additions && (text.includes('deny') || text.includes('forbid')) &&
                methodLints.some(name => text.includes(name));
            if (!text.includes('no_implicit_prelude') && !lint) continue;
            const root = index._getParsedTree(file, text, entry.language)?.rootNode;
            if (!root || root.hasError || root.descendantsOfType('identifier').some(n =>
                canonical(n.text) === 'no_implicit_prelude')) return false;
            if (lint && root.descendantsOfType('attribute').some(deniesMethod)) additions = false;
        } catch { return false; }
    }
    return { additions };
}

function hasPrelude(index, addition = false) {
    const cache = index._opMemo?.('rustImplicitPrelude');
    let scope = cache?.get('project');
    if (scope === undefined) {
        scope = projectScope(index);
        cache?.set('project', scope);
    }
    return scope && (!addition || scope.additions);
}

// Neither a use alias nor a wildcard supplies evidence about prelude names.
// For conversions also rule out imports of competing traits with a method
// named from. A crate-local module import brings no such trait into scope.
function plainScope(index, root, targets) {
    const names = new Set(targets
        ? [...targets, 'From', 'matches', 'Fn', 'FnMut', 'FnOnce', 'bool', 'debug_assert']
        : ['matches', 'bool']);
    for (const name of names) {
        if (!targets && name === 'matches') continue;
        if (index.symbols.has(name) || index.symbols.has('r#' + name)) return false;
    }
    const standard = ['std', 'core', 'alloc'];
    for (const item of root.namedChildren) {
        if (targets && standard.includes(canonical(nameOf(item)))) return false;
        if (names.has(canonical(nameOf(item))) || ['inner_attribute_item', 'extern_crate_declaration',
            'macro_definition', 'macro_invocation', 'expression_statement'].includes(item.type)) return false;
        if (targets && item.type === 'trait_item' &&
            field(item, 'body')?.namedChildren.some(n => canonical(nameOf(n)) === 'from')) return false;
        if (item.type !== 'use_declaration') continue;
        if (item.descendantsOfType(['use_wildcard', 'use_as_clause']).length ||
            item.descendantsOfType('identifier').some(n => names.has(canonical(n.text)))) return false;
        if (!targets) continue;
        const path = field(item, 'argument');
        if (standard.some(prefix => path.text.startsWith(prefix + '::'))) continue;
        const defs = index.symbols.get(nameOf(path));
        if (field(path, 'path')?.type !== 'crate' || standard.includes(canonical(nameOf(path))) ||
            !defs?.some(d => d.type === 'module') ||
            defs.some(d => d.type === 'trait')) return false;
    }
    return true;
}

// An unchanged predicate call can itself have a known result. Only accept
// one explicit where-bound on a parameter with no other binding of its name.
function predicate(caller, fn) {
    if (fn?.type !== 'identifier') return false;
    const parameter = only(field(caller, 'parameters').namedChildren.filter(p => field(p, 'pattern')?.text === fn.text));
    const type = field(parameter, 'type');
    if (type?.type !== 'type_identifier') return false;
    const clause = caller.namedChildren.find(n => n.type === 'where_clause');
    const bound = only(clause?.namedChildren.filter(p => field(p, 'left')?.text === type.text));
    const callable = only(field(bound, 'bounds')?.namedChildren);
    if (callable?.type !== 'function_type' || !['Fn', 'FnMut', 'FnOnce'].includes(field(callable, 'trait')?.text) ||
        field(callable, 'return_type')?.text !== 'bool') return false;
    return field(caller, 'body').descendantsOfType(['identifier', 'shorthand_field_identifier']).every(n =>
        canonical(n.text) !== canonical(fn.text) || sameNode(n, field(n.parent, 'function')));
}

function boolean(value, caller) {
    if (value?.type === 'boolean_literal') return true;
    if (value?.type === 'binary_expression') return booleanOps.has(field(value, 'operator')?.text);
    if (value?.type === 'macro_invocation') return field(value, 'macro')?.text === 'matches';
    return value?.type === 'call_expression' && predicate(caller, field(value, 'function'));
}

// The cast could also have accepted an arbitrary integer or a pointer.
// Neither that cast nor a method named "from" proves From<T> exists.
function conversion(before, after, caller, targets) {
    const cast = ungroup(before);
    const type = field(cast, 'type');
    const args = field(after, 'arguments');
    if (cast.type !== 'type_cast_expression' || type?.type !== 'primitive_type' || !integers.has(type.text) ||
        field(after, 'function')?.text !== type.text + '::from' || args?.childCount !== 3) return false;
    const prior = ungroup(field(cast, 'value'));
    const next = args.child(1);
    if (prior?.type !== next.type || prior.text !== next.text || !boolean(next, caller)) return false;
    targets.add(type.text);
    return true;
}

// Traverse only ordinary runtime expression contexts. From::from is not
// const, even for an integer and a bool. No type-level expressions, const
// blocks, nested items, macros or changes to a signature can pass here.
const contexts = new Set(['source_file', 'impl_item', 'declaration_list', 'function_item', 'block',
    'expression_statement', 'let_declaration', 'tuple_expression', 'call_expression', 'arguments',
    'binary_expression', 'compound_assignment_expr', 'while_expression']);

function settledRustEdit(index, definition, before, after, issues) {
    if (nameOf(after) === definition.name && issues.some(i => i.reach === 'binding-facts-unread') &&
        issues.every(i => (ordinary.has(i.reason) || i.reason === 'uncertain-receiver') &&
            ['unwritten-line', 'binding-facts-unread'].includes(i.reach) &&
            i.span?.start >= after.startIndex && i.span.end <= after.endIndex) &&
        require('./rust-guard-edit').emptyGuard(before, after) && hasPrelude(index) &&
        require('./rust-method-attributes').projectAllowsEdit(index, 'body')) return true;
    if (nameOf(after) !== definition.name || !issues.some(i => i.name === 'from') || !issues.every(i =>
        (ordinary.has(i.reason) || (i.name === 'from' && i.reason === 'single-owner')) &&
        ['unwritten-line', 'lines-replaced'].includes(i.reach) && i.span?.start >= after.startIndex &&
        i.span.end <= after.endIndex)) return false;
    const prior = before.tree.rootNode, root = after.tree.rootNode;
    if (prior.hasError || root.hasError || Math.max(prior.endIndex, root.endIndex) > 128 * 1024) return false;
    const targets = new Set();
    let budget = 2048, proved = false;
    function compare(a, b, caller, depth = 0) {
        if (--budget < 0 || depth > 32) return false;
        if (a.type !== b.type) {
            if (!caller || b.type !== 'call_expression' || !conversion(a, b, caller, targets)) return false;
            if (sameNode(caller, after)) proved = true;
            return true;
        }
        if (a.endIndex - a.startIndex === b.endIndex - b.startIndex && a.text === b.text) return true;
        if (!contexts.has(b.type) || b.childCount !== a.childCount || b.childCount > budget) return false;
        if (b.type === 'function_item') {
            const body = field(b, 'body');
            if (caller || b.namedChildren.some(n => n.type === 'function_modifiers') ||
                body.descendantsOfType(['use_declaration', 'function_item', 'type_item', 'macro_definition',
                    'impl_item', 'trait_item', 'mod_item', 'struct_item', 'enum_item']).length ||
                body.descendantsOfType('macro_invocation').some(n =>
                    !['matches', 'debug_assert'].includes(field(n, 'macro')?.text))) return false;
            caller = b;
        }
        const old = a.children;
        return b.children.every((node, i) => compare(old[i], node, caller, depth + 1));
    }
    return compare(prior, root) && proved && plainScope(index, root, targets) && hasPrelude(index);
}

// The parser also reports the tuple variant inside matches! as an
// unlocated call. Require both exact source spans, the complete token
// tree and a matching local tuple variant before settling either one.
function settledRustAddition(index, definition, issues) {
    if (issues.length !== 2 || !issues.every(i => i.reach === 'call-not-located')) return false;
    const macro = issues.find(i => i.name === 'matches' &&
        ['macro-scope-unknown', 'call-arguments-unread'].includes(i.reason));
    if (!macro || !definition.sourceSpan || index.symbols.has('r#matches')) return false;
    // Private macro_rules! in another lexical scope cannot shadow the
    // standard macro without a macro export, a macro_use or a path import.
    if (index.symbols.get('matches')?.some(d => d.type === 'macro' &&
        (!d.macroScope || d.macroScope.macroUse || d.modifiers?.includes('macro_export') ||
            d.file === definition.file))) return false;
    const { file } = definition;
    const source = index._readFile(file);
    if (!source || source.length > 128 * 1024) return false;
    const root = index._getParsedTree(file, source, index.files.get(file).language)?.rootNode;
    if (!root || root.hasError || !plainScope(index, root)) return false;
    const { start, end } = definition.sourceSpan;
    const caller = root.namedDescendantForIndex(start, end - 1);
    const impl = caller.parent?.parent;
    const owner = field(impl, 'type');
    if (caller.type !== 'function_item' || caller.startIndex !== start || caller.endIndex !== end ||
        nameOf(caller) !== definition.name || caller.childCount !== 6 ||
        field(caller, 'parameters')?.text !== '(&self)' || field(caller, 'return_type')?.text !== 'bool' ||
        impl?.type !== 'impl_item' || impl.parent?.type !== 'source_file' || impl.childCount !== 3 ||
        owner?.type !== 'type_identifier') return false;
    const expression = only(field(caller, 'body')?.namedChildren);
    if (expression?.type !== 'macro_invocation' || field(expression, 'macro')?.text !== 'matches' ||
        expression.startIndex !== macro.span?.start || expression.endIndex !== macro.span.end) return false;
    const tokens = expression.lastNamedChild;
    const [, star, self, comma, path, separator, variant, fields] = tokens.children;
    if (tokens.childCount !== 9 || tokens.firstChild.text !== '(' || star.text !== '*' || self.type !== 'self' ||
        comma.text !== ',' || ![owner.text, 'Self'].includes(path.text) || separator.text !== '::' ||
        variant.type !== 'identifier' || fields.type !== 'token_tree' || fields.text !== '(..)') return false;
    if (!issues.some(i => i.name === variant.text && i.reason === 'call-arguments-unread' &&
        i.span?.start === path.startIndex && i.span.end === fields.endIndex)) return false;
    const type = only(root.namedChildren.filter(n => n.type === 'enum_item' && nameOf(n) === owner.text));
    if (!type || field(type, 'type_parameters')) return false;
    for (let attr = type.previousNamedSibling; attr; attr = attr.previousNamedSibling) {
        if (['line_comment', 'block_comment'].includes(attr.type)) continue;
        if (attr.type !== 'attribute_item') break;
        if (attr.firstNamedChild?.firstNamedChild?.text !== 'derive') return false;
    }
    const variants = field(type, 'body').namedChildren;
    if (!variants.every(n => n.type === 'enum_variant')) return false;
    const selected = only(variants.filter(n => nameOf(n) === variant.text));
    return field(selected, 'body')?.type === 'ordered_field_declaration_list' && hasPrelude(index, true);
}

// Inherent methods of the same type share one namespace even across
// separate impl blocks. Trait impls and distinct generic instantiations
// do not. Stay in one module and skip attributes that may select bodies.
function implementations(root) {
    const groups = new Map();
    function attributed(node) {
        let prior = node.previousNamedSibling;
        while (['line_comment', 'block_comment'].includes(prior?.type)) prior = prior.previousNamedSibling;
        return prior?.type === 'attribute_item';
    }
    for (const impl of root.namedChildren) {
        if (impl.type !== 'impl_item' || impl.childCount !== 3 || attributed(impl)) continue;
        const type = field(impl, 'type');
        if (type?.type !== 'type_identifier') continue;
        const items = field(impl, 'body').namedChildren;
        if (items.some(n => n.type === 'inner_attribute_item')) continue;
        for (const method of items) {
            if (method.type !== 'function_item' || !field(method, 'body') || attributed(method)) continue;
            const key = canonical(type.text) + '\0' + canonical(nameOf(method));
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(method);
        }
    }
    return groups;
}

function duplicateImplementations({ index, file, before }) {
    const language = index.files.get(file).language;
    const root = index._getParsedTree(file, index._readFile(file), language)?.rootNode;
    if (!root || root.hasError) return [];
    const repeats = [...implementations(root)].filter(([, group]) => group.length > 1);
    if (!repeats.length) return [];
    const prior = before && require('./change-kinds').parseRevision(before, language);
    const existing = prior ? implementations(prior) : new Map();
    return repeats.filter(([key, group]) => {
        const old = existing.get(key);
        return old?.length !== group.length || group.some((method, i) => method.text !== old[i].text);
    }).sort((a, b) => a[1][0].startIndex - b[1][0].startIndex).map(([, group]) => group.map(method => {
        const name = field(method, 'name');
        return { name: name.text, startLine: method.startPosition.row + 1,
            line: name.startPosition.row + 1, column: name.startPosition.column };
    }));
}

function preservedGuard(index, nodes, issues) {
    const [before, after] = nodes;
    if (!issues.every(i => (ordinary.has(i.reason) || i.reason === 'uncertain-receiver') &&
        ['unwritten-line', 'lines-replaced'].includes(i.reach) && i.span?.start >= after.startIndex &&
        i.span.end <= after.endIndex)) return false;
    return require('./rust-guard-edit').sameGuards(before, after) && hasPrelude(index) &&
        require('./rust-method-attributes').projectAllowsEdit(index);
}

module.exports = { settledRustEdit, settledRustAddition, duplicateImplementations, preservedGuard };
