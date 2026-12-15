'use strict';

const path = require('node:path');
const { langTraits } = require('../languages');
const { sameNode } = require('../languages/utils');
const { isTestFile } = require('./discovery');
const { jsBoundValue, jsUnbound, jsUnwrap, jsObjectMembersWritten } = require('./loaded-modules');
const { nodeBuiltinMember, nodeFileArgument } = require('./node-file-arguments');
const { codeUnitCompare } = require('./shared');
const { indexedContent, digestOf } = require('./source-memo');
const { unitLabel } = require('./test-units');

const LAUNCHERS = new Set(['fork', 'spawn', 'spawnSync', 'execFile', 'execFileSync']);
const argumentsOf = call => call.childForFieldName('arguments')?.namedChildren.filter(arg => arg.type !== 'comment') || [];

function nodeExecutable(value, ctx) {
    const node = jsUnwrap(value);
    if (node?.type === 'member_expression' && node.childForFieldName('property')?.text === 'execPath') {
        const object = node.childForFieldName('object');
        if (object?.type === 'identifier' && object.text === 'process' && jsUnbound(object, ctx) &&
            !jsObjectMembersWritten(object, ctx)) return true;
    }
    return node && nodeBuiltinMember(node, 'process', ctx) === 'execPath';
}

// Only the command and entry arguments are needed. A spread, an elision or
// a flag before the entry point keeps the program being launched unknown.
function arrayItem(array, at) {
    const items = array?.children.filter(child => child.type !== 'comment');
    return array?.type === 'array' && items[at * 2 + 1]?.isNamed && items[at * 2 + 1].type !== 'spread_element'
        ? items[at * 2 + 1] : null;
}

// spawn(cmd[0], cmd.slice(1)): read the program and its script from the
// SAME alternative of one vector. Neither a matching string elsewhere in
// argv nor another arm of a conditional identifies the entry.
function commandVector(executable, argv, ctx) {
    if (executable?.type !== 'subscript_expression' || executable.childForFieldName('index')?.text !== '0' ||
        argv?.type !== 'call_expression') return null;
    const slice = argv.childForFieldName('function');
    const args = argumentsOf(argv);
    if (slice?.type !== 'member_expression' || slice.childForFieldName('property')?.text !== 'slice' ||
        args.length !== 1 || args[0].type !== 'number' || args[0].text !== '1') return null;
    const name = executable.childForFieldName('object');
    const receiver = slice.childForFieldName('object');
    if (name?.type !== 'identifier' || receiver?.type !== 'identifier' || name.text !== receiver.text) return null;
    const vector = jsBoundValue(name, ctx);
    if (!vector || !sameNode(vector, jsBoundValue(receiver, ctx))) return null;
    // A mutable array can lose its first elements through a method or
    // another binding. Only accept reads of those elements, slices and copies.
    for (const use of ctx.tree.rootNode.descendantsOfType('identifier')) {
        if (use.text !== name.text) continue;
        const parent = use.parent;
        if (parent?.type === 'variable_declarator' && sameNode(parent.childForFieldName('name'), use)) continue;
        if (parent?.type === 'spread_element') continue;
        if (parent?.type === 'subscript_expression' && sameNode(use, parent.childForFieldName('object'))) continue;
        if (parent?.type === 'member_expression' && parent.childForFieldName('property')?.text === 'slice' &&
            parent.parent?.type === 'call_expression') continue;
        return null;
    }
    return vector;
}

function entryArguments(call, launcher, ctx) {
    const [program, argv, options] = argumentsOf(call);
    if (!program) return [];
    if (launcher === 'fork') return [{ script: program, options: options || (argv?.type === 'array' ? null : argv) }];
    if (nodeExecutable(program, ctx)) {
        const script = arrayItem(argv, 0);
        return script ? [{ script, options }] : [];
    }
    const vector = commandVector(program, argv, ctx);
    const conditional = vector?.type === 'ternary_expression';
    const vectors = conditional ? ['consequence', 'alternative'].map(field => vector.childForFieldName(field)) : [vector];
    return vectors.filter(array => nodeExecutable(arrayItem(array, 0), ctx) && arrayItem(array, 1))
        .map(array => ({ script: arrayItem(array, 1), options, conditional }));
}

function launchEntry(argument, launcher, ctx) {
    const entry = nodeFileArgument(argument.script, ctx);
    if (!entry?.path || entry.path.startsWith('-') || (entry.isURL && launcher !== 'fork')) return null;
    let cwd;
    if (argument.options) {
        if (argument.options.type !== 'object') return null;
        const pairs = argument.options.namedChildren.filter(node => node.type !== 'comment');
        // A computed option or a spread may replace cwd, execPath or shell.
        if (pairs.some(pair => pair.type !== 'pair' || pair.childForFieldName('key')?.type !== 'property_identifier')) return null;
        for (const pair of pairs) {
            const key = pair.childForFieldName('key').text;
            const value = pair.childForFieldName('value');
            if ((key === 'shell' && value.type !== 'false') || (key === 'execPath' && !nodeExecutable(value, ctx))) return null;
            if (key === 'cwd') cwd = nodeFileArgument(value, ctx);
            // fork can be placed in eval / preload mode by explicit flags.
            if (key === 'execArgv') return null;
        }
    }
    if (!path.isAbsolute(entry.path) && !path.isAbsolute(cwd?.path || '')) return null;
    const file = path.resolve(cwd?.path || path.dirname(ctx.filePath), entry.path);
    return { file, pathLine: entry.line, ...(cwd && { cwdLine: cwd.line }) };
}

// The first path in a breadth-first walk is a shortest file-import path.
// The path says only that the invoked program can load the target's file.
function entryPaths(index, targets, depth) {
    const paths = new Map();
    for (const target of targets.slice().sort(codeUnitCompare)) {
        if (index.files.has(target)) paths.set(target, [index.files.get(target).relativePath]);
    }
    for (const [file, steps] of paths) {
        if (steps.length > depth) continue;
        for (const importer of [...(index.exportGraph.get(file) || [])].sort(codeUnitCompare)) {
            const entry = index.files.get(importer);
            if (entry && !paths.has(importer)) paths.set(importer, [entry.relativePath, ...steps]);
        }
    }
    return paths;
}

// A launcher and its entry argument depend only on this file. Keep plain
// locations for the lifetime of the indexed entry, never tree-sitter nodes,
// graph reachability, runner settings or a previous query's test labels.
const launchSites = new WeakMap();

function launchesIn(index, filePath, entry) {
    let source;
    try { source = index._readFile(filePath); } catch { return []; }
    const key = indexedContent(index, filePath, entry, source) &&
        digestOf([filePath, entry.language, entry.hash, entry.importBindings, entry.moduleResolved]);
    const cached = launchSites.get(entry);
    if (key && cached?.key === key) return cached.sites;
    const tree = index._getParsedTree(filePath, source, entry.language);
    if (!tree) return [];
    const ctx = { tree, filePath, entry, sites: new Map() };
    const names = new Set(LAUNCHERS);
    for (const binding of entry.importBindings || []) {
        if (LAUNCHERS.has(binding.name) && binding.alias) names.add(binding.alias);
    }
    const sites = [];
    for (const call of tree.rootNode.descendantsOfType('call_expression')) {
        const callee = call.childForFieldName('function');
        if (!names.has(callee?.type === 'identifier' ? callee.text : callee?.childForFieldName('property')?.text)) continue;
        const launcher = nodeBuiltinMember(callee, 'child_process', ctx);
        if (!LAUNCHERS.has(launcher)) continue;
        for (const argument of entryArguments(call, launcher, ctx)) {
            const located = launchEntry(argument, launcher, ctx);
            if (!located) continue;
            sites.push({
                ...located, launcher, line: call.startPosition.row + 1, column: call.startPosition.column,
                callStart: call.startIndex, callEnd: call.endIndex, conditional: argument.conditional,
            });
        }
    }
    if (key) launchSites.set(entry, { key, sites });
    return sites;
}

function integrationCandidates(index, model, targets, depth, exclude) {
    if (!targets.length) return [];
    const paths = entryPaths(index, targets, depth);
    const candidates = [];
    for (const [filePath, entry] of index.files) {
        if (langTraits(entry.language)?.testRunnerFamily !== 'javascript' ||
            !entry.imports?.some(mod => mod === 'child_process' || mod === 'node:child_process') ||
            (exclude?.length && !index.matchesFilters(entry.relativePath, { exclude }))) continue;
        for (const site of launchesIn(index, filePath, entry)) {
            const importPath = paths.get(site.file);
            if (!importPath) continue;
            if (!isTestFile(entry.relativePath, entry.language) && !model.testRangesOf(filePath).length) break;
            const { line, callStart, callEnd } = site;
            const unit = model.unitAt(filePath, { line, callStart, callEnd });
            const role = model.roleOf(filePath);
            const runner = role === 'tests' && model.runnerOf(filePath)?.id;
            const scope = unit?.kind === 'test' ? 'test' : role === 'tests' ? 'test-file' : 'test-path-script';
            candidates.push({
                file: entry.relativePath, line: site.line, column: site.column, launcher: site.launcher, entry: importPath[0],
                importPath, pathLine: site.pathLine, ...(site.cwdLine && { cwdLine: site.cwdLine }),
                scope, ...(runner && { runner }), ...(scope === 'test' && { test: unitLabel(unit), testLine: unit.line,
                    ...(unit.skipped && { skipped: true }), ...(unit.conditional && { conditionalTest: true }) }),
                ...(site.conditional && { conditionalCommand: true }),
            });
        }
    }
    return candidates.sort((a, b) => codeUnitCompare(a.file, b.file) || a.line - b.line ||
        a.column - b.column || codeUnitCompare(a.entry, b.entry) || a.pathLine - b.pathLine);
}

module.exports = { integrationCandidates };
