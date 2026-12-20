/**
 * eval/outcome-policy.js - Pure logic for the task-outcome eval.
 *
 * The outcome eval (eval/run-outcome-eval.js) measures downstream TASK
 * outcomes: the same mechanical task executed by fixed scripted policies
 * ("arms") that differ only in the discovery tool available — text grep vs
 * UCN's public CLI — with the language toolchain as the only judge. This
 * module holds everything that can be pure and unit-tested: proposal
 * extraction, mechanical edit application, judge-output parsing, error-set
 * diffing, and paired aggregation. No filesystem, no child processes.
 *
 * Design rules inherited from the eval suite:
 *   - deterministic ordering everywhere (codeUnitCompare, never locale);
 *   - the judge is the compiler/type-checker — never model judgment;
 *   - a task where EVERY arm fails carries no discriminating signal and is
 *     excluded from paired deltas but disclosed (allArmsBroke).
 */

'use strict';

const IDENT_CHAR = 'A-Za-z0-9_$';

function codeUnitCompare(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Word-boundary identifier matcher (global). `$` counts as an identifier
 *  character so JS `$name` idioms never half-match; harmless elsewhere. */
function identifierRegex(name) {
    return new RegExp(
        `(?<![${IDENT_CHAR}])${escapeRegExp(name)}(?![${IDENT_CHAR}])`, 'g');
}

/** Replace every word-boundary occurrence of name on one line. */
function renameOnLine(line, name, newName) {
    return line.replace(identifierRegex(name), newName);
}

/** Replace only the FIRST word-boundary occurrence — the definition-line
 *  rename. A def line can repeat the symbol as something else entirely:
 *  Java `public JsonWriter value(long value)` repeats it as a PARAMETER,
 *  Go `func (r *Route) BuildVarsFunc(f BuildVarsFunc) *Route` as a TYPE —
 *  renaming those breaks the body/type while the declared name comes first
 *  on its own line in every supported grammar. Proposed SITES keep
 *  all-occurrence semantics (line granularity is the instrument's design). */
function renameFirstOnLine(line, name, newName) {
    const pattern = identifierRegex(name);
    pattern.lastIndex = 0;
    const match = pattern.exec(line);
    if (!match) return line;
    return line.slice(0, match.index) + newName +
        line.slice(match.index + name.length);
}

/**
 * Apply a rename to file content at the proposed 1-based lines only.
 * Returns { content, replacedLines, noEffectLines } — a proposed line where
 * the name does not occur is a wasted edit the arm pays for in precision.
 */
function applyRenameToContent(content, lineNumbers, name, newName) {
    const lines = content.split('\n');
    const replacedLines = [];
    const noEffectLines = [];
    const wanted = [...new Set(lineNumbers)].sort((a, b) => a - b);
    for (const lineNo of wanted) {
        const index = lineNo - 1;
        if (index < 0 || index >= lines.length) {
            noEffectLines.push(lineNo);
            continue;
        }
        const replaced = renameOnLine(lines[index], name, newName);
        if (replaced === lines[index]) {
            noEffectLines.push(lineNo);
        } else {
            lines[index] = replaced;
            replacedLines.push(lineNo);
        }
    }
    return { content: lines.join('\n'), replacedLines, noEffectLines };
}

/**
 * Apply the exact expression edits emitted by `plan`.
 *
 * A semantic plan can distinguish two same-named calls on one source line;
 * reducing that plan to a line number and renaming every occurrence destroys
 * the evidence the outcome instrument is meant to judge. Edits are located
 * from their reported start line and applied from the end of the file toward
 * the beginning so earlier offsets remain stable. Multiline expressions are
 * supported as long as their first token starts on the reported line.
 */
function applyPlannedEditsToContent(content, edits) {
    const lines = content.split('\n');
    const offsets = [];
    let offset = 0;
    for (const line of lines) {
        offsets.push(offset);
        offset += line.length + 1;
    }
    const located = [];
    const noEffectEdits = [];
    for (const edit of edits) {
        const expression = String(edit.expression || '');
        const newExpression = String(edit.newExpression || '');
        const lineIndex = Number(edit.line) - 1;
        if (!expression || lineIndex < 0 || lineIndex >= offsets.length) {
            noEffectEdits.push(edit);
            continue;
        }
        const lineStart = offsets[lineIndex];
        const nextLineStart = lineIndex + 1 < offsets.length
            ? offsets[lineIndex + 1] : content.length + 1;
        const start = content.indexOf(expression, lineStart);
        if (start < lineStart || start >= nextLineStart) {
            noEffectEdits.push(edit);
            continue;
        }
        located.push({ start, end: start + expression.length, newExpression, edit });
    }
    located.sort((a, b) => b.start - a.start);
    let result = content;
    let lastStart = Infinity;
    const appliedEdits = [];
    for (const item of located) {
        if (item.end > lastStart) {
            // Overlapping edits should have been combined by plan. Refuse to
            // guess an application order and meter the duplicate as no-effect.
            noEffectEdits.push(item.edit);
            continue;
        }
        result = result.slice(0, item.start) + item.newExpression + result.slice(item.end);
        lastStart = item.start;
        appliedEdits.push(item.edit);
    }
    return { content: result, appliedEdits, noEffectEdits };
}

/** Delete a definition's line range (1-based, inclusive). */
function applyDeleteToContent(content, startLine, endLine) {
    const lines = content.split('\n');
    const from = Math.max(0, startLine - 1);
    const to = Math.min(lines.length, endLine);
    lines.splice(from, to - from);
    return lines.join('\n');
}

/**
 * Strip one imported name from an import-syntax line.
 * Returns the new line text, or null when the line should be dropped
 * (the name was the only thing the line imported).
 * Handles the comma-list shapes of Python/JS/TS/Rust; Go imports are
 * package-level and never reach this.
 */
function stripNameFromImportLine(line, name) {
    // Only touch the imported-names region, never the module path
    // (`from a import a` must strip the second `a` only).
    const importKeyword = line.match(/\bimport\s/);
    let regionStart = 0;
    if (importKeyword) {
        regionStart = importKeyword.index + importKeyword[0].length;
    } else {
        const brace = line.indexOf('{');
        if (brace >= 0) regionStart = brace;
    }
    const head = line.slice(0, regionStart);
    const region = line.slice(regionStart);
    const pattern = identifierRegex(name);
    if (!pattern.test(region)) return line;
    // name followed by a comma: remove "name," (and the space after)
    let out = region.replace(new RegExp(
        `(?<![${IDENT_CHAR}])${escapeRegExp(name)}(?![${IDENT_CHAR}])\\s*,\\s*`), '');
    if (out !== region) return head + out;
    // comma before the name: remove ", name"
    out = region.replace(new RegExp(
        `\\s*,\\s*${escapeRegExp(name)}(?![${IDENT_CHAR}])`), '');
    if (out !== region) return head + out;
    // sole import — drop the whole line
    return null;
}

// ── Arm proposal extraction ─────────────────────────────────────────────────

function siteKey(site) {
    return `${site.file}:${site.line}`;
}

/**
 * Site set for the UCN arms from a `plan --rename-to --json` document.
 *   mode 'confirmed': the engine's confirmed changes only (tier-blind agent);
 *   mode 'contract':  + visible unverified sites, plus escalation files the
 *                     account discloses as never analyzed (unparsed +
 *                     unsupported), which the arm must grep itself.
 *
 * Contract-arm non-slot deferral (flask-measured, 2026-08-19): an unverified
 * site whose name binds a surface OUTSIDE the rename set is a disclosure,
 * not a rename site — editing it breaks the foreign binding while leaving it
 * never breaks the build. Two engine labels mark that shape:
 *   - `externalContract: true` (external-producer flow, override-marker
 *     contract, universal builtin name): flask `rename load` edited
 *     `ep.load()` — stdlib EntryPoint.load — and broke pyright;
 *   - `moduleAttribute: true` (fix #294 module-rooted dotted receivers):
 *     `flask.json.load(out)` binds the module-level `load` function, not the
 *     pinned JSONProvider.load — editing it broke pyright the same way.
 * Ambiguity entries (method-ambiguous, overload-ambiguous) and dispatch-slot
 * attributions (generic-param / supertype possible-dispatch) keep applying:
 * those sites CAN bind the renamed slot, and plan's #293 closure renames the
 * slot's definitions. Deferred sites are returned for disclosure, never
 * silently dropped.
 */
function armSitesFromPlan(planData, mode) {
    const sites = [];
    for (const change of planData.changes || []) {
        // A needsReview entry without a synthesized edit is an explicit
        // "verify before renaming" — the scripted agent defers those rather
        // than blindly rewriting the line.
        if (change.needsReview && !change.newExpression) continue;
        sites.push({
            file: change.file,
            line: change.line,
            kind: change.editKind,
            ...(change.expression && { expression: change.expression }),
            ...(change.newExpression && { newExpression: change.newExpression }),
        });
    }
    const escalationFiles = [];
    const deferredExternal = [];
    if (mode === 'contract') {
        for (const site of planData.unverifiedSites || []) {
            if (site.externalContract || site.moduleAttribute) {
                deferredExternal.push({ file: site.file, line: site.line });
                continue;
            }
            sites.push({ file: site.file, line: site.line, kind: 'unverified' });
        }
        const account = planData.account || {};
        for (const file of (account.unparsed && account.unparsed.files) || []) {
            escalationFiles.push(file);
        }
        for (const file of (account.unsupported && account.unsupported.files) || []) {
            escalationFiles.push(file);
        }
    }
    const unique = new Map();
    for (const site of sites) {
        if (!unique.has(siteKey(site))) unique.set(siteKey(site), site);
    }
    return {
        sites: [...unique.values()].sort((a, b) =>
            codeUnitCompare(a.file, b.file) || a.line - b.line),
        escalationFiles: [...new Set(escalationFiles)].sort(codeUnitCompare),
        deferredExternal: deferredExternal.sort((a, b) =>
            codeUnitCompare(a.file, b.file) || a.line - b.line),
    };
}

/**
 * Grep arm proposal: every word-boundary occurrence of the name in every
 * source file (comments and strings included — that is what a text rename
 * does). contentByFile: Map<relativePath, content>. Metering mirrors what a
 * grep-only agent pays: bytes scanned, files scanned, and the matched lines
 * it must read (outputChars ~ `grep -rn` output).
 */
function grepProposal(contentByFile, name) {
    const pattern = identifierRegex(name);
    const sites = [];
    let scannedBytes = 0;
    let outputChars = 0;
    const files = [...contentByFile.keys()].sort(codeUnitCompare);
    for (const file of files) {
        const content = contentByFile.get(file);
        scannedBytes += Buffer.byteLength(content, 'utf8');
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i++) {
            pattern.lastIndex = 0;
            if (!pattern.test(lines[i])) continue;
            sites.push({ file, line: i + 1, kind: 'text-match' });
            outputChars += file.length + String(i + 1).length + lines[i].length + 2;
        }
    }
    return { sites, scannedBytes, filesScanned: files.length, outputChars };
}

// ── Delete-triage verdicts ──────────────────────────────────────────────────

/** Tier-blind UCN verdict: safe iff `show` reports zero confirmed callers. */
function deleteVerdictFromShow(showData) {
    const context = showData.context || {};
    const confirmed = Array.isArray(context.callers) ? context.callers.length : 0;
    return { safe: confirmed === 0, confirmedCallers: confirmed };
}

/**
 * Contract-following UCN verdict from `usages --json` rows: unsafe when any
 * row is neither the definition nor an import (imports are removed by the
 * deletion itself). Rows inside the definition's own range are deleted WITH
 * it (a body call like `self.map.contains_key(...)` is not outside evidence)
 * — pass def {file, startLine, endLine} to exclude them. Conservative on
 * references — a shadowing local still counts as usage evidence.
 */
function deleteVerdictFromUsages(usageRows, def) {
    let usageEvidence = 0;
    for (const row of usageRows || []) {
        const type = row.usageType || 'reference';
        if (type === 'definition' || type === 'import') continue;
        if (def && (row.relativePath || row.file) === def.file &&
            row.line >= def.startLine && row.line <= def.endLine) continue;
        usageEvidence++;
    }
    return { safe: usageEvidence === 0, usageEvidence };
}

/**
 * Grep verdict: unsafe when any word-boundary match falls outside the
 * definition range and outside import-shaped lines. A comment or string
 * mention counts as usage evidence — grep cannot classify it.
 */
function grepDeleteVerdict(contentByFile, name, defFile, startLine, endLine) {
    const pattern = identifierRegex(name);
    const importLike = /^\s*(?:from\s|import\s|use\s|const\s.*=\s*require\s*\()/;
    let evidence = 0;
    let scannedBytes = 0;
    let outputChars = 0;
    const files = [...contentByFile.keys()].sort(codeUnitCompare);
    for (const file of files) {
        const content = contentByFile.get(file);
        scannedBytes += Buffer.byteLength(content, 'utf8');
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i++) {
            pattern.lastIndex = 0;
            if (!pattern.test(lines[i])) continue;
            outputChars += file.length + lines[i].length + 2;
            if (file === defFile && i + 1 >= startLine && i + 1 <= endLine) continue;
            if (importLike.test(lines[i])) continue;
            evidence++;
        }
    }
    return { safe: evidence === 0, usageEvidence: evidence, scannedBytes, outputChars };
}

/**
 * Membership of one task's definition in a `deadcode --json` answer.
 * The audit's claim set is the engine's actual deletability surface: a claim
 * means the DEFAULT audit — exported, decorated, contract-shielded and
 * entry-point symbols already excluded — found no usage evidence. A symbol
 * the audit declines to claim is not thereby proven live; it is proven
 * "not provably dead by this audit", which is exactly the review tier.
 * claimsWithdrawn mirrors the audit's own coverage honesty — a withdrawn
 * claim set proves nothing in either direction.
 */
function deadcodeClaimForTask(deadcodeDoc, task) {
    // Accept the public CLI document ({ data: [claims], meta: { coverage } })
    // and the internal result shape ({ symbols, coverage }).
    const doc = deadcodeDoc || {};
    const symbols = Array.isArray(doc.data) ? doc.data
        : Array.isArray(doc.symbols) ? doc.symbols
            : (doc.data && doc.data.symbols) || [];
    const coverage = (doc.meta && doc.meta.coverage) || doc.coverage ||
        (doc.data && doc.data.coverage) || null;
    const claimed = symbols.some(symbol =>
        symbol.name === task.name &&
        symbol.file === task.relativePath &&
        symbol.startLine >= task.startLine &&
        symbol.startLine <= (task.endLine || task.startLine));
    return {
        claimed,
        claimsWithdrawn: !!(coverage && coverage.claimsWithdrawn),
    };
}

/**
 * Tri-state contract-arm delete verdict: 'unsafe' | 'safe' | 'review'.
 *
 * The binary contract verdict said "safe" whenever text evidence was zero —
 * but zero text evidence cannot prove a method deletable in languages with
 * implicit contracts (websocket's net.Error Temporary/Timeout methods have
 * no project references, and deleting them breaks interface satisfaction
 * every text/AST arm is blind to). The engine's deadcode audit encodes every
 * shield it has (exported exclusion, external-contract routing, heritage
 * closure, entry points), so:
 *   - any confirmed caller or usage evidence         → unsafe
 *   - zero evidence AND the default audit CLAIMS it  → safe
 *   - zero evidence, not claimed (or audit unusable) → review
 * Review is the honest third answer a grep arm cannot give: "no text
 * evidence, but not provably dead — verify the contract surface first."
 */
function deleteVerdictTriState({ confirmedCallers, usageEvidence, audit }) {
    if (confirmedCallers > 0) return { verdict: 'unsafe', reason: 'confirmed-callers' };
    if (usageEvidence > 0) return { verdict: 'unsafe', reason: 'usage-evidence' };
    if (usageEvidence < 0) return { verdict: 'review', reason: 'usages-unavailable' };
    if (!audit) return { verdict: 'review', reason: 'audit-unavailable' };
    if (audit.claimsWithdrawn) return { verdict: 'review', reason: 'audit-coverage-incomplete' };
    if (audit.claimed) return { verdict: 'safe', reason: 'claimed-dead-by-audit' };
    return { verdict: 'review', reason: 'not-claimed-by-audit' };
}

/**
 * Contract-arm delete verdict from the engine's own deletion assessment
 * (`plan <handle> --delete --json`). The arm no longer composes a verdict
 * out of three commands: it reports what the engine says, so the eval
 * scores the answer an agent actually gets.
 *   no-static-dependents  -> safe
 *   has-static-dependents -> unsafe
 *   review                -> review, with the engine's reason
 * A missing or malformed answer routes review, never safe.
 */
function deleteVerdictFromAssessment(doc) {
    const data = doc && doc.data;
    if (!data || data.operation !== 'delete' || typeof data.verdict !== 'string') {
        return { verdict: 'review', reason: 'assessment-unavailable' };
    }
    if (data.verdict === 'no-static-dependents') return { verdict: 'safe', reason: data.reason };
    if (data.verdict === 'has-static-dependents') return { verdict: 'unsafe', reason: data.reason };
    return { verdict: 'review', reason: data.reason || 'review' };
}

// ── Judge-output parsing (error keys are line-INDEPENDENT so deletions that
//    shift line numbers do not manufacture phantom "new" errors) ─────────────

// Diagnostic identity must survive a rename at any position. A clipped
// key can split the new identifier before folding it back, or hide a
// genuine error whose text differs only after a common prefix (#934).
function normalizeDiagnosticMessage(message) {
    return String(message || '').replace(/\s+/g, ' ').trim();
}

// Only clip text at the reporting boundary, after matching and counting.
function errorSamples(keys) {
    return keys.slice(0, 3).map(key => key.length <= 256 ? key : key.slice(0, 255) + '…');
}

function diffRenameErrors(baselineKeys, afterKeys, oldName, newName) {
    const pattern = identifierRegex(newName);
    return diffErrorKeys(baselineKeys, afterKeys.map(key => key.replace(pattern, () => oldName)));
}

/** Diagnostic paths as the judges print them → repo-relative, slash-separated. */
function normalizeDiagnosticFile(file) {
    return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

// Each judge has two views of one parse. `parse*Diagnostics` keeps the
// location ({ key, file, line }) so a new diagnostic can be placed inside or
// outside a mutation's edit ranges; `parse*Errors` is the line-independent
// key list the baseline diff uses, unchanged.

/** `go build` / `go vet` stderr → diagnostics. */
function parseGoDiagnostics(text) {
    const diagnostics = [];
    for (const raw of String(text || '').split('\n')) {
        const line = raw.replace(/^vet:\s*/, '');
        const match = line.match(/^(.+?\.go):(\d+)(?::\d+)?:\s*(.+)$/);
        if (!match) continue;
        diagnostics.push({
            key: `${match[1]}|${normalizeDiagnosticMessage(match[3])}`,
            file: normalizeDiagnosticFile(match[1]),
            line: Number(match[2]),
        });
    }
    return diagnostics;
}

/** `go build` / `go vet` stderr → error keys. */
function parseGoErrors(text) {
    return parseGoDiagnostics(text).map(diagnostic => diagnostic.key);
}

/** `cargo check --message-format=short` output → diagnostics, deduped by
 *  key and line (the same diagnostic replayed under a second target context
 *  is one diagnostic). */
function parseCargoDiagnostics(text) {
    const seen = new Set();
    const diagnostics = [];
    for (const raw of String(text || '').split('\n')) {
        const match = raw.match(/^(.+?\.rs):(\d+):(\d+):\s*error(?:\[[^\]]+\])?:\s*(.+)$/);
        if (!match) continue;
        const key = `${match[1]}|${normalizeDiagnosticMessage(match[4])}`;
        const identity = `${key}\0${match[2]}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        diagnostics.push({ key, file: normalizeDiagnosticFile(match[1]), line: Number(match[2]) });
    }
    return diagnostics;
}

/** `cargo check --message-format=short` output → error keys.
 *  Keys are DEDUPED: cargo compiles one file under several target contexts
 *  (bench + test for benches/*.rs with --all-targets), and cached vs dirty
 *  targets replay diagnostics asymmetrically — a pristine baseline emitted
 *  `#![feature] may not be used` ONCE while the same repo with a touched
 *  bench file emitted it twice (rust-csv-measured, 2026-08-20). The multiset
 *  diff then manufactured a phantom "new" error for any arm that edits a
 *  bench file. Identical file|message keys are compilation-context echoes,
 *  not distinct errors. */
function parseCargoErrors(text) {
    return [...new Set(parseCargoDiagnostics(text).map(diagnostic => diagnostic.key))];
}

/** pyright --outputjson document → diagnostics (errors only, warnings out).
 *  Pass root to relativize diagnostic paths (report readability). */
function parsePyrightDiagnostics(doc, root) {
    const diagnostics = [];
    const prefix = root ? String(root).replace(/\/?$/, '/') : null;
    for (const diag of (doc && doc.generalDiagnostics) || []) {
        if (diag.severity !== 'error') continue;
        let file = String(diag.file || '');
        if (prefix && file.startsWith(prefix)) file = file.slice(prefix.length);
        const startLine = diag.range && diag.range.start &&
            Number.isInteger(diag.range.start.line) ? diag.range.start.line + 1 : null;
        diagnostics.push({
            key: `${file}|${diag.rule || ''}|${normalizeDiagnosticMessage(diag.message)}`,
            file: normalizeDiagnosticFile(file),
            line: startLine,
        });
    }
    return diagnostics;
}

/** pyright --outputjson document → error keys. */
function parsePyrightErrors(doc, root) {
    return parsePyrightDiagnostics(doc, root).map(diagnostic => diagnostic.key);
}

/** javac output → diagnostics (`path:line: error: message`; the `N errors`
 *  footer and warnings are ignored), deduped by key and line. Pass root to
 *  relativize absolute paths for report readability. */
function parseJavacDiagnostics(text, root) {
    const seen = new Set();
    const diagnostics = [];
    const prefix = root ? String(root).replace(/\/?$/, '/') : null;
    for (const raw of String(text || '').split('\n')) {
        const match = raw.match(/^(.+?\.java):(\d+):\s*error:\s*(.+)$/);
        if (!match) continue;
        let file = match[1];
        if (prefix && file.startsWith(prefix)) file = file.slice(prefix.length);
        const key = `${file}|${normalizeDiagnosticMessage(match[3])}`;
        const identity = `${key}\0${match[2]}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        diagnostics.push({ key, file: normalizeDiagnosticFile(file), line: Number(match[2]) });
    }
    return diagnostics;
}

/** javac output → error keys. Keys are deduped like cargo's — javac repeats
 *  a diagnostic when a file is reached through several compilation paths. */
function parseJavacErrors(text, root) {
    return [...new Set(parseJavacDiagnostics(text, root).map(diagnostic => diagnostic.key))];
}

/** tsc --noEmit output → diagnostics. */
function parseTscDiagnostics(text) {
    const diagnostics = [];
    for (const raw of String(text || '').split('\n')) {
        const match = raw.match(/^(.+?)\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*(.+)$/);
        if (!match) continue;
        diagnostics.push({
            key: `${match[1]}|${match[4]}|${normalizeDiagnosticMessage(match[5])}`,
            file: normalizeDiagnosticFile(match[1]),
            line: Number(match[2]),
        });
    }
    return diagnostics;
}

/** tsc --noEmit output → error keys. */
function parseTscErrors(text) {
    return parseTscDiagnostics(text).map(diagnostic => diagnostic.key);
}

function errorMultiset(keys) {
    const counts = new Map();
    for (const key of keys) counts.set(key, (counts.get(key) || 0) + 1);
    return counts;
}

/** New errors relative to baseline (multiset difference). */
function diffErrorKeys(baselineKeys, afterKeys) {
    const baseline = errorMultiset(baselineKeys);
    const after = errorMultiset(afterKeys);
    const newKeys = [];
    for (const [key, count] of after) {
        const extra = count - (baseline.get(key) || 0);
        for (let i = 0; i < extra; i++) newKeys.push(key);
    }
    return newKeys.sort(codeUnitCompare);
}

/**
 * Place the NEW diagnostics of a judged mutation inside or outside the
 * mutation's own edit ranges.
 *
 * judged: one judge run, { keys, diagnostics }. "New" is decided on the
 * judge's own normalized key list, the same list the baseline was built
 * from: cargo and javac keys are deduplicated, so rebuilding keys from the
 * located diagnostics would read two unchanged occurrences of one message
 * as one new error. Locations are used only to place the keys that are new.
 *
 * changedRanges: [{ file, startLine, endLine }] in POST-edit coordinates; a
 * pure deletion is zero-width (endLine < startLine) and contains nothing.
 * A new key counts as inside only when ALL of its locations are inside an
 * edit range: when a message exists both in the changed lines and
 * elsewhere, the conservative reading for a readiness gate is that a
 * dependent broke.
 */
function classifyNewDiagnostics(baselineKeys, judged, changedRanges) {
    const diagnostics = (judged && judged.diagnostics) || [];
    const afterKeys = (judged && judged.keys) || [];
    const newKeys = diffErrorKeys(baselineKeys, afterKeys);
    const ranges = (changedRanges || []).map(range => ({
        file: normalizeDiagnosticFile(range.file),
        startLine: range.startLine,
        endLine: range.endLine,
    }));
    const insideRange = diagnostic => diagnostic.line != null && ranges.some(range =>
        range.file === diagnostic.file &&
        diagnostic.line >= range.startLine && diagnostic.line <= range.endLine);
    const locationsByKey = new Map();
    for (const diagnostic of diagnostics) {
        if (!locationsByKey.has(diagnostic.key)) locationsByKey.set(diagnostic.key, []);
        locationsByKey.get(diagnostic.key).push(diagnostic);
    }
    let inside = 0;
    let outside = 0;
    const outsideSamples = [];
    for (const key of newKeys) {
        const locations = locationsByKey.get(key) || [];
        if (locations.length > 0 && locations.every(insideRange)) {
            inside++;
            continue;
        }
        outside++;
        if (outsideSamples.length < 3 && !outsideSamples.includes(key)) outsideSamples.push(key);
    }
    return { newKeys, inside, outside, outsideSamples };
}

// ── Aggregation ─────────────────────────────────────────────────────────────

function round(value, digits = 4) {
    return Number(value.toFixed(digits));
}

/**
 * Aggregate per-arm outcomes over rename tasks and compute paired deltas.
 * Each task: { id, arms: { <armName>: { broken, newErrorCount, proposedSites,
 * noEffectEdits, cost: { outputChars, toolCalls, wallMs } } } }.
 * Tasks where every arm broke (or every arm was clean AND proposed identical
 * sites) still count in per-arm rates; paired comparisons additionally report
 * the discriminating subset.
 */
function aggregateRenameTasks(tasks, armNames) {
    const perArm = {};
    for (const arm of armNames) {
        const rows = tasks.map(task => task.arms[arm]).filter(Boolean);
        if (rows.length === 0) { perArm[arm] = null; continue; }
        perArm[arm] = {
            tasks: rows.length,
            brokenBuildRate: round(rows.filter(row => row.broken).length / rows.length),
            avgNewErrors: round(rows.reduce((sum, row) => sum + row.newErrorCount, 0) / rows.length, 2),
            avgProposedSites: round(rows.reduce((sum, row) => sum + row.proposedSites, 0) / rows.length, 2),
            avgNoEffectEdits: round(rows.reduce((sum, row) => sum + (row.noEffectEdits || 0), 0) / rows.length, 2),
            avgOutputChars: Math.round(rows.reduce((sum, row) => sum + row.cost.outputChars, 0) / rows.length),
            avgToolCalls: round(rows.reduce((sum, row) => sum + row.cost.toolCalls, 0) / rows.length, 2),
            avgWallMs: Math.round(rows.reduce((sum, row) => sum + row.cost.wallMs, 0) / rows.length),
        };
    }
    const allArmsBroke = tasks.filter(task =>
        armNames.every(arm => task.arms[arm] && task.arms[arm].broken)).length;
    const allArmsClean = tasks.filter(task =>
        armNames.every(arm => task.arms[arm] && !task.arms[arm].broken)).length;

    const paired = {};
    for (let i = 0; i < armNames.length; i++) {
        for (let j = 0; j < armNames.length; j++) {
            if (i === j) continue;
            const a = armNames[i];
            const b = armNames[j];
            let aCleanBBroken = 0;
            for (const task of tasks) {
                const armA = task.arms[a];
                const armB = task.arms[b];
                if (!armA || !armB) continue;
                if (!armA.broken && armB.broken) aCleanBBroken++;
            }
            paired[`${a}>-<${b}`] = aCleanBBroken;
        }
    }
    return { perArm, allArmsBroke, allArmsClean, pairedCleanVsBroken: paired };
}

/** Arm verdict as a tri-state string; binary arms map safe→'safe' else
 *  'unsafe'. Only the contract arm currently emits 'review'. */
function armDeleteVerdict(row) {
    if (typeof row.verdict === 'string') return row.verdict;
    return row.safe ? 'safe' : 'unsafe';
}

/**
 * Aggregate delete-triage verdicts against the judged ground outcome.
 * Each task: { groundBroken, arms: { <armName>: { safe | verdict, cost } } }.
 * falseSafeRate is the dangerous direction (arm said safe, deletion broke the
 * build) and is computed over 'safe' verdicts only. Review rows are counted
 * separately with their ground outcomes — reviewGroundBroken is the breakage
 * the review tier intercepted, reviewGroundClean the over-caution upper
 * bound (a compile-clean deletion can still be runtime-unsafe, which the
 * compiler judge cannot see; falseUnsafe has the same upper-bound caveat).
 */
function aggregateDeleteTasks(tasks, armNames) {
    const perArm = {};
    for (const arm of armNames) {
        const rows = tasks
            .map(task => ({
                ground: task.groundBroken,
                verdict: task.arms[arm],
                positiveSet: task.positiveSet || null,
                seededKind: task.seededKind || null,
            }))
            .filter(row => row.verdict);
        if (rows.length === 0) { perArm[arm] = null; continue; }
        const said = (list, verdict) => list.filter(row =>
            armDeleteVerdict(row.verdict) === verdict);
        const saidSafe = said(rows, 'safe');
        const saidUnsafe = said(rows, 'unsafe');
        const review = said(rows, 'review');
        const falseSafe = saidSafe.filter(row => row.ground).length;
        const falseUnsafe = saidUnsafe.filter(row => !row.ground).length;
        const decisive = saidSafe.length + saidUnsafe.length;
        const decisiveCorrect = saidSafe.filter(row => !row.ground).length +
            saidUnsafe.filter(row => row.ground).length;
        // "Decisive" alone is gameable: an arm that always answers unsafe is
        // 100% decisive with zero falseSafe and gives no deletion guidance.
        // The three views below cannot be satisfied by one constant answer.
        //   positive:   tasks independently known deletable (seeded dead
        //               additions; language-private zero-occurrence symbols
        //               the judge confirmed clean) — share answered safe;
        //   negative:   judge-broken tasks — share answered unsafe;
        //   abstention: review answers, by the arm's stated reason.
        const positiveRows = rows.filter(row => row.positiveSet && !row.ground);
        const positiveSafe = said(positiveRows, 'safe').length;
        const negativeRows = rows.filter(row => row.ground);
        const negativeUnsafe = said(negativeRows, 'unsafe').length;
        const byReason = {};
        for (const row of review) {
            const reason = row.verdict.verdictReason || 'unspecified';
            byReason[reason] = (byReason[reason] || 0) + 1;
        }
        const contractBound = rows.filter(row => row.seededKind === 'contract-bound');
        perArm[arm] = {
            tasks: rows.length,
            saidSafe: saidSafe.length,
            falseSafe,
            falseSafeRate: round(saidSafe.length === 0 ? 0 : falseSafe / saidSafe.length),
            saidUnsafe: saidUnsafe.length,
            falseUnsafeUpperBound: falseUnsafe,
            review: review.length,
            reviewGroundBroken: review.filter(row => row.ground).length,
            reviewGroundClean: review.filter(row => !row.ground).length,
            // Agreement over decisive verdicts only; review abstains.
            agreementWithJudge: round(decisive === 0 ? 0 : decisiveCorrect / decisive),
            positive: {
                tasks: positiveRows.length,
                safe: positiveSafe,
                rate: positiveRows.length === 0 ? null : round(positiveSafe / positiveRows.length),
            },
            negative: {
                tasks: negativeRows.length,
                unsafe: negativeUnsafe,
                review: said(negativeRows, 'review').length,
                safe: said(negativeRows, 'safe').length,
                correctRate: negativeRows.length === 0 ? null
                    : round(negativeUnsafe / negativeRows.length),
            },
            abstention: {
                review: review.length,
                rate: round(review.length / rows.length),
                byReason: Object.fromEntries(Object.entries(byReason)
                    .sort((a, b) => codeUnitCompare(a[0], b[0]))),
            },
            contractBound: {
                tasks: contractBound.length,
                falseSafe: said(contractBound, 'safe').filter(row => row.ground).length,
            },
            avgOutputChars: Math.round(rows.reduce((sum, row) =>
                sum + ((row.verdict.cost && row.verdict.cost.outputChars) || 0), 0) / rows.length),
            avgToolCalls: round(rows.reduce((sum, row) =>
                sum + ((row.verdict.cost && row.verdict.cost.toolCalls) || 0), 0) / rows.length, 2),
        };
    }
    return { perArm };
}

/**
 * Language-level privacy of a definition, read from its own header line.
 * This is the independent half of the positive delete set: it never asks the
 * engine whether the symbol is exported. Unknown is false (a symbol whose
 * privacy the header does not state never joins the positive set).
 */
function isLanguagePrivate(language, name, headerLine) {
    const header = String(headerLine || '');
    switch (language) {
        case 'python':
            return /^_[^_]/.test(name);
        case 'go':
            return /^[a-z_]/.test(name);
        case 'rust':
            return /\bfn\b/.test(header) && !/\bpub\b/.test(header.split(/\bfn\b/)[0]);
        case 'java':
            return /\bprivate\b/.test(header);
        default:
            return false;
    }
}

// ── Precommit-check tasks ───────────────────────────────────────────────────
//
// A check task applies one seeded mutation to the pristine repo, asks the
// public `check` for its verdict, and lets the toolchain decide what broke.
// READY_FOR_TOOLCHAIN is a claim about DEPENDENTS, so the ground outcome is
// "new diagnostics outside the changed lines"; diagnostics inside the changed
// lines are the toolchain's own job and are reported, never gated.

const CHECK_TASK_KINDS = Object.freeze([
    'additive',
    'inert-body-edit',
    'return-contract-edit',
    'generator-transition',
    'required-param',
    'delete-referenced',
    'delete-unreferenced',
]);

const CHECK_VERDICTS = Object.freeze({
    ready: 'READY_FOR_TOOLCHAIN',
    review: 'REVIEW_REQUIRED',
    blocked: 'BLOCKED',
});

const APPLICABILITY = Object.freeze({
    applicable: 'applicable',
    notApplicable: 'not-applicable',
    unsupported: 'unsupported',
});

/**
 * Standing of each mutation kind in a language: three states, never two.
 *   applicable      the language can express the change and the board can
 *                   build it: a judged task is required;
 *   not-applicable  the language cannot express the change at all (a
 *                   declared return type is the whole contract);
 *   unsupported     the language CAN express it and the board has no
 *                   mutation for it. That is a coverage gap of the
 *                   instrument and is reported as one.
 * The language side is read from traits rather than a language name: a
 * return-contract edit needs a return contract taken from the body
 * (`inferredReturnForms`), a generator transition a body statement that
 * selects the callable's kind (`callableKindFromBody`). The board builds
 * the `unannotated` form and the `generator` kind. `support` is the
 * mutation module's own table of what it can build for the language.
 */
function checkKindApplicability(traits, support) {
    const inferredForms = (traits && traits.inferredReturnForms) || [];
    const bodyKinds = (traits && traits.callableKindFromBody) || [];
    const built = kind => !support || support[kind] !== false;
    const standing = (kind, expressible, reason) => {
        if (!expressible) return { status: APPLICABILITY.notApplicable };
        if (reason) return { status: APPLICABILITY.unsupported, reason };
        if (!built(kind)) {
            return { status: APPLICABILITY.unsupported, reason: 'no mutation for this language' };
        }
        return { status: APPLICABILITY.applicable };
    };
    const otherForms = inferredForms.filter(form => form !== 'unannotated');
    const otherKinds = bodyKinds.filter(kind => kind !== 'generator');
    return {
        'additive': standing('additive', true),
        'inert-body-edit': standing('inert-body-edit', true),
        'return-contract-edit': standing('return-contract-edit', inferredForms.length > 0,
            inferredForms.includes('unannotated') ? null
                : `inferred return form without a mutation: ${otherForms.join(', ')}`),
        'generator-transition': standing('generator-transition', bodyKinds.length > 0,
            bodyKinds.includes('generator') ? null
                : `body-selected kind without a mutation: ${otherKinds.join(', ')}`),
        'required-param': standing('required-param', true),
        'delete-referenced': standing('delete-referenced', true),
        'delete-unreferenced': standing('delete-unreferenced', true),
    };
}

function applicabilityStatus(entry) {
    return entry && typeof entry === 'object' ? entry.status : null;
}

function emptyCheckBucket() {
    return {
        tasks: 0, ready: 0, review: 0, blocked: 0,
        groundBroken: 0, groundClean: 0,
        falseReady: 0, brokenFlagged: 0,
        readyOnClean: 0, reviewOnClean: 0, blockedOnClean: 0,
        insideOnlyDiagnostics: 0,
    };
}

function finishCheckBucket(bucket) {
    return {
        ...bucket,
        readyOnCleanRate: bucket.groundClean === 0 ? null
            : round(bucket.readyOnClean / bucket.groundClean),
        blockedOnCleanRate: bucket.groundClean === 0 ? null
            : round(bucket.blockedOnClean / bucket.groundClean),
    };
}

/**
 * Aggregate check tasks. Each task: { kind, verdict, outsideNew, insideNew }.
 *   falseReady      READY while a dependent broke — the dangerous direction;
 *   blockedOnClean  BLOCKED while nothing outside the change broke — the
 *                   failure that makes a gate unusable;
 *   brokenFlagged   a dependent broke and the verdict was not READY.
 */
function aggregateCheckTasks(tasks) {
    const total = emptyCheckBucket();
    const byKind = {};
    for (const task of tasks || []) {
        if (!byKind[task.kind]) byKind[task.kind] = emptyCheckBucket();
        const broken = (task.outsideNew || 0) > 0;
        for (const bucket of [total, byKind[task.kind]]) {
            bucket.tasks++;
            const ready = task.verdict === CHECK_VERDICTS.ready;
            const blocked = task.verdict === CHECK_VERDICTS.blocked;
            const review = task.verdict === CHECK_VERDICTS.review;
            if (ready) bucket.ready++;
            if (review) bucket.review++;
            if (blocked) bucket.blocked++;
            if (broken) {
                bucket.groundBroken++;
                if (ready) bucket.falseReady++;
                else bucket.brokenFlagged++;
            } else {
                bucket.groundClean++;
                if (ready) bucket.readyOnClean++;
                if (review) bucket.reviewOnClean++;
                if (blocked) bucket.blockedOnClean++;
                if ((task.insideNew || 0) > 0) bucket.insideOnlyDiagnostics++;
            }
        }
    }
    const kinds = {};
    for (const kind of Object.keys(byKind).sort(codeUnitCompare)) {
        kinds[kind] = finishCheckBucket(byKind[kind]);
    }
    return { ...finishCheckBucket(total), byKind: kinds };
}

/**
 * Coverage of the check board against the applicability matrix. Every
 * applicable (repo, kind) pair needs at least one judged task; a kind the
 * language cannot express is not applicable for that repo; every kind must
 * be judged somewhere on the board, or the board cannot speak for it.
 * Unsupported pairs are not failures here; `unsupportedCheckPairs` lists
 * them so a gap in the instrument is never read as "does not apply".
 */
function evaluateCheckCoverage(reports) {
    const failures = [];
    const coveredSomewhere = new Set();
    let anyCheck = false;
    for (const report of reports) {
        const check = report.check;
        if (!check) {
            failures.push(`${report.repo}: no check tasks in the report`);
            continue;
        }
        anyCheck = true;
        const byKind = (check.aggregate && check.aggregate.byKind) || {};
        for (const kind of CHECK_TASK_KINDS) {
            const judged = byKind[kind] ? byKind[kind].tasks : 0;
            if (judged > 0) coveredSomewhere.add(kind);
            const status = applicabilityStatus(check.applicability && check.applicability[kind]);
            if (status === APPLICABILITY.applicable && judged === 0) {
                failures.push(`${report.repo}: no judged ${kind} check task ` +
                    `(applicable to ${report.language})`);
            }
        }
    }
    if (anyCheck) {
        for (const kind of CHECK_TASK_KINDS) {
            if (!coveredSomewhere.has(kind)) {
                failures.push(`board: check kind ${kind} is judged on no repo`);
            }
        }
    }
    return failures;
}

/** (repo, kind) pairs a language can express and the board cannot build. */
function unsupportedCheckPairs(reports) {
    const pairs = [];
    for (const report of reports) {
        const applicability = (report.check && report.check.applicability) || {};
        for (const kind of CHECK_TASK_KINDS) {
            const entry = applicability[kind];
            if (applicabilityStatus(entry) !== APPLICABILITY.unsupported) continue;
            pairs.push({ repo: report.repo, language: report.language, kind, reason: entry.reason });
        }
    }
    return pairs;
}

// ── Gate policy (pinned tuned set only — unpinned holdouts never gate) ──────

/**
 * Explicit release thresholds for the outcome instrument, applied to the
 * PINNED tuned regression set (same commit + same seed → same tasks, so the
 * board is deterministic up to toolchain version). The contract arm is the
 * surface UCN tells agents to follow, so it is the arm under gate:
 *   - infra soundness: zero judge errors, zero proposal (plan/show) failures;
 *   - falseSafe = 0: a 'safe' delete verdict that breaks the build is the
 *     dangerous direction and never acceptable on tuned repos;
 *   - rename no-regression: contract broken-build rate must not exceed the
 *     grep baseline on the same tasks (text search is the floor).
 */
const OUTCOME_GATE_THRESHOLDS = Object.freeze({
    maxJudgeErrors: 0,
    maxProposalErrors: 0,
    maxContractDeleteFalseSafe: 0,
    contractRenameNoWorseThanGrep: true,
    // Deletion guidance. Reports are not tracked, so every baseline is a
    // constant here. A floor of null is reported and not enforced; a floor
    // joins enforcement only after a green run on the enforcing environment.
    //   minPositiveDeleteTasks       positive-set size per repo (coverage);
    //   contractPositiveVerdictFloor per-repo share of the positive set the
    //                                contract arm must answer safe.
    minPositiveDeleteTasks: 2,
    // Baseline 2026-11-10 (seed 42, every positive row in code the judge
    // checks): websocket 2/2, flask 2/3 (the reviewed row is cli.py
    // `_path_is_ancestor`, private and unreferenced, not claimed by the
    // default audit), serde_json 2/2.
    contractPositiveVerdictFloor: Object.freeze({
        websocket: 1,
        flask: 0.6667,
        serde_json: 1,
    }),
    // Seeded contract-bound members (the only implementer of an interface,
    // abstract or trait member) are the negative control of deletion
    // guidance: every gate repo must judge at least this many, whatever is
    // pinned below.
    minContractBoundTasks: 1,
    // Contract-bound false-safes pinned by repo and exact seeded target.
    // Empty: the one row of the first baseline (websocket, the only
    // implementer of an interface claimed by the default audit) was closed
    // by the required-slot shield. Any contract-bound false-safe fails.
    knownContractBoundFalseSafe: Object.freeze({}),
    // Precommit check. falseReady is the dangerous direction; the coverage
    // matrix keeps an empty board from passing.
    maxCheckFalseReady: 0,
    // False-ready rows pinned by repository, mutation kind and target, so
    // any other false-ready row fails the gate while a pinned one stays
    // visible in every report. A pin that no longer matches a false-ready
    // row is itself a failure: it is deleted with the fix, never left to
    // cover a later regression. Empty: the two rows of the first baseline
    // (a required parameter on a function only used as a value; a body
    // `yield` that turns a callable into a generator) were closed when the
    // check began to answer by change kind.
    knownCheckFalseReady: Object.freeze({}),
    requireCheckCoverage: true,
    // BLOCKED means a break was observed. A BLOCKED verdict on a change the
    // toolchain accepts outside the changed lines is a wrong observation.
    maxCheckBlockedOnClean: 0,
    // Kinds that are inert by construction: a new file under new names, a
    // statement that binds nothing. Every one the toolchain accepts must be
    // READY: a check that asks for review of an inert change is one nobody
    // can act on.
    checkReadyKinds: Object.freeze(['additive', 'inert-body-edit']),
    // Overall READY floor on clean changes, per repository (optional).
    checkReadyOnCleanFloor: Object.freeze({}),
});

function evaluateOutcomeGate(reports, thresholds = OUTCOME_GATE_THRESHOLDS) {
    const failures = [];
    for (const report of reports) {
        const repo = report.repo;
        if ((report.judgeErrors || 0) > thresholds.maxJudgeErrors) {
            failures.push(`${repo}: ${report.judgeErrors} judge error(s) ` +
                `(max ${thresholds.maxJudgeErrors})`);
        }
        const proposalErrors = (report.renameProposalErrors || 0) +
            (report.deleteProposalErrors || 0) + (report.checkProposalErrors || 0);
        if (proposalErrors > thresholds.maxProposalErrors) {
            failures.push(`${repo}: ${proposalErrors} proposal failure(s) ` +
                `(max ${thresholds.maxProposalErrors})`);
        }
        const deleteArm = report.delete && report.delete.aggregate.perArm['ucn-contract'];
        if (deleteArm) {
            // False-safe rows are matched one by one when the report carries
            // them; a report with only the aggregate is held to the bare count.
            const pinnedSafe = new Set((thresholds.knownContractBoundFalseSafe &&
                thresholds.knownContractBoundFalseSafe[repo]) || []);
            const safeRows = Array.isArray(report.delete.tasks)
                ? report.delete.tasks.filter(task => task.groundBroken &&
                    task.arms && task.arms['ucn-contract'] &&
                    armDeleteVerdict(task.arms['ucn-contract']) === 'safe')
                : null;
            const isPinnedSafe = task =>
                task.seededKind === 'contract-bound' && pinnedSafe.has(task.id);
            const unexpectedSafe = safeRows ? safeRows.filter(task => !isPinnedSafe(task)) : null;
            const gatedFalseSafe = unexpectedSafe ? unexpectedSafe.length : deleteArm.falseSafe;
            if (gatedFalseSafe > thresholds.maxContractDeleteFalseSafe) {
                failures.push(`${repo}: contract delete falseSafe ${gatedFalseSafe} ` +
                    `(max ${thresholds.maxContractDeleteFalseSafe})` +
                    (unexpectedSafe ? `: ${unexpectedSafe.map(task => task.id).join(', ')}` : ''));
            }
            for (const id of pinnedSafe) {
                if (!safeRows || !safeRows.some(task => isPinnedSafe(task) && task.id === id)) {
                    failures.push(`${repo}: pinned contract-bound false-safe ${id} ` +
                        'is no longer a false-safe row; remove the pin');
                }
            }
            if (thresholds.minContractBoundTasks != null) {
                const judged = deleteArm.contractBound ? deleteArm.contractBound.tasks : 0;
                if (judged < thresholds.minContractBoundTasks) {
                    failures.push(`${repo}: ${judged} seeded contract-bound delete task(s) ` +
                        `(min ${thresholds.minContractBoundTasks})`);
                }
            }
            if (thresholds.minPositiveDeleteTasks != null) {
                const positiveTasks = deleteArm.positive ? deleteArm.positive.tasks : 0;
                if (positiveTasks < thresholds.minPositiveDeleteTasks) {
                    failures.push(`${repo}: positive delete set has ${positiveTasks} task(s) ` +
                        `(min ${thresholds.minPositiveDeleteTasks})`);
                }
            }
            const floor = thresholds.contractPositiveVerdictFloor &&
                thresholds.contractPositiveVerdictFloor[repo];
            if (floor != null) {
                const rate = deleteArm.positive ? deleteArm.positive.rate : null;
                if (rate == null || rate < floor) {
                    failures.push(`${repo}: contract positive-verdict rate ` +
                        `${rate == null ? 'n/a' : rate} below floor ${floor}`);
                }
            }
        }
        if (thresholds.contractRenameNoWorseThanGrep && report.rename) {
            const perArm = report.rename.aggregate.perArm;
            const grep = perArm.grep;
            const contract = perArm['ucn-contract'];
            if (grep && contract &&
                contract.brokenBuildRate > grep.brokenBuildRate) {
                failures.push(`${repo}: contract rename broken-build ` +
                    `${contract.brokenBuildRate} exceeds grep baseline ` +
                    `${grep.brokenBuildRate}`);
            }
        }
        const check = report.check && report.check.aggregate;
        if (check) {
            if (thresholds.maxCheckFalseReady != null) {
                // Rows are matched by kind and id when the report carries
                // them; a report with only the aggregate is held to the bare
                // count.
                const pins = (thresholds.knownCheckFalseReady &&
                    thresholds.knownCheckFalseReady[repo]) || [];
                const isPinned = task => pins.some(pin =>
                    pin.kind === task.kind && pin.id === task.id);
                const rows = Array.isArray(report.check.tasks)
                    ? report.check.tasks.filter(task =>
                        task.verdict === CHECK_VERDICTS.ready && (task.outsideNew || 0) > 0)
                    : null;
                const unexpected = rows ? rows.filter(task => !isPinned(task)) : null;
                const count = unexpected ? unexpected.length : check.falseReady;
                if (count > thresholds.maxCheckFalseReady) {
                    failures.push(`${repo}: check falseReady ${count} ` +
                        `(max ${thresholds.maxCheckFalseReady})` +
                        (unexpected
                            ? `: ${unexpected.map(task => `${task.kind} ${task.id}`).join(', ')}`
                            : ''));
                }
                for (const pin of pins) {
                    if (!rows || !rows.some(task => task.kind === pin.kind && task.id === pin.id)) {
                        failures.push(`${repo}: pinned false-ready ${pin.kind} ${pin.id} ` +
                            'is no longer a false-ready row; remove the pin');
                    }
                }
            }
            if (thresholds.maxCheckBlockedOnClean != null &&
                (check.blockedOnClean || 0) > thresholds.maxCheckBlockedOnClean) {
                const rows = Array.isArray(report.check.tasks)
                    ? report.check.tasks.filter(task =>
                        task.verdict === CHECK_VERDICTS.blocked && !((task.outsideNew || 0) > 0))
                    : [];
                failures.push(`${repo}: check BLOCKED on ${check.blockedOnClean} clean change(s) ` +
                    `(max ${thresholds.maxCheckBlockedOnClean})` +
                    (rows.length ? `: ${rows.map(task => `${task.kind} ${task.id}`).join(', ')}` : ''));
            }
            for (const kind of thresholds.checkReadyKinds || []) {
                const rows = Array.isArray(report.check.tasks)
                    ? report.check.tasks.filter(task => task.kind === kind && !((task.outsideNew || 0) > 0))
                    : [];
                const held = rows.filter(task => task.verdict !== CHECK_VERDICTS.ready);
                if (held.length > 0) {
                    failures.push(`${repo}: ${held.length} of ${rows.length} clean ${kind} change(s) not READY: ` +
                        held.map(task => `${task.id} ${task.verdict}`).join(', '));
                }
            }
            const readyFloor = thresholds.checkReadyOnCleanFloor &&
                thresholds.checkReadyOnCleanFloor[repo];
            if (readyFloor != null &&
                (check.readyOnCleanRate == null || check.readyOnCleanRate < readyFloor)) {
                failures.push(`${repo}: check READY rate on clean changes ` +
                    `${check.readyOnCleanRate == null ? 'n/a' : check.readyOnCleanRate} ` +
                    `below floor ${readyFloor}`);
            }
        }
    }
    if (thresholds.requireCheckCoverage) failures.push(...evaluateCheckCoverage(reports));
    return failures;
}

module.exports = {
    codeUnitCompare,
    identifierRegex,
    renameOnLine,
    renameFirstOnLine,
    applyRenameToContent,
    applyPlannedEditsToContent,
    applyDeleteToContent,
    stripNameFromImportLine,
    armSitesFromPlan,
    grepProposal,
    deleteVerdictFromShow,
    deleteVerdictFromUsages,
    grepDeleteVerdict,
    deadcodeClaimForTask,
    deleteVerdictTriState,
    deleteVerdictFromAssessment,
    armDeleteVerdict,
    isLanguagePrivate,
    OUTCOME_GATE_THRESHOLDS,
    evaluateOutcomeGate,
    CHECK_TASK_KINDS,
    CHECK_VERDICTS,
    APPLICABILITY,
    checkKindApplicability,
    aggregateCheckTasks,
    evaluateCheckCoverage,
    unsupportedCheckPairs,
    normalizeDiagnosticFile,
    normalizeDiagnosticMessage,
    errorSamples,
    diffRenameErrors,
    parseGoDiagnostics,
    parseCargoDiagnostics,
    parsePyrightDiagnostics,
    parseJavacDiagnostics,
    parseTscDiagnostics,
    parseGoErrors,
    parseCargoErrors,
    parsePyrightErrors,
    parseJavacErrors,
    parseTscErrors,
    diffErrorKeys,
    classifyNewDiagnostics,
    aggregateRenameTasks,
    aggregateDeleteTasks,
    siteKey,
};
