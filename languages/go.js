/**
 * languages/go.js - Tree-sitter based Go parsing
 *
 * Handles: function declarations, method declarations (with receivers),
 * struct/interface types, and const/var declarations.
 */

const { ReceiverTypeMap, typeOrigin } = require('./type-evidence');
const { referenceScope, scopeFields } = require('./lexical-scope');


const {
    traverseTree,
    nodeTextWithoutComments,
    traverseTreeCached,
    nodeToLocation,
    parseStructuredParams,
    extractGoDocstring,
    visitNameNodes,
    sameNode,
    parseErrorRegions,
    cachedNodeRange,
    goPathPackageName,
    isGoExportedName,
} = require('./utils');
const { PARSE_OPTIONS, safeParse } = require('./index');

function parseTree(parser, code) {
    return safeParse(parser, code, undefined, PARSE_OPTIONS);
}

// Go inserts a semicolon at EOF. Without a trailing newline the grammar
// can lose the final grouped declaration, leaving only bare specs under
// ERROR. Recover the declaration but retain the parse warning: a second
// parse alone cannot certify valid automatic semicolon placement.
function recoverGoDeclarations(tree, source, reparse) {
    if (source.endsWith('\n')) return null;
    const damaged = tree.rootNode.namedChildren.findLast(n => n.type !== 'comment');
    if (damaged?.type !== 'ERROR') return null;
    const candidate = reparse(source + '\n');
    if (!candidate?.rootNode.hasError) return null;
    const group = candidate.rootNode.namedChildren.findLast(n => n.type !== 'comment');
    if (!group || !['var_declaration', 'const_declaration', 'type_declaration'].includes(group.type) ||
        group.startIndex !== damaged.startIndex || group.endIndex !== damaged.endIndex ||
        group.descendantsOfType('ERROR').length) return null;
    return candidate;
}

/**
 * Extract return type from Go function/method
 */
function extractReturnType(node) {
    const resultNode = node.childForFieldName('result');
    if (resultNode) {
        return nodeTextWithoutComments(resultNode).trim() || null;
    }
    return null;
}

/** Compiler-declared result of a returned function type, if any. */
function extractReturnedFunctionResult(node) {
    const resultNode = node.childForFieldName('result');
    if (resultNode?.type !== 'function_type') return null;
    const innerResult = resultNode.childForFieldName('result');
    return nodeTextWithoutComments(innerResult).trim() || null;
}

/**
 * Extract Go parameters
 */
function extractGoParams(paramsNode) {
    // Distinguish "we have no node" (genuinely unknown) from "node is empty".
    // Returning '...' for empty parens conflated zero-param functions with
    // unknown signatures in JSON output (fix #238; the shared
    // utils.extractParams already had this fix).
    if (!paramsNode) return '...';
    const text = nodeTextWithoutComments(paramsNode);
    return text.replace(/^\(|\)$/g, '').trim();
}

/**
 * Extract receiver from method declaration
 */
function extractReceiver(receiverNode) {
    if (!receiverNode) return null;
    // receiverNode is a parameter_list: (r *Router)
    // Find the parameter_declaration child
    const param = receiverNode.namedChildren.find(c => c.type === 'parameter_declaration');
    if (!param) return receiverNode.text.replace(/^\(|\)$/g, '').trim().replace(/\[.*\]$/, '');
    // The type is the last named child (name is first for named receivers)
    const typeNode = param.namedChildren[param.namedChildren.length - 1];
    if (!typeNode) return null;
    // Strip generic type parameters: `(p *Pair[K, V])` receives on the TYPE
    // Pair — the bracket spelling made fn Pair.First/--class-name/
    // findMethodsForType all miss (fix #248; Rust/Java already normalize,
    // and a Go receiver type is a defined type, never a slice/map literal).
    return typeNode.text.replace(/\[.*\]$/, '');
}

// --- Single-pass helpers: extracted from find* callbacks ---

/**
 * Process a node for function extraction (single-pass helper)
 * Returns true if node was matched, false otherwise
 */
function _processFunction(node, functions, processedRanges, lines) {
    // Package-level function-valued variables are callable symbols with a
    // compiler-declared signature (`var DefaultLogger func(next
    // http.Handler) http.Handler`). Indexing them as functions lets return
    // flow type the result and prevents downstream interface calls from
    // falling into global same-name guesses. Local function variables remain
    // lexical values and are handled by call-site shadowing instead.
    if (node.type === 'var_spec') {
        const container = node.parent?.type === 'var_spec_list' ? node.parent?.parent : node.parent;
        const isPackageLevel = container?.type === 'var_declaration' &&
            container.parent?.type === 'source_file';
        const typeNode = node.childForFieldName('type');
        if (!isPackageLevel || typeNode?.type !== 'function_type') return false;
        const rangeKey = `${node.startIndex}-${node.endIndex}`;
        if (processedRanges.has(rangeKey)) return false;
        processedRanges.add(rangeKey);
        const paramsNode = typeNode.childForFieldName('parameters');
        const resultNode = typeNode.childForFieldName('result');
        const names = [];
        for (let i = 0; i < node.namedChildCount; i++) {
            const child = node.namedChild(i);
            if (child.type === 'identifier') names.push(child);
        }
        const { startLine, endLine, indent, sourceSpan } = nodeToLocation(node, lines);
        for (const nameNode of names) {
            const isExported = isGoExportedName(nameNode.text);
            functions.push({
                name: nameNode.text,
                params: extractGoParams(paramsNode),
                paramsStructured: parseStructuredParams(paramsNode, 'go'),
                startLine,
                endLine,
                sourceSpan,
                indent,
                modifiers: isExported ? ['export'] : [],
                isFunctionVariable: true,
                ...(resultNode && { returnType: nodeTextWithoutComments(resultNode).trim() || null }),
            });
        }
        return true;
    }

    if (node.type === 'function_declaration') {
        const rangeKey = `${node.startIndex}-${node.endIndex}`;
        if (processedRanges.has(rangeKey)) return false;
        processedRanges.add(rangeKey);

        const nameNode = node.childForFieldName('name');
        const paramsNode = node.childForFieldName('parameters');

        if (nameNode) {
            const { startLine, endLine, indent, sourceSpan } = nodeToLocation(node, lines);
            const returnType = extractReturnType(node);
            const returnedFunctionResult = extractReturnedFunctionResult(node);
            const docstring = extractGoDocstring(lines, startLine);
            const typeParams = extractTypeParams(node);
            const isExported = isGoExportedName(nameNode.text);

            functions.push({
                name: nameNode.text,
                params: extractGoParams(paramsNode),
                paramsStructured: parseStructuredParams(paramsNode, 'go'),
                startLine,
                endLine,
                sourceSpan,
                indent,
                modifiers: isExported ? ['export'] : [],
                ...(returnType && { returnType }),
                ...(returnedFunctionResult && { returnedFunctionResult }),
                ...(docstring && { docstring }),
                ...(typeParams && { generics: typeParams })
            });
        }
        return true;
    }

    if (node.type === 'method_declaration') {
        const rangeKey = `${node.startIndex}-${node.endIndex}`;
        if (processedRanges.has(rangeKey)) return false;
        processedRanges.add(rangeKey);

        const nameNode = node.childForFieldName('name');
        const paramsNode = node.childForFieldName('parameters');
        const receiverNode = node.childForFieldName('receiver');

        if (nameNode) {
            const { startLine, endLine, indent, sourceSpan } = nodeToLocation(node, lines);
            const receiver = extractReceiver(receiverNode);
            const returnType = extractReturnType(node);
            const returnedFunctionResult = extractReturnedFunctionResult(node);
            const docstring = extractGoDocstring(lines, startLine);
            const isExported = isGoExportedName(nameNode.text);

            functions.push({
                name: nameNode.text,
                params: extractGoParams(paramsNode),
                paramsStructured: parseStructuredParams(paramsNode, 'go'),
                startLine,
                endLine,
                sourceSpan,
                indent,
                isMethod: true,
                receiver,
                modifiers: isExported ? ['export'] : [],
                ...(returnType && { returnType }),
                ...(returnedFunctionResult && { returnedFunctionResult }),
                ...(docstring && { docstring })
            });
        }
        return true;
    }

    return false;
}

/**
 * Process a node for type/class extraction (single-pass helper)
 * Returns true if node was matched, false otherwise
 */
const goBindingFactsByTree = new WeakMap();

/**
 * Declarations and assignments of each name inside one top-level function
 * or method, nested func literals included (fix #381). A one-hop alias needs
 * exactly one declaration and no assignment of the name.
 */
function goBindingFacts(fnNode) {
    let byId = goBindingFactsByTree.get(fnNode.tree);
    if (!byId) { byId = new Map(); goBindingFactsByTree.set(fnNode.tree, byId); }
    let facts = byId.get(fnNode.id);
    if (facts) return facts;
    facts = { declared: new Map(), assigned: new Set() };
    const declare = node => {
        if (node?.type === 'identifier' || node?.type === 'type_identifier') {
            facts.declared.set(node.text, (facts.declared.get(node.text) || 0) + 1);
        } else if (node?.type === 'expression_list') {
            for (const child of node.namedChildren) declare(child);
        }
    };
    const write = node => {
        if (node?.type === 'expression_list') {
            for (const child of node.namedChildren) write(child);
            return;
        }
        while (node?.type === 'parenthesized_expression') node = node.namedChild(0);
        if (node?.type === 'identifier') facts.assigned.add(node.text);
    };
    const record = (child) => {
        if (child.type === 'parameter_declaration' || child.type === 'variadic_parameter_declaration' ||
            child.type === 'var_spec' || child.type === 'const_spec' ||
            child.type === 'type_spec' || child.type === 'type_alias') {
            for (const name of child.childrenForFieldName('name')) declare(name);
        } else if (child.type === 'short_var_declaration' || child.type === 'range_clause' ||
            child.type === 'receive_statement') {
            const left = child.childForFieldName('left');
            if (child.type === 'short_var_declaration' || child.children.some(token => token.type === ':=')) declare(left);
            else write(left);
        } else if (child.type === 'type_switch_statement') {
            declare(child.childForFieldName('alias'));
        } else if (child.type === 'assignment_statement') {
            write(child.childForFieldName('left'));
        } else if (child.type === 'inc_statement' || child.type === 'dec_statement') {
            write(child.namedChild(0));
        } else if (child.type === 'unary_expression' && child.child(0)?.type === '&') {
            // `&c` may be written through; not a stable alias.
            write(child.namedChild(0));
        }
    };
    // Every named descendant, from the flat node list when one is cached
    // (fix #388); the facts are counts and sets, so visit order is free.
    const range = cachedNodeRange(fnNode);
    if (range) {
        const { nodes, subtreeEnds, index } = range;
        for (let i = index + 1, end = subtreeEnds[index]; i < end; i++) record(nodes[i]);
    } else {
        const walk = (node) => {
            for (const child of node.namedChildren) {
                record(child);
                walk(child);
            }
        };
        walk(fnNode);
    }
    byId.set(fnNode.id, facts);
    return facts;
}

function goOuterFunction(node) {
    let outer = null;
    for (let parent = node?.parent; parent; parent = parent.parent) {
        if (parent.type === 'function_declaration' || parent.type === 'method_declaration') outer = parent;
    }
    return outer;
}

/**
 * A stable selector (`c := s.config`, fix #381) or a package name copied
 * into a local (`f := Work; f()`). The use must follow its sole declaration
 * in an enclosing block, and no write or address escape may change it.
 */
function goStableAlias(identNode, valueType) {
    const fnNode = goOuterFunction(identNode);
    if (!fnNode) return null;
    const name = identNode.text;
    const facts = goBindingFacts(fnNode);
    if (facts.declared.get(name) !== 1 || facts.assigned.has(name)) return null;
    // Look for the initializer in an enclosing block, before this use.
    for (let block = identNode.parent; block && block.id !== fnNode.id; block = block.parent) {
        if (block.type !== 'block' && block.type !== 'statement_list') continue;
        for (const stmt of block.namedChildren) {
            if (stmt.endIndex > identNode.startIndex) break;
            let specs;
            if (stmt.type === 'short_var_declaration') specs = [stmt];
            else if (valueType === 'identifier' && stmt.type === 'var_declaration') {
                specs = goVarSpecs(stmt);
            } else continue;
            for (const spec of specs) {
                const short = spec.type === 'short_var_declaration';
                const lefts = short ? spec.childForFieldName('left')?.namedChildren.filter(child => child.type !== 'comment') || []
                    : spec.childrenForFieldName('name');
                const rights = spec.childForFieldName(short ? 'right' : 'value')?.namedChildren.filter(child => child.type !== 'comment') || [];
                const at = lefts.findIndex(n => n.type === 'identifier' && n.text === name);
                if (at < 0) continue;
                if (lefts.length !== rights.length) return null;
                const value = rights[at];
                if (value?.type !== valueType) return null;
                if (valueType === 'identifier') return facts.declared.has(value.text) ? null : value;
                const root = value.childForFieldName('operand');
                if (root?.type !== 'identifier' || root.text === name ||
                    facts.assigned.has(root.text) || (facts.declared.get(root.text) || 0) > 1) return null;
                return value;
            }
        }
    }
    return null;
}

/**
 * A type declared inside a function body is in scope from its declaration to
 * the end of the enclosing block (fix #378): `type testCase struct{...}` in one
 * test function never names the package-level testCase used elsewhere.
 */
function goLocalScope(node) {
    for (let parent = node.parent; parent; parent = parent.parent) {
        if (parent.type === 'source_file') return null;
        if (parent.type === 'block') {
            return {
                lexicalScopeStartLine: node.startPosition.row + 1,
                lexicalScopeEndLine: parent.endPosition.row + 1,
            };
        }
    }
    return null;
}

function _processClass(node, types, processedRanges, lines) {
    if (node.type !== 'type_declaration') return false;
    const localScope = goLocalScope(node);

    const rangeKey = `${node.startIndex}-${node.endIndex}`;
    if (processedRanges.has(rangeKey)) return false;
    processedRanges.add(rangeKey);

    for (let i = 0; i < node.namedChildCount; i++) {
        const spec = node.namedChild(i);
        if (spec.type === 'type_spec') {
            const nameNode = spec.childForFieldName('name');
            const typeNode = spec.childForFieldName('type');

            if (nameNode && typeNode) {
                const { startLine, endLine, sourceSpan } = nodeToLocation(node, lines);
                const name = nameNode.text;
                const docstring = extractGoDocstring(lines, startLine);
                const typeParams = extractTypeParams(spec);

                let typeKind = 'type';
                if (typeNode.type === 'struct_type') {
                    typeKind = 'struct';
                } else if (typeNode.type === 'interface_type') {
                    typeKind = 'interface';
                }

                const isExported = !localScope && isGoExportedName(name);

                const members = typeKind === 'struct' ? extractStructFields(typeNode, lines)
                    : typeKind === 'interface' ? extractInterfaceMembers(typeNode, lines)
                    : [];

                if (localScope) {
                    for (const member of members) Object.assign(member, localScope);
                }

                const embeddedBases = members
                    .filter(m => m.embedded)
                    // The inheritance graph is keyed by project type names.
                    // Keep the historical bare name here so promoted methods
                    // remain connected; the field symbol separately retains
                    // the qualified authored type (`io.Reader`) for consumers
                    // which must distinguish an open external method set.
                    .map(m => m.name);

                // A spec of a grouped `type ( ... )` declaration names its
                // type on its own line (fix #386).
                const nameLine = nameNode.startPosition.row + 1;
                types.push({
                    name,
                    startLine,
                    endLine,
                    sourceSpan,
                    ...(nameLine !== startLine && { nameLine }),
                    type: typeKind,
                    members,
                    modifiers: isExported ? ['export'] : [],
                    ...(docstring && { docstring }),
                    ...(typeParams && { generics: typeParams }),
                    ...(embeddedBases.length > 0 && { extends: embeddedBases.join(', ') }),
                    ...localScope,
                });
            }
        } else if (spec.type === 'type_alias') {
            // `type A = B` — A IS B (compiler identity, methods carry over;
            // unlike `type A B` defined types, which get NO methods from B).
            // Record the aliased base so callers can treat A-qualified
            // receivers as B (fix #208).
            const nameNode = spec.childForFieldName('name');
            const typeNode = spec.childForFieldName('type');
            if (nameNode && typeNode) {
                // `type IntFlag = FlagBase[int, ...]` instantiates a generic
                // base: the alias is that instantiation, whose method set is
                // the base's (fix #378).
                const aliased = typeNode.type === 'generic_type'
                    ? typeNode.childForFieldName('type') : typeNode;
                const aliasOf = aliased?.type === 'type_identifier' ? aliased.text
                    : aliased?.type === 'qualified_type' ? aliased.childForFieldName('name')?.text
                    : null;
                // `type X = pkg.Base` is pkg's Base, never a same-named
                // type of another package (fix #378).
                const aliasQualifier = aliased?.type === 'qualified_type'
                    ? aliased.childForFieldName('package')?.text : null;
                const { startLine, endLine, sourceSpan } = nodeToLocation(node, lines);
                const nameLine = nameNode.startPosition.row + 1;
                types.push({
                    name: nameNode.text,
                    startLine,
                    endLine,
                    sourceSpan,
                    ...(nameLine !== startLine && { nameLine }),
                    type: 'type',
                    members: [],
                    modifiers: !localScope && isGoExportedName(nameNode.text) ? ['export'] : [],
                    ...(aliasOf && { aliasOf }),
                    ...(aliasOf && aliasQualifier && { aliasQualifier }),
                    ...localScope,
                });
            }
        }
    }
    return true;
}

// A grouped declaration can bind multiple names per specification.
// tree-sitter nests grouped vars under var_spec_list, unlike constants.
function goValueSpecs(declaration) {
    return declaration.type === 'var_declaration' ? goVarSpecs(declaration)
        : declaration.namedChildren.filter(spec => spec.type === 'const_spec');
}

function _processState(node, objects, lines) {
    if (node.type !== 'const_declaration' && node.type !== 'var_declaration') return false;
    const isConst = node.type === 'const_declaration';
    if (node.parent?.type === 'source_file') {
        for (const spec of goValueSpecs(node)) {
            for (const name of spec.childrenForFieldName('name')) {
                if (name.type !== 'identifier' || name.text === '_') continue;
                objects.push({ name: name.text, startLine: name.startPosition.row + 1,
                    endLine: spec.endPosition.row + 1, ...(isConst && { isConst }) });
            }
        }
        return true;
    }

    // Retain the local state records used for navigation. Capitalization
    // inside a block never creates a package binding. Keep exact scope even
    // when a shadow and its package declaration are on the same line.
    const scope = goLocalScope(node);
    for (const spec of node.namedChildren) {
        if (spec.type !== 'const_spec' && spec.type !== 'var_spec') continue;
        const name = spec.childForFieldName('name')?.text;
        if (!isGoExportedName(name)) continue;
        const { startLine, endLine, sourceSpan } = nodeToLocation(spec, lines);
        objects.push({ name, startLine, endLine, sourceSpan, ...(isConst && { isConst }), ...scope });
    }
    return true;
}

// --- End single-pass helpers ---

/**
 * Find all functions in Go code using tree-sitter
 */
function findFunctions(code, parser) {
    const tree = parseTree(parser, code);
    const lines = code.split('\n');
    const functions = [];
    const processedRanges = new Set();
    traverseTreeCached(tree.rootNode, (node) => {
        _processFunction(node, functions, processedRanges, lines);
        return true;
    });
    functions.sort((a, b) => a.startLine - b.startLine);
    return functions;
}

/**
 * Extract type parameters (generics) from function/type
 */
function extractTypeParams(node) {
    const typeParamsNode = node.childForFieldName('type_parameters');
    if (typeParamsNode) {
        return typeParamsNode.text;
    }
    return null;
}

/**
 * Find all types (structs, interfaces) in Go code using tree-sitter
 */
function findClasses(code, parser) {
    const tree = parseTree(parser, code);
    const lines = code.split('\n');
    const types = [];
    const processedRanges = new Set();
    traverseTreeCached(tree.rootNode, (node) => {
        _processClass(node, types, processedRanges, lines);
        return true;
    });
    types.sort((a, b) => a.startLine - b.startLine);
    return types;
}

/**
 * Extract struct fields
 */
function extractStructFields(structNode, codeOrLines) {
    const fields = [];
    // struct_type contains a field_declaration_list child (not a 'body' field)
    let fieldListNode = structNode.childForFieldName('body');
    if (!fieldListNode) {
        for (let i = 0; i < structNode.namedChildCount; i++) {
            if (structNode.namedChild(i).type === 'field_declaration_list') {
                fieldListNode = structNode.namedChild(i);
                break;
            }
        }
    }
    if (!fieldListNode) fieldListNode = structNode;

    for (let i = 0; i < fieldListNode.namedChildCount; i++) {
        const field = fieldListNode.namedChild(i);
        if (field.type === 'field_declaration') {
            const { startLine, endLine, sourceSpan } = nodeToLocation(field, codeOrLines);
            const nameNodes = field.childrenForFieldName('name');
            const typeNode = field.childForFieldName('type');

            if (nameNodes.length > 0) {
                // `Keys, Values []string` declares every name (fix #430).
                for (const nameNode of nameNodes) {
                    fields.push({
                        name: nameNode.text,
                        startLine,
                        endLine,
                        sourceSpan,
                        memberType: 'field',
                        ...(typeNode && { fieldType: typeNode.text })
                    });
                }
            } else if (typeNode) {
                // Embedded field: has type but no name (e.g., `Base` in `type Child struct { Base; Name string }`)
                // Use the type name as the field name
                let embeddedName = typeNode.text;
                // Strip pointer prefix: *Base → Base
                if (embeddedName.startsWith('*')) embeddedName = embeddedName.slice(1);
                // Strip package prefix: pkg.Base → Base
                const dotIdx = embeddedName.indexOf('.');
                if (dotIdx >= 0) embeddedName = embeddedName.slice(dotIdx + 1);
                fields.push({
                    name: embeddedName,
                    startLine,
                    endLine,
                    sourceSpan,
                    memberType: 'field',
                    embedded: true,
                    fieldType: typeNode.text
                });
            }
        }
    }

    return fields;
}

/**
 * Extract interface method signatures
 */
function extractInterfaceMembers(interfaceNode, codeOrLines) {
    const members = [];
    for (let i = 0; i < interfaceNode.namedChildCount; i++) {
        const child = interfaceNode.namedChild(i);
        // tree-sitter Go uses method_elem (or method_spec in older versions)
        if (child.type === 'method_elem' || child.type === 'method_spec') {
            const { startLine, endLine, sourceSpan } = nodeToLocation(child, codeOrLines);
            // Name is in a field_identifier child
            let nameText = null;
            let paramsText = null;
            let paramsNode = null;
            let returnType = null;
            let hasParams = false;
            for (let j = 0; j < child.namedChildCount; j++) {
                const sub = child.namedChild(j);
                if (sub.type === 'field_identifier' || sub.type === 'type_identifier') {
                    if (!nameText) nameText = sub.text;
                } else if (sub.type === 'parameter_list') {
                    hasParams = true;
                    if (!paramsText) {
                        paramsText = nodeTextWithoutComments(sub).slice(1, -1); // strip parens
                        paramsNode = sub;
                    } else {
                        // Second parameter_list is the return type tuple
                        returnType = nodeTextWithoutComments(sub);
                    }
                }
            }
            // Also check childForFieldName for compatibility
            if (!nameText) {
                const nameNode = child.childForFieldName('name');
                if (nameNode) nameText = nameNode.text;
            }
            if (!returnType) {
                // Single return type — can be type_identifier, pointer_type, slice_type, map_type, etc.
                const returnTypeNodes = new Set([
                    'type_identifier', 'pointer_type', 'slice_type', 'map_type',
                    'array_type', 'channel_type', 'function_type', 'interface_type',
                    'struct_type', 'generic_type', 'qualified_type',
                ]);
                for (let j = 0; j < child.namedChildCount; j++) {
                    const sub = child.namedChild(j);
                    if (returnTypeNodes.has(sub.type) && sub.text !== nameText) {
                        returnType = nodeTextWithoutComments(sub);
                    }
                }
            }
            if (nameText) {
                // Distinguish between method signatures and embedded interfaces:
                // method_elem with parameter_list → method
                // method_elem with only type_identifier → embedded interface
                if (!hasParams && child.namedChildCount === 1 && child.namedChild(0).type === 'type_identifier') {
                    // Embedded interface
                    members.push({
                        name: nameText,
                        startLine,
                        endLine,
                        sourceSpan,
                        memberType: 'field',
                        embedded: true,
                        fieldType: nameText
                    });
                } else {
                    members.push({
                        name: nameText,
                        startLine,
                        endLine,
                        sourceSpan,
                        memberType: 'method',
                        // An interface method element is a requirement of
                        // every type used as the interface.
                        requiredMember: true,
                        ...(paramsText !== null && { params: paramsText }),
                        ...(paramsNode && { paramsStructured: parseStructuredParams(paramsNode, 'go') }),
                        ...(returnType && { returnType })
                    });
                }
            }
        } else if (child.type === 'type_identifier' || child.type === 'qualified_type') {
            // Standalone type identifier inside interface body — embedded interface
            const { startLine, endLine, sourceSpan } = nodeToLocation(child, codeOrLines);
            let embName = child.text;
            const dotIdx = embName.indexOf('.');
            if (dotIdx >= 0) embName = embName.slice(dotIdx + 1);
            members.push({
                name: embName,
                startLine,
                endLine,
                sourceSpan,
                memberType: 'field',
                embedded: true,
                fieldType: child.text
            });
        } else if (child.type === 'type_elem') {
            // type_elem wrapping a type_identifier — embedded interface
            // e.g., `Reader` in `type ReadWriter interface { Reader; Write(...) }`
            for (let j = 0; j < child.namedChildCount; j++) {
                const sub = child.namedChild(j);
                if (sub.type === 'type_identifier' || sub.type === 'qualified_type') {
                    const { startLine, endLine, sourceSpan } = nodeToLocation(sub, codeOrLines);
                    let embName = sub.text;
                    const dotIdx = embName.indexOf('.');
                    if (dotIdx >= 0) embName = embName.slice(dotIdx + 1);
                    members.push({
                        name: embName,
                        startLine,
                        endLine,
                        sourceSpan,
                        memberType: 'field',
                        embedded: true,
                        fieldType: sub.text
                    });
                }
            }
        }
    }
    return members;
}

/**
 * Find state objects (constants) in Go code
 */
function findStateObjects(code, parser) {
    const tree = parseTree(parser, code);
    const lines = code.split('\n');
    const objects = [];
    traverseTreeCached(tree.rootNode, (node) => {
        _processState(node, objects, lines);
        return true;
    });
    objects.sort((a, b) => a.startLine - b.startLine);
    return objects;
}

/**
 * Interface-conversion evidence (fix #360): every site where a value of a
 * named CONCRETE type flows into a slot whose declared type is spelled
 * differently. In compiling Go the slot type is then an interface the
 * concrete type satisfies (or an alias of it), so the record is compiler
 * evidence that renaming a method of the concrete type can break
 * satisfaction of that interface - including interfaces outside the project
 * (`return &pseudoRoot{}` as `os.FileInfo`, `var _ IRouter = (*Engine)(nil)`).
 *
 * Concrete values: `T{}`, `&T{}`, `(*T)(nil)`, `new(T)`, identifiers bound in
 * the same function from those shapes or declared with a named type
 * (parameters, receivers, `var x T`), and one-hop field selectors on such
 * identifiers (resolved at query time from the declared field type). Slots:
 * function results by position, typed `var` specs, assignments to typed
 * locals, `[]I{...}` / `map[K]I{...}` / `[N]I{...}` elements, `append` onto a
 * typed slice local, keyed struct-literal fields and call arguments (the last
 * two are resolved against the project definitions at query time). Only the
 * spelled shapes are recorded; nothing is inferred from names.
 */
const GO_BUILTIN_TYPE_NAMES = new Set([
    'bool', 'byte', 'complex64', 'complex128', 'error', 'float32', 'float64',
    'int', 'int8', 'int16', 'int32', 'int64', 'rune', 'string', 'uint',
    'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'any',
]);

const CONVERSION_FUNCTIONS = ['function_declaration', 'method_declaration', 'func_literal'];
const BODY_SHAPES = new Set([...CONVERSION_FUNCTIONS,
    'short_var_declaration', 'assignment_statement', 'var_spec',
    'return_statement', 'composite_literal', 'call_expression']);

function goImportSpecs(tree) {
    // Import declarations are top-level: read them without a tree walk.
    const importSpecs = [];
    for (let i = 0; i < tree.rootNode.namedChildCount; i++) {
        const declaration = tree.rootNode.namedChild(i);
        if (declaration.type !== 'import_declaration') continue;
        for (const child of declaration.namedChildren) {
            if (child.type === 'import_spec') importSpecs.push(child);
            else if (child.type === 'import_spec_list') {
                for (const spec of child.namedChildren) if (spec.type === 'import_spec') importSpecs.push(spec);
            }
        }
    }
    return importSpecs;
}

function extractTypeConversions(tree) {
    const out = [];
    // Qualifiers of standard-library imports (no '.' in the first path
    // element): their types are never project types, so their values are
    // no evidence about project interfaces (fix #384).
    const stdQualifiers = new Set();
    // Package qualifiers the file imports (fix #384): a call through one may
    // reach a function outside the project.
    const importQualifiers = new Set();
    for (const spec of goImportSpecs(tree)) {
        const importPath = (spec.childForFieldName('path')?.text || '').replace(/^["`]|["`]$/g, '');
        if (!importPath) continue;
        const alias = spec.childForFieldName('name')?.text;
        const segments = importPath.split('/');
        // `example.com/mod/v2` imports package `mod`; `gopkg.in/yaml.v3` `yaml`.
        const conventional = goPathPackageName(importPath);
        const qualifier = alias || conventional;
        if (!qualifier || qualifier === '_' || qualifier === '.') continue;
        importQualifiers.add(qualifier);
        if (!segments[0].includes('.')) stdQualifiers.add(qualifier);
    }
    const stdTyped = (type) => {
        const dot = String(type || '').indexOf('.');
        return dot > 0 && stdQualifiers.has(type.slice(0, dot));
    };
    const typeText = (node) => node ? nodeTextWithoutComments(node).replace(/\s+/g, '') : null;
    const namedTypeOf = (node) => {
        if (!node) return null;
        if (node.type === 'pointer_type') return namedTypeOf(node.namedChild(0));
        if (node.type === 'type_identifier' || node.type === 'qualified_type') return typeText(node);
        if (node.type === 'generic_type') return namedTypeOf(node.childForFieldName('type'));
        return null;
    };
    // `(*T)(nil)` parses as parenthesized(unary * identifier|selector).
    const derefTypeOf = (node) => {
        if (!node || node.type !== 'unary_expression') return null;
        const operand = node.childForFieldName('operand');
        const op = node.child(0);
        if (!op || op.type !== '*' || !operand) return null;
        if (operand.type === 'identifier') return operand.text;
        if (operand.type === 'selector_expression' &&
            operand.childForFieldName('operand')?.type === 'identifier') {
            return `${operand.childForFieldName('operand').text}.${operand.childForFieldName('field').text}`;
        }
        return null;
    };
    const constructedTypeOf = (expr) => {
        if (!expr) return null;
        if (expr.type === 'parenthesized_expression' && expr.namedChildCount === 1) {
            return constructedTypeOf(expr.namedChild(0));
        }
        if (expr.type === 'composite_literal') return namedTypeOf(expr.childForFieldName('type'));
        if (expr.type === 'unary_expression' && expr.child(0)?.type === '&') {
            return constructedTypeOf(expr.childForFieldName('operand'));
        }
        if (expr.type === 'call_expression') {
            const fn = expr.childForFieldName('function');
            const args = expr.childForFieldName('arguments');
            if (fn?.type === 'parenthesized_expression' && fn.namedChildCount === 1) {
                return derefTypeOf(fn.namedChild(0));
            }
            if (fn?.type === 'identifier' && fn.text === 'new' && args?.namedChildCount === 1) {
                return namedTypeOf(args.namedChild(0));
            }
        }
        return null;
    };
    const funcTypes = new Set(['function_declaration', 'method_declaration', 'func_literal']);
    const paramBindings = (list, locals, declared) => {
        if (!list) return;
        for (let i = 0; i < list.namedChildCount; i++) {
            const decl = list.namedChild(i);
            if (decl.type !== 'parameter_declaration' &&
                decl.type !== 'variadic_parameter_declaration') continue;
            const type = decl.childForFieldName('type');
            const named = decl.type === 'parameter_declaration' ? namedTypeOf(type) : null;
            for (let j = 0; j < decl.namedChildCount; j++) {
                const child = decl.namedChild(j);
                if (child.type !== 'identifier' || child.text === '_') continue;
                if (named) locals.set(child.text, { type: named });
                else locals.delete(child.text);
                if (type) declared.set(child.text, typeText(type));
            }
        }
    };
    const resultSlots = (fn) => {
        const result = fn.childForFieldName('result');
        if (!result) return [];
        if (result.type !== 'parameter_list') return [typeText(result)];
        const slots = [];
        for (let i = 0; i < result.namedChildCount; i++) {
            const decl = result.namedChild(i);
            if (decl.type !== 'parameter_declaration') continue;
            const type = typeText(decl.childForFieldName('type'));
            let names = 0;
            for (let j = 0; j < decl.namedChildCount; j++) {
                if (decl.namedChild(j).type === 'identifier') names++;
            }
            for (let k = 0; k < Math.max(1, names); k++) slots.push(type);
        }
        return slots;
    };
    const elementSlotOf = (typeNode) => {
        if (!typeNode) return null;
        if (typeNode.type === 'slice_type' || typeNode.type === 'array_type') {
            return typeText(typeNode.childForFieldName('element'));
        }
        if (typeNode.type === 'map_type') return typeText(typeNode.childForFieldName('value'));
        return null;
    };
    // The callee a call expression names, for query-time result typing.
    const callShapeOf = (expr, locals) => {
        if (expr?.type !== 'call_expression') return null;
        const fnNode = expr.childForFieldName('function');
        if (fnNode?.type === 'identifier') return { callee: fnNode.text };
        if (fnNode?.type === 'selector_expression') {
            const operand = fnNode.childForFieldName('operand');
            const field = fnNode.childForFieldName('field');
            if (field && operand?.type === 'identifier') {
                const bound = locals.get(operand.text);
                return {
                    callee: field.text,
                    receiver: operand.text,
                    ...(bound?.type && { receiverType: bound.type }),
                };
            }
        }
        return null;
    };
    const valueOf = (value, locals) => {
        const constructed = constructedTypeOf(value);
        if (constructed) return { concrete: constructed, constructed: true };
        // Value forms that keep a named type in this model (fix #384):
        // parentheses, `&x` and `*p` of a local, and a type assertion
        // `x.(T)` / `x.(*T)`, whose value has the asserted type.
        let expr = value;
        for (;;) {
            if (expr?.type === 'parenthesized_expression' && expr.namedChildCount === 1) {
                expr = expr.namedChild(0);
            } else if (expr?.type === 'unary_expression' &&
                (expr.child(0)?.type === '&' || expr.child(0)?.type === '*') &&
                expr.childForFieldName('operand')?.type === 'identifier') {
                expr = expr.childForFieldName('operand');
            } else {
                break;
            }
        }
        if (expr?.type === 'type_assertion_expression') {
            const asserted = namedTypeOf(expr.childForFieldName('type'));
            return asserted ? { concrete: asserted, asserted: true } : null;
        }
        if (expr?.type === 'identifier') {
            const bound = locals.get(expr.text);
            if (bound?.type) return { concrete: bound.type, constructed: !!bound.constructed };
            if (bound?.call) return { concreteCall: bound.call };
            return null;
        }
        if (expr?.type === 'selector_expression') {
            const operand = expr.childForFieldName('operand');
            const field = expr.childForFieldName('field');
            const bound = operand?.type === 'identifier' ? locals.get(operand.text) : null;
            if (bound?.type && field) {
                return { concreteField: { owner: bound.type, field: field.text } };
            }
        }
        // A call's single declared result (`return mem.NewFileHandle(f)`),
        // resolved against the callee's definition at query time.
        const call = callShapeOf(expr, locals);
        if (call) return { concreteCall: call };
        return null;
    };
    const emit = (expr, value, slot) => {
        if (!value) return;
        const bare = (t) => String(t || '').replace(/^\*/, '');
        if (slot.slot && value.concrete && bare(slot.slot) === bare(value.concrete)) return;
        // Derived values (call results, field reads) are only evidence when
        // the slot is a named non-builtin type an interface could be:
        // `return f()` into `error`/`string`/`*T` slots is not a conversion
        // UCN needs, and recording every one would bloat the index.
        if ((value.concreteCall || value.concreteField) && slot.slot &&
            (!/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)?$/.test(slot.slot) ||
             GO_BUILTIN_TYPE_NAMES.has(slot.slot))) return;
        out.push({
            line: expr.startPosition.row + 1,
            column: expr.startPosition.column,
            ...(value.concrete && { concrete: value.concrete }),
            ...(value.concreteField && { concreteField: value.concreteField }),
            ...(value.concreteCall && { concreteCall: value.concreteCall }),
            ...slot,
        });
    };
    // The walk acts only on these shapes and passes through every other node
    // (fix #365: a recursive named-child walk over every node of every file
    // dominated Go indexing). One native query yields them in document
    // order; a frame stack replays the recursive walk's scoping exactly:
    // function scopes copy the enclosing locals at their position, an
    // assignment visits only its right-hand values and binds its targets
    // after them, a function-level `var` spec visits only its values and
    // binds (and emits) after them, and a function without a body, its
    // parameter list, and every assignment target are never visited.
    const shapes = tree.rootNode.descendantsOfType([...BODY_SHAPES]);
    const frames = []; // { end, fn?, locals, declared, results, allowed?, post? }
    const fnFrame = () => {
        for (let k = frames.length - 1; k >= 0; k--) if (frames[k].fn) return frames[k];
        return null;
    };
    const openFunction = (fn, outer) => {
        const locals = new Map(outer ? outer.locals : undefined);
        const declared = new Map(outer ? outer.declared : undefined);
        paramBindings(fn.childForFieldName('receiver'), locals, declared);
        paramBindings(fn.childForFieldName('parameters'), locals, declared);
        const results = resultSlots(fn);
        const body = fn.childForFieldName('body');
        if (!body) return false;
        frames.push({ fn: true, end: fn.endIndex, locals, declared, results,
            allowed: [[body.startIndex, body.endIndex]] });
        return true;
    };
    const assignmentPost = (node, lhs, rhs, locals, declared) => () => {
        if (lhs.length === rhs.length) {
            for (let i = 0; i < lhs.length; i++) {
                if (lhs[i].type !== 'identifier' || lhs[i].text === '_') continue;
                if (node.type === 'assignment_statement' && declared.has(lhs[i].text)) continue;
                const constructed = constructedTypeOf(rhs[i]);
                const call = constructed ? null : callShapeOf(rhs[i], locals);
                if (constructed) locals.set(lhs[i].text, { type: constructed, constructed: true });
                else if (call) locals.set(lhs[i].text, { call: { ...call, index: 0 } });
                else locals.delete(lhs[i].text);
                if (node.type === 'short_var_declaration') declared.delete(lhs[i].text);
            }
        } else {
            // `f, err := os.Create(name)`: each target is one result
            // position of the call.
            const call = rhs.length === 1 ? callShapeOf(rhs[0], locals) : null;
            for (let i = 0; i < lhs.length; i++) {
                const target = lhs[i];
                if (target.type !== 'identifier') continue;
                if (node.type === 'assignment_statement' && declared.has(target.text)) continue;
                if (call && target.text !== '_') locals.set(target.text, { call: { ...call, index: i } });
                else locals.delete(target.text);
                if (node.type === 'short_var_declaration') declared.delete(target.text);
            }
        }
    };
    const varSpecPost = (node, type, names, values, locals, declared) => () => {
        for (let i = 0; i < names.length; i++) {
            if (type) {
                if (values[i]) emit(values[i], valueOf(values[i], locals), { slot: typeText(type), kind: 'var' });
                const named = namedTypeOf(type);
                if (names[i].text !== '_') {
                    declared.set(names[i].text, typeText(type));
                    if (named) locals.set(names[i].text, { type: named });
                    else locals.delete(names[i].text);
                }
            } else if (names[i].text !== '_') {
                const constructed = constructedTypeOf(values[i]);
                if (constructed) locals.set(names[i].text, { type: constructed, constructed: true });
                else locals.delete(names[i].text);
                declared.delete(names[i].text);
            }
        }
    };
    const closeFramesBefore = (offset) => {
        while (frames.length > 0 && frames[frames.length - 1].end <= offset) {
            const frame = frames.pop();
            if (frame.post) frame.post();
        }
    };
    const actInFunction = (node, scope) => {
        const { locals, declared, results } = scope;
        if (node.type === 'short_var_declaration' || node.type === 'assignment_statement') {
            const left = node.childForFieldName('left');
            const right = node.childForFieldName('right');
            const lhs = left ? left.namedChildren : [];
            const rhs = right ? right.namedChildren : [];
            if (node.type === 'assignment_statement' && lhs.length === rhs.length) {
                for (let i = 0; i < lhs.length; i++) {
                    const target = lhs[i];
                    if (target.type === 'selector_expression') {
                        // `srv.Handler = h`: the field of the operand's
                        // declared named type (fix #384).
                        const operand = target.childForFieldName('operand');
                        const field = target.childForFieldName('field');
                        const ownerType = operand?.type === 'identifier'
                            ? declared.get(operand.text) : null;
                        const value = field && ownerType &&
                            /^\*?[A-Za-z_]\w*(\.[A-Za-z_]\w*)?$/.test(ownerType)
                            ? valueOf(rhs[i], locals) : null;
                        if (value?.concrete) {
                            emit(rhs[i], value, {
                                fieldSlot: { owner: ownerType.replace(/^\*/, ''), field: field.text },
                                kind: 'field',
                            });
                        }
                        continue;
                    }
                    if (target.type !== 'identifier') continue;
                    const slotType = declared.get(target.text);
                    if (slotType) emit(rhs[i], valueOf(rhs[i], locals), { slot: slotType, kind: 'assign' });
                }
            }
            frames.push({ end: node.endIndex, allowed: rhs.map(child => [child.startIndex, child.endIndex]),
                post: assignmentPost(node, lhs, rhs, locals, declared) });
            return;
        }
        if (node.type === 'var_spec') {
            const type = node.childForFieldName('type');
            const value = node.childForFieldName('value');
            const names = [];
            for (let i = 0; i < node.namedChildCount; i++) {
                const child = node.namedChild(i);
                if (child.type === 'identifier') names.push(child);
            }
            const values = value ? value.namedChildren : [];
            frames.push({ end: node.endIndex, allowed: values.map(child => [child.startIndex, child.endIndex]),
                post: varSpecPost(node, type, names, values, locals, declared) });
            return;
        }
        if (node.type === 'return_statement') {
            const list = node.namedChildCount > 0 ? node.namedChild(0) : null;
            const values = list?.type === 'expression_list' ? list.namedChildren : (list ? [list] : []);
            if (values.length === results.length) {
                for (let i = 0; i < values.length; i++) {
                    if (results[i]) emit(values[i], valueOf(values[i], locals), { slot: results[i], kind: 'return' });
                }
            }
            return;
        }
        if (node.type === 'composite_literal') {
            const typeNode = node.childForFieldName('type');
            const element = elementSlotOf(typeNode);
            const structType = element ? null : namedTypeOf(typeNode);
            const bodyNode = node.childForFieldName('body');
            for (let i = 0; bodyNode && i < bodyNode.namedChildCount; i++) {
                const item = bodyNode.namedChild(i);
                let valueNode = item;
                let key = null;
                if (item.type === 'keyed_element') {
                    key = item.namedChild(0)?.namedChild(0) || null;
                    valueNode = item.namedChild(item.namedChildCount - 1);
                }
                if (valueNode?.type === 'literal_element') valueNode = valueNode.namedChild(0);
                if (!valueNode) continue;
                if (element) {
                    emit(valueNode, valueOf(valueNode, locals), { slot: element, kind: 'element' });
                } else if (structType && key?.type === 'identifier') {
                    emit(valueNode, valueOf(valueNode, locals), {
                        fieldSlot: { owner: structType, field: key.text }, kind: 'field',
                    });
                }
            }
            return;
        }
        if (node.type === 'call_expression') {
            const fnNode = node.childForFieldName('function');
            const args = node.childForFieldName('arguments');
            const argList = args ? args.namedChildren : [];
            if (fnNode?.type === 'identifier' && fnNode.text === 'append' && argList.length >= 2 &&
                argList[0].type === 'identifier') {
                const sliceType = declared.get(argList[0].text) || '';
                const element = sliceType.startsWith('[]') ? sliceType.slice(2) : null;
                if (element) {
                    for (const arg of argList.slice(1)) {
                        emit(arg, valueOf(arg, locals), { slot: element, kind: 'element' });
                    }
                }
            } else if (fnNode && (fnNode.type === 'identifier' || fnNode.type === 'selector_expression')) {
                let callee;
                let receiver = null;
                let receiverType = null;
                // A callee that may live outside the project: a function
                // qualified by an imported package (fix #384).
                let mayBeOutside = false;
                if (fnNode.type === 'identifier') {
                    callee = fnNode.text;
                } else {
                    callee = fnNode.childForFieldName('field')?.text || null;
                    const operand = fnNode.childForFieldName('operand');
                    if (operand?.type === 'identifier') {
                        receiver = operand.text;
                        receiverType = locals.get(operand.text)?.type || null;
                        mayBeOutside = importQualifiers.has(operand.text) &&
                            !declared.has(operand.text) && !locals.has(operand.text);
                    }
                }
                for (let i = 0; callee && i < argList.length; i++) {
                    const value = valueOf(argList[i], locals);
                    // Arguments: construction-shaped or asserted values; a
                    // typed local only toward a callee that may live outside
                    // the project (fix #384: a concrete value passed to an
                    // out-of-project parameter may be converted to an
                    // interface UCN cannot see). A local passed along to a
                    // project callee is usually already the parameter's own
                    // (interface) type.
                    if (!value?.concrete || GO_BUILTIN_TYPE_NAMES.has(value.concrete)) continue;
                    if (!value.constructed && !value.asserted &&
                        (!mayBeOutside || stdTyped(value.concrete))) continue;
                    emit(argList[i], value, {
                        argSlot: {
                            callee,
                            argIndex: i,
                            ...(receiver && { receiver }),
                            ...(receiverType && { receiverType }),
                        },
                        kind: 'argument',
                    });
                }
            }
        }
    };
    const actAtTop = (node) => {
        if (node.type !== 'var_spec') return;
        const type = node.childForFieldName('type');
        const value = node.childForFieldName('value');
        if (type && value) {
            for (const child of value.namedChildren) {
                const constructed = constructedTypeOf(child);
                if (constructed) {
                    emit(child, { concrete: constructed, constructed: true },
                        { slot: typeText(type), kind: 'var' });
                }
            }
        }
    };
    const starts = shapes.map(node => node.startIndex);
    for (let k = 0; k < shapes.length; k++) {
        const node = shapes[k];
        const start = starts[k];
        closeFramesBefore(start);
        const inner = frames[frames.length - 1];
        let end = -1;
        const skipSubtree = () => {
            if (end < 0) end = node.endIndex;
            while (k + 1 < shapes.length && starts[k + 1] < end) k++;
        };
        if (inner && inner.allowed) {
            end = node.endIndex;
            if (!inner.allowed.some(([a, b]) => start >= a && end <= b)) { skipSubtree(); continue; }
        }
        const scope = fnFrame();
        if (funcTypes.has(node.type)) {
            if (!openFunction(node, scope)) skipSubtree();
            continue;
        }
        if (scope) actInFunction(node, scope);
        else actAtTop(node);
    }
    closeFramesBefore(Infinity);
    return out;
}

// Extract the base type name from a type node (strips pointer, qualified, etc.)
function goTypeNameOf(typeNode) {
    if (!typeNode) return null;
    if (typeNode.type === 'type_identifier') return typeNode.text;
    if (typeNode.type === 'pointer_type') {
        // *Framework -> Framework
        for (let i = 0; i < typeNode.namedChildCount; i++) {
            const r = goTypeNameOf(typeNode.namedChild(i));
            if (r) return r;
        }
    }
    if (typeNode.type === 'qualified_type') {
        // pkg.Type -> Type
        const tn = typeNode.childForFieldName('name');
        if (tn) return tn.text;
    }
    // Box[T] / pkg.Box[T] -> Box: an instantiation has the generic
    // type's method set (fix #378).
    if (typeNode.type === 'generic_type') {
        return goTypeNameOf(typeNode.childForFieldName('type'));
    }
    return null;
}

// Preserve the package qualifier separately from the bare type name.
// `http.Handler` and a project-local `Handler` are different identities;
// dropping `http.` lets an unrelated same-named project type steal method
// dispatch. Pointer wrappers do not change that provenance.
function goTypeQualifierOf(typeNode) {
    if (!typeNode) return null;
    if (typeNode.type === 'pointer_type') {
        for (let i = 0; i < typeNode.namedChildCount; i++) {
            const q = goTypeQualifierOf(typeNode.namedChild(i));
            if (q) return q;
        }
    }
    if (typeNode.type === 'qualified_type') {
        const pkg = typeNode.childForFieldName('package') || typeNode.namedChild(0);
        return pkg?.text || null;
    }
    if (typeNode.type === 'generic_type') {
        return goTypeQualifierOf(typeNode.childForFieldName('type'));
    }
    return null;
}

const GO_CONTAINER_TYPE_NODES = new Set(['slice_type', 'map_type', 'array_type']);

/** The var_spec nodes of a top-level `var` declaration (single or grouped). */
function goVarSpecs(declaration) {
    const specs = [];
    for (const child of declaration.namedChildren) {
        if (child.type === 'var_spec') specs.push(child);
        else if (child.type === 'var_spec_list') {
            for (const spec of child.namedChildren) if (spec.type === 'var_spec') specs.push(spec);
        }
    }
    return specs;
}

/**
 * Package-level variables of a file (fix #399): every name a top-level
 * `var` declares, with the static type its declaration states (`var x T`,
 * `var x = T{..}`, `var x = &T{..}`) and the AST witness. A variable
 * initialized by a call is typed at query time from the producer's declared
 * result, in this file (its flow map holds the module-scope assignment).
 * Package scope is the directory: other files of the package reach these
 * names unqualified, importers through the package qualifier. Constants
 * are recorded too (`constant: true`, typed only by a written type): a
 * name the package declares is never an import's name (fix #400).
 */
function extractPackageVars(rootNode) {
    const out = [];
    for (const declaration of rootNode.namedChildren) {
        if (declaration.type === 'const_declaration') {
            for (const spec of declaration.namedChildren) {
                if (spec.type !== 'const_spec') continue;
                const declaredType = spec.childForFieldName('type');
                const typeName = declaredType && !GO_CONTAINER_TYPE_NODES.has(declaredType.type)
                    ? goTypeNameOf(declaredType) : null;
                const qualifier = typeName ? goTypeQualifierOf(declaredType) : null;
                for (const id of spec.namedChildren) {
                    if (id.type !== 'identifier' || id.text === '_') continue;
                    out.push({
                        name: id.text,
                        line: id.startPosition.row + 1,
                        constant: true,
                        ...(typeName && { type: typeName, origin: typeOrigin('annotation', declaredType) }),
                        ...(qualifier && { qualifier }),
                    });
                }
            }
            continue;
        }
        if (declaration.type !== 'var_declaration') continue;
        for (const spec of goVarSpecs(declaration)) {
            const declaredType = spec.childForFieldName('type');
            let typeName = null;
            let qualifier = null;
            let origin = null;
            let valueFrom = null;
            if (declaredType && !GO_CONTAINER_TYPE_NODES.has(declaredType.type)) {
                typeName = goTypeNameOf(declaredType);
                qualifier = typeName ? goTypeQualifierOf(declaredType) : null;
                origin = typeName ? typeOrigin('annotation', declaredType) : null;
            } else if (!declaredType) {
                const valueNode = spec.childForFieldName('value');
                let init = valueNode?.type === 'expression_list' && valueNode.namedChildCount === 1
                    ? valueNode.namedChild(0) : null;
                if (init?.type === 'unary_expression') init = init.namedChildCount > 0 ? init.namedChild(0) : null;
                if (init?.type === 'composite_literal') {
                    const tn = init.childForFieldName('type');
                    typeName = goTypeNameOf(tn);
                    qualifier = typeName ? goTypeQualifierOf(tn) : null;
                    origin = typeName ? typeOrigin('constructor', init) : null;
                } else if (init?.type === 'selector_expression' && valueNode.namedChild(0)?.type === 'selector_expression') {
                    // `var json = jsoniter.ConfigCompatibleWithStandardLibrary`
                    // (fix #400): the value another package declares; its
                    // type is that declaration's, decided at query time.
                    const operand = init.childForFieldName('operand');
                    const field = init.childForFieldName('field');
                    if (operand?.type === 'identifier' && field) valueFrom = { qualifier: operand.text, name: field.text };
                }
            }
            for (const id of spec.namedChildren) {
                if (id.type !== 'identifier' || id.text === '_') continue;
                out.push({
                    name: id.text,
                    line: id.startPosition.row + 1,
                    ...(typeName && { type: typeName, origin }),
                    ...(qualifier && { qualifier }),
                    ...(valueFrom && { valueFrom }),
                });
            }
        }
    }
    return out;
}

/**
 * The file's build constraint (fix #399): the `//go:build` expression (or
 * legacy `// +build` lines) before the package clause, whitespace-normalized;
 * null for a file every build compiles (file-name GOOS/GOARCH suffixes are
 * judged from the path at query time).
 */
function goBuildConstraint(rootNode) {
    const legacy = [];
    for (const node of rootNode.namedChildren) {
        if (node.type === 'package_clause') break;
        if (node.type !== 'comment') continue;
        const text = node.text.trim();
        const modern = /^\/\/go:build\s+(.+)$/.exec(text);
        if (modern) return modern[1].replace(/\s+/g, ' ').trim();
        const old = /^\/\/\s*\+build\s+(.+)$/.exec(text);
        if (old) legacy.push(old[1].replace(/\s+/g, ' ').trim());
    }
    return legacy.length > 0 ? legacy.join(' && ') : null;
}

/** Names the file declares at package level: vars, consts, types, funcs
 * (only vars when `varsOnly`). */
function goFileLevelNames(rootNode, varsOnly = false) {
    const names = new Set();
    for (const declaration of rootNode.namedChildren) {
        if (declaration.type === 'var_declaration') {
            for (const spec of goVarSpecs(declaration)) {
                for (const id of spec.namedChildren) if (id.type === 'identifier') names.add(id.text);
            }
        } else if (varsOnly) {
            continue;
        } else if (declaration.type === 'const_declaration') {
            for (const spec of declaration.namedChildren) {
                if (spec.type !== 'const_spec') continue;
                for (const id of spec.namedChildren) if (id.type === 'identifier') names.add(id.text);
            }
        } else if (declaration.type === 'type_declaration') {
            for (const spec of declaration.namedChildren) {
                const nameNode = spec.childForFieldName?.('name');
                if (nameNode) names.add(nameNode.text);
            }
        } else if (declaration.type === 'function_declaration') {
            const nameNode = declaration.childForFieldName('name');
            if (nameNode) names.add(nameNode.text);
        }
    }
    return names;
}

/**
 * Parse a Go file completely
 */
function parse(code, parser) {
    const tree = parseTree(parser, code);
    const lines = code.split('\n');
    const functions = [];
    const classes = [];
    const stateObjects = [];
    const processedFn = new Set();
    const processedCls = new Set();

    traverseTreeCached(tree.rootNode, (node) => {
        _processFunction(node, functions, processedFn, lines);
        _processClass(node, classes, processedCls, lines);
        _processState(node, stateObjects, lines);
        return true;
    });

    functions.sort((a, b) => a.startLine - b.startLine);
    classes.sort((a, b) => a.startLine - b.startLine);
    stateObjects.sort((a, b) => a.startLine - b.startLine);

    // The package clause (fix #383): an external test package
    // (`package x_test`) shares its directory with package x but not its
    // scope.
    let packageName = null;
    for (let i = 0; i < tree.rootNode.namedChildCount; i++) {
        const child = tree.rootNode.namedChild(i);
        if (child.type !== 'package_clause') continue;
        for (let j = 0; j < child.namedChildCount; j++) {
            const id = child.namedChild(j);
            if (id.type === 'package_identifier' || id.type === 'identifier') { packageName = id.text; break; }
        }
        break;
    }

    return {
        language: 'go',
        totalLines: lines.length,
        functions,
        classes,
        stateObjects,
        ...(packageName && { packageName }),
        packageVars: extractPackageVars(tree.rootNode),
        ...(goBuildConstraint(tree.rootNode) && { buildConstraint: goBuildConstraint(tree.rootNode) }),
        ...(tree.rootNode.hasError && { parseRecovery: true, parseErrorRegions: parseErrorRegions(tree.rootNode) }),
        typeConversions: extractTypeConversions(tree),
        imports: [],
        exports: []
    };
}

/**
 * Find all function calls in Go code using tree-sitter AST
 * @param {string} code - Source code to analyze
 * @param {object} parser - Tree-sitter parser instance
 * @returns {Array<{name: string, line: number, isMethod: boolean, receiver?: string}>}
 */
// Go built-in functions — calls to these should not match user-defined functions
const GO_BUILTINS = new Set([
    'append', 'cap', 'clear', 'close', 'complex', 'copy', 'delete',
    'imag', 'len', 'make', 'max', 'min', 'new', 'panic', 'print',
    'println', 'real', 'recover'
]);

/**
 * Variable receiving this call's result (fix #207 return-type flow):
 *   bb := balancer.Get(n)  → { assignedTo: 'bb' }
 *   x, err := pkg.Make()   → { assignedTo: 'x', assignedTuple: true,
 *                              assignedTupleTargets: [{name:'x', index:0},
 *                                                     {name:'err', index:1}] }
 *                            (tuple unpack — the flow map pairs every named
 *                             target with its declared return position)
 *   y = q()                → { assignedTo: 'y' } (plain `=` only — `+=` etc.
 *                            don't bind the call's type to the variable)
 *   var z = q()            → { assignedTo: 'z' } (`var` declarations use
 *                            repeated AST `name` fields plus a `value` list)
 *   a, b := g(), h()       → parallel assignment: each call pairs with its
 *                            own LHS position, single-value semantics
 * Identifier targets only; blank (`_`) targets return undefined.
 */
// Value positions of an instantiated generic function value (fix #378).
const GENERIC_VALUE_PARENTS = new Set(['argument_list', 'literal_element', 'expression_list']);

// A value in argument position (fix #425): a call argument, or the operand
// of a generic instantiation read as a conversion (`conv[[]uint16](Uint16s)`
// with `type conv[T any] func(..)` converts the function value Uint16s, and
// tree-sitter reads every `X[T](v)` that way).
function isArgumentValue(node) {
    const parent = node?.parent;
    if (!parent) return false;
    if (parent.type === 'argument_list') return true;
    return parent.type === 'type_conversion_expression' &&
        parent.childForFieldName('type')?.type === 'generic_type' &&
        sameNode(parent.childForFieldName('operand'), node);
}

// A value an instantiated generic function denotes (fix #378, #425): an
// argument, a literal element, or a value list (right-hand side, var spec
// value, return).
function isGenericValuePosition(node) {
    const parent = node?.parent;
    if (!parent) return false;
    if (isArgumentValue(node)) return true;
    if (!GENERIC_VALUE_PARENTS.has(parent.type)) return false;
    return parent.type !== 'expression_list' || isValueExpressionList(parent);
}

// Predeclared types no function value converts to.
const GO_NON_FUNCTION_TYPES = new Set(['bool', 'string', 'error', 'byte', 'rune', 'uintptr',
    'int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32', 'uint64',
    'float32', 'float64', 'complex64', 'complex128']);

/**
 * Is a positional element of a slice, array or map literal of a predeclared
 * non-function element type (`[]string{r.Name}`, fix #425)? Such an element
 * is never a method value. Nested element literals (`[][]string{{..}}`)
 * descend one element type per level; struct literals and named element
 * types are undecided (false).
 */
function holdsNoFunctionValue(literalElement) {
    let depth = 0;
    let n = literalElement.parent;
    while (n?.type === 'literal_value' && n.parent?.type === 'literal_element' &&
        n.parent.parent?.type === 'literal_value') {
        depth++;
        n = n.parent.parent;
    }
    if (n?.type !== 'literal_value' || n.parent?.type !== 'composite_literal') return false;
    let type = n.parent.childForFieldName('type');
    for (let i = 0; i <= depth; i++) {
        if (type?.type === 'slice_type' || type?.type === 'array_type' ||
            type?.type === 'implicit_length_array_type') type = type.childForFieldName('element');
        else if (type?.type === 'map_type') type = type.childForFieldName('value');
        else return false;
    }
    return type?.type === 'type_identifier' && GO_NON_FUNCTION_TYPES.has(type.text);
}

// An expression_list holding VALUES: the right side of `=` / `:=`, a var
// spec's values, or a return list (never an assignment's left side).
function isValueExpressionList(list) {
    const owner = list.parent;
    if (!owner) return false;
    if (owner.type === 'return_statement') return true;
    if (owner.type === 'var_spec') return sameNode(owner.childForFieldName('value'), list);
    if (owner.type === 'short_var_declaration' || owner.type === 'assignment_statement') {
        return sameNode(owner.childForFieldName('right'), list);
    }
    return false;
}

function goAssignmentTargetOf(callNode) {
    let n = callNode;
    let p = n.parent;
    let rhsIndex = 0;
    let rhsCount = 1;
    if (p && p.type === 'expression_list') {
        rhsCount = p.namedChildCount;
        for (let i = 0; i < p.namedChildCount; i++) {
            if (p.namedChild(i).id === n.id) { rhsIndex = i; break; }
        }
        n = p; p = n.parent;
    }
    if (!p || (p.type !== 'short_var_declaration' &&
        p.type !== 'assignment_statement' && p.type !== 'var_spec')) return undefined;
    if (p.type === 'assignment_statement') {
        const op = p.childForFieldName('operator');
        if (op && op.text !== '=') return undefined;
    }
    const isVarSpec = p.type === 'var_spec';
    const right = p.childForFieldName(isVarSpec ? 'value' : 'right');
    if (!right || right.id !== n.id) return undefined;
    const left = isVarSpec ? null : p.childForFieldName('left');
    if (!isVarSpec && !left) return undefined;
    const names = isVarSpec
        ? Array.from({ length: p.childCount }, (_, i) => ({
            child: p.child(i),
            field: p.fieldNameForChild(i),
        })).filter(({ field }) => field === 'name').map(({ child }) => child)
        : left.type === 'expression_list'
            ? Array.from({ length: left.namedChildCount }, (_, i) => left.namedChild(i))
            : [left];
    if (rhsCount > 1) {
        const target = names[rhsIndex];
        return target?.type === 'identifier' && target.text !== '_'
            ? { assignedTo: target.text } : undefined;
    }
    if (names.length > 1) {
        const targets = names
            .map((item, index) => ({ item, index }))
            .filter(({ item }) => item.type === 'identifier' && item.text !== '_')
            .map(({ item, index }) => ({ name: item.text, index }));
        if (targets.length === 0) return undefined;
        const [target, ...restTargets] = targets;
        const rest = restTargets.map(item => item.name);
        return {
            assignedTo: target.name,
            assignedTuple: true,
            assignedTupleIndex: target.index,
            assignedTupleTargets: targets,
            ...(rest.length > 0 && { assignedTupleRest: rest }),
        };
    }
    const target = names[0];
    if (target?.type !== 'identifier' || target.text === '_') return undefined;
    return { assignedTo: target.text };
}

function findCallsInCode(code, parser, options = {}) {
    const tree = parseTree(parser, code);
    const calls = [];
    const functionStack = [];  // Stack of { name, startLine, endLine }

    // Helper: extract first string-arg literal from a call_expression node.
    // Used by route extraction to capture path arg of http.HandleFunc("/p", h),
    // r.GET("/users", listUsers), and detect fmt.Sprintf("/users/%d", id).
    const { extractStringArg: _extractStringArg, extractSprintfPrefix: _extractSprintfPrefix } = require('./utils');
    const getFirstStringArg = (callNode) => {
        const argsNode = callNode.childForFieldName('arguments');
        if (!argsNode) return null;
        for (let i = 0; i < argsNode.namedChildCount; i++) {
            const arg = argsNode.namedChild(i);
            if (arg.type.endsWith('comment')) continue;
            // fmt.Sprintf interpolation
            if (arg.type === 'call_expression') {
                const inner = arg.childForFieldName('function');
                if (inner?.type === 'selector_expression') {
                    const operand = inner.childForFieldName('operand');
                    const field = inner.childForFieldName('field');
                    if (operand?.text === 'fmt' && field && /^Sprintf$/.test(field.text)) {
                        return _extractSprintfPrefix(arg);
                    }
                }
            }
            return _extractStringArg(arg);
        }
        return null;
    };
    // fix #383: the arguments of a route registration (`r.GET("/x", h, mw)`)
    // after its path: each argument's name, '<anonymous>' for a function
    // literal, the callee's name for a call, null for any other expression.
    // The router decides which one is the handler (gin: the last; echo: the
    // first, middleware follow it).
    const GO_ROUTE_VERBS = /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|CONNECT|TRACE|Any|Handle|HandleFunc|Get|Post|Put|Delete|Patch|Head|Options|Connect|Trace|All)$/;
    const GO_METHOD_FIRST = /^(Handle|Handler|HandlerFunc|Add|Match|Method|MethodFunc)$/;
    const goArgName = (arg) => {
        if (arg.type === 'identifier') return arg.text;
        if (arg.type === 'selector_expression') return arg.childForFieldName('field')?.text || null;
        if (arg.type === 'func_literal') return '<anonymous>';
        if (arg.type === 'call_expression') {
            const fn = arg.childForFieldName('function');
            if (fn?.type === 'identifier') return fn.text;
            if (fn?.type === 'selector_expression') return fn.childForFieldName('field')?.text || null;
        }
        return null;
    };
    const getHandlerArgs = (callNode, skip = 1) => {
        const argsNode = callNode.childForFieldName('arguments');
        if (!argsNode) return null;
        const out = [];
        let seen = 0;
        for (let i = 0; i < argsNode.namedChildCount; i++) {
            const arg = argsNode.namedChild(i);
            if (arg.type.endsWith('comment')) continue;
            if (seen++ < skip) continue;
            out.push(goArgName(arg));
        }
        return out.length > 0 ? out : null;
    };
    // A selector names a method constant only through an unshadowed
    // net/http import. Look up aliases lazily for files using this form.
    let httpAliases;
    const httpMethodName = node => {
        const pkg = node.childForFieldName('operand');
        const field = node.childForFieldName('field')?.text || '';
        if (pkg?.type !== 'identifier' || !/^Method(Get|Post|Put|Delete|Head|Patch|Options|Trace|Connect)$/.test(field)) return null;
        if (!httpAliases) {
            httpAliases = new Set();
            for (const spec of goImportSpecs(tree)) {
                if (spec.childForFieldName('path')?.text.slice(1, -1) === 'net/http') {
                    httpAliases.add(spec.childForFieldName('name')?.text || 'http');
                }
            }
        }
        return httpAliases.has(pkg.text) && !isShadowedByLocal(pkg, pkg.text)
            ? field.slice('Method'.length).toUpperCase() : null;
    };
    // An HTTP method expression: "GET" or http.MethodGet.
    const goHttpMethodOf = (node) => {
        if (!node) return null;
        const lit = _extractStringArg(node);
        // ALL and USE are wildcard methods in the bridge model.
        if (lit && !lit.interp && /^[A-Za-z][A-Za-z-]*$/.test(lit.value || '') &&
            !/^(ALL|USE)$/i.test(lit.value)) return lit.value;
        return node.type === 'selector_expression' ? httpMethodName(node) : null;
    };
    // fix #383: a registration that takes the method first
    // (`r.Handle(http.MethodGet, "/x", h)`, `e.Add("GET", "/x", h)`,
    // `e.Match([]string{"GET", "POST"}, "/x", h)`): its methods and path.
    const getMethodFirstRoute = (callNode) => {
        const argsNode = callNode.childForFieldName('arguments');
        if (!argsNode) return null;
        const args = [];
        for (let i = 0; i < argsNode.namedChildCount; i++) {
            const arg = argsNode.namedChild(i);
            if (!arg.type.endsWith('comment')) args.push(arg);
        }
        if (args.length < 3) return null;
        let methods = null;
        const single = goHttpMethodOf(args[0]);
        if (single) methods = [single];
        else if (args[0].type === 'composite_literal') {
            const body = args[0].childForFieldName('body');
            const items = [];
            for (let i = 0; body && i < body.namedChildCount; i++) {
                const element = body.namedChild(i);
                if (element.type.endsWith('comment')) continue;
                const value = element.type === 'literal_element' || element.type === 'element'
                    ? element.namedChild(0) : element;
                const method = goHttpMethodOf(value);
                if (!method) return null;
                items.push(method);
            }
            if (items.length > 0) methods = items;
        }
        if (!methods) return null;
        const pathLit = _extractStringArg(args[1]);
        if (!pathLit?.value || pathLit.interp) return null;
        return { methods: [...new Set(methods)], path: pathLit.value };
    };
    // fix #383: `http.NewRequest(method, url, body)` and
    // `NewRequestWithContext(ctx, method, url, body)`: the request's method
    // (a string or an `http.MethodX` constant) and URL are not the first
    // argument.
    const getRequestTarget = (callNode, name) => {
        const argsNode = callNode.childForFieldName('arguments');
        if (!argsNode) return null;
        const args = [];
        for (let i = 0; i < argsNode.namedChildCount; i++) {
            const arg = argsNode.namedChild(i);
            if (!arg.type.endsWith('comment')) args.push(arg);
        }
        const offset = name === 'NewRequestWithContext' ? 1 : 0;
        const methodNode = args[offset];
        const urlNode = args[offset + 1];
        if (!methodNode || !urlNode) return null;
        let method = null;
        const m = _extractStringArg(methodNode);
        if (m && !m.interp && m.value) method = m.value.toUpperCase();
        else if (methodNode.type === 'selector_expression') {
            const field = methodNode.childForFieldName('field')?.text || '';
            if (/^Method[A-Z][a-z]+$/.test(field)) method = field.slice('Method'.length).toUpperCase();
        }
        let url = null;
        if (urlNode.type === 'call_expression') {
            const inner = urlNode.childForFieldName('function');
            if (inner?.type === 'selector_expression' && inner.childForFieldName('operand')?.text === 'fmt' &&
                inner.childForFieldName('field')?.text === 'Sprintf') url = _extractSprintfPrefix(urlNode);
        } else {
            url = _extractStringArg(urlNode);
        }
        if (!url || !url.value) return null;
        return { url: url.value, ...(url.interp && { interp: true }), ...(method && { method }) };
    };
    // Skip common non-function identifiers when detecting callback arguments
    const GO_SKIP_IDENTS = new Set(['nil', 'true', 'false', 'err', 'ctx', 'context', 'iota']);
    // Track local closures per function scope. The declared result belongs
    // to the lexical value (not to a package-level function with the same
    // name), but it is still compiler-grade assignment-flow evidence.
    // scopeStartLine -> Map<name, { returnType?: string }>
    const closureScopes = new Map();
    // Track variable -> type mappings per function scope (scopeStartLine -> Map<varName, typeName>)
    const scopeTypes = new Map();
    // Package qualifier paired with an inferred/declared receiver type.
    const scopeTypeQualifiers = new Map();
    // Compiler-declared package variables are visible inside every function
    // unless a lexical declaration shadows the name (`var v *Viper`;
    // `func Set(...) { v.Set(...) }`). They are stored separately so local
    // scope restoration cannot erase them.
    const packageTypes = new ReceiverTypeMap();
    const packageTypeQualifiers = new Map();
    // Names whose scope type is a New*-prefix GUESS (fix #266) — per scope
    const scopeGuesses = new Map();
    // Open type switches whose binding is typed per clause (fix #425).
    const typeSwitches = [];
    // Container-typed variables (slice/map/array declared TYPE TEXT) for
    // range-element typing (fix #300, mux-measured): `for _, route := range
    // r.routes` types route from the field's declared []*Route. Element
    // types are compiler-true — Go range yields the container's element.
    // Keep the declaration node only for this walk. Its type name was
    // bound there, possibly before an alias shadowed it (fix #1037).
    const scopeContainerTypes = new Map();   // scopeStartLine -> Map<name, typeNode>
    const packageContainerTypes = new Map();
    // A copy or iteration can refer to an inner declaration that the
    // function-wide type map did not infer (a call returning a slice,
    // for example). In a file with aliases, do not let an older binding
    // supply the offset used to select a local type. Keep the type hint.
    let hasTypeAliases;
    const flowEvidence = (expression, target, origin) => {
        const source = expression?.type === 'selector_expression'
            ? expression.childForFieldName('operand') : expression;
        if (source?.type !== 'identifier') return origin;
        hasTypeAliases ??= tree.rootNode.descendantsOfType('type_alias').length > 0;
        if (!hasTypeAliases) return origin;
        const fn = goOuterFunction(source);
        if (!fn) return origin;
        const { declared } = goBindingFacts(fn);
        const name = source.text;
        const local = declared.get(name) || 0;
        if (local > 1 || declared.get(target) > 1 ||
            (local && (packageContainerTypes.has(name) || packageTypes.has(name)))) return { source: 'flow' };
        return origin;
    };
    // Local values bound from an indexed declared field. The file parser may
    // not own the receiver struct declaration, so preserve its exact root +
    // field provenance for project-index resolution after all files exist.
    const scopeIndexedSources = new Map();
    // Track function-typed parameter names per scope (scopeStartLine -> Set<name>)
    const funcParamScopes = new Map();
    // A literal may start on its enclosing function's first line. Its
    // temporary maps use the same line key. Restore the outer maps when
    // leaving the literal so later copies keep their binding evidence.
    const sameLineScopes = new Map();
    const localMaps = [scopeTypes, scopeTypeQualifiers, scopeContainerTypes,
        scopeIndexedSources, scopeGuesses, closureScopes, funcParamScopes];

    // Build set of import aliases for distinguishing pkg.Func() from obj.Method()
    // options.imports contains resolved alias names (e.g., 'utilversion' for renamed imports,
    // 'fmt' for standard imports). These come from fileEntry.importNames.
    const importAliases = new Set();
    if (options.imports) {
        for (const name of options.imports) {
            if (name && name !== '_' && name !== '.') importAliases.add(name);
        }
    }

    // Helper to check if a node creates a function scope
    const isFunctionNode = (node) => {
        return ['function_declaration', 'method_declaration', 'func_literal'].includes(node.type);
    };

    const extractTypeName = goTypeNameOf;
    const extractTypeQualifier = goTypeQualifierOf;

    // Build type map from function/method parameters and receiver.
    // Also returns funcParamNames: parameter names with function types (func(...) ...)
    // so calls to them can be skipped (they're local parameter calls, not global function calls).
    const buildScopeTypeMap = (node) => {
        const typeMap = new ReceiverTypeMap();
        const typeQualifierMap = new Map();
        const funcParamNames = new Set();
        const containerMap = new Map();

        // Method receiver: func (f *Framework) Method()
        if (node.type === 'method_declaration') {
            const receiverNode = node.childForFieldName('receiver');
            if (receiverNode) {
                for (let i = 0; i < receiverNode.namedChildCount; i++) {
                    const param = receiverNode.namedChild(i);
                    if (param.type === 'parameter_declaration') {
                        const nameNode = param.childForFieldName('name');
                        const typeNode = param.childForFieldName('type');
                        const typeName = extractTypeName(typeNode);
                        if (nameNode && typeName) {
                            typeMap.set(nameNode.text, typeName, 'annotation', param);
                            const qualifier = extractTypeQualifier(typeNode);
                            if (qualifier) typeQualifierMap.set(nameNode.text, qualifier);
                        }
                    }
                }
            }
        }

        // Function/method parameters
        // Go allows shared-type declarations: (adopt, release func(...) error)
        // childForFieldName('name') returns only the first name — iterate all identifier children
        const paramsNode = node.childForFieldName('parameters');
        if (paramsNode) {
            for (let i = 0; i < paramsNode.namedChildCount; i++) {
                const param = paramsNode.namedChild(i);
                if (param.type === 'parameter_declaration') {
                    const typeNode = param.childForFieldName('type');
                    if (!typeNode) continue;
                    // Collect all name identifiers in this declaration
                    const nameNodes = [];
                    for (let j = 0; j < param.namedChildCount; j++) {
                        const child = param.namedChild(j);
                        if (child.type === 'identifier') nameNodes.push(child);
                    }
                    if (nameNodes.length === 0) continue;
                    if (typeNode.type === 'function_type') {
                        for (const nn of nameNodes) funcParamNames.add(nn.text);
                    } else if (CONTAINER_TYPE_NODES.has(typeNode.type)) {
                        // Container-typed parameter (fix #300): the range
                        // VALUE var over it gets the element type.
                        for (const nn of nameNodes) containerMap.set(nn.text, typeNode);
                    } else {
                        const typeName = extractTypeName(typeNode);
                        if (typeName) {
                            const qualifier = extractTypeQualifier(typeNode);
                            for (const nn of nameNodes) {
                                typeMap.set(nn.text, typeName, 'annotation', node);
                                if (qualifier) typeQualifierMap.set(nn.text, qualifier);
                            }
                        }
                    }
                }
            }
        }

        return { typeMap, typeQualifierMap, funcParamNames, containerMap };
    };

    // Helper to extract function name from a function node
    const extractFunctionName = (node) => {
        if (node.type === 'function_declaration') {
            const nameNode = node.childForFieldName('name');
            return nameNode?.text || '<anonymous>';
        }
        if (node.type === 'method_declaration') {
            const nameNode = node.childForFieldName('name');
            return nameNode?.text || '<anonymous>';
        }
        if (node.type === 'func_literal') {
            return '<anonymous>';
        }
        return '<anonymous>';
    };

    // Helper to get current enclosing function. Return-flow assignments are
    // keyed by function scope, so a captured receiver needs the complete
    // lexical path back to the scope that binds it. Start at the binding
    // scope (rather than every outer function) so a parameter/local that
    // shadows the same name cannot inherit an unrelated outer flow entry.
    const getCurrentEnclosingFunction = (refNode = null, name = null) => {
        if (functionStack.length === 0) return null;
        const allScopes = functionStack.map(scope => scope.startLine);
        let scopeChain = [allScopes[allScopes.length - 1]];
        if (refNode && name) {
            const bindingScope = bindingScopeOf(refNode, name);
            const bindingIndex = allScopes.lastIndexOf(bindingScope);
            if (bindingIndex >= 0) scopeChain = allScopes.slice(bindingIndex);
        }
        return {
            ...functionStack[functionStack.length - 1],
            scopeChain,
        };
    };

    // Resolve a local closure through the lexical function-scope chain.
    const getLocalClosure = (name) => {
        for (let i = functionStack.length - 1; i >= 0; i--) {
            const scope = closureScopes.get(functionStack[i].startLine);
            if (scope?.has(name)) return scope.get(name);
        }
        return null;
    };

    // Check if name is a function-typed parameter (e.g., match func(Object) bool)
    // Calls to these are local parameter invocations, not global function calls
    const isFuncTypedParam = (name) => {
        for (let i = functionStack.length - 1; i >= 0; i--) {
            const scope = funcParamScopes.get(functionStack[i].startLine);
            if (scope?.has(name)) return true;
        }
        return false;
    };

    // Look up variable type from scope chain
    const getReceiverType = (varName, refNode, evidence = false) => {
        const bindingScope = refNode
            ? bindingScopeOf(refNode, varName) : null;
        for (let i = functionStack.length - 1; i >= 0; i--) {
            const scopeStart = functionStack[i].startLine;
            const typeMap = scopeTypes.get(scopeStart);
            if (typeMap?.has(varName)) return evidence ? typeMap.fields(varName) : typeMap.get(varName);
            if (bindingScope === scopeStart) return undefined;
        }
        return refNode && isShadowedByLocal(refNode, varName)
            ? undefined : (evidence ? packageTypes.fields(varName) : packageTypes.get(varName));
    };
    const getReceiverTypeQualifier = (varName, refNode) => {
        const bindingScope = refNode
            ? bindingScopeOf(refNode, varName) : null;
        for (let i = functionStack.length - 1; i >= 0; i--) {
            const scopeStart = functionStack[i].startLine;
            const qualifiers = scopeTypeQualifiers.get(scopeStart);
            if (qualifiers?.has(varName)) return qualifiers.get(varName);
            if (bindingScope === scopeStart) return undefined;
        }
        return refNode && isShadowedByLocal(refNode, varName)
            ? undefined : packageTypeQualifiers.get(varName);
    };
    const getIndexedSource = (varName, refNode) => {
        const bindingScope = refNode
            ? bindingScopeOf(refNode, varName) : null;
        for (let i = functionStack.length - 1; i >= 0; i--) {
            const scopeStart = functionStack[i].startLine;
            const sources = scopeIndexedSources.get(scopeStart);
            if (sources?.has(varName)) return sources.get(varName);
            if (bindingScope === scopeStart) return undefined;
        }
        return undefined;
    };
    // Compiler-true receiver type from a composite-literal receiver
    // expression (fix #298, websocket-measured — the #220(7) typing-sources
    // family): `(&Kit{...}).Run`, `(&net.Dialer{}).DialContext(...)`,
    // `Kit{}.Walk(...)`. Unwraps parens and the & — the literal's TYPE is the
    // receiver's dynamic type. Anonymous types (slice/map/array/struct
    // literals) return null: they never receive project methods.
    const literalReceiverInfo = (operandNode) => {
        let n = operandNode;
        if (n?.type === 'parenthesized_expression') {
            n = n.namedChildCount > 0 ? n.namedChild(0) : null;
        }
        if (n?.type === 'unary_expression') {
            n = n.namedChildCount > 0 ? n.namedChild(0) : null;
        }
        if (!n || n.type !== 'composite_literal') return null;
        let typeNode = n.childForFieldName('type');
        if (typeNode?.type === 'generic_type') {
            typeNode = typeNode.namedChildCount > 0 ? typeNode.namedChild(0) : null;
        }
        if (typeNode?.type === 'qualified_type') {
            const pkg = typeNode.childForFieldName('package')?.text;
            const name = typeNode.childForFieldName('name')?.text;
            return name
                ? { receiverType: name, ...(pkg && { receiverTypeQualifier: pkg }) }
                : null;
        }
        if (typeNode?.type === 'type_identifier') {
            return { receiverType: typeNode.text };
        }
        return null;
    };
    // A parenthesized selector operand (fix #425): `(*T).M`, `(T).M` and
    // `(*pkg.T).M` are method expressions that name type T's method M as
    // `T.M` does (Go spec, Method expressions); `(*p).M` and `(&v).M` select
    // the method of a value. The operand reduces to the name it holds, an
    // identifier or a package-qualified name, resolved like the unwrapped
    // form; a written instantiated type (`(*Pair[int, string]).M`) names its
    // generic type. null for any other parenthesized expression.
    const methodOperandOf = (operandNode) => {
        if (operandNode?.type !== 'parenthesized_expression') return null;
        let n = operandNode;
        const unparen = () => {
            while (n?.type === 'parenthesized_expression') n = n.namedChildCount === 1 ? n.namedChild(0) : null;
        };
        unparen();
        if (n?.type === 'unary_expression' && ['*', '&'].includes(n.child(0)?.type)) {
            n = n.childForFieldName('operand');
            unparen();
        }
        if (n?.type === 'type_instantiation_expression') {
            let t = n.childForFieldName('type');
            if (t?.type === 'pointer_type') t = t.namedChildCount === 1 ? t.namedChild(0) : null;
            if (t?.type === 'type_identifier') return { node: t, name: t.text, writtenType: true };
            if (t?.type === 'qualified_type') {
                const pkg = t.childForFieldName('package');
                const name = t.childForFieldName('name');
                return pkg && name && isPackageQualifier(pkg, pkg.text)
                    ? { node: t, name: name.text, qualifier: pkg.text, writtenType: true } : null;
            }
            return null;
        }
        if (n?.type === 'identifier') return { node: n, name: n.text };
        if (n?.type === 'selector_expression') {
            const pkg = n.childForFieldName('operand');
            const name = n.childForFieldName('field');
            if (pkg?.type === 'identifier' && name && isPackageQualifier(pkg, pkg.text)) {
                return { node: n, name: name.text, qualifier: pkg.text, packageNode: pkg };
            }
        }
        return null;
    };
    // A selector VALUE (fix #425: one record shape for every value position,
    // which used to repeat it per position): `obj.method` (a method value),
    // `pkg.Func` (a package-qualified function reference), `T.M` / `(*T).M`
    // (a method expression) and `(&T{..}).M`. A receiver no local binds
    // names a package-level declaration (`receiverPackageLevel`): the
    // package's type of that name makes the value a method expression.
    const selectorValueRecord = (valueNode, extra = {}, bindingEnclosing = false) => {
        const fieldNode = valueNode.childForFieldName('field');
        let operandNode = valueNode.childForFieldName('operand');
        if (!fieldNode || !operandNode) return null;
        const methodOperand = methodOperandOf(operandNode);
        let qualifiedOperand = null;
        if (methodOperand?.qualifier) qualifiedOperand = methodOperand;
        else if (methodOperand && !methodOperand.writtenType) operandNode = methodOperand.node;
        const receiver = qualifiedOperand ? undefined : operandNode.type === 'identifier'
            ? operandNode.text : methodOperand?.writtenType ? methodOperand.name : undefined;
        // `pkg.Func` as a value is a package-qualified function
        // reference, never a method value (fix #378).
        const pkgValue = !methodOperand && isPackageQualifier(operandNode, receiver);
        let receiverTypeEvidence;
        let receiverType = receiver && !methodOperand?.writtenType
            ? getReceiverType(receiver, operandNode) : undefined;
        let receiverTypeQualifier = receiverType
            ? getReceiverTypeQualifier(receiver, operandNode) : undefined;
        // Composite-literal receiver (fix #298): the literal's type is
        // compiler-true, never guessed.
        if (!receiver && !receiverType && !qualifiedOperand) {
            const lit = literalReceiverInfo(operandNode);
            if (lit) {
                receiverType = lit.receiverType;
                receiverTypeEvidence = typeOrigin('constructor', operandNode);
                receiverTypeQualifier = lit.receiverTypeQualifier;
            }
        }
        const packageLevel = !!(receiver && !pkgValue && !receiverType &&
            (methodOperand?.writtenType || !isShadowedByLocal(operandNode, receiver)) &&
            !importAliases.has(receiver));
        const enclosingFunction = bindingEnclosing && receiver && !methodOperand?.writtenType
            ? getCurrentEnclosingFunction(operandNode, receiver)
            : getCurrentEnclosingFunction();
        return {
            name: fieldNode.text,
            // #223 name-node convention: the field's own line.
            line: fieldNode.startPosition.row + 1,
            column: fieldNode.startPosition.column,
            isMethod: !pkgValue,
            ...(pkgValue && { isFunctionReference: true }),
            receiver,
            ...(receiverType && { receiverType, ...(receiverTypeEvidence ? { receiverTypeSource: 'constructor', receiverTypeEvidence } : getReceiverType(receiver, valueNode, true) || { receiverTypeSource: 'unknown' }) }),
            ...(receiverTypeQualifier && { receiverTypeQualifier }),
            ...(receiverType && receiver && isGuessedType(receiver) && { receiverTypeGuessed: true }),
            ...(packageLevel && { receiverPackageLevel: true }),
            ...(qualifiedOperand && {
                receiverRoot: qualifiedOperand.qualifier,
                receiverField: qualifiedOperand.name,
                receiverRootIsModule: true,
            }),
            enclosingFunction,
            isPotentialCallback: true,
            uncertain: false,
            ...extra,
        };
    };
    // Is the FIRST scope-chain hit for this variable a New*-prefix GUESS
    // (fix #266, viper-measured)? `registry := NewCodecRegistry()` types
    // registry as 'CodecRegistry' by NAME CONVENTION — the actual return
    // annotation says *DefaultCodecRegistry. Guess-grade types help
    // resolution but must never be exclusion evidence; findCallers lets
    // the compiler-checked return-type flow map override them.
    const isGuessedType = (varName) => {
        for (let i = functionStack.length - 1; i >= 0; i--) {
            const typeMap = scopeTypes.get(functionStack[i].startLine);
            if (typeMap?.has(varName)) {
                return !!scopeGuesses.get(functionStack[i].startLine)?.has(varName);
            }
        }
        return false;
    };
    // Range-element typing helpers (fix #300). Container type TEXT for a
    // variable declared as a slice/map/array; element extraction from that
    // text; and a lazily built same-file struct→fields map so a selector
    // iterable (`range r.routes`) resolves through the receiver's struct.
    const lookupContainerType = (varName) => {
        for (let i = functionStack.length - 1; i >= 0; i--) {
            const m = scopeContainerTypes.get(functionStack[i].startLine);
            if (m?.has(varName)) return m.get(varName);
        }
        return packageContainerTypes.get(varName);
    };
    const CONTAINER_TYPE_NODES = new Set(['slice_type', 'map_type', 'array_type']);
    const containerElementType = (typeText) => {
        if (!typeText) return null;
        const t = String(typeText).trim();
        let m = t.match(/^\[\d*\]\s*(.+)$/s);          // []T and [N]T
        if (!m) m = t.match(/^map\[[^\]]+\]\s*(.+)$/s); // map[K]V → V
        if (!m) return null;
        const el = m[1].trim().replace(/^\*/, '').trim();
        const qm = el.match(/^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/);
        if (qm) return { type: qm[2], qualifier: qm[1] };
        return /^[A-Za-z_]\w*$/.test(el) ? { type: el, qualifier: null } : null;
    };
    let structFieldsCache = null;
    const getStructFields = () => {
        if (structFieldsCache) return structFieldsCache;
        structFieldsCache = new Map();
        const stack = [tree.rootNode];
        while (stack.length > 0) {
            const n = stack.pop();
            if (n.type === 'type_declaration') {
                for (let i = 0; i < n.namedChildCount; i++) {
                    const spec = n.namedChild(i);
                    if (spec.type !== 'type_spec') continue;
                    const nameNode = spec.childForFieldName('name');
                    const typeNode = spec.childForFieldName('type');
                    if (!nameNode || typeNode?.type !== 'struct_type') continue;
                    const fields = new Map();
                    for (let j = 0; j < typeNode.namedChildCount; j++) {
                        const list = typeNode.namedChild(j);
                        if (list.type !== 'field_declaration_list') continue;
                        for (let k = 0; k < list.namedChildCount; k++) {
                            const fd = list.namedChild(k);
                            if (fd.type !== 'field_declaration') continue;
                            const ftype = fd.childForFieldName('type');
                            if (!ftype) continue;
                            for (let x = 0; x < fd.namedChildCount; x++) {
                                const fn = fd.namedChild(x);
                                if (fn.type === 'field_identifier') fields.set(fn.text, ftype);
                            }
                        }
                    }
                    structFieldsCache.set(nameNode.text, fields);
                }
                continue;
            }
            for (let i = 0; i < n.namedChildCount; i++) stack.push(n.namedChild(i));
        }
        return structFieldsCache;
    };
    const containerTypeOf = (node) => {
        if (node?.type === 'selector_expression') {
            const operand = node.childForFieldName('operand');
            const field = node.childForFieldName('field');
            if (operand?.type === 'identifier' && field &&
                !isGuessedType(operand.text)) {
                const rootType = getReceiverType(operand.text, operand);
                if (rootType) {
                    return getStructFields().get(rootType)?.get(field.text) || null;
                }
            }
        } else if (node?.type === 'identifier') {
            return lookupContainerType(node.text);
        }
        return null;
    };

    // fix #203 (Go): is a bare-identifier function REFERENCE shadowed by an
    // enclosing func-literal/function parameter, method receiver, range/init
    // binding, or a := / var local declared before use? grpc-go-measured:
    // `&clusterInfo{unsubscribe: unsubscribe}` inside `func(ref int32,
    // unsubscribe func())` references the parameter, never a same-name
    // package symbol. The enclosing INDEXED symbol's params are checked at
    // query time in findCallers — func-literal params and block locals are
    // only visible here. (Rust/Java need no equivalent: their parsers emit
    // no bare-identifier callback references — Rust only obj.method field
    // expressions, Java only :: method references.)
    const _paramListDeclares = (paramsNode, name) => {
        if (!paramsNode) return false;
        for (let i = 0; i < paramsNode.namedChildCount; i++) {
            const pd = paramsNode.namedChild(i);
            if (pd.type !== 'parameter_declaration' && pd.type !== 'variadic_parameter_declaration') continue;
            // Go allows several names per declaration: `a, b int`
            for (let j = 0; j < pd.namedChildCount; j++) {
                const c = pd.namedChild(j);
                if (c.type === 'identifier' && c.text === name) return true;
            }
        }
        return false;
    };
    const _declaresLocal = (stmt, name, refNode) => {
        if (!stmt) return false;
        // The declaration CONTAINING the reference is not a shadow: in
        // `unsubscribe := unsubscribe` the RHS names the OUTER binding —
        // Go's := declares the LHS only after the statement.
        if (stmt.startIndex <= refNode.startIndex && stmt.endIndex >= refNode.endIndex) return false;
        if (stmt.type === 'short_var_declaration') {
            const left = stmt.childForFieldName('left');
            if (left) {
                for (let i = 0; i < left.namedChildCount; i++) {
                    const id = left.namedChild(i);
                    if (id.type === 'identifier' && id.text === name) return true;
                }
            }
        } else if (stmt.type === 'var_declaration') {
            for (let i = 0; i < stmt.namedChildCount; i++) {
                const spec = stmt.namedChild(i);
                if (spec.type !== 'var_spec') continue;
                for (let j = 0; j < spec.namedChildCount; j++) {
                    const id = spec.namedChild(j);
                    if (id.type === 'identifier' && id.text === name) return true;
                }
            }
        }
        return false;
    };
    const lexicalBindingScopeStart = (refNode, name) => {
        const owningFunctionStart = (node) => {
            for (let current = node; current; current = current.parent) {
                if (isFunctionNode(current)) {
                    return current.startPosition.row + 1;
                }
            }
            return null;
        };
        for (let p = refNode.parent; p; p = p.parent) {
            if (p.type === 'block') {
                for (let i = 0; i < p.namedChildCount; i++) {
                    const stmt = p.namedChild(i);
                    if (stmt.startIndex >= refNode.startIndex) break; // declaration-before-use
                    if (_declaresLocal(stmt, name, refNode)) {
                        return owningFunctionStart(p);
                    }
                }
            } else if (p.type === 'for_statement') {
                for (let i = 0; i < p.namedChildCount; i++) {
                    const c = p.namedChild(i);
                    if (c.type === 'range_clause') {
                        const left = c.childForFieldName('left');
                        if (left) {
                            for (let j = 0; j < left.namedChildCount; j++) {
                                const id = left.namedChild(j);
                                if (id.type === 'identifier' && id.text === name) {
                                    return owningFunctionStart(p);
                                }
                            }
                        }
                    } else if (c.type === 'for_clause') {
                        if (_declaresLocal(c.childForFieldName('initializer'), name, refNode)) {
                            return owningFunctionStart(p);
                        }
                    }
                }
            } else if (p.type === 'if_statement' || p.type === 'expression_switch_statement' ||
                p.type === 'type_switch_statement') {
                if (_declaresLocal(p.childForFieldName('initializer'), name, refNode)) {
                    return owningFunctionStart(p);
                }
                // if/switch initializers are plain named children in some
                // grammar versions; type switches bind `v := x.(type)`
                for (let i = 0; i < p.namedChildCount; i++) {
                    const c = p.namedChild(i);
                    if (c.type === 'short_var_declaration' &&
                        _declaresLocal(c, name, refNode)) {
                        return owningFunctionStart(p);
                    }
                    if (p.type === 'type_switch_statement' && c.type === 'expression_list' &&
                        c.nextSibling?.type === ':=') {
                        for (let j = 0; j < c.namedChildCount; j++) {
                            const id = c.namedChild(j);
                            if (id.type === 'identifier' && id.text === name) {
                                return owningFunctionStart(p);
                            }
                        }
                    }
                }
            } else if (p.type === 'func_literal' || p.type === 'function_declaration' ||
                p.type === 'method_declaration') {
                if (_paramListDeclares(p.childForFieldName('parameters'), name)) {
                    return p.startPosition.row + 1;
                }
                if (p.type === 'method_declaration' &&
                    _paramListDeclares(p.childForFieldName('receiver'), name)) {
                    return p.startPosition.row + 1;
                }
            }
        }
        return null;
    };
    // Names the file binds locally anywhere (a superset of every binding
    // form lexicalBindingScopeStart recognizes), from one native query: a
    // package qualifier no local ever spells cannot be shadowed, so the
    // per-reference upward scope scan is skipped (fix #365).
    let localBindingNames = null;
    const locallyBound = (name) => {
        if (!localBindingNames) {
            localBindingNames = new Set();
            const collect = (node) => {
                for (const child of node.namedChildren) {
                    if (child.type === 'identifier') localBindingNames.add(child.text);
                }
            };
            for (const node of tree.rootNode.descendantsOfType([
                'short_var_declaration', 'range_clause', 'type_switch_statement',
                'var_spec', 'parameter_declaration', 'variadic_parameter_declaration',
            ])) {
                collect(node);
                for (const child of node.namedChildren) {
                    if (child.type === 'expression_list') collect(child);
                }
            }
        }
        return localBindingNames.has(name);
    };
    // One climb per reference: receiver typing and the package-scope test
    // ask the same question of the same node (fix #399).
    const bindingScopes = new Map();
    const bindingScopeOf = (refNode, name) => {
        if (!locallyBound(name)) return null;
        const key = `${refNode.startIndex}\0${name}`;
        if (bindingScopes.has(key)) return bindingScopes.get(key);
        const scope = lexicalBindingScopeStart(refNode, name);
        bindingScopes.set(key, scope);
        return scope;
    };
    const isShadowedByLocal = (refNode, name) => bindingScopeOf(refNode, name) != null;
    let fileLevelNameSet = null;
    const fileLevelNames = () => (fileLevelNameSet || (fileLevelNameSet = goFileLevelNames(tree.rootNode)));
    let fileVarNameSet = null;
    const fileVarNames = () => (fileVarNameSet || (fileVarNameSet = goFileLevelNames(tree.rootNode, true)));
    // An identifier operand naming an import that no local binding shadows
    // is a package qualifier: `pkg.Name` then denotes a package-level
    // symbol (function, type, var or const), never a member of a value.
    const isPackageQualifier = (operandNode, receiver) => !!(receiver &&
        importAliases.has(receiver) && !isShadowedByLocal(operandNode, receiver));

    // Go package declarations are in scope throughout the file, including
    // function bodies preceding the declaration. Locals still enter in order.
    const recordVarDeclaration = (node, scopeKey) => {
        const varTypeMap = scopeKey == null ? packageTypes : scopeTypes.get(scopeKey);
        const varQualifierMap = scopeKey == null
            ? packageTypeQualifiers : scopeTypeQualifiers.get(scopeKey);
        if (varTypeMap) {
            const varContainerMap = scopeKey == null
                ? packageContainerTypes : scopeContainerTypes.get(scopeKey);
            const recordSpec = (spec) => {
                if (spec.type !== 'var_spec') return;
                const declaredType = spec.childForFieldName('type');
                // Container-typed declaration (fix #300): `var routes
                // []*Route` feeds range-element typing.
                if (declaredType && CONTAINER_TYPE_NODES.has(declaredType.type) &&
                    varContainerMap) {
                    for (let j = 0; j < spec.namedChildCount; j++) {
                        const id = spec.namedChild(j);
                        if (id.type === 'identifier') {
                            varContainerMap.set(id.text, declaredType);
                        }
                    }
                    return;
                }
                let typeName = extractTypeName(spec.childForFieldName('type'));
                let qualifier = typeName
                    ? extractTypeQualifier(spec.childForFieldName('type')) : null;
                let origin = declaredType;
                let source = 'annotation';
                if (!typeName) {
                    // var cstDialer = Dialer{...} — the initializer's
                    // composite-literal type IS the variable's type
                    // (fix #298, websocket-measured: `d := cstDialer`
                    // copies then call DialContext). Single-value specs
                    // only; multi-value pairing stays untyped.
                    const valueNode = spec.childForFieldName('value');
                    let init = valueNode?.type === 'expression_list' &&
                        valueNode.namedChildCount === 1
                        ? valueNode.namedChild(0) : null;
                    if (init?.type === 'unary_expression') {
                        init = init.namedChildCount > 0 ? init.namedChild(0) : null;
                    }
                    if (init?.type === 'composite_literal') {
                        const tn = init.childForFieldName('type');
                        typeName = extractTypeName(tn);
                        qualifier = extractTypeQualifier(tn);
                        origin = init;
                        source = 'constructor';
                    }
                    if (!typeName) return;
                }
                for (let j = 0; j < spec.namedChildCount; j++) {
                    const id = spec.namedChild(j);
                    if (id.type === 'identifier') {
                        varTypeMap.set(id.text, typeName, source, origin);
                        if (qualifier) varQualifierMap?.set(id.text, qualifier);
                        else varQualifierMap?.delete(id.text);
                        if (scopeKey != null) {
                            scopeGuesses.get(scopeKey)?.delete(id.text);
                        }
                    }
                }
            };
            for (let i = 0; i < node.namedChildCount; i++) {
                const c = node.namedChild(i);
                if (c.type === 'var_spec') recordSpec(c);
                else if (c.type === 'var_spec_list') {
                    for (let j = 0; j < c.namedChildCount; j++) recordSpec(c.namedChild(j));
                }
            }
        }
    };
    for (const declaration of tree.rootNode.namedChildren) {
        if (declaration.type === 'var_declaration') recordVarDeclaration(declaration, null);
    }

    traverseTree(tree.rootNode, (node) => {
        // Track function entry
        if (isFunctionNode(node)) {
            const entry = {
                name: extractFunctionName(node),
                startLine: node.startPosition.row + 1,
                endLine: node.endPosition.row + 1
            };
            if (functionStack.at(-1)?.startLine === entry.startLine) {
                sameLineScopes.set(entry, localMaps.map(map => map.get(entry.startLine)));
                // These two maps are updated in place. Nested functions
                // can read outer entries, but writes belong to the literal.
                const closures = closureScopes.get(entry.startLine);
                const guesses = scopeGuesses.get(entry.startLine);
                if (closures) closureScopes.set(entry.startLine, new Map(closures));
                if (guesses) scopeGuesses.set(entry.startLine, new Set(guesses));
            }
            functionStack.push(entry);
            const { typeMap, typeQualifierMap, funcParamNames, containerMap } = buildScopeTypeMap(node);
            scopeTypes.set(entry.startLine, typeMap);
            scopeTypeQualifiers.set(entry.startLine, typeQualifierMap);
            scopeContainerTypes.set(entry.startLine, containerMap || new Map());
            scopeIndexedSources.set(entry.startLine, new Map());
            if (funcParamNames.size > 0) {
                funcParamScopes.set(entry.startLine, funcParamNames);
            }
        }

        // Range-element typing (fix #300, mux-measured): `for _, route :=
        // range r.routes` — the VALUE variable's compile-time type is the
        // container's element type. Sources: a selector iterable whose root
        // is a typed var and whose field's declaring struct lives in this
        // file (declared field text `[]*Route`), or an identifier iterable
        // declared/parameterized with a container type. Only the two-var
        // form's SECOND variable is typed (single-var range yields the
        // index/key); untypeable shapes stay untyped — never guessed.
        if (node.type === 'range_clause' && functionStack.length > 0) {
            const left = node.childForFieldName('left');
            const right = node.childForFieldName('right');
            const vars = left && left.type === 'expression_list'
                ? Array.from({ length: left.namedChildCount }, (_, i) => left.namedChild(i))
                : [];
            const valueVar = vars.length === 2 && vars[1].type === 'identifier' &&
                vars[1].text !== '_' ? vars[1].text : null;
            if (valueVar && right) {
                const container = containerTypeOf(right);
                const el = containerElementType(container?.text);
                if (el) {
                    const scopeKey = functionStack[functionStack.length - 1].startLine;
                    const typeMap = scopeTypes.get(scopeKey);
                    if (typeMap) {
                        typeMap.set(valueVar, el.type, flowEvidence(right, valueVar, typeOrigin('flow', container)));
                        const qualifiers = scopeTypeQualifiers.get(scopeKey);
                        if (el.qualifier) qualifiers?.set(valueVar, el.qualifier);
                        else qualifiers?.delete(valueVar);
                        scopeGuesses.get(scopeKey)?.delete(valueVar);
                    }
                }
            }
        }

        // Type switch bindings (fix #425): in `switch v := x.(type)`, a
        // clause listing exactly one type gives v that type; a clause of
        // several types and the default clause give v the type of x (Go
        // spec, Type switches). The binding is the switch's own: the outer
        // meaning of the name returns after the switch (onLeave).
        if (node.type === 'type_switch_statement' && functionStack.length > 0) {
            const alias = node.childForFieldName('alias');
            const id = alias?.type === 'expression_list' && alias.namedChildCount === 1
                ? alias.namedChild(0) : alias;
            if (id?.type === 'identifier' && id.text !== '_') {
                const scopeKey = functionStack[functionStack.length - 1].startLine;
                const typeMap = scopeTypes.get(scopeKey);
                const qualifiers = scopeTypeQualifiers.get(scopeKey);
                const value = node.childForFieldName('value');
                const valueType = value?.type === 'identifier' && !isGuessedType(value.text)
                    ? getReceiverType(value.text, value) : undefined;
                typeSwitches.push({
                    node, name: id.text, scopeKey, typeMap, qualifiers,
                    valueType,
                    valueQualifier: valueType ? getReceiverTypeQualifier(value.text, value) : undefined,
                    valueEvidence: valueType ? getReceiverType(value.text, value, true) : undefined,
                    saved: typeMap?.has(id.text) ? {
                        type: typeMap.get(id.text), origin: typeMap.origins.get(id.text),
                        qualifier: qualifiers?.get(id.text),
                        guessed: !!scopeGuesses.get(scopeKey)?.has(id.text),
                    } : null,
                });
            }
        }
        if ((node.type === 'type_case' || node.type === 'default_case') &&
            typeSwitches.length > 0 && sameNode(typeSwitches.at(-1).node, node.parent)) {
            const sw = typeSwitches.at(-1);
            const types = node.type === 'type_case' ? node.childrenForFieldName('type') : [];
            let typeName = null;
            let qualifier = null;
            let origin = null;
            if (types.length === 1) {
                typeName = extractTypeName(types[0]);
                qualifier = typeName ? extractTypeQualifier(types[0]) : null;
                origin = { source: 'type-assertion', node: types[0] };
            } else if (sw.valueType) {
                typeName = sw.valueType;
                qualifier = sw.valueQualifier || null;
            }
            if (sw.typeMap) {
                if (typeName) {
                    if (origin) sw.typeMap.set(sw.name, typeName, origin.source, origin.node);
                    else sw.typeMap.set(sw.name, typeName, sw.valueEvidence?.receiverTypeEvidence || 'flow');
                    if (qualifier) sw.qualifiers?.set(sw.name, qualifier);
                    else sw.qualifiers?.delete(sw.name);
                } else {
                    sw.typeMap.delete(sw.name);
                    sw.qualifiers?.delete(sw.name);
                }
                scopeGuesses.get(sw.scopeKey)?.delete(sw.name);
            }
        }

        // Track local variable types from composite literals and typed assignments
        // e.g., s := &Status{...} → s has type Status
        //        registry := Registry{...} → registry has type Registry
        if (node.type === 'short_var_declaration' && functionStack.length > 0) {
            const left = node.childForFieldName('left');
            const right = node.childForFieldName('right');
            if (left && right) {
                const names = left.type === 'expression_list'
                    ? Array.from({ length: left.namedChildCount }, (_, i) => left.namedChild(i))
                          .filter(n => n.type === 'identifier').map(n => n.text)
                    : left.type === 'identifier' ? [left.text] : [];
                const values = right.type === 'expression_list'
                    ? Array.from({ length: right.namedChildCount }, (_, i) => right.namedChild(i))
                    : [right];
                const scopeKey = functionStack[functionStack.length - 1].startLine;
                const typeMap = scopeTypes.get(scopeKey);
                if (typeMap && names.length > 0 && values.length > 0) {
                    for (let vi = 0; vi < Math.min(names.length, values.length); vi++) {
                        const val = values[vi];
                        let typeName = null;
                        let typeQualifier = null;
                        let typeGuessed = false;
                        let indexedSource = null;
                        let flowOrigin;
                        // &Type{...} or Type{...}
                        if (val.type === 'composite_literal') {
                            const typeNode = val.childForFieldName('type');
                            if (typeNode && CONTAINER_TYPE_NODES.has(typeNode.type)) {
                                // xs := []*Route{...} — container literal
                                // feeds range-element typing (fix #300).
                                scopeContainerTypes.get(scopeKey)
                                    ?.set(names[vi], typeNode);
                                continue;
                            }
                            typeName = extractTypeName(typeNode);
                            typeQualifier = extractTypeQualifier(typeNode);
                        } else if (val.type === 'unary_expression' && val.childCount > 0) {
                            for (let ci = 0; ci < val.namedChildCount; ci++) {
                                const ch = val.namedChild(ci);
                                if (ch.type === 'composite_literal') {
                                    const typeNode = ch.childForFieldName('type');
                                    typeName = extractTypeName(typeNode);
                                    typeQualifier = extractTypeQualifier(typeNode);
                                    break;
                                }
                            }
                        } else if (val.type === 'call_expression') {
                            // NewFoo() or pkg.NewFoo() → infer type as Foo
                            const callFuncNode = val.childForFieldName('function');
                            if (callFuncNode) {
                                const callName = callFuncNode.type === 'identifier'
                                    ? callFuncNode.text
                                    : callFuncNode.type === 'selector_expression'
                                        ? callFuncNode.childForFieldName('field')?.text
                                        : null;
                                if (callName && /^New[A-Z]/.test(callName)) {
                                    // NAME CONVENTION, not compiler truth (fix
                                    // #266): NewCodecRegistry() returns
                                    // *DefaultCodecRegistry. Marked a guess so
                                    // the return-type flow map can override it
                                    // and exclusions never trust it.
                                    typeName = callName.slice(3);
                                    if (!typeName || !/^[A-Z]/.test(typeName)) typeName = null;
                                    if (typeName) typeGuessed = true;
                                } else if (callFuncNode.type === 'identifier' &&
                                    callFuncNode.text === 'new') {
                                    // buf := new(bytes.Buffer) — the builtin
                                    // allocator returns *T (fix #220,
                                    // cobra-measured: buf.String() is
                                    // bytes.Buffer's, never a project method).
                                    // The argument parses as an expression:
                                    // identifier or selector_expression.
                                    const args = val.childForFieldName('arguments');
                                    const argNode = args && args.namedChild(0);
                                    if (argNode) {
                                        typeName = argNode.type === 'identifier'
                                            ? argNode.text
                                            : argNode.type === 'selector_expression'
                                                ? argNode.childForFieldName('field')?.text || null
                                                : extractTypeName(argNode);
                                        if (argNode.type === 'selector_expression') {
                                            typeQualifier = argNode.childForFieldName('operand')?.text || null;
                                        } else {
                                            typeQualifier = extractTypeQualifier(argNode);
                                        }
                                    }
                                }
                            }
                        } else if (val.type === 'index_expression') {
                            // child, ok := holder.children[key] — map lookup
                            // and slice/array indexing yield the container's
                            // declared element type. In a comma-ok lookup the
                            // first LHS receives the value; the existing
                            // single-RHS pairing already selects that target.
                            const container = val.childForFieldName('operand');
                            const declared = containerTypeOf(container);
                            const element = containerElementType(declared?.text);
                            if (element) {
                                typeName = element.type;
                                typeQualifier = element.qualifier;
                                flowOrigin = flowEvidence(container, names[vi], typeOrigin('flow', declared));
                            }
                            if (container?.type === 'selector_expression') {
                                const root = container.childForFieldName('operand');
                                const field = container.childForFieldName('field');
                                if (root?.type === 'identifier' && field &&
                                    !isGuessedType(root.text)) {
                                    const rootType = getReceiverType(root.text, root);
                                    if (rootType) {
                                        indexedSource = {
                                            rootType,
                                            rootTypeQualifier:
                                                getReceiverTypeQualifier(root.text, root) || null,
                                            field: field.text,
                                        };
                                    }
                                }
                            }
                        } else if (val.type === 'type_assertion_expression') {
                            // d, ok := dialer.(proxy.ContextDialer) — the
                            // asserted type IS d's static type (fix #298,
                            // websocket-measured: `return d.DialContext, nil`
                            // through the assertion). Compiler-true.
                            const typeNode = val.childForFieldName('type');
                            typeName = extractTypeName(typeNode);
                            typeQualifier = extractTypeQualifier(typeNode);
                        } else if (val.type === 'identifier') {
                            // Var-copy: d := cstDialer — Go is statically
                            // typed, so the copy shares the source variable's
                            // type (fix #298; guess-ness propagates).
                            typeName = getReceiverType(val.text, val) || null;
                            if (typeName) {
                                typeQualifier =
                                    getReceiverTypeQualifier(val.text, val) || null;
                                typeGuessed = isGuessedType(val.text);
                                const previous = getReceiverType(val.text, val, true)?.receiverTypeEvidence;
                                if (!typeGuessed && previous) {
                                    flowOrigin = flowEvidence(val, names[vi], { ...previous, source: 'flow' });
                                }
                            }
                        }
                        if (typeName) {
                            const origin = flowOrigin || (typeGuessed ? 'guess' :
                                val.type === 'type_assertion_expression' ? 'type-assertion' :
                                ['composite_literal', 'unary_expression'].includes(val.type) ? 'constructor' :
                                ['identifier', 'index_expression'].includes(val.type) ? 'flow' : 'unknown');
                            typeMap.set(names[vi], typeName, origin, val);
                            const qualifiers = scopeTypeQualifiers.get(scopeKey);
                            if (typeQualifier) qualifiers?.set(names[vi], typeQualifier);
                            else qualifiers?.delete(names[vi]);
                            let gset = scopeGuesses.get(scopeKey);
                            if (typeGuessed) {
                                if (!gset) { gset = new Set(); scopeGuesses.set(scopeKey, gset); }
                                gset.add(names[vi]);
                            } else if (gset) {
                                gset.delete(names[vi]); // compiler-true retype clears the guess
                            }
                        }
                        const indexedSources = scopeIndexedSources.get(scopeKey);
                        if (indexedSource) indexedSources?.set(names[vi], indexedSource);
                        else indexedSources?.delete(names[vi]);
                    }
                }
            }
        }

        if (node.type === 'var_declaration' && functionStack.length > 0) {
            recordVarDeclaration(node, functionStack.at(-1).startLine);
        }

        // Track local closures: atoi := func(...) { ... } or
        // var handler = func(...) { ... }. Pair each lexical name with the
        // literal's declared result so an invocation can type its assignment
        // without pretending it calls a same-named package symbol.
        if (node.type === 'short_var_declaration' || node.type === 'var_declaration') {
            const firstFuncLiteral = (n) => {
                if (!n) return false;
                if (n.type === 'func_literal') return n;
                for (let i = 0; i < n.childCount; i++) {
                    const found = firstFuncLiteral(n.child(i));
                    if (found) return found;
                }
                return null;
            };
            const entries = [];
            const pairNamesWithValues = (left, right) => {
                if (!left || !right) return;
                const names = left.type === 'expression_list'
                    ? left.namedChildren.filter(child => child.type === 'identifier')
                    : left.type === 'identifier' ? [left] : [];
                const values = right.type === 'expression_list'
                    ? right.namedChildren : [right];
                for (let i = 0; i < names.length; i++) {
                    const literal = firstFuncLiteral(values[i] ||
                        (values.length === 1 ? values[0] : null));
                    if (literal) entries.push({
                        name: names[i].text,
                        returnType: extractReturnType(literal),
                    });
                }
            };
            if (node.type === 'short_var_declaration') {
                pairNamesWithValues(
                    node.childForFieldName('left'),
                    node.childForFieldName('right'));
            } else {
                // var_declaration: check per-spec so only names paired with
                // func_literal values are tracked.
                // Handle both: var x = func(){} (var_declaration > var_spec)
                //          and: var (\n x = func(){} \n) (var_declaration > var_spec_list > var_spec)
                const collectClosureEntries = (parent) => {
                    for (let i = 0; i < parent.namedChildCount; i++) {
                        const child = parent.namedChild(i);
                        if (child.type === 'var_spec') {
                            pairNamesWithValues(
                                child.childForFieldName('name'),
                                child.childForFieldName('value'));
                        } else if (child.type === 'var_spec_list') {
                            collectClosureEntries(child);
                        }
                    }
                };
                collectClosureEntries(node);
            }
            if (entries.length > 0 && functionStack.length > 0) {
                const scopeKey = functionStack[functionStack.length - 1].startLine;
                if (!closureScopes.has(scopeKey)) closureScopes.set(scopeKey, new Map());
                for (const entry of entries) {
                    closureScopes.get(scopeKey).set(entry.name, entry);
                }
            }
        }

        // Explicit generic instantiation calls (fix #378): tree-sitter-go
        // parses `f[T](x)` and `pkg.F[T](x)` (one or more type arguments on
        // a callee it cannot tell from a type) as a type_conversion_expression
        // over a generic_type; only a multi-argument `f[A, B](x)` with a bare
        // callee comes out as a call_expression. Both are calls of the named
        // function (or conversions to the named generic type, recorded like
        // `T(x)`). The same syntax indexes a local slice or map of funcs
        // (`handlers[i](x)`) or a field (`s.m[k](x)`): a locally bound or
        // function-typed-parameter base, or a qualifier that is not an
        // import, is an index expression and emits nothing.
        if (node.type === 'type_conversion_expression') {
            const typeNode = node.childForFieldName('type');
            const base = typeNode?.type === 'generic_type'
                ? typeNode.childForFieldName('type') : null;
            let callName = null;
            let pkgReceiver;
            let nameNode = null;
            if (base?.type === 'type_identifier') {
                const name = base.text;
                if (!GO_BUILTINS.has(name) && !getLocalClosure(name) &&
                    !isFuncTypedParam(name) && !isShadowedByLocal(base, name)) {
                    callName = name;
                    nameNode = base;
                }
            } else if (base?.type === 'qualified_type') {
                const pkgNode = base.childForFieldName('package');
                const fieldNode = base.childForFieldName('name');
                if (pkgNode && fieldNode && importAliases.has(pkgNode.text) &&
                    !isShadowedByLocal(pkgNode, pkgNode.text)) {
                    callName = fieldNode.text;
                    pkgReceiver = pkgNode.text;
                    nameNode = fieldNode;
                }
            }
            if (callName) {
                const operand = node.childForFieldName('operand');
                const assigned = goAssignmentTargetOf(node);
                calls.push({
                    name: callName,
                    line: nameNode.startPosition.row + 1,
                    column: nameNode.startPosition.column,
                    callStart: node.startIndex,
                    callEnd: node.endIndex,
                    isMethod: false,
                    ...(pkgReceiver && { receiver: pkgReceiver }),
                    argCount: operand ? 1 : 0,
                    ...(assigned && { assignedTo: assigned.assignedTo }),
                    ...(assigned?.assignedTuple && { assignedTuple: true }),
                    ...(assigned?.assignedTupleIndex != null && {
                        assignedTupleIndex: assigned.assignedTupleIndex,
                    }),
                    ...(assigned?.assignedTupleTargets && {
                        assignedTupleTargets: assigned.assignedTupleTargets,
                    }),
                    ...(assigned?.assignedTupleRest && { assignedTupleRest: assigned.assignedTupleRest }),
                    enclosingFunction: getCurrentEnclosingFunction(),
                    uncertain: false,
                });
            }
        }

        // Handle function calls: foo(), pkg.Foo(), obj.Method()
        if (node.type === 'call_expression') {
            const funcNode = node.childForFieldName('function');
            if (!funcNode) return true;

            const enclosingFunction = getCurrentEnclosingFunction();
            let uncertain = false;

            // Call-site arg count for arity pruning. Slice-spread (`xs...`)
            // makes the count open-ended — flag it so pruning skips the site.
            const argsNode = node.childForFieldName('arguments');
            let argCount = 0;
            let argSpread = false;
            if (argsNode) {
                for (let i = 0; i < argsNode.namedChildCount; i++) {
                    if (argsNode.namedChild(i).type.endsWith('comment')) continue;
                    argCount++;
                }
                for (let i = 0; i < argsNode.childCount; i++) {
                    if (argsNode.child(i).type === '...') { argSpread = true; break; }
                }
            }

            // Assignment target for return-type flow (fix #207):
            // bb := balancer.Get(n) lets findCallers type bb from Get's
            // declared return type at query time.
            const assigned = goAssignmentTargetOf(node);

            if (funcNode.type === 'identifier') {
                const callName = funcNode.text;
                // Skip Go built-in function calls
                if (GO_BUILTINS.has(callName)) return true;
                // Local closures shadow package-level functions. Keep an
                // internal-only call record when their declared result can
                // type an assignment; the sentinel name prevents semantic
                // caller matching against a package symbol of the same name.
                const localClosure = getLocalClosure(callName);
                if (localClosure) {
                    if (assigned && localClosure.returnType) {
                        calls.push({
                            name: '<local-closure>',
                            localCallName: callName,
                            localValueCall: true,
                            returnTypeHint: localClosure.returnType,
                            line: node.startPosition.row + 1,
                            column: funcNode.startPosition.column,
                            callStart: node.startIndex,
                            callEnd: node.endIndex,
                            isMethod: false,
                            argCount,
                            ...(argSpread && { argSpread: true }),
                            assignedTo: assigned.assignedTo,
                            ...(assigned.assignedTuple && { assignedTuple: true }),
                            ...(assigned.assignedTupleIndex != null && {
                                assignedTupleIndex: assigned.assignedTupleIndex,
                            }),
                            ...(assigned.assignedTupleTargets && {
                                assignedTupleTargets: assigned.assignedTupleTargets,
                            }),
                            ...(assigned.assignedTupleRest && {
                                assignedTupleRest: assigned.assignedTupleRest,
                            }),
                            enclosingFunction,
                            uncertain: false,
                        });
                    }
                    return true;
                }
                // Skip calls to function-typed parameters (e.g., match func(Object) bool)
                // These are local parameter invocations, not calls to global functions
                if (isFuncTypedParam(callName)) return true;

                // Direct call: foo()
                const firstArg = getFirstStringArg(node);
                const localShadow = isShadowedByLocal(funcNode, callName);
                const alias = localShadow && goStableAlias(funcNode, 'identifier');
                calls.push({
                    name: callName,
                    ...(alias && { resolvedName: alias.text }),
                    line: node.startPosition.row + 1,
                    column: funcNode.startPosition.column,
                    callStart: node.startIndex,
                    callEnd: node.endIndex,
                    isMethod: false,
                    // A local of the name (`fn := c.render(); fn(w, c)`)
                    // is what the call invokes: the value it holds, never
                    // a package-level function spelled the same.
                    ...(localShadow && { localShadow: true }),
                    argCount,
                    ...(argSpread && { argSpread: true }),
                    ...(assigned && { assignedTo: assigned.assignedTo }),
                    ...(assigned?.assignedTuple && { assignedTuple: true }),
                    ...(assigned?.assignedTupleIndex != null && {
                        assignedTupleIndex: assigned.assignedTupleIndex,
                    }),
                    ...(assigned?.assignedTupleTargets && {
                        assignedTupleTargets: assigned.assignedTupleTargets,
                    }),
                    ...(assigned?.assignedTupleRest && { assignedTupleRest: assigned.assignedTupleRest }),
                    enclosingFunction,
                    uncertain,
                    ...(firstArg && { firstStringArg: firstArg.value, firstStringArgInterp: firstArg.interp })
                });
            } else if (funcNode.type === 'selector_expression') {
                // Method or package call: obj.Method() or pkg.Func()
                const fieldNode = funcNode.childForFieldName('field');
                let operandNode = funcNode.childForFieldName('operand');
                // `(*T).M(t, ..)`, `(*p).M(..)` and `(*pkg.T).M(..)` receive
                // like `T.M(t, ..)`, `p.M(..)` and `pkg.T.M(..)` (fix #425).
                const methodOperand = methodOperandOf(operandNode);
                if (methodOperand && !methodOperand.writtenType) operandNode = methodOperand.node;
                // fix #381: `c.Load()` after `c := s.config` receives like
                // `s.config.Load()`.
                if (operandNode?.type === 'identifier' && !importAliases.has(operandNode.text) &&
                    !getReceiverType(operandNode.text, operandNode)) {
                    const aliased = goStableAlias(operandNode, 'selector_expression');
                    if (aliased) operandNode = aliased;
                }

                if (fieldNode) {
                    const writtenReceiver = methodOperand?.writtenType && !methodOperand.qualifier
                        ? methodOperand.name : undefined;
                    const receiver = operandNode?.type === 'identifier' ? operandNode.text : writtenReceiver;
                    // Distinguish pkg.Func() (package-qualified) from obj.Method()
                    // If receiver is a known import alias, this is a package call, not a method call
                    // A local binding shadows a same-named import inside its
                    // scope (`fs := NewMemMapFs(); fs.Chown(...)` in a file
                    // importing "io/fs"): that call is a METHOD call on the
                    // local, never the package function (fix #360).
                    const isPkgCall = !writtenReceiver && !methodOperand && receiver &&
                        importAliases.has(receiver) && !isShadowedByLocal(operandNode, receiver);
                    let receiverTypeEvidence;
                    let receiverType = (!isPkgCall && receiver && !writtenReceiver)
                        ? getReceiverType(receiver, operandNode) : undefined;
                    let receiverTypeQualifier = receiverType
                        ? getReceiverTypeQualifier(receiver, operandNode) : undefined;
                    const receiverIndexedSource = !isPkgCall && receiver && !receiverType
                        ? getIndexedSource(receiver, operandNode) : undefined;
                    // A receiver no scope of this file binds names a
                    // package-level declaration of another file of the
                    // package (fix #399): typed at query time. So is an
                    // untyped package-level variable of this file, whose
                    // value may come from another package (fix #400).
                    const receiverPackageScope = !!(receiver && !writtenReceiver && !isPkgCall && !receiverType &&
                        !receiverIndexedSource &&
                        (!fileLevelNames().has(receiver) || fileVarNames().has(receiver)) &&
                        !isShadowedByLocal(operandNode, receiver));
                    // Composite-literal receiver (fix #298):
                    // (&Kit{...}).Run(...) — compiler-true type, never guessed.
                    if (!receiver && !receiverType) {
                        const lit = literalReceiverInfo(operandNode);
                        if (lit) {
                            receiverType = lit.receiverType;
                            receiverTypeEvidence = typeOrigin('constructor', operandNode);
                            receiverTypeQualifier = lit.receiverTypeQualifier;
                        }
                    }
                    // fix #202: one-hop declared-field receivers — h.inner.Run().
                    // receiverRoot/Field/RootType let findCallers hop to the
                    // field's declared struct-field type cross-file.
                    let receiverRoot, receiverRootNode, receiverFieldName, receiverRootType,
                        receiverRootTypeQualifier, receiverRootTypeGuessed,
                        receiverRootIsModule;
                    if (!receiver && operandNode?.type === 'selector_expression') {
                        const rootNode = operandNode.childForFieldName('operand');
                        const fldNode = operandNode.childForFieldName('field');
                        if (rootNode?.type === 'identifier' && fldNode) {
                            receiverRoot = rootNode.text;
                            receiverRootNode = rootNode;
                            receiverFieldName = fldNode.text;
                            if (importAliases.has(rootNode.text) &&
                                !isShadowedByLocal(rootNode, rootNode.text)) {
                                // Package-owned value receiver:
                                // io.Discard.Write(...). The package qualifier
                                // is identity evidence even though the value's
                                // concrete type lives outside the project.
                                receiverRootIsModule = true;
                            } else {
                                receiverRootType = getReceiverType(rootNode.text, rootNode);
                                receiverRootTypeQualifier =
                                    getReceiverTypeQualifier(rootNode.text, rootNode);
                                if (receiverRootType && isGuessedType(rootNode.text)) {
                                    receiverRootTypeGuessed = true;
                                }
                            }
                        }
                    }
                    // Chained receiver (fix #220, cobra-measured): the receiver
                    // IS a call — rootCmd.Flags().String(...) — record the
                    // producer so findCallers can type the receiver from its
                    // declared return (*pflag.FlagSet → external → routed).
                    // Package-qualified producers (os.CreateTemp().Name())
                    // carry the qualifier for strict import-package resolution.
                    let receiverCall, receiverCallIsMethod, receiverCallReceiver,
                        receiverCallLine, receiverCallStart, receiverCallEnd,
                        receiverCallResultType, receiverCallResultTypeQualifier;
                    if (!receiver && !receiverFieldName && operandNode?.type === 'call_expression') {
                        const prodFunc = operandNode.childForFieldName('function');
                        receiverCallStart = operandNode.startIndex;
                        receiverCallEnd = operandNode.endIndex;
                        if (prodFunc?.type === 'identifier') {
                            receiverCall = prodFunc.text;
                            // Producer link (fix #258): plain-call records carry
                            // the call node's start line
                            receiverCallLine = operandNode.startPosition.row + 1;
                            // Go's builtin new has an exact static result:
                            // `new(Route)` is `*Route`. The builtin itself is
                            // intentionally absent from the semantic call
                            // index, so carry the result type on its consumer.
                            if (receiverCall === 'new') {
                                const prodArgs = operandNode.childForFieldName('arguments');
                                const typeArg = prodArgs?.namedChild(0);
                                if (typeArg) {
                                    const authored = typeArg.text.replace(/^\*+/, '').trim();
                                    const parts = authored.split('.');
                                    receiverCallResultType = parts.pop();
                                    if (parts.length > 0) {
                                        receiverCallResultTypeQualifier = parts.join('.');
                                    }
                                }
                            }
                        } else if (prodFunc?.type === 'selector_expression') {
                            const pf = prodFunc.childForFieldName('field');
                            const po = prodFunc.childForFieldName('operand');
                            if (pf) {
                                receiverCall = pf.text;
                                // Selector records report the FIELD's own line
                                // (fix #223 name-node convention)
                                receiverCallLine = pf.startPosition.row + 1;
                                if (po?.type === 'identifier' && importAliases.has(po.text) &&
                                    !isShadowedByLocal(po, po.text)) {
                                    receiverCallReceiver = po.text;
                                } else {
                                    receiverCallIsMethod = true;
                                }
                            }
                        }
                    }
                    const firstArg = getFirstStringArg(node);
                    const methodFirstRoute = argCount >= 3 && GO_METHOD_FIRST.test(fieldNode.text)
                        ? getMethodFirstRoute(node) : null;
                    const handlerArgs = methodFirstRoute ? getHandlerArgs(node, 2)
                        : firstArg && GO_ROUTE_VERBS.test(fieldNode.text) && argCount >= 2 ? getHandlerArgs(node) : null;
                    const requestTarget = fieldNode.text === 'NewRequest' || fieldNode.text === 'NewRequestWithContext'
                        ? getRequestTarget(node, fieldNode.text) : null;
                    const receiverBindingNode = receiver ? operandNode : receiverRootNode;
                    const receiverBindingName = receiver || receiverRoot;
                    const methodEnclosingFunction = !isPkgCall &&
                        receiverBindingNode && receiverBindingName
                        ? getCurrentEnclosingFunction(
                            receiverBindingNode, receiverBindingName)
                        : enclosingFunction;
                    calls.push({
                        name: fieldNode.text,
                        // Name-node line convention (#201/RUST-2, fix #223):
                        // a method call on a multi-line receiver —
                        // (&pkg.Name{...}).String() — reports the FIELD's own
                        // line, not the chain-start line. The account's ground
                        // set and the oracles key by the name's line; Go was
                        // the only parser still using the call node's start.
                        line: fieldNode.startPosition.row + 1,
                        column: fieldNode.startPosition.column,
                        callStart: node.startIndex,
                        callEnd: node.endIndex,
                        isMethod: !isPkgCall,
                        receiver,
                        ...(receiverType && { receiverType, ...(receiverTypeEvidence ? { receiverTypeSource: 'constructor', receiverTypeEvidence } : getReceiverType(receiver, node, true) || { receiverTypeSource: 'unknown' }) }),
                        ...(receiverTypeQualifier && { receiverTypeQualifier }),
                        ...(receiverType && isGuessedType(receiver) && { receiverTypeGuessed: true }),
                        ...(receiverIndexedSource && {
                            receiverIndexRootType: receiverIndexedSource.rootType,
                            receiverIndexField: receiverIndexedSource.field,
                            ...(receiverIndexedSource.rootTypeQualifier && {
                                receiverIndexRootTypeQualifier:
                                    receiverIndexedSource.rootTypeQualifier,
                            }),
                        }),
                        ...(receiverFieldName && { receiverRoot, receiverField: receiverFieldName }),
                        ...(receiverRootIsModule && { receiverRootIsModule: true }),
                        ...(receiverPackageScope && { receiverPackageScope: true }),
                        // A parameter or local of the enclosing function: that
                        // variable, never a type of its spelling (fix #515).
                        ...(!isPkgCall && operandNode?.type === 'identifier' &&
                            isShadowedByLocal(operandNode, operandNode.text) && { receiverLocalBinding: true }),
                        ...(receiverFieldName && receiverRootType && { receiverRootType }),
                        ...(receiverFieldName && receiverRootTypeQualifier && { receiverRootTypeQualifier }),
                        ...(receiverFieldName && receiverRootType && receiverRootTypeGuessed && { receiverRootTypeGuessed: true }),
                        ...(receiverCall && { receiverCall }),
                        ...(receiverCallIsMethod && { receiverCallIsMethod: true }),
                        ...(receiverCallReceiver && { receiverCallReceiver }),
                        ...(receiverCallLine && { receiverCallLine }),
                        ...(receiverCallStart != null && { receiverCallStart }),
                        ...(receiverCallEnd != null && { receiverCallEnd }),
                        ...(receiverCallResultType && { receiverCallResultType }),
                        ...(receiverCallResultTypeQualifier && {
                            receiverCallResultTypeQualifier,
                        }),
                        argCount,
                        ...(argSpread && { argSpread: true }),
                        ...(assigned && { assignedTo: assigned.assignedTo }),
                        ...(assigned?.assignedTuple && { assignedTuple: true }),
                        ...(assigned?.assignedTupleIndex != null && {
                            assignedTupleIndex: assigned.assignedTupleIndex,
                        }),
                        ...(assigned?.assignedTupleTargets && {
                            assignedTupleTargets: assigned.assignedTupleTargets,
                        }),
                        ...(assigned?.assignedTupleRest && { assignedTupleRest: assigned.assignedTupleRest }),
                        enclosingFunction: methodEnclosingFunction,
                        uncertain,
                        ...(firstArg && { firstStringArg: firstArg.value, firstStringArgInterp: firstArg.interp }),
                        ...(handlerArgs && { handlerArgs }),
                        ...(methodFirstRoute && { methodFirstRoute }),
                        ...(requestTarget && { requestTarget })
                    });
                }
            }
            return true;
        }

        // R3-NEW-3: Detect Go struct composite literals as constructor calls.
        //   Foo{x: 1}        → call(name='Foo', isConstructor:true)
        //   pkg.Foo{...}     → call(name='Foo', isConstructor:true) — strip package
        //   &Foo{...}        → composite_literal nested inside unary_expression;
        //                       handled because we visit the inner composite_literal node.
        // Skipped: anonymous types (slices/maps/arrays/struct types):
        //   []int{...}, map[string]int{...}, struct{...}{...}, [3]int{...}
        // These have non-identifier type children — only type_identifier and
        // qualified_type produce a real type name.
        if (node.type === 'composite_literal') {
            // Skip composite literals that are nested inside another composite_literal's
            // value position — those are inner field initializers like
            // `Outer{ field: Inner{...} }`. Both the outer and inner are real
            // constructors, so we DO emit each, but we must not emit the same
            // node twice. Tree-sitter visits each node once, so this is fine.
            const literalType = node.childForFieldName('type');
            // Box[int]{...} constructs the generic type Box (fix #378).
            const typeNode = literalType?.type === 'generic_type'
                ? literalType.childForFieldName('type') : literalType;
            if (typeNode) {
                let typeName = null;
                let typeQualifier = null;
                if (typeNode.type === 'type_identifier') {
                    // Foo{...}
                    typeName = typeNode.text;
                } else if (typeNode.type === 'qualified_type') {
                    // pkg.Foo{...} — keep the package qualifier as receiver: a
                    // package-qualified type can never resolve to a same-file
                    // binding (Go cannot self-import), so resolution must not
                    // claim local same-name symbols for it.
                    const tn = typeNode.childForFieldName('name');
                    if (tn) typeName = tn.text;
                    typeQualifier = typeNode.childForFieldName('package')?.text || null;
                }
                // Skip anonymous types (slice_type, map_type, array_type, struct_type, etc.)
                if (typeName) {
                    const enclosingFunction = getCurrentEnclosingFunction();
                    calls.push({
                        name: typeName,
                        line: node.startPosition.row + 1,
                        column: (typeNode.childForFieldName?.('name') || typeNode).startPosition.column,
                        isMethod: false,
                        isConstructor: true,
                        ...(typeQualifier && { receiver: typeQualifier }),
                        enclosingFunction,
                        uncertain: false
                    });
                }
            }
        }

        // Detect function references passed as arguments: dc.worker passed to UntilWithContext(ctx, dc.worker, ...)
        // selector_expression inside argument_list (not inside call_expression as the function),
        // or the operand of a conversion to a generic function type (fix #425:
        // `anyFieldC[[]uint16](Uint16s)` where anyFieldC is a type).
        if (node.type === 'selector_expression' && isArgumentValue(node)) {
            const record = selectorValueRecord(node, {}, true);
            if (record) calls.push(record);
        }

        // Instantiated generic function VALUES (fix #378): `id[int]` /
        // `pkg.F[int]` in a value position (argument, right-hand side,
        // return value, literal element) reference the generic function.
        // The same syntax indexes a slice or map: a locally bound operand is
        // an index, and a package-level non-function never matches a
        // function pin (Go forbids a same-package var and func of one name).
        // Several type arguments (`Map[int, string]`, `lo.Map[int, string]`)
        // parse as a type_instantiation_expression (fix #425), which only
        // instantiates.
        if ((node.type === 'index_expression' || node.type === 'type_instantiation_expression') &&
            isGenericValuePosition(node)) {
            let nameNode = null;
            let qualifierNode = null;
            if (node.type === 'index_expression') {
                const operandNode = node.childForFieldName('operand');
                if (operandNode?.type === 'identifier') nameNode = operandNode;
                else if (operandNode?.type === 'selector_expression') {
                    qualifierNode = operandNode.childForFieldName('operand');
                    nameNode = operandNode.childForFieldName('field');
                }
            } else {
                const typeNode = node.childForFieldName('type');
                if (typeNode?.type === 'type_identifier') nameNode = typeNode;
                else if (typeNode?.type === 'qualified_type') {
                    qualifierNode = typeNode.childForFieldName('package');
                    nameNode = typeNode.childForFieldName('name');
                }
            }
            if (nameNode && !qualifierNode) {
                const name = nameNode.text;
                if (!GO_SKIP_IDENTS.has(name) && !GO_BUILTINS.has(name) &&
                    !importAliases.has(name) && !isShadowedByLocal(nameNode, name) &&
                    !isFuncTypedParam(name) && !getLocalClosure(name)) {
                    calls.push({
                        name,
                        line: nameNode.startPosition.row + 1,
                        column: nameNode.startPosition.column,
                        isMethod: false,
                        isFunctionReference: true,
                        isPotentialCallback: true,
                        enclosingFunction: getCurrentEnclosingFunction(),
                        uncertain: false,
                    });
                }
            } else if (nameNode && qualifierNode) {
                const receiver = ['identifier', 'package_identifier'].includes(qualifierNode.type)
                    ? qualifierNode.text : undefined;
                if (isPackageQualifier(qualifierNode, receiver)) {
                    calls.push({
                        name: nameNode.text,
                        line: nameNode.startPosition.row + 1,
                        column: nameNode.startPosition.column,
                        isMethod: false,
                        receiver,
                        isFunctionReference: true,
                        isPotentialCallback: true,
                        enclosingFunction: getCurrentEnclosingFunction(),
                        uncertain: false,
                    });
                }
            }
        }

        // Detect plain identifier function references passed as arguments:
        // e.g., r.GET("/users", listUsers) — listUsers is a plain identifier in argument_list
        // (or converted: `conv[[]uint16](Uint16s)`, fix #425)
        if (node.type === 'identifier' && isArgumentValue(node)) {
            const name = node.text;
            if (!GO_SKIP_IDENTS.has(name) && !importAliases.has(name)) {
                const enclosingFunction = getCurrentEnclosingFunction();
                calls.push({
                    name,
                    line: node.startPosition.row + 1,
                    column: node.startPosition.column,
                    isMethod: false,
                    isFunctionReference: true,
                    isPotentialCallback: true,
                    enclosingFunction,
                    uncertain: false,
                    ...(isShadowedByLocal(node, name) && { localShadow: true }),
                });
            }
        }

        // Detect function-value assignments:
        // Pattern 1: sched.SchedulePod = sched.schedulePod (field = method reference)
        // Pattern 2: sched.SchedulePod = schedulePod (field = function reference)
        // Pattern 3: var handler = processEvent (short variable = function reference)
        // The RHS is a function reference (not a call — no parentheses)
        // `var handler = processEvent` / `var f = pkg.F` values too (fix #378).
        if (node.type === 'assignment_statement' || node.type === 'short_var_declaration' ||
            node.type === 'var_spec') {
            // Skip blank identifier assignments: _ = x (used to suppress unused warnings)
            const isVarSpec = node.type === 'var_spec';
            const left = node.childForFieldName(isVarSpec ? 'name' : 'left');
            const isBlankAssign = left && left.text.trim() === '_';
            const right = isBlankAssign ? null : node.childForFieldName(isVarSpec ? 'value' : 'right');
            if (right) {
                // Walk through the expression list (could be multiple assignments)
                const rhsNodes = right.type === 'expression_list' ? right.namedChildren : [right];
                for (const rhs of rhsNodes) {
                    // selector_expression: sched.schedulePod
                    if (rhs.type === 'selector_expression') {
                        const record = selectorValueRecord(rhs);
                        if (record) calls.push(record);
                    }
                    // Plain identifier: schedulePod (standalone function reference)
                    if (rhs.type === 'identifier') {
                        const name = rhs.text;
                        if (!GO_SKIP_IDENTS.has(name) && !GO_BUILTINS.has(name) && !importAliases.has(name) && /^[a-zA-Z]/.test(name)) {
                            const enclosingFunction = getCurrentEnclosingFunction();
                            calls.push({
                                name,
                                line: rhs.startPosition.row + 1,
                                column: rhs.startPosition.column,
                                isMethod: false,
                                isFunctionReference: true,
                                isPotentialCallback: true,
                                enclosingFunction,
                                uncertain: false,
                                ...(isShadowedByLocal(rhs, name) && { localShadow: true }),
                            });
                        }
                    }
                }
            }
        }

        // Method values in RETURN position (fix #298, websocket-measured):
        // `return (&httpProxyDialer{...}).DialContext, nil` is the
        // compile-breaking reference a rename sweep must see — it was
        // invisible (no record at all). Selector values only; plain
        // identifier returns (`return err`) stay unemitted — every returned
        // variable would join the calls cache (classified-deferred).
        if (node.type === 'return_statement') {
            const exprList = node.namedChildCount > 0 ? node.namedChild(0) : null;
            const values = exprList?.type === 'expression_list'
                ? exprList.namedChildren
                : (exprList ? [exprList] : []);
            for (const val of values) {
                if (val.type !== 'selector_expression') continue;
                const record = selectorValueRecord(val);
                if (record) calls.push(record);
            }
        }

        // Selector values as positional composite-literal elements (fix #425,
        // zap: `[]withAny{(*SugaredLogger).With}`, a struct literal's
        // `(*Logger).With` field value): the same values as keyed ones.
        if (node.type === 'selector_expression' && node.parent?.type === 'literal_element' &&
            node.parent.parent?.type !== 'keyed_element' && !holdsNoFunctionValue(node.parent)) {
            const record = selectorValueRecord(node);
            if (record) calls.push(record);
        }

        // Detect function references in composite literal fields:
        // ResourceEventHandlerFuncs{AddFunc: addNodeToCache, UpdateFunc: updateNode}
        // keyed_element → literal_element(key) ":" literal_element(value)
        // Go wraps values in literal_element nodes — unwrap to get the actual expression
        if (node.type === 'keyed_element') {
            // The value (second child, unwrap literal_element if present)
            let valueNode = node.namedChildCount >= 2 ? node.namedChild(node.namedChildCount - 1) : null;
            if (valueNode && valueNode.type === 'literal_element') {
                valueNode = valueNode.namedChildCount > 0 ? valueNode.namedChild(0) : null;
            }
            if (valueNode) {
                // Extract field name (the key) and parent composite literal type
                let keyNode = node.namedChildCount >= 1 ? node.namedChild(0) : null;
                if (keyNode && keyNode.type === 'literal_element') {
                    keyNode = keyNode.namedChildCount > 0 ? keyNode.namedChild(0) : null;
                }
                const fieldName = keyNode ? keyNode.text : undefined;

                let compositeType;
                let compositeLit = node.parent; // literal_value
                if (compositeLit && compositeLit.type === 'literal_value') {
                    compositeLit = compositeLit.parent; // composite_literal
                }
                if (compositeLit && compositeLit.type === 'composite_literal') {
                    const typeNode = compositeLit.childForFieldName('type');
                    if (typeNode) {
                        if (typeNode.type === 'qualified_type') {
                            const pkg = typeNode.childForFieldName('package')?.text;
                            const typeName = typeNode.childForFieldName('name')?.text;
                            compositeType = pkg && typeName ? `${pkg}.${typeName}` : typeNode.text;
                        } else if (typeNode.type === 'type_identifier') {
                            compositeType = typeNode.text;
                        }
                    }
                }

                if (valueNode.type === 'identifier') {
                    const name = valueNode.text;
                    if (!GO_SKIP_IDENTS.has(name) && !GO_BUILTINS.has(name) && !importAliases.has(name) && /^[a-zA-Z]/.test(name)) {
                        const enclosingFunction = getCurrentEnclosingFunction();
                        calls.push({
                            name,
                            line: valueNode.startPosition.row + 1,
                            column: valueNode.startPosition.column,
                            isMethod: false,
                            isFunctionReference: true,
                            isPotentialCallback: true,
                            enclosingFunction,
                            uncertain: false,
                            ...(compositeType && { compositeType }),
                            ...(fieldName && { fieldName }),
                            ...(isShadowedByLocal(valueNode, name) && { localShadow: true }),
                        });
                    }
                }
                if (valueNode.type === 'selector_expression') {
                    const record = selectorValueRecord(valueNode, {
                        ...(compositeType && { compositeType }),
                        ...(fieldName && { fieldName }),
                    });
                    if (record) calls.push(record);
                }
                // Inline closure: RunE: func(cmd *cobra.Command, args []string) { ... }
                // Mark the enclosing function as the entry point (the closure itself has no name)
                if (valueNode.type === 'func_literal' && compositeType && fieldName) {
                    const enclosing = getCurrentEnclosingFunction();
                    const enclosingName = typeof enclosing === 'string' ? enclosing : enclosing?.name;
                    if (enclosingName) {
                        calls.push({
                            name: enclosingName,
                            line: valueNode.startPosition.row + 1,
                            isMethod: false,
                            isFunctionReference: false,
                            isPotentialCallback: true,
                            enclosingFunction: enclosing,
                            uncertain: false,
                            compositeType,
                            fieldName,
                        });
                    }
                }
            }
        }

        return true;
    }, {
        onLeave: (node) => {
            if (node.type === 'type_switch_statement' && typeSwitches.length > 0 &&
                sameNode(typeSwitches.at(-1).node, node)) {
                const sw = typeSwitches.pop();
                if (sw.typeMap) {
                    if (sw.saved) {
                        sw.typeMap.set(sw.name, sw.saved.type, sw.saved.origin || 'unknown');
                        if (sw.saved.qualifier) sw.qualifiers?.set(sw.name, sw.saved.qualifier);
                        else sw.qualifiers?.delete(sw.name);
                        if (sw.saved.guessed) {
                            let gset = scopeGuesses.get(sw.scopeKey);
                            if (!gset) scopeGuesses.set(sw.scopeKey, gset = new Set());
                            gset.add(sw.name);
                        }
                    } else {
                        sw.typeMap.delete(sw.name);
                        sw.qualifiers?.delete(sw.name);
                    }
                }
            }
            if (isFunctionNode(node)) {
                const leaving = functionStack.pop();
                if (leaving) {
                    const saved = sameLineScopes.get(leaving);
                    for (let i = 0; i < localMaps.length; i++) {
                        if (saved?.[i]) localMaps[i].set(leaving.startLine, saved[i]);
                        else localMaps[i].delete(leaving.startLine);
                    }
                    if (saved) sameLineScopes.delete(leaving);
                }
            }
        }
    });

    return calls;
}

/**
 * Find all imports in Go code using tree-sitter AST
 * @param {string} code - Source code to analyze
 * @param {object} parser - Tree-sitter parser instance
 * @returns {Array<{module: string, names: string[], type: string, line: number}>}
 */
function findImportsInCode(code, parser) {
    const tree = parseTree(parser, code);
    const imports = [];

    function processImportSpec(spec) {
        const line = spec.startPosition.row + 1;
        let modulePath = null;
        let alias = null;
        let importType = 'import';
        let dynamic = false;

        for (let i = 0; i < spec.namedChildCount; i++) {
            const child = spec.namedChild(i);
            if (child.type === 'interpreted_string_literal' || child.type === 'raw_string_literal') {
                // Remove quotes (double quotes or backticks)
                modulePath = child.text.slice(1, -1);
            } else if (child.type === 'package_identifier') {
                alias = child.text;
            } else if (child.type === 'blank_identifier') {
                alias = '_';
                importType = 'side-effect';
                dynamic = true; // treat side-effect imports as dynamic for completeness signals
            } else if (child.type === 'dot') {
                alias = '.';
                importType = 'dot-import';
                dynamic = true;
            }
        }

        if (modulePath) {
            // Package name is last segment of path, skipping Go version suffixes (v2, v3, etc.)
            let pkgName = alias;
            if (!pkgName) pkgName = goPathPackageName(modulePath);
            imports.push({
                module: modulePath,
                names: [pkgName],
                type: importType,
                dynamic,
                line,
                // No written name: the local name is the imported package's
                // own package clause, which the path only suggests (fix #400).
                ...(!alias && { implicitName: true }),
            });
        }
    }

    traverseTreeCached(tree.rootNode, (node) => {
        if (node.type === 'import_declaration') {
            for (let i = 0; i < node.namedChildCount; i++) {
                const child = node.namedChild(i);
                if (child.type === 'import_spec') {
                    processImportSpec(child);
                } else if (child.type === 'import_spec_list') {
                    for (let j = 0; j < child.namedChildCount; j++) {
                        const spec = child.namedChild(j);
                        if (spec.type === 'import_spec') {
                            processImportSpec(spec);
                        }
                    }
                }
            }
            return true;
        }

        return true;
    });

    return imports;
}

/**
 * Find all exports in Go code using tree-sitter AST
 * In Go, exports are capitalized public symbols
 * @param {string} code - Source code to analyze
 * @param {object} parser - Tree-sitter parser instance
 * @returns {Array<{name: string, type: string, line: number}>}
 */
function findExportsInCode(code, parser) {
    const tree = parseTree(parser, code);
    const exports = [];

    const add = (name, type, line) => {
        if (name && isGoExportedName(name.text)) exports.push({ name: name.text, type, line });
    };
    // Only the package declarations of this source file can be exports.
    // Members keep their own owner and visibility on the type record.
    for (const node of tree.rootNode.namedChildren) {
        if (node.type === 'function_declaration' || node.type === 'method_declaration') {
            add(node.childForFieldName('name'), node.type === 'function_declaration' ? 'function' : 'method',
                node.startPosition.row + 1);
        } else if (node.type === 'type_declaration') {
            for (const spec of node.namedChildren) {
                if (spec.type === 'type_spec' || spec.type === 'type_alias') {
                    add(spec.childForFieldName('name'), 'type', spec.startPosition.row + 1);
                }
            }
        } else if (node.type === 'const_declaration' || node.type === 'var_declaration') {
            for (const spec of goValueSpecs(node)) {
                for (const name of spec.childrenForFieldName('name')) {
                    add(name, node.type === 'const_declaration' ? 'const' : 'var', name.startPosition.row + 1);
                }
            }
        }
    }

    return exports;
}

/**
 * Find all usages of a name in code using AST
 * @param {string} code - Source code
 * @param {string} name - Symbol name to find
 * @param {object} parser - Tree-sitter parser instance
 * @param {object} [tree] - Pre-parsed tree (per-operation cache); parsed here when absent
 * @returns {Array<{line: number, column: number, usageType: string}>}
 */
/**
 * The callee name node of an explicit generic instantiation call:
 * `f[T](x)` (type_identifier under generic_type) or `pkg.F[T](x)` (the name
 * of a qualified_type under generic_type), the generic_type being the `type`
 * of a type_conversion_expression (fix #378), or of a composite literal
 * (`Box[int]{...}`, a construction like `Box{...}`).
 */
function isGenericInstantiationCallee(node) {
    let base = node.parent;
    if (base?.type === 'qualified_type') {
        if (!sameNode(base.childForFieldName('name'), node)) return false;
    } else {
        base = node;
    }
    const generic = base.parent;
    if (generic?.type !== 'generic_type' ||
        !sameNode(generic.childForFieldName('type'), base)) return false;
    const conversion = generic.parent;
    // `Box[int]{...}` constructs like `Box{...}`.
    return (conversion?.type === 'type_conversion_expression' ||
        conversion?.type === 'composite_literal') &&
        sameNode(conversion.childForFieldName('type'), generic);
}

function findUsagesInCode(code, name, parser, tree, options = {}) {
    tree = tree || parseTree(parser, code);
    const usages = [];
    // Lexical scope verdicts (fix #392) only for refactoring internals.
    const scopeMemo = options.lexicalScopes ? new Map() : null;

    visitNameNodes(tree, code, name, (node) => {
        // Look for identifier, field_identifier (method names in selector expressions),
        // and type_identifier (type references in params, return types, composite literals, etc.)
        const isIdentifier = node.type === 'identifier' || node.type === 'field_identifier' || node.type === 'type_identifier';
        if (!isIdentifier || node.text !== name) {
            return true;
        }

        const line = node.startPosition.row + 1;
        const column = node.startPosition.column;
        const parent = node.parent;

        let usageType = 'reference';

        if (parent) {
            // Import: import_spec
            if (parent.type === 'import_spec' ||
                parent.type === 'package_identifier') {
                usageType = 'import';
            }
            // Call: identifier is function in call_expression
            else if (parent.type === 'call_expression' &&
                     sameNode(parent.childForFieldName('function'), node)) {
                usageType = 'call';
            }
            // Definition: function name
            else if (parent.type === 'function_declaration' &&
                     sameNode(parent.childForFieldName('name'), node)) {
                usageType = 'definition';
            }
            // Definition: method name
            else if (parent.type === 'method_declaration' &&
                     sameNode(parent.childForFieldName('name'), node)) {
                usageType = 'definition';
            }
            // Definition: type name
            else if (parent.type === 'type_spec' &&
                     sameNode(parent.childForFieldName('name'), node)) {
                usageType = 'definition';
            }
            // Definition: variable name in short var declaration
            else if (parent.type === 'short_var_declaration') {
                const left = parent.childForFieldName('left');
                if (left && (sameNode(left, node) || left.namedChildren?.some(c => sameNode(c, node)))) {
                    usageType = 'definition';
                }
            }
            // Multi-var: x, err := foo() — identifier parent is expression_list
            else if (parent.type === 'expression_list' &&
                     parent.parent?.type === 'short_var_declaration' &&
                     sameNode(parent.parent.childForFieldName('left'), parent)) {
                usageType = 'definition';
            }
            // Definition: const/var spec
            else if (parent.type === 'const_spec' || parent.type === 'var_spec') {
                const nameNode = parent.childForFieldName('name');
                if (sameNode(nameNode, node)) {
                    usageType = 'definition';
                }
            }
            // Definition: parameter name (not the type)
            else if (parent.type === 'parameter_declaration' &&
                     sameNode(parent.childForFieldName('name'), node)) {
                usageType = 'definition';
            }
            // Generic instantiation call: `f[T](x)` / `pkg.F[T](x)` parse as a
            // type_conversion_expression over generic_type (fix #378).
            else if (isGenericInstantiationCallee(node)) {
                usageType = 'call';
            }
            // Composite literal: Type{} — type_identifier is the type of composite_literal
            else if (parent.type === 'composite_literal' &&
                     sameNode(parent.childForFieldName('type'), node)) {
                usageType = 'call';
            }
            // Method call: selector_expression followed by call (field_identifier case)
            else if (parent.type === 'selector_expression') {
                const grandparent = parent.parent;
                if (grandparent && grandparent.type === 'call_expression') {
                    usageType = 'call';
                } else {
                    usageType = 'reference';
                }
                // Track receiver for selector expressions (obj.name → receiver = 'obj')
                const operand = parent.childForFieldName('operand');
                if (operand && operand.type === 'identifier') {
                    usages.push({ line, column, usageType, receiver: operand.text });
                    return true;
                }
            }
        }

        // Where a bare reference resolves (fix #392).
        const scope = scopeMemo && usageType === 'reference'
            ? scopeFields(referenceScope(node, 'go', scopeMemo)) : null;
        usages.push({ line, column, usageType, ...scope });
        return true;
    });

    return usages;
}

/**
 * Does a local binding hide the receiver of the selector whose field token
 * starts at (line, column) (fix #425: `pkg.F` names an import only when no
 * local binds `pkg`)? true / false; null when no such selector is there.
 */
function selectorReceiverIsLocal(tree, line, column) {
    const point = { row: line - 1, column };
    const field = tree?.rootNode?.descendantForPosition(point);
    if (field?.type !== 'field_identifier' || field.parent?.type !== 'selector_expression') return null;
    const operand = field.parent.childForFieldName('operand');
    if (operand?.type !== 'identifier') return null;
    const scope = referenceScope(operand, 'go');
    return !!scope && typeof scope !== 'string';
}


// cmd/go ignores source files beginning with a dot or underscore, even
// when their directory was named explicitly. They cannot gate or run tests.
function ignoredGoSource(relativePath) {
    const first = relativePath[relativePath.lastIndexOf('/') + 1];
    return first === '_' || first === '.';
}

/**
 * Does a Go test file hold a TestMain that may keep the package's tests
 * from running. A TestMain decides nothing when the first statement of
 * its body that can end it or run the tests is a plain statement holding
 * `m.Run()` (`os.Exit(m.Run())`, `code := m.Run()`): nothing before it
 * returns or exits. One that exits or returns in a branch first, never
 * calls Run, or hands `m` to something else, decides.
 */
function testGate(fileEntry, helpers) {
    if (!fileEntry.relativePath.endsWith('_test.go') || ignoredGoSource(fileEntry.relativePath)) return false;
    if (!(fileEntry.symbols || []).some(symbol => symbol.name === 'TestMain' && !symbol.className)) return false;
    const tree = helpers.tree();
    if (!tree) return true;
    const main = tree.rootNode.namedChildren.find(node => node.type === 'function_declaration' &&
        node.childForFieldName('name')?.text === 'TestMain');
    if (!main) return true;
    const body = main.childForFieldName('body');
    const list = main.childForFieldName('parameters');
    const first = list && list.namedChildren[0];
    const handle = first && first.childForFieldName('name') ? first.childForFieldName('name').text : null;
    if (!body || !handle) return true;
    const calls = (node, test) => (node.type === 'call_expression' && test(node)) || node.namedChildren.some(child => calls(child, test));
    const runs = node => {
        const callee = node.childForFieldName('function');
        return !!callee && callee.type === 'selector_expression' && callee.childForFieldName('operand')?.text === handle &&
            callee.childForFieldName('field')?.text === 'Run';
    };
    const ends = node => {
        const callee = node.childForFieldName('function');
        const text = callee ? callee.text : '';
        const args = node.childForFieldName('arguments');
        return /^(os\.Exit|panic|runtime\.Goexit|log\.(Fatal|Fatalf|Fatalln|Panic|Panicf|Panicln))$/.test(text) ||
            (args ? args.namedChildren : []).some(argument => argument.type === 'identifier' && argument.text === handle);
    };
    const returns = node => node.type === 'return_statement' || (node.type !== 'func_literal' && node.namedChildren.some(returns));
    const statements = body.namedChildren.filter(node => node.type !== 'comment');
    for (const statement of statements.length === 1 && statements[0].type === 'statement_list' ? statements[0].namedChildren : statements) {
        if (statement.type === 'comment') continue;
        const running = calls(statement, runs);
        if (!running && !calls(statement, ends) && !returns(statement)) continue;
        const plain = ['expression_statement', 'short_var_declaration', 'assignment_statement', 'var_declaration'].includes(statement.type);
        return !(running && plain && !calls(statement, node => !runs(node) && ends(node) && !/^os\.Exit$/.test(node.childForFieldName('function')?.text || '')));
    }
    return true;
}

/**
 * Does an Example function end in an output comment? go runs an example
 * only then. The comment is a comment of the function's body (vet insists
 * it is the last one): text inside a string is not one.
 */
function exampleHasOutput(tree, symbol) {
    if (!tree) return false;
    const line = (symbol.nameLine || symbol.startLine) - 1;
    const declaration = tree.rootNode.namedChildren.find(node => node.type === 'function_declaration' &&
        node.startPosition.row <= line && node.endPosition.row >= line &&
        node.childForFieldName('name')?.text === symbol.name);
    const body = declaration && declaration.childForFieldName('body');
    if (!body) return false;
    let found = false;
    const scan = node => {
        if (found) return;
        if (node.type === 'comment') {
            const text = node.text.replace(/^\/\/|^\/\*/, '');
            if (/^\s*(unordered )?output:/i.test(text)) found = true;
            return;
        }
        for (const child of node.namedChildren) scan(child);
    };
    scan(body);
    return found;
}

const GO_PLATFORM_WORDS = new Set(['aix', 'android', 'darwin', 'dragonfly', 'freebsd', 'hurd', 'illumos', 'ios',
    'js', 'linux', 'nacl', 'netbsd', 'openbsd', 'plan9', 'solaris', 'wasip1', 'windows', 'zos',
    '386', 'amd64', 'amd64p32', 'arm', 'armbe', 'arm64', 'arm64be', 'loong64', 'mips', 'mipsle', 'mips64',
    'mips64le', 'mips64p32', 'mips64p32le', 'ppc', 'ppc64', 'ppc64le', 'riscv', 'riscv64', 's390', 's390x',
    'sparc', 'sparc64', 'wasm']);

/**
 * The tests a Go file declares, as "go test" finds them: in a _test.go
 * file, a function (never a method) named Test or Fuzz followed by nothing
 * or by a rune that is not lower case; TestMain is the harness, not a
 * test; an Example runs only when its body ends in an output comment. A
 * Benchmark runs only when asked for, so it is not one of the tests.
 */
function testUnits(fileEntry, helpers) {
    if (!fileEntry.relativePath.endsWith('_test.go')) return { units: [], inheriting: false, complete: true };
    if (ignoredGoSource(fileEntry.relativePath)) return { units: [], inheriting: false, complete: true, notCollected: true };
    // name_GOOS_test.go, name_GOARCH_test.go, name_GOOS_GOARCH_test.go
    const words = fileEntry.relativePath.split('/').pop().replace(/_test\.go$/, '').split('_').slice(1);
    const platform = words.length > 0 && GO_PLATFORM_WORDS.has(words[words.length - 1]);
    const units = [];
    for (const symbol of fileEntry.symbols || []) {
        if (symbol.type !== 'function' || symbol.isMethod || symbol.receiver || symbol.className) continue;
        const match = /^(Test|Fuzz|Example)([\s\S]*)$/.exec(symbol.name);
        if (!match) continue;
        const first = match[2] ? String.fromCodePoint(match[2].codePointAt(0)) : '';
        if (first && first.toLowerCase() === first && first.toUpperCase() !== first) continue;
        if (symbol.name === 'TestMain' && /testing\s*\.\s*M\b/.test(String(symbol.params || ''))) continue;
        if (helpers.enclosing(symbol).length > 0) continue;
        const form = match[1].toLowerCase();
        if (form === 'example' && !exampleHasOutput(helpers.tree(), symbol)) continue;
        units.push({
            kind: 'test', name: symbol.name, suite: [], form,
            // A file under a build constraint is compiled only sometimes.
            ...((fileEntry.buildConstraint || platform) && { conditional: true, notInEveryBuild: true }),
            line: symbol.nameLine || symbol.startLine, startLine: symbol.startLine,
            endLine: symbol.endLine ?? symbol.startLine, sourceSpan: symbol.sourceSpan,
        });
    }
    // Go has no test that is not a declaration: no unit, no test.
    return { units, inheriting: false, complete: true };
}

/**
 * Classify a Go symbol as a runtime entry point of a specific kind.
 * Returns 'test' | 'main' | null.
 *
 * - 'test': functions named Test*, Benchmark*, Example*, Fuzz* — invoked by `go test`.
 * - 'main': fn main / fn init — invoked by the Go runtime.
 *
 * Used by tracing/search so `affectedTests` only tags genuine test functions.
 */
function getEntryPointKind(symbol) {
    const { name } = symbol;
    // Test* stays receiver-agnostic — testify suite METHODS (func (s *Suite)
    // TestFoo) are genuinely harness-invoked.
    if (/^(Test|Benchmark|Example|Fuzz)[A-Z_]/.test(name)) return 'test';
    // Only FREE functions main/init are runtime entries — a method named
    // main/init on a receiver is an ordinary method (fix #243).
    if ((name === 'main' || name === 'init') && !symbol.className && !symbol.receiver) return 'main';
    return null;
}

/**
 * Check if a symbol is a Go-convention entry point.
 * These are invoked by the Go runtime or test runner, not user code.
 */
function isEntryPoint(symbol) {
    return getEntryPointKind(symbol) !== null;
}

// Stable Go standard-library runtime identities. Core consults these only
// after proving the qualifier resolves outside the indexed project.
const GO_PLATFORM_CONCRETE_CALLS = new Set([
    'errors.New',
    'fmt.Errorf',
    'slog.New',
]);

const GO_PLATFORM_CONCRETE_TYPES = new Set([
    'slog.Logger',
]);

function isPlatformConcreteCall(moduleName, functionName) {
    return GO_PLATFORM_CONCRETE_CALLS.has(`${moduleName}.${functionName}`);
}

function isPlatformConcreteType(moduleName, typeName) {
    return GO_PLATFORM_CONCRETE_TYPES.has(`${moduleName}.${typeName}`);
}

module.exports = {
    recoverGoDeclarations,
    findFunctions,
    findClasses,
    findStateObjects,
    findCallsInCode,
    findImportsInCode,
    findExportsInCode,
    findUsagesInCode,
    selectorReceiverIsLocal,
    isPlatformConcreteCall,
    isPlatformConcreteType,
    isEntryPoint,
    getEntryPointKind,
    testUnits,
    testGate,
    parse
};
