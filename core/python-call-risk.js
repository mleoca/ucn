/** Python evidence that an otherwise local call merits review (fix #610).
 * These are risks, never a proof of a toolchain diagnostic. */
'use strict';

const { sameNode } = require('../languages/utils');
const { referenceScopeNode, pythonBindingSites } = require('../languages/lexical-scope');
const { ownerRefOf, findDeclaringClass } = require('./class-identity');

function unwrapped(node) {
    while (node?.type === 'parenthesized_expression' && node.namedChildCount === 1) node = node.firstNamedChild;
    return node;
}

const NUMERIC = ['bool', 'int', 'float'];
function builtin(index, file, name) {
    if (name !== 'str' && !NUMERIC.includes(name)) return null;
    const entry = index.files.get(file);
    if (index.symbols.get(name)?.some(def => def.file === file) ||
        entry?.importDetails?.some(detail => detail.names?.includes('*')) ||
        entry?.importBindings?.some(binding => binding.name === '*' || (binding.alias || binding.name) === name)) return null;
    return name;
}

function literal(node) {
    if (node?.type === 'integer' || node?.type === 'float') return node.text.toLowerCase().endsWith('j') ? null
        : node.type === 'integer' ? 'int' : 'float';
    if (node?.type === 'true' || node?.type === 'false') return 'bool';
    if (node?.type === 'string' && ['"', "'"].includes(node.text[0])) return 'str';
    return null;
}

// A site can name an overload family, a decorated value or several owners.
// Only inspect a unique, ordinary declaration at a confirmed site.
function target(index, callee) {
    if (callee?.tier !== 'confirmed') return null;
    const memo = index._opMemo?.('pythonCallTargets', () => new WeakMap());
    if (memo?.has(callee)) return memo.get(callee);
    const matches = (index.symbols.get(callee.name) || []).filter(def =>
        def.file === callee.file && def.className === callee.className);
    const def = matches[0];
    const answer = matches.length === 1 && def.startLine === callee.startLine && def.paramsStructured &&
        !def.decorators?.length && !def.isSignature ? def : null;
    memo?.set(callee, answer);
    return answer;
}

function argumentsOf(call, def, skip) {
    const params = def.paramsStructured.slice(skip);
    const values = new Map();
    let pos = 0;
    for (const arg of call.childForFieldName('arguments')?.namedChildren || []) {
        if (arg.type === 'comment') continue;
        if (arg.type === 'list_splat' || arg.type === 'dictionary_splat') return null;
        const named = arg.type === 'keyword_argument';
        const param = named ? params.find(p => p.name === arg.childForFieldName('name')?.text) : params[pos++];
        if (!param || param.rest || values.has(param.name)) return null;
        values.set(param.name, unwrapped(named ? arg.childForFieldName('value') : arg));
    }
    return values;
}

// Pyright can take the unwritten parameter type of an override from
// the inherited method. Resolve that slot using the same C3 walk as calls.
function inheritedMethod(index, def) {
    const parent = findDeclaringClass(index, ownerRefOf(index, def), index.symbols.get(def.name), { parentsOnly: true });
    const base = parent?.members?.[0];
    return parent && !parent.uncertain && parent.members.length === 1 && base.type === 'method' &&
        !base.decorators?.length && base.paramsStructured?.length === def.paramsStructured.length ? base : null;
}

function argumentRisk({ index, call, definition, callable, record }, def) {
    const member = !!def.className;
    if (member && !(def.type === 'method' && definition.type === 'method' &&
        record.receiver && record.receiver === definition.paramsStructured?.[0]?.name &&
        definition.file === def.file && definition.className === def.className && callable)) return null;
    const args = argumentsOf(call, def, member ? 1 : 0);
    if (!args?.size) return null;
    const base = member && def.paramsStructured.slice(1).some(p => !p.type) ? inheritedMethod(index, def) : null;
    for (const [i, param] of def.paramsStructured.entries()) {
        const arg = args.get(param.name);
        if (!arg) continue;
        const inherited = !param.type && base?.paramsStructured[i]?.name === param.name;
        const expected = inherited ? builtin(index, base.file, base.paramsStructured[i].type) : builtin(index, def.file, param.type);
        if (!expected) continue;
        let actual = literal(arg);
        if (arg.type === 'identifier' && callable) {
            const own = definition.paramsStructured?.find(p => p.name === arg.text && !p.rest);
            actual = builtin(index, definition.file, own?.type);
        }
        // bool fits int and both fit float.
        if (!actual || actual === expected ||
            (actual !== 'str' && NUMERIC.indexOf(actual) <= NUMERIC.indexOf(expected))) continue;
        // Walk the caller's scope only for a potential conflict.
        if (arg.type === 'identifier' && (!sameNode(referenceScopeNode(arg, arg.text), callable) ||
            pythonBindingSites(callable, arg.text).length !== 1)) continue;
        if (member && pythonBindingSites(callable, record.receiver).length !== 1) return null;
        return inherited ? 'inherited-argument-type-conflict' : 'argument-type-conflict';
    }
    return null;
}

// Only the result family of a single direct return, with parameters
// supplied by literals or literal defaults. No nested calls or statements.
function resultFamily(index, call, def) {
    if (!def || def.isAsync || def.isGenerator || def.className) return null;
    if (def.returnType) return builtin(index, def.file, def.returnType);
    const args = argumentsOf(call, def, 0);
    if (!args || !def.sourceSpan) return null;
    const tree = index._getParsedTree(def.file, index._readFile(def.file), index.files.get(def.file).language);
    const node = tree?.rootNode.descendantForIndex(def.sourceSpan.start, def.sourceSpan.end - 1);
    if (node?.type !== 'function_definition') return null;
    const body = node.childForFieldName('body')?.namedChildren.filter(child => child.type !== 'comment');
    if (body?.length !== 1 || body[0].type !== 'return_statement') return null;
    const value = unwrapped(body[0].firstNamedChild);
    const typeOf = expr => {
        if (expr?.type !== 'identifier') return literal(expr);
        const param = def.paramsStructured.find(p => p.name === expr.text && !p.rest);
        if (!param) return null;
        if (param.type) return builtin(index, def.file, param.type);
        if (args.has(param.name)) return literal(args.get(param.name));
        const declared = node.childForFieldName('parameters')?.namedChildren.find(p => p.childForFieldName('name')?.text === param.name);
        return literal(declared?.childForFieldName('value'));
    };
    if (value?.type !== 'binary_operator') return typeOf(value);
    const left = typeOf(unwrapped(value.childForFieldName('left')));
    const right = typeOf(unwrapped(value.childForFieldName('right')));
    const op = value.childForFieldName('operator')?.type;
    if (!left || !right || !['+', '-', '*'].includes(op)) return null;
    if (NUMERIC.includes(left) && NUMERIC.includes(right)) return 'number';
    return op === '+' && left === 'str' && right === 'str' ? 'str' : null;
}

function operatorRisk({ index, call, callees }, def, value) {
    const op = value.parent;
    if (op?.type !== 'binary_operator' || op.childForFieldName('operator')?.type !== '+') return null;
    const peer = unwrapped(op.childForFieldName(sameNode(op.childForFieldName('left'), value) ? 'right' : 'left'));
    let other = literal(peer);
    if (peer?.type === 'call') {
        const callee = peer.childForFieldName('function');
        const name = callee?.childForFieldName('attribute') || callee;
        const hits = callees?.filter(row => row.siteProvenance?.some(site =>
            site.start === name?.startIndex && site.end === name?.endIndex));
        if (hits?.length !== 1) return null;
        other = resultFamily(index, peer, target(index, hits[0]));
    }
    if (!other) return null;
    const own = resultFamily(index, call, def);
    return own && (own === 'str') !== (other === 'str') ? 'operator-type-conflict' : null;
}

function writtenCallRisk(context) {
    const { index, call, candidates, reason } = context;
    if (candidates.length !== 1 || candidates[0].tier !== 'confirmed') return null;
    let value = call;
    while (value.parent?.type === 'parenthesized_expression') value = value.parent;
    const checkArgs = reason === 'argument-compatibility-unverified' || reason === 'call-interface-unverified';
    if (!checkArgs && value.parent?.type !== 'expression_statement' && value.parent?.type !== 'binary_operator') return null;
    const def = target(index, candidates[0]);
    if (!def) return null;
    if (def.isAsync && !def.isGenerator && value.parent?.type === 'expression_statement') return 'discarded-coroutine';
    if (checkArgs) {
        const risk = argumentRisk(context, def);
        if (risk) return risk;
    }
    return operatorRisk(context, def, value);
}

module.exports = { writtenCallRisk };
