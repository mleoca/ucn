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

Supports JavaScript, TypeScript (including `.mts` and `.cts`), JSX/TSX,
Python, Go, Rust, Java, C, C++, C#, and HTML inline scripts.

## Install

Use an up-to-date [Node.js LTS release](https://nodejs.org/en/about/previous-releases)
in your shell and MCP client.

```bash
node --version
npm install -g ucn
```

<details>
<summary>Installing on Linux or Windows ARM64</summary>

Set up the [node-gyp prerequisites](https://github.com/nodejs/node-gyp#installation)
and allow npm to build the native parsers from source in a trusted environment.

On Linux ARM64 with Node 24, select [C++20](https://github.com/nodejs/node/blob/v24.8.0/deps/v8/include/v8config.h#L9-L14)
for the build. With GCC or Clang, run

```bash
CXXFLAGS="-std=c++20" npm install -g ucn --foreground-scripts
```

Restart MCP servers after rebuilding.

</details>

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

UCN follows symlinks within the project root. Caller reports identify
skipped external links by their relative paths without revealing their
destinations. To skip all symlinks during discovery, use
`--no-follow-symlinks` or MCP `follow_symlinks: false`.
Keep the per-user cache private. UCN ignores repository-supplied
`.ucn-cache` directories during normal indexing.

Please [report security issues privately](https://github.com/mleoca/ucn/security/policy).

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

## Code navigation and change analysis

Start with `ucn repo` to see entry files and the dependencies they share.
Follow a file with `ucn deps <file> --depth=1`. For a symbol, copy its
`path:line:name` handle from `find` into `show`.

`show` gives a summary, callers and callees by default. When you need one
direction, use `--sections=callers` or `--sections=callees` to skip the
other lookup. Only the requested directions carry counts and accounting.
For repeated unresolved calls such as `factory().read()`, an `inspect`
handle points to a candidate factory declaration. Use `source` to check
what it returns. The calls remain unverified.

`trace` follows calls across files. `impact` connects a symbol or Git diff
to its callers. `tests <handle> --depth=3` ranks test files within each evidence tier
by how directly they link to the target. A test that calls a wrapper can
skip the changed branch. Check possible links too. Where UCN can establish
the runner, `tests` and `check` print commands for running linked tests.

`plan` previews a rename or signature change without editing files.
The headline separates proposed edits from calls and other items that
need review. Unverified calls appear before the edits by file. If the preview is
truncated, raise `--max-chars` or use CLI `--json` for the full lists.
Check for same-named methods even when renaming a free function. A test
double may need its own edit. The preview shows up to 12 definition
handles, including the selected target. CLI JSON
lists the full group in `data.ambiguityCandidates.items` when available.
`plan --delete` reports `no-static-dependents`, `has-static-dependents`
with the first use, or `review` with the reason.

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

UCN checks caller and callee answers against independent compilers and
language servers. The [5.9.2 evaluation](https://github.com/mleoca/ucn/actions/runs/52392274237)
ran on December 28, 2026. In the ten-repository release sample, the
tools agreed with all 9,614 confirmed caller links they could judge
across 469 symbols. Another 23 links were unscored.

Across all 51 pinned repositories, including the release sample, the
tools agreed with 34,037 of 34,045 scored links. The eight disagreements
were in dayjs, fluentresults and smallvec. Another 651 links were unscored.

Dynamic calls can escape static analysis. In particular, `check` can report
`READY` for changes a compiler rejects. Verify changes and deletions with
the project's own compiler and tests.

<details>
<summary>Projects and validation methods</summary>

The release sample covers preact-signals, httpx, cobra, viper, ripgrep,
clap, javapoet, newtonsoft-json, cjson and fmt. UCN samples symbols at
different levels of reference activity. Separate checks compare deletion
and change predictions with compiler results and test selection with
native test runners.

The [scheduled evaluation](https://github.com/mleoca/ucn/actions/workflows/eval.yml)
covers 51 pinned repositories. Alongside the ten above it checks zod,
express, hono, zustand, fastify, dayjs, rich, click, attrs, grpc-go, chi, cursive,
itertools, rayon, rand, gson, jsoup, pino, tanstack-form, tqdm, zap, nom, guice,
dapper, lz4, pugixml, stateless, luxon, arrow, more-itertools, rust-url,
indicatif, cachetools, python-dateutil, semver, smallvec, djangoproject,
sprache, commandline, guardclauses, and fluentresults.
A rotating sample adds codebases that UCN has never been tuned against.

The [repository manifest](eval/lib/repos.js) records the exact revisions.
To reproduce the checks with the required toolchains installed, run
`npm run verify` and `npm run trust:gate`. For a release, follow the
[local verification and approval steps](RELEASING.md).

</details>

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
distinguishes eager imports from deferred or type-only edges. Enumeration limits are disclosed.

`repo` shows entry files, shared dependencies and source coverage. When two
displayed entry files share a dependency, the default summary defers the
HOT ranking to save time. Use `repo --top=8` to include it. HOT counts
confirmed production calls and discloses when its refinement budget limits
the ranking. `repo --sections=stats --hot` ranks by all callers.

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
Target-less `check` exits 1 when `TRUST` is `BLOCKED` (static checks found a conflict),
0 for other completed checks, and 2 if it could not run. `--strict` also exits
1 for `REVIEW_REQUIRED`. `check <symbol>` exits 1 for a signature
mismatch, an unverified call site or a short JavaScript call flagged for
review. In plain JavaScript, the body may guard a trailing parameter, give
it a fallback value or leave it unused. An unused name alone does not
relax a constructor check. Diff mode sends omissions to review when every
missing argument qualifies. Test the old call’s result and side effects
with the arguments absent.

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

Text searches accept `--regex` and `--context`. Both `find` and structural
searches such as `ucn search 'load*' --type=function` accept name wildcards.
Use `*` for any number of characters and `?` for one Unicode code point.
For example, `ucn find '?'` lists one-character names and `ucn find '*'`
matches every name. Quote patterns so your shell passes them to UCN.
Structural searches default to 50 results. When `--top` and `--limit` bound the same list, the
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
