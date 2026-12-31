# mcp-debugger Architecture Overview

> An orientation map of the multi-language architecture: the language-agnostic
> core, the `IDebugAdapter` contract, and the eleven shipped adapters.

## From Python-Specific to Multi-Language Platform

The mcp-debugger has undergone a major architectural transformation, evolving from a Python-specific debugging tool into a multi-language debugging platform. This refactoring introduced a clean adapter pattern that separates language-agnostic core functionality from language-specific implementations.

## Key Architectural Components

### 1. Language-Agnostic Core

The core components handle session management, process lifecycle, and DAP communication without any language-specific knowledge:

- **[SessionManager](../../src/session/session-manager.ts)** - Thin public facade over the session manager hierarchy (`session-manager-core.ts` → `session-manager-data.ts` → `session-manager-operations.ts` → `session-manager.ts`)
- **Operation collaborators** - `session-manager-operations.ts` is itself a facade of one-line delegates over per-slice collaborators under `src/session/{launch,attach,breakpoints,execution,inspection,jvm,mirror}/`, wired through [`OperationsContext`](../../src/session/operations-context.ts). See [component-design.md](./component-design.md) for the collaborator table
- **[ProxyManager](../../src/proxy/proxy-manager.ts)** - Manages DAP proxy processes
- **[AdapterLease](../../src/adapters/adapter-lease.ts)** - Explicit ownership of one adapter instance for the duration of a launch or attach setup, so a throw anywhere in that window gives the registry slot back (issue #557)
- **[SessionStore](../../src/session/session-store.ts)** - In-memory session storage
- **[Session state machine](./session-state-machine.md)** - The transition table every write of a session's state is judged against, in shadow mode (`src/session/machine/`)
- **[session-log-layout](../../src/proxy/session-log-layout.ts)** - The naming contract for a session's on-disk logs (`proxyLogPathFor`, `sessionRunDirectoryFor`, `adapterLogPathFor`, `dapTracePathFor`)

### 2. Debug Adapter Interface

The **[IDebugAdapter](../../packages/shared/src/interfaces/debug-adapter.ts)** interface defines the contract that all language adapters must implement:

```typescript
export interface IDebugAdapter extends EventEmitter {
  readonly language: DebugLanguage;
  readonly name: string;
  
  // Lifecycle
  initialize(): Promise<void>;
  dispose(): Promise<void>;
  
  // Environment validation
  validateEnvironment(executablePath?: string): Promise<ValidationResult>;
  resolveExecutablePath(preferredPath?: string): Promise<string>;
  
  // DAP operations
  buildAdapterCommand(config: AdapterConfig): AdapterCommand;
  sendDapRequest<T>(command: string, args?: unknown): Promise<T>;
  handleDapEvent(event: DebugProtocol.Event): void;
  
  // ... 30+ methods total
}
```

### 3. Language Adapters

Each supported language implements the IDebugAdapter interface:

- **[MockDebugAdapter](../../packages/adapter-mock/)** - Reference implementation for testing
- **[PythonDebugAdapter](../../packages/adapter-python/)** - Python/debugpy support
- **[RubyDebugAdapter](../../packages/adapter-ruby/)** - Ruby/rdbg support
- **[JavascriptDebugAdapter](../../packages/adapter-javascript/)** - JavaScript/Node.js support
- **[RustDebugAdapter](../../packages/adapter-rust/)** - Rust/CodeLLDB support
- **[GoDebugAdapter](../../packages/adapter-go/)** - Go/Delve support
- **[JavaDebugAdapter](../../packages/adapter-java/)** - Java/JDI support
- **[DotnetDebugAdapter](../../packages/adapter-dotnet/)** - .NET/netcoredbg support
- **[CppDebugAdapter](../../packages/adapter-cpp/)** - C/C++/CodeLLDB support
- **[CobolDebugAdapter](../../packages/adapter-cobol/)** - COBOL support: GnuCOBOL + CodeLLDB behind a Node DAP shim
- **[DartDebugAdapter](../../packages/adapter-dart/)** - Dart/Flutter support: the SDK's own `dart debug_adapter` / `flutter debug-adapter` behind a TCP-to-stdio bridge

### 4. Adapter Registry

The **[AdapterRegistry](../../src/adapters/adapter-registry.ts)** manages available adapters through two mechanisms: explicit registration and dynamic loading. Factories can be pre-registered at startup, or loaded on demand via `AdapterLoader` when `enableDynamicLoading` is enabled (or `MCP_CONTAINER=true`):

```typescript
// Explicit registration (register is async and returns Promise<void>)
await registry.register('python', new PythonAdapterFactory());
await registry.register('mock', new MockAdapterFactory());

// Dynamic loading happens automatically when create() is called
// for a language without a pre-registered factory
const adapter = await registry.create('go', config); // loads @debugmcp/adapter-go on demand
```

## Data Flow Architecture

```mermaid
sequenceDiagram
    participant Client as MCP Client
    participant Server as MCP Server
    participant SM as SessionManager
    participant AR as AdapterRegistry
    participant Adapter as Language Adapter
    participant PM as ProxyManager
    participant DAP as Debug Adapter Process
    
    Client->>Server: create_debug_session(language='python')
    Server->>Server: Validate language via getSupportedLanguagesAsync()
    Server->>SM: createSession(language)
    SM->>SM: SessionStore.createSession(params)
    SM-->>Client: sessionInfo (adapter instance not yet created)

    Client->>Server: start_debugging(sessionId)
    Server->>SM: startDebugging(sessionId, scriptPath, ...)
    SM->>AR: create(language, config) via AdapterLease.acquire()
    AR->>Adapter: factory.create(config)
    SM->>Adapter: resolveExecutablePath()
    SM->>Adapter: buildAdapterCommand()
    SM->>PM: lease.transferTo(proxyManagerFactory)
    PM->>Adapter: validateEnvironment()
    PM->>DAP: spawn proxy worker, which spawns the debug adapter
    
    DAP-->>PM: DAP events
    PM-->>Adapter: handleDapEvent()
    Adapter-->>SM: emit events
    SM-->>Client: debugging updates
```

## Key Design Decisions

### 1. Wrap, Don't Rewrite

The existing ProxyManager provides excellent process management. Rather than rewriting it, we inject adapters to handle language-specific concerns:

```typescript
// Before: ProxyManager had Python-specific logic
class ProxyManager {
  private async spawnPythonDebugger() { /* ... */ }
}

// After: ProxyManager delegates to adapters
class ProxyManager {
  constructor(
    private adapter: IDebugAdapter | null,
    private proxyProcessLauncher: IProxyProcessLauncher,
    private fileSystem: IFileSystem,
    private logger: ILogger,
    runtimeEnv?: ProxyRuntimeEnvironment,
    options?: ProxyManagerOptions
  ) {}

  async start(config: ProxyConfig) {
    // adapter.buildAdapterCommand() provides the spawn command
    // this.prepareSpawnContext() resolves the executable, proxy script and env (ProxyManager's own private method, proxy-manager.ts:703)
    // ProxyManager spawns the proxy worker process, which in turn
    // spawns the debug adapter using the adapter-provided command
  }
}
```

### 2. Invariant Core, Variable Adapters

The core remains stable while adapters handle all language-specific variations:

- **Core handles**: Process lifecycle, IPC, session state, DAP transport
- **Adapters handle**: Executable discovery, command building, environment validation, language-specific quirks

### 3. Event-Driven Communication

Adapters extend EventEmitter for loose coupling:

```typescript
adapter.on('stopped', (event) => {
  // Update UI, notify client
});

adapter.on('stateChanged', (oldState, newState) => {
  // Track adapter state transitions
});
```

## Reality Check: Theory vs Practice

### Path Handling Complexity

**Theory**: Adapters handle path translation cleanly
**Reality**: Path handling is centralized in utility modules rather than delegated to individual debug adapters. `SimpleFileChecker` and `resolvePathForRuntime` in `src/utils/` handle path resolution, file existence checks, and container-mode prefix logic. Path handling also occurs in proxy script discovery and absolute path resolution for breakpoints. The approach is to use centralized path utilities to avoid duplicating cross-platform logic, while leaving runtime-specific path interpretation to the OS and debug adapter.

### State Management

**Theory**: Clean state transitions following VALID_TRANSITIONS
**Reality**: Some adapters use simpler or looser state models than earlier expectations. The mock adapter policy still maintains explicit initialized/configuration state transitions via `createInitialState()`, `updateStateOnCommand()`, and `updateStateOnEvent()`.

### DAP Event Sequences

**Theory**: Simple event flow  
**Reality**: Each debugger has quirks. See [DAP Sequence Reference](../development/dap-sequence-reference.md) for real-world examples:
- Node.js waits for debugger detach
- Python handles sys.exit() specially
- Event ordering matters: `exited` → `terminated`

## Performance Characteristics

The adapter pattern adds minimal overhead:

| Operation | Before | After | Impact |
|-----------|--------|-------|--------|
| Session Creation | 100ms | 105ms | +5% |
| Breakpoint Setting | <10ms | <10ms | None |
| Step Operations | <50ms | <50ms | None |
| Memory per Session | Baseline | +~1MB | Adapter instance |

## Testing Infrastructure

The refactoring improved testability:

- **Unit, integration, and end-to-end suites** across three Vitest projects (`vitest.config.ts`)
- **Mock adapter** enables integration testing without external dependencies
- **Type safety** throughout with TypeScript strict mode
- **Comprehensive test coverage** for all components

## Common Pitfalls

### 1. Forgetting Event Registration

Adapters must properly handle DAP events:

```typescript
// ❌ Wrong: Forgetting to update state
handleDapEvent(event: DebugProtocol.Event): void {
  this.emit(event.event, event.body);
}

// ✅ Correct: Update internal state
// Note: Paused execution is primarily modeled at the session/proxy
// orchestration layer. At the adapter level, DEBUGGING indicates
// an active debug session (which may be paused or running).
handleDapEvent(event: DebugProtocol.Event): void {
  if (event.event === 'stopped') {
    this.currentThreadId = event.body?.threadId;
    this.transitionTo(AdapterState.DEBUGGING);
  }
  this.emit(event.event, event.body);
}
```

### 2. Incorrect State Transitions

The `stopped` event means PAUSED, not terminated:

```typescript
// ❌ Wrong: Confusing stopped with terminated
if (event.event === 'stopped') {
  this.state = AdapterState.DISCONNECTED; // NO!
}

// ✅ Correct: Stopped = paused for debugging
if (event.event === 'stopped') {
  this.state = AdapterState.DEBUGGING; // Paused at breakpoint
}
```

### 3. Missing Terminated Event

Adapters that need to synthesize session-end events (e.g., a mock adapter or one whose underlying runtime does not emit `terminated`) should send both `exited` and `terminated`. When the real debug adapter process sends these events over DAP, ProxyManager forwards them automatically — adapters in that case do not need to emit them manually.

```typescript
// ❌ Wrong: Only sending exited (when synthesizing events manually)
async endSession() {
  this.emit('exited', { exitCode: 0 });
}

// ✅ Correct: Send both exited and terminated (when synthesizing events manually)
async endSession(exitCode: number) {
  this.emit('exited', { exitCode });
  this.emit('terminated');
}
```

## Next Steps

- Read the [Adapter Development Guide](./adapter-development-guide.md) to create your own adapter
- Check the [API Reference](./api-reference.md) for detailed interface documentation
- Review the [Mock Adapter](../../packages/adapter-mock/) as a working example
- See the [CHANGELOG](../../CHANGELOG.md) for release history; the historical v0.10-v0.15
  migration notes are archived at [`docs/archive/migration-guide.md`](../archive/migration-guide.md)

## Version History

- **v0.28.0** - Stops are one ordered, consistent record (frames, locations and locals stay bound to the stop they were read at); endings report only what was observed (the program's exit code apart from the adapter's); Java method-call conditions, thread-policy holds and whole-JVM pause; js-debug v1.151.0; the CodeLLDB expression guard; third-party notices and Docker `-sources` tags
- **v0.27.2** - Security-only release: logs, session files and caches live in a directory only the user's own account can use; a `.debug-mcp` build cache is used only when that account owns it; tools are looked up in PATH's absolute entries, not in the working directory or at a drive root; a Flutter web session's servers stay on loopback
- **v0.27.1** - Security-only release: a launched JVM's debug port, the Java attach guidance and the server's free-port probe keep to loopback; the bundled `cross-spawn` is 7.1.2
- **v0.27.0** - Python/JavaScript launches adopt child processes as child sessions in the parent's proxy worker, with tree-aware `wait_for_stop`; one debugger core per process, `stdio`/`http` supporting MCP 2026-07-28 alongside 2025-11-25; server-side stepping through skipped JavaScript code (js-debug's stepper disabled); CodeLLDB 1.12.3 and js-debug v1.140.0
- **v0.26.0** - Dart/Flutter adapter (the SDK's own debug adapters behind a TCP-to-stdio bridge), 11 adapters total; `wait_for_stop`, stop snapshots on every stop answer, the pytest preset, `hot_reload`
- **v0.25.0** - COBOL adapter (GnuCOBOL + CodeLLDB behind a DAP shim), 10 adapters total; CodeLLDB ships as per-platform npm packages
- **v0.24.0** - C/C++ adapter, 9 adapters total; shared `@debugmcp/codelldb-common` CodeLLDB vendoring for Rust and C/C++
- **v0.22.0** - Ruby adapter, 8 adapters total
- **v0.19.0** - .NET/C# adapter, 7 language adapters total
- **v0.18.0** - Go adapter, Java adapter
- **v0.17.0** - Rust adapter
- **v0.16.0** - JavaScript adapter
- **v0.10.0** - Multi-language architecture with adapter pattern
- **v0.9.x** - Python-specific implementation
- **v0.8.x** - Initial MCP server implementation

---

*For release-by-release history, see the [CHANGELOG](../../CHANGELOG.md).*
