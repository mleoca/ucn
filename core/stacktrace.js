/**
 * core/stacktrace.js - Stack trace parsing and file matching
 *
 * Extracted from project.js. All functions take an `index` (ProjectIndex)
 * as the first argument instead of using `this`.
 */

const fs = require('fs');
const path = require('path');
const { isPathInsideRoot, codeUnitCompare, CALLABLE_SYMBOL_KINDS } = require('./shared');
const { containsCall } = require('./callable-scope');
const { langTraits } = require('../languages');

function frameCallable(symbol) {
    return CALLABLE_SYMBOL_KINDS.has(symbol.type) || symbol.isMethod === true;
}

function matchesPosition(symbol, line, position) {
    return frameCallable(symbol) && symbol.startLine <= line && line <= symbol.endLine &&
        (!position || containsCall(symbol, position) !== false);
}

function functionLocation({ name, startLine, endLine, params }) {
    return { name, startLine, endLine, params };
}

/**
 * Calculate path similarity score between two file paths
 * Higher score = better match
 * @param {string} query - The path from stack trace
 * @param {string} candidate - The candidate file path
 * @returns {number} Similarity score
 */
function calculatePathSimilarity(query, candidate) {
    // Normalize paths for comparison
    const queryParts = query.replace(/\\/g, '/').split('/').filter(Boolean);
    const candidateParts = candidate.replace(/\\/g, '/').split('/').filter(Boolean);

    let score = 0;

    // Compare from the end (most important part)
    let matches = 0;
    const minLen = Math.min(queryParts.length, candidateParts.length);
    for (let i = 0; i < minLen; i++) {
        const queryPart = queryParts[queryParts.length - 1 - i];
        const candPart = candidateParts[candidateParts.length - 1 - i];
        if (queryPart === candPart) {
            matches++;
            // Earlier parts (closer to filename) score more
            score += Math.max(1, 10 - i) * 5;
        } else {
            break; // Stop at first mismatch
        }
    }

    // Match whole path components. "backup-src/app.js" is no closer to
    // "src/app.js" than another file that shares only the basename.
    if (matches === queryParts.length) score += 150;

    // Filename match is essential
    const queryFile = queryParts[queryParts.length - 1];
    const candFile = candidateParts[candidateParts.length - 1];
    if (queryFile !== candFile) {
        score = 0; // No match if filename doesn't match
    }

    return score;
}

/**
 * Find the best matching file for a stack trace path
 * @param {object} index - ProjectIndex instance
 * @param {string} filePath - Path from stack trace
 * @param {string|null} funcName - Function name for verification
 * @param {number} lineNum - Line number for verification
 * @returns {{path: string, relativePath: string, confidence: number}|null}
 */
function findBestMatchingFile(index, filePath, funcName, lineNum) {
    const result = frameLocation(index, filePath, funcName, lineNum, {});
    return result?.path ? result : null;
}

// A caller-supplied path can name a real file outside the index. As in #285,
// never read one unless its real path is inside the project.
function localStackLocation(index, exact) {
    try {
        if (isPathInsideRoot(index.root, exact) && fs.statSync(exact).isFile()) {
            // A runtime reports its physical path even when the project
            // was opened through a directory symlink. Rebase that path on
            // the index before treating this as unindexed source (#1002).
            const relativePath = path.relative(fs.realpathSync(index.root), fs.realpathSync(exact));
            const file = path.resolve(index.root, relativePath);
            const entry = index.files.get(file);
            return entry ? { path: file, relativePath: entry.relativePath, confidence: 0.9 }
                : { path: file, relativePath, confidence: 0.5 };
        }
    } catch { /* Missing or inaccessible. */ }
    return null;
}

// A Java frame usually carries only a basename, but its binary class
// name identifies the declaring package and outer type. Keep that
// evidence separate from the method name and the potentially stale line.
function javaFrameTypes(index, file, lookup) {
    lookup.javaTypes ||= new Map();
    if (lookup.javaTypes.has(file)) return lookup.javaTypes.get(file);
    const entry = index.files.get(file);
    const types = [], methods = new Map(), owners = [];
    if (langTraits(entry?.language)?.typeNameScoping === 'package-on-demand') {
        // Compute binary owners once in source order. Two classes with the
        // same simple name can even share a source line in different scopes.
        const symbols = (entry.symbols || []).filter(s => s.sourceSpan &&
            (frameCallable(s) || ['class', 'interface', 'record', 'enum'].includes(s.type)))
            .sort((a, b) => a.sourceSpan.start - b.sourceSpan.start);
        for (const symbol of symbols) {
            while (owners.length && owners.at(-1).end < symbol.sourceSpan.end) owners.pop();
            const parent = owners.at(-1);
            if (frameCallable(symbol)) {
                if (!parent?.binary || parent.name !== symbol.className) continue;
                const key = parent.binary + '.' + symbol.name;
                if (!methods.has(key)) methods.set(key, []);
                methods.get(key).push(symbol);
                continue;
            }
            // Local and anonymous class numbers are compiler assigned.
            // Their outer type can locate a file, but cannot verify a method.
            let binary;
            if (!symbol.lexicalScopeStartLine) {
                if (parent?.binary) binary = parent.binary + '$' + symbol.name;
                else if (!parent && !symbol.enclosingType && !symbol.isNested) {
                    binary = symbol.namespace ? symbol.namespace + '.' + symbol.name : symbol.name;
                    types.push(binary);
                }
            }
            owners.push({ name: symbol.name, end: symbol.sourceSpan.end, binary });
        }
    }
    const evidence = {
        declares(binary) {
            const pkgEnd = binary.lastIndexOf('.');
            return types.some(name => binary === name || (pkgEnd < name.length && binary.startsWith(name + '$')));
        },
        methods,
    };
    lookup.javaTypes.set(file, evidence);
    return evidence;
}

// A trace often has hundreds of frames. Build the suffix lookup once,
// only when the trace includes a path that needs it.
function frameLocation(index, filePath, funcName, lineNum, lookup, position, javaOwner) {
    const written = filePath.replace(/\\/g, '/');
    const exact = path.resolve(index.root, written);
    const qualified = written.includes('/');
    if (qualified) {
        const entry = index.files.get(exact);
        if (entry) return { path: exact, relativePath: entry.relativePath, confidence: 0.9 };
        const fallback = localStackLocation(index, exact);
        if (fallback) return fallback;
    }
    if (!lookup.names) {
        lookup.names = new Map();
        for (const [file, entry] of index.files) {
            const base = path.basename(file);
            if (!lookup.names.has(base)) lookup.names.set(base, []);
            lookup.names.get(base).push({ path: file, relativePath: entry.relativePath });
        }
    }
    const candidates = lookup.names.get(path.posix.basename(written));
    if (!candidates) return qualified ? null : localStackLocation(index, exact);
    if (candidates.length === 1) return { ...candidates[0], confidence: 0.9 };

    // A trace name may be stale or transformed. It can disambiguate the
    // strongest path matches, never overrule a better path.
    let score = 0, best = [];
    for (const candidate of candidates) {
        const value = calculatePathSimilarity(written, candidate.path);
        if (value > score) {
            score = value;
            best = [];
        }
        if (value === score) best.push(candidate);
    }
    if (best.length === 1) return { ...best[0], confidence: score > 100 ? 0.8 : 0.6 };
    if (javaOwner) {
        const owners = best.filter(c => javaFrameTypes(index, c.path, lookup).declares(javaOwner));
        if (owners.length === 1) return { ...owners[0], confidence: 0.9 };
        // Two source roots can compile the same class. A matching line
        // in one of them does not establish which build emitted the trace.
        if (owners.length) best = owners;
    } else {
        const symbols = funcName && index.symbols.get(funcName);
        if (symbols) {
            const atLine = new Set(symbols.filter(s => matchesPosition(s, lineNum, position)).map(s => s.file));
            const owners = best.filter(c => atLine.has(c.path));
            if (owners.length === 1) return { ...owners[0], confidence: 1, verifiedFunction: true };
            if (owners.length) best = owners;
        }
    }
    return {
        candidateCount: best.length,
        candidates: best.map(c => c.relativePath).sort(codeUnitCompare).slice(0, 5),
    };
}

/**
 * Create a stack frame with code context
 * @param {object} index - ProjectIndex instance
 * @param {string} filePath - File path from stack trace
 * @param {number} lineNum - Line number
 * @param {string|null} funcName - Function name
 * @param {number|null} col - Column number
 * @param {string} rawLine - Raw stack trace line
 * @param {object} [lookup] - Per-trace file and symbol evidence
 * @param {string} [javaOwner] - Java binary class name, without module or loader prefix
 * @returns {object} Stack frame with code context
 */
function createStackFrame(index, filePath, lineNum, funcName, col, rawLine, lookup = {}, javaOwner) {
    const frame = {
        file: filePath,
        line: lineNum,
        function: funcName,
        column: col,
        raw: rawLine,
        found: false,
        code: null,
        context: null,
        confidence: 0
    };

    // Recursion repeats the same (file, function, line) for many frames.
    // Cache the match only. Containment is checked again for every read.
    const position = Number.isInteger(col) && col > 0 ? { line: lineNum, column: col - 1 } : null;
    const key = JSON.stringify([filePath, funcName, lineNum, col, javaOwner]);
    lookup.matches ??= new Map();
    if (!lookup.matches.has(key)) {
        if (lookup.matches.size >= 256) lookup.matches.delete(lookup.matches.keys().next().value);
        lookup.matches.set(key, frameLocation(index, filePath, funcName, lineNum, lookup, position, javaOwner));
    }
    const match = lookup.matches.get(key);
    if (match?.candidates) return { ...frame, ...match };

    if (match && !isPathInsideRoot(index.root, match.path)) {
        // Defense in depth: never read outside the project root even if a
        // future matcher change returns such a path (fix #285). The frame is
        // reported as located-but-unreadable rather than leaking content.
        frame.matchedFile = match.relativePath;
        frame.confidence = match.confidence;
        frame.error = 'resolved outside project root; not read';
        return frame;
    }

    if (match) {
        const resolvedPath = match.path;
        frame.found = true;
        frame.resolvedFile = match.relativePath;
        frame.confidence = match.confidence;

        try {
            const lines = index._getFileLines(resolvedPath);

            // Get the exact line
            if (lineNum > 0 && lineNum <= lines.length) {
                frame.code = lines[lineNum - 1];

                // Get context (2 lines before, 2 after)
                const contextLines = [];
                for (let i = Math.max(0, lineNum - 3); i < Math.min(lines.length, lineNum + 2); i++) {
                    contextLines.push({
                        line: i + 1,
                        code: lines[i],
                        isCurrent: i + 1 === lineNum
                    });
                }
                frame.context = contextLines;
            }

            // Runtime columns are one-based. Use the same half-open source
            // spans as caller attribution, including on compressed lines.
            const types = javaOwner && javaFrameTypes(index, resolvedPath, lookup);
            if (types && !types.declares(javaOwner)) frame.confidence = Math.min(frame.confidence, 0.5);
            const named = types ? types.methods.get(javaOwner + '.' + funcName) || []
                : (index.symbols.get(funcName) || []).filter(s => s.file === resolvedPath && frameCallable(s));
            const matches = named.filter(s => matchesPosition(s, lineNum, position));
            const enclosing = !matches.length && index.findEnclosingFunction(resolvedPath, lineNum, true, position);
            if (matches.length === 1) {
                frame.functionInfo = functionLocation(matches[0]);
                frame.verifiedFunction = true;
                frame.confidence = 1;
            } else if (matches.length > 1) {
                frame.functionMatches = matches.length;
                frame.confidence = Math.min(frame.confidence, 0.5);
            } else if (enclosing && frameCallable(enclosing)) {
                frame.functionInfo = { ...functionLocation(enclosing), inferred: true };
                if (funcName) {
                    frame.functionInfo.traceName = javaOwner ? javaOwner + '.' + funcName : funcName;
                    frame.confidence = Math.min(frame.confidence, named.length ? 0.7 : 0.6);
                }
            } else if (named.length) {
                const distance = s => Math.max(s.startLine - lineNum, lineNum - s.endLine, 0);
                const nearest = named.reduce((a, b) => distance(a) <= distance(b) ? a : b);
                if (distance(nearest) > 0) {
                    frame.functionInfo = { ...functionLocation(nearest), lineMismatch: true };
                }
                frame.confidence = Math.min(frame.confidence, 0.5);
            }
            if (!frame.context) {
                frame.sourceLineCount = lines.length;
                frame.confidence = Math.min(frame.confidence, 0.5);
            }
        } catch {
            frame.error = 'source unavailable';
            frame.confidence = 0;
        }
    }

    return frame;
}

// Runtime frames end in :line[:column]. Take the numbers from the end so
// drive letters, URL ports and parentheses in a path stay in the path.
function runtimePosition(value, funcName = null) {
    const pos = /:(\d+)(?::(\d+))?$/.exec(value);
    if (!pos) return null;
    let file = value.slice(0, pos.index).trim();
    if (/^(?:node:|<anonymous>$)/.test(file)) return null;
    if (/^[a-z][\w+.-]*:\/\//i.test(file)) {
        // Only use the pathname for local matching. Never fetch a URL or
        // mistake a port (no path) for a source line.
        try {
            const url = new URL(file);
            if (!url.pathname || url.pathname.endsWith('/') || /%2f|%5c/i.test(url.pathname)) return null;
            file = decodeURIComponent(url.pathname);
            if (/^\/[a-z]:\//i.test(file)) file = file.slice(1);
        } catch { return null; }
    }
    if (!file || /[\0\r\n]/.test(file)) return null;
    return { file, funcName, line: Number(pos[1]), col: pos[2] ? Number(pos[2]) : null };
}

// V8 computed method names may contain parentheses of their own. Pair
// the final delimiter with the opening one around the position. If the
// path itself has unmatched parentheses, prefer a rooted source location.
// Java uses the first delimiter without a separating space.
function locationStart(call) {
    const first = call.indexOf('(');
    if (first < 0 || call.indexOf('(', first + 1) < 0) return first;
    const source = /\s\((?=[a-z][\w+.-]*:\/\/|[a-z]:[\\/]|\.{0,2}[\\/])/i;
    const rooted = source.exec(call);
    const fallback = rooted ? rooted.index + 1 : first;
    let depth = 1;
    for (let i = call.length - 2; i >= first; i--) {
        if (call[i] === ')') depth++;
        if (call[i] === '(' && --depth === 0) {
            if (i <= fallback || !/\s/.test(call[i - 1])) return fallback;
            if (rooted && source.exec(call.slice(i - 1))?.index !== 0) return fallback;
            if (!rooted && /\s/.test(call[first - 1]) && !call.slice(first, i).includes(')')) return first;
            return i;
        }
    }
    return fallback;
}

function atPosition(text) {
    const body = text.replace(/^at\s+(?:async\s+)?/, '');
    if (!body.endsWith(')')) return runtimePosition(body);
    // Each nested eval adds one closing parenthesis before the anonymous
    // position. Unwrap exactly that many origins. A path can itself
    // contain "), ", "(eval at " or even an entire anonymous position
    // before its final path component (fixes #1003, #1020).
    let call = body;
    let end = /\), <anonymous>:\d+(?::\d+)?\)$/.exec(body)?.index;
    if (end > 0) {
        const marker = '(eval at ';
        let start = body.indexOf(marker);
        while (start >= 0 && body[end - 1] === ')') {
            start = body.indexOf(marker, start + marker.length);
            end--;
        }
        if (start >= 0 && start < end) call = body.slice(start + marker.length, end + 1);
    }
    const open = locationStart(call);
    if (open < 0) return null;
    let name = call.slice(0, open).trim(), javaOwner;
    // Java stacks join the qualified method directly to "(File.java:N)".
    if (open && !/\s/.test(call[open - 1]) && /\.java:\d+\)$/.test(call)) {
        const dot = name.lastIndexOf('.');
        if (dot > 0) javaOwner = name.slice(name.lastIndexOf('/') + 1, dot);
        name = name.slice(dot + 1);
    }
    const frame = runtimePosition(call.slice(open + 1, -1), name || null);
    if (frame && javaOwner) frame.javaOwner = javaOwner;
    return frame;
}

// Parse the runtime's notation only. Symbol attribution always comes from
// the indexed syntax tree in createStackFrame.
function runtimeFrame(text) {
    let m;
    if (text.startsWith('at ') || text.startsWith('at\t')) {
        // .NET: "at Namespace.Type.Method(...) in C:\src\File.cs:line 42"
        m = /^at\s+([^\s(]+)(?:\(.*\))?\s+in\s+(.+):line\s+(\d+)$/.exec(text);
        if (m) return { funcName: m[1].split('.').pop(), file: m[2], line: Number(m[3]), col: null };
        return atPosition(text);
    }
    m = /^(?:\|\s*)?File\s+"([^"]+)",\s+line\s+(\d+)(?:,\s+in\s+(.+))?/.exec(text);
    if (m) return { file: m[1], line: Number(m[2]), funcName: m[3] || null, col: null };

    if (text.startsWith('#')) {
        // GDB or a sanitizer. Retain the column in either style.
        // Separate the prefix first so repeated "at" fragments don't
        // cause a fresh search of the whole remaining line.
        m = /^#\d+\s+(?:0x[0-9a-f]+\s+)?(?:in\s+)?([^\s(]+)(.*)$/i.exec(text);
        if (m) {
            const rest = m[2].replace(/^\([^)]*\)/, '').trim();
            const at = /(?:^|\s)at\s+/.exec(rest);
            const source = at ? rest.slice(at.index + at[0].length) : rest;
            const loc = /^(.+\.(?:c|cc|cpp|cxx|h|hpp):\d+(?::\d+)?)/i.exec(source);
            if (loc) return runtimePosition(loc[1], m[1].split('::').pop());
        }
    }
    // MSVC native exception locations and diagnostics.
    m = /^(.+\.(?:c|cc|cpp|cxx|h|hpp|cs))\((\d+)(?:,(\d+))?\)/i.exec(text);
    if (m) return { file: m[1], line: Number(m[2]), col: m[3] ? Number(m[3]) : null, funcName: null };

    // Rust panic headers, including the older quoted-message form (#251).
    const panic = text.indexOf('panicked at ');
    if (panic >= 0) {
        const source = text.slice(panic + 'panicked at '.length).replace(/^'(?:[^'\\]|\\.)*',\s+/, '');
        m = /^(.+\.rs:\d+(?::\d+)?)/.exec(source);
        if (m) return runtimePosition(m[1]);
    }
    m = /^(.+\.go:\d+(?::\d+)?)(?:\s+\+0x[0-9a-f]+)?$/i.exec(text);
    if (m) return runtimePosition(m[1]);

    // Firefox and Safari allow an empty function and @ in the URL itself.
    const at = text.indexOf('@');
    if (at >= 0 && !/[\\/]/.test(text.slice(0, at))) {
        return runtimePosition(text.slice(at + 1), text.slice(0, at) || null);
    }
    if (/^[a-z][\w+.-]*:\/\//i.test(text)) return runtimePosition(text);
    // A standalone source location or one embedded in a diagnostic.
    m = /(?:^|\s)((?:[a-z]:)?[^\s:]+\.\w+:\d+(?::\d+)?)/i.exec(text);
    return m ? runtimePosition(m[1]) : null;
}

function goFrameName(text) {
    if (!text.endsWith(')')) return null;
    // The receiver may be parenthesized. Ignore generic instantiation
    // markers before looking for the final dot (fix #251).
    const name = /^([^\s(]+(?:\([^)]*\)\.[^\s(]+)?)\(/.exec(text);
    if (!name) return null;
    return name[1].replace(/\[[^\]]*\]$/, '').split('.').pop() || null;
}

/**
 * Parse a stack trace and show code for each frame
 * @param {object} index - ProjectIndex instance
 * @param {string} stackText - Stack trace text
 * @returns {object} Parsed frames with code context
 */
function parseStackTrace(index, stackText) {
    const frames = [];
    const lookup = {};
    // Also accept escaped newlines from single-line pastes before a frame.
    // A Windows path such as C:\new\name.js must stay intact.
    const lines = stackText.split(/\r?\n|\\n(?=\s|at\s|File\s|#\d|goroutine\s|\d+:\s)/);
    let pendingGo = null, pendingRust = null, skippedFrames = 0;
    for (const line of lines) {
        const text = line.trim();
        if (!text) continue;
        const rustName = /^\d+:\s+(.+)$/.exec(text);
        if (rustName && !/\.rs:\d+/.test(rustName[1])) {
            pendingRust = rustName[1].trim();
            pendingGo = null;
            continue;
        }
        const frame = runtimeFrame(text);
        if (frame && Number.isSafeInteger(frame.line) && frame.line > 0 &&
            (frame.col === null || Number.isSafeInteger(frame.col))) {
            if (!frame.funcName && frame.file.endsWith('.go')) frame.funcName = pendingGo;
            if (!frame.funcName && frame.file.endsWith('.rs')) frame.funcName = pendingRust;
            frames.push(createStackFrame(index, frame.file, frame.line, frame.funcName, frame.col, text, lookup, frame.javaOwner));
            pendingGo = null;
        } else {
            // Unknown Source, Native Method, and zero-position frames.
            if (/^at\s/.test(text)) skippedFrames++;
            pendingGo = goFrameName(text);
        }
        pendingRust = null;
    }

    return {
        advisory: 'best-effort-frame-matching',
        frameCount: frames.length,
        ...(skippedFrames > 0 && { skippedFrames }),
        frames
    };
}

module.exports = { parseStackTrace, findBestMatchingFile, createStackFrame, calculatePathSimilarity };
