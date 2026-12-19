'use strict';

const { sameNode } = require('../languages/utils');

// A small closed expression language for an arrow held by an unchanged
// written type. Both revisions must produce the SAME primitive, independently
// of inference. Only simple parameters, their declared fields, and literal
// constants are in scope. No calls, writes, nested scopes or control flow.
const field = (node, name) => node?.childForFieldName(name);
const only = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;
const topLevel = node => node?.parent?.type === 'program' ||
    (node?.parent?.type === 'export_statement' && node.parent.parent?.type === 'program');
const primitive = type => type?.type === 'predefined_type' && ['number', 'string'].includes(type.text) ? type.text : null;

function literal(node) {
    if (node?.type === 'string' && !node.text.includes('\\')) return 'string';
    if (node?.type === 'number') {
        const text = node.text;
        if (text.endsWith('n') || text[0] === '0' && text.length > 1 && '0123456789_'.includes(text[1])) return null;
        return 'number';
    }
    return null;
}

// A plain alias, a one-parameter alias returning that parameter, or an
// interface whose calls all write the same result. Inheritance is a single
// base with no additional calls. None of this widens verify's call shapes.
function signatureOf(written, async, read, unshadowed) {
    const generic = written?.type === 'generic_type';
    const name = generic ? field(written, 'name') : written;
    if (name?.type !== 'type_identifier') return null;
    let declaration = read(name.text);
    if (!declaration) return null;
    let { node, file } = declaration;
    if (!topLevel(node) || node.hasError) return null;
    const parameter = field(node, 'type_parameters');
    const argument = generic && primitive(only(field(written, 'type_arguments')));
    if (generic ? !argument || only(only(parameter))?.type !== 'type_identifier' : parameter) return null;
    const base = node.namedChildren.find(child => child.type === 'extends_type_clause');
    if (base) {
        if (generic || only(base)?.type !== 'type_identifier' ||
            !field(node, 'body')?.namedChildren.every(member => member.type === 'property_signature')) return null;
        declaration = read(only(base).text, file);
        if (!declaration) return null;
        ({ node, file } = declaration);
        if (!topLevel(node) || node.hasError || field(node, 'type_parameters') ||
            node.namedChildren.some(child => child.type === 'extends_type_clause')) return null;
    }
    const value = field(node, 'value');
    const signatures = value ? [value] : field(node, 'body')?.namedChildren;
    if (!signatures?.length) return null;
    let result;
    for (const signature of signatures) {
        if (!['function_type', 'call_signature'].includes(signature.type) || field(signature, 'type_parameters')) return null;
        let type = field(signature, 'return_type');
        if (type?.type === 'type_annotation') type = only(type);
        if (async) {
            if (type?.type !== 'generic_type' || field(type, 'name')?.text !== 'Promise' ||
                only(parameter)?.text === 'Promise' || !unshadowed?.(file, 'Promise')) return null;
            type = only(field(type, 'type_arguments'));
        }
        const current = generic && type?.type === 'type_identifier' && type.text === only(parameter).text
            ? argument : primitive(type);
        if (!current || (result && current !== result)) return null;
        result = current;
    }
    return { signatures, file, result, parameterName: only(parameter)?.text };
}

function operandType(expression, parameters, constants, signature, read, fallback) {
    if (expression.type === 'identifier' && !fallback && constants.has(expression.text)) return constants.get(expression.text);
    const member = expression.type === 'member_expression';
    const receiver = member ? field(expression, 'object') : expression;
    if (receiver?.type !== 'identifier' || !parameters.includes(receiver.text)) return null;
    const offset = parameters.indexOf(receiver.text);
    if (fallback && (!member || !field(expression, 'optional_chain'))) return null;
    for (const call of signature.signatures) {
        const args = field(call, 'parameters')?.namedChildren;
        const parameter = args?.[offset];
        if (!parameter || !['required_parameter', 'optional_parameter'].includes(parameter.type) ||
            !args.slice(0, offset + 1).every(arg => field(arg, 'pattern')?.type === 'identifier') ||
            (!fallback && parameter.type === 'optional_parameter')) return null;
        let type = only(field(parameter, 'type'));
        if (member) {
            if (type?.type !== 'type_identifier' || type.text === signature.parameterName) return null;
            const declaration = read(type.text, signature.file)?.node;
            if (!topLevel(declaration) || declaration.hasError || field(declaration, 'type_parameters') ||
                declaration.namedChildren.some(child => child.type === 'extends_type_clause')) return null;
            const property = field(expression, 'property');
            const fields = field(declaration, 'body')?.namedChildren.filter(child =>
                field(child, 'name')?.text === property?.text);
            if (fields?.length !== 1 || fields[0].type !== 'property_signature' ||
                (!fallback && fields[0].children.some(child => child.type === '?'))) return null;
            type = only(field(fields[0], 'type'));
        }
        if (primitive(type) !== signature.result) return null;
    }
    return signature.result;
}

function stableArrowResult(node, { bindingDeclaration: read, unshadowedType }, returned) {
    if (typeof read !== 'function' || node.hasError) return null;
    let arrow = node;
    let owner = node.parent;
    let written;
    const statements = [];
    if (returned) {
        if (node.type !== 'function_declaration' || !topLevel(node) || field(node, 'type_parameters') ||
            field(node, 'parameters')?.namedChildCount !== 0) return null;
        owner = node;
        written = only(field(node, 'return_type'));
        statements.push(...field(node, 'body').namedChildren);
        const last = statements.pop();
        arrow = last?.type === 'return_statement' ? only(last) : null;
    } else {
        if (owner?.type !== 'variable_declarator' || !topLevel(owner.parent) ||
            owner.parent.type !== 'lexical_declaration' || !sameNode(field(owner, 'value'), arrow)) return null;
        written = only(field(owner, 'type'));
    }
    const body = field(arrow, 'body');
    if (!written || arrow?.type !== 'arrow_function' || field(arrow, 'type_parameters') ||
        field(arrow, 'return_type') || body?.type !== 'statement_block' || owner.hasError ||
        owner.descendantsOfType('comment').length) return null;
    const formal = field(arrow, 'parameters');
    if (formal && !formal.namedChildren.every(arg => arg.type === 'required_parameter')) return null;
    const parameters = formal ? formal.namedChildren.map(arg => only(arg)) : [field(arrow, 'parameter')];
    if (!parameters.every(arg => arg?.type === 'identifier' && !arg.text.includes('\\'))) return null;
    const names = parameters.map(arg => arg.text);
    const signature = signatureOf(written, arrow.firstChild.type === 'async', read, unshadowedType);
    if (!signature) return null;
    statements.push(...body.namedChildren);
    const last = statements.pop();
    const result = last?.type === 'return_statement' && only(last);
    if (!result) return null;

    // Keep the entire owner around the proven substitutions, including
    // whitespace around return and the optional-chain/fallback expression.
    const constants = new Map();
    const key = [signature.result];
    const text = owner.text;
    let start = owner.startIndex;
    const mask = expression => {
        key.push(text.slice(start - owner.startIndex, expression.startIndex - owner.startIndex));
        start = expression.endIndex;
    };
    for (const statement of statements) {
        if (statement.type !== 'lexical_declaration' || statement.firstChild.type !== 'const') return null;
        const binding = only(statement);
        const name = field(binding, 'name');
        let value = field(binding, 'value');
        if (name?.type !== 'identifier' || names.includes(name.text) || constants.has(name.text) ||
            name.text.includes('\\') || field(binding, 'type')) return null;
        if (field(value, 'operator')?.text === '??') {
            if (!sameNode(statement.parent, body) ||
                !operandType(field(value, 'left'), names, constants, signature, read, true)) return null;
            value = field(value, 'right');
        }
        if (literal(value) !== signature.result) return null;
        constants.set(name.text, signature.result);
        mask(value);
    }
    const operators = signature.result === 'number' ? ['+', '-', '*'] : ['+'];
    const fits = (expr, depth) => {
        if (!expr || depth > 8) return false;
        if (expr.type === 'binary_expression') return operators.includes(field(expr, 'operator')?.text) &&
            fits(field(expr, 'left'), depth + 1) && fits(field(expr, 'right'), depth + 1);
        return literal(expr) === signature.result || !!operandType(expr, names, constants, signature, read, false);
    };
    if (!fits(result, 0)) return null;
    mask(result);
    key.push(text.slice(start - owner.startIndex),
        result.descendantsOfType(['identifier', 'property_identifier']).map(ref => ref.text));
    return JSON.stringify(key);
}

module.exports = { stableArrowResult };
