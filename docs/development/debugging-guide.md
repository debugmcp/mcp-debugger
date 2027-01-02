# MCP Debug Server - Debugging Guide

This guide covers how to debug the MCP Debug Server itself during development. Yes, we're debugging the debugger! 🐛

## Overview

> **Warning**: `console.log`, `console.error`, and all other `console` methods are silenced at process startup (regardless of transport mode — STDIO and HTTP) to protect stdio/IPC transports from being corrupted by unexpected output. Any `console.*` calls you add to server or proxy code will produce no output. Use `this.logger.debug(...)` (or another Winston logger method) for in-process logging, or write directly to a file (e.g., `fs.appendFileSync('/tmp/debug.log', ...)`) for low-level startup diagnostics.

Debugging a debug server presents unique challenges:
- Multiple processes (server, proxy, debug adapter)
- Cross-process communication via IPC
- Async operations and event-driven architecture
- Protocol-level interactions (MCP, DAP)

## Development Tools

### 1. VS Code Debugger

The project includes launch configurations for debugging:

```json
// .vscode/launch.json
{
  "type": "node",
  "request": "launch",
  "name": "Debug Server (STDIO)",
  "skipFiles": ["<node_internals>/**"],
  "program": "${workspaceFolder}/dist/index.js",
  "outFiles": ["${workspaceFolder}/dist/**/*.js"],
  "preLaunchTask": "npm: build",
  "env": {
    "DEBUG": "*",
    "LOG_LEVEL": "debug"
  }
}
```

### 2. Chrome DevTools

For advanced debugging:

```bash
# Start with inspector
node --inspect dist/index.js

# Or break on first line
node --inspect-brk dist/index.js
```

Then open Chrome and navigate to `chrome://inspect`.

### 3. Debug Logging

Enable comprehensive logging:

```bash
# All debug output
DEBUG=* node dist/index.js

# Specific modules
DEBUG=mcp:*,proxy:* node dist/index.js

# With log file
LOG_LEVEL=debug LOG_FILE=debug.log node dist/index.js
```

## Common Debugging Scenarios

### Debugging a second MCP server with mcp-debugger

Build the checkout, create a JavaScript session, and launch its `dist/index.js` with
`args: ["http", "--port", "0"]`. The operating system chooses a free port; `get_output` reports
the resulting MCP endpoint. If the outer server runs under the development proxy, pass
`dapLaunchArgs.env: { "MCP_EXIT_ON_STDIN_CLOSE": "0" }` so the nested HTTP server is supervised by
the debug session instead of inheriting the proxy's stdin-close policy.

That also means the debug session is the *only* thing that will stop it. A restart kills the outer
backend's own process; on Linux the nested `dist/index.js http --port 0` has no watchdog left and
survives, holding its port. **Call `close_debug_session` on the outer session before
`dev_rebuild_and_restart` (or `dev_restart_debugger`), and again when you are finished** — ending
the session is the teardown step for the nested server.

The nested server inherits the outer JavaScript session's exit-code shim environment
(`NODE_OPTIONS --require .../exitcode-shim.cjs`, `MCP_DEBUGGER_EXITCODE_FILE`, and the
`MCP_DEBUGGER_EXITCODE_CLAIMED=1` the shim stamped on the server). Its JavaScript adapter scrubs
that inherited triplet from every inner launch and stamps its own, so JavaScript sessions on the
nested server report `exitCode` with no extra env (issue #731).

Set a breakpoint in `src/cli/http-command.ts` at
`const sessionIdHeader = req.headers['mcp-session-id'];`, with the condition
`req.body?.method === 'tools/list'`. Connect a separate MCP client to the nested endpoint and
request its tool list. The outer debugger can now inspect `req.body`, step through the HTTP
handler, and resume the pending request with `continue_execution`. Keep the outer debugger's
connection active while the nested server is paused.

Debug sessions on a Streamable HTTP server belong to the process, not to the MCP client session
that created them (one `DebugMcpServer` core per process, one SDK `Server` facade per MCP
session; issue #1025). A one-shot driver script that opens a fresh MCP session per run reaches
the debug session its previous run created by id, and `list_debug_sessions` lists it. Nothing
ends a debug session on a timer by default; with `MCP_DEBUG_SESSION_IDLE_MS` set, a session tree
no tool call has named for that long is closed, unless a client is attending the process — while
any client holds its SSE stream open, nothing expires. The abandoned MCP
sessions themselves are reaped separately (`MCP_HTTP_STREAM_LOST_SESSION_MS`, default 2 min after
the stream dropped; `MCP_HTTP_STALE_SESSION_MS`, default 30 min for a pure-POST client).

Pausing a server's **proxy worker** (attach by PID to its `proxy-bootstrap.js` child; the
inspector opens on 9229 unless `NODE_OPTIONS=--inspect-port=…` says otherwise) has one more
constraint: the parent's `ProxyManager.stop()` force-kills the worker 5 s after sending it the IPC
terminate, and on Windows that is `taskkill /T /F`, which a paused worker does not survive. Pause
the parent too, on `this.logger.warn(` inside that 5 s timeout callback in
`src/proxy/proxy-manager.ts`, and resume the worker to completion **before** resuming the parent:
the callback reads the worker's exit only after the parent's own event loop runs, so the kill goes
out the moment the parent continues (measured 2026-10-16 while watching the #885 close from inside
the worker — the parent, resumed first, killed the worker mid-shutdown). Breakpoints in a worker
bind through `dist/`'s source maps: rebuild after every edit to `src/`, or each later line is off
by the lines you added and `set_breakpoint` echoes the wrong statement.

The automated version is
`pnpm exec vitest run --project e2e tests/e2e/mcp-server-self-debug.test.ts` after building.

### Inspecting attach readiness inside the debugger

The integration suite exercises the core CLI and vendored js-debug, including a debugger that
steps through a second debugger while it attaches to a third process:

```bash
pnpm build
pnpm exec vitest run --project integration tests/integration/mcp-server-self-debug.test.ts
```

These three cases run in the normal unit/integration CI gate and use ephemeral ports. They cover
launch, attach without pausing, and the nested verification walkthrough below. The separate e2e
test above also checks the published CLI bundle and nested exit-code reporting.

1. Start an outer debugger **A** over stdio. Use it to launch debugger **B** as an HTTP server,
   following the preceding recipe. Connect another MCP client to B's announced endpoint.
2. Start **C**, `examples/javascript/attach_target.js`, with
   `node --inspect=127.0.0.1:0 examples/javascript/attach_target.js`. Read its inspector port from
   stderr. C increments a counter and prints a tick every second.
3. In A, set a source breakpoint in `src/session/attach/attach-controller.ts` on
   `const verification = await verifyAttachThreads(this.ctx, {`, with condition
   `attachConfig.stopOnEntry === false`.
4. Create a JavaScript session through B and call `attach_to_process` with C's inspector port,
   `stopOnEntry: false`, and `verifyTimeout: 10000`. Keep that request pending while A inspects B.
5. A stops inside B's attach controller. Evaluate `attachConfig.stopOnEntry`, then call
   `step_into`. The frame enters `src/session/attach/attach-verification.ts`; evaluating
   `input.verifyTimeoutMs` returns `10000`. Clear A's breakpoint and continue B.
6. B's attach completes. Through B, set a breakpoint at `counter += 1;` in C and inspect
   `counter` when it stops. Clear the breakpoint, continue, and detach. C keeps printing ticks.
   Close B's session, close A's session to stop B, close both clients, and stop C.

An observed transcript from the integration test (the counter varies):

```text
A: attachConfig.stopOnEntry -> false
A: step_into -> src/session/attach/attach-verification.ts
A: input.verifyTimeoutMs -> 10000
B: attach_to_process -> success: true, state: running
B: breakpoint in C -> counter: 65
B: detach_from_process -> C keeps ticking
```

This walkthrough exposed #758: the old controller jumped past verification whenever
`stopOnEntry` was false. The accompanying DAP trace exposed #762: a child answered `threads`
before its attach response and breakpoint replay completed. Verification now waits for completed
adoption in both pause modes. `stopOnEntry: false` suppresses the debugger's pause request; a
breakpoint or exception can still stop the target during attach and is reported as paused.

The other two integration cases queue a conditional breakpoint in B's HTTP handler before launch
or attach, then immediately inspect the first matching MCP request after startup succeeds. They
require a verified breakpoint and nonempty threads without caller-side readiness retries.

### 1. Server Won't Start

**Symptoms**: Server exits immediately or hangs

**Important**: The entry prologue (`src/cli/entry-prologue.ts`, the first import of both `src/index.ts` and the npm bundle's `cli-entry.ts`) silences every `console` method before anything else loads, to protect stdio/IPC transports. Adding `console.log` anywhere in the server will produce no output. Use the Winston logger or write to a file instead.

**Debug Steps**:

```typescript
// Anywhere in the server — use the logger, not console (console is silenced by the prologue)
import fs from 'fs';
// Write diagnostics to a file since console output is suppressed
fs.appendFileSync('/tmp/mcp-debug-startup.log',
  `[DEBUG] Starting server with args: ${process.argv.join(' ')}\n`);

// Transport startup is managed in src/cli/stdio-command.ts and src/cli/http-command.ts,
// not in DebugMcpServer.start() (which only logs startup/build info).
// To debug transport binding, add logger calls to the CLI command handlers.
```

### 2. Proxy Process Issues

**Symptoms**: Proxy doesn't spawn or exits immediately

**Debug Steps**:

```typescript
// In ProxyManager.start() — use this.logger, not console (console is silenced)
this.logger.debug('[DEBUG] Spawning proxy with:', {
  script: proxyScriptPath,
  sessionId: config.sessionId,
  env: Object.keys(env)
});

// Monitor process events
this.proxyProcess.on('spawn', () => {
  this.logger.debug('[DEBUG] Proxy spawned, PID:', this.proxyProcess.pid);
});

this.proxyProcess.on('error', (err) => {
  this.logger.error('[DEBUG] Proxy error:', err);
});

this.proxyProcess.stderr?.on('data', (data) => {
  this.logger.error('[DEBUG] Proxy STDERR:', data.toString());
});
```

### 3. IPC Communication Problems

**Symptoms**: Messages not received, commands timeout

**Debug Steps**:

```typescript
// In proxy message handler — use this.logger, not console (console is silenced)
private handleProxyMessage(rawMessage: unknown): void {
  this.logger.debug('[DEBUG] Raw message:', JSON.stringify(rawMessage, null, 2));

  if (!isValidProxyMessage(rawMessage)) {
    this.logger.warn('[DEBUG] Invalid message format:', {
      type: typeof rawMessage,
      keys: rawMessage ? Object.keys(rawMessage) : null
    });
    return;
  }

  const message = rawMessage as ProxyMessage;
  this.logger.debug('[DEBUG] Parsed message type:', message.type);
}

// In proxy process — use the proxy's logger instance
this.logger.debug('[DEBUG Proxy] Received from parent:', msg);

this.logger.debug('[DEBUG Proxy] Sending test message:', testMsg);
```

### 4. DAP Protocol Issues

**Symptoms**: Debugpy not responding, breakpoints not working

**Debug Steps**:

```typescript
// Log incoming DAP events — use this.logger, not console (console is silenced).
// MinimalDapClient emits each DAP event under its own name ('stopped',
// 'initialized', ...) plus a generic 'event' wrapper; there are no 'send'/'receive'
// events. To trace outgoing requests, add logging inside sendRequest() itself.
this.dapClient.on('event', (evt) => {
  this.logger.debug('[DAP event]', JSON.stringify(evt, null, 2));
});

this.dapClient.on('stopped', (body) => {
  this.logger.debug('[DAP stopped]', JSON.stringify(body, null, 2));
});

// Track request lifecycle
// Note: There are two layers of request correlation:
// - Raw DAP responses (in MinimalDapClient): correlated by `request_seq`
// - Proxy-to-parent `dapResponse` envelopes (in ProxyManager): correlated by `requestId`
this.logger.debug('[DEBUG] Sending DAP request:', {
  command,
  request_seq,  // For raw DAP responses
  requestId,    // For proxy dapResponse envelopes
  args: JSON.stringify(args)
});
```

### 5. State Management Issues

**Symptoms**: Incorrect state transitions, stuck states

**Debug Steps**:

```typescript
// Condensed from src/session/session-manager-core.ts
protected _updateSessionState(session: ManagedSession, newState: SessionState, write: StateWrite | TestSetupWrite): void {
  const from = session.state;
  const boundary = this.stateShadow.begin(session, write);          // the facts its guards read
  this.writeSessionState(session, newState);                        // the write itself, below
  this.stateShadow.check(session, from, newState, write, boundary); // observes only
}

private writeSessionState(session: ManagedSession, newState: SessionState): void {
  if (newState === SessionState.PAUSED && !session.lastStop) {
    throw new Error(`Invariant violation: session ${session.id} cannot enter PAUSED without lastStop`);
  }
  if (session.state === newState) return;
  this.logger.info(`[SM _updateSessionState ${session.id}] State change: ${session.state} -> ${newState}`);
  this.sessionStore.updateState(session.id, newState);
  const { lifecycle, execution } = mapLegacyState(newState);
  this.sessionStore.update(session.id, { sessionLifecycle: lifecycle, executionState: execution });
  this.notifySessionStateListeners(session.id);
  this.notifySubtreeListeners(session);
}
```

Every call names its site and the event of its transition (`{ site: 'handleTerminated', event: 'terminated' }`),
and the transition table in `src/session/machine/transition-table.ts` says which phases each event may move a
session between. The shadow check (`src/session/machine/shadow.ts`) records a verdict for each call and refuses
nothing: a transition the table does not list, or one whose guard is not met, is one `[state-shadow]` warn line in
the log. `MCP_STATE_SHADOW=off` turns it off; `MCP_STATE_SHADOW_LOG=<directory>` writes every verdict there as
ndjson. The unit test project runs it with `MCP_STATE_SHADOW=strict`, where a transition the table does not list
fails the test. See [the session state machine](../architecture/session-state-machine.md).

## Advanced Debugging Techniques

### 1. Process Tree Visualization

```bash
# On Unix/macOS
ps aux | grep -E "node|python|debugpy" | grep -v grep

# With tree view
pstree -p $(pgrep -f "mcp-debug-server")

# On Windows
wmic process where "name like '%node%' or name like '%python%'" get processid,parentprocessid,commandline
```

### 2. Network Port Monitoring

```bash
# Check if debugpy is listening
netstat -an | grep 5678

# On macOS
lsof -i :5678

# Monitor connection attempts
tcpdump -i lo0 port 5678
```

### 3. File System Monitoring

The main server log and session logs share the [state directory](../diagnostics.md).
On Windows this defaults to `%LOCALAPPDATA%\mcp-debugger`. Set `DEBUG_MCP_STATE_DIR`
to an absolute directory to override the default on any platform.

```bash
# Main server log (per-pid, issue #121). STATE is the server's state directory:
# Typical Linux and macOS defaults
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/mcp-debugger"
[ -d "$STATE" ] || STATE="${TMPDIR:-/tmp}/debug-mcp-server"
STATE="${DEBUG_MCP_STATE_DIR:-$STATE}"
tail -f "$STATE"/debug-mcp-server-*.log

# Per-session logs: one directory per LAUNCH ATTEMPT in the state directory.
# Names come from src/proxy/session-log-layout.ts, so they cannot drift from
# the files actually written.
ls "$STATE"/sessions/<sessionId>/run-*/
#   proxy-<sessionId>.log        the DAP routing decisions
#   <sessionId>.log              the adapter's own output
#   dap-trace-<sessionId>.ndjson only when DAP_TRACE=1

# Monitor file descriptor usage
lsof -p $(pgrep -f "proxy-bootstrap")
```

Traces and proxy logs record memory contents in `readMemory` and `writeMemory` as a decoded byte count (`<N bytes>`).

Reaching for the filesystem is often unnecessary. A failed `start_debugging` already
carries the diagnostics with it (`src/session/launch/proxy-failure-diagnostics.ts`):
`data.initProgress` says how far initialization got, and `data.proxyLogPath` plus
`data.proxyLogResource` point at the log. The resource is the remote-safe route --
read `debug://sessions/{id}/proxy-log` over MCP (a bounded 64 KiB / 80-line tail) when
you have no shell in the container or pod. `debug://sessions/{id}/output` carries the
debuggee's own stdout/stderr and supports `resources/subscribe`.

### 4. Memory Profiling

```typescript
// Add heap snapshots
import v8 from 'v8';
import fs from 'fs';

function takeHeapSnapshot(label: string) {
  const fileName = `heap-${label}-${Date.now()}.heapsnapshot`;
  const writtenPath = v8.writeHeapSnapshot(fileName);
  // Note: console.log is silenced at startup — use fs.appendFileSync or the Winston logger instead
  fs.appendFileSync('/tmp/heap-debug.log', `[DEBUG] Heap snapshot written to ${writtenPath}\n`);
}

// Usage
takeHeapSnapshot('before-session-create');
// ... create sessions
takeHeapSnapshot('after-session-create');
```

### 5. Event Tracing

> **Note:** `console.log` is silenced at startup in all transport modes (stdio and http) to protect the JSON-RPC protocol. Event tracing output will not appear unless you redirect logging to a file.

```typescript
// Trace all events
// Note: console.log is silenced in all transport modes. Use fs.appendFileSync to a debug file.
const originalEmit = EventEmitter.prototype.emit;
EventEmitter.prototype.emit = function(event: string, ...args: any[]) {
  fs.appendFileSync('/tmp/event-trace.log', JSON.stringify({
    emitter: this.constructor.name,
    event,
    args: args.length,
    stack: new Error().stack?.split('\n')[2]
  }) + '\n');
  return originalEmit.apply(this, [event, ...args]);
};
```

## Debugging Test Failures

### 1. Verbose Test Output

```bash
# Run with full output
npm test -- --reporter=verbose

# Debug specific test
DEBUG=* npm test -- tests/unit/proxy/proxy-manager.start.test.ts

# With Node debugging
node --inspect-brk node_modules/.bin/vitest run tests/core/unit/session/session-manager-state.test.ts
```

### 2. Test Timeout Debugging

```typescript
it('should complete operation', async () => {
  // In test files, console methods are available (silencing only applies to
  // the server/proxy processes, not the vitest runner).
  console.log('[TEST] Starting operation');

  const checkpoints = [];
  const addCheckpoint = (name: string) => {
    checkpoints.push({ name, time: Date.now() });
    console.log(`[TEST] Checkpoint: ${name}`);
  };

  addCheckpoint('start');
  await operation1();
  addCheckpoint('after-op1');
  await operation2();
  addCheckpoint('after-op2');

  // If timeout, log checkpoints
  process.on('uncaughtException', () => {
    console.log('[TEST] Checkpoints:', checkpoints);
  });
});
```

### 3. Mock Inspection

```typescript
// Log all mock calls
afterEach(() => {
  console.log('[TEST] Mock calls:', {
    logger: mockLogger.info.mock.calls,
    fileSystem: mockFileSystem.readFile.mock.calls,
    network: mockNetworkManager.findFreePort.mock.calls
  });
});
```

## Production Debugging

### 1. Enable Debug Mode

```json
// In MCP settings
{
  "mcpServers": {
    "debug-mcp-server": {
      "command": "node",
      "args": ["path/to/dist/index.js", "stdio"],
      "env": {
        "DEBUG": "mcp:*,session:*,proxy:*",
        "LOG_LEVEL": "debug",
        "LOG_FILE": "/tmp/mcp-debug.log"
      }
    }
  }
}
```

### 2. Diagnostic Commands

Adding a tool touches three files, and the types make it impossible to do two of the three
and forget the last one. `src/server.ts` is not one of them -- it is a composition root now,
with no request handlers of its own.

1. **Name it** in `TOOL_NAMES` (`src/server/tool-schemas.ts`). This is the tool namespace;
   everything else is keyed off it.
2. **Advertise it** by adding a schema to `buildToolDefinitions()` in the same file. The
   return type rejects a schema whose name is not in `TOOL_NAMES`.
3. **Handle it** by adding an entry to `TOOL_HANDLERS` (`src/server/handlers/index.ts`), a
   `Readonly<Record<ToolName, ToolHandler>>`. A name in `TOOL_NAMES` with no handler, and a
   handler under a name that is not in `TOOL_NAMES`, are both *compile* errors.

```typescript
// src/server/handlers/diagnostic-tools.ts
export const debugDiagnosticsTool: ToolHandler = async (_ctx, _args) => {
  return jsonResult({
    pid: process.pid,
    uptime: process.uptime(),
    memory: process.memoryUsage(),
    versions: process.versions
  });
};

// src/server/handlers/index.ts
export const TOOL_HANDLERS: Readonly<Record<ToolName, ToolHandler>> = Object.freeze({
  // ...
  debug_diagnostics: debugDiagnosticsTool,
});
```

What the types do *not* enforce is that every name in `TOOL_NAMES` actually reaches
`tools/list`, and in that order. The snapshot fence
(`tests/core/unit/server/server-tool-list-snapshot.test.ts`) asserts that for every gating
mode, so expect to run it with `-u` after a deliberate schema change -- it covers 24
combinations of breakpoint-addressing, variable-access and container modes.

Dispatch itself is `registerToolHandlers()` in `src/server/tool-dispatch.ts`: it validates
`inputSchema.required` at the MCP boundary, looks the name up in `TOOL_HANDLERS`, and wraps
the result. Handlers never re-implement that plumbing. A handler that blocks takes the
request's abort signal from its fourth argument (`extra.signal`) and releases its wait on it.

Those three files are the code. A tool that ships also moves these, none of which the
compiler will remind you about:

- the count in `tests/core/unit/server/server-required-arguments.test.ts`, and the mock in
  `tests/core/unit/server/server-test-helpers.ts` (`createMockSessionManager`) if the tool
  adds a `SessionManager` method;
- every doc that states the tool count or lists the tools -- `node scripts/check-docs.mjs`
  names the ones it can find (it reads `TOOL_NAMES`, and requires `README.md` and
  `docs/tool-reference.md` to mention every tool), but not `ARCHITECTURE.md`,
  `CONTRIBUTING.md`, the roadmap's freeze line, the `autoApprove` list in
  `docs/docker-support.md`, or the comment in `packages/mcp-debugger/extensions/mcp-debugger.js`;
- the agent-facing text: `skills/debugging/SKILL.md`, its condensed copy in
  `src/skill-content.ts`, and the tool list in `CLAUDE.md`;
- real coverage in `tests/e2e/comprehensive-mcp-tools.test.ts`, whose matrix is derived
  from `TOOL_NAMES` and reports an unexercised tool as PENDING;
- a changelog fragment (`changelog.d/<issue>.added.md`).

### 3. Health Checks

Note: the HTTP command handler (`src/cli/http-command.ts`) exposes a `GET /health` endpoint on the same port as the server. No separate server is needed:

```bash
# Query the built-in health endpoint (default port 3001)
curl http://localhost:3001/health
# Returns: { "status": "ok", "mode": "http", "listening": { "address", "port" }, "connections": N,
#            "attended": bool, "listenStreams": N,
#            "sessions": [<Mcp-Session-Id>…],
#            "details": [{ "id", "openStreams", "streamLost", "idleMs" }],
#            "debugSessions": [{ "id", "name", "language", "state", "parentSessionId"?, "idleMs"? }] }
```

## Debugging Checklists

### Server Startup Issues
- [ ] Check Node.js version (`node --version`)
- [ ] Verify all dependencies installed (`npm ls`)
- [ ] Check for port conflicts
- [ ] Verify file permissions on log directory
- [ ] Check environment variables
- [ ] Look for TypeScript compilation errors

### Proxy Communication Issues
- [ ] Verify proxy script exists and is executable
- [ ] Check IPC channel is established
- [ ] Monitor process spawn events
- [ ] Check for stderr output
- [ ] Verify message serialization format
- [ ] Look for uncaught exceptions in proxy

### Python Debugging Issues
- [ ] Verify Python path is correct
- [ ] Check debugpy is installed (`pip show debugpy`)
- [ ] Verify script path is absolute
- [ ] Check for Python syntax errors
- [ ] Monitor debugpy adapter output
- [ ] Verify DAP message format

### Memory/Performance Issues
- [ ] Check for event listener leaks
- [ ] Monitor session cleanup
- [ ] Verify process termination
- [ ] Check for circular references
- [ ] Monitor file descriptor usage
- [ ] Profile CPU usage during operations

## Tips and Tricks

1. **Use Conditional Breakpoints**
   ```typescript
   // Break only for specific session
   if (sessionId === 'problematic-session-id') {
     debugger; // VS Code will stop here
   }
   ```

2. **Add Temporary Logging** (remember: all `console` methods are silenced at startup)
   ```typescript
   const DEBUG_THIS = true;
   if (DEBUG_THIS) this.logger.debug('[TEMP]', { data });
   ```

3. **Binary Search for Issues**
   - Comment out half the code
   - See if issue persists
   - Narrow down to problematic section

4. **Use Git Bisect**
   ```bash
   git bisect start
   git bisect bad HEAD
   git bisect good v0.8.0
   # Git will help find the breaking commit
   ```

5. **Create Minimal Reproduction**
   - Isolate the problem
   - Remove unnecessary code
   - Create standalone test case

## Summary

Debugging the MCP Debug Server requires:
- Understanding the multi-process architecture
- Monitoring IPC communication
- Tracking async operations
- Using appropriate debugging tools
- Following systematic debugging approach

Remember: When debugging gets tough, add more logging via the Winston logger (not `console`, which is silenced at startup).
