/**
 * core/snapshot.js - Which tree does a diff's NEW side live in?
 *
 * A diff against the worktree is answered by the worktree's index. A staged
 * diff (`--staged`) describes the git index, and the worktree may hold
 * something else: a staged break with an unstaged repair must still be a
 * break, a staged repair with an unstaged break must not be one.
 *
 * The staged snapshot is the git index and nothing else. Source files,
 * `.gitignore` rules, `.ucn.json` and every manifest come from it. A file
 * that exists only in the worktree, tracked or not, ignored or not, is not
 * part of it and is not applied.
 *
 * The live index answers for the staged snapshot only when the worktree
 * provably holds the same thing:
 *   (a) no tracked path has an unstaged modification or deletion, and none
 *       is marked assume-unchanged or skip-worktree (for those git reports
 *       no difference whatever the worktree holds),
 *   (b) no untracked path exists that git does not ignore,
 *   (c) no ignored file exists that analysis reads as metadata
 *       (ANALYSIS_METADATA: the names every reader of a non-source file
 *       declares here), and the live index holds and searched no file git
 *       does not track.
 * When any of the three is false or cannot be established, the snapshot is
 * built: the git index is exported to a temporary directory and indexed
 * there, with the staged file list as the tracked inventory (a tracked file
 * that matches a .gitignore rule stays in). Every staged file is exported,
 * skip-worktree paths included, and a checked-out submodule at the commit
 * the index names. That index is never saved.
 *
 * When the export cannot be built the answer is that the check could not
 * run (`staged-snapshot-unavailable`), never an answer about the worktree.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { UcnError } = require('./errors');
const { withGitInput } = require('./git-input');

// Compare the source bytes UCN parses. Git's configured diff and textconv
// helpers are external programs and can present different content.
const SOURCE_DIFF_FLAGS = Object.freeze(['--no-ext-diff', '--no-textconv']);

// An argv element beginning with '-' is still an option to Git even when
// passed without a shell. Keep dashes inside branch names and revision syntax.
function assertGitBaseRef(base) {
    if (typeof base !== 'string' || base.startsWith('-') || !/^[a-zA-Z0-9._~/^@{}:-]+$/.test(base)) {
        throw new UcnError(`Invalid git ref format: ${base}`);
    }
}

// Files that are not source and that analysis reads: configuration, ignore
// rules, package and build manifests. A reader of a new one adds it here;
// test/check-staged.test.js fails when a file name of this kind appears in
// core/ or languages/ without being listed.
const CARGO_CONFIGS = ['config', 'config.toml'];
const ANALYSIS_METADATA = Object.freeze([
    '.ucn.json', '.gitignore',
    'package.json', 'tsconfig.json', 'jsconfig.json',
    'go.mod', 'go.work',
    'Cargo.toml', ...CARGO_CONFIGS,
    'pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'pytest.ini', 'tox.ini',
    'pom.xml', 'build.gradle', 'build.gradle.kts',
    'compile_commands.json', 'CMakeLists.txt', 'Makefile',
    'composer.json', 'Gemfile', 'Podfile', 'Cartfile', 'mix.exs', 'rebar.config',
    'Directory.Build.props', 'Directory.Build.targets',
    // Configuration of the test runners (core/test-units.js).
    'jest.config.js', 'jest.config.cjs', 'jest.config.mjs', 'jest.config.ts', 'jest.config.cts', 'jest.config.mts',
    'jest.config.json',
    'vitest.config.js', 'vitest.config.cjs', 'vitest.config.mjs', 'vitest.config.ts', 'vitest.config.cts',
    'vitest.config.mts', 'vite.config.js', 'vite.config.cjs', 'vite.config.mjs', 'vite.config.ts',
    'vite.config.cts', 'vite.config.mts', 'vitest.workspace.js', 'vitest.workspace.mjs', 'vitest.workspace.ts',
    'vitest.workspace.mts', 'vitest.workspace.json', 'vitest.projects.js', 'vitest.projects.ts',
    'vitest.projects.json',
    '.mocharc', '.mocharc.js', '.mocharc.cjs', '.mocharc.mjs', '.mocharc.json', '.mocharc.jsonc', '.mocharc.yaml',
    '.mocharc.yml',
    'conftest.py',
]);
// Project files named after the project.
const ANALYSIS_METADATA_SUFFIXES = Object.freeze(['.csproj', '.sln']);
const METADATA_NAMES = new Set(ANALYSIS_METADATA);

function isAnalysisMetadata(relativePath) {
    const parts = String(relativePath).split('/');
    const base = parts.pop();
    if (CARGO_CONFIGS.includes(base)) return parts.at(-1) === '.cargo';
    return METADATA_NAMES.has(base) || ANALYSIS_METADATA_SUFFIXES.some(suffix => base.endsWith(suffix));
}

function git(cwd, args, env = null) {
    return execFileSync('git', args, {
        cwd, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        ...(env && { env: { ...process.env, ...env } }),
    });
}

/**
 * Tracked paths under `root` that git has been told not to compare with
 * the worktree: assume-unchanged (`h`) and skip-worktree (`S`, `s`). For
 * these `git diff` reports nothing whatever the file holds, or whether it
 * exists, so a quiet diff says nothing about them.
 * If supplied, fill `tracked` from the same listing, including tracked
 * files matched by ignore rules. With an `untracked` array, include the
 * unignored additions in the same NUL-delimited inventory. Tags, never
 * the first character of a path, distinguish them from tracked files.
 * @returns {{path: string, skipWorktree: boolean}[]}
 */
function flaggedPaths(root, tracked = null, untracked = null, read = git) {
    const flagged = [];
    const args = ['ls-files', '-v', '-z'];
    if (untracked) args.push('--cached', '--others', '--exclude-standard');
    const records = read(root, [...args, '--', '.']).split('\0');
    if (records.pop() !== '') throw new Error('incomplete tracked file list');
    for (const record of records) {
        if (record.length < 3 || record[1] !== ' ') throw new Error('invalid tracked file entry');
        if (untracked && record[0] === '?') {
            untracked.push(record.slice(2));
            continue;
        }
        tracked?.add(record.slice(2));
        if (record[0] === 'H') continue;
        flagged.push({ path: record.slice(2), skipWorktree: record[0] === 'S' || record[0] === 's' });
    }
    return flagged;
}

/**
 * Does the worktree under `root` hold what the git index holds, as far as
 * analysis can tell? { same: true } or { same: false, why }. With the live
 * `index`, every file it holds or searched must be one git tracks: a file
 * git ignores by a rule the engine does not read (a global or
 * repository-local exclude) is in the live index and not in the git index.
 */
function worktreeMatchesIndex(root, index = null) {
    try {
        // A path git was told not to compare is one a quiet diff cannot
        // vouch for: the worktree may hold anything there, or nothing.
        const tracked = index ? new Set() : null;
        const untracked = [];
        const flagged = flaggedPaths(root, tracked, untracked);
        if (flagged.length > 0) {
            return { same: false, why: `${flagged[0].path} is marked assume-unchanged or skip-worktree: git does not compare it` };
        }
        try {
            // Submodules are compared whatever the configuration says to
            // ignore: the snapshot exports them at the staged commit.
            git(root, ['diff', ...SOURCE_DIFF_FLAGS, '--quiet', '--ignore-submodules=none', '--', '.']);
        } catch (error) {
            if (error.status === 1) return { same: false, why: 'tracked files have unstaged changes' };
            throw error;
        }
        if (untracked.length > 0) return { same: false, why: 'untracked files exist' };
        // Ignored files, with wholly ignored directories listed as one
        // entry: analysis does not walk into those either.
        const ignored = git(root, ['ls-files', '--others', '--ignored', '--exclude-standard',
            '--directory', '-z', '--', '.']).split('\0').filter(Boolean);
        const metadata = ignored.find(entry => !entry.endsWith('/') && isAnalysisMetadata(entry));
        if (metadata) return { same: false, why: `${metadata} is not in the git index` };
        if (index) {
            const relative = file => path.relative(index.root, file).split(path.sep).join('/');
            for (const file of index.files.keys()) {
                if (!tracked.has(relative(file))) return { same: false, why: `${relative(file)} is indexed and not in the git index` };
            }
            // The Rust proofs treat a .cargo directory as possible local
            // lint configuration. Ignored and empty directories are absent
            // from the export unless a tracked path creates them.
            if (index.cargoManifests) {
                const folders = new Set(['', ...index.cargoManifests.map(m => m.dir)]);
                const local = new Set();
                for (const folder of folders) {
                    const config = path.join(root, folder, '.cargo');
                    const stat = fs.lstatSync(config, { throwIfNoEntry: false });
                    if (!stat) continue;
                    local.add(relative(config));
                    // A tracked sibling preserves the directory on export,
                    // but not an ignored config inside it. Git may collapse
                    // ignored entries or spell them with different case.
                    if (!stat.isDirectory()) continue;
                    for (const name of CARGO_CONFIGS) {
                        const file = path.join(config, name);
                        if (!tracked.has(relative(file)) && fs.lstatSync(file, { throwIfNoEntry: false })) {
                            return { same: false, why: `${relative(file)} is not in the git index` };
                        }
                    }
                }
                if (local.size) {
                    for (const file of tracked) {
                        if (!file.includes('.cargo')) continue;
                        local.delete(file);
                        const at = file.indexOf('.cargo/');
                        if (at >= 0) local.delete(file.slice(0, at + 6));
                    }
                    if (local.size) return { same: false, why: 'local Cargo configuration is not in the git index' };
                }
            }
            // Source the engine searches as text or could not read
            // (core/source-universe.js): part of every answer too.
            const { universe } = require('./source-universe');
            const scope = universe(index);
            for (const entry of [...(scope.textOnly || []), ...(scope.opaque || [])]) {
                if (!entry.relativePath || entry.kind === 'directory') continue;
                if (!tracked.has(entry.relativePath)) {
                    return { same: false, why: `${entry.relativePath} is searched and not in the git index` };
                }
            }
        }
        return { same: true };
    } catch (_) {
        return { same: false, why: 'the worktree could not be compared with the git index' };
    }
}

function unavailable(detail, cause, reason = null) {
    const error = new UcnError(`staged-snapshot-unavailable: ${detail}`, cause ? { cause } : undefined);
    error.code = 'staged-snapshot-unavailable';
    // 'not-a-repository': there is no git index to describe at all.
    if (reason) error.reason = reason;
    return error;
}

/**
 * Write every file of the git index under `exportRoot`, whatever the
 * worktree holds: a path marked skip-worktree is staged like any other.
 * Git older than the option that says so gets the same through a private
 * copy of the index with the marks cleared; the repository's index is
 * never written.
 */
function exportIndex(gitRoot, exportRoot) {
    const prefix = `--prefix=${exportRoot}${path.sep}`;
    try {
        git(gitRoot, ['checkout-index', '--all', '--force', '--ignore-skip-worktree-bits', prefix]);
        return;
    } catch (error) {
        if (!/unknown option|usage:/i.test(String(error.stderr || error.message))) throw error;
    }
    // The index git itself would read: a hook runs with its own.
    const indexFile = path.resolve(gitRoot, process.env.GIT_INDEX_FILE ||
        git(gitRoot, ['rev-parse', '--git-path', 'index']).trim());
    const privateIndex = path.join(exportRoot, '..', `${path.basename(exportRoot)}.index`);
    try {
        fs.copyFileSync(indexFile, privateIndex);
        const env = { GIT_INDEX_FILE: privateIndex };
        const skipped = git(gitRoot, ['ls-files', '-v', '-z'], env).split('\0')
            .filter(record => record[0] === 'S' || record[0] === 's').map(record => record.slice(2));
        if (skipped.length > 0) {
            withGitInput(skipped.join('\0') + '\0', options =>
                execFileSync('git', ['update-index', '--no-skip-worktree', '-z', '--stdin'], {
                    ...options, cwd: gitRoot, env: { ...process.env, ...env },
                }));
        }
        git(gitRoot, ['checkout-index', '--all', '--force', prefix], env);
    } finally {
        fs.rmSync(privateIndex, { force: true });
    }
}

/** Read the tracked paths and gitlinks together, relative to the project.
 * Only the first tab separates metadata from a path; paths can themselves
 * contain tabs and newlines. A conflict has no single staged file to read.
 */
function stagedInventory(root) {
    const files = new Set();
    const gitlinks = [];
    const records = git(root, ['ls-files', '-s', '-z', '--', '.']).split('\0');
    if (records.pop() !== '') throw unavailable('incomplete staged file list');
    for (const record of records) {
        const entry = /^(100644|100755|120000|160000) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-3])\t(.+)$/s.exec(record);
        if (!entry || files.has(entry[4])) throw unavailable('invalid staged file entry');
        const [, mode, oid, stage, file] = entry;
        if (stage !== '0') throw unavailable(`unmerged path: ${file}`);
        files.add(file);
        if (mode === '160000') gitlinks.push([file, oid]);
    }
    return { files, gitlinks };
}

/**
 * Submodules of the staged tree: each is a commit the index names, not
 * files. One that is checked out here is exported at THAT commit (what
 * the commit being made will build against), and so are the submodules
 * that commit names, to any depth; one that is not checked out is absent
 * from the worktree's analysis too, and is named in a note.
 * @returns {{files: string[], notes: string[]}} files relative to the project
 */
function exportSubmodules(projectRoot, snapshotRoot, gitlinks) {
    const files = [];
    const notes = [];
    let archives = 0;
    // One submodule at the commit its parent names, then the submodules
    // that commit names in turn.
    const exportAt = (worktree, commit, relative) => {
        let checkedOut;
        try { checkedOut = fs.existsSync(path.join(worktree, '.git')); } catch (_) { checkedOut = false; }
        if (!checkedOut) {
            notes.push(`submodule ${relative} is not checked out: its code is not part of the staged analysis`);
            return;
        }
        const target = path.join(snapshotRoot, relative);
        const archive = path.join(snapshotRoot, '..', `${path.basename(snapshotRoot)}.${archives++}.tar`);
        const nested = [];
        try {
            fs.mkdirSync(target, { recursive: true });
            git(worktree, ['archive', '--format=tar', '-o', archive, commit]);
            execFileSync('tar', ['-xf', archive, '-C', target], { stdio: ['ignore', 'pipe', 'pipe'] });
            for (const record of git(worktree, ['ls-tree', '-r', '-z', commit]).split('\0')) {
                const entry = /^(\d+) \w+ ([0-9a-f]+)\t(.+)$/s.exec(record);
                if (!entry) continue;
                if (entry[1] === '160000') nested.push([entry[3], entry[2]]);
                else files.push(`${relative}/${entry[3]}`);
            }
        } catch (error) {
            throw unavailable(`submodule ${relative} could not be exported at ${commit.slice(0, 10)}`, error);
        } finally {
            fs.rmSync(archive, { force: true });
        }
        for (const [inner, innerCommit] of nested) exportAt(path.join(worktree, inner), innerCommit, `${relative}/${inner}`);
    };
    for (const [file, commit] of gitlinks) exportAt(path.join(projectRoot, file), commit, file);
    return { files, notes };
}

/**
 * The index that represents the NEW side of a diff.
 *
 * @param {object} index - the live ProjectIndex of the worktree
 * @param {object} options - { staged, force: build the snapshot even
 *   when the worktree matches (tests compare the two) }
 * @returns {{index, repoRoot, ephemeral, notes: string[], dispose: Function}}
 *   `repoRoot` is where git commands run; `index.root` is where the
 *   snapshot's files are. They differ only for an ephemeral snapshot.
 * @throws UcnError (code `staged-snapshot-unavailable`) when a staged
 *   snapshot is needed and cannot be built.
 */
function resolveTarget(index, options = {}) {
    const live = { index, repoRoot: index.root, ephemeral: false, notes: [], dispose() {} };
    if (!options.staged) return live;
    if (!options.force && worktreeMatchesIndex(index.root, index).same) return live;

    let gitRoot;
    let inventory;
    try {
        gitRoot = git(index.root, ['rev-parse', '--show-toplevel']).replace(/\n$/, '');
    } catch (error) {
        throw unavailable('not a git repository', error, 'not-a-repository');
    }
    try {
        inventory = stagedInventory(index.root);
    } catch (error) {
        if (error.code === 'staged-snapshot-unavailable') throw error;
        throw unavailable('git could not list the staged files', error);
    }
    let exportRoot = null;
    try {
        exportRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ucn-staged-')));
        exportIndex(gitRoot, exportRoot);
        const prefix = path.relative(fs.realpathSync(gitRoot), fs.realpathSync(index.root));
        const snapshotRoot = prefix ? path.join(exportRoot, prefix) : exportRoot;
        if (!fs.existsSync(snapshotRoot)) fs.mkdirSync(snapshotRoot, { recursive: true });
        const submodules = exportSubmodules(index.root, snapshotRoot, inventory.gitlinks);
        const files = inventory.files;
        for (const file of submodules.files) files.add(file);
        const directories = new Set();
        for (const file of files) {
            for (let slash = file.lastIndexOf('/'); slash > 0; slash = file.lastIndexOf('/', slash - 1)) {
                const parent = file.slice(0, slash);
                if (directories.has(parent)) break;
                directories.add(parent);
            }
        }
        const gitignores = [...files]
            .filter(file => file === '.gitignore' || file.endsWith('/.gitignore'))
            .map(file => path.join(snapshotRoot, file));
        const { ProjectIndex } = require('./project');
        const snapshot = new ProjectIndex(snapshotRoot, { exactRoot: true });
        // Git commands about this tree run in the repository it came from.
        snapshot.repoRoot = index.root;
        snapshot.gitRoot = gitRoot;
        snapshot.build(null, { quiet: true, gitListing: { tracked: { files, directories }, gitignores } });
        const notes = [...submodules.notes];
        if (!files.has('.ucn.json') && fs.existsSync(path.join(index.root, '.ucn.json'))) {
            notes.push('the .ucn.json in the worktree is not in the git index: the staged check does not apply it');
        }
        const root = exportRoot;
        return {
            index: snapshot,
            repoRoot: index.root,
            ephemeral: true,
            notes,
            dispose() { fs.rmSync(root, { recursive: true, force: true }); },
        };
    } catch (error) {
        if (exportRoot) fs.rmSync(exportRoot, { recursive: true, force: true });
        if (error && error.code === 'staged-snapshot-unavailable') throw error;
        // What git said, not the command line (which names a temporary
        // directory nobody can act on).
        const said = String((error && error.stderr) || '').split('\n').map(line => line.trim()).find(Boolean) ||
            String(error && error.message ? error.message : error).split('\n')[0];
        throw unavailable(exportRoot ? said.split(exportRoot).join('<export>') : said, error);
    }
}

/**
 * Rewrite, in place, every string under `value` that is a path inside
 * `fromRoot` to the same path inside `toRoot`: a result computed on an
 * exported snapshot names files where the repository has them.
 */
function rebasePaths(value, fromRoot, toRoot, seen = new Set()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return value;
    seen.add(value);
    const prefix = fromRoot + path.sep;
    for (const key of Object.keys(value)) {
        const item = value[key];
        if (typeof item === 'string') {
            if (item === fromRoot) value[key] = toRoot;
            else if (item.startsWith(prefix)) value[key] = toRoot + path.sep + item.slice(prefix.length);
        } else if (item && typeof item === 'object' && !(item instanceof Map) && !(item instanceof Set)) {
            rebasePaths(item, fromRoot, toRoot, seen);
        }
    }
    return value;
}

module.exports = {
    assertGitBaseRef, SOURCE_DIFF_FLAGS,
    resolveTarget, rebasePaths, worktreeMatchesIndex, flaggedPaths, isAnalysisMetadata,
    ANALYSIS_METADATA, ANALYSIS_METADATA_SUFFIXES,
};
