/**
 * Public names are a module property. A name can be forwarded through
 * multiple modules, and two wildcard paths may reach either the same
 * binding or conflicting ones. Keep a per-query table of origins so a
 * diamond, cycle or later explicit export doesn't depend on traversal order.
 */
'use strict';

const path = require('path');
const { langTraits } = require('../languages');
const { decodeJsSpelling } = require('../languages/static-js');
const { codeUnitCompare } = require('./shared');

function spelling(name) {
    if (!name) return name;
    const quoted = name[0] === '"' || name[0] === "'";
    return decodeJsSpelling(quoted ? name.slice(1, -1) : name, quoted) ?? name;
}

// Linking compares the module's actual key. Keep raw tokens in the IR
// for source edits. A quoted or escaped explicit key still takes priority
// over every star, even if the spelling differs from the imported name.
const linked = new WeakMap();
function moduleExportDetails(entry) {
    const details = entry?.exportDetails;
    if (!details?.length) return details || [];
    if (langTraits(entry.language)?.nameReferenceFamily !== 'js') return details;
    if (linked.has(details)) return linked.get(details);
    let result = details;
    for (let i = 0; i < details.length; i++) {
        const exp = details[i];
        if (!exp || exp.isTypeExport ||
            !['re-export', 'named', 're-export-all'].includes(exp.type)) continue;
        const key = spelling(exp.alias || exp.name);
        // Keep local bindings under their declaration spelling. A
        // re-export, in contrast, refers to another module's public key.
        const name = exp.source ? spelling(exp.name) : exp.name;
        if (!key || !name || key === (exp.alias || exp.name) && name === exp.name) continue;
        if (result === details) result = details.slice();
        result[i] = { ...exp, name, ...(exp.alias || key !== name ? { alias: key } : {}) };
    }
    linked.set(details, result);
    return result;
}

// TS namespace bodies have their own export tables. Compare token
// offsets, since a private namespace and a public homonym can share a
// single line. Only outer intervals are needed for module-level lookup.
const namespaces = new WeakMap();
function inJsNamespace(entry, symbol) {
    let spans = namespaces.get(entry);
    if (!spans) {
        spans = [];
        const assigned = entry.exportDetails?.find(e => e.exportAssignment && !e.namespaceMember)?.name;
        let outerEnd = -1;
        for (const ns of (entry.symbols || []).filter(s => s.type === 'namespace' && s.sourceSpan)
            .sort((a, b) => a.sourceSpan.start - b.sourceSpan.start)) {
            const range = ns.sourceSpan;
            if (range.start >= outerEnd) {
                outerEnd = range.end;
                if (ns.name === assigned) continue;
            }
            if (!spans.length || spans.at(-1).end <= range.start) spans.push(range);
        }
        namespaces.set(entry, spans);
    }
    if (!spans.length || !symbol.sourceSpan) return false;
    const start = symbol.sourceSpan.start;
    let lo = 0, hi = spans.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (spans[mid].start < start) lo = mid + 1;
        else hi = mid;
    }
    return lo > 0 && start < spans[lo - 1].end;
}

function isEsm(entry) {
    if (!entry?.exportDetails || langTraits(entry.language)?.nameReferenceFamily !== 'js') return false;
    if (!entry.exportDetails.length) return !!entry.importDetails?.some(i => i.typeStar);
    return entry.exportDetails.every(e => {
        if (e.type === 're-export-all') {
            // Object spreads in module.exports can also carry this record.
            return !entry.importDetails?.some(i => i.type === 'require' && i.line === e.line && i.module === e.source);
        }
        return e.type === 'named' || e.type === 'default' || e.type === 're-export';
    });
}

function moduleBinding(entry, symbol) {
    return !symbol.className && !symbol.isMethod && symbol.lexicalScopeStartLine == null &&
        !symbol.bodyScopedName && !inJsNamespace(entry, symbol);
}

// Structural search returns declarations at their original names. A
// re-export names another module's binding, never a private homonym here.
// Build one filter for the file, including the assignment form shared
// with the API inventory.
function esmDeclarationFilter(entry) {
    if (!isEsm(entry)) return null;
    const assigned = entry.exportDetails.find(e => e.exportAssignment && !e.namespaceMember)?.name;
    const names = new Set(), aliases = new Set();
    for (const exp of entry.exportDetails) {
        if (exp.source || (exp.namespaceMember && exp.namespaceMember !== assigned)) continue;
        names.add(spelling(exp.name));
        if (exp.type === 'default') aliases.add('default');
        else if (exp.alias) aliases.add(spelling(exp.alias));
    }
    // The IR also gives a captured static method an explicit callable
    // symbol under its exported alias. It has no local binding there.
    return symbol => moduleBinding(entry, symbol) &&
        (symbol.exportedAlias ? aliases.has(spelling(symbol.name)) :
            names.has(spelling(symbol.name)) || (entry.parseRecovery && symbol.modifiers?.includes('export')));
}

function erasedType(symbol) {
    return symbol.type === 'interface' || symbol.type === 'type';
}

function collect(index, entry, eligible) {
    const declarations = new Map(), imports = new Map();
    for (const sym of entry.symbols) {
        if (sym.exportedAlias || !moduleBinding(entry, sym)) continue;
        const name = spelling(sym.name);
        if (!declarations.has(name)) declarations.set(name, []);
        declarations.get(name).push(sym);
    }
    // A captured static method has both a state record and a callable
    // record at the same declaration. Show its signature only once.
    for (const [name, defs] of declarations) {
        if (defs.length < 2) continue;
        const captured = defs.find(d => d.callableAlias);
        if (captured) declarations.set(name, defs.filter(d => d.type !== 'state' || d.startLine !== captured.startLine));
    }
    for (const imp of entry.importBindings || []) {
        if (imp.isReExport) continue; // a forwarder introduces no local binding
        const name = spelling(imp.alias || imp.name);
        imports.set(name, imports.has(name) ? null : imp);
    }
    const explicit = new Map(), stars = [], members = new Map();
    let open = false;
    // TypeScript's export assignment exposes the merged namespace's
    // members. An ordinary default export exposes only the default.
    const assigned = entry.exportDetails.find(e => e.exportAssignment && !e.namespaceMember)?.name;
    // The TS grammar reports an error on the type keyword in a star.
    // Its exact, validated token sequence lives on the import edge only.
    const recovered = entry.importDetails?.filter(i => i.typeStar);
    const details = recovered?.length ? entry.exportDetails.concat(recovered.map(i => ({
        type: 're-export-all', name: '*', source: i.module, line: i.line, isTypeExport: true,
        ...(i.typeStar !== true && { alias: i.typeStar }),
    }))).sort((a, b) => a.line - b.line) : entry.exportDetails;
    for (const [order, exp] of details.entries()) {
        if (exp.namespaceMember && exp.namespaceMember !== assigned) continue;
        const local = spelling(exp.name);
        const symbols = !exp.source && declarations.get(local);
        const key = exp.type === 'default' ? 'default' :
            !exp.alias && symbols?.[0]?.type === 'namespace' ? local.split('.')[0] : spelling(exp.alias || exp.name);
        const binding = !exp.source && !symbols && imports.get(local);
        const spec = exp.source || binding?.module;
        const rel = spec && entry.moduleResolved?.[spec];
        const source = typeof rel === 'string' && index.files.get(path.resolve(index.root, rel));
        const edge = { exp, source, spec, order, typeOnly: !!(exp.isTypeExport || binding?.typeOnly ||
            (symbols?.length && symbols.every(erasedType))) };
        if (exp.type === 're-export-all' && !exp.alias) {
            if (source && eligible(source)) stars.push(edge);
            else open = true;
            continue;
        }
        // A type declaration can merge with an exported value. Keep
        // both signatures but let the value establish runtime visibility
        // regardless of the declaration order (fix #995).
        if (explicit.has(key)) {
            if (!explicit.get(key).typeOnly || edge.typeOnly) continue;
            members.delete(key);
        }
        const namespace = exp.type === 're-export-all' || binding?.kind === 'namespace';
        const imported = namespace ? '*' : binding?.kind === 'default' ? 'default' : binding ? spelling(binding.name) : local;
        const route = { ...edge, imported, local, key };
        explicit.set(key, route);
        if (source && !namespace && eligible(source)) {
            // Severe parser recovery can erase an export clause while
            // preserving declarations. Keep the barrel's explicit public
            // name without guessing the missing provider's signature.
            if (!source.parseRecovery || source.importDetails?.some(i => i.typeStar) || source.exportDetails.some(d =>
                (d.type === 'default' ? 'default' : spelling(d.alias || d.name)) === imported)) continue;
        }
        // A reference to an external module can still name an explicit
        // export, but gives no evidence for a local callable signature.
        // A namespace declaration supplies its own binding. A second
        // barrel declaring the same namespace still conflicts at a star.
        const id = namespace ? entry.relativePath + '\0' + key :
            source ? source.relativePath : spec ? entry.relativePath + '\0' + spec : entry.relativePath;
        const origin = { id: id + '\0' + imported, namespace, symbols: symbols || [], exp, imported, spec };
        members.set(key, { origin, route, typeOnly: route.typeOnly });
    }
    if (entry.parseRecovery) {
        // The parser separately recovers complete declaration fragments
        // in an error tree. Use only a recorded export modifier here.
        for (const [local, symbols] of declarations) {
            const exported = symbols.filter(s => s.modifiers?.includes('export'));
            if (!exported.length) continue;
            const def = exported[0];
            const type = def.modifiers.includes('default') ? 'default' : 'named';
            const key = type === 'default' ? 'default' : local;
            if (explicit.has(key)) continue;
            const exp = { name: local, type, line: def.startLine };
            const route = { exp, imported: local, local, key };
            explicit.set(key, route);
            members.set(key, { origin: { id: entry.relativePath + '\0' + local, symbols: exported, exp }, route });
        }
    }
    return { entry, explicit, stars, members, consumers: [], open };
}

function rows(index, table) {
    const result = [];
    const ambiguous = [];
    for (const [key, binding] of table.members) {
        const link = table.emitted?.has(key) ? table.emitted.get(key) : binding;
        if (!link) {
            ambiguous.push(key);
            continue;
        }
        const { origin, route } = link;
        const { source, spec, exp } = route;
        const isDefault = key === 'default';
        const name = exp.type === 'default' ? route.local : key;
        const original = route.imported;
        const common = {
            name, file: table.entry.relativePath,
            ...(original && name !== original && original !== '*' && { sourceName: original }),
            ...(spec && { reExportedFrom: source?.relativePath || spec }),
            ...(isDefault && { isDefault: true }),
            ...(link.typeOnly && { isTypeExport: true }),
        };
        for (const sym of origin.symbols.length ? origin.symbols : [null]) {
            const local = sym && !spec && !exp.alias;
            const variable = origin.exp.isVariable && (!sym || sym.type === 'state');
            let signature, type = sym?.type || 'variable';
            if (origin.namespace) {
                type = 'namespace';
                signature = 'export * as ' + name;
            } else if (variable) {
                type = 'variable';
                const annotation = origin.exp.typeAnnotation;
                signature = origin.exp.declKind + ' ' + name + (annotation ? ': ' + annotation : '');
            } else if (sym) {
                signature = index.formatSignature({ ...sym, name, modifiers: isDefault ? sym.modifiers :
                    sym.modifiers?.filter(m => m !== 'default') });
            } else if (origin.spec) {
                type = 're-export';
                signature = `re-export ${name} from '${spec}'`;
            } else {
                signature = isDefault && name !== 'default' ? 'export default ' + name : 'export ' + name;
            }
            result.push({
                ...common, type,
                ...(sym && erasedType(sym) && { isTypeExport: true }),
                startLine: local ? sym.startLine : exp.line,
                endLine: local ? sym.endLine : exp.line,
                params: sym?.params,
                returnType: variable ? origin.exp.typeAnnotation || null : sym?.returnType,
                signature,
            });
        }
    }
    if (ambiguous.length || table.open) {
        Object.defineProperty(result, 'apiInfo', { value: {
            ...(table.open && { incompleteStarFiles: 1 }),
            ...(ambiguous.length && {
                ambiguousExports: ambiguous.length,
                ambiguousSamples: ambiguous.sort(codeUnitCompare).slice(0, 3)
                    .map(name => ({ file: table.entry.relativePath, name })),
            }),
        } });
    }
    return result.sort((a, b) => a.startLine - b.startLine || codeUnitCompare(a.name, b.name));
}

// A type-only explicit binding hides a star for type checking, but
// the emitted JS still contains that star (#996). Keep values apart:
// a downstream named re-export of the binding is erased, while a
// downstream wildcard copies the value. Only compute these for api.
function emittedStars(tables, pending) {
    const queue = [];
    function offer(table, name, route, link) {
        if (route.typeOnly || route.imported != null || name === 'default' ||
            !table.members.get(name)?.typeOnly || link?.typeOnly) return;
        const emitted = table.emitted ||= new Map();
        const current = emitted.get(name);
        if (current === null) return;
        if (link && current?.origin.id === link.origin.id) {
            if (route.order < current.route.order) current.route = route;
            return;
        }
        emitted.set(name, current || !link ? null : { origin: link.origin, route });
        queue.push([table, name]);
    }
    for (const table of pending) {
        for (const star of table.stars) {
            if (star.typeOnly) continue;
            const provider = tables.get(star.source);
            // Seed shadows here and also consume values discovered by
            // earlier lookups in the same project-wide listing.
            for (const key of table.explicit.keys()) {
                if (table.members.get(key)?.typeOnly && provider.members.has(key)) {
                    offer(table, key, star, provider.members.get(key));
                }
            }
            if (provider.emitted) {
                for (const [key, link] of provider.emitted) offer(table, key, star, link);
            }
        }
    }
    for (const [table, name] of queue) {
        for (const sub of table.consumers) offer(sub.table, name, sub.route, table.emitted.get(name));
    }
}

// Propagate only changed bindings. A key progresses from absent to
// one origin to ambiguous, never back. Thus even a cycle of stars
// terminates without a depth cutoff. Already completed providers can
// supply later queries in the same project listing without recomputing.
function esmTables(index, includeRuntime = false) {
    const tables = new Map();
    const kinds = new Map();
    const eligible = file => {
        if (!kinds.has(file)) kinds.set(file, isEsm(file));
        return kinds.get(file);
    };
    return entry => {
        if (!eligible(entry)) return null;
        if (tables.has(entry)) return tables.get(entry);
        const pending = [], queue = [];
        function add(file) {
            if (!tables.has(file)) {
                const table = collect(index, file, eligible);
                tables.set(file, table);
                pending.push(table);
            }
            return tables.get(file);
        }
        const root = add(entry);
        function offer(table, name, route, link) {
            if (route.imported == null && (name === 'default' || table.explicit.has(name))) return;
            const current = table.members.get(name);
            if (current === null) return;
            const typeOnly = !!(route.typeOnly || link?.typeOnly);
            if (link && current?.origin.id === link.origin.id) {
                // Equal origins may arrive via different statements on
                // the same line. A second path may expose the runtime
                // binding as well. This upgrade propagates once per name.
                if (current.typeOnly && !typeOnly) {
                    current.typeOnly = false;
                    current.route = route;
                    queue.push([table, name]);
                } else if (!!current.typeOnly === typeOnly && route.order < current.route.order) current.route = route;
                return;
            }
            table.members.set(name, !link || current ? null : { origin: link.origin, route, typeOnly });
            queue.push([table, name]);
        }
        for (const table of pending) {
            for (const route of [...table.explicit.values(), ...table.stars]) {
                if (!route.source || route.imported && table.members.has(route.key)) continue;
                if (!eligible(route.source)) continue;
                const provider = add(route.source);
                provider.consumers.push({ table, route });
                if (route.imported != null) {
                    if (provider.members.has(route.imported)) {
                        offer(table, route.key, route, provider.members.get(route.imported));
                    }
                } else {
                    for (const [name, link] of provider.members) offer(table, name, route, link);
                }
            }
        }
        for (const [table, name] of queue) {
            for (const sub of table.consumers) {
                if (sub.route.imported == null || sub.route.imported === name) {
                    offer(sub.table, sub.route.key ?? name, sub.route, table.members.get(name));
                }
            }
        }
        // A missing wildcard provider also limits the claims of parents
        // that forward its inventory. Explicit forwards have fixed names.
        const open = pending.filter(t => t.open || t.stars.some(s => tables.get(s.source).open));
        for (const table of open) {
            table.open = true;
            for (const sub of table.consumers) {
                if (!sub.table.open && sub.route.imported == null) {
                    sub.table.open = true;
                    open.push(sub.table);
                }
            }
        }
        if (includeRuntime) emittedStars(tables, pending);
        return root;
    };
}

function esmApi(index) {
    const lookup = esmTables(index, true);
    return entry => {
        const table = lookup(entry);
        return table ? rows(index, table) : null;
    };
}

module.exports = { esmApi, esmTables, esmSpelling: spelling, moduleExportDetails, inJsNamespace, esmDeclarationFilter };
