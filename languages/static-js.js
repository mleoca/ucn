'use strict';

const { sameNode, traverseTree } = require('./utils');
const SCOPES = new Set(['program', 'statement_block', 'switch_body', 'for_statement', 'for_in_statement',
    'function_declaration', 'generator_function_declaration', 'function_expression', 'generator_function',
    'arrow_function', 'method_definition', 'catch_clause', 'class', 'class_declaration', 'abstract_class_declaration',
    'class_static_block', 'internal_module', 'module']);
const FUNCTIONS = new Set(['function_declaration', 'generator_function_declaration', 'function_expression',
    'generator_function', 'arrow_function', 'method_definition', 'class_static_block']);

// Decode an identifier or the contents of a string token. A caller that
// also needs possible values in non-strict scripts can supply a record to
// receive the legacy flag. Those escapes are invalid in strict mode.
function decodeJsSpelling(raw, string, status = null) {
    if (raw == null || !raw.includes('\\')) return raw;
    const escapes = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '0': '\0' };
    let value = '';
    for (let at = 0; at < raw.length; at++) {
        if (raw[at] !== '\\') { value += raw[at]; continue; }
        const escape = raw[++at];
        if (escape === undefined) return null;
        if (escape === 'u' || string && escape === 'x') {
            const brace = escape === 'u' && raw[at + 1] === '{';
            const start = at + (brace ? 2 : 1);
            const end = brace ? raw.indexOf('}', start) : start + (escape === 'u' ? 4 : 2);
            if (end <= start || end > raw.length) return null;
            let code = 0;
            for (let digit = start; digit < end; digit++) {
                const point = raw.charCodeAt(digit);
                const hex = point >= 48 && point <= 57 ? point - 48
                    : point >= 65 && point <= 70 ? point - 55
                        : point >= 97 && point <= 102 ? point - 87 : -1;
                if (hex < 0) return null;
                code = code * 16 + hex;
                if (code > 0x10ffff) return null;
            }
            value += String.fromCodePoint(code);
            at = brace ? end : end - 1;
        } else if (!string) return null;
        else if (escape === '\r' || escape === '\n' || escape === '\u2028' || escape === '\u2029') {
            if (escape === '\r' && raw[at + 1] === '\n') at++;
        } else {
            if (escape >= '0' && escape <= '9' &&
                (escape !== '0' || raw[at + 1] >= '0' && raw[at + 1] <= '9')) {
                if (!status) return null;
                status.legacy = true;
                // Annex B: 8 and 9 quote themselves. An octal escape
                // consumes at most three digits and never exceeds 255.
                if (escape < '8') {
                    let code = Number(escape);
                    for (let left = escape < '4' ? 2 : 1; left && raw[at + 1] >= '0' && raw[at + 1] < '8'; left--) {
                        code = code * 8 + Number(raw[++at]);
                    }
                    value += String.fromCodePoint(code);
                    continue;
                }
            }
            value += Object.hasOwn(escapes, escape) ? escapes[escape] : escape;
        }
    }
    return value;
}

/** Decode a JavaScript literal without evaluating project code. */
function jsString(node) {
    if (!node || !['string', 'template_string'].includes(node.type) ||
        node.namedChildren.some(child => child.type === 'template_substitution')) return null;
    const escapes = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };
    return node.text.slice(1, -1).replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[0-3][0-7]{0,2}|[4-7][0-7]?|\r?\n|[\s\S])/g, (whole, escape) => {
        if (/^[0-7]+$/.test(escape)) return String.fromCharCode(parseInt(escape, 8));
        if (escape[0] === 'u' || escape[0] === 'x') {
            const code = parseInt(escape.replace(/^[ux]\{?|\}$/g, ''), 16);
            return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
        }
        if (escape === '\n' || escape === '\r\n') return '';
        return Object.hasOwn(escapes, escape) ? escapes[escape] : escape;
    });
}

const JS_VALUE_WRAPPERS = new Set(['parenthesized_expression', 'as_expression', 'non_null_expression',
    'satisfies_expression', 'type_assertion']);

function unwrapValueExpression(node, skipComments = false) {
    while (node && JS_VALUE_WRAPPERS.has(node.type)) {
        const fromEnd = node.type === 'type_assertion';
        node = node.namedChild(fromEnd ? node.namedChildCount - 1 : 0);
        while (skipComments && node?.type === 'comment') {
            node = fromEnd ? node.previousNamedSibling : node.nextNamedSibling;
        }
    }
    return node;
}

// Keep declarations local to one syntax tree. Scope inventories are
// independent of the order in which the caller asks about bracket keys.
// The declaration must still precede this particular use.
const scopeIndexes = new WeakMap();

function notePattern(table, pattern, binding = null) {
    if (!pattern) return;
    const tokens = pattern.type === 'identifier' || pattern.type === 'type_identifier'
        ? [pattern] : pattern.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern']);
    for (const token of tokens) {
        const name = decodeJsSpelling(token.text, false);
        table.set(name, table.has(name) ? null : binding);
    }
}

function bindingsOf(scope, state) {
    let table = state.scopes.get(scope.id);
    if (table) return table;
    table = new Map();
    state.scopes.set(scope.id, table);
    // A named function/class expression binds its own name. A method
    // declaration contributes a property, not a local variable.
    // A top-level function declaration binds in the program, already
    // recorded there below. Its own body may recurse through that name.
    const topFunction = (scope.type === 'function_declaration' || scope.type === 'generator_function_declaration') &&
        (scope.parent?.type === 'program' || scope.parent?.type === 'export_statement');
    if (!topFunction && scope.type !== 'method_definition') notePattern(table, scope.childForFieldName('name'));
    notePattern(table, scope.childForFieldName('parameters') || scope.childForFieldName('parameter'));
    if (scope.type === 'for_in_statement') notePattern(table, scope.childForFieldName('left'));
    const fn = FUNCTIONS.has(scope.type);
    traverseTree(scope, node => {
        if (sameNode(node, scope)) return true;
        if (['function_declaration', 'generator_function_declaration'].includes(node.type)) {
            // In a non-strict script even a block declaration can be
            // hoisted to the enclosing function.
            notePattern(table, node.childForFieldName('name'));
            return false;
        }
        if (fn) {
            // var, including a for-in/of head, hides the outer key
            // throughout the function. Direct eval can also introduce one.
            if (FUNCTIONS.has(node.type)) return false;
            if (node.type === 'variable_declarator' && node.parent?.type === 'variable_declaration') {
                notePattern(table, node.childForFieldName('name'));
            } else if (node.type === 'for_in_statement' && node.childForFieldName('kind')?.text === 'var') {
                notePattern(table, node.childForFieldName('left'));
            } else if (node.type === 'call_expression') {
                const callee = unwrapValueExpression(node.childForFieldName('function'), true);
                if (callee?.type === 'identifier' && decodeJsSpelling(callee.text, false) === 'eval') {
                    state.dynamic.add(scope.id);
                }
            }
            return true;
        }
        if (node.type === 'class_declaration' || node.type === 'abstract_class_declaration' ||
            node.type === 'enum_declaration' || node.type === 'internal_module' || node.type === 'module') {
            notePattern(table, node.childForFieldName('name'));
        }
        if (node.type === 'import_alias') notePattern(table, node.namedChild(0));
        if (SCOPES.has(node.type)) return false;
        if (node.type === 'variable_declarator') notePattern(table, node.childForFieldName('name'), node);
        else if (node.type === 'import_statement') notePattern(table, node);
        return true;
    });
    return table;
}

// Only var declarators in the same function share a binding. In
// particular, for (var receiver of items) rewrites a same-function
// receiver while a nested function's loop shadows it.
function varScope(node) {
    for (let p = node.parent; p; p = p.parent) {
        if (FUNCTIONS.has(p.type) || ['program', 'module', 'internal_module'].includes(p.type)) return p.id;
    }
    return null;
}

// The star is a direct token or part of a namespace export. Comments,
// module paths and aliased strings can also contain the words "export *".
function starExport(node) {
    if (node.hasError) return null;
    for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child.type === '*' || child.type === 'namespace_export') return child;
    }
    return null;
}

function hasTypeKeyword(node) {
    for (let i = 0; i < node.childCount; i++) {
        if (node.child(i).type === 'type') return true;
    }
    return false;
}

// Type-only imports introduce no runtime value. The type token can
// qualify one renamed specifier in an otherwise ordinary import list.
function jsTypeImportNames(root) {
    const names = new Set();
    const add = id => {
        if (id?.type !== 'identifier') return;
        names.add(id.text);
        if (id.text.includes('\\')) names.add(decodeJsSpelling(id.text, false));
    };
    for (const statement of root?.namedChildren || []) {
        if (statement.type !== 'import_statement') continue;
        const erased = hasTypeKeyword(statement);
        const clause = statement.namedChildren.find(n => n.type === 'import_clause' || n.type === 'import_require_clause');
        for (const child of clause?.namedChildren || []) {
            if (child.type === 'named_imports') {
                for (const spec of child.namedChildren) {
                    if (spec.type === 'import_specifier' && (erased || hasTypeKeyword(spec))) {
                        add(spec.childForFieldName('alias') || spec.childForFieldName('name'));
                    }
                }
            } else if (erased) {
                add(child.type === 'namespace_import' ? child.namedChildren.find(n => n.type === 'identifier') : child);
            }
        }
    }
    return names;
}

function scopeState(tree) {
    let state = scopeIndexes.get(tree);
    if (!state) {
        state = { scopes: new Map(), dynamic: new Set() };
        scopeIndexes.set(tree, state);
    }
    return state;
}

function recordWrites(tree, state) {
    if (state.writes) return;
    state.writes = new Map();
    state.vars = new Map();
    for (const write of tree.rootNode.descendantsOfType([
        'assignment_expression', 'augmented_assignment_expression', 'update_expression',
        'for_in_statement', 'variable_declarator',
    ])) {
        const kind = write.type === 'for_in_statement' && write.childForFieldName('kind');
        if (write.type === 'variable_declarator' || kind) {
            if (kind?.text === 'var' || write.parent?.type === 'variable_declaration') {
                const scope = varScope(write);
                if (!state.vars.has(scope)) state.vars.set(scope, new Map());
                notePattern(state.vars.get(scope), write.childForFieldName('left') ||
                    write.childForFieldName('name'), write);
            }
            continue;
        }
        notePattern(state.writes, write.childForFieldName('left') || write.childForFieldName('argument'));
    }
}

// Conservative across nested scopes. A possible assignment anywhere, or
// direct eval able to reach a module binding, withholds exclusivity.
function jsMayWriteModuleName(node, name) {
    const tree = node.tree;
    const state = scopeState(tree);
    recordWrites(tree, state);
    if (state.writes.has(name) || state.vars.get(tree.rootNode.id)?.has(name)) return true;
    if (state.eval === undefined) {
        state.eval = tree.rootNode.descendantsOfType('call_expression').some(call => {
            const fn = unwrapValueExpression(call.childForFieldName('function'), true);
            return fn?.type === 'identifier' && decodeJsSpelling(fn.text, false) === 'eval';
        });
    }
    return state.eval;
}

/** One stable const binding, with block and parameter shadowing. */
function jsConstValue(node, constructedMutable = false) {
    if (node?.type !== 'identifier') return null;
    const tree = node.tree;
    const state = scopeState(tree);
    const name = decodeJsSpelling(node.text, false);
    for (let scope = node.parent; scope; scope = scope.parent) {
        if (scope.type === 'with_statement') return null;
        if (!SCOPES.has(scope.type)) continue;
        const table = bindingsOf(scope, state);
        if (state.dynamic.has(scope.id)) return null;
        if (!table.has(name)) continue;
        const binding = table.get(name);
        if (binding?.childForFieldName('name')?.type !== 'identifier' ||
            binding.childForFieldName('name').text !== node.text || binding.endIndex > node.startIndex) return null;
        const value = binding.childForFieldName('value');
        if (binding.parent?.type === 'lexical_declaration' && binding.parent.child(0)?.type === 'const') return value;
        if (!constructedMutable || value?.type !== 'new_expression') return null;
        recordWrites(tree, state);
        if (binding.parent?.type === 'variable_declaration' &&
            !sameNode(state.vars.get(varScope(binding))?.get(name), binding)) return null;
        return state.writes.has(name) ? null : value;
    }
    return null;
}

// A bare read, or one stable alias of it, can see an earlier classic
// script's global only when this script neither binds nor writes that
// name. Use the same decoded names and scope inventories as static keys.
// A declaration in this script can bind at program level, never in an
// intervening scope. A declaration in another script needs a free read.
function jsReadsGlobal(node, name, sameScript = false) {
    if (node?.type !== 'identifier') return false;
    if (decodeJsSpelling(node.text, false) !== name) node = unwrapValueExpression(jsConstValue(node), true);
    return node?.type === 'identifier' && decodeJsSpelling(node.text, false) === name &&
        jsVisibleGlobalName(node, name, sameScript);
}

// Lookup by spelling also checks a proposed destination before a rename.
function jsVisibleGlobalName(node, name, sameScript = false) {
    if (!sameScript && jsMayWriteModuleName(node, name)) return false;
    const state = scopeState(node.tree);
    for (let scope = node.parent; scope; scope = scope.parent) {
        if (scope.type === 'with_statement') return false;
        if (!SCOPES.has(scope.type)) continue;
        if (sameScript && scope.type === 'program') return true;
        if (bindingsOf(scope, state).has(name) || state.dynamic.has(scope.id)) return false;
        if (scope.type === 'program') return true;
    }
    return false;
}

function jsStaticKey(node) {
    const key = unwrapValueExpression(node, true);
    return jsString(key) ?? jsString(unwrapValueExpression(jsConstValue(key), true));
}

// The parser, reflection and argument extraction must agree on which
// computed tokens are stable. Do not share answers between occurrences.
const memberKeys = new WeakMap();
function jsMemberName(member) {
    if (member?.type === 'member_expression') return member.childForFieldName('property')?.text;
    if (member?.type !== 'subscript_expression' || !member.childForFieldName('object')) return null;
    const tree = member.tree;
    let keys = memberKeys.get(tree);
    if (!keys) memberKeys.set(tree, keys = new Map());
    if (!keys.has(member.id)) keys.set(member.id, jsStaticKey(member.childForFieldName('index')));
    return keys.get(member.id);
}

module.exports = {
    decodeJsSpelling, jsString, jsConstValue, jsReadsGlobal, jsVisibleGlobalName, jsMayWriteModuleName,
    jsStaticKey, jsMemberName,
    JS_VALUE_WRAPPERS, unwrapValueExpression, hasTypeKeyword, starExport, jsTypeImportNames,
};
