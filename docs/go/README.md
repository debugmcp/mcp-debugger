# Go Debugging with Debug MCP Server

The Debug MCP Server provides support for Go debugging through [Delve](https://github.com/go-delve/delve) (dlv), Go's native debugger with DAP (Debug Adapter Protocol) support. This document explains how to use the Go debugging capabilities.

## Prerequisites

Before using the Go debugging features, ensure you have:

1. **Go 1.18 or higher** installed from [go.dev/dl](https://go.dev/dl/)
2. **Delve 1.6.0+** installed (that is when `dlv dap` landed; current releases are 1.2x):
   ```bash
   go install github.com/go-delve/delve/cmd/dlv@latest
   ```

Verify your installation:
```bash
go version    # Should show 1.18 or higher
dlv version   # Should show Delve version
dlv dap --help # Should show DAP help (confirms DAP support)
```

If `dlv` is not on your `PATH` (a common case when `GOPATH/bin` is not exported), point the
server at it with the `DLV_PATH` environment variable — set it to the Delve **binary**, not
its directory. The session's `executablePath` takes precedence over `DLV_PATH`; with neither
set, the adapter looks for `dlv`/`dlv-dap` on `PATH` and then in `GOPATH/bin`.

## Attach to a running Go process

Create a session with `create_debug_session {"language":"go"}`, then use
`attach_to_process {"sessionId":"<id>","processId":12345}` with the local PID.
The server starts `dlv dap` locally. Connecting to a headless Delve port is
not supported yet ([#1537](https://github.com/debugmcp/mcp-debugger/issues/1537)).

Delve pauses by default at its entry stop, wherever the process was executing.
For a sleeping goroutine the answer may show the first program frame below
`runtime.gopark` and explain the hidden frame. Use `list_threads` while paused
to see goroutines. With `stopOnEntry: false` the process resumes after setup,
and the attach answers `running` with a `note`: Delve lists no goroutines while
the program runs (see [Goroutine-Aware Debugging](#goroutine-aware-debugging) below). Pause before selecting a
goroutine.

For reliable stepping and locals, build with `go build -gcflags="all=-N -l"`.
An optimized binary can still hit breakpoints but some values may be unavailable.
The program keeps its original stdout and stderr. Only Delve's console messages
reach `get_output`. Optional `adapterConfig` settings are `substitutePath`,
`stackTraceDepth`, `showGlobalVariables`, `hideSystemGoroutines`, `goroutineFilters`
and `backend`.

`detach_from_process {"sessionId":"<id>"}` releases the target, even while
paused. On Linux the target runs again and local Delve exits. With
`terminateProcess: true`, Delve detaches and sends SIGINT on Linux. A program
can handle or ignore it. A successful request alone does not confirm exit.

### Platform requirements

- **Linux.** With Ubuntu's default `ptrace_scope=1`, an unprivileged local
  debugger started by this server cannot attach by PID to an existing process
  that did not opt in, even under the same user. Delve reported the following
  for a same-user target.

  > Failed to attach: Could not attach to pid 379564: this could be caused by a kernel security setting, try writing "0" to /proc/sys/kernel/yama/ptrace_scope

  The target can opt in with `prctl(PR_SET_PTRACER, ...)`. The
  [example](../../examples/go/attach_target/ptrace_linux.go) uses
  `PR_SET_PTRACER_ANY` for a disposable test process. The system-wide
  `ptrace_scope=0` alternative relaxes tracing restrictions for every process.
  See [diagnostics](../diagnostics.md). An already traced process can produce
  the same error.
- **macOS.** PID attach is not verified.
- **Windows.** Attach by PID is not verified on Windows. An antivirus product removed Delve after one attach in testing.

## Debugging Workflow

### 1. Create a Debug Session

First, create a Go debug session:

```text
create_debug_session { "language": "go", "name": "My Go Debug Session" }
```

This returns a session ID that you'll use for all subsequent debugging commands.

### 2. Build Your Go Program

Before debugging, compile your Go program with debug symbols:

```bash
go build -gcflags="all=-N -l" -o myprogram main.go
```

The `-gcflags="all=-N -l"` flags disable optimizations and inlining, which are required for accurate debugging.

### 3. Set Breakpoints

Set breakpoints in your code before starting execution:

```text
set_breakpoint { "sessionId": "your-session-id", "file": "/path/to/your/main.go", "line": 15 }
```

You can also set conditional breakpoints:

```text
set_breakpoint { "sessionId": "your-session-id", "file": "/path/to/your/main.go", "line": 20,
                 "condition": "x > 10" }
```

### 4. Start Debugging

Start debugging your Go program. You can use different launch modes:

#### Debug Mode (compile and debug)
```text
start_debugging { "sessionId": "your-session-id", "scriptPath": "/path/to/your/main.go",
                  "dapLaunchArgs": { "mode": "debug", "program": "/path/to/your/main.go",
                                     "stopOnEntry": false } }
```

#### Exec Mode (debug pre-compiled binary)
```text
start_debugging { "sessionId": "your-session-id", "scriptPath": "/path/to/your/compiled/binary",
                  "dapLaunchArgs": { "mode": "exec",
                                     "program": "/path/to/your/compiled/binary" } }
```

#### Test Mode (debug Go tests)
```text
start_debugging { "sessionId": "your-session-id", "scriptPath": "/path/to/your/test/directory",
                  "dapLaunchArgs": { "mode": "test",
                                     "program": "/path/to/your/test/directory" } }
```

#### Package directory (debug a package that is its own module)
```text
start_debugging { "sessionId": "your-session-id", "scriptPath": "/path/to/your/package/dir" }
```
A directory as `scriptPath` is a `debug` target (no `mode` needed) and is its own working
directory, so `go build` runs under the package's own `go.mod` even when a parent directory
holds another module (issue #1036). When the build fails, the launch answer quotes the
compiler's last lines (the same text `get_output` holds) after Delve's own
"Build error: Check the debug console for details."

### 5. Control Execution

When execution pauses at a breakpoint, you can:

#### Step Over (execute current line and pause at next line)
```text
step_over { "sessionId": "your-session-id" }
```

#### Step Into (go into functions called on current line)
```text
step_into { "sessionId": "your-session-id" }
```

#### Step Out (run until exiting current function)
```text
step_out { "sessionId": "your-session-id" }
```

#### Continue (run until next breakpoint)
```text
continue_execution { "sessionId": "your-session-id" }
```

### 6. Examine Program State

When paused, you can examine the program's state:

#### Get Local Variables
```text
get_local_variables { "sessionId": "your-session-id" }
```

#### Get Stack Trace
```text
get_stack_trace { "sessionId": "your-session-id" }
```

#### Evaluate Expressions
```text
evaluate_expression { "sessionId": "your-session-id", "expression": "x + y * 2" }
```

### 7. Close the Session

When finished debugging, close the session:

```text
close_debug_session { "sessionId": "your-session-id" }
```

## Go-Specific Features

### Launch Modes

Delve supports several launch modes:

- **`debug`**: Compile and debug a main package
- **`test`**: Compile and debug a test binary
- **`exec`**: Debug a pre-compiled binary
- **`replay`**: Replay a recorded trace
- **`core`**: Debug a core dump

### Goroutine-Aware Debugging

Go programs use goroutines for concurrency. Delve natively handles goroutines, and the MCP tools reflect this:

- Stack traces show the goroutine context for each frame
- Internal runtime and testing frames (paths containing `/runtime/` or `/testing/`) are filtered out by default (use `includeInternals: true` in `get_stack_trace` to see them)
- Variable inspection works within the current goroutine's stack frame

Note: goroutines reach the MCP tools as DAP threads. `list_threads` returns them (Delve already hides system goroutines — a launch forces `hideSystemGoroutines: true`; an attach defaults to it and takes `adapterConfig.hideSystemGoroutines`), and `get_stack_trace` accepts a `threadId` from that list to inspect one specific goroutine; an explicit id is authoritative and is never silently switched. What is *not* exposed is Delve's goroutine-scoped machinery: `set_breakpoint` has no goroutine filter, and stepping and `continue_execution` take no thread argument — they act on the session's current stopped thread.

While the program runs, Delve lists no goroutines: it answers `threads` with a placeholder, `{ "id": -1, "name": "Current" }`, and with `{ "id": 1, "name": "Dummy" }` when it cannot list them (the program has just exited, for example). Neither is a goroutine, so `list_threads` leaves them out and answers `threads: []` with a `note` saying what Delve returned; `pause_execution` then pauses the program, and `list_threads` lists its goroutines (issue #1643).

### Exception Breakpoints

The Go adapter supports exception breakpoints with two built-in filters: `unrecovered-panic` (break on unrecovered panics) and `runtime-fatal-throw` (break on fatal runtime errors). Delve has no caught/uncaught distinction, so both the `uncaught` and `all` exception break modes arm the same two filters; launch sessions default to `breakOnExceptions: "uncaught"`, which arms both; an attach arms them only when `breakOnExceptions` is passed (an attach applies no default). These are declared in the adapter's capabilities and sent to Delve during session configuration. Custom exception breakpoint configuration can also be provided via `dapLaunchArgs`.

### Exit Code

Delve 1.27 and later send a DAP `exited` event with the code. Older Delve — the only kind a Go older than 1.25 can run — never does; it prints `Process N has exited with status S` to the console instead — under `noDebug` before `terminated`, and in debug mode only in reply to the `disconnect` request. mcp-debugger reads that line back (issue #753). Either way `exitCode` appears in `list_debug_sessions` and in the `start_debugging` run-to-completion summary exactly as for every other language. The line itself is visible in `get_output` (with Delve's `Detaching`) under `noDebug`, and in debug mode on Delve older than 1.27; Delve 1.27+ in debug mode prints it only as the session is torn down, after output capture has ended. On a non-zero exit, Delve's `console` lines (`Type 'dlv help'…`, `Process N has exited with status S`, `Detaching`) are excluded from `outputTail`; in `debug` and `test` mode Delve also sends `Building <pkg>` on `stdout` without a trailing newline ahead of its `console` banner, and because it carries no debugger-only marker to distinguish it from user `stdout`, it stays as its own separate line ahead of the program's output when fewer than 8 program lines follow (#1277). A session closed while the program is still running reports no code — Delve prints `Detaching and terminating target process` instead, and nothing is guessed.

## Known Limitations

### Steps past `runtime.Goexit` miss deferred calls

With Delve 1.26.3 and 1.27.2, `step_over` (Delve's `next`) or `step_out` on a goroutine that `runtime.Goexit` ends never stops in that goroutine's deferred calls; the program runs to the next breakpoint or its end. `t.Fatal`, `t.FailNow` and `t.SkipNow` call `runtime.Goexit`, so a `step_over` across a failing `t.Fatal(...)` in a test with a `defer` runs the test binary to its end. This is [Delve #4472](https://github.com/go-delve/delve/issues/4472), reported upstream on 2026-11-26 (our issue #1199).

Set a breakpoint inside the deferred function: it does stop there.

## Debugging Tips

1. **Always build with debug flags**: Use `-gcflags="all=-N -l"` to disable optimizations
2. **Absolute paths**: Use absolute paths for file references in breakpoints
3. **Internal frame filtering**: Frames from Go runtime/testing paths are filtered by default for cleaner stack traces
4. **Stop on entry**: Delve has a quirk with "unknown goroutine 1" -- `stopOnEntry=false` is a global session-manager default (not Go-specific), and the Go adapter's launch transform also defaults to it when the user has not explicitly specified `stopOnEntry`. An attach defaults to `true` (Delve's entry stop)
5. **Variable inspection**: Delve's DAP output automatically dereferences pointers, and represents slices with length/capacity and maps as key-value pairs
6. **Test debugging**: Use `mode: "test"` to debug Go test functions

## Example: Debugging a Go Program

Here's a complete example debugging a simple Go program:

```go
// main.go
package main

import "fmt"

func main() {
    x := 10
    y := 20
    sum := add(x, y)
    fmt.Printf("Sum: %d\n", sum)
}

func add(a, b int) int {
    return a + b
}
```

1. Build with debug symbols:
   ```bash
   go build -gcflags="all=-N -l" -o myprogram main.go
   ```

2. Create debug session with `language: "go"`

3. Set breakpoint at line 7 (inside `main`)

4. Start debugging with `mode: "exec"` and an **absolute** `scriptPath` to the built binary
   (host mode rejects a relative path such as `./myprogram`)

5. Step through the code and inspect variables

## Stale builds

In `debug` and `test` mode Delve compiles the package for every launch, so nothing can be stale. In `exec` mode (a prebuilt binary as the program) Delve runs it as given and binds breakpoints through its DWARF, while the echo comes from the `.go` on disk. Once `start_debugging` has named the binary, mcp-debugger compares the two: a `set_breakpoint` in a `.go` newer than the binary carries a `warning` naming both files and their mtimes, and `step_*`, `wait_for_stop` and `pause_execution` carry the same sentence as `note` (issue #950). Not covered: attach sessions. The `start_debugging` answer carries it too when the program is already paused when the launch answers, and `get_stack_trace` when its top frame is in such a file (#951). Rebuild with `go build -gcflags="all=-N -l"` to clear it.

## Troubleshooting

### "Delve not found" error
- Ensure Delve is installed: `go install github.com/go-delve/delve/cmd/dlv@latest`
- Check that `dlv` is in your PATH: `which dlv`
- If it is installed but not on `PATH` (e.g. `~/go/bin` is not exported), set `DLV_PATH` to
  the binary — for example `export DLV_PATH="$HOME/go/bin/dlv"` — or pass `executablePath`
  in `create_debug_session`
- Verify DAP support: `dlv dap --help`

### "Go executable not found" error
- Ensure Go 1.18+ is installed: `go version`
- Check that `go` is in your PATH: `which go`

### Breakpoints not hit
- Ensure you built with `-gcflags="all=-N -l"`
- Use absolute paths for file references
- Check that the line number corresponds to an executable statement

### "Unknown goroutine 1" error
- This is a Delve quirk when `stopOnEntry=true`
- The adapter defaults `stopOnEntry=false` to avoid this
- If you need to stop on entry, the error is harmless and execution continues

### Attach fails with a kernel security setting error

Check [platform requirements](#platform-requirements) and whether another debugger already owns the process.

## Additional Resources

- [Delve Documentation](https://github.com/go-delve/delve/tree/master/Documentation)
- [Go Debugging Guide](https://go.dev/doc/diagnostics)
- [DAP Protocol Specification](https://microsoft.github.io/debug-adapter-protocol/)

