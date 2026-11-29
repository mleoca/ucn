'use strict';

const { familyOf, referenceScope } = require('../languages/lexical-scope');
const { jsString } = require('../languages/static-js');
const { jsBoundValue, jsImportBinding, jsUnwrap, jsIsParameter, jsWrittenNames } = require('./loaded-modules');
const { codeUnitCompare } = require('./shared');
const { CALLABLE_NODES } = require('./ast-analysis');

const SCRIPT_METHODS = new Set(['addInitScript', 'addScriptTag', 'evaluate', 'evaluateOnNewDocument']);

function contextFor(index, file) {
    const entry = index.files.get(file);
    if (familyOf(entry?.language) !== 'js') return null;
    let tree;
    try { tree = index._getParsedTree(file, index._readFile(file), entry.language); } catch { return null; }
    return tree && { tree, entry, sites: new Map(), scopeMemo: new Map() };
}

/** The actual AST call at a parser record, including chains with a shared start. */
function callAt(ctx, record) {
    if (!Number.isInteger(record.callStart) || !Number.isInteger(record.callEnd)) return null;
    let node = ctx.tree.rootNode.descendantForIndex(record.callStart);
    while (node && node.startIndex >= record.callStart && node.endIndex <= record.callEnd) {
        if (node.type === 'call_expression' && node.startIndex === record.callStart && node.endIndex === record.callEnd) return node;
        node = node.parent;
    }
    return null;
}

function localTarget(node, def, ctx) {
    if (node?.type !== 'identifier' || node.text !== def.name || ctx.entry.relativePath !== def.relativePath ||
        jsWrittenNames(ctx.tree).has(node.text)) return false;
    const scope = referenceScope(node, ctx.entry.language, ctx.scopeMemo);
    if (scope?.defRows?.length === 1) return scope.defRows[0] + 1 === def.startLine;
    return scope === 'module' && !def.lexicalScopeStartLine && !def.className &&
        ctx.entry.symbols.filter(s => s.name === def.name && !s.lexicalScopeStartLine && !s.className).length === 1;
}

function constantValue(node, ctx) {
    const value = jsBoundValue(node, ctx);
    return value?.parent?.parent?.child(0)?.type === 'const' ? value : null;
}

/** Playwright's object overload accepts an in-memory script in its content field. */
function scriptArgument(call, method) {
    const arg = jsUnwrap(call.childForFieldName('arguments')?.namedChildren.find(child => child.type !== 'comment'));
    if (arg?.type !== 'object') return method === 'addScriptTag' ? null : arg;
    if (method !== 'addInitScript' && method !== 'addScriptTag') return null;
    const fields = arg.namedChildren.filter(node => node.type !== 'comment');
    if (fields.some(field => field.type !== 'shorthand_property_identifier' &&
        (field.type !== 'pair' || field.childForFieldName('key')?.type !== 'property_identifier'))) return null;
    if (fields.some(field => ['path', 'url'].includes((field.childForFieldName('key') || field).text))) return null;
    const content = fields.filter(field => (field.childForFieldName('key') || field).text === 'content');
    return content.length === 1 ? content[0].childForFieldName('value') || content[0] : null;
}

/** Work backwards along string construction only. A function's returned value is a different source. */
function serializedSources(arg, def, ctx) {
    const sources = new Map();
    const pending = [[arg, false]];
    const seen = new Set();
    while (pending.length) {
        const [expression, converted] = pending.pop();
        const node = jsUnwrap(expression);
        if (!node) continue;
        const key = node.startIndex + ':' + node.endIndex + ':' + converted;
        if (seen.has(key)) continue;
        seen.add(key);
        if (node.type === 'binary_expression' && node.childForFieldName('operator')?.type === '+') {
            pending.push([node.childForFieldName('left'), true], [node.childForFieldName('right'), true]);
        } else if (node.type === 'template_string') {
            for (const child of node.namedChildren) {
                if (child.type === 'template_substitution') pending.push([child.namedChild(0), true]);
            }
        } else if (node.type === 'call_expression') {
            const callee = node.childForFieldName('function');
            if (callee?.type === 'member_expression' && callee.childForFieldName('property')?.text === 'toString' &&
                !node.childForFieldName('arguments')?.namedChildCount) pending.push([callee.childForFieldName('object'), true]);
        } else if (node.type === 'identifier' || node.type === 'shorthand_property_identifier') {
            if (converted) {
                const expected = ctx.imports.get(node.text);
                if (localTarget(node, def, ctx) || (expected && jsImportBinding(node, ctx) === expected)) {
                    sources.set(node.startIndex, node);
                    continue;
                }
            }
            const value = constantValue(node, ctx);
            if (value) pending.push([value, converted]);
        }
    }
    return sources.values();
}

function serializedScriptHints(index, def, options) {
    const owner = index.files.get(def.file);
    if (def.type !== 'function' || def.isMethod || familyOf(owner?.language) !== 'js') return [];
    const exportedNames = new Set((owner.exportDetails || [])
        .filter(item => !def.lexicalScopeStartLine && !item.source && item.name === def.name &&
            (item.type === 'named' || item.type === 'default'))
        .map(item => item.type === 'default' ? 'default' : item.alias || item.name));
    const candidateFiles = new Set();
    for (const method of SCRIPT_METHODS) {
        for (const file of index.getCalleeFiles(method) || []) candidateFiles.add(file);
    }
    const hints = [];
    let stableExport;
    for (const file of candidateFiles) {
        const entry = index.files.get(file);
        if (!entry || options.exclude?.length && !index.matchesFilters(entry.relativePath, { exclude: options.exclude })) continue;
        const imports = new Map((entry.importBindings || [])
            .filter(b => (b.kind === 'named' || b.kind === 'default') && exportedNames.has(b.kind === 'default' ? 'default' : b.name) &&
                entry.moduleResolved?.[b.module] === def.relativePath)
            .map(b => [b.alias || b.name, b]));
        if (file !== def.file) {
            if (!imports.size) continue;
            if (stableExport === undefined) {
                const source = contextFor(index, def.file);
                stableExport = source && !jsWrittenNames(source.tree).has(def.name);
            }
            if (!stableExport) continue;
        }
        const ctx = contextFor(index, file);
        if (!ctx) continue;
        ctx.imports = imports;
        for (const record of index.getCachedCalls(file) || []) {
            if (!SCRIPT_METHODS.has(record.name)) continue;
            const call = callAt(ctx, record);
            const callee = call?.childForFieldName('function');
            if (callee?.type !== 'member_expression' || callee.childForFieldName('property')?.text !== record.name) continue;
            for (const source of serializedSources(scriptArgument(call, record.name), def, ctx)) {
                hints.push({ kind: 'possible-script-use', sinkEvidence: 'method-name', file: entry.relativePath,
                    line: source.startPosition.row + 1, column: source.startPosition.column, reference: source.text,
                    sinkLine: call.startPosition.row + 1, sinkColumn: call.startPosition.column, sink: callee.text });
            }
        }
    }
    return hints.sort((a, b) => codeUnitCompare(a.file, b.file) || a.line - b.line || a.column - b.column ||
        a.sinkLine - b.sinkLine || a.sinkColumn - b.sinkColumn);
}

function dispatchLiterals(index, def, ctx, call) {
    const values = new Map();
    const recordLiteral = expression => {
        const node = jsUnwrap(expression);
        if (!node) return;
        if (node.type === 'ternary_expression') {
            recordLiteral(node.childForFieldName('consequence'));
            recordLiteral(node.childForFieldName('alternative'));
            return;
        }
        const value = jsString(node);
        if (value && !values.has(value)) values.set(value, { value, file: def.relativePath, line: node.startPosition.row + 1 });
    };
    const callee = call.childForFieldName('function');
    const operands = [callee?.childForFieldName('index'), ...call.childForFieldName('arguments').namedChildren];
    const positions = new Set();
    for (const operand of operands) {
        if (!operand) continue;
        recordLiteral(operand);
        if (operand.type !== 'identifier') continue;
        recordLiteral(constantValue(operand, ctx));
        if (jsWrittenNames(ctx.tree).has(operand.text) || !jsIsParameter(operand, ctx)) continue;
        const at = def.paramsStructured?.findIndex(p => p.name === operand.text) ?? -1;
        if (at >= 0) positions.add(at);
    }
    if (positions.size) {
        for (const row of index.getCachedCalls(def.file) || []) {
            if (row.name !== def.name || row.isMethod) continue;
            const caller = callAt(ctx, row);
            if (!localTarget(caller?.childForFieldName('function'), def, ctx)) continue;
            const args = caller.childForFieldName('arguments')?.namedChildren.filter(arg => arg.type !== 'comment') || [];
            for (const at of positions) {
                if (!args.slice(0, at + 1).some(arg => arg.type === 'spread_element')) recordLiteral(args[at]);
            }
        }
    }
    return [...values.values()].sort((a, b) => a.line - b.line || codeUnitCompare(a.value, b.value));
}

/** A computed member's name comes from runtime data. Offer a textual trail at the expanded node. */
function computedDispatchHints(index, def) {
    const entry = index.files.get(def.file);
    const sites = (entry?.computedDispatchSites || []).filter(site => site.line >= def.startLine && site.line <= def.endLine);
    if (!sites.length) return [];
    const ctx = contextFor(index, def.file);
    const hints = [];
    for (const site of sites) {
        const row = site.line - 1;
        const calls = ctx?.tree.rootNode.descendantsOfType('call_expression', { row, column: 0 }, { row: row + 1, column: 0 })
            .filter(node => node.startPosition.row === row && node.text === site.expression);
        const call = calls?.find(node => {
            let scope = node.parent;
            while (scope && !CALLABLE_NODES.has(scope.type)) scope = scope.parent;
            return scope && scope.startIndex === def.sourceSpan?.start && scope.endIndex === def.sourceSpan?.end;
        });
        if (calls?.length && !call) continue;
        const owner = index.findEnclosingFunction(def.file, site.line, true,
            call && { column: call.startPosition.column, callStart: call.startIndex });
        if (!owner || owner.bindingId !== def.bindingId || owner.name !== def.name || owner.startLine !== def.startLine) continue;
        const literals = call ? dispatchLiterals(index, def, ctx, call) : [];
        hints.push({ kind: 'computed-dispatch', file: def.relativePath, line: site.line, expression: site.expression,
            ...(literals.length > 0 && { searchLiterals: literals }) });
    }
    return hints.sort((a, b) => a.line - b.line || codeUnitCompare(a.expression, b.expression));
}

module.exports = { serializedScriptHints, computedDispatchHints };
