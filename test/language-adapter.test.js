'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { PROJECT_DIR } = require('./helpers');

const {
    LANGUAGES,
    getLanguageAdapter,
    getParser,
} = require('../languages');
const {
    createNoopLanguageAdapter,
    validateLanguageAdapter,
} = require('../languages/adapter');
const {
    IR_SCHEMA_VERSION,
    createEvidenceEdge,
    validateFileIR,
} = require('../core/ir');
const {
    createSemanticProvider,
    validateSemanticProvider,
    invokeSemanticProvider,
} = require('../core/semantic-provider');

const SAMPLES = {
    javascript: 'function alpha() { return 1; }\n',
    typescript: 'function alpha(): number { return 1; }\n',
    tsx: 'function Alpha() { return <div />; }\n',
    python: 'def alpha():\n    return 1\n',
    go: 'package main\nfunc alpha() int { return 1 }\n',
    rust: 'fn alpha() -> i32 { 1 }\n',
    java: 'class Sample { static int alpha() { return 1; } }\n',
    c: 'int alpha(void) { return 1; }\n',
    cpp: 'int alpha() { return 1; }\n',
    csharp: 'class Sample { public static int alpha() { return 1; } }\n',
    html: '<script>function alpha() { return 1; }</script>\n',
};

describe('v5 language adapter boundary', () => {
    it('only opted-in occurrence scans omit receiver facts, never lexical-scope requests', () => {
        const { createLanguageAdapter } = require('../languages/adapter');
        for (const usageKindsOnly of [undefined, false, true]) {
            const reads = [];
            const adapter = createLanguageAdapter({ name: 'sample', traits: { usageKindsOnly },
                module: () => ({ findUsagesInCode(...args) { reads.push(args); return []; } }) });
            adapter.findUsages('source', 'name', null, null, { usageKindsOnly: true });
            adapter.findUsages('source', 'name', null, null, { usageKindsOnly: true, lexicalScopes: true });
            adapter.findUsages('source', 'name', null, null);
            assert.deepEqual(reads[0].slice(4), usageKindsOnly ? [{ usageKindsOnly: true }] : []);
            assert.deepEqual(reads[1].slice(4), [{ lexicalScopes: true }]);
            assert.equal(reads[2].length, 4);
        }
    });

    it('forwards call-recovery options only to parsers of call-shaped macros', () => {
        const { createLanguageAdapter } = require('../languages/adapter');
        for (const macroInvocationSyntax of [undefined, 'marked', 'call']) {
            const reads = [];
            const adapter = createLanguageAdapter({ name: 'sample', traits: { macroInvocationSyntax },
                module: () => ({ findUsagesInCode(...args) { reads.push(args); return []; } }) });
            adapter.findUsages('source', 'name', null, null, { skipCallRecovery: true });
            adapter.findUsages('source', 'name', null, null, { skipCallRecovery: true, lexicalScopes: true });
            adapter.findUsages('source', 'name', null, null);
            assert.deepEqual(reads[0].slice(4), macroInvocationSyntax === 'call' ? [{ skipCallRecovery: true }] : []);
            assert.deepEqual(reads[1].slice(4), [{ lexicalScopes: true,
                ...(macroInvocationSyntax === 'call' && { skipCallRecovery: true }) }]);
            assert.equal(reads[2].length, 4);
        }
    });

    it('fix #415: optional query declarations match every existing parser hook', () => {
        for (const language of Object.keys(LANGUAGES)) {
            const adapter = getLanguageAdapter(language);
            assert.equal(LANGUAGES[language].traits.plainQueryTree,
                typeof adapter.queryTree !== 'function', language);
            assert.equal(LANGUAGES[language].traits.scopeAlternativeBindings,
                typeof adapter.findScopeAlternativeBindings === 'function', language);
        }
    });

    it('fix #415: literal query trees do not load analysis modules', () => {
        const script = `
            const assert=require('node:assert/strict'),path=require('node:path');
            const root=${JSON.stringify(PROJECT_DIR)},samples=${JSON.stringify(SAMPLES)};
            const {ProjectIndex}=require(root+'/core/project');
            const {LANGUAGES}=require(root+'/languages');
            for(const language of Object.keys(samples).filter(name=>name!=='csharp')){
                LANGUAGES[language].module=()=>{throw Error('analysis module was requested: '+language);};
                const index=new ProjectIndex(root),file=path.join(root,'query.'+language);
                index.files.set(file,{language,hash:'literal-query',relativePath:'query.'+language});
                index._beginOp();
                try{
                    const tree=index._getParsedTree(file,samples[language],language);
                    assert.ok(tree,language);
                    assert.equal(tree.rootNode.hasError,false,language);
                    assert.equal(index._getParsedTree(file,samples[language],language),tree,language+' cache');
                }finally{index._endOp();}
            }
        `;
        execFileSync(process.execPath, ['-e', script], { cwd: PROJECT_DIR });
    });

    it('fix #415: configured and extension query-tree hooks still run', () => {
        const script = `
            const assert=require('node:assert/strict'),path=require('node:path');
            const root=${JSON.stringify(PROJECT_DIR)};
            const {ProjectIndex}=require(root+'/core/project');
            const {LANGUAGES,safeParse}=require(root+'/languages');
            const raw=LANGUAGES.csharp.module;let csharpCalls=0,extensionCalls=0;
            LANGUAGES.csharp.module=()=>({...raw(),queryTree(...args){csharpCalls++;return raw().queryTree(...args);}});
            LANGUAGES.query_extension={name:'query_extension',extensions:[],traits:{typeSystem:'structural'},
                treeSitterLang:'javascript',treeSitterModule:()=>require(root+'/node_modules/tree-sitter-javascript'),
                module:()=>({parse:()=>({functions:[],classes:[]}),findCallsInCode:()=>[],
                    findImportsInCode:()=>[],findExportsInCode:()=>[],findUsagesInCode:()=>[],
                    isEntryPoint:()=>false,getEntryPointKind:()=>null,
                    queryTree(code,parser){extensionCalls++;return safeParse(parser,code);}})};
            for(const[language,code]of [['csharp','class Example {}'],['query_extension','const value=1;']]){
                const index=new ProjectIndex(root),file=path.join(root,'query.'+language);
                index.files.set(file,{language,hash:'custom-query',relativePath:'query.'+language});
                index._beginOp();try{assert.ok(index._getParsedTree(file,code,language),language);}finally{index._endOp();}
            }
            assert.equal(csharpCalls,1);assert.equal(extensionCalls,1);
        `;
        execFileSync(process.execPath, ['-e', script], { cwd: PROJECT_DIR });
    });

    it('fix #415: an undeclared extension scope hook is still discovered', () => {
        const script = `
            const assert=require('node:assert/strict');
            const root=${JSON.stringify(PROJECT_DIR)};
            const {ProjectIndex}=require(root+'/core/project');
            const {execute}=require(root+'/core/execute');
            const {LANGUAGES}=require(root+'/languages');
            const {tmp,rm}=require(root+'/test/helpers');
            const raw=LANGUAGES.c.module;let calls=0;
            delete LANGUAGES.c.traits.scopeAlternativeBindings;
            LANGUAGES.c.module=()=>({...raw(),findScopeAlternativeBindings(){calls++;return[];}});
            const dir=tmp({'a.c':'void alpha(void){}'});
            try{
                const index=new ProjectIndex(dir);index.build(null,{quiet:true,workers:0});
                const result=execute(index,'plan',{name:'a.c:1:alpha',renameTo:'beta'});
                assert.ok(result.ok,result.error);assert.equal(calls,1);
            }finally{rm(dir);}
        `;
        execFileSync(process.execPath, ['-e', script], { cwd: PROJECT_DIR });
    });

    it('wraps every existing language in one conforming adapter', () => {
        for (const language of Object.keys(LANGUAGES)) {
            const adapter = getLanguageAdapter(language);
            assert.deepEqual(validateLanguageAdapter(adapter), [], language);
            assert.equal(adapter.id, language);
            assert.equal(adapter, getLanguageAdapter(language), `${language} adapter cache`);
            assert.equal(adapter.capabilities.symbols, true);
            assert.equal(adapter.capabilities.calls, true);
            assert.equal(adapter.capabilities.usages, true);
        }
    });

    it('normalizes every existing parser into the same versioned file IR', () => {
        for (const [language, code] of Object.entries(SAMPLES)) {
            const adapter = getLanguageAdapter(language);
            const ir = adapter.analyze(code, getParser(language), `sample${adapter.extensions[0]}`);
            assert.equal(ir.schemaVersion, IR_SCHEMA_VERSION, language);
            assert.deepEqual(validateFileIR(ir), [], language);
            assert.equal(ir.language, language);
            assert.ok(ir.symbols.length > 0, `${language} should extract a symbol`);
            assert.ok(ir.symbols.some(symbol =>
                symbol.name === 'alpha' || symbol.name === 'Alpha'), language);
        }
    });

    it('provides a no-op conformance adapter for extension-boundary tests', () => {
        const adapter = createNoopLanguageAdapter({
            id: 'future-language',
            extensions: ['.future'],
            traits: { typeSystem: 'nominal' },
        });
        assert.deepEqual(validateLanguageAdapter(adapter, { analyzeSample: true }), []);
        const ir = adapter.analyze('placeholder\n', null, 'sample.future');
        assert.deepEqual(validateFileIR(ir), []);
        assert.deepEqual(ir.symbols, []);
        assert.equal(ir.totalLines, 2);
    });

    it('normalizes evidence without treating its ordinal tier as probability', () => {
        assert.deepEqual(createEvidenceEdge({
            from: 'caller',
            to: 'callee',
            site: { file: 'a.js', line: 1 },
            tier: 'unverified',
            resolution: 'method-ambiguous',
            reason: 'receiver type is unknown',
            evidence: { receiverKnown: false },
        }), {
            schemaVersion: IR_SCHEMA_VERSION,
            from: 'caller',
            to: 'callee',
            site: { file: 'a.js', line: 1 },
            tier: 'unverified',
            resolution: 'method-ambiguous',
            reason: 'receiver type is unknown',
            evidence: { receiverKnown: false },
        });
        assert.throws(() => createEvidenceEdge({
            tier: 'probable',
            resolution: 'guess',
        }), /Unknown evidence tier/);
    });
});

describe('v5 semantic provider boundary', () => {
    it('reports unavailable, unsupported, failed, and successful states explicitly', async () => {
        assert.equal(
            (await invokeSemanticProvider(null, 'references', {})).status,
            'unavailable');

        const provider = createSemanticProvider({
            id: 'fixture-provider',
            languages: ['typescript'],
            references: async request => [{ file: request.file, line: 1 }],
            types: async () => { throw new Error('provider crashed'); },
        });
        assert.deepEqual(validateSemanticProvider(provider), []);

        const unsupported = await invokeSemanticProvider(provider, 'callers', {});
        assert.equal(unsupported.status, 'unsupported');
        assert.match(unsupported.reason, /does not implement callers/);

        const failed = await invokeSemanticProvider(provider, 'types', {});
        assert.equal(failed.status, 'failed');
        assert.equal(failed.reason, 'provider crashed');
        assert.equal(Object.hasOwn(failed, 'data'), false,
            'failure must not carry an unlabeled AST fallback');

        const ok = await invokeSemanticProvider(provider, 'references', {
            file: 'src/a.ts',
        });
        assert.deepEqual(ok, {
            status: 'ok',
            provider: 'fixture-provider',
            operation: 'references',
            data: [{ file: 'src/a.ts', line: 1 }],
        });
    });
});

describe('fix #839: distinct declarations on a shared source line', () => {
    const { tmp, rm, idx } = require('./helpers');
    const { createFileIR } = require('../core/ir');
    const { ProjectIndex } = require('../core/project');
    const { execute } = require('../core/execute');
    const fs = require('node:fs');
    const path = require('node:path');
    const rename = (index, file, className) => execute(index, 'plan',
        { name: file + ':1:same', className, renameTo: 'run' });

    it('requires disjoint source spans and preserves parser duplicates as one binding', () => {
        const symbol = { name: 'same', startLine: 1, endLine: 1 };
        const at = (start, end) => ({ ...symbol, sourceSpan: { start, end } });
        const count = (...functions) => createFileIR({ language: 'javascript', parsed: { functions } }).symbols.length;
        assert.equal(count(at(10, 20), at(0, 10), at(20, 30), at(0, 10), at(22, 24)), 3);
        for (const other of [symbol, at(-2, 0), at(0, 0), at(2, 1), at(0, Infinity), at(8, 11), at(8, 25)]) {
            assert.equal(count(at(10, 20), other), 1);
            assert.equal(count(other, at(10, 20)), 1);
        }
        assert.equal(count({ ...at(0, 10), bindingId: 'item' }, { ...at(10, 20), bindingId: 'item' }), 1);
        const ir = createFileIR({ language: 'java', parsed: {
            functions: [{ ...at(12, 21), className: 'Item', type: 'method' }],
            classes: [{ name: 'Item', startLine: 1, endLine: 1, members: [at(10, 21)] }],
        } });
        assert.equal(ir.symbols.filter(item => item.name === 'same').length, 1);
    });

    const collisions = {
        'a.rs': 'mod one {pub fn same(){}} mod two {pub fn same(){}}',
        'a.js': 'if (a) {function same(){return 1}} else {function same(){return 2}}',
        'a.ts': 'function a(){function same(){return 1}} function b(){function same(){return 2}}',
        'a.jsx': 'function a(){function same(){return <i/>}} function b(){function same(){return <b/>}}',
        'a.tsx': 'function a(){function same(){return <i/>}} function b(){function same(){return <b/>}}',
        'a.html': '<script>function a(){function same(){return 1}} function b(){function same(){return 2}}</script>',
        'a.java': 'class A {void a(){class Item {int same(){return 1;}}} void b(){class Item {int same(){return 2;}}}}',
        'a.cs': 'class A {void A1(){int same()=>1;} void B1(){int same()=>2;}}',
        'a.cpp': 'void f(){struct One {void same(){}};} void g(){struct One {void same(){}};}',
        'a.c': 'void a(){struct same {int a;};} void b(){struct same {int b;};}',
    };
    for (const [file, text] of Object.entries(collisions)) it(file + ' keeps both bindings and refuses an ambiguous edit', () => {
        const dir = tmp({ [file]: text });
        try {
            const index = idx(dir);
            const defs = index.symbols.get('same');
            assert.equal(defs.length, 2);
            assert.notEqual(defs[0].bindingId, defs[1].bindingId);
            assert.ok(defs[0].sourceSpan.end <= defs[1].sourceSpan.start);
            const plan = rename(index, file);
            assert.equal(plan.ok, false);
            assert.match(plan.error, /separate source lines/);
            assert.equal(plan.result, undefined);
        } finally { rm(dir); }
    });

    for (const [file, text, calls] of [
        ['a.go', 'package p; type A struct{}; type B struct{}; func (a A) same(){};func(b B) same(){}',
            'func f(){a:=A{};b:=B{};a.same();b.same()}'],
        ['a.rs', 'struct A;struct B;impl A {fn same(){}} impl B {fn same(){}}',
            'fn main(){A::same(); B::same();}'],
        ['a.ts', 'class A {same(){}} class B {same(){}}',
            'function f(){const a=new A(),b=new B();a.same(); b.same();}'],
    ]) it(file + ' selects the owner and corresponding call, including after reload', () => {
        const dir = tmp({ [file]: text + '\n' + calls });
        const check = index => {
            for (const owner of ['B', 'A']) {
                const expected = line => {
                    const at = owner === 'A' ? line.indexOf('same') : line.lastIndexOf('same');
                    return line.slice(0, at) + 'run' + line.slice(at + 4);
                };
                const plan = rename(index, file, owner);
                assert.ok(plan.ok, plan.error);
                assert.deepEqual(plan.result.changes.map(c => c.newExpression), [expected(text), expected(calls)]);
            }
        };
        try {
            const index = idx(dir);
            check(index);
            index.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            check(cached);
        } finally { rm(dir); }
    });

    it('retains the original overload and configuration choices', () => {
        for (const [file, text] of [
            ['A.java', 'class A {static int same(int v){return 1;}static int same(String v){return 2;}}'],
            ['a.cs', 'class A {static int same(int v){return 1;}static int same(string v){return 2;}}'],
            ['a.cpp', 'struct A {static int same(int v){return 1;}static int same(double v){return 2;}};'],
            ['a.rs', '#[cfg(test)] fn same()->i32{1}\n#[cfg(not(test))] fn same()->i32{2}\nfn main(){same();}'],
        ]) {
            const dir = tmp({ [file]: text });
            try {
                const index = idx(dir);
                assert.equal(index.symbols.get('same').length, 2);
                const plan = rename(index, file);
                assert.ok(plan.ok, plan.error);
                assert.deepEqual(plan.result.changes.map(c => c.newExpression),
                    text.split('\n').map(line => line.replace('same', 'run')));
            } finally { rm(dir); }
        }
    });

    it('does not silently edit just one of two equal signatures or cfg alternatives', () => {
        for (const [file, text] of [
            ['a.cpp', 'struct A {int same(){return 1;} int same() const {return 2;}};'],
            ['a.c', 'int same(); int same(){return 1;} int query(){return same();}'],
            ['a.ts', 'function same(x:number):number; function same(x:number){return x} const a = same(1);'],
            ['a.rs', '#[cfg(test)] fn same()->i32{1} #[cfg(not(test))] fn same()->i32{2}\nfn main(){same();}'],
        ]) {
            const dir = tmp({ [file]: text });
            try { assert.match(rename(idx(dir), file).error, /separate source lines/); }
            finally { rm(dir); }
        }
    });

    it('conserves binding identities through workers, cache and edits in both directions', () => {
        const file = 'a.rs', two = collisions[file], one = 'mod one {pub fn same(){}}';
        const dir = tmp({ [file]: two, 'b.rs': 'mod b {}', 'c.rs': 'mod c {}', 'd.rs': 'mod d {}' });
        const snapshot = index => index.symbols.get('same').map(d => [d.bindingId, d.sourceSpan.start, d.sourceSpan.end]);
        try {
            const original = snapshot(idx(dir));
            const built = new ProjectIndex(dir);
            built.build(null, { quiet: true, workers: 2 });
            assert.deepEqual(snapshot(built), original);
            built.saveCache();
            for (const [before, after] of [[two, one], [one, two]]) {
                const cached = new ProjectIndex(dir);
                assert.ok(cached.loadCache());
                assert.deepEqual(snapshot(cached), before === two ? original : original.slice(0, 1));
                fs.writeFileSync(path.join(dir, file), after);
                cached.build(null, { quiet: true, workers: 0 });
                assert.deepEqual(snapshot(cached), snapshot(idx(dir)));
                assert.equal(rename(cached, file).ok, after === one);
                cached.saveCache();
            }
        } finally { rm(dir); }
    });
});

describe('fix #848: synthetic macro source ranges', () => {
    it('never promotes arbitrary fractional offsets to distinct declaration evidence', () => {
        const { sameLineDeclarationCollision } = require('../core/ir');
        const def = { name: 'same', type: 'function', startLine: 3, endLine: 3, file: 'a.rs' };
        const written = { ...def, sourceSpan: { start: 10, end: 12 } };
        const expansion = { macro: 'make', definition: 'a.rs:1', origin: 'template', line: 3 };
        const generated = (start, end, macroExpansion) => ({ ...def, sourceSpan: { start, end }, macroExpansion });
        for (const other of [
            generated(4.1, 4.9), generated(4.1, 4.9, {}), generated(4.1, 4.9, { origin: 'template' }),
            generated(4.1, 4.9, { ...expansion, origin: 'unknown' }), generated(4.1, 4.9, { ...expansion, line: 4 }),
            generated(4.1, 4.9, { origin: 'argument', line: 3 }), generated(4, 4.9, expansion),
            generated(4.1, 5, expansion), generated(4.1, 5.2, expansion), generated(4.9, 4.1, expansion),
            generated(-0.9, -0.5, expansion), generated(4.1, Infinity, expansion),
        ]) assert.strictEqual(sameLineDeclarationCollision(written, other), false);
        assert.strictEqual(sameLineDeclarationCollision(written, generated(4.1, 4.9, expansion)), true);
    });
});
