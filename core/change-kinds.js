/**
 * core/change-kinds.js - What did a change do to a callable's contract?
 *
 * A caller relies on three things, and a diff can touch each of them
 * without touching the others:
 *
 *   header      every token of the declaration outside its body: name,
 *               parameters, return annotation, modifiers, decorators and
 *               attributes, template head. Compared token by token, so a
 *               reformatted header is the same header.
 *   kind        what the BODY makes of the callable where the language lets
 *               it (trait `callableKindFromBody`): a Python `def` becomes a
 *               generator when its own body yields.
 *   return      where the language takes the return contract from the body
 *               (trait `inferredReturnForms`: no annotation, a placeholder
 *               type, an opaque type, a body instantiated per caller), the
 *               expressions that produce the result and every statement
 *               connected to them through a variable name.
 *   members     where a member's type is whatever the class's methods
 *               assign to it (trait `memberTypesFromAssignments`), the
 *               assignments the body makes to members of its receiver.
 *
 * A change that leaves all three alone is INERT: no caller can observe it
 * through the contract, however many callers there are. Anything else is a
 * CONTRACT change, named by what moved.
 *
 * Everything here is read from the syntax tree. A declaration the tree
 * cannot place answers `unknown`, which callers treat as a contract change:
 * a failed projection is never a clean one.
 */

'use strict';

const { getParser, safeParse, langTraits } = require('../languages');
const { CALLABLE_NODES, COMMENT_NODES } = require('./ast-analysis');
const { bodyEffects, changedBodyEffects, restrictedGaps, changedGaps } = require('./body-effects');
const { fieldInitializers, changedFieldInitializers } = require('./field-initialization');
const { localFlow, changedLocalFlow } = require('./local-flow');
const { stableArrowResult } = require('./arrow-results');
const { closureTypes, fixedArity, checkClosureCalls } = require('./local-closure');

// Statements that end the callable with a value.
const RESULT_NODES = new Set(['return_statement', 'return_expression']);
const YIELD_NODES = new Set(['yield', 'yield_expression', 'yield_statement']);

// Statements that end a path of the callable without a value.
const EXIT_NODES = new Map([
    ['throw_statement', 'throw'], ['raise_statement', 'throw'],
    ['break_statement', 'break'], ['continue_statement', 'continue'],
]);
const ASSERT_NODES = new Set(['assert_statement']);
// Statements a condition decides: with one that names nothing (`while
// True`, `for (;;)`, `if False`) the checker knows which way it goes.
const CONDITION_NODES = new Set(['while_statement', 'do_statement', 'for_statement', 'if_statement', 'elif_clause']);
const LOOP_NODES = new Set(['while_statement', 'do_statement', 'for_statement']);
const SWITCH_NODES = new Set(['switch_statement']);
const CASE_NODES = new Set(['switch_case', 'switch_default']);
// A context manager can swallow what its block raises: whether the code
// after the block is reached is a property of the manager.
const MANAGER_NODES = new Set(['with_statement', 'with_clause']);
const CALL_NODES = new Set(['call_expression', 'call']);
// Invocation syntax across the parsers; member references are not calls.
const OUTGOING_CALL_NODES = new Set(['call_expression', 'call', 'method_invocation',
    'invocation_expression', 'object_creation_expression', 'new_expression']);
const AWAIT_NODES = new Set(['await_expression', 'await']);

// Nodes that hold declarations rather than being one: a callable's
// declaration never grows past them.
const CONTAINER_NODES = new Set([
    'program', 'module', 'source_file', 'translation_unit', 'compilation_unit',
    'class_body', 'interface_body', 'enum_body', 'declaration_list', 'field_declaration_list',
    'block', 'statement_block', 'compound_statement', 'object', 'object_type',
    'class_declaration', 'class_definition', 'class_specifier', 'struct_specifier',
    'impl_item', 'trait_item', 'namespace_definition', 'namespace_declaration',
    'arguments', 'argument_list', 'array', 'list', 'tuple', 'dictionary',
]);

// Written before the declaration, not inside it.
const LEADING_NODES = new Set([
    'decorator', 'attribute_item', 'annotation', 'marker_annotation', 'attribute_list',
]);

// A line comment or a doc comment between an attribute and its target
// does not detach it. Stop at the first other declaration or statement.
function leadingNodes(declaration) {
    const leading = [];
    for (let node = declaration.previousNamedSibling; node; node = node.previousNamedSibling) {
        if (COMMENT_NODES.has(node.type)) continue;
        if (!LEADING_NODES.has(node.type)) break;
        leading.push(node);
    }
    return leading.reverse();
}

// Nodes that bind a name, and the field that holds what they bind. Only the
// languages whose return contract is read expression by expression need a
// row; the others compare the whole body.
const BINDING_FIELDS = Object.freeze({
    // Python
    assignment: ['left'],
    augmented_assignment: ['left'],
    for_statement: ['left'],
    for_in_clause: ['left'],
    as_pattern: ['alias'],
    named_expression: ['name'],
    function_definition: ['name'],
    class_definition: ['name'],
    // JavaScript / TypeScript
    variable_declarator: ['name'],
    assignment_expression: ['left'],
    augmented_assignment_expression: ['left'],
    update_expression: ['argument'],
    for_in_statement: ['left'],
    function_declaration: ['name'],
    generator_function_declaration: ['name'],
    class_declaration: ['name'],
    catch_clause: ['parameter'],
});
// Statements that bind every name they list.
const BINDING_LISTS = new Set([
    'global_statement', 'nonlocal_statement', 'delete_statement',
    'import_statement', 'import_from_statement', 'except_clause',
]);
// A binding form with no row above still binds: its type says so.
const BINDING_SHAPE = /assignment|declarator|pattern|binding/;
const BINDING_SHAPE_FIELDS = ['left', 'name', 'pattern', 'declarator', 'alias', 'argument'];

function sameNode(a, b) {
    return !!a && !!b && a.id === b.id;
}

/** Leaf tokens of a subtree, comments left out, `skip` not entered. */
function tokensOf(node, skip, out = []) {
    if (!node || COMMENT_NODES.has(node.type) || (skip && sameNode(node, skip))) return out;
    if (node.childCount === 0) {
        out.push([node.type, node.text]);
        return out;
    }
    for (const child of node.children) tokensOf(child, skip, out);
    return out;
}

// A local declaration can disappear without changing its name or any
// of its uses. Compare the guarded region without evaluating the build
// configuration. Include its position among statements so moving an
// intact declaration across a use or into a different block also counts.
function compilationGuards(body, style) {
    if (!body || (style !== 'attribute' && style !== 'preprocessor')) return null;
    const attributes = style === 'attribute';
    const nodes = body.descendantsOfType(attributes
        ? ['attribute_item', 'inner_attribute_item'] : ['preproc_if', 'preproc_ifdef']);
    if (!nodes.length) return null;
    const ordinals = new Map();
    const guards = [];
    let coveredUntil = -1;
    for (const node of nodes) {
        if (node.startIndex < coveredUntil) continue;
        let name = node.firstChild.text;
        if (attributes) {
            const attr = node.namedChildren.find(child => child.type === 'attribute');
            const id = attr?.namedChildren.find(child => !COMMENT_NODES.has(child.type));
            if (id?.type !== 'identifier' || !['cfg', 'r#cfg', 'cfg_attr', 'r#cfg_attr'].includes(id.text)) continue;
            name = id.text;
        }
        const path = [];
        for (let child = node; child && !sameNode(child, body); child = child.parent) {
            if (!ordinals.has(child.id)) {
                let i = 0;
                for (const sibling of child.parent.namedChildren) {
                    if (!COMMENT_NODES.has(sibling.type)) ordinals.set(sibling.id, i++);
                }
            }
            path.push(child.type, ordinals.get(child.id));
        }
        // Preprocessor branches include their bodies. Rust outer
        // attributes and the item they govern are adjacent siblings.
        const tokens = tokensOf(node);
        let end = node;
        if (node.type === 'attribute_item') {
            for (let target = node.nextNamedSibling; target; target = target.nextNamedSibling) {
                if (COMMENT_NODES.has(target.type)) continue;
                tokensOf(target, null, tokens);
                end = target;
                if (target.type !== 'attribute_item') break;
            }
        }
        coveredUntil = end.endIndex;
        const { row, column } = node.startPosition;
        guards.push({ key: JSON.stringify([path, tokens]), name, line: row + 1, column });
    }
    return guards.length ? { guards, block: attributes ? body : null } : null;
}

// A position change alone can be harmless. In an attribute-based block,
// a leading discard of a primitive literal neither binds a name nor uses
// one. Compare every remaining statement in order. Later inserts can
// steal an attribute or follow a diverging statement, and macro expansion
// can observe the exact source position even in an unchanged statement.
function withoutLiteralDiscards(block) {
    if (block.type !== 'block' || block.hasError ||
        block.descendantsOfType(['inner_attribute_item', 'inner_doc_comment_marker', 'macro_invocation']).length) return null;
    const remaining = [];
    for (const child of block.namedChildren) {
        if (!remaining.length && child.type === 'let_declaration' && child.childCount === 5 &&
            child.childForFieldName('pattern')?.type === '_') {
            const value = child.childForFieldName('value');
            if (value?.type === 'boolean_literal' || (value?.type === 'integer_literal' &&
                Number(value.text.replaceAll('_', '')) <= 0x7fffffff)) continue;
        }
        remaining.push([child.type, child.text]);
    }
    return JSON.stringify(remaining);
}

function changedCompilationGuards(prior, next) {
    const before = prior?.guards || [], after = next?.guards || [];
    const oldKeys = new Set(before.map(g => g.key));
    const newKeys = new Set(after.map(g => g.key));
    const changed = after.filter(g => !oldKeys.has(g.key));
    const sites = changed.length ? changed : before.filter(g => !newKeys.has(g.key));
    if (sites.length && prior?.block && next?.block && before.length === after.length) {
        const key = withoutLiteralDiscards(prior.block);
        if (key !== null && key === withoutLiteralDiscards(next.block)) return [];
    }
    return sites.map(({ name, line, column }) => ({
        name, line, column, reason: 'conditional-compilation-changed',
        ...(!changed.length && { revision: 'base' }),
    }));
}

// Only for explaining a changed header. Separate decorators, annotations
// and attributes from the signature they modify. Preserve token positions
// so a reviewer lands on the changed argument, even in a long parameter list.
function headerParts(leading, declaration, body) {
    const plain = [];
    const metadata = [];
    const visit = (node, group, argument) => {
        if (COMMENT_NODES.has(node.type) || sameNode(node, body)) return;
        if (!group && (LEADING_NODES.has(node.type) ||
            node.type === 'attribute_declaration' || node.type === 'attribute_specifier')) {
            const kind = node.type === 'decorator' ? 'decorator' :
                ['annotation', 'marker_annotation'].includes(node.type) ? 'annotation' : 'attribute';
            group = { kind, position: plain.length, tokens: [] };
            metadata.push(group);
        }
        if (group && node.type === 'keyword_argument') argument = node.childForFieldName('name')?.text;
        if (!node.childCount) {
            if (group) group.tokens.push({ node, argument });
            else plain.push([node.type, node.text]);
            return;
        }
        for (const child of node.children) visit(child, group, argument);
    };
    for (const prefix of leading) visit(prefix);
    visit(declaration);
    return { plain: JSON.stringify(plain), metadata };
}

function metadataChange(before, after) {
    const a = before.headerParts(), b = after.headerParts();
    if (a.plain !== b.plain) return null;
    // Ignore intact decorators shifted by an insertion or deletion. For a
    // reorder alone, use the first group that changed position.
    const key = group => JSON.stringify([group.position, group.kind, group.tokens.map(({ node }) => [node.type, node.text])]);
    const oldKeys = a.metadata.map(key), newKeys = b.metadata.map(key);
    const changed = (groups, keys, other) => {
        const missing = removedFrom(keys, other);
        return missing.length ? groups[keys.lastIndexOf(missing[0])] : null;
    };
    const oldGroup = changed(a.metadata, oldKeys, newKeys);
    let newGroup = changed(b.metadata, newKeys, oldKeys);
    if (!oldGroup && !newGroup) {
        const moved = newKeys.findIndex((value, i) => value !== oldKeys[i]);
        if (moved < 0) return null;
        newGroup = b.metadata[moved];
    }
    const left = oldGroup?.tokens || [], right = newGroup?.tokens || [];
    const matches = (x, y) => x.node.type === y.node.type && x.node.text === y.node.text;
    let start = 0;
    while (start < left.length && start < right.length && matches(left[start], right[start])) start++;
    let oldEnd = left.length, newEnd = right.length;
    while (oldEnd > start && newEnd > start && matches(left[oldEnd - 1], right[newEnd - 1])) {
        oldEnd--;
        newEnd--;
    }
    const removed = start === newEnd;
    if (removed && start === oldEnd) return null;
    const group = removed ? oldGroup : newGroup;
    const end = removed ? oldEnd : newEnd;
    while (start + 1 < end && group.tokens[start].node.type === ',') start++;
    const { node, argument } = group.tokens[start];
    let { row, column } = node.startPosition;
    // A changed physical line may be inside one multiline literal token.
    if (!removed && left[start]?.node.type === node.type && node.endPosition.row > row) {
        const prior = left[start].node.text.split('\n'), next = node.text.split('\n');
        let offset = 0;
        while (offset + 1 < next.length && prior[offset] === next[offset]) offset++;
        row += offset;
        if (offset) column = 0;
    }
    return {
        kind: group.kind, line: row + 1, column,
        ...(removed && { revision: 'base' }),
        ...(argument && { argument }),
    };
}

// A baseline invocation is reused only when the whole callable still has
// the same written context, apart from direct primitive call arguments.
// This is a preservation premise, not a proof that an arbitrary new call
// is available (access, generics, receiver modes and result use included).
const DIRECT_LITERAL_NODES = new Set(['number', 'integer', 'float', 'number_literal',
    'integer_literal', 'int_literal', 'decimal_integer_literal', 'float_literal', 'real_literal',
    'string', 'string_literal', 'true', 'false', 'boolean_literal']);
function invocationTokens(node, out = []) {
    if (!node || COMMENT_NODES.has(node.type)) return out;
    const parent = node.parent;
    const list = parent?.type === 'argument' && parent.childCount === 1 ? parent.parent : parent;
    if (DIRECT_LITERAL_NODES.has(node.type) && list &&
        ['arguments', 'argument_list'].includes(list.type)) {
        const kind = ['true', 'false', 'boolean_literal'].includes(node.type) ? 'boolean'
            : ['string', 'string_literal'].includes(node.type) && ['"', "'"].includes(node.text[0]) ? 'string'
                : /^\d+$/.test(node.text) && Number(node.text) <= 127 ? 'smallInteger' : null;
        if (kind) { out.push(['argument-literal', kind]); return out; }
    }
    if (node.childCount === 0) { out.push([node.type, node.text]); return out; }
    for (const child of node.children) invocationTokens(child, out);
    return out;
}

function identifiersOf(node, out = new Set()) {
    if (!node) return out;
    if (node.childCount === 0) {
        if (node.type.includes('identifier')) out.add(node.text);
        return out;
    }
    for (const child of node.children) identifiersOf(child, out);
    return out;
}

function within(node, range) {
    const startRow = node.startPosition.row + 1;
    const endRow = node.endPosition.row + 1;
    if (startRow < range.startLine || endRow > range.endLine) return false;
    if (range.startColumn != null && startRow === range.startLine &&
        node.startPosition.column < range.startColumn) return false;
    if (range.endColumn != null && endRow === range.endLine &&
        node.endPosition.column > range.endColumn) return false;
    return true;
}

/** The rows, and where the parser recorded them the columns, of a symbol. */
function rangeOf(symbol) {
    const span = symbol.sourceSpan;
    // A span is trusted only when it has all four coordinates: a decorated
    // definition's span and its symbol's lines can disagree on where the
    // declaration starts, and the wider of the two is the declaration.
    const exact = span && [span.startLine, span.endLine, span.startColumn, span.endColumn]
        .every(Number.isInteger);
    return {
        startLine: exact ? Math.min(symbol.startLine, span.startLine) : symbol.startLine,
        endLine: exact ? Math.max(symbol.endLine || symbol.startLine, span.endLine)
            : symbol.endLine || symbol.startLine,
        ...(exact && span.startLine <= symbol.startLine && { startColumn: span.startColumn }),
        ...(exact && span.endLine >= (symbol.endLine || symbol.startLine) && { endColumn: span.endColumn }),
    };
}

/** The callable node a symbol's range holds: the outermost one in it. */
function callableNodeOf(root, range) {
    let found = null;
    const visit = node => {
        const startRow = node.startPosition.row + 1;
        const endRow = node.endPosition.row + 1;
        if (endRow < range.startLine || startRow > range.endLine) return;
        if (CALLABLE_NODES.has(node.type) && within(node, range)) {
            if (!found || (node.endIndex - node.startIndex) > (found.endIndex - found.startIndex)) found = node;
            return; // nested callables are inside this one
        }
        for (const child of node.namedChildren) visit(child);
    };
    visit(root);
    return found;
}

/**
 * The whole declaration a callable node belongs to: the node, grown through
 * every wrapper that is part of the same declaration (a decorated or
 * exported definition, a template head, the field or variable a function
 * value is assigned to) and never into what merely contains it.
 */
function declarationOf(node, range) {
    let declaration = node;
    while (declaration.parent && !CONTAINER_NODES.has(declaration.parent.type) &&
        within(declaration.parent, range)) declaration = declaration.parent;
    return declaration;
}

/** Own nodes of a body: nested callables are seen and not entered. */
function walkOwn(node, visit, path = []) {
    for (const child of node.namedChildren) {
        if (visit(child, path) === false) continue;
        if (CALLABLE_NODES.has(child.type)) continue;
        path.push(child.type);
        walkOwn(child, visit, path);
        path.pop();
    }
}

function bindingTargets(node) {
    const fields = BINDING_FIELDS[node.type] ||
        (BINDING_SHAPE.test(node.type) ? BINDING_SHAPE_FIELDS : null);
    if (!fields) return BINDING_LISTS.has(node.type) ? [node] : [];
    return fields.map(field => node.childForFieldName(field)).filter(Boolean);
}

// Statement-level nodes: the units a body is made of. A compound statement
// is the unit of its own header (a condition, a loop target, an `except`
// pattern); the statements it holds are units of their own.
const STATEMENT_SHAPE = /(?:_statement|_declaration|_definition|_clause|^switch_case|^switch_default)$/;
const VARIABLE_LEAVES = new Set([
    'identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern',
]);

/** A member or keyword name: spelled like a variable, naming none. */
function namesNoVariable(node) {
    const parent = node.parent;
    if (!parent) return false;
    const member = parent.childForFieldName('attribute') || parent.childForFieldName('property') ||
        (parent.type === 'keyword_argument' ? parent.childForFieldName('name') : null);
    return !!member && member.id === node.id;
}

// A member access, and the field that holds the member's name.
const MEMBER_NODES = new Map([['member_expression', 'property'], ['attribute', 'attribute']]);

/** `this.a.b` as ['this', 'a', 'b'], or null when it is not a plain chain. */
function chainOf(node) {
    if (node.type === 'this' || VARIABLE_LEAVES.has(node.type)) return [node.text];
    const field = MEMBER_NODES.get(node.type);
    if (!field) return null;
    const object = node.childForFieldName('object');
    const member = node.childForFieldName(field);
    if (!object || !member || member.childCount > 0) return null;
    const head = chainOf(object);
    return head ? [...head, member.text] : null;
}

/** Do two references name the same thing, or one a part of the other? */
function overlaps(a, b) {
    return a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
}

/**
 * A unit's own tokens and what it refers to: everything in the node except
 * the statements it holds.
 *
 * A reference is a variable name, with one refinement. A member of the
 * receiver (`this.count`, `self.count`) is its own reference: a type
 * checker narrows and assigns `this.count` apart from `this.total`, and
 * the receiver is no union a test of one member could narrow as a whole.
 * Members of anything else stay under the variable (a test of `shape.kind`
 * narrows `shape`, and with it `shape.radius`). A call on the receiver
 * refers to the receiver itself: what it asserts about `this` is in its
 * declaration.
 *
 * @param {object} [options] - { receiverMembers: the callable is a class
 *   member whose receiver is an instance of the class, selfName: the
 *   receiver parameter's name where the receiver is one, omit: a node
 *   whose references are not collected (the callee of a call shown to do
 *   nothing but return) }
 */
function unitOf(node, options = {}) {
    const { receiverMembers = false, selfName = null, omit = null } = options;
    const tokens = [];
    const names = new Set();
    let yields = false;
    let callableValue = false;
    const isReceiver = text => receiverMembers && (text === 'this' || (selfName !== null && text === selfName));
    const visit = (candidate, top, quiet) => {
        if (COMMENT_NODES.has(candidate.type)) return;
        if (!top && candidate.isNamed && STATEMENT_SHAPE.test(candidate.type)) return;
        if (YIELD_NODES.has(candidate.type)) yields = true;
        if (CALLABLE_NODES.has(candidate.type)) callableValue = true;
        if (!quiet && omit && sameNode(candidate, omit)) quiet = true;
        if (!quiet && MEMBER_NODES.has(candidate.type)) {
            const chain = chainOf(candidate);
            if (chain && isReceiver(chain[0])) {
                const parent = candidate.parent;
                const called = !!parent && CALL_NODES.has(parent.type) &&
                    sameNode(parent.childForFieldName('function'), candidate);
                const reach = called ? chain.slice(0, -1) : chain;
                names.add(reach.slice(0, 2).join('.'));
                quiet = true;
            }
        }
        if (candidate.childCount === 0) {
            tokens.push([candidate.type, candidate.text]);
            if (!quiet && (candidate.type === 'this' ||
                (VARIABLE_LEAVES.has(candidate.type) && !namesNoVariable(candidate)))) names.add(candidate.text);
            return;
        }
        for (const child of candidate.children) visit(child, false, quiet);
    };
    visit(node, true, false);
    return { tokens, names, yields, callableValue };
}

/** The callee of a statement that is nothing but a call, or null. */
function bareCallee(statement) {
    if (statement.type !== 'expression_statement' || statement.namedChildCount !== 1) return null;
    let expression = statement.namedChildren[0];
    if (AWAIT_NODES.has(expression.type)) expression = expression.namedChildren[0];
    if (!expression || !CALL_NODES.has(expression.type)) return null;
    return expression.childForFieldName('function');
}

/**
 * Can a statement that only calls `callee` be shown to return to the next
 * statement? A type checker ends the path at a call it is TOLD never
 * returns (a declared `never` / `NoReturn`), so the question is what the
 * callee is declared as:
 *   - a name the callable binds itself (a parameter, a local): unknown;
 *   - a function or an own method of the project whose every declaration
 *     says nothing of the kind (`facts.context.returning`);
 *   - a builtin of the language that returns (traits `ambientCallables`
 *     minus `ambientNeverCallables`; members of
 *     `ambientReturningNamespaces`), unless the file gives the name
 *     another meaning;
 *   - anything else (a member of a value, an import from outside the
 *     project): unknown, which is no.
 */
function provablyReturns(callee, facts) {
    const { traits, context, locals, ownerClass, selfName } = facts;
    const shadowed = name => locals.has(name) || !!(context && context.fileNames && context.fileNames.has(name));
    if (callee.type === 'identifier') {
        const name = callee.text;
        if (locals.has(name)) return false;
        if (context && context.returning && context.returning(name, null)) return true;
        return !!traits.ambientCallables && traits.ambientCallables.has(name) && !shadowed(name) &&
            !(traits.ambientNeverCallables && traits.ambientNeverCallables.has(name));
    }
    const object = callee.childForFieldName('object');
    const member = callee.childForFieldName('property') || callee.childForFieldName('attribute');
    if (!object || !member) return false;
    if (object.type === 'this' || (selfName && object.type === 'identifier' && object.text === selfName)) {
        return !!(ownerClass && context && context.returning && context.returning(member.text, ownerClass));
    }
    let root = object;
    while (root.childForFieldName('object')) root = root.childForFieldName('object');
    return root.type === 'identifier' && !!traits.ambientReturningNamespaces &&
        traits.ambientReturningNamespaces.has(root.text) && !shadowed(root.text);
}

/**
 * Is a statement that only calls `callee` one the checker ends the path at:
 * a function the file declares or imports by name from a project module,
 * or the own class's method, whose every declaration is written to return
 * a never type (`facts.context.never`)? A name the callable binds itself,
 * and anything else, is not shown to be.
 */
function provablyNever(callee, facts) {
    const { context, locals, ownerClass, selfName } = facts;
    if (!context || !context.never) return false;
    if (callee.type === 'identifier') return !locals.has(callee.text) && context.never(callee.text, null);
    const object = callee.childForFieldName('object');
    const member = callee.childForFieldName('property') || callee.childForFieldName('attribute');
    if (!object || !member) return false;
    return (object.type === 'this' || (!!selfName && object.type === 'identifier' && object.text === selfName)) &&
        !!ownerClass && context.never(member.text, ownerClass);
}

/**
 * Is this declaration written to return a never type, and nothing else?
 * Yes when its return annotation is one never type and that spelling can
 * only mean it: a keyword of the language, or a name the declaring file
 * imports from the module that defines it (`imported(name)`). No for
 * everything that leaves it open: a decorator, a function held by a typed
 * variable or field, a name the file could have given another meaning.
 *
 * @param {string[]} neverTypes - trait `neverReturnTypes`
 * @param {function(string): boolean} imported - the name is the never type
 *   of the language's own module in the declaring file
 */
function declaresNever(root, symbol, neverTypes, imported) {
    if (!root || !symbol) return false;
    const range = rangeOf(symbol);
    const node = callableNodeOf(root, range);
    if (!node || node.hasError) return false;
    for (let up = node; up && !CONTAINER_NODES.has(up.type); up = up.parent) {
        if (up.type === 'decorated_definition' || up.namedChildren.some(child => child.type === 'decorator')) return false;
        if (leadingNodes(up).length) return false;
        if (!sameNode(up, node) && up.childForFieldName('type')) return false;
    }
    const written = node.childForFieldName('return_type');
    if (!written) return false;
    const words = tokensOf(written).filter(([, text]) => /\w|!/.test(text));
    if (words.length !== 1 || !(neverTypes || []).includes(words[0][1])) return false;
    return !/identifier/.test(words[0][0]) || imported(words[0][1]);
}

/**
 * Does this declaration say nothing that could make a call of it end the
 * caller's path? Yes for a function or method with a body and either no
 * return annotation or one made of keywords only (`void`, `None`) that is
 * not a never type. No (unknown) for everything a checker could read a
 * never type from: an annotation that names a type (it may be an alias of
 * one), a decorator (it can replace the callable), a function held by a
 * typed variable or field (it has that type), a declaration with no body
 * (an overload signature).
 *
 * @param {string[]} neverTypes - trait `neverReturnTypes`
 * @param {boolean} [aliases] - a written type name can stand for a never
 *   type (trait `pathEnds.neverAliases`; where it cannot, only a never type
 *   itself says so)
 */
function declaresPlainReturn(root, symbol, neverTypes, aliases = true) {
    if (!root || !symbol) return false;
    const range = rangeOf(symbol);
    const node = callableNodeOf(root, range);
    if (!node || node.hasError || !node.childForFieldName('body')) return false;
    // Everything the callable is written inside, up to the block or body
    // that holds its declaration (a symbol's range can be the function
    // value alone, without the variable it is assigned to).
    for (let up = node; up && !CONTAINER_NODES.has(up.type); up = up.parent) {
        if (up.type === 'decorated_definition' || up.namedChildren.some(child => child.type === 'decorator')) return false;
        if (leadingNodes(up).length) return false;
        if (!sameNode(up, node) && up.childForFieldName('type')) return false;
    }
    const written = node.childForFieldName('return_type');
    if (!written) return true;
    return !tokensOf(written).some(([type, text]) =>
        (aliases && /identifier|string/.test(type)) || (neverTypes || []).includes(text));
}

/**
 * The return derivation of a body: what the type of its result can depend
 * on, read conservatively from syntax.
 *
 * The result expressions come first, each with the control nesting it sits
 * under (wrapping a `return` in an `if` lets the callable fall off its
 * end). Then every statement connected to them through a variable name, in
 * any position and transitively: a binding of a returned name, a call that
 * mutates the object it names (`xs.push("text")` before `return xs`), a
 * condition that narrows it (`typeof x === 'number'` before `return x`), a
 * closure that assigns it, and whatever those statements name in turn;
 * and every statement that sits under a condition of the slice. A type
 * checker follows fewer of these; which ones is its business, and every
 * one it does follow is here.
 *
 * Last, the statements that END a path, whatever they name: the result is
 * the union of the ends that can be reached, so removing the `throw` at
 * the end of a function gives it one more (falling off the end). These are
 * `throw` / `raise`, `break` / `continue`, an assertion, a context
 * manager, a condition that names nothing (`while True`, `if False`), and
 * a statement that only calls something not shown to return
 * (`provablyReturns`). Each is kept by kind and nesting, in source order
 * with the slice: what is thrown, or what a call is passed, changes no
 * type.
 *
 * Where a checker decides conditions from the names in them (trait
 * `namedConditionsDecidable`: an interpreter version or platform test,
 * `TYPE_CHECKING`, a constant its configuration defines), a condition is
 * not opaque: the branch it rules out contributes nothing. There, every
 * statement that holds a statement of the derivation is part of it, and so
 * is every loop condition.
 *
 * A statement that shares no name with the slice and ends no path cannot
 * reach the result.
 *
 * Returned: the units of the derivation in source order (`kept`), the
 * slice among them (`slice`), and the result units with the expression
 * each returns (`results`: { unit, expression }, expression null for a
 * `return` with no value). `serializedDerivation` is what two revisions
 * compare.
 *
 * @param {object} [facts] - what `provablyReturns` asks; without it every
 *   bare call is one that may not return
 */
function derivationUnits(body, facts = null) {
    const units = [];
    const decidable = !!(facts && facts.traits && facts.traits.namedConditionsDecidable);
    const receiver = { receiverMembers: !!(facts && facts.receiverMembers), selfName: facts ? facts.selfName : null };
    // An expression body is the result.
    if (!body.namedChildren.some(child => STATEMENT_SHAPE.test(child.type)) &&
        !['block', 'statement_block', 'compound_statement'].includes(body.type)) {
        units.push({ at: body.startIndex, result: true, path: [], node: body, ...unitOf(body, receiver) });
    }
    const collect = (container, path, nested, holder) => {
        for (const child of container.namedChildren) {
            if (COMMENT_NODES.has(child.type)) continue;
            const inner = nested || CALLABLE_NODES.has(child.type);
            if (STATEMENT_SHAPE.test(child.type)) {
                // A statement that only calls something shown to return:
                // the call itself narrows nothing and ends nothing.
                const callee = nested ? null : bareCallee(child);
                const plainCall = !!(callee && facts && provablyReturns(callee, facts));
                const unit = {
                    at: child.startIndex,
                    type: child.type,
                    node: child,
                    path,
                    // The compound statement this one sits under.
                    holder,
                    ...unitOf(child, { ...receiver, omit: plainCall ? callee : null }),
                };
                // A `return` inside a closure is the closure's result, and
                // what ends the closure's path ends only that.
                unit.result = !nested && (RESULT_NODES.has(child.type) || unit.yields);
                if (!nested && !unit.result) {
                    if (EXIT_NODES.has(child.type)) unit.exit = [EXIT_NODES.get(child.type)];
                    else if (ASSERT_NODES.has(child.type) || MANAGER_NODES.has(child.type)) unit.exit = [child.type, unit.tokens];
                    else if (CONDITION_NODES.has(child.type) && (unit.names.size === 0 ||
                        (decidable && LOOP_NODES.has(child.type) && child.childForFieldName('condition')))) {
                        unit.exit = ['static', unit.tokens];
                    }
                    else if (callee && !plainCall) unit.exit = ['call', callee.text];
                }
                units.push(unit);
                collect(child, [...path, child.type], inner, unit);
            } else {
                collect(child, path, inner, holder);
            }
        }
    };
    collect(body, [], false, null);
    const slice = new Set(units.filter(unit => unit.result));
    const names = new Set();
    for (const unit of slice) for (const name of unit.names) names.add(name);
    const shares = unit => {
        for (const mine of unit.names) for (const name of names) if (overlaps(mine, name)) return true;
        return false;
    };
    // Data dependence: a shared variable name. Control dependence: a
    // statement under a condition that is in the slice decides what that
    // condition lets through (`if x is None: fail()` narrows `x` after it
    // only while `fail()` never returns).
    const held = unit => { for (let up = unit.holder; up; up = up.holder) if (slice.has(up)) return true; return false; };
    for (let grew = slice.size > 0; grew;) {
        grew = false;
        for (const unit of units) {
            if (slice.has(unit)) continue;
            if (!held(unit) && !shares(unit)) continue;
            slice.add(unit);
            for (const name of unit.names) names.add(name);
            grew = true;
        }
    }
    const kept = new Set(units.filter(unit => slice.has(unit) || unit.exit));
    // A `switch` that covers every value of its subject leaves no way past
    // it, and a label narrows the subject inside its case: the subject and
    // the labels of a switch that holds part of the derivation are part of
    // it. Leaving the switch (`break`) is not such a part.
    const switches = new Set();
    for (const unit of kept) {
        if (!slice.has(unit) && unit.exit && (unit.exit[0] === 'break' || unit.exit[0] === 'continue')) continue;
        for (let up = unit.holder; up; up = up.holder) if (SWITCH_NODES.has(up.type)) switches.add(up);
    }
    for (const unit of units) {
        if (switches.has(unit) || (CASE_NODES.has(unit.type) && switches.has(unit.holder))) kept.add(unit);
    }
    // Where a checker can decide a condition from the names in it, every
    // statement that holds one of these decides whether it counts.
    if (decidable) {
        for (const unit of [...kept]) {
            for (let up = unit.holder; up && !kept.has(up); up = up.holder) kept.add(up);
        }
    }
    const ordered = [...kept].sort((a, b) => a.at - b.at);
    const results = ordered.filter(unit => unit.result).map(unit => ({
        unit,
        expression: RESULT_NODES.has(unit.node.type)
            ? unit.node.namedChildren.find(child => !COMMENT_NODES.has(child.type)) || null
            : unit.node,
    }));
    return { kept: ordered, slice, results };
}

/**
 * The derivation as a string. `maskResults`: the result units stand by
 * their place alone, so two derivations that differ only in what the
 * results say compare equal.
 */
function serializedDerivation({ kept, slice }, maskResults) {
    return JSON.stringify(kept.map(unit => {
        if (slice.has(unit)) return [unit.path, maskResults && unit.result ? 'result' : unit.tokens];
        return unit.exit ? ['exit', unit.path, ...unit.exit] : ['guard', unit.path, unit.tokens];
    }));
}

// Only parentheses and a single assertion or satisfies check can lead
// from a callable to a written return type. An enclosing annotation
// cannot replace a check on the way out.
function wrappedResultBinding(node, rules) {
    const outer = expression => {
        while (expression.parent?.type === 'parenthesized_expression') expression = expression.parent;
        return expression;
    };
    const children = expression => expression.namedChildren.filter(child => !COMMENT_NODES.has(child.type));
    let value = outer(node);
    // A one-member object checked against a one-property object type
    // gives the member a direct contextual signature too (fix #637).
    let key;
    if (value.parent?.type === 'pair' || node.type === 'method_definition') {
        const member = node.type === 'method_definition' ? node : value.parent;
        const object = member.parent;
        if (object?.type !== 'object' || children(object).length !== 1) return null;
        if (member.type === 'pair' && !sameNode(member.childForFieldName('value'), value)) return null;
        key = member.childForFieldName(member.type === 'pair' ? 'key' : 'name');
        if (key?.type !== 'property_identifier' || key.text.includes('\\')) return null;
        value = outer(object);
    }
    const assertion = value.parent;
    const satisfies = assertion?.type === 'satisfies_expression';
    if (key && !satisfies) return null;
    let target = null;
    if (satisfies || assertion?.type === 'as_expression' || assertion?.type === 'type_assertion') {
        const parts = children(assertion);
        const angle = assertion.type === 'type_assertion';
        if (parts.length !== 2 || !sameNode(parts[angle ? 1 : 0], value)) return null;
        const types = angle ? children(parts[0]) : [parts[1]];
        if (types.length !== 1) return null;
        target = types[0];
        value = outer(assertion);
        if (key) {
            if (target.type !== 'object_type') return null;
            const fields = children(target);
            const field = fields[0];
            if (fields.length !== 1 || field.type !== 'property_signature' ||
                field.childForFieldName('name')?.text !== key.text) return null;
            target = field.childForFieldName('type')?.firstNamedChild;
            if (!target) return null;
        }
    }
    const holder = value.parent;
    if (!holder || !rules.holders.includes(holder.type) || holder.hasError ||
        !sameNode(holder.childForFieldName('value'), value)) return null;
    const annotation = holder.childForFieldName('type');
    if (target && annotation) return null;
    if (satisfies) {
        if (node.childForFieldName('type_parameters')) return null;
        const name = holder.childForFieldName('name');
        let statement = holder.parent;
        if (holder.type === 'public_field_definition') {
            if (key || name?.type !== 'property_identifier' || name.text.includes('\\')) return null;
            statement = statement?.parent;
            if (statement?.type !== 'class_declaration' || statement.childForFieldName('type_parameters')) return null;
        } else if (holder.type !== 'variable_declarator' || name?.type !== 'identifier') return null;
        if (statement?.parent?.type === 'export_statement') statement = statement.parent;
        if (statement?.parent?.type !== 'program') return null;
    }
    return { holder, written: target || annotation?.namedChild(0), satisfies };
}

// For a new wrapped proof, recover the same signature in each revision.
// A file-level lookup alone can miss a nearer type parameter of that name.
function wrappedSignature(holder, written, rules) {
    if (rules.functionTypes.includes(written.type)) return written;
    if (!rules.typeNames.includes(written.type)) return null;
    let root = holder.parent;
    while (root && root.type !== 'program') {
        if (!['lexical_declaration', 'variable_declaration', 'export_statement', 'class_body',
            'class_declaration', 'abstract_class_declaration'].includes(root.type) ||
            root.childForFieldName('type_parameters')) return null;
        root = root.parent;
    }
    for (const statement of root?.namedChildren || []) {
        const alias = statement.type === 'export_statement' ? statement.childForFieldName('declaration') : statement;
        if (alias?.type !== 'type_alias_declaration' || alias.childForFieldName('name')?.text !== written.text) continue;
        const type = alias.childForFieldName('value');
        return !alias.childForFieldName('type_parameters') && rules.functionTypes.includes(type?.type) ? type : null;
    }
    return null;
}

/**
 * What the binding that holds a callable says it returns, and whether the
 * body's results are values of that by their syntax (trait
 * `bindingCallInterface`: `const h: Handler = (c) => {..}`).
 *
 * The binding's written type is what callers see. The callable's own
 * result type is still read from its body, and the checker holds it to the
 * binding's type at the binding (a line a body edit does not write). So a
 * changed derivation is settled only by proof: every result of the body is
 * a value of the type the binding's one call signature writes as a keyword
 * (`resultFits`), and nothing else in the derivation moved (`masked`: the
 * derivation with the results standing by their place, equal in both
 * revisions).
 *
 * @param {Function} [readType] - (typeNode) => keyword text or null: a
 *   written type that is a name, read where the project declares it
 * @returns {{type, masked, fits, wrapper?: string}|null} null when the callable is not held
 *   by such a binding, is async or a generator, or its type is unread
 */
function boundReturnOf(node, derivation, traits, readType) {
    const rules = traits.bindingCallInterface;
    if (!rules || !rules.keywordTypes || typeof rules.resultFits !== 'function') return null;
    if (!rules.callables.includes(node.type) &&
        !(node.type === 'method_definition' && node.parent?.type === 'object')) return null;
    const holder = node.parent;
    const direct = holder && rules.holders.includes(holder.type) && sameNode(holder.childForFieldName('value'), node);
    const wrapped = direct ? null : wrappedResultBinding(node, rules);
    if (!direct && !wrapped) return null;
    // An async callable returns a promise of its results, a generator
    // what it yields: the results are not the value.
    const body = node.childForFieldName('body');
    if (node.type.includes('generator') ||
        tokensOf(node, body).some(([type, text]) => type === 'async' || text === '*')) return null;
    const written = wrapped ? wrapped.written :
        holder.namedChildren.find(child => child.type === rules.annotation)?.namedChild(0);
    if (!written) return null;
    // Inside a named function expression its own name has the inferred
    // signature, even if the holder promises a wider result (fix #596).
    // A parameter default or nested closure can use it too. Escaped
    // identifiers can spell the same name with different source text.
    const self = node.childForFieldName('name');
    if (self) {
        const name = self.text;
        if (name.includes('\\') || node.descendantsOfType([...VARIABLE_LEAVES]).some(ref =>
            !sameNode(ref, self) && (ref.text === name || ref.text.includes('\\')))) return null;
    }
    let type = null;
    if (rules.functionTypes.includes(written.type)) {
        const returned = written.childForFieldName('return_type');
        type = returned && rules.keywordTypes.includes(returned.type) ? returned.text : null;
    } else if (typeof readType === 'function') {
        // A type that cannot be read settles nothing.
        try { type = readType(written); } catch (_) { type = null; }
    }
    if (!type) return null;
    // A body with no result returns nothing a type other than the ones
    // that accept every result (`resultFits` of no value) is met by.
    const results = derivation.results;
    let wrapper;
    if (wrapped) {
        // A single literal may change. Keep the whole initializer outside
        // it, including guards and statements outside the result slice.
        const literal = results.length === 1 && results[0].expression;
        if (!DIRECT_LITERAL_NODES.has(literal?.type) || !['number', 'string', 'boolean'].includes(type)) return null;
        // Unlike a cast, satisfies keeps the inferred return visible. A
        // number or string literal widens under its matching keyword,
        // but true can stay true even under () => boolean (fix #637).
        if (wrapped.satisfies) {
            if (type === 'boolean') return null;
            // Tree-sitter also accepts legacy leading zeros and escapes
            // TypeScript rejects, even in otherwise valid expressions.
            if (literal.type === 'string' && literal.text.includes('\\')) return null;
            if (literal.type === 'number') {
                const text = literal.text;
                if (text[0] === '0' && text.length > 1 && '0123456789_'.includes(text[1])) return null;
            }
        }
        const signature = wrappedSignature(wrapped.holder, written, rules);
        const returned = signature?.childForFieldName('return_type');
        if (!rules.keywordTypes.includes(returned?.type) || returned.text !== type ||
            signature.childForFieldName('type_parameters')) return null;
        // Trivia can change how TypeScript parses a return, a throw or
        // an arrow. A multiline comment can cause semicolon insertion
        // even when tree-sitter reports identical tokens around a result.
        const { holder } = wrapped;
        const text = holder.text;
        wrapper = JSON.stringify([signature.text, text.slice(0, literal.startIndex - holder.startIndex),
            text.slice(literal.endIndex - holder.startIndex)]);
    }
    return {
        type,
        ...(wrapped && { wrapper }),
        masked: serializedDerivation(derivation, true),
        fits: (results.length > 0 || rules.resultFits(null, type)) &&
            results.every(result => rules.resultFits(result.expression, type)),
    };
}

/**
 * A changed derivation the binding's return type settles: both revisions
 * are held to the same type, every result of the changed body is a value
 * of that type, and every other unit of the derivation is the same in both
 * revisions, in the same places. A statement the results are made of that
 * left the body can narrow what an unchanged result reads (a removed
 * `if (!p) p = ""` before `return "n" + p.length`), so no unit may leave.
 */
function boundResultsFit(before, after) {
    const was = before.boundReturn;
    const now = after.boundReturn;
    if (!was || !now || was.type !== now.type || now.fits !== true || was.masked !== now.masked) return false;
    if (was.wrapper || now.wrapper) {
        return was.wrapper === now.wrapper && before.header === after.header && was.fits === true;
    }
    return true;
}

// ── Where the paths of a body end ───────────────────────────────────────

// Nodes that only group statements.
const BLOCK_NODES = new Set(['block', 'statement_block', 'compound_statement', 'switch_block', 'switch_body',
    'match_block', 'declaration_list']);
// What a statement can sit under and still be the last thing its callable
// runs: the branches of a condition, and the wrapper of an expression used
// as a statement. A loop, a handler, a manager or a case runs something
// after it.
const BRANCH_NODES = new Set(['if_statement', 'elif_clause', 'else_clause', 'if_expression', 'expression_statement']);
const EVERY_LOOP_NODE = new Set(['while_statement', 'do_statement', 'for_statement', 'for_in_statement',
    'enhanced_for_statement', 'foreach_statement', 'for_each_statement', 'for_range_loop',
    'while_expression', 'loop_expression', 'for_expression']);
// Expressions whose value is the value of one of their branches.
const VALUE_BRANCHES = new Set(['if_expression', 'else_clause', 'match_expression', 'match_block', 'match_arm',
    'unsafe_block']);
// What a `break` leaves besides a loop.
const SWITCH_SCOPES = new Set(['switch_statement', 'switch_expression', 'expression_switch_statement',
    'type_switch_statement', 'select_statement']);
const THROW_NODES = new Set(['throw_statement', 'raise_statement']);
const BREAK_NODES = new Set(['break_statement', 'break_expression']);
const CONTINUE_NODES = new Set(['continue_statement', 'continue_expression']);
// A node that is a statement of its own inside a compound statement's
// header position (a branch written without a block, an initializer).
const HELD_STATEMENT = /(?:_statement|_declaration|_definition|_item)$/;

// The parts of a compound statement a held statement can stand in.
const ROLE_FIELDS = ['consequence', 'alternative', 'body', 'handler', 'finalizer'];
// What a manager is called with decides nothing about whether it swallows
// what its block raises: its expression, without the arguments, does.
const ARGUMENT_NODES = new Set(['argument_list', 'arguments']);

/**
 * The header of a compound statement: its own tokens, without the blocks
 * and statements it holds. `callsOnly` leaves out what calls are passed.
 */
function headerTokens(node, callsOnly = false) {
    const out = [];
    const collect = candidate => {
        if (COMMENT_NODES.has(candidate.type) || BLOCK_NODES.has(candidate.type)) return;
        if (candidate.isNamed && HELD_STATEMENT.test(candidate.type) && candidate.type !== 'with_item') return;
        if (callsOnly && ARGUMENT_NODES.has(candidate.type)) return;
        if (candidate.childCount === 0) { out.push([candidate.type, candidate.text]); return; }
        for (const child of candidate.children) collect(child);
    };
    for (const child of node.children) collect(child);
    return out;
}

/** A condition or loop header that names nothing: the checker knows which way it goes. */
function namesNothing(node) {
    return !headerTokens(node).some(([type]) => /identifier/.test(type) || type === 'this' || type === 'self');
}

/** The last statement of a block, comments aside. */
function lastStatement(block) {
    for (let at = block.namedChildCount - 1; at >= 0; at--) {
        const child = block.namedChild(at);
        if (!COMMENT_NODES.has(child.type)) return child;
    }
    return null;
}

/**
 * Where a statement stands in its callable's body.
 *
 *   holders   every compound statement it sits under, innermost first: its
 *             kind and the part of it the statement stands in (a branch,
 *             the other branch, a handler). Not its condition: a changed
 *             condition moves what is narrowed, not where a path ends. A
 *             context manager is kept with its expression, which decides
 *             whether the code after its block is reached;
 *   tail      nothing in the callable runs after it: it is the last
 *             statement of its block, under branches of conditions only,
 *             and so is each of those conditions;
 *   endless   what a `break` there would leave is a loop whose header names
 *             nothing;
 *   followed  another statement follows it in its own block.
 */
function placeOf(node, body) {
    const holders = [];
    let tail = true;
    let endless = null;
    let followed = false;
    let own = true;
    for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
        const top = sameNode(parent, body);
        if (BLOCK_NODES.has(parent.type) || top) {
            const last = lastStatement(parent);
            if (!last || !sameNode(last, child)) {
                tail = false;
                if (own) followed = true;
            }
            own = false;
        } else {
            const role = ROLE_FIELDS.find(field => sameNode(parent.childForFieldName(field), child)) || null;
            holders.push(MANAGER_NODES.has(parent.type) ? [parent.type, role, headerTokens(parent, true)] : [parent.type, role]);
            if (!BRANCH_NODES.has(parent.type)) tail = false;
            if (parent.type !== 'expression_statement') own = false;
            if (endless === null && SWITCH_SCOPES.has(parent.type)) endless = false;
            if (endless === null && EVERY_LOOP_NODE.has(parent.type)) endless = namesNothing(parent);
        }
        if (top) break;
    }
    return { holders: JSON.stringify(holders), tail, endless: endless === true, followed };
}

/**
 * The statements of a body that end a path through it, or decide where one
 * ends, in source order (trait `pathEnds`):
 *
 *   end       a `return`, a `throw` / `raise`, a call the language names as
 *             never returning, the value the body ends with where a block
 *             has one;
 *   maybe     a statement that is only a call of something not shown to
 *             return (`provablyReturns`): a checker ends the path there
 *             when the callee is declared never to return, and what an
 *             outside callee declares is not read;
 *   break, continue
 *   assert    it ends the path where what it tests fails;
 *   static    a condition or loop header that names nothing (`while True`,
 *             `for {}`, `loop {}`), with its tokens: the checker knows the
 *             code after an endless loop is not reached.
 *
 * Each is kept with where it stands (`placeOf`). What a `return` returns,
 * what is thrown and what a call is passed are not part of it: those are
 * read where they are written. Closures are not entered: their ends are
 * their own.
 *
 * @param {object} facts - what `provablyReturns` asks, with `traits`
 * @returns {object[]} { kind, detail, holders, tail, endless, followed }
 */
function pathEndsOf(body, facts) {
    const rules = facts.traits.pathEnds;
    const ends = [];
    const note = (node, kind, detail = null) => ends.push({ at: node.startIndex, kind, detail, ...placeOf(node, body) });
    const callOf = statement => {
        if (statement.namedChildCount !== 1) return null;
        let expression = statement.namedChildren[0];
        if (AWAIT_NODES.has(expression.type)) expression = expression.namedChildren[0];
        return expression || null;
    };
    // The value a body ends with is what its paths end in (`blockValues`):
    // its last expression, or the last expression of each branch of a
    // condition or a match that stands last. A block in statement position
    // has a value nothing reads.
    const noteValue = expression => {
        if (VALUE_BRANCHES.has(expression.type)) {
            for (const child of expression.namedChildren) {
                // An arm's value is what follows its pattern.
                const value = expression.type === 'match_arm' &&
                    sameNode(expression.namedChild(expression.namedChildCount - 1), child);
                if (value || BLOCK_NODES.has(child.type) || VALUE_BRANCHES.has(child.type)) noteValue(child);
            }
            return;
        }
        if (BLOCK_NODES.has(expression.type)) {
            const last = lastStatement(expression);
            if (!last) return;
            if (!HELD_STATEMENT.test(last.type)) noteValue(last);
            else if (last.type === 'expression_statement' && last.namedChildCount === 1 &&
                VALUE_BRANCHES.has(last.namedChildren[0].type)) noteValue(last.namedChildren[0]);
            return;
        }
        if (!RESULT_NODES.has(expression.type) && !BREAK_NODES.has(expression.type) &&
            !CONTINUE_NODES.has(expression.type)) note(expression, 'end');
    };
    if (rules.blockValues) noteValue(body);
    const visit = node => {
        for (const child of node.namedChildren) {
            if (COMMENT_NODES.has(child.type) || CALLABLE_NODES.has(child.type)) continue;
            const type = child.type;
            if (RESULT_NODES.has(type) || THROW_NODES.has(type)) note(child, 'end');
            else if (BREAK_NODES.has(type)) note(child, 'break');
            else if (CONTINUE_NODES.has(type)) note(child, 'continue');
            else if (ASSERT_NODES.has(type)) note(child, 'assert');
            else if ((CONDITION_NODES.has(type) || EVERY_LOOP_NODE.has(type)) && namesNothing(child)) {
                note(child, 'static', JSON.stringify(headerTokens(child)));
            } else if (type === 'expression_statement') {
                const expression = callOf(child);
                if (expression && CALL_NODES.has(expression.type)) {
                    const callee = expression.childForFieldName('function');
                    if (rules.calls === 'declared') {
                        if (callee && provablyNever(callee, facts)) note(child, 'end');
                        else if (callee && !provablyReturns(callee, facts)) note(child, 'maybe', callee.text);
                    } else if (rules.calls === 'named' && callee && callee.type === 'identifier' &&
                        (rules.neverCallables || []).includes(callee.text) && !facts.locals.has(callee.text) &&
                        !(facts.context && facts.context.fileNames && facts.context.fileNames.has(callee.text))) {
                        note(child, 'end');
                    }
                } else if (expression && expression.type === 'macro_invocation' && rules.calls === 'declared') {
                    // A macro's expansion is not read: one the language
                    // defines as diverging ends the path, one it defines
                    // as an expression that completes does not.
                    const name = String(expression.childForFieldName('macro')?.text || '').split('::').pop();
                    if ((rules.neverMacros || []).includes(name)) note(child, 'end');
                    else if (!(rules.returningMacros || []).includes(name)) note(child, 'maybe', `${name}!`);
                }
            }
            visit(child);
        }
    };
    visit(body);
    // Source order, whichever walk found an end.
    return ends.sort((a, b) => a.at - b.at).map(({ at: _at, ...unit }) => unit);
}

/**
 * Did a change move where the paths of a body end, in a way the toolchain
 * holds unchanged lines to? `before` and `after` are contracts of one
 * callable (`pathEnds`, `unitReturn`).
 *
 * Removed or replaced: an end of the base that the changed body no longer
 * has in the same place, in order (the ends both bodies have are their
 * longest common run). A call that might not have returned is also
 * answered by a statement that ends the path for certain. What is
 * left out: an end nothing runs after, in a callable whose written result
 * is the unit type (`tail`, `unitReturn`): falling off the end is then
 * what the type accepts, and no statement is left to read a narrowed name
 * or an unassigned variable.
 *
 * Added: a `break` under an endless loop (the code after the loop is now
 * reached, and so is the end of the body), and, where the toolchain rejects
 * code that cannot be reached (`unreachableRejected`), an end that a
 * statement of its own block follows.
 *
 * @returns {{removed: string[], added: string[]}|null} what moved, in
 *   words; null when nothing did
 */
function pathEndsMoved(before, after, traits) {
    const rules = traits.pathEnds;
    if (!rules || !before.pathEnds || !after.pathEnds) return null;
    const base = before.pathEnds;
    const head = after.pathEnds;
    const same = (was, is) => was.holders === is.holders && was.kind === is.kind && was.detail === is.detail;
    // The ends both bodies have, in order: the longest run of like ends.
    const run = Array.from({ length: base.length + 1 }, () => new Uint16Array(head.length + 1));
    for (let i = base.length - 1; i >= 0; i--) {
        for (let j = head.length - 1; j >= 0; j--) {
            run[i][j] = same(base[i], head[j]) ? run[i + 1][j + 1] + 1 : Math.max(run[i + 1][j], run[i][j + 1]);
        }
    }
    const pairs = new Array(base.length).fill(-1);
    const taken = new Set();
    for (let i = 0, j = 0; i < base.length && j < head.length;) {
        if (same(base[i], head[j]) && run[i][j] === run[i + 1][j + 1] + 1) { pairs[i] = j; taken.add(j); i++; j++; }
        else if (run[i + 1][j] >= run[i][j + 1]) i++;
        else j++;
    }
    // A call that might not have returned is also answered by a statement
    // that ends the path for certain, standing where it stood: between the
    // ends its neighbours kept.
    for (let i = 0; i < base.length; i++) {
        if (pairs[i] >= 0 || base[i].kind !== 'maybe') continue;
        let low = -1;
        let high = head.length;
        for (let k = i - 1; k >= 0 && low < 0; k--) if (pairs[k] >= 0) low = pairs[k];
        for (let k = i + 1; k < base.length && high === head.length; k++) if (pairs[k] >= 0) high = pairs[k];
        for (let j = low + 1; j < high; j++) {
            if (!taken.has(j) && head[j].kind === 'end' && head[j].holders === base[i].holders) { pairs[i] = j; taken.add(j); break; }
        }
    }
    const exempt = before.unitReturn === true && after.unitReturn === true;
    const removed = base.filter((unit, i) => pairs[i] < 0 && !(exempt && unit.tail));
    // Added: counted by what an end is and where it stands. Which of two
    // like ends the walk above paired with the base's is not a fact.
    const opens = unit => (unit.kind === 'break' && unit.endless) ||
        (rules.unreachableRejected === true && unit.followed && ['end', 'break', 'continue'].includes(unit.kind));
    const signature = unit => `${unit.kind}\0${unit.holders}\0${unit.endless}\0${unit.followed}`;
    const had = new Map();
    for (const unit of base) if (opens(unit)) had.set(signature(unit), (had.get(signature(unit)) || 0) + 1);
    const added = [];
    for (const unit of head) {
        if (!opens(unit)) continue;
        const left = had.get(signature(unit)) || 0;
        if (left === 0) added.push(unit);
        else had.set(signature(unit), left - 1);
    }
    if (removed.length === 0 && added.length === 0) return null;
    // In words, in source order: what a reader looks for in the diff.
    const word = unit => (unit.kind === 'end' ? 'return or throw' : unit.kind === 'maybe' ? `call of ${unit.detail}`
        : unit.kind === 'static' ? 'endless loop' : unit.kind);
    return { removed: removed.map(word), added: added.map(word) };
}

/**
 * How the declaration states its return contract: 'declared' (a written
 * type that is the contract), 'unannotated', 'placeholder' (a written type
 * the compiler replaces with the body's), 'opaque' (a written type that
 * still exposes the concrete value's properties).
 */
function returnFormOf(node, declaration, symbol, traits) {
    // A callable instantiated per use (a template, a member of a class
    // template) is type-checked against each caller's arguments: its body
    // is part of what a caller relies on.
    if (symbol && (symbol.templateDependent || symbol.templateParams) &&
        (traits.inferredReturnForms || []).includes('instantiated')) return 'instantiated';
    // An async function returns an anonymous future built from its body,
    // and where that future's properties leak to callers (auto traits),
    // the body is part of the contract.
    if (traits.asyncReturnIsOpaque && tokensOf(declaration, node.childForFieldName('body'))
        .some(([type, text]) => type === 'async' || text === 'async')) return 'opaque';
    // A callable the compiler may run (a constant-evaluated function) hands
    // callers its value, not only its type: its body is the contract. The
    // marker is one of the modifiers written before the name.
    const markers = traits.compileTimeCallableMarkers;
    if (markers && markers.length > 0) {
        const name = node.childForFieldName('name') || node.childForFieldName('declarator');
        const limit = name ? name.startIndex : node.startIndex;
        const modifiers = [];
        const collect = candidate => {
            if (candidate.startIndex >= limit) return;
            if (candidate.childCount === 0) { modifiers.push(candidate.text); return; }
            for (const child of candidate.children) collect(child);
        };
        collect(declaration);
        if (modifiers.some(text => markers.includes(text))) return 'evaluated';
    }
    const written = node.childForFieldName('return_type') || node.childForFieldName('result') ||
        node.childForFieldName('type');
    if (!written) return 'unannotated';
    const text = written.text;
    if (/\b(?:auto|decltype\s*\(\s*auto\s*\))(?![\w:])/.test(text) &&
        !node.descendantsOfType('trailing_return_type').length) return 'placeholder';
    if (/(?:^|[\s(<&])impl\s/.test(text)) return 'opaque';
    return 'declared';
}

// A direct call through a local value need not have a project call
// record at all (for example a local closure). Keep the binding with the
// syntax of the call so a surviving call can be checked for a new target.
const LOCAL_CALLEE_FIELDS = new Map([
    ['short_var_declaration', 'left'], ['var_spec', 'name'], ['let_declaration', 'pattern'],
    ['variable_declarator', 'name'], ['init_declarator', 'declarator'], ['assignment', 'left'],
    ['assignment_expression', 'left'], ['assignment_statement', 'left'],
    ['function_definition', 'name'], ['function_declaration', 'name'], ['function_item', 'name'],
    ['local_function_statement', 'name'],
]);
const AFTER_DECLARATION = new Set(['short_var_declaration', 'var_spec', 'let_declaration', 'init_declarator']);
const REASSIGNMENT = new Set(['assignment_expression', 'assignment_statement']);

function localCallees(calls, declarations, language) {
    const sites = new Map();
    for (const call of calls) {
        let callee = call.node.childForFieldName('function');
        // Grouping alone does not change a local binding. Unwrap one
        // expression at a time, never a tuple, member or sequence.
        while (callee?.type === 'parenthesized_expression' || callee?.type === 'non_null_expression') {
            const values = callee.namedChildren.filter(child => !COMMENT_NODES.has(child.type));
            callee = values.length === 1 ? values[0] : null;
        }
        if (callee?.type !== 'identifier') continue;
        const name = callee.text;
        call.bare = { name, line: callee.startPosition.row + 1, column: callee.startPosition.column };
        if (!sites.has(name)) sites.set(name, []);
        sites.get(name).push(call);
    }
    if (!sites.size || !declarations.length) return;
    const { referenceBindingScope } = require('./type-references');
    for (const declaration of declarations) {
        const field = LOCAL_CALLEE_FIELDS.get(declaration.type);
        for (let target of declaration.childrenForFieldName(field)) {
            // C function-pointer declarators wrap the declared identifier.
            while (target?.type.endsWith('_declarator')) target = target.childForFieldName('declarator') ||
                (target.type === 'parenthesized_declarator' ? target.firstNamedChild : null);
            if (!target) continue;
            const names = target.type === 'expression_list' ? target.namedChildren : [target];
            for (const token of names) {
                if (token.type !== 'identifier' || !sites.has(token.text)) continue;
                const why = CALLABLE_NODES.has(declaration.type) ? 'function' : 'variable';
                const scope = referenceBindingScope(declaration, language, { why });
                if (!scope) continue;
                // A C# delegate's type is shared by the declarators.
                const type = declaration.type.endsWith('_declarator') && declaration.parent.childForFieldName('type');
                const write = REASSIGNMENT.has(declaration.type);
                const arity = write ? undefined : fixedArity(declaration, langTraits(language)?.callExpressionSyntax);
                let signature;
                for (const call of sites.get(token.text)) {
                    if (call.start < scope.startIndex || call.end > scope.endIndex) continue;
                    // A plain write can change the value of an existing
                    // local. It does not declare one. A Python assignment
                    // binds the whole function, even before its first use.
                    if (write && !call.localBinding) continue;
                    if (call.start < declaration.endIndex && (write || AFTER_DECLARATION.has(declaration.type) ||
                        (declaration.type === 'assignment' && call.localBinding))) continue;
                    signature ??= JSON.stringify([type && tokensOf(type), tokensOf(declaration)]);
                    // A later initializer does not erase the type imposed
                    // by the declaration that holds it.
                    if (write) call.localWrite = signature;
                    else {
                        call.localClosure = arity === undefined ? null : { arity, declaration };
                        call.localBinding = signature;
                        call.localWrite = null;
                    }
                }
            }
        }
    }
}

// Bindings introduced by a range, receive or pattern are scoped to a
// branch. Do not treat the matching name inside it as the outer parameter.
// The expression producing the pattern's value still reads the outer scope.
function parameterRebound(owner, call, guard) {
    const name = call.bare.name;
    for (let child = call.node; child?.parent && !sameNode(child, owner); child = child.parent) {
        const scope = child.parent;
        let binding;
        if (scope.type === 'match_arm') {
            // A guard reads names. Only the pattern before it binds them.
            const pattern = scope.childForFieldName('pattern');
            const condition = pattern?.childForFieldName('condition');
            if (condition && call.start < condition.startIndex) continue;
            if (pattern?.descendantsOfType('identifier').some(id => id.text === name &&
                (!condition || id.endIndex <= condition.startIndex))) return true;
        } else if (scope.type === 'communication_case' || scope.type === 'for_statement' || scope.type === 'for_expression') {
            const clause = scope.type === 'communication_case' ? scope.childForFieldName('communication') : scope.firstNamedChild;
            if (clause && clause.endIndex <= call.start && ['range_clause', 'receive_statement'].includes(clause.type) &&
                clause.children.some(token => token.type === ':=')) binding = clause.childForFieldName('left');
            else if (sameNode(child, scope.childForFieldName('body'))) binding = scope.childForFieldName('pattern');
        } else if (sameNode(child, scope.childForFieldName('consequence')) ||
            (scope.type === 'while_expression' && sameNode(child, scope.childForFieldName('body')))) {
            const condition = scope.childForFieldName('condition');
            if (condition?.type === 'let_condition') binding = condition.childForFieldName('pattern');
            if (guard && condition?.type === 'call' && condition.childForFieldName('function')?.text === guard) {
                const args = condition.childForFieldName('arguments');
                if (args?.namedChildCount === 1 && args.firstNamedChild.text === name) return true;
            }
        }
        if (binding && (binding.text === name || binding.descendantsOfType('identifier').some(id => id.text === name))) return true;
    }
    return false;
}

// A bare call through a parameter can have no project edge at all.
// Preserve that evidence before the temporary syntax nodes are released.
// An intervening declaration can bind a different, callable value.
function scalarTypes(node, rule) {
    const list = node.childForFieldName('parameters') ||
        node.childForFieldName('declarator')?.childForFieldName('parameters');
    if (!list) return null;
    const scalars = new Map();
    for (const param of list.namedChildren) {
        if (!rule.kinds.includes(param.type)) continue;
        const annotation = param.childForFieldName('type');
        const type = annotation?.type === 'type_annotation' ? annotation.firstNamedChild : annotation;
        if (!type || !rule.types.includes(type.text)) continue;
        const names = rule.name ? param.childrenForFieldName(rule.name) : [param.firstNamedChild];
        for (const id of names) if (id?.type === 'identifier') scalars.set(id.text, type.text);
    }
    return scalars.size ? scalars : null;
}

function parameterCallRisks(node, calls, rule, scalars = null) {
    if (!rule || !calls.some(call => call.bare && !call.localBinding && !call.localRisk)) return;
    scalars ||= scalarTypes(node, rule);
    if (!scalars) return;
    for (const call of calls) {
        const type = scalars.get(call.bare?.name);
        if (!type || call.localBinding || call.localRisk || parameterRebound(node, call, rule.callableGuard)) continue;
        const risk = { ...call.bare, reason: 'non-callable-parameter' };
        Object.defineProperty(risk, 'typeNames', { value: rule.shadowable ? [type] : [] });
        call.localRisk = risk;
    }
}

// A new callable has no base contract. Reuse the same local binding
// analysis for scalar parameters and directly bound local closures.
function addedLocalCallRisks(index, definition) {
    if (!definition) return [];
    const file = definition.file;
    const language = index.files.get(file)?.language;
    const traits = langTraits(language);
    const rule = traits?.scalarParameters;
    if (!rule) return [];
    const content = index._readFile(file);
    const root = index._getParsedTree(file, content, language)?.rootNode || parseRevision(content, language);
    const node = root && callableNodeOf(root, rangeOf(definition));
    const body = node?.childForFieldName('body');
    const scalars = body && scalarTypes(node, rule);
    const closure = closureTypes[traits.callExpressionSyntax];
    if (!scalars && !(body && closure && body.descendantsOfType(closure).length)) return [];
    const calls = [];
    const declarations = [];
    const visit = candidate => {
        if (LOCAL_CALLEE_FIELDS.has(candidate.type)) declarations.push(candidate);
        if (OUTGOING_CALL_NODES.has(candidate.type)) calls.push({ node: candidate,
            start: candidate.startIndex, end: candidate.endIndex });
    };
    visit(body);
    walkOwn(body, visit);
    localCallees(calls, declarations, language);
    traits.localCallRisks?.(body, calls);
    checkClosureCalls(calls, node, parameterRebound, bindingTargets);
    parameterCallRisks(node, calls, rule, scalars);
    return calls.map(call => call.localRisk).filter(Boolean);
}

// Compare repeated invocations in source order. The same spelling can
// already have the new binding in a sibling block. Where even the counts
// differ, only a binding common to all old occurrences settles the site.
function reboundCallees(before, after) {
    const sameBinding = (a, b) => a.localBinding === b.localBinding && a.localWrite === b.localWrite;
    const groups = new Map();
    for (const call of before.outgoingCalls || []) {
        if (!call.bare) continue;
        if (!groups.has(call.invocationKey)) groups.set(call.invocationKey, { old: [], current: [] });
        groups.get(call.invocationKey).old.push(call);
    }
    for (const call of after.outgoingCalls || []) {
        if (call.bare) groups.get(call.invocationKey)?.current.push(call);
    }
    const sites = [];
    for (const { old, current } of groups.values()) {
        const sameCount = old.length === current.length;
        const ambiguous = !sameCount && old.some(call => !sameBinding(call, old[0]));
        current.forEach((call, at) => {
            if (ambiguous || !sameBinding(old[sameCount ? at : 0], call)) sites.push(call.bare);
        });
    }
    return sites.sort((a, b) => a.line - b.line || a.column - b.column);
}

/**
 * The contract of one callable in one revision of its file.
 *
 * @param {object} root - syntax tree root of that revision
 * @param {string} language
 * @param {object} symbol - { startLine, endLine, sourceSpan?, className? } in that revision
 * @param {object} [context] - what the revision's file and the project say
 *   about callees: { fileNames: Set of names the file declares or imports,
 *   returning(name, ownerClass): every project declaration of the name
 *   (of the class's own method) is one a call of which returns,
 *   boundReturnType(typeNode): the keyword return type a written binding
 *   type names, read where the project declares it,
 *   bindingDeclaration(name, from?): a unique type declaration and its file }
 * @returns {{header, generator, returnForm, inferred, derivation}|null}
 */
function callableContract(root, language, symbol, context = null) {
    if (!root || !symbol) return null;
    const range = rangeOf(symbol);
    const node = callableNodeOf(root, range);
    if (!node) {
        // A declaration with no body (a prototype, an interface method, an
        // overload signature) is all header: every token in its range.
        const header = [];
        const collect = candidate => {
            const startRow = candidate.startPosition.row + 1;
            const endRow = candidate.endPosition.row + 1;
            if (endRow < range.startLine || startRow > range.endLine) return;
            if (candidate.childCount === 0) {
                if (within(candidate, range) && !COMMENT_NODES.has(candidate.type)) header.push([candidate.type, candidate.text]);
                return;
            }
            for (const child of candidate.children) collect(child);
        };
        collect(root);
        if (header.length === 0) return null;
        return {
            header: JSON.stringify(header), generator: false, returnForm: 'declared', inferred: false,
            derivation: null, memberBindings: null,
        };
    }
    if (node.hasError) return null;
    const body = node.childForFieldName('body');
    const declaration = declarationOf(node, range);
    const header = [];
    // Decorators and attributes written before the declaration.
    const leading = leadingNodes(declaration);
    for (const item of leading) tokensOf(item, null, header);
    tokensOf(declaration, body, header);

    const traits = langTraits(language) || {};
    const returnForm = returnFormOf(node, declaration, symbol, traits);
    const inferred = (traits.inferredReturnForms || []).includes(returnForm);
    let generator = false;
    let nestedCallable = false;
    if (body) {
        nestedCallable = CALLABLE_NODES.has(body.type);
        walkOwn(body, candidate => {
            if (YIELD_NODES.has(candidate.type)) generator = true;
            if (CALLABLE_NODES.has(candidate.type)) nestedCallable = true;
            return true;
        });
    }
    // What the body's own statements say about the callees they call and
    // the names they bind: asked by the return derivation and by the path
    // ends.
    let facts = null;
    const bodyFacts = () => {
        if (facts) return facts;
        // Names the callable binds itself: its parameters and whatever
        // its own statements assign.
        const locals = new Set();
        const parameters = node.childForFieldName('parameters') || node.childForFieldName('parameter');
        if (parameters) identifiersOf(parameters, locals);
        walkOwn(body, candidate => {
            for (const target of bindingTargets(candidate)) identifiersOf(target, locals);
            return true;
        });
        const leading = parameters ? parameters.namedChildren[0] : null;
        const first = leading ? [...identifiersOf(leading)][0] : null;
        const selfName = symbol.className && first && (traits.selfParam || []).includes(first) ? first : null;
        // The receiver of a class member is an instance of the class.
        // One whose type is WRITTEN (`this: A | B`, `self: Shape`) is
        // whatever that says, a union included: a variable like any.
        const typedReceiver = !!leading && (leading.descendantsOfType('this').length > 0 ||
            (selfName !== null && leading.type !== 'identifier'));
        facts = {
            traits, context, locals, ownerClass: symbol.className || null, selfName,
            receiverMembers: !!symbol.className && !typedReceiver,
        };
        return facts;
    };
    let derivation = null;
    let boundReturn = null;
    if (inferred && body) {
        // Expression by expression where the form is "no annotation"; the
        // whole body where the compiler deduces the type from all of it.
        if (returnForm === 'unannotated') {
            const units = derivationUnits(body, bodyFacts());
            derivation = serializedDerivation(units, false);
            boundReturn = boundReturnOf(node, units, traits, context && context.boundReturnType);
        } else {
            derivation = JSON.stringify(tokensOf(body));
        }
    }
    // A written result type can itself hold a function value. For example
    // in `function make(): Handler { return x => { ... }; }` the checker
    // can reject a changed inner result at the unchanged *outer* return.
    // Compare the same dependency slice as for an inferred result so that
    // a captured binding counts and an unrelated local edit does not.
    let returnedCallable = null;
    if (traits.bindingCallInterface && returnForm === 'declared' && nestedCallable) {
        const units = derivationUnits(body, bodyFacts());
        if ([...units.slice].some(unit => unit.callableValue)) {
            returnedCallable = serializedDerivation(units, false);
        }
    }
    // Where the body's paths end (trait `pathEnds`), whatever the return
    // form: a toolchain holds the code after an end, and the paths that
    // reach the end of the body, to what is written there.
    let pathEnds = null;
    let unitReturn = false;
    if (traits.pathEnds && body) {
        pathEnds = pathEndsOf(body, bodyFacts());
        // A result type written as the unit type accepts falling off the
        // end. A constructor answers for the members it must assign before
        // it returns, whatever it is written to return.
        const written = node.childForFieldName('return_type') || node.childForFieldName('result') ||
            node.childForFieldName('type');
        const unit = written ? written.text.replace(/^\s*(?::|->)\s*/, '').trim() : null;
        const constructs = symbol.isConstructor === true || symbol.type === 'constructor' ||
            /constructor/.test(node.type) || node.childForFieldName('name')?.text === 'constructor';
        unitReturn = !constructs && (written === null || written === undefined
            ? traits.pathEnds.unitWhenUnwritten === true
            : (traits.pathEnds.unitTypes || []).includes(unit));
    }
    // Where a member's type is whatever the class's methods assign to it
    // (trait `memberTypesFromAssignments`), every assignment to a member of
    // the receiver is part of the class's contract, in whichever method it
    // is written.
    let memberBindings = null;
    if (traits.memberTypesFromAssignments && body) {
        const receiver = node.childForFieldName('parameters')?.namedChildren[0];
        const receiverName = receiver ? [...identifiersOf(receiver)][0] : null;
        const parts = [];
        if (receiverName) {
            walkOwn(body, candidate => {
                for (const target of bindingTargets(candidate)) {
                    const members = target.type === 'attribute' ? [target] : target.descendantsOfType('attribute');
                    if (members.some(member => member.childForFieldName('object')?.text === receiverName)) {
                        parts.push(JSON.stringify(tokensOf(candidate)));
                        break;
                    }
                }
                return true;
            });
        }
        memberBindings = JSON.stringify(parts.sort());
    }
    const outgoingCalls = [];
    const declarations = [];
    const contextStatements = [];
    // Native comment queries preserve extra-node identity. The binding's
    // ordinary children wrappers can expose a Python inline-suite comment
    // as a zero-child block, so type-testing that walk loses directives.
    const bodyComments = body ? body.descendantsOfType([...COMMENT_NODES]) : [];
    const commentSpans = new Set(bodyComments.map(comment => `${comment.startIndex}:${comment.endIndex}`));
    const comments = bodyComments.filter(comment => traits.checkDirectiveComment?.(comment.text));
    const visit = candidate => {
        if (LOCAL_CALLEE_FIELDS.has(candidate.type)) declarations.push(candidate);
        if (OUTGOING_CALL_NODES.has(candidate.type)) outgoingCalls.push({ node: candidate,
            start: candidate.startIndex, end: candidate.endIndex });
        if (!sameNode(candidate, body) && (bindingTargets(candidate).length || STATEMENT_SHAPE.test(candidate.type))) {
            contextStatements.push(candidate);
        }
        return true;
    };
    if (body) { visit(body); walkOwn(body, visit); }
    localCallees(outgoingCalls, declarations, language);
    // A call through a local function value can have no project callee.
    // Read its argument evidence while the AST is still available.
    if (body && outgoingCalls.length) {
        traits.localCallRisks?.(body, outgoingCalls);
        checkClosureCalls(outgoingCalls, node, parameterRebound, bindingTargets);
        parameterCallRisks(node, outgoingCalls, traits.scalarParameters);
    }
    const parameters = node.childForFieldName('parameters') || node.childForFieldName('parameter');
    // A discard occupies syntax but introduces no binding. Its spelling
    // must not connect otherwise independent statements (Go `_ = 0`).
    // Keep all invocation/RHS tokens: discarding a result does not erase
    // the call that produces it.
    const dependencyNames = candidate => [...identifiersOf(candidate)]
        .filter(name => !(traits.discardIdentifierNames || []).includes(name));
    // The statements a call depends on are those connected to one of its
    // names through shared names, transitively: the components of the
    // body's statements joined by the names they share. They are read once
    // per body. A call holds the positions of its components, shared with
    // every call that reaches the same ones, and a statement is serialized
    // once, when a comparison first reads it. A compound statement holds
    // every name of the statements under it, so in a large body nearly
    // every call reaches nearly every statement, and a copy of their tokens
    // per call would grow with calls times statements times nesting.
    const contextTexts = [];
    const contextText = position => {
        if (contextTexts[position] === undefined) contextTexts[position] = JSON.stringify(tokensOf(contextStatements[position]));
        return contextTexts[position];
    };
    const component = new Map();
    const rootOf = name => {
        let root = name;
        while (component.get(root) !== root) root = component.get(root);
        for (let next = name; next !== root;) {
            const up = component.get(next);
            component.set(next, root);
            next = up;
        }
        return root;
    };
    const statementNames = contextStatements.map(statement => {
        const names = dependencyNames(statement);
        for (const name of names) if (!component.has(name)) component.set(name, name);
        for (let at = 1; at < names.length; at++) {
            const first = rootOf(names[0]);
            const other = rootOf(names[at]);
            if (first !== other) component.set(other, first);
        }
        return names;
    });
    // Statement positions of each component, in source order.
    const componentStatements = new Map();
    statementNames.forEach((names, position) => {
        if (names.length === 0) return;
        const root = rootOf(names[0]);
        if (!componentStatements.has(root)) componentStatements.set(root, []);
        componentStatements.get(root).push(position);
    });
    const parameterNames = (parameters?.namedChildren || []).map(parameter => ({ parameter, names: dependencyNames(parameter) }));
    const selections = new Map();
    // Checker comment position is measured against code tokens, so blank
    // lines and ordinary comments do not change the call's applicability.
    const sourceTokens = [];
    const collectTokens = candidate => {
        if (!candidate || COMMENT_NODES.has(candidate.type) ||
            commentSpans.has(`${candidate.startIndex}:${candidate.endIndex}`)) return;
        if (candidate.childCount === 0) { sourceTokens.push(candidate); return; }
        for (const child of candidate.children) collectTokens(child);
    };
    if (comments.length) collectTokens(body);
    const tokenPosition = offset => {
        let low = 0;
        let high = sourceTokens.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (sourceTokens[mid].startIndex < offset) low = mid + 1;
            else high = mid;
        }
        return low;
    };
    const commentFacts = comments.map(comment => {
        const at = tokenPosition(comment.startIndex);
        return [comment.text, at,
            sourceTokens[at - 1]?.endPosition.row === comment.startPosition.row,
            sourceTokens[at]?.startPosition.row === comment.endPosition.row];
    });
    const invocationContext = JSON.stringify([invocationTokens(declaration), commentFacts]);
    for (const call of outgoingCalls) {
        // A call's own tokens do not establish its meaning. Follow the
        // written bindings of its callee, receiver and arguments (including
        // aliases), and retain the checker comments around it.
        const names = dependencyNames(call.node);
        const own = new Set(names);
        const roots = [...new Set(names.filter(name => component.has(name)).map(rootOf))].sort();
        const reached = new Set(roots);
        const joined = roots.join('\0');
        let selection = selections.get(joined);
        if (!selection) {
            selection = roots.length === 1 ? componentStatements.get(roots[0])
                : roots.flatMap(root => componentStatements.get(root)).sort((a, b) => a - b);
            selections.set(joined, selection);
        }
        const nesting = [];
        for (let parent = call.node.parent; parent && !sameNode(parent, body); parent = parent.parent) {
            nesting.push(parent.type);
        }
        call.invocationKey = JSON.stringify(invocationTokens(call.node));
        // A parameter is relevant when a name it binds is the call's own or
        // one of the statements the call depends on.
        const relevantParameters = parameterNames.filter(entry => entry.names.some(name =>
            own.has(name) || (component.has(name) && reached.has(rootOf(name))))).map(entry => entry.parameter);
        const returnsValue = sameNode(call.node, body) || nesting.some(type => RESULT_NODES.has(type));
        // The statements are compared by `classifyChange` (`selection`).
        call.key = JSON.stringify([tokensOf(call.node), relevantParameters.map(parameter => tokensOf(parameter)),
            returnsValue ? symbol.returnType || null : null, nesting,
            commentFacts.map(([text, at, prior, next]) => [text, at - tokenPosition(call.node.startIndex), prior, next])]);
        call.selection = selection;
        delete call.node;
    }
    const contract = { header: JSON.stringify(header), generator, returnForm, inferred, derivation, memberBindings };
    Object.defineProperties(contract, {
        headerParts: { value: () => headerParts(leading, declaration, body) },
        outgoingCalls: { value: outgoingCalls }, invocationContext: { value: invocationContext },
        contextText: { value: contextText },
        callContextNode: { value: traits.equivalentCallContext || traits.callExpressionSyntax ? node : null },
        pathEnds: { value: pathEnds }, unitReturn: { value: unitReturn }, boundReturn: { value: boundReturn },
        returnedCallable: { value: returnedCallable },
        closedTypeContext: { value: context?.closedTypeContext },
        arrowResult: { value: traits.bindingCallInterface && context?.bindingDeclaration
            ? () => stableArrowResult(node, context, !!returnedCallable) : null },
        restrictedGaps: { value: traits.restrictedLineBreaks ? restrictedGaps(node) : null },
        compilationGuards: { value: compilationGuards(body, traits.conditionalDefinitions) },
        effects: { value: bodyEffects(body, traits) },
        initializedFields: { value: fieldInitializers(node, traits) },
        localFlow: { value: localFlow(body, traits) },
    });
    return contract;
}

/**
 * Compare a callable's contract before and after a change.
 *
 * @returns {{kind: 'inert'|'contract'|'unknown', reasons: string[]}}
 *   reasons: 'header', 'callable-kind', 'inferred-return-contract',
 *   'inferred-member-type', or 'contract-unreadable' for `unknown`.
 */
function classifyChange(before, after, language) {
    if (!before || !after) return { kind: 'unknown', reasons: ['contract-unreadable'] };
    const traits = langTraits(language) || {};
    const reasons = [];
    if (before.header !== after.header) reasons.push('header');
    if ((traits.callableKindFromBody || []).includes('generator') &&
        before.generator !== after.generator) reasons.push('callable-kind');
    // A callable held by a typed binding: callers see the binding's type,
    // and a change of results proven to be values of it changes nothing
    // the checker holds the callable to.
    // Only read the parameter types behind a written arrow signature if
    // the result actually changed and the cheaper proof did not settle it.
    const python = traits.callExpressionSyntax === 'python' && before.callContextNode && after.callContextNode &&
        before.header === after.header && require('./python-body-proof');
    const proves = test => python && python[test](before.callContextNode, after.callContextNode);
    const sameArrowResult = () => {
        if (before.header !== after.header || !before.arrowResult || !after.arrowResult) return false;
        const key = before.arrowResult();
        // A separate module can merge a narrower overload into any of
        // the named signatures or their inputs. Check only for a match.
        return key !== null && key === after.arrowResult() && after.closedTypeContext?.();
    };
    let provedBody = false;
    if ((before.inferred || after.inferred) && before.derivation !== after.derivation &&
        !boundResultsFit(before, after) && !sameArrowResult() && !proves('stableInference') && !proves('tupleExpansion')) {
        // Check the whole implementation, including local bindings and
        // every call, before asking about project-wide augmentations.
        if (!reasons.length && traits.callExpressionSyntax === 'typescript') {
            const { localImplementationEdit, stableResult } = require('./inferred-result-proof');
            const a = before.callContextNode, b = after.callContextNode;
            provedBody = localImplementationEdit(a, b) || (stableResult(a, b) && after.closedTypeContext?.());
        }
        if (!provedBody) reasons.push('inferred-return-contract');
    }
    if ((before.memberBindings || null) !== (after.memberBindings || null) && !proves('typedIncrement')) reasons.push('inferred-member-type');
    const change = { kind: reasons.length > 0 ? 'contract' : 'inert', reasons };
    if (reasons.includes('header') && before.headerParts && after.headerParts) {
        Object.defineProperty(change, 'metadataChange', { value: () => metadataChange(before, after) });
    }
    // Moving or formatting a call does not make it a new call. Repeated
    // calls are counted, so an extra occurrence is still checked.
    // A call is its own key and the statements it depends on (`selection`),
    // compared by content: in this comparison only (a contract can be
    // compared again), a statement's tokens are one number and a selection
    // the sequence of its statements' numbers.
    const statementIds = new Map();
    const selectionIds = new Map();
    const positionIds = new Map();
    const selectionIdOf = new Map();
    const keyOf = (contract, call) => {
        let id = selectionIdOf.get(call.selection);
        if (id === undefined) {
            let ids = positionIds.get(contract);
            if (!ids) positionIds.set(contract, ids = []);
            const sequence = call.selection.map(position => {
                if (ids[position] === undefined) {
                    const text = contract.contextText(position);
                    if (!statementIds.has(text)) statementIds.set(text, statementIds.size);
                    ids[position] = statementIds.get(text);
                }
                return ids[position];
            }).join(',');
            if (!selectionIds.has(sequence)) selectionIds.set(sequence, selectionIds.size);
            id = selectionIds.get(sequence);
            selectionIdOf.set(call.selection, id);
        }
        return `${call.key}\0${id}`;
    };
    const prior = new Map();
    for (const call of before.outgoingCalls || []) {
        const key = keyOf(before, call);
        prior.set(key, (prior.get(key) || 0) + 1);
    }
    const preserved = new Set((before.outgoingCalls || []).map(call => call.invocationKey));
    const sameContext = before.invocationContext === after.invocationContext;
    const changedCalls = (after.outgoingCalls || []).filter(call => {
        const key = keyOf(after, call);
        const left = prior.get(key) || 0;
        if (left) { prior.set(key, left - 1); return false; }
        call.stableInvocation = sameContext && preserved.has(call.invocationKey);
        return true;
    });
    // A language can prove that the only edit leaves every call and
    // its checks intact, even across statements sharing the same names.
    if (!reasons.length && changedCalls.length &&
        (provedBody || traits.equivalentCallContext?.(before.callContextNode, after.callContextNode))) changedCalls.length = 0;
    if (reasons.length === 1 && reasons[0] === 'header' && traits.callExpressionSyntax &&
        before.callContextNode && after.callContextNode) {
        Object.defineProperty(change, 'compatibleHeader', {
            value(index, file) {
                const prior = before.callContextNode, next = after.callContextNode;
                // The original C++ proof needs the exact signature pair.
                if (change.signatureChange && traits.compatibleHeader?.(index, prior, next)) return true;
                return require('./compatible-header').compatibleHeader(index, prior, next, file, traits.callExpressionSyntax);
            },
        });
    }
    if (!reasons.length && changedCalls.length && traits.callExpressionSyntax) {
        Object.defineProperty(change, 'callExpressionNodes', {
            value: [before.callContextNode, after.callContextNode],
        });
    }
    if (!provedBody && traits.callExpressionSyntax && before.callContextNode && after.callContextNode) {
        Object.defineProperty(change, 'retainedUses', {
            value: (written, index, file) => require('./retained-use').retainedUses(before.callContextNode,
                after.callContextNode, traits.callExpressionSyntax, written, index, file),
        });
    }
    Object.defineProperty(change, 'changedCalls', { value: changedCalls });
    if (traits.restrictedLineBreaks) Object.defineProperty(change, 'lineBreaks', {
        value: changedGaps(before.restrictedGaps || [], after.restrictedGaps || []),
    });
    if (before.compilationGuards || after.compilationGuards) {
        Object.defineProperty(change, 'guardChanges', {
            value: changedCompilationGuards(before.compilationGuards, after.compilationGuards),
        });
    }
    if (traits.localCallRisks || traits.scalarParameters) Object.defineProperty(change, 'localCallRisks', {
        value: changedCalls.map(call => call.localRisk).filter(Boolean),
    });
    Object.defineProperty(change, 'shadowedCalls', { value: reboundCallees(before, after) });
    Object.defineProperty(change, 'bodyEffects', { value: [
        ...changedBodyEffects(before.effects, after.effects),
        ...changedFieldInitializers(before.initializedFields, after.initializedFields),
        ...changedLocalFlow(before.localFlow, after.localFlow),
    ] });
    // Not a change of what callers rely on: the callable's own body is
    // what a toolchain holds to where its paths end.
    Object.defineProperty(change, 'pathEndsMoved', { value: pathEndsMoved(before, after, traits) });
    Object.defineProperty(change, 'returnedCallableChanged', {
        value: (before.returnedCallable || null) !== (after.returnedCallable || null) && !sameArrowResult(),
    });
    return change;
}

/** The declaration in the base revision that a changed one continues. */
function baseCounterpart(baseSymbols, symbol, isCallable) {
    const identity = candidate => `${candidate.name}\0${candidate.className || ''}`;
    const same = (baseSymbols || []).filter(candidate => isCallable(candidate) &&
        identity(candidate) === identity(symbol));
    if (same.length <= 1) return same[0] || null;
    // Overloads: the one with the same written parameters, else the nearest.
    const exact = same.filter(candidate => (candidate.params || '') === (symbol.params || ''));
    const pool = exact.length > 0 ? exact : same;
    return pool.reduce((best, candidate) =>
        (Math.abs(candidate.startLine - symbol.startLine) < Math.abs(best.startLine - symbol.startLine) ? candidate : best));
}

// Top-level statements that bind or pass on names rather than run code.
const IMPORT_SHAPE = /import|export|^use_declaration$|^extern_crate|^preproc_include$|^package_clause$|^package_declaration$|^using_directive$|^mod_item$/;
const PREPROC_CONDITIONAL = /^preproc_(?:if|ifdef|elif|else)/;

/**
 * The module-level statements of one revision that are not declarations:
 * what binds or runs when the module loads. Declarations are compared as
 * symbols; these are what a symbol diff never sees.
 *
 * @param {object} root - syntax tree root
 * @param {object[]} symbols - the revision's indexed symbols (their ranges
 *   are the declarations)
 * @param {object[]} [exportDetails] - the revision's export records: a
 *   statement on a line one of them names is an export, whatever its
 *   syntax (`module.exports = {...}` is an assignment)
 * @param {object[]} [importDetails] - its import records, likewise
 *   (`const x = require('m')` is a declaration)
 * @returns {{imports: string[], exports: string[], code: string[]}} one
 *   token signature per statement, sorted. What an export statement
 *   provides is compared by name (providedNames); what an import binds, by
 *   binding; `imports` and `code` are compared as written.
 */
function moduleStatements(root, symbols, exportDetails, importDetails) {
    const exportLines = new Set((exportDetails || []).map(detail => detail && detail.line).filter(Boolean));
    // An import written as a call (`const x = require('m')`) is an import.
    const importLines = new Set((importDetails || []).map(detail => detail && detail.line).filter(Boolean));
    const importsHere = node => {
        for (let line = node.startPosition.row + 1; line <= node.endPosition.row + 1; line++) {
            if (importLines.has(line)) return true;
        }
        return false;
    };
    const exportsHere = node => {
        for (let line = node.startPosition.row + 1; line <= node.endPosition.row + 1; line++) {
            if (exportLines.has(line)) return true;
        }
        return false;
    };
    // Members count: a block that only holds members (an impl block, an
    // extension) is not a symbol itself, and is still all declarations.
    const declared = (symbols || []).map(symbol => [symbol.startLine, symbol.endLine || symbol.startLine]);
    const overlapsDeclaration = node => {
        const start = node.startPosition.row + 1;
        const end = node.endPosition.row + 1;
        return declared.some(([from, to]) => from <= end && to >= start);
    };
    const imports = [];
    const exports = [];
    const code = [];
    const sites = new Map();
    const record = (key, node) => {
        code.push(key);
        // Repeated identical statements cannot identify the edited copy.
        sites.set(key, sites.has(key) ? null : node.startPosition.row + 1);
    };
    const visit = container => {
        for (const node of container.namedChildren) {
            if (COMMENT_NODES.has(node.type)) continue;
            if (PREPROC_CONDITIONAL.test(node.type)) {
                // The condition decides what the build holds; the body is
                // more module-level statements.
                const first = node.namedChildren[0];
                record(JSON.stringify([node.type, first ? tokensOf(first) : []]), node);
                visit(node);
                continue;
            }
            // An out-of-line mod declares a symbol AND loads a module.
            // Its removal can strand qualified reads in the same file.
            if (node.type === 'mod_item' && node.lastChild?.text === ';') {
                imports.push(JSON.stringify(tokensOf(node)));
                continue;
            }
            if (overlapsDeclaration(node)) continue;
            const bucket = node.type.includes('export') || exportsHere(node) ? exports
                : IMPORT_SHAPE.test(node.type) || importsHere(node) ? imports : code;
            const key = JSON.stringify(tokensOf(node));
            if (bucket === code) record(key, node);
            else bucket.push(key);
        }
    };
    if (root) visit(root);
    return { imports: imports.sort(), exports: exports.sort(), code: code.sort(), sites };
}

/**
 * Names a module lets another file import from it: what its exports name
 * (the name an importer writes: the alias of a renamed export) and, where
 * any module-level name can be imported (trait `moduleNamesImportable`),
 * every module-level declaration and every name the module itself imports.
 * `open` when the module passes on everything another module exports: the
 * names it provides are not all written in it.
 */
function providedNames(fileEntry, traits) {
    const names = new Set();
    let open = false;
    for (const detail of (fileEntry && fileEntry.exportDetails) || []) {
        if (!detail || !detail.name) continue;
        if (detail.name === '*' || detail.type === 're-export-all') { open = true; continue; }
        // The default export is imported under whatever name the importer
        // picks: it is one provided thing, named `default` here.
        if (detail.type === 'default') { names.add('default'); continue; }
        names.add(detail.alias || detail.name);
    }
    if (traits && traits.moduleNamesImportable) {
        for (const symbol of (fileEntry && fileEntry.symbols) || []) {
            if (!symbol.className && symbol.lexicalScopeStartLine == null) names.add(symbol.name);
        }
        for (const binding of (fileEntry && fileEntry.importBindings) || []) {
            if (binding.lexicalScopeStartLine == null) names.add(binding.alias || binding.name);
        }
    }
    return { names, open };
}

/** Where each module-level import binding of a file comes from, by local name. */
function sourcesOf(fileEntry) {
    const sources = new Map();
    for (const binding of (fileEntry && fileEntry.importBindings) || []) {
        if (binding.lexicalScopeStartLine != null) continue;
        const local = binding.alias || binding.name;
        const source = `${binding.module}\0${binding.name}\0${binding.kind || ''}`;
        sources.set(local, sources.has(local) ? `${sources.get(local)}\n${source}` : source);
    }
    return sources;
}

/** Multiset difference: entries of `before` that `after` does not have. */
function removedFrom(before, after) {
    const remaining = new Map();
    for (const item of after) remaining.set(item, (remaining.get(item) || 0) + 1);
    const removed = [];
    for (const item of before) {
        const count = remaining.get(item) || 0;
        if (count > 0) remaining.set(item, count - 1);
        else removed.push(item);
    }
    return removed;
}

// Tree-sitter rows count LF. A next-line suppression can also lose a
// diagnostic at a bare CR, LS or PS. Map offsets only while comparing
// directive attachment, without changing public file coordinates.
function directivePositions(root, traits) {
    const extra = [];
    let source;
    if (traits.checkDirectiveTarget === 'next-line') {
        const text = root.text, start = root.startIndex;
        for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if ((c === '\r' && text[i + 1] !== '\n') || c === '\u2028' || c === '\u2029') extra.push(start + i);
            // Whitespace accepted between tokens can still interrupt
            // a directive when it appears on an intervening blank line.
            if (!source && !' \t\r\n'.includes(c) && c.trim() === '') source = text;
        }
    }
    function count(list, offset) {
        let lo = 0, hi = list.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (list[mid] < offset) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }
    const rowOf = (node, end = false) => node && (end ? node.endPosition.row + count(extra, node.endIndex)
        : node.startPosition.row + count(extra, node.startIndex));
    const gap = (comment, next, following) => {
        if (!source || !next) return null;
        // Bound each slice by the next directive. Consecutive comments
        // sharing the same target must not copy overlapping suffixes.
        const end = Math.min(next.startIndex, following?.startIndex ?? next.startIndex);
        const text = source.slice(comment.endIndex - root.startIndex, end - root.startIndex);
        for (const c of text) if (!' \t\r\n'.includes(c) && c.trim() === '') return text;
        return null;
    };
    return { rowOf, gap };
}

/** Checker comments carry semantics even when no declaration changed. */
function checkingContext(root, traits, scopeIds) {
    if (!root || !traits.checkDirectiveComment) return null;
    const all = root.descendantsOfType([...COMMENT_NODES]);
    const comments = all.filter(node => traits.checkDirectiveComment(node.text));
    if (comments.length === 0) return null;
    const { rowOf, gap } = directivePositions(root, traits);
    const barriers = all.filter(node => !traits.checkDirectiveComment(node.text) && traits.checkDirectiveBarrier?.(node.text));
    const spans = new Set(all.map(node => `${node.startIndex}:${node.endIndex}`));
    const code = [];
    const scopeCounts = new Map();
    const walk = (node, scope = 0) => {
        if (spans.has(`${node.startIndex}:${node.endIndex}`)) return;
        if (CALLABLE_NODES.has(node.type) || ['class', 'class_declaration', 'class_definition'].includes(node.type)) {
            const body = node.childForFieldName('body');
            if (body) {
                const header = tokensOf(node, body);
                const key = JSON.stringify([scope, node.type, header]);
                const ordinal = scopeCounts.get(key) || 0;
                scopeCounts.set(key, ordinal + 1);
                // Each revision counts identical siblings independently.
                // Intern the entire ancestry (via the parent ID), header
                // and ordinal across the pair. A line with N tokens no
                // longer serializes N copies of an enclosing declaration.
                const identity = key + ':' + ordinal;
                if (!scopeIds.has(identity)) scopeIds.set(identity, scopeIds.size + 1);
                scope = scopeIds.get(identity);
            }
        }
        if (node.childCount === 0) code.push({ node, scope });
        else for (const child of node.children) walk(child, scope);
    };
    walk(root);
    // Identify the neighboring code by its line tokens and declaration,
    // not by an absolute token offset. An inert edit in an earlier body
    // cannot move a later directive onto different code. Repeated equal
    // lines retain an occurrence number, so moving a suppression between
    // identical calls still changes its attachment.
    const lines = [];
    for (const entry of code) {
        let line = lines[lines.length - 1];
        if (!line || line.row !== rowOf(entry.node)) {
            line = { row: rowOf(entry.node), entries: [] };
            lines.push(line);
        }
        entry.line = line;
        entry.column = line.entries.length;
        line.entries.push(entry);
    }
    const lineCounts = new Map();
    for (const line of lines) {
        line.key = JSON.stringify(line.entries.map(({ node, scope }) => [node.type, node.text, scope]));
        line.ordinal = lineCounts.get(line.key) || 0;
        lineCounts.set(line.key, line.ordinal + 1);
    }
    const anchor = entry => entry ? [entry.line.key, entry.line.ordinal, entry.column] : null;
    const position = node => {
        let low = 0;
        let high = code.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (code[middle].node.startIndex < node.startIndex) low = middle + 1;
            else high = middle;
        }
        const at = [anchor(code[low - 1]), anchor(code[low]),
            rowOf(code[low - 1]?.node, true) === rowOf(node),
            rowOf(code[low]?.node) === rowOf(node, true)];
        // A block directive can have trailing code on its own line.
        // The compiler still suppresses errors on the following line.
        if (at[3] && traits.checkDirectiveTarget === 'next-line') {
            const end = rowOf(node, true);
            high = code.length;
            while (low < high) {
                const mid = (low + high) >>> 1;
                if (code[mid].line.row <= end) low = mid + 1;
                else high = mid;
            }
        }
        return { at, target: code[low] };
    };
    return JSON.stringify([
        comments.map((node, i) => {
            const mode = traits.checkFileDirectiveComment?.(node.text) || 'local';
            const { at, target } = position(node);
            let attachment;
            if (mode === 'column-zero-file') attachment = node.startPosition.column === 0;
            else if (mode === 'local' || mode === 'leading-or-local' && at[0] !== null) {
                if (traits.checkDirectiveTarget === 'next-line') {
                    // A line directive applies forward. Earlier code is
                    // not its target; a block comment matters only if it
                    // occupies a line between the directive and its code.
                    const blocked = barriers.some(barrier =>
                        rowOf(barrier) < target?.line.row &&
                        rowOf(barrier, true) > rowOf(node, true));
                    attachment = [at[1], at[2], at[3], blocked, gap(node, target?.node, comments[i + 1]),
                        at[3] ? anchor(target) : null];
                } else attachment = at;
            } else attachment = mode === 'file' || at[0] === null;
            return [node.text, mode, attachment];
        }),
    ]);
}

/**
 * What a change did to a module outside its declarations.
 *
 * @returns {{removedNames, removedExports, starExportRemoved, importsRemoved,
 *   importsAdded, addedBindings, removedBindings, reboundBindings, codeChanged}}
 *   removedNames: names importers could take from the module and no longer
 *   can; removedExports: those of them the module exported explicitly;
 *   removedBindings / addedBindings: local names its imports no longer /
 *   newly bind; removedBareImports: modules it imported without binding
 *   a name and no longer imports;
 *   importsRemoved / importsAdded: import statements that disappeared /
 *   appeared as written; codeChanged: loose module-level code differs.
 */
function moduleChange(before, after, traits) {
    const was = providedNames(before.fileEntry, traits);
    const is = providedNames(after.fileEntry, traits);
    const removedNames = is.open ? [] : [...was.names].filter(name => !is.names.has(name)).sort();
    const statementsOf = side => moduleStatements(side.root, side.fileEntry && side.fileEntry.symbols,
        side.fileEntry && side.fileEntry.exportDetails, side.fileEntry && side.fileEntry.importDetails);
    const beforeStatements = statementsOf(before);
    const afterStatements = statementsOf(after);
    const addedCode = removedFrom(afterStatements.code, beforeStatements.code);
    const changedCodeLines = addedCode.map(key => afterStatements.sites.get(key)).filter(Boolean).sort((a, b) => a - b);
    const locals = entry => new Set(((entry && entry.importBindings) || [])
        .filter(binding => binding.lexicalScopeStartLine == null).map(binding => binding.alias || binding.name));
    const hadLocals = locals(before.fileEntry);
    const hasLocals = locals(after.fileEntry);
    const explicit = entry => new Set(((entry && entry.exportDetails) || [])
        .filter(detail => detail && detail.name && detail.name !== '*')
        .map(detail => (detail.type === 'default' ? 'default' : detail.alias || detail.name)));
    const exported = explicit(before.fileEntry);
    // Traversal order can differ between revisions. IDs are meaningful
    // only within this comparison and must be shared by both walks.
    const scopeIds = new Map();
    return {
        removedNames,
        checkingChanged: checkingContext(before.root, traits, scopeIds) !== checkingContext(after.root, traits, scopeIds) &&
            !(traits.callExpressionSyntax === 'python' && require('./python-body-proof').typeComment(before.root, after.root)),
        removedExports: removedNames.filter(name => exported.has(name)),
        // The module passed on everything another module exports, and no
        // longer does: which names that took away is not written here.
        starExportRemoved: was.open && !is.open,
        removedBindings: [...hadLocals].filter(name => !hasLocals.has(name)).sort(),
        // Local names that are still imported, from somewhere else or as
        // something else: every use of the name in the file now means it.
        reboundBindings: [...hasLocals].filter(name => hadLocals.has(name) &&
            sourcesOf(before.fileEntry).get(name) !== sourcesOf(after.fileEntry).get(name)).sort(),
        // Modules the file imported or included, binding no name, and no
        // longer does: they were there for what importing them does.
        removedBareImports: removedFrom(
            [...new Set((before.fileEntry && before.fileEntry.imports) || [])],
            [...new Set((after.fileEntry && after.fileEntry.imports) || [])])
            .filter(module => !((before.fileEntry && before.fileEntry.importBindings) || [])
                .some(binding => binding.module === module)).sort(),
        importsRemoved: removedFrom(beforeStatements.imports, afterStatements.imports).length,
        importsAdded: removedFrom(afterStatements.imports, beforeStatements.imports).length,
        addedBindings: [...hasLocals].filter(name => !hadLocals.has(name)).sort(),
        codeChanged: addedCode.length > 0 || removedFrom(beforeStatements.code, afterStatements.code).length > 0,
        ...(changedCodeLines.length && { codeLine: changedCodeLines[0] }),
    };
}

function parseRevision(content, language) {
    const parser = getParser(language);
    if (!parser || content == null) return null;
    try { return safeParse(parser, content).rootNode; } catch { return null; }
}

module.exports = {
    callableContract, classifyChange, baseCounterpart, parseRevision,
    declaresPlainReturn, declaresNever, moduleStatements, providedNames, moduleChange,
    bindingTargets, identifiersOf, callableNodeOf, rangeOf, addedLocalCallRisks,
};
