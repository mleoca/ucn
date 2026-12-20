'use strict';

// One place to start per held item. Keep the complete reasons, witnesses
// and actions alongside this summary, including further sites on one line.
const local = {
    'local-source-changed': ['the type and scope reaching this read', 'the edited binding may no longer fit its use'],
    'borrow-use-changed': ['ownership and borrow lifetime', 'this use may follow a move or conflicting write'],
    'capture-context-changed': ['which names the closure can capture', 'a retained reference may be unavailable'],
    'guard-changed': ['which values reach the retained line', 'the old narrowing may no longer hold'],
    'conditional-compilation-changed': ['which code each build includes', 'a declaration may disappear or conflict with another binding'],
    'path-end-changed': ['which paths still terminate', 'control may now reach code with incompatible inputs'],
    'field-initialization-removed': ['initialization on every path', 'the field may be read before assignment'],
    'try-call-removed': ['which exceptions can still be thrown', 'the handler may be unreachable'],
    'local-use-removed': ['whether a local is still used', 'the toolchain may reject the unused declaration'],
    'local-callee-rebound': ['which local function is called', 'a retained call may now target a different signature'],
    'restricted-line-break': ['how the parser groups these lines', 'the edited statement may return a different value'],
    'literal-type-changed': ['the type expected at this use', 'the new literal may violate that type'],
    'returned-callable-changed': ['the returned function signature', 'a consumer may invoke it with incompatible arguments'],
};

function guideFor(item, call, advice, bodyText) {
    const reasons = item.reasons || [];
    const site = item.reviewSite || item.candidateSite || item.typeSite || item.sites?.find(s => s.line);
    const at = (location, reason, missingEvidence, effect, nextStep) => {
        let point = location?.line > 0 ? location : item;
        if (point === item && item.kind === 'module') {
            point = { file: item.file, line: reason === 'module-level-code' ? item.codeLine : null };
        }
        return {
            file: point.file || item.file, line: point.line > 0 ? point.line : 1,
            ...(point.column != null && { column: point.column }),
            ...(point.line > 0 ? {} : { scope: 'file' }),
            ...((point.revision === 'base' || point === item && item.kind === 'deleted') && { revision: 'base' }),
            reason, missingEvidence, effect, nextStep,
        };
    };
    const suppressed = item.mismatches?.find(row => row.unchecked && row.line);
    if (suppressed) return at(suppressed, 'site-not-checked',
        `a type check for the call to ${suppressed.target || item.name}`,
        'a suppressed argument mismatch may reach runtime',
        'compare the arguments with the declaration and verify the call without suppressing diagnostics');
    const omitted = item.guardedOmissions?.[0];
    if (omitted) return at(omitted, 'guarded-omission',
        `the call to ${item.name} without ${omitted.omittedParameters.join(', ')}`,
        'the result or side effects may change when arguments are omitted',
        'test the existing call with the arguments omitted');
    const repeated = item.implementations?.[0];
    if (repeated) return at(repeated[1], 'duplicate-implementation',
        'a single implementation for this member', 'the compiler may reject duplicate bodies',
        `compare ${repeated[0].name} with line ${repeated[0].line} and keep one implementation`);
    if (reasons.includes('local-name-reused')) return at(item, 'local-name-reused',
        'the bindings and calls in the new scope', 'a local declaration may conflict with a binding or change which function a call reaches',
        `check declarations and calls of ${item.name} in its enclosing function`);
    const body = item.bodyReview?.[0];
    const reason = body?.reason || reasons.find(code => local[code]);
    if (reason) {
        const [missing, risk] = local[reason] || ['compatibility with the local declaration', 'this call may fail type checking'];
        let next = bodyText[reason] || 'compare this use with its declaration';
        if (body?.sourceLine) next = `trace ${body.name} from line ${body.sourceLine} to this use and verify its type and scope`;
        if (reason === 'borrow-use-changed') next = 'trace the last move and mutable borrow, then run the Rust compiler';
        if (reason === 'path-end-changed') next = 'follow the changed exit and test each fallthrough path';
        return at(body, reason, missing, risk, next);
    }
    if (call) {
        if (call.reach === 'discarded-coroutine') return at(call, call.reach,
            `how ${call.name} is scheduled`, 'the coroutine body may never run', advice);
        if (call.reach === 'unresolved-callee' || call.reason === 'unresolved-callee') return at(call, 'unresolved-callee',
            `a binding for ${call.name}`, 'the call may fail because the name is undefined',
            'check the spelling and add or restore the import or definition');
        if (call.reason === 'associated-function-unverified') return at(call, call.reason,
            `an associated function named ${call.name}`, 'this type may lack a callable member with that name',
            'check the inherent implementation and the traits in scope');
        if (call.reach === 'this-rebound') return at(call, call.reach, 'the callback receiver',
            'this may refer to a different object', advice);
        if (call.reach === 'possibly-undefined-receiver') return at(call, call.reach, 'a defined receiver',
            'accessing this member may throw before the call runs', advice);
        if (!advice && call.reason === 'argument-count-not-static') return at(call, call.reason,
            `the arguments expanded into ${call.name}`, 'the expanded values may miss a required parameter or supply an extra one',
            'compare the spread or unpacked values with the required parameters and any variadic tail');
        if (!advice && call.reason === 'macro-expanded-call') return at(call, call.reason,
            `the expanded call to ${call.name}`, 'the macro may supply different arguments from those visible at this site',
            'inspect the expansion and compare its arguments with the selected declaration');
        const uncertain = ['possible-dispatch', 'method-ambiguous', 'no-import-link', 'uncertain-receiver',
            'inherited-unresolved', 'self-attr-unresolved', 'ambiguous-binding'].includes(call.reason);
        const result = call.reason === 'result-use-unverified';
        return at(call, call.reason,
            uncertain ? `which declaration handles ${call.name}` : result ? `the type returned by ${call.name}` :
                `a compatible call signature for ${call.name}`,
            uncertain ? 'the call may resolve to another implementation' : result ? 'the new result may not fit its consumer' :
                'the edited call path may pass incompatible values',
            advice || (uncertain ? 'resolve the import or receiver and compare the selected overload' : result ?
                'follow the return value to its first use and check the expected type' :
                'compare the arguments with the selected parameters and run the type checker'));
    }
    const code = reasons[0] || 'unverified-dependency';
    if (code === 'header' && item.metadataSite) {
        const { kind, argument } = item.metadataSite;
        const subject = argument ? `the ${argument} argument in the ${kind}` : `the effect of the changed ${kind}`;
        return at(item.metadataSite, code, subject,
            `the ${kind} may change how this callable is registered or invoked`,
            argument === 'id' ? 'compare generated identifiers and update any selectors that depend on them' :
                `compare the ${kind} inputs and check consumers of the annotated declaration`);
    }
    if (item.kind === 'module') {
        if (code === 'checking-context-changed') return at(site, code, 'which diagnostics the directives suppress',
            'previously unchecked lines may fail', 'compare the directives and run the project checker');
        if (code === 'module-level-code') return at(site, code, 'the effects of module initialization',
            'loading this module may now fail', 'exercise a clean import and check the initialization order');
        return at(site, code, 'the binding each importer now receives', 'a consumer may load a missing or different symbol',
            'follow the changed import or export through its consumers and build them');
    }
    if (item.kind === 'deleted' || code === 'declaration-removed') return at(site, code,
        'whether all remaining references have a replacement', 'consumers may still require the removed name',
        'check remaining references, re-exports and external callers before deleting');
    if (['inferred-return-contract', 'inferred-member-type', 'value-change'].includes(code)) return at(site, code,
        'the type inferred after the edit', 'an existing consumer may rely on the old value or type',
        'compare the inferred types at the declaration and its first use');
    if (item.kind === 'added' || item.symbolType || item.requiresToolchainValidation) return at(site, code,
        'compatibility with existing definitions and values', 'an implementation or initializer may no longer satisfy the type',
        'compare the member with existing implementations and compile affected consumers');
    if (item.account && !item.account.textComplete) return at(site, code,
        'caller coverage in unanalyzed source', 'an unchecked caller may still use the old contract',
        'inspect the coverage warnings and search the affected sources for the old name');
    return at(site, code, 'compatibility with existing callers', 'a caller may still depend on the old contract',
        'compare the old and new signatures with the arguments and expected result');
}

module.exports = { guideFor };
