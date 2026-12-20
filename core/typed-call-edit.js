/**
 * A TypeScript substitution proof for one changed invocation. Resolve its
 * public signatures in a closed module scope and check both argument lists.
 * An overload implementation is not itself a callable signature. A changed
 * result or narrowing effect can matter far beyond the edited expression.
 */
'use strict';

const path = require('path');
const { langTraits } = require('../languages');
const { sameNode } = require('../languages/utils');
const { parseRevision } = require('./change-kinds');
const { universe } = require('./source-universe');

const field = (node, key) => node?.childForFieldName(key);
const name = node => field(node, 'name')?.text;
const only = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;
const id = node => node?.type === 'identifier' && !node.text.includes('\\');
const primitive = node => node?.type === 'predefined_type' &&
    ['number', 'string', 'boolean'].includes(node.text) ? node.text : null;
const plain = (node, ...parts) => node?.childCount === parts.length && node.children.every((child, i) =>
    typeof parts[i] === 'string' ? child.text === parts[i] : sameNode(child, parts[i]));

function literal(node) {
    if (node?.type === 'number' && Number.isSafeInteger(Number(node.text)) &&
        String(Number(node.text)) === node.text) return 'number';
    if (node?.type === 'string' && !node.text.includes('\\')) return 'string';
    if (node?.type === 'true' || node?.type === 'false') return 'boolean';
}

// Read the entire top-level scope. One direct named import can be followed
// to the corresponding exported declarations, never via a barrel or alias.
function declarations(root) {
    const bindings = new Map();
    if (!root || root.hasError || root.endIndex > 128 * 1024) return null;
    for (let node of root.namedChildren) {
        if (plain(node, 'export', only(node))) node = only(node);
        let key = name(node);
        if (node.type === 'import_statement') {
            const clause = node.firstNamedChild;
            const spec = only(only(clause));
            if (!plain(node, 'import', clause, 'from', field(node, 'source'), ';') ||
                spec?.type !== 'import_specifier' || !id(only(spec)) || spec.childCount !== 1) return null;
            key = name(spec);
        } else if (!['class_declaration', 'function_declaration', 'function_signature',
            'type_alias_declaration'].includes(node.type)) return null;
        if (!key || key.includes('\\')) return null;
        if (!bindings.has(key)) bindings.set(key, []);
        bindings.get(key).push(node);
    }
    return bindings;
}

// Other modules can add overloads without importing this name. Read the
// project once per check, rejecting scripts, augmentations and suppressions.
function closedModules(index) {
    const memo = index._opMemo?.('tsCallScope');
    if (memo?.has('closed')) return memo.get('closed');
    const closed = (() => {
        const { textOnly, opaque } = universe(index);
        if (textOnly.length || opaque.length) return false;
        for (const [file, entry] of index.files) {
            const traits = langTraits(entry.language);
            if (traits?.callExpressionSyntax !== 'typescript') return false;
            const source = index._readFile(file);
            const root = index._getParsedTree(file, source, entry.language)?.rootNode || parseRevision(source, entry.language);
            if (!root || root.hasError ||
                (index.files.size > 1 && !root.namedChildren.some(n => ['export_statement', 'import_statement'].includes(n.type))) ||
                root.descendantsOfType('ambient_declaration').length ||
                root.descendantsOfType('comment').some(n => traits.checkDirectiveComment(n.text) ||
                    n.text.startsWith('///'))) return false;
        }
        return true;
    })();
    memo?.set('closed', closed);
    return closed;
}

function imported(index, file, stmt, key) {
    const source = field(stmt, 'source')?.text.slice(1, -1);
    if (!source || !(source.startsWith('./') || source.startsWith('../'))) return null;
    const relative = index.files.get(file).moduleResolved?.[source];
    if (!relative) return null;
    const target = path.resolve(index.root, relative);
    const entry = index.files.get(target);
    if (!entry || target === file || langTraits(entry.language)?.callExpressionSyntax !== 'typescript' ||
        path.resolve(path.dirname(file), source) + path.extname(target) !== target) return null;
    const text = index._readFile(target);
    const tree = index._getParsedTree(target, text, entry.language)?.rootNode || parseRevision(text, entry.language);
    const family = declarations(tree)?.get(key);
    if (family?.every(n => n.parent.type === 'export_statement')) return family;
}

function parameter(param, bindings) {
    const pattern = field(param, 'pattern');
    const annotation = field(param, 'type');
    const value = field(param, 'value');
    if (param.type !== 'required_parameter' || !id(pattern)) return null;
    if (value && plain(param, pattern, '=', value)) return { type: literal(value), optional: true };
    if (!plain(param, pattern, annotation)) return null;
    const t = only(annotation);
    if (t?.type !== 'type_identifier') return { type: primitive(t) || (t?.text === 'unknown' ? 'unknown' : null) };
    if (!bindings) return null;
    const alias = bindings.get(t.text);
    if (!alias && ['String', 'Number', 'Boolean'].includes(t.text)) return { type: t.text.toLowerCase() };
    if (alias?.length === 1 && alias[0].type === 'type_alias_declaration' && !field(alias[0], 'type_parameters')) {
        return { type: primitive(field(alias[0], 'value')) };
    }
}

// Inspect *every* visible overload. A literal overload can intercept a
// previously accepted number and change its result, including a predicate.
function signatures(ctx, key, construct) {
    let family = ctx.bindings.get(key);
    let bindings = ctx.bindings;
    if (family?.length === 1 && family[0].type === 'import_statement') {
        family = imported(ctx.index, ctx.file, family[0], key);
        bindings = null; // imported signatures must spell their primitive types
    }
    if (!family?.length) return null;
    if (construct) {
        const cls = family[0];
        if (family.length !== 1 || cls.type !== 'class_declaration' ||
            !plain(cls, 'class', field(cls, 'name'), field(cls, 'body'))) return null;
        family = field(cls, 'body').namedChildren;
        if (!family.length || family.some(n => name(n) !== 'constructor')) return null;
    }
    const last = family.at(-1);
    if (last.type !== (construct ? 'method_definition' : 'function_declaration')) return null;
    const visible = [];
    for (const fn of family) {
        const impl = sameNode(fn, last);
        const params = field(fn, 'parameters');
        const result = field(fn, 'return_type');
        const parts = construct ? ['constructor', params] : ['function', field(fn, 'name'), params, result];
        if (impl) parts.push(field(fn, 'body'));
        else if (!construct) parts.push(';');
        if (!plain(fn, ...parts) || (!impl && fn.type !== (construct ? 'method_signature' : 'function_signature'))) return null;
        if (impl && family.length > 1) continue;
        const inputs = params.namedChildren.map(p => parameter(p, bindings));
        if (inputs.some(p => !p?.type)) return null;
        const out = only(result);
        if (out?.type === 'type_predicate') {
            const target = params.namedChildren.findIndex(p => field(p, 'pattern').text === name(out));
            const type = primitive(field(out, 'type'));
            // For a callee substitution the *whole domain* must agree.
            // Number accepts primitive numbers, but not conversely.
            if (target < 0 || !type || inputs[target].type !== 'unknown' ||
                params.namedChildren.some(p => only(field(p, 'type'))?.type !== 'predefined_type')) return null;
            visible.push({ inputs, predicate: { target, type } });
        } else {
            const output = construct ? key : primitive(out);
            if (!output || inputs.some(p => p.type === 'unknown')) return null;
            visible.push({ inputs, output });
        }
    }
    return visible;
}

function argumentType(node, params) {
    if (id(node)) return params.get(node.text);
    if (node.type === 'member_expression') {
        const obj = field(node, 'object');
        if (id(obj) && params.get(obj.text) === 'string' && plain(node, obj, '.', 'length')) return 'number';
    }
    if (node.type === 'binary_expression' && field(node, 'operator')?.text === '+' &&
        argumentType(field(node, 'left'), params) === 'number' && literal(field(node, 'right')) === 'number') return 'number';
    return literal(node);
}

// A declaration can be illegal in strict mode even if it parsed.
function validBinding(token) {
    // The grammar accepts some reserved words as identifier nodes even in
    // binding positions. Check the language keywords and strict-mode rules.
    return id(token) && !require('./verify').isReservedWord('typescript', token.text) &&
        !['eval', 'arguments', 'implements', 'interface', 'package', 'private', 'protected', 'public'].includes(token.text);
}

// Only a newly introduced local tuple immediately returned via the
// invocation. Both the tuple annotation and every initializer are checked.
function spreadTypes(before, after, prior, call, params) {
    const [decl, ret] = after.namedChildren;
    const variable = only(decl);
    const binding = field(variable, 'name');
    const tuple = only(field(variable, 'type'));
    const array = field(variable, 'value');
    const spread = only(field(call, 'arguments'));
    if (before.namedChildCount !== 1 || only(before).type !== 'return_statement' ||
        !sameNode(only(only(before)), prior) || after.namedChildCount !== 2 ||
        ret.type !== 'return_statement' || !sameNode(only(ret), call) || !plain(decl, 'const', variable, ';') ||
        !id(binding) || !plain(variable, binding, field(variable, 'type'), '=', array) ||
        binding.text === field(call, 'function')?.text || params.has(binding.text) ||
        !validBinding(binding) ||
        spread?.type !== 'spread_element' || only(spread)?.text !== binding.text ||
        tuple?.type !== 'tuple_type' || array?.type !== 'array') return null;
    const kinds = tuple.namedChildren.map(primitive);
    const values = array.namedChildren.map(literal);
    if (!kinds.length || kinds.length !== values.length || array.childCount !== 2 * kinds.length + 1 ||
        kinds.some((kind, i) => !kind || kind !== values[i])) return null;
    return kinds;
}

function selected(family, kinds) {
    const fits = family.filter(fn => fn.output && kinds.length <= fn.inputs.length &&
        fn.inputs.every((p, i) => i < kinds.length ? p.type === kinds[i] : p.optional));
    return fits.length === 1 ? fits[0].output : null;
}

function typedCallEdit(index, definition, change) {
    const [before, caller] = change.callExpressionNodes;
    const old = field(before, 'body');
    const body = field(caller, 'body');
    const formal = field(caller, 'parameters');
    if (caller.type !== 'function_declaration' || !primitive(only(field(caller, 'return_type'))) ||
        !plain(caller, 'function', field(caller, 'name'), formal, field(caller, 'return_type'), body)) return false;
    const bindings = declarations(caller.tree.rootNode);
    const owner = bindings?.get(definition.name);
    if (owner?.length !== 1 || !sameNode(owner[0], caller)) return false;
    const calls = node => node.descendantsOfType(['call_expression', 'new_expression']);
    const priorCalls = calls(old);
    const currentCalls = calls(body);
    if (priorCalls.length !== currentCalls.length) return false;
    const pos = currentCalls.findLastIndex((n, i) => n.text !== priorCalls[i].text);
    if (pos < 0) return false;
    const prior = priorCalls[pos];
    const call = currentCalls[pos];
    const construct = call.type === 'new_expression';
    const head = field(call, construct ? 'constructor' : 'function');
    const priorHead = field(prior, construct ? 'constructor' : 'function');
    const args = field(call, 'arguments');
    const oldArgs = field(prior, 'arguments');
    const prefix = construct ? ['new'] : [];
    if (!id(head) || !id(priorHead) || !args || !oldArgs ||
        !plain(call, ...prefix, head, args) || !plain(prior, ...prefix, priorHead, oldArgs)) return false;
    // No other edit, nested scopes, writes or shadowing bindings can
    // change what the two direct calls resolve to.
    const params = new Map();
    for (const p of formal.namedChildren) {
        const key = field(p, 'pattern')?.text;
        const param = parameter(p, bindings);
        if (!param?.type || param.optional || only(field(p, 'type'))?.type !== 'predefined_type' ||
            key === head.text || key === priorHead.text) return false;
        params.set(key, param.type);
    }
    if (body.descendantsOfType(['statement_block', 'arrow_function', 'function_expression', 'class', 'enum_declaration',
        'variable_declaration', 'assignment_expression', 'augmented_assignment_expression',
        'update_expression', 'catch_clause', 'for_in_statement', 'switch_statement'])
        .some(n => !sameNode(n, body))) return false;
    for (const decl of body.descendantsOfType('variable_declarator')) {
        if (!id(field(decl, 'name')) || name(decl) === head.text || name(decl) === priorHead.text ||
            params.has(name(decl)) || decl.parent.firstChild.type !== 'const') return false;
    }
    const family = signatures({ index, bindings, file: definition.file }, head.text, construct);
    if (!family) return false;
    const surrounding = (b, c) => [b.text.slice(0, c.startIndex - b.startIndex), b.text.slice(c.endIndex - b.startIndex)];
    const same = JSON.stringify(surrounding(old, prior)) === JSON.stringify(surrounding(body, call));
    if (priorHead.text !== head.text) {
        if (!same || args.text !== oldArgs.text || family.length !== 1 || !family[0].predicate) return false;
        const previous = signatures({ index, bindings, file: definition.file }, priorHead.text, construct);
        return JSON.stringify(previous) === JSON.stringify(family) && closedModules(index);
    }
    if (body.namedChildren.some(n => !['lexical_declaration', 'expression_statement', 'return_statement'].includes(n.type)) ||
        body.descendantsOfType(['ternary_expression', 'non_null_expression']).length) return false;
    const priorType = selected(family, oldArgs.namedChildren.map(n => argumentType(n, params)));
    if (!priorType) return false;
    // A parameter may have narrowed to never at this exact call. Keep
    // each read (including the property accessed), even when a value is
    // repeated or used in arithmetic. A fresh tuple has only literals.
    const reads = list => new Set(list.descendantsOfType(['identifier', 'member_expression']).map(n => n.text));
    const previous = reads(oldArgs);
    if (same) {
        const current = reads(args);
        if (previous.size !== current.size || [...current].some(n => !previous.has(n))) return false;
    } else if (previous.size) return false;
    const kinds = same ? args.namedChildren.map(n => argumentType(n, params))
        : spreadTypes(old, body, prior, call, params);
    return !!kinds && selected(family, kinds) === priorType && closedModules(index);
}

module.exports = { typedCallEdit, validBinding, closedModules };
