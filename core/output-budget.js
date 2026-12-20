'use strict';

const {
    BROAD_COMMANDS: BROAD_CANONICAL,
    FLAG_APPLICABILITY,
    paramDefault,
    paramRange,
    resolveCommand,
} = require('./registry');
const { LINES_COMMANDS, budgetLineListing } = require('./output/lines');

// The output budget is the parameter table's `maxChars`: its ceiling, its
// default, and the smaller default of the broad sweep commands.
const DEFAULT_OUTPUT_CHARS = paramDefault('maxChars');
const BROAD_OUTPUT_CHARS = paramDefault('maxChars', [...BROAD_CANONICAL][0]);
const MAX_OUTPUT_CHARS = paramRange('maxChars').max;

const CONTRACT_LINE_RE = /^\s*(?:(?:Summary|ACCOUNT|CONTRACT|WARNING|FILTERED|CALLEE ACCOUNT|TREE ACCOUNT|VALUE ACCOUNT|TYPE ACCOUNT|Note):|TRUST: (?:BLOCKED|REVIEW_REQUIRED|READY_FOR_TOOLCHAIN)\b|\d+ test-file usage\(s\) hidden\b|Found \d+ (?:definitions|fuzzy matches)\b)/;
// Trust lines: the accounting and contract lines that qualify a caller
// answer. A truncated answer carries every one of them or none of its body.
// The pre-commit check's verdict line is one of them (`repo` prints a
// TRUST level of its own, which is orientation, not a verdict).
const TRUST_LINE_RE = /^(?:(?:ACCOUNT|CONTRACT|WARNING|FILTERED|CALLEE ACCOUNT|TREE ACCOUNT|VALUE ACCOUNT|TYPE ACCOUNT):|TRUST: (?:BLOCKED|REVIEW_REQUIRED|READY_FOR_TOOLCHAIN)\b)/;
// A count, plan summary or deletion verdict is the answer the warnings qualify. Preserve
// it with those warnings; when both cannot fit, the notice says which of
// them the lines under it are.
const RESULT_LINE_RE = /^(?:Dead code: \d+ unused symbol\(s\)|No dead code found\.|(?:RENAME|ADD PARAMETER|REMOVE PARAMETER): (?:blocked|\d+ (?:proposed|unflagged) edits?)\b|VERDICT: (?:no-static-dependents|has-static-dependents|review)\b)/;
const MAX_PRESERVED_CONTRACT_LINES = 24;
const MAX_PRESERVED_CONTRACT_CHARS = 8000;

/**
 * Contract metadata candidates of a text, in source order: trust lines
 * (priority 0), the hidden-test-scope sentence (1), and other disclosures
 * (2: Summary, Note, definition counts).
 */
function contractCandidates(fullText) {
    const candidates = [];
    for (const [sourceIndex, rawLine] of fullText.split('\n').entries()) {
        // Execution notes may concatenate several independent disclosures on
        // one physical line. Preserve the actionable test-scope contract as
        // its own sentence so a later parse-failure note cannot make the
        // whole metadata item too large for a small transport budget.
        const firstSentenceEnd = /^\s*(?:# )?\d+ test-file usage\(s\) hidden\b/.test(rawLine)
            ? rawLine.indexOf('. ')
            : -1;
        const contractLine = firstSentenceEnd >= 0
            ? rawLine.slice(0, firstSentenceEnd + 1)
            : rawLine;
        // Shell-shaped MCP/interactive results prefix disclosures with '# '.
        // Match their contents but retain the prefix in the preserved text.
        const evidenceLine = contractLine.replace(/^\s*# /, '').trim();
        if (!CONTRACT_LINE_RE.test(evidenceLine) && !RESULT_LINE_RE.test(evidenceLine)) continue;
        const line = contractLine.trim();
        if (!line) continue;
        const priority = TRUST_LINE_RE.test(evidenceLine) || RESULT_LINE_RE.test(evidenceLine)
            ? 0
            : /^\d+ test-file usage\(s\) hidden\b/.test(evidenceLine) ? 1 : 2;
        candidates.push({ line, priority, sourceIndex, ...(RESULT_LINE_RE.test(evidenceLine) && { result: true }) });
    }
    return candidates;
}

function preservedContractMetadata(fullText, visibleText, options = {}) {
    const visible = new Set(visibleText.split('\n').map(line => line.trim()));
    const selected = [];
    let selectedChars = 0;
    let omitted = 0;
    const maxLines = options.maxLines ?? MAX_PRESERVED_CONTRACT_LINES;
    const maxChars = options.maxChars ?? MAX_PRESERVED_CONTRACT_CHARS;
    const candidates = contractCandidates(fullText).filter(candidate => !visible.has(candidate.line));
    for (const { line } of candidates.sort((a, b) =>
        a.priority - b.priority || a.sourceIndex - b.sourceIndex)) {
        if (selected.length >= maxLines ||
            selectedChars + line.length + 1 > maxChars) {
            omitted++;
            continue;
        }
        selected.push(line);
        selectedChars += line.length + 1;
    }

    return { lines: selected, omitted, complete: omitted === 0 };
}

function narrowingHint(command, surface, params = {}) {
    const cli = {
        repo: 'Use --sections, --in, or --exclude to narrow the view.',
        entrypoints: 'Use --framework or --exclude to narrow the result.',
        endpoints: 'Use --prefix, --method, --server-only, or --client-only.',
        impact: 'Use --file or --limit=N to narrow the result.',
        tests: 'Use --file or --exclude to narrow the result.',
        deadcode: 'Use --file, --in, or --exclude to narrow the result.',
        usages: 'Use --file or --in to narrow the result.',
        deps: 'Use --depth=1 or --direction=imports|importers.',
        api: 'Use --limit=N to narrow the result.',
        find: 'Use --compact, --limit=N, --type, --file, --in, or --exclude to narrow the result.',
    };
    const mcp = {
        repo: 'Use sections=, in=, or exclude= to narrow the view.',
        entrypoints: 'Use framework= or exclude= to narrow the result.',
        endpoints: 'Use prefix=, method=, server_only=true, or client_only=true.',
        impact: 'Use file= or limit=<n> to narrow the result.',
        tests: 'Use file= or exclude= to narrow the result.',
        deadcode: 'Use file=, in=, or exclude= to narrow the result.',
        usages: 'Use file= or in= to narrow the result.',
        deps: 'Use depth=1 or direction=imports|importers.',
        api: 'Use limit=<n> to narrow the result.',
        find: 'Use compact=true, limit=<n>, type=, file=, in=, or exclude= to narrow the result.',
    };
    const canonical = String(command).replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    if (canonical === 'deps' && params.cycles) {
        return surface === 'mcp'
            ? 'Use max_chars=<n> to raise the output budget for cycle results.'
            : 'Use --max-chars=N to raise the output budget for cycle results.';
    }
    if (surface === 'mcp' && (mcp[command] || mcp[canonical])) {
        return mcp[command] || mcp[canonical];
    }
    if (surface !== 'mcp' && (cli[canonical] || cli[command])) {
        return cli[canonical] || cli[command];
    }
    const applicable = new Set(FLAG_APPLICABILITY[canonical] || []);
    const candidates = ['file', 'in', 'exclude'].filter(flag => applicable.has(flag));
    if (candidates.length > 0) {
        return surface === 'mcp'
            ? `Use ${candidates.map(flag => `${flag}=`).join(', ')} to narrow scope.`
            : `Use ${candidates.map(flag => `--${flag}`).join(', ')} to narrow scope.`;
    }
    return surface === 'mcp'
        ? 'Use max_chars=<n> to raise the explicit output budget.'
        : 'Use --max-chars=N to raise the explicit output budget.';
}

function compactNarrowingHint(command, surface, params = {}) {
    const full = narrowingHint(command, surface, params);
    if (surface !== 'mcp') {
        const flags = full.match(/--[a-z-]+(?:=N)?/g) || [];
        return [...new Set(flags)].join('/');
    }
    const flags = full.match(/\b(?:sections|in|exclude|framework|prefix|method|server_only|client_only|file|limit|depth|direction|max_chars|compact|type)(?:=<n>|=true|=imports\|importers|=1|=)?/g) || [];
    return [...new Set(flags)].join('/');
}

// fix #367g: tier-section headers of the relationship answers
// (`CALLERS — CONFIRMED (12, ...)`, `CALLERS — RUNTIME DISPATCH (332 sites`,
// `UNVERIFIED CALL SITES (627) —`, `CALLEES (3):`, `BY FILE:`).
const SECTION_HEADER_RE = /^(?:[A-Z][A-Z-]*(?: [A-Z][A-Z-]*)*(?: — [A-Z][A-Z -]*)? \(\d[^)]*\)|[A-Z][A-Z ]+:$)/;
// `check` groups its items by verdict (`BLOCKED (2) — ...`): a long list of
// breaks must not push what is ready, or what to review, out of the answer.
const SECTION_AWARE_COMMANDS = new Set(['show', 'impact', 'check']);

// The list of action items under a `check` answer.
const ITEM_SECTION_HEADER_RE = /^Action items:$/;
// Lines every item section keeps before any section takes more.
const ITEM_SECTION_HEAD = 2;

/**
 * The item each line of an item section belongs to: an item is a line at
 * the section's shallowest indent, the lines after it until the next item
 * are under it (`owner[at] === at` marks an item; -1 a line before any).
 */
function itemOwners(section, indentOf) {
    const shallowest = Math.min(...section.body.map(indentOf));
    const owner = [];
    let last = -1;
    section.body.forEach((line, at) => {
        if (indentOf(line) === shallowest) last = at;
        owner.push(last);
    });
    return owner;
}

/**
 * The line that ends a cut item section: how many items (symbols, or the
 * action items of `Action items:`) and how many lines under items are left
 * out, each counted apart.
 */
function itemMoreLine(section, items, details) {
    const noun = ITEM_SECTION_HEADER_RE.test(section.header) ? 'action item' : 'symbol';
    const more = (count, word) => `+${count} more ${word}${count === 1 ? '' : 's'}`;
    const parts = [];
    if (items > 0) parts.push(more(items, noun));
    if (details > 0) parts.push(`${more(details, 'line')} under ${items > 0 ? `${noun}s` : `the ${noun}s shown`}`);
    return `  ... ${parts.join(', ')}`;
}

/** The longest line `itemMoreLine` can write for a section: its reserve. */
function itemMoreLineBound(section, indentOf) {
    const owner = itemOwners(section, indentOf);
    const items = owner.filter((item, at) => item === at).length;
    const details = section.body.length - items;
    return [itemMoreLine(section, items, details), itemMoreLine(section, 0, details), itemMoreLine(section, items, 0)]
        .reduce((longest, line) => (line.length > longest.length ? line : longest));
}

/**
 * Cut sections of items (`check`): what a reader acts on is which items
 * there are, so the item lines come before the lines under them. Every
 * section first keeps a short head; then the sections take their remaining
 * item lines in the order they are printed (the worst verdict first); then
 * the lines under the items shown, in the same order. A cut section ends
 * with a line that counts the items and the lines under items it leaves
 * out (`itemMoreLine`).
 */
function itemSectionsCut(blocks, sections, budget, used, lineCost, indentOf) {
    const states = new Map();
    for (const section of sections) {
        states.set(section, { owner: itemOwners(section, indentOf), taken: new Set(), full: false });
    }
    const take = (section, at) => {
        const state = states.get(section);
        if (state.full || state.taken.has(at)) return !state.full;
        // A line under an item is shown only with its item.
        if (state.owner[at] !== at && !state.taken.has(state.owner[at])) return true;
        const cost = lineCost(section.body[at]) + 1;
        if (used + cost > budget) { state.full = true; return false; }
        used += cost;
        state.taken.add(at);
        return true;
    };
    for (const section of sections) {
        for (let at = 0; at < Math.min(ITEM_SECTION_HEAD, section.body.length); at++) take(section, at);
    }
    for (const section of sections) {
        const { owner } = states.get(section);
        for (let at = 0; at < section.body.length; at++) if (owner[at] === at && !take(section, at)) break;
    }
    for (const section of sections) {
        const { owner } = states.get(section);
        for (let at = 0; at < section.body.length; at++) if (owner[at] !== at && !take(section, at)) break;
    }
    const out = [];
    for (const block of blocks) {
        if (block.kind === 'fixed') { out.push(block.line); continue; }
        out.push(block.header);
        const { taken, owner } = states.get(block);
        let items = 0;
        let details = 0;
        for (let at = 0; at < block.body.length; at++) {
            if (taken.has(at)) out.push(block.body[at]);
            else if (owner[at] === at) items++;
            else details++;
        }
        if (items + details > 0) out.push(itemMoreLine(block, items, details));
    }
    return out.join('\n');
}

/**
 * Cut a relationship answer to `budget` chars keeping a representative head
 * of EVERY tier section instead of the first sections only: a long CONFIRMED
 * list must not push the UNVERIFIED band (or the excluded summary) out of
 * the answer. Section bodies are the indented lines under a header; lines
 * are handed out round-robin across sections, each cut section ends with a
 * `+N more` line, and the non-indented lines around sections (context,
 * ACCOUNT/CONTRACT/WARNING) stay in place. Returns null when the text has
 * no sections or its fixed parts alone do not fit (caller falls back to a
 * head cut).
 */
function sectionAwareCut(text, budget, lineCost = line => line.length, options = {}) {
    const lines = text.split('\n');
    const blocks = []; // { kind: 'fixed', line } | { kind: 'section', header, body }
    let current = null;
    let sawSection = false;
    // `items`: a section is a list of items, each a line with the lines
    // under it (the verdict sections of `check` and its action items).
    const items = options.items === true;
    for (const line of lines) {
        if (SECTION_HEADER_RE.test(line) || (items && ITEM_SECTION_HEADER_RE.test(line))) {
            current = { kind: 'section', header: line, body: [] };
            blocks.push(current);
            sawSection = true;
            continue;
        }
        if (current && /^\s/.test(line) && line.trim()) {
            current.body.push(line);
            continue;
        }
        current = null;
        blocks.push({ kind: 'fixed', line });
    }
    const sections = blocks.filter(block => block.kind === 'section');
    if (!sawSection || sections.every(section => section.body.length === 0)) return null;
    const moreLine = count => `  ... +${count} more line${count === 1 ? '' : 's'}`;
    const gapLine = '  ...';
    let used = 0;
    for (const block of blocks) {
        used += lineCost(block.kind === 'fixed' ? block.line : block.header) + 1;
    }
    const indentOf = line => line.length - line.trimStart().length;
    // Reserve the worst-case `+N more` line and one gap marker per section.
    for (const section of sections) {
        const more = items ? itemMoreLineBound(section, indentOf) : moreLine(section.body.length);
        used += more.length + gapLine.length + 2;
    }
    if (used > budget) return null;
    if (items) return itemSectionsCut(blocks, sections, budget, used, lineCost, indentOf);
    // Selection order per section: the first numbered site entry and the
    // sub-headers above it come first, so a long preamble list (competing
    // definitions) cannot crowd every site out; then lines in source order.
    const orders = new Map();
    for (const section of sections) {
        // Impact lists sites without numbers. Its two optional summaries
        // can exceed the remaining budget before even one location fits.
        const first = section.header.startsWith('UNVERIFIED CALL SITES (')
            ? section.body.findIndex(line => !line.startsWith('  by reason,') && !line.startsWith('  by receiver spelling '))
            : section.body.findIndex(line => /^\s+\[\d+\]/.test(line));
        const order = [];
        if (first > 0) {
            const chain = [];
            let indent = indentOf(section.body[first]);
            for (let i = first - 1; i >= 0 && indent > 0; i--) {
                const lineIndent = indentOf(section.body[i]);
                if (lineIndent < indent) { chain.unshift(i); indent = lineIndent; }
            }
            order.push(...chain, first);
        }
        const seen = new Set(order);
        for (let i = 0; i < section.body.length; i++) if (!seen.has(i)) order.push(i);
        orders.set(section, { order, next: 0, taken: new Set() });
    }
    let progress = true;
    while (progress) {
        progress = false;
        for (const section of sections) {
            const state = orders.get(section);
            if (state.next >= state.order.length) continue;
            const index = state.order[state.next];
            const cost = lineCost(section.body[index]) + 1;
            if (used + cost > budget) { state.next = state.order.length; continue; }
            used += cost;
            state.taken.add(index);
            state.next++;
            progress = true;
        }
    }
    const out = [];
    for (const block of blocks) {
        if (block.kind === 'fixed') { out.push(block.line); continue; }
        out.push(block.header);
        const { taken } = orders.get(block);
        let last = -1;
        for (let i = 0; i < block.body.length; i++) {
            if (!taken.has(i)) continue;
            if (i > last + 1 && last >= 0) out.push(gapLine);
            out.push(block.body[i]);
            last = i;
        }
        const omitted = block.body.length - taken.size;
        if (omitted > 0) out.push(moreLine(omitted));
    }
    return out.join('\n');
}

/**
 * Apply the same bounded-output contract to CLI and MCP text. JSON is not
 * passed here: structured consumers receive the complete stable envelope.
 */
function applyOutputBudget(text, {
    command,
    maxChars,
    all = false,
    surface = 'cli',
    params = {},
    trailingChars = 0,
    peerText,
} = {}) {
    const defaultLimit = paramDefault('maxChars',
        resolveCommand(command, 'mcp') || resolveCommand(command, 'cli') || command);
    const requested = maxChars || (all ? MAX_OUTPUT_CHARS : defaultLimit);
    const hardLimit = Math.min(requested, MAX_OUTPUT_CHARS);
    // Raw source and its notes are one indivisible answer (#552). Never
    // interpret code as metadata, clip a line, or replace a blank source
    // line with "(no output)". The CLI checks its separate streams itself.
    if (command === 'source' && params.raw) {
        const fullChars = text?.length || 0;
        const limit = Math.max(0, hardLimit - trailingChars);
        const truncated = fullChars > limit;
        let body = text || '';
        if (truncated) {
            const needed = fullChars + trailingChars;
            const flag = surface === 'mcp' ? 'max_chars' : '--max-chars';
            const advice = needed > MAX_OUTPUT_CHARS ? 'Request a smaller range.' : `Use ${flag}=${needed}.`;
            body = [
                `# Raw source withheld: ${needed} chars including notes. ${advice}`,
                `# Withheld. ${advice}`,
                '# Withheld',
            ].find(notice => notice.length <= limit) || '';
        }
        return {
            text: body,
            truncated,
            fullChars,
            requestedLimit: hardLimit,
            contractMetadata: [],
            contractMetadataComplete: !truncated,
        };
    }
    // Native CLI/MCP guidance has different lengths. Both presentations
    // select the same semantic lines using the larger cost at each source
    // line, including room for the CLI's terminal newline. Rendered text
    // keeps its own native guidance and actual full-character count.
    const paired = typeof peerText === 'string';
    const costs = new Map();
    if (paired) {
        const own = String(text || '').split('\n'), peer = peerText.split('\n');
        for (let i = 0; i < own.length; i++) {
            const cost = Math.max(own[i].length, (peer[i] || '').length);
            costs.set(own[i], Math.max(costs.get(own[i]) || 0, cost));
            costs.set(own[i].trim(), Math.max(costs.get(own[i].trim()) || 0,
                Math.max(own[i].trim().length, (peer[i] || '').trim().length)));
        }
    }
    const lineCost = line => costs.get(line) ?? line.length;
    const textCost = value => value.split('\n').reduce((sum, line) => sum + lineCost(line) + 1, -1);
    const terminalChars = paired ? Math.max(1, trailingChars) : trailingChars;
    const limit = Math.max(0, hardLimit - terminalChars);
    if (!text) {
        return {
            text: '(no output)'.slice(0, limit),
            truncated: '(no output)'.length > limit,
            fullChars: 0,
            requestedLimit: hardLimit,
            contractMetadata: [],
            contractMetadataComplete: true,
        };
    }

    if (textCost(text) <= limit) {
        return {
            text,
            truncated: false,
            fullChars: text.length,
            requestedLimit: hardLimit,
            contractMetadata: [],
            contractMetadataComplete: true,
        };
    }

    const canonical = resolveCommand(command, surface === 'mcp' ? 'mcp' : 'cli') ||
        command;
    // A line listing is cut between records: the rows that fit, the
    // accounting, and one line counting the rows left out.
    if (params.lines && LINES_COMMANDS.has(canonical)) {
        const listing = budgetLineListing(text, limit, surface, { allowNoRows: true });
        if (listing) {
            return {
                text: listing.text,
                truncated: true,
                fullChars: text.length,
                requestedLimit: hardLimit,
                contractMetadata: [],
                contractMetadataComplete: listing.contractMetadataComplete,
            };
        }
    }
    const supportsAll = FLAG_APPLICABILITY[canonical]?.includes('all') &&
        !(canonical === 'deps' && params.cycles);
    const noticesFor = (target, fullChars, budget = hardLimit) => {
        const allHint = supportsAll
            ? (target === 'mcp'
                ? 'Use all=true or max_chars=<n> (100K maximum).'
                : 'Use --all or --max-chars=N (100K maximum).')
            : (target === 'mcp'
                ? 'Use max_chars=<n> (100K maximum).'
                : 'Use --max-chars=N (100K maximum).');
        const raiseHint = target === 'mcp' ? 'max_chars=<n>' : '--max-chars=N';
        const compactScope = compactNarrowingHint(command, target, params);
        const compactGuidance = compactScope.includes(raiseHint)
            ? `Raise ${raiseHint}.`
            : `Narrow with ${compactScope || raiseHint}; raise ${raiseHint}.`;
        return {
            longNotice: `... OUTPUT TRUNCATED: ${fullChars} chars total; hard limit ${budget}. ` +
                `${narrowingHint(command, target, params)} ${allHint}`,
            compactNotice: `... OUTPUT TRUNCATED (${fullChars}→${budget}). ${compactGuidance}`,
            shortNotice: `... OUTPUT TRUNCATED (${fullChars}→${budget}). Raise ${raiseHint}.`,
            // At the tightest budgets, disclosures outrank the repeated
            // raise-budget guidance; retain the full size and limit.
            minimalNotice: `... OUTPUT TRUNCATED (${fullChars}→${budget}).`,
            raiseHint,
        };
    };
    const ownNotices = noticesFor(surface, text.length);
    if (paired) {
        const peerNotices = noticesFor(surface === 'mcp' ? 'cli' : 'mcp', peerText.length);
        for (const name of ['longNotice', 'compactNotice', 'shortNotice', 'minimalNotice']) {
            costs.set(ownNotices[name], Math.max(ownNotices[name].length, peerNotices[name].length));
        }
    }
    const { longNotice, compactNotice, shortNotice, minimalNotice, raiseHint } = ownNotices;
    const compactBudget = limit < 500;

    // Trust lines (ACCOUNT/CONTRACT/WARNING/...) qualify the answer: room for
    // every one of them is reserved before any body text. Optional
    // disclosures (hidden test scope, notes, summaries) fill what is left.
    const candidates = contractCandidates(text);
    const trust = candidates.filter(candidate => candidate.priority === 0);
    const optional = candidates.filter(candidate => candidate.priority > 0)
        .sort((a, b) => a.priority - b.priority || a.sourceIndex - b.sourceIndex);
    const trustChars = trust.reduce((sum, candidate) => sum + lineCost(candidate.line) + 1, 0);
    const result = (rendered, appended, complete) => ({
        text: rendered,
        truncated: true,
        fullChars: text.length,
        requestedLimit: hardLimit,
        contractMetadata: appended,
        contractMetadataComplete: complete,
    });

    // Head cut of the body to `budget` chars; returns the kept text and the
    // number of complete source lines it holds.
    const headCut = (budget) => {
        if (budget <= 0) return { body: '', keptLines: 0 };
        if (paired || canonical === 'plan') {
            const kept = [];
            let used = -1;
            for (const line of text.split('\n')) {
                if (used + lineCost(line) + 1 > budget) break;
                kept.push(line);
                used += lineCost(line) + 1;
            }
            return { body: kept.join('\n'), keptLines: kept.length };
        }
        const prefix = text.slice(0, budget);
        const lastNewline = prefix.lastIndexOf('\n');
        const body = lastNewline > budget * 0.8 ? prefix.slice(0, lastNewline) : prefix;
        const newlines = body.split('\n').length - 1;
        // The last line of the kept body is complete only when the cut fell
        // on a line boundary.
        const lastComplete = body.length === text.length || text[body.length] === '\n';
        return { body, keptLines: newlines + (body && lastComplete ? 1 : 0) };
    };

    // Render one layout: body, notice, then the metadata the body does not
    // show. Every trust line is reserved first; optional disclosures get up
    // to `optionalShare` chars (priority order) before the body; the body
    // takes the rest. Returns null when the notice and the trust lines alone
    // exceed the limit.
    const costOf = list => list.reduce((sum, candidate) => sum + lineCost(candidate.line) + 1, 0);
    const layout = (notice, heading, separator, optionalShare) => {
        const reserveFor = metadataChars => lineCost(notice) + (metadataChars > 0 ? heading.length + metadataChars : 0);
        if (reserveFor(trustChars) > limit) return null;
        const reservedOptional = [];
        let optionalChars = 0;
        const optionalRoom = Math.min(optionalShare, limit - reserveFor(trustChars) - (trustChars > 0 ? 0 : heading.length));
        for (const candidate of optional) {
            if (reservedOptional.length >= MAX_PRESERVED_CONTRACT_LINES) break;
            if (optionalChars + lineCost(candidate.line) + 1 > optionalRoom) continue;
            reservedOptional.push(candidate);
            optionalChars += lineCost(candidate.line) + 1;
        }
        const reserved = [...trust, ...reservedOptional];
        const pendingOf = cutState => reserved.filter(candidate => candidate.sourceIndex >= cutState.keptLines);
        let cut = headCut(limit - reserveFor(costOf(reserved)) - separator.length);
        // Reserved lines the kept body already shows need no room; spend it
        // on the body (one refinement pass; a wider cut only shows more).
        const firstPending = costOf(pendingOf(cut));
        if (firstPending < costOf(reserved)) {
            const wider = headCut(limit - reserveFor(firstPending) - separator.length);
            if (costOf(pendingOf(wider)) <= firstPending) cut = wider;
        }
        const metadata = pendingOf(cut);
        let rendered = cut.body ? `${cut.body}${separator}${notice}` : notice;
        let used = textCost(rendered) + (metadata.length > 0 ? heading.length + costOf(metadata) : 0);
        let omitted = 0;
        const taken = new Set(reserved);
        for (const candidate of optional) {
            if (taken.has(candidate) || candidate.sourceIndex < cut.keptLines) continue;
            const cost = lineCost(candidate.line) + 1 + (metadata.length === 0 ? heading.length : 0);
            if (metadata.length >= trust.length + MAX_PRESERVED_CONTRACT_LINES || used + cost > limit) {
                omitted++;
                continue;
            }
            metadata.push(candidate);
            used += cost;
        }
        const appended = [];
        if (metadata.length > 0) {
            // Trust lines and optional disclosures keep their source order.
            metadata.sort((x, y) => x.sourceIndex - y.sourceIndex);
            rendered += heading;
            for (const candidate of metadata) {
                rendered += '\n' + candidate.line;
                appended.push(candidate.line);
            }
        }
        return result(rendered, appended, omitted === 0);
    };

    // The notice and the trust lines alone do not fit: the answer is
    // withheld rather than shown without its contract, and the notice says
    // so with the budget that would carry them. A count or verdict line
    // (RESULT_LINE_RE) is the answer itself: when it is among the lines
    // kept, the notice says that it is shown and that the rest is not.
    const withheld = () => {
        const flag = surface === 'mcp' ? 'max_chars' : '--max-chars';
        const qualifiers = trust.filter(candidate => !candidate.result).length;
        const noticeFor = (shown, needed, target = surface, fullChars = text.length) => {
            const lines = qualifiers > 0 ? `${shown.qualifiers} of ${qualifiers} trust line(s) shown` : '';
            const state = shown.results > 0
                ? `result line${lines ? ` and ${lines}` : ' shown'}; rest withheld`
                : `answer withheld${lines ? `; ${lines}` : ''}`;
            return `... OUTPUT TRUNCATED (${fullChars}→${hardLimit}): ${state}. ` +
                `Raise ${target === 'mcp' ? 'max_chars' : '--max-chars'} to at least ${needed}.`;
        };
        // Smallest budget whose shortest layout carries every trust line.
        let needed = terminalChars + lineCost(minimalNotice) + trustChars;
        // Raising the limit can add a digit to the notice itself. Compute
        // the advertised budget using that budget's notice, for both peers.
        for (;;) {
            const noticeChars = Math.max(noticesFor(surface, text.length, needed).minimalNotice.length,
                paired ? noticesFor(surface === 'mcp' ? 'cli' : 'mcp', peerText.length, needed).minimalNotice.length : 0);
            const required = terminalChars + noticeChars + trustChars;
            if (required <= needed) break;
            needed = required;
        }
        const shown = { results: 0, qualifiers: 0 };
        const noticeCost = text => paired ? Math.max(text.length,
            text.replace(surface === 'mcp' ? 'max_chars' : '--max-chars', surface === 'mcp' ? '--max-chars' : 'max_chars').length) : text.length;
        // Native full sizes can have different digit widths. Pair the whole
        // notice before choosing trust lines, just as for ordinary notices.
        const fullNoticeCost = shown => Math.max(noticeFor(shown, needed).length,
            paired ? noticeFor(shown, needed, surface === 'mcp' ? 'cli' : 'mcp', peerText.length).length : 0);
        // Room for the longest notice these lines can end with.
        let used = Math.max(fullNoticeCost({ results: trust.length - qualifiers, qualifiers }),
            fullNoticeCost({ results: 0, qualifiers }));
        const kept = [];
        for (const candidate of trust) {
            if (used + lineCost(candidate.line) + 1 > limit) break;
            kept.push(candidate.line);
            used += lineCost(candidate.line) + 1;
            if (candidate.result) shown.results++; else shown.qualifiers++;
        }
        const notice = noticeFor(shown, needed);
        if (fullNoticeCost(shown) > limit) {
            // Shorter statements of the same fact; a budget number is never
            // cut mid-digit.
            const shorter = [
                `TRUNCATED: answer withheld; raise ${flag} to at least ${needed}.`,
                `Answer withheld; ${flag}>=${needed}`,
                `withheld; >=${needed}`,
            ].find(text => noticeCost(text) <= limit);
            return result(shorter || '', [], false);
        }
        return result([notice, ...kept].join('\n'), kept, false);
    };

    // At tiny limits with no trust line to carry, the notice itself is the
    // answer: the flag that raises the budget.
    const bare = () => result((supportsAll
        ? (surface === 'mcp' ? 'all=true/max_chars=<n>' : '--all/--max-chars=N')
        : raiseHint).slice(0, limit), [], optional.length === 0);

    // First layout that carries every disclosure, else the one carrying the
    // most (a shorter notice can leave room for a scope warning).
    const pick = (...attempts) => {
        let best = null;
        for (const attempt of attempts) {
            const rendered = attempt();
            if (!rendered) continue;
            if (rendered.contractMetadataComplete) return rendered;
            if (!best || rendered.contractMetadata.length > best.contractMetadata.length) best = rendered;
        }
        return best;
    };

    if (compactBudget) {
        // Tiny transports: every disclosure outranks body detail.
        return pick(() => layout(compactNotice, '', '\n', limit),
            () => layout(shortNotice, '', '\n', limit),
            () => layout(minimalNotice, '', '\n', limit)) ||
            (trust.length > 0 ? withheld() : bare());
    }

    if (SECTION_AWARE_COMMANDS.has(canonical)) {
        // Sections keep every non-indented line (trust lines included) in
        // place; trust lines inside a cut section body are appended, with
        // their room taken from the sections.
        let sectionBudget = limit - lineCost(longNotice) - 2;
        for (let attempt = 0; attempt < 2; attempt++) {
            const sectioned = sectionAwareCut(text, sectionBudget, lineCost, { items: canonical === 'check' });
            if (sectioned === null) break;
            const visible = new Set(sectioned.split('\n').map(line => line.trim()));
            const missing = trust.filter(candidate => !visible.has(candidate.line));
            const missingChars = missing.reduce((sum, candidate) => sum + lineCost(candidate.line) + 1, 0);
            let rendered = `${sectioned}\n\n${longNotice}`;
            if (textCost(rendered) + missingChars > limit) {
                sectionBudget -= missingChars;
                continue;
            }
            const appended = missing.map(candidate => candidate.line);
            let omitted = 0;
            let used = textCost(rendered) + missingChars;
            for (const candidate of optional) {
                if (visible.has(candidate.line)) continue;
                if (used + lineCost(candidate.line) + 1 > limit) { omitted++; continue; }
                appended.push(candidate.line);
                used += lineCost(candidate.line) + 1;
            }
            if (appended.length > 0) rendered += '\n' + appended.join('\n');
            return result(rendered, appended, omitted === 0);
        }
    }

    const heading = '\n\nPRESERVED CONTRACT METADATA (from omitted output):';
    // Optional disclosures share at most half of the transport with the
    // trust lines, as the preservation budget always did.
    const optionalShare = Math.max(0, Math.min(MAX_PRESERVED_CONTRACT_CHARS, Math.floor(limit * 0.5)) - trustChars);
    return pick(() => layout(longNotice, heading, '\n\n', optionalShare),
        () => layout(compactNotice, '', '\n', optionalShare),
        () => layout(shortNotice, '', '\n', optionalShare),
        () => layout(minimalNotice, '', '\n', optionalShare)) ||
        (trust.length > 0 ? withheld() : bare());
}

module.exports = {
    DEFAULT_OUTPUT_CHARS,
    BROAD_OUTPUT_CHARS,
    MAX_OUTPUT_CHARS,
    applyOutputBudget,
    preservedContractMetadata,
    sectionAwareCut,
};
