/** Whole-owner substitutions that preserve the input to retained calls.
 * A site inside the replaced expression never qualifies. */
'use strict';

const { sameNode } = require('../languages/utils');
const { langTraits } = require('../languages');
const { universe } = require('./source-universe');

const field = (node, key) => node?.childForFieldName(key);
const one = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;
const id = node => node?.type === 'identifier';
const inBody = node => node?.parent?.type === 'block' && node.parent.parent.type === 'function_definition';
const names = (root, name) => root.descendantsOfType('identifier').filter(n => n.text.normalize('NFKC') === name);

function unchanged(a, b, x, y, issues) {
    // Wrapping a call can strand a line-specific type suppression.
    if (x.endPosition.row - x.startPosition.row !== y.endPosition.row - y.startPosition.row &&
        a.tree.rootNode.descendantsOfType('comment').some(n => n.startPosition.row >= x.startPosition.row &&
            n.startPosition.row <= x.endPosition.row)) return false;
    return !issues.some(({ span }) => span.start < y.endIndex && y.startIndex < span.end) &&
        a.text.slice(0, x.startIndex - a.startIndex) === b.text.slice(0, y.startIndex - b.startIndex) &&
        a.text.slice(x.endIndex - a.startIndex) === b.text.slice(y.endIndex - b.startIndex);
}

function simpleImport(n) {
    if (n?.type !== 'import_statement') return null;
    const path = one(n);
    return path?.type === 'dotted_name' && id(one(path)) ? path.text : null;
}

function external(index, name) {
    if (!index?.files || index.files.size > 512) return false;
    const { opaque, textOnly } = universe(index);
    if (opaque.length || textOnly.some(f => f.relativePath.endsWith('.py') || f.relativePath.endsWith('.pyi'))) return false;
    for (const { relativePath } of index.files.values()) {
        const parts = relativePath.normalize('NFKC').toLowerCase().split('/');
        if (parts.includes(name) || parts.at(-1)?.startsWith(name + '.')) return false;
    }
    return true;
}

// Forward references also occur in casts, type aliases and TypedDict
// arguments, not just annotations. Adjacent strings are not valid quoted
// types. Escapes can hide the name or a dot, so decline uncertain text.
function possibleType(n, name) {
    if (n.parent.type === 'expression_statement' || n.firstNamedChild?.text.toLowerCase().includes('b')) return false;
    const text = n.text.normalize('NFKC');
    if (text.includes(name) && (text.includes('.') || text.includes('\\') || n.parent.type === 'list')) return true;
    if (!text.includes('\\')) return false;
    return n.descendantsOfType('escape_sequence').some(e =>
        text.includes('.') && 'xNuU01234567\r\n'.includes(e.text[1]) ||
        ['\\x2e', '\\u002e', '\\u0000002e', '\\056', '\\n{full stop}'].includes(e.text.toLowerCase()));
}

// A former global import was also a module attribute. A consumer can
// access it indirectly, or require it in a structural Protocol. Decline
// declarations of the same name as well as direct and star imports.
function noConsumer(index, name) {
    let remaining = 2 * 1024 * 1024;
    for (const [file, entry] of index.files) {
        if (langTraits(entry.language)?.callExpressionSyntax !== 'python') continue;
        try {
            const text = index._readFile(file);
            if ((remaining -= text.length) < 0) return false;
            if (!text.normalize('NFKC').includes(name) && !text.includes('\\')) continue;
            const root = index._getParsedTree(file, text, entry.language)?.rootNode;
            if (!root || root.hasError) return false;
            const hits = names(root, name);
            const imported = n => simpleImport(n.parent.parent) === name;
            if (hits.length && (!hits.some(imported) || root.descendantsOfType('wildcard_import').length)) return false;
            if (!hits.every(n => imported(n) || sameNode(n, field(n.parent, 'object')) ||
                ['argument_list', 'global_statement', 'delete_statement'].includes(n.parent.type))) return false;
            if (root.descendantsOfType('string').some(n => possibleType(n, name))) return false;
            if (root.descendantsOfType('comment').some(n => n.text.includes('type:') &&
                n.text.normalize('NFKC').includes(name))) return false;
        } catch { return false; }
    }
    return true;
}

// A public module name can survive only in __all__, including a tuple
// or a later mutation. Allow unrelated literal entries. A computed or
// escaped export list is not evidence that the binding is private.
function privateImport(root, name) {
    const unrelated = entry => {
        const key = literal(entry);
        return key !== undefined && key !== name;
    };
    for (const token of names(root, '__all__')) {
        const parent = token.parent;
        let value;
        if (['assignment', 'augmented_assignment'].includes(parent.type) && sameNode(field(parent, 'left'), token)) {
            value = field(parent, 'right');
        } else if (parent.type === 'attribute' && sameNode(field(parent, 'object'), token) &&
            sameNode(field(parent.parent, 'function'), parent)) {
            const method = field(parent, 'attribute')?.text;
            value = one(field(parent.parent, 'arguments'));
            if (method === 'append' && value && unrelated(value)) continue;
            if (method !== 'extend') return false;
        } else return false;
        if (!['list', 'tuple'].includes(value?.type) ||
            !value.namedChildren.every(n => n.type === 'comment' || unrelated(n))) return false;
    }
    return true;
}

// Every former use must still resolve to the very same module. Allow
// exactly one old file import, and only unconditional function imports
// preceding the first use in their own body. No alias, writes or shadows.
function movedBinding(root, name, local) {
    if (root.descendantsOfType('wildcard_import').length) return false;
    const owners = new Set(), used = new Set();
    for (const n of names(root, name)) {
        const decl = n.parent.parent;
        if (simpleImport(decl) === name) {
            if (local ? !inBody(decl) : decl.parent.type !== 'module') return false;
            if (owners.has(decl.parent.startIndex)) return false;
            owners.add(decl.parent.startIndex);
            continue;
        }
        if (n.parent.type !== 'attribute' || !sameNode(n, field(n.parent, 'object')) ||
            !(sameNode(n.parent, field(decl, 'function')) || sameNode(n.parent, field(decl, 'key')))) return false;
        let scope = n;
        if (local) {
            while (scope && !inBody(scope)) scope = scope.parent;
            if (!scope) return false;
        }
        const key = local ? scope.parent.startIndex : root.startIndex;
        if (!owners.has(key)) return false;
        used.add(key);
    }
    return owners.size > 0 && owners.size === used.size;
}

function deferredImport(index, a, b) {
    const body = field(b, 'body');
    for (const node of body.namedChildren) {
        const name = simpleImport(node);
        if (!name || name !== name.normalize('NFKC').toLowerCase()) continue;
        const next = node.nextNamedSibling;
        if (!next) continue;
        const start = node.startIndex - b.startIndex - node.startPosition.column;
        const end = start + b.text.length - a.text.length;
        if (start < 0 || b.text.slice(start, node.startIndex - b.startIndex).trim() ||
            end < node.endIndex - b.startIndex || end > next.startIndex - b.startIndex ||
            b.text.slice(node.endIndex - b.startIndex, end).trim() ||
            b.text.slice(0, start) + b.text.slice(end) !== a.text) continue;
        if (!movedBinding(a.tree.rootNode, name, false) || !movedBinding(b.tree.rootNode, name, true) ||
            !privateImport(b.tree.rootNode, name) ||
            !external(index, name)) return false;
        const memo = index._opMemo?.('pythonImportConsumers');
        if (memo?.has(name)) return memo.get(name);
        const safe = noConsumer(index, name);
        memo?.set(name, safe);
        return safe;
    }
    return false;
}

function literal(node) {
    if (node?.type === 'parenthesized_expression') node = one(node);
    const pieces = node?.type === 'concatenated_string' ? node.namedChildren : [node];
    if (pieces.some(n => n?.type !== 'string' || !['"', "'"].includes(n.firstNamedChild?.text) ||
        n.text.includes('\\') || n.descendantsOfType('interpolation').length)) return;
    return pieces.map(n => n.text.slice(1, -1)).join('');
}

function joinedText(a, b, issues) {
    const was = a.descendantsOfType('assignment'), now = b.descendantsOfType('assignment');
    if (was.length !== now.length) return false;
    for (let i = 0; i < was.length; i++) {
        const x = field(was[i], 'right'), y = field(now[i], 'right');
        if (!x || !y || x.text === y.text) continue;
        const value = literal(x);
        return value !== undefined && value === literal(y) && id(field(now[i], 'left')) &&
            !field(now[i], 'type') && unchanged(a, b, x, y, issues);
    }
    return false;
}

function warningImport(owner) {
    const root = owner.tree.rootNode;
    const imports = root.namedChildren.filter(n => simpleImport(n) === 'warnings');
    return imports.length === 1 && imports[0].endIndex < owner.startIndex &&
        !root.descendantsOfType('wildcard_import').length && names(root, 'warnings').every(n =>
            sameNode(n.parent.parent, imports[0]) || (n.parent.type === 'attribute' &&
            n.parent.text === 'warnings.warn' && sameNode(field(n.parent.parent, 'function'), n.parent)));
}

// stacklevel controls the displayed origin of a warning, and leaves
// both the operands and the result of the direct statement unchanged.
function warning(index, a, b, left, right) {
    const extra = right.lastNamedChild, value = field(extra, 'value');
    return right.parent.parent.type === 'expression_statement' && extra?.type === 'keyword_argument' &&
        field(extra, 'name')?.text === 'stacklevel' && value?.type === 'integer' &&
        value.text.length === 1 && '123456789'.includes(value.text) &&
        [1, 2].includes(left.namedChildCount) && right.namedChildCount === left.namedChildCount + 1 &&
        left.namedChildren.every((n, k) => ['identifier', 'string'].includes(n.type) && n.text === right.namedChild(k).text) &&
        warningImport(a) && warningImport(b) && external(index, 'warnings');
}

// Only an unshadowed module-level "from ... import ... as ..." binding.
// No inference from the local spelling of an imported function.
function directImport(owner, mod, method, name) {
    const root = owner.tree.rootNode;
    if (root.descendantsOfType('wildcard_import').length) return false;
    let imported = false;
    const calls = [], shadows = [];
    for (const n of names(root, name)) {
        const decl = n.parent.parent;
        if (n.parent.type === 'aliased_import' && sameNode(field(n.parent, 'alias'), n) &&
            field(n.parent, 'name')?.text === method && decl.type === 'import_from_statement' &&
            field(decl, 'module_name')?.text === mod && decl.parent.type === 'module' && decl.endIndex < owner.startIndex) {
            if (imported) return false;
            imported = true;
        } else if (sameNode(n, field(n.parent, 'function'))) {
            calls.push(n.startIndex);
        } else {
            // A tuple unpack into a throwaway name in an unrelated
            // function is not a binding in the changed owner.
            if (n.parent.type !== 'pattern_list') return false;
            let fn = decl;
            while (fn && fn.type !== 'function_definition') fn = fn.parent;
            if (!fn || fn.startIndex < owner.endIndex && fn.endIndex > owner.startIndex) return false;
            shadows.push(fn);
        }
    }
    // Removing the final read would leave an unused import in strict mode.
    return imported && calls.some(at => shadows.every(fn => at < fn.startIndex || at >= fn.endIndex));
}

function jsonOptions(args) {
    const seen = new Set();
    return args.length > 0 && args.every(n => {
        const name = field(n, 'name')?.text, value = field(n, 'value');
        if (n.type !== 'keyword_argument' || seen.has(name)) return false;
        seen.add(name);
        if (name === 'separators') return value?.type === 'tuple' && value.namedChildCount === 2 &&
            value.namedChildren.every(part => literal(part) !== undefined);
        return ['ensure_ascii', 'allow_nan', 'sort_keys', 'skipkeys', 'check_circular'].includes(name) &&
            ['true', 'false'].includes(value?.type);
    });
}

function addedOptions(index, a, b, issues) {
    const was = a.descendantsOfType('call'), now = b.descendantsOfType('call');
    if (was.length !== now.length) return false;
    for (let i = 0; i < now.length; i++) {
        const x = was[i], y = now[i], fn = field(y, 'function');
        const left = field(x, 'arguments'), right = field(y, 'arguments');
        if (left?.type !== 'argument_list' || right?.type !== 'argument_list' || left.text === right.text ||
            field(x, 'function')?.text !== fn?.text || !unchanged(a, b, x, y, issues)) continue;
        if (fn.text === 'warnings.warn') return warning(index, a, b, left, right);
        if (id(fn) && id(one(left)) && one(left).text === right.firstNamedChild?.text &&
            jsonOptions(right.namedChildren.slice(1))) return external(index, 'json') &&
                [a, b].every(owner => directImport(owner, 'json', 'dumps', fn.text));
    }
    return false;
}

// Without a nonliteral component an f-string can narrow to LiteralString
// after removing gettext. Require an unchanged second component from a
// plain local function declared to return str, directly or via the local
// assigned in the immediately preceding statement (fix #723).
function ordinaryString(part, assign) {
    const pieces = part.parent.namedChildren.filter(n => n.type === 'interpolation');
    if (pieces.length !== 2 || !sameNode(part, pieces[0]) || pieces[1].childCount !== 3) return false;
    let call = one(pieces[1]);
    if (id(call)) {
        const prev = one(assign.parent.previousNamedSibling);
        if (prev?.type !== 'assignment' || field(prev, 'type') || field(prev, 'left')?.text !== call.text) return false;
        call = field(prev, 'right');
    }
    const callee = field(call, 'function');
    if (call?.type !== 'call' || !id(callee)) return false;
    const root = part.tree.rootNode;
    const defs = names(root, callee.text).filter(n => !sameNode(n, field(n.parent, 'function')));
    const fn = defs[0]?.parent;
    if (defs.length !== 1 || fn.type !== 'function_definition' || fn.parent.type !== 'module' ||
        field(fn, 'return_type')?.text !== 'str' || root.descendantsOfType('type_alias_statement').length) return false;
    return names(root, 'str').every(n =>
        ['type', 'subscript', 'argument_list', 'call', 'binary_operator', 'list'].includes(n.parent.type));
}

function interpolation(index, a, b, issues) {
    const was = a.descendantsOfType('interpolation'), now = b.descendantsOfType('interpolation');
    if (was.length !== now.length) return false;
    for (let i = 0; i < was.length; i++) {
        const x = one(was[i]), y = one(now[i]);
        if (!id(y) || x?.type !== 'call') continue;
        const fn = field(x, 'function'), value = one(field(x, 'arguments'));
        const parent = now[i].parent.parent;
        const assign = parent.type === 'conditional_expression' ? parent.parent : parent;
        return assign.type === 'assignment' && field(assign, 'left')?.text === y.text &&
            (parent.type !== 'conditional_expression' || parent.namedChild(1)?.text === y.text) &&
            id(fn) && id(value) && value.text === y.text && was[i].childCount === 3 && now[i].childCount === 3 &&
            unchanged(a, b, x, y, issues) && external(index, 'gettext') &&
            [a, b].every(owner => directImport(owner, 'gettext', 'gettext', fn.text)) && ordinaryString(now[i], assign);
    }
    return false;
}

const ordinary = new Set(['call-interface-unverified', 'argument-compatibility-unverified',
    'constructor-protocol-unresolved', 'method-ambiguous', 'self-attr-unresolved']);

function settledPythonEdit(index, before, after, issues) {
    if (![before, after].every(n => n?.type === 'function_definition' &&
        !n.tree.rootNode.hasError && n.tree.rootNode.endIndex <= 256 * 1024) ||
        before.text.length + after.text.length > 64000 || !issues.every(i => ordinary.has(i.reason) &&
            ['unwritten-line', 'lines-replaced'].includes(i.reach) && i.span?.start >= after.startIndex &&
            i.span.end <= after.endIndex && i.span.start < i.span.end)) return false;
    if (!issues.length && require('./python-body-proof').typeComment(before.tree.rootNode, after.tree.rootNode)) return true;
    if (interpolation(index, before, after, issues)) return true;
    return issues.every(i => i.reach === 'unwritten-line') &&
        (joinedText(before, after, issues) || addedOptions(index, before, after, issues) ||
            !!issues.length && deferredImport(index, before, after));
}

module.exports = { settledPythonEdit };
