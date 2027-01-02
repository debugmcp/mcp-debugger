# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

mcp-debugger is a Model Context Protocol (MCP) server that provides step-through debugging capabilities for AI agents. It acts as a bridge between MCP clients (like Claude) and debug adapters, enabling structured debugging operations through JSON-based tool calls.

The project uses a **monorepo architecture** with dynamic adapter loading, allowing language-specific debug adapters to be developed and deployed independently.

## Monorepo Structure

```
mcp-debugger/
├── packages/
│   ├── shared/             # Shared interfaces, types, and utilities
│   ├── codelldb-common/    # Shared CodeLLDB vendoring/resolution (rust + cpp + cobol)
│   ├── adapter-python/     # Python debug adapter using debugpy
│   ├── adapter-ruby/       # Ruby debug adapter using rdbg (debug gem)
│   ├── adapter-javascript/ # JavaScript/Node.js adapter using js-debug
│   ├── adapter-rust/       # Rust debug adapter using CodeLLDB
│   ├── adapter-go/         # Go debug adapter using Delve
│   ├── adapter-java/       # Java debug adapter using JDI bridge
│   ├── adapter-dotnet/     # .NET/C# debug adapter using netcoredbg
│   ├── adapter-cpp/        # C/C++ debug adapter using CodeLLDB
│   ├── adapter-cobol/      # COBOL debug adapter using GnuCOBOL + CodeLLDB behind a Node DAP shim
│   ├── adapter-dart/       # Dart/Flutter debug adapter using the SDK's own debug adapters behind a TCP-to-stdio bridge
│   ├── adapter-mock/       # Mock adapter for testing
│   └── mcp-debugger/       # Self-contained CLI bundle (npx distribution)
├── src/
│   ├── adapters/          # Adapter loading and registry system
│   ├── container/         # Dependency injection container
│   ├── proxy/             # DAP proxy system
│   └── session/           # Session management
└── tests/                 # Comprehensive test suite
```

### Package Details

- **@debugmcp/shared**: Core interfaces and types used across all packages
- **@debugmcp/codelldb-common**: Shared CodeLLDB vendoring, resolver, and spawn glue (used by the rust, cpp and cobol adapters)
- **@debugmcp/adapter-python**: Python debugging support via debugpy
- **@debugmcp/adapter-ruby**: Ruby debugging support via rdbg (debug gem)
- **@debugmcp/adapter-javascript**: JavaScript/Node.js debugging support via js-debug
- **@debugmcp/adapter-rust**: Rust debugging support via CodeLLDB
- **@debugmcp/adapter-go**: Go debugging support via Delve
- **@debugmcp/adapter-java**: Java debugging support via JDI bridge
- **@debugmcp/adapter-dotnet**: .NET/C# debugging support via netcoredbg
- **@debugmcp/adapter-cpp**: C/C++ debugging support via CodeLLDB (launch + attach-by-PID)
- **@debugmcp/adapter-cobol**: COBOL debugging support via GnuCOBOL (`cobc`) + CodeLLDB behind a Node DAP shim that serves COBOL-shaped scopes/values from the compiler's dump metadata (launch + attach-by-PID)
- **@debugmcp/adapter-dart**: Dart/Flutter debugging support via the SDK's own debug adapters (`dart debug_adapter [--test]`, `flutter debug-adapter [--test]`) behind a TCP-to-stdio bridge; nothing vendored (launch + attach by VM-service URI)
- **@debugmcp/adapter-mock**: Mock adapter for testing and development
- **@debugmcp/mcp-debugger**: Self-contained CLI bundle for npm distribution (npx-ready)

## Key Commands

### Building and Development

**IMPORTANT: This project uses pnpm, not npm.** The `workspace:*` protocol in dependencies requires pnpm. Run scripts via `npm run <script>` (which delegates to pnpm) or use pnpm directly.

```bash
# Install dependencies (including workspace packages)
pnpm install

# Build all packages and main project
npm run build

# Build specific packages
npm run build:shared
npm run build:adapters       # Build mock + python + ruby adapters
npm run build:adapters:all   # Build all adapters including JavaScript
npm run build:packages       # Build all packages in correct order via build-packages.cjs

# Clean build
npm run build:clean

# Development mode with watch
npm run dev

# Start the server (after building)
npm start
# or
node dist/index.js

# Run with specific transport modes
node dist/index.js                          # STDIO mode (default)
node dist/index.js http -p 3001             # Streamable HTTP mode, on 127.0.0.1 (add --bind 0.0.0.0 --allowed-host <name> for other machines)
```

### Testing

```bash
# Run all tests
npm test

# Run specific test suites
npm run test:unit         # Unit tests only
npm run test:integration  # Integration tests only
npm run test:e2e         # End-to-end tests only

# Run tests with coverage
npm run test:coverage
npm run test:coverage:summary  # Show coverage summary

# Run tests in watch mode
npm run test:watch

# Run a specific test file
npx vitest run tests/unit/session/session-manager.test.ts

# Run smoke tests for quick validation
npm run test:e2e:smoke
```

### Code Quality

```bash
# Type-check the shipped sources (src + packages/*/src) and the compile-only contracts in tests/typecheck; no build needed
npm run typecheck

# Type-check the tests against the per-file ratchet in tests/typecheck-baseline.json
npm run typecheck:tests
npm run typecheck:tests:update  # re-record the baseline (see the note below)
npm run typecheck:tests:raw     # raw tsc output for tsconfig.spec.json
npm run typecheck:tests -- --allow-improvement  # CI/Dependabot only (see the note below)

# Both of the above. This is the exact command CI and pre-push run.
npm run typecheck:all

# Lint code (includes the typed language-branch rule; see the note below)
npm run lint

# Fix linting issues automatically
npm run lint:fix

# Structure check (~7 s; CI runs it after the type-check): the contract ratchet against
# tests/structure-baseline.json, and the comment on every language branch
npm run structure:check
npm run structure:update        # re-record a reduction or a rename (see the note below)
npm run structure:update -- --accept-growth "<why>"  # accept growth, with its reason
npm run structure:check -- --list  # print every member with its engines, every branch with its reason

# Check for personal paths (pre-commit hook)
npm run check:personal-paths
npm run check:all-personal-paths  # Check all files
```

Note: the root `tsc -p tsconfig.json` checks nothing (it is a solution-style config with
`"files": []`), which is why `typecheck` uses `tsconfig.typecheck.json` (#562).

The test ratchet fails in both directions:

- **A count went UP** — you introduced type errors. Fix them. Re-recording the baseline
  is the exception, not the remedy: do it only when the new errors are genuinely
  unavoidable (say, an existing pattern the PR merely extends), and say so in the PR.
- **A count went DOWN, or a test file was removed** — that is progress, but the baseline
  is now stale. Run `npm run typecheck:tests:update` and commit
  `tests/typecheck-baseline.json` in the same PR.

Failing on a decrease is what keeps the recorded numbers honest; the ceiling only ever
moves down. The one exception is `--allow-improvement`, which warns on a decrease instead
of failing: CI passes it only for PRs *authored by* Dependabot, which cannot commit a
refreshed baseline. Never use it locally or on a human PR.

That exception has a known cost, accepted deliberately: a Dependabot PR whose bump makes
the suite type-cleaner can auto-merge with a stale `tests/typecheck-baseline.json`, and
auto-merge pushes with `GITHUB_TOKEN`, which suppresses push CI on main — so nothing
downstream refreshes it. **The next human PR is the documented remedy**: it will fail the
ratchet on a decrease, and `npm run typecheck:tests:update` + committing the baseline is
the fix. To make that predictable rather than a surprise, the dependabot run prints a
`::warning` annotation on the baseline file and a job-summary line saying exactly this.

If the script refuses to read `tests/typecheck-baseline.json` at all (invalid JSON, the
wrong shape, a negative or non-integer count, a path outside the test trees), it exits 2
and tells you to **delete the file first**: `--update` reads the baseline before writing
one, so a corrupt file blocks its own repair.

Two kinds of structural debt are guarded, each by the tool that is the authority for its facts: the adapter contract and language branches.

**The adapter contract: `scripts/check-structure.mjs`** (`structure:check`, a CI step after the type-check). It counts two measures:
- `AdapterPolicy` members, read from the type checker's view of the type, plus the optional fields of what a zero-argument member returns;
- the members only one engine's policy uses, read from the engines' real policy objects (loaded from source with esbuild), with each descriptor getter called and its result read on darwin, linux and win32 in turn.

Each check reports one of four results:
- **Growth** fails, and is the only result called debt. It names the new items and says what to do instead. `structure:update` refuses growth. Only `--accept-growth "<why>"` records it, writing each accepted item and the reason into the baseline so the PR's diff shows both. Use it only when the growth is unavoidable.
- **A reduction** fails as progress: run `npm run structure:update` and commit `tests/structure-baseline.json` in the same PR.
- **A rename with an unchanged total** passes with a notice that nothing grew. Re-record to keep the item lists current.
- **An analysis that cannot be done** exits 2: a source that does not parse or type-check, a policy that cannot be loaded or throws, an anchor that has moved. A corrupt baseline is also refused: restore it from main, since `--update` needs the old counts to know what grew.

It does not see a placeholder: a required member that other engines fill with a no-op or a stub counts as used by all of them (issue #1356). It also does not see a value captured from `process.platform` when a module loads, because only getters are re-run per platform.

**Language branches: the lint rule `structure/language-branch`** (`scripts/eslint-plugin-structure.mjs`, run by `npm run lint` on `src/` and `packages/shared/src/`, except the policy files listed by path in `languageBranchExempt` in the root `eslint.config.js`). It reads types. It reports these when an operand has the language type (`DebugLanguage`, found where it is declared, or a union of its values as string literals such as `` `${DebugLanguage}` ``):
- a comparison or `case` against one specific language;
- a membership test (`includes`, `has`, `indexOf`, `in`);
- an index.

Membership is also caught when the method is named by a string-literal key (`list['includes']`).

**The rule's boundary:**
- It recognises an operand whose type is the language type (the enum, one of its members, or a union of its values as string literals), a nullable form of it, an intersection one of whose parts is it, or a type parameter constrained to one of these. A union counts only when every member of it is a language value (`null`, `undefined` and `void` aside): a union that mixes the language type with another type, such as `DebugLanguage | number`, is not recognised.
- A language widened to a plain `string` is not recognised (a parameter, a cast, `AdapterPolicy.name`). It is invisible to the rule until it is typed: give it `DebugLanguage` or `` `${DebugLanguage}` ``. The rule reads the type the checker resolves for the operand, so a mapped or a conditional type counts when it resolves to the language type.
- A branch form outside the rule's list is not reported, for example a membership test through a function (`Reflect.has(table, language)`).
- The rule counts places, not the languages a place names: a language added to an already-commented list needs no new comment.

A branch that stays carries, on the line directly above it, exactly `// eslint-disable-next-line structure/language-branch -- <what it is for; what would remove it>`. Those comments are the ratchet, and there is no baseline.

**No comment can silence the check.** An ESLint directive can switch any rule off, so the policy is enforced by `structure:check`, not by the lint run.

**How `structure:check` finds the sites.** It runs ESLint itself:
- with the root `eslint.config.js` named explicitly (`overrideConfigFile`);
- over the files the `lint` script lints, read from `package.json`;
- with only this rule on and inline configuration ignored (`allowInlineConfig: false`).

That lists every site, whatever the comments say. The `lint` script pins the same file with `--config eslint.config.js`, so neither entry point looks a configuration up from a file's directory, and a nested `eslint.config.*` changes neither.

**When it fails.** Each failure names the file, the line and the form the comment must take:
- a site whose line above has no comment token of exactly that form. The comment is read by the parser ESLint uses (template text and a `//` inside a block comment are not comments) and by ESLint's own directive parser;
- a reason shorter than 4 words or 24 characters (a sentence, not a token);
- two sites on one line;
- a file of the scope that is not linted with the rule on as an error in the configuration ESLint resolves for it: the guard's scope was narrowed. The scope is every source file of the TypeScript program under `src/` and `packages/shared/src/` (whatever its extension; declaration files and anything under a `node_modules` directory aside), except the files listed by path in `languageBranchExempt`. A file becomes exempt only by being added to that list, never by its name. A listed path that is no file of the program fails too.

**What is left to other checks:**
- a lint script it cannot read, one that does not pin the configuration, or an ESLint run that fails, exits 2;
- `npm run lint` still has to pass, so the comment really is what suppresses the report;
- a stale comment is an error there (`reportUnusedDisableDirectives`).

**What the guard is, and exactly what it checks:**
- **The guard.** It exists so that structural debt is not added unnoticed. It is not a security boundary. Its own files (the root `eslint.config.js`, `scripts/check-structure.mjs`, `scripts/eslint-plugin-structure.mjs`, `tests/structure-baseline.json`) are the guard, and a change to one of them is reviewed as a change to the guard.
- **Sites.** A site is what the rule reports when ESLint runs with inline configuration ignored, within the rule's boundary above. What lies outside that boundary is not promised.
- **Scope.** Every source file of the TypeScript program under `src/` and `packages/shared/src/` is linted with the rule on, except the files listed by path in the configuration. Declaration files and anything under a `node_modules` directory are not source files of the scope.
- **Comments.** Every site carries its own directive with a reason. No comment, no nested configuration and no ignore file removes a site from the list.
- **The audited result** is `npm run lint` and `npm run structure:check`. A bare `npx eslint <file>` run from a subdirectory looks its configuration up from there, and can differ.

**A session's state is not guarded here in any form:** a direct assignment, a call of the store's setter, or a new call of the state gate. That is tracked in #1362.

### Docker

```bash
# Build Docker image
npm run docker-build
# or
docker build -t mcp-debugger:local .

# Test container locally
npm run test:e2e:container

# Run container
docker run -v $(pwd):/workspace mcp-debugger:local
```

### GitHub Actions Testing (Act)

```bash
# Test GitHub Actions locally using Act
# NOTE: the act:* scripts invoke scripts\act-runner.cmd and are Windows-only;
# on Linux/macOS run `act` directly with the equivalent flags.
npm run act:check    # Verify Act is installed
npm run act:lint     # Run lint job
npm run act:test     # Run test job (Ubuntu)
npm run act:test:all # Run all test jobs
npm run act:full     # Run full CI workflow
```

## Path Handling Policy 🚨 CRITICAL

**The project uses a TRUE HANDS-OFF approach to path handling:**

1. **Accept all paths as-is** - No interpretation of Windows vs Linux paths
2. **Path resolution and existence checking** - For immediate LLM UX feedback (`SimpleFileChecker`)
3. **Container mode: Simple prefix** - Only `/workspace/` prepend for existence checks
4. **Pass resolved effective paths** - `src/server.ts` validates paths via `SimpleFileChecker` and passes the resolved `effectivePath` to SessionManager
5. **No cross-platform logic** - Avoids unsolvable edge cases and complexity

**Key Files:**
- `src/utils/simple-file-checker.ts` - Path resolution (via `resolvePathForRuntime`), relative-path rejection in host mode, and file existence checking
- `src/server.ts` - Uses SimpleFileChecker for validation, passes the resolved `effectivePath` to SessionManager

**Rationale:** Cross-platform path handling is theoretically impossible due to ambiguous edge cases. The debug adapter and OS know best how to handle paths for their environment.

## Architecture Overview

The codebase follows a **layered architecture with dependency injection** and **dynamic adapter loading**:

### Core Components

1. **MCP Server Layer** (`src/server.ts`, `src/server/`, `src/index.ts`)
   - Entry point for MCP protocol communication
   - `src/server.ts` is the composition root and the shared core (`DebugMcpServer`: dependencies, lifecycle, session validation, breakpoint gating, the public facade methods, the `NotificationHub`); it implements `ToolContext` and passes itself to the handlers. It owns no SDK `Server`: `src/server/protocol-facade.ts` (`createProtocolServer(core, { era, deliver })`) builds one cheap SDK `Server` per connection or request over the core, and `src/server/notification-hub.ts` fans the coalesced `resources/updated` pings and `resources/list_changed` out to every facade's sink (issue #1025)
   - `src/server/` holds the tool schemas (`tool-schemas.ts`), argument coercion (`tool-arguments.ts`), the tools/call dispatch wrapper (`tool-dispatch.ts` over `handlers/index.ts`), argument validation (`tool-validation.ts`), result envelopes and the session-error catch helpers (`tool-result.ts`), one handler module per tool family (`handlers/*.ts`) over their shared helpers (`handlers/shared.ts`), and the resource (`output-resources.ts`) and prompt (`prompts.ts`) handlers
   - Supports STDIO and Streamable HTTP transport modes, both in both protocol eras (issue #1025): `stdio` is served through the SDK's `serveStdio(factory, { transport })`, which pins a connection to the era its opening message chose (2026-07-28 for a `server/discover` probe, 2025-11-25 and earlier for `initialize`); `http` routes each request with the SDK's `isLegacyRequest` — a POST carrying the 2026 per-request envelope goes to a strict `createMcpHandler(factory, { legacy: 'reject' })` behind `toNodeHandler` (one facade per request, sessionless), everything 2025-shaped to the sessionful app as before. One core per process in both: on `http` every MCP session is a facade over the same debug sessions (the id is the capability; one process per agent is the isolation), a debug session outlives the MCP session that created it and ends by its own close, its program ending, or the server exiting. The per-debug-session idle policy is the operator's opt-in (`MCP_DEBUG_SESSION_IDLE_MS`, off by default on every transport; sweep `MCP_DEBUG_SESSION_IDLE_SWEEP_MS`): when set, an abandoned session tree is closed unless a client is attending the process (a 2025 session's open SSE stream, or a 2026-07-28 client's open `subscriptions/listen` stream), `list_debug_sessions` rows show `idleMs`/`expiresInMs`, and a call naming a session the policy closed answers `closedBy: "idle-policy"`. A call in flight holds its tree (issue #1127): `SessionManagerCore.holdForCall` stamps the tree's clock, holds the tree, and its release stamps again, so the window starts over when the call answers; the dispatch (`src/server/tool-dispatch.ts` `holdForTheCall`) takes it for every tool that names a session and makes a call that arrives during the sweep's close wait for it, and `create_debug_session` takes it around its inline attach. A session outside the caller's owner scope is hidden from the call's lookups (`src/session/session-scope.ts`), so every tool answers it as an unknown id. The HTTP reapers (`MCP_HTTP_STALE_SESSION_MS`, `MCP_HTTP_STREAM_LOST_SESSION_MS`) reap abandoned MCP sessions only (issue #1025)
   - Dynamically discovers available language adapters

2. **Adapter System** (NEW)
   - **AdapterRegistry** (`src/adapters/adapter-registry.ts`): Manages adapter lifecycle
   - **AdapterLoader** (`src/adapters/adapter-loader.ts`): Dynamically loads adapters on-demand
   - **Language Adapters** (`packages/adapter-*`): Language-specific implementations
   - Supports both pre-registered and dynamically loaded adapters

3. **SessionManager** (`src/session/`)
   - Central orchestrator for debug sessions, implemented as a 4-class inheritance hierarchy:
     - `SessionManagerCore` (`session-manager-core.ts`): Lifecycle, state management, event handling, dependency wiring
     - `SessionManagerData` (`session-manager-data.ts`): Data retrieval (variables, stack traces, scopes) and adapter policy selection via `selectPolicy()`
     - `SessionManagerOperations` (`session-manager-operations.ts`): Debug operations facade (~350 lines): the tunables, the `OperationsContext` wiring, the collaborator fields, and one-line delegates — no operation body lives here any more
     - `SessionManager` (`session-manager.ts`): Final composition class that extends SessionManagerOperations. Implements `handleAutoContinue(sessionId)` which auto-continues past entry breakpoints when `stopOnEntry=false`
   - `SessionManagerOperations` is itself a facade over per-slice collaborators, wired as protected fields and always reached at call time (`this.breakpoints.…`):
     - `launch/proxy-launcher.ts` (`ProxyLauncher.start(session, request)`, the one proxy launch both launch and attach go through): preparation that writes nothing to the session — `prepareLaunchInputs` (run directory, port, config assembly) and `prepareAdapter` (adapter creation under an `AdapterLease`, the configuration transform, the toolchain verdict, executable resolution, `ProxyConfig` assembly, returned as a `LaunchPreparationRecord` on success and failure alike) — then `start()` commits the record and transfers the lease to the ProxyManager; `launch/proxy-failure-diagnostics.ts` (`failProxySetup`/`logProxyFailure`): the shared failure teardown and record
     - `launch/debug-launcher.ts` (`DebugLauncher`): `startDebugging`, `restartDebugging`, and the dry run (issue #812) — a query answered right after the toolchain gate, before any teardown or reset, from the ProxyLauncher's preparation and `launch/spawn-command.ts` (`describeSpawnCommand`, the policy's spawn config rendered the way the worker used to log it), with the session left exactly as it was; `launch/launch-readiness.ts` (`waitForLaunchReadiness`): the two post-handshake waits, both on the session's state (`waitForSessionState`) — until the program is launched (`launchReadyCeilingMs`, 30 s; covers a `stopOnEntry` launch's entry stop), then a short hold for its first stop (`launchHoldMs`, 1 s, the same for every adapter and whatever is armed; issues #823/#826) — reported as an outcome, with a `beforeHold` hook the launcher uses to re-send breakpoints that changed while the launch was starting (issue #851); `launch/launch-arming.ts` (`describeLaunchArming`): what the launch has armed, read when the answer is built — it words the `pending: true` answer and no longer decides how long the launch waits
     - `attach/attach-controller.ts` (`AttachController`): `attachToProcess`, `detachFromProcess`; `attach/attach-verification.ts` (`verifyAttachThreads`, `pauseAfterAttach`): the thread poll and post-attach pause that make PAUSED real before it is reported
     - `breakpoints/breakpoint-controller.ts` (`BreakpointController`): set/remove/clear plus the replace-all DAP re-sends
     - `breakpoints/anchor-resolution.ts` (`reresolveAnchors`) and `breakpoints/launch-warnings.ts` (pure warning builders)
     - `execution/execution-controller.ts` (`ExecutionController`): stepping (table-driven over `STEP_KINDS`), continue, pause, thread list, `waitForStop`; `execution/session-state-wait.ts` (`waitForSessionState`): the one level-triggered wait on a session's state — it re-reads the state in a microtask after each change (`OperationsContext.onStateChange`, fed by `_updateSessionState`), so an entry stop the core auto-continues within one call stack is never reported (issue #849)
     - `inspection/stop-anchor.ts` (`selectStopAnchor`: the one verdict on which thread a stop is anchored on, shared by the attach controller and the frame-anchor resolver — a `pause` reported on a thread with no program frame moves to the first sibling whose stack reaches the program and says so; breakpoint/step/exception/entry stops never move; issues #904/#898), `inspection/stop-location.ts` (`describeStopLocation`: the one landing read behind the pause, step, wait_for_stop, attach and launch answers — a `start_debugging`/`restart_debugging` that is paused when it answers reads it too, issue #951 — `location`, and `threadId`/`note` when the answer is anchored off the reported thread or no frame is program code; the landing also carries its resolver read internally as `StopLanding.stackResult`, which `inspection/stop-snapshot.ts` (`composeStopSnapshot`, issue #982) turns into the bounded `snapshot` — exception from the redacted stop record, top ≤3 frames, locals via `extractLocalsFromResolved` under `snapshotLocalsLimits` and the `snapshotLocalsTimeoutMs` tunable — that every PAUSED arrival answer carries (entry stops, dry runs, pending answers and the pause "Already paused" fast path carry none; `DEBUG_MCP_NO_SNAPSHOT` opts out, explicit variable-access mode withholds locals); the handlers hoist the landing fields and the snapshot through `handlers/shared.ts` `hoistStopLanding` — attach included (issue #982 parity) — which also reads the line context and the stale-build sentence and dedupes the snapshot out of the embedded `data`), `inspection/expression-evaluator.ts` (`ExpressionEvaluator`), `jvm/redefine-classes-controller.ts` (`RedefineClassesController`), `mirror/mirror-controller.ts` (`MirrorController`)
   - Collaborators see the facade through `OperationsContext` (`operations-context.ts`), whose members are late-bound arrows and getters — never captured references — so reassigning a facade method or writing a tunable on a live instance is visible to them; each takes the narrowest `Pick<>` slice it uses. Collaborator-to-collaborator dependencies are constructor arguments (`DebugLauncher(ctx, proxyLauncher, breakpoints, inFlight)`, `AttachController(ctx, proxyLauncher, breakpoints, pauseCoordinator, inFlight)`) held as captured instance references: their methods resolve at call time, so `vi.spyOn(internals(ops).proxyLauncher, 'start')` intercepts, but reassigning a collaborator field after construction is not observed. The facade owns one shared `InFlightGuard` (`in-flight-guard.ts`, issue #711) that the launcher and the attach controller both take: `startDebugging`, `restartDebugging`, `attachToProcess` and `detachFromProcess` each claim the session before their first await and release it in `finally`, so one launch-shaped call per session at a time; `restartDebugging` replays through the launcher's private `launch()` under its own claim, never through the facade's `startDebugging`. The guard also holds the session's ending in flight (issue #1325): `close_debug_session` goes through the facade's `closeDebugSession` → `AttachController.closeSession`, and a close or a plain detach that arrives while another close or detach of the session is in flight joins it (`InFlightGuard.runEnding`/`ending`), and no second `disconnect` goes out after a confirmed release, also after a detach whose cleanup failed once its release was confirmed (the detach's record keeps the release; the joined close passes a confirmed one, `released` or `program-ended`, to `closeSessionReporting` as `releaseSent` and stops the worker itself; after a detach whose release was not confirmed, which may never have reached the adapter, or that failed before its release, the close sends its own, as one that joined nothing does); a terminating detach is refused instead. While an ending is in flight `InFlightGuard.tryAcquire` refuses every launch, restart or attach, whoever holds the claim ("This session is being closed …"), so an attach that was in flight when the close came and answers meanwhile lets nothing in under it. The close also claims the session when nothing holds it, and is itself never refused: with a launch-shaped call in flight it goes ahead unclaimed. The server's exit and the idle policy call `closeSessionReporting` directly, outside the join. Shared per-request DAP helpers live in `dap-request-helpers.ts`
   - Session state has one gate, `SessionManagerCore._updateSessionState`, and every call of it names its site and event (`{ site, event, facts? }`, paired by the compiler through `EVENT_OF_SITE`). `src/session/machine/` holds the transition table (`transition-table.ts`) and its shadow check (`shadow.ts`), which judges each write against the table and records a verdict without refusing anything (`MCP_STATE_SHADOW`: `record` by default, `strict` in the unit project, `off`). See `docs/architecture/session-state-machine.md` for the verdicts, the `legacy`/`future` marks, and how to add a site, an event or a row
   - Coordinates ProxyManager instances (one per session)
   - Handles breakpoint management and queuing
   - The session tree (issue #1081, `docs/architecture/session-tree.md`): a child the adapter reports (debugpy and js-debug; on by default for launches; an attach injects no bootloader into the target for processes it starts afterwards by default; enabling `adapterConfig: { autoAttachChildProcesses: true }` on the attach makes later children load a file from this server through `NODE_OPTIONS` and wait at startup for the debugger; they can fail if the file is unavailable, start late if forks outpace attaches, or remain waiting if forked during detach (#1286), `dapLaunchArgs: { subProcess: false }` or `{ autoAttachChildProcesses: false }` opts a launch out, an explicit `adapterConfig: { autoAttachChildProcesses: false }` keeps the default for future children) is adopted by `SessionManagerCore.adoptReportedChild` as a session of its own — `parentSessionId`, the parent's language and breakpoints, a child proxy view over the parent's worker wired with the same handlers — under the per-tree cap of `child-session-cap.ts` (`DEBUG_MCP_MAX_CHILD_SESSIONS`, default 32, `0` off; beyond it the child is released); `closeSession` closes a subtree deepest first, a root that ends with live children defers its worker's reap until the last ends (`stopOrDeferWorker`), and the launch-shaped tools and the mirror refuse a child id by name (`handlers/shared.ts` `childSessionRefusal`). The tree-aware wait: `ExecutionController.waitForStop` runs on `waitForSubtreeSettle` (`execution/session-state-wait.ts`, the `waitForSettle` primitive shared with `waitForSessionState`) over the core's subtree listeners (`onSubtreeStateChange`, fired for a session and each ancestor on every transition and removal) and `selectSettledInTree` (`execution/tree-settle.ts`, the four-rule read: the session itself when paused or errored, else the first paused or errored descendant depth first in adoption order, else the session itself when ended, else keep waiting; `describeTreeAnswer` builds `children`/`childrenReleased`; `describeReleasedChildren` words what the number means from the causes recorded with it, and every launch, restart and wait message that carries the number ends with that sentence, issue #1137). A descendant's user-visible stop is counted on every ancestor (`ManagedSession.descendantStops`, per run), so the end summary of a session whose tree stopped does not say it hit nothing (`summarizeProgramEnd`, issue #1128). The answer fields: `sessionId` (the selected session; set by the wait handler in `handlers/execution-tools.ts`), `children`/`childrenReleased`/`childrenClosed` (hoisted beside `pending` by `handlers/shared.ts` `hoistTreeFields` on the wait, launch, restart and detach answers; `get_output` on a session with descendants carries `children` too, from `SessionManagerCore.treeChildrenOf`, because a logpoint's line is on the session of the process that hit it, issue #1212) and `processEnded`/`released` (spread by the `close_debug_session` handler from the `closeSessionReporting` outcome — the close outcome it answers from, `childrenClosed` included); `releaseDescendants` is the detach cascade (children detached deepest first with `terminateDebuggee: false`, their rows kept as `stopped` with `programEnd.data.released`, then the parent). How a tree was started is one record, `Run` (`session.run`, `src/session/session-store.ts`): launch or attach, the attach target's locality, the transformed launch and the replayable request, the exception arming, the debugger-off decision, the start's notes and toolchain verdict, what the attach left in its target (`attachFootprint`, issue #1261), and per-run step-filter hints already delivered (`deliveredStepFilterHints`, issue #1328; reset in `ProxyLauncher.start` on each launch, attach or replayed restart, and kept across a hot restart because the same run goes on and the hint was already given in it). The root owns it and adoption hands it to each child by reference (`child.run = parent.run`), so a reader holding any session of the tree reads the same object; the launcher, the proxy launcher and the attach controller write its start facts (with per-run runtime observations recorded in place by the core, breakpoint verification, and `ExecutionController` when a returned stop answer carries a step-in filter hint), and the server layer reads it through the view `runFactsOf` (`src/session/run-facts.ts`), which also gives the root's id and the worker's one log path

4. **ProxyManager** (`src/proxy/proxy-manager.ts`)
   - Manages communication with debug proxy process
   - Spawns proxy worker in separate process
   - Implements typed event system for DAP events
   - Handles request/response correlation with timeouts

5. **DAP Proxy System** (`src/proxy/dap-proxy-*.ts`, `src/proxy/minimal-dap.ts`)
   - **ProxyRunner** (`dap-proxy-core.ts`): Pure business logic, message processing
   - **DapProxyWorker** (`dap-proxy-worker.ts`): Core worker handling debugging operations
   - **Adapter Policies**: Language-specific behavior via policy pattern (`DefaultAdapterPolicy`, `PythonAdapterPolicy`, `JsDebugAdapterPolicy`, `RubyAdapterPolicy`, `RustAdapterPolicy`, `GoAdapterPolicy`, `JavaAdapterPolicy`, `DotnetAdapterPolicy`, `CppAdapterPolicy`, `CobolAdapterPolicy`, `DartAdapterPolicy`, `MockAdapterPolicy`); LLDB-generic pieces shared by rust/cpp/cobol live in `lldb-policy-shared.ts`. Note: Java is fully wired to `JavaAdapterPolicy` in `DapProxyWorker.selectAdapterPolicy()` (not falling through to `DefaultAdapterPolicy`).
   - **ChildSessionManager** (`src/proxy/child-session-manager.ts`): Manages DAP child sessions within a single proxy process. Currently used by the js-debug adapter (`childSessionStrategy: 'launchWithPendingTarget'`), which spawns a child debug session for the actual debuggee while the parent session manages the launch orchestration.
   - **ChildConnections** (`src/proxy/child-connections.ts`) and **ChildProxyView** (`src/proxy/child-proxy-view.ts`): the session tree (issue #1081). One worker serves the root and every child the adapter reports: a policy with a `childAdoption` contract (Python and JavaScript) makes the worker advertise `supportsStartDebuggingRequest`, hold each report (`child_reported` status, released after 30 s with no answer) until the parent process answers `childAdopt`/`childRelease`/`childClose` on the `dap` envelope, and run the adopted child's handshake on its own connection to the same adapter (DAP trace label `child:<id>`), every event tagged with the child's session id; the parent-side `ProxyManager` demultiplexes by session id into a `ChildProxyView`, an `IProxyManager` over the same IPC channel whose `stop()` closes only that connection. js-debug (issue #1082): the program's own first target stays `ChildSessionManager`'s in-session adoption (the #704 launch-ready signal); every later report — a fork on the program target's connection, a grandchild on the fork's — is relayed as a child report (`childReport` → `child-report`), and every non-root connection runs `createChildSafePolicy` (`src/proxy/child-safe-policy.ts`), so no connection but the root builds a manager. The contract's `releaseLever` decides a release: debugpy's report is refused, js-debug's is acked when held (its answer decides nothing) and released by a throwaway attach-then-detach (`src/proxy/throwaway-release.ts`, #501's lever) — refusing it would park the child forever; `childOutput: 'launch-session'` makes a js child's `get_output`/resource answer `outputOn: <root id>` (`SessionManagerCore.outputOnFor`); `closeChild: 'release'` closes a js child's connection with `terminateDebuggee: false` and answers `released: true`. Every js-debug fork connection also gets `JsTargetServices` (`src/proxy/js-target-services.ts`, issue #1212): the composition the program's own target has in `ChildSessionManager` — the target's CDP socket, the logpoint binding and function-breakpoint bridge, the proxy's stepper — started the moment the fork's `configurationDone` is answered, so a fork's logpoint lines leave under the fork's session id and are never printed into its stdout (the compiled logpoint keeps a hit in the process while the binding is absent, `JS_LOGPOINT_QUEUE`, and the bridge flushes it after `Runtime.addBinding`); the fork's `terminated` and closed status wait for one round trip on that socket (`settle()`), because its last lines arrive about 1 ms after the adapter's `terminated`
   - Implements full Debug Adapter Protocol (DAP) communication

### Key Patterns

- **Dependency Injection**: All major components use constructor injection via interfaces
- **Factory Pattern**: `ProxyManagerFactory`, `SessionStoreFactory`, `AdapterFactory` for testability
- **Dynamic Loading**: Language adapters loaded on-demand via ES modules
- **Event-Driven**: Extensive EventEmitter usage for async communication
- **Process Isolation**: Each debug session runs in separate process for stability
- **Error Boundaries**: Centralized error handling with user-friendly messages

### Data Flow

```
MCP Client → MCP Server → SessionManager → ProxyManager → ProxyWorker → Language Adapter → Debug Runtime
                ↓
         AdapterRegistry → AdapterLoader → Dynamic Import of @debugmcp/adapter-*
```

### Dynamic Adapter Loading

The system supports dynamic adapter loading through:

1. **AdapterLoader**: Attempts to load adapters by package name (`@debugmcp/adapter-{language}`)
2. **Fallback Paths**: Checks multiple locations (node_modules, packages directory)
3. **Registry Integration**: Auto-registers dynamically loaded adapters
4. **Container Mode**: Pre-loads known adapters in Docker environments

### State Management

Sessions use **`SessionState`** as the primary state model, stored directly on each `ManagedSession` and checked throughout the codebase:
- **SessionState**: `CREATED` → `INITIALIZING` → `READY` → (`RUNNING` | `PAUSED` | `UNKNOWN`) → `STOPPED` | `ERROR`

An unanswered resume can leave the session `UNKNOWN` (active with execution state `UNKNOWN`). Inspection requires a confirmed pause. Call `pause_execution` or `wait_for_stop`, or explicitly resume with continue or a step. A fresh stop, an end or a confirmed resume resolves the uncertainty.

A dual-state overlay (`SessionLifecycleState` + `ExecutionState`) is derived from `SessionState` via `mapLegacyState()` in `_updateSessionState()`:
- **SessionLifecycleState**: `CREATED` → `ACTIVE` → `TERMINATED` (coarse lifecycle)
- **ExecutionState**: `INITIALIZING` → (`RUNNING` | `PAUSED` | `UNKNOWN`) → `TERMINATED` | `ERROR` (fine-grained execution)

`SessionState` is the actively used model; the dual-state fields are kept in sync as a secondary representation.

## Important Files and Directories

### Core System
- `src/server.ts` - Main MCP server implementation
- `src/session/` - Session management (4-class hierarchy: `session-manager-core.ts` → `session-manager-data.ts` → `session-manager-operations.ts` → `session-manager.ts`)
- `src/proxy/proxy-manager.ts` - Proxy process management
- `src/proxy/dap-proxy-worker.ts` - Debug adapter protocol implementation

### Adapter System
- `src/adapters/adapter-registry.ts` - Adapter lifecycle management
- `src/adapters/adapter-loader.ts` - Dynamic adapter loading (11 known adapters)
- `packages/shared/` - Shared interfaces and types
- `packages/adapter-python/` - Python debug adapter (debugpy)
- `packages/adapter-ruby/` - Ruby debug adapter (rdbg)
- `packages/adapter-javascript/` - JavaScript/Node.js debug adapter (js-debug)
- `packages/adapter-rust/` - Rust debug adapter (CodeLLDB)
- `packages/adapter-go/` - Go debug adapter (Delve)
- `packages/adapter-java/` - Java debug adapter (JDI bridge)
- `packages/adapter-dotnet/` - .NET/C# debug adapter (netcoredbg)
- `packages/adapter-cpp/` - C/C++ debug adapter (CodeLLDB)
- `packages/adapter-cobol/` - COBOL debug adapter (GnuCOBOL + CodeLLDB, DAP shim)
- `packages/adapter-dart/` - Dart/Flutter debug adapter (the SDK's own debug adapters, TCP-to-stdio bridge)
- `packages/adapter-mock/` - Mock adapter for testing

### Distribution
- `packages/mcp-debugger/` - Self-contained CLI bundle for npm/npx distribution
- `server.json` - Official MCP Registry listing (`io.github.debugmcp/mcp-debugger`): versions move with `scripts/sync-versions.cjs`; the name must match the CLI's `mcpName` and the Dockerfile's `io.modelcontextprotocol.server.name` label (`scripts/check-mcp-registry-metadata.mjs`); `release.yml`'s `mcp-registry-publish` job publishes it after npm and Docker (OIDC, no secret; skipped for prereleases)

### Supporting Infrastructure
- `src/container/dependencies.ts` - Dependency injection container
- `src/utils/error-messages.ts` - Centralized error messages
- `tests/` - Comprehensive test suite (unit, integration, e2e)
- `examples/` - Example scripts for debugging
- `docs/architecture/` - Detailed architecture documentation

## Development Guidelines

1. **TypeScript Strict Mode**: `src/` and `packages/*/src` are strict-clean — `npm run typecheck`
   must report zero errors. Tests are strict too but are *ratcheted*: they carry a
   recorded per-file backlog in `tests/typecheck-baseline.json` that may only shrink
   (see Code Quality above)
2. **Monorepo Management**: Use pnpm workspaces for package management (`pnpm install`, not `npm install`)
3. **Build Order**: Packages must build in order: shared → adapters → main server. This is managed by `scripts/build-packages.cjs`
4. **Test Coverage**: Maintain >90% test coverage
5. **Error Handling**: Use centralized error messages from `error-messages.ts`
6. **Logging**: Use Winston logger with appropriate log levels
7. **Async Operations**: All DAP operations are async with timeouts. A wait or retry loop that states a bound ("within N ms") takes a `Deadline` (`deadline()` from `@debugmcp/shared`, `packages/shared/src/utils/deadline.ts`) instead of checking `Date.now()` between steps: `sleep` for its poll interval, `request` for what it sends (a DAP request goes through `sendDapRequest(command, args, { deadline })`, which gives the worker the time that remains), `race` for what it waits on but did not start, `dispose()` in `finally`, and the message names `budgetMs`. Its answer then comes within the bound plus `PARENT_GRACE_MS` (250 ms, the grace a request already sent has for the worker's own answer to arrive). Every outcome is decided on a reading of the clock, never on whether a timer has run, and the signals it aborts are delivered after the callback that is running returns: code inside a `request`'s `send` asks `held()`, not `abandoned.aborted`. A custom `MonotonicClock` must call back asynchronously (one that calls back inside `setTimeout` is refused at creation). Three loops use it so far (the implicit stack read's readiness wait in `frame-anchor-resolver.ts`, the JavaScript attach's inspector wait in `inspector-activation.ts`, the worker's `ensureInitialStop`); the other loops that state a bound still check it between steps
8. **Process Cleanup**: Always ensure proper cleanup of spawned processes
9. **Adapter Development**: New language adapters should implement `IAdapterFactory` from `@debugmcp/shared`

## Testing Approach

The project uses Vitest with three test levels:
- **Unit Tests**: Test components in isolation with mocks
- **Integration Tests**: Test component interactions
- **E2E Tests**: Test full debugging workflows with real debug adapters

## Common Debugging Scenarios

When debugging issues:
1. Enable debug logging: `DEBUG=debug-mcp:* node dist/index.js`
2. Check proxy process output in logs (the per-session `proxy-<sessionId>.log` follows the server's `--log-level`/`DEBUG_MCP_LOG_LEVEL` and carries the DAP routing decisions — MinimalDapClient/ChildSessionManager/CDP-bridge lines land there, not only in the per-pid server log)
3. Verify language-specific requirements (e.g., `python -m debugpy --version`)
4. Use `dryRunSpawn: true` in `start_debugging` tool arguments to test configuration without starting a real debug session — it leaves the session untouched, a running program included (issue #812)
5. Set `DAP_TRACE=1` to capture every DAP frame to a per-session `dap-trace-<sessionId>.ndjson` (off by default; capped at 50 MB; `DAP_TRACE_FILE=<path>` chooses an explicit file; each record's `conn` field names the originating connection — `parent`, `child:<id>`, or `release:<id>`); a COBOL session also writes `shim-engine-trace-<sessionId>.ndjson` beside it, the shim's own traffic with CodeLLDB (`conn: shim-engine`) and its step decisions (`conn: shim-step`). Traces and proxy logs record memory contents in `readMemory` and `writeMemory` as a decoded byte count (`<N bytes>`). Both the DAP and COBOL engine traces contain the program's output, evaluated expressions and their values, and launch arguments except where the shared sanitizer masks them, so treat each trace like the program's own data.

## Adding New Language Adapters

To add support for a new language:

1. **Create Package**: Add new package under `packages/adapter-{language}/`
2. **Implement Interfaces**: Implement `IAdapterFactory` and `IDebugAdapter` from `@debugmcp/shared`. Optionally implement `describeToolchain()` on the factory (using `toolchainComponent` from `@debugmcp/shared`) so `mcp-debugger doctor` renders the adapter's runtime/backend row — without it the doctor table shows empty cells
3. **Export Factory**: Export a factory class named `{Language}AdapterFactory`
4. **Register in root `package.json`**: Add `"@debugmcp/adapter-{language}": "workspace:*"` to `optionalDependencies`
5. **Add Vitest alias**: Add `{ find: '@debugmcp/adapter-{language}', replacement: path.resolve(__dirname, './packages/adapter-{language}/src/index.ts') }` to `resolve.alias` in `vitest.config.ts`
6. **Update adapter count**: Update hardcoded adapter counts in tests (`adapter-loader.test.ts`, `models.test.ts`, `tests/e2e/doctor-smoke.test.ts`, the `PINNED` row in `adapter-policy-contract.test.ts`, `session-manager-executable-path.test.ts`), then run `node scripts/check-docs.mjs` — it fails every doc that still states the old language count. The full wiring list (loader, container preload, language discovery, skill content, bundle, build scripts, Dockerfile, canary) is in `docs/architecture/adapter-development-guide.md`
7. **Add Tests**: Include unit and integration tests in the package. A new adapter policy is also checked by `tests/unit/shared/adapter-policy-contract.test.ts`, which asserts the cross-policy invariants (capability pinning, and that `extractLocalVariables` returns a `LocalVariableExtraction { variables, scopeRefs }` anchored on `stackFrames[0]` — use `emptyLocalVariableExtraction()` / `extractionFromScope()` from `@debugmcp/shared` rather than building the object by hand), and its factory metadata by `tests/unit/adapters/adapter-attach-contract.test.ts` (`modes.attachBy` — the `attach_to_process` addressing forms the adapter accepts, plus `attachHints` for the ones it refuses — mirrored in the loader's known list; the core refuses undeclared forms by name before the session changes state, issue #903)
8. **Run `pnpm install`**: To link the new workspace package

Example structure:
```
packages/adapter-{language}/
├── src/
│   ├── index.ts         # Export {Language}AdapterFactory
│   ├── {language}-debug-adapter.ts  # Implement IDebugAdapter
│   └── {language}-adapter-factory.ts  # Implement IAdapterFactory
├── tests/
├── package.json         # Must include "type": "module" and workspace:* dep on @debugmcp/shared
└── tsconfig.json        # No vitest.config.ts: the root config covers `pnpm --filter … test`
```

## Language-Specific Requirements

### Python
- Python 3.7+ must be installed
- debugpy must be installed: `pip install debugpy`
- The system will auto-detect Python path or use `PYTHON_PATH` env var

### Ruby
- Ruby 2.7+ must be installed (3.1+ recommended — bundles the debug gem)
- The `debug` gem (rdbg) must be available: `gem install debug`
- Auto-detects ruby/rdbg from PATH and common install locations (not RubyInstaller's `C:\RubyXX-x64` unless PATH names it), or use `RUBY_PATH`/`RDBG_PATH` env vars
- Launch always suspends at load; with `stopOnEntry=false` the DAP `launch` goes out as-is and rdbg continues by itself on `configurationDone` (no entry stop is ever reported), and with `stopOnEntry=true` the launch is sent to rdbg as an `attach { nonstop: false }` request — only rdbg's attach handler honours `nonstop` (issue #798; debug gems older than 1.7.0 ignore it, which is why the default launch keeps the `launch` verb) — and rdbg reports the pause as the entry stop; attach connects directly to a running `rdbg --open` DAP socket without spawning an adapter process, including remote targets via port mapping/`kubectl port-forward` (see `docs/ruby/README.md`)
- On Windows, rdbg's `.bat` shim is bypassed by running the sibling rdbg script via the Ruby interpreter (Node cannot spawn `.bat` without a shell)

### JavaScript/Node.js
- Node.js 22+ must be installed
- Uses bundled js-debug adapter (VSCode's debugger)
- Supports JavaScript and TypeScript debugging
- Auto-detects TypeScript configuration

### Rust
- Rust toolchain must be installed (rustc, cargo)
- Uses vendored CodeLLDB debug adapter (auto-downloaded during `pnpm install`)
- Supports both MSVC and GNU toolchains on Windows
- Rust type summaries need the toolchain's LLDB formatter scripts: CodeLLDB locates them via `rustc --print sysroot`, or — on rustc-less hosts — via `CODELLDB_RUST_SYSROOT` (a sysroot root whose `lib/rustlib/etc` holds them; the adapter injects it as `_adapterSettings.scriptConfig.lang.rust.sysroot`, issue #441). The Docker image vendors them and sets the env var automatically

### Java
- JDK 21+ must be installed (`java` and `javac` on PATH, or `JAVA_HOME` set)
- Uses JDI bridge (`JdiDapServer.java`) — a single Java file compiled on first use via `javac`
- **Must compile target code with `javac -g`** for variable inspection (includes `LocalVariableTable`)
- Launch mode: The adapter derives `mainClass` from the `program` field in the launch config and transparently forwards `classpath`, `sourcePath`, `cwd`, `env`, and `args` — JDI bridge spawns the JVM and connects via JDI
- Attach mode: Connect to JVM with JDWP agent (`-agentlib:jdwp=...`). JDI bridge handles deferred breakpoints natively via `ClassPrepareRequest`
- Zero external dependencies — JDI (`com.sun.jdi.*`) ships with every JDK
- See `docs/java/README.md` for architecture details

### Go
- Go 1.18+ must be installed
- Delve debugger must be installed: `go install github.com/go-delve/delve/cmd/dlv@latest`
- Uses Delve's native DAP protocol support

### .NET/C#
- .NET 6+ SDK must be installed
- netcoredbg must be installed: download from [Samsung releases](https://github.com/Samsung/netcoredbg/releases) or build from source
- Set `NETCOREDBG_PATH` environment variable to the netcoredbg executable, or add its directory to PATH
- PDB symbols must be in Portable format (compile with `/debug:portable` or the adapter's auto Pdb2Pdb conversion)
- Uses TCP-to-stdio bridge on all platforms (works around a netcoredbg --server mode bug originally discovered on Windows)
- See `docs/dotnet/README.md` for architecture details and debugging guide

### C/C++
- No toolchain needed to debug **prebuilt** executables — CodeLLDB is vendored (shared with Rust in `packages/codelldb-common`)
- A compiler (g++/clang++, or gcc/clang for C) is needed only for source-file launch: a lone `.c`/`.cpp` passed as the program is auto-compiled with `-gdwarf-4 -O0` into `.debug-mcp/` (DWARF-4 explicitly — MinGW's default DWARF-5 line tables are unreadable by LLDB in PE-COFF) next to the source when that directory is this account's own, else into the private state directory (`chooseOutputPath`; headers not staleness-tracked; `forceRebuild: true` to override)
- Attach by PID supported (`attach_to_process` with `processId`); on Linux mind `kernel.yama.ptrace_scope`
- On Windows prefer MinGW-w64/MSYS2 g++ (DWARF); MSVC PDB fidelity is partial (`CPP_MSVC_BEHAVIOR` controls the warning)
- Advanced CodeLLDB config passes through: `initCommands`, `targetCreateCommands` (core dumps), `processCreateCommands` (gdbserver/rr remote)

### COBOL
- GnuCOBOL 3.1.2+ (`cobc`) for source launch and COBOL-shaped variables: `apt install gnucobol3` / `brew install gnucobol` / MSYS2 `pacman -S mingw-w64-ucrt-x86_64-gnucobol`; found via `COBC_PATH`, PATH, then (macOS and Linux only) known install dirs; on Windows MSYS2's `C:\msys64\...\bin` must be on PATH or named in `COBC_PATH`. Verified with 3.2 (Windows MSYS2, Ubuntu 26.04) and 3.1.2 (Ubuntu 24.04)
- CodeLLDB is the engine (shared vendored copy); the adapter process is a Node DAP shim (`packages/adapter-cobol/dist/shim/cobol-shim.js`, esbuild-bundled by the package build) that spawns CodeLLDB and serves WORKING-STORAGE / LOCAL-STORAGE / LINKAGE scopes, decoded values and data-name `evaluate` from a symbol manifest (`<src>.cobol-symbols.json`) parsed out of cobc's `-fdump=ALL` generated C
- Compiles with `cobc -x -g -fdump=ALL --save-temps -t <lst> -ftsymbols -A "-O0 -gdwarf-4"` (env `COBC_GEN_DUMP_COMMENTS=1`, cwd = artifact dir) into `.debug-mcp/cobol/<platform>-<arch>[-container]/<name>/<buildKey>/` next to the source (one environment root per host/container over a shared mount, issue #1035); DWARF-4 is mandatory on MinGW; `runtimeChecks: true` adds `--debug`
- On Windows/MSYS2 the adapter sets `COB_CONFIG_DIR`/`COB_COPY_DIR` and puts cobc's `bin` on PATH (libcob-4.dll) — outside an MSYS2 shell cobc otherwise fails with `configuration error: …default.conf`
- Launch options in `dapLaunchArgs`: `dialect`, `format`, `copybookDirs`, `sources`, `modules` (`cobc -m` + `COB_LIBRARY_PATH`, each module file named after its PROGRAM-ID), `runner: "cobcrun"` (the program built as a module and run under `cobcrun <PROGRAM-ID>`), `cobcFlags`, `runtimeChecks`, `stdinFile` (LLDB `target.input-path`; CodeLLDB's `stdio` key does not feed a file), `engineScopes`, `manifestDirs`, `forceRebuild`. A prebuilt executable (built with `cobc -g`) needs `sources` for a translate-only `cobc -C` manifest, or `manifestDirs`; without a manifest only the engine's C view is available. A prebuilt launch without cobc runs on the vendored CodeLLDB alone, no flag needed (engine view only)
- Attach by PID (`sources` + build options regenerate the manifest with `cobc -C`, or `manifestDirs`, in `adapterConfig`; a job paused inside libcob shows its program's data division from the nearest COBOL frame up the stack); `cobol_runtime_error` exception filter = function breakpoint on libcob's `cob_runtime_error` (default `uncaught`, needs `runtimeChecks`)
- Control flow the COBOL way (M3 of #759): `step_over` compares each COBOL landing's PERFORM depth (`frame_ptr - frame_stack`) with the origin's and runs a deeper landing's range to its return (an instruction breakpoint on `frame_stack[n].return_address_ptr`, one cycle per loop iteration), `step_out` inside a performed paragraph runs to the range's return and lands at a shallower depth; `set_breakpoint {function: "1000-INIT"}` resolves paragraph/section/PROGRAM-ID names to the range's first statement (shim-band ids, `hitBreakpointIds` translated); logpoints interpolate `{WS-NAME}` in the shim and resume (a `logMessage` never reaches CodeLLDB, whose own interpolation aborts on a COBOL name); `get_stack_trace` synthesises one frame per active PERFORM from libcob's `frame_stack` (shim frame-id band, `evalFrameId` = the real frame for scopes/evaluate; `labelId` on procedure ranges maps `perform_through`)
- See `docs/cobol/README.md` (guide) and `docs/cobol/spike-notes.md` (the measured facts)

### Dart/Flutter
- The debugger is the SDK's own: `dart debug_adapter [--test]` for Dart programs and package:test files, `flutter debug-adapter [--test]` for Flutter apps and tests, reached through a TCP-to-stdio bridge (`packages/adapter-dart/dist/bridge/dap-stdio-bridge.js`, esbuild-bundled by the package build) because those servers speak stdio only. Nothing is vendored: the Dart SDK (or Flutter, which bundles Dart at `bin/cache/dart-sdk`) must be installed — `dart`/`flutter` on PATH, or `DART_SDK` / `FLUTTER_ROOT` (aliases `DART_PATH` / `FLUTTER_PATH`); the project's fvm pin (`.fvmrc`, `.fvm/`) and the known install dirs are also searched (`utils/sdk-locator.ts`; on Windows only under the home directory, never a folder at the root of a drive). On Windows the Flutter tool snapshot is run through the bundled Dart directly (Node cannot spawn `flutter.bat` without a shell), which needs a warm tool cache: `flutter --version` once
- `runner` (`dart` | `dart-test` | `flutter` | `flutter-test`) is auto-detected from the nearest `pubspec.yaml` above the program (a `flutter`-family dependency means Flutter) and the program path (under `test/` or `integration_test/` means a test runner); an explicit `runner` wins. `deviceId` (→ `toolArgs: ['-d', id]`; desktop, `chrome`/`edge` — web through dwds, headless with `toolArgs: ['--web-browser-flag=--headless=new']`, the CI lane's second step — or an emulator; `web-server` needs the Dart Debug extension and never stops) and `flutterMode` (`profile`/`release` turn the debugger off; a diagnostic says so) are Flutter-only; the SDK adapter's own keys (`toolArgs`, `vmAdditionalArgs`, `debugExternalPackageLibraries`, `evaluateToStringInDebugViews` — defaulted to `true` — …) are forwarded as-is. For the Dart runners the adapter adds `--pause_isolates_on_exit=false` unless the user set one (removes the SDK adapter's transient exit stop)
- Capabilities: conditional breakpoints and logpoints yes; function breakpoints, hit-count conditions, `exceptionInfo`, `setVariable`, `completions` no. Exception filters `uncaught` → `Unhandled`, `all` → `All`; `noDebug` honoured (no stops, no VM-service URI). `stopOnEntry` is a temporary breakpoint on the program's `main(` line (`DartAdapterPolicy.entryBreakpointLine`), reported as `entry` — the SDK adapter's own entry stop is bookkeeping it resumes 1 ms later (`suppressesAdapterEntryStop`); launch goes out before configuration (`sendLaunchBeforeConfig`, like Go/.NET)
- Attach by `adapterConfig.vmServiceUri` (`ws://127.0.0.1:<port>/<token>=/ws`, from `dart --enable-vm-service … run`, `flutter run --machine`'s `app.debugPort`, or the session's own `dart.debuggerUris`) or `adapterConfig.vmServiceInfoFile` (`--write-service-info=<file>`); a `host`/`port` pair becomes `ws://host:port/ws` and only works with `--disable-service-auth-codes`; a Flutter app on an Android device or emulator takes `adapterConfig.deviceId` alone with no URI (`flutter attach -d <id>` discovers it through the device's log — the `app.debugPort` URI of another `flutter run` is that tool's own DDS and never connects from a second tool, issue #882; a desktop or iOS-simulator `deviceId` without a URI is refused up front, issue #1020). No PID attach (rejected with the hint); the test runners refuse attach. The policy pauses after attach (`pauseAfterAttach: true`); an isolate idle in an `await` then shows an empty stack
- Scopes are `Locals`/`Globals` (+ `Exceptions` at an exception stop); frames under `lib/_internal/vm/lib` and `<asynchronous gap>` label frames are filtered as internals. Known quirks: `next` stops once per token position, so `step_over` repeats it while it lands on the same line at the same frame depth (`DartAdapterPolicy.stepsByTokenPosition`, at most 8, the answer says how many; #879); a logpoint's `condition` is ignored by the SDK adapter; `hitCondition` is accepted and ignored; Flutter `run`/`test` sessions end with `terminated` and no `exited` event (exit code unknown); `dart test` from a project under `%LOCALAPPDATA%\Temp` fails with the winget SDK (upstream package:test)
- Milestones (#790): M1 Dart, M2 Flutter desktop/web/tests, M3 emulators, M4 the follow-ups (#882 device attach, #876 hot restart/reload, web, #877 devices). `restart_debugging` on a Flutter session is a hot restart: the adapter advertises `supportsRestartRequest` in a DAP `capabilities` *event* after `app.start`, the worker forwards it merged into the session's capabilities, and the launcher sends DAP `restart` instead of terminate+relaunch when the policy pins `restartViaDapRequest` AND the live capabilities advertise it (`data.hotRestart: true`; output buffer kept; attach sessions included) — the pin matters: js-debug advertises `restart` too and relaunches through a child session the proxy does not follow. The worker treats `restart` as a resume and re-arms the hidden entry breakpoint's relabel (`entryHitPending`), since the re-run `main()` hits it again. `hot_reload` is the one `AdapterPolicy.liveUpdate` member (events the worker forwards — `flutter.appStart`/`flutter.appStarted` — a per-session opaque state the core keeps, the request or refusal, `changed`, `mayStopDuringUpdate`): `src/session/live-update/live-update-controller.ts` races a Flutter reload's stop against its response under the launch hold, and runs the Java path (`redefineClasses`) as before. Docker: the Dart SDK only — Flutter is host-only
- See `docs/dart/README.md` (guide) and `docs/dart/spike-notes.md` (the measured facts)

### Mock (Testing)
- No external requirements
- Used for testing the debug infrastructure

## MCP Integration with Claude Code CLI

### Installation for Claude Code

Choose the installation method that best fits your use case:

#### Option 1: NPX (No Installation Required)
```bash
# Best for: Trying out mcp-debugger
/home/ubuntu/.claude/local/claude mcp add-json mcp-debugger \
  '{"type":"stdio","command":"npx","args":["@debugmcp/mcp-debugger","stdio"]}'
```

#### Option 2: Global NPM Install
```bash
# Best for: Regular use across projects
npm install -g @debugmcp/mcp-debugger
/home/ubuntu/.claude/local/claude mcp add-json mcp-debugger \
  '{"type":"stdio","command":"mcp-debugger","args":["stdio"]}'
```

#### Option 3: Docker
```bash
# Best for: Isolation and consistency
/home/ubuntu/.claude/local/claude mcp add-json mcp-debugger \
  '{"type":"stdio","command":"docker","args":["run","-i","--rm","-v","${PWD}:/workspace","debugmcp/mcp-debugger:latest","stdio"]}'
```

#### Option 4: Build from Source
```bash
# Best for: One-off use from a local clone
pnpm install && npm run build
/home/ubuntu/.claude/local/claude mcp add-json mcp-debugger \
  '{"type":"stdio","command":"node","args":["/home/ubuntu/mcp-debugger/dist/index.js","stdio"]}'
```

**Note**: The `stdio` argument is critical - it tells the server to suppress all console output which would otherwise corrupt the JSON-RPC protocol communication.

#### Option 5: Dev Proxy (Current Setup — Recommended for Development)
```bash
# Best for: Active development of mcp-debugger itself
pnpm install && npm run build
claude mcp add-json mcp-debugger \
  '{"type":"stdio","command":"node","args":["tools/dev-proxy/dev-proxy.mjs"]}'
```

The dev proxy (`tools/dev-proxy/dev-proxy.mjs`) is a lightweight MCP proxy that sits between Claude Code and mcp-debugger. It maintains a stable stdio connection to Claude Code while managing the backend as a restartable Streamable HTTP child process (default; a stdio backend is also supported via `DEV_PROXY_BACKEND_TRANSPORT`). This means you can rebuild and restart mcp-debugger **without restarting Claude Code** (which would lose conversation context).

**When to use**: Whenever you are actively developing mcp-debugger — making code changes, adding adapters, or installing new toolchains (Go, etc.) that need to be picked up by the running server.

**How it works**: After code changes, call the `dev_rebuild_and_restart` tool. The proxy kills the backend, runs `npm run build`, spawns a fresh process, and reconnects — all transparently. If the backend crashes, dev tools remain available to bring it back. The proxy speaks both protocol eras to its client through the SDK's stdio entry (a probing client lands on 2026-07-28), negotiates the era with its backend on either transport (over stdio in place, on the backend's own pipe), translates resource subscriptions across eras and re-expresses them after every restart, and starts the backend on the first request that needs it — never when the process starts, because a v2 client's `auto` probe runs on a disposable sibling proxy process (issue #1025, step 2; `tools/dev-proxy/README.md`).

**Configuration** (env vars, all optional):
- `DEV_PROXY_PORT` — Backend HTTP port (default: 3001; used by `http` mode)
- `DEV_PROXY_BUILD_CMD` — Build command (default: `npm run build`)
- `DEV_PROXY_BUILD_TIMEOUT_MS` — Build timeout in milliseconds (default: 120000)
- `DEV_PROXY_ROOT` — Project root (default: auto-detected)
- `DEV_PROXY_BACKEND_TRANSPORT` — `http` (default) or `stdio`; any other value refuses to start, naming the variable
- `DEV_PROXY_BACKEND_ERA` — `auto` (default: negotiate the era with the backend) or `legacy` (speak 2025-11-25 to it — the way to exercise the 2025 era through the proxy, which otherwise lands on 2026-07-28 with every current backend); any other value refuses to start, naming the variable
- `DEV_PROXY_BACKEND_CMD` — Custom backend command override (e.g. `docker run ...`)
- `DEV_PROXY_DISCOVERY_WAIT_MS` — How long a request waits for a backend start or restart to settle (default: 15000; keep it under the client's MCP startup timeout, `0` disables the wait)

#### Verify Installation

After adding the MCP server:

1. **Check connection status**:
   ```bash
   /home/ubuntu/.claude/local/claude mcp list
   # Should show: mcp-debugger ... - ✓ Connected
   ```

2. **Restart Claude Code** for the changes to take effect

### Configuration Details
- **Location**: Configuration saved to `/home/ubuntu/.claude.json` under the project's `mcpServers` section
- **Server Type**: STDIO (local server)
- **Command**: `node /home/ubuntu/mcp-debugger/dist/index.js stdio` (stdio argument is required!)
- **Status Check**: After restart, type `/mcp` in Claude Code to see connected servers

### Available Tools After Integration
Once connected, the following 29 MCP tools become available:
- `create_debug_session` - Start a new debug session
- `list_debug_sessions` - List active debug sessions
- `list_supported_languages` - Show available language adapters
- `set_breakpoint` - Set breakpoints in code
- `list_breakpoints` - List a session's breakpoints with verified state and adapter ids
- `remove_breakpoint` - Remove a breakpoint by id or file+line (works live)
- `clear_breakpoints` - Remove all breakpoints, optionally scoped to one file
- `start_debugging` - Begin debugging a script
- `restart_debugging` - Relaunch with the same config; breakpoints re-applied (launch sessions only) — a Flutter session hot-restarts in place instead (DAP `restart`, the policy's `restartViaDapRequest` pin)
- `attach_to_process` - Attach debugger to a running process
- `detach_from_process` - Detach debugger from a process
- `expose_session` - Open a read-only DAP mirror endpoint (loopback + token) so an IDE can attach and inspect the live session
- `unexpose_session` - Close the mirror endpoint and disconnect IDE clients
- `close_debug_session` - Clean up sessions
- `step_over`, `step_into`, `step_out` - Step through code
- `continue_execution` - Continue running
- `wait_for_stop` - Block until the session next pauses or ends (a timeout answers `pending: true`)
- `pause_execution` - Pause a running program
- `list_threads` - List all threads in a debug session
- `get_variables` - Inspect variables in scope
- `get_local_variables` - Get local variables in current frame
- `get_stack_trace` - Inspect call stack
- `get_scopes` - Get variable scopes for a stack frame
- `evaluate_expression` - Evaluate expressions in debug context
- `get_source_context` - Get source code around current position
- `get_output` - Read captured debuggee stdout/stderr (buffered per launch, cursor-based)
- `hot_reload` - Apply changed code to the running program and keep its state: Flutter hot reload (the SDK adapter's `hotReload`, gated on the app having started) or Java class redefinition (JDI HotSwap, the former `redefine_classes`, kept as a deprecated unlisted alias until 1.0); refused by name elsewhere

Each session also exposes its captured output as an MCP resource (`debug://sessions/{id}/output`, plain-text transcript) with `resources/subscribe` support — subscribed clients receive coalesced `resources/updated` notifications as the debuggee prints.

**Dev proxy only** (these 3 tools are injected by the dev proxy process itself, not by the main mcp-debugger server):
- `dev_restart_debugger` - Restart the backend (pass `rebuild: true` to build first)
- `dev_rebuild_and_restart` - Run `npm run build` then restart the backend
- `dev_server_status` - Check backend state, PID, uptime, transport, protocol era and version, project root, port, and display-safe backend environment overrides

### Troubleshooting MCP Connection
- **If server shows "Failed to connect"**:
  - Ensure the `stdio` argument is included in the configuration
  - The server silences console output at startup to protect stdio/IPC transports, but misconfigured builds or third-party code may still produce output
  - Use the `add-json` command shown above to properly configure with the stdio argument
  - Note: The `stdio` command is the default subcommand (`isDefault: true` in CLI setup), so explicitly passing `stdio` is optional but recommended for clarity
- **Test the server manually**:
  ```bash
  echo '{"jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{"roots":{},"sampling":{}},"clientInfo":{"name":"test","version":"1.0.0"}},"id":1}' | node dist/index.js stdio
  # Should return clean JSON without any log messages
  ```
- **Verify Python and debugpy are installed**: `python3 -m debugpy --version`
- **Check logs if needed**: Set `DEBUG=debug-mcp:*` environment variable (only for troubleshooting, not for normal operation)
