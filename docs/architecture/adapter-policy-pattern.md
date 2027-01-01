# Adapter Policy Pattern Documentation

## Overview

The mcp-debugger uses a **dual-pattern architecture** that combines two complementary adapter patterns:
1. **IDebugAdapter**: Full adapter implementations for complete language support
2. **AdapterPolicy**: Lightweight policies for language-specific behaviors in session management

This document explains the AdapterPolicy pattern and how it relates to the main IDebugAdapter interface.

## The Two Patterns Explained

### IDebugAdapter (Primary Pattern)
- **Purpose**: Complete debug adapter implementation
- **Scope**: Handles all DAP protocol communication and language runtime management
- **Location**: `packages/adapter-<language>/`
- **Examples**: `JavascriptDebugAdapter`, `PythonDebugAdapter`, `MockDebugAdapter`, `RustDebugAdapter`, `GoDebugAdapter`, `RubyDebugAdapter`, `JavaDebugAdapter`, `DotnetDebugAdapter`, `CppDebugAdapter`, `CobolDebugAdapter`, `DartDebugAdapter`

### AdapterPolicy (Supporting Pattern)
- **Purpose**: Language-specific policies for session management
- **Scope**: Lightweight behaviors used by SessionManager and DAP proxy layer
- **Location**: `packages/shared/src/interfaces/adapter-policy-*.ts`
- **All policies**: `DefaultAdapterPolicy`, `PythonAdapterPolicy`, `JsDebugAdapterPolicy`, `RubyAdapterPolicy`, `RustAdapterPolicy`, `CppAdapterPolicy`, `GoAdapterPolicy`, `JavaAdapterPolicy`, `DotnetAdapterPolicy`, `CobolAdapterPolicy`, `DartAdapterPolicy`, `MockAdapterPolicy`

## AdapterPolicy Interface

The `AdapterPolicy` interface is defined in `packages/shared/src/interfaces/adapter-policy.ts`. It provides both required and optional methods for language-specific behaviors:

```typescript
export interface AdapterPolicy {
  // === Identity ===
  name: string;                              // e.g., 'default', 'python', 'js-debug', 'rust', 'cpp', 'cobol', 'go', 'java', 'dotnet', 'dart', 'mock'

  // === Child Session / Multi-session Support ===
  supportsReverseStartDebugging: boolean;
  childSessionStrategy: ChildSessionStrategy; // 'none' | 'launchWithPendingTarget' | 'attachByPort' | 'adoptInParent'
  buildChildStartArgs(pendingId: string, parentConfig: Record<string, unknown>):
    { command: 'launch' | 'attach'; args: Record<string, unknown> };
  isChildReadyEvent(evt: DebugProtocol.Event): boolean;

  // === DAP adapter configuration ===
  getDapAdapterConfiguration(): { type: string };
  getDebuggerConfiguration(): {
    requiresStrictHandshake?: boolean;
    skipConfigurationDone?: boolean;
    supportsVariableType?: boolean;
  };
  getInitializationBehavior(): {
    deferConfigDone?: boolean;
    addRuntimeExecutable?: boolean;
    trackInitializeResponse?: boolean;
    requiresInitialStop?: boolean;
    sendLaunchBeforeConfig?: boolean;
    sendAttachBeforeInitialized?: boolean;
    exceptionFilters?: { uncaught: string[]; all: string[] };  // per-mode DAP filter IDs (#220)
    defaultExceptionBreakMode?: ExceptionBreakMode;            // launch default when user unset (#244)
  };
  getDapClientBehavior(): DapClientBehavior;

  // === Executable resolution ===
  resolveExecutablePath(providedPath?: string): string | undefined;
  validateExecutable?(executablePath: string): Promise<boolean>;

  // === Command queueing ===
  requiresCommandQueueing(): boolean;
  shouldQueueCommand(command: string, state: AdapterSpecificState): CommandHandling;
  processQueuedCommands?<T extends QueuedDapCommand>(commands: T[], state: AdapterSpecificState): T[];

  // === State management ===
  createInitialState(): AdapterSpecificState;
  updateStateOnCommand?(command: string, args: unknown, state: AdapterSpecificState): void;
  updateStateOnResponse?(command: string, response: unknown, state: AdapterSpecificState): void;
  updateStateOnEvent?(event: string, body: unknown, state: AdapterSpecificState): void;
  isInitialized(state: AdapterSpecificState): boolean;
  isConnected(state: AdapterSpecificState): boolean;

  // === Adapter matching ===
  matchesAdapter(adapterCommand: { command: string; args: string[] }): boolean;

  // === Adapter process spawning (optional) ===
  getAdapterSpawnConfig?(payload: { ... }): { command: string; args: string[]; ... } | undefined;

  // === Stack frame filtering (optional) ===
  filterStackFrames?(frames: StackFrame[], includeInternals: boolean): StackFrame[];
  isInternalFrame?(frame: StackFrame): boolean;
  // What a frame flagged unresolvedSource IS under this debugger, for the get_stack_trace note (issue #816)
  describeUnresolvedSource?(info: { count: number; files: readonly string[]; attachMode: boolean }): string | undefined;
  // Where the compiled file a location binds through may live, most specific first (issues #938/#950). Each candidate
  // says what links it to the source: 'sourceMap' (trusted once `<path>.map` names the source — js-debug) or 'launch'
  // (the artefact the transformed launch runs, handed in as `program`/`launchConfig`: the .NET DLL, the Go exec /
  // Rust / C/C++ / COBOL binary, the Java .class on the classpath). undefined for a source this adapter does not
  // compile, one the launch compiles afresh, or a compiled language before a launch has named its artefact.
  // Pure path arithmetic: the core does the fs work.
  generatedFileCandidates?(info: { sourcePath: string; program?: string; launchConfig?: Record<string, unknown>; tsconfig?: { dir: string; outDir?: string; rootDir?: string }; packageDir?: string }): Array<{ path: string; linkedBy: 'sourceMap' | 'launch' }> | undefined;

  // === Variable extraction (optional) ===
  extractLocalVariables?(stackFrames, scopes, variables, includeSpecial?): LocalVariableExtraction;
  getLocalScopeName?(): string | string[];

  // === Non-file source identifiers (optional, e.g. Java FQCNs) ===
  isNonFileSourceIdentifier?(sourceIdentifier: string): boolean;

  // === Language-specific handshake (optional) ===
  performHandshake?(context: HandshakeContext): Promise<void>;
}
```

## How the Patterns Work Together

### 1. Session Creation Flow
```
Client Request → Server → SessionManager
                            ↓
                    AdapterRegistry.create()
                            ↓
                    Creates IDebugAdapter instance
                            ↓
                    SessionManager.selectPolicy()
                            ↓
                    Gets AdapterPolicy for behaviors
```

### 2. During Debugging Operations

#### IDebugAdapter handles:
- Building adapter command lines
- Managing DAP protocol communication
- Environment validation
- Connection management
- Feature capabilities

#### AdapterPolicy handles:
- Executable path validation (language-specific)
- Handshake procedures (e.g., JavaScript's multi-session negotiation)
- Stack frame filtering (e.g., hiding Node.js internals)
- Variable extraction logic (e.g., Python's locals vs JavaScript's scopes)

## All Adapter Policies

| Policy | File | `name` | DAP type | Multi-session | Command queueing |
|--------|------|--------|----------|---------------|------------------|
| `DefaultAdapterPolicy` | `adapter-policy.ts` | `'default'` | `'default'` | No | No |
| `PythonAdapterPolicy` | `adapter-policy-python.ts` | `'python'` | `'debugpy'` | No | No |
| `JsDebugAdapterPolicy` | `adapter-policy-js.ts` | `'js-debug'` | `'pwa-node'` | Yes | Yes |
| `RubyAdapterPolicy` | `adapter-policy-ruby.ts` | `'ruby'` | `'rdbg'` | No | No |
| `RustAdapterPolicy` | `adapter-policy-rust.ts` | `'rust'` | `'lldb'` | No | No |
| `CppAdapterPolicy` | `adapter-policy-cpp.ts` | `'cpp'` | `'lldb'` | No | No |
| `GoAdapterPolicy` | `adapter-policy-go.ts` | `'go'` | `'dlv-dap'` | No | No |
| `JavaAdapterPolicy` | `adapter-policy-java.ts` | `'java'` | `'java'` | No | No |
| `DotnetAdapterPolicy` | `adapter-policy-dotnet.ts` | `'dotnet'` | `'coreclr'` | No | No |
| `CobolAdapterPolicy` | `adapter-policy-cobol.ts` | `'cobol'` | `'lldb'` | No | No |
| `DartAdapterPolicy` | `adapter-policy-dart.ts` | `'dart'` | `'dart'` | No | No |
| `MockAdapterPolicy` | `adapter-policy-mock.ts` | `'mock'` | `'mock'` | No | No |

### Key Differences Between Policies

**DefaultAdapterPolicy** is a lightweight placeholder used while the proxy worker determines which concrete policy to activate. All its methods return safe no-op values. `isInitialized()` and `isConnected()` always return `false`; `matchesAdapter()` always returns `false`.

### The handshake types

`@debugmcp/shared` must not import from `src/`, so the three types
`performHandshake` / `processQueuedCommands` are declared against are
structural contracts rather than the concrete classes:

```typescript
interface HandshakeProxy {                    // IProxyManager satisfies this
  isRunning(): boolean;                       // false once the proxy exited
  sendDapRequest<T>(command, args?, options?): Promise<T>;
  on(event: 'dap-event', listener: (event: string, body: unknown) => void): unknown;
  removeListener(event: 'dap-event', listener): unknown;
}

interface HandshakeContext {
  proxyManager: HandshakeProxy | undefined;   // absent => the handshake no-ops
  sessionId: string;
  dapLaunchArgs?: Record<string, unknown>;    // request: 'attach' marks attach
  scriptPath: string;
  scriptArgs?: string[];
  breakpoints: ReadonlyMap<string, Breakpoint>;   // keyed by breakpoint id
  launchConfig?: LanguageSpecificLaunchConfig;
  breakOnExceptions?: ExceptionBreakMode;
}

interface QueuedDapCommand { requestId: string; dapCommand: string; dapArgs?: unknown }
```

Notes a policy has to know:

- `proxyManager` is optional because the session layer calls the handshake
  after `start()` may already have failed; a policy returns without doing
  anything rather than throwing.
- `breakpoints` is read-only and keyed by mcp-debugger's own breakpoint id —
  the DAP `setBreakpoints` grouping by file is the policy's job.
- Launch and attach share one handshake. `dapLaunchArgs.request === 'attach'`
  (and/or `__attachMode: true`), plus the transformed `launchConfig.request`,
  is what distinguishes them.
- `processQueuedCommands` is generic in the caller's payload type
  (`<T extends QueuedDapCommand>(commands: T[], state) => T[]`), so the proxy
  worker's own `DapCommandPayload` — which extends `QueuedDapCommand` — comes
  back unchanged instead of widened. A policy may only REORDER; dropping or
  synthesizing commands would strand a pending request id.

### What `extractLocalVariables` returns

```typescript
interface LocalVariableExtraction {
  variables: Variable[];   // what the user sees, in presentation order
  scopeRefs: number[];     // variablesReference of every ANCHOR-frame scope that contributed
}
```

The session layer (`session-manager-data.ts`) needs to know not just *what* a
policy extracted but *where from*: it reports the adapter's own scope name
(Delve annotates it — `Locals (warning: optimized function)`) and attributes
per-scope truncation only to the scopes that actually reached the response
(issue #438). `scopeRefs` says so directly, rather than the session layer
rediscovering it by comparing variable object identity.

Rules every implementation follows:

- Anchor on `stackFrames[0]` and nothing else — the session layer re-anchors by
  slicing the frame list when the top frame has no locals (issue #468).
- Return the input variable objects (filtered is fine), not copies.
- Empty `variables` implies empty `scopeRefs`; a scope that supplied nothing is
  not a contributing scope.
- `includeSpecial` governs which NAMES survive from the scopes the policy
  selects, not which scopes it selects. A policy MAY land on a different scope
  when its anchor scope is empty after filtering (js-debug falls through an
  all-`this` `Local` to `Closure`, issue #548) — so `includeSpecial: true` is a
  superset of `false` only when both calls selected the same scopes, which is
  what the contract test asserts.

Two helpers keep implementations to one line each:
`emptyLocalVariableExtraction()` for the "nothing to read here" exits, and
`extractionFromScope(scope, variables)` for the single-scope result most
policies produce. Returning several scopes is legitimate — the JavaScript
policy merges block scopes with the function's `Local` scope (issue #558) — and
needs no change in the caller: the canonical scope stays the reported one
whenever it is among the contributors.

**JsDebugAdapterPolicy** is the most complex policy:
- `supportsReverseStartDebugging: true` and `childSessionStrategy: 'launchWithPendingTarget'`
- Requires strict initialization sequence (tracked via `JsAdapterState` with `initializeResponded` and `startSent` flags)
- `requiresCommandQueueing()` returns `true` -- commands are queued until initialize response, then reordered (configs -> configurationDone -> launch -> others)
- Provides a full `performHandshake()` implementation for the js-debug multi-session setup. Its attach branch is keyed on `request: 'attach'` alone and needs a port or a `websocketAddress` — with neither it throws rather than falling through to the launch flow — and a rejected `attach`/`launch` request is rethrown to the caller (issue #896): the handshake runs in the MCP server process, where console output is silenced, so a swallowed rejection was invisible. The attach controller fails an attach at once when the rejection is the adapter's own error response to `attach` (`DapResponseError`)
- `isChildReadyEvent()` waits for `'thread'` or `'stopped'` (not `'initialized'`)
- `filterStackFrames()` removes `<node_internals>`/`node:` frames, any `node_modules` path segment, and sourceless line-0 async separators (issue #655); no local fallback — `FrameAnchorResolver` owns the all-internal case
- `extractLocalVariables()` treats the local-like group as a COLLECTING group: every non-empty block scope (`Block`, `Catch Block`, `With Block`, legacy `Block:<label>`) in adapter order — which V8 gives innermost-first — followed by the frame's `Local` scope (issue #558). A `Local` scope that exists but contributed nothing (only `this`, or emptied by a pushed-down `names` filter) still has its ref reported, so the session layer keeps naming it `Local` with no note. On an ESM top-level frame — blocks but no `Local` at all — the first `Script`/`Module` scope joins the merge as the frame's base, because that is what such a frame reported before block scopes were recognised; with a `Local` present, `Module` stays a fall-through-only scope. When nothing local-like yields anything, the later groups fall through first-match: `Closure`, then `Script`/`Module`, and `Global` only for frames with no local or block scope at all
- All three places that knew JS scope names — the extractor's predicates and `getLocalScopeName()` — now read one `JS_SCOPE_KINDS` table, because a disagreement between them is exactly how a false `note` shipped once. It is exported from the `@debugmcp/shared` package root (`adapter-policy-js.ts`). The LLDB policies use the same one-table idea for their own scope names, but `LLDB_LOCAL_SCOPE_NAMES` lives in `lldb-policy-shared.ts` and is imported only within the shared package, not re-exported from the root

**PythonAdapterPolicy**:
- `resolveExecutablePath()` checks `PYTHON_PATH` env var, then defaults to `'python'` (Windows) or `'python3'` (Unix)
- `validateExecutable()` spawns Python to detect Windows Store aliases
- `extractLocalVariables()` filters out `special variables`, `function variables`, dunder variables, and `_pydev*` internals
- `getLocalScopeName()` returns `['Locals', 'Local']`

**RustAdapterPolicy**:
- `resolveExecutablePath()` prefers an explicitly provided path, otherwise returns `undefined` to let downstream adapter discovery (codelldb-resolver.ts, which checks `CODELLDB_PATH`) decide. Despite the name, this does not resolve the vendored CodeLLDB path; actual adapter spawn path selection happens in `getAdapterSpawnConfig()`.
- `validateExecutable()` checks filesystem existence of the candidate executable, then spawns it with `--version` and verifies stdout contains `codelldb`
- `getAdapterSpawnConfig()` resolves a vendored CodeLLDB binary based on platform/arch
- `getLocalScopeName()` returns `['Local', 'Locals']`

**GoAdapterPolicy**:
- `resolveExecutablePath()` checks `DLV_PATH` env var, defaults to `'dlv'`
- `getInitializationBehavior()` returns `{ sendLaunchBeforeConfig: true, sendAttachBeforeInitialized: true, ... }`; the adapter's launch transform defaults `stopOnEntry` to false (Delve's "unknown goroutine" quirk) and its attach transform to true
- `filterStackFrames()` removes `/runtime/` and `/testing/` frames
- `extractLocalVariables()` only retrieves the `Locals` scope (not `Arguments`), filtering out `_`-prefixed internal variables unless `includeSpecial` is true
- `getLocalScopeName()` returns `['Locals', 'Arguments']` (for reporting purposes, but `extractLocalVariables` only uses `Locals`)

**JavaAdapterPolicy**:
- `resolveExecutablePath()` constructs `$JAVA_HOME/bin/java(.exe)` when `JAVA_HOME` is set, otherwise falls back to `'java'`
- `isNonFileSourceIdentifier()` detects Java FQCNs (no path separators, does not end with `.java`) so the server skips file existence checks
- `getInitializationBehavior()` returns `{ sendLaunchBeforeConfig: true }` because JdiDapServer sends `'initialized'` during initialize
- `filterStackFrames()` removes JDK internal frames (`java.*`, `javax.*`, `sun.*`, `jdk.*`, `com.sun.*`) and frames with file paths containing `/jdk/` or `/rt.jar/`

**DotnetAdapterPolicy**:
- `resolveExecutablePath()` checks `NETCOREDBG_PATH` env var, defaults to `'netcoredbg'`
- `getDapAdapterConfiguration()` returns `{ type: 'coreclr' }`
- `getInitializationBehavior()` returns `{ sendLaunchBeforeConfig: true, sendAttachBeforeInitialized: false }` (netcoredbg requires launch before configurationDone)
- `extractLocalVariables()` filters out compiler-generated variables whose names start with `<>` (C# async/closure artifacts), `CS$<>` (closure captures), or `$VB$` (VB.NET) unless `includeSpecial` is true
- `getLocalScopeName()` returns `['Locals']`
- `filterStackFrames()` removes frames with no source file and `System.*`/`Microsoft.*` frames
- Supports TCP-to-stdio bridge launches when upstream provides `adapterCommand`; falls back to direct `netcoredbg --interpreter=vscode --server=<port>` mode otherwise. The policy itself does not create the bridge command; it trusts upstream code (`DotnetDebugAdapter.buildAdapterCommand`) to supply `adapterCommand` when bridge mode is required.

**MockAdapterPolicy**:
- `resolveExecutablePath()` returns `providedPath || 'mock'`
- `filterStackFrames()` returns all frames unfiltered
- `extractLocalVariables()` returns all variables from the first scope of the top stack frame
- `getDapClientBehavior()` returns minimal config with `childInitTimeout: 1000` (shorter for testing)

## Usage in Session Management

### The selectPolicy() Pattern

Session management classes use a `selectPolicy()` method to get the appropriate policy:

```typescript
export class SessionManagerData extends SessionManagerCore {
  protected selectPolicy(language: string | DebugLanguage): AdapterPolicy {
    return getPolicyForLanguage(language);
  }

  async getStackTrace(sessionId: string): Promise<StackFrame[]> {
    // ... get frames from DAP

    // Apply language-specific filtering
    const policy = this.selectPolicy(session.language);
    if (policy.filterStackFrames) {
      frames = policy.filterStackFrames(frames, includeInternals);
    }

    return frames;
  }
}
```

The language → policy switch itself lives in `getPolicyForLanguage()`
(`packages/shared/src/interfaces/adapter-policy-map.ts`), which is the single
source of truth shared by `SessionManager`, `SessionStore`, and the DAP proxy
worker so the mapping cannot drift between processes.

## Migration from Hardcoded Conditionals

### Before (Hardcoded)
```typescript
// In the pre-split session-manager-operations.ts
if (session.language === 'python') {
  // Python-specific validation
  const valid = await this.isValidPythonExecutable(executablePath);
}

if (session.language === 'javascript') {
  // JavaScript-specific handshake
  await this.performJsHandshake(proxyManager, ...);
}
```

### After (Policy-Based)
```typescript
// In the launch/attach collaborators (src/session/launch, src/session/attach),
// which reach the facade through OperationsContext
const policy = this.ctx.selectPolicy(session.language);

// Validation
if (policy.validateExecutable) {
  const valid = await policy.validateExecutable(executablePath);
}

// Handshake
if (policy.performHandshake) {
  await policy.performHandshake(context);
}
```

## When to Use Each Pattern

### Use IDebugAdapter when:
- Adding complete support for a new language
- Implementing DAP protocol handling
- Managing adapter process lifecycle
- Defining language capabilities

### Use AdapterPolicy when:
- Adding language-specific behaviors to session management
- Customizing stack trace presentation
- Implementing language-specific validation
- Handling unique handshake requirements

## Adding Support for a New Language

To add complete support for a new language, you need both:

### 1. Create the IDebugAdapter Implementation
```typescript
// packages/adapter-<language>/src/<language>-debug-adapter.ts
export class MyLangDebugAdapter extends EventEmitter implements IDebugAdapter {
  // Full implementation of all IDebugAdapter methods
}
```

### 2. Create the AdapterPolicy
```typescript
// packages/shared/src/interfaces/adapter-policy-<language>.ts
export const MyLangAdapterPolicy: AdapterPolicy = {
  name: 'mylang',
  supportsReverseStartDebugging: false,
  childSessionStrategy: 'none',
  // ... implement all required methods
  getDapAdapterConfiguration: () => ({ type: 'mylang' }),
  resolveExecutablePath: (providedPath?: string) => providedPath || 'mylang',
  getDebuggerConfiguration: () => ({}),
  requiresCommandQueueing: () => false,
  shouldQueueCommand: () => ({ shouldQueue: false, shouldDefer: false }),
  createInitialState: () => ({ initialized: false, configurationDone: false }),
  isInitialized: (state) => state.initialized,
  isConnected: (state) => state.initialized,
  matchesAdapter: (cmd) => cmd.command.includes('mylang'),
  getInitializationBehavior: () => ({}),
  getDapClientBehavior: () => ({}),
  // ... optional methods as needed
};
```

### 3. Register in selectPolicy()
```typescript
case 'mylang':
case DebugLanguage.MYLANG:
  return MyLangAdapterPolicy;
```

## Benefits of the Dual-Pattern Architecture

1. **Separation of Concerns**
   - IDebugAdapter: Complete adapter implementation
   - AdapterPolicy: Lightweight session behaviors

2. **Incremental Refactoring**
   - Policies can be added without changing adapter implementations
   - Language conditionals can be migrated gradually

3. **Type Safety**
   - Both patterns are fully typed
   - Compile-time checking for interface compliance

4. **Testability**
   - Policies are simple static objects, easy to test
   - Adapters can be tested independently

5. **Maintainability**
   - Language-specific code is centralized
   - Clear boundaries between concerns

## Summary

The dual-pattern architecture provides a robust foundation for multi-language debugging:
- **IDebugAdapter** provides the complete adapter infrastructure
- **AdapterPolicy** provides lightweight language-specific behaviors
- Together, they enable clean, maintainable, and extensible language support

This architecture successfully eliminates language-specific conditionals from the core business logic while maintaining flexibility for language-specific requirements.
