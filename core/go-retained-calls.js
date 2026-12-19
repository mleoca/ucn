/**
 * A shared input can put a whole Go function into review. Settle the
 * unchanged calls only for complete AST edits with a known binding and
 * the same argument types. Every proof must account for the entire body.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sameNode } = require('../languages/utils');
const { goFileConstraint, goSamePackage } = require('./go-packages');
const { members, receiver, struct } = require('./go-missing-member');

const field = (node, key) => node?.childForFieldName(key);
const body = node => field(node, 'body');
const name = node => node?.type === 'identifier' && node.text !== '_' ? node.text : null;
const only = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;
const operator = node => field(node, 'operator')?.text;
const contains = (node, id) => node.descendantsOfType(['identifier', 'type_identifier', 'package_identifier']).some(n => n.text === id);
const strings = ['interpreted_string_literal', 'raw_string_literal'];
const ordinary = new Set(['call-interface-unverified', 'argument-compatibility-unverified',
    'possible-dispatch', 'call-requirements-unverified']);

// Replace complete disjoint nodes, never a spelling inside another token.
function substitute(parent, edits) {
    const source = parent.text;
    let left = 0, out = '';
    for (const [node, text] of edits) {
        const offset = node.startIndex - parent.startIndex;
        if (offset < left) return null;
        out += source.slice(left, offset) + text;
        left = node.endIndex - parent.startIndex;
    }
    return out + source.slice(left);
}

function sameAround(a, b, x, y, start = x, target = y) {
    return a.text.slice(0, start.startIndex - a.startIndex) === b.text.slice(0, target.startIndex - b.startIndex) &&
        a.text.slice(x.endIndex - a.startIndex) === b.text.slice(y.endIndex - b.startIndex);
}

// Read the nearest module in the active index, including a staged snapshot.
// The go directive is metadata. File-specific version constraints, absent
// modules and unfamiliar version spellings do not establish availability.
function declaredMinor(index, file) {
    let dir = path.dirname(file);
    while (dir === index.root || dir.startsWith(index.root + path.sep)) {
        const manifest = path.join(dir, 'go.mod');
        try {
            const info = fs.lstatSync(manifest, { throwIfNoEntry: false });
            if (info) {
                if (!info.isFile() || info.size > 256 * 1024) return 0;
                for (const line of fs.readFileSync(manifest, 'utf8').split('\n')) {
                    const words = line.trim().split(/\s+/);
                    if (words[0] !== 'go') continue;
                    const [major, minor] = (words[1] || '').split('.');
                    return major === '1' ? Number(minor) : 0;
                }
                return 0;
            }
        } catch { return 0; }
        if (dir === index.root || path.dirname(dir) === dir) break;
        dir = path.dirname(dir);
    }
    return 0;
}

// A simple import is usable only if the function never binds its local
// name. A selector with the right spelling is insufficient on its own.
function imports(fn, module) {
    const id = module.split('/').at(-1);
    return fn.parent.descendantsOfType('import_spec').some(spec => !field(spec, 'name') &&
        field(spec, 'path')?.text === '"' + module + '"') &&
        fn.descendantsOfType(['identifier', 'type_identifier']).every(n =>
            n.text !== id || (n.parent.type === 'selector_expression' && sameNode(field(n.parent, 'operand'), n)));
}

function select(node, pkg, method) {
    return node?.type === 'selector_expression' && name(field(node, 'operand')) === pkg &&
        field(node, 'field')?.text === method;
}

function call(node, pkg, method) {
    return node?.type === 'call_expression' && select(field(node, 'function'), pkg, method);
}

// An adjacent copy of the same scoped if check remains. Only string
// literals may differ, so no enclosing local or import loses its final use.
function removedCheck(a, b) {
    const left = body(a).namedChildren, right = body(b).namedChildren;
    if (left.length !== right.length + 1) return false;
    let i = 0;
    while (i < right.length && left[i].text === right[i].text) i++;
    const removed = left[i];
    if (removed.type !== 'if_statement' || field(removed, 'alternative') ||
        removed.descendantsOfType(['comment', 'labeled_statement', 'goto_statement']).length) return false;
    const shape = n => substitute(n, n.descendantsOfType(strings).map(lit => [lit, '""']));
    if (![left[i - 1], left[i + 1]].some(n => n?.type === 'if_statement' && shape(n) === shape(removed))) return false;
    return right.every((n, k) => n.text === left[k < i ? k : k + 1].text);
}

const moved = new Map([
    ['TempDir', ['os', 'MkdirTemp']], ['TempFile', ['os', 'CreateTemp']],
    ['ReadFile', ['os', 'ReadFile']], ['WriteFile', ['os', 'WriteFile']],
    ['ReadAll', ['io', 'ReadAll']], ['NopCloser', ['io', 'NopCloser']],
]);

// These standard library replacements have the same parameter and result
// types. ReadDir deliberately does not. Do not elide a remaining ioutil use.
function libraryMove(a, b, oldImports, newImports) {
    if (!imports(a, 'io/ioutil') || JSON.stringify(oldImports.filter(p => p !== '"io/ioutil"')) !== JSON.stringify(newImports) ||
        newImports.includes('"io/ioutil"') || contains(b.parent, 'ioutil')) return false;
    const edits = [];
    for (const callee of a.descendantsOfType('selector_expression')) {
        if (name(field(callee, 'operand')) !== 'ioutil') continue;
        const to = moved.get(field(callee, 'field')?.text);
        if (!to || !imports(b, to[0]) || !sameNode(field(callee.parent, 'function'), callee)) return false;
        edits.push([callee, to.join('.')]);
    }
    return edits.length > 0 && substitute(a, edits) === b.text;
}

// Reject declarations and writes, including those in nested blocks. A
// replacement can remove a shadow's only use or leave a new range variable
// written but never read. Admit only known value positions for these names.
function readsOnly(block, names) {
    const seen = new Set();
    for (const n of block.descendantsOfType('identifier')) {
        if (!names.includes(n.text)) continue;
        const parent = n.parent;
        if (!['argument_list', 'index_expression', 'binary_expression', 'selector_expression'].includes(parent.type) &&
            !(parent.type === 'expression_list' && (parent.parent.type === 'return_statement' ||
                sameNode(parent, field(parent.parent, 'right'))))) return false;
        seen.add(n.text);
    }
    return names.every(id => seen.has(id));
}

// strings.CutPrefix/Suffix returns (string, bool). Both bound names
// must be fresh in the whole if, including the else branch.
function cut(a, b, old, next) {
    const assign = field(next, 'initializer');
    if (field(old, 'initializer') || assign?.type !== 'short_var_declaration') return false;
    const ids = field(assign, 'left').namedChildren.map(name);
    if (ids.length !== 2 || !ids[0] || !ids[1] || ids[0] === ids[1] || ids.some(id => contains(old, id)) ||
        name(field(next, 'condition')) !== ids[1]) return false;
    const was = field(old, 'condition'), now = only(field(assign, 'right'));
    const side = ['Prefix', 'Suffix'].find(s => call(was, 'strings', 'Has' + s) && call(now, 'strings', 'Cut' + s));
    if (!side || !imports(a, 'strings') || !imports(b, 'strings')) return false;
    const args = field(was, 'arguments');
    if (field(now, 'arguments').text !== args.text || args.namedChildCount !== 2 ||
        !args.namedChildren.every(n => name(n) || strings.includes(n.type))) return false;
    const block = field(old, 'consequence');
    if (!readsOnly(block, args.namedChildren.map(name).filter(Boolean))) return false;
    // A standalone call may discard its result. A standalone variable
    // cannot. Require a value slot, never a statement, go or defer site.
    const replacements = block.descendantsOfType('call_expression').filter(n =>
        ['index_expression', 'argument_list', 'expression_list'].includes(n.parent.type) &&
        call(n, 'strings', 'Trim' + side) && field(n, 'arguments').text === args.text);
    return replacements.length > 0 && substitute(block, replacements.map(n => [n, ids[0]])) ===
        field(next, 'consequence').text &&
        sameAround(a, b, block, field(next, 'consequence'), old, next);
}

// The induction variable goes away entirely. The enclosing benchmark or
// subbenchmark must bind the tester directly as *testing.B.
function benchmark(a, b, old, next, id, first, condition) {
    const test = next.firstNamedChild;
    const receiver = name(field(field(test, 'function'), 'operand'));
    if (!receiver || !call(test, receiver, 'Loop') || field(test, 'arguments').namedChildCount ||
        first.text !== '0' || operator(condition) !== '<' || !select(field(condition, 'right'), receiver, 'N') ||
        body(old).text !== body(next).text || contains(body(old), id) || !imports(b, 'testing')) return false;
    let owner = next;
    while (owner && !['function_declaration', 'func_literal'].includes(owner.type)) owner = owner.parent;
    if (!owner || !field(owner, 'parameters').namedChildren.some(p =>
        name(field(p, 'name')) === receiver && field(p, 'type')?.text === '*testing.B')) return false;
    if (body(owner).descendantsOfType('identifier').some(n => n.text === receiver &&
        !['selector_expression', 'argument_list'].includes(n.parent.type))) return false;
    if (sameAround(a, b, old, next)) return true;
    let reset = old.previousNamedSibling, target = next;
    if (reset?.type === 'expression_statement' && call(only(reset), receiver, 'ReportAllocs') &&
        reset.text === next.previousNamedSibling?.text) {
        target = next.previousNamedSibling;
        reset = reset.previousNamedSibling;
    }
    return reset?.type === 'expression_statement' && call(only(reset), receiver, 'ResetTimer') &&
        !field(only(reset), 'arguments').namedChildCount && sameAround(a, b, old, next, reset, target);
}

function backwards(index, a, b, old, next, id, first, condition) {
    const range = next.firstNamedChild;
    if (range.type !== 'range_clause' || range.child(1)?.type !== ':=' || field(range, 'left')?.namedChildCount !== 2 ||
        name(field(range, 'left').firstNamedChild) !== id || !call(field(range, 'right'), 'slices', 'Backward') ||
        !imports(b, 'slices') || operator(condition) !== '>=' || field(condition, 'right')?.text !== '0' ||
        operator(first) !== '-' || field(first, 'right')?.text !== '1' || !sameAround(a, b, old, next)) return false;
    const len = field(first, 'left');
    const item = name(field(range, 'left').lastNamedChild);
    const collection = name(only(field(len, 'arguments')));
    if (!item || !collection || item === id || contains(old, item) || index.symbols.has('len') ||
        name(field(len, 'function')) !== 'len' || name(only(field(field(range, 'right'), 'arguments'))) !== collection) return false;
    const param = [field(a, 'receiver'), field(a, 'parameters')].flatMap(list => list?.namedChildren || [])
        .find(p => name(field(p, 'name')) === collection);
    const type = field(param, 'type');
    if (!type || !(type.type === 'slice_type' || (type.type === 'type_identifier' &&
        a.parent.namedChildren.some(n => n.type === 'type_declaration' && field(only(n), 'name')?.text === type.text &&
            field(only(n), 'type')?.type === 'slice_type')))) return false;
    if (a.descendantsOfType('identifier').some(n =>
        (n.text === 'len' && n.parent.type !== 'call_expression') ||
        (n.text === collection && !sameNode(n.parent, param) &&
            !['argument_list', 'index_expression', 'selector_expression'].includes(n.parent.type)))) return false;
    const uses = body(old).descendantsOfType('index_expression').filter(n =>
        name(field(n, 'operand')) === collection && name(field(n, 'index')) === id);
    // The old loop header used i. The new one declares it, so it
    // must still have a real read in the body and no competing binding.
    const retained = body(next).descendantsOfType('identifier').filter(n => n.text === id);
    return uses.length > 0 && retained.length > 0 && readsOnly(body(next), [item]) &&
        retained.every(n => ['argument_list', 'index_expression', 'binary_expression'].includes(n.parent.type)) &&
        substitute(body(old), uses.map(n => [n, item])) === body(next).text;
}

function loop(index, a, b, old, next, version) {
    const clause = old.firstNamedChild;
    if (clause.type !== 'for_clause') return false;
    const init = field(clause, 'initializer'), condition = field(clause, 'condition'), step = field(clause, 'update');
    const first = only(field(init, 'right')), id = name(only(field(init, 'left')));
    if (!id || !first || init.type !== 'short_var_declaration' || name(field(condition, 'left')) !== id ||
        name(only(step)) !== id) return false;
    if (step.type === 'inc_statement' && version >= 24) return benchmark(a, b, old, next, id, first, condition);
    return step.type === 'dec_statement' && version >= 23 && backwards(index, a, b, old, next, id, first, condition);
}

// len and cap of a slice parameter have the nonconstant type int. Adding
// a small untyped integer preserves it even when the value feeds another
// call. Keep the whole initializer and its binding in view (fix #712).
function adjustedSize(index, before, after) {
    const initializer = fn => {
        const decl = body(fn).firstNamedChild;
        if (decl?.type !== 'short_var_declaration' || !name(only(field(decl, 'left')))) return;
        const value = only(field(decl, 'right'));
        let call = value;
        if (value?.type === 'binary_expression') {
            const offset = field(value, 'right');
            if (!['+', '-'].includes(operator(value)) || value.childCount !== 3 ||
                offset?.type !== 'int_literal' || !/^(?:0|[1-9][0-9]{0,8})$/.test(offset.text)) return;
            call = field(value, 'left');
        }
        if (call?.type !== 'call_expression') return;
        const builtin = name(field(call, 'function')), arg = name(only(field(call, 'arguments')));
        if (['len', 'cap'].includes(builtin) && arg) return { value, call, builtin, arg };
    };
    const a = initializer(before), b = initializer(after);
    if (!a || !b || a.value.text === b.value.text || a.call.text !== b.call.text ||
        !sameAround(before.parent, after.parent, a.value, b.value) ||
        !index?.symbols || index.symbols.has(b.builtin)) return false;
    const params = field(after, 'parameters');
    if (!params?.namedChildren.some(p => p.type === 'parameter_declaration' &&
        field(p, 'type')?.type === 'slice_type' && p.childrenForFieldName('name').some(n => name(n) === b.arg))) return false;
    // Neither a package declaration nor a local, receiver or import can
    // replace the builtin. Refuse an incomplete source inventory as well.
    if (after.descendantsOfType(['identifier', 'type_identifier']).some(n =>
        n.text === b.builtin && !sameNode(n, field(b.call, 'function'))) ||
        after.parent.descendantsOfType('import_spec').some(s => ['.', b.builtin].includes(field(s, 'name')?.text))) return false;
    const source = require('./source-universe').universe(index);
    return !source.opaque.length && !source.textOnly.length;
}

// A discarded Buffer.WriteString(fmt.Sprintf(...)) can forward the same
// argument list to fmt.Fprintf. A WriteString method alone does not prove
// io.Writer. Require a pointer allocated in this block and reject rebindings.
function bufferWrites(a, b) {
    if (!imports(a, 'fmt') || !imports(a, 'bytes')) return false;
    for (const decl of body(a).namedChildren) {
        if (decl.type !== 'short_var_declaration') continue;
        const id = name(only(field(decl, 'left')));
        if (!id || only(field(decl, 'right'))?.text !== 'new(bytes.Buffer)') continue;
        const edits = [];
        for (const n of a.descendantsOfType(['identifier', 'type_identifier'])) {
            if (n.text !== id || sameNode(n, only(field(decl, 'left')))) continue;
            if (n.startIndex < decl.endIndex ||
                !['argument_list', 'selector_expression'].includes(n.parent.type)) return false;
            const outer = n.parent.parent;
            if (!call(outer, id, 'WriteString') || outer.parent.type !== 'expression_statement') continue;
            const inner = only(field(outer, 'arguments'));
            if (call(inner, 'fmt', 'Sprintf') && strings.includes(field(inner, 'arguments').firstNamedChild?.type)) {
                edits.push([outer, 'fmt.Fprintf(' + id + ', ' + field(inner, 'arguments').text.slice(1)]);
            }
        }
        if (edits.length && substitute(a, edits) === b.text) return true;
    }
    return false;
}

// Prove a type-preserving negation inside an if. Comparisons keep both
// operands. Swapping the connective preserves the types of its operands,
// including user-defined boolean types. This does not claim equal runtime
// behavior (in particular, floating point comparisons can involve NaN).
function samePredicate(a, b, invert = false, depth = 0) {
    if (!a || !b || depth > 32) return false;
    const next = (l, r, flip = invert) => samePredicate(l, r, flip, depth + 1);
    if (!invert && a.text === b.text) return true;
    if (a.type === 'parenthesized_expression') return next(only(a), b);
    if (b.type === 'parenthesized_expression') return next(a, only(b));
    if (operator(a) === '!') return next(field(a, 'operand'), b, !invert);
    if (operator(b) === '!') return next(a, field(b, 'operand'), !invert);
    if (a.type !== 'binary_expression' || b.type !== 'binary_expression') return false;
    const op = operator(a), target = operator(b);
    if (op === '&&' || op === '||') {
        return target === (invert ? (op === '&&' ? '||' : '&&') : op) &&
            next(field(a, 'left'), field(b, 'left')) && next(field(a, 'right'), field(b, 'right'));
    }
    if (!invert || field(a, 'left').text !== field(b, 'left').text ||
        field(a, 'right').text !== field(b, 'right').text) return false;
    return ({ '==': '!=', '!=': '==', '>': '<=', '<=': '>', '<': '>=', '>=': '<' })[op] === target ||
        (op === '>' && target === '==' && field(a, 'right').text === '0' &&
         name(field(field(a, 'left'), 'function')) === 'len');
}

// An extra string predicate may reuse the expression already passed
// as one of two arguments to a strings predicate at the same scope.
function extendedPredicate(a, b, old, now) {
    if (operator(now) !== '||' || field(now, 'left').text !== old.text || !imports(a, 'strings')) return false;
    const prev = operator(old) === '||' ? field(old, 'right') : old, extra = field(now, 'right');
    const predicate = n => ['Contains', 'HasPrefix', 'HasSuffix'].some(key => call(n, 'strings', key));
    if (!predicate(prev) || !predicate(extra)) return false;
    const prior = field(prev, 'arguments'), args = field(extra, 'arguments');
    // A comment beside a two-result call is not a second argument.
    if (prior.namedChildCount !== 2 || args.namedChildCount !== 2 ||
        [...prior.namedChildren, ...args.namedChildren].some(n => n.type === 'comment') ||
        prior.firstNamedChild.text !== args.firstNamedChild.text || !plainString(args.lastNamedChild)) return false;
    const left = old.parent, right = now.parent;
    const start = node => field(node, 'consequence').namedChildren.find(n => n.type !== 'comment');
    const x = start(left), y = start(right);
    return x && y && sameAround(a, b, x, y, old, now) && x.text === y.text;
}

function plainString(n) {
    return n.type === 'interpreted_string_literal' && !['\\', '\0', '\ufeff', '\ufffd'].some(c => n.text.includes(c));
}

// A rewrite can expose a repeated term or conflicting comparisons to
// go vet (e.g. ok && !!ok -> ok && ok). Check each entire logical chain.
function distinctTerms(node, group, seen, depth = 0) {
    if (!node || depth > 32) return false;
    if (node.type === 'parenthesized_expression') return distinctTerms(only(node), group, seen, depth + 1);
    const op = operator(node);
    if (group && op !== group) {
        // Vet also matches reversed comparisons (x != 1 || 2 != x).
        const parts = op === (group === '||' ? '!=' : '==') ? [field(node, 'left'), field(node, 'right')] : [node];
        for (const part of parts) {
            const pending = [part], tokens = [];
            while (pending.length) {
                const n = pending.pop();
                if (n.type === 'comment') continue;
                if (n.childCount) pending.push(...n.children);
                else if (n.type !== '(' && n.type !== ')') tokens.push(n.text);
            }
            const key = JSON.stringify(tokens);
            if (seen.has(key)) return false;
            seen.add(key);
        }
    }
    if (op === '!') return distinctTerms(field(node, 'operand'), null, null, depth + 1);
    if (op !== '&&' && op !== '||') return true;
    const terms = op === group ? seen : new Set();
    return distinctTerms(field(node, 'left'), op, terms, depth + 1) &&
        distinctTerms(field(node, 'right'), op, terms, depth + 1);
}

// The Go scanner inserts a semicolon after a completed operand, even
// when the newline was inside a block comment. Tree-sitter can accept
// that gap, and also accepts more whitespace than Go. Check the gaps
// between real tokens, keeping comments and literal contents separate.
const continuation = new Set(['(', '[', '{', ',', ':', '!', '&&', '||', '==', '!=', '<', '>', '<=', '>=']);
function validLayout(node, expression = false) {
    const source = node.text;
    if (['\0', '\ufeff', '\ufffd'].some(c => source.includes(c))) return false;
    const pending = [node];
    let cursor = 0, prior;
    while (pending.length) {
        const n = pending.pop();
        if (n.childCount && !strings.includes(n.type) && !['rune_literal', 'comment'].includes(n.type)) {
            for (let i = n.childCount - 1; i >= 0; i--) pending.push(n.child(i));
            continue;
        }
        const start = n.startIndex - node.startIndex;
        for (; cursor < start; cursor++) if (!' \t\r\n'.includes(source[cursor])) return false;
        cursor = n.endIndex - node.startIndex;
        if (n.type === 'comment') {
            if (['+build', '//go:', '//line ', '/*line '].some(tag => n.text.includes(tag))) return false;
            continue;
        }
        if (expression && prior && prior.endPosition.row < n.startPosition.row && !continuation.has(prior.type)) return false;
        prior = n;
    }
    if (node.type === 'source_file') while (cursor < source.length && ' \t\r\n'.includes(source[cursor])) cursor++;
    return cursor === source.length;
}

function conditionFits(stmt) {
    const condition = field(stmt, 'condition');
    return condition.endPosition.row === field(stmt, 'consequence').startPosition.row && validLayout(condition, true);
}

function conditionEdit(a, b) {
    const x = a.descendantsOfType('if_statement'), y = b.descendantsOfType('if_statement');
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) {
        const old = field(x[i], 'condition'), now = field(y[i], 'condition');
        if (old.text === now.text) continue;
        if (!conditionFits(y[i])) return false;
        return (sameAround(a, b, old, now) && samePredicate(old, now) && distinctTerms(now)) || extendedPredicate(a, b, old, now);
    }
    return false;
}

// A slice of unnamed records can gain rows with the same keyed or
// positional fields and values as an existing row, modulo string data.
// Keep every nonliteral row byte-identical and in order. In particular,
// never drop a read, change an argument, or infer a type from a key.
function rowShape(row) {
    const record = only(row);
    if (row.type !== 'literal_element' || record?.type !== 'literal_value') return;
    const edits = [];
    for (const cell of record.namedChildren) {
        const value = only(cell.type === 'keyed_element' ? field(cell, 'value') : cell);
        if (!value) return;
        if (value.type === 'int_literal') continue;
        if (plainString(value)) edits.push([value, '""']);
        else if (value.type === 'composite_literal' && field(value, 'type').text === '[]string') {
            for (const child of body(value).namedChildren) {
                const item = only(child);
                if (child.type !== 'literal_element' || !item || !plainString(item)) return;
                edits.push([item, '""']);
            }
        } else return;
    }
    if (edits.length) return substitute(row, edits);
}

function table(fn) {
    const decl = body(fn).firstNamedChild, value = only(field(decl, 'right'));
    if (decl?.type === 'short_var_declaration' && value?.type === 'composite_literal' &&
        field(field(value, 'type'), 'element')?.type === 'struct_type' &&
        field(value, 'type').type === 'slice_type') return body(value);
}

function tableEdit(a, b) {
    const x = table(a), y = table(b);
    if (!x || !y || !sameAround(a, b, x, y) || !validLayout(y, true)) return false;
    const rows = value => value.namedChildren.filter(n => n.type !== 'comment');
    const before = rows(x), after = rows(y);
    const entries = y.children.slice(1, -1).filter(n => n.type !== 'comment');
    if (!entries.every((n, i) => n.type === (i % 2 ? ',' : 'literal_element'))) return false;
    // A positional insertion can collide with a later explicit index,
    // even when that indexed row itself was left unchanged.
    if (after.length <= before.length || after.some(row => row.type !== 'literal_element')) return false;
    const signatures = before.map(rowShape), known = new Set(signatures.filter(Boolean));
    let i = 0;
    for (const row of after) {
        if (row.text === before[i]?.text) { i++; continue; }
        const shape = rowShape(row);
        if (!known.has(shape)) return false;
        if (shape === signatures[i]) i++;
    }
    return i === before.length;
}

// Builtin names are ordinary bindings in Go. Check package declarations
// and file imports. A package can declare a name unrelated to its path.
// Such a binding in the unchanged header must have a qualified use.
function builtins(index, file, fn, ids) {
    if (!index?.files?.has(file) || goFileConstraint(index, file) ||
        // A method's name belongs to its receiver, never the package.
        ids.some(id => index.symbols.get(id)?.some(d => d.file && !(d.type === 'function' && d.className) &&
            (goSamePackage(index, file, d.file) || goSamePackage(index, d.file, file))))) return false;
    const source = require('./source-universe').universe(index);
    if (source.opaque.length || source.textOnly.length) return false;
    const memo = index._opMemo?.('goFileBindings', () => new WeakMap());
    let names = memo?.get(fn.tree);
    if (!names) {
        names = new Set(fn.parent.descendantsOfType(['import_spec', 'package_identifier', 'selector_expression'])
            .map(n => n.type === 'import_spec' ? field(n, 'name')?.text :
                n.type === 'selector_expression' ? name(field(n, 'operand')) : n.text));
        memo?.set(fn.tree, names);
    }
    return !names.has('.') && !ids.some(id => names.has(id));
}

// A new import creates a file binding and can conflict with a sibling
// declaration. Apart from documentation, the rest of the file must be
// unchanged after removing one complete import line and the edited owner.
function addedLibrary(index, file, a, b, pkg) {
    if (!imports(b, pkg) || contains(a.parent, pkg) || !validLayout(b.parent) ||
        !builtins(index, file, a, [pkg])) return false;
    const spec = b.parent.descendantsOfType('import_spec').find(s => s.text === '"' + pkg + '"');
    if (spec?.parent.type !== 'import_spec_list') return false;
    const group = spec.parent.parent, text = group.text;
    const start = text.lastIndexOf('\n', spec.startIndex - group.startIndex) + 1;
    const end = text.indexOf('\n', spec.endIndex - group.startIndex);
    if (end < 0 || text.slice(start, end).trim() !== spec.text) return false;
    const rest = fn => fn.parent.namedChildren.filter(n => n.type !== 'comment' && !sameNode(n, fn))
        .map(n => sameNode(fn, b) && sameNode(n, group) ? text.slice(0, start) + text.slice(end + 1) : n.text);
    return JSON.stringify(rest(a)) === JSON.stringify(rest(b));
}

// Concat may infer a *named* slice from its second operand. A later
// assignment to another named slice can then fail, even though append
// accepted the operands. Keep uses to spreads and self-appends.
function spreadResult(fn, id, first) {
    const spread = node => node.parent.type === 'variadic_argument' && node.parent.parent.type === 'argument_list';
    const append = node => {
        if (name(node) !== id) return false;
        const args = node.parent, invoke = args.parent;
        if (args.type !== 'argument_list' || !sameNode(node, args.firstNamedChild) ||
            invoke.type !== 'call_expression' || name(field(invoke, 'function')) !== 'append') return false;
        if (spread(invoke)) return true;
        const stmt = invoke.parent.parent;
        return stmt.type === 'assignment_statement' && operator(stmt) === '=' &&
            name(only(field(stmt, 'left'))) === id && sameNode(invoke, only(field(stmt, 'right')));
    };
    for (const n of fn.descendantsOfType('identifier')) {
        if (n.text !== id || sameNode(n, first) || spread(n) || append(n)) continue;
        const stmt = n.parent.parent;
        if (stmt.type !== 'assignment_statement' || !sameNode(n, only(field(stmt, 'left'))) ||
            !append(field(only(field(stmt, 'right')), 'arguments')?.firstNamedChild)) return false;
    }
    return true;
}

function concat(index, file, a, b) {
    const params = field(b, 'parameters'), last = params?.lastNamedChild;
    if (b.type !== 'function_declaration' || field(b, 'type_parameters') ||
        last?.type !== 'variadic_parameter_declaration' || !imports(b, 'slices')) return false;
    const type = field(last, 'type'), source = name(field(last, 'name'));
    // append([]byte, string...) is legal, Concat([]byte, string) isn't.
    const basic = ['string', 'int', 'bool', 'float64'].includes(type?.text);
    if (!source || (!basic && type?.type !== 'function_type')) return false;
    const calls = b.descendantsOfType('call_expression').filter(n => call(n, 'slices', 'Concat'));
    if (calls.length !== 1) return false;
    const invoke = calls[0], args = field(invoke, 'arguments'), tail = args.lastNamedChild;
    const decl = invoke.parent.parent, first = only(field(decl, 'left')), id = name(first);
    if (decl.type !== 'short_var_declaration' || decl.parent.type !== 'block' || !id ||
        args.namedChildCount !== 2 || name(args.firstNamedChild) !== source ||
        tail.type !== 'call_expression' || field(tail, 'arguments')?.text !== '()' ||
        !name(field(field(tail, 'function'), 'operand')) || contains(tail, id) ||
        decl.text !== id + ' := slices.Concat(' + source + ', ' + tail.text + ')' ||
        !validLayout(decl, true)) return false;
    const old = a.descendantsOfType('short_var_declaration').find(n =>
        n.startIndex - a.startIndex === decl.startIndex - b.startIndex);
    const copy = old?.nextNamedSibling, push = copy?.nextNamedSibling;
    if (old?.text !== id + ' := make([]' + type.text + ', len(' + source + '))' ||
        copy?.text !== 'copy(' + id + ', ' + source + ')' ||
        push?.text !== id + ' = append(' + id + ', ' + tail.text + '...)' ||
        !sameAround(a, b, push, decl, old) || !spreadResult(b, id, first)) return false;
    const fixed = ['append', 'copy', 'len', 'make'];
    if (basic) fixed.push(type.text);
    for (const n of a.descendantsOfType(['identifier', 'type_identifier'])) {
        if (n.text === source && n.startIndex < old.startIndex && n.startIndex >= body(a).startIndex) return false;
        if (fixed.includes(n.text) && n.type !== 'type_identifier' && !sameNode(n, field(n.parent, 'function'))) return false;
    }
    return declaredMinor(index, file) >= 22 && builtins(index, file, a, fixed) &&
        addedLibrary(index, file, a, b, 'slices');
}

// Standard library signatures for an inserted parse-and-return fast path.
// Only exact argument and result types are admitted. A map index in an
// expression contributes one value, never a second comma-ok result.
const libraryTypes = new Map([
    ['mime.ParseMediaType', [['string'], ['string', 'map[string]string', 'error']]],
    ['net.SplitHostPort', [['string'], ['string', 'string', 'error']]],
    ['strconv.Atoi', [['string'], ['int', 'error']]],
    ['strconv.ParseBool', [['string'], ['bool', 'error']]],
    ['strconv.Unquote', [['string'], ['string', 'error']]],
    ['strings.ToLower', [['string'], ['string']]],
    ['strings.ToUpper', [['string'], ['string']]],
    ['strings.TrimSpace', [['string'], ['string']]],
    ['slices.Contains', [['[]string', 'string'], ['bool']]],
]);

function parseGuard(index, file, a, b) {
    const [decl, guard] = body(b).namedChildren, old = body(a).firstNamedChild;
    const stmt = only(field(guard, 'consequence')), result = only(only(stmt));
    if (b.type !== 'function_declaration' || field(b, 'type_parameters') || !old ||
        decl?.type !== 'short_var_declaration' || guard?.type !== 'if_statement' || !result ||
        field(guard, 'initializer') || field(guard, 'alternative') || stmt.type !== 'return_statement' ||
        decl.endPosition.row >= guard.startPosition.row || !validLayout(decl, true) ||
        !conditionFits(guard) || !validLayout(stmt, true)) return false;
    const next = body(b).namedChildren.slice(2).find(n => n.type !== 'comment');
    if (!next || guard.endPosition.row >= next.startPosition.row ||
        !sameAround(a, b, old, next, old, decl) || old.text !== next.text) return false;
    const parse = only(field(decl, 'right')), pkg = name(field(field(parse, 'function'), 'operand'));
    // The grammar permits expressions here, but Go requires names on
    // the left of := even when only one binding is newly declared.
    const bindings = field(decl, 'left').namedChildren;
    if (bindings.some(n => n.type !== 'identifier' || !require('./go-local-edit').plainIdentifier(n.text))) return false;
    const ids = bindings.map(n => n.text);
    if (!pkg || ids.at(-1) === '_' || field(guard, 'condition').text !== ids.at(-1) + ' == nil' ||
        !addedLibrary(index, file, a, b, pkg) || !builtins(index, file, b, ['string', 'bool', 'int', 'nil'])) return false;
    const types = new Map(), pending = new Set();
    for (const p of field(b, 'parameters').namedChildren) {
        const type = (p.type === 'variadic_parameter_declaration' ? '[]' : '') + field(p, 'type')?.text;
        if (!['string', '[]string', 'int', 'bool'].includes(type)) return false;
        for (const id of p.childrenForFieldName('name')) types.set(id.text, type);
    }
    if (types.has('nil')) return false;
    function infer(node, depth = 0) {
        if (!node || depth > 12) return;
        if (name(node)) {
            pending.delete(node.text);
            return [types.get(node.text)];
        }
        if (plainString(node)) return ['string'];
        const one = n => { const out = infer(n, depth + 1); return out?.length === 1 ? out[0] : null; };
        if (node.type === 'index_expression' && one(field(node, 'operand')) === 'map[string]string' &&
            one(field(node, 'index')) === 'string') return ['string'];
        const fn = field(node, 'function'), module = name(field(fn, 'operand'));
        const signature = libraryTypes.get(fn?.text);
        if (!module || !signature || node.type !== 'call_expression' || node.childCount !== 2 ||
            !imports(b, module) || (module === 'slices' && !(declaredMinor(index, file) >= 21))) return;
        const args = field(node, 'arguments').namedChildren;
        if (args.length === signature[0].length && args.every((n, i) => one(n) === signature[0][i])) return signature[1];
    }
    const values = infer(parse);
    if (values?.at(-1) !== 'error' || values.length !== ids.length) return false;
    for (const [i, id] of ids.entries()) {
        if (id === '_') continue;
        if (types.has(id) || contains(a, id) || ['true', 'false', 'nil', 'iota'].includes(id)) return false;
        types.set(id, values[i]);
        if (i !== ids.length - 1) pending.add(id);
    }
    const answer = infer(result);
    return !pending.size && answer?.length === 1 && ['int', 'bool', 'string'].includes(answer[0]) &&
        answer[0] === field(b, 'result')?.text;
}

// Only an unconditional, package-visible slice variable establishes a
// nonconstant int result. A constant array length or import can instead
// denote another type, and test files cannot supply production bindings.
function packageSlice(index, file, id) {
    const defs = index.symbols.get(id)?.filter(d => d.file && goSamePackage(index, file, d.file));
    if (defs?.length !== 1) return false;
    const target = defs[0].file, entry = index.files.get(target);
    if (!entry?.packageName || entry.packageName !== index.files.get(file).packageName ||
        goFileConstraint(index, target) || ['_', '.'].includes(path.basename(target)[0])) return false;
    const memo = index._opMemo?.('goPackageSlices', () => new Map());
    if (memo?.has(target)) return memo.get(target).has(id);
    const names = new Set();
    memo?.set(target, names);
    try {
        const code = index._readFile(target);
        if (!code || code.length > 256 * 1024) return false;
        const root = index._getParsedTree(target, code, entry.language)?.rootNode ||
            require('./change-kinds').parseRevision(code, entry.language);
        if (!root || root.hasError || root.descendantsOfType('import_spec')
            .some(n => field(n, 'path')?.text === '"C"')) return false;
        for (const n of root.namedChildren) {
            if (n.type !== 'var_declaration') continue;
            const spec = only(n);
            if (spec?.type !== 'var_spec' || spec.childrenForFieldName('name').length !== 1) continue;
            // Reading a package variable can create an initialization cycle
            // through an indirect call or even a stored function reference.
            const slice = t => t?.type === 'slice_type' && field(t, 'element')?.type === 'type_identifier';
            const values = field(spec, 'value'), value = only(values);
            if (!values ? slice(field(spec, 'type')) : !field(spec, 'type') &&
                value?.type === 'composite_literal' && slice(field(value, 'type')) &&
                body(value).namedChildren.every(el => [...strings, 'int_literal', 'float_literal', 'rune_literal']
                    .includes(only(el)?.type))) names.add(name(field(spec, 'name')));
        }
        return names.has(id);
    } catch { return false; }
}

// A keyed int cell of the first local record table can derive its value
// from a package slice. Check its actual declaration, never the key alone.
function tableSize(index, file, a, b) {
    const x = table(a), y = table(b);
    if (!x || !y || !sameAround(a, b, x, y)) return false;
    const cells = n => n.descendantsOfType('keyed_element');
    const left = cells(x), right = cells(y);
    const i = right.findIndex((cell, j) => cell.text !== left[j]?.text);
    const cell = right[i], prior = only(field(left[i], 'value')), value = only(field(cell, 'value'));
    if (!cell || !sameNode(cell.parent?.parent?.parent, y) || prior?.type !== 'int_literal' ||
        value?.type !== 'call_expression' || substitute(a, [[prior, value.text]]) !== b.text) return false;
    const op = name(field(value, 'function')), id = name(only(field(value, 'arguments')));
    const key = name(only(field(cell, 'key'))), fields = members(field(field(y.parent, 'type'), 'element'), key);
    if (!key || fields.length !== 1 || field(fields[0], 'type')?.text !== 'int' ||
        !id || !['len', 'cap'].includes(op) || value.text !== op + '(' + id + ')') return false;
    const names = [id, op, 'int'];
    return !b.namedChildren.some(n => n.type !== 'block' && names.some(k => contains(n, k))) &&
        builtins(index, file, b, [op, 'int']) && packageSlice(index, file, id);
}

// A two-result assertion introduces a pointer of the receiver's type
// and a boolean. Matching direct pointer fields are always comparable.
// The guard must add exactly one panic with a type-checked format.
function assertedGuard(index, file, a, b) {
    const owner = receiver(b);
    if (!owner || !imports(b, 'fmt')) return false;
    const items = body(b).namedChildren.filter(n => n.type !== 'comment');
    for (let i = 1; i < items.length; i++) {
        const decl = items[i - 1], guard = items[i], check = field(guard, 'condition');
        if (decl.type !== 'short_var_declaration' || guard.type !== 'if_statement' || operator(check) !== '&&' ||
            field(guard, 'initializer') || field(guard, 'alternative') || !conditionFits(guard) ||
            decl.endPosition.row >= guard.startPosition.row) continue;
        const head = b.parent.text.slice(0, decl.endIndex - b.parent.startIndex);
        const tail = b.parent.text.slice(guard.endIndex - b.parent.startIndex);
        if (head + tail !== a.parent.text &&
            !(tail.startsWith('\n\n') && head + tail.slice(1) === a.parent.text)) continue;
        const assertion = only(field(decl, 'right')), ids = field(decl, 'left').namedChildren.map(name);
        const [other, ok] = ids;
        if (assertion?.type !== 'type_assertion_expression' || field(assertion, 'type').text !== '*' + owner.type ||
            ids.length !== 2 || !other || !ok || name(field(check, 'left')) !== ok) return false;
        const eq = field(check, 'right'), left = field(eq, 'left'), key = field(left, 'field')?.text;
        const membersOfType = members(struct(b.parent, owner.type), key);
        if (!key || key === '_' || operator(eq) !== '==' || !select(left, other, key) ||
            !select(field(eq, 'right'), owner.id, key) || membersOfType.length !== 1 ||
            field(membersOfType[0], 'type')?.type !== 'pointer_type') return false;
        const stmt = only(field(guard, 'consequence')), invoke = only(stmt);
        const fmt = only(field(invoke, 'arguments')), args = field(fmt, 'arguments'), literal = args?.firstNamedChild;
        if (stmt?.type !== 'expression_statement' || invoke?.childCount !== 2 || name(field(invoke, 'function')) !== 'panic' ||
            !call(fmt, 'fmt', 'Sprintf') || fmt.childCount !== 2 || args.namedChildCount !== 2 || !plainString(literal) ||
            literal.text.split('%').length !== 2 || !literal.text.includes('%s') || !validLayout(stmt, true)) return false;
        const param = name(args.lastNamedChild);
        if (!param || !field(b, 'parameters').namedChildren.some(p => p.type === 'parameter_declaration' &&
            field(p, 'type')?.text === 'string' && p.childrenForFieldName('name').some(n => name(n) === param))) return false;
        // A short declaration may reassign a parameter instead of creating
        // a fresh variable. A local type can hide the receiver's type too.
        return !b.descendantsOfType(['identifier', 'type_identifier']).some(n =>
            (n.startIndex < decl.startIndex && ids.includes(n.text)) ||
            (n.startIndex < guard.startIndex && n.text === 'panic' && n.parent.type !== 'call_expression') ||
            (n.startIndex < guard.startIndex && n.text === owner.type && ['type_spec', 'type_alias'].includes(n.parent.type))) &&
            builtins(index, file, b, ['panic', 'string']) && validLayout(b);
    }
    return false;
}

// An additional empty-value check inside a strings.Cut* branch can
// repeat the preceding guard's panic. Do not equate arbitrary format
// changes, shadowed names, or an added check with a new argument.
function cutGuard(a, b) {
    if (!imports(a, 'fmt') || !imports(a, 'strings')) return false;
    for (const n of b.descendantsOfType('if_statement')) {
        const init = field(n, 'initializer'), prev = n.previousNamedSibling;
        if (init?.type !== 'short_var_declaration' || prev?.type !== 'if_statement' || field(prev, 'initializer')) continue;
        const split = only(field(init, 'right'));
        if (!['Cut', 'CutPrefix', 'CutSuffix'].some(key => call(split, 'strings', key))) continue;
        const ids = field(init, 'left').namedChildren.map(name), guard = field(n, 'consequence').firstNamedChild;
        if (ids.length !== 2 || !ids[0] || guard?.type !== 'if_statement' || field(guard, 'initializer') ||
            field(guard, 'alternative') || field(guard, 'condition').text !== ids[0] + ' == ""' || !conditionFits(guard)) continue;
        const stmt = only(field(guard, 'consequence')), invoke = only(stmt);
        if (stmt?.type !== 'expression_statement' || name(field(invoke, 'function')) !== 'panic' ||
            stmt.text !== only(field(prev, 'consequence'))?.text ||
            ids.some(id => id && contains(stmt, id))) continue;
        const fmt = only(field(invoke, 'arguments')), args = field(fmt, 'arguments');
        if (!call(fmt, 'fmt', 'Sprintf') || args.namedChildCount !== 2 || !name(args.lastNamedChild)) continue;
        const simple = lit => plainString(lit) && lit.text.split('%').length === 2 && lit.text.includes('%s');
        const literal = args.firstNamedChild;
        if (!simple(literal)) continue;
        const source = b.text.slice(0, field(n, 'consequence').startIndex + 1 - b.startIndex) +
            b.text.slice(guard.endIndex - b.startIndex);
        const offset = only(field(prev, 'consequence')).startIndex + literal.startIndex - stmt.startIndex - b.startIndex;
        const old = a.descendantsOfType(strings).find(s => s.startIndex - a.startIndex === offset);
        if (old && simple(old) && substitute(a, [[old, literal.text]]) === source) return true;
    }
    return false;
}

function fileHeader(index, root) {
    const memo = index?._opMemo?.('goEditHeaders', () => new WeakMap());
    const existing = memo?.get(root.tree);
    if (existing) return existing;
    const imports = root.namedChildren.filter(n => n.type === 'import_declaration')
        .flatMap(n => n.descendantsOfType('import_spec')).map(s => s.text);
    const conditional = root.namedChildren.some(n => n.type === 'comment' &&
        (n.text.startsWith('//go:build') || n.text.startsWith('// +build') || n.text.startsWith('//+build')));
    const header = { imports, conditional };
    memo?.set(root.tree, header);
    return header;
}

function settledGoEdit(index, definition, before, after, issues) {
    if (!before || !after || before.type !== after.type || !body(before) || !body(after) ||
        before.parent?.type !== 'source_file' || after.parent?.type !== 'source_file' ||
        before.parent.hasError || after.parent.hasError || before.parent.endIndex > 256 * 1024 ||
        after.parent.endIndex > 256 * 1024 || before.endIndex - before.startIndex > 16384 ||
        after.endIndex - after.startIndex > 16384 ||
        before.text.slice(0, body(before).startIndex - before.startIndex) !==
        after.text.slice(0, body(after).startIndex - after.startIndex)) return false;
    const left = fileHeader(index, before.parent), right = fileHeader(index, after.parent);
    const prior = left.imports, current = right.imports;
    const sameImports = JSON.stringify(prior) === JSON.stringify(current);
    const stableHeader = sameImports && !left.conditional && !right.conditional;
    const unwritten = issues.every(i => i.reach === 'unwritten-line' && ordinary.has(i.reason));
    if (!sameImports && !left.conditional && !right.conditional && issues.every(i => ordinary.has(i.reason) &&
        ['unwritten-line', 'lines-replaced'].includes(i.reach)) && concat(index, definition.file, before, after)) return true;
    if (stableHeader && definition.file?.endsWith('_test.go') && issues.every(i => ordinary.has(i.reason) &&
        (!i.reach || ['unwritten-line', 'binding-facts-unread'].includes(i.reach))) &&
        require('./go-test-extension').testExtension(index, definition.file, before, after,
            { builtins, imports, validLayout, plainString, call, substitute })) return true;
    if (stableHeader && unwritten && tableSize(index, definition.file, before, after)) return true;
    if (stableHeader && issues.every(i => (ordinary.has(i.reason) && ['unwritten-line', 'lines-replaced'].includes(i.reach)) ||
            (i.reach === 'unwritten-line' && ['single-owner', 'uncertain-receiver'].includes(i.reason))) &&
        (conditionEdit(before, after) || bufferWrites(before, after) ||
            tableEdit(before, after) || cutGuard(before, after)) && validLayout(after)) return true;
    if (stableHeader && issues.every(i => (ordinary.has(i.reason) ||
        (i.reason === 'single-owner' && i.reach === 'unwritten-line')) &&
        ['unwritten-line', 'lines-replaced'].includes(i.reach)) &&
        require('./go-local-edit').localEdit(index, definition.file, before, after)) return true;
    if (!unwritten) return false;
    if (stableHeader && assertedGuard(index, definition.file, before, after)) return true;
    if (!sameImports) return libraryMove(before, after, prior, current) ||
        (!left.conditional && !right.conditional && parseGuard(index, definition.file, before, after));
    if (removedCheck(before, after)) return true;
    if (after.parent.namedChildren.some(n => n.type === 'comment' && n.text.startsWith('//go:build'))) return false;
    if (adjustedSize(index, before, after)) return true;
    let version;
    for (const kind of ['if_statement', 'for_statement']) {
        const a = before.descendantsOfType(kind), b = after.descendantsOfType(kind);
        if (a.length !== b.length) continue;
        for (let i = a.length - 1; i >= 0; i--) {
            if (a[i].text === b[i].text) continue;
            version ??= declaredMinor(index, definition.file);
            if (!(version >= 20)) return false;
            if (kind === 'if_statement' && cut(before, after, a[i], b[i])) return true;
            if (kind === 'for_statement' && loop(index, before, after, a[i], b[i], version)) return true;
        }
    }
    return false;
}

module.exports = { settledGoEdit };
