'use strict';

const path = require('path');
const fs = require('fs');
const { langTraits } = require('../languages');
const { universe } = require('./source-universe');

const field = (node, name) => node?.childForFieldName(name);
const canonical = name => name.startsWith('r#') ? name.slice(2) : name;
const identifiers = node => node.descendantsOfType('identifier').map(n => canonical(n.text));

function attributed(node) {
    let n = node.previousNamedSibling;
    while (['line_comment', 'block_comment'].includes(n?.type)) n = n.previousNamedSibling;
    return n?.type === 'attribute_item';
}

// Doc-test flags do not set crate lints. When denying all warnings in
// examples, require an explicit exemption for deprecated calls there.
function exemptExamples(attr) {
    if (attr.firstNamedChild?.text !== 'doc') return false;
    const tokens = attr.lastNamedChild;
    const test = tokens.namedChild(1);
    const flags = test?.namedChild(1);
    if (tokens.namedChildCount !== 2 || tokens.firstNamedChild.text !== 'test' ||
        test?.namedChildCount !== 2 || test.firstNamedChild.text !== 'attr' || flags?.type !== 'token_tree') return false;
    const args = flags.namedChildren;
    if (args.length % 2 !== 0 || !args.length) return false;
    for (let i = 0; i < args.length; i += 2) {
        if (!['deny', 'allow'].includes(args[i].text) || args[i + 1].type !== 'token_tree') return false;
    }
    return args.at(-2).text === 'allow' && args.at(-1).namedChildren.some(n => n.text === 'deprecated');
}

// An unchanged consumer in another module can turn deprecation into
// a compilation error. Include groups, cfg_attr, lint expectations and
// macros which may supply attributes indirectly.
function sensitive(root) {
    for (const n of root.descendantsOfType(['attribute', 'macro_definition', 'macro_invocation'])) {
        const ids = identifiers(n);
        if (!ids.some(i => ['deny', 'forbid', 'expect'].includes(i))) continue;
        if (n.type !== 'attribute') {
            // A literal unrelated lint in a macro is harmless. A macro
            // variable could expand to a different lint or group.
            for (const directive of n.descendantsOfType('identifier')) {
                if (!['deny', 'forbid', 'expect'].includes(canonical(directive.text))) continue;
                const arg = directive.nextSibling;
                if (arg?.type !== 'token_tree' || arg.childCount !== 3 || arg.child(1).type !== 'identifier' ||
                    ['warnings', 'deprecated'].includes(canonical(arg.child(1).text))) return true;
            }
            continue;
        }
        if (ids.some(i => i === 'warnings' || i === 'deprecated') && !exemptExamples(n)) return true;
    }
    return false;
}

// The insertion moves line!() and Location::caller() in const expressions.
// Other modules may also depend on this source file's length via include
// macros. A literal path to a non-Rust data file is independent.
function sourceDependent(root) {
    for (const id of root.descendantsOfType('identifier')) {
        const name = canonical(id.text);
        // A path attribute can load Rust from a file with any extension.
        if (name === 'path' && ['attribute', 'token_tree'].includes(id.parent.type)) return true;
        if (!['line', 'column', 'caller', 'include', 'include_str', 'include_bytes'].includes(name)) continue;
        if ((name === 'line' || name === 'column') && (id.nextSibling?.text === '.' ||
            !['macro_invocation', 'scoped_identifier', 'token_tree', 'use_as_clause'].includes(id.parent.type))) continue;
        if (name !== 'include_str' && name !== 'include_bytes') return true;
        const tokens = id.parent.lastNamedChild;
        if (id.parent.type !== 'macro_invocation' || tokens?.childCount !== 3 ||
            !simpleString(tokens.child(1)) || tokens.child(1).text.toLowerCase().endsWith('.rs"')) return true;
    }
    return false;
}

function projectProof(index, declarations) {
    const { opaque, textOnly } = universe(index);
    if (opaque.length || textOnly.some(item => item.relativePath.toLowerCase().endsWith('.rs'))) return false;
    let remaining = 4 * 1024 * 1024, files = 512;
    try {
        for (const dir of new Set(['', ...(index.cargoManifests || []).map(m => m.dir)])) {
            const folder = path.join(index.root, dir);
            if (--files < 0 || fs.existsSync(path.join(folder, '.cargo'))) return false;
            const manifest = path.join(folder, 'Cargo.toml');
            if (!fs.existsSync(manifest)) continue;
            const stat = fs.lstatSync(manifest);
            if (!stat.isFile() || (remaining -= stat.size) < 0 || index._readFile(manifest).includes('lints')) return false;
        }
        for (const [file, entry] of index.files) {
            if (langTraits(entry.language)?.callExpressionSyntax !== 'rust') continue;
            if (--files < 0 || entry.size > remaining) return false;
            const text = index._readFile(file);
            if (text == null || (remaining -= text.length) < 0) return false;
            const lints = ['deny', 'forbid', 'expect'].some(name => text.includes(name));
            // The common #[inline] need not cause a parse.
            const source = text.includes('path') || text.includes('include') || text.includes('column') || text.includes('caller') ||
                text.replaceAll('inline', '').includes('line');
            const orderSensitive = declarations && (text.includes('macro_use') || text.includes('expect'));
            if (!lints && !source && !orderSensitive) continue;
            const root = index._getParsedTree(file, text, entry.language)?.rootNode;
            if (!root || root.hasError || (lints && sensitive(root)) || (source && sourceDependent(root))) return false;
            // An inner macro_use exports macros into the parent at the
            // position of the mod. A new doc can also defeat expect(missing_docs).
            if (orderSensitive && root.descendantsOfType(['inner_attribute_item', 'attribute_item']).some(attr => {
                const ids = identifiers(attr);
                return attr.type === 'inner_attribute_item' && ids.includes('macro_use') || ids.includes('expect');
            })) return false;
        }
    } catch { return false; }
    return true;
}

function projectAllowsEdit(index, declarations = false) {
    const cache = index._opMemo?.('rustMethodAttributes');
    if (!cache) return projectProof(index, declarations);
    if (!cache.has(declarations)) cache.set(declarations, projectProof(index, declarations));
    return cache.get(declarations);
}

function simpleString(n) {
    return n.type === 'string_literal' && n.firstChild.text === '"' &&
        n.namedChildCount === 1 && n.firstNamedChild.type === 'string_content';
}

function recognized(attr, owner, method) {
    if (attr.text === '#[inline]') return true;
    if (owner.type !== 'trait_item') return false;
    const annotation = attr.firstNamedChild;
    if (annotation.type !== 'attribute' || annotation.namedChildCount !== 2) return false;
    const [name, args] = annotation.namedChildren;
    if (args.type !== 'token_tree' || args.firstChild.text !== '(') return false;
    if (name.text === 'doc' && args.childCount === 4 && args.child(1).text === 'alias') {
        const alias = args.child(2);
        if (alias.type !== 'token_tree' || alias.childCount !== 3 || alias.firstChild.text !== '(' ||
            !simpleString(alias.child(1))) return false;
        const text = alias.child(1).firstNamedChild.text;
        return text !== canonical(field(method, 'name').text) &&
            Array.from(text).every(c => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_'.includes(c));
    }
    if (name.text !== 'deprecated' || args.childCount !== 9) return false;
    const [, first, eq1, value1, comma, second, eq2, value2] = args.children;
    return eq1.text === '=' && eq2.text === '=' && comma.text === ',' &&
        [first.text, second.text].sort().join(',') === 'note,since' &&
        simpleString(value1) && simpleString(value2);
}

// The changed line belongs to the enclosing declaration in the diff.
// Prove that removing exactly one new attribute line restores the whole
// file. Reject stacked attributes and attribute macros on the owner.
function rust(a, b, index) {
    if (a.type !== b.type || !['trait_item', 'impl_item'].includes(b.type) || attributed(b)) return;
    const current = field(b, 'body'), prior = field(a, 'body');
    if (!current || !prior || current.namedChildCount !== prior.namedChildCount + 1) return;
    const left = prior.namedChildren, right = current.namedChildren;
    const i = right.findIndex((n, j) => n.text !== left[j]?.text);
    const attr = right[i], method = right[i + 1];
    if (attr?.type !== 'attribute_item' || attributed(attr) || method?.type !== 'function_item' ||
        method.descendantsOfType('inner_attribute_item').length ||
        method.text !== left[i]?.text || attr.startPosition.row !== attr.endPosition.row ||
        attr.endPosition.row + 1 !== method.startPosition.row) return;
    const source = b.tree.rootNode.text;
    const start = source.lastIndexOf('\n', attr.startIndex) + 1;
    const end = source.indexOf('\n', attr.endIndex);
    if (end < 0 || source.slice(start, attr.startIndex).trim() || source.slice(attr.endIndex, end).trim() ||
        source.slice(0, start) + source.slice(end + 1) !== a.tree.rootNode.text) return;
    let name = field(b, 'name') || field(b, 'type');
    if (name?.type === 'generic_type') name = field(name, 'type');
    if (name?.type !== 'type_identifier' || !recognized(attr, b, method) || !projectAllowsEdit(index)) return;
    return [name.text + '\0' + (b.startPosition.row + 1)];
}

module.exports = { rust, projectAllowsEdit };
