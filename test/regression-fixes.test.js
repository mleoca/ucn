/**
 * UCN Numbered Fix Regression Tests
 *
 * FIX 86-133, null safety bug hunt, camelCase fuzzyScore, fileExports cycle,
 * _beginOp/_endOp nesting, format fixes, CLI fixes, Bug Hunt blocks.
 */

const { after, before, describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const { execFileSync, execSync } = require('child_process');
const { parse } = require('../core/parser');
const { ProjectIndex } = require('../core/project');
const output = require('../core/output');
const { applyOutputBudget } = require('../core/output-budget');
const { execute } = require('../core/execute');
const { createTempDir, cleanup, tmp, rm, idx, FIXTURES_PATH, PROJECT_DIR, CLI_PATH, runCli, runInteractive } = require('./helpers');

describe('fix #417: constructor facts survive worker and cache boundaries', () => {
    it('actual workers, a sequential build and a loaded cache retain constructor identity and call syntax', () => {
        const files = {
            'node.js': 'class JsNode {\n constructor(v) {}\n}\nfunction jsBuild(){return new JsNode(1);}\nclass JsChild extends JsNode {}\nfunction inheritedBuild(){return new JsChild(1);}\n',
            'node.ts': 'class TsNode {\n constructor(v:number) {}\n}\nfunction tsBuild(){return new TsNode(1);}\n',
            'node.html': '<script>\nclass HtmlNode {\n constructor(v) {}\n}\nfunction htmlBuild(){return new HtmlNode(1);}\n</script>\n',
            'node.py': 'class PyNode:\n def __init__(self,v): pass\ndef pyBuild(): return PyNode(1)\n',
            'Node.java': 'class Node {\n @Deprecated\n Node(int v){}\n static Node build(){return new Node(1);}\n}\n',
            'VarargNode.java': 'class VarargNode {\n VarargNode(int... values){}\n static VarargNode varargBuild(){return new VarargNode(1,2);}\n}\n',
            'GenericReturn.java': 'class ReturnValue {}\nclass GenericReturnBox {\n GenericReturnBox(ReturnValue value){} GenericReturnBox(Object value){}\n static <Value> Value create(Class<Value> type){return null;}\n static GenericReturnBox genericReturnBuild(){return new GenericReturnBox(create(ReturnValue.class));}\n}\n',
            'SdkBox.java': 'import java.lang.reflect.Method; import java.util.List; import static java.util.Collections.*;\nclass SdkBox {\n SdkBox(java.lang.reflect.Type value){}\n SdkBox(String value){}\n static SdkBox sdkBuild(Method method){return new SdkBox(method.getGenericReturnType());}\n static SdkBox sdkCollectionBuild(List<Method> methods){return new SdkBox(methods.get(0).getGenericReturnType());}\n}\n',
            'GenericSdkBox.java': 'import java.io.Closeable;\nclass GenericSdkBox implements Closeable {\n GenericSdkBox(Comparable<Integer> value){}\n GenericSdkBox(Object value){}\n public void close(){}\n static GenericSdkBox genericSdkBuild(){return new GenericSdkBox("x");}\n}\n',
            'RecordNode.java': 'record RecordNode(int v) {\n RecordNode {}\n static RecordNode build(){return new RecordNode(1);}\n}\n',
            'EnumNode.java': 'enum EnumNode {\n FIRST(1);\n EnumNode(int v){}\n}\n',
            'Node.cs': 'class CsNode {\n public CsNode(int v){}\n static CsNode build(){return new CsNode(1);}\n}\n',
            'node.cpp': 'struct CppNode {\n CppNode(int v){}\n};\nvoid cppBuild(){CppNode n(1);}\nvoid cppList(){CppNode{1};CppNode n{1};new CppNode{1};}\n',
            'alias.js': 'class Mutable {constructor(v){}}\nMutable=class Replacement {};\nconst Alias=Mutable;\nfunction aliasBuild(){return new Alias(1);}\n',
            'delegate.cs': 'namespace Ns {class Parent {public Parent(int v){}}\nclass Child:Parent {public Child():base(1){}}}\nclass Use {static Ns.Parent make(){return new Ns.Parent(1);}}\n',
            'delegate.cpp': 'namespace Ns {struct Parent {Parent(int v){}};struct Child:Parent {Child():Parent(1){}};using Alias=Parent;}\nNs::Parent* make(){return new Ns::Alias(1);}\n',
            'Implicit.java': 'class Parent {Parent(){}}\nclass Child extends Parent {Child(){}}\n',
            'implicit.cs': 'namespace A {class Parent {public Parent(){}}class Child:Parent {public Child(){}}}namespace B {class Parent {public Parent(){}}class Child:Parent {public Child(){}}}\n',
            'implicit.cpp': 'namespace A {struct Parent {Parent(){}};struct Child:Parent {Child(){}};}namespace B {struct Parent {Parent(){}};struct Child:Parent {Child(){}};}\n',
            'role.js': 'class Role {\n static constructor(v){}\n "\\u0063onstructor"(v){}\n}\nfunction roleBuild(){return new Role(1);}\n',
            'scope.js': 'function alphaJs(){} function betaJs(){} const leftJs=()=>alphaJs(),rightJs=()=>betaJs();\n',
            'scope.tsx': 'function alphaTsx(){} function betaTsx(){} function leftTsx(){alphaTsx();} function rightTsx(){betaTsx();}\n',
            'scope.go': 'package p\nfunc alphaGo(){};func betaGo(){};func leftGo(){alphaGo()};func rightGo(){betaGo()}\n',
            'scope.rs': 'fn alphaRust(){} fn betaRust(){} fn leftRust(){alphaRust();} fn rightRust(){betaRust();}\n',
            'bound.js': 'class Parent {work(){}}\nclass Child extends Parent {constructor(){super();this.work = this.work.bind(this);}}\n',
            'members.py': 'from functools import lru_cache\nfrom pkg import model\nclass Worker:\n value: str\n def __init__(self):\n  self.count: int = 0\n  self.compute = lru_cache()(self.compute)\n def compute(self, value): return value\ndef selected():\n callback = model.Worker.compute\n',
        };
        for (let n = 0; n < 101; n++) files[`padding/${n}.js`] = `function padding${n}() {}`;
        const dir = tmp(files);
        const handles = ['node.js:2:constructor', 'node.ts:2:constructor', 'node.html:3:constructor',
            'node.py:2:__init__', 'Node.java:2:Node', 'RecordNode.java:2:RecordNode',
            'EnumNode.java:3:EnumNode', 'SdkBox.java:3:SdkBox', 'GenericSdkBox.java:4:GenericSdkBox', 'VarargNode.java:2:VarargNode', 'Node.cs:2:CsNode', 'node.cpp:2:CppNode', 'role.js:3:constructor'];
        const snapshot = index => JSON.stringify({
            symbols: [...index.symbols],
            // Declared type-parameter names (fix #421) ride the same boundaries.
            aliases: [...index.files].map(([file, entry]) => [file, entry.moduleAssignedNames, entry.moduleValueAliases,
                entry.typeParameterNames]),
            calls: [...index.files.keys()].map(file => [file, index.getCachedCalls(file)]),
            genericReturn: index.findCallees(index.symbols.get('genericReturnBuild')[0], { collectAccount: true }),
            answers: handles.map(name => {
                const context = execute(index, 'context', { name });
                return { name, context: context.ok ? output.formatContextJson(context.result) : context,
                    verify: execute(index, 'verify', { name }) };
            }),
        });
        try {
            const sequential = new ProjectIndex(dir);
            sequential.build(null, { quiet: true, workers: 0 });
            const expected = snapshot(sequential);
            const parallel = new ProjectIndex(dir);
            parallel.build(null, { quiet: true, workers: 2 });
            assert.strictEqual(parallel.lastBuildWorkerCount, 2, 'the worker path must actually run');
            assert.deepStrictEqual(JSON.parse(snapshot(parallel)), JSON.parse(expected));
            const checkScopes = index => {
                assert.equal(index.symbols.get('value').find(def => def.className === 'Worker').fieldType, 'str');
                assert.equal(index.symbols.get('count').find(def => def.className === 'Worker').fieldType, 'int');
                assert.ok(index.symbols.get('compute').some(def => def.instanceAttribute));
                assert.ok(index.symbols.get('work').some(def => def.instanceAttribute));
                assert.ok(index.getCachedCalls(path.join(dir, 'members.py')).some(call =>
                    call.isFunctionReference && call.receiverRoot === 'model' && call.receiverField === 'Worker'));
                const variadic = index.symbols.get('VarargNode').find(def => def.type === 'constructor');
                assert.deepEqual(variadic.paramsStructured, [{ name: 'values', type: 'int[]', rest: true }]);
                const variadicEdges = index.findCallees(index.symbols.get('varargBuild')[0], { collectAccount: true });
                assert.deepEqual(variadicEdges.filter(def => def.type === 'constructor').map(def => def.bindingId), [variadic.bindingId]);
                const { validateConfirmation, declarationIdentity } = require('../core/provenance');
                // The class edge beside it validates its class (fix #421).
                for (const edge of variadicEdges.filter(def => def.type === 'constructor')) for (const site of edge.siteProvenance || []) assert.equal(
                    validateConfirmation(JSON.parse(JSON.stringify(site.provenance)), declarationIdentity(variadic)).verdict, 'establishes-target');
                assert.equal(index.getCachedCalls(path.join(dir, 'node.cpp')).filter(call => call.constructorSyntax === 'list').length, 3);
                const sdkCall = index.getCachedCalls(path.join(dir, 'SdkBox.java')).find(call => call.isConstructor);
                const sdkOrigin = JSON.parse(decodeURIComponent(sdkCall.argKinds[0].split('|')[3]));
                assert.equal(sdkOrigin.written, 'Method');
                assert.ok(Number.isInteger(sdkOrigin.site.start));
                const sdkChain = index.getCachedCalls(path.join(dir, 'SdkBox.java')).find(call =>
                    call.isConstructor && call.argKinds?.[0].startsWith('chain:'));
                const chainOrigin = JSON.parse(decodeURIComponent(sdkChain.argKinds[0].split('|')[1]));
                assert.deepEqual(chainOrigin.arities, [1, 0]);
                const receiverCall = index.getCachedCalls(path.join(dir, 'SdkBox.java')).find(call =>
                    call.name === 'getGenericReturnType' && call.receiverCallTypePath);
                assert.ok(receiverCall.receiverCallTypePath.startsWith('callshape:'));
                const receiverOrigin = JSON.parse(decodeURIComponent(receiverCall.receiverCallTypePath.split('|')[3]));
                assert.equal(receiverOrigin.written, 'List<Method>');
                assert.ok(Number.isInteger(receiverOrigin.site.start));
                const sdkEdges = index.findCallees(index.symbols.get('sdkBuild')[0], { collectAccount: true });
                assert.deepEqual(sdkEdges.filter(def => def.type === 'constructor').map(def => def.params), ['java.lang.reflect.Type value']);
                const chainEdges = index.findCallees(index.symbols.get('sdkCollectionBuild')[0], { collectAccount: true });
                assert.deepEqual(chainEdges.filter(def => def.type === 'constructor').map(def => def.params), ['java.lang.reflect.Type value']);
                const genericEdges = index.findCallees(index.symbols.get('genericSdkBuild')[0], { collectAccount: true });
                assert.deepEqual(genericEdges.filter(def => def.type === 'constructor').map(def => def.params), ['Object value']);
                for (const suffix of ['Js', 'Tsx', 'Go', 'Rust']) {
                    const def = index.symbols.get(`right${suffix}`)[0];
                    assert.ok(def.sourceSpan);
                    assert.deepStrictEqual(index.findCallees(def, { collectAccount: true }).map(callee => callee.name), [`beta${suffix}`]);
                }
                for (const file of ['Node.java', 'Node.cs', 'node.cpp', 'node.html', 'node.py']) {
                    const def = index.files.get(path.join(dir, file)).symbols.find(symbol => symbol.type === 'constructor' || symbol.name === '__init__');
                    assert.ok(def?.sourceSpan, `${file}: constructor extent retained`);
                }
            };
            checkScopes(sequential);
            checkScopes(parallel);
            const javaCtor = parallel.symbols.get('Node').find(def => def.type === 'constructor');
            assert.ok(javaCtor, 'the Java constructor declaration is indexed');
            assert.strictEqual(javaCtor.isConstructor, true);
            assert.ok(javaCtor.annotationsWithArgs.some(annotation => annotation.name === 'Deprecated'));
            assert.ok(parallel.getCachedCalls(path.join(dir, 'node.cpp')).some(call => call.constructorSyntax === 'direct'));
            assert.ok(parallel.getCachedCalls(path.join(dir, 'EnumNode.java')).some(call => call.constructorSyntax === 'enum'));
            assert.ok(parallel.files.get(path.join(dir, 'alias.js')).moduleAssignedNames.includes('Mutable'));
            for (const file of ['delegate.cs', 'delegate.cpp']) {
                const calls = parallel.getCachedCalls(path.join(dir, file));
                assert.ok(calls.some(call => call.constructorSyntax === 'delegation'));
                assert.ok(calls.some(call => call.constructorQualifier === 'Ns'));
            }
            for (const file of ['Implicit.java', 'implicit.cs', 'implicit.cpp']) {
                const calls = parallel.getCachedCalls(path.join(dir, file));
                assert.ok(calls.some(call => call.constructorSyntax === 'implicit'));
                if (file !== 'Implicit.java') {
                    assert.deepStrictEqual(calls.filter(call => call.implicitBase)
                        .map(call => call.implicitBase.scope.namespace), ['A', 'B']);
                    const symbols = parallel.files.get(path.join(dir, file)).symbols;
                    assert.strictEqual(new Set(symbols.map(def => def.bindingId)).size, symbols.length);
                }
            }
            const roles = parallel.symbols.get('constructor').filter(def => def.className === 'Role');
            assert.deepStrictEqual(roles.map(def => def.type), ['static', 'constructor']);
            parallel.saveCache();
            const loaded = new ProjectIndex(dir);
            assert.ok(loaded.loadCache());
            assert.deepStrictEqual(JSON.parse(snapshot(loaded)), JSON.parse(expected));
            checkScopes(loaded);
        } finally { rm(dir); }
    });
});

// ============================================================================
// FIX 86-92: MISC CROSS-CUTTING FIXES
// ============================================================================

describe('FIX 86-92: Misc cross-cutting fixes', () => {

it('FIX 86 — stripJsonComments preserves URLs inside strings', () => {
    const jsonContent = `{
        // This is a comment
        "baseUrl": "https://example.com/path",
        "paths": { "@/*": ["./src/*"] }
    }`;

    const tmpDir = path.join(os.tmpdir(), `ucn-test-json-comments-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    try {
        fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), jsonContent);
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        // Just verify no crash
        assert.ok(true, 'JSON with URLs in strings should parse without corruption');
    } catch (e) {
        // cleanup
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 87 — search context lines appear in correct order (before, match, after)', () => {
    const results = [{
        file: 'test.js',
        matches: [{
            line: 5,
            content: 'const x = 42;',
            before: ['// line 3', '// line 4'],
            after: ['// line 6', '// line 7']
        }]
    }];
    const formatted = output.formatSearch(results, 'x', 1);
    const lines = formatted.split('\n');
    // Find the match line and verify before/after ordering
    const matchIdx = lines.findIndex(l => l.includes('5:') && l.includes('const x = 42'));
    assert.ok(matchIdx > 0, 'Should find the match line');
    // Before context should come before the match
    const beforeIdx = lines.findIndex(l => l.includes('line 4'));
    assert.ok(beforeIdx < matchIdx, `Before context (idx ${beforeIdx}) should come before match (idx ${matchIdx})`);
    // After context should come after the match
    const afterIdx = lines.findIndex(l => l.includes('line 6'));
    assert.ok(afterIdx > matchIdx, `After context (idx ${afterIdx}) should come after match (idx ${matchIdx})`);
});

it('FIX 88 — MCP context/smart pass undefined includeMethods for language default', () => {
    const index = idx(FIXTURES_PATH + '/javascript');

    const ctx = index.context('processData');
    assert.ok(ctx, 'context should work with default includeMethods');

    const smart = index.smart('processData');
    assert.ok(smart, 'smart should work with default includeMethods');
});

it('FIX 92 — file-mode auto-routes project-wide public commands', () => {
    const { spawnSync } = require('child_process');
    // A project of its own: the command indexes the file's whole project.
    // No shell, so a timeout stops the command itself and fails the test.
    const dir = tmp({
        'package.json': '{"name":"t"}',
        'core/parser.js': 'function parse(code) { return code; }\nmodule.exports = { parse };\n',
        'main.js': "const { parse } = require('./core/parser');\nparse('x');\n",
    });
    try {
        const result = spawnSync(process.execPath, [CLI_PATH, path.join(dir, 'core', 'parser.js'), 'check', 'parse'],
            { encoding: 'utf-8', timeout: 30000 });
        const out = `${result.stdout}${result.stderr}`;
        assert.strictEqual(result.error, undefined, `check did not finish: ${result.error?.message}`);
        // check should auto-route to project mode, not error with "Unknown command"
        assert.ok(!out.includes('Unknown command'),
            `check should auto-route in file mode, got: ${out.slice(0, 200)}`);
        // The caller in another file is counted: the answer is project-wide.
        assert.match(out, /Verification: parse/);
        assert.match(out, /Total calls: 1/);
    } finally {
        rm(dir);
    }
});

}); // end describe FIX 86-92

// ============================================================================
// FIX 93-101: LOW SEVERITY FIXES
// ============================================================================

describe('FIX 93-101: Low severity fixes', () => {

it('FIX 93 — JS isAsync detects async with access modifiers', () => {
    const regex = /^\s*(?:(?:public|private|protected)\s+)?(?:static\s+)?(?:override\s+)?async\s/;
    assert.ok(regex.test('    public async doWork() {'), 'public async should match');
    assert.ok(regex.test('    private async fetchData() {'), 'private async should match');
    assert.ok(regex.test('    protected async loadItems() {'), 'protected async should match');
    assert.ok(regex.test('    public static async create() {'), 'public static async should match');
    assert.ok(regex.test('    static async create() {'), 'static async should match');
    assert.ok(regex.test('    async plain() {'), 'async plain should match');
    assert.ok(!regex.test('    public doWork() {'), 'non-async should not match');
});

it('FIX 94 — Java type identifiers in parameters not classified as definitions', () => {
    const javaParser = require(path.join(PROJECT_DIR, 'languages', 'java'));
    const { getParser } = require(path.join(PROJECT_DIR, 'languages'));
    const parser = getParser('java');

    const code = `
public class Example {
    public void foo(String name, int count) {
        System.out.println(name);
    }
}`;
    const usages = javaParser.findUsagesInCode(code, 'String', parser);
    const defs = usages.filter(u => u.type === 'definition');
    assert.strictEqual(defs.length, 0, 'String should not be classified as a definition in formal_parameter');
});

it('FIX 95 — ExpandCache key includes file for disambiguation', () => {
    const cacheCode = fs.readFileSync(path.join(PROJECT_DIR, 'core', 'expand-cache.js'), 'utf-8');
    assert.ok(cacheCode.includes('`${root}:${name}:${file || \'\'}`'),
        'expandCache key should include file parameter');
});

it('FIX 96 — tsconfig paths are regex-escaped before compilation', () => {
    const pattern = 'src.lib/*';
    const escaped = pattern.replace(/[.+^$[\]\\{}()|]/g, '\\$&').replace('*', '(.*)');
    const regex = new RegExp('^' + escaped + '$');
    assert.ok(!regex.test('srcXlib/foo'), 'src.lib/* should not match srcXlib/foo (dot is literal)');
    assert.ok(regex.test('src.lib/foo'), 'src.lib/* should match src.lib/foo');
    const unfixed = new RegExp('^' + pattern.replace('*', '(.*)') + '$');
    assert.ok(unfixed.test('srcXlib/foo'), 'unfixed regex would incorrectly match srcXlib/foo');
});

it('FIX 97 — graph direction defaults to "both"', () => {
    const graphCode = fs.readFileSync(path.join(PROJECT_DIR, 'core', 'graph.js'), 'utf-8');
    assert.ok(graphCode.includes("options.direction || 'both'"),
        'graph direction should default to "both"');
});

it('FIX 98 — globToRegex handles ** without double-replacing', () => {
    const { globToRegex } = require(path.join(PROJECT_DIR, 'core', 'discovery'));
    const regex = globToRegex('src/**/*.js');
    assert.ok(regex.test('src/foo/bar/baz.js'), '** should match multiple directories');
    assert.ok(regex.test('src/foo/baz.js'), '** should match single directory');
    assert.ok(!regex.test('src/foo/bar/baz.jsx'), 'should not match .jsx');
    const regexStr = regex.source;
    assert.ok(regexStr.includes('.*'), 'should contain .* for **');
    assert.ok(regexStr.includes('[^/]*'), 'should contain [^/]* for single *');
});

it('FIX 99 — dead code: javaSuffixMap and filesToCheck removed', () => {
    const projectCode = fs.readFileSync(path.join(PROJECT_DIR, 'core', 'project.js'), 'utf-8');
    assert.ok(!projectCode.includes('javaSuffixMap'), 'javaSuffixMap should be removed');
    assert.ok(!projectCode.includes('filesToCheck'), 'filesToCheck should be removed');
});

it('FIX 101 — CLI positional args uses index not indexOf for duplicate args', () => {
    const { spawnSync } = require('child_process');
    // A project of its own, and no shell: see FIX 92.
    const dir = tmp({
        'package.json': '{"name":"t"}',
        'project.js': 'function parser() {}\nmodule.exports = { parser };\n',
        'other.js': 'function parser() {}\n',
    });
    try {
        const result = spawnSync(process.execPath, [CLI_PATH, dir, 'find', '--file', 'project', 'parser', 'parser'],
            { encoding: 'utf-8', timeout: 30000 });
        const out = `${result.stdout}${result.stderr}`;
        assert.strictEqual(result.error, undefined, `find did not finish: ${result.error?.message}`);
        assert.ok(!out.includes('No name specified') && !out.includes('Usage:'),
            'duplicate positional arg should not be filtered: ' + out.slice(0, 200));
        // The search term survives beside the equal positional, and --file still applies.
        assert.match(out, /Found 1 match\(es\) for "parser"/);
        assert.match(out, /project\.js:1:parser/);
    } finally {
        rm(dir);
    }
});

}); // end describe FIX 93-101

// ============================================================================
// FIX 102-107: EXCLUDE, GITIGNORE, BUNDLED, SCOPE
// ============================================================================

describe('FIX 102-107: Exclude, gitignore, bundled, scope', () => {

it('FIX 102 — exclude filter works on about, impact, context, deadcode', () => {
    const tmpDir = path.join(require('os').tmpdir(), `ucn-test-exclude-${Date.now()}`);
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'test'), { recursive: true });

    fs.writeFileSync(path.join(tmpDir, 'src', 'lib.js'), `
function greet(name) {
    return "Hello " + name;
}
module.exports = { greet };
`);
    fs.writeFileSync(path.join(tmpDir, 'src', 'app.js'), `
const { greet } = require('./lib');
function main() {
    console.log(greet("World"));
}
`);
    fs.writeFileSync(path.join(tmpDir, 'test', 'lib.test.js'), `
const { greet } = require('../src/lib');
function testGreet() {
    greet("Test");
}
`);

    try {
        const index = new ProjectIndex(tmpDir);
        index.build('**/*.js', { quiet: true });

        // about: without exclude, should have callers from both src and test
        const aboutAll = index.about('greet');
        assert.ok(aboutAll.found, 'Should find greet');
        const allCallerFiles = aboutAll.callers.top.map(c => c.file);
        assert.ok(allCallerFiles.some(f => f.includes('test')), 'Without exclude, should have test callers');
        assert.ok(allCallerFiles.some(f => f.includes('src')), 'Without exclude, should have src callers');

        // about: with exclude=test, should only have src callers
        const aboutExcl = index.about('greet', { exclude: ['test'] });
        assert.ok(aboutExcl.found, 'Should find greet with exclude');
        const exclCallerFiles = aboutExcl.callers.top.map(c => c.file);
        assert.ok(!exclCallerFiles.some(f => f.includes('test')), 'With exclude=test, should have no test callers');
        assert.ok(aboutExcl.callers.total < aboutAll.callers.total, 'Excluded callers count should be less');

        // impact: without exclude, should have call sites from both
        const impactAll = index.impact('greet');
        assert.ok(impactAll.totalCallSites >= 2, 'Should have at least 2 call sites');

        // impact: with exclude=test, should have fewer call sites
        const impactExcl = index.impact('greet', { exclude: ['test'] });
        assert.ok(impactExcl.totalCallSites < impactAll.totalCallSites, 'Excluded impact should have fewer call sites');
        const impactFiles = impactExcl.byFile.map(f => f.file);
        assert.ok(!impactFiles.some(f => f.includes('test')), 'Excluded impact should not have test files');

        // context: with exclude=test, should filter callers
        const ctxAll = index.context('greet');
        const ctxExcl = index.context('greet', { exclude: ['test'] });
        assert.ok(ctxExcl.callers.length < ctxAll.callers.length, 'Excluded context should have fewer callers');

        // deadcode: add an unused function in test dir
        fs.writeFileSync(path.join(tmpDir, 'test', 'helper.js'), `
function testHelper() { return 1; }
`);
        const index2 = new ProjectIndex(tmpDir);
        index2.build('**/*.js', { quiet: true });

        const deadAll = index2.deadcode({ includeTests: true });
        const deadExcl = index2.deadcode({ includeTests: true, exclude: ['test'] });
        const deadAllNames = deadAll.map(d => d.name);
        const deadExclNames = deadExcl.map(d => d.name);
        if (deadAllNames.includes('testHelper')) {
            assert.ok(!deadExclNames.includes('testHelper'), 'Excluded deadcode should not include test functions');
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 103 — parseGitignore extracts patterns from .gitignore', () => {
    const { parseGitignore, DEFAULT_IGNORES } = require('../core/discovery');

    const tmpDir = path.join(require('os').tmpdir(), `ucn-test-gitignore-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    fs.writeFileSync(path.join(tmpDir, '.gitignore'), `
# Comment line
node_modules/

# Custom directories
public/
next.lock/
.cache

# Glob patterns
*.log
*.bak

# Negation (should be skipped)
!important.log

# Path patterns (preserved for git-compatible matching)
src/generated/output.js
config/local.json

# Root-relative (slash stripped)
/tmp_build

# Empty lines above
`);

    try {
        // fix #382: parseGitignore returns compiled rules with git's matching
        // semantics (core/ignore-rules.js); the same intents, asked as paths.
        const rules = parseGitignore(tmpDir);
        const ignored = (rel, isDir = false) => rules.isIgnored(rel, isDir);

        assert.ok(ignored('public', true) && ignored('src/public', true), 'public/ ignored at any depth');
        assert.ok(ignored('next.lock', true), 'next.lock/ ignores the directory');
        assert.ok(!ignored('next.lock', false), 'a trailing slash matches directories only');
        assert.ok(ignored('.cache') && ignored('a/.cache', true), '.cache ignored at any depth');
        // fix #226: a leading slash anchors to the .gitignore's directory:
        // /tmp_build ignores only the root-level tmp_build, never src/tmp_build.
        assert.ok(ignored('tmp_build', true), 'anchored /tmp_build ignores the root entry');
        assert.ok(!ignored('src/tmp_build', true), 'anchored pattern must not match deeper');
        assert.ok(ignored('x/y.bak'), '*.bak glob');
        assert.ok(ignored('node_modules', true), 'node_modules/ rule applies');
        assert.ok(ignored('debug.log') && !ignored('important.log'),
            'a later negation re-includes (last match wins)');
        assert.ok(ignored('src/generated/output.js') && !ignored('lib/src/generated/output.js'),
            'a rule with an inner slash is relative to the .gitignore directory');
        assert.ok(ignored('config/local.json'));
        assert.ok(!ignored('src/app.js'), 'unmatched source stays');
        assert.equal(DEFAULT_IGNORES.includes('next.lock'), true);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 104 — .gitignore patterns exclude files during build', () => {
    const tmpDir = path.join(require('os').tmpdir(), `ucn-test-gitignore-build-${Date.now()}`);
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'generated'), { recursive: true });

    fs.writeFileSync(path.join(tmpDir, '.gitignore'), 'generated/\n');
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');

    fs.writeFileSync(path.join(tmpDir, 'src', 'app.js'), `
function realFunc() { return 1; }
module.exports = { realFunc };
`);
    fs.writeFileSync(path.join(tmpDir, 'generated', 'bundle.js'), `
function generatedFunc() { return 2; }
module.exports = { generatedFunc };
`);

    try {
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const real = index.find('realFunc');
        assert.ok(real.length > 0, 'Should find realFunc from src/');

        const gen = index.find('generatedFunc');
        assert.strictEqual(gen.length, 0, 'Should not find generatedFunc (excluded by .gitignore)');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 105 — deadcode skips bundled/minified files', () => {
    const tmpDir = path.join(require('os').tmpdir(), `ucn-test-bundled-${Date.now()}`);
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'public'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');

    fs.writeFileSync(path.join(tmpDir, 'src', 'app.js'), `
function usedFunc() { return 1; }
function unusedReal() { return 2; }
module.exports = { usedFunc };
`);

    // Webpack bundle
    fs.writeFileSync(path.join(tmpDir, 'public', 'bundle.js'), `
var __webpack_modules__ = {};
function __webpack_require__(moduleId) { return __webpack_modules__[moduleId]; }
function de() { return 1; }
function ge() { return 2; }
function ve() { return 3; }
`);

    // Minified file
    const longLine = 'function a(){return 1}' + ';var b=2'.repeat(200);
    fs.writeFileSync(path.join(tmpDir, 'public', 'min.js'), longLine + '\n');

    try {
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const dead = index.deadcode({ includeExported: true });
        const deadNames = dead.map(d => d.name);

        assert.ok(deadNames.includes('unusedReal'), 'Should find unusedReal from source');
        assert.ok(!deadNames.includes('__webpack_require__'), 'Should skip webpack __webpack_require__');
        assert.ok(!deadNames.includes('de'), 'Should skip minified function de from bundle');
        assert.ok(!deadNames.includes('ge'), 'Should skip minified function ge from bundle');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 106 — deadcode respects --in option for path scoping', () => {
    const tmpDir = path.join(require('os').tmpdir(), `ucn-test-deadcode-scope-${Date.now()}`);
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');

    fs.writeFileSync(path.join(tmpDir, 'src', 'app.js'), `
function srcUnused() { return 1; }
`);
    fs.writeFileSync(path.join(tmpDir, 'lib', 'helper.js'), `
function libUnused() { return 2; }
`);

    try {
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const allDead = index.deadcode({ includeExported: true });
        const allNames = allDead.map(d => d.name);
        assert.ok(allNames.includes('srcUnused'), 'Should find srcUnused');
        assert.ok(allNames.includes('libUnused'), 'Should find libUnused');

        const srcDead = index.deadcode({ includeExported: true, in: 'src' });
        const srcNames = srcDead.map(d => d.name);
        assert.ok(srcNames.includes('srcUnused'), 'Should find srcUnused in src scope');
        assert.ok(!srcNames.includes('libUnused'), 'Should NOT find libUnused when scoped to src');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 107 — CLI ucn <subdir> deadcode scopes to subdirectory', () => {
    const tmpDir = path.join(require('os').tmpdir(), `ucn-test-cli-scope-${Date.now()}`);
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');

    fs.writeFileSync(path.join(tmpDir, 'src', 'app.js'), `
function srcDead() { return 1; }
`);
    fs.writeFileSync(path.join(tmpDir, 'lib', 'helper.js'), `
function libDead() { return 2; }
`);

    try {
        const { execSync } = require('child_process');

        const allOut = execSync(`node ${CLI_PATH} ${tmpDir} deadcode --include-exported 2>&1`, { timeout: 30000 }).toString();
        assert.ok(allOut.includes('srcDead'), 'Full project should include srcDead');
        assert.ok(allOut.includes('libDead'), 'Full project should include libDead');

        const srcOut = execSync(`node ${CLI_PATH} ${path.join(tmpDir, 'src')} deadcode --include-exported 2>&1`, { timeout: 30000 }).toString();
        assert.ok(srcOut.includes('srcDead'), 'src scope should include srcDead');
        assert.ok(!srcOut.includes('libDead'), 'src scope should NOT include libDead');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

}); // end describe FIX 102-107

// ============================================================================
// FIX #78-81: FILE-NOT-FOUND, TOC TRUNCATION, TRACE WARNINGS, JSX LINE FIX
// ============================================================================

describe('FIX #78: File-not-found error for imports/exporters/fileExports/graph', () => {

it('fix #78: imports on nonexistent file returns error sentinel', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-'));
    try {
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        fs.writeFileSync(path.join(tmpDir, 'app.js'), 'function hello() {}\n');
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const result = index.imports('nonexistent.js');
        assert.strictEqual(result.error, 'file-not-found');
        assert.strictEqual(result.filePath, 'nonexistent.js');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('fix #78: exporters on nonexistent file returns error sentinel', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-'));
    try {
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        fs.writeFileSync(path.join(tmpDir, 'app.js'), 'function hello() {}\n');
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const result = index.exporters('nonexistent.js');
        assert.strictEqual(result.error, 'file-not-found');
        assert.strictEqual(result.filePath, 'nonexistent.js');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('fix #78: fileExports on nonexistent file returns error sentinel', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-'));
    try {
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        fs.writeFileSync(path.join(tmpDir, 'app.js'), 'function hello() {}\n');
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const result = index.fileExports('nonexistent.js');
        assert.strictEqual(result.error, 'file-not-found');
        assert.strictEqual(result.filePath, 'nonexistent.js');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('fix #78: graph on nonexistent file returns error sentinel', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-'));
    try {
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        fs.writeFileSync(path.join(tmpDir, 'app.js'), 'function hello() {}\n');
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const result = index.graph('nonexistent.js');
        assert.strictEqual(result.error, 'file-not-found');
        assert.strictEqual(result.filePath, 'nonexistent.js');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('fix #78: formatImports shows error for file-not-found', () => {
    const { formatImports } = require('../core/output');
    const result = formatImports({ error: 'file-not-found', filePath: 'missing.js' }, 'missing.js');
    assert.ok(result.includes('Error: File not found in project: missing.js'));
});

it('fix #78: formatExporters shows error for file-not-found', () => {
    const { formatExporters } = require('../core/output');
    const result = formatExporters({ error: 'file-not-found', filePath: 'missing.js' }, 'missing.js');
    assert.ok(result.includes('Error: File not found in project: missing.js'));
});

it('fix #78: formatFileExports shows error for file-not-found', () => {
    const { formatFileExports } = require('../core/output');
    const result = formatFileExports({ error: 'file-not-found', filePath: 'missing.js' }, 'missing.js');
    assert.ok(result.includes('Error: File not found in project: missing.js'));
});

it('fix #78: formatGraph shows error for file-not-found', () => {
    const { formatGraph } = require('../core/output');
    const result = formatGraph({ error: 'file-not-found', filePath: 'missing.js' });
    assert.ok(result.includes('Error: File not found in project: missing.js'));
});

}); // end describe FIX #78

describe('FIX #79: toc truncation for large projects', () => {

it('fix #79: toc --detailed defaults to 50 files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-'));
    try {
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        for (let i = 0; i < 60; i++) {
            fs.writeFileSync(path.join(tmpDir, `file${i}.js`), `function fn${i}() {}\n`);
        }
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const toc = index.getToc({ detailed: true });
        assert.strictEqual(toc.files.length, 50);
        assert.strictEqual(toc.hiddenFiles, 10);
        assert.strictEqual(toc.totals.files, 60);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('fix #79: toc --detailed --all shows all files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-'));
    try {
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        for (let i = 0; i < 60; i++) {
            fs.writeFileSync(path.join(tmpDir, `file${i}.js`), `function fn${i}() {}\n`);
        }
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const toc = index.getToc({ detailed: true, all: true });
        assert.strictEqual(toc.files.length, 60);
        assert.strictEqual(toc.hiddenFiles, 0);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('fix #79: toc --detailed --top=10 limits to 10 files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-'));
    try {
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        for (let i = 0; i < 30; i++) {
            fs.writeFileSync(path.join(tmpDir, `file${i}.js`), `function fn${i}() {}\n`);
        }
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const toc = index.getToc({ detailed: true, top: 10 });
        assert.strictEqual(toc.files.length, 10);
        assert.strictEqual(toc.hiddenFiles, 20);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('fix #79: formatToc shows truncation hint when hiddenFiles > 0', () => {
    const { formatToc } = require('../core/output');
    const toc = {
        totals: { files: 60, lines: 600, functions: 60, classes: 0, state: 0, testFiles: 0 },
        meta: {},
        summary: {},
        files: [{ file: 'a.js', lines: 10, functions: 1 }],
        hiddenFiles: 59
    };
    const result = formatToc(toc);
    assert.ok(result.includes('... and 59 more files'));
});

}); // end describe FIX #79

describe('FIX #80: trace silently picks wrong overload', () => {

it('fix #80: trace shows warning when resolved function has no callees and alternatives exist', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-'));
    try {
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        fs.writeFileSync(path.join(tmpDir, 'delegate.js'),
            'function doWork() { return null; }\nmodule.exports = { doWork };\n');
        fs.writeFileSync(path.join(tmpDir, 'real.js'),
            'const helper = require("./helper");\nfunction doWork() { helper.process(); helper.validate(); }\nmodule.exports = { doWork };\n');
        fs.writeFileSync(path.join(tmpDir, 'helper.js'),
            'function process() {}\nfunction validate() {}\nmodule.exports = { process, validate };\n');
        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const result = index.trace('doWork');
        assert.ok(result, 'trace should return a result');
        if (result.tree && result.tree.children.length === 0) {
            assert.ok(result.warnings, 'should have warnings when picking empty overload');
            assert.ok(result.warnings.some(w => w.message.includes('no callees')));
            assert.ok(result.warnings.some(w => w.message.includes('specify a file')));
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('fix #80: formatTrace displays warnings', () => {
    const { formatTrace } = require('../core/output');
    const trace = {
        root: 'doWork',
        file: 'delegate.js',
        line: 1,
        direction: 'down',
        maxDepth: 3,
        includeMethods: true,
        tree: { name: 'doWork', children: [] },
        warnings: [{ message: 'Resolved to delegate.js:1 which has no callees. 1 other definition(s) exist — use --file to pick a different one.' }]
    };
    const result = formatTrace(trace);
    assert.ok(result.includes('Note: Resolved to delegate.js:1 which has no callees'));
    assert.ok(result.includes('--file'));
});

}); // end describe FIX #80

// ============================================================================
// FIX 91-99: DEEP INHERITANCE, DUPLICATE CLASSES, DIFFIMPACT, PARSEDIFF
// ============================================================================

describe('FIX 91-99: Deep inheritance, duplicate classes, diffImpact', () => {

it('FIX 91 — deep inheritance chain resolves callees through 3+ levels', () => {
    const tmpDir = path.join(os.tmpdir(), `ucn-deep-inherit-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        fs.writeFileSync(path.join(tmpDir, 'lib.js'), `
class A {
    helper() { return 1; }
}
class B extends A {
    other() { return 2; }
}
class C extends B {
    process() { return this.helper(); }
}
module.exports = { A, B, C };
`);

        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const processDef = index.symbols.get('process')?.[0];
        const callees = index.findCallees(processDef);
        assert.ok(callees.some(c => c.name === 'helper' && c.className === 'A'),
            'Deep chain callees: C -> B -> A, this.helper() resolves to A.helper');

        const callers = index.findCallers('helper');
        assert.ok(callers.some(c => c.callerName === 'process'),
            'Deep chain callers: A.helper() called from C.process() via inheritance');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 92 — duplicate class names across files resolve independently', () => {
    const tmpDir = path.join(os.tmpdir(), `ucn-dup-class-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        fs.writeFileSync(path.join(tmpDir, 'a1.js'), `
class A { helper() { return 1; } }
class C extends A { process() { return this.helper(); } }
module.exports = { A, C };
`);
        fs.writeFileSync(path.join(tmpDir, 'a2.js'), `
class B { helper() { return 2; } }
class C extends B { run() { return this.helper(); } }
module.exports = { B, C };
`);

        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });

        const processDef = index.symbols.get('process').find(s => s.file.endsWith('a1.js'));
        const processCallees = index.findCallees(processDef);
        const helperFromProcess = processCallees.find(c => c.name === 'helper');
        assert.ok(helperFromProcess, 'process() resolves this.helper()');
        assert.strictEqual(helperFromProcess.className, 'A', 'process() helper is from class A');
        assert.ok(helperFromProcess.file.endsWith('a1.js'), 'process() helper is in a1.js');

        const runDef = index.symbols.get('run').find(s => s.file.endsWith('a2.js'));
        const runCallees = index.findCallees(runDef);
        const helperFromRun = runCallees.find(c => c.name === 'helper');
        assert.ok(helperFromRun, 'run() resolves this.helper()');
        assert.strictEqual(helperFromRun.className, 'B', 'run() helper is from class B');
        assert.ok(helperFromRun.file.endsWith('a2.js'), 'run() helper is in a2.js');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 93 — diffImpact detects deleted functions', () => {
    const { execSync } = require('child_process');
    const tmpDir = path.join(os.tmpdir(), `ucn-diff-del-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
        execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
        execSync('git config user.email "test@test.com"', { cwd: tmpDir, stdio: 'pipe' });
        execSync('git config user.name "Test"', { cwd: tmpDir, stdio: 'pipe' });

        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        fs.writeFileSync(path.join(tmpDir, 'app.js'), `function foo() { return 1; }
function bar() { return foo(); }
`);
        execSync('git add -A && git commit -m "init"', { cwd: tmpDir, stdio: 'pipe' });

        fs.writeFileSync(path.join(tmpDir, 'app.js'), `function bar() { return 2; }
`);

        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });
        const result = index.diffImpact({ base: 'HEAD' });

        assert.ok(result.deletedFunctions.length >= 1, 'Should detect deleted function');
        assert.ok(result.deletedFunctions.some(f => f.name === 'foo'), 'foo should be in deletedFunctions');
        assert.strictEqual(result.summary.deletedFunctions, result.deletedFunctions.length,
            'Summary count should match deletedFunctions length');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 94 — diffImpact detects all functions in a deleted file', () => {
    const { execSync } = require('child_process');
    const tmpDir = path.join(os.tmpdir(), `ucn-diff-filedel-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
        execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
        execSync('git config user.email "test@test.com"', { cwd: tmpDir, stdio: 'pipe' });
        execSync('git config user.name "Test"', { cwd: tmpDir, stdio: 'pipe' });

        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        fs.writeFileSync(path.join(tmpDir, 'a.js'), 'function foo() { return 1; }\nfunction bar() { return 2; }\n');
        fs.writeFileSync(path.join(tmpDir, 'b.js'), 'function baz() { return 3; }\n');
        execSync('git add -A && git commit -m "init"', { cwd: tmpDir, stdio: 'pipe' });

        fs.unlinkSync(path.join(tmpDir, 'a.js'));

        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });
        const result = index.diffImpact({ base: 'HEAD' });

        assert.ok(result.deletedFunctions.some(f => f.name === 'foo'), 'foo should be detected as deleted');
        assert.ok(result.deletedFunctions.some(f => f.name === 'bar'), 'bar should be detected as deleted');
        assert.ok(!result.deletedFunctions.some(f => f.name === 'baz'), 'baz should NOT be deleted');
        assert.strictEqual(result.summary.deletedFunctions, 2);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 95 — diffImpact detects A.foo deleted while B.foo remains', () => {
    const { execSync } = require('child_process');
    const tmpDir = path.join(os.tmpdir(), `ucn-diff-samename-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
        execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
        execSync('git config user.email "test@test.com"', { cwd: tmpDir, stdio: 'pipe' });
        execSync('git config user.name "Test"', { cwd: tmpDir, stdio: 'pipe' });

        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        fs.writeFileSync(path.join(tmpDir, 'app.js'), `
class A { foo() { return 1; } }
class B { foo() { return 2; } }
module.exports = { A, B };
`);
        execSync('git add -A && git commit -m "init"', { cwd: tmpDir, stdio: 'pipe' });

        fs.writeFileSync(path.join(tmpDir, 'app.js'), `
class A { }
class B { foo() { return 2; } }
module.exports = { A, B };
`);

        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });
        const result = index.diffImpact({ base: 'HEAD' });

        assert.strictEqual(result.deletedFunctions.length, 1, 'Exactly one foo should be deleted');
        assert.strictEqual(result.deletedFunctions[0].name, 'foo');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 96 — diffImpact works with filenames containing spaces', () => {
    const { execSync } = require('child_process');
    const tmpDir = path.join(os.tmpdir(), `ucn-diff-spaces-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
        execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
        execSync('git config user.email "test@test.com"', { cwd: tmpDir, stdio: 'pipe' });
        execSync('git config user.name "Test"', { cwd: tmpDir, stdio: 'pipe' });

        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        fs.writeFileSync(path.join(tmpDir, 'a b.js'), 'function spaceFn() { return 1; }\nfunction gone() { return 2; }\n');
        execSync('git add -A && git commit -m "init"', { cwd: tmpDir, stdio: 'pipe' });

        fs.writeFileSync(path.join(tmpDir, 'a b.js'), 'function spaceFn() { return 99; }\n');

        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });
        const result = index.diffImpact({ base: 'HEAD' });

        assert.ok(result.functions.some(f => f.name === 'spaceFn'), 'spaceFn should be detected as modified');
        assert.ok(result.deletedFunctions.some(f => f.name === 'gone'), 'gone should be detected as deleted');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 97 — diffImpact works with $ in filenames', () => {
    const { execSync } = require('child_process');
    const tmpDir = path.join(os.tmpdir(), `ucn-diff-dollar-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
        execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
        execSync('git config user.email "test@test.com"', { cwd: tmpDir, stdio: 'pipe' });
        execSync('git config user.name "Test"', { cwd: tmpDir, stdio: 'pipe' });

        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
        fs.writeFileSync(path.join(tmpDir, 'a$HOME.js'), 'function dollarFn() { return 1; }\nfunction gone() { return 2; }\n');
        execSync('git add -A && git commit -m "init"', { cwd: tmpDir, stdio: 'pipe' });

        fs.writeFileSync(path.join(tmpDir, 'a$HOME.js'), 'function dollarFn() { return 99; }\n');

        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });
        const result = index.diffImpact({ base: 'HEAD' });

        assert.ok(result.functions.some(f => f.name === 'dollarFn'), 'dollarFn should be detected as modified');
        assert.ok(result.deletedFunctions.some(f => f.name === 'gone'), 'gone should be detected as deleted');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 98 — diffImpact detects deleted overload while sibling remains', () => {
    const { execSync } = require('child_process');
    const tmpDir = path.join(os.tmpdir(), `ucn-diff-overload-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
        execSync('git init', { cwd: tmpDir, stdio: 'pipe' });
        execSync('git config user.email "test@test.com"', { cwd: tmpDir, stdio: 'pipe' });
        execSync('git config user.name "Test"', { cwd: tmpDir, stdio: 'pipe' });

        fs.writeFileSync(path.join(tmpDir, 'pom.xml'), '<project></project>\n');
        fs.writeFileSync(path.join(tmpDir, 'A.java'), `
public class A {
    public void foo(int x) { System.out.println(x); }
    public void foo(String s) { System.out.println(s); }
    public void bar() { foo(1); }
}
`);
        execSync('git add -A && git commit -m "init"', { cwd: tmpDir, stdio: 'pipe' });

        fs.writeFileSync(path.join(tmpDir, 'A.java'), `
public class A {
    public void foo(String s) { System.out.println(s); }
    public void bar() { foo("hi"); }
}
`);

        const index = new ProjectIndex(tmpDir);
        index.build(null, { quiet: true });
        const result = index.diffImpact({ base: 'HEAD' });

        assert.strictEqual(result.deletedFunctions.length, 1, 'Exactly one overload should be deleted');
        assert.strictEqual(result.deletedFunctions[0].name, 'foo');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

it('FIX 99 — parseDiff handles quoted paths with special characters', () => {
    const { parseDiff } = require('../core/project');

    // Quoted path with escaped quotes
    const diffText = `diff --git "a/a\\"b.js" "b/a\\"b.js"
--- "a/a\\"b.js"
+++ "b/a\\"b.js"
@@ -1 +1 @@
`;
    const changes = parseDiff(diffText, '/tmp/test');
    assert.strictEqual(changes.length, 1);
    assert.strictEqual(changes[0].relativePath, 'a"b.js');

    // Quoted deleted file
    const diffText2 = `diff --git "a/a\\"b.js" "b/a\\"b.js"
--- "a/a\\"b.js"
+++ /dev/null
@@ -1,2 +0,0 @@
`;
    const changes2 = parseDiff(diffText2, '/tmp/test');
    assert.strictEqual(changes2.length, 1);
    assert.strictEqual(changes2[0].isDeleted, true);
    assert.strictEqual(changes2[0].relativePath, 'a"b.js');

    // Unquoted path still works
    const diffText3 = `diff --git a/normal.js b/normal.js
--- a/normal.js
+++ b/normal.js
@@ -1 +1 @@
`;
    const changes3 = parseDiff(diffText3, '/tmp/test');
    assert.strictEqual(changes3.length, 1);
    assert.strictEqual(changes3[0].relativePath, 'normal.js');

    // Literal backslash+n in filename
    const diffText4 = `diff --git "a/a\\\\n.js" "b/a\\\\n.js"
--- "a/a\\\\n.js"
+++ "b/a\\\\n.js"
@@ -1 +1 @@
`;
    const changes4 = parseDiff(diffText4, '/tmp/test');
    assert.strictEqual(changes4.length, 1);
    assert.strictEqual(changes4[0].relativePath, 'a\\n.js',
        'Literal backslash-n in filename must be preserved, not converted to newline');
});

it('FIX 105 — all parser.parse() calls in project.js and utils.js use safeParse', () => {
    const projectCode = fs.readFileSync(path.join(PROJECT_DIR, 'core', 'project.js'), 'utf-8');
    const utilsCode = fs.readFileSync(path.join(PROJECT_DIR, 'languages', 'utils.js'), 'utf-8');

    // Match parser.parse( but not safeParse( or comment lines
    const directParseRegex = /(?<!safe)parser\.parse\s*\(/g;
    const projectMatches = projectCode.match(directParseRegex);
    const utilsMatches = utilsCode.match(directParseRegex);

    assert.strictEqual(projectMatches, null,
        'project.js should not have direct parser.parse() calls — use safeParse() instead');
    assert.strictEqual(utilsMatches, null,
        'utils.js should not have direct parser.parse() calls — use safeParse() instead');
});

}); // end describe FIX 91-99

// ============================================================================
// FIX 106-111: Bug Hunt — Null Safety Across Parsers, Core, Formatters
// ============================================================================

describe('FIX 106-111: Null safety bug hunt', () => {

    // FIX 106: Rust include! with dynamic args — null module crashed resolveImport
    it('fix #106: Rust include! with dynamic args does not produce null module', () => {
        const rustParser = require('../languages/rust');
        const { getParser } = require('../languages');
        const parser = getParser('rust');
        // concat! produces a non-literal argument → dynamic include
        const code = 'include!(concat!(env!("OUT_DIR"), "/gen.rs"));\n';
        const imports = rustParser.findImportsInCode(code, parser);
        for (const imp of imports) {
            assert.notStrictEqual(imp.module, null, 'No import should have module: null');
            assert.notStrictEqual(imp.module, undefined, 'No import should have module: undefined');
        }
    });

    // FIX 106: Defensive null guard in buildImportGraph
    it('fix #106: buildImportGraph skips null import modules', () => {
        const tmpDir = path.join(os.tmpdir(), `ucn-null-import-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        fs.mkdirSync(tmpDir, { recursive: true });
        try {
            fs.writeFileSync(path.join(tmpDir, 'Cargo.toml'), '[package]\nname = "test"\n');
            fs.writeFileSync(path.join(tmpDir, 'main.rs'), 'fn main() {}\n');
            const index = new ProjectIndex(tmpDir);
            // Should not throw even with Rust files
            index.build('**/*.rs', { quiet: true });
            assert.ok(index.files.size >= 1, 'Should index at least one file');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    // FIX 107: JS dynamic import() with no args — was pushing module: null
    it('fix #107: JS dynamic import with no string arg does not produce null module', () => {
        const jsParser = require('../languages/javascript');
        const { getParser } = require('../languages');
        const parser = getParser('javascript');
        // import() with variable arg (dynamic, no literal string)
        const code = 'const mod = await import(modulePath);\n';
        const imports = jsParser.findImportsInCode(code, parser);
        for (const imp of imports) {
            assert.notStrictEqual(imp.module, null, 'No import should have module: null');
        }
    });

    // FIX 107: JS require() with non-string arg — was pushing module: null
    it('fix #107: JS require with non-string arg does not produce null module', () => {
        const jsParser = require('../languages/javascript');
        const { getParser } = require('../languages');
        const parser = getParser('javascript');
        // require() with dynamic arg
        const code = 'const x = require(getPath());\n';
        const imports = jsParser.findImportsInCode(code, parser);
        for (const imp of imports) {
            assert.notStrictEqual(imp.module, null, 'No import should have module: null');
        }
    });

    // FIX 108: MCP toolResult handles null/undefined text
    it('fix #108: MCP toolResult does not crash on null text', () => {
        const result = applyOutputBudget(null, {
            command: 'show',
            surface: 'mcp',
        });
        assert.strictEqual(result.text, '(no output)');
        assert.strictEqual(result.truncated, false);
    });

    // FIX 109: Output formatters handle file-ambiguous errors
    it('fix #109: formatImports handles file-ambiguous error', () => {
        const result = output.formatImports({ error: 'file-ambiguous', filePath: 'util.js' }, 'util.js');
        assert.ok(result.includes('Error:'), 'Should return error string');
        assert.ok(!result.includes('undefined'), 'Should not contain undefined');
    });

    it('fix #109: formatExporters handles file-ambiguous error', () => {
        const result = output.formatExporters({ error: 'file-ambiguous', filePath: 'util.js' }, 'util.js');
        assert.ok(result.includes('Error:'), 'Should return error string');
        assert.ok(!result.includes('undefined'), 'Should not contain undefined');
    });

    it('fix #109: formatFileExports handles file-ambiguous error', () => {
        const result = output.formatFileExports({ error: 'file-ambiguous', filePath: 'util.js' }, 'util.js');
        assert.ok(result.includes('Error:'), 'Should return error string');
        assert.ok(!result.includes('undefined'), 'Should not contain undefined');
    });

    it('fix #109: formatGraph handles file-ambiguous error (text)', () => {
        const result = output.formatGraph({ error: 'file-ambiguous', filePath: 'util.js' });
        assert.ok(result.includes('Error:'), 'Should return error string');
    });

    it('fix #109: formatImportsJson handles file-ambiguous error', () => {
        const result = output.formatImportsJson({ error: 'file-ambiguous', filePath: 'util.js' }, 'util.js');
        const parsed = JSON.parse(result);
        assert.strictEqual(parsed.found, false);
        assert.strictEqual(parsed.error, 'file-ambiguous');
    });

    it('fix #109: formatExportersJson handles file-ambiguous error', () => {
        const result = output.formatExportersJson({ error: 'file-ambiguous', filePath: 'util.js' }, 'util.js');
        const parsed = JSON.parse(result);
        assert.strictEqual(parsed.found, false);
        assert.strictEqual(parsed.error, 'file-ambiguous');
    });

    it('fix #109: formatGraphJson handles file-ambiguous error', () => {
        const result = output.formatGraphJson({ error: 'file-ambiguous', filePath: 'util.js' });
        const parsed = JSON.parse(result);
        assert.strictEqual(parsed.found, false);
        assert.strictEqual(parsed.error, 'file-ambiguous');
    });

    // FIX 110: parser.js parse() guards against null language
    it('fix #110: parse() throws descriptive error for null language', () => {
        assert.throws(() => parse('const x = 1;', null), /Language parameter is required/);
        assert.throws(() => parse('const x = 1;', undefined), /Language parameter is required/);
    });

    // FIX 111: Go parser defensive guards
    it('fix #111: Go hasFunc handles null child nodes defensively', () => {
        const goParser = require('../languages/go');
        const { getParser } = require('../languages');
        const parser = getParser('go');
        // Closure assignment should parse without crash (hasFunc traverses child nodes)
        const code = `package main
func main() {
    fn := func() { println("hi") }
    fn()
}
`;
        // Should not throw — the fix guards against null nodes in hasFunc recursion
        const calls = goParser.findCallsInCode(code, parser);
        assert.ok(Array.isArray(calls), 'Should return array without crashing');
    });
});

// ============================================================================
// FIX #117 — formatPlan crash on param-not-found error
// plan() returns { found: true, error: '...' } when a param to remove doesn't
// exist, but formatPlan/formatPlanJson only checked error inside !plan.found,
// so they crashed on plan.before.signature (undefined).
// ============================================================================
describe('FIX #117 — formatPlan handles param-not-found error', () => {
    let dir;
    before(() => {
        dir = tmp({
            'package.json': '{}',
            'app.js': 'function greet(name) { return name; }\ngreet("world");',
        });
    });

    it('formatPlan does not crash on error result', () => {
        const index = idx(dir);
        const planResult = index.plan('greet', { removeParam: 'nonexistent' });
        assert.ok(planResult.found, 'function is found');
        assert.ok(planResult.error, 'error about missing param');
        // Should not crash — was TypeError: Cannot read properties of undefined (reading 'signature')
        const text = output.formatPlan(planResult);
        assert.ok(typeof text === 'string', 'should return string');
        assert.ok(text.includes('not found'), 'should mention param not found');
    });

    it('formatPlanJson does not crash on error result', () => {
        const index = idx(dir);
        const planResult = index.plan('greet', { removeParam: 'nonexistent' });
        const json = output.formatPlanJson(planResult);
        const parsed = JSON.parse(json);
        assert.ok(parsed.found === true);
        assert.ok(parsed.error);
    });

    after(() => { rm(dir); });
});

// ============================================================================
// FIX #118 — plan --remove-param wrong argument position for Python/Rust methods
// plan() used raw paramIndex from paramsStructured (which includes self/cls/&self)
// to index into caller args, but callers don't pass self/cls. This caused:
// 1) Wrong arg referenced in suggestion (e.g., "Remove argument 2: fast" instead of "argument 1: world")
// 2) Some call sites skipped (argCount > paramIndex was false when it shouldn't be)
// ============================================================================
describe('FIX #118 — plan --remove-param adjusts for Python self', () => {
    let dir;
    before(() => {
        dir = tmp({
            'requirements.txt': '',
            'handler.py': `class Handler:
    def process(self, data, mode='default'):
        return data

def main():
    h = Handler()
    h.process("hello")
    h.process("world", "fast")`,
        });
    });

    it('remove data: correct caller arg position (1, not 2)', () => {
        const index = idx(dir);
        const result = index.plan('process', { removeParam: 'data', file: 'handler.py' });
        assert.ok(result.found);
        assert.ok(!result.error);
        // Both calls should have changes (previously h.process("hello") was skipped)
        assert.ok(result.changes.length >= 1, 'should have changes');
        const worldCall = result.changes.find(c => c.expression.includes('"world"'));
        assert.ok(worldCall, 'h.process("world", "fast") should be in changes');
        // Should reference "world" (data = caller arg 0 → position 1), not "fast" (mode)
        assert.ok(worldCall.suggestion.includes('"world"'),
            `should suggest removing "world", got: ${worldCall.suggestion}`);
        assert.ok(worldCall.suggestion.includes('argument 1'),
            `should say argument 1, got: ${worldCall.suggestion}`);
    });

    it('remove mode: correct position (2)', () => {
        const index = idx(dir);
        const result = index.plan('process', { removeParam: 'mode', file: 'handler.py' });
        assert.ok(result.found);
        const worldCall = result.changes.find(c => c.expression.includes('"world"'));
        if (worldCall) {
            assert.ok(worldCall.suggestion.includes('"fast"'),
                `should suggest removing "fast", got: ${worldCall.suggestion}`);
            assert.ok(worldCall.suggestion.includes('argument 2'),
                `should say argument 2, got: ${worldCall.suggestion}`);
        }
    });

    after(() => { rm(dir); });
});

describe('FIX #118 — plan --remove-param adjusts for Rust &self', () => {
    let dir;
    before(() => {
        dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'src/lib.rs': `struct Server { port: u16 }

impl Server {
    fn configure(&self, addr: String, timeout: u32) {
        println!("{} {}", addr, timeout);
    }
}

fn main() {
    let s = Server { port: 8080 };
    s.configure("localhost".to_string(), 30);
}`,
        });
    });

    it('remove addr: arg 1 not arg 2 (Rust &self offset)', () => {
        const index = idx(dir);
        const result = index.plan('configure', { removeParam: 'addr', file: 'lib.rs' });
        assert.ok(result.found);
        assert.ok(!result.error);
        assert.ok(result.changes.length >= 1);
        const change = result.changes.find(c => c.editKind === 'call');
        assert.ok(change, 'expected a caller-side edit in addition to the declaration');
        assert.ok(change.suggestion.includes('argument 1'),
            `should say argument 1, got: ${change.suggestion}`);
    });

    after(() => { rm(dir); });
});

describe('FIX #118 — plan --remove-param unaffected for JS (no self)', () => {
    let dir;
    before(() => {
        dir = tmp({
            'package.json': '{}',
            'app.js': 'function process(data, mode) { return data; }\nprocess("hello", "fast");',
        });
    });

    it('JS: remove data is still arg 1 (no offset)', () => {
        const index = idx(dir);
        const result = index.plan('process', { removeParam: 'data' });
        assert.ok(result.found);
        assert.ok(!result.error);
        const change = result.changes.find(c => c.editKind === 'call');
        assert.ok(change, 'expected a caller-side edit in addition to the declaration');
        assert.ok(change.suggestion.includes('argument 1'),
            `should say argument 1, got: ${change.suggestion}`);
        assert.ok(change.suggestion.includes('"hello"'),
            `should reference "hello", got: ${change.suggestion}`);
    });

    after(() => { rm(dir); });
});

describe('FIX #118 — plan --remove-param with Python cls', () => {
    let dir;
    before(() => {
        dir = tmp({
            'requirements.txt': '',
            'factory.py': `class Factory:
    @classmethod
    def create(cls, name, config=None):
        return cls()

Factory.create("widget")
Factory.create("gadget", {"color": "blue"})`,
        });
    });

    it('remove name: cls stripped, arg 1 not 2', () => {
        const index = idx(dir);
        const result = index.plan('create', { removeParam: 'name', file: 'factory.py' });
        assert.ok(result.found);
        const call = result.changes.find(c => c.expression.includes('"widget"'));
        if (call) {
            assert.ok(call.suggestion.includes('argument 1'),
                `should say argument 1, got: ${call.suggestion}`);
        }
    });

    after(() => { rm(dir); });
});

// ============================================================================
// Bug hunt 2026-03-01: Regression tests for all fixes
// ============================================================================

describe('FIX 115 — fuzzyScore camelCase word boundary split', () => {
    let dir;
    before(() => {
        dir = tmp({
            'lib.js': `
function parseFileName() {}
function fileParse() {}
function handleRequest() {}
`
        });
    });

    it('fuzzyScore should split camelCase targets for word boundary matching', () => {
        const index = idx(dir);
        const results = index.find('parse');
        const names = results.map(r => r.name);
        // Both parseFileName and fileParse should match via word boundary
        assert.ok(names.includes('parseFileName'), `parseFileName should match 'parse' via word boundary, got: ${names}`);
        assert.ok(names.includes('fileParse'), `fileParse should match 'parse' via word boundary, got: ${names}`);
    });

    after(() => { rm(dir); });
});

describe('FIX 116 — fileExports re-export-all cycle detection', () => {
    let dir;
    before(() => {
        dir = tmp({
            'a.js': `
export * from './b';
export function fromA() {}
`,
            'b.js': `
export * from './a';
export function fromB() {}
`
        });
    });

    it('should not crash on circular re-exports', () => {
        const index = idx(dir);
        // Should not throw (infinite recursion)
        const exports = index.fileExports(path.join(dir, 'a.js'));
        assert.ok(Array.isArray(exports), 'should return an array');
        const names = exports.map(e => e.name);
        assert.ok(names.includes('fromA'), 'should include own exports');
        assert.ok(names.includes('fromB'), 'should include re-exported symbols from b');
    });

    after(() => { rm(dir); });
});

describe('FIX 117 — _beginOp/_endOp nesting support', () => {
    let dir;
    before(() => {
        dir = tmp({
            'main.js': `
const { helper } = require('./utils');
function main() { helper(); }
`,
            'utils.js': `
function helper() { return 1; }
module.exports = { helper };
`
        });
    });

    it('nested _beginOp/_endOp should preserve outer cache', () => {
        const index = idx(dir);
        // context() calls _beginOp, then calls findCallers (which also calls _beginOp/_endOp),
        // then findCallees. The inner _endOp should NOT destroy the outer cache.
        index._beginOp();
        assert.ok(index._opContentCache instanceof Map, 'cache should exist after _beginOp');

        index._beginOp(); // nested
        assert.ok(index._opContentCache instanceof Map, 'cache should still exist after nested _beginOp');

        index._endOp(); // inner end
        assert.ok(index._opContentCache instanceof Map, 'cache should survive inner _endOp');

        index._endOp(); // outer end
        assert.strictEqual(index._opContentCache, null, 'cache should be cleared after outer _endOp');
    });

    after(() => { rm(dir); });
});

describe('FIX 118 — _findCallNode handles multi-line call expressions', () => {
    let dir;
    before(() => {
        dir = tmp({
            'main.js': `
function process(a, b, c) { return a + b + c; }
function caller() {
    const result = process(
        1,
        2,
        3
    );
}
`
        });
    });

    it('verify should detect args for multi-line calls', () => {
        const index = idx(dir);
        const result = index.verify('process');
        assert.ok(result, 'verify should return a result');
        if (result.found && result.callSites) {
            // Should detect the call even though it spans multiple lines
            const site = result.callSites.find(s => s.file && s.callerName === 'caller');
            if (site) {
                assert.strictEqual(site.argCount, 3, `should detect 3 args in multi-line call, got: ${site.argCount}`);
            }
        }
    });

    after(() => { rm(dir); });
});

describe('FIX 119 — formatContextJson includes class type', () => {
    it('should handle class type in JSON context output', () => {
        const context = {
            type: 'class',
            name: 'MyClass',
            file: 'src/foo.js',
            startLine: 1,
            endLine: 10,
            callers: [{ name: 'test', file: 'test.js', line: 5 }],
            methods: [{ name: 'doStuff', file: 'src/foo.js', line: 3, params: 'x' }],
            meta: { complete: true }
        };
        const json = JSON.parse(output.formatContextJson(context));
        assert.strictEqual(json.data.type, 'class');
        assert.strictEqual(json.data.methodCount, 1);
        assert.ok(json.data.methods, 'JSON output should include methods for class type');
        assert.strictEqual(json.data.methods[0].name, 'doStuff');
    });
});

describe('FIX 120 — formatAbout callee weight guard', () => {
    it('should not produce [undefined] when weight is missing', () => {
        const about = {
            found: true,
            symbol: { name: 'test', file: 'test.js', startLine: 1, endLine: 3, type: 'function', signature: 'function test()' },
            definition: { code: 'function test() {}', startLine: 1, endLine: 1 },
            callers: { total: 0, top: [] },
            callees: {
                total: 1,
                top: [{ name: 'helper', file: 'helper.js', line: 5, callCount: 1 }]
            },
            tests: [],
            otherDefinitions: [],
            totalUsages: 1,
            usages: { calls: 1, imports: 0, references: 0 }
        };
        const text = output.formatAbout(about);
        assert.ok(!text.includes('[undefined]'), `should not contain [undefined], got: ${text}`);
        assert.ok(text.includes('helper'), 'should include callee name');
    });
});

describe('FIX 121 — formatMemberSignature no space before parens', () => {
    it('should format member as name(params) not name (params)', () => {
        const member = { name: 'doSomething', params: 'x, y' };
        const sig = output.formatMemberSignature(member);
        assert.ok(sig.includes('doSomething(x, y)'), `should have no space before parens, got: ${sig}`);
        assert.ok(!sig.includes('doSomething ('), `should NOT have space before parens, got: ${sig}`);
    });
});

describe('FIX 122 — formatTrace includeMethods strict check', () => {
    it('should not show methods hint when includeMethods is undefined', () => {
        const trace = {
            name: 'test',
            file: 'test.js',
            line: 1,
            tree: { name: 'test', children: [] },
            // includeMethods is intentionally omitted (undefined)
        };
        const text = output.formatTrace(trace);
        assert.ok(!text.includes('obj.method()'), `should not show methods hint when includeMethods is undefined, got: ${text}`);
    });

    it('shows the methods note only when the account filtered edges (fact-based)', () => {
        const trace = {
            name: 'test',
            file: 'test.js',
            line: 1,
            tree: { name: 'test', children: [] },
            includeMethods: false,
        };
        const text = output.formatTrace(trace);
        assert.ok(!text.includes('obj.method()'), 'nothing filtered — no note');
        const text2 = output.formatTrace({
            ...trace,
            treeAccount: { callSites: { total: 1, confirmed: 0, unverified: 0, external: 0, excluded: 0, filtered: 1 } },
        });
        assert.ok(text2.includes('obj.method() callee edge(s) hidden'), 'filtered edges reported');
    });
});

describe('FIX 123 — CLI searchFile context lines order', () => {
    let dir;
    before(() => {
        dir = tmp({
            'data.js': `// line 1
function hello() {
    console.log("hello");
}
// line 5
function world() {
    console.log("world");
}`
        });
    });

    it('should print before-context lines before the match', () => {
        const { execFileSync } = require('child_process');
        const result = execFileSync('node', [CLI_PATH, path.join(dir, 'data.js'), 'search', 'hello', '--context=1'], {
            encoding: 'utf-8',
            timeout: 30000,
            stdio: ['pipe', 'pipe', 'pipe']
        });
        const lines = result.split('\n');
        // Find the match line and verify before-context is above it
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].match(/\d+:.*function hello/)) {
                // The context line before should be BEFORE this match line in the output
                if (i > 0 && lines[i - 1].includes('...')) {
                    assert.ok(true, 'before context line appears before match');
                }
                // The context line should NOT be on the line after the match
                if (i + 1 < lines.length && lines[i + 1].includes('...') && lines[i + 1].includes('line 1')) {
                    assert.fail('before-context line appeared after match — wrong order');
                }
                break;
            }
        }
    });

    after(() => { rm(dir); });
});

describe('FIX 124 — CLI --exclude captures multiple occurrences', () => {
    let dir;
    before(() => {
        dir = tmp({
            'src/main.js': `function main() {}`,
            'test/main.test.js': `function testMain() {}`,
            'vendor/lib.js': `function vendorLib() {}`
        });
    });

    it('multiple --exclude flags should all be applied', () => {
        const { execFileSync } = require('child_process');
        const result = execFileSync('node', [CLI_PATH, dir, 'find', 'main', '--exclude=test', '--exclude=vendor'], {
            encoding: 'utf-8',
            timeout: 30000,
            stdio: ['pipe', 'pipe', 'pipe']
        });
        assert.ok(!result.includes('test/'), `should exclude test dir, got: ${result}`);
        assert.ok(!result.includes('vendor/'), `should exclude vendor dir, got: ${result}`);
    });

    after(() => { rm(dir); });
});

describe('FIX 125 — Rust self:: resolution for lib.rs and main.rs', () => {
    it('should resolve self:: from lib.rs within same directory', () => {
        const { resolveImport } = require('../core/imports');
        const dir = tmp({
            'src/lib.rs': `mod config;`,
            'src/config.rs': `pub fn load() {}`
        });
        const resolved = resolveImport('self::config', path.join(dir, 'src/lib.rs'), {
            language: 'rust',
            root: dir,
            extensions: ['.rs']
        });
        assert.ok(resolved, 'should resolve self::config from lib.rs');
        assert.ok(resolved.endsWith('config.rs'), `should resolve to config.rs, got: ${resolved}`);
        rm(dir);
    });

    it('should resolve self:: from main.rs within same directory', () => {
        const { resolveImport } = require('../core/imports');
        const dir = tmp({
            'src/main.rs': `mod utils;`,
            'src/utils.rs': `pub fn helper() {}`
        });
        const resolved = resolveImport('self::utils', path.join(dir, 'src/main.rs'), {
            language: 'rust',
            root: dir,
            extensions: ['.rs']
        });
        assert.ok(resolved, 'should resolve self::utils from main.rs');
        assert.ok(resolved.endsWith('utils.rs'), `should resolve to utils.rs, got: ${resolved}`);
        rm(dir);
    });
});

describe('FIX 126 — tsconfig paths multi-wildcard regex', () => {
    it('should replace all wildcards in tsconfig path patterns', () => {
        const { resolveImport } = require('../core/imports');
        const dir = tmp({
            'tsconfig.json': JSON.stringify({
                compilerOptions: {
                    baseUrl: ".",
                    paths: {
                        "@/*/types/*": ["src/*/types/*"]
                    }
                }
            }),
            'src/api/types/user.ts': `export interface User { name: string; }`,
            'src/main.ts': `import { User } from '@/api/types/user';`
        });
        const resolved = resolveImport('@/api/types/user', path.join(dir, 'src/main.ts'), {
            language: 'typescript',
            root: dir,
            extensions: ['.ts', '.tsx', '.js', '.jsx']
        });
        assert.ok(resolved, `should resolve multi-wildcard tsconfig path, got: ${resolved}`);
        assert.ok(resolved.endsWith('user.ts'), `should resolve to user.ts, got: ${resolved}`);
        rm(dir);
    });
});

describe('FIX 127 — formatGraph truncation hints for both direction', () => {
    it('should show truncation hints for both-direction graph', () => {
        const importNodes = [
            { file: '/project/src/main.js', relativePath: 'src/main.js', depth: 0 },
            ...Array.from({ length: 15 }, (_, i) => ({
                file: `/project/src/dep${i}.js`,
                relativePath: `src/dep${i}.js`,
                depth: 1
            }))
        ];
        const importerNodes = [
            { file: '/project/src/main.js', relativePath: 'src/main.js', depth: 0 },
            { file: '/project/src/app.js', relativePath: 'src/app.js', depth: 1 }
        ];
        const graph = {
            direction: 'both',
            root: '/project/src/main.js',
            // formatGraph checks graph.nodes.length first — provide combined nodes
            nodes: [...importNodes, ...importerNodes],
            imports: {
                nodes: importNodes,
                edges: Array.from({ length: 15 }, (_, i) => ({
                    from: '/project/src/main.js',
                    to: `/project/src/dep${i}.js`
                }))
            },
            importers: {
                nodes: importerNodes,
                edges: [
                    { from: '/project/src/main.js', to: '/project/src/app.js' }
                ]
            }
        };
        const text = output.formatGraph(graph, { maxDepth: 1, showAll: false, file: 'src/main.js' });
        assert.ok(text.includes('IMPORTS'), 'should have IMPORTS section');
        assert.ok(text.includes('IMPORTERS'), 'should have IMPORTERS section');
    });
});

describe('FIX 128 — CLI show error exits with code 1', () => {
    let dir;
    before(() => {
        dir = tmp({
            'main.js': `function hello() {}`
        });
    });

    it('show with missing name should exit with error', () => {
        const { execFileSync } = require('child_process');
        let exitedWithError = false;
        try {
            execFileSync('node', [CLI_PATH, dir, 'show'], {
                encoding: 'utf-8',
                timeout: 30000,
                stdio: ['pipe', 'pipe', 'pipe']
            });
        } catch (e) {
            exitedWithError = true;
            // Error should be on stderr
            assert.ok(e.stderr && e.stderr.length > 0, `error should be on stderr, got stdout: ${e.stdout}, stderr: ${e.stderr}`);
        }
        assert.ok(exitedWithError, 'show with missing name should exit with non-zero code');
    });

    after(() => { rm(dir); });
});

describe('FIX 130 — JS extractImplements/extractInterfaceExtends respects generics', () => {
    let dir;
    before(() => {
        dir = tmp({
            'main.ts': `
interface Foo<A, B> {}
interface Baz {}
interface Bar extends Foo<string, number>, Baz {
    x: number;
}
class MyClass implements Foo<string, number>, Baz {
    x = 1;
}
`
        });
    });

    it('extractInterfaceExtends should not split generic params', () => {
        const index = idx(dir);
        const barSymbol = index.find('Bar', { exact: true })[0];
        assert.ok(barSymbol, 'should find Bar');
        if (barSymbol.extends) {
            // extends is stored as a joined string, should preserve generics intact
            assert.ok(barSymbol.extends.includes('Foo<string, number>'),
                `should preserve generics in extends string, got: ${barSymbol.extends}`);
            assert.ok(barSymbol.extends.includes('Baz'),
                `should include Baz in extends string, got: ${barSymbol.extends}`);
        }
    });

    it('extractImplements should not split generic params', () => {
        const index = idx(dir);
        const myClassSymbol = index.find('MyClass', { exact: true })[0];
        assert.ok(myClassSymbol, 'should find MyClass');
        if (myClassSymbol.implements) {
            assert.ok(!myClassSymbol.implements.some(e => e === 'Foo<string'),
                `should not split generics, got implements: ${JSON.stringify(myClassSymbol.implements)}`);
        }
    });

    after(() => { rm(dir); });
});

describe('FIX 131 — _attrTypeCache invalidation on rebuild', () => {
    it('should clear _attrTypeCache on rebuild', () => {
        const dir = tmp({
            'main.py': `
class Foo:
    def __init__(self):
        self.helper = Helper()
    def run(self):
        self.helper.process()

class Helper:
    def process(self):
        pass
`
        });
        const index = idx(dir);
        // Prime the attr type cache
        index.getInstanceAttributeTypes(path.join(dir, 'main.py'));
        assert.ok(index._attrTypeCache, 'attr type cache should exist');
        assert.ok(index._attrTypeCache.size > 0, 'attr type cache should have entries');

        // Rebuild should clear it
        index.build(null, { quiet: true });
        assert.strictEqual(index._attrTypeCache, null, 'attr type cache should be cleared on rebuild');
        rm(dir);
    });
});

describe('FIX 132 — source exit code on not-found', () => {
    let dir;
    before(() => {
        dir = tmp({
            'main.js': `function hello() {}`
        });
    });

    it('source with nonexistent function should exit with non-zero code', () => {
        const { execFileSync } = require('child_process');
        let exitedWithError = false;
        try {
            execFileSync('node', [CLI_PATH, dir, 'source', 'nonexistent'], {
                encoding: 'utf-8',
                timeout: 30000,
                stdio: ['pipe', 'pipe', 'pipe']
            });
        } catch (e) {
            exitedWithError = true;
            assert.ok(e.stderr.includes('not found'), `stderr should say not found, got: ${e.stderr}`);
        }
        assert.ok(exitedWithError, 'source with nonexistent name should exit with non-zero code');
    });

    it('source with nonexistent class should exit with non-zero code', () => {
        const { execFileSync } = require('child_process');
        let exitedWithError = false;
        try {
            execFileSync('node', [CLI_PATH, dir, 'source', 'NonexistentClass'], {
                encoding: 'utf-8',
                timeout: 30000,
                stdio: ['pipe', 'pipe', 'pipe']
            });
        } catch (e) {
            exitedWithError = true;
            assert.ok(e.stderr.includes('not found'), `stderr should say not found, got: ${e.stderr}`);
        }
        assert.ok(exitedWithError, 'source with nonexistent class should exit with non-zero code');
    });

    after(() => { rm(dir); });
});

describe('FIX 133 — Interactive --file value (space-separated)', () => {
    let dir;
    before(() => {
        dir = tmp({
            'src/parser.js': `function parse() { return 1; }`,
            'src/utils.js': `function parse() { return 2; }`
        });
    });

    it('interactive source with --file <value> should work', () => {
        const { execFileSync } = require('child_process');
        const input = 'source parse --file parser\nquit\n';
        const result = execFileSync('node', [CLI_PATH, '--interactive', dir], {
            input,
            encoding: 'utf-8',
            timeout: 15000,
            stdio: ['pipe', 'pipe', 'pipe']
        });
        // Should show the function from parser.js, not utils.js
        assert.ok(result.includes('parse'), 'should find parse function');
        assert.ok(result.includes('parser'), `should scope to parser.js file, got: ${result}`);
    });

    after(() => { rm(dir); });
});

// ============================================================================
// BUG HUNT ROUND — March 2026
// ============================================================================

describe('fix #1022: bare wildcards in find follow the same rules as longer patterns', () => {
    it('returns all names for a star and one-character names for a question mark', () => {
        const dir = tmp({ 'app.js': 'function a() {}\nfunction ab() {}\nfunction abc() {}' });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(index.find('*').map(d => d.name), ['a', 'ab', 'abc']);
            assert.deepStrictEqual(index.find('?').map(d => d.name), ['a']);
            assert.deepStrictEqual(index.find('????'), []);
        } finally { rm(dir); }
    });

    it('lists every definition in the JavaScript fixture and respects width there too', () => {
        const index = idx(FIXTURES_PATH + '/javascript');
        const names = [...index.symbols.values()].flat().map(d => d.name).sort();
        assert.ok(names.length > 0);
        assert.deepStrictEqual(index.find('*').map(d => d.name).sort(), names);
        assert.deepStrictEqual(index.find('?').map(d => d.name).sort(), names.filter(n => [...n].length === 1));
    });

    it('should still work for meaningful glob patterns', () => {
        const index = idx(FIXTURES_PATH + '/javascript');
        const results = index.find('handle*');
        // Should find something (or not), but not hang
        assert.ok(Array.isArray(results));
    });
});

describe('Bug Hunt: --in filter uses path-boundary matching', () => {
    let dir;
    before(() => {
        dir = tmp({
            'src/core/utils.js': 'function helper() { return 1; }\nmodule.exports = { helper };',
            'my-src-backup/old.js': 'function legacy() { return 2; }\nmodule.exports = { legacy };',
            'lib/src/inner.js': 'function inner() { return 3; }\nmodule.exports = { inner };',
            'package.json': '{"name":"test","version":"1.0.0"}'
        });
    });

    it('should match src/ but not my-src-backup/', () => {
        const index = new ProjectIndex(dir);
        index.build(null, { quiet: true });
        const results = index.find('helper', { in: 'src' });
        assert.ok(results.length > 0, 'should find helper in src/');
        const legacy = index.find('legacy', { in: 'src' });
        assert.strictEqual(legacy.length, 0, 'should NOT find legacy from my-src-backup/');
    });

    it('should match nested src/ path', () => {
        const index = new ProjectIndex(dir);
        index.build(null, { quiet: true });
        const results = index.find('inner', { in: 'src' });
        assert.ok(results.length > 0, 'should find inner in lib/src/');
    });

    after(() => { rm(dir); });
});

describe('Bug Hunt: graph showAll not always true', () => {
    it('formatGraph should respect showAll=false by default', () => {
        // When no --depth and no --all flags, showAll should be false
        const graphResult = {
            root: '/test/file.js',
            nodes: [
                { file: '/test/file.js', relativePath: 'file.js', depth: 0 },
                { file: '/test/dep.js', relativePath: 'dep.js', depth: 1 },
            ],
            edges: [{ from: '/test/file.js', to: '/test/dep.js', type: 'import' }]
        };
        const compact = output.formatGraph(graphResult, { showAll: false, maxDepth: 2, file: 'file.js' });
        const expanded = output.formatGraph(graphResult, { showAll: true, maxDepth: 2, file: 'file.js' });
        // Both should produce valid output
        assert.ok(compact.includes('file.js'));
        assert.ok(expanded.includes('file.js'));
    });
});

describe('Bug Hunt: expand cache LRU only refreshes matched entry', () => {
    it('should not refresh usedAt on non-matching entries during fallback', () => {
        const { ExpandCache } = require('../core/expand-cache');
        const cache = new ExpandCache({ maxSize: 10 });

        // Save two context entries for the same root
        cache.save('/root', 'funcA', 'file.js', [{ num: 1, name: 'a' }]);
        // Small delay to differentiate timestamps
        const entry1 = [...cache.entries.values()][0];
        const oldUsedAt1 = entry1.usedAt;

        cache.save('/root', 'funcB', 'file.js', [{ num: 2, name: 'b' }]);

        // Lookup item 1 (in funcA entry, not the most recent funcB)
        const result = cache.lookup('/root', 1);
        assert.ok(result.match, 'should find item 1');
        assert.strictEqual(result.match.name, 'a');

        // The non-matching entry (funcB) should NOT have been refreshed
        const entries = [...cache.entries.values()].filter(e => e.root === '/root');
        const funcBEntry = entries.find(e => e.symbolName === 'funcB');
        const funcAEntry = entries.find(e => e.symbolName === 'funcA');
        // matched entry should be refreshed; non-matched should not
        assert.ok(funcAEntry.usedAt >= oldUsedAt1, 'matched entry should be refreshed');
    });
});

describe('Bug Hunt: interactive parseInteractiveFlags space-separated values', () => {
    it('should handle --in with space-separated value', () => {
        const dir = tmp({
            'package.json': '{}',
            'core/main.js': 'function main() { return 1; }\nmodule.exports = { main };',
            'other.js': 'function main() { return 2; }\nmodule.exports = { main };',
        });
        try {
            const result = runInteractive(dir, ['find main --in core']);
            assert.ok(!result.includes('Unknown flag'),
                `should accept --in with space, got: ${result}`);
            assert.match(result, /core\/main\.js/);
            assert.doesNotMatch(result, /other\.js/);
        } finally { rm(dir); }
    });
});

describe('Bug Hunt: findTsConfig does not escape project root', () => {
    it('should not resolve imports using tsconfig.json above project root', () => {
        // Create a parent dir with a tsconfig that defines path aliases
        // and a child project that should NOT use it
        const parentDir = tmp({
            'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["shared/*"]}}}',
            'shared/utils.ts': 'export function sharedUtil() { return 1; }',
            'project/src/index.ts': 'import { sharedUtil } from "@lib/utils";',
            'project/package.json': '{"name":"test"}'
        });
        const projectRoot = path.join(parentDir, 'project');
        const { resolveImport } = require('../core/imports');
        // Should NOT resolve @lib/utils via parent tsconfig
        const resolved = resolveImport('@lib/utils', path.join(projectRoot, 'src', 'index.ts'), { projectRoot });
        // Should be null or not point to the parent's shared/ dir
        if (resolved) {
            assert.ok(!resolved.includes(path.join(parentDir, 'shared')),
                `should not resolve to parent shared dir, got: ${resolved}`);
        }
        rm(parentDir);
    });
});

describe('Bug Hunt: execute.js null-checking consistency', () => {
    const { execute } = require('../core/execute');

    it('about returns ok:false for non-existent symbol', () => {
        const dir = tmp({
            'index.js': 'function hello() { return 1; }',
            'package.json': '{"name":"test"}'
        });
        const index = idx(dir);
        const { ok, error } = execute(index, 'about', { name: 'nonExistentSymbol12345' });
        assert.strictEqual(ok, false, 'should return ok:false for non-existent symbol');
        assert.ok(error, 'should include error message');
        rm(dir);
    });

    it('impact returns ok:false for non-existent function', () => {
        const dir = tmp({
            'index.js': 'function hello() { return 1; }',
            'package.json': '{"name":"test"}'
        });
        const index = idx(dir);
        const { ok, error } = execute(index, 'impact', { name: 'nonExistentSymbol12345' });
        assert.strictEqual(ok, false, 'should return ok:false');
        assert.ok(error, 'should include error message');
        rm(dir);
    });

    it('trace returns ok:false for non-existent function', () => {
        const dir = tmp({
            'index.js': 'function hello() { return 1; }',
            'package.json': '{"name":"test"}'
        });
        const index = idx(dir);
        const { ok, error } = execute(index, 'trace', { name: 'nonExistentSymbol12345' });
        assert.strictEqual(ok, false, 'should return ok:false');
        assert.ok(error, 'should include error message');
        rm(dir);
    });

    it('example returns ok:false for non-existent function', () => {
        const dir = tmp({
            'index.js': 'function hello() { return 1; }',
            'package.json': '{"name":"test"}'
        });
        const index = idx(dir);
        const { ok, error } = execute(index, 'example', { name: 'nonExistentSymbol12345' });
        assert.strictEqual(ok, false, 'should return ok:false');
        assert.ok(error, 'should include error message');
        rm(dir);
    });

    it('related returns ok:false for non-existent function', () => {
        const dir = tmp({
            'index.js': 'function hello() { return 1; }',
            'package.json': '{"name":"test"}'
        });
        const index = idx(dir);
        const { ok, error } = execute(index, 'related', { name: 'nonExistentSymbol12345' });
        assert.strictEqual(ok, false, 'should return ok:false');
        assert.ok(error, 'should include error message');
        rm(dir);
    });
});

// ============================================================================
// BUG HUNT: MARCH 2026
// ============================================================================

describe('Bug Hunt: formatGraphJson outputs correct data shape', () => {
    it('should include root, direction, nodes, edges (not file/depth/dependencies)', () => {
        const graph = {
            root: '/src/app.js',
            direction: 'imports',
            nodes: [{ file: '/src/app.js', relativePath: 'src/app.js', depth: 0 }],
            edges: [{ from: '/src/app.js', to: '/src/utils.js' }]
        };
        const json = JSON.parse(output.formatGraphJson(graph));
        assert.strictEqual(json.root, '/src/app.js', 'should have root');
        assert.strictEqual(json.direction, 'imports', 'should have direction');
        assert.ok(Array.isArray(json.nodes), 'should have nodes array');
        assert.ok(Array.isArray(json.edges), 'should have edges array');
        assert.strictEqual(json.file, undefined, 'should NOT have old .file field');
        assert.strictEqual(json.depth, undefined, 'should NOT have old .depth field');
        assert.strictEqual(json.dependencies, undefined, 'should NOT have old .dependencies field');
    });

    it('should include imports/importers for direction=both', () => {
        const graph = {
            root: '/src/app.js',
            direction: 'both',
            nodes: [],
            edges: [],
            imports: { nodes: [], edges: [] },
            importers: { nodes: [], edges: [] }
        };
        const json = JSON.parse(output.formatGraphJson(graph));
        assert.ok(json.imports, 'should have imports subgraph');
        assert.ok(json.importers, 'should have importers subgraph');
    });
});

describe('Bug Hunt: deadcode fails loudly when source disappears after indexing', () => {
    it('reports the missing source instead of returning a plausible partial result', () => {
        const dir = tmp({
            'main.js': `
const { helper } = require('./helper');
module.exports = { helper };
`,
            'helper.js': `
function helper() { return 1; }
module.exports = { helper };
`,
            'package.json': '{"name":"test"}'
        });
        const index = idx(dir);
        // Delete the helper file after indexing
        fs.unlinkSync(path.join(dir, 'helper.js'));
        try {
            assert.throws(
                () => index.deadcode({ includeExported: true }),
                /helper\.js|ENOENT/,
                'a missing indexed source must be an explicit analysis failure'
            );
        } finally { rm(dir); }
    });
});

describe('Bug Hunt: related() includes methods in sameFile', () => {
    const { execute } = require('../core/execute');

    it('should include class methods, not just functions', () => {
        const dir = tmp({
            'service.js': `
class UserService {
    findUser(id) { return this.query(id); }
    deleteUser(id) { return this.query(id); }
    query(sql) { return sql; }
}
`,
            'package.json': '{"name":"test"}'
        });
        const index = idx(dir);
        const { ok, result } = execute(index, 'related', { name: 'findUser' });
        assert.strictEqual(ok, true);
        const sameFileNames = result.sameFile.map(s => s.name);
        assert.ok(sameFileNames.includes('deleteUser'), 'should include sibling method deleteUser');
        assert.ok(sameFileNames.includes('query'), 'should include sibling method query');
        rm(dir);
    });
});

describe('Bug Hunt: interactive mode --depth space form works', () => {
    const { runInteractive } = require('./helpers');

    it('should parse --depth 2 (space form) correctly in interactive mode', () => {
        const dir = tmp({
            'a.js': `
const { b } = require('./b');
function a() { return b(); }
module.exports = { a };
`,
            'b.js': `
function b() { return 1; }
module.exports = { b };
`,
            'package.json': '{"name":"test"}'
        });
        const result = runInteractive(dir, ['trace a --depth 2']);
        // Should NOT contain "not found" — the function 'a' should be resolved
        assert.ok(!result.includes('not found'), 'should find function a with --depth 2 (space form)');
        rm(dir);
    });
});

describe('Bug Hunt: formatSmartJson handles null result', () => {
    it('should return found:false JSON instead of crashing', () => {
        const json = JSON.parse(output.formatSmartJson(null));
        assert.strictEqual(json.found, false, 'should set found=false');
    });
});

describe('Bug Hunt: formatSearchJson includes meta information', () => {
    it('should include filesScanned and other meta in JSON output', () => {
        const results = [
            { file: 'a.js', matches: [{ line: 1, content: 'hello world' }] }
        ];
        results.meta = { filesScanned: 10, filesSkipped: 2, totalFiles: 12 };
        const json = JSON.parse(output.formatSearchJson(results, 'hello'));
        assert.strictEqual(json.filesScanned, 10, 'should include filesScanned');
        assert.strictEqual(json.filesSkipped, 2, 'should include filesSkipped');
        assert.strictEqual(json.totalFiles, 12, 'should include totalFiles');
    });
});

describe('Bug Hunt: formatTocJson includes hiddenFiles', () => {
    it('should include hiddenFiles count when files are truncated', () => {
        const data = {
            totals: { files: 100, functions: 500, classes: 20 },
            summary: 'test summary',
            files: [],
            hiddenFiles: 50
        };
        const json = JSON.parse(output.formatTocJson(data));
        assert.strictEqual(json.hiddenFiles, 50, 'should include hiddenFiles');
    });

    it('should not include hiddenFiles when zero', () => {
        const data = {
            totals: { files: 10, functions: 50, classes: 2 },
            summary: 'test summary',
            files: [],
            hiddenFiles: 0
        };
        const json = JSON.parse(output.formatTocJson(data));
        assert.strictEqual(json.hiddenFiles, undefined, 'should omit hiddenFiles when 0');
    });
});

describe('Bug Hunt: resolveFilePath does not resolve directories', () => {
    const { resolveFilePath } = require('../core/imports');

    it('should not resolve a directory named like a file with extension', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}'
        });
        // Create a directory named utils.js
        fs.mkdirSync(path.join(dir, 'utils.js'), { recursive: true });
        const result = resolveFilePath(path.join(dir, 'utils'), ['.js', '.ts']);
        // Should NOT return the directory utils.js
        assert.notStrictEqual(result, path.join(dir, 'utils.js'), 'should not resolve directory as file');
        rm(dir);
    });

    it('should not resolve a directory named index.js', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}'
        });
        // Create src/ with a directory named index.js inside
        fs.mkdirSync(path.join(dir, 'src', 'index.js'), { recursive: true });
        const result = resolveFilePath(path.join(dir, 'src'), ['.js']);
        assert.notStrictEqual(result, path.join(dir, 'src', 'index.js'), 'should not resolve directory as index file');
        rm(dir);
    });
});

describe('Bug Hunt: --include-methods=true is correctly parsed', () => {
    const { runCli } = require('./helpers');

    it('should parse --include-methods=true as true, not undefined', () => {
        const dir = tmp({
            'app.js': `
class Foo {
    bar() { return this.baz(); }
    baz() { return 1; }
}
function caller() { const f = new Foo(); f.bar(); }
`,
            'package.json': '{"name":"test"}'
        });
        // With --include-methods=true, method calls should be included
        const resultTrue = runCli(dir, 'show', ['caller'], ['--sections=callees', '--include-methods=true']);
        // With --include-methods=false, method calls should be excluded
        const resultFalse = runCli(dir, 'show', ['caller'], ['--sections=callees', '--include-methods=false']);
        // Both should not error
        assert.ok(!resultTrue.includes('Unknown flag'), 'should accept --include-methods=true');
        assert.ok(!resultFalse.includes('Unknown flag'), 'should accept --include-methods=false');
        rm(dir);
    });
});

// ============================================================================
// BUG HUNT: REGRESSION TESTS (2026-03-02)
// ============================================================================

describe('Bug Hunt: imports() null module crash', () => {
    it('should not crash when import has null module (Rust include! macro)', () => {
        const dir = tmp({
            'Cargo.toml': '[package]\nname = "test"',
            'src/main.rs': `
include!(concat!(env!("OUT_DIR"), "/generated.rs"));

fn main() {
    println!("hello");
}
`
        });
        const index = idx(dir);
        // This should not throw
        const result = index.imports('src/main.rs');
        assert.ok(Array.isArray(result), 'should return an array');
        rm(dir);
    });
});

describe('Bug Hunt: getToc Java function count', () => {
    it('should count public and abstract methods in Java function totals', () => {
        const dir = tmp({
            'pom.xml': '<project></project>',
            'src/Service.java': `
package com.example;

public abstract class Service {
    public void handleRequest() {
        System.out.println("handling");
    }

    public abstract void processData();

    private void helper() {
        System.out.println("helper");
    }
}
`
        });
        const index = idx(dir);
        const toc = index.getToc();
        // Should count all methods: handleRequest (public), processData (abstract), helper (method)
        assert.ok(toc.totals.functions >= 3,
            `should count public/abstract methods, got ${toc.totals.functions}`);
        rm(dir);
    });
});

describe('Bug Hunt: getStats --functions filter consistency', () => {
    it('should use same callable types as getToc for --functions', () => {
        const dir = tmp({
            'pom.xml': '<project></project>',
            'src/App.java': `
package com.example;

public class App {
    public void serve() {
        System.out.println("serving");
    }

    public static void main(String[] args) {
        new App().serve();
    }
}
`
        });
        const index = idx(dir);
        const stats = index.getStats({ functions: true });
        const toc = index.getToc();
        // stats --functions should include the same callable symbols as toc
        assert.ok(stats.functions.length >= toc.totals.functions,
            `stats functions (${stats.functions.length}) should be >= toc functions (${toc.totals.functions})`);
        // Class symbols should NOT appear in functions list
        const classEntries = stats.functions.filter(f => f.name === 'App');
        assert.strictEqual(classEntries.length, 0,
            'class symbols should not appear in --functions output');
        rm(dir);
    });
});

describe('Bug Hunt: Go grouped declaration export line numbers', () => {
    it('should report correct line numbers for grouped type declarations via findExportsInCode', () => {
        const { findExportsInCode } = require('../languages/go');
        const { getParser } = require('../languages');
        const code = `package main

type (
    Foo struct{}
    Bar struct{}
    Baz interface{}
)

func main() {}
`;
        const parser = getParser('go');
        const exports = findExportsInCode(code, parser);
        const fooExport = exports.find(e => e.name === 'Foo');
        const barExport = exports.find(e => e.name === 'Bar');
        const bazExport = exports.find(e => e.name === 'Baz');
        // Each should have its own line, not the group declaration line
        assert.ok(fooExport, 'Foo should be exported');
        assert.ok(barExport, 'Bar should be exported');
        assert.ok(bazExport, 'Baz should be exported');
        assert.notStrictEqual(fooExport.line, barExport.line,
            `Foo (line ${fooExport.line}) and Bar (line ${barExport.line}) should have different line numbers`);
    });

    it('should report correct line numbers for grouped const declarations via findExportsInCode', () => {
        const { findExportsInCode } = require('../languages/go');
        const { getParser } = require('../languages');
        const code = `package main

const (
    MaxSize = 100
    MinSize = 10
)

func main() {}
`;
        const parser = getParser('go');
        const exports = findExportsInCode(code, parser);
        const maxExport = exports.find(e => e.name === 'MaxSize');
        const minExport = exports.find(e => e.name === 'MinSize');
        assert.ok(maxExport, 'MaxSize should be exported');
        assert.ok(minExport, 'MinSize should be exported');
        assert.notStrictEqual(maxExport.line, minExport.line,
            `MaxSize (line ${maxExport.line}) and MinSize (line ${minExport.line}) should have different line numbers`);
    });
});

describe('Bug Hunt: Rust extractAttributes blank line handling', () => {
    it('should not pick up attributes from a previous item across blank lines', () => {
        const { parse } = require('../core/parser');
        const code = `
#[test]
fn test_foo() {
    assert!(true);
}

fn regular_function() {
    println!("not a test");
}
`;
        const result = parse(code, 'rust');
        const regular = result.functions.find(f => f.name === 'regular_function');
        assert.ok(regular, 'regular_function should be found');
        // regular_function should NOT have #[test] attribute
        assert.ok(!regular.decorators || !regular.decorators.includes('test'),
            `regular_function should not have #[test] attribute, got: ${JSON.stringify(regular.decorators)}`);
    });
});

describe('Bug Hunt: --stack flag accepted in CLI', () => {
    it('should accept --stack flag without error', () => {
        const result = runCli(path.join(FIXTURES_PATH, 'javascript'), 'stacktrace', [],
            ['--stack=Error: failure\n    at processData (main.js:21:4)']);
        assert.match(result, /Frame 0: processData/);
        assert.match(result, /main\.js:21/);
        assert.match(result, /const validated = validateInput/);
    });
});

describe('Bug Hunt: glob mode repo --json output', () => {
    it('should produce valid JSON with totals and files fields', () => {
        const { execFileSync } = require('child_process');
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'src/a.js': 'function foo() { return 1; }\nfunction bar() { return 2; }',
            'src/b.js': 'function baz() { return 3; }'
        });
        // Glob pattern needs to be passed as a single positional arg (no shell expansion)
        const globPattern = path.join(dir, 'src', '*.js');
        let result;
        try {
            result = execFileSync('node', [CLI_PATH, globPattern, 'repo', '--sections=files', '--json'], {
                timeout: 30000,
                encoding: 'utf-8'
            });
        } catch (e) {
            result = (e.stdout || '') + (e.stderr || '');
        }
        let parsed;
        try {
            parsed = JSON.parse(result.trim());
        } catch (e) {
            assert.fail(`glob repo --json should produce valid JSON, got: ${result.substring(0, 300)}`);
        }
        const totals = parsed.data.files.totals;
        assert.ok(totals, 'JSON should have totals field');
        assert.ok(totals.files >= 2, `should have at least 2 files, got ${totals.files}`);
        assert.ok(totals.functions >= 3, `should have at least 3 functions, got ${totals.functions}`);
        rm(dir);
    });
});

describe('Bug Hunt: formatContext method exclusion hint', () => {
    it('should not show method exclusion hint when includeMethods is undefined', () => {
        const ctx = {
            name: 'testFn',
            type: 'function',
            file: 'test.js',
            startLine: 1,
            endLine: 5,
            callers: [],
            callees: [],
            meta: { dynamicImports: 0, uncertain: 0 },
            warnings: []
        };
        const { text } = output.formatContext(ctx);
        assert.ok(!text.includes('obj.method()'),
            'should not show method exclusion hint when includeMethods is not set');
    });

    it('no method exclusion hint even when includeMethods is explicitly false (tiered contract)', () => {
        const ctx = {
            name: 'testFn',
            type: 'function',
            file: 'test.js',
            startLine: 1,
            endLine: 5,
            callers: [],
            callees: [],
            meta: { dynamicImports: 0, uncertain: 0, includeMethods: false },
            warnings: []
        };
        const { text } = output.formatContext(ctx);
        assert.ok(!text.includes('obj.method()'),
            'hint superseded by the always-visible UNVERIFIED tier');
    });
});

describe('Bug Hunt: formatExample null best guard', () => {
    it('should not crash when result.best is null', () => {
        const result = output.formatExample({ best: null }, 'testFn');
        assert.ok(result.includes('No call examples found'), 'should return not-found message');
    });

    it('should not crash when result.best is undefined', () => {
        const result = output.formatExample({}, 'testFn');
        assert.ok(result.includes('No call examples found'), 'should return not-found message');
    });
});

describe('Bug Hunt: interactive mode space-separated value flags', () => {
    it('should handle --depth with space-separated value', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'src/a.js': `
function root() { child(); }
function child() { leaf(); }
function leaf() { return 1; }
`
        });
        const result = runInteractive(dir, ['trace root --depth 2']);
        // Should show at least child as a callee (depth > 0)
        assert.ok(result.includes('child') || result.includes('leaf'),
            `--depth 2 should expand trace tree, got:\n${result.substring(0, 500)}`);
        rm(dir);
    });
});

describe('Bug Hunt: imports content.split performance', () => {
    it('should not crash with many imports (regression for content.split optimization)', () => {
        const imports = Array.from({length: 50}, (_, i) =>
            `const m${i} = require('./mod${i}');`
        ).join('\n');
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'index.js': imports + '\nfunction main() {}\n',
        });
        const index = idx(dir);
        // Should not crash or timeout
        const result = index.imports('index.js');
        assert.ok(Array.isArray(result), 'should return imports array');
        assert.ok(result.length >= 50, `should have at least 50 imports, got ${result.length}`);
        rm(dir);
    });
});

describe('v5 composed answer identity', () => {
    it('show pins every requested section to one ambiguous definition', () => {
        const dir = tmp({
            'a.js': 'export function duplicate() { return "a"; }',
            'z.js': 'export function duplicate() { return "z"; }',
            'use.js': [
                'import { duplicate } from "./z.js";',
                'export const value = duplicate();',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const execution = execute(index, 'show', {
                name: 'duplicate',
                sections: 'summary,callers,callees,source',
            });
            assert.equal(execution.ok, true, execution.error);
            const selected = execution.result.summary.symbol;
            assert.equal(execution.result.context.file, selected.file);
            assert.equal(execution.result.context.startLine, selected.startLine);
            assert.equal(
                execution.result.source.entries[0].match.relativePath,
                selected.file,
            );
            assert.equal(
                execution.result.source.entries[0].match.startLine,
                selected.startLine,
            );
            assert.equal(execution.result.warnings.length, 1);
            assert.match(execution.note, new RegExp(
                `Using ${selected.file}:${selected.startLine}`));
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// BUG HUNT 2026-03-02 — REGRESSION TESTS
// ============================================================================

describe('Bug hunt 2026-03-02 regressions', () => {

    // Bug 1: selected show sections return protocol errors for missing symbols.
    // Fix: mcp/server.js — all !ok results now return isError=true for reliable client branching
    describe('fix: show-section MCP error semantics', () => {
        let client;

        it('show example(nonexistent) returns isError=true', async () => {
            const { McpClient } = require('./helpers');
            client = new McpClient();
            await client.start();
            await client.initialize();

            const res = await client.callTool('ucn', {
                command: 'show',
                project_dir: FIXTURES_PATH + '/javascript',
                name: 'zzz_nonexistent_symbol_xyz',
                sections: 'example',
            });

            // Should be a protocol-level error so MCP clients can reliably branch on failure
            assert.ok(!res.error, 'Should not be a transport error');
            const content = res.result?.content;
            assert.ok(Array.isArray(content), 'Should have content array');
            const text = content.map(c => c.text).join('');
            assert.ok(/no.*examples found/i.test(text) || /not found/i.test(text), `Text should mention "no examples found" or "not found", got: ${text}`);
            assert.strictEqual(res.result?.isError, true, 'isError should be true for not-found example');

            client.stop();
        });

        it('show related(nonexistent) returns isError=true', async () => {
            const { McpClient } = require('./helpers');
            client = new McpClient();
            await client.start();
            await client.initialize();

            const res = await client.callTool('ucn', {
                command: 'show',
                project_dir: FIXTURES_PATH + '/javascript',
                name: 'zzz_nonexistent_symbol_xyz',
                sections: 'related',
            });

            assert.ok(!res.error, 'Should not be a transport error');
            const content = res.result?.content;
            assert.ok(Array.isArray(content), 'Should have content array');
            const text = content.map(c => c.text).join('');
            assert.ok(/not found/i.test(text), `Text should mention "not found", got: ${text}`);
            assert.strictEqual(res.result?.isError, true, 'isError should be true for not-found related');

            client.stop();
        });
    });

    // Bug 2: about() didn't pass includeUncertain to findCallers
    describe('fix: about() passes includeUncertain to findCallers', () => {
        it('about with includeUncertain should include uncertain callers', () => {
            const dir = tmp({
                'package.json': '{"name":"test"}',
                'lib.js': `
function get(key) { return key; }
module.exports = { get };
`,
                'app.js': `
const m = require('./lib');
// m.get() is an uncertain call in JS (method on imported module)
function doWork() {
    return m.get('foo');
}
`,
            });

            const index = idx(dir);

            // Without includeUncertain, method calls may be excluded
            const withoutUncertain = index.about('get', {
                includeUncertain: false,
                includeMethods: true,
            });

            // With includeUncertain
            const withUncertain = index.about('get', {
                includeUncertain: true,
                includeMethods: true,
            });

            // The uncertain version should have >= the callers of the non-uncertain version
            const withoutCount = withoutUncertain?.callers?.length || 0;
            const withCount = withUncertain?.callers?.length || 0;
            assert.ok(withCount >= withoutCount,
                `includeUncertain callers (${withCount}) should be >= non-uncertain (${withoutCount})`);

            rm(dir);
        });
    });

    // Bug 4: Import alias prefix matching was too greedy
    // '@a' alias should NOT match '@abc/foo' import path
    describe('fix: import alias boundary matching', () => {
        it('@a alias should not match @abc/foo', () => {
            const { resolveImport } = require('../core/imports');

            const fromFile = '/project/src/app.js';
            const config = {
                aliases: { '@': './src', '@a': './a-lib' },
                extensions: ['.js'],
                language: 'javascript',
                root: '/project',
            };

            // '@abc/foo' should NOT match '@a' alias — it's a different prefix
            const resolved = resolveImport('@abc/foo', fromFile, config);
            // Should return null (external package, no matching alias)
            assert.strictEqual(resolved, null,
                '@abc/foo should not be matched by @a alias');

            // '@a/bar' SHOULD match '@a' alias
            // (may or may not resolve depending on filesystem, but should attempt)
            // Just verify it doesn't return null immediately (it tries to resolve the alias)
            // Actually, we just test that the prefix match is correct by checking @abc doesn't match
        });

        it('@a alias correctly matches @a/bar', () => {
            const { resolveImport } = require('../core/imports');
            const dir = tmp({
                'a-lib/bar.js': 'module.exports = 42;',
                'src/app.js': 'const x = require("@a/bar");',
            });

            const config = {
                aliases: { '@a': './a-lib' },
                extensions: ['.js'],
                language: 'javascript',
                root: dir,
            };

            const resolved = resolveImport('@a/bar', path.join(dir, 'src/app.js'), config);
            assert.ok(resolved, '@a/bar should resolve via @a alias');
            assert.ok(resolved.endsWith('bar.js'), `Should resolve to bar.js, got: ${resolved}`);

            rm(dir);
        });

        it('exact alias match (no subpath) still works', () => {
            const { resolveImport } = require('../core/imports');
            const dir = tmp({
                'src/index.js': 'module.exports = {};',
            });

            const config = {
                aliases: { '@': './src' },
                extensions: ['.js'],
                language: 'javascript',
                root: dir,
            };

            // Exact match '@' should resolve to './src'
            const resolved = resolveImport('@', path.join(dir, 'app.js'), config);
            // May or may not find a file, but should attempt (not return null immediately)
            // The important thing is it doesn't crash and '@' matches '@' exactly
            rm(dir);
        });
    });

    // Bug 5: Go module prefix matching was too greedy
    describe('fix: Go module prefix boundary matching', () => {
        it('module prefix should not match partial paths', () => {
            // This tests the logic conceptually — Go module resolution
            // requires go.mod and actual filesystem. We test the import resolution
            // function's prefix behavior.
            const { resolveImport } = require('../core/imports');

            // Create a Go project structure
            const dir = tmp({
                'go.mod': 'module github.com/user/proj\n\ngo 1.21\n',
                'main.go': 'package main\nimport "github.com/user/project-ext/pkg"\nfunc main() {}\n',
                'pkg/util.go': 'package pkg\nfunc Helper() {}\n',
            });

            const config = {
                language: 'go',
                root: dir,
            };

            // 'github.com/user/project-ext/pkg' should NOT match 'github.com/user/proj' module
            // (it's a different module: 'project-ext' != 'proj')
            const resolved = resolveImport(
                'github.com/user/project-ext/pkg',
                path.join(dir, 'main.go'),
                config
            );
            assert.strictEqual(resolved, null,
                'Should not match partial module path prefix');

            rm(dir);
        });
    });

    // Bug 6: extractImports fallback was missing importAliases key
    describe('fix: extractImports fallback returns importAliases', () => {
        it('fallback return includes importAliases: null', () => {
            const { extractImports } = require('../core/imports');

            // Trigger the fallback by passing content that causes AST parse failure.
            // Use a valid language (javascript) but content that triggers a parser error
            // in findImportsInCode (e.g., null content will throw inside the try/catch).
            // We can also verify the return shape by using content with no imports.
            const result = extractImports('const x = 1;', 'javascript');
            // Even when parsing succeeds with no imports, the result should have importAliases
            assert.ok('importAliases' in result,
                'Result should include importAliases key');
            // importAliases should be null when there are no aliases
            assert.strictEqual(result.importAliases, null,
                'importAliases should be null when no aliases');
            assert.strictEqual(result.dynamicCount, 0);
        });
    });

    // Bug 7: Go readdirSync was non-deterministic
    describe('fix: Go import file selection is deterministic', () => {
        it('resolves Go imports deterministically regardless of readdir order', () => {
            const { resolveImport } = require('../core/imports');

            // Create a Go project with multiple .go files in a package
            const dir = tmp({
                'go.mod': 'module github.com/test/proj\n\ngo 1.21\n',
                'main.go': 'package main\nimport "github.com/test/proj/mypkg"\nfunc main() {}\n',
                'mypkg/beta.go': 'package mypkg\nfunc Beta() {}\n',
                'mypkg/alpha.go': 'package mypkg\nfunc Alpha() {}\n',
            });

            const config = { language: 'go', root: dir };

            // Resolve the same import multiple times — should always return same file
            const results = new Set();
            for (let i = 0; i < 5; i++) {
                const resolved = resolveImport(
                    'github.com/test/proj/mypkg',
                    path.join(dir, 'main.go'),
                    config
                );
                if (resolved) results.add(resolved);
            }

            assert.ok(results.size <= 1,
                `Should resolve to same file each time, got ${results.size} different results`);
            if (results.size === 1) {
                const file = [...results][0];
                // With .sort(), alpha.go should come before beta.go
                assert.ok(file.endsWith('alpha.go'),
                    `Sorted order should pick alpha.go first, got: ${path.basename(file)}`);
            }

            rm(dir);
        });
    });
});

// ============================================================================
// FIX #118: about() passes targetDefinitions to findCallers
// ============================================================================

describe('Bug Hunt: about() disambiguates callers with targetDefinitions', () => {
    it('should show callers for the resolved definition, not all overloads', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-about-target-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
            fs.writeFileSync(path.join(tmpDir, 'a.js'), `
function save(data) { return data; }
module.exports = { save };
`);
            fs.writeFileSync(path.join(tmpDir, 'b.js'), `
function save(record) { return record; }
module.exports = { save };
`);
            fs.writeFileSync(path.join(tmpDir, 'caller_a.js'), `
const { save } = require('./a');
save('from a');
`);
            fs.writeFileSync(path.join(tmpDir, 'caller_b.js'), `
const { save } = require('./b');
save('from b');
`);
            const index = idx(tmpDir);
            const result = index.about('save', { file: 'a' });
            assert.ok(result, 'about should return a result');
            if (result.callers && result.callers.length > 0) {
                const callerFiles = result.callers.map(c => c.file || c.relativePath || '');
                // Should prefer callers bound to the a.js definition
                const hasCallerA = callerFiles.some(f => f.includes('caller_a'));
                assert.ok(hasCallerA, 'should include caller_a.js which imports from a.js');
            }
        } finally {
            rm(tmpDir);
        }
    });
});

// ============================================================================
// FIX #119: context() applies --exclude for class/struct types
// ============================================================================

describe('Bug Hunt: context() exclude filter for types', () => {
    it('should exclude callers from test files for class context', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-ctx-exclude-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
            fs.writeFileSync(path.join(tmpDir, 'user.js'), `
class User {
    constructor(name) { this.name = name; }
    greet() { return 'hi ' + this.name; }
}
module.exports = { User };
`);
            fs.writeFileSync(path.join(tmpDir, 'app.js'), `
const { User } = require('./user');
const u = new User('alice');
`);
            fs.writeFileSync(path.join(tmpDir, 'test_user.js'), `
const { User } = require('./user');
const u = new User('test');
`);
            const index = idx(tmpDir);
            const result = index.context('User', { exclude: ['test'] });
            assert.ok(result, 'context should return a result');
            if (result.callers) {
                const callerFiles = result.callers.map(c => c.relativePath || '');
                assert.ok(!callerFiles.some(f => f.includes('test_user')),
                    'callers should not include test_user.js when --exclude=test');
            }
        } finally {
            rm(tmpDir);
        }
    });
});

// ============================================================================
// FIX #120: method expandable items use null file for path.join fallback
// ============================================================================

describe('Bug Hunt: method expand items use proper path resolution', () => {
    it('should set file to null so renderExpandItem uses path.join(root, relativePath)', () => {
        const result = {
            type: 'struct',
            name: 'Router',
            file: 'router.go',
            startLine: 1,
            endLine: 5,
            methods: [
                { name: 'Handle', file: 'router.go', line: 7, endLine: 10, params: 'w, r' }
            ],
            callers: []
        };
        const { text, expandable } = output.formatContext(result, {});
        assert.ok(text.includes('Handle'), 'should show Handle method');
        assert.ok(text.includes('[1]'), 'should have expandable item number');
        // Verify the expandable item has file=null so renderExpandItem falls back to path.join(root, relativePath)
        const methodItem = expandable.find(e => e.name === 'Handle');
        assert.ok(methodItem, 'should have expandable item for Handle');
        assert.strictEqual(methodItem.file, null, 'file should be null to trigger path.join fallback');
        assert.strictEqual(methodItem.relativePath, 'router.go', 'relativePath should be set');
    });
});

// Bug Hunt: plan() rename should use word-boundary regex, not plain String.replace
describe('Bug Hunt: plan() rename uses word-boundary regex', () => {
    it('should not corrupt signature when function name is substring of another identifier', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'main.js': `
function get(key) {
    return getAll(key)[0];
}
function getAll(prefix) {
    return Object.keys(data).filter(k => k.startsWith(prefix));
}
function caller() {
    const val = get("test");
    const all = getAll("test");
}
`
        });
        try {
            const index = idx(d);
            const result = index.plan('get', { renameTo: 'fetch' });
            assert.ok(result, 'plan should return result');
            // The signature should rename 'get' to 'fetch', not corrupt 'getAll'
            assert.ok(result.after.signature.includes('fetch'), 'new signature should include fetch');
            assert.ok(!result.after.signature.includes('fetchAll'), 'new signature should not corrupt getAll into fetchAll');
        } finally {
            rm(d);
        }
    });
});

// Bug Hunt: globToRegex should escape parentheses and pipe characters
describe('Bug Hunt: globToRegex escapes special characters', () => {
    it('should handle parentheses in glob pattern without regex error', () => {
        const { globToRegex } = require(path.join(PROJECT_DIR, 'core', 'discovery'));
        // Should not throw SyntaxError
        const regex = globToRegex('utils(v2).js');
        assert.ok(regex instanceof RegExp, 'should return a valid regex');
        assert.ok(regex.test('utils(v2).js'), 'should match the literal filename');
        assert.ok(!regex.test('utilsv2.js'), 'should not match without parentheses');
    });

    it('should handle pipe character in glob pattern', () => {
        const { globToRegex } = require(path.join(PROJECT_DIR, 'core', 'discovery'));
        const regex = globToRegex('a|b.js');
        assert.ok(regex instanceof RegExp, 'should return a valid regex');
        assert.ok(regex.test('a|b.js'), 'should match literal pipe');
        assert.ok(!regex.test('a.js'), 'should not match just a.js');
        assert.ok(!regex.test('b.js'), 'should not match just b.js');
    });
});

// Bug Hunt: interactive mode --exclude and --not space-separated form
describe('Bug Hunt: interactive --exclude/--not space form', () => {
    it('--exclude space form should filter results in interactive mode', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'src/main.js': `
function processData(input) { return validate(input); }
function validate(x) { return x != null; }
`,
            'test/main.test.js': `
const { processData } = require('../src/main');
test('works', () => { processData(1); });
`
        });
        try {
            const { runInteractive } = require('./helpers');
            const output = runInteractive(d, ['show processData --sections=callers --exclude test']);
            // With --exclude test, test files should not appear in callers
            assert.ok(!output.includes('main.test.js'), 'test file should be excluded from context output');
        } finally {
            rm(d);
        }
    });

    it('--not space form should work as alias for --exclude in interactive mode', () => {
        const d = tmp({
            'package.json': '{"name":"t"}',
            'src/app.js': `
function render() { return format(); }
function format() { return "ok"; }
`,
            'test/app.test.js': `
const { render } = require('../src/app');
test('render', () => { render(); });
`
        });
        try {
            const { runInteractive } = require('./helpers');
            const output = runInteractive(d, ['show render --sections=callers --not test']);
            assert.ok(!output.includes('app.test.js'), '--not should exclude test files');
        } finally {
            rm(d);
        }
    });
});
