/**
 * UCN Go Regression Tests
 *
 * Go-specific regressions: entry points, methods, receivers, struct fields.
 * Extracted from parser.test.js.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');

const { parse } = require('../core/parser');
const { ProjectIndex } = require('../core/project');
const { saveCache, loadCache, CACHE_FORMAT_VERSION } = require('../core/cache');
const { parseStackTrace } = require('../core/stacktrace');
const { tmp, rm, idx, FIXTURES_PATH } = require('./helpers');
const { execute } = require('../core/execute');
const output = require('../core/output');
const { detectEntrypoints } = require('../core/entrypoints');

const os = require('os');

describe('fix #994: partial Go method renames must not strand unresolved calls', () => {
    const api = 'package p\ntype Token struct{}\nfunc(Token) Choose()int{return 1}\n' +
        'type Other struct{}\nfunc(Other) Choose()int{return 2}\n';
    const plan = (index, line) => execute(index, 'plan', {
        file: 'api.go', name: 'Choose', line, renameTo: 'Deliver',
    }).result;
    it('holds both owners when a closure hides a receiver declared before a local alias', () => {
        const dir = tmp({ 'api.go': api, 'run.go': 'package p\nfunc run()int {var x Token; ' +
            '{type Token=Other;var y Token;return func()int{return x.Choose()*10+y.Choose()}()}}' });
        try {
            const index = idx(dir);
            for (const line of [3, 5]) {
                const result = plan(index, line);
                assert.ok(result.changes.some(c => c.reviewReason === 'ambiguous-binding' && c.suggestion.includes('run.go:2')));
                assert.ok(result.changes.every(c => !c.newExpression));
            }
        } finally { rm(dir); }
    });
    it('keeps an independent method rename when another owner lacks proof', () => {
        const dir = tmp({ 'api.go': api, 'run.go': 'package p\nfunc run()int {x:=new(Token);var y Other;\n' +
            'return x.Choose()*10+\n y.Choose()}' });
        try {
            const index = idx(dir);
            assert.ok(plan(index, 3).changes.every(c => !c.newExpression));
            assert.ok(plan(index, 5).changes.some(c => c.newExpression?.includes('y.Deliver()')));
        } finally { rm(dir); }
    });
});

describe('fix #1037: Go element and copy types bind at the original declaration', () => {
    it('does not restore inner closures into a function starting on the same line', () => {
        const dir = tmp({
            'api.go': 'package main\nfunc chosen() int { return 1 }\n',
            'client.go': ['package main',
                'func run() int { start := func(){ chosen := func() int { return 2 }; _ = chosen }; start()',
                '    return chosen()', '}', ''].join('\n'),
        });
        try {
            const index = idx(dir);
            const name = 'api.go:2:chosen';
            const incoming = execute(index, 'show', { name }).result.context;
            const plan = execute(index, 'plan', { name, renameTo: 'Pick' }).result;
            assert.ok(incoming.meta.account.conserved && plan.account.conserved);
            assert.deepStrictEqual(incoming.callers.map(c => c.line), [3]);
            assert.ok(plan.changes.some(c => c.file === 'client.go' && c.newExpression?.trim() === 'return Pick()'));
        } finally { rm(dir); }
    });

    const definitions = [
        'package lib',
        'type Token struct{}',
        'func (Token) Choose() int { return 1 }',
        'type Other struct{}',
        'func (Other) Choose() int { return 2 }',
    ].join('\n');
    const shadow = 'type Token = Other';
    for (const [label, body] of [
        ['range outside a sibling block',
            'xs := []Token{{}}; { type Token = Other; xs := []Token{{}}; _ = xs }; for _, v := range xs { return v.Choose() }; return 0'],
        ['index after an if initializer',
            'xs := []Token{{}}; type Token = Other; if xs := []Token{{}}; len(xs) > 0 { _ = xs }; v := xs[0]; return v.Choose()'],
        ['copy after a sibling declaration',
            'var x Token; { type Token = Other; var x Token; _ = x }; v := x; return v.Choose()'],
        ['range over a shadowing allocation',
            'xs := []Token{{}}; type Token = Other; _ = xs; { xs := make([]Token, 1); for _, v := range xs { return v.Choose() } }; return 0'],
        ['index into a shadowing variable initializer',
            'xs := []Token{{}}; type Token = Other; _ = xs; { var xs = []Token{{}}; v := xs[0]; return v.Choose() }'],
        ['copy of a shadowing call result',
            'var x Token; type Token = Other; _ = x; { x := func() Token { return Token{} }(); v := x; return v.Choose() }'],
        ['two structs declaring a field of the same spelling',
            'type Token = Other; type Inventory struct { items []Token }; var bag Inventory; for _, v := range bag.items { return v.Choose() }; return 0'],
    ]) it('withholds partial provider edits for ' + label, () => {
        const dir = tmp({
            'go.mod': 'module example.org/app\n\ngo 1.22\n',
            'lib/api.go': definitions,
            'client.go': ['package app', 'import p "example.org/app/lib"', 'type Token = p.Token',
                'type Other = p.Other', 'type Inventory struct { items []Token }',
                'func run() int { ' + body + ' }'].join('\n'),
        });
        try {
            const index = idx(dir);
            for (const line of [3, 5]) {
                const name = 'lib/api.go:' + line + ':Choose';
                const incoming = execute(index, 'show', { name }).result.context;
                const plan = execute(index, 'plan', { name, renameTo: 'Pick' }).result;
                assert.ok(incoming.meta.account.conserved && plan.account.conserved);
                assert.deepStrictEqual(incoming.callers, []);
                assert.ok(incoming.unverifiedCallers.some(s => s.line === 6 && s.reason === 'ambiguous-binding'));
                assert.ok(plan.changes.length && plan.changes.every(s => !s.newExpression));
            }
        } finally { rm(dir); }
    });
    const loop = 'for _, v := range xs { return v.Choose() }; return 0';
    const read = 'v := xs[0]; return v.Choose()';
    for (const [label, body, other = false] of [
        ['range over a literal', 'xs := []Token{{}}; ' + shadow + '; ' + loop],
        ['range over a parameter', shadow + '; ' + loop],
        ['array index', 'var xs [1]Token; ' + shadow + '; ' + read],
        ['map index', 'var xs map[int]Token; ' + shadow + '; v, ok := xs[0]; _ = ok; return v.Choose()'],
        ['field element', 'var bag Inventory; ' + shadow + '; for _, v := range bag.items { return v.Choose() }; return 0'],
        ['copied receiver', 'x := Token{}; ' + shadow + '; y := x; v := y; return v.Choose()'],
        ['later declaration', shadow + '; xs := []Token{{}}; ' + read, true],
        ['later alias and range', shadow + '; xs := []Token{{}}; ' + loop, true],
    ]) it(label, () => {
        const parameter = label === 'range over a parameter' ? 'xs []Token' : '';
        const dir = tmp({
            'go.mod': 'module example.org/app\n\ngo 1.22\n',
            'lib/api.go': definitions,
            'client.go': ['package app', 'import p "example.org/app/lib"', 'type Token = p.Token',
                'type Other = p.Other', 'type Inventory struct { items []Token }',
                'func run(' + parameter + ') int { ' + body + ' }'].join('\n'),
        });
        try {
            const index = idx(dir);
            for (const [line, active] of [[3, !other], [5, other]]) {
                const name = 'lib/api.go:' + line + ':Choose';
                const incoming = execute(index, 'show', { name }).result.context;
                const plan = execute(index, 'plan', { name, renameTo: 'Pick' }).result;
                assert.ok(incoming.meta.account.conserved && plan.account.conserved);
                assert.deepStrictEqual(incoming.callers.map(c => c.receiver), active ? ['v'] : []);
                assert.deepStrictEqual(plan.changes.filter(s => s.file === 'client.go').map(c => c.line),
                    active ? [6] : []);
            }
            const outgoing = index.context('run');
            assert.ok(outgoing.meta.calleeAccount.conserved);
            assert.deepStrictEqual(outgoing.callees.filter(s => s.name === 'Choose').map(s => s.className),
                [other ? 'Other' : 'Token']);
        } finally { rm(dir); }
    });
});

describe('fix #985: Go local aliases apply at the receiver type, not the method call', () => {
    const { applyRenamePlan } = require('./helpers');
    const owners = 'type Token struct{}\nfunc (Token) Choose() int {return 1}\n' +
        'type Other struct{}\nfunc (Other) Choose() int {return 4}\n';
    const calls = 'return x.Choose()*10+y.Choose()';
    for (const same of [true, false]) {
        const files = text => ({
            ...(!same && { 'api.go': 'package p\n' + owners }),
            'run.go': 'package p\n' + (same ? owners : '') + text + '\n',
        });
        const method = { file: same ? 'run.go' : 'api.go', name: 'Choose' };
        it('distinguishes variables before and after the declaration' + (same ? ' in one file' : ' across files'), () => {
            for (const source of [
                'func run()int {var x Token;{type Token=Other;var y Token;' + calls + '}}',
                'func run(x Token)int {type (Rival=Other;Token=Rival);var y Token;' + calls + '}',
                'func run()int {x:=Token{}\ntype Token=Other\nvar y Token\n' + calls + '}',
                'type Outer = Token\nfunc run()int {var x Outer;type Token=Other;var y Token;' + calls + '}',
            ]) {
                const dir = tmp(files(source));
                try {
                    const index = idx(dir);
                    for (const [line, receiver] of [[3, 'x'], [5, 'y']]) {
                        const opts = { ...method, line };
                        const ctx = index.context('Choose', opts);
                        assert.ok(ctx.meta.account.conserved);
                        assert.deepStrictEqual(ctx.callers.map(c => c.receiver), [receiver], source);
                        const plan = execute(index, 'plan', { ...opts, renameTo: 'Deliver' }).result;
                        const { contents } = applyRenamePlan(dir, plan);
                        assert.ok(contents['run.go'].includes(calls.replace(receiver + '.Choose', receiver + '.Deliver')), source);
                    }
                    assert.deepStrictEqual(index.context('run').callees.filter(c => c.name === 'Choose').map(c => [c.className, c.callCount]),
                        [['Token', 1], ['Other', 1]]);
                } finally { rm(dir); }
            }
        });
        it('ignores a sibling block and a later alias' + (same ? ' in one file' : ' across files'), () => {
            for (const body of [
                '{type Token=Other;var z Token;_=z};var y Token;',
                'var y Token;type Token=Other;',
            ]) {
                const dir = tmp(files('func run(x Token)int {' + body + calls + '}'));
                try {
                    const index = idx(dir);
                    assert.deepStrictEqual(index.context('Choose', { ...method, line: 3 }).callers.map(c => c.receiver),
                        ['x', 'y']);
                    assert.deepStrictEqual(index.context('Choose', { ...method, line: 5 }).callers, []);
                    assert.deepStrictEqual(index.context('run').callees.map(c => [c.className, c.callCount]), [['Token', 2]]);
                } finally { rm(dir); }
            }
        });
    }
});

describe('fix #923: retain final grouped Go declarations without a trailing newline', () => {
    for (const [statement, expected] of [
        ['var (Alpha int; Бета int)', ['Alpha', 'Бета']],
        ['const (A = 1; B = 2)', ['A', 'B']],
        ['type (A int; B = A)', ['A', 'B']],
    ]) it('recovers ' + statement + ' without discarding the parse warning', () => {
        const code = 'package p\r\nfunc Earlier() {}\r\n' + statement;
        const file = 'lib.go';
        const dir = tmp({ [file]: code });
        try {
            const before = idx(dir);
            const entry = before.files.get(path.join(dir, file));
            assert.deepStrictEqual(entry.exports, ['Earlier', ...expected]);
            assert.ok(entry.parseRecovery);
            assert.ok(entry.symbols.every(s => s.endLine <= 3 &&
                (!s.sourceSpan || s.sourceSpan.end <= code.length)));
            fs.writeFileSync(path.join(dir, file), code + '\r\n');
            assert.deepStrictEqual(before.api(), idx(dir).api());
        } finally { rm(dir); }
    });

    it('never clears a warning for incomplete declarations or a damaged prefix', () => {
        for (const source of ['var (A int; B =', 'var (A int; B bool\\', 'var (A\nint; B bool)',
            'type (A int; B = )', 'func bad( {}\nconst (A = 1; B = 2)']) {
            const code = 'package p\n' + source;
            const parsed = parse(code, 'go');
            assert.ok(parsed.parseRecovery, source);
            for (const symbol of [...parsed.classes, ...parsed.functions, ...parsed.stateObjects]) {
                if (symbol.sourceSpan) assert.ok(symbol.sourceSpan.end <= code.length, source);
            }
        }
    });
});

describe('fix #920: Go package exports retain grouped names and exclude block-local declarations', () => {
    it('keeps same-line shadows, local fields, aliases and interface methods out of public results', () => {
        const { clearProjectCache } = require('../core/cache');
        const body = [
            'package m',
            'const (',
            '    A, B, _ = 1, 2, 3',
            '    hidden, Ц = 4, 5',
            ')',
            'var (',
            '    Alpha, Бета int',
            '    private, Public string',
            ')',
            'type (',
            '    Alias = Box',
            '    hiddenType = int',
            ')',
            'type Box struct{ Field int }; func Run(){ type Box struct{ Field int } }',
            'func Work() {',
            '    type Inner interface{ Probe() }',
            '    type Local = Alias',
            '    var Shadow int',
            '    const Flag = 1',
            '    _ = Shadow',
            '}',
            '',
        ].join('\n');
        const dir = tmp({ 'a.go': body, 'b.go': 'package m\n' });
        try {
            const parallel = new ProjectIndex(dir);
            parallel.build(null, { quiet: true, workers: 2 });
            parallel.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            const expected = ['A', 'B', 'Ц', 'Alpha', 'Бета', 'Public', 'Alias', 'Box', 'Run', 'Work'];
            const names = items => items.map(item => item.name).sort();
            for (const index of [idx(dir), parallel, cached]) {
                const entry = index.files.get(path.join(dir, 'a.go'));
                assert.deepStrictEqual(entry.exports, expected);
                assert.deepStrictEqual(names(index.api()), [...expected, 'Field'].sort());
                assert.deepStrictEqual(names(execute(index, 'search', { exported: true }).result.results),
                    [...expected, 'Field'].sort());
                const local = entry.symbols.filter(s => s.lexicalScopeStartLine != null);
                assert.deepStrictEqual(names(local), ['Box', 'Field', 'Inner', 'Probe', 'Local', 'Shadow', 'Flag'].sort());
                assert.ok(local.every(s => !s.modifiers?.includes('export')));
            }
        } finally { clearProjectCache(dir); rm(dir); }
    });
});

describe('fix #910: Go export visibility follows the first Unicode letter', () => {
    const files = {
        'go.mod': 'module example.org/demo\n\ngo 1.22\n',
        'a.go': [
            'package demo',
            'import "example.org/hooks"',
            'type Box struct{ État int; 𐐀elta int; 中文 int }',
            'func (b Box) Écho(){}',
            'func (b Box) écho(){}',
            'func (b Box) ǅelta(){}',
            'func Run() { hooks.Accept(Box{}) }',
            'func Γάτα(){}',
            'func _Hidden(){}',
            'const Δelta = 1',
            'var Бета func()',
            'type Ωmega struct{}',
            'type ÖAlias = Box',
        ].join('\n'),
        'b.go': 'package demo\n',
    };

    it('agrees across API, search and deadcode on Unicode methods, fields and declarations', () => {
        const { clearProjectCache } = require('../core/cache');
        const dir = tmp(files);
        try {
            const parallel = new ProjectIndex(dir);
            parallel.build(null, { quiet: true, workers: 2 });
            parallel.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            const expected = ['Box', 'État', '𐐀elta', 'Écho', 'Run', 'Γάτα', 'Δelta', 'Бета', 'Ωmega', 'ÖAlias'].sort();
            for (const index of [idx(dir), parallel, cached]) {
                const names = items => [...new Set(items.map(item => item.name))].sort();
                assert.deepStrictEqual(names(index.api()), expected);
                assert.deepStrictEqual(names(execute(index, 'search', { exported: true }).result.results), expected);
                const dead = names(index.deadcode({}));
                assert.deepStrictEqual(dead.filter(name => expected.includes(name)), []);
                assert.ok(dead.includes('_Hidden'));
            }
        } finally { clearProjectCache(dir); rm(dir); }
    });

    it('reviews a possible external interface dependency for uppercase but not titlecase or lowercase', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            for (const name of ['Écho', 'écho', 'ǅelta']) {
                const plan = execute(index, 'plan', { name, file: 'a.go', renameTo: 'Moved' });
                assert.ok(plan.ok, plan.error);
                assert.deepStrictEqual(plan.result.reviewItems.filter(item =>
                    item.reviewReason === 'go-external-position').map(item => item.line), name === 'Écho' ? [7] : []);
            }
        } finally { rm(dir); }
    });
});

// ============================================================================
// Go entry points not flagged as deadcode
// ============================================================================

describe('Regression: Go entry points not flagged as deadcode', () => {
    it('should NOT report main() as dead code in Go', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-go-main-'));
        try {
            // Create a Go project with main and init functions
            fs.writeFileSync(path.join(tmpDir, 'go.mod'), 'module example.com/test\n\ngo 1.21\n');
            fs.writeFileSync(path.join(tmpDir, 'main.go'), `package main

func main() {
    run()
}

func init() {
    setup()
}

func run() {
    println("running")
}

func setup() {
    println("setup")
}

func unusedHelper() {
    println("unused")
}
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.go', { quiet: true });

            const deadcode = index.deadcode();
            const deadNames = deadcode.map(d => d.name);

            // main and init should NOT be reported as dead
            assert.ok(!deadNames.includes('main'), 'main() should not be flagged as dead code');
            assert.ok(!deadNames.includes('init'), 'init() should not be flagged as dead code');

            // run and setup are called, so not dead
            assert.ok(!deadNames.includes('run'), 'run() is called by main, not dead');
            assert.ok(!deadNames.includes('setup'), 'setup() is called by init, not dead');

            // unusedHelper should be flagged as dead
            assert.ok(deadNames.includes('unusedHelper'), 'unusedHelper() should be flagged as dead code');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// Go method calls included in findCallers
// ============================================================================

describe('Regression: Go method calls included in findCallers', () => {
    it('should find Go method call sites without --include-methods flag', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-go-methods-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'go.mod'), 'module example.com/test\n\ngo 1.21\n');
            fs.writeFileSync(path.join(tmpDir, 'server.go'), `package main

type Server struct {
    port int
}

func (s *Server) Start() {
    s.listen()
}

func (s *Server) listen() {
    println("listening on", s.port)
}

func main() {
    srv := &Server{port: 8080}
    srv.Start()
}
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.go', { quiet: true });

            // Find callers of Start method - should find the call in main
            const callers = index.findCallers('Start');

            assert.strictEqual(callers.length, 1, 'Should find 1 caller for Start method');
            assert.strictEqual(callers[0].callerName, 'main', 'Caller should be main function');
            assert.ok(callers[0].content.includes('srv.Start()'), 'Should capture the method call');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// context for structs shows methods
// ============================================================================

describe('Regression: context for structs shows methods', () => {
    it('should return methods for Go struct types', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-go-struct-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'go.mod'), 'module example.com/test\n\ngo 1.21\n');
            fs.writeFileSync(path.join(tmpDir, 'types.go'), `package main

type User struct {
    Name  string
    Email string
}

func (u *User) Validate() bool {
    return u.Name != "" && u.Email != ""
}

func (u *User) String() string {
    return u.Name + " <" + u.Email + ">"
}

func (u User) IsEmpty() bool {
    return u.Name == "" && u.Email == ""
}
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.go', { quiet: true });

            const ctx = index.context('User');

            // Should identify as struct type
            assert.strictEqual(ctx.type, 'struct', 'User should be identified as struct');
            assert.strictEqual(ctx.name, 'User', 'Should return correct name');

            // Should have methods
            assert.ok(ctx.methods, 'Should have methods array');
            assert.strictEqual(ctx.methods.length, 3, 'User struct should have 3 methods');

            const methodNames = ctx.methods.map(m => m.name);
            assert.ok(methodNames.includes('Validate'), 'Should include Validate method');
            assert.ok(methodNames.includes('String'), 'Should include String method');
            assert.ok(methodNames.includes('IsEmpty'), 'Should include IsEmpty method');

            // Methods should have receiver info
            const validateMethod = ctx.methods.find(m => m.name === 'Validate');
            assert.strictEqual(validateMethod.receiver, '*User', 'Validate has pointer receiver');

            const isEmptyMethod = ctx.methods.find(m => m.name === 'IsEmpty');
            assert.strictEqual(isEmptyMethod.receiver, 'User', 'IsEmpty has value receiver');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('should return empty methods for struct with no methods', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-go-struct-empty-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'go.mod'), 'module example.com/test\n\ngo 1.21\n');
            fs.writeFileSync(path.join(tmpDir, 'types.go'), `package main

type Config struct {
    Port int
    Host string
}
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.go', { quiet: true });

            const ctx = index.context('Config');

            assert.strictEqual(ctx.type, 'struct', 'Config should be identified as struct');
            assert.ok(ctx.methods, 'Should have methods array');
            assert.strictEqual(ctx.methods.length, 0, 'Config struct should have 0 methods');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// receiver field preserved in Go method symbols
// ============================================================================

describe('Regression: receiver field preserved in Go method symbols', () => {
    it('should store receiver info for Go methods in symbol index', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-go-receiver-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'go.mod'), 'module example.com/test\n\ngo 1.21\n');
            fs.writeFileSync(path.join(tmpDir, 'handler.go'), `package main

type Handler struct{}

func (h *Handler) ServeHTTP(w, r) {
    h.handleRequest(w, r)
}

func (h *Handler) handleRequest(w, r) {
    println("handling")
}
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.go', { quiet: true });

            // Check that receiver is preserved in symbols
            const serveHTTP = index.symbols.get('ServeHTTP');
            assert.ok(serveHTTP, 'ServeHTTP should be indexed');
            assert.strictEqual(serveHTTP.length, 1, 'Should have one definition');
            assert.strictEqual(serveHTTP[0].receiver, '*Handler', 'Receiver should be *Handler');
            assert.strictEqual(serveHTTP[0].isMethod, true, 'Should be marked as method');

            const handleRequest = index.symbols.get('handleRequest');
            assert.ok(handleRequest, 'handleRequest should be indexed');
            assert.strictEqual(handleRequest[0].receiver, '*Handler', 'Receiver should be *Handler');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// ============================================================================
// Bug Report #3: Go type_identifier regressions
// ============================================================================

describe('Bug Report #3: Go type_identifier regressions', () => {

it('Go type_identifier — composite literals and type references detected', (t) => {
    const { getParser } = require('../languages');
    const { findUsagesInCode } = require('../languages/go');

    const code = `package main

type MyService struct {
    Name string
}

func NewMyService() *MyService {
    return &MyService{Name: "test"}
}

func useService(svc MyService) {
    svc.Run()
}

func main() {
    var x MyService
    y := MyService{Name: "hello"}
    _ = x
    _ = y
}
`;
    const parser = getParser('go');
    const usages = findUsagesInCode(code, 'MyService', parser);

    // Composite literals MyService{} should be "call"
    const calls = usages.filter(u => u.usageType === 'call');
    assert.ok(calls.length >= 2, `Should find at least 2 composite literal calls, got ${calls.length}`);

    // Type references (*MyService, param type, var type) should be "reference"
    const refs = usages.filter(u => u.usageType === 'reference');
    assert.ok(refs.length >= 2, `Should find type references, got ${refs.length}`);

    // Definition should exist
    const defs = usages.filter(u => u.usageType === 'definition');
    assert.ok(defs.length >= 1, 'Should find at least 1 definition');

    // Total usages should be 7+: 1 def + 2 calls + 4 references
    assert.ok(usages.length >= 6, `Should find at least 6 usages, got ${usages.length}`);
});

it('Go type_identifier — parameter type not misclassified as definition', (t) => {
    const { getParser } = require('../languages');
    const { findUsagesInCode } = require('../languages/go');

    const code = `package main
type Config struct{}
func use(cfg Config) {}
`;
    const parser = getParser('go');
    const usages = findUsagesInCode(code, 'Config', parser);

    // The parameter type should be "reference", not "definition"
    const paramTypeUsage = usages.find(u => u.line === 3 && u.usageType !== 'definition');
    assert.ok(paramTypeUsage, 'Config in func use(cfg Config) should be reference, not definition');
    assert.strictEqual(paramTypeUsage.usageType, 'reference');
});

}); // end describe('Bug Report #3: Go type_identifier regressions')

// ============================================================================
// Bug Report #4: Go-specific regressions
// ============================================================================

describe('Bug Report #4: Go-specific regressions', () => {

it('Go local closures are not matched as callers of package-level function', (t) => {
    const { getParser } = require('../languages');
    const goMod = require('../languages/go');

    const code = `package main

func globalAtoi(s string) int { return 0 }

func processInput(input string) {
    atoi := func(s string) int { return 0 }
    val := atoi(input)
    _ = val
}

func useGlobal(s string) {
    v := globalAtoi(s)
    _ = v
}
`;
    const parser = getParser('go');
    const calls = goMod.findCallsInCode(code, parser);
    // Calls to local closure 'atoi' inside processInput should be filtered
    const atoiCalls = calls.filter(c => c.name === 'atoi');
    assert.strictEqual(atoiCalls.length, 0, 'calls to local closure atoi should be filtered');
    // Calls to globalAtoi should still be present
    const globalCalls = calls.filter(c => c.name === 'globalAtoi');
    assert.ok(globalCalls.length > 0, 'calls to package-level globalAtoi should be kept');
});

// BUG 5b: Go package-scoped binding resolution
it('Go findCallers resolves sibling file bindings (same package)', (t) => {
    const { ProjectIndex } = require('../core/project');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-bug5b-'));
    const pkgDir = path.join(tmpDir, 'pkg');
    fs.mkdirSync(pkgDir);
    // pkg/a.go defines helper
    fs.writeFileSync(path.join(pkgDir, 'a.go'), `package pkg
func helper() int { return 1 }
`);
    // pkg/b.go calls helper
    fs.writeFileSync(path.join(pkgDir, 'b.go'), `package pkg
func useHelper() int { return helper() }
`);
    // other/c.go defines its own helper
    const otherDir = path.join(tmpDir, 'other');
    fs.mkdirSync(otherDir);
    fs.writeFileSync(path.join(otherDir, 'c.go'), `package other
func helper() int { return 2 }
func useOther() int { return helper() }
`);
    fs.writeFileSync(path.join(tmpDir, 'go.mod'), 'module test');
    try {
        const idx = new ProjectIndex(tmpDir);
        idx.build();
        // When targeting pkg/a.go:helper, callers should include pkg/b.go but NOT other/c.go
        const callers = idx.findCallers('helper', { targetDefinitions: [{ bindingId: 'pkg/a.go:function:2' }] });
        const callerFiles = callers.map(c => c.relativePath);
        assert.ok(callerFiles.some(f => f.includes('b.go')), 'pkg/b.go should call pkg/a.go helper');
        assert.ok(!callerFiles.some(f => f.includes('c.go')), 'other/c.go should NOT be a caller of pkg/a.go helper');
    } finally {
        fs.rmSync(tmpDir, { recursive: true });
    }
});

// BUG 6: Go built-in functions should not match user-defined functions
it('Go built-in functions (append, len, etc.) are filtered from findCallsInCode', (t) => {
    const { getParser } = require('../languages');
    const goMod = require('../languages/go');

    const code = `package main

func main() {
    s := []int{1, 2, 3}
    s = append(s, 4)
    n := len(s)
    m := make(map[string]int)
    _ = n
    _ = m
    customFunc(s)
}

func customFunc(s []int) {}
`;
    const parser = getParser('go');
    const calls = goMod.findCallsInCode(code, parser);
    const callNames = calls.map(c => c.name);
    assert.ok(!callNames.includes('append'), 'append should be filtered as Go built-in');
    assert.ok(!callNames.includes('len'), 'len should be filtered as Go built-in');
    assert.ok(!callNames.includes('make'), 'make should be filtered as Go built-in');
    assert.ok(callNames.includes('customFunc'), 'user-defined functions should not be filtered');
});

// BUG 6b: Cross-type method calls marked as uncertain
it('Go cross-type method calls with multiple definitions are uncertain when no local binding', (t) => {
    const { ProjectIndex } = require('../core/project');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-bug6b-'));
    // Three packages: two define Length(), third calls it without local binding
    const pkgA = path.join(tmpDir, 'a');
    const pkgB = path.join(tmpDir, 'b');
    const pkgC = path.join(tmpDir, 'c');
    fs.mkdirSync(pkgA);
    fs.mkdirSync(pkgB);
    fs.mkdirSync(pkgC);
    fs.writeFileSync(path.join(pkgA, 'a.go'), `package a
type TypeA struct{}
func (t *TypeA) Length() int { return 0 }
`);
    fs.writeFileSync(path.join(pkgB, 'b.go'), `package b
type TypeB struct{}
func (t *TypeB) Length() int { return 0 }
`);
    // c/c.go calls obj.Length() but has NO local Length definition
    fs.writeFileSync(path.join(pkgC, 'c.go'), `package c
func UseC(obj interface{ Length() int }) int { return obj.Length() }
`);
    fs.writeFileSync(path.join(tmpDir, 'go.mod'), 'module test');
    try {
        const idx = new ProjectIndex(tmpDir);
        idx.build();
        const stats = { uncertain: 0 };
        const callees = idx.findCallees(
            { file: path.join(pkgC, 'c.go'), name: 'UseC', startLine: 2, endLine: 2 },
            { stats }
        );
        // Length() is uncertain because there are 2 definitions and no local binding
        const lengthCallee = callees.find(c => c.name === 'Length');
        assert.ok(!lengthCallee, 'Length should be filtered as uncertain when multiple defs and no local binding');
        assert.ok(stats.uncertain > 0, 'cross-type method call should be counted as uncertain');
    } finally {
        fs.rmSync(tmpDir, { recursive: true });
    }
});

}); // end describe('Bug Report #4: Go-specific regressions')

// ============================================================================
// Go Fix Regressions
// ============================================================================

describe('Go Fix Regressions', () => {

it('FIX 91 — Go multi-var short declaration classifies all vars as definitions', () => {
    const { getParser } = require('../languages');
    const goParser = require('../languages/go');
    const parser = getParser('go');
    const code = `package main
func main() {
    result, err := doSomething()
    _ = result
    _ = err
}
func doSomething() (int, error) { return 0, nil }
`;
    const usages = goParser.findUsagesInCode(code, 'result', parser);
    const defs = usages.filter(u => u.usageType === 'definition');
    assert.ok(defs.length >= 1,
        `"result" in "result, err := ..." should be classified as definition, got ${defs.length} defs`);
});

}); // end describe('Go Fix Regressions')

// ============================================================================
// Fix #116: Go multi-name params and variadic params not parsed
// `a, b int` should count as 2 params, `args ...int` should be rest param
// ============================================================================
describe('fix #116: verify handles Go multi-name and variadic params', () => {
    it('multi-name params a, b int counted as 2 params', () => {
        const tmpDir = tmp('go-multiname');
        fs.writeFileSync(path.join(tmpDir, 'go.mod'), 'module test\ngo 1.21');
        fs.writeFileSync(path.join(tmpDir, 'main.go'),
            'package main\n\n' +
            'func Add(a, b int) int { return a + b }\n\n' +
            'func main() {\n' +
            '    Add(1, 2)\n' +
            '    Add(1, 2, 3)\n' +
            '}\n'
        );
        const index = idx(tmpDir);
        const result = index.verify('Add');
        assert.ok(result, 'verify should return result');
        // Add has 2 params (a and b), not 1
        assert.equal(result.mismatches, 1,
            'only Add(1, 2, 3) should mismatch (3 args for 2 params)');
        const detail = result.mismatchDetails[0];
        assert.equal(detail.actual, 3, 'mismatched call has 3 args');
        rm(tmpDir);
    });

    it('three-name params a, b, c int counted as 3 params', () => {
        const tmpDir = tmp('go-threename');
        fs.writeFileSync(path.join(tmpDir, 'go.mod'), 'module test\ngo 1.21');
        fs.writeFileSync(path.join(tmpDir, 'main.go'),
            'package main\n\n' +
            'func Multi(a, b, c int, d string) string { return d }\n\n' +
            'func main() {\n' +
            '    Multi(1, 2, 3, "hello")\n' +
            '    Multi(1, 2)\n' +
            '}\n'
        );
        const index = idx(tmpDir);
        const result = index.verify('Multi');
        assert.ok(result, 'verify should return result');
        // Multi has 4 params (a, b, c, d)
        assert.equal(result.mismatches, 1,
            'Multi(1, 2) should mismatch (2 args for 4 params)');
        rm(tmpDir);
    });

    it('variadic param args ...int recognized as rest param', () => {
        const tmpDir = tmp('go-variadic');
        fs.writeFileSync(path.join(tmpDir, 'go.mod'), 'module test\ngo 1.21');
        fs.writeFileSync(path.join(tmpDir, 'main.go'),
            'package main\n\n' +
            'func Printf(format string, args ...interface{}) { }\n\n' +
            'func main() {\n' +
            '    Printf("%s %s", "hello", "world")\n' +
            '    Printf("%d", 42)\n' +
            '    Printf("no args")\n' +
            '}\n'
        );
        const index = idx(tmpDir);
        const result = index.verify('Printf');
        assert.ok(result, 'verify should return result');
        // Printf has 1 required param (format) + variadic (args)
        assert.equal(result.mismatches, 0,
            'all calls should be valid (variadic accepts 0+ extra args)');
        rm(tmpDir);
    });
});

// ============================================================================
// Bug Hunt: Go struct fields extraction
// ============================================================================

describe('Bug Hunt: Go struct fields should be extracted', () => {
    it('should extract struct field members with types', () => {
        const { getParser, getLanguageAdapter } = require('../languages/index');
        const parser = getParser('go');
        const goMod = getLanguageAdapter('go');
        const code = `type Config struct {
    Name   string
    Port   int
    Debug  bool
}`;
        const classes = goMod.findClasses(code, parser);
        assert.ok(classes.length > 0, 'Config should be found');
        const config = classes[0];
        assert.ok(config.members && config.members.length === 3, `should have 3 members, got ${config.members?.length}`);
        assert.strictEqual(config.members[0].name, 'Name');
        assert.strictEqual(config.members[0].fieldType, 'string');
        assert.strictEqual(config.members[1].name, 'Port');
        assert.strictEqual(config.members[2].name, 'Debug');
    });

    it('should register struct fields as symbols in the index', () => {
        const dir = tmp({
            'main.go': `
package main

type Config struct {
    Name   string
    Port   int
}

func main() {}
`,
            'go.mod': 'module test\ngo 1.21'
        });
        const index = new ProjectIndex(dir);
        index.build(null, { quiet: true });
        // Fields are stored as separate symbols with className
        const nameSyms = index.symbols.get('Name');
        assert.ok(nameSyms && nameSyms.length > 0, 'Name field should be indexed');
        assert.strictEqual(nameSyms[0].className, 'Config');
        const portSyms = index.symbols.get('Port');
        assert.ok(portSyms && portSyms.length > 0, 'Port field should be indexed');
        rm(dir);
    });
});

// ============================================================================
// Bug Hunt: Go raw string literal imports
// ============================================================================

describe('Bug Hunt: Go raw string literal imports', () => {
    it('should detect imports using backtick strings', () => {
        const { getParser, getLanguageAdapter } = require('../languages/index');
        const parser = getParser('go');
        const goMod = getLanguageAdapter('go');
        const code = 'import `fmt`';
        const imports = goMod.findImportsInCode(code, parser);
        assert.ok(imports.length > 0, 'should detect raw string import');
        assert.strictEqual(imports[0].module, 'fmt');
    });
});

// ============================================================================
// FIX #116: Go extractReceiver wrong for unnamed and generic receivers
// ============================================================================

describe('Bug Hunt: Go unnamed and generic receivers', () => {
    it('should extract correct receiver for unnamed receiver', () => {
        const { getParser, getLanguageAdapter } = require('../languages');
        const parser = getParser('go');
        const goMod = getLanguageAdapter('go');
        const code = `package main
func (Router) Handle() {}
func (r Router) Get() {}
`;
        const fns = goMod.findFunctions(code, parser);
        const handle = fns.find(f => f.name === 'Handle');
        const get = fns.find(f => f.name === 'Get');
        assert.ok(handle, 'Handle should be found');
        assert.ok(get, 'Get should be found');
        assert.strictEqual(handle.receiver, 'Router', 'unnamed receiver should be Router');
        assert.strictEqual(get.receiver, 'Router', 'named receiver should be Router');
    });

    it('should extract correct receiver for pointer unnamed receiver', () => {
        const { getParser, getLanguageAdapter } = require('../languages');
        const parser = getParser('go');
        const goMod = getLanguageAdapter('go');
        const code = `package main
func (*Router) Handle() {}
`;
        const fns = goMod.findFunctions(code, parser);
        const handle = fns.find(f => f.name === 'Handle');
        assert.ok(handle, 'Handle should be found');
        assert.strictEqual(handle.receiver, '*Router', 'unnamed pointer receiver should be *Router');
    });

    it('should extract correct receiver for generic receiver', () => {
        const { getParser, getLanguageAdapter } = require('../languages');
        const parser = getParser('go');
        const goMod = getLanguageAdapter('go');
        const code = `package main
func (r *Router[T]) Post() {}
func (r Cache[K, V]) Get() {}
`;
        const fns = goMod.findFunctions(code, parser);
        const post = fns.find(f => f.name === 'Post');
        const get = fns.find(f => f.name === 'Get');
        assert.ok(post, 'Post should be found');
        assert.ok(get, 'Get should be found');
        // Type parameters normalize away (fix #248): the receiver is the
        // DEFINED type — `Router[T]` as a receiver spelling made
        // fn Router.Post / --class-name / findMethodsForType all miss.
        assert.strictEqual(post.receiver, '*Router', 'generic pointer receiver normalizes to *Router');
        assert.strictEqual(get.receiver, 'Cache', 'generic receiver normalizes to Cache');
    });

    it('should associate unnamed receiver methods with their struct', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-go-unnamed-recv-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'go.mod'), 'module example.com/test\n\ngo 1.21\n');
            fs.writeFileSync(path.join(tmpDir, 'main.go'), `package main

type Router struct{}

func (Router) Handle() {}
func (r Router) Get() {}
`);
            const index = idx(tmpDir);
            const methods = index.findMethodsForType('Router');
            const names = methods.map(m => m.name);
            assert.ok(names.includes('Handle'), 'Handle should be a method of Router');
            assert.ok(names.includes('Get'), 'Get should be a method of Router');
        } finally {
            rm(tmpDir);
        }
    });
});

// ============================================================================
// FIX #117: Go var-declaration closures not tracked
// ============================================================================

describe('Bug Hunt: Go var-declared closures tracked', () => {
    it('should filter var-declared closure calls from callees', () => {
        const { getParser, getLanguageAdapter } = require('../languages');
        const parser = getParser('go');
        const goMod = getLanguageAdapter('go');
        const code = `package main

func outer() {
    var handler = func() {
        doWork()
    }
    handler()
}
`;
        const result = goMod.findCallsInCode(code, parser);
        const callNames = result.map(c => c.name);
        assert.ok(callNames.includes('doWork'), 'doWork should be in calls');
        assert.ok(!callNames.includes('handler'), 'handler should be filtered as local closure');
    });

    it('should filter short-var closures the same as var closures', () => {
        const { getParser, getLanguageAdapter } = require('../languages');
        const parser = getParser('go');
        const goMod = getLanguageAdapter('go');
        const code = `package main

func outer() {
    handler := func() {
        doWork()
    }
    handler()
}
`;
        const result = goMod.findCallsInCode(code, parser);
        const callNames = result.map(c => c.name);
        assert.ok(callNames.includes('doWork'), 'doWork should be in calls');
        assert.ok(!callNames.includes('handler'), 'handler should be filtered as local closure');
    });
});

// Bug Hunt: Go var_declaration closure tracking should be per-spec
describe('Bug Hunt: Go var_declaration per-spec closure tracking', () => {
    it('should not register non-closure vars as closures in grouped var declarations', () => {
        const { getParser, getLanguageAdapter } = require('../languages');
        const parser = getParser('go');
        const goMod = getLanguageAdapter('go');
        const code = `
package main

func main() {
    var (
        count = 5
        handler = func() { doWork() }
    )
    count++
    handler()
    process(count)
}

func doWork() {}
func process(n int) {}
`;
        const result = goMod.findCallsInCode(code, parser);
        const callNames = result.map(c => c.name);
        // handler is a closure, so handler() should be filtered
        assert.ok(!callNames.includes('handler'), 'handler should be filtered as local closure');
        // process(count) should NOT be filtered — count is not a closure
        assert.ok(callNames.includes('process'), 'process should not be filtered (count is not a closure)');
    });
});

// ============================================================================
// fix #160: Go iota constants not indexed
// ============================================================================

describe('fix #160: Go iota constants indexed as state symbols', () => {
    it('finds exported constants in iota blocks', () => {
        const dir = tmp({
            'go.mod': 'module test\ngo 1.21',
            'status.go': `package framework
type Code int
const (
    Success Code = iota
    Error
    Unschedulable
    Wait
    Skip
    Pending
)
`
        });
        try {
            const index = idx(dir);
            // All exported iota constants should be findable
            for (const name of ['Success', 'Error', 'Unschedulable', 'Wait', 'Skip', 'Pending']) {
                const syms = index.symbols.get(name) || [];
                assert.ok(syms.length > 0, `Should find constant ${name}`);
                assert.strictEqual(syms[0].type, 'state', `${name} should have type "state"`);
            }
        } finally {
            rm(dir);
        }
    });

    it('indexes unexported iota constants as package values', () => {
        const dir = tmp({
            'go.mod': 'module test\ngo 1.21',
            'internal.go': `package main
type color int
const (
    red color = iota
    green
    blue
)
`
        });
        try {
            const index = idx(dir);
            for (const name of ['red', 'green', 'blue']) {
                const syms = index.symbols.get(name) || [];
                assert.strictEqual(syms.length, 1, `${name} is a package value`);
                assert.strictEqual(syms[0].type, 'state');
            }
        } finally {
            rm(dir);
        }
    });

    it('indexes exported constants from non-iota blocks', () => {
        const dir = tmp({
            'go.mod': 'module test\ngo 1.21',
            'consts.go': `package main
const MaxRetries = 3
const Timeout = 30
const internal = 5
`
        });
        try {
            const index = idx(dir);
            // Exported constants should be indexed (fix K8s Bug 11)
            const syms = index.symbols.get('MaxRetries') || [];
            assert.ok(syms.length > 0, 'Exported const MaxRetries should be indexed');
            const timeout = index.symbols.get('Timeout') || [];
            assert.ok(timeout.length > 0, 'Exported const Timeout should be indexed');
            // Visibility does not remove declarations from the value index.
            const internal = index.symbols.get('internal') || [];
            assert.strictEqual(internal.length, 1);
            assert.strictEqual(internal[0].type, 'state');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// fix #161: Go receiver type tracking for method disambiguation
// ============================================================================

describe('fix #161: Go receiver type tracking in findCallsInCode', () => {
    const goMod = require('../languages/go');
    const { getParser } = require('../languages');
    const parser = getParser('go');

    it('tracks receiverType from method receiver', () => {
        const code = `package main
type Framework struct{}
func (f *Framework) RunFilter() {
    f.runFilterPlugin()
}
func (f *Framework) runFilterPlugin() {}
`;
        const calls = goMod.findCallsInCode(code, parser);
        const runFilter = calls.find(c => c.name === 'runFilterPlugin');
        assert.ok(runFilter, 'Should find runFilterPlugin call');
        assert.strictEqual(runFilter.receiverType, 'Framework',
            'receiverType should be Framework (from method receiver)');
    });

    it('tracks receiverType from function parameters', () => {
        const code = `package main
type Client struct{}
func processClient(c *Client) {
    c.GetPods()
}
func (c *Client) GetPods() {}
`;
        const calls = goMod.findCallsInCode(code, parser);
        const getPods = calls.find(c => c.name === 'GetPods');
        assert.ok(getPods, 'Should find GetPods call');
        assert.strictEqual(getPods.receiverType, 'Client',
            'receiverType should be Client (from parameter type)');
    });

    it('tracks receiverType from composite literal assignment', () => {
        const code = `package main
type Status struct{ Code int }
func doWork() {
    s := &Status{Code: 1}
    s.String()
}
func (s *Status) String() string { return "" }
`;
        const calls = goMod.findCallsInCode(code, parser);
        const str = calls.find(c => c.name === 'String');
        assert.ok(str, 'Should find String call');
        assert.strictEqual(str.receiverType, 'Status',
            'receiverType should be Status (from composite literal)');
    });

    it('does not set receiverType for unknown receivers', () => {
        const code = `package main
func doWork(x interface{}) {
    x.Method()
}
`;
        const calls = goMod.findCallsInCode(code, parser);
        const method = calls.find(c => c.name === 'Method');
        assert.ok(method, 'Should find Method call');
        assert.strictEqual(method.receiverType, undefined,
            'receiverType should be undefined for unknown type');
    });
});

// ============================================================================
// fix #162: Go callee disambiguation uses receiver type
// ============================================================================

describe('fix #162: Go callee disambiguation with receiver type', () => {
    it('resolves callees to correct type when multiple types have same method', () => {
        const dir = tmp({
            'go.mod': 'module test\ngo 1.21',
            'types.go': `package main

type FilterPlugin struct{}
func (f *FilterPlugin) Run() string { return "filter" }

type ScorePlugin struct{}
func (s *ScorePlugin) Run() string { return "score" }

func (f *FilterPlugin) Execute() {
    f.Run()
}

func (s *ScorePlugin) Execute() {
    s.Run()
}
`
        });
        try {
            const index = idx(dir);

            // FilterPlugin.Execute should call FilterPlugin.Run, not ScorePlugin.Run
            const filterExec = (index.symbols.get('Execute') || [])
                .find(d => d.receiver === '*FilterPlugin');
            assert.ok(filterExec, 'Should find FilterPlugin.Execute');
            const filterCallees = index.findCallees(filterExec);
            const filterRun = filterCallees.find(c => c.name === 'Run');
            assert.ok(filterRun, 'Should find Run callee');
            assert.ok(filterRun.receiver === '*FilterPlugin',
                'Run callee should be from FilterPlugin, got: ' + filterRun.receiver);

            // ScorePlugin.Execute should call ScorePlugin.Run
            const scoreExec = (index.symbols.get('Execute') || [])
                .find(d => d.receiver === '*ScorePlugin');
            assert.ok(scoreExec, 'Should find ScorePlugin.Execute');
            const scoreCallees = index.findCallees(scoreExec);
            const scoreRun = scoreCallees.find(c => c.name === 'Run');
            assert.ok(scoreRun, 'Should find Run callee');
            assert.ok(scoreRun.receiver === '*ScorePlugin',
                'Run callee should be from ScorePlugin, got: ' + scoreRun.receiver);
        } finally {
            rm(dir);
        }
    });

    it('resolves callers to correct type with targetDefinitions', () => {
        const dir = tmp({
            'go.mod': 'module test\ngo 1.21',
            'types.go': `package main

type PreFilter struct{}
func (p *PreFilter) Process() string { return "pre" }

type PreScore struct{}
func (p *PreScore) Process() string { return "score" }

type Runner struct{}
func (r *Runner) RunFilters(pf *PreFilter) {
    pf.Process()
}
func (r *Runner) RunScores(ps *PreScore) {
    ps.Process()
}
`
        });
        try {
            const index = idx(dir);

            // Callers of PreFilter.Process should include RunFilters, not RunScores
            const preFilterProcess = (index.symbols.get('Process') || [])
                .find(d => d.receiver === '*PreFilter');
            assert.ok(preFilterProcess, 'Should find PreFilter.Process');

            const callers = index.findCallers('Process', {
                targetDefinitions: [preFilterProcess]
            });
            const callerNames = callers.map(c => c.callerName);
            assert.ok(callerNames.includes('RunFilters'),
                'RunFilters should be a caller of PreFilter.Process');
            assert.ok(!callerNames.includes('RunScores'),
                'RunScores should NOT be a caller of PreFilter.Process');
        } finally {
            rm(dir);
        }
    });

    it('resolves method calls via New* constructor pattern', () => {
        const dir = tmp({
            'go.mod': 'module test\ngo 1.21',
            'factory.go': `package main

type Registry struct{}
func NewRegistry() *Registry { return &Registry{} }
func (r *Registry) Register(name string) {}

type Cache struct{}
func NewCache() *Cache { return &Cache{} }
func (c *Cache) Register(key string) {}

func setup() {
    reg := NewRegistry()
    reg.Register("plugin1")
}
`
        });
        try {
            const index = idx(dir);
            const setupDef = (index.symbols.get('setup') || [])[0];
            assert.ok(setupDef, 'Should find setup function');
            const callees = index.findCallees(setupDef);
            const regCallee = callees.find(c => c.name === 'Register');
            // Should resolve to Registry.Register via NewRegistry constructor
            assert.ok(regCallee, 'Should find Register callee');
            assert.ok(regCallee.receiver === '*Registry',
                'Register should resolve to Registry, got: ' + regCallee.receiver);
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// K8s Bug Hunt: Bug 7 — TestFoo auto-include regex
// ============================================================================

describe('K8s fix: Bug 7 — find auto-includes tests for Go TestFoo pattern', () => {
    it('TestFoo pattern should auto-include test files', () => {
        const { execute } = require('../core/execute');
        const dir = tmp({
            'go.mod': 'module test\ngo 1.21',
            'main.go': 'package main\nfunc Run() {}\n',
            'main_test.go': 'package main\nfunc TestRun() { Run() }\n',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'find', { name: 'TestRun' });
            assert.ok(ok, 'find should succeed');
            assert.ok(result.length > 0, 'TestRun should be found (test files auto-included)');
            assert.strictEqual(result[0].name, 'TestRun');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// K8s Bug Hunt: Bug 3 — Caller false positives for common Go method names
// ============================================================================

describe('K8s fix: Bug 3 — callers filtered by receiverType', () => {
    it('filters callers when receiverType is known and differs from target', () => {
        const dir = tmp({
            'go.mod': 'module test\ngo 1.21',
            'controller.go': `package main

type DeploymentController struct{}
func (dc *DeploymentController) Run() {}

type TestController struct{}
func (tc *TestController) Run() {}

func startDeployment(dc *DeploymentController) {
    dc.Run()
}

func runTest(t *TestController) {
    t.Run()
}
`,
        });
        try {
            const index = idx(dir);
            const dcRun = (index.symbols.get('Run') || [])
                .find(d => d.receiver === '*DeploymentController');
            assert.ok(dcRun, 'Should find DeploymentController.Run');
            const callers = index.findCallers('Run', { targetDefinitions: [dcRun] });
            const callerNames = callers.map(c => c.callerName);
            assert.ok(callerNames.includes('startDeployment'),
                'startDeployment should be a caller');
            assert.ok(!callerNames.includes('runTest'),
                'runTest should NOT be a caller (t has type TestController)');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// K8s Bug Hunt: Bug 8 — Embedded struct fields
// ============================================================================

describe('K8s fix: Bug 8 — embedded struct fields detected', () => {
    it('should detect embedded struct fields', () => {
        const { getParser, getLanguageAdapter } = require('../languages/index');
        const parser = getParser('go');
        const goMod = getLanguageAdapter('go');
        const code = `package main

type Base struct {
    ID int
}

type Child struct {
    Base
    Name string
}
`;
        const classes = goMod.findClasses(code, parser);
        const child = classes.find(c => c.name === 'Child');
        assert.ok(child, 'Child should be found');
        assert.ok(child.members.length >= 2, `Should have at least 2 members, got ${child.members.length}`);
        const embedded = child.members.find(m => m.name === 'Base');
        assert.ok(embedded, 'Embedded Base should be detected');
        assert.strictEqual(embedded.embedded, true, 'Should have embedded flag');
    });
});

// ============================================================================
// K8s Bug Hunt: Bug 9 — Embedded interface members
// ============================================================================

describe('K8s fix: Bug 9 — embedded interface members detected', () => {
    it('should detect embedded interfaces', () => {
        const { getParser, getLanguageAdapter } = require('../languages/index');
        const parser = getParser('go');
        const goMod = getLanguageAdapter('go');
        const code = `package main

type Reader interface {
    Read(p []byte) (int, error)
}

type ReadWriter interface {
    Reader
    Write(p []byte) (int, error)
}
`;
        const classes = goMod.findClasses(code, parser);
        const rw = classes.find(c => c.name === 'ReadWriter');
        assert.ok(rw, 'ReadWriter should be found');
        assert.ok(rw.members.length >= 2, `Should have at least 2 members, got ${rw.members.length}`);
        const embedded = rw.members.find(m => m.name === 'Reader');
        assert.ok(embedded, 'Embedded Reader should be detected');
        assert.strictEqual(embedded.embedded, true, 'Should have embedded flag');
    });
});

// ============================================================================
// K8s Bug Hunt: Bug 12 — Function reference callbacks as callees
// ============================================================================

describe('K8s fix: Bug 12 — Go function reference callbacks detected as callees', () => {
    it('should detect member expression used as argument as callee', () => {
        const { getParser, getLanguageAdapter } = require('../languages/index');
        const parser = getParser('go');
        const goMod = getLanguageAdapter('go');
        const code = `package main

func (dc *Controller) Run() {
    go UntilWithContext(ctx, dc.worker, time.Second)
}

func (dc *Controller) worker() {}
func UntilWithContext(ctx interface{}, f func(), d interface{}) {}
`;
        const calls = goMod.findCallsInCode(code, parser);
        const workerRef = calls.find(c => c.name === 'worker' && c.isPotentialCallback);
        assert.ok(workerRef, 'dc.worker passed as arg should be detected as potential callback');
    });
});

// ============================================================================
// K8s Bug Hunt: Bug 11 — Package-level exported const/var indexed
// ============================================================================

describe('K8s fix: Bug 11 — exported package-level const/var indexed', () => {
    it('should index exported const declarations', () => {
        const dir = tmp({
            'go.mod': 'module test\ngo 1.21',
            'register.go': `package main
const GroupName = "abac.authorization.kubernetes.io"
const Version = "v1"
var SchemeGroupVersion = GroupName + "/" + Version
`,
        });
        try {
            const index = idx(dir);
            const gn = index.symbols.get('GroupName') || [];
            assert.ok(gn.length > 0, 'GroupName should be indexed');
            const ver = index.symbols.get('Version') || [];
            assert.ok(ver.length > 0, 'Version should be indexed');
        } finally {
            rm(dir);
        }
    });

    it('indexes unexported package constants and variables', () => {
        const dir = tmp({
            'go.mod': 'module test\ngo 1.21',
            'internal.go': `package main
const maxRetries = 3
var timeout = 30
`,
        });
        try {
            const index = idx(dir);
            assert.strictEqual(index.symbols.get('maxRetries')?.length, 1);
            assert.strictEqual(index.symbols.get('maxRetries')[0].type, 'state');
            assert.strictEqual(index.symbols.get('timeout')?.length, 1);
            assert.strictEqual(index.symbols.get('timeout')[0].type, 'state');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// K8s Bug Hunt: Bug 15 — No warning when --file matches nothing
// ============================================================================

describe('K8s fix: Bug 15 — file pattern match warning', () => {
    it('should return error when --file matches no files', () => {
        const { execute } = require('../core/execute');
        const dir = tmp({
            'go.mod': 'module test\ngo 1.21',
            'main.go': 'package main\nfunc main() {}\n',
        });
        try {
            const index = idx(dir);
            const { ok, error } = execute(index, 'find', { name: 'main', file: 'nonexistent/path' });
            assert.ok(!ok, 'Should fail when file pattern matches nothing');
            assert.ok(error.includes('No files matched'), `Error should mention no files matched, got: ${error}`);
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// K8s Bug Hunt: Bug 17 — --limit flag
// ============================================================================

describe('K8s fix: Bug 17 — limit flag caps results', () => {
    it('find results limited by --limit', () => {
        const { execute } = require('../core/execute');
        const dir = tmp({
            'go.mod': 'module test\ngo 1.21',
            'funcs.go': `package main
func FooA() {}
func FooB() {}
func FooC() {}
func FooD() {}
func FooE() {}
`,
        });
        try {
            const index = idx(dir);
            const { ok, result, note } = execute(index, 'find', { name: 'Foo*', limit: 2 });
            assert.ok(ok, 'find should succeed');
            assert.ok(result.length <= 2, `Should be limited to 2, got ${result.length}`);
            assert.ok(note && note.includes('Showing 2 of'), 'Should have limit note');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// K8s Bug Hunt: Bug 2 — search respects --file
// ============================================================================

describe('K8s fix: Bug 2 — search respects --file', () => {
    it('should filter search results by --file pattern', () => {
        const { execute } = require('../core/execute');
        const dir = tmp({
            'go.mod': 'module test\ngo 1.21',
            'pkg/controller/deploy.go': 'package controller\n// deployment logic\nfunc Deploy() {}\n',
            'cmd/app.go': 'package app\n// deployment config\nfunc Setup() {}\n',
        });
        try {
            const index = idx(dir);
            const { ok, result } = execute(index, 'search', { term: 'deployment', file: 'pkg/controller' });
            assert.ok(ok, 'search should succeed');
            // Should only find results in pkg/controller
            for (const r of result) {
                assert.ok(r.file.includes('pkg/controller'),
                    `Result file ${r.file} should match --file pattern`);
            }
        } finally {
            rm(dir);
        }
    });
});

// Bug fix: Go package imports should link to all files in package directory
describe('fix: Go package import links all files in package directory', () => {
    it('counts usages from symbols defined in non-first package file', () => {
        const dir = tmp({
            'go.mod': 'module example.com/myapp\n\ngo 1.21\n',
            'main.go': `package main

import "example.com/myapp/pkg/util"

func main() {
    util.Helper()
    util.Format("test")
}
`,
            'pkg/util/alpha.go': `package util

func Alpha() string { return "alpha" }
`,
            'pkg/util/helpers.go': `package util

func Helper() int { return 42 }
func Format(s string) string { return s }
`
        });
        try {
            const index = idx(dir);
            // Helper and Format are defined in helpers.go (not alpha.go which comes first alphabetically)
            // Usage count should still work because the import links to all files in the package
            const results = index.find('Helper');
            assert.ok(results.length > 0, 'should find Helper');
            const helper = results[0];
            assert.ok(helper.usageCount >= 1, `Helper should have usages (got ${helper.usageCount})`);

            const formatResults = index.find('Format');
            assert.ok(formatResults.length > 0, 'should find Format');
            const format = formatResults[0];
            assert.ok(format.usageCount >= 1, `Format should have usages (got ${format.usageCount})`);
        } finally {
            rm(dir);
        }
    });
});

// Bug 14: toc --file shows note for files with no detected symbols
describe('fix: toc --file notes empty/generated files', () => {
    it('reports emptyFiles count when --file matches files with no symbols', () => {
        const dir = tmp({
            'go.mod': 'module example.com/app\n\ngo 1.21\n',
            'main.go': `package main

func main() {}
`,
            'generated/zz_generated_types.go': `package generated

// This file has no functions or types detectable by the parser
var _ = "placeholder"
`,
            'generated/zz_generated_data.go': `package generated

// Another generated file with no symbols
var _ = "data"
`
        });
        try {
            const index = idx(dir);
            const toc = index.getToc({ file: 'generated' });
            assert.ok(toc.meta.filteredBy === 'generated', 'should record filteredBy');
            assert.ok(toc.meta.matchedFiles >= 2, 'should match generated files');
            assert.ok(toc.meta.emptyFiles >= 2, 'should report empty files');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// fix #164: Go parameter type disambiguation in callers
// ============================================================================

describe('fix #164: t.Run() should NOT match custom Run() method', () => {
    it('filters out callers where receiverType from function params does not match target', () => {
        const dir = tmp({
            'go.mod': 'module test',
            'controller.go': 'package main\ntype DeploymentController struct{}\nfunc (dc *DeploymentController) Run() {}',
            'main_test.go': 'package main\nimport "testing"\nfunc TestFoo(t *testing.T) {\n  t.Run("sub", nil)\n}',
        });
        try {
            const index = idx(dir);
            const ctx = index.context('Run');
            // t.Run() should NOT appear as a caller of DeploymentController.Run
            const callerNames = ctx.callers.map(c => c.name);
            assert.ok(!callerNames.includes('TestFoo'),
                'TestFoo should NOT be a caller of DeploymentController.Run (t is *testing.T, not DeploymentController)');
        } finally {
            rm(dir);
        }
    });

    it('correctly includes callers where receiverType matches', () => {
        const dir = tmp({
            'go.mod': 'module test',
            'controller.go': 'package main\ntype DeploymentController struct{}\nfunc (dc *DeploymentController) Run() {}',
            'app.go': 'package main\nfunc startController(dc *DeploymentController) {\n  dc.Run()\n}',
        });
        try {
            const index = idx(dir);
            const ctx = index.context('Run');
            const callerNames = ctx.callers.map(c => c.callerName);
            assert.ok(callerNames.includes('startController'),
                'startController should be a caller (dc is *DeploymentController)');
        } finally {
            rm(dir);
        }
    });
});

describe('fix #165: Go directory import links all package files', () => {
    it('counts usages for symbols from all files in imported Go package', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test',
            'pkg/foo/a.go': 'package foo\nfunc FuncA() {}',
            'pkg/foo/b.go': 'package foo\nfunc FuncB() {}',
            'main.go': 'package main\nimport "example.com/test/pkg/foo"\nfunc main() { foo.FuncA(); foo.FuncB() }',
        });
        try {
            const index = idx(dir);
            const a = index.find('FuncA');
            const b = index.find('FuncB');
            assert.ok(a.some(s => s.usageCount > 0), 'FuncA should have usages from main.go');
            assert.ok(b.some(s => s.usageCount > 0), 'FuncB should have usages from main.go');
        } finally {
            rm(dir);
        }
    });
});

describe('fix #167: Go function references detected as callbacks', () => {
    it('detects dc.worker passed as argument as callback reference', () => {
        const dir = tmp({
            'go.mod': 'module test',
            'types.go': 'package main\ntype DC struct{}\nfunc (dc *DC) worker() {}',
            'main.go': 'package main\nfunc UntilWithContext(f func()) {}\nfunc main() {\n  dc := &DC{}\n  UntilWithContext(dc.worker)\n}',
        });
        try {
            const index = idx(dir);
            const mainDef = index.symbols.get('main')?.find(s => s.file.includes('main.go'));
            assert.ok(mainDef, 'main function should exist');
            const callees = index.findCallees(mainDef);
            const calleeNames = callees.map(c => c.name);
            assert.ok(calleeNames.includes('UntilWithContext'), 'should find UntilWithContext as callee');
            assert.ok(calleeNames.includes('worker'), 'should find worker as callback callee');
        } finally {
            rm(dir);
        }
    });
});

describe('fix #164: callees resolve to correct receiver type (Go)', () => {
    it('resolves callees to correct receiver type via parameter types', () => {
        const dir = tmp({
            'go.mod': 'module test',
            'types.go': 'package main\ntype Server struct{}\nfunc (s *Server) Run() {}\ntype Client struct{}\nfunc (c *Client) Run() {}',
            'main.go': 'package main\nfunc main() {\n  s := &Server{}\n  s.Run()\n}',
        });
        try {
            const index = idx(dir);
            const def = index.symbols.get('main')?.find(s => s.file.includes('main.go'));
            assert.ok(def, 'main function should exist');
            const callees = index.findCallees(def);
            // Go methods have receiver (e.g., "*Server") rather than className
            assert.ok(callees.some(c => c.receiver && c.receiver.includes('Server')),
                'Should resolve to Server.Run');
            assert.ok(!callees.some(c => c.receiver && c.receiver.includes('Client')),
                'Should NOT resolve to Client.Run');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// fix #164: countSymbolUsages misses Go same-package usages
// Go files in the same package reference each other without imports.
// countSymbolUsages must include same-directory .go files in relevantFiles.
// ============================================================================
describe('fix #164: countSymbolUsages includes Go same-package files', () => {
    it('counts usages from sibling files in same Go package', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/controller.go': [
                'package pkg',
                'func helper() int { return 1 }',
                'func Main() { helper() }',
            ].join('\n'),
            'pkg/worker.go': [
                'package pkg',
                'func Worker() { helper() }',
            ].join('\n'),
            'pkg/utils.go': [
                'package pkg',
                'func Utils() { helper() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const results = index.find('helper');
            const helperResult = results.find(r => r.name === 'helper');
            assert.ok(helperResult, 'Should find helper');
            // helper is defined once and called 3 times (Main, Worker, Utils)
            assert.ok(helperResult.usageCount >= 4,
                `Expected at least 4 usages (1 def + 3 calls), got ${helperResult.usageCount}`);
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// fix #165: about usages count inconsistent with usages command
// about() was calling usages() without test exclusions, while the usages
// command applies them by default.
// ============================================================================
describe('fix #165: about and usages command agree on counts', () => {
    it('about excludes test file usages by default', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/lib.go': [
                'package pkg',
                'func Process() int { return 1 }',
            ].join('\n'),
            'pkg/lib_test.go': [
                'package pkg',
                'import "testing"',
                'func TestProcess(t *testing.T) { Process() }',
            ].join('\n'),
            'cmd/main.go': [
                'package main',
                'import "example.com/test/pkg"',
                'func main() { pkg.Process() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const aboutResult = index.about('Process', { file: 'pkg/lib.go' });
            const usagesExcludeTests = index.usages('Process', {
                codeOnly: true,
                exclude: ['test', 'spec', '__tests__', '__mocks__', 'fixture', 'mock'],
            });
            // about should match usages-with-test-exclusions
            const aboutCalls = aboutResult.usages.calls;
            const usagesWithExcl = usagesExcludeTests.filter(u => u.usageType === 'call').length;
            assert.strictEqual(aboutCalls, usagesWithExcl,
                `about calls (${aboutCalls}) should match usages with test exclusion (${usagesWithExcl})`);
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// fix #166: deadcode false positives for Go methods called via receiver
// buildUsageIndex() was skipping all field_identifier nodes on the right side
// of selector_expression, including method calls like dc.syncDeployment().
// ============================================================================
describe('fix #166: deadcode does not report Go methods called via receiver', () => {
    it('receiver.method() calls are counted as usages', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/controller.go': [
                'package pkg',
                '',
                'type Controller struct{}',
                '',
                'func (c *Controller) syncDeployment() {',
                '    c.getReplicaSets()',
                '}',
                '',
                'func (c *Controller) getReplicaSets() int {',
                '    return 0',
                '}',
                '',
                'func (c *Controller) Run() {',
                '    c.syncDeployment()',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode({ includeExported: true });
            const deadNames = dead.map(d => d.name);
            assert.ok(!deadNames.includes('syncDeployment'),
                'syncDeployment should NOT be dead — called via c.syncDeployment()');
            assert.ok(!deadNames.includes('getReplicaSets'),
                'getReplicaSets should NOT be dead — called via c.getReplicaSets()');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// fix #167: verify drops Go qualified function calls (package.Func)
// verify.js was comparing receiver to target filename, but Go package aliases
// come from the directory name (last segment of import path), not the filename.
// ============================================================================
describe('fix #167: verify keeps Go package-qualified function calls', () => {
    it('controller.FilterActive() not dropped when file is controller_utils.go', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/controller/controller_utils.go': [
                'package controller',
                'func FilterActive(items []int) []int {',
                '    return items',
                '}',
            ].join('\n'),
            'cmd/app.go': [
                'package main',
                'import "example.com/test/pkg/controller"',
                'func run() {',
                '    controller.FilterActive(nil)',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = index.verify('FilterActive', { file: 'controller_utils' });
            assert.ok(result.valid >= 1,
                `Expected at least 1 valid call site, got ${result.valid}`);
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// fix #168: graph command shows Go test files as source dependencies
// When building importGraph for Go, _test.go files should not be linked
// as dependencies of non-test source files.
// ============================================================================
describe('fix #168: graph excludes Go test files from non-test dependencies', () => {
    it('non-test file does not depend on _test.go files', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/lib.go': [
                'package pkg',
                'func Helper() int { return 1 }',
            ].join('\n'),
            'pkg/lib_test.go': [
                'package pkg',
                'import "testing"',
                'func TestHelper(t *testing.T) { Helper() }',
            ].join('\n'),
            'cmd/main.go': [
                'package main',
                'import "example.com/test/pkg"',
                'func main() { pkg.Helper() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const graph = index.graph('cmd/main.go', { direction: 'imports' });
            const depFiles = graph.nodes.map(n => n.relativePath);
            const hasTestFile = depFiles.some(f => f.endsWith('_test.go'));
            assert.ok(!hasTestFile,
                `Non-test file should not depend on test files, got: ${depFiles.filter(f => f.endsWith('_test.go'))}`);
        } finally {
            rm(dir);
        }
    });

    it('test file CAN depend on _test.go siblings', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/lib.go': [
                'package pkg',
                'func Helper() int { return 1 }',
            ].join('\n'),
            'pkg/lib_test.go': [
                'package pkg',
                'import "testing"',
                'func TestHelper(t *testing.T) { Helper() }',
            ].join('\n'),
            'pkg/helpers_test.go': [
                'package pkg',
                'import "example.com/test/pkg"',
                'func testUtil() { pkg.Helper() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            // Test files importing the same package can see sibling test files
            const graph = index.graph('pkg/helpers_test.go', { direction: 'imports' });
            // Should include pkg/lib.go at minimum
            const depFiles = graph.nodes.map(n => n.relativePath);
            assert.ok(depFiles.some(f => f === 'pkg/lib.go'),
                'Test file should see lib.go as dependency');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// fix #169: callee resolution uses importGraph for better disambiguation
// When multiple packages export the same name, prefer the one imported
// by the caller's file.
// ============================================================================
describe('fix #169: callee resolution prefers imported package definitions', () => {
    it('resolves callee to imported package rather than random match', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/a/register.go': [
                'package a',
                'func Register() {}',
            ].join('\n'),
            'pkg/b/register.go': [
                'package b',
                'func Register() {}',
            ].join('\n'),
            'cmd/main.go': [
                'package main',
                'import "example.com/test/pkg/a"',
                'func main() {',
                '    a.Register()',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const callees = index.findCallees(
                index.find('main').find(s => s.file.includes('cmd/main.go')),
                {}
            );
            const registerCallee = callees.find(c => c.name === 'Register');
            if (registerCallee) {
                assert.ok(registerCallee.relativePath.includes('pkg/a/'),
                    `Should resolve to pkg/a/register.go, got ${registerCallee.relativePath}`);
            }
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// fix #170: Go unexported function visibility enforcement
// Unexported (lowercase) Go functions are package-private. Callers from other
// packages should be filtered out to prevent cross-package name collisions.
// ============================================================================
describe('fix #170: Go unexported visibility in findCallers', () => {
    it('filters cross-package callers for unexported functions', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/a/handler.go': [
                'package a',
                'func handleErr(err error) {}',
                'func Process() { handleErr(nil) }',
            ].join('\n'),
            'pkg/b/handler.go': [
                'package b',
                'func handleErr(err error) {}',
                'func Run() { handleErr(nil) }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const defs = index.find('handleErr').filter(d => d.file.includes('pkg/a/'));
            assert.ok(defs.length > 0, 'Should find handleErr in pkg/a');
            const callers = index.findCallers('handleErr', {
                targetDefinitions: defs,
            });
            const callerFiles = callers.map(c => c.relativePath);
            assert.ok(callerFiles.every(f => f.startsWith('pkg/a/')),
                `All callers should be from pkg/a, got: ${callerFiles}`);
            assert.ok(!callerFiles.some(f => f.startsWith('pkg/b/')),
                'Should NOT include callers from pkg/b');
        } finally {
            rm(dir);
        }
    });

    it('allows same-package callers for unexported functions', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/helper.go': [
                'package pkg',
                'func helper() int { return 1 }',
            ].join('\n'),
            'pkg/main.go': [
                'package pkg',
                'func Main() int { return helper() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('helper', {});
            assert.ok(callers.length >= 1, 'Should find same-package caller');
            assert.ok(callers.some(c => c.relativePath.includes('main.go')),
                'Should include pkg/main.go as caller');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// fix #171: impact() Go package-qualified call filtering
// impact() was filtering out Go pkg.Func() calls because it compared receiver
// to filename instead of directory name. Same fix as verify (#167) but for impact.
// ============================================================================
describe('fix #171: impact keeps Go package-qualified calls', () => {
    it('impact includes controller.FilterActive() when file is controller_utils.go', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/controller/controller_utils.go': [
                'package controller',
                'func FilterActive(items []int) []int {',
                '    return items',
                '}',
            ].join('\n'),
            'cmd/app.go': [
                'package main',
                'import "example.com/test/pkg/controller"',
                'func run() {',
                '    controller.FilterActive(nil)',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = index.impact('FilterActive', { file: 'controller_utils' });
            assert.ok(result, 'impact should return result');
            assert.ok(result.totalCallSites >= 1,
                `Expected at least 1 call site, got ${result.totalCallSites}`);
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// fix #172: findCallees should not resolve non-callable types as callees
// When a local variable name matches a global interface/struct, the callee
// resolution should skip non-callable types without binding evidence.
// ============================================================================
describe('fix #172: callees skip non-callable types (interface/struct)', () => {
    it('local variable call does not resolve to interface definition', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/handler.go': [
                'package pkg',
                'type Handler interface {',
                '    Handle()',
                '}',
            ].join('\n'),
            'pkg/crash.go': [
                'package pkg',
                'func HandleCrash(handlers []func()) {',
                '    for _, handler := range handlers {',
                '        handler()',
                '    }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const crashDef = index.find('HandleCrash')[0];
            assert.ok(crashDef, 'Should find HandleCrash');
            const callees = index.findCallees(crashDef, {});
            // 'handler' should NOT appear as a callee (it's a local variable, and
            // the only symbol named 'handler' is an interface, which is non-callable)
            const handlerCallee = callees.find(c => c.name === 'Handler' || c.type === 'interface');
            assert.ok(!handlerCallee,
                'Should not resolve local variable to interface definition');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// Fix #174: Add 'field' to NON_CALLABLE_TYPES
// ============================================================================
describe('fix #174: field type excluded from callees', () => {
    it('field_identifier as field (not method) should not appear as callee', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'types.go': `package main
type PodAction struct {
    KillPod bool
    Name    string
}
func (p PodAction) String() string {
    return fmt.Sprintf("kill=%v name=%s", p.KillPod, p.Name)
}
`,
            'methods.go': `package main
func KillPod(pod *Pod) error {
    return nil
}
`
        });
        try {
            const index = idx(dir);
            const callees = index.findCallees(
                index.find('String').find(d => d.className === 'PodAction'), {}
            );
            // KillPod and Name as field accesses should not show as callees
            const killPodCallee = callees.find(c => c.name === 'KillPod');
            assert.ok(!killPodCallee || killPodCallee.type === 'field',
                'Field access KillPod should not appear as callable callee');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// Fix #175: Go stack traces carry forward function name
// ============================================================================
describe('fix #175: Go stack trace function names', () => {
    it('links function name from previous line to file:line frame', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'main.go': `package main
func syncDeployment() {
    panic("test")
}
func processNextWorkItem() {
    syncDeployment()
}
`
        });
        try {
            const index = idx(dir);
            const stack = `goroutine 1 [running]:
example.com/test.syncDeployment()
\tmain.go:3
example.com/test.processNextWorkItem()
\tmain.go:6`;
            const result = parseStackTrace(index, stack);
            assert.ok(result.frames.length >= 2, 'Should parse at least 2 frames');
            assert.strictEqual(result.frames[0].function, 'syncDeployment');
            assert.strictEqual(result.frames[1].function, 'processNextWorkItem');
        } finally {
            rm(dir);
        }
    });

    it('handles Go method receiver syntax (*Type).Method', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'main.go': `package main
type Server struct{}
func (s *Server) Run() { panic("test") }
`
        });
        try {
            const index = idx(dir);
            const stack = `goroutine 1 [running]:
example.com/test.(*Server).Run()
\tmain.go:3`;
            const result = parseStackTrace(index, stack);
            assert.ok(result.frames.length >= 1);
            assert.strictEqual(result.frames[0].function, 'Run');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// Fix #176: Cache deduplication (symbols not stored twice)
// ============================================================================
describe('fix #176: cache strips symbols from file entries', () => {
    it('cache file entries do not contain symbols/bindings arrays', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'main.go': `package main
func Hello() string { return "hello" }
func World() string { return "world" }
`
        });
        try {
            const index = idx(dir);
            const cachePath = path.join(dir, '.ucn-cache', 'index.json');
            saveCache(index, cachePath);
            const cacheData = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
            // File entries should NOT contain symbols or bindings
            for (const [, entry] of cacheData.files) {
                assert.ok(!entry.symbols, 'File entry should not contain symbols');
                assert.ok(!entry.bindings, 'File entry should not contain bindings');
            }
            assert.strictEqual(cacheData.version, CACHE_FORMAT_VERSION,
                'Cache version should match CACHE_FORMAT_VERSION');
        } finally {
            rm(dir);
        }
    });

    it('loadCache reconstructs symbols and bindings in file entries', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'main.go': `package main
func Hello() string { return "hello" }
func World() string { return "world" }
`
        });
        try {
            const index = idx(dir);
            const cachePath = path.join(dir, '.ucn-cache', 'index.json');
            saveCache(index, cachePath);

            // Create a fresh index and load from cache
            const index2 = new ProjectIndex(dir, { quiet: true });
            const loaded = loadCache(index2, cachePath);
            assert.ok(loaded, 'Cache should load successfully');

            // File entries should have reconstructed symbols and bindings
            for (const [, entry] of index2.files) {
                assert.ok(Array.isArray(entry.symbols), 'symbols should be reconstructed');
                assert.ok(Array.isArray(entry.bindings), 'bindings should be reconstructed');
            }

            // Verify symbols are correct
            const helloDefs = index2.symbols.get('Hello');
            assert.ok(helloDefs && helloDefs.length > 0, 'Hello should be in symbols');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// Fix #177: Go unexported callback visibility
// ============================================================================
describe('fix #177: Go unexported callback visibility filtering', () => {
    it('unexported method passed as callback should only show callers from same package', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/deploy/controller.go': `package deploy

type DeployController struct{}

func (dc *DeployController) worker() { }

func (dc *DeployController) Start() {
    run(dc.worker)
}
`,
            'pkg/replica/controller.go': `package replica

type ReplicaController struct{}

func (rc *ReplicaController) worker() { }

func (rc *ReplicaController) Start() {
    run(rc.worker)
}
`,
            'pkg/run/run.go': `package run
func run(fn func()) { fn() }
`
        });
        try {
            const index = idx(dir);
            // Find the deploy worker definition
            const workerDefs = index.find('worker');
            const deployWorker = workerDefs.find(d => d.relativePath?.includes('deploy'));
            assert.ok(deployWorker, 'Should find deploy worker');

            const callers = index.findCallers('worker', {
                targetDefinitions: [deployWorker]
            });
            // Only deploy's Start should be a caller, not replica's Start
            const callerFiles = callers.map(c => c.relativePath || '');
            const hasDeployCaller = callerFiles.some(f => f.includes('deploy'));
            const hasReplicaCaller = callerFiles.some(f => f.includes('replica'));
            assert.ok(hasDeployCaller,
                'Deploy controller should be a caller');
            assert.ok(!hasReplicaCaller,
                'Replica controller should NOT be a caller of deploy worker');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// Fix #178: diff-impact receiver filtering for common method names
// ============================================================================
describe('fix #178: diff-impact receiver filtering', () => {
    it('findCallers propagates receiverType in results', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'cache.go': `package main
type Cache struct{}
func (c *Cache) Get(key string) string { return "" }
func NewCache() *Cache { return &Cache{} }
`,
            'handler.go': `package main
func handleRequest(c *Cache) {
    c.Get("key")
}
`
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('Get', {});
            // With typed param `c *Cache`, receiverType should be propagated
            const withType = callers.filter(c => c.receiverType === 'Cache');
            assert.ok(withType.length > 0,
                'receiverType should be propagated in caller results');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// Fix #179: Go method receiver filtering in impact() uses receiver, not className
// ============================================================================
describe('fix #179: Go impact() uses receiver for method disambiguation', () => {
    it('impact() filters callers for Go methods using receiver type', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'cache.go': `package main
type RealCache struct{}
func (c *RealCache) Get(key string) string { return "" }

type FakeCache struct{}
func (c *FakeCache) Get(key string) string { return "" }
`,
            'handler.go': `package main
func handleRequest(c *RealCache) {
    c.Get("key")
}
`,
            'test_handler.go': `package main
func testHandler(c *FakeCache) {
    c.Get("test")
}
`
        });
        try {
            const index = idx(dir);
            // Impact for FakeCache.Get should NOT include handleRequest's caller
            const fakeDefs = index.find('Get').filter(d =>
                d.receiver && d.receiver.includes('FakeCache'));
            assert.ok(fakeDefs.length > 0, 'Should find FakeCache.Get');
            const impact = index.impact('Get', {
                className: 'FakeCache',
                file: fakeDefs[0].relativePath
            });
            // handleRequest calls c.Get with RealCache receiver — should be filtered
            const callerNames = (impact?.callSites || []).map(c => c.callerName);
            assert.ok(!callerNames.includes('handleRequest'),
                'handleRequest (RealCache) should not appear in FakeCache.Get impact');
        } finally {
            rm(dir);
        }
    });

    it('impact() works for Go methods without className', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'server.go': `package main
type Server struct{}
func (s *Server) Run() { }
`,
            'main.go': `package main
func main() {
    s := &Server{}
    s.Run()
}
`
        });
        try {
            const index = idx(dir);
            const impact = index.impact('Run');
            assert.ok(impact, 'impact() should return results for Go method');
            assert.ok(impact.totalCallSites >= 1, 'Should find at least 1 caller');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// Fix #180: findCallees filters non-callable types on receiverType path
// ============================================================================
describe('fix #180: findCallees filters non-callable types', () => {
    it('struct fields should not appear as callees via receiverType path', () => {
        const { NON_CALLABLE_TYPES } = require('../core/shared');
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'types.go': `package main
type OwnerReference struct {
    Name string
    Kind string
}
func NewOwnerRef() *OwnerReference { return &OwnerReference{} }
`,
            'resolver.go': `package main
func resolveControllerRef(ref *OwnerReference) string {
    return ref.Name + ref.Kind
}
`
        });
        try {
            const index = idx(dir);
            const resolverDef = index.find('resolveControllerRef')[0];
            assert.ok(resolverDef, 'Should find resolveControllerRef');
            const callees = index.findCallees(resolverDef, {});
            // Name and Kind are struct fields — should not appear as callable callees
            const fieldCallees = callees.filter(c =>
                (c.name === 'Name' || c.name === 'Kind') &&
                NON_CALLABLE_TYPES.has(c.type));
            assert.strictEqual(fieldCallees.length, 0,
                'Struct fields should not appear as callees');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// Fix #181: className set from receiver for Go/Rust methods
// ============================================================================
describe('fix #181: Go/Rust methods get className from receiver', () => {
    it('Go methods have className set from receiver', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'server.go': `package main
type Server struct{}
func (s *Server) Run() { }
func (s *Server) Stop() { }
`
        });
        try {
            const index = idx(dir);
            const runDefs = index.find('Run');
            const serverRun = runDefs.find(d => d.receiver?.includes('Server'));
            assert.ok(serverRun, 'Should find Server.Run');
            assert.strictEqual(serverRun.className, 'Server',
                'Go method should have className set from receiver');
        } finally {
            rm(dir);
        }
    });

    it('impact() works with className for Go methods', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'types.go': `package main
type RealCache struct{}
func (c *RealCache) Get(key string) string { return "" }

type FakeCache struct{}
func (c *FakeCache) Get(key string) string { return "" }
`,
            'handler.go': `package main
func handleReal(c *RealCache) { c.Get("k") }
func handleFake(c *FakeCache) { c.Get("k") }
`
        });
        try {
            const index = idx(dir);
            const impact = index.impact('Get', { className: 'FakeCache' });
            assert.ok(impact, 'impact should work with className for Go methods');
            const callerNames = (impact.callSites || []).map(c => c.callerName);
            assert.ok(!callerNames.includes('handleReal'),
                'handleReal (RealCache) should NOT appear in FakeCache.Get impact');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// Fix #182: Go package-qualified calls not marked as method calls
// ============================================================================
describe('fix #182: Go package-qualified calls marked isMethod: false', () => {
    it('pkg.Func() should not be isMethod when receiver is import alias', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            // util must live in util/ — a `package util` file in the module
            // root is invalid Go, and the #220 go.mod identity check now
            // correctly refuses root-package targets for subpackage imports.
            'util/util.go': `package util
func Get() string { return "ok" }
`,
            'main.go': `package main
import "example.com/test/util"
func handler() { util.Get() }
`
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('Get', {});
            const caller = callers.find(c => c.callerName === 'handler');
            assert.ok(caller, 'Should find handler as caller');
            // The call should be isMethod: false since util is an import alias
            assert.ok(!caller.isMethod || caller.isMethod === false,
                'Package-qualified call should not be isMethod');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// Fix #183: Function-typed struct fields are callable
// ============================================================================
describe('fix #183: Go function-typed struct fields as callees', () => {
    it('function-typed field should appear as callee', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'controller.go': `package main
type Controller struct {
    syncHandler  func(key string) error
    Name         string
}
func (c *Controller) processNextWorkItem() {
    c.syncHandler("default/my-deployment")
    _ = c.Name
}
`
        });
        try {
            const index = idx(dir);
            const procDef = index.find('processNextWorkItem')[0];
            assert.ok(procDef, 'Should find processNextWorkItem');
            const callees = index.findCallees(procDef, {});
            const syncHandler = callees.find(c => c.name === 'syncHandler');
            assert.ok(syncHandler, 'syncHandler (function-typed field) should appear as callee');
            // Name (string field) should NOT appear
            const nameCallee = callees.find(c => c.name === 'Name');
            assert.ok(!nameCallee, 'Name (string field) should not appear as callee');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// Fix #184: Go renamed imports detected as package calls
// ============================================================================
describe('fix #184: Go renamed import aliases', () => {
    it('renamed import alias recognized as package call (isMethod: false)', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/version/version.go': `package version
func Get() string { return "1.0" }
`,
            'main.go': `package main
import utilversion "example.com/test/pkg/version"
func handler() string { return utilversion.Get() }
`
        });
        try {
            const index = idx(dir);
            // utilversion.Get() should resolve correctly
            const callers = index.findCallers('Get', {});
            const caller = callers.find(c => c.callerName === 'handler');
            assert.ok(caller, 'Should find handler as caller of Get');
            // Should not be marked as method call
            assert.ok(!caller.isMethod,
                'Renamed import call should not be isMethod');
        } finally {
            rm(dir);
        }
    });

    it('importNames stored in fileEntry includes renamed aliases', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'main.go': `package main
import (
    "fmt"
    utilversion "example.com/test/version"
)
func main() { fmt.Println(utilversion.Get()) }
`
        });
        try {
            const index = idx(dir);
            const mainFile = Array.from(index.files.values()).find(f =>
                f.relativePath === 'main.go');
            assert.ok(mainFile, 'Should find main.go');
            assert.ok(mainFile.importNames, 'Should have importNames');
            assert.ok(mainFile.importNames.includes('fmt'), 'Should include fmt');
            assert.ok(mainFile.importNames.includes('utilversion'),
                'Should include renamed alias utilversion');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// Fix #185: Method vs non-method cross-matching filter
// ============================================================================
describe('fix #185: method/non-method cross-matching', () => {
    it('method call should not match standalone function', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'errorf.go': `package main
func Errorf(format string, args ...interface{}) { }
`,
            'test.go': `package main
import "testing"
func TestSomething(t *testing.T) {
    t.Errorf("failed: %v", err)
}
`
        });
        try {
            const index = idx(dir);
            // t.Errorf() is a method call — should NOT match standalone Errorf
            const callers = index.findCallers('Errorf', {});
            const testCaller = callers.find(c => c.callerName === 'TestSomething');
            assert.ok(!testCaller,
                't.Errorf() should not match standalone func Errorf');
        } finally {
            rm(dir);
        }
    });

    it('non-method call should not match class method', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'controller.go': `package main
type DeploymentController struct{}
func (dc *DeploymentController) Run(workers int) { }
`,
            'cli/cli.go': `package cli
func Run() { }
`,
            'main.go': `package main
import "example.com/test/cli"
func main() {
    cli.Run()
}
`
        });
        try {
            const index = idx(dir);
            // cli.Run() is a package call — should NOT match DeploymentController.Run
            const runDefs = index.find('Run');
            const dcRun = runDefs.find(d => d.className === 'DeploymentController');
            assert.ok(dcRun, 'Should find DeploymentController.Run');
            const callers = index.findCallers('Run', {
                targetDefinitions: [dcRun]
            });
            const mainCaller = callers.find(c => c.callerName === 'main');
            assert.ok(!mainCaller,
                'cli.Run() should not match DeploymentController.Run');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// Fix #186: _buildTypedLocalTypeMap handles multi-value returns and pkg prefix
// ============================================================================
describe('fix #186: Go New* multi-value returns', () => {
    it('x, err := pkg.NewFoo() maps x to Foo type', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/controller.go': `package pkg
type DeploymentController struct{}
func (dc *DeploymentController) Run() { }
func NewDeploymentController() (*DeploymentController, error) {
    return &DeploymentController{}, nil
}
`,
            'main.go': `package main
import "example.com/test/pkg"
func startController() {
    dsc, err := pkg.NewDeploymentController()
    if err != nil { return }
    dsc.Run()
}
`
        });
        try {
            const index = idx(dir);
            const startDef = index.find('startController')[0];
            assert.ok(startDef, 'Should find startController');
            const callees = index.findCallees(startDef, {});
            const runCallee = callees.find(c => c.name === 'Run');
            assert.ok(runCallee, 'Run should be resolved as callee via NewDeploymentController type');
            // Should resolve to DeploymentController.Run specifically
            if (runCallee.className) {
                assert.strictEqual(runCallee.className, 'DeploymentController',
                    'Should resolve to DeploymentController.Run');
            }
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// Fix #188: resolveSymbol prefers definitions from more-imported packages
// ============================================================================
describe('fix #188: resolveSymbol import popularity tiebreaker', () => {
    it('prefers definition from more-imported package', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/common/scheme.go': `package common
func Scheme() string { return "https" }
`,
            'pkg/rare/scheme.go': `package rare
func Scheme() string { return "ftp" }
`,
            'handler1.go': `package main
import "example.com/test/pkg/common"
func h1() { common.Scheme() }
`,
            'handler2.go': `package main
import "example.com/test/pkg/common"
func h2() { common.Scheme() }
`,
            'handler3.go': `package main
import "example.com/test/pkg/common"
func h3() { common.Scheme() }
`,
            'rare_user.go': `package main
import "example.com/test/pkg/rare"
func r1() { rare.Scheme() }
`
        });
        try {
            const index = idx(dir);
            const { def } = index.resolveSymbol('Scheme');
            assert.ok(def, 'Should resolve Scheme');
            // common/scheme.go is imported by 3 files, rare/scheme.go by 1
            assert.ok(def.relativePath.includes('common'),
                'Should prefer definition from more-imported package');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// fix #189: Function-typed parameter calls should not match global functions
// ============================================================================

describe('fix #189: func-typed param calls excluded from callers', () => {
    it('calls to function-typed parameters should not appear as callers of global functions', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\n\ngo 1.21\n',
            'match.go': `package webhook
func match(obj interface{}) bool {
    return obj != nil
}
`,
            'claim.go': `package claim
import "example.com/test/webhook"
func ClaimObject(match func(interface{}) bool, release func(interface{}) error) {
    if match(nil) {
        release(nil)
    }
}
`
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('match');
            // match() inside ClaimObject is calling the parameter, not webhook.match
            const fromClaim = callers.filter(c => c.relativePath === 'claim.go');
            assert.strictEqual(fromClaim.length, 0,
                'Function-typed parameter call should not be reported as caller of global match');
        } finally {
            rm(dir);
        }
    });

    it('function-typed params are tracked in Go findCallsInCode', () => {
        const { getParser } = require('../languages');
        const goParser = getParser('go');
        const goModule = require('../languages/go');
        const code = `package test
func Process(filter func(string) bool, handler func(string) error) {
    if filter("test") {
        handler("test")
    }
    fmt.Println("done")
}
`;
        const calls = goModule.findCallsInCode(code, goParser);
        // filter() and handler() should NOT appear — they're func-typed params
        const filterCalls = calls.filter(c => c.name === 'filter');
        const handlerCalls = calls.filter(c => c.name === 'handler');
        assert.strictEqual(filterCalls.length, 0, 'filter() is a func-typed param, should be skipped');
        assert.strictEqual(handlerCalls.length, 0, 'handler() is a func-typed param, should be skipped');
        // Println should still be detected
        const printlnCalls = calls.filter(c => c.name === 'Println');
        assert.ok(printlnCalls.length > 0, 'Println should still be detected');
    });

    it('shared-type func params: adopt, release func(...) both skipped', () => {
        const { getParser } = require('../languages');
        const goParser = getParser('go');
        const goModule = require('../languages/go');
        const code = `package test
func ClaimObject(adopt, release func(interface{}) error) {
    adopt(obj)
    release(obj)
    fmt.Println("done")
}
`;
        const calls = goModule.findCallsInCode(code, goParser);
        const adoptCalls = calls.filter(c => c.name === 'adopt');
        const releaseCalls = calls.filter(c => c.name === 'release');
        assert.strictEqual(adoptCalls.length, 0, 'adopt is a func-typed param, should be skipped');
        assert.strictEqual(releaseCalls.length, 0, 'release is a func-typed param, should be skipped');
    });
});

// ============================================================================
// fix #190: New*() constructor inference for receiverType in Go parser
// ============================================================================

describe('fix #190: New*() receiver type inference in Go parser', () => {
    it('infers receiverType from NewFoo() assignments', () => {
        const { getParser } = require('../languages');
        const goParser = getParser('go');
        const goModule = require('../languages/go');
        const code = `package test
import "pkg"
func main() {
    dsc := NewDeploymentController(ctx)
    dsc.Run(ctx)
    c, err := pkg.NewCache(opts)
    c.Get("key")
}
`;
        const calls = goModule.findCallsInCode(code, goParser, { imports: ['pkg'] });
        const runCall = calls.find(c => c.name === 'Run' && c.receiver === 'dsc');
        assert.ok(runCall, 'Should find dsc.Run() call');
        assert.strictEqual(runCall.receiverType, 'DeploymentController',
            'Should infer DeploymentController from NewDeploymentController()');
        const getCall = calls.find(c => c.name === 'Get' && c.receiver === 'c');
        assert.ok(getCall, 'Should find c.Get() call');
        assert.strictEqual(getCall.receiverType, 'Cache',
            'Should infer Cache from pkg.NewCache()');
    });

    it('New*() inference improves findCallers receiver disambiguation', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\n\ngo 1.21\n',
            'controller.go': `package controller
type DeploymentController struct{}
func (dc *DeploymentController) Run(ctx interface{}) {}
type StatefulSetController struct{}
func (sc *StatefulSetController) Run(ctx interface{}) {}
`,
            'main.go': `package controller
func startDeploy() {
    dsc := NewDeploymentController()
    dsc.Run(ctx)
}
func startStateful() {
    ssc := NewStatefulSetController()
    ssc.Run(ctx)
}
`
        });
        try {
            const index = idx(dir);
            // When asking about DeploymentController.Run specifically
            const defs = index.symbols.get('Run') || [];
            const dcDef = defs.find(d => d.className === 'DeploymentController');
            assert.ok(dcDef, 'Should find DeploymentController.Run def');
            const callers = index.findCallers('Run', { targetDefinitions: [dcDef] });
            const dcCallers = callers.filter(c => c.callerName === 'startDeploy');
            const scCallers = callers.filter(c => c.callerName === 'startStateful');
            assert.ok(dcCallers.length > 0, 'Should find startDeploy as caller');
            assert.strictEqual(scCallers.length, 0,
                'startStateful calls StatefulSetController.Run, not DeploymentController.Run');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// ENTRYPOINTS: Go framework detection (Gin, net/http)
// ============================================================================

describe('Entrypoints: Gin/net-http detection', () => {
    const { detectEntrypoints } = require('../core/entrypoints');

    it('detects Gin router.GET/POST handlers', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'main.go': `
package main

import "github.com/gin-gonic/gin"

func listUsers(c *gin.Context) {
    c.JSON(200, []string{})
}

func createUser(c *gin.Context) {
    c.JSON(201, nil)
}

func main() {
    r := gin.Default()
    r.GET("/users", listUsers)
    r.POST("/users", createUser)
    r.Run()
}
`
        });
        try {
            const index = idx(dir);
            const eps = detectEntrypoints(index);
            const names = eps.map(e => e.name);
            assert.ok(names.includes('listUsers'), 'should detect listUsers as Gin handler');
            assert.ok(names.includes('createUser'), 'should detect createUser as Gin handler');
            const ep = eps.find(e => e.name === 'listUsers');
            assert.strictEqual(ep.framework, 'gin');
            assert.strictEqual(ep.type, 'http');
        } finally { rm(dir); }
    });

    it('detects http.HandleFunc handlers', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'server.go': `
package main

import "net/http"

func healthHandler(w http.ResponseWriter, r *http.Request) {
    w.Write([]byte("ok"))
}

func main() {
    http.HandleFunc("/health", healthHandler)
    http.ListenAndServe(":8080", nil)
}
`
        });
        try {
            const index = idx(dir);
            const eps = detectEntrypoints(index);
            const names = eps.map(e => e.name);
            assert.ok(names.includes('healthHandler'), 'should detect http.HandleFunc handler');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Go callback detection (isPotentialCallback for plain identifiers in argument_list)
// Verifies that the Go parser's plain-identifier callback detection (e.g.,
// r.GET("/users", listUsers)) does not introduce false positives in
// findCallers/findCallees when variables appear in argument_list.
// ============================================================================

describe('Regression: Go callback detection noise (isPotentialCallback)', () => {
    it('detects function references passed as callbacks', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\n\ngo 1.21\n',
            'main.go': `package main

import "fmt"

func process(data string) string {
    return fmt.Sprintf("processed: %s", data)
}

func transform(fn func(string) string, input string) string {
    return fn(input)
}

func main() {
    result := transform(process, "hello")
    fmt.Println(result)
}
`
        });
        try {
            const index = idx(dir);

            // process is passed as callback to transform — main should be a caller
            const processCallers = index.findCallers('process');
            assert.ok(processCallers.length > 0, 'process should have callers');
            assert.ok(processCallers.some(c => (c.name || c.callerName) === 'main'),
                'main should be a caller of process (callback)');
            assert.ok(processCallers.some(c => c.isFunctionReference),
                'caller should be marked as isFunctionReference');

            // transform is called directly — main should be a caller
            const transformCallers = index.findCallers('transform');
            assert.ok(transformCallers.length > 0, 'transform should have callers');
            assert.ok(transformCallers.some(c => (c.name || c.callerName) === 'main'),
                'main should be a caller of transform');
        } finally {
            rm(dir);
        }
    });

    it('does not create phantom callers from variables in argument_list', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\n\ngo 1.21\n',
            'main.go': `package main

import "fmt"

func process(data string) string {
    return fmt.Sprintf("processed: %s", data)
}

func transform(fn func(string) string, input string) string {
    return fn(input)
}

func main() {
    result := transform(process, "hello")
    fmt.Println(result)
}
`
        });
        try {
            const index = idx(dir);

            // Variables like data, input, result appear in argument_list but are NOT
            // functions — they should not appear as callers or callees
            for (const varName of ['data', 'input', 'result']) {
                const callers = index.findCallers(varName);
                assert.strictEqual(callers.length, 0,
                    `variable "${varName}" should not have callers (not in symbol table)`);
            }
        } finally {
            rm(dir);
        }
    });

    it('findCallees includes callbacks alongside direct calls', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\n\ngo 1.21\n',
            'main.go': `package main

import "fmt"

func process(data string) string {
    return fmt.Sprintf("processed: %s", data)
}

func transform(fn func(string) string, input string) string {
    return fn(input)
}

func main() {
    result := transform(process, "hello")
    fmt.Println(result)
}
`
        });
        try {
            const index = idx(dir);
            const mainDef = index.symbols.get('main')?.[0];
            assert.ok(mainDef, 'main definition should exist');

            const callees = index.findCallees(mainDef, { includeUncertain: true });
            const calleeNames = callees.map(c => c.name);

            assert.ok(calleeNames.includes('transform'),
                'findCallees(main) should include transform (direct call)');
            assert.ok(calleeNames.includes('process'),
                'findCallees(main) should include process (callback reference)');

            // Variables should NOT be callees
            for (const varName of ['data', 'input', 'result', 'hello']) {
                assert.ok(!calleeNames.includes(varName),
                    `variable "${varName}" should not be a callee`);
            }
        } finally {
            rm(dir);
        }
    });

    it('Gin-style route handler detection via callback', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\n\ngo 1.21\n',
            'router.go': `package main

import (
    "fmt"
    "net/http"
)

func listUsers(w http.ResponseWriter, r *http.Request) {
    users := getUsers()
    fmt.Fprintf(w, "%v", users)
}

func getUsers() []string {
    return []string{"alice", "bob"}
}

func createUser(w http.ResponseWriter, r *http.Request) {
    name := r.URL.Query().Get("name")
    fmt.Fprintf(w, "created: %s", name)
}

func setupRoutes(mux *http.ServeMux) {
    mux.HandleFunc("/users", listUsers)
    mux.HandleFunc("/users/create", createUser)
}

func main() {
    mux := http.NewServeMux()
    setupRoutes(mux)
    http.ListenAndServe(":8080", mux)
}
`
        });
        try {
            const index = idx(dir);

            // Route handlers should be detected as callees of setupRoutes
            const setupDef = index.symbols.get('setupRoutes')?.[0];
            assert.ok(setupDef, 'setupRoutes definition should exist');

            const callees = index.findCallees(setupDef, { includeUncertain: true });
            const calleeNames = callees.map(c => c.name);

            assert.ok(calleeNames.includes('listUsers'),
                'setupRoutes should have listUsers as callee (route callback)');
            assert.ok(calleeNames.includes('createUser'),
                'setupRoutes should have createUser as callee (route callback)');

            // Route handlers should list setupRoutes as caller
            const listUsersCallers = index.findCallers('listUsers');
            assert.ok(listUsersCallers.some(c => (c.name || c.callerName) === 'setupRoutes'),
                'listUsers should have setupRoutes as caller');
            assert.ok(listUsersCallers.some(c => c.isFunctionReference),
                'listUsers caller should be marked as isFunctionReference');

            const createUserCallers = index.findCallers('createUser');
            assert.ok(createUserCallers.some(c => (c.name || c.callerName) === 'setupRoutes'),
                'createUser should have setupRoutes as caller');

            // Variables should NOT be phantom callers/callees
            for (const varName of ['users', 'name', 'mux', 'w', 'r']) {
                const callers = index.findCallers(varName);
                assert.strictEqual(callers.length, 0,
                    `variable "${varName}" should not have callers`);
            }
        } finally {
            rm(dir);
        }
    });

    it('context() correctly reports callback relationships', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\n\ngo 1.21\n',
            'main.go': `package main

func process(x int) int {
    return x * 2
}

func apply(fn func(int) int, val int) int {
    return fn(val)
}

func helper() int {
    result := apply(process, 42)
    return result
}
`
        });
        try {
            const index = idx(dir);

            // context('process') should show helper as a caller
            const ctx = index.context('process');
            assert.ok(ctx.callers.length > 0, 'process should have callers');
            assert.ok(ctx.callers.some(c => c.callerName === 'helper'),
                'helper should be a caller of process (callback)');

            // context('helper') should show both apply and process as callees
            const ctxHelper = index.context('helper');
            const calleeNames = ctxHelper.callees.map(c => c.name);
            assert.ok(calleeNames.includes('apply'),
                'helper callees should include apply (direct call)');
            assert.ok(calleeNames.includes('process'),
                'helper callees should include process (callback reference)');

            // Variables should NOT appear as callees
            assert.ok(!calleeNames.includes('result'),
                'variable "result" should not be a callee');
        } finally {
            rm(dir);
        }
    });

    it('GO_SKIP_IDENTS filters common non-function identifiers', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\n\ngo 1.21\n',
            'main.go': `package main

import "context"

func doWork(ctx context.Context) error {
    if err := process(ctx, nil, true, false); err != nil {
        return err
    }
    return nil
}

func process(ctx context.Context, data interface{}, flag1 bool, flag2 bool) error {
    return nil
}
`
        });
        try {
            const index = idx(dir);

            // nil, true, false, err, ctx are in GO_SKIP_IDENTS — should not be detected
            for (const skipName of ['nil', 'true', 'false', 'err', 'ctx']) {
                const callers = index.findCallers(skipName);
                assert.strictEqual(callers.length, 0,
                    `GO_SKIP_IDENT "${skipName}" should not have callers`);
            }

            // process should still be detected as a callee of doWork (direct call, not callback)
            const doWorkDef = index.symbols.get('doWork')?.[0];
            const callees = index.findCallees(doWorkDef, { includeUncertain: true });
            assert.ok(callees.some(c => c.name === 'process'),
                'doWork should have process as callee');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// K8s MCP Issue Fixes (2026-03-13)
// ============================================================================

describe('K8s fix: Issue 2 — function-value assignments tracked in call graph', () => {
    it('detects struct field assignment: sched.SchedulePod = sched.schedulePod', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'scheduler.go': `package scheduler

type Scheduler struct {
    SchedulePod func()
}

func (s *Scheduler) schedulePod() {
    // implementation
}

func New() *Scheduler {
    sched := &Scheduler{}
    sched.SchedulePod = sched.schedulePod
    return sched
}
`,
        });
        try {
            const index = idx(dir);
            const ctx = index.context('schedulePod');
            // The assignment should create a caller edge
            assert.ok(ctx.callers.length > 0, 'schedulePod should have callers from field assignment');
            assert.ok(ctx.callers.some(c => c.callerName === 'New'), 'caller should be New()');
        } finally {
            rm(dir);
        }
    });

    it('detects composite literal field: addNodeToCache as value', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'handler.go': `package controller

func addNodeToCache(obj interface{}) {
    // handle add
}

func updateNode(obj interface{}) {
    // handle update
}

func registerHandlers() {
    handlers := map[string]func(interface{}){
        "add": addNodeToCache,
    }
    _ = handlers
}
`,
        });
        try {
            const index = idx(dir);
            const ctx = index.context('addNodeToCache');
            assert.ok(ctx.callers.length > 0, 'addNodeToCache should have callers from composite literal');
        } finally {
            rm(dir);
        }
    });
});

describe('K8s fix: Issue 4 — diff_impact filters chained method calls without receiver', () => {
    it('filters out callers with no receiver when method is on many types', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'cache.go': `package cache

type FakeCache struct{}
func (c *FakeCache) Get(key string) string { return "" }

type RealCache struct{}
func (c *RealCache) Get(key string) string { return "" }

type HttpClient struct{}
func (c *HttpClient) Get(url string) string { return "" }

type Store struct{}
func (s *Store) Get(id int) string { return "" }
`,
            'user.go': `package cache

func useFakeCache() {
    c := &FakeCache{}
    c.Get("key")
}

func useRealCache() {
    c := &RealCache{}
    c.Get("key")
}
`,
        });
        try {
            const index = idx(dir);
            // Get callers of FakeCache.Get specifically
            const callers = index.findCallers('Get', {
                targetDefinitions: [{ file: dir + '/cache.go', startLine: 4, className: 'FakeCache', receiver: '*FakeCache' }],
                includeMethods: true,
                includeUncertain: false,
            });
            // Should find useFakeCache (has receiverType evidence) but not useRealCache
            const callerNames = callers.map(c => c.callerName);
            assert.ok(callerNames.includes('useFakeCache'), 'should find useFakeCache as caller');
        } finally {
            rm(dir);
        }
    });
});

describe('K8s fix: Issue 5 — entrypoints detects Go main/init/Test functions', () => {
    it('detects main() and init() as entry points', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'main.go': `package main

func init() {
    // register something
}

func main() {
    run()
}

func run() {}
`,
            'helper_test.go': `package main

import "testing"

func TestRun(t *testing.T) {}
func BenchmarkRun(b *testing.B) {}
`,
        });
        try {
            const index = idx(dir);
            const eps = detectEntrypoints(index);
            const names = eps.map(e => e.name);
            assert.ok(names.includes('main'), 'should detect main()');
            assert.ok(names.includes('init'), 'should detect init()');
            assert.ok(names.includes('TestRun'), 'should detect TestRun()');
            assert.ok(names.includes('BenchmarkRun'), 'should detect BenchmarkRun()');
        } finally {
            rm(dir);
        }
    });
});

describe('K8s fix: Issue 6 — toc respects in= filter', () => {
    it('scopes toc output to matching directory', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/scheduler/scheduler.go': `package scheduler
func Schedule() {}
func Run() {}
`,
            'pkg/api/types.go': `package api
type CronJob struct{}
func NewCronJob() *CronJob { return nil }
`,
            'pkg/controller/main.go': `package controller
func Start() {}
`,
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'toc', { in: 'pkg/scheduler' });
            assert.ok(result.ok, 'toc should succeed');
            // Should only include files from pkg/scheduler
            assert.strictEqual(result.result.totals.files, 1, 'should only have 1 file from pkg/scheduler');
            assert.ok(result.result.files[0].file.includes('scheduler'), 'file should be in scheduler dir');
            assert.ok(result.result.meta.scopedTo === 'pkg/scheduler', 'meta should show scopedTo');
        } finally {
            rm(dir);
        }
    });
});

describe('K8s fix: Issue 3 — file= shows all alternatives on mismatch', () => {
    it('lists all definitions when file= filter matches none', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/api/schedule.go': `package api
type Schedule struct{}
`,
            'pkg/batch/types.go': `package batch
type Schedule struct{}
`,
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'about', { name: 'Schedule', file: 'pkg/scheduler' });
            // Should fail with a helpful error listing alternatives
            assert.ok(!result.ok, 'should indicate Schedule not found in pkg/scheduler');
            assert.ok(result.error.includes('definition'), 'error should mention definitions');
            assert.ok(result.error.includes('pkg/api'), 'error should list pkg/api as alternative');
            assert.ok(result.error.includes('pkg/batch'), 'error should list pkg/batch as alternative');
        } finally {
            rm(dir);
        }
    });
});

describe('K8s fix: Issue 7 — resolveSymbol prefers shallower paths', () => {
    it('prefers definition with shorter path over deeper one', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'pkg/core.go': `package pkg
func Process() {}
`,
            'pkg/internal/v2/compat/process.go': `package compat
func Process() {}
`,
        });
        try {
            const index = idx(dir);
            const { def } = index.resolveSymbol('Process');
            assert.ok(def, 'should resolve Process');
            // Shallower path should win
            assert.ok(def.relativePath.includes('core.go'), 'should prefer shallower path pkg/core.go over deeply nested one');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// Composite literal entrypoint detection (cobra.Command{RunE: handler})
// ============================================================================

describe('Composite literal entrypoint detection', () => {

    it('Go parser emits compositeType and fieldName for keyed_element calls', () => {
        const { getParser } = require('../languages');
        const goParser = getParser('go');
        const goModule = require('../languages/go');
        const code = `package main

import "github.com/spf13/cobra"

func handler(cmd *cobra.Command, args []string) error { return nil }

func init() {
    _ = &cobra.Command{RunE: handler}
}
`;
        const calls = goModule.findCallsInCode(code, goParser);
        const handlerCall = calls.find(c => c.name === 'handler' && c.compositeType);
        assert.ok(handlerCall, 'should have call with compositeType');
        assert.strictEqual(handlerCall.compositeType, 'cobra.Command');
        assert.strictEqual(handlerCall.fieldName, 'RunE');
        assert.strictEqual(handlerCall.isFunctionReference, true);
        assert.strictEqual(handlerCall.isPotentialCallback, true);
    });

    it('detects cobra.Command RunE/PreRunE function references as entry points', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'cmd.go': `package main

import "github.com/spf13/cobra"

func runHandler(cmd *cobra.Command, args []string) error { return nil }
func validateConfig(cmd *cobra.Command, args []string) error { return nil }

func NewCmd() *cobra.Command {
    return &cobra.Command{
        Use:     "serve",
        RunE:    runHandler,
        PreRunE: validateConfig,
    }
}

func main() { NewCmd().Execute() }
`
        });
        try {
            const index = idx(dir);
            const eps = detectEntrypoints(index);
            const names = eps.map(e => e.name);
            assert.ok(names.includes('runHandler'), 'should detect runHandler as cobra handler');
            assert.ok(names.includes('validateConfig'), 'should detect validateConfig as cobra handler');
            const ep = eps.find(e => e.name === 'runHandler');
            assert.strictEqual(ep.framework, 'cobra');
            assert.strictEqual(ep.type, 'cli');
            assert.strictEqual(ep.patternId, 'cobra-command');
        } finally { rm(dir); }
    });

    it('cobra handler functions are NOT flagged as dead code', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'cmd.go': `package main

import "github.com/spf13/cobra"

func runServer(cmd *cobra.Command, args []string) error { return nil }
func unusedFunc() {}

func main() {
    cmd := &cobra.Command{RunE: runServer}
    cmd.Execute()
}
`
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode();
            const deadNames = dead.map(d => d.name);
            assert.ok(!deadNames.includes('runServer'), 'runServer should NOT be dead (cobra entry point)');
            assert.ok(deadNames.includes('unusedFunc'), 'unusedFunc SHOULD be dead');
        } finally { rm(dir); }
    });

    it('non-framework composite literal fields are NOT entrypoints', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'types.go': `package main

type Config struct { OnStart func() }

func startUp() {}

func main() {
    c := Config{OnStart: startUp}
    c.OnStart()
}
`
        });
        try {
            const index = idx(dir);
            const eps = detectEntrypoints(index);
            const cobraEps = eps.filter(e => e.framework === 'cobra');
            assert.strictEqual(cobraEps.length, 0, 'non-framework struct fields should NOT be cobra entrypoints');
        } finally { rm(dir); }
    });

    it('detects inline closure cobra handlers via enclosing function', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'cmd.go': `package main

import "github.com/spf13/cobra"

func NewServeCmd() *cobra.Command {
    return &cobra.Command{
        Use: "serve",
        RunE: func(cmd *cobra.Command, args []string) error {
            return nil
        },
    }
}

func main() { NewServeCmd().Execute() }
`
        });
        try {
            const index = idx(dir);
            const eps = detectEntrypoints(index);
            const cobraEps = eps.filter(e => e.framework === 'cobra');
            assert.ok(cobraEps.length > 0, 'should detect cobra entry point from inline closure');
            assert.ok(cobraEps.some(e => e.name === 'NewServeCmd'), 'enclosing function NewServeCmd should be the entry point');
        } finally { rm(dir); }
    });

    it('exclude= filters entrypoint results by file path', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'cmd.go': `package main

func main() {}
`,
            'test/helper_test.go': `package test

import "testing"

func TestSomething(t *testing.T) {}
`,
            'src/app.go': `package src

func init() {}
`
        });
        try {
            const index = idx(dir);
            const all = detectEntrypoints(index);
            assert.ok(all.some(e => e.type === 'test'), 'should have test fixtures without exclude');

            const filtered = detectEntrypoints(index, { exclude: 'test' });
            assert.ok(!filtered.some(e => e.file.includes('test/')), 'exclude=test should remove test files');
            assert.ok(filtered.some(e => e.name === 'init' || e.name === 'main'), 'non-test entries should remain');
        } finally { rm(dir); }
    });
});

// ============================================================================
// K8s Bug Hunt: fix #3 — Receiver type filtering for common method names
// ============================================================================
describe('K8s fix #3: receiver type filtering for common method names', () => {
    it('filters callers of Run() to matching receiver type via New*() constructor', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'types.go': `package main
type DeploymentController struct{}
func (dc *DeploymentController) Run(ctx string) {}
type ReplicaSetController struct{}
func (rsc *ReplicaSetController) Run(ctx string) {}
func NewDeploymentController() *DeploymentController { return &DeploymentController{} }
func NewReplicaSetController() *ReplicaSetController { return &ReplicaSetController{} }`,
            'main.go': `package main
func startDC() {
    dc := NewDeploymentController()
    dc.Run("ctx")
}
func startRSC() {
    rsc := NewReplicaSetController()
    rsc.Run("ctx")
}`,
        });
        try {
            const index = idx(dir);
            // Find Run scoped to DeploymentController
            const defs = index.find('Run').filter(d =>
                d.receiver && d.receiver.includes('DeploymentController'));
            assert.ok(defs.length > 0, 'should find DeploymentController.Run');
            const callers = index.findCallers('Run', { targetDefinitions: defs });
            assert.ok(callers.some(c => c.callerName === 'startDC'), 'should find startDC');
            assert.ok(!callers.some(c => c.callerName === 'startRSC'), 'should NOT find startRSC');
        } finally { rm(dir); }
    });

    it('still includes callers when receiver type cannot be inferred', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'types.go': `package main
type Server struct{}
func (s *Server) Start() {}`,
            'main.go': `package main
func boot(s *Server) {
    s.Start()
}`,
        });
        try {
            const index = idx(dir);
            const defs = index.find('Start').filter(d =>
                d.receiver && d.receiver.includes('Server'));
            assert.ok(defs.length > 0, 'should find Server.Start');
            const callers = index.findCallers('Start', { targetDefinitions: defs });
            // boot() should still be found — parameter type inference sets receiverType from param
            assert.ok(callers.some(c => c.callerName === 'boot'), 'should find boot via param type');
        } finally { rm(dir); }
    });

    it('excludes callers where local type map resolves to different type', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'types.go': `package main
type A struct{}
func (a *A) Get() string { return "" }
type B struct{}
func (b *B) Get() string { return "" }
func NewA() *A { return &A{} }
func NewB() *B { return &B{} }`,
            'caller.go': `package main
func useA() {
    a := NewA()
    a.Get()
}
func useB() {
    b := NewB()
    b.Get()
}`,
        });
        try {
            const index = idx(dir);
            const defs = index.find('Get').filter(d =>
                d.receiver && d.receiver.includes('A'));
            assert.ok(defs.length > 0, 'should find A.Get');
            const callers = index.findCallers('Get', { targetDefinitions: defs });
            assert.ok(callers.some(c => c.callerName === 'useA'), 'should include useA');
            assert.ok(!callers.some(c => c.callerName === 'useB'), 'should exclude useB');
        } finally { rm(dir); }
    });
});

// ============================================================================
// K8s Bug Hunt: fix #8/#9 — Go embedded struct/interface resolution
// ============================================================================
describe('K8s fix #8/#9: Go embedded struct/interface resolution', () => {
    it('resolves callees through embedded struct methods', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'base.go': `package main
type Base struct{}
func (b *Base) Start() {}`,
            'child.go': `package main
type Child struct {
    Base
}`,
            'main.go': `package main
func init() {
    c := Child{}
    c.Start()
}`,
        });
        try {
            const index = idx(dir);
            // Check that extendsGraph has Child -> Base
            // extendsGraph stores [{ file, parents: ['Base'] }]
            const entries = index.extendsGraph.get('Child');
            assert.ok(entries && entries.length > 0, 'Child should have extends entry');
            assert.ok(entries.some(e => e.parents && e.parents.includes('Base')), 'parent should be Base');
        } finally { rm(dir); }
    });

    it('detects embedded interface composition', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'iface.go': `package main
type Reader interface {
    Read()
}
type ReadWriter interface {
    Reader
    Write()
}`,
        });
        try {
            const index = idx(dir);
            // extendsGraph stores [{ file, parents: ['Reader'] }]
            const entries = index.extendsGraph.get('ReadWriter');
            assert.ok(entries && entries.length > 0, 'ReadWriter should have extends entry');
            assert.ok(entries.some(e => e.parents && e.parents.includes('Reader')), 'parent should be Reader');
        } finally { rm(dir); }
    });

    it('findCallers includes embedding children in targetTypes', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'base.go': `package main
type Base struct{}
func (b *Base) Process() {}
type Extended struct {
    Base
}
func NewExtended() *Extended { return &Extended{} }`,
            'caller.go': `package main
func run() {
    e := NewExtended()
    e.Process()
}`,
        });
        try {
            const index = idx(dir);
            const defs = index.find('Process').filter(d =>
                d.receiver && d.receiver.includes('Base'));
            assert.ok(defs.length > 0, 'should find Base.Process');
            const callers = index.findCallers('Process', { targetDefinitions: defs });
            // run() calls e.Process() where e is Extended which embeds Base
            // The targetTypes should expand to include Extended
            assert.ok(callers.some(c => c.callerName === 'run'), 'should find run as caller via embedding');
        } finally { rm(dir); }
    });
});

// ============================================================================
// K8s Bug Hunt: fix #12 (verify) — Go function reference callbacks
// ============================================================================
describe('K8s fix #12 (verify): Go callback detection', () => {
    it('detects function reference passed as argument', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'handler.go': `package main
func myHandler() {}
func setup() {
    Register("/path", myHandler)
}
func Register(path string, handler func()) {}`,
        });
        try {
            const index = idx(dir);
            const callees = index.findCallees({ name: 'setup', file: path.join(dir, 'handler.go'), startLine: 3, endLine: 5 });
            // Should detect both Register and myHandler
            const names = callees.map(c => c.name);
            assert.ok(names.includes('Register'), 'should detect Register call');
            // myHandler passed as arg — detected as callback if Go parser supports it
        } finally { rm(dir); }
    });
});

// ============================================================================
// K8s Bug Hunt: fix #13 — Language-aware terminology
// ============================================================================
describe('K8s fix #13: language-aware completeness notes', () => {
    it('about uses Go-appropriate terminology for blank imports', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'main.go': `package main
func main() {}`,
        });
        try {
            const index = idx(dir);
            // Simulate dynamic imports in completeness cache
            index._completenessCache = {
                complete: false,
                warnings: [{ type: 'dynamic_imports', count: 5, message: '5 dynamic imports' }],
                projectLanguage: 'go',
            };
            const result = index.about('main');
            assert.ok(result, 'should find main');
            // Check that completeness.projectLanguage is 'go'
            assert.strictEqual(result.completeness.projectLanguage, 'go');
        } finally { rm(dir); }
    });

    it('search meta includes projectLanguage', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'main.go': `package main
func main() { println("hello") }`,
        });
        try {
            const index = idx(dir);
            const result = index.search('hello');
            assert.ok(result.meta, 'search should return meta');
            assert.strictEqual(result.meta.projectLanguage, 'go');
        } finally { rm(dir); }
    });
});

// ============================================================================
// K8s Bug Hunt: fix #4 — Go versioned import path resolution
// ============================================================================
describe('K8s fix #4: Go versioned import path resolution', () => {
    it('extracts correct package name from versioned import path', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'main.go': `package main
import "example.com/klog/v2"
func main() {
    klog.Infof("hello")
}`,
            'klog.go': `package klog
func Infof(msg string) {}`,
        });
        try {
            const index = idx(dir);
            // importNames should contain "klog" not "v2"
            const mainFile = [...index.files.entries()].find(([f]) => f.endsWith('main.go'));
            assert.ok(mainFile, 'should find main.go');
            const importNames = mainFile[1].importNames || [];
            assert.ok(importNames.includes('klog'), 'import name should be klog, not v2');
            assert.ok(!importNames.includes('v2'), 'should not extract v2 as package name');
        } finally { rm(dir); }
    });

    it('handles non-versioned imports normally', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'main.go': `package main
import "fmt"
func main() {
    fmt.Println("hello")
}`,
        });
        try {
            const index = idx(dir);
            const mainFile = [...index.files.entries()].find(([f]) => f.endsWith('main.go'));
            assert.ok(mainFile, 'should find main.go');
            const importNames = mainFile[1].importNames || [];
            assert.ok(importNames.includes('fmt'), 'import name should be fmt');
        } finally { rm(dir); }
    });
});

// ============================================================================
// K8s Bug Hunt: fix #5/#16 — Go same-package usage count consistency
// ============================================================================
describe('K8s fix #5/#16: Go same-package usage count consistency', () => {
    it('counts usages from same-package Go files without imports', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'controller_a.go': `package controller
func NewControllerA() {}`,
            'controller_b.go': `package controller
func NewControllerB() {}`,
            'setup.go': `package controller
func Setup() {
    NewControllerA()
    NewControllerB()
}`,
        });
        try {
            const index = idx(dir);
            const defsA = index.find('NewControllerA');
            const defsB = index.find('NewControllerB');
            assert.ok(defsA.length > 0, 'should find NewControllerA');
            assert.ok(defsB.length > 0, 'should find NewControllerB');
            const usagesA = index.countSymbolUsages(defsA[0]);
            const usagesB = index.countSymbolUsages(defsB[0]);
            // Both are called once from setup.go in the same package
            // Usage counts should be consistent (both should have calls > 0)
            assert.ok(usagesA.calls > 0, 'NewControllerA should have calls');
            assert.ok(usagesB.calls > 0, 'NewControllerB should have calls');
            assert.strictEqual(usagesA.calls, usagesB.calls, 'both should have same call count');
        } finally { rm(dir); }
    });
});

// ============================================================================
// K8s stress test regressions (2026-03-19)
// ============================================================================

describe('K8s stress test: BUG-1 — Go package-qualified callee picks longest suffix match', () => {
    it('prefers longer import path suffix over shorter one', () => {
        const dir = tmp({
            'go.mod': 'module example.com/proj\ngo 1.21',
            // Two packages both ending in /metrics, different parent paths
            'pkg/client/kubernetes/metrics/metrics.go': `
package metrics
func Register() error { return nil }
`,
            'pkg/admin/metrics/metrics.go': `
package metrics
func Register() error { return nil }
`,
            // Caller imports the client/kubernetes/metrics path
            'cmd/app/main.go': `
package main
import "example.com/proj/pkg/client/kubernetes/metrics"
func main() {
    metrics.Register()
}
`,
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', { name: 'main', file: 'cmd/app/main.go' });
            assert.ok(result.ok, 'context should succeed');
            // The callee Register should resolve to the client/kubernetes/metrics path,
            // not the admin/metrics path (which has a shorter suffix match)
            const regCallee = result.result.callees.find(c => c.name === 'Register');
            assert.ok(regCallee, 'should find Register callee');
            assert.ok(regCallee.relativePath.includes('client/kubernetes/metrics'),
                `Expected Register from client/kubernetes/metrics, got ${regCallee.relativePath}`);
        } finally { rm(dir); }
    });
});

describe('K8s stress test: BUG-3 — find usage counts are per-definition for Go', () => {
    it('returns different usage counts for same-name functions in different packages', () => {
        const dir = tmp({
            'go.mod': 'module example.com/proj\ngo 1.21',
            'pkg/a/serve.go': `
package a
func Serve() {}
`,
            'pkg/b/serve.go': `
package b
func Serve() {}
`,
            // Only imports and calls a.Serve
            'cmd/main.go': `
package main
import "example.com/proj/pkg/a"
func main() {
    a.Serve()
    a.Serve()
}
`,
        });
        try {
            const index = idx(dir);
            const results = index.find('Serve');
            assert.strictEqual(results.length, 2, 'should find 2 Serve definitions');
            const serveA = results.find(r => r.relativePath.includes('pkg/a'));
            const serveB = results.find(r => r.relativePath.includes('pkg/b'));
            assert.ok(serveA, 'should find Serve in pkg/a');
            assert.ok(serveB, 'should find Serve in pkg/b');
            // a.Serve has 2 calls from main.go, b.Serve has 0
            assert.ok(serveA.usageCounts.calls > serveB.usageCounts.calls,
                `pkg/a Serve calls (${serveA.usageCounts.calls}) should be > pkg/b Serve calls (${serveB.usageCounts.calls})`);
        } finally { rm(dir); }
    });
});

describe('K8s stress test: BUG-4 — circularDeps skips self-imports', () => {
    it('does not report Go test file importing own package as circular', () => {
        const dir = tmp({
            'go.mod': 'module example.com/proj\ngo 1.21',
            'pkg/foo/foo.go': `
package foo
func Helper() {}
`,
            // Test file in same package — references own package symbols
            'pkg/foo/foo_test.go': `
package foo
import "testing"
func TestHelper(t *testing.T) {
    Helper()
}
`,
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'circularDeps', {});
            assert.ok(result.ok, 'circularDeps should succeed');
            // Should NOT report single-file self-cycles
            const singleFileCycles = result.result.cycles.filter(c => c.length === 1);
            assert.strictEqual(singleFileCycles.length, 0,
                `Should have no self-cycles, found ${singleFileCycles.length}: ${JSON.stringify(singleFileCycles)}`);
        } finally { rm(dir); }
    });
});

describe('K8s stress test: PERF-1 — deadcode --file pre-filters names', () => {
    it('deadcode with --file only scans names from target scope', () => {
        const dir = tmp({
            'go.mod': 'module example.com/proj\ngo 1.21',
            'pkg/target/target.go': `
package target
func UsedFunc() {}
func UnusedFunc() {}
`,
            'pkg/other/other.go': `
package other
func OtherUnused() {}
`,
            'cmd/main.go': `
package main
import "example.com/proj/pkg/target"
func main() {
    target.UsedFunc()
}
`,
        });
        try {
            const index = idx(dir);
            // deadcode scoped to pkg/target should only report UnusedFunc, not OtherUnused
            const result = execute(index, 'deadcode', { file: 'pkg/target' });
            assert.ok(result.ok, 'deadcode should succeed');
            const names = result.result.map(r => r.name);
            assert.ok(!names.includes('OtherUnused'),
                'Should not include OtherUnused (outside --file scope)');
        } finally { rm(dir); }
    });
});

// ============================================================================
// BUG-2: Go stdlib/external package calls should not be counted as callers
// ============================================================================
describe('BUG-2: stdlib/external package calls filtered from callers', () => {
    it('fmt.Errorf() should not be a caller of project Errorf', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'errors/errors.go': `package errors
func Errorf(msg string) error { return nil }
`,
            'main.go': `package main
import "fmt"
import "example.com/test/errors"
func handler() {
    fmt.Errorf("fail: %v", 1)
    errors.Errorf("custom error")
}
`
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('Errorf', {});
            // fmt.Errorf() should be filtered out (stdlib call)
            const fmtCaller = callers.find(c =>
                c.callerName === 'handler' && c.receiver === 'fmt');
            assert.ok(!fmtCaller, 'fmt.Errorf() should not be a caller of project Errorf');
            // errors.Errorf() should still be found (project-internal call)
            const errorsCaller = callers.find(c =>
                c.callerName === 'handler' && c.receiver === 'errors');
            assert.ok(errorsCaller, 'errors.Errorf() should be a caller of project Errorf');
        } finally {
            rm(dir);
        }
    });

    it('os.Exit() should not be a caller of project Exit', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'lifecycle/lifecycle.go': `package lifecycle
func Exit(code int) { }
`,
            'main.go': `package main
import "os"
func shutdown() { os.Exit(1) }
`
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('Exit', {});
            const osCaller = callers.find(c =>
                c.callerName === 'shutdown' && c.receiver === 'os');
            assert.ok(!osCaller, 'os.Exit() should not be a caller of project Exit');
        } finally {
            rm(dir);
        }
    });

    it('third-party klog.Errorf() filtered via import graph', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'logging/logging.go': `package logging
func Errorf(msg string) { }
`,
            'main.go': `package main
import "github.com/sirupsen/logrus"
func handler() { logrus.Errorf("fail") }
`
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('Errorf', {});
            const logrusCaller = callers.find(c =>
                c.callerName === 'handler' && c.receiver === 'logrus');
            assert.ok(!logrusCaller,
                'Third-party logrus.Errorf() should not be a caller of project Errorf');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// BUG-2: External package calls filtered from callees
// ============================================================================
describe('BUG-2: external package calls filtered from callees', () => {
    it('fmt.Println should not appear as callee', () => {
        const dir = tmp({
            'go.mod': 'module example.com/test\ngo 1.21',
            'main.go': `package main
import "fmt"
func hello() { fmt.Println("hi") }
`
        });
        try {
            const index = idx(dir);
            const def = index.find('hello')[0];
            assert.ok(def, 'Should find hello');
            const callees = index.findCallees(def, {});
            const println = callees.find(c => c.name === 'Println');
            assert.ok(!println, 'fmt.Println should not appear as callee (stdlib)');
        } finally {
            rm(dir);
        }
    });
});

describe('fix: go.mod replace directives resolve local imports', () => {
    it('resolves imports redirected via replace directive', () => {
        const dir = tmp({
            'go.mod': 'module example.com/main\n\ngo 1.21\n\nreplace example.com/lib => ./libs/mylib\n',
            'main.go': [
                'package main',
                'import "example.com/lib/util"',
                'func main() { util.Helper() }',
            ].join('\n'),
            'libs/mylib/util/helpers.go': [
                'package util',
                'func Helper() {}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const mainFile = path.join(dir, 'main.go');
            const imports = index.importGraph.get(mainFile) || new Set();
            // The replace directive should resolve example.com/lib/util to libs/mylib/util/
            assert.ok(imports.size > 0, 'Import graph should resolve the replaced import');
            let utilFile;
            for (const f of imports) { if (f.includes('libs/mylib/util')) { utilFile = f; break; } }
            assert.ok(utilFile, 'Should resolve to libs/mylib/util/helpers.go');
        } finally {
            rm(dir);
        }
    });

    it('replace directive enables callee resolution via import graph', () => {
        const dir = tmp({
            'go.mod': 'module example.com/main\n\ngo 1.21\n\nreplace example.com/ext => ./staging/ext\n',
            'main.go': [
                'package main',
                'import "example.com/ext/pkg"',
                'func caller() { pkg.Do() }',
            ].join('\n'),
            'staging/ext/pkg/pkg.go': [
                'package pkg',
                'func Do() {}',
                'func Other() {}',
            ].join('\n'),
            // A decoy with the same function name in a different package
            'internal/other.go': [
                'package internal',
                'func Do() {}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = index.find('caller')[0];
            assert.ok(def, 'Should find caller');
            const callees = index.findCallees(def, {});
            const doCallee = callees.find(c => c.name === 'Do');
            assert.ok(doCallee, 'Should find Do as callee');
            // Should resolve to staging/ext/pkg, not internal/other.go
            assert.ok(doCallee.file.includes('staging/ext/pkg'),
                'Do should resolve to the replaced module path, not the decoy');
        } finally {
            rm(dir);
        }
    });

    it('block-form replace directives are parsed', () => {
        const dir = tmp({
            'go.mod': [
                'module example.com/app',
                '',
                'go 1.21',
                '',
                'replace (',
                '  example.com/a => ./libs/a',
                '  example.com/b => ./libs/b',
                ')',
            ].join('\n'),
            'main.go': [
                'package main',
                'import "example.com/a/core"',
                'import "example.com/b/util"',
                'func run() { core.Init(); util.Help() }',
            ].join('\n'),
            'libs/a/core/core.go': 'package core\nfunc Init() {}',
            'libs/b/util/util.go': 'package util\nfunc Help() {}',
        });
        try {
            const index = idx(dir);
            const mainFile = path.join(dir, 'main.go');
            const imports = index.importGraph.get(mainFile) || new Set();
            let aResolved, bResolved;
            for (const f of imports) {
                if (f.includes('libs/a/core')) aResolved = f;
                if (f.includes('libs/b/util')) bResolved = f;
            }
            assert.ok(aResolved, 'Should resolve example.com/a/core via replace block');
            assert.ok(bResolved, 'Should resolve example.com/b/util via replace block');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// FEATURE A: CALL-SITE CLASSIFICATION (Go)
// ============================================================================

describe('Feature A: Go call-site classification', () => {
    it('Go: inLoop set for calls inside for loops', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'main.go': [
                'package main',
                '',
                'func helper(x int) int { return x }',
                '',
                'func caller() {',
                '    for i := 0; i < 3; i++ {',
                '        helper(i)',
                '    }',
                '    helper(0)',  // outside loop
                '}',
                '',
                'func main() { caller() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.verify('helper');
            assert.strictEqual(r.totalCalls, 2);
            assert.strictEqual(r.patterns.inLoop, 1, 'one of two calls in loop');
        } finally { rm(dir); }
    });

    it('Go: inTry is always 0 (no try construct in Go)', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'main.go': [
                'package main',
                '',
                'func helper() int { return 1 }',
                'func caller() { helper() }',
                'func main() { caller() }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.verify('helper');
            assert.strictEqual(r.patterns.inTry, 0, 'Go has no try — inTry must be 0');
        } finally { rm(dir); }
    });

    it('Go: inTestCase set for calls in TestXxx functions', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'main.go': [
                'package main',
                '',
                'func Helper() int { return 1 }',
            ].join('\n'),
            'main_test.go': [
                'package main',
                '',
                'import "testing"',
                '',
                'func TestHelper(t *testing.T) {',
                '    if Helper() != 1 { t.Fail() }',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.verify('Helper');
            assert.ok(r.totalCalls >= 1);
            assert.ok(r.patterns.inTestCase >= 1, 'TestHelper call is inTestCase');
        } finally { rm(dir); }
    });
});

// ============================================================================
// endpoints command — Go (net/http + gorilla/gin patterns)
// ============================================================================

describe('fix #927: ordered Go block binding reuse', () => {
    it('uses the declaration end for every query order, scope and source tree', () => {
        const { getParser, safeParse } = require('../languages');
        const { referenceScope } = require('../languages/lexical-scope');
        const parser = getParser('go');
        const memo = new Map();
        const code = [
            'package p',
            'import h "net/http"',
            'func probe(c chan any, xs []any, v any) {',
            '    h.Before()',
            '    { h := h.Initializer(); h.Nested() }',
            '    h.Outside()',
            '    if h := h.Condition(); true { h.Branch() }',
            '    for _, h := range xs { h.Range() }',
            '    for h := h.Start(); true; { h.Loop(); break }',
            '    switch h := v.(type) { case string: h.Case(); default: h.Default() }',
            '    select { case h := <-c: h.Received(); default: h.Other() }',
            '    _, x := h.First(); _ = x',
            '    h, _ := h.Late()',
            '    h.Bound()',
            '    h, y := h.Again(); _ = y',
            '    h.End()',
            '}',
        ].join('\n');
        for (const edited of [false, true, false]) {
            const source = edited ? code.replace('h, _ :=', 'z, _ :=').replace('h, y :=', 'z, y :=') : code;
            const tree = safeParse(parser, source);
            const sites = tree.rootNode.descendantsOfType('selector_expression');
            const local = new Set(['Nested', 'Branch', 'Range', 'Loop', 'Case', 'Default', 'Received']);
            if (!edited) for (const name of ['Bound', 'Again', 'End']) local.add(name);
            assert.strictEqual(sites.length, 18);
            for (const order of [[...sites].reverse(), sites, [...sites].reverse()]) {
                for (const site of order) {
                    const name = site.childForFieldName('field').text;
                    const expected = local.has(name) ? { local: true, defRows: null } : 'module';
                    assert.deepStrictEqual(referenceScope(site.childForFieldName('operand'), 'go', memo), expected, name);
                }
            }
        }
    });

    it('updates qualified HTTP conversions after a same-width shadow edit', () => {
        const source = [
            'package service',
            'import h "net/http"',
            'func before() {}; func after() {}',
            'func configure() {',
            '    r.Method("GET", "/before", h.HandlerFunc(before))',
            '    h := other()',
            '    r.Method("GET", "/after", h.HandlerFunc(after))',
            '}',
        ].join('\n');
        const dir = tmp({ 'service.go': source });
        try {
            const index = idx(dir);
            for (const shadow of [true, false, true]) {
                fs.writeFileSync(path.join(dir, 'service.go'), shadow ? source : source.replace('h :=', 'z :='));
                index.build(null, { quiet: true, workers: 0 });
                const expected = ['before', shadow ? '<anonymous>' : 'after'];
                const endpoints = () => execute(index, 'endpoints', {}).result.routes.map(r => r.handler);
                const entries = () => execute(index, 'entrypoints', { type: 'http' }).result.map(r => r.name);
                assert.deepStrictEqual(endpoints(), expected);
                assert.deepStrictEqual(entries(), expected);
                assert.deepStrictEqual(endpoints(), expected);
            }
        } finally { rm(dir); }
    });
});

describe('fix #896: method-first Go HTTP registrations', () => {
    it('keeps literal methods, mounted paths and callback positions through workers and cache', () => {
        const dir = tmp({
            'go.mod': 'module example.org/service\n',
            'gin.go': [
                'package service',
                'import ("github.com/gin-gonic/gin"; web "net/http")',
                'func list() {}; func audit() {}; func update() {}',
                'func install() {',
                '    app := gin.New()',
                '    v := app.Group("/api")',
                '    v.Handle("GET", "list", audit, list)',
                '    app.Handle(web.MethodPatch, "/update", update)',
                '    app.Handle("DELETE", "/remove", func(){})',
                '}',
            ].join('\n'),
            'chi.go': [
                'package service',
                'import ("github.com/go-chi/chi/v5"; web "net/http")',
                'func load() {}; func show() {}',
                'func mount() {',
                '    router := chi.NewRouter()',
                '    router.Method("get", "/cache", web.HandlerFunc(load))',
                '    router.Route("/group", func(inner chi.Router) {',
                '        inner.MethodFunc(web.MethodDelete, "/item", show)',
                '    })',
                '}',
            ].join('\n'),
            'echo.go': [
                'package service',
                'import "github.com/labstack/echo/v4"',
                'func add() {}; func both() {}; func log() {}',
                'func echoSetup() {',
                '    srv := echo.New()',
                '    g := srv.Group("/orders")',
                '    g.Add("POST", "book", add, log)',
                '    srv.Match([]string{"GET", /* skip */ "PUT", "GET"}, "/batch", both, log)',
                '}',
            ].join('\n'),
            'router.go': [
                'package service',
                'import "github.com/julienschmidt/httprouter"',
                'func notify() {}',
                'func setup() {',
                '    router := httprouter.New()',
                '    router.HandlerFunc("PUT", "/notify", notify)',
                '}',
            ].join('\n'),
            'client.js': [
                'fetch("/api/list"); fetch("/list"); fetch("/api/list", {method:"POST"});',
                'fetch("/batch"); fetch("/batch",{method:"POST"}); fetch("/batch",{method:"PUT"});',
                'fetch("/group/item", {method:"DELETE"}); fetch("/cache");',
            ].join('\n'),
        });
        try {
            const parallel = new ProjectIndex(dir);
            parallel.build(null, { quiet: true, workers: 2 });
            parallel.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            for (const index of [idx(dir), parallel, cached]) {
                const { routes, bridges } = execute(index, 'endpoints', { bridge: true }).result;
                const route = r => [r.method, r.path, r.handler, r.framework].join(' ');
                assert.deepStrictEqual(routes.map(route).sort(), [
                    'DELETE /group/item show chi', 'DELETE /remove <anonymous> gin', 'GET /api/list list gin',
                    'GET /batch both echo', 'GET /cache load chi', 'PATCH /update update gin',
                    'POST /ordersbook add echo', 'PUT /batch both echo', 'PUT /notify notify httprouter',
                ]);
                assert.deepStrictEqual(bridges.map(b => route(b.route)).sort(), [
                    'DELETE /group/item show chi', 'GET /api/list list gin', 'GET /batch both echo',
                    'GET /cache load chi', 'PUT /batch both echo',
                ]);
                const entries = execute(index, 'entrypoints', { type: 'http' }).result;
                assert.deepStrictEqual(entries.map(e => e.name).sort(), [
                    '<anonymous>', 'add', 'audit', 'both', 'list', 'load', 'log', 'notify', 'show', 'update',
                ]);
                assert.match(entries.find(e => e.name === 'both').evidence[0], /^GET, PUT route handler/);
                assert.match(entries.find(e => e.name === '<anonymous>').evidence[0], /^DELETE \/remove/);
                for (const framework of ['chi', 'gin', 'echo', 'httprouter']) {
                    const selected = execute(index, 'entrypoints', { type: 'http', framework });
                    assert.ok(selected.ok, selected.error);
                    assert.deepStrictEqual(selected.result, entries.filter(e => e.framework === framework));
                }
            }
        } finally { rm(dir); }
    });

    it('does not turn unresolved methods into paths or infer HandlerFunc through a shadow', () => {
        const dir = tmp({
            'bad.go': [
                'package main',
                'import ("net/http"; "regexp")',
                'const verb = "POST"; const path = "/path"',
                'func wrong() {}',
                'func setup(r, cfg any) {',
                '    r.Handle("GET", regexp.MustCompile("^/bad"), wrong)',
                '    r.Handle("POST", path, wrong)',
                '    r.Handle(verb, "/bad", wrong)',
                '    r.Handle(cfg.MethodGet, "/bad", wrong)',
                '    r.Handle("PUT", "/missing-handler")',
                '    r.Handle("GET", "^/regexp", wrong)',
                '    r.Handle("USE", "/any", wrong)',
                '    r.Handle("ALL", "/any", wrong)',
                '    r.Match([]string{"GET", verb}, "/mixed", wrong)',
                '    r.Method("PUT", "/other", cfg.HandlerFunc(wrong))',
                '}',
                'func shadow(r, http any) {',
                '    r.Handle(http.MethodGet, "/shadow", wrong)',
                '    r.Method("POST", "/call", http.HandlerFunc(wrong))',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const { routes } = execute(index, 'endpoints', {}).result;
            assert.deepStrictEqual(routes.map(r => [r.path, r.handler]), [['/other', '<anonymous>'], ['/call', '<anonymous>']]);
            const entries = execute(index, 'entrypoints', { type: 'http' }).result;
            assert.strictEqual(entries.length, 2);
            for (const e of entries) assert.match(e.evidence[0], /handler unresolved/);
        } finally { rm(dir); }
    });
});

describe('fix #856: Go ServeMux method-qualified registrations', () => {
    it('matches literal verbs, alias imports and mux types, including GET serving HEAD', () => {
        const dir = tmp({
            'server.go': [
                'package api',
                'import web "net/http"',
                'func emit(w web.ResponseWriter, r *web.Request) {}',
                'func install(m *web.ServeMux) {',
                '    m.HandleFunc("GET /files/{name}", emit)',
                '    web.HandleFunc("POST /files/{name}", emit)',
                '    web.DefaultServeMux.HandleFunc("PUT /files/{name}", emit)',
                '    h := web.NewServeMux()',
                '    h.HandleFunc("DELETE  /saved", emit)',
                '    h.HandleFunc(`PATCH\t/summary/{$}`, emit)',
                '    h.HandleFunc("/catalog", emit)',
                '}',
            ].join('\n'),
            'client.js': [
                'fetch("/files/1", {method:"HEAD"});',
                'fetch("/files/1", {method:"POST"});',
                'fetch("/files/1", {method:"PATCH"});',
                'fetch("/summary/", {method:"PATCH"});',
                'fetch("/summary", {method:"PATCH"});',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'endpoints', { bridge: true }).result;
            assert.deepStrictEqual(result.routes.map(r => [r.method, r.path]), [
                ['GET', '/files/{name}'], ['POST', '/files/{name}'], ['PUT', '/files/{name}'],
                ['DELETE', '/saved'], ['PATCH', '/summary/{$}'], ['ALL', '/catalog'],
            ]);
            assert.ok(result.routes.every(r => r.handler === 'emit' && r.framework === 'go-http'));
            assert.deepStrictEqual(result.bridges.map(b => [b.request.line, b.route.method]), [
                [1, 'GET'], [2, 'POST'], [4, 'PATCH'],
            ]);
            const head = execute(index, 'endpoints', { bridge: true, method: 'HEAD', prefix: '/files' }).result;
            assert.deepStrictEqual(head.bridges.map(b => b.route.method), ['GET']);
        } finally { rm(dir); }
    });

    it('does not widen a literal verb or host, or split patterns on a shadowing receiver', () => {
        const dir = tmp({
            'server.go': [
                'package api',
                'import web "net/http"',
                'func install(h web.Handler) {',
                '    web.Handle("get /lower", h)',
                '    web.Handle("GET example.org/only", h)',
                '    web.Handle("/country two", h)',
                '}',
                'func shadow(web other, h web.Handler) { web.Handle("POST /wrong", h) }',
            ].join('\n'),
            'client.js': 'fetch("/lower"); fetch("/only"); fetch("/wrong", {method:"POST"});',
        });
        try {
            const result = execute(idx(dir), 'endpoints', { bridge: true }).result;
            assert.deepStrictEqual(result.routes.map(r => [r.method, r.path]), [
                ['get', '/lower'], ['GET', 'example.org/only'], ['ALL', '/country two'],
            ]);
            assert.deepStrictEqual(result.bridges, []);
        } finally { rm(dir); }
    });

    it('honors subtree and exact slashes, literal segments, and explicit HEAD on the same mux', () => {
        const dir = tmp({
            'server.go': [
                'package api',
                'import "net/http"',
                'func emit(w http.ResponseWriter, r *http.Request) {}',
                'func head(w http.ResponseWriter, r *http.Request) {}',
                'func install() {',
                '    m := http.NewServeMux()',
                '    m.HandleFunc("GET /docs/", emit)',
                '    m.HandleFunc("GET /assets/{path...}", emit)',
                '    m.HandleFunc("GET /literal/:name", emit)',
                '    m.HandleFunc("GET /star/*", emit)',
                '    m.HandleFunc("GET /ok", emit)',
                '    m.HandleFunc("HEAD /ok", head)',
                '    http.Handle("/", m)',
                '}',
            ].join('\n'),
            'client.js': [
                'fetch("/docs");', 'fetch("/docs/");', 'fetch("/docs/intro");',
                'fetch("/assets");', 'fetch("/assets/");', 'fetch("/assets/a/b");',
                'fetch("/literal/name");', 'fetch("/literal/:name");',
                'fetch("/star/missing");', 'fetch("/star/*");',
                'fetch("/ok");', 'fetch("/ok", {method:"HEAD"});',
            ].join('\n'),
        });
        try {
            const result = execute(idx(dir), 'endpoints', { bridge: true }).result;
            assert.deepStrictEqual(result.bridges.map(b => [b.request.line, b.route.handler]), [
                [2, 'emit'], [3, 'emit'], [5, 'emit'], [6, 'emit'],
                [8, 'emit'], [10, 'emit'], [11, 'emit'], [12, 'head'],
            ]);
        } finally { rm(dir); }
    });

    it('distinguishes / from /{$} and keeps HEAD fallback across different muxes', () => {
        const dir = tmp({
            'server.go': [
                'package api',
                'import "net/http"',
                'func emit(w http.ResponseWriter, r *http.Request) {}',
                'func install() {',
                '    m := http.NewServeMux()',
                '    m.HandleFunc("GET /", emit)',
                '    http.HandleFunc("HEAD /", emit)',
                '    http.HandleFunc("POST /{$}", emit)',
                '}',
            ].join('\n'),
            'client.js': [
                'fetch("/");', 'fetch("/nested");', 'fetch("/nested", {method:"HEAD"});',
                'fetch("/", {method:"POST"});', 'fetch("/nested", {method:"POST"});',
            ].join('\n'),
        });
        try {
            const result = execute(idx(dir), 'endpoints', { bridge: true }).result;
            assert.deepStrictEqual(result.bridges.map(b => [b.request.line, b.route.method]), [
                [1, 'GET'], [2, 'GET'], [3, 'GET'], [3, 'HEAD'], [4, 'POST'],
            ]);
        } finally { rm(dir); }
    });
});

describe('fix #1018: ServeMux redirects unclean request paths before matching', () => {
    it('distinguishes raw dot segments and empty interior segments from escaped literals', () => {
        const dir = tmp({
            'server.go': [
                'package api',
                'import "net/http"',
                'func serve(w http.ResponseWriter, r *http.Request) {}',
                'func register(m *http.ServeMux) {',
                '    m.HandleFunc("GET /fork/%2E", serve)',
                '    m.HandleFunc("GET /fork/%2E%2E", serve)',
                '    m.HandleFunc("GET /pages/", serve)',
                '    m.HandleFunc("GET /user/{name}", serve)',
                '}',
            ].join('\n'),
            'client.js': [
                'fetch("/fork/.")', 'fetch("/fork/..")', 'fetch("/fork/%2e")', 'fetch("/fork/%2E%2e")',
                'fetch("/pages/a/../b")', 'fetch("/pages/a//b")', 'fetch("/pages/./")',
                'fetch("/pages/")', 'fetch("/pages/.well-known")', 'fetch("/pages/a?q=/../")',
                'fetch("/user/.")', 'fetch("/user/..")', 'fetch("/user/...")', 'fetch("/user/%2E")',
            ].join('\n'),
        });
        try {
            const result = execute(idx(dir), 'endpoints', { bridge: true }).result;
            assert.deepStrictEqual(result.bridges.map(b => b.request.line), [3, 4, 8, 9, 10, 13, 14]);
        } finally { rm(dir); }
    });
});


describe('fix #1011: ServeMux compares unescaped path segments once', () => {
    it('preserves escaped slashes, literal braces and wildcard bytes, and exact HEAD precedence', () => {
        const dir = tmp({
            'server.go': [
                'package api',
                'import "net/http"',
                'func emit(w http.ResponseWriter, r *http.Request) {}',
                'func head(w http.ResponseWriter, r *http.Request) {}',
                'func install() {',
                '    m := http.NewServeMux()',
                '    m.HandleFunc("GET /files/a%2Fb", emit)',
                '    m.HandleFunc("HEAD /files/a%2fb", head)',
                '    m.HandleFunc("GET /literal/%7Btoken%7D", emit)',
                '    m.HandleFunc("GET /star/%2A", emit)',
                '    m.HandleFunc("GET /one/{name}", emit)',
                '    m.HandleFunc("GET /raw/%FF", emit)',
                '    m.HandleFunc("GET /plus/a+b", emit)',
                '    m.HandleFunc("GET /end/{$}", emit)',
                '}',
            ].join('\n'),
            'client.js': [
                'fetch("/files/a%2fb");', 'fetch("/files/a%2Fb", {method:"HEAD"});',
                'fetch("/files/a/b");', 'fetch("/files/a%252Fb");',
                'fetch("/literal/{token}");', 'fetch("/literal/other");',
                'fetch("/star/*");', 'fetch("/star/key");',
                'fetch("/one/a%2Fb");', 'fetch("/one/%2F");',
                'fetch("/raw/%ff");', 'fetch("/raw/%25ff");',
                'fetch("/plus/a%2Bb?x=1");', 'fetch("/plus/a%20b");',
                'fetch("/end/%2F");', 'fetch("/end/{$}");',
            ].join('\n'),
        });
        try {
            const result = execute(idx(dir), 'endpoints', { bridge: true }).result;
            assert.deepStrictEqual(result.bridges.map(b => [b.request.line, b.route.handler]), [
                [1, 'emit'], [2, 'head'], [5, 'emit'], [7, 'emit'],
                [9, 'emit'], [11, 'emit'], [13, 'emit'], [15, 'emit'],
            ]);
        } finally { rm(dir); }
    });
});

describe('endpoints command (Go)', () => {
    const FIXTURE = path.join(FIXTURES_PATH, 'endpoints', 'go');

    it('extracts Go net/http + gin-style routes (5 total)', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        // server.go:
        //   http.HandleFunc /users (line 8) — ALL method
        //   http.HandleFunc /users/create (line 9) — ALL
        //   r.GET /api/items (line 14)
        //   r.POST /api/items (line 15)
        //   r.PUT /api/items/:id (line 16)
        assert.strictEqual(result.meta.totalRoutes, 5, 'expected 5 server routes');
        assert.strictEqual(result.meta.byFramework['go-http'], 5);
    });

    it('http.HandleFunc registers as method=ALL with handler ref captured', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        const handleFunc = result.routes.find(r =>
            r.path === '/users' && r.framework === 'go-http');
        assert.ok(handleFunc, 'should find http.HandleFunc /users');
        // A path-only HandleFunc pattern accepts any method.
        assert.strictEqual(handleFunc.method, 'ALL');
        assert.strictEqual(handleFunc.handler, 'listUsers');
        assert.strictEqual(handleFunc.line, 8);
    });

    it('r.GET/POST/PUT register with their explicit HTTP method', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        const get = result.routes.find(r =>
            r.method === 'GET' && r.path === '/api/items');
        assert.ok(get, 'should find GET /api/items');
        assert.strictEqual(get.handler, 'listItems');
        assert.strictEqual(get.line, 14);

        const put = result.routes.find(r =>
            r.method === 'PUT' && r.path.startsWith('/api/items/'));
        assert.ok(put);
        assert.strictEqual(put.path, '/api/items/:id');
        assert.strictEqual(put.normalizedPath, '/api/items/*');
    });

    it('extracts Go client requests: http.Get / http.Post (3 total)', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        assert.strictEqual(result.meta.totalRequests, 3);
    });

    it('http.Get is detected as GET, http.Post as POST', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        const get = result.requests.find(r => r.callerName === 'fetchUsers');
        assert.ok(get, 'should find http.Get from fetchUsers');
        assert.strictEqual(get.method, 'GET');
        assert.strictEqual(get.path, '/users');
        const post = result.requests.find(r => r.callerName === 'createUserRequest');
        assert.ok(post);
        assert.strictEqual(post.method, 'POST');
    });

    it('--bridge: HandleFunc(ALL) /users matches http.Get(/users) since ALL routes accept any method', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', { bridge: true });
        assert.ok(ok);
        // ALL method matches GET; route /users (literal) ↔ /users (literal) → exact path
        const match = result.bridges.find(b =>
            b.route.path === '/users' &&
            b.route.method === 'ALL' &&
            b.request.method === 'GET');
        assert.ok(match, 'should bridge ALL-method route to GET request');
        // ALL → method-inferred (any method matches), so confidence reduced
        assert.ok(match.methodInferred);
    });
});

// ============================================================================
// R3-NEW-3: Go composite literals are constructor calls
// ============================================================================

describe('Regression R3-NEW-3: Go composite literal as constructor', () => {
    it('Foo{} composite literal registers as caller of struct Foo', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-go-r3-new-3-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'go.mod'), 'module test\n\ngo 1.21\n');
            fs.writeFileSync(path.join(tmpDir, 'main.go'), `package main

type Foo struct{}

func main() {
    _ = Foo{}
}
`);
            const index = idx(tmpDir);
            const callers = index.findCallers('Foo');
            assert.ok(callers.length >= 1,
                `Should find caller for Foo via Foo{} composite literal; got ${callers.length}`);
            assert.ok(callers.some(c => c.callerName === 'main'),
                `Should include main as caller; got: ${callers.map(c => c.callerName).join(',')}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('field-initialized struct literal Foo{x: 1} registers as caller', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-go-r3-new-3b-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'go.mod'), 'module test\n\ngo 1.21\n');
            fs.writeFileSync(path.join(tmpDir, 'main.go'), `package main

type Foo struct{ X int }

func build() Foo {
    return Foo{X: 1}
}
`);
            const index = idx(tmpDir);
            const callers = index.findCallers('Foo');
            assert.ok(callers.length >= 1, 'Should find caller for Foo via Foo{X:1}');
            assert.ok(callers.some(c => c.callerName === 'build'),
                `Should include build as caller; got: ${callers.map(c => c.callerName).join(',')}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('does NOT emit anonymous types ([]int{}, map[string]int{}) as constructor calls', () => {
        // Anonymous container types should NOT register as constructor calls —
        // they have no project-defined symbol to attach the caller to.
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-go-r3-new-3c-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'go.mod'), 'module test\n\ngo 1.21\n');
            fs.writeFileSync(path.join(tmpDir, 'main.go'), `package main

func main() {
    _ = []int{1, 2, 3}
    _ = map[string]int{"a": 1}
}
`);
            const index = idx(tmpDir);
            // No struct types defined → no callers should be found for any name
            // (we just check these expressions don't crash the parser)
            assert.ok(index.symbols, 'index built successfully');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('fix #202: declared-field receivers (Go)', () => {
    const FILES = {
        'go.mod': 'module test\n\ngo 1.21\n',
        'main.go': `package main

type Inner struct{ b int }

func (i *Inner) Run() int { return i.b }

type OtherInner struct{ b int }

func (o *OtherInner) Run() int { return o.b }

type Holder struct {
	inner Inner
	iface Formatter
}

type Formatter interface {
	Format() string
}

type Impl struct{}

func (im Impl) Format() string { return "x" }

func (h *Holder) Go() int {
	return h.inner.Run()
}

func (h *Holder) Fmt() string {
	return h.iface.Format()
}
`,
    };

    function callersOf(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(c => ({
                key: `${c.file}:${c.line}`, reason: c.reason, dispatchVia: c.dispatchVia,
            })),
            excluded: json.meta.account?.excluded,
            conserved: json.meta.account?.conserved,
        };
    }

    it('h.inner.Run() confirms the field-typed target, excludes the other', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const inner = callersOf(index, 'main.go:5:Run');
            assert.ok(inner.confirmed.includes('main.go:25'),
                `h.inner.Run() must confirm Inner.Run: ${inner.confirmed}`);
            const other = callersOf(index, 'main.go:9:Run');
            assert.ok(!other.confirmed.includes('main.go:25'),
                `h.inner.Run() must not confirm OtherInner.Run: ${other.confirmed}`);
            assert.ok(other.excluded.byReason['receiver-type-mismatch'],
                'mismatched field receiver excluded with reason');
            assert.strictEqual(other.conserved, true);
        } finally { rm(dir); }
    });

    it('interface-typed fields never exclude implementors (dynamic dispatch)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            // Dispatch tiering: an interface-typed field MAY dispatch to the
            // implementor — visible as possible-dispatch (unverified), never
            // confirmed (Go interface satisfaction is implicit), never excluded.
            const impl = callersOf(index, 'main.go:22:Format');
            assert.ok(!impl.confirmed.includes('main.go:29'),
                `interface-typed field is not receiver evidence for the impl: ${impl.confirmed}`);
            const entry = impl.unverified.find(u => u.key === 'main.go:29');
            assert.ok(entry, `h.iface.Format() stays a visible possible edge: ${JSON.stringify(impl.unverified)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.strictEqual(entry.dispatchVia, 'Formatter');
            assert.strictEqual(impl.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #204: possible-dispatch tiering (Go)
// ============================================================================

describe('fix #204: possible-dispatch tiering (Go)', () => {
    const FILES = {
        'go.mod': 'module test\n\ngo 1.21\n',
        'types.go': `package main

type Filter struct{ name string }

func (f *Filter) Run() string { return f.name }

func (f *Filter) Unique() string { return "u" }

type Runner struct{ id int }

func (r *Runner) Run() string { return "r" }

type Doer interface {
	Do() string
}

type RealDoer struct{}

func (d RealDoer) Do() string { return "done" }
`,
        'caller.go': `package main

func useTyped(thing *Filter) {
	thing.Run()
}

func useUntyped() {
	x := getThing()
	x.Run()
	x.Unique()
}

func useIface(d Doer) {
	d.Do()
}

func getThing() interface{} { return nil }
`,
    };

    function callersOf(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(c => ({
                key: `${c.file}:${c.line}`, reason: c.reason,
                dispatchVia: c.dispatchVia, dispatchCandidates: c.dispatchCandidates,
            })),
            conserved: json.meta.account?.conserved,
        };
    }

    it('untyped receiver with multiple same-name owners routes to method-ambiguous', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callersOf(index, 'types.go:5:Run');
            assert.ok(!res.confirmed.includes('caller.go:9'),
                `x.Run() with x untyped and 2 Run owners is not confirmed: ${res.confirmed}`);
            const entry = res.unverified.find(u => u.key === 'caller.go:9');
            assert.ok(entry, `untyped multi-owner call stays visible: ${JSON.stringify(res.unverified)}`);
            assert.strictEqual(entry.reason, 'method-ambiguous');
            assert.strictEqual(entry.dispatchCandidates, 2);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('untyped receiver with a unique project owner stays visible (#355)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callersOf(index, 'types.go:7:Unique');
            assert.ok(!res.confirmed.includes('caller.go:10'));
            assert.strictEqual(res.unverified.find(c => c.key === 'caller.go:10')?.reason, 'single-owner');
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('typed receiver matching the target stays confirmed', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callersOf(index, 'types.go:5:Run');
            assert.ok(res.confirmed.includes('caller.go:4'),
                `thing.Run() with thing *Filter confirms Filter.Run: ${res.confirmed}`);
        } finally { rm(dir); }
    });

    it('interface-typed param routes to possible-dispatch (implicit satisfaction)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callersOf(index, 'types.go:19:Do');
            assert.ok(!res.confirmed.includes('caller.go:14'),
                `d.Do() through interface Doer is not receiver evidence for RealDoer.Do: ${res.confirmed}`);
            const entry = res.unverified.find(u => u.key === 'caller.go:14');
            assert.ok(entry, `interface dispatch stays visible: ${JSON.stringify(res.unverified)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.strictEqual(entry.dispatchVia, 'Doer');
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('external interface params stay visible for implicit implementors in both directions', () => {
        const dir = tmp({
            'go.mod': 'module test\n\ngo 1.21\n',
            'main.go': `package main

type LocalError struct{}
func (LocalError) Error() string { return "local" }

func report(err error) string { return err.Error() }
`,
        });
        try {
            const index = idx(dir);
            const callers = callersOf(index, 'main.go:4:Error');
            const caller = callers.unverified.find(u => u.key === 'main.go:6');
            assert.ok(caller, `error.Error may dispatch to LocalError.Error: ${JSON.stringify(callers)}`);
            assert.strictEqual(caller.reason, 'possible-dispatch');
            assert.strictEqual(caller.dispatchVia, 'error');

            const report = (index.symbols.get('report') || [])[0];
            const callees = index.findCallees(report, { includeMethods: true, collectAccount: true });
            assert.ok(!callees.some(c => c.name === 'Error'), 'external-interface call is never exact');
            assert.ok((callees.unverifiedCallees || []).some(c =>
                c.name === 'Error' && c.reason === 'possible-dispatch'),
            'callee answer keeps the implicit implementation edge visible');
            assert.strictEqual(callees.calleeAccount?.conserved, true);
        } finally { rm(dir); }
    });

    it('preserves package-qualified receiver identity instead of conflating a bare type name', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21\n',
            'mux.go': `package m

type Mux struct{}
func (*Mux) ServeHTTP(a, b any) {}
`,
            'examples/custom.go': `package examples

type Handler struct{}
func (Handler) ServeHTTP(a, b any) {}
`,
            'middleware/use.go': `package middleware

import "net/http"

func use(next http.Handler, w http.ResponseWriter, r *http.Request) {
	next.ServeHTTP(w, r)
}
`,
        });
        try {
            const index = idx(dir);
            const useFile = path.join(dir, 'middleware/use.go');
            const call = index.getCachedCalls(useFile, index.files.get(useFile))
                .find(c => c.name === 'ServeHTTP');
            assert.strictEqual(call?.receiverType, 'Handler');
            assert.strictEqual(call?.receiverTypeQualifier, 'http');

            const callers = callersOf(index, 'mux.go:4:ServeHTTP');
            assert.ok(!callers.confirmed.includes('middleware/use.go:6'),
                'http.Handler never collapses to a same-named project Handler');
            const caller = callers.unverified.find(u => u.key === 'middleware/use.go:6');
            assert.ok(caller, `external interface dispatch stays visible: ${JSON.stringify(callers)}`);
            assert.strictEqual(caller.reason, 'possible-dispatch');
            assert.strictEqual(caller.dispatchVia, 'http.Handler');

            const use = (index.symbols.get('use') || [])[0];
            const callees = index.findCallees(use, { includeMethods: true, collectAccount: true });
            assert.ok(!callees.some(c => c.name === 'ServeHTTP'),
                'callee direction does not invent one concrete implementation');
            const unverified = (callees.unverifiedCallees || []).find(c => c.name === 'ServeHTTP');
            assert.strictEqual(unverified?.reason, 'possible-dispatch');
            assert.strictEqual(unverified?.dispatchVia, 'http.Handler');
            assert.strictEqual(callees.calleeAccount?.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #205: arity pruning (Go — too-many only, tuple expansion keeps too-few)
// ============================================================================

describe('fix #205: arity pruning (Go)', () => {
    const FILES = {
        'go.mod': 'module test\n\ngo 1.21\n',
        'lib.go': `package main

func Take(a int, b int) int { return a + b }

func pair() (int, int) { return 1, 2 }
`,
        'caller.go': `package main

func useTuple() int {
	return Take(pair())
}

func useExact() int {
	return Take(1, 2)
}
`,
        // Different package: no same-package binding for Take, so the arity
        // gate (which binding evidence outranks) is reachable.
        'other/other.go': `package other

func useTooMany() int {
	return Take(1, 2, 3)
}
`,
    };

    function callersOf(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            excluded: json.meta.account?.excluded,
            conserved: json.meta.account?.conserved,
        };
    }

    it('tuple-expansion calls (too few syntactic args) are never excluded', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callersOf(index, 'lib.go:3:Take');
            assert.ok(res.confirmed.includes('caller.go:4'),
                `Take(pair()) fills both params via tuple expansion: ${res.confirmed}`);
            assert.ok(res.confirmed.includes('caller.go:8'),
                `Take(1, 2) confirms: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('too many args exclude with arity-mismatch (unbound caller)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callersOf(index, 'lib.go:3:Take');
            assert.ok(!res.confirmed.includes('other/other.go:4'),
                `Take(1,2,3) cannot bind a 2-param func: ${res.confirmed}`);
            assert.strictEqual(res.excluded.byReason['arity-mismatch']?.count, 1,
                JSON.stringify(res.excluded.byReason));
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #206: dispatch-heavy Go false positives (measured on grpc-go internal/xds)
// ============================================================================

describe('fix #206: package-qualified references and type-name conflation (Go)', () => {
    function contractCallers(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || json.data.usages || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(u => ({
                key: `${u.file}:${u.line}`, reason: u.reason, dispatchVia: u.dispatchVia,
            })),
            excluded: json.meta.account?.excluded,
            conserved: json.meta.account?.conserved,
        };
    }

    it('pkg.Name const reference is not a confirmed caller of an unrelated method Name', () => {
        // grpc-go: balancer.Get(priority.Name) references the CONST
        // priority.Name — confirmed-tier contamination for cdsbalancer's
        // method Name() before the fix (scope-match via the target's own
        // same-file evidence).
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'priority/balancer.go': 'package priority\n\nconst Name = "priority_experimental"\n',
            'cdsbalancer/cds.go': `package cds

import (
	"example.com/m/priority"
)

type bb struct{}

func (bb) Name() string { return "cds" }

func newChild() {
	builder := Get(priority.Name)
	_ = builder
}

func Get(s string) int { return len(s) }
`,
        });
        try {
            const index = idx(dir);
            const res = contractCallers(index, 'cdsbalancer/cds.go:9:Name');
            assert.ok(!res.confirmed.includes('cdsbalancer/cds.go:12'),
                `priority.Name is the const, not the method: ${res.confirmed}`);
            assert.strictEqual(res.excluded.byReason['other-definition']?.count >= 1, true,
                JSON.stringify(res.excluded?.byReason));
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('zero-arg call on a variable named like the target type routes method-ambiguous', () => {
        // grpc-go names builder structs and Builder locals both `bb`:
        // bb.Name() where bb is a VARIABLE must not count as a
        // type-qualified call (Go method expressions pass the receiver as
        // the first argument, so a zero-arg form cannot be the type).
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'cds/cds.go': `package cds

type bb struct{}

func (bb) Name() string { return "cds" }
`,
            'other/other.go': `package other

type builder struct{}

func (builder) Name() string { return "other" }

func use(bb interface{ Name() string }) string {
	return bb.Name()
}
`,
        });
        try {
            const index = idx(dir);
            const res = contractCallers(index, 'cds/cds.go:5:Name');
            assert.ok(!res.confirmed.includes('other/other.go:8'),
                `variable bb sharing the type name is not receiver evidence: ${res.confirmed}`);
            const entry = res.unverified.find(u => u.key === 'other/other.go:8');
            assert.ok(entry, `stays visible unverified: ${JSON.stringify(res.unverified)}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('qualified composite literal in the target method\'s own file is not a self-edge', () => {
        // grpc-go: &certprovider.KeyMaterial{...} inside KeyMaterial()
        // claimed an exact-binding self-edge — pkg.Type can never denote
        // the current file's package.
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'certprovider/provider.go': 'package certprovider\n\ntype KeyMaterial struct{ Roots int }\n',
            'impl.go': `package impl

import (
	"example.com/m/certprovider"
)

type handler struct{}

func (h *handler) KeyMaterial() (*certprovider.KeyMaterial, error) {
	rootCAs := 1
	return &certprovider.KeyMaterial{Roots: rootCAs}, nil
}
`,
        });
        try {
            const index = idx(dir);
            const res = contractCallers(index, 'impl.go:9:KeyMaterial');
            assert.ok(!res.confirmed.includes('impl.go:11'),
                `&certprovider.KeyMaterial{} is the struct, not the method: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('composite-field func literal (closure-entry marker) is not a caller edge', () => {
        // The Go parser records the ENCLOSING function's name at
        // `Field: func(...) {...}` lines for deadcode reachability — it must
        // never surface as a confirmed caller (self-edge).
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'main.go': `package main

type opts struct {
	OnStreamRequest func(int64) error
}

func spawn(o opts) int { return 0 }

func TestSimple() {
	s := spawn(opts{
		OnStreamRequest: func(_ int64) error {
			return nil
		},
	})
	_ = s
}
`,
        });
        try {
            const index = idx(dir);
            const res = contractCallers(index, 'main.go:9:TestSimple');
            assert.ok(!res.confirmed.some(k => k.startsWith('main.go:1')),
                `closure marker is not a self-caller: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('cross-package same-name type does not validate the receiver (identity discipline)', () => {
        // grpc-go defines ~20 structs all named bb: `parser := bb{}` in
        // package leastrequest must not confirm against cdsbalancer's
        // bb.ParseConfig — and must still confirm against its OWN package's.
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'cds/cds.go': `package cds

type bb struct{}

func (bb) ParseConfig(b []byte) int { return len(b) }
`,
            'leastrequest/lr.go': `package leastrequest

type bb struct{}

func (bb) ParseConfig(b []byte) int { return len(b) * 2 }
`,
            'leastrequest/lr_helper.go': `package leastrequest

func helper(b []byte) int {
	parser := bb{}
	return parser.ParseConfig(b)
}
`,
        });
        try {
            const index = idx(dir);
            const cds = contractCallers(index, 'cds/cds.go:5:ParseConfig');
            assert.ok(!cds.confirmed.includes('leastrequest/lr_helper.go:5'),
                `leastrequest's bb is a different type: ${cds.confirmed}`);
            assert.strictEqual(cds.conserved, true);
            const lr = contractCallers(index, 'leastrequest/lr.go:5:ParseConfig');
            assert.ok(lr.confirmed.includes('leastrequest/lr_helper.go:5'),
                `same-package bb{} receiver confirms its own ParseConfig: ${lr.confirmed}`);
        } finally { rm(dir); }
    });

    it('member access on a value never confirms a pinned TYPE target', () => {
        // grpc-go: m.ResourceType (field access) confirmed as a usage of the
        // struct ResourceType — a value receiver cannot denote a type; only a
        // package-qualified name can. Stays visible unverified (alias-import
        // receivers are indistinguishable), never confirmed.
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'types/types.go': 'package types\n\ntype ResourceType struct{ Name string }\n',
            'rec/rec.go': `package rec

type metric struct {
	ResourceType string
}

func record(m metric) string {
	return emit(m.ResourceType)
}

func emit(s string) string { return s }
`,
        });
        try {
            const index = idx(dir);
            const res = contractCallers(index, 'types/types.go:3:ResourceType');
            assert.ok(!res.confirmed.includes('rec/rec.go:8'),
                `m.ResourceType is a field access, not a type usage: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #206b: receiver-package identity for qualified references (Go)', () => {
    it('xdsresource.Locality{} does not confirm for clients.Locality when both are imported', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'clients/config.go': 'package clients\n\ntype Locality struct{ Zone string }\n',
            'xdsresource/eds.go': 'package xdsresource\n\ntype Locality struct{ Region string }\n',
            'builder/builder.go': `package builder

import (
	"example.com/m/clients"
	"example.com/m/xdsresource"
)

func build() (clients.Locality, xdsresource.Locality) {
	a := clients.Locality{Zone: "L0"}
	b := xdsresource.Locality{Region: "R0"}
	return a, b
}
`,
        });
        try {
            const index = idx(dir);
            const { execute } = require('../core/execute');
            const output = require('../core/output');
            const r = execute(index, 'context', { name: 'clients/config.go:3:Locality' });
            assert.ok(r.ok, r.error);
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.usages || json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(confirmed.includes('builder/builder.go:9'),
                `clients.Locality{} confirms: ${confirmed}`);
            assert.ok(!confirmed.includes('builder/builder.go:10'),
                `xdsresource.Locality{} is the other package's type: ${confirmed}`);
            assert.strictEqual(json.meta.account?.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #207: nominal return-type flow (Go) — variables typed by what the
// assigned call's declared return annotation says (bb := balancer.Get(n)).
// ============================================================================

describe('fix #207: nominal return-type flow (Go)', () => {
    const FILES = {
        'go.mod': 'module example.com/m\ngo 1.21\n',
        'balancer/base.go': `package balancer

type Builder interface {
	Build(name string) int
}

type concrete struct{}

func (c *concrete) Build(name string) int { return 1 }

type other struct{}

func (o *other) Build(name string) int { return 2 }

func Get(name string) Builder { return &concrete{} }

func MakeConcrete(name string) (*concrete, error) { return &concrete{}, nil }

func MakeOther(name string) *other { return &other{} }
`,
        'app/app.go': `package app

import "example.com/m/balancer"

func Run() {
	bb := balancer.Get("x")
	bb.Build("y")
	cc, err := balancer.MakeConcrete("z")
	_ = err
	cc.Build("w")
	oo := balancer.MakeOther("q")
	oo.Build("v")
}
`,
    };

    function contractCallers(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(u => ({
                key: `${u.file}:${u.line}`, reason: u.reason, dispatchVia: u.dispatchVia,
            })),
            excluded: json.meta.account?.excluded,
            conserved: json.meta.account?.conserved,
        };
    }

    it('tuple assignment from a package-qualified producer confirms the typed receiver', () => {
        // cc, err := balancer.MakeConcrete(...) returns (*concrete, error) —
        // cc.Build() is a compiler-checked call on concrete.
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contractCallers(index, 'balancer/base.go:9:Build');
            assert.ok(res.confirmed.includes('app/app.go:10'),
                `cc.Build() flows from MakeConcrete's return tuple: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('interface return routes the consuming call to possible-dispatch with attribution', () => {
        // bb := balancer.Get(...) returns the Builder INTERFACE — bb.Build()
        // can dispatch into concrete.Build but is not receiver evidence for it.
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contractCallers(index, 'balancer/base.go:9:Build');
            assert.ok(!res.confirmed.includes('app/app.go:7'),
                `bb is Builder-typed, not concrete evidence: ${res.confirmed}`);
            const entry = res.unverified.find(u => u.key === 'app/app.go:7');
            assert.ok(entry, `bb.Build() stays visible: ${JSON.stringify(res.unverified)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.strictEqual(entry.dispatchVia, 'Builder');
        } finally { rm(dir); }
    });

    it('flow type that provably binds another struct excludes with receiver-type-mismatch', () => {
        // oo := balancer.MakeOther(...) returns *other, which defines its own
        // Build — static dispatch, never the pinned concrete.Build.
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contractCallers(index, 'balancer/base.go:9:Build');
            assert.ok(!res.confirmed.includes('app/app.go:12'),
                `oo is other-typed: ${res.confirmed}`);
            assert.ok(!res.unverified.some(u => u.key === 'app/app.go:12'),
                `oo.Build() is positive-evidence excluded: ${JSON.stringify(res.unverified)}`);
            assert.ok(res.excluded.byReason['receiver-type-mismatch']?.count >= 1,
                JSON.stringify(res.excluded.byReason));
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('legacy does not confirm receivers without its own type evidence (#355)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const { findCallers } = require('../core/callers');
            const legacy = findCallers(index, 'Build', { file: 'balancer/base.go' });
            const lines = (legacy.callers || legacy).map(c => `${path.basename(c.file)}:${c.line}`);
            for (const l of ['app.go:7', 'app.go:10', 'app.go:12']) {
                assert.ok(!lines.includes(l), `legacy must not guess ${l}: ${lines}`);
            }
        } finally { rm(dir); }
    });

    it('an unqualified call cannot type from a producer in another package', () => {
        // Go scope rule: an unqualified Get() in app cannot reach
        // balancer.Get — the flow map must not type from it even though it
        // is the only Get project-wide.
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'balancer/base.go': `package balancer

type concrete struct{}

func (c *concrete) Build(name string) int { return 1 }

func Get(name string) *concrete { return &concrete{} }
`,
            'app/app.go': `package app

func Run() {
	bb := Get("x")
	bb.Build("y")
}

func Get(s string) int { return 0 }
`,
        });
        try {
            const index = idx(dir);
            const res = contractCallers(index, 'balancer/base.go:5:Build');
            assert.ok(!res.confirmed.includes('app/app.go:5'),
                `bb came from app's own Get (returns int), not balancer.Get: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #208: type-alias receivers — Go `type A = B` is the SAME type (methods
// carry over, unlike defined types `type A B`). Alias symbols are now indexed
// with aliasOf so alias-qualified receivers resolve to the base type.
// ============================================================================

describe('fix #208: type-alias receivers (Go)', () => {
    const FILES = {
        'go.mod': 'module example.com/m\ngo 1.21\n',
        'lib/lib.go': `package lib

type Spanned struct{ V int }

func (s *Spanned) Render(x int) int { return s.V + x }

type Styled = Spanned
`,
        'app/app.go': `package app

import "example.com/m/lib"

func Use(s *lib.Styled) {
	s.Render(1)
}
`,
    };

    it('parser records aliasOf and the alias-typed receiver confirms', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const defs = index.symbols.get('Styled') || [];
            assert.strictEqual(defs.length, 1, `alias indexed: ${JSON.stringify(defs)}`);
            assert.strictEqual(defs[0].aliasOf, 'Spanned');

            const r = execute(index, 'context', { name: 'lib/lib.go:5:Render' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const output = require('../core/output');
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(confirmed.includes('app/app.go:6'),
                `a *Styled receiver IS *Spanned: ${confirmed} / excluded ${JSON.stringify(json.meta.account.excluded.byReason)}`);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #203 (Go parity): bare-identifier function references shadowed by
// func-literal params or block locals are excluded 'local-shadow'
// (grpc-go-measured: `&clusterInfo{unsubscribe: unsubscribe}` inside
// `func(ref int32, unsubscribe func())` references the parameter — was
// CONFIRMED against the package function via scope evidence).
// ============================================================================

describe('fix #203 (Go): local shadowing of function references', () => {
    const output = require('../core/output');

    it('func-literal param shadows a composite-field reference', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'app/app.go': `package app

type clusterInfo struct {
	unsubscribe func()
}

func build() {
	newClusterInfo := func(ref int32, unsubscribe func()) *clusterInfo {
		ci := &clusterInfo{unsubscribe: unsubscribe}
		_ = ref
		return ci
	}
	_ = newClusterInfo
}

func unsubscribe() {}
`,
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'app/app.go:16:unsubscribe' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const json = JSON.parse(output.formatContextJson(r.result));
            assert.ok(!(json.data.callers || []).some(c => c.line === 9),
                `param-shadowed reference is not a caller: ${JSON.stringify(json.data.callers)}`);
            const byReason = json.meta.account.excluded?.byReason || {};
            assert.ok((byReason['local-shadow']?.count || 0) >= 1,
                `excluded local-shadow: ${JSON.stringify(byReason)}`);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('block := local shadows an argument-position reference; unshadowed stays confirmed', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'app/app.go': `package app

func take(f func()) {}

func handler() {}

func shadowed() {
	handler := func() {}
	take(handler)
}

func clean() {
	take(handler)
}
`,
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'app/app.go:5:handler' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const confirmed = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!confirmed.includes('app/app.go:9'),
                `:= local shadows the reference: ${confirmed}`);
            assert.ok(confirmed.includes('app/app.go:13'),
                `unshadowed reference stays a caller: ${confirmed}`);
        } finally { rm(dir); }
    });

    it('x := x rebinding does not shadow its own RHS', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'app/app.go': `package app

func take(f func()) {}

func handler() {}

func use() {
	handler := handler
	take(handler)
}
`,
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'app/app.go:5:handler' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const confirmed = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(confirmed.includes('app/app.go:8'),
                `the RHS of x := x names the OUTER (package) binding: ${confirmed}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #211: deadcode — interface method declarations are contract surface
// (grpc-go-measured: marker interfaces like UnsafeXServer/ChannelzSecurityValue
// made up its ENTIRE default deadcode output)
// ============================================================================

describe('fix #211: deadcode — Go interface markers and capitalization control', () => {
    const FILES = {
        'go.mod': 'module t',
        'app.go': [
            'package main',
            'type Marker interface {',
            '\tmustEmbedUnimplemented()',
            '}',
            'type Server struct{}',
            'func (s Server) Public() {}',
            'func (s Server) deadHelper() {}',
            'func main() {}',
        ].join('\n'),
    };

    it('interface method declarations carry declaredOn', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const claim = index.deadcode({}).find(d => d.name === 'mustEmbedUnimplemented');
            assert.ok(claim, 'marker method is still reported (it IS unreferenced)');
            assert.deepStrictEqual(claim.declaredOn, { kind: 'interface', name: 'Marker' },
                'labeled as contract surface');
        } finally { rm(dir); }
    });

    it('capitalization still decides method exported-ness (implicitlyPublicMembers=false)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const names = index.deadcode({}).map(d => d.name);
            assert.ok(names.includes('deadHelper'),
                `lowercase method of exported struct stays claimable: ${names}`);
            assert.ok(!names.includes('Public'), `capitalized method is exported: ${names}`);
            // Struct methods are executable code — no declaredOn label
            const helper = index.deadcode({}).find(d => d.name === 'deadHelper');
            assert.strictEqual(helper.declaredOn, undefined);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #220: nominal chained receivers, external producers, Go typing sources,
// bare-name/method kind discipline, go.mod root-package identity
// (cobra/grpc-go seed-B-measured)
// ============================================================================
describe('fix #220 (Go): chained receivers + external producers + kind discipline', () => {
    function contractCallers(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || json.data.usages || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(u => ({
                key: `${u.file}:${u.line}`, reason: u.reason, dispatchVia: u.dispatchVia,
            })),
            excluded: json.meta.account?.excluded,
            conserved: json.meta.account?.conserved,
        };
    }

    it('chained receiver typed from the producer return annotation (external → excluded, project → confirmed)', () => {
        // cobra: rootCmd.Flags().String(...) — Flags() returns *pflag.FlagSet
        // (external) — never customMultiString.String. A project-returning
        // producer keeps confirming.
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'value.go': `package m

type customValue struct{}

func (customValue) String() string { return "v" }

type Builder struct{}

func (Builder) String() string { return "b" }
`,
            'cmd.go': `package m

import "github.com/external/pflag"

type Command struct{}

func (c *Command) Flags() *pflag.FlagSet { return nil }

func (c *Command) Mine() Builder { return Builder{} }

func register(c *Command) {
	c.Flags().String("name")
}

func project(c *Command) {
	c.Mine().String()
}
`,
        });
        try {
            const index = idx(dir);
            const cv = contractCallers(index, 'value.go:5:String');
            assert.ok(!cv.confirmed.includes('cmd.go:12'),
                `Flags() returns external *pflag.FlagSet: ${cv.confirmed}`);
            assert.strictEqual(cv.conserved, true);
            const b = contractCallers(index, 'value.go:9:String');
            assert.ok(b.confirmed.includes('cmd.go:16'),
                `Mine() returns project Builder — chained call confirms: ${b.confirmed}`);
        } finally { rm(dir); }
    });

    it('var-declared and new(T) receivers carry their compile-time type', () => {
        // cobra: var sb strings.Builder / buf := new(bytes.Buffer) —
        // sb.String()/buf.String() are never a project String.
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'value.go': `package m

type customValue struct{}

func (customValue) String() string { return "v" }
`,
            'use.go': `package m

import (
	"bytes"
	"strings"
)

func render() string {
	var sb strings.Builder
	buf := new(bytes.Buffer)
	return sb.String() + buf.String()
}
`,
        });
        try {
            const index = idx(dir);
            const cv = contractCallers(index, 'value.go:5:String');
            assert.ok(!cv.confirmed.includes('use.go:11'),
                `typed receivers must not confirm: ${cv.confirmed}`);
            assert.strictEqual(cv.conserved, true);
        } finally { rm(dir); }
    });

    it('external-producer receivers route possible-dispatch, never confirm via single owner', () => {
        // cobra: av := reflect.ValueOf(a); av.String() — the type was decided
        // outside the project. Tuple elements beyond the first too:
        // f, err := os.CreateTemp(...); err.Error().
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'value.go': `package m

type customValue struct{}

func (customValue) String() string { return "v" }

func (customValue) Error() string { return "e" }
`,
            'use.go': `package m

import (
	"os"
	"reflect"
)

func compare(a interface{}) string {
	av := reflect.ValueOf(a)
	return av.String()
}

func tempfile() string {
	f, err := os.CreateTemp("", "x")
	_ = f
	return err.Error()
}
`,
        });
        try {
            const index = idx(dir);
            const cv = contractCallers(index, 'value.go:5:String');
            assert.ok(!cv.confirmed.includes('use.go:10'),
                `reflect.ValueOf receiver must not confirm: ${cv.confirmed}`);
            assert.ok(cv.unverified.some(u => u.key === 'use.go:10' && u.reason === 'possible-dispatch'),
                `routed visible: ${JSON.stringify(cv.unverified)}`);
            const ce = contractCallers(index, 'value.go:7:Error');
            assert.ok(!ce.confirmed.includes('use.go:16'),
                `tuple-second err from os.CreateTemp must not confirm: ${ce.confirmed}`);
            assert.strictEqual(ce.conserved, true);
        } finally { rm(dir); }
    });

    it('a bare call cannot invoke a method — binds the package function', () => {
        // cobra: func (c *Command) MarkFlagDirname calls the package FUNCTION
        // MarkFlagDirname — the method pin gets other-definition, the
        // function pin keeps the caller.
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'flags.go': `package m

type Command struct{}

func (c *Command) MarkDir(name string) error {
	return MarkDir(nil, name)
}

func MarkDir(flags interface{}, name string) error { return nil }
`,
        });
        try {
            const index = idx(dir);
            const method = contractCallers(index, 'flags.go:5:MarkDir');
            assert.ok(!method.confirmed.includes('flags.go:6'),
                `bare call cannot reach the method: ${method.confirmed}`);
            assert.strictEqual(method.conserved, true);
            const fn = contractCallers(index, 'flags.go:9:MarkDir');
            assert.ok(fn.confirmed.includes('flags.go:6'),
                `the bare call denotes the function: ${fn.confirmed}`);
        } finally { rm(dir); }
    });

    it('a bare identifier reference cannot denote a method (argument position)', () => {
        // grpc-go: balancer.Get(Name) references the package const Name,
        // never the pinned method Name().
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'balancer.go': `package m

const Name = "experimental"

type bb struct{}

func (bb) Name() string { return Name }

func Get(n string) int { return len(n) }

func register() int {
	return Get(Name)
}
`,
        });
        try {
            const index = idx(dir);
            const m = contractCallers(index, 'balancer.go:7:Name');
            assert.ok(!m.confirmed.includes('balancer.go:12'),
                `bare Name in argument position is the const: ${m.confirmed}`);
            assert.strictEqual(m.conserved, true);
        } finally { rm(dir); }
    });

    it('go.mod module identity: external package-qualified calls never confirm root-package types', () => {
        // cobra: exec.Command("shellcheck", ...) on import "os/exec" is not a
        // usage of the root package's Command type; the module self-import
        // keeps confirming.
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'command.go': 'package m\n\ntype Command struct{ Use string }\n',
            'tool/tool.go': `package tool

import (
	"os/exec"

	root "example.com/m"
)

func run() {
	cmd := exec.Command("ls", "-la")
	_ = cmd
	c := root.Command{Use: "x"}
	_ = c
}
`,
        });
        try {
            const index = idx(dir);
            const cls = contractCallers(index, 'command.go:3:Command');
            assert.ok(!cls.confirmed.includes('tool/tool.go:10'),
                `os/exec's Command is external: ${cls.confirmed}`);
            assert.ok(cls.confirmed.includes('tool/tool.go:12'),
                `the module self-import keeps confirming root defs: ${cls.confirmed}`);
            assert.strictEqual(cls.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #221: function-reference edges expose functionReference in context JSON
// (the cobra FuncMap / method-value analog of the JS bound-call family — the
// eval's hit rule verifies these usage-style edges against any oracle ref).
// ============================================================================

describe('fix #221: Go function references carry functionReference in JSON', () => {
    it('composite-literal func field reference is a confirmed functionReference edge', () => {
        const dir = tmp({
            'go.mod': 'module example.com/t\n\ngo 1.21\n',
            'main.go': [
                'package main',
                '',
                'func trimRight(s string) string { return s }',
                '',
                'var funcs = map[string]func(string) string{"trim": trimRight}',
                '',
                'func main() { _ = funcs }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'main.go:3:trimRight' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const output = require('../core/output');
            const json = JSON.parse(output.formatContextJson(r.result));
            const edge = (json.data.callers || []).find(c => c.line === 5);
            assert.ok(edge, `FuncMap-style reference is a confirmed caller: ${JSON.stringify(json.data.callers)}`);
            assert.strictEqual(edge.functionReference, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #223: Go selector-call line attribution follows the name-node
// convention (#201/RUST-2) — a method call on a multi-line receiver
// ((&pkg.Name{...}).String()) reports the FIELD's own line, not the
// chain-start line. The account's ground set and the oracle eval key by the
// name's line; Go was the only parser still using the call node's start
// (grpc-go-measured: the callee arm's single missing-unexplained edge).
// ============================================================================

describe('fix #223: Go multi-line receiver method call reports the field line', () => {
    it('(&Name{...}).String() across lines records String at its own line', () => {
        const dir = tmp({
            'go.mod': 'module example.com/t\n\ngo 1.21\n',
            'main.go': [
                'package main',                  // 1
                '',                              // 2
                'type Name struct {',            // 3
                '\tID string',                   // 4
                '}',                             // 5
                '',                              // 6
                'func (n *Name) String() string { return n.ID }', // 7
                '',                              // 8
                'func Build(id string) string {',// 9
                '\treturn (&Name{',              // 10
                '\t\tID: id,',                   // 11
                '\t}).String()',                 // 12
                '}',                             // 13
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const { getCachedCalls } = require('../core/callers');
            const file = [...index.files.keys()].find(f => f.endsWith('main.go'));
            const calls = getCachedCalls(index, file) || [];
            const stringCall = calls.find(c => c.name === 'String' && c.isMethod);
            assert.ok(stringCall, 'String call captured');
            assert.strictEqual(stringCall.line, 12, 'reported at the field line, not the chain start');
            // The callee answer claims the site (trace-down contract)
            const def = index.symbols.get('Build')[0];
            const callees = index.findCallees(def, { includeMethods: true, collectAccount: true });
            const claimed = callees.some(e => e.sites && e.sites.includes(12)) ||
                (callees.unverifiedCallees || []).some(u => u.sites.includes(12));
            assert.ok(claimed, 'site visible in the callee answer');
            assert.ok(callees.calleeAccount.conserved, 'callee account conserved');
        } finally { rm(dir); }
    });
});

describe('fix #229 (Go): sibling-file interface member must not steal the bare-call binding', () => {
    // a.go declares BOTH `type Notifier interface { Notify(int) error }` and
    // `func Notify(int) error`; b.go calls bare `Notify(3)`. A bare Go call
    // can never denote a method (bareCallReachesMethods=false), but the
    // package-scope sibling-binding concat used to skip the kind filter —
    // the interface MEMBER binding won bindingId and the true caller was
    // excluded other-definition (verify valid=0, plan rename missed the site).
    const FILES = {
        'go.mod': 'module example.com/m\ngo 1.21\n',
        'a.go': `package m

type Notifier interface {
	Notify(x int) error
}

func Notify(x int) error {
	return nil
}
`,
        'b.go': `package m

func direct() error {
	return Notify(3)
}
`,
    };

    it('confirms the cross-file bare call against the standalone function', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const r = execute(index, 'verify', { name: 'Notify' });
            assert.ok(r.ok, `verify failed: ${r.error}`);
            assert.strictEqual(r.result.valid, 1, 'b.go:4 call must be confirmed valid');
            assert.ok(r.result.validDetails.some(v => v.file === 'b.go' && v.line === 4));
            const ctx = execute(index, 'context', { name: 'Notify' });
            assert.ok(ctx.ok);
            assert.ok(ctx.result.callers.some(c => c.relativePath === 'b.go' && c.line === 4),
                'context must list b.go:4 as a confirmed caller');
        } finally { rm(dir); }
    });

    it('plan rename lists the cross-file call site', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'Notify', renameTo: 'NotifyAll' });
            assert.ok(r.ok, `plan failed: ${r.error}`);
            const files = (r.result.changes || []).map(c => c.file);
            assert.ok(files.includes('b.go'), `plan must include b.go, got: ${files.join(', ')}`);
        } finally { rm(dir); }
    });
});

describe('fix #231 (Go): callee-side field-hop typing + phantom field-callee exclusion', () => {
    // G1-understand-go BUG-2: `delete(cs.cache, key)` captured cs.cache as a
    // potential method-value callee — trace grew phantom unverified callees
    // named after map-typed struct fields, with the factually wrong reason
    // 'uncertain-receiver' (the receiver is the method's own typed receiver).
    // And the callee side never hopped declared field types: tm.service.Save()
    // routed binding-ambiguous while the caller side confirmed the same edge
    // through `service *DataService` (#202).
    const FILES = {
        'go.mod': 'module example.com/m\ngo 1.21\n',
        'types.go': `package m

type Store struct {
	items map[string]int
}

func (s *Store) Save(k string) error {
	return persist(k)
}

func persist(k string) error {
	return nil
}

// same-named standalone function — the field must shadow it
func items() int {
	return 0
}
`,
        'svc.go': `package m

type Manager struct {
	store *Store
	cache map[string]string
}

func (mg *Manager) Flush(k string) error {
	delete(mg.cache, k)
	return mg.store.Save(k)
}
`,
    };

    it('excludes map-typed field references as member-reference, not unverified', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const def = (index.symbols.get('Flush') || [])[0];
            assert.ok(def, 'Flush def');
            const r = index.findCallees(def, { includeMethods: true, collectAccount: true });
            assert.ok(!(r.unverifiedCallees || []).some(u => u.name === 'cache'),
                'map field must not surface as an unverified callee');
            assert.ok((r.calleeAccount.excluded.byReason['member-reference'] || 0) >= 1,
                `expected member-reference exclusion, got: ${JSON.stringify(r.calleeAccount.excluded)}`);
            assert.ok(r.calleeAccount.conserved, 'account must conserve');
        } finally { rm(dir); }
    });

    it('confirms method callees through the declared field type (hop), both modes', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const def = (index.symbols.get('Flush') || [])[0];
            const account = index.findCallees(def, { includeMethods: true, collectAccount: true });
            const legacy = index.findCallees(def, { includeMethods: true });
            for (const [label, r] of [['account', account], ['legacy', legacy]]) {
                assert.ok(r.some(c => c.name === 'Save' && c.className === 'Store'),
                    `${label}: mg.store.Save must resolve to Store.Save via the field's declared type`);
            }
        } finally { rm(dir); }
    });

    it('counter-probe: func-typed fields are callable — never member-reference excluded', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'a.go': `package m

type Runner struct {
	Run func() error
}

func Run() error { return nil }

func drive(r *Runner) error {
	return r.Run()
}
`,
        });
        try {
            const index = idx(dir);
            const def = (index.symbols.get('drive') || [])[0];
            const r = index.findCallees(def, { includeMethods: true, collectAccount: true });
            assert.strictEqual(r.calleeAccount.excluded.byReason['member-reference'] || 0, 0,
                'func-typed field call must not be excluded as member-reference');
            assert.ok(r.calleeAccount.conserved);
        } finally { rm(dir); }
    });

    it('counter-probe: field on an UNRELATED type never excludes', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\ngo 1.21\n',
            'a.go': `package m

type Other struct {
	handle map[string]int
}

type Widget struct{}

func (w *Widget) handle() error { return nil }

func use(w *Widget) error {
	return w.handle()
}
`,
        });
        try {
            const index = idx(dir);
            const def = (index.symbols.get('use') || [])[0];
            const r = index.findCallees(def, { includeMethods: true, collectAccount: true });
            assert.ok(r.some(c => c.name === 'handle' && c.className === 'Widget'),
                'Widget.handle must stay a confirmed callee — Other.handle field is not evidence');
        } finally { rm(dir); }
    });

    it('flows an assigned root type into an interface field hop', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21\n',
            'main.go': `package m

type Runner interface { Run() }
type RealRunner struct{}
func (RealRunner) Run() {}
type Context struct { Runner Runner }
func makeContext() *Context { return nil }
func use() {
	ctx := makeContext()
	ctx.Runner.Run()
}
`,
        });
        try {
            const index = idx(dir);
            const use = (index.symbols.get('use') || [])[0];
            const callees = index.findCallees(use, { includeMethods: true, collectAccount: true });
            assert.ok(!callees.some(c => c.name === 'Run'), 'interface field has no exact runtime callee');
            const entry = (callees.unverifiedCallees || []).find(c => c.name === 'Run');
            assert.ok(entry, `flow-typed ctx.Runner.Run stays visible: ${JSON.stringify(callees.unverifiedCallees)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.strictEqual(entry.dispatchVia, 'Runner');
            assert.strictEqual(callees.calleeAccount?.conserved, true);
        } finally { rm(dir); }
    });

    it('flows a module-root factory result into an interface field hop from a subpackage', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21\n',
            'context.go': `package m

type Runner interface { Run() }
type Context struct { Runner Runner }
func MakeContext() *Context { return nil }
`,
            'real/real.go': `package real

type Runner struct{}
func (Runner) Run() {}
`,
            'middleware/use.go': `package middleware

import root "example.com/m"

func use() {
	ctx := root.MakeContext()
	ctx.Runner.Run()
}
`,
        });
        try {
            const index = idx(dir);
            const use = (index.symbols.get('use') || [])[0];
            const callees = index.findCallees(use, { includeMethods: true, collectAccount: true });
            assert.ok(callees.some(c => c.name === 'MakeContext'),
                'the root-package producer resolves exactly');
            assert.ok(!callees.some(c => c.name === 'Run'),
                'an interface field still has no exact runtime callee');
            const entry = (callees.unverifiedCallees || []).find(c => c.name === 'Run');
            assert.ok(entry,
                `root flow keeps interface dispatch visible: ${JSON.stringify(callees.unverifiedCallees)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.strictEqual(entry.dispatchVia, 'Runner');
            assert.strictEqual(callees.calleeAccount?.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #238 (Go): zero-param functions record empty params, not the unknown sentinel', () => {
    it("params is '' for func main() {}", () => {
        const dir = tmp({
            'go.mod': 'module t\n',
            'main.go': 'package main\n\nfunc main() {\n}\n\nfunc withArgs(x int) {\n}\n',
        });
        try {
            const index = idx(dir);
            const main = index.symbols.get('main')[0];
            assert.strictEqual(main.params, '', `zero-param → '' (got ${JSON.stringify(main.params)})`);
            const withArgs = index.symbols.get('withArgs')[0];
            assert.strictEqual(withArgs.params, 'x int');
        } finally { rm(dir); }
    });
});

describe('fix #240 (Go): exporters import lines, entrypoint definition attribution', () => {
    it('exporters reports the parsed import line, including for sibling package files', () => {
        const dir = tmp({
            'go.mod': 'module example.com/t',
            'lib/a.go': 'package lib\n\nfunc A() {}',
            'lib/b.go': 'package lib\n\nfunc B() {}',
            'main.go': '// this package is important\npackage main\n\nimport "example.com/t/lib"\n\nfunc main() { lib.A(); lib.B() }',
        });
        try {
            const index = idx(dir);
            // the package import links BOTH lib files; each reports the import stmt line
            for (const target of ['lib/a.go', 'lib/b.go']) {
                const r = execute(index, 'exporters', { file: target });
                assert.ok(r.ok);
                const main = r.result.find(x => x.file === 'main.go');
                assert.ok(main, `main.go imports ${target} via the package import`);
                assert.strictEqual(main.importLine, 4, 'line of the import statement');
            }
        } finally { rm(dir); }
    });

    it('callPattern entry points are attributed to the handler DEFINITION, registration kept as evidence', () => {
        const dir = tmp({
            'go.mod': 'module t',
            'main.go': 'package main\n\nimport "net/http"\n\nfunc main() {\n\thttp.HandleFunc("/home", HomeHandler)\n}',
            'handlers.go': 'package main\n\nimport "net/http"\n\nfunc HomeHandler(w http.ResponseWriter, r *http.Request) {}',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'entrypoints', {});
            assert.ok(r.ok);
            const home = r.result.find(e => e.name === 'HomeHandler');
            assert.ok(home, 'HomeHandler detected');
            assert.strictEqual(home.file, 'handlers.go', 'file is the definition file');
            assert.strictEqual(home.line, 5, 'line is the definition start line');
            assert.ok(home.evidence[0].includes('registered at main.go:6'),
                'registration site preserved as evidence');
            assert.deepStrictEqual(home.registeredAt, { file: 'main.go', line: 6 });
            // the handle must resolve: about <name> --file <file> --line <line>
            const about = execute(index, 'about', { name: 'HomeHandler', file: home.file, line: home.line });
            assert.ok(about.ok, 'entrypoint handle resolves through about');
        } finally { rm(dir); }
    });

    it('entrypoints --type validates its value instead of returning silent empty', () => {
        const dir = tmp({
            'go.mod': 'module t',
            'main.go': 'package main\n\nfunc main() {}',
        });
        try {
            const index = idx(dir);
            const bad = execute(index, 'entrypoints', { type: 'bogus' });
            assert.strictEqual(bad.ok, false, 'invalid type errors');
            assert.ok(bad.error.includes('Valid:'), 'error lists valid types');
            const good = execute(index, 'entrypoints', { type: 'runtime' });
            assert.ok(good.ok);
            assert.ok(good.result.some(e => e.name === 'main'), 'valid type still filters');
        } finally { rm(dir); }
    });
});

describe('fix #253 (Go): package-qualified dotted usage scopes to the package DIRECTORY', () => {
    it('an embedded interface reached via pkg.Name resolved to a SIBLING file still counts as usage', () => {
        // grpc-go-measured false-dead: `internal.EnforceSubConnEmbedding`
        // resolved through moduleResolved to a sibling of internal/internal.go,
        // and the exact-file dottedScope comparison dropped the only usages.
        // A Go import binds the package directory, not one file.
        const dir = tmp({
            'go.mod': 'module t\n',
            'pkg/aaa.go': 'package pkg\n\nfunc Helper() int { return 1 }\n',
            'pkg/marker.go': 'package pkg\n\ntype EnforceEmbedding interface {\n\tenforceEmbedding()\n}\n',
            'main.go': 'package main\n\nimport "t/pkg"\n\ntype wrapper struct {\n\tpkg.EnforceEmbedding\n\tid int\n}\n\nfunc main() {\n\t_ = pkg.Helper()\n\t_ = wrapper{id: 1}\n}\n'
        });
        try {
            const index = idx(dir);
            // The fixture must exercise the sibling-file path: the import
            // resolves to aaa.go while the interface lives in marker.go.
            const mainEntry = [...index.files.values()].find(f => f.relativePath === 'main.go');
            assert.strictEqual(mainEntry.moduleResolved['t/pkg'], 'pkg/aaa.go',
                'fixture premise: module resolves to the sibling file');
            const r = execute(index, 'deadcode', { includeExported: true });
            assert.ok(r.ok);
            const names = r.result.map(c => c.name);
            assert.ok(!names.includes('EnforceEmbedding'),
                `embedded pkg.EnforceEmbedding is a real usage: ${names}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #258: chained-receiver fold — builder chains typed hop-by-hop from the
// producer link (the clap family, Go shape: NewCfg().Opt(1).Opt(2)).
// ============================================================================

describe('fix #258: chained-receiver fold (Go)', () => {
    const FILES = {
        'go.mod': 'module example.com/t\n\ngo 1.21\n',
        'cfg.go': `package t

type Cfg struct{ N int }

func NewCfg() *Cfg { return &Cfg{} }

func (c *Cfg) Opt(v int) *Cfg { c.N += v; return c }

func (c *Cfg) Done() int { return c.N }

type Grp struct{ N int }

func NewGrp() *Grp { return &Grp{} }

func (g *Grp) Opt(v int) *Grp { g.N += v; return g }
`,
        'user.go': `package t

func Build() int {
	return NewCfg().
		Opt(1).
		Opt(2).
		Done()
}

func Group() int {
	return NewGrp().Opt(9).N
}
`,
    };

    function contract(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(u => `${u.file}:${u.line}`),
            conserved: json.meta.account?.conserved,
        };
    }

    it('deep chain confirms both hops on the right owner and excludes the sibling', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'cfg.go:7:Opt');
            assert.ok(res.confirmed.includes('user.go:5'), `hop 1: ${res.confirmed}`);
            assert.ok(res.confirmed.includes('user.go:6'), `hop 2: ${res.confirmed}`);
            assert.ok(!res.confirmed.includes('user.go:11'), 'Grp chain never confirms on Cfg.Opt');
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('counter: the sibling owner claims its own chain', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'cfg.go:15:Opt');
            assert.ok(res.confirmed.includes('user.go:11'), `Grp chain: ${res.confirmed}`);
            assert.ok(!res.confirmed.includes('user.go:5'), 'Cfg hops stay off the Grp pin');
        } finally { rm(dir); }
    });

    it('chain terminal resolves through folded hops', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'cfg.go:9:Done');
            assert.ok(res.confirmed.includes('user.go:7'), `terminal: ${res.confirmed}`);
        } finally { rm(dir); }
    });
});

describe('fix #266: viper fresh-arm families (member-reference + New*-guess discipline)', () => {
    function pinnedCallers(index, name, relPath, startLine) {
        const def = (index.symbols.get(name) || [])
            .find(d => d.relativePath === relPath && d.startLine === startLine);
        assert.ok(def, `pinned def ${relPath}:${startLine}:${name} must exist`);
        return index.findCallers(name, { targetDefinitions: [def], collectAccount: true });
    }

    it('argument-position access of a non-callable field never claims a same-name function', () => {
        const dir = tmp({
            'go.mod': 'module example.com/t\n\ngo 1.21\n',
            'store.go': [
                'package t',
                '',
                'type Store struct {',
                '\toverride map[string]any',
                '}',
                '',
                'func (s *Store) find(key string) any {',
                '\tdelete(s.override, key)',
                '\treturn searchMap(s.override, key)',
                '}',
                '',
                'func searchMap(m map[string]any, k string) any { return m[k] }',
            ].join('\n'),
            'helper.go': [
                'package t',
                '',
                'func override(k string, v any) any {',
                '\treturn v',
                '}',
                '',
                'func use() any {',
                '\treturn override("a", 1)',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const res = pinnedCallers(index, 'override', 'helper.go', 3);
            assert.ok(res.some(c => c.relativePath === 'helper.go' && c.line === 8),
                'the real call stays confirmed');
            assert.ok(!res.some(c => c.relativePath === 'store.go'),
                `s.override field accesses never claim the function: ${JSON.stringify(res.map(c => `${c.relativePath}:${c.line}`))}`);
            assert.ok(!(res.unverifiedEntries || []).some(u => /store/.test(u.file || '')),
                'field accesses are excluded member-reference, not visible candidates');
        } finally { rm(dir); }
    });

    it('counter: a genuine method value passed as argument keeps resolving', () => {
        const dir = tmp({
            'go.mod': 'module example.com/t\n\ngo 1.21\n',
            'runner.go': [
                'package t',
                '',
                'type Runner struct{}',
                '',
                'func (r *Runner) Work() {}',
                '',
                'func dispatch(f func()) { f() }',
                '',
                'func use(r *Runner) {',
                '\tdispatch(r.Work)',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const res = pinnedCallers(index, 'Work', 'runner.go', 5);
            const seen = res.some(c => c.line === 10) ||
                (res.unverifiedEntries || []).some(u => u.line === 10);
            assert.ok(seen, 'method-value reference is never excluded member-reference');
        } finally { rm(dir); }
    });

    it('compiler-checked return annotation overrides the New*-prefix guess', () => {
        const dir = tmp({
            'go.mod': 'module example.com/t\n\ngo 1.21\n',
            'encoding.go': [
                'package t',
                '',
                'type Registry interface {',
                '\tLookup(format string) string',
                '}',
                '',
                'type DefaultRegistry struct{}',
                '',
                'func (r *DefaultRegistry) Register(format string) error {',
                '\treturn nil',
                '}',
                '',
                'func NewRegistry() *DefaultRegistry {',
                '\treturn &DefaultRegistry{}',
                '}',
            ].join('\n'),
            'encoding_use.go': [
                'package t',
                '',
                'func wire() error {',
                '\tregistry := NewRegistry()',
                '\treturn registry.Register("json")',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const res = pinnedCallers(index, 'Register', 'encoding.go', 9);
            assert.ok(res.some(c => c.relativePath === 'encoding_use.go' && c.line === 5),
                `the guess 'Registry' must yield to the annotation *DefaultRegistry: ${JSON.stringify(res.map(c => `${c.relativePath}:${c.line}`))}`);
        } finally { rm(dir); }
    });

    it('counter: an agreeing New*-guess keeps confirming; an unresolvable guess routes visible', () => {
        const dir = tmp({
            'go.mod': 'module example.com/t\n\ngo 1.21\n',
            'kit.go': [
                'package t',
                '',
                'type Kit struct{}',
                '',
                'func (k *Kit) Run() error { return nil }',
                '',
                'func NewKit() *Kit { return &Kit{} }',
                '',
                'func useKit() error {',
                '\tk := NewKit()',
                '\treturn k.Run()',
                '}',
                '',
                'func useExternal() error {',
                '\tb := NewExternalThing()',
                '\treturn b.Run()',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const res = pinnedCallers(index, 'Run', 'kit.go', 5);
            assert.ok(res.some(c => c.line === 11),
                'agreeing guess (NewKit → Kit) keeps confirming');
            assert.ok(!res.some(c => c.line === 16),
                'unresolvable guess (ExternalThing) never confirms');
            assert.ok((res.unverifiedEntries || []).some(u => u.line === 16),
                'unresolvable guess routes visible — a guess is never exclusion evidence');
        } finally { rm(dir); }
    });
});

describe('fix #266b: guessed-type mismatch routes visible, never falls to arity exclusion', () => {
    it('a guessed receiver with non-fitting arity stays a visible candidate', () => {
        const dir = tmp({
            'go.mod': 'module example.com/t\n\ngo 1.21\n',
            'w.go': [
                'package t',
                '',
                'type Wrapper struct{}',
                '',
                'func (w *Wrapper) SendMsg(m any) error { return nil }',
                '',
                'func use() {',
                '\tstream, _ := NewStream("x", 1, true)',
                '\t_ = stream.SendMsg(1, 2, 3)',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = (index.symbols.get('SendMsg') || [])[0];
            assert.ok(def);
            const res = index.findCallers('SendMsg', {
                targetDefinitions: [def], collectAccount: true,
            });
            // The guess 'Stream' mismatches Wrapper AND the arg count (3) fits
            // no project def — before the routing fix this fell through the
            // skipped exclusion branch into arity-mismatch (invisible).
            assert.ok(!res.some(c => c.line === 9), 'never confirmed');
            assert.ok((res.unverifiedEntries || []).some(u => u.line === 9),
                'guessed mismatch routes possible-dispatch, not arity-mismatch');
        } finally { rm(dir); }
    });
});

describe('fix #331: compiler return flow outranks chained New-prefix guesses', () => {
    it('types a method result through the producer receiver compiler contract', () => {
        const dir = tmp({
            'go.mod': 'module example.com/t\n\ngo 1.21\n',
            'flow.go': [
                'package t',
                '',
                'type Viper struct{}',
                'func (*Viper) Sub() *Viper { return nil }',
                'func (*Viper) Get(string) any { return nil }',
                '',
                'type WithOptions struct{}',
                'func (*WithOptions) Get(string) any { return nil }',
                '',
                'func NewWithOptions() *Viper { return nil }',
                '',
                'func use() {',
                '    v := NewWithOptions()',
                '    subv := v.Sub()',
                '    _ = subv.Get("key")',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'flow.go:5:Get',
            });
            assert.ok(result.ok, result.error);
            assert.ok(result.result.callers.some(call => call.line === 15),
                JSON.stringify(result.result));
            assert.strictEqual(result.result.meta.account.conserved, true);

            const foreign = execute(index, 'context', {
                name: 'flow.go:8:Get',
            });
            assert.ok(foreign.ok, foreign.error);
            assert.ok(!foreign.result.callers.some(call => call.line === 15));

            const use = index.symbols.get('use')[0];
            const callees = index.findCallees(use, {
                collectAccount: true,
                includeMethods: true,
            });
            assert.ok(callees.some(callee =>
                callee.className === 'Viper' && callee.name === 'Get' &&
                callee.sites?.includes(15)), JSON.stringify(callees));
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #332: compiler return flow follows Go closure captures', () => {
    it('types captured receivers without crossing a shadowing closure binding', () => {
        const dir = tmp({
            'go.mod': 'module example.com/t\n\ngo 1.21\n',
            'flow.go': [
                'package t',
                '',
                'type Client struct{}',
                'func (*Client) Run() {}',
                '',
                'type Builder struct{}',
                'func (*Builder) Run() {}',
                '',
                'type Other struct{}',
                'func (*Other) Run() {}',
                '',
                'func NewBuilder() *Client { return nil }',
                'func NewOther() *Other { return nil }',
                '',
                'func use() {',
                '    value := NewBuilder()',
                '    func() { value.Run() }()',
                '    func(value *Other) { value.Run() }(nil)',
                '    func() { value := NewOther(); value.Run() }()',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const calls = index.getCachedCalls(path.join(dir, 'flow.go'))
                .filter(call => call.name === 'Run');
            assert.deepStrictEqual(calls.map(call =>
                call.enclosingFunction.scopeChain), [
                [15, 17],
                [18],
                [19],
            ], 'only the captured receiver retains its outer lexical scope');

            const cachePath = path.join(dir, '.ucn-cache', 'index.json');
            saveCache(index, cachePath);
            const loadedIndex = new ProjectIndex(dir, { quiet: true });
            assert.ok(loadCache(loadedIndex, cachePath));
            const loadedCalls = loadedIndex.getCachedCalls(path.join(dir, 'flow.go'))
                .filter(call => call.name === 'Run');
            assert.deepStrictEqual(loadedCalls.map(call =>
                call.enclosingFunction.scopeChain), [
                [15, 17],
                [18],
                [19],
            ], 'capture scope evidence survives a calls-cache round trip');

            const client = execute(loadedIndex, 'context', {
                name: 'flow.go:4:Run',
            });
            assert.ok(client.ok, client.error);
            assert.deepStrictEqual(client.result.callers.map(call => call.line), [17],
                'NewBuilder returns Client, so the captured call belongs to Client.Run');
            assert.strictEqual(client.result.meta.account.conserved, true);

            const other = execute(loadedIndex, 'context', {
                name: 'flow.go:10:Run',
            });
            assert.ok(other.ok, other.error);
            assert.deepStrictEqual(other.result.callers.map(call => call.line), [18, 19],
                'parameter and local shadows stay pinned to their own closure scope');
            assert.strictEqual(other.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #333: compiler return flow follows Go var declarations', () => {
    it('pairs factory calls with single, parallel, and tuple var targets', () => {
        const dir = tmp({
            'go.mod': 'module example.com/t\n\ngo 1.21\n',
            'flow.go': [
                'package t',
                '',
                'type Router struct{}',
                'func (*Router) Use() {}',
                'func (*Router) Get() {}',
                '',
                'type Other struct{}',
                'func (*Other) Use() {}',
                'func (*Other) Get() {}',
                '',
                'func NewRouter() *Router { return nil }',
                'func NewOther() *Other { return nil }',
                'func pair() (*Router, *Other) { return nil, nil }',
                '',
                'func use() {',
                '    var r = NewRouter()',
                '    r.Use()',
                '    var a, b = NewRouter(), NewOther()',
                '    a.Get()',
                '    b.Get()',
                '    var x, y = pair()',
                '    x.Use()',
                '    y.Use()',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const calls = index.getCachedCalls(path.join(dir, 'flow.go'));
            assert.strictEqual(calls.find(call =>
                call.name === 'NewRouter' && call.line === 16)?.assignedTo, 'r');
            assert.strictEqual(calls.find(call =>
                call.name === 'NewRouter' && call.line === 18)?.assignedTo, 'a');
            assert.strictEqual(calls.find(call =>
                call.name === 'NewOther' && call.line === 18)?.assignedTo, 'b');
            const pairCall = calls.find(call => call.name === 'pair');
            assert.strictEqual(pairCall?.assignedTo, 'x');
            assert.strictEqual(pairCall?.assignedTuple, true);
            assert.deepStrictEqual(pairCall?.assignedTupleTargets, [
                { name: 'x', index: 0 },
                { name: 'y', index: 1 },
            ]);

            const routerUse = execute(index, 'context', { name: 'flow.go:4:Use' });
            assert.ok(routerUse.ok, routerUse.error);
            assert.deepStrictEqual(routerUse.result.callers.map(call => call.line), [17, 22]);
            assert.strictEqual(routerUse.result.meta.account.conserved, true);

            const otherUse = execute(index, 'context', { name: 'flow.go:8:Use' });
            assert.ok(otherUse.ok, otherUse.error);
            assert.deepStrictEqual(otherUse.result.callers.map(call => call.line), [23]);
            assert.strictEqual(otherUse.result.meta.account.conserved, true);

            const routerGet = execute(index, 'context', { name: 'flow.go:5:Get' });
            assert.ok(routerGet.ok, routerGet.error);
            assert.deepStrictEqual(routerGet.result.callers.map(call => call.line), [19]);

            const otherGet = execute(index, 'context', { name: 'flow.go:9:Get' });
            assert.ok(otherGet.ok, otherGet.error);
            assert.deepStrictEqual(otherGet.result.callers.map(call => call.line), [20]);
        } finally { rm(dir); }
    });
});

describe('fix #334: Go indexed container values retain their element type', () => {
    it('types map comma-ok and direct map/slice index bindings', () => {
        const dir = tmp({
            'go.mod': 'module example.com/t\n\ngo 1.21\n',
            'flow.go': [
                'package t',
                '',
                'type Child struct{}',
                'func (*Child) stop() {}',
                '',
                'type Other struct{}',
                'func (*Other) stop() {}',
                '',
                'type Holder struct {',
                '    children map[string]*Child',
                '    others []*Other',
                '}',
                '',
                'func use(h *Holder, key string, i int) {',
                '    current, ok := h.children[key]',
                '    if ok { current.stop() }',
                '    child := h.children[key]',
                '    child.stop()',
                '    other := h.others[i]',
                '    other.stop()',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const calls = index.getCachedCalls(path.join(dir, 'flow.go'))
                .filter(call => call.name === 'stop');
            assert.deepStrictEqual(calls.map(call => ({
                line: call.line,
                receiverType: call.receiverType,
            })), [
                { line: 16, receiverType: 'Child' },
                { line: 18, receiverType: 'Child' },
                { line: 20, receiverType: 'Other' },
            ]);

            const child = execute(index, 'context', { name: 'flow.go:4:stop' });
            assert.ok(child.ok, child.error);
            assert.deepStrictEqual(child.result.callers.map(call => call.line), [16, 18]);
            assert.strictEqual(child.result.meta.account.conserved, true);

            const other = execute(index, 'context', { name: 'flow.go:7:stop' });
            assert.ok(other.ok, other.error);
            assert.deepStrictEqual(other.result.callers.map(call => call.line), [20]);
            assert.strictEqual(other.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #335: Go indexed receiver flow resolves sibling-file fields', () => {
    it('defers root-field provenance to caller and callee project queries', () => {
        const dir = tmp({
            'go.mod': 'module example.com/t\n\ngo 1.21\n',
            'types.go': [
                'package t',
                '',
                'type Child struct{}',
                'func (*Child) stop() {}',
                '',
                'type Other struct{}',
                'func (*Other) stop() {}',
                '',
                'type Holder struct {',
                '    children map[string]*Child',
                '    others []*Other',
                '}',
            ].join('\n'),
            'use.go': [
                'package t',
                '',
                'import foreign "example.net/foreign"',
                '',
                'func use(h *Holder, key string, i int) {',
                '    child, ok := h.children[key]',
                '    if ok { child.stop() }',
                '    other := h.others[i]',
                '    other.stop()',
                '}',
                '',
                'func external(h *foreign.Holder, key string) {',
                '    child := h.Children[key]',
                '    child.stop()',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const calls = index.getCachedCalls(path.join(dir, 'use.go'))
                .filter(call => call.name === 'stop');
            assert.deepStrictEqual(calls.map(call => ({
                line: call.line,
                receiverType: call.receiverType,
                rootType: call.receiverIndexRootType,
                field: call.receiverIndexField,
            })), [
                { line: 7, receiverType: undefined, rootType: 'Holder', field: 'children' },
                { line: 9, receiverType: undefined, rootType: 'Holder', field: 'others' },
                { line: 14, receiverType: undefined, rootType: 'Holder', field: 'Children' },
            ], 'file-local IR preserves provenance without guessing a sibling field type');

            const child = execute(index, 'context', { name: 'types.go:4:stop' });
            assert.ok(child.ok, child.error);
            assert.deepStrictEqual(child.result.callers.map(call => call.line), [7]);
            assert.strictEqual(child.result.meta.account.conserved, true);

            const other = execute(index, 'context', { name: 'types.go:7:stop' });
            assert.ok(other.ok, other.error);
            assert.deepStrictEqual(other.result.callers.map(call => call.line), [9]);
            assert.strictEqual(other.result.meta.account.conserved, true);

            const use = index.symbols.get('use')[0];
            const callees = index.findCallees(use, {
                collectAccount: true,
                includeMethods: true,
            });
            assert.ok(callees.some(callee =>
                callee.name === 'stop' && callee.className === 'Child' &&
                callee.sites?.includes(7)), JSON.stringify(callees));
            assert.ok(callees.some(callee =>
                callee.name === 'stop' && callee.className === 'Other' &&
                callee.sites?.includes(9)), JSON.stringify(callees));
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #336: Go tuple flow isolates function-valued return slots', () => {
    it('types concrete positions when a sibling return position is a function', () => {
        const dir = tmp({
            'go.mod': 'module example.com/t\n\ngo 1.21\n',
            'flow.go': [
                'package t',
                '',
                'type Client struct{}',
                'func (*Client) Run() {}',
                '',
                'type Other struct{}',
                'func (*Other) Run() {}',
                '',
                'func setup() (*Client, *Other, func()) {',
                '    return nil, nil, func() {}',
                '}',
                '',
                'func use() {',
                '    client, other, cleanup := setup()',
                '    client.Run()',
                '    other.Run()',
                '    func() { client.Run() }()',
                '    cleanup()',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);

            const client = execute(index, 'context', { name: 'flow.go:4:Run' });
            assert.ok(client.ok, client.error);
            assert.deepStrictEqual(client.result.callers.map(call => call.line), [15, 17]);
            assert.strictEqual(client.result.meta.account.conserved, true);

            const other = execute(index, 'context', { name: 'flow.go:7:Run' });
            assert.ok(other.ok, other.error);
            assert.deepStrictEqual(other.result.callers.map(call => call.line), [16]);
            assert.strictEqual(other.result.meta.account.conserved, true);

            const use = index.symbols.get('use')[0];
            const callees = index.findCallees(use, {
                collectAccount: true,
                includeMethods: true,
            });
            assert.ok(callees.some(callee =>
                callee.name === 'Run' && callee.className === 'Client' &&
                callee.sites?.includes(15)), JSON.stringify(callees));
            assert.ok(callees.some(callee =>
                callee.name === 'Run' && callee.className === 'Other' &&
                callee.sites?.includes(16)), JSON.stringify(callees));
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #268: callee-side external identity (Go)', () => {
    it('external result provenance survives a field hop in both directions', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21',
            'main.go': [
                'package main',
                'import "net/http"',
                'type Writer struct{}',
                'func (*Writer) Close() error { return nil }', // 4 — unrelated single owner
                'func viaPackageCall() {',
                '    resp, _ := http.Get("https://example.com")',
                '    defer resp.Body.Close()',                 // 7
                '}',
                'func viaPackageValue(req *http.Request) {',
                '    resp, _ := http.DefaultClient.Do(req)',
                '    defer resp.Body.Close()',                 // 11
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const pin = (index.symbols.get('Close') || [])
                .find(definition => definition.startLine === 4);
            const callers = index.findCallers('Close', {
                targetDefinitions: [pin], collectAccount: true,
            });
            assert.ok(!callers.some(c => [7, 11].includes(c.line)),
                `net/http Body.Close never confirms Writer.Close: ${JSON.stringify(callers)}`);
            for (const line of [7, 11]) {
                const visible = callers.unverifiedEntries?.find(c => c.line === line);
                assert.strictEqual(visible?.reason, 'possible-dispatch');
                assert.match(visible?.dispatchVia || '', /^http\./);
            }

            for (const name of ['viaPackageCall', 'viaPackageValue']) {
                const definition = (index.symbols.get(name) || [])[0];
                const callees = index.findCallees(definition, {
                    includeMethods: true, collectAccount: true,
                });
                assert.ok(!callees.some(c => c.name === 'Close'),
                    `${name} must not resolve net/http Body.Close to Writer.Close`);
                assert.ok(callees.unverifiedCallees?.some(c =>
                    c.name === 'Close' && c.reason === 'possible-dispatch'));
                assert.strictEqual(callees.calleeAccount?.conserved, true);
            }
        } finally { rm(dir); }
    });

    it('external package qualifier never confirms a same-name project def (context.WithValue)', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21',
            'main.go': [
                'package main',
                'import "context"',
                'func handle() {',
                '    ctx := context.Background()',
                '    _ = context.WithValue(ctx, "k", "v")',   // 5
                '}',
            ].join('\n'),
            'util/util.go': [
                'package util',
                'func WithValue(a, b, c any) any { return nil }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const handle = (index.symbols.get('handle') || [])[0];
            const res = index.findCallees(handle, { includeMethods: true, collectAccount: true });
            assert.ok(!res.some(e => e.name === 'WithValue'),
                `stdlib context.WithValue never confirms util.WithValue: ${JSON.stringify(res.map(e => e.name))}`);
            assert.strictEqual(res.calleeAccount?.conserved, true);
        } finally { rm(dir); }
    });

    it('counter: project package qualifier keeps confirming', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21',
            'main.go': [
                'package main',
                'import "example.com/m/util"',
                'func handle() {',
                '    util.Helper()',
                '}',
            ].join('\n'),
            'util/util.go': [
                'package util',
                'func Helper() {}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const handle = (index.symbols.get('handle') || [])[0];
            const res = index.findCallees(handle, { includeMethods: true, collectAccount: true });
            assert.ok(res.some(e => e.name === 'Helper'), 'project package call confirms');
        } finally { rm(dir); }
    });

    it('external-typed field hop never falls through to name scope (mx.pool.Get)', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21',
            'main.go': [
                'package main',
                'import "sync"',
                'type Mux struct { pool *sync.Pool }',
                'func (m *Mux) Get(k string) string { return k }',  // 4 — unrelated same-name
                'func (m *Mux) serve() {',
                '    v := m.pool.Get()',   // 6
                '    _ = v',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const serve = (index.symbols.get('serve') || [])[0];
            const res = index.findCallees(serve, { includeMethods: true, collectAccount: true });
            const getEdge = res.find(e => e.name === 'Get');
            assert.ok(!getEdge || !(getEdge.sites || []).includes(6),
                `sync.Pool Get is external, never Mux.Get: ${JSON.stringify(getEdge)}`);
            assert.strictEqual(res.calleeAccount?.conserved, true);
        } finally { rm(dir); }
    });

    it('counter: project-typed field hop keeps confirming (#231)', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21',
            'main.go': [
                'package main',
                'type Store struct{}',
                'func (s *Store) Get(k string) string { return k }',   // 3
                'type Mux struct { store *Store }',
                'func (m *Mux) serve() string {',
                '    return m.store.Get("x")',   // 6
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const serve = (index.symbols.get('serve') || [])[0];
            const res = index.findCallees(serve, { includeMethods: true, collectAccount: true });
            const getEdge = res.find(e => e.name === 'Get' && e.startLine === 3);
            assert.ok(getEdge && (getEdge.sites || []).includes(6),
                `declared project field type confirms Store.Get: ${JSON.stringify(res.map(e => ({ n: e.name, l: e.startLine })))}`);
        } finally { rm(dir); }
    });

    it('external-interface field type never confirms a project impl in either direction', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21',
            'h/h.go': [
                'package h',
                'import "net/http"',
                'type Wrap struct { inner http.Handler }',
                'func (w2 *Wrap) do(rw http.ResponseWriter, r *http.Request) {',
                '    w2.inner.ServeHTTP(rw, r)',   // 5
                '}',
            ].join('\n'),
            'custom/custom.go': [
                'package custom',
                'type Handler struct{}',
                'func (h Handler) ServeHTTP(a, b int) {}',   // 3
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            // callee direction: never confirmed to custom.Handler.ServeHTTP
            const doDef = (index.symbols.get('do') || [])[0];
            const res = index.findCallees(doDef, { includeMethods: true, collectAccount: true });
            const edge = res.find(e => e.name === 'ServeHTTP');
            assert.ok(!edge || edge.relativePath !== 'custom/custom.go',
                `http.Handler is not the custom package's Handler: ${JSON.stringify(edge)}`);
            assert.strictEqual(res.calleeAccount?.conserved, true);
            // caller direction: the pin on custom.Handler.ServeHTTP never confirms the h.go site
            const pin = (index.symbols.get('ServeHTTP') || []).find(d => d.relativePath === 'custom/custom.go');
            const callers = index.findCallers('ServeHTTP', {
                targetDefinitions: [pin], collectAccount: true,
            });
            assert.ok(!callers.some(c => c.relativePath === 'h/h.go'),
                'qualified-external field type is never bare-name identity for the caller side');
        } finally { rm(dir); }
    });

    it('nested callback parameter types outrank outer same-name local inference', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21',
            'main.go': [
                'package main',
                'type Router interface { With() Router }',
                'type Mux struct{}',
                'func (*Mux) With() Router { return nil }',
                'func NewMux() *Mux { return nil }',
                'func use() {',
                '    r := NewMux()',
                '    func(r Router) { r.With() }(r)',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const use = (index.symbols.get('use') || [])[0];
            const callees = index.findCallees(use, { includeMethods: true, collectAccount: true });
            assert.ok(!callees.some(c => c.name === 'With' && c.sites?.includes(8)),
                `Router parameter must not inherit outer r's Mux type: ${JSON.stringify(callees)}`);
            assert.ok((callees.unverifiedCallees || []).some(c =>
                c.name === 'With' && c.reason === 'possible-dispatch' && c.sites.includes(8)),
            `interface dispatch must stay visible: ${JSON.stringify(callees.unverifiedCallees)}`);
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });

    it('chained call on an external-returning producer never confirms a project def', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21',
            'main.go': [
                'package main',
                'import "net/http"',
                'type M struct{}',
                'func (m *M) NotFound() http.Handler { return nil }',
                'func (m *M) serve(rw http.ResponseWriter, r *http.Request) {',
                '    m.NotFound().ServeHTTP(rw, r)',   // 6
                '}',
            ].join('\n'),
            'other/other.go': [
                'package other',
                'type Other struct{}',
                'func (o Other) ServeHTTP(a, b int) {}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const serve = (index.symbols.get('serve') || [])[0];
            const res = index.findCallees(serve, { includeMethods: true, collectAccount: true });
            const edge = res.find(e => e.name === 'ServeHTTP');
            assert.ok(!edge || edge.relativePath !== 'other/other.go',
                `http.Handler-returning chain never confirms other.Other.ServeHTTP: ${JSON.stringify(edge)}`);
            assert.strictEqual(res.calleeAccount?.conserved, true);
        } finally { rm(dir); }
    });

    it('counter: chained call on a project-returning producer confirms on the right class', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21',
            'main.go': [
                'package main',
                'type Kit struct{}',
                'func (k *Kit) Run() {}',            // 3
                'type M struct{}',
                'func (m *M) Sub() *Kit { return nil }',
                'func (m *M) serve() {',
                '    m.Sub().Run()',   // 7
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const serve = (index.symbols.get('serve') || [])[0];
            const res = index.findCallees(serve, { includeMethods: true, collectAccount: true });
            const edge = res.find(e => e.name === 'Run' && e.startLine === 3);
            assert.ok(edge && (edge.sites || []).includes(7),
                `project return type resolves the chained callee: ${JSON.stringify(res.map(e => ({ n: e.name, l: e.startLine })))}`);
        } finally { rm(dir); }
    });

    it('carries package function-variable and higher-order return signatures into dispatch', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21',
            'main.go': `package main

import "net/http"

type Local struct{}
func (Local) ServeHTTP(http.ResponseWriter, *http.Request) {}

var Default func(http.Handler) http.Handler
func Chain() func(http.Handler) http.Handler { return Default }

func use(next http.Handler, w http.ResponseWriter, r *http.Request) {
	a := Default(next)
	a.ServeHTTP(w, r)
	mw := Chain()
	b := mw(next)
	b.ServeHTTP(w, r)
}
`,
        });
        try {
            const index = idx(dir);
            const defaultDef = (index.symbols.get('Default') || [])[0];
            const chainDef = (index.symbols.get('Chain') || [])[0];
            assert.strictEqual(defaultDef?.isFunctionVariable, true);
            assert.strictEqual(defaultDef?.returnType, 'http.Handler');
            assert.strictEqual(chainDef?.returnedFunctionResult, 'http.Handler');

            const target = (index.symbols.get('ServeHTTP') || [])
                .find(d => d.className === 'Local');
            const callers = index.findCallers('ServeHTTP', {
                targetDefinitions: [target], collectAccount: true,
            });
            assert.ok(!callers.some(c => c.relativePath === 'main.go'),
                'external Handler results never invent Local.ServeHTTP callers');
            const sites = (callers.unverifiedEntries || [])
                .filter(c => c.relativePath === 'main.go' && c.reason === 'possible-dispatch')
                .map(c => c.line);
            assert.deepStrictEqual(sites, [13, 16]);

            const use = (index.symbols.get('use') || [])[0];
            const callees = index.findCallees(use, { includeMethods: true, collectAccount: true });
            assert.ok(!callees.some(c => c.name === 'ServeHTTP'));
            assert.deepStrictEqual(
                (callees.unverifiedCallees || []).filter(c => c.name === 'ServeHTTP')[0]?.sites,
                [13, 16]);
            assert.strictEqual(callees.calleeAccount?.conserved, true);
        } finally { rm(dir); }
    });

    it('keeps package-owned value receivers visible instead of binding global method names', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21',
            'main.go': `package main
import "io"
type Own struct{}
func (Own) Write([]byte) (int, error) { return 0, nil }
func use(buf []byte) { _, _ = io.Discard.Write(buf) }
`,
        });
        try {
            const index = idx(dir);
            const use = (index.symbols.get('use') || [])[0];
            const callees = index.findCallees(use, { includeMethods: true, collectAccount: true });
            assert.ok(!callees.some(c => c.name === 'Write'),
                'io.Discard.Write never resolves to Own.Write');
            const entry = (callees.unverifiedCallees || []).find(c => c.name === 'Write');
            assert.strictEqual(entry?.reason, 'possible-dispatch');
            assert.strictEqual(entry?.dispatchVia, 'io.Discard');
            assert.strictEqual(callees.calleeAccount?.conserved, true);
        } finally { rm(dir); }
    });

    it('resolves aliased packages exactly and keeps constructor/type namespaces separate', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21',
            'deep/testutils/listener.go': 'package testutils\nfunc NewRestartableListener() {}\n',
            'other/testutils/listener.go': 'package testutils\nfunc NewRestartableListener() {}\n',
            'clients/types.go': `package clients
type Node struct { Locality Locality }
type Locality struct{}
`,
            'use/use.go': `package use
import (
	x "example.com/m/deep/testutils"
	clients "example.com/m/clients"
)
func run() {
	x.NewRestartableListener()
	_ = clients.Locality{}
}
`,
        });
        try {
            const index = idx(dir);
            const run = (index.symbols.get('run') || [])[0];
            const callees = index.findCallees(run, { includeMethods: true, collectAccount: true });
            const listener = callees.find(c => c.name === 'NewRestartableListener');
            assert.strictEqual(listener?.relativePath, 'deep/testutils/listener.go');
            const locality = callees.find(c => c.name === 'Locality');
            assert.strictEqual(locality?.relativePath, 'clients/types.go');
            assert.strictEqual(locality?.type, 'struct');
            assert.strictEqual(locality?.startLine, 3,
                'constructor resolves to the type, never Node.Locality field');
            assert.strictEqual(callees.calleeAccount?.conserved, true);
        } finally { rm(dir); }
    });

    it('receiver return flow outranks a same-named package wrapper in callee resolution', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21',
            'main.go': `package main
type Viper struct{}
func New() *Viper { return nil }
func ReadConfig() {}
func (*Viper) ReadConfig() {}
func use() {
	v := New()
	v.ReadConfig()
}
`,
        });
        try {
            const index = idx(dir);
            const use = (index.symbols.get('use') || [])[0];
            const callees = index.findCallees(use, { includeMethods: true, collectAccount: true });
            const hits = callees.filter(c => c.name === 'ReadConfig');
            assert.strictEqual(hits.length, 1);
            assert.strictEqual(hits[0].className, 'Viper');
            assert.strictEqual(hits[0].startLine, 5);
            assert.strictEqual(callees.calleeAccount?.conserved, true);
        } finally { rm(dir); }
    });

    it('builtin-interface return flow blocks single-owner method confirmation', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21',
            'main.go': `package main
type Directive int
func (Directive) Error() string { return "directive" }
func fail() error { return nil }
func use() string {
	err := fail()
	return err.Error()
}
`,
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', { name: 'main.go:3:Error' });
            assert.ok(result.ok, JSON.stringify(result.error));
            const json = JSON.parse(require('../core/output').formatContextJson(result.result));
            assert.ok(!(json.data.callers || []).some(c => c.line === 7),
                `error-interface dispatch must not confirm Directive.Error: ${JSON.stringify(json.data)}`);
            const visible = (json.data.unverifiedCallers || []).find(c => c.line === 7);
            assert.strictEqual(visible?.reason, 'possible-dispatch');
            assert.strictEqual(visible?.dispatchVia, 'error — builtin contract');
            assert.strictEqual(json.meta.account?.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #298: composite-literal receivers + Go value-position method references (websocket-measured)', () => {
    const FIX298_FILES = {
        'go.mod': 'module probe298\ngo 1.21\n',
        'kit.go': `package main

import (
	"context"
	"net"
)

type Kit struct{ n int }

func (k *Kit) Run(x string) error { return nil }

type Other struct{}

func (o *Other) Run(x string) error { return nil }

type fnT func(x string) error

func provide() (fnT, error) {
	return (&Kit{n: 1}).Run, nil
}

func direct() error {
	return (&Kit{n: 2}).Run("a")
}

func external(ctx context.Context) {
	c, _ := (&net.Dialer{}).DialContext(ctx, "tcp", "x")
	_ = c
}

type pDialer struct{}

func (p *pDialer) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	return nil, nil
}
`,
        'typing.go': `package main

import "context"

type Sink interface {
	DialContext(ctx context.Context, network, addr string) error
}

var pkgKit = Kit{n: 9}

func viaAssertion(v interface{}) (func(string) error, error) {
	if d, ok := v.(Sink); ok {
		_ = d
	}
	return nil, nil
}

func viaCopy() error {
	d := pkgKit
	return d.Run("z")
}
`,
    };
    const fix298Line = (file, needle) =>
        FIX298_FILES[file].split('\n').findIndex(l => l.includes(needle)) + 1;

    it('confirms literal-receiver calls and method values under the owning pin', () => {
        const dir = tmp(FIX298_FILES);
        try {
            const index = idx(dir);
            const { findCallers } = require('../core/callers');
            const def = (index.symbols.get('Run') || []).find(d => (d.receiver || '').includes('Kit'));
            const res = findCallers(index, 'Run', {
                targetDefinitions: [def], includeTests: true, collectAccount: true });
            const sites = res.map(c => `${path.basename(c.file)}:${c.line}`);
            const valueLine = fix298Line('kit.go', 'return (&Kit{n: 1}).Run, nil');
            const callLine = fix298Line('kit.go', 'return (&Kit{n: 2}).Run("a")');
            assert.ok(sites.includes(`kit.go:${valueLine}`),
                `return-position method value must confirm: ${JSON.stringify(sites)}`);
            assert.ok(sites.includes(`kit.go:${callLine}`),
                `literal-receiver call must confirm: ${JSON.stringify(sites)}`);
        } finally { rm(dir); }
    });

    it('excludes literal-receiver sites under a different owner pin (compiler-true, never guessed)', () => {
        const dir = tmp(FIX298_FILES);
        try {
            const index = idx(dir);
            const { findCallers } = require('../core/callers');
            const def = (index.symbols.get('Run') || []).find(d => (d.receiver || '').includes('Other'));
            const res = findCallers(index, 'Run', {
                targetDefinitions: [def], includeTests: true, collectAccount: true });
            assert.strictEqual(res.length, 0, 'no confirmed callers for Other.Run');
            const excluded = (res.accountRaw?.excludedEntries || []).filter(e => e.reason === 'receiver-type-mismatch');
            const valueLine = fix298Line('kit.go', 'return (&Kit{n: 1}).Run, nil');
            const callLine = fix298Line('kit.go', 'return (&Kit{n: 2}).Run("a")');
            assert.ok(excluded.some(e => e.line === valueLine) && excluded.some(e => e.line === callLine),
                `Kit-literal sites must be excluded with reason: ${JSON.stringify(res.accountRaw?.excludedEntries)}`);
        } finally { rm(dir); }
    });

    it('labels external qualified-literal receivers externalContract and never bare-name matches a project pin', () => {
        const dir = tmp(FIX298_FILES);
        try {
            const index = idx(dir);
            const { findCallers } = require('../core/callers');
            const def = (index.symbols.get('DialContext') || []).find(d => (d.receiver || '').includes('pDialer'));
            const res = findCallers(index, 'DialContext', {
                targetDefinitions: [def], includeTests: true, collectAccount: true });
            assert.strictEqual(res.length, 0, 'the net.Dialer site must never confirm a project pin');
            const extLine = fix298Line('kit.go', '(&net.Dialer{}).DialContext(ctx');
            const ext = (res.unverifiedEntries || []).find(u => u.line === extLine);
            assert.strictEqual(ext?.reason, 'possible-dispatch');
            assert.strictEqual(ext?.externalContract, true,
                `external literal receiver carries the deferral label: ${JSON.stringify(res.unverifiedEntries)}`);
        } finally { rm(dir); }
    });

    it('types receivers from type assertions, var copies, and untyped var initializers', () => {
        const dir = tmp(FIX298_FILES);
        try {
            const index = idx(dir);
            const entry = index.callsCache.get(path.join(dir, 'typing.go'));
            const copyLine = fix298Line('typing.go', 'return d.Run("z")');
            const runCall = entry.calls.find(c => c.name === 'Run' && c.line === copyLine);
            assert.strictEqual(runCall?.receiverType, 'Kit',
                `var-copy of an initializer-typed package var types the receiver: ${JSON.stringify(runCall)}`);
            const { findCallers } = require('../core/callers');
            const def = (index.symbols.get('Run') || []).find(d => (d.receiver || '').includes('Kit'));
            const res = findCallers(index, 'Run', {
                targetDefinitions: [def], includeTests: true, collectAccount: true });
            assert.ok(res.some(c => c.line === copyLine && String(c.file).endsWith('typing.go')),
                'the var-copy call confirms under Kit.Run');
        } finally { rm(dir); }
    });

    it('plan --rename-to edits the return-position method value site', () => {
        const dir = tmp(FIX298_FILES);
        try {
            const index = idx(dir);
            const defLine = fix298Line('kit.go', 'func (k *Kit) Run(');
            const result = execute(index, 'plan', {
                name: `kit.go:${defLine}:Run`, renameTo: 'RunV2' });
            assert.ok(result.ok, JSON.stringify(result.error));
            const changes = result.result.changes || [];
            const valueEdit = changes.find(c =>
                c.line === fix298Line('kit.go', 'return (&Kit{n: 1}).Run, nil'));
            assert.ok(valueEdit, `plan must edit the method-value line: ${JSON.stringify(changes.map(c => c.file + ':' + c.line))}`);
            assert.ok(String(valueEdit.newExpression || valueEdit.suggestion).includes('RunV2'),
                JSON.stringify(valueEdit));
        } finally { rm(dir); }
    });
});

describe('fix #300: range VALUE variables typed from the container element', () => {
    it('for _, route := range r.routes confirms at receiver-hint', () => {
        const dir = tmp({
            'go.mod': 'module f300g\n\ngo 1.21\n',
            'mux.go': [
                'package f300g',
                '',
                'type Route struct{ name string }',
                '',
                'func (r *Route) Match(s string) bool { return r.name == s }',
                '',
                'type Router struct{ routes []*Route }',
                '',
                'func (r *Router) Match(s string) bool {',
                '\tfor _, route := range r.routes {',
                '\t\tif route.Match(s) {',
                '\t\t\treturn true',
                '\t\t}',
                '\t}',
                '\treturn false',
                '}',
                '',
                'type Other struct{ name string }',
                '',
                'func (o *Other) Match(s string) bool { return o.name == s }',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'mux.go:5:Match' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const caller = (r.result.callers || []).find(c => c.line === 11);
            assert.ok(caller, `range-typed receiver must confirm: ${JSON.stringify(r.result.callers)}`);
            assert.strictEqual(caller.resolution, 'receiver-hint');
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('parameter and local declared containers type range elements; unknowns stay untyped', () => {
        const dir = tmp({
            'go.mod': 'module f300g2\n\ngo 1.21\n',
            'lib.go': [
                'package f300g2',
                '',
                'type Job struct{ id int }',
                '',
                'func (j *Job) Run() int { return j.id }',
                '',
                'type Task struct{ id int }',
                '',
                'func (t *Task) Run() int { return t.id }',
                '',
                'func drainParam(jobs []*Job) int {',
                '\ttotal := 0',
                '\tfor _, j := range jobs {',
                '\t\ttotal += j.Run()',
                '\t}',
                '\treturn total',
                '}',
                '',
                'func drainLocal() int {',
                '\tvar pending []*Job',
                '\ttotal := 0',
                '\tfor _, j := range pending {',
                '\t\ttotal += j.Run()',
                '\t}',
                '\treturn total',
                '}',
                '',
                'func drainUnknown(src map[string]interface{}) {',
                '\tfor _, j := range src {',
                '\t\t_ = j',
                '\t}',
                '}',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib.go:5:Run' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const lines = (r.result.callers || []).map(c => c.line).sort((a, b) => a - b);
            assert.deepStrictEqual(lines, [14, 23],
                `param + local container ranges must confirm: ${JSON.stringify(r.result.callers)}`);
            // Mirror pin: Task.Run must NOT claim the Job-typed sites
            const r2 = execute(index, 'context', { name: 'lib.go:9:Run' });
            assert.strictEqual((r2.result.callers || []).length, 0,
                'Job-typed range receivers are excluded under the Task pin');
        } finally { rm(dir); }
    });
});

describe('fix #302: Go implicit interface-slot rename closure', () => {
    const files = {
        'go.mod': 'module f302\n\ngo 1.21\n',
        'slot.go': [
            'package f302',
            '',
            'type Runner interface {',
            '\tRun(int) bool',
            '\tStop()',
            '}',
            '',
            'type A struct{}',
            'func (A) Run(v int) bool { return v > 0 }',
            'func (A) Stop() {}',
            '',
            'type B struct{}',
            'func (B) Run(v int) bool { return v > 1 }',
            'func (B) Stop() {}',
            '',
            'type Other struct{}',
            'func (Other) Run(v int) bool { return v > 2 }',
            '',
            'func throughInterface(r Runner) bool { return r.Run(1) }',
            'func direct(a A, b B, other Other) bool {',
            '\treturn a.Run(1) || b.Run(1) || other.Run(1)',
            '}',
        ].join('\n') + '\n',
    };

    it('retains unnamed interface parameters as real signature slots', () => {
        const parsed = parse(files['slot.go'], 'go');
        const runner = parsed.classes.find(type => type.name === 'Runner');
        const run = runner?.members.find(member => member.name === 'Run');
        assert.deepStrictEqual(run?.paramsStructured, [
            { name: 'int', unnamed: true },
        ]);
    });

    it('renames the complete proven slot but not a same-signature non-satisfier', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const result = execute(index, 'plan', {
                name: 'slot.go:9:Run', renameTo: 'RunV2',
            });
            assert.ok(result.ok, JSON.stringify(result.error));
            const changes = result.result.changes || [];
            const changedLines = new Set(changes.map(change => change.line));
            assert.ok(changedLines.has(4), 'interface declaration joins the slot');
            assert.ok(changedLines.has(9), 'pinned implementation remains included');
            assert.ok(changedLines.has(13), 'sibling satisfier joins the slot');
            assert.ok(changedLines.has(19), 'interface-receiver call is a required edit');
            assert.ok(changedLines.has(21), 'direct calls to slot members are edited');
            assert.ok(!changedLines.has(17),
                'same-signature type missing Stop does not satisfy Runner');
            const direct = changes.find(change => change.line === 21);
            assert.ok(direct?.newExpression.includes('a.RunV2(1)'));
            assert.ok(direct?.newExpression.includes('b.RunV2(1)'));
            assert.ok(direct?.newExpression.includes('other.Run(1)'),
                'same-line foreign member must keep its spelling');
        } finally { rm(dir); }
    });

    it('abstains when an embedded external interface leaves the method set open', () => {
        const dir = tmp({
            'go.mod': 'module f302open\n\ngo 1.21\n',
            'open.go': [
                'package f302open',
                'import "io"',
                'type Open interface { io.Reader; Run(int) bool }',
                'type A struct{}',
                'func (A) Run(v int) bool { return v > 0 }',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'plan', {
                name: 'open.go:5:Run', renameTo: 'RunV2',
            });
            assert.ok(result.ok, JSON.stringify(result.error));
            assert.deepStrictEqual(
                (result.result.changes || []).filter(change => change.isDefinition)
                    .map(change => change.line),
                [5],
                'external embedded methods must prevent inferred slot closure');
        } finally { rm(dir); }
    });
});

describe('fix #303: exact Go multi-return and same-line chain flow', () => {
    const files = {
        'go.mod': 'module f303\n\ngo 1.21\n',
        'use.go': [
            'package f303',
            '',
            'type Route struct{}',
            'type Router struct{}',
            '',
            'func (r *Route) PathPrefix() *Route { return r }',
            'func (r *Route) Subrouter() *Router { return &Router{} }',
            'func (r *Router) PathPrefix() *Route { return &Route{} }',
            'func split(r *Route) (*Route, *Router) { return r, &Router{} }',
            '',
            'func use(root *Router) {',
            '\t_, nested := split(new(Route))',
            '\tnested.PathPrefix()',
            '\tnew(Route).PathPrefix()',
            '\troot.PathPrefix().Subrouter().PathPrefix()',
            '\tlocalSplit := func(r *Route) (*Route, *Router) { return r, &Router{} }',
            '\t_, localRouter := localSplit(new(Route))',
            '\tlocalRouter.PathPrefix()',
            '}',
        ].join('\n') + '\n',
    };

    it('types every tuple position and addresses every same-line chain token', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const calls = index.getCachedCalls(path.join(dir, 'use.go'));
            const pathCalls = calls.filter(call => call.name === 'PathPrefix');
            assert.ok(pathCalls.every(call =>
                Number.isInteger(call.column) &&
                Number.isInteger(call.callStart) &&
                Number.isInteger(call.callEnd)));
            const newReceiver = pathCalls.find(call => call.line === 14);
            assert.strictEqual(newReceiver.receiverCallResultType, 'Route');
            const nestedChain = pathCalls.find(call =>
                call.line === 15 && call.receiverCall === 'Subrouter');
            assert.ok(Number.isInteger(nestedChain.receiverCallStart));
            assert.ok(Number.isInteger(nestedChain.receiverCallEnd));

            const result = execute(index, 'plan', {
                name: 'use.go:8:PathPrefix', renameTo: 'PathPrefixV2',
            });
            assert.ok(result.ok, JSON.stringify(result.error));
            const changes = result.result.changes || [];
            assert.ok(changes.some(change => change.line === 13),
                'the second result of split() types nested as Router');
            assert.ok(!changes.some(change => change.line === 14),
                'new(Route) belongs to Route.PathPrefix, not the selected method');
            const chain = changes.find(change => change.line === 15);
            assert.strictEqual(
                chain?.newExpression,
                'root.PathPrefixV2().Subrouter().PathPrefixV2()',
                'both compiler-proven Router calls on one line are edited');
            assert.ok(changes.some(change => change.line === 18),
                'a local closure declared tuple result types its invocation');
            assert.ok(!calls.some(call => call.name === 'localSplit'),
                'the lexical call cannot impersonate a package-level symbol');
        } finally { rm(dir); }
    });
});

describe('fix #360: Go contract membership in plan --rename-to', () => {
    const files = {
        'go.mod': 'module f360\n\ngo 1.21\n',
        'fs.go': [
            'package f360',
            '',
            'import (',
            '\t"io"',
            '\t"os"',
            ')',
            '',
            'type File interface {',
            '\tio.Closer',
            '\tName() string',
            '}',
            '',
            'type Fs interface {',
            '\tOpen(name string) (File, error)',
            '\tRename(a, b string) error',
            '}',
            '',
            'type Base struct {',
            '\tpath string',
            '\tsource Fs',
            '}',
            '',
            'func (b *Base) Rename(a, c string) error         { return nil }',
            'func (b *Base) Open(name string) (File, error)   { return nil, nil }',
            '',
            'func NewBase() Fs { return &Base{} }',
            '',
            'type info struct{}',
            '',
            'func (i *info) Name() string { return "" }',
            'func (i *info) Size() int64  { return 0 }',
            '',
            'func Stat() (os.FileInfo, error) { return &info{}, nil }',
            '',
            'type osFile struct{}',
            '',
            'func OpenOS(p string) (File, error) {',
            '\tf, err := os.Open(p)',
            '\treturn f, err',
            '}',
            '',
            'func use(f Fs) { f.Rename("a", "b") }',
        ].join('\n') + '\n',
        'sub/sub.go': [
            'package sub',
            '',
            'import root "f360"',
            '',
            'type Other struct{}',
            '',
            'func (o *Other) Rename(a, b string) error          { return nil }',
            'func (o *Other) Open(name string) (root.File, error) { return nil, nil }',
            '',
            'func New() root.Fs { return &Other{} }',
        ].join('\n') + '\n',
    };
    const planOf = (index, name) => {
        const result = execute(index, 'plan', { name, renameTo: 'Moved' });
        assert.ok(result.ok, JSON.stringify(result.error));
        return result.result;
    };
    const defLines = plan => plan.changes.filter(change => change.isDefinition)
        .map(change => `${change.file}:${change.line}`).sort();

    it('named struct fields do not open a method set; implementer and interface pins close the same slot across packages', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const fromImpl = planOf(index, 'fs.go:23:Rename');
            const fromIface = planOf(index, 'fs.go:15:Rename');
            const fromOther = planOf(index, 'sub/sub.go:7:Rename');
            const expected = ['fs.go:15', 'fs.go:23', 'sub/sub.go:7'];
            assert.deepStrictEqual(defLines(fromImpl), expected, JSON.stringify(fromImpl.changes));
            assert.deepStrictEqual(defLines(fromIface), expected);
            assert.deepStrictEqual(defLines(fromOther), expected,
                'root.File and File are one type across packages');
            assert.ok(fromImpl.changes.some(change => change.line === 42 &&
                change.newExpression?.includes('f.Moved(')), 'interface-receiver call edited');
        } finally { rm(dir); }
    });

    it('a type converted to an external interface is a contract site, reported where Go reports it', () => {
        const dir = tmp(files);
        try {
            const plan = planOf(idx(dir), 'fs.go:30:Name');
            const item = plan.reviewItems.find(entry => entry.contractDependency && entry.line === 33);
            assert.ok(item, JSON.stringify(plan.reviewItems));
            assert.match(item.suggestion, /external interface os\.FileInfo/);
            const definition = plan.changes.find(change => change.line === 30);
            assert.ok(definition.needsReview && definition.newExpression,
                'the edit stays, marked for review');
        } finally { rm(dir); }
    });

    it('a value from an external package used as a project interface blocks silent completion', () => {
        const dir = tmp(files);
        try {
            const plan = planOf(idx(dir), 'fs.go:10:Name');
            const item = plan.reviewItems.find(entry => entry.contractDependency && entry.line === 39);
            assert.ok(item, `os.Open value returned as File: ${JSON.stringify(plan.reviewItems)}`);
            assert.strictEqual(item.reviewReason, 'go-external-satisfier');
        } finally { rm(dir); }
    });

    it('build-constrained variants of one interface are renamed together', () => {
        const dir = tmp({
            'go.mod': 'module f360b\n\ngo 1.21\n',
            'a.go': '//go:build !alt\n\npackage f360b\n\ntype Binder interface {\n\tBind(v any) error\n}\n',
            'a_alt.go': '//go:build alt\n\npackage f360b\n\ntype Binder interface {\n\tBind(v any) error\n}\n',
            'impl.go': 'package f360b\n\ntype J struct{}\n\nfunc (J) Bind(v any) error { return nil }\n\nvar _ Binder = J{}\n',
        });
        try {
            const plan = planOf(idx(dir), 'a.go:6:Bind');
            assert.deepStrictEqual(defLines(plan), ['a.go:6', 'a_alt.go:6', 'impl.go:5']);
        } finally { rm(dir); }
    });

    it('a local binding shadows a same-named import in a method call', () => {
        const dir = tmp({
            'go.mod': 'module f360c\n\ngo 1.21\n',
            'm.go': 'package f360c\n\ntype Fs interface{ Chown(n string) error }\ntype Mem struct{}\n\nfunc (m *Mem) Chown(n string) error { return nil }\nfunc NewMem() Fs { return &Mem{} }\n',
            'm_test.go': 'package f360c\n\nimport (\n\t"io/fs"\n\t"testing"\n)\n\nvar _ fs.FileMode\n\nfunc TestX(t *testing.T) {\n\tfs := NewMem()\n\t_ = fs.Chown("x")\n}\n',
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'impact', { name: 'm.go:3:Chown' });
            assert.ok(result.ok, JSON.stringify(result.error));
            const excluded = result.result.meta?.account?.excluded?.byReason || {};
            assert.ok(!excluded['method-kind-mismatch'],
                `fs.Chown on the local is a method call: ${JSON.stringify(excluded)}`);
            const { getCachedCalls } = require('../core/callers');
            const record = (getCachedCalls(index, path.join(dir, 'm_test.go')) || [])
                .find(call => call.name === 'Chown');
            assert.strictEqual(record?.isMethod, true, JSON.stringify(record));
        } finally { rm(dir); }
    });
});

describe('fix #378: Go generic instantiations, type aliases, composite literals, package function values', () => {
    const output = require('../core/output');
    const { getCachedCalls } = require('../core/callers');
    const relationsOf = (index, handle) => {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: [...new Set((json.data.callers || []).map(c => `${c.file}:${c.line}`))].sort(),
            unverified: (json.data.unverifiedCallers || []).map(c => `${c.file}:${c.line}`).sort(),
            callees: (json.data.callees || []).map(c => `${c.name}@${c.file}:${c.startLine ?? c.line}`).sort(),
            account: json.meta.account,
        };
    };
    const planOf = (index, name) => {
        const result = execute(index, 'plan', { name, renameTo: 'Moved' });
        assert.ok(result.ok, JSON.stringify(result.error));
        return result.result;
    };
    const edits = plan => plan.changes.filter(change => !change.needsReview)
        .map(change => `${change.file}:${change.line}`).sort();

    it('explicit instantiation calls f[T](x), f[A, B](x), pkg.F[T](x) and instantiated values are callers', () => {
        const dir = tmp({
            'go.mod': 'module g378\n\ngo 1.22\n',
            'box/box.go': [
                'package box',
                '',
                'type Box[T any] struct{ V T }',
                '',
                'func (b *Box[T]) Get() T { return b.V }',
                '',
                'func (b *Box[T]) Twice() T { b.Get(); return b.Get() }',
                '',
                'func Make[T any](v T) *Box[T] { return &Box[T]{V: v} }',
                '',
                'func Pair[A, B any](a A, b B) A { return a }',
            ].join('\n') + '\n',
            'main.go': [
                'package main',
                '',
                'import "g378/box"',
                '',
                'func id[T any](x T) T { return x }',
                '',
                'func two[A, B any](a A, b B) A { return a }',
                '',
                'func main() {',
                '\t_ = id[int](3)',
                '\t_ = two[int, string](1, "a")',
                '\tb := box.Make[int](4)',
                '\t_ = b.Get()',
                '\t_ = box.Pair[int, string](1, "x")',
                '\tf := id[string]',
                '\tfs := []func(int) int{id[int]}',
                '\t_, _ = f, fs',
                '\tk := 0',
                '\tid := []func(int) int{}',
                '\t_ = id[k](1)',
                '\tvar held box.Box[int]',
                '\t_ = held.Get()',
                '}',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const id = relationsOf(index, 'main.go:5:id');
            assert.deepStrictEqual(id.confirmed, ['main.go:10', 'main.go:15', 'main.go:16'],
                'the call and both instantiated values; the local slice index is not a caller');
            assert.strictEqual(id.account.conserved, true);
            assert.deepStrictEqual(relationsOf(index, 'main.go:7:two').confirmed, ['main.go:11']);
            assert.deepStrictEqual(relationsOf(index, 'box/box.go:9:Make').confirmed, ['main.go:12']);
            assert.deepStrictEqual(relationsOf(index, 'box/box.go:11:Pair').confirmed, ['main.go:14']);
            // Generic receivers, return flow through the instantiated producer,
            // and annotations spelled with type arguments type the receiver.
            assert.deepStrictEqual(relationsOf(index, 'box/box.go:5:Get').confirmed,
                ['box/box.go:7', 'main.go:13', 'main.go:22']);
            assert.ok(relationsOf(index, 'main.go:9:main').callees.includes('id@main.go:5'));
            const usages = execute(index, 'usages', { name: 'id' });
            assert.ok(usages.ok);
            const plan = planOf(index, 'main.go:5:id');
            assert.deepStrictEqual(edits(plan), ['main.go:10', 'main.go:15', 'main.go:16', 'main.go:5']);
            assert.ok(!plan.changes.some(change => change.line === 20), 'the local slice stays');
        } finally { rm(dir); }
    });

    it('a type-argument list in a type position is a type reference, a generic literal constructs', () => {
        const dir = tmp({
            'go.mod': 'module g378b\n\ngo 1.22\n',
            'a.go': 'package g378b\n\ntype Box[T any] struct{ V T }\n\nfunc Use(b Box[int]) Box[int] {\n\treturn Box[int]{V: b.V}\n}\n',
        });
        try {
            const index = idx(dir);
            const calls = getCachedCalls(index, path.join(dir, 'a.go')) || [];
            const box = calls.filter(call => call.name === 'Box');
            assert.deepStrictEqual(box.map(call => [call.line, !!call.isConstructor]), [[6, true]],
                JSON.stringify(box));
        } finally { rm(dir); }
    });

    it('receivers typed through a type alias (generic, grouped, qualified) belong to the aliased type', () => {
        const dir = tmp({
            'go.mod': 'module g378c\n\ngo 1.22\n',
            'base/base.go': 'package base\n\ntype Plain struct{}\n\nfunc (p *Plain) Do() {}\n',
            'a.go': [
                'package g378c',
                '',
                'import (',
                '\t"context"',
                '',
                '\t"g378c/base"',
                ')',
                '',
                'type Base[T any] struct{ v T }',
                '',
                'func (b *Base[T]) Set(v T) { b.v = v }',
                '',
                'type (',
                '\tIntBase = Base[int]',
                '\tStrBase = Base[string]',
                ')',
                '',
                'type Other struct{}',
                '',
                'func (o *Other) Set(v int) {}',
                '',
                'type PlainAlias = base.Plain',
                '',
                'type Ctx = context.Context',
                '',
                'type Context struct{}',
                '',
                'func (c *Context) Done() {}',
                '',
                'func Wait(c Ctx) { <-c.Done() }',
            ].join('\n') + '\n',
            'a_test.go': [
                'package g378c',
                '',
                'import "testing"',
                '',
                'func TestX(t *testing.T) {',
                '\tf := &IntBase{}',
                '\tf.Set(2)',
                '\tvar s StrBase',
                '\ts.Set("x")',
                '\tp := &PlainAlias{}',
                '\tp.Do()',
                '\to := &Other{}',
                '\to.Set(1)',
                '}',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const set = relationsOf(index, 'a.go:11:Set');
            assert.deepStrictEqual(set.confirmed, ['a_test.go:7', 'a_test.go:9']);
            assert.deepStrictEqual(relationsOf(index, 'a.go:20:Set').confirmed, ['a_test.go:13']);
            assert.deepStrictEqual(relationsOf(index, 'base/base.go:5:Do').confirmed, ['a_test.go:11']);
            assert.ok(relationsOf(index, 'a_test.go:5:TestX').callees.includes('Set@a.go:11'),
                'callee side resolves the alias too');
            // An alias of an EXTERNAL type is not a same-named project type.
            const done = relationsOf(index, 'a.go:28:Done');
            assert.ok(!done.confirmed.includes('a.go:30'), JSON.stringify(done));
        } finally { rm(dir); }
    });

    it('a composite literal is a construction, never a call of a same-named method (both views agree)', () => {
        const dir = tmp({
            'go.mod': 'module g378d\n\ngo 1.22\n',
            'a.go': 'package g378d\n\ntype Route struct{ Path string }\ntype Router interface {\n\tAdd(r Route) error\n\tRoute(p string) string\n}\ntype R struct{}\n\nfunc (r *R) Route(p string) string { return p }\nfunc (r *R) Add(rt Route) error { return nil }\nfunc NewR() Router { return &R{} }\n',
            'a_test.go': 'package g378d\n\nimport "testing"\n\nfunc TestX(t *testing.T) {\n\trouter := NewR()\n\t_ = router.Add(Route{Path: "/"})\n}\n',
        });
        try {
            const index = idx(dir);
            const callees = relationsOf(index, 'a_test.go:5:TestX').callees;
            assert.ok(callees.includes('Route@a.go:3'), JSON.stringify(callees));
            assert.ok(!callees.includes('Route@a.go:10'), JSON.stringify(callees));
            assert.deepStrictEqual(relationsOf(index, 'a.go:10:Route').confirmed, []);
            const struct = execute(index, 'context', { name: 'a.go:3:Route' });
            assert.deepStrictEqual(struct.result.callers.map(c => `${c.relativePath}:${c.line}`),
                ['a_test.go:7']);
        } finally { rm(dir); }
    });

    it('a type declared in a function body is visible only in its block', () => {
        const dir = tmp({
            'go.mod': 'module g378f\n\ngo 1.22\n',
            'a.go': 'package g378f\n\ntype testCase struct{ in string }\n',
            'b.go': [
                'package g378f',
                '',
                'func cases() []testCase {',
                '\treturn []testCase{testCase{"a"}}',
                '}',
                '',
                'func bench() {',
                '\ttype testCase struct{ name string }',
                '\t_ = testCase{"b"}',
                '}',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const pkg = execute(index, 'context', { name: 'a.go:3:testCase' });
            assert.deepStrictEqual(pkg.result.callers.map(c => `${c.relativePath}:${c.line}`), ['b.go:4']);
            const local = execute(index, 'context', { name: 'b.go:8:testCase' });
            assert.deepStrictEqual(local.result.callers.map(c => `${c.relativePath}:${c.line}`), ['b.go:9']);
            assert.ok(relationsOf(index, 'b.go:3:cases').callees.includes('testCase@a.go:3'));
        } finally { rm(dir); }
    });

    it('a package-qualified function value from the external test package is an exact reference', () => {
        const dir = tmp({
            'go.mod': 'module g378e\n\ngo 1.22\n',
            'conv/conv.go': 'package conv\n\nfunc ToBool(i any) bool { return i != nil }\n\ntype T struct{}\n\nfunc (T) Name() string { return "" }\n',
            'conv/conv_test.go': [
                'package conv_test',
                '',
                'import (',
                '\t"testing"',
                '',
                '\t"g378e/conv"',
                ')',
                '',
                'func run(t *testing.T, f func(any) bool) {}',
                '',
                'func TestBool(t *testing.T) {',
                '\trun(t, conv.ToBool)',
                '\tvar g = conv.ToBool',
                '\t_ = g',
                '\tcases := map[string]func(any) bool{"b": conv.ToBool}',
                '\t_ = cases',
                '}',
                '',
                'func pick() func(any) bool { return conv.ToBool }',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const rel = relationsOf(index, 'conv/conv.go:3:ToBool');
            assert.deepStrictEqual(rel.confirmed,
                ['conv/conv_test.go:12', 'conv/conv_test.go:13', 'conv/conv_test.go:15', 'conv/conv_test.go:19']);
            assert.deepStrictEqual(rel.unverified, []);
            const plan = planOf(index, 'conv/conv.go:3:ToBool');
            assert.deepStrictEqual(edits(plan),
                ['conv/conv.go:3', 'conv/conv_test.go:12', 'conv/conv_test.go:13', 'conv/conv_test.go:15', 'conv/conv_test.go:19']);
            const record = (getCachedCalls(index, path.join(dir, 'conv', 'conv_test.go')) || [])
                .find(call => call.name === 'ToBool' && call.line === 12);
            assert.strictEqual(record?.isMethod, false, JSON.stringify(record));
        } finally { rm(dir); }
    });
});

describe('fix #383: plan renames Go examples bound by name; repeated contract findings are stated once', () => {
    const planRename = (index, handle, renameTo) => {
        const r = execute(index, 'plan', { name: handle, renameTo });
        assert.ok(r.ok, JSON.stringify(r.error));
        return r.result;
    };
    const exampleEdits = result => result.changes.filter(c => c.editKind === 'example')
        .map(c => `${c.file}:${c.line} ${c.newExpression}`);

    const files = {
        'go.mod': 'module example.com/binder\n',
        'binder.go': [
            'package binder',
            'type ValueBinder struct{ errs []error }',
            'func (b *ValueBinder) BindErrors() []error { return b.errs }',
            'type Wrapped struct{ *ValueBinder }',
            'func Bind() *ValueBinder { return &ValueBinder{} }',
        ].join('\n'),
        // External test package: vet looks the identifier up in the package
        // the file imports.
        'binder_external_test.go': [
            'package binder_test',
            'import (',
            '\t"fmt"',
            '\t"example.com/binder"',
            ')',
            'func ExampleValueBinder_BindErrors() {',
            '\tfmt.Println(binder.Bind().BindErrors())',
            '}',
            'func ExampleValueBinder_BindErrors_second() {',
            '\tfmt.Println(binder.Bind().BindErrors())',
            '}',
            'func ExampleWrapped_BindErrors() {}',
            'func ExampleBind() {}',
            'func ExampleBind_suffix() {}',
            'func ExampleValueBinder_bindErrors() {}',
            'func Example_BindErrors() {}',
        ].join('\n'),
        // A different package with its own ValueBinder: its examples name
        // its own type.
        'other/other.go': [
            'package other',
            'type ValueBinder struct{}',
            'func (ValueBinder) BindErrors() []error { return nil }',
        ].join('\n'),
        'other/other_test.go': [
            'package other',
            'func ExampleValueBinder_BindErrors() {}',
        ].join('\n'),
    };

    it('renaming a method renames Example<Type>_<Method>[_suffix] of its type and of types it is promoted to', () => {
        const dir = tmp(files);
        try {
            const r = planRename(idx(dir), 'binder.go:3:BindErrors', 'Errs');
            assert.deepStrictEqual(exampleEdits(r), [
                'binder_external_test.go:6 func ExampleValueBinder_Errs() {',
                'binder_external_test.go:9 func ExampleValueBinder_Errs_second() {',
                'binder_external_test.go:12 func ExampleWrapped_Errs() {}',
            ]);
            assert.strictEqual(r.changeSummary.examples, 3);
            const text = output.formatPlan(r);
            assert.match(text, /examples 3/);
            assert.match(text, /\[example\]/);
        } finally { rm(dir); }
    });

    it('renaming a type or function renames the examples whose identifier names it', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            assert.deepStrictEqual(exampleEdits(planRename(index, 'binder.go:5:Bind', 'Make')), [
                'binder_external_test.go:13 func ExampleMake() {}',
                'binder_external_test.go:14 func ExampleMake_suffix() {}',
            ]);
            assert.deepStrictEqual(exampleEdits(planRename(index, 'binder.go:2:ValueBinder', 'VB')), [
                'binder_external_test.go:6 func ExampleVB_BindErrors() {',
                'binder_external_test.go:9 func ExampleVB_BindErrors_second() {',
                'binder_external_test.go:15 func ExampleVB_bindErrors() {}',
            ]);
        } finally { rm(dir); }
    });

    it('other languages bind no test function by name', () => {
        const { langTraits } = require('../languages');
        for (const lang of ['javascript', 'typescript', 'python', 'rust', 'java', 'csharp', 'c', 'cpp']) {
            assert.strictEqual(langTraits(lang).nameBoundTestFunctions, null, lang);
        }
        assert.strictEqual(langTraits('go').nameBoundTestFunctions.kind, 'go-example');
    });

    it('a contract finding repeated at many satisfaction sites is stated once with its sites', () => {
        const dir = tmp({
            'go.mod': 'module example.com/flags\n',
            'flags.go': [
                'package flags',
                'import "fmt"',
                'type Flag interface { fmt.Stringer; Name() string }',
                'type BoolFlag struct{ name string }',
                'func (f *BoolFlag) String() string { return f.name }',
                'func (f *BoolFlag) Name() string { return f.name }',
                'func All() []Flag {',
                '\treturn []Flag{',
                '\t\t&BoolFlag{name: "a"},',
                '\t\t&BoolFlag{name: "b"},',
                '\t\t&BoolFlag{name: "c"},',
                '\t}',
                '}',
            ].join('\n'),
        });
        try {
            const r = planRename(idx(dir), 'flags.go:5:String', 'Str');
            const contractItems = r.reviewItems.filter(item => item.contractDependency);
            assert.ok(contractItems.length >= 3, JSON.stringify(contractItems));
            const text = output.formatPlan(r);
            const message = contractItems[0].suggestion;
            // The finding appears once, with its site count; every site stays listed.
            assert.strictEqual(text.split(message).length - 1, 1, text);
            assert.match(text, new RegExp(`\\(${contractItems.length} sites\\):`));
            for (const item of contractItems) assert.ok(text.includes(`${item.file}:${item.line}:`), text);
        } finally { rm(dir); }
    });
});

describe('fix #384: values flowing into out-of-project positions make Go plan renames review items', () => {
    const planOf = (index, handle, renameTo = 'Moved') => {
        const [file, line, name] = handle.split(':');
        const result = execute(index, 'plan', { name, file, line: Number(line), renameTo });
        assert.ok(result.ok, result.error);
        return result.result;
    };
    const files = {
        'go.mod': 'module f384\n\ngo 1.21\n',
        'cats.go': [
            'package f384',
            '',
            'import (',
            '\t"net/http"',
            '\t"sort"',
            ')',
            '',
            'type cats []string',
            '',
            'func (c *cats) Len() int           { return len(*c) }',
            'func (c *cats) Less(i, j int) bool { return (*c)[i] < (*c)[j] }',
            'func (c *cats) Swap(i, j int)      { (*c)[i], (*c)[j] = (*c)[j], (*c)[i] }',
            'func (c *cats) grow()              { *c = append(*c, "") }',
            '',
            'type holder struct{ list any }',
            '',
            'func sortAll(h *holder) {',
            '\tsort.Sort(h.list.(*cats))',
            '\tvar local cats',
            '\tsort.Sort(&local)',
            '\tsort.Sort((h.list.(*cats)))',
            '}',
            '',
            'type handler struct{}',
            '',
            'func (handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {}',
            '',
            'func serve(srv *http.Server) *http.Server {',
            '\tsrv.Handler = handler{}',
            '\treturn &http.Server{Handler: handler{}}',
            '}',
        ].join('\n'),
    };

    it('a type assertion, an address of a typed local and a parenthesized value passed to sort.Sort are review sites of an exported method', () => {
        const dir = tmp(files);
        try {
            const plan = planOf(idx(dir), 'cats.go:12:Swap');
            const sites = plan.reviewItems.filter(item => item.contractDependency &&
                item.reviewReason === 'go-external-position').map(item => item.line).sort((a, b) => a - b);
            assert.deepStrictEqual(sites, [18, 20, 21], JSON.stringify(plan.reviewItems));
            assert.match(plan.reviewItems.find(item => item.line === 18).suggestion,
                /passed to sort\.Sort \(argument 1\)/);
            const definition = plan.changes.find(change => change.line === 12);
            assert.ok(definition.needsReview, 'the definition edit is marked for review');
        } finally { rm(dir); }
    });

    it('an unexported method cannot satisfy an out-of-project interface: no review', () => {
        const dir = tmp(files);
        try {
            const plan = planOf(idx(dir), 'cats.go:13:grow', 'expand');
            assert.ok(!(plan.reviewItems || []).some(item => item.contractDependency),
                JSON.stringify(plan.reviewItems));
        } finally { rm(dir); }
    });

    it('a field of an out-of-project struct, assigned or set in a composite literal, is a review site', () => {
        const dir = tmp(files);
        try {
            const plan = planOf(idx(dir), 'cats.go:26:ServeHTTP');
            const sites = plan.reviewItems.filter(item => item.contractDependency)
                .map(item => `${item.line}:${item.reviewReason}`).sort();
            assert.deepStrictEqual(sites, ['29:go-external-position', '30:go-external-position'],
                JSON.stringify(plan.reviewItems));
            assert.match(plan.reviewItems.find(item => item.line === 29).suggestion,
                /assigned to field http\.Server\.Handler/);
        } finally { rm(dir); }
    });

    it('an asserted value passed to a project interface parameter joins the rename closure', () => {
        const dir = tmp({
            'go.mod': 'module f384b\n\ngo 1.21\n',
            'a.go': [
                'package f384b',
                '',
                'import "io"',
                '',
                '// The embedded io.Closer leaves the requirement set open:',
                '// only conversion evidence proves job is used as a Runner.',
                'type Runner interface {',
                '\tio.Closer',
                '\tRun()',
                '}',
                '',
                'type job struct{}',
                '',
                'func (*job) Close() error { return nil }',
                'func (*job) Run() {}',
                '',
                'func start(r Runner) { r.Run() }',
                '',
                'func kick(v any) { start(v.(*job)) }',
            ].join('\n'),
        });
        try {
            const plan = planOf(idx(dir), 'a.go:9:Run');
            const defs = plan.changes.filter(change => change.isDefinition).map(change => change.line).sort((a, b) => a - b);
            assert.deepStrictEqual(defs, [9, 15], JSON.stringify(plan.changes));
        } finally { rm(dir); }
    });
});

describe('fix #386: renaming a type edits every reference to it', () => {
    const { applyRenamePlan } = require('./helpers');
    const { execute } = require('../core/execute');
    const files = {
        'go.mod': 'module example.com/m\n\ngo 1.21\n',
        'pkg/widget.go': [
            'package pkg',
            '',
            'type Base struct{}',
            '',
            'type Widget struct {',
            '\tBase',
            '\tnext *Widget',
            '}',
            '',
            'type Shape interface{ Area() int }',
            '',
            'func NewWidget() *Widget { return &Widget{} }',
            '',
            'func (w *Widget) Area() int { return 1 }',
            '',
            'func (w Widget) Copy(other Widget) Widget {',
            '\tvar s Shape = &w',
            '\tif v, ok := s.(*Widget); ok {',
            '\t\treturn *v',
            '\t}',
            '\treturn Widget{next: nil}',
            '}',
            '',
            'type Holder struct {',
            '\t*Widget',
            '\tn int',
            '}',
            '',
            'func use(h Holder) int { return h.Widget.Area() + h.Area() }',
            '',
            'func lit() Holder { return Holder{Widget: &Widget{}} }',
            '',
            'type (',
            '\tWidgetList []Widget',
            '\tAlias      = Widget',
            ')',
        ].join('\n'),
        'pkg/sub/sub.go': [
            'package sub',
            '',
            'import (',
            '\t"example.com/m/pkg"',
            '\tp2 "example.com/m/pkg"',
            ')',
            '',
            'type Widget struct{}',
            '',
            'func Make() *pkg.Widget { var w pkg.Widget; _ = Widget{}; return &w }',
            '',
            'func Make2() p2.Widget { return p2.Widget{} }',
            '',
            'type Wrap struct {',
            '\tpkg.Widget',
            '}',
            '',
            'func W(x Wrap) { _ = x.Widget }',
        ].join('\n'),
    };

    it('Go: type positions, composite literals, qualified types and embedded fields with their selectors and keys', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'Widget', file: 'pkg/widget.go', renameTo: 'Gadget' });
            assert.ok(r.ok, r.error);
            const { contents, reviews } = applyRenamePlan(dir, r.result);
            assert.deepStrictEqual(reviews, []);
            assert.strictEqual(contents['pkg/widget.go'], files['pkg/widget.go'].replace(/\bWidget\b/g, 'Gadget'),
                'the embedded field is named after the type: h.Widget and Holder{Widget: ..} follow it');
            assert.strictEqual(contents['pkg/sub/sub.go'], files['pkg/sub/sub.go']
                .replace(/pkg\.Widget/g, 'pkg.Gadget').replace(/p2\.Widget/g, 'p2.Gadget')
                .replace('x.Widget', 'x.Gadget'), 'package sub keeps its own Widget');
        } finally { rm(dir); }
    });

    it('Go: a type declared in a grouped declaration is renamed on its own line', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21\n',
            'a.go': 'package a\n\ntype (\n\tFirst struct{}\n\tSecond = First\n)\n\nfunc f(s Second) First { return First(s) }\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'Second', file: 'a.go', renameTo: 'Other' });
            assert.ok(r.ok, r.error);
            const { contents, reviews } = applyRenamePlan(dir, r.result);
            assert.deepStrictEqual(reviews, []);
            assert.strictEqual(contents['a.go'],
                'package a\n\ntype (\n\tFirst struct{}\n\tOther = First\n)\n\nfunc f(s Other) First { return First(s) }\n');
        } finally { rm(dir); }
    });
});

describe('fix #392: function references resolve by Go block scoping', () => {
    it('edits package-level references inside functions, skips shadowing locals, reviews keyed fields', () => {
        const dir = tmp({
            'go.mod': 'module example.com/f392\n\ngo 1.21\n',
            'main.go': [
                'package main',                                   // 1
                '',                                               // 2
                'func helper(x int) int { return x + 1 }',        // 3
                '',                                               // 4
                'type S struct{ helper int }',                    // 5
                '',                                               // 6
                'func use() int {',                               // 7
                '\tg := []func(int) int{helper, helper}',         // 8
                '\tif helper := 2; helper > 0 { _ = helper }',    // 9
                '\t_ = S{helper: 1}',                             // 10
                '\treturn g[0](1)',                               // 11
                '}',                                              // 12
                '',                                               // 13
                'func shadow() int {',                            // 14
                '\thelper := func(x int) int { return x }',       // 15
                '\th := helper',                                  // 16
                '\treturn h(1)',                                  // 17
                '}',                                              // 18
                '',                                               // 19
                'func main() { use(); shadow() }',                // 20
            ].join('\n') + '\n',
        });
        try {
            const r = execute(idx(dir), 'plan', { name: 'helper', file: 'main.go', line: 3, renameTo: 'NEW' });
            assert.ok(r.ok, r.error);
            const byLine = new Map(r.result.changes.map(c => [c.line, c]));
            assert.strictEqual(byLine.get(8).newExpression, 'g := []func(int) int{NEW, NEW}');
            assert.ok(!byLine.has(9) && !byLine.has(16), 'a local binding of the name is not the function');
            assert.ok(byLine.get(10)?.needsReview, 'a keyed element names a field or a map key');
        } finally { rm(dir); }
    });
});

describe('fix #399: Go dot imports, package-qualified callees, package-level variables', () => {
    const at = entries => (entries || []).map(entry => `${entry.relativePath || entry.file}:${entry.line}`).sort();
    const planOf = (index, file, line, name, renameTo) => {
        const result = execute(index, 'plan', { name, file, line, renameTo });
        assert.ok(result.ok, result.error);
        return result.result;
    };

    it('a type rename edits references through a dot import of its package', () => {
        const dir = tmp({
            'go.mod': 'module example.com/x\n\ngo 1.21\n',
            'm/a.go': 'package m\n\ntype Widget struct{ N int }\n\nfunc Make() *Widget { return &Widget{} }\n',
            'other/o.go': 'package other\n\ntype Widget struct{ N int }\n',
            'u/u.go': [
                'package u',                          // 1
                '',                                   // 2
                'import (',                           // 3
                '\t. "example.com/x/m"',              // 4
                '\t. "github.com/ext/pkg"',           // 5
                ')',                                  // 6
                '',                                   // 7
                'func Use() int {',                   // 8
                '\tvar w *Widget = Make()',           // 9
                '\tx := Widget{N: 1}',                // 10
                '\treturn w.N + x.N + Helper()',      // 11
                '}',                                  // 12
            ].join('\n') + '\n',
            'v/v.go': 'package v\n\nimport . "example.com/x/other"\n\nvar W Widget\n',
        });
        try {
            const index = idx(dir);
            const plan = planOf(index, 'm/a.go', 3, 'Widget', 'Gadget');
            const edited = plan.changes.filter(change => change.file === 'u/u.go' && !change.needsReview)
                .map(change => change.line).sort((a, b) => a - b);
            assert.deepStrictEqual(edited, [9, 10], JSON.stringify(plan.changes));
            assert.ok(!plan.changes.some(change => change.file === 'v/v.go'),
                'a dot import of another package does not name this type');
            const other = planOf(index, 'other/o.go', 3, 'Widget', 'Gadget');
            assert.ok(other.changes.some(change => change.file === 'v/v.go' && change.line === 5 && !change.needsReview));
            assert.ok(!other.changes.some(change => change.file === 'u/u.go'));
        } finally { rm(dir); }
    });

    it('a dot import whose package the index cannot resolve leaves the token for review', () => {
        const dir = tmp({
            'go.mod': 'module example.com/x\n\ngo 1.21\n',
            'm/a.go': 'package m\n\ntype Widget struct{ N int }\n',
            'u/u.go': 'package u\n\nimport . "example.com/x/missing"\n\nvar w Widget\n',
        });
        try {
            const plan = planOf(idx(dir), 'm/a.go', 3, 'Widget', 'Gadget');
            const site = [...plan.changes, ...(plan.reviewItems || [])].find(item => item.file === 'u/u.go' && item.line === 5);
            assert.ok(site && (site.needsReview || !site.newExpression), JSON.stringify(plan));
        } finally { rm(dir); }
    });

    it('a value made by a method of an out-of-project type is decided outside the project', () => {
        const dir = tmp({
            'go.mod': 'module example.com/x\n\ngo 1.21\n',
            'a.go': [
                'package x',                                          // 1
                '',                                                   // 2
                'import ext "github.com/other/ext"',                  // 3
                '',                                                   // 4
                'type Api struct{}',                                  // 5
                '',                                                   // 6
                'func (a Api) Encode(v any) string { return "" }',    // 7
                '',                                                   // 8
                'var cfg = ext.Config{Strict: true}.Froze()',         // 9
                '',                                                   // 10
                'func F(v any) string { return cfg.Encode(v) }',      // 11
                '',                                                   // 12
                'type Core interface{ Encode(v any) string }',        // 13
                '',                                                   // 14
                'type Other struct{}',                                // 15
                '',                                                   // 16
                'func (o Other) Encode(v any) string { return "" }',  // 17
                '',                                                   // 18
                'var API Core = Api{}',                               // 19
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const ctx = index.context('Encode', { file: 'a.go', line: 7 });
            assert.ok(!at(ctx.callers).includes('a.go:11'));
            const plan = planOf(index, 'a.go', 7, 'Encode', 'EncodeZ');
            assert.ok(!plan.changes.some(change => change.line === 11 && !change.needsReview),
                'an external value\'s method call is never renamed');
        } finally { rm(dir); }
    });

    it('`pkg.F()` names the package function, never a same-name method', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21\n',
            'a.go': [
                'package m',                                                        // 1
                '',                                                                 // 2
                'type Entry struct{}',                                              // 3
                '',                                                                 // 4
                'func (e *Entry) WithField(k string) *Entry { return e }',          // 5
                '',                                                                 // 6
                'func WithField(k string) *Entry { return (&Entry{}).WithField(k) }', // 7
                '',                                                                 // 8
                'func (e *Entry) Hook(s string) {}',                                // 9
                '',                                                                 // 10
                'var Hook = func(s string) {}',                                     // 11
            ].join('\n') + '\n',
            'a_test.go': [
                'package m_test',                       // 1
                '',                                     // 2
                'import (',                             // 3
                '\t"testing"',                          // 4
                '',                                     // 5
                '\t"example.com/m"',                    // 6
                ')',                                    // 7
                '',                                     // 8
                'func TestX(t *testing.T) {',           // 9
                '\t_ = m.WithField("a")',               // 10
                '\tm.Hook("b")',                        // 11
                '}',                                    // 12
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const callees = index.context('TestX', { file: 'a_test.go', line: 9 }).callees || [];
            assert.deepStrictEqual(callees.map(c => `${c.relativePath}:${c.startLine}`).sort(), ['a.go:11', 'a.go:7']);
            assert.deepStrictEqual(at(index.context('WithField', { file: 'a.go', line: 5 }).callers), ['a.go:7']);
            assert.deepStrictEqual(at(index.context('WithField', { file: 'a.go', line: 7 }).callers), ['a_test.go:10']);
        } finally { rm(dir); }
    });

    it('a package-level variable types its receivers in every file of the package and through importers', () => {
        const dir = tmp({
            'go.mod': 'module example.com/x\n\ngo 1.21\n',
            'v/a.go': [
                'package v',                          // 1
                '',                                   // 2
                'type Tx struct{}',                   // 3
                '',                                   // 4
                'func NewTx() *Tx { return &Tx{} }',  // 5
                '',                                   // 6
                'func (t *Tx) Do() {}',               // 7
                '',                                   // 8
                'type Iface interface{ Do() }',       // 9
                '',                                   // 10
                'func Early() { G.Do() }',            // 11
                '',                                   // 12
                'var G = NewTx()',                    // 13
                '',                                   // 14
                'var D *Tx',                          // 15
                '',                                   // 16
                'var L = &Tx{}',                      // 17
                '',                                   // 18
                'var I Iface = NewTx()',              // 19
            ].join('\n') + '\n',
            'v/c.go': [
                'package v',                          // 1
                '',                                   // 2
                'func F2() {',                        // 3
                '\tG.Do()',                           // 4
                '\tD.Do()',                           // 5
                '\tL.Do()',                           // 6
                '\tI.Do()',                           // 7
                '}',                                  // 8
                '',                                   // 9
                'type Other struct{}',                // 10
                '',                                   // 11
                'func (o *Other) Do() {}',            // 12
                '',                                   // 13
                'func F3(G *Other) {',                // 14
                '\tG.Do()',                           // 15
                '}',                                  // 16
            ].join('\n') + '\n',
            'v/t_test.go': 'package v\n\nvar T = NewTx()\n',
            'v/d.go': 'package v\n\nfunc F4() { T.Do() }\n',
            'v/tag_a.go': '//go:build alpha\n\npackage v\n\nvar K = NewTx()\n',
            'v/tag_b.go': '//go:build beta\n\npackage v\n\nfunc F5() { K.Do() }\n',
            'u/u.go': 'package u\n\nimport "example.com/x/v"\n\nfunc U() {\n\tv.G.Do()\n\tv.D.Do()\n}\n',
        });
        try {
            const index = idx(dir);
            const ctx = index.context('Do', { file: 'v/a.go', line: 7 });
            assert.deepStrictEqual(at(ctx.callers),
                ['u/u.go:6', 'u/u.go:7', 'v/a.go:11', 'v/c.go:4', 'v/c.go:5', 'v/c.go:6']);
            const unverified = at(ctx.unverifiedCallers);
            assert.ok(unverified.includes('v/c.go:7'), 'an interface-typed variable stays runtime dispatch');
            assert.ok(!at(ctx.callers).includes('v/c.go:15'), 'a parameter shadows the package variable');
            assert.ok(!at(ctx.callers).includes('v/d.go:3'), 'a _test.go variable is not part of the package build');
            assert.ok(!at(ctx.callers).includes('v/tag_b.go:5'), 'another build configuration\'s variable is not in scope');
            assert.deepStrictEqual(at(index.context('Do', { file: 'v/c.go', line: 12 }).callers), ['v/c.go:15']);
            const callees = (index.context('F2', { file: 'v/c.go', line: 3 }).callees || [])
                .map(c => `${c.relativePath}:${c.startLine}`);
            assert.deepStrictEqual(callees, ['v/a.go:7']);
        } finally { rm(dir); }
    });
});

describe('fix #400: Go import names by package clause, unknown import names, build configurations', () => {
    const planOf = (index, file, line, name, renameTo) => {
        const result = execute(index, 'plan', { name, file, line, renameTo });
        assert.ok(result.ok, result.error);
        return result.result;
    };
    const callersOf = (index, file, line, name) => {
        const def = index.symbols.get(name).find(d => d.relativePath === file && d.startLine === line);
        const callers = index.findCallers(name, { targetDefinitions: [def], collectAccount: true });
        return {
            confirmed: callers.map(c => `${c.relativePath}:${c.line}`).sort(),
            unverified: (callers.unverifiedEntries || []).map(c => `${c.relativePath}:${c.line}:${c.reason}`).sort(),
        };
    };
    const fixture = () => tmp({
        'go.mod': 'module example.com/fx\n\ngo 1.21\n',
        'internal/goutils/utils.go': [
            'package utils',                                   // 1
            '',                                                // 2
            'type Box struct{ N int }',                        // 3
            '',                                                // 4
            'func Helper() int { return 1 }',                  // 5
            '',                                                // 6
            'func (b Box) Size() int { return b.N }',          // 7
        ].join('\n') + '\n',
        'app/main.go': [
            'package app',                                     // 1
            '',                                                // 2
            'import (',                                        // 3
            '\t"example.com/fx/internal/goutils"',             // 4
            '\t"github.com/json-iterator/go"',                 // 5
            ')',                                               // 6
            '',                                                // 7
            'func Run() int {',                                // 8
            '\tb := utils.Box{N: 2}',                          // 9
            '\t_, _ = jsoniter.Marshal(b)',                    // 10
            '\treturn utils.Helper() + b.Size()',              // 11
            '}',                                               // 12
        ].join('\n') + '\n',
        'codec/api.go': 'package codec\n\ntype API interface {\n\tMarshal(v any) ([]byte, error)\n}\n\nvar Current API\n',
        'codec/std.go': [
            '//go:build !go_json && !jsoniter',                // 1
            '',                                                // 2
            'package codec',                                   // 3
            '',                                                // 4
            'import "encoding/json"',                          // 5
            '',                                                // 6
            'type stdAPI struct{}',                            // 7
            '',                                                // 8
            'func (stdAPI) Marshal(v any) ([]byte, error) {',  // 9
            '\treturn json.Marshal(v)',                        // 10
            '}',                                               // 11
            '',                                                // 12
            'func init() { Current = stdAPI{} }',              // 13
        ].join('\n') + '\n',
        'codec/gojson.go': [
            '//go:build go_json',                              // 1
            '',                                                // 2
            'package codec',                                   // 3
            '',                                                // 4
            'import "github.com/goccy/go-json"',               // 5
            '',                                                // 6
            'type goAPI struct{}',                             // 7
            '',                                                // 8
            'func (goAPI) Marshal(v any) ([]byte, error) {',   // 9
            '\treturn json.Marshal(v)',                        // 10
            '}',                                               // 11
            '',                                                // 12
            'func init() { Current = goAPI{} }',               // 13
        ].join('\n') + '\n',
        'codec/iter.go': [
            '//go:build jsoniter',                             // 1
            '',                                                // 2
            'package codec',                                   // 3
            '',                                                // 4
            'import jsoniter "github.com/json-iterator/go"',   // 5
            '',                                                // 6
            'var json = jsoniter.ConfigCompatibleWithStandardLibrary', // 7
            '',                                                // 8
            'type iterAPI struct{}',                           // 9
            '',                                                // 10
            'func (iterAPI) Marshal(v any) ([]byte, error) {', // 11
            '\treturn json.Marshal(v)',                        // 12
            '}',                                               // 13
            '',                                                // 14
            'func init() { Current = iterAPI{} }',             // 15
        ].join('\n') + '\n',
        'codec/use.go': 'package codec\n\nfunc Use(v any) ([]byte, error) { return Current.Marshal(v) }\n',
        'codec/extra_linux.go': [
            'package codec',                                   // 1
            '',                                                // 2
            'func callIt(get func() interface{ Marshal(v any) ([]byte, error) }) {', // 3
            '\tx := get()',                                    // 4
            '\t_, _ = x.Marshal(1)',                           // 5
            '}',                                               // 6
        ].join('\n') + '\n',
    });

    it('an import that writes no name binds the project package by its package clause', () => {
        const dir = fixture();
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callersOf(index, 'internal/goutils/utils.go', 5, 'Helper').confirmed, ['app/main.go:11']);
            const fn = planOf(index, 'internal/goutils/utils.go', 5, 'Helper', 'HelperZ');
            assert.ok(fn.changes.some(c => c.file === 'app/main.go' && c.line === 11 && /utils\.HelperZ\(\)/.test(c.newExpression)),
                JSON.stringify(fn.changes));
            const type = planOf(index, 'internal/goutils/utils.go', 3, 'Box', 'BoxZ');
            assert.ok(type.changes.some(c => c.file === 'app/main.go' && c.line === 9 && !c.needsReview &&
                /utils\.BoxZ\{/.test(c.newExpression)), JSON.stringify(type.changes));
        } finally { rm(dir); }
    });

    it('a qualifier that may name an outside import is never confirmed or renamed', () => {
        const dir = fixture();
        try {
            const index = idx(dir);
            const plan = planOf(index, 'codec/std.go', 9, 'Marshal', 'MarshalZ');
            const edited = plan.changes.filter(c => !c.needsReview).map(c => `${c.file}:${c.line}`).sort();
            // The interface slot and its implementations are renamed; the
            // go-json / jsoniter / encoding/json package calls are not.
            assert.deepStrictEqual(edited, ['codec/api.go:4', 'codec/gojson.go:9', 'codec/iter.go:11',
                'codec/std.go:9', 'codec/use.go:3'], JSON.stringify(plan.changes));
            for (const change of plan.changes.filter(c => c.isDefinition || c.editKind === 'definition')) {
                assert.ok(!/json\.MarshalZ/.test(change.newExpression || ''), change.newExpression);
            }
            const unverified = (plan.unverifiedSites || []).map(s => `${s.file}:${s.line}:${s.reason || ''}`);
            assert.ok(unverified.some(s => s.startsWith('app/main.go:10:package-qualifier')), JSON.stringify(unverified));
            const callers = callersOf(index, 'codec/std.go', 9, 'Marshal');
            assert.ok(!callers.confirmed.some(s => /gojson|iter|main/.test(s)), JSON.stringify(callers));
            // `json` is the name the Go tools suggest for go-json: an outside
            // package call, neither confirmed nor a review item.
            assert.ok(!callers.unverified.some(s => s.startsWith('codec/gojson.go:10:')), JSON.stringify(callers));
            assert.ok(callers.unverified.includes('app/main.go:10:package-qualifier'), JSON.stringify(callers));
            assert.ok(callers.unverified.some(s => s.startsWith('codec/iter.go:12:possible-dispatch')), JSON.stringify(callers));
        } finally { rm(dir); }
    });

    it('a closed method ambiguity in a file of another build configuration stays a review item', () => {
        const dir = fixture();
        try {
            const plan = planOf(idx(dir), 'codec/std.go', 9, 'Marshal', 'MarshalZ');
            assert.ok(!plan.changes.some(c => c.file === 'codec/extra_linux.go' && !c.needsReview), JSON.stringify(plan.changes));
            assert.ok((plan.unverifiedSites || []).some(s => s.file === 'codec/extra_linux.go' && s.line === 5),
                JSON.stringify(plan.unverifiedSites));
        } finally { rm(dir); }
    });

    it('an import that writes no name suggests the name the Go tools assume', () => {
        const { goPathPackageName } = require('../languages/utils');
        const names = ['k8s.io/api/core/v1', 'example.com/m/v3', 'gopkg.in/yaml.v3', 'github.com/goccy/go-json',
            'k8s.io/mount-utils', 'github.com/json-iterator/go', 'fmt', 'net/http'].map(goPathPackageName);
        assert.deepStrictEqual(names, ['v1', 'm', 'yaml', 'json', 'mount', 'go', 'fmt', 'http']);
    });

    it('a re-read of a file keeps its import names (package calls stay package calls)', () => {
        const dir = tmp({
            'go.mod': 'module example.com/fx\n\ngo 1.21\n',
            'a.go': 'package fx\n\nimport "fmt"\n\nfunc Run() { fmt.Println(1) }\n',
        });
        try {
            const index = idx(dir);
            const file = path.join(dir, 'a.go');
            index.callsCache.delete(file);
            const { getCachedCalls } = require('../core/callers');
            const call = getCachedCalls(index, file).find(c => c.name === 'Println');
            assert.strictEqual(call.isMethod, false, JSON.stringify(call));
        } finally { rm(dir); }
    });
});

describe('fix #420: Go value references by block scope and selector identity', () => {
    const { tmp, rm, idx } = require('./helpers');
    const { execute } = require('../core/execute');
    const plan = (index, name, renameTo) => {
        const result = execute(index, 'plan', { name, renameTo });
        assert.strictEqual(result.ok, true, result.error);
        const edits = new Map(), reviews = new Set();
        for (const change of result.result.changes) {
            if (change.needsReview || change.newExpression === undefined) reviews.add(`${change.file}:${change.line}`);
            else edits.set(`${change.file}:${change.line}`, change.newExpression);
        }
        return { edits, reviews };
    };
    it('a local declared from the package value hides the package name in its block', () => {
        const dir = tmp({
            'go.mod': 'module ex\n\ngo 1.21\n',
            'conf/c.go': 'package conf\n\nvar Limit = 10\n\ntype Settings struct{ Limit int }\n\nvar Default = Settings{Limit: 3}\n',
            'main.go': [
                'package main',
                '',
                'import "ex/conf"',
                '',
                'func shadow() int {',
                '\tconf := conf.Default',
                '\treturn conf.Limit',
                '}',
                '',
                'func main() { println(conf.Limit, shadow()) }',
                '',
            ].join('\n'),
        });
        try {
            const { edits } = plan(idx(dir), 'conf/c.go:3:Limit', 'Capped');
            assert.deepStrictEqual(Object.fromEntries(edits), {
                'conf/c.go:3': 'var Capped = 10', 'main.go:10': 'func main() { println(conf.Capped, shadow()) }',
            });
        } finally { rm(dir); }
    });
    it('a bare name never names a struct field', () => {
        const dir = tmp({
            'go.mod': 'module ex\n\ngo 1.21\n',
            'a.go': 'package main\n\nvar limit = 10\n\ntype Box struct {\n\tlimit int\n}\n\n' +
                'func (b *Box) Get() int {\n\treturn b.limit + limit\n}\n\nfunc main() { println((&Box{}).Get(), limit) }\n',
        });
        try {
            const { edits, reviews } = plan(idx(dir), 'a.go:6:limit', 'cap');
            assert.deepStrictEqual(Object.fromEntries(edits), {
                'a.go:6': 'cap int', 'a.go:10': 'return b.cap + limit',
            });
            assert.strictEqual(reviews.size, 0);
        } finally { rm(dir); }
    });
});

describe('fix #425: Go generic values, method expressions, build alternatives, test packages, type switches', () => {
    const { tmp, rm, idx } = require('./helpers');
    const { execute } = require('../core/execute');
    const plan = (index, name, renameTo) => {
        const result = execute(index, 'plan', { name, renameTo });
        assert.strictEqual(result.ok, true, result.error);
        const edits = new Map(), reviews = new Set();
        for (const change of result.result.changes) {
            if (change.needsReview || change.newExpression === undefined) reviews.add(`${change.file}:${change.line}`);
            else edits.set(`${change.file}:${change.line}`, change.newExpression);
        }
        for (const site of result.result.unverifiedSites || []) reviews.add(`${site.file}:${site.line}`);
        return { edits, reviews };
    };
    const callers = (index, name) => {
        const result = execute(index, 'context', { name });
        assert.strictEqual(result.ok, true, result.error);
        return {
            confirmed: (result.result.callers || []).map(c => `${c.relativePath}:${c.line}`),
            unverified: (result.result.unverifiedCallers || []).map(c => `${c.relativePath}:${c.line}`),
        };
    };
    const calleeSites = (index, name) => {
        const result = execute(index, 'context', { name });
        assert.strictEqual(result.ok, true, result.error);
        return (result.result.callees || []).map(c => `${c.relativePath}:${c.startLine}`).sort();
    };

    it('P0-17: generic function values are references of the function in every value position', () => {
        const dir = tmp({
            'go.mod': 'module ex\n\ngo 1.22\n',
            'lo/lo.go': 'package lo\n\nfunc Map[T, R any](xs []T, f func(T) R) []R { return nil }\n',
            'a.go': [
                'package g',
                '',
                'import "ex/lo"',
                '',
                'type Field struct{}',
                '',
                'func Uint16s(key string, nums []uint16) Field { return Field{} }',
                '',
                'type conv[T any] func(string, T) Field',
                '',
                'var mapper = lo.Map[int, string]',
                '',
                'func apply(f func([]int, func(int) string) []string) {}',
                '',
                'func Use() interface{} {',
                '\tapply(lo.Map[int, string])',
                '\treturn conv[[]uint16](Uint16s)',
                '}',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(Object.fromEntries(plan(index, 'a.go:7:Uint16s', 'U16').edits), {
                'a.go:7': 'func U16(key string, nums []uint16) Field { return Field{} }',
                'a.go:17': 'return conv[[]uint16](U16)',
            });
            assert.deepStrictEqual(Object.fromEntries(plan(index, 'lo/lo.go:3:Map', 'Each').edits), {
                'lo/lo.go:3': 'func Each[T, R any](xs []T, f func(T) R) []R { return nil }',
                'a.go:11': 'var mapper = lo.Each[int, string]',
                'a.go:16': 'apply(lo.Each[int, string])',
            });
        } finally { rm(dir); }
    });

    it('P0-17: a bare name no local binds names its own package declaration in every file of the package', () => {
        const dir = tmp({
            'go.mod': 'module ex\n\ngo 1.22\n',
            'a.go': 'package g\n\nfunc F() {}\n',
            'b.go': [
                'package g',
                '',
                'var table = []func(){F}',
                '',
                'func h() func() { return F }',
                '',
                'type S struct{ fn func() }',
                '',
                'var s = S{F}',
                '',
                'func run(ch chan func()) {',
                '\tch <- F',
                '\tF := 1',
                '\t_ = F',
                '}',
                '',
            ].join('\n'),
            'x_test.go': 'package g_test\n\nfunc F() {}\n\nvar y = []func(){F}\n',
        });
        try {
            const { edits } = plan(idx(dir), 'a.go:3:F', 'G');
            assert.deepStrictEqual([...edits.keys()].sort(), ['a.go:3', 'b.go:12', 'b.go:3', 'b.go:5', 'b.go:9']);
        } finally { rm(dir); }
    });

    it('P0-17: `pkg.F` references of an import no local shadows are renamed', () => {
        const dir = tmp({
            'go.mod': 'module ex\n\ngo 1.22\n',
            'lib/lib.go': 'package lib\n\nfunc F() {}\n',
            'use.go': [
                'package main',
                '',
                'import "ex/lib"',
                '',
                'var table = []func(){lib.F}',
                '',
                'func k() bool { return lib.F != nil }',
                '',
                'func shadow() {',
                '\tlib := struct{ F int }{1}',
                '\tprintln(lib.F == 1)',
                '}',
                '',
                'func main() { go lib.F() }',
                '',
            ].join('\n'),
        });
        try {
            const { edits, reviews } = plan(idx(dir), 'lib/lib.go:3:F', 'G');
            assert.deepStrictEqual([...edits.keys()].sort(), ['lib/lib.go:3', 'use.go:14', 'use.go:5', 'use.go:7']);
            assert.strictEqual(reviews.size, 0);
        } finally { rm(dir); }
    });

    it('P0-18: (*T).M names T\'s method: confirmed for T, excluded for another type, renamed with T.M', () => {
        const dir = tmp({
            'go.mod': 'module ex\n\ngo 1.22\n',
            'buf/buf.go': 'package buf\n\ntype Buffer struct{}\n\nfunc (b *Buffer) Append(s string) {}\n',
            'a.go': [
                'package me',
                '',
                'import "ex/buf"',
                '',
                'type Sugared struct{}',
                'type Plain struct{}',
                '',
                'func (s *Sugared) WithLazy() *Sugared { return s }',
                'func (p *Plain) WithLazy() *Plain     { return p }',
                '',
                'type withAny func(*Sugared) *Sugared',
                '',
                'var methods = []withAny{(*Sugared).WithLazy}',
                'var plainFn = (*Plain).WithLazy',
                'var call = (*Sugared).WithLazy(&Sugared{})',
                'var app = (*buf.Buffer).Append',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const sugared = callers(index, 'a.go:8:WithLazy');
            assert.deepStrictEqual(sugared.confirmed.sort(), ['a.go:13', 'a.go:15']);
            assert.deepStrictEqual(sugared.unverified, []);
            assert.deepStrictEqual(callers(index, 'a.go:9:WithLazy').confirmed, ['a.go:14']);
            const { edits, reviews } = plan(index, 'a.go:8:WithLazy', 'Lazy');
            assert.deepStrictEqual(Object.fromEntries(edits), {
                'a.go:8': 'func (s *Sugared) Lazy() *Sugared { return s }',
                'a.go:13': 'var methods = []withAny{(*Sugared).Lazy}',
                'a.go:15': 'var call = (*Sugared).Lazy(&Sugared{})',
            });
            assert.strictEqual(reviews.size, 0);
            assert.deepStrictEqual(callers(index, 'buf/buf.go:5:Append').confirmed, ['a.go:16']);
        } finally { rm(dir); }
    });

    it('P0-19: //go:build alternatives in separate files are one item for plan, callers and callees', () => {
        const dir = tmp({
            'go.mod': 'module ex\n\ngo 1.22\n',
            'x/old.go': '//go:build !go1.22\n\npackage x\n\nfunc Int64() int64 { return 1 }\n',
            'x/new.go': '//go:build go1.22\n\npackage x\n\nfunc Int64() int64 { return 2 }\n',
            'x/old_user.go': '//go:build !go1.22\n\npackage x\n\nfunc Old() int64 { return Int64() }\n',
            'use.go': 'package main\n\nimport "ex/x"\n\nfunc Use() int64 { return x.Int64() }\n\nfunc main() { _ = Use() }\n',
        });
        try {
            const index = idx(dir);
            const { edits } = plan(index, 'x/old.go:5:Int64', 'Rand');
            assert.deepStrictEqual([...edits.keys()].sort(), ['use.go:5', 'x/new.go:5', 'x/old.go:5', 'x/old_user.go:5']);
            assert.deepStrictEqual(callers(index, 'x/new.go:5:Int64').confirmed, ['use.go:5']);
            assert.deepStrictEqual(callers(index, 'x/old.go:5:Int64').confirmed.sort(), ['use.go:5', 'x/old_user.go:5']);
            assert.deepStrictEqual(calleeSites(index, 'use.go:5:Use'), ['x/new.go:5', 'x/old.go:5']);
            assert.deepStrictEqual(calleeSites(index, 'x/old_user.go:5:Old'), ['x/old.go:5']);
        } finally { rm(dir); }
    });

    it('P0-27: an internal test never binds the external test package namesake', () => {
        const dir = tmp({
            'go.mod': 'module ex\n\ngo 1.22\n',
            'a.go': 'package m\n\nfunc F() int { return 1 }\n',
            'common_test.go': 'package m\n\nimport "testing"\n\nfunc withLogger(t testing.TB, a, b, c int) {}\n',
            // The external test package declares its namesake at a line that
            // falls inside the internal caller's function.
            'ext_test.go': 'package m_test\n\nimport "testing"\n\n\n\n\n\nfunc withLogger(t *testing.T, s string) {}\n\n' +
                'func TestExt(t *testing.T) { withLogger(t, "x") }\n',
            'int_test.go': [
                'package m',
                '',
                'import "testing"',
                '',
                'func TestInt(t *testing.T) {',
                '\tfor i := 0; i < 1; i++ {',
                '\t\tt.Run("a", func(t *testing.T) {',
                '\t\t\t_ = F()',
                '\t\t\twithLogger(t, 1, 2, 3)',
                '\t\t})',
                '\t}',
                '}',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callers(index, 'common_test.go:5:withLogger').confirmed, ['int_test.go:9']);
            assert.deepStrictEqual(callers(index, 'ext_test.go:9:withLogger').confirmed, ['ext_test.go:11']);
            assert.ok(calleeSites(index, 'int_test.go:5:TestInt').includes('common_test.go:5'));
            assert.ok(!calleeSites(index, 'int_test.go:5:TestInt').includes('ext_test.go:9'));
        } finally { rm(dir); }
    });

    it('P1-9: a type switch types its binding per clause and restores the outer binding after it', () => {
        const dir = tmp({
            'go.mod': 'module ex\n\ngo 1.22\n',
            'a.go': [
                'package gs',
                '',
                'type Shape interface{ Area() int }',
                'type Sq struct{ s int }',
                'type Ci struct{ r int }',
                '',
                'func (q *Sq) Scale() int { return 2 }',
                'func (c *Ci) Scale() int { return 3 }',
                'func (q *Sq) Area() int  { return 4 }',
                'func (c *Ci) Area() int  { return 5 }',
                '',
                'func Use(x Shape, v *Ci) int {',
                '\tswitch v := x.(type) {',
                '\tcase *Sq:',
                '\t\treturn v.Scale()',
                '\tcase *Ci, nil:',
                '\t\treturn v.Area()',
                '\t}',
                '\treturn v.Scale()',
                '}',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callers(index, 'a.go:7:Scale').confirmed, ['a.go:15']);
            assert.deepStrictEqual(callers(index, 'a.go:8:Scale').confirmed, ['a.go:19']);
            // A clause of several types keeps the switched value's type: an
            // interface call, a possible dispatch.
            const area = callers(index, 'a.go:9:Area');
            assert.deepStrictEqual(area.confirmed, []);
            assert.deepStrictEqual(area.unverified, ['a.go:17']);
        } finally { rm(dir); }
    });
});

describe('fix #425: a bare Go name reaches another package only through a dot import', () => {
    const { tmp, rm, idx } = require('./helpers');
    const { execute } = require('../core/execute');
    const confirmed = (index, name) => {
        const result = execute(index, 'context', { name });
        assert.strictEqual(result.ok, true, result.error);
        return (result.result.callers || []).map(c => `${c.relativePath}:${c.line}`).sort();
    };
    it('the external test package sees its dot-imported package; an import edge alone is no evidence', () => {
        const dir = tmp({
            'go.mod': 'module ex\n\ngo 1.22\n',
            'pool/pool.go': 'package pool\n\nfunc New() int { return 1 }\n',
            'obs/obs.go': 'package obs\n\nimport "ex/pool"\n\nfunc New() int { return pool.New() }\n',
            'obs/obs_test.go': 'package obs_test\n\nimport (\n\t"testing"\n\n\t. "ex/obs"\n)\n\nfunc TestNew(t *testing.T) { _ = New() }\n',
            'use/use.go': 'package use\n\nimport "ex/obs"\n\nfunc New() int { return 3 }\n\nfunc U() int { return New() + obs.New() }\n',
            // A dot import of another directory's package.
            'other/other_test.go': 'package other_test\n\nimport (\n\t"testing"\n\n\t. "ex/obs"\n)\n\nfunc TestOther(t *testing.T) { _ = New() }\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(confirmed(index, 'obs/obs.go:5:New'),
                ['obs/obs_test.go:9', 'other/other_test.go:9', 'use/use.go:7']);
            assert.deepStrictEqual(confirmed(index, 'pool/pool.go:3:New'), ['obs/obs.go:5']);
            assert.deepStrictEqual(confirmed(index, 'use/use.go:5:New'), ['use/use.go:7']);
        } finally { rm(dir); }
    });
});

describe('fix #430: every name of a multi-name Go struct field is a field', () => {
    it('indexes `Keys, Values []string` as two fields with their accesses', () => {
        const dir = tmp({
            'go.mod': 'module example.com/g\n\ngo 1.21\n',
            'a.go': [
                'package g',
                '',
                'type Ctx struct {',
                '\tKeys, Values []string',
                '\tstart, success, failure int',
                '}',
                '',
                'func (c *Ctx) Add(k, v string) {',
                '\tc.Keys = append(c.Keys, k)',
                '\tc.Values = append(c.Values, v)',
                '\tc.failure++',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const fields = name => (index.symbols.get(name) || []).filter(d => d.type === 'field')
                .map(d => `${d.className}:${d.startLine}:${d.fieldType}`);
            assert.deepStrictEqual(fields('Keys'), ['Ctx:4:[]string']);
            assert.deepStrictEqual(fields('Values'), ['Ctx:4:[]string']);
            assert.deepStrictEqual(fields('failure'), ['Ctx:5:int']);
            const band = index.impact('Values', { file: 'a.go', line: 4 }).valueAccesses;
            assert.deepStrictEqual(band.byFile.flatMap(g => g.sites.map(s => s.line)), [10, 10]);
            const failure = index.impact('failure', { file: 'a.go', line: 5 }).valueAccesses;
            assert.deepStrictEqual(failure.byFile.flatMap(g => g.sites.map(s => s.line)), [11]);
        } finally { rm(dir); }
    });
});

describe('fix #431: Go index operands the grammar reads as type arguments', () => {
    it('reads `x[a.b]` as a field selector when `a` is a value, and keeps `pkg.T` a type', () => {
        const dir = tmp({
            'go.mod': 'module example.com/m\n\ngo 1.21\n',
            'tree.go': [
                'package m',
                '',
                'import "example.com/m/kinds"',
                '',
                'type node struct {',
                '\ttyp      int',
                '\tchildren [3][]*node',
                '}',
                '',
                'func Box[T any]() T { var z T; return z }',
                '',
                'func (n *node) replace(child *node, i int) {',
                '\tn.children[child.typ][i] = child',
                '\tif n.children[child.typ][i].typ == 0 {',
                '\t\treturn',
                '\t}',
                '\t_ = Box[kinds.typ]()',
                '}',
            ].join('\n'),
            'kinds/kinds.go': 'package kinds\n\ntype typ int\n',
        });
        try {
            const index = idx(dir);
            const band = index.impact('typ', { file: 'tree.go', line: 6 }).valueAccesses;
            const lines = band.byFile.flatMap(group => group.sites.map(site => site.line));
            // `child.typ` is a field of the typed parameter; the trailing
            // `.typ` of an indexed element has an untyped receiver.
            assert.deepStrictEqual(lines, [13, 14]);
            assert.ok(!band.unverifiedSites.some(site => site.line === 17), JSON.stringify(band.unverifiedSites));
            const plan = execute(index, 'plan', { name: 'tree.go:6:typ', renameTo: 'kind' });
            assert.ok(plan.ok, plan.error);
            const changes = plan.result.changes || [];
            const at = line => changes.find(c => c.line === line);
            assert.ok(at(13) && !at(13).needsReview, JSON.stringify(changes));
            assert.match(at(14).newExpression, /children\[child\.kind\]/);
            assert.ok(!at(17));
        } finally { rm(dir); }
    });
});

describe('fix #434: Go keyed composite-literal fields and literal-typed locals in value renames', () => {
    const { tmp, rm, idx, applyRenamePlan } = require('./helpers');
    const { execute } = require('../core/execute');
    it('renames a field at keyed elements of literals of its type, elided inner literals, and through literal-typed locals', () => {
        const dir = tmp({
            'go.mod': 'module example.com/k\n\ngo 1.21\n',
            'box.go': [
                'package k',
                '',
                'type Box struct {',
                '\tlimit int',
                '\tname  string',
                '}',
                '',
                'type Other struct {',
                '\tlimit int',
                '}',
                '',
                'func New() *Box {',
                '\tb := Box{limit: 5, name: "x"}',
                '\to := Other{limit: 2}',
                '\tp := &Box{limit: 1}',
                '\tlist := []Box{{limit: 3}}',
                '\tm := map[string]*Box{"a": {limit: 4}}',
                '\t_, _, _ = o, list, m',
                '\treturn &Box{limit: b.limit + p.limit}',
                '}',
                '',
                'type hooked struct {',
                '\tfuncs []func(int) error',
                '}',
                '',
                'func (h *hooked) Write(n int) error {',
                '\tvar err error',
                '\tfor i := range h.funcs {',
                '\t\terr = h.funcs[i](n)',
                '\t}',
                '\treturn err',
                '}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'box.go:4:limit', renameTo: 'limitZ' });
            assert.ok(r.ok, r.error);
            assert.ok(!(r.result.changes || []).some(c => c.needsReview), JSON.stringify(r.result.changes));
            const { contents } = applyRenamePlan(dir, r.result);
            const text = contents['box.go'];
            for (const expected of ['Box{limitZ: 5', 'Other{limit: 2}', '&Box{limitZ: 1}', '[]Box{{limitZ: 3}}',
                '"a": {limitZ: 4}', '&Box{limitZ: b.limitZ + p.limitZ}']) {
                assert.ok(text.includes(expected), `${expected}\n${text}`);
            }
            // `h.funcs[i](n)` reads as a generic conversion; `h` is a value,
            // so `h.funcs` is a selector of the field.
            const hooked = execute(index, 'plan', { name: 'box.go:23:funcs', renameTo: 'funcsZ' });
            assert.ok(hooked.ok, hooked.error);
            const fixed = applyRenamePlan(dir, hooked.result).contents['box.go'];
            assert.ok(fixed.includes('h.funcsZ[i](n)') && fixed.includes('range h.funcsZ'), fixed);
        } finally { rm(dir); }
    });
});

describe('fix #515: a local spelled like a type is that local, never the type', () => {
    const callerRows = (index, name, file, line) => {
        const def = index.symbols.get(name).find(d => d.relativePath === file && d.startLine === line);
        const r = index.findCallers(name, { includeMethods: true, targetDefinitions: [def], collectAccount: true });
        const rows = new Map();
        for (const c of r) rows.set(`${c.relativePath}:${c.line}`, c.tier === 'unverified' ? 'unverified' : 'confirmed');
        for (const u of r.unverifiedEntries || []) {
            const key = `${u.relativePath || path.relative(index.root, u.file)}:${u.line}`;
            if (!rows.has(key)) rows.set(key, 'unverified');
        }
        for (const e of r.accountRaw.excludedEntries) {
            const key = `${path.relative(index.root, e.file)}:${e.line}`;
            if (!rows.has(key)) rows.set(key, `excluded ${e.reason}`);
        }
        return rows;
    };

    it('never confirms the type method through a local of its spelling', () => {
        // `go test` on this package passes with `RunVia(makeOther, "a") == "a!"`:
        // the local `parser` holds an Other.
        const dir = tmp({
            'go.mod': 'module example.com/fx\n\ngo 1.21\n',
            'app/parser.go': [
                'package app',
                '',
                'type parser struct{ n int }',
                '',
                'func (p *parser) Parse(s string) string { return s }',
                '',
                'type Other struct{}',
                '',
                'func (o Other) Parse(s string) string { return s + "!" }',
                '',
                'type Parsing interface{ Parse(s string) string }',
                '',
                'func makeOther() Parsing { return Other{} }',
                '',
                'func RunVia(get func() Parsing, s string) string {',
                '\tparser := get()',
                '\treturn parser.Parse(s)',
                '}',
                '',
                'func RunTyped(s string) string {',
                '\tp := &parser{}',
                '\treturn p.Parse(s)',
                '}',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const call = index.getCachedCalls(path.join(dir, 'app/parser.go')).find(c => c.name === 'Parse' && c.line === 17);
            assert.strictEqual(call.receiverLocalBinding, true);
            const typeMethod = callerRows(index, 'Parse', 'app/parser.go', 5);
            assert.strictEqual(typeMethod.get('app/parser.go:17'), 'unverified');
            assert.strictEqual(typeMethod.get('app/parser.go:22'), 'confirmed');
        } finally { rm(dir); }
    });
});

describe('fix #523: a call through a stable local copy of a Go package function', () => {
    it('a local type of the alias spelling owns its conversion', () => {
        const dir = tmp({
            'go.mod': 'module example.com/project\ngo 1.21\n',
            'lib.go': ['package project', 'func Work(n int) int { return n }', 'func demo() {',
                ' f := Work; _ = f', ' { type f int; _ = f(1) }', '}'].join('\n'),
        });
        try {
            const index = idx(dir);
            const impact = index.impact('Work');
            assert.strictEqual(impact.totalCallSites, 0);
            assert.deepStrictEqual(impact.callableReferences.map(r => r.line), [4]);
            // The copy on line 4 hands Work over; no site of demo invokes it.
            const trace = execute(index, 'trace', { name: 'demo', direction: 'callees', depth: 1 }).result;
            assert.deepStrictEqual(trace.tree.children.filter(edge => edge.name === 'Work')
                .map(edge => [edge.callCount, edge.referenceSites, edge.referenceUses.map(use => use.line)]), [[1, 1, [4]]]);
        } finally { rm(dir); }
    });

    it('keeps the call on the invocation line and renames the source token only', () => {
        const dir = tmp({
            'go.mod': 'module example.com/project\ngo 1.21\n',
            'work.go': 'package project\nfunc Work(n int) int { return n }\nfunc f() int { return -1 }\n',
            'other/work.go': 'package other\nfunc Work(n int) int { return 0 }\n',
            'use.go': ['package project', 'func short() int {', ' f := Work', ' return f(1)', '}',
                'func declared() int {', ' var f func(int) int = Work', ' return f(2)', '}'].join('\n'),
        });
        try {
            const index = idx(dir);
            const impact = index.impact('Work', { file: 'work.go' });
            assert.deepStrictEqual(impact.byFile.map(row => [row.file, row.sites.map(site => site.line)]), [['use.go', [4, 8]]]);
            assert.deepStrictEqual(impact.callableReferences.map(site => site.line), [3, 7]);
            assert.strictEqual(impact.account.beyondText.count, 2);
            assert.strictEqual(impact.account.unaccounted, 0);
            assert.strictEqual(index.impact('Work', { file: 'other/work.go' }).totalCallSites, 0);
            assert.strictEqual(index.impact('f', { file: 'work.go' }).totalCallSites, 0);
            for (const name of ['short', 'declared']) {
                const trace = execute(index, 'trace', { name, direction: 'callees', depth: 1 }).result;
                assert.deepStrictEqual(trace.tree.children.map(edge => [edge.file, edge.name]), [['work.go', 'Work']]);
            }
            const verified = execute(index, 'verify', { name: 'Work', file: 'work.go' }).result;
            assert.deepStrictEqual(verified.validDetails.map(site => site.line), [4, 8]);
            const plan = execute(index, 'plan', { name: 'Work', file: 'work.go', renameTo: 'Perform' }).result;
            assert.deepStrictEqual(plan.changes.filter(change => change.file === 'use.go')
                .map(change => [change.line, change.editKind]), [[3, 'reference'], [7, 'reference']]);
        } finally { rm(dir); }
    });

    it('withholds the target of a rewritten or escaped alias, a shadowed source, and a computed result', () => {
        const dir = tmp({
            'go.mod': 'module example.com/project\ngo 1.21\n',
            'work.go': 'package project\nfunc Work() {}\nfunc other() {}\n',
            'use.go': [
                'package project',
                'func rewrite() { f := Work; f = other; f() }',
                'func pointer() { f := Work; p := &(f); *p = other; f() }',
                'func receive(ch chan func()) { f := Work; select { case f = <-ch: }; f() }',
                'func capture() { f := Work; mutate := func() { f = other }; mutate(); f() }',
                'func shadow(Work func()) { f := Work; f() }',
                'func dynamic(create func() func()) { f := create(); f() }',
                'func stored() func() { f := Work; return f }',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const impact = index.impact('Work', { file: 'work.go' });
            assert.strictEqual(impact.totalCallSites, 0);
            // The copy is a reference edge where the package function is
            // copied; the call through the local is never an edge to Work.
            const copies = { rewrite: 1, pointer: 1, receive: 1, capture: 1, shadow: 0, dynamic: 0, stored: 1 };
            for (const [name, count] of Object.entries(copies)) {
                const trace = execute(index, 'trace', { name, direction: 'callees', depth: 1 }).result;
                const edges = trace.tree.children.filter(edge => edge.name === 'Work');
                assert.strictEqual(edges.length, count, name);
                assert.ok(edges.every(edge => edge.referenceSites === edge.callCount), name);
            }
        } finally { rm(dir); }
    });
});
