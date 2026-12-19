/** Python expression proofs for a changed call returning an integer (#654).
 * The enclosing check has compared all source outside the body and rejected
 * parse errors, comments, explicit mismatches and unrelated diagnostics. */
'use strict';

const path = require('path');
const { sameNode } = require('../languages/utils');
const { pythonProjectIdentityAffected } = require('./python-binding-identity');

const field = (node, name) => node?.childForFieldName(name);
const body = node => field(node, 'body');
const nameOf = node => field(node, 'name')?.text;
const only = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;
const identifier = node => node?.type === 'identifier';
const plain = (node, ...parts) => node?.childCount === parts.length && node.children.every((child, i) =>
    typeof parts[i] === 'string' ? child.text === parts[i] : sameNode(child, parts[i]));
const assignment = node => node?.type === 'expression_statement' && only(node)?.type === 'assignment' ? only(node) : null;

// Runtime import resolution can pick a .py even when the checker reads a
// .pyi (including a separate stub directory). Decline either ambiguity.
function unambiguousModule(index, name, expected = null) {
    const inventory = () => {
        const modules = new Map();
        for (const file of index.files.keys()) {
            if (!file.endsWith('.py') && !file.endsWith('.pyi')) continue;
            const stem = path.basename(file, path.extname(file));
            const key = stem === '__init__' ? path.basename(path.dirname(file)) : stem;
            modules.set(key, modules.has(key) ? false : file);
        }
        return modules;
    };
    const modules = index._opMemo('pythonCallModules', inventory) || inventory();
    return expected ? modules.get(name) === expected : !modules.has(name);
}

// Only plain declarations, direct imports and aliases. Reject duplicate
// names, global rebinding, NFKC aliases and a module that defines int.
function bindings(root) {
    if (!root || root.type !== 'module' || root.hasError || root.endIndex > 128 * 1024 ||
        root.text.normalize('NFKC') !== root.text || root.descendantsOfType('global_statement').length) return null;
    const table = new Map();
    const add = (name, node) => name && name !== 'int' && !table.has(name) && table.set(name, node);
    for (const statement of root.namedChildren) {
        if (['function_definition', 'class_definition'].includes(statement.type)) {
            if (!add(nameOf(statement), statement)) return null;
        } else if (statement.type === 'import_from_statement') {
            const [module, ...imports] = statement.namedChildren;
            if (!identifier(only(module)) || imports.some(part => part.type !== 'dotted_name' ||
                !identifier(only(part)) || !add(part.text, statement))) return null;
        } else {
            const assign = assignment(statement);
            const left = field(assign, 'left');
            const right = field(assign, 'right');
            if (!identifier(left) || !plain(assign, left, '=', right) || !add(left.text, assign) ||
                (!identifier(right) && field(right, 'function')?.text !== 'NewType')) return null;
        }
    }
    return table;
}

function method(owner, name, result) {
    if (!plain(owner, 'class', field(owner, 'name'), ':', body(owner))) return null;
    const fn = only(body(owner));
    const params = field(fn, 'parameters');
    if (nameOf(fn) !== name || !plain(fn, 'def', name, params, '->', result, ':', body(fn))) return null;
    const [receiver, argument] = params.namedChildren;
    if (!identifier(receiver) || !plain(params, '(', receiver, ',', argument, ')') ||
        argument?.type !== 'typed_parameter' || !identifier(argument.firstNamedChild) ||
        !plain(argument, argument.firstNamedChild, ':', 'int')) return null;
    return { receiver: receiver.text, argument: argument.firstNamedChild.text, statement: only(body(fn)) };
}

// Preserve the same integer through typing.NewType or through a plain
// assignment from a constructor parameter to the field actually read.
function wrappedInteger(index, file, table, old, next) {
    const member = next.type === 'attribute';
    const call = member ? field(next, 'object') : next;
    const target = field(call, 'function');
    if (!identifier(target) || only(field(call, 'arguments'))?.text !== old.text) return false;
    const alias = table.get(target.text);
    const value = field(alias, 'right');
    if (!value) return false;
    if (!member) {
        const factory = table.get('NewType');
        const args = field(value, 'arguments');
        const label = args?.firstNamedChild?.text;
        if (field(factory, 'module_name')?.text !== 'typing' || index.files.get(file)?.moduleResolved?.typing ||
            !unambiguousModule(index, 'typing') ||
            !plain(value, 'NewType', args) || !plain(args, '(', label, ',', 'int', ')') ||
            !['"' + target.text + '"', "'" + target.text + "'"].includes(label)) return false;
        return !pythonProjectIdentityAffected(index, 'typing.NewType');
    }
    const init = identifier(value) ? method(table.get(value.text), '__init__', 'None') : null;
    if (!init) return false;
    const assign = assignment(init.statement);
    const left = field(assign, 'left');
    const property = field(next, 'attribute')?.text;
    return !!property && !property.startsWith('_') && plain(left, init.receiver, '.', property) &&
        plain(assign, left, '=', init.argument);
}

// A one-hop subclass can inherit the same method without introducing a
// constructor or override. Read both classes from one unambiguous module.
function classBindings(index, file, table, original, current) {
    const entry = table.get(original);
    if (entry?.type === 'class_definition') return table;
    if (entry?.type !== 'import_from_statement' || !sameNode(entry, table.get(current))) return null;
    const module = field(entry, 'module_name').text;
    const relative = index.files.get(file)?.moduleResolved?.[module];
    if (relative !== module + '.py') return null;
    const sourceFile = path.join(index.root, relative);
    const language = index.files.get(sourceFile)?.language;
    if (!language || !unambiguousModule(index, module, sourceFile)) return null;
    try {
        const source = index._readFile(sourceFile);
        if (source.length > 128 * 1024) return null;
        return bindings(index._getParsedTree(sourceFile, source, language)?.rootNode);
    } catch { return null; }
}

function explicitReceiver(index, file, table, old, next) {
    const oldTarget = field(old, 'function');
    const target = field(next, 'function');
    const previous = field(oldTarget, 'object');
    const owner = field(target, 'object');
    const original = field(previous, 'function');
    const name = field(target, 'attribute')?.text;
    const argument = only(field(old, 'arguments'));
    if (!name || name.startsWith('_') || argument?.type !== 'integer' || !identifier(owner) ||
        !identifier(original) || !plain(previous, original, '()') || !plain(oldTarget, previous, '.', name)) return false;
    const args = field(next, 'arguments')?.namedChildren;
    if (args?.length !== 2 || !plain(args[0], owner.text, '()')) return false;
    const classes = classBindings(index, file, table, original.text, owner.text);
    if (!classes) return false;
    if (owner.text !== original.text) {
        const sub = classes.get(owner.text);
        if (!plain(sub, 'class', owner.text, field(sub, 'superclasses'), ':', 'pass') ||
            !plain(field(sub, 'superclasses'), '(', original.text, ')')) return false;
    }
    const fn = method(classes.get(original.text), name, 'int');
    if (fn?.statement?.type !== 'return_statement') return false;
    return args[1].text === argument.text || (!fn.argument.startsWith('_') &&
        plain(args[1], fn.argument, '=', argument.text));
}

function pythonCallEdit(index, definition, change) {
    const [before, caller] = change.callExpressionNodes;
    const prior = only(body(before));
    const current = only(body(caller));
    if (caller.parent?.type !== 'module' || !plain(caller, 'def', definition.name, '()', '->', 'int', ':', body(caller)) ||
        prior?.type !== 'return_statement' || current?.type !== 'return_statement') return false;
    const old = only(prior);
    const next = only(current);
    if (!old || !next) return false;
    const table = bindings(caller.tree.rootNode);
    if (!table || pythonProjectIdentityAffected(index, 'builtins.int')) return false;
    return old.type === 'integer' ? wrappedInteger(index, definition.file, table, old, next)
        : explicitReceiver(index, definition.file, table, old, next);
}

module.exports = { pythonCallEdit };
