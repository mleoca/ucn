'use strict';

// Verify has already ruled out an observed call mismatch. That alone
// cannot settle a signature change: an indirect use may still depend on
// the function type, and an overload may capture an existing call.
const paths = require('node:path');
const { sameNode } = require('../languages/utils');
const { langTraits } = require('../languages');
const { universe } = require('./source-universe');
const field = (node, key) => node?.childForFieldName(key);
const name = node => field(node, 'name')?.text;
const params = fn => field(fn?.type === 'function_definition' && field(fn, 'declarator') ?
    field(fn, 'declarator') : fn, 'parameters');
const plainName = s => !!s && /^[a-zA-Z_][a-zA-Z_0-9]*$/.test(s);
const smallInt = s => /^(?:0|[1-9][0-9]{0,3})$/.test(s);
// The parser also accepts decimal escapes rejected in strict TypeScript.
const plainString = n => n?.type === 'string' && !n.text.includes('\\');
const ids = ['identifier', 'type_identifier', 'field_identifier', 'shorthand_property_identifier',
    'shorthand_property_identifier_pattern', 'property_identifier'];
const single = node => node?.namedChildCount === 1 ? node.firstNamedChild : null;

// Compare the rest of the *whole file*, including decorators and enclosing
// declarations. Removing a token may close the space on either side.
function without(root, start, end = start) {
    return [root.text.slice(0, start.startIndex - root.startIndex).trimEnd(),
        root.text.slice(end.endIndex - root.startIndex).trimStart()];
}

function replaced(a, b, lastA = a, lastB = b) {
    const [left, right] = without(a.tree.rootNode, a, lastA);
    const [start, end] = without(b.tree.rootNode, b, lastB);
    return left === start && right === end;
}

// Removing one modifier must restore the exact original tokens on both
// sides. Do not ignore new types, qualifiers or changed function bodies.
function inserted(prior, node) {
    const [left, right] = without(node.tree.rootNode, node);
    const text = prior.tree.rootNode.text;
    return text.startsWith(left) && text.slice(left.length).trimStart() === right;
}

// Only small, closed source sets qualify. This bound is a cost limit:
// above it keep review rather than sampling files. Reject recovered trees,
// escaped spellings, and indirect invocation forms that can conceal uses.
function rootsFor(index, file, syntax, root) {
    if (!index.files.has(file) || index.files.size > 32) return;
    const { opaque, textOnly } = universe(index);
    if (opaque.length || textOnly.length) return;
    const roots = [];
    let remaining = 256 * 1024;
    for (const [path, entry] of index.files) {
        if (langTraits(entry.language)?.callExpressionSyntax !== syntax) return;
        try {
            const text = index._readFile(path);
            if (!text || (remaining -= text.length) < 0 ||
                (syntax === 'typescript' ? text.includes('\\u') : text.includes('\\'))) return;
            const tree = path === file ? root : index._getParsedTree(path, text, entry.language)?.rootNode;
            if (!tree || tree.hasError) return;
            if (['java', 'csharp'].includes(syntax) &&
                tree.descendantsOfType(ids).some(id => !plainName(id.text))) return;
            // Quoted includes can still resolve outside the project, where
            // an unobserved macro can replace the new parameter name.
            if (syntax === 'cpp' && tree.descendantsOfType('preproc_include').some(n => {
                const header = field(n, 'path');
                return header?.type !== 'string_literal' ||
                    !index.files.has(paths.resolve(paths.dirname(path), header.text.slice(1, -1)));
            })) return;
            roots.push(tree);
        } catch { return; }
    }
    return roots;
}

function javaModifier(prior, next, roots) {
    const owner = next.parent?.parent;
    if (owner?.type !== 'class_declaration') return false;
    if (next.type === 'constructor_declaration') {
        // Package access suffices when every class is in the unnamed package.
        const mod = prior.namedChildren.find(n => n.type === 'modifiers');
        return mod?.text === 'public' && inserted(next, mod) &&
            roots.every(tree => !tree.descendantsOfType('package_declaration').length);
    }
    if (next.type !== 'method_declaration' || !field(next, 'body')) return false;
    const mods = next.namedChildren.find(n => n.type === 'modifiers')?.children || [];
    const sync = mods.filter(n => n.type === 'synchronized');
    if (sync.length === 1 && inserted(prior, sync[0])) return true;
    const clause = next.namedChildren.find(n => n.type === 'throws');
    const exception = single(clause);
    // Adding an unchecked exception cannot force a new catch. A local
    // namesake or import could instead supply a checked exception.
    if (!exception || !['IllegalArgumentException', 'IllegalStateException', 'RuntimeException',
        'UnsupportedOperationException', 'NullPointerException'].includes(exception.text) ||
        !inserted(prior, clause)) return false;
    return roots.every(tree => !tree.descendantsOfType(['import_declaration', 'package_declaration',
        'superclass', 'super_interfaces']).length && !tree.descendantsOfType(ids)
        .some(n => n.text === exception.text && !sameNode(n, exception)));
}

function validDefault(p, syntax) {
    const id = field(p, 'name') || field(p, 'pattern') || field(p, 'declarator');
    if (id?.type !== 'identifier' || !plainName(id.text)) return false;
    const value = field(p, 'value') || field(p, 'default_value') || p.lastNamedChild;
    const typed = field(p, 'type');
    switch (syntax) {
        case 'typescript': {
            if (p.type !== 'required_parameter' || !field(p, 'value') ||
                p.childCount !== (typed ? 4 : 3)) return false;
            const kind = value.type === 'number' && smallInt(value.text) ? 'number' :
                plainString(value) ? 'string' : ['true', 'false'].includes(value.type) ? 'boolean' : null;
            return !!kind && (!typed || single(typed)?.text === kind);
        }
        case 'python':
            return p.type === 'typed_default_parameter' && (
                (typed.text === 'int' && value.type === 'integer' && smallInt(value.text)) ||
                (typed.text === 'bool' && ['true', 'false'].includes(value.type)) ||
                (typed.text === 'str' && value.type === 'string' && ['"', "'"].includes(value.firstNamedChild?.text)));
        case 'csharp':
            return p.type === 'parameter' && p.childCount === 4 && p.child(2).type === '=' &&
                ((typed.text === 'int' && value.type === 'integer_literal' && smallInt(value.text)) ||
                (typed.text === 'string' && value.type === 'string_literal') ||
                (typed.text === 'bool' && value.type === 'boolean_literal'));
        case 'cpp':
            return p.type === 'optional_parameter_declaration' && p.childCount === 4 &&
                typed.text === 'int' && value.type === 'number_literal' && smallInt(value.text);
        default: return false;
    }
}

function simpleParameter(p, syntax) {
    switch (syntax) {
        case 'typescript': return p.type === 'required_parameter' && field(p, 'pattern')?.type === 'identifier' &&
            !field(p, 'value') && field(p, 'type');
        case 'python': return p.type === 'typed_parameter' && p.firstNamedChild?.type === 'identifier';
        case 'java': return p.type === 'formal_parameter' && p.namedChildCount === 2;
        case 'csharp': return p.type === 'parameter' && p.childCount === 2;
        case 'cpp': return p.type === 'parameter_declaration' && p.childCount === 2;
        default: return false;
    }
}

// One extra optional parameter, or a required parameter acquiring a
// default. For keyword-only/caller-named arguments prove that the formal
// each actual denotes stays unchanged, even after an insertion.
function parameterChange(prior, next, syntax) {
    const old = params(prior), current = params(next);
    if (!old || !current) return;
    const from = old.namedChildren, to = current.namedChildren;
    if (!from.every(p => simpleParameter(p, syntax)) ||
        [old, current].some(ps => ps.children.some(c => !c.isNamed && !['(', ')', ','].includes(c.type)))) return;
    const kept = from.map((p, i) => p.text === to[i]?.text);
    let at = kept.indexOf(false);
    if (at === -1) at = from.length;
    const cutoff = at;
    if (to[at]?.type === 'keyword_separator' && syntax === 'python') at++;
    const changed = to[at];
    if (!changed) return;
    if (syntax === 'java') {
        if (at !== from.length || to.length !== at + 1 || changed.type !== 'spread_parameter' ||
            changed.childCount !== 3 || !['String', 'int', 'long', 'boolean', 'double'].includes(changed.firstNamedChild.text)) return;
        // A caller omitting the tail still needs access to its array
        // element type. A private nested String can hide java.lang.String.
        if (changed.firstNamedChild.text === 'String' && next.parent.namedChildren.some(n =>
            ['class_declaration', 'record_declaration', 'enum_declaration', 'annotation_type_declaration'].includes(n.type) &&
            name(n) === 'String')) return;
        const id = field(changed.lastNamedChild, 'name');
        if (id?.type === 'identifier') return { extra: id, cutoff };
        return;
    }
    if (!validDefault(changed, syntax)) return;
    const id = field(changed, 'name') || field(changed, 'pattern') || field(changed, 'declarator');
    if (cutoff === from.length && to.length === at + 1) return { extra: id, cutoff };
    if (!['python', 'csharp'].includes(syntax) || cutoff + 1 !== from.length) return;
    const last = from[cutoff];
    const priorName = name(last) || last.firstNamedChild.text;
    const defaultFor = p => name(p) === priorName && field(p, 'type').text === field(last, 'type').text;
    if (to.length === at + 1 && defaultFor(changed)) return { cutoff: at === cutoff ? at + 1 : cutoff };
    if (syntax === 'csharp' && to.length === at + 2 && validDefault(to[at + 1], syntax) && defaultFor(to[at + 1])) {
        return { extra: id, cutoff };
    }
}

// A new numeric default may also contribute to a simple sum. Require
// exactly the two numeric parameters and the expression it replaces.
function numericSum(prior, next, change) {
    const old = params(prior), now = params(next);
    const before = field(prior, 'body'), after = field(next, 'body');
    if (old.namedChildCount !== 1 || !replaced(old, now, before, after) ||
        field(next, 'return_type')?.text !== field(prior, 'return_type')?.text ||
        single(field(next, 'return_type'))?.text !== 'number' ||
        single(field(old.firstNamedChild, 'type'))?.text !== 'number' ||
        field(now.lastNamedChild, 'value')?.type !== 'number') return false;
    const result = b => single(b)?.type === 'return_statement' && single(single(b));
    const a = result(before), b = result(after);
    return a?.type === 'identifier' && a.text === field(old.firstNamedChild, 'pattern').text &&
        b?.type === 'binary_expression' && field(b, 'operator').type === '+' &&
        field(b, 'left').text === a.text && field(b, 'right').text === change.extra.text;
}

function declaredName(fn, syntax) {
    return syntax === 'cpp' ? field(field(fn, 'declarator'), 'declarator') : field(fn, 'name');
}

function ordinaryFunction(fn, syntax) {
    const owner = fn.parent?.parent;
    switch (syntax) {
        case 'typescript':
            return fn.type === 'function_declaration' && !field(fn, 'type_parameters') &&
                fn.parent.type === 'export_statement' && owner?.type === 'program' &&
                fn.parent.firstChild.type === 'export' && fn.parent.child(1).type === 'function_declaration' &&
                !field(fn, 'body').namedChildren.some(c => c.type === 'expression_statement' &&
                    c.firstNamedChild?.type === 'string');
        case 'python': return fn.type === 'function_definition' && fn.parent.type === 'module';
        case 'csharp':
        case 'java':
            return fn.type === 'method_declaration' && owner?.type === 'class_declaration' &&
                owner.parent.type === (syntax === 'java' ? 'program' : 'compilation_unit') &&
                !field(fn, 'type_parameters') && (syntax !== 'java' ||
                    !['equals', 'toString', 'wait', 'hashCode', 'finalize', 'clone', 'getClass',
                        'notify', 'notifyAll'].includes(name(fn)));
        case 'cpp':
            return fn.type === 'function_definition' && owner?.type === 'struct_specifier' &&
                owner.parent.type === 'translation_unit' && field(fn, 'type')?.type === 'primitive_type' &&
                field(fn, 'declarator')?.type === 'function_declarator';
        default: return false;
    }
}

function directCall(n, syntax) {
    const parent = n.parent;
    if (syntax === 'java') return parent.type === 'method_invocation' && sameNode(field(parent, 'name'), n) && parent;
    if (syntax === 'csharp' || syntax === 'cpp') {
        if (parent.type !== (syntax === 'cpp' ? 'field_expression' : 'member_access_expression') ||
            !sameNode(field(parent, syntax === 'cpp' ? 'field' : 'name'), n)) return;
        const call = parent.parent;
        return call.type === (syntax === 'cpp' ? 'call_expression' : 'invocation_expression') &&
            sameNode(field(call, 'function'), parent) && call;
    }
    return parent.type === (syntax === 'python' ? 'call' : 'call_expression') &&
        sameNode(field(parent, 'function'), n) && parent;
}

function safeContext(tree, syntax) {
    const has = kinds => tree.descendantsOfType(kinds).length > 0;
    switch (syntax) {
        case 'typescript':
            // An expected diagnostic could be consumed by the new signature.
            return !has(['namespace_import', 'namespace_export', 'ambient_declaration', 'import_require_clause',
                'export_clause', 'export_specifier', 'comment']) &&
                tree.descendantsOfType('import_specifier').every(n => n.namedChildCount === 1 &&
                    n.firstNamedChild.type === 'identifier') &&
                !tree.descendantsOfType('import').some(n => n.isNamed) &&
                !tree.descendantsOfType('export_statement').some(e => field(e, 'source'));
        case 'python':
            return !has(['wildcard_import', 'aliased_import']) && tree.text === tree.text.normalize('NFKC');
        case 'csharp':
            return !tree.text.includes('@') && !tree.text.includes('#') &&
                !has(['base_list', 'override', 'partial', 'interface_declaration', 'using_directive', 'attribute', 'type_parameter_list',
                    'lambda_expression', 'namespace_declaration', 'file_scoped_namespace_declaration']);
        case 'java':
            return !has(['superclass', 'super_interfaces', 'interface_declaration', 'import_declaration',
                'package_declaration', 'annotation', 'marker_annotation', 'object_creation_expression', 'type_parameters']);
        case 'cpp':
            return !has(['preproc_if', 'preproc_ifdef', 'preproc_def', 'preproc_function_def', 'preproc_call',
                'template_declaration', 'base_class_clause', 'using_declaration', 'noexcept_expression', 'operator_name']) &&
                !tree.descendantsOfType('identifier').some(n => n.text === 'noexcept') &&
                tree.descendantsOfType('preproc_include').every(n => field(n, 'path')?.type === 'string_literal');
        default: return false;
    }
}

// A widened parameter can change generic inference inside an unchanged
// argument. Accept only values independent of that contextual type.
function simpleArgument(arg) {
    const scalar = n => ['identifier', 'number', 'string', 'true', 'false', 'null', 'undefined'].includes(n.type);
    return scalar(arg) || (arg.type === 'array' && arg.namedChildren.every(scalar));
}

function allDirect(roots, next, syntax, cutoff, widenedIndex = -1) {
    const id = declaredName(next, syntax);
    if (!plainName(id?.text)) return false;
    let calls = 0;
    for (const tree of roots) {
        if (!safeContext(tree, syntax)) return false;
        for (const n of tree.descendantsOfType(ids)) {
            if (n.text !== id.text || sameNode(n, id)) continue;
            const parent = n.parent;
            if (syntax === 'typescript' && parent.type === 'import_specifier' && parent.namedChildCount === 1) continue;
            if (syntax === 'python' && parent.type === 'dotted_name' && parent.namedChildCount === 1 &&
                parent.parent.type === 'import_from_statement') continue;
            const args = field(directCall(n, syntax) || null, 'arguments');
            if (!args || args.namedChildren.some((arg, i) => {
                if (['spread_element', 'dictionary_splat', 'list_splat', 'generator_expression'].includes(arg.type)) return true;
                if (i === widenedIndex && !simpleArgument(arg)) return true;
                return i >= cutoff && arg.type !== 'keyword_argument' && !(syntax === 'csharp' && name(arg));
            })) return false;
            calls++;
        }
    }
    return calls > 0;
}

function cppModifier(prior, next, roots) {
    if (next.type !== 'function_definition' || field(next, 'declarator')?.type !== 'function_declarator') return false;
    const fn = field(next, 'declarator');
    // constexpr on a function already implies inline. No signature or
    // linkage change is needed at any use.
    if (next.parent.type === 'translation_unit' &&
        next.namedChildren.some(n => n.type === 'type_qualifier' && n.text === 'constexpr')) {
        const inline = next.namedChildren.filter(n => n.type === 'storage_class_specifier' && n.text === 'inline');
        if (inline.length === 1 && inserted(prior, inline[0]) &&
            roots.every(root => !root.descendantsOfType(['preproc_def', 'preproc_function_def']).length)) return true;
    }
    // noexcept affects the pointer type and expressions inspecting it.
    const spec = fn.namedChildren.find(n => n.type === 'noexcept');
    return spec?.text === 'noexcept' && inserted(prior, spec) && ordinaryFunction(next, 'cpp') &&
        allDirect(roots, next, 'cpp', params(next).namedChildCount);
}

// The parameter's type may also widen in place. Restrict its body uses
// to those whose result type stays fixed across the widening. Looking at
// calls alone misses an unchanged assignment or return *inside* the body.
function tsWidening(prior, next, roots) {
    const old = params(prior).namedChildren, now = params(next).namedChildren;
    if (old.length !== now.length || !now.every(p => simpleParameter(p, 'typescript')) ||
        !field(next, 'return_type')) return false;
    const i = now.findIndex((p, i) => p.text !== old[i].text);
    if (i < 0) return false;
    const before = single(field(old[i], 'type')), after = single(field(now[i], 'type'));
    if (!before || !after || !replaced(before, after)) return false;
    const key = field(now[i], 'pattern').text;
    const refs = next.descendantsOfType(ids).filter(n => n.text === key);
    if (refs.length !== 2 || !sameNode(refs[0], field(now[i], 'pattern'))) return false;
    const use = refs[1].parent;
    if (after.type === 'union_type') {
        // Appending a literal preserves every currently accepted value.
        // Require an equality against an existing literal in a ternary.
        if (after.firstNamedChild.text !== before.text || after.lastNamedChild.type !== 'literal_type' ||
            !plainString(single(after.lastNamedChild)) || before.type !== 'union_type' ||
            use.type !== 'binary_expression' || use.parent.type !== 'ternary_expression' ||
            !sameNode(field(use.parent, 'condition'), use) || field(use, 'operator').text !== '===' ||
            field(use, 'right').type !== 'string' ||
            !before.descendantsOfType('literal_type').some(n => n.text === field(use, 'right').text)) return false;
    } else if (after.type === 'readonly_type') {
        // A map callback taking only the element never receives the array
        // through a typed third parameter. A mutable-only overload or
        // project augmentation would invalidate this comparison.
        const call = use.parent;
        const arrow = single(field(call, 'arguments'));
        if (before.type !== 'array_type' || single(before)?.type !== 'predefined_type' ||
            single(after)?.text !== before.text || use.type !== 'member_expression' ||
            field(use, 'property')?.text !== 'map' || call.type !== 'call_expression' ||
            arrow?.type !== 'arrow_function' || field(arrow, 'parameter')?.type !== 'identifier' ||
            roots.some(root => root.descendantsOfType(['interface_declaration', 'internal_module',
                'class_declaration', 'type_alias_declaration']).length)) return false;
    } else return false;
    return allDirect(roots, next, 'typescript', old.length, i);
}

function rustVisibility(prior, next, roots) {
    // All uses are in the same crate. A public re-export, macro, external
    // module or associated item needs independent reachability evidence.
    const tree = next.tree.rootNode;
    const a = prior.firstNamedChild, b = next.firstNamedChild;
    return roots.length === 1 && next.type === 'function_item' &&
        ['source_file', 'mod_item'].includes(next.parent?.parent?.type || next.parent.type) &&
        a?.type === 'visibility_modifier' && a.text === 'pub' && b?.text === 'pub(crate)' && replaced(a, b) &&
        !tree.descendantsOfType(['use_declaration', 'macro_invocation', 'macro_definition',
            'extern_crate_declaration', 'attribute_item', 'inner_attribute_item']).length &&
        tree.descendantsOfType('mod_item').every(n => field(n, 'body'));
}

// The parsers accept contextual and sometimes even reserved words as
// identifier nodes. Check the language's hard keywords and then forms
// that are specifically forbidden for strict or contextual parameters.
function legalName(syntax, text) {
    if (!plainName(text) || require('./verify').isReservedWord(syntax, text)) return false;
    switch (syntax) {
        case 'typescript':
            return !['arguments', 'eval', 'implements', 'interface', 'package', 'private',
                'protected', 'public'].includes(text);
        case 'python': return text !== '__debug__';
        case 'java': return text !== '_';
        case 'csharp': return !['await', '__arglist', '__makeref', '__reftype', '__refvalue'].includes(text);
        case 'cpp':
            return !['and', 'and_eq', 'bitand', 'bitor', 'char8_t', 'char16_t', 'char32_t',
                'compl', 'concept', 'consteval', 'constinit', 'const_cast', 'co_await', 'co_return',
                'co_yield', 'decltype', 'dynamic_cast', 'not', 'not_eq', 'or', 'or_eq',
                'reinterpret_cast', 'requires', 'static_assert', 'static_cast', 'thread_local',
                'typeid', 'xor', 'xor_eq'].includes(text);
        default: return false;
    }
}

function extension(prior, next, roots, syntax) {
    if (!ordinaryFunction(next, syntax)) return false;
    const change = parameterChange(prior, next, syntax);
    if (!change) return syntax === 'typescript' && tsWidening(prior, next, roots);
    const sum = syntax === 'typescript' && numericSum(prior, next, change);
    if (!sum && !replaced(params(prior), params(next))) return false;
    if (change.extra) {
        const extra = change.extra.text;
        if (!legalName(syntax, extra) || next.descendantsOfType(ids)
            .filter(n => n.text === extra).length !== (sum ? 2 : 1)) return false;
    }
    if (syntax === 'python') {
        // A redefined 'str' or 'int' can reject the literal default.
        for (const tree of roots) {
            if (tree.descendantsOfType('identifier').some(n => ['str', 'int', 'bool'].includes(n.text) &&
                !['type', 'call', 'generic_type'].includes(n.parent.type))) return false;
        }
    }
    return allDirect(roots, next, syntax, change.cutoff);
}

function compatibleHeader(index, prior, next, file, syntax) {
    if (syntax === 'csharp') {
        // Pattern-based invocation (foreach, await, using, etc.) does
        // not supply a literal identifier for a direct-call scan.
        const protocol = langTraits(index.files.get(file)?.language)?.languageProtocolMember;
        if (protocol?.(name(next), { isMember: true }) ||
            ['Dispose', 'DisposeAsync', 'Main', 'Add', 'AppendLiteral', 'AppendFormatted'].includes(name(next))) return false;
    }
    if (syntax === 'go') return require('./go-compatible-header').compatibleHeader(index, prior, next, file);
    if (prior.tree.rootNode.hasError || next.tree.rootNode.hasError || prior.type !== next.type ||
        Math.max(prior.tree.rootNode.endIndex, next.tree.rootNode.endIndex) > 256 * 1024) return false;
    const roots = rootsFor(index, file, syntax, next.tree.rootNode);
    if (!roots) return false;
    if (syntax === 'rust') return rustVisibility(prior, next, roots);
    if (syntax === 'java' && javaModifier(prior, next, roots)) return true;
    if (syntax === 'cpp' && cppModifier(prior, next, roots)) return true;
    return extension(prior, next, roots, syntax);
}

module.exports = { compatibleHeader };
