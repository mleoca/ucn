'use strict';

const { fileURLToPath, pathToFileURL } = require('node:url');
const {
    jsBoundValue, jsImportBinding, jsUnbound, jsObjectMembersWritten,
    jsRequiredSpecifier, jsRequiredMember, jsPathOf, jsUnwrap, isExact,
} = require('./loaded-modules');

/** A member imported from the named Node module, including ESM aliases. */
function nodeBuiltinMember(expression, moduleName, ctx) {
    const node = jsUnwrap(expression);
    const fromModule = name => name === moduleName || name === 'node:' + moduleName;
    if (node?.type === 'identifier') {
        const binding = jsImportBinding(node, ctx);
        if (binding) return binding.kind === 'named' && fromModule(binding.module) ? binding.name : null;
        const member = jsRequiredMember(node, ctx);
        return member && fromModule(member.module) ? member.name : null;
    }
    if (node?.type !== 'member_expression') return null;
    const object = jsUnwrap(node.childForFieldName('object'));
    const property = node.childForFieldName('property')?.text;
    if (object?.type === 'identifier') {
        const binding = jsImportBinding(object, ctx);
        if (binding && ['default', 'namespace'].includes(binding.kind) && fromModule(binding.module) &&
            !jsObjectMembersWritten(object, ctx)) return property;
    }
    const value = object?.type === 'identifier' ? jsBoundValue(object, ctx) : object;
    return fromModule(jsRequiredSpecifier(value, ctx)) ? property : null;
}

/** Exact filename or file URL, together with the line that constructs it. */
function nodeFileArgument(expression, ctx, depth = 0) {
    const node = jsUnwrap(expression);
    if (!node || depth > 12) return null;
    if (node.type === 'identifier') {
        const value = jsBoundValue(node, ctx);
        if (value) return nodeFileArgument(value, ctx, depth + 1);
    }
    const line = node.startPosition.row + 1;
    if (node.type === 'new_expression') {
        const ctor = node.childForFieldName('constructor');
        const args = node.childForFieldName('arguments')?.namedChildren || [];
        const globalURL = ctor?.type === 'identifier' && ctor.text === 'URL' && jsUnbound(ctor, ctx);
        if (args.length !== 2 || (!globalURL && nodeBuiltinMember(ctor, 'url', ctx) !== 'URL')) return null;
        const [relative, base] = args;
        if (base.type !== 'member_expression' || base.childForFieldName('object')?.type !== 'meta_property' ||
            base.childForFieldName('object')?.text !== 'import.meta' || base.childForFieldName('property')?.text !== 'url') return null;
        const specifier = jsPathOf(relative, ctx, 0);
        if (!isExact(specifier) || specifier.base) return null;
        try {
            const url = new URL(specifier.parts[0], pathToFileURL(ctx.filePath));
            return { path: fileURLToPath(url), line, isURL: true };
        } catch { return null; }
    }
    if (node.type === 'call_expression' && nodeBuiltinMember(node.childForFieldName('function'), 'url', ctx) === 'fileURLToPath') {
        const args = node.childForFieldName('arguments')?.namedChildren || [];
        const value = args.length === 1 && nodeFileArgument(args[0], ctx, depth + 1);
        return value?.isURL ? { path: value.path, line: value.line } : null;
    }
    const value = jsPathOf(node, ctx, 0);
    return isExact(value) && !value.base ? { path: value.parts[0], line } : null;
}

module.exports = { nodeBuiltinMember, nodeFileArgument };
