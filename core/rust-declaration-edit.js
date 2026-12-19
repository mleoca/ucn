'use strict';

const { parseRevision } = require('./change-kinds');
const { projectAllowsEdit } = require('./rust-method-attributes');
const { sameNode } = require('../languages/utils');
const field = (node, key) => node?.childForFieldName(key);
const name = node => field(node, 'name')?.text;

// A moved declaration can look new to the line diff. Compare whole
// declaration groups, keeping each conditional attached to its own mod.
// Any interleaved macro, doc, visibility or non-cfg attribute is a barrier.
function modules(root, text) {
    const nodes = root.namedChildren;
    const cfg = n => n?.type === 'attribute_item' && n.firstNamedChild?.firstNamedChild?.text === 'cfg';
    const plain = n => n?.type === 'mod_item' && n.childCount === 3 && n.lastChild.text === ';';
    const keys = new Set(), parts = [];
    let start = 0;
    for (let i = 0; i < nodes.length; i++) {
        if (!plain(nodes[i]) && !(cfg(nodes[i]) && plain(nodes[i + 1]))) continue;
        const skip = ['line_comment', 'block_comment', 'attribute_item'].includes(nodes[i - 1]?.type);
        const first = i, group = [];
        while (plain(nodes[i]) || cfg(nodes[i]) && plain(nodes[i + 1])) {
            const attr = cfg(nodes[i]) ? nodes[i++].text : null;
            const mod = nodes[i++];
            group.push(JSON.stringify([attr, mod.text]));
            if (!skip) keys.add(name(mod) + '\0' + (mod.startPosition.row + 1));
        }
        i--;
        if (skip) continue;
        parts.push(text.slice(start, nodes[first].startIndex), group.sort());
        start = nodes[i].endIndex;
    }
    parts.push(text.slice(start));
    return { keys, signature: JSON.stringify(parts) };
}

// Rust doc comments expand to attributes. In a macro matcher, an
// invocation or a repetition they are input tokens. Only accept one line
// of prose directly on a literal method of a literal impl in the output.
function documented(macro, before, after) {
    let prev = macro.previousNamedSibling;
    while (['line_comment', 'block_comment'].includes(prev?.type)) prev = prev.previousNamedSibling;
    if (prev?.type === 'attribute_item') return false;
    const extra = after.length - before.length;
    if (extra <= 0 || extra > 512) return false;
    const comments = macro.descendantsOfType('line_comment');
    if (comments.length > 128) return false;
    for (const comment of comments) {
        const body = comment.parent, output = body.parent;
        if (!comment.children.some(n => n.type === 'outer_doc_comment_marker') ||
            comment.nextSibling?.text !== 'fn' || comment.nextSibling.nextSibling?.type !== 'identifier' ||
            body.type !== 'token_tree' || body.firstChild.text !== '{' ||
            output.type !== 'token_tree' || output.parent?.type !== 'macro_rule' ||
            !sameNode(output.parent.parent, macro) || !sameNode(output.parent.lastNamedChild, output) ||
            !sameNode(output.lastNamedChild, body)) continue;
        const previous = comment.previousSibling;
        if (!(previous?.text === '{' || previous?.text === ';' ||
            previous?.type === 'token_tree' && previous.firstChild.text === '{')) continue;
        const prefix = output.children.slice(1, -2);
        const impl = prefix.findIndex(n => n.text === 'impl');
        if (impl < 0 || impl > 0 && prefix[impl - 1].text !== ';' ||
            prefix.slice(impl).some(n => ['#', ';', '!'].includes(n.text))) continue;
        const prose = comment.lastNamedChild.text;
        if (prose.startsWith('  ') || prose.includes('\t')) continue;
        const text = prose.trim();
        if (!text || [...text].some(c => !'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ,.-'.includes(c))) continue;
        const line = after.lastIndexOf('\n', comment.startIndex) + 1;
        const end = after.indexOf('\n', comment.startIndex);
        if (end + 1 - line === extra && !after.slice(line, comment.startIndex).trim() &&
            after.slice(0, line) + after.slice(end + 1) === before) return true;
    }
    return false;
}

// A sort can move an entire block of modules. Compare and parse each
// file once per check. Cache only the proven rows, never its syntax trees.
function preservedRows(index, file, before, kind) {
    if (!before || before.length > 256 * 1024) return;
    const lang = index.files.get(file)?.language;
    let after;
    try { after = index._readFile(file); } catch { return; }
    // Rust rejects a bare CR in a doc comment, even at the end of prose.
    if (!after || after === before || after.length > 256 * 1024 ||
        after.replaceAll('\r\n', '').includes('\r')) return;
    const right = index._getParsedTree(file, after, lang)?.rootNode;
    if (!right || right.hasError) return;
    const left = parseRevision(before, lang);
    if (!left || left.hasError) return;
    let keys;
    if (kind === 'module') {
        const now = modules(right, after);
        if (now.signature === modules(left, before).signature) keys = now.keys;
    } else {
        const macro = right.namedChildren.find(n => n.type === 'macro_definition' && documented(n, before, after));
        if (macro) keys = new Set([name(macro) + '\0' + (macro.startPosition.row + 1)]);
    }
    if (keys?.size && projectAllowsEdit(index, true)) return keys;
}

function preservedDeclaration(index, file, before, item, kind) {
    const memo = index._opMemo?.('rustDeclarationEdit');
    const key = file + '\0' + kind;
    if (!memo?.has(key)) {
        const rows = preservedRows(index, file, before, kind);
        if (!memo) return rows?.has(item.name + '\0' + item.line);
        memo.set(key, rows);
    }
    return memo.get(key)?.has(item.name + '\0' + item.line);
}

module.exports = { preservedDeclaration };
