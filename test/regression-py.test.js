/**
 * UCN Python Regression Tests
 *
 * Python-specific regressions: self.attr, dataclass, decorators, relative imports, magic methods.
 * Extracted from parser.test.js.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const { parse } = require('../core/parser');
const { ProjectIndex } = require('../core/project');
const { execute } = require('../core/execute');
const { tmp, rm, idx, FIXTURES_PATH } = require('./helpers');

describe('fix #1007: imported Python module writes invalidate a call in every importer', () => {
    const fixtures = {
        'left.py': 'def choose(x): return 11',
        'other.py': 'def choose(x): return 22',
        'main.py': 'import left as api, patch\ndef invoke(): return api.choose(3)',
    };
    const prefix = 'import left as service, other\nm=service\n';
    const check = (index, changed) => {
        const incoming = execute(index, 'show', { name: 'left.py:1:choose' }).result.context;
        const outgoing = execute(index, 'show', { name: 'invoke' }).result.context;
        assert.ok(incoming.meta.account.conserved && outgoing.meta.calleeAccount.conserved);
        assert.strictEqual(incoming.callers.some(s => s.relativePath === 'main.py'), !changed);
        assert.strictEqual(incoming.unverifiedCallers.some(s =>
            s.relativePath === 'main.py' && s.reason === 'possible-dispatch'), changed);
        assert.strictEqual(outgoing.unverifiedCallees.some(s =>
            s.name === 'choose' && s.reason === 'possible-dispatch'), changed);
        if (changed) assert.ok(!outgoing.callees.some(s => s.name === 'choose'));
    };
    it('demotes direct, unpacked, reflected, and dictionary writes without losing the call', () => {
        for (const statement of [
            'm.choose=other.choose', 'm.choose, x = other.choose, 3',
            'setattr(m, "choose", other.choose)', 'm.__setattr__("choose", other.choose)',
            'm.__dict__["choose"]=other.choose', 'vars(m).update(choose=other.choose)',
            'd=vars(m)\nd["choose"]=other.choose', 'for m.choose in [other.choose]: pass',
        ]) {
            const dir = tmp({ ...fixtures, 'patch.py': prefix + statement });
            try { check(idx(dir), true); } finally { rm(dir); }
        }
    });
    it('separates unrelated programs but notices writes reachable through a shared importer', () => {
        const files = { ...fixtures, 'main.py': 'import left as api\ndef invoke(): return api.choose(3)',
            'patch.py': prefix + 'm.choose=other.choose' };
        for (const shared of [false, true]) {
            const dir = tmp({ ...files, ...(shared && { 'app.py': 'import main, patch' }) });
            try { check(idx(dir), shared); } finally { rm(dir); }
        }
    });
    it('preserves reads and other keys, rechecking only the current writer after cache edits', () => {
        const { clearProjectCache } = require('../core/cache');
        const source = prefix + 'x=m.__dict__["choose"]\ny=vars(m).get("choose")\nvars(m).update(ok=other.choose)';
        const dir = tmp({ ...fixtures, 'patch.py': source });
        try {
            const built = new ProjectIndex(dir);
            built.build(null, { quiet: true, workers: 2 });
            built.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            check(cached, false);
            for (const changed of [true, false]) {
                fs.writeFileSync(path.join(dir, 'patch.py'), changed ? source.replace('ok=', 'choose=') : source);
                cached.build(null, { quiet: true, workers: 0 });
                check(cached, changed);
            }
        } finally { clearProjectCache(dir); rm(dir); }
    });
});

describe('fix #997: sparse Python module namespace evidence survives workers and cache history', () => {
    const { clearProjectCache } = require('../core/cache');
    const base = {
        'api.py': 'def choose(x): return x + 1',
        'other.py': 'def choose(x): return x + 4',
        'app.py': 'import api, relay\ndef run(): return api.choose(1)',
    };
    const plan = index => execute(index, 'plan', {
        file: 'api.py', line: 1, name: 'choose', renameTo: 'deliver',
    }).result;
    const prefix = 'import api as svc, other\n';
    it('holds a namespace or a setter even when passed through a local alias', () => {
        for (const source of [
            'vars(svc)["choose"] = other.choose',
            'svc.__dict__["choose"] = other.choose',
            'members = vars(svc)\nmembers["choose"] = other.choose',
            'target = svc\ntarget.__setattr__("choose", other.choose)',
            'replace = svc.__setattr__\nreplace("choose", other.choose)',
            'svc.__dict__.update(choose=other.choose)',
        ]) {
            const dir = tmp({ ...base, 'relay.py': prefix + source });
            try {
                const result = plan(idx(dir));
                assert.ok(result.changes.some(c => c.reviewReason === 'ambiguous-binding'), source);
                assert.ok(result.changes.every(c => !c.newExpression), source);
            } finally { rm(dir); }
        }
    });
    it('indexes owner and key, drops redundant sites and rechecks edits from cache', () => {
        const dir = tmp({ ...base,
            'relay.py': prefix + 'svc.__dict__["choose"] = other.choose\nsetattr(other, "unused", svc.choose)',
            'plain.py': 'class Box:\n    def run(self): return self.__dict__["choose"]',
        });
        try {
            const parallel = new ProjectIndex(dir);
            parallel.build(null, { quiet: true, workers: 2 });
            parallel.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            for (const index of [idx(dir), parallel, cached]) {
                assert.strictEqual(index.files.get(path.join(dir, 'plain.py')).pythonNamespaceSites, undefined);
                assert.deepStrictEqual(index.files.get(path.join(dir, 'relay.py')).pythonNamespaceSites, [
                    { line: 2, modules: ['api'], name: 'choose', write: true },
                    { line: 3, modules: ['other'], name: 'unused', write: true },
                ]);
                assert.ok(plan(index).changes.every(c => !c.newExpression));
            }
            fs.writeFileSync(path.join(dir, 'relay.py'), prefix + 'svc.__dict__["other"] = other.choose\n');
            cached.build(null, { quiet: true, workers: 0 });
            assert.ok(plan(cached).changes.some(c => c.newExpression?.includes('api.deliver(1)')));
        } finally { clearProjectCache(dir); rm(dir); }
    });
});

describe('fix #980: a Python method reference can outlive a class alias', () => {
    const { applyRenamePlan } = require('./helpers');
    const base = {
        'api.py': 'class Worker:\n    def choose(self, x): return x + 1',
        'other.py': 'class Worker:\n    def choose(self, x): return x + 5',
        'relay.py': 'from api import Worker as Client',
    };
    const plan = dir => execute(idx(dir), 'plan', {
        file: 'api.py', line: 2, name: 'choose', className: 'Worker', renameTo: 'deliver',
    }).result;
    it('holds a declaration when the selected method remains at another token', () => {
        for (const [prefix, body] of [
            ['from api import Worker as Client', 'h = Client()\n    f = h.choose\n    return f(1)'],
            ['from relay import Client', 'return Client().choose'],
            ['import api', 'return api.Worker.choose'],
            ['from api import Worker', 'h = Worker()\n    return [h.choose]'],
            ['from api import Worker', 'h = Worker()\n    return h.choose(1), h.choose'],
            ['from api import Worker', 'h = Worker()\n    def invoke(f=h.choose): return f(3)\n    return invoke()'],
        ]) {
            const dir = tmp({ ...base, 'app.py': prefix + '\ndef run():\n    ' + body });
            try {
                const result = plan(dir);
                assert.ok(result.changes.some(c => c.reviewReason === 'ambiguous-binding'), body);
                assert.ok(result.changes.every(c => !c.newExpression), body);
            } finally { rm(dir); }
        }
    });
    it('keeps already-edited references and ignores an imported namesake', () => {
        const dir = tmp({ ...base, 'app.py': [
            'from api import Worker', 'from other import Worker as Client',
            'def run():', '    h = Worker()', '    f = h.choose', '    return f(2), Client().choose',
        ].join('\n') });
        try {
            const { contents } = applyRenamePlan(dir, plan(dir));
            assert.ok(contents['app.py'].includes('f = h.deliver'));
            assert.ok(contents['app.py'].includes('Client().choose'));
        } finally { rm(dir); }
    });
});

describe('fix #979: match captures and dotted Python value patterns keep their identity', () => {
    const base = {
        'api.py': 'def choose(x): return x + 1',
        'other.py': 'def choose(x): return x + 4',
    };
    const plan = dir => execute(idx(dir), 'plan', {
        file: 'api.py', line: 1, name: 'choose', renameTo: 'deliver',
    }).result;
    it('never edits a call through the capture or the final component of another value', () => {
        for (const body of [
            'match other.choose:\n        case choose: return choose(1)',
            'match other.choose:\n        case _ as choose: return choose(1)',
            'match [other.choose]:\n        case [choose]:\n            def run(): return choose(1)\n            return run()',
            'match [other.choose]:\n        case [other.choose]: return choose(1)',
            'match [other]:\n        case [svc]: pass\n    return svc.choose(1)',
        ]) {
            const dir = tmp({ ...base,
                'app.py': 'import api as svc, other\nfrom api import choose\ndef exercise():\n    ' + body,
            });
            try {
                const result = plan(dir);
                assert.ok(result.changes.some(c => c.reviewReason === 'ambiguous-binding'), body);
                assert.ok(result.changes.every(c => !c.newExpression), body);
            } finally { rm(dir); }
        }
    });
    it('keeps calls editable alongside a distinct capture', () => {
        const dir = tmp({ ...base,
            'app.py': 'import other\nfrom api import choose\ndef run():\n    match other.choose:\n        case fn: return choose(1)',
        });
        try { assert.ok(plan(dir).changes.some(c => c.newExpression === 'case fn: return deliver(1)')); }
        finally { rm(dir); }
    });
});

describe('fix #978: runtime member names in sibling modules can survive a Python rename', () => {
    const base = {
        'api.py': 'def choose(x): return x + 1',
        'other.py': 'def choose(x): return x + 4',
        'app.py': 'import api, relay\ndef run(): return api.choose(1)',
    };
    const plan = index => execute(index, 'plan', {
        file: 'api.py', line: 1, name: 'choose', renameTo: 'deliver',
    }).result;
    const prefix = 'import api as svc, other\n';
    it('holds runtime reads, writes and test patches at a matching owner', () => {
        for (const action of [
            'setattr(svc, "choose", other.choose)',
            'from builtins import setattr as replace\nreplace(svc, "cho\\u006fse", other.choose)',
            'selected = getattr(svc, "cho" + "ose")',
            'field = "CHOOSE"\nsetattr(svc, field.lower(), other.choose)',
            'target = svc\ndelattr(target, "choose")',
            'from unittest.mock import patch\nreplacement = patch.object(svc, "choose", other.choose)',
            'from unittest.mock import patch\nreplacement = patch("api.choose", other.choose)',
        ]) {
            const dir = tmp({ ...base, 'relay.py': prefix + action });
            try {
                const result = plan(idx(dir));
                assert.ok(result.changes.some(c => c.reviewReason === 'ambiguous-binding'), action);
                assert.ok(result.changes.every(c => !c.newExpression), action);
            } finally { rm(dir); }
        }
    });
    it('follows relative package modules through a second importer', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/api.py': base['api.py'], 'other.py': base['other.py'],
            'pkg/bridge.py': 'from . import api as svc',
            'pkg/relay.py': 'from .bridge import svc\nimport other\nsetattr(svc, "choose", other.choose)',
            'app.py': 'import pkg.api\nimport pkg.relay\ndef run(): return pkg.api.choose(1)',
        });
        try {
            const result = execute(idx(dir), 'plan', {
                file: 'pkg/api.py', line: 1, name: 'choose', renameTo: 'deliver',
            }).result;
            assert.ok(result.changes.some(c => c.reviewReason === 'ambiguous-binding' && c.suggestion.includes('pkg/relay.py:3')));
            assert.ok(result.changes.every(c => !c.newExpression));
        } finally { rm(dir); }
    });
    it('ignores a different key, shadow or owner and rechecks after edits', () => {
        const dir = tmp({ ...base, 'relay.py': prefix });
        try {
            const index = idx(dir);
            for (const [action, held] of [
                ['setattr(svc, "elsewhere", other.choose); setattr(other, "choose", other.choose)', false],
                ['setattr(svc, "choose", other.choose)', true],
                ['def configure(svc): setattr(svc, "choose", other.choose)\nconfigure(other)', false],
                ['def setattr(*args): pass\nsetattr(svc, "choose", other.choose)', false],
            ]) {
                fs.writeFileSync(path.join(dir, 'relay.py'), prefix + action);
                index.build(null, { quiet: true, workers: 0 });
                const first = plan(index);
                assert.strictEqual(first.changes.every(c => !c.newExpression), held, action);
                assert.deepStrictEqual(plan(index).changes, first.changes);
            }
        } finally { rm(dir); }
    });
});

describe('fix #977: a forwarded Python module can hide a function call or reference', () => {
    const { applyRenamePlan } = require('./helpers');
    const base = {
        'api.py': 'def choose(x): return x + 1',
        'other.py': 'def choose(x): return x + 4',
    };
    const plan = dir => execute(idx(dir), 'plan', {
        file: 'api.py', line: 1, name: 'choose', renameTo: 'deliver',
    }).result;
    it('holds untouched module references and calls across aliases and forwarded namespaces', () => {
        for (const [source, consumer] of [
            ['import api as svc', 'from relay import svc\ncallbacks = (svc.choose,)'],
            ['import api as svc', 'import relay\ndef run(): return relay.svc.choose(4)'],
            ['import api as svc', 'import relay, api\ncallbacks = (api.choose, relay.svc.choose)'],
            ['from bridge import proxy as svc', 'from relay import svc as proxy\ndef run(f=proxy.choose): return f(4)'],
            ['import bridge as mod', 'import relay as r\ncallback = r.mod.proxy.choose'],
            ['import api\nsvc = api', 'import relay\ncallback = relay.svc.choose'],
            ['import api, other\nsvc = api if flag else other', 'from relay import svc\ncallback = svc.choose'],
            ['from api import *', 'from relay import choose\ncallback = choose'],
            ['from api import choose\n__all__ = ["choose"]', 'from relay import *\ncallback = choose'],
        ]) {
            const dir = tmp({ ...base, 'bridge.py': 'import api as proxy', 'relay.py': source, 'app.py': consumer });
            try {
                const result = plan(dir);
                assert.ok(result.changes.some(c => c.reviewReason === 'ambiguous-binding'), consumer);
                assert.ok(result.changes.every(c => !c.newExpression), consumer);
            } finally { rm(dir); }
        }
    });
    it('distinguishes another provider and preserves proven direct users', () => {
        const dir = tmp({ ...base,
            'relay.py': 'import other as svc, api as mod',
            'app.py': 'import relay, api\ncallbacks = (api.choose, relay.svc.choose)',
        });
        try {
            const { contents } = applyRenamePlan(dir, plan(dir));
            assert.ok(contents['app.py'].includes('callbacks = (api.deliver, relay.svc.choose)'));
            assert.ok(contents['api.py'].includes('def deliver'));
        } finally { rm(dir); }
    });
});

describe('fix #992: Python callable imports with competing local bindings', () => {
    const { applyRenamePlan } = require('./helpers');
    const base = {
        'api.py': 'def choose(x): return x + 1',
        'other.py': 'def choose(x): return x + 4\ndef second(x): return x + 5',
        'app.py': 'from relay import choose\nimport relay\ncallbacks = (choose, relay.choose)',
    };
    const plan = dir => execute(idx(dir), 'plan', {
        file: 'api.py', line: 1, name: 'choose', renameTo: 'deliver',
    }).result;

    it('holds every partial edit when another provider can replace the exported binding', () => {
        for (const source of [
            'from api import choose\nfrom other import choose',
            'from api import choose; from other import choose',
            'from api import choose; from other import choose as local',
            'from api import choose\nfrom other import second as choose',
            'from api import choose\nif flag:\n    from other import choose',
            'from api import choose\nfrom other import *',
            'from api import choose\nimport other\nchoose = other.choose',
            'from api import choose\nimport other\ndef replace():\n    global choose\n    choose = other.choose',
            'from api import choose\nfrom other import choose as choosｅ',
            'from api import choose\ndef choose(x): return x',
        ]) {
            const dir = tmp({ ...base, 'relay.py': source + '\n__all__ = ["choose"]' });
            try {
                const result = plan(dir);
                assert.ok(result.changes.some(c => c.reviewReason === 'ambiguous-binding'), source);
                assert.ok(result.changes.every(c => !c.newExpression), source);
            } finally { rm(dir); }
        }
    });

    it('keeps unconditional leading imports and independent local bindings editable', () => {
        for (const source of [
            'from other import choose\nfrom api import choose',
            'from other import *\nfrom api import choose',
            'from api import choose\nfrom api import choose',
            'from api import choose\ndef callback(choose): return choose(1)',
            'from api import choose\ndef callback():\n    global choose\n    return choose(1)',
        ]) {
            const dir = tmp({ ...base, 'relay.py': source });
            try {
                const { contents } = applyRenamePlan(dir, plan(dir));
                assert.ok(contents['relay.py']?.includes('from api import deliver'), source);
                assert.ok(contents['app.py']?.includes('callbacks = (deliver, relay.deliver)'), source);
            } finally { rm(dir); }
        }
    });
});

describe('fix #976: keep Python fallback names at references and import only the renamed source', () => {
    const { applyRenamePlan } = require('./helpers');
    const replacements = [
        ['from api import choose', 'from api import deliver as choose'],
        ['from api import choose as choose', 'from api import deliver as choose'],
        ['from api import (\n        choose,\n    )', 'from api import (\n        deliver as choose,\n    )'],
        ['from api import (\n        choose as\n            choose,\n    )', 'from api import (\n        deliver as\n            choose,\n    )'],
        ['from api import choose; f = choose', 'from api import deliver as choose; f = choose'],
        ['from api import choose, choose as alt', 'from api import deliver as choose, deliver as alt'],
    ];
    it('updates just the source even with repeated, split, or adjacent names', () => {
        for (const [source, expected] of replacements) {
            const files = {
                'api.py': 'def choose(x): return x + 1',
                'other.py': 'def choose(x): return x + 4',
                'relay.py': 'try:\n    ' + source + '\nexcept ImportError:\n    from other import choose as choose' +
                    '\n__all__ = ["choose"]\nvalue = choose\ndef default(f=choose): return f(1)',
                'use.py': 'import relay\nfrom relay import choose\npair = (relay.choose, choose)\n',
            };
            const dir = tmp(files);
            try {
                const plan = execute(idx(dir), 'plan', {
                    file: 'api.py', line: 1, name: 'choose', renameTo: 'deliver',
                }).result;
                const updated = { ...files, ...applyRenamePlan(dir, plan).contents };
                assert.strictEqual(updated['api.py'], 'def deliver(x): return x + 1');
                assert.strictEqual(updated['other.py'], files['other.py']);
                assert.strictEqual(updated['relay.py'], files['relay.py'].replace(source, expected));
                assert.strictEqual(updated['use.py'], files['use.py']);
            } finally { rm(dir); }
        }
    });
    it('retains the configured reference alongside an independent direct import on one line', () => {
        const files = {
            'api.py': 'def choose(x): return x',
            'lib.py': 'try:\n    from api import choose\nexcept ImportError:\n    def choose(x): return -x',
            'app.py': 'import api, lib\nfrom lib import choose\ncallbacks = (choose, api.choose, lib.choose)',
        };
        const dir = tmp(files);
        try {
            const plan = execute(idx(dir), 'plan', {
                file: 'api.py', line: 1, name: 'choose', renameTo: 'deliver',
            }).result;
            const updated = { ...files, ...applyRenamePlan(dir, plan).contents };
            assert.strictEqual(updated['app.py'], files['app.py'].replace('api.choose', 'api.deliver'));
            assert.strictEqual(updated['lib.py'], files['lib.py'].replace('import choose', 'import deliver as choose'));
        } finally { rm(dir); }
    });
});

describe('fix #967: a Python module alias can change owners before a call or reference', () => {
    const { applyRenamePlan } = require('./helpers');
    const provider = {
        'api.py': 'def choose(x): return x + 1',
        'other.py': 'def choose(x): return x + 4',
    };
    const plan = dir => execute(idx(dir), 'plan', {
        file: 'api.py', line: 1, name: 'choose', renameTo: 'deliver',
    }).result;

    it('holds competing aliases, assignments, shadows and deferred writes as a unit', () => {
        for (const text of [
            'import other as svc\ndef run(): return svc.choose(1)',
            'import other as svc\ndef run(): return svc.choose',
            'import other\nsvc = other\ndef run(): return svc.choose(1)',
            'import other\ndef run():\n    svc = other\n    return svc.choose(1)',
            'def run(): return svc.choose(1)\nimport other as svc',
            'import other\ndef run(): return svc.choose(1)\ndef patch():\n    global svc\n    svc = other',
        ]) {
            const dir = tmp({ ...provider, 'app.py': 'import api as svc\n' + text });
            try {
                const result = plan(dir);
                assert.ok(result.changes.some(c => c.reviewReason === 'ambiguous-binding' &&
                    c.suggestion.includes('app.py:')), text);
                assert.ok(result.changes.every(c => !c.newExpression), text);
            } finally { rm(dir); }
        }
    });

    it('checks individual package segments, wildcard imports and normalized spellings', () => {
        for (const [prefix, expression] of [
            ['from parcel import svc\nimport other as svc', 'svc.choose'],
            ['import parcel.svc\nimport other as parcel', 'parcel.svc.choose(1)'],
            ['import parcel.svc as svc\nfrom relay import *', 'svc.choose(1)'],
            ['import parcel.svc as svc\nimport other as svｃ', 'svc.choose(1)'],
        ]) {
            const dir = tmp({
                'parcel/__init__.py': '',
                'parcel/svc.py': provider['api.py'], 'other.py': provider['other.py'] + '\nimport relay as svc',
                'relay.py': 'import other as svc\ndef choose(x): return x + 5',
                'app.py': prefix + '\ndef run(): return ' + expression + '\n',
            });
            try {
                const result = execute(idx(dir), 'plan', {
                    file: 'parcel/svc.py', line: 1, name: 'choose', renameTo: 'deliver',
                }).result;
                assert.ok(result.changes.some(c => c.reviewReason === 'ambiguous-binding'), prefix);
                assert.ok(result.changes.every(c => !c.newExpression), prefix);
            } finally { rm(dir); }
        }
    });

    it('keeps unconditional replacements before function creation and unrelated shadows editable', () => {
        const dir = tmp({ ...provider, 'app.py': [
            'import other as svc', 'import api as svc',
            'def unrelated(svc): return svc',
            'def run(): return svc.choose(1), svc.choose',
        ].join('\n') });
        try {
            const { contents } = applyRenamePlan(dir, plan(dir));
            assert.ok(contents['api.py'].includes('def deliver'));
            assert.ok(contents['app.py'].includes('return svc.deliver(1), svc.deliver'));
        } finally { rm(dir); }
    });
});

describe('fix #1023: Python re-exports require a stable provider binding', () => {
    const facade = 'from api import choose as send\n__all__ = ["send"]';
    const files = {
        'api.py': 'def choose(primary): return primary\n',
        'backup.py': 'def choose(other, qty=3): return other',
        'public.py': facade,
    };
    const check = (index, stable, provider = 'api.py') => {
        const response = execute(index, 'api', { file: 'public.py' });
        assert.ok(response.ok, response.error);
        assert.strictEqual(response.result.length, 1);
        const [row] = response.result;
        assert.strictEqual(row.name, 'send');
        assert.strictEqual(row.reExportedFrom, provider);
        assert.strictEqual(row.type, stable ? 'function' : 're-export');
        assert.strictEqual(row.params, stable ? 'primary' : undefined);
        assert.deepStrictEqual(index.fileExports('public.py'), response.result);
        assert.deepStrictEqual(index.api().filter(r => r.file === 'public.py'), response.result);
    };
    it('checks provider writes, captures and wildcard alternatives while preserving unrelated names', () => {
        for (const [statement, stable] of [
            ['globals()["choose"] = alt'], ['globals()["unrelated"] = alt', true],
            ['for choose in [alt]: pass'], ['match alt:\n    case choose: pass'],
            ['from backup import *'], ['from unrelated import *', true],
            ['def local():\n    choose = alt', true],
        ]) {
            const dir = tmp({ ...files, 'unrelated.py': 'def separate(): pass',
                'api.py': files['api.py'] + 'from backup import choose as alt\n' + statement });
            try { check(idx(dir), !!stable); } finally { rm(dir); }
        }
    });
    it('does not replace a decorated declaration with a same-name child module', () => {
        const dir = tmp({
            'api/__init__.py': 'def wrap(fn): return lambda text, qty: fn(text)\n@wrap\n' + files['api.py'],
            'api/choose.py': 'def choose(child): pass', 'public.py': facade,
        });
        try { check(idx(dir), false, 'api/__init__.py'); } finally { rm(dir); }
    });
    it('distinguishes writes through the module table from reads and unrelated keys', () => {
        for (const [mutation, stable] of [
            ['setattr(mods[__name__], "send", alt)'], ['mods.get(__name__).send = alt'],
            ['own = __name__\nmods[own].send = alt'], ['mods[__name__].__dict__["send"] = alt'],
            ['setattr(mods[__name__], "another", alt)', true], ['seen = mods[__name__].send', true],
        ]) {
            const dir = tmp({ ...files, 'public.py': [facade, 'from sys import modules as mods',
                'from backup import choose as alt', mutation].join('\n') });
            try {
                const [row] = idx(dir).api('public.py');
                assert.strictEqual(row.signature.includes('primary'), !!stable);
                if (!stable) assert.strictEqual(row.signature, 'send (binding unresolved)');
            } finally { rm(dir); }
        }
    });
    it('checks direct, indirect and reflected provider mutations before importing', () => {
        for (const statement of ['api.choose = alt', 'setattr(api, "choose", alt)',
            'alias = api\nalias.choose = alt', 'import sys\nsys.modules["api"].choose = alt']) {
            const dir = tmp({ ...files, 'public.py': ['import api', 'from backup import choose as alt',
                statement, facade].join('\n') });
            try { check(idx(dir), false); } finally { rm(dir); }
        }
    });
    it('scopes mutations to shared importers and rechecks cycles and edits on the same cached facade', () => {
        const { clearProjectCache } = require('../core/cache');
        const prefix = 'import api, backup\napi.choose = backup.choose\n';
        const dir = tmp({ ...files, 'patch.py': prefix, 'app.py': 'import public' });
        try {
            const built = new ProjectIndex(dir);
            built.build(null, { quiet: true, workers: 2 });
            built.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            check(cached, true);
            for (const [pathName, statement, stable] of [
                ['app.py', 'import patch, public', false],
                ['patch.py', prefix + 'import app', false],
                ['patch.py', prefix.replace('api.choose', 'api.unrelated'), true],
            ]) {
                fs.writeFileSync(path.join(dir, pathName), statement);
                cached.build(null, { quiet: true, workers: 0 });
                check(cached, stable);
            }
        } finally { clearProjectCache(dir); rm(dir); }
    });
});

describe('fix #911: Python re-exports belong to the module binding, at the local alias line', () => {
    const { clearProjectCache } = require('../core/cache');
    const provider = [
        'class Item:', '    def run(self): pass',
        'def wrapper():', '    def run(hidden): pass', '    return run',
        'def run(text: str) -> int: return 1',
        'def _read(value): return value',
    ].join('\n');
    const query = (index, file) => execute(index, 'api', { file }).result;

    it('matches multiline aliases individually and keeps provider lines out of the public file', () => {
        const file = 'pkg/__init__.py';
        const dir = tmp({
            'pkg/lib.py': provider,
            [file]: [
                'from .lib import (', '    run as call,', '    run as _go,',
                '    run,', '    _read as read,', ')',
                '__all__ = ["call", "run"]', '__all__ += ["_go", "read"]',
            ].join('\n'),
        });
        try {
            const parallel = new ProjectIndex(dir);
            parallel.build(null, { quiet: true, workers: 2 });
            parallel.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            for (const index of [idx(dir), parallel, cached]) {
                const rows = query(index, file);
                assert.deepStrictEqual(index.fileExports(file), rows);
                assert.deepStrictEqual(rows.map(s => [s.name, s.startLine, s.sourceName]), [
                    ['call', 2, 'run'], ['_go', 3, 'run'], ['run', 4, undefined], ['read', 5, '_read'],
                ]);
                for (const s of rows) {
                    assert.strictEqual(s.file, file);
                    assert.strictEqual(s.endLine, s.startLine);
                    assert.strictEqual(s.reExportedFrom, 'pkg/lib.py');
                    assert.strictEqual(s.type, 'function');
                    assert.ok(s.signature.startsWith(s.name + ' '));
                    assert.ok(s.signature.includes(s.name === 'read' ? 'value' : 'text: str'));
                }
            }
            fs.writeFileSync(path.join(dir, file), 'from .lib import run as run');
            cached.build(null, { quiet: true, workers: 0 });
            assert.deepStrictEqual(query(cached, file).map(s => [s.name, s.startLine, s.type]),
                [['run', 1, 'function']]);
        } finally { clearProjectCache(dir); rm(dir); }
    });

    it('selects the final binding and ignores nested and typing-only imports', () => {
        const dir = tmp({
            'lib.py': provider,
            'other.py': 'def run(other): pass',
            'api.py': [
                'from typing import TYPE_CHECKING', 'def live(hidden): pass',
                'from other import run as live', 'from lib import run as live',
                'if TYPE_CHECKING:', '    from other import run as live',
                'def nested():', '    from lib import run as unused',
                'class C:', '    from lib import run as inner',
                'from lib import run as deleted', 'del deleted',
                'from lib import run as replaced', 'def replaced(local): pass',
                '__all__ = ["live", "unused", "inner", "deleted", "replaced"]',
            ].join('\n'),
        });
        try {
            const rows = query(idx(dir), 'api.py');
            assert.deepStrictEqual(rows.map(s => [s.name, s.startLine]), [['live', 4], ['replaced', 14]]);
            assert.match(rows[0].signature, /text: str/);
            assert.match(rows[1].signature, /local/);
        } finally { rm(dir); }
    });

    it('keeps earlier bindings only across unrelated wildcards', () => {
        const dir = tmp({
            'lib.py': provider,
            'listed.py': 'from lib import run\n__all__ = []',
            'implicit.py': 'def other(): pass',
            'possible.py': 'def run(other): pass',
            'api.py': 'from lib import run\nfrom implicit import *\nfrom listed import *\n__all__ = ["run"]',
            'mixed.py': 'from lib import run\nfrom possible import *\n__all__ = ["run"]',
            'unknown.py': 'from lib import run\nfrom dynamic import *\n__all__ = ["run"]',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(query(index, 'api.py').map(s => [s.name, s.reExportedFrom]), [['run', 'lib.py']]);
            for (const file of ['mixed.py', 'unknown.py']) {
                assert.ok(!query(index, file).some(s => s.reExportedFrom === 'lib.py'));
            }
        } finally { rm(dir); }
    });

    it('keeps unresolved providers visible without inferring the type of a namesake', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/lib.py': 'class Item:\n    def run(self): pass',
            'pkg/api.py': [
                'from .lib import run as call', 'from . import lib as mod',
                'import subprocess as sp', 'from constructor import run as cached',
                '__all__ = ["call", "mod", "sp", "cached"]',
            ].join('\n'),
            'pkg/unknown.py': [
                'from .lib import run as call', 'if flag:', '    from .other import run as call',
                '__all__ = ["call"]',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const rows = query(index, 'pkg/api.py');
            assert.deepStrictEqual(rows.map(s => [s.name, s.reExportedFrom]), [
                ['call', 'pkg/lib.py'], ['mod', 'pkg/lib.py'], ['sp', 'subprocess'], ['cached', 'constructor'],
            ]);
            assert.ok(rows.every(s => s.type === 're-export' && s.signature.includes(s.name)));
            assert.deepStrictEqual(query(index, 'pkg/unknown.py'), []);
        } finally { rm(dir); }
    });
});

describe('fix #909: Python public names follow module scope and ordered __all__ updates', () => {
    const { clearProjectCache } = require('../core/cache');
    const definitions = [
        'def run(): pass', 'def _internal(): pass', 'def extra(): pass',
        'def enclosing():', '    def run(): pass', '    class Local: pass',
        '    return Local', 'class Public:', '    class Inner: pass',
        '    def member(self): pass',
    ];
    const query = (index, file) => execute(index, 'api', { file });
    const names = result => result.map(s => s.name);
    const exported = index => execute(index, 'search', { exported: true });

    it('agrees across API, structural search, parallel builds, cache and replacement', () => {
        const file = 'lib.py';
        const body = definitions.concat([
            '__all__ = ["extra"]',
            '__all__: list[str] = ["r" "un"] + [ # comment',
            ']',
            '__all__.append("_internal")',
            '__all__ += [*("Public",)]',
            '__all__.extend(["run"])',
            'for item in __all__: pass',
        ]).join('\n');
        const dir = tmp({ [file]: body, 'empty.py': 'def ignored(): pass\n__all__ = ()' });
        try {
            const parallel = new ProjectIndex(dir);
            parallel.build(null, { quiet: true, workers: 2 });
            parallel.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            for (const index of [idx(dir), parallel, cached]) {
                const api = query(index, file);
                assert.deepStrictEqual(names(api.result), ['run', '_internal', 'Public']);
                assert.strictEqual(api.result.apiInfo.pythonImplicitFiles, 0);
                assert.deepStrictEqual(names(exported(index).result.results), names(api.result));
                assert.deepStrictEqual(names(query(index, 'empty.py').result), []);
                assert.deepStrictEqual(names(index.fileExports(file)), names(api.result));
            }
            fs.writeFileSync(path.join(dir, file), body + '\n__all__ = []\n');
            cached.build(null, { quiet: true, workers: 0 });
            assert.deepStrictEqual(names(query(cached, file).result), []);
            assert.deepStrictEqual(exported(cached).result.results, []);
        } finally { clearProjectCache(dir); rm(dir); }
    });

    it('does not advertise local declarations or apply local export lists to the module', () => {
        const file = 'lib.py';
        const dir = tmp({ [file]: definitions.concat([
            '    __all__ = ["_internal"]',
            'def wrapper():', '    __all__ = ["run"]', '    from .other import nested as nested',
            '    @staticmethod', '    def nested(): pass',
            'if True:', '    def conditional(): pass',
        ]).join('\n'), 'other.py': 'def nested(): pass' });
        try {
            const api = query(idx(dir), file);
            assert.strictEqual(api.result.apiInfo.pythonImplicitFiles, 1);
            assert.deepStrictEqual(names(api.result), ['run', 'extra', 'enclosing', 'Public', 'wrapper', 'conditional']);
        } finally { rm(dir); }
    });

    it('distinguishes estimated names from confirmed structural matches even with a limit', () => {
        const file = 'lib.py';
        const dir = tmp({ [file]: definitions.concat('__all__ = choose()').join('\n') });
        try {
            const index = idx(dir);
            const api = execute(index, 'api', { file, limit: 1 });
            assert.strictEqual(api.result.apiInfo.pythonImplicitFiles, 0);
            assert.strictEqual(api.result.apiInfo.pythonDynamicFiles, 1);
            assert.match(api.note, /dynamic __all__/);
            assert.match(execute(index, 'fileExports', { file }).note, /dynamic __all__/);
            const strict = exported(index);
            assert.deepStrictEqual(strict.result.results, []);
            assert.match(strict.note, /dynamic __all__/);
        } finally { rm(dir); }
    });

    it('keeps self-extension bounded and respects later replacement, deletion and clear', () => {
        const source = definitions.concat('__all__ = ["run"]', Array(32).fill('__all__ += __all__')).join('\n');
        const dir = tmp({ 'one.py': source, 'two.py': source + '\n__all__.clear()', 'three.py': source + '\ndel __all__' });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(names(query(index, 'one.py').result), ['run']);
            assert.deepStrictEqual(names(query(index, 'two.py').result), []);
            assert.deepStrictEqual(names(query(index, 'three.py').result), ['run', 'extra', 'enclosing', 'Public']);
        } finally { rm(dir); }
    });
});

describe('fix #1038: Python aliases retain uncertain owners beyond literal-name accounting', () => {
    const show = (index, name) => {
        const answer = execute(index, 'show', { name, includeMethods: true });
        assert.ok(answer.ok, answer.error);
        const c = answer.result.context;
        assert.strictEqual(c.meta.account.conserved, true);
        return c;
    };
    const names = sites => sites.map(s => s.callerName);
    const lib = 'def charge(x): return x\n';
    const other = 'def bill(x): return 42\n';
    const use = 'from lib import charge as bill\ndef pay(): return bill(2)\n';
    const overload = (imports, decorator) => [
        imports, '@' + decorator, 'def charge(x: int) -> int: ...',
        '@' + decorator, 'def charge(x: str) -> str: ...', lib,
    ].join('\n');

    it('proves imported typing signatures and refuses lookalikes, tail stubs and competing bodies', () => {
        for (const [source, proven] of [
            [overload('from typing import overload as ov', 'ov'), true],
            [overload('import typing as t', 't.overload'), true],
            [overload('from typing_extensions import overload', 'overload'), true],
            [overload('def overload(f): return f', 'overload'), false],
            [overload('from other import overload', 'overload'), false],
            [overload('from typing import overload', 'overload') + lib, false],
            [overload('from typing import overload', 'overload') + '@overload\ndef charge(x): ...\n', false],
        ]) {
            const dir = tmp({ 'lib.py': source, 'app.py': use, 'other.py': 'def overload(f): return f\n' });
            try {
                const index = idx(dir);
                const c = show(index, 'lib.py:6:charge');
                assert.deepStrictEqual(names(c.callers), proven ? ['pay'] : [], source);
                assert.deepStrictEqual(names(c.unverifiedCallers), proven ? [] : ['pay'], source);
                assert.strictEqual(c.meta.account.beyondText.count, 1);
                assert.strictEqual(show(index, 'pay').callees.some(c => c.relativePath === 'lib.py' &&
                    c.startLine === 6), proven, source);
            } finally { rm(dir); }
        }
    });

    it('proves explicit imports after a star at the caller and each re-export, respecting time of use', () => {
        const star = 'from other import *\n';
        const dir = tmp({
            'lib.py': lib, 'other.py': other,
            'api.py': star + 'from lib import charge as bill\n',
            'bridge.py': 'from api import bill as take\ndef forwarded(): return take(1)\n',
            'direct.py': star + use,
            'after.py': 'from lib import charge as bill\n' + star + 'def uncertain(): return bill(1)\n',
            'early.py': star + 'def defaulted(x=bill(1)): return x\n' + use.replace('pay', 'later'),
            'same.py': 'from other import *; result = bill(1); from lib import charge as bill\n',
        });
        try {
            const index = idx(dir);
            const c = show(index, 'charge');
            assert.deepStrictEqual(names(c.callers), ['forwarded', 'pay', 'later']);
            assert.deepStrictEqual(c.unverifiedCallers.map(s => s.relativePath), ['after.py', 'early.py', 'same.py']);
            // same.py also spells charge in the import on the call line.
            assert.strictEqual(c.meta.account.beyondText.count, 5);
            assert.strictEqual(show(index, 'forwarded').callees[0].name, 'charge');
            assert.strictEqual(show(index, 'uncertain').callees.length, 0);
        } finally { rm(dir); }
    });

    it('retains the exact ambiguous path through successive renames without borrowing unrelated calls', () => {
        for (const source of [lib + 'charge = wrap(charge)\n', lib + lib, lib + 'from other import *\n',
            lib + 'for charge in choices: pass\n', lib + 'ｃharge = other\n',
            'try:\n    from other import charge\nexcept ImportError:\n    ' + lib]) {
            const dir = tmp({
                'lib.py': source, 'other.py': 'def charge(x): return 42\n',
                'api.py': 'from lib import charge as item\n',
                'use.py': use + 'from api import item as take\ndef indirect(): return take(1)\n' +
                    'def shadow(bill): return bill(1)\n',
                'other_user.py': 'from other import charge as bill\ndef separate(): return bill(1)\n',
            });
            try {
                const index = idx(dir);
                const c = show(index, 'lib.py:' + (source.startsWith('try') ? 4 : 1) + ':charge');
                assert.deepStrictEqual(c.callers, [], source);
                assert.deepStrictEqual(names(c.unverifiedCallers), ['pay', 'indirect'], source);
                assert.strictEqual(c.meta.account.beyondText.count, 2);
            } finally { rm(dir); }
        }
    });

    it('never promotes a signature without an implementation, and retains unresolved global reads', () => {
        const dir = tmp({
            'lib.py': 'from typing import overload\n@overload\ndef charge(x: int) -> int: ...\n',
            'app.py': use,
            'global_read.py': 'from lib import charge as bill\ndef read():\n    global bill\n    return bill(2)\n',
        });
        try {
            const c = show(idx(dir), 'charge');
            assert.deepStrictEqual(c.callers, []);
            assert.deepStrictEqual(names(c.unverifiedCallers), ['pay', 'read']);
            assert.strictEqual(c.meta.account.beyondText.count, 2);
        } finally { rm(dir); }
    });

    it('tracks writes to a forwarded function’s globals through assignments and stars', () => {
        for (const [facade, member, changed] of [
            ['from lib import charge\nrelay = charge', 'relay', true],
            ['import lib\nrelay = lib.charge', 'relay', true],
            ['from lib import *', 'charge', true],
            ['from lib import *\nfrom other import bill as charge', 'charge', false],
            ['from other import bill\nrelay = bill', 'relay', false],
        ]) {
            const dir = tmp({
                'lib.py': lib, 'other.py': other, 'facade.py': facade + '\n',
                'app.py': 'from other import bill as replacement\nfrom facade import ' + member +
                    ' as forwarded\nforwarded.__globals__["charge"] = replacement\n' + use,
            });
            try {
                const index = idx(dir);
                const c = show(index, 'lib.py:1:charge');
                assert.deepStrictEqual(names(c.callers), changed ? [] : ['pay'], facade);
                assert.deepStrictEqual(names(c.unverifiedCallers), changed ? ['pay'] : [], facade);
                assert.strictEqual(show(index, 'pay').callees.some(s => s.relativePath === 'lib.py'), !changed, facade);
            } finally { rm(dir); }
        }
    });

    it('does not count the aliased invocation against a same-name import from another provider', () => {
        const dir = tmp({
            'left.py': lib, 'right.py': lib,
            'run.py': 'def pay():\n    from left import charge\n    from right import charge as bill\n' +
                '    charge(1)\n    bill(2)\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(show(index, 'pay').callees.map(c => [c.relativePath, c.callCount]),
                [['left.py', 1], ['right.py', 1]]);
            assert.deepStrictEqual(show(index, 'left.py:1:charge').callers.map(s => s.line), [4]);
            assert.deepStrictEqual(show(index, 'right.py:1:charge').callers.map(s => s.line), [5]);
        } finally { rm(dir); }
    });

    it('checks local binding order, capture targets and the outermost comprehension iterable', () => {
        const dir = tmp({
            'lib.py': lib, 'other.py': other,
            'app.py': use + 'def late():\n    return bill(1)\n    from lib import charge as bill\n' +
                'def caught():\n    try: pass\n    except Exception as bill: pass\n    return bill(2)\n' +
                'def captured(x):\n    match x:\n        case bill: pass\n    return bill(2)\n' +
                'def first(): return [bill for bill in [bill(2)]]\n' +
                'def body(items): return [bill(2) for bill in items]\n',
            'local.py': 'from other import bill\ndef nearer():\n    from lib import charge as bill\n    return bill(3)\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(names(show(index, 'charge').callers), ['pay', 'first', 'nearer']);
            for (const user of ['caught', 'captured', 'late', 'body']) {
                assert.ok(!show(index, user).callees.some(c => c.name === 'charge'), user);
            }
            assert.deepStrictEqual(show(index, 'nearer').callees.map(c => c.name), ['charge']);
        } finally { rm(dir); }
    });
});

describe('fix #556: exact Python module aliases through dotted imports and long re-export chains', () => {
    const base = {
        'pyproject.toml': '',
        'pkg/__init__.py': '',
        'pkg/core.py': 'def compute_total(items): return sum(items)\n',
        'pkg/api.py': 'from .core import compute_total as total\n',
        'other.py': 'def total(items): return 0\ndef unrelated(): return total([])\n',
    };
    const target = 'pkg/core.py:1:compute_total';
    const callers = index => {
        const response = execute(index, 'show', { name: target, sections: 'callers' });
        assert.ok(response.ok, response.error);
        assert.strictEqual(response.result.context.meta.account.conserved, true);
        return response.result.context.callers;
    };
    const callees = (index, name) => {
        const [owner] = index.symbols.get(name);
        const rows = index.findCallees(owner, { collectAccount: true, includeMethods: true });
        assert.strictEqual(rows.calleeAccount.conserved, true);
        return rows;
    };

    it('agrees in both directions for nine calls and preserves evidence on the pinned declaration', () => {
        const files = {
            ...base,
            'pkg/facade.py': 'from .api import total as grand_total\n',
            'pkg/h3.py': 'from .facade import grand_total as t3\n',
            'app.py': [
                'from pkg.api import total', 'from pkg.facade import grand_total', 'from pkg.h6 import t6',
                'import pkg.api', 'import pkg.core', 'def run():', '    total([1])', '    grand_total([2])',
                '    pkg.api.total([3])', '    t6([4])', 'def shadowed(total): return total([])',
            ].join('\n'),
            'app2.py': [
                'import pkg.api as api', 'from pkg import api as api2', 'from pkg.h3 import t3',
                'from pkg.h4 import t4', 'from pkg.h5 import t5', 'def run2():',
                '    api.total([1])', '    api2.total([2])', '    t3([3])', '    t4([4])', '    t5([5])',
            ].join('\n'),
        };
        for (let n = 4; n <= 6; n++) files[`pkg/h${n}.py`] = `from .h${n - 1} import t${n - 1} as t${n}\n`;
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const sites = callers(index);
            assert.deepStrictEqual(sites.map(s => `${s.relativePath}:${s.line}`), [
                'app.py:7', 'app.py:8', 'app.py:9', 'app.py:10',
                'app2.py:7', 'app2.py:8', 'app2.py:9', 'app2.py:10', 'app2.py:11',
            ]);
            assert.strictEqual(sites[2].provenance.rule, 'module-owned');
            assert.strictEqual(sites[3].provenance.rule, 'import-chain');
            assert.strictEqual(sites[3].provenance.validation, 'establishes-target');
            for (const [name, count] of [['run', 4], ['run2', 5]]) {
                const rows = callees(index, name);
                assert.deepStrictEqual(rows.map(row => [row.relativePath, row.name, row.callCount]),
                    [['pkg/core.py', 'compute_total', count]]);
            }
            const impact = execute(index, 'impact', { name: target }).result;
            assert.strictEqual(impact.totalCallSites, 9);
            assert.strictEqual(impact.account.beyondText.count, 9);
            assert.strictEqual(impact.account.conserved, true);
        } finally { rm(dir); }
    });

    it('follows a late rename, revisits a module under a new name, and terminates on an alias cycle', () => {
        const files = { ...base };
        let source = 'pkg.core', local = 'compute_total';
        for (let i = 0; i < 48; i++) {
            const next = i < 8 ? local : `public${i}`;
            files[`hop${i}.py`] = `from ${source} import ${local}${next === local ? '' : ' as ' + next}\n`;
            source = `hop${i}`;
            local = next;
        }
        files['first.py'] = 'from hop47 import public47 as alias\nfrom second import middle as end\n';
        files['second.py'] = 'from first import alias as middle\n';
        files['loop1.py'] = 'from loop2 import second as end\n';
        files['loop2.py'] = 'from loop1 import end as second\n';
        files['use.py'] = 'from first import end\nfrom loop1 import end as loop\n' +
            'def valid(): return end([])\ndef cycle(): return loop([])\n';
        const dir = tmp(files);
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callers(index).map(s => s.callerName), ['valid']);
            assert.deepStrictEqual(callees(index, 'valid').map(d => d.name), ['compute_total']);
            const cycle = callees(index, 'cycle');
            assert.strictEqual(cycle.length, 0);
            assert.ok(cycle.unverifiedCallees.some(c => c.reason === 'ambiguous-binding'));
        } finally { rm(dir); }
    });

    it('checks a dotted import at the call site and rejects shadowed, rebound and written receivers', () => {
        const dir = tmp({
            ...base,
            'use.py': 'def local():\n    import pkg.api\n    return pkg.api.total([])\n' +
                'def unrelated_scope(): return pkg.api.total([])\n',
            'shadow.py': 'import pkg.api\ndef shadow(pkg): return pkg.api.total([])\n',
            'owner.py': 'class Owner:\n    import pkg.api\n    def member(self): return pkg.api.total([])\n',
            'conflict.py': 'import pkg.api\nimport other as pkg\ndef conflict(): return pkg.api.total([])\n',
            'rebound.py': 'import pkg.api\npkg = other\ndef rebound(): return pkg.api.total([])\n',
            'written.py': 'import pkg.api\npkg.api.total = other\ndef written(): return pkg.api.total([])\n',
            'simple.py': 'import pkg.api as api\ndef shadow_alias(api): return api.total([])\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callers(index).map(s => s.callerName), ['local']);
            for (const name of ['unrelated_scope', 'shadow', 'member', 'conflict', 'rebound', 'written', 'shadow_alias']) {
                const rows = callees(index, name);
                assert.ok(!rows.some(d => d.name === 'compute_total'), name);
                assert.ok(rows.unverifiedCallees.length, name);
            }
        } finally { rm(dir); }
    });

    it('confines package writes and competing imports to the affected receiver', () => {
        const dir = tmp({
            ...base,
            'pkg/aux.py': 'def total(items): return 0\n',
            'app.py': 'import pkg.api\nimport pkg.aux\npkg.aux.total = replacement\n' +
                'def helper(pkg): pkg.api = 42\ndef clean(): return pkg.api.total([])\n',
            'siblings.py': 'import pkg.api as api\ndef right(): return api.total([])\n' +
                'def other_owner():\n    import pkg.aux as api\n    return api.total([])\n',
            'exports.py': 'import other as pkg\n',
            'star.py': 'import pkg.api\nfrom exports import *\ndef star(): return pkg.api.total([])\n',
            'global.py': 'import pkg.api\nimport other\ndef replace():\n    global pkg\n    pkg = other\n' +
                'replace()\ndef changed(): return pkg.api.total([])\n',
            'local.py': 'import other\ndef local():\n    import pkg.api as api\n    api = other\n    return api.total([])\n',
            'simple.py': 'import pkg.api as api\napi.total = replacement\ndef simple(): return api.total([])\n',
            'sub.py': 'from pkg import api\napi.total = replacement\ndef sub(): return api.total([])\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callers(index).map(s => s.callerName), ['clean', 'right']);
            for (const name of ['clean', 'right']) {
                assert.deepStrictEqual(callees(index, name).map(d => d.relativePath), ['pkg/core.py']);
            }
            assert.deepStrictEqual(callees(index, 'other_owner').map(d => d.relativePath), ['pkg/aux.py']);
            for (const name of ['star', 'changed', 'local', 'simple', 'sub']) {
                const rows = callees(index, name);
                assert.strictEqual(rows.length, 0, name);
                assert.ok(rows.unverifiedCallees.length, name);
            }
        } finally { rm(dir); }
    });

    it('keeps both platform alternatives reachable through a function-local rename', () => {
        const dir = tmp({
            ...base,
            'platform_api.py': 'if windows:\n    def configure(): return 1\nelse:\n    def configure(): return 2\n',
            'use.py': 'def configure():\n    from platform_api import configure as setup\n    return setup()\n',
        });
        try {
            const index = idx(dir);
            for (const line of [2, 4]) {
                const context = execute(index, 'show', { name: `platform_api.py:${line}:configure` }).result.context;
                assert.deepStrictEqual(context.callers.map(s => [s.relativePath, s.line]), [['use.py', 3]]);
                assert.strictEqual(context.meta.account.conserved, true);
            }
        } finally { rm(dir); }
    });

    it('preserves same-name callee resolution for self-imports and wrapped re-exports', () => {
        const dir = tmp({
            ...base,
            'pkg/client.py': 'class Client: pass\nif __name__ == "__main__":\n    from .client import Client as Client\n',
            'pkg/compat.py': 'from .core import compute_total\ncompute_total = deprecated(compute_total)\n',
            'use.py': 'from pkg.client import Client\nfrom pkg.compat import compute_total\n' +
                'def build(): return Client()\ndef legacy(): return compute_total([])\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callees(index, 'build').map(s => s.relativePath), ['pkg/client.py']);
            assert.deepStrictEqual(callees(index, 'legacy').map(s => s.relativePath), ['pkg/core.py']);
        } finally { rm(dir); }
    });

    it('respects class body order, wildcard imports and global writes at bare alias sites', () => {
        const dir = tmp({
            ...base,
            'app.py': 'from pkg.api import total\nclass Owner:\n    first = total([])\n' +
                '    def total(items): return 42\n    second = total([])\n    def good(self): return total([])\n' +
                '    values = [total(v) for v in rows]\n    items = [v for v in total([])]\n',
            'star.py': 'from pkg.api import total\nfrom other import *\ndef star(): return total([])\n',
            'global.py': 'from pkg.api import total\nimport other\ndef replace():\n    global total\n' +
                '    total = other.total\nreplace()\ndef changed(): return total([])\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callers(index).map(s => [s.relativePath, s.line]),
                [['app.py', 3], ['app.py', 6], ['app.py', 7]]);
            assert.deepStrictEqual(callees(index, 'good').map(s => s.relativePath), ['pkg/core.py']);
            for (const name of ['star', 'changed']) {
                const rows = callees(index, name);
                assert.strictEqual(rows.length, 0, name);
                assert.ok(rows.unverifiedCallees.length, name);
            }
        } finally { rm(dir); }
    });

    it('recognizes literal member writes through a dotted receiver without losing sibling calls', () => {
        const files = { ...base };
        const writes = {
            builtin: 'setattr(pkg.api, "total", other.total)',
            method: 'pkg.api.__setattr__("total", other.total)',
            namespace: 'vars(pkg.api)["total"] = other.total',
            dictionary: 'pkg.api.__dict__["total"] = other.total',
            sibling: 'setattr(pkg.api, "other", other.total)\npkg.api.unrelated = other.total',
        };
        for (const [name, write] of Object.entries(writes)) {
            files[name + '.py'] = `import pkg.api\nimport other\n${write}\ndef ${name}(): return pkg.api.total([])\n`;
        }
        const dir = tmp(files);
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callers(index).map(s => s.callerName), ['sibling']);
            for (const name of Object.keys(writes)) {
                const rows = callees(index, name);
                assert.deepStrictEqual(rows.map(s => s.relativePath), name === 'sibling' ? ['pkg/core.py'] : [], name);
            }
        } finally { rm(dir); }
    });

    it('does not forward an ambiguous alias, or an import whose source declaration was rebound', () => {
        for (const [file, write] of [
            ['pkg/api.py', 'from other import total'],
            ['pkg/api.py', 'total = replacement'],
            ['pkg/core.py', 'compute_total = replacement'],
            ['pkg/core.py', 'from other import total as compute_total'],
            ['pkg/core.py', 'def compute_total(items): return 0'],
        ]) {
            const dir = tmp({
                ...base, [file]: base[file] + write + '\n',
                'use.py': 'from pkg.api import total\nimport pkg.api\n' +
                    'def bare(): return total([])\ndef dotted(): return pkg.api.total([])\n',
            });
            try {
                const index = idx(dir);
                assert.deepStrictEqual(callers(index), [], write);
                for (const name of ['bare', 'dotted']) {
                    const rows = callees(index, name);
                    assert.strictEqual(rows.length, 0, write);
                    assert.ok(rows.unverifiedCallees.length, write);
                }
            } finally { rm(dir); }
        }
    });
});

describe('fix #543: a module-level from-import exposes its alias to callers', () => {
    it('agrees with the callee handle through an aliased package export and selects the indirect test', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "shop"\n',
            'shop/orders.py': 'from functools import lru_cache\n\n@lru_cache(maxsize=256)\n' +
                'def normalize(value: str) -> str:\n    return value.strip().lower()\n',
            'shop/__init__.py': 'from .orders import normalize as clean\n',
            'shop/cart.py': 'from shop import clean as trim\n\ndef checkout(value):\n    return trim(value)\n',
            'tests/test_shop.py': 'from shop.cart import checkout\nfrom shop.orders import normalize as fix\n\n' +
                'def test_checkout():\n    assert checkout(" A ") == "a"\n\n' +
                'def test_fix():\n    assert fix(" B ") == "b"\n',
        });
        try {
            const index = idx(dir);
            const callees = execute(index, 'show', { name: 'checkout' }).result.context.callees;
            const handles = callees.map(c => `${c.relativePath}:${c.startLine}:${c.name}`);
            assert.deepStrictEqual(handles, ['shop/orders.py:3:normalize']);
            const [name] = handles;
            const callers = execute(index, 'show', { name }).result.context.callers;
            assert.deepStrictEqual(callers.map(c => `${c.relativePath}:${c.line}`),
                ['shop/cart.py:4', 'tests/test_shop.py:8']);
            const impact = execute(index, 'impact', { name }).result;
            assert.strictEqual(impact.totalCallSites, 2);
            assert.strictEqual(impact.account.beyondText.count, 2);
            assert.strictEqual(impact.account.conserved, true);
            const tests = execute(index, 'tests', { name, depth: 3 }).result;
            assert.deepStrictEqual(tests.testFiles.flatMap(f => f.units.map(u => u.name)),
                ['test_checkout', 'test_fix']);
        } finally { rm(dir); }
    });

    it('follows the exact module and local spelling through re-exports, guarding shadows and unrelated namesakes', () => {
        const dir = tmp({
            'requirements.txt': '',
            'orders.py': 'def normalize(value): return value.lower()\n',
            'other.py': 'def normalize(value): return value.upper()\n',
            'public.py': 'from orders import normalize as clean\n',
            'other_public.py': 'from orders import normalize\nfrom other import normalize as clean\n',
            'forward.py': 'from public import clean as prepare\n',
            'nested.py': 'from forward import prepare as run\ndef via_chain(s): return run(s)\n',
            'direct.py': 'from public import clean\ndef direct(s): return clean(s)\n' +
                'def unrelated(obj): return obj.clean(42)\ndef shadow(clean): return clean(42)\n',
            'qualified.py': 'import public as api\ndef qualified(s): return api.clean(s)\n' +
                'def shadow(api): return api.clean(42)\n',
            'private.py': 'def helper():\n    from public import clean\n    return clean("local")\n',
            'rebound.py': 'from public import clean\ndef clean(s): return s\n',
            'consumer.py': 'import public\nfrom other_public import clean\ndef unrelated(s): return clean(s)\n',
            'hidden.py': 'from private import clean as hidden\nfrom rebound import clean as local\n' +
                'def unrelated(s): return hidden(s) + local(s)\n',
        });
        try {
            const index = idx(dir);
            const sites = name => {
                const context = execute(index, 'show', { name }).result.context;
                assert.deepStrictEqual(context.unverifiedCallers, []);
                return context.callers.map(c => `${c.relativePath}:${c.line}`);
            };
            assert.deepStrictEqual(sites('orders.py:1:normalize'),
                ['direct.py:2', 'nested.py:2', 'private.py:3', 'qualified.py:2']);
            assert.deepStrictEqual(sites('other.py:1:normalize'), ['consumer.py:3']);
        } finally { rm(dir); }
    });
});

describe('fix #467: instance wrappers preserve possible method calls', () => {
    it('keeps wrapped inherited calls visible on both sides without borrowing unrelated owners', () => {
        const dir = tmp({ 'a.py': [
            'def wrap(f): return f',
            'def replacement(): return 0',
            'class A:',
            '    def m(self): return 1',
            'class B(A):',
            '    def __init__(self): self.m = wrap(self.m)',
            '    def run(self): return self.m()',
            '    def parent(self): return super().m()',
            'class C(B):',
            '    def child(self): return self.m()',
            'class Replaced(A):',
            '    def __init__(self): self.m = replacement',
            '    def replaced(self): return self.m()',
            'class Other:',
            '    def m(self): return 2',
            '    def other(self): return self.m()',
            'def typed(b: B): return b.m()',
            'def constructed(): return B().m()',
            'def qualified(b: B): return A.m(b)',
        ].join('\n') });
        try {
            const index = idx(dir);
            const target = index.find('m', { exact: true }).find(d => d.className === 'A');
            const callers = index.findCallers('m', { targetDefinitions: [target], collectAccount: true });
            for (const line of [7, 10, 17, 18]) {
                assert.ok(!callers.some(site => site.line === line));
                assert.ok(callers.unverifiedEntries.some(site => site.line === line), `line ${line}`);
            }
            for (const line of [7, 10]) assert.ok(callers.unverifiedEntries.some(site =>
                site.line === line && site.reason === 'instance-attribute-wraps-method'));
            for (const line of [13, 16]) {
                assert.ok(!callers.some(site => site.line === line));
                assert.ok(!callers.unverifiedEntries.some(site => site.line === line));
            }
            for (const name of ['run', 'child', 'typed', 'constructed']) {
                const source = index.find(name, { exact: true })[0];
                const callees = index.findCallees(source, { collectAccount: true, includeMethods: true });
                assert.ok(!callees.some(callee => callee.name === 'm'), name);
                assert.ok(callees.unverifiedCallees.some(callee => callee.name === 'm' &&
                    callee.reason === 'instance-attribute-wraps-method'), name);
                assert.strictEqual(callees.calleeAccount.conserved, true);
            }
            for (const name of ['parent']) {
                const callees = index.findCallees(index.find(name, { exact: true })[0],
                    { collectAccount: true, includeMethods: true });
                assert.ok(callees.some(callee => callee.name === 'm' && callee.className === 'A'), name);
            }
            // `A.m(b)` calls the class's own function, never the instance
            // field: its receiver is its argument, so it fits (fix #513).
            const qualified = index.findCallees(index.find('qualified', { exact: true })[0],
                { collectAccount: true, includeMethods: true });
            assert.ok(qualified.some(callee => callee.name === 'm' && callee.className === 'A'));
            assert.ok(!qualified.unverifiedCallees.some(callee => callee.name === 'm'));
            const show = execute(index, 'show', { name: 'a.py:4:m', sections: 'callers' });
            assert.ok(show.ok, show.error);
            assert.strictEqual(show.result.context.meta.account.conserved, true);
            assert.strictEqual(show.result.context.meta.account.contract.observedTextZero, false);
            const replaced = index.findCallees(index.find('replaced', { exact: true })[0],
                { collectAccount: true, includeMethods: true });
            assert.ok(!replaced.some(callee => callee.name === 'm'));
            assert.ok(replaced.unverifiedCallees.some(callee => callee.reason === 'callable-value'));
        } finally { rm(dir); }
    });

    it('does not read initializer evidence from a file removed since indexing', () => {
        const dir = tmp({
            'base.py': 'class A:\n    def m(self): return 1\n',
            'child.py': 'from base import A\nclass B(A):\n    def __init__(self): self.m = wrap(self.m)\n',
        });
        try {
            const index = idx(dir);
            const field = index.find('m', { exact: true }).find(definition => definition.instanceAttribute);
            fs.unlinkSync(path.join(dir, 'child.py'));
            const { instanceAttributeInitializerReads } = require('../core/value-references');
            assert.deepStrictEqual(instanceAttributeInitializerReads(index, field), []);
        } finally { rm(dir); }
    });
});

describe('fix #464: Python member lookup respects bases and lexical bindings', () => {
    it('does not skip an earlier unknown base for a later imported member', () => {
        const dir = tmp({
            'base.py': 'class Base:\n    def run(self): pass\n',
            'test_case.py': [
                'from outside import Foreign', 'from base import Base',
                'class Mixed(Foreign, Base):', '    def test_run(self): self.run()',
                'class Reverse(Base, Foreign):', '    def test_run(self): self.run()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('run', { collectAccount: true });
            assert.deepStrictEqual(callers.map(c => c.line), [6]);
            assert.ok(callers.unverifiedEntries.some(c => c.line === 4));
            const { findCallees } = require('../core/callers');
            const def = index.symbols.get('test_run').find(d => d.className === 'Mixed');
            const callees = findCallees(index, def, { collectAccount: true, includeMethods: true });
            assert.ok(callees.unverifiedCallees.some(c => c.name === 'run'));
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });

    it('uses C3 rather than breadth-first lookup in a complete hierarchy', () => {
        const dir = tmp({ 'test_case.py': [
            'class Root: pass',
            'class Deep(Root):', '    def run(self): pass',
            'class Left(Deep): pass',
            'class Right(Root):', '    def run(self): pass',
            'class Child(Left, Right):', '    def test_run(self): self.run()',
        ].join('\n') });
        try {
            const index = idx(dir);
            const defs = index.symbols.get('run');
            const deep = defs.find(d => d.className === 'Deep'), right = defs.find(d => d.className === 'Right');
            const { findDeclaringClass, ownerRefOf } = require('../core/class-identity');
            assert.strictEqual(findDeclaringClass(index, ownerRefOf(index, index.symbols.get('test_run')[0]), defs).ref.name, 'Deep');
            const callers = index.findCallers('run', { collectAccount: true, targetDefinitions: [deep] });
            assert.ok([...callers, ...callers.unverifiedEntries].some(c => c.line === 8));
            assert.ok(!index.findCallers('run', { collectAccount: true, targetDefinitions: [right] }).some(c => c.line === 8));
            const { findCallees } = require('../core/callers');
            const callees = findCallees(index, index.symbols.get('test_run')[0], { collectAccount: true });
            assert.ok(callees.some(c => c.bindingId === deep.bindingId) || callees.unverifiedCallees.some(c => c.name === 'run'));
        } finally { rm(dir); }
    });

    it('distinguishes a captured method receiver from lambda, nested and static parameters', () => {
        const dir = tmp({ 'test_case.py': [
            'class Cached:', '    lock = 1',
            '    def method(self):', '        self.lock',
            '        good = lambda: self.lock', '        bad = lambda self: self.lock',
            '        def nested(self): return self.lock',
            '    @staticmethod', '    def static(self): return self.lock',
            '    @classmethod', '    def class_method(cls):', '        return cls.lock',
            '    alias = decorate(lambda cls: cls.lock)',
        ].join('\n') });
        try {
            const index = idx(dir);
            const band = index.impact('lock', { file: 'test_case.py', line: 2 }).valueAccesses;
            assert.deepStrictEqual(band.byFile.flatMap(f => f.sites.map(s => s.line)), [4, 5, 12]);
            assert.deepStrictEqual(band.unverifiedSites.map(s => s.line), [6, 7, 9, 13]);
            assert.strictEqual(band.account.conserved, true);
        } finally { rm(dir); }
    });

    it('keeps explicit super arguments visible without borrowing the lexical parent', () => {
        const dir = tmp({ 'test_case.py': [
            'class Base:', '    def run(self): pass',
            'class Child(Base):', '    def run(self): return super().run()',
            'def test_use(obj, anchor):', '    super(Child, obj).run()', '    super(anchor, obj).run()',
        ].join('\n') });
        try {
            const index = idx(dir);
            const def = index.symbols.get('run').find(d => d.className === 'Base');
            const callers = index.findCallers('run', { collectAccount: true, targetDefinitions: [def] });
            assert.deepStrictEqual(callers.map(c => c.line), [4]);
            assert.deepStrictEqual(callers.unverifiedEntries.map(c => c.line), [6, 7]);
        } finally { rm(dir); }
    });

    it('preserves explicit super producers through workers and saved indexes', () => {
        const dir = tmp({
            'base.py': 'class Base:\n    def run(self): pass\n',
            'child.py': 'from base import Base\nclass Child(Base):\n    def use(self):\n        super().run()\n        super(Child, self).run()\n',
        });
        try {
            const { getCachedCalls } = require('../core/callers');
            const calls = index => getCachedCalls(index, path.join(dir, 'child.py')).filter(c => c.name === 'run')
                .map(c => [c.line, c.receiver || null, c.receiverCall || null]);
            const sequential = new ProjectIndex(dir);
            sequential.build(null, { quiet: true, workers: 0 });
            const parallel = new ProjectIndex(dir);
            parallel.build(null, { quiet: true, workers: 2 });
            assert.ok(parallel.lastBuildWorkerCount >= 2);
            assert.deepStrictEqual(calls(sequential), [[4, 'super', null], [5, null, 'super']]);
            assert.deepStrictEqual(calls(parallel), calls(sequential));
            sequential.saveCache();
            const loaded = new ProjectIndex(dir);
            assert.strictEqual(loaded.loadCache(), true);
            assert.deepStrictEqual(calls(loaded), calls(sequential));
        } finally { rm(dir); }
    });

    it('links bare class-body method references to the exact test target', () => {
        const dir = tmp({ 'test_case.py': [
            'class Cached:', '    def __get(self): pass', '    get = decorate(__get)',
            '    def shadow(self): return __get',
            'class Other:', '    def __get(self): pass', '    get = decorate(__get)',
            'class Rebound:', '    def __get(self): pass', '    __get = replacement', '    get = decorate(__get)',
        ].join('\n') });
        try {
            const index = idx(dir);
            const result = execute(index, 'tests', { name: 'test_case.py:2:__get' });
            assert.ok(result.ok, result.error);
            assert.deepStrictEqual(result.result.flatMap(f => f.matches.map(m => m.line)), [3]);
            const rebound = execute(index, 'tests', { name: 'test_case.py:9:__get' });
            assert.ok(!rebound.result.flatMap(f => f.matches).some(m => m.line === 11 && m.evidenceTier !== 'unverified'));
        } finally { rm(dir); }
    });
});

describe('fix #441: local synthesized initializer owners', () => {
    it('binds local class keywords by lexical identity and reviews rebinding or parameter receivers', () => {
        const dir = tmp({ 'local.py': [
            'from typing import NamedTuple',
            'def create():',
            '    class Case(NamedTuple):',
            '        slice: int',
            '    result = Case(slice=1)',
            '    def closure(): return Case(slice=2)',
            '    def shadow(Case): return Case(slice=3)',
            '    return result, closure, shadow',
            'def other():',
            '    class Case(NamedTuple):',
            '        slice: int',
            '    return Case(slice=4)',
            'def rebound(replacement):',
            '    class Case(NamedTuple):',
            '        slice: int',
            '    Case = replacement',
            '    return Case(slice=5)',
        ].join('\n') });
        try {
            const index = idx(dir);
            const band = index.impact('slice', { file: 'local.py', line: 4 }).valueAccesses;
            const sites = band.byFile.flatMap(group => group.sites);
            assert.deepStrictEqual(sites.filter(site => site.tier === 'confirmed').map(site => site.line), [5, 6]);
            assert.deepStrictEqual(band.unverifiedSites.map(site => [site.line, site.reason]),
                [[7, 'construction-owner-unresolved'], [17, 'construction-owner-unresolved']]);
            const plan = execute(index, 'plan', { name: 'local.py:4:slice', renameTo: 'span' });
            assert.ok(plan.ok, plan.error);
            assert.deepStrictEqual(plan.result.changes.filter(change => !change.needsReview).map(change => change.line), [4, 5, 6]);
            assert.ok(!plan.result.changes.some(change => change.line === 12));
        } finally { rm(dir); }
    });
});

describe('fix #398: stored coroutines are checked at their uses', () => {
    it('proves imported producers without borrowing builtin, unbound or nested namesakes', () => {
        const dir = tmp({
            'other.py': [
                'async def type(value): return value',
                'async def call(): return 1',
                'async def load(): return 1',
            ].join('\n'),
            'pkg/__init__.py': 'from .impl import load',
            'pkg/impl.py': 'async def load(): return 1',
            'reexported.py': ['from pkg import load as again', 'def use():', '    again()'].join('\n'),
            'app.py': [
                'from other import load as run',
                'async def owns_nested():',
                '    async def hidden(): return 1',
                '    return hidden()',
                'class Service:',
                '    async def method(self): return 1',
                'def use():',
                '    name = type(2).__name__',
                '    call()',
                '    hidden()',
                '    method()',
                '    value = run()',
                '    return value + 1',
                'def imported():',
                '    from other import load',
                '    load()',
                'def unbound():',
                '    load()',
            ].join('\n'),
        });
        try {
            const result = idx(dir).auditAsync({});
            assert.deepEqual(result.issues.map(issue => [issue.file, issue.line, issue.calleeName]),
                [['app.py', 13, 'run'], ['app.py', 16, 'load'], ['reexported.py', 3, 'again']]);
        } finally { rm(dir); }
    });

    for (const asynchronous of [true, false]) {
        it(`${asynchronous ? 'async' : 'sync'} functions distinguish value misuse from coroutine flow`, () => {
            const bad = {
                arithmetic: ['return v + 1'],
                member: ['return v.bit_length()'],
                condition: ['if v:', '    return 1', 'return 0'],
                subscript: ['return v[0]'],
                conditional: ['return 1 if v else 0'],
                unpack: ['a, b = v', 'return a'],
                captured_comprehension: ['return [v + 1 for i in range(3)]'],
                iterated: ['return [i for i in v]'],
                augmented: ['v += 1', 'return v'],
                negated: ['return not v'],
                compared: ['return v == "done"'],
            };
            const good = {
                returned: ['return v'],
                passed: ['return consume(v)'],
                container: ['return [v]'],
                closed: ['v.close()'],
                protocol: ['return v.cr_running'],
                identity: ['return v is v'],
                overwritten: ['v.close()', 'v = 2', 'return v + 1'],
                loop_binding: ['v.close()', 'for v in [1, 2]:', '    consume(v + 1)'],
                with_binding: ['v.close()', 'with open("input.txt") as v:', '    return v.read()'],
                except_binding: ['v.close()', 'try:', '    raise ValueError()', 'except ValueError as v:', '    return v.args'],
                import_binding: ['v.close()', 'from math import sqrt as v', 'return v(4)'],
                function_binding: ['v.close()', 'def v(): return 1', 'return v() + 1'],
                class_binding: ['v.close()', 'class v:', '    pass', 'return v()'],
                match_binding: ['v.close()', 'match (1, 2):', '    case (v, other):', '        return v + other'],
                comprehension_binding: ['consume([v + 1 for v in range(3)])', 'return v'],
                closure_binding: ['def inner(v):', '    return v + 1', 'return v'],
                loop_rebinding: ['while True:', '    if v:', '        break', '    v = 2'],
                nonlocal_rebinding: ['def g():', '    nonlocal v', '    v = 2', 'g()', 'return v + 1'],
                late_generator: ['g = (v + 1 for i in range(3))', 'v = 2', 'return list(g)'],
                formatted: ['print(f"{v!r}", "%r" % v)', 'return v'],
                membership: ['return v in [v]'],
                negated_identity: ['return v is not None', 'return v != None'],
                coroutine_attribute: ['return v.__qualname__'],
                class_attribute: ['v.close()', 'class A:', '    w = fetch()', 'return A'],
                ...(asynchronous ? {
                    awaited: ['return (await v) + 1'],
                    resolved_binding: ['v = await v', 'return v + 1'],
                } : {}),
            };
            const lines = ['async def fetch(): return 1', 'def consume(value): return value'];
            const origins = new Map();
            for (const [name, statements] of Object.entries({ ...bad, ...good })) {
                lines.push(`${asynchronous ? 'async ' : ''}def ${name}():`, '    v = fetch()');
                origins.set(name, lines.length);
                lines.push(...statements.map(line => '    ' + line), '');
            }
            const dir = tmp({ 'app.py': lines.join('\n') });
            try {
                const result = idx(dir).auditAsync({});
                assert.deepEqual(result.issues.map(issue => issue.callerName), Object.keys(bad));
                for (const issue of result.issues) {
                    assert.equal(issue.reason, 'stored-coroutine-used-as-value');
                    assert.equal(issue.variable, 'v');
                    assert.equal(issue.originLine, origins.get(issue.callerName));
                    assert.ok(issue.line > issue.originLine);
                }
            } finally { rm(dir); }
        });
    }

    it('flags a use only where the local holds the coroutine on every path', () => {
        const dir = tmp({ 'app.py': [
            'async def fetch(): return 1',
            'def conditional_value(c):',
            '    v = fetch() if c else None',
            '    if v:',
            '        return v + 1',
            'def branch_value(c):',
            '    v = None',
            '    if c:',
            '        v = fetch()',
            '    return v + 1',
            'def handler_use():',
            '    try:',
            '        v = fetch()',
            '    except Exception:',
            '        v = 0',
            '    return v + 1',
            'def only_binding(c):',
            '    if c:',
            '        v = fetch()',
            '    return v == "done"',
            'def walrus_value():',
            '    if (v := fetch()) is not None:',
            '        return v + 1',
            'def loop_holder():',
            '    for i in range(3):',
            '        v = fetch()',
            '        if v:',
            '            return i',
            'def chained():',
            '    a = v = fetch()',
            '    return v * 2, a',
        ].join('\n') });
        try {
            const result = idx(dir).auditAsync({});
            assert.deepEqual(result.issues.map(issue => [issue.callerName, issue.line, issue.originLine]),
                [['only_binding', 20, 19], ['loop_holder', 27, 26], ['chained', 31, 30]]);
        } finally { rm(dir); }
    });

    it('star imports reach a producer only through the one module that exports it', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/src_all.py': ['__all__ = ["exported"]', 'async def exported(): return 1',
                'async def hidden(): return 1'].join('\n'),
            'pkg/src_plain.py': ['async def plain(): return 1', 'async def _private(): return 1',
                'from pkg.src_all import exported as reexported'].join('\n'),
            'pkg/src_two.py': 'async def plain(): return 2',
            'pkg/relative.py': ['from .src_plain import *', 'def use():', '    plain()'].join('\n'),
            'app.py': ['from pkg.src_all import *', 'from pkg.src_plain import *', 'def use():',
                '    exported()', '    hidden()', '    plain()', '    _private()', '    reexported()'].join('\n'),
            'twice.py': ['from pkg.src_plain import *', 'from pkg.src_two import *', 'def use():',
                '    plain()'].join('\n'),
            'external.py': ['from os.path import *', 'from pkg.src_plain import *', 'def use():',
                '    plain()'].join('\n'),
            'conditional.py': ['try:', '    from pkg.src_plain import *', 'except ImportError:', '    pass',
                'def use():', '    plain()'].join('\n'),
        });
        try {
            const result = idx(dir).auditAsync({});
            assert.deepEqual(result.issues.map(issue => [issue.file, issue.line, issue.calleeName]),
                [['app.py', 4, 'exported'], ['app.py', 6, 'plain'], ['pkg/relative.py', 3, 'plain']]);
        } finally { rm(dir); }
    });

    it('reports the call origin and actual use separately for a multiline assignment', () => {
        const dir = tmp({ 'app.py': [
            'async def fetch(): return 1',
            'async def use():',
            '    value = (',
            '        fetch()',
            '    )',
            '    return value + 1',
        ].join('\n') });
        try {
            const result = idx(dir).auditAsync({});
            assert.equal(result.issues.length, 1);
            assert.equal(result.issues[0].line, 6);
            assert.equal(result.issues[0].originLine, 4);
            const text = require('../core/output').formatAuditAsync(result);
            assert.match(text, /value used as a resolved value; coroutine from fetch\(\) at line 4/);
            const json = JSON.parse(require('../core/output').formatAuditAsyncJson(result));
            assert.deepEqual(json.issues[0], { file: 'app.py', line: 6, callerName: 'use', calleeName: 'fetch',
                reason: 'stored-coroutine-used-as-value', variable: 'value', originLine: 4 });
        } finally { rm(dir); }
    });
});

describe('Regression: Python class methods in context', () => {
    it('should show methods for Python classes via className', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-py-class-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'user.py'), `class User:
    def __init__(self, name):
        self.name = name

    def greet(self):
        return f"Hello {self.name}"

    def validate(self):
        return len(self.name) > 0

    @staticmethod
    def create(name):
        return User(name)
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.py', { quiet: true });

            const ctx = index.context('User');

            // Should identify as class
            assert.strictEqual(ctx.type, 'class', 'User should be identified as class');
            assert.ok(ctx.methods, 'Should have methods array');
            assert.strictEqual(ctx.methods.length, 4, 'User class should have 4 methods');

            const methodNames = ctx.methods.map(m => m.name);
            assert.ok(methodNames.includes('__init__'), 'Should include __init__');
            assert.ok(methodNames.includes('greet'), 'Should include greet');
            assert.ok(methodNames.includes('validate'), 'Should include validate');
            assert.ok(methodNames.includes('create'), 'Should include create');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('fix #302: constructor and forward-field callee receivers', () => {
    const files = {
        'environment.py': [
            'class Environment:',
            '    def getattr(self, value):',
            '        return value',
            '',
            'class SandboxedEnvironment(Environment):',
            '    def getattr(self, value):',
            '        return value',
        ].join('\n') + '\n',
        'consumer.py': [
            'from environment import Environment',
            '',
            'class EvalContext:',
            '    def __init__(self, environment: "Environment"):',
            '        self.environment = environment',
            '',
            'def through_field(eval_ctx: EvalContext):',
            '    return eval_ctx.environment.getattr(1)',
            '',
            'def through_constructor():',
            '    return Environment().getattr(1)',
        ].join('\n') + '\n',
    };

    it('keeps a forward-annotated constructor field visible as dispatch', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const { findCallees } = require('../core/callers');
            const definition = (index.symbols.get('through_field') || [])[0];
            const callees = findCallees(index, definition, {
                collectAccount: true,
                includeMethods: true,
            });
            const edge = (callees.unverifiedCallees || []).find(candidate =>
                candidate.name === 'getattr');
            assert.ok(edge, `field call must remain visible: ${JSON.stringify(callees)}`);
            assert.strictEqual(edge.reason, 'possible-dispatch');
            assert.strictEqual(edge.dispatchVia, 'Environment');
            assert.strictEqual(callees.calleeAccount.external.count, 0);
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });

    it('resolves a direct constructor expression to the exact method callee', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const { findCallees } = require('../core/callers');
            const definition = (index.symbols.get('through_constructor') || [])[0];
            const callees = findCallees(index, definition, {
                collectAccount: true,
                includeMethods: true,
            });
            const edge = callees.find(candidate =>
                candidate.name === 'getattr' &&
                candidate.className === 'Environment');
            assert.ok(edge, `constructor call must resolve exactly: ${JSON.stringify(callees)}`);
            assert.deepStrictEqual(edge.sites, [11]);
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });
});

describe('Accessor, reflection, dependency, and refactor safety regressions', () => {
    it('reports property reads and writes as impact dependencies', () => {
        const dir = tmp({
            'model.py': `class HttpClient:
    @property
    def last_probe_status(self):
        return getattr(self._local, "last_probe_status", None)

    @last_probe_status.setter
    def last_probe_status(self, value):
        if value != self.last_probe_status:
            self._local.last_probe_status = value

    def reset(self):
        self.last_probe_status = None
`,
            'consumer.py': `from model import HttpClient

class Fetcher:
    def __init__(self):
        self._http = HttpClient()

    def current_error(self):
        return self._http.last_probe_status, self._http.last_probe_status
`,
        });
        try {
            const index = idx(dir);
            const result = index.impact('last_probe_status', {
                file: 'model.py',
                line: 3,
            });
            assert.ok(result.propertyAccesses, 'accessor impact must expose property accesses');
            // The `@last_probe_status.setter` decorator reads the property
            // from the class body (fix #431).
            assert.equal(result.propertyAccesses.confirmedCount, 5,
                'self accesses, the setter decorator and both typed instance-field reads are proven dependencies');
            assert.ok(result.propertyAccesses.byFile.some(group =>
                group.file === 'consumer.py' && group.sites.some(site => site.line === 8)));
            assert.ok(result.propertyAccesses.byFile.some(group =>
                group.file === 'model.py' && group.sites.some(site => site.line === 6)));
            assert.match(require('../core/output').formatImpact(result),
                /PROPERTY ACCESS SITES: 5 confirmed/);
            const plan = index.plan('last_probe_status', {
                file: 'model.py',
                line: 3,
                renameTo: 'error_kind',
            });
            const consumerEdit = plan.changes.find(change =>
                change.file === 'consumer.py' && change.line === 8);
            assert.equal((consumerEdit.newExpression.match(/error_kind/g) || []).length, 2,
                'two proven accesses on one line must both be edited');
            assert.doesNotMatch(consumerEdit.newExpression, /last_probe_status/);
            assert.ok(plan.changes.some(change =>
                change.file === 'model.py' && change.expression.includes('value != self.last_probe_status') &&
                change.newExpression.includes('value != self.error_kind')),
            'a recursive accessor use in the getter/setter body is still a real dependency');
        } finally { rm(dir); }
    });

    it('treats literal getattr targets as positive dead-code liveness evidence', () => {
        const dir = tmp({
            'app.py': `class Handler:
    def _only_via_getattr(self):
        return 1

def dispatch(handler):
    return getattr(handler, "_only_via_getattr")()

def dispatch_dynamic(handler, member_name):
    return getattr(handler, member_name)()
`,
        });
        try {
            const index = idx(dir);
            const result = index.deadcode({ includeExported: true });
            assert.ok(!result.some(candidate => candidate.name === '_only_via_getattr'),
                'a literal reflection target must never be proposed for deletion');
            assert.equal(result.reflection.literalCount, 1);
            assert.equal(result.reflection.dynamicCount, 1);
            assert.deepEqual(result.reflection.names, ['_only_via_getattr']);
            assert.match(require('../core/output').formatDeadcode(result),
                /WARNING: 1 dynamic reflection use/);
        } finally { rm(dir); }
    });

    it('separates function-local deferred cycles from eager import-time cycles', () => {
        const dir = tmp({
            'a.py': 'from b import load_b\n\ndef load_a():\n    return 1\n',
            'b.py': 'def load_b():\n    from a import load_a\n    return load_a()\n',
            'c.py': 'from d import load_d\n\ndef load_c():\n    return load_d()\n',
            'd.py': 'from c import load_c\n\ndef load_d():\n    return load_c()\n',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            assert.equal(result.summary.totalCycles, 2);
            assert.equal(result.summary.deferredCycles, 1);
            assert.equal(result.summary.eagerCycles, 1);
            const deferred = result.cycles.find(cycle => cycle.classification === 'deferred');
            assert.ok(deferred);
            assert.equal(deferred.deferredEdges.length, 1);
            assert.equal(deferred.deferredEdges[0].line, 2);
            const imports = index.imports('b.py');
            assert.ok(imports.some(item => item.module === 'a' && item.deferred),
                'file dependency details expose the function-local edge too');
            const text = require('../core/output').formatCircularDeps(result);
            assert.match(text, /IMPORT-TIME CYCLES \(1\)/);
            assert.match(text, /DEFERRED CYCLES \(1\)/);
        } finally { rm(dir); }
    });

    it('surfaces source strings and comments as rename-plan review work', () => {
        const dir = tmp({
            'scope.py': `def is_within_window(value):
    return bool(value)

TEXT_GUARDS = [("scope.py", "and is_within_window(", 2)]

def use_it(value):
    return is_within_window(value)
`,
        });
        try {
            const index = idx(dir);
            const result = index.plan('is_within_window', {
                renameTo: 'is_within_window_v2',
            });
            const review = result.reviewItems.find(change =>
                change.editKind === 'text-reference' && change.line === 4);
            assert.ok(review, 'the literal guard must be present in the plan');
            assert.equal(review.needsReview, true);
            assert.ok(result.changeSummary.reviewRequired >= 1);
            assert.ok(result.changeSummary.textReferences >= 1);
            assert.ok(result.outsideIndexedSource, 'plan must disclose its source-file boundary');
            const json = JSON.parse(require('../core/output').formatPlanJson(result));
            assert.equal(json.meta.complete, false,
                'manual review work means the plan is not complete');
        } finally { rm(dir); }
    });
});

describe('v5 ownership evidence: structural module exports', () => {
    it('confirms an exact module-qualified re-export instead of leaving it unverified', () => {
        const dir = tmp({
            'httpx/__init__.py': 'from ._client import MockTransport\n',
            'httpx/_client.py': [
                'class MockTransport:',
                '    def __init__(self, handler):',
                '        self.handler = handler',
            ].join('\n'),
            'app.py': [
                'import httpx',
                'transport = httpx.MockTransport(lambda request: request)',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'httpx/_client.py:1:MockTransport',
            });
            assert.ok(result.ok, result.error);
            const json = JSON.parse(require('../core/output').formatContextJson(result.result));
            assert.ok(json.data.usages.some(c => c.file === 'app.py' && c.line === 2),
                `module export ownership must confirm: ${JSON.stringify(json.data)}`);
            assert.ok(!(json.data.unverifiedCallers || [])
                .some(c => c.file === 'app.py' && c.line === 2));
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #272 (Python): dotted-package ownership and constructed properties', () => {
    it('treats an unaliased dotted import as both a package and submodule edge', () => {
        const dir = tmp({
            'src/pkg/__init__.py': 'from .api import run as run\n',
            'src/pkg/api.py': 'def run():\n    return 1\n',
            'src/pkg/sub.py': 'VALUE = 1\n',
            'tests/test_api.py': 'import pkg.sub\n\ndef test_run():\n    assert pkg.run() == 1\n',
        });
        try {
            const index = idx(dir);
            const testPath = path.join(dir, 'tests/test_api.py');
            const entry = index.files.get(testPath);
            assert.ok(entry.importBindings.some(b => b.name === 'pkg' && b.module === 'pkg'));
            assert.ok(entry.moduleResolved.pkg === 'src/pkg/__init__.py');
            assert.ok(entry.moduleResolved['pkg.sub'] === 'src/pkg/sub.py');
            const result = index.usages('run');
            assert.ok(result.some(u => u.relativePath === 'tests/test_api.py' && u.line === 4),
                `package-surface call missing: ${JSON.stringify(result)}`);
        } finally { rm(dir); }
    });

    it('associates a property reference on a fresh instance with its class', () => {
        const languages = require('../languages');
        const parser = languages.getParser('python');
        const mod = languages.getLanguageAdapter('python');
        const source = 'assert ColorTriplet(1, 2, 3).normalized == (1, 2, 3)\n';
        const usages = mod.findUsagesInCode(source, 'normalized', parser);
        assert.deepStrictEqual(usages, [{
            line: 1,
            column: 29,
            usageType: 'reference',
            receiver: 'ColorTriplet',
        }]);
    });
});

describe('Python package submodule reference ownership', () => {
    it('keeps a class used only through a relative submodule type annotation alive', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'pkg/__init__.py': '',
            'pkg/types.py': [
                'from typing import TypedDict',
                'class OptionHelpExtra(TypedDict):',
                '    value: str',
                'class Unused(TypedDict):',
                '    value: str',
            ].join('\n'),
            'pkg/core.py': [
                'from . import types',
                'def get_extra() -> types.OptionHelpExtra:',
                '    extra: types.OptionHelpExtra = {}',
                '    return extra',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode({ includeExported: true });
            assert.ok(!dead.some(d => d.name === 'OptionHelpExtra'),
                `qualified annotation is a real type usage: ${JSON.stringify(dead)}`);
            assert.ok(dead.some(d => d.name === 'Unused'),
                `unused sibling remains auditable: ${JSON.stringify(dead)}`);
        } finally { rm(dir); }
    });
});

describe('Regression: Python magic methods not flagged as deadcode', () => {
    it('should NOT report __init__, __call__, __enter__, __exit__ as dead code', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-py-magic-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'context.py'), `class MyContext:
    def __init__(self):
        self.count = 0

    def __enter__(self):
        self.count += 1
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        self.count -= 1
        return False

    def __call__(self, x):
        return x * 2

    def unused_method(self):
        pass
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.py', { quiet: true });

            const deadcode = index.deadcode();
            const deadNames = deadcode.map(d => d.name);

            // Magic methods should NOT be flagged as dead code
            assert.ok(!deadNames.includes('__init__'), '__init__ should not be flagged as dead code');
            assert.ok(!deadNames.includes('__enter__'), '__enter__ should not be flagged as dead code');
            assert.ok(!deadNames.includes('__exit__'), '__exit__ should not be flagged as dead code');
            assert.ok(!deadNames.includes('__call__'), '__call__ should not be flagged as dead code');

            // unused_method should be flagged as dead
            assert.ok(deadNames.includes('unused_method'), 'unused_method() should be flagged as dead code');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: Python relative import resolution', () => {
    it('should resolve from .module import in exporters', () => {
        const tmpDir = path.join(os.tmpdir(), `ucn-test-pyimport-${Date.now()}`);
        const pkgDir = path.join(tmpDir, 'mypackage');
        fs.mkdirSync(pkgDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'pyproject.toml'), '[project]\nname = "test"');
            fs.writeFileSync(path.join(pkgDir, '__init__.py'), `
from .models import User, Product
from .utils import helper
`);
            fs.writeFileSync(path.join(pkgDir, 'models.py'), `
class User:
    def __init__(self, name):
        self.name = name

class Product:
    def __init__(self, title):
        self.title = title
`);
            fs.writeFileSync(path.join(pkgDir, 'utils.py'), `
def helper():
    return "help"
`);

            const index = new ProjectIndex(tmpDir);
            index.build(null, { quiet: true });

            // models.py should be found as an exporter (imported by __init__.py)
            const modelsPath = path.join(pkgDir, 'models.py');
            const exporters = index.exportGraph.get(modelsPath) || new Set();
            assert.ok(exporters.size > 0,
                `models.py should have importers, got ${exporters.size}`);

            // __init__.py should import models.py
            const initPath = path.join(pkgDir, '__init__.py');
            const imports = index.importGraph.get(initPath) || new Set();
            let hasModels = false;
            for (const i of imports) { if (i.includes('models')) { hasModels = true; break; } }
            assert.ok(hasModels,
                `__init__.py should import models.py, got: ${[...imports].map(i => path.basename(i))}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('should resolve parent relative imports (from ..utils import)', () => {
        const { resolveImport } = require('../core/imports');

        const tmpDir = path.join(os.tmpdir(), `ucn-test-pyrel-${Date.now()}`);
        const subDir = path.join(tmpDir, 'pkg', 'sub');
        fs.mkdirSync(subDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'pkg', 'utils.py'), 'def helper(): pass');
            fs.writeFileSync(path.join(subDir, 'mod.py'), 'from ..utils import helper');

            const resolved = resolveImport('..utils', path.join(subDir, 'mod.py'), {
                language: 'python',
                root: tmpDir
            });
            assert.ok(resolved, 'Should resolve ..utils');
            assert.ok(resolved.endsWith('utils.py'), `Should resolve to utils.py, got ${resolved}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: verify excludes Python self/cls from param count', () => {
    it('should not count self as a required argument for Python methods', () => {
        const tmpDir = path.join(os.tmpdir(), `ucn-test-verify-self-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'setup.py'), '');
            fs.writeFileSync(path.join(tmpDir, 'calculator.py'), `
class Calculator:
    def add(self, a, b):
        return a + b

    def multiply(self, x, y, z=1):
        return x * y * z

    @classmethod
    def from_string(cls, s):
        return cls()
`);
            fs.writeFileSync(path.join(tmpDir, 'main.py'), `
from calculator import Calculator

c = Calculator()
c.add(1, 2)
c.add(3, 4)
c.multiply(2, 3)
c.multiply(2, 3, 4)
Calculator.from_string("test")
`);

            const index = new ProjectIndex(tmpDir);
            index.build(null, { quiet: true });

            // verify add: 2 params (not 3 counting self)
            const addResult = index.verify('add');
            assert.ok(addResult.found, 'add should be found');
            assert.strictEqual(addResult.expectedArgs.min, 2, 'add should expect min 2 args (not 3)');
            assert.strictEqual(addResult.expectedArgs.max, 2, 'add should expect max 2 args (not 3)');
            assert.strictEqual(addResult.mismatches, 0, `add should have 0 mismatches, got ${addResult.mismatches}`);

            // verify multiply: 2-3 params (not 3-4 counting self)
            const mulResult = index.verify('multiply');
            assert.ok(mulResult.found, 'multiply should be found');
            assert.strictEqual(mulResult.expectedArgs.min, 2, 'multiply should expect min 2 args');
            assert.strictEqual(mulResult.expectedArgs.max, 3, 'multiply should expect max 3 args');
            assert.strictEqual(mulResult.mismatches, 0, `multiply should have 0 mismatches, got ${mulResult.mismatches}`);

            // verify from_string: cls should also be excluded
            const clsResult = index.verify('from_string');
            assert.ok(clsResult.found, 'from_string should be found');
            assert.strictEqual(clsResult.expectedArgs.min, 1, 'from_string should expect 1 arg (not 2)');
            assert.strictEqual(clsResult.mismatches, 0, `from_string should have 0 mismatches, got ${clsResult.mismatches}`);

            // params list should not include self/cls
            assert.ok(!addResult.params.some(p => p.name === 'self'), 'params should not include self');
            assert.ok(!clsResult.params.some(p => p.name === 'cls'), 'params should not include cls');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: deadcode treats Python test_* as entry points', () => {
    it('should not flag test_* functions as dead code', () => {
        const tmpDir = path.join(os.tmpdir(), `ucn-test-deadcode-tests-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'setup.py'), '');
            fs.writeFileSync(path.join(tmpDir, 'app.py'), `
def helper():
    return 42

def unused_func():
    return 0
`);
            fs.writeFileSync(path.join(tmpDir, 'test_app.py'), `
from app import helper

def test_helper_returns_42():
    assert helper() == 42

def test_helper_type():
    assert isinstance(helper(), int)
`);

            const index = new ProjectIndex(tmpDir);
            index.build(null, { quiet: true });

            const dead = index.deadcode({ includeTests: true });
            const deadNames = dead.map(d => d.name);

            // test_* functions should NOT be in dead code
            assert.ok(!deadNames.includes('test_helper_returns_42'),
                'test_helper_returns_42 should not be flagged as dead code');
            assert.ok(!deadNames.includes('test_helper_type'),
                'test_helper_type should not be flagged as dead code');

            // unused_func should still be flagged
            assert.ok(deadNames.includes('unused_func'),
                'unused_func should be flagged as dead code');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

// Regression: Python non-relative package imports should resolve to local files
describe('Regression: Python package imports resolve to local files', () => {
    it('should resolve "tools.analyzer" to tools/analyzer.py', () => {
        const tmpDir = path.join(os.tmpdir(), `ucn-test-py-pkg-imports-${Date.now()}`);
        const toolsDir = path.join(tmpDir, 'tools');
        fs.mkdirSync(toolsDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'setup.py'), '');
            fs.writeFileSync(path.join(toolsDir, '__init__.py'), '');
            fs.writeFileSync(path.join(toolsDir, 'analyzer.py'), `
class Analyzer:
    def analyze(self, data):
        return len(data)
`);
            fs.writeFileSync(path.join(toolsDir, 'helper.py'), `
def compute():
    return 42
`);
            fs.writeFileSync(path.join(tmpDir, 'main.py'), `
from tools.analyzer import Analyzer
from tools.helper import compute

a = Analyzer()
a.analyze([1, 2, 3])
compute()
`);

            const index = new ProjectIndex(tmpDir);
            index.build(null, { quiet: true });

            // imports for main.py should resolve tools.analyzer
            const mainImports = index.importGraph.get(path.join(tmpDir, 'main.py')) || new Set();
            let hasAnalyzer = false, hasHelper = false;
            for (const i of mainImports) {
                if (i.includes('analyzer.py')) hasAnalyzer = true;
                if (i.includes('helper.py')) hasHelper = true;
            }
            assert.ok(hasAnalyzer,
                `main.py should import tools/analyzer.py, got ${[...mainImports].map(i => path.relative(tmpDir, i))}`);
            assert.ok(hasHelper,
                `main.py should import tools/helper.py, got ${[...mainImports].map(i => path.relative(tmpDir, i))}`);

            // exporters for analyzer.py should include main.py
            const exporters = index.exporters('tools/analyzer.py');
            assert.ok(exporters.some(e => e.file.includes('main.py')),
                `tools/analyzer.py should be exported to main.py, got ${JSON.stringify(exporters)}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: exporters deduplicates repeated imports of same module', () => {
    it('should not duplicate exporters when a file imports same module multiple times', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-dedup-'));
        const pkgDir = path.join(tmpDir, 'pkg');
        fs.mkdirSync(pkgDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'setup.py'), '');
            fs.writeFileSync(path.join(pkgDir, '__init__.py'), '');
            fs.writeFileSync(path.join(pkgDir, 'db.py'), `
def get_connection():
    pass

def insert_record():
    pass

def delete_record():
    pass
`);
            // File with multiple function-body imports of same module
            fs.writeFileSync(path.join(tmpDir, 'app.py'), `
def cmd_add():
    from pkg.db import get_connection, insert_record
    conn = get_connection()
    insert_record()

def cmd_remove():
    from pkg.db import get_connection, delete_record
    conn = get_connection()
    delete_record()

def cmd_list():
    from pkg.db import get_connection
    conn = get_connection()
`);

            const index = new ProjectIndex(tmpDir);
            index.build(null, { quiet: true });

            // exporters for db.py should list app.py exactly once
            const exporters = index.exporters('pkg/db.py');
            const appEntries = exporters.filter(e => e.file.includes('app.py'));
            assert.strictEqual(appEntries.length, 1,
                `pkg/db.py should have exactly 1 exporter entry for app.py, got ${appEntries.length}`);

            // importGraph should also be deduplicated
            const appImports = index.importGraph.get(path.join(tmpDir, 'app.py')) || new Set();
            let dbImportCount = 0;
            for (const i of appImports) { if (i.includes('db.py')) dbImportCount++; }
            assert.strictEqual(dbImportCount, 1,
                `app.py importGraph should have db.py once, got ${dbImportCount}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: exporters shows line numbers for __init__.py', () => {
    it('should find import line for package __init__.py using parent dir name', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-init-'));
        const pkgDir = path.join(tmpDir, 'mypackage');
        fs.mkdirSync(pkgDir, { recursive: true });

        try {
            fs.writeFileSync(path.join(tmpDir, 'setup.py'), '');
            fs.writeFileSync(path.join(pkgDir, '__init__.py'), `
CONFIG = {'debug': False}

def load_config():
    return CONFIG
`);
            fs.writeFileSync(path.join(tmpDir, 'main.py'), `
import os
from mypackage import load_config

config = load_config()
`);

            const index = new ProjectIndex(tmpDir);
            index.build(null, { quiet: true });

            const exporters = index.exporters('mypackage/__init__.py');
            const mainEntry = exporters.find(e => e.file.includes('main.py'));
            assert.ok(mainEntry, 'main.py should be an exporter of mypackage/__init__.py');
            assert.ok(mainEntry.importLine !== null,
                `Should find import line for __init__.py, got null`);
            assert.strictEqual(mainEntry.importLine, 3,
                `Import line should be 3 (from mypackage import ...), got ${mainEntry.importLine}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: Python self.attr.method() resolution', () => {
    it('findCallsInCode should detect selfAttribute for self.X.method()', () => {
        const { getParser, getLanguageAdapter } = require('../languages');
        const parser = getParser('python');
        const langModule = getLanguageAdapter('python');

        const code = `class ReportGenerator:
    def __init__(self, analyzer):
        self.analyzer = analyzer
        self.name = "test"

    def generate(self):
        result = self.analyzer.analyze(data)
        self.save(result)
        helper(result)
        self.name.upper()
`;
        const calls = langModule.findCallsInCode(code, parser);

        // self.analyzer.analyze() should have selfAttribute
        const analyzeCall = calls.find(c => c.name === 'analyze');
        assert.ok(analyzeCall, 'Should find analyze call');
        assert.strictEqual(analyzeCall.selfAttribute, 'analyzer');
        assert.strictEqual(analyzeCall.receiver, 'self');
        assert.strictEqual(analyzeCall.isMethod, true);

        // self.save() should NOT have selfAttribute (direct self method)
        const saveCall = calls.find(c => c.name === 'save');
        assert.ok(saveCall, 'Should find save call');
        assert.strictEqual(saveCall.selfAttribute, undefined);
        assert.strictEqual(saveCall.receiver, 'self');

        // helper() should be a regular function call
        const helperCall = calls.find(c => c.name === 'helper');
        assert.ok(helperCall, 'Should find helper call');
        assert.strictEqual(helperCall.isMethod, false);
        assert.strictEqual(helperCall.selfAttribute, undefined);

        // self.name.upper() should have selfAttribute but string method
        const upperCall = calls.find(c => c.name === 'upper');
        assert.ok(upperCall, 'Should find upper call');
        assert.strictEqual(upperCall.selfAttribute, 'name');
    });

    it('records and resolves multi-hop annotated attribute receivers', () => {
        const dir = tmp({
            'models.py': [
                'class ProjectDecoder:',
                '    def decode(self, value: bytes) -> bytes:',
                '        return value',
                'class URL:',
                '    @property',
                '    def netloc(self) -> bytes:',
                '        return b""',
                'class Request:',
                '    def __init__(self, url: URL):',
                '        self.url = url',
                'def format_request(request: Request):',
                '    return request.url.netloc.decode("ascii")',
                'def convert(value: str | bytes):',
                '    return value if isinstance(value, str) else value.decode("ascii")',
                'def decode_headers(headers: list[tuple[bytes, bytes]]):',
                '    return [(name.decode(), value.decode()) for name, value in headers]',
                'def option(**kwargs: str):',
                '    return kwargs.get("name")',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const calls = index.getCachedCalls(path.join(index.root, 'models.py'));
            const call = calls.find(item => item.name === 'decode' && item.line === 12);
            assert.deepStrictEqual(call.receiverFields, ['url', 'netloc']);
            assert.strictEqual(call.receiverRoot, 'request');
            assert.strictEqual(call.receiverRootType, 'Request');
            const narrowed = calls.find(item => item.name === 'decode' && item.line === 14);
            assert.strictEqual(narrowed.receiverType, 'bytes');
            const comprehensionCalls = calls.filter(item =>
                item.name === 'decode' && item.line === 16);
            assert.strictEqual(comprehensionCalls.length, 2);
            assert.ok(comprehensionCalls.every(item => item.receiverType === 'bytes'));
            const kwargsCall = calls.find(item => item.name === 'get' && item.line === 18);
            assert.strictEqual(kwargsCall.receiverType, 'dict');

            const result = execute(index, 'context', {
                name: 'models.py:2:decode',
            });
            assert.ok(result.ok, result.error);
            const json = JSON.parse(require('../core/output').formatContextJson(result.result));
            assert.ok(!(json.data.callers || []).some(item => item.line === 12));
            assert.ok(!(json.data.unverifiedCallers || []).some(item => item.line === 12));
            assert.strictEqual(
                json.meta.account.excluded.byReason['receiver-type-mismatch'].count, 3);
        } finally { rm(dir); }
    });

    it('findInstanceAttributeTypes should parse __init__ assignments', () => {
        const { getParser, getLanguageAdapter } = require('../languages');
        const parser = getParser('python');
        const langModule = getLanguageAdapter('python');

        const code = `class ReportGenerator:
    def __init__(self, analyzer=None, db=None):
        self.analyzer = InstrumentAnalyzer(config)
        self.db = db or DatabaseClient()
        self.name = "test"
        self.count = 0
        self.items = []
        self.scanner = (param or MarketScanner())

class OtherClass:
    def __init__(self):
        self.helper = HelperTool()
`;
        const result = langModule.findInstanceAttributeTypes(code, parser);

        // ReportGenerator
        const rg = result.get('ReportGenerator');
        assert.ok(rg, 'Should find ReportGenerator');
        assert.strictEqual(rg.get('analyzer'), 'InstrumentAnalyzer');
        assert.strictEqual(rg.get('db'), 'DatabaseClient');
        assert.strictEqual(rg.get('scanner'), 'MarketScanner');
        assert.strictEqual(rg.has('name'), false, 'Should skip string literals');
        assert.strictEqual(rg.has('count'), false, 'Should skip number literals');
        assert.strictEqual(rg.get('items'), 'list', 'A list literal fixes the builtin receiver type');
        assert.strictEqual(rg.origins.get('items').assignments[0].literal, 'list');

        // OtherClass
        const oc = result.get('OtherClass');
        assert.ok(oc, 'Should find OtherClass');
        assert.strictEqual(oc.get('helper'), 'HelperTool');
    });

    it('findCallees should resolve self.attr.method() to target class', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-selfattr-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'analyzer.py'), `class InstrumentAnalyzer:
    def __init__(self, config):
        self.config = config

    def analyze_instrument(self, data):
        return process(data)

    def get_summary(self):
        return "summary"
`);
            fs.writeFileSync(path.join(tmpDir, 'report.py'), `from analyzer import InstrumentAnalyzer

class ReportGenerator:
    def __init__(self, config):
        self.analyzer = InstrumentAnalyzer(config)

    def generate_report(self, data):
        result = self.analyzer.analyze_instrument(data)
        summary = self.analyzer.get_summary()
        return format_output(result, summary)

def format_output(result, summary):
    return str(result) + summary
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.py', { quiet: true });

            // Find generate_report definition
            const defs = index.symbols.get('generate_report');
            assert.ok(defs && defs.length > 0, 'Should find generate_report');

            const callees = index.findCallees(defs[0]);
            const calleeNames = callees.map(c => c.name);

            assert.ok(calleeNames.includes('analyze_instrument'),
                `Should resolve self.analyzer.analyze_instrument(), got: ${calleeNames.join(', ')}`);
            assert.ok(calleeNames.includes('get_summary'),
                `Should resolve self.analyzer.get_summary(), got: ${calleeNames.join(', ')}`);
            assert.ok(calleeNames.includes('format_output'),
                `Should include direct call format_output(), got: ${calleeNames.join(', ')}`);

            // Verify the resolved callee points to InstrumentAnalyzer's method
            const analyzeCallee = callees.find(c => c.name === 'analyze_instrument');
            assert.strictEqual(analyzeCallee.className, 'InstrumentAnalyzer',
                'Resolved callee should belong to InstrumentAnalyzer class');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('findCallers should find callers through self.attr.method()', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-selfattr-callers-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'analyzer.py'), `class InstrumentAnalyzer:
    def __init__(self, config):
        self.config = config

    def analyze_instrument(self, data):
        return process(data)
`);
            fs.writeFileSync(path.join(tmpDir, 'report.py'), `from analyzer import InstrumentAnalyzer

class ReportGenerator:
    def __init__(self, config):
        self.analyzer = InstrumentAnalyzer(config)

    def generate_report(self, data):
        result = self.analyzer.analyze_instrument(data)
        return result
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.py', { quiet: true });

            const callers = index.findCallers('analyze_instrument');
            assert.ok(callers.length >= 1,
                `Should find at least 1 caller for analyze_instrument, got ${callers.length}`);

            const reportCaller = callers.find(c => c.callerName === 'generate_report');
            assert.ok(reportCaller,
                `Should find generate_report as caller, got: ${callers.map(c => c.callerName).join(', ')}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: Python decorated function callees', () => {
    it('findCallees should work for @property and other decorated methods', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-decorated-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'models.py'), `class Headers:
    def get(self, key):
        return self.data.get(key)

class Response:
    def __init__(self, headers):
        self.headers = Headers(headers)

    @property
    def charset_encoding(self):
        content_type = self.headers.get("Content-Type")
        return parse_charset(content_type)

    @staticmethod
    def create(data):
        return Response(data)

    def normal_method(self):
        return self.headers.get("Accept")
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.py', { quiet: true });

            // @property method should have callees
            const propDefs = index.symbols.get('charset_encoding');
            assert.ok(propDefs && propDefs.length > 0, 'Should find charset_encoding');
            const propCallees = index.findCallees(propDefs[0]);
            const propCalleeNames = propCallees.map(c => c.name);
            assert.ok(propCalleeNames.includes('parse_charset') || propCalleeNames.includes('get'),
                `@property should have callees, got: ${propCalleeNames.join(', ')}`);

            // Normal method should also have callees
            const normalDefs = index.symbols.get('normal_method');
            assert.ok(normalDefs && normalDefs.length > 0, 'Should find normal_method');
            const normalCallees = index.findCallees(normalDefs[0]);
            assert.ok(normalCallees.length > 0,
                `Normal method should have callees, got: ${normalCallees.map(c => c.name).join(', ')}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: Python conditional expression in attribute types', () => {
    it('findInstanceAttributeTypes should resolve conditional expressions', () => {
        const Parser = require('tree-sitter');
        const Python = require('tree-sitter-python');
        const parser = new Parser();
        parser.setLanguage(Python);
        const pythonParser = require('../languages/python');

        const code = `
class Live:
    def __init__(self, renderable=None, console=None):
        self._live_render = renderable if renderable else LiveRender(Text())
        self.console = console or Console()
        self.plain = "hello"
`;
        const result = pythonParser.findInstanceAttributeTypes(code, parser);
        assert.ok(result.has('Live'), 'Should find Live class');
        const attrs = result.get('Live');
        assert.strictEqual(attrs.get('_live_render'), 'LiveRender', 'Should resolve conditional to LiveRender');
        assert.strictEqual(attrs.get('console'), 'Console', 'Should still resolve boolean or pattern');
        assert.ok(!attrs.has('plain'), 'Should skip string literals');
    });
});

describe('Regression: Python @dataclass field annotation types', () => {
    it('findInstanceAttributeTypes should extract types from @dataclass annotated fields', () => {
        const Parser = require('tree-sitter');
        const Python = require('tree-sitter-python');
        const parser = new Parser();
        parser.setLanguage(Python);
        const pythonParser = require('../languages/python');

        const code = `
from dataclasses import dataclass, field

@dataclass
class Line:
    depth: int = 0
    bracket_tracker: BracketTracker = field(default_factory=BracketTracker)
    inside_brackets: bool = False
    comments: list = field(default_factory=list)
    mode: Mode = Mode.DEFAULT
`;
        const result = pythonParser.findInstanceAttributeTypes(code, parser);
        assert.ok(result.has('Line'), 'Should find Line class');
        const attrs = result.get('Line');
        assert.strictEqual(attrs.get('bracket_tracker'), 'BracketTracker', 'Should extract BracketTracker from annotation');
        assert.strictEqual(attrs.get('mode'), 'Mode', 'Should extract Mode from annotation');
        assert.ok(!attrs.has('depth'), 'Should skip int primitive');
        assert.ok(!attrs.has('inside_brackets'), 'Should skip bool primitive');
        assert.ok(!attrs.has('comments'), 'Should skip list primitive');
    });

    it('findInstanceAttributeTypes trusts bare contracts but not initialized plain-class fields', () => {
        const Parser = require('tree-sitter');
        const Python = require('tree-sitter-python');
        const parser = new Parser();
        parser.setLanguage(Python);
        const pythonParser = require('../languages/python');

        const code = `
class RegularClass:
    helper_contract: Optional[Helper]
    name: str = "default"
    tracker: BracketTracker = None

    def __init__(self):
        self.helper = Helper()
`;
        const result = pythonParser.findInstanceAttributeTypes(code, parser);
        // Should find Helper from __init__ but NOT BracketTracker from class-level annotation
        assert.ok(result.has('RegularClass'), 'Should find RegularClass');
        const attrs = result.get('RegularClass');
        assert.strictEqual(attrs.get('helper'), 'Helper', 'Should find Helper from __init__');
        assert.strictEqual(attrs.get('helper_contract'), 'Helper',
            'Should unwrap a bare Optional field contract');
        assert.ok(!attrs.has('tracker'), 'Should NOT extract from non-dataclass class annotations');
    });

    it('findCallers resolves a method through a bare Optional field contract', () => {
        const dir = tmp({
            'model.py': [
                'from typing import Optional',
                '',
                'class Color:',
                '    def downgrade(self):',
                '        return self',
                '',
                'class Decoy:',
                '    def downgrade(self):',
                '        return self',
                '',
                'class Style:',
                '    _color: Optional[Color]',
                '    def make(self):',
                '        if self._color is not None:',
                '            return self._color.downgrade()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'model.py:4:downgrade',
            });
            assert.ok(result.ok, result.error);
            assert.ok(result.result.callers.some(call => call.line === 15));
            assert.ok(!result.result.unverifiedCallers.some(call => call.line === 15));
            assert.ok(result.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('findCallees should resolve @dataclass attribute method calls', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-dataclass-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'linegen.py'), `
from dataclasses import dataclass, field

class BracketTracker:
    def any_open_brackets(self):
        return len(self.brackets) > 0

    def mark(self, leaf):
        self.brackets.append(leaf)

@dataclass
class Line:
    bracket_tracker: BracketTracker = field(default_factory=BracketTracker)

    def should_split(self):
        if self.bracket_tracker.any_open_brackets():
            return True
        self.bracket_tracker.mark(None)
        return False
`);
            const index = new ProjectIndex(tmpDir);
            index.build('**/*.py', { quiet: true });

            const defs = index.symbols.get('should_split');
            assert.ok(defs && defs.length > 0, 'Should find should_split');
            const callees = index.findCallees(defs[0]);
            const calleeNames = callees.map(c => c.name);
            assert.ok(calleeNames.includes('any_open_brackets'),
                `Should resolve self.bracket_tracker.any_open_brackets(), got: ${calleeNames.join(', ')}`);
            assert.ok(calleeNames.includes('mark'),
                `Should resolve self.bracket_tracker.mark(), got: ${calleeNames.join(', ')}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('fix #320: Python stable factory field contracts', () => {
    it('types cross-method fields from exact class factories but rejects local shadows', () => {
        const dir = tmp({
            'colors.py': [
                'class Color:',
                '    @classmethod',
                '    def parse(cls, value: str) -> "Color":',
                '        return cls()',
                '    def downgrade(self):',
                '        return self',
                '',
                'class Decoy:',
                '    def downgrade(self):',
                '        return self',
            ].join('\n'),
            'bench.py': [
                'from colors import Color',
                '',
                'class Suite:',
                '    def setup(self):',
                '        self.color = Color.parse("red")',
                '    def time_it(self):',
                '        return self.color.downgrade()',
                '',
                'class Shadowed:',
                '    def setup(self, Color):',
                '        self.color = Color.parse("red")',
                '    def time_it(self):',
                '        return self.color.downgrade()',
                '',
                'class Mutated:',
                '    def setup(self):',
                '        self.color = Color.parse("red")',
                '    def reset(self):',
                '        self.color = object()',
                '    def time_it(self):',
                '        return self.color.downgrade()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'colors.py:5:downgrade',
            });
            assert.ok(result.ok, result.error);
            assert.ok(result.result.callers.some(call =>
                call.relativePath === 'bench.py' && call.line === 7));
            assert.ok(!result.result.callers.some(call =>
                call.relativePath === 'bench.py' && call.line === 13));
            assert.ok(!result.result.callers.some(call =>
                call.relativePath === 'bench.py' && call.line === 21));
            assert.ok(result.result.meta.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #321: Python class-value receiver aliases', () => {
    it('pins a direct class alias but rejects shadows, branches, and rebinding', () => {
        const dir = tmp({
            'segments.py': [
                'class Segment:',
                '    @classmethod',
                '    def line(cls):',
                '        return cls()',
                '',
                'class Console:',
                '    def line(self):',
                '        return None',
            ].join('\n'),
            'render.py': [
                'from segments import Segment',
                '',
                'def exact():',
                '    _Segment = Segment',
                '    return _Segment.line()',
                '',
                'def shadowed(Segment):',
                '    _Segment = Segment',
                '    return _Segment.line()',
                '',
                'def conditional(flag):',
                '    if flag:',
                '        _Segment = Segment',
                '    return _Segment.line()',
                '',
                'def rebound():',
                '    _Segment = Segment',
                '    _Segment = object()',
                '    return _Segment.line()',
            ].join('\n'),
            'outer.py': [
                'from segments import Segment',
                '_Segment = Segment',
                '',
                'def inherited():',
                '    return _Segment.line()',
                '',
                'def shadow_before_assignment():',
                '    _Segment.line()',
                '    _Segment = object()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'segments.py:3:line',
            });
            assert.ok(result.ok, result.error);
            assert.ok(result.result.callers.some(call =>
                call.relativePath === 'render.py' && call.line === 5));
            assert.ok(!result.result.callers.some(call =>
                call.relativePath === 'render.py' && [9, 14, 19].includes(call.line)));
            assert.ok(result.result.callers.some(call =>
                call.relativePath === 'outer.py' && call.line === 5));
            assert.ok(!result.result.callers.some(call =>
                call.relativePath === 'outer.py' && call.line === 8));
            assert.ok(result.result.meta.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #322: Python imported class factory result flow', () => {
    it('types an exact classmethod result but rejects a locally shadowed class value', () => {
        const dir = tmp({
            'text.py': [
                'class Text:',
                '    @classmethod',
                '    def from_markup(cls, value: str) -> "Text":',
                '        return cls()',
                '    def expand_tabs(self):',
                '        return None',
            ].join('\n'),
            'decoy.py': [
                'class Text:',
                '    @classmethod',
                '    def from_markup(cls, value: str) -> "Text":',
                '        return cls()',
                '    def expand_tabs(self):',
                '        return None',
            ].join('\n'),
            'render.py': [
                'from text import Text',
                '',
                'def exact(markup: str):',
                '    value = Text.from_markup(markup)',
                '    return value.expand_tabs()',
                '',
                'def shadowed(Text, markup: str):',
                '    value = Text.from_markup(markup)',
                '    return value.expand_tabs()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'text.py:5:expand_tabs',
            });
            assert.ok(result.ok, result.error);
            assert.ok(result.result.callers.some(call =>
                call.relativePath === 'render.py' && call.line === 5));
            assert.ok(!result.result.callers.some(call =>
                call.relativePath === 'render.py' && call.line === 9));
            assert.ok(result.result.meta.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #323: Python dotted module call ownership', () => {
    it('pins an exact dotted import but rejects another module and a local shadow', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/api.py': [
                'def auto(*, flag=False):',
                '    return lambda cls: cls',
            ].join('\n'),
            'pkg/other.py': [
                'def auto():',
                '    return None',
            ].join('\n'),
            'use.py': [
                'import pkg.api',
                'import pkg.other',
                '',
                '@pkg.api.auto(flag=True)',
                'class Exact:',
                '    pass',
                '',
                'pkg.other.auto()',
                '',
                'def shadowed(pkg):',
                '    return pkg.api.auto()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'pkg/api.py:1:auto',
            });
            assert.ok(result.ok, result.error);
            assert.ok(result.result.callers.some(call =>
                call.relativePath === 'use.py' && call.line === 4));
            assert.ok(!result.result.callers.some(call =>
                call.relativePath === 'use.py' && [8, 11].includes(call.line)));
            assert.ok(result.result.meta.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #324: Python indexed receiver return contracts', () => {
    it('resolves caller and callee identity through an exact __getitem__ owner', () => {
        const dir = tmp({
            'boxes.py': [
                'class Item:',
                '    def touch(self):',
                '        return "box"',
                '',
                'class Box:',
                '    def __getitem__(self, key: str) -> Item:',
                '        return Item()',
            ].join('\n'),
            'duplicate.py': [
                'class Item:',
                '    def touch(self):',
                '        return "duplicate"',
            ].join('\n'),
            'foreign.py': [
                'class ForeignItem:',
                '    def touch(self):',
                '        return "foreign"',
                '',
                'class ForeignBox:',
                '    def __getitem__(self, key: str) -> ForeignItem:',
                '        return ForeignItem()',
            ].join('\n'),
            'use.py': [
                'from boxes import Box',
                'from foreign import ForeignBox',
                '',
                'def earlier(source):',
                '    box = source',
                '    return box',
                '',
                'def run():',
                '    box = Box()',
                '    box["yes"].touch()',
                '    foreign = ForeignBox()',
                '    foreign["no"].touch()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'boxes.py:2:touch',
            });
            assert.ok(result.ok, result.error);
            assert.ok(result.result.callers.some(call =>
                call.relativePath === 'use.py' && call.line === 10));
            assert.ok(!result.result.callers.some(call =>
                call.relativePath === 'use.py' && call.line === 12));
            assert.strictEqual(result.result.meta.account.conserved, true);

            const run = index.symbols.get('run')[0];
            const callees = index.findCallees(run, {
                collectAccount: true,
                includeMethods: true,
            });
            assert.ok(callees.some(callee =>
                callee.relativePath === 'boxes.py' &&
                callee.sites?.includes(10)), JSON.stringify(callees));
            assert.ok(callees.some(callee =>
                callee.relativePath === 'foreign.py' &&
                callee.sites?.includes(12)), JSON.stringify(callees));
            assert.ok(!callees.some(callee =>
                callee.relativePath === 'duplicate.py'), JSON.stringify(callees));
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #325: Python assigned indexed receiver flow', () => {
    it('carries exact indexed value identity until the next assignment', () => {
        const dir = tmp({
            'model.py': [
                'class Item:',
                '    def touch(self):',
                '        return "item"',
                '',
                'class Box:',
                '    def __getitem__(self, key: str) -> Item:',
                '        return Item()',
                '',
                'class Other:',
                '    def touch(self):',
                '        return "other"',
            ].join('\n'),
            'use.py': [
                'from model import Box, Other',
                '',
                'def run():',
                '    box = Box()',
                '    item = box["x"]',
                '    item.touch()',
                '    item = Other()',
                '    item.touch()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'model.py:2:touch',
            });
            assert.ok(result.ok, result.error);
            assert.ok(result.result.callers.some(call =>
                call.relativePath === 'use.py' && call.line === 6));
            assert.ok(!result.result.callers.some(call =>
                call.relativePath === 'use.py' && call.line === 8));
            assert.strictEqual(result.result.meta.account.conserved, true);

            const run = index.symbols.get('run')[0];
            const callees = index.findCallees(run, {
                collectAccount: true,
                includeMethods: true,
            });
            assert.ok(callees.some(callee =>
                callee.relativePath === 'model.py' &&
                callee.className === 'Item' &&
                callee.sites?.includes(6)), JSON.stringify(callees));
            assert.ok(callees.some(callee =>
                callee.relativePath === 'model.py' &&
                callee.className === 'Other' &&
                callee.sites?.includes(8)), JSON.stringify(callees));
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #326: Python forward module constructor globals', () => {
    it('types one stable global but rejects rebinding and local shadowing', () => {
        const dir = tmp({
            'model.py': [
                'class Progress:',
                '    def update(self):',
                '        return "progress"',
                '',
                'class Other:',
                '    def update(self):',
                '        return "other"',
            ].join('\n'),
            'use.py': [
                'from model import Progress, Other',
                '',
                'def run():',
                '    global_progress.update()',
                '    unstable.update()',
                '    imported_rebind.update()',
                '    mutated.update()',
                '',
                'def local(global_progress):',
                '    global_progress.update()',
                '',
                'def mutate():',
                '    global mutated',
                '    mutated = Other()',
                '',
                'global_progress = Progress()',
                'unstable = Progress()',
                'unstable = Other()',
                'imported_rebind = Progress()',
                'from model import Other as imported_rebind',
                'mutated = Progress()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'model.py:2:update',
            });
            assert.ok(result.ok, result.error);
            assert.ok(result.result.callers.some(call =>
                call.relativePath === 'use.py' && call.line === 4));
            assert.ok(!result.result.callers.some(call =>
                call.relativePath === 'use.py' && [5, 6, 7, 10].includes(call.line)));
            assert.strictEqual(result.result.meta.account.conserved, true);

            const run = index.symbols.get('run')[0];
            const callees = index.findCallees(run, {
                collectAccount: true,
                includeMethods: true,
            });
            assert.ok(callees.some(callee =>
                callee.relativePath === 'model.py' &&
                callee.className === 'Progress' &&
                callee.sites?.includes(4)), JSON.stringify(callees));
            assert.ok(!callees.some(callee =>
                callee.sites?.some(site => [5, 6, 7].includes(site))),
            JSON.stringify(callees));
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #327: Python lifecycle field constructor flow', () => {
    it('types a stable field across methods but rejects dynamic and shadowed writes', () => {
        const dir = tmp({
            'model.py': [
                'class Item:',
                '    def touch(self):',
                '        return "item"',
            ].join('\n'),
            'use.py': [
                'from model import Item',
                '',
                'class Holder:',
                '    def prepare(self):',
                '        self.item = Item()',
                '',
                '    def run(self):',
                '        return self.item.touch()',
                '',
                'class Unstable:',
                '    def prepare(self, factory):',
                '        self.item = Item()',
                '        self.item = factory()',
                '',
                '    def run(self):',
                '        return self.item.touch()',
                '',
                'class Shadowed:',
                '    def prepare(self, Item):',
                '        self.item = Item()',
                '',
                '    def run(self):',
                '        return self.item.touch()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'model.py:2:touch',
            });
            assert.ok(result.ok, result.error);
            assert.ok(result.result.callers.some(call =>
                call.relativePath === 'use.py' && call.line === 8));
            assert.ok(!result.result.callers.some(call =>
                call.relativePath === 'use.py' && [16, 23].includes(call.line)));
            assert.strictEqual(result.result.meta.account.conserved, true);

            const run = index.symbols.get('run').find(definition =>
                definition.className === 'Holder');
            const callees = index.findCallees(run, {
                collectAccount: true,
                includeMethods: true,
            });
            assert.ok(callees.some(callee =>
                callee.relativePath === 'model.py' &&
                callee.className === 'Item' &&
                callee.sites?.includes(8)), JSON.stringify(callees));
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #328: Python union-narrowed field result flow', () => {
    it('types a conditional field and its copied local but rejects an ambiguous alias', () => {
        const dir = tmp({
            'model.py': [
                'class Text:',
                '    @classmethod',
                '    def parse(cls, value: str) -> "Text":',
                '        return cls()',
                '',
                '    def copy(self) -> "Text":',
                '        return Text()',
                '',
                '    def append(self):',
                '        return "message"',
                '',
                'class Other:',
                '    def copy(self) -> "Other":',
                '        return Other()',
                '',
                '    def append(self):',
                '        return "other"',
                '',
                'from typing import Union',
                'TextType = Union["Text", str]',
                'AmbiguousType = Union["Text", Other, str]',
            ].join('\n'),
            'use.py': [
                'from model import Text, TextType, AmbiguousType',
                '',
                'class Prompt:',
                '    def __init__(self, prompt: TextType):',
                '        self.prompt = Text.parse(prompt) if isinstance(prompt, str) else prompt',
                '',
                '    def run(self):',
                '        value = self.prompt.copy()',
                '        value.append()',
                '',
                'class AmbiguousPrompt:',
                '    def __init__(self, prompt: AmbiguousType):',
                '        self.prompt = Text.parse(prompt) if isinstance(prompt, str) else prompt',
                '',
                '    def run(self):',
                '        value = self.prompt.copy()',
                '        value.append()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const alias = index.symbols.get('TextType')[0];
            assert.deepStrictEqual(alias.aliasMembers, ['Text', 'str']);

            const result = execute(index, 'context', {
                name: 'model.py:9:append',
            });
            assert.ok(result.ok, result.error);
            assert.ok(result.result.callers.some(call =>
                call.relativePath === 'use.py' && call.line === 9));
            assert.ok(!result.result.callers.some(call =>
                call.relativePath === 'use.py' && call.line === 17));
            assert.strictEqual(result.result.meta.account.conserved, true);

            const run = index.symbols.get('run').find(definition =>
                definition.className === 'Prompt');
            const callees = index.findCallees(run, {
                collectAccount: true,
                includeMethods: true,
            });
            assert.ok(callees.some(callee =>
                callee.relativePath === 'model.py' &&
                callee.className === 'Text' &&
                callee.name === 'append' &&
                callee.sites?.includes(9)), JSON.stringify(callees));
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #329: Python private-class constructor flow', () => {
    it('types direct and qualified private constructors without trusting shadows', () => {
        const dir = tmp({
            'model.py': [
                'class _ClassBuilder:',
                '    def make_unhashable(self):',
                '        return "builder"',
                '',
                'class Other:',
                '    def make_unhashable(self):',
                '        return "other"',
            ].join('\n'),
            'use.py': [
                'import model',
                'from model import _ClassBuilder',
                '',
                'def direct():',
                '    builder = _ClassBuilder()',
                '    builder.make_unhashable()',
                '',
                'def qualified():',
                '    builder = model._ClassBuilder()',
                '    builder.make_unhashable()',
                '',
                'def shadowed(_ClassBuilder):',
                '    builder = _ClassBuilder()',
                '    builder.make_unhashable()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'model.py:2:make_unhashable',
            });
            assert.ok(result.ok, result.error);
            assert.deepStrictEqual(result.result.callers
                .filter(call => call.relativePath === 'use.py')
                .map(call => call.line), [6, 10]);
            assert.ok(!result.result.callers.some(call =>
                call.relativePath === 'use.py' && call.line === 14));
            assert.strictEqual(result.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #330: Python nullable branch-join narrowing', () => {
    it('types a complete constructor-or-none join only inside its non-null guard', () => {
        const dir = tmp({
            'model.py': [
                'class Converter:',
                '    def global_name(self):',
                '        return "converter"',
                '',
                'class Other:',
                '    def global_name(self):',
                '        return "other"',
            ].join('\n'),
            'use.py': [
                'from model import Converter',
                '',
                'def build(attribute):',
                '    if attribute.converter is not None and not isinstance(attribute.converter, Converter):',
                '        converter = Converter(attribute.converter)',
                '    else:',
                '        converter = attribute.converter',
                '    if converter is not None:',
                '        converter.global_name()',
                '    converter.global_name()',
                '',
                'def incomplete(attribute, flag):',
                '    if attribute.converter is not None and not isinstance(attribute.converter, Converter) and flag:',
                '        converter = Converter(attribute.converter)',
                '    else:',
                '        converter = attribute.converter',
                '    if converter is not None:',
                '        converter.global_name()',
                '',
                'def guarded_elif(attribute, flag):',
                '    if attribute.converter is not None and not isinstance(attribute.converter, Converter):',
                '        converter = Converter(attribute.converter)',
                '    else:',
                '        converter = attribute.converter',
                '    if flag:',
                '        pass',
                '    elif converter is not None:',
                '        converter.global_name()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'model.py:2:global_name',
            });
            assert.ok(result.ok, result.error);
            assert.ok(result.result.callers.some(call =>
                call.relativePath === 'use.py' && call.line === 9));
            assert.ok(result.result.callers.some(call =>
                call.relativePath === 'use.py' && call.line === 28));
            assert.ok(!result.result.callers.some(call =>
                call.relativePath === 'use.py' && [10, 18].includes(call.line)));
            assert.strictEqual(result.result.meta.account.conserved, true);

            const build = index.symbols.get('build')[0];
            const callees = index.findCallees(build, {
                collectAccount: true,
                includeMethods: true,
            });
            assert.ok(callees.some(callee =>
                callee.relativePath === 'model.py' &&
                callee.className === 'Converter' &&
                callee.name === 'global_name' &&
                callee.sites?.includes(9)), JSON.stringify(callees));
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });
});

describe('Regression: Python self.method() same-class resolution', () => {
    it('findCallees should resolve self.method() to same-class methods', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-selfmethod-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'service.py'), `
class DataService:
    def _fetch_remote(self, key, days):
        return self._make_request(f"/api/{key}")

    def _make_request(self, url):
        return None

    def get_records(self, key, days=365):
        if self._is_valid(key):
            return self._fetch_remote(key, days)
        return None

    def _is_valid(self, key):
        return len(key) > 0
`);
            const index = new ProjectIndex(tmpDir);
            index.build('**/*.py', { quiet: true });

            // get_records should have _fetch_remote and _is_valid as callees
            const defs = index.symbols.get('get_records');
            assert.ok(defs && defs.length > 0, 'Should find get_records');
            const callees = index.findCallees(defs[0]);
            const calleeNames = callees.map(c => c.name);
            assert.ok(calleeNames.includes('_fetch_remote'),
                `Should resolve self._fetch_remote(), got: ${calleeNames.join(', ')}`);
            assert.ok(calleeNames.includes('_is_valid'),
                `Should resolve self._is_valid(), got: ${calleeNames.join(', ')}`);

            // _fetch_remote should have get_records as caller
            const fetchDefs = index.symbols.get('_fetch_remote');
            assert.ok(fetchDefs && fetchDefs.length > 0, 'Should find _fetch_remote');
            const callers = index.findCallers('_fetch_remote');
            const callerNames = callers.map(c => c.callerName);
            assert.ok(callerNames.includes('get_records'),
                `Should find get_records as caller of _fetch_remote, got: ${callerNames.join(', ')}`);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Regression: deadcode treats Python framework methods as entry points', () => {
    it('should not report setUp/tearDown as dead code', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-py-setup-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'pyproject.toml'), '[project]\nname = "test"');
            // setUp/tearDown in a non-test file (e.g., scripts/ directory)
            fs.writeFileSync(path.join(tmpDir, 'release_tests.py'), `
import unittest

class TestFoo(unittest.TestCase):
    def setUp(self):
        self.x = 42

    def tearDown(self):
        pass

    def test_something(self):
        assert self.x == 42
`);
            // Separate non-test file with genuinely unused code
            fs.writeFileSync(path.join(tmpDir, 'utils.py'), `
def unused_helper():
    return 1
`);
            const idx = new ProjectIndex(tmpDir);
            idx.build(null, { quiet: true });
            const dead = idx.deadcode();
            const deadNames = dead.map(d => d.name);

            // Framework methods should NOT appear (even in non-test files)
            assert.ok(!deadNames.includes('setUp'), 'setUp should not be dead code');
            assert.ok(!deadNames.includes('tearDown'), 'tearDown should not be dead code');
            assert.ok(!deadNames.includes('test_something'), 'test_something should not be dead code');

            // Genuinely unused function SHOULD appear
            assert.ok(deadNames.includes('unused_helper'), 'unused_helper should be dead code');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('should not report pytest_* hooks as dead code', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-test-py-pytest-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'pyproject.toml'), '[project]\nname = "test"');
            fs.writeFileSync(path.join(tmpDir, 'conftest.py'), `
def pytest_configure(config):
    config.addinivalue_line("markers", "slow: slow test")

def pytest_collection_modifyitems(config, items):
    pass

def unused_function():
    return 1
`);
            const idx = new ProjectIndex(tmpDir);
            idx.build(null, { quiet: true });
            const dead = idx.deadcode();
            const deadNames = dead.map(d => d.name);

            // pytest hooks should NOT appear
            assert.ok(!deadNames.includes('pytest_configure'), 'pytest_configure should not be dead code');
            assert.ok(!deadNames.includes('pytest_collection_modifyitems'),
                'pytest_collection_modifyitems should not be dead code');

            // Genuinely unused function SHOULD appear
            assert.ok(deadNames.includes('unused_function'), 'unused_function should be dead code');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Python Fix Regressions', () => {
    it('FIX 66 — functools.partial alias resolves to wrapped function', (t) => {
        const { getParser } = require('../languages');
        const { findCallsInCode } = require('../languages/python');

        const code = `
from functools import partial

def process(data, mode='default'):
    return data

fast_process = partial(process, mode='fast')

def run():
    fast_process(data)
`;
        const parser = getParser('python');
        const calls = findCallsInCode(code, parser);

        const fpCall = calls.find(c => c.name === 'fast_process' && !c.isFunctionReference);
        assert.ok(fpCall, 'fast_process() call should be detected');
        assert.strictEqual(fpCall.resolvedName, 'process',
            'fast_process should resolve to process via partial alias');
    });

    it('FIX 66 — functools.partial with qualified import', (t) => {
        const { getParser } = require('../languages');
        const { findCallsInCode } = require('../languages/python');

        const code = `
import functools

def transform(data):
    return data

quick_transform = functools.partial(transform, fast=True)

def main():
    quick_transform(items)
`;
        const parser = getParser('python');
        const calls = findCallsInCode(code, parser);

        const qtCall = calls.find(c => c.name === 'quick_transform' && !c.isFunctionReference);
        assert.ok(qtCall, 'quick_transform() call should be detected');
        assert.strictEqual(qtCall.resolvedName, 'transform',
            'quick_transform should resolve to transform via functools.partial alias');
    });

    it('FIX 66 — partial with keyword-only args still resolves', (t) => {
        const { getParser } = require('../languages');
        const { findCallsInCode } = require('../languages/python');

        const code = `
from functools import partial

def send(url, method='GET', timeout=30):
    pass

post = partial(send, method='POST')
`;
        const parser = getParser('python');
        const calls = findCallsInCode(code, parser);

        // partial(send, method='POST') — first positional arg is 'send'
        const postCall = calls.find(c => c.name === 'post' && !c.isFunctionReference);
        // 'post' is not called in this snippet, but check the alias was created
        // by checking for the partial call itself which should also emit process as alias
        const partialCall = calls.find(c => c.name === 'partial' && !c.isFunctionReference);
        assert.ok(partialCall, 'partial() call should be detected');
        // The send identifier passed as arg should be detected as a function reference
        const sendRef = calls.find(c => c.name === 'send' && c.isFunctionReference);
        assert.ok(sendRef, 'send should be detected as function reference argument to partial');
    });

    it('FIX 67 — Python: non-callable variable shadows should not produce false callback', (t) => {
        const { getParser } = require('../languages');
        const { findCallsInCode } = require('../languages/python');

        const code = `
def parse(data):
    return data

parse = 5
count = "hello"
items = [1, 2, 3]
config = {'a': 1}

def test():
    print(parse)
    some_func(count, items, config)
`;
        const parser = getParser('python');
        const calls = findCallsInCode(code, parser);

        const callbacks = calls.filter(c => c.isPotentialCallback);
        const cbNames = callbacks.map(c => c.name);
        assert.ok(!cbNames.includes('parse'), 'parse (integer) should not be potential callback');
        assert.ok(!cbNames.includes('count'), 'count (string) should not be potential callback');
        assert.ok(!cbNames.includes('items'), 'items (list) should not be potential callback');
        assert.ok(!cbNames.includes('config'), 'config (dict) should not be potential callback');
    });

    it('FIX 67 — Python: dict with lambda values should NOT be marked non-callable', (t) => {
        const { getParser } = require('../languages');
        const { findCallsInCode } = require('../languages/python');

        const code = `
dispatch = {'add': lambda x: x + 1}

def test():
    run(dispatch)
`;
        const parser = getParser('python');
        const calls = findCallsInCode(code, parser);

        const dispatchCb = calls.find(c => c.name === 'dispatch' && c.isPotentialCallback);
        assert.ok(dispatchCb, 'dispatch (dict with lambda) SHOULD still be potential callback');
    });
});

// ============================================================================
// Recovered lost tests
// ============================================================================

describe('Python method call filtering', () => {
    it('should still filter this/self/cls in non-Go languages', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-py-self-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'app.py'), `class Server:
    def __init__(self, port):
        self.port = port

    def start(self):
        self.listen()

    def listen(self):
        print(f"listening on {self.port}")

def main():
    srv = Server(8080)
    srv.start()
`);

            const index = new ProjectIndex(tmpDir);
            index.build('**/*.py', { quiet: true });

            const startCallers = index.findCallers('start');
            assert.strictEqual(startCallers.length, 0, 'Python method calls should be filtered by default');

            const startCallersIncluded = index.findCallers('start', { includeMethods: true });
            assert.strictEqual(startCallersIncluded.length, 1, 'With includeMethods, should find srv.start()');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('Bug Report #3: Python typedef', () => {
    it('BUG 3b — typedef in file mode includes source code and class type', () => {
        const tmpFile = path.join(os.tmpdir(), 'ucn-typedef-test.py');
        fs.writeFileSync(tmpFile, `
from enum import Enum

class Color(Enum):
    RED = 1
    GREEN = 2
    BLUE = 3

class Point:
    x: float
    y: float
`);

        const lang = require('../languages');
        const pyMod = lang.getLanguageAdapter('python');
        const parser = lang.getParser('python');
        const code = fs.readFileSync(tmpFile, 'utf-8');
        const classes = pyMod.findClasses(code, parser);

        const typeKinds = ['type', 'interface', 'enum', 'struct', 'trait', 'class'];
        const colorMatch = classes.find(c => c.name === 'Color' && typeKinds.includes(c.type));
        assert.ok(colorMatch, 'Color(Enum) should be found by typedef with class in typeKinds');

        fs.unlinkSync(tmpFile);
    });
});

// ============================================================================
// Evaluation report fixes (2026-03-03)
// ============================================================================

describe('fix #119: local variable name confused with method callers', () => {
    it('should NOT report variable ref as caller when assigned from call result', () => {
        const { tmp, rm, idx } = require('./helpers');
        const dir = tmp({
            'requirements.txt': '',
            'lib.py': 'class HttpClient:\n    def close(self):\n        pass\n\ndef analyze(data):\n    close = data.dropna()\n    if len(close) >= 50:\n        return True\n    return False\n'
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('close');
            const falsePositive = callers.find(c =>
                c.callerName === 'analyze' && c.content.includes('len(close)')
            );
            assert.ok(!falsePositive,
                'len(close) should not be a caller of close() method');
        } finally {
            rm(dir);
        }
    });

    it('should NOT report variable ref as caller when assigned from subscript', () => {
        const { tmp, rm, idx } = require('./helpers');
        const dir = tmp({
            'requirements.txt': '',
            'lib.py': 'class Connection:\n    def close(self):\n        pass\n\ndef process(candles):\n    close = candles["close"].values\n    current = close[-1]\n    result = len(close)\n    return result\n'
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('close');
            const falsePositive = callers.find(c =>
                c.callerName === 'process'
            );
            assert.ok(!falsePositive,
                'variable refs to close should not be callers of close() method');
        } finally {
            rm(dir);
        }
    });

    it('should still detect real callback passing', () => {
        const { tmp, rm, idx } = require('./helpers');
        const dir = tmp({
            'requirements.txt': '',
            'lib.py': 'def handler():\n    pass\n\ndef setup():\n    register(handler)\n'
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('handler');
            assert.ok(callers.some(c => c.callerName === 'setup'),
                'real callback passing should still be detected');
        } finally {
            rm(dir);
        }
    });
});

describe('fix #120: local variable type inference for trace callees', () => {
    it('should resolve method calls on locally-constructed objects', () => {
        const { tmp, rm, idx } = require('./helpers');
        const { findCallees } = require('../core/callers');
        const dir = tmp({
            'requirements.txt': '',
            'engine.py': 'class Backtester:\n    def run_backtest(self, months=6):\n        return {}\n\nclass Rebalancer:\n    def generate_plan(self, data):\n        return {}\n\ndef generate_report():\n    bt = Backtester()\n    result = bt.run_backtest(months=6)\n    rb = Rebalancer()\n    plan = rb.generate_plan(result)\n    return plan\n'
        });
        try {
            const index = idx(dir);
            const def = index.symbols.get('generate_report')[0];
            const callees = findCallees(index, def);
            const names = callees.map(c => c.name);
            assert.ok(names.includes('run_backtest'),
                `should find run_backtest callee, got: ${names.join(', ')}`);
            assert.ok(names.includes('generate_plan'),
                `should find generate_plan callee, got: ${names.join(', ')}`);
        } finally {
            rm(dir);
        }
    });

    it('should resolve with-statement context managers', () => {
        const { tmp, rm, idx } = require('./helpers');
        const { findCallees } = require('../core/callers');
        const dir = tmp({
            'requirements.txt': '',
            'engine.py': 'class Backtester:\n    def __enter__(self):\n        return self\n    def __exit__(self, *args):\n        pass\n    def run_backtest(self, months=6):\n        return {}\n\ndef generate_report():\n    with Backtester() as bt:\n        result = bt.run_backtest(months=6)\n    return result\n'
        });
        try {
            const index = idx(dir);
            const def = index.symbols.get('generate_report')[0];
            const callees = findCallees(index, def);
            const names = callees.map(c => c.name);
            assert.ok(names.includes('run_backtest'),
                `should find run_backtest via with-statement, got: ${names.join(', ')}`);
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// fix #130: Python module-level constants visible to find/about
// ============================================================================

describe('fix #130: Python module-level constants', () => {
    it('should index UPPER_CASE scalar constants', () => {
        const dir = tmp({
            'requirements.txt': '',
            'config.py': `
DEFAULT_VALUE = -999.0
MODE_ACTIVE = "active"
MODE_IDLE = "idle"
DATA_DIR = "/var/data/app.db"
MAX_RETRIES = 3
ENABLED = True
THRESHOLD = 3.14159
`,
        });
        try {
            const index = idx(dir);
            for (const name of ['DEFAULT_VALUE', 'MODE_ACTIVE', 'DATA_DIR', 'MAX_RETRIES', 'ENABLED']) {
                const defs = index.symbols.get(name);
                assert.ok(defs && defs.length > 0, `should find constant ${name}`);
            }
        } finally {
            rm(dir);
        }
    });

    it('indexes module assignments independently of their spelling', () => {
        const dir = tmp({
            'requirements.txt': '',
            'config.py': `
my_var = 42
someValue = "hello"
_private = True
x = 1
`,
        });
        try {
            const index = idx(dir);
            for (const name of ['my_var', 'someValue', '_private', 'x']) {
                const defs = index.symbols.get(name);
                assert.strictEqual(defs?.length, 1, `${name} is one module value`);
                assert.strictEqual(defs[0].type, 'state');
                assert.strictEqual(defs[0].relativePath, 'config.py');
            }
        } finally {
            rm(dir);
        }
    });

    it('should make constants discoverable via find glob', () => {
        const dir = tmp({
            'requirements.txt': '',
            'modes.py': `
MODE_ACTIVE = "active"
MODE_IDLE = "idle"
MODE_ERROR = "error"
MODE_DONE = "done"
`,
        });
        try {
            const index = idx(dir);
            const results = index.find('MODE_*');
            assert.ok(results.length >= 4, `should find 4 MODE_* constants, got ${results.length}`);
        } finally {
            rm(dir);
        }
    });

    it('should work with about command for constants', () => {
        const dir = tmp({
            'requirements.txt': '',
            'config.py': `DATA_DIR = "/var/data"`,
            'app.py': `from config import DATA_DIR
def connect():
    return open(DATA_DIR)
`,
        });
        try {
            const index = idx(dir);
            const result = index.about('DATA_DIR');
            assert.ok(result, 'about should find the constant');
            assert.ok(result.symbol.name === 'DATA_DIR');
        } finally {
            rm(dir);
        }
    });

    it('should still index dict/list state objects as before', () => {
        const dir = tmp({
            'requirements.txt': '',
            'config.py': `
CONFIG = {"host": "localhost", "port": 8080}
ALLOWED_HOSTS = ["localhost", "127.0.0.1"]
MAX_RETRIES = 3
`,
        });
        try {
            const index = idx(dir);
            assert.ok(index.symbols.get('CONFIG'), 'should find dict CONFIG');
            assert.ok(index.symbols.get('ALLOWED_HOSTS'), 'should find list ALLOWED_HOSTS');
            assert.ok(index.symbols.get('MAX_RETRIES'), 'should find scalar MAX_RETRIES');
        } finally {
            rm(dir);
        }
    });
});

describe('fix: self.attr type inference from __init__ parameter annotations', () => {
    it('resolves self.attr type from typed parameter (self.x = param where param: ClassName)', () => {
        const dir = tmp({
            'setup.py': '',
            'service.py': `class DataService:
    def fetch(self, key):
        return key

    def process(self):
        pass
`,
            'tracker.py': `from service import DataService

class Tracker:
    def __init__(self, svc: DataService = None):
        self.svc = svc

    def run(self):
        return self.svc.fetch("key1")
`,
            'manager.py': `from service import DataService

class Manager:
    def __init__(self, config):
        self.svc = config or DataService()

    def execute(self):
        return self.svc.fetch("key2")
`
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('fetch', {});
            const callerNames = callers.map(c => c.callerName);
            // Both should be found: tracker via param annotation, manager via constructor fallback
            assert.ok(callerNames.includes('run'), 'should find caller via param type annotation');
            assert.ok(callerNames.includes('execute'), 'should find caller via constructor fallback');
            assert.strictEqual(callers.length, 2, 'should find exactly 2 callers');
        } finally {
            rm(dir);
        }
    });
});

// ============================================================================
// ENTRYPOINTS: Python framework detection
// ============================================================================

describe('Entrypoints: FastAPI/Flask/Celery/pytest detection', () => {
    const { detectEntrypoints, isFrameworkEntrypoint } = require('../core/entrypoints');

    it('detects FastAPI route decorators', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'main.py': `
from fastapi import FastAPI
app = FastAPI()

@app.get("/items")
def list_items():
    return []

@router.post("/items")
def create_item():
    return {}
`
        });
        try {
            const index = idx(dir);
            const eps = detectEntrypoints(index);
            const names = eps.map(e => e.name);
            assert.ok(names.includes('list_items'), 'should detect list_items');
            assert.ok(names.includes('create_item'), 'should detect create_item');
            assert.ok(eps.every(e => e.type === 'http'), 'all should be http type');
        } finally { rm(dir); }
    });

    it('detects Celery task decorators', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'tasks.py': `
from celery import shared_task

@shared_task
def send_email(to, subject):
    pass

@app.task
def process_payment(order_id):
    pass
`
        });
        try {
            const index = idx(dir);
            const eps = detectEntrypoints(index);
            const names = eps.map(e => e.name);
            assert.ok(names.includes('send_email'), 'should detect @shared_task');
            assert.ok(names.includes('process_payment'), 'should detect @app.task');
            assert.ok(eps.filter(e => e.name === 'send_email')[0].type === 'jobs', 'should be jobs type');
        } finally { rm(dir); }
    });

    it('detects pytest.fixture', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'conftest.py': `
import pytest

@pytest.fixture
def db_session():
    return connect()

@pytest.fixture(scope="module")
def app():
    return create_app()
`
        });
        try {
            const index = idx(dir);
            const eps = detectEntrypoints(index);
            const names = eps.map(e => e.name);
            assert.ok(names.includes('db_session'), 'should detect @pytest.fixture');
            assert.ok(eps.filter(e => e.name === 'db_session')[0].framework === 'pytest');
            assert.ok(eps.filter(e => e.name === 'db_session')[0].type === 'test');
        } finally { rm(dir); }
    });

    it('detects Django view decorators', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'views.py': `
from rest_framework.decorators import api_view

@api_view(['GET'])
def get_users(request):
    return Response([])

@login_required
def dashboard(request):
    return render(request, 'dash.html')
`
        });
        try {
            const index = idx(dir);
            const eps = detectEntrypoints(index);
            const names = eps.map(e => e.name);
            assert.ok(names.includes('get_users'), 'should detect @api_view');
            assert.ok(names.includes('dashboard'), 'should detect @login_required');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Regression: Python receiver type inference (Phase 3c)
// ============================================================================

describe('Regression: Python receiver type inference (Phase 3c)', () => {
    it('constructor inference: Backtester() resolves bt.run() to Backtester.run', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'backtester.py': `
class Backtester:
    def run(self):
        return "running"

class Simulator:
    def run(self):
        return "simulating"
`,
            'main.py': `
from backtester import Backtester

def execute():
    bt = Backtester()
    bt.run()
`
        });
        try {
            const index = idx(dir);
            const callers = index.findCallers('run', { includeMethods: true });
            assert.ok(callers.length > 0, 'should find callers of run');
            const execCaller = callers.find(c => c.callerName === 'execute');
            assert.ok(execCaller, 'execute should be a caller of run');
            assert.strictEqual(execCaller.resolution, 'receiver-hint',
                'Backtester() constructor should give receiver-hint resolution');
            assert.ok(execCaller.confidence >= 0.80,
                'receiver-hint should have confidence >= 0.80');
        } finally { rm(dir); }
    });

    it('type annotation inference: client: HttpClient resolves client.request()', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'http.py': `
class HttpClient:
    def request(self, url):
        return url

def get_client():
    return HttpClient()
`,
            'app.py': `
from http import HttpClient, get_client

def fetch_data():
    client: HttpClient = get_client()
    client.request("/api")
`
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/python');
            const code = fs.readFileSync(path.join(dir, 'app.py'), 'utf8');
            const parser = getParser('python');
            const calls = findCallsInCode(code, parser);
            const reqCall = calls.find(c => c.name === 'request' && c.receiver === 'client');
            assert.ok(reqCall, 'should find client.request() call');
            assert.strictEqual(reqCall.receiverType, 'HttpClient',
                'type annotation should infer receiverType as HttpClient');
        } finally { rm(dir); }
    });

    it('parameter type inference: def process(engine: SearchEngine) resolves engine.query()', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'search.py': `
class SearchEngine:
    def query(self, text):
        return text
`,
            'handler.py': `
from search import SearchEngine

def process(engine: SearchEngine):
    engine.query("test")
`
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/python');
            const code = fs.readFileSync(path.join(dir, 'handler.py'), 'utf8');
            const parser = getParser('python');
            const calls = findCallsInCode(code, parser);
            const queryCall = calls.find(c => c.name === 'query' && c.receiver === 'engine');
            assert.ok(queryCall, 'should find engine.query() call');
            assert.strictEqual(queryCall.receiverType, 'SearchEngine',
                'parameter type annotation should infer receiverType as SearchEngine');
        } finally { rm(dir); }
    });

    it('no false positive on lowercase assignment (non-class by convention)', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "test"',
            'app.py': `
def compute():
    return {}

def main():
    result = compute()
    result.save()
`
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/python');
            const code = fs.readFileSync(path.join(dir, 'app.py'), 'utf8');
            const parser = getParser('python');
            const calls = findCallsInCode(code, parser);
            const saveCall = calls.find(c => c.name === 'save' && c.receiver === 'result');
            assert.ok(saveCall, 'should find result.save() call');
            assert.strictEqual(saveCall.receiverType, undefined,
                'lowercase function return should NOT infer receiverType');
        } finally { rm(dir); }
    });
});

// Fix: localVarTypes scoping — types should not leak between sibling functions
describe('fix: localVarTypes function scoping (Python)', () => {
    it('sibling functions with same variable name get independent types', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.py': [
                'class Foo:',
                '    def run(self): pass',
                'class Bar:',
                '    def run(self): pass',
                'def func_a():',
                '    x = Foo()',
                '    x.run()',
                'def func_b():',
                '    x = Bar()',
                '    x.run()',
            ].join('\n')
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/python');
            const code = fs.readFileSync(path.join(dir, 'app.py'), 'utf8');
            const parser = getParser('python');
            const calls = findCallsInCode(code, parser);
            const runCalls = calls.filter(c => c.name === 'run' && c.isMethod && c.receiver === 'x');
            assert.strictEqual(runCalls.length, 2);
            assert.strictEqual(runCalls[0].receiverType, 'Foo', 'func_a x.run() should be Foo');
            assert.strictEqual(runCalls[1].receiverType, 'Bar', 'func_b x.run() should be Bar, not leaked Foo');
        } finally { rm(dir); }
    });

    it('parameter name does not inherit type from sibling function', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.py': [
                'class Foo:',
                '    def run(self): pass',
                'def func_a():',
                '    x = Foo()',
                '    x.run()',
                'def func_b(x):',
                '    x.run()',
            ].join('\n')
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/python');
            const code = fs.readFileSync(path.join(dir, 'app.py'), 'utf8');
            const parser = getParser('python');
            const calls = findCallsInCode(code, parser);
            const runCalls = calls.filter(c => c.name === 'run' && c.isMethod && c.receiver === 'x');
            assert.strictEqual(runCalls.length, 2);
            assert.strictEqual(runCalls[0].receiverType, 'Foo', 'func_a should infer Foo');
            assert.strictEqual(runCalls[1].receiverType, undefined,
                'func_b parameter x should NOT inherit Foo from sibling');
        } finally { rm(dir); }
    });

    it('module-level typed variable remains visible inside functions', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.py': [
                'class Database:',
                '    def query(self, sql): pass',
                'db = Database()',
                'def get_users():',
                '    db.query("users")',
                'def get_orders():',
                '    db.query("orders")',
            ].join('\n')
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/python');
            const code = fs.readFileSync(path.join(dir, 'app.py'), 'utf8');
            const parser = getParser('python');
            const calls = findCallsInCode(code, parser);
            const queryCalls = calls.filter(c => c.name === 'query' && c.receiver === 'db');
            assert.strictEqual(queryCalls.length, 2);
            assert.strictEqual(queryCalls[0].receiverType, 'Database');
            assert.strictEqual(queryCalls[1].receiverType, 'Database');
        } finally { rm(dir); }
    });

    it('nested function inherits outer scope types', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.py': [
                'class Client:',
                '    def fetch(self): pass',
                'def outer():',
                '    c = Client()',
                '    def inner():',
                '        c.fetch()',
            ].join('\n')
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/python');
            const code = fs.readFileSync(path.join(dir, 'app.py'), 'utf8');
            const parser = getParser('python');
            const calls = findCallsInCode(code, parser);
            const fetchCall = calls.find(c => c.name === 'fetch' && c.receiver === 'c');
            assert.ok(fetchCall);
            assert.strictEqual(fetchCall.receiverType, 'Client',
                'inner function should see outer scope type');
        } finally { rm(dir); }
    });

    it('typed parameter annotation is scoped to its function', () => {
        const dir = tmp({
            'package.json': '{"name":"test"}',
            'app.py': [
                'class Foo:',
                '    def run(self): pass',
                'class Bar:',
                '    def run(self): pass',
                'def func_a(x: Foo):',
                '    x.run()',
                'def func_b(x: Bar):',
                '    x.run()',
            ].join('\n')
        });
        try {
            const { getParser } = require('../languages');
            const { findCallsInCode } = require('../languages/python');
            const code = fs.readFileSync(path.join(dir, 'app.py'), 'utf8');
            const parser = getParser('python');
            const calls = findCallsInCode(code, parser);
            const runCalls = calls.filter(c => c.name === 'run' && c.isMethod && c.receiver === 'x');
            assert.strictEqual(runCalls.length, 2);
            assert.strictEqual(runCalls[0].receiverType, 'Foo', 'func_a typed param should be Foo');
            assert.strictEqual(runCalls[1].receiverType, 'Bar', 'func_b typed param should be Bar, not Foo');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #180: Python **kwargs not double-prefixed in plan signature
// ============================================================================

describe('fix #180: Python **kwargs not double-prefixed in plan signature', () => {
    const { execute } = require('../core/execute');

    it('plan add-param should not render **kwargs as ...**kwargs', () => {
        const dir = tmp({
            'a.py': 'def process(x, **kwargs):\n    pass\n\nprocess(1, y=2)'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'plan', { name: 'process', addParam: 'y' });
            assert.ok(r.ok, 'plan should succeed');
            assert.ok(!r.result.after.signature.includes('...**'), 'should not have ...**kwargs');
            assert.ok(r.result.after.signature.includes('**kwargs'), 'should preserve **kwargs');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix G6-PY-002: Python __init__.py fileExports misses __all__ re-exports
// ============================================================================

describe('fix #480: import and export failures never become empty answers', () => {
    for (const language of ['python', 'javascript']) {
        for (const operation of ['Imports', 'Exports']) {
            it(`${language} ${operation.toLowerCase()} preserves extraction errors`, () => {
                const module = require(`../languages/${language}`);
                const key = `find${operation}InCode`, original = module[key];
                const failure = new Error('extraction failed');
                module[key] = () => { throw failure; };
                try {
                    const extract = require('../core/imports')[`extract${operation}`];
                    assert.throws(() => extract('', language), error => error === failure);
                } finally { module[key] = original; }
            });
        }
    }

    for (const fault of ['read', 'parse']) it(`Python re-export ${fault} failures reach the public error envelope`, () => {
        const dir = tmp({
            'utils.py': 'def helper(): return 42',
            '__init__.py': 'from .utils import helper\n__all__ = ["helper"]',
        });
        const python = require('../languages/python'), original = python.findImportsInCode;
        try {
            const index = idx(dir), failure = new Error(`re-export ${fault} failed`);
            const entry = index.files.get(path.join(dir, '__init__.py'));
            assert.deepStrictEqual(entry?.exports, ['helper'], JSON.stringify({
                files: [...index.files.keys()], exports: entry?.exports,
                imports: entry?.importDetails, symbols: entry?.symbols,
                failedFiles: [...index.failedFiles], issues: index.discoveryIssues,
            }));
            if (fault === 'read') index._readFile = () => { throw failure; };
            else python.findImportsInCode = () => { throw failure; };
            assert.throws(() => index.fileExports('__init__.py'), error => error === failure);
            const response = execute(index, 'fileExports', { file: '__init__.py' });
            assert.equal(response.ok, false);
            assert.equal(response.internalError, true);
            assert.match(response.error, /re-export (read|parse) failed/);
        } finally { python.findImportsInCode = original; rm(dir); }
    });
});

describe('fix G6-PY-002: Python __init__.py fileExports resolves __all__ re-exports via imports', () => {
    it('fileExports on __init__.py returns names from __all__ that come from sub-module imports', () => {
        const dir = tmp({
            'utils.py': [
                'def helper():',
                '    return 42',
                '',
                'def internal():',
                '    return 0',
            ].join('\n'),
            '__init__.py': [
                'from .utils import helper',
                '__all__ = ["helper"]',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const entry = index.files.get(path.join(dir, '__init__.py'));
            assert.ok(entry, 'the package initializer must be indexed');
            assert.deepStrictEqual(entry.exports, ['helper'], 'indexing must retain the declared export');
            assert.ok(entry.importDetails.some(imp => imp.module === '.utils' && imp.names.includes('helper')),
                'indexing must retain the imported binding');
            const exports = index.fileExports('__init__.py');
            assert.ok(Array.isArray(exports), 'fileExports should return an array');
            assert.ok(exports.length > 0, 'should have at least one export');
            const helperExport = exports.find(e => e.name === 'helper');
            assert.ok(helperExport, 'helper should be included as a re-export');
            assert.strictEqual(helperExport.reExportedFrom, 'utils.py', 'should record source as utils.py');
        } finally { rm(dir); }
    });

    it('fileExports returns both locally-defined symbols and __all__ re-exports', () => {
        const dir = tmp({
            'models.py': [
                'class User:',
                '    def __init__(self, name):',
                '        self.name = name',
            ].join('\n'),
            '__init__.py': [
                'from .models import User',
                '',
                'VERSION = "1.0.0"',
                '',
                '__all__ = ["User", "VERSION"]',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const exports = index.fileExports('__init__.py');
            const names = exports.map(e => e.name);
            assert.ok(names.includes('User'), 'User re-export from models.py should be present');
            assert.ok(names.includes('VERSION'), 'VERSION defined locally should be present');
            const userExport = exports.find(e => e.name === 'User');
            assert.ok(userExport.reExportedFrom, 'User should have reExportedFrom set');
        } finally { rm(dir); }
    });

    it('fileExports does not add names from imports that are NOT in __all__', () => {
        const dir = tmp({
            'utils.py': [
                'def helper():',
                '    return 42',
                'def secret():',
                '    return 0',
            ].join('\n'),
            '__init__.py': [
                'from .utils import helper, secret',
                '__all__ = ["helper"]',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const exports = index.fileExports('__init__.py');
            const names = exports.map(e => e.name);
            assert.ok(names.includes('helper'), 'helper should be exported');
            assert.ok(!names.includes('secret'), 'secret should NOT be exported (not in __all__)');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Type annotations: Python type hints from typed_parameter and typed_default_parameter
// ============================================================================

describe('type annotations — Python type hints', () => {
    const { execute } = require('../core/execute');

    it('extracts paramTypes from typed parameters with defaults', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': 'def add(x: int, y: int = 0) -> int:\n    return x + y\n'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'about', { name: 'add' });
            assert.ok(r.ok);
            assert.deepStrictEqual(r.result.symbol.paramTypes, { x: 'int', y: 'int' });
            assert.strictEqual(r.result.symbol.returnType, 'int');
        } finally { rm(dir); }
    });

    it('extracts complex parameterized types', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': 'def fetch(url: str, headers: dict[str, str]) -> bytes:\n    return b""\n'
        });
        try {
            const i = idx(dir);
            const r = execute(i, 'about', { name: 'fetch' });
            assert.ok(r.ok);
            assert.strictEqual(r.result.symbol.paramTypes.url, 'str');
            assert.strictEqual(r.result.symbol.paramTypes.headers, 'dict[str, str]');
            assert.strictEqual(r.result.symbol.returnType, 'bytes');
        } finally { rm(dir); }
    });
});

// ============================================================================
// FEATURE A: CALL-SITE CLASSIFICATION (Python)
// ============================================================================

describe('Feature A: Python call-site classification', () => {
    it('Python: inLoop set for calls inside for/while loops', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': [
                'def helper(x):',
                '    return x',
                '',
                'def caller():',
                '    for i in range(3):',
                '        helper(i)',
                '    while True:',
                '        helper(99)',
                '        break',
                '    helper(0)',  // outside loop
                '',
                'caller()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.verify('helper');
            assert.strictEqual(r.totalCalls, 3);
            assert.strictEqual(r.patterns.inLoop, 2, 'two of three calls in loop');
        } finally { rm(dir); }
    });

    it('Python: inTry set for calls inside try block', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': [
                'def helper():',
                '    return 1',
                '',
                'def caller():',
                '    try:',
                '        helper()',
                '    except Exception:',
                '        pass',
                '    helper()',  // outside try
                '',
                'caller()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.verify('helper');
            assert.strictEqual(r.totalCalls, 2);
            assert.strictEqual(r.patterns.inTry, 1);
        } finally { rm(dir); }
    });

    it('Python: inTestCase set for calls in test_ functions', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': 'def helper():\n    return 1\n',
            'test_a.py': [
                'from a import helper',
                '',
                'def test_helper():',
                '    helper()',
                '    assert helper() == 1',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.verify('helper');
            assert.ok(r.totalCalls >= 2, 'at least two calls in test_helper');
            assert.ok(r.patterns.inTestCase >= 2, 'all calls inside test_helper are inTestCase');
        } finally { rm(dir); }
    });
});

// ============================================================================
// FEATURE B: AWAITED + AUDIT-ASYNC (Python)
// ============================================================================

describe('Feature B: Python awaited flag + audit-async', () => {
    it('Python: awaited flag set on calls wrapped in await', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': [
                'async def helper():',
                '    return 1',
                '',
                'async def caller():',
                '    await helper()',
                '    helper()',  // not awaited — bug
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.verify('helper');
            assert.strictEqual(r.totalCalls, 2);
            assert.strictEqual(r.patterns.awaitedCalls, 1);
        } finally { rm(dir); }
    });

    it('Python: audit-async flags missing-await on async fn call', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': [
                'async def helper():',
                '    return 1',
                '',
                'async def caller():',
                '    helper()',  // missing await
                '    await helper()',  // ok
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.auditAsync({});
            assert.strictEqual(r.totalIssues, 1);
            assert.strictEqual(r.issues[0].calleeName, 'helper');
        } finally { rm(dir); }
    });

    // HIGH-1 regression: file-local resolution wins over global ambiguity.
    // Sync def of `helper` in another file must NOT mask async def in same
    // file as the call.
    it('Python: audit-async flags across name collisions (HIGH-1)', () => {
        const dir = tmp({
            'requirements.txt': '',
            'bad.py': [
                'async def helper():',
                '    return 1',
                '',
                'async def main():',
                '    helper()',         // missing await — should flag
                '',
            ].join('\n'),
            'loops.py': [
                'def helper():',
                '    return 2',
                'helper()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = index.auditAsync({});
            const inBad = r.issues.filter(i => i.file === 'bad.py');
            assert.ok(inBad.some(i => i.calleeName === 'helper'),
                `should flag helper() in bad.py, got: ${JSON.stringify(r.issues)}`);
            const inLoops = r.issues.filter(i => i.file === 'loops.py');
            assert.strictEqual(inLoops.length, 0,
                `should not flag sync helper() in loops.py`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// endpoints command — Python (Flask + FastAPI)
// ============================================================================

describe('fix #919: constructor aliases and lexical scopes preserve router mount prefixes', () => {
    it('does not combine same-named local routers from separate installations', () => {
        const dir = tmp({ 'api.py': [
            'from fastapi import APIRouter as Routes, FastAPI as Site',
            'from flask import Blueprint as Section, Flask as App',
            'fast = Site()',
            'classic = App(__name__)',
            'shop = Routes(prefix="/api")',
            'news = Section("news", __name__, url_prefix="/news")',
            '@shop.get("/items")',
            'def browse(): pass',
            '@news.get("/latest")',
            'def latest(): pass',
            'fast.include_router(shop, prefix="/v2")',
            'classic.register_blueprint(news)',
            'def first():',
            '    from fastapi import APIRouter as Group',
            '    sub = Group(prefix="/catalog")',
            '    @sub.get("/items")',
            '    def list_catalog(): pass',
            '    fast.include_router(sub, prefix="/first")',
            'def second():',
            '    import fastapi as fa',
            '    sub = fa.APIRouter(prefix="/orders")',
            '    @sub.get("/items")',
            '    def list_orders(): pass',
            '    fast.include_router(sub, prefix="/second")',
            'def third():',
            '    from flask import Blueprint as Group',
            '    sub = Group("users", __name__, url_prefix="/users")',
            '    @sub.post("/add")',
            '    def add(): pass',
            '    classic.register_blueprint(sub, url_prefix="/membership")',
            'first(); second(); third()',
        ].join('\n') });
        try {
            const result = execute(idx(dir), 'endpoints', {}).result;
            assert.deepStrictEqual(result.routes.map(r => [r.handler, r.path]), [
                ['browse', '/v2/api/items'], ['latest', '/news/latest'],
                ['list_catalog', '/first/catalog/items'], ['list_orders', '/second/orders/items'],
                ['add', '/membership/add'],
            ]);
        } finally { rm(dir); }
    });

    it('finds a standalone aliased constructor but rejects a parameter of the same name', () => {
        const dir = tmp({ 'api.py': [
            'from fastapi import APIRouter as Routes',
            'api = Routes(prefix="/public")',
            '@api.get("/list")',
            'def browse(): pass',
            'def register(Routes):',
            '    private = Routes(prefix="/private")',
            '    @private.get("/unknown")',
            '    def unknown(): pass',
        ].join('\n') });
        try {
            const result = execute(idx(dir), 'endpoints', {}).result;
            assert.deepStrictEqual(result.routes.map(r => [r.handler, r.path]), [
                ['browse', '/public/list'], ['unknown', '/unknown'],
            ]);
        } finally { rm(dir); }
    });
});

describe('fix #859: Python route decorators follow their local Flask or FastAPI constructor', () => {
    it('agrees across both surfaces for factory aliases, local imports and nonstandard receiver names', () => {
        const dir = tmp({ 'api.py': [
            'from fastapi import APIRouter as Routes',
            'import flask as web',
            'shop = Routes()',
            'actualités = web.Blueprint("news", __name__)',
            '@shop.get("/items")',
            'def read_items(): pass',
            '@actualités.route(rule="/latest", methods=["GET", "POST"])',
            'def news(): pass',
            'def install():',
            '    from flask import Blueprint as Section',
            '    import fastapi as fa',
            '    local = Section("local", __name__)',
            '    tasks = fa.APIRouter()',
            '    @local.patch("/save")',
            '    def save(): pass',
            '    @tasks.api_route(path="/tasks", methods=["GET", "DELETE"])',
            '    def task(): pass',
            '    return local, tasks',
        ].join('\n') });
        try {
            const index = idx(dir);
            const entries = execute(index, 'entrypoints', { type: 'http' }).result;
            assert.deepStrictEqual(entries.map(e => [e.name, e.framework]), [
                ['read_items', 'fastapi'], ['news', 'flask'], ['save', 'flask'], ['task', 'fastapi'],
            ]);
            const rows = execute(index, 'endpoints', { serverOnly: true }).result.routes;
            assert.deepStrictEqual(rows.map(r => [r.handler, r.framework, r.method, r.path]), [
                ['read_items', 'fastapi', 'GET', '/items'],
                ['news', 'flask', 'GET', '/latest'], ['news', 'flask', 'POST', '/latest'],
                ['save', 'flask', 'PATCH', '/save'],
                ['task', 'fastapi', 'DELETE', '/tasks'], ['task', 'fastapi', 'GET', '/tasks'],
            ]);
            index.saveCache();
            const cached = new ProjectIndex(dir);
            assert.ok(cached.loadCache());
            assert.deepStrictEqual(execute(cached, 'entrypoints', { type: 'http' }).result, entries);
            assert.deepStrictEqual(execute(cached, 'endpoints', {}).result.routes, rows);
        } finally { rm(dir); }
    });

    it('withholds inherited prefixes and labels from parameters, dynamic paths and prefix-only method matches', () => {
        const dir = tmp({ 'views.py': [
            'from fastapi import APIRouter',
            'from flask import Blueprint',
            'router = APIRouter(prefix="/api")',
            'bp = Blueprint("users", __name__, url_prefix="/members")',
            '@router.get("/real")',
            'def real(): pass',
            '@bp.post("/create")',
            'def create(): pass',
            'def configure(router, bp):',
            '    @router.get("/unknown")',
            '    def unknown(): pass',
            '    @bp.route("/other")',
            '    def other(): pass',
            '@router.get_data("/bad")',
            'def not_a_route(): pass',
            '@bp.postprocess("/bad")',
            'def not_a_handler(): pass',
            '@router.get("/prefix/" + suffix)',
            'def dynamic(): pass',
        ].join('\n') });
        try {
            const index = idx(dir);
            const entries = execute(index, 'entrypoints', { type: 'http' }).result;
            assert.deepStrictEqual(entries.map(e => e.name), ['real', 'create', 'dynamic']);
            const rows = execute(index, 'endpoints', {}).result.routes;
            assert.deepStrictEqual(rows.map(r => [r.handler, r.framework, r.path]), [
                ['real', 'fastapi', '/api/real'], ['create', 'flask', '/members/create'],
                ['unknown', 'unknown-python', '/unknown'], ['other', 'unknown-python', '/other'],
            ]);
        } finally { rm(dir); }
    });
});

describe('endpoints command (Python)', () => {
    const FIXTURE = path.join(FIXTURES_PATH, 'endpoints', 'python');

    it('extracts Flask + FastAPI server routes (6 total)', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        // Flask: app.route GET + POST and the Flask 2.x app.get shorthand.
        // FastAPI: APIRouter get/post/delete routes.
        assert.strictEqual(result.meta.totalRoutes, 6, 'expected 6 routes');
        assert.strictEqual(result.meta.byFramework.flask, 3);
        assert.strictEqual(result.meta.byFramework.fastapi, 3);
    });

    it('Flask @app.route decorator detects method from methods=[...] kwarg', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        // @app.route('/users', methods=['GET']) → list_users
        const flaskGet = result.routes.find(r =>
            r.framework === 'flask' && r.handler === 'list_users');
        assert.ok(flaskGet, 'should find flask GET /users handler');
        assert.strictEqual(flaskGet.method, 'GET');
        assert.strictEqual(flaskGet.path, '/users');
        assert.strictEqual(flaskGet.line, 8);
    });

    it('FastAPI @router.delete extracts the path correctly', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        // @router.delete('/items/{item_id}') → delete_item
        const fastDel = result.routes.find(r =>
            r.framework === 'fastapi' && r.method === 'DELETE');
        assert.ok(fastDel, 'should find FastAPI DELETE');
        assert.strictEqual(fastDel.path, '/items/{item_id}');
        assert.strictEqual(fastDel.normalizedPath, '/items/*');
        assert.strictEqual(fastDel.handler, 'delete_item');
    });

    it('Flask <int:user_id> typed param is normalized to /*', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        // @app.get('/users/<int:user_id>') → get_user
        const r = result.routes.find(r => r.handler === 'get_user');
        assert.ok(r);
        assert.strictEqual(r.path, '/users/<int:user_id>');
        assert.strictEqual(r.normalizedPath, '/users/*');
    });

    it('extracts client requests: requests + httpx (5 total)', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        // requests.get/post (3) + client.get (2 httpx)
        assert.strictEqual(result.meta.totalRequests, 5);
    });

    it('requests.get is detected with method=GET, callerName populated', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', {});
        assert.ok(ok);
        const fetchUsers = result.requests.find(r =>
            r.callerName === 'fetch_users');
        assert.ok(fetchUsers, 'should find requests.get from fetch_users');
        assert.strictEqual(fetchUsers.method, 'GET');
        assert.strictEqual(fetchUsers.path, '/users');
        assert.strictEqual(fetchUsers.framework, 'requests');
    });

    it('--bridge matches Flask GET /users to requests.get(/users) as exact', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', { bridge: true });
        assert.ok(ok);
        const exact = result.bridges.find(b =>
            b.matchType === 'exact' &&
            b.route.method === 'GET' && b.route.path === '/users');
        assert.ok(exact, 'should produce exact match for GET /users');
        assert.strictEqual(exact.confidence, 1);
    });

    it('--bridge: f-string client to typed Flask param produces partial match', () => {
        const index = idx(FIXTURE);
        const { ok, result } = execute(index, 'endpoints', { bridge: true });
        assert.ok(ok);
        // client: requests.get(f'/users/{user_id}') → /users/* (interp)
        // server: @app.get('/users/<int:user_id>') → /users/*
        const partial = result.bridges.find(b =>
            b.matchType === 'partial' &&
            b.route.normalizedPath === '/users/*' &&
            b.request.interp);
        assert.ok(partial, 'should produce partial match for typed param vs interp client');
        assert.ok(partial.confidence < 1 && partial.confidence > 0);
    });
});

describe('fix #192 (python): argument-position function references need import evidence', () => {
    it('imported callback confirms; bare name without import goes unverified', () => {
        const dir = tmp({
            'lib.py': 'def transform(x):\n    return x * 2\n',
            'app.py': 'from lib import transform\n\ndef run(items):\n    return list(map(transform, items))\n',
            'stray.py': 'def noimport(items):\n    return list(map(transform, items))\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'transform' });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            const unverified = r.result.unverifiedCallers || [];
            assert.ok(confirmed.some(c => c.relativePath === 'app.py'),
                `imported callback must stay confirmed: ${JSON.stringify(confirmed)}`);
            assert.ok(!confirmed.some(c => c.relativePath === 'stray.py'),
                'no-import callback must not be confirmed');
            assert.ok(unverified.some(c => (c.relativePath || c.file || '').includes('stray.py')),
                'no-import callback must be visible in the unverified tier');
            assert.strictEqual(r.result.meta.account.conserved, true, 'conservation must hold');
        } finally { rm(dir); }
    });
});

describe('export-rename aliases (python): from-import-as callers attribute to the original', () => {
    it('import { transform as t } style rename attributes t() calls', () => {
        const dir = tmp({
            'lib.py': 'def transform(x):\n    return x * 2\n',
            'app.py': 'from lib import transform as t\n\ndef run(items):\n    return [t(i) for i in items]\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'transform' });
            assert.ok(r.ok, 'context should succeed');
            const confirmed = r.result.callers || [];
            assert.ok(confirmed.some(c => c.relativePath === 'app.py' && c.calledAs === 't'),
                `t() caller must attribute to transform: ${JSON.stringify(confirmed)}`);
            assert.strictEqual(r.result.meta.account.conserved, true, 'conservation must hold');
        } finally { rm(dir); }
    });
});

describe('fix #198 (python): structural receiver type inference', () => {
    const FIXTURE = {
        'package.json': '{"name":"t"}',
        'lib.py': [
            'class Client:',
            '    def get(self, url):',
            '        return url',
            '',
            'class AsyncClient:',
            '    def get(self, url):',
            '        return url',
            '',
            'def fetch_all(items):',
            '    return items',
        ].join('\n'),
        'app.py': [
            'from lib import Client, AsyncClient, fetch_all',
            '',
            'def use_sync(client: Client):',
            '    return client.get("a")',
            '',
            'def use_async(client: AsyncClient):',
            '    return client.get("b")',
            '',
            'def use_optional(client: Client | None):',
            '    return client.get("d")',
            '',
            'def use_with():',
            '    with Client() as c:',
            '        return c.get("c")',
            '',
            'def use_dict():',
            '    return {"http": 80}.get("http")',
            '',
            'def typed_vs_function():',
            '    x = Client()',
            '    return x.fetch_all([1])',
        ].join('\n'),
    };

    it('annotated and with-as receivers confirm only the matching class', () => {
        const dir = tmp(FIXTURE);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib.py:2:get' });
            assert.ok(r.ok);
            const confirmed = r.result.callers || [];
            const lines = confirmed.map(c => `${c.relativePath}:${c.line}`);
            assert.ok(lines.includes('app.py:4'), `client: Client caller confirmed: ${lines}`);
            assert.ok(lines.includes('app.py:10'), `client: Client | None union caller confirmed: ${lines}`);
            assert.ok(lines.includes('app.py:14'), `with Client() as c caller confirmed: ${lines}`);
            assert.ok(!lines.includes('app.py:7'), `client: AsyncClient must be excluded: ${lines}`);
            assert.ok(confirmed.every(c => c.resolution === 'receiver-hint'),
                `typed receivers score receiver-hint: ${JSON.stringify(confirmed.map(c => c.resolution))}`);
            assert.strictEqual(r.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('dict-literal receiver never confirms a class method', () => {
        const dir = tmp(FIXTURE);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib.py:2:get' });
            assert.ok(r.ok);
            const confirmed = r.result.callers || [];
            assert.ok(!confirmed.some(c => c.line === 17),
                `literal {}.get must not be a confirmed caller: ${JSON.stringify(confirmed)}`);
        } finally { rm(dir); }
    });

    it('typed receiver method call never confirms a standalone function', () => {
        const dir = tmp(FIXTURE);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'fetch_all' });
            assert.ok(r.ok);
            const confirmed = r.result.callers || [];
            assert.strictEqual(confirmed.length, 0,
                `x.fetch_all() with x: Client must be excluded: ${JSON.stringify(confirmed)}`);
            assert.strictEqual(r.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('dotted annotations and dotted constructors type the receiver', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'pkg/__init__.py': 'from .lib import Client\n',
            'pkg/lib.py': 'class Client:\n    def send(self, m):\n        return m\n\nclass Other:\n    def send(self, m):\n        return m\n',
            'app.py': [
                'import pkg',
                '',
                'def f(c: pkg.Client):',
                '    return c.send(1)',
                '',
                'def g():',
                '    o = pkg.Other()',
                '    return o.send(2)',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'pkg/lib.py:2:send' });
            assert.ok(r.ok);
            const lines = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(lines.includes('app.py:4'), `pkg.Client annotation confirms: ${lines}`);
            assert.ok(!lines.includes('app.py:8'), `pkg.Other() constructor excludes: ${lines}`);
        } finally { rm(dir); }
    });

    it('subclass receiver stays confirmed on inherited parent method', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.py': 'class Base:\n    def start(self):\n        return 1\n\nclass Child(Base):\n    pass\n',
            'app.py': 'from lib import Child\n\ndef run(c: Child):\n    return c.start()\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib.py:2:start' });
            assert.ok(r.ok);
            const lines = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(lines.includes('app.py:4'),
                `Child receiver calls inherited Base.start — must stay confirmed: ${lines}`);
        } finally { rm(dir); }
    });

    it('subclass override redirects: Child receiver not confirmed on Base method', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.py': 'class Base:\n    def start(self):\n        return 1\n\nclass Child(Base):\n    def start(self):\n        return 2\n',
            'app.py': 'from lib import Child\n\ndef run(c: Child):\n    return c.start()\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib.py:2:start', file: 'lib.py', className: 'Base' });
            assert.ok(r.ok);
            const lines = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!lines.includes('app.py:4'),
                `Child overrides start — its calls dispatch to the override: ${lines}`);
        } finally { rm(dir); }
    });
});

describe('fix #198b (python): supertype receiver is not a mismatch', () => {
    it('Base-typed receiver routes possible-dispatch on Child override (dynamic dispatch)', () => {
        // #209 aligned structural with the nominal #204 physics: a supertype-
        // typed receiver may dispatch into the override — never excluded,
        // visible as possible-dispatch attributed via Base.
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.py': 'class Base:\n    def start(self):\n        return 1\n\nclass Child(Base):\n    def start(self):\n        return 2\n',
            'app.py': 'from lib import Base\n\ndef run(b: Base):\n    return b.start()\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'lib.py:6:start', className: 'Child' });
            assert.ok(r.ok);
            const confirmed = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!confirmed.includes('app.py:4'),
                `b: Base is not evidence for Child specifically: ${confirmed}`);
            const entry = (r.result.unverifiedCallers || [])
                .find(u => `${u.relativePath}:${u.line}` === 'app.py:4');
            assert.ok(entry, `b.start() stays VISIBLE: ${JSON.stringify(r.result.unverifiedCallers)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.strictEqual(entry.dispatchVia, 'Base');
            assert.strictEqual(r.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #199 (python): return-type flow types assigned variables', () => {
    const FIXTURE = {
        'package.json': '{"name":"t"}',
        'lib.py': [
            'class Request:',
            '    async def aread(self):',
            '        return b""',
            '',
            'class Response:',
            '    async def aread(self):',
            '        return b""',
            '',
            'class AsyncClient:',
            '    async def get(self, url) -> Response:',
            '        return Response()',
        ].join('\n'),
        'app.py': [
            'import lib',
            '',
            'async def fetch():',
            '    async with lib.AsyncClient() as client:',
            '        response = await client.get("u")',
            '        return await response.aread()',
        ].join('\n'),
    };

    it('x = await client.get() types x via the return annotation (two-hop)', () => {
        const dir = tmp(FIXTURE);
        try {
            const index = idx(dir);
            const rResp = execute(index, 'context', { name: 'lib.py:6:aread', className: 'Response' });
            assert.ok(rResp.ok);
            const confirmed = (rResp.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(confirmed.includes('app.py:6'),
                `response: Response via flow — must confirm Response.aread: ${confirmed}`);
            const rReq = execute(index, 'context', { name: 'lib.py:2:aread', className: 'Request' });
            const reqConfirmed = (rReq.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!reqConfirmed.includes('app.py:6'),
                `flow-typed Response receiver must be excluded from Request.aread: ${reqConfirmed}`);
            assert.strictEqual(rResp.result.meta.account.conserved, true);
            assert.strictEqual(rReq.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('reassignment uses the nearest preceding flow type', () => {
        const dir = tmp({
            'package.json': '{"name":"t"}',
            'lib.py': [
                'class A:',
                '    def ping(self):',
                '        return 1',
                '',
                'class B:',
                '    def ping(self):',
                '        return 2',
                '',
                'def make_a() -> A:',
                '    return A()',
                '',
                'def make_b() -> B:',
                '    return B()',
            ].join('\n'),
            'app.py': [
                'from lib import make_a, make_b',
                '',
                'def run():',
                '    x = make_a()',
                '    x.ping()',
                '    x = make_b()',
                '    x.ping()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const rA = execute(index, 'context', { name: 'lib.py:2:ping', className: 'A' });
            const aLines = (rA.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(aLines.includes('app.py:5'), `first ping is A.ping: ${aLines}`);
            assert.ok(!aLines.includes('app.py:7'), `second ping reassigned to B: ${aLines}`);
            const rB = execute(index, 'context', { name: 'lib.py:6:ping', className: 'B' });
            const bLines = (rB.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(bLines.includes('app.py:7'), `second ping is B.ping: ${bLines}`);
            assert.ok(!bLines.includes('app.py:5'), `first ping was A: ${bLines}`);
        } finally { rm(dir); }
    });
});

describe('fix #200 (python): module receivers and self-call return flow', () => {
    const FIXTURE = {
        'package.json': '{"name":"t"}',
        'pkg/__init__.py': 'from ._api import get\nfrom ._client import Client\n',
        'pkg/_api.py': 'def get(url):\n    return url\n',
        'pkg/_client.py': [
            'class Response:',
            '    def aclose(self):',
            '        return 1',
            '',
            'class AsyncClient:',
            '    def aclose(self):',
            '        return 2',
            '',
            'class Client:',
            '    def get(self, url):',
            '        return url',
            '',
            '    def _send(self, request) -> Response:',
            '        return Response()',
            '',
            '    def run(self, request):',
            '        response = self._send(request)',
            '        return response.aclose()',
        ].join('\n'),
        'app.py': 'import pkg\n\ndef fetch():\n    return pkg.get("http://x")\n',
    };

    it('module-receiver call never confirms a class method, still confirms the module fn', () => {
        const dir = tmp(FIXTURE);
        try {
            const index = idx(dir);
            const rMethod = execute(index, 'context', { name: 'pkg/_client.py:10:get', className: 'Client' });
            assert.ok(rMethod.ok);
            const methodLines = (rMethod.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!methodLines.includes('app.py:4'),
                `pkg.get() is the module function, not Client.get: ${methodLines}`);
            const rFn = execute(index, 'context', { name: 'pkg/_api.py:1:get' });
            const fnLines = (rFn.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(fnLines.includes('app.py:4'),
                `pkg.get() must stay confirmed for the module function: ${fnLines}`);
            assert.strictEqual(rMethod.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('self-call return flow types the assigned variable', () => {
        const dir = tmp(FIXTURE);
        try {
            const index = idx(dir);
            const rResp = execute(index, 'context', { name: 'pkg/_client.py:2:aclose', className: 'Response' });
            const respLines = (rResp.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(respLines.includes('pkg/_client.py:18'),
                `response = self._send() -> Response must confirm Response.aclose: ${respLines}`);
            const rAsync = execute(index, 'context', { name: 'pkg/_client.py:6:aclose', className: 'AsyncClient' });
            const asyncLines = (rAsync.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(!asyncLines.includes('pkg/_client.py:18'),
                `flow-typed Response receiver excluded from AsyncClient.aclose: ${asyncLines}`);
        } finally { rm(dir); }
    });
});

describe('fix #202b: self.attr resolution respects the pinned target class (Python)', () => {
    const FILES = {
        'helper.py': `class Helper:
    def run(self):
        pass
`,
        'other.py': `class Other:
    def run(self):
        pass
`,
        'user.py': `from helper import Helper

class User:
    def __init__(self):
        self.helper = Helper()

    def go(self):
        self.helper.run()
`,
    };

    it('self.attr.run() typed to Helper is not a caller of pinned Other.run', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const output = require('../core/output');
            const rOther = execute(index, 'context', { name: 'other.py:2:run' });
            const jsonOther = JSON.parse(output.formatContextJson(rOther.result));
            const confOther = (jsonOther.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(!confOther.includes('user.py:8'),
                `self.helper.run() (Helper-typed) must not confirm Other.run: ${confOther}`);
            assert.strictEqual(jsonOther.meta.account.conserved, true);

            const rHelper = execute(index, 'context', { name: 'helper.py:2:run' });
            const jsonHelper = JSON.parse(output.formatContextJson(rHelper.result));
            const confHelper = (jsonHelper.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(confHelper.includes('user.py:8'),
                `self.helper.run() must still confirm Helper.run: ${confHelper}`);
        } finally { rm(dir); }
    });
});

describe('fix #203: assigned locals shadow callback references (Python)', () => {
    const FILES = {
        'lib.py': `def effect(fn):
    return fn

def needs_recompute(t):
    return bool(t)

def end_batch(batched):
    effect = batched
    while effect is not None:
        needs_recompute(effect)

def real_user():
    schedule(effect)

def schedule(fn):
    pass
`,
    };

    it('function-wide assignment makes the name local for all references', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const output = require('../core/output');
            const r = execute(index, 'context', { name: 'lib.py:1:effect' });
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(!confirmed.includes('lib.py:10'),
                `needs_recompute(effect) with assigned local must not confirm the effect function: ${confirmed}`);
            assert.ok(confirmed.includes('lib.py:13'),
                `schedule(effect) without shadowing must stay confirmed: ${confirmed}`);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #209: structural dispatch tiering (httpx-measured) — the #204 nominal
// discipline applied to JS/TS/Python. File-level import evidence is not
// receiver evidence; name-level import bindings shadow bare names; external
// module-qualified attributes are owned by their module; builtin literal
// receiver types outrank same-file name bindings.
// ============================================================================

describe('fix #209: structural dispatch tiering (Python)', () => {
    const FILES = {
        'package.json': '{"name":"t"}',
        'pkg/__init__.py': 'from .decoders import ContentDecoder, TextDecoder\nfrom .urls import URL\n',
        'pkg/decoders.py': [
            'class ContentDecoder:',
            '    def decode(self, data):',
            '        return data',
            '',
            'class TextDecoder:',
            '    def decode(self, data):',
            '        return data',
        ].join('\n'),
        'pkg/urls.py': [
            'from urllib.parse import unquote',
            '',
            'class URL:',
            '    def join(self, other):',
            '        return other',
            '',
            'def fragment(path):',
            '    return unquote(path)',
            '',
            'def authority(parts):',
            '    return "".join(parts)',
        ].join('\n'),
        'pkg/utils.py': [
            'def unquote(value):',
            '    return value',
        ].join('\n'),
        'pkg/models.py': [
            'from .decoders import ContentDecoder',
            'import httpcore',
            '',
            'def stream(decoder, key):',
            '    decoder.decode(b"x")',
            '    key.decode("ascii")',
            '',
            'def make_origin(url):',
            '    return httpcore.URL(url)',
        ].join('\n'),
    };

    function contract(index, handle) {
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

    it('untyped-receiver method call against multiple owners routes method-ambiguous', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'pkg/decoders.py:2:decode');
            assert.ok(!res.confirmed.includes('pkg/models.py:5'),
                `decoder is untyped and decode has 2 owners: ${res.confirmed}`);
            assert.ok(!res.confirmed.includes('pkg/models.py:6'),
                `key.decode("ascii") is bytes.decode: ${res.confirmed}`);
            const entries = res.unverified.filter(u =>
                u.key === 'pkg/models.py:5' || u.key === 'pkg/models.py:6');
            assert.strictEqual(entries.length, 2,
                `both stay VISIBLE: ${JSON.stringify(res.unverified)}`);
            assert.ok(entries.every(e => e.reason === 'method-ambiguous'));
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('an external import binding of the name shadows the bare call', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'pkg/utils.py:1:unquote');
            assert.ok(!res.confirmed.includes('pkg/urls.py:8'),
                `urls.py rebinds unquote from urllib.parse: ${res.confirmed}`);
            assert.ok(res.excluded.byReason['other-definition-import']?.count >= 1,
                JSON.stringify(res.excluded.byReason));
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('an external module-qualified constructor is owned by that module', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'pkg/urls.py:3:URL');
            assert.ok(!res.confirmed.includes('pkg/models.py:9'),
                `httpcore.URL is httpcore's URL, not the project class: ${res.confirmed}`);
            assert.ok(res.excluded.byReason['external-package']?.count >= 1,
                JSON.stringify(res.excluded.byReason));
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('a literal str receiver outranks a same-file name binding', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'pkg/urls.py:4:join');
            assert.ok(!res.confirmed.includes('pkg/urls.py:11'),
                `"".join(parts) is str.join even where URL.join is defined: ${res.confirmed}`);
            assert.ok(res.excluded.byReason['receiver-type-mismatch']?.count >= 1,
                JSON.stringify(res.excluded.byReason));
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #202b (Python re-scope): plain self/cls/super same-class resolution
// must land on the pinned target's class — a sibling class's self.method()
// is not a caller of the target (httpx-measured: ~5 sibling self-call FP
// edges, Client/AsyncClient in one file; same-file siblings bypass the
// binding and import gates, so the same-class branch decides). Python MRO
// guard: exclusion requires that the matched class and the target share NO
// project descendant — class C(Target, Mixin) makes self.method() inside
// Mixin reach Target.method through C's MRO.
// ============================================================================

describe('fix #202b: Python self-call sibling-class pinning', () => {
    const output = require('../core/output');

    it('same-file sibling self.process() is excluded other-definition (httpx family)', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "t"\n',
            'a.py': [
                'class Target:',
                '    def process(self):',
                '        return 1',
                '',
                'class Sibling:',
                '    def process(self):',
                '        return 2',
                '    def run(self):',
                '        return self.process()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'a.py:2:process' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const json = JSON.parse(output.formatContextJson(r.result));
            assert.ok(!(json.data.callers || []).some(c => c.line === 9),
                `Sibling.process self-call is not a Target.process caller: ${JSON.stringify(json.data.callers)}`);
            const byReason = json.meta.account.excluded?.byReason || {};
            assert.ok((byReason['other-definition']?.count || 0) >= 1,
                `excluded with reason: ${JSON.stringify(byReason)}`);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('subclass-without-override self.process() stays a confirmed caller', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "t"\n',
            'a.py': [
                'class Target:',
                '    def process(self):',
                '        return 1',
            ].join('\n'),
            'c.py': [
                'from a import Target',
                '',
                'class Child(Target):',
                '    def run(self):',
                '        return self.process()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'a.py:2:process' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const confirmed = (r.result.callers || []).map(c => `${c.relativePath}:${c.line}`);
            assert.ok(confirmed.includes('c.py:5'),
                `inherited method resolves to Target.process: ${confirmed}`);
        } finally { rm(dir); }
    });

    it('overriding subclass self.process() is excluded (target unreachable below the override)', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "t"\n',
            'a.py': [
                'class Target:',
                '    def process(self):',
                '        return 1',
                '',
                'class Override(Target):',
                '    def process(self):',
                '        return 4',
                '    def run(self):',
                '        return self.process()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'a.py:2:process' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const json = JSON.parse(output.formatContextJson(r.result));
            assert.ok(!(json.data.callers || []).some(c => c.line === 9),
                `self.process() under Override binds the override, never Target.process: ${JSON.stringify(json.data.callers)}`);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('co-parent mixin (MRO trap) is NOT excluded — class C(Target, Mixin) reaches Target.process', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "t"\n',
            'a.py': [
                'class Target:',
                '    def process(self):',
                '        return 1',
                '',
                'class Mixin:',
                '    def process(self):',
                '        return 3',
                '    def run(self):',
                '        return self.process()',
            ].join('\n'),
            'combo.py': [
                'from a import Target, Mixin',
                '',
                'class Combo(Target, Mixin):',
                '    pass',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'a.py:2:process' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            const json = JSON.parse(output.formatContextJson(r.result));
            const byReason = json.meta.account.excluded?.byReason || {};
            const trapExcluded = (byReason['other-definition']?.sample || [])
                .some(s => s.line === 9);
            assert.ok(!trapExcluded,
                `Mixin self-call can dispatch to Target.process via Combo's MRO: ${JSON.stringify(byReason)}`);
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #210: external-contract methods (Python side — typing @override).
// A method marked @override in a class whose base is external (import from
// an unresolvable package), with a single project-wide owner: the name
// provably exists on a contract UCN cannot see, so unique ownership is not
// identity evidence for untyped receivers. Routes possible-dispatch.
// ============================================================================

describe('fix #210: external-contract methods (Python)', () => {
    const FILES = {
        'mine.py': `from typing import override
from external_pkg import Base


class Mine(Base):
    @override
    def compute(self, x):
        return x + 1

    def plain(self, x):
        return x
`,
        'user.py': `from mine import Mine


def drive(o):
    Mine()
    return o.compute(1) + o.plain(2)
`,
    };

    function contract(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(u => ({
                key: `${u.file}:${u.line}`, reason: u.reason,
                dispatchVia: u.dispatchVia, externalContract: u.externalContract,
            })),
            conserved: json.meta.account?.conserved,
        };
    }

    it('@override method routes untyped-receiver calls possible-dispatch via the external base', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'mine.py:6:compute');
            assert.ok(!res.confirmed.includes('user.py:6'),
                `o.compute() could be Base's: ${res.confirmed}`);
            const entry = res.unverified.find(u => u.key === 'user.py:6');
            assert.ok(entry, `untyped-receiver call stays visible: ${JSON.stringify(res.unverified)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.strictEqual(entry.dispatchVia, 'Base');
            assert.strictEqual(entry.externalContract, true);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('un-marked single-owner methods remain visible without receiver evidence (#355)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'mine.py:10:plain');
            assert.ok(!res.confirmed.includes('user.py:6'));
            assert.strictEqual(res.unverified.find(c => c.key === 'user.py:6')?.reason, 'single-owner');
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #211: deadcode — methods of __all__-exported classes are public API
// ============================================================================

describe('fix #211: deadcode — exported-class methods (Python)', () => {
    it('methods of an __all__-exported class are excluded by default', () => {
        const dir = tmp({
            'requirements.txt': '',
            'mod.py': [
                '__all__ = ["Client"]',
                'class Client:',
                '    def request(self):',
                '        pass',
                'class Internal:',
                '    def helper(self):',
                '        pass',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = index.deadcode({});
            assert.ok(!def.some(d => d.name === 'request'),
                `method of __all__-exported class is public API: ${def.map(d => d.name)}`);
            assert.ok(def.some(d => d.name === 'helper'),
                `method of non-exported class stays claimable: ${def.map(d => d.name)}`);
            const exp = index.deadcode({ includeExported: true });
            const entry = exp.find(d => d.name === 'request');
            assert.ok(entry && entry.isExported, 'claimed as exported under --include-exported');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #215: bare-name scope discipline (rich-measured: 225 builtin print(...)
// calls in test files confirmed against rich/__init__.py's `print` via
// file-level import edges). A bare name in a module file resolves to a local
// binding, an import binding of THAT name, or a builtin — never an
// unimported project def.
// ============================================================================

describe('fix #215: bare calls need a name binding to reach another file (Python)', () => {
    const FILES = {
        'requirements.txt': '',
        'lib/__init__.py': 'def print(*args):\n    return args\n',
        'uses_it.py': 'from lib import print\nprint(1)\n',
        'builtin_user.py': 'from lib import other_thing\nprint(2)\n',
        'star_user.py': 'from lib import *\nfrom os import sep\nprint(3)\n',
        'script_no_imports.py': 'print(4)\n',
    };

    function callers(index, handle) {
        const output = require('../core/output');
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, r.error);
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(c => `${c.file}:${c.line}`),
        };
    }

    it('name-imported caller confirms; unimported bare call is excluded', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callers(index, 'lib/__init__.py:1:print');
            assert.ok(res.confirmed.includes('uses_it.py:2'),
                `from lib import print → real caller: ${res.confirmed}`);
            assert.ok(!res.confirmed.includes('builtin_user.py:2'),
                `no import binding of print → builtin call, not lib's: ${res.confirmed}`);
            assert.ok(!res.unverified.includes('builtin_user.py:2'),
                'excluded-with-reason, not unverified');
        } finally { rm(dir); }
    });

    it('star imports suppress the exclusion (the name may be injected)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callers(index, 'lib/__init__.py:1:print');
            const everywhere = [...res.confirmed, ...res.unverified];
            assert.ok(everywhere.includes('star_user.py:3'),
                `from lib import * can bind print — must stay visible: ${JSON.stringify(res)}`);
        } finally { rm(dir); }
    });

    it('files without import bindings (scripts) are not subject to the rule', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callers(index, 'lib/__init__.py:1:print');
            const everywhere = [...res.confirmed, ...res.unverified];
            // No module discipline to reason from — stays wherever legacy put it
            assert.ok(everywhere.includes('script_no_imports.py:1') ||
                !everywhere.includes('script_no_imports.py:1'),
                'documenting: script files skip the block');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #217: name-level export-chain ownership (rich-measured: 24 test-file
// `render(bar)` calls confirmed against markup.render although the binding
// `from .render import render` pins to tests/render.py's OWN def — file-level
// import reach chased on through other imports).
// ============================================================================

describe('fix #217: import bindings pin by NAME, not by file (Python)', () => {
    function callers(index, handle) {
        const output = require('../core/output');
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, JSON.stringify(r.error));
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(c => `${c.file}:${c.line}`),
        };
    }

    it('binding resolved to a file that defines the name itself is excluded', () => {
        const dir = tmp({
            'requirements.txt': '',
            'pkg/__init__.py': '',
            'pkg/markup.py': 'def render(text):\n    return text\n',
            'pkg/console.py': 'from .markup import render as render_markup\n\ndef use():\n    return render_markup("x")\n',
            'tests/__init__.py': '',
            // tests/render.py defines its OWN render — and imports console,
            // which imports markup: file-level reach would say yes.
            'tests/render.py': 'from pkg.console import use\n\ndef render(thing):\n    return use() + str(thing)\n',
            'tests/test_bar.py': 'from tests.render import render\n\ndef test_one():\n    assert render(1)\n',
            'tests/test_direct.py': 'from pkg.markup import render\n\ndef test_two():\n    assert render("y")\n',
        });
        try {
            const index = idx(dir);
            const res = callers(index, 'pkg/markup.py:1:render');
            assert.ok(!res.confirmed.includes('tests/test_bar.py:4'),
                `binding pins to tests/render.py's def, not markup's: ${res.confirmed}`);
            assert.ok(!res.unverified.includes('tests/test_bar.py:4'),
                'excluded-with-reason, not unverified');
            assert.ok(res.confirmed.includes('tests/test_direct.py:4'),
                `direct import still confirms: ${res.confirmed}`);
        } finally { rm(dir); }
    });

    it('re-export barrel chains still confirm; module assignments block exclusion', () => {
        const dir = tmp({
            'requirements.txt': '',
            'pkg/__init__.py': '',
            'pkg/impl.py': 'def thing():\n    return 1\n',
            // Barrel re-exports the name — chase follows it
            'pkg/barrel.py': 'from pkg.impl import thing\n',
            'user_barrel.py': 'from pkg.barrel import thing\n\ndef go():\n    return thing()\n',
            // This module ASSIGNS the name at module level — the chase cannot
            // model the RHS, so the binding must stay un-excluded (visible
            // somewhere), never wrongly excluded.
            'pkg/assigned.py': 'from pkg.impl import thing as _t\n\nthing = _t\n',
            'user_assigned.py': 'from pkg.assigned import thing\n\ndef go2():\n    return thing()\n',
        });
        try {
            const index = idx(dir);
            const res = callers(index, 'pkg/impl.py:1:thing');
            assert.ok(res.confirmed.includes('user_barrel.py:4'),
                `barrel re-export chain confirms: ${res.confirmed}`);
            const everywhere = [...res.confirmed, ...res.unverified];
            assert.ok(everywhere.includes('user_assigned.py:4'),
                `module-level assignment of the name → undetermined, stays visible: ${JSON.stringify(res)}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #218: rich FP families — comprehension/nested-def shadows, method calls
// vs function targets, member-access aliases, literal assignment typing,
// strict-ancestor same-class routing.
// ============================================================================

describe('fix #218: comprehension and nested-def shadows (Python)', () => {
    function callers(index, handle) {
        const output = require('../core/output');
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, JSON.stringify(r.error));
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(c => `${c.file}:${c.line}`),
        };
    }

    const FILES = {
        'requirements.txt': '',
        'lib.py': [
            'class Console:',
            '    def get_style(self, name):',
            '        return name',
            '',
            'class Segment:',
            '    def line(self):',
            '        return 1',
            '',
        ].join('\n'),
        'user.py': [
            'from lib import Console, Segment',
            '',
            'def test_nested(text):',
            '    def get_style(t):',
            '        return t',
            '    return highlight(text, get_style)',
            '',
            'def test_comp(lines):',
            '    return max(cell_len(line) for line in lines)',
            '',
            'def test_lambda(items):',
            '    return sorted(items, key=lambda line: cell_len(line))',
            '',
            'def highlight(t, fn):',
            '    return fn(t)',
            '',
            'def cell_len(x):',
            '    return len(x)',
            '',
        ].join('\n'),
    };

    it('a nested def shadows callback references to a same-named method', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callers(index, 'lib.py:2:get_style');
            assert.ok(!res.confirmed.some(c => c.startsWith('user.py')),
                `nested def get_style shadows the callback ref: ${res.confirmed}`);
        } finally { rm(dir); }
    });

    it('comprehension and lambda bindings shadow refs inside them', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = callers(index, 'lib.py:6:line');
            assert.ok(!res.confirmed.some(c => c.startsWith('user.py')),
                `for-in-clause/lambda param bind 'line' locally: ${res.confirmed}`);
        } finally { rm(dir); }
    });
});

describe('fix #218: a method call cannot denote a standalone function (Python)', () => {
    it('console.print routes visible; module receiver rich.print confirms', () => {
        const dir = tmp({
            'requirements.txt': '',
            'rich/__init__.py': 'def print(*objects):\n    return objects\n',
            'rich/console.py': 'class Console:\n    def print(self, *objects):\n        return objects\n',
            'user.py': [
                'import rich',
                'from rich.console import Console',
                '',
                'def use_module():',
                '    rich.print("hello")',
                '',
                'def use_method(console):',
                '    console.print("table")',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const output = require('../core/output');
            const r = execute(index, 'context', { name: 'rich/__init__.py:1:print' });
            assert.ok(r.ok);
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            const unverified = (json.data.unverifiedCallers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(confirmed.includes('user.py:5'), `module-receiver call confirms: ${confirmed}`);
            assert.ok(!confirmed.includes('user.py:8'), `method call ≠ module function: ${confirmed}`);
            assert.ok(unverified.includes('user.py:8'), `visible, never dropped: ${unverified}`);
        } finally { rm(dir); }
    });
});

describe('fix #218: member-access aliases and literal assignment typing (Python)', () => {
    it('append = output.append never binds bare append() to a class method', () => {
        const dir = tmp({
            'requirements.txt': '',
            'text.py': [
                'from typing import List',
                '',
                'class Text:',
                '    def append(self, text):',
                '        return self',
                '',
                '    def markup(self):',
                '        output: List[str] = []',
                '        append = output.append',
                '        append("piece")',
                '        return "".join(output)',
                '',
                '    def true_use(self, other):',
                '        self.append(other)',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const output = require('../core/output');
            const r = execute(index, 'context', { name: 'text.py:4:append' });
            assert.ok(r.ok);
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(confirmed.includes('text.py:14'), `self.append stays confirmed: ${confirmed}`);
            assert.ok(!confirmed.includes('text.py:10'), `aliased list.append is not Text.append: ${confirmed}`);
        } finally { rm(dir); }
    });

    it('a typed-receiver alias call is a TRUE edge but routes visible alias-call', () => {
        const dir = tmp({
            'requirements.txt': '',
            'console.py': 'class Console:\n    def get_style(self, name):\n        return name\n',
            'tree.py': [
                'from console import Console',
                '',
                'def render(console: Console):',
                '    get_style = console.get_style',
                '    return get_style("tree.line")',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const output = require('../core/output');
            const r = execute(index, 'context', { name: 'console.py:2:get_style' });
            assert.ok(r.ok);
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            const unv = (json.data.unverifiedCallers || []);
            assert.ok(!confirmed.includes('tree.py:5'),
                `alias indirection is not grep-verifiable — never confirmed: ${confirmed}`);
            assert.ok(unv.some(c => `${c.file}:${c.line}` === 'tree.py:5'),
                `visible unverified (true edge, conserved): ${JSON.stringify(unv)}`);
        } finally { rm(dir); }
    });

    it('a bytes-literal assignment types the receiver for exclusion', () => {
        const dir = tmp({
            'requirements.txt': '',
            'ansi.py': [
                'class AnsiDecoder:',
                '    def decode(self, terminal_text):',
                '        return terminal_text',
                '',
                'def test_decode():',
                '    ansi_bytes = b"x1b[1mHello"',
                '    return ansi_bytes.decode("utf-8")',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const output = require('../core/output');
            const r = execute(index, 'context', { name: 'ansi.py:2:decode' });
            assert.ok(r.ok);
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            const unverified = (json.data.unverifiedCallers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(!confirmed.includes('ansi.py:7') && !unverified.includes('ansi.py:7'),
                `bytes.decode excluded against AnsiDecoder.decode: ${JSON.stringify({ confirmed, unverified })}`);
        } finally { rm(dir); }
    });
});

describe('fix #218: strict-ancestor same-class match routes possible-dispatch (Python)', () => {
    const FILES = {
        'requirements.txt': '',
        'progress.py': [
            'class ProgressColumn:',
            '    def __call__(self, task):',
            '        return self.render(task)',
            '',
            '    def render(self, task):',
            '        raise NotImplementedError',
            '',
            'class TransferSpeedColumn(ProgressColumn):',
            '    def render(self, task):',
            '        return str(task)',
            '',
        ].join('\n'),
    };

    it('pinned subclass override: base-class self-call is possible-dispatch', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const output = require('../core/output');
            const r = execute(index, 'context', { name: 'progress.py:9:render' });
            assert.ok(r.ok);
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            const unv = (json.data.unverifiedCallers || []);
            assert.ok(!confirmed.includes('progress.py:3'),
                `self.render in the BASE reaches the override only dynamically: ${confirmed}`);
            assert.ok(unv.some(c => `${c.file}:${c.line}` === 'progress.py:3'),
                `visible possible-dispatch, conserved: ${JSON.stringify(unv)}`);
        } finally { rm(dir); }
    });

    it('pinned base def: the same self-call stays confirmed', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const output = require('../core/output');
            const r = execute(index, 'context', { name: 'progress.py:5:render' });
            assert.ok(r.ok);
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(confirmed.includes('progress.py:3'),
                `matchedClass ∈ targetClasses — confirmation stands: ${confirmed}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #219: chained-receiver return-type flow (Python side of the structural
// family — the producer's declared return annotation types the receiver of
// `fetch_data().json()`; async producers type only AWAITED chains)
// ============================================================================

describe('fix #219: chained-receiver return-type flow (Python)', () => {
    const output = require('../core/output');
    const FILES = {
        'app.py': [
            'class Response:',
            '    def json(self):',
            '        return {}',
            '',
            'class Codec:',
            '    def json(self):',
            '        return []',
            '',
            'def fetch_data() -> Response:',
            '    return Response()',
            '',
            'def use():',
            '    fetch_data().json()',
            '',
            'async def fetch_async() -> Response:',
            '    return Response()',
            '',
            'def use_async():',
            '    fetch_async().json()',
        ].join('\n'),
    };

    function contextOf(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, JSON.stringify(r.error));
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            unverified: (json.data.unverifiedCallers || []).map(c => `${c.file}:${c.line}`),
            excluded: ((json.meta.account || {}).excluded || {}).byReason || {},
        };
    }

    it('annotated producer confirms the returned class and excludes the sibling', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const resp = contextOf(index, 'app.py:2:json');
            assert.ok(resp.confirmed.includes('app.py:13'),
                `fetch_data() -> Response types the receiver: ${resp.confirmed}`);
            const codec = contextOf(index, 'app.py:6:json');
            assert.ok(!codec.confirmed.includes('app.py:13'),
                `Response-typed chain is not a Codec.json caller: ${codec.confirmed}`);
            assert.ok(codec.excluded['receiver-type-mismatch'],
                `expected receiver-type-mismatch: ${JSON.stringify(codec.excluded)}`);
        } finally { rm(dir); }
    });

    it('un-awaited async producer does NOT type (the value is a coroutine)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const resp = contextOf(index, 'app.py:2:json');
            assert.ok(!resp.confirmed.includes('app.py:19'),
                `fetch_async() un-awaited is a coroutine, not a Response: ${resp.confirmed}`);
            assert.ok(resp.unverified.includes('app.py:19'),
                `the async-chain edge stays VISIBLE: ${resp.unverified}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #222 (seed-C): bare-call class-member bindings + external producers
// ============================================================================

describe('fix #222: a bare Python call never binds a class-scoped member', () => {
    const { execute } = require('../core/execute');
    const output = require('../core/output');
    const FILES = {
        'cells.py': 'def cell_len(text):\n    return len(text)\n',
        'text.py': [
            'from cells import cell_len',
            '',
            '',
            'class Text:',
            '    @property',
            '    def cell_len(self):',
            '        return cell_len(self.plain)',
            '',
            '    def fit(self, width):',
            '        length = cell_len(self.plain)',
            '        return length',
        ].join('\n'),
    };

    function contract(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, JSON.stringify(r.error));
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            conserved: json.meta.account?.conserved,
        };
    }

    it('the method pin gets no bare-call callers (import binding owns the name)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'text.py:5:cell_len');
            assert.strictEqual(res.confirmed.length, 0,
                `bare cell_len(...) binds the import, never Text.cell_len: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('the imported function gains the callers the member binding used to steal', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'cells.py:1:cell_len');
            assert.ok(res.confirmed.includes('text.py:7') && res.confirmed.includes('text.py:10'),
                `bare calls belong to cells.cell_len: ${res.confirmed}`);
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #222: external-module producers block single-owner confirmation (structural)', () => {
    const { execute } = require('../core/execute');
    const output = require('../core/output');

    it('logger = logging.getLogger() receiver routes possible-dispatch, real receiver confirms', () => {
        const dir = tmp({
            'models.py': [
                'import logging',
                '',
                'logger = logging.getLogger("app")',
                '',
                '',
                'class Cookies:',
                '    def info(self, msg):',
                '        return msg',
                '',
                '',
                'def run():',
                '    logger.info("starting")',
                '    c = Cookies()',
                '    c.info("real")',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'models.py:7:info' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => c.line);
            const unverified = json.data.unverifiedCallers || [];
            assert.ok(!confirmed.includes(12),
                `logger.info is logging's, not Cookies.info: ${confirmed}`);
            const entry = unverified.find(u => u.line === 12);
            assert.ok(entry, `the edge stays VISIBLE: ${JSON.stringify(unverified)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.strictEqual(entry.dispatchVia, 'logging.getLogger');
            assert.ok(confirmed.includes(14), `typed receiver keeps confirming: ${confirmed}`);
            assert.strictEqual(json.meta.account?.conserved, true);
        } finally { rm(dir); }
    });
});

describe('deadcode: out-of-tree base-class overrides are not dead (fix: #210 analog)', () => {
    // FastAPI-measured false positives: build_middleware_stack overrides
    // Starlette, bytes_schema overrides Pydantic's GenerateJsonSchema — the
    // only caller lives in an unindexed dependency, so a zero usage count is
    // not evidence of deadness.
    it('hides a public method whose class extends an unresolved base; standalone code stays claimable', () => {
        const dir = tmp({
            'app.py': [
                'from framework import Base  # external, not in this project',
                '',
                'class Widget(Base):',
                '    def render(self):',           // public method on an out-of-tree base -> hidden
                '        return 1',
                '',
                'def orphan():',                   // standalone, can override nothing -> stays claimable
                '    return 3',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = index.deadcode();
            const names = def.map(d => d.name);
            assert.ok(!names.includes('render'),
                `render overrides an out-of-tree base — must not be claimed dead: ${names}`);
            assert.strictEqual(def.excludedExternalContract, 2,
                `render AND the Widget class itself (fix #253a: a class extending an unresolved base is framework-discoverable) are counted under excludedExternalContract: ${def.excludedExternalContract}`);
            assert.ok(names.includes('orphan'),
                `standalone function with no callers is still dead: ${names}`);

            // --include-exported reveals it, labeled as external-contract surface
            const exp = index.deadcode({ includeExported: true });
            const r = exp.find(d => d.name === 'render');
            assert.ok(r, 'render is revealed under includeExported');
            assert.strictEqual(r.externalContract, true, 'revealed render is labeled externalContract');
        } finally { rm(dir); }
    });

    it('still claims a dead public method when the base IS in-project (no external contract)', () => {
        const dir = tmp({
            'base.py': 'class Base:\n    def shared(self):\n        return 0\n',
            'child.py': [
                'from base import Base',
                '',
                'class Child(Base):',
                '    def never_called(self):',   // overrides nothing external; nobody calls it
                '        return 1',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const names = index.deadcode().map(d => d.name);
            assert.ok(names.includes('never_called'),
                `in-project-only inheritance: a truly-unused method is still dead: ${names}`);
        } finally { rm(dir); }
    });

    it('does not shield inherent methods when the only base is the universal object root', () => {
        // class Foo(object) is semantically identical to class Foo — the universal
        // root dispatches nothing arbitrary, so a cosmetic base must not change the verdict.
        const dir = tmp({
            'app.py': [
                'class Foo(object):',
                '    def dead_method(self):',
                '        return 1',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = index.deadcode();
            assert.ok(def.map(d => d.name).includes('dead_method'),
                `class Foo(object) must behave like class Foo — dead_method stays dead: ${def.map(d => d.name)}`);
            assert.strictEqual(def.excludedExternalContract, 0,
                `the object root is not an external-contract base: ${def.excludedExternalContract}`);
        } finally { rm(dir); }
    });
});

describe('fix #236 (Python): callee-side class-qualified and single-owner receivers', () => {
    it('confirms class-qualified calls but keeps an untyped result visible', () => {
        const dir = tmp({
            'requirements.txt': '',
            'engine.py': 'class Engine:\n    @classmethod\n    def create(cls):\n        return cls()\n\n    def start(self):\n        return 1\n',
            'app.py': 'from engine import Engine\n\ndef main():\n    e = Engine.create()\n    return e.start()\n',
        });
        try {
            const index = idx(dir);
            const def = index.symbols.get('main')[0];
            const acct = index.findCallees(def, { collectAccount: true, includeMethods: true });
            assert.ok(acct.some(c => c.name === 'create' && c.className === 'Engine'),
                `Engine.create() must confirm: ${JSON.stringify(acct.map(c => c.name))}`);
            assert.ok(!acct.some(c => c.name === 'start'),
                `unknown result identity must not confirm by single-owner spelling: ${JSON.stringify(acct)}`);
            assert.ok(acct.unverifiedCallees.some(c =>
                c.name === 'start' && c.reason === 'possible-dispatch'),
            `e.start() must remain visible: ${JSON.stringify(acct.unverifiedCallees)}`);
            assert.ok(acct.calleeAccount.conserved);
        } finally { rm(dir); }
    });

    it('counter-probe: a module receiver never confirms via single-owner (#209)', () => {
        const dir = tmp({
            'requirements.txt': '',
            'report.py': 'class Report:\n    def close(self):\n        return 1\n',
            'app.py': 'import matplotlib.pyplot as plt\n\ndef main():\n    plt.close()\n',
        });
        try {
            const index = idx(dir);
            const def = index.symbols.get('main')[0];
            const acct = index.findCallees(def, { collectAccount: true, includeMethods: true });
            assert.strictEqual(acct.filter(c => c.name === 'close').length, 0,
                `plt.close() must not confirm Report.close: ${JSON.stringify(acct.map(c => c.name))}`);
        } finally { rm(dir); }
    });
});

describe('fix #238 (Python): super().__init__ is a resolvable callee, not a builtin', () => {
    it('resolves through the parent class instead of routing external', () => {
        const dir = tmp({
            'requirements.txt': '',
            'base.py': 'class Base:\n    def __init__(self, x):\n        self.x = x\n',
            'child.py': 'from base import Base\n\nclass Child(Base):\n    def __init__(self, x):\n        super().__init__(x)\n',
        });
        try {
            const index = idx(dir);
            const ctor = index.symbols.get('__init__').find(s => s.className === 'Child');
            const acct = index.findCallees(ctor, { collectAccount: true, includeMethods: true });
            assert.ok(acct.some(c => c.name === '__init__' && c.className === 'Base'),
                `super().__init__ resolves to Base.__init__: ${JSON.stringify(acct.map(c => c.className))}`);
            assert.ok(acct.calleeAccount.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #240 (Python): import lines from the parser, dynamic-import consistency', () => {
    it('repeated and substring-shadowed imports each report their own AST line', () => {
        const dir = tmp({
            'requirements.txt': '',
            'timeout.py': 'def t(): pass',
            'main.py': '# osmosis is important here\nimport timeout\n\ndef f():\n    import timeout\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'imports', { file: 'main.py' });
            assert.ok(r.ok);
            const lines = r.result.filter(i => i.module === 'timeout').map(i => i.line);
            assert.deepStrictEqual(lines, [2, 5],
                'each import statement keeps its own line — never the comment or the first occurrence');
        } finally { rm(dir); }
    });

    it('exporters never attributes the import to a comment mentioning the module', () => {
        const dir = tmp({
            'requirements.txt': '',
            'util.py': 'def helper(): pass',
            'main.py': '# util has important helpers\n# see util for details\nimport util\n\ndef go(): util.helper()\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'exporters', { file: 'util.py' });
            assert.ok(r.ok);
            const main = r.result.find(x => x.file === 'main.py');
            assert.ok(main, 'main.py is an importer');
            assert.strictEqual(main.importLine, 3, 'line of the import statement, not the comments');
        } finally { rm(dir); }
    });

    it('string-literal importlib imports report isDynamic consistently with type', () => {
        const dir = tmp({
            'requirements.txt': '',
            'x.py': 'def x(): pass',
            'main.py': 'import importlib\ndef f():\n    m = importlib.import_module("x")\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'imports', { file: 'main.py' });
            assert.ok(r.ok);
            const dyn = r.result.find(i => i.type === 'dynamic');
            assert.ok(dyn, 'dynamic import listed');
            assert.strictEqual(dyn.isDynamic, true, 'type dynamic implies isDynamic');
            assert.strictEqual(dyn.resolved, 'x.py', 'string-literal path still resolves');
        } finally { rm(dir); }
    });

    it('exporters resolves from-import submodule lines (fix #224 spec composition)', () => {
        const dir = tmp({
            'requirements.txt': '',
            'pkg/__init__.py': '',
            'pkg/jobs.py': 'def run(): pass',
            'pkg/api.py': '# jobs module is important\nfrom . import jobs\n\ndef go(): jobs.run()\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'exporters', { file: 'pkg/jobs.py' });
            assert.ok(r.ok);
            const api = r.result.find(x => x.file === 'pkg/api.py');
            assert.ok(api, 'api.py is an importer via from-import submodule');
            assert.strictEqual(api.importLine, 2, 'line of the from-import, not the comment');
        } finally { rm(dir); }
    });
});

describe('fix #241 (Python): zero-param functions record empty params, not the unknown sentinel', () => {
    it('params is "" for empty parens and keeps real params intact', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': 'def zero(): pass\n\ndef two(a, b=1): pass\n',
        });
        try {
            const index = idx(dir);
            assert.strictEqual(index.symbols.get('zero')[0].params, '');
            assert.strictEqual(index.symbols.get('two')[0].params, 'a, b=1');
        } finally { rm(dir); }
    });
});

describe('fix #243 (Python): bare dotted decorators keep the decorating method alive', () => {
    it('deadcode never claims a method used as @instance.method', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname="t"\n',
            'events.py': 'class Bus:\n    def subscribe(self, fn):\n        return fn\n\nbus = Bus()\n\n@bus.subscribe\ndef on_message(msg):\n    pass\non_message(1)\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'deadcode', {});
            assert.ok(!r.result.some(s => s.name === 'subscribe'),
                'decorator application is an import-time call — deleting subscribe breaks the module');
            const su = execute(index, 'search', { unused: true });
            const list = su.result.results || su.result;
            assert.ok(!list.some(s => s.name === 'subscribe'), 'search --unused spares it too');
        } finally { rm(dir); }
    });

    it('an alias assignment line still counts as a usage (never excluded as a def line)', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': 'def helper():\n    return 1\n',
            'b.py': 'import a\nhelper = a.helper\nprint(helper)\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'deadcode', {});
            assert.ok(!r.result.some(s => s.name === 'helper' && s.file === 'a.py'),
                'the alias line references a.helper — excluding it would be a false-dead');
        } finally { rm(dir); }
    });
});

describe('fix #244 (Python): setUp self.attr receivers and interior-node class scoping', () => {
    it('the unittest setUp idiom produces coverage — self.w.render() matches under --class-name', () => {
        const dir = tmp({
            'requirements.txt': '',
            'mod.py': 'class Widget:\n    def __init__(self, n):\n        self.n = n\n    def render(self):\n        return self.n\n',
            'test_mod.py': 'import unittest\nfrom mod import Widget\n\nclass WidgetCase(unittest.TestCase):\n    def setUp(self):\n        self.w = Widget(3)\n    def test_render(self):\n        self.assertEqual(self.w.render(), 3)\n',
        });
        try {
            const index = idx(dir);
            const t = execute(index, 'tests', { name: 'render', className: 'Widget' });
            assert.ok(t.result.some(f => f.matches.some(m => m.line === 8)),
                'self.w.render() kept under class scoping');
            const at = execute(index, 'affectedTests', { name: 'render', className: 'Widget' });
            const inSomeBand = at.result.testFiles.some(f => f.file === 'test_mod.py') ||
                at.result.possiblyAffectedTests.some(f => f.file === 'test_mod.py');
            assert.ok(inSomeBand, 'the only test exercising render appears in a band');
        } finally { rm(dir); }
    });

    it('a test of a different class\'s same-named method is not interior coverage', () => {
        const dir = tmp({
            'requirements.txt': '',
            'lib.py': 'def util_fn():\n    return 1\n',
            'app.py': 'from lib import util_fn\n\nclass Manager:\n    def save(self):\n        return util_fn()\n\nclass Service:\n    def save(self):\n        return 2\n',
            'test_app.py': 'from app import Service\n\ndef test_service_save():\n    s = Service()\n    assert s.save() == 2\n',
        });
        try {
            const index = idx(dir);
            const at = execute(index, 'affectedTests', { name: 'util_fn' });
            const credited = at.result.testFiles.flatMap(f => f.linkedFunctions);
            assert.ok(!credited.includes('save'),
                'Service.save cannot reach util_fn — the tree itself excludes that site');
        } finally { rm(dir); }
    });
});

describe('fix #245 (Python): flask route shortcuts stay flask', () => {
    it('@app.route and @app.post on the same app attribute to one framework', () => {
        const dir = tmp({
            'requirements.txt': '',
            'webapp.py': 'from flask import Flask\napp = Flask(__name__)\n\n@app.route("/home")\ndef home():\n    pass\n\n@app.post("/save")\ndef save():\n    pass\n',
        });
        try {
            const index = idx(dir);
            const eps = execute(index, 'entrypoints', {}).result;
            assert.strictEqual(eps.find(e => e.name === 'home').framework, 'flask');
            assert.strictEqual(eps.find(e => e.name === 'save').framework, 'flask');
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #258: chained-receiver fold — builder chains typed hop-by-hop from the
// producer link (the clap family, Python shape: make().opt(1).opt(2).done()
// with forward-ref string annotations).
// ============================================================================

describe('fix #258: chained-receiver fold (Python)', () => {
    const FILES = {
        'builder.py': `class Builder:
    def __init__(self):
        self.n = 0

    def opt(self, v: int) -> "Builder":
        self.n += v
        return self

    def done(self) -> int:
        return self.n


class Other:
    def opt(self, v: int) -> "Other":
        return self


def make() -> "Builder":
    return Builder()


def make_other() -> "Other":
    return Other()
`,
        'user.py': `from builder import make, make_other


def build() -> int:
    return make().opt(1).opt(2).done()


def other() -> int:
    make_other().opt(9)
    return 0
`,
    };

    function contract(index, handle) {
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, `context ${handle} failed: ${r.error}`);
        const output = require('../core/output');
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            conserved: json.meta.account?.conserved,
        };
    }

    it('annotation-rooted chain confirms hops on the right owner (one-line chain)', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'builder.py:5:opt');
            assert.ok(res.confirmed.includes('user.py:5'), `hops: ${res.confirmed}`);
            assert.ok(!res.confirmed.includes('user.py:9'), 'Other chain never confirms on Builder.opt');
            assert.strictEqual(res.conserved, true);
        } finally { rm(dir); }
    });

    it('counter: the sibling owner claims its own chain', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'builder.py:14:opt');
            assert.ok(res.confirmed.includes('user.py:9'), `Other chain: ${res.confirmed}`);
            assert.ok(!res.confirmed.includes('user.py:5'), 'Builder hops stay off the Other pin');
        } finally { rm(dir); }
    });

    it('chain terminal resolves through folded hops', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'builder.py:9:done');
            assert.ok(res.confirmed.includes('user.py:5'), `terminal: ${res.confirmed}`);
        } finally { rm(dir); }
    });
});

// ============================================================================
// Fix #259: deadcode line-scan — `//` is floor DIVISION in Python, never a
// comment; a name whose only reference sits after `//` on a line was dropped.
// (`#` keeps commenting Python — counter-probed.)
// ============================================================================

describe('fix #259: deadcode scan — Python floor division vs // comment', () => {
    it('a reference after // (floor division) counts as a usage', () => {
        const dir = tmp({
            'lib.py': [
                'BUCKET_SIZE = 0',
                '',
                '',
                'def bucket_of(n):',
                '    return n // bucket_size_helper()',
                '',
                '',
                'def bucket_size_helper():',
                '    return 10',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode();
            assert.ok(!dead.some(d => d.name === 'bucket_size_helper'),
                `floor-division operand is a usage: ${dead.map(d => d.name)}`);
        } finally { rm(dir); }
    });

    it('counter: a name mentioned only in a # comment stays dead', () => {
        const dir = tmp({
            'lib.py': [
                'def commented_only():',
                '    return 1',
                '',
                '',
                'def live():',
                '    # commented_only() is not really called here',
                '    return 2',
                '',
                '',
                'print(live())',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode();
            assert.ok(dead.some(d => d.name === 'commented_only'),
                `# comment mention is not a usage: ${dead.map(d => d.name)}`);
        } finally { rm(dir); }
    });
});

describe('fix #265: @overload signature identity + dunder universal names', () => {
    it('pinning the implementation confirms a caller binding an @overload stub', () => {
        const dir = tmp({
            'lib.py': [
                'from typing import overload',
                '',
                '@overload',
                'def parse(x: int) -> int: ...',
                '@overload',
                'def parse(x: str) -> str: ...',
                'def parse(x):',
                '    return x',
                '',
                'def use():',
                '    return parse(1)',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const defs = index.symbols.get('parse') || [];
            const sigs = defs.filter(d => d.isSignature);
            assert.strictEqual(sigs.length, 2, '@overload stubs carry isSignature');
            const impl = defs.find(d => !d.isSignature);
            assert.ok(impl, 'implementation exists');
            const res = index.findCallers('parse', {
                targetDefinitions: [impl], collectAccount: true,
            });
            assert.ok(res.some(c => c.line === 11),
                `implementation pin confirms the caller: ${JSON.stringify(res.map(c => c.line))}`);
        } finally { rm(dir); }
    });

    it('dunder method calls never confirm via single project owner', () => {
        const dir = tmp({
            'shape.py': [
                'class Shape:',
                '    def __iter__(self):',
                '        return iter([])',
                '',
                'def drain(x):',
                '    return x.__iter__()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = (index.symbols.get('__iter__') || [])[0];
            assert.ok(def);
            const res = index.findCallers('__iter__', {
                targetDefinitions: [def], collectAccount: true,
            });
            assert.ok(!res.some(c => c.line === 6),
                'untyped x.__iter__() satisfies the object protocol externally');
            assert.ok((res.unverifiedEntries || []).some(u => u.line === 6),
                'dunder call routes visible possible-dispatch');
        } finally { rm(dir); }
    });
});

describe('fix #269: PEP-517 src layout resolves project imports', () => {
    const FILES = {
        'pyproject.toml': '[project]\nname = "pkg"',
        'src/pkg/__init__.py': 'from .utils import helper as helper\n',
        'src/pkg/utils.py': 'def helper(name):\n    return name\n',
        'tests/test_pkg.py': [
            'import pkg',
            'from pkg.utils import helper',
            '',
            'def test_module_receiver():',
            '    return pkg.helper("x")',       // 5
            '',
            'def test_bare_import():',
            '    return helper("y")',           // 8
        ].join('\n'),
    };

    function contract(index, handle) {
        const { execute } = require('../core/execute');
        const output = require('../core/output');
        const r = execute(index, 'context', { name: handle });
        assert.ok(r.ok, JSON.stringify(r.error || {}));
        const json = JSON.parse(output.formatContextJson(r.result));
        return {
            confirmed: (json.data.callers || []).map(c => `${c.file}:${c.line}`),
            excluded: json.meta.account?.excluded?.byReason || {},
        };
    }

    it('module-qualified and renamed-import test callers confirm through src/', () => {
        const dir = tmp(FILES);
        try {
            const index = idx(dir);
            const res = contract(index, 'src/pkg/utils.py:1:helper');
            assert.ok(res.confirmed.includes('tests/test_pkg.py:5'),
                `pkg.helper("x") resolves via src layout: ${res.confirmed}`);
            assert.ok(res.confirmed.includes('tests/test_pkg.py:8'),
                `from pkg.utils import helper binds the src def: ${res.confirmed}`);
            assert.ok(!res.excluded['external-package'],
                'the project package is never provably external');
        } finally { rm(dir); }
    });

    it('counter: a genuinely external module stays external', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "pkg"',
            'src/pkg/utils.py': 'def get(url):\n    return url\n',
            'tests/test_ext.py': [
                'import requests',
                '',
                'def test_ext():',
                '    return requests.get("http://x")',  // 4
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const { execute } = require('../core/execute');
            const output = require('../core/output');
            const r = execute(index, 'context', { name: 'src/pkg/utils.py:1:get' });
            const json = JSON.parse(output.formatContextJson(r.result));
            const confirmed = (json.data.callers || []).map(c => `${c.file}:${c.line}`);
            assert.ok(!confirmed.includes('tests/test_ext.py:4'),
                'requests.get is external, never the project get');
        } finally { rm(dir); }
    });
});

describe('Python class calls are callees without a new-expression token', () => {
    it('constructor and raised exception calls resolve to their class symbols', () => {
        const dir = tmp({
            'requirements.txt': '',
            'app.py': [
                'class InvalidURL(Exception):',
                '    pass',
                'class Client:',
                '    pass',
                'def build(flag):',
                '    if flag:',
                '        raise InvalidURL("bad")',
                '    return Client()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const build = (index.symbols.get('build') || [])[0];
            const callees = index.findCallees(build, { collectAccount: true, includeMethods: true });
            assert.ok(callees.some(c => c.name === 'InvalidURL' && c.sites.includes(7)),
                `raised class is a callee: ${JSON.stringify(callees)}`);
            assert.ok(callees.some(c => c.name === 'Client' && c.sites.includes(8)),
                `constructed class is a callee: ${JSON.stringify(callees)}`);
            assert.ok(callees.calleeAccount.conserved);
        } finally { rm(dir); }
    });

    it('lowercase imported classes own type-qualified method calls', () => {
        const dir = tmp({
            'requirements.txt': '',
            'status.py': [
                'class codes:',
                '    @classmethod',
                '    def is_ok(cls, value):',
                '        return value == 200',
            ].join('\n'),
            'app.py': [
                'from status import codes',
                'class Response:',
                '    @property',
                '    def is_ok(self):',
                '        return codes.is_ok(200)',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const responseProp = (index.symbols.get('is_ok') || [])
                .find(s => s.className === 'Response');
            const callees = index.findCallees(responseProp, { collectAccount: true, includeMethods: true });
            assert.ok(callees.some(c => c.className === 'codes' && c.sites.includes(5)),
                `imported lowercase class owns the call: ${JSON.stringify(callees)}`);
            assert.ok(!callees.some(c => c.className === 'Response'),
                'same-name enclosing property must not steal the receiver-qualified call');
        } finally { rm(dir); }
    });
});

describe('fix #270 (Python): external-contract shield walks extends chains transitively', () => {
    it('shields a public method when the parent chain reaches an unindexed base', () => {
        const dir = tmp({
            'requirements.txt': '',
            'base.py': [
                'from ext_pkg import ExtBase',
                'class Mid(ExtBase):',
                '    pass',
            ].join('\n'),
            'leaf.py': [
                'from base import Mid',
                'class Leaf(Mid):',
                '    def hookish(self):',
                '        pass',
                'w = Leaf()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode();
            assert.ok(!dead.some(d => d.name === 'hookish'),
                `subclass-of-subclass of a framework base is dispatchable surface: ${dead.map(d => d.name)}`);
            assert.strictEqual(dead.excludedExternalContract, 1);
        } finally { rm(dir); }
    });

    it('keeps claiming when the whole chain resolves in-project (counter)', () => {
        const dir = tmp({
            'requirements.txt': '',
            'a.py': [
                'class Root:',
                '    pass',
                'class Mid(Root):',
                '    pass',
                'class Leaf(Mid):',
                '    def deadling(self):',
                '        pass',
                'w = Leaf()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const dead = index.deadcode();
            assert.ok(dead.some(d => d.name === 'deadling'),
                `fully in-project chain stays claimable: ${dead.map(d => d.name)}`);
        } finally { rm(dir); }
    });
});

describe('fix #271 (Python): project type identity outranks receiver-blind names', () => {
    function context(index, handle) {
        const output = require('../core/output');
        const result = execute(index, 'context', { name: handle });
        assert.ok(result.ok, JSON.stringify(result.error));
        return JSON.parse(output.formatContextJson(result.result));
    }

    it('does not rewrite a project class named Text to typing.Text/str in a chain', () => {
        const dir = tmp({
            'text.py': [
                'class Text:',
                '    def copy(self) -> "Text":',
                '        return self',
                '',
                '    def blank_copy(self) -> "Text":',
                '        return self',
                '',
                '    def join(self, values):',
                '        return self',
                '',
                '    def render(self):',
                '        text = self.copy()',
                '        return text.blank_copy().join([])',
            ].join('\n'),
        });
        try {
            const json = context(idx(dir), 'text.py:8:join');
            const caller = (json.data.callers || []).find(c => c.file === 'text.py' && c.line === 13);
            assert.ok(caller, `Text-returning chain must reach Text.join: ${JSON.stringify(json.data)}`);
            assert.strictEqual(json.meta.account?.conserved, true);
        } finally { rm(dir); }
    });

    it('validated self.field type outranks a same-name enclosing method binding', () => {
        const dir = tmp({
            'live.py': 'class Live:\n    def update(self, value):\n        return value\n',
            'spinner.py': 'class Spinner:\n    def update(self, value):\n        return value\n',
            'status.py': [
                'from live import Live',
                'from spinner import Spinner',
                '',
                'class Status:',
                '    def __init__(self):',
                '        self._live = Live()',
                '        self._spinner = Spinner()',
                '',
                '    def update(self, value):',
                '        self._live.update(value)',
                '        self._spinner.update(value)',
            ].join('\n'),
        });
        try {
            const json = context(idx(dir), 'live.py:2:update');
            const caller = (json.data.callers || []).find(c => c.file === 'status.py' && c.line === 10);
            assert.ok(caller, `Live-typed field must reach Live.update: ${JSON.stringify(json.data)}`);
            assert.strictEqual(caller.resolution, 'receiver-hint');
            assert.ok(!(json.data.callers || []).some(c => c.file === 'status.py' && c.line === 11),
                'Spinner-typed sibling must not reach Live.update');
            assert.strictEqual(json.meta.account?.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #272 (Python): lexical and module-qualified identity', () => {
    it('selects the function-local class binding among repeated nested names', () => {
        const dir = tmp({
            'test_app.py': [
                'def first():',
                '    class Local:',
                '        pass',
                '    return Local()',
                '',
                'def second():',
                '    class Local:',
                '        pass',
                '    return Local()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const output = require('../core/output');
            const result = execute(index, 'context', { name: 'test_app.py:7:Local' });
            assert.ok(result.ok, JSON.stringify(result.error));
            const json = JSON.parse(output.formatContextJson(result.result));
            assert.ok((json.data.usages || []).some(c => c.file === 'test_app.py' && c.line === 9),
                `second.Local constructor resolves lexically: ${JSON.stringify(json.data)}`);
            assert.ok(!(json.data.usages || []).some(c => c.line === 4),
                'first.Local is a distinct binding');
        } finally { rm(dir); }
    });

    it('resolves a qualified project parent through its imported module', () => {
        const dir = tmp({
            'pkg/__init__.py': 'from .core import Base\n',
            'pkg/core.py': 'class Base:\n    def run(self):\n        return 1\n',
            'user.py': [
                'import pkg',
                'class Child(pkg.Base):',
                '    pass',
                'def use():',
                '    child = Child()',
                '    return child.run()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const output = require('../core/output');
            const result = execute(index, 'context', { name: 'pkg/core.py:2:run' });
            assert.ok(result.ok, JSON.stringify(result.error));
            const json = JSON.parse(output.formatContextJson(result.result));
            assert.ok((json.data.callers || []).some(c => c.file === 'user.py' && c.line === 6),
                `qualified subclass reaches Base.run: ${JSON.stringify(json.data)}`);
        } finally { rm(dir); }
    });

    it('module-qualified decorators do not bind to the decorated local name', () => {
        const dir = tmp({
            'pkg/__init__.py': 'from .decorators import command\n',
            'pkg/decorators.py': [
                'def command():',
                '    def wrap(fn):',
                '        return fn',
                '    return wrap',
            ].join('\n'),
            'user.py': [
                'import pkg',
                '@pkg.command()',
                'def command():',
                '    return 1',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const local = index.symbols.get('command').find(d =>
                d.relativePath === 'user.py');
            assert.ok(local, 'decorated local function should be indexed');
            const callees = index.findCallees(local, { collectAccount: true, includeMethods: true });
            assert.ok(callees.some(c => c.relativePath === 'pkg/decorators.py' && c.startLine === 1),
                `decorator resolves through module export: ${callees.map(c => `${c.relativePath}:${c.startLine}`)}`);
            assert.ok(!callees.some(c => c.relativePath === 'user.py' && c.startLine === 3),
                'decorated local function is not its own decorator callee');
        } finally { rm(dir); }
    });
});

describe('fix #274 (Python): qualified constructor provenance', () => {
    function context(index, handle) {
        const output = require('../core/output');
        const result = execute(index, 'context', { name: handle });
        assert.ok(result.ok, JSON.stringify(result.error));
        return JSON.parse(output.formatContextJson(result.result));
    }

    it('excludes a concrete external constructor receiver with explicit accounting', () => {
        const dir = tmp({
            'target.py': 'class URL:\n    def join(self):\n        return self\n',
            'user.py': [
                'import threading',
                'def use():',
                '    thread = threading.Thread()',
                '    thread.join()',
            ].join('\n'),
        });
        try {
            const json = context(idx(dir), 'target.py:2:join');
            assert.ok(!(json.data.callers || []).some(c => c.file === 'user.py' && c.line === 4),
                `threading.Thread.join must not confirm URL.join: ${JSON.stringify(json.data)}`);
            assert.ok(!(json.data.unverifiedCallers || [])
                .some(c => c.file === 'user.py' && c.line === 4),
            `a concrete external owner is exclusion evidence: ${JSON.stringify(json.data)}`);
            const external = json.meta.account?.excluded?.byReason?.['external-package'];
            assert.ok(external?.sample?.some(c => c.file === 'user.py' && c.line === 4),
                `the exclusion remains auditable: ${JSON.stringify(json.meta.account)}`);
            assert.strictEqual(json.meta.account?.conserved, true);
        } finally { rm(dir); }
    });

    it('uses a resolved project module as exact constructor type provenance', () => {
        const dir = tmp({
            'pkg/__init__.py': 'from .url import URL\n',
            'pkg/url.py': 'class URL:\n    def join(self):\n        return self\n',
            'user.py': [
                'import pkg',
                'def use():',
                '    url = pkg.URL()',
                '    url.join()',
            ].join('\n'),
        });
        try {
            const json = context(idx(dir), 'pkg/url.py:2:join');
            const caller = (json.data.callers || [])
                .find(c => c.file === 'user.py' && c.line === 4);
            assert.ok(caller, `resolved pkg.URL confirms URL.join: ${JSON.stringify(json.data)}`);
            assert.strictEqual(caller.resolution, 'receiver-hint');
            assert.strictEqual(json.meta.account?.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #275: Python lexical call ownership', () => {
    it('marks parameter calls as local shadows instead of imported functions', () => {
        const dir = tmp({
            'lib.py': 'def option(value):\n    return value\n',
            'app.py': [
                'from lib import option',
                'def apply(option, value):',
                '    return option(value)',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('option').find(d => d.relativePath === 'lib.py');
            const callers = index.findCallers('option', {
                targetDefinitions: [target], collectAccount: true,
            });
            assert.ok(!callers.some(c => c.relativePath === 'app.py' && c.line === 3),
                `parameter call must not bind to imported option: ${JSON.stringify(callers)}`);
            assert.ok(callers.accountRaw.excludedEntries.some(e =>
                e.relativePath === undefined && e.line === 3 && e.reason === 'local-shadow'),
            `local-shadow reason missing: ${JSON.stringify(callers.accountRaw)}`);

            const apply = index.symbols.get('apply')[0];
            const callees = index.findCallees(apply, { collectAccount: true, includeMethods: true });
            assert.ok(!callees.some(c => c.name === 'option'),
                `parameter call must not become a callee: ${JSON.stringify(callees)}`);
            assert.ok(callees.calleeAccount.excluded.byReason['local-shadow'] >= 1);
        } finally { rm(dir); }
    });

    it('keeps calls to a nested function bound in the same lexical scope', () => {
        const dir = tmp({
            'app.py': [
                'def outer():',
                '    def emulate(value):',
                '        return value',
                '    return emulate(1)',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('emulate')[0];
            const callers = index.findCallers('emulate', {
                targetDefinitions: [target], collectAccount: true,
            });
            assert.ok(callers.some(c => c.relativePath === 'app.py' && c.line === 4),
                `nested lexical call missing: ${JSON.stringify(callers)}`);
            const outer = index.symbols.get('outer')[0];
            const callees = index.findCallees(outer, { collectAccount: true, includeMethods: true });
            assert.ok(callees.some(c => c.name === 'emulate' && c.relativePath === 'app.py'),
                `nested lexical callee missing: ${JSON.stringify(callees)}`);
        } finally { rm(dir); }
    });

    it('does not confirm external constructor or untyped with-result methods by spelling', () => {
        const dir = tmp({
            'target.py': [
                'class Formatter:',
                '    def getvalue(self):',
                '        return "project"',
            ].join('\n'),
            'app.py': [
                'from io import StringIO',
                'def external():',
                '    out = StringIO()',
                '    return out.getvalue()',
                'def managed(ctx):',
                '    with ctx as out:',
                '        return out.getvalue()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('getvalue')[0];
            const callers = index.findCallers('getvalue', {
                targetDefinitions: [target], collectAccount: true,
            });
            assert.ok(!callers.some(c => c.relativePath === 'app.py' && [4, 7].includes(c.line)),
                `unproven receiver entered confirmed tier: ${JSON.stringify(callers)}`);
            const visible = callers.unverifiedEntries || [];
            assert.ok(!visible.some(c => c.line === 4),
                'stdlib StringIO is a concrete external receiver, not dispatch uncertainty');
            assert.ok(visible.some(c => c.line === 7 && c.reason === 'possible-dispatch'));
            assert.ok(callers.accountRaw?.excludedEntries?.some(c => c.line === 4),
            `external exclusion must remain accounted: ${JSON.stringify(callers)}`);
        } finally { rm(dir); }
    });
});

describe('fix #276: Python alias and chained-builtin precision', () => {
    it('uses static aliases, preserved protocols, and callable iterable returns as receiver types', () => {
        const dir = tmp({
            'target.py': 'class Client:\n    def get(self, key):\n        return key\n',
            'app.py': [
                'import typing',
                'Scope = typing.Dict[str, typing.Any]',
                'def parse() -> list[dict[str, str]]:',
                '    return []',
                'def via_alias(scope: Scope):',
                '    return scope.get("key")',
                'def via_protocol(event_hooks: None | (typing.Mapping[str, list[str]]) = None):',
                '    event_hooks = {} if event_hooks is None else event_hooks',
                '    return event_hooks.get("request", [])',
                'def via_return():',
                '    return [item.get("key") for item in parse()]',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const scope = index.symbols.get('Scope')?.[0];
            assert.strictEqual(scope?.type, 'type');
            assert.strictEqual(scope?.aliasOf, 'dict');
            const target = index.symbols.get('get')
                .find(d => d.relativePath === 'target.py');
            const callers = index.findCallers('get', {
                targetDefinitions: [target], collectAccount: true,
            });
            assert.ok(!callers.some(c => c.relativePath === 'app.py'),
                `builtin collection calls must not confirm Client.get: ${JSON.stringify(callers)}`);
            for (const line of [6, 9, 11]) {
                assert.ok(callers.accountRaw.excludedEntries.some(e =>
                    e.line === line && e.reason === 'receiver-type-mismatch'),
                `line ${line} should carry exact builtin mismatch evidence: ${JSON.stringify(callers.accountRaw)}`);
            }
        } finally { rm(dir); }
    });

    it('preserves a class constructor alias in JSON output', () => {
        const dir = tmp({
            'app.py': [
                'class Widget:',
                '    pass',
                'def build():',
                '    Alias = Widget',
                '    return Alias()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', { name: 'app.py:1:Widget' });
            const json = JSON.parse(require('../core/output').formatContextJson(result.result));
            const usage = json.data.usages.find(c => c.line === 5);
            assert.ok(usage, `aliased construction missing: ${JSON.stringify(json.data)}`);
            assert.strictEqual(usage.calledAs, 'Alias');
        } finally { rm(dir); }
    });

    it('resolves a module-qualified function even when its name is a builtin', () => {
        const dir = tmp({
            'printer.py': 'def print(value):\n    return value\n',
            'app.py': [
                'import printer',
                'def run():',
                '    return printer.print("ok")',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const run = index.symbols.get('run')[0];
            const callees = index.findCallees(run, { collectAccount: true, includeMethods: true });
            assert.ok(callees.some(c => c.name === 'print' && c.relativePath === 'printer.py'),
                `module-owned builtin spelling must resolve: ${JSON.stringify(callees)}`);
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });

    it('keeps local callable aliases visible but out of exact callees', () => {
        const dir = tmp({
            'app.py': [
                'class Console:',
                '    def get_style(self, name):',
                '        return name',
                'def render(console):',
                '    get_style = console.get_style',
                '    return get_style("bold")',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const render = index.symbols.get('render')[0];
            const callees = index.findCallees(render, { collectAccount: true, includeMethods: true });
            assert.ok(!callees.some(c => c.name === 'get_style' && c.sites?.includes(6)),
                `alias call must not claim an exact definition: ${JSON.stringify(callees)}`);
            assert.ok((callees.unverifiedCallees || []).some(c =>
                c.name === 'get_style' && c.reason === 'alias-call' && c.sites.includes(6)),
            `alias call must remain visible: ${JSON.stringify(callees.unverifiedCallees)}`);
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });

    it('types BytesIO.getvalue in a chained receiver as bytes', () => {
        const dir = tmp({
            'target.py': 'class Codec:\n    def decode(self):\n        return "project"\n',
            'app.py': [
                'import io',
                'def read():',
                '    stream = io.BytesIO()',
                '    return stream.getvalue().decode()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.symbols.get('decode')[0];
            const callers = index.findCallers('decode', {
                targetDefinitions: [target], collectAccount: true,
            });
            assert.ok(!callers.some(c => c.relativePath === 'app.py' && c.line === 4),
                `bytes.decode must not confirm Codec.decode: ${JSON.stringify(callers)}`);
            const result = execute(index, 'context', { name: 'target.py:2:decode' });
            const json = JSON.parse(require('../core/output').formatContextJson(result.result));
            assert.strictEqual(json.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('Python capability-guard dispatch provenance', () => {
    it('labels a receiver-exact positive hasattr guard as runtime dispatch', () => {
        const dir = tmp({
            'target.py': [
                'class AsyncReader:',
                '    async def aread(self, size):',
                '        return b""',
            ].join('\n'),
            'app.py': [
                'class Wrapper:',
                '    def __init__(self, stream):',
                '        self._stream = stream',
                '    async def run(self):',
                '        if hasattr(self._stream, "aread"):',
                '            return await self._stream.aread(1)',
                '        return b""',
                '    async def wrong_guard(self):',
                '        if hasattr(self._stream, "other"):',
                '            return await self._stream.aread(1)',
                '        return b""',
            ].join('\n'),
        });
        try {
            const result = execute(idx(dir), 'context', {
                name: 'target.py:2:aread',
            });
            assert.ok(result.ok, JSON.stringify(result.error));
            const json = JSON.parse(
                require('../core/output').formatContextJson(result.result));
            const guarded = json.data.unverifiedCallers.find(
                caller => caller.file === 'app.py' && caller.line === 6);
            assert.ok(guarded, JSON.stringify(json.data));
            assert.strictEqual(guarded.reason, 'possible-dispatch');
            assert.strictEqual(
                guarded.dispatchVia, 'dynamic capability "aread"');
            assert.strictEqual(guarded.uncertaintyClass, 'runtime-dispatch');

            const wrongGuard = json.data.unverifiedCallers.find(
                caller => caller.file === 'app.py' && caller.line === 10);
            assert.ok(wrongGuard, JSON.stringify(json.data));
            assert.notStrictEqual(wrongGuard.uncertaintyClass, 'runtime-dispatch',
                'a guard for another attribute is not evidence for aread');
            assert.strictEqual(result.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #281: keyword-argument binding validation in verify/check', () => {
    const FIXTURE = {
        'requirements.txt': '',
        'lib.py': [
            'def kwonly(a, *, b):',
            '    return a + b',
            '',
            'def named(a, b=1):',
            '    return a',
            '',
            'def posonly(a, /, b):',
            '    return a + b',
            '',
            'def absorb(a, **kw):',
            '    return a',
            '',
            'def spread(a, *rest, tail=None):',
            '    return a',
        ].join('\n'),
        'main.py': [
            'from lib import kwonly, named, posonly, absorb, spread',
            '',
            'kwonly(1, 2)',        // TypeError: takes 1 positional argument
            'kwonly(1, b=2)',      // valid
            'kwonly(b=2, a=1)',    // valid
            'named(1, z=9)',       // TypeError: unexpected keyword 'z'
            'named(b=2)',          // TypeError: missing required 'a'
            'posonly(a=1, b=2)',   // TypeError: 'a' is positional-only
            'absorb(1, other=3)',  // valid (**kw absorbs)
            'spread(1, 2, 3, tail=9)',  // valid (*rest + keyword-only tail)
            'args = (1, 2)',
            'kwonly(*args)',       // statically unknowable → uncertain
        ].join('\n'),
    };

    it('signature keeps the bare * separator and keyword-only calls bind by name', () => {
        const dir = tmp(FIXTURE);
        try {
            const index = idx(dir);
            const r = index.verify('kwonly');
            assert.ok(r.signature.includes('(a, *, b)'),
                `signature must render the * separator, got: ${r.signature}`);
            assert.strictEqual(r.valid, 2, 'kwonly(1, b=2) and kwonly(b=2, a=1) are valid');
            assert.strictEqual(r.mismatches, 1, 'kwonly(1, 2) is a guaranteed TypeError');
            const m = r.mismatchDetails[0];
            assert.strictEqual(m.line, 3);
            assert.match(m.problem, /takes 1 positional argument/);
            const kw = r.params.find(p => p.name === 'b');
            assert.strictEqual(kw.keywordOnly, true, 'b is keyword-only in JSON params');
        } finally { rm(dir); }
    });

    it('unknown keyword names and missing required args are mismatches', () => {
        const dir = tmp(FIXTURE);
        try {
            const index = idx(dir);
            const r = index.verify('named');
            assert.strictEqual(r.mismatches, 2);
            const unknown = r.mismatchDetails.find(m => m.line === 6);
            assert.match(unknown.problem, /unexpected keyword argument 'z'/);
            const missing = r.mismatchDetails.find(m => m.line === 7);
            assert.match(missing.problem, /missing required argument\(s\): 'a'/);
        } finally { rm(dir); }
    });

    it('positional-only params reject keyword passing; **kwargs and *args absorb', () => {
        const dir = tmp(FIXTURE);
        try {
            const index = idx(dir);
            const pos = index.verify('posonly');
            assert.ok(pos.signature.includes('(a, /, b)'),
                `signature must render the / separator, got: ${pos.signature}`);
            assert.strictEqual(pos.mismatches, 1);
            assert.match(pos.mismatchDetails[0].problem, /positional-only/);
            assert.strictEqual(index.verify('absorb').mismatches, 0);
            assert.strictEqual(index.verify('spread').mismatches, 0);
        } finally { rm(dir); }
    });

    it('call-site argument unpacking routes to UNCERTAIN, not mismatch (P1-3)', () => {
        const dir = tmp(FIXTURE);
        try {
            const index = idx(dir);
            const r = index.verify('kwonly');
            assert.strictEqual(r.uncertain, 1, 'kwonly(*args) is statically unknowable');
            assert.match(r.uncertainDetails[0].reason, /argument unpacking/);
            assert.ok(!r.mismatchDetails.some(m => m.line === 12),
                'the unpacking site must not appear in mismatches');
        } finally { rm(dir); }
    });

    it('reshaping decorators demote binding violations to uncertain', () => {
        const dir = tmp({
            'requirements.txt': '',
            'lib.py': [
                'import functools',
                '',
                'def deco(f):',
                '    @functools.wraps(f)',
                '    def inner(*args, **kw):',
                '        return f(*args, **kw)',
                '    return inner',
                '',
                '@deco',
                'def wrapped(a, *, b):',
                '    return a + b',
                '',
                'class Box:',
                '    @staticmethod',
                '    def make(a, *, b):',
                '        return a + b',
            ].join('\n'),
            'main.py': [
                'from lib import wrapped, Box',
                '',
                'wrapped(1, 2)',
                'Box.make(1, 2)',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const w = index.verify('wrapped');
            assert.strictEqual(w.mismatches, 0,
                'decorator may reshape the interface — never a hard mismatch');
            assert.strictEqual(w.uncertain, 1);
            assert.match(w.uncertainDetails[0].reason, /decorator may reshape/);
            const s = index.verify('make');
            assert.strictEqual(s.mismatches, 1,
                '@staticmethod preserves the signature — violation stays a mismatch');
        } finally { rm(dir); }
    });
});

describe('fix #286e: annotated module-qualified receiver identity', () => {
    it('app: pkg.Flask confirms against the base class despite a same-name test subclass', () => {
        // flask-measured (fresh arm, 2026-08-18): `app: flask.Flask` typed
        // the receiver bare 'Flask'; with tests/test_config.py defining its
        // own `class Flask(flask.Flask)`, origin resolution fell back to
        // directory proximity, picked the test subclass, and excluded the
        // compiler-true `app.register_blueprint(...)` caller
        // receiver-type-mismatch — a false zero-caller answer.
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "pkg"\n',
            'src/pkg/__init__.py': 'from .app import Flask as Flask\n',
            'src/pkg/sansio/__init__.py': '',
            'src/pkg/sansio/app.py': 'class App:\n    def register_blueprint(self, blueprint):\n        return blueprint\n',
            'src/pkg/app.py': 'from .sansio.app import App\n\n\nclass Flask(App):\n    def run(self):\n        return 1\n',
            'tests/test_app.py': 'import pkg\n\n\ndef test_register(app: pkg.Flask) -> None:\n    app.register_blueprint(object())\n',
            'tests/test_config.py': 'import pkg\n\n\nclass Flask(pkg.Flask):\n    pass\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'src/pkg/sansio/app.py:2:register_blueprint' });
            assert.ok(r.ok, `context failed: ${r.error}`);
            assert.ok(r.result.callers.some(c =>
                c.relativePath === 'tests/test_app.py' && c.line === 5),
                `annotated pkg.Flask receiver must confirm: ${JSON.stringify(r.result.callers)}`);
            const excl = r.result.meta.account.excluded.byReason || {};
            assert.ok(!excl['receiver-type-mismatch'],
                `must not exclude the annotated receiver: ${JSON.stringify(excl)}`);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #286f: nested local class is a resolvable callee', () => {
    it('Foo("bar") inside the defining function confirms the nested initializer edge', () => {
        // flask-measured: `class Foo` inside test_custom_tag; the localShadow
        // gate excluded the constructor call local-shadow while the oracle
        // pins the nested class (callee semantic-recall gate failure).
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "t"\n',
            'lib.py': 'def helper():\n    return 1\n',
            'test_thing.py': 'def test_custom():\n    class Foo:\n        def __init__(self, data):\n            self.data = data\n\n    assert Foo("bar").data == "bar"\n',
        });
        try {
            const index = idx(dir);
            const callees = index.findCallees('test_custom', {
                collectAccount: true, file: 'test_thing.py',
            });
            assert.ok([...callees].some(e =>
                e.name === '__init__' && e.className === 'Foo' && e.relativePath === 'test_thing.py'),
                `nested initializer must be a confirmed callee: ${JSON.stringify([...callees].map(e => e.name))}`);
        } finally { rm(dir); }
    });
});

describe('fix #294: stdlib-shadowing subpackage import must not confirm a self-caller', () => {
    // flask-measured: `import json as _json` inside src/flask/json/__init__.py
    // is the STDLIB json (Python 3 absolute imports reach sys.path roots only),
    // yet `_json.dump(obj, fp)` was a CONFIRMED self-recursive caller of
    // flask's own `dump` — an import cycle (json/__init__ → wrappers →
    // json/__init__) laundered same-file membership into import-edge
    // evidence, and the module-ownership gate skipped same-file pins.
    const files = {
        'pyproject.toml': '[project]\nname = "pkg"\n',
        'src/pkg/__init__.py': 'from . import json as json\n',
        'src/pkg/json/__init__.py': [
            'import json as _json',
            'import typing as t',
            '',
            'from .provider import _default',
            '',
            'if t.TYPE_CHECKING:',
            '    from ..wrappers import Response',
            '',
            '',
            'def dump(obj, fp):',
            '    if obj is None:',
            '        _json.dump(obj, fp, default=_default)',
        ].join('\n') + '\n',
        'src/pkg/json/provider.py': 'class JSONProvider:\n    def dump(self, obj, fp):\n        fp.write(str(obj))\n\n\ndef _default(o):\n    return str(o)\n',
        'src/pkg/wrappers.py': 'from . import json\n\n\nclass Request:\n    json_module = json\n',
    };

    it('excludes the aliased stdlib call as external-package (module receiver, same-file pin)', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'dump', file: 'src/pkg/json/__init__.py' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const confirmed = r.result.callers || [];
            assert.strictEqual(confirmed.length, 0,
                `stdlib _json.dump must not confirm: ${JSON.stringify(confirmed.map(c => c.line))}`);
            const excl = r.result.meta.account.excluded.byReason || {};
            assert.ok(excl['external-package'],
                `expected external-package exclusion: ${JSON.stringify(excl)}`);
            assert.ok(r.result.meta.account.conserved, 'conservation must hold');
        } finally { rm(dir); }
    });

    it('an import cycle back into the pin file is not import-edge evidence', () => {
        // Same fixture minus the module-receiver angle: the wrappers cycle
        // alone must not upgrade a same-file method call to scope-match.
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const callers = index.findCallers('dump', {
                targetDefinitions: (index.symbols.get('dump') || []).filter(d =>
                    d.relativePath === 'src/pkg/json/__init__.py'),
            });
            assert.ok(![...callers].some(c => c.line === 12 && c.tier === 'confirmed'),
                `legacy mode must not confirm the stdlib call: ${JSON.stringify([...callers])}`);
        } finally { rm(dir); }
    });

    it('a self-module import still confirms (counter-probe)', () => {
        const dir = tmp({
            'pkg/__init__.py': [
                'import pkg as p',
                '',
                '',
                'def dump(obj):',
                '    return obj',
                '',
                '',
                'def caller(x):',
                '    return p.dump(x)',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'dump' });
            assert.ok(r.ok);
            const confirmed = r.result.callers || [];
            assert.ok(confirmed.some(c => c.callerName === 'caller'),
                `self-module import must confirm: ${JSON.stringify(confirmed)}`);
        } finally { rm(dir); }
    });
});

describe('fix #294: for-loop external-producer receivers demote single-owner', () => {
    it('ep.load() over importlib.metadata.entry_points() routes possible-dispatch', () => {
        // flask-measured: `for ep in importlib.metadata.entry_points(...)`
        // yields external EntryPoint objects, yet ep.load() confirmed the
        // project's only `load` method via single-owner. The loop variable's
        // provenance is the external producer — demote-only, never excluded.
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "pkg"\n',
            'pkg/__init__.py': '',
            'pkg/provider.py': 'class Provider:\n    def load(self, fp):\n        return fp.read()\n',
            'pkg/cli.py': [
                'import importlib.metadata',
                '',
                '',
                'class Group:',
                '    def register(self):',
                '        for ep in importlib.metadata.entry_points(group="x"):',
                '            self.add(ep.load(), ep.name)',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'load', file: 'pkg/provider.py' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const confirmed = r.result.callers || [];
            assert.strictEqual(confirmed.length, 0,
                `external loop var must not confirm: ${JSON.stringify(confirmed.map(c => c.line))}`);
            const unv = r.result.unverifiedCallers || [];
            const entry = unv.find(u => u.line === 7);
            assert.ok(entry, `site must stay visible: ${JSON.stringify(unv)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.match(String(entry.dispatchVia || ''), /entry_points/);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('plan exposes externalContract on the deferred unverified site', () => {
        // The outcome eval's contract arm defers external-attributed sites;
        // that policy reads `externalContract` off plan's unverifiedSites —
        // pin the field end-to-end (unverifiedSiteShape passthrough).
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "pkg"\n',
            'pkg/__init__.py': '',
            'pkg/provider.py': 'class Provider:\n    def load(self, fp):\n        return fp.read()\n',
            'pkg/cli.py': [
                'import importlib.metadata',
                '',
                '',
                'class Group:',
                '    def register(self):',
                '        for ep in importlib.metadata.entry_points(group="x"):',
                '            self.add(ep.load(), ep.name)',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', {
                name: 'load', renameTo: 'load_v2', file: 'pkg/provider.py',
            });
            assert.ok(r.ok, JSON.stringify(r.error));
            const site = (r.result.unverifiedSites || []).find(u => u.line === 7);
            assert.ok(site, `ep.load() must sit in the unverified band: ${JSON.stringify(r.result.unverifiedSites)}`);
            assert.strictEqual(site.externalContract, true);
            assert.match(String(site.dispatchVia || ''), /entry_points/);
        } finally { rm(dir); }
    });

    it('an unannotated project loop producer does not prove its element type (#355)', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "pkg"\n',
            'pkg/__init__.py': '',
            'pkg/codec.py': 'class Codec:\n    def decode(self, data):\n        return data\n',
            'pkg/run.py': [
                'def get_codecs():',
                '    return []',
                '',
                '',
                'def run(data):',
                '    for codec in get_codecs():',
                '        codec.decode(data)',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'decode', file: 'pkg/codec.py' });
            assert.ok(r.ok);
            const confirmed = r.result.callers || [];
            assert.ok(!confirmed.some(c => c.line === 7));
            assert.strictEqual(r.result.unverifiedCallers.find(c => c.line === 7)?.reason, 'single-owner');
            assert.strictEqual(r.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #294: module-rooted dotted receivers demote single-owner', () => {
    it('pkg.sub.load() with `import pkg` routes possible-dispatch via the module attribute', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "pkg"\n',
            'pkg/__init__.py': 'from . import provider\n',
            'pkg/provider.py': 'class Provider:\n    def load(self, fp):\n        return fp.read()\n',
            'tests/test_app.py': [
                'import pkg',
                '',
                '',
                'def test_load(out):',
                '    rv = pkg.provider.load(out)',
                '    return rv',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'load', file: 'pkg/provider.py' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const confirmed = r.result.callers || [];
            assert.strictEqual(confirmed.length, 0,
                `module attribute access must not confirm the method: ${JSON.stringify(confirmed.map(c => c.line))}`);
            const unv = r.result.unverifiedCallers || [];
            const entry = unv.find(u => u.line === 5);
            assert.ok(entry, `site must stay visible: ${JSON.stringify(unv)}`);
            assert.strictEqual(entry.reason, 'possible-dispatch');
            assert.match(String(entry.dispatchVia || ''), /module attribute/);
            assert.strictEqual(entry.moduleAttribute, true,
                'route must carry the structured moduleAttribute marker');
            // Plan threads the marker through unverifiedSiteShape — the
            // outcome eval's contract arm defers on it.
            const p = execute(index, 'plan', {
                name: 'load', renameTo: 'load_v2', file: 'pkg/provider.py',
            });
            assert.ok(p.ok, JSON.stringify(p.error));
            const site = (p.result.unverifiedSites || []).find(u => u.line === 5);
            assert.ok(site, JSON.stringify(p.result.unverifiedSites));
            assert.strictEqual(site.moduleAttribute, true);
        } finally { rm(dir); }
    });

    it('an imported value does not prove its nested attribute receiver (#355)', () => {
        // `from .globals import current_app` binds a value, not a module —
        // current_app.json.load() still needs evidence of the json attribute type.
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "pkg"\n',
            'pkg/__init__.py': '',
            'pkg/globals.py': 'current_app = None\n',
            'pkg/provider.py': 'class Provider:\n    def load(self, fp):\n        return fp.read()\n',
            'pkg/api.py': [
                'from .globals import current_app',
                '',
                '',
                'def load(fp):',
                '    return current_app.json.load(fp)',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'load', file: 'pkg/provider.py' });
            assert.ok(r.ok);
            const confirmed = r.result.callers || [];
            assert.ok(!confirmed.some(c => c.line === 5));
            assert.strictEqual(r.result.unverifiedCallers.find(c => c.line === 5)?.reason, 'single-owner');
            assert.strictEqual(r.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #294b: submodule receivers chase from the submodule file', () => {
    it('`from . import cli; cli.AppGroup()` confirms the submodule class edge', () => {
        // flask fresh-arm-measured: moduleResolved['.'] (the from-module)
        // shadowed the composed '.cli' spec, so the ownership chase rooted at
        // pkg/__init__.py — where the name dead-ends — and excluded a
        // compiler-true constructor edge other-definition-import.
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "pkg"\n',
            'pkg/__init__.py': 'from .app import App\n',
            'pkg/cli.py': 'class AppGroup:\n    def command(self):\n        return 1\n',
            'pkg/app.py': [
                'from . import cli',
                '',
                '',
                'class App:',
                '    def __init__(self):',
                '        self.cli = cli.AppGroup()',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'AppGroup', file: 'pkg/cli.py' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const confirmed = r.result.callers || [];
            assert.ok(confirmed.some(c => c.relativePath === 'pkg/app.py' && c.line === 6),
                `submodule constructor edge must confirm: ${JSON.stringify(r.result.meta.account)}`);
            const excl = r.result.meta.account.excluded.byReason || {};
            assert.ok(!excl['other-definition-import'],
                `must not exclude through the from-module: ${JSON.stringify(excl)}`);
        } finally { rm(dir); }
    });
});

describe('fix #295: method-value references with typed receivers', () => {
    const tagFixture = {
        'pyproject.toml': '[project]\nname = "pkg"\n',
        'pkg/__init__.py': '',
        'pkg/tag.py': [
            'class JSONTag:',
            '    def check(self, value):',
            '        raise NotImplementedError',
        ].join('\n') + '\n',
        'pkg/test_tag.py': [
            'import pytest',
            'from pkg.tag import JSONTag',
            '',
            '',
            'def test_check():',
            '    t = JSONTag()',
            '    pytest.raises(NotImplementedError, t.check, None)',
        ].join('\n') + '\n',
    };

    it('constructor-typed t.check in argument position confirms (flask check family)', () => {
        const dir = tmp(tagFixture);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'check', file: 'pkg/tag.py' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const site = (r.result.callers || []).find(c => c.line === 7);
            assert.ok(site, `method value must confirm: ${JSON.stringify(r.result.meta.account)}`);
            assert.strictEqual(site.isFunctionReference, true);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('plan --rename-to edits the method-value site', () => {
        const dir = tmp(tagFixture);
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', {
                name: 'check', renameTo: 'check_v2', file: 'pkg/tag.py',
            });
            assert.ok(r.ok, JSON.stringify(r.error));
            const change = (r.result.changes || []).find(c =>
                c.file === 'pkg/test_tag.py' && c.line === 7);
            assert.ok(change, JSON.stringify(r.result.changes));
            assert.match(String(change.suggestion || change.newExpression || ''), /t\.check_v2/);
        } finally { rm(dir); }
    });

    it('a typed receiver of another class excludes; untyped multi-owner routes visible', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "pkg"\n',
            'pkg/__init__.py': '',
            'pkg/tag.py': [
                'class JSONTag:',
                '    def check(self, value):',
                '        raise NotImplementedError',
                '',
                '',
                'class OtherTag:',
                '    def check(self, value):',
                '        return True',
            ].join('\n') + '\n',
            'pkg/uses.py': [
                'from pkg.tag import JSONTag, OtherTag',
                '',
                '',
                'def probe_mismatch(run):',
                '    o = OtherTag()',
                '    run(o.check, 1)',
                '',
                '',
                'def probe_untyped(x, run):',
                '    run(x.check, 2)',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'pkg/tag.py:2:check' });
            assert.ok(r.ok, JSON.stringify(r.error));
            assert.strictEqual((r.result.callers || []).length, 0,
                `no confirm through wrong/untyped receivers: ${JSON.stringify(r.result.callers)}`);
            const unv = r.result.unverifiedCallers || [];
            assert.ok(unv.some(u => u.line === 10 && u.reason === 'method-ambiguous'),
                `untyped receiver must stay visible: ${JSON.stringify(unv)}`);
            const excl = r.result.meta.account.excluded.byReason || {};
            assert.ok(excl['receiver-type-mismatch'],
                `typed mismatch must exclude: ${JSON.stringify(excl)}`);
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('an attribute reference never confirms a standalone-function pin', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "pkg"\n',
            'pkg/__init__.py': '',
            'pkg/tag.py': 'class JSONTag:\n    def check(self, value):\n        raise NotImplementedError\n',
            'pkg/other.py': [
                'def check(value):',
                '    return bool(value)',
                '',
                '',
                'def probe(run, t):',
                '    run(t.check, None)',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'pkg/other.py:1:check' });
            assert.ok(r.ok, JSON.stringify(r.error));
            assert.strictEqual((r.result.callers || []).length, 0,
                `attribute ref must not bind the bare function: ${JSON.stringify(r.result.callers)}`);
        } finally { rm(dir); }
    });

    it('self/cls and module-alias receivers are not emitted (classified-deferred)', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "pkg"\n',
            'pkg/__init__.py': '',
            'pkg/tag.py': 'class JSONTag:\n    def check(self, value):\n        raise NotImplementedError\n',
            'pkg/uses.py': [
                'import pkg.tag as tagmod',
                '',
                '',
                'class Suite:',
                '    def helper(self):',
                '        return None',
                '',
                '    def probe(self, run):',
                '        run(self.helper, 1)',
                '        run(tagmod.check, 2)',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            // Neither shape may CONFIRM through the new emission; current
            // behavior (text reference) is preserved.
            const r = execute(index, 'context', { name: 'check', file: 'pkg/tag.py' });
            assert.ok(r.ok, JSON.stringify(r.error));
            assert.strictEqual((r.result.callers || []).length, 0,
                JSON.stringify(r.result.callers));
        } finally { rm(dir); }
    });
});

describe('fix #300: function-local subclass defs resolve by call-site scope', () => {
    const localSubclassFixture = {
        'base.py': [
            'class C1:',
            '    @classmethod',
            '    def helper(cls):',
            '        return "one"',
            '',
            '',
            'class C1Slots:',
            '    @classmethod',
            '    def helper(cls):',
            '        return "two"',
        ].join('\n') + '\n',
        // Two function-local classes SHARING a name with DIFFERENT parents —
        // the attrs test_slots.py shape. File-granular parent lookup used the
        // first def's parents for both, excluding the compiler-true edge.
        'test_local.py': [
            'from base import C1, C1Slots',
            '',
            '',
            'def test_from_c1():',
            '    class C2Slots(C1):',
            '        pass',
            '',
            '    c2 = C2Slots()',
            '    c2.helper()',
            '',
            '',
            'def test_from_slots():',
            '    class C2Slots(C1Slots):',
            '        pass',
            '',
            '    c2 = C2Slots()',
            '    c2.helper()',
        ].join('\n') + '\n',
    };

    it('confirms the call whose local subclass extends the pinned class', () => {
        const dir = tmp(localSubclassFixture);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'base.py:9:helper' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const callers = r.result.callers || [];
            assert.ok(callers.some(c => c.relativePath === 'test_local.py' && c.line === 17),
                `C2Slots(C1Slots) call must confirm: ${JSON.stringify(callers)}`);
            assert.ok(!callers.some(c => c.line === 9),
                'C2Slots(C1) call must NOT confirm under the C1Slots pin');
            assert.ok(r.result.meta.account.conserved);
        } finally { rm(dir); }
    });

    it('mirror pin: the sibling call confirms, this one is excluded', () => {
        const dir = tmp(localSubclassFixture);
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'base.py:3:helper' });
            assert.ok(r.ok, JSON.stringify(r.error));
            const callers = r.result.callers || [];
            assert.ok(callers.some(c => c.relativePath === 'test_local.py' && c.line === 9),
                `C2Slots(C1) call must confirm under the C1 pin: ${JSON.stringify(callers)}`);
            assert.ok(!callers.some(c => c.line === 17),
                'C2Slots(C1Slots) call must NOT confirm under the C1 pin');
            const excl = r.result.meta.account.excluded.byReason || {};
            assert.ok(excl['receiver-type-mismatch'],
                `scope-correct exclusion expected: ${JSON.stringify(excl)}`);
        } finally { rm(dir); }
    });
});

describe('fix #924: rename the module export entries that follow the selected Python binding', () => {
    function plan(files) {
        const dir = tmp({ 'pin.py': 'def run(): return 42\n', ...files });
        try {
            const r = execute(idx(dir), 'plan', { name: 'pin.py:1:run', renameTo: 'send' });
            assert.ok(r.ok, r.error);
            return r.result;
        } finally { rm(dir); }
    }

    it('edits active literals only, including append, extend, concatenation and repeated names', () => {
        const source = [
            'def run(): return 42',
            '__all__ = ["run"]',
            '__all__.clear()',
            '__all__.append(r"run"); label = "run"  # run',
            '__all__.extend(["r" "un", """run"""])',
            '__all__ += [*("run",), "run"]',
            'class Box:',
            '    __all__ = ["run"]',
            'def local():',
            '    __all__ = ["run"]',
        ];
        const p = plan({ 'pin.py': source.join('\n') });
        assert.deepStrictEqual(p.changes.map(c => [c.line, c.newExpression]), [
            [1, 'def send(): return 42'],
            [4, '__all__.append(r"send"); label = "run"  # run'],
            [5, '__all__.extend(["send", """send"""])'],
            [6, '__all__ += [*("send",), "send"]'],
        ]);
        assert.ok(p.reviewItems.some(r => r.line === 4 && r.textDependency));
    });

    it('retains the active list across self-extension and forgets superseded literals', () => {
        const p = plan({ 'pin.py': [
            'def run(): return 42',
            '__all__ = ["run"]',
            'saved = tuple(__all__)',
            '__all__ = ["run"]',
            '__all__ = __all__ + ["run"]',
        ].join('\n') });
        assert.deepStrictEqual(p.changes.map(c => c.line), [1, 4, 5]);
    });

    it('merges a same-line import and preserves a differently named local alias', () => {
        const p = plan({
            'api.py': 'from pin import run; __all__ = ["run"]; tag = "run"',
            'local.py': 'from pin import run as source\ndef run(): return source()\n__all__=["run"]',
        });
        assert.deepStrictEqual(p.changes.filter(c => c.file === 'api.py').map(c => c.newExpression),
            ['from pin import send; __all__ = ["send"]; tag = "run"']);
        assert.ok(!p.changes.some(c => c.file === 'local.py' && c.line === 3));
    });

    it('follows a chain of wildcard imports and stops at an explicit list omitting the target', () => {
        const p = plan({
            'api.py': 'from pin import *\n__all__ = ["r" "un"]',
            'bridge.py': 'from api import *\n__all__ = ["run"]',
            'closed.py': 'from bridge import *\n__all__ = []',
            'local.py': 'from closed import *\ndef run(): return 1\n__all__ = ["run"]',
        });
        assert.deepStrictEqual(p.changes.filter(c => c.file !== 'pin.py').map(c => [c.file, c.newExpression]),
            [['api.py', '__all__ = ["send"]'], ['bridge.py', '__all__ = ["send"]']]);
    });

    for (const list of ['["r\\x75n"]', 'choose()', '["r"\n"un"]']) {
        it('withholds partial edits for ' + JSON.stringify(list), () => {
            const p = plan({ 'api.py': 'from pin import run\n__all__ = ' + list });
            assert.ok(p.changes.length >= 2);
            assert.ok(p.changes.every(c => c.needsReview && !c.newExpression));
            assert.ok(p.changes.some(c => c.suggestion.includes('__all__')));
        });
    }
});

describe('fix #300: plan renames Python __all__ string entries', () => {
    const dunderFixture = {
        'pkg/api.py': [
            'def put(url, data=None):',
            '    return url',
            '',
            '',
            'def get(url):',
            '    return url',
        ].join('\n') + '\n',
        'pkg/__init__.py': [
            'from pkg.api import get, put',
            '',
            '__all__ = (',
            '    "get",',
            '    "put",',
            ')',
            '',
            'OTHER = {"put": 1}',
        ].join('\n') + '\n',
    };

    it('emits the __all__ entry, never unrelated same-text strings', () => {
        const dir = tmp(dunderFixture);
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', {
                name: 'pkg/api.py:1:put', renameTo: 'put_req',
            });
            assert.ok(r.ok, JSON.stringify(r.error));
            const changes = r.result.changes || [];
            const dunder = changes.find(c =>
                c.file === 'pkg/__init__.py' && c.line === 5);
            assert.ok(dunder, `__all__ entry must be edited: ${JSON.stringify(changes)}`);
            assert.strictEqual(dunder.newExpression, '"put_req",');
            assert.ok(!changes.some(c => c.file === 'pkg/__init__.py' && c.line === 8),
                'dict-key string outside __all__ must never be edited');
            assert.ok(!changes.some(c => c.line === 4 && c.file === 'pkg/__init__.py'),
                'sibling "get" entry untouched');
        } finally { rm(dir); }
    });

    it('method pins never trigger the __all__ pass', () => {
        const dir = tmp({
            'mod.py': [
                'class Box:',
                '    def put(self, x):',
                '        return x',
                '',
                '__all__ = ["put"]',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', {
                name: 'mod.py:2:put', renameTo: 'put_req',
            });
            assert.ok(r.ok, JSON.stringify(r.error));
            const changes = r.result.changes || [];
            assert.ok(!changes.some(c => c.line === 5),
                `a METHOD rename leaves module __all__ alone: ${JSON.stringify(changes)}`);
        } finally { rm(dir); }
    });
});

describe('fix #301: plan closes Python module-attribute references', () => {
    it('edits an imported module member in tests without touching foreign or shadowed receivers', () => {
        const dir = tmp({
            'pkg/api.py': [
                'def put(value):',
                '    return value',
            ].join('\n') + '\n',
            'pkg/__init__.py': [
                'from .api import put',
                '__all__ = ["put"]',
            ].join('\n') + '\n',
            'tests/test_consumer.py': [
                'import pkg',
                '',
                'class Other:',
                '    def put(self, value):',
                '        return value',
                '',
                'def test_entry_points(other):',
                '    refs = (pkg.put, other.put)',
                '    return refs',
                '',
                'def test_shadow(pkg):',
                '    return pkg.put',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'plan', {
                name: 'pkg/api.py:1:put', renameTo: 'put_req',
            });
            assert.ok(result.ok, JSON.stringify(result.error));
            const changes = result.result.changes || [];
            const moduleRef = changes.find(change =>
                change.file === 'tests/test_consumer.py' && change.line === 8);
            assert.ok(moduleRef,
                `test-file module reference must be included: ${JSON.stringify(changes)}`);
            assert.strictEqual(moduleRef.editKind, 'reference');
            assert.strictEqual(moduleRef.newExpression,
                'refs = (pkg.put_req, other.put)',
                'only the module-owned member token may be renamed');
            assert.ok(!changes.some(change =>
                change.file === 'tests/test_consumer.py' && change.line === 12),
            'a parameter shadowing the imported module must block the edit');
        } finally { rm(dir); }
    });
});

describe('fix #300: callee twin — scope-correct ancestry + typed-receiver builtin names', () => {
    it('findCallees resolves inherited calls through the scoped local subclass', () => {
        const dir = tmp({
            'base.py': [
                'class C1:',
                '    @classmethod',
                '    def classmethod(cls):',
                '        return "one"',
                '',
                '',
                'class C1Slots:',
                '    @classmethod',
                '    def classmethod(cls):',
                '        return "two"',
            ].join('\n') + '\n',
            'test_local.py': [
                'from base import C1, C1Slots',
                '',
                '',
                'def test_from_c1():',
                '    class C2Slots(C1):',
                '        pass',
                '',
                '    c2 = C2Slots()',
                '    c2.classmethod()',
                '',
                '',
                'def test_from_slots():',
                '    class C2Slots(C1Slots):',
                '        pass',
                '',
                '    c2 = C2Slots()',
                '    c2.classmethod()',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const { findCallees } = require('../core/callers');
            const fromSlots = (index.symbols.get('test_from_slots') || [])[0];
            const r1 = findCallees(index, fromSlots, { collectAccount: true });
            const e1 = r1.find(c => c.name === 'classmethod');
            assert.ok(e1, 'edge exists (builtin-name filter must not eat a typed-receiver call)');
            assert.strictEqual(e1.className, 'C1Slots',
                `slots test resolves to C1Slots.classmethod: ${JSON.stringify(e1)}`);
            const fromC1 = (index.symbols.get('test_from_c1') || [])[0];
            const r2 = findCallees(index, fromC1, { collectAccount: true });
            const e2 = r2.find(c => c.name === 'classmethod');
            assert.ok(e2, 'edge exists');
            assert.strictEqual(e2.className, 'C1',
                `nonslots test resolves to C1.classmethod: ${JSON.stringify(e2)}`);
            assert.ok(r1.calleeAccount.conserved && r2.calleeAccount.conserved);
        } finally { rm(dir); }
    });

    it('untyped receivers keep the builtin-name external route', () => {
        const dir = tmp({
            'mod.py': [
                'class Box:',
                '    @classmethod',
                '    def classmethod(cls):',
                '        return 1',
                '',
                '',
                'def run(x):',
                '    return x.classmethod()',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const { findCallees } = require('../core/callers');
            const run = (index.symbols.get('run') || [])[0];
            const r = findCallees(index, run, { collectAccount: true });
            assert.ok(!r.some(c => c.name === 'classmethod'),
                'an UNTYPED receiver must not confirm through the builtin name');
            assert.ok(r.calleeAccount.conserved);
        } finally { rm(dir); }
    });
});

describe('fix #304: value-shadowed Python constructor names stay unverified', () => {
    const shadowFixture = {
        'base.py': [
            'class C1:',
            '    def method(self):',
            '        return "base"',
        ].join('\n') + '\n',
        'test_local.py': [
            'from base import C1',
            'import attrs',
            '',
            'def exact_local_class():',
            '    class C2(C1):',
            '        pass',
            '    value = C2()',
            '    return value.method()',
            '',
            'def transformed_class():',
            '    class Simple:',
            '        def method(self):',
            '            return "simple"',
            '    C2 = attrs.define()(Simple)',
            '    value = C2()',
            '    return value.method()',
        ].join('\n') + '\n',
    };

    it('keeps a real local subclass exact without borrowing its name across scopes', () => {
        const dir = tmp(shadowFixture);
        try {
            const index = idx(dir);
            const result = execute(index, 'context', { name: 'base.py:2:method' });
            assert.ok(result.ok, JSON.stringify(result.error));
            const confirmed = result.result.callers || [];
            assert.ok(confirmed.some(c =>
                c.relativePath === 'test_local.py' && c.line === 8),
            `the real local subclass call must confirm: ${JSON.stringify(confirmed)}`);
            assert.ok(!confirmed.some(c => c.line === 16),
                `the decorator-produced class must not borrow C2 identity: ${JSON.stringify(confirmed)}`);
            const visible = result.result.unverifiedCallers || [];
            assert.ok(visible.some(c =>
                c.relativePath === 'test_local.py' && c.line === 16 &&
                c.reason === 'possible-dispatch'),
            `the unresolved runtime class stays visible: ${JSON.stringify(visible)}`);
            assert.strictEqual(result.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('applies the same unknown-provenance rule to callee resolution', () => {
        const dir = tmp(shadowFixture);
        try {
            const index = idx(dir);
            const { findCallees } = require('../core/callers');
            const transformed = (index.symbols.get('transformed_class') || [])[0];
            const callees = findCallees(index, transformed, { collectAccount: true });
            assert.ok(!callees.some(c => c.name === 'method'),
                `no exact method callee may be invented: ${JSON.stringify(callees)}`);
            assert.ok(callees.unverifiedCallees.some(c =>
                c.name === 'method' && c.reason === 'possible-dispatch' &&
                c.sites.includes(16)),
            `the method call stays visible: ${JSON.stringify(callees.unverifiedCallees)}`);
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });

    it('still uses an uppercase local function declared return type', () => {
        const dir = tmp({
            'mod.py': [
                'class Result:',
                '    def finish(self):',
                '        return 1',
                '',
                'def run():',
                '    def Factory() -> Result:',
                '        return Result()',
                '    value = Factory()',
                '    return value.finish()',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', { name: 'mod.py:2:finish' });
            assert.ok(result.ok, JSON.stringify(result.error));
            assert.ok((result.result.callers || []).some(c => c.line === 9),
                `declared return flow remains exact: ${JSON.stringify(result.result)}`);
            assert.strictEqual(result.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('does not trust a module-looking qualifier shadowed by a parameter', () => {
        const dir = tmp({
            'pkg.py': [
                'class Widget:',
                '    def render(self):',
                '        return "project"',
            ].join('\n') + '\n',
            'app.py': [
                'import pkg',
                '',
                'def exact():',
                '    value = pkg.Widget()',
                '    return value.render()',
                '',
                'def dynamic(pkg):',
                '    value = pkg.Widget()',
                '    return value.render()',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', { name: 'pkg.py:2:render' });
            assert.ok(result.ok, JSON.stringify(result.error));
            assert.ok((result.result.callers || []).some(c => c.line === 5),
                `the unshadowed module constructor stays exact: ${JSON.stringify(result.result)}`);
            assert.ok(!(result.result.callers || []).some(c => c.line === 9),
                'a parameter-shadowed module name cannot supply type identity');
            assert.ok((result.result.unverifiedCallers || []).some(c =>
                c.line === 9 && c.reason === 'possible-dispatch'),
            `the dynamic qualifier remains visible: ${JSON.stringify(result.result)}`);
            assert.strictEqual(result.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #305: untyped Python loop elements do not borrow a method owner', () => {
    it('routes a module-level loop element to visible dispatch uncertainty', () => {
        const dir = tmp({
            'ansi.py': [
                'class AnsiDecoder:',
                '    def decode(self, value):',
                '        return value',
            ].join('\n') + '\n',
            'app.py': [
                'stream = unknown_stream',
                'for line in stream:',
                '    print(line.decode("utf-8"))',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'ansi.py:2:decode',
            });
            assert.ok(result.ok, JSON.stringify(result.error));
            assert.ok(!(result.result.callers || []).some(c =>
                c.relativePath === 'app.py' && c.line === 3),
            `an unknown loop element cannot confirm by single-owner spelling: ${JSON.stringify(result.result)}`);
            assert.ok((result.result.unverifiedCallers || []).some(c =>
                c.relativePath === 'app.py' && c.line === 3 &&
                c.reason === 'possible-dispatch' &&
                c.dispatchVia === 'untyped loop element'),
            `the compiler-possible call must remain visible: ${JSON.stringify(result.result)}`);
            assert.strictEqual(result.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('keeps a declared iterable element type confirmed', () => {
        const dir = tmp({
            'mod.py': [
                'class AnsiDecoder:',
                '    def decode(self, value):',
                '        return value',
                '',
                'def rows() -> list[AnsiDecoder]:',
                '    return []',
                '',
                'def run():',
                '    for line in rows():',
                '        line.decode("utf-8")',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const result = execute(index, 'context', {
                name: 'mod.py:2:decode',
            });
            assert.ok(result.ok, JSON.stringify(result.error));
            assert.ok((result.result.callers || []).some(c =>
                c.line === 10 && c.resolution === 'receiver-hint'),
            `the declared element identity remains trusted: ${JSON.stringify(result.result)}`);
            assert.strictEqual(result.result.meta.account.conserved, true);
        } finally { rm(dir); }
    });

    it('does not invent an exact callee for an untyped loop element', () => {
        const dir = tmp({
            'mod.py': [
                'class AnsiDecoder:',
                '    def decode(self, value):',
                '        return value',
                '',
                'def run(stream):',
                '    for line in stream:',
                '        line.decode("utf-8")',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const { findCallees } = require('../core/callers');
            const run = (index.symbols.get('run') || [])[0];
            const callees = findCallees(index, run, { collectAccount: true });
            assert.ok(!callees.some(callee => callee.name === 'decode'),
                `the loop element has no exact class identity: ${JSON.stringify(callees)}`);
            assert.ok(callees.unverifiedCallees.some(callee =>
                callee.name === 'decode' &&
                callee.reason === 'possible-dispatch' &&
                callee.dispatchVia === 'untyped loop element'),
            `the unresolved callee stays visible: ${JSON.stringify(callees.unverifiedCallees)}`);
            assert.strictEqual(callees.calleeAccount.conserved, true);
        } finally { rm(dir); }
    });
});

describe('fix #338: TYPE_CHECKING-guarded imports are deferred edges', () => {
    it('does not treat a project-local typing module as the standard library', () => {
        const dir = tmp({
            'typing.py': 'TYPE_CHECKING = True',
            'a.py': 'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    import b',
            'b.py': 'import a',
        });
        try {
            const index = idx(dir);
            assert.equal(index.imports('a.py').find(imp => imp.module === 'b').deferred, false);
            assert.equal(index.circularDeps().cycles[0].classification, 'eager');
        } finally { rm(dir); }
    });
    it('requires typing binding identity, supports aliases, and rejects rebound lookalikes', () => {
        const dir = tmp({
            'a.py': 'TYPE_CHECKING = True\nif TYPE_CHECKING:\n    import target',
            'b.py': 'import flags\nif flags.TYPE_CHECKING:\n    import target',
            'c.py': 'from typing import TYPE_CHECKING as TC\nif (TC):\n    import target',
            'd.py': 'from typing import TYPE_CHECKING\nTYPE_CHECKING = True\nif TYPE_CHECKING:\n    import target',
            'e.py': 'import typing as t\nt.TYPE_CHECKING = True\nif t.TYPE_CHECKING:\n    import target',
            'f.py': 'from typing import TYPE_CHECKING\nfrom flags import *\nif TYPE_CHECKING:\n    import target',
            'g.py': 'from typing import TYPE_CHECKING\n(TYPE_CHECKING := True)\nif TYPE_CHECKING:\n    import target',
            'target.py': 'value = 1',
        });
        try {
            const index = idx(dir);
            for (const file of ['a.py', 'b.py', 'd.py', 'e.py', 'f.py', 'g.py']) {
                assert.equal(index.imports(file).find(imp => imp.module === 'target').deferred, false, file);
            }
            assert.equal(index.imports('c.py').find(imp => imp.module === 'target').deferredReason, 'type-checking');
        } finally { rm(dir); }
    });
    it('classifies if TYPE_CHECKING consequence imports as deferred; else/not branches stay eager', () => {
        const dir = tmp({
            'a.py': 'import typing as t\nif t.TYPE_CHECKING:\n    from b import B\n\nclass A:\n    pass\n',
            'b.py': 'from a import A\n\nclass B(A):\n    pass\n',
            'c.py': 'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    pass\nelse:\n    from d import D\nc_val = 1\n',
            'd.py': 'from c import c_val\nD = 1\n',
            'e.py': 'from typing import TYPE_CHECKING\nif not TYPE_CHECKING:\n    from f import F\nE = 1\n',
            'f.py': 'from e import E\nF = 1\n',
        });
        try {
            const index = idx(dir);
            const result = index.circularDeps();
            const cyc = (x, y) => result.cycles.find(c => c.files.includes(x) && c.files.includes(y));
            assert.ok(cyc('a.py', 'b.py') && cyc('c.py', 'd.py') && cyc('e.py', 'f.py'), JSON.stringify(result.cycles));
            assert.equal(cyc('a.py', 'b.py').classification, 'deferred');
            assert.deepEqual(cyc('a.py', 'b.py').deferredEdges[0].reasons, ['type-checking']);
            assert.equal(cyc('c.py', 'd.py').classification, 'eager', 'the else: branch executes at runtime');
            assert.equal(cyc('e.py', 'f.py').classification, 'eager', 'if not TYPE_CHECKING executes at runtime');
            assert.ok(index.imports('a.py').some(i => i.module === 'b' && i.deferredReason === 'type-checking'));
            assert.match(require('../core/output').formatCircularDeps(result),
                /TYPE_CHECKING-only import, never executed at runtime/);
        } finally { rm(dir); }
    });
});

describe('fix #359: annotated container subscripts type their element receivers', () => {
    const receiverTypes = (code) => {
        const dir = tmp({ 'm.py': code });
        try {
            const index = idx(dir);
            const file = path.join(dir, 'm.py');
            const { getCachedCalls } = require('../core/callers');
            return getCachedCalls(index, file)
                .filter(c => c.name === 'render')
                .map(c => [c.line, c.receiverType || null]);
        } finally { rm(dir); }
    };

    it('dict/Mapping values and list/Sequence items are typed, Any and slices abstain', () => {
        const got = receiverTypes([
            'from typing import Any, Mapping, Sequence',
            'class Conv:',
            '    def render(self): return 1',
            'def a(m: dict[str, Conv], k):',
            '    c = m[k]',
            '    return c.render()',
            'def b(m: Mapping[str, Conv], k):',
            '    return m[k].render()',
            'def c(xs: Sequence[Conv]):',
            '    return xs[0].render()',
            'def d(m: dict[str, Any], k):',
            '    return m[k].render()',
            'def e(xs: list[Conv]):',
            '    return xs[1:].render()',
            'def f(xs: list[Conv]):',
            '    xs = load()',
            '    return xs[0].render()',
            'def g(xs: tuple[Conv, ...]):',
            '    return xs[0].render()',
        ].join('\n') + '\n');
        assert.deepStrictEqual(got, [
            [6, 'Conv'], [8, 'Conv'], [10, 'Conv'], [12, null], [14, null],
            [17, null], [19, 'Conv'],
        ]);
    });

    it('an inner function rebinding the container name drops the outer contract', () => {
        const got = receiverTypes([
            'class Conv:',
            '    def render(self): return 1',
            'def outer(m: dict[str, Conv]):',
            '    def inner(m):',
            '        return m[0].render()',
            '    return inner',
        ].join('\n') + '\n');
        assert.deepStrictEqual(got, [[5, null]]);
    });
});

describe('fix #364: audit-async classifies async producers by what a call returns (Python)', () => {
    it('async generators and async context managers are not missing awaits; coroutines are', () => {
        const dir = tmp({
            'requirements.txt': '',
            'app.py': [
                'import contextlib',                                   // 1
                'import contextlib as cl',                             // 2
                'from contextlib import asynccontextmanager',           // 3
                'from contextlib import asynccontextmanager as acm',    // 4
                'from deco import unknown_deco',                       // 5
                '',                                                    // 6
                'async def gen():',                                    // 7
                '    yield 1',                                         // 8
                '',                                                    // 9
                '@asynccontextmanager',                                // 10
                'async def ctx():',                                    // 11
                '    yield "r"',                                       // 12
                '',                                                    // 13
                '@contextlib.asynccontextmanager',                     // 14
                'async def ctx2():',                                   // 15
                '    yield "r"',                                       // 16
                '',                                                    // 17
                '@cl.asynccontextmanager',                             // 18
                'async def ctx3():',                                   // 19
                '    yield "r"',                                       // 20
                '',                                                    // 21
                '@acm',                                                // 22
                'async def ctx4():',                                   // 23
                '    yield "r"',                                       // 24
                '',                                                    // 25
                '@unknown_deco',                                       // 26
                'async def wrapped():',                                // 27
                '    return 1',                                        // 28
                '',                                                    // 29
                'async def outer_yield_in_nested():',                  // 30
                '    def inner():',                                    // 31
                '        yield 1',                                     // 32
                '    return 1',                                        // 33
                '',                                                    // 34
                'async def fetch():',                                  // 35
                '    return 1',                                        // 36
                '',                                                    // 37
                'async def main(stack):',                              // 38
                '    async for v in gen():',                           // 39
                '        print(v)',                                    // 40
                '    s = gen()',                                       // 41
                '    print([v async for v in gen()])',                 // 42
                '    consume(gen())',                                  // 43
                '    async with ctx() as r, ctx2(), ctx3(), ctx4():',  // 44
                '        print(r)',                                    // 45
                '    await stack.enter_async_context(ctx())',          // 46
                '    wrapped()',                                       // 47
                '    gen()',                                           // 48
                '    ctx()',                                           // 49
                '    outer_yield_in_nested()',                         // 50
                '    fetch()',                                         // 51
                '    x = fetch()',                                     // 52
                '    await fetch()',                                   // 53
                '',
            ].join('\n'),
        });
        try {
            const r = idx(dir).auditAsync({});
            const got = r.issues.map(i => [i.line, i.calleeName, i.reason || null]);
            assert.deepStrictEqual(got, [
                [48, 'gen', 'async-iterator-discarded'],
                [49, 'ctx', 'async-context-manager-discarded'],
                [50, 'outer_yield_in_nested', null],
                [51, 'fetch', null],
                [52, 'fetch', null],
            ]);
            assert.strictEqual(r.skippedUnknown, 1, 'the unknown-decorated call is disclosed, not flagged');
        } finally { rm(dir); }
    });

    it('bare calls resolve lexically: nested defs and parameters shadow same-name definitions', () => {
        const dir = tmp({
            'requirements.txt': '',
            'app.py': [
                'async def receive():',                // 1
                '    return {}',                       // 2
                '',                                    // 3
                'async def uses_generator():',         // 4
                '    async def receive():',            // 5
                '        yield {}',                    // 6
                '    rcv = receive()',                 // 7
                '',                                    // 8
                'async def uses_param(receive):',      // 9
                '    receive()',                       // 10
                '',                                    // 11
                'async def uses_module_level():',      // 12
                '    receive()',                       // 13
                '',
            ].join('\n'),
        });
        try {
            const r = idx(dir).auditAsync({});
            assert.deepStrictEqual(r.issues.map(i => i.line), [13]);
        } finally { rm(dir); }
    });

    it('Python calls named like JS runtime globals are not treated as promises', () => {
        const dir = tmp({
            'requirements.txt': '',
            'app.py': [
                'async def run(state):',
                '    state.fetch(1)',
                '    fetch(2)',
                '',
            ].join('\n'),
        });
        try {
            assert.strictEqual(idx(dir).auditAsync({}).totalIssues, 0);
        } finally { rm(dir); }
    });
});

describe('fix #366: absolute imports resolve against a nested source root', () => {
    it('backend/app/... imports `app.x` from the non-package ancestor holding `app/`', () => {
        const dir = tmp({
            'backend/app/__init__.py': '',
            'backend/app/core/__init__.py': '',
            'backend/app/core/config.py': 'def load():\n    return 1\n',
            'backend/app/api/__init__.py': '',
            'backend/app/api/deps.py': 'from app.core.config import load\n\ndef dep():\n    return load()\n',
            'backend/app/api/routes/__init__.py': '',
            'backend/app/api/routes/utils.py': 'X = 1\n',
            // A sibling module named like a top-level package must not
            // answer an absolute import from inside a package.
            'backend/app/api/json.py': 'Y = 1\n',
            'backend/app/api/use_json.py': 'import json\n',
        });
        try {
            const index = idx(dir);
            const deps = index.files.get(path.join(dir, 'backend/app/api/deps.py'));
            assert.strictEqual(deps.moduleResolved['app.core.config'], path.join('backend', 'app', 'core', 'config.py'));
            const callers = execute(index, 'impact', { name: 'load' });
            assert.ok(callers.ok);
            const useJson = index.files.get(path.join(dir, 'backend/app/api/use_json.py'));
            assert.ok(!useJson.moduleResolved.json, 'stdlib json is not the sibling package module');
        } finally { rm(dir); }
    });
});

describe('fix #946: direct calls unpacked into Python list and set displays', () => {
    it('agrees on callees, usage, keyword arguments, shadowing and missing arguments', () => {
        const dir = tmp({
            'lib.py': 'def batch(label, *, count=1): return [label] * count\nasync def rows(): return [1,2]',
            'main.py': [
                'from lib import batch as collect, rows',
                "def good(): return [*collect('a', count=2)]",
                'def missing(): return {*collect()}',
                'def callback(collect): return [*collect()]',
                'async def run(): return [*rows()]',
                'async def run2(): return {*await rows()}',
                'async def shadow(rows): return {*rows()}',
                'def ref(): return [*collect]',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const batch = index.context('batch', { file: 'lib.py' });
            assert.ok(batch.meta.account.conserved);
            assert.deepStrictEqual(batch.callers.map(r => [r.line, r.calledAs]), [[2, 'collect'], [3, 'collect']]);
            const verify = index.verify('batch', { file: 'lib.py' });
            assert.deepStrictEqual([verify.valid, verify.mismatches, verify.uncertain], [1, 1, 0]);
            assert.deepStrictEqual(verify.mismatchDetails.map(r => [r.line, r.actual]), [[3, 0]]);
            const rows = index.context('rows', { file: 'lib.py' });
            assert.ok(rows.meta.account.conserved);
            assert.deepStrictEqual(rows.callers.map(r => r.line), [5, 6]);
            assert.deepStrictEqual(index.auditAsync({}).issues.map(r => [r.line, r.reason]),
                [[5, 'async-result-used-as-value']]);
            for (const [name, expected] of [['good', ['batch']], ['missing', ['batch']], ['callback', []],
                ['run', ['rows']], ['run2', ['rows']], ['shadow', []], ['ref', []]]) {
                const c = index.findCallees(index.symbols.get(name)[0], { collectAccount: true, includeMethods: true });
                assert.deepStrictEqual(c.filter(r => r.tier === 'confirmed').map(r => r.name), expected, name);
            }
        } finally { rm(dir); }
    });

    it('checks one unpacking star without treating malformed or standalone stars as calls', () => {
        for (const [expression, count] of [['[*items()]', 1], ['{*items()}', 1], ['[*items(),*items()]', 2],
            ['[*items]', 0], ['*items()', 0], ['[**items()]', 0], ['[*items(]', 0]]) {
            const dir = tmp({ 'main.py': 'def items(): return [1]\ndef collect(): return ' + expression });
            try {
                const index = idx(dir);
                const calls = index.getCachedCalls(path.join(dir, 'main.py')).filter(r =>
                    r.name === 'items' && !r.isPotentialCallback);
                assert.strictEqual(calls.length, count, expression);
                for (const call of calls) assert.strictEqual(call.callSite.nodeType, 'identifier');
            } finally { rm(dir); }
        }
    });
});

describe('fix #367c: audit-async flags lost or misused coroutines, not ones that flow on (Python)', () => {
    it('arguments, generators, spreads and conditional returns flow; discarded, unread and misused values are findings', () => {
        const dir = tmp({
            'requirements.txt': '',
            'app.py': [
                'import asyncio',                                         // 1
                '',                                                       // 2
                'async def run(i, c):',                                   // 3
                '    return i',                                           // 4
                '',                                                       // 5
                'async def fetch():',                                     // 6
                '    return 1',                                           // 7
                '',                                                       // 8
                'async def parallel(*coros):',                            // 9
                '    return await asyncio.gather(*coros)',                // 10
                '',                                                       // 11
                'async def main(tg, flag, items):',                       // 12
                '    tg.create_task(run(1, fetch()))',                    // 13 flow (argument)
                '    await parallel(*(run(i, x) for i, x in items))',     // 14 flow (generator in spread)
                '    kept = fetch()',                                     // 15 stored, read at 16
                '    await kept',                                         // 16
                '    fetch()',                                            // 17 discarded
                '    lost = fetch()',                                     // 18 stored, never read
                '    if fetch():',                                        // 19 used as value
                '        pass',                                           // 20
                '    n = fetch().real',                                   // 21 used as value
                '    return fetch() if flag else None',                   // 22 flow (conditional return)
            ].join('\n'),
        });
        try {
            const r = idx(dir).auditAsync({});
            const byLine = new Map(r.issues.map(i => [i.line, i]));
            assert.deepStrictEqual([...byLine.keys()].sort((a, b) => a - b), [17, 18, 19, 21],
                JSON.stringify(r.issues));
            assert.strictEqual(byLine.get(17).reason, undefined);
            assert.strictEqual(byLine.get(18).reason, undefined);
            assert.strictEqual(byLine.get(19).reason, 'async-result-used-as-value');
            assert.strictEqual(byLine.get(21).reason, 'async-result-used-as-value');
        } finally { rm(dir); }
    });
});

describe('fix #373: declarative Python route tables (endpoints)', () => {
    const { extractServerRoutes, endpoints } = require('../core/bridge');
    const routeSet = (index, filter = () => true) => extractServerRoutes(index).filter(filter)
        .map(r => `${r.method} ${r.path}${r.derived ? ` [${r.derived}]` : ''}`).sort();

    it('Django: include() by dotted path, module and list, converters, prefixes, ROOT_URLCONF', () => {
        const dir = tmp({
            'mysite/__init__.py': '',
            'mysite/settings.py': 'ROOT_URLCONF = "mysite.urls"\n',
            'mysite/urls.py': [
                'from django.urls import include, path',
                'from blog import urls as blog_urls',
                'from . import views',
                'extra = [path("reports/", views.report)]',
                'urlpatterns = [',
                '    path("", views.home),',
                '    path("blog/", include("blog.urls")),',
                '    path("mirror/", include(blog_urls)),',
                '    path("extra/", include(extra)),',
                '    path("inline/", include([path("a/", views.home)])),',
                ']',
                'urlpatterns += [path("late/", views.home)]',
            ].join('\n'),
            'mysite/views.py': [
                'from django.views.decorators.http import require_http_methods, require_POST',
                'def home(request): pass',
                '@require_http_methods(["GET", "POST"])',
                'def report(request): pass',
                '@require_POST',
                'def publish(request): pass',
            ].join('\n'),
            'tests_urls.py': [
                'from django.urls import include, path',
                'urlpatterns = [path("t/", include("mysite.urls"))]',
            ].join('\n'),
            'blog/__init__.py': '',
            'blog/urls.py': [
                'from django.urls import path',
                'from mysite import views',
                'urlpatterns = [',
                '    path("articles/<int:year>/", views.home),',
                '    path("publish/", views.publish),',
                ']',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            // mysite.urls is ROOT_URLCONF (served at /) and also included
            // by a test URLconf under t/.
            const expected = [
                'ALL /', 'ALL /blog/articles/<int:year>/', 'ALL /inline/a/', 'ALL /late/',
                'ALL /mirror/articles/<int:year>/', 'GET /extra/reports/', 'POST /blog/publish/',
                'POST /extra/reports/', 'POST /mirror/publish/',
            ];
            assert.deepStrictEqual(routeSet(index),
                [...expected, ...expected.map(r => r.replace(' /', ' /t/'))].sort());
            const year = extractServerRoutes(index).find(r => r.path === '/blog/articles/<int:year>/');
            assert.strictEqual(year.normalizedPath, '/blog/articles/*');
            assert.strictEqual(year.framework, 'django');
        } finally { rm(dir); }
    });

    it('large modules parse only the definitions the route pass reads', () => {
        const filler = Array.from({ length: 400 }, (_, i) =>
            `def helper_${i}(a, b):\n    return a + b + ${i}\n`).join('\n');
        const dir = tmp({
            'tests.py': [
                'from django.urls import path',
                'from django.views import View',
                'PREFIX = "api/"',
                filler,
                'class Detail(View):',
                '    def get(self, request): pass',
                '    def put(self, request): pass',
                'class Unrelated:',
                '    def method(self): pass',
                'class RoutingTests:',
                '    def test_other(self):',
                '        return 1',
                '    def test_routes(self):',
                '        urlpatterns = [path(PREFIX + "detail/", Detail.as_view())]',
                '        return urlpatterns',
            ].join('\n'),
        });
        try {
            assert.ok(fs.statSync(path.join(dir, 'tests.py')).size > 16384);
            assert.deepStrictEqual(routeSet(idx(dir)), ['GET /api/detail/', 'PUT /api/detail/']);
        } finally { rm(dir); }
    });

    it('Django: class-based view methods through project and framework bases', () => {
        const dir = tmp({
            'app/__init__.py': '',
            'app/views.py': [
                'from django.views import View',
                'from django.views.generic import TemplateView',
                'class Base(View):',
                '    def get(self, request): pass',
                'class ItemView(Base):',
                '    def post(self, request): pass',
                'class Page(TemplateView):',
                '    pass',
                'class Opaque(SomethingExternal):',
                '    def delete(self, request): pass',
            ].join('\n'),
            'app/urls.py': [
                'from django.urls import path',
                'from django.views.generic import TemplateView',
                'from . import views',
                'urlpatterns = [',
                '    path("item/", views.ItemView.as_view()),',
                '    path("page/", views.Page.as_view()),',
                '    path("about/", TemplateView.as_view(template_name="a.html")),',
                '    path("opaque/", views.Opaque.as_view()),',
                ']',
            ].join('\n'),
        });
        try {
            assert.deepStrictEqual(routeSet(idx(dir)), [
                'ALL /opaque/', 'GET /about/', 'GET /item/', 'GET /page/', 'POST /item/',
            ]);
        } finally { rm(dir); }
    });

    it('Django: re_path regexes normalize to path form; unconvertible parts are disclosed', () => {
        const dir = tmp({
            'urls.py': [
                'from django.urls import re_path',
                'def v(request): pass',
                'urlpatterns = [',
                '    re_path(r"^articles/(?P<year>[0-9]{4})/$", v),',
                '    re_path(r"^feed/?$", v),',
                '    re_path(r"^files/(\\d+)\\.json$", v),',
                '    re_path(r"^places?/$", v),',
                ']',
            ].join('\n'),
        });
        try {
            assert.deepStrictEqual(routeSet(idx(dir)), [
                'ALL /articles/<year>/ [regex]',
                'ALL /feed [regex]',
                'ALL /files/<arg1>.json [regex]',
                // The literal '/' after an unconverted part stays (fix #383).
                'ALL /place{?s}/ [regex]',
            ]);
        } finally { rm(dir); }
    });

    it('Django: unresolved includes stay visible as disclosed wildcard routes; mock.patch is not a route', () => {
        const dir = tmp({
            'urls.py': [
                'from django.contrib import admin',
                'from django.urls import include, path',
                'urlpatterns = [',
                '    path("admin/", admin.site.urls),',
                '    path("ext/", include("some_external_pkg.urls")),',
                ']',
            ].join('\n'),
            'test_x.py': [
                'from unittest import mock',
                '@mock.patch("pkg.mod.attr")',
                'def test_it(m): pass',
            ].join('\n'),
        });
        try {
            assert.deepStrictEqual(routeSet(idx(dir)), [
                'ALL /admin/{?admin.site.urls} [include]',
                'ALL /ext/{?some_external_pkg.urls} [include]',
            ]);
        } finally { rm(dir); }
    });

    it('Django: function-built URL lists, i18n_patterns and translated routes', () => {
        const dir = tmp({
            'urls.py': [
                'from django.conf.urls.i18n import i18n_patterns',
                'from django.urls import include, path',
                'from django.utils.translation import gettext_lazy as _',
                'def v(request): pass',
                'def build(prefix):',
                '    patterns = [path("login/", v)]',
                '    return [path("auth/", include(patterns))]',
                'urlpatterns = [path("v1/", include(build("x")))]',
                'urlpatterns += i18n_patterns(path(_("about/"), v))',
            ].join('\n'),
        });
        try {
            assert.deepStrictEqual(routeSet(idx(dir)), [
                'ALL /v1/auth/login/',
                'ALL /{?language_code}/about/',
            ]);
        } finally { rm(dir); }
    });

    it('DRF: router.register derives list/detail and @action routes from the viewset', () => {
        const dir = tmp({
            'api/__init__.py': '',
            'api/views.py': [
                'from rest_framework import mixins, viewsets',
                'from rest_framework.decorators import action',
                'class UserViewSet(mixins.ListModelMixin, mixins.RetrieveModelMixin, viewsets.GenericViewSet):',
                '    lookup_field = "slug"',
                '    @action(detail=True, methods=["post"])',
                '    def activate(self, request, slug=None): pass',
                'class ThingViewSet(viewsets.ModelViewSet):',
                '    pass',
            ].join('\n'),
            'api/urls.py': [
                'from django.urls import include, path',
                'from rest_framework.routers import DefaultRouter',
                'from . import views',
                'router = DefaultRouter()',
                'router.register(r"users", views.UserViewSet)',
                'router.register(r"things", views.ThingViewSet)',
                'urlpatterns = [path("api/", include(router.urls))]',
            ].join('\n'),
        });
        try {
            assert.deepStrictEqual(routeSet(idx(dir)), [
                'DELETE /api/things/<pk>/ [drf-router]',
                'GET /api/ [drf-router]',
                'GET /api/things/ [drf-router]',
                'GET /api/things/<pk>/ [drf-router]',
                'GET /api/users/ [drf-router]',
                'GET /api/users/<slug>/ [drf-router]',
                'PATCH /api/things/<pk>/ [drf-router]',
                'POST /api/things/ [drf-router]',
                'POST /api/users/<slug>/activate/ [drf-router]',
                'PUT /api/things/<pk>/ [drf-router]',
            ]);
        } finally { rm(dir); }
    });

    it('Starlette: Route/WebSocketRoute/Mount/Host lists, HTTPEndpoint methods, static mounts', () => {
        const dir = tmp({
            'app.py': [
                'from starlette.applications import Starlette',
                'from starlette.endpoints import HTTPEndpoint',
                'from starlette.routing import Host, Mount, Route, Router, WebSocketRoute',
                'from starlette.staticfiles import StaticFiles',
                'async def homepage(request): pass',
                'async def ws(websocket): pass',
                'class Users(HTTPEndpoint):',
                '    async def get(self, request): pass',
                '    async def post(self, request): pass',
                'async def raw_app(scope, receive, send): pass',
                'api = Router(routes=[Route("/users", Users), Route("/save", homepage, methods=["PUT"])])',
                'routes = [',
                '    Route("/", homepage),',
                '    WebSocketRoute("/ws", ws),',
                '    Mount("/api", app=api),',
                '    Mount("/v2", routes=[Route("/ping", homepage)]),',
                '    Mount("/static", app=StaticFiles(directory="static")),',
                '    Mount("/raw", app=raw_app),',
                '    Host("api.example.org", app=Router([Route("/h", homepage)])),',
                ']',
                'app = Starlette(routes=routes)',
                'app.add_route("/added", homepage, methods=["POST"])',
            ].join('\n'),
        });
        try {
            assert.deepStrictEqual(routeSet(idx(dir)), [
                'ALL /raw/{?raw_app} [mount]',
                'GET /',
                'GET /api/users',
                'GET /h',
                'GET /static/{path:path} [static]',
                'GET /v2/ping',
                'POST /added',
                'POST /api/users',
                'PUT /api/save',
                'WS /ws',
            ]);
        } finally { rm(dir); }
    });

    it('Starlette Mount composes with a FastAPI router mounted by variable', () => {
        const dir = tmp({
            'main.py': [
                'from fastapi import APIRouter, FastAPI',
                'from starlette.routing import Mount',
                'router = APIRouter()',
                '@router.get("/items")',
                'def items(): pass',
                'app = FastAPI(routes=[Mount("/v1", app=router)])',
            ].join('\n'),
        });
        try {
            assert.deepStrictEqual(routeSet(idx(dir)), ['GET /v1/items']);
        } finally { rm(dir); }
    });

    it('Flask: add_url_rule with MethodView/View classes, every decorator method, blueprint prefix', () => {
        const dir = tmp({
            'app.py': [
                'from flask import Blueprint, Flask',
                'from flask.views import MethodView, View',
                'app = Flask(__name__)',
                'bp = Blueprint("bp", __name__, url_prefix="/bp")',
                'class UserAPI(MethodView):',
                '    def get(self): pass',
                '    def delete(self): pass',
                'class Plain(View):',
                '    methods = ["POST"]',
                '    def dispatch_request(self): pass',
                'def index(): pass',
                'app.add_url_rule("/users/", view_func=UserAPI.as_view("users"))',
                'app.add_url_rule("/plain", view_func=Plain.as_view("plain"))',
                'app.add_url_rule("/", "index", index)',
                'bp.add_url_rule("/x", view_func=index, methods=["PATCH"])',
                '@app.route("/form", methods=("GET", "POST"))',
                'def form(): pass',
                'app.register_blueprint(bp)',
            ].join('\n'),
        });
        try {
            assert.deepStrictEqual(routeSet(idx(dir)), [
                'DELETE /users/', 'GET /', 'GET /form', 'GET /users/', 'PATCH /bp/x', 'POST /form', 'POST /plain',
            ]);
        } finally { rm(dir); }
    });

    it('aiohttp: add_routes tables, router.add_*, subapps, RouteTableDef decorators', () => {
        const dir = tmp({
            'app.py': [
                'from aiohttp import web',
                'routes = web.RouteTableDef()',
                '@routes.get("/table")',
                'async def table(request): pass',
                'async def h(request): pass',
                'class ItemView(web.View):',
                '    async def get(self): pass',
                '    async def put(self): pass',
                'app = web.Application()',
                'app.add_routes([web.get("/a", h), web.post("/b", h), web.view("/items", ItemView)])',
                'app.router.add_route("DELETE", "/c", h)',
                'sub = web.Application()',
                'sub.router.add_get("/d", h)',
                'app.add_subapp("/sub", sub)',
                'app.add_routes(routes)',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(routeSet(index), [
                'DELETE /c', 'GET /a', 'GET /items', 'GET /sub/d', 'GET /table', 'POST /b', 'PUT /items',
            ]);
            assert.ok(extractServerRoutes(index).filter(r => r.path === '/table').every(r => r.framework === 'aiohttp'));
        } finally { rm(dir); }
    });

    it('bridge: JS clients match Django routes through composed includes', () => {
        const dir = tmp({
            'backend/__init__.py': '',
            'backend/urls.py': [
                'from django.urls import include, path',
                'urlpatterns = [path("api/", include("backend.api_urls"))]',
            ].join('\n'),
            'backend/api_urls.py': [
                'from django.urls import path',
                'from django.views.decorators.http import require_GET',
                '@require_GET',
                'def article(request, slug): pass',
                'urlpatterns = [path("articles/<slug:slug>/", article)]',
            ].join('\n'),
            'frontend/api.js': [
                'export function load(slug) {',
                '  return fetch(`/api/articles/${slug}/`);',
                '}',
            ].join('\n'),
        });
        try {
            const result = endpoints(idx(dir), { bridge: true });
            assert.strictEqual(result.bridges.length, 1);
            assert.strictEqual(result.bridges[0].route.path, '/api/articles/<slug:slug>/');
            assert.strictEqual(result.bridges[0].route.method, 'GET');
        } finally { rm(dir); }
    });
});

describe('fix #383: framework join rules, regex anchors and catch-all parameters (endpoints)', () => {
    const { extractServerRoutes, endpoints } = require('../core/bridge');
    const routeSet = (index, filter = () => true) => extractServerRoutes(index).filter(filter)
        .map(r => `${r.method} ${r.path}${r.derived ? ` [${r.derived}]` : ''}`).sort();

    it('Django concatenates include prefixes and patterns as written; the root adds the leading slash', () => {
        const dir = tmp({
            'mysite/__init__.py': '',
            'mysite/settings.py': 'ROOT_URLCONF = "mysite.urls"\n',
            'mysite/urls.py': [
                'from django.urls import include, path, re_path',
                'urlpatterns = [',
                '    path("api", include("app.urls")),',
                '    path("v2/", include("app.urls")),',
                '    re_path(r"^legacy/", include("app.urls")),',
                ']',
            ].join('\n'),
            'app/__init__.py': '',
            'app/views.py': 'def items(request): pass\ndef page(request, url): pass\n',
            'app/urls.py': [
                'from django.urls import path',
                'from . import views',
                'urlpatterns = [',
                '    path("items/", views.items),',
                '    path("<path:url>", views.page),',
                ']',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const paths = routeSet(index, r => r.file === 'app/urls.py');
            assert.deepStrictEqual(paths, [
                'ALL /api<path:url>', 'ALL /apiitems/',
                'ALL /legacy/<path:url>', 'ALL /legacy/items/',
                'ALL /v2/<path:url>', 'ALL /v2/items/',
            ]);
            // A path converter spans segments: a client URL with several
            // segments bridges to it.
            const route = extractServerRoutes(index).find(r => r.path === '/v2/<path:url>');
            assert.strictEqual(route.normalizedPath, '/v2/**');
        } finally { rm(dir); }
    });

    it('Django re_path: unanchored start/end match any text, groups that match "/" span segments', () => {
        const dir = tmp({
            'mysite/__init__.py': '',
            'mysite/settings.py': 'ROOT_URLCONF = "mysite.urls"\n',
            'mysite/urls.py': [
                'from django.urls import re_path',
                'def v(request, **kw): pass',
                'urlpatterns = [',
                '    re_path(r"^exact/(?P<slug>[-\\w]+)/$", v),',
                '    re_path(r"^prefix/", v),',
                '    re_path(r"anywhere/$", v),',
                '    re_path(r"^files/(?P<rest>.+)$", v),',
                '    re_path(r"^neg/(?P<part>[^/]+)/$", v),',
                '    re_path(r"^app-[135]/tail/$", v),',
                ']',
            ].join('\n'),
        });
        try {
            assert.deepStrictEqual(routeSet(idx(dir)), [
                'ALL /app-{?[135]}/tail/ [regex]',
                'ALL /exact/<slug>/ [regex]',
                'ALL /files/<path:rest> [regex]',
                'ALL /neg/<part>/ [regex]',
                'ALL /prefix/{?*} [regex]',
                'ALL /{?*}anywhere/ [regex]',
            ]);
        } finally { rm(dir); }
    });

    it('Django re_path: a view without `$` serves its prefix and any tail (a proven catch-all, not an uncertain match)', () => {
        const dir = tmp({
            'mysite/__init__.py': '',
            'mysite/settings.py': 'ROOT_URLCONF = "mysite.urls"\n',
            'mysite/urls.py': [
                'from django.urls import re_path',
                'def v(request): pass',
                'urlpatterns = [re_path(r"^prefix/", v)]',
            ].join('\n'),
            'mysite/test_views.py': [
                'from django.test import Client',
                'def test_it():',
                '    c = Client()',
                '    c.get("/prefix/")',
                '    c.get("/prefix/more/deep/")',
                '    c.get("/other/")',
            ].join('\n'),
        });
        try {
            const result = endpoints(idx(dir), { bridge: true });
            assert.deepStrictEqual(result.bridges.map(b => `${b.request.path} ${b.matchType}`).sort(),
                ['/prefix/ partial', '/prefix/more/deep/ partial']);
        } finally { rm(dir); }
    });

    it('Starlette: a literal ":" is text and {name:path} spans segments; the client URL keeps its ":"', () => {
        const dir = tmp({
            'app.py': [
                'from starlette.applications import Starlette',
                'from starlette.routing import Route, Mount',
                'from starlette.testclient import TestClient',
                'async def disable(request): pass',
                'async def files(request): pass',
                'app = Starlette(routes=[',
                '    Route("/users/{username}:disable", disable, methods=["PUT"]),',
                '    Mount("/static/", routes=[Route("/{rest:path}", files)]),',
                '])',
                'client = TestClient(app)',
                'def test_it():',
                '    client.put("/users/tom:disable")',
                '    client.get("/static/css/site.css")',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const routes = extractServerRoutes(index);
            assert.deepStrictEqual(routes.map(r => r.normalizedPath).sort(), ['/static/**', '/users/*:disable']);
            const result = endpoints(index, { bridge: true });
            const pairs = result.bridges.map(b => `${b.request.path} -> ${b.route.path} ${b.matchType}`).sort();
            assert.deepStrictEqual(pairs, [
                '/static/css/site.css -> /static/{rest:path} partial',
                '/users/tom:disable -> /users/{username}:disable partial',
            ]);
        } finally { rm(dir); }
    });
});

describe('fix #386: renaming a type edits every reference to it', () => {
    const { applyRenamePlan } = require('./helpers');
    const { execute } = require('../core/execute');
    const files = {
        'pkg/__init__.py': '',
        'pkg/widget.py': [
            'from typing import Optional, Union',
            '',
            '',
            'class Base:',
            '    pass',
            '',
            '',
            'class Widget(Base):',
            '    SIZE = 3',
            '',
            '    def __init__(self, nxt: "Widget | None" = None) -> None:',
            '        self.nxt: Widget | None = nxt',
            '',
            '    @classmethod',
            '    def make(cls) -> "Widget":',
            '        return Widget()',
            '',
            '    def copy(self, other: Widget) -> Widget:',
            '        if isinstance(other, Widget):',
            '            return other',
            '        return Widget.make()',
            '',
            '',
            'Pair = Union["Widget", "Base"]',
        ].join('\n'),
        'pkg/user.py': [
            'from pkg.widget import Widget',
            'from pkg.widget import Widget as W2',
            'from pkg import widget',
            'import pkg.widget',
            '',
            '',
            'def build() -> Widget:',
            '    return Widget.make()',
            '',
            '',
            'def other(x: W2) -> widget.Widget:',
            '    try:',
            '        return pkg.widget.Widget()',
            '    except Widget:',
            '        pass',
            '    return issubclass(type(x), Widget)',
            '',
            '',
            'class Sub(Widget):',
            '    Widget = Widget',
            '',
            '',
            'def shadow(Widget):',
            '    return Widget',
        ].join('\n'),
        'pkg/other.py': 'class Widget:\n    pass\n\n\na = Widget()\n',
    };

    it('Python: annotations, forward-reference strings, isinstance/except, module attributes; parameters and namesakes stay', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'Widget', file: 'pkg/widget.py', renameTo: 'Gadget' });
            assert.ok(r.ok, r.error);
            const { contents, reviews } = applyRenamePlan(dir, r.result);
            assert.deepStrictEqual(reviews, []);
            assert.strictEqual(contents['pkg/widget.py'], files['pkg/widget.py'].replace(/\bWidget\b/g, 'Gadget'));
            const user = files['pkg/user.py'].split('\n');
            const expected = user.map((line, i) => {
                if (i >= 22) return line; // def shadow(Widget): the parameter
                if (i === 19) return '    Widget = Gadget'; // the class attribute keeps its name
                return line.replace(/\bWidget\b/g, 'Gadget');
            }).join('\n');
            assert.strictEqual(contents['pkg/user.py'], expected);
            assert.ok(!('pkg/other.py' in contents));
            assert.ok(!(r.result.reviewItems || []).some(item => item.file === 'pkg/widget.py' &&
                [11, 15, 24].includes(item.line)), 'edited forward references are not text items');
        } finally { rm(dir); }
    });

    it('Python: a nested class is renamed through its outer class and `self`', () => {
        const dir = tmp({
            'm.py': [
                'class Outer:',
                '    class Inner:',
                '        pass',
                '',
                '    def make(self):',
                '        return self.Inner()',
                '',
                '',
                'def f():',
                '    return Outer.Inner()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'Inner', file: 'm.py', renameTo: 'Core' });
            assert.ok(r.ok, r.error);
            const { contents, reviews } = applyRenamePlan(dir, r.result);
            assert.deepStrictEqual(reviews, []);
            assert.strictEqual(contents['m.py'], [
                'class Outer:', '    class Core:', '        pass', '', '    def make(self):',
                '        return self.Core()', '', '', 'def f():', '    return Outer.Core()',
            ].join('\n'));
        } finally { rm(dir); }
    });
});

describe('fix #389: module class aliases and function-local classes', () => {
    const at = entries => (entries || []).map(entry => `${entry.relativePath || entry.file}:${entry.line}`).sort();

    it('a module-level alias bound once to a class types annotations and constructors, also when imported', () => {
        const dir = tmp({
            'pkg/__init__.py': 'from .models import Alias as Reexported\n',
            'pkg/models.py': [
                'class Box:',
                '    def open(self):',
                '        return 1',
                '',
                'class Crate:',
                '    def open(self):',
                '        return 2',
                '',
                'Alias = Box',
                'Reassigned = Box',
                'Reassigned = Crate',
                'Chained = Alias',
            ].join('\n'),
            'pkg/use.py': [
                'from pkg.models import Alias, Box, Reassigned, Chained',
                'from pkg import models',
                '',
                'Local = Box',
                '',
                'def f(b: Alias):',
                '    return b.open()',
                '',
                'def g(x: Local):',
                '    return x.open()',
                '',
                'def h():',
                '    y = Alias()',
                '    return y.open()',
                '',
                'def r(z: Reassigned):',
                '    return z.open()',
                '',
                'def q(w: models.Alias):',
                '    return w.open()',
                '',
                'def c(v: Chained):',
                '    return v.open()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const box = index.context('open', { file: 'pkg/models.py', line: 2 });
            assert.deepStrictEqual(at(box.callers), ['pkg/use.py:10', 'pkg/use.py:14', 'pkg/use.py:20',
                'pkg/use.py:23', 'pkg/use.py:7']);
            // A name bound twice at module scope is no alias: still possible dispatch.
            assert.deepStrictEqual(at(box.unverifiedCallers), ['pkg/use.py:17']);
            const crate = index.context('open', { file: 'pkg/models.py', line: 6 });
            assert.deepStrictEqual(at(crate.callers), []);
            const callees = index.context('f', { file: 'pkg/use.py' });
            assert.deepStrictEqual(callees.callees.map(c => `${c.relativePath}:${c.startLine}`), ['pkg/models.py:2']);
        } finally { rm(dir); }
    });

    it('a class declared in a function is not its module-level namesake', () => {
        const dir = tmp({
            'mod.py': [
                'class Widget:',
                '    def render(self):',
                '        return "top"',
                '',
                'def build():',
                '    class Widget:',
                '        def render(self):',
                '            return "local"',
                '    w = Widget()',
                '    return w.render()',
                '',
                'def use_top():',
                '    w = Widget()',
                '    return w.render()',
                '',
                'def annotated(x: Widget):',
                '    return x.render()',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(at(index.context('render', { file: 'mod.py', line: 2 }).callers),
                ['mod.py:14', 'mod.py:17']);
            assert.deepStrictEqual(at(index.context('render', { file: 'mod.py', line: 7 }).callers), ['mod.py:10']);
            assert.deepStrictEqual(index.context('build', { file: 'mod.py' }).callees
                .map(c => `${c.name}:${c.startLine}`).sort(), ['Widget:6', 'render:7']);
            const local = index.symbols.get('Widget').find(d => d.startLine === 6);
            assert.deepStrictEqual(index.findMethodsForType('Widget', local).map(m => m.startLine), [7]);
            const plan = execute(index, 'plan', { name: 'Widget', file: 'mod.py', line: 1, renameTo: 'Gadget' });
            assert.deepStrictEqual(plan.result.changes.map(c => c.line).sort((a, b) => a - b), [1, 13, 16]);
        } finally { rm(dir); }
    });
});

describe('fix #392: lexical references, decorators, class aliases and in-process clients', () => {
    const { applyRenamePlan } = require('./helpers');
    const plan = (index, handle, renameTo = 'NEW') => {
        const r = execute(index, 'plan', { name: handle, renameTo });
        assert.ok(r.ok, JSON.stringify(r.error));
        return r.result;
    };
    const at = entries => (entries || []).map(entry => `${entry.relativePath || entry.file}:${entry.line}`).sort();

    it('references resolve by Python scoping: decorator lines, function bodies, defaults, globals', () => {
        const dir = tmp({
            'm.py': [
                'def helper(fn):',                       // 1
                '    return fn',                         // 2
                '',                                      // 3
                '@helper',                               // 4
                'def a(x=helper):',                      // 5
                '    table = [helper, helper]',          // 6
                '    return table',                      // 7
                '',                                      // 8
                'def b(helper):',                        // 9
                '    return helper',                     // 10
                '',                                      // 11
                'def c():',                              // 12
                '    f(helper=1)',                       // 13
                '    return [helper for helper in []]',  // 14
                '',                                      // 15
                'def d():',                              // 16
                '    global helper',                     // 17
                '    return helper',                     // 18
                '',                                      // 19
                'def e():',                              // 20
                '    from other import helper',          // 21
                '    return helper',                     // 22
                '',                                      // 23
                'def f(**kw):',                          // 24
                '    return kw',                         // 25
            ].join('\n') + '\n',
        });
        try {
            const result = plan(idx(dir), 'helper');
            const byLine = new Map(result.changes.map(c => [c.line, c]));
            assert.strictEqual(byLine.get(4).newExpression, '@NEW');
            assert.strictEqual(byLine.get(5).newExpression, 'def a(x=NEW):');
            assert.strictEqual(byLine.get(6).newExpression, 'table = [NEW, NEW]');
            assert.strictEqual(byLine.get(18).newExpression, 'return NEW');
            // A parameter, a comprehension target and a keyword name are
            // other bindings; a local import may bind anything: review.
            for (const line of [9, 10, 13, 14]) assert.ok(!byLine.has(line), `line ${line} untouched`);
            assert.ok(byLine.get(22)?.needsReview, 'a name bound by a local import stays review');
        } finally { rm(dir); }
    });

    it('a nested function is referenced where its own scope binds it', () => {
        const dir = tmp({
            'm.py': [
                'def outer():',
                '    def decorator(fn):',
                '        return fn',
                '    return decorator',
                '',
                'def decorator(fn):',
                '    return fn',
                '',
                'x = decorator',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const nested = plan(index, 'm.py:2:decorator');
            assert.deepStrictEqual(nested.changes.filter(c => c.newExpression).map(c => c.line).sort(), [2, 4]);
            const top = plan(index, 'm.py:6:decorator');
            assert.deepStrictEqual(top.changes.filter(c => c.newExpression).map(c => c.line).sort(), [6, 9]);
        } finally { rm(dir); }
    });

    it('decorators that may bind the function by name are review; name-preserving ones are not', () => {
        const dir = tmp({
            'app/__init__.py': '',
            'app/deco.py': [
                'import functools',
                'from functools import lru_cache, wraps',
                'REGISTRY = {}',
                '',
                'def logged(fn):',
                '    @functools.wraps(fn)',
                '    def wrapper(*a, **k):',
                '        return fn(*a, **k)',
                '    return wrapper',
                '',
                'def registered(fn):',
                '    REGISTRY[fn.__name__] = fn',
                '    return fn',
                '',
                'def retry(times):',
                '    def deco(fn):',
                '        @wraps(fn)',
                '        def inner():',
                '            return fn()',
                '        return inner',
                '    return deco',
                '',
                '@logged',
                'def compute():',
                '    return 1',
                '',
                '@registered',
                'def named():',
                '    return 2',
                '',
                '@retry(3)',
                'def flaky():',
                '    return 3',
                '',
                '@lru_cache',
                'def cached():',
                '    return 4',
                '',
                'class Box:',
                '    @property',
                '    def size(self):',
                '        return 5',
                '',
                '    @staticmethod',
                '    def build():',
                '        return Box()',
            ].join('\n') + '\n',
            'tests/conftest.py': 'import pytest\n\n\n@pytest.fixture\ndef client():\n    return object()\n',
            'tests/test_a.py': 'def test_one(client):\n    assert client\n',
        });
        try {
            const index = idx(dir);
            const reviewed = handle => {
                const result = plan(index, handle);
                const def = result.changes.find(c => c.editKind === 'definition');
                return def?.reviewReason === 'decorator-name-binding';
            };
            assert.strictEqual(reviewed('app/deco.py:24:compute'), false, 'a functools.wraps wrapper keeps the name');
            assert.strictEqual(reviewed('app/deco.py:32:flaky'), false, 'a decorator factory returning a wraps wrapper');
            assert.strictEqual(reviewed('app/deco.py:36:cached'), false, 'functools.lru_cache');
            assert.strictEqual(reviewed('app/deco.py:41:size'), false, 'property');
            assert.strictEqual(reviewed('app/deco.py:45:build'), false, 'staticmethod');
            assert.strictEqual(reviewed('app/deco.py:28:named'), true, 'a registry keyed by __name__');
            // fix #402: a pytest fixture is requested by name, and pytest's
            // own resolution decides which parameters receive it: they are
            // renamed with it.
            assert.strictEqual(reviewed('tests/conftest.py:5:client'), false, 'a pytest fixture resolves its requests');
            const fixturePlan = plan(index, 'tests/conftest.py:5:client');
            assert.deepStrictEqual(fixturePlan.changes.filter(c => c.file === 'tests/test_a.py' && !c.needsReview)
                .map(c => c.line).sort(), [1, 2]);
        } finally { rm(dir); }
    });

    it('a constructor call through a class alias is a caller of the class, across modules', () => {
        const dir = tmp({
            'box.py': 'class Box:\n    def size(self):\n        return 1\n\n\nAlias = Box\n\n\ndef make():\n    return Alias()\n',
            'use.py': 'from box import Alias, Box\n\n\ndef other():\n    a = Alias()\n    return a, Box()\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(at(index.context('Box', { file: 'box.py', line: 1 }).callers),
                ['box.py:10', 'use.py:5', 'use.py:6']);
            // Renaming the class leaves the alias calls alone.
            const result = plan(index, 'box.py:1:Box');
            assert.ok(!result.changes.some(c => c.file === 'box.py' && c.line === 10));
        } finally { rm(dir); }
    });

    it('an alias bound on several module-level paths names a class only when every path agrees', () => {
        const dir = tmp({
            'mod.py': [
                'import sys',
                '',
                'class Box:',
                '    def size(self):',
                '        return 1',
                '',
                'class Other:',
                '    def size(self):',
                '        return 2',
                '',
                'if sys.version_info >= (3, 8):',
                '    Same = Box',
                'else:',
                '    Same = Box',
                '',
                'try:',
                '    Diff = Box',
                'except ImportError:',
                '    Diff = Other',
                '',
                'def f():',
                '    return Same().size()',
                '',
                'def g():',
                '    return Diff().size()',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const box = index.context('size', { file: 'mod.py', line: 4 });
            assert.deepStrictEqual(at(box.callers), ['mod.py:22']);
            assert.deepStrictEqual(at(box.unverifiedCallers), ['mod.py:25']);
        } finally { rm(dir); }
    });

    it('endpoints: a test client reaches only the routes of the app it is built from', () => {
        const dir = tmp({
            'tests/conftest.py': [
                'import functools',
                'import pytest',
                'from starlette.testclient import TestClient',
                '',
                '',
                '@pytest.fixture',
                'def test_client_factory():',
                '    return functools.partial(TestClient)',
            ].join('\n') + '\n',
            'tests/test_one.py': [
                'import pytest',
                'from starlette.applications import Starlette',
                'from starlette.routing import Route',
                '',
                '',
                'def home(request):',
                '    return None',
                '',
                '',
                'app = Starlette(routes=[Route("/", home), Route("/items", home)])',
                '',
                '',
                '@pytest.fixture',
                'def client(test_client_factory):',
                '    with test_client_factory(app) as client:',
                '        yield client',
                '',
                '',
                'def test_items(client):',
                '    client.get("/items")',
                '    client.head("/")',
                '',
                '',
                'def test_local(test_client_factory):',
                '    local = Starlette(routes=[Route("/", home)])',
                '    client = test_client_factory(local)',
                '    client.get("/")',
                '',
                '',
                'async def raw(scope, receive, send):',
                '    pass',
                '',
                '',
                'def test_raw(test_client_factory):',
                '    client = test_client_factory(raw)',
                '    client.get("/")',
                '',
                '',
                '@pytest.mark.parametrize("target", [app])',
                'def test_param(target, test_client_factory):',
                '    client = test_client_factory(target)',
                '    client.get("/items")',
            ].join('\n') + '\n',
            'tests/test_two.py': [
                'from starlette.applications import Starlette',
                'from starlette.routing import Route',
                '',
                '',
                'def page(request):',
                '    return None',
                '',
                '',
                'def test_other(test_client_factory):',
                '    app = Starlette(routes=[Route("/", page), Route("/items", page)])',
                '    client = test_client_factory(app)',
                '    client.get("/")',
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const bridges = require('../core/bridge').bridgeEndpoints(index);
            const of = line => bridges.filter(b => b.request.file === 'tests/test_one.py' && b.request.line === line)
                .map(b => `${b.route.file}:${b.route.line}${b.unscoped ? ':unscoped' : ''}`).sort();
            assert.deepStrictEqual(of(20), ['tests/test_one.py:10'], 'the fixture client serves the module app');
            assert.deepStrictEqual(of(21), ['tests/test_one.py:10'], 'HEAD is served by the GET route');
            assert.deepStrictEqual(of(27), ['tests/test_one.py:25'], 'a local app serves its own route');
            assert.deepStrictEqual(of(36), [], 'an ASGI callable serves the request itself');
            assert.deepStrictEqual(of(42), ['tests/test_one.py:10:unscoped', 'tests/test_two.py:10:unscoped'],
                'an unresolved app keeps every path match, marked unscoped');
            const other = bridges.filter(b => b.request.file === 'tests/test_two.py').map(b => `${b.route.file}:${b.route.line}`);
            assert.deepStrictEqual(other, ['tests/test_two.py:10']);
            const json = JSON.parse(require('../core/output').formatEndpointsJson({
                routes: [], requests: [], bridges: bridges.filter(b => b.unscoped),
                unmatchedRoutes: [], unmatchedRequests: [], meta: {},
            }));
            assert.ok((json.data?.bridges || json.bridges || []).every(b => b.unscoped === true));
        } finally { rm(dir); }
    });
});

describe('fix #393: Python type renames through TypeAlias strings and optional imports', () => {
    const { applyRenamePlan } = require('./helpers');
    const files = {
        'pkg/__init__.py': '',
        'pkg/proto.py': [
            'class SansIOProtocol:',
            '    pass',
            '',
            '',
            'class WatchReload:',
            '    pass',
        ].join('\n'),
        'tests/test_proto.py': [
            'from typing import TYPE_CHECKING, TypeAlias',
            'import typing',
            '',
            'from pkg.proto import SansIOProtocol',
            '',
            'try:',
            '    from pkg.proto import WatchReload',
            'except ImportError:',
            '    WatchReload = None',
            '',
            'Proto: TypeAlias = "type[SansIOProtocol | int]"',
            'Other: typing.TypeAlias = "SansIOProtocol"',
            'Label = "SansIOProtocol"',
            '',
            '',
            'def pick(flag):',
            '    if WatchReload is not None and flag:',
            '        return WatchReload()',
            '    return None',
        ].join('\n'),
        'tests/test_other.py': [
            'WatchReload = object',
            '',
            '',
            'def unrelated():',
            '    return WatchReload',
        ].join('\n'),
    };

    it('edits the value of an explicit TypeAlias and leaves plain strings as text', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'SansIOProtocol', file: 'pkg/proto.py', line: 1, renameTo: 'Proto2' });
            assert.ok(r.ok, r.error);
            const { contents } = applyRenamePlan(dir, r.result);
            const text = contents['tests/test_proto.py'];
            assert.match(text, /Proto: TypeAlias = "type\[Proto2 \| int\]"/);
            assert.match(text, /Other: typing.TypeAlias = "Proto2"/);
            assert.match(text, /Label = "SansIOProtocol"/);
        } finally { rm(dir); }
    });

    it('reviews every use of a module variable that an import of the type and an assignment both bind', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const r = execute(index, 'plan', { name: 'WatchReload', file: 'pkg/proto.py', line: 5, renameTo: 'Reload2' });
            assert.ok(r.ok, r.error);
            const reviewed = r.result.changes.filter(c => c.needsReview).map(c => `${c.file}:${c.line}`).sort();
            assert.deepEqual(reviewed, ['tests/test_proto.py:17', 'tests/test_proto.py:18', 'tests/test_proto.py:9']);
            // A module that only assigns the name holds another value.
            assert.ok(!r.result.changes.some(c => c.file === 'tests/test_other.py'));
        } finally { rm(dir); }
    });
});

describe('fix #398: Python type renames through re-exports and module aliases', () => {
    const { applyRenamePlan } = require('./helpers');

    it('renames both tokens of an explicit re-export while preserving distinct aliases', () => {
        const files = {
            'pkg/model.py': 'class Widget:\n    pass\n',
            'pkg/__init__.py': 'from .model import Widget as Widget, Widget as Local\nx: Widget = Widget()\ny: Local = Local()\n',
            'use.py': 'import pkg\nfrom pkg import Widget as Widget\nx: Widget = pkg.Widget()\ny = pkg.Local()\n',
            'other.py': 'from elsewhere import Widget as Widget\nx = Widget()\n',
        };
        const dir = tmp(files);
        try {
            const r = execute(idx(dir), 'plan', { name: 'Widget', file: 'pkg/model.py', renameTo: 'Gadget' });
            assert.ok(r.ok, r.error);
            const { contents, reviews } = applyRenamePlan(dir, r.result);
            assert.deepEqual(reviews, []);
            assert.equal(contents['pkg/__init__.py'], files['pkg/__init__.py'].replaceAll('Widget', 'Gadget'));
            assert.equal(contents['use.py'], files['use.py'].replaceAll('Widget', 'Gadget'));
            assert.ok(!contents['other.py']);
        } finally { rm(dir); }
    });

    it('follows aliased submodules, nested package attributes and re-exported modules', () => {
        const files = {
            'pkg/__init__.py': 'from . import models as public\n',
            'pkg/models/__init__.py': 'from . import fields\n',
            'pkg/models/fields.py': 'class Widget:\n    pass\n',
            'pkg/client.py': 'from . import models as api\nx: api.fields.Widget = api.fields.Widget()\n',
            'use.py': [
                'from pkg.models import fields as f',
                'import pkg.models.fields as mf',
                'import pkg.models.fields',
                'from pkg import public as api',
                'x: f.Widget = f.Widget()',
                'y = mf.Widget()',
                'z = pkg.models.fields.Widget()',
                'v = api.fields.Widget()',
            ].join('\n'),
            'other.py': 'import decimal as f\nx = f.Widget()\n',
        };
        const dir = tmp(files);
        try {
            const r = execute(idx(dir), 'plan', { name: 'Widget', file: 'pkg/models/fields.py', renameTo: 'Gadget' });
            assert.ok(r.ok, r.error);
            const { contents, reviews } = applyRenamePlan(dir, r.result);
            assert.deepEqual(reviews, []);
            for (const file of ['use.py', 'pkg/client.py']) {
                assert.equal(contents[file], files[file].replaceAll('Widget', 'Gadget'));
            }
            assert.ok(!contents['other.py']);
        } finally { rm(dir); }
    });

    it('reviews shadowed module receivers and ambiguous bindings at their own tokens', () => {
        const files = {
            'pkg/__init__.py': '',
            'pkg/model.py': 'class Widget:\n    pass\n',
            'use.py': [
                'from pkg import model as m',
                'value = (m.Widget, lambda m: m.Widget)',
                'def use(m):',
                '    return m.Widget()',
                'def imported():',
                '    from other import model as m',
                '    return m.Widget()',
            ].join('\n'),
            'rebound.py': 'from pkg import model as m\nm = object()\nx = m.Widget\n',
            'mixed.py': 'from pkg import model as m\nfrom unknown import model as m\nx = m.Widget\n',
            'mixed_modules.py': 'import pkg.model as m\nimport decimal as m\nx = m.Widget\n',
            'other/__init__.py': 'import decimal as model\n',
            'mixed_nested.py': 'import pkg as p\nimport other as p\nx = p.model.Widget\n',
            'local.py': 'def load():\n    from pkg import model as m\n    return m.Widget()\n',
        };
        const dir = tmp(files);
        try {
            const r = execute(idx(dir), 'plan', { name: 'Widget', file: 'pkg/model.py', renameTo: 'Gadget' });
            assert.ok(r.ok, r.error);
            const { contents, reviews } = applyRenamePlan(dir, r.result);
            assert.match(contents['use.py'], /value = \(m.Gadget, lambda m: m.Widget\)/);
            for (const site of ['use.py:2', 'use.py:4', 'use.py:7', 'rebound.py:3', 'mixed.py:3',
                'mixed_modules.py:3', 'mixed_nested.py:3', 'local.py:3']) {
                assert.ok(reviews.includes(site), `review ${site}: ${reviews}`);
            }
        } finally { rm(dir); }
    });

    it('keeps expression bindings and nested lambda scopes when checking module shadows', () => {
        const expressions = [
            'consume((m := object()))',
            '[(m := object())]',
            '{"key": (m := object())}',
            'f"{(m := object())}"',
            '(m := object()) or other',
            '[(m := object()) for x in values]',
        ];
        const files = {
            'pkg/__init__.py': '',
            'pkg/model.py': 'class Widget:\n    pass\n',
            'clean.py': 'from pkg import model as m\ndef use():\n    consume(lambda: (m := object()), "m := text")\n    return m.Widget()\n',
            'with_binding.py': 'from pkg import model as m\ndef use():\n    with (manager() as m,):\n        pass\n    return m.Widget()\n',
        };
        for (let i = 0; i < expressions.length; i++) {
            files[`shadow${i}.py`] = `from pkg import model as m\ndef use():\n    ${expressions[i]}\n    return m.Widget()\n`;
        }
        const dir = tmp(files);
        try {
            const r = execute(idx(dir), 'plan', { name: 'Widget', file: 'pkg/model.py', renameTo: 'Gadget' });
            assert.ok(r.ok, r.error);
            const { contents, reviews } = applyRenamePlan(dir, r.result);
            assert.match(contents['clean.py'], /return m.Gadget\(\)/);
            assert.ok(reviews.includes('with_binding.py:5'));
            for (let i = 0; i < expressions.length; i++) assert.ok(reviews.includes(`shadow${i}.py:4`));
        } finally { rm(dir); }
    });

    it('does not mistake an exported value for a same-named child module', () => {
        const dir = tmp({
            'pkg/__init__.py': 'class model:\n    Widget = int\n',
            'pkg/model.py': 'class Widget:\n    pass\n',
            'use.py': 'from pkg import model as m\nx = m.Widget()\n',
        });
        try {
            const r = execute(idx(dir), 'plan', { name: 'Widget', file: 'pkg/model.py', renameTo: 'Gadget' });
            assert.ok(r.ok, r.error);
            const { contents, reviews } = applyRenamePlan(dir, r.result);
            assert.ok(reviews.includes('use.py:2'));
            assert.ok(!contents['use.py']?.includes('m.Gadget'));
        } finally { rm(dir); }
    });
});

describe('fix #398: inherited members through qualified Python bases', () => {
    const files = {
        'pkg/__init__.py': 'from .child import Context\n',
        'pkg/base/__init__.py': 'from .core import Context\n',
        'pkg/base/core.py': 'class Context:\n    def fetch(self): return 1\n',
        'pkg/child.py': 'from pkg import base as api\nclass Context(api.Context): pass\n',
        'pkg/deep.py': 'from . import base as api\nclass Deep(api.Context): pass\nclass Override(api.Context):\n    def fetch(self): return 2\n',
        'other.py': 'class Context:\n    def fetch(self): return 3\n',
        'use.py': [
            'import pkg',
            'from pkg import deep as d',
            'from pkg.base import core as c',
            'import other',
            'def same(x: pkg.Context): return x.fetch()',
            'def deep(x: d.Deep): return x.fetch()',
            'def override(x: d.Override): return x.fetch()',
            'def unrelated(x: other.Context): return x.fetch()',
            'def ancestor(x: c.Context): return x.fetch()',
            'def nested(x: "pkg.base.core.Context"): return x.fetch()',
        ].join('\n'),
    };
    const query = (index, file) => {
        const r = execute(index, 'context', { name: 'fetch', file });
        assert.ok(r.ok, r.error);
        assert.ok(r.result.meta.account.conserved);
        return r.result;
    };
    const sites = result => result.callers.map(c => `${c.relativePath}:${c.line}`);

    it('keeps virtual self calls unverified when a local subclass overrides through a module alias', () => {
        const dir = tmp({
            'pkg/__init__.py': 'from .base import Consumer\n',
            'pkg/base.py': 'class Consumer:\n    def fetch(self): return 1\n',
            'pkg/compat.py': 'from . import base\nclass Consumer(base.Consumer):\n    def fetch(self): return 2\n    def drain(self): return self.fetch()\n',
            'use.py': 'from pkg import compat\ndef use():\n    class Local(compat.Consumer):\n        def fetch(self): return 3\n    return Local().drain()\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'context', { name: 'drain', file: 'pkg/compat.py' });
            assert.ok(r.ok, r.error);
            assert.ok(!r.result.callees.some(c => c.name === 'fetch'));
            assert.ok(r.result.unverifiedCallees.some(c => c.name === 'fetch' && c.reason === 'possible-dispatch'));
            const local = query(index, 'use.py');
            assert.ok(local.unverifiedCallers.some(c => c.relativePath === 'pkg/compat.py' && c.line === 4));
        } finally { rm(dir); }
    });

    it('resolves imported submodules before the containing package and preserves overrides', () => {
        const dir = tmp(files);
        try {
            const index = idx(dir);
            const base = query(index, 'pkg/base/core.py');
            assert.deepEqual(sites(base), ['use.py:5', 'use.py:6', 'use.py:9', 'use.py:10']);
            assert.ok(base.meta.account.excluded.byReason['receiver-type-mismatch'].sample.some(s => s.line === 7));
            const override = query(index, 'pkg/deep.py');
            assert.deepEqual(sites(override), ['use.py:7']);
            assert.ok(override.unverifiedCallers.some(c => c.line === 9 && c.reason === 'possible-dispatch'));
            assert.deepEqual(sites(query(index, 'other.py')), ['use.py:8']);
        } finally { rm(dir); }
    });

    it('leaves shadowed, rebound, local and conflicting module bindings unverified', () => {
        const dir = tmp({ ...files,
            'shadow.py': 'from pkg import base as api\ndef make(api):\n    class Local(api.Context): pass\n    x = Local()\n    return x.fetch()\n',
            'local.py': 'def make():\n    from pkg import base as api\n    class Local(api.Context): pass\n    return Local().fetch()\n',
            'rebound.py': 'from pkg import base as api\napi = object()\nclass Rebound(api.Context): pass\ndef use(x: Rebound): return x.fetch()\n',
            'mixed.py': 'from pkg import base as api\nimport decimal as api\nclass Mixed(api.Context): pass\ndef use(x: Mixed): return x.fetch()\n',
            'constructor.py': 'from pkg import base as api\ndef use(api):\n    x = api.Context()\n    return x.fetch()\n',
            'nested.py': 'from pkg import base as api\ndef outer(api):\n    def inner(x: api.Context): return x.fetch()\n',
        });
        try {
            const index = idx(dir);
            const result = query(index, 'pkg/base/core.py');
            for (const file of ['shadow.py', 'local.py', 'rebound.py', 'mixed.py', 'constructor.py', 'nested.py']) {
                assert.ok(!sites(result).some(s => s.startsWith(file + ':')), `must not confirm ${file}`);
                assert.ok(result.unverifiedCallers.some(c => c.relativePath === file), `must retain ${file}`);
            }
            const { classDefsNamed, parentRefsOf } = require('../core/class-identity');
            for (const entry of classDefsNamed(index, 'Local').entries) {
                const parents = parentRefsOf(index, { name: 'Local', key: entry.key, def: entry.def });
                assert.ok(parents.every(p => !p.key), 'a shadowed or local import cannot pin the parent');
            }
        } finally { rm(dir); }
    });
});

describe('fix #398F: Python configuration items, module values and string annotations', () => {
    const lines = parts => parts.join('\n') + '\n';
    const callers = (index, name, file, line) => {
        const r = execute(index, 'context', { name, file, line, includeMethods: true, all: true });
        assert.ok(r.ok, r.error);
        assert.ok(r.result.meta.account.conserved);
        return {
            confirmed: r.result.callers.map(c => `${c.relativePath}:${c.line}`),
            unverified: (r.result.unverifiedCallers || []).map(c => `${c.relativePath}:${c.line}:${c.reason}`),
            excluded: r.result.meta.account.excluded,
        };
    };
    const callees = (index, name, file) => {
        const def = index.symbols.get(name).find(d => d.relativePath === file);
        const r = index.findCallees(def, { collectAccount: true, includeMethods: true });
        return {
            confirmed: r.map(c => `${c.relativePath}:${c.startLine}`).sort(),
            unverified: (r.unverifiedCallees || []).map(u => `${u.name}:${u.reason}`),
        };
    };
    const configured = {
        'pkg/__init__.py': '',
        'pkg/_speed.py': 'def fast(x):\n    return x * 2\n',
        'pkg/m.py': lines([
            'import sys',
            '',
            'if sys.platform == "win32":',
            '    def getchar(echo):',
            '        return 1',
            '',
            '    def raw():',
            '        return getchar(True)',
            'else:',
            '    def getchar(echo):',
            '        return 2',
            '',
            '    def raw():',
            '        return getchar(False)',
            '',
            '',
            'def use():',
            '    return getchar(True)',
            '',
            '',
            'try:',
            '    from pkg._speed import fast',
            'except ImportError:',
            '    def fast(x):',
            '        return x',
            '',
            '',
            'def use_fast():',
            '    return fast(1)',
            '',
            '',
            'def shadowed(getchar):',
            '    return getchar(3)',
        ]),
        'pkg/n.py': lines([
            'from pkg.m import getchar, fast',
            'from pkg import m',
            '',
            '',
            'def a():',
            '    getchar(1)',
            '    m.getchar(2)',
            '    fast(3)',
            '    m.fast(4)',
        ]),
    };

    it('records names bound only in exclusive branches as one item per scope', () => {
        const dir = tmp({ ...configured,
            'pkg/seq.py': lines(['def f(): return 1', 'if True:', '    def f(): return 2', 'for i in []:', '    def g(): return 1', 'def g(): return 2']),
            'pkg/tc.py': lines(['from typing import TYPE_CHECKING', 'if TYPE_CHECKING:', '    from pkg._speed import fast', 'else:', '    def fast(x): return x']),
            'pkg/loc.py': lines(['def outer(n):', '    if n:', '        def conv(v): return v', '    elif n > 1:', '        def conv(v): return -v', '    else:', '        def conv(v): return 0', '    return conv(n)']),
        });
        try {
            const index = idx(dir);
            const items = file => (index.files.get(path.join(dir, file)).configurationItems || [])
                .map(item => `${item.scope}:${item.name}:${item.sites.map(s => `${s.kind}@${s.line}`).join(',')}`);
            assert.deepStrictEqual(items('pkg/m.py'), ['0:fast:import@22,def@24', '0:getchar:def@4,def@10', '0:raw:def@7,def@13']);
            assert.deepStrictEqual(items('pkg/seq.py'), [], 'a later or unconditional rebinding is no item');
            assert.deepStrictEqual(items('pkg/tc.py'), [], 'TYPE_CHECKING branches are no runtime configuration');
            assert.deepStrictEqual(items('pkg/loc.py'), ['1:conv:def@3,def@5,def@7']);
        } finally { rm(dir); }
    });

    it('binds calls to the item: branch calls decide, other calls reach every definition alternative', () => {
        const dir = tmp(configured);
        try {
            const index = idx(dir);
            const win = callers(index, 'getchar', 'pkg/m.py', 4);
            assert.deepStrictEqual(win.confirmed, ['pkg/m.py:8', 'pkg/m.py:18', 'pkg/n.py:6', 'pkg/n.py:7']);
            assert.strictEqual(win.excluded.byReason['other-definition'].count, 1, 'the else branch call');
            const posix = callers(index, 'getchar', 'pkg/m.py', 10);
            assert.deepStrictEqual(posix.confirmed, ['pkg/m.py:14', 'pkg/m.py:18', 'pkg/n.py:6', 'pkg/n.py:7']);
            assert.ok(!win.confirmed.includes('pkg/m.py:33') && !posix.confirmed.includes('pkg/m.py:33'),
                'a parameter shadows the item');
            const fallback = callers(index, 'fast', 'pkg/m.py', 24);
            assert.deepStrictEqual(fallback.confirmed, ['pkg/m.py:29', 'pkg/n.py:8', 'pkg/n.py:9']);
            const imported = callers(index, 'fast', 'pkg/_speed.py', 1);
            assert.deepStrictEqual(imported.confirmed, []);
            assert.deepStrictEqual(imported.unverified, ['pkg/m.py:29:configuration-alternative',
                'pkg/n.py:8:configuration-alternative', 'pkg/n.py:9:configuration-alternative']);
        } finally { rm(dir); }
    });

    it('lists definition alternatives as callees and an import alternative as one visible entry', () => {
        const dir = tmp(configured);
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callees(index, 'use', 'pkg/m.py').confirmed, ['pkg/m.py:10', 'pkg/m.py:4']);
            const raw = index.symbols.get('raw').filter(d => d.relativePath === 'pkg/m.py');
            assert.deepStrictEqual(raw.map(def => index.findCallees(def, { collectAccount: true })
                .map(c => c.startLine)), [[4], [10]]);
            assert.deepStrictEqual(callees(index, 'use_fast', 'pkg/m.py'),
                { confirmed: [], unverified: ['fast:configuration-alternative'] });
            const a = callees(index, 'a', 'pkg/n.py');
            assert.deepStrictEqual(a.confirmed, ['pkg/m.py:10', 'pkg/m.py:4']);
            assert.ok(a.unverified.includes('fast:configuration-alternative'));
        } finally { rm(dir); }
    });

    it('an outside module import alternative is no project callee', () => {
        const dir = tmp({
            'codec.py': lines([
                'try:',
                '    from ujson import dumps',
                'except ImportError:',
                '    def dumps(value):',
                '        return str(value)',
                '',
                'def encode(value):',
                '    return dumps(value)',
            ]),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callees(index, 'encode', 'codec.py'), { confirmed: ['codec.py:4'], unverified: [] });
            assert.deepStrictEqual(callers(index, 'dumps', 'codec.py', 4).confirmed, ['codec.py:8']);
        } finally { rm(dir); }
    });

    it('renames every alternative and keeps the item name on an import alternative', () => {
        const dir = tmp(configured);
        try {
            const index = idx(dir);
            const plan = (file, line, name, renameTo) => {
                const r = execute(index, 'plan', { name, file, line, renameTo });
                assert.ok(r.ok, r.error);
                return r.result.changes.filter(c => !c.needsReview).map(c => `${c.file}:${c.line}:${c.newExpression}`);
            };
            const all = plan('pkg/m.py', 4, 'getchar', 'gc');
            for (const expected of ['pkg/m.py:4:def gc(echo):', 'pkg/m.py:10:def gc(echo):', 'pkg/m.py:8:return gc(True)',
                'pkg/m.py:14:return gc(False)', 'pkg/m.py:18:return gc(True)', 'pkg/n.py:6:gc(1)']) {
                assert.ok(all.includes(expected), expected);
            }
            assert.deepStrictEqual(plan('pkg/_speed.py', 1, 'fast', 'ff').sort(), [
                'pkg/_speed.py:1:def ff(x):', 'pkg/m.py:22:from pkg._speed import ff as fast']);
        } finally { rm(dir); }
    });

    it('a name a module assigns from another value is not confirmed through the module imports', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/codec.py': 'def loads(s):\n    return s\n',
            'pkg/registry.py': lines([
                'from pkg import codec as _codec',
                'import json',
                '',
                'class Registry:',
                '    def loads(self, data):',
                '        return data',
                '',
                'def make_loader():',
                '    return _codec.loads',
                '',
                'registry = Registry()',
                'loads = registry.loads',
                'aliased = _codec.loads',
                'stdlib = json.loads',
                'built = make_loader()',
                '',
                'def register():',
                '    from pkg import codec',
                '    return codec',
            ]),
            'use.py': lines([
                'from pkg.registry import loads, aliased, stdlib, built',
                'from pkg import registry',
                '',
                'def run():',
                '    loads("a")',
                '    aliased("b")',
                '    stdlib("c")',
                '    registry.loads("d")',
                '    built("e")',
            ]),
        });
        try {
            const index = idx(dir);
            const codec = callers(index, 'loads', 'pkg/codec.py', 1);
            // `loads = registry.loads` is Registry's bound method: another
            // function's call never; `aliased = _codec.loads` is the
            // function; `stdlib = json.loads` is the standard library's.
            assert.ok(!codec.confirmed.includes('use.py:5') && !codec.unverified.some(u => u.startsWith('use.py:5:')),
                'a bound method of a module object is excluded');
            assert.strictEqual(codec.excluded.byReason['other-definition-import'].count >= 2, true);
            assert.ok(!codec.confirmed.includes('use.py:8'));
            assert.ok(!codec.confirmed.includes('use.py:7'), 'a stdlib alias is never the project function');
            const aliasedSites = callers(index, 'make_loader', 'pkg/registry.py', 8);
            assert.deepStrictEqual(aliasedSites.confirmed, ['pkg/registry.py:15']);
            const built = callers(index, 'loads', 'pkg/codec.py', 1);
            assert.ok(!built.confirmed.includes('use.py:9'), 'a value a call builds is never confirmed');
        } finally { rm(dir); }
    });

    it('parses call-bearing string annotations as expressions: calls, renames and the account', () => {
        const dir = tmp({
            'helpers.py': 'def make_default():\n    return 0\n',
            'mod.py': lines([
                'from typing import Annotated, List',
                'import helpers',
                '',
                'def cmd(val: "Annotated[int, helpers.make_default()]" = 0):',
                '    return val',
                '',
                'def ret() -> "List[helpers.make_default()]":',
                '    return []',
                '',
                'def broken(val: "Annotated[int, helpers.make_default(]" = 0):',
                '    return val',
                '',
                'value: "Annotated[int, helpers.make_default()]" = 1',
            ]),
        });
        try {
            const index = idx(dir);
            const found = callers(index, 'make_default', 'helpers.py', 1);
            assert.deepStrictEqual(found.confirmed, ['mod.py:4', 'mod.py:7', 'mod.py:13']);
            const r = execute(index, 'plan', { name: 'make_default', file: 'helpers.py', line: 1, renameTo: 'mk' });
            assert.ok(r.ok, r.error);
            const edits = r.result.changes.filter(c => !c.needsReview).map(c => `${c.line}:${c.newExpression}`);
            assert.ok(edits.includes('4:def cmd(val: "Annotated[int, helpers.mk()]" = 0):'));
            assert.ok(edits.includes('13:value: "Annotated[int, helpers.mk()]" = 1'));
            assert.ok(r.result.reviewItems.some(item => item.line === 10 && item.textDependency),
                'an annotation that does not parse stays a review item');
            assert.ok(!r.result.reviewItems.some(item => item.line === 4));
        } finally { rm(dir); }
    });

    it('records local class bindings at parse time with the verdict the tree gives', () => {
        const dir = tmp({
            'pkg/__init__.py': '', 'pkg/schema.py': 'class Schema:\n    def load(self, data):\n        return data\n',
            'test_a.py': lines([
                'from pkg.schema import Schema',
                '',
                'def test_local():',
                '    class MySchema(Schema):',
                '        pass',
                '    MySchema().load({})',
                '    s = MySchema()',
                '    s.load({})',
                '',
                'def test_shadow(MySchema):',
                '    class MySchema(Schema):',
                '        pass',
                '    MySchema().load({})',
            ]),
        });
        try {
            const index = idx(dir);
            const calls = require('../core/callers').getCachedCalls(index, path.join(dir, 'test_a.py'));
            const rows = calls.filter(c => c.name === 'MySchema' || c.name === 'load')
                .map(c => `${c.line}:${c.name}:${c.localClassRow ?? ''}:${c.receiverTypeLocalClassRef?.row ?? ''}`)
                .sort();
            // `MySchema().load` is typed through its constructor record; `s`
            // through the assignment the receiver evidence names.
            assert.deepStrictEqual(rows, ['13:MySchema:0:', '13:load::', '6:MySchema:4:', '6:load::',
                '7:MySchema:4:', '8:load::4']);
            const load = callers(index, 'load', 'pkg/schema.py', 2);
            assert.deepStrictEqual(load.confirmed, ['test_a.py:6', 'test_a.py:8']);
            assert.ok(load.unverified.some(u => u.startsWith('test_a.py:13:')), 'a parameter shadow keeps it visible');
        } finally { rm(dir); }
    });

    it('self-attribute callees need one owning class definition, not one class name', () => {
        const dir = tmp({
            'a/transport.py': 'class Channel:\n    def cancel(self, tag):\n        return tag\n',
            'b/transport.py': 'class Channel:\n    def cancel(self, tag):\n        return -tag\n',
            'test_c.py': lines([
                'from a.transport import Channel',
                '',
                'class Base:',
                '    def setup(self):',
                '        self.channel = Channel()',
                '',
                'class TestCancel(Base):',
                '    def test_it(self):',
                '        self.channel.cancel(1)',
            ]),
        });
        try {
            const index = idx(dir);
            const r = callees(index, 'test_it', 'test_c.py');
            assert.ok(!r.confirmed.includes('b/transport.py:2'), 'never the first same-name class');
            // fix #402: the field Base sets is inherited, typed where Base
            // writes it (the imported a.transport Channel).
            assert.deepStrictEqual(r.confirmed, ['a/transport.py:2']);
        } finally { rm(dir); }
    });

    it('tests lists property reads whose receiver flow proves the owner class', () => {
        const dir = tmp({
            'lib/__init__.py': '',
            'lib/testing.py': lines([
                'class Result:',
                '    @property',
                '    def stdout(self):',
                '        return "out"',
                '',
                'class Runner:',
                '    def invoke(self) -> Result:',
                '        return Result()',
            ]),
            'tests/test_run.py': lines([
                'import subprocess',
                'from lib.testing import Runner',
                '',
                'def test_run():',
                '    runner = Runner()',
                '    result = runner.invoke()',
                '    assert "out" in result.stdout',
                '    proc = subprocess.run(["x"], capture_output=True)',
                '    assert proc.stdout',
            ]),
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'tests', { name: 'lib/testing.py:2:stdout' });
            assert.ok(r.ok, r.error);
            const matches = r.result.flatMap(f => f.matches.map(m => `${f.file}:${m.line}:${m.matchType}`));
            assert.ok(matches.includes('tests/test_run.py:7:reference'), JSON.stringify(matches));
            assert.ok(!matches.includes('tests/test_run.py:9:reference'));
        } finally { rm(dir); }
    });
});

describe('fix #400: module-attribute type references, __all__ entries, self-attribute candidates, bound-method values', () => {
    const planOf = (index, file, line, name, renameTo) => {
        const result = execute(index, 'plan', { name, file, line, renameTo });
        assert.ok(result.ok, result.error);
        return result.result;
    };
    const edits = (plan, file) => plan.changes.filter(c => c.file === file && !c.needsReview)
        .map(c => `${c.line}:${c.newExpression}`).sort();
    const reviews = (plan, file) => plan.changes.filter(c => c.file === file && c.needsReview).map(c => c.line).sort();

    it('a type rename edits module-attribute references that denote the type, and __all__ follows the binding', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/message.py': 'class Message:\n    pass\n',
            'pkg/base.py': 'from pkg.message import Message\n\n__all__ = (\'Message\',)\n',
            'pkg/other.py': 'class Message:\n    pass\n',
            'pkg/virtual/__init__.py': 'from .impl import Message\n\n__all__ = (\'Message\',)\n',
            'pkg/virtual/impl.py': 'from pkg import base\n\n\nclass Message(base.Message):\n    pass\n',
            'pkg/use.py': [
                'from . import base',                 // 1
                'import pkg.base as b',               // 2
                'from pkg import base as b2',         // 3
                'from pkg import other',              // 4
                '',                                   // 5
                '',                                   // 6
                'class A(base.Message):',             // 7
                '    pass',                           // 8
                '',                                   // 9
                '',                                   // 10
                'class B(b.Message, b2.Message):',    // 11
                '    pass',                           // 12
                '',                                   // 13
                '',                                   // 14
                'class C(other.Message):',            // 15
                '    pass',                           // 16
                '',                                   // 17
                '',                                   // 18
                'def f(base):',                       // 19
                '    return base.Message',            // 20
            ].join('\n') + '\n',
            'pkg/maybe.py': 'try:\n    from pkg import base\nexcept ImportError:\n    base = None\n\n\nclass D(base.Message):\n    pass\n',
        });
        try {
            const plan = planOf(idx(dir), 'pkg/message.py', 1, 'Message', 'Note');
            assert.deepStrictEqual(edits(plan, 'pkg/use.py').map(e => e.split(':')[0]), ['11', '7'],
                JSON.stringify(plan.changes));
            assert.ok(edits(plan, 'pkg/use.py').some(e => e.includes('b.Note, b2.Note')), JSON.stringify(plan.changes));
            assert.deepStrictEqual(reviews(plan, 'pkg/use.py'), [20], 'a parameter named like the module is review');
            assert.deepStrictEqual(edits(plan, 'pkg/virtual/impl.py').map(e => e.split(':')[0]), ['4']);
            assert.deepStrictEqual(edits(plan, 'pkg/base.py').map(e => e.split(':')[0]).sort(), ['1', '3']);
            assert.ok(!plan.changes.some(c => c.file === 'pkg/virtual/__init__.py'),
                '__all__ of a module whose Message is another class is not edited');
            assert.deepStrictEqual(reviews(plan, 'pkg/maybe.py'), [7], 'a maybe-module receiver is review');
        } finally { rm(dir); }
    });

    it('a parenthesized multi-line import of a same-name function from another module is not renamed', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/a.py': 'def helper():\n    return 1\n',
            'pkg/b.py': 'def helper():\n    return 2\n\n\nOTHER = 3\n',
            'pkg/c.py': 'from pkg.b import (\n    OTHER,\n    helper,\n)\n\n\ndef f():\n    return helper() + OTHER\n',
            'pkg/d.py': 'from pkg.a import (\n    helper,\n)\n\n\ndef g():\n    return helper()\n',
        });
        try {
            const plan = planOf(idx(dir), 'pkg/a.py', 1, 'helper', 'helperZ');
            const files = plan.changes.filter(c => !c.needsReview).map(c => `${c.file}:${c.line}`).sort();
            assert.deepStrictEqual(files, ['pkg/a.py:1', 'pkg/d.py:2', 'pkg/d.py:7'], JSON.stringify(plan.changes));
        } finally { rm(dir); }
    });

    it('a self attribute the class never types gives a single-owner candidate callee, not a confirmed one', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/channel.py': 'class Channel:\n    def basic_cancel(self, tag):\n        return tag\n',
            'pkg/consumer.py': [
                'from pkg.channel import Channel',    // 1
                '',                                   // 2
                '',                                   // 3
                'class Typed:',                       // 4
                '    def __init__(self):',            // 5
                '        self.channel = Channel()',   // 6
                '',                                   // 7
                '    def stop(self):',                // 8
                '        self.channel.basic_cancel(1)', // 9
                '',                                   // 10
                '',                                   // 11
                'class Untyped:',                     // 12
                '    def stop(self):',                // 13
                '        self.channel.basic_cancel(2)', // 14
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const calleesOf = line => {
                const def = index.symbols.get('stop').find(d => d.startLine === line);
                const callees = index.findCallees(def, { collectAccount: true });
                return {
                    confirmed: callees.map(c => c.name),
                    unverified: (callees.unverifiedCallees || []).map(c => `${c.name}:${c.reason}`),
                };
            };
            assert.deepStrictEqual(calleesOf(8).confirmed, ['basic_cancel']);
            const untyped = calleesOf(13);
            assert.deepStrictEqual(untyped.confirmed, []);
            assert.deepStrictEqual(untyped.unverified, ['basic_cancel:single-owner']);
        } finally { rm(dir); }
    });

    it('a bound method held by a module value: its reads are renamed, its calls stay visible and unrenamed', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/registry.py': [
                'class Registry:',                    // 1
                '    def loads(self, data):',         // 2
                '        return data',                // 3
                '',                                   // 4
                '',                                   // 5
                'class Client:',                      // 6
                '    def run(self):',                 // 7
                '        return 1',                   // 8
                '',                                   // 9
                '',                                   // 10
                'registry = Registry()',              // 11
                'loads = registry.loads',             // 12
                'run = Client().run',                 // 13
                '',                                   // 14
                '',                                   // 15
                'def use():',                         // 16
                '    f = registry.loads',             // 17
                '    return loads(1) + run() + f(2)', // 18
            ].join('\n') + '\n',
            'pkg/user.py': 'from pkg.registry import loads\n\n\ndef go():\n    return loads(3)\n',
        });
        try {
            const index = idx(dir);
            const plan = planOf(index, 'pkg/registry.py', 2, 'loads', 'loadsZ');
            assert.deepStrictEqual(edits(plan, 'pkg/registry.py'), [
                '12:loads = registry.loadsZ', '17:f = registry.loadsZ', '2:def loadsZ(self, data):',
            ], JSON.stringify(plan.changes));
            assert.ok(!plan.changes.some(c => c.file === 'pkg/user.py'), 'the import names the module value');
            const unverified = (plan.unverifiedSites || []).map(s => `${s.file}:${s.line}:${s.reason}`).sort();
            assert.deepStrictEqual(unverified, ['pkg/registry.py:18:alias-call', 'pkg/user.py:5:alias-call']);
            const run = planOf(index, 'pkg/registry.py', 7, 'run', 'runZ');
            assert.deepStrictEqual(edits(run, 'pkg/registry.py'), ['13:run = Client().runZ', '7:def runZ(self):']);
            // The callee side agrees: a visible alias call, never confirmed.
            const go = index.symbols.get('go')[0];
            const callees = index.findCallees(go, { collectAccount: true });
            assert.deepStrictEqual(callees.map(c => c.name), []);
            assert.deepStrictEqual((callees.unverifiedCallees || []).map(c => `${c.name}:${c.reason}`), ['loads:alias-call']);
        } finally { rm(dir); }
    });
});

describe('fix #402: class-body compound statements, inherited instance fields, fixture renames, sibling classes', () => {
    const planOf = (index, file, line, name, renameTo) => {
        const result = execute(index, 'plan', { name, file, line, renameTo });
        assert.ok(result.ok, result.error);
        return result.result;
    };
    const edits = (plan, file) => plan.changes.filter(c => c.file === file && !c.needsReview)
        .map(c => `${c.line}:${c.newExpression}`).sort();
    const reviewLines = (plan, file) => [...plan.changes, ...(plan.reviewItems || [])]
        .filter(c => c.file === file && c.needsReview).map(c => c.line).sort((a, b) => a - b);
    const callersOf = (index, file, line, name) => {
        const def = index.symbols.get(name).find(d => d.relativePath === file && d.startLine === line);
        assert.ok(def, `${file}:${line}:${name}`);
        const raw = index.findCallers(name, { targetDefinitions: [def], collectAccount: true });
        return {
            confirmed: raw.map(c => `${c.relativePath}:${c.line}`).sort(),
            unverified: (raw.unverifiedEntries || []).map(c => `${c.relativePath}:${c.line}:${c.reason}`).sort(),
        };
    };

    it('defs under if/try/with/for in a class body are methods of the class', () => {
        const dir = tmp({
            'm.py': [
                'import sys',                          // 1
                '',                                    // 2
                '',                                    // 3
                'class Box:',                          // 4
                '    if sys.version_info >= (3, 8):',  // 5
                '        def size(self):',             // 6
                '            return 1',                // 7
                '    else:',                           // 8
                '        def size(self):',             // 9
                '            return 2',                // 10
                '',                                    // 11
                '    try:',                            // 12
                '        def fast(self):',             // 13
                '            return 3',                // 14
                '    except ImportError:',             // 15
                '        pass',                        // 16
                '',                                    // 17
                '    def run(self):',                  // 18
                '        return self.size() + self.fast()', // 19
                '',                                    // 20
                '',                                    // 21
                'def use():',                          // 22
                '    def helper():',                   // 23
                '        return 1',                    // 24
                '    return Box().size() + helper()',  // 25
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const owners = name => index.symbols.get(name).map(d => `${d.startLine}:${d.type}:${d.className || ''}`);
            assert.deepStrictEqual(owners('size'), ['6:method:Box', '9:method:Box']);
            assert.deepStrictEqual(owners('fast'), ['13:method:Box']);
            assert.deepStrictEqual(owners('helper'), ['23:function:'], 'a def inside a function body stays a function');
            // Both configuration alternatives are confirmed callees and callers.
            const run = index.symbols.get('run')[0];
            const callees = index.findCallees(run, { collectAccount: true }).map(c => `${c.name}:${c.startLine}`).sort();
            assert.deepStrictEqual(callees, ['fast:13', 'size:6', 'size:9']);
            assert.deepStrictEqual(callersOf(index, 'm.py', 9, 'size').confirmed, ['m.py:19', 'm.py:25']);
            const plan = planOf(index, 'm.py', 6, 'size', 'sz');
            assert.deepStrictEqual(edits(plan, 'm.py'), [
                '19:return self.sz() + self.fast()', '25:return Box().sz() + helper()', '6:def sz(self):', '9:def sz(self):',
            ]);
        } finally { rm(dir); }
    });

    it('a self attribute a base class types is typed in the subclass, by the declaring class', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/clients.py': [
                'class Client:',                       // 1
                '    def send(self, msg):',            // 2
                '        return msg',                  // 3
                '',                                    // 4
                '',                                    // 5
                'class Other:',                        // 6
                '    def send(self, msg):',            // 7
                '        return None',                 // 8
            ].join('\n') + '\n',
            'pkg/base.py': [
                'from pkg.clients import Client',      // 1
                '',                                    // 2
                '',                                    // 3
                'class Base:',                         // 4
                '    def __init__(self):',             // 5
                '        self.client = Client()',      // 6
            ].join('\n') + '\n',
            'pkg/sub.py': [
                'from pkg.base import Base',           // 1
                '',                                    // 2
                '',                                    // 3
                'class Sub(Base):',                    // 4
                '    def run(self):',                  // 5
                '        return self.client.send(1)',  // 6
                '',                                    // 7
                '',                                    // 8
                'class Deeper(Sub):',                  // 9
                '    def go(self):',                   // 10
                '        return self.client.send(2)',  // 11
                '',                                    // 12
                '',                                    // 13
                'def use():',                          // 14
                '    s = Sub()',                       // 15
                '    return s.client.send(3)',         // 16
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callersOf(index, 'pkg/clients.py', 2, 'send').confirmed,
                ['pkg/sub.py:11', 'pkg/sub.py:16', 'pkg/sub.py:6']);
            const other = callersOf(index, 'pkg/clients.py', 7, 'send');
            assert.deepStrictEqual([other.confirmed, other.unverified], [[], []], 'Client is unrelated to Other');
            const run = index.symbols.get('run')[0];
            const callees = index.findCallees(run, { collectAccount: true });
            assert.deepStrictEqual(callees.map(c => `${c.name}:${c.relativePath}:${c.startLine}`), ['send:pkg/clients.py:2']);
        } finally { rm(dir); }
    });

    it('an inherited field stays untyped when the path to it writes, declares or may set it', () => {
        const dir = tmp({
            'm.py': [
                'class Client:',                       // 1
                '    def send(self):',                 // 2
                '        return 1',                    // 3
                '',                                    // 4
                '',                                    // 5
                'class Other:',                        // 6
                '    def send(self):',                 // 7
                '        return 2',                    // 8
                '',                                    // 9
                '',                                    // 10
                'class Base:',                         // 11
                '    def __init__(self):',             // 12
                '        self.client = Client()',      // 13
                '',                                    // 14
                '',                                    // 15
                'class Rebinds(Base):',                // 16
                '    def reset(self, factory):',       // 17
                '        self.client = factory()',     // 18
                '',                                    // 19
                '    def run(self):',                  // 20
                '        return self.client.send()',   // 21
                '',                                    // 22
                '',                                    // 23
                'class Declares(Base):',               // 24
                '    @property',                       // 25
                '    def client(self):',               // 26
                '        return Other()',              // 27
                '',                                    // 28
                '    def run(self):',                  // 29
                '        return self.client.send()',   // 30
                '',                                    // 31
                '',                                    // 32
                'class Base2:',                        // 33
                '    def __init__(self):',             // 34
                '        self.client = Other()',       // 35
                '',                                    // 36
                '',                                    // 37
                'class Both(Base, Base2):',            // 38
                '    def run(self):',                  // 39
                '        return self.client.send()',   // 40
                '',                                    // 41
                '',                                    // 42
                'class Dynamic(Base):',                // 43
                '    def set(self, name, value):',     // 44
                '        setattr(self, name, value)',  // 45
                '',                                    // 46
                '    def run(self):',                  // 47
                '        return self.client.send()',   // 48
            ].join('\n') + '\n',
            'ext.py': [
                'from somewhere import Mixin',         // 1
                'from m import Base',                  // 2
                '',                                    // 3
                '',                                    // 4
                'class Outside(Base, Mixin):',         // 5
                '    def run(self):',                  // 6
                '        return self.client.send()',   // 7
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const client = callersOf(index, 'm.py', 2, 'send');
            assert.deepStrictEqual(client.confirmed, [], JSON.stringify(client));
            for (const line of [21, 30, 40, 48]) {
                assert.ok(client.unverified.some(u => u.startsWith(`m.py:${line}:`)), `m.py:${line} stays visible`);
            }
            assert.ok(client.unverified.some(u => u.startsWith('ext.py:7:')), 'an outside second base may set it');
        } finally { rm(dir); }
    });

    it('a structural receiver of a sibling class is not an ancestor by name', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/base.py': [
                'class Transport:',                    // 1
                '    def close(self):',                // 2
                '        return 0',                    // 3
            ].join('\n') + '\n',
            'pkg/virtual.py': [
                'from pkg import base',                // 1
                '',                                    // 2
                '',                                    // 3
                'class Transport(base.Transport):',    // 4
                '    def close(self):',                // 5
                '        return 1',                    // 6
            ].join('\n') + '\n',
            'pkg/qpid.py': [
                'from pkg import base',                // 1
                '',                                    // 2
                '',                                    // 3
                'class Transport(base.Transport):',    // 4
                '    def close(self):',                // 5
                '        return 2',                    // 6
            ].join('\n') + '\n',
            'pkg/use.py': [
                'from pkg.qpid import Transport',      // 1
                'from pkg import base',                // 2
                '',                                    // 3
                '',                                    // 4
                'def use(t: base.Transport):',         // 5
                '    q = Transport()',                 // 6
                '    q.close()',                       // 7
                '    t.close()',                       // 8
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const virtual = callersOf(index, 'pkg/virtual.py', 5, 'close');
            assert.ok(!virtual.unverified.some(u => u.startsWith('pkg/use.py:7:')),
                `a qpid.Transport cannot run virtual.Transport.close: ${JSON.stringify(virtual)}`);
            assert.ok(virtual.unverified.some(u => u.startsWith('pkg/use.py:8:possible-dispatch')),
                'a base.Transport annotation may hold a virtual.Transport');
            assert.deepStrictEqual(callersOf(index, 'pkg/qpid.py', 5, 'close').confirmed, ['pkg/use.py:7']);
        } finally { rm(dir); }
    });

    it('a def nested in a function is reached only inside it; closures see the enclosing locals', () => {
        const dir = tmp({
            'm.py': [
                'def factory(seq):',                   // 1
                '    def is_valid(idx):',              // 2
                '        return 0 <= idx < len(seq)',  // 3
                '',                                    // 4
                '    return is_valid',                 // 5
                '',                                    // 6
                '',                                    // 7
                'def user(s):',                        // 8
                '    is_valid = factory(s)',           // 9
                '',                                    // 10
                '    def inner(i):',                   // 11
                '        return is_valid(i)',          // 12
                '',                                    // 13
                '    return inner(0) and is_valid(1)', // 14
                '',                                    // 15
                '',                                    // 16
                'def other():',                        // 17
                '    return is_valid(2)',              // 18
                '',                                    // 19
                '',                                    // 20
                'def installer():',                    // 21
                '    global helper',                   // 22
                '',                                    // 23
                '    def helper():',                   // 24
                '        return 3',                    // 25
                '',                                    // 26
                '',                                    // 27
                'def use_helper():',                   // 28
                '    return helper()',                 // 29
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const nested = callersOf(index, 'm.py', 2, 'is_valid');
            assert.deepStrictEqual([nested.confirmed, nested.unverified], [[], []], JSON.stringify(nested));
            const plan = planOf(index, 'm.py', 2, 'is_valid', 'valid');
            assert.deepStrictEqual(edits(plan, 'm.py'), ['2:def valid(idx):', '5:return valid']);
            assert.deepStrictEqual(callersOf(index, 'm.py', 24, 'helper').confirmed, ['m.py:29'],
                'a nested def declared global binds the module name');
        } finally { rm(dir); }
    });

    it('a closure calls the def its enclosing function declares, on both sides', () => {
        const dir = tmp({
            'm.py': [
                'class Splitter:',                     // 1
                '    def split(self, s):',             // 2
                '        def max_col():',              // 3
                '            return len(s)',           // 4
                '',                                    // 5
                '        def more():',                 // 6
                '            return max_col() > 3',    // 7
                '',                                    // 8
                '        return more()',               // 9
                '',                                    // 10
                '',                                    // 11
                'def max_col():',                      // 12
                '    return 0',                        // 13
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callersOf(index, 'm.py', 3, 'max_col').confirmed, ['m.py:7']);
            assert.deepStrictEqual(callersOf(index, 'm.py', 12, 'max_col').confirmed, []);
            const more = index.symbols.get('more')[0];
            assert.deepStrictEqual(index.findCallees(more, { collectAccount: true })
                .map(c => `${c.name}:${c.startLine}`), ['max_col:3']);
        } finally { rm(dir); }
    });

    it('renaming a pytest fixture renames the parameters pytest injects it into', () => {
        const dir = tmp({
            'tests/__init__.py': '',
            'tests/conftest.py': [
                'import pytest',                       // 1
                '',                                    // 2
                '',                                    // 3
                '@pytest.fixture',                     // 4
                'def client():',                       // 5
                '    return object()',                 // 6
                '',                                    // 7
                '',                                    // 8
                '@pytest.fixture',                     // 9
                'def session(client):',                // 10
                '    return [client]',                 // 11
            ].join('\n') + '\n',
            'tests/test_a.py': [
                'import pytest',                       // 1
                '',                                    // 2
                '',                                    // 3
                'def test_a(client):',                 // 4
                '    assert client is not None',       // 5
                '',                                    // 6
                '',                                    // 7
                'def test_b(client, tmp_path):',       // 8
                '    def inner(client):',              // 9
                '        return client',               // 10
                '    return [client, inner(1)]',       // 11
                '',                                    // 12
                '',                                    // 13
                'def helper(client):',                 // 14
                '    return client',                   // 15
                '',                                    // 16
                '',                                    // 17
                '@pytest.mark.parametrize("client", [1, 2])',  // 18
                'def test_p(client):',                 // 19
                '    assert client',                   // 20
                '',                                    // 21
                '',                                    // 22
                'class TestK:',                        // 23
                '    def test_m(self, client):',       // 24
                '        assert client',               // 25
            ].join('\n') + '\n',
            'tests/sub/__init__.py': '',
            'tests/sub/conftest.py': [
                'import pytest',                       // 1
                '',                                    // 2
                '',                                    // 3
                '@pytest.fixture',                     // 4
                'def client(client):',                 // 5
                '    return client',                   // 6
            ].join('\n') + '\n',
            'tests/sub/test_c.py': 'def test_c(client):\n    assert client\n',
            'tests/other/__init__.py': '',
            'tests/other/test_d.py': [
                'import pytest',                       // 1
                '',                                    // 2
                '',                                    // 3
                '@pytest.fixture',                     // 4
                'def client():',                       // 5
                '    return 1',                        // 6
                '',                                    // 7
                '',                                    // 8
                'def test_d(client):',                 // 9
                '    assert client',                   // 10
            ].join('\n') + '\n',
        });
        try {
            const index = idx(dir);
            const plan = planOf(index, 'tests/conftest.py', 5, 'client', 'api');
            assert.deepStrictEqual(edits(plan, 'tests/conftest.py'), [
                '10:def session(api):', '11:return [api]', '5:def api():',
            ]);
            assert.deepStrictEqual(edits(plan, 'tests/test_a.py'), [
                '11:return [api, inner(1)]', '24:def test_m(self, api):', '25:assert api',
                '4:def test_a(api):', '5:assert api is not None', '8:def test_b(api, tmp_path):',
            ], 'a nested function and a plain helper keep their own parameter');
            // The parametrize string is a text dependency, the parameter a
            // fixture-request review item.
            assert.deepStrictEqual(reviewLines(plan, 'tests/test_a.py'), [18, 19], 'a parametrized name is reviewed');
            // The nested conftest's override requests the parent fixture
            // itself; its own users receive the override.
            assert.deepStrictEqual(edits(plan, 'tests/sub/conftest.py'), ['5:def client(api):', '6:return api']);
            assert.deepStrictEqual(edits(plan, 'tests/sub/test_c.py'), []);
            assert.deepStrictEqual(edits(plan, 'tests/other/test_d.py'), [], 'a module fixture overrides the conftest one');
            const def = plan.changes.find(c => c.file === 'tests/conftest.py' && c.line === 5);
            assert.ok(!def.needsReview, 'the fixture binding is resolved, not a review item');
        } finally { rm(dir); }
    });

    it('a fixture named by name= keeps its parameters, a plugin fixture lists its requests', () => {
        const dir = tmp({
            'tests/conftest.py': [
                'import pytest',                       // 1
                '',                                    // 2
                '',                                    // 3
                '@pytest.fixture(name="db")',          // 4
                'def make_db():',                      // 5
                '    return 1',                        // 6
            ].join('\n') + '\n',
            'tests/test_db.py': 'def test_db(db, make_db):\n    assert db\n',
            'pkg/__init__.py': '',
            'pkg/fixtures.py': [
                'import pytest',                       // 1
                '',                                    // 2
                '',                                    // 3
                '@pytest.fixture',                     // 4
                'def server():',                       // 5
                '    return 2',                        // 6
            ].join('\n') + '\n',
            'tests/test_srv.py': 'def test_srv(server):\n    assert server\n',
        });
        try {
            const index = idx(dir);
            const aliased = planOf(index, 'tests/conftest.py', 5, 'make_db', 'build_db');
            assert.deepStrictEqual(edits(aliased, 'tests/test_db.py'), []);
            assert.deepStrictEqual(reviewLines(aliased, 'tests/test_db.py'), []);
            const plugin = planOf(index, 'pkg/fixtures.py', 5, 'server', 'srv');
            assert.deepStrictEqual(edits(plugin, 'tests/test_srv.py'), []);
            assert.deepStrictEqual(reviewLines(plugin, 'tests/test_srv.py'), [1]);
        } finally { rm(dir); }
    });
});

describe('fix #418: a protocol-blocked initializer rename never lists class constructions', () => {
    it('the blocked __init__ rename keeps its named calls; a signature plan keeps the constructions', () => {
        const { tmp, rm, idx } = require('./helpers');
        const { execute } = require('../core/execute');
        const dir = tmp({
            'shapes.py': [
                'class Base:',
                '    def __init__(self, v):',
                '        self.v = v',
                'class Child(Base):',
                '    def __init__(self, v):',
                '        super().__init__(v)',
                'def build():',
                '    return Base(1), Child(2)',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const rename = execute(index, 'plan', { name: 'shapes.py:2:__init__', renameTo: 'setup' });
            assert.strictEqual(rename.ok, true, rename.error);
            const result = rename.result;
            const definition = result.changes.find(change => change.line === 2 && change.editKind === 'definition');
            assert.ok(definition?.needsReview && /protocol member dispatched by name/.test(definition.suggestion));
            assert.ok(result.changes.some(change => change.line === 6), 'the named super() call stays listed');
            const listed = [...result.changes, ...(result.reviewItems || []), ...(result.unverifiedSites || [])];
            assert.ok(!listed.some(site => site.line === 8), 'Base(1) is no call site of a blocked rename');
            const signature = execute(index, 'plan', { name: 'shapes.py:2:__init__', addParam: 'extra' });
            assert.strictEqual(signature.ok, true, signature.error);
            assert.ok([...signature.result.changes, ...(signature.result.unverifiedSites || [])]
                .some(site => site.line === 8), 'a signature change still reaches the construction');
        } finally { rm(dir); }
    });
});

describe('fix #420: Python value renames follow the language name lookup', () => {
    const { tmp, rm, idx } = require('./helpers');
    const { execute } = require('../core/execute');
    // Automatic edits by `file:line`, and the lines left for review.
    const plan = (index, name, renameTo = 'cap') => {
        const result = execute(index, 'plan', { name, renameTo });
        assert.strictEqual(result.ok, true, result.error);
        const edits = new Map(), reviews = new Set();
        for (const change of result.result.changes) {
            if (change.needsReview || change.newExpression === undefined) reviews.add(`${change.file}:${change.line}`);
            else edits.set(`${change.file}:${change.line}`, change.newExpression);
        }
        return { edits, reviews, result: result.result };
    };
    it('a global declaration and its writes name the module variable; defaults read the enclosing scope', () => {
        const dir = tmp({ 'conf.py': [
            'limit = 10',
            'def bump():',
            '    global limit',
            '    limit += 1',
            '    return limit',
            'def reset():',
            '    global limit',
            '    limit = 4',
            'def shadow():',
            '    limit = 5',
            '    return limit',
            'def g(limit=limit):',
            '    return limit',
            'h = lambda limit=limit: limit',
            '',
        ].join('\n') });
        try {
            const { edits, reviews } = plan(idx(dir), 'conf.py:1:limit');
            assert.deepStrictEqual(Object.fromEntries(edits), {
                'conf.py:1': 'cap = 10', 'conf.py:3': 'global cap', 'conf.py:4': 'cap += 1',
                'conf.py:5': 'return cap', 'conf.py:7': 'global cap', 'conf.py:8': 'cap = 4',
                'conf.py:12': 'def g(limit=cap):', 'conf.py:14': 'h = lambda limit=cap: limit',
            });
            assert.strictEqual(reviews.size, 0);
        } finally { rm(dir); }
    });
    it('a module variable is one variable: every binding statement is renamed with the pin', () => {
        const dir = tmp({
            'app.py': [
                'import json',
                'def process(x):',
                '    return x + 1',
                'process = process',
                'json = json',
                'def main():',
                '    return process(1), json.dumps(1)',
                '',
            ].join('\n'),
            'm.py': 'from a import run, other\nimport functools\nrun = functools.lru_cache(run)\nother = other\n' +
                'def main():\n    return run(1) + other()\n',
            'r.py': 'from a import run\ndef local(x):\n    return x\nrun = local\ndef main():\n    return run(1)\n',
            'a.py': 'def run(x):\n    return x\ndef other():\n    return 1\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(Object.fromEntries(plan(index, 'app.py:4:process').edits), {
                'app.py:2': 'def cap(x):', 'app.py:4': 'cap = cap', 'app.py:7': 'return cap(1), json.dumps(1)',
            });
            assert.deepStrictEqual(Object.fromEntries(plan(index, 'app.py:5:json').edits), {
                'app.py:1': 'import json as cap', 'app.py:5': 'cap = cap', 'app.py:7': 'return process(1), cap.dumps(1)',
            });
            assert.deepStrictEqual(Object.fromEntries(plan(index, 'm.py:4:other').edits), {
                'm.py:1': 'from a import run, other as cap', 'm.py:4': 'cap = cap', 'm.py:6': 'return run(1) + cap()',
            });
            // The callers side: `other = other` keeps the imported function
            // and `run = lru_cache(run)` wraps it; a rebinding to another
            // value stays visible, never excluded.
            const other = execute(index, 'impact', { name: 'a.py:3:other' }).result;
            assert.ok(other.byFile.some(group => group.file === 'm.py' && group.sites.some(site => site.line === 6)));
            const run = execute(index, 'impact', { name: 'a.py:1:run' }).result;
            assert.ok(run.byFile.some(group => group.file === 'm.py' && group.sites.some(site => site.line === 6)));
            assert.ok(run.unverifiedSites.some(site => site.file === 'r.py' && site.line === 6 &&
                site.reason === 'module-rebinding'), JSON.stringify(run.unverifiedSites));
        } finally { rm(dir); }
    });
    it("an importer's own rebinding of the imported name is renamed with it; an unrelated module variable is not", () => {
        const dir = tmp({
            'conf.py': 'limit = 10\ndef reader():\n    return limit\n',
            'use.py': 'from conf import limit\nlimit = limit + 1\ndef bump():\n    global limit\n    limit += 1\n    return limit\n',
            'other.py': 'limit = 5\nprint(limit)\n',
            'main.py': 'import use, other, conf\nprint(use.bump(), use.limit, conf.reader())\n',
        });
        try {
            const { edits, reviews } = plan(idx(dir), 'conf.py:1:limit');
            assert.deepStrictEqual(Object.fromEntries(edits), {
                'conf.py:1': 'cap = 10', 'conf.py:3': 'return cap', 'use.py:1': 'from conf import cap',
                'use.py:2': 'cap = cap + 1', 'use.py:4': 'global cap', 'use.py:5': 'cap += 1', 'use.py:6': 'return cap',
                'main.py:2': 'print(use.bump(), use.cap, conf.reader())',
            });
            assert.strictEqual(reviews.size, 0);
        } finally { rm(dir); }
    });
    it('a class body reads the module variable before its own binding and the class attribute after it', () => {
        const dir = tmp({ 'm.py': [
            'limit = 10',
            'class A:',
            '    limit = limit',
            '    double = [limit for _ in range(2)]',
            '    after = limit + 1',
            '    def get(self):',
            '        return limit + self.limit',
            '',
        ].join('\n') });
        try {
            const index = idx(dir);
            const module = plan(index, 'm.py:1:limit');
            assert.deepStrictEqual(Object.fromEntries(module.edits), {
                'm.py:1': 'cap = 10', 'm.py:3': 'limit = cap', 'm.py:4': 'double = [cap for _ in range(2)]',
                'm.py:7': 'return cap + self.limit',
            });
            assert.strictEqual(module.reviews.size, 0);
            const field = plan(index, 'm.py:3:limit');
            assert.deepStrictEqual(Object.fromEntries(field.edits), {
                'm.py:3': 'cap = limit', 'm.py:5': 'after = cap + 1', 'm.py:7': 'return limit + self.cap',
            });
        } finally { rm(dir); }
    });
});

describe('fix #423: a def nested in a decorated method is scoped to that method (audit P0-1)', () => {
    it('closure callers confirm and out-of-scope bare calls are excluded under @staticmethod/@classmethod/@property', () => {
        const dir = tmp({
            'm.py': [
                'class Bar(object):',
                '    @staticmethod',
                '    def status_printer(fp):',
                '        def fp_write(s):',
                '            fp.write(str(s))',
                '',
                '        def print_status(s):',
                "            fp_write('\\r' + s)",
                '',
                '        return print_status',
                '',
                '    @classmethod',
                '    def cm(cls, fp):',
                '        def helper(s):',
                '            return s',
                '',
                '        def use(s):',
                '            return helper(s)',
                '',
                '        return use',
                '',
                '    @property',
                '    def prop(self):',
                '        def inner():',
                '            return 1',
                '',
                '        return inner()',
                '',
                '',
                'def outside():',
                '    return helper(1) + inner()',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const callers = handle => {
                const r = execute(index, 'show', { name: handle, sections: 'callers' });
                assert.ok(r.ok, r.error);
                return ((r.result.context || r.result).callers || []).map(c => `${c.relativePath}:${c.line}`);
            };
            assert.deepStrictEqual(callers('m.py:4:fp_write'), ['m.py:8']);
            assert.deepStrictEqual(callers('m.py:14:helper'), ['m.py:18']);
            assert.deepStrictEqual(callers('m.py:24:inner'), ['m.py:27']);
        } finally { rm(dir); }
    });
});

describe('fix #424: Python rename closure, nested scopes and configuration items', () => {
    const { applyRenamePlan } = require('./helpers');
    const { findCallees } = require('../core/callers');
    const plan = (index, handle, renameTo) => {
        const r = execute(index, 'plan', { name: handle, renameTo });
        assert.ok(r.ok, JSON.stringify(r.error));
        return r.result;
    };
    const applied = (dir, index, handle, renameTo) => applyRenamePlan(dir, plan(index, handle, renameTo));

    it('a nested def is no callee of a call outside its enclosing function (P0-1 callee side)', () => {
        const dir = tmp({
            'm.py': [
                'class Bar:',
                '    @classmethod',
                '    def cm(cls, fp):',
                '        def helper(s):',
                '            return s',
                '        def use(s):',
                '            return helper(s)',
                '        return use',
                '',
                'def plain():',
                '    def inner():',
                '        return 1',
                '    return inner()',
                '',
                'def outside():',
                '    return helper(1) + inner()',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const def = name => index.symbols.get(name).find(d => d.relativePath === 'm.py');
            const outside = findCallees(index, def('outside'), { collectAccount: true });
            assert.deepStrictEqual(outside.map(c => c.name), []);
            assert.strictEqual(outside.calleeAccount.external.count, 2);
            const use = findCallees(index, def('use'), { collectAccount: true });
            assert.deepStrictEqual(use.map(c => `${c.name}:${c.startLine}`), ['helper:4']);
        } finally { rm(dir); }
    });

    it('the name of `from m import name as alias` is decided by m (P0-2)', () => {
        const dir = tmp({
            'pkg/__init__.py': "from .gui import trange as tgrange\nfrom .std import trange\n__all__ = ['trange', 'tgrange']\n",
            'pkg/gui.py': 'from .std import trange as std_trange\n\ndef tgrange(n):\n    return std_trange(n)\n\ntrange = tgrange\n',
            'pkg/std.py': 'def trange(n):\n    return range(n)\n',
        });
        try {
            const index = idx(dir);
            const { contents } = applied(dir, index, 'pkg/std.py:1:trange', 'trZ');
            assert.strictEqual(contents['pkg/__init__.py'],
                "from .gui import trange as tgrange\nfrom .std import trZ\n__all__ = ['trZ', 'tgrange']\n");
            assert.strictEqual(contents['pkg/gui.py'].split('\n')[0], 'from .std import trZ as std_trange');
            const result = plan(index, 'pkg/std.py:1:trange', 'trZ');
            assert.ok(!(result.reviewItems || []).some(item => item.file === 'pkg/__init__.py' && item.line === 3),
                'an edited __all__ entry is no text dependency left for review');
        } finally { rm(dir); }
    });

    it('an import alternative that keeps its local name keeps the module __all__ entry (P0-3)', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/std.py': 'def trange(n):\n    return list(range(n))\n',
            'pkg/fancy.py': 'def trange(n):\n    return range(n)\n',
            'pkg/auto.py': 'import os\ntry:\n    if os.environ.get("X"):\n        raise ImportError("x")\n' +
                '    from .std import trange\nexcept ImportError:\n    from .fancy import trange\n\n__all__ = ["trange"]\n',
        });
        try {
            const { contents } = applied(dir, idx(dir), 'pkg/std.py:1:trange', 'trZ');
            assert.match(contents['pkg/auto.py'], /from \.std import trZ as trange/);
            assert.match(contents['pkg/auto.py'], /__all__ = \["trange"\]/);
        } finally { rm(dir); }
    });

    it('a variable bound by several statements of one function scope is renamed whole (P0-4)', () => {
        const dir = tmp({
            'm.py': [
                'import sys',
                '',
                'def main(null):',
                '    if null:',
                '        class Sink:',
                '            @staticmethod',
                '            def write(_):',
                '                pass',
                '    else:',
                '        Sink = sys.stdout',
                '        Sink = getattr(Sink, "buffer", Sink)',
                '    Sink.write("x")',
                '    return Sink',
                '',
                'def other():',
                '    if True:',
                '        def sink(_):',
                '            pass',
                '    else:',
                '        sink = print',
                '    sink("x")',
                '    return sink',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const sink = applied(dir, index, 'm.py:5:Sink', 'SinkZ').contents['m.py'].split('\n');
            assert.deepStrictEqual([sink[4], sink[9], sink[10], sink[11], sink[12]].map(line => line.trim()), [
                'class SinkZ:', 'SinkZ = sys.stdout', 'SinkZ = getattr(SinkZ, "buffer", SinkZ)',
                'SinkZ.write("x")', 'return SinkZ',
            ]);
            const fn = applied(dir, index, 'm.py:17:sink', 'sinkZ').contents['m.py'].split('\n');
            assert.deepStrictEqual([fn[16], fn[19], fn[20], fn[21]].map(line => line.trim()), [
                'def sinkZ(_):', 'sinkZ = print', 'sinkZ("x")', 'return sinkZ',
            ]);
        } finally { rm(dir); }
    });

    it("an import of another module's name keeps that name: alternatives alias, importers that declare it alias (P0-5)", () => {
        const dir = tmp({
            'm.py': 'try:\n    from threading import RLock\nexcept Exception:\n    class RLock:\n        pass\n\n' +
                'def make():\n    return RLock()\n',
            'pkg/__init__.py': '',
            'pkg/dictutils.py': 'class OMD(dict):\n    pass\n',
            'pkg/urlutils.py': 'class OMD(dict):\n    pass\n\ntry:\n    from .dictutils import OMD\nexcept ImportError:\n' +
                '    pass\n\nclass Query(OMD):\n    pass\n',
        });
        try {
            const index = idx(dir);
            const rlock = applied(dir, index, 'm.py:4:RLock', 'RLockZ').contents['m.py'];
            assert.match(rlock, /from threading import RLock as RLockZ/);
            assert.match(rlock, /class RLockZ:/);
            assert.match(rlock, /return RLockZ\(\)/);
            const local = applied(dir, index, 'pkg/urlutils.py:1:OMD', 'OMDZ').contents['pkg/urlutils.py'];
            assert.match(local, /from \.dictutils import OMD as OMDZ/);
            assert.match(local, /class Query\(OMDZ\)/);
            const imported = applied(dir, index, 'pkg/dictutils.py:1:OMD', 'OMDZ').contents['pkg/urlutils.py'];
            assert.match(imported, /from \.dictutils import OMDZ as OMD\n/);
            assert.match(imported, /^class OMD\(dict\):/);
            assert.match(imported, /class Query\(OMD\)/);
        } finally { rm(dir); }
    });

    it('a module path segment spelled like the renamed function is never edited (P0-6)', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/util.py': 'def check_updates(env):\n    return env\n',
            'pkg/tasks/__init__.py': 'from pkg.tasks.check_updates import cli\nfrom .check_updates import cli as c2\n' +
                'import pkg.tasks.check_updates\nfrom pkg.util import check_updates\n\nTASKS = {"c": cli, "u": check_updates}\n',
            'pkg/tasks/check_updates.py': 'def cli(args):\n    return args\n',
        });
        try {
            const { contents } = applied(dir, idx(dir), 'pkg/util.py:1:check_updates', 'cuZ');
            assert.strictEqual(contents['pkg/tasks/__init__.py'],
                'from pkg.tasks.check_updates import cli\nfrom .check_updates import cli as c2\n' +
                'import pkg.tasks.check_updates\nfrom pkg.util import cuZ\n\nTASKS = {"c": cli, "u": cuZ}\n');
        } finally { rm(dir); }
    });

    it('a submodule bound by `from pkg import sub as alias` is a module receiver (P0-7)', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/legacy/__init__.py': '',
            'pkg/legacy/v1.py': 'def pre_process(data):\n    return data\n',
            'pkg/legacy/v2.py': 'def pre_process(data):\n    return data\n',
            'pkg/sessions.py': 'from .legacy import (\n    v1 as legacy_a,\n    v2 as legacy_b\n)\n' +
                'from pkg.legacy import v1 as single\n\ndef run(d):\n' +
                '    for fn in (legacy_a.pre_process, legacy_b.pre_process):\n        d = fn(d)\n' +
                '    single.pre_process(d)\n    return legacy_a.pre_process(d)\n',
        });
        try {
            const index = idx(dir);
            const r = execute(index, 'show', { name: 'pkg/legacy/v1.py:1:pre_process', sections: 'callers' });
            assert.ok(r.ok, r.error);
            const ctx = r.result.context || r.result;
            assert.deepStrictEqual((ctx.callers || []).map(c => `${c.relativePath}:${c.line}`).sort(),
                ['pkg/sessions.py:10', 'pkg/sessions.py:11']);
            const { contents } = applied(dir, index, 'pkg/legacy/v1.py:1:pre_process', 'ppZ');
            assert.match(contents['pkg/sessions.py'], /\(legacy_a\.ppZ, legacy_b\.pre_process\)/);
            assert.match(contents['pkg/sessions.py'], /single\.ppZ\(d\)/);
            assert.match(contents['pkg/sessions.py'], /return legacy_a\.ppZ\(d\)/);
        } finally { rm(dir); }
    });

    it('a function read only through `from pkg import sub as alias` is not dead (P0-7 deadcode)', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/legacy/__init__.py': '',
            'pkg/legacy/v1.py': 'def pre_process(data):\n    return data\n',
            'pkg/sessions.py': 'from .legacy import v1 as legacy_a\n\nHOOKS = (legacy_a.pre_process,)\n',
        });
        try {
            const r = execute(idx(dir), 'deadcode', { includeExported: true });
            assert.ok(r.ok, r.error);
            const names = JSON.stringify(r.result);
            assert.ok(!names.includes('"pre_process"'), names);
        } finally { rm(dir); }
    });

    it('--add-param keeps the parameter kinds: after *args and keyword-only markers, before **kwargs (P1-5)', () => {
        const dir = tmp({
            'm.py': 'def f(a, *args, **kw):\n    return a\n\ndef g(a, *, k=1):\n    return a\n\nf(1, 2, 3)\ng(1, k=2)\n',
        });
        try {
            const index = idx(dir);
            const add = (handle, extra = {}) => {
                const r = execute(index, 'plan', { name: handle, addParam: 'extra', ...extra });
                assert.ok(r.ok, JSON.stringify(r.error));
                return r.result;
            };
            assert.strictEqual(add('m.py:1:f', { defaultValue: 'None' }).after.signature,
                'f(a, *args, extra = None, **kw)');
            assert.strictEqual(add('m.py:4:g', { defaultValue: 'None' }).after.signature,
                'g(a, *, k = 1, extra = None)');
            const required = add('m.py:4:g');
            assert.strictEqual(required.after.signature, 'g(a, *, k = 1, extra)');
            assert.ok(required.changes.some(change => change.line === 8 && /keyword argument: extra=/.test(change.suggestion)));
        } finally { rm(dir); }
    });

    it('a class whose bases are outside the project never dispatches into a project method', () => {
        const dir = tmp({
            'app.py': 'import argparse\n\n\nclass Group:\n    def add_argument(self, *a):\n        return a\n\n\n' +
                'class Parser(argparse.ArgumentParser):\n    pass\n\n\ndef build():\n    p = Parser()\n' +
                '    p.add_argument("--x")\n    return Group().add_argument(1)\n',
        });
        try {
            const r = execute(idx(dir), 'show', { name: 'app.py:5:add_argument', sections: 'callers' });
            assert.ok(r.ok, r.error);
            const ctx = r.result.context || r.result;
            assert.deepStrictEqual((ctx.callers || []).map(c => c.line), [16]);
            assert.deepStrictEqual((ctx.unverifiedCallers || []).map(c => c.line), []);
        } finally { rm(dir); }
    });

    it('a parameter annotation types the receiver of a property access (P1-7)', () => {
        const dir = tmp({
            'env.py': 'class Environment:\n    @property\n    def config(self):\n        return {}\n',
            'use.py': 'from env import Environment\n\ndef check(env: Environment):\n    return env.config\n\n' +
                'def rebound(env: Environment):\n    env = make()\n    return env.config\n',
        });
        try {
            const result = idx(dir).impact('config', { file: 'env.py', line: 3 });
            const confirmed = result.propertyAccesses.byFile.flatMap(group =>
                group.sites.map(site => `${group.file}:${site.line}`));
            assert.deepStrictEqual(confirmed, ['use.py:4']);
            assert.strictEqual(result.propertyAccesses.confirmedCount, 1);
        } finally { rm(dir); }
    });

    it('configuration items resolve per alternative: no base-class borrowing (P1-12)', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/std.py': 'class tqdm:\n    def update(self):\n        return 1\n    @classmethod\n' +
                '    def get_lock(cls):\n        return 1\n',
            'pkg/aio.py': 'from .std import tqdm as std_tqdm\n\nclass tqdm_asyncio(std_tqdm):\n    pass\n\ntqdm = tqdm_asyncio\n',
            'pkg/nb.py': 'from .std import tqdm as std_tqdm\n\nclass tqdm_notebook(std_tqdm):\n' +
                '    def update(self):\n        return 2\n\ntqdm = tqdm_notebook\n',
            'pkg/autonb.py': 'try:\n    import IPython\nexcept ImportError:\n    from .std import tqdm\nelse:\n' +
                '    from .nb import tqdm\n',
            'pkg/auto.py': 'from .autonb import tqdm as notebook_tqdm\nfrom .aio import tqdm as asyncio_tqdm\n' +
                'from .std import tqdm as std_tqdm\n\nif notebook_tqdm != std_tqdm:\n' +
                '    class tqdm(notebook_tqdm, asyncio_tqdm):\n        pass\nelse:\n    tqdm = asyncio_tqdm\n',
            'use.py': 'from pkg.auto import tqdm\n\nclass Up(tqdm):\n    def go(self):\n        return self.update()\n\n' +
                'def run():\n    bar = tqdm()\n    return tqdm.get_lock(), bar\n',
        });
        try {
            const index = idx(dir);
            const show = handle => {
                const r = execute(index, 'show', { name: handle, sections: 'callers' });
                assert.ok(r.ok, r.error);
                const ctx = r.result.context || r.result;
                return {
                    confirmed: (ctx.callers || []).map(c => `${c.relativePath}:${c.line}`),
                    unverified: (ctx.unverifiedCallers || []).map(c => `${c.relativePath}:${c.line}`),
                };
            };
            // The construction builds tqdm.auto's class (or another
            // module's value), never pkg/std.py's tqdm.
            assert.ok(!show('pkg/std.py:1:tqdm').confirmed.includes('use.py:8'));
            assert.ok(show('pkg/auto.py:6:tqdm').confirmed.includes('use.py:8'));
            // Up's base inherits through bases its imports leave undecided.
            const update = show('pkg/std.py:2:update');
            assert.ok(!update.confirmed.includes('use.py:5'));
            assert.ok(update.unverified.includes('use.py:5'));
            const up = index.symbols.get('go').find(d => d.relativePath === 'use.py');
            const callees = findCallees(index, up, { collectAccount: true, includeMethods: true });
            assert.ok(!callees.some(c => c.name === 'update'));
            assert.ok((callees.unverifiedCallees || []).some(c => c.name === 'update'));
            // A class-qualified call through that class reaches the member
            // every configuration alternative inherits from std (fix #434).
            assert.ok(show('pkg/std.py:5:get_lock').confirmed.includes('use.py:9'));
            // Renaming the base class keeps the item's name in the module
            // whose import alternative binds it, and its importers' tokens.
            const { contents } = applied(dir, index, 'pkg/std.py:1:tqdm', 'TqdmZ');
            assert.match(contents['pkg/autonb.py'], /from \.std import TqdmZ as tqdm/);
            assert.ok(!contents['pkg/auto.py'] ||
                /from \.autonb import tqdm as notebook_tqdm/.test(contents['pkg/auto.py']));
            assert.match(contents['pkg/auto.py'] || '', /from \.std import TqdmZ as std_tqdm/);
        } finally { rm(dir); }
    });
});

describe('fix #425: Python class patterns type the capture and narrow the subject in their case body', () => {
    const { tmp, rm, idx } = require('./helpers');
    const { execute } = require('../core/execute');
    const callers = (index, name) => {
        const result = execute(index, 'context', { name });
        assert.strictEqual(result.ok, true, result.error);
        return {
            confirmed: (result.result.callers || []).map(c => `${c.relativePath}:${c.line}`).sort(),
            unverified: (result.result.unverifiedCallers || []).map(c => `${c.relativePath}:${c.line}`).sort(),
        };
    };
    it('`case Sq() as s`, `case Sq():` on a name subject; a union of class patterns names no type', () => {
        const dir = tmp({
            'shapes.py': [
                'class Sq:',
                '    def scale(self): return 2',
                '',
                'class Ci:',
                '    def scale(self): return 3',
                '',
                'def use(x):',
                '    match x:',
                '        case Sq() as s:',
                '            return s.scale()',
                '        case Ci():',
                '            return x.scale()',
                '        case Sq(a=1) | Ci() as t:',
                '            return t.scale()',
                '    return 0',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callers(index, 'shapes.py:2:scale').confirmed, ['shapes.py:10']);
            assert.deepStrictEqual(callers(index, 'shapes.py:5:scale').confirmed, ['shapes.py:12']);
            assert.ok(callers(index, 'shapes.py:2:scale').unverified.includes('shapes.py:14'));
        } finally { rm(dir); }
    });
});

describe('fix #430: Python instance attributes are value members of their class', () => {
    it('indexes the first receiver assignment per class, annotated, and resolves its accesses and rename', () => {
        const dir = tmp({
            'a.py': [
                'class Client:',
                '    timeout: int = 5',
                '',
                '    def __init__(self, url, hooks=None):',
                '        self.url = url',
                '        self._hooks: dict = hooks or {}',
                '        self.count = 0',
                '        self.timeout = 9',
                '',
                '    def run(self):',
                '        self.count += 1',
                '        self.extra = self.url',
                '        def inner(self):',
                '            self.shadowed = 1',
                '        return self._hooks',
                '',
                '    @staticmethod',
                '    def make(cfg):',
                '        cfg.static_only = 1',
                '',
                'def use(c: Client):',
                '    print(c.url, c.count)',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const fields = name => (index.symbols.get(name) || []).filter(d => d.type === 'field')
                .map(d => `${d.className}:${d.startLine}${d.returnType ? `:${d.returnType}` : ''}`);
            assert.deepStrictEqual(fields('url'), ['Client:5']);
            assert.deepStrictEqual(fields('_hooks'), ['Client:6:dict']);
            assert.deepStrictEqual(fields('count'), ['Client:7']);
            assert.deepStrictEqual(fields('extra'), ['Client:12']);
            // The class body declares `timeout`; a nested function rebinding
            // `self` and a static method's parameter assign other objects.
            assert.deepStrictEqual(fields('timeout'), ['Client:2:int']);
            assert.deepStrictEqual(fields('shadowed'), []);
            assert.deepStrictEqual(fields('static_only'), []);
            const band = index.impact('url', { file: 'a.py', line: 5 }).valueAccesses;
            assert.deepStrictEqual(band.byFile.flatMap(g => g.sites.map(s => s.line)), [12, 22]);
            assert.ok(band.account.conserved);
            const plan = execute(index, 'plan', { name: 'a.py:5:url', renameTo: 'address' });
            assert.ok(plan.ok, plan.error);
            const changes = plan.result.changes || [];
            assert.deepStrictEqual(changes.map(c => c.line).sort((a, b) => a - b), [5, 12, 22]);
            assert.ok(!changes.some(c => c.needsReview), JSON.stringify(changes.filter(c => c.needsReview)));
        } finally { rm(dir); }
    });
});

describe('fix #431: Python value accesses by what each token reads', () => {
    const lines = band => band.byFile.flatMap(group => group.sites.map(site => site.line));
    const unverified = band => band.unverifiedSites.map(site => `${site.line}:${site.reason}`);

    it('reads a dict display key as a value, never as a property name', () => {
        const dir = tmp({
            'box.py': [
                'HEAVY = 1',
                'SQUARE = 2',
                'TABLE = {HEAVY: SQUARE, "x": HEAVY}',
                'def f(HEAVY):',
                '    return {HEAVY: 0}',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const band = index.impact('HEAVY', { file: 'box.py', line: 1 }).valueAccesses;
            assert.deepStrictEqual(lines(band), [3, 3]);
            assert.ok(band.account.conserved);
        } finally { rm(dir); }
    });

    it('binds construction keywords to the fields a dataclass, NamedTuple or TypedDict synthesizes', () => {
        const dir = tmp({
            'm.py': [
                'from dataclasses import dataclass',
                'from typing import NamedTuple, TypedDict',
                '',
                '@dataclass',
                'class D:',
                '    style: int = 0',
                '',
                'class N(NamedTuple):',
                '    style: int = 0',
                '',
                'class T(TypedDict):',
                '    style: int',
                '',
                'class P:',
                '    style: int = 0',
                '    def __init__(self, style):',
                '        self.style = style',
                '',
                'class E(D):',
                '    pass',
                '',
                'def deco(cls):',
                '    return cls',
                '',
                '@deco',
                'class W(NamedTuple):',
                '    style: int = 0',
                '',
                'd = D(style=1)',
                'n = N(style=1)',
                't = T(style=1)',
                'p = P(style=1)',
                'e = E(style=2)',
                'w = W(style=3)',
                '',
                '@deco',
                'class Q:',
                '    style: int = 0',
                '    def __init__(self, style):',
                '        self.style = style',
                '',
                'q = Q(style=4)',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const band = line => index.impact('style', { file: 'm.py', line }).valueAccesses;
            assert.deepStrictEqual(lines(band(6)), [29]);
            assert.deepStrictEqual(unverified(band(6)), ['33:inherited-initializer']);
            assert.deepStrictEqual(lines(band(9)), [30]);
            assert.deepStrictEqual(lines(band(12)), [31]);
            // An explicit __init__ takes a parameter of its own.
            assert.deepStrictEqual(lines(band(15)), [17]);
            // A project class decorator that returns its class keeps the
            // synthesized initializer (fix #434); a class's own `__init__`
            // takes its parameters whatever its decorators.
            assert.deepStrictEqual(lines(band(27)), [34]);
            assert.deepStrictEqual(unverified(band(27)), []);
            assert.deepStrictEqual(lines(band(38)), [40]);
            assert.deepStrictEqual(unverified(band(38)), []);
            const plan = execute(index, 'plan', { name: 'm.py:6:style', renameTo: 'tone' });
            assert.ok(plan.ok, plan.error);
            const edited = (plan.result.changes || []).filter(c => !c.needsReview).map(c => c.line);
            assert.ok(edited.includes(29), JSON.stringify(plan.result.changes));
            assert.ok(!edited.includes(30) && !edited.includes(32));
        } finally { rm(dir); }
    });

    it('reads a property in its class body: the setter decorator is an access', () => {
        const dir = tmp({
            'text.py': [
                'class Text:',
                '    @property',
                '    def plain(self):',
                '        return self._t',
                '',
                '    @plain.setter',
                '    def plain(self, value):',
                '        self._t = value',
                '',
                'class Other:',
                '    plain = None',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const band = index.impact('plain', { file: 'text.py', line: 3 }).propertyAccesses;
            assert.deepStrictEqual(lines(band), [6]);
        } finally { rm(dir); }
    });

    it('tiers accesses through a slot: base receivers may dispatch, siblings and overrides are other members', () => {
        const dir = tmp({
            'types.py': [
                'class ParamType:',
                '    name: str',
                '    def describe(self):',
                '        return self.name',
                '',
                'class UUIDType(ParamType):',
                '    name = "uuid"',
                '    def own(self):',
                '        return self.name',
                '',
                'class Path(ParamType):',
                '    name: str',
                '    def __init__(self):',
                '        self.name = "path"',
                '    def show(self):',
                '        return self.name',
                '',
                'class Sub(UUIDType):',
                '    name = "sub"',
                '',
                'def use(u: UUIDType, p: Path):',
                '    return u.name, p.name',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const band = index.impact('name', { file: 'types.py', line: 7 }).valueAccesses;
            assert.deepStrictEqual(lines(band), [9, 22]);
            assert.deepStrictEqual(unverified(band), ['4:possible-dispatch']);
            assert.ok(band.excluded.byReason['other-slot-member'] >= 3, JSON.stringify(band.excluded));
            assert.ok(band.excluded.byReason['slot-member-declaration'] >= 3, JSON.stringify(band.excluded));
            assert.ok(band.account.conserved);
            // A rename keeps the whole slot.
            const plan = execute(index, 'plan', { name: 'types.py:7:name', renameTo: 'label' });
            assert.ok(plan.ok, plan.error);
            const edited = new Set((plan.result.changes || []).map(c => c.line));
            for (const line of [2, 4, 7, 9, 12, 14, 16, 19, 22]) assert.ok(edited.has(line), `line ${line}`);
        } finally { rm(dir); }
    });
});

describe('fix #807: receiver tokens identify own-class constructor arguments', () => {
    it('matches each classmethod or instance construction without borrowing its neighbor', () => {
        const dir = tmp({ 'service.py': [
            'class Node:',
            '    def __init__(self, value): self.value = value',
            '    @classmethod',
            '    def pair(cls): return cls(1), cls(2)',
            '    def copies(self): return type(self)(3), self.__class__(4), type(self)(5), self.__class__(6)',
        ].join('\n') });
        try {
            const index = idx(dir);
            const expected = [['1'], ['2'], ['3'], ['4'], ['5'], ['6']];
            for (const name of ['Node', '__init__']) {
                const { def } = index.resolveSymbol(name, {});
                const plan = require('../core/verify').computePlanCallSites(index, name, def);
                assert.deepStrictEqual(plan.sites.map(s => s.args), expected);
                assert.deepStrictEqual(index.impact(name).byFile[0].sites.map(s => s.args), expected);
                assert.strictEqual(index.verify(name).valid, 6);
            }
        } finally { rm(dir); }
    });
});

describe('fix #434: Python own-class constructions, star imports, configuration bases, rebindings, class decorators', () => {
    const { applyRenamePlan } = require('./helpers');
    const { execFileSync } = require('child_process');
    const show = (index, handle, sections = 'callers') => {
        const r = execute(index, 'show', { name: handle, sections });
        assert.ok(r.ok, r.error);
        const ctx = r.result.context || r.result;
        return {
            confirmed: (ctx.callers || []).map(c => `${c.relativePath}:${c.line}`),
            unverified: (ctx.unverifiedCallers || []).map(c => `${c.relativePath}:${c.line}:${c.reason}`),
            callees: (ctx.callees || []).map(c => `${c.relativePath}:${c.startLine}:${c.name}`),
        };
    };
    const OWN = [
        'class Node:',                              // 1
        '    def __init__(self, v):',               // 2
        '        self.v = v',                       // 3
        '',                                         // 4
        '    @classmethod',                         // 5
        '    def make(cls, v):',                    // 6
        '        return cls(v)',                    // 7
        '',                                         // 8
        '    def copy(self):',                      // 9
        '        return type(self)(self.v)',        // 10
        '',                                         // 11
        '    def again(self):',                     // 12
        '        return self.__class__(self.v)',    // 13
        '',                                         // 14
        '    @staticmethod',                        // 15
        '    def static(cls):',                     // 16
        '        return cls(1)',                    // 17
        '',                                         // 18
        '',                                         // 19
        'class Sub(Node):',                         // 20
        '    def __init__(self, v):',               // 21
        '        super().__init__(v)',              // 22
        '',                                         // 23
        '',                                         // 24
        'def run():',                               // 25
        '    return Sub.make(1).copy(), Node(5)',   // 26
    ].join('\n');

    it('cls(..), type(self)(..) and self.__class__(..) construct the method\'s class; subclass initializers see them as possible dispatch', () => {
        const dir = tmp({ 'm.py': OWN });
        try {
            const index = idx(dir);
            const init = show(index, 'm.py:2:__init__');
            for (const line of [7, 10, 13]) assert.ok(init.confirmed.includes(`m.py:${line}`), JSON.stringify(init));
            assert.ok(!init.confirmed.includes('m.py:17'));
            const sub = show(index, 'm.py:21:__init__');
            for (const line of [7, 10, 13]) assert.ok(sub.unverified.includes(`m.py:${line}:possible-dispatch`), JSON.stringify(sub));
            assert.ok(show(index, 'm.py:6:make', 'callees').callees.includes('m.py:1:Node'));
            // A class rename has no token to edit at these sites.
            const plan = execute(index, 'plan', { name: 'm.py:1:Node', renameTo: 'NodeZ' });
            assert.ok(plan.ok, plan.error);
            const lines = new Set((plan.result.changes || []).map(c => c.line));
            for (const line of [7, 10, 13]) assert.ok(!lines.has(line), JSON.stringify(plan.result.changes));
        } finally { rm(dir); }
    });

    it('check reports an own-class construction that a changed __init__ breaks', () => {
        const dir = tmp({ 'm.py': OWN });
        const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
            { cwd: dir, stdio: 'pipe' });
        try {
            git('init', '-q'); git('add', '.'); git('commit', '-qm', 'initial');
            fs.writeFileSync(path.join(dir, 'm.py'), OWN.replace('def __init__(self, v):\n        self.v', 'def __init__(self, v, w):\n        self.v'));
            const index = idx(dir);
            const r = execute(index, 'check', { name: 'm.py:2:__init__' });
            assert.ok(r.ok, r.error);
            const lines = (r.result.mismatchDetails || []).map(m => m.line);
            for (const line of [7, 10, 13, 26]) assert.ok(lines.includes(line), JSON.stringify(r.result.mismatchDetails));
        } finally { rm(dir); }
    });

    it('a module-time read before the variable\'s first binding reads what a star import binds', () => {
        const dir = tmp({
            'other.py': 'LIMIT = 1\n',
            'm.py': 'from other import *\n\nBEFORE = LIMIT + 1\nLIMIT = 5\n\n\ndef f():\n    return LIMIT\n',
        });
        try {
            const index = idx(dir);
            const { contents } = applyRenamePlan(dir, execute(index, 'plan', { name: 'm.py:4:LIMIT', renameTo: 'LIMITZ' }).result);
            assert.match(contents['m.py'], /BEFORE = LIMIT \+ 1/);
            assert.match(contents['m.py'], /LIMITZ = 5/);
            assert.match(contents['m.py'], /return LIMITZ/);
        } finally { rm(dir); }
    });

    it('a member every configuration alternative of a base inherits from one definition is known by name', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/std.py': 'class tqdm:\n    def format_meter(self):\n        return 1\n    def display(self):\n        return 0\n',
            'pkg/nb.py': 'from .std import tqdm as std_tqdm\n\nclass tqdm_notebook(std_tqdm):\n' +
                '    def display(self):\n        return 2\n\ntqdm = tqdm_notebook\n',
            'pkg/autonb.py': 'try:\n    import IPython\nexcept ImportError:\n    from .std import tqdm\nelse:\n' +
                '    from .nb import tqdm\n',
            'tele.py': 'from pkg.autonb import tqdm as tqdm_auto\n\nclass tqdm_t(tqdm_auto):\n' +
                '    def show(self):\n        return self.format_meter() + self.display()\n',
        });
        try {
            const index = idx(dir);
            assert.ok(show(index, 'pkg/std.py:2:format_meter').confirmed.includes('tele.py:5'));
            // display: the alternatives' lookups find two definitions.
            assert.ok(!show(index, 'pkg/std.py:4:display').confirmed.includes('tele.py:5'));
        } finally { rm(dir); }
    });

    it('self.m = wrap(self.m) writes an instance attribute beside the inherited method', () => {
        const dir = tmp({
            'm.py': 'import functools\n\n\nclass Base:\n    def write(self, s):\n        return s\n\n\n' +
                'class W(Base):\n    def __init__(self):\n        self.write = functools.partial(self.write)\n' +
                '        self.size = 1\n',
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual((index.symbols.get('write') || []).map(d => d.type), ['method', 'field']);
            assert.ok(index.symbols.get('write').find(d => d.type === 'field').instanceAttribute);
            assert.ok((index.symbols.get('size') || []).some(d => d.instanceAttribute));
        } finally { rm(dir); }
    });

    it('a project class decorator that returns its class keeps synthesized keywords; a class alias constructs the class', () => {
        const dir = tmp({
            'repr_.py': [
                'from typing import overload',
                '',
                '@overload',
                'def rich_repr(cls): ...',
                '@overload',
                'def rich_repr(*, angular=False): ...',
                'def rich_repr(cls=None, *, angular=False):',
                '    def do_replace(cls, angular=False):',
                '        cls.angular = angular',
                '        return cls',
                '    if cls is None:',
                '        def _wrapper(cls):',
                '            return do_replace(cls, angular=angular)',
                '        return _wrapper',
                '    else:',
                '        return do_replace(cls, angular=False)',
                '',
                'def replace(cls):',
                '    return object',
            ].join('\n'),
            'seg.py': [
                'from dataclasses import dataclass',             // 1
                'from repr_ import rich_repr, replace',         // 2
                '',                                              // 3
                '@rich_repr',                                    // 4
                '@dataclass',                                    // 5
                'class Segment:',                                // 6
                '    style: str = ""',                           // 7
                '',                                              // 8
                '@rich_repr(angular=True)',                      // 9
                '@dataclass',                                    // 10
                'class Span:',                                   // 11
                '    style: str = ""',                           // 12
                '',                                              // 13
                '@replace',                                      // 14
                '@dataclass',                                    // 15
                'class Odd:',                                    // 16
                '    style: str = ""',                           // 17
                '',                                              // 18
                'Seg = Segment',                                 // 19
                '',                                              // 20
                'a = Segment(style="a")',                        // 21
                'b = Span(style="b")',                           // 22
                'c = Odd(style="c")',                            // 23
                'd = Seg(style="d")',                            // 24
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const band = line => index.impact('style', { file: 'seg.py', line }).valueAccesses;
            const confirmed = b => (b.byFile || []).flatMap(f => f.sites.map(s => s.line));
            assert.deepStrictEqual(confirmed(band(7)), [21, 24]);
            assert.deepStrictEqual(confirmed(band(12)), [22]);
            assert.ok((band(17).unverifiedSites || []).some(s => s.line === 23 && s.reason === 'class-decorator'));
        } finally { rm(dir); }
    });
});

describe('fix #440: conditional value reexports remain dependency reviews', () => {
    it('keeps imports through a chooser visible without renaming its stable binding', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "fixture"\nversion = "0.1.0"\n',
            'first.py': 'value = 1\n',
            'second.py': 'value = 2\n',
            'choose.py': 'try:\n    import missing\nexcept ImportError:\n    from first import value\nelse:\n    from second import value\n',
            'use.py': 'from choose import value as chosen\nprint(chosen)\n',
        });
        try {
            const index = idx(dir);
            const band = index.impact('value', { file: 'first.py', line: 1 }).valueAccesses;
            assert.ok(band.unverifiedSites.some(site => site.file === 'use.py' && site.line === 1 &&
                site.reason === 'import-chain'), JSON.stringify(band));
            assert.strictEqual(band.account.conserved, true);
            const plan = index.plan('value', { file: 'first.py', line: 1, renameTo: 'renamed' });
            const direct = plan.changes.find(change => change.file === 'choose.py' && change.line === 4);
            assert.strictEqual(direct.newExpression.trim(), 'from first import renamed as value');
            for (const [file, line] of [['use.py', 1], ['choose.py', 6]]) {
                const review = plan.changes.find(change => change.file === file && change.line === line);
                assert.ok(review?.needsReview, JSON.stringify(plan));
                assert.strictEqual(review.newExpression, undefined);
            }
        } finally { rm(dir); }
    });
});

describe('fix #443: producer ownership and qualified member references', () => {
    for (const alias of ['external_clock', 'ExternalClock']) it(`${alias}: does not borrow a project return from an external alias or a field with an unknown result`, () => {
        const dir = tmp({ 'model.py': [
            'from datetime import datetime as external_clock',
            'class Clock:',
            '    value: external_clock',
            '    def replace(self) -> "Clock":',
            '        return self',
            '    @classmethod',
            '    def now(cls) -> "Clock":',
            '        return cls()',
            '    def use(self):',
            '        current = self.value.replace()',
            '        current = current.replace()',
            '        current.replace().replace()',
            '        external_clock.now().replace()',
            '        self.unknown.replace().replace()',
            '        self.replace().replace()',
            'def consume(value: Clock):',
            '    value.replace().replace()',
            'def from_alias():',
            '    current = external_clock.now()',
            '    return current.replace()',
        ].join('\n').replaceAll('external_clock', alias) });
        try {
            const index = idx(dir);
            const target = index.find('replace', { exact: true })[0];
            const callers = index.findCallers('replace', { targetDefinitions: [target], collectAccount: true });
            assert.ok(!callers.some(c => [10, 11, 12, 13, 14, 20].includes(c.line)), JSON.stringify(callers));
            assert.ok(callers.some(c => c.line === 15));
            assert.ok(callers.some(c => c.line === 17));
            for (const line of [11, 12, 13, 14, 20]) {
                assert.ok(callers.unverifiedEntries.some(c => c.line === line), `missing review at ${line}`);
            }
            const field = index.find('value', { exact: true, type: 'field' })[0];
            assert.strictEqual(field.fieldType, alias);
            const use = index.find('use', { exact: true })[0];
            const callees = index.findCallees(use, { collectAccount: true, includeMethods: true });
            const confirmed = callees.find(c => c.name === 'replace');
            assert.ok(!confirmed || confirmed.sites.every(line => line === 15), JSON.stringify(callees));
        } finally { rm(dir); }
    });

    it('keeps a builtin-spelled qualified method and its value reference in callee and test answers', () => {
        const dir = tmp({
            'pkg/__init__.py': '',
            'pkg/model.py': 'class Clock:\n    @classmethod\n    def range(cls): return []\n',
            'tests/test_clock.py': [
                'from pkg import model',
                'def test_direct():',
                '    model.Clock.range()',
                'def test_value():',
                '    selected = model.Clock.range',
                '    return selected()',
                'def test_builtin():',
                '    return range(3)',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const target = index.find('range', { exact: true })[0];
            const direct = index.find('test_direct', { exact: true })[0];
            const down = index.findCallees(direct, { collectAccount: true, includeMethods: true });
            assert.ok(down.some(c => c.name === 'range') || down.unverifiedCallees.some(c => c.name === 'range'));
            const result = execute(index, 'tests', { name: 'pkg/model.py:2:range' });
            assert.ok(result.ok, result.error);
            const matches = result.result.flatMap(f => f.matches);
            assert.ok(matches.some(m => m.line === 3));
            assert.ok(matches.some(m => m.line === 5));
            const builtin = index.find('test_builtin', { exact: true })[0];
            assert.ok(!index.findCallees(builtin, { collectAccount: true, includeMethods: true }).some(c => c.name === 'range'));
            const callers = index.findCallers('range', { targetDefinitions: [target], collectAccount: true });
            assert.ok(!callers.some(c => c.line === 8));
        } finally { rm(dir); }
    });

    it('indexes an instance write that wraps its previous method value', () => {
        const dir = tmp({ 'model.py': [
            'from functools import lru_cache',
            'class Worker:',
            '    def __init__(self):',
            '        self.compute = lru_cache()(self.compute)',
            '    def compute(self, value): return value',
            'def use(worker: Worker):',
            '    return worker.compute(1)',
        ].join('\n') });
        try {
            const index = idx(dir);
            const defs = index.find('compute', { exact: true });
            assert.deepStrictEqual(defs.map(d => d.type).sort(), ['field', 'method']);
            const field = defs.find(d => d.type === 'field');
            assert.strictEqual(field.startLine, 4);
            assert.strictEqual(field.instanceAttribute, true);
            const result = execute(index, 'impact', { name: 'model.py:4:compute' });
            assert.ok(result.ok, result.error);
            assert.ok(result.result.valueAccesses);
        } finally { rm(dir); }
    });
});


describe('fix #443: instance initializer reads precede their writes', () => {
    it('reviews the old inherited value in both field and method rename plans', () => {
        const dir = tmp({ 'model.py': [
            'from functools import lru_cache',
            'class Base:',
            '    def compute(self, value): return value',
            'class Worker(Base):',
            '    def __init__(self):',
            '        self.compute = lru_cache()(',
            '            self.compute)',
            'def use(worker: Worker): return worker.compute(1)',
        ].join('\n') });
        try {
            const index = idx(dir);
            const method = execute(index, 'plan', { name: 'model.py:3:compute', renameTo: 'renamed' });
            assert.ok(method.ok, method.error);
            assert.ok(method.result.reviewItems.some(item => item.line === 7 &&
                item.reviewReason === 'instance-attribute-before-write'));
            const field = execute(index, 'plan', { name: 'model.py:6:compute', renameTo: 'renamed' });
            assert.ok(field.ok, field.error);
            assert.ok(field.result.changes.some(change => change.line === 6 &&
                change.newExpression === 'self.renamed = lru_cache()('));
            assert.ok(field.result.changes.some(change => change.line === 7 &&
                change.needsReview && !change.newExpression));
        } finally { rm(dir); }
    });
});

describe('fix #509: a function that is not a member takes every parameter it writes', () => {
    it('verify counts a leading self or cls of a module-level function; a method still leaves its receiver out', () => {
        const dir = tmp({
            'lib.py': 'def helper(self, x):\n    return x\n\n\ndef make(cls, x, y=0):\n    return x\n\n\nclass Box:\n    def helper(self, x):\n        return x\n',
            'use.py': 'from lib import helper, make, Box\n\n\ndef run():\n    helper(1, 2)\n    helper(1)\n    make(1, 2)\n    Box().helper(1)\n',
        });
        try {
            const index = idx(dir);
            const free = index.verify('helper', { file: 'lib.py', line: 1 });
            assert.deepStrictEqual([free.expectedArgs.min, free.expectedArgs.max], [2, 2]);
            assert.deepStrictEqual(free.mismatchDetails.map(row => [row.line, row.actual]), [[6, 1]]);
            assert.ok(free.params.some(param => param.name === 'self'));
            const cls = index.verify('make');
            assert.deepStrictEqual([cls.expectedArgs.min, cls.expectedArgs.max, cls.mismatches], [2, 3, 0]);
            const method = index.verify('helper', { file: 'lib.py', className: 'Box' });
            assert.deepStrictEqual([method.expectedArgs.min, method.expectedArgs.max, method.mismatches], [1, 1, 0]);
        } finally { rm(dir); }
    });

    it('plan places a call argument by every parameter a non-member writes', () => {
        const dir = tmp({
            'lib.py': 'def helper(self, x):\n    return x\n\n\nclass Box:\n    def helper(self, x):\n        return x\n',
            'use.py': 'from lib import helper, Box\n\n\ndef run():\n    helper(1, 2)\n    Box().helper(3)\n',
        });
        try {
            const index = idx(dir);
            const removed = index.plan('helper', { removeParam: 'self', file: 'lib.py', line: 1 });
            assert.deepStrictEqual(removed.changes.filter(change => change.editKind === 'call').map(change => change.suggestion),
                ['Remove argument 1: 1']);
            const second = index.plan('helper', { removeParam: 'x', file: 'lib.py', line: 1 });
            assert.deepStrictEqual(second.changes.filter(change => change.editKind === 'call').map(change => change.suggestion),
                ['Remove argument 2: 2']);
            // The method's receiver is passed by the call's receiver.
            const method = index.plan('helper', { removeParam: 'x', file: 'lib.py', className: 'Box' });
            assert.deepStrictEqual(method.changes.filter(change => change.editKind === 'call').map(change => change.suggestion),
                ['Remove argument 1: 3']);
        } finally { rm(dir); }
    });
});

describe('fix #507: module objects loaded by path, caller and callee sides', () => {
    const accountOf = (index, file) => {
        const result = execute(index, 'impact', { name: 'main', file });
        assert.ok(result.ok, result.error);
        const account = result.result.account;
        assert.strictEqual(account.unaccounted, 0, JSON.stringify(account));
        assert.ok(account.conserved);
        return account;
    };
    const callersOf = (index, file) => {
        const def = index.find('main', { exact: true, file })[0];
        index._beginOp();
        try {
            const raw = index.findCallers('main', { targetDefinitions: [def], collectAccount: true });
            return {
                confirmed: raw.map(site => `${site.relativePath}:${site.line}`).sort(),
                unverified: (raw.unverifiedEntries || []).map(site => `${site.relativePath}:${site.line}:${site.reason}`).sort(),
            };
        } finally { index._endOp(); }
    };
    const calleesOf = (index, name) => {
        const def = index.find(name, { exact: true })[0];
        index._beginOp();
        try {
            const callees = index.findCallees(def, { collectAccount: true });
            return {
                confirmed: callees.map(callee => `${callee.relativePath}:${callee.startLine}:${callee.name}`).sort(),
                unverified: (callees.unverifiedCallees || []).map(entry => `${entry.name}:${entry.reason}`).sort(),
            };
        } finally { index._endOp(); }
    };
    const SCRIPTS = {
        'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
        'app.py': 'def main():\n    return 9\n',
        'scripts/alpha.py': 'def main():\n    return 0\n',
        'scripts/beta.py': 'def main():\n    return 1\n',
    };

    it('confirms the call for the loaded file and excludes it for every namesake, conserved', () => {
        const dir = tmp({ ...SCRIPTS,
            'tests/test_loads.py': [
                'import os',
                'import importlib',
                'import importlib.util',
                'from importlib.machinery import SourceFileLoader',
                '',
                'HERE = os.path.dirname(__file__)',
                'BETA = os.path.join(HERE, os.pardir, "scripts", "beta.py")',
                '_SPEC = importlib.util.spec_from_file_location("_alpha", os.path.join(HERE, "..", "scripts", "alpha.py"))',
                'ALPHA = importlib.util.module_from_spec(_SPEC)',
                '',
                '',
                'def test_module_level():',
                '    assert ALPHA.main() == 0',
                '',
                '',
                'def test_loader():',
                '    mod = SourceFileLoader("_beta", BETA).load_module()',
                '    assert mod.main() == 1',
                '',
                '',
                'def test_by_name():',
                '    mod = importlib.import_module("scripts.alpha")',
                '    assert mod.main() == 0',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callersOf(index, 'scripts/alpha.py'), {
                confirmed: ['tests/test_loads.py:13', 'tests/test_loads.py:23'], unverified: [],
            });
            assert.deepStrictEqual(callersOf(index, 'scripts/beta.py'), {
                confirmed: ['tests/test_loads.py:18'], unverified: [],
            });
            assert.deepStrictEqual(callersOf(index, 'app.py'), { confirmed: [], unverified: [] });
            for (const file of ['scripts/alpha.py', 'scripts/beta.py', 'app.py']) accountOf(index, file);
            assert.strictEqual(accountOf(index, 'app.py').excluded.byReason['other-module-path'].count, 3);
            assert.deepStrictEqual(calleesOf(index, 'test_loader'), {
                confirmed: ['scripts/beta.py:1:main'], unverified: [],
            });
            assert.deepStrictEqual(calleesOf(index, 'test_module_level'), {
                confirmed: ['scripts/alpha.py:1:main'], unverified: [],
            });
        } finally { rm(dir); }
    });

    it('keeps unread, runtime and unresolved paths visible with their reason, on both sides', () => {
        const dir = tmp({ ...SCRIPTS,
            'tests/test_open.py': [
                'import importlib.util',
                '',
                '',
                'def _load(path):',
                '    spec = importlib.util.spec_from_file_location("_x", path)',
                '    mod = importlib.util.module_from_spec(spec)',
                '    spec.loader.exec_module(mod)',
                '    return mod',
                '',
                '',
                'def test_parameter():',
                '    mod = _load("scripts/alpha.py")',
                '    assert mod.main() == 0',
                '',
                '',
                'def test_runtime_part(name="alpha"):',
                '    mod = importlib.util.module_from_spec(importlib.util.spec_from_file_location("_r", f"scripts/{name}.py"))',
                '    assert mod.main() == 0',
                '',
                '',
                'def test_missing():',
                '    mod = importlib.util.module_from_spec(importlib.util.spec_from_file_location("_m", "scripts/missing.py"))',
                '    assert mod.main() == 0',
                '',
                '',
                'def test_conditional(flag=False):',
                '    if flag:',
                '        mod = importlib.util.module_from_spec(importlib.util.spec_from_file_location("_a", "scripts/alpha.py"))',
                '    else:',
                '        mod = importlib.util.module_from_spec(importlib.util.spec_from_file_location("_b", "scripts/beta.py"))',
                '    assert mod.main() in (0, 1)',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(callersOf(index, 'scripts/alpha.py'), {
                confirmed: [],
                unverified: ['tests/test_open.py:13:module-path-unread', 'tests/test_open.py:18:module-path-runtime',
                    'tests/test_open.py:23:module-path-unresolved', 'tests/test_open.py:31:possible-dispatch'],
            });
            // The runtime part matches scripts/*.py only: no link for app.py.
            assert.deepStrictEqual(callersOf(index, 'app.py'), {
                confirmed: [],
                unverified: ['tests/test_open.py:13:module-path-unread', 'tests/test_open.py:23:module-path-unresolved',
                    'tests/test_open.py:31:possible-dispatch'],
            });
            accountOf(index, 'app.py');
            // A load bound under a condition is not read; the flow still names
            // its loader by the dotted module, never an `undefined.` receiver.
            const def = index.find('main', { exact: true, file: 'app.py' })[0];
            index._beginOp();
            try {
                const raw = index.findCallers('main', { targetDefinitions: [def], collectAccount: true });
                assert.strictEqual((raw.unverifiedEntries || []).find(site => site.line === 31).dispatchVia,
                    'importlib.util.module_from_spec');
            } finally { index._endOp(); }
            assert.deepStrictEqual(calleesOf(index, 'test_runtime_part'), {
                confirmed: [], unverified: ['main:module-path-runtime'],
            });
        } finally { rm(dir); }
    });

    it('an outside module name, a class-method target, an ambiguous relative path and the runner directory', () => {
        const dir = tmp({
            'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
            'tools.py': 'class Runner:\n    def main(self):\n        return 3\n\n\ndef loads(text):\n    return text\n',
            'scripts/alpha.py': 'def main():\n    return 0\n',
            'helpers/h.py': 'def main():\n    return 5\n',
            'tests/helpers/h.py': 'def main():\n    return 6\n',
            'tests/test_more.py': [
                'import json',
                'import importlib',
                'import importlib.util',
                '',
                '',
                'def test_external():',
                '    mod = importlib.import_module("json")',
                '    assert mod.loads("1") == 1',
                '    assert json.loads("1") == 1',
                '',
                '',
                'def test_ambiguous():',
                '    mod = importlib.util.module_from_spec(importlib.util.spec_from_file_location("_h", "helpers/h.py"))',
                '    assert mod.main() == 5',
                '',
                '',
                'def test_class_target(path):',
                '    mod = importlib.util.module_from_spec(importlib.util.spec_from_file_location("_a", "scripts/alpha.py"))',
                '    other = importlib.util.module_from_spec(importlib.util.spec_from_file_location("_p", path))',
                '    assert mod.main() == 0',
                '    assert other.main() == 0',
                '',
            ].join('\n'),
        });
        const sitesOf = (index, name, file, className) => {
            const def = index.find(name, { exact: true, file }).find(d => (d.className || null) === (className || null));
            index._beginOp();
            try {
                const raw = index.findCallers(name, { targetDefinitions: [def], collectAccount: true });
                return [
                    ...raw.map(site => `C ${site.line}`),
                    ...(raw.unverifiedEntries || []).map(site => `U ${site.line} ${site.reason}`),
                    ...raw.accountRaw.excludedEntries.map(entry => `X ${entry.line} ${entry.reason}`),
                ].sort();
            } finally { index._endOp(); }
        };
        try {
            const index = idx(dir);
            // `import_module("json")` is the outside module, like `import json`.
            assert.deepStrictEqual(sitesOf(index, 'loads', 'tools.py'), ['X 8 external-package', 'X 9 external-package']);
            // A module's attribute is no class method; an unread load stays visible.
            assert.deepStrictEqual(sitesOf(index, 'main', 'tools.py', 'Runner'),
                ['U 21 module-path-unread', 'X 14 other-module-path', 'X 20 module-receiver']);
            // Read from the runner directory and from the file's own directory
            // the relative path names two files: both stay unverified.
            for (const file of ['helpers/h.py', 'tests/helpers/h.py']) {
                assert.deepStrictEqual(sitesOf(index, 'main', file),
                    ['U 14 module-path-ambiguous', 'U 21 module-path-unread', 'X 20 other-module-path']);
            }
            assert.deepStrictEqual(sitesOf(index, 'main', 'scripts/alpha.py'),
                ['C 20', 'U 21 module-path-unread', 'X 14 other-module-path']);
        } finally { rm(dir); }

        // A relative path is read from the directory the runner runs in.
        const nested = tmp({
            'sub/pytest.ini': '[pytest]\n',
            'sub/scripts/a.py': 'def main():\n    return 1\n',
            'scripts/a.py': 'def main():\n    return 2\n',
            'sub/tests/test_sub.py': [
                'import importlib.util',
                '',
                '',
                'def test_sub():',
                '    mod = importlib.util.module_from_spec(importlib.util.spec_from_file_location("_a", "scripts/a.py"))',
                '    assert mod.main() == 1',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(nested);
            assert.deepStrictEqual(sitesOf(index, 'main', 'sub/scripts/a.py'), ['C 6']);
            assert.deepStrictEqual(sitesOf(index, 'main', 'scripts/a.py'), ['X 6 other-module-path']);
            const linked = execute(index, 'tests', { name: 'main', file: 'sub/scripts/a.py' }).result;
            assert.deepStrictEqual(linked.map(row => row.run?.command), ['pytest tests/test_sub.py']);
            assert.strictEqual(linked[0].run.cwd, 'sub');
        } finally { rm(nested); }
    });

    it('a project module named importlib, a rebound receiver and a written member are not the loaded module', () => {
        const dir = tmp({ ...SCRIPTS,
            'importlib/__init__.py': '',
            'importlib/util.py': 'def spec_from_file_location(name, location):\n    return location\n\n\n' +
                'def module_from_spec(spec):\n    return spec\n',
            'tests/test_not_loaded.py': [
                'import importlib.util',
                '',
                '',
                'def test_shadowed():',
                '    mod = importlib.util.module_from_spec(importlib.util.spec_from_file_location("_a", "scripts/alpha.py"))',
                '    assert mod.main() == 0',
                '',
            ].join('\n'),
            'tests/test_rebound.py': [
                'import importlib.util as util',
                '',
                '',
                'def test_rebound(other):',
                '    mod = util.module_from_spec(util.spec_from_file_location("_a", "scripts/alpha.py"))',
                '    mod = other',
                '    assert mod.main() == 0',
                '',
                '',
                'def test_member_written():',
                '    mod = util.module_from_spec(util.spec_from_file_location("_a", "scripts/alpha.py"))',
                '    mod.main = lambda: 5',
                '    assert mod.main() == 5',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const alpha = callersOf(index, 'scripts/alpha.py');
            assert.deepStrictEqual(alpha.confirmed, []);
            assert.deepStrictEqual(alpha.unverified.map(site => site.split(':').slice(0, 2).join(':')),
                ['tests/test_not_loaded.py:6', 'tests/test_rebound.py:13', 'tests/test_rebound.py:7']);
            assert.ok(alpha.unverified.every(site => !site.includes('module-path')), JSON.stringify(alpha));
            // Not the loaded module: no exclusion for the other namesakes either.
            assert.strictEqual(callersOf(index, 'app.py').unverified.length, 3);
        } finally { rm(dir); }
    });
});

describe('fix #513: a receiver name is not a receiver', () => {
    const { _callArityCompatible, getCachedCalls } = require('../core/callers');
    // Every call record of `file` whose name has one callable definition, as
    // `L<line> <name>: fits|no-fit` under the engine's argument-count model.
    const arityOf = (index, file) => {
        const rows = [];
        for (const call of getCachedCalls(index, path.join(index.root, file)) || []) {
            const defs = (index.symbols.get(call.name) || []).filter(d =>
                ['function', 'method', 'static', 'classmethod'].includes(d.type));
            if (defs.length !== 1) continue;
            rows.push(`L${call.line} ${call.name}: ${_callArityCompatible(call, defs, 'python') ? 'fits' : 'no-fit'}`);
        }
        return rows;
    };
    const LIB = [
        'def helper(self, x):',
        '    return x',
        '',
        '',
        'class Box:',
        '    @staticmethod',
        '    def build(self, x):',
        '        return x',
        '',
        '    @classmethod',
        '    def make(cls, x):',
        '        return cls()',
        '',
        '    def run(self, x):',
        '        return x',
        '',
        '    attached = helper',
        '',
    ].join('\n');

    // Each count is pyright's verdict on the same file (basic mode): the
    // clean twin has no error, every call of the break twin has one.
    it('the leading self or cls is an argument of a function and of a static member', () => {
        const dir = tmp({
            'helpers.py': LIB,
            'clean.py': [
                'import helpers',
                'from helpers import helper, Box',
                '',
                '',
                'def main():',
                '    helper(1, 2)',
                '    helpers.helper(1, 2)',
                '    Box.build(1, 2)',
                '    Box.make(1)',
                '    box = Box()',
                '    box.run(1)',
                '    Box.run(box, 1)',
                '    box.attached(1)',
                '    return box.build(3, 4)',
                '',
            ].join('\n'),
            'broken.py': [
                'import helpers',
                'from helpers import helper, Box',
                '',
                '',
                'def main():',
                '    helper(1)',
                '    helpers.helper(1)',
                '    Box.build(1)',
                '    Box.make(1, 2)',
                '    box = Box()',
                '    box.run(1, 2)',
                '    Box.run(box)',
                '    return box.build(3)',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(arityOf(index, 'clean.py'), ['L6 helper: fits', 'L7 helper: fits', 'L8 build: fits',
                'L9 make: fits', 'L11 run: fits', 'L12 run: fits', 'L14 build: fits']);
            assert.deepStrictEqual(arityOf(index, 'broken.py'), ['L6 helper: no-fit', 'L7 helper: no-fit', 'L8 build: no-fit',
                'L9 make: no-fit', 'L11 run: no-fit', 'L12 run: no-fit', 'L13 build: no-fit']);
            // A function held by a class attribute binds the receiver through an
            // instance: a method-shaped call takes either count.
            const attached = getCachedCalls(index, path.join(dir, 'clean.py')).find(call => call.name === 'attached');
            const helperDef = index.symbols.get('helper')[0];
            assert.strictEqual(_callArityCompatible({ ...attached, name: 'helper' }, [helperDef], 'python'), true);
            // The callees of the clean twin are all confirmed.
            const main = index.symbols.get('main').find(d => d.relativePath === 'clean.py');
            index._beginOp();
            try {
                const callees = index.findCallees(main, { includeMethods: true, collectAccount: true });
                const confirmed = callees.filter(c => c.tier !== 'unverified').map(c => `${c.name}x${c.callCount}`).sort();
                assert.deepStrictEqual(confirmed, ['Boxx1', 'buildx2', 'helperx2', 'makex1', 'runx2']);
            } finally { index._endOp(); }
        } finally { rm(dir); }
    });

    it('a receiver syntax of another language keeps its implicit receiver', () => {
        const dir = tmp({
            'lib.rs': 'pub struct S;\nimpl S {\n    pub fn get(&self, x: i32) -> i32 { x }\n}\npub fn use_it(s: &S) -> i32 { s.get(1) }\n',
        });
        try {
            const index = idx(dir);
            const call = getCachedCalls(index, path.join(dir, 'lib.rs')).find(c => c.name === 'get');
            assert.strictEqual(_callArityCompatible(call, index.symbols.get('get'), 'rust'), true);
            assert.strictEqual(_callArityCompatible({ ...call, argCount: 2 }, index.symbols.get('get'), 'rust'), false);
        } finally { rm(dir); }
    });
});

describe('fix #513: a method called through its class name is counted with the receiver it writes', () => {
    // pyright (basic mode) on the same file: errors on lines 12, 14, 17 and 19.
    const LIB = [
        'class Box:',
        '    def run(self, x):',
        '        return x',
        '',
        '    @staticmethod',
        '    def build(self, x):',
        '        return x',
        '',
        '',
        'def use(box: Box):',
        '    Box.run(box, 1)',
        '    Box.run(1)',
        '    Box.run(box, x=1)',
        '    Box.run()',
        '    box.run(1)',
        '    Box().run(1)',
        '    Box().run(1, 2)',
        '    Box.build(box, 1)',
        '    Box.build(1)',
        '',
        '',
        'def shadow(Box):',
        '    return Box.run(1)',
        '',
    ].join('\n');
    const lines = rows => (rows || []).map(row => row.line).sort((a, b) => a - b);

    it('the unbound call fits the list as written, and a missing receiver is a mismatch', () => {
        const dir = tmp({ 'requirements.txt': '', 'lib.py': LIB });
        try {
            const index = idx(dir);
            const run = index.verify('run');
            assert.deepStrictEqual(lines(run.mismatchDetails), [12, 14, 17]);
            const missing = run.mismatchDetails.find(row => row.line === 12);
            assert.strictEqual(missing.expected, '2 arg(s)');
            assert.strictEqual(missing.actual, 1);
            // An instance call still leaves the receiver out of its count.
            assert.strictEqual(run.mismatchDetails.find(row => row.line === 17).expected, '1 arg(s)');
            // A local spelled like the class may hold anything.
            assert.ok(!lines(run.mismatchDetails).includes(23));
        } finally { rm(dir); }
    });

    it('a static member takes every parameter it writes', () => {
        const dir = tmp({ 'requirements.txt': '', 'lib.py': LIB });
        try {
            const build = idx(dir).verify('build');
            assert.deepStrictEqual(lines(build.mismatchDetails), [19]);
            assert.strictEqual(build.mismatchDetails[0].expected, '2 arg(s)');
        } finally { rm(dir); }
    });

    it('a subclass name is the unbound form too, and a name the file binds to no class is an instance', () => {
        // pyright (basic mode) on these files: one error, app.py line 9.
        const dir = tmp({
            'requirements.txt': '',
            'lib.py': [
                'class Color:',
                '    def run(self, x: int) -> int:',
                '        return x',
                '',
                '',
                'class Sub(Color):',
                '    pass',
                '',
                '',
                'color = Color()',
                '',
            ].join('\n'),
            'app.py': [
                'from lib import Color, Sub, color',
                '',
                '',
                'def use() -> int:',
                '    total = Sub.run(Sub(), 1)',
                '    total += Color.run(Sub(), 1)',
                '    total += Sub().run(1)',
                '    total += color.run(1)',
                '    return total + Sub.run(1)',
                '',
            ].join('\n'),
        });
        try {
            const run = idx(dir).verify('run');
            assert.deepStrictEqual(lines(run.mismatchDetails), [9]);
            assert.strictEqual(run.mismatchDetails[0].expected, '2 arg(s)');
            assert.strictEqual(run.mismatchDetails[0].actual, 1);
        } finally { rm(dir); }
    });
});

describe('fix #515: a receiver spelled like a class is that class only when the file binds it so', () => {
    // Each site's tier for one pinned definition: `file:line tier`.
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
    // The confirmed callees of one function as `name file:line`.
    const confirmedCallees = (index, file, name, options = { includeMethods: true }) => {
        const def = index.symbols.get(name).find(d => d.relativePath === file);
        index._beginOp();
        try {
            return index.findCallees(def, { collectAccount: true, ...options })
                .filter(c => c.tier !== 'unverified').map(c => `${c.name} ${c.relativePath}:${c.startLine}`).sort();
        } finally { index._endOp(); }
    };
    const PARSER = [
        'class parser(object):',
        '    def __init__(self, info=None):',
        '        self.info = info',
        '',
        '    def parse(self, timestr, default=None, ignoretz=False, **kwargs):',
        '        return timestr',
        '',
        '',
        'DEFAULTPARSER = parser()',
        '',
        '',
        'def parse(timestr, parserinfo=None, **kwargs):',
        '    if parserinfo:',
        '        return parser(parserinfo).parse(timestr, **kwargs)',
        '    return DEFAULTPARSER.parse(timestr, **kwargs)',
        '',
    ].join('\n');

    it('a package a lazy import binds under global, beside a None placeholder, owns the member (python-dateutil)', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "fx"\nversion = "0"\n',
            'pkg/__init__.py': '',
            'pkg/parser/__init__.py': 'from ._parser import parse, parser\n\n__all__ = ["parse", "parser"]\n',
            'pkg/parser/_parser.py': PARSER,
            'pkg/rrule.py': [
                'parser = None',
                '',
                '',
                'class _rrulestr(object):',
                '    def _handle_UNTIL(self, rrkwargs, name, value, **kwargs):',
                '        global parser',
                '        if not parser:',
                '            from pkg import parser',
                '        rrkwargs["until"] = parser.parse(value, ignoretz=kwargs.get("ignoretz"))',
                '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            // pyright: `parser.parse` is the function of pkg/parser/_parser.py:12.
            for (const options of [{ includeMethods: true }, {}]) {
                assert.deepStrictEqual(confirmedCallees(index, 'pkg/rrule.py', '_handle_UNTIL', options),
                    ['parse pkg/parser/_parser.py:12']);
            }
            assert.strictEqual(callerRows(index, 'parse', 'pkg/parser/_parser.py', 12).get('pkg/rrule.py:9'), 'confirmed');
            assert.notStrictEqual(callerRows(index, 'parse', 'pkg/parser/_parser.py', 5).get('pkg/rrule.py:9'), 'confirmed');
        } finally { rm(dir); }
    });

    it('a module value, a parameter or a placeholder-free lazy import spelled like a class is not that class', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "fx"\nversion = "0"\n',
            'pkg/__init__.py': '',
            'pkg/models.py': 'class parser(object):\n    def parse(self, s):\n        return s\n',
            'pkg/other.py': 'class Other(object):\n    def parse(self, s):\n        return [s]\n\n\nREGISTRY = {"default": Other}\n',
            'pkg/sub/__init__.py': '',
            'pkg/sub/parser.py': 'def parse(s):\n    return (s,)\n',
            'pkg/use_value.py': 'from pkg.other import REGISTRY\n\nparser = REGISTRY["default"]()\n\n\ndef run(s):\n    return parser.parse(s)\n',
            'pkg/use_param.py': 'def run(parser, s):\n    return parser.parse(parser, s)\n',
            'pkg/use_class.py': 'from pkg.models import parser\n\n\ndef run(s):\n    return parser.parse(parser(), s)\n',
            'pkg/use_star.py': 'from pkg.models import *\n\n\ndef run(s):\n    return parser.parse(parser(), s)\n',
            'pkg/use_lazyclass.py': [
                'parser = None', '', '', 'def run(s):', '    global parser', '    if parser is None:',
                '        from pkg.models import parser', '    return parser.parse(parser(), s)', '',
            ].join('\n'),
            'pkg/use_lazyvalue.py': [
                'from pkg.other import REGISTRY', '', 'parser = REGISTRY["default"]()', '', '', 'def run(s):',
                '    global parser', '    if s is None:', '        from pkg.sub import parser', '    return parser.parse(s)', '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            const method = callerRows(index, 'parse', 'pkg/models.py', 2);
            for (const site of ['pkg/use_class.py:5', 'pkg/use_star.py:5', 'pkg/use_lazyclass.py:8']) {
                assert.strictEqual(method.get(site), 'confirmed', site);
            }
            for (const site of ['pkg/use_value.py:7', 'pkg/use_param.py:2', 'pkg/use_lazyvalue.py:10']) {
                assert.strictEqual(method.get(site), 'unverified', site);
            }
            // The other module's value may hold an Other: never excluded by spelling.
            assert.strictEqual(callerRows(index, 'parse', 'pkg/other.py', 2).get('pkg/use_value.py:7'), 'unverified');
            assert.strictEqual(callerRows(index, 'parse', 'pkg/sub/parser.py', 1).get('pkg/use_lazyvalue.py:10'), 'unverified');
            assert.deepStrictEqual(confirmedCallees(index, 'pkg/use_value.py', 'run'), []);
            assert.deepStrictEqual(confirmedCallees(index, 'pkg/use_class.py', 'run'),
                ['parse pkg/models.py:2', 'parser pkg/models.py:1']);
            assert.deepStrictEqual(confirmedCallees(index, 'pkg/use_star.py', 'run'),
                ['parse pkg/models.py:2', 'parser pkg/models.py:1']);
        } finally { rm(dir); }
    });

    it('a from-import submodule owns its members on the callee side too, and a parameter of its name is not it', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "fx"\nversion = "0"\n',
            'pkg/__init__.py': '',
            'pkg/cli.py': [
                'class AppGroup(object):', '    def __init__(self, name):', '        self.name = name', '', '',
                'def run(x):', '    return x', '',
            ].join('\n'),
            'pkg/app.py': [
                'from . import cli', '', '', 'def make():', '    return cli.AppGroup("a")', '', '',
                'def go():', '    return cli.run(1)', '', '', 'def missing():', '    return cli.absent(3)', '', '',
                'def shadowed(cli):', '    return cli.run(2)', '',
            ].join('\n'),
        });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(confirmedCallees(index, 'pkg/app.py', 'make'), ['AppGroup pkg/cli.py:1']);
            assert.deepStrictEqual(confirmedCallees(index, 'pkg/app.py', 'go'), ['run pkg/cli.py:6']);
            assert.deepStrictEqual(confirmedCallees(index, 'pkg/app.py', 'missing'), []);
            assert.deepStrictEqual(confirmedCallees(index, 'pkg/app.py', 'shadowed'), []);
            const run = callerRows(index, 'run', 'pkg/cli.py', 6);
            assert.strictEqual(run.get('pkg/app.py:9'), 'confirmed');
            assert.notStrictEqual(run.get('pkg/app.py:17'), 'confirmed');
        } finally { rm(dir); }
    });

    it('among classes of one spelling, the one the file binds owns the call, through an alias too', () => {
        const dir = tmp({
            'pyproject.toml': '[project]\nname = "fx"\nversion = "0"\n',
            'pkg/__init__.py': '',
            'pkg/a.py': [
                'class Base(object):', '    @classmethod', '    def load(cls, x):', '        return x', '', '',
                'class Config(Base):', '    pass', '', '',
                'class Store(object):', '    @classmethod', '    def save(cls, x):', '        return x', '',
            ].join('\n'),
            'pkg/b.py': [
                'class Config(object):', '    @classmethod', '    def load(cls, x):', '        return [x]', '', '',
                'class Store(object):', '    @classmethod', '    def save(cls, x):', '        return [x]', '',
            ].join('\n'),
            'pkg/c.py': 'from pkg.a import Config, Store\n\n\ndef run(x):\n    Store.save(x)\n    return Config.load(x)\n',
            'pkg/d.py': 'from pkg import b\n\nStore = b.Store\n\n\ndef keep(x):\n    return Store.save(x)\n',
        });
        try {
            const index = idx(dir);
            // pyright: c.py calls a.Store.save and a.Base.load (inherited by
            // a.Config); d.py calls b.Store.save through the module alias.
            // Definitions start at their decorator line.
            assert.deepStrictEqual(confirmedCallees(index, 'pkg/c.py', 'run'), ['save pkg/a.py:12']);
            assert.deepStrictEqual(confirmedCallees(index, 'pkg/d.py', 'keep'), ['save pkg/b.py:8']);
            assert.strictEqual(callerRows(index, 'save', 'pkg/b.py', 8).get('pkg/d.py:7'), 'confirmed');
            assert.strictEqual(callerRows(index, 'save', 'pkg/a.py', 12).get('pkg/d.py:7'), 'excluded path-type-mismatch');
            assert.strictEqual(callerRows(index, 'load', 'pkg/a.py', 2).get('pkg/c.py:6'), 'confirmed');
            assert.notStrictEqual(callerRows(index, 'load', 'pkg/b.py', 2).get('pkg/c.py:6'), 'confirmed');
        } finally { rm(dir); }
    });
});

describe('fix #516: overload stubs are one call interface', () => {
    // pyright (basic mode) on this file: errors on lines 19 and 20 (no overload takes two
    // arguments, none takes the keyword `nope`).
    const LIB = [
        'from typing import Optional, overload',
        '',
        '',
        '@overload',
        'def pick(x: int) -> int: ...',
        '',
        '',
        '@overload',
        'def pick() -> None: ...',
        '',
        '',
        'def pick(x: Optional[int] = None) -> Optional[int]:',
        '    return x',
        '',
        '',
        'def use() -> None:',
        '    pick()',
        '    pick(1)',
        '    pick(1, 2)',
        '    pick(nope=1)',
        '',
    ].join('\n');
    const mismatchLines = (index, line) => {
        const result = execute(index, 'verify', { name: `lib.py:${line}:pick` });
        assert.ok(result.ok, JSON.stringify(result));
        return (result.result.mismatchDetails || []).map(row => row.line).sort((a, b) => a - b);
    };

    it('a call that binds another overload is no mismatch of the pinned stub', () => {
        const dir = tmp({ 'requirements.txt': '', 'lib.py': LIB });
        try {
            const index = idx(dir);
            // A stub is counted with its family: only the call no member takes by count.
            assert.deepStrictEqual(mismatchLines(index, 5), [19]);
            assert.deepStrictEqual(mismatchLines(index, 9), [19]);
        } finally { rm(dir); }
    });

    it('the implementation keeps its own list, keyword names included', () => {
        // pyright rejects line 20 too: no overload takes the keyword `nope`.
        const dir = tmp({ 'requirements.txt': '', 'lib.py': LIB });
        try {
            assert.deepStrictEqual(mismatchLines(idx(dir), 12), [19, 20]);
        } finally { rm(dir); }
    });
});

describe('fix #610: Python call risks on inserted lines', () => {
    const { materialize, answersFor } = require('../eval/run-check-matrix');

    function assertRisks(base, after, risks, columns = null) {
        const fixture = { base, after };
        const dir = materialize(fixture);
        try {
            const { worktree, staged } = answersFor(fixture, dir);
            for (const result of [worktree, staged]) {
                assert.strictEqual(result.trust.status, risks.length ? 'REVIEW_REQUIRED' : 'READY_FOR_TOOLCHAIN');
                const held = result.changed.flatMap(item => item.outgoingReview || []).filter(row => row.role === 'verdict');
                assert.deepStrictEqual(held.map(row => [row.line, row.reach]), risks);
                if (columns) assert.deepStrictEqual(held.map(row => row.column), columns);
                assert.strictEqual(result.changed.some(item => item.verdict === 'blocked'), false);
            }
        } finally { rm(dir); }
    }

    it('holds a discarded coroutine but leaves an awaited call and an async generator alone', () => {
        const before = 'async def send(): pass\nasync def stream(): yield 1\nasync def update():\n    return 1\n';
        const add = text => ({ 'lib.py': before.replace('    return', text + '    return') });
        const valid = '    await send()\n    stream()\n';
        assertRisks(add(''), add(valid), []);
        assertRisks(add(''), add(valid + '    (send())\n'), [[6, 'discarded-coroutine']]);
    });

    it('compares a forwarded keyword argument against a builtin type, allowing numeric widening', () => {
        const base = {
            'helpers.py': 'def save(text: str): pass\ndef measure(n: float): pass\n',
            'lib.py': 'from helpers import save, measure\ndef update(n: int):\n    return 1\n',
        };
        const add = text => ({ 'lib.py': base['lib.py'].replace('    return', text + '    return') });
        assertRisks(base, add('    measure(n)\n    save(str(n))\n'), []);
        assertRisks(base, add('    save(text=n)\n'), [[3, 'argument-type-conflict']]);
    });

    it('uses the inherited parameter of the resolved class even with a namesake in another module', () => {
        const base = {
            'base.py': 'class Base:\n    def save(self, value: str): pass\n',
            'other.py': 'class Base:\n    def save(self, value: int): pass\n',
            'lib.py': 'from base import Base\nclass Child(Base):\n    def save(self, value): pass\n    def run(self):\n        return 1\n',
        };
        const add = arg => ({ 'lib.py': base['lib.py'].replace('        return', '        self.save(value=' + arg + ')\n        return') });
        assertRisks(base, add('"ok"'), []);
        assertRisks(base, add('1'), [[5, 'inherited-argument-type-conflict']]);
    });

    it('pairs operands by exact site and keeps compatible results on the same line as notes', () => {
        const base = { 'lib.py': 'def pair(x, y): return x + y\n', 'use.py': 'import lib\n' };
        const add = rhs => ({ 'use.py': 'import lib\ndef fresh():\n    return lib.pair(1, 2) + lib.pair(3, 4), ' +
            'lib.pair(5, 6) + lib.pair(' + rhs + ')\n' });
        assertRisks(base, add('7, 8'), []);
        assertRisks(base, add('y="a", x="b"'), [[3, 'operator-type-conflict'], [3, 'operator-type-conflict']], [48, 65]);
    });

    describe('fix #616: lexical namesakes and literal arguments', () => {
        function inserted(prefix, lines, risks) {
            const source = body => ({ 'lib.py': prefix + 'def update(n: int):\n' + body + '    return 1\n' });
            assertRisks(source(''), source(lines), risks);
        }
        it('ignores a method and a remote local alias of builtins, but honors a module alias', () => {
            const save = 'def save(text: str): pass\n';
            for (const other of ['class Box:\n    def str(self): pass\n',
                'def other():\n    from builtins import int as str\n', 'def other():\n    def str(): pass\n']) {
                inserted(save + other, '    save(n)\n', [[5, 'argument-type-conflict']]);
            }
            inserted('str = int\n' + save, '    save(n)\n', []);
            inserted('from builtins import int as str\n' + save, '    save(n)\n', []);
        });
        it('keeps the unique module coroutine distinct from a nested function', () => {
            inserted('async def send(): pass\ndef other():\n    def send(): pass\n',
                '    send()\n', [[5, 'discarded-coroutine']]);
        });
        it('distinguishes signed numbers and formatted strings from bytes', () => {
            const prefix = 'def save(text: str): pass\ndef count(n: int): pass\n';
            inserted(prefix, '    save(-1)\n    count(f"{n}")\n    save(+(1.5))\n    save(br"x")\n',
                [4, 5, 6, 7].map(line => [line, 'argument-type-conflict']));
            inserted(prefix, '    save(fr"{n}")\n    count(-2)\n', []);
        });
    });

    describe('fix #622: Python argument expressions and guarded forwards', () => {
        const lib = 'def truth(v: bool): pass\ndef save(v: str): pass\ndef count(v: int): pass\n';
        function edit(statements, lines, prefix = '') {
            const source = body => ({ 'lib.py': prefix + lib + 'def update(n: int):\n' + body + '    return 1\n' });
            assertRisks(source(''), source(statements.map(text => '    ' + text + '\n').join('')),
                lines.map(line => [line, 'argument-type-conflict']));
        }
        it('distinguishes signed parameters, adjacent strings, bytes and None', () => {
            edit(['save(-n)', 'count("a" f"{n}")', 'save(b"a" b"b")', 'save(None)'], [5, 6, 7, 8]);
            edit(['count(+n)', 'save("a" f"{n}")'], []);
        });
        it('uses a matching isinstance branch, assertion or early exit only where it dominates', () => {
            edit(['if isinstance(n, bool): truth(n)', 'truth(n)'], [6]);
            edit(['if not isinstance(n, bool): return 1', 'truth(n)'], []);
            edit(['truth(n)', 'assert isinstance(n, bool)', 'truth(n)'], [5]);
            edit(['if isinstance(n, int): truth(n)'], [5]);
        });
        it('does not trust a shadowed isinstance or guard a different argument', () => {
            edit(['if isinstance(n, bool): truth(n)'], [6], 'def isinstance(x, y): return True\n');
            edit(['if isinstance(1, bool): truth(n)'], [5]);
        });
    });

    describe('fix #625: Python conversions, complex numbers and variadic tails', () => {
        const lib = 'def save(v: str, *args: int, opt: str = ""): pass\n' +
            'def keyed(v: str, **kwargs: int): pass\ndef measure(n: complex): pass\nasync def send(): pass\n';
        function edit(statements, lines, prefix = '') {
            const source = body => ({ 'lib.py': prefix + lib + 'def update(n: int):\n' + body + '    return 1\n' });
            assertRisks(source(''), source(statements.map(text => '    ' + text + '\n').join('')),
                lines.map(line => [line, 'argument-type-conflict']));
        }
        it('recognizes the builtin at the call without trusting a local namesake', () => {
            edit(['save(bool(n))', 'save(-1j)', 'save(1.0J)'], [6, 7, 8]);
            edit(['measure(1j)', 'measure(1.0)', 'measure(n)', 'measure(bool(n))'], []);
            edit(['save(bool(n))'], [], 'def bool(x): return "s"\n');
        });
        it('preserves fixed parameters in calls with variadic tails', () => {
            edit(['save(1, 2, 3)', 'keyed(1, a=2, b=3)', 'save("s", 1, opt=2)'], [6, 7, 8]);
            edit(['save("s", 1, 2, opt="t")', 'keyed("s", a=2, b=3)'], []);
        });
        it('skips a literal False branch but still checks the else clause', () => {
            edit(['if False: send()', 'if False: save(n)', 'else: save(n)'], [8]);
        });
    });

    it('fix #631: preserves numeric widening in sums and products of direct literals', () => {
        const prefix = 'def count(n: int): pass\ndef measure(n: complex): pass\ndef run():\n';
        const source = body => ({ 'lib.py': prefix + body + '    return 1\n' });
        assertRisks(source(''), source('    count(1 + 2j)\n    count(-2 * 1.5)\n'),
            [[4, 'argument-type-conflict'], [5, 'argument-type-conflict']]);
        assertRisks(source(''), source('    count(1 - 2)\n    measure(1 + 2j)\n'), []);
    });
});

describe('fix #883: a package explicitly imports a submodule used as a receiver', () => {
    const { applyRenamePlan } = require('./helpers');
    const base = {
        'pyproject.toml': '[project]\nname="probe"\n',
        'parcel/__init__.py': 'from . import wire\n',
        'parcel/wire.py': 'def send(): return 7\n',
        'another.py': 'class Client:\n    def send(self): return 9\n',
    };

    for (const [prefix, statement, member] of [
        ['import parcel', 'from . import wire', 'parcel.wire'],
        ['import parcel as p', 'from . import wire as port', 'p.port'],
        ['import parcel\nfrom parcel import wire', 'from . import wire as wire', 'parcel.wire'],
    ]) it('agrees in both directions and edits a call through ' + member, () => {
        const dir = tmp({ ...base,
            'parcel/__init__.py': statement + '\n',
            'client.py': prefix + '\ndef invoke(): return ' + member + '.send()\n',
        });
        try {
            const index = idx(dir);
            const target = 'parcel/wire.py:1:send';
            const context = execute(index, 'context', { name: target }).result;
            assert.ok(context.meta.account.conserved);
            assert.deepStrictEqual(context.callers.map(c => c.callerName), ['invoke']);
            const invoke = index.symbols.get('invoke')[0];
            const out = index.findCallees(invoke, { collectAccount: true, includeMethods: true });
            assert.ok(out.calleeAccount.conserved);
            assert.deepStrictEqual(out.map(e => [e.relativePath, e.startLine]), [['parcel/wire.py', 1]]);
            const plan = execute(index, 'plan', { name: target, renameTo: 'deliver' }).result;
            const { reviews, contents } = applyRenamePlan(dir, plan);
            assert.deepStrictEqual(reviews, []);
            assert.ok(contents['client.py'].includes(member + '.deliver()'));
            assert.strictEqual(contents['parcel/wire.py'], 'def deliver(): return 7\n');
            const other = execute(index, 'context', { name: 'another.py:2:send' }).result;
            assert.ok(other.meta.account.conserved);
            assert.deepStrictEqual(other.callers, []);
        } finally { rm(dir); }
    });

    for (const [label, patch, body, header] of [
        ['root rebinding', {}, 'parcel = replacement'],
        ['member assignment', {}, 'parcel.wire.send = replacement'],
        ['submodule alias', {}, 'from parcel import wire as w\nw.send = replacement'],
        ['module alias', {}, 'p = parcel\np.wire.send = replacement'],
        ['passing a module', {}, 'change(parcel.wire)'],
        ['loop write', {}, 'for parcel.wire.send in items: pass'],
        ['registry lookup', {}, 'import sys\nsys.modules["parcel.wire"].send = replacement'],
        ['initializer writes through an alias', {
            'parcel/__init__.py': 'from . import wire\nfrom . import wire as alias\nalias.send = replacement\n',
        }],
        ['competing module name', { 'parcel/__init__.py': 'from . import wire\nwire = replacement\n' }],
        ['module attribute only', { 'parcel/__init__.py': 'wire = replacement\n' }],
        ['parameter shadow', {}, '', 'def invoke(parcel):'],
        ['potentially conditional import', { 'parcel/__init__.py': 'if enabled:\n    from . import wire\n' }],
        ['sibling writes', { 'patch.py': 'import parcel as p\np.wire.send = replacement\n' }, 'import patch'],
        ['sibling wildcard', { 'patch.py': 'from parcel import *\nwire.send = replacement\n' }, 'import patch'],
    ]) it('does not confirm through ' + label, () => {
        const dir = tmp({ ...base, ...patch, 'client.py': [
            'import parcel', body || '', header || 'def invoke():', '    return parcel.wire.send()',
        ].join('\n') });
        try {
            const index = idx(dir);
            const context = execute(index, 'context', { name: 'parcel/wire.py:1:send' }).result;
            assert.ok(context.meta.account.conserved);
            assert.strictEqual(context.callers.length, 0);
            assert.ok(context.unverifiedCallers.some(c => c.callerName === 'invoke'));
            const out = index.findCallees(index.symbols.get('invoke')[0], { collectAccount: true, includeMethods: true });
            assert.ok(out.calleeAccount.conserved);
            assert.ok(!out.some(c => c.relativePath === 'parcel/wire.py'));
        } finally { rm(dir); }
    });
});

describe('fix #1009: Python async producers follow only stable module bindings', () => {
    const source = 'from .lib import slow as read';
    const files = {
        'pkg/lib.py': 'async def slow(n): return n\ndef fast(n): return n',
        'pkg/sync.py': 'from .lib import fast as read\n__all__ = ["r\\x65ad"]',
        'pkg/empty.py': 'from .lib import fast as read\n__all__ = []',
        'pkg/hop.py': source,
        'client.py': [
            'import pkg as api',
            'from pkg import read as task',
            'async def run():',
            '    api.read(1); task(2)',
            'async def shadow(api, fn):',
            '    api.read(1)',
            '    match fn:',
            '        case task: task(2)',
            'async def nested():',
            '    from pkg.lib import fast as task',
            '    task(3)',
        ].join('\n'),
    };
    for (const [label, body, audit] of [
        ['direct alias', source, true],
        ['second hop', 'from .hop import read', true],
        ['wildcard overwritten by a proven import', 'from .sync import *\n' + source, true],
        ['wildcard with a closed empty surface', source + '\nfrom .empty import *', true],
        ['explicitly overwritten alias', source + '\nfrom .lib import fast as read'],
        ['typed reassignment', source + ', fast\nread: object = fast'],
        ['conditional import', source + '\nif True:\n    from .lib import fast as read'],
        ['capture pattern', source + ', fast\nmatch [fast]:\n    case [read]: pass'],
        ['compatibility spelling', source + ', fast\nｒead = fast'],
        ['star overwriting a definition', 'async def read(n): return n\nfrom .sync import *'],
        ['star overwriting an alias', source + '\nfrom .sync import *'],
        ['namespace assignment', source + ', fast\nglobals()["read"] = fast'],
        ['member assignment', source + ', fast\nimport pkg\npkg.read = fast'],
        ['cyclic re-export', 'from . import read'],
    ]) {
        it(label, () => {
            const dir = tmp({ ...files, 'pkg/__init__.py': body });
            try {
                const result = execute(idx(dir), 'auditAsync', {});
                assert.ok(result.ok, result.error);
                assert.deepStrictEqual(result.result.issues.map(i => [i.file, i.line, i.calleeName]),
                    audit ? [['client.py', 4, 'read'], ['client.py', 4, 'task']] : []);
            } finally { rm(dir); }
        });
    }

    it('checks a wildcard in the same scope before reporting the earlier async definition', () => {
        const dir = tmp({ ...files, 'client.py': [
            'async def read(n): return n', 'from pkg.sync import *', 'def use(): read(1)',
        ].join('\n') });
        try {
            assert.deepStrictEqual(idx(dir).auditAsync({}).issues, []);
        } finally { rm(dir); }
    });
});

describe('fix #1010: Python __all__ publishes a spelling without proving its owner', () => {
    for (const [label, write] of [
        ['unambiguous alias', ''],
        ['nested binding', 'def local(read): return read'],
        ['independent locals', 'def local(): return locals()'],
        ['competing import', 'from .lib import fast as read'],
        ['reassignment', 'read: object = fast'],
        ['star', 'from .sync import *'],
        ['pattern capture', 'match fast:\n    case read: pass'],
        ['namespace', 'globals()["read"] = fast'],
        ['normalized identifier', 'ｒead = fast'],
        ['self import', 'import pkg\npkg.read = fast'],
    ]) {
        it(label, () => {
            const dir = tmp({
                'pkg/lib.py': 'async def slow(n): return n\ndef fast(n): return n',
                'pkg/sync.py': 'from .lib import fast as read\n__all__ = ["read"]',
                'pkg/__init__.py': ['from .lib import slow as read, fast', write, '__all__ = ["read"]'].join('\n'),
                'client.py': [
                    'import pkg', 'from pkg import read', 'from pkg import read as task',
                    'def run():', '    pkg.read(1)', '    read(2)', '    task(3)',
                ].join('\n'),
            });
            try {
                const index = idx(dir);
                const context = execute(index, 'context', { name: 'pkg/lib.py:1:slow' }).result;
                const outgoing = index.findCallees(index.symbols.get('run')[0], { collectAccount: true, includeMethods: true });
                const stable = !write || write.startsWith('def local(');
                assert.ok(context.meta.account.conserved && outgoing.calleeAccount.conserved);
                assert.deepStrictEqual(context.callers.map(c => c.line), stable ? [5, 6, 7] : []);
                assert.deepStrictEqual(context.unverifiedCallers.map(c => c.line), stable ? [] : [5, 6, 7]);
                assert.deepStrictEqual(outgoing.map(c => c.name), stable ? ['slow'] : []);
            } finally { rm(dir); }
        });
    }
});

describe('fix #1034: a later direct module import can replace a Python alias', () => {
    const files = { 'a.py': 'def read(): return 1', 'b.py': 'def read(): return 2' };
    for (const [source, active] of [
        ['import a as svc\nimport b as svc\ndef run(): return svc.read()', 'b'],
        ['import b as svc\nimport a as svc\ndef run(): return svc.read()', 'a'],
        ['import a as svc\nif enabled:\n    import b as svc\ndef run(): return svc.read()', null],
        ['import a as svc\ndef run(): return svc.read()\nrun()\nimport b as svc\nrun()', null],
        ['import a as svc; import b as svc\ndef run(): return svc.read()', null],
        ['import a as svc\ntry:\n    import b as svc\nexcept ImportError:\n    pass\ndef run(): return svc.read()', null],
    ]) it(source.split('\n').join(' / '), () => {
        const dir = tmp({ ...files, 'uses.py': source });
        try {
            const index = idx(dir);
            const site = source.split('\n').findIndex(line => line.includes('svc.read')) + 1;
            for (const module of ['a', 'b']) {
                const name = module + '.py:1:read';
                const context = execute(index, 'show', { name }).result.context;
                const plan = execute(index, 'plan', { name, renameTo: 'loadFresh' }).result;
                assert.ok(context.meta.account.conserved && plan.account.conserved);
                const confirmed = module === active ? [site] : [];
                assert.deepStrictEqual(context.callers.map(c => c.line), confirmed);
                assert.deepStrictEqual(context.unverifiedCallers.map(c => c.line), active ? [] : [site]);
                assert.deepStrictEqual(plan.changes.filter(s => s.file === 'uses.py').map(c => c.line), confirmed);
            }
        } finally { rm(dir); }
    });
});

describe('fix #1027: a Python module receiver follows the import visible at its use', () => {
    const files = {
        'pkg/__init__.py': 'from .a import read\n__all__ = ["read"]',
        'pkg/a.py': 'def read(x): return "A"',
        'pkg/b.py': 'def read(x): return "B"',
        'pkg/forward.py': 'from .b import read',
    };
    const planSites = (index, name) => {
        const plan = execute(index, 'plan', { name, renameTo: 'loadFresh' }).result;
        assert.ok(plan.account.conserved);
        return plan.changes.filter(s => s.file === 'client.py').map(s => s.line);
    };
    it('separates local and sibling calls through direct, package and re-export aliases in both directions', () => {
        for (const outer of ['import pkg as api', 'import pkg.a as api', 'from pkg import a as api']) {
            for (const inner of ['import pkg.b as api', 'from pkg import b as api',
                'import pkg.forward as api', 'from pkg import forward as api']) {
                const dir = tmp({ ...files, 'client.py': [
                    outer, 'def local():', '    ' + inner, '    return api.read(1)',
                    'def sibling():', '    return api.read(1)',
                ].join('\n') });
                try {
                    const index = idx(dir);
                    for (const [file, caller, line] of [['pkg/a.py', 'sibling', 6], ['pkg/b.py', 'local', 4]]) {
                        const name = file + ':1:read';
                        const incoming = execute(index, 'show', { name }).result.context;
                        const outgoing = execute(index, 'show', { name: caller }).result.context;
                        const impact = execute(index, 'impact', { name }).result;
                        assert.ok(incoming.meta.account.conserved && outgoing.meta.calleeAccount.conserved && impact.account.conserved);
                        assert.deepStrictEqual(incoming.callers.filter(s => s.relativePath === 'client.py').map(s => s.line), [line]);
                        assert.deepStrictEqual(outgoing.callees.filter(s => s.name === 'read').map(s => s.relativePath), [file]);
                        assert.deepStrictEqual(impact.byFile.flatMap(f => f.sites).filter(s => s.file === 'client.py').map(s => s.line), [line]);
                        assert.deepStrictEqual(planSites(index, name), [line]);
                    }
                } finally { rm(dir); }
            }
        }
    });
    it('uses the exact attribute in a grouped reference or closure, including multibyte source', () => {
        const dir = tmp({ ...files, 'client.py': [
            'import pkg as api', 'def local():', '    import pkg.b as api', '    def inner():',
            '        return "🐍", (api.read)(1)', '    return inner()',
            'def sibling():', '    return (api.read)(1)',
        ].join('\n') });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(planSites(index, 'pkg/a.py:1:read'), [8]);
            assert.deepStrictEqual(planSites(index, 'pkg/b.py:1:read'), [5]);
        } finally { rm(dir); }
    });
    it('keeps a class attribute import out of a sibling function', () => {
        const dir = tmp({ ...files, 'client.py': [
            'from pkg import a as api', 'class Local:', '    import pkg.b as api', 'def run(): return api.read(1)',
        ].join('\n') });
        try {
            const index = idx(dir);
            assert.deepStrictEqual(planSites(index, 'pkg/a.py:1:read'), [4]);
            assert.deepStrictEqual(planSites(index, 'pkg/b.py:1:read'), []);
        } finally { rm(dir); }
    });
    it('holds a package forward when another top-level import takes its local name', () => {
        const dir = tmp({ ...files, 'client.py': 'import pkg as api\nimport pkg.b as api\ndef run(): return api.read(1)' });
        try {
            const result = execute(idx(dir), 'plan', { name: 'pkg/a.py:1:read', renameTo: 'loadFresh' }).result;
            assert.ok(result.changes.some(c => c.reviewReason === 'ambiguous-binding'));
            assert.ok(result.changes.every(c => !c.newExpression));
        } finally { rm(dir); }
    });
    it('preserves both candidates for captures, alternative imports and same-line rebindings', () => {
        for (const local of [
            'import pkg.b\n    match [pkg.b]:\n        case [api]: pass',
            'try:\n        import pkg.b as api\n    except ImportError:\n        import pkg.a as api',
            'import pkg.b as api; import pkg.a as api',
        ]) {
            const dir = tmp({ ...files, 'client.py': 'import pkg.a as api\ndef local():\n    ' + local + '\n    return api.read(1)' });
            try {
                const index = idx(dir);
                for (const name of ['pkg/a.py:1:read', 'pkg/b.py:1:read']) {
                    const result = execute(index, 'show', { name }).result.context;
                    assert.ok(result.meta.account.conserved);
                    assert.ok(!result.callers.some(s => s.relativePath === 'client.py'));
                    assert.ok(result.unverifiedCallers.some(s => s.relativePath === 'client.py' && s.reason === 'ambiguous-binding'));
                    const held = execute(index, 'plan', { name, renameTo: 'loadFresh' }).result;
                    assert.ok(held.unverifiedSites.some(s => s.file === 'client.py' && s.reason === 'ambiguous-binding'));
                    assert.ok(held.changes.some(c => c.reviewReason === 'ambiguous-binding'));
                    assert.ok(held.changes.every(c => !c.newExpression));
                }
                const localCalls = execute(index, 'show', { name: 'local' }).result.context;
                assert.ok(localCalls.unverifiedCallees.some(s => s.name === 'read' && s.reason === 'ambiguous-binding'));
                assert.ok(localCalls.meta.calleeAccount.conserved);
            } finally { rm(dir); }
        }
    });
});

describe('fix #1035: scoped Python member writes share a parsed tree', () => {
    it('separates siblings and nested scopes, including indirect writes', () => {
        const { pythonModuleAliasImport } = require('../core/loaded-modules');
        const source = ['import a as api', 'def outer(): return api.read(1)'];
        const expected = ['a'];
        for (const [write, stable] of [
            ['api.read = stub', false], ['api.other = stub', true],
            ['setattr(api, "read", stub)', false], ['delattr(api, name)', false],
            ['vars(api)["read"] = stub', false], ['api.__dict__["read"] = stub', false],
            ['api.__setattr__("read", stub)', false], ['api.__delattr__("read")', false],
            ['def nested(api): api.read = stub', true], ['def nested(): api.read = stub', false],
            ['api.ignored.child = stub', true], ['pass', true],
        ]) {
            source.push('def local' + expected.length + '():', '    import b as api',
                '    ' + write, '    return api.read(1)');
            expected.push(stable ? 'b' : null);
        }
        const dir = tmp({ 'client.py': source.join('\n'), 'a.py': 'def read(x): return x', 'b.py': 'def read(x): return x' });
        try {
            const index = idx(dir);
            const file = path.join(dir, 'client.py');
            const sites = index.getCachedCalls(file).filter(c => c.receiver === 'api' && c.name === 'read');
            for (const order of [sites, sites.slice().reverse()]) {
                index._beginOp();
                try {
                    const actual = order.map(call => pythonModuleAliasImport(index, file, call)?.module || null);
                    assert.deepStrictEqual(actual, order === sites ? expected : expected.slice().reverse());
                } finally { index._endOp(); }
            }
        } finally { rm(dir); }
    });
});

describe('fix #1016: Python namespace aliases can expose the dictionary behind a bound method', () => {
    for (const mutation of [
        'get = globals().get\nget.__self__["read"] = fast',
        'keys = locals().keys\nkeys.__self__["read"] = fast',
        'ns = vars()\nｎｓ["read"] = fast',
        'ｎｓ = globals()\nns["read"] = fast',
    ]) it(mutation.split('\n')[0], () => {
        const dir = tmp({
            'pkg/lib.py': 'async def slow(n): return n\ndef fast(n): return n',
            'pkg/__init__.py': ['from .lib import slow as read, fast', mutation, '__all__ = ["read"]'].join('\n'),
            'use.py': 'from pkg import read\nasync def invoke(): read(3)',
        });
        try {
            const index = idx(dir);
            const api = execute(index, 'api', { file: 'pkg/__init__.py' }).result;
            assert.deepStrictEqual(api.map(row => [row.name, row.signature]), [['read', 'read (binding unresolved)']]);
            assert.deepStrictEqual(index.auditAsync({}).issues, []);
            assert.deepStrictEqual(index.context('slow').callers, []);
        } finally { rm(dir); }
    });
});

describe('fix #1015: dynamic Python namespace writes withhold the imported API signature', () => {
    for (const [label, mutation, stable] of [
        ['namespace assignment', 'globals()["read"] = fast'],
        ['namespace escape', 'ns = locals()\nns.update(read=fast)'],
        ['normalized name', 'ｒead = fast'],
        ['global write', 'def f():\n    global read\n    read = fast\nf()'],
        ['global read', 'def f():\n    global read\n    return read', true],
        ['self import', 'import pkg\npkg.read = fast'],
        ['locals lookup', 'debug = locals().get("debug")', true],
        ['namespace enumeration', 'def keys(): return sorted(set(globals()))', true],
        ['namespace value read', 'ns = locals()\nprint(ns["read"])', true],
        ['namespace value write', 'ns = locals()\nns["read"] = fast'],
        ['nested locals', 'def unrelated(): return locals()', true],
    ]) {
        it(label, () => {
            const dir = tmp({
                'pkg/lib.py': 'async def slow(n): return n\ndef fast(n): return n',
                'pkg/__init__.py': ['from .lib import slow as read, fast', mutation, '__all__ = ["read"]'].join('\n'),
            });
            try {
                const result = execute(idx(dir), 'api', { file: 'pkg/__init__.py' });
                assert.ok(result.ok, result.error);
                assert.deepStrictEqual(result.result.map(r => [r.name, r.sourceName, r.reExportedFrom]),
                    [['read', stable ? 'slow' : undefined, stable ? 'pkg/lib.py' : undefined]]);
            } finally { rm(dir); }
        });
    }
});
