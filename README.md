# UCN - Universal Code Navigator

Auditable answers, with every match counted, unsure ones marked and blind spots named.

[![npm](https://img.shields.io/npm/v/ucn)](https://www.npmjs.com/package/ucn)
[![tests](https://img.shields.io/endpoint?url=https://gist.githubusercontent.com/mleoca/0e10a790e16ab61ddd233e05645e203e/raw/ucn-tests.json)](https://github.com/mleoca/ucn/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/ucn)](LICENSE)

For AI agents, [install the plugin, MCP server, or skill](#ai-setup). One tool
gives the agent compact, source-linked answers to caller, impact, and test
questions, with uncertainty labeled instead of guessed. The answer depends on
the indexed source, not on who asks: a person at a terminal and an agent over
MCP receive the same records for the same question.

<img src="assets/readme/ucn-connected-scope.gif" width="736" alt="Conceptual overview of UCN's relationship views, multi-hop exploration, visible uncertainty, index reuse, and refresh after edits. Nodes and timing are illustrative, not a captured query or benchmark.">

Conceptual overview · [Still image](assets/readme/ucn-connected-scope.png)

Use the CLI directly, install the [agent skill](#agent-skill-no-server-needed),
or connect through [MCP](#mcp). One engine supplies all three:

```text
  Terminal              AI Agents           Agent Skills
       │                    │                    │
      CLI                  MCP                 Skill
       └────────────────────┼────────────────────┘
                            │
                     ┌──────┴──────┐
                     │ UCN Engine  │
                     │  commands   │
                     │ tree-sitter │
                     └─────────────┘
```

UCN uses tree-sitter abstract syntax trees (ASTs) for static code analysis,
without compiling the project or starting
a language server. The CLI runs on demand and reuses an incremental index;
MCP keeps a process available for repeated queries. No project configuration
is required, and the cache lives outside the repository.

Supports JavaScript, TypeScript, JSX/TSX, Python, Go, Rust, Java, C, C++, C#,
and HTML inline scripts.

## Install

Use a fully patched [Node.js LTS release](https://nodejs.org/en/about/previous-releases).
Check the Node version used by your shell and your MCP client before installing
or running UCN. Node 26 requires **26.15.1 or later** because of
[CVE-2026-143945](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability).
Restart MCP servers after updating Node. UCN rejects vulnerable Node 26
versions and prerelease builds before reading project configuration or MCP input.

```bash
node --version
npm install -g ucn
```

### Working with untrusted repositories

Use an isolated checkout with limited permissions and no secrets. UCN reads
project metadata, uses native parsers and invokes Git. Local Git settings
can run programs. Only connect trusted clients to the stdio MCP server, since
clients choose which directories it analyzes. Treat source text and suggested
test commands as untrusted input.

For an untrusted checkout, disable the plugin and any `npx` entry. Configure
your MCP client with the absolute path to a trusted installation of
`ucn-mcp` and no arguments. Even with a pinned version,
[`npx` can select a matching project dependency](https://docs.npmjs.com/cli/v11/commands/npm-exec/).

Automatic discovery follows symlinks within the project root. When a link
points outside the root, UCN skips it. Caller reports warn about these links
even when every in-project occurrence is accounted for. The warning shows
the link's relative path and keeps its destination private. Use
`--no-follow-symlinks` or MCP `follow_symlinks: false` to skip links during
the walk. Keep the per-user cache private. UCN ignores repository-supplied
`.ucn-cache` directories during normal indexing.

## In the shell

From a project directory:

```bash
ucn repo
ucn show handleRequest --lines
ucn source handleRequest --raw
ucn impact --staged --lines
ucn check --staged
```

`repo` maps the project. `show --lines` locates callers, `source --raw`
retrieves the implementation, and `impact` and `check` inspect a staged change.
When a name is ambiguous, `find` returns a `file:line:name` handle that
subsequent commands accept.

`--lines` returns `path:line:text` records; `--raw` returns source code.
Both fit an agent's existing scripts without parsing a human-readable report.

Text search remains useful for comments, configuration, strings, and code
outside the supported languages. `usages` provides the literal-name inventory
when the task needs every occurrence, including those that are not calls.

### Updating scripts from 5.7.x

Starting with 5.8.0, the following inputs exit with status 2. Choose the
intended scope explicitly when updating scripts.

| Previously accepted | Replacement |
|---|---|
| `ucn show X extra` | `ucn show X` for one symbol. Quote a target containing spaces. |
| `ucn trace X --expand-unverified` | `ucn trace X --direction=callers --expand-unverified` for callers. Omit the expansion flag for callees. |
| `ucn find X --limit=1 --limit=2` | Pass one limit, such as `ucn find X --limit=2`. |
| `ucn find X --file=` | Omit an empty filter or supply a path, such as `ucn find X --file=src/app.js`. |
| `ucn repo src` | `ucn src repo` to select the directory, or `ucn repo` for the current project. |
| `ucn . --mcp` | Start `ucn --mcp` or `npx -y ucn --mcp`. Pass `project_dir` with each tool call. |

`deps` now uses the shortest import distance. A direct importer stays at
depth 1 even when a longer path reaches it first. Scripts using `--depth`
may therefore see additional files within the requested distance.

## Code navigation and change analysis

`show` gives a symbol's summary, callers, and callees by default. Select
`--sections` to request source, tests, or related context, or set an output
budget to keep the answer focused. `trace` follows the call graph across files, down into callees
or up through callers toward entry points. Unverified relationships remain
visible, and the tree's accounting reports where exploration stopped.

`impact` connects a symbol or Git diff to its callers. `tests` follows indexed
call and reference paths to identify statically linked tests, including links
several hops away. `plan` previews a rename or signature change with source
locations and review items; it does not edit files. `plan --delete` assesses a
deletion from static evidence: `no-static-dependents`, `has-static-dependents`
with the first use, or `review` with the reason. Together these commands
support code exploration, refactoring, and change review from a terminal or
an AI agent.
Each linked test is named by its file, suites and name, and where the test
runner is proven by the project's own files, `tests` and `check` print the
command that runs it.

## What an answer establishes

For caller answers, UCN checks bindings, imports, receiver types, and ownership
to distinguish calls to the selected definition from other uses of its name.
Calls without enough evidence stay visible as unverified, with a reason.
A matching method name alone does not establish which implementation runs;
receiver and ownership evidence determine how the candidate is classified.

In ripgrep at [`82313cf9`](https://github.com/BurntSushi/ripgrep/commit/82313cf95849bfe425109ad9506a52154879b1b1),
the selected `file_name` helper has four confirmed call sites among the 29 lines
that mention the name. This animation accounts for all 29 lines, alongside
import relationships and same-name definitions drawn from UCN's output.

<a href="assets/readme/ucn-evidence-graph.gif"><img src="assets/readme/ucn-evidence-graph.gif" width="736" alt="Captured ripgrep findings for file_name: 29 matching lines in six files, partitioned into 4 confirmed calls, 1 unverified candidate, 17 non-call lines, 7 other-target lines, and 0 unaccounted. The graph shows selected import relationships and the distinct definitions; motion is illustrative."></a>

Captured findings, September 6, 2026 · [Still image](assets/readme/ucn-evidence-graph.png) · [Data](assets/readme/ucn-evidence-graph.json)

The ACCOUNT line reconciles the observed name occurrences: confirmed calls,
unverified candidates, non-call occurrences, and matches attributed to another
target. Each occurrence is counted in exactly one category, so the totals can
be checked line by line rather than taken on trust. CONTRACT describes the
scope of that accounting. Warnings identify source the index could not cover.
These details survive text truncation for an agent's output budget; a budget
too small to hold them withholds the answer and names the budget that would.

An empty result therefore means something specific about the inspected code.
It cannot establish that reflection, generated code, runtime registration, or
external consumers never reach a symbol. `deadcode` supplies candidates to
investigate; deletion still needs corroboration. A refactor preview still
needs the compiler and tests.

## Accuracy and validation

Release gates compare UCN's answers with independent compilers and language
servers on a ten-repository board of pinned production codebases. The
[December 18, 2026 release dry run](https://github.com/mleoca/ucn/actions/runs/50281766411)
on GitHub Actions, using clangd 18.1.8 for C/C++ and .NET 11.0.101 for
Roslyn, recorded these sampled caller results:

| Repository | Pinned commit | Oracle | Symbols sampled | Confirmed precision | In-scope recall |
|---|---|---|---:|---:|---:|
| preact-signals | `e0ce9fdf` | ts-morph | 27 | 100% | 100% |
| httpx | `b5addb64` | Pyright | 50 | 100% | 100% |
| cobra | `ad460ea8` | gopls | 50 | 100% | 100% |
| viper | `528f7416` | gopls | 50 | 100% | 100% |
| ripgrep | `82313cf9` | rust-analyzer | 42 | 100% | 100% |
| clap | `d3e59a9a` | rust-analyzer | 50 | 100% | 100% |
| javapoet | `b9017a95` | JDT LS | 50 | 100% | 100% |
| newtonsoft-json | `4f73e743` | Roslyn | 50 | 100% | 100% |
| cjson | `c859b25d` | clangd | 50 | 100% | 100% |
| fmt | `e424e3f2` | clangd | 50 | 100% | 100% |

That evaluation scored 9,616 confirmed caller edges, all correct;
23 further edges were unscored. It reported zero missing in-scope
oracle edges in both caller and callee answers. The separate value-reference
sample scored 1,307 confirmed sites, all correct, with 4 unscored and zero
missing in-scope sites.
All 8,400 cross-command comparisons agreed.
The default dead-code audit found zero false-dead results among 7 scored
claims; 4 additional claims could not be pinned by the oracle and were unscored.

The release gate also runs three matrices of small projects written by the
evaluation, each judged by the language's own compiler or test runner. In the
same run, across 68 deletions, `plan --delete` reported `no-static-dependents`
for none that a compiler rejects. Across 861 single changes, `check` called
none ready that a compiler rejects on a line the change did not write, apart
from 10 known gaps the matrix names case by case, and blocked none that it
accepts. Of 344 test projects, 339 were judged by their own test runners, with
zero failures in the matrix's test-discovery and command-selection checks.
These checks account for skipped and conditional tests and each runner's
selection scope; five projects were not runner-judged.

The samples are deterministic and stratified by reference activity. Confirmed
precision applies to scored claims; recall counts in-scope oracle edges found
in either the confirmed or unverified band. Unverified candidates, oracle
abstentions, and unscored findings remain separate. These measurements do not
establish complete runtime knowledge.

The scheduled board covers 47 pinned repositories: the ten above plus zod,
express, hono, zustand, fastify, dayjs, rich, click, attrs, grpc-go, chi, cursive,
itertools, rayon, rand, gson, jsoup, pino, tanstack-form, tqdm, zap, nom, guice,
dapper, lz4, pugixml, stateless, luxon, arrow, more-itertools, rust-url,
indicatif, cachetools, python-dateutil, semver, smallvec, and djangoproject. A rotating fresh-repository arm checks 13 untuned codebases.
Repositories used to repair a finding move to the pinned board and receive
untuned replacements. A fresh failure fails the weekly run; independent
checks still run and upload their reports.

The [repository manifest](eval/lib/repos.js) records the full commits.
The [Publish workflow](https://github.com/mleoca/ucn/actions/workflows/publish.yml)
gates releases, and the [Eval workflow](https://github.com/mleoca/ucn/actions/workflows/eval.yml)
runs the checks on schedule and on demand. A release whose exact commit already
passed the Eval workflow's release job is not gated a second time. Their run
pages provide CI results and evaluation artifacts. Reproduce the checks locally with the oracle
dependencies and the matrices' test runners installed:

```bash
npm run verify
npm run trust:gate
```

## Commands

| Task | Command |
|---|---|
| Repository orientation and health | `repo [--sections=summary,files,stats,health] [--deep]` |
| Symbol summary and relationships | `show <symbol> [--sections=...]` |
| Definition lookup | `find <name> [--type=type] [--with-source]` |
| Complete literal-name inventory | `usages <name>` |
| Literal, regex, or structural search | `search [term] [--regex] [structural flags]` |
| Exact source extraction | `source <symbol\|file:range>` |
| Call trees: down, up, or to entry points | `trace <symbol> [--direction=...] [--to=entrypoints]` |
| Symbol or Git-diff impact | `impact [symbol] [--staged]` |
| Direct or transitively linked tests | `tests <symbol> [--depth=N]` |
| Signature or pre-commit validation | `check [symbol] [--staged]` |
| Refactor preview and deletion assessment | `plan <symbol> --rename-to=...` or `--delete` |
| Imports, importers, and cycles | `deps [file] [--direction=...] [--cycles]` |
| Project or file public API | `api [file]` |
| Runtime and framework roots | `entrypoints` |
| Server/client HTTP surface | `endpoints [--bridge]` |
| Conservative dead-code candidates | `deadcode` |
| Likely missing awaits | `audit-async` |
| Stack-trace frame resolution | `stacktrace <text>` |

`--staged` selects the Git-diff form of `impact` or `check`, without a symbol,
and reads the staged tree from the git index, not the worktree.

`deps --cycles` groups circular dependencies and, in JS/TS and Python,
distinguishes eager imports from deferred or type-only edges. Enumeration limits are disclosed. `repo`
reports source coverage as well as project structure; its HOT ranking counts
confirmed production callers exactly (a refinement budget only binds on very
large repositories, and is disclosed), and `repo --sections=stats --hot` ranks
by all callers.

`endpoints --bridge` matches server routes and client requests recognized by
its framework extractors. `plan` handles code relationships
such as imports, overrides, and interface or trait methods when ownership is
resolved; ambiguous relationships remain review items.

Run `ucn --help` for flags, or use the
[command reference](.claude/skills/ucn/references/commands.md).

## Shell output

Records and code go to stdout; accounting and notes go to stderr. Unverified
records carry a tab-separated reason. An empty `--lines` listing exits 1, an
error exits 2, and a successful listing exits 0. `--lines` supports `find`, `show`,
`usages`, `search`, and `impact`; `show --lines` lists callers by default.
Use `--json` when the script needs structured fields or a tree result.
CLI JSON is uncapped by `--max-chars`, even when explicitly supplied;
`meta.maxChars` reports `"not-applied"`. Use command limits to narrow the result.

Listings are deterministic for a given source tree: a fresh build, a cache
load, and an incremental rebuild return the same records in the same order.
`--lines` listings have no default row cap. Explicit limits disclose what they omit.
Under an explicit `--max-chars` a listing prints the rows that fit, whole, and
one `# truncated: X of Y rows omitted` line on stderr.
`source --raw` extracts complete functions and classes unless an explicit
line limit is requested; any resulting truncation is reported on stderr. Raw
source is never cut by a character budget: one it exceeds fails before any output.

Ordinary text-mode command errors also exit 2. JSON keeps exit 0 for successful
empty results and exit 1 for command errors (`meta.ok: false` plus `error`).
An exception inside UCN is reported as `Internal error: ...` (JSON adds
`meta.internalError: true`), never as an answer about the code.
Target-less `check` exits 1 when `TRUST` is `BLOCKED` (a break was observed),
0 for other completed checks, and 2 if it could not run. `--strict` also exits
1 for `REVIEW_REQUIRED`. `check <symbol>` exits 1 for a signature
mismatch or an unverified call site.

Outside `--lines`, `find`, text `search`, `deadcode`, `api`, and
`repo --sections=files` default to a maximum of 500 results. `find` text shows
the top 5 in detail and counts the rest (JSON returns up to 500); `--limit=N`
raises both. Use `--limit=N` to request more; `usages` lists every site,
test files included, unless a limit or `--exclude-tests` is given. Broad `find` queries select candidates by approximate usage
totals before calculating definition-pinned caller activity, and disclose
that selection when limited.

For repeated queries, start `ucn . --interactive` or select a file with
`ucn src/app.js --interactive`. A file session uses that file by default.
Set `--max-chars` or discovery options at startup to give the session a
default. Enter command-specific flags at the prompt. Use a one-shot command
for JSON or a glob target.

Text searches accept `--regex` and `--context`. Structural searches use
name wildcards, for example `ucn search 'load*' --type=function`. Their
default limit is 50. When `--top` and `--limit` bound the same list, the
smaller value applies.

Some source is read without being analyzed: files named `*.min.js` and
`*.bundle.js`, paths excluded in `.ucn.json`, files over the size limit, and
unsupported languages. It is searched for each name. An answer lists such an
occurrence and limits its completeness claim to indexed source only when the
name occurs there; every other answer is unaffected. A path that cannot be read
at all degrades every caller account. `*.map` files are data and belong to no
claim. `--include-bundled` (MCP `include_bundled=true`) indexes the JavaScript
bundles while respecting user exclusions; it bypasses the shared cache.

`.ucn.json` at the project root configures discovery:

| Key | Effect |
|-----|--------|
| `exclude` | Patterns that are not indexed. Their source is still searched per name. |
| `outsideProject` | Patterns that are not part of the project, such as vendored trees. No claim covers them; `repo --sections=health` lists them. |
| `kind` | `"application"` declares that nothing outside the repository consumes its exports, so `deadcode` and `plan --delete` assess exported symbols. Anything else is a library: exported symbols are review. |
| `maxFiles`, `maxDepth`, `maxFileSize` | Discovery limits. |
| `textScanBudgetBytes` | Bytes of unindexed source searched per name (default 256 MB). Source past the budget counts as unreadable. |
| `aliases`, `includePaths` | Import resolution. |

## AI setup

Choose one setup. The plugin bundles the MCP server configuration and a short
skill. Use manual MCP configuration for other clients or the standalone skill
if you prefer the CLI.

### Claude Code and Codex plugins

For trusted projects, install a [patched Node.js release](#install) with
`npx` on the client's PATH. The plugin runs a pinned UCN version locally.
`npx` downloads it from npm if needed. You can skip the global npm install.
If you already configured UCN manually, disable that entry before enabling
the plugin to avoid two servers. See [untrusted repositories](#working-with-untrusted-repositories)
for a setup that bypasses `npx`.

**Claude Code**

```bash
claude plugin install ucn --marketplace mleoca/ucn
```

**Codex CLI**

```bash
codex plugin marketplace add mleoca/ucn
codex plugin add ucn@ucn
```

For a local checkout, replace `mleoca/ucn` with its absolute path. Start a
new session and ask the agent to use UCN to find a known function in your
project. Installing from a checkout still runs the version in the plugin
configuration. To test local source changes, run `node mcp/server.js`.

### MCP

If a client shows CLI help or disconnects during setup, check the launch
command. Use `npx -y ucn --mcp` with `--mcp` after the package name.
With a global install, you can also run `ucn-mcp` directly.

```bash
# Claude Code
claude mcp add ucn -- npx -y ucn --mcp

# OpenAI Codex CLI
codex mcp add ucn -- npx -y ucn --mcp

# VS Code Copilot
code --add-mcp '{"name":"ucn","command":"npx","args":["-y","ucn","--mcp"]}'
```

<details>
<summary>Manual MCP configuration</summary>

```json
{
  "mcpServers": {
    "ucn": {
      "command": "npx",
      "args": ["-y", "ucn", "--mcp"]
    }
  }
}
```

VS Code uses `.vscode/mcp.json`:

```json
{
  "servers": {
    "ucn": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "ucn", "--mcp"]
    }
  }
}
```

</details>

### Agent Skill (no server needed)

macOS / Linux:

```bash
# Claude Code
mkdir -p ~/.claude/skills
cp -r "$(npm root -g)/ucn/.claude/skills/ucn" ~/.claude/skills/

# OpenAI Codex CLI
mkdir -p ~/.agents/skills
cp -r "$(npm root -g)/ucn/.claude/skills/ucn" ~/.agents/skills/
```

Windows PowerShell:

```powershell
$npmRoot = npm root -g
New-Item -ItemType Directory -Force "$env:USERPROFILE\.claude\skills"
Copy-Item -Recurse "$npmRoot\ucn\.claude\skills\ucn" "$env:USERPROFILE\.claude\skills\"

New-Item -ItemType Directory -Force "$env:USERPROFILE\.agents\skills"
Copy-Item -Recurse "$npmRoot\ucn\.claude\skills\ucn" "$env:USERPROFILE\.agents\skills\"
```

The skill teaches an agent how to orient, pin symbols, choose the smallest
useful command, interpret the evidence tiers, and recover from incomplete
answers. It's guidance over the same engine, not a second implementation.

## Scope

UCN analyzes indexed source in one project. It does not execute the program
or index installed dependencies such as `node_modules` and `site-packages`.
`repo --sections=health --deep` reports source coverage and known analysis
limits.

C and C++ can use `compile_commands.json` for include paths and header context,
but UCN does not run the preprocessor or reproduce a compiler's build-specific
view. C# source generators and external assemblies are also outside the
index. HTML has regression coverage but no compiler/LSP repository oracle.

The CLI, MCP, and skill share the same resolution rules and evidence. Changing
the transport does not change what the engine knows about the code. Their
parameters are one table: `ucn --help` lists every value set, bound and default,
and the MCP input schema states the same ones.

Changes per release are in [CHANGELOG.md](CHANGELOG.md).

---

MIT
