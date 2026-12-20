---
name: ucn
description: Use UCN for code navigation, caller and callee tracing, impact analysis, test selection and refactor review in JavaScript, TypeScript, TSX, Python, Go, Rust, Java, C, C++, C# and HTML inline scripts. Particularly useful across files or when names collide.
---

# UCN

UCN uses a tree-sitter index to answer questions across files. Use the smallest query that answers yours. For an exact error message, configuration or unsupported syntax, use text search. In a small project (roughly 500 lines or less), reading the code is often faster.

## Start with the question

- **New repository** — Run `ucn repo`. Start at a listed entry file and follow its shared dependencies with `ucn deps <file> --depth=1`. The map shows file dependencies. Use `trace` to investigate calls. For a combined overview and health assessment, use `ucn repo --sections=summary,health --deep`. Apply `--exclude` to scope both, for example `--exclude=tests` for a project with a tests directory.
- **Known name** — Run `ucn find <name> --exact` and copy the right `path:line:name` handle. Omit `--exact` to explore similar names. A plain name can select one of several definitions. Resolve ambiguity before acting. Re-run `find` if an edit moves the declaration.
- **Known declaration** — Use its handle directly. `ucn show <handle>` returns a summary, callers and callees. `--sections` replaces that selection. Ask for `--sections=callers` or `--sections=callees` to skip the other direction. An omitted direction has no account or totals. JSON lists it in `data.context.omittedSections`.

For example, after `ucn find handleRequest` returns `src/server.ts:42:handleRequest`, choose the relevant query.

```bash
ucn show src/server.ts:42:handleRequest --sections=summary,callers
ucn show src/server.ts:42:handleRequest --sections=summary,source,tests
ucn trace src/server.ts:42:handleRequest --direction=callers --to=entrypoints
ucn source src/server.ts:40-80 --raw
```

| Question | Command |
|---|---|
| Where does this spelling occur? | `ucn usages <name>` |
| Where does this text appear in code across the whole project? | `ucn search <term> --code-only --include-tests` |
| Which calls match a name pattern? | `ucn search <glob> --type=call` |
| What does this call transitively? | `ucn trace <handle> --direction=callees` |
| What depends on the pending diff? | `ucn impact` |
| Where are the public API, entry points or HTTP routes? | `ucn api [file]`, `ucn entrypoints`, `ucn endpoints` |
| Which imports form cycles? | `ucn deps --cycles` |
| Where does a stack frame lead? | `ucn stacktrace <text>` |
| Which async results deserve review? | `ucn audit-async` |

Both text and structural `search` hide test files by default. Include them for a whole-codebase search. `usages` includes tests by default and follows the literal spelling. Look up aliases separately.

## Read the evidence

- `CONFIRMED` identifies the target through binding, receiver, ownership or import evidence. `CALLABLE REFERENCES` track values passed or stored. Registering a callback does not prove execution.
- `UNVERIFIED` sites could reach the target. Review the reasons and competing handles. Each unverified list prints 10 rows by default in `show` and `impact`. Check full counts and use `--top=N` or `--all` where supported. Reason frequencies describe a sample. Evidence weights are ordinal. Neither predicts an individual site.
- For repeated unresolved method calls, `show` and `impact` group receivers by spelling. If a group has an `inspect` handle, use `ucn source <handle>` to examine that candidate factory. Identical expressions can refer to different objects. Keep the calls unverified until you check their bindings.
- Caller `ACCOUNT` partitions observed name lines into confirmed, unverified, non-call, other-target, unanalyzed and unaccounted. Read excluded reasons in JSON. `CALLEE ACCOUNT` and `TREE ACCOUNT` describe the sites and traversal actually analyzed.
- `CONTRACT: text-complete` applies to literal occurrences in project scope. Aliases, generated code, reflection and runtime dispatch can escape analysis. `text-complete over indexed source` leaves named matches in unanalyzed files. `degraded` means the claim is incomplete. Inspect every `WARNING` and `FILTERED` count. For `PARTIAL` or `UNSUPPORTED` scope, check skipped files with search and language tools.

## Before and after a breaking change

1. Pin the definition. Run `ucn impact <handle>` and review uncertain, excluded and hidden sites, including value, type and property dependencies. Follow indirect callers with `ucn trace <handle> --direction=callers`. Paths added by `--expand-unverified` remain uncertain. For precise use lines two hops up, run `ucn trace <handle> --direction=callers --depth=2 --all`. Each caller shows its declaration location, then `calls L` for invocations, `self L` for recursion and `refs L` for references. Add `--exclude=test` to omit matching test paths when only production calls matter.
2. Run `ucn tests <handle>` for direct links or `ucn tests <handle> --depth=3` for indirect links. Within each evidence tier, shorter paths rank first. Inspect possible links too. A test can call a wrapper without executing the changed branch. Verify coverage and add a focused regression if needed.
3. Preview a rename with `ucn plan <handle> --rename-to=X`. Check the review counts separately from proposed edits. Check competing definitions for overrides and test doubles. They are review leads. Rename text shows up to 12 handles including the target. For the full group read CLI JSON `data.ambiguityCandidates.items`. Use `ucn find <name>` for other matches. Rename and parameter previews list unverified calls before edits by file, up to the output limit. If truncated, raise the limit or inspect CLI JSON `data.unverifiedSites`, `data.reviewItems` and flagged `data.changes`. For deletion use `ucn plan <handle> --delete`. Inspect `usages`, `impact`, `entrypoints`, `api` and repository health. Never infer safe deletion from `deadcode`, an empty result or `no-static-dependents`.
4. After a signature edit, run `ucn check <handle>` to check call sites against the changed declaration. Run the compiler or type checker and relevant tests. Then run `ucn check` for the whole diff against `HEAD`. Use `--base=<ref>` for another base or `--staged` for the Git index in diff mode.
5. Investigate `BLOCKED` breakages and unresolved `REVIEW` items. Each review names the evidence still needed, the affected location, the risk and a next step. In CLI JSON, read `data.changed[].reviewGuide` first, then inspect the full reasons and sites. A location marked `base` belongs to the old revision. Compare the old and new signatures with the displayed caller, reference or enclosing type. Treat unverified callers as leads. Inspect the linked test and use `check --all` for additional break sites. A call marked `(note)` alone does not require review. Check risks on inserted lines too, such as a discarded Python coroutine or a TypeScript argument that can be undefined. Even a ready change can fail compilation or tests. Read the verdict even on exit 0. Use `--strict` to fail a diff check on review too.

## Efficient output

Use `ucn [directory] <command>` or the single MCP tool `ucn` with `project_dir`, `command` and snake_case parameters. MCP and `ucn --interactive` keep the index warm. CLI `--json` returns `{ meta, data }`. Check `meta.contract` and resolve relative paths from `meta.pathBase`.

MCP uses `term` for search, `file` for deps and api, `stack` for stacktrace, and `name` for symbol targets and file targets of tests. For example, to search code in production and tests, send `{"project_dir":"/project","command":"search","term":"retry","code_only":true,"include_tests":true}`.

Text output has a character budget of 3K for broad sweeps (`repo`, `entrypoints`, `endpoints`, `deadcode`, `deps`, `check`, `audit-async`), 10K for every other command, with a 100K ceiling. Narrow the scope before raising `--max-chars` or MCP `max_chars`. A truncated or withheld answer requires follow-up before relying on omitted details.

Use `--lines` for compact records from `find`, `show`, `usages`, `impact` and `search`. `show --lines` defaults to callers and skips navigation hints. Read the CLI's stderr for accounting and notes. Use `source --raw` for exact code.

## References

- [Command reference](references/commands.md) for flags, syntax, scope, exit codes and verdicts
- [Trust contract](references/trust-contract.md) for evidence, truncation and automation checks
- [Test selection](references/test-selection.md) for counts, selectors and runner limits
- [Resolution rules](references/resolution-rules.md) for how each language establishes identity
