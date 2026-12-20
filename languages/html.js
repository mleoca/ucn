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
    if (!blocks.length) return null;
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
        if (call.callSite?.line === call.line && Number.isInteger(call.callSite.column)) return call.callSite.column;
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
        if (call.isEventHandler) return !owner.module && !call.uncertain && !target.lexicalScopeStartLine;
        const column = callColumn(call);
        const use = blockAt(call.line, column);
        if (!use) return false;
        const sameScript = owner === use;
        // Constructor and alias resolution has already identified the
        // target. The spelling at the use can differ from its name.
        if (sameScript && (target.name !== call.name || call.isConstructor || target.type === 'class')) return true;
        if (!sameScript && owner.module) return false;
        if (call.isMethod || target.className) return sameScript || !use.module;
        if (target.lexicalScopeStartLine) return sameScript;
        if (!use.tree) {
            const { safeParse, getParseOptions } = require('./index');
            use.tree = safeParse(getParser('javascript'), use.text, undefined, getParseOptions(use.text.length));
        }
        const root = use.tree?.rootNode;
        if (!root || root.hasError) return false;
        const row = call.line - 1 - use.startRow;
        const node = root.descendantForPosition({ row, column: column - (row === 0 ? use.startCol : 0) });
        return require('./static-js').jsReadsGlobal(node, target.name, sameScript);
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

// Attribute values retain HTML character references in the tree. Decode
// only exact, terminated references, once. Keep an offset map so an astral
// character or encoded newline cannot move a later site in the source.
const HTML_CHARS = new Map([
    ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"],
    ['AMP', '&'], ['LT', '<'], ['GT', '>'], ['QUOT', '"'],
]);

function handlerSource(raw) {
    if (!raw.includes('&')) return { text: raw };
    let text = '', from = 0, offsets, ambiguous = false;
    for (let i = raw.indexOf('&'); i >= 0; i = raw.indexOf('&', i + 1)) {
        let end = i + 1, decoded;
        if (raw[end] === '#') {
            end++;
            const hex = raw[end] === 'x' || raw[end] === 'X';
            if (hex) end++;
            const digits = end;
            while (end < raw.length) {
                const c = raw[end];
                if (!(c >= '0' && c <= '9' || hex && (c >= 'A' && c <= 'F' || c >= 'a' && c <= 'f'))) break;
                end++;
            }
            const n = parseInt(raw.slice(digits, end), hex ? 16 : 10);
            if (n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) && !(n >= 0x80 && n <= 0x9f)) {
                decoded = String.fromCodePoint(n);
            }
        } else {
            while (end < raw.length && end - i <= 32) {
                const c = raw[end];
                if (!(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9')) break;
                end++;
            }
            if (end === i + 1) continue; // e.g. logical &&
            const key = raw.slice(i + 1, end);
            decoded = HTML_CHARS.get(key);
            if (!decoded && raw[end] !== ';') continue;
        }
        if (!decoded || raw[end] !== ';') {
            ambiguous = true;
            continue;
        }
        offsets ||= new Uint32Array(raw.length + 1);
        for (let j = from; j < i; j++) offsets[text.length + j - from] = j;
        text += raw.slice(from, i);
        for (let j = 0; j < decoded.length; j++) offsets[text.length + j] = i;
        text += decoded;
        from = end + 1;
        i = end;
    }
    if (!offsets) return { text: raw, ambiguous };
    for (let j = from; j <= raw.length; j++) offsets[text.length + j - from] = j;
    const rows = [0];
    for (let i = raw.indexOf('\n'); i >= 0; i = raw.indexOf('\n', i + 1)) rows.push(i + 1);
    return { text: text + raw.slice(from), ambiguous, offsets, rows };
}

function handlerPosition(start, source, node) {
    let { row, column } = node.startPosition;
    const { offsets, rows } = source;
    if (offsets) {
        const original = offsets[node.startIndex];
        let lo = 0, hi = rows.length;
        while (lo + 1 < hi) {
            const mid = (lo + hi) >>> 1;
            if (rows[mid] <= original) lo = mid;
            else hi = mid;
        }
        row = lo;
        column = original - rows[row];
    }
    return { line: start.row + row + 1, column: column + (row === 0 ? start.column : 0) };
}

// Keep handlers in independent JavaScript scopes. Parsing the value at
// its real start preserves UTF-16 columns even when attributes span rows.
function visitEventHandlers(htmlContent, htmlParser, visit) {
    const { safeParse, getParseOptions } = require('./index');
    const tree = safeParse(htmlParser, htmlContent, undefined, getParseOptions(htmlContent.length));
    const { traverseTree } = require('./utils');
    if (!tree) return;
    // Repeated buttons often have identical handler bodies. Keep a
    // small set of short syntax trees only for this traversal.
    const short = new Map();
    traverseTree(tree.rootNode, node => {
        if (node.type === 'script_element') return false;
        if (node.type !== 'attribute') return true;
        const name = node.children.find(c => c.type === 'attribute_name')?.text.toLowerCase();
        if (!name?.startsWith('on')) return false;
        const value = node.children.find(c => c.type === 'quoted_attribute_value' || c.type === 'attribute_value');
        const inner = value?.type === 'quoted_attribute_value'
            ? value.children.find(c => c.type === 'attribute_value') : value;
        const raw = inner?.text;
        if (raw) {
            let parsed = short.get(raw);
            if (!parsed) {
                const source = handlerSource(raw);
                const js = safeParse(getParser('javascript'), source.text, undefined, getParseOptions(source.text.length));
                parsed = { root: js?.rootNode, source };
                if (raw.length <= 256 && short.size < 32) short.set(raw, parsed);
            }
            visit(inner, parsed.root, parsed.source);
        }
        return false;
    });
}

function extractEventHandlerCalls(htmlContent, htmlParser) {
    const { decodeJsSpelling, jsReadsGlobal, unwrapValueExpression } = require('./static-js');
    const calls = [];
    visitEventHandlers(htmlContent, htmlParser, (value, root, source) => {
        if (!root) return;
        const start = value.startPosition;
        for (const call of root.descendantsOfType(['call_expression', 'new_expression'])) {
            const construct = call.type === 'new_expression';
            const token = unwrapValueExpression(call.childForFieldName(construct ? 'constructor' : 'function'), true);
            if (token?.type !== 'identifier') continue;
            const name = decodeJsSpelling(token.text, false);
            const encoded = name !== token.text || source.offsets &&
                source.offsets[token.endIndex] - source.offsets[token.startIndex] !== name.length;
            calls.push({
                name,
                ...handlerPosition(start, source, token),
                isMethod: false,
                ...(construct && { isConstructor: true }),
                enclosingFunction: null,
                uncertain: root.hasError || source.ambiguous || encoded ||
                    name === 'event' || name === 'arguments' || !jsReadsGlobal(token, name),
                isEventHandler: true,
            });
        }
    });
    return calls;
}

// The script projection does not include handler bodies. Check actual
// edited columns against every region before offering a page-wide rename.
// A module's declarations never become properties of the browser global.
function scriptRenameRisk(content, parser, def, renameTo, changes) {
    const { referenceScope } = require('./lexical-scope');
    const { decodeJsSpelling, jsMemberName, jsConstValue, jsReadsGlobal,
        jsVisibleGlobalName, unwrapValueExpression } = require('./static-js');
    const { safeParse, getParseOptions } = require('./index');
    const { name, sourceSpan } = def;
    const blocks = extractScriptBlocks(content, parser, { includeScopes: true });
    const row = sourceSpan?.startLine - 1, col = sourceSpan?.startColumn;
    const owner = blocks.find(b => (b.startRow < row || b.startRow === row && b.startCol <= col) &&
        (b.endRow > row || b.endRow === row && b.endCol > col));
    if (!owner) return def.startLine;
    const edits = new Map(), references = new Set();
    for (const change of changes) {
        if (change.file !== def.relativePath) continue;
        if (change.needsReview && change.editKind === 'reference') references.add(change.line);
        if (!change.newExpression || change.needsReview) continue;
        if (!edits.has(change.line)) edits.set(change.line, new Set());
        for (const c of change._edit?.columns || []) edits.get(change.line).add(c);
    }

    const reviewedAliases = new Map(), occurrences = new Map();
    const names = ['identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern',
        'member_expression', 'subscript_expression'];
    const check = (root, start, source, block) => {
        const handler = !block;
        const sameScript = owner === block;
        const visible = sameScript || !owner.module;
        if (!root || root.hasError || source.ambiguous) {
            if (visible && (source.text.includes(name) || source.text.includes(renameTo) ||
                source.ambiguous || source.text.includes('\\'))) return start.row + 1;
            return null;
        }
        const memo = new Map();
        for (const token of root.descendantsOfType(names)) {
            const member = token.type === 'member_expression' || token.type === 'subscript_expression';
            if (member && owner.module) continue;
            const key = token.type === 'subscript_expression' ? jsMemberName(token)
                : decodeJsSpelling(member ? jsMemberName(token) || '' : token.text, false);
            if (references.size && key) occurrences.set(key, (occurrences.get(key) || 0) + 1);
            if (key !== name && key !== renameTo) continue;
            const { line, column } = handlerPosition(start, source, token);
            const edited = edits.get(line)?.has(column);
            if (member) {
                let object = unwrapValueExpression(token.childForFieldName('object'), true);
                object = unwrapValueExpression(jsConstValue(object), true) || object;
                if (object?.type === 'this' || object?.type === 'identifier' &&
                    ['globalThis', 'window', 'self'].includes(decodeJsSpelling(object.text, false))) return line;
                continue;
            }
            if (!visible) {
                if (edited) return line;
                continue;
            }
            if (key === renameTo) {
                // A classic global can capture an existing free read in
                // a module or handler outside the declaring script.
                if ((handler || !sameScript && block.module) && jsVisibleGlobalName(token, key)) return line;
                continue;
            }
            const scope = referenceScope(token, 'javascript', memo);
            if (scope === 'none') continue;
            if (scope?.local) {
                if (edited) return line;
                continue;
            }
            if (scope !== 'module' || token.text !== name) return line;
            if (edited) {
                if (handler && (renameTo === 'event' || renameTo === 'arguments')) return line;
                if (!sameScript && (!jsReadsGlobal(token, name) || !jsVisibleGlobalName(token, renameTo))) return line;
                continue;
            }
            // Failure to prove a free read is not proof of an unrelated
            // binding. A later write can coexist with an earlier global
            // read. Preserve explicit reference reviews for bare values.
            if (!handler && references.has(line)) {
                if (token.parent.type === 'return_statement') continue;
                if (token.parent.type === 'variable_declarator') {
                    const alias = token.parent.childForFieldName('name');
                    if (alias?.type === 'identifier') {
                        reviewedAliases.set(decodeJsSpelling(alias.text, false), line);
                        continue;
                    }
                }
            }
            return line;
        }
        return null;
    };
    for (const block of blocks) {
        if (!references.size && !block.text.includes(name) && !block.text.includes(renameTo) && !block.text.includes('\\')) continue;
        const tree = safeParse(getParser('javascript'), block.text, undefined, getParseOptions(block.text.length));
        const risk = check(tree?.rootNode, { row: block.startRow, column: block.startCol }, block, block);
        if (risk) return risk;
    }
    let risk;
    visitEventHandlers(content, parser, (value, root, source) => {
        risk ||= check(root, value.startPosition, source, null);
    });
    // A reviewed alias can feed a call in a different script or handler.
    for (const [alias, line] of reviewedAliases) if (occurrences.get(alias) > 1) return line;
    return risk;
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
    scriptRenameRisk,
    buildVirtualJSContent,
    extractEventHandlerCalls
};
