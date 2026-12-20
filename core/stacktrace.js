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

/**
 * Parse a stack trace and show code for each frame
 * @param {object} index - ProjectIndex instance
 * @param {string} stackText - Stack trace text
 * @returns {object} Parsed frames with code context
 */
function parseStackTrace(index, stackText) {
    const frames = [];
    const lookup = {};
    const lines = stackText.split(/\\n|\n/);

    // Stack trace patterns for different languages/runtimes
    // Order matters - more specific patterns first
    const patterns = [
        // .NET: "at Namespace.Type.Method(...) in /src/File.cs:line 42"
        // and Windows drive-letter paths.
        { regex: /at\s+([^\s(]+)(?:\([^)]*\))?\s+in\s+(.+?):line\s+(\d+)/, extract: (m) => ({ funcName: m[1].split('.').pop(), file: m[2], line: parseInt(m[3]), col: null }) },
        // Native sanitizers: "#0 0x... in ns::func /src/file.cpp:42:7"
        { regex: /#\d+\s+(?:0x[0-9a-f]+\s+)?in\s+([^\s(]+)(?:\([^)]*\))?\s+(.+\.(?:c|cc|cpp|cxx|h|hpp)):(\d+)(?::(\d+))?/i, extract: (m) => ({ funcName: m[1].split('::').pop(), file: m[2], line: parseInt(m[3]), col: m[4] ? parseInt(m[4]) : null }) },
        // GDB/lldb: "#0 ns::func (...) at src/file.cpp:42"
        { regex: /#\d+\s+(?:0x[0-9a-f]+\s+in\s+)?([^\s(]+).*?\bat\s+(.+\.(?:c|cc|cpp|cxx|h|hpp)):(\d+)/i, extract: (m) => ({ funcName: m[1].split('::').pop(), file: m[2], line: parseInt(m[3]), col: null }) },
        // MSVC diagnostics and native exception locations: "src\\file.cpp(42)"
        { regex: /(.+\.(?:c|cc|cpp|cxx|h|hpp|cs))\((\d+)(?:,(\d+))?\)/i, extract: (m) => ({ file: m[1], line: parseInt(m[2]), col: m[3] ? parseInt(m[3]) : null, funcName: null }) },
        // Rust pre-1.65 panic header: "panicked at 'message', src/main.rs:150:9"
        // MUST precede the Node pattern — its [^():]+ file group has no
        // space/comma guard, so the quoted message glued into the file field
        // and the panic-location frame never resolved (fix #251).
        { regex: /panicked at '(?:[^'\\]|\\.)*',\s+([^\s:]+):(\d+)(?::(\d+))?/, extract: (m) => ({ file: m[1], line: parseInt(m[2]), col: m[3] ? parseInt(m[3]) : null, funcName: null }) },
        // V8 nested eval: "at eval (eval at createProcessor (file.js:10:5), <anonymous>:1:20)"
        // Attribute to the outer function — the inner <anonymous> position
        // has no project file (fix #251: the name parsed as "eval (eval at …").
        { regex: /at\s+.*?\beval at\s+(.+?)\s+\(([^():]+):(\d+)(?::(\d+))?\)/, extract: (m) => ({ funcName: m[1], file: m[2], line: parseInt(m[3]), col: m[4] ? parseInt(m[4]) : null }) },
        // JavaScript Node.js: "at functionName (file.js:line:col)" or "at file.js:line:col"
        { regex: /at\s+(?:async\s+)?(?:(.+?)\s+\()?([^():]+):(\d+)(?::(\d+))?\)?/, extract: (m) => ({ funcName: m[1] || null, file: m[2], line: parseInt(m[3]), col: m[4] ? parseInt(m[4]) : null }) },
        // Deno: "at functionName (file:///path/to/file.ts:line:col)"
        { regex: /at\s+(?:async\s+)?(?:(.+?)\s+\()?file:\/\/([^:]+):(\d+)(?::(\d+))?\)?/, extract: (m) => ({ funcName: m[1] || null, file: m[2], line: parseInt(m[3]), col: m[4] ? parseInt(m[4]) : null }) },
        // Bun: "at functionName (file.js:line:col)" - similar to Node but may have different formatting
        { regex: /^\s+at\s+(.+?)\s+\[as\s+\w+\]\s+\(([^:]+):(\d+):(\d+)\)/, extract: (m) => ({ funcName: m[1], file: m[2], line: parseInt(m[3]), col: parseInt(m[4]) }) },
        // Browser Chrome/V8: "at functionName (http://... or file:// ...)"
        { regex: /at\s+(?:async\s+)?(?:(.+?)\s+\()?(?:https?:\/\/[^/]+)?([^():]+):(\d+)(?::(\d+))?\)?/, extract: (m) => ({ funcName: m[1] || null, file: m[2], line: parseInt(m[3]), col: m[4] ? parseInt(m[4]) : null }) },
        // Firefox: "functionName@file:line:col"
        { regex: /^(.+)@(.+):(\d+):(\d+)$/, extract: (m) => ({ funcName: m[1] || null, file: m[2], line: parseInt(m[3]), col: parseInt(m[4]) }) },
        // Safari: "functionName@file:line:col" (similar to Firefox)
        { regex: /^(.+)@(?:https?:\/\/[^/]+)?([^:]+):(\d+)(?::(\d+))?$/, extract: (m) => ({ funcName: m[1] || null, file: m[2], line: parseInt(m[3]), col: m[4] ? parseInt(m[4]) : null }) },
        // Python: "File \"file.py\", line N, in function"
        { regex: /File\s+"([^"]+)",\s+line\s+(\d+)(?:,\s+in\s+(.+))?/, extract: (m) => ({ file: m[1], line: parseInt(m[2]), funcName: m[3] || null, col: null }) },
        // Go: "file.go:line" or "package/file.go:line +0x..."
        { regex: /^\s*([^\s:]+\.go):(\d+)(?:\s|$)/, extract: (m) => ({ file: m[1], line: parseInt(m[2]), funcName: null, col: null }) },
        // Go with function: "package.FunctionName()\n\tfile.go:line"
        // Also handles method syntax: "package.(*Type).Method(...)"
        { regex: /^\s*((?:[^\s(]|\([^)]*\))+)\(.*\)$/, extract: null }, // Skip function-only lines
        // Java: "at package.Class.method(File.java:line)"
        { regex: /at\s+([^(]+)\(([^:]+):(\d+)\)/, extract: (m) => ({ funcName: m[1].split('.').pop(), file: m[2], line: parseInt(m[3]), col: null }) },
        // Rust: "at src/main.rs:line:col" or panic location
        { regex: /(?:at\s+)?([^\s:]+\.rs):(\d+)(?::(\d+))?/, extract: (m) => ({ file: m[1], line: parseInt(m[2]), col: m[3] ? parseInt(m[3]) : null, funcName: null }) },
        // Generic: "file:line" as last resort
        { regex: /([^\s:]+\.\w+):(\d+)(?::(\d+))?/, extract: (m) => ({ file: m[1], line: parseInt(m[2]), col: m[3] ? parseInt(m[3]) : null, funcName: null }) }
    ];

    // Track Go function names that appear on a line before the file:line
    let pendingGoFuncName = null;
    // Rust backtraces likewise split `N: crate::path` and `at file.rs:L:C`
    // across two physical lines.
    let pendingRustFuncName = null;
    let skippedFrames = 0;

    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        const rustName = trimmed.match(/^\d+:\s+(.+)$/);
        if (rustName && !/\.rs:\d+/.test(rustName[1])) {
            pendingRustFuncName = rustName[1].trim();
            pendingGoFuncName = null;
            continue;
        }

        // Try each pattern until one matches
        let matched = false;
        for (const pattern of patterns) {
            const match = pattern.regex.exec(trimmed);
            if (match) {
                if (pattern.extract === null) {
                    // Go function-only line (e.g. "package.FunctionName()")
                    // Extract the function name and carry it forward to the next file:line
                    // Generic instantiation markers first: "pkg.MapKeys[...]"
                    // — lastIndexOf('.') landed inside the brackets and the
                    // frame name parsed as "]" (fix #251).
                    const fullName = match[1].replace(/\[[^\]]*\]$/, '');
                    // Go uses fully-qualified names: pkg/path.FuncName or pkg/path.(*Type).Method
                    const lastDot = fullName.lastIndexOf('.');
                    pendingGoFuncName = lastDot >= 0 ? fullName.slice(lastDot + 1) : fullName;
                    // Strip Go method receiver syntax: (*Type).Method → Method
                    if (pendingGoFuncName.startsWith('(*')) {
                        const parenClose = pendingGoFuncName.indexOf(').');
                        if (parenClose >= 0) pendingGoFuncName = pendingGoFuncName.slice(parenClose + 2);
                    }
                    matched = true;
                    break;
                }
                const extracted = pattern.extract(match);
                if (extracted && extracted.file && extracted.line) {
                    // Use pending Go function name if no function name extracted
                    if (!extracted.funcName && pendingGoFuncName) {
                        extracted.funcName = pendingGoFuncName;
                    }
                    if (!extracted.funcName && pendingRustFuncName &&
                        /\.rs$/i.test(extracted.file)) {
                        extracted.funcName = pendingRustFuncName;
                    }
                    pendingGoFuncName = null;
                    pendingRustFuncName = null;
                    frames.push(createStackFrame(
                        index,
                        extracted.file,
                        extracted.line,
                        extracted.funcName,
                        extracted.col,
                        trimmed,
                        lookup
                    ));
                    matched = true;
                    break; // Move to next line
                }
            }
        }
        if (!matched) {
            // Frame-shaped lines without a resolvable file:line — Java
            // "(Unknown Source)"/"(Native Method)", zero-position frames —
            // used to vanish without a trace (fix #251: inconsistent with
            // unfound-file frames, which render found=false).
            if (/^at\s/.test(trimmed)) skippedFrames++;
            pendingGoFuncName = null; // Reset if line doesn't match any pattern
            pendingRustFuncName = null;
        }
    }

    return {
        // Advisory command (v4 two-tier surface): frames matched by path
        // similarity scoring, not verified identity.
        advisory: 'best-effort-frame-matching',
        frameCount: frames.length,
        ...(skippedFrames > 0 && { skippedFrames }),
        frames
    };
}

module.exports = { parseStackTrace, findBestMatchingFile, createStackFrame, calculatePathSimilarity };
