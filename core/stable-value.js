'use strict';

// The type checker can observe a literal even through another module.
// Only settle a value when the language erases that distinction, or when
// the exact value and its type are unchanged. Compare the rest of the
// source as well so no second edit can ride on the same proof.
const { langTraits } = require('../languages');
const { parseRevision } = require('./change-kinds');
const field = (node, key) => node?.childForFieldName(key);
const only = n => n?.namedChildCount === 1 ? n.firstNamedChild : null;
const key = node => node.text + '\0' + (node.startPosition.row + 1);
const sameAround = (a, b) => {
    const parts = n => {
        const root = n.tree.rootNode;
        return [root.text.slice(0, n.startIndex - root.startIndex), root.text.slice(n.endIndex - root.startIndex)];
    };
    const [left, right] = parts(a), [start, end] = parts(b);
    return left === start && right === end;
};
const decimal = node => node && node.text.length <= 9 && Number.isInteger(Number(node.text)) &&
    String(Number(node.text)) === node.text;

// Untyped Go integer constants participate in array lengths, generic
// constraints and assignment checks. Stay inside the required precision
// of every compiler, with truncation toward zero for integer division.
function integer(n, depth = 0) {
    if (!n || depth > 12) return;
    if (n.type === 'int_literal' && decimal(n)) return BigInt(n.text);
    if (n.type === 'parenthesized_expression') return integer(only(n), depth + 1);
    if (n.type !== 'binary_expression') return;
    const a = integer(field(n, 'left'), depth + 1), b = integer(field(n, 'right'), depth + 1);
    if (a == null || b == null) return;
    let value;
    switch (field(n, 'operator')?.text) {
        case '+': value = a + b; break;
        case '-': value = a - b; break;
        case '*': value = a * b; break;
        case '/': if (b) value = a / b; break;
        case '%': if (b) value = a % b; break;
    }
    if (value != null && BigInt.asIntN(128, value) === value) return value;
}

function strings(node) {
    if (node?.type !== 'composite_literal' || field(node, 'type')?.text !== '[]string') return false;
    return field(node, 'body').namedChildren.every(element => {
        const literal = only(element);
        return element.type === 'literal_element' && literal?.type === 'interpreted_string_literal' &&
            !literal.text.includes('\\');
    });
}

function go(a, b, index) {
    if (b.type !== a.type || !['const_declaration', 'var_declaration'].includes(b.type)) return;
    const old = only(a), current = only(b);
    const name = field(current, 'name');
    const before = only(field(old, 'value')), after = only(field(current, 'value'));
    if (!name || !before || !after || current.childrenForFieldName('name').length !== 1 || !sameAround(before, after)) return;
    if (b.type === 'const_declaration') {
        const value = integer(before);
        if (value != null && integer(after) === value) return [key(name)];
    } else if (strings(before) && strings(after) && !index.symbols.has('string') &&
        !b.tree.rootNode.descendantsOfType('import_spec').some(s => ['.', 'string'].includes(field(s, 'name')?.text))) {
        return [key(name)];
    }
}

// A private RegExp used solely for boolean tests cannot expose a
// capture tuple, groups, or a changing lastIndex to other consumers.
// Validate the regex AST's literal syntax without matching any text.
// Stay in a bounded subset shared by TS and older ECMAScript targets.
function testPattern(literal) {
    const flags = field(literal, 'flags')?.text || '';
    const source = field(literal, 'pattern')?.text;
    if (!source || source.length > 512 || !['', 'i', 'm', 'im', 'mi'].includes(flags) ||
        source.includes('(?') || source.includes('{') || source.includes('}')) return false;
    // JS accepts legacy escapes that TypeScript diagnoses (e.g. a
    // reference to a nonexistent group). Exclude them even in classes.
    for (let i = 0; i < source.length; i++) {
        if ('\r\n\u2028\u2029'.includes(source[i])) return false;
        if (source[i] === '\\' && !'dDsSwW/=.\\-+*?()[]^$|'.includes(source[++i])) return false;
    }
    try { return new RegExp(source, flags).source.length > 0; }
    catch { return false; }
}

function privateTestPattern(a, b, name) {
    const x = field(a, 'value'), y = field(b, 'value');
    if (x?.type !== 'regex' || y?.type !== 'regex' || b.parent.parent.type !== 'program' ||
        !sameAround(x, y) || field(x, 'flags')?.text !== field(y, 'flags')?.text ||
        !testPattern(x) || !testPattern(y)) return false;
    const root = b.tree.rootNode;
    if (!root.namedChildren.some(n => ['import_statement', 'export_statement'].includes(n.type))) return false;
    const { sameNode } = require('../languages/utils');
    let tested = false;
    for (const ref of root.descendantsOfType(['identifier', 'shorthand_property_identifier',
        'shorthand_property_identifier_pattern', 'type_identifier'])) {
        if (ref.text.includes('\\')) return false;
        if (ref.text !== name.text || sameNode(ref, name)) continue;
        const member = ref.parent, call = member.parent;
        if (member.type !== 'member_expression' || !sameNode(field(member, 'object'), ref) ||
            field(member, 'property')?.text !== 'test' || call?.type !== 'call_expression' ||
            !sameNode(field(call, 'function'), member)) return false;
        tested = true;
    }
    return tested;
}

// A dense array of string literals widens to string[] before the member
// lookup. Changing its elements leaves the receiver type, join overload,
// argument and explicitly declared result type intact. Do not apply this
// to tuple assertions, sparse arrays, contextual elements or expressions.
function joinedStrings(decl) {
    const type = only(field(decl, 'type'));
    if (type?.type !== 'predefined_type' || type.text !== 'string') return null;
    const call = field(decl, 'value');
    const fn = field(call, 'function'), args = field(call, 'arguments');
    if (call?.type !== 'call_expression' || call.childCount !== 2 || fn?.type !== 'member_expression' ||
        fn.childCount !== 3 || fn.child(1).type !== '.' || field(fn, 'property')?.text !== 'join' ||
        args?.type !== 'arguments' || args.childCount !== 3 || only(args)?.type !== 'string') return null;
    const array = field(fn, 'object');
    if (array?.type !== 'array' || array.childCount > 512) return null;
    const { decodeJsSpelling } = require('../languages/static-js');
    let elements = 0, needValue = true;
    for (const n of array.children) {
        if (n.type === '[' || n.type === ']' || n.type === 'comment') continue;
        if (needValue) {
            if (n.type !== 'string' || decodeJsSpelling(n.text.slice(1, -1), true) == null) return null;
            elements++;
        } else if (n.type !== ',') return null;
        needValue = !needValue;
    }
    return elements ? array : null;
}

// Permit changes to ordinary line comment text, preserving comment
// boundaries and line endings around the array. Directives and unusual
// line terminators can affect the type check, even on an adjacent line.
function joinedContext(array) {
    const root = array.tree.rootNode;
    const text = root.text;
    const parts = [];
    let offset = 0, replaced = false;
    const omit = (node, kind) => {
        parts.push(text.slice(offset, node.startIndex - root.startIndex), kind);
        offset = node.endIndex - root.startIndex;
    };
    for (const comment of root.descendantsOfType('comment')) {
        const body = comment.text;
        if (body.includes('@ts-') || body.includes('\u2028') || body.includes('\u2029')) return null;
        if (comment.startIndex >= array.startIndex && comment.endIndex <= array.endIndex) {
            if (body.includes('@') || body.startsWith('///')) return null;
            continue;
        }
        if (!replaced && comment.startIndex >= array.endIndex) {
            omit(array, 'array');
            replaced = true;
        }
        if (body.startsWith('//') && !body.startsWith('///') && !body.includes('@') &&
            !body.includes('#') && !body.includes('\r')) omit(comment, 'line');
    }
    if (!replaced) omit(array, 'array');
    parts.push(text.slice(offset));
    return parts;
}

function typescript(a, b, index) {
    const variable = stmt => {
        const decl = stmt.type === 'export_statement' ? field(stmt, 'declaration') : stmt;
        return decl?.type === 'lexical_declaration' && decl.firstChild.text === 'const' ? only(decl) : null;
    };
    const current = variable(b), name = field(current, 'name'), previous = variable(a);
    if (name?.type !== 'identifier' || !previous) return;
    if (field(current, 'value')?.type === 'regex' && privateTestPattern(previous, current, name)) return [key(name)];
    if (field(current, 'value')?.type === 'array' &&
        require('./inferred-result-proof').recordArray(previous, current)) return [key(name)];
    if (field(current, 'value')?.type === 'call_expression') {
        const x = joinedStrings(previous), y = joinedStrings(current);
        if (!x || !y || x.text === y.text) return;
        // A project may augment Array with its own overloads. Leave
        // these declarations to the checker, even in a separate file.
        if (index.symbols?.get('Array')?.some(s => s.type === 'interface' &&
            langTraits(index.files.get(s.file)?.language)?.callExpressionSyntax === 'typescript')) return;
        const left = joinedContext(x), right = joinedContext(y);
        if (left && right && left.length === right.length && left.every((s, i) => s === right[i])) return [key(name)];
        return;
    }
    // Only an explicit primitive assertion widens a literal inside an
    // object marked as const. An unasserted neighbor keeps its exact type.
    function values(decl) {
        const val = field(decl, 'value');
        const obj = val?.type === 'as_expression' && val.lastChild.text === 'const' ? only(val) : val;
        if (!obj) return [];
        return obj.type === 'object' ? obj.namedChildren.map(n => field(n, 'value')) : [obj];
    }
    const left = values(previous), right = values(current);
    if (left.length !== right.length || right.length > 256) return;
    const i = right.findIndex((v, j) => v?.text !== left[j]?.text);
    const x = left[i], y = right[i];
    if (x?.type !== 'as_expression' || y?.type !== x.type || x.namedChildCount !== 2 ||
        y.namedChildCount !== 2 || !sameAround(x.firstNamedChild, y.firstNamedChild)) return;
    const valid = n => {
        const value = n.firstNamedChild, type = n.lastNamedChild;
        if (type.type !== 'predefined_type') return false;
        if (type.text === 'number') return value.type === 'number' && decimal(value);
        return type.text === 'string' && value.type === 'string' && !value.text.includes('\\');
    };
    if (valid(x) && valid(y)) return [key(name)];
}

function java(a, b) {
    if (a.type !== 'class_declaration' || b.type !== a.type) return;
    const fields = n => field(n, 'body').namedChildren.filter(m => m.type === 'field_declaration');
    const old = fields(a), current = fields(b);
    if (old.length !== current.length) return;
    const i = current.findIndex((n, j) => n.text !== old[j].text);
    const decl = current[i];
    if (!decl || field(decl, 'type')?.type !== 'integral_type' || !sameAround(old[i], decl)) return;
    const mods = f => f.namedChildren.find(n => n.type === 'modifiers')?.children || [];
    const vol = mods(decl).filter(m => m.type === 'volatile');
    if (vol.length !== 1 || mods(decl).some(m => !['public', 'private', 'protected', 'static', 'volatile'].includes(m.type))) return;
    const start = vol[0].startIndex - decl.startIndex;
    if (decl.text.slice(0, start) + decl.text.slice(vol[0].endIndex - decl.startIndex).trimStart() !== old[i].text) return;
    return [key(field(b, 'name')), ...decl.childrenForFieldName('declarator').map(d => key(field(d, 'name')))];
}

const proofs = {
    go, typescript, java,
    rust: (a, b, index) => require('./rust-method-attributes').rust(a, b, index),
    python: (a, b, index, file, baseSources) => require('./python-stable-value').python(a, b, index, file, { key, sameAround, baseSources }),
};

function stableValues(index, file, base, baseSources) {
    const lang = index.files.get(file)?.language;
    const syntax = langTraits(lang)?.callExpressionSyntax;
    if (!Object.hasOwn(proofs, syntax) || !base || base.length > 256 * 1024) return;
    let text;
    try { text = index._readFile(file); } catch { return; }
    if (!text || text.length > 256 * 1024) return;
    const before = parseRevision(base, lang);
    const after = index._getParsedTree(file, text, lang)?.rootNode || parseRevision(text, lang);
    if (!before || !after || before.hasError || after.hasError || before.namedChildCount !== after.namedChildCount) return;
    const left = before.namedChildren, right = after.namedChildren;
    const i = right.findIndex((n, j) => n.text !== left[j].text);
    if (i < 0) return;
    const proof = proofs[syntax](left[i], right[i], index, file, baseSources);
    if (proof) return new Set(proof);
}

module.exports = { stableValues };
