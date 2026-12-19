'use strict';

const { sameNode } = require('../languages/utils');
const field = (node, key) => node?.childForFieldName(key);
const only = n => n?.namedChildCount === 1 ? n.firstNamedChild : null;
const plain = (n, ...parts) => n?.childCount === parts.length && n.children.every((c, i) =>
    typeof parts[i] === 'string' ? c.text === parts[i] : !!parts[i] && sameNode(c, parts[i]));

// Match guards borrow the pattern binding. Do not move an arbitrary
// predicate into one. Equality borrows both values, with no new place,
// mutable access, conversion, or effect on the guard's success path.
function branch(pattern, source, check, block) {
    const binding = pattern?.lastNamedChild;
    const left = field(check, 'left'), right = field(check, 'right');
    if (pattern?.type !== 'tuple_struct_pattern' || !plain(pattern, 'Some', '(', binding, ')') ||
        binding?.type !== 'identifier' || check?.type !== 'binary_expression' ||
        !['==', '!='].includes(field(check, 'operator')?.text) || left.type !== 'identifier' ||
        right.type !== 'identifier' || binding.text !== left.text || left.text === right.text ||
        !plain(check, left, field(check, 'operator'), right)) return;
    const fn = field(source, 'function'), place = field(fn, 'value'), member = field(place, 'field');
    if (source?.type !== 'call_expression' || !plain(source, fn, '()') ||
        !plain(fn, place, '.', 'take') || !plain(place, 'self', '.', member) ||
        member?.type !== 'field_identifier' || block?.type !== 'block') return;
    const statements = block.namedChildren;
    const end = only(statements.at(-1));
    if (statements.length > 12 || !['break_expression', 'return_expression'].includes(end?.type) ||
        !statements.every(s => s.type === 'expression_statement' && plain(s, only(s), ';'))) return;
    return { member: member.text, key: JSON.stringify([pattern.text, source.text, check.text, statements.map(s => s.text)]) };
}

function nested(pattern, source, block) {
    const stmt = only(block), test = only(stmt);
    if (!plain(block, '{', stmt, '}') || !plain(stmt, test) || test?.type !== 'if_expression' ||
        !plain(test, 'if', field(test, 'condition'), field(test, 'consequence'))) return;
    return branch(pattern, source, field(test, 'condition'), field(test, 'consequence'));
}

function read(node, original) {
    if (node.type === 'if_expression') {
        const test = field(node, 'condition'), block = field(node, 'consequence');
        if (test?.type === 'let_condition' && plain(node, 'if', test, block) &&
            plain(test, 'let', field(test, 'pattern'), '=', field(test, 'value'))) {
            return nested(field(test, 'pattern'), field(test, 'value'), block);
        }
        return;
    }
    if (node.type !== 'match_expression') return;
    const source = field(node, 'value'), arms = field(node, 'body');
    const [first, second] = arms.namedChildren;
    if (!plain(node, 'match', source, arms) || !plain(arms, '{', first, second, '}')) return;
    const guarded = plain(second, '_', '=>', '{}');
    // Never introduce a name. Even a generated constant can shadow
    // None and make an otherwise identical match ill-typed.
    if (!guarded && (!original || !plain(first, 'None', '=>', '{}'))) return;
    const arm = guarded ? first : second;
    const pattern = field(arm, 'pattern'), block = field(arm, 'value');
    if (!plain(arm, pattern, '=>', block)) return;
    if (!guarded) return nested(only(pattern), source, block);
    const check = field(pattern, 'condition'), some = pattern.firstNamedChild;
    if (plain(pattern, some, 'if', check)) return branch(some, source, check, block);
}

// Require an owned Option, not a match on a reference or a temporary
// whose borrow or destructor scope could change. Compare the entire file,
// allowing the same rewrite in sibling methods but no other change.
function sameGuards(before, after) {
    const prior = before.tree.rootNode, root = after.tree.rootNode;
    if (prior.hasError || root.hasError || Math.max(prior.endIndex, root.endIndex) > 128 * 1024) return false;
    const impl = after.parent?.parent;
    if (impl?.type !== 'impl_item' || field(impl, 'trait') || impl.parent.type !== 'source_file') return false;
    const type = field(impl, 'type');
    const owner = type?.type === 'generic_type' ? field(type, 'type') : type;
    if (owner?.type !== 'type_identifier') return false;
    const records = root.namedChildren.filter(n => n.type === 'struct_item' && field(n, 'name')?.text === owner.text);
    if (records.length !== 1) return false;
    const options = new Set();
    for (const f of field(records[0], 'body')?.namedChildren || []) {
        const t = field(f, 'type');
        if (f.type === 'field_declaration' && t?.type === 'generic_type' && field(t, 'type')?.text === 'Option') {
            options.add(field(f, 'name').text);
        }
    }
    // A module-level macro can define its own Option or Some, including
    // an irrefutable tuple struct. Imports can supply a shadow via a path.
    if (!options.size || root.namedChildren.some(n =>
        ['macro_definition', 'macro_invocation', 'expression_statement'].includes(n.type)) ||
        root.descendantsOfType(['use_wildcard', 'use_as_clause']).length ||
        root.descendantsOfType(['identifier', 'type_identifier']).some(n =>
            ['Option', 'Some', 'None'].includes(n.text.startsWith('r#') ? n.text.slice(2) : n.text) &&
            (n.parent.type === 'use_declaration' || n.parent.type === 'use_list' ||
            n.parent.type === 'scoped_identifier' ||
            sameNode(n, field(n.parent, 'name'))))) return false;
    let budget = 2048, proved = false;
    function compare(a, b, method, depth = 0) {
        if (--budget < 0 || depth > 32) return false;
        if (a.text === b.text && a.type === b.type) return true;
        if (method && a.parent.type === 'expression_statement' && b.parent.type === 'expression_statement' &&
            a.parent.parent.type === 'block' && b.parent.parent.type === 'block') {
            const x = read(a, true), y = read(b, false);
            if (x && y && x.key === y.key && options.has(y.member)) {
                if (sameNode(method, after)) proved = true;
                return true;
            }
        }
        if (a.type !== b.type || !b.childCount || b.childCount !== a.childCount || b.childCount > budget ||
            !['source_file', 'impl_item', 'declaration_list', 'function_item', 'block', 'expression_statement',
                'while_expression', 'loop_expression', 'match_expression', 'match_block', 'match_arm'].includes(b.type)) return false;
        if (b.type === 'function_item') {
            if (method || !sameNode(b.parent.parent, impl) || (sameNode(b, after) && !sameNode(a, before)) ||
                field(b, 'body').descendantsOfType(['use_declaration', 'function_item', 'macro_definition', 'attribute_item']).length) return false;
            method = b;
        }
        const old = a.children;
        return b.children.every((n, i) => compare(old[i], n, method, depth + 1));
    }
    return compare(prior, root, null) && proved;
}

module.exports = { sameGuards };
