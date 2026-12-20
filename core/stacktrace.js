/**
 * core/stacktrace.js - Stack trace parsing and file matching
 *
 * Extracted from project.js. All functions take an `index` (ProjectIndex)
 * as the first argument instead of using `this`.
 */

const fs = require('fs');
const path = require('path');
const { isPathInsideRoot, codeUnitCompare } = require('./shared');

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

// A caller-supplied path can name a non-indexed file. As in #285,
// never read one unless its real path is inside the project.
function unindexedLocation(index, exact) {
    try {
        if (isPathInsideRoot(index.root, exact) && fs.statSync(exact).isFile()) {
            return { path: exact, relativePath: path.relative(index.root, exact), confidence: 0.5 };
        }
    } catch { /* Missing or inaccessible. */ }
    return null;
}

// A trace often has hundreds of frames. Build the suffix lookup once,
// only when the trace includes a path that needs it.
function frameLocation(index, filePath, funcName, lineNum, lookup) {
    const written = filePath.replace(/\\/g, '/');
    const exact = path.resolve(index.root, written);
    const qualified = written.includes('/');
    if (qualified) {
        const entry = index.files.get(exact);
        if (entry) return { path: exact, relativePath: entry.relativePath, confidence: 0.9 };
        const fallback = unindexedLocation(index, exact);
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
    if (!candidates) return qualified ? null : unindexedLocation(index, exact);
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
    const symbols = funcName && index.symbols.get(funcName);
    if (symbols) {
        const atLine = new Set(symbols.filter(s => s.startLine <= lineNum && lineNum <= s.endLine).map(s => s.file));
        const owners = best.filter(c => atLine.has(c.path));
        if (owners.length === 1) return { ...owners[0], confidence: 1, verifiedFunction: true };
        if (owners.length) best = owners;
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
 * @returns {object} Stack frame with code context
 */
function createStackFrame(index, filePath, lineNum, funcName, col, rawLine, lookup = {}) {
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
    const key = JSON.stringify([filePath, funcName, lineNum]);
    lookup.matches ??= new Map();
    if (!lookup.matches.has(key)) {
        if (lookup.matches.size >= 256) lookup.matches.delete(lookup.matches.keys().next().value);
        lookup.matches.set(key, frameLocation(index, filePath, funcName, lineNum, lookup));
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
        if (match.verifiedFunction) {
            frame.verifiedFunction = true;
        }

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

            // Try to find function info — always use AST to find enclosing function at this line,
            // then verify against the parsed function name from the stack trace
            const enclosing = index.findEnclosingFunction(resolvedPath, lineNum, true);
            if (funcName) {
                const symbols = index.symbols.get(funcName);
                if (symbols) {
                    const funcMatch = symbols.find(s =>
                        s.file === resolvedPath &&
                        s.startLine <= lineNum && s.endLine >= lineNum
                    );
                    if (funcMatch) {
                        frame.functionInfo = {
                            name: funcMatch.name,
                            startLine: funcMatch.startLine,
                            endLine: funcMatch.endLine,
                            params: funcMatch.params
                        };
                        frame.confidence = 1.0; // High confidence when function verified
                    } else if (enclosing) {
                        // Stack trace function name doesn't match — use AST-resolved function
                        // (source may have changed, or the name was from a transpiled/minified trace)
                        frame.functionInfo = {
                            name: enclosing.name,
                            startLine: enclosing.startLine,
                            endLine: enclosing.endLine,
                            params: enclosing.params,
                            inferred: true,
                            traceName: funcName  // preserve original name from stack trace
                        };
                        frame.confidence = Math.min(frame.confidence, 0.7);
                    } else {
                        // Function name doesn't match AND no enclosing function found
                        const anyMatch = symbols?.find(s => s.file === resolvedPath);
                        if (anyMatch) {
                            frame.functionInfo = {
                                name: anyMatch.name,
                                startLine: anyMatch.startLine,
                                endLine: anyMatch.endLine,
                                params: anyMatch.params,
                                lineMismatch: true
                            };
                            frame.confidence = Math.min(frame.confidence, 0.5);
                        }
                    }
                } else if (enclosing) {
                    // funcName not in symbol table — use AST enclosing function
                    frame.functionInfo = {
                        name: enclosing.name,
                        startLine: enclosing.startLine,
                        endLine: enclosing.endLine,
                        params: enclosing.params,
                        inferred: true,
                        traceName: funcName
                    };
                    frame.confidence = Math.min(frame.confidence, 0.6);
                }
            } else if (enclosing) {
                // No function name in stack - find enclosing function
                frame.functionInfo = {
                    name: enclosing.name,
                    startLine: enclosing.startLine,
                    endLine: enclosing.endLine,
                    params: enclosing.params,
                    inferred: true
                };
            }
        } catch (e) {
            frame.error = e.message;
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

function atPosition(text) {
    const body = text.replace(/^at\s+(?:async\s+)?/, '');
    if (!body.endsWith(')')) return runtimePosition(body);
    // Nested eval carries a real outer source and an anonymous position.
    // Keep the outer source, including any parentheses in its path (#251).
    const evalAt = body.lastIndexOf('eval at ');
    const end = body.indexOf('), ', evalAt);
    const call = evalAt >= 0 && end > evalAt
        ? body.slice(evalAt + 'eval at '.length, end + 1) : body;
    const open = call.indexOf('(');
    if (open < 0) return null;
    let name = call.slice(0, open).trim();
    // Java stacks join the qualified method directly to "(File.java:N)".
    if (open && !/\s/.test(call[open - 1]) && /\.java:\d+\)$/.test(call)) {
        name = name.slice(name.lastIndexOf('.') + 1);
    }
    return runtimePosition(call.slice(open + 1, -1), name || null);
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
            frames.push(createStackFrame(index, frame.file, frame.line, frame.funcName, frame.col, text, lookup));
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
