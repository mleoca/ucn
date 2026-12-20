/**
 * languages/javascript.js - Tree-sitter based JS/TS/TSX parsing
 *
 * Handles: function declarations, arrow functions, class declarations,
 * interfaces, type aliases, enums, and state objects.
 */

const { ReceiverTypeMap, typeOrigin } = require('./type-evidence');
const { referenceScope, scopeFields, jsReachesScope } = require('./lexical-scope');
const { jsMemberName, jsConstValue, decodeJsSpelling, JS_VALUE_WRAPPERS,
    unwrapValueExpression, hasTypeKeyword, starExport, jsMayWriteModuleName } = require('./static-js');


const {
    traverseTree,
    nodeTextWithoutComments,
    traverseTreeCached,
    nodeToLocation,
    extractParams,
    parseStructuredParams,
    extractJSDocstring,
    buildTypeAnnotations,
    visitNameNodes,
    appliedDecorator,
    sameNode,
    parseErrorRegions,
} = require('./utils');
const { PARSE_OPTIONS, safeParse } = require('./index');

// Helper to consistently parse with buffer retries
function parseTree(parser, code) {
    return safeParse(parser, code, undefined, PARSE_OPTIONS);
}

/**
 * Extract return type annotation from JS/TS function
 * @param {object} node - Function node
 * @returns {string|null} Return type or null
 */
function extractReturnType(node) {
    const returnTypeNode = node.childForFieldName('return_type');
    if (returnTypeNode) {
        let text = nodeTextWithoutComments(returnTypeNode).trim();
        if (text.startsWith(':')) {
            text = text.slice(1).trim();
        }
        return text || null;
    }
    return null;
}

/**
 * Base type name from a type-alias target (fix #208, TS): ZodType<any, any>
 * → ZodType, ns.Type → Type, (T) → T. Unions, intersections, object/function
 * types, mapped/conditional types, and predefined types return null — they
 * are not single-type identities a method receiver can be resolved through.
 */
function aliasBaseTypeName(typeNode) {
    if (!typeNode) return null;
    if (typeNode.type === 'type_identifier') return typeNode.text;
    if (typeNode.type === 'nested_type_identifier') {
        return typeNode.childForFieldName('name')?.text || null;
    }
    if (typeNode.type === 'generic_type') {
        return aliasBaseTypeName(typeNode.childForFieldName('name') || typeNode.namedChild(0));
    }
    if (typeNode.type === 'parenthesized_type') {
        return aliasBaseTypeName(typeNode.namedChild(0));
    }
    return null;
}

/** Whether a call's parent, through parentheses, is of `parentType` (fix #402). */
function directlyAwaited(node, awaitType) {
    let parent = node.parent;
    while (parent?.type === 'parenthesized_expression') parent = parent.parent;
    return parent?.type === awaitType;
}

/** Whether a function/arrow node carries the `async` keyword token (fix #402). */
function hasAsyncToken(node) {
    for (let i = 0; i < (node?.childCount || 0); i++) {
        const child = node.child(i);
        if (child.type === 'async') return true;
    }
    return false;
}

/**
 * Check if function is a generator
 * @param {object} node - Function node
 * @returns {boolean}
 */
function isGenerator(node) {
    return node.type === 'generator_function_declaration' ||
           node.type === 'generator_function';
}

/**
 * Extract generics from a function node
 * @param {object} node - Function node
 * @returns {string|null}
 */
function extractGenerics(node) {
    const typeParamsNode = node.childForFieldName('type_parameters');
    if (typeParamsNode) {
        return typeParamsNode.text;
    }
    return null;
}

/**
 * Get assignment name from left side of assignment
 */
function getAssignmentName(leftNode) {
    if (!leftNode) return null;
    if (leftNode.type === 'identifier') return leftNode.text;
    if (leftNode.type === 'member_expression') {
        const propNode = leftNode.childForFieldName('property');
        if (propNode && (propNode.type === 'property_identifier' || propNode.type === 'identifier')) {
            return propNode.text;
        }
    }
    return null;
}

// Names of the global object itself: a property assigned on one of them
// (unshadowed) is a global binding that bare names resolve to.
const JS_GLOBAL_OBJECT_NAMES = new Set(['globalThis', 'window', 'self', 'global']);

const FUNCTION_NODE_TYPES = new Set([
    'function_declaration', 'function_expression', 'function', 'arrow_function',
    'method_definition', 'generator_function', 'generator_function_declaration',
]);

// A leading comment inside parentheses is a named child. Look past it
// for callables in both declaration passes. Other values keep their
// existing treatment, including state bindings for wrapped classes.
function unwrapInitializer(node) {
    const value = unwrapValueExpression(node);
    if (value?.type !== 'comment') return value;
    const inner = unwrapValueExpression(node, true);
    return FUNCTION_NODE_TYPES.has(inner?.type) ? inner : value;
}

/** Names a binding pattern declares (identifiers, shorthand, rest, defaults' targets). */
function collectPatternNames(pattern, out, withNodes = false) {
    if (!pattern) return;
    if (pattern.type === 'required_parameter' || pattern.type === 'optional_parameter') {
        collectPatternNames(pattern.childForFieldName('pattern') || pattern.childForFieldName('name'), out, withNodes);
        return;
    }
    if (pattern.type === 'identifier' || pattern.type === 'shorthand_property_identifier_pattern') {
        out.push(withNodes ? pattern : pattern.text);
        return;
    }
    if (pattern.type === 'pair_pattern' || pattern.type === 'pair') {
        collectPatternNames(pattern.childForFieldName('value'), out, withNodes);
        return;
    }
    if (pattern.type === 'assignment_pattern' || pattern.type === 'object_assignment_pattern') {
        collectPatternNames(pattern.childForFieldName('left') || pattern.childForFieldName('pattern'), out, withNodes);
        return;
    }
    if (pattern.type === 'type_annotation') return;
    for (let i = 0; i < pattern.namedChildCount; i++) collectPatternNames(pattern.namedChild(i), out, withNodes);
}

// Module-level alias: findCallsInCode declares its own one-argument
// collectPatternNames for module value bindings.
const collectBoundPatternNames = collectPatternNames;

// Function kinds whose parameters bind in their own range (fix #397).
const JS_SHADOW_FUNCTIONS = new Set(['arrow_function', 'function_expression', 'function_declaration',
    'function', 'method_definition', 'generator_function', 'generator_function_declaration']);

/** A declarator value that is a require()/import() (through await, parens, `.member`). */
function isImportInitializerNode(value) {
    let v = value;
    for (;;) {
        if (!v) return false;
        if (v.type === 'await_expression' || v.type === 'parenthesized_expression') {
            v = v.namedChild(0);
            continue;
        }
        if (v.type === 'member_expression' || v.type === 'subscript_expression') {
            v = v.childForFieldName('object');
            continue;
        }
        break;
    }
    if (v.type !== 'call_expression') return false;
    const fn = v.childForFieldName('function');
    return !!fn && (fn.type === 'import' || (fn.type === 'identifier' && fn.text === 'require'));
}

/** Record the bindings one statement introduces into `table` (first wins). */
function collectStatementBindings(stmt, table) {
    const add = (name, binding) => { if (name && !table.has(name)) table.set(name, binding); };
    if (stmt.type === 'export_statement') {
        const declaration = stmt.childForFieldName('declaration');
        if (declaration) collectStatementBindings(declaration, table);
        return;
    }
    if (stmt.type === 'lexical_declaration' || stmt.type === 'variable_declaration') {
        for (let i = 0; i < stmt.namedChildCount; i++) {
            const declarator = stmt.namedChild(i);
            if (declarator.type !== 'variable_declarator') continue;
            const target = declarator.childForFieldName('name');
            const start = stmt.startIndex;
            const line = stmt.startPosition.row + 1;
            if (target?.type === 'identifier') {
                add(target.text, { kind: 'declarator', value: declarator.childForFieldName('value'), declarator,
                    start, line });
            } else {
                const names = [];
                collectPatternNames(target, names);
                for (const name of names) add(name, { kind: 'pattern', declarator, start, line });
            }
        }
        return;
    }
    if (stmt.type === 'function_declaration' || stmt.type === 'generator_function_declaration' ||
        stmt.type === 'class_declaration') {
        add(stmt.childForFieldName('name')?.text,
            { kind: stmt.type === 'class_declaration' ? 'class' : 'function', line: stmt.startPosition.row + 1 });
        return;
    }
    if (stmt.type === 'import_statement') {
        for (const clause of stmt.namedChildren) {
            if (clause.type !== 'import_clause') continue;
            for (const part of clause.namedChildren) {
                if (part.type === 'identifier') add(part.text, { kind: 'import', spec: part, statement: stmt });
                else if (part.type === 'namespace_import') {
                    for (const child of part.namedChildren) {
                        if (child.type === 'identifier') add(child.text, { kind: 'import', spec: part, statement: stmt });
                    }
                } else if (part.type === 'named_imports') {
                    for (const spec of part.namedChildren) {
                        const local = spec.childForFieldName('alias') || spec.childForFieldName('name');
                        if (local) add(local.text, { kind: 'import', spec, statement: stmt });
                    }
                }
            }
        }
    }
}

// Statement-list binding tables per tree, by node id: one scan per list
// however many member assignments look names up in it.
const statementListTables = new WeakMap();

function statementListBindings(listNode) {
    let byId = statementListTables.get(listNode.tree);
    if (!byId) {
        byId = new Map();
        statementListTables.set(listNode.tree, byId);
    }
    let table = byId.get(listNode.id);
    if (!table) {
        table = new Map();
        for (let i = 0; i < listNode.namedChildCount; i++) {
            collectStatementBindings(listNode.namedChild(i), table);
        }
        byId.set(listNode.id, table);
    }
    return table;
}

/**
 * The declaration of `name` visible at `refNode`: statement-list bindings
 * (hoisted declarations anywhere in the list), loop and catch bindings,
 * parameters and a function expression's own name; null when free.
 */
function declarationVisibleAt(refNode, name) {
    for (let p = refNode.parent; p; p = p.parent) {
        if (p.type === 'statement_block' || p.type === 'program' || p.type === 'class_static_block') {
            const binding = statementListBindings(p).get(name);
            if (binding) return binding;
        } else if (p.type === 'for_statement' || p.type === 'for_in_statement') {
            const head = p.childForFieldName('initializer') || p.childForFieldName('left');
            if (head) {
                const names = [];
                if (head.type === 'lexical_declaration' || head.type === 'variable_declaration') {
                    const table = new Map();
                    collectStatementBindings(head, table);
                    if (table.has(name)) return { kind: 'loop' };
                } else {
                    collectPatternNames(head, names);
                    if (names.includes(name)) return { kind: 'loop' };
                }
            }
        } else if (p.type === 'catch_clause') {
            const names = [];
            collectPatternNames(p.childForFieldName('parameter'), names);
            if (names.includes(name)) return { kind: 'param' };
        } else if (FUNCTION_NODE_TYPES.has(p.type)) {
            const params = p.childForFieldName('parameters') || p.childForFieldName('parameter');
            if (params) {
                const names = [];
                collectPatternNames(params, names);
                if (names.includes(name)) return { kind: 'param' };
            }
            if ((p.type === 'function_expression' || p.type === 'function' ||
                p.type === 'generator_function') && p.childForFieldName('name')?.text === name) {
                return { kind: 'function' };
            }
        } else if (p.type === 'class' && p.childForFieldName('name')?.text === name) {
            return { kind: 'class' };
        }
    }
    return null;
}

/** A value that is a fresh or module object, never the global object. */
function provablyNonGlobalValue(valueNode) {
    let value = unwrapValueExpression(valueNode);
    while (value?.type === 'assignment_expression') {
        value = unwrapValueExpression(value.childForFieldName('right'));
    }
    if (!value) return false;
    if (['new_expression', 'object', 'array', 'class', 'function_expression', 'function',
        'arrow_function', 'generator_function'].includes(value.type)) return true;
    const callee = value.type === 'call_expression' ? value.childForFieldName('function') : null;
    return callee?.type === 'identifier' && callee.text === 'require';
}

/**
 * Whether `this` at a node is an object other than the global object: a
 * class member body, or a function installed as a method (object literal
 * value, member assignment). A plain function's `this` can be the global
 * object (a sloppy-mode plain call), as can module-level `this` in a script.
 */
function thisIsNonGlobalObject(thisNode) {
    for (let p = thisNode.parent; p; p = p.parent) {
        if (p.type === 'arrow_function') continue;
        if (p.type === 'method_definition' || p.type === 'class_body' ||
            p.type === 'class_static_block') return true;
        if (p.type === 'function_expression' || p.type === 'function' ||
            p.type === 'generator_function') {
            const holder = p.parent;
            if (holder?.type === 'pair' && sameNode(holder.childForFieldName('value'), p)) return true;
            return holder?.type === 'assignment_expression' &&
                sameNode(holder.childForFieldName('right'), p) &&
                holder.childForFieldName('left')?.type === 'member_expression';
        }
        if (p.type === 'function_declaration' || p.type === 'generator_function_declaration' ||
            p.type === 'program') return false;
    }
    return false;
}

/**
 * What the object of a member assignment (`obj.f = function () {}`) is for
 * bare-name lookup: 'global' when it is the global object (the member is a
 * global binding), 'object' when it is provably another object (the member
 * creates no name a bare call can reach), null when it may be either (a
 * parameter, a plain function's `this`, a value UCN does not follow).
 */
function classifyAssignedObject(objectNode) {
    const node = unwrapValueExpression(objectNode);
    if (!node) return null;
    if (node.type === 'this') return thisIsNonGlobalObject(node) ? 'object' : null;
    if (node.type === 'identifier') {
        const declaration = declarationVisibleAt(node, node.text);
        if (!declaration) return JS_GLOBAL_OBJECT_NAMES.has(node.text) ? 'global' : 'object';
        if (declaration.kind === 'function' || declaration.kind === 'class' ||
            declaration.kind === 'import') return 'object';
        if (declaration.kind === 'declarator' && provablyNonGlobalValue(declaration.value)) return 'object';
        // `var global = globalThis` (fix #397, handlebars-measured): a
        // binding of the global object itself, never assigned again, names
        // the global object.
        if (declaration.kind === 'declarator' && declaration.declarator &&
            globalObjectAlias(declaration.declarator, node.text)) return 'global';
        return null;
    }
    if (node.type === 'member_expression' || node.type === 'subscript_expression') {
        // A property value is the global object only through a global
        // alias of the global object itself (`window.self`).
        const property = node.type === 'member_expression'
            ? node.childForFieldName('property')?.text : null;
        if (property && JS_GLOBAL_OBJECT_NAMES.has(property) &&
            classifyAssignedObject(node.childForFieldName('object')) === 'global') return 'global';
        return 'object';
    }
    return null;
}

/**
 * Whether a declarator binds the global object and nothing assigns the name
 * again in its scope: `var global = globalThis`, `const root = window`.
 */
function globalObjectAlias(declarator, name) {
    const value = unwrapValueExpression(declarator.childForFieldName('value'));
    if (value?.type !== 'identifier' || !JS_GLOBAL_OBJECT_NAMES.has(value.text) ||
        declarationVisibleAt(value, value.text)) return false;
    const statement = declarator.parent;
    const scope = statement?.parent;
    if (!scope) return false;
    if (statement.type === 'lexical_declaration' && statement.child(0)?.type === 'const') return true;
    for (const assignment of scope.descendantsOfType(['assignment_expression', 'augmented_assignment_expression'])) {
        const left = assignment.childForFieldName('left');
        if (left?.type === 'identifier' && left.text === name) return false;
    }
    return true;
}

/** True when a declaration is outside every function/class body. */
function isModuleScope(node) {
    let current = node && node.parent;
    while (current) {
        if (current.type === 'function_declaration' || current.type === 'arrow_function' ||
            current.type === 'function_expression' || current.type === 'method_definition' ||
            current.type === 'generator_function_declaration' || current.type === 'generator_function' ||
            current.type === 'class_body') {
            return false;
        }
        if (current.type === 'program' || current.type === 'module') return true;
        current = current.parent;
    }
    return false;
}

/** Unwrap common type/runtime wrappers around an object-literal registry. */
function unwrapObjectRegistry(node) {
    let current = node;
    while (current && (current.type === 'parenthesized_expression' ||
        current.type === 'as_expression' || current.type === 'satisfies_expression' ||
        current.type === 'type_assertion')) {
        current = current.namedChild(0);
    }
    if (current && current.type === 'object') return current;
    if (current && current.type === 'call_expression') {
        const callee = current.childForFieldName('function');
        if (callee && (callee.text === 'Object.freeze' || callee.text === 'Object.seal')) {
            const args = current.childForFieldName('arguments');
            const first = args && args.namedChild(0);
            return unwrapObjectRegistry(first);
        }
    }
    return null;
}

// The module specifier is the cooked string. Keep the original token
// for edits, but resolve the same path the module loader sees (#970).
function esmSource(node) {
    const raw = node.text;
    if (node.hasError || raw.length < 2 || raw[0] !== raw.at(-1)) return null;
    const value = decodeJsSpelling(raw.slice(1, -1), true);
    return value?.includes('\0') ? null : value;
}

// Capture the few escaped spellings once, while the parser has the
// tree. Re-reading every source for every rename is costly, and ordinary
// text matching cannot see these spellings. Keep one witness per name,
// preferring a local identifier over a separately editable module key.
function escapedIdentifierFacts(root) {
    const found = new Map();
    for (const token of root.descendantsOfType(['identifier', 'type_identifier',
        'property_identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern'])) {
        const spelling = token.text;
        if (!spelling.includes('\\u')) continue;
        const name = decodeJsSpelling(spelling, false);
        if (!name || found.has(name) && !found.get(name).specifier) continue;
        const spec = token.parent;
        let specifier = spec.type === 'export_specifier' && sameNode(spec.childForFieldName('alias'), token);
        if (!specifier && (spec.type === 'import_specifier' || spec.type === 'export_specifier') &&
            sameNode(spec.childForFieldName('name'), token)) {
            let parent = spec.parent;
            while (parent && !parent.childForFieldName('source')) parent = parent.parent;
            specifier = !!parent;
        }
        found.set(name, { name, spelling, line: token.startPosition.row + 1, ...(specifier && { specifier }) });
    }
    return [...found.values()];
}

function objectPropertyName(nameNode) {
    if (!nameNode) return null;
    if (nameNode.type === 'identifier' || nameNode.type === 'property_identifier') return nameNode.text;
    if (nameNode.type === 'string') {
        const raw = nameNode.text;
        if (raw.length >= 2 && raw[0] === raw[raw.length - 1]) return raw.slice(1, -1);
    }
    return null;
}

// A non-computed method's key has the value of its identifier or string
// literal. Class constructor identity uses that value, including escapes.
function classMethodName(node) {
    const raw = objectPropertyName(node);
    return decodeJsSpelling(raw, node?.type === 'string');
}

/** The cooked value of a literal string or template, or null for a computed or broken token. */
function cookedStringLiteral(node) {
    node = unwrapValueExpression(node, true);
    const template = node?.type === 'template_string';
    if (!template && node?.type !== 'string') return null;
    if (template && node.namedChildren.some(child => child.type === 'template_substitution')) return null;
    const raw = node.text;
    if (raw.length < 2 || raw[0] !== raw.at(-1)) return null;
    // Template values normalize source newlines before escape processing.
    const body = raw.slice(1, -1);
    const result = {};
    result.name = decodeJsSpelling(template ? body.replace(/\r\n?/g, '\n') : body, true, template ? null : result);
    return result;
}

/**
 * Index function-valued object properties. Module-scope objects are dynamic
 * dispatch surfaces (`HANDLERS[command](...)`); without symbols for their
 * members, calls inside them are orphaned and reachability/deadcode lie.
 */
function appendObjectFunctionMembers(objectNode, functions, lines, extraFields = {}) {
    if (!objectNode) return 0;
    let added = 0;
    for (let i = 0; i < objectNode.namedChildCount; i++) {
        const prop = objectNode.namedChild(i);
        let nameNode = null;
        let fnNode = null;
        if (prop.type === 'method_definition') {
            nameNode = prop.childForFieldName('name');
            fnNode = prop;
        } else if (prop.type === 'pair') {
            const value = prop.childForFieldName('value');
            if (value && (value.type === 'function_expression' || value.type === 'arrow_function' ||
                value.type === 'generator_function')) {
                nameNode = prop.childForFieldName('key');
                fnNode = value;
            }
        }
        const name = objectPropertyName(nameNode);
        if (!name || !fnNode) continue;
        // `get name() {}` / `set name(v) {}` in the literal: one property
        // accessed by reads and writes (fix #397).
        let accessorKind = null;
        if (prop.type === 'method_definition') {
            for (let c = 0; c < prop.childCount; c++) {
                const token = prop.child(c);
                if (nameNode && token.startIndex >= nameNode.startIndex) break;
                if (token.type === 'get' || token.type === 'set') accessorKind = token.type;
            }
        }

        const paramsNode = fnNode.childForFieldName('parameters');
        const { startLine, endLine, indent, sourceSpan } = nodeToLocation(prop, lines);
        const returnType = extractReturnType(fnNode);
        const generics = extractGenerics(fnNode);
        const docstring = extractJSDocstring(lines, startLine);
        const paramsStructured = parseStructuredParams(paramsNode, 'javascript');
        const typeAnno = buildTypeAnnotations(paramsStructured, returnType, lines, startLine, true);
        const modifiers = extractModifiers(fnNode);
        functions.push({
            name,
            params: extractParams(paramsNode),
            paramsStructured,
            startLine,
            endLine,
            sourceSpan,
            indent,
            isArrow: fnNode.type === 'arrow_function',
            isGenerator: isGenerator(fnNode),
            isAsync: modifiers.includes('async'),
            modifiers,
            memberAssigned: true,
            registryMember: true,
            // The literal's own line: members of one object literal share it
            // (fix #397: `this` in a member names that object).
            objectLiteralLine: objectNode.startPosition.row + 1,
            ...(accessorKind && { memberType: accessorKind }),
            // An object literal member is a property of a fresh object: no
            // bare name reaches it, except a self-named function
            // expression's own name inside its body (fix #384).
            assignedObject: 'object',
            ...(fnNode.type !== 'method_definition' &&
                fnNode.childForFieldName('name')?.text === name && { selfNamed: true }),
            ...extraFields,
            ...typeAnno,
            ...(generics && { generics }),
            ...(docstring && { docstring }),
        });
        added++;
    }
    return added;
}

/**
 * Extract modifiers from a declaration NODE — AST tokens, never text
 * (fix #249: the first-line regex fabricated export/async/default from
 * string literals, comments, and `m?.default?.()` on one-line functions,
 * leaking fake exports into api/fileExports and corrupting isAsync).
 * Accepts the declaration or its export_statement wrapper.
 */
function extractModifiers(node, callable) {
    const mods = [];
    if (!node) return mods;
    let decl = node;
    if (node.type === 'export_statement') {
        mods.push('export');
        decl = node.childForFieldName('declaration') || node;
    }
    // Comma-separated declarations can mix synchronous and async values.
    // Read the token on the actual function, including wrapped initializers.
    if (hasAsyncToken(callable || decl)) mods.push('async');
    if (node.type === 'export_statement') {
        for (let i = 0; i < node.childCount; i++) {
            if (node.child(i).type === 'default') { mods.push('default'); break; }
        }
    }
    return mods;
}

/**
 * Extract decorators from a JS/TS class or method node.
 * In tree-sitter-javascript/typescript, decorators are direct children of the node.
 * @param {object} node - AST node (class_declaration, method_definition, etc.)
 * @returns {string[]} Array of decorator names (without @)
 */
function extractDecorators(node) {
    const decorators = [];
    const consume = (n) => {
        if (n.type !== 'decorator') return;
        let text = n.text.replace(/^@/, '');
        const parenIdx = text.indexOf('(');
        if (parenIdx > 0) text = text.substring(0, parenIdx);
        decorators.push(text);
    };

    // 1. Direct children — covers most class/method decorators.
    for (let i = 0; i < node.namedChildCount; i++) {
        consume(node.namedChild(i));
    }

    // 2. When a class/function is wrapped in `export class …`, tree-sitter
    //    wraps it in an `export_statement`. The decorator becomes a sibling
    //    of the inner declaration *inside* that export_statement. Walk the
    //    wrapper's children for any decorator preceding the inner node.
    if (node.parent && node.parent.type === 'export_statement') {
        const wrapper = node.parent;
        let myIdx = -1;
        for (let i = 0; i < wrapper.namedChildCount; i++) {
            if (wrapper.namedChild(i).id === node.id) { myIdx = i; break; }
        }
        for (let i = myIdx - 1; i >= 0; i--) {
            const sib = wrapper.namedChild(i);
            if (sib.type === 'decorator') consume(sib);
            else break;
        }
    }

    // 3. Some grammars place decorators as preceding siblings of the
    //    declaration itself (rather than wrapping in export_statement).
    //    Walk back from this node within its parent.
    if (node.parent && node.parent.type !== 'export_statement') {
        const parent = node.parent;
        let myIdx = -1;
        for (let i = 0; i < parent.namedChildCount; i++) {
            if (parent.namedChild(i).id === node.id) { myIdx = i; break; }
        }
        for (let i = myIdx - 1; i >= 0; i--) {
            const sib = parent.namedChild(i);
            if (sib.type === 'decorator') consume(sib);
            else break;
        }
    }
    return decorators;
}

/**
 * Extract decorators along with their string-literal first argument.
 * Returns array of { name, args, firstStringArg } where:
 *   - name is the decorator name (no @)
 *   - args is the raw argument text (without outer parens), or null
 *   - firstStringArg is the literal value of the first string-literal argument, or null
 *
 *   @Get(':id')               → { name: 'Get', args: "':id'", firstStringArg: ':id' }
 *   @Controller('/api/users') → { name: 'Controller', args: "'/api/users'", firstStringArg: '/api/users' }
 *   @Injectable               → { name: 'Injectable', args: null, firstStringArg: null }
 *
 * Used by route extraction (NestJS, etc.) — only the firstStringArg is currently
 * consumed by core/bridge.js, but `args` is preserved for future structural-search use.
 */
function extractDecoratorsWithArgs(node) {
    const result = [];
    const { extractStringArg } = require('./utils');

    const consume = (n) => {
        if (n.type !== 'decorator') return;
        // tree-sitter-javascript: decorator has a single 'expression' child.
        // Look for call_expression vs identifier vs member_expression.
        let inner = null;
        for (let i = 0; i < n.namedChildCount; i++) {
            const c = n.namedChild(i);
            if (!c.type.endsWith('comment')) { inner = c; break; }
        }
        if (!inner) return;

        if (inner.type === 'call_expression') {
            const fn = inner.childForFieldName('function');
            const argsNode = inner.childForFieldName('arguments');
            if (!fn || !argsNode) return;
            const name = fn.text;
            // Get raw arg text without the surrounding parens
            const argsText = argsNode.text.replace(/^\(|\)$/g, '');
            // Find first string-literal arg
            let firstStringArg = null;
            for (let j = 0; j < argsNode.namedChildCount; j++) {
                const arg = argsNode.namedChild(j);
                if (arg.type.endsWith('comment')) continue;
                const s = extractStringArg(arg);
                if (s && !s.interp) { firstStringArg = s.value; break; }
                if (s) { firstStringArg = s.value; break; }
                break;
            }
            result.push({ name, args: argsText, firstStringArg });
        } else if (inner.type === 'identifier' || inner.type === 'member_expression') {
            // Plain decorator: @Injectable
            result.push({ name: inner.text, args: null, firstStringArg: null });
        }
    };

    // Same traversal as extractDecorators
    for (let i = 0; i < node.namedChildCount; i++) {
        consume(node.namedChild(i));
    }
    if (node.parent && node.parent.type === 'export_statement') {
        const wrapper = node.parent;
        let myIdx = -1;
        for (let i = 0; i < wrapper.namedChildCount; i++) {
            if (wrapper.namedChild(i).id === node.id) { myIdx = i; break; }
        }
        for (let i = myIdx - 1; i >= 0; i--) {
            const sib = wrapper.namedChild(i);
            if (sib.type === 'decorator') consume(sib);
            else break;
        }
    }
    if (node.parent && node.parent.type !== 'export_statement') {
        const parent = node.parent;
        let myIdx = -1;
        for (let i = 0; i < parent.namedChildCount; i++) {
            if (parent.namedChild(i).id === node.id) { myIdx = i; break; }
        }
        for (let i = myIdx - 1; i >= 0; i--) {
            const sib = parent.namedChild(i);
            if (sib.type === 'decorator') consume(sib);
            else break;
        }
    }
    return result;
}

// --- Single-pass helpers: extracted from find* callbacks ---

const FUNCTION_SCOPE_NODES = new Set([
    'function_declaration', 'generator_function_declaration',
    'function_expression', 'generator_function', 'arrow_function',
    'method_definition',
]);

function lexicalOwnerRange(node) {
    for (let parent = node?.parent; parent; parent = parent.parent) {
        if (!FUNCTION_SCOPE_NODES.has(parent.type)) continue;
        const body = parent.childForFieldName('body') || parent;
        return {
            lexicalScopeStartLine: body.startPosition.row + 1,
            lexicalScopeEndLine: body.endPosition.row + 1,
        };
    }
    return {};
}

/**
 * Concrete runtime value returned by a function when every reachable return
 * constructs the same class. Nested functions/classes are separate scopes.
 * This complements (never guesses beyond) a declared interface return type.
 */
function extractReturnedConcreteType(node) {
    const body = node.childForFieldName('body');
    if (!body) return null;
    const types = [];
    let incomplete = false;
    const stack = [body];
    while (stack.length > 0) {
        const current = stack.pop();
        if (current !== body && FUNCTION_SCOPE_NODES.has(current.type)) continue;
        if (current.type === 'class_declaration' || current.type === 'class') continue;
        if (current.type === 'return_statement') {
            const value = current.namedChild(0);
            if (value?.type !== 'new_expression') {
                incomplete = true;
                continue;
            }
            const constructor = value.childForFieldName('constructor');
            if (!constructor ||
                !['identifier', 'member_expression'].includes(constructor.type)) {
                incomplete = true;
                continue;
            }
            types.push(constructor.text.split('.').pop());
            continue;
        }
        for (let i = current.namedChildCount - 1; i >= 0; i--) {
            stack.push(current.namedChild(i));
        }
    }
    return !incomplete && types.length > 0 && new Set(types).size === 1
        ? types[0] : null;
}

/**
 * Whether every explicit value-producing return yields the current receiver.
 * A fallthrough/empty return cannot feed a subsequent chained call, so it does
 * not compete with `this`; any other returned value makes the result unknown.
 */
function returnsReceiverSelf(node) {
    const body = node.childForFieldName('body');
    if (!body) return false;
    let sawSelf = false;
    const stack = [body];
    while (stack.length > 0) {
        const current = stack.pop();
        if (current !== body && FUNCTION_SCOPE_NODES.has(current.type)) continue;
        if (current.type === 'class_declaration' || current.type === 'class') continue;
        if (current.type === 'return_statement') {
            const value = current.namedChild(0);
            if (!value) continue;
            if (value.type !== 'this') return false;
            sawSelf = true;
            continue;
        }
        for (let i = current.namedChildCount - 1; i >= 0; i--) {
            stack.push(current.namedChild(i));
        }
    }
    return sawSelf;
}

/**
 * Exact call expression returned by an expression-bodied arrow. This is a
 * syntax proof, not return-type inference: query-time flow resolves the call
 * through its ordinary import/receiver ownership rails. Block bodies,
 * conditionals, and other expressions deliberately stay unmarked.
 */
function returnedArrowCallSpan(node) {
    if (node.type !== 'arrow_function') return null;
    let body = node.childForFieldName('body');
    while (body?.type === 'parenthesized_expression' && body.namedChildCount === 1) {
        body = body.namedChild(0);
    }
    if (body?.type !== 'call_expression') return null;
    return { start: body.startIndex, end: body.endIndex };
}

/**
 * Exact `this.field...` value returned by a one-statement method body. The
 * deliberately narrow shape proves both that the member path is returned and
 * that no fallthrough/alternate return widens the compiler-inferred type.
 */
function returnedReceiverFieldPath(node) {
    const body = node.childForFieldName('body');
    if (!body || body.type !== 'statement_block' || body.namedChildCount !== 1) {
        return null;
    }
    const statement = body.namedChild(0);
    if (statement?.type !== 'return_statement' || statement.namedChildCount !== 1) {
        return null;
    }
    let value = statement.namedChild(0);
    while (value?.type === 'parenthesized_expression' && value.namedChildCount === 1) {
        value = value.namedChild(0);
    }
    const fields = [];
    while (value?.type === 'member_expression') {
        const property = value.childForFieldName('property');
        const object = value.childForFieldName('object');
        if (!property || !object ||
            !['property_identifier', 'private_property_identifier', 'identifier']
                .includes(property.type)) {
            return null;
        }
        fields.unshift(property.text);
        value = object;
    }
    return value?.type === 'this' && fields.length > 0 ? fields : null;
}

/**
 * Process a node for function extraction (single-pass helper)
 * Returns true if node was matched, false otherwise
 */
function _processFunction(node, functions, processedRanges, lines) {
    const rangeKey = `${node.startIndex}-${node.endIndex}`;

    // Function declarations
    if (node.type === 'function_declaration' || node.type === 'generator_function_declaration') {
        if (processedRanges.has(rangeKey)) return false;
        processedRanges.add(rangeKey);

        const nameNode = node.childForFieldName('name');
        const paramsNode = node.childForFieldName('parameters');

        if (nameNode) {
            const { startLine, endLine, indent, sourceSpan } = nodeToLocation(node, lines);
            const returnType = extractReturnType(node);
            const returnedConcreteType = extractReturnedConcreteType(node);
            const generics = extractGenerics(node);
            const docstring = extractJSDocstring(lines, startLine);
            const isGen = isGenerator(node);
            const paramsStructured = parseStructuredParams(paramsNode, 'javascript');
            const typeAnno = buildTypeAnnotations(paramsStructured, returnType, lines, startLine, true);
            // Check parent for export status (function_declaration inside export_statement)
            const modifiers = node.parent && node.parent.type === 'export_statement'
                ? extractModifiers(node.parent)
                : extractModifiers(node);
            // Feature B: explicit isAsync flag (auditAsync needs to know whether
            // the fn was declared `async function`).
            const isAsync = modifiers.includes('async');

            functions.push({
                name: nameNode.text,
                params: extractParams(paramsNode),
                paramsStructured,
                startLine,
                endLine,
                sourceSpan,
                indent,
                isArrow: false,
                isGenerator: isGen,
                isAsync,
                modifiers,
                ...lexicalOwnerRange(node),
                ...typeAnno,
                ...(returnedConcreteType && { returnedConcreteType }),
                ...(generics && { generics }),
                ...(docstring && { docstring })
            });
        }
        return true;
    }

    // Named function expressions used as callbacks have a real lexical
    // definition even when no variable owns them: `test('x', function run()
    // {})`.  Property/variable assignments are handled by their binding
    // branches below; indexing the expression name there as a second symbol
    // would manufacture a duplicate public definition.
    if (node.type === 'function_expression' || node.type === 'generator_function') {
        const parent = node.parent;
        const isBoundValue = (parent?.type === 'variable_declarator' &&
                sameNode(parent.childForFieldName('value'), node)) ||
            (parent?.type === 'assignment_expression' &&
                sameNode(parent.childForFieldName('right'), node)) ||
            (parent?.type === 'pair' && sameNode(parent.childForFieldName('value'), node));
        const nameNode = node.childForFieldName('name');
        if (!isBoundValue && nameNode && !processedRanges.has(rangeKey)) {
            processedRanges.add(rangeKey);
            const paramsNode = node.childForFieldName('parameters');
            const { startLine, endLine, indent, sourceSpan } = nodeToLocation(node, lines);
            const returnType = extractReturnType(node);
            const generics = extractGenerics(node);
            const paramsStructured = parseStructuredParams(paramsNode, 'javascript');
            const typeAnno = buildTypeAnnotations(paramsStructured, returnType, lines, startLine, true);
            const docstring = extractJSDocstring(lines, startLine);
            functions.push({
                name: nameNode.text,
                params: extractParams(paramsNode),
                paramsStructured,
                startLine,
                endLine,
                sourceSpan,
                indent,
                isArrow: false,
                isGenerator: isGenerator(node),
                isAsync: hasAsyncToken(node),
                modifiers: [],
                // ECMA-262: a FunctionExpression's BindingIdentifier is in
                // scope only within its own body — the name creates no
                // file-level binding (never enters the bindings table) and
                // the expression is consumed where it appears (argument /
                // value position), so deadcode never audits it.
                bodyScopedName: true,
                ...typeAnno,
                ...(generics && { generics }),
                ...(docstring && { docstring })
            });
        }
        return true;
    }

    // TypeScript function signatures (e.g., in .d.ts files)
    if (node.type === 'function_signature') {
        if (processedRanges.has(rangeKey)) return false;
        processedRanges.add(rangeKey);

        const nameNode = node.childForFieldName('name');
        const paramsNode = node.childForFieldName('parameters');

        if (nameNode) {
            const { startLine, endLine, indent, sourceSpan } = nodeToLocation(node, lines);
            const returnType = extractReturnType(node);
            const generics = extractGenerics(node);
            const docstring = extractJSDocstring(lines, startLine);
            const paramsStructured = parseStructuredParams(paramsNode, 'typescript');
            const typeAnno = buildTypeAnnotations(paramsStructured, returnType, lines, startLine, true);

            functions.push({
                name: nameNode.text,
                params: extractParams(paramsNode),
                paramsStructured,
                startLine,
                endLine,
                sourceSpan,
                indent,
                isArrow: false,
                isGenerator: false,
                isSignature: true,
                modifiers: [],
                ...typeAnno,
                ...(generics && { generics }),
                ...(docstring && { docstring })
            });
        }
        return true;
    }

    // Variable declarations with arrow functions or function expressions
    if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
        if (processedRanges.has(rangeKey)) return false;
        const declarators = node.namedChildren.filter(child => child.type === 'variable_declarator');

        for (let i = 0; i < node.namedChildCount; i++) {
            const declarator = node.namedChild(i);
            if (declarator.type === 'variable_declarator') {
                const nameNode = declarator.childForFieldName('name');
                // A function wrapped in parentheses, a cast or a satisfies
                // clause (`((next) => ..) as Middleware`, fix #434) is the
                // value the declaration binds.
                const valueNode = unwrapInitializer(declarator.childForFieldName('value'));

                if (nameNode && valueNode) {
                    const isArrow = valueNode.type === 'arrow_function';
                    const isFnExpr = valueNode.type === 'function_expression' ||
                                     valueNode.type === 'generator_function';

                    if (isArrow || isFnExpr) {
                        processedRanges.add(rangeKey);
                        const paramsNode = valueNode.childForFieldName('parameters') ||
                            valueNode.childForFieldName('parameter');
                        // A comma-separated declaration binds distinct functions.
                        // Its other declarators are outside this callable's extent.
                        const { startLine, endLine, indent } = nodeToLocation(
                            declarators.length === 1 ? node : declarator, lines);
                        const returnType = extractReturnType(valueNode);
                        const generics = extractGenerics(valueNode);
                        const docstring = extractJSDocstring(lines, startLine);
                        const isGen = isGenerator(valueNode);
                        const paramsStructured = parseStructuredParams(paramsNode, 'javascript');
                        const typeAnno = buildTypeAnnotations(paramsStructured, returnType, lines, startLine, true);
                        // Check parent for export status (lexical_declaration inside export_statement)
                        const modifiers = extractModifiers(
                            node.parent?.type === 'export_statement' ? node.parent : node, valueNode);
                        const isAsync = modifiers.includes('async');
                        const returnedCall = returnedArrowCallSpan(valueNode);

                        functions.push({
                            name: nameNode.text,
                            params: extractParams(paramsNode),
                            paramsStructured,
                            startLine,
                            nameLine: nameNode.startPosition.row + 1,
                            endLine, sourceSpan: nodeToLocation(valueNode, lines).sourceSpan,
                            indent,
                            isArrow,
                            isGenerator: isGen,
                            isAsync,
                            modifiers,
                            ...lexicalOwnerRange(node),
                            ...typeAnno,
                            ...(returnedCall && {
                                returnedCallStart: returnedCall.start,
                                returnedCallEnd: returnedCall.end,
                            }),
                            ...(generics && { generics }),
                            ...(docstring && { docstring })
                        });
                    }

                    // React wrapper patterns: React.forwardRef(...), React.memo(...), forwardRef(...), memo(...)
                    // const Button = React.forwardRef<Props, Ref>((props, ref) => ...)
                    // const Memoized = memo((props) => ...)
                    if (!isArrow && !isFnExpr && valueNode.type === 'call_expression') {
                        const funcNode = valueNode.childForFieldName('function');
                        if (funcNode) {
                            let wrapperName = null;
                            if (funcNode.type === 'member_expression') {
                                const prop = funcNode.childForFieldName('property');
                                wrapperName = prop?.text;
                            } else if (funcNode.type === 'identifier') {
                                wrapperName = funcNode.text;
                            }
                            if (wrapperName === 'forwardRef' || wrapperName === 'memo') {
                                const argsNode = valueNode.childForFieldName('arguments');
                                if (argsNode && argsNode.namedChildCount > 0) {
                                    const innerFn = argsNode.namedChild(0);
                                    if (innerFn && (innerFn.type === 'arrow_function' || innerFn.type === 'function_expression')) {
                                        processedRanges.add(rangeKey);
                                        const paramsNode = innerFn.childForFieldName('parameters');
                                        const { startLine, endLine, indent } = nodeToLocation(
                                            declarators.length === 1 ? node : declarator, lines);
                                        const returnType = extractReturnType(innerFn);
                                        const generics = extractGenerics(innerFn);
                                        const docstring = extractJSDocstring(lines, startLine);
                                        const paramsStructured = parseStructuredParams(paramsNode, 'javascript');
                                        const typeAnno = buildTypeAnnotations(paramsStructured, returnType, lines, startLine, true);
                                        const modifiers = node.parent && node.parent.type === 'export_statement'
                                            ? extractModifiers(node.parent)
                                            : extractModifiers(node);

                                        functions.push({
                                            name: nameNode.text,
                                            params: extractParams(paramsNode),
                                            paramsStructured,
                                            startLine,
                                            nameLine: nameNode.startPosition.row + 1,
                                            endLine,
                                            sourceSpan: nodeToLocation(innerFn, lines).sourceSpan,
                                            indent,
                                            isArrow: innerFn.type === 'arrow_function',
                                            isGenerator: false,
                                            modifiers,
                                            ...lexicalOwnerRange(node),
                                            ...typeAnno,
                                            ...(generics && { generics }),
                                            ...(docstring && { docstring })
                                        });
                                    }
                                }
                            }
                        }
                    }

                    // Module-scope dispatch tables (including Object.freeze /
                    // Object.seal wrappers). These handlers are invoked through
                    // computed property access, so a plain name-based call graph
                    // cannot discover their incoming edge. Index them explicitly
                    // and let reachability treat them as conservative roots.
                    if (!isArrow && !isFnExpr && isModuleScope(node)) {
                        const registryObject = unwrapObjectRegistry(valueNode);
                        if (registryObject) {
                            // The container's declared type (`const h: Handler =
                            // {...}`) makes each member a structural contract
                            // member of that type (fix #360: plan rename
                            // closure over interface slots).
                            const containerTypeNode = declarator.childForFieldName('type');
                            const containerType = containerTypeNode
                                ? containerTypeNode.text.replace(/^:\s*/, '').trim() : null;
                            const added = appendObjectFunctionMembers(registryObject, functions, lines, {
                                registryContainer: nameNode.text,
                                ...(containerType && { registryContainerType: containerType }),
                            });
                            if (added > 0) processedRanges.add(rangeKey);
                        }
                    }
                }
            }
        }
        return true;
    }

    // Assignment expressions: obj.method = function() {} or prototype assignments
    if (node.type === 'assignment_expression') {
        if (processedRanges.has(rangeKey)) return false;

        const leftNode = node.childForFieldName('left');
        const assignedObject = leftNode?.type === 'member_expression'
            ? leftNode.childForFieldName('object') : null;
        const prototypeBase = assignedObject?.type === 'member_expression' &&
            assignedObject.childForFieldName('property')?.text === 'prototype'
            ? assignedObject.childForFieldName('object') : null;
        const prototypeOwner = prototypeBase?.type === 'identifier'
            ? prototypeBase.text : null;
        const isPrototypeAssignment = !!prototypeOwner;

        // For non-prototype assignments, check if nested
        if (!isPrototypeAssignment) {
            let parent = node.parent;
            let isTopLevel = true;
            while (parent) {
                const ptype = parent.type;
                if (ptype === 'function_declaration' || ptype === 'arrow_function' ||
                    ptype === 'function_expression' || ptype === 'method_definition' ||
                    ptype === 'generator_function_declaration' || ptype === 'generator_function' ||
                    ptype === 'class_body') {
                    isTopLevel = false;
                    break;
                }
                if (ptype === 'program' || ptype === 'module') {
                    break;
                }
                parent = parent.parent;
            }
            // A nested property assignment still defines that object's
            // callable member (`reply.send = () => {}`).  Only a nested bare
            // assignment lacks a new symbol binding and stays excluded.
            if (!isTopLevel && leftNode?.type !== 'member_expression') return true;
        }

        const rightNode = node.childForFieldName('right');

        if (leftNode && rightNode) {
            const isArrow = rightNode.type === 'arrow_function';
            const isFnExpr = rightNode.type === 'function_expression' ||
                             rightNode.type === 'generator_function';

            if (isArrow || isFnExpr) {
                const isCommonJsDefault = leftNode.text === 'module.exports';
                const expressionName = isFnExpr
                    ? rightNode.childForFieldName('name')?.text : null;
                // `module.exports = function transformer(){}` exports the
                // function expression, not a symbol called "exports". Keep
                // its authored name when present; anonymous defaults use the
                // same `default` identity exposed by the API surface.
                const name = isCommonJsDefault
                    ? (expressionName || 'default')
                    : getAssignmentName(leftNode);
                if (name) {
                    processedRanges.add(rangeKey);
                    const paramsNode = rightNode.childForFieldName('parameters');
                    const { startLine, endLine, indent } = nodeToLocation(node, lines);
                    const returnType = extractReturnType(rightNode) ||
                        (prototypeOwner && returnsReceiverSelf(rightNode) ? 'this' : null);
                    const generics = extractGenerics(rightNode);
                    const docstring = extractJSDocstring(lines, startLine);
                    const isGen = isGenerator(rightNode);
                    const paramsStructured = parseStructuredParams(paramsNode, 'javascript');
                    const typeAnno = buildTypeAnnotations(paramsStructured, returnType, lines, startLine, true);

                    const isAsync = hasAsyncToken(rightNode);
                    functions.push({
                        name,
                        params: extractParams(paramsNode),
                        paramsStructured,
                        startLine,
                        endLine,
                        sourceSpan: nodeToLocation(rightNode, lines).sourceSpan,
                        indent,
                        isArrow,
                        isGenerator: isGen,
                        ...(isAsync && { isAsync }),
                        modifiers: [...(isCommonJsDefault ? ['export'] : []), ...(isAsync ? ['async'] : [])],
                        // A property-assignment def (Reply.prototype.serialize
                        // = function, exports.h = () => ...) creates NO
                        // lexical name — a bare call in the file can never
                        // bind it (fix #269, fastify-measured: the prototype
                        // def stole the module-scope binding from the free
                        // `function serialize(...)` below it). Prototype
                        // assignments carry their class so typed-receiver
                        // method resolution reaches them.
                        ...(leftNode.type === 'member_expression' && { memberAssigned: true }),
                        // One-hop member assignments record the object they
                        // patch (fix #286a: `console.log = () => {}` — the
                        // builtin-global exclusion must see cross-file that
                        // the project rebinds this global's member).
                        ...(leftNode.type === 'member_expression' &&
                            leftNode.childForFieldName('object')?.type === 'identifier' &&
                            { assignedReceiver: leftNode.childForFieldName('object').text }),
                        // Bare-name reachability of the member (fix #384): a
                        // bare call resolves lexically, then globally, so it
                        // reaches the member only when the object is the
                        // global object, or inside a self-named function
                        // expression's own body (ECMA-262 binds that name
                        // there).
                        ...(leftNode.type === 'member_expression' && (() => {
                            const kind = classifyAssignedObject(leftNode.childForFieldName('object'));
                            return kind ? { assignedObject: kind } : {};
                        })()),
                        ...(leftNode.type === 'member_expression' && expressionName === name &&
                            { selfNamed: true }),
                        ...(prototypeOwner && { className: prototypeOwner, isMethod: true }),
                        ...typeAnno,
                        ...(generics && { generics }),
                        ...(docstring && { docstring })
                    });
                }
            } else if (rightNode.type === 'object') {
                // CJS export object maps (fix #252): the functions in
                // `module.exports = { doThing(x) {...}, h: function() {...} }`
                // are the module's public API — prototype and exports.h
                // assignments were indexed while this shape was invisible
                // to fn/find/toc.
                const lhsText = leftNode.text;
                if (lhsText === 'module.exports' || lhsText === 'exports' ||
                    lhsText.startsWith('module.exports.') || lhsText.startsWith('exports.')) {
                    processedRanges.add(rangeKey);
                    appendObjectFunctionMembers(rightNode, functions, lines, {
                        registryContainer: lhsText,
                    });
                }
            }
        }
        return true;
    }

    // Export statements with anonymous functions
    if (node.type === 'export_statement') {
        const declaration = node.childForFieldName('declaration');
        if (!declaration) {
            for (let i = 0; i < node.namedChildCount; i++) {
                const child = node.namedChild(i);
                if (child.type === 'arrow_function' || child.type === 'function_expression' ||
                    child.type === 'generator_function') {
                    if (processedRanges.has(rangeKey)) return true;
                    processedRanges.add(rangeKey);

                    const paramsNode = child.childForFieldName('parameters');
                    const { startLine, endLine, indent } = nodeToLocation(node, lines);
                    const returnType = extractReturnType(child);
                    const generics = extractGenerics(child);
                    const docstring = extractJSDocstring(lines, startLine);
                    const isGen = isGenerator(child);
                    const paramsStructured = parseStructuredParams(paramsNode, 'javascript');
                    const typeAnno = buildTypeAnnotations(paramsStructured, returnType, lines, startLine, true);

                    const isAsync = hasAsyncToken(child);
                    functions.push({
                        name: 'default',
                        params: extractParams(paramsNode),
                        paramsStructured,
                        startLine,
                        endLine,
                        sourceSpan: nodeToLocation(child, lines).sourceSpan,
                        indent,
                        isArrow: child.type === 'arrow_function',
                        isGenerator: isGen,
                        ...(isAsync && { isAsync }),
                        modifiers: isAsync ? ['export', 'async', 'default'] : ['export', 'default'],
                        ...typeAnno,
                        ...(generics && { generics }),
                        ...(docstring && { docstring })
                    });
                    return true;
                }
            }
        }
        return true;
    }

    return false;
}

/**
 * Find all functions in JS/TS code using tree-sitter
 * @param {string} code - Source code
 * @param {object} parser - Tree-sitter parser instance
 * @returns {Array}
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
 * Process a node for class/interface/type/enum extraction (single-pass helper)
 * Returns true if node was matched, false otherwise
 */
/**
 * The location of a class declaration from its first decorator (fix #423):
 * `@Component({..}) export class C` places the decorators on the export
 * statement, before `export`; the declaration starts there, as an
 * undecorated-export or non-exported decorated class starts at its first
 * token.
 */
function _decoratedDeclarationLocation(node, lines) {
    const located = nodeToLocation(node, lines);
    const wrapper = node.parent?.type === 'export_statement' ? node.parent : null;
    let first = null;
    for (let i = 0; wrapper && i < wrapper.namedChildCount; i++) {
        const child = wrapper.namedChild(i);
        if (child.type !== 'decorator') continue;
        if (child.startIndex < node.startIndex) first = first || child;
    }
    if (!first) return located;
    const startLine = first.startPosition.row + 1;
    const indent = ((lines[first.startPosition.row] || '').match(/^(\s*)/) || ['', ''])[1].length;
    return {
        startLine, endLine: located.endLine, indent,
        sourceSpan: { ...located.sourceSpan, start: first.startIndex, startLine,
            startColumn: first.startPosition.column },
    };
}

function _processClass(node, classes, processedRanges, lines) {
    // Class declarations (including abstract classes)
    if (node.type === 'class_declaration' || node.type === 'class' || node.type === 'abstract_class_declaration') {
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
            const { startLine, endLine, sourceSpan } = _decoratedDeclarationLocation(node, lines);
            const members = extractClassMembers(node, lines);
            const docstring = extractJSDocstring(lines, startLine);
            const generics = extractGenerics(node);
            const extendsInfo = extractExtends(node);
            const implementsInfo = extractImplements(node);
            const decorators = extractDecorators(node);
            const decoratorsWithArgs = extractDecoratorsWithArgs(node);

            const isAbstract = node.type === 'abstract_class_declaration';
            const nameLine = nameNode.startPosition.row + 1;
            classes.push({
                name: nameNode.text,
                startLine,
                endLine,
                sourceSpan,
                // A decorated class names itself below its first decorator.
                ...(nameLine !== startLine && { nameLine }),
                type: 'class',
                members,
                ...(isAbstract && { modifiers: ['abstract'] }),
                ...(docstring && { docstring }),
                ...(generics && { generics }),
                ...(extendsInfo && { extends: extendsInfo }),
                ...(implementsInfo.length > 0 && { implements: implementsInfo }),
                ...(decorators.length > 0 && { decorators }),
                ...(decoratorsWithArgs.some(d => d.firstStringArg) && { decoratorsWithArgs }),
                // A class declared in a function body is visible only there
                // (fix #378).
                ...(node.type !== 'class' && lexicalOwnerRange(node)),
            });
        }
        return true;
    }

    // TypeScript interface declarations
    if (node.type === 'interface_declaration') {
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
            const { startLine, endLine, sourceSpan } = nodeToLocation(node, lines);
            const docstring = extractJSDocstring(lines, startLine);
            const generics = extractGenerics(node);
            const extendsInfo = extractInterfaceExtends(node);
            const members = extractInterfaceMembers(node, lines);

            classes.push({
                name: nameNode.text,
                startLine,
                endLine,
                sourceSpan,
                type: 'interface',
                members,
                ...(docstring && { docstring }),
                ...(generics && { generics }),
                ...(extendsInfo.length > 0 && { extends: extendsInfo.join(', ') })
            });
        }
        return true;
    }

    // TypeScript type alias declarations
    if (node.type === 'type_alias_declaration') {
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
            const { startLine, endLine, sourceSpan } = nodeToLocation(node, lines);
            const docstring = extractJSDocstring(lines, startLine);
            const valueNode = node.childForFieldName('value');
            // `type ZodTypeAny = ZodType<any, any, any>;` — the alias IS the
            // aliased type. Record the base name so receivers annotated with
            // the alias validate against the base type's methods (fix #208,
            // TS parity with Rust/Go).
            const aliasOf = aliasBaseTypeName(valueNode);
            // Object type aliases are structural record declarations, not
            // opaque labels. Index their declared fields just like interface
            // fields so a compiler-typed hop such as
            // `node: Node; node._source.unsubscribe()` can resolve Node's
            // `_source: Signal` contract without name guessing.
            const members = valueNode?.type === 'object_type'
                ? extractTypeMembers(valueNode, lines) : [];

            classes.push({
                name: nameNode.text,
                startLine,
                endLine,
                sourceSpan,
                type: 'type',
                members,
                ...(aliasOf && { aliasOf }),
                ...(docstring && { docstring })
            });
        }
        return true;
    }

    // TypeScript enum declarations
    if (node.type === 'enum_declaration') {
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
            const { startLine, endLine, sourceSpan } = nodeToLocation(node, lines);
            const docstring = extractJSDocstring(lines, startLine);
            const members = extractEnumMembers(node, lines);

            classes.push({
                name: nameNode.text,
                startLine,
                endLine,
                sourceSpan,
                type: 'enum',
                members,
                ...(docstring && { docstring })
            });
        }
        return true;
    }

    // TypeScript namespace/module declarations
    if (node.type === 'internal_module' || node.type === 'module') {
        const nameNode = node.childForFieldName('name');
        // A STRING-named module declaration (`declare module '../vanilla'`)
        // is a module AUGMENTATION/shape declaration, not a nameable symbol
        // (fix #267, zustand-measured): it declares no identifier project
        // code can reference, so indexing it as a namespace made deadcode
        // claim every augmentation block dead (5 FALSE-DEADs on zustand's
        // StoreMutators augmentations). The compiler merges it into the
        // TARGET module — never claimable, never importable by this "name".
        if (nameNode && nameNode.type !== 'string') {
            const { startLine, endLine, sourceSpan } = nodeToLocation(node, lines);
            const docstring = extractJSDocstring(lines, startLine);

            classes.push({
                name: nameNode.text,
                startLine,
                endLine,
                sourceSpan,
                type: 'namespace',
                members: [],
                ...(docstring && { docstring })
            });
        }
        // Matched but continue traversal to find inner functions/classes
        return true;
    }

    return false;
}

/**
 * Find all classes, interfaces, types, and enums
 * @param {string} code - Source code
 * @param {object} parser - Tree-sitter parser instance
 * @returns {Array}
 */
function findClasses(code, parser) {
    const tree = parseTree(parser, code);
    const lines = code.split('\n');
    const classes = [];
    const processedRanges = new Set();
    traverseTreeCached(tree.rootNode, (node) => {
        const matched = _processClass(node, classes, processedRanges, lines);
        // Skip subtrees for class/interface/type/enum (but not namespace)
        if (matched && node.type !== 'internal_module' && node.type !== 'module') {
            return false;
        }
        return true;
    });
    classes.sort((a, b) => a.startLine - b.startLine);
    return classes;
}

/**
 * Extract extends clause from class
 */
function extractExtends(classNode) {
    for (let i = 0; i < classNode.namedChildCount; i++) {
        const child = classNode.namedChild(i);
        if (child.type === 'class_heritage') {
            // Extract extends clause, preserving dotted names and generic type params
            // e.g. "extends React.Component<Props, State>" → "React.Component<Props, State>"
            const text = child.text;
            const extendsIdx = text.indexOf('extends ');
            if (extendsIdx !== -1) {
                let extendsType = text.slice(extendsIdx + 8).trim();
                // Stop at "implements" if present
                const implIdx = extendsType.indexOf(' implements ');
                if (implIdx !== -1) extendsType = extendsType.slice(0, implIdx).trim();
                // Stop at opening brace
                const braceIdx = extendsType.indexOf('{');
                if (braceIdx !== -1) extendsType = extendsType.slice(0, braceIdx).trim();
                if (extendsType) return extendsType;
            }
        }
    }
    return null;
}

/**
 * Split comma-separated type names, respecting angle bracket nesting.
 * "Bar<A, B>, Baz" → ["Bar<A, B>", "Baz"]
 */
function splitTypeList(text) {
    const result = [];
    let depth = 0;
    let current = '';
    for (const ch of text) {
        if (ch === '<') depth++;
        else if (ch === '>') depth--;
        if (ch === ',' && depth === 0) {
            result.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    if (current.trim()) result.push(current.trim());
    return result;
}

/**
 * Extract implements clause from class
 */
function extractImplements(classNode) {
    const implements_ = [];
    for (let i = 0; i < classNode.namedChildCount; i++) {
        const child = classNode.namedChild(i);
        if (child.type === 'class_heritage') {
            const implMatch = child.text.match(/implements\s+([^{]+)/);
            if (implMatch) {
                const names = splitTypeList(implMatch[1]);
                implements_.push(...names);
            }
        }
    }
    return implements_;
}

/**
 * Extract extends from interface
 */
function extractInterfaceExtends(interfaceNode) {
    const extends_ = [];
    for (let i = 0; i < interfaceNode.namedChildCount; i++) {
        const child = interfaceNode.namedChild(i);
        if (child.type === 'extends_type_clause') {
            // Parse comma-separated type names respecting generics
            const text = child.text.replace(/^extends\s+/, '');
            const names = splitTypeList(text);
            extends_.push(...names);
        }
    }
    return extends_;
}

/**
 * Extract interface members (method signatures, property signatures)
 */
function extractInterfaceMembers(interfaceNode, code) {
    const bodyNode = interfaceNode.childForFieldName('body');
    if (!bodyNode) return [];
    return extractTypeMembers(bodyNode, code);
}

/**
 * A signature in an interface or object type is a member every value of
 * that type must have, unless it is written optional (`name?`). The `?` is
 * a token of the signature node, never part of the name or the type.
 */
function isOptionalSignature(node) {
    for (let i = 0; i < node.childCount; i++) {
        if (node.child(i).type === '?') return true;
    }
    return false;
}

function extractTypeMembers(bodyNode, code) {
    const members = [];
    for (let i = 0; i < bodyNode.namedChildCount; i++) {
        const child = bodyNode.namedChild(i);

        if (child.type === 'method_signature') {
            const nameNode = child.childForFieldName('name');
            const paramsNode = child.childForFieldName('parameters');
            if (nameNode) {
                const { startLine, endLine, sourceSpan } = nodeToLocation(child, code);
                const returnType = extractReturnType(child);
                const paramsStructured = parseStructuredParams(paramsNode, 'javascript');
                const typeAnno = buildTypeAnnotations(paramsStructured, returnType, code, startLine, true);
                members.push({
                    name: nameNode.text,
                    params: extractParams(paramsNode),
                    paramsStructured,
                    startLine,
                    endLine,
                    sourceSpan,
                    memberType: 'method',
                    isMethod: true,
                    ...(!isOptionalSignature(child) && { requiredMember: true }),
                    ...typeAnno
                });
            }
        } else if (child.type === 'property_signature') {
            const nameNode = child.childForFieldName('name');
            if (nameNode) {
                const { startLine, endLine, sourceSpan } = nodeToLocation(child, code);
                // Declared property type (fix #219): raw annotation text —
                // findCallers hops field receivers to it (this._map.has()),
                // and function-typed properties ((arg) => T) count as
                // callable owners in the dispatch tiering.
                const typeNode = child.childForFieldName('type');
                const fieldType = typeNode ? typeNode.text.replace(/^:\s*/, '').trim() : undefined;
                members.push({
                    name: nameNode.text,
                    startLine,
                    endLine,
                    sourceSpan,
                    memberType: 'field',
                    ...(!isOptionalSignature(child) && { requiredMember: true }),
                    ...(fieldType && { fieldType })
                });
            }
        }
    }
    return members;
}

/**
 * Extract enum members (name and optional value)
 */
function extractEnumMembers(enumNode, code) {
    const members = [];
    const bodyNode = enumNode.childForFieldName('body');
    if (!bodyNode) return members;

    for (let i = 0; i < bodyNode.namedChildCount; i++) {
        const child = bodyNode.namedChild(i);
        if (child.type === 'enum_assignment') {
            const nameNode = child.childForFieldName('name');
            if (nameNode) {
                const { startLine, endLine, sourceSpan } = nodeToLocation(child, code);
                members.push({ name: nameNode.text, startLine, endLine, sourceSpan, memberType: 'field' });
            }
        } else if (child.type === 'property_identifier') {
            const { startLine, endLine, sourceSpan } = nodeToLocation(child, code);
            members.push({ name: child.text, startLine, endLine, sourceSpan, memberType: 'field' });
        }
    }
    return members;
}

/**
 * Extract class members
 */
function extractClassMembers(classNode, codeOrLines) {
    const code = codeOrLines; // Accept either string or lines array (nodeToLocation handles both)
    const members = [];
    const bodyNode = classNode.childForFieldName('body');
    if (!bodyNode) return members;

    for (let i = 0; i < bodyNode.namedChildCount; i++) {
        const child = bodyNode.namedChild(i);

        // Method definitions
        if (child.type === 'method_definition' || child.type === 'method_signature') {
            const nameNode = child.childForFieldName('name');
            const paramsNode = child.childForFieldName('parameters');
            if (nameNode) {
                const { startLine, endLine, sourceSpan } = nodeToLocation(child, code);
                let name = classMethodName(nameNode) === 'constructor' ? 'constructor' : nameNode.text;
                const text = child.text;
                const isStatic = child.children.some(part => part.type === 'static');

                // Collect decorators from preceding siblings in the class body
                const decorators = [];
                for (let j = i - 1; j >= 0; j--) {
                    const prev = bodyNode.namedChild(j);
                    if (prev.type === 'decorator') {
                        let dText = prev.text.replace(/^@/, '');
                        const parenIdx = dText.indexOf('(');
                        if (parenIdx > 0) dText = dText.substring(0, parenIdx);
                        decorators.unshift(dText);
                    } else {
                        break;
                    }
                }

                // Determine member type
                let memberType = 'method';
                const hasOverride = /^\s*(?:public\s+|private\s+|protected\s+)?(?:static\s+)?override\s/.test(text);
                const isGen = /^\s*(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:async\s+)?\*/.test(text);

                if (name === 'static') {
                    const staticMatch = text.match(/^\s*static\s+(?:override\s+|readonly\s+|async\s+)?\*?\s*(?:get\s+|set\s+)?(\w+)/);
                    if (staticMatch) name = staticMatch[1];
                }

                if (name === 'constructor' && !isStatic && nameNode.type !== 'computed_property_name') {
                    memberType = 'constructor';
                } else if (text.match(/^\s*(?:public\s+|private\s+|protected\s+)?(?:override\s+)?static\s+(?:override\s+)?get\s/)) {
                    memberType = hasOverride ? 'static override get' : 'static get';
                } else if (text.match(/^\s*(?:public\s+|private\s+|protected\s+)?(?:override\s+)?static\s+(?:override\s+)?set\s/)) {
                    memberType = hasOverride ? 'static override set' : 'static set';
                } else if (text.match(/^\s*(?:public\s+|private\s+|protected\s+)?(?:override\s+)?static\s/)) {
                    memberType = hasOverride ? 'static override' : 'static';
                } else if (text.match(/^\s*(?:public\s+|private\s+|protected\s+)?(?:override\s+)?get\s/)) {
                    memberType = hasOverride ? 'override get' : 'get';
                } else if (text.match(/^\s*(?:public\s+|private\s+|protected\s+)?(?:override\s+)?set\s/)) {
                    memberType = hasOverride ? 'override set' : 'set';
                } else if (name.startsWith('#')) {
                    memberType = 'private';
                } else if (hasOverride) {
                    memberType = 'override';
                }

                const isAsync = hasAsyncToken(child);
                const returnType = extractReturnType(child) ||
                    (returnsReceiverSelf(child) ? 'this' : null);
                const returnedReceiverPath = !returnType
                    ? returnedReceiverFieldPath(child) : null;
                const docstring = extractJSDocstring(code, startLine);
                const paramsStructured = parseStructuredParams(paramsNode, 'javascript');
                const typeAnno = buildTypeAnnotations(paramsStructured, returnType, code, startLine, true);

                const decoratorsWithArgs = extractDecoratorsWithArgs(child);
                // TS accessibility keywords (fix #247): `private`/`protected`
                // members are not public API — without this, deadcode's
                // exported-member check treated them as implicitly public and
                // hid them from the default audit. `public` is the default
                // and stays unrecorded (recording it would read as an export
                // marker in symbolIsExported).
                const accessMatch = text.match(/^\s*(private|protected)\s/);
                members.push({
                    name,
                    params: extractParams(paramsNode),
                    paramsStructured,
                    startLine,
                    endLine,
                    sourceSpan,
                    memberType,
                    ...(nameNode.startPosition.row + 1 !== startLine && { nameLine: nameNode.startPosition.row + 1 }),
                    ...(accessMatch && { modifiers: [accessMatch[1]] }),
                    isAsync,
                    isGenerator: isGen,
                    isMethod: true,  // Mark as method for context() lookups
                    // TS method OVERLOAD signatures (body-less method_signature
                    // in a class body) mirror the standalone-function marker
                    // (fix #230) — pickBestDefinition prefers the implementation.
                    ...(child.type === 'method_signature' && { isSignature: true }),
                    ...typeAnno,
                    ...(returnedReceiverPath && { returnedReceiverPath }),
                    ...(docstring && { docstring }),
                    ...(decorators.length > 0 && { decorators }),
                    ...(decoratorsWithArgs.length > 0 && { decoratorsWithArgs })
                });

                // TypeScript constructor parameter-properties are declared
                // fields, not ordinary parameters. Index them from the AST so
                // `constructor(private repo: Repository)` gives
                // `this.repo.save()` compiler-visible receiver evidence.
                // Accessibility and `readonly` are syntax tokens on the
                // parameter node; no text-pattern fallback is needed.
                if (name === 'constructor' && paramsNode) {
                    for (let pi = 0; pi < paramsNode.namedChildCount; pi++) {
                        const param = paramsNode.namedChild(pi);
                        if (!['required_parameter', 'optional_parameter'].includes(param.type)) continue;
                        const access = Array.from({ length: param.namedChildCount }, (_, ci) => param.namedChild(ci))
                            .find(n => n.type === 'accessibility_modifier');
                        const readonly = Array.from({ length: param.childCount }, (_, ci) => param.child(ci))
                            .some(n => n.type === 'readonly');
                        if (!access && !readonly) continue;
                        const pattern = param.childForFieldName('pattern');
                        if (!pattern || pattern.type !== 'identifier') continue;
                        const typeNode = param.childForFieldName('type');
                        const fieldType = typeNode
                            ? typeNode.text.replace(/^:\s*/, '').trim() : undefined;
                        const loc = nodeToLocation(param, code);
                        members.push({
                            name: pattern.text,
                            startLine: loc.startLine,
                            endLine: loc.endLine,
                            memberType: 'field',
                            ...(fieldType && { fieldType }),
                            ...(access && ['private', 'protected'].includes(access.text) && {
                                modifiers: [access.text],
                            }),
                        });
                    }
                }
            }
        }

        // Abstract method signatures (TypeScript)
        if (child.type === 'abstract_method_signature') {
            const nameNode = child.childForFieldName('name');
            const paramsNode = child.childForFieldName('parameters');
            if (nameNode) {
                const { startLine, endLine, sourceSpan } = nodeToLocation(child, code);
                const returnType = extractReturnType(child);
                const docstring = extractJSDocstring(code, startLine);
                const paramsStructured = parseStructuredParams(paramsNode, 'javascript');
                const typeAnno = buildTypeAnnotations(paramsStructured, returnType, code, startLine, true);
                // Collect decorators from preceding siblings
                const decorators = [];
                for (let j = i - 1; j >= 0; j--) {
                    const prev = bodyNode.namedChild(j);
                    if (prev.type === 'decorator') {
                        let dText = prev.text.replace(/^@/, '');
                        const parenIdx = dText.indexOf('(');
                        if (parenIdx > 0) dText = dText.substring(0, parenIdx);
                        decorators.unshift(dText);
                    } else break;
                }
                members.push({
                    name: nameNode.text,
                    params: extractParams(paramsNode),
                    paramsStructured,
                    startLine,
                    endLine,
                    sourceSpan,
                    memberType: 'abstract',
                    isMethod: true,
                    // A concrete subclass must supply it (an optional
                    // abstract member is not a thing the language has).
                    requiredMember: true,
                    ...typeAnno,
                    ...(docstring && { docstring }),
                    ...(decorators.length > 0 && { decorators })
                });
            }
        }

        // Field definitions
        if (child.type === 'field_definition' || child.type === 'public_field_definition') {
            const nameNode = child.childForFieldName('name') || child.childForFieldName('property');
            if (nameNode) {
                const { startLine, endLine, sourceSpan } = nodeToLocation(child, code);
                const name = nameNode.text;
                // fix #390: a TS decorator is part of the field node; the
                // name's line is where definition edits go.
                const fieldNameLine = nameNode.startPosition.row + 1 !== startLine
                    ? { nameLine: nameNode.startPosition.row + 1 } : {};
                const valueNode = child.childForFieldName('value');
                // Look through value wrappers for an arrow while retaining
                // the original initializer for direct static aliases below.
                const initializer = unwrapInitializer(valueNode);
                const isStatic = Array.from({ length: child.childCount }, (_, ci) => child.child(ci))
                    .some(part => part.type === 'static');

                // Collect decorators — children of the field node (TS) or preceding siblings (JS)
                const fieldDecorators = [];
                // Check children first (TypeScript: decorator is child of public_field_definition)
                for (let ci = 0; ci < child.namedChildCount; ci++) {
                    const fc = child.namedChild(ci);
                    if (fc.type === 'decorator') {
                        let dText = fc.text.replace(/^@/, '');
                        const parenIdx = dText.indexOf('(');
                        if (parenIdx > 0) dText = dText.substring(0, parenIdx);
                        fieldDecorators.push(dText);
                    }
                }
                // Also check preceding siblings (JS proposal decorators)
                if (fieldDecorators.length === 0) {
                    for (let j = i - 1; j >= 0; j--) {
                        const prev = bodyNode.namedChild(j);
                        if (prev.type === 'decorator') {
                            let dText = prev.text.replace(/^@/, '');
                            const parenIdx = dText.indexOf('(');
                            if (parenIdx > 0) dText = dText.substring(0, parenIdx);
                            fieldDecorators.unshift(dText);
                        } else break;
                    }
                }

                if (initializer?.type === 'arrow_function') {
                    const paramsNode = initializer.childForFieldName('parameters');
                    const returnType = extractReturnType(initializer);
                    const paramsStructured = parseStructuredParams(paramsNode, 'javascript');
                    const typeAnno = buildTypeAnnotations(paramsStructured, returnType, code, startLine, true);
                    members.push({
                        name,
                        params: extractParams(paramsNode),
                        paramsStructured,
                        startLine,
                        endLine,
                        sourceSpan,
                        ...fieldNameLine,
                        memberType: name.startsWith('#') ? 'private' : 'field',
                        ...(isStatic && { modifiers: ['static'] }),
                        isArrow: true,
                        isMethod: true,  // Arrow fields are callable like methods
                        ...typeAnno,
                        ...(fieldDecorators.length > 0 && { decorators: fieldDecorators })
                    });
                } else {
                    // Declared field type (fix #219): `_map: WeakMap<K,V> =
                    // new WeakMap()` — the annotation is the compiler-true
                    // contract for every receiver hop through this field.
                    const fieldTypeNode = child.childForFieldName('type');
                    const fieldType = fieldTypeNode
                        ? fieldTypeNode.text.replace(/^:\s*/, '').trim() : undefined;
                    // A direct identifier initializer on a static field keeps
                    // the lexical callable identity available to the IR:
                    // `static create = createSchema`. Resolution remains
                    // same-file and overload-disciplined in createFileIR;
                    // expressions, member accesses, and instance fields do
                    // not receive this proof marker.
                    const callableTarget = isStatic && valueNode?.type === 'identifier'
                        ? valueNode.text : undefined;
                    members.push({
                        name,
                        startLine,
                        endLine,
                        sourceSpan,
                        ...fieldNameLine,
                        memberType: name.startsWith('#') ? 'private field' : 'field',
                        ...(isStatic && { modifiers: ['static'] }),
                        ...(fieldType && { fieldType }),
                        ...(callableTarget && { callableTarget }),
                        ...(fieldDecorators.length > 0 && { decorators: fieldDecorators })
                        // Not a method - regular field
                    });
                }
            }
        }
    }

    members.push(...jsInstanceProperties(bodyNode, members.map(member => member.name)));
    return members;
}

const JS_OWN_THIS_SCOPES = new Set(['function_expression', 'function_declaration', 'function',
    'generator_function', 'generator_function_declaration', 'class', 'class_declaration',
    'abstract_class_declaration', 'method_definition']);

/**
 * Instance properties a class's methods create by assigning them on `this`
 * (fix #431, as Python instance attributes, fix #430): one per name, the
 * first assignment in source order, for names the class body does not
 * declare. A static method's `this` is the class; a nested function or
 * class has its own `this`; an arrow function shares it.
 */
function jsInstanceProperties(bodyNode, declared) {
    const out = [];
    const seen = new Set(declared);
    for (let i = 0; i < bodyNode.namedChildCount; i++) {
        const member = bodyNode.namedChild(i);
        if (member.type !== 'method_definition' || member.children.some(part => part.type === 'static')) continue;
        const body = member.childForFieldName('body');
        if (!body) continue;
        traverseTree(body, node => {
            if (JS_OWN_THIS_SCOPES.has(node.type)) return false;
            if (node.type !== 'assignment_expression' && node.type !== 'augmented_assignment_expression') return true;
            const left = node.childForFieldName('left');
            const property = left?.type === 'member_expression' && left.childForFieldName('object')?.type === 'this'
                ? left.childForFieldName('property') : null;
            // Reading an inherited member on the RHS still writes an own
            // instance property, as in `this.m = this.m.bind(this)`.
            if (property?.type === 'property_identifier' && !seen.has(property.text)) {
                seen.add(property.text);
                out.push({ name: property.text, startLine: property.startPosition.row + 1,
                    endLine: node.endPosition.row + 1, memberType: 'field', instanceAttribute: true });
            }
            return true;
        });
    }
    return out;
}

// Module-level state detection helpers
const _STATE_PATTERN = /^(CONFIG|[A-Z][a-zA-Z]*(?:State|Store|Context|Options|Settings)|[A-Z][A-Z_]+|Entities|Input)$/;
const _ACTION_PATTERN = /^(action\w*|[a-z]+Action|[a-z]+State)$/;
const _FACTORY_FUNCTIONS = ['register', 'createAction', 'defineAction', 'makeAction'];

function _isFactoryCall(node) {
    if (node.type !== 'call_expression') return false;
    const funcNode = node.childForFieldName('function');
    if (!funcNode) return false;
    const funcName = funcNode.type === 'identifier' ? funcNode.text : null;
    return funcName && _FACTORY_FUNCTIONS.includes(funcName);
}

/**
 * Process a node for state object extraction (single-pass helper)
 * Returns true if node was matched, false otherwise
 */
function moduleStateScope(declaration) {
    const namespaces = [];
    for (let scope = declaration.parent; scope; scope = scope.parent) {
        if (scope.type === 'program') return { namespace: namespaces.reverse().join('.') };
        if (scope.type === 'export_statement' || scope.type === 'ambient_declaration') continue;
        if (scope.type === 'internal_module' || scope.type === 'module') {
            const name = scope.childForFieldName('name');
            if (!name || name.type === 'string') return null;
            namespaces.push(name.text);
            continue;
        }
        if (scope.type === 'statement_block' &&
            ['internal_module', 'module'].includes(scope.parent?.type)) continue;
        if (FUNCTION_NODE_TYPES.has(scope.type) ||
            ['class_body', 'class_static_block'].includes(scope.type)) return null;
        if (declaration.type !== 'variable_declaration') return null;
    }
    return null;
}

function _processState(node, objects, lines) {
    if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
        const moduleScope = moduleStateScope(node);
        for (let i = 0; i < node.namedChildCount; i++) {
            const declarator = node.namedChild(i);
            if (declarator.type === 'variable_declarator') {
                const nameNode = declarator.childForFieldName('name');
                const valueNode = declarator.childForFieldName('value');

                const value = unwrapInitializer(valueNode);
                if (moduleScope && nameNode && !isImportInitializerNode(valueNode) &&
                    !['arrow_function', 'function', 'function_expression', 'generator_function',
                        'class', 'class_declaration'].includes(value?.type)) {
                    const names = [];
                    collectPatternNames(nameNode, names, true);
                    for (const binding of names) {
                        objects.push({ name: binding.text,
                            startLine: binding.startPosition.row + 1,
                            endLine: declarator.endPosition.row + 1,
                            sourceSpan: nodeToLocation(declarator, lines).sourceSpan,
                            ...(moduleScope.namespace && { namespace: moduleScope.namespace }),
                        });
                    }
                    continue;
                }

                if (nameNode && valueNode) {
                    const name = nameNode.text;
                    const isObject = valueNode.type === 'object';
                    const isArray = valueNode.type === 'array';

                    if ((isObject || isArray) && _STATE_PATTERN.test(name)) {
                        const { startLine, endLine, sourceSpan } = nodeToLocation(node, lines);
                        objects.push({ name, startLine, endLine, sourceSpan });
                    } else if (_isFactoryCall(valueNode) && (_ACTION_PATTERN.test(name) || _STATE_PATTERN.test(name))) {
                        const { startLine, endLine, sourceSpan } = nodeToLocation(node, lines);
                        objects.push({ name, startLine, endLine, sourceSpan });
                    }
                }
            }
        }
        return true;
    }
    return false;
}

/**
 * Record immutable module-scope aliases of a statically named class member.
 *
 * `const make = Widget.create` preserves the member's compiler-visible
 * callable signature.  The normalized IR can therefore expose both the local
 * callable value and any `export { make as widget }` surface without guessing
 * from a later call spelling.  Mutable/local/object aliases deliberately stay
 * out: they need data-flow evidence, not a declaration-shape shortcut.
 */
function _processCallableAlias(node, aliases) {
    if (node.type !== 'lexical_declaration' || !isModuleScope(node)) return false;
    const declarationKind = node.child(0)?.text;
    if (declarationKind !== 'const') return false;

    let matched = false;
    for (let i = 0; i < node.namedChildCount; i++) {
        const declarator = node.namedChild(i);
        if (declarator.type !== 'variable_declarator') continue;
        const nameNode = declarator.childForFieldName('name');
        let valueNode = declarator.childForFieldName('value');
        if (nameNode?.type !== 'identifier' || !valueNode) continue;
        while (valueNode && ['parenthesized_expression', 'as_expression',
            'satisfies_expression', 'type_assertion'].includes(valueNode.type)) {
            valueNode = valueNode.namedChild(0);
        }
        if (valueNode?.type !== 'member_expression') continue;
        const owner = valueNode.childForFieldName('object');
        const member = valueNode.childForFieldName('property');
        if (owner?.type !== 'identifier' ||
            !['identifier', 'property_identifier'].includes(member?.type)) continue;
        aliases.push({
            name: nameNode.text,
            owner: owner.text,
            member: member.text,
            startLine: declarator.startPosition.row + 1,
            endLine: declarator.endPosition.row + 1,
        });
        matched = true;
    }
    return matched;
}

/**
 * Find state objects (CONFIG, constants, etc.)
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

// A const still denotes the loaded object. Copies and individual members
// do not preserve identity. Every alias must precede its own use.
function requiredObjectLoad(value) {
    while (value?.type === 'identifier') value = unwrapValueExpression(jsConstValue(value), true);
    return value?.type === 'call_expression' ? value : null;
}

// A final, unconditional module.exports = require(...) forwards the object
// itself. Object spread and named member exports copy values instead.
function jsRequiredForward(root, assignedNames, escaped) {
    if (root.hasError || assignedNames.some(name => decodeJsSpelling(name, false) === 'module')) return null;
    // All candidates are top-level assignments in the same scope.
    let shadowed;
    const moduleExports = node => {
        if (jsMemberName(node) !== 'exports') return false;
        const base = unwrapValueExpression(node.childForFieldName('object'), true);
        if (base?.type !== 'identifier' || base.text !== 'module') return false;
        if (shadowed === undefined) {
            const names = statementListBindings(root);
            shadowed = names.has('module') || (escaped &&
                [...names.keys()].some(name => decodeJsSpelling(name, false) === 'module'));
        }
        return !shadowed;
    };
    for (let stmt = root.lastNamedChild; stmt; stmt = stmt.previousNamedSibling) {
        if (['comment', 'empty_statement', 'function_declaration'].includes(stmt.type)) continue;
        if (stmt.type !== 'expression_statement') return null;
        let value = unwrapValueExpression(stmt.namedChild(0), true);
        if (value?.type !== 'assignment_expression') return null;
        const target = unwrapValueExpression(value.childForFieldName('left'), true);
        // Attaching another member does not replace the export object.
        if (target?.type === 'member_expression' &&
            ['number', 'string', 'true', 'false', 'null', 'function_expression', 'arrow_function']
                .includes(value.childForFieldName('right')?.type) &&
            moduleExports(unwrapValueExpression(target.childForFieldName('object'), true))) continue;
        let forwarded = false;
        while (value?.type === 'assignment_expression') {
            const left = unwrapValueExpression(value.childForFieldName('left'), true);
            if (moduleExports(left)) forwarded = true;
            else if (left?.type !== 'identifier' || left.text !== 'exports') return null;
            value = unwrapValueExpression(value.childForFieldName('right'), true);
        }
        if (!forwarded) return null;
        return jsLiteralRequireModule(requiredObjectLoad(value));
    }
    return null;
}

/**
 * Module-level `const` bindings of another name (fix #389): `const Alias =
 * Box;`, `export const Alias = models.Box;`. A const is bound once; query
 * time decides whether the target is a class (then `new Alias()` makes a
 * Box).
 */
function jsModuleValueAliases(root) {
    const aliases = [];
    const mutable = [];
    const declared = new Map();
    for (let statement of root.namedChildren) {
        if (statement.type === 'export_statement') {
            statement = statement.childForFieldName('declaration') ||
                statement.namedChildren.find(child => child.type === 'lexical_declaration');
        }
        if (statement?.type !== 'lexical_declaration' && statement?.type !== 'variable_declaration') continue;
        const isConst = statement.children.some(child => child.type === 'const');
        for (const declarator of statement.namedChildren) {
            if (declarator.type !== 'variable_declarator') continue;
            const nameNode = declarator.childForFieldName('name');
            if (nameNode?.type === 'identifier') declared.set(nameNode.text, (declared.get(nameNode.text) || 0) + 1);
            let value = declarator.childForFieldName('value');
            if (declarator.childForFieldName('type')) continue;
            while (value?.type === 'parenthesized_expression') value = value.namedChild(0);
            if (nameNode?.type !== 'identifier' || !value) continue;
            if ((value.type === 'identifier' || value.type === 'member_expression') &&
                /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(value.text) &&
                value.text !== nameNode.text) {
                const alias = { name: nameNode.text, target: value.text,
                    line: declarator.startPosition.row + 1 };
                if (isConst) aliases.push(alias);
                else mutable.push(alias);
            }
        }
    }
    // A `let`/`var` alias is the class only while nothing assigns the
    // name again (fix #392): any write to that identifier anywhere in the
    // module, or a second declaration, leaves it unbound.
    // A write inside a function or block that declares the name itself
    // (`class Local {}; Local = f`, a parameter, a `let`) writes that
    // declaration, never the module's binding of the same name: only names
    // the module declares need the scope walk.
    const moduleNames = new Set();
    for (let statement of root.namedChildren) {
        if (statement.type === 'export_statement') statement = statement.childForFieldName('declaration') || statement;
        if (statement.type === 'import_statement') {
            for (const name of statement.descendantsOfType('identifier')) moduleNames.add(name.text);
        } else if (statement.type === 'lexical_declaration' || statement.type === 'variable_declaration') {
            for (const declarator of statement.namedChildren) {
                const target = declarator.type === 'variable_declarator' ? declarator.childForFieldName('name') : null;
                if (!target) continue;
                if (target.type === 'identifier') moduleNames.add(target.text);
                else for (const name of target.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern'])) moduleNames.add(name.text);
            }
        } else {
            const name = statement.childForFieldName?.('name');
            if (name?.type === 'identifier' || name?.type === 'type_identifier') moduleNames.add(name.text);
        }
    }
    const written = new Set();
    const scopes = new Map();
    const write = (node) => {
        if (moduleNames.has(node.text) && !written.has(node.text)) {
            const verdict = referenceScope(node, 'javascript', scopes);
            if (verdict && typeof verdict === 'object' && verdict.local) return;
        }
        written.add(node.text);
    };
    const writeTargets = (node) => {
        if (!node) return;
        if (node.type === 'identifier') { write(node); return; }
        if (/pattern$/.test(node.type) || node.type === 'pair_pattern' ||
            node.type === 'shorthand_property_identifier_pattern') {
            if (node.type === 'shorthand_property_identifier_pattern') write(node);
            for (const child of node.namedChildren) writeTargets(child);
        }
    };
    for (const node of root.descendantsOfType(['assignment_expression',
        'augmented_assignment_expression', 'update_expression', 'for_in_statement'])) {
        if (node.type === 'update_expression') writeTargets(node.namedChild(0));
        else if (node.type === 'for_in_statement') {
            if (!node.childForFieldName('kind')) writeTargets(node.childForFieldName('left'));
        } else writeTargets(node.childForFieldName('left'));
    }
    for (const alias of mutable) {
        if (!written.has(alias.name) && declared.get(alias.name) === 1) aliases.push(alias);
    }
    aliases.sort((a, b) => a.line - b.line);
    return { aliases, assignedNames: [...written].sort() };
}

/**
 * Declarations inside `declare global { .. }` and `declare module 'name' {
 * .. }` merge with declarations outside the project (fix #423: `interface
 * Window`, a router's `Register`): the checker reads them through the merged
 * declaration, so no use names them in project code. Marks every symbol
 * (and member) whose span lies in such a block `ambientAugmentation`.
 */
function markAmbientAugmentations(root, groups) {
    const ranges = [];
    for (let i = 0; i < root.namedChildCount; i++) {
        let node = root.namedChild(i);
        if (node.type === 'export_statement') node = node.namedChild(0);
        if (node?.type !== 'ambient_declaration') continue;
        const inner = node.namedChild(0);
        const augments = inner?.type === 'statement_block' ||
            (inner?.type === 'module' && inner.childForFieldName('name')?.type === 'string');
        if (augments) ranges.push([node.startIndex, node.endIndex]);
    }
    if (ranges.length === 0) return;
    const inside = item => {
        const start = item?.sourceSpan?.start;
        return Number.isInteger(start) && ranges.some(([from, to]) => start >= from && start < to);
    };
    for (const group of groups) {
        for (const item of group) {
            if (!inside(item)) continue;
            item.ambientAugmentation = true;
            for (const member of item.members || []) member.ambientAugmentation = true;
        }
    }
}

/**
 * Parse a JavaScript/TypeScript file completely
 * @param {string} code - Source code
 * @param {object} parser - Tree-sitter parser instance
 * @returns {ParseResult}
 */
function parse(code, parser) {
    const tree = parseTree(parser, code);
    const lines = code.split('\n');
    const functions = [], classes = [], stateObjects = [], callableAliases = [];
    const processedFn = new Set(), processedCls = new Set();

    traverseTreeCached(tree.rootNode, (node) => {
        _processFunction(node, functions, processedFn, lines);
        _processClass(node, classes, processedCls, lines);
        _processState(node, stateObjects, lines);
        _processCallableAlias(node, callableAliases);
        return true; // always continue, never skip subtrees
    });

    // Some valid overload-heavy TypeScript files exceed the grammar's error
    // recovery budget. tree-sitter then returns a whole-file ERROR root and
    // flattens later declarations into unrelated type nodes without throwing.
    // Recover from AST tokens, not source patterns: top-level declaration
    // tokens define bounded fragments which are reparsed by the same grammar.
    // This keeps the AST-only contract while preventing a valid declaration
    // near the end of one difficult type file from disappearing silently.
    if (tree.rootNode.hasError) {
        const declarationTokens = [];
        const startsDeclaration = new Set([
            'export', 'declare', 'async', 'function', 'class', 'abstract',
            'interface', 'type', 'enum', 'namespace', 'module',
            'const', 'let', 'var'
        ]);
        const stack = [tree.rootNode];
        while (stack.length > 0) {
            const node = stack.pop();
            if (node.childCount === 0) {
                // In severe recovery, a keyword itself can be downgraded to
                // an identifier token. Its AST position/text still supplies
                // a safe declaration boundary; semantic extraction remains
                // entirely delegated to the reparsed fragment.
                const recoveredKeyword = node.type === 'identifier' &&
                    startsDeclaration.has(node.text);
                if (node.startPosition.column === 0 &&
                    (startsDeclaration.has(node.type) || recoveredKeyword)) {
                    declarationTokens.push(node);
                }
                continue;
            }
            const children = node.children;
            for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
        }
        declarationTokens.sort((a, b) => a.startIndex - b.startIndex);

        const recoveredFunctions = [], recoveredClasses = [], recoveredState = [];
        const recoveredCallableAliases = [];
        for (let i = 0; i < declarationTokens.length; i++) {
            const token = declarationTokens[i];
            const next = declarationTokens[i + 1];
            if (next && next.startIndex === token.startIndex) continue;
            const fragment = code.slice(token.startIndex, next?.startIndex ?? code.length);
            if (!fragment.trim()) continue;
            const fragmentTree = parseTree(parser, fragment);
            const fragmentLines = fragment.split('\n');
            const ff = [], fc = [], fs = [], fa = [];
            const pf = new Set(), pc = new Set();
            traverseTreeCached(fragmentTree.rootNode, (node) => {
                _processFunction(node, ff, pf, fragmentLines);
                _processClass(node, fc, pc, fragmentLines);
                _processState(node, fs, fragmentLines);
                _processCallableAlias(node, fa);
                return true;
            });
            const lineOffset = token.startPosition.row;
            const shiftLines = (value) => {
                if (!value || typeof value !== 'object') return;
                if (Array.isArray(value)) {
                    for (const item of value) shiftLines(item);
                    return;
                }
                for (const [key, child] of Object.entries(value)) {
                    if (Number.isInteger(child) && /Line$/.test(key)) value[key] = child + lineOffset;
                    else if (child && typeof child === 'object') shiftLines(child);
                }
            };
            for (const item of ff) { shiftLines(item); recoveredFunctions.push(item); }
            for (const item of fc) { shiftLines(item); recoveredClasses.push(item); }
            for (const item of fs) { shiftLines(item); recoveredState.push(item); }
            for (const item of fa) { shiftLines(item); recoveredCallableAliases.push(item); }
        }

        const mergeUnique = (target, additions, kind) => {
            const seen = new Set(target.map(item => `${kind}\0${item.name}\0${item.startLine}`));
            for (const item of additions) {
                const key = `${kind}\0${item.name}\0${item.startLine}`;
                if (!seen.has(key)) { seen.add(key); target.push(item); }
            }
        };
        mergeUnique(functions, recoveredFunctions, 'function');
        mergeUnique(classes, recoveredClasses, 'class');
        mergeUnique(stateObjects, recoveredState, 'state');
        const aliasKeys = new Set(callableAliases.map(alias =>
            `${alias.name}\0${alias.owner}\0${alias.member}\0${alias.startLine}`));
        for (const alias of recoveredCallableAliases) {
            const key = `${alias.name}\0${alias.owner}\0${alias.member}\0${alias.startLine}`;
            if (!aliasKeys.has(key)) {
                aliasKeys.add(key);
                callableAliases.push(alias);
            }
        }
    }

    functions.sort((a, b) => a.startLine - b.startLine);
    classes.sort((a, b) => a.startLine - b.startLine);
    stateObjects.sort((a, b) => a.startLine - b.startLine);
    callableAliases.sort((a, b) => a.startLine - b.startLine);
    markAmbientAugmentations(tree.rootNode, [functions, classes, stateObjects]);
    const { aliases: moduleValueAliases, assignedNames: moduleAssignedNames } = jsModuleValueAliases(tree.rootNode);
    const escapedIdentifiers = code.includes('\\u') && escapedIdentifierFacts(tree.rootNode);
    const requiredForward = code.includes('require') &&
        jsRequiredForward(tree.rootNode, moduleAssignedNames, code.includes('\\u'));

    return {
        language: 'javascript',
        totalLines: lines.length,
        functions,
        classes,
        stateObjects,
        callableAliases,
        ...(requiredForward && { requiredForward }),
        ...(escapedIdentifiers?.length && { escapedIdentifiers }),
        ...(moduleValueAliases.length > 0 && { moduleValueAliases }),
        ...(moduleAssignedNames.length > 0 && { moduleAssignedNames }),
        ...(tree.rootNode.hasError && { parseRecovery: true, parseErrorRegions: parseErrorRegions(tree.rootNode) }),
        imports: [],  // Handled by core/imports.js
        exports: []   // Handled by core/imports.js
    };
}

/**
 * Find all function calls in code using tree-sitter AST
 * Returns calls with their names and line numbers, properly excluding
 * calls that appear in comments, strings, and regex literals.
 *
 * @param {string} code - Source code to analyze
 * @param {object} parser - Tree-sitter parser instance
 * @returns {Array<{name: string, line: number, isMethod: boolean, receiver?: string, isConstructor?: boolean}>}
 */
// Builtin types for literal method receivers: [].map() is Array.map, never a
// project class method. Keys are tree-sitter node types.
const JS_LITERAL_RECEIVER_TYPES = {
    array: 'Array',
    string: 'String',
    template_string: 'String',
    object: 'Object',
    regex: 'RegExp',
    number: 'Number',
};

// Literal ASSIGNMENTS type the variable (fix #262, the #218d Python rule):
// `const lines = []` → lines is Array, so lines.push() is Array.push. Object
// literals are deliberately absent — `const obj = {}` is the mutable
// property-bag / namespace idiom (obj.render = fn happens later), so typing
// it 'Object' would falsely externalize its assigned methods. A DIRECT
// literal receiver (`{}.hasOwnProperty()`) has no such future, hence the
// separate map above.
const JS_LITERAL_ASSIGN_TYPES = {
    array: 'Array',
    string: 'String',
    template_string: 'String',
    regex: 'RegExp',
    number: 'Number',
};

// Predefined TS types that pin a receiver; any/unknown/object say nothing.
const TS_PREDEFINED_RECEIVER_TYPES = new Set(['string', 'number', 'boolean', 'bigint', 'symbol']);

/**
 * Companion to tsTypeName: the namespace qualifier that owns the annotated
 * name (fix #286e — `app: ns.Flask` must carry 'ns' so two same-name classes
 * resolve by declaration origin, not directory proximity).
 */
function tsTypeQualifier(node) {
    if (!node) return undefined;
    switch (node.type) {
        case 'nested_type_identifier': {
            const last = node.namedChild(node.namedChildCount - 1);
            const start = node.startIndex;
            return last && last.startIndex > start
                ? node.text.slice(0, last.startIndex - start).replace(/\.$/, '') || undefined
                : undefined;
        }
        case 'generic_type':
            return tsTypeQualifier(node.namedChild(0));
        case 'union_type': {
            for (let i = 0; i < node.namedChildCount; i++) {
                const c = node.namedChild(i);
                if (c.type === 'nested_type_identifier' || c.type === 'generic_type') {
                    const q = tsTypeQualifier(c);
                    if (q) return q;
                }
            }
            return undefined;
        }
        case 'parenthesized_type':
            return tsTypeQualifier(node.namedChild(0));
        default:
            return undefined;
    }
}

/**
 * Extract a single concrete type name from a TS type node. Conservative by
 * design: a wrong type would exclude true callers downstream
 * (receiver-type-mismatch), so anything ambiguous returns undefined.
 * Handles: Foo · ns.Foo · Foo | null · Store<string> · (Foo) · string
 */
function tsTypeName(node) {
    if (!node) return undefined;
    switch (node.type) {
        case 'type_identifier':
        case 'identifier':
            return node.text;
        case 'nested_type_identifier': {
            // ns.Foo → classes match by name in the symbol table → last segment
            const last = node.namedChild(node.namedChildCount - 1);
            return last?.text;
        }
        case 'generic_type':
            // Store<string> → Store
            return tsTypeName(node.namedChild(0));
        case 'union_type': {
            // Foo | null / Foo | undefined → Foo; unions of two real types are ambiguous
            const real = [];
            for (let i = 0; i < node.namedChildCount; i++) {
                const c = node.namedChild(i);
                if (c.type === 'literal_type' ||
                    (c.type === 'predefined_type' && !TS_PREDEFINED_RECEIVER_TYPES.has(c.text))) {
                    continue;
                }
                real.push(c);
            }
            return real.length === 1 ? tsTypeName(real[0]) : undefined;
        }
        case 'parenthesized_type':
            return tsTypeName(node.namedChild(0));
        case 'predefined_type':
            return TS_PREDEFINED_RECEIVER_TYPES.has(node.text) ? node.text : undefined;
        default:
            return undefined;
    }
}

function tsArrayElement(node) {
    if (!node) return null;
    if (['type_annotation', 'parenthesized_type', 'readonly_type'].includes(node.type)) {
        return tsArrayElement(node.namedChild(0));
    }
    if (node.type === 'union_type') {
        const present = node.namedChildren.filter(child =>
            !(child.type === 'literal_type' && ['null', 'undefined'].includes(child.text)));
        return present.length === 1 ? tsArrayElement(present[0]) : null;
    }
    let item = null;
    let keyed = false;
    if (node.type === 'array_type') {
        item = node.namedChild(0);
    } else if (node.type === 'generic_type') {
        // Declared container slots (fix #359): Array<T> / ReadonlyArray<T>
        // index to T; Record<K, V> keys to V.
        const base = node.childForFieldName('name') || node.namedChild(0);
        const argsNode = node.childForFieldName('type_arguments') ||
            node.namedChildren.find(child => child.type === 'type_arguments');
        const args = argsNode?.namedChildren || [];
        if (base?.type === 'type_identifier' &&
            ['Array', 'ReadonlyArray'].includes(base.text) && args.length === 1) {
            item = args[0];
        } else if (base?.type === 'type_identifier' && base.text === 'Record' &&
            args.length === 2) {
            item = args[1];
            keyed = true;
        }
    } else if (node.type === 'object_type' && node.namedChildCount === 1 &&
        node.namedChild(0).type === 'index_signature') {
        // `{ [key: string]: T }` keys to T.
        const signature = node.namedChild(0);
        const valueType = signature.childForFieldName('type');
        item = valueType?.type === 'type_annotation' ? valueType.namedChild(0) : valueType;
        keyed = true;
    }
    if (!['type_identifier', 'nested_type_identifier', 'generic_type', 'predefined_type'].includes(item?.type)) return null;
    const type = tsTypeName(item);
    return type ? { type, qualifier: tsTypeQualifier(item), node: item, ...(keyed && { keyed: true }) } : null;
}

/**
 * Variable receiving this call's result: `const x = foo()` / `x = await foo()`
 * → 'x'. Identifier targets only. Compared by node id — tree-sitter wrapper
 * objects are not identity-stable.
 */
function jsAssignmentTargetOf(callNode) {
    let n = callNode;
    let p = n.parent;
    if (p && p.type === 'await_expression') { n = p; p = n.parent; }
    if (p && p.type === 'variable_declarator') {
        const value = p.childForFieldName('value');
        const nameNode = p.childForFieldName('name');
        if (value && value.id === n.id && nameNode?.type === 'identifier') return nameNode.text;
    }
    if (p && p.type === 'assignment_expression') {
        const right = p.childForFieldName('right');
        const left = p.childForFieldName('left');
        if (right && right.id === n.id && left?.type === 'identifier') return left.text;
    }
    return undefined;
}

/**
 * For-of iteration target of a call used as the iterable:
 * `for (const x of getItems())`. The loop variable holds an ELEMENT of the
 * producer's result, never the return value — provenance only (fix #294).
 */
function jsIterTargetOf(callNode) {
    let n = callNode;
    let p = n.parent;
    if (p && p.type === 'await_expression') { n = p; p = n.parent; }
    if (!p || p.type !== 'for_in_statement') return undefined;
    if (p.childForFieldName('operator')?.text !== 'of') return undefined;
    const right = p.childForFieldName('right');
    if (!right || right.id !== n.id) return undefined;
    const left = p.childForFieldName('left');
    if (!left) return undefined;
    const names = [];
    if (left.type === 'identifier') {
        names.push(left.text);
    } else if (left.type === 'array_pattern') {
        for (let i = 0; i < left.namedChildCount; i++) {
            const c = left.namedChild(i);
            if (c.type === 'identifier') names.push(c.text);
        }
    }
    if (names.length === 0) return undefined;
    return { first: names[0], rest: names.slice(1) };
}

/**
 * Type name from a new-expression constructor node: new Foo() or new pkg.Foo().
 */
function jsConstructorTypeName(ctorNode) {
    if (!ctorNode) return undefined;
    if (ctorNode.type === 'identifier') return ctorNode.text;
    if (ctorNode.type === 'member_expression') {
        const prop = ctorNode.childForFieldName('property');
        return prop?.text;
    }
    return undefined;
}

function jsConstructorTypeQualifier(ctorNode) {
    if (ctorNode?.type !== 'member_expression') return undefined;
    let root = ctorNode.childForFieldName('object');
    while (root?.type === 'member_expression') root = root.childForFieldName('object');
    return root?.type === 'identifier' ? root.text : undefined;
}

// Argument comments (including bundler annotations) are named children.
// A tagged template has no argument list and does not pass its string.
function loadArgument(args, callee, single = false) {
    if (args?.type !== 'arguments') return null;
    let first = args.namedChild(0);
    while (first?.type === 'comment') first = first.nextNamedSibling;
    if (!first) return null;
    if (single) {
        let next = first.nextNamedSibling;
        while (next?.type === 'comment') next = next.nextNamedSibling;
        if (next) return null;
    }
    const shadowed = callee.type === 'identifier' && !isNodeRequire(callee);
    return { arg: first, spec: shadowed ? null : literalLoadSpecifier(first), shadowed };
}

// This TS grammar recovers the single 'type' token of 'export type *'.
// Only the exact recovered declaration proves a type dependency. Keep the
// parse diagnostic and do not infer a runtime export from a damaged tree.
function recoveredTypeStar(node) {
    if (!node.hasError) return null;
    const parts = node.children.filter(child => child.type !== 'comment' && child.type !== ';');
    return parts.length === 5 && parts[0].type === 'export' &&
        parts[1].type === 'ERROR' && parts[1].childCount === 1 && parts[1].child(0).type === 'type' &&
        (parts[2].type === '*' || parts[2].type === 'namespace_export') && !parts[2].hasError &&
        parts[3].type === 'from' && parts[4].type === 'string' && !parts[4].hasError ? parts[2] : null;
}

function nextExportPart(node) {
    let part = node.nextNamedSibling;
    while (part?.type === 'comment') part = part.nextNamedSibling;
    return part;
}

// A newline may split a legal declaration into an identifier, an
// optional default token and an intact declaration. Validate that exact
// sequence as a single export. Keep the original declaration for source
// positions, including nested destructuring and leading comments.
function splitExportDeclaration(node, parser) {
    if (node.type !== 'expression_statement' || node.firstNamedChild?.type !== 'identifier' ||
        node.firstNamedChild.text !== 'export' || node.lastChild?.type === ';' ||
        node.parent?.type !== 'program' || node.hasError) return null;
    let declaration = nextExportPart(node);
    const isDefault = (declaration?.type === 'ERROR' || declaration?.type === 'expression_statement') &&
        nodeTextWithoutComments(declaration).trim() === 'default';
    if (isDefault) declaration = nextExportPart(declaration);
    if (!declaration || declaration.hasError || !['class_declaration', 'abstract_class_declaration',
        'function_declaration', 'generator_function_declaration', 'interface_declaration',
        'type_alias_declaration', 'enum_declaration', 'lexical_declaration', 'variable_declaration',
        'ambient_declaration', 'internal_module'].includes(declaration.type)) return null;
    const prefix = isDefault ? 'export default ' : 'export ';
    const root = parseTree(parser, prefix + declaration.text)?.rootNode;
    const statement = root?.firstNamedChild;
    if (root?.namedChildCount !== 1 || root.hasError || statement.type !== 'export_statement' ||
        statement.childForFieldName('declaration')?.type !== declaration.type) return null;
    return { statement, declaration };
}

// A line break after "export" or before "from" can make this grammar
// insert a semicolon and parse a legal forwarding clause as several
// top-level statements. Reparse just those sibling fragments. Accept
// only one complete export clause or star, never a partial declaration.
function moduleExportStatement(node, parser) {
    const ordinary = node.type === 'export_statement' ? node : null;
    if (ordinary) {
        if (node.childForFieldName('source') || node.lastChild?.type === ';' ||
            !node.namedChildren.some(c => c.type === 'export_clause')) return ordinary;
    } else if (node.type !== 'expression_statement' || node.firstNamedChild?.type !== 'identifier' ||
        node.firstNamedChild.text !== 'export' || node.lastChild?.type === ';') return null;
    if (node.parent?.type !== 'program') return ordinary;
    let part = nextExportPart(node);
    if (ordinary && part?.firstNamedChild?.text !== 'from') return ordinary;
    const parts = [node];
    // A long specifier list is still one statement block. The other
    // fragments are the keyword, type, star, alias, from and specifier.
    while (part && parts.length < 8) {
        if (part.type !== 'statement_block' && part.type !== 'expression_statement') break;
        if (part.firstNamedChild?.type === 'identifier' && part.firstNamedChild.text === 'export') break;
        parts.push(part);
        const end = part.lastChild;
        if ((end?.type === ';' && !end.isMissing) || part.firstNamedChild?.type === 'string') break;
        if (part.type === 'statement_block' && nextExportPart(part)?.firstNamedChild?.text !== 'from') break;
        part = nextExportPart(part);
    }
    if (parts.length === 1) return ordinary;
    const root = parseTree(parser, parts.map(nodeTextWithoutComments).join(' '))?.rootNode;
    const statement = root?.firstNamedChild;
    if (root?.namedChildCount !== 1 || statement?.type !== 'export_statement') return ordinary;
    if (recoveredTypeStar(statement) || (!statement.hasError &&
        (starExport(statement) || statement.namedChildren.some(c => c.type === 'export_clause')))) return statement;
    return ordinary;
}

// ESM can reproduce the file's normal CommonJS resolver. Only a
// top-level const made by Node's own import and this file's URL
// has a known base. Another URL can place the same path elsewhere.
function sameFileRequire(binding) {
    const { declarator, value } = binding;
    const declaration = declarator?.parent;
    if (declaration?.parent?.type !== 'program' || declaration.child(0)?.type !== 'const' ||
        value?.type !== 'call_expression') return false;
    const factory = value.childForFieldName('function');
    const object = factory?.type === 'member_expression' ? factory.childForFieldName('object') : null;
    const local = object || factory;
    if (local?.type !== 'identifier') return false;
    const { spec, statement } = declarationVisibleAt(local, local.text) || {};
    if (!spec || hasTypeKeyword(spec) || hasTypeKeyword(statement)) return false;
    const source = cookedStringLiteral(statement.childForFieldName('source'))?.name;
    if (source !== 'node:module' && source !== 'module') return false;
    if (object) {
        if (factory.childForFieldName('property')?.text !== 'createRequire' ||
            (spec.type !== 'identifier' && spec.type !== 'namespace_import')) return false;
        // A default import holds a mutable object. Accept it only when its
        // sole use is this read, so an assignment or alias cannot replace it.
        if (spec.type === 'identifier' && statement.tree.rootNode.descendantsOfType(['identifier', 'shorthand_property_identifier'])
            .some(id => decodeJsSpelling(id.text, false) === local.text &&
                !sameNode(id, spec) && !sameNode(id, local))) return false;
    } else if (spec.childForFieldName('name')?.text !== 'createRequire') return false;
    const args = value.childForFieldName('arguments');
    const arg = args?.namedChild(0);
    const meta = arg?.childForFieldName('object');
    return args?.type === 'arguments' && args.namedChildCount === 1 && arg?.type === 'member_expression' &&
        meta?.type === 'meta_property' && meta.child(0)?.type === 'import' &&
        arg.childForFieldName('property')?.text === 'url';
}

function varOwnerOf(node) {
    for (let p = node.parent; p; p = p.parent) {
        if (JS_SHADOW_FUNCTIONS.has(p.type) || p.type === 'class_static_block' || p.type === 'program') return p;
    }
    return null;
}

// A write to the module binding can change any load. A write to a
// parameter or local binding can only shadow calls in its own scope.
const loaderScopes = new WeakMap();
function isNodeRequire(callee) {
    const tree = callee.tree;
    let state = loaderScopes.get(tree);
    if (state === undefined) {
        const root = tree.rootNode;
        const memo = new Map();
        const hoisted = new Set();
        const writes = root.descendantsOfType(['assignment_expression', 'augmented_assignment_expression',
            'update_expression', 'for_in_statement', 'variable_declaration', 'function_declaration']);
        const written = writes.some(node => {
            const names = [];
            if (node.type === 'variable_declaration') {
                for (const part of node.namedChildren) collectPatternNames(part.childForFieldName('name'), names, true);
            } else if (node.type === 'function_declaration') {
                collectPatternNames(node.childForFieldName('name'), names, true);
            } else {
                const target = node.childForFieldName('left') || node.childForFieldName('argument');
                if (target?.type === 'member_expression' || target?.type === 'subscript_expression') return false;
                collectPatternNames(target, names, true);
            }
            return names.some(id => {
                if (decodeJsSpelling(id.text, false) !== 'require') return false;
                if (node.type !== 'variable_declaration' && node.type !== 'function_declaration' &&
                    node.childForFieldName('kind')?.text !== 'var') {
                    return !referenceScope(id, 'javascript', memo)?.local;
                }
                // var and sloppy block functions may bind beyond their block.
                const scope = varOwnerOf(node);
                if (!scope || scope.type === 'program') return true;
                hoisted.add(scope.id);
                return false;
            });
        });
        const spellings = new Set(['require']);
        if (root.text.includes('\\u')) {
            for (const id of root.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern'])) {
                if (id.text.includes('\\') && decodeJsSpelling(id.text, false) === 'require') spellings.add(id.text);
            }
        }
        state = written ? null : { memo, spellings, hoisted, factories: new Map() };
        loaderScopes.set(tree, state);
    }
    if (!state) return false;
    if (state.hoisted.size) {
        for (let p = callee.parent; p; p = p.parent) if (state.hoisted.has(p.id)) return false;
    }
    for (const name of state.spellings) {
        if (referenceScope(callee, 'javascript', state.memo, name) !== 'module') return false;
        const binding = declarationVisibleAt(callee, name);
        if (!binding) continue;
        if (!state.factories.has(binding)) state.factories.set(binding, sameFileRequire(binding));
        if (!state.factories.get(binding)) return false;
    }
    return true;
}

function literalLoadSpecifier(arg) {
    const token = arg.type === 'string' ? arg : unwrapValueExpression(arg, true);
    if ((token?.type !== 'template_string' && arg.type !== 'string') ||
        arg.hasError || arg.parent?.hasError) return null;
    const literal = cookedStringLiteral(token);
    const value = literal?.name;
    // Keep malformed escapes and unsafe path text out of resolved records.
    return !value || literal.legacy || /[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(value) ? null : value;
}

// CommonJS permits direct namespace calls without a local alias:
// `require('./output').formatContextJson(...)`. Preserve the literal module
// specifier on the outer call so the index can apply the same export-ownership
// rules as `const output = require('./output'); output.formatContextJson()`.
function jsLiteralRequireModule(node) {
    if (node?.type !== 'call_expression') return undefined;
    const fn = node.childForFieldName('function');
    if (fn?.type !== 'identifier' || fn.text !== 'require') return undefined;
    const args = node.childForFieldName('arguments');
    return loadArgument(args, fn, true)?.spec ?? undefined;
}

// Object/Reflect mutations reach their target through the first argument.
// The member and its object can both be grouped, including TS wrappers.
function jsIntrinsicMutation(node, scopes, escaped) {
    const parentOf = value => {
        let parent = value.parent;
        while (parent && JS_VALUE_WRAPPERS.has(parent.type)) parent = parent.parent;
        return parent;
    };
    const member = parentOf(node);
    if (!member || !['member_expression', 'subscript_expression'].includes(member.type) ||
        !sameNode(node, unwrapValueExpression(member.childForFieldName('object'), true))) return null;
    const call = parentOf(member);
    if (call?.type !== 'call_expression' ||
        !sameNode(member, unwrapValueExpression(call.childForFieldName('function'), true))) return null;

    const name = decodeJsSpelling(node.text, false);
    const method = member.type === 'member_expression'
        ? decodeJsSpelling(jsMemberName(member), false) : jsMemberName(member);
    const methods = name === 'Object' ? ['assign', 'defineProperty', 'defineProperties']
        : ['set', 'defineProperty', 'deleteProperty'];
    if (!methods.includes(method)) return null;
    // The global can be shadowed under any spelling, even by a later
    // declaration. Consult the complete inventory from the first pass.
    const shadowed = raw => referenceScope(node, 'javascript', scopes, raw) !== 'module' ||
        declarationVisibleAt(node, raw);
    if (shadowed(name)) return null;
    for (const raw of escaped?.get(name) || []) if (shadowed(raw)) return null;
    return { call, method };
}

// A dynamic property or spread may write any member of the target.
function forEachIntrinsicMember(method, args, visit) {
    if (method !== 'assign' && method !== 'defineProperties') {
        visit(cookedStringLiteral(args[1])?.name);
        return;
    }
    for (const source of args.slice(1)) {
        const value = unwrapValueExpression(source, true);
        if (value?.type !== 'object') { visit(null); break; }
        for (const prop of value.namedChildren) {
            if (prop.type === 'comment') continue;
            const key = prop.childForFieldName('key') || prop.childForFieldName('name');
            const name = prop.type === 'shorthand_property_identifier' ? decodeJsSpelling(prop.text, false)
                : key?.type === 'computed_property_name' ? cookedStringLiteral(key.namedChild(0))?.name
                : classMethodName(key);
            visit(name);
        }
    }
}

function moduleObjectBase(member) {
    if (member?.type !== 'member_expression' && member?.type !== 'subscript_expression') return null;
    const base = unwrapValueExpression(member.childForFieldName('object'), true);
    return base?.type === 'identifier' && decodeJsSpelling(base.text, false) === 'module' ? base : null;
}

function exportObjectBase(member) {
    const base = moduleObjectBase(member);
    if (!base) return null;
    const key = jsMemberName(member);
    return (member.type === 'member_expression' ? decodeJsSpelling(key, false) : key) === 'exports' ? base : null;
}

// A property written through module.exports also changes the object
// returned by the original require. Track top-level replacements in source
// order. A const copy reads the object at its initializer, even if a later
// assignment installs a different export before the property is written.
function exportedObjectAt(writes, mutations, scopes, escaped) {
    let events;
    const visible = token => {
        const shadowed = name => referenceScope(token, 'javascript', scopes, name) !== 'module' ||
            declarationVisibleAt(token, name);
        if (shadowed('module')) return false;
        for (const raw of escaped?.get('module') || []) if (shadowed(raw)) return false;
        return true;
    };
    const assignments = root => {
        if (root.hasError || jsModuleValueAliases(root).assignedNames.some(name =>
            decodeJsSpelling(name, false) === 'module')) return [];
        for (const { call } of mutations) {
            const first = call.childForFieldName('arguments')?.namedChildren.find(n => n.type !== 'comment');
            const object = unwrapValueExpression(first, true);
            if (object?.type === 'identifier' && decodeJsSpelling(object.text, false) === 'module') return [];
        }
        const entries = [];
        for (const write of writes) {
            const left = unwrapValueExpression(write.childForFieldName('left') ||
                write.childForFieldName('argument'), true);
            const base = moduleObjectBase(left);
            if (!base || !visible(base)) continue;
            if (!exportObjectBase(left)) {
                if (jsMemberName(left) == null) return [];
                continue;
            }
            let outer = write;
            while (JS_VALUE_WRAPPERS.has(outer.parent?.type) ||
                outer.parent?.type === 'assignment_expression' &&
                outer.parent.childForFieldName('left')?.text === 'exports') outer = outer.parent;
            if (outer.parent?.type !== 'expression_statement' || !sameNode(outer.parent.parent, root)) return [];
            let value = write.type === 'assignment_expression' &&
                unwrapValueExpression(write.childForFieldName('right'), true);
            if (value?.type === 'assignment_expression' && value.childForFieldName('left')?.text === 'exports') {
                value = unwrapValueExpression(value.childForFieldName('right'), true);
            }
            entries.push({ end: write.endIndex, load: requiredObjectLoad(value) });
        }
        return entries;
    };
    return source => {
        const base = exportObjectBase(source);
        if (!base || !visible(base)) return null;
        const root = source.tree.rootNode;
        events ||= assignments(root);
        if (!events.length) return null;
        // A closure can run after its declaration. Only one installation
        // can establish an unambiguous module in that case.
        if (!sameNode(varOwnerOf(source), root)) return events.length === 1 ? events[0].load : null;
        let lo = 0, hi = events.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (events[mid].end <= source.startIndex) lo = mid + 1;
            else hi = mid;
        }
        return events[lo - 1]?.load;
    };
}

// Associate writes with the lexical declaration they reach. A module
// alias can still hold the original object after a member was replaced.
function moduleReceiverWrites(writes, writeAliases, receiverBindingAt, mutations, onRequiredWrites, scopes, escaped) {
    const reassigned = new Set();
    const memberWrites = new Map();
    if (!writes.length && !mutations.length) return { reassigned, memberWrites };
    const requiredWrites = [];
    const forwarded = exportedObjectAt(writes, mutations, scopes, escaped);

    // Follow simple const copies for property writes only. Assigning a
    // variable changes that variable alone. Cache by declaration, with
    // a null during the walk to stop cycles in malformed programs.
    const sources = new Map();
    const sourceOf = (ref, write, member) => {
        if (member && (ref?.type === 'call_expression' || exportObjectBase(ref))) return ref;
        if (ref?.type !== 'identifier' && ref?.type !== 'shorthand_property_identifier_pattern') return null;
        let name = decodeJsSpelling(ref.text, false);
        if (!writeAliases.has(name)) return null;
        let binding = receiverBindingAt(ref, name, write, true);
        if (!member) return binding?.declarator;
        const via = [];
        while (binding?.declarator?.parent?.firstChild?.type === 'const') {
            const { declarator, value } = binding;
            const from = unwrapValueExpression(value, true);
            if (from?.type !== 'identifier') break;
            if (sources.has(declarator.id)) {
                binding = sources.get(declarator.id);
                break;
            }
            sources.set(declarator.id, null);
            via.push(declarator.id);
            name = decodeJsSpelling(from.text, false);
            binding = receiverBindingAt(from, name, from, true);
        }
        for (const id of via) sources.set(id, binding);
        // A destructured member is not the whole required object.
        return binding?.kind === 'declarator' ? binding.declarator : null;
    };
    const recordMember = (declaration, key) => {
        // Group direct writes and const aliases by the originating load,
        // so a file attaching N properties records one shared object.
        const object = declaration.type === 'variable_declarator'
            ? unwrapValueExpression(declaration.childForFieldName('value'), true) : declaration;
        declaration = forwarded(object) || declaration;
        if (!memberWrites.has(declaration.id)) {
            const members = new Set();
            memberWrites.set(declaration.id, members);
            // A second require can return the very same object. Preserve
            // the written specifier for the graph to place, never compare
            // paths by spelling. This includes require('./a').field = v.
            const source = declaration.type === 'call_expression' ? declaration : object;
            const specifier = jsLiteralRequireModule(source);
            if (specifier) requiredWrites.push({ module: specifier, members });
        }
        memberWrites.get(declaration.id).add(key ?? null);
    };
    // A write to a property of the module invalidates that property
    // only. A computed key of unknown value can name any property.
    const target = (pattern, write) => {
        const node = unwrapValueExpression(pattern, true);
        if (!node) return;
        if (node.type === 'member_expression' || node.type === 'subscript_expression') {
            const object = unwrapValueExpression(node.childForFieldName('object'), true);
            const declaration = sourceOf(object, write, true);
            if (!declaration) return;
            const key = node.type === 'member_expression' ? classMethodName(node.childForFieldName('property'))
                : cookedStringLiteral(node.childForFieldName('index'))?.name;
            recordMember(declaration, key);
        } else if (node.type === 'pair_pattern') {
            target(node.childForFieldName('value'), write);
        } else if (node.type === 'assignment_pattern' || node.type === 'object_assignment_pattern') {
            target(node.childForFieldName('left'), write);
        } else if (node.type === 'object_pattern' || node.type === 'array_pattern' || node.type === 'rest_pattern') {
            for (const child of node.namedChildren) target(child, write);
        } else {
            const declaration = sourceOf(node, write, false);
            if (declaration) reassigned.add(declaration.id);
        }
    };
    for (const write of writes) {
        target(write.childForFieldName('left') || write.childForFieldName('argument'), write);
    }
    for (const { call: write, method } of mutations) {
        const args = write.childForFieldName('arguments')?.namedChildren.filter(n => n.type !== 'comment');
        if (!args?.length) continue;
        const declaration = sourceOf(unwrapValueExpression(args[0], true), write, true);
        if (!declaration) continue;
        forEachIntrinsicMember(method, args, key => recordMember(declaration, key));
    }
    if (requiredWrites.length) {
        onRequiredWrites?.(requiredWrites.map(({ module, members }) => ({ module, members: [...members] })));
    }
    return { reassigned, memberWrites };
}

// Functions with their own `this`; an arrow function reads its enclosing one.
const JS_THIS_FUNCTIONS = new Set(['function_declaration', 'function_expression', 'function',
    'generator_function', 'generator_function_declaration']);

/**
 * A construction through a method's own receiver (fix #434): `new this(..)`
 * in a static method and `new this.constructor(..)` in an instance method
 * build the method's class or a subclass of it. Returns the class (by its
 * name line), the method, the receiver binding and the callee spelling.
 */
function jsOwnClassConstruction(newNode, ctorNode) {
    let binding;
    if (ctorNode.type === 'this') binding = 'class';
    else if (ctorNode.type === 'member_expression' && ctorNode.childForFieldName('object')?.type === 'this' &&
        ctorNode.childForFieldName('property')?.text === 'constructor') binding = 'instance';
    else return null;
    let method = null;
    for (let parent = newNode.parent; parent && !method; parent = parent.parent) {
        if (JS_THIS_FUNCTIONS.has(parent.type) || parent.type === 'class_body' || parent.type === 'program' ||
            parent.type === 'class_static_block') return null;
        if (parent.type === 'method_definition') method = parent;
    }
    const classNode = method?.parent?.type === 'class_body' ? method.parent.parent : null;
    const className = classNode && ['class_declaration', 'abstract_class_declaration'].includes(classNode.type)
        ? classNode.childForFieldName('name') : null;
    const methodName = method?.childForFieldName('name');
    if (!className || !methodName) return null;
    const isStatic = method.children.some(child => child.type === 'static');
    if ((binding === 'class') !== isStatic) return null;
    return { name: className.text, line: className.startPosition.row + 1, method: methodName.text,
        methodLine: methodName.startPosition.row + 1, receiver: 'this', binding,
        spelling: binding === 'class' ? 'this' : 'constructor' };
}

function findCallsInCode(code, parser, options = {}) {
    const tree = parseTree(parser, code);
    const calls = [];
    const assignedMembers = new Set();
    const mutatedObjectRoots = new Set();
    const moduleCompositions = new Map();
    const unsafeModuleCompositions = new Set();
    const varBindings = new Map();
    const requireAliases = new Set();
    const importAliases = new Map();
    const moduleScopes = new Map();
    const escaped = code.includes('\\u') ? new Map() : null;
    const writes = [];
    const intrinsics = [];
    let hasRequire = false;
    const writeAliases = new Set();
    const arrayAnnotationNames = new Set();
    const fieldLocals = new Set();
    let hasTypeAnnotations = false, typedLocal;
    const accessRoot = (node) => {
        let current = node;
        while (current && (current.type === 'member_expression' ||
            current.type === 'subscript_expression')) {
            current = current.childForFieldName('object');
        }
        return current?.type === 'identifier' ? current.text : undefined;
    };
    // Local binding scopes by name (fix #397): every function-level
    // declaration, parameter, catch and loop binding with the source range it
    // binds in, so a reference's shadowing binding is found by range instead
    // of a parent walk; and the names object patterns bind.
    const bindingScopes = new Map(); // name -> [{ start, end, declStart, line }]
    const destructuredNames = new Set();
    const addScope = (pattern, scope, declStart, line) => {
        const names = [];
        collectBoundPatternNames(pattern, names);
        for (const n of names) {
            let list = bindingScopes.get(n);
            if (!list) { list = []; bindingScopes.set(n, list); }
            list.push({ start: scope.startIndex, end: scope.endIndex, declStart, line });
        }
    };
    traverseTreeCached(tree.rootNode, node => {
        switch (node.type) {
            case 'variable_declarator': {
                const statement = node.parent;
                const host = statement?.parent;
                if (host?.type === 'statement_block') {
                    // A declarator initialized from require()/import() is the
                    // module's binding reaching the scope, not a shadow (#337).
                    if (!isImportInitializerNode(node.childForFieldName('value'))) {
                        addScope(node.childForFieldName('name'), host, statement.startIndex,
                            statement.startPosition.row + 1);
                    }
                } else if (host?.type === 'for_statement' || host?.type === 'for_in_statement') {
                    addScope(node.childForFieldName('name'), host, null, -1);
                }
                break;
            }
            case 'formal_parameters':
                if (node.parent && JS_SHADOW_FUNCTIONS.has(node.parent.type)) addScope(node, node.parent, null, -1);
                break;
            case 'arrow_function': {
                const single = node.childForFieldName('parameter');
                if (single) addScope(single, node, null, -1);
                break;
            }
            case 'catch_clause': {
                const param = node.childForFieldName('parameter');
                if (param) addScope(param, node, null, -1);
                break;
            }
            case 'for_in_statement': {
                const left = node.childForFieldName('left');
                if (left && left.type !== 'lexical_declaration' && left.type !== 'variable_declaration') {
                    addScope(left, node, null, -1);
                }
                break;
            }
            case 'function_declaration': case 'generator_function_declaration': case 'class_declaration':
                if (node.parent?.type === 'statement_block') {
                    const nameNode = node.childForFieldName('name');
                    // Hoisted within the block: shadows at any position.
                    if (nameNode) addScope(nameNode, node.parent, null, node.startPosition.row + 1);
                }
                break;
            case 'object_pattern':
                for (let i = 0; i < node.namedChildCount; i++) {
                    const prop = node.namedChild(i);
                    if (prop.type === 'shorthand_property_identifier_pattern') destructuredNames.add(prop.text);
                    else if (prop.type === 'object_assignment_pattern') {
                        const left = prop.childForFieldName('left');
                        if (left) destructuredNames.add(left.text);
                    } else if (prop.type === 'pair_pattern') {
                        let value = prop.childForFieldName('value');
                        if (value?.type === 'assignment_pattern') value = value.childForFieldName('left');
                        if (value?.type === 'identifier') destructuredNames.add(value.text);
                    }
                }
                break;
            default:
                break;
        }
        if (node.type === 'type_annotation') hasTypeAnnotations = true;
        if (['variable_declarator', 'required_parameter', 'optional_parameter'].includes(node.type)) {
            const name = node.childForFieldName('name') || node.childForFieldName('pattern');
            if (name?.type === 'identifier' && tsArrayElement(node.childForFieldName('type'))) {
                arrayAnnotationNames.add(name.text);
            }
        }
        if (node.type === 'import_statement') collectStatementBindings(node, importAliases);
        // var in a loop also binds outside its body. Multiple declarations
        // of the name in one function cannot prove a particular value.
        if (node.type === 'variable_declarator' && node.parent?.type === 'variable_declaration' ||
            node.type === 'for_in_statement' && node.childForFieldName('kind')?.text === 'var') {
            const owner = varOwnerOf(node);
            const scope = owner?.childForFieldName('body') || owner;
            const names = [];
            collectBoundPatternNames(node.childForFieldName('name') || node.childForFieldName('left'), names);
            for (const raw of names) {
                const name = decodeJsSpelling(raw, false);
                if (!varBindings.has(name)) varBindings.set(name, new Map());
                const table = varBindings.get(name);
                table.set(scope?.id, table.has(scope?.id) ? null : node.id);
            }
        }
        if (node.type === 'variable_declarator') {
            const declaration = node.parent;
            const nameNode = node.childForFieldName('name');
            const valueNode = node.childForFieldName('value');
            if (nameNode?.type === 'identifier') {
                if (valueNode?.type === 'member_expression' && declaration.type === 'lexical_declaration') {
                    fieldLocals.add(nameNode.text);
                }
                const value = unwrapValueExpression(valueNode, true);
                const loader = value?.type === 'call_expression' && value.childForFieldName('function');
                if (loader?.type === 'identifier' && loader.text === 'require') {
                    if (valueNode.type === 'call_expression') requireAliases.add(nameNode.text);
                    writeAliases.add(decodeJsSpelling(nameNode.text, false));
                } else if ((value?.type === 'identifier' || exportObjectBase(value)) && declaration?.type === 'lexical_declaration' &&
                    declaration.firstChild?.type === 'const') {
                    writeAliases.add(decodeJsSpelling(nameNode.text, false));
                }
            }
            if (nameNode?.type === 'identifier' && valueNode?.type === 'object' &&
                declaration?.type === 'lexical_declaration' &&
                declaration.child(0)?.text === 'const' && isModuleScope(declaration)) {
                const layers = [];
                let spreadCandidates = 0;
                for (let i = 0; i < valueNode.namedChildCount; i++) {
                    const item = valueNode.namedChild(i);
                    if (item.type === 'spread_element') {
                        const value = item.namedChild(0);
                        if (value?.type === 'identifier') {
                            // Namespace imports may legally appear later in
                            // the module. Resolve candidates after this pass
                            // has seen the complete import surface.
                            layers.push({ kind: 'spread-candidate', receiver: value.text });
                            spreadCandidates++;
                        } else {
                            layers.push({ kind: 'unknown' });
                        }
                        continue;
                    }
                    if (item.type === 'pair') {
                        const key = item.childForFieldName('key');
                        const staticKey = key && ['property_identifier', 'identifier', 'string']
                            .includes(key.type)
                            ? key.text.replace(/^['"]|['"]$/g, '') : null;
                        layers.push(staticKey
                            ? { kind: 'property', name: staticKey }
                            : { kind: 'unknown' });
                        continue;
                    }
                    if (item.type === 'shorthand_property_identifier' ||
                        item.type === 'method_definition') {
                        const name = item.type === 'method_definition'
                            ? item.childForFieldName('name')?.text : item.text;
                        layers.push(name
                            ? { kind: 'property', name }
                            : { kind: 'unknown' });
                        continue;
                    }
                    layers.push({ kind: 'unknown' });
                }
                if (spreadCandidates > 0) moduleCompositions.set(nameNode.text, layers);
            }
        }
        if (node.type === 'assignment_expression' ||
            node.type === 'augmented_assignment_expression') {
            const left = node.childForFieldName('left');
            if (left?.type === 'member_expression') assignedMembers.add(left.text);
            const root = accessRoot(left);
            if (root) mutatedObjectRoots.add(root);
        }
        if (node.type === 'assignment_expression' || node.type === 'augmented_assignment_expression' ||
            node.type === 'update_expression' || node.type === 'for_in_statement' && !node.childForFieldName('kind') ||
            node.type === 'unary_expression' && node.child(0)?.type === 'delete') {
            writes.push(node);
        }
        const identifier = node.type === 'identifier' && node.text;
        if (identifier === 'require') hasRequire = true;
        const intrinsic = identifier && escaped ? decodeJsSpelling(identifier, false) : identifier;
        if (intrinsic === 'Object' || intrinsic === 'Reflect') intrinsics.push(node);
        if (escaped && (node.type === 'identifier' || node.type === 'shorthand_property_identifier_pattern') &&
            node.text.includes('\\')) {
            const name = decodeJsSpelling(node.text, false);
            if (!escaped.has(name)) escaped.set(name, new Set());
            escaped.get(name).add(node.text);
        }
        // A namespace-spread composite is exact only while the ordinary
        // object remains private and unmodified. Any use of the object value
        // itself (export, alias, return, argument, spread, etc.) can expose a
        // mutation; property reads/calls are the sole accepted uses.
        if (!identifier || !moduleCompositions.has(identifier)) return true;
        const parent = node.parent;
        if (parent?.type === 'variable_declarator' &&
            parent.childForFieldName('name')?.id === node.id) return true;
        if ((parent?.type === 'member_expression' ||
            parent?.type === 'subscript_expression') &&
            parent.childForFieldName('object')?.id === node.id) {
            let access = parent;
            while ((access.parent?.type === 'member_expression' ||
                access.parent?.type === 'subscript_expression') &&
                access.parent.childForFieldName('object')?.id === access.id) {
                access = access.parent;
            }
            const container = access.parent;
            const assigned = (container?.type === 'assignment_expression' ||
                container?.type === 'augmented_assignment_expression') &&
                container.childForFieldName('left')?.id === access.id;
            const updated = container?.type === 'update_expression';
            const deleted = container?.type === 'unary_expression' &&
                container.child(0)?.text === 'delete';
            if (!assigned && !updated && !deleted) return true;
        }
        unsafeModuleCompositions.add(node.text);
        return true;
    });
    for (const [name, layers] of moduleCompositions) {
        const normalized = layers.map(layer => layer.kind === 'spread-candidate'
            ? (importAliases.get(layer.receiver)?.spec?.type === 'namespace_import'
                ? { kind: 'spread', receiver: layer.receiver }
                : { kind: 'unknown' })
            : layer);
        if (normalized.some(layer => layer.kind === 'spread')) {
            moduleCompositions.set(name, normalized);
        } else {
            moduleCompositions.delete(name);
        }
    }
    for (const name of mutatedObjectRoots) unsafeModuleCompositions.add(name);
    // Require a path from this use back to the declaration's own scope.
    // The statement lookup identifies an import, and the lexical walk
    // rules out intervening var hoists, switch bindings and dynamic scopes.
    const receiverBindingAt = (ref, name, from = ref, writing = false) => {
        let binding = declarationVisibleAt(from, name);
        // An escaped declaration can supply a write. A positive module
        // read still needs its own spelling in the import table.
        if (writing && !binding && escaped?.has(name)) {
            for (const raw of escaped.get(name)) {
                binding = declarationVisibleAt(from, raw);
                if (binding) break;
            }
        }
        const statement = binding?.statement || binding?.declarator?.parent;
        const scope = statement?.parent?.type === 'export_statement' ? statement.parent.parent : statement?.parent;
        if (!scope || !jsReachesScope(ref, scope, moduleScopes, name)) return null;
        for (const raw of escaped?.get(name) || []) {
            if (!jsReachesScope(ref, scope, moduleScopes, raw)) return null;
        }
        const vars = varBindings.get(name);
        if (vars) {
            for (let p = ref.parent; p; p = p.parent) {
                if (vars.has(p.id) && vars.get(p.id) !== binding.declarator?.id) return null;
                if (sameNode(p, scope)) break;
            }
        }
        return binding;
    };

    const mutations = hasRequire && intrinsics.length
        ? intrinsics.map(node => jsIntrinsicMutation(node, moduleScopes, escaped)).filter(Boolean) : [];
    const { reassigned, memberWrites } = moduleReceiverWrites(hasRequire ? writes : [],
        writeAliases, receiverBindingAt, mutations, options?.onRequiredWrites, moduleScopes, escaped);

    const receiverAliasAt = (ref, key) => {
        if (!ref || (!requireAliases.has(ref.text) && !importAliases.has(ref.text))) return null;
        const binding = receiverBindingAt(ref, ref.text);
        if (!binding) return 'local';
        if (binding.spec) {
            if (hasTypeKeyword(binding.statement) || hasTypeKeyword(binding.spec)) return 'local';
            return binding.spec.type === 'namespace_import' ? 'module' : 'import';
        }
        const { declarator, value } = binding;
        if (!declarator || reassigned.has(declarator.id) || value?.type !== 'call_expression') return 'local';
        const loader = value.childForFieldName('function');
        if (loader?.type !== 'identifier' || loader.text !== 'require' || !isNodeRequire(loader)) return 'local';
        const keys = memberWrites.get(declarator.id);
        return keys && (keys.has(null) || keys.has(decodeJsSpelling(key, false))) ? 'written' : 'module';
    };

    const functionStack = [];  // Stack of { name, startLine, endLine }
    // Local aliases with lexical ownership. A flat aliasName→target map leaks
    // block locals into the rest of a module (`let effect = batchedEffect`
    // inside a loop rewrote a later module-level `effect()` call), producing
    // false external edges and caller/callee disagreement.
    const aliases = new Map();  // aliasName -> [{ target, declarator, scope }]
    const nonCallableNames = new Set();  // Track names assigned non-callable values
    const localVarTypes = new ReceiverTypeMap();  // Track local variable types: varName -> typeName (for receiverType inference)
    // One-hop `const` aliases of member paths (fix #381):
    // `const c = this.config; c.load()` receives through `this.config`.
    // name -> { node: the aliased member_expression, scope: declaring block }.
    const localFieldAliases = new Map();
    const localVarTypeQualifiers = new Map(); // qualifier provenance for new ns.Type()
    // Names whose type came from a DECLARED annotation (TS `x: Foo` / typed
    // params). The compiler enforces assignability for these, so reassignment
    // never stales them; inferred types (literal/new) DO stale and are
    // deleted on untyped reassignment (fix #262, #218d semantics).
    const declaredTypeVars = new Set();
    const declaredTypeVarsStack = [];
    const localVarTypesStack = [];  // Stack for function-scoped save/restore of localVarTypes
    const localVarTypeQualifiersStack = [];

    // Helper: extract first string-arg literal from a call_expression node.
    // Used by route extraction to capture path arg of fetch('/path'), app.get('/path', handler) etc.
    const { extractStringArg: _extractStringArg } = require('./utils');
    const getFirstStringArg = (callNode) => {
        const argsNode = callNode.childForFieldName('arguments');
        if (!argsNode) return null;
        for (let i = 0; i < argsNode.namedChildCount; i++) {
            const arg = argsNode.namedChild(i);
            if (arg.type.endsWith('comment')) continue;
            return _extractStringArg(arg);
        }
        return null;
    };

    // Helper: count the number of (non-comment) arguments in a call_expression.
    // Used to disambiguate dual-purpose Express APIs (BUG M5):
    //   app.get('/users', handler)  → 2 args → route registration
    //   app.get('env')              → 1 arg  → config getter, NOT a route
    const getArgCount = (callNode) => {
        const argsNode = callNode.childForFieldName('arguments');
        if (!argsNode) return 0;
        let count = 0;
        for (let i = 0; i < argsNode.namedChildCount; i++) {
            const arg = argsNode.namedChild(i);
            if (arg.type.endsWith('comment')) continue;
            count++;
        }
        return count;
    };

    // fix #366: request-config calls — `request(cfg, { method: 'POST',
    // url: '/api/users' })`, `client.post({ url: '/api/items' })` (generated
    // OpenAPI SDKs). Returns { url, interp, method? } for the first object
    // literal argument carrying a string `url`/`path` property. Whether the
    // callee really performs HTTP is decided at query time from the callee's
    // definition, never from this record.
    const getRequestConfig = (callNode) => {
        const argsNode = callNode.childForFieldName('arguments');
        if (!argsNode) return null;
        for (let i = 0; i < argsNode.namedChildCount; i++) {
            const arg = argsNode.namedChild(i);
            if (arg.type !== 'object') continue;
            let url = null;
            let method = null;
            let handler = null;
            for (let j = 0; j < arg.namedChildCount; j++) {
                const prop = arg.namedChild(j);
                if (prop.type !== 'pair') continue;
                const keyNode = prop.childForFieldName('key');
                const valNode = prop.childForFieldName('value');
                if (!keyNode || !valNode) continue;
                const keyName = keyNode.type === 'string'
                    ? keyNode.text.replace(/^['"`]|['"`]$/g, '') : keyNode.text;
                if ((keyName === 'url' || keyName === 'path') && !url) {
                    const v = _extractStringArg(valNode);
                    if (v && typeof v.value === 'string' && v.value.length > 0) {
                        url = { value: v.value, interp: !!v.interp, key: keyName };
                    }
                } else if (keyName === 'method') {
                    const v = _extractStringArg(valNode);
                    if (v && !v.interp && typeof v.value === 'string' && v.value.length > 0) {
                        method = v.value.toUpperCase();
                    }
                } else if (keyName === 'handler') {
                    // fix #383: `route({ method, url, handler })` names its handler.
                    handler = handlerNameOf(valNode);
                }
            }
            if (url) {
                return { url: url.value, key: url.key, ...(url.interp && { interp: true }),
                    ...(method && { method }), ...(handler && { handler }) };
            }
        }
        return null;
    };

    // fix #383: the arguments of a route-shaped registration
    // (`app.get('/x', mw, handler)`) after its path: each argument's name,
    // '<anonymous>' for an inline function, the callee's name for a call
    // (`wrap(handler)`), null for any other expression.
    const ROUTE_VERB_METHODS = /^(get|post|put|delete|patch|options|head|all)$/;
    const handlerNameOf = (node) => {
        if (!node) return null;
        if (node.type === 'identifier') return node.text;
        if (node.type === 'member_expression') return node.childForFieldName('property')?.text || null;
        if (/function|arrow/.test(node.type)) return '<anonymous>';
        if (node.type === 'call_expression') {
            const fn = node.childForFieldName('function');
            if (fn?.type === 'identifier') return fn.text;
            if (fn?.type === 'member_expression') return fn.childForFieldName('property')?.text || null;
        }
        return null;
    };
    // The names of a registration's arguments after its path (null for an
    // expression with no name); the router decides which one is the handler.
    const getHandlerArgs = (callNode) => {
        const argsNode = callNode.childForFieldName('arguments');
        if (!argsNode) return null;
        const out = [];
        let first = true;
        for (let i = 0; i < argsNode.namedChildCount; i++) {
            const arg = argsNode.namedChild(i);
            if (arg.type.endsWith('comment')) continue;
            if (first) { first = false; continue; }
            out.push(handlerNameOf(arg));
        }
        return out.length > 0 ? out : null;
    };

    const hasObjectKeyArg = (callNode, key) => {
        const argsNode = callNode.childForFieldName('arguments');
        if (!argsNode) return false;
        for (let i = 0; i < argsNode.namedChildCount; i++) {
            const arg = argsNode.namedChild(i);
            if (arg.type !== 'object') continue;
            for (let j = 0; j < arg.namedChildCount; j++) {
                const prop = arg.namedChild(j);
                const keyNode = prop.type === 'pair' ? prop.childForFieldName('key') : prop;
                if (keyNode && keyNode.text.replace(/^['"`]|['"`]$/g, '') === key) return true;
            }
        }
        return false;
    };

    const getMountArgs = (callNode) => {
        const argsNode = callNode.childForFieldName('arguments');
        if (!argsNode) return null;
        const out = [];
        for (let i = 0; i < argsNode.namedChildCount; i++) {
            const arg = argsNode.namedChild(i);
            if (arg.type.endsWith('comment')) continue;
            if (arg.type === 'identifier') out.push(arg.text);
            else if (arg.type === 'string' || (arg.type === 'template_string' && arg.namedChildCount <= 1)) out.push('""');
            else if (arg.type.includes('function')) out.push('fn');
            else out.push('()');
        }
        return out;
    };

    // fix #366: `x.register(plugin, { prefix: '/v1' })` (Fastify plugin
    // mounts). Records the prefix option (literal, or `prefixDynamic` for an
    // expression) and, for an inline plugin function, its span and first
    // parameter - the router the plugin registers routes on. Returns null
    // when the call carries neither.
    const getRegisterMount = (callNode) => {
        const argsNode = callNode.childForFieldName('arguments');
        if (!argsNode) return null;
        const args = [];
        for (let i = 0; i < argsNode.namedChildCount; i++) {
            const arg = argsNode.namedChild(i);
            if (!arg.type.endsWith('comment')) args.push(arg);
        }
        if (args.length === 0) return null;
        const out = {};
        const opts = args[1];
        if (opts && opts.type === 'object') {
            for (let j = 0; j < opts.namedChildCount; j++) {
                const prop = opts.namedChild(j);
                const keyNode = prop.type === 'pair' ? prop.childForFieldName('key') : prop;
                if (!keyNode || keyNode.text.replace(/^['"`]|['"`]$/g, '') !== 'prefix') continue;
                const v = prop.type === 'pair' ? _extractStringArg(prop.childForFieldName('value')) : null;
                if (v && !v.interp && typeof v.value === 'string') out.prefix = v.value;
                else out.prefixDynamic = true;
            }
        } else if (opts) {
            out.prefixDynamic = true;
        }
        let plugin = args[0];
        // `register(fp(function (instance) {...}))`: a wrapper call around an
        // inline plugin function registers that function.
        if (plugin.type === 'call_expression') {
            const inner = plugin.childForFieldName('arguments')?.namedChild(0);
            if (inner && ['arrow_function', 'function_expression', 'function'].includes(inner.type)) plugin = inner;
        }
        if (['arrow_function', 'function_expression', 'function'].includes(plugin.type)) {
            const params = plugin.childForFieldName('parameters') || plugin.childForFieldName('parameter');
            let first = params && params.type === 'identifier' ? params : null;
            if (!first && params) {
                for (let i = 0; i < params.namedChildCount; i++) {
                    const p = params.namedChild(i);
                    if (p.type.endsWith('comment')) continue;
                    const pat = p.type === 'identifier' ? p : p.childForFieldName('pattern');
                    first = pat && pat.type === 'identifier' ? pat : null;
                    break;
                }
            }
            if (first) {
                out.plugin = { start: plugin.startIndex, end: plugin.endIndex, param: first.text };
            }
        } else if (plugin.type === 'identifier') {
            // A named plugin: a same-file function composes from the index;
            // anything else is resolved by the endpoints graph.
            out.pluginName = plugin.text;
        } else if (plugin.type === 'member_expression' || plugin.type === 'call_expression') {
            out.pluginRef = true;
        }
        return (out.prefix != null || out.prefixDynamic || out.plugin || out.pluginRef || out.pluginName)
            ? out : null;
    };

    // MEDIUM-5: extract HTTP method from `fetch(url, { method: 'POST' })`
    // and similar XHR/Request-init shapes. Returns the upper-cased method
    // string or null. Looks at argument index `argIdx` (default 1, the
    // options object after the URL).
    const getOptionsMethod = (callNode, argIdx = 1) => {
        const argsNode = callNode.childForFieldName('arguments');
        if (!argsNode) return null;
        // Walk named children and pick the argIdx-th non-comment node.
        let idx = 0;
        let target = null;
        for (let i = 0; i < argsNode.namedChildCount; i++) {
            const arg = argsNode.namedChild(i);
            if (arg.type.endsWith('comment')) continue;
            if (idx === argIdx) { target = arg; break; }
            idx++;
        }
        if (!target || target.type !== 'object') return null;
        for (let i = 0; i < target.namedChildCount; i++) {
            const prop = target.namedChild(i);
            if (prop.type !== 'pair') continue;
            const keyNode = prop.childForFieldName('key');
            const valNode = prop.childForFieldName('value');
            if (!keyNode || !valNode) continue;
            // Key may be `method`, `'method'`, or `"method"`.
            let keyName = keyNode.text;
            if (keyNode.type === 'string' || keyNode.type === 'property_identifier') {
                keyName = keyName.replace(/^['"`]|['"`]$/g, '');
            }
            if (keyName !== 'method') continue;
            // Value must be a literal string. Skip variables / expressions
            // (we can't statically resolve those).
            const v = _extractStringArg(valNode);
            if (v && !v.interp && typeof v.value === 'string' && v.value.length > 0) {
                return v.value.toUpperCase();
            }
            return null;
        }
        return null;
    };

    // Helper to check if a node is a non-callable literal
    const isNonCallableInit = (node) => {
        // Primitive literals
        if (['number', 'string', 'template_string', 'true', 'false', 'null', 'regex'].includes(node.type)) {
            return true;
        }
        if (node.type === 'identifier' && node.text === 'undefined') {
            return true;
        }
        // Array literal: non-callable if no function-valued elements
        if (node.type === 'array') {
            for (let i = 0; i < node.namedChildCount; i++) {
                const el = node.namedChild(i);
                if (['function_expression', 'arrow_function', 'generator_function'].includes(el.type)) {
                    return false;
                }
            }
            return true;
        }
        // Object literal: non-callable if no function-valued properties
        if (node.type === 'object') {
            for (let i = 0; i < node.namedChildCount; i++) {
                const prop = node.namedChild(i);
                if (prop.type === 'method_definition') return false;
                if (prop.type === 'pair') {
                    const val = prop.childForFieldName('value');
                    if (val && ['function_expression', 'arrow_function', 'generator_function'].includes(val.type)) {
                        return false;
                    }
                }
            }
            return true;
        }
        return false;
    };

    // Known higher-order function methods where arguments are likely function references
    // Maps method name -> Set of argument indices that are callbacks (null = all args are callbacks)
    const HOF_METHODS = new Map([
        // Promise — all args are callbacks
        ['then', null], ['catch', null], ['finally', null],
        // Array — first arg is always the callback
        ['map', new Set([0])], ['flatMap', new Set([0])], ['filter', new Set([0])],
        ['find', new Set([0])], ['findIndex', new Set([0])],
        ['some', new Set([0])], ['every', new Set([0])],
        ['forEach', new Set([0])], ['reduce', new Set([0])], ['reduceRight', new Set([0])],
        ['sort', new Set([0])], ['toSorted', new Set([0])],
        // Event — second arg is the callback (first is event name string)
        ['addEventListener', new Set([1])], ['removeEventListener', new Set([1])],
        ['on', new Set([1])], ['once', new Set([1])], ['off', new Set([1])],
        ['addListener', new Set([1])], ['removeListener', new Set([1])],
        // Other common HOFs — all args
        ['pipe', null], ['subscribe', null], ['tap', null], ['use', null]
    ]);
    const LISTENER_POSITIONS = new Map([
        ['on', 'listener-registration-position'], ['once', 'listener-registration-position'],
        ['addEventListener', 'listener-registration-position'], ['addListener', 'listener-registration-position'],
        ['off', 'listener-removal-position'], ['removeEventListener', 'listener-removal-position'],
        ['removeListener', 'listener-removal-position'],
    ]);
    // Standalone HOFs (called as free functions, not methods)
    const HOF_FUNCTIONS = new Map([
        ['setTimeout', new Set([0])], ['setInterval', new Set([0])],
        ['setImmediate', new Set([0])], ['requestAnimationFrame', new Set([0])],
        ['queueMicrotask', new Set([0])]
    ]);
    // Identifiers that should never be treated as function references
    const SKIP_IDENTS = new Set([
        'null', 'undefined', 'true', 'false', 'this', 'super',
        'NaN', 'Infinity', 'arguments', 'globalThis', 'window', 'document',
        'module', 'exports', 'require', 'console', 'process'
    ]);

    // Helper to check if a node creates a function scope
    const isFunctionNode = (node) => {
        return ['function_declaration', 'function_expression', 'arrow_function',
                'method_definition', 'generator_function_declaration', 'generator_function'].includes(node.type);
    };

    // Helper to extract function name from a function node
    const extractFunctionName = (node) => {
        if (node.type === 'function_declaration' || node.type === 'generator_function_declaration') {
            const nameNode = node.childForFieldName('name');
            return nameNode?.text || '<anonymous>';
        }
        if (node.type === 'method_definition') {
            const nameNode = node.childForFieldName('name');
            return nameNode?.text || '<anonymous>';
        }
        if (node.type === 'function_expression' || node.type === 'generator_function') {
            const nameNode = node.childForFieldName('name');
            return nameNode?.text || '<anonymous>';
        }
        if (node.type === 'arrow_function') {
            // Arrow functions don't have names, but check parent for variable
            // assignment, through parentheses and casts (fix #434).
            let parent = node.parent;
            while (parent && JS_VALUE_WRAPPERS.has(parent.type)) parent = parent.parent;
            if (parent?.type === 'variable_declarator') {
                const nameNode = parent.childForFieldName('name');
                return nameNode?.text || '<anonymous>';
            }
            if (parent?.type === 'pair') {
                const keyNode = parent.childForFieldName('key');
                return keyNode?.text || '<anonymous>';
            }
            return '<anonymous>';
        }
        return '<anonymous>';
    };

    // Helper to get current enclosing function
    const getCurrentEnclosingFunction = () => {
        return functionStack.length > 0
            ? {
                ...functionStack[functionStack.length - 1],
                scopeChain: functionStack.map(scope => scope.startLine),
            }
            : null;
    };

    const aliasScope = (declarator) => {
        const declaration = declarator.parent;
        const lexical = declaration?.type === 'lexical_declaration';
        for (let p = declaration?.parent; p; p = p.parent) {
            if (lexical && (p.type === 'statement_block' || p.type === 'switch_body' ||
                p.type === 'for_statement' || p.type === 'for_in_statement')) return p;
            if (isFunctionNode(p) || p.type === 'program' || p.type === 'module') return p;
        }
        return tree.rootNode;
    };
    const recordAlias = (name, target, declarator) => {
        const owner = aliasScope(declarator);
        const scope = isFunctionNode(owner) ? owner.childForFieldName('body') : owner;
        if (!scope) return;
        if (!aliases.has(name)) aliases.set(name, []);
        // Repeating a var declaration without a value leaves the old
        // binding and its initializer intact.
        if (target === null && !declarator.childForFieldName('value') &&
            aliases.get(name).some(other => sameNode(other.scope, scope))) return;
        aliases.get(name).push({ target, declarator, scope });
    };
    // A loop's 'var' is hoisted to its containing function, including
    // calls after the loop. It can hide an alias even outside the loop.
    const reachesAlias = (ref, scope, name) => {
        if (!jsReachesScope(ref, scope, moduleScopes, name)) return false;
        for (const raw of escaped?.get(name) || []) {
            if (!jsReachesScope(ref, scope, moduleScopes, raw)) return false;
        }
        const vars = varBindings.get(name);
        if (vars) {
            for (let p = ref.parent; p && !sameNode(p, scope); p = p.parent) {
                if (vars.has(p.id)) return false;
            }
        }
        return true;
    };
    const resolveAlias = (name, ref) => {
        const records = aliases.get(name);
        if (!records) return;
        let best;
        for (const record of records) {
            if (record.declarator.startIndex > ref.startIndex ||
                ref.startIndex < record.scope.startIndex || ref.endIndex > record.scope.endIndex) continue;
            if (!best || record.declarator.startIndex > best.declarator.startIndex) best = record;
        }
        if (!best) return;
        // A lexical declaration, parameter, catch or loop variable can
        // mask the alias in only part of its enclosing scope. Within a
        // nested var's own block, stop at that declaration's scope.
        const { target, declarator, scope } = best;
        const block = declarator.parent?.parent;
        const localBlock = block?.type === 'statement_block' &&
            block.startIndex <= ref.startIndex && ref.endIndex <= block.endIndex;
        if (!reachesAlias(ref, localBlock ? block : scope, name)) return;
        const initializer = declarator.childForFieldName('value');
        const alternatives = Array.isArray(target);
        let visible = target != null;
        let uncertain = alternatives && (target.length < 2 || target[0] !== target[1]);
        if (visible && !uncertain && declarator.childForFieldName('name').type === 'identifier') {
            // The initializer can itself be shadowed, e.g. a function
            // parameter with the same name as an outer export.
            const token = alternatives ? initializer.childForFieldName('consequence') : initializer;
            const source = token.text;
            if (!reachesAlias(token, tree.rootNode, source)) {
                const binding = referenceScope(token, 'javascript', moduleScopes);
                if (binding.local && !binding.defRows?.length) visible = false;
                if (!binding.local || statementsDeclaring(tree.rootNode, source).length ||
                    possiblyWritten(source)) uncertain = true;
            } else if (possiblyWritten(source, { scope: tree.rootNode })) uncertain = true;
        }
        if (declarator.parent?.firstChild?.type !== 'const') {
            if (varBindings.get(name)?.get(scope.id) === null) uncertain = true;
            const writes = aliasWrites(name, best);
            if (writes) {
                const end = standaloneEnd(ref, declarator);
                if (writes.first < end) uncertain = true;
                // Keep all possible targets. The call's execution order
                // and declared type are not proved by an assignment.
                let names;
                for (const [source, at] of writes.targets) {
                    if (at >= end) continue;
                    names ||= new Set(visible ? (alternatives ? target : [target]) : []);
                    names.add(source);
                }
                if (names) return { resolvedNames: [...names], uncertain: true };
            }
        }
        if (!visible) return;
        return {
            ...(alternatives ? { resolvedNames: target } : { resolvedName: target }),
            ...(uncertain && { uncertain: true }),
        };
    };

    const _patternDeclaresName = (pattern, name) => {
        if (!pattern) return false;
        // TypeScript parameter wrappers contain both the runtime binding
        // pattern and a type annotation. Only the pattern declares names:
        // `metadata: registries.GlobalMeta` must not make the namespace
        // identifier `registries` look like a shadowing parameter.
        if (pattern.type === 'required_parameter' ||
            pattern.type === 'optional_parameter') {
            return _patternDeclaresName(
                pattern.childForFieldName('pattern') ||
                pattern.childForFieldName('name'), name);
        }
        if ((pattern.type === 'identifier' ||
            pattern.type === 'shorthand_property_identifier_pattern') &&
            pattern.text === name) return true;
        if (pattern.type === 'pair_pattern' || pattern.type === 'pair') {
            return _patternDeclaresName(pattern.childForFieldName('value'), name);
        }
        if (pattern.type === 'assignment_pattern') {
            return _patternDeclaresName(
                pattern.childForFieldName('left') || pattern.childForFieldName('pattern'), name);
        }
        for (let i = 0; i < pattern.namedChildCount; i++) {
            if (_patternDeclaresName(pattern.namedChild(i), name)) return true;
        }
        return false;
    };

    // Resolve the actual lexical declaration for an indexed receiver. Keep
    // untyped bindings too: a shadow must stop an outer annotation from
    // leaking into a nested function or block. This lookup is cached per
    // spelling and used only for bracket receivers, not every ordinary call.
    const indexedBindings = new Map();
    const indexedBinding = (name, site) => {
        if (!indexedBindings.has(name)) {
            const records = [];
            const add = (pattern, declaration, scope) => {
                if (!scope || !_patternDeclaresName(pattern, name)) return;
                records.push({ declaration, scope, type: pattern?.type === 'identifier'
                    ? declaration.childForFieldName('type') : null });
            };
            traverseTree(tree.rootNode, current => {
                if (current.type === 'variable_declarator') {
                    add(current.childForFieldName('name'), current, aliasScope(current));
                } else if (isFunctionNode(current)) {
                    const parameters = current.childForFieldName('parameters');
                    for (const parameter of parameters?.namedChildren || []) {
                        const pattern = parameter.childForFieldName('pattern') ||
                            parameter.childForFieldName('name') || parameter;
                        add(pattern, parameter, current);
                    }
                    const lone = current.childForFieldName('parameter');
                    if (lone) add(lone, lone, current);
                    const fnName = current.childForFieldName('name');
                    if (fnName?.text === name) add(fnName, current,
                        current.type === 'function_declaration' ? current.parent : current);
                } else if (current.type === 'catch_clause') {
                    add(current.childForFieldName('parameter'), current, current);
                }
                return true;
            });
            indexedBindings.set(name, records);
        }
        const matches = indexedBindings.get(name).filter(record =>
            record.scope.startIndex <= site.startIndex && record.scope.endIndex >= site.endIndex)
            .sort((a, b) => (a.scope.endIndex - a.scope.startIndex) - (b.scope.endIndex - b.scope.startIndex));
        const nearest = matches[0];
        if (!nearest || nearest.declaration.startIndex > site.startIndex ||
            (matches[1] && matches[1].scope.id === nearest.scope.id)) return null;
        return nearest;
    };
    const indexedArrayReceiver = object => {
        if (object?.type !== 'subscript_expression') return null;
        const root = object.childForFieldName('object');
        const offset = object.childForFieldName('index');
        if (root?.type !== 'identifier' || !arrayAnnotationNames.has(root.text) || !offset) return null;
        const binding = indexedBinding(root.text, object);
        const element = tsArrayElement(binding?.type);
        // A keyed container (Record / index signature) accepts any key; an
        // array index must be numeric (a string key reads a property).
        let numeric = offset.type === 'number' || !!element?.keyed;
        if (offset.type === 'identifier' && !element?.keyed) {
            const indexBinding = indexedBinding(offset.text, object);
            const annotation = indexBinding?.type?.namedChild(0);
            numeric = annotation?.type === 'predefined_type' && annotation.text === 'number';
            if (!annotation && indexBinding?.declaration.childForFieldName('value')?.type === 'number') {
                numeric = localVarTypes.get(offset.text) === 'Number';
            }
        }
        if (!numeric) return null;
        if (element && !element.qualifier) {
            for (let scope = binding.declaration.parent; scope; scope = scope.parent) {
                const parameters = scope.childForFieldName('type_parameters');
                if (parameters?.namedChildren.some(parameter =>
                    (parameter.childForFieldName('name')?.text || parameter.text) === element.type)) return null;
            }
        }
        return element && { ...element,
            evidence: { ...typeOrigin('annotation', binding.type), projection: 'array-element',
                container: root.text, elementType: element.node.text,
                index: { start: offset.startIndex, end: offset.endIndex, nodeType: offset.type } } };
    };

    // fix #203: does a declaration node declare `name` (including nested destructuring)?
    const _declaresName = (declNode, name) => {
        for (let i = 0; i < declNode.namedChildCount; i++) {
            const d = declNode.namedChild(i);
            if (d.type !== 'variable_declarator') continue;
            const nameNode = d.childForFieldName('name');
            if (_patternDeclaresName(nameNode, name)) return true;
        }
        return false;
    };
    // fix #337: a declarator initialized from require()/import() is an
    // IMPORT binding — the module's own name reaching this scope — not a
    // local shadow. `function build() { const { Foo } = require('./lib');
    // new Foo() }` resolves through import ownership exactly like the
    // top-level require the walk already exempts as the module binding
    // itself. Unwraps `await import()`, parens, and `require('./x').Foo`.
    const _isImportBindingInitializer = (value) => {
        let v = value;
        for (;;) {
            if (!v) return false;
            if (v.type === 'await_expression' || v.type === 'parenthesized_expression') {
                v = v.namedChild(0);
                continue;
            }
            if (v.type === 'member_expression' || v.type === 'subscript_expression') {
                v = v.childForFieldName('object');
                continue;
            }
            break;
        }
        if (v.type !== 'call_expression') return false;
        const fn = v.childForFieldName('function');
        return !!fn && (fn.type === 'import' || (fn.type === 'identifier' && fn.text === 'require'));
    };

    // Bare callback references need to distinguish a module-owned VALUE from
    // an unbound name. File-level import reachability cannot prove the value's
    // identity: `const app = express(); use(app)` may live in a file that also
    // imports the pinned target, but `app` is the factory result rather than a
    // direct lexical reference to that target. Keep the parser evidence exact
    // and cheap by collecting only declarations whose lexical owner is the
    // program/module root (export wrappers included).
    const moduleValueBindings = new Set();
    const collectPatternNames = (pattern) => {
        if (!pattern) return;
        if (pattern.type === 'identifier' ||
            pattern.type === 'shorthand_property_identifier_pattern') {
            moduleValueBindings.add(pattern.text);
            return;
        }
        if (pattern.type === 'pair_pattern' || pattern.type === 'pair') {
            collectPatternNames(pattern.childForFieldName('value'));
            return;
        }
        if (pattern.type === 'assignment_pattern') {
            collectPatternNames(
                pattern.childForFieldName('left') || pattern.childForFieldName('pattern'));
            return;
        }
        for (let i = 0; i < pattern.namedChildCount; i++) {
            collectPatternNames(pattern.namedChild(i));
        }
    };
    const collectModuleDeclaration = (statement) => {
        let declaration = statement;
        if (statement.type === 'export_statement') {
            declaration = null;
            for (let i = 0; i < statement.namedChildCount; i++) {
                const child = statement.namedChild(i);
                if (child.type === 'lexical_declaration' || child.type === 'variable_declaration') {
                    declaration = child;
                    break;
                }
            }
        }
        if (!declaration ||
            (declaration.type !== 'lexical_declaration' &&
                declaration.type !== 'variable_declaration')) return;
        for (let i = 0; i < declaration.namedChildCount; i++) {
            const declarator = declaration.namedChild(i);
            if (declarator.type === 'variable_declarator') {
                collectPatternNames(declarator.childForFieldName('name'));
            }
        }
    };
    for (let i = 0; i < tree.rootNode.namedChildCount; i++) {
        collectModuleDeclaration(tree.rootNode.namedChild(i));
    }

    // fix #203: is a bare-identifier function REFERENCE shadowed by a
    // let/const/var local, for/catch binding, or inner-arrow param in an
    // enclosing lexical scope? Block-accurate, declaration-before-use.
    // The enclosing SYMBOL's params are checked at query time in
    // findCallers — let locals and non-symbol arrow params are only
    // visible here. Module-level (program) declarations are NOT shadows:
    // that's the module binding itself, owned by binding resolution.
    // Returns the 1-based line of the shadowing declaration statement, -1
    // for a parameter / catch / loop binding (never an indexed definition),
    // 0 when the name is not shadowed. The declaration line lets the query
    // tell a shadow that IS the pinned definition (declared in any
    // enclosing function of the reference, fix #397) from an unrelated
    // local. Statement lists read their memoized binding tables: hoisted
    // function/class declarations shadow anywhere in the block, lexical and
    // var declarations from their statement on; a declarator initialized
    // from require()/import() is the module's binding, not a shadow (#337).
    // The innermost binding scope containing the reference: a hoisted
    // function/class declaration anywhere in its block, a lexical or var
    // declaration from its statement on, a parameter / catch / loop binding
    // anywhere in its function or statement.
    const shadowingLineOf = (refNode, name) => {
        const scopes = bindingScopes.get(name);
        if (!scopes) return 0;
        const at = refNode.startIndex;
        let best = null;
        for (const scope of scopes) {
            if (at < scope.start || at >= scope.end) continue;
            if (scope.declStart != null && scope.declStart >= at) continue;
            if (!best || scope.end - scope.start < best.end - best.start) best = scope;
        }
        return best ? best.line : 0;
    };
    const isShadowedByLocal = (refNode, name) => shadowingLineOf(refNode, name) !== 0;
    // `localShadow` holds the shadowing declaration's line (-1 for a
    // parameter / catch / loop binding): truthy like the other languages'
    // `true`, and the query compares the line with the pinned definition.
    const localShadowFields = (refNode, name) => {
        const line = shadowingLineOf(refNode, name);
        return line !== 0 ? { localShadow: line } : null;
    };

    // The aliased member expression when `refNode` names a live one-hop
    // const alias: inside the declaring block, after the declaration, and
    // not shadowed by a parameter or declaration in between (fix #381).
    const localFieldAliasAt = (refNode) => {
        const alias = localFieldAliases.get(refNode.text);
        if (!alias || refNode.startIndex < alias.node.endIndex ||
            refNode.startIndex < alias.scope.startIndex ||
            refNode.endIndex > alias.scope.endIndex) return null;
        const name = refNode.text;
        for (let p = refNode.parent; p && p.id !== alias.scope.id; p = p.parent) {
            if (p.type === 'statement_block') {
                for (let i = 0; i < p.namedChildCount; i++) {
                    const stmt = p.namedChild(i);
                    if ((stmt.type === 'lexical_declaration' || stmt.type === 'variable_declaration') &&
                        _declaresName(stmt, name)) return null;
                    if ((stmt.type === 'function_declaration' || stmt.type === 'class_declaration' ||
                        stmt.type === 'generator_function_declaration') &&
                        stmt.childForFieldName('name')?.text === name) return null;
                }
            } else if (p.type === 'for_statement' || p.type === 'for_in_statement') {
                const left = p.childForFieldName('initializer') || p.childForFieldName('left');
                if (left && (_patternDeclaresName(left, name) ||
                    ((left.type === 'lexical_declaration' || left.type === 'variable_declaration') &&
                        _declaresName(left, name)))) return null;
            } else if (p.type === 'catch_clause') {
                if (_patternDeclaresName(p.childForFieldName('parameter'), name)) return null;
            } else if (isFunctionNode(p)) {
                const params = p.childForFieldName('parameters') || p.childForFieldName('parameter');
                if (params && (_patternDeclaresName(params, name) ||
                    params.namedChildren.some(prm => _patternDeclaresName(prm, name)))) return null;
            }
        }
        return alias.node;
    };

    // Passing ns.f as a callback or invoking ns.f.call must use the same
    // namespace binding as ns.f(). A same-spelled local or type import
    // cannot borrow module evidence merely because the file imports ns.
    const referenceReceiverFacts = (node, key) => {
        if (node?.type !== 'identifier' || !importAliases.has(node.text)) return null;
        const alias = receiverAliasAt(node, key);
        if (alias === 'local') return { receiverLocalBinding: true };
        return alias === 'module' && !localVarTypes.has(node.text) ? { receiverIsModule: true } : null;
    };

    // Receiver facts of a member access `objNode.propName` (the receiver
    // half of a method-call record). Shared by method calls and by bare
    // calls of names destructured from an object (fix #397), which read the
    // member of the destructuring source.
    const memberReceiverFacts = (objNode, propName) => {
        // Extract receiver: handles identifiers (obj), this, super
        let receiver = undefined;
        // fix #381: `c.load()` after `const c = this.config`
        // receives exactly like `this.config.load()` while the
        // const is the binding in scope.
        const aliasedReceiver = objNode?.type === 'identifier' &&
            !localVarTypes.has(objNode.text)
            ? localFieldAliasAt(objNode) : null;
        if (aliasedReceiver) objNode = aliasedReceiver;
        if (objNode) {
            if (objNode.type === 'identifier' || objNode.type === 'this' || objNode.type === 'super') {
                receiver = objNode.text;
            }
        }
        // One-hop field receiver (fix #219 — #202's shape for
        // structural): this._map.has(x) / def.cache.get(k) —
        // receiverRoot/Field let findCallers hop to the
        // field's DECLARED type annotation. `this`-rooted hops
        // resolve their root type query-side (the enclosing
        // class); identifier roots type from local annotations.
        let receiverRoot, receiverFieldName, receiverRootType, receiverBindingNode;
        let receiverDeepPath = false;
        if (receiver && objNode?.type === 'identifier') receiverBindingNode = objNode;
        if (!receiver && objNode && objNode.type === 'member_expression') {
            const rootNode = objNode.childForFieldName('object');
            const fldNode = objNode.childForFieldName('property');
            if (fldNode && rootNode &&
                (rootNode.type === 'identifier' || rootNode.type === 'this')) {
                receiverRoot = rootNode.text;
                receiverBindingNode = rootNode.type === 'identifier' ? rootNode : undefined;
                receiverFieldName = fldNode.text;
                if (rootNode.type === 'identifier') {
                    receiverRootType = localVarTypes.get(rootNode.text);
                    if (!receiverRootType && hasTypeAnnotations && !escaped && fieldLocals.has(rootNode.text)) {
                        typedLocal ||= require('./typescript-fields').fieldLocalResolver(tree.rootNode,
                            { declarationVisibleAt, isFunctionNode, scopes: moduleScopes });
                        receiverRootType = typedLocal(rootNode);
                    }
                }
            } else {
                // Preserve unresolved deeper member chains
                // (`client.req.query()`). Their terminal name
                // must not borrow a same-file method binding
                // while the root object's type is unknown.
                receiverDeepPath = true;
            }
        }
        // Chained receiver (fix #219): the receiver IS a call —
        // parseAsync(args).catch(...) — record the producer so
        // findCallers can type the receiver from its declared
        // return annotation (Promise<...> → Promise).
        let receiverCall, receiverCallIsMethod, receiverCallAwaited, receiverCallLine;
        let receiverCallStart, receiverCallEnd;
        {
            let recvNode = objNode;
            if (recvNode && recvNode.type === 'parenthesized_expression') {
                recvNode = recvNode.namedChild(0);
            }
            if (recvNode && recvNode.type === 'await_expression') {
                receiverCallAwaited = true;
                recvNode = recvNode.namedChild(0);
            }
            if (recvNode && recvNode.type === 'call_expression') {
                const prodFunc = recvNode.childForFieldName('function');
                if (prodFunc?.type === 'identifier') {
                    receiverCall = prodFunc.text;
                    // Producer link (fix #258): plain-call
                    // records carry the call node's start line
                    receiverCallLine = recvNode.startPosition.row + 1;
                    receiverCallStart = recvNode.startIndex;
                    receiverCallEnd = recvNode.endIndex;
                } else if (prodFunc?.type === 'member_expression') {
                    const prodProp = prodFunc.childForFieldName('property');
                    if (prodProp) {
                        receiverCall = prodProp.text;
                        receiverCallIsMethod = true;
                        // Method records report the property
                        // node's own line
                        receiverCallLine = prodProp.startPosition.row + 1;
                        receiverCallStart = recvNode.startIndex;
                        receiverCallEnd = recvNode.endIndex;
                    }
                }
            }
            if (!receiverCall) receiverCallAwaited = undefined;
        }
        // Literal receivers carry their builtin type: [].map() can
        // never be a project class method
        // A freshly constructed receiver has an exact runtime
        // type as well: new Service().start(). Recording it here
        // avoids treating the call as an untyped method dispatch.
        const constructedReceiverType = objNode?.type === 'new_expression'
            ? jsConstructorTypeName(objNode.childForFieldName('constructor'))
            : undefined;
        const constructedReceiverQualifier = objNode?.type === 'new_expression'
            ? jsConstructorTypeQualifier(objNode.childForFieldName('constructor'))
            : undefined;
        const indexedReceiver = indexedArrayReceiver(objNode);
        const receiverType = indexedReceiver?.type || (receiver
            ? localVarTypes.get(receiver)
            : (constructedReceiverType ||
                (objNode ? JS_LITERAL_RECEIVER_TYPES[objNode.type] : undefined)));
        const receiverModuleSpecifier = jsLiteralRequireModule(objNode);
        const alias = receiverAliasAt(receiverBindingNode, receiverFieldName || propName);
        const receiverIsModule = !!receiverModuleSpecifier ||
            (receiver && alias === 'module' && !localVarTypes.has(receiver));
        const receiverModuleComposition = receiver &&
            !unsafeModuleCompositions.has(receiver)
            ? moduleCompositions.get(receiver) : undefined;
        return {
            receiver,
            ...(receiverType && { receiverType,
                ...(indexedReceiver ? { receiverTypeSource: 'annotation',
                    receiverTypeEvidence: indexedReceiver.evidence }
                    : receiver ? localVarTypes.fields(receiver, receiverType) : {
                    receiverTypeSource: constructedReceiverType ? 'constructor' : 'literal',
                    receiverTypeEvidence: typeOrigin(constructedReceiverType ? 'constructor' : 'literal', objNode),
                }),
            }),
            ...((indexedReceiver?.qualifier || constructedReceiverQualifier ||
                (receiver && localVarTypeQualifiers.get(receiver))) && {
                receiverTypeQualifier: indexedReceiver?.qualifier || constructedReceiverQualifier ||
                    localVarTypeQualifiers.get(receiver),
            }),
            ...(receiverIsModule && { receiverIsModule: true }),
            ...(receiverModuleSpecifier && { receiverModuleSpecifier }),
            ...(receiverModuleComposition && {
                receiverModuleComposition,
            }),
            ...(receiver && (alias === 'written' || assignedMembers.has(`${receiver}.${propName}`)) && {
                receiverMemberAssigned: true,
            }),
            ...(receiverBindingNode && (alias === 'local' || alias === 'written' ||
                (!alias && isShadowedByLocal(receiverBindingNode, receiverBindingNode.text))) &&
                { receiverLocalBinding: true }),
            ...(receiverFieldName && { receiverRoot, receiverField: receiverFieldName }),
            ...(receiverFieldName && receiverRootType && { receiverRootType }),
            ...(receiverDeepPath && { receiverDeepPath: true }),
            ...(receiverCall && { receiverCall }),
            ...(receiverCallIsMethod && { receiverCallIsMethod: true }),
            ...(receiverCallAwaited && { receiverCallAwaited: true }),
            ...(receiverCallLine && { receiverCallLine }),
            ...(receiverCallStart != null && { receiverCallStart }),
            ...(receiverCallEnd != null && { receiverCallEnd }),
        };
    };

    // Destructured member bindings (fix #397, immer-measured: `const {
    // produce } = createPatchedImmer()` then `produce(...)` lost every
    // caller). An object-pattern binding holds the MEMBER of its source
    // object: `const { run } = make(); run()` reads `make().run`, so the bare
    // call is that member access. Names some object pattern binds, so the
    // lexical lookup below runs only for them.
    // The node declaring `name` in a declaration / parameter pattern.
    const patternBindingNode = (pattern, name) => {
        if (!pattern) return null;
        if (pattern.type === 'required_parameter' || pattern.type === 'optional_parameter') {
            return patternBindingNode(pattern.childForFieldName('pattern') ||
                pattern.childForFieldName('name'), name);
        }
        if (pattern.type === 'identifier' || pattern.type === 'shorthand_property_identifier_pattern') {
            return pattern.text === name ? pattern : null;
        }
        if (pattern.type === 'pair_pattern' || pattern.type === 'pair') {
            return patternBindingNode(pattern.childForFieldName('value'), name);
        }
        if (pattern.type === 'assignment_pattern' || pattern.type === 'object_assignment_pattern') {
            return patternBindingNode(pattern.childForFieldName('left') ||
                pattern.childForFieldName('pattern'), name);
        }
        if (pattern.type === 'type_annotation' || pattern.type === 'predefined_type') return null;
        for (let i = 0; i < pattern.namedChildCount; i++) {
            const found = patternBindingNode(pattern.namedChild(i), name);
            if (found) return found;
        }
        return null;
    };
    const declarationBindingNode = (declaration, name) => {
        for (let i = 0; i < declaration.namedChildCount; i++) {
            const declarator = declaration.namedChild(i);
            if (declarator.type !== 'variable_declarator') continue;
            const found = patternBindingNode(declarator.childForFieldName('name'), name);
            if (found) return found;
        }
        return null;
    };
    // Multiple calls in a block share its declaration inventory. Index
    // potential bindings once, then apply the same hoisting and pattern
    // checks at each reference. Keep declaration order for repeated names.
    const scopeBindings = new Map();
    const statementsDeclaring = (scope, name) => {
        let bindings = scopeBindings.get(scope.id);
        if (!bindings) {
            bindings = new Map();
            const add = (key, declaration) => {
                let list = bindings.get(key);
                if (!list) bindings.set(key, list = []);
                if (!sameNode(list.at(-1), declaration)) list.push(declaration);
            };
            for (let stmt of scope.namedChildren) {
                if (stmt.type === 'export_statement') {
                    stmt = stmt.childForFieldName('declaration') || stmt.namedChild(0);
                    if (!stmt) continue;
                }
                if (stmt.type === 'function_declaration' || stmt.type === 'generator_function_declaration' ||
                    stmt.type === 'class_declaration') {
                    const key = stmt.childForFieldName('name');
                    if (key) add(key.text, stmt);
                } else if (stmt.type === 'import_statement' && scope.type === 'program') {
                    const clause = stmt.namedChildren.find(c => c.type === 'import_clause');
                    for (const id of clause?.descendantsOfType('identifier') || []) add(id.text, stmt);
                } else if (stmt.type === 'lexical_declaration' || stmt.type === 'variable_declaration') {
                    const names = [];
                    for (const d of stmt.namedChildren) {
                        if (d.type === 'variable_declarator') collectBoundPatternNames(d.childForFieldName('name'), names);
                    }
                    for (const key of names) add(key, stmt);
                }
            }
            scopeBindings.set(scope.id, bindings);
        }
        return bindings.get(name) || [];
    };

    // The innermost lexical binding of `name` visible at `refNode`: the
    // declaring identifier / shorthand pattern node, or a marker for a
    // binding that is not a variable pattern (function, class, import,
    // named function expression). Within the declaring block a let/const
    // must precede the reference; from a nested function any position of
    // the block counts (the closure runs after the block is initialized).
    const innermostBinding = (refNode, name) => {
        let crossedFunction = false;
        for (let p = refNode.parent; p; p = p.parent) {
            if (p.type === 'statement_block' || p.type === 'program') {
                for (const stmt of statementsDeclaring(p, name)) {
                    if (stmt.type !== 'lexical_declaration' && stmt.type !== 'variable_declaration') {
                        return stmt.type === 'class_declaration' ? { other: true, classNode: stmt } : { other: true };
                    }
                    if (!crossedFunction && stmt.startIndex >= refNode.startIndex) continue;
                    const found = declarationBindingNode(stmt, name);
                    if (found) return { node: found };
                }
            } else if (p.type === 'for_statement') {
                const init = p.childForFieldName('initializer');
                if (init && (init.type === 'lexical_declaration' || init.type === 'variable_declaration')) {
                    const found = declarationBindingNode(init, name);
                    if (found) return { node: found };
                }
            } else if (p.type === 'for_in_statement') {
                const left = p.childForFieldName('left');
                const found = left && (patternBindingNode(left, name) ||
                    ((left.type === 'lexical_declaration' || left.type === 'variable_declaration')
                        ? declarationBindingNode(left, name) : null));
                if (found) return { node: found };
            } else if (p.type === 'catch_clause') {
                const found = patternBindingNode(p.childForFieldName('parameter'), name);
                if (found) return { node: found };
            } else if (isFunctionNode(p)) {
                const params = p.childForFieldName('parameters') || p.childForFieldName('parameter');
                const found = params && patternBindingNode(params, name);
                if (found) return { node: found };
                if ((p.type === 'function_expression' || p.type === 'function') &&
                    p.childForFieldName('name')?.text === name) return { other: true };
                crossedFunction = true;
            } else if (p.type === 'class' && p.childForFieldName('name')?.text === name) {
                return { other: true };
            }
        }
        return null;
    };
    // A project method named call/apply/bind takes ordinary arguments. Use
    // this interpretation only when the exact slot has a local definition.
    // Unknown and callable receivers keep the Function.prototype path.
    let indirectMembers;
    // A field may have been replaced through any alias. Keep the
    // Function.prototype interpretation if the file writes that member,
    // a dynamic member, or the method on the contained object.
    const adapterFieldWritten = (field, key) => {
        if (!indirectMembers.written) {
            const written = new Set();
            for (const write of writes) {
                const target = write.childForFieldName('left') || write.childForFieldName('argument');
                if (!target || target.type === 'identifier') continue;
                for (const member of target.descendantsOfType(['member_expression', 'subscript_expression'])) {
                    written.add(jsMemberName(member) ?? null);
                }
            }
            const changes = hasRequire ? mutations
                : intrinsics.map(node => jsIntrinsicMutation(node, moduleScopes, escaped)).filter(Boolean);
            for (const { call, method } of changes) {
                const args = call.childForFieldName('arguments')?.namedChildren.filter(n => n.type !== 'comment');
                if (!args?.length || unwrapValueExpression(args[0], true)?.type === 'object') continue;
                forEachIntrinsicMember(method, args, name => written.add(name ?? null));
            }
            for (const node of tree.rootNode.descendantsOfType(['call_expression', 'with_statement'])) {
                const fn = unwrapValueExpression(node.childForFieldName('function'), true);
                if (node.type === 'with_statement' || fn?.type === 'identifier' && decodeJsSpelling(fn.text, false) === 'eval' ||
                    decodeJsSpelling(jsMemberName(fn), false) === 'setPrototypeOf') {
                    written.add(null);
                    break;
                }
            }
            indirectMembers.written = written;
        }
        const written = indirectMembers.written;
        return written.has(null) || written.has('__proto__') || written.has(field) || written.has(key);
    };
    let constructedAdapters;
    // Keep an ordinary method interpretation alongside the existing
    // Function.prototype record. Only the project can inspect the export.
    const adapterImport = (type, key) => {
        if (!type || tree.rootNode.hasError || escaped) return null;
        const qualified = type.type === 'member_expression';
        const ref = qualified ? type.childForFieldName('object') : type;
        if (ref?.type !== 'identifier' || !importAliases.has(ref.text) || indirectMembers.ambiguous.has(ref.text) ||
            mutatedObjectRoots.has(ref.text)) return null;
        const binding = receiverBindingAt(ref, ref.text);
        const spec = binding?.spec;
        if (!spec || (spec.type === 'namespace_import') !== qualified ||
            hasTypeKeyword(spec) || hasTypeKeyword(binding.statement)) return null;
        const source = literalLoadSpecifier(binding.statement.childForFieldName('source'));
        const name = qualified ? type.childForFieldName('property')?.text
            : spec.type === 'identifier' ? 'default' : spec.childForFieldName('name')?.text;
        if (!source || !name || adapterFieldWritten('prototype', key)) return null;
        return { source, name };
    };
    const hasDeclaredMethod = (obj, key, imported) => {
        if (!indirectMembers) {
            const slots = new Set(), classes = new Set(), ambiguous = new Set();
            for (const n of tree.rootNode.descendantsOfType([
                'class_declaration', 'class', 'abstract_class_declaration', 'enum_declaration',
                'type_parameter', 'type_alias_declaration', 'interface_declaration',
                'method_definition', 'field_definition', 'public_field_definition', 'pair',
            ])) {
                if (['method_definition', 'field_definition', 'public_field_definition', 'pair'].includes(n.type)) {
                    const prop = n.childForFieldName('name') || n.childForFieldName('property') || n.childForFieldName('key');
                    if (prop && ['call', 'apply', 'bind'].includes(prop.text)) slots.add(prop.text);
                } else {
                    const name = n.childForFieldName('name')?.text;
                    if (n.type !== 'class_declaration' || classes.has(name)) ambiguous.add(name);
                    classes.add(name);
                }
            }
            // The lexical lookup uses raw names. An escaped spelling can
            // shadow a class, receiver or member with the same decoded name.
            if (slots.size && code.includes('\\u')) {
                for (const n of tree.rootNode.descendantsOfType([
                    'identifier', 'type_identifier', 'property_identifier', 'shorthand_property_identifier_pattern',
                ])) {
                    if (n.text.includes('\\')) ambiguous.add(decodeJsSpelling(n.text, false));
                }
            }
            indirectMembers = { slots, ambiguous };
        }
        if (indirectMembers.ambiguous.has(key)) return false;
        if (!indirectMembers.slots.has(key) && (!imported || !importAliases.size ||
            obj.type === 'identifier' && !localVarTypes.has(obj.text) && !localFieldAliases.has(obj.text))) return false;
        const isStatic = member => member.children.some(c => c.type === 'static');
        const ownerOf = name => name && innermostBinding(name, name.text)?.classNode;
        const baseOf = owner => {
            const heritage = owner.namedChildren.find(n => n.type === 'class_heritage')?.firstNamedChild;
            const parent = heritage?.type === 'extends_clause' ? heritage.childForFieldName('value') : heritage;
            return parent?.type === 'identifier' && ownerOf(parent);
        };
        let owner, field, staticCall = false;
        // Match the one-field receiver shape used by ordinary methods.
        // A method value such as h.bind in h.bind.call(...) is not a
        // class-valued field, so it still uses the adapter path below.
        if (obj.type === 'identifier' && !localVarTypes.has(obj.text)) {
            const alias = localFieldAliasAt(obj);
            if (alias && sameNode(innermostBinding(obj, obj.text)?.node?.parent?.childForFieldName('value'), alias)) {
                obj = alias;
            }
        }
        if (obj.type === 'member_expression') {
            field = obj.childForFieldName('property')?.text;
            obj = obj.childForFieldName('object');
            if (!field || !['this', 'identifier'].includes(obj?.type) ||
                indirectMembers.ambiguous.has(field) || adapterFieldWritten(field, key)) return false;
        }
        if (obj.type === 'this' || obj.type === 'super') {
            let member = obj.parent;
            while (member && (!isFunctionNode(member) || member.type === 'arrow_function')) member = member.parent;
            if (member?.type !== 'method_definition') return false;
            staticCall = isStatic(member);
            owner = member.parent.type === 'object' ? member.parent : member.parent.parent;
            if (obj.type === 'super') owner = baseOf(owner);
        } else if (obj.type === 'new_expression') {
            const ctor = obj.childForFieldName('constructor');
            owner = ctor?.type === 'identifier' && ownerOf(ctor);
            if (!owner) imported?.(adapterImport(ctor, key));
        } else if (obj.type === 'identifier') {
            if (mutatedObjectRoots.has(obj.text) || indirectMembers.ambiguous.has(obj.text)) return false;
            const binding = innermostBinding(obj, obj.text);
            if (binding?.classNode) {
                owner = binding.classNode;
                staticCall = true;
            } else {
                const decl = binding?.node?.parent;
                if (!['variable_declarator', 'required_parameter', 'optional_parameter'].includes(decl?.type) ||
                    (decl.parent?.firstChild?.type !== 'const' && possiblyWritten(obj.text))) return false;
                const init = decl.childForFieldName('value');
                if (init?.type === 'object') owner = init;
                else {
                    const annotation = decl.childForFieldName('type')?.firstNamedChild;
                    const ctor = init?.type === 'new_expression' && init.childForFieldName('constructor');
                    const type = annotation || ctor;
                    if (!type) return false;
                    const simple = type.type === 'member_expression' ? jsConstructorTypeName(type) : type.text;
                    if (simple !== localVarTypes.get(obj.text)) return false;
                    owner = type.type !== 'member_expression' && ownerOf(type);
                    if (!owner && !field && decl.type === 'variable_declarator' && ctor &&
                        (!annotation || annotation.text === ctor.text)) {
                        imported?.(adapterImport(ctor, key));
                    }
                }
            }
        }
        const throughField = !!field;
        const visited = new Set();
        while (owner && !visited.has(owner.id)) {
            const name = owner.childForFieldName('name')?.text;
            if (name && (indirectMembers.ambiguous.has(name) || mutatedObjectRoots.has(name))) return false;
            if (throughField && (owner.childForFieldName('decorator') ||
                owner.parent?.type === 'export_statement' && owner.parent.childForFieldName('decorator'))) return false;
            visited.add(owner.id);
            const body = owner.type === 'object' ? owner : owner.childForFieldName('body');
            let slot;
            for (const member of body?.namedChildren || []) {
                const prop = member.childForFieldName('name') || member.childForFieldName('property') || member.childForFieldName('key');
                if (member.type === 'spread_element' || prop?.type === 'computed_property_name') return false;
                if (prop?.text === 'constructor' && member.descendantsOfType('return_statement').length) return false;
                if (throughField) {
                    if (prop?.type === 'string' && classMethodName(prop) === (field || key)) return false;
                    if (prop?.text === 'constructor' && member.childForFieldName('parameters')?.namedChildren.some(p =>
                        p.childForFieldName('pattern')?.text === (field || key) &&
                        p.children.some(c => c.type === 'accessibility_modifier' || c.type === 'readonly'))) return false;
                }
                if (prop?.text !== (field || key) || isStatic(member) !== staticCall) continue;
                if (slot || member.children.some(c => c.type === 'get' || c.type === 'set')) return false;
                if (throughField && (member.previousNamedSibling?.type === 'decorator' || member.childForFieldName('decorator'))) return false;
                slot = member;
            }
            if (slot && field) {
                if (!['field_definition', 'public_field_definition'].includes(slot.type)) return false;
                const type = slot.childForFieldName('type')?.firstNamedChild;
                const init = unwrapInitializer(slot.childForFieldName('value'));
                const ctor = init?.type === 'new_expression' && init.childForFieldName('constructor');
                if (type && type.type !== 'type_identifier' || init && ctor?.type !== 'identifier' ||
                    type && ctor && type.text !== ctor.text) return false;
                owner = ownerOf(type || ctor);
                if (!owner) imported?.(adapterImport(ctor, key));
                field = undefined;
                staticCall = false;
                visited.clear();
                continue;
            }
            if (slot) return slot.type === 'method_definition' || FUNCTION_NODE_TYPES.has(slot.childForFieldName('value')?.type);
            owner = baseOf(owner);
        }
        return false;
    };

    // A later standalone assignment cannot affect an earlier standalone
    // invocation in the very block that declared the alias. A closure may
    // run later and a loop may revisit the same site, so use no source
    // order proof across these boundaries.
    const standaloneEnd = (ref, declarator) => {
        const callee = ref.parent?.type === 'member_expression' || ref.parent?.type === 'subscript_expression'
            ? ref.parent : ref;
        const statement = callee.parent?.parent;
        const block = statement?.parent;
        return statement?.type === 'expression_statement' && sameNode(block, declarator.parent?.parent) &&
            (block.type === 'program' || block.type === 'statement_block' && isFunctionNode(block.parent))
            ? statement.endIndex : Infinity;
    };
    // Index possible assignments lazily and ignore proven unrelated
    // writes to another binding of the same name.
    let writtenNames;
    const writesOf = name => {
        if (!writtenNames) {
            writtenNames = new Map();
            for (const write of writes) {
                const lhs = write.childForFieldName('left') || write.childForFieldName('argument');
                const target = unwrapValueExpression(lhs, true);
                if (target?.type === 'identifier' || target?.type.endsWith('_pattern')) {
                    const tokens = [];
                    collectBoundPatternNames(target, tokens, true);
                    for (const token of tokens) {
                        const key = decodeJsSpelling(token.text, false);
                        let list = writtenNames.get(key);
                        if (!list) writtenNames.set(key, list = []);
                        list.push({ token, write });
                    }
                }
            }
        }
        return writtenNames.get(name);
    };
    const affectsAlias = (name, { token }, binding) =>
        token.startIndex >= binding.scope.startIndex && token.endIndex <= binding.scope.endIndex &&
        (reachesAlias(token, binding.scope, name) || referenceScope(token, 'javascript', moduleScopes) === 'unknown');
    const possiblyWritten = (name, binding) => {
        const list = writesOf(name);
        return !!list && (!binding || list.some(entry => affectsAlias(name, entry, binding)));
    };
    const assignedTargets = ({ token, write }, name, scope) => {
        if (write.type !== 'assignment_expression' && !(write.type === 'augmented_assignment_expression' &&
            ['&&=', '||=', '??='].includes(write.childForFieldName('operator')?.type))) return [];
        const left = unwrapValueExpression(write.childForFieldName('left'), true);
        if (!sameNode(token, left) || !reachesAlias(token, scope, name)) return [];
        const right = unwrapValueExpression(write.childForFieldName('right'), true);
        const choices = right?.type === 'ternary_expression'
            ? [right.childForFieldName('consequence'), right.childForFieldName('alternative')] : [right];
        const targets = [];
        for (const choice of choices) {
            const value = unwrapValueExpression(choice, true);
            if (value?.type !== 'identifier') continue;
            const source = decodeJsSpelling(value.text, false);
            if (!source || source === name || !reachesAlias(value, tree.rootNode, source)) continue;
            targets.push(source);
        }
        return targets;
    };

    // Summarize writes once per binding. Repeated assignments of the
    // same function must not revisit every write for every invocation.
    const aliasWrites = (name, binding) => {
        const list = writesOf(name);
        if (!list) return null;
        if (binding.writes) return binding.writes;
        const summary = binding.writes = { first: Infinity, targets: new Map() };
        for (const entry of list) {
            if (!affectsAlias(name, entry, binding)) continue;
            const { write } = entry;
            // Only a direct statement in the declaration's block can
            // be ruled out by the call's position. Otherwise include it.
            const at = write.parent?.type === 'expression_statement' &&
                sameNode(write.parent.parent, binding.declarator.parent?.parent) ? write.startIndex : -1;
            summary.first = Math.min(summary.first, at);
            for (const source of assignedTargets(entry, name, binding.scope)) {
                if (at < (summary.targets.get(source) ?? Infinity)) summary.targets.set(source, at);
            }
        }
        return summary;
    };

    // The destructuring that binds `name` at `refNode`, when the innermost
    // binding is an object-pattern property whose source is not an import
    // (`const { f } = require('./m')` stays an import binding): the property
    // key, its position, and the receiver facts of the source object read as
    // `source.key`. A parameter pattern's source is the argument (typed by a
    // plain TS annotation when present); nested patterns, loop and catch
    // bindings and defaulted properties have an unknown source.
    const destructuredBindingOf = (refNode, name, indirect = false) => {
        if (!destructuredNames.has(name)) return null;
        const binding = innermostBinding(refNode, name);
        const node = binding?.node;
        if (!node) return null;
        let keyNode = null;
        let shorthand = false;
        let hasDefault = false;
        let property = node;
        if (node.type === 'shorthand_property_identifier_pattern') {
            keyNode = node;
            shorthand = true;
            if (node.parent?.type === 'object_assignment_pattern') {
                hasDefault = true;
                property = node.parent;
            }
        } else if (node.type === 'identifier') {
            let holder = node.parent;
            if (holder?.type === 'assignment_pattern' &&
                sameNode(holder.childForFieldName('left'), node)) {
                hasDefault = true;
                holder = holder.parent;
            }
            if (holder?.type !== 'pair_pattern') return null;
            const key = holder.childForFieldName('key');
            if (!key || (key.type !== 'property_identifier' && key.type !== 'identifier')) return null;
            keyNode = key;
            property = holder;
        }
        const pattern = property.parent;
        if (!keyNode || pattern?.type !== 'object_pattern') return null;
        let holder = pattern.parent;
        let facts = null;
        let sourceKind = 'unknown';
        if (holder?.type === 'variable_declarator' &&
            sameNode(holder.childForFieldName('name'), pattern)) {
            const value = holder.childForFieldName('value');
            if (!value || _isImportBindingInitializer(value)) return null;
            if (!hasDefault) {
                facts = memberReceiverFacts(value, keyNode.text);
                sourceKind = 'value';
            }
        } else {
            let typeNode = null;
            if (holder?.type === 'assignment_pattern' && sameNode(holder.childForFieldName('left'), pattern)) {
                holder = holder.parent;
            }
            if (holder?.type === 'required_parameter' || holder?.type === 'optional_parameter') {
                typeNode = holder.childForFieldName('type');
                holder = holder.parent;
            }
            if (holder?.type === 'formal_parameters') {
                sourceKind = 'parameter';
                const written = typeNode?.namedChild(0);
                if (!hasDefault && written?.type === 'type_identifier') {
                    facts = { receiverType: written.text, receiverTypeSource: 'annotation',
                        receiverTypeEvidence: typeOrigin('annotation', written) };
                }
            }
        }
        if (indirect && facts && (holder?.type !== 'variable_declarator' ||
            holder.parent?.child(0)?.type !== 'const') && possiblyWritten(name)) {
            facts = null;
            sourceKind = 'unknown';
        }
        return {
            key: keyNode.text,
            line: keyNode.startPosition.row + 1,
            column: keyNode.startPosition.column,
            ...(shorthand && { shorthand: true }),
            source: sourceKind,
            receiver: facts || { receiverDeepPath: true },
        };
    };
    // A method taken as a value (fix #397, immer-measured: `export const
    // produce = immer.produce`): a paren-less member access stored by a
    // declaration or assignment names the member exactly like a call on the
    // same receiver. Recorded when the receiver has typing evidence (a typed
    // local or `this`); an untyped `a.b` read stays a plain reference, since
    // most such reads are data.
    const memberValueReference = (valueNode) => {
        let value = valueNode;
        while (value && (value.type === 'parenthesized_expression' || value.type === 'as_expression' ||
            value.type === 'satisfies_expression' || value.type === 'non_null_expression')) {
            value = value.namedChild(0);
        }
        if (value?.type !== 'member_expression') return;
        const prop = value.childForFieldName('property');
        const obj = value.childForFieldName('object');
        if (prop?.type !== 'property_identifier' || !obj ||
            (obj.type !== 'identifier' && obj.type !== 'this') || SKIP_IDENTS.has(prop.text)) return;
        const facts = memberReceiverFacts(obj, prop.text);
        if (!facts.receiverType && facts.receiver !== 'this') return;
        calls.push({
            name: prop.text,
            line: prop.startPosition.row + 1,
            column: prop.startPosition.column,
            isMethod: true,
            ...facts,
            isFunctionReference: true,
            memberValue: true,
            enclosingFunction: getCurrentEnclosingFunction(),
        });
    };
    // A method overwritten on a typed receiver (fix #423, commander tests:
    // `cmd.copyInheritedSettings = mock` with `cmd = new Command()`): the
    // written member names the method exactly like a stored read, and a
    // rename that leaves it assigns another property. Only values that can
    // hold a callable record a reference; a data write (`x.count = 0`)
    // records nothing, and `this` members are read by their own pass.
    const CALLABLE_VALUE_TYPES = new Set(['identifier', 'member_expression', 'arrow_function',
        'function_expression', 'function', 'call_expression', 'conditional_expression']);
    const memberWriteReference = (leftNode, rightNode) => {
        if (leftNode?.type !== 'member_expression') return;
        const prop = leftNode.childForFieldName('property');
        const obj = leftNode.childForFieldName('object');
        if (prop?.type !== 'property_identifier' || obj?.type !== 'identifier' || SKIP_IDENTS.has(prop.text)) return;
        let value = rightNode;
        while (value && (value.type === 'parenthesized_expression' || value.type === 'as_expression' ||
            value.type === 'satisfies_expression' || value.type === 'non_null_expression')) {
            value = value.namedChild(0);
        }
        if (!value || !CALLABLE_VALUE_TYPES.has(value.type)) return;
        const facts = memberReceiverFacts(obj, prop.text);
        if (!facts.receiverType) return;
        calls.push({
            name: prop.text,
            line: prop.startPosition.row + 1,
            column: prop.startPosition.column,
            isMethod: true,
            ...facts,
            isFunctionReference: true,
            memberValue: true,
            enclosingFunction: getCurrentEnclosingFunction(),
        });
    };
    const callAliasFields = refNode => {
        const name = refNode.text;
        const destructured = destructuredBindingOf(refNode, name, true);
        if (!destructured) return resolveAlias(name, refNode);
        const key = destructured.key;
        const indexed = key !== name && (destructured.source !== 'unknown' || resolveAlias(name, refNode)?.resolvedName === key);
        return { destructured, ...(indexed && { resolvedName: key }) };
    };
    const destructuredFields = (refNode) => {
        const destructured = destructuredBindingOf(refNode, refNode.text);
        return destructured ? { destructured } : null;
    };

    const bareReferenceBindingFields = (refNode) => ({
        ...localShadowFields(refNode, refNode.text),
        ...(moduleValueBindings.has(refNode.text) && { moduleLocalBinding: true }),
        ...destructuredFields(refNode),
    });

    const isConditionalReassignment = node => {
        for (let p = node.parent; p && !isFunctionNode(p); p = p.parent) {
            if (p.type === 'if_statement') {
                const condition = p.childForFieldName('condition');
                if (!condition || node.startIndex < condition.startIndex ||
                    node.endIndex > condition.endIndex) return true;
            }
            if (p.type === 'switch_case' || p.type === 'ternary_expression' ||
                p.type === 'for_statement' || p.type === 'for_in_statement' ||
                p.type === 'while_statement' || p.type === 'do_statement' ||
                p.type === 'catch_clause') return true;
        }
        return false;
    };

    traverseTree(tree.rootNode, (node) => {
        // Track function entry
        if (isFunctionNode(node)) {
            functionStack.push({
                name: extractFunctionName(node),
                startLine: node.startPosition.row + 1,
                endLine: node.endPosition.row + 1
            });
            // Save localVarTypes so inner declarations don't leak to sibling functions
            localVarTypesStack.push(new ReceiverTypeMap(localVarTypes));
            localVarTypeQualifiersStack.push(new Map(localVarTypeQualifiers));
            declaredTypeVarsStack.push(new Set(declaredTypeVars));
        }

        // A parameter introduces a new binding even without an annotation.
        // Begin at the parameter list so computed method keys can still
        // refer to the enclosing scope. A bare arrow has no list node.
        if (localVarTypes.size && (node.type === 'formal_parameters' && isFunctionNode(node.parent) ||
            node.type === 'arrow_function' && node.childForFieldName('parameter'))) {
            const names = [];
            collectBoundPatternNames(node.type === 'arrow_function' ? node.childForFieldName('parameter') : node, names);
            for (const name of names) {
                localVarTypes.delete(name);
                localVarTypeQualifiers.delete(name);
                declaredTypeVars.delete(name);
            }
        }

        // Track local aliases: const myParse = parse, const { parse: csvParse } = ...
        if (node.type === 'variable_declarator') {
            const nameNode = node.childForFieldName('name');
            const initNode = node.childForFieldName('value');
            memberValueReference(initNode);
            if (nameNode?.type === 'identifier' && initNode?.type === 'identifier') {
                // Simple alias: const p = parse
                recordAlias(nameNode.text, initNode.text, node);
            } else if (nameNode?.type === 'identifier' && (!initNode || initNode.type === 'null') &&
                node.parent?.firstChild?.type !== 'const') {
                recordAlias(nameNode.text, null, node);
            }
            // One-hop const alias (fix #381): `const c = cfg` with a typed
            // cfg carries cfg's type; `const c = this.config` receives like
            // `this.config`. Only `const` (one binding, never reassigned).
            if (nameNode?.type === 'identifier') localFieldAliases.delete(nameNode.text);
            if (nameNode?.type === 'identifier' && !node.childForFieldName('type') &&
                node.parent?.type === 'lexical_declaration' &&
                node.parent.child(0)?.type === 'const' && initNode &&
                initNode.text !== nameNode.text) {
                if (initNode.type === 'identifier' && localVarTypes.has(initNode.text)) {
                    localVarTypes.set(nameNode.text, localVarTypes.get(initNode.text),
                        localVarTypes.origins.get(initNode.text) || 'flow');
                    if (localVarTypeQualifiers.has(initNode.text)) {
                        localVarTypeQualifiers.set(nameNode.text, localVarTypeQualifiers.get(initNode.text));
                    } else {
                        localVarTypeQualifiers.delete(nameNode.text);
                    }
                } else if (initNode.type === 'member_expression' &&
                    initNode.childForFieldName('property')?.type === 'property_identifier' &&
                    ['this', 'identifier'].includes(initNode.childForFieldName('object')?.type) &&
                    node.parent.parent) {
                    localFieldAliases.set(nameNode.text, { node: initNode, scope: node.parent.parent });
                }
            }
            // Ternary alias: const fn = cond ? parseCSV : parseJSON → both targets
            if (nameNode?.type === 'identifier' && initNode?.type === 'ternary_expression') {
                const consequence = initNode.childForFieldName('consequence');
                const alternative = initNode.childForFieldName('alternative');
                const targets = [];
                if (consequence?.type === 'identifier') targets.push(consequence.text);
                if (alternative?.type === 'identifier') targets.push(alternative.text);
                if (targets.length > 0) recordAlias(nameNode.text, targets, node);
            }
            // Destructured rename: const { parse: csvParse } = require(...)
            if (nameNode?.type === 'object_pattern') {
                for (let i = 0; i < nameNode.namedChildCount; i++) {
                    const prop = nameNode.namedChild(i);
                    if (prop.type === 'pair_pattern') {
                        const key = prop.childForFieldName('key');
                        const value = prop.childForFieldName('value');
                        if ((key?.type === 'identifier' || key?.type === 'property_identifier') &&
                            value?.type === 'identifier') {
                            recordAlias(value.text, key.text, node);
                        }
                    }
                }
            }
            // Track non-callable assignments: const count = 5, const name = "hello"
            if (nameNode?.type === 'identifier' && initNode && isNonCallableInit(initNode)) {
                nonCallableNames.add(nameNode.text);
            }
            // Track new expression results: const request = new Foo()
            // Constructor results are object instances, not callable functions
            if (nameNode?.type === 'identifier' && initNode?.type === 'new_expression') {
                nonCallableNames.add(nameNode.text);
                // Infer type: const x = new Foo() / new pkg.Foo() → x is Foo
                const ctorName = jsConstructorTypeName(initNode.childForFieldName('constructor'));
                if (ctorName) {
                    localVarTypes.set(nameNode.text, ctorName, 'constructor', initNode);
                    const qualifier = jsConstructorTypeQualifier(
                        initNode.childForFieldName('constructor'));
                    if (qualifier) localVarTypeQualifiers.set(nameNode.text, qualifier);
                    else localVarTypeQualifiers.delete(nameNode.text);
                }
            }
            // Track TypeScript type annotations: const x: Foo = ...
            if (nameNode?.type === 'identifier') {
                const typeNode = node.childForFieldName('type');
                if (typeNode) {
                    // type_annotation → first named child is the type identifier
                    const typeId = typeNode.type === 'type_annotation'
                        ? typeNode.namedChild(0) : typeNode;
                    const typeName = tsTypeName(typeId);
                    if (typeName) {
                        localVarTypes.set(nameNode.text, typeName, 'annotation', typeNode);
                        declaredTypeVars.add(nameNode.text);
                        const annotationQualifier = tsTypeQualifier(typeId);
                        if (annotationQualifier) {
                            localVarTypeQualifiers.set(nameNode.text, annotationQualifier);
                        } else {
                            localVarTypeQualifiers.delete(nameNode.text);
                        }
                    }
                } else if (initNode?.type === 'subscript_expression' &&
                    indexedArrayReceiver(initNode)) {
                    // Declared container element (fix #359): `const c =
                    // items[0]` with `items: Conv[]` binds a Conv.
                    const element = indexedArrayReceiver(initNode);
                    localVarTypes.set(nameNode.text, element.type, 'annotation', element.node);
                    if (element.qualifier) {
                        localVarTypeQualifiers.set(nameNode.text, element.qualifier);
                    } else {
                        localVarTypeQualifiers.delete(nameNode.text);
                    }
                } else if (initNode && JS_LITERAL_ASSIGN_TYPES[initNode.type]) {
                    // Literal declaration types the variable (fix #262):
                    // `const lines = []` → Array. Annotation, when present,
                    // wins (the branch above).
                    localVarTypes.set(nameNode.text, JS_LITERAL_ASSIGN_TYPES[initNode.type], 'literal', initNode);
                }
            }
        }

        // Track TS parameter type annotations: function f(client: Client) → client is Client
        if ((node.type === 'required_parameter' || node.type === 'optional_parameter') &&
            node.parent?.type === 'formal_parameters' && isFunctionNode(node.parent.parent)) {
            const pat = node.childForFieldName('pattern') || node.namedChild(0);
            const typeNode = node.childForFieldName('type');
            if (pat?.type === 'identifier' && typeNode) {
                const inner = typeNode.type === 'type_annotation' ? typeNode.namedChild(0) : typeNode;
                const typeName = tsTypeName(inner);
                if (typeName) {
                    localVarTypes.set(pat.text, typeName, 'annotation', node);
                    declaredTypeVars.add(pat.text);
                    const annotationQualifier = tsTypeQualifier(inner);
                    if (annotationQualifier) {
                        localVarTypeQualifiers.set(pat.text, annotationQualifier);
                    } else {
                        localVarTypeQualifiers.delete(pat.text);
                    }
                }
            }
        }

        // Track reassignment with new expression: x = new Bar() → update localVarTypes
        if (node.type === 'assignment_expression') {
            const left = node.childForFieldName('left');
            const right = node.childForFieldName('right');
            memberValueReference(right);
            memberWriteReference(left, right);
            if (left?.type === 'identifier') {
                if (right?.type === 'new_expression') {
                    nonCallableNames.add(left.text);
                    const ctorName = jsConstructorTypeName(right.childForFieldName('constructor'));
                    if (ctorName && !isConditionalReassignment(node)) {
                        localVarTypes.set(left.text, ctorName, 'constructor', right);
                        const qualifier = jsConstructorTypeQualifier(
                            right.childForFieldName('constructor'));
                        if (qualifier) localVarTypeQualifiers.set(left.text, qualifier);
                        else localVarTypeQualifiers.delete(left.text);
                    } else if (!declaredTypeVars.has(left.text)) {
                        localVarTypes.delete(left.text);
                        localVarTypeQualifiers.delete(left.text);
                    }
                } else if (right && JS_LITERAL_ASSIGN_TYPES[right.type]) {
                    // Literal reassignment re-types the variable (fix #262)
                    if (!declaredTypeVars.has(left.text)) {
                        localVarTypes.set(left.text, JS_LITERAL_ASSIGN_TYPES[right.type], 'literal', right);
                        localVarTypeQualifiers.delete(left.text);
                    }
                } else if (localVarTypes.has(left.text) && !declaredTypeVars.has(left.text)) {
                    // Rebinding without a known type makes any previously
                    // INFERRED type stale — nearest-preceding-assignment
                    // semantics (#218d). Annotation-declared types survive:
                    // the TS compiler enforces assignability for those.
                    localVarTypes.delete(left.text);
                    localVarTypeQualifiers.delete(left.text);
                }
            }
            // Handler-registration references (fix #252, the #221 family's
            // missing shape): `window.onload = secondPageInit` /
            // `element.onclick = handler` establish the call relationship
            // through property assignment — plain assignment RHS and
            // argument-position references were captured, the
            // member-expression LHS shape recorded nothing, so search
            // --unused claimed live handlers dead.
            if (left?.type === 'member_expression' && right?.type === 'identifier' &&
                !SKIP_IDENTS.has(right.text) && !nonCallableNames.has(right.text)) {
                calls.push({
                    name: right.text,
                    line: right.startPosition.row + 1,
                    isMethod: false,
                    isFunctionReference: true,
                    isPotentialCallback: true,
                    ...bareReferenceBindingFields(right),
                    enclosingFunction: getCurrentEnclosingFunction(),
                });
            }
        }

        // Tree-sitter recovery can flatten a valid constructor into an ERROR
        // node when an earlier unsupported TypeScript construct destabilizes
        // the surrounding declaration. Keep this AST-first: inspect recovery
        // tokens/named children only—never source regex. Example (Hono's
        // overload-heavy factory file): ERROR children `app`, `=`, `new`,
        // `Hono` for `const app = new Hono<E>(...)`. Without this, the class
        // had a false zero-caller answer even though the identifier and `new`
        // token survived in the syntax tree.
        if (node.type === 'ERROR') {
            for (let i = 0; i < node.childCount - 1; i++) {
                const token = node.child(i);
                if (token.type !== 'new' || token.isNamed) continue;
                let ctorNode = null;
                for (let j = i + 1; j < node.childCount; j++) {
                    const candidate = node.child(j);
                    if (candidate.isNamed) { ctorNode = candidate; break; }
                }
                const ctorName = jsConstructorTypeName(ctorNode);
                if (!ctorName) continue;
                calls.push({
                    name: ctorName,
                    line: ctorNode.startPosition.row + 1,
                    isMethod: ctorNode.type === 'member_expression',
                    isConstructor: true,
                    parseRecovery: true,
                    enclosingFunction: getCurrentEnclosingFunction(),
                });
            }
        }

        // Handle regular function calls: foo(), obj.foo(), foo.call()
        if (node.type === 'call_expression') {
            let funcNode = node.childForFieldName('function');
            if (!funcNode) return true;

            // tree-sitter-typescript represents `await obj.method<T>()` with
            // the await_expression inside the call's function field. Unwrap
            // it so generic awaited calls use the same AST call path as every
            // other method invocation.
            if (funcNode.type === 'await_expression' && funcNode.namedChildCount === 1) {
                funcNode = funcNode.namedChild(0);
            }

            const enclosingFunction = getCurrentEnclosingFunction();
            let uncertain = false;
            // optional chaining implies possible non-call
            // Only check text before the opening paren to avoid false positives from arguments like foo(bar?.baz)
            const parenIdx = node.text.indexOf('(');
            if (parenIdx > 0 && node.text.slice(0, parenIdx).includes('?.')) uncertain = true;

            if (funcNode.type === 'identifier') {
                // Direct call: foo()
                const firstArg = getFirstStringArg(node);
                let assignedTo = jsAssignmentTargetOf(node);
                let assignedIterFields = {};
                if (!assignedTo) {
                    const iterTarget = jsIterTargetOf(node);
                    if (iterTarget) {
                        assignedTo = iterTarget.first;
                        assignedIterFields = {
                            assignedIter: true,
                            ...(iterTarget.rest.length > 0 && { assignedTupleRest: iterTarget.rest }),
                        };
                    }
                }
                // MEDIUM-5: capture explicit method for fetch(url, { method }).
                const optionsMethod = funcNode.text === 'fetch'
                    ? getOptionsMethod(node, 1)
                    : null;
                const requestConfig = getRequestConfig(node);
                calls.push({
                    name: funcNode.text,
                    line: node.startPosition.row + 1,
                    callStart: node.startIndex,
                    callEnd: node.endIndex,
                    isMethod: false,
                    // A local binding of the name (fix #397): the call runs
                    // the local's value, not a same-name outer definition.
                    ...localShadowFields(funcNode, funcNode.text),
                    ...callAliasFields(funcNode),
                    ...(assignedTo && { assignedTo }),
                    ...assignedIterFields,
                    enclosingFunction,
                    // Recorded only when true (fix #397: a `false` on every
                    // record was a twelfth of a JS calls cache).
                    ...(uncertain && { uncertain: true }),
                    ...(firstArg && { firstStringArg: firstArg.value, firstStringArgInterp: firstArg.interp }),
                    ...(optionsMethod && { optionsMethod }),
                    ...(requestConfig && { requestConfig })
                });
            } else if (funcNode.type === 'super') {
                // super(config) — the subclass constructor invoking the
                // parent class's constructor (fix #238; these sites were
                // invisible to every command). Recorded as a super-received
                // 'constructor' method call so the super walk resolves it to
                // the parent class's constructor definition.
                calls.push({
                    name: 'constructor',
                    constructorSyntax: 'delegation',
                    line: node.startPosition.row + 1,
                    callStart: node.startIndex,
                    callEnd: node.endIndex,
                    isMethod: true,
                    receiver: 'super',
                    argCount: node.childForFieldName('arguments')?.namedChildCount ?? 0,
                    enclosingFunction,
                });
            } else if (funcNode.type === 'member_expression' ||
                (funcNode.type === 'subscript_expression' && jsMemberName(funcNode) != null)) {
                // Method call: obj.foo() or foo.call/apply/bind()
                const propNode = funcNode.childForFieldName('property') || funcNode.childForFieldName('index');
                let objNode = funcNode.childForFieldName('object');

                if (propNode) {
                    const propName = funcNode.type === 'subscript_expression' ? jsMemberName(funcNode) : propNode.text;

                    // Handle .call(), .apply(), .bind() - these are calls TO the object.
                    // boundCall marks the indirection (fix #221, family B): the line
                    // establishes the call relationship through Function.prototype
                    // rather than direct call syntax — the edge surfaces as
                    // calledAs:'bound' so consumers know reference oracles see a
                    // non-call reference here.
                    let imported;
                    const indirect = ['call', 'apply', 'bind'].includes(propName) && objNode &&
                        !hasDeclaredMethod(objNode, propName, evidence => { imported = evidence; });
                    if (indirect) {
                        let boundValue = node;
                        while (boundValue.parent?.type === 'parenthesized_expression') boundValue = boundValue.parent;
                        const bindingOnly = propName === 'bind' && !(boundValue.parent?.type === 'call_expression' &&
                            sameNode(boundValue.parent.childForFieldName('function'), boundValue));
                        const reference = bindingOnly ? { referenceUse: 'partial-application', referenceConsumer: 'bind' } : {};
                        if (objNode.type === 'identifier') {
                            // foo.call() reads the same lexical binding as
                            // foo(). Index a destructured alias by its key,
                            // but only if this occurrence reads that binding.
                            calls.push({
                                name: objNode.text,
                                line: objNode.startPosition.row + 1,
                                callStart: node.startIndex,
                                callEnd: node.endIndex,
                                isMethod: false,
                                boundCall: true, ...reference,
                                ...localShadowFields(objNode, objNode.text),
                                ...callAliasFields(objNode),
                                enclosingFunction
                            });
                        } else if (objNode.type === 'member_expression' || objNode.type === 'subscript_expression') {
                            // obj.foo.call() and obj["foo"].call() read the
                            // same member. A dynamic key supplies no name.
                            const innerProp = objNode.childForFieldName('property') || objNode.childForFieldName('index');
                            const innerObj = objNode.childForFieldName('object');
                            const innerName = jsMemberName(objNode);
                            if (innerProp && innerName != null) {
                                const prototypeOwner = innerObj?.type === 'member_expression' &&
                                    innerObj.childForFieldName('property')?.text === 'prototype' &&
                                    innerObj.childForFieldName('object')?.type === 'identifier'
                                    ? innerObj.childForFieldName('object').text
                                    : undefined;
                                const boundReceiver = prototypeOwner ||
                                    (innerObj?.type === 'identifier'
                                        ? innerObj.text : innerObj?.text);
                                const boundReceiverType = prototypeOwner ||
                                    (innerObj?.type === 'identifier'
                                        ? localVarTypes.get(innerObj.text) : undefined);
                                calls.push({
                                    name: innerName,
                                    line: innerProp.startPosition.row + 1,
                                    callStart: node.startIndex,
                                    callEnd: node.endIndex,
                                    isMethod: true,
                                    boundCall: true, ...reference,
                                    receiver: boundReceiver,
                                    ...referenceReceiverFacts(innerObj, innerName),
                                    ...((innerObj?.type === 'member_expression' ||
                                        innerObj?.type === 'identifier' && localFieldAliases.has(innerObj.text)) &&
                                        ['call', 'apply', 'bind'].includes(innerName) && hasDeclaredMethod(innerObj, innerName) &&
                                        memberReceiverFacts(innerObj, innerName)),
                                    ...(boundReceiverType && { receiverType: boundReceiverType,
                                        ...(prototypeOwner ? {
                                            receiverTypeSource: 'type-qualified',
                                            receiverTypeEvidence: typeOrigin('type-qualified', innerObj),
                                        } : localVarTypes.fields(innerObj?.text, boundReceiverType)) }),
                                    ...(innerObj?.type === 'identifier' &&
                                        localVarTypeQualifiers.has(innerObj.text) && {
                                            receiverTypeQualifier: localVarTypeQualifiers.get(innerObj.text),
                                        }),
                                    ...(innerObj?.type === 'identifier' &&
                                        isShadowedByLocal(innerObj, innerObj.text) && {
                                            receiverLocalBinding: true,
                                        }),
                                    enclosingFunction,
                                    ...(uncertain && { uncertain: true }),
                                });
                            }
                        }
                    }
                    if (!indirect || imported) {
                        // Regular method call: obj.foo()
                        const receiverFacts = memberReceiverFacts(objNode, propName);
                        const firstArg = getFirstStringArg(node);
                        const requestConfig = getRequestConfig(node);
                        const handlerArgs = firstArg && ROUTE_VERB_METHODS.test(propNode.text) &&
                            getArgCount(node) >= 2 ? getHandlerArgs(node) : null;
                        // fix #366: `server.register(plugin, { prefix })` mounts
                        // the plugin's routes under the prefix.
                        const registerMount = propNode.text === 'register' ? getRegisterMount(node) : null;
                        // fix #366: the argument shapes of a router mount
                        // (`app.use('/api', router)`, `app.route('/v2', api)`):
                        // identifier names, or '()' for any other expression.
                        const mountArgs = (propNode.text === 'use' || propNode.text === 'route') &&
                            getArgCount(node) >= 2 ? getMountArgs(node) : null;
                        const argCount = getArgCount(node);
                        let assignedTo = jsAssignmentTargetOf(node);
                        let assignedIterFields = {};
                        if (!assignedTo) {
                            const iterTarget = jsIterTargetOf(node);
                            if (iterTarget) {
                                assignedTo = iterTarget.first;
                                assignedIterFields = {
                                    assignedIter: true,
                                    ...(iterTarget.rest.length > 0 &&
                                        { assignedTupleRest: iterTarget.rest }),
                                };
                            }
                        }
                        const method = {
                            name: propName,
                            // Multi-line chains (builder.x()\n.y()) must report
                            // each method's OWN name line, not the chain-start
                            // line — the account's ground set is keyed by the
                            // name's line
                            line: propNode.startPosition.row + 1,
                            callStart: node.startIndex,
                            callEnd: node.endIndex,
                            isMethod: true,
                            // `await x.m()` and `f(x.m())` (fix #402): the
                            // value is awaited or passed on; audit-async skips them.
                            ...(directlyAwaited(node, 'await_expression') && { awaited: true }),
                            ...(directlyAwaited(node, 'arguments') && { passedAsArgument: true }),
                            ...receiverFacts,
                            ...(assignedTo && { assignedTo }),
                            ...assignedIterFields,
                            enclosingFunction,
                            ...(uncertain && { uncertain: true }),
                            ...(firstArg && { firstStringArg: firstArg.value, firstStringArgInterp: firstArg.interp }),
                            ...(requestConfig && { requestConfig }),
                            ...(registerMount && { registerMount }),
                            ...(mountArgs && { mountArgs }),
                            ...(handlerArgs && { handlerArgs }),
                            argCount
                        };
                        if (!imported) calls.push(method);
                        else if (objNode.type === 'new_expression') {
                            // A bare construction has no adapter record.
                            // Attach the possible call to the constructor
                            // visited next, preserving source order.
                            constructedAdapters ||= new Map();
                            constructedAdapters.set(objNode.id, { ...imported, method });
                        } else {
                            calls.at(-1).adapterCandidate = { ...imported, method };
                        }
                    }
                }
            }

            // Detect function references passed as arguments to HOFs
            // e.g., .then(handleProcess), .map(processItem), setTimeout(doWork, 1000)
            let calledName = null;
            if (funcNode.type === 'identifier') {
                calledName = funcNode.text;
            } else if (funcNode.type === 'member_expression') {
                const propNode = funcNode.childForFieldName('property');
                calledName = propNode?.text;
            }

            const hofMethodIndices = calledName ? HOF_METHODS.get(calledName) : undefined;
            const hofFuncIndices = (funcNode.type === 'identifier' && calledName) ? HOF_FUNCTIONS.get(calledName) : undefined;
            const isHOF = HOF_METHODS.has(calledName) || (funcNode.type === 'identifier' && HOF_FUNCTIONS.has(calledName));
            const callbackIndices = hofMethodIndices !== undefined ? hofMethodIndices : hofFuncIndices;
            // Describe the written argument position. A method of the same
            // name can be user-defined, so this is never invocation evidence.
            if (isHOF) {
                const callbackPosition = LISTENER_POSITIONS.get(calledName) || 'callback-position';
                const argsNode = node.childForFieldName('arguments');
                if (argsNode) {
                    let argIdx = 0;
                    for (let i = 0; i < argsNode.namedChildCount; i++) {
                        const arg = argsNode.namedChild(i);
                        // Skip non-argument nodes (e.g. commas)
                        if (arg.type.endsWith('comment')) continue;
                        // Only check args at callback positions (null = all positions)
                        const isCallbackPos = callbackIndices === null || callbackIndices === undefined || callbackIndices.has(argIdx);
                        if (isCallbackPos) {
                            if (arg.type === 'identifier' && !SKIP_IDENTS.has(arg.text)) {
                                calls.push({
                                    name: arg.text,
                                    line: arg.startPosition.row + 1,
                                    column: arg.startPosition.column,
                                    callStart: arg.startIndex, callEnd: arg.endIndex,
                                    isMethod: false,
                                    isFunctionReference: true,
                                    referenceUse: callbackPosition,
                                    referenceConsumer: calledName,
                                    ...bareReferenceBindingFields(arg),
                                    enclosingFunction
                                });
                            } else if (arg.type === 'member_expression') {
                                // Handle obj.method passed as callback: .then(utils.handleError)
                                const propNode = arg.childForFieldName('property');
                                const objNode = arg.childForFieldName('object');
                                if (propNode && !SKIP_IDENTS.has(propNode.text)) {
                                    const hofRecv = objNode?.type === 'identifier' ? objNode.text : undefined;
                                    // Same typing evidence as the general-arg
                                    // member-value shape (fix #295) — tier must
                                    // not depend on argument position (#234).
                                    const hofRecvType = hofRecv ? localVarTypes.get(hofRecv) : undefined;
                                    calls.push({
                                        name: propNode.text,
                                        line: propNode.startPosition.row + 1,
                                        column: propNode.startPosition.column,
                                        callStart: propNode.startIndex, callEnd: propNode.endIndex,
                                        isMethod: true,
                                        receiver: hofRecv,
                                        ...referenceReceiverFacts(objNode, propNode.text),
                                        ...(hofRecvType && { receiverType: hofRecvType, ...localVarTypes.fields(hofRecv, hofRecvType) }),
                                        isFunctionReference: true,
                                        referenceUse: callbackPosition,
                                        referenceConsumer: calledName,
                                        enclosingFunction
                                    });
                                }
                            }
                        }
                        argIdx++;
                    }
                }
            }

            // General function-argument detection for non-HOF calls
            // Detects: execute(processItem, 42), retry(fetchData, 3), etc.
            // Also detects function refs in object literal args: doRequest({onSuccess: handleSuccess})
            if (!isHOF) {
                const argsNode = node.childForFieldName('arguments');
                if (argsNode) {
                    let argIndex = 0;
                    for (let i = 0; i < argsNode.namedChildCount; i++) {
                        const arg = argsNode.namedChild(i);
                        if (arg.type.endsWith('comment')) continue;
                        const scriptPosition = argIndex++ === 0 && funcNode.type === 'member_expression' &&
                            (calledName === 'evaluate' || calledName === 'evaluateHandle');
                        const referenceUse = scriptPosition ? 'possible-script-callback' : 'value-argument';
                        if (arg.type === 'identifier' && !SKIP_IDENTS.has(arg.text) && !nonCallableNames.has(arg.text)) {
                            calls.push({
                                name: arg.text,
                                line: arg.startPosition.row + 1,
                                column: arg.startPosition.column,
                                callStart: arg.startIndex, callEnd: arg.endIndex,
                                isMethod: false,
                                isFunctionReference: true,
                                referenceUse,
                                ...(calledName && { referenceConsumer: calledName }),
                                isPotentialCallback: true,
                                ...bareReferenceBindingFields(arg),
                                enclosingFunction
                            });
                        }
                        // Method-value references (fix #295): `expectRaises(t.check, null)`
                        // passes the method value t.check — one-hop identifier
                        // receivers, typed from the same localVarTypes evidence
                        // method calls use. No isPotentialCallback: the record
                        // rides the MAIN path's full receiver physics (the HOF
                        // member-value convention above).
                        if (arg.type === 'member_expression') {
                            const mvProp = arg.childForFieldName('property');
                            const mvObj = arg.childForFieldName('object');
                            if (mvProp && mvObj?.type === 'identifier' &&
                                !SKIP_IDENTS.has(mvProp.text) && !SKIP_IDENTS.has(mvObj.text)) {
                                const mvType = localVarTypes.get(mvObj.text);
                                calls.push({
                                    name: mvProp.text,
                                    line: mvProp.startPosition.row + 1,
                                    column: mvProp.startPosition.column,
                                    callStart: mvProp.startIndex, callEnd: mvProp.endIndex,
                                    isMethod: true,
                                    receiver: mvObj.text,
                                    ...referenceReceiverFacts(mvObj, mvProp.text),
                                    ...(mvType && { receiverType: mvType, ...localVarTypes.fields(mvObj.text, mvType) }),
                                    isFunctionReference: true,
                                    referenceUse,
                                    ...(calledName && { referenceConsumer: calledName }),
                                    enclosingFunction
                                });
                            }
                        }
                        // Scan object literal args for function refs in property values
                        // e.g., doRequest({onSuccess: handleSuccess, onError: handleError})
                        if (arg.type === 'object') {
                            for (let j = 0; j < arg.namedChildCount; j++) {
                                const prop = arg.namedChild(j);
                                if (prop.type === 'pair') {
                                    const val = prop.childForFieldName('value');
                                    if (val?.type === 'identifier' && !SKIP_IDENTS.has(val.text) && !nonCallableNames.has(val.text)) {
                                        calls.push({
                                            name: val.text,
                                            line: val.startPosition.row + 1,
                                            column: val.startPosition.column,
                                            callStart: val.startIndex, callEnd: val.endIndex,
                                            isMethod: false,
                                            isFunctionReference: true,
                                            referenceUse: 'value-argument',
                                            ...(calledName && { referenceConsumer: calledName }),
                                            isPotentialCallback: true,
                                            ...bareReferenceBindingFields(val),
                                            enclosingFunction
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
            }

            return true;
        }

        // Handle constructor calls: new Foo()
        if (node.type === 'new_expression') {
            const ctorNode = node.childForFieldName('constructor');
            if (ctorNode) {
                const enclosingFunction = getCurrentEnclosingFunction();
                const args = (node.childForFieldName('arguments')?.namedChildren || [])
                    .filter(arg => !arg.type.endsWith('comment'));
                const candidate = constructedAdapters?.get(node.id);
                const argumentsShape = {
                    ...(candidate && { adapterCandidate: candidate }),
                    argCount: args.length,
                    ...(args.some(arg => arg.type === 'spread_element') && { argSpread: true }),
                };

                // fix #366: `new Router({ prefix: '/api' })` (koa-router)
                // carries a constructor mount prefix.
                const ctorPrefix = hasObjectKeyArg(node, 'prefix');
                const ownClass = jsOwnClassConstruction(node, ctorNode);
                if (ctorNode.type === 'this' && ownClass) {
                    // `new this(..)` in a static method builds the method's
                    // class or a subclass of it (fix #434).
                    calls.push({
                        callSite: typeOrigin('call', ctorNode),
                        ...argumentsShape,
                        name: ownClass.name,
                        line: node.startPosition.row + 1,
                        isMethod: false,
                        isConstructor: true,
                        ownClass,
                        enclosingFunction
                    });
                } else if (ctorNode.type === 'identifier') {
                    calls.push({
                        callSite: typeOrigin('call', ctorNode),
                        ...argumentsShape,
                        name: ctorNode.text,
                        line: node.startPosition.row + 1,
                        isMethod: false,
                        isConstructor: true,
                        ...localShadowFields(ctorNode, ctorNode.text),
                        ...(ctorPrefix && { prefixOption: true }),
                        enclosingFunction
                    });
                } else if (ctorNode.type === 'member_expression') {
                    // new obj.Foo() or new module.Class()
                    const propNode = ctorNode.childForFieldName('property');
                    if (propNode) {
                        calls.push({
                            callSite: typeOrigin('call', propNode),
                            ...argumentsShape,
                            name: propNode.text,
                            line: node.startPosition.row + 1,
                            isMethod: true,
                            isConstructor: true,
                            ...memberReceiverFacts(ctorNode.childForFieldName('object'), propNode.text),
                            ...(ownClass && { ownClass }),
                            ...(ctorPrefix && { prefixOption: true }),
                            enclosingFunction
                        });
                    }
                }
            }
            return true;
        }

        // Handle JSX component usage: <Component /> or <Component>...</Component>
        // Only track PascalCase names (React components), not lowercase (HTML elements)
        if (node.type === 'jsx_self_closing_element' || node.type === 'jsx_opening_element') {
            // First named child is the element name
            for (let i = 0; i < node.namedChildCount; i++) {
                const child = node.namedChild(i);
                if (child.type === 'identifier') {
                    const name = child.text;
                    // React components start with uppercase
                    if (name && /^[A-Z]/.test(name)) {
                        const enclosingFunction = getCurrentEnclosingFunction();
                        calls.push({
                            name: name,
                            line: child.startPosition.row + 1,
                            isMethod: false,
                            isJsxComponent: true,
                            enclosingFunction
                        });
                    }
                    break;
                }
                // Handle namespaced components: <Foo.Bar />
                if (child.type === 'member_expression' || child.type === 'nested_identifier') {
                    const text = child.text;
                    // Get the last part after the dot
                    const parts = text.split('.');
                    const componentName = parts[parts.length - 1];
                    if (componentName && /^[A-Z]/.test(componentName)) {
                        const enclosingFunction = getCurrentEnclosingFunction();
                        calls.push({
                            name: componentName,
                            line: child.startPosition.row + 1,
                            isMethod: true,
                            receiver: parts.slice(0, -1).join('.'),
                            isJsxComponent: true,
                            enclosingFunction
                        });
                    }
                    break;
                }
            }
            return true;
        }

        // Handle JSX attribute function references: onClick={handlePaste}, onSubmit={utils.handler}
        // Only captures bare identifiers/member expressions (not calls like onClick={handlePaste()})
        if (node.type === 'jsx_expression') {
            const parent = node.parent;
            if (parent?.type === 'jsx_attribute' && node.namedChildCount === 1) {
                const child = node.namedChild(0);
                if (child.type === 'identifier' && !SKIP_IDENTS.has(child.text) && !nonCallableNames.has(child.text)) {
                    const enclosingFunction = getCurrentEnclosingFunction();
                    calls.push({
                        name: child.text,
                        line: child.startPosition.row + 1,
                        isMethod: false,
                        isFunctionReference: true,
                        isPotentialCallback: true,
                        ...bareReferenceBindingFields(child),
                        enclosingFunction
                    });
                } else if (child.type === 'member_expression') {
                    const propNode = child.childForFieldName('property');
                    const objNode = child.childForFieldName('object');
                    if (propNode && !SKIP_IDENTS.has(propNode.text)) {
                        const enclosingFunction = getCurrentEnclosingFunction();
                        calls.push({
                            name: propNode.text,
                            line: child.startPosition.row + 1,
                            isMethod: true,
                            receiver: objNode?.type === 'identifier' ? objNode.text : undefined,
                            isFunctionReference: true,
                            isPotentialCallback: true,
                            enclosingFunction
                        });
                    }
                }
            }
            return true;
        }

        return true;
    }, {
        onLeave: (node) => {
            if (isFunctionNode(node)) {
                functionStack.pop();
                // Restore localVarTypes to pre-function state
                const saved = localVarTypesStack.pop();
                if (saved) {
                    localVarTypes.restore(saved);
                }
                const savedQualifiers = localVarTypeQualifiersStack.pop();
                if (savedQualifiers) {
                    localVarTypeQualifiers.clear();
                    for (const [k, v] of savedQualifiers) localVarTypeQualifiers.set(k, v);
                }
                const savedDeclared = declaredTypeVarsStack.pop();
                if (savedDeclared) {
                    declaredTypeVars.clear();
                    for (const k of savedDeclared) declaredTypeVars.add(k);
                }
            }
        }
    });

    return calls;
}

/**
 * Find all callback usages - functions passed as arguments to other functions
 * Detects patterns like: array.map(fn), addEventListener('click', handler), router.get('/path', handler)
 * @param {string} code - Source code to analyze
 * @param {string} name - Function name to look for
 * @param {object} parser - Tree-sitter parser instance
 * @returns {Array<{line: number, context: string, pattern: string}>}
 */
function findCallbackUsages(code, name, parser) {
    const tree = parseTree(parser, code);
    const usages = [];

    traverseTreeCached(tree.rootNode, (node) => {
        // Look for call expressions where our name is passed as an argument
        if (node.type === 'call_expression') {
            const argsNode = node.childForFieldName('arguments');
            if (!argsNode) return true;

            // Check each argument
            for (let i = 0; i < argsNode.namedChildCount; i++) {
                const arg = argsNode.namedChild(i);

                // Direct identifier: map(fn), addEventListener('click', handler)
                if (arg.type === 'identifier' && arg.text === name) {
                    const funcNode = node.childForFieldName('function');
                    let pattern = 'callback';

                    // Detect specific patterns
                    if (funcNode) {
                        if (funcNode.type === 'member_expression') {
                            const prop = funcNode.childForFieldName('property');
                            if (prop) {
                                const methodName = prop.text;
                                // Higher-order array methods
                                if (['map', 'filter', 'reduce', 'forEach', 'find', 'some', 'every', 'flatMap', 'sort'].includes(methodName)) {
                                    pattern = 'array-method';
                                }
                                // Event listeners
                                else if (['addEventListener', 'removeEventListener', 'on', 'once', 'off', 'emit'].includes(methodName)) {
                                    pattern = 'event-handler';
                                }
                                // Router/middleware
                                else if (['get', 'post', 'put', 'delete', 'patch', 'use', 'all', 'route'].includes(methodName)) {
                                    pattern = 'route-handler';
                                }
                                // Promise methods
                                else if (['then', 'catch', 'finally'].includes(methodName)) {
                                    pattern = 'promise-handler';
                                }
                            }
                        }
                    }

                    usages.push({
                        line: node.startPosition.row + 1,
                        context: node.text.substring(0, 80),
                        pattern
                    });
                }

                // Member expression: use obj.handler
                if (arg.type === 'member_expression') {
                    const prop = arg.childForFieldName('property');
                    if (prop && prop.text === name) {
                        usages.push({
                            line: node.startPosition.row + 1,
                            context: node.text.substring(0, 80),
                            pattern: 'method-reference'
                        });
                    }
                }
            }
            return true;
        }

        // Look for JSX event handlers: onClick={handler}
        if (node.type === 'jsx_attribute') {
            const valueNode = node.childForFieldName('value');
            if (valueNode && valueNode.type === 'jsx_expression') {
                for (let i = 0; i < valueNode.namedChildCount; i++) {
                    const expr = valueNode.namedChild(i);
                    if (expr.type === 'identifier' && expr.text === name) {
                        usages.push({
                            line: node.startPosition.row + 1,
                            context: node.text,
                            pattern: 'jsx-handler'
                        });
                    }
                }
            }
            return true;
        }

        return true;
    });

    return usages;
}

/**
 * Find re-exports: export { fn } from './module'
 * @param {string} code - Source code to analyze
 * @param {object} parser - Tree-sitter parser instance
 * @returns {Array<{name: string, from: string, line: number}>}
 */
function findReExports(code, parser) {
    const tree = parseTree(parser, code);
    const reExports = [];

    traverseTreeCached(tree.rootNode, (node) => {
        // export { name } from './module'
        if (node.type === 'export_statement') {
            let hasFrom = false;
            let fromModule = null;
            const names = [];

            for (let i = 0; i < node.namedChildCount; i++) {
                const child = node.namedChild(i);
                if (child.type === 'string') {
                    fromModule = child.text.slice(1, -1);
                    hasFrom = true;
                }
                if (child.type === 'export_clause') {
                    for (let j = 0; j < child.namedChildCount; j++) {
                        const specifier = child.namedChild(j);
                        if (specifier.type === 'export_specifier') {
                            const nameNode = specifier.childForFieldName('name');
                            if (nameNode) {
                                names.push(nameNode.text);
                            }
                        }
                    }
                }
            }

            if (hasFrom && fromModule && names.length > 0) {
                for (const name of names) {
                    reExports.push({
                        name,
                        from: fromModule,
                        line: node.startPosition.row + 1
                    });
                }
            }
        }
        return true;
    });

    return reExports;
}

/**
 * Find all imports in JavaScript/TypeScript code using tree-sitter AST
 * @param {string} code - Source code to analyze
 * @param {object} parser - Tree-sitter parser instance
 * @returns {Array<{module: string, names: string[], type: string, line: number}>}
 */
function findImportsInCode(code, parser) {
    const tree = parseTree(parser, code);
    const imports = [];
    let importAliases = null;  // {original, local}[] — tracks renamed imports

    // fix #338: classify edges that do not execute during module
    // initialization so dependency-cycle reporting can separate an eager
    // import-time loop from a deliberate lazy one. `require()`/`import()`
    // nested in any function body (incl. `() => require('./x')` thunks) runs
    // only when that function is called; TS `import type` / `export type`
    // re-exports and all-`type` specifier lists are erased at compile time.
    const FUNCTION_LIKE = new Set(['function_declaration', 'function_expression', 'arrow_function',
        'method_definition', 'generator_function_declaration', 'generator_function', 'function']);
    const importDeferral = (node) => {
        for (let p = node.parent; p; p = p.parent) {
            if (FUNCTION_LIKE.has(p.type)) return 'function-local';
        }
        return null;
    };
    // Static path folding is positive identity evidence. A method merely
    // named join/resolve need not be Node's path utility. Keep an ambiguous
    // or shadowed binding dynamic rather than inventing a module edge.
    let pathBindings = null;
    const isPathModuleCall = node => {
        if (node?.type !== 'call_expression') return false;
        const fn = node.childForFieldName('function');
        const args = node.childForFieldName('arguments');
        const arg = args?.namedChild(0);
        return fn?.type === 'identifier' && fn.text === 'require' &&
            args.namedChildCount === 1 && arg?.type === 'string' &&
            ['path', 'node:path'].includes(arg.text.slice(1, -1));
    };
    const collectPathBindings = () => {
        if (pathBindings) return;
        pathBindings = new Map();
        const add = (pattern, value) => {
            if (!pattern) return;
            traverseTree(pattern, id => {
                if (id.type === 'identifier' || id.type === 'shorthand_property_identifier_pattern') {
                    const entries = pathBindings.get(id.text) || [];
                    entries.push({ pattern, value });
                    pathBindings.set(id.text, entries);
                }
                return true;
            });
        };
        // File-wide ambiguity is deliberately conservative, including writes
        // and parameters in unrelated scopes. This rare syntax needs proof,
        // while ordinary literal require specifiers keep their existing path.
        traverseTree(tree.rootNode, n => {
            if (n.type === 'variable_declarator') add(n.childForFieldName('name'), n.childForFieldName('value'));
            else if (n.type === 'formal_parameters' || n.type === 'import_clause') add(n, null);
            else if (n.type === 'assignment_expression' || n.type === 'augmented_assignment_expression') add(n.childForFieldName('left'), null);
            else if (n.type === 'update_expression') add(n.childForFieldName('argument'), null);
            else if (n.type === 'class_declaration' || n.type === 'class') add(n.childForFieldName('name'), null);
            else if (n.type === 'catch_clause') add(n.childForFieldName('parameter'), null);
            else if (FUNCTION_LIKE.has(n.type)) {
                add(n.childForFieldName('name'), null);
                add(n.childForFieldName('parameter'), null); // unparenthesized arrow
            }
            return true;
        });
    };
    const isPathUtility = fn => {
        if (pathBindings.has('require')) return false;
        if (fn?.type !== 'member_expression' ||
            !['join', 'resolve'].includes(fn.childForFieldName('property')?.text)) return false;
        const object = fn.childForFieldName('object');
        if (isPathModuleCall(object)) return true;
        if (object?.type !== 'identifier') return false;
        const bindings = pathBindings.get(object.text) || [];
        return bindings.length === 1 && bindings[0].pattern.type === 'identifier' &&
            isPathModuleCall(bindings[0].value);
    };
    // Static composition of `__dirname`-rooted require paths (fix #337b).
    // Returns a relative specifier ('./x' / '../x') or null when any piece is
    // not a string literal.
    const unquote = (n) => (n.type === 'string' &&
        !n.namedChildren.some(child => child.type === 'escape_sequence') ? n.text.slice(1, -1) : null);
    const staticDirnamePath = (arg) => {
        collectPathBindings();
        if (pathBindings.has('__dirname') || pathBindings.has('require')) return null;
        let parts = null;
        if (arg.type === 'call_expression') {
            const fn = arg.childForFieldName('function');
            if (!isPathUtility(fn)) return null;
            const args = arg.childForFieldName('arguments');
            if (!args || args.namedChildCount < 2) return null;
            if (args.namedChild(0).type !== 'identifier' || args.namedChild(0).text !== '__dirname') return null;
            parts = [];
            for (let i = 1; i < args.namedChildCount; i++) {
                const piece = unquote(args.namedChild(i));
                if (piece == null || piece.startsWith('/')) return null;
                parts.push(piece);
            }
        } else if (arg.type === 'binary_expression') {
            const operands = [];
            const flatten = (n) => {
                if (n.type === 'binary_expression' && n.childForFieldName('operator')?.text === '+') {
                    flatten(n.childForFieldName('left'));
                    flatten(n.childForFieldName('right'));
                } else operands.push(n);
            };
            flatten(arg);
            if (operands.length < 2 || operands[0].type !== 'identifier' || operands[0].text !== '__dirname') return null;
            let tail = '';
            for (let i = 1; i < operands.length; i++) {
                const piece = unquote(operands[i]);
                if (piece == null) return null;
                tail += piece;
            }
            if (!tail.startsWith('/')) return null;
            parts = [tail.slice(1)];
        } else if (arg.type === 'template_string') {
            let tail = '';
            let sawDirname = false;
            for (let i = 0; i < arg.childCount; i++) {
                const c = arg.child(i);
                if (c.type === 'template_substitution') {
                    if (sawDirname || c.namedChildCount !== 1 || c.namedChild(0).text !== '__dirname') return null;
                    sawDirname = true;
                } else if (c.type === 'string_fragment') {
                    if (!sawDirname) return null;
                    tail += c.text;
                } else if (c.type !== '`') return null;
            }
            if (!sawDirname || !tail.startsWith('/')) return null;
            parts = [tail.slice(1)];
        }
        if (!parts || parts.length === 0) return null;
        const joined = parts.join('/').replace(/\\/g, '/');
        if (!joined || joined.includes('${')) return null;
        const normalized = require('path').posix.normalize(joined);
        if (normalized.startsWith('/') || normalized === '.') return null;
        return normalized.startsWith('.') ? normalized : `./${normalized}`;
    };
    traverseTreeCached(tree.rootNode, (node) => {
        // ES6 import statements
        if (node.type === 'import_statement') {
            const line = node.startPosition.row + 1;
            let modulePath = null;
            const names = [];
            const esmRenames = [];
            const typeLocals = [];
            let importType = 'named';
            let defaultName = null;
            let typeOnly = hasTypeKeyword(node);
            let specifierCount = 0;
            let typeSpecifierCount = 0;
            let hasValueBinding = false;

            // Find the module path (string node)
            for (let i = 0; i < node.namedChildCount; i++) {
                const child = node.namedChild(i);
                if (child.type === 'string') {
                    modulePath = esmSource(child);
                }
                // TS import-equals: `import x = require('./y')` — the
                // dependency edge was invisible to imports/exporters/graph/
                // circularDeps (fix #245; `export = fn` was already captured).
                if (child.type === 'import_require_clause') {
                    let alias = null, src = null;
                    for (let j = 0; j < child.namedChildCount; j++) {
                        const c = child.namedChild(j);
                        if (c.type === 'identifier') alias = c.text;
                        if (c.type === 'string') src = c.text.slice(1, -1);
                    }
                    if (src) {
                        imports.push({ module: src, names: alias ? [alias] : [], type: 'require', line,
                            ...(typeOnly && { deferred: true, deferredReason: 'type-only' }) });
                    }
                    return true;
                }
                if (child.type === 'import_clause') {
                    // Process import clause
                    for (let j = 0; j < child.namedChildCount; j++) {
                        const clauseChild = child.namedChild(j);
                        if (clauseChild.type === 'identifier') {
                            // Default import: import foo from 'x'. Beside
                            // named or namespace imports it is its own
                            // record, so its binding stays a default one
                            // (fix #402).
                            defaultName = clauseChild.text;
                            hasValueBinding = true;
                        } else if (clauseChild.type === 'named_imports') {
                            // Named imports: import { a, b } from 'x'
                            for (let k = 0; k < clauseChild.namedChildCount; k++) {
                                const specifier = clauseChild.namedChild(k);
                                if (specifier.type === 'import_specifier') {
                                    // Comments around 'as' and 'type' are named
                                    // children too. Only the grammar fields bind.
                                    const nameNode = specifier.childForFieldName('name');
                                    const aliasNode = specifier.childForFieldName('alias');
                                    specifierCount++;
                                    if (hasTypeKeyword(specifier)) {
                                        typeSpecifierCount++;
                                        if (nameNode) typeLocals.push((aliasNode || nameNode).text);
                                    }
                                    if (nameNode) names.push(nameNode.text);
                                    // Track renamed imports: import { X as Y }
                                    if (nameNode && aliasNode && aliasNode.text !== nameNode.text) {
                                        if (!importAliases) importAliases = [];
                                        importAliases.push({ original: nameNode.text, local: aliasNode.text });
                                        esmRenames.push({ original: nameNode.text, local: aliasNode.text });
                                    }
                                }
                            }
                            importType = 'named';
                        } else if (clauseChild.type === 'namespace_import') {
                            // Namespace import: import * as foo from 'x'
                            const nsName = clauseChild.namedChildren.find(n => n.type === 'identifier');
                            if (nsName) names.push(nsName.text);
                            importType = 'namespace';
                            hasValueBinding = true;
                        }
                    }
                }
            }

            if (modulePath) {
                if (defaultName && names.length === 0) {
                    names.push(defaultName);
                    importType = 'default';
                } else if (defaultName) {
                    imports.push({ module: modulePath, names: [defaultName], type: 'default', line,
                        ...(typeOnly && { deferred: true, deferredReason: 'type-only' }) });
                }
                if (names.length === 0) {
                    // Side-effect import: import 'x'
                    importType = 'side-effect';
                }
                if (!typeOnly && specifierCount > 0 && typeSpecifierCount === specifierCount &&
                    importType === 'named' && !hasValueBinding) {
                    typeOnly = true;
                }
                if (names.length > 0 || !defaultName) {
                    imports.push({ module: modulePath, names, type: importType, line,
                        ...(esmRenames.length > 0 && { renames: esmRenames }),
                        ...(!typeOnly && typeLocals.length && { typeLocals }),
                        ...(typeOnly && { deferred: true, deferredReason: 'type-only' }) });
                }
            }
            return true;
        }

        // Re-exports are implicit imports for dependency resolution.
        const forwarding = moduleExportStatement(node, parser);
        if (forwarding) {
            const line = node.startPosition.row + 1;
            node = forwarding;
            let source = null;
            const names = [];
            let specifierCount = 0;
            let typeSpecifierCount = 0;

            // Find the source module (string node with 'from')
            for (let i = 0; i < node.namedChildCount; i++) {
                const child = node.namedChild(i);
                if (child.type === 'string') {
                    source = esmSource(child);
                }
                if (child.type === 'export_clause') {
                    for (let j = 0; j < child.namedChildCount; j++) {
                        const specifier = child.namedChild(j);
                        if (specifier.type === 'export_specifier') {
                            specifierCount++;
                            if (hasTypeKeyword(specifier)) typeSpecifierCount++;
                            const nameNode = specifier.childForFieldName('name');
                            if (nameNode) names.push(nameNode.text);
                        }
                    }
                }
            }

            if (source) {
                const importType = starExport(node) ? 'namespace' : 'named';
                const recovered = recoveredTypeStar(node);
                const typeOnly = node.hasError ? !!recovered
                    : hasTypeKeyword(node) || (specifierCount > 0 && specifierCount === typeSpecifierCount);
                // Only the API inventory can use a recovered * as a
                // type export. Never add it to the runtime export table.
                const typeStar = recovered && node.parent?.type === 'program' &&
                    (recovered.type === '*' || recovered.namedChildren.find(c => c.type !== 'comment')?.text);
                imports.push({ module: source, names, type: importType, line, isReExport: true,
                    ...(typeStar && { typeStar }),
                    ...(typeOnly && { deferred: true, deferredReason: 'type-only' }) });
            }
            return true;
        }

        // CommonJS require() calls
        if (node.type === 'call_expression') {
            const funcNode = node.childForFieldName('function');
            if (funcNode && funcNode.type === 'identifier' && funcNode.text === 'require') {
                const argsNode = node.childForFieldName('arguments');
                const load = loadArgument(argsNode, funcNode);
                if (load) {
                    const { arg: firstArg, spec: literal } = load;
                    const line = node.startPosition.row + 1;
                    const names = [];
                    const renames = [];
                    let modulePath;
                    let dynamic = false;

                    const composedPath = !load.shadowed && literal == null ? staticDirnamePath(firstArg) : null;
                    if (literal != null) {
                        modulePath = literal;
                    } else if (composedPath) {
                        // fix #337b: `require(path.join(__dirname, '..', 'x'))`,
                        // `require(__dirname + '/x')`, `require(\`${__dirname}/x\`)`
                        // compose to an exact relative specifier — the CJS
                        // test-suite idiom that used to be an unresolvable
                        // dynamic module (excluding every constructor call it
                        // bound as other-definition-import).
                        modulePath = composedPath;
                    } else {
                        dynamic = true;
                        modulePath = firstArg.text;
                    }

                    // Check parent for variable name
                    let parent = node.parent;
                    let defaultLike = false;
                    // `const stringify = require('url').format` binds the
                    // module's member `format` under the local name (fix
                    // #397, koa-measured): a renamed named import, never the
                    // module value nor a binding of `stringify` itself.
                    const memberOfRequire = parent?.type === 'member_expression' &&
                        sameNode(parent.childForFieldName('object'), node) &&
                        parent.childForFieldName('property')?.type === 'property_identifier' &&
                        parent.parent?.type === 'variable_declarator' &&
                        sameNode(parent.parent.childForFieldName('value'), parent)
                        ? parent.childForFieldName('property').text : null;
                    if (memberOfRequire) {
                        const nameNode = parent.parent.childForFieldName('name');
                        if (nameNode?.type === 'identifier') {
                            names.push(memberOfRequire);
                            if (nameNode.text !== memberOfRequire) {
                                if (!importAliases) importAliases = [];
                                importAliases.push({ original: memberOfRequire, local: nameNode.text });
                                renames.push({ original: memberOfRequire, local: nameNode.text });
                            }
                        }
                        parent = null;
                    }
                    if (parent && parent.type === 'variable_declarator') {
                        const nameNode = parent.childForFieldName('name');
                        if (nameNode) {
                            if (nameNode.type === 'identifier') {
                                names.push(nameNode.text);
                                // `const app = require('./app')` binds the
                                // value assigned to `module.exports`, not a
                                // named property called `app`. Preserve that
                                // distinction for exact import ownership.
                                defaultLike = true;
                            } else if (nameNode.type === 'object_pattern') {
                                // Destructuring: const { a, b } = require('x')
                                for (let i = 0; i < nameNode.namedChildCount; i++) {
                                    const prop = nameNode.namedChild(i);
                                    if (prop.type === 'shorthand_property_identifier_pattern') {
                                        names.push(prop.text);
                                    } else if (prop.type === 'pair_pattern') {
                                        const key = prop.childForFieldName('key');
                                        const val = prop.childForFieldName('value');
                                        if (key) names.push(key.text);
                                        // Track renamed destructuring: const { X: Y } = require(...)
                                        if (key && val && val.text !== key.text) {
                                            if (!importAliases) importAliases = [];
                                            importAliases.push({ original: key.text, local: val.text });
                                            renames.push({ original: key.text, local: val.text });
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if (modulePath) {
                        const deferral = importDeferral(node);
                        imports.push({ module: modulePath, names, type: 'require', line, dynamic,
                            ...(deferral && { deferred: true, deferredReason: deferral }),
                            ...(defaultLike && { defaultLike: true }),
                            // Per-import rename pairing (fix #269): the flat
                            // importAliases list loses WHICH module a renamed
                            // name came from — `{ validate: validateSchema }`
                            // must pin to its own require, not any module
                            // exporting the source name.
                            ...(renames.length > 0 && { renames }) });
                    }
                }
            }

            // Dynamic import: import('x')
            if (funcNode && funcNode.type === 'import') {
                const argsNode = node.childForFieldName('arguments');
                const load = loadArgument(argsNode, funcNode);
                if (load) {
                    const { arg: firstArg, spec: modulePath } = load;
                    const line = node.startPosition.row + 1;
                    const deferral = importDeferral(node);
                    const deferredFields = deferral ? { deferred: true, deferredReason: deferral } : {};
                    if (modulePath != null) {
                        // `const { a, b: c } = await import('m')` binds the
                        // module's named exports like a static import does
                        // (fix #423, swr `const { preload } = await
                        // import('swr')` in a test).
                        const names = [], renames = [];
                        // `{ default: x }` reads the module's default value,
                        // as `import x from 'm'` (and `require('m')`) does.
                        let defaultLocal = null;
                        let holder = node.parent;
                        while (holder && (holder.type === 'parenthesized_expression' ||
                            holder.type === 'await_expression')) holder = holder.parent;
                        const pattern = holder?.type === 'variable_declarator' ? holder.childForFieldName('name') : null;
                        if (pattern?.type === 'object_pattern' && holder.childForFieldName('value') &&
                            node.startIndex >= holder.childForFieldName('value').startIndex) {
                            for (let i = 0; i < pattern.namedChildCount; i++) {
                                const prop = pattern.namedChild(i);
                                if (prop.type === 'shorthand_property_identifier_pattern') names.push(prop.text);
                                else if (prop.type === 'pair_pattern') {
                                    const key = prop.childForFieldName('key');
                                    const val = prop.childForFieldName('value');
                                    if (key?.type !== 'property_identifier' || val?.type !== 'identifier') continue;
                                    if (key.text === 'default') { defaultLocal = val.text; continue; }
                                    names.push(key.text);
                                    if (val.text !== key.text) renames.push({ original: key.text, local: val.text });
                                }
                            }
                        }
                        imports.push({ module: modulePath, names, type: 'dynamic', line, dynamic: false,
                            ...deferredFields, ...(renames.length > 0 && { renames }) });
                        if (defaultLocal) {
                            imports.push({ module: modulePath, names: [defaultLocal], type: 'dynamic', line,
                                dynamic: false, defaultLike: true, ...deferredFields });
                        }
                    } else {
                        imports.push({ module: firstArg.text, names: [], type: 'dynamic', line, dynamic: true,
                            ...deferredFields });
                    }
                }
            }
            return true;
        }

        return true;
    });

    // Attach aliases to the imports array for buildInheritanceGraph resolution
    if (importAliases) imports.aliases = importAliases;
    return imports;
}

/**
 * Return the local symbol created or referenced by a statically-owned
 * CommonJS property assignment. Dynamic expressions deliberately return
 * undefined: `exports.x = factory()` and `exports.x = other.y` may be
 * re-exports or arbitrary values, so they are not exclusion-grade identity.
 */
function cjsAssignedLocalName(valueNode, exposedName) {
    if (!valueNode) return undefined;
    if (valueNode.type === 'identifier') return valueNode.text;
    if (['function_expression', 'generator_function', 'arrow_function', 'class']
        .includes(valueNode.type)) {
        return valueNode.childForFieldName('name')?.text || exposedName;
    }
    return undefined;
}

/**
 * Find all exports in JavaScript/TypeScript code using tree-sitter AST
 * @param {string} code - Source code to analyze
 * @param {object} parser - Tree-sitter parser instance
 * @returns {Array<{name: string, type: string, line: number, source?: string}>}
 */
function findExportsInCode(code, parser) {
    const tree = parseTree(parser, code);
    const exports = [];

    traverseTreeCached(tree.rootNode, (node) => {
        const split = splitExportDeclaration(node, parser);
        const statement = split?.statement || moduleExportStatement(node, parser);
        if (statement) {
            const line = node.startPosition.row + 1;
            node = statement;
            let source = null;
            // Keep nested declarations for namespace analysis. They do
            // not introduce independent names on the enclosing module.
            const scope = node.parent?.type === 'statement_block' && node.parent.parent;
            let namespaceMember;
            if (['internal_module', 'module', 'ambient_declaration'].includes(scope?.type)) {
                let owner = scope.parent;
                while (['ambient_declaration', 'export_statement', 'expression_statement'].includes(owner?.type)) {
                    owner = owner.parent;
                }
                // Only immediate members of a top-level namespace can
                // surface through an assignment such as "export = Ns".
                namespaceMember = (owner?.type === 'program' && scope.childForFieldName('name')?.text) || true;
            }
            const before = exports.length;
            const expose = detail => exports.push(namespaceMember ? { ...detail, namespaceMember } : detail);

            // Check for re-export source
            for (let i = 0; i < node.namedChildCount; i++) {
                const child = node.namedChild(i);
                if (child.type === 'string') {
                    source = esmSource(child);
                }
            }

            // Check for export * from 'x'
            const star = source && starExport(node);
            if (star) {
                // A namespace export exposes ONLY its alias, never flattened
                // names from the source (#218). Comments can surround 'as'.
                const alias = star.type === 'namespace_export' &&
                    star.namedChildren.find(child => child.type !== 'comment')?.text;
                expose({ name: '*', type: 're-export-all', line, source,
                    ...(alias && { alias }), ...(hasTypeKeyword(node) && { isTypeExport: true }) });
                return true;
            }

            // Check for export clause: export { a, b } or export { a } from 'x'
            for (let i = 0; i < node.namedChildCount; i++) {
                const child = node.namedChild(i);
                if (child.type === 'export_clause') {
                    const typeOnly = hasTypeKeyword(node);
                    for (let j = 0; j < child.namedChildCount; j++) {
                        const specifier = child.namedChild(j);
                        if (specifier.type === 'export_specifier') {
                            const nameNode = specifier.childForFieldName('name');
                            // Export rename: `export { _gt as gt }` — name keeps the
                            // local/source symbol (deadcode and re-export resolution
                            // key on it); alias carries the external name callers use.
                            const aliasNode = specifier.childForFieldName('alias');
                            if (nameNode) {
                                const exportType = source ? 're-export' : 'named';
                                expose({
                                    name: nameNode.text, type: exportType, line,
                                    ...(!node.hasError && (typeOnly || hasTypeKeyword(specifier)) && { isTypeExport: true }),
                                    ...(source && { source }),
                                    ...(aliasNode && aliasNode.text !== nameNode.text && { alias: aliasNode.text }),
                                });
                            }
                        }
                    }
                    return true;
                }
            }

            // Named/default exports: export function/class/const, export default function/class
            // Check if this is a default export by looking for the 'default' token
            let isDefaultExport = false;
            for (let ci = 0; ci < node.childCount; ci++) {
                if (node.child(ci).type === 'default') { isDefaultExport = true; break; }
            }
            for (let i = 0; i < node.namedChildCount; i++) {
                const child = split?.declaration || node.namedChild(i);
                if (child.type === 'function_declaration' || child.type === 'generator_function_declaration') {
                    const nameNode = child.childForFieldName('name');
                    if (nameNode) {
                        expose({ name: nameNode.text, type: isDefaultExport ? 'default' : 'named', line });
                    }
                } else if (child.type === 'class_declaration' || child.type === 'abstract_class_declaration') {
                    // tree-sitter-typescript emits abstract_class_declaration
                    // for `export abstract class X` — the symbol extractor
                    // knew the node type, the export scanner did not (fix
                    // #245: the class was never recorded as an export).
                    const nameNode = child.childForFieldName('name');
                    if (nameNode) {
                        expose({ name: nameNode.text, type: isDefaultExport ? 'default' : 'named', line });
                    }
                } else if (child.type === 'ambient_declaration') {
                    // export declare function/class/const X — the ambient
                    // wrapper holds the real declaration (fix #245).
                    for (let j = 0; j < child.namedChildCount; j++) {
                        const inner = child.namedChild(j);
                        const nameNode = inner.childForFieldName?.('name');
                        if (nameNode) {
                            expose({ name: nameNode.text, type: 'named', line });
                        } else if (inner.type === 'lexical_declaration' || inner.type === 'variable_declaration') {
                            for (let k = 0; k < inner.namedChildCount; k++) {
                                const d = inner.namedChild(k);
                                const n = d.type === 'variable_declarator' && d.childForFieldName('name');
                                if (n && n.type === 'identifier') {
                                    expose({ name: n.text, type: 'named', line, isVariable: true, declKind: 'declare' });
                                }
                            }
                        }
                    }
                } else if (child.type === 'internal_module' || child.type === 'module') {
                    // export namespace Geo { ... } — the NAMESPACE is the
                    // importable name; its inner members are reached as
                    // Geo.member (fix #245: only inner names were listed,
                    // none of them importable).
                    const nameNode = child.childForFieldName('name');
                    if (nameNode) {
                        expose({ name: nameNode.text, type: 'named', line });
                    }
                } else if (child.type === 'type_alias_declaration') {
                    // export type X = ...
                    const nameNode = child.childForFieldName('name');
                    if (nameNode) {
                        expose({ name: nameNode.text, type: 'named', line, isTypeExport: true });
                    }
                } else if (child.type === 'interface_declaration') {
                    // export interface X { ... }
                    const nameNode = child.childForFieldName('name');
                    if (nameNode) {
                        expose({ name: nameNode.text, type: isDefaultExport ? 'default' : 'named', line, isTypeExport: true });
                    }
                } else if (child.type === 'enum_declaration') {
                    // export enum X { ... }
                    const nameNode = child.childForFieldName('name');
                    if (nameNode) {
                        expose({ name: nameNode.text, type: 'named', line });
                    }
                } else if (child.type === 'lexical_declaration' || child.type === 'variable_declaration') {
                    // Determine declaration kind from AST (const/let/var)
                    let declKind = 'var';
                    if (child.type === 'lexical_declaration') {
                        const firstChild = child.child(0);
                        if (firstChild) declKind = firstChild.text; // 'const' or 'let'
                    }
                    for (let j = 0; j < child.namedChildCount; j++) {
                        const declarator = child.namedChild(j);
                        if (declarator.type === 'variable_declarator') {
                            const nameNode = declarator.childForFieldName('name');
                            if (nameNode && nameNode.type === 'identifier') {
                                // Extract type annotation from AST (TypeScript)
                                const typeNode = declarator.childForFieldName('type');
                                const typeAnnotation = typeNode ? typeNode.text.replace(/^\s*:\s*/, '') : null;
                                expose({ name: nameNode.text, type: 'named', line, isVariable: true, declKind, typeAnnotation });
                            } else if (['array_pattern', 'object_pattern'].includes(nameNode?.type) && !nameNode.hasError) {
                                // Only the binding targets are exported. Keys,
                                // defaults and a whole-pattern type are not.
                                const targets = [];
                                collectPatternNames(nameNode, targets, true);
                                for (const target of targets) {
                                    expose({ name: target.text, type: 'named', line: target.startPosition.row + 1,
                                        isVariable: true, declKind, typeAnnotation: null });
                                }
                            }
                        }
                    }
                } else if (child.type === 'function_expression' || child.type === 'arrow_function' ||
                           child.type === 'class' || child.type === 'identifier') {
                    // export default ...
                    const name = child.type === 'identifier' ? child.text : 'default';
                    const assignment = !isDefaultExport && node.children.some(c => c.type === '=');
                    expose({ name, type: 'default', line, ...(assignment && { exportAssignment: true }) });
                }
            }

            // Check for export default with no declaration child found
            if (isDefaultExport && exports.length === before) {
                expose({ name: 'default', type: 'default', line });
            }

            return true;
        }

        // CommonJS module.exports
        if (node.type === 'assignment_expression') {
            const leftNode = node.childForFieldName('left');
            if (leftNode && leftNode.type === 'member_expression') {
                const objNode = leftNode.childForFieldName('object');
                const propNode = leftNode.childForFieldName('property');

                if (objNode && propNode) {
                    // module.exports = ...
                    if (objNode.text === 'module' && propNode.text === 'exports') {
                        const line = node.startPosition.row + 1;
                        const rightNode = node.childForFieldName('right');
                        if (rightNode && rightNode.type === 'object') {
                            // module.exports = { a, b }
                            for (let i = 0; i < rightNode.namedChildCount; i++) {
                                const prop = rightNode.namedChild(i);
                                if (prop.type === 'shorthand_property_identifier') {
                                    exports.push({ name: prop.text, localName: prop.text, type: 'module.exports', line });
                                } else if (prop.type === 'pair') {
                                    const key = prop.childForFieldName('key');
                                    const value = prop.childForFieldName('value');
                                    if (key) {
                                        const localName = cjsAssignedLocalName(value, key.text);
                                        exports.push({
                                            name: key.text,
                                            ...(localName && { localName }),
                                            type: 'module.exports',
                                            line,
                                        });
                                    }
                                } else if (prop.type === 'method_definition') {
                                    // Shorthand methods are exports too
                                    // (fix #252 — `module.exports =
                                    // { doThing(x) {} }` was invisible to the
                                    // export list, so deadcode audited a
                                    // require()-reachable function).
                                    const mName = prop.childForFieldName('name');
                                    if (mName) exports.push({ name: mName.text, localName: mName.text, type: 'module.exports', line });
                                } else if (prop.type === 'spread_element') {
                                    // CommonJS barrel: `module.exports = {
                                    // ...require('./public') }`. This is the
                                    // CJS equivalent of `export * from` and
                                    // must retain its SOURCE so namespace
                                    // calls through the barrel can establish
                                    // name ownership. A dynamic spread stays
                                    // an explicitly unmodelable CJS surface.
                                    const source = jsLiteralRequireModule(prop.namedChild(0));
                                    if (source) {
                                        exports.push({ name: '*', type: 're-export-all', line, source });
                                    } else {
                                        exports.push({
                                            name: '*',
                                            type: 'module.exports',
                                            line,
                                        });
                                    }
                                }
                            }
                        } else if (rightNode && rightNode.type === 'identifier') {
                            // module.exports = something
                            exports.push({ name: rightNode.text, localName: rightNode.text,
                                type: 'module.exports', defaultLike: true, line });
                        } else {
                            // A named function/class expression still exports
                            // one callable default. Preserve its LOCAL symbol
                            // identity so `require('./mod')()` resolves back
                            // to the declaration; anonymous expressions use
                            // the parser's synthetic `default` symbol.
                            const localName = rightNode &&
                                ['function_expression', 'generator_function', 'class'].includes(rightNode.type)
                                ? rightNode.childForFieldName('name')?.text
                                : undefined;
                            exports.push({ name: 'default',
                                ...(localName && { localName }),
                                type: 'module.exports', defaultLike: true, line });
                        }
                        return true;
                    }

                    // exports.name = ...
                    if (objNode.text === 'exports') {
                        const line = node.startPosition.row + 1;
                        const rightNode = node.childForFieldName('right');
                        const localName = cjsAssignedLocalName(rightNode, propNode.text);
                        exports.push({
                            name: propNode.text,
                            ...(localName && { localName }),
                            type: 'exports',
                            line,
                        });
                        return true;
                    }

                    // module.exports.name = ...
                    if (objNode.type === 'member_expression' && objNode.text === 'module.exports') {
                        const line = node.startPosition.row + 1;
                        const rightNode = node.childForFieldName('right');
                        const localName = cjsAssignedLocalName(rightNode, propNode.text);
                        exports.push({ name: propNode.text,
                            ...(localName && { localName }),
                            type: 'module.exports', line });
                        return true;
                    }
                }
            }
            return true;
        }

        return true;
    });

    return exports;
}

// Preserve namespace references for module-aware rename. A same-named
// parameter or a local instance does not inherit the import.
function jsDecoratorMember(node) {
    if (!appliedDecorator(node)) {
        // The JS grammar can split @(x.hook) before a class into an
        // isolated @ error followed by a parenthesized expression.
        if (node.parent?.type !== 'parenthesized_expression') return false;
        let expr = node.parent;
        while (expr.parent?.type === 'parenthesized_expression') expr = expr.parent;
        const stmt = expr.parent;
        if (stmt?.type !== 'expression_statement' || stmt.nextNamedSibling?.type !== 'class_declaration') return false;
        const marker = stmt.previousNamedSibling;
        if (marker?.type !== 'ERROR' || marker.childCount !== 1 || marker.firstChild?.type !== '@') return false;
    }
    const receiver = node.childForFieldName('object');
    if (receiver?.type !== 'identifier') return true;
    const binding = declarationVisibleAt(receiver, receiver.text);
    return binding?.spec?.type !== 'namespace_import' &&
        !(binding?.kind === 'declarator' && isImportInitializerNode(binding.value));
}

/** A shorthand property of a module export object (`module.exports = { f }`, `export default { f }`). */
function jsExportObjectShorthand(node) {
    const object = node.parent;
    if (object?.type !== 'object') return false;
    const holder = object.parent;
    if (holder?.type === 'export_statement') return true;
    if (holder?.type !== 'assignment_expression' ||
        !sameNode(holder.childForFieldName('right'), object)) return false;
    const left = holder.childForFieldName('left')?.text?.replace(/\s+/g, '') || '';
    return left === 'module.exports' || left === 'exports' ||
        left.startsWith('module.exports.') || left.startsWith('exports.');
}

/**
 * Find all usages of a name in code using AST
 * @param {string} code - Source code
 * @param {string} name - Symbol name to find
 * @param {object} parser - Tree-sitter parser instance
 * @param {object} [tree] - Pre-parsed tree (per-operation cache); parsed here when absent
 * @returns {Array<{line: number, column: number, usageType: string}>}
 */
function findUsagesInCode(code, name, parser, tree, options = {}) {
    tree = tree || parseTree(parser, code);
    const usages = [];
    // Lexical scope verdicts (fix #392) only for refactoring internals.
    const scopeMemo = options.lexicalScopes ? new Map() : null;

    visitNameNodes(tree, code, name, (node) => {
        // A literal bracket key is the member token of an ordinary call.
        // Keep it in the same ground-set bucket as the dotted spelling.
        const literal = node.type === 'string' || node.type === 'template_string' ? node
            : node.parent?.type === 'string' || node.parent?.type === 'template_string' ? node.parent : null;
        let key = literal;
        while (key && JS_VALUE_WRAPPERS.has(key.parent?.type)) key = key.parent;
        const computed = key?.parent;
        if (computed?.type === 'subscript_expression' && sameNode(computed.childForFieldName('index'), key) &&
            sameNode(unwrapValueExpression(key, true), literal) && jsMemberName(computed) === name) {
            const call = computed.parent;
            const receiver = computed.childForFieldName('object');
            usages.push({ line: node.startPosition.row + 1, column: node.startPosition.column,
                usageType: (call?.type === 'call_expression' && sameNode(call.childForFieldName('function'), computed)) ||
                    jsDecoratorMember(computed) ? 'call' : 'reference',
                ...(['identifier', 'this', 'super'].includes(receiver?.type) && { receiver: receiver.text }) });
            return true;
        }
        // Look for identifier, property_identifier (method names in obj.method() calls),
        // private_property_identifier (#method definitions and calls),
        // type_identifier (TypeScript type annotations), shorthand_property_identifier_pattern
        // (destructured names in `const { name } = require(...)`), and
        // shorthand_property_identifier (value-position shorthand — CJS export
        // objects `module.exports = { helper }` and option objects `f({ helper })`
        // reference the symbol but produced no usage record at all, fix #241)
        const isIdentifier = node.type === 'identifier' || node.type === 'property_identifier' ||
            node.type === 'private_property_identifier' ||
            node.type === 'type_identifier' || node.type === 'shorthand_property_identifier_pattern' ||
            node.type === 'shorthand_property_identifier';
        if (!isIdentifier || node.text !== name) {
            return true;
        }

        const line = node.startPosition.row + 1;
        const column = node.startPosition.column;
        const parent = node.parent;

        // Classify based on parent node
        let usageType = 'reference';
        let importAliasLocal = false;

        if (parent) {
            // Import: identifier inside import_specifier or import_clause
            if (parent.type === 'import_specifier' ||
                parent.type === 'import_clause' ||
                parent.type === 'namespace_import') {
                usageType = 'import';
                // `import { g as f }`: f is the importer's local alias.
                const imported = parent.type === 'import_specifier' ? parent.childForFieldName('name') : null;
                if (imported && sameNode(parent.childForFieldName('alias'), node) && imported.text !== node.text) {
                    importAliasLocal = true;
                }
            }
            // `const { default: name } = await import('m')` / `require('m')`:
            // the local of the module's default value is an import (fix #423).
            else if (parent.type === 'pair_pattern' && sameNode(parent.childForFieldName('value'), node) &&
                     parent.childForFieldName('key')?.text === 'default' &&
                     parent.parent?.type === 'object_pattern' &&
                     parent.parent.parent?.type === 'variable_declarator' &&
                     sameNode(parent.parent.parent.childForFieldName('name'), parent.parent) &&
                     isImportInitializerNode(parent.parent.parent.childForFieldName('value'))) {
                usageType = 'import';
            }
            // Call: identifier is function in call_expression
            else if (parent.type === 'call_expression' &&
                     sameNode(parent.childForFieldName('function'), node)) {
                usageType = 'call';
            }
            // TypeScript can recover the receiver of
            // @(new Service().hook) as ERROR ending with the dot,
            // leaving the applied name as its identifier sibling.
            else if (node.type === 'identifier' && parent.type === 'parenthesized_expression' &&
                parent.hasError && appliedDecorator(parent) && node.previousNamedSibling?.type === 'ERROR' &&
                node.previousNamedSibling.lastChild?.type === '.') {
                usageType = 'call';
            }
            // New expression: identifier is constructor
            else if (parent.type === 'new_expression' &&
                     sameNode(parent.childForFieldName('constructor'), node)) {
                usageType = 'call';
            }
            // Definition: function name in declaration
            else if ((parent.type === 'function_declaration' ||
                      parent.type === 'generator_function_declaration') &&
                     sameNode(parent.childForFieldName('name'), node)) {
                usageType = 'definition';
            }
            // Definition: variable name in declarator (left side of =).
            // When the right side is require()/import() the line IS the import
            // of the symbol — `const Service = require('./service')` classified
            // as 'definition' made the project's only import invisible (fix #241).
            else if (parent.type === 'variable_declarator' &&
                     sameNode(parent.childForFieldName('name'), node)) {
                usageType = 'definition';
                let value = parent.childForFieldName('value');
                if (value && value.type === 'await_expression') {
                    value = value.namedChild(0);
                }
                // Unwrap require('./x').member — still an import binding
                if (value && value.type === 'member_expression') {
                    // `const f = require('m').g`: f is a local alias of g.
                    if (value.childForFieldName('property')?.text !== node.text) importAliasLocal = true;
                    value = value.childForFieldName('object');
                }
                if (value && value.type === 'call_expression') {
                    const func = value.childForFieldName('function');
                    if (func && (func.text === 'require' || func.type === 'import')) {
                        usageType = 'import';
                    }
                }
            }
            // Definition: class name
            else if (parent.type === 'class_declaration' &&
                     sameNode(parent.childForFieldName('name'), node)) {
                usageType = 'definition';
            }
            // Definition: method name
            else if (parent.type === 'method_definition' &&
                     sameNode(parent.childForFieldName('name'), node)) {
                usageType = 'definition';
            }
            // Definition: function expression name (named function expressions)
            else if (parent.type === 'function' &&
                     sameNode(parent.childForFieldName('name'), node)) {
                usageType = 'definition';
            }
            // Require: identifier is the name in require('...')
            else if (parent.type === 'call_expression') {
                const func = parent.childForFieldName('function');
                if (func && func.text === 'require') {
                    // This is inside require(), check if it's the name being assigned
                    const grandparent = parent.parent;
                    if (grandparent && grandparent.type === 'variable_declarator' &&
                        grandparent.childForFieldName('name')?.text === name) {
                        usageType = 'import';
                    }
                }
            }
            // Destructured require: const { name } = require('...')
            else if (node.type === 'shorthand_property_identifier_pattern' &&
                     parent.type === 'object_pattern') {
                // Check if the object_pattern is part of a variable_declarator with require()
                const declarator = parent.parent;
                if (declarator && declarator.type === 'variable_declarator') {
                    let value = declarator.childForFieldName('value');
                    // `const { name } = await import('m')` (fix #423).
                    while (value && (value.type === 'await_expression' ||
                        value.type === 'parenthesized_expression')) value = value.namedChild(0);
                    if (value && value.type === 'call_expression') {
                        const func = value.childForFieldName('function');
                        if (func && (func.text === 'require' || func.type === 'import')) {
                            usageType = 'import';
                        }
                    }
                }
            }
            // Property access (method call): a.name() - the name after dot
            else if (parent.type === 'member_expression' &&
                     sameNode(parent.childForFieldName('property'), node)) {
                // Preserve the receiver and let the project-aware usage layer
                // decide ownership. A spelling such as `util` or `path` can be
                // either a standard module or a local project namespace, which
                // cannot be decided correctly from this file's AST alone.
                const object = parent.childForFieldName('object');
                // Check if this is a method call
                const grandparent = parent.parent;
                if (grandparent?.type === 'call_expression' || jsDecoratorMember(parent)) {
                    usageType = 'call';
                } else {
                    usageType = 'reference';
                }
                // Track receiver for member expressions (obj.name → receiver = 'obj')
                if (object && ['identifier', 'this', 'super'].includes(object.type)) {
                    usages.push({ line, column, usageType, receiver: object.text });
                    return true;
                }
            }
            // JSX component usage: <Component /> or <Component>...</Component>
            else if (parent.type === 'jsx_self_closing_element' || parent.type === 'jsx_opening_element') {
                usageType = /^[A-Z]/.test(node.text) ? 'call' : 'intrinsic';
            }
        }

        // Where a bare reference resolves (fix #392).
        const scope = scopeMemo && usageType === 'reference'
            ? scopeFields(referenceScope(node, 'javascript', scopeMemo)) : null;
        // An object-literal shorthand `{ name }` is a key AND a reference to
        // the binding (fix #397): a rename of the binding keeps the key
        // (`{ name: renamed }`), except in a module's export object, whose
        // keys are the export names a rename follows into every importer.
        const shorthandProperty = scopeMemo && node.type === 'shorthand_property_identifier' &&
            !jsExportObjectShorthand(node);
        usages.push({ line, column, usageType, ...scope, ...(shorthandProperty && { shorthandProperty: true }),
            ...(importAliasLocal && usageType === 'import' && { importAlias: true }) });
        return true;
    });

    return usages;
}

const _JS_LIFECYCLE_METHODS = new Set([
    'render', 'componentDidMount', 'componentDidUpdate', 'componentWillUnmount',
    'getDerivedStateFromProps', 'getDerivedStateFromError', 'componentDidCatch',
    'getSnapshotBeforeUpdate', 'shouldComponentUpdate',
    'connectedCallback', 'disconnectedCallback', 'attributeChangedCallback', 'adoptedCallback'
]);


// The functions JavaScript runners declare tests with (mocha, jest, vitest,
// node:test and the runners that copy them).
const TEST_SUITE_APIS = new Set(['describe', 'suite', 'context', 'xdescribe', 'fdescribe', 'xcontext']);
const TEST_CASE_APIS = new Set(['it', 'test', 'specify', 'xit', 'fit', 'xtest', 'xspecify']);
// Members that keep a call a declaration of the same thing.
const TEST_API_MODIFIERS = new Set(['only', 'skip', 'todo', 'concurrent', 'sequential', 'serial', 'parallel',
    'failing', 'fails', 'fixme', 'slow']);
// Members whose call returns the declaring function: it.each(rows)(title, fn).
const TEST_API_TABLES = new Set(['each', 'for']);
const TEST_API_CONDITIONS = new Set(['runIf', 'skipIf', 'if']);
const FUNCTION_NODES = new Set(['function_declaration', 'function_expression', 'function', 'arrow_function',
    'generator_function', 'generator_function_declaration', 'method_definition']);
// Modules whose import says which runner executes a test file.
const TEST_RUNNER_MODULES = new Map([
    ['node:test', 'node-test'], ['test', 'node-test'],
    ['vitest', 'vitest'],
    ['@jest/globals', 'jest'],
    ['mocha', 'mocha'],
    ['bun:test', 'bun'], ['@playwright/test', 'playwright'], ['ava', 'ava'], ['tap', 'tap'],
    ['uvu', 'uvu'], ['@japa/runner', 'japa'], ['cypress', 'cypress'], ['tape', 'tape'],
]);
// Modules whose default export is itself the function that declares a test.
const TEST_CALLABLE_MODULES = new Set(['node:test', 'test', 'ava', 'tape']);
// Functions the runners call before the tests of a suite or of a file.
const TEST_SETUP_HOOKS = new Set(['before', 'beforeEach', 'beforeAll', 'suiteSetup', 'setup']);
// Objects every script can read the runner's globals from.
const GLOBAL_OBJECTS = new Set(['globalThis', 'global', 'window', 'self']);
const WRAPPERS = new Set(['parenthesized_expression', 'as_expression', 'non_null_expression',
    'satisfies_expression', 'await_expression', 'type_assertion']);

function isTestApiName(name) {
    return TEST_SUITE_APIS.has(name) || TEST_CASE_APIS.has(name);
}

const BLOCK_SCOPES = new Set(['statement_block', 'for_statement', 'for_in_statement', 'catch_clause', 'switch_body']);
const CLASS_NODES = new Set(['class_declaration', 'abstract_class_declaration', 'class']);
// Declarations that exist for the type checker only.
const AMBIENT_NODES = new Set(['ambient_declaration', 'type_alias_declaration', 'interface_declaration',
    'function_signature']);
const DECLARING = new Set(['import_statement', 'lexical_declaration', 'variable_declaration',
    'function_declaration', 'generator_function_declaration', 'class_declaration', 'export_statement']);
// Values that are no function at all.
const PLAIN_VALUES = new Set(['number', 'string', 'template_string', 'true', 'false', 'null', 'undefined', 'regex']);
const BUILT_VALUES = new Set(['object', 'array', 'class', 'new_expression']);
const OTHER = Object.freeze({ other: true });
const UNREAD = Object.freeze({ unread: true });
// The nodes the binder does something at; any other is only walked through.
const BINDER_NODES = new Set([...AMBIENT_NODES, ...FUNCTION_NODES, ...CLASS_NODES, ...BLOCK_SCOPES,
    'class_static_block', 'with_statement', 'import_statement', 'lexical_declaration', 'variable_declaration',
    'enum_declaration', 'internal_module', 'module', 'assignment_expression', 'augmented_assignment_expression',
    'update_expression', 'call_expression']);

/** Every name a binding pattern introduces. */
function patternNames(pattern, out = []) {
    if (!pattern) return out;
    switch (pattern.type) {
        case 'identifier': case 'shorthand_property_identifier_pattern':
            out.push(pattern.text);
            return out;
        case 'assignment_pattern': case 'object_assignment_pattern':
            return patternNames(pattern.childForFieldName('left'), out);
        case 'pair_pattern':
            return patternNames(pattern.childForFieldName('value'), out);
        case 'required_parameter': case 'optional_parameter':
            return patternNames(pattern.childForFieldName('pattern'), out);
        case 'object_pattern': case 'array_pattern': case 'rest_pattern': case 'formal_parameters':
            for (const child of pattern.namedChildren) patternNames(child, out);
            return out;
        default:
            return out;
    }
}

/**
 * What names are bound to, as far as declaring tests goes, by the rules of
 * the language's own scopes, read once for the whole file. A name belongs
 * to the scope that declares it: `var` and a function declaration to the
 * function around them wherever they stand in it, `let`, `const` and a
 * class to their block, a parameter, a caught value and a loop variable to
 * what they head. Every write to a name counts, wherever it stands: the
 * declaration, an assignment (in a nested function too), a destructuring
 * assignment, an update. A name written once holds that value; a name
 * written more than once holds a value only when every write gives the
 * same one, else it is not read. A name no scope of the file binds is the
 * runner's global when it is spelled like one, unless the file writes that
 * global or hands the global object to something. Inside `with`, and in a
 * function that calls `eval`, names can be bound at run time: not read.
 *
 * A value is the runner's function under any name ({ api }), a module or
 * object its functions are read from ({ namespace }), something that is
 * provably neither ({ other }; `calls` says whether it is a function), or
 * something this cannot read ({ unread }): a call through the last two is
 * no test. "helpers.exported(module, name)" says what a project module
 * exports under a name.
 */
function createTestBinder(helpers, root) {
    const literal = node => node && node.type === 'string' ? node.text.slice(1, -1) : null;
    // Every call of the file in source order, with the scope it stands in
    // and the function it stands in; every function, with the one around it.
    const calls = [];
    const functions = new Map();
    const pending = [];
    const writtenGlobals = new Set();
    let globalsHandedOver = false;
    const newScope = parent => ({ parent, names: new Map(), dynamic: false });
    const bindingIn = (scope, name) => {
        let binding = scope.names.get(name);
        if (!binding) {
            binding = { name, writes: [] };
            scope.names.set(name, binding);
        }
        return binding;
    };
    const lookup = (scope, name) => {
        for (let current = scope; current; current = current.parent) {
            const binding = current.names.get(name);
            if (binding) return { binding };
            if (current.dynamic) return { dynamic: true };
        }
        return null;
    };
    const top = newScope(null);
    const fixed = value => ({ kind: 'fixed', value });

    const declarePattern = (target, pattern, value, env) => {
        if (!pattern) return;
        if (pattern.type === 'identifier') {
            const binding = bindingIn(target, pattern.text);
            if (value) binding.writes.push({ kind: 'value', node: value, env });
            return;
        }
        if (pattern.type !== 'object_pattern') {
            for (const name of patternNames(pattern)) bindingIn(target, name).writes.push({ kind: 'unknown', node: value, env });
            return;
        }
        for (const property of pattern.namedChildren) {
            let key = null;
            let local = null;
            if (property.type === 'shorthand_property_identifier_pattern') {
                key = local = property.text;
            } else if (property.type === 'pair_pattern') {
                const keyNode = property.childForFieldName('key');
                const valueNode = property.childForFieldName('value');
                if (keyNode && keyNode.type !== 'computed_property_name') key = keyNode.text.replace(/^['"]|['"]$/g, '');
                if (valueNode && valueNode.type === 'identifier') local = valueNode.text;
            }
            if (key && local) bindingIn(target, local).writes.push({ kind: 'member', node: value, env, key });
            else for (const name of patternNames(property)) bindingIn(target, name).writes.push({ kind: 'unknown', node: value, env });
        }
    };

    const declareImport = (node, scope) => {
        // `import type` binds no value.
        if (node.children.some(child => child.type === 'type')) return;
        const required = node.namedChildren.find(child => child.type === 'import_require_clause');
        if (required) {
            const local = required.namedChildren.find(child => child.type === 'identifier');
            const from = literal(required.namedChildren.find(child => child.type === 'string'));
            if (local) bindingIn(scope, local.text).writes.push({ kind: 'import', module: from, imported: null });
            return;
        }
        const moduleName = literal(node.childForFieldName('source'));
        const clause = node.namedChildren.find(child => child.type === 'import_clause');
        for (const part of (clause && clause.namedChildren) || []) {
            if (part.type === 'identifier') {
                // A default import: the runner module itself where its
                // default is the declaring function.
                bindingIn(scope, part.text).writes.push({
                    kind: 'import', module: moduleName,
                    imported: TEST_RUNNER_MODULES.has(moduleName) ? null : 'default',
                });
            } else if (part.type === 'namespace_import') {
                const local = part.namedChildren.find(child => child.type === 'identifier');
                if (local) bindingIn(scope, local.text).writes.push({ kind: 'import', module: moduleName, imported: null });
            } else if (part.type === 'named_imports') {
                for (const spec of part.namedChildren) {
                    const imported = spec.childForFieldName('name');
                    const alias = spec.childForFieldName('alias');
                    if (!imported || spec.children.some(child => child.type === 'type')) continue;
                    bindingIn(scope, (alias || imported).text).writes.push({
                        kind: 'import', module: moduleName, imported: imported.text,
                    });
                }
            }
        }
    };

    // Batch the named nodes that can affect a binding. Tree-sitter returns
    // them in preorder, so child scopes consume their own ranges, and
    // the outer walk skips anything the binder deliberately leaves unread
    // (e.g. ambient declarations or a declaration's left-hand side).
    // Recovery can produce empty or overlapping ranges. Walk the actual
    // children there, without relying on ranges.
    const candidates = root.hasError ? null : root.descendantsOfType([...BINDER_NODES]);
    let cursor = 0;
    const within = (parent, scope, varScope, fn, includeParent = false) => {
        if (!candidates) {
            if (includeParent) build(parent, scope, varScope, fn);
            else for (const child of parent.namedChildren) build(child, scope, varScope, fn);
            return;
        }
        const start = parent.startIndex, end = parent.endIndex;
        while (cursor < candidates.length && candidates[cursor].startIndex < end) {
            const node = candidates[cursor++];
            if (node.startIndex < start || !node.isNamed ||
                (!includeParent && node.startIndex === start && sameNode(node, parent))) continue;
            const limit = node.endIndex;
            build(node, scope, varScope, fn);
            while (cursor < candidates.length && candidates[cursor].startIndex < limit) cursor++;
        }
    };

    const buildFunction = (node, scope, varScope, around) => {
        const fn = { parent: around };
        functions.set(node.id, fn);
        const declaration = node.type === 'function_declaration' || node.type === 'generator_function_declaration';
        const name = node.childForFieldName('name');
        let outer = scope;
        if (declaration && name) {
            if (scope === varScope || scope.bodyOf === varScope) {
                // Hoisted: one binding with the function's `var`s.
                bindingIn(varScope, name.text).writes.push(fixed({ other: true, calls: true }));
            } else {
                // In a block: the block's own, and outside it too where
                // the file is not strict (not decided here).
                bindingIn(scope, name.text).writes.push(fixed({ other: true, calls: true }));
                bindingIn(varScope, name.text).writes.push({ kind: 'maybe', outer: varScope.parent });
            }
        } else if (name && node.type !== 'method_definition') {
            // The name of a function expression is its own, inside it.
            outer = newScope(scope);
            bindingIn(outer, name.text).writes.push(fixed({ other: true, calls: true }));
        }
        const own = newScope(outer);
        const parameters = node.childForFieldName('parameters') || node.childForFieldName('parameter');
        for (const parameter of patternNames(parameters)) bindingIn(own, parameter).writes.push({ kind: 'parameter' });
        if (parameters) within(parameters, own, own, fn);
        const body = node.childForFieldName('body');
        if (body && body.type === 'statement_block') {
            const inner = newScope(own);
            inner.bodyOf = own;
            within(body, inner, own, fn);
        } else if (body) {
            within(body, own, own, fn, true);
        }
    };

    const build = (node, scope, varScope, fn) => {
        // A node with nothing inside declares, writes and calls nothing;
        // most others only hold the ones that do.
        if (node.namedChildCount === 0) return;
        const type = node.type;
        if (!BINDER_NODES.has(type)) {
            within(node, scope, varScope, fn);
            return;
        }
        if (AMBIENT_NODES.has(type)) return;
        if (FUNCTION_NODES.has(type)) {
            buildFunction(node, scope, varScope, fn);
            return;
        }
        if (CLASS_NODES.has(type)) {
            const name = node.childForFieldName('name');
            let inner = scope;
            if (name && type === 'class') {
                inner = newScope(scope);
                bindingIn(inner, name.text).writes.push(fixed(OTHER));
            } else if (name) {
                bindingIn(scope, name.text).writes.push(fixed(OTHER));
            }
            within(node, inner, varScope, fn);
            return;
        }
        if (type === 'class_static_block') {
            const own = newScope(scope);
            within(node, own, own, fn);
            return;
        }
        if (BLOCK_SCOPES.has(type)) {
            const own = newScope(scope);
            if (type === 'catch_clause') {
                for (const name of patternNames(node.childForFieldName('parameter'))) {
                    bindingIn(own, name).writes.push(fixed(OTHER));
                }
            } else if (type === 'for_in_statement') {
                const left = node.childForFieldName('left');
                const kind = node.childForFieldName('kind');
                const names = left && left.type === 'identifier' ? [left.text] : patternNames(left);
                const from = { kind: 'unknown', node: node.childForFieldName('right'), env: scope };
                for (const name of names) {
                    if (!kind) pending.push({ name, scope, write: from });
                    else bindingIn(kind.text === 'var' ? varScope : own, name).writes.push(from);
                }
            }
            within(node, own, varScope, fn);
            return;
        }
        if (type === 'with_statement') {
            // Any name inside may be a property of the object.
            const own = newScope(scope);
            own.dynamic = true;
            within(node, own, varScope, fn);
            return;
        }
        if (type === 'import_statement') {
            declareImport(node, scope);
            return;
        }
        if (type === 'lexical_declaration' || type === 'variable_declaration') {
            const target = type === 'variable_declaration' ? varScope : scope;
            for (const declarator of node.namedChildren) {
                if (declarator.type !== 'variable_declarator') continue;
                const value = declarator.childForFieldName('value');
                declarePattern(target, declarator.childForFieldName('name'), value, scope);
                if (value) within(value, scope, varScope, fn, true);
            }
            return;
        }
        if (type === 'enum_declaration' || type === 'internal_module' || type === 'module') {
            const name = node.childForFieldName('name');
            if (name && name.type === 'identifier') bindingIn(scope, name.text).writes.push(fixed(OTHER));
        } else if (type === 'assignment_expression' || type === 'augmented_assignment_expression') {
            const left = node.childForFieldName('left');
            const right = node.childForFieldName('right');
            const plain = type === 'assignment_expression';
            if (left && left.type === 'identifier') {
                pending.push({
                    name: left.text, scope,
                    write: plain ? { kind: 'value', node: right, env: scope } : { kind: 'unknown' },
                });
            } else if (left && (left.type === 'member_expression' || left.type === 'subscript_expression')) {
                // globalThis.it = ...: the global of that name is written.
                const object = left.childForFieldName('object');
                const property = left.childForFieldName('property') || left.childForFieldName('index');
                if (object && object.type === 'identifier' && GLOBAL_OBJECTS.has(object.text)) {
                    const name = !property ? null : property.type === 'string' ? literal(property)
                        : left.type === 'member_expression' ? property.text : null;
                    pending.push({ global: name, object: object.text, scope });
                }
            } else if (left) {
                for (const name of patternNames(left)) {
                    pending.push({ name, scope, write: { kind: 'unknown', node: right, env: scope } });
                }
            }
        } else if (type === 'update_expression') {
            const argument = node.childForFieldName('argument');
            if (argument && argument.type === 'identifier') {
                pending.push({ name: argument.text, scope, write: { kind: 'unknown' } });
            }
        } else if (type === 'call_expression') {
            calls.push({ node, scope, fn });
            const callee = node.childForFieldName('function');
            if (callee && callee.type === 'identifier' && callee.text === 'eval') pending.push({ evalIn: varScope, scope });
            // Object.assign(globalThis, ...), Object.defineProperty(global,
            // 'it', ...): the globals they name are written; which ones,
            // where the names are not written out, is not read. Any other
            // call handed the global object is taken to leave the
            // runner's functions alone.
            const method = callee && callee.type === 'member_expression' &&
                /^(Object|Reflect)$/.test(callee.childForFieldName('object')?.text || '')
                ? callee.childForFieldName('property')?.text : null;
            const args = method && node.childForFieldName('arguments');
            const target = args && args.firstNamedChild;
            if (target && target.type === 'identifier' && GLOBAL_OBJECTS.has(target.text)) {
                const values = args.namedChildren;
                const keysOf = object => object.namedChildren.map(member =>
                    member.type === 'shorthand_property_identifier' ? member.text
                        : member.type === 'pair' && member.childForFieldName('key')?.type !== 'computed_property_name'
                            ? member.childForFieldName('key').text.replace(/^['"]|['"]$/g, '') : null);
                let names = null;
                if (method === 'defineProperty' || method === 'set') {
                    names = [values[1] && values[1].type === 'string' ? literal(values[1]) : null];
                } else if (method === 'assign' || method === 'defineProperties') {
                    names = values.slice(1).flatMap(source => source.type === 'object' ? keysOf(source) : [null]);
                }
                for (const name of names || []) pending.push({ global: name, object: target.text, scope });
            }
        }
        within(node, scope, varScope, fn);
    };

    within(root, top, top, null);
    for (const entry of pending) {
        if (entry.write) {
            const found = lookup(entry.scope, entry.name);
            if (found && found.binding) found.binding.writes.push(entry.write);
            else writtenGlobals.add(entry.name);
        } else if (entry.evalIn) {
            if (!lookup(entry.scope, 'eval')) entry.evalIn.dynamic = true;
        } else if (!lookup(entry.scope, entry.object)) {
            if (entry.global) writtenGlobals.add(entry.global);
            else globalsHandedOver = true;
        }
    }

    const requiredModule = (node, scope) => {
        if (!node || node.type !== 'call_expression') return null;
        const callee = node.childForFieldName('function');
        if (!callee || callee.type !== 'identifier' || callee.text !== 'require' || lookup(scope, 'require')) return null;
        const args = node.childForFieldName('arguments');
        return args && args.namedChildren.length === 1 ? literal(args.namedChildren[0]) : null;
    };
    /** What a module gives: as a whole (name null) or under one name. */
    const fromModule = (moduleName, name) => {
        if (TEST_RUNNER_MODULES.has(moduleName)) {
            if (name == null) {
                return {
                    namespace: true, runner: true,
                    ...(TEST_CALLABLE_MODULES.has(moduleName) && { callable: 'test' }),
                };
            }
            return isTestApiName(name) ? { api: name, runner: true } : OTHER;
        }
        if (name == null) return { namespace: true, module: moduleName };
        const exported = helpers.exported ? helpers.exported(moduleName, name) : null;
        if (exported) return exported;
        // A module that is not read: a name spelled like the runner's
        // function may be it, and may not.
        return isTestApiName(name) ? UNREAD : OTHER;
    };
    const sameValue = (a, b) => !!a.other === !!b.other && !!a.unread === !!b.unread && a.api === b.api &&
        !!a.namespace === !!b.namespace && a.module === b.module && !!a.runner === !!b.runner &&
        a.callable === b.callable && a.calls === b.calls && !!a.global === !!b.global &&
        (a.modifiers || []).join() === (b.modifiers || []).join();
    const globalNamed = name => {
        if (writtenGlobals.has(name) || globalsHandedOver) return UNREAD;
        return { api: name };
    };
    const writeValue = (write, name) => {
        switch (write.kind) {
            case 'fixed': return write.value;
            case 'parameter': return isTestApiName(name) ? UNREAD : OTHER;
            case 'import': return fromModule(write.module, write.imported);
            case 'value': return valueOf(write.node, write.env, name);
            case 'member': {
                const from = write.node ? resolve(write.node, write.env) : null;
                if (from && from.namespace && from.module) return fromModule(from.module, write.key);
                if (from && from.namespace && from.global) return isTestApiName(write.key) ? globalNamed(write.key) : OTHER;
                if (from && from.namespace) return isTestApiName(write.key) ? { api: write.key, runner: from.runner } : OTHER;
                if (!write.node || PLAIN_VALUES.has(write.node.type) || (from && (from.api || from.other))) return OTHER;
                return isTestApiName(write.key) ? UNREAD : OTHER;
            }
            case 'maybe': {
                // A function declared in a block may also be the name
                // outside it: what that name held before decides.
                const before = lookup(write.outer, name);
                const held = before && before.binding ? valueOfBinding(before.binding) : null;
                if (before && before.dynamic) return UNREAD;
                if (held) return held.api || held.namespace || held.unread ? UNREAD : OTHER;
                return isTestApiName(name) ? UNREAD : OTHER;
            }
            default:
                // A value this does not follow (a loop's element, an
                // update, a pattern): the runner's function only where
                // the name or what it is taken from says so.
                return isTestApiName(name) || (write.node && mentionsRunner(write.node, write.env)) ? UNREAD : OTHER;
        }
    };
    const valueOfBinding = binding => {
        if (binding.value !== undefined) return binding.value;
        // A write that reads the name itself (x = x.trim()) says nothing
        // by that: the other writes decide.
        if (binding.resolving) return OTHER;
        binding.resolving = true;
        let value;
        if (binding.writes.length === 0) {
            // Declared and never written: undefined.
            value = { other: true, calls: false };
        } else {
            const values = binding.writes.map(write => writeValue(write, binding.name));
            value = values.every(each => sameValue(each, values[0])) ? values[0]
                : values.some(each => each.unread || each.api || each.namespace) ? UNREAD : OTHER;
        }
        binding.resolving = false;
        binding.value = value;
        return value;
    };
    /** What an expression stands for, or null when it is none of the forms read. */
    const resolve = (node, scope, depth = 0) => {
        if (!node || depth > 8) return null;
        if (WRAPPERS.has(node.type)) return resolve(node.namedChildren[0], scope, depth + 1);
        if (node.type === 'identifier' || node.type === 'shorthand_property_identifier') {
            const found = lookup(scope, node.text);
            if (found && found.binding) return valueOfBinding(found.binding);
            if (found && found.dynamic) return UNREAD;
            if (GLOBAL_OBJECTS.has(node.text)) return { namespace: true, global: true };
            return isTestApiName(node.text) ? globalNamed(node.text) : null;
        }
        if (node.type === 'call_expression') {
            const name = requiredModule(node, scope);
            return name == null ? null : fromModule(name, null);
        }
        if (node.type === 'member_expression') {
            const object = resolve(node.childForFieldName('object'), scope, depth + 1);
            const property = node.childForFieldName('property');
            if (!object || !property || object.other) return null;
            if (object.unread) return UNREAD;
            if (object.api) {
                if (isTestApiName(property.text)) return { ...object, api: property.text };
                if (TEST_API_MODIFIERS.has(property.text)) {
                    return { ...object, modifiers: [...(object.modifiers || []), property.text] };
                }
                return null;
            }
            if (object.namespace) {
                if (object.module) return fromModule(object.module, property.text);
                if (isTestApiName(property.text)) {
                    return object.global ? globalNamed(property.text) : { api: property.text, runner: object.runner };
                }
                // The callable default of a runner module carries members too.
                if (object.callable && TEST_API_MODIFIERS.has(property.text)) {
                    return { api: object.callable, runner: object.runner, modifiers: [property.text] };
                }
            }
        }
        return null;
    };
    /** Does an expression name the runner's function or module anywhere? */
    const mentionsRunner = (node, scope) => {
        if (FUNCTION_NODES.has(node.type)) return false;
        if (node.type === 'identifier' || node.type === 'call_expression' || node.type === 'member_expression') {
            const value = resolve(node, scope);
            if (value && (value.unread || (value.runner && (value.api || value.namespace)))) return true;
        }
        return node.namedChildren.some(child => mentionsRunner(child, scope));
    };
    /** A value an initializer stands for, or what an unreadable one leaves. */
    const valueOf = (node, scope, name) => {
        const resolved = resolve(node, scope);
        if (resolved) return resolved;
        if (!node) return { other: true, calls: false };
        if (node.type !== 'class' && FUNCTION_NODES.has(node.type)) return { other: true, calls: true };
        if (PLAIN_VALUES.has(node.type)) return { other: true, calls: false };
        // A value made here is not the runner's function; one that holds
        // the runner's names can hand them on.
        if (BUILT_VALUES.has(node.type)) return mentionsRunner(node, scope) ? UNREAD : { other: true, calls: false };
        return isTestApiName(name) || mentionsRunner(node, scope) ? UNREAD : OTHER;
    };
    /** Is the name a callee starts with one this cannot read? */
    const unreadAt = (node, scope) => {
        let base = node;
        while (base && (base.type === 'member_expression' || base.type === 'call_expression' || WRAPPERS.has(base.type))) {
            base = base.type === 'member_expression' ? base.childForFieldName('object')
                : base.type === 'call_expression' ? base.childForFieldName('function') : base.namedChildren[0];
        }
        if (!base || base.type !== 'identifier') return false;
        const value = resolve(base, scope);
        return !!value && !!value.unread;
    };
    /**
     * The modules the name a callee starts with is taken from (an import,
     * a require, a member of one), or of a require called in place.
     */
    const modulesOf = (node, scope) => {
        let base = node;
        while (base && (base.type === 'member_expression' || WRAPPERS.has(base.type) ||
            (base.type === 'call_expression' && requiredModule(base, scope) == null))) {
            base = base.type === 'member_expression' ? base.childForFieldName('object')
                : base.type === 'call_expression' ? base.childForFieldName('function') : base.namedChildren[0];
        }
        if (!base) return [];
        if (base.type === 'call_expression') return [requiredModule(base, scope)];
        if (base.type !== 'identifier') return [];
        const found = lookup(scope, base.text);
        const out = [];
        for (const write of (found && found.binding ? found.binding.writes : [])) {
            if (write.kind === 'import' && write.module != null) out.push(write.module);
            else if ((write.kind === 'value' || write.kind === 'member') && write.node) {
                const required = requiredModule(write.node, write.env);
                if (required != null) out.push(required);
            }
        }
        return out;
    };
    /**
     * Is a callee a runner's setup hook: one of their names, bound by
     * nothing in the file (the runner's global) or by an import from a
     * runner's module.
     */
    const setupHookAt = (node, scope) => {
        if (!node || node.type !== 'identifier' || !TEST_SETUP_HOOKS.has(node.text)) return false;
        const found = lookup(scope, node.text);
        if (found && found.dynamic) return true;
        if (!found || !found.binding) return true;
        const writes = found.binding.writes;
        return writes.length > 0 && writes.every(write => {
            if (write.kind === 'import') return TEST_RUNNER_MODULES.has(write.module);
            if ((write.kind === 'value' || write.kind === 'member') && write.node) {
                const required = requiredModule(write.node, write.env);
                return required != null && TEST_RUNNER_MODULES.has(required);
            }
            return false;
        });
    };
    return {
        top, resolve, fromModule, unreadAt, calls, mentionsRunner, modulesOf, setupHookAt,
        /** The record of a function node: `parent` is the function around it. */
        functionOf: node => functions.get(node.id) || null,
        /** What a name declared at the top of the file holds, or undefined. */
        bound: name => top.names.has(name) ? valueOfBinding(top.names.get(name)) : undefined,
        /** A function's own name, with no assignments that could rename the value. */
        declaresFunction: (node, scope) => {
            const writes = lookup(scope, node.text)?.binding?.writes;
            return writes?.length > 0 && writes.every(write => write.kind === 'fixed' && write.value.calls);
        },
        /** The one value a name is bound to where it is used ({ node, scope }), or null. */
        valueAt: (node, scope) => {
            if (!node || node.type !== 'identifier') return null;
            const found = lookup(scope, node.text);
            const writes = found && !found.dynamic && found.binding ? found.binding.writes : [];
            return writes.length === 1 && writes[0].kind === 'value' && writes[0].node
                ? { node: writes[0].node, scope: writes[0].env } : null;
        },
    };
}

/** The file's binder, built once for every question asked of the file. */
function testBinderOf(helpers, tree) {
    const cache = helpers.cache;
    if (cache && cache.has('testBinder')) return cache.get('testBinder');
    const binder = createTestBinder(helpers, tree.rootNode);
    if (cache) cache.set('testBinder', binder);
    return binder;
}

/** The declaring call a call node is, or null: { kind, table, rows, skip, todo, only, sometimes }. */
function testApiCall(node, resolve) {
    let callee = node.childForFieldName('function');
    let table = false;
    let rows = null;
    let sometimes = false;
    if (callee && callee.type === 'call_expression') {
        // it.each(rows)(...), it.skipIf(cond)(...)
        const inner = callee.childForFieldName('function');
        if (!inner || inner.type !== 'member_expression') return null;
        const property = inner.childForFieldName('property');
        if (!property) return null;
        if (TEST_API_TABLES.has(property.text)) {
            table = true;
            // The table: the call's argument, or the template it is tagged with.
            const given = callee.childForFieldName('arguments');
            rows = !given ? null : given.type === 'template_string' ? given : given.namedChildren[0] || null;
        } else if (TEST_API_CONDITIONS.has(property.text)) sometimes = true;
        else return null;
        callee = inner.childForFieldName('object');
    }
    const resolved = resolve(callee);
    if (!resolved) return null;
    const api = resolved.api || (resolved.namespace && resolved.callable) || null;
    if (!api) return null;
    const modifiers = resolved.modifiers || [];
    return {
        kind: TEST_SUITE_APIS.has(api) ? 'suite' : 'test',
        table, rows, sometimes,
        skip: /^x/.test(api) || modifiers.includes('skip'),
        todo: modifiers.includes('todo'),
        only: modifiers.includes('only') || api === 'fit' || api === 'fdescribe',
    };
}

// Evidence against a sibling selector only. Never promote a computed
// title to a literal or execute a user function to obtain its value.
function testTitleValue(node) {
    let remaining = 64;
    function read(expr) {
        const part = unwrapValueExpression(expr, true);
        if (!part || part.hasError || --remaining < 0) return null;
        if (part.type === 'identifier') return read(jsConstValue(part));
        if (part.type === 'number') {
            if (/^0\d/.test(part.text)) return null;
            const n = Number(part.text.replaceAll('_', ''));
            return Number.isFinite(n) ? n : null;
        }
        if (part.type === 'binary_expression' && part.childForFieldName('operator')?.text === '+') {
            const left = read(part.childForFieldName('left'));
            const right = read(part.childForFieldName('right'));
            return left == null || right == null ? null : left + right;
        }
        if (part.type === 'template_string') {
            let result = '';
            for (const token of part.namedChildren) {
                const value = token.type === 'template_substitution'
                    ? read(token.namedChildren.find(child => child.type !== 'comment'))
                    : decodeJsSpelling(token.text.replace(/\r\n?/g, '\n'), true);
                if (value == null) return null;
                result += value;
            }
            return result;
        }
        return cookedStringLiteral(part)?.name ?? null;
    }
    return read(node);
}

// Literal Jest/Vitest tables expose several concrete titles. Format
// primitive cells only. No assumption about values supplied at runtime.
function testTableTitles(rows, pattern, runner, budget) {
    if (typeof pattern !== 'string' || !/[%$]/.test(pattern)) return null;
    let table = unwrapValueExpression(rows, true);
    if (table?.type === 'identifier') table = unwrapValueExpression(jsConstValue(table), true);
    if (table?.type !== 'array') return null;
    // Repeated references to one large array must not expand without
    // bound. Retain the file command when title uniqueness is too costly.
    budget.rows -= table.namedChildCount;
    if (budget.rows < 0) return null;
    const titles = new Set();
    let rowIndex = 0;
    for (const row of table.namedChildren) {
        if (row.type === 'comment') continue;
        const cells = row.type === 'array' ? row.namedChildren.filter(c => c.type !== 'comment') : [row];
        let next = 0, known = true;
        const fields = new Map();
        if (row.type === 'object') {
            for (const pair of row.namedChildren) {
                if (pair.type === 'comment') continue;
                const key = pair.type === 'pair' && classMethodName(pair.childForFieldName('key'));
                if (!key) { fields.clear(); break; }
                fields.set(key, pair.childForFieldName('value'));
            }
        }
        let available = budget.chars;
        const name = pattern.replace(/%([%#$sijdf])|\$([a-zA-Z_]\w*)/g, (token, spec, key) => {
            if (available < 0) return '';
            if (spec === '%') return '%';
            if (spec === '#') return String(rowIndex);
            if (spec === '$') return String(rowIndex + 1);
            const value = testTitleValue(key ? fields.get(key) : cells[next++]);
            if (value == null) { known = false; return token; }
            if (typeof value === 'string') available -= value.length;
            if (key) {
                // Vitest prints quotes around strings in named columns.
                if (runner === 'vitest' && typeof value === 'string') {
                    return "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";
                }
                return String(value);
            }
            if (spec === 's') return String(value);
            if (spec === 'j') return JSON.stringify(value);
            if (spec === 'i') return String(parseInt(value, 10));
            if (spec === 'f') return String(parseFloat(value));
            return String(Number(value));
        });
        budget.chars = Math.min(available, budget.chars - name.length);
        if (budget.chars < 0) return null;
        if (known && name !== pattern) titles.add(name);
        rowIndex++;
    }
    return titles.size ? [...titles] : null;
}

// Node names an unnamed test after its body. Jest and Vitest can use
// a function as a title. These names are possible clashes with literals,
// never selectors of their own.
function testCallbackName(node, scope, binder) {
    let inferred = null;
    const seen = new Set();
    node = unwrapValueExpression(node, true);
    while (node?.type === 'identifier') {
        if (seen.has(node.id)) return null;
        seen.add(node.id);
        const held = binder.valueAt(node, scope);
        if (!held) return binder.declaresFunction(node, scope) ? decodeJsSpelling(node.text, false) : null;
        inferred = node;
        node = unwrapValueExpression(held.node, true);
        scope = held.scope;
    }
    if (!node || !FUNCTION_NODES.has(node.type)) return null;
    const name = node.childForFieldName('name') || inferred;
    return name ? decodeJsSpelling(name.text, false) : '<anonymous>';
}

/** Whether a literal is truthy: true, false, or null when it is no literal. */
function literalTruth(node) {
    if (!node) return null;
    switch (node.type) {
        case 'true': return true;
        case 'false': case 'null': case 'undefined': return false;
        case 'string': return node.text.length > 2;
        case 'template_string':
            return node.namedChildren.some(child => child.type === 'template_substitution') ? null : node.text.length > 2;
        case 'number': {
            const value = Number(node.text.replace(/_/g, '').replace(/n$/, ''));
            return Number.isNaN(value) ? null : value !== 0;
        }
        case 'parenthesized_expression': return literalTruth(node.namedChildren[0]);
        default: return null;
    }
}

/**
 * What an options object of a declaring call says: 'skip' (a skip or todo
 * whose value is a truthy literal), 'sometimes' (one whose value is not a
 * literal, a shorthand, a spread, a computed key that is not a string) or
 * null (none, or a falsy literal: an empty reason does not skip).
 */
function declaredSkip(values, hasCallback) {
    const options = values.find(value => value.type === 'object');
    if (!options) return null;
    let answer = null;
    const weaker = () => {
        if (answer !== 'skip') answer = 'sometimes';
    };
    for (const pair of options.namedChildren) {
        if (pair.type === 'spread_element') {
            weaker();
            continue;
        }
        if (pair.type === 'shorthand_property_identifier') {
            if (pair.text === 'skip' || (pair.text === 'todo' && !hasCallback)) weaker();
            continue;
        }
        if (pair.type !== 'pair') continue;
        const key = pair.childForFieldName('key');
        const value = pair.childForFieldName('value');
        if (!key || !value) continue;
        let name;
        if (key.type === 'computed_property_name') {
            const inner = key.namedChildren[0];
            if (!inner || inner.type !== 'string') {
                weaker();
                continue;
            }
            name = inner.text.slice(1, -1);
        } else {
            name = key.text.replace(/^['"]|['"]$/g, '');
        }
        if (name !== 'skip' && name !== 'todo') continue;
        // A todo with a body still runs it.
        if (name === 'todo' && hasCallback) continue;
        const truth = literalTruth(value);
        if (truth === true) answer = 'skip';
        else if (truth == null) weaker();
    }
    return answer;
}

/**
 * The tests a JavaScript or TypeScript file declares: calls of the
 * runners' declaring functions, found by what the callee is bound to at
 * the call (see createTestBinder), named by their literal titles and by
 * the suites whose callbacks hold them. A title that is not a literal, a
 * table of cases and a declaration inside a function that is not a
 * suite's callback are tests whose runtime names are not the written
 * ones; the last exist only where that function is called.
 *
 * The body of a test is whatever is passed for it: a function written in
 * place, or any other expression (a named function, a member, the result
 * of a call), which is taken to be a function unless the name is bound in
 * the file to something that is none. A test given no body at all has
 * nothing to execute. A test marked skip (or inside a skipped suite) is
 * declared and not executed; options that are not written out as an
 * object in the call may skip it. "only" is the mark as written; "parent"
 * is the index of the suite a unit stands in (-1: the file), so each
 * runner's own rule for focus can be applied. "open" says the file calls
 * through a name that may be the runner's function and is not read, or
 * hands the runner's function to something: it holds tests this did not
 * see. "calledModules" are the modules whose functions the file calls
 * outside a test: one that declares tests when called gives them to
 * this file ("calledWhenCalled": from inside a function of the file, so
 * to whoever calls that function).
 *
 * A declaration exists as often as the statement that makes it runs, up
 * to the function that holds it: in a branch, a handler or after a
 * statement that may leave (a return, a throw) it runs only sometimes; in
 * a loop it stands for several tests, and for none when the loop does not
 * run. A table of cases is read where it is written out, here or in the
 * one value its name is bound to: an empty one declares nothing (jest
 * refuses the file: "emptyTable"), one that is not written out may be
 * empty.
 */
function testUnits(fileEntry, helpers) {
    const tree = helpers.tree();
    if (!tree) return null;
    const binder = testBinderOf(helpers, tree);
    const units = [];
    const titleBudget = { rows: 16384, chars: 1024 * 1024 };
    // ---- where a declaration stands in the flow of its function ----
    const CLASS_NODES = new Set(['class_declaration', 'class', 'class_body', 'abstract_class_declaration']);
    // Can running a statement leave the function it stands in: a return,
    // a throw that no handler around it catches, process.exit.
    const leaves = (node, caught = false) => {
        if (FUNCTION_NODES.has(node.type) || CLASS_NODES.has(node.type)) return false;
        if (node.type === 'return_statement') return true;
        if (node.type === 'throw_statement') return !caught;
        if (node.type === 'call_expression') {
            const callee = node.childForFieldName('function');
            if (callee && callee.type === 'member_expression' && callee.childForFieldName('object')?.text === 'process' &&
                callee.childForFieldName('property')?.text === 'exit') return true;
        }
        if (node.type === 'try_statement') {
            const handled = !!node.childForFieldName('handler');
            return node.namedChildren.some(child => leaves(child,
                caught || (handled && sameNode(child, node.childForFieldName('body')))));
        }
        return node.namedChildren.some(child => leaves(child, caught));
    };
    const leaveMemo = new Map(); // id of a block -> where its first statement that may leave it ends
    const leavesBefore = (block, statement) => {
        if (!leaveMemo.has(block.id)) {
            const first = block.namedChildren.find(statement => leaves(statement));
            leaveMemo.set(block.id, first ? first.endIndex : Infinity);
        }
        return statement.startIndex >= leaveMemo.get(block.id);
    };
    const flowMemo = new Map();
    /**
     * What the statements around a call say, up to the function or the
     * file that holds it: it runs only `sometimes`, or as often as a loop
     * does (`several`).
     */
    const flowOf = (node, scope) => {
        if (flowMemo.has(node.id)) return flowMemo.get(node.id);
        let sometimes = false;
        let several = false;
        for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
            if (FUNCTION_NODES.has(parent.type) || CLASS_NODES.has(parent.type)) break;
            const is = field => sameNode(parent.childForFieldName(field), child);
            switch (parent.type) {
                case 'if_statement': case 'ternary_expression':
                    if (!is('condition')) sometimes = true;
                    break;
                case 'binary_expression':
                    if (is('right') && /^(&&|\|\||\?\?)$/.test(parent.childForFieldName('operator')?.text || '')) sometimes = true;
                    break;
                case 'switch_case':
                    if (!is('value')) sometimes = true;
                    break;
                case 'switch_default': case 'catch_clause':
                    sometimes = true;
                    break;
                case 'for_statement':
                    if (!is('initializer')) several = sometimes = true;
                    break;
                case 'for_in_statement':
                    if (is('body')) {
                        several = true;
                        // Over a list written out that holds something, the body runs.
                        if (!parent.children.some(part => part.type === 'of') ||
                            tableRows(parent.childForFieldName('right'), scope) !== 'rows') sometimes = true;
                    }
                    break;
                case 'while_statement':
                    several = sometimes = true;
                    break;
                case 'do_statement':
                    // The body runs once at least.
                    several = true;
                    break;
                case 'statement_block': case 'program':
                    if (leavesBefore(parent, child)) sometimes = true;
                    break;
                default: break;
            }
        }
        const answer = { sometimes, several };
        flowMemo.set(node.id, answer);
        return answer;
    };
    /** What a table of cases holds: 'rows', 'empty', or 'unread'. */
    const tableRows = (node, scope, depth = 0) => {
        if (!node || depth > 4) return 'unread';
        switch (node.type) {
            // A table written as a template has a heading and rows.
            case 'template_string': return 'rows';
            case 'parenthesized_expression': case 'as_expression': case 'satisfies_expression': case 'non_null_expression':
                return tableRows(node.namedChildren[0], scope, depth + 1);
            case 'array': {
                const items = node.namedChildren.filter(item => item.type !== 'comment');
                if (items.length === 0) return 'empty';
                if (items.some(item => item.type !== 'spread_element')) return 'rows';
                const parts = items.map(item => tableRows(item.namedChildren[0], scope, depth + 1));
                return parts.includes('rows') ? 'rows' : parts.every(part => part === 'empty') ? 'empty' : 'unread';
            }
            case 'identifier': {
                const held = binder.valueAt(node, scope);
                return held ? tableRows(held.node, held.scope, depth + 1) : 'unread';
            }
            default: return 'unread';
        }
    };
    let emptyTable = false;
    // A call through a name that may be the runner's function and is not
    // read: a test this does not see.
    let unreadCall = false;
    let handedOver = false;
    const calledModules = new Set();
    const calledWhenCalled = new Set();
    const stoppedSuites = new Set(); // indexes of suites (-1: the file) a setup hook can skip
    /** Is a callee written the way a runner's declaring function is called? */
    const declaringShape = node => {
        if (!node) return false;
        if (node.type === 'identifier') return true;
        if (node.type === 'call_expression') return declaringShape(node.childForFieldName('function'));
        if (node.type !== 'member_expression') return false;
        const property = node.childForFieldName('property')?.text || '';
        return (isTestApiName(property) || TEST_API_MODIFIERS.has(property) || TEST_API_TABLES.has(property) ||
            TEST_API_CONDITIONS.has(property)) && declaringShape(node.childForFieldName('object'));
    };
    /** What an argument after the title is: a body, options, or neither. */
    const argumentKind = (value, scope) => {
        if (FUNCTION_NODES.has(value.type)) return 'function';
        if (value.type === 'object') return 'options';
        if (PLAIN_VALUES.has(value.type) || value.type === 'array') return 'value';
        if (value.type === 'spread_element') return 'expression';
        const held = binder.resolve(value, scope);
        if (held && held.other && held.calls === false) return 'held';
        return 'expression';
    };
    // Where a call stands: under the suites whose callbacks hold it, inside
    // a test, or inside a function that is no declaring call's callback
    // (then what it declares exists only where that function is called).
    const TOP = { suites: [], inTest: false, indirect: false };
    const owners = new Map(); // function record -> the declaring call whose callback it is
    const contexts = new Map();
    const contextOf = fn => {
        if (!fn) return TOP;
        if (!contexts.has(fn)) {
            const owner = owners.get(fn);
            contexts.set(fn, owner
                ? {
                    suites: owner.suite ? [...owner.context.suites, owner.suite] : owner.context.suites,
                    inTest: owner.context.inTest || owner.kind === 'test',
                    indirect: owner.context.indirect,
                }
                : { ...contextOf(fn.parent), indirect: true });
        }
        return contexts.get(fn);
    };
    for (const call of binder.calls) {
        const node = call.node;
        const api = testApiCall(node, callee => binder.resolve(callee, call.scope));
        if (!api) {
            const callee = node.childForFieldName('function');
            const where = contextOf(call.fn);
            // Inside a test nothing declares a test of the file: what a
            // runner takes there is a part of that test.
            if (where.inTest) continue;
            // A declaration is given a title or a body, and is called as
            // the runners' functions are (the name, a member that is one
            // of their names or marks): any other call through a name
            // that is not read declares nothing.
            if ((node.childForFieldName('arguments')?.namedChildCount || 0) > 0 && declaringShape(callee) &&
                binder.unreadAt(callee, call.scope)) unreadCall = true;
            // A setup hook that can skip (mocha's this.skip(), a skip of
            // the context a runner hands it), or whose body is not
            // written here: the tests of its suite run only sometimes.
            if (binder.setupHookAt(callee, call.scope)) {
                const given = (node.childForFieldName('arguments')?.namedChildren || []);
                const bodies = given.filter(value => FUNCTION_NODES.has(value.type));
                const unwritten = given.some(value => !FUNCTION_NODES.has(value.type) && !PLAIN_VALUES.has(value.type) &&
                    value.type !== 'object');
                const skips = part => ((part.type === 'property_identifier' || part.type === 'identifier' ||
                    part.type === 'shorthand_property_identifier_pattern') && part.text === 'skip') || part.namedChildren.some(skips);
                if (unwritten || bodies.some(skips)) {
                    const around = where.suites;
                    stoppedSuites.add(around.length > 0 ? around[around.length - 1].index : -1);
                }
                continue;
            }
            // The runner's function handed to something (an argument, a
            // list it is called through, call and apply): what declares
            // with it there is not seen.
            const handed = [node.childForFieldName('arguments'),
                callee && callee.type === 'member_expression' ? callee.childForFieldName('object') : null];
            if (handed.some(part => part && part.type !== 'identifier' && binder.mentionsRunner(part, call.scope)) ||
                (callee && callee.type === 'member_expression' && callee.childForFieldName('object').type === 'identifier' &&
                    /^(call|apply|bind)$/.test(callee.childForFieldName('property')?.text || '') &&
                    binder.mentionsRunner(callee.childForFieldName('object'), call.scope))) handedOver = true;
            // A function of another module called outside a test: tests
            // it declares when called are tests of this file, or, from a
            // function of this file, of whoever calls that.
            if (callee) {
                for (const name of binder.modulesOf(callee, call.scope)) (where.indirect ? calledWhenCalled : calledModules).add(name);
            }
            continue;
        }
        const ctx = contextOf(call.fn);
        const args = node.childForFieldName('arguments');
        const values = args ? args.namedChildren.filter(value => value.type !== 'comment') : [];
        // Recovery can leave a valid string node before an ERROR sibling
        // in what was meant to be a single argument.
        const literal = args?.hasError ? null : cookedStringLiteral(values[0]);
        const title = literal?.name ?? null;
        const nodeTest = helpers.runnerId === 'node-test';
        const first = unwrapValueExpression(values[0], true);
        const functionName = title == null && !args?.hasError && !api.table &&
            (nodeTest || helpers.runnerId === 'jest' || helpers.runnerId === 'vitest')
            ? testCallbackName(first, call.scope, binder) : null;
        // Node runs a function in the first position as the body. Jest
        // and Vitest take its name and run the second argument instead.
        // Retain options, spreads and otherwise unclassified inline bodies.
        let rest;
        if (functionName) rest = nodeTest ? [first] : values.slice(1);
        else if (first && (FUNCTION_NODES.has(first.type) || first.type === 'object' || first.type === 'spread_element')) {
            rest = [first, ...values.slice(1)];
        } else rest = values.slice(1);
        const callbackName = title === '' || (nodeTest && first?.type === 'object')
            ? testCallbackName(rest.at(-1), call.scope, binder) : functionName;
        const computed = title == null && !callbackName && !args?.hasError ? testTitleValue(first) : null;
        const collisionNames = api.table ? testTableTitles(api.rows, title ?? computed, helpers.runnerId, titleBudget)
            : typeof computed === 'string' ? [computed] : null;
        const kinds = rest.map(value => argumentKind(value, call.scope));
        const callback = rest.filter((value, i) => kinds[i] === 'function').pop() || null;
        const given = kinds.filter(kind => kind === 'expression').length;
        const hasBody = !!callback || given > 0;
        // A legacy escape participates in collisions with other titles,
        // but cannot itself justify a selector without knowing strictness.
        const dynamic = title == null || literal.legacy ? 'name-not-literal'
            : api.table ? 'generated-cases'
            : ctx.indirect || ctx.inTest ? 'declared-indirectly' : null;
        const flow = flowOf(node, call.scope);
        const rows = api.table ? tableRows(api.rows, call.scope) : 'rows';
        if (rows === 'empty') emptyTable = true;
        const option = declaredSkip(rest, hasBody);
        // Options that are not written out here: a name bound to
        // something that is no function, or an expression beside
        // the one that is the body.
        const optionsUnread = hasBody && (kinds.includes('held') || given > (callback ? 0 : 1));
        // A test with no body has nothing to execute (pending, todo).
        const skipped = api.skip || (api.kind === 'test' && !hasBody) || option === 'skip' || rows === 'empty' ||
            ctx.suites.some(suite => suite.skipped);
        const sometimes = api.sometimes || option === 'sometimes' || (optionsUnread && !skipped) ||
            flow.sometimes || rows === 'unread' ||
            ctx.indirect || ctx.inTest || ctx.suites.some(suite => suite.sometimes);
        const several = flow.several || ctx.suites.some(suite => suite.several);
        const index = units.length;
        const outer = ctx.suites[ctx.suites.length - 1];
        units.push({
            kind: api.kind, name: title, titled: true, suite: ctx.suites.map(suite => suite.name),
            ...(callbackName && { callbackName }),
            ...(collisionNames && { collisionNames }),
            ...((titleBudget.rows < 0 || titleBudget.chars < 0) && { titleOverflow: true }),
            line: node.startPosition.row + 1, startLine: node.startPosition.row + 1,
            endLine: node.endPosition.row + 1,
            sourceSpan: { start: node.startIndex, end: node.endIndex,
                startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
                startColumn: node.startPosition.column, endColumn: node.endPosition.column },
            parent: outer ? outer.index : -1,
            ...(api.only && { only: true }),
            ...(skipped && { skipped: true }),
            ...(sometimes && { conditional: true }),
            ...((dynamic || ctx.suites.some(suite => suite.dynamic)) && {
                dynamic: dynamic || 'suite-name-not-literal',
            }),
            // Declared by a statement that runs more than once.
            ...(several && { several: true }),
            // Declared where a function of the file is called, by whoever calls it.
            ...(ctx.indirect && { indirect: true }),
        });
        // The callback's body is where the suite's own declarations
        // are written, not a function apart.
        const held = callback ? binder.functionOf(callback) : null;
        if (held) {
            owners.set(held, {
                context: ctx, kind: api.kind,
                suite: api.kind === 'suite'
                    ? { name: title == null ? '' : title, dynamic: !!dynamic, skipped, sometimes, several, index } : null,
            });
        }
    }
    // A hook of a suite holds for every test in it, however deep.
    if (stoppedSuites.size > 0) {
        for (const unit of units) {
            if (unit.kind !== 'test' || unit.conditional) continue;
            for (let at = unit.parent; ; at = units[at].parent) {
                if (stoppedSuites.has(at)) {
                    unit.conditional = true;
                    break;
                }
                if (at === -1) break;
            }
        }
    }
    return {
        units,
        open: unreadCall || handedOver,
        ...(emptyTable && { emptyTable: true }),
        ...(calledModules.size > 0 && { calledModules: [...calledModules].sort() }),
        ...(calledWhenCalled.size > 0 && { calledWhenCalled: [...calledWhenCalled].sort() }),
        ...(units.some(unit => unit.only) && { focus: true }),
    };
}

/**
 * What a module exports under a name, as far as declaring tests goes: the
 * runner's function ({ api }), a namespace of it, something else
 * ({ other }), or null when no export of that name is read here.
 */
function testExport(fileEntry, helpers, name) {
    const tree = helpers.tree();
    if (!tree) return null;
    const binder = testBinderOf(helpers, tree);
    const top = binder.top;
    const settle = value => value && !value.unread ? value : null;
    const valueOf = node => {
        const resolved = binder.resolve(node, top);
        if (resolved) return resolved;
        return node && (PLAIN_VALUES.has(node.type) || BUILT_VALUES.has(node.type) || FUNCTION_NODES.has(node.type))
            ? OTHER : null;
    };
    const literal = node => node && node.type === 'string' ? node.text.slice(1, -1) : null;
    let found = null;
    for (const statement of tree.rootNode.namedChildren) {
        if (statement.type === 'expression_statement') {
            // module.exports = ..., module.exports.x = ..., exports.x = ...
            const assignment = statement.namedChildren[0];
            if (!assignment || assignment.type !== 'assignment_expression') continue;
            const left = assignment.childForFieldName('left');
            const right = assignment.childForFieldName('right');
            if (!left || !right) continue;
            const target = left.text.replace(/\s+/g, '');
            if (target === 'module.exports' || target === 'exports') {
                if (right.type === 'object') {
                    for (const property of right.namedChildren) {
                        if (property.type === 'shorthand_property_identifier' && property.text === name) {
                            found = valueOf(property);
                        } else if (property.type === 'pair') {
                            const key = property.childForFieldName('key');
                            if (key && key.text.replace(/^['"]|['"]$/g, '') === name) {
                                found = valueOf(property.childForFieldName('value'));
                            }
                        }
                    }
                } else {
                    const whole = binder.resolve(right, top);
                    if (whole && whole.namespace) {
                        found = whole.module ? binder.fromModule(whole.module, name)
                            : isTestApiName(name) ? { api: name, runner: whole.runner } : OTHER;
                    } else if (whole && whole.api && name === 'default') {
                        found = whole;
                    }
                }
            } else if (target === `module.exports.${name}` || target === `exports.${name}`) {
                found = valueOf(right);
            }
            continue;
        }
        if (statement.type !== 'export_statement') continue;
        const source = literal(statement.childForFieldName('source'));
        const clause = statement.namedChildren.find(child => child.type === 'export_clause');
        if (clause) {
            for (const spec of clause.namedChildren) {
                const local = spec.childForFieldName('name');
                const alias = spec.childForFieldName('alias');
                if (!local || (alias || local).text !== name) continue;
                found = source != null ? binder.fromModule(source, local.text)
                    : (binder.bound(local.text) || valueOf(local));
            }
        } else if (source != null && statement.children.some(child => child.type === '*')) {
            // export * from 'm': the name is whatever that module gives.
            const given = binder.fromModule(source, name);
            if (given && !given.other && !given.unread) found = given;
        } else {
            const declared = binder.bound(name);
            const declares = statement.namedChildren.some(child => DECLARING.has(child.type));
            if (declares && declared) found = declared;
        }
    }
    return settle(found);
}

/**
 * Classify a JS/TS symbol as a runtime entry point of a specific kind.
 * Returns 'framework' | null.
 *
 * - 'framework': React lifecycle methods (componentDidMount, etc.) and Web
 *                Components callbacks (connectedCallback, etc.) — invoked by
 *                the framework, not user code.
 *
 * Note: in JS/TS, test cases are framework calls (`it`, `test`, `describe`)
 * not function definitions, so they aren't classified as test entry points
 * here — `_addAffectedTestCases` in core/tracing.js handles them via call
 * detection rather than this predicate.
 *
 * Used by tracing/search so `affectedTests` only tags genuine test cases.
 */
function getEntryPointKind(symbol) {
    if (symbol.isMethod && _JS_LIFECYCLE_METHODS.has(symbol.name)) return 'framework';
    return null;
}

/**
 * Check if a symbol is a JS/TS-convention entry point.
 * These are framework lifecycle methods invoked by React or Web Components.
 */
function isEntryPoint(symbol) {
    return getEntryPointKind(symbol) !== null;
}

const CLASS_DECLARATION_NODES = new Set(['class_declaration', 'abstract_class_declaration', 'class']);

const isStaticMember = member => member.children.some(part => part.type === 'static');
const isHiddenMember = node => node.namedChildren.some(part =>
    part.type === 'accessibility_modifier' && part.text !== 'public');

// Passing the receiver as the thisArg to h.method.call(h, ...) is
// the same use as h.method(...). An arbitrary helper can mutate h.
function adapterThisArgument(node) {
    const args = node.parent;
    if (args.type !== 'arguments' || !sameNode(args.firstNamedChild, node)) return false;
    const fn = args.parent.childForFieldName('function');
    if (!['bind', 'call', 'apply'].includes(jsMemberName(fn))) return false;
    const method = fn.childForFieldName('object');
    return !!jsMemberName(method) && method.childForFieldName('object')?.text === node.text;
}

// A class can be patched through any alias, including Object.assign.call,
// destructuring or a saved prototype. Check the constructor binding and
// the instances derived from it. Follow local copies conservatively by
// spelling across scopes, in either source order, only to withdraw proof.
function adapterEscapes(tree, provider = false) {
    if (tree.rootNode.hasError) return null;
    const escaped = new Set(), values = new Set(), aliases = new Map(), instances = new Map();
    const link = (map, local, source) => {
        if (!map.has(local)) map.set(local, new Set());
        map.get(local).add(source);
    };
    for (const ref of tree.rootNode.descendantsOfType(['identifier', 'shorthand_property_identifier',
        'shorthand_property_identifier_pattern', 'member_expression', 'subscript_expression',
        'new_expression', 'this', 'with_statement'])) {
        if (ref.type === 'with_statement') return null;
        let node = ref;
        while (node.parent && JS_VALUE_WRAPPERS.has(node.parent.type)) node = node.parent;
        const parent = node.parent;
        const member = ref.type === 'member_expression' || ref.type === 'subscript_expression';
        const construction = ref.type === 'new_expression';
        const ctor = construction && ref.childForFieldName('constructor');
        const root = ctor?.type === 'member_expression' ? ctor.childForFieldName('object') : ctor;
        if (construction && root?.type !== 'identifier') continue;
        const name = decodeJsSpelling(construction ? root.text : member ? jsMemberName(ref) : ref.text, false);
        if (!name) continue;
        // A prototype recovered via an instance bypasses the import name.
        if (member && ['getPrototypeOf', '__proto__', 'constructor'].includes(name)) return null;
        if (provider && (ref.type === 'this' && !jsMemberName(parent) && !adapterThisArgument(node) ||
            member && name === 'prototype' && ref.childForFieldName('object')?.type === 'this')) return null;
        if (!member && !construction) {
            if (name === 'eval') return null;
            if (['import_specifier', 'import_clause', 'namespace_import'].includes(parent.type) ||
                provider && parent.type === 'export_specifier' ||
                parent.type === 'class_declaration' && sameNode(parent.childForFieldName('name'), node)) continue;
            const target = parent.type === 'member_expression' && sameNode(parent.childForFieldName('object'), node)
                ? parent : node;
            if (target.parent.type === 'new_expression' &&
                sameNode(target.parent.childForFieldName('constructor'), target)) continue;
            escaped.add(name);
        }
        if (['variable_declarator', 'field_definition', 'public_field_definition'].includes(parent.type)) {
            const id = parent.childForFieldName('name') || parent.childForFieldName('property');
            if (sameNode(id, node)) continue;
            if (['identifier', 'property_identifier', 'private_property_identifier'].includes(id?.type)) {
                link(construction ? instances : aliases, decodeJsSpelling(id.text, false), name);
                continue;
            }
        }
        if (jsMemberName(parent) && sameNode(parent.childForFieldName('object'), node) ||
            member && parent.type === 'call_expression' && sameNode(parent.childForFieldName('function'), node) ||
            adapterThisArgument(node)) continue;
        (construction ? escaped : values).add(name);
    }
    for (const name of values) {
        for (const source of aliases.get(name) || []) values.add(source);
        for (const owner of instances.get(name) || []) escaped.add(owner);
    }
    return escaped;
}

// An imported constructor can establish its own adapter-named method,
// never one inherited from Function.prototype. Compute all slots in one
// pass over a provider, even if a caller instantiates many of its classes.
function declaredAdapters(tree) {
    const root = tree.rootNode;
    const methods = new Map(), written = new Set(), seen = new Set();
    const escaped = adapterEscapes(tree, true);
    if (!escaped) return methods;
    for (const write of root.descendantsOfType(['assignment_expression', 'augmented_assignment_expression',
        'update_expression', 'for_in_statement', 'unary_expression', 'call_expression'])) {
        if (write.type === 'call_expression') {
            const fn = unwrapValueExpression(write.childForFieldName('function'), true);
            if (['assign', 'set', 'defineProperty', 'defineProperties', 'deleteProperty',
                'setPrototypeOf'].includes(decodeJsSpelling(jsMemberName(fn), false))) return methods;
            continue;
        }
        if (write.type === 'unary_expression' && write.firstChild.type !== 'delete') continue;
        const target = write.childForFieldName('left') || write.childForFieldName('argument');
        for (const member of target?.descendantsOfType(['member_expression', 'subscript_expression']) || []) {
            const name = decodeJsSpelling(jsMemberName(member), false);
            if (!name || name === 'prototype' || name === '__proto__') return methods;
            written.add(name);
        }
    }
    declarations: for (const statement of root.namedChildren) {
        const node = statement.type === 'export_statement' ? statement.childForFieldName('declaration') : statement;
        const owner = node?.childForFieldName('name')?.text;
        if (!owner) continue;
        if (seen.has(owner)) { methods.delete(owner); continue; }
        seen.add(owner);
        if (node.type !== 'class_declaration' || node.childForFieldName('decorator') ||
            statement.childForFieldName('decorator') || node.namedChildren.some(n => n.type === 'class_heritage') ||
            escaped.has(owner) || jsMayWriteModuleName(root, owner)) continue;
        const keys = new Set();
        for (const member of node.childForFieldName('body').namedChildren) {
            const name = member.childForFieldName('name') || member.childForFieldName('property');
            if (name?.type === 'computed_property_name' || member.type === 'decorator') continue declarations;
            const key = classMethodName(name);
            if (key === 'constructor' && (member.descendantsOfType('return_statement').length ||
                member.childForFieldName('parameters')?.namedChildren.some(p =>
                    p.children.some(c => c.type === 'accessibility_modifier' || c.type === 'readonly')))) continue declarations;
            if (!['bind', 'call', 'apply'].includes(key) || isStaticMember(member)) continue;
            if (keys.has(key) || member.type !== 'method_definition' || name.text !== key ||
                member.children.some(c => ['get', 'set', 'decorator'].includes(c.type))) continue declarations;
            if (!written.has(key)) keys.add(key);
        }
        if (keys.size) methods.set(owner, keys);
    }
    return methods;
}

/**
 * Does this class itself declare a private or protected INSTANCE member?
 * TypeScript then holds its values to that declaration: only its own
 * instances and those of its descendants are assignable to it. Without
 * one, anything with the class's members is a value of it: an object
 * literal, another class, and where a private member is inherited, any
 * class that inherits the same one. A static member belongs to the
 * constructor, a constructor parameter with a modifier is a member, and
 * the constructor's own modifier says who may call it, not what a value
 * has.
 *
 * @param {Set<number>} [ignoredLines] members that start on these lines
 *   are not counted: the class as it was before a change that added them
 */
function classHasNominalMember(classNode, ignoredLines = null) {
    const body = classNode && classNode.childForFieldName('body');
    if (!body) return false;
    const ignored = node => !!ignoredLines && ignoredLines.has(node.startPosition.row + 1);
    for (const member of body.namedChildren) {
        if (ignored(member) || isStaticMember(member)) continue;
        const name = member.childForFieldName('name');
        if (name && name.text === 'constructor') {
            const parameters = member.childForFieldName('parameters');
            for (const parameter of parameters ? parameters.namedChildren : []) {
                if (!ignored(parameter) && isHiddenMember(parameter)) return true;
            }
            continue;
        }
        if (isHiddenMember(member) || (name && name.type === 'private_property_identifier')) return true;
    }
    return false;
}

/**
 * A private identifier names the nearest enclosing class body declaring it,
 * independently of receiver type, inheritance and static storage. Gather
 * declarations first: a private name is visible throughout its class body.
 * Its getter, setter and any TS overloads all declare the same name.
 */
function privateRenameSites(tree, def, renameTo, ownerName, sameFile) {
    const name = decodeJsSpelling(def.name, false);
    if (!name || !tree) return null;
    if (name === renameTo) return { error: 'The new private name matches the current name.' };
    if (renameTo === '#constructor') return { error: '"#constructor" cannot be a private class member.' };
    const tokens = [];
    const oldScopes = new Set(), newScopes = new Set(), selected = new Set();
    for (const node of tree.rootNode.descendantsOfType('private_property_identifier')) {
        const key = decodeJsSpelling(node.text, false);
        if (key !== name && key !== renameTo) continue;
        const member = node.parent;
        const body = member?.parent;
        const declaration = body?.type === 'class_body' &&
            sameNode(node, member.childForFieldName('name') || member.childForFieldName('property'));
        const line = node.startPosition.row + 1;
        if (declaration) {
            (key === name ? oldScopes : newScopes).add(body.id);
            if (sameFile && node.text === def.name && line === (def.nameLine || def.startLine) &&
                (!ownerName || body.parent.childForFieldName('name')?.text === ownerName)) {
                if (body.hasError) return null;
                selected.add(body.id);
            }
        }
        tokens.push({ node, key, declaration, line });
    }
    if (sameFile && !selected.size) return null;
    if (selected.size > 1) return { error: 'This handle names private members in multiple classes. Select a class or put the declarations on separate lines.' };
    const [target] = selected;
    const lines = new Map();
    let conflict;
    for (const { node, key, declaration, line } of tokens) {
        let oldOwner, newOwner;
        for (let scope = node.parent; scope; scope = scope.parent) {
            if (scope.type !== 'class_body') continue;
            if (oldScopes.has(scope.id)) oldOwner ??= scope.id;
            if (newScopes.has(scope.id) || scope.id === target) newOwner ??= scope.id;
            if (oldOwner && newOwner) break;
        }
        if (key === renameTo) {
            // An unchanged access naming an outer private member can become
            // an access to this class's new name, even on an unedited line.
            if (sameFile && newOwner === target) {
                if (declaration) conflict = { line, reason: 'rename-target-conflict' };
                else conflict ||= { line, reason: 'rename-target-capture' };
            }
            continue;
        }
        if (!oldOwner) continue;
        if (!lines.has(line)) lines.set(line, { edits: [], kind: 'reference' });
        const site = lines.get(line);
        if (oldOwner !== target) continue;
        if (newOwner !== target) conflict ||= { line, reason: 'rename-target-capture' };
        if (declaration) site.kind = 'definition';
        else if (site.kind !== 'definition' && node.parent.type === 'member_expression' &&
            sameNode(node.parent, node.parent.parent?.childForFieldName('function'))) site.kind = 'call';
        site.edits.push({ column: node.startPosition.column, text: node.text });
    }
    return { lines, conflict };
}

/**
 * How the member `name` of a class, declared on `line`, takes part in the
 * class's type: `role` is 'instance' (a member of every value), 'optional'
 * (`m?(): T`) or 'static' (a member of the constructor); `hidden` is true
 * for a private, protected or `#` member, which no other code can name or
 * enumerate. null when the class body has no such member.
 */
function classMemberRole(classNode, name, line) {
    const body = classNode && classNode.childForFieldName('body');
    for (const member of body ? body.namedChildren : []) {
        const nameNode = member.childForFieldName('name');
        if (!nameNode || nameNode.text !== name) continue;
        if (line < member.startPosition.row + 1 || line > member.endPosition.row + 1) continue;
        const hidden = isHiddenMember(member) || nameNode.type === 'private_property_identifier';
        if (isStaticMember(member)) return { role: 'static', hidden };
        return { role: member.children.some(part => part.type === '?') ? 'optional' : 'instance', hidden };
    }
    return null;
}

// The comments the TypeScript scanner reads as directives. A directive
// starts its comment (`// @ts-ignore`, `/* @ts-ignore */`, the last line
// of a block comment) and is matched as a prefix (`@ts-ignored` is one);
// `@ts-nocheck` is a pragma of a `//` comment.
const TS_DIRECTIVE_LINE = /^\/\/\/?\s*@(?:ts-expect-error|ts-ignore)/;
const TS_DIRECTIVE_BLOCK = /^(?:\/|\*)*\s*@(?:ts-expect-error|ts-ignore)/;
// A file pragma: `// @name`, the name ending at a space or a colon.
const TS_FILE_PRAGMA = /^\/\/\/?\s*@([^\s:]+)/;

function lineCheckDirective(text) {
    if (text.startsWith('//')) return TS_DIRECTIVE_LINE.test(text);
    // TypeScript reads the final logical line of a block, including
    // carriage returns and the Unicode line and paragraph separators.
    const last = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r'),
        text.lastIndexOf('\u2028'), text.lastIndexOf('\u2029'));
    return TS_DIRECTIVE_BLOCK.test(text.slice(last + 1).trimStart());
}

/** The same scanner grammar used by check suppression and diff context. */
function checkFileDirectiveComment(text) {
    const pragma = text.startsWith('//') ? TS_FILE_PRAGMA.exec(text) : null;
    const name = pragma ? pragma[1].toLowerCase() : null;
    return name === 'ts-nocheck' || name === 'ts-check' ? 'leading' : null;
}
function checkDirectiveComment(text) {
    return lineCheckDirective(text) || checkFileDirectiveComment(text) !== null;
}

/** Lines that hold a directive comment, and whether the file is unchecked. */
function checkDirectives(root) {
    const lines = new Set();
    let unchecked = false;
    for (const comment of root.descendantsOfType('comment')) {
        const text = comment.text;
        const directive = lineCheckDirective(text);
        if (directive) lines.add(comment.endPosition.row + 1);
    }
    // `@ts-nocheck` and `@ts-check` are pragmas of the `//` comments
    // before the first token, read without regard to case: the last of
    // either decides.
    for (const first of root.children) {
        if (first.type === 'hash_bang_line') continue;
        if (first.type !== 'comment') break;
        const pragma = first.text.startsWith('//') ? TS_FILE_PRAGMA.exec(first.text) : null;
        const name = pragma ? pragma[1].toLowerCase() : null;
        if (name === 'ts-nocheck') unchecked = true;
        else if (name === 'ts-check') unchecked = false;
    }
    return { lines, unchecked };
}

/**
 * The line the compiler reports a break on: the token it underlines.
 *   arity        the callee's name (the property of a member call), or the
 *                first argument too many;
 *   import-name  the imported name; import-module: the module string;
 *   literal      the declared name of the variable the literal is assigned to.
 * `site.line` is where the engine saw the site; the two differ when a
 * statement runs over several lines. The call is the one the engine
 * measured (`site.span`: its source range), whatever name it is called
 * under and however many calls share its line; an import is the statement
 * that names `site.module`.
 */
function reportedLine(root, site) {
    const line = site.line;
    const range = [{ row: line - 1, column: 0 }, { row: line, column: 0 }];
    const spans = node => node.startPosition.row + 1 <= line && node.endPosition.row + 1 >= line;
    if (site.kind === 'arity') {
        const calls = site.span ? [nodeAtSpan(root, site.span, CALL_SHAPES)].filter(Boolean)
            : root.descendantsOfType([...CALL_SHAPES], ...range).filter(call => {
                const callee = call.childForFieldName(call.type === 'new_expression' ? 'constructor' : 'function');
                const named = callee && (callee.childForFieldName('property') || callee);
                return !!named && named.startPosition.row + 1 === line &&
                    (call.type === 'new_expression' || !site.name || named.text === site.name);
            });
        for (const call of calls) {
            const callee = call.childForFieldName(call.type === 'new_expression' ? 'constructor' : 'function');
            const named = callee && (callee.childForFieldName('property') || callee);
            if (!named) continue;
            const given = (call.childForFieldName('arguments')?.namedChildren || [])
                .filter(argument => argument.type !== 'comment');
            // `f.apply(self, [..])` is reported at the list; `f.call(self,
            // ..)` passes its arguments one slot later.
            if (site.indirect === 'apply' && given[1]) return given[1].startPosition.row + 1;
            const first = site.indirect === 'call' ? 1 : 0;
            if (Number.isInteger(site.most) && given.length - first > site.most) {
                return given[site.most + first].startPosition.row + 1;
            }
            return (call.type === 'new_expression' ? call : named).startPosition.row + 1;
        }
        return line;
    }
    if (site.kind === 'import-name' || site.kind === 'import-module') {
        const quoted = node => (node ? node.text.slice(1, -1) : null);
        const statements = root.descendantsOfType(['import_statement', 'export_statement'], ...range).filter(spans);
        const naming = site.module === undefined ? statements
            : statements.filter(statement => quoted(statement.childForFieldName('source')) === site.module);
        for (const statement of naming.length > 0 ? naming : statements) {
            if (site.kind === 'import-name') {
                const clause = statement.descendantsOfType('import_clause')[0];
                const named = site.name === 'default' ? (clause ? clause.namedChildren[0] : null)
                    : statement.descendantsOfType(['identifier', 'property_identifier', 'type_identifier'])
                        .find(node => node.text === site.name);
                if (named) return named.startPosition.row + 1;
            }
            const source = statement.childForFieldName('source');
            if (source) return source.startPosition.row + 1;
        }
        const written = root.descendantsOfType('string', ...range).find(node => node.startPosition.row + 1 >= line);
        return written ? written.startPosition.row + 1 : line;
    }
    if (site.kind === 'literal') {
        for (const declarator of root.descendantsOfType('variable_declarator', ...range)) {
            const value = declarator.childForFieldName('value');
            if (value && value.startPosition.row + 1 === line) {
                return (declarator.childForFieldName('name') || declarator).startPosition.row + 1;
            }
        }
    }
    return line;
}

/**
 * Has the type checker been told not to report this break? As its own
 * scanner decides: the file carries `@ts-nocheck`, or walking up from the
 * line the break is reported on, through blank lines and `//` comments
 * only, there is a line that holds a directive comment.
 *
 * @param {object} site - { lines, root, line, kind, name, most, memo }:
 *   `memo` is a Map kept per file for one operation
 */
function checkSuppressedAt(site) {
    const { lines, root, memo } = site;
    if (!root) return false;
    if (memo && !memo.has('directives')) memo.set('directives', checkDirectives(root));
    const directives = memo ? memo.get('directives') : checkDirectives(root);
    if (directives.unchecked) return true;
    for (let above = reportedLine(root, site) - 1; above >= 1; above--) {
        if (directives.lines.has(above)) return true;
        const text = String(lines[above - 1] === undefined ? '' : lines[above - 1]).trim();
        if (text !== '' && !/^\/\/.*$/.test(text)) return false;
    }
    return false;
}

const inTryBlock = node => {
    for (let up = node.parent; up; up = up.parent) {
        if (up.type === 'try_statement') return true;
        if (FUNCTION_SCOPE_NODES.has(up.type)) return false;
    }
    return false;
};
/**
 * Is the import written on `line` one whose module must be there for the
 * project to pass its own judge?
 *   typed (TypeScript): an import or export-from statement, `import x =
 *     require(..)`, or `import(..)`: the compiler resolves each of them,
 *     wherever it is written. A `require(..)` call is a call to it.
 *   untyped (JavaScript): the runtime is the judge. The same statements,
 *     and a `require(..)` or `import(..)` call that is not inside a `try`
 *     block, where a missing module is what the block is for.
 * Several imports can share a line: the one asked about is the one that
 * names `module`, as it is written.
 */
function checkedImportAt(root, line, typed, module) {
    const range = [{ row: line - 1, column: 0 }, { row: line, column: 0 }];
    const on = node => node.startPosition.row + 1 <= line && node.endPosition.row + 1 >= line;
    const names = written => module === undefined || (!!written && written.text.slice(1, -1) === module);
    if (root.descendantsOfType('import_statement', ...range).some(node => on(node) &&
        names(node.childForFieldName('source') || node.descendantsOfType('string')[0]))) return true;
    if (root.descendantsOfType('export_statement', ...range)
        .some(node => on(node) && node.childForFieldName('source') && names(node.childForFieldName('source')))) return true;
    for (const call of root.descendantsOfType('call_expression', ...range)) {
        if (!on(call)) continue;
        const callee = call.childForFieldName('function');
        if (!callee || (callee.type !== 'import' &&
            (typed || callee.type !== 'identifier' || callee.text !== 'require'))) continue;
        const load = loadArgument(call.childForFieldName('arguments'), callee);
        if (!load || load.shadowed) continue;
        const { arg, spec } = load;
        // TypeScript resolves only a direct literal here. Parentheses and
        // assertions still load the path at runtime, but bypass TS2307.
        if (typed && arg.type !== 'string' && arg.type !== 'template_string') continue;
        if ((typed && spec == null) || (module !== undefined && spec !== module)) continue;
        if (typed || !inTryBlock(call)) return true;
    }
    return false;
}

// Only direct primitive evidence at a TypeScript call site. A cast, a
// destructuring pattern or a user-defined receiver needs the type checker.
const TS_PRIMITIVES = new Set(['string', 'number', 'boolean', 'bigint']);
const STRING_RESULTS = new Map([
    ['at', { type: 'string', optional: true }],
    ...['charAt', 'slice', 'substring', 'toLowerCase', 'toUpperCase', 'trim'].map(name => [name, { type: 'string' }]),
    ...['indexOf', 'lastIndexOf', 'charCodeAt'].map(name => [name, { type: 'number' }]),
    ...['includes', 'startsWith', 'endsWith'].map(name => [name, { type: 'boolean' }]),
]);

function withoutParens(node) {
    while (node?.type === 'parenthesized_expression') node = node.namedChildren.find(n => n.type !== 'comment');
    return node;
}

// The grammar also calls a parameter named undefined an undefined node.
// Never infer that a value is present by comparing it to a local binding.
function globalUndefined(node) {
    if (node?.type !== 'undefined' || declarationVisibleAt(node, 'undefined')) return false;
    for (let up = node.parent; up; up = up.parent) {
        if (FUNCTION_NODE_TYPES.has(up.type)) {
            const params = up.childForFieldName('parameters');
            if (up.childForFieldName('parameter')?.type === 'undefined' ||
                params?.namedChildren.some(p => p.childForFieldName('pattern')?.type === 'undefined')) return false;
        }
        if (up.type === 'switch_body' && up.namedChildren.some(c => statementListBindings(c).has('undefined'))) return false;
    }
    return true;
}

// The receiver of a direct optional read had to exist if the result
// is present. A comparison like k?.length !== 0 does not establish that.
function optionalReadReceiver(test) {
    const member = test?.type === 'call_expression' ? withoutParens(test.childForFieldName('function')) : test;
    if (member?.type !== 'member_expression' || !member.childForFieldName('optional_chain') ||
        test.descendantsOfType(TS_ASSIGNMENTS).length) return null;
    const object = withoutParens(member.childForFieldName('object'));
    return object?.type === 'identifier' ? object.text : null;
}

// Recognize a simple presence test on the branch that executes the call.
// Reading the parameter elsewhere (e.g. logging it) does not narrow it.
function presentOnBranch(test, truthy) {
    test = withoutParens(test);
    if (truthy) {
        if (test?.type === 'identifier') return test.text;
        if (test?.type === 'assignment_expression') {
            const target = withoutParens(test.childForFieldName('left'));
            if (target?.type === 'identifier') return target.text;
        }
        const receiver = optionalReadReceiver(test);
        if (receiver) return receiver;
    }
    const op = test?.childForFieldName('operator')?.text;
    if (!['===', '!==', '==', '!='].includes(op)) return null;
    const equal = truthy === (op === '===' || op === '==');
    const left = withoutParens(test.childForFieldName('left'));
    const right = withoutParens(test.childForFieldName('right'));
    for (const [subject, value] of [[left, right], [right, left]]) {
        if (!equal && (globalUndefined(value) || (value?.type === 'null' && op.length === 2))) {
            if (subject?.type === 'identifier') return subject.text;
            const receiver = optionalReadReceiver(subject);
            if (receiver) return receiver;
        }
        if (subject?.type === 'identifier' && equal && primitiveLiteral(value)) return subject.text;
        if (subject?.childForFieldName('operator')?.text === 'typeof' && value?.type === 'string') {
            const name = withoutParens(subject.childForFieldName('argument'));
            if (name?.type === 'identifier' && (value.text.slice(1, -1) === 'undefined') !== equal) return name.text;
        }
    }
    return null;
}

const TS_ASSIGNMENTS = ['assignment_expression', 'augmented_assignment_expression'];

// Both operands must hold on a true conjunction or a false disjunction.
// In the other direction either operand can short circuit the test.
function guardedNames(test, truthy, names = new Set()) {
    test = withoutParens(test);
    const op = test?.childForFieldName('operator')?.text;
    if (op === '!') return guardedNames(test.childForFieldName('argument'), !truthy, names);
    if (op === (truthy ? '&&' : '||')) {
        const right = test.childForFieldName('right');
        if (right && !right.descendantsOfType(TS_ASSIGNMENTS).length) {
            guardedNames(test.childForFieldName('left'), truthy, names);
        }
        return guardedNames(right, truthy, names);
    }
    const name = presentOnBranch(test, truthy);
    if (name) names.add(name);
    return names;
}

// Only a standalone statement in the callable's own block can protect
// later reads. A nested return or assignment need not run, and a hoisted
// function can read its closure before the statement executes.
function omissionGuard(stmt) {
    if (stmt.type === 'if_statement') {
        const condition = withoutParens(stmt.childForFieldName('condition'));
        const test = condition?.childForFieldName('operator')?.text;
        if (!['!', '==', '==='].includes(test)) return null;
        const subject = test === '!' ? withoutParens(condition.childForFieldName('argument')) :
            withoutParens(condition.childForFieldName('left'));
        if (subject?.type !== 'identifier' || !guardedNames(condition, false).has(subject.text)) return null;
        let exit = stmt.childForFieldName('consequence');
        if (exit?.type === 'statement_block') exit = exit.namedChildren.find(n => n.type !== 'comment');
        if (exit?.type === 'return_statement') return { token: subject, end: stmt.endIndex };
    }
    if (stmt.type !== 'expression_statement') return null;
    const write = withoutParens(stmt.firstNamedChild);
    if (!TS_ASSIGNMENTS.includes(write?.type)) return null;
    const token = write.childForFieldName('left');
    if (token?.type !== 'identifier') return null;
    let value = withoutParens(write.childForFieldName('right'));
    if (write.type === 'assignment_expression') {
        if (value?.type !== 'binary_expression' || !['||', '??'].includes(value.childForFieldName('operator')?.text) ||
            value.childForFieldName('left')?.type !== 'identifier' || value.childForFieldName('left').text !== token.text) return null;
        value = withoutParens(value.childForFieldName('right'));
    } else if (!['||=', '??='].includes(write.childForFieldName('operator')?.text)) return null;
    if (value?.type !== 'object' || value.namedChildren.some(n => n.type !== 'comment')) return null;
    return { token, end: stmt.endIndex };
}

// A fallback object makes a direct property read possible. Do not extend
// that evidence to calls, chained reads, rebinding or nested functions.
function readsAfterGuard(ref, guard, fn) {
    if (sameNode(ref, guard.token)) return true;
    if (ref.startIndex < guard.end) return false;
    const read = ref.parent;
    if (read.type !== 'member_expression' || !sameNode(read.childForFieldName('object'), ref)) return false;
    let value = read;
    while (value.parent?.type === 'parenthesized_expression') value = value.parent;
    if (['member_expression', 'subscript_expression', 'call_expression', 'new_expression',
        'assignment_expression', 'augmented_assignment_expression', 'update_expression'].includes(value.parent?.type)) return false;
    for (let at = value.parent; at && !sameNode(at, fn); at = at.parent) {
        if (FUNCTION_NODE_TYPES.has(at.type)) return false;
    }
    return true;
}

// Evidence for review, never a proof that omission preserves behavior.
// Check each occurrence, including in closures. A single unguarded read
// or another binding of the same spelling defeats the inference.
function guardedTrailingParameters(fn, params) {
    const body = fn?.childForFieldName('body');
    const list = fn?.childForFieldName('parameters')?.namedChildren.filter(n => n.type !== 'comment');
    if (!body || fn.hasError || !list || list.length !== params.length ||
        list.some((p, i) => p.type !== 'identifier' || p.text !== params[i].name || p.text.includes('\\')) ||
        new Set(list.map(p => p.text)).size !== list.length) return null;
    const seen = new Set(), unsafe = new Set();
    const names = new Set(list.map(p => p.text));
    const guards = new Map();
    if (body.type === 'statement_block') {
        for (const stmt of body.namedChildren) {
            const guard = omissionGuard(stmt);
            if (guard && names.has(guard.token.text) && !guards.has(guard.token.text)) guards.set(guard.token.text, guard);
        }
    }
    const guarded = ref => {
        const name = ref.text;
        const parent = ref.parent;
        if (guards.has(name) && readsAfterGuard(ref, guards.get(name), fn)) return true;
        if (parent.childForFieldName('optional_chain') &&
            (sameNode(ref, parent.childForFieldName('object')) ||
             sameNode(ref, parent.childForFieldName('function')))) {
            // Grouping ends a chain. A following ordinary access may throw.
            let top = parent;
            while (top.parent?.type === 'parenthesized_expression') top = top.parent;
            if (sameNode(top, parent) || !['member_expression', 'subscript_expression', 'call_expression']
                .includes(top.parent?.type)) return true;
        }
        if (parent.type === 'binary_expression' && sameNode(ref, parent.childForFieldName('left')) &&
            ['&&', '??', '||'].includes(parent.childForFieldName('operator')?.text)) return true;
        for (let child = ref, up = parent; up && !sameNode(up, fn); child = up, up = up.parent) {
            if (FUNCTION_NODE_TYPES.has(up.type)) break;
            if (up.type === 'binary_expression' && up.childForFieldName('operator')?.text === '&&' &&
                sameNode(child, up.childForFieldName('right')) &&
                guardedNames(up.childForFieldName('left'), true).has(name)) return true;
            if (up.type !== 'if_statement' && up.type !== 'ternary_expression') continue;
            const test = up.childForFieldName('condition');
            if (sameNode(child, test) && presentOnBranch(test, true) === name) {
                if (up.childForFieldName('alternative')?.descendantsOfType('throw_statement').length) return false;
                return true;
            }
            if (sameNode(child, up.childForFieldName('consequence')) &&
                guardedNames(test, true).has(name)) return true;
        }
        return false;
    };
    for (const ref of body.descendantsOfType(['identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern'])) {
        if (ref.text.includes('\\') || ref.text === 'arguments' || ref.text === 'eval') return null;
        if (!names.has(ref.text) || unsafe.has(ref.text)) continue;
        if (ref.type === 'identifier' && guarded(ref)) seen.add(ref.text);
        else unsafe.add(ref.text);
    }
    // No occurrence anywhere in a fully parsed body is distinct evidence.
    // Preserve that distinction so the user can see which names are unused.
    const evidence = new Map();
    for (const name of names) {
        if (!unsafe.has(name)) evidence.set(name, seen.has(name) ? 'guarded' : 'unused');
    }
    return evidence;
}

// A switch has one lexical scope across its clauses. A constant within
// this clause wins over an outer parameter. Another clause's binding can
// hide that parameter too, but we do not know that it was initialized.
function riskBinding(node) {
    const name = node.text;
    const binding = declarationVisibleAt(node, name);
    if (binding?.kind === 'loop') return binding;
    for (let up = node.parent; up && !FUNCTION_NODE_TYPES.has(up.type); up = up.parent) {
        if (up.type === 'catch_clause') return null;
        if (up.type !== 'switch_case' && up.type !== 'switch_default') continue;
        if (binding?.start >= up.startIndex) break;
        const local = statementListBindings(up).get(name);
        if (local) return local;
        if (up.parent.namedChildren.some(clause => statementListBindings(clause).has(name))) return null;
    }
    return binding;
}

function directParameter(callable, name) {
    return callable?.childForFieldName('parameters')?.namedChildren.find(
        param => param.childForFieldName('pattern')?.text === name);
}

// true establishes presence, false invalidates it. A self-assignment or
// a string normalization like k = k.trim() preserves an existing guard.
function assignsPresentValue(write, definition) {
    const op = write.childForFieldName('operator')?.text ?? '=';
    if (!['=', '??=', '||='].includes(op)) return false;
    const value = withoutParens(write.childForFieldName('right'));
    const name = withoutParens(write.childForFieldName('left'))?.text;
    if (value?.type === 'identifier') {
        if (value.text === name) return undefined;
        const param = definition.paramsStructured?.find(p => p.name === value.text);
        return !!param && !param.rest && !param.optional && TS_PRIMITIVES.has(param.type) &&
            riskBinding(value)?.kind === 'param';
    }
    if (value?.type === 'call_expression') {
        const member = withoutParens(value.childForFieldName('function'));
        const result = STRING_RESULTS.get(member?.childForFieldName('property')?.text);
        const receiver = withoutParens(member?.childForFieldName('object'));
        if (result?.type === 'string' && !result.optional && receiver?.type === 'identifier' && receiver.text === name) {
            if (definition.paramsStructured?.some(p => p.name === name && p.type === 'string')) return undefined;
            // A guarded string | undefined has the same string methods as
            // an optional string. Preserve the guard without creating one.
            let callable = write.parent;
            while (callable && !FUNCTION_NODE_TYPES.has(callable.type)) callable = callable.parent;
            const type = directParameter(callable, name)?.childForFieldName('type')?.firstNamedChild;
            if (optionalPrimitive(type) === 'string') return undefined;
        }
    }
    if (value?.type !== 'ternary_expression') return !!primitiveLiteral(value);
    return !!primitiveLiteral(value.childForFieldName('consequence')) &&
        !!primitiveLiteral(value.childForFieldName('alternative'));
}

// A branch can establish a parameter either by assigning it a definite
// value on both paths or by assigning it only when missing.
function initializingBranch(body, definition) {
    if (body?.type === 'statement_block') body = body.namedChildren.find(n => n.type !== 'comment');
    if (body?.type !== 'expression_statement') return null;
    const write = withoutParens(body.namedChild(0));
    const left = withoutParens(write?.childForFieldName('left'));
    return write?.type === 'assignment_expression' && left?.type === 'identifier' &&
        riskBinding(left)?.kind === 'param' && assignsPresentValue(write, definition) ? left.text : null;
}

// Index direct assignments and early exits once per block per operation.
// A later write supersedes an earlier guard, even when its value is unknown.
function presenceEvents(index, definition, block) {
    const memo = index._opMemo?.('tsParameterGuards', () => new Map());
    const key = definition.file + '\0' + block.startIndex;
    if (memo?.has(key)) return memo.get(key);
    const events = new Map();
    for (const stmt of block.namedChildren) {
        const record = (name, present) => {
            if (present === undefined) return;
            if (!events.has(name)) events.set(name, []);
            events.get(name).push({ end: stmt.endIndex, present });
        };
        if (stmt.type === 'if_statement') {
            let body = stmt.childForFieldName('consequence');
            if (body?.type === 'statement_block') body = body.namedChildren.find(n => n.type !== 'comment');
            if (body?.type === 'return_statement' || body?.type === 'throw_statement') {
                for (const name of guardedNames(stmt.childForFieldName('condition'), false)) record(name, true);
            } else {
                const name = initializingBranch(body, definition);
                const alternate = stmt.childForFieldName('alternative')?.firstNamedChild;
                if (name && (guardedNames(stmt.childForFieldName('condition'), false).has(name) ||
                    name === initializingBranch(alternate, definition))) record(name, true);
            }
        } else if (stmt.type === 'expression_statement' || block.type === 'sequence_expression') {
            const write = withoutParens(stmt.type === 'expression_statement' ? stmt.namedChild(0) : stmt);
            const left = withoutParens(write?.childForFieldName('left'));
            if (left?.type === 'identifier' && TS_ASSIGNMENTS.includes(write.type)) {
                record(left.text, assignsPresentValue(write, definition));
                if (!write.childForFieldName('right')?.descendantsOfType(TS_ASSIGNMENTS).length) continue;
            }
        } else if (FUNCTION_NODE_TYPES.has(stmt.type)) continue;
        // A conditional write can undo an earlier guard. Ignore writes
        // to a nested binding or inside a function that may never run.
        for (const write of stmt.descendantsOfType(TS_ASSIGNMENTS)) {
            const left = withoutParens(write.childForFieldName('left'));
            const targets = [];
            if (left?.type === 'identifier') {
                if (assignsPresentValue(write, definition) !== false) continue;
                targets.push(left);
            } else if (left?.type === 'array_pattern' || left?.type === 'object_pattern') {
                // Invalidate a guard without inferring the value of a pattern.
                collectPatternNames(left, targets, true);
            } else continue;
            let up = write.parent;
            while (up && !sameNode(up, stmt) && !FUNCTION_NODE_TYPES.has(up.type)) {
                if (up.type === 'statement_block' && stmt.type === 'if_statement' && sameNode(up.parent, stmt) &&
                    ['return_statement', 'throw_statement'].includes(up.lastNamedChild?.type)) break;
                up = up.parent;
            }
            if (!sameNode(up, stmt)) continue;
            for (const target of targets) {
                if (target.parent?.type !== 'member_expression' && riskBinding(target)?.kind === 'param') record(target.text, false);
            }
        }
    }
    memo?.set(key, events);
    return events;
}

function priorPresence(events, at) {
    let lo = 0, hi = events?.length ?? 0;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (events[mid].end <= at) lo = mid + 1;
        else hi = mid;
    }
    return lo > 0 ? events[lo - 1].present : undefined;
}

function primitiveLiteral(node) {
    node = withoutParens(node);
    switch (node?.type) {
        case 'unary_expression': {
            const op = node.childForFieldName('operator')?.text;
            const value = withoutParens(node.childForFieldName('argument'));
            return (op === '+' || op === '-') && value?.type === 'number' ? primitiveLiteral(value) : null;
        }
        case 'number': return { type: node.text.endsWith('n') ? 'bigint' : 'number' };
        case 'true': case 'false': return { type: 'boolean' };
        case 'string': case 'template_string': return { type: 'string' };
        default: return null;
    }
}

// Nullish literals matter for arguments, including const initializers,
// but cannot establish presence after a write (fix #627).
function argumentLiteral(node) {
    node = withoutParens(node);
    if (node?.type === 'null') return { type: 'null' };
    if (globalUndefined(node)) return { type: 'undefined' };
    return primitiveLiteral(node);
}

// Only a two-part primitive | undefined union. Wider unions and type
// aliases need the type checker.
function optionalPrimitive(union) {
    if (union?.type !== 'union_type' || union.namedChildCount !== 2) return null;
    const members = union.namedChildren;
    if (!members.some(m => m.type === 'literal_type' && m.firstNamedChild?.type === 'undefined')) return null;
    const type = members.find(m => m.type === 'predefined_type')?.text;
    return TS_PRIMITIVES.has(type) ? type : null;
}

// An explicit undefined default can leave the parameter missing. Check
// both branches of a direct conditional without guessing what calls return.
function absentDefault(value) {
    value = withoutParens(value);
    if (value?.type !== 'ternary_expression') return globalUndefined(value);
    return globalUndefined(withoutParens(value.childForFieldName('consequence'))) ||
        globalUndefined(withoutParens(value.childForFieldName('alternative')));
}

function primitiveAt(node, { index, callable, definition }) {
    node = withoutParens(node);
    if (node?.type !== 'identifier') return argumentLiteral(node);
    const binding = riskBinding(node);
    if (binding?.kind === 'declarator') {
        // A block-local constant wins even if a parameter has the same name.
        if (binding.start >= node.startIndex ||
            binding.declarator.parent?.childForFieldName('kind')?.text !== 'const') return null;
        const annotation = binding.declarator.childForFieldName('type');
        if (annotation) {
            if (optionalPrimitive(annotation.firstNamedChild)) return argumentLiteral(binding.value);
            const type = annotation.firstNamedChild?.text;
            return TS_PRIMITIVES.has(type) ? { type } : null;
        }
        return argumentLiteral(binding.value);
    }
    if (binding?.kind !== 'param') return null;
    const parameter = definition.paramsStructured?.find(p => p.name === node.text);
    if (!parameter || parameter.rest) return null;
    let type = parameter.type;
    let optional = parameter.optional && parameter.default === undefined;
    let initiallyPresent = false;
    if (!TS_PRIMITIVES.has(type)) {
        const declaration = directParameter(callable, node.text);
        type = optionalPrimitive(declaration?.childForFieldName('type')?.firstNamedChild);
        if (!type) return null;
        // A default applies only at entry. A later assignment can still
        // reset the parameter to undefined, or a guard can narrow it (#629).
        optional = true;
        const value = declaration.childForFieldName('value');
        initiallyPresent = !!value && !absentDefault(value);
    }
    let present;
    for (let child = node, up = child.parent; up && !sameNode(up, callable); child = up, up = up.parent) {
        if (FUNCTION_NODE_TYPES.has(up.type) || up.type === 'catch_clause') return null;
        if (!optional || present !== undefined) continue;
        if (up.type === 'statement_block' || up.type === 'sequence_expression') {
            present = priorPresence(presenceEvents(index, definition, up).get(node.text), node.startIndex);
        } else if (up.type === 'if_statement' || up.type === 'ternary_expression') {
            const yes = sameNode(child, up.childForFieldName('consequence'));
            if ((yes || sameNode(child, up.childForFieldName('alternative'))) &&
                guardedNames(up.childForFieldName('condition'), yes).has(node.text)) present = true;
        } else if (up.type === 'binary_expression' && sameNode(child, up.childForFieldName('right'))) {
            const op = up.childForFieldName('operator')?.text;
            if ((op === '&&' || op === '||') && guardedNames(up.childForFieldName('left'), op === '&&').has(node.text)) present = true;
        }
    }
    return { type, optional: optional && !(present ?? initiallyPresent) };
}

function argumentPrimitive(argument, context) {
    argument = withoutParens(argument);
    if (argument?.type !== 'call_expression') return primitiveAt(argument, context);
    const member = withoutParens(argument.childForFieldName('function'));
    if (member?.type !== 'member_expression') return null;
    const result = STRING_RESULTS.get(member.childForFieldName('property')?.text);
    if (!result) return null;
    const receiver = primitiveAt(member.childForFieldName('object'), context);
    if (receiver?.type !== 'string') return null;
    if (!receiver.optional) return result;
    return member.childForFieldName('optional_chain') ? { ...result, optional: true } : { unsafeReceiver: true };
}

// A discarded result can still leave a type error in the inserted call.
// Only unsettled calls are eligible, and the answer is always review.
function writtenCallRisk(context) {
    const { definition, call, callable, candidates, reason } = context;
    if (!callable || call.type !== 'call_expression' || candidates.length !== 1) return null;
    const target = candidates[0];
    if (reason === 'call-interface-unverified' && definition.className === target.className &&
        target.className && target.file === definition.file &&
        withoutParens(withoutParens(call.childForFieldName('function'))?.childForFieldName('object'))?.type === 'this') {
        // Arrows inherit the surrounding receiver. An ordinary nested
        // function has its own receiver, possibly an explicit TS parameter.
        for (let up = call.parent; up && !sameNode(up, callable); up = up.parent) {
            if (!FUNCTION_NODE_TYPES.has(up.type) || up.type === 'arrow_function') continue;
            if (up.type === 'method_definition') return null;
            const params = up.childForFieldName('parameters');
            return params?.namedChildren.some(p => p.childForFieldName('pattern')?.text === 'this') ? null : 'this-rebound';
        }
    }
    if (reason !== 'argument-compatibility-unverified') return null;
    const parameters = target.paramsStructured;
    const args = call.childForFieldName('arguments')?.namedChildren.filter(n => n.type !== 'comment');
    if (!parameters || !args || parameters[0]?.name === 'this' || args.some(a => a.type === 'spread_element')) return null;
    for (let i = 0; i < args.length; i++) {
        const param = parameters[i];
        if (!param || param.rest || !TS_PRIMITIVES.has(param.type)) continue;
        const value = argumentPrimitive(args[i], context);
        if (!value) continue;
        if (value.unsafeReceiver) return 'possibly-undefined-receiver';
        if (value.type === 'undefined') {
            if (!param.optional && param.default === undefined) return 'possibly-undefined-argument';
            continue;
        }
        if (value.type !== param.type) return 'argument-type-conflict';
        if (value.optional && !param.optional && param.default === undefined) return 'possibly-undefined-argument';
    }
    return null;
}

const CALL_SHAPES = new Set(['call_expression', 'new_expression']);

/** The node of one of `types` that covers exactly `span`, or null. */
function nodeAtSpan(root, span, types) {
    for (let node = root.descendantForIndex(span.start, Math.max(span.start, span.end - 1)); node; node = node.parent) {
        if (node.startIndex === span.start && node.endIndex === span.end && types.has(node.type)) return node;
        if (node.startIndex < span.start || node.endIndex > span.end) break;
    }
    return null;
}

// Members every object has (the `Object` interface): a literal that does
// not write `toString` still has one.
const OBJECT_MEMBERS = ['constructor', 'toString', 'toLocaleString', 'valueOf', 'hasOwnProperty',
    'isPrototypeOf', 'propertyIsEnumerable'];

/**
 * The name a literal's key gives its member, or null when it cannot be
 * read off the token: an escape (`"brand"`, `brand`) or a
 * number (`0x1` is the key "1") spells a name the text is not.
 */
function literalKeyName(key) {
    if (key.text.includes('\\')) return null;
    if (key.type === 'property_identifier' || key.type === 'shorthand_property_identifier') return key.text;
    if (key.type === 'string') return key.text.slice(1, -1);
    return null;
}

/**
 * Members of the object literal that starts on `line` and is the whole
 * value of a declaration with a type annotation (`const box: Box = {..}`),
 * with the members every object has. `open`: what the literal has cannot
 * be read: a spread, a computed, escaped or numeric key; a literal that is
 * not the declared value itself (an assertion or a call around it decides
 * its type).
 * @returns {{names: Set<string>, open: boolean}|null} null: no object
 *   literal starts on that line
 */
function typedLiteralMembers(root, line) {
    const objects = root.descendantsOfType('object', { row: line - 1, column: 0 }, { row: line, column: 0 })
        .filter(node => node.startPosition.row + 1 === line);
    if (objects.length === 0) return null;
    const declared = objects.filter(node => {
        const holder = node.parent;
        return holder && holder.type === 'variable_declarator' && holder.childForFieldName('type') &&
            holder.childForFieldName('value')?.id === node.id;
    });
    const names = new Set(OBJECT_MEMBERS);
    if (declared.length !== 1) return { names, open: true };
    let open = false;
    for (const member of declared[0].namedChildren) {
        if (member.type === 'comment') continue;
        const key = member.type === 'pair' ? member.childForFieldName('key')
            : member.type === 'method_definition' ? member.childForFieldName('name')
                : member.type === 'shorthand_property_identifier' ? member : null;
        const name = key ? literalKeyName(key) : null;
        if (name !== null) names.add(name);
        else open = true;
    }
    return { names, open };
}

/**
 * The names a file binds to its own module object (CommonJS): `exports`,
 * and every local written into one assignment with `module.exports` or
 * `exports` at module level (`var app = exports = module.exports = {}`,
 * `var proto = module.exports = function () {}`, `module.exports = res`,
 * `const api = module.exports`). A member assigned to one of them is a
 * member of the module object: what `require()` of the file hands out
 * under that name. A local of any other value is not.
 *
 * The set's `filledByCall` is true when the file also hands its module
 * object to a call (`Object.assign(module.exports, other)`, `mixin(exports,
 * proto)`) or writes a computed member of it (`exports[name] = fn`): then
 * the module's names are not all read from its assignments (fix #513).
 *
 * @param {object} tree - the file's syntax tree
 * @returns {Set<string>}
 */
function moduleObjectNames(tree) {
    const names = moduleObjectBindings(tree);
    names.filledByCall = moduleObjectFilledByCall(tree, names);
    return names;
}

/** Is a module-object expression (`module.exports` or one of `names`)
 * passed to a call, or written through a computed member, anywhere in the
 * file? */
function moduleObjectFilledByCall(tree, names) {
    const isModuleObject = node => {
        let current = node;
        while (current && (current.type === 'parenthesized_expression' || current.type === 'as_expression' ||
            current.type === 'non_null_expression' || current.type === 'satisfies_expression')) {
            current = current.namedChild(0);
        }
        if (!current) return false;
        if (current.type === 'identifier') return names.has(current.text);
        return current.type === 'member_expression' && current.childForFieldName('object')?.text === 'module' &&
            current.childForFieldName('property')?.text === 'exports';
    };
    const stack = [tree.rootNode];
    while (stack.length > 0) {
        const node = stack.pop();
        if (node.type === 'call_expression') {
            const args = node.childForFieldName('arguments');
            if (args && args.namedChildren.some(isModuleObject)) return true;
        } else if (node.type === 'assignment_expression') {
            const left = node.childForFieldName('left');
            if (left?.type === 'subscript_expression' && isModuleObject(left.childForFieldName('object'))) return true;
        }
        for (const child of node.namedChildren) stack.push(child);
    }
    return false;
}

function moduleObjectBindings(tree) {
    const names = new Set(['exports']);
    const isModuleObject = node => !!node && ((node.type === 'identifier' && node.text === 'exports') ||
        (node.type === 'member_expression' && node.childForFieldName('object')?.text === 'module' &&
            node.childForFieldName('property')?.text === 'exports'));
    const unwrap = node => {
        let current = node;
        while (current && (current.type === 'parenthesized_expression' || current.type === 'as_expression' ||
            current.type === 'non_null_expression' || current.type === 'satisfies_expression')) {
            current = current.namedChild(0);
        }
        return current;
    };
    // The operands of one assignment: every left side, and the value the
    // chain ends with.
    const chain = (first, value) => {
        const operands = first ? [first] : [];
        let current = unwrap(value);
        while (current && current.type === 'assignment_expression') {
            operands.push(unwrap(current.childForFieldName('left')));
            current = unwrap(current.childForFieldName('right'));
        }
        if (current) operands.push(current);
        if (!operands.some(isModuleObject)) return;
        for (const operand of operands) if (operand?.type === 'identifier') names.add(operand.text);
    };
    for (const statement of tree.rootNode.namedChildren) {
        const declaration = statement.type === 'export_statement'
            ? statement.childForFieldName('declaration') : statement;
        if (!declaration) continue;
        if (declaration.type === 'expression_statement') {
            const expression = unwrap(declaration.namedChild(0));
            if (expression?.type === 'assignment_expression') chain(null, expression);
        } else if (declaration.type === 'variable_declaration' || declaration.type === 'lexical_declaration') {
            for (const declarator of declaration.namedChildren) {
                if (declarator.type !== 'variable_declarator') continue;
                const name = declarator.childForFieldName('name');
                if (name?.type === 'identifier') chain(name, declarator.childForFieldName('value'));
            }
        }
    }
    return names;
}

module.exports = {
    adapterEscapes,
    declaredAdapters,
    writtenCallRisk,
    moduleObjectNames,
    classHasNominalMember,
    privateRenameSites,
    classMemberRole,
    typedLiteralMembers,
    checkSuppressedAt,
    guardedTrailingParameters,
    checkDirectiveComment,
    checkFileDirectiveComment,
    checkedImportAt,
    loadArgument,
    CLASS_DECLARATION_NODES,
    findFunctions,
    findClasses,
    findStateObjects,
    findCallsInCode,
    findCallbackUsages,
    findReExports,
    findImportsInCode,
    findExportsInCode,
    findUsagesInCode,
    isEntryPoint,
    getEntryPointKind,
    testUnits,
    testExport,
    TEST_RUNNER_MODULES,
    parse
};
