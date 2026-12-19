'use strict';

const flat = symbol => symbol.name + '\0' + (symbol.className || '');
const ordinary = { before: flat, after: flat };
const declaration = node => ['function_definition', 'function_declaration', 'generator_function_declaration'].includes(node?.type);

// Scope evidence for a direct, named local of a named module-level
// function. A nested class, callback or conditional block is not this
// shape. A Python global/nonlocal can bind outside its written owner.
function ownerOf(root, child, names) {
    const span = child.sourceSpan;
    if (!span) return;
    const node = root.namedDescendantForIndex(span.start, span.end);
    if (!node || node.startIndex !== span.start || node.endIndex !== span.end) return;
    const fn = node.type === 'decorated_definition' ? node.childForFieldName('definition') : node;
    if (!declaration(fn) || fn.childForFieldName('name')?.text !== child.name) return;
    const parent = node.parent?.parent;
    if (!declaration(parent) || !['block', 'statement_block'].includes(node.parent.type)) return;
    const outer = ['decorated_definition', 'export_statement'].includes(parent.parent?.type) ? parent.parent : parent;
    if (!['module', 'program'].includes(outer.parent?.type)) return;
    const name = parent.childForFieldName('name')?.text;
    if (!name || name.includes('\\') || names.get(name)?.length !== 1) return;
    // The local reach used by check starts at the body. A parameter
    // declared on a preceding line can already own this spelling.
    const params = parent.childForFieldName('parameters');
    if (!params || params.text.includes('\\') ||
        params.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern'])
            .some(n => n.text.normalize('NFKC') === child.name.normalize('NFKC'))) return;
    if (parent.type === 'function_definition' &&
        parent.descendantsOfType(['global_statement', 'nonlocal_statement']).length) return;
    return name;
}

// A base line, the surviving text and the contract must all refer to
// the same declaration. Refine the name only if *every* occurrence on
// both sides has an unambiguous owner. Never guess from shifted lines.
function callableScopes(traits, before, after, readRoots, isCallable) {
    if (traits?.typeSystem !== 'structural' || !before || !after) return ordinary;
    const byName = symbols => {
        const names = new Map();
        for (const s of symbols) {
            if (s.className || !isCallable(s)) continue;
            if (!names.has(s.name)) names.set(s.name, []);
            names.get(s.name).push(s);
        }
        return names;
    };
    const a = byName(before), b = byName(after);
    const candidates = [...a.keys()].filter(name => b.has(name) && !name.includes('\\') &&
        [...a.get(name), ...b.get(name)].every(s => s.indent > 0 || s.lexicalScopeStartLine != null));
    if (!candidates.length) return ordinary;
    const [left, right] = readRoots();
    if (!left || !right || left.hasError || right.hasError) return ordinary;
    const owners = (root, names) => {
        const known = new Map();
        for (const name of candidates) {
            const rows = new Set(), keys = new Map(), seen = new Set();
            for (const symbol of names.get(name)) {
                const owner = ownerOf(root, symbol, names);
                // A rename of the outer function alone must not invent
                // a deletion inside its unchanged body.
                if (!owner || b.get(owner)?.length !== 1 || seen.has(owner) || rows.has(symbol.startLine)) break;
                rows.add(symbol.startLine);
                seen.add(owner);
                keys.set(symbol.sourceSpan.start, owner);
            }
            if (keys.size === names.get(name).length) known.set(name, keys);
        }
        return known;
    };
    const old = owners(left, a), now = owners(right, b);
    const key = map => s => {
        const owner = !s.className && old.has(s.name) && now.has(s.name) && map.get(s.name).get(s.sourceSpan?.start);
        return owner ? flat(s) + '\0' + owner : flat(s);
    };
    return { before: key(old), after: key(now), scoped: name => old.has(name) && now.has(name) };
}

module.exports = { callableScopes };
