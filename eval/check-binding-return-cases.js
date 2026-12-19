/**
 * What a callable held by a typed binding returns, one edit each (fix #509).
 *
 * `const handle: Handler = (c) => {..}`: callers see the binding's type,
 * and the checker holds the callable's own result to it at the binding, a
 * line a body edit does not write. A changed result is settled when the
 * binding's one call signature returns a keyword type and every result of
 * the changed body is a value of it by its syntax alone; beside each such
 * edit, the twin that returns a value of another type, and the shapes the
 * proof leaves to review (a changed statement the result is made of, a
 * literal union, a type parameter, several signatures, an extended
 * interface, an async callable, a changed binding type, a body that
 * returns no value, a statement the results are made of that left the
 * body or the derivation).
 * `expect` is the toolchain's verdict (eval/run-check-matrix.js);
 * `answer` and `detail` are the check's.
 */
'use strict';

// A check or assertion on the expression can fail on an untouched line
// even when nobody calls h (fix #577). A single assertion can give callers
// a fixed primitive result type, while satisfies preserves inference (#586).
function checkedResult(id, head, tail, result, expect, ready = false) {
    const source = value => ({
        'lib.ts': `type Handler = (c: number) => number;\n${head}\n  return ${value};\n${tail}\nexport {};\n`,
    });
    return {
        id: `bindret-ts-${id}`, lang: 'ts', base: source('1'), after: source(result), expect,
        answer: ready ? 'READY_FOR_TOOLCHAIN' : 'REVIEW_REQUIRED',
        detail: ready ? 'h:modified=ready' : 'h:modified=review(inferred-return-contract)',
    };
}

const checkedExpressions = [
    ['satisfies-arrow', 'const h = ((c: number) => {', '}) satisfies Handler;'],
    ['satisfies-parenthesized', 'const h = (((c: number) => {', '}) satisfies Handler);'],
    ['satisfies-function', 'const h = function(c: number) {', '} satisfies Handler;'],
    ['satisfies-property', 'const box = { h: (c: number) => {', '} } satisfies { h: Handler };'],
    ['satisfies-method', 'const box = { h(c: number) {', '} } satisfies { h: Handler };'],
];

const fixedResultBindings = [
    ['as-assertion', 'const h = ((c: number) => {', '}) as Handler;'],
    ['angle-assertion', 'const h = <Handler>((c: number) => {', '});'],
    ['typed-parentheses', 'export const h: Handler = (((c) => {', '}));'],
    ['typed-inline', 'export const h: (c: number) => number = ((c) => {', '});'],
    ['typed-function', 'export const h: Handler = (function(c) {', '});'],
    ['typed-field', 'export class Box { h: Handler = ((c) => {', '}); }'],
];

// Returning 42 in place of 1 still returns a number, but fails an inner
// check, a narrower type parameter, or a caller relying on an inferred 1.
function narrowerResult(id, lines, detail = 'h:modified=review(inferred-return-contract)') {
    const text = lines.join('\n') + '\nexport {};\n';
    return {
        id: `bindret-ts-narrower-${id}`, lang: 'ts', expect: 'break', answer: 'REVIEW_REQUIRED', detail,
        base: { 'lib.ts': text }, after: { 'lib.ts': text.replace('return 1;', 'return 42;') },
    };
}

// A named function expression can use its own inferred return type even
// when the variable holding it has a wider signature (fix #596).
function selfResult(id, lines, expect) {
    const text = lines.join('\n') + '\n';
    const ready = expect === 'clean';
    return {
        id: `bindret-ts-self-${id}`, lang: 'ts', expect,
        base: { 'lib.ts': text }, after: { 'lib.ts': text.replace('return true;', 'return false;') },
        answer: ready ? 'READY_FOR_TOOLCHAIN' : 'REVIEW_REQUIRED',
        detail: ready ? 'h:modified=ready' : 'h:modified=review(inferred-return-contract)',
    };
}

// A function returned under a written type can fail at the outer return
// even when the changed line is inside the inner body (fix #579).
function returnedResult(id, body, from, to, expect, ready = false) {
    const source = text => ({
        'lib.ts': `type Handler = (c: number) => number;\n${text}\nexport {};\n`,
    });
    return {
        id: `bindret-ts-returned-${id}`, lang: 'ts', base: source(body), after: source(body.replace(from, to)), expect,
        answer: ready ? 'READY_FOR_TOOLCHAIN' : 'REVIEW_REQUIRED',
        detail: ready ? 'outer:modified=ready' : 'outer:modified=review(returned-callable-changed)',
    };
}
const factory = 'function outer(): Handler {\n  const offset = 1;\n  const other = 1;\n  return c => {\n    return c + offset;\n  };\n}';

// The field's declaration is unchanged. Only its constructor's work moves.
function fieldEdit(id, field, before, after, expect) {
    const source = body => ({
        'lib.ts': `export class Box {\n  ${field}\n  constructor(seed: number) {\n    ${body}\n  }\n}\n`,
    });
    const ready = expect === 'clean';
    return {
        id: `bindret-ts-field-init-${id}`, lang: 'ts', base: source(before), after: source(after), expect,
        answer: ready ? 'READY_FOR_TOOLCHAIN' : 'REVIEW_REQUIRED',
        detail: ready ? 'constructor:modified=ready' : 'constructor:modified=review(field-initialization-removed)',
    };
}

module.exports = [
    {
        "id": "bindret-ts-alias-string-concat",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = \"a\";\n    return prefix + c.path;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = \"a\";\n    return prefix + c.path + \"/\";\n};\n"
        },
        "expect": "clean",
        "answer": "READY_FOR_TOOLCHAIN",
        "detail": "handle:modified=ready"
    },
    {
        "id": "bindret-ts-alias-string-literal",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = \"a\";\n    return prefix + c.path;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = \"a\";\n    return \"b\";\n};\n"
        },
        "expect": "clean",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-alias-template-string",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = \"a\";\n    return prefix + c.path;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = \"a\";\n    return `${prefix}/${c.size}`;\n};\n"
        },
        "expect": "clean",
        "answer": "READY_FOR_TOOLCHAIN",
        "detail": "handle:modified=ready"
    },
    {
        "id": "bindret-ts-interface-call-signature",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Callback } from \"./types\";\n\nexport const handle: Callback = (c) => {\n    const prefix = \"a\";\n    return prefix + c.path;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Callback } from \"./types\";\n\nexport const handle: Callback = (c) => {\n    const prefix = \"a\";\n    return prefix + c.path + \"/\";\n};\n"
        },
        "expect": "clean",
        "answer": "READY_FOR_TOOLCHAIN",
        "detail": "handle:modified=ready"
    },
    {
        "id": "bindret-ts-number-literal",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Count } from \"./types\";\n\nexport const handle: Count = (c) => {\n    return 1;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Count } from \"./types\";\n\nexport const handle: Count = (c) => {\n    return -2;\n};\n"
        },
        "expect": "clean",
        "answer": "READY_FOR_TOOLCHAIN",
        "detail": "handle:modified=ready"
    },
    {
        "id": "bindret-ts-boolean-comparison",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Check } from \"./types\";\n\nexport const handle: Check = (c) => {\n    return c.size > 1;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Check } from \"./types\";\n\nexport const handle: Check = (c) => {\n    return c.path === \"a\";\n};\n"
        },
        "expect": "clean",
        "answer": "READY_FOR_TOOLCHAIN",
        "detail": "handle:modified=ready"
    },
    {
        "id": "bindret-ts-boolean-negation",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Check } from \"./types\";\n\nexport const handle: Check = (c) => {\n    return c.size > 1;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Check } from \"./types\";\n\nexport const handle: Check = (c) => {\n    return !c.path;\n};\n"
        },
        "expect": "clean",
        "answer": "READY_FOR_TOOLCHAIN",
        "detail": "handle:modified=ready"
    },
    {
        "id": "bindret-ts-void-any-result",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Notify } from \"./types\";\n\nexport const handle: Notify = (c) => {\n    return c.size;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Notify } from \"./types\";\n\nexport const handle: Notify = (c) => {\n    return c.path;\n};\n"
        },
        "expect": "clean",
        "answer": "READY_FOR_TOOLCHAIN",
        "detail": "handle:modified=ready"
    },
    {
        "id": "bindret-ts-unknown-any-result",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Inspect } from \"./types\";\n\nexport const handle: Inspect = (c) => {\n    return c.size;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Inspect } from \"./types\";\n\nexport const handle: Inspect = (c) => {\n    return c.path;\n};\n"
        },
        "expect": "clean",
        "answer": "READY_FOR_TOOLCHAIN",
        "detail": "handle:modified=ready"
    },
    {
        "id": "bindret-ts-inline-function-type",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n",
            "lib.ts": "import { Context } from \"./types\";\n\nexport const handle: (c: Context) => string = (c) => {\n    return c.path;\n};\n"
        },
        "after": {
            "lib.ts": "import { Context } from \"./types\";\n\nexport const handle: (c: Context) => string = (c) => {\n    return c.path + \"/\";\n};\n"
        },
        "expect": "clean",
        "answer": "READY_FOR_TOOLCHAIN",
        "detail": "handle:modified=ready"
    },
    {
        "id": "bindret-ts-class-field",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport class Router {\n    handle: Handler = (c) => {\n        return c.path;\n    };\n}\n\nexport function run(): string {\n    return new Router().handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport class Router {\n    handle: Handler = (c) => {\n        return \"/\" + c.path;\n    };\n}\n\nexport function run(): string {\n    return new Router().handle({ path: \"x\", size: 1 });\n}\n"
        },
        "expect": "clean",
        "answer": "READY_FOR_TOOLCHAIN",
        "detail": "handle:modified=ready"
    },
    {
        "id": "bindret-ts-expression-body",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) =>\n    c.path;\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) =>\n    \"/\" + c.path;\n"
        },
        "expect": "clean",
        "answer": "READY_FOR_TOOLCHAIN",
        "detail": "handle:modified=ready"
    },
    {
        "id": "bindret-ts-alias-member-of-other-type",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = \"a\";\n    return prefix + c.path;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = \"a\";\n    return c.size;\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-alias-number-literal",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = \"a\";\n    return prefix + c.path;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = \"a\";\n    return 1;\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-number-gets-template",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Count } from \"./types\";\n\nexport const handle: Count = (c) => {\n    return 1;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Count } from \"./types\";\n\nexport const handle: Count = (c) => {\n    return `${c.size}`;\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-number-gets-concat",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Count } from \"./types\";\n\nexport const handle: Count = (c) => {\n    return 1;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Count } from \"./types\";\n\nexport const handle: Count = (c) => {\n    return c.size + \"/\";\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-number-gets-bigint",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Count } from \"./types\";\n\nexport const handle: Count = (c) => {\n    return 1;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Count } from \"./types\";\n\nexport const handle: Count = (c) => {\n    return 1n;\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-string-gets-boolean",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = \"a\";\n    return prefix + c.path;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = \"a\";\n    return c.size > 1;\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-boolean-gets-typeof",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Check } from \"./types\";\n\nexport const handle: Check = (c) => {\n    return c.size > 1;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Check } from \"./types\";\n\nexport const handle: Check = (c) => {\n    return typeof c.size;\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-interface-member-of-other-type",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Callback } from \"./types\";\n\nexport const handle: Callback = (c) => {\n    const prefix = \"a\";\n    return prefix + c.path;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Callback } from \"./types\";\n\nexport const handle: Callback = (c) => {\n    const prefix = \"a\";\n    return c.size;\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-local-retyped",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = \"a\";\n    return prefix;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = 1;\n    return prefix;\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract,literal-type-changed)"
    },
    {
        "id": "bindret-ts-local-changed",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = \"a\";\n    return prefix + c.path;\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const prefix = \"b\";\n    return prefix + c.path;\n};\n"
        },
        "expect": "clean",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-end-removed",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    if (c.size > 1) {\n        return \"big\";\n    }\n    return \"small\";\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    if (c.size > 1) {\n        return \"big\";\n    }\n    console.log(c.path);\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract,path-end-changed)"
    },
    {
        "id": "bindret-ts-result-under-new-condition",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    return \"a\";\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    if (c.size > 1) {\n        return \"a\";\n    }\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract,path-end-changed)"
    },
    {
        "id": "bindret-ts-literal-union-return",
        "lang": "ts",
        "base": {
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n",
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n\nexport type Mode = (c: Context) => \"a\" | \"b\";\n",
            "lib.ts": "import { Context, Mode } from \"./types\";\n\nexport const handle: Mode = (c) => {\n    return \"a\";\n};\n"
        },
        "after": {
            "lib.ts": "import { Context, Mode } from \"./types\";\n\nexport const handle: Mode = (c) => {\n    return \"c\";\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-generic-return",
        "lang": "ts",
        "base": {
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n",
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n\nexport type Make<R> = (c: Context) => R;\n",
            "lib.ts": "import { Context, Make } from \"./types\";\n\nexport const handle: Make<string> = (c) => {\n    return c.path;\n};\n"
        },
        "after": {
            "lib.ts": "import { Context, Make } from \"./types\";\n\nexport const handle: Make<string> = (c) => {\n    return \"/\" + c.path;\n};\n"
        },
        "expect": "clean",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-two-signatures",
        "lang": "ts",
        "base": {
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n",
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n\nexport interface Either {\n    (c: Context): string;\n    (c: Context, n: number): string;\n}\n",
            "lib.ts": "import { Context, Either } from \"./types\";\n\nexport const handle: Either = (c) => {\n    return c.path;\n};\n"
        },
        "after": {
            "lib.ts": "import { Context, Either } from \"./types\";\n\nexport const handle: Either = (c) => {\n    return \"/\" + c.path;\n};\n"
        },
        "expect": "clean",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-extended-interface",
        "lang": "ts",
        "base": {
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n",
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n\nexport interface Named extends Callback {\n    label?: string;\n}\n",
            "lib.ts": "import { Context, Named } from \"./types\";\n\nexport const handle: Named = (c) => {\n    return c.path;\n};\n"
        },
        "after": {
            "lib.ts": "import { Context, Named } from \"./types\";\n\nexport const handle: Named = (c) => {\n    return \"/\" + c.path;\n};\n"
        },
        "expect": "clean",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-async-arrow",
        "lang": "ts",
        "base": {
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n",
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n\nexport type Later = (c: Context) => Promise<string>;\n",
            "lib.ts": "import { Context, Later } from \"./types\";\n\nexport const handle: Later = async (c) => {\n    return c.path;\n};\n"
        },
        "after": {
            "lib.ts": "import { Context, Later } from \"./types\";\n\nexport const handle: Later = async (c) => {\n    return \"/\" + c.path;\n};\n"
        },
        "expect": "clean",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-type-return-changed",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    return \"a\";\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => number;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "Handler:modified=review(declaration-change)"
    },
    {
        "id": "bindret-ts-type-and-result-changed",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    return \"a\";\n};\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n"
        },
        "after": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => number;\n\nexport interface Callback {\n    (c: Context): string;\n}\n\nexport type Count = (c: Context) => number;\n\nexport type Check = (c: Context) => boolean;\n\nexport type Notify = (c: Context) => void;\n\nexport type Inspect = (c: Context) => unknown;\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    return 1;\n};\n"
        },
        "expect": "clean",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=ready Handler:modified=review(declaration-change)"
    },
    {
        "id": "bindret-ts-expression-body-to-statement",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport type Notify = (c: Context) => void;\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) =>\n    c.path;\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    c.path;\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-expression-body-to-return",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport type Notify = (c: Context) => void;\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) =>\n    c.path;\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    return \"/\" + c.path;\n};\n"
        },
        "expect": "clean",
        "answer": "READY_FOR_TOOLCHAIN",
        "detail": "handle:modified=ready"
    },
    {
        "id": "bindret-ts-only-return-removed",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport type Notify = (c: Context) => void;\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n",
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    return c.path;\n};\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    console.log(c.path);\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract,path-end-changed)"
    },
    {
        "id": "bindret-ts-void-return-removed",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport type Notify = (c: Context) => void;\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n",
            "lib.ts": "import { Context, Notify } from \"./types\";\n\nexport const handle: Notify = (c) => {\n    return c.size;\n};\n"
        },
        "after": {
            "lib.ts": "import { Context, Notify } from \"./types\";\n\nexport const handle: Notify = (c) => {\n    console.log(c.path);\n};\n"
        },
        "expect": "clean",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract,path-end-changed)"
    },
    {
        "id": "bindret-ts-narrowing-deleted",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n    maybe?: string;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport function assertText(value: unknown): asserts value is string {\n    if (typeof value !== \"string\") throw new Error(\"text\");\n}\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n",
            "lib.ts": "import { Context, Handler, assertText } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    let p = c.maybe;\n    if (!p) {\n        p = \"\";\n    }\n    return \"n\" + p.length;\n};\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler, assertText } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    let p = c.maybe;\n    return \"n\" + p.length;\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract)"
    },
    {
        "id": "bindret-ts-assertion-call-deleted",
        "lang": "ts",
        "base": {
            "types.ts": "export interface Context {\n    path: string;\n    size: number;\n    maybe?: string;\n}\n\nexport type Handler = (c: Context) => string;\n\nexport function assertText(value: unknown): asserts value is string {\n    if (typeof value !== \"string\") throw new Error(\"text\");\n}\n",
            "use.ts": "import { handle } from \"./lib\";\n\nexport function run(): unknown {\n    return handle({ path: \"x\", size: 1 });\n}\n",
            "lib.ts": "import { Context, Handler, assertText } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const p: unknown = c.maybe;\n    assertText(p);\n    return \"n\" + p.length;\n};\n"
        },
        "after": {
            "lib.ts": "import { Context, Handler, assertText } from \"./types\";\n\nexport const handle: Handler = (c) => {\n    const p: unknown = c.maybe;\n    return \"n\" + p.length;\n};\n"
        },
        "expect": "break",
        "answer": "REVIEW_REQUIRED",
        "detail": "handle:modified=review(inferred-return-contract,path-end-changed)"
    },
    ...checkedExpressions.flatMap(([id, head, tail]) => [
        checkedResult(`${id}-number`, head, tail, '42', 'clean', true),
        checkedResult(`${id}-string`, head, tail, '"bad"', 'break'),
    ]),
    // A literal under a single satisfies check widens for string and
    // number, but a caller may still rely on a boolean literal (#637).
    ...[
        ['string-result', 'string', '"a"', '"b"', 'string', true],
        ['wrong-result', 'string', '"a"', '42', 'string', false],
        ['legacy-escape', 'string', '"a"', '"\\8"', 'string', false],
        ['legacy-number', 'number', '1', '008', 'number', false],
        ['boolean-caller', 'boolean', 'true', 'false', 'true', false],
    ].map(([id, type, before, after, seen, ready]) => {
        const source = result => ({
            'lib.ts': `export const h = (() => {\n  return ${result};\n}) satisfies () => ${type};\nconst value: ${seen} = h();\n`,
        });
        return {
            id: `bindret-ts-satisfies-${id}`, lang: 'ts', base: source(before), after: source(after),
            expect: ready ? 'clean' : 'break', answer: ready ? 'READY_FOR_TOOLCHAIN' : 'REVIEW_REQUIRED',
            detail: ready ? 'h:modified=ready' : 'h:modified=review(inferred-return-contract)',
        };
    }),
    // The parser can keep an operand even when a line terminator
    // separates it from the keyword in TypeScript's grammar (#640, #641).
    ...[
        ['return-line-break', '1', '/*\n*/ 2', 'review(inferred-return-contract,restricted-line-break)'],
        ['return-same-value', '1', '/*\n*/ 1', 'review(restricted-line-break)'],
        ['return-same-line', '1', '/* same line */ 1', 'ready'],
    ].map(([id, before, after, verdict]) => {
        const source = result => ({
            'lib.ts': 'export const h = (() => {\n  return ' + result + ';\n}) satisfies () => number;\nconst value: number = h();\n',
        });
        return {
            id: 'bindret-ts-satisfies-' + id, lang: 'ts', base: source(before), after: source(after),
            expect: verdict === 'ready' ? 'clean' : 'break',
            answer: verdict === 'ready' ? 'READY_FOR_TOOLCHAIN' : 'REVIEW_REQUIRED',
            detail: 'h:modified=' + verdict,
        };
    }),
    ...['move', 'remove'].map(id => {
        const source = (first, last) => ({
            'lib.ts': 'export function h(p: boolean) {\n  if (p) return ' + first + '"s";\n  return ' + last +
                '1;\n}\nconst z: number | undefined = h(true);\n',
        });
        return {
            id: 'bindret-ts-return-break-' + id, lang: 'ts', expect: 'break',
            base: source('/*\n*/ ', ''), after: source('', id === 'move' ? '/*\n*/ ' : ''),
            answer: 'REVIEW_REQUIRED', detail: 'h:modified=review(restricted-line-break)',
        };
    }),
    {
        id: 'bindret-ts-return-break-nested', lang: 'ts', expect: 'break',
        base: { 'lib.ts': 'export function f(): number {\n  return [1].map(() => {return 1;})[0];\n}\n' },
        after: { 'lib.ts': 'export function f(): number {\n  return [1].map(() => {return /*\n*/ 1;})[0];\n}\n' },
        answer: 'REVIEW_REQUIRED', detail: 'f:modified=review(restricted-line-break)',
    },
    ...[
        ['plain', 'return\n  1;'],
        ['comment', 'return // value\n  1;'],
        ['unbraced-loop', 'while (yes) return\n  1;\n  return 0;'],
        ['conditional', 'if (yes) return\n  1;\n  return 0;'],
    ].map(([id, statement]) => {
        const source = body => ({
            'lib.ts': 'export function h(yes: boolean): number {\n  ' + body + '\n}\n',
        });
        return {
            id: 'bindret-ts-detached-' + id, lang: 'ts', expect: 'break',
            base: source(statement.replace('return // value\n  ', 'return ').replace('return\n  ', 'return ')),
            after: source(statement), answer: 'REVIEW_REQUIRED', detail: 'h:modified=review(restricted-line-break)',
        };
    }),
    {
        id: 'bindret-ts-detached-added-guard', lang: 'ts', expect: 'clean',
        base: { 'lib.ts': 'export function h(p: boolean): number | undefined {\n  p = true;\n  return 1;\n}\n' },
        after: { 'lib.ts': 'export function h(p: boolean): number | undefined {\n  if (!p) return\n  p = true;\n  return 1;\n}\n' },
        answer: 'READY_FOR_TOOLCHAIN', detail: 'h:modified=ready',
    },
    {
        id: 'bindret-ts-detached-after-added-return', lang: 'ts', expect: 'break',
        base: { 'lib.ts': 'export function h(p: boolean): number {\n  return 1;\n}\n' },
        after: { 'lib.ts': 'export function h(p: boolean): number {\n  if (p) return 2;\n  return\n  1;\n}\n' },
        answer: 'REVIEW_REQUIRED', detail: 'h:modified=review(restricted-line-break)',
    },
    {
        id: 'bindret-ts-detached-moved-guard', lang: 'ts', expect: 'clean',
        base: { 'lib.ts': 'export function h(p: boolean, q: boolean): number | undefined {\n  if (!p) return\n  p = true;\n  if (q) return 1;\n  return 2;\n}\n' },
        after: { 'lib.ts': 'export function h(p: boolean, q: boolean): number | undefined {\n  if (q) return 1;\n  if (!p) return\n  p = true;\n  return 2;\n}\n' },
        answer: 'READY_FOR_TOOLCHAIN', detail: 'h:modified=ready',
    },
    ...fixedResultBindings.flatMap(([id, head, tail]) => [
        checkedResult(`${id}-number`, head, tail, '42', 'clean', true),
        checkedResult(`${id}-string`, head, tail, '"bad"', 'break'),
    ]),
    narrowerResult('caller', ['type Handler = (x: number) => 1 | 42;',
        'export const h = ((x: number) => {', '  return 1;', '}) satisfies Handler;', 'const one: 1 = h(2);']),
    narrowerResult('satisfies', ['type Handler = (x: number) => number;',
        'export const h: Handler = (((x: number) => {', '  return 1;', '}) satisfies ((x:number)=>1));']),
    narrowerResult('assertion', ['type Handler = (x: number) => number;',
        'export const h: Handler = (((x: number) => {', '  return 1;', '}) as ((x:number)=>1));']),
    narrowerResult('shadowed', [
        'type Handler = (x: number) => number;',
        'function make<Handler extends (x:number)=>1>() { const h = ((x: number) => {',
        '  return 1;', '}) as Handler; }',
    ], 'h:modified=review(inferred-return-contract) make:modified=ready'),
    selfResult('assertion', ['export const h = (function inner() {',
        '  const f: () => true = inner;', '  return true;', '}) as () => boolean;'], 'break'),
    selfResult('annotation', ['export const h: () => boolean = function inner() {',
        '  const flag: ReturnType<typeof inner> = true;', '  return true;', '};'], 'break'),
    selfResult('default', ['export const h = (function inner(f: () => true = inner) {',
        '  return true;', '}) as (f?: () => true) => boolean;'], 'break'),
    selfResult('unused-name', ['export const h = (function inner() {',
        '  return true;', '}) as () => boolean;'], 'clean'),
    selfResult('outer-name', ['export const h = (() => {',
        '  const flag: ReturnType<typeof h> = true;', '  return true;', '}) as () => boolean;'], 'clean'),
    checkedResult('plain-annotation', 'const h: Handler = (c: number) => {', '};', '42', 'clean', true),
    checkedResult('parentheses-only', 'const h = (((c: number) => {', '}));', '"ok"', 'clean', true),
    returnedResult('arrow', factory, 'c + offset', 'String(c)', 'break'),
    returnedResult('arrow-number', factory, 'c + offset', 'c - offset', 'clean'),
    returnedResult('captured', factory, 'offset = 1', 'offset = "s"', 'break'),
    returnedResult('unrelated', factory, 'other = 1', 'other = "s"', 'clean', true),
    returnedResult('format', factory, 'c + offset', 'c  + /* comment */ offset', 'clean', true),
    returnedResult('expression', 'const outer = (): Handler => c => {\n  return c;\n};', 'return c;', 'return "s";', 'break'),
    returnedResult('function', 'function outer(): Handler {\n  return function(c) {\n    return c;\n  };\n}', 'return c;', 'return "s";', 'break'),
    fieldEdit('removed', 'size: number;', 'this.size = seed;', 'void seed;', 'break'),
    fieldEdit('changed-value', 'size: number;', 'this.size = seed;', 'this.size = seed + 1;', 'clean'),
    fieldEdit('optional', 'size?: number;', 'this.size = seed;', 'void seed;', 'clean'),
    fieldEdit('asserted', 'size!: number;', 'this.size = seed;', 'void seed;', 'clean'),
    fieldEdit('initialized', 'size: number = 0;', 'this.size = seed;', 'void seed;', 'clean'),
    fieldEdit('undefined', 'size: number | undefined;', 'this.size = seed;', 'void seed;', 'clean'),
    fieldEdit('private', '#size: number;', 'this.#size = seed;', 'void seed;', 'break'),
    fieldEdit('conditional', 'size: number;', 'this.size = seed;', 'if (seed) this.size = seed;', 'break'),
    fieldEdit('callback', 'size: number;', 'this.size = seed;', 'void (() => { this.size = seed; });', 'break'),
    fieldEdit('brackets', 'readonly size: number;', 'this.size = seed;', 'this["size"] = seed;', 'clean'),
];
