/**
 * languages/html.js - HTML file support via inline <script> extraction
 *
 * Parses HTML with tree-sitter-html, extracts inline JavaScript from <script> blocks,
 * builds a line-preserving virtual JS string, and delegates to javascript.js for analysis.
 * Line numbers are automatically correct because the virtual JS has the same line count
 * as the original HTML file, with empty lines for non-script content.
 */

const { getParser, getLanguageAdapter } = require('./index');

// Script type values that indicate JavaScript content
const JS_TYPES = new Set([
    'text/javascript',
    'application/javascript',
    'module',
    ''
]);

// An empty type is an ordinary classic script. A null result means
// external source, a non-JavaScript script type or no start tag.
function inlineScriptType(node) {
    const startTag = node.childForFieldName('start_tag') || node.children.find(c => c.type === 'start_tag');
    if (!startTag) return null;
    let type = '';
    for (const attr of startTag.namedChildren) {
        if (attr.type !== 'attribute') continue;
        const name = attr.children.find(c => c.type === 'attribute_name')?.text.toLowerCase();
        if (name === 'src') return null;
        if (name !== 'type') continue;
        const value = attr.children.find(c => c.type === 'quoted_attribute_value' || c.type === 'attribute_value');
        const text = value?.type === 'quoted_attribute_value'
            ? value.children.find(c => c.type === 'attribute_value') : value;
        type = text?.text.toLowerCase().trim() || '';
    }
    return JS_TYPES.has(type) ? type : null;
}

// HTML reports an entire inline script as raw_text. Parse just the
// matching region, once per search, without letting neighboring scripts
// or handler attributes change its token boundaries.
function createSearchTokenClassifier() {
    const { safeParse, getParseOptions } = require('./index');
    const { getTokenTypeAtPosition } = require('./utils');
    const region = node => {
        if (node.type === 'raw_text') {
            if (node.parent?.type !== 'script_element' || inlineScriptType(node.parent) == null) return null;
        } else {
            const parent = node.parent;
            const attr = parent?.type === 'quoted_attribute_value' ? parent.parent : parent;
            const name = attr?.children.find(c => c.type === 'attribute_name')?.text.toLowerCase();
            if (!name?.startsWith('on')) return 'string';
        }
        const text = node.text;
        const tree = safeParse(getParser('javascript'), text, undefined, getParseOptions(text.length));
        // A recovered tree may have interpreted a quoted attribute
        // entity as source. Keep possible code visible in that case.
        return tree && !tree.rootNode.hasError ? { tree, start: node.startPosition } : null;
    };
    // Matches arrive in source order. Retain only the current region,
    // even for a generated page with thousands of script elements.
    let previous, match;
    return (node, line, column) => {
        if (node.type !== 'raw_text' && node.type !== 'attribute_value') {
            return node.parent?.type === 'quoted_attribute_value' ? 'string' : null;
        }
        if (node.id !== previous) {
            previous = node.id;
            match = region(node);
        }
        if (!match || match === 'string') return match;
        const relative = line - match.start.row;
        const offset = relative === 1 ? match.start.column : 0;
        return getTokenTypeAtPosition(match.tree.rootNode, relative, column - offset, true);
    };
}

/**
 * Extract inline script blocks from HTML using tree-sitter-html AST.
 * Skips external scripts (src=...) and non-JS types (application/json, importmap, etc.).
 *
 * @param {string} htmlContent - Raw HTML source
 * @param {object} htmlParser - tree-sitter parser configured for HTML
 * @returns {Array<{text: string, startRow: number, startCol: number}>}
 */
function extractScriptBlocks(htmlContent, htmlParser, { includeScopes = false } = {}) {
    const { safeParse, getParseOptions } = require('./index');
    const tree = safeParse(htmlParser, htmlContent, undefined, getParseOptions(htmlContent.length));
    const blocks = [];

    // Walk the AST looking for script_element nodes
    const visit = (node) => {
        if (node.type === 'script_element') {
            const rawText = node.children.find(c => c.type === 'raw_text');
            if (!rawText?.text) return;
            const typeValue = inlineScriptType(node);
            if (typeValue == null) return;

            blocks.push({
                text: rawText.text,
                startRow: rawText.startPosition.row,
                startCol: rawText.startPosition.column,
                ...(includeScopes && { endRow: rawText.endPosition.row,
                    endCol: rawText.endPosition.column, module: typeValue === 'module' }),
            });
            return; // Don't recurse into script_element children
        }

        for (let i = 0; i < node.childCount; i++) {
            visit(node.child(i));
        }
    };

    visit(tree.rootNode);
    return blocks;
}

/**
 * Build a virtual JS string with the same line count as the HTML file.
 * Script block lines are placed at their original positions; everything else is empty.
 * The first line of each block is padded with spaces to match its column offset.
 *
 * @param {string} htmlContent - Raw HTML source
 * @param {Array<{text: string, startRow: number, startCol: number}>} blocks
 * @returns {string}
 */
function buildVirtualJSContent(htmlContent, blocks) {
    return projectScripts(htmlContent, blocks).virtualJS;
}

function projectScripts(htmlContent, blocks) {
    const { safeParse, getParseOptions } = require('./index');
    const lines = new Array(htmlContent.split('\n').length).fill('');
    let previousEnd = -1;
    let parseRecovery = false;
    for (let b = 0; b < blocks.length; b++) {
        const block = blocks[b];
        const rows = block.text.split('\n');
        const shared = previousEnd === block.startRow;
        previousEnd = block.startRow + rows.length - 1;
        if (shared || blocks[b + 1]?.startRow === previousEnd) {
            // Neighboring scripts cannot close one another's open comment,
            // literal or declaration. Preserve a recovery warning while
            // keeping an invalid fragment out of the combined program.
            const tree = safeParse(getParser('javascript'), block.text, undefined, getParseOptions(block.text.length));
            if (!tree || tree.rootNode.hasError) {
                parseRecovery = true;
                continue;
            }
        }
        for (let i = 0; i < rows.length; i++) {
            const row = block.startRow + i;
            if (row >= lines.length) break;
            if (i === 0 && block.startCol > 0) {
                // In the gap occupied by tags, terminate a trailing line
                // comment and separate expressions. CR is a JS line break
                // but does not advance tree-sitter's LF-based source row.
                const prefix = shared ? lines[row] + '\r;' : '';
                lines[row] = prefix.padEnd(block.startCol) + rows[i];
            } else {
                lines[row] = rows[i];
            }
        }
    }
    return { virtualJS: lines.join('\n'), parseRecovery };
}

// A module's declarations are private to its own script. Classic scripts
// share globals, including with event handlers, and a module may use an
// unshadowed classic global. Never infer visibility from the virtual file.
function scriptCallVisibility(content, parser) {
    const blocks = extractScriptBlocks(content, parser, { includeScopes: true });
    if (!blocks.length || (blocks.length === 1 && !blocks[0].module)) return null;
    const blockAt = (line, column) => {
        if (!Number.isInteger(line) || !Number.isInteger(column)) return null;
        const row = line - 1;
        let lo = 0, hi = blocks.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1, block = blocks[mid];
            if (block.startRow < row || block.startRow === row && block.startCol <= column) lo = mid + 1;
            else hi = mid;
        }
        const block = blocks[lo - 1];
        return block && (row < block.endRow || row === block.endRow && column < block.endCol) ? block : null;
    };
    // Indexed call offsets refer to the script projection. Its rows can
    // have fewer characters than the original markup.
    let starts;
    const callColumn = call => {
        if (Number.isInteger(call.column)) return call.column;
        if (!Number.isInteger(call.callStart)) return null;
        if (!starts) {
            starts = [0];
            for (const line of buildVirtualJSContent(content, blocks).split('\n')) {
                starts.push(starts.at(-1) + line.length + 1);
            }
        }
        return call.callStart - starts[call.line - 1];
    };
    return (target, call) => {
        const span = target.sourceSpan;
        const owner = blockAt(span?.startLine, span?.startColumn);
        if (!owner) return false;
        if (call.isEventHandler) return !owner.module;
        const column = callColumn(call);
        const use = blockAt(call.line, column);
        if (!use) return false;
        if (owner === use) return true;
        if (owner.module) return false;
        if (call.isMethod || target.className) return !use.module;
        if (target.lexicalScopeStartLine) return false;
        if (!use.tree) {
            const { safeParse, getParseOptions } = require('./index');
            use.tree = safeParse(getParser('javascript'), use.text, undefined, getParseOptions(use.text.length));
        }
        const root = use.tree?.rootNode;
        if (!root || root.hasError) return false;
        const row = call.line - 1 - use.startRow;
        const node = root.descendantForPosition({ row, column: column - (row === 0 ? use.startCol : 0) });
        return require('./static-js').jsReadsGlobal(node, target.name);
    };
}

// Symbols, imports, calls and usages request the same projection.
// Remember one document's source and recovery flag, never parse trees.
// Bound the combined retained input and output to 8 MiB of UTF-16 text.
const MAX_PROJECTION_CHARS = 4 * 1024 * 1024;
let lastProjection;

/**
 * Extract JavaScript from HTML and prepare for JS parsing.
 * Returns null if no inline scripts found.
 *
 * @param {string} htmlContent - Raw HTML source
 * @param {object} htmlParser - tree-sitter parser configured for HTML
 * @returns {{virtualJS: string, jsParser: object, jsModule: object, parseRecovery: boolean}|null}
 */
function extractJS(htmlContent, htmlParser) {
    let source;
    if (lastProjection?.content === htmlContent && lastProjection.parser === htmlParser) {
        source = lastProjection.source;
    } else {
        const blocks = extractScriptBlocks(htmlContent, htmlParser);
        source = blocks.length ? projectScripts(htmlContent, blocks) : null;
        lastProjection = htmlContent.length + (source?.virtualJS.length || 0) <= MAX_PROJECTION_CHARS
            ? { content: htmlContent, parser: htmlParser, source } : null;
    }
    if (!source) return null;
    return { ...source, jsParser: getParser('javascript'), jsModule: getLanguageAdapter('javascript') };
}

/**
 * Extract function calls from HTML event handler attributes (onclick, onchange, etc.).
 * Walks the HTML AST for elements with on* attributes, extracts function names
 * from the attribute values using regex, and returns call objects.
 *
 * @param {string} htmlContent - Raw HTML source
 * @param {object} htmlParser - tree-sitter parser configured for HTML
 * @returns {Array<{name: string, line: number, isMethod: boolean, enclosingFunction: null, uncertain: boolean, isEventHandler: boolean}>}
 */
function extractEventHandlerCalls(htmlContent, htmlParser) {
    const { safeParse, getParseOptions } = require('./index');
    const tree = safeParse(htmlParser, htmlContent, undefined, getParseOptions(htmlContent.length));
    const calls = [];

    const JS_KEYWORDS = new Set([
        'if', 'for', 'while', 'switch', 'catch', 'function', 'return',
        'typeof', 'void', 'delete', 'new', 'throw', 'class', 'const',
        'let', 'var', 'true', 'false', 'null', 'undefined', 'this'
    ]);

    const visit = (node) => {
        // Skip script elements — their content is handled separately
        if (node.type === 'script_element') return;

        if (node.type === 'attribute') {
            const nameNode = node.children.find(c => c.type === 'attribute_name');
            if (!nameNode || !nameNode.text.toLowerCase().startsWith('on')) {
                for (let i = 0; i < node.childCount; i++) visit(node.child(i));
                return;
            }

            const valueNode = node.children.find(c =>
                c.type === 'quoted_attribute_value' || c.type === 'attribute_value'
            );
            if (!valueNode) return;

            let valueText;
            if (valueNode.type === 'quoted_attribute_value') {
                const inner = valueNode.children.find(c => c.type === 'attribute_value');
                valueText = inner ? inner.text : '';
            } else {
                valueText = valueNode.text;
            }
            if (!valueText) return;

            const line = nameNode.startPosition.row + 1; // 1-indexed
            const column = nameNode.startPosition.column;

            // Extract standalone function calls (not method calls like obj.method())
            const regex = /([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/g;
            let match;
            while ((match = regex.exec(valueText)) !== null) {
                const fnName = match[1];
                if (JS_KEYWORDS.has(fnName)) continue;
                // Skip if preceded by dot (method call on object)
                if (match.index > 0 && valueText[match.index - 1] === '.') continue;

                calls.push({
                    name: fnName,
                    line,
                    column,
                    isMethod: false,
                    enclosingFunction: null,
                    uncertain: false,
                    isEventHandler: true
                });
            }
            return;
        }

        for (let i = 0; i < node.childCount; i++) visit(node.child(i));
    };

    visit(tree.rootNode);
    return calls;
}

// ── Exported language module interface ──────────────────────────────────────

function parse(code, parser) {
    const { safeParse, getParseOptions } = require('./index');
    const htmlTree = safeParse(parser, code, undefined, getParseOptions(code.length));
    const htmlRecovery = !!htmlTree.rootNode.hasError;
    const result = extractJS(code, parser);
    if (!result) {
        return {
            language: 'html',
            totalLines: code.split('\n').length,
            functions: [],
            classes: [],
            stateObjects: [],
            ...(htmlRecovery && { parseRecovery: true }),
            imports: [],
            exports: []
        };
    }

    const jsResult = result.jsModule.parse(result.virtualJS, result.jsParser);
    jsResult.language = 'html';
    jsResult.totalLines = code.split('\n').length;
    if (htmlRecovery || result.parseRecovery) jsResult.parseRecovery = true;
    return jsResult;
}

function findFunctions(code, parser) {
    const result = extractJS(code, parser);
    if (!result) return [];
    return result.jsModule.findFunctions(result.virtualJS, result.jsParser);
}

function findClasses(code, parser) {
    const result = extractJS(code, parser);
    if (!result) return [];
    return result.jsModule.findClasses(result.virtualJS, result.jsParser);
}

function findStateObjects(code, parser) {
    const result = extractJS(code, parser);
    if (!result) return [];
    return result.jsModule.findStateObjects(result.virtualJS, result.jsParser);
}

function findCallsInCode(code, parser, options = {}) {
    const scriptCalls = (() => {
        const result = extractJS(code, parser);
        if (!result) return [];
        return result.jsModule.findCallsInCode(result.virtualJS, result.jsParser, options);
    })();
    const handlerCalls = extractEventHandlerCalls(code, parser);
    if (handlerCalls.length === 0) return scriptCalls;
    return scriptCalls.concat(handlerCalls);
}

function findCallbackUsages(code, name, parser) {
    const result = extractJS(code, parser);
    if (!result) return [];
    return result.jsModule.findCallbackUsages(result.virtualJS, name, result.jsParser);
}

function findReExports(code, parser) {
    const result = extractJS(code, parser);
    if (!result) return [];
    return result.jsModule.findReExports(result.virtualJS, result.jsParser);
}

function findImportsInCode(code, parser) {
    const result = extractJS(code, parser);
    if (!result) return [];
    return result.jsModule.findImportsInCode(result.virtualJS, result.jsParser);
}

function findExportsInCode(code, parser) {
    const result = extractJS(code, parser);
    if (!result) return [];
    return result.jsModule.findExportsInCode(result.virtualJS, result.jsParser);
}

// Script positions are mapped by extractJS, which builds its own JS tree.
function findUsagesInCode(code, name, parser, _tree = null, options = {}) {
    const jsUsages = (() => {
        const result = extractJS(code, parser);
        if (!result) return [];
        const usages = result.jsModule.findUsagesInCode(result.virtualJS, name, result.jsParser, null, options);
        if (options.lexicalScopes) {
            // Blocks and functions in an inline script bind their locals.
            // Its virtual program root joins independent scripts and cannot
            // prove that a bare reference belongs to a file-level binding.
            for (const usage of usages) {
                if (usage.scopeBinding === 'module') delete usage.scopeBinding;
            }
        }
        return usages;
    })();
    // Also check event handler attributes (onclick="foo()", onload="bar()")
    const handlerCalls = extractEventHandlerCalls(code, parser);
    const handlerUsages = handlerCalls
        .filter(c => c.name === name)
        .map(c => ({ line: c.line, column: c.column || 0, usageType: 'call' }));
    if (handlerUsages.length === 0) return jsUsages;
    return jsUsages.concat(handlerUsages);
}

/**
 * Classify an HTML symbol as a runtime entry point.
 * HTML has no entry points of its own — JS extracted from <script> blocks
 * is classified by the JS predicate.
 */
function getEntryPointKind() {
    return null;
}

/**
 * HTML has no entry points of its own.
 */
function isEntryPoint() {
    return false;
}

module.exports = {
    parse,
    findFunctions,
    findClasses,
    findStateObjects,
    findCallsInCode,
    findCallbackUsages,
    findReExports,
    findImportsInCode,
    findExportsInCode,
    findUsagesInCode,
    isEntryPoint,
    getEntryPointKind,
    // Exported for testing
    extractScriptBlocks,
    createSearchTokenClassifier,
    scriptCallVisibility,
    buildVirtualJSContent,
    extractEventHandlerCalls
};
