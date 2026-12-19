# Test selection

## Which tests should I run?

Start with `ucn tests <handle>` for direct links. `ucn show <handle> --sections=tests` uses the same direct selection. Use `--calls-only` on direct `tests` for invocations. Otherwise a linked site can be a callable reference, read of a property, or nested type annotation or qualifier. Imports, strings and matching test titles help discovery but cannot establish a call.

Use `ucn tests <handle> --depth=3` to include tests linked through callers. The depth counts hops through callers before inspecting their immediate test sites. The displayed distance includes the final link to the test, so a direct link is one hop. A path through two callers to a test is three hops.

- Read **both** the statically linked files and the files under `POSSIBLY AFFECTED`. The latter have paths with one or more uncertain edges. A file can have different sites in both groups. A highly ranked possible link still needs review. See [the command reference](commands.md#tests) for ranking and subprocess candidates.
- A confirmed path establishes static relationships. A test of a caller can take a branch that skips the target. Check the test's inputs and assertions and use runtime coverage where needed. A missing static link leaves a gap to investigate.
- `check` selects tests by changed declaration and counts a test only once across the changes. `Run tests` gives the available runner commands.

## Units, counts and selectors

A test unit is identified by file, enclosing suites, name and line. Two declarations can have the same title. UCN uses the physical call position, including when several tests or functions share a line. Runner evidence can identify test code in a file with a nonstandard name.

The direct listing puts a `[test]` row above its sites. Unverified sites have a reason and the enclosing test when known, but contribute no confirmed link or run command. An inherited test appears in the file of the class that runs it, with `[inherited]` and `inheritedFrom` pointing to its declaration. When an override might supply the body, an edit to either body can select the test.

| Output | How to read it |
|---|---|
| `N tests` | Listed tests excluding skipped declarations. |
| `at least N` (`moreTests`) | The file may contain other tests or a declaration can stand for several cases. |
| `K conditional` (`conditionalTests`) | K of the counted tests may not run under this configuration or control flow. |
| `run:` | File command. Go selects the package. Cargo selects the module and its descendants. |
| `run test:` (`units[].selector`) | Selector for a specific unit, withheld when neighboring units cannot be distinguished. |
| `no command:` or `selectorWithheld` | The runner or the selection cannot be established. Check the given reason and the project's own test instructions. |

Helpers, fixtures and setup files with no test or runner appear as support. Python modules pytest would skip at collection can also appear as support. Run the tests that load them. A file selected by a Node test script or Node's default discovery can itself be a test even with no test declaration.

Commands require evidence from runner imports or the nearest manifest. UCN models pytest, node:test, Jest, Vitest, Mocha, go test, cargo test, dotnet test and Maven. A command selects what to run. The runner determines the outcome.

## Why a command was withheld

UCN reads data such as pytest options and naming rules, Jest roots and path patterns, Vitest's directory and Mocha script loading. It accepts a code configuration only when it can establish one unmodified literal object with one export, no other use of the binding, no local function call and only modeled or inert keys. A wrapping `defineConfig` must resolve to the runner package. YAML requires one key per line. With unread runner options, UCN can still list declarations without commands.

| Cause | Reasons |
|---|---|
| Runner identity or environment | `no-runner-evidence`, `runner-not-modeled`, `ambiguous-runner`, `runner-config-not-read`, `runner-options-not-read`, `outside-runner-config`, `deselected-by-options`, `loader-unknown` |
| Unit identity | `name-not-literal`, `name-not-selectable`, `name-not-unique`, `generated-cases`, `declared-indirectly`, `defined-conditionally`, `path-not-unique` |
| Builds and switches | `build-constraint`, `conditional-compilation`, `collection-switch`, `custom-targets`, `target-unknown` |
| Inheritance and lookup | `constructor-not-read`, `base-not-resolved`, `signature-not-resolved`, `reported-again` (MSTest can report a hidden inherited test twice), `declared-in-a-base-class` (Maven's filter misses inherited TestNG tests) |
| File commands | `collection-switched-off`, `conditional-tests`, `no-test-class` (Maven), `outside-runner-root`, `no-package-manifest` (Cargo), `selector-failed` |

For JavaScript tests, `name-not-unique` means the same filter can run a second test or a whole suite. Node checks both a bare name and a trimmed path through ancestor suites. Jest compares names without regard to case. Empty names and titles with control characters can produce unusable command lines, so UCN marks them `name-not-selectable`. A file command can still run the suite. Verify the file path first if Vitest reports `path-not-unique`. Its substring filter can also match another file below its configured test directory.

Commands are joined only where selection is preserved. Mocha files with focus run separately. A pytest hook affecting a whole run keeps files beneath that conftest separate from those outside it.

## What makes a count uncertain?

**Skipped tests** include declarations with no body, explicit skip or ignore marks, cases excluded by runner focus or pytest options such as `-m` and `--deselect`. An empty or null reason alone does not skip. A true `xfail(run=False)` condition skips and an unknown condition makes the test conditional.

**Rows.** A parameterized test usually runs once per selected row. An empty table or one with every row skipped can leave a test skipped. Examples include an empty `it.each`, an empty `@ValueSource`, `@ParameterizedTest` without a source, `pytest.param(..., marks=pytest.mark.skip)`, `[InlineData(..., Skip = "...")]` and `[TestCase(..., Ignore = "...")]`. Dynamically computed tables such as `@MethodSource`, `[MemberData]`, `[TestCaseSource]`, `[DynamicData]`, TestNG providers and `it.each(rows())` can leave execution conditional.

**Lower bounds.** UCN reports `at least` for uncertain collections or multiple cases per declaration. Examples include parametrization, theories, computed titles, declarations inside loops or functions, Rust macros and macro attributes, unknown base classes, indirect test declarations, JUnit 4 `@RunWith`, `@RepeatedTest`, TestNG `invocationCount`, NUnit `[Repeat]`, `[Values]`, `[Range]` and repeated `[TestFixture(...)]` arguments.

**Conditional tests** can depend on branches, unknown marks or writes, unrecognized decorators, unresolved setup, compile-time attributes or runtime options. Project annotations carry recognized marks they declare. Rust conditional attributes remain visible and can prevent exact selection. A Go `TestMain` may skip the run.

## Runner details

### Python

The last module or class write determines pytest collection. Rebinding a definition to `None` removes it. Imported tests, project star imports and aliases such as `test_b = test_a` can add tests in the importing module. Dynamic names, unknown star imports or collection switches can make counts lower bounds.

`__test__ = False` suppresses a class and its subclasses. Literal `True` can enable a class or function regardless of its name. The switch belongs to the object. If a module changes an imported object's switch, its own collection uses the change and its command runs separately. Collection elsewhere may depend on import order. Indirect switch writes through aliases, members or `setattr` can make previously disabled tests conditional. The last `pytestmark` value matters too.

pytest checks the first binding of `__init__` and `__new__` in class lookup order. Assigning the original `object` constructor back can restore collection. A custom constructor prevents it, and an unresolved one can make it conditional. `typing.Protocol` contributes a constructor. UCN recognizes unittest classes through project bases that resolve to `TestCase` or an external class named like one. In the absence of other tests, unittest uses the nearest `runTest`.

Fixtures requested directly, by `usefixtures`, automatically or through other fixtures can affect execution, as can setup methods, module-level skips, conftest hooks and project-declared plugin hooks. Whole-run hooks affect the runner directory. Potentially decisive hooks skip, raise, yield, return a meaningful value or use runner objects beyond recognized read-only operations. UCN follows setup skips within a module and one project module further.

A table on an autouse fixture or its dependency, or a `pytest_generate_tests` hook, can make counts lower bounds. A unittest test under a parametrized fixture is conditional because pytest can report an error. For row values UCN follows single module bindings, local functions and project imports including re-exports and star imports. Written values, classes, builtins and package call results can count as plain rows.

### JavaScript and TypeScript

UCN checks runner bindings through lexical scopes, writes and re-exporting modules. A shadowing parameter or local, a reassignment or an unrelated import can invalidate a match. Calls through unresolved names, passing runner functions elsewhere or invoking helpers in another module can introduce unlisted tests. Conditional paths include branches, handlers, loops and code after `return`, `throw` or `process.exit` in the same function. A surrounding suite setup hook that can skip, or whose body is unknown, may prevent execution.

### Java and C#

Runner attributes and annotations need the right package or namespace. UCN follows inheritance and the language's type lookup, including import aliases and enclosing classes. Override signatures distinguish overloads. Java compares erased parameters and type parameter bounds. C# accounts for type arguments at each nesting level, arrays, tuple elements, nullable types and `ref`. For example `int` and `System.Int32` coincide while `int?` differs. Unknown external bases, type parameters or inherited nested types can leave a signature unresolved. An explicit `override` or `@Override` can establish a unique ancestor method by name and parameter count.

- **JUnit 3 and 4.** A parameter or return value rules out an ordinary JUnit 3 test. Under the standard JUnit 4 runner, a non-public, static, parameterized or value-returning `@Test` method can invalidate the whole class and derived classes. Custom or potentially inherited `@RunWith` makes such cases conditional. An unmarked override can run under the nearest inherited mark.
- **JUnit 5.** An unmarked override removes the test. Generic methods can be conditional where reflection accepts an overriding method by argument compatibility. Private, static and value-returning methods are excluded. Plain `@Test` with parameters can require an unseen supplier.
- **TestNG.** A class-level `@Test` includes public methods and those in derived classes. Marked methods can be static or non-public. An inherited mark can run the overriding body only where Java permits overriding. Private methods keep their own bodies and package-private methods can be replaced only in the same package. `enabled=false` or zero invocations skip. Parameters without a provider, non-void results or unknown annotation members can leave execution conditional.
- **NUnit and MSTest.** Unmarked overrides can remove inherited tests. Under NUnit, hiding with `new` keeps the base test and a static test runs only on its own class. MSTest selects one method per name, excludes static tests and requires `[TestClass]` on the executing class.
- **xUnit.** A base mark can execute an overriding body. Static tests run in each inheriting class.

Class disable and ignore marks affect nested classes. TestNG's `@Ignore` also reaches subclasses. A setup method or xUnit constructor that throws, skips, ignores or asserts an assumption can prevent execution.

## Limits

C, C++ and HTML have no test-unit model. A reference can still be found in a test file. UCN does not execute external packages, presets, runner plugins or global setup files. It may miss effects several modules away, imported row factories, cross-module constructor changes and using aliases of constructed types, arrays or tuples. Type lookup assumes compilable code and project-declared types within their declared namespaces. Use the runner's own collection and execution output to resolve uncertain cases.
