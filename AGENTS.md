# Repository Guidelines

## Project Structure & Module Organization
- `src/` contains the TypeScript CLI and server core that power the Debug MCP runtime.
- `packages/` hosts 19 workspace modules. Fourteen carry their own `src/` trees (`@debugmcp/shared`, `adapter-mock`, `adapter-python`, `adapter-ruby`, `adapter-javascript`, `adapter-rust`, `adapter-go`, `adapter-java`, `adapter-dotnet`, `adapter-cpp`, `adapter-cobol`, `adapter-dart`, `codelldb-common`, `mcp-debugger`); the other five — `codelldb-win32-x64`, `codelldb-linux-x64`, `codelldb-linux-arm64`, `codelldb-darwin-x64`, `codelldb-darwin-arm64` — are prebuilt CodeLLDB payloads with no TypeScript in them. A `packages/logs/` may linger in a checkout that ran pre-#637 builds (server logs now use the [state directory](docs/diagnostics.md)); it is not a package and not in the repository — `.gitignore`'s `logs/` rule covers it.
- `tests/` is grouped by scope: `unit/`, `core/unit/`, `adapters/*/`, `integration/`, `e2e/`, plus shared utilities in `tests/test-utils/` and fixtures under `tests/fixtures/`.
- `docs/` covers design notes; `examples/` hosts adapter recipes; `scripts/` stores CI helpers.
- Build artifacts land in `dist/`; recorded assets and Docker helpers live in `assets/` and `docker/`.

## Build, Test, and Development Commands
- `pnpm install` sets up the monorepo (respect the generated `pnpm-lock.yaml`).
- `pnpm build` compiles every package and emits the aggregated `dist/index.js`.
- `pnpm dev` launches the TypeScript entry point via `ts-node` for quick feedback.
- `pnpm test` performs a full build, ensures Docker images are ready, and runs Vitest across all suites.
- Targeted runs: `pnpm test:unit`, `pnpm test:integration`, `pnpm test:e2e`, `pnpm test:coverage`.
- `pnpm lint` runs ESLint over `src/**/*.ts`, `packages/*/src/**/*.ts`, `scripts/**/*.{js,mjs,cjs}`, and `tools/**/*.{js,mjs,cjs}` (the dev-proxy supervisor is production tooling; experimental probes go in `scripts/experiments/`, which is ignored). `pnpm lint:fix` runs the same globs with `--fix`.
- `pnpm typecheck` type-checks the shipped sources via `tsconfig.typecheck.json` (no build needed; the root `tsc -p tsconfig.json` checks nothing). `pnpm typecheck:tests` runs the per-file ratchet over the test trees against `tests/typecheck-baseline.json`; `pnpm typecheck:tests:update` re-records that baseline and `pnpm typecheck:tests:raw` emits unfiltered `tsc` output. `pnpm typecheck:all` runs both, and is the exact command pre-push and CI run.
- **Follow the dev-loop gate before pushing.** Branch pushes run fast static checks; tags-only pushes run a clean build and a reduced unit suite. See [CONTRIBUTING.md — Dev-Loop Gate](CONTRIBUTING.md#dev-loop-gate) for the canonical commands, CI triggers, merge checks and optional local suite runs.

## Coding Style & Naming Conventions
- Source files use ES modules, TypeScript strict mode, and two-space indentation; prefer `PascalCase` for classes, `camelCase` for functions, and `SCREAMING_SNAKE_CASE` for constants.
- Align new utilities with the patterns in `src/utils/` (utility modules — mix of pure functions and service classes — with explicit exports). Most new code, though, belongs in one of the two structural homes the server/session refactor created: MCP-facing work goes under `src/server/` (schema in `tool-schemas.ts`, one handler module per tool family in `src/server/handlers/`, dispatched by the `TOOL_HANDLERS` record in `handlers/index.ts`), and debug-operation work goes into a slice under `src/session/{launch,attach,breakpoints,execution,inspection,jvm,mirror}/` reached through `OperationsContext` (`src/session/operations-context.ts`) — not as a new method body in `session-manager-operations.ts`, which is a facade of thin delegates.
- ESLint (`eslint.config.js`) enforces TypeScript recommended rules, unused-variable patterns, and environment-specific overrides (e.g., relaxed rules for test files and mock utilities)—run it before opening a PR.
- Avoid default exports; monorepo packages rely on named exports for tree shaking and test isolation.

## Testing Guidelines
- Vitest drives all automated suites; place new core specs under `tests/core/` and adapter-specific cases alongside their adapter folder.
- Mirror filename patterns like `*.test.ts`; prefer descriptive names (`debug-session-manager.integration.test.ts`) over numeric suffixes.
- `pnpm test:coverage` produces Istanbul reports and triggers `analyze-coverage.js`; the thresholds in `vitest.config.ts` are enforced (statements 90, branches 80), so keep new code at or above them.
- Use `pnpm test:no-python` or `pnpm test:no-docker` only when the toolchain is genuinely absent — they set `SKIP_PYTHON_TESTS`/`SKIP_DOCKER_TESTS` and quietly stop exercising the very thing you may have changed.

## Picking Up an Issue

Claim an issue before starting work so contributors and agents can work in parallel without duplicating effort. Run the `gh` commands against `debugmcp/mcp-debugger`. Add `-R debugmcp/mcp-debugger` if your default repository is a fork.

- **Choose an open issue.** Run `gh issue list --state open --search "-label:in-progress -label:blocked"` to find candidates. Check `gh issue view <number> --comments` for an active claim.
- **Check for an existing PR.** Use `gh issue view <number> --json closedByPullRequestsReferences` to find linked PRs and `gh pr list --state open --search "#<number> in:title,body"` to find other mentions. Skip issues with an active claim or an open PR that covers the work.
- **Check for overlapping work.** Review issues labeled `in-progress` and check related issues for claims in the comments. Avoid work on the same code. If any issue with the same `cluster:*` label is claimed, treat the whole cluster as taken.
- **Claim every issue you take.** Run `gh issue edit <number> --add-label in-progress` for each one. If you cannot edit labels, leave a comment on each issue explicitly claiming it. Recheck for competing claims before starting work.
- **Start from the latest `main`.** Use the remote that points to `debugmcp/mcp-debugger` for `<remote>`. This is `upstream` in the [fork setup](CONTRIBUTING.md#initial-setup) and normally `origin` in a direct clone. Run `git fetch <remote> main`, then `git switch -c fix/<number>-<slug> --no-track <remote>/main`. The `--no-track` flag keeps the new branch from tracking `main`. Run `pnpm install` and `pnpm build` in that checkout to refresh dependencies and build output.
- **Test your own build.** The dev proxy serves the checkout named by `DEV_PROXY_ROOT` (see `tools/dev-proxy/README.md`). When you work in a second checkout or a git worktree, call `dev_server_status` and confirm that `projectRoot` is the checkout you are editing before you trust a live test.
- **One pull request per claim.** Put `Closes #<number>` in its description for every issue the claim covers.
- **Release what you drop.** If you stop without opening a pull request, remove any `in-progress` label you added with `gh issue edit <number> --remove-label in-progress`. On each issue, including ones claimed only by comment, say that you are releasing the claim, what you found and why you stopped.
- **`blocked`** marks an issue that waits on a maintainer decision or an upstream fix. Do not pick it up. If an issue you claimed turns out to need such a decision, ask in a comment and release it instead of deciding it yourself.

## Commit & Pull Request Guidelines
- Follow the existing history: short present-tense subject lines (`feat(scope): ...`, `chore: ...`) with details in the body when needed.
- Run `scripts/safe-commit.sh` (or the `pnpm commit:safe` alias) before pushing — this checks the working copies of files staged as added, copied or modified and refuses to commit if the personal-paths check fails. The pre-commit hook runs the same check and preserves its failure status. Use `--skip-tests` to pass `git commit --no-verify`, which bypasses pre-commit and commit-msg verification — including the personal-paths check, staged build-artifact and `.tgz` guards, and docstar in pre-commit — while the wrapper selects paths from the index as it stands before Git runs and checks their working copies. Stage the intended files first; flags such as `-a` can add files after the wrapper's check. Note that `--no-verify` on a *commit* skips none of the push hook's static checks; see the [Dev-Loop Gate](CONTRIBUTING.md#dev-loop-gate) for local and CI checks.
- PRs should describe behavior changes, reference GitHub issues or roadmap items, link relevant artifacts (logs, screenshots), and highlight test commands executed.
- Update affected docs or examples alongside code so downstream agents stay in sync.
