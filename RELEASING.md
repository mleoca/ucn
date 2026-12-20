# Releasing UCN

Verify the release commit locally. GitHub independently runs the broad evaluation every Monday at 06:00 UTC. Pushing a tag starts Publish, so keep the tag local until the approval step succeeds.

## Release steps

Start from a clean, up-to-date main branch. Check `npm view ucn version` and choose the next version. Replace `X.Y.Z` in the commands below.

```sh
git switch -c release-X.Y.Z
npm version X.Y.Z
npm run release:verify
git push --no-follow-tags origin release-X.Y.Z
npm run release:approve
```

- `npm version` makes the commit and local tag. Check the changelog, lockfile, server and plugin versions before continuing.
- `release:verify` uses a temporary export of that commit, checks the working tree throughout and leaves your installed dependencies alone. It writes local evidence only. A new commit needs a new verification.
- `release:approve` checks the local receipt, version tag, GitHub commit and weekly results. Sign into `gh` as the personal repository owner with access to Actions and permission to write commit statuses. This is the one step that posts a [GitHub commit status](https://docs.github.com/en/rest/commits/statuses), under `ucn/release-local/v1`. Its description contains the version and the SHA-256 digest of the local receipt. The owner vouches for the run. Logs and reports stay on the computer.

After approval, confirm the release commit is still the tip of the branch. When ready to publish, run these commands.

```sh
git switch main
git merge --ff-only release-X.Y.Z
git push origin main vX.Y.Z
```

Publish checks the version and approval, audits production dependencies, then runs lint and the full test suite alongside the fast performance, semantic and consistency checks on preact-signals and httpx. It verifies approval again immediately before npm publication. The GitHub release and MCP Registry publication follow npm. Never move a published tag.

## What runs where

| Run | Coverage |
| --- | --- |
| Local verification | Production audit, clean install, performance in isolation, lint, tests with zero skips, ten-repository release gates, agent benchmark, all three compiler and test matrices, task outcomes and 320 pinned upstream changes |
| Scheduled or full manual Eval | Lint, tests and release checks, plus conservation, 47 pinned repositories and two rotating repositories. The ten release repositories get their stricter thresholds within the 47. Each matrix runs once. |
| Manual release rehearsal | One worker runs the audit, full trust gate and 320-change replay. Publish still runs its own tests. |

### Recovery and the first release

The latest scheduled Eval must pass. If it is still running, wait for it. If it failed or there is no scheduled result yet, fix the failure and dispatch the **full** board on the release commit or on the default branch. The recovery must start after the failed run finished. A full pass on the release commit also qualifies that commit.

```sh
gh workflow run eval.yml --ref release-X.Y.Z -f full=true
```

If local tools or owner credentials are unavailable and the weekly board is green, push only the release branch and use the smaller manual rehearsal.

```sh
gh workflow run eval.yml --ref release-X.Y.Z
```

Wait for the entire [Eval run](https://github.com/mleoca/ucn/actions/workflows/eval.yml) to succeed before pushing the tag. A passing manual run on the exact commit replaces local approval. A later unsuccessful or pending rehearsal on that commit blocks publication even if an owner status exists. Rerun all jobs after fixing an infrastructure failure. Missing evidence and API errors stop Publish without starting another evaluation.

A failed local retry invalidates the local receipt. It cannot revoke a status already posted. If a previously approved commit needs to be withdrawn, keep its tag local and post a failure under the same status context. A code fix always gets a new commit.

## Local setup and diagnostics

Use Node 24, npm, Git with a configured identity, tar and network access. Install the compilers, language servers and runners listed in [Eval](.github/workflows/eval.yml) and [matrix toolchains](.github/actions/matrix-toolchains/action.yml). Check that Go and gopls, Rust and rust-analyzer with rust-src, JDK 21 or newer, jdtls, Maven, .NET, clang++ and clangd are available. The [Python setup](.github/actions/python-witnesses/action.yml) pins pytest and pytest-mock.

Set `PYTHON` to the Python executable and `UCN_JS_TEST_MODULES` to the directory containing jest, vitest and mocha. Optionally set `UCN_TEST_TOOLS` to a search path for test runners, and `JAVA_HOME` and `JAVAC` for the JDK. These five variables may also be saved as string values in a JSON object at `$(git rev-parse --absolute-git-dir)/ucn-release/tools.json`. Use absolute paths. Environment variables take precedence.

Run `npm run release:verify -- --plan` to preview the work. The verifier prints its private results directory under `$(git rev-parse --absolute-git-dir)/ucn-release/<commit>/`. Each attempt has separate logs, reports and a timed `receipt.json`. If a forced shutdown left the empty `ucn-release/running` directory behind, first confirm the verifier and its children have stopped, then remove that empty directory with `rmdir` and restart verification.
