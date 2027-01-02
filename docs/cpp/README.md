# C/C++ Debugging with Debug MCP Server

Step-through debugging for C and C++ via **CodeLLDB** — the same vendored LLDB-based adapter the Rust adapter uses. One language id (`cpp`) covers both C and C++ (the way `dotnet` covers C#).

## Architecture

```
MCP Client → mcp-debugger → proxy worker → CodeLLDB (vendored) → LLDB → your binary
```

- CodeLLDB binaries are vendored in `packages/codelldb-common/vendor/codelldb/<platform>/` (shared with the Rust adapter — one ~150 MB copy per platform, downloaded automatically during `pnpm install`).
- The adapter spawns CodeLLDB in TCP mode and speaks DAP to it. No system LLDB or gdb installation is required.
- npm/npx installs get CodeLLDB via the per-platform `@debugmcp/codelldb-*` optional dependencies; setting `CODELLDB_PATH` (e.g. to the VSCode extension's copy) overrides the installed platform package, though a repo/Docker vendored copy still wins over both.

## Prerequisites

- **Prebuilt launches and PID attach need only the vendored CodeLLDB.**
- To launch a lone source file (auto-compile) you need a compiler on PATH — probed in order: `g++`, `clang++`, `c++` (C++); `gcc`, `clang`, `cc` (C):
  - **Windows**: MSYS2/MinGW-w64 (`pacman -S mingw-w64-x86_64-gcc`) or LLVM/clang
  - **Ubuntu/Debian**: `sudo apt install build-essential`
  - **macOS**: `xcode-select --install`

### Compilation Requirements

Compile with **`-gdwarf-4 -O0`**: full debug info, no optimization (optimized code steps unpredictably and optimizes locals away). `-gdwarf-4` matters on Windows: MinGW gcc 11+ defaults to DWARF-5, whose line tables LLDB cannot read from PE-COFF binaries — line breakpoints report "Resolved locations: 0" while function breakpoints (symbol-based) still bind. On Linux/macOS plain `-g` also works, but `-gdwarf-4` is safe everywhere.

**Windows debug-info reality:** CodeLLDB reads **DWARF** (MinGW-w64/clang output) with full fidelity. **MSVC PDB** support is partial — the native PDB reader is enabled (`LLDB_USE_NATIVE_PDB_READER=1`), breakpoints and stepping work, but complex-type variable inspection can degrade. The adapter detects MSVC binaries at launch and warns (`CPP_MSVC_BEHAVIOR=warn|error|continue`, default `warn`). Prefer MinGW-w64/MSYS2 g++ on Windows. (Microsoft's vsdbg cannot be used — its license restricts it to Visual Studio products.)

## Debugging Modes

### Launch Mode

`program` (the `scriptPath` in `start_debugging`) accepts either:

1. **A compiled executable** (primary path):
   ```
   g++ -gdwarf-4 -O0 -o myapp myapp.cpp
   start_debugging scriptPath=/path/to/myapp
   ```
2. **A lone `.c`/`.cpp`/`.cc`/`.cxx` source file** (convenience path): the adapter compiles it (`-gdwarf-4 -O0`) into `.debug-mcp/` next to the source, staleness-checked by mtime and by a build record beside the binary (`<binary>.build.json`: compiler and version, flags, platform, architecture, container or host, the source path as compiled). A binary built in another environment — on the host and seen from the Docker container over a bind mount, say — is rebuilt instead of reused (issue #1035); a binary from before the record existed is rebuilt once.
   - `.debug-mcp/` is created closed to other accounts (mode `0700`) and is used only when it is this account's own directory: a real directory, owned by this account, that no one else can write into. When it is not (another account created it first in a directory everyone can write to, such as `/tmp`; it is a link; or the source directory is read-only) the build goes to this account's private state directory (see [diagnostics](../diagnostics.md)), and the log says why. A `.debug-mcp/` that an earlier version created under a umask of 002 (the default on Ubuntu and Debian) is writable by its group and is not used either, since whether that group is yours alone cannot be checked: `chmod g-w .debug-mcp` makes it usable again.
   - Headers are **not** staleness-tracked — pass `forceRebuild: true` in the launch config after header-only edits.
   - Rebuilds compile to a staging executable before replacing the stable output. On Windows, if a running debugger still locks the stable `.exe`, mcp-debugger launches the successful versioned artifact instead and reuses the newest managed artifact on the next launch. Older unlocked versions are cleaned up automatically.
   - Multi-file projects: build them yourself (make/cmake), then launch the executable.
   - Dialect by extension: `.c` → gcc/clang/cc, everything else → g++/clang++.

### Attach Mode (by PID)

```
attach_to_process sessionId=... processId=<pid>
```

PID only: a `port`, or a non-loopback `host`, is refused by name before CodeLLDB starts (`'cpp' does not attach by port — CodeLLDB attaches to a local process by PID …`; a gdbserver-style remote target goes through `adapterConfig.processCreateCommands`, below), and the PID can be given as `processId`, `adapterConfig.processId` or `adapterConfig.pid` (multiple values must agree numerically, so `"042"` and `42` both identify PID 42). Because the target is on this host (unless `processCreateCommands` chose it, below), `set_breakpoint` accepts `statement` / `expectedContent` on this attach whenever the source file exists here (issue #899).

- The target is held paused after attach (`stopOnEntry` defaults to `true` for attach in every language, not just C/C++; pass `false` to resume immediately). That initial stop is reported as `lastStop.reason: "pause"` (`stopReason: "pause"` in `get_stack_trace`). On Windows it is the `DebugBreakProcess` break-in Windows injects to stop the target, which CodeLLDB reports as an `0x80000003` exception on a helper thread — the adapter's own words stay beside the pause as `rawReason: "exception"` and `description: "Exception 0x80000003 encountered at address …"`, and the anchored thread is the program's (issue #817). A `stopOnEntry: false` attach has no initial stop, so a break-in met first there (a real `__debugbreak()`) is reported as the exception it is.
- While the program runs, CodeLLDB lists no threads: it answers `threads` with a dummy entry, `{ "id": 0, "name": "" }`, which is not a thread. `list_threads` leaves it out and answers `threads: []` with a `note` saying the debugger reported the program running; `pause_execution` pauses it, and `list_threads` then lists the real threads. A `stopOnEntry: false` attach verifies on that same answer once CodeLLDB has accepted the attach, reports `state: "running"` with the same `note`, and sets no thread until the program stops (issue #1643). The same holds for Rust and COBOL, which run on CodeLLDB too.
- `pause_execution` on a **launched** program gets the same treatment on Windows: the break-in lands on the injected helper thread, and the default `get_stack_trace` shows the first thread whose stack reaches the program (the one in `main`, typically) with a `note` naming the thread the stop was reported on; pass that `threadId` to see the ntdll frames (issue #898).
- `detach_from_process` asks the adapter to release the target and reports whether it confirmed the detach. On Windows a stopped target is resumed (DAP `continue`) before the `disconnect` — on detach, on `close_debug_session` and on shutdown — and the detach result reports `data.resumedBeforeDetach: true`: CodeLLDB's Windows detach resumes each thread with the resume state of its last stop, and after a `step_over`/`step_into` that state is still "stepping", so the target would single-step with no debugger attached and exit with `STATUS_SINGLE_STEP` (`0x80000004`) (issue #763). A refused continue leaves `resumedBeforeDetach: false` and a `data.warning`.
- **Linux**: `kernel.yama.ptrace_scope=1` (the default on many distros) only allows attaching to child processes. For arbitrary processes: `sudo sysctl kernel.yama.ptrace_scope=0` (temporary) or run the server with `CAP_SYS_PTRACE`.
- **Windows**: attach requires same-or-higher privilege than the target.
- Adapter-specific attach extras go in `adapterConfig` (issue #336): `program` is CodeLLDB's explicit-binary hint for symbol resolution, and `initCommands` runs LLDB commands before the attach. Both matter when the module paths in `/proc/<pid>/maps` are not openable from the debugger's mount namespace (e.g. a kubectl-debug ephemeral container):

  ```text
  attach_to_process {sessionId, processId: 1,
                     adapterConfig: {program: "/proc/1/root/pricer"}}
  # or equivalently:
  attach_to_process {sessionId, processId: 1,
                     adapterConfig: {initCommands: ["settings set target.exec-search-paths /proc/1/root"]}}
  ```

  For the full Kubernetes ephemeral-sidecar flow (flags, symbols, turnkey manifests), see the [Kubernetes debugging recipe](../kubernetes.md).

- **A remote target (gdbserver, QEMU, OpenOCD, `rr replay`)** is reached through `adapterConfig.processCreateCommands`, beside the `processId` the attach requires. CodeLLDB runs those commands instead of attaching to the PID, so the process being debugged is whichever one they connect to. That may be the PID's own process (a local gdbserver attached to it) or any other; the server cannot tell (measured with the vendored CodeLLDB on Linux, issue #1654):

  ```text
  attach_to_process {sessionId, processId: <pid>, stopOnEntry: false,
                     adapterConfig: {processCreateCommands: ["gdb-remote 127.0.0.1:1234"]}}
  ```

  The answer's `message` does not name the PID: it is `Attached to the target chosen by processCreateCommands`. Its `warning` says `processCreateCommands chose the attach target: process PID <pid> may not be the process being debugged, and the target's host is not known, so set_breakpoint does not check statement or expectedContent against files on this host`. The message and the warning name the key and never repeat the commands; the server's logs and an engine error can still contain them. The session counts as an attach whose target host is not known, whether the gdbserver runs on this machine or another: `set_breakpoint` refuses `statement`, does not check `expectedContent` (use line addressing), and its answer carries no `content`/`context`; a `restart_debugging` does not move statement-anchored breakpoints by the file here. The source line shown beside a stop is still read from the file here when the stop's path opens on this host. A `start_debugging` attach (`dapLaunchArgs: {request: "attach", …}`) given the key, in either `dapLaunchArgs` or `adapterLaunchConfig` (the latter wins when both hold it), is treated the same way and carries the same sentence in its `warning`. COBOL's shim forwards the key unchanged, so the same holds there.

  What counts: a list with at least one entry, or any other value that is not absent, `null` or `""`. An empty list changes nothing; a value that is not a list of commands still counts, the conservative reading. What was measured with a single `gdb-remote` beside a PID attach: `initCommands` and `postRunCommands` still debug the PID, and the answer names it; `targetCreateCommands` and `preRunCommands` make CodeLLDB refuse the attach (`a process is already being debugged`), so the attach fails.

## Advanced CodeLLDB Features (pass-through)

Unrecognized keys in the launch config flow through to CodeLLDB untouched, so its full power stays available:

| Feature | Launch config |
|---|---|
| Core dump post-mortem | `"targetCreateCommands": ["target create -c /path/to/core myapp"]` |
| Remote gdbserver / QEMU / OpenOCD | `"targetCreateCommands": ["target create myapp"], "processCreateCommands": ["gdb-remote localhost:1234"]` |
| rr reverse debugging | attach CodeLLDB to `rr replay -s <port>` via `gdb-remote` (rr ≥ 5.3) |
| LLDB scripting | `"initCommands"`, `"preRunCommands"`, `"postRunCommands"` |
| Path mapping | `"sourceMap": {"/build/path": "/local/path"}` |
| Expression engine | `"expressions": "native" \| "simple" \| "python"` |

Data breakpoints (hardware watchpoints), disassembly view, instruction stepping, and memory reads are supported by the engine; exposure depends on the MCP tool surface.

A launch treats `processCreateCommands` or `targetCreateCommands` as selecting the target unless its effective value is absent, `undefined`, `null`, an empty string or an empty list. The start or restart warning names the keys, and line context identifies the host file and says the target is not verified to be on this host. Use the target's file and line for breakpoints because the server refuses `statement`, skips the `expectedContent` check with a warning and omits the stale-build warning.

## Debugging Workflow

1. `create_debug_session` with `language: "cpp"`
2. Build your program with `-gdwarf-4 -O0` (or point at a lone source file)
3. `set_breakpoint` on the source file (or `function: "name"` for function breakpoints — a bare `main` works fine in C/C++; add `logMessage: "count={count} hex={count,x}"` for a non-stopping logpoint — CodeLLDB uses `{expr}`, `{expr,fmt}` with `c`/`h`/`x`/`o`/`d`/`b`/`f`/`p`/`u`/`s`/`y`/`Y`/`[N]`, and `{/nat values.size()}` for function/method calls under the default `"simple"` expression mode, or bare calls when `"expressions"` is `"native"` or `"python"`, whereas colon format specs like `{x:#x}` or `{total:.2f}`, `{{x}}`, empty `{}`, bare calls under `"simple"`, and `.N` tuple-index `u32` overflows in `logMessage` or `condition` are refused up front when the resolved CodeLLDB version is `1.12.3` so they cannot panic the adapter, issue #1358). CodeLLDB keeps at most one source breakpoint per file and line, so `set_breakpoint` refuses a second source breakpoint on a line that already holds one (returning `existingBreakpointId`); remove the existing breakpoint with `remove_breakpoint` first, or combine both outputs into one `logMessage` (issue #1593). The duplicate check compares resolved paths exactly, so different spellings of the same file can bypass it.
4. `start_debugging` with the executable (or source) path
5. Step (`step_over`/`step_into`/`step_out`), `continue_execution`, `pause_execution`
6. Inspect: `get_stack_trace`, `get_local_variables`, `evaluate_expression` (LLDB expressions, e.g. `ptr->field`, `vec.size()`). Frames CodeLLDB names by symbol (`@NtWaitForSingleObject`, `@BaseThreadInitThunk`, `@__tmainCRTStartup`) are native code without debug info — system libraries and CRT start-up. The display filter hides them by default on Windows as it hides `__libc_start_main`/`_start` on Linux (`hiddenFrames` counts them; `includeInternals: true` shows them, flagged `unresolvedSource: true` with a `note` that says what they are). Inspection anchors on the first visible frame, which for a program asleep in `std::this_thread::sleep_for` is that system-header template frame, not `main`; when the stop itself sits in a hidden frame of the anchored thread, the response discloses it as `pausedFrame`. The program's own frames are the ones with a file path (issues #816, #824)
7. `get_output` for captured stdout/stderr (Windows: forwarded via adapter stdio; POSIX: CodeLLDB output events)
8. `close_debug_session`

## Exceptions

- `breakOnExceptions: "all"` maps to CodeLLDB's `cpp_throw` filter — pauses at **every** throw (first chance), caught or not.
- The launch default `"uncaught"` sets **no filter**: LLDB has no uncaught-only C++ filter. On Linux and macOS an uncaught exception reaches `std::terminate` → SIGABRT, which the debugger stops on natively — you still land at the crash with stack and locals. **On Windows there is no such stop** (measured with MinGW g++, issue #1032): `abort()` ends the process with exit code 3, so a crash runs to the program's exit and the launch's "still running" answer says so; pass `"all"` to stop at the throw instead.
- `cpp_catch` (break on catch) is available via explicit filter configuration.

## Debugging host-built binaries in Docker

A binary compiled on the host embeds host-absolute source paths (e.g. `/home/user/proj/src/main.cpp`) in its DWARF debug info. When the mcp-debugger container mounts the project at `/workspace`, breakpoint requests use `/workspace/...` paths and CodeLLDB cannot match them against the DWARF paths — file+line breakpoints and logpoints silently never bind (function breakpoints and pause still work; issue #363).

In container mode (`MCP_CONTAINER=true`) the adapter auto-derives a best-effort `sourceMap` for prebuilt binaries by scanning the binary for embedded host paths whose suffixes exist under the workspace mount (`MCP_WORKSPACE_ROOT`, default `/workspace`), so this usually just works. If auto-derivation misses (unusual layouts, stripped path strings), pass the mapping explicitly — a caller-supplied `sourceMap` always wins:

```json
{
  "scriptPath": "/workspace/build/app",
  "dapLaunchArgs": {
    "sourceMap": { "/home/user/proj": "/workspace" }
  }
}
```

Alternatively, compile inside the container (or with `-fdebug-prefix-map=/home/user/proj=/workspace`) so the DWARF paths match the mount directly.

## Stale builds

A prebuilt executable runs as it is given; a lone source file is recompiled when that one file is newer than its binary, but its headers are not tracked. Either way CodeLLDB binds a breakpoint through the binary's DWARF while the echo comes from the source on disk. Once `start_debugging` has named the executable, mcp-debugger compares the two for every `.c`, `.cc`, `.cpp`, `.cxx`, `.h`, `.hh`, `.hpp` and `.hxx` it is asked about: a `set_breakpoint` in a source or header newer than the executable carries a `warning` naming both files and their mtimes, and `step_*`, `wait_for_stop` and `pause_execution` carry the same sentence as `note` (issue #950) — so an edited header against an un-rebuilt binary is no longer silent. Not covered: attach sessions (no executable is known), and sources under the toolchain (system headers, GCC's own include trees) — they are newer than every binary after a toolchain update and no rebuild would clear them; the `start_debugging` answer carries it too when the program is already paused when the launch answers, and `get_stack_trace` when its top frame is in such a file (#951). Rebuild, or pass `forceRebuild: true` for a source launch, to clear it.

## Troubleshooting

- **"CodeLLDB executable not found"** — run `pnpm --filter @debugmcp/codelldb-common run build:adapter`, or set `CODELLDB_PATH`.
- **"Resolved locations: 0"** means the breakpoint has no address in the running process yet. CodeLLDB may have found the line or function in a module, but the breakpoint cannot stop there until CodeLLDB resolves the address. If CodeLLDB has not found a location yet, the module may still need to load. On attach, zero can also mean the debugger cannot read the process's memory.
- **"No C/C++ compiler found"** — only matters for source-file launch; install a compiler or pass a prebuilt binary. `MCP_CPP_ALLOW_PREBUILT=true` is still accepted and has no effect.
- **Variables show `<unavailable>`** — MSVC PDB binary (rebuild with MinGW/clang for DWARF) or optimized build (use `-O0`).
- **Breakpoints not binding** — binary built without debug info or with DWARF-5 on Windows (MinGW gcc's default; rebuild with `-gdwarf-4`), or the source moved since compilation (use `sourceMap`).
- **Attach fails with EPERM (Linux)** — see ptrace scope above.
- **Windows: spawn blocked** — Smart App Control can block the vendored `codelldb.exe`; the e2e suites skip in that case.
- **Step/continue re-stops on one line** — lines expanding to multiple breakpoint locations (macros, templates) drain one location per continue; known CodeLLDB behavior (#255).

## Additional Resources

- [CodeLLDB manual](https://github.com/vadimcn/codelldb/blob/master/MANUAL.md)
- `examples/cpp/` — ready-made fixtures (hello_world, pause_test, throwing_example)
- `skills/debugging/references/cpp.md` — agent-facing quick reference
