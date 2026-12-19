/** Python evidence that an otherwise local call merits review (fix #610).
 * These are risks, never a proof of a toolchain diagnostic. */
'use strict';

const { sameNode } = require('../languages/utils');
const { referenceScopeNode } = require('../languages/lexical-scope');
const { pythonScopeBindings } = require('./python-binding-identity');
const { ownerRefOf, findDeclaringClass } = require('./class-identity');

function unwrapped(node) {
    while (node?.type === 'parenthesized_expression' && node.namedChildCount === 1) node = node.firstNamedChild;
    return node;
}

// Python's numeric tower, in widening order.
const NUMERIC = ['bool', 'int', 'float', 'complex'];
const BUILTINS = [...NUMERIC, 'str', 'bytes'];
function declaration(index, def) {
    if (!def.sourceSpan) return null;
    const memo = index._opMemo?.('pythonCallDeclarations', () => new WeakMap());
    if (memo?.has(def)) return memo.get(def);
    const tree = index._getParsedTree(def.file, index._readFile(def.file), index.files.get(def.file).language);
    const node = tree?.rootNode.descendantForIndex(def.sourceSpan.start, def.sourceSpan.end - 1);
    const found = node?.type === 'function_definition' ? node : null;
    memo?.set(def, found);
    return found;
}

function referenceScope(index, node, name) {
    // Lexical memo keys are offsets, so never reuse them between files.
    const scopes = index._opMemo?.('pythonCallScopes', () => new WeakMap());
    let memo = scopes?.get(node.tree);
    if (!memo) { memo = new Map(); scopes?.set(node.tree, memo); }
    return referenceScopeNode(node, name, memo);
}

function builtinAt(index, file, token, name) {
    if (!token || !BUILTINS.includes(name)) return null;
    if (index.files.get(file)?.importDetails?.some(detail => detail.names?.includes('*'))) return null;
    const scope = referenceScope(index, token, name);
    return scope?.type === 'module' && !pythonScopeBindings(scope).has(name) ? name : null;
}

// An annotation sees the declaration's enclosing scope. A method, nested
// def or import in a different scope cannot hide the builtin (fix #616).
function builtin(index, def, name) {
    if (!BUILTINS.includes(name)) return null;
    return builtinAt(index, def.file, declaration(index, def)?.childForFieldName('parameters'), name);
}

function signedOperand(node) {
    return node?.type === 'unary_operator' && ['+', '-'].includes(node.childForFieldName('operator')?.type)
        ? unwrapped(node.childForFieldName('argument')) : null;
}

function literal(node) {
    const operand = signedOperand(node);
    if (operand) {
        node = operand;
        if (node?.type !== 'integer' && node?.type !== 'float') return null;
    }
    if (node?.type === 'none') return 'None';
    if (node?.type === 'concatenated_string') {
        const parts = node.namedChildren.filter(n => n.type !== 'comment').map(literal);
        return parts.length && parts.every(type => type === parts[0]) ? parts[0] : null;
    }
    if (node?.type === 'integer' || node?.type === 'float') return node.text.toLowerCase().endsWith('j') ? 'complex'
        : node.type === 'integer' ? 'int' : 'float';
    if (node?.type === 'true' || node?.type === 'false') return 'bool';
    if (node?.type === 'string' && node.firstNamedChild?.type === 'string_start') {
        const start = node.firstNamedChild.text.toLowerCase();
        if (!start.includes('t')) return start.includes('b') ? 'bytes' : 'str';
    }
    return null;
}

// Python writes a complex value such as 1 + 2j as a binary expression.
// Limit this to one operation on direct literals, where neither operand
// can overload the operator. Arithmetic on two bools yields an int.
function argumentLiteral(node) {
    if (node.type !== 'binary_operator') return literal(node);
    if (!['+', '-', '*'].includes(node.childForFieldName('operator')?.type)) return null;
    const left = NUMERIC.indexOf(literal(unwrapped(node.childForFieldName('left'))));
    const right = NUMERIC.indexOf(literal(unwrapped(node.childForFieldName('right'))));
    if (left < 0 || right < 0) return null;
    return NUMERIC[Math.max(NUMERIC.indexOf('int'), left, right)];
}

// A site can name an overload family, a decorated value or several owners.
// Only inspect a unique, ordinary declaration at a confirmed site.
function target(index, callee) {
    if (callee?.tier !== 'confirmed') return null;
    const memo = index._opMemo?.('pythonCallTargets', () => new WeakMap());
    if (memo?.has(callee)) return memo.get(callee);
    const matches = (index.symbols.get(callee.name) || []).filter(def =>
        def.file === callee.file && def.className === callee.className);
    const def = matches.find(d => d.startLine === callee.startLine);
    if (def && matches.length > 1) {
        if (def.className) return null;
        const node = declaration(index, def);
        const sites = node && pythonScopeBindings(node.tree.rootNode).get(def.name);
        if (sites?.length !== 1 || sites[0].kind !== 'def' || !sameNode(sites[0].node.parent, node)) return null;
    }
    const answer = def?.paramsStructured &&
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
        const param = named ? params.find(p => p.name === arg.childForFieldName('name')?.text) : params[pos];
        // Extra arguments captured by *args or **kwargs do not change the
        // already matched slots. Never advance past *args into keyword-only
        // parameters or treat its annotation as the type of the whole tuple.
        if (named && !param && params.some(p => p.rest && p.name.startsWith('**'))) continue;
        if (!named && param?.rest && !param.name.startsWith('**')) continue;
        if (!named && param?.keywordOnly) return null;
        if (!param || param.rest || values.has(param.name)) return null;
        if (!named) pos++;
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

// A direct isinstance test narrows an otherwise conflicting parameter
// (fix #622). Never trust a test or a type supplied by a local binding.
function guardOf(index, test) {
    test = unwrapped(test);
    if (test?.type !== 'call') return null;
    const fn = test.childForFieldName('function');
    if (fn?.type !== 'identifier' || fn.text !== 'isinstance') return null;
    const args = test.childForFieldName('arguments')?.namedChildren.filter(n => n.type !== 'comment');
    if (args?.length !== 2 || !args.every(n => n.type === 'identifier')) return null;
    for (const token of [fn, args[1]]) {
        const scope = referenceScope(index, token, token.text);
        if (scope?.type !== 'module' || pythonScopeBindings(scope).has(token.text)) return null;
    }
    return args[0].text + ':' + args[1].text;
}

// Only called for parameters with a single binding, so a successful
// assertion or an early exit stays valid for the rest of that block.
function narrowed(index, file, callable, arg, expected) {
    const wanted = arg.text + ':' + expected;
    const memo = index._opMemo?.('pythonArgumentGuards', () => new Map());
    for (let block = arg.parent; block && !sameNode(block, callable); block = block.parent) {
        if (block.type !== 'block') continue;
        const key = file + '\0' + block.startIndex;
        let guards = memo?.get(key);
        if (!guards) {
            guards = new Map();
            const parent = block.parent;
            if (['if_statement', 'elif_clause'].includes(parent?.type) && sameNode(block, parent.childForFieldName('consequence'))) {
                const guard = guardOf(index, parent.childForFieldName('condition'));
                if (guard) guards.set(guard, block.startIndex);
            }
            for (const stmt of block.namedChildren) {
                let guard;
                if (stmt.type === 'assert_statement') guard = guardOf(index, stmt.firstNamedChild);
                if (stmt.type === 'if_statement') {
                    const test = unwrapped(stmt.childForFieldName('condition'));
                    if (test?.type !== 'not_operator') continue;
                    const body = stmt.childForFieldName('consequence')?.firstNamedChild;
                    if (body?.type === 'return_statement' || body?.type === 'raise_statement') {
                        guard = guardOf(index, test.childForFieldName('argument'));
                    }
                }
                if (guard && !guards.has(guard)) guards.set(guard, stmt.endIndex);
            }
            memo?.set(key, guards);
        }
        if (guards.get(wanted) <= arg.startIndex) return true;
    }
    return false;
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
        const expected = inherited ? builtin(index, base, base.paramsStructured[i].type) : builtin(index, def, param.type);
        if (!expected) continue;
        let actual = argumentLiteral(arg);
        if (arg.type === 'call') {
            const fn = arg.childForFieldName('function');
            if (fn?.type === 'identifier') actual = builtinAt(index, definition.file, fn, fn.text);
        }
        const value = signedOperand(arg) || arg;
        if (value.type === 'identifier' && callable) {
            const own = definition.paramsStructured?.find(p => p.name === value.text && !p.rest);
            actual = builtin(index, definition, own?.type);
            if (arg.type === 'unary_operator') {
                if (!NUMERIC.includes(actual)) continue;
                if (actual === 'bool') actual = 'int';
            }
        }
        // Widening a numeric type is compatible.
        if (!actual || actual === expected ||
            (NUMERIC.includes(actual) && NUMERIC.indexOf(actual) <= NUMERIC.indexOf(expected))) continue;
        // Walk the caller's scope only for a potential conflict.
        if (value.type === 'identifier' && (!sameNode(referenceScope(index, value, value.text), callable) ||
            pythonScopeBindings(callable).get(value.text)?.length !== 1 ||
            (arg.type === 'identifier' && narrowed(index, definition.file, callable, value, expected)))) continue;
        if (member && pythonScopeBindings(callable).get(record.receiver)?.length !== 1) return null;
        return inherited ? 'inherited-argument-type-conflict' : 'argument-type-conflict';
    }
    return null;
}

// Only the result family of a single direct return, with parameters
// supplied by literals or literal defaults. No nested calls or statements.
function resultFamily(index, call, def) {
    if (!def || def.isAsync || def.isGenerator || def.className) return null;
    if (def.returnType) return builtin(index, def, def.returnType);
    const args = argumentsOf(call, def, 0);
    const node = args && declaration(index, def);
    if (!node) return null;
    const body = node.childForFieldName('body')?.namedChildren.filter(child => child.type !== 'comment');
    if (body?.length !== 1 || body[0].type !== 'return_statement') return null;
    const value = unwrapped(body[0].firstNamedChild);
    const typeOf = expr => {
        if (expr?.type !== 'identifier') return literal(expr);
        const param = def.paramsStructured.find(p => p.name === expr.text && !p.rest);
        if (!param) return null;
        if (param.type) return builtin(index, def, param.type);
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
    return op === '+' && left === right && ['str', 'bytes'].includes(left) ? left : null;
}

// Pair operands by the exact name span once per callee list (fix #630).
// Multiple rows at the same position leave the operand ambiguous.
function peerTarget(index, callees, name) {
    if (!name || !callees) return null;
    const memo = index._opMemo?.('pythonCallPeers', () => new WeakMap());
    let bySpan = memo?.get(callees);
    if (!bySpan) {
        bySpan = new Map();
        for (const row of callees) {
            for (const { start, end } of row.siteProvenance || []) {
                const key = `${start}:${end}`;
                const other = bySpan.get(key);
                bySpan.set(key, other === undefined || other === row ? row : null);
            }
        }
        memo?.set(callees, bySpan);
    }
    return target(index, bySpan.get(`${name.startIndex}:${name.endIndex}`));
}

function operatorRisk({ index, call, callees }, def, value) {
    const op = value.parent;
    if (op?.type !== 'binary_operator' || op.childForFieldName('operator')?.type !== '+') return null;
    const peer = unwrapped(op.childForFieldName(sameNode(op.childForFieldName('left'), value) ? 'right' : 'left'));
    let other = literal(peer);
    if (peer?.type === 'call') {
        const callee = peer.childForFieldName('function');
        const name = callee?.childForFieldName('attribute') || callee;
        other = resultFamily(index, peer, peerTarget(index, callees, name));
    }
    if (!other) return null;
    const own = resultFamily(index, call, def);
    const family = type => NUMERIC.includes(type) ? 'number' : type;
    return own && (own === 'None' || family(own) !== family(other)) ? 'operator-type-conflict' : null;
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
    let risk = null;
    if (def.isAsync && !def.isGenerator && value.parent?.type === 'expression_statement') risk = 'discarded-coroutine';
    if (!risk && checkArgs) risk = argumentRisk(context, def);
    if (!risk) risk = operatorRisk(context, def, value);
    if (!risk) return null;
    // A literal False disables the consequent, never its else branch.
    for (let up = call.parent; up && !sameNode(up, context.callable); up = up.parent) {
        if (up.type !== 'block') continue;
        const branch = up.parent;
        if (['if_statement', 'elif_clause'].includes(branch?.type) &&
            sameNode(up, branch.childForFieldName('consequence')) &&
            unwrapped(branch.childForFieldName('condition'))?.type === 'false') return null;
    }
    return risk;
}

module.exports = { writtenCallRisk };
