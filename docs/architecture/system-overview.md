# MCP Debug Server - System Architecture Overview

The MCP Debug Server provides a Model Context Protocol (MCP) interface for interactive debugging, enabling LLM agents to debug code with step-through execution, breakpoint management, and variable inspection capabilities.

## High-Level Architecture

```mermaid
graph TB
    subgraph "MCP Client Layer"
        MC[MCP Client<br/>LLM Agent/Claude]
    end

    subgraph "MCP Server Layer"
        MS[MCP Server<br/>index.ts/server.ts]
        SM[SessionManager<br/>session-manager.ts]
    end

    subgraph "Proxy Management Layer"
        PM[ProxyManager<br/>proxy-manager.ts]
        subgraph "Spawned proxy child process"
            PC[ProxyRunner<br/>dap-proxy-core.ts]
            PW[ProxyWorker<br/>dap-proxy-worker.ts]
            PPM[GenericAdapterManager<br/>dap-proxy-adapter-manager.ts]
        end
    end

    subgraph "Debug Adapter Layer"
        DA[Debug Adapter<br/>debugpy / js-debug / rdbg / CodeLLDB / Delve / JDI / netcoredbg]
        TGT[Target Process<br/>Script or Binary]
    end

    MC -->|MCP Protocol| MS
    MS -->|Session Commands| SM
    SM -->|Manages| PM
    PM -->|IPC Messages| PC
    PC -->|Controls| PW
    PW -->|Manages| PPM
    PPM -->|Spawns| DA
    DA -->|DAP Protocol| TGT
    
    classDef client fill:#e1f5fe,stroke:#01579b,stroke-width:2px
    classDef server fill:#f3e5f5,stroke:#4a148c,stroke-width:2px
    classDef proxy fill:#e8f5e9,stroke:#1b5e20,stroke-width:2px
    classDef adapter fill:#fff3e0,stroke:#e65100,stroke-width:2px
    
    class MC client
    class MS,SM server
    class PM,PC,PW,PPM proxy
    class DA,TGT adapter
```

## Component Responsibilities

### 1. MCP Server Layer (`src/server.ts`, `src/server/`, `src/index.ts`)
- **Purpose**: Entry point for MCP protocol communication
- **Key Files**: 
  - `src/server.ts` - `DebugMcpServer`, the composition root and the shared core: dependencies, lifecycle, session validation, breakpoint gating, the public facade methods and the `NotificationHub`; implements `ToolContext`. It owns no SDK `Server`
  - `src/server/protocol-facade.ts` - `createProtocolServer(core, { era, deliver })`: one cheap SDK `Server` per connection or request over the core (the nine MCP handlers, the error and initialized hooks, one notification sink that leaves with the facade); `src/server/notification-hub.ts` - the process-wide fan-out of coalesced `resources/updated` pings and `resources/list_changed` to every facade's sink (issue #1025)
  - `src/server/` - tool schemas (`tool-schemas.ts`), argument coercion (`tool-arguments.ts`), the tools/call dispatch wrapper (`tool-dispatch.ts` over `handlers/index.ts`), argument validation (`tool-validation.ts`), result envelopes and the session-error catch helpers (`tool-result.ts`), one handler module per tool family (`handlers/*.ts`) over their shared helpers (`handlers/shared.ts`), and the resource (`output-resources.ts`) and prompt (`prompts.ts`) handlers
  - `src/index.ts` - the `dist/index.js` entry: the prologue (`src/cli/entry-prologue.ts`, console silencing and argv cleanup, evaluated before anything else), then `main()` from `src/main.ts` — the side-effect-free module the npm bundle's `cli-entry.ts` imports directly (#732); the four subcommands are wired in `src/cli/setup.ts`: `stdio` (default), `http` (Streamable HTTP, recommended, `-p/--port`, default 3001), `doctor` (toolchain self-check), `check-rust-binary`
  - `src/server/output-resources.ts` - the MCP resource handlers: `debug://sessions/{id}/output` (subscribable plain-text transcript of captured debuggee output, coalesced `resources/updated` notifications) and `debug://sessions/{id}/proxy-log` (a sanitized, bounded tail of the session's proxy log — 64 KiB / 80 lines, on-demand snapshot, not subscribable, and listed only once the session has a log directory)
- **Responsibilities**:
  - Handle MCP tool registration and routing
  - Manage server lifecycle and transport modes
  - Route debugging commands to SessionManager

### 2. SessionManager (`src/session/session-manager.ts`, thin facade over a 4-class hierarchy: `session-manager-core.ts` → `session-manager-data.ts` → `session-manager-operations.ts` → `session-manager.ts`)
- **Purpose**: Central orchestrator for debug sessions
- **Key Dependencies**:
  ```typescript
  // From src/session/session-manager-core.ts
  export interface SessionManagerDependencies {
    fileSystem: IFileSystem;
    networkManager: INetworkManager;
    logger: ILogger;
    proxyManagerFactory: IProxyManagerFactory;
    sessionStoreFactory: ISessionStoreFactory;
    environment: IEnvironment;
    adapterRegistry: IAdapterRegistry;
  }
  ```
- **Responsibilities**:
  - Create and manage debug session lifecycle
  - Coordinate ProxyManager instances (one per session)
  - Handle breakpoint management and state synchronization
  - Provide high-level debugging operations (step, continue, evaluateExpression)

### 3. ProxyManager (`src/proxy/proxy-manager.ts`)
- **Purpose**: Manages communication with debug proxy process
- **Key Features**:
  - Spawns and controls proxy worker process
  - Implements typed event system for DAP events
  - Handles request/response correlation with timeout management
- **Event Flow**:
  ```typescript
  export interface ProxyManagerEvents {
    // DAP events
    'stopped': (threadId: number | undefined, reason: string, data?: StoppedEvent['body']) => void;
    'continued': () => void;
    'terminated': () => void;
    'exited': (exitCode?: number) => void;
    'output': (body: OutputEvent['body']) => void;
    'breakpoint': (body: BreakpointEvent['body']) => void;
    // Proxy lifecycle events
    'initialized': () => void;
    'init-received': () => void;
    'error': (error: Error) => void;
    'exit': (code: number | null, signal?: string, expected?: boolean) => void;
    // Status events
    'adapter-configured': () => void;
    'adapter-capabilities': (capabilities: Capabilities) => void;
    'function-breakpoints-synced': (results: FunctionBreakpointSyncResult[]) => void;
    'breakpoints-synced': (results: BreakpointSyncResult[]) => void;
    'dap-event': (event: string, body: unknown) => void;
  }
  ```

### 4. DAP Proxy Architecture (`src/proxy/dap-proxy-*.ts`)
The proxy system follows a three-layer architecture, plus a shared log-layout module:

#### a. ProxyRunner (`src/proxy/dap-proxy-core.ts`)
- **Purpose**: Orchestration/lifecycle code that centralizes worker startup, transport setup, and process-level error handling. Despite its framing, this file performs real side effects (touches `process`, timers, stdio, IPC, and exits the process).
- **Features**:
  - Configurable communication channels (IPC/stdin)
  - Message processing pipeline
  - Global error handling setup (including `SIGTERM` and `SIGINT`)
  
#### b. ProxyWorker (`src/proxy/dap-proxy-worker.ts`)
- **Purpose**: Core worker implementing debugging logic
- **State Management**:
  ```typescript
  // From src/proxy/dap-proxy-interfaces.ts
  enum ProxyState {
    UNINITIALIZED = 'uninitialized',
    INITIALIZING = 'initializing',
    CONNECTED = 'connected',
    SHUTTING_DOWN = 'shutting_down',
    TERMINATED = 'terminated'
  }
  ```
- **Responsibilities**:
  - Handle initialization and configuration
  - Manage DAP client connection
  - Process debugging commands
  - Track request timeouts

#### c. GenericAdapterManager (`src/proxy/dap-proxy-adapter-manager.ts`)
- **Purpose**: Manages debug adapter process lifecycle
- **Features**:
  - Spawns the debug adapter with proper arguments
  - Handles process monitoring and cleanup
  - Manages stdout/stderr streams

#### d. Session log layout (`src/proxy/session-log-layout.ts`)
- **Purpose**: The dependency-free naming contract for one debug session's on-disk logs, so a diagnostic path can never drift from the file that was actually written. It is bundled into the proxy worker, so it depends only on `node:path`.
- **Functions**: `sessionRunDirectoryFor(base, sessionId, startedAt)` (one directory per launch attempt, `run-<startedAt>`), `proxyLogPathFor(runDirectory, sessionId)` (`proxy-<sessionId>.log`), `adapterLogPathFor` (`<sessionId>.log`), `dapTracePathFor` (`dap-trace-<sessionId>.ndjson`, used only when `DAP_TRACE=1`/`true` opts the session into per-frame tracing; an explicit `DAP_TRACE_FILE` overrides the path). Traces and proxy logs record memory contents in `readMemory` and `writeMemory` as a decoded byte count (`<N bytes>`).
- **Default base**: `<state directory>/sessions/<sessionId>/run-<startedAt>/` (overridable via the session manager's `logDirBase` config). The state directory defaults to `%LOCALAPPDATA%\mcp-debugger` on Windows, usually `~/.local/state/mcp-debugger` on Linux and `<os.tmpdir()>/debug-mcp-server` on macOS. Set `DEBUG_MCP_STATE_DIR` to an absolute path to override it. See [diagnostics](../diagnostics.md).
- **Readers**: the launch failure diagnostics (`src/session/launch/proxy-failure-diagnostics.ts`) and the `debug://sessions/{id}/proxy-log` MCP resource both read the proxy log back through `proxyLogPathFor`.

## Data Flow Sequence

```mermaid
sequenceDiagram
    participant C as MCP Client
    participant S as MCP Server
    participant SM as SessionManager
    participant PM as ProxyManager
    participant PW as ProxyWorker
    participant DA as Debug Adapter
    participant TGT as Target Process

    C->>S: create_debug_session
    S->>SM: createSession()
    SM->>SM: Generate sessionId
    SM-->>C: SessionInfo
    
    C->>S: set_breakpoint
    S->>SM: setBreakpoint()
    SM->>SM: Queue breakpoint
    SM-->>C: Breakpoint info
    
    C->>S: start_debugging
    S->>SM: startDebugging()
    SM->>PM: start(ProxyConfig)
    PM->>PW: spawn process
    PW->>DA: spawn adapter
    DA-->>PW: adapter ready
    PW->>DA: initialize
    PW->>DA: launch request
    PW->>DA: setBreakpoints
    DA-->>PW: initialized event
    PW-->>PM: adapter-configured
    PM-->>SM: adapter-configured event
    Note over SM: Transition to RUNNING via adapter-configured handler (when stopOnEntry=false).<br/>Auto-continue resumes execution past entry breakpoints when stopOnEntry=false
    SM-->>C: Debug started
    
    Note over DA,TGT: Script execution begins
    
    DA-->>PW: stopped event (breakpoint)
    PW-->>PM: stopped event
    PM-->>SM: state: PAUSED
    
    C->>S: get_variables
    S->>SM: getVariables()
    SM->>PM: sendDapRequest('variables')
    PM->>PW: DAP command
    PW->>DA: variables request
    DA-->>PW: variables response
    PW-->>PM: DAP response
    PM-->>SM: Variables data
    SM-->>C: Variable values
```

## Technology Stack

### Core Technologies
- **Runtime**: Node.js 22+ with ES modules
- **Language**: TypeScript 6.x with strict mode (`typescript` `^6.0.2`)
- **Protocol**: Model Context Protocol (MCP) over stdio or Streamable HTTP
- **Debugging**: Debug Adapter Protocol (DAP), via the `@vscode/debugprotocol` types the packages depend on -- no single spec revision is pinned in this repo
- **Testing**: Vitest with 90%+ coverage
- **Bundling**: tsup with `noExternal` for self-contained distributions

### Key Dependencies
- `@modelcontextprotocol/server` (with `node`, `core` and `client`; the v2 MCP TypeScript SDK) - MCP server implementation and transports
- `@vscode/debugprotocol` - DAP type definitions
- `MinimalDapClient (src/proxy/minimal-dap.ts)` - DAP client for adapter communication
- `winston` - Structured logging
- `fs-extra` - Enhanced file system operations

### Architecture Patterns
1. **Dependency Injection** - All major components use constructor injection
2. **Factory Pattern** - ProxyManagerFactory, SessionStoreFactory for testability
3. **Event-Driven** - Extensive EventEmitter usage with proper cleanup
4. **Functional Core** - Pure functions in `src/dap-core/*` for state management (note: `src/proxy/dap-proxy-core.ts` is orchestration code, not part of the pure functional core)
5. **Error Boundaries** - Centralized error handling with user-friendly messages

## Deployment Options

### 1. NPX Distribution (Recommended)
```bash
npx @debugmcp/mcp-debugger stdio        # stdio mode
npx @debugmcp/mcp-debugger http -p 3001 # Streamable HTTP mode (recommended for remote)
```
- Self-contained bundles with all dependencies
- No installation required
- CLI bundle includes all workspace packages
- Proxy bundle includes all proxy dependencies

### 2. Local Node.js
```bash
pnpm install && npm run build
node dist/index.js stdio                # stdio mode
node dist/index.js http -p 3001         # Streamable HTTP mode (recommended)
```

### 3. Docker Container
- Dockerfile configured for stdio and HTTP modes
- Python + debugpy, Node + js-debug, a JDK 21, CodeLLDB with g++, GnuCOBOL and the Dart SDK pre-installed; Go, .NET and Flutter are host-only
- Volume mounting for workspace access
- Uses bundled versions for minimal image size

### 4. Python Launcher
- `debug-mcp-server-launcher` on PyPI provides a `debug-mcp-server` entry point
- Auto-detects Docker or falls back to local Node.js

## Bundle Architecture

The project uses a dual-bundle approach for distribution:

### CLI Bundle (`cli.mjs`)
- Built with tsup using `noExternal: [/./]`
- Includes all workspace dependencies
- ESM format for modern Node.js compatibility
- Entry point for npx distribution (the npm package exposes `./dist/cli` as the bin shim, which loads `cli.mjs`)

### Proxy Bundle (`proxy-bundle.cjs`)
- Separate bundle for the DAP proxy process
- CommonJS format for child process compatibility
- Includes all proxy dependencies (fs-extra, winston, etc.)
- Auto-detected by proxy bootstrap. The `DAP_PROXY_WORKER` environment variable is set internally by the bootstrap to signal worker-mode detection to the proxy entry point.

This architecture enables:
- Zero-dependency npx distribution
- Minimal Docker images without node_modules
- Fast startup times with pre-bundled code
- Simplified deployment across environments

## Security Considerations

1. **Process Isolation** - Each debug session gets its own proxy worker process. The target process behavior depends on mode: in launch mode, the proxy worker spawns the debug adapter which in turn launches the target; in attach mode, the target is an external process that the adapter connects to.
2. **Path Validation** - Script paths validated before execution
3. **Timeout Protection** - All operations have configurable timeouts
4. **Resource Cleanup** - Automatic cleanup of orphaned processes, including two startup reapers that kill tagged debuggee JVMs (`src/utils/jvm-orphan-reaper.ts`) and proxy worker chains (`src/utils/proxy-orphan-reaper.ts`) whose owning server died without cleanup

## Performance Characteristics

- **Startup Time**: ~1-2s for session initialization
- **Command Latency**: <100ms for most DAP commands
- **Memory Usage**: ~50MB base + ~20MB per active session
- **Concurrent Sessions**: Limited by system resources. One `DebugMcpServer` core per process in every mode (issue #1025): in Streamable HTTP mode each MCP session is one SDK `Server` facade over it, routed by `Mcp-Session-Id`, so several clients run concurrently against the same debug sessions — the id is the capability, one process per agent is the isolation. STDIO mode supports a single client connection.

## Error Handling Strategy

The system uses centralized error messages (`src/utils/error-messages.ts`) with:
- User-friendly error descriptions
- Troubleshooting suggestions
- Consistent timeout messages
- Detailed logging for debugging

Example from error-messages.ts:
```typescript
proxyInitTimeout: (timeout: number, progress?: ProxyInitProgress) =>
  // Invariant first sentence; the rest reflects how far initialization got
  // (spawned? transport connected? which DAP request is unanswered?) so the
  // error never blames a missing install when the adapter demonstrably
  // connected (issue #493)
  `Debug proxy initialization did not complete within ${timeout}s. ` + /* stage-aware detail */
```

## Next Steps

- See [Component Design](./component-design.md) for detailed component documentation
- See [Testing Architecture](./testing-architecture.md) for test patterns and coverage
- See [Development Guide](../development/setup-guide.md) for getting started
