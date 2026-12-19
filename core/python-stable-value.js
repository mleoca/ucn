'use strict';

const { sameNode } = require('../languages/utils');
const { langTraits } = require('../languages');
const { universe } = require('./source-universe');

const field = (node, key) => node?.childForFieldName(key);
const only = n => n?.namedChildCount === 1 ? n.firstNamedChild : null;
const normalize = text => text.normalize('NFKC');

// A successful optional import may provide an unrelated attribute with
// the same spelling. Only the first statement of its else block has this
// evidence, and only for a module which cannot resolve to project source.
// Follow eager calls only. A lambda or generator may observe a later
// rebind even when it is created immediately after the import.
function optionalImport(index, attr) {
    const receiver = field(attr, 'object');
    if (receiver?.type !== 'identifier' || attr.parent.type !== 'argument_list') return false;
    let value = attr;
    while (['call', 'argument_list', 'attribute'].includes(value.parent?.type)) value = value.parent;
    const assignment = value.parent;
    if (value.type !== 'call' || assignment.type !== 'assignment' || field(assignment, 'type') ||
        field(assignment, 'left')?.type !== 'identifier' || !sameNode(field(assignment, 'right'), value)) return false;
    const statement = assignment.parent;
    const block = statement.parent, clause = block?.parent;
    if (clause?.type !== 'else_clause' || clause.parent.type !== 'try_statement' ||
        clause.parent.parent.type !== 'module' || !sameNode(block.firstNamedChild, statement) ||
        statement.type !== 'expression_statement') return false;
    const stmt = only(field(clause.parent, 'body'));
    if (stmt?.type !== 'import_statement') return false;
    const item = only(stmt);
    const path = item?.type === 'aliased_import' ? field(item, 'name') : item;
    if (path?.type !== 'dotted_name' || !only(path) ||
        (field(item, 'alias') || path).text !== receiver.text) return false;
    // Apart from this import and read, allow only a missing-dependency
    // sentinel. No other module, parameter or wildcard can supply the name.
    const root = attr.tree.rootNode;
    if (root.descendantsOfType('wildcard_import').length) return false;
    const binding = field(item, 'alias') || only(path);
    for (const n of root.descendantsOfType('identifier')) {
        if (normalize(n.text) !== normalize(receiver.text) || sameNode(n, binding) || sameNode(n, receiver)) continue;
        if (n.parent.type !== 'assignment' || !sameNode(field(n.parent, 'left'), n) ||
            field(n.parent, 'right')?.type !== 'none') return false;
    }
    const name = normalize(path.text).toLowerCase();
    for (const { relativePath } of index.files.values()) {
        const parts = normalize(relativePath).toLowerCase().split('/');
        // A search path above the project can make its root a package.
        // Its basename is not stable across staged snapshots.
        if (parts[0].startsWith('__init__.') || parts.includes(name) || parts.at(-1).startsWith(name + '.')) return false;
    }
    return true;
}

function read(index, node) {
    const parent = node.parent;
    if (parent.type === 'dotted_name') {
        // Unaliased imports leave the spelling visible to the same scan.
        const stmt = parent.parent.type === 'relative_import' ? parent.parent.parent : parent.parent;
        return stmt.type === 'import_from_statement' && stmt.parent.type === 'module';
    }
    const attr = parent.type === 'attribute' && sameNode(field(parent, 'attribute'), node);
    const value = attr ? parent : node;
    if (value.parent.type === 'interpolation' && sameNode(only(value.parent), value)) return true;
    return attr && optionalImport(index, parent);
}

// Do not mistake a quoted forward reference or a reflective member
// lookup for an unrelated string when the spelling uses escapes.
function hiddenName(root, name) {
    for (const n of root.descendantsOfType('escape_sequence')) {
        if (n.parent.parent.firstNamedChild?.text.toLowerCase().includes('b')) continue;
        const kind = n.text[1];
        if ('N\n\r'.includes(kind)) return true;
        const number = 'xuU'.includes(kind) ? parseInt(n.text.slice(2), 16) : parseInt(n.text.slice(1), 8);
        if (Number.isInteger(number) && name.includes(normalize(String.fromCodePoint(number)))) return true;
    }
    return root.descendantsOfType('concatenated_string').some(n =>
        normalize(n.descendantsOfType('string_content').map(part => part.text).join('')).includes(name));
}

// Pyright keeps a literal in the defining module and may carry it across
// imports. A direct interpolation consumes it as text (LiteralString or
// str), erasing the individual value. Require that shape at *every* read,
// including reexports, member reads, and callers outside the edited file.
function interpolated(index, file, declaration) {
    if (index.files.size > 512) return false;
    const { opaque, textOnly } = universe(index);
    const python = f => ['.py', '.pyi', '.pyw'].some(ext => f.relativePath.toLowerCase().endsWith(ext));
    if (opaque.length || textOnly.some(python)) return false;
    const name = normalize(declaration.text);
    // A batch can edit many distinct strings. Once a file has no way
    // to hide a name in escapes or adjacent strings, a negative text
    // search suffices for every later name in this operation.
    const plainFiles = index._opMemo?.('plainPythonReferences', () => new Set());
    let remaining = 2 * 1024 * 1024;
    for (const [path, entry] of index.files) {
        if (langTraits(entry.language)?.callExpressionSyntax !== 'python') {
            if (python(entry)) return false;
            continue;
        }
        const text = index._readFile(path);
        if (text == null || (remaining -= text.length) < 0) return false;
        // Python accepts bare CR as a line end. The grammar may keep
        // the next statement inside a comment, hiding a consumer.
        if (text.includes('\r') && text.replaceAll('\r\n', '').includes('\r')) return false;
        const mentions = normalize(text).includes(name);
        if (!mentions && (plainFiles?.has(path) || (!text.includes('\\') && !text.includes(name[0])))) continue;
        const root = path === file ? declaration.tree.rootNode : index._getParsedTree(path, text, entry.language)?.rootNode;
        if (!root || root.hasError) return false;
        if (!plainFiles?.has(path)) {
            if (plainFiles && !root.descendantsOfType(['escape_sequence', 'concatenated_string']).length) plainFiles.add(path);
            else if (hiddenName(root, name)) return false;
        }
        if (!mentions) continue;
        for (const n of root.descendantsOfType('identifier')) {
            if (normalize(n.text) === name && !sameNode(n, declaration) && !read(index, n)) return false;
        }
        // Keep reflective reads and quoted types under review. A literal
        // entry in a list of names, including __all__, preserves spelling.
        for (const part of root.descendantsOfType('string_content')) {
            if (!normalize(part.text).includes(name)) continue;
            const list = part.parent.parent;
            if (part.text !== name || list.type !== 'list' || list.parent.type !== 'assignment' ||
                !sameNode(field(list.parent, 'right'), list)) return false;
        }
        if (root.descendantsOfType('comment').some(n => n.text.includes('type:') && normalize(n.text).includes(name))) return false;
    }
    return true;
}

function python(a, b, index, file, { key, sameAround, baseSources }) {
    if (a.type !== 'expression_statement' || b.type !== a.type) return;
    const old = only(a), current = only(b);
    if (current?.type !== 'assignment' || old?.type !== current.type || field(current, 'type')) return;
    const name = field(current, 'left'), left = field(old, 'right'), right = field(current, 'right');
    if (name?.text === '__all__') {
        try {
            if (require('./python-exports').provesAddition(index, file, a.tree.rootNode, b.tree.rootNode,
                { sameAround, baseSources, hiddenName })) return [key(name)];
        } catch { /* an incomplete inventory cannot prove additions */ }
        return;
    }
    if (name?.type !== 'identifier' || ['__all__', '__slots__', '__match_args__'].includes(normalize(name.text))) return;
    const next = b.nextNamedSibling;
    if (next?.type === 'comment' && next.startPosition.row === b.endPosition.row) return;
    const plain = n => n?.type === 'string' && ['"', "'"].includes(n.firstNamedChild?.text) &&
        n.text.length <= 128 && !['\\', '\r', '\n', '\0'].some(c => n.text.includes(c));
    if (!plain(left) || !plain(right) || !sameAround(left, right)) return;
    try {
        if (interpolated(index, file, name)) return [key(name)];
    } catch { /* unreadable source cannot prove all reads */ }
}

module.exports = { python };
