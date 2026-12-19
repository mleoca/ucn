/** Validate changed calls against the project declarations they can reach. */
'use strict';

const { callableReferenceUse, getCachedCalls } = require('./callers');
const { verifyCallSites } = require('./verify');
const { langTraits } = require('../languages');
const { unsettledReason, plainOwner, callNodeAt, calleeIdentifierAt, resultReach } = require('./call-fit');

const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Which call a site is: where it starts AND where it ends. The calls of a
 * chain (`a.b().c(x)`) all start at the chain's first token, so a start
 * alone names the innermost one for all of them, and each would be counted
 * with another call's arguments.
 */
const siteKey = site => (Number.isInteger(site?.start) ? `${site.start}:${site.end ?? ''}` : null);
const recordSite = call => ({
    start: call.callStart ?? call.callSite?.start,
    end: call.callEnd ?? call.callSite?.end,
});

// A scoped call to a local struct can have no candidate at all. In
// particular, an associated constant need not be callable. External
// traits may supply a method, so ask for review rather than blocking.
function unverifiedAssociatedCall(index, file, record) {
    if (!record.receiver || !record.isMethod) return false;
    const local = type => index.symbols.get(type)?.find(d => d.file === file && d.type === 'struct');
    let owner = local(record.receiver);
    if (record.receiver !== 'Self' && !owner) return false;
    const call = callNodeAt(index, file, recordSite(record));
    let head = call?.childForFieldName('function');
    if (head?.type === 'generic_function') head = head.childForFieldName('function');
    if (head?.type !== 'scoped_identifier' || head.childForFieldName('name')?.text !== record.name ||
        head.childForFieldName('path')?.text !== record.receiver) return false;
    if (record.receiver === 'Self') {
        let scope = call.parent;
        while (scope && scope.type !== 'impl_item' && scope.type !== 'trait_item') scope = scope.parent;
        owner = scope?.type === 'impl_item' && local(scope.childForFieldName('type')?.text);
        if (!owner) return false;
    }
    // An enclosing declaration can see records that findCallees assigns
    // to the nested method. Its own check still verifies those candidates.
    if (index.symbols.get(record.name)?.some(d => d.file === file && d.type === 'method' &&
        d.className === owner.name)) return false;
    if (record.name === 'default' && call.childForFieldName('arguments')?.namedChildCount === 0) {
        const decl = call.tree.rootNode.namedChildren.find(n => n.type === 'struct_item' &&
            n.childForFieldName('name')?.text === owner.name && n.startPosition.row + 1 === owner.startLine);
        const attr = decl?.previousNamedSibling;
        if (attr?.type === 'attribute_item' && attr.text === '#[derive(Default)]') return false;
    }
    return true;
}

// Some records locate the whole call but omit the column of its name.
// Read just that call's head, never its receiver or arguments: either can
// contain another call of the same name, even on a different line.
const NAME_TOKENS = new Set(['identifier', 'property_identifier', 'private_property_identifier', 'field_identifier', 'type_identifier']);
function calleeColumn(index, file, record, span) {
    const call = callNodeAt(index, file, span);
    if (!call) return;
    const head = call.childForFieldName('function') || call.childForFieldName('name') || call.childForFieldName('constructor');
    if (!head) return;
    const token = head.childForFieldName('property') || head.childForFieldName('attribute') ||
        head.childForFieldName('field') || head.childForFieldName('name') || head;
    if (NAME_TOKENS.has(token.type) && token.text === record.name && token.startPosition.row + 1 === record.line) {
        return token.startPosition.column;
    }
}

/** One reader and result cache for a check, including all changed symbols. */
function outgoingChecker(index, judge, addedLinesByFile, revision) {
    const files = new Map();
    const checked = new Map();
    const receivers = new Map();
    const read = file => {
        if (!files.has(file)) files.set(file, {
            calls: getCachedCalls(index, file) || [], lines: index._getFileLines(file),
        });
        return files.get(file);
    };
    /**
     * The members a call site reaches through its receiver's established
     * type. The callee reader leaves a receiver it cannot type itself (a
     * construction, a chained call) as a candidate; the caller reader
     * settles that same site, and its confirmed tier is what a signature
     * change of the member is checked against. Asked per member name and
     * file, for the declarations of that name only.
     */
    const reachedThroughReceiver = (file, name, site) => {
        const key = `${file}\0${name}`;
        if (!receivers.has(key)) {
            const bySite = new Map();
            const members = (index.symbols.get(name) || []).filter(candidate =>
                candidate.className && Array.isArray(candidate.paramsStructured));
            for (const member of members) {
                let callers;
                try {
                    callers = index.findCallers(name, {
                        includeMethods: true, collectAccount: true,
                        targetDefinitions: [member], candidateFiles: new Set([file]),
                    }) || [];
                } catch (_) { callers = []; }
                for (const caller of callers) {
                    const at = siteKey(caller.provenance?.facts?.site);
                    if (caller.tier === 'unverified' || at == null || caller.file !== file) continue;
                    if (!bySite.has(at)) bySite.set(at, []);
                    bySite.get(at).push({ callee: member, provenance: caller.provenance });
                }
            }
            receivers.set(key, bySite);
        }
        return receivers.get(key).get(siteKey(site)) || [];
    };
    return (definition, change, added, options = {}) => {
        const mismatches = [];
        const unsettled = [];
        if (!definition) return { mismatches, unsettled };
        const data = read(definition.file);
        const changedRanges = !added ? change?.changedCalls : null;
        const lines = addedLinesByFile.get(definition.relativePath) || new Set();
        const locate = record => require('./struct-literal').locate(index, data, definition.file, record);
        const records = data.calls.filter(call => {
            if (callableReferenceUse(call) || call.line < definition.startLine || call.line > definition.endLine) return false;
            const { start, end } = recordSite(call);
            if (start == null && call.isConstructor && definition.sourceSpan) {
                const construction = locate(call);
                if (construction && (construction.startIndex < definition.sourceSpan.start ||
                    construction.endIndex > definition.sourceSpan.end)) return false;
                // changedCalls tracks positional invocations. A change to
                // a named field can break a literal with no invocation.
                if (changedRanges) return construction &&
                    require('./struct-literal').fieldRisk(index, definition, call, construction, lines);
            }
            if (changedRanges) return changedRanges.some(range => range.start <= start && range.end >= (end ?? start));
            return added || lines.has(call.line);
        });
        if (records.length === 0) return { mismatches, unsettled };
        const bySite = new Map();
        const unlocated = new Set();
        for (const record of records) {
            const key = siteKey(recordSite(record));
            if (key == null) unlocated.add(record);
            else bySite.set(key, record);
        }
        // Never join unrelated records on a missing span. The ordinal is
        // meaningful only inside this definition's resolution walk.
        const siteRecords = unlocated.size ? new Map() : null;
        const keyOf = site => siteKey(site) ?? `#${definition.startLine}:${definition.endLine}:${site.siteId}`;
        const lookup = site => {
            const key = siteKey(site);
            if (key != null) return bySite.get(key);
            const record = siteRecords?.get(site.siteId);
            if (unlocated.has(record)) return record;
        };
        const callees = index.findCallees(definition, {
            collectAccount: true, includeMethods: true, siteRecords,
            siteStarts: new Set(records.map(call => recordSite(call).start)),
        });
        const relative = definition.relativePath;
        const language = index.files.get(definition.file)?.language;
        // Keep the site through row deduplication and summary counting. verify's
        // mismatch.span is non-enumerable, so spreading a mismatch alone loses it.
        const rowLocation = (site, record, span = record && recordSite(record)) => ({
            column: site.column ?? record?.callSite?.column ?? calleeColumn(index, definition.file, record, span),
            ...(Number.isInteger(span?.start) && Number.isInteger(span.end) && { span }),
        });
        const positiveFamilies = new Set();
        const possibleFamilies = new Set();
        const issues = [];
        const familyOf = (callee, site) => {
            // The class's public constructor overloads are the call
            // interface; an initializer edge also projects their body.
            const owner = callee.initializerOf || (callee.type === 'class' ? callee.name : null);
            return JSON.stringify([keyOf(site), callee.file, owner || callee.name,
                owner ? null : callee.className, callee.namespace, callee.enclosingType]);
        };
        // A call the change wrote whose value stays on lines the change
        // wrote is a note: the toolchain reports what is wrong with it
        // there. One whose value reaches a line the change did not write,
        // or that stands on such a line, holds the verdict (`reach` says
        // how). A bare name nothing binds and a concrete risk on a
        // written line also hold the verdict.
        const uncertain = (site, name, reason, record, candidates) => {
            let reach = reason;
            if (reason !== 'unresolved-callee' && reason !== 'associated-function-unverified') {
                try {
                    reach = record ? resultReach(index, definition, record, {
                        added: !!added, written: lines, replaced: !!options.replaced,
                        candidates: candidates || [], reason, callees,
                    }) : 'call-not-located';
                } catch (_) { reach = 'call-not-located'; }
            }
            let location = rowLocation(site, record);
            if (reach === 'call-not-located' && record?.isConstructor && !location.span) {
                const construction = locate(record);
                if (construction) {
                    location = { column: construction.startPosition.column,
                        span: { start: construction.startIndex, end: construction.endIndex } };
                    reach = 'construction-unverified';
                }
            }
            unsettled.push({ file: relative, line: site.line, ...location, name, reason,
                role: reach ? 'verdict' : 'note', ...(reach && { reach }) });
        };
        // Every (declaration, site) the change's calls are checked against.
        const reached = [];
        const answered = new Set();
        for (const callee of callees) {
            if (callee.functionReference) continue;
            for (const site of callee.siteProvenance || []) {
                const record = lookup(site);
                if (!record) continue;
                answered.add(keyOf(site));
                reached.push({ callee, site, record, provenance: site.provenance });
            }
        }
        for (const entry of [...(callees.unverifiedCallees || []), ...(callees.initializerReviews || [])]) {
            // External packages are outside this fit check. A candidate
            // project declaration, however, cannot silently become READY.
            if (!(entry.ownerCount > 0 || entry.initializerOf || index.symbols.has(entry.name))) continue;
            for (const site of entry.siteProvenance || []) {
                const record = lookup(site);
                if (!record) continue;
                answered.add(keyOf(site));
                const members = entry.initializerOf ? [] : reachedThroughReceiver(definition.file, entry.name, site);
                // One owner: members of several types at one site are not
                // an overload set, and none of them is established.
                const owners = new Set(members.map(member => `${member.callee.file}\0${member.callee.className}`));
                if (owners.size === 1) {
                    for (const member of members) {
                        reached.push({ callee: member.callee, site, record, provenance: member.provenance, receiverProven: true });
                    }
                } else {
                    // Any declaration of the name may be the one the call binds.
                    const candidates = (index.symbols.get(entry.name) || []).filter(candidate => Array.isArray(candidate.paramsStructured));
                    uncertain(site, entry.name, entry.reason || 'outgoing-target-unresolved', record, candidates);
                }
            }
        }
        for (const { callee, site, record, provenance, receiverProven } of reached) {
            const family = familyOf(callee, site);
            const key = JSON.stringify([definition.file, keyOf(site), callee.file, callee.startLine,
                callee.sourceSpan?.start, callee.sourceSpan?.end, callee.name, callee.className,
                callee.type, callee.paramsStructured]);
            let result = checked.get(key);
            if (!result) {
                result = verifyCallSites(index, callee, [{
                    ...record, file: definition.file, relativePath: relative,
                    content: data.lines[site.line - 1] || '', calledAs: record.name,
                    provenance,
                    callerFile: definition.file, callerStartLine: definition.startLine,
                }]);
                checked.set(key, result);
            }
            for (const mismatch of result.mismatchDetails || []) {
                const counts = String(mismatch.expected || '').match(/\d+/g);
                const suppressed = judge.suppressed(mismatch, {
                    kind: 'arity', name: callee.name,
                    most: counts ? Number(counts[counts.length - 1]) : undefined,
                    span: mismatch.span, problem: mismatch.problem, indirect: mismatch.indirect,
                });
                // JavaScript deliberately permits omitted and extra
                // arguments. A declared count is not runtime proof.
                const flexible = langTraits(language)?.lenientCallArity === true;
                // A receiver's type names the member, not the overloads a
                // supertype outside the project can add to it.
                const openFamily = receiverProven && langTraits(index.files.get(callee.file)?.language)?.hasArityOverloads &&
                    !plainOwner(index, callee);
                // A function that is not a member, written with a receiver
                // parameter by convention, is called with that argument:
                // the count verify reads leaves it out.
                const calleeTraits = langTraits(index.files.get(callee.file)?.language);
                const conventionalReceiver = !callee.className && calleeTraits?.receiverParameterByConvention &&
                    (calleeTraits.selfParam || []).includes(callee.paramsStructured?.[0]?.name);
                if ((callee.decorators || []).length) uncertain(site, callee.name, 'decorated-call-interface', record, [callee]);
                else if (conventionalReceiver) uncertain(site, callee.name, 'call-interface-unverified', record, [callee]);
                else if (flexible) uncertain(site, callee.name, 'call-arity-not-enforced', record, [callee]);
                else if (openFamily) uncertain(site, callee.name, 'overload-compatibility-unverified', record, [callee]);
                else issues.push({ family, site, callee, record, mismatch: {
                    ...mismatch, ...rowLocation(site, record, mismatch.span), target: callee.name, ...(suppressed && { unchecked: true }),
                } });
            }
            if (result.valid > 0 || result.uncertain > 0) possibleFamilies.add(family);
            // What verify could not count, by the shape of the call.
            const shape = result.callShapes?.[0];
            for (const row of result.uncertainDetails || []) {
                // The reason is a code here, as every other row's: the
                // sentence stays with verify, which prints sentences.
                issues.push({ family, site, callee, record, reason: shape?.hasSpread ? 'argument-count-not-static'
                    : shape?.indirectKind ? 'indirect-call-arguments' : row.code || 'call-arguments-unread' });
            }
            if (result.valid > 0) {
                const stableInvocation = !!changedRanges?.some(range => range.stableInvocation &&
                    range.start <= site.start && range.end >= (record.callEnd ?? record.callSite?.end ?? site.start));
                const reason = unsettledReason(index, callee, definition, record, result, { stableInvocation, receiverProven });
                if (!reason) positiveFamilies.add(family);
                else issues.push({ family, site, callee, record, reason });
            }
        }
        // Overload declarations describe one call interface. A positively
        // fitting alternative settles it; a merely possible alternative
        // prevents a different signature's arity from claiming a break.
        for (const issue of issues) {
            if (positiveFamilies.has(issue.family)) continue;
            if (issue.mismatch && !possibleFamilies.has(issue.family)) mismatches.push(issue.mismatch);
            else uncertain(issue.site, issue.callee.name, issue.reason || 'overload-compatibility-unverified', issue.record, [issue.callee]);
        }
        // A bare call nothing answers: where the language lets every name a
        // file uses be read from it (trait `unboundCallee`), a name with no
        // binding is one the toolchain cannot resolve either.
        const unbound = langTraits(language)?.unboundCallee;
        if (typeof unbound === 'function') {
            for (const [key, record] of bySite) {
                if (answered.has(key) || record.isMethod || record.isConstructor) continue;
                const identifier = calleeIdentifierAt(index, definition.file, record.callSite);
                let missing;
                try { missing = !!identifier && identifier.text === record.name && unbound(identifier, index) === true; } catch (_) { missing = false; }
                if (missing) {
                    uncertain({ line: record.line, column: record.callSite?.column }, record.name, 'unresolved-callee', record);
                }
            }
        }
        if (langTraits(language)?.callExpressionSyntax === 'rust') {
            for (const [key, record] of bySite) {
                if (answered.has(key) || !lines.has(record.line)) continue;
                if (unverifiedAssociatedCall(index, definition.file, record)) {
                    uncertain({ line: record.line, column: record.callSite?.column }, record.name,
                        'associated-function-unverified', record);
                }
            }
        }
        if (langTraits(language)?.callExpressionSyntax === 'go') {
            for (const [key, record] of bySite) {
                if (answered.has(key) || !record.isMethod || !lines.has(record.line)) continue;
                const call = callNodeAt(index, definition.file, recordSite(record));
                if (require('./go-missing-member').missingGoMember(index, call, record.name)) {
                    uncertain({ line: record.line, column: record.callSite?.column }, record.name, 'unresolved-callee', record);
                }
            }
        }
        if (added && !mismatches.length && unsettled.length && langTraits(language)?.callExpressionSyntax === 'rust' &&
            require('./rust-retained-calls').settledRustAddition(index, definition, unsettled)) {
            return { mismatches, unsettled: [] };
        }
        if (!added && change?.callExpressionNodes && !mismatches.length && unsettled.length &&
            (require('./retained-call').retainedCalls(...change.callExpressionNodes,
                langTraits(language)?.callExpressionSyntax, unsettled, index, revision, definition.file) ||
                require('./call-expression').settledCallEdit(index, definition, change, language, unsettled) ||
                (langTraits(language)?.callExpressionSyntax === 'typescript' &&
                    require('./namespace-call-edit').sameNamespaceCall(index, definition, change.callExpressionNodes,
                        unsettled, revision)))) {
            return { mismatches, unsettled: [] };
        }
        const unique = rows => [...new Map(rows.map(row => [JSON.stringify(row), row])).values()]
            .sort((a, b) => a.line - b.line || (a.column || 0) - (b.column || 0) ||
                (a.span?.start ?? 0) - (b.span?.start ?? 0) || (a.span?.end ?? 0) - (b.span?.end ?? 0) ||
                order(a.name || a.target || '', b.name || b.target || '') || order(a.reason || '', b.reason || ''));
        return { mismatches: unique(mismatches), unsettled: unique(unsettled) };
    };
}

module.exports = { outgoingChecker };
