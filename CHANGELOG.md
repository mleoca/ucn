# Changelog

One section per released version, written from the commit subjects by `scripts/changelog.js` when the version is cut.

## 5.9.2 - 2026-12-28

### Caller and test accuracy

- C# caller and callee results now include generic constructors after a
  cast, such as `(IBox<T>) new Box<T>(value)`. UCN rebuilds older indexes
  on first use to recover the missing argument information.
- `tests` now finds C# type references in test helpers that use a parent
  namespace without an explicit `using` directive.
- C# field results now respect the scope of a `foreach` variable. The
  collection expression can still refer to the field.
- When a C# property or variable shares its name with its type, UCN now
  lists possible static calls such as `Token.Make()` for review.
- Chained calls in C# and Java stay visible for review when a method
  returns a type parameter such as `TResult`. A class named `TResult`
  can no longer claim the next call on that evidence alone.
- When a constructor call conflicts with a same-named method binding in
  languages such as C# and Java, UCN marks the method link for review.

### Evaluation

- Added Sprache, CommandLineParser, GuardClauses and FluentResults to the weekly
  regression checks. The C# reference checker now respects accessibility
  when resolving same-named types across assemblies.
- Performance reports now show the raw sample used to calculate each
  throughput ratio. The thresholds are unchanged.

[Full comparison with 5.9.1](https://github.com/mleoca/ucn/compare/v5.9.1...v5.9.2)

## 5.9.1 - 2026-12-25

### Security

- Fixed excessive CPU use when indexing some C and C++ declarations. This
  could delay CLI results and make the MCP server unresponsive. Upgrade
  to 5.9.1 and restart running MCP servers.
- Added [private reporting instructions](https://github.com/mleoca/ucn/security/policy).

### Change review

- `plan` separates proposed edits from calls that need review. Rename and
  parameter previews show those calls first. A pinned rename also lists
  competing method definitions when available, even for a free function.
- For JavaScript changes, `check` now reports `REVIEW_REQUIRED` for some
  omitted trailing arguments when the function guards or never reads them.
  If that is the only finding, the change check exits 0 by default.
  Use `--strict` to fail on review items too.

### Installation and CLI

- An unavailable native parser now stops indexing with a rebuild message.
  UCN no longer saves an incomplete index for that failure. See the
  [ARM64 setup instructions](https://github.com/mleoca/ucn/tree/v5.9.1#install).
- The CLI rejects unknown commands before indexing or clearing the cache.
  JSON errors from index builds include the command and its contract.

[Full comparison with 5.9.0](https://github.com/mleoca/ucn/compare/v5.9.0...v5.9.1)

## 5.9.0 - 2026-12-20

### Finding the right code and tests

- Start with `ucn repo` to see entry files and the dependencies they share. If several unresolved calls go through the same factory, `show` can suggest a declaration to inspect. Those calls remain unverified.
- `tests` ranks files by how directly their tests reach the target within each evidence tier. It labels indirect links and shares repeated routes across tests. UCN withholds ambiguous runner commands. Check `selectorWithheld` and `runWithheld` when automating test selection.
- Use `*` and `?` in quoted names with `find` and structural `search`. UCN also indexes TypeScript `.mts` and `.cts` files.

### Caller accuracy and change review

- Restore Python callers that 5.8.1 could lose through renamed imports of overloaded functions. Ambiguous imports and reassignments stay visible for review. A required parameter added to the implementation can now block a change at the affected alias calls.
- Follow JavaScript and TypeScript re-exports to their declarations. Resolve receiver types with their lexical scope and preserve uncertainty when assignments change the binding.
- `check` distinguishes more changes inside a function from changes to its public signature and outgoing calls. `impact` keeps totals independent of how many rows fit.
- Show warnings about skipped external symlinks on scoped misses and project inventories. CLI line records stay on stdout, with warnings on stderr.

### Updating scripts

- Expect a one-time index rebuild after upgrading. Refresh stale `path:line:name` handles with `find`.
- `show --sections=callers` and `show --sections=callees` skip the other lookup. JSON clients that need both sets of counts should request both directions or use the default view.
- When entry files share a dependency, the default `repo` view can defer the HOT ranking. Use `ucn repo --top=8` to request it explicitly.
- Use `--exclude=tests/` for the directory. A bare word can also match delimited parts of a filename. Search still omits tests by default. Pass `--include-tests` to include them.
- MCP rejects unsupported `raw` and `lines` modes. For `plan`, omit unused `rename_to`, `add_param` and `remove_param` arguments. Empty strings now return an error.

[Full comparison with 5.8.1](https://github.com/mleoca/ucn/compare/v5.8.1...v5.9.0)

## 5.8.1 - 2026-12-18

### Fixes

- resolve Python aliases through dotted imports and long re-export chains (f06db43)
- disclose skipped external symlinks in project answers and escape health paths (b0bf021)
- categorize plain commit subjects and preserve reviewed release notes (a25dc88)
- distinguish unsupported Node versions from vulnerable releases (eb773a4)

### Documentation

- keep migration details in the changelog and simplify the README (9fdacde)
- explain 5.8 CLI migrations, dependency distances and release changes (05c3e4a)
- cite the December 18 release rehearsal in README (d2b313b)

### Maintenance

- run Python deletion tests even when Publish reuses a rehearsal (13ba0c4)

## 5.8.0 - 2026-12-18

### Security

- Node.js 26.15.1 fixes a `JSON.parse` vulnerability
  ([CVE-2026-143945](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability)).
  UCN rejects earlier 26.x versions and all prerelease builds before reading
  project configuration or MCP input. If you use Node.js 26, upgrade to 26.15.1
  or later in your shell and MCP client, then restart the MCP server. (5e5ac6f)
- Isolate project files, caches and Git operations (5e5ac6f)

### Installation

- Fix MCP registry startup and package UCN plugins for Claude Code and Codex (3c1c94e)

### CLI and interactive compatibility

These inputs now exit with status 2. When updating scripts from 5.7.x,
choose the intended scope explicitly.

| Previously accepted | Replacement |
|---|---|
| `ucn show X extra` | `ucn show X` for one symbol. Quote a target containing spaces. |
| `ucn trace X --expand-unverified` | `ucn trace X --direction=callers --expand-unverified` for callers. Omit the expansion flag for callees. |
| `ucn find X --limit=1 --limit=2` | Pass one limit, such as `ucn find X --limit=2`. |
| `ucn find X --file=` | Omit an empty filter or supply a path, such as `ucn find X --file=src/app.js`. |
| `ucn repo src` | `ucn src repo` to select the directory, or `ucn repo` for the current project. |
| `ucn . --mcp` | Start `ucn --mcp` or `npx -y ucn --mcp`. Pass `project_dir` with each tool call. |

- Validate CLI arguments and keep ignored flags out of results (e8cfded)
- Honor interactive file scopes and session defaults (b60974f)

### Fixes

- Drain piped CLI and interactive output before exiting (187c3ce)
- Respect MCP file scopes and output budgets for errors and raw source (02e0a55)
- Use shortest import distances in `deps` and align filters, limits and result counts across commands (2855f83)
- Keep public reachability labels independent of earlier queries (2438f15)
- Respect trace exclusions and avoid entry-point claims for hidden callers (096bd17)
- Preserve pinned definitions when a file filter matches multiple locations (84d1600)
- Resolve explicit dot-relative paths from the selected directory (720855a)
- Follow Python re-export aliases through verified module bindings (bb6bf94)
- Honor search scope and case across indexed and text-only files (76dbc70)
- Refresh dependency graphs when local build settings and manifests change (f9828d9)

### Changes

- Improve interactive navigation, coverage reporting and repository ranking (f85257c)

### Documentation

- Document supported options and output limits across UCN clients (3d6e32e)
- Cite the December 15 release dry run in the README (0ae623f)

## 5.7.2 - 2026-12-15

### Fixes

- a null project setting is unset, and the health report names the settings it could not use (214f2ac)
- fail consistency checks for empty projects and invalid options (8f964b9)
- resolve source ranges consistently before MCP path validation (5c51126)
- refresh discovery after configuration and directory changes (1622adf)
- reject partial runs of the pinned outcome gate (77c6a4e)
- honor project discovery options and targets across CLI, MCP and interactive mode (772b081)
- recover incomplete Java oracle imports and validate outcome evaluation arguments (5031779)
- a Rust method call reaches the impl of its receiver's type in any module of the crate, and a path that starts with a bracketed type inside a macro (an array or type head, a nested turbofish) is read as a path instead of a call of a bare name; smallvec joins the pinned board (3d49009)

### Performance

- reuse subprocess launch sites across test queries (36f1e82)

### Tests

- two CLI routing tests run on projects of their own, so no child process outlives a timeout (6f1e0ff)

## 5.7.1 - 2026-12-09

### Fixes

- a Rust name bound under #[cfg] is bound in that configuration only: an import or item under a predicate leaves the scope behind it in force elsewhere, imports of different items under different predicates are configuration alternatives, the alternatives a scope declares itself stay confirmed, and a module file several crates declare is a module of each; semver joins the pinned board (fb2db8d)

### Documentation

- the README cites the November 29 release dry run (e7a087a)

## 5.7.0 - 2026-11-29

### Features

- show script sinks and literal search clues at runtime boundaries (c86e01b)
- show source-relative Node resource reads in file dependencies (12d4801)
- show subprocess entry-script evidence alongside test selections (ad7518f)

### Fixes

- keep functions handed over as values in traces and callee lists as labeled reference edges (2997196)
- distinguish callable references from invocations in impact, tests and checks (9695c61)
- group unresolved receivers by spelling and count caller nodes in traces (64d4501)
- show selected test names before transitive match excerpts (231e524)
- suggest complete symbol handles and name the requested diff command (189ab40)

### Performance

- reuse source-local Node resource paths across dependency queries (d33d749)

### Maintenance

- the MCP registry job waits until npm serves the published version before it publishes the server entry that names it (bb04817)
- the publish job does not repeat the release gate for a commit whose Eval release job passed; in every other case, a failed lookup included, it runs the gate, and lint and the test suite run on every release (f0784ae)

## 5.6.2 - 2026-11-20

### Fixes

- a tagged changelog section is dated on the UTC clock an untagged one is written on, so the publish job's repeated version step leaves CHANGELOG.md unchanged at any hour (2f0d4de)
- an overload stub is counted against each stub of its family and the implementation keeps its own list, so a call no stub takes is a mismatch again and one that binds another stub is none (d2165ed)
- a Python method called through a subclass name is the unbound function too, a receiver name the file does not settle is uncertain, and overload stubs with their implementation are one call interface, so a call that binds another overload is no mismatch of an edited stub (37181ad)
- a receiver spelled like a class is that class only when the file binds it so: callee type-qualified reads and caller identity ask the file's bindings, from-import submodules own their members on the callee side, Go, Java and C# locals are never type receivers; python-dateutil joins the pinned board (9a4e2eb)
- a call the change inserted is a note only when its value, what it is handed and the text it replaced reach no line the change did not write, and the check matrix calls READY false only when a new error lands on such a line (97d79d8)
- a Python method called through its class name is counted with the receiver the call writes, a static method takes every parameter it writes, and a rename plan edits only the imports that bind the pinned definition (09c4fba)
- a module binds a name per definition and a default import its default export, a leading self or cls is an argument outside members called through a receiver, JS and TS loads by path are read like Python's, and every surface counts the test files tests links (896b0d6)
- a patched name is read where it comes from (parametrize marks, literal containers, join, a helper's callers, runner tables), a patch owner by import, module path, ancestors and re-exports, a project class's own patch method is the project's, and testdouble's replace counts (a1ef04a)
- a changed call in a large body is compared by the components of statements it depends on, built once and shared, so impact --base and check finish on a change inside a very large function with unchanged answers (d74930b)
- a Python module loaded by path is the module at that path, so its member calls link that file's tests and callers, a path with a runtime part reaches only the files it matches, and tests lists unverified rows apart with no command (aeaa8e5)
- a typed binding's result is settled only when its syntax proves the binding's keyword return type, an entry point naming a module reaches that module's declarations, a module-level function counts its leading self or cls, a cut check section counts symbols and lines apart, and CI runs the pytest liveness rows (8e08160)
- a module exposes its own top-level bindings: a namespace-qualified call, an imported name and a require() receiver no longer confirm a function the module assigns to a member of some other value; members of the module object stay confirmed, and check no longer blocks a change of such a function on calls of the module's export (b886ada)
- check counts each call against its own arguments and its callee's real interface: the calls of a chain are separate sites, a tuple struct or variant takes one value per field, a type name converts one value, a local of the name is not the project function, an imported name is never a class member, a callable under a typed binding is called as the type says; unread counts are review with a reason code, never a mismatch (434df45)
- check reviews a body edit that moves where a path ends: a return, a throw, an assertion or a never-returning call removed or replaced, a break added to an endless loop, an end added before statements in Go and Java; 67 judged cases join the check matrix (492f191)
- check settles a changed call when nothing the checker enforces on it is left unproven, blocks a wrong count through a receiver typed by its construction, reviews a Python callee name nothing binds, and prints one line per symbol for unverified calls; decorators are resolved by identity and a change's own test doubles are no reflective reach (c808026)
- deletion verdicts hold for pytest fixtures, patch targets with a runtime part, poetry and flit entry points and JS/TS spies; a type is cited only at a proven use; a withheld notice names the count it shows (cb916e3)

### Performance

- dead code reads Python string regions and normalized identifiers from the index, walks the namespace inventory smallest file first, reads a scope's bindings in one walk and tests a few names by word pattern; answers unchanged (709096a)

### Documentation

- the README cites the November 20 release dry run, whose compiler-judged results cover the 861 changes of the check matrix (e739d96)
- the command reference names every flag the CLI accepts and every structural search kind, the resolution rules state what a receiver name denotes, the trust contract states the latency limits the gate applies, and the help lines, schema descriptions and workflow comments say what the commands do (c4f0999)
- the skill's check step states the verdicts and the note rule briefly and leaves the reason codes to the command reference (66f59a9)
- the README reports the check matrix at its current size, 778 single changes (727ae3a)

### Tests

- two index-refresh tests rewrite their fixture at another byte length, so a rewrite inside the first write's clock tick is still seen as a change (bb889e4)

### Evaluation

- off the reference host class the performance gate's absolute floors are advisory, a class baseline gates throughput where one is pinned and a repository without one is reported (076d748)
- two more judged breaks the check answers READY are named as known gaps, a Rust closure a settled call makes mutable and a TypeScript property its constructor assigns through a method; the README counts 856 changes and 10 gaps (dfedf84)
- replay pinned upstream history through check: a BLOCKED accepted commit, a stale known-break mark or an error row fails --gate; rates and the lever list per repository, measured on the matrices runner (9cf1bc8)

### Maintenance

- the interoperability test runs against the official MCP SDK 1.32.2, a development dependency the published package ships none of (43b0b6b)

## 5.6.1 - 2026-11-14

### Fixes

- deletion verdicts hold for mock-patch targets and packaging entry points and cite only proven uses, check judges the calls a change adds, a change selects tests by its declaration, and the pre-commit check repeats less work (525369e)

### Documentation

- the README reports the check and test-unit matrices at their current size, 507 single changes and 344 test projects (30923d8)
- the README's ripgrep example states only what its animation shows (8e51ac2)

## 5.6.0 - 2026-11-14

### Features

- one parameter table writes the MCP schema, the CLI parser and the engine's refusals and defaults, a line listing under a budget keeps the rows that fit, and each version gets its notes from the commits (9dd9646)
- one model of a test, and the command that runs it only where the runner is proven (3adc8e4)
- check answers by what a change did, and --staged reads the git index (a86c449)
- plan --delete answers whether a declaration can be deleted (69adaf6)
- one deletion rule for the audit and for a single declaration (eda1e6e)

### Fixes

- bind repo summaries to saved state and preserve reflection syntax (7025e00)
- preserve bounded surface contracts and release version identity (0032bda)
- preserve constructor uncertainty and complete unverified output (78efe1b)
- a constructed receiver has the class its name denotes where it is written, every unverified list takes its rows from --top and --all, and each unverified reason says how often it was a real call (93f74b9)
- find reference-only tests and honor inherited JUnit runners (d7efdc4)
- a type inside generic types is the nesting it is written in, a method's modifiers do to its mark what each framework says, and what a test executes is test code whatever its file is called (c666151)
- a parameter type and a base are what their names denote where they are written, a test a method may have replaced says so, and two inherited tests of one name are two (5c1ea4e)
- a method of the same name with other parameters is another method, and each runner says what an override does to an inherited test (c810e87)
- a declaration is kept apart from its state, a class has what its lookup order finds first, and a table runs a test only through a row that does (7b32ad2)
- an unknown switch is not an absent one, a configuration is read only as one written-out object, and a count says when tests are missing from it (3d445ca)
- a test is what its names hold after every write, its body any expression, and its command what the runner's own configuration leaves (9d41a4e)
- a test's marks and names are read as syntax, in the scope of the call, by each runner's own rule (48485f8)
- a test is one declaration, runs where its class is, and is the runner's by binding (35e8339)
- a suppression belongs to the call that was measured, and the last file pragma decides (0b0775c)
- check reads a suppression as the checker does, holds a constructor to its statics, and keeps nothing between checks (ab067d5)
- check claims a break only where the toolchain looks, and ready only where nothing can hold the change (ef25de7)
- check reads what ends a path, a type's shape and the whole git index (6060e66)
- contract shapes the deletion verdict cleared, judged by the compilers (fc2ad44)
- a member a project contract requires is not dead (db52388)
- bound the site sample and let a readable-again file be searched again (979c4be)
- close four gaps in the per-name completeness model (c15e395)
- make completeness a claim about one name, not about the repository (8f7a8d4)

### Performance

- repo reads its HOT ranking and its eval and reflection counts from the index instead of recomputing them, and a chain of reflective accesses records every access (c06afe0)

### Refactoring

- one count of what there is to review (b56a49b)

### Documentation

- the README states the test-unit matrix result under the matrix's rules for skipped and conditional tests and each runner's selection scope (1855204)
- the README reports the November 14 release dry run and the three toolchain matrices, states the live partition of the ripgrep example, and the skill and tool description name the per-test commands and the deletion assessment (1d1d514)

### Tests

- reject altered or bypassed release gate commands (d1edfca)
- the release-gate guard reads each job's steps and time limit for every planned runner, so a partial enrolment of the matrices and the outcome gate fails and a complete one passes (47fa591)
- a declaration whose whole file is gone is assessed by what still names it (6ff794d)

### Evaluation

- a query class under one second blocks a release only above both 20% and 100 ms (71a00ba)
- pin an application with vendored bundles on the scheduled board (7d793b0)
- score outcome tasks only where the judge looks, pin exceptions exactly (bfc1188)
- measure whether answers can be acted on (f349427)

### Maintenance

- the release gate runs the three toolchain matrices and the outcome gate, in the publish job and in the pre-tag dry run, with the toolchains they were qualified with (e35c42c)
- the test-unit matrix runs every case without a marker of continuous integration, so a runner on GitHub Actions accepts what it accepts on a developer's machine (de29521)
- the deletion, check and test-unit matrices run in the Eval workflow on a runner of their own, and each report names the toolchain versions that judged (e2d520b)

## 5.5.3 - 2026-11-09

### Fixes

- harden HTTP detection and reflective dead-code handling (0ceefbe)

### Tests

- allow small latency changes while guarding second-scale regressions (7f0f044)

## 5.5.2 - 2026-11-06

### Fixes

- reuse constructor aliases until the index changes (cceec7f)
- resolve C++ conversions from qualified type evidence (5f419f8)
- preserve integer zero in pointer overload checks (df83156)
- cache implicit conversion owners for each build (c390347)
- keep alias pointees uncertain in overload checks (5490e69)
- surface import and export extraction failures (a9debca)
- require proof when overloads need user-defined conversions (6aaacc5)
- retain template calls in ambiguous direct initializers (d25fbde)
- preserve overload review for constructed enclosing types (3e1cd42)
- keep external method review stable across target pins (966cf29)
- dispatch method precedence and field dereference through traits (43c2d8a)
- retain possible calls through wrapped instance methods (3f217d3)
- preserve Python base order and receiver bindings (c0a36ed)
- preserve definition pins in composed test queries (f342565)
- resolve produced Rust receivers and external method uncertainty (35df447)
- preserve producer ownership and instance writes (4d8c1f3)
- preserve declarator scopes and local construction owners (631957a)
- preserve value owners and interface dispatch uncertainty (573c618)
- preserve C# construction identity and canonical Roslyn project references (fe5f23c)
- read a file's indexed language whatever the process directory; perf: build-time dispatch inventory, byte-bounded trees, type-query record index (c75685b)
- own-class constructions, one-language constructor identity, import-chased owners and constraint-aware C# overloads (c88b8c9)
- caller answers independent of index history, loaded symbols in build key order (79b3730)
- value accesses by what each token reads, slot accesses tiered like callers (1b17cdb)
- index instance attributes and nested members, bind C# receivers and partial constructors, agree callers and callees on overloads (cf4eeb1)
- type references for every type, validation that agrees with the tier, overloads decided by argument evidence (291387b)
- resolve C/C++ names, declarations and receivers by the languages' own rules (e62d774)
- close Java/C# rename slots over every holder and decide alternatives by evidence (48790ac)
- resolve Go names by package clause, build configuration and method expression (9507b71)
- resolve Python names by their own module and scope (418de8d)
- resolve JS/TS names by their own scope and import (4ebe69e)
- resolve Rust names by item scope and namespace (f057175)
- keep class edges beside constructor bodies (2976d29)
- rename value members by each language's name lookup (12cb8e3)
- bind constructor delegation and configuration renames by owner (4f8dfe0)
- bind construction calls to constructor declarations (fe4183e)
- resolve constructor rename handles to declaring types (9f39cfd)
- rename value references by lexical owner (5b7259c)
- preserve primitive receiver identity through return flow (8bdc1e2)
- preserve conditional using bindings in C++ (2773d7a)
- preserve lexical member lookup in local callables (29460e1)
- preserve generic call and method value identities (e36f24f)
- resolve implicit property references by lexical owner (d7a3d27)
- retain value references beside their declarations (b8d89c7)
- retain distinct same-line calls across renamed method slots (211cd5e)

### Performance

- narrow scope evidence in overload proofs (35a8a77)
- reuse map facades within proof views (caae55a)
- compare Java Unicode changes by lexical region (4c338ed)
- skip unrelated constructor checks in occurrence accounts (cb19ab2)
- omit unused receiver facts from occurrence accounts (926ae3d)
- count brief members from the indexed file (fc2269f)
- reuse construction alias closures within a command (a3e032f)
- skip redundant macro recovery in occurrence accounts (342c285)
- share lazy field accessors across proof views (0ef3fad)
- avoid splitting text for occurrence accounts (db5e00a)
- retain raw C++ base syntax for construction lookups (0ae0687)
- share producer method lookup across argument shapes (abb14b0)
- skip disproven C++ construction proof captures (be1ce6a)
- share type-group inputs across proof captures (98d1b25)
- reuse known traversal parents in cached node facts (d41d94a)
- share C++ construction and include lookup evidence (4d4f7c9)
- share Java producer return proofs across witnesses (fd2b3a7)
- share command source reads and streamline witness copies (0395e97)
- query-board costs after the correctness batch, answers unchanged (d7d4fe2)
- share witness facts and record project facts once (dd7c8f7)

### Documentation

- refresh measured conversion accuracy (2d94e5d)
- refresh measured release accuracy (edfc6df)
- refresh accuracy results for the native compiler board (a51fb48)
- drop local performance notes from the README (a9e378c)
- clarify construction records and current validation (16783be)
- align release evidence and agent guidance (d7aca18)
- command reference, resolution rules and trust contract match behavior (da7cf96)

### Tests

- expose indexed facts in re-export failure tests (688e171)
- canonicalize temporary paths in compiler mocks (36e5922)

### Evaluation

- run independent pre-tag checks on parallel runners (1d8b0ce)
- retain constructor declaration positions in class references (eff207d)
- classify macro calls from the expanded compiler tree (c9bee7a)
- graduate repaired Python holdout and refill the pool (9a473c4)
- compare newly indexed constructor declarations fairly (8e7835d)
- compare impact capabilities against their first working revisions (5bb945f)
- graduate repaired holdouts and retain independent weekly reports (afd7440)
- graduate tuning repositories with reproducible compiler inputs (693574c)
- query-class performance board against the last release, graduated fresh repos, new holdout pool (7621ae9)
- value-member arm, named handles, whole-solution Roslyn, truthful jdtls/clangd projections, oracle-blind deadcode verdicts (ddca9a0)

## 5.5.1 - 2026-10-15

### Performance

- choose Rust macro-expansion groups from build records, keep per-record answers across orientation (2a0fc2a)
- derive Rust macro-expansion calls by groups of units on demand (b2d8fa0)

### Documentation

- state the README's accounting and determinism guarantees (eb1ff6f)

### Evaluation

- classify unscored oracle edges by the oracle's own projection (e01f789)

## 5.5.0 - 2026-10-04

### Fixes

- match a non-segment ** in .gitignore path rules as git 2.52+ does (2e4c059)
- share the local-shadow rule between callers and callees, allow check <symbol> --base, cut Rust query costs (5b1e926)
- list engine-attributed test sites, resolve Python inherited fields and fixtures, audit typed async member calls (cc39e36)
- resolve deref wrappers, macro item bodies, C++ name hiding and C#/Java scoping residuals (e864722)
- resolve module-attribute type references, Go import names and C# target-typed arguments (2acef1a)
- resolve Go dot imports, package variables and Rust method probing (471b1a2)
- model Python configuration alternatives, module values and string-annotation calls (97eaed2)
- check stored coroutines at their uses and resolve async producers by import identity (a585e27)
- respect lexical ownership of imported function aliases (c638890)
- resolve local class members by lexical identity (99e7a21)
- resolve inherited calls through imported Python modules (0fca542)
- preserve type renames through aliases and module paths (865aa20)
- caller identity, complete renames, endpoints and faster builds across languages (3d098fa)

### Performance

- avoid repeated C-family recovery and binding scans (5bf8d1f)

### Documentation

- restructure the agent skill for accuracy and fast loading (c4d0f93)
- refresh release evaluation results and align check/base wording (b46bc68)

### Maintenance

- keep local agent skills out of the package and the repo (4507206)

## 5.4.2 - 2026-09-20

### Fixes

- budget MCP notes and clarify review output (2c27e1c)

## 5.4.1 - 2026-09-20

### Fixes

- distinguish declaration changes from member body edits (18638e2)

### Other

- Fix UCN 5.4.0 audit findings across diff checks and output (6bbf57e)

## 5.4.0 - 2026-09-19

### Other

- Fix fresh audit findings in references, filters and async analysis (b763ac8)

## 5.3.8 - 2026-09-18

### Other

- Fix second-pass audit findings in API and structural search (26d6a39)

## 5.3.7 - 2026-09-18

### Other

- usages keeps no default row cap: the escape-hatch listing must show every site (release command-surface gate) (3659fad)
- Fix audit regressions in query limits and source coverage (30b3a69)

## 5.3.6 - 2026-09-13

### Fixes

- Rust same-name `use ... as` renames pair with their own module in both directions (78dc6c0)

## 5.3.5 - 2026-09-13

### Fixes

- recover receiver coverage with validated evidence (42773b3)
- validated receiver provenance; single-owner demoted to visible; per-rule oracle tables (6c3a2f9)

## 5.3.4 - 2026-09-07

### Fixes

- cross-process build lock ends the cold-cache stampede; prune spares live locks (057f3e2)

## 5.3.3 - 2026-09-07

### Fixes

- $ boundary, scope-granular imports, JSX attrs; Rust alias + Java/C# qualifier identity (87ff714)

## 5.3.2 - 2026-09-07

### Fixes

- Python alias pairing, endpoints client evidence + uncertain band, usages text lines, Unicode identifier boundaries (e58814a)

## 5.3.1 - 2026-09-06

### Fixes

- Python scope-name memo, impact type-reference band, untracked files in check, hub/endpoint disclosure (051c370)

## 5.3.0 - 2026-09-06

### Fixes

- 5.3.0 batch (b3fb8cc)
- README example is two ucn commands; --lines records drop indentation (a9e33e7)
- README shows the shell session; show --lines lists callers only by default (bd119c8)
- --lines lists the whole band with text; fold signatures; structural search; raw keeps its note (800cc4d)
- shell-native output modes — grep-shaped --lines and code-only --raw (3b39ed2)
- bound orientation HOT refinement; share findCallers derivations per operation (7928d0d)
- import-binding identity, deferred-edge physics, complete cycle enumeration (f1a4844)

### Documentation

- README example uses the bare symbol name (595689f)

## 5.2.2 - 2026-09-03

### Fixes

- isolate Go tuple return flow (2b8b5c1)
- resolve cross-file Go index flow (85fc44d)
- type Go indexed container values (5a06f2c)
- capture Go var return flow (19935f2)
- preserve Go closure return flow (2a35efc)
- prefer compiler flow over receiver guesses (849ee44)
- narrow nullable branch joins (e7dd3e3)
- recognize private Python constructors (042ac99)
- resolve union-narrowed field flow (a3db0d3)
- resolve lifecycle field constructors (e6c0b45)
- resolve forward module receiver types (14bb1df)
- preserve assigned indexed receiver flow (af6e9c6)
- resolve Python indexed receiver flow (3f0eba6)
- resolve Python dotted module calls (11fd0a6)
- resolve Python class factory flow (cc5fdf4)
- resolve Python class value aliases (d2791f2)
- resolve Python factory field flow (90d220a)
- unwrap Python field contracts (8bea85b)
- preserve generic field return flow (170621f)
- infer arrow factory result flow (6fad5de)
- preserve overload return contracts (5af11cb)
- type namespace exported values (d195481)
- resolve namespace spread ownership (3ac55dd)
- preserve static factory forwarding (9a52519)
- preserve assigned structural chain flow (684a95e)
- preserve overloaded factory flow identity (23d5721)
- improve return-flow accuracy and reuse (6767ef7)
- improve barrel flow accuracy and query caching (60a3e3f)
- improve caller accuracy and query performance (5d67502)

## 5.2.1 - 2026-08-25

### Fixes

- accessor impact dependencies, reflection liveness, deferred cycles, plan text review (f115788)

## 5.2.0 - 2026-08-24

### Fixes

- make C++ call identity compiler-exact (d91db34)
- make C# receiver and overload identity exact (4b965d5)
- reject shadowed Python constructor guesses (19357cc)
- make rename plans compiler-exact (f6b505a)
- close Go interface rename slots (5e22ecf)
- close module-qualified rename references (a2edb30)
- fresh/holdout engine batch — receiver-name guess demotion, scope-correct local subclasses, callee bare-call ownership, plan rename closure, Go range typing (2afbf35)
- overload-ambiguous promotion — C++/Java static-shape families (f250068)
- Go composite-literal receivers + value-position method references (7b656c1)
- memoize universal null results in the chained-receiver fold + reuse plan's ground set (3e5184e)
- trait-declaration pins + trait-slot rename closure (661809b)
- contract-arm non-slot deferral + method-value references (64e6a0b)
- structural module-receiver physics (flask outcome-eval families) (d41de4b)
- plan --rename-to closes the rename set (outcome-eval-measured) (0630a68)

### Documentation

- refresh v5.2 release evidence and agent guidance (c962018)

### Tests

- isolate MCP protocol fixtures from repository load (45e8282)

### Evaluation

- task-outcome instrument (paired toolchain-judged tasks) + unverified-tier census (aa43fd4)

### Other

- harden MCP supply chain and stdio transport (f925938)
- outcome-eval: oracle-enumerated targets, multi-seed boards, javac judge (d1fcc60)
- outcome-eval hardening: pool graduation, tri-state delete verdict, outcome gate (386f8bf)

## 5.1.1 - 2026-08-18

### Fixes

- compile-time-dispatch stays report-only in the hard floors (564e1d1)

## 5.1.0 - 2026-08-18

### Fixes

- CJS reassignment exclusions and oracle gate restoration (c7b3ed0)

### Other

- Release UCN 5.1.0 reliability improvements (d7259af)
- Preserve callable factory alias return types (5385162)
- Preserve ESM namespace member ownership (94040cd)
- Improve CommonJS ownership and ambiguity guidance (6cdcc2e)
- Harden oracle gates and semantic identity (1d5b24f)

## 5.0.6 - 2026-08-13

### Maintenance

- harden mcp-publisher install against transient/upstream download failures (6575499)

## 5.0.5 - 2026-08-13

### Fixes

- block file disclosure outside project root in stacktrace (\#285) (f4303c8)

## 5.0.4 - 2026-08-12

### Fixes

- keep truncated MCP payload in the text block, retier usages/tests (\#284) (c53f5c8)

## 5.0.3 - 2026-08-12

### Fixes

- keyword-binding validation, router mount prefixes, surface trust (\#281-\#283) (56d16ab)

## 5.0.2 - 2026-08-12

### Fixes

- keep server.json inside MCP registry validation limits (ca4bde9)

## 5.0.1 - 2026-08-11

### Features

- harden UCN v5 prerelease reliability (a26919d)
- complete UCN v5 release-grade engine (d28e1ae)
- gate cross-command disagreements (de228f0)
- harden v5 agent workflows (d3008e1)
- release UCN v5 (c3700ae)

### Fixes

- pin Roslyn helper SDK selection to the 9.x band (32c2ad3)
- complete the C++ operator name canon engine+oracle; surface Roslyn build errors (ef13026)
- per-host-class throughput baselines; floors stay a reference-class claim (3d84936)
- state throughput budgets on reference hardware via a frozen host probe (ba2e7cb)
- make v5 performance evidence release-blocking (d3743aa)
- close final v5 release gaps (ac840b6)
- close v5 release-readiness audit (e84f112)
- mixed-language account contract + v4 command migration guidance (5a57266)
- v5 release-audit repair — 16 findings + verified remainder (9c25faa)
- close v5 agent trust gaps (32596ea)
- harden v5 agent trust surface (5b24314)
- align semantic commands and grep handoff (58eab11)

### Documentation

- absolute demo image URL so npm renders it (56d792d)
- link CI eval workflow instead of local reports (d4481aa)
- update README for v5 (072d5a8)
- restore the README visual product story (97b45da)
- make the README value-first (bd27979)
