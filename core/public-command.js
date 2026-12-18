'use strict';

const path = require('node:path');
const { CANONICAL_COMMANDS, FLAG_APPLICABILITY } = require('./registry');
const { UcnError } = require('./errors');

const NAME_COMMANDS = new Set(['show', 'find', 'usages', 'trace', 'tests', 'plan']);

function parseSourceTarget(arg, params) {
    const value = String(arg || '').trim();
    if (typeof params.file === 'string' && !params.file.trim()) return { ...params, name: arg };
    // `source <file> --range=N-M`: the positional is the file (fix #433). A
    // positional beside an explicit file stays a name, which the handler
    // refuses with the range.
    if (params.range != null) {
        if (!String(params.file || '').trim() && value) return { ...params, file: value, range: params.range };
        return { ...params, ...(value && { name: value }), range: params.range };
    }
    // Apart from an optional drive letter, a single colon is a line
    // request. A named handle has another colon and stays a symbol.
    const target = value.match(/^((?:[A-Za-z]:[\\/])?[^:]+):(\d+(?:-\d+)?)$/) ||
        value.match(/^(.+?)\s+(\d+(?:-\d+)?)$/);
    if (target) {
        const [, file, range] = target;
        // Preserve a conflicting target for the shared validation error.
        // Silently preferring --file extracts lines from a different file.
        if (params.file && path.normalize(String(params.file)) !== path.normalize(file)) {
            return { ...params, name: value, range };
        }
        return { ...params, file, range };
    }
    return { ...params, name: arg };
}

/** Normalize MCP and direct execute() targets before any path checks. */
function sourceRangeTarget(params) {
    if (typeof params.name !== 'string' || !params.name.trim()) return params;
    const { name, ...rest } = params;
    const target = parseSourceTarget(name, rest);
    return target.range == null ? params : target;
}

// Handles copied from UCN stay relative to the repository. An explicit
// ./ addresses the selected directory instead, even with a root namesake.
// Leave search terms and ordinary symbol names alone.
function scopeProjectPaths(command, params, scope) {
    const scoped = { ...params };
    const relative = value => typeof value === 'string' &&
        (value.startsWith('./') || value.startsWith('.' + path.sep));
    for (const key of ['file', 'in']) {
        if (relative(scoped[key])) scoped[key] = path.join(scope, scoped[key]);
    }
    if (command !== 'search' && relative(scoped.name) &&
        (command === 'source' || /:\d+(?::|$)/.test(scoped.name))) {
        scoped.name = path.join(scope, scoped.name);
    }
    return scoped;
}

/** Build normalized execute() params from the shared CLI-style positional arg. */
function buildPublicParams(command, arg, params = {}) {
    // A flag we warned has no effect must not reach the engine or formatter.
    // Forward unsupported shell modes for validatePublicParams to refuse.
    const accepted = FLAG_APPLICABILITY[command] || [];
    const clean = {};
    for (const [key, value] of Object.entries(params)) {
        if (accepted.includes(key) || ((key === 'raw' || key === 'lines') && value)) clean[key] = value;
    }
    return withoutUnset(subjectParams(command, arg, clean));
}

/** The params with the positional argument placed as the command's subject. */
function subjectParams(command, arg, clean) {
    if (NAME_COMMANDS.has(command)) return { ...clean, name: arg || clean.name };
    switch (command) {
        case 'search': return { ...clean, term: arg || clean.term };
        case 'source': return parseSourceTarget(arg || clean.name, clean);
        // fix #283: an EXPLICIT empty-string arg must reach the handler (which
        // rejects it) instead of silently selecting diff mode — `arg ? ...`
        // made `impact ""` indistinguishable from `impact`.
        case 'impact': return { ...clean, ...(arg != null ? { name: arg } : {}) };
        case 'deps':
        case 'api':
            if (arg != null && clean.file != null && arg !== clean.file) {
                throw new UcnError(`Conflicting file targets for ${command}. Supply a file positionally or with --file.`);
            }
            return { ...clean, file: arg ?? clean.file };
        case 'check': return { ...clean, ...(arg != null ? { name: arg } : {}) };
        case 'stacktrace':
            if (arg != null && clean.stack != null && arg !== clean.stack) {
                throw new UcnError('Conflicting stack traces. Supply a trace positionally or with --stack.');
            }
            return { ...clean, stack: arg ?? clean.stack };
        default:
            if (arg != null) throw new UcnError(`${command} takes no positional argument. Put a project path before the command.`);
            return clean;
    }
}

/** A parameter that was not given has no key: the same object MCP arguments make. */
function withoutUnset(params) {
    for (const key of Object.keys(params)) {
        if (params[key] === undefined) delete params[key];
    }
    return params;
}

/**
 * What to say about a parameter a command accepts and that changes nothing,
 * or less than its name suggests, there. One text for every surface, in CLI
 * spelling: the surface renders it with formatSurfaceMessage.
 */
function noOpNotes(command, params = {}) {
    if (params.includeMethods == null) return [];
    if (command === 'trace' && params.direction !== 'callers') {
        return params.includeMethods ? ['--include-methods is already enabled for tracing callees.'] : [];
    }
    if (['impact', 'trace', 'tests', 'check'].includes(command)) {
        if (!params.includeMethods) return ["Disabling method callees does not remove caller sites. Caller evidence is always tiered."];
        return [`--include-methods has no effect on '${command}' — method calls are always tiered by receiver evidence.`];
    }
    if (command === 'show' && params.includeMethods) {
        return [`--include-methods on '${command}' affects only method-callee display for standalone-function targets — caller tiers are always evidence-based, and method targets analyze method calls by default.`];
    }
    return [];
}

function isPublicCommand(command) {
    return CANONICAL_COMMANDS.includes(command);
}

module.exports = { scopeProjectPaths, buildPublicParams, isPublicCommand, noOpNotes, parseSourceTarget, sourceRangeTarget };
