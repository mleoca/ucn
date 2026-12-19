'use strict';

// Preserve the *selected* invocation. A shared result type across overloads
// says nothing about checked exceptions, obsolete targets or ref arguments.
const field = (node, name) => node?.childForFieldName(name);
const body = node => field(node, 'body');
const nameOf = node => field(node, 'name')?.text;

function onlyEdit(before, after) {
    const left = before.tree.rootNode;
    const right = after.tree.rootNode;
    if (left.hasError || right.hasError || before.startIndex !== after.startIndex) return false;
    const a = left.text;
    const b = right.text;
    return a.slice(0, before.startIndex - left.startIndex) === b.slice(0, after.startIndex - right.startIndex) &&
        a.slice(before.endIndex - left.startIndex) === b.slice(after.endIndex - right.startIndex);
}

function returnedArgument(method) {
    const block = body(method);
    const statement = block?.firstNamedChild;
    const call = statement?.firstNamedChild;
    if (block?.namedChildCount !== 1 || statement?.type !== 'return_statement' ||
        !['method_invocation', 'invocation_expression'].includes(call?.type)) return null;
    const args = field(call, 'arguments');
    if (args?.namedChildCount !== 1) return null;
    const argument = args.firstNamedChild;
    if (argument?.type !== 'argument') return argument;
    return argument.childCount === 1 ? argument.firstNamedChild : null;
}

// A C# integer constant has value-dependent implicit conversions. Crossing
// sbyte's boundary is safe only with a unique, in-range built-in target.
const ranges = new Map([['byte', 255], ['sbyte', 127], ['short', 32767], ['ushort', 65535], ['int', 2147483647]]);
function fitsIntegralTarget(method, argument) {
    const invocation = argument.parent.parent.parent;
    const target = field(invocation, 'function');
    const owner = method.parent.parent;
    if (target?.type !== 'identifier' || owner.type !== 'class_declaration' ||
        method.parent.namedChildren.some(n => n.type.startsWith('preproc_')) ||
        owner.namedChildren.some(n => !['identifier', 'declaration_list', 'modifier'].includes(n.type) || n.text === 'partial') ||
        field(method, 'parameters')?.namedChildCount !== 0) return false;
    const candidates = method.parent.namedChildren.filter(n => nameOf(n) === target.text);
    if (candidates.length !== 1 || candidates[0].type !== 'method_declaration') return false;
    const parameters = field(candidates[0], 'parameters');
    const parameter = parameters?.firstNamedChild;
    const type = field(parameter, 'type');
    return parameters?.namedChildCount === 1 && parameter?.namedChildCount === 2 &&
        type?.type === 'predefined_type' && ranges.has(type.text) &&
        /^[0-9]+$/.test(argument.text) && Number(argument.text) <= ranges.get(type.text);
}

// Only a closed, initialized local whose sole use passes it by reference.
// No captures, parameters, other statements or opportunities for shadowing.
function refLocal(method) {
    const block = body(method);
    if (method.namedChildren.some(n => n.type === 'type_parameter_list') ||
        field(method, 'parameters')?.namedChildCount || block?.namedChildCount !== 3) return null;
    const [local, statement, result] = block.namedChildren;
    const declaration = local.firstNamedChild;
    const variable = declaration?.lastNamedChild;
    const identifier = field(variable, 'name');
    const call = statement.firstNamedChild;
    const target = field(call, 'function');
    const args = field(call, 'arguments');
    const argument = args?.firstNamedChild;
    if (local.type !== 'local_declaration_statement' || declaration?.type !== 'variable_declaration' ||
        declaration.namedChildCount !== 2 || field(declaration, 'type')?.type !== 'predefined_type' ||
        variable?.type !== 'variable_declarator' || !identifier || variable.lastNamedChild?.type !== 'integer_literal' ||
        statement.type !== 'expression_statement' || call?.type !== 'invocation_expression' ||
        target?.type !== 'identifier' || target.text === identifier.text || args?.namedChildCount !== 1 ||
        argument.childCount !== 2 || argument.firstChild.type !== 'ref' ||
        argument.lastChild.type !== 'identifier' || argument.lastChild.text !== identifier.text ||
        result.type !== 'return_statement' || result.firstNamedChild?.type !== 'integer_literal' ||
        !/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(identifier.text + target.text)) return null;
    const text = block.text;
    return [text.slice(0, identifier.startIndex - block.startIndex),
        text.slice(identifier.endIndex - block.startIndex, argument.lastChild.startIndex - block.startIndex),
        text.slice(argument.lastChild.endIndex - block.startIndex)];
}

function tryCalls(method) {
    const block = body(method);
    const section = block?.firstNamedChild;
    if (block?.namedChildCount !== 1 || section.type !== 'try_statement' || section.namedChildCount !== 2) return null;
    const handler = section.lastNamedChild;
    if (handler.type !== 'catch_clause') return null;
    const returnsConstant = node => node?.type === 'return_statement' && node.firstNamedChild?.type === 'decimal_integer_literal';
    const statements = body(section)?.namedChildren || [];
    const result = statements.pop();
    if (!returnsConstant(result) || !statements.length || body(handler)?.namedChildCount !== 1 ||
        !returnsConstant(body(handler).firstNamedChild)) return null;
    const calls = new Set();
    for (const statement of statements) {
        const call = statement.firstNamedChild;
        if (statement.type !== 'expression_statement' || call?.type !== 'method_invocation' ||
            call.namedChildCount !== 2 || field(call, 'arguments')?.namedChildCount !== 0 || !nameOf(call)) return null;
        calls.add(nameOf(call));
    }
    return { calls, handler, result };
}

function preservesHandler(before, after) {
    const prior = tryCalls(before);
    const next = tryCalls(after);
    if (!prior || !next || prior.result.text !== next.result.text) return false;
    const sameHandler = prior.handler.text === next.handler.text;
    // Keep every original source of a checked exception. A replacement
    // catch is accepted only for the platform's unchecked exception.
    if (sameHandler) {
        for (const name of prior.calls) if (!next.calls.has(name)) return false;
    } else {
        const parameter = next.handler.firstNamedChild;
        if (parameter?.type !== 'catch_formal_parameter' || parameter.namedChildCount !== 2 ||
            nameOf(parameter) !== nameOf(prior.handler.firstNamedChild) || !nameOf(parameter) ||
            parameter.firstNamedChild.text !== 'RuntimeException' ||
            body(prior.handler).text !== body(next.handler).text ||
            after.tree.rootNode.namedChildren.some(n => n.type === 'import_declaration' &&
                (n.namedChildren.some(c => c.type === 'asterisk') || n.firstNamedChild?.lastNamedChild?.text === 'RuntimeException')) ||
            after.tree.rootNode.descendantsOfType(['identifier', 'type_parameter']).some(n =>
                n.text === 'RuntimeException' || n.firstNamedChild?.text === 'RuntimeException')) return false;
    }
    for (const name of next.calls) {
        if (sameHandler && prior.calls.has(name)) continue;
        const methods = after.parent.namedChildren.filter(n => nameOf(n) === name);
        const method = methods[0];
        if (methods.length !== 1 || method.type !== 'method_declaration' || field(method, 'parameters')?.namedChildCount ||
            field(method, 'type')?.type !== 'void_type' || method.firstNamedChild?.text !== 'static' ||
            method.namedChildCount !== 5 || body(method)?.namedChildCount !== 0) return false;
    }
    return true;
}

function preservedMethodCall(index, change, syntax) {
    if (syntax !== 'java' && syntax !== 'csharp') return false;
    const [before, after] = change.callExpressionNodes;
    if (before?.type !== 'method_declaration' || after?.type !== 'method_declaration') return false;
    const a = returnedArgument(before);
    const b = returnedArgument(after);
    if (a && b && onlyEdit(a, b)) {
        const boolean = node => ['boolean_literal', 'true', 'false'].includes(node.type);
        if (boolean(a) && boolean(b)) return true;
        if (syntax === 'csharp' && a.type === 'integer_literal' && b.type === 'integer_literal') {
            return fitsIntegralTarget(after, b);
        }
    }
    if (!body(before) || !body(after) || !onlyEdit(body(before), body(after))) return false;
    if (syntax === 'csharp') {
        const local = refLocal(before);
        return !!local && JSON.stringify(local) === JSON.stringify(refLocal(after));
    }
    return index.files.size === 1 && after.parent?.type === 'class_body' && preservesHandler(before, after);
}

module.exports = { preservedMethodCall };
